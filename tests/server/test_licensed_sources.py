import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from server import config, sources
from server.sources import audius, licensed, openverse

AU = dict(id="Ab12", user=dict(name="Artist", is_verified=True), title="Song", duration=100,
          is_streamable=True, is_downloadable=True, is_available=True, access=dict(stream=True, download=True),
          license="Attribution CC BY", permalink="/artist/song")
OV = dict(source="jamendo", category="music", creator="Artist", title="Song", duration=100000,
          license="by", license_version="3.0", foreign_landing_url="https://www.jamendo.com/track/123",
          url="https://prod-1.storage.jamendo.com/?trackid=123&format=mp32")


class LicensedSources(unittest.IsolatedAsyncioTestCase):
    async def test_search_and_identity(self):
        def respond(request):
            self.assertIn("Artist", str(request.url))
            if request.url.host == "api.audius.co":
                return httpx.Response(200, json={"data": [AU]})
            self.assertEqual(request.url.params["license"], "by")
            return httpx.Response(200, json={"results": [OV]})

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            for provider in (audius, openverse):
                (track, ref), = await provider.search(client, "Artist Song")
                self.assertTrue(sources.is_external(track["id"]))
                self.assertEqual(track["duration"], 100)
                self.assertTrue(sources.same_recording(track, "Artist", "Song", 100))
                self.assertFalse(sources.same_recording(track, "Other", "Song", 100))
                self.assertFalse(sources.same_recording(track, "Artist", "Song", 80))
                self.assertNotIn("signature", ref)

    def test_strict_metadata(self):
        for change in (dict(user={"name": "Artist"}), dict(is_stream_gated=True), dict(access={"stream": True}),
                       dict(license="All rights reserved"), dict(remix_of={"tracks": [1]}),
                       dict(cover_original_artist="Artist"), dict(is_ai_generated=True)):
            self.assertIsNone(audius._track(AU | change))
        for change in (dict(source="freesound"), dict(url="https://example.org/preview.mp3"),
                       dict(tags=[{"name": "cover"}]), dict(license="by-nc"), dict(duration=30000)):
            self.assertIsNone(openverse._track(OV | change))
        for title in ("Song (кавер)", "Song [Remix]", "Song live", "Song (preview)", "Song sped up"):
            self.assertIsNone(audius._track(AU | dict(title=title)))
            self.assertIsNone(openverse._track(OV | dict(title=title)))

    @unittest.skipUnless(config.FFMPEG, "requires ffmpeg")
    def test_short_audio_never_published(self):
        audio = subprocess.check_output([config.FFMPEG, "-v", "error", "-f", "lavfi", "-i",
                                         "sine=duration=32", "-f", "mp3", "pipe:1"])
        with tempfile.TemporaryDirectory() as folder, httpx.Client(transport=httpx.MockTransport(
                lambda req: httpx.Response(200, headers={"content-type": "audio/mpeg"}, content=audio)
        )) as client, patch.object(licensed.httpx, "stream", client.stream):
            base = Path(folder) / "ov.123"
            with self.assertRaisesRegex(ValueError, "incomplete"):
                openverse.download(openverse._track(OV)[1], base)
            self.assertFalse(list(Path(folder).iterdir()))
            path = openverse.download(openverse._track(OV | dict(duration=32000))[1], base)
            self.assertEqual(path.name, "ov.123.mp3")
            self.assertIn(b"creativecommons.org/licenses/by/3.0/", path.read_bytes())

    async def test_parallel_preview_keeps_album_and_only_offers_independent_matches(self):
        import asyncio
        from server import api, music
        album = dict(id='abcdefghijk', release_id='MPREb_123456', artist='Artist', title='Song', duration=100)
        independent = audius._track(AU)[0]
        ready = asyncio.Event()

        async def late(q):
            await ready.wait()
            return [independent, dict(independent, artist='Other'), dict(independent, duration=32),
                    dict(independent, title='Song (Live)'), dict(independent, id='rt.1')]

        with (patch.object(music, 'search', return_value=[album]), patch.object(music, 'search_more', late),
              patch.object(api, '_reviewed', {})):
            async def query(preview):
                return await api.search('Artist Song', 'tracks', {'id': -987}, preview, alternatives=True)
            try:
                first = await asyncio.wait_for(query(True), 1)
                self.assertTrue(first['partial'])
                self.assertEqual(first['tracks'], [dict(album, official_player=True)])
            finally:
                ready.set()
            final = await query(False)
            self.assertEqual(final['tracks'], first['tracks'])
            self.assertEqual(final['more'], [independent])

    async def test_reviewed_pair_requires_release_evidence_and_pinned_bytes(self):
        import hashlib
        import json
        from server import api, music
        album = dict(id='abcdefghijk', release_id='MPREb_123456', artist='Artist', title='Song', duration=100)
        pair = dict(video=album['id'], release=album['release_id'], artist='Artist', title='Song', duration=100,
                    source='au.Ab12', sha256=hashlib.sha256(b'approved').hexdigest(), evidence='publisher master')
        with tempfile.TemporaryDirectory() as tmp, patch.object(config, 'DATA_DIR', Path(tmp)):
            manifest = Path(tmp) / 'reviewed-recordings.json'
            manifest.write_text(json.dumps([dict(pair, evidence=''), dict(pair, source='rt.12')]))
            self.assertFalse(api._reviewed_pairs())
            manifest.write_text(json.dumps([pair]))
            audio = Path(tmp) / 'au.Ab12.mp3'
            audio.write_bytes(b'approved')
            with (patch.object(api, '_reviewed', api._reviewed_pairs()), patch.object(music, '_files', {}),
                  patch.object(api.auth, 'check_stream_token', return_value=True),
                  patch.object(sources, 'active', return_value=[audius]),
                  patch.object(music, 'ensure_file', return_value=audio) as fetch):
                self.assertTrue(api._playable_tracks([album])[0]['reviewed_backup'])
                for field in ('artist', 'title', 'duration', 'release_id'):
                    self.assertNotIn('reviewed_backup', api._playable_tracks([{**album, field:'different'}])[0])
                with self.assertRaises(api.HTTPException):
                    await api.reviewed_audio(pair['video'], 'another')
                fetch.assert_not_called()
                self.assertEqual((await api.reviewed_audio(pair['video'], pair['release'])).status_code, 200)
                fetch.assert_awaited_once_with('au.Ab12')
                audio.write_bytes(b'changed')
                with self.assertRaises(api.HTTPException):
                    await api.reviewed_audio(pair['video'], pair['release'])

    async def test_music_only_legacy_queue_does_not_download_a_video_or_guess_a_cover(self):
        from server import api, music
        vid = 'abcdefghijk'
        with (patch.object(api.auth, 'check_stream_token', return_value=True),
              patch.object(music, '_cache_entry', return_value=Path('unverified.mp3')),
              patch.object(music, '_why', {}), patch.object(api, '_reviewed', {}),
              patch.object(music, 'play_file') as play):
            album = dict(id=vid, release_id='MPREb_123456', artist='Artist', title='Song', duration=80)
            with patch.object(music, '_files', {music.original_key(vid): Path('unverified.mp3')}):
                self.assertEqual(api._playable_tracks([album]), [dict(album, official_player=True)])
            with self.assertRaises(api.HTTPException) as error:
                await api.stream(vid, None, t='test', audio_only=True)
            self.assertEqual(error.exception.status_code, 404)
            self.assertIn(music.failure(vid), ('notfound', 'youtube'))
            play.assert_not_called()
            body = api.PrefetchBody(track=dict(id=vid, title='Song', artist='Artist', duration=80))
            self.assertEqual(await api.prefetch(body, {'id': -793}, audio_only=True), {'ok': False})
