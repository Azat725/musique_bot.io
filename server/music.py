"""Search (YouTube Music + other sources) and audio resolution (YouTube, then SoundCloud, then other sources)."""
import array
import asyncio
import base64
import bisect
import contextlib
import itertools
import logging
import multiprocessing
import os
import random
import re
import shutil
import subprocess
import time
import wave
from email.utils import parsedate_to_datetime
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from urllib.parse import urljoin

import httpx
import yt_dlp
from ytmusicapi import YTMusic

from . import config, db, metrics, radio, sources, uploads

log = logging.getLogger("musique.music")

YT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
# any playable track: a YouTube video id or "<source>.<key>" from server/sources
ID_RE = re.compile(r"^(?:[A-Za-z0-9_-]{11}|[a-z]{2}\.[A-Za-z0-9_-]{1,40})$")
_NOISE_RE = re.compile(
    r"\s*[\(\[][^\)\]]*(official|video|audio|lyric|lyrics|visualizer|clip|клип|премьера|mv|hd|4k)[^\)\]]*[\)\]]",
    re.IGNORECASE,
)

_yt = YTMusic()
_meta: dict[str, dict] = {}
_search_cache: dict[str, tuple[float, list]] = {}
_home_cache: tuple[float, dict] | None = None
_collection_cache: dict[str, tuple[float, list]] = {}
_artist_names: dict[str, str] = {}  # native search hits used when a channel page is unavailable
_artist_cache: dict[str, tuple[float, dict | None]] = {}  # artists, albums and name lookups
ARTIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{10,64}$")
ALBUM_ID_RE = re.compile(r"^MPRE[A-Za-z0-9_-]{5,60}$")
_home_lock = asyncio.Lock()
_NICE = shutil.which("nice")  # Linux (the VPS); elsewhere background encodes simply run at normal priority
FFMPEG_TIMEOUT = 300
_yt_blocked_until = 0.0
_yt_probing = False
_yt_backoff = 0

AUDIO_EXTS = {".m4a", ".mp3", ".webm", ".opus", ".ogg"}
LITE_DIR = config.CACHE_DIR / "lite"
LITE_DIR.mkdir(exist_ok=True)

GENRES = {
    "pop": "Pop",
    "hiphop": "Hip Hop",
    "rock": "Rock Music",
    "dance": "Dance & Electronic",
    "latin": "Latin",
    "jazz": "Jazz",
}


# ---------- who goes first: someone pressing play, then their next track, then work further ahead ----------

PLAY, NEXT, BG = 0, 1, 2


class Busy(Exception):
    """No room now: background work dropped because the line is long, or someone pressing play who would wait too
    long. The API answers 503 and the Mini App asks again a little later."""


class Ticket:
    """A place in a gate's line. Its priority can go up while it waits: a prefetch of the track someone then presses
    play on moves to the front with them."""

    def __init__(self, priority: int):
        self.priority, self.future, self.gate = priority, None, None

    def promote(self, priority: int) -> None:
        if priority < self.priority:
            self.priority = priority
            if self.gate and self.future and not self.future.done():
                self.gate._reorder()


class Gate:
    """`size` slots handed out by priority. Background work (BG) takes at most `bg_max` of them, and when `drop` is
    asked and `bg_line` others already wait, it gives up at once (Busy) instead of queueing: someone pressing play is
    never stuck behind a crowd of prefetches. Play and next-track waits are bounded too: at most `line_max` wait,
    each at most `wait` seconds, then Busy (a clear "try again" beats a request hanging for minutes)."""

    def __init__(self, size: int, bg_max: int, bg_line: int = 12, line_max: int = 160, wait: float = 45):
        self.free, self.bg_max, self.bg_line, self.line_max, self.wait = size, bg_max, bg_line, line_max, wait
        self.bg = 0  # background jobs running
        self._line: list[tuple[int, int, Ticket]] = []  # (priority, order, ticket), best first
        self._order = itertools.count()

    def _fits(self, priority: int) -> bool:
        return self.free > 0 and (priority != BG or self.bg < self.bg_max)

    def _grab(self, priority: int) -> None:
        self.free -= 1
        self.bg += priority == BG

    def _reorder(self) -> None:
        self._line = sorted((t.priority, order, t) for _, order, t in self._line)
        self._hand_out()

    def _hand_out(self) -> None:
        for entry in list(self._line):  # the best waiting jobs that may run now
            if not self.free:
                break
            ticket = entry[2]
            if ticket.future.done():  # given up already (cancelled): never hand it a slot it would not give back
                self._line.remove(entry)
            elif self._fits(ticket.priority):
                self._line.remove(entry)
                self._grab(ticket.priority)
                ticket.future.set_result(ticket.priority)

    def _leave(self, priority: int) -> None:
        self.free += 1
        self.bg -= priority == BG
        self._hand_out()

    @property
    def waiting(self) -> int:
        return len(self._line)

    @contextlib.asynccontextmanager
    async def take(self, priority: int | Ticket = PLAY, drop: bool = False):
        ticket = priority if isinstance(priority, Ticket) else Ticket(priority)
        if self._fits(ticket.priority):  # whoever waits cannot use this slot (or nobody waits): it is ours
            self._grab(ticket.priority)
            held = ticket.priority
        else:
            if ticket.priority == BG:
                if drop and sum(1 for p, _, _ in self._line if p == BG) >= self.bg_line:
                    raise Busy
            elif sum(1 for p, _, _ in self._line if p != BG) >= self.line_max:
                raise Busy
            ticket.future, ticket.gate = asyncio.get_running_loop().create_future(), self
            entry = (ticket.priority, next(self._order), ticket)
            bisect.insort(self._line, entry)
            try:
                # background work waits as long as it takes (it is dropped up front instead); a person does not
                held = await (ticket.future if ticket.priority == BG else asyncio.wait_for(asyncio.shield(ticket.future), self.wait))
            except (asyncio.CancelledError, asyncio.TimeoutError) as e:
                if ticket.future.done() and not ticket.future.cancelled():  # the slot was handed over just as we gave up
                    self._leave(ticket.future.result())
                else:
                    ticket.future.cancel()
                    self._line = [x for x in self._line if x[2] is not ticket]
                if isinstance(e, asyncio.TimeoutError):
                    raise Busy from None
                raise
        try:
            yield
        finally:
            self._leave(held)


# sized for the 6-core VPS: six downloads from YouTube at once and four encoders (slowed / reverb renders, offline
# copies), which leaves two cores for yt-dlp and the API; background work never takes more than two of either
DOWNLOADS = 6
downloads = Gate(DOWNLOADS, bg_max=2)


def status() -> dict:
    """For the owner's /status: the downloads' line and whether YouTube is refusing us now."""
    return {"slots": DOWNLOADS - downloads.free, "slots_total": DOWNLOADS, "waiting": downloads.waiting,
            "yt_pause": max(0.0, _yt_blocked_until - time.time()), "yt_probe": bool(_yt_blocked_until and time.time() >= _yt_blocked_until),
            "files": len(_files), "yt_version": yt_dlp.version.__version__}


def cache_bytes() -> int:
    total = 0
    for path in list(_files.values()):
        try:
            total += path.stat().st_size
        except OSError:
            pass
    return total
encoders = Gate(4, bg_max=2)
# offline copies for phones: at most two at a time for the whole server, always as background work
_save_slots = asyncio.Semaphore(2)
# ffmpeg has threads of its own: renders never take the threads searches and lyrics run in
_ffmpeg = ThreadPoolExecutor(6, thread_name_prefix="ffmpeg")
DOWNLOAD_DEADLINE = 120  # seconds for one download, whatever hangs inside it (a stalled socket, a stuck HLS segment)

# YouTube and SoundCloud downloads run in processes of their own: yt-dlp is busy Python (pages, signatures), and in
# threads it would hold the interpreter lock every other request needs. Tests run without them, in threads.
_procs: ProcessPoolExecutor | None = None
_stuck = 0  # downloads past their deadline since the workers were started: each may still hold a worker


def start_workers() -> None:
    global _procs, _stuck
    if _procs is None:
        _procs, _stuck = ProcessPoolExecutor(DOWNLOADS, mp_context=multiprocessing.get_context("spawn")), 0
        # start them all now: a worker is otherwise started on its first job, and starting one stalls the server
        for _ in range(DOWNLOADS):
            _procs.submit(time.sleep, 2)


def stop_workers() -> None:
    global _procs
    if _procs:
        _procs.shutdown(wait=False, cancel_futures=True)
        _procs = None


def _restart_workers(broken: ProcessPoolExecutor) -> None:
    """Fresh workers, once: several downloads see the same broken pool at the same moment."""
    if _procs is broken:
        log.warning("download workers broke or hung, restarting them")
        stop_workers()
        start_workers()


def _in_worker(fn, *args):
    try:
        return fn(*args)
    except Exception as e:  # yt-dlp's own errors do not always survive the trip between processes; their text does
        if fn is _yt_download:
            raise _DownloadRefusal(str(e), _retry_after(e)) from None
        raise RuntimeError(str(e)) from None


async def _offload(fn, *args):
    global _stuck
    pool = _procs
    if pool:
        try:
            return await asyncio.wait_for(asyncio.get_running_loop().run_in_executor(pool, _in_worker, fn, *args),
                                          DOWNLOAD_DEADLINE)
        except asyncio.TimeoutError:
            _stuck += 1
            if _stuck >= 3:  # half the workers may be stuck: the pool would slowly stop working
                _restart_workers(pool)
            raise RuntimeError("download took too long") from None
        except BrokenProcessPool:  # a worker died (out of memory, killed): start fresh ones, run this one here
            _restart_workers(pool)
    return await asyncio.wait_for(asyncio.to_thread(fn, *args), DOWNLOAD_DEADLINE)


async def _ff(fn, *args):
    return await asyncio.get_running_loop().run_in_executor(_ffmpeg, fn, *args)


# ---------- metadata ----------

def _cover(thumbs: list, size: int = 544, crop: bool = False) -> str:
    if not thumbs:
        return ""
    url = thumbs[-1]["url"]
    if "googleusercontent.com" in url:
        # crop: artist photos are wide banners; -p crops them to a square around the subject
        return re.sub(r"=w\d+-h\d+.*$", f"=w{size}-h{size}{'-p' if crop else ''}-l90-rj", url)
    if "i.ytimg.com" in url:
        # hq720 has no letterbox bars (hqdefault does); the client falls back to mqdefault
        return re.sub(r"/[a-z0-9_]+\.jpg.*$", "/hq720.jpg", url)
    return url


def _duration(r: dict) -> int:
    if r.get("duration_seconds"):
        return int(r["duration_seconds"])
    text = r.get("duration") or r.get("length") or ""
    secs = 0
    for part in text.split(":"):
        if part.isdigit():
            secs = secs * 60 + int(part)
    return secs


def _clean(title: str, artist: str) -> tuple[str, str]:
    title = _NOISE_RE.sub("", title).strip()
    title = title.split(" | ")[0].strip()
    parts = re.split(r"\s+[-–—]\s+", title, maxsplit=1)
    if len(parts) == 2:
        left, right = (p.strip() for p in parts)
        a = artist.lower()
        if not a or a in left.lower() or left.lower() in a:
            artist, title = left, right
        elif a in right.lower() or right.lower() in a:  # "Title — Artist"
            title = left
    return title, artist


def normalize(r: dict) -> dict | None:
    vid = r.get("videoId")
    if not vid or not YT_ID_RE.match(vid):
        return None
    artists = [a for a in (r.get("artists") or []) if a.get("name")]
    artist = ", ".join(a["name"] for a in artists)
    if sources.alternate(r.get('title') or '') or sources.alternate(artist):
        return None
    title, artist = _clean(r.get("title") or "", artist)
    track = {
        "id": vid,
        "title": title or "—",
        "artist": artist or "—",
        "duration": _duration(r),
        "cover": _cover(r.get("thumbnails") or r.get("thumbnail") or []),
        # the first artist with a channel: the artist card opens from it
        "artist_id": next((a["id"] for a in artists if a.get("id") and ARTIST_ID_RE.match(a["id"])), ""),
    }
    album = r.get("album") or {}
    if (isinstance(album, dict) and r.get("videoType") == "MUSIC_VIDEO_TYPE_ATV" and track["artist_id"] and
            ALBUM_ID_RE.fullmatch(album.get("id") or "") and track["duration"] > 0):
        track.update(release_id=album["id"], release=album.get("name") or "")
    _meta[vid] = track
    _trim(_meta, 5000)
    return track


def _trim(cache: dict, limit: int) -> None:
    """Drop the oldest entries (dicts keep insertion order) so long-running caches stay bounded."""
    try:
        while len(cache) > limit:
            cache.pop(next(iter(cache)))
    except (KeyError, RuntimeError, StopIteration):  # another chart thread trimmed it at the same moment
        pass


_claimed: dict[str, dict] = {}  # what clients said a track is: fine for a caption, never for finding its audio


def remember(track: dict) -> None:
    _claimed[track["id"]] = track
    _trim(_claimed, 5000)


async def track_meta(vid: str, trusted: bool = False) -> dict | None:
    """Title, artist and duration of a track. `trusted`: only what the server itself learned (its own searches,
    YouTube Music), used to look for the same song elsewhere: a made-up title must not decide what everyone hears."""
    if vid.startswith("up."):
        return await db.get_track(vid)
    if vid in _meta:
        return _meta[vid]
    if not trusted:
        if vid in _claimed:
            return _claimed[vid]
        stored = await db.get_track(vid)
        if stored:
            return stored
    if sources.is_external(vid):
        return None
    try:
        data = await asyncio.to_thread(_yt.get_watch_playlist, vid, limit=1)
        if data.get("tracks") and data["tracks"][0].get("videoId") == vid:
            return normalize(data["tracks"][0])
    except Exception:
        log.exception("meta lookup failed for %s", vid)
    return None


# ---------- search & home ----------

SEARCH_CACHE = 4000  # queries (and suggestions, artists, other sources) kept for ten minutes
_flights: dict[str, asyncio.Future] = {}


async def _once(key: str, make):
    """Everyone asking the same thing at the same moment shares one call: a hundred people opening the same search
    cost YouTube Music one request, not a hundred."""
    fut = _flights.get(key)
    if fut is None:
        fut = _flights[key] = asyncio.ensure_future(make())

        def done(f: asyncio.Future) -> None:
            if _flights.get(key) is f:
                del _flights[key]
            if not f.cancelled():
                f.exception()  # retrieved, even when every caller has gone
        fut.add_done_callback(done)
    return await asyncio.shield(fut)


async def search(query: str, limit: int = 30, videos: bool = True) -> list[dict]:
    """Songs from YouTube Music, plus music videos unless `videos` is off (the 'Tracks' search mode)."""
    query = query.strip()[:200]
    if not query:
        return []
    key = f'{"all" if videos else "songs"}:{limit}:{query.lower()}'
    cached = _search_cache.get(key)
    if cached and time.time() - cached[0] < 600:
        return cached[1]
    return await _once("search:" + key, lambda: _search(query, key, limit, videos))


async def _search(query: str, key: str, limit: int, videos: bool) -> list[dict]:
    songs, clips = await asyncio.gather(
        asyncio.to_thread(_yt.search, query, filter="songs", limit=limit),
        asyncio.to_thread(_yt.search, query, filter="videos", limit=15) if videos else asyncio.sleep(0, []),
        return_exceptions=True,
    )
    out, seen = [], set()
    for batch in (songs, clips):
        if isinstance(batch, Exception):
            log.warning("search batch failed: %s", batch)
            continue
        for r in batch:
            if batch is clips and r.get('videoType') != 'MUSIC_VIDEO_TYPE_OMV':
                continue
            if r.get('videoType') == 'MUSIC_VIDEO_TYPE_UGC':
                continue
            t = normalize(r)
            if t and t["id"] not in seen:
                seen.add(t["id"])
                out.append(t)
    if not isinstance(songs, Exception):  # a failed search is asked again next time, not remembered as "nothing"
        _search_cache[key] = (time.time(), out)
        _trim(_search_cache, SEARCH_CACHE)
    return out


async def suggestions(query: str, limit: int = 8) -> list[str]:
    """What YouTube Music would complete the query with, for the search box as the user types. Never raises."""
    query = query.strip()[:100]
    if not query:
        return []
    key = "suggest:" + query.lower()
    cached = _search_cache.get(key)
    if cached and time.time() - cached[0] < 600:
        return cached[1]
    try:
        found = await _once(key, lambda: asyncio.to_thread(_yt.get_search_suggestions, query))
    except Exception as e:
        log.info("suggestions failed for %r: %s", query, str(e)[:120])
        return []
    out = [s.strip() for s in found if isinstance(s, str) and s.strip()][:limit]
    _search_cache[key] = (time.time(), out)
    _trim(_search_cache, SEARCH_CACHE)
    return out


# Catalog-only artists need an ID that still resolves after a process restart.
CATALOG_ID_PATTERN = r"cat_[A-Za-z0-9_-]{2,1067}"


async def _catalog_tracks(name: str) -> list[dict]:
    songs = await search(name, videos=False)
    matches = [t for t in songs if t["artist"].casefold() == name.casefold()]
    if matches:
        return matches
    matches = [t for t in await search_more(name) if t["artist"].casefold() == name.casefold()]
    return matches or radio.ready_artist_tracks(name)


async def search_artists(query: str, limit: int = 12) -> list[dict]:
    query = query.strip()[:200]
    if not query:
        return []
    key = f"artists:{limit}:{query.lower()}"
    cached = _search_cache.get(key)
    if cached and time.time() - cached[0] < 600:
        return cached[1]
    try:
        found = await _once(key, lambda: asyncio.to_thread(_yt.search, query, filter="artists", limit=limit))
    except Exception as e:
        log.warning("artist search failed: %s", str(e)[:160])
        found = []
    out = [{"id": r["browseId"], "name": r.get("artist") or r.get("title") or "",
            "cover": _cover(r.get("thumbnails") or [], 300, crop=True), "subscribers": r.get("subscribers") or ""}
           for r in found if r.get("browseId") and ARTIST_ID_RE.match(r["browseId"])]
    for row in out:
        if row["name"]:
            _artist_names[row["id"]] = row["name"]
    _trim(_artist_names, 2000)
    if not out:
        tracks = await _catalog_tracks(query)
        if not tracks:
            return []
        name = tracks[0]["artist"]
        encoded = base64.urlsafe_b64encode(name.encode()).decode().rstrip("=")
        out = [{"id": "cat_" + encoded, "name": name, "cover": tracks[0]["cover"], "subscribers": ""}]
    _search_cache[key] = (time.time(), out)
    _trim(_search_cache, SEARCH_CACHE)
    return out


async def search_more(query: str) -> list[dict]:
    """Results from the other sources (Zaycev, Bandcamp, Jamendo, Internet Archive, Rutube)."""
    query = query.strip()[:200]
    if not query:
        return []
    key = "more:" + query.lower()
    cached = _search_cache.get(key)
    if cached and time.time() - cached[0] < 600:
        return cached[1]
    out = await _once(key, lambda: sources.search(query))
    for t in out:
        _meta[t["id"]] = t
    _trim(_meta, 5000)
    _search_cache[key] = (time.time(), out)
    _trim(_search_cache, SEARCH_CACHE)
    return out


def _playlist_tracks(playlist_id: str, limit: int = 40) -> list[dict]:
    data = _yt.get_playlist(playlist_id, limit=limit)
    return [t for t in (normalize(r) for r in data.get("tracks", [])) if t]


def _build_home() -> dict:
    """Genres only: the home screen shows no charts (the user's recent and recommended tracks come from elsewhere)."""
    genres = []
    try:
        us = _yt.get_charts("US")
        for g in us.get("genres", []):
            title = g.get("title", "")
            for key, needle in GENRES.items():
                if needle.lower() in title.lower() and key not in {x["key"] for x in genres}:
                    genres.append({"key": key, "id": g["playlistId"]})
    except Exception:
        log.exception("genres failed")
    return {"sections": [], "genres": genres}


async def recommend(history: list[dict]) -> list[dict]:
    """'For you': YouTube Music radio from the last tracks played, minus what was already heard."""
    seeds = [t["id"] for t in history if YT_ID_RE.match(t["id"])][:3]
    if not seeds:  # nothing played yet
        return []
    heard = {t["id"] for t in history}

    def build() -> list[dict]:
        out, seen, failed = [], set(heard), 0
        for vid in seeds:
            try:
                data = _yt.get_watch_playlist(vid, radio=True, limit=25)
            except Exception as e:
                log.info("radio for %s failed: %s", vid, str(e)[:120])
                failed += 1
                if failed == len(seeds):  # nothing came back: not an empty answer to keep for an hour
                    raise
                continue
            for r in data.get("tracks", []):
                t = normalize(r)
                if t and t["id"] not in seen:
                    seen.add(t["id"])
                    out.append(t)
        random.shuffle(out)
        return out[:20]

    return await _cached("rec:" + ",".join(seeds), build) or []


async def home() -> dict:
    global _home_cache
    async with _home_lock:  # simultaneous cold requests build the page once
        if _home_cache and time.time() - _home_cache[0] < 3600:
            return _home_cache[1]
        data = await asyncio.to_thread(_build_home)
        # an unreachable YouTube Music is asked again in a minute, not by every request standing in this line
        _home_cache = (time.time() if data["genres"] else time.time() - 3540, data)
        return data


async def collection(playlist_id: str) -> list[dict]:
    if not re.match(r"^[A-Za-z0-9_-]{10,64}$", playlist_id):
        return []
    cached = _collection_cache.get(playlist_id)
    if cached and time.time() - cached[0] < 3600:
        return cached[1]
    tracks = await _once("collection:" + playlist_id, lambda: asyncio.to_thread(_playlist_tracks, playlist_id, 60))
    _collection_cache[playlist_id] = (time.time(), tracks)
    _trim(_collection_cache, 500)
    return tracks


# ---------- artists & albums ----------

async def _cached(key: str, build, ttl: int = 3600):
    hit = _artist_cache.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    try:
        value = await _once("built:" + key, lambda: asyncio.to_thread(build))
    except Exception as e:
        log.warning("%s failed: %s", key, str(e)[:160])
        return None
    _artist_cache[key] = (time.time(), value)
    _trim(_artist_cache, 2000)
    return value


def _releases(data: dict, key: str) -> list[dict]:
    return [{"id": x["browseId"], "title": x.get("title") or "", "year": x.get("year") or "",
             "cover": _cover(x.get("thumbnails") or [], 400)}
            for x in (data.get(key) or {}).get("results", []) if x.get("browseId")]


def _build_artist(artist_id: str) -> dict:
    a = _yt.get_artist(artist_id)
    songs = a.get("songs") or {}
    tracks = [t for t in (normalize(r) for r in songs.get("results", [])) if t]
    for t in tracks:
        t["artist_id"] = t["artist_id"] or artist_id
    related = [{"id": x["browseId"], "name": x.get("title") or "", "cover": _cover(x.get("thumbnails") or [], 300, crop=True)}
               for x in (a.get("related") or {}).get("results", []) if x.get("browseId")]
    return {
        "id": artist_id,
        "name": a.get("name") or "",
        "cover": _cover(a.get("thumbnails") or [], 720, crop=True),
        "description": (a.get("description") or "").strip()[:900],
        "listeners": a.get("monthlyListeners") or "",
        "subscribers": a.get("subscribers") or "",
        "songs_id": songs.get("browseId") or "",  # playlist with all of the artist's songs
        "tracks": tracks,
        "albums": _releases(a, "albums"),
        "singles": _releases(a, "singles"),
        "related": related,
    }


async def artist(artist_id: str) -> dict | None:
    if artist_id.startswith("cat_") and re.fullmatch(CATALOG_ID_PATTERN, artist_id):
        encoded = artist_id[4:]
        try:
            name = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode()
        except ValueError:
            return None
        if not name.strip() or len(name) > 200:
            return None
        tracks = await _catalog_tracks(name)
    elif ARTIST_ID_RE.fullmatch(artist_id):
        profile = await _cached("artist:" + artist_id, lambda: _build_artist(artist_id))
        if profile and profile["name"]:
            return profile
        tracks = [t for t in _meta.copy().values() if t.get("artist_id") == artist_id][:30]
        if not tracks and (name := _artist_names.get(artist_id)):
            tracks = await _catalog_tracks(name)
    else:
        return None
    if not tracks:
        return None
    return {"id": artist_id, "name": tracks[0]["artist"], "cover": tracks[0]["cover"],
            "description": "", "listeners": "", "subscribers": "", "songs_id": "",
            "tracks": tracks, "albums": [], "singles": [], "related": []}


async def find_artist(name: str) -> str | None:
    name = name.strip()[:200]
    if not name or name == "—":
        return None
    rows = await search_artists(name)
    return next((row["id"] for row in rows if row["name"].casefold() == name.casefold()), None)


def _build_album(browse_id: str) -> dict:
    a = _yt.get_album(browse_id)
    thumbs = a.get("thumbnails") or []
    tracks = []
    for r in a.get("tracks", []):
        if not (r.get("thumbnails") or r.get("thumbnail")):
            r = {**r, "thumbnails": thumbs}  # album tracks come without their own covers
        t = normalize(r)
        if t:
            if r.get("videoType") == "MUSIC_VIDEO_TYPE_ATV" and t["artist_id"] and t["duration"] > 0:
                t = {**t, "release_id": browse_id, "release": a.get("title") or ""}
            tracks.append(t)
    return {
        "id": browse_id,
        "title": a.get("title") or "",
        "artist": ", ".join(x["name"] for x in a.get("artists") or [] if x.get("name")),
        "year": a.get("year") or "",
        "cover": _cover(thumbs),
        "tracks": tracks,
    }


async def album(browse_id: str) -> dict | None:
    if not ALBUM_ID_RE.match(browse_id):
        return None
    return await _cached("album:" + browse_id, lambda: _build_album(browse_id))


# ---------- audio resolution ----------

def _ydl_opts(**extra) -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "js_runtimes": {"node": {}},
        "socket_timeout": 15,
        "noprogress": True,
        "concurrent_fragment_downloads": 8,
    }
    if config.FFMPEG:
        opts["ffmpeg_location"] = config.FFMPEG
    opts.update(extra)
    return opts


def _yt_opts(**extra) -> dict:
    opts = _ydl_opts(**extra)
    if config.COOKIES_FILE.exists():
        opts["cookiefile"] = str(config.COOKIES_FILE)
    return opts


def mime_for(ext: str) -> str:
    return {"m4a": "audio/mp4", "mp4": "audio/mp4", "mp3": "audio/mpeg", "webm": "audio/webm",
            "opus": "audio/ogg", "ogg": "audio/ogg", "aac": "audio/aac"}.get(ext, "audio/mpeg")


def _on_disk(vid: str) -> Path | None:
    for ext in AUDIO_EXTS:
        p = config.CACHE_DIR / f"{vid}{ext}"
        if p.is_file() and p.stat().st_size > 0:
            return p
    return None


# which tracks are downloaded: read from disk once at start (index_cache), then kept up to date, so a request never
# lists a folder of tens of thousands of files (that listing stalled the whole server on every play)
_files: dict[str, Path] = {}
_indexed = False


def original_key(vid: str) -> str:
    return "yt-" + vid if YT_ID_RE.fullmatch(vid) else vid


def is_fallback(vid: str, path: Path) -> bool:
    return bool(YT_ID_RE.fullmatch(vid) and _files.get(vid) == path)


def index_cache(fallback_ids: set[str] | frozenset[str] = frozenset()) -> None:
    """Fill the index from the cache folder (run in a thread at start; also removes downloads cut off mid-way)."""
    global _indexed
    found: dict[str, Path] = {}
    with os.scandir(config.CACHE_DIR) as entries:
        for e in entries:
            if not e.is_file():
                continue
            name, ext = os.path.splitext(e.name)
            if ext in (".part", ".raw", ".size"):
                with contextlib.suppress(OSError):
                    os.unlink(e.path)
            elif ext in AUDIO_EXTS and e.stat().st_size > 0:
                # Older versions used the bare video id for both sources. Only a verified match marks a backup.
                key = name if name in fallback_ids else original_key(name)
                found[key] = Path(e.path)
    _files.clear()
    _files.update(found)
    _indexed = True
    log.info("cache index: %d tracks", len(found))


def _cache_entry(vid: str) -> Path | None:
    if not _indexed:  # tests, and the first moments after start
        return _on_disk(vid)
    path = _files.get(vid)
    if path and not path.exists():  # removed behind our back
        _files.pop(vid, None)
        return None
    return path


_retry_original: dict[str, float] = {}


def _cached_file(vid: str) -> Path | None:
    key = original_key(vid)
    path = _cache_entry(key)
    if path or key == vid:
        return path
    now = time.time()
    if ((_yt_probing and vid not in _downloads) or now < _yt_blocked_until
            or (not _yt_blocked_until and now < _retry_original.get(vid, 0))):
        return _cache_entry(vid)
    return None


def _keep(vid: str, path: Path, *, fallback: bool = False) -> Path:
    if path.parent == config.CACHE_DIR:
        _files[vid if fallback else original_key(vid)] = path
    return path


def _yt_download(vid: str) -> Path:
    key = original_key(vid)
    marker = config.CACHE_DIR / f'{key}.size'
    announced = False

    def progress(event):
        nonlocal announced
        if (not announced and event['status'] == 'downloading' and event.get('total_bytes') and
                event.get('info_dict', {}).get('protocol') in ('http', 'https') and
                event.get('tmpfilename') == str(config.CACHE_DIR / f'{key}.m4a.part')):
            marker.write_text(f".m4a {event['total_bytes']}")
            announced = True

    opts = _yt_opts(format="140/bestaudio[ext=m4a]/bestaudio", retries=1, fragment_retries=1,
                    extractor_retries=1, skip_unavailable_fragments=False,
                    progress_hooks=[progress], outtmpl=str(config.CACHE_DIR / f"{key}.%(ext)s"))
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.download([f"https://www.youtube.com/watch?v={vid}"])
    finally:
        marker.unlink(missing_ok=True)
    path = _on_disk(key)
    if not path:
        raise RuntimeError("download produced no file")
    return path


def _sc_pick(meta: dict) -> list[str]:
    query = f"{meta['artist']} {meta['title']}" if meta["artist"] != "—" else meta["title"]
    with yt_dlp.YoutubeDL(_ydl_opts(skip_download=True, extract_flat=True)) as ydl:
        res = ydl.extract_info(f"scsearch10:{query}", download=False)
    matches = []
    for e in res.get("entries") or []:
        if e and _sc_matches(meta, e):
            matches.append(e['url'])
    return matches[:4]


def _sc_matches(meta: dict, entry: dict) -> bool:
    raw = entry.get('title') or ''
    if sources.alternate(raw):
        return False
    artist = entry.get('artist') or entry.get('uploader') or ''
    if sources.words(artist) != sources.words(meta['artist']):
        return False
    title, artist = _clean(raw, artist)
    return sources.same_recording(meta, artist, title, entry.get('duration') or 0)


def _fetch_hls(playlist_url: str, headers: dict, dest: Path) -> None:
    """Download an fMP4 HLS playlist with parallel segment requests (much faster than sequential)."""
    raw, tmp = dest.with_suffix(".raw"), dest.with_suffix(".part")
    with httpx.Client(headers=headers, timeout=20, follow_redirects=True) as client:
        lines = client.get(playlist_url).raise_for_status().text.splitlines()
        init = next((re.search(r'URI="([^"]+)"', l).group(1) for l in lines if l.startswith("#EXT-X-MAP")), None)
        segments = [urljoin(playlist_url, l) for l in lines if l and not l.startswith("#")]
        if init:
            segments.insert(0, urljoin(playlist_url, init))
        with raw.open('wb') as output, ThreadPoolExecutor(max_workers=8) as pool:
            for offset in range(0, len(segments), 8):
                output.writelines(pool.map(lambda url: client.get(url).raise_for_status().content, segments[offset:offset + 8]))
    if config.FFMPEG:
        # remux to a regular (non-fragmented) m4a so every player can seek in it
        subprocess.run([config.FFMPEG, "-y", "-loglevel", "error", "-i", str(raw), "-c", "copy",
                        "-movflags", "+faststart", "-f", "mp4", str(tmp)], check=True, timeout=FFMPEG_TIMEOUT,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        raw.unlink(missing_ok=True)
        tmp.replace(dest)
    else:
        raw.replace(dest)


def _sc_info(url: str) -> dict | Exception:
    opts = _ydl_opts(skip_download=True, format="hls_aac_160k/hls_aac_96k/http_mp3_128/bestaudio")
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            return ydl.extract_info(url, download=False)
    except Exception as e:  # DRM, geo-blocks, etc.
        return e


def _sc_download(vid: str, meta: dict, known=None, skip=None) -> tuple[Path, str]:
    last_error: Exception | None = None
    # candidates in score order, resolved one at a time: the best one usually works
    for url in dict.fromkeys([known] if known else _sc_pick(meta)):
        if url == skip:
            continue
        info = _sc_info(url)
        if isinstance(info, Exception):
            last_error = info
            continue
        if (info.get("duration") or 0) <= 31 or not _sc_matches(meta, info):
            continue
        try:
            headers = info.get("http_headers") or {}
            if info.get("protocol", "").startswith("m3u8"):
                dest = config.CACHE_DIR / f"{vid}.m4a"
                try:
                    _fetch_hls(info["url"], headers, dest)
                finally:
                    dest.with_suffix('.raw').unlink(missing_ok=True)
                    dest.with_suffix('.part').unlink(missing_ok=True)
            else:
                dest = config.CACHE_DIR / f"{vid}.{info.get('ext', 'mp3')}"
                sources.stream_to(info['url'], dest, headers)
            return dest, url
        except Exception as e:  # DRM, geo-blocks, etc. — try next candidate
            last_error = e
    raise RuntimeError(f"no SoundCloud match: {last_error}")


def _prune_cache() -> None:
    """Delete the files heard longest ago until the cache fits (serving a file marks it as heard, see _touch)."""
    files = []
    for p in config.CACHE_DIR.rglob("*"):
        # never a download in progress, nor the reverb rooms
        if p.suffix not in (".part", ".raw", ".size") and not p.name.startswith("ir_"):
            try:
                if p.is_file():
                    st = p.stat()
                    # Keep original audio longer than disposable effects and alternate encodings.
                    original = p.parent == config.CACHE_DIR and not is_fallback(p.stem, p)
                    files.append((st.st_mtime + (86400 if original else 0), st.st_size, p))
            except OSError:  # gone between the listing and the look at it
                pass
    files.sort()
    total = sum(size for _, size, _ in files)
    for _, size, p in files:
        if total <= config.CACHE_LIMIT_BYTES:
            break
        try:
            p.unlink(missing_ok=True)
            total -= size
            if p.parent == config.CACHE_DIR:
                key = p.stem if _files.get(p.stem) == p else original_key(p.stem)
                if _files.get(key) == p:
                    _files.pop(key, None)
        except OSError:  # being served right now (Windows locks open files)
            pass


PRUNE_EVERY = 60  # seconds: walking tens of thousands of files after every download would cost more than they do
_pruned_at = 0.0
_background: set[asyncio.Task] = set()


def _prune_soon() -> None:
    global _pruned_at
    if time.time() - _pruned_at < PRUNE_EVERY:
        return
    _pruned_at = time.time()
    _spawn(asyncio.to_thread(_prune_cache))


def _spawn(coro) -> asyncio.Task:
    """A task nobody waits for: kept alive until it ends, its failure logged rather than lost."""
    task = asyncio.create_task(coro)
    _background.add(task)

    def done(t: asyncio.Task) -> None:
        _background.discard(t)
        if not t.cancelled() and t.exception():
            log.warning("background job failed: %s", str(t.exception())[:200])
    task.add_done_callback(done)
    return task


_recent_touches: dict[Path, float] = {}


def _touch(path: Path) -> Path:
    """Mark a cached file as just heard, so the tidy-up keeps what people listen to."""
    now = time.monotonic()
    if now - _recent_touches.get(path, -1e9) < 60:
        return path
    try:
        os.utime(path)
        _recent_touches.pop(path, None)
        _recent_touches[path] = now
        _trim(_recent_touches, 5000)
    except OSError:
        pass
    return path


# why a track could not be played, so the Mini App can say it in words (GET /api/why/{id})
_why: dict[str, str] = {}
_WHY_PATTERNS = (
    ("region", ("in your country", "not available in your region", "geo restrict", "geo-restrict")),
    ("age", ("confirm your age", "age-restricted", "age restricted", "inappropriate for some users")),
    ("youtube", ("not a bot", "too many requests")),
    ("removed", ("private video", "video unavailable", "has been removed", "no longer available", "account associated",
                 "terminated", "copyright")),
    ("youtube", ("sign in",)),
)
WHY_REASONS = ("region", "removed", "age", "youtube", "notfound", "busy")


def why_reason(e: Exception) -> str:
    """'region' | 'removed' | 'age' | 'youtube' | '' (nothing recognisable in the error)."""
    msg = str(e).lower()
    for reason, needles in _WHY_PATTERNS:
        if any(n in msg for n in needles):
            return reason
    return "youtube" if re.search(r"(?<![\w-])(?:403|429)(?![\w-])", msg) else ""


def note_failure(vid: str, e: Exception | None = None) -> None:
    """Remember the most telling reason a track failed: a specific one beats a vague one."""
    reason = why_reason(e) if e else ""
    if reason or vid not in _why:
        _why[vid] = reason or ("youtube" if time.time() < _yt_blocked_until else "notfound")
        _trim(_why, 2000)


def note_busy(vid: str) -> None:
    _why[vid] = "busy"  # the next try may well work: said as such, not as a reason the track is gone
    _trim(_why, 2000)


def failure(vid: str) -> str:
    return _why.get(vid, "")


_block_hits: dict[str, float] = {}
BLOCK_HITS, BLOCK_WINDOW, BLOCK_PAUSE = 3, 120, 300


class _DownloadRefusal(RuntimeError):
    def __init__(self, message, retry_after):
        super().__init__(message, retry_after)
        self.retry_after = retry_after

    def __str__(self):
        return self.args[0]


def _retry_after(error):
    seen = set()
    while error and id(error) not in seen:
        seen.add(id(error))
        if isinstance(error, _DownloadRefusal):
            return error.retry_after
        headers = getattr(error, 'headers', None) or getattr(getattr(error, 'response', None), 'headers', {})
        value = (headers or {}).get('Retry-After')
        if value:
            try:
                return max(0, int(value))
            except ValueError:
                try:
                    return max(0, parsedate_to_datetime(value).timestamp() - time.time())
                except (TypeError, ValueError, OverflowError):
                    pass
        error = (getattr(error, 'cause', None) or error.__cause__ or error.__context__
                 or (getattr(error, 'exc_info', None) or (None, None))[1])
    return 0


def _mark_if_blocked(vid, error, probe=False):
    global _yt_blocked_until, _yt_backoff
    delay = _retry_after(error)
    reason = why_reason(error)
    if not delay and (reason in ("region", "removed", "age") or not (probe or reason == "youtube")):
        return
    now = time.time()
    for track in list(_block_hits):
        if now - _block_hits[track] >= BLOCK_WINDOW:
            del _block_hits[track]
    _block_hits[vid] = now
    if delay or probe or len(_block_hits) >= BLOCK_HITS:
        _yt_backoff = min(3600, _yt_backoff * 2) if probe else BLOCK_PAUSE
        _yt_blocked_until = now + max(_yt_backoff, delay)
        _block_hits.clear()


_locks: dict[str, list] = {}  # key -> [lock, how many hold or wait for it]; gone when nobody does


@contextlib.asynccontextmanager
async def _locked(key: str):
    entry = _locks.get(key)
    if entry is None:
        entry = _locks[key] = [asyncio.Lock(), 0]
    entry[1] += 1
    try:
        async with entry[0]:
            yield
    finally:
        entry[1] -= 1
        if not entry[1] and _locks.get(key) is entry:
            del _locks[key]


class _Download:
    """One download of one track, shared by everyone who asks for it while it runs: a popular new track takes one
    slot, not all six. Nobody left waiting (they all gave up) and not started yet: it leaves the line."""

    def __init__(self, vid: str, priority: int, drop: bool):
        self.vid, self.ticket, self.drop, self.waiting = vid, Ticket(priority), drop, 0
        self.task = asyncio.create_task(self._run())
        self.task.add_done_callback(self._finished)

    def _finished(self, task: asyncio.Task) -> None:
        if _downloads.get(self.vid) is self:
            del _downloads[self.vid]
        # A disconnected listener can leave a shielded download without an awaiter.
        # Reading the exception here preserves it for everyone still awaiting the task.
        if not task.cancelled():
            error = task.exception()
            if error and not self.waiting:
                log.info("Unattended download failed for %s: %s", self.vid, str(error)[:120])

    async def _run(self) -> Path:
        async with downloads.take(self.ticket, self.drop):
            self.started = True
            try:
                path = await _fetch(self.vid)
            except Exception:
                if self.ticket.priority == PLAY:
                    metrics.playback("missed")
                raise
            if self.ticket.priority == PLAY:
                metrics.playback("requested")
            _prune_soon()
            return path

    started = False


_downloads: dict[str, _Download] = {}


def growing_file(vid: str):
    job = _downloads.get(vid)
    if not job or not job.started or _lite() or os.name == 'nt':
        return None
    try:
        key = original_key(vid)
        if key != vid and not (config.CACHE_DIR / f'{key}.size').exists():
            key = vid
        ext, length = (config.CACHE_DIR / f'{key}.size').read_text().split()
        if ext not in ('.m4a', '.mp3') or not length.isdecimal() or (int(length) == 0 and ext != '.mp3'):
            return None
        stream = (config.CACHE_DIR / f'{key}{ext}.part').open('rb')
        return stream, int(length), mime_for(ext[1:]), job.task
    except (OSError, ValueError):
        return None


async def ensure_file(vid: str, priority: int = PLAY, drop: bool = False) -> Path:
    """Download the track to the local cache: everything is played, rendered and sent from there."""
    if vid.startswith("up."):
        path = uploads.original(vid)
        if path and path.is_file():
            return path
        raise FileNotFoundError("Uploaded MP3 unavailable")
    path = _cached_file(vid)
    if path:
        metrics.playback("cache")
        return _touch(path)
    job = _downloads.get(vid)
    if job is None:
        job = _downloads[vid] = _Download(vid, priority, drop)
    job.ticket.promote(priority)
    job.waiting += 1
    try:
        path = await asyncio.shield(job.task)
    except asyncio.CancelledError:
        if job.waiting == 1 and not job.started:  # the last one waiting gave up: nobody needs it any more
            job.task.cancel()
        raise
    except Busy:
        if drop or not job.drop:
            raise
        if _downloads.get(vid) is job:
            del _downloads[vid]
        return await ensure_file(vid, priority, drop)  # it was a droppable prefetch that got dropped: try ourselves
    finally:
        job.waiting -= 1
    return path


async def _fetch(vid: str) -> Path:
    try:
        _why.pop(vid, None)
        path = await _fetch_audio(vid)
        _why.pop(vid, None)
        return path
    except Exception:
        metrics.playback("failed")
        raise


async def _download_original(vid: str) -> Path:
    started = time.monotonic()
    try:
        return await _offload(_yt_download, vid)
    except Exception as exc:
        # Only retry brief transport failures. Never extend an already long wait or retry a refusal.
        transient = re.search(r"timed out|connection reset|HTTP Error 50[0234]\b", str(exc), re.I)
        if (not transient or _retry_after(exc) or why_reason(exc) or time.time() < _yt_blocked_until
                or time.monotonic() - started > 10):
            raise
    return await _offload(_yt_download, vid)


async def _fetch_audio(vid: str) -> Path:
    path = _cached_file(vid)
    if path:
        return path
    if sources.is_external(vid):
        result = await sources.download(vid, config.CACHE_DIR)
        metrics.playback("external")
        return _keep(vid, result)
    global _yt_blocked_until, _yt_backoff, _yt_probing
    if time.time() >= _yt_blocked_until and not _yt_probing:
        probe = bool(_yt_blocked_until)
        _yt_probing = probe
        try:
            result = await _download_original(vid)
        except Exception as e:
            log.warning("YouTube download failed for %s: %s", vid, str(e)[:160])
            if probe or not _yt_blocked_until:
                _mark_if_blocked(vid, e, probe)
            elif (delay := _retry_after(e)):
                _yt_blocked_until = max(_yt_blocked_until, time.time() + delay)
            note_failure(vid, e)
        else:
            if probe:
                _yt_blocked_until = _yt_backoff = 0
                _retry_original.clear()
            _retry_original.pop(vid, None)
            metrics.playback("youtube")
            return _keep(vid, result)
        finally:
            if probe:
                _yt_probing = False
    # the same song elsewhere, looked for by what the server itself knows of it: never by what a client claimed
    if not _yt_blocked_until:
        _retry_original[vid] = time.time() + BLOCK_PAUSE
        _trim(_retry_original, 2000)
    if path := _cache_entry(vid):
        metrics.playback("cache")
        return _touch(path)
    path = await _fallback_audio(vid)
    path = _keep(vid, path, fallback=True)
    metrics.playback("fallback")
    return path


async def _fallback_audio(vid: str) -> Path:
    saved = await sources.remembered_match(vid)
    current = _meta.get(vid)
    if saved and not sources.same_recording(current or saved[0], **saved[0]):
        saved = None
    meta = saved[0] if saved else await track_meta(vid, trusted=True)
    if not meta or not meta.get("duration") or not sources.words(meta["artist"]):
        raise LookupError("missing recording identity")
    skip = None
    if saved:
        _, provider, ref = saved
        skip = (provider, ref)
        try:
            if provider == "sc":
                path, _ = await _offload(_sc_download, vid, meta, ref)
                return path
            module = sources.PROVIDERS.get(provider)
            if module in sources.active():
                return await asyncio.to_thread(module.download, ref, config.CACHE_DIR / vid)
        except Exception as exc:
            log.info("Saved fallback failed for %s: %s", vid, str(exc)[:120])
    async with sources.backup_search(meta) as searches:
        try:
            excluded = skip[1] if skip and skip[0] == "sc" else None
            path, ref = await _offload(_sc_download, vid, meta, None, excluded)
            provider = "sc"
        except Exception as exc:
            log.info("SoundCloud failed for %s: %s", vid, str(exc)[:160])
            path, provider, ref = await sources.find_audio(meta, config.CACHE_DIR, vid, searches, skip)
    await sources.remember_match(vid, meta, provider, ref)
    return path


def _encode(src: Path, dest: Path, bitrate: str, background: bool = False) -> None:
    tmp = dest.with_suffix(".part")
    nice = [_NICE, "-n", "15"] if background and _NICE else []
    subprocess.run([*nice, config.FFMPEG, "-y", "-loglevel", "error", "-i", str(src), "-vn", "-c:a", "aac",
                    "-b:a", bitrate, "-movflags", "+faststart", "-f", "mp4", str(tmp)], check=True,
                   timeout=FFMPEG_TIMEOUT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    tmp.replace(dest)


PLAY_BITRATE = "128k"  # slowed / reverb renders and anything re-encoded for playback: as good as YouTube's own file
PLAYABLE = {".m4a", ".mp4", ".mp3", ".aac"}  # plays everywhere, iPhones included


def _lite() -> str:
    """The bitrate playback is squeezed to over a slow tunnel (STREAM_BITRATE), or "" to play the original."""
    return config.STREAM_BITRATE if config.FFMPEG and config.STREAM_BITRATE not in ("", "0") else ""


def ready_original(vid: str) -> Path | None:
    if _lite() or not _indexed:
        return None
    path = _cached_file(vid)
    if path and (path.suffix in PLAYABLE or not config.FFMPEG):
        return _touch(path)
    return None


async def play_file(vid: str, priority: int = PLAY, drop: bool = False) -> Path:
    """What the Mini App plays: the downloaded file as it is (YouTube's AAC 128k), so it starts the moment it is
    here, with nothing to encode. Re-encoded only when an iPhone could not play it (webm, opus) or over a slow
    tunnel (STREAM_BITRATE)."""
    src = await ensure_file(vid, priority, drop)
    lite = _lite()
    if not config.FFMPEG or (src.suffix in PLAYABLE and not lite):
        return src
    key = vid if is_fallback(vid, src) else original_key(vid)
    dest = LITE_DIR / f"{key}.m4a"
    if dest.exists():
        return _touch(dest)
    async with encoders.take(priority, drop):
        async with _locked("lite:" + vid):
            if not dest.exists():
                await _ff(_encode, src, dest, lite or PLAY_BITRATE, priority == BG)
    return dest


# ---------- slowed, sped up and reverb: rendered here, so phones play a clean file ----------

FX_RE = re.compile(r"^(?:(slow|normal|fast)-(off|room|hall)|phono|am)$")  # "phono": Edison's phonograph, "am": an old radio
SPEEDS = {"slow": 0.85, "normal": 1.0, "fast": 45 / (100 / 3)}  # 45 rpm on a 33⅓ record
# tail length (s), how fast it dies, and how loud the room is next to the dry sound
ROOMS = {"room": (1.3, 2.6, 0.3), "hall": (3.4, 2.1, 0.5)}
FX_DIR = config.CACHE_DIR / "fx"
FX_DIR.mkdir(exist_ok=True)
FX_RATE = 44100


def _impulse(kind: str) -> Path:
    """The sound of an empty room: stereo noise fading away, written once as a WAV."""
    path = config.CACHE_DIR / f"ir_{kind}.wav"
    if path.exists():
        return path
    seconds, decay, _ = ROOMS[kind]
    n = int(FX_RATE * seconds)
    rnd = random.Random(kind)  # the same room every time
    samples = array.array("h", (int(rnd.uniform(-1, 1) * (1 - i // 2 / n) ** decay * 32000) for i in range(n * 2)))
    tmp = path.with_suffix(".part")
    with wave.open(str(tmp), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(FX_RATE)
        w.writeframes(samples.tobytes())
    tmp.replace(path)
    return path


# the room's loudness is set by normalising the impulse to unit energy: then a hall is about as loud as the song.
# irnorm came with ffmpeg 6; older builds (Debian 12) normalise by RMS instead
_IR_NORMS = ["irnorm=2", "gtype=rms"]


# a phonograph: one channel, nothing below the horn's ~280 Hz or above the wax's ~3 kHz, the horn's own honk around
# 1.2 kHz, squeezed and slightly overdriven as an acoustic recording is, and the governor's unsteadiness (wow: a chorus
# with no dry signal is a slow pitch wobble; ffmpeg's own vibrato filter now and then blows up into a full-scale rumble)
PHONO = ("aformat=channel_layouts=mono,aresample={rate},highpass=f=280:poles=2,lowpass=f=3000:poles=2,"
         "equalizer=f=1200:t=q:w=1.2:g=6,acompressor=threshold=-20dB:ratio=5:attack=4:release=90,"
         "asoftclip=type=atan,chorus=0:1:12:1:0.7:2,"
         # the overdrive makes new highs: the band is closed again after it, steeply
         "highpass=f=300:poles=2,highpass=f=300:poles=2,lowpass=f=2800:poles=2,lowpass=f=2800:poles=2,lowpass=f=3200:poles=2,"
         "volume=1.8,alimiter=limit=0.95")


# a medium-wave radio of the 1930s-60s: one channel, the band of an AM station (about 150 Hz to 4.5 kHz, a little
# presence around 2.5 kHz where a small speaker sings), and the station's own compressor. Gentler than the phonograph:
# music still sounds like music, just from another time
AM = ("aformat=channel_layouts=mono,aresample={rate},highpass=f=150:poles=2,highpass=f=150:poles=2,"
      "lowpass=f=4500:poles=2,lowpass=f=4500:poles=2,equalizer=f=2500:t=q:w=1.4:g=3,"
      "acompressor=threshold=-18dB:ratio=3:attack=8:release=200,volume=1.4,alimiter=limit=0.95")


def _fx_filter(fx: str, norm: str = _IR_NORMS[0]) -> tuple[list[str], str]:
    """(extra inputs, filter graph ending in [o]) for an fx key such as 'slow-hall', 'phono' or 'am'."""
    if fx == "phono":
        return [], f"[0:a]{PHONO.format(rate=FX_RATE)}[o]"
    if fx == "am":
        return [], f"[0:a]{AM.format(rate=FX_RATE)}[o]"
    speed, reverb = FX_RE.match(fx).groups()
    k = SPEEDS[speed]
    # slowed the way records are: slower and lower at once, resampled by soxr so it stays clean
    chain = f"[0:a]aformat=channel_layouts=stereo,aresample={FX_RATE}"
    if k != 1:
        chain += f",asetrate={FX_RATE * k:.0f},aresample={FX_RATE}:resampler=soxr"
    if reverb == "off":
        return [], chain + ",alimiter=limit=0.97[o]"
    wet = ROOMS[reverb][2]
    return (["-i", str(_impulse(reverb))],
            f"{chain},asplit[d][w];[w][1:a]afir={norm}[r];"
            f"[d][r]amix=inputs=2:weights={1 - wet * 0.45:.2f} {wet:.2f}:normalize=0,alimiter=limit=0.97[o]")


def _render_fx(src: Path, dest: Path, fx: str, background: bool = False) -> None:
    bitrate = _lite() or PLAY_BITRATE
    tmp = dest.with_suffix(".part")
    nice = [_NICE, "-n", "15"] if background and _NICE else []
    for i, norm in enumerate(_IR_NORMS):
        extra, graph = _fx_filter(fx, norm)
        try:
            subprocess.run([*nice, config.FFMPEG, "-y", "-loglevel", "error", "-i", str(src), *extra, "-filter_complex", graph,
                            "-map", "[o]", "-vn", "-c:a", "aac", "-b:a", bitrate, "-movflags", "+faststart", "-f", "mp4", str(tmp)],
                           check=True, timeout=FFMPEG_TIMEOUT, capture_output=True,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            break
        except subprocess.CalledProcessError as e:
            if not extra or i == len(_IR_NORMS) - 1:  # no reverb (nothing to retry), or every option failed
                log.warning("fx render failed for %s: %s", fx, (e.stderr or b"")[-300:].decode(errors="replace"))
                raise
    tmp.replace(dest)


async def fx_file(vid: str, fx: str, priority: int = PLAY, drop: bool = False) -> Path:
    """The track slowed / sped up / with reverb, rendered once and kept in the cache."""
    if not config.FFMPEG or not FX_RE.match(fx):
        raise LookupError("fx unavailable")
    dest = FX_DIR / f"{original_key(vid)}.{fx}.m4a"
    if dest.exists():
        return _touch(dest)
    src = await ensure_file(vid, priority, drop)
    if is_fallback(vid, src):
        dest = FX_DIR / f"{vid}.{fx}.m4a"
    async with encoders.take(priority, drop):
        async with _locked(f"fx:{vid}:{fx}"):
            if not dest.exists():
                await _ff(_render_fx, src, dest, fx, priority == BG)
    _prune_soon()
    return dest


SAVE_DIR = config.CACHE_DIR / "save"
SAVE_DIR.mkdir(exist_ok=True)
SAVE_BITRATE = "96k"  # what the Mini App keeps on the phone for listening offline: ~3 MB a track


async def save_file(vid: str) -> Path:
    """A compact copy of the track (AAC 96 kbit/s) for the phone to keep and play without a network. However many
    phones are filling up at once, this is background work: playback goes first."""
    if not config.FFMPEG:
        return await ensure_file(vid)  # no encoder here: the original is still playable
    dest = SAVE_DIR / f"{original_key(vid)}.m4a"
    if dest.exists():
        return _touch(dest)
    async with _save_slots:
        src = await ensure_file(vid, BG)
        if is_fallback(vid, src):
            dest = SAVE_DIR / f"{vid}.m4a"
        async with encoders.take(BG):
            async with _locked("save:" + vid):
                if not dest.exists():
                    await _ff(_encode, src, dest, SAVE_BITRATE, True)
    _prune_soon()
    return dest


_prefetch_misses: dict[str, float] = {}


async def prefetch(vid: str, fx: str = "", ahead: int = 1) -> None:
    """Reserve downloads for playback. Only speculative work observes the miss cooldown."""
    if ahead > 1 or _prefetch_misses.get(vid, 0) > time.monotonic():
        return
    priority, drop = BG, True
    try:
        if (not fx or fx == "normal-off") and not _lite():
            cached = _cached_file(vid)
            if cached and cached.suffix in PLAYABLE:
                return
        if fx and fx != "normal-off":
            await fx_file(vid, fx, priority, drop)
        else:
            await play_file(vid, priority, drop)
    except Busy:
        pass
    except Exception as e:
        _prefetch_misses[vid] = time.monotonic() + 120
        _trim(_prefetch_misses, 2000)
        log.info("prefetch failed for %s: %s", vid, str(e)[:120])
