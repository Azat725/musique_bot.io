"""Jamendo CC BY catalog indexed by Openverse, without a Jamendo API key."""
import json
import re

from .. import config
from . import licensed

PREFIX, NAME = "ov", "Openverse"


def enabled():
    return bool(config.FFMPEG)


def _track(row):
    from . import alternate
    key = (row.get("foreign_landing_url") or "").split("/")[-1]
    if (row.get("source") != "jamendo" or row.get("category") != "music"
            or row.get("license") != "by" or row.get("license_version") not in ("2.0", "2.5", "3.0", "4.0")
            or not re.fullmatch(r"[0-9]{1,15}", key)
            or any(alternate(tag.get("name", "")) for tag in row.get("tags") or [])
            or row.get("url") != f"https://prod-1.storage.jamendo.com/?trackid={key}&format=mp32"
            or type(row.get("duration")) not in (int, float)):
        return None
    return licensed.recording(PREFIX, key, row.get("creator"), row.get("title"), row["duration"] / 1000,
                              f"https://www.jamendo.com/track/{key}",
                              f"CC BY https://creativecommons.org/licenses/by/{row['license_version']}/")


async def search(client, query):
    response = await client.get("https://api.openverse.org/v1/audio/", params={
        "q": query, "source": "jamendo", "category": "music", "license": "by"})
    response.raise_for_status()
    return [result for row in response.json()["results"] if (result := _track(row))][:8]


def download(ref, dest_base):
    key, *metadata = json.loads(ref)
    if not re.fullmatch(r"[0-9]{1,15}", key):
        raise ValueError("invalid Jamendo id")
    return licensed.download(f"https://prod-1.storage.jamendo.com/?trackid={key}&format=mp32",
                             dest_base, *metadata)
