"""Public podcast discovery and bounded RSS reads. The listener streams enclosures from the publisher."""
import asyncio
import ipaddress
import json
import re
import socket
import time
from collections import deque
from urllib.parse import urlencode, urljoin
from xml.etree import ElementTree as ET

import aiohttp
from yarl import URL

from . import music

MAX_BYTES = 6 * 1024 * 1024
MAX_EPISODES = 120
_slots = music.Gate(8, bg_max=0, line_max=24, wait=3)
_cache: dict[str, tuple[float, dict]] = {}
_searches = deque(maxlen=20)


class InvalidFeed(ValueError):
    pass


def _url(raw: str) -> URL:
    """Accept HTTPS DNS names only. Literal IP addresses would bypass the connector's resolver."""
    try:
        url = URL(raw)
        host = url.raw_host or ""
        if (len(raw) <= 2048 and url.scheme == "https" and url.port == 443 and url.raw_user is None
                and url.raw_password is None and "\\" not in raw and not re.search(r"[\x00-\x20\x7f]", raw)
                and re.fullmatch(r"(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}", host)
                and not host.endswith((".local", ".localhost", ".internal", ".home.arpa"))):
            return url.with_fragment(None)
    except ValueError:
        pass
    raise InvalidFeed


class _PublicDNS(aiohttp.ThreadedResolver):
    async def resolve(self, host, port=0, family=socket.AF_INET):
        # The connector connects to these exact numeric addresses, without another lookup.
        addresses = await super().resolve(host, port, family)
        for address in addresses:
            ip = ipaddress.ip_address(address["host"])
            if ip.version != 4 or not ip.is_global or ip.is_multicast:
                raise InvalidFeed
        return addresses


async def _read(raw: str) -> bytes:
    url = _url(raw)
    connector = aiohttp.TCPConnector(resolver=_PublicDNS(), family=socket.AF_INET)
    async with aiohttp.ClientSession(connector=connector, cookie_jar=aiohttp.DummyCookieJar(),
                                     headers={"Accept-Encoding": "identity", "User-Agent": "Musique/1.0"},
                                     auto_decompress=False) as client:
        for _ in range(5):
            async with client.get(url, allow_redirects=False) as response:
                if response.status in (301, 302, 303, 307, 308) and response.headers.get("Location"):
                    url = _url(urljoin(str(url), response.headers["Location"]))
                    continue
                response.raise_for_status()
                if (response.content_length or 0) > MAX_BYTES:
                    raise InvalidFeed
                body = bytearray()
                async for chunk in response.content.iter_chunked(65536):
                    body.extend(chunk)
                    if len(body) > MAX_BYTES:
                        raise InvalidFeed
                return bytes(body)
    raise InvalidFeed


def _shows(body: bytes) -> dict:
    shows = []
    for item in json.loads(body)["results"][:25]:
        try:
            url = _url(item.get("feedUrl") or "")
        except InvalidFeed:
            continue
        title = item.get("collectionName") or item.get("trackName")
        if title:
            shows.append({"title": title[:250], "author": (item.get("artistName") or "")[:160], "url": str(url)})
    return {"shows": shows}


def _duration(text: str) -> int:
    if not re.fullmatch(r"(?:\d{1,3}:){0,2}\d{1,6}", text.strip()):
        return 0
    seconds = 0
    for part in text.split(":"):
        seconds = seconds * 60 + int(part)
    return seconds


def _cover(node) -> str:
    for image in node.iterfind("{*}image"):
        try:
            return str(_url(image.get("href") or image.findtext("url", "")))
        except InvalidFeed:
            continue
    return ""


def _feed(body: bytes) -> dict:
    try:
        text = body.decode("utf-8-sig")
        if "<!DOCTYPE" in text or "\0" in text or text.count("<") > 160000:
            raise InvalidFeed
        channel = ET.fromstring(text).find("channel")
    except (UnicodeError, ET.ParseError) as exc:
        raise InvalidFeed from exc
    if channel is None or not (title := channel.findtext("title", "").strip()):
        raise InvalidFeed
    episodes, seen = [], set()
    for item in channel.iterfind("item"):
        name = item.findtext("title", "").strip()
        if not name:
            continue
        media = {}
        for enclosure in item.findall("enclosure"):
            try:
                url = _url(enclosure.get("url", ""))
            except InvalidFeed:
                continue
            kind = enclosure.get("type", "").lower().partition("/")[0]
            if kind not in ("audio", "video"):
                path = url.path.lower()
                if path.endswith((".mp4", ".webm", ".m4v", ".mov")):
                    kind = "video"
                elif path.endswith((".mp3", ".m4a", ".ogg", ".aac", ".opus", ".wav")):
                    kind = "audio"
                else:
                    continue
            media.setdefault(kind, str(url))
        if not media:
            continue
        guid = item.findtext("guid", "").strip()[:512] or media.get("video") or media["audio"]
        if guid in seen:
            continue
        seen.add(guid)
        episodes.append({"id": guid, "title": name[:250], "cover": _cover(item),
                         "duration": _duration(item.findtext("{*}duration", "")), **media})
        if len(episodes) == MAX_EPISODES:
            break
    return {"title": title[:250], "cover": _cover(channel),
            "author": channel.findtext("{*}author", "").strip()[:160], "episodes": episodes}


async def load(url: str, *, search=False) -> dict:
    key = ("directory:" if search else "feed:") + url
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < 600:
        return hit[1]

    async def fetch():
        async with _slots.take(), asyncio.timeout(12):
            if search:
                now = time.monotonic()
                if len(_searches) == _searches.maxlen and now - _searches[0] < 60:
                    raise music.Busy
                _searches.append(now)
            try:
                value = await asyncio.to_thread(_shows if search else _feed, await _read(url))
            except InvalidFeed:
                raise
            except (aiohttp.ClientError, OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
                raise music.Busy from exc
            _cache[key] = (time.monotonic(), value)
            music._trim(_cache, 128)
            return value

    return await music._once("podcast:" + key, fetch)


async def search(query: str, country: str) -> dict:
    params = urlencode({"term": query, "country": country, "media": "podcast", "entity": "podcast", "limit": 25})
    return await load("https://itunes.apple.com/search?" + params, search=True)


_video_slots = music.Gate(2, bg_max=0, line_max=8, wait=2)
# Verified publisher uploads remain discoverable during search outages.
_FEATURED = (
    {"id": "QtUyKytRGZ0", "title": "БРЕЙВИК: Что он сделал на том острове? / Серийный номер 24 / МИНАЕВ",
     "author": "МИНАЕВ LIVE"},
    {"id": "AXFbpc5a8mc", "title": "Возможно, у нас есть выбор | ALI", "author": "ALI"},
)


def _words(text):
    return " ".join(re.findall(r"\w+", text.casefold()))


def _video_search(query):
    import yt_dlp

    opts = {"quiet": True, "no_warnings": True, "extract_flat": True, "socket_timeout": 4,
            "retries": 0, "extractor_retries": 0, "playlistend": 10}
    with yt_dlp.YoutubeDL(opts) as ydl:
        data = ydl.extract_info("ytsearch10:" + query, download=False)
        return [{"id": row["id"], "title": row["title"][:250],
                 "author": (row.get("channel") or row.get("uploader") or "")[:160]}
                for row in data["entries"] if row and row.get("title")
                and re.fullmatch(r"[\w-]{11}", row.get("id") or "", re.ASCII)]


async def videos(query: str) -> dict:
    term = _words(query)
    if not term:
        return {"videos": []}
    known = [row for row in _FEATURED if term in _words(row["title"])]
    if any(term == _words(row["title"]) for row in known):
        return {"videos": known}
    key = "youtube:" + query.casefold()
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < 600:
        return hit[1]

    async def fetch():
        try:
            async with _video_slots.take(), asyncio.timeout(8):
                rows = await music._offload(_video_search, query)
        except Exception as exc:
            if known:
                return {"videos": known}
            raise music.Busy from exc
        rows.sort(key=lambda row: _words(row["title"]) != term)
        unique = {}
        for row in known + rows:
            unique.setdefault(row["id"], row)
        value = {"videos": list(unique.values())}
        if rows:
            _cache[key] = (time.monotonic(), value)
            music._trim(_cache, 128)
        return value

    return await music._once("podcast:" + key, fetch)
