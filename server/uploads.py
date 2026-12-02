"""Bounded ingestion of MP3 originals into the persistent data volume."""
import asyncio
import hashlib
import json
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from . import config, db

MAX_BYTES = config.UPLOAD_MAX_BYTES
ID = re.compile(r"up\.[0-9a-f]{32}")
_slots = asyncio.Semaphore(3)
_recent = {}


class UploadError(ValueError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def original(vid):
    if ID.fullmatch(vid):
        return config.DATA_DIR / "uploads" / (vid + ".mp3")


def _inspect(path):
    if path.stat().st_size < 4:  # even a single MPEG audio frame needs a four-byte header
        raise UploadError(422, "Invalid MP3 audio")
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-f", "mp3",
             "-show_entries", "stream=codec_name,codec_type:format=duration:format_tags=title,artist",
             "-of", "json", str(path)], capture_output=True, check=True, timeout=8)
        info = json.loads(result.stdout)
        audio = [s for s in info["streams"] if s["codec_type"] == "audio"]
        duration = round(float(info["format"]["duration"]))
        if len(audio) != 1 or audio[0]["codec_name"] != "mp3" or not 1 <= duration <= 36000:
            raise ValueError()
        return duration, info["format"].get("tags", {})
    except FileNotFoundError:
        raise UploadError(503, "MP3 validation is unavailable") from None
    except (ValueError, KeyError, OverflowError, subprocess.SubprocessError):
        raise UploadError(422, "Invalid MP3 audio") from None


async def ingest(user_id, filename, size, chunks):
    if not filename or len(filename) > 512 or Path(filename).suffix.lower() != ".mp3":
        raise UploadError(415, "Expected an .mp3 file")
    if size is not None and not 0 < size <= MAX_BYTES:
        raise UploadError(413, "MP3 size must be within 20 MiB")
    now = time.monotonic()
    while _recent and next(iter(_recent.values())) <= now - 60:
        del _recent[next(iter(_recent))]
    if _slots.locked() or sum(key[0] == user_id for key in _recent) >= 5 or len(_recent) >= 120:
        raise UploadError(429, "Too many uploads")
    digest = hashlib.blake2b(str(user_id).encode() + b"\0", digest_size=16)
    _recent[user_id, object()] = now
    directory = config.DATA_DIR / "uploads"
    async with _slots:
        directory.mkdir(exist_ok=True)
        if shutil.disk_usage(directory).free < config.UPLOAD_FREE_RESERVE + 3 * MAX_BYTES:
            raise UploadError(507, "Insufficient disk space")
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as out:
            tmp = Path(out.name)
            try:
                total = 0
                async with asyncio.timeout(90):
                    async for chunk in chunks:
                        total += len(chunk)
                        if total > MAX_BYTES:
                            raise UploadError(413, "MP3 exceeds 20 MiB")
                        digest.update(chunk)
                        await asyncio.to_thread(out.write, chunk)
                out.close()
                duration, tags = await asyncio.to_thread(_inspect, tmp)
                vid = "up." + digest.hexdigest()
                track = dict(id=vid, title=(tags.get("title") or Path(filename).stem)[:300],
                             artist=(tags.get("artist") or "")[:300], duration=duration, cover="", artist_id="")
                tmp.chmod(0o644)
                return await db.finish_upload(user_id, track, tmp, original(vid))
            except TimeoutError:
                raise UploadError(408, "Upload timed out") from None
            finally:
                tmp.unlink(missing_ok=True)
