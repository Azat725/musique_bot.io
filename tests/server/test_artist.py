import unittest
from unittest.mock import patch

from server import music


class ArtistRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_external_catalog_recovers_search_lookup_and_saved_profile(self):
        track = {"id": "za.queen", "artist": "Queen", "title": "Play the Game", "cover": ""}
        unrelated = dict(track, artist="Someone Else", title="Queen")
        with (patch.object(music, "_search_cache", {}),
              patch.object(music._yt, "search", side_effect=RuntimeError("upstream unavailable")),
              patch.object(music, "search", return_value=[unrelated]),
              patch.object(music, "search_more", return_value=[track])):
            artists = await music.search_artists("Queen")
            self.assertEqual([a["name"] for a in artists], ["Queen"])
            artist_id = await music.find_artist("Queen")
            self.assertEqual(artist_id, artists[0]["id"])
            music._search_cache.clear()
            profile = await music.artist(artist_id)
            self.assertEqual(profile["tracks"], [track])
            self.assertEqual(profile["name"], "Queen")

    async def test_native_search_hit_with_unavailable_channel_page(self):
        artist_id = "UCEPMVbUzImPl4p8k4LkGevA"
        track = {"id": "abcdefghijk", "title": "Play the Game", "artist": "Queen", "cover": ""}
        with (patch.object(music, "_search_cache", {}), patch.object(music, "_artist_cache", {}),
              patch.object(music, "_artist_names", {}), patch.object(music, "_meta", {}),
              patch.object(music._yt, "search", return_value=[{"browseId": artist_id, "artist": "Queen"}]),
              patch.object(music._yt, "get_artist", side_effect=RuntimeError("channel unavailable")),
              patch.object(music, "search", return_value=[track])):
            self.assertEqual(await music.find_artist("Queen"), artist_id)
            profile = await music.artist(artist_id)
            self.assertEqual(profile["id"], artist_id)
            self.assertEqual(profile["tracks"], [track])

    async def test_unrelated_results_do_not_create_artist_profile(self):
        track = {"artist": "XM", "title": "Queen"}
        with (patch.object(music, "_search_cache", {}),
              patch.object(music._yt, "search", return_value=[]),
              patch.object(music, "search", return_value=[]),
              patch.object(music, "search_more", return_value=[track])):
            self.assertEqual(await music.search_artists("Queen"), [])
            self.assertIsNone(await music.find_artist("Queen"))

    async def test_only_ready_playable_radio_tracks_recover_queen(self):
        radio = music.radio
        seeds = radio._artist_seeds["queen"]
        track = {"id": "abcdefghijk", "title": seeds[0][1], "artist": "Queen - Topic", "cover": ""}
        found = {radio._key(seeds[0]): track, radio._key(seeds[1]): dict(track, id="unavailable")}
        with (patch.object(radio, "_found", found), patch.object(radio, "_unplayable", {"unavailable"}),
              patch.object(radio, "_find", side_effect=AssertionError("unexpected radio lookup")),
              patch.object(music, "_search_cache", {}), patch.object(music._yt, "search", return_value=[]),
              patch.object(music, "search", return_value=[]), patch.object(music, "search_more", return_value=[])):
            artist_id = await music.find_artist("queen")
            profile = await music.artist(artist_id)
            self.assertEqual(profile["name"], "Queen")
            self.assertEqual([t["id"] for t in profile["tracks"]], [track["id"]])
