import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from server import config, db, music, sources


class OriginalTests(unittest.IsolatedAsyncioTestCase):
    vid = "abcdefghijk"

    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.cache = Path(tmp)
        self.enterContext(patch.multiple(config, CACHE_DIR=self.cache, DB_PATH=self.cache / "db.sqlite"))
        self.enterContext(patch.multiple(music, _files={}, _indexed=True, _yt_blocked_until=0,
                                         _yt_probing=False, _yt_backoff=0, _block_hits={}, _why={}, _retry_original={},
                                         _prune_soon=lambda: None))
        self.original = self.cache / f"yt-{self.vid}.m4a"
        self.backup = self.cache / f"{self.vid}.m4a"

    async def test_listener_disconnect_during_failed_download(self):
        started, release = asyncio.Event(), asyncio.Event()

        async def fail(vid):
            started.set()
            await release.wait()
            raise LookupError("no match on other sources")

        with patch.object(music, "_fetch", fail):
            listener = asyncio.create_task(music.ensure_file(self.vid))
            await asyncio.wait_for(started.wait(), 2)
            listener.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await listener
            with self.assertLogs(music.log, "INFO") as logs:
                release.set()
                await asyncio.sleep(0)
                await asyncio.sleep(0)
            self.assertNotIn(self.vid, music._downloads)
            self.assertIn("Unattended download failed", " ".join(logs.output))

    async def test_failed_prefetch_never_blocks_play(self):
        with (patch.dict(music._prefetch_misses, clear=True),
              patch.object(music, "_fetch", side_effect=[LookupError(), self.original]) as fetch):
            await music.prefetch(self.vid)
            await music.prefetch(self.vid)
            self.assertEqual(fetch.await_count, 1)
            self.assertEqual(await music.ensure_file(self.vid), self.original)

    def test_prune_prefers_original_over_newer_render(self):
        self.original.write_bytes(b"abcd")
        render = self.cache / "fx" / "song.mp3"
        render.parent.mkdir()
        render.write_bytes(b"abcd")
        with patch.object(config, "CACHE_LIMIT_BYTES", 4):
            music._prune_cache()
        self.assertTrue(self.original.exists())
        self.assertFalse(render.exists())

    async def test_cached_fallback_does_not_pin_playback_after_recovery(self):
        self.backup.write_bytes(b"backup")
        music._yt_blocked_until = 100
        with (patch.object(music.time, "time", return_value=50) as clock,
              patch.object(music, "_fallback_audio", return_value=self.backup) as fallback,
              patch.object(music, "_offload", return_value=self.original) as download):
            self.assertEqual(await music.ensure_file(self.vid), self.backup)
            self.assertEqual(music.ready_original(self.vid), self.backup)
            download.assert_not_called()
            clock.return_value = 101
            self.assertIsNone(music.ready_original(self.vid))
            self.original.write_bytes(b"original")
            paths = await asyncio.gather(*(music.ensure_file(self.vid) for _ in range(20)))
            self.assertEqual(set(paths), {self.original})
            self.assertEqual(music.ready_original(self.vid), self.original)
            self.assertEqual(music._yt_blocked_until, 0)
            download.assert_awaited_once_with(music._yt_download, self.vid)
            fallback.assert_awaited_once()

    async def test_restart_distinguishes_legacy_backups_from_originals(self):
        await db.init()
        self.addAsyncCleanup(db.close)
        await sources.remember_match(self.vid, {"artist": "A", "title": "Song", "duration": 100}, "sc", "known")
        self.backup.write_bytes(b"backup")
        other = self.cache / "other000001.m4a"
        other.write_bytes(b"original")
        music.index_cache(await db.fallback_ids())
        self.assertIsNone(music.ready_original(self.vid))
        self.assertEqual(music.ready_original(other.stem), other)
        with patch.object(music, "_offload", side_effect=RuntimeError("HTTP Error 403")) as download:
            self.assertEqual(await music.ensure_file(self.vid), self.backup)
            self.assertEqual(await music.ensure_file(self.vid), self.backup)
            download.assert_awaited_once()
        self.original.write_bytes(b"original")
        music.index_cache(await db.fallback_ids())
        self.assertEqual(music.ready_original(self.vid), self.original)

    async def test_probe_does_not_pause_everyone_for_an_age_restricted_video(self):
        music._yt_blocked_until = 1
        music._yt_backoff = 300
        with (patch.object(music, "_offload", side_effect=[RuntimeError("Sign in to confirm your age"), self.original]),
              patch.object(music, "_fallback_audio", side_effect=LookupError())):
            with self.assertRaises(LookupError):
                await music.ensure_file(self.vid)
            self.assertEqual(music.failure(self.vid), "age")
            self.assertEqual(await music.ensure_file("other000001"), self.original)
            self.assertEqual(music._yt_blocked_until, 0)

    async def test_transient_failure_retries_original_before_any_fallback(self):
        with (patch.object(music, "_offload", side_effect=[RuntimeError("HTTP Error 503"), self.original]) as download,
              patch.object(music, "_fallback_audio", side_effect=AssertionError("unexpected backup"))):
            self.assertEqual(await music.ensure_file(self.vid), self.original)
            self.assertEqual(download.await_count, 2)

    async def test_stale_saved_match_never_overrides_current_server_identity(self):
        meta = {"artist": "Artist", "title": "Song", "duration": 200}
        stale = {**meta, "artist": "Wrong"}
        with (patch.dict(music._meta, {self.vid: meta}),
              patch.object(sources, "remembered_match", return_value=(stale, "sc", "old")),
              patch.object(sources, "remember_match"),
              patch.object(music, "_offload", return_value=(self.backup, "new")) as download):
            await music._fallback_audio(self.vid)
            self.assertEqual(download.await_args.args[2], meta)
            self.assertNotIn("old", download.await_args.args)

    def test_uploader_cannot_claim_another_artist_in_the_title(self):
        meta = {"artist": "Artist", "title": "Song", "duration": 200}
        self.assertFalse(music._sc_matches(meta, {"uploader": "Artist Covers", "title": "Artist - Song", "duration": 200}))

    async def test_offline_and_effect_copies_follow_the_original_after_recovery(self):
        self.backup.write_bytes(b"backup")
        self.original.write_bytes(b"original")
        music._yt_blocked_until = float("inf")
        with (patch.object(config, "FFMPEG", "ffmpeg"),
              patch.multiple(music, SAVE_DIR=self.cache / "save", FX_DIR=self.cache / "fx"),
              patch.object(music, "_fallback_audio", return_value=self.backup),
              patch.object(music, "_offload", return_value=self.original),
              patch.object(music, "_ff", side_effect=lambda fn, src, dest, *args: dest.write_bytes(src.read_bytes()))):
            music.SAVE_DIR.mkdir()
            music.FX_DIR.mkdir()
            for expected in (b"backup", b"original"):
                self.assertEqual((await music.save_file(self.vid)).read_bytes(), expected)
                self.assertEqual((await music.fx_file(self.vid, "am")).read_bytes(), expected)
                music._yt_blocked_until = 1

    def test_video_id_is_not_an_http_status(self):
        self.assertEqual(music.why_reason(RuntimeError("[youtube] ab429cd403e: timed out")), "")
        self.assertEqual(music.why_reason(RuntimeError("Video unavailable. Sign in to confirm your age")), "age")

    async def test_retry_after_is_respected_even_on_transient_errors(self):
        error = RuntimeError("HTTP Error 503")
        error.headers = {"Retry-After": "600"}
        with (patch.object(music, "_offload", side_effect=error) as download,
              patch.object(music, "_fallback_audio", return_value=self.backup)):
            self.assertEqual(await music.ensure_file(self.vid), self.backup)
            self.assertGreater(music.status()["yt_pause"], 590)
            download.assert_awaited_once()

    async def test_studio_release_survives_late_exact_title_from_other_catalog(self):
        row = dict(videoId="oolpPmuK2I8", title="Come Together (Remastered 2009)", duration="4:20",
                   artists=[dict(name="The Beatles", id="UC2XdaAVUannpujzv32jcouQ")],
                   album=dict(id="MPREb_pyQa1mky9hE", name="Abbey Road (Remastered 2009)"),
                   videoType="MUSIC_VIDEO_TYPE_ATV")
        with patch.object(music._yt, 'search', return_value=[row]), patch.dict(music._search_cache):
            tracks = await music._search('The Beatles Come Together', 'test-studio', 5, False)
        self.assertEqual(tracks[0]['release_id'], row['album']['id'])
        other = [dict(id="rt.1", artist="The Beatles", title="Come Together", duration=260)]
        for query in ('The Beatles Come Together', 'Come Together — The Beatles'):
            self.assertEqual(sources.exact_results(query, tracks, other), (tracks, []))
        self.assertFalse(sources.same_recording(tracks[0], 'The Beatles', 'Come Together', 260))

    async def test_exact_album_does_not_wait_for_an_unrelated_catalog(self):
        from server import api

        album = dict(id=self.vid, artist="The Beatles", title="Yesterday (Remastered 2009)",
                     artist_id="band", release_id="album", duration=126)
        artist = dict(id="band", name="The Beatles")
        waiting, release, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def slow_catalog(query):
            waiting.set()
            await release.wait()
            finished.set()
            return [dict(id="rt.1", artist="Other", title="Yesterday", duration=120)]

        with (patch.object(music, "search", return_value=[album]),
              patch.object(music, "search_artists", return_value=[artist]),
              patch.object(music, "search_more", slow_catalog)):
            try:
                result = await asyncio.wait_for(api.search("The Beatles Yesterday", user={"id": -126}), 1)
                self.assertEqual(result["tracks"], [{**album, "official_player": True}])
                self.assertEqual(result["artists"], [artist])
                self.assertFalse(result["more"] or result["partial"])
                preview = await api.search("The Beatles Yesterday", type="tracks", user={"id": -126}, preview=True)
                self.assertEqual(preview["tracks"], result["tracks"])
                self.assertFalse(preview["partial"])
                self.assertTrue(waiting.is_set())
                self.assertFalse(finished.is_set())
            finally:
                release.set()
            await asyncio.wait_for(finished.wait(), 1)
            for query in ("Yesterday", "The Beatles Yesterday (Remastered 2015)"):
                result = await api.search(query, user={"id": -126})
                self.assertEqual(result["more"][0]["id"], "rt.1")

    def test_synced_queue_preserves_official_player_and_reads_older_entries(self):
        from server.api import QueueIn
        track = dict(id=self.vid, artist="The Beatles", title="Yesterday", duration=126)
        album = dict(track, official_player=True, release_id="MPREb_Cn67yAcHym7")
        queue = QueueIn(tracks=[track, album], index=1)
        self.assertFalse(queue.tracks[0].official_player)
        self.assertTrue(queue.tracks[1].official_player)
        self.assertEqual(queue.model_dump()['tracks'][1]['release_id'], album['release_id'])

    def test_joined_syllables_require_album_and_exact_artist(self):
        song = dict(id=self.vid, title='Mimimi', artist='SEREBRO', release_id='MPREb_quvKb56mAPW')
        self.assertEqual(sources.exact_candidate('SEREBRO Mi Mi Mi', [song]), song)
        for q in ('Other Mi Mi Mi', 'Mi Mi Mi', 'SEREBRO Mi Mi Mi Live'):
            self.assertIsNone(sources.exact_candidate(q, [song]))
        self.assertIsNone(sources.exact_candidate('SEREBRO Mi Mi Mi', [dict(song, release_id='')]))

    def test_display_variants_do_not_relax_recording_identity(self):
        for artist, title, query in [
            ('Edith Piaf', "Hymne à l'amour", "Édith Piaf Hymne à l'amour"),
            ('Fools Garden', 'Lemon Tree', "Fool's Garden Lemon Tree"),
            ('Kraftwerk', 'Autobahn (2009 Remaster)', 'Kraftwerk Autobahn'),
            ('France Gall', "Ella, elle l'a (Remasterisé en 2004)", "France Gall Ella, elle l'a"),
        ]:
            album = dict(id='original', artist=artist, title=title, duration=200, release_id='album')
            wrong = dict(album, id='other', artist='Someone else')
            self.assertIsNone(sources.exact_candidate(query, [album]))
            self.assertEqual(sources.exact_results(query,[wrong, album],[])[0], [album, wrong])
            for suffix in (' Live', ' (2010 Remaster)', ' Cover'):
                self.assertEqual(sources.exact_results(query+suffix,[wrong, album],[])[0], [wrong, album])
        self.assertFalse(sources.same_recording(album, artist, "Ella, elle l'a", 200))

    def test_external_literal_hit_does_not_hide_a_separate_album_choice(self):
        for artist, credit in [("Fool's Garden", "Fools Garden"), ("Singer", "Singer, Choir")]:
            other = dict(id='rt.1', title='Song', artist=artist, duration=215)
            album = dict(other, id=self.vid, artist=credit, release_id='album', duration=175)
            unrelated = [dict(album, artist='Choir, Singer'), dict(album, title='Song (Cover)')]
            self.assertEqual(sources.exact_results(artist+' Song', unrelated+[album], [other]), ([album], [other]))
            self.assertFalse(sources.same_recording(other, credit, 'Song', 175))
