"""Full CC BY recordings. Publish only after checking the actual MP3 timeline."""
import json
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx

from .. import config

_VARIANT = re.compile(r"\b(?:preview|teaser|snippet|sample|bootleg|mashup|edit|flip|demo|"
                      r"remaster\w*|live|acoustic|instrumental version|radio cut|отрывок|фрагмент|нарезка|лайв)\b", re.I)


def recording(prefix, key, artist, title, seconds, source, license_name, cover=""):
    from . import alternate, words
    if not all(isinstance(s, str) and words(s) and not alternate(s) and not _VARIANT.search(s)
               for s in (artist, title)):
        return None
    if type(seconds) not in (int, float) or not 30 < seconds <= 1800:
        return None
    track = dict(id=f"{prefix}.{key}", artist=artist, title=title, duration=round(seconds),
                 cover=cover or "", artist_id="")
    return track, json.dumps([key, artist, title, seconds, source, license_name])


def download(url: str, dest_base: Path, artist, title, seconds, source, license_name):
    dest = dest_base.with_name(dest_base.name + ".mp3")
    with TemporaryDirectory(dir=dest.parent) as folder:
        raw, tagged = Path(folder) / "raw.part", Path(folder) / "tagged.part"
        with httpx.stream("GET", url, follow_redirects=True, timeout=20) as response:
            response.raise_for_status()
            if response.status_code != 200 or response.headers.get("content-type", "").split(";")[0] != "audio/mpeg":
                raise ValueError("expected complete MP3")
            with raw.open("wb") as file:
                for chunk in response.iter_bytes(65536):
                    if file.tell() + len(chunk) > 80 * 1024**2:
                        raise ValueError("oversized recording")
                    file.write(chunk)
        result = subprocess.run([
            config.FFMPEG, "-nostdin", "-v", "error", "-xerror", "-progress", "pipe:1",
            "-f", "mp3", "-i", str(raw), "-map", "0:a:0", "-c:a", "copy", "-map_metadata", "-1",
            "-metadata", f"artist={artist}", "-metadata", f"title={title}",
            "-metadata", f"copyright={license_name}", "-metadata", f"comment={source}", "-f", "mp3", str(tagged),
        ], check=True, capture_output=True, timeout=30, text=True)
        times = re.findall(r"^out_time_us=(\d+)$", result.stdout, re.M)
        if not times or abs(int(times[-1]) / 1e6 - seconds) > 2:
            raise ValueError("incomplete or different recording")
        tagged.replace(dest)
    return dest
