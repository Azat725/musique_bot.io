"""Verified Audius artists' openly licensed streams."""
import json
import re

from .. import config
from . import licensed

PREFIX, NAME = "au", "Audius"
API = "https://api.audius.co/v1/tracks"


def enabled():
    return bool(config.FFMPEG)


def _track(row):
    user = row.get("user") or {}
    key = row.get("id")
    if (not re.fullmatch(r"[a-zA-Z0-9]{1,40}", key or "") or not user.get("is_verified")
            or not row.get("permalink") or not (row.get("access") or {}).get("download")
            or row.get("license") != "Attribution CC BY" or not row.get("is_available")
            or not row.get("is_streamable") or not (row.get("access") or {}).get("stream")
            or (row.get("remix_of") or {}).get("tracks")
            or any(row.get(k) for k in ("is_stream_gated", "is_download_gated", "is_unlisted",
                                        "cover_original_artist", "cover_original_song_title", "stem_of",
                                        "is_ai_generated", "is_ai_labeled", "ai_attribution_user_id"))):
        return None
    return licensed.recording(PREFIX, key, user.get("name"), row.get("title"), row.get("duration"),
                              "https://audius.co" + row["permalink"], row["license"],
                              (row.get("artwork") or {}).get("150x150"))


async def search(client, query):
    response = await client.get(API + "/search", params={"query": query, "limit": 25})
    response.raise_for_status()
    return [result for row in response.json()["data"] if (result := _track(row))][:8]


def download(ref, dest_base):
    key, *metadata = json.loads(ref)
    if not re.fullmatch(r"[a-zA-Z0-9]{1,40}", key):
        raise ValueError("invalid Audius id")
    return licensed.download(f"{API}/{key}/stream", dest_base, *metadata)
