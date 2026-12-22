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
