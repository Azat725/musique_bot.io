import asyncio
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

from server import api, auth, bot, config, db, music, uploads


class UploadTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.enterContext(patch.object(config, "DATA_DIR", root))
        self.enterContext(patch.object(config, "DB_PATH", root / "test.db"))
        self.enterContext(patch.object(config, "DEBUG", False))
        await db.init()
        self.addAsyncCleanup(db.close)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=api.app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        uploads._recent.clear()

    def authorize(self):
        api.app.dependency_overrides[api._user] = lambda: {"id": -4}
        self.addCleanup(api.app.dependency_overrides.pop, api._user)

    async def post(self, content):
        return await self.client.post("/api/uploads/mp3?filename=Song.mp3", content=content,
                                      headers={"Content-Type": "audio/mpeg"})

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires ffmpeg")
    async def test_uploaded_original_and_like_survive_restart(self):
        self.authorize()
        data = subprocess.check_output(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc",
                                        "-t", "1", "-f", "mp3", "-"])
        response = await self.post(data)
        self.assertEqual(response.status_code, 200, response.text)
        track = response.json()["track"]
        repeats = await asyncio.gather(self.post(data), self.post(data))
        self.assertEqual([r.json()["track"] for r in repeats], [track, track])
        with patch.object(db, "_like", side_effect=RuntimeError("database failed")):
            with self.assertRaises(RuntimeError):
                await self.post(data)
            api.app.dependency_overrides[api._user] = lambda: {"id": 27}
            with self.assertRaises(RuntimeError):
                await self.post(data)
        directory = config.DATA_DIR / "uploads"
        self.assertEqual(list(directory.iterdir()), [uploads.original(track["id"])])
        other = (await self.post(data)).json()["track"]
        self.assertNotEqual(other["id"], track["id"])
        await db.close()
        await db.init()
        self.assertEqual(await db.likes(-4), [track])
        self.assertEqual((await music.ensure_file(track["id"])).read_bytes(), data)

        with patch.object(config, "STREAM_ACCEL", False), patch.object(config, "STREAM_BITRATE", "0"):
            response = await self.client.get("/api/stream/" + track["id"],
                                             params={"t": auth.make_stream_token(-4)},
                                             headers={"Range": "bytes=17-84"})
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.headers["content-range"], f"bytes 17-84/{len(data)}")
        self.assertEqual(response.content, data[17:85])

    async def test_telegram_audio_and_document_feed_the_shared_ingester(self):
        for kind in ("audio", "document"):
            async def stream(**kwargs):
                yield b"body"

            message = MagicMock()
            message.from_user = SimpleNamespace(id=12, language_code="ru")
            message.bot.get_file = AsyncMock(return_value=SimpleNamespace(file_path="telegram-file"))
            message.bot.session.stream_content = stream
            message.audio = message.document = None
            setattr(message, kind, SimpleNamespace(file_name="Song.mp3", file_size=4, file_id="id"))
            message.answer = AsyncMock()

            async def receive(uid, name, size, chunks):
                self.assertEqual((uid, name, size), (12, "Song.mp3", 4))
                self.assertEqual([part async for part in chunks], [b"body"])

            with patch.object(uploads, "ingest", side_effect=receive):
                await bot.upload_audio(message)
            message.answer.assert_awaited_once()

    async def test_auth_validation_limits_and_cleanup(self):
        self.assertEqual((await self.post(b"bad")).status_code, 401)
        self.authorize()
        with patch.object(uploads, "MAX_BYTES", 2):
            self.assertEqual((await self.post(b"bad")).status_code, 413)
        for _ in range(5):
            self.assertEqual((await self.post(b"bad")).status_code, 422)
        self.assertEqual((await self.post(b"bad")).status_code, 429)
        self.assertEqual(list((config.DATA_DIR / "uploads").iterdir()), [])
