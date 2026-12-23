"""External music providers.

Every provider module has PREFIX, enabled(), async search(client, query) -> [(track, ref)] and
download(ref, dest_base) -> Path (blocking, run in a thread). Track ids are "<prefix>.<key>";
the provider's own reference (a URL, an item path) is kept in the `sources` table.
"""
import asyncio
from contextlib import asynccontextmanager
import json
import logging
import re
import unicodedata
from pathlib import Path

import httpx

from .. import config, db
from . import archive, audius, bandcamp, jamendo, openverse, rutube, zaycev

log = logging.getLogger("musique.sources")

# order = priority when the same song comes from several places (audio sites before video sites)
PROVIDERS = {p.PREFIX: p for p in (zaycev, bandcamp, jamendo, openverse, audius, archive, rutube)}
ID_RE = re.compile(r"^(?:%s)\.[A-Za-z0-9_-]{1,40}$" % "|".join(PROVIDERS))
SEARCH_TIMEOUT = 5
HEADERS = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"}

_refs: dict[str, str] = {}


def remember_refs(rows: list[tuple[str, str]]) -> None:
    """Tracks known ahead of any search (the phonograph's shelf): their refs, so they play at once."""
    _refs.update(rows)


def is_external(track_id: str) -> bool:
    return bool(ID_RE.match(track_id))


def active() -> list:
    wanted = {s.strip() for s in config.SOURCES.split(",") if s.strip()}
    return [p for p in PROVIDERS.values() if p.NAME.lower() in wanted and p.enabled()]


def _key(track: dict) -> str:
    return re.sub(r"[^\w]+", " ", f"{track['artist']} {track['title']}".lower()).strip()


_VERSION = re.compile(r"\b(?:cover(?:ed by)?|tribute|karaoke|nightcore|slowed|sped[ -]?up|speed[ -]?up|re[ -]?recorded|remix|reverb|8d|"
                      r"кавер\w*|перепев\w*|караоке|ремикс\w*|ускор[её]нн\w*|замедл[её]нн\w*)\b|"
                      r"(?:[(\[]|\s[-–—]\s)\s*(?:live|acoustic|demo|instrumental|концерт\w*|акустик\w*)\b", re.I)


def alternate(title: str) -> bool:
    return bool(_VERSION.search(title))


def words(value: str) -> list[str]:
    return re.findall(r'[^\W_]+', value.casefold().replace('ё', 'е'))


def same_recording(meta: dict, artist: str, title: str, duration: float) -> bool:
    target = meta.get('duration') or 0
    return bool(words(artist) and words(title) and words(artist) == words(meta['artist']) and
                words(title) == words(meta['title']) and not alternate(title) and not alternate(artist) and
                target > 0 and (duration or 0) > 0 and
                abs(target - duration) <= min(8, max(3, target * .03)))


def exact_candidate(query: str, candidates) -> dict | None:
    wanted = words(query)
    # A bare query should still find a labelled studio remaster. Never strip
    # edition information when substituting audio or matching an explicit release.
    for candidate in candidates:
        artist, title = words(candidate['artist']), words(candidate['title'])
        if not artist or not title:
            continue
        if wanted not in (artist + title, title + artist):
            if not candidate.get('release_id'):
                continue
            # Catalog spelling may join repeated syllables. Keep the credited artist exact.
            rest = wanted[len(artist):] if wanted[:len(artist)] == artist else []
            if len(rest) >= 3 and len(set(rest)) == 1 and title == ["".join(rest)]:
                return candidate
            base = words(re.sub(r"\s*[(\[]remastered(?: | - )?\d{4}[)\]]$", "", candidate['title'], flags=re.I))
            if wanted not in (artist + base, base + artist):
                continue
        return candidate
    return None


def _display_words(text: str) -> list[str]:
    # Only for ranking. Keep non-Latin letters, including Cyrillic й, distinct.
    text = re.sub(r"(?<=\w)['’](?=\w)", "", text)
    return words("".join(unicodedata.normalize("NFD", c)[0] if unicodedata.name(c, "").startswith("LATIN ") else c
                         for c in text))


def album_suggestion(wanted: list[str], track: dict) -> bool:
    """A spelling variant or dated remaster can rank higher but cannot replace audio."""
    if not track.get("release_id") or alternate(track["title"]) or alternate(track["artist"]):
        return False
    artist = _display_words(track["artist"])
    title = _display_words(re.sub(
        r"\s*[(\[](?:(?:19|20)\d{2} remaster(?:ed)?|remasteris[ée] en (?:19|20)\d{2})[)\]]$",
        "", track["title"], flags=re.I))
    if artist and title and wanted in (artist + title, title + artist):
        return True
    # A primary artist can have additional credits. Keep all names and the
    # exact title visible, and never use this rule to substitute a recording.
    lead, sep, _ = track["artist"].partition(", ")
    return bool(sep and words(lead) and title and wanted == _display_words(lead) + _display_words(track["title"]))


def exact_results(query: str, tracks: list, other: list) -> tuple[list, list]:
    candidate = exact_candidate(query, (*tracks, *other))
    if not candidate:
        wanted = _display_words(query)
        return sorted(tracks, key=lambda t: not album_suggestion(wanted, t)), other
    if candidate.get('release_id'):
        # Exact album matches take precedence over uploads with unverifiable attribution.
        artist, title = words(candidate['artist']), words(candidate['title'])
        return [t for t in tracks if t.get('release_id') and t.get('artist_id') == candidate.get('artist_id')
                and words(t['title']) == title and words(t['artist']) == artist], []

    def matches(track):
        return track['id'] == candidate['id'] or same_recording(candidate, track['artist'], track['title'], track['duration'])
    primary = [track for track in tracks if matches(track)]
    if not primary:
        # A literal title from a secondary catalog must not hide a studio
        # suggestion. It remains a separate choice with its own video ID.
        wanted = _display_words(query)
        primary = [track for track in tracks if album_suggestion(wanted, track)]
    return primary, [track for track in other if matches(track)]


async def search(query: str) -> list[dict]:
    """All enabled providers in parallel; a slow or broken one is simply left out."""
    providers = active()
    if not providers:
        return []
    async with httpx.AsyncClient(headers=HEADERS, timeout=SEARCH_TIMEOUT, follow_redirects=True) as client:
        batches = await asyncio.gather(
            *(asyncio.wait_for(p.search(client, query), SEARCH_TIMEOUT + 1) for p in providers), return_exceptions=True)
    out, seen, refs = [], set(), []
    # A same-name upload must not displace a separately licensed choice.
    for p, batch in zip(providers, batches):
        if isinstance(batch, BaseException):
            log.info("%s search failed: %s", p.NAME, str(batch)[:120] or type(batch).__name__)
            continue
        for track, ref in batch:
            if alternate(track['title']) or alternate(track['artist']):
                continue
            key = (p.PREFIX if p in (audius, openverse) else '', _key(track))
            if key in seen:
                continue
            seen.add(key)
            _refs[track["id"]] = ref
            refs.append((track["id"], ref))
            out.append(track)
    if refs:
        await db.save_sources(refs)
    if len(_refs) > 5000:
        for k in list(_refs)[:1000]:
            del _refs[k]
    return out


async def popular() -> list[dict]:
    """What is popular on Zaycev.net: the home page's fallback when YouTube Music is unreachable."""
    if zaycev not in active():
        return []
    try:
        async with httpx.AsyncClient(headers=HEADERS, timeout=SEARCH_TIMEOUT, follow_redirects=True) as client:
            found = await zaycev.popular(client)
    except Exception as e:
        log.info("zaycev popular failed: %s", str(e)[:120])
        return []
    found = [(track, ref) for track, ref in found if not alternate(track['title']) and not alternate(track['artist'])]
    for track, ref in found:
        _refs[track["id"]] = ref
    if found:
        await db.save_sources([(t["id"], ref) for t, ref in found])
    return [t for t, _ in found]


async def download(track_id: str, cache_dir: Path) -> Path:
    provider = PROVIDERS[track_id.split(".", 1)[0]]
    ref = _refs.get(track_id) or await db.source_ref(track_id)
    if not ref:
        raise LookupError("unknown track")
    return await asyncio.to_thread(provider.download, ref, cache_dir / track_id)


async def remembered_match(vid: str):
    value = await db.source_ref("fallback:" + vid)
    return json.loads(value) if value else None


async def remember_match(vid, meta, provider, ref):
    identity = {key: meta[key] for key in ("artist", "title", "duration")}
    await db.save_sources([("fallback:" + vid, json.dumps([identity, provider, ref]))])


@asynccontextmanager
async def backup_search(meta: dict):
    """Overlap metadata lookups with SoundCloud without competing writes to the audio cache."""
    query = f"{meta['artist']} {meta['title']}"
    async with httpx.AsyncClient(headers=HEADERS, timeout=SEARCH_TIMEOUT, follow_redirects=True) as client:
        async def lookup(provider):
            try:
                rows = await asyncio.wait_for(provider.search(client, query), SEARCH_TIMEOUT + 1)
                return provider, rows
            except Exception as exc:
                log.info("%s fallback search failed: %s", provider.NAME, str(exc)[:120])
                return provider, []

        # Bandcamp autocomplete never supplies duration, so it cannot pass same_recording.
        tasks = [asyncio.create_task(lookup(provider)) for provider in active() if provider is not bandcamp]
        try:
            yield tasks
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


async def find_audio(meta: dict, cache_dir: Path, vid: str, searches, skip=None):
    for task in asyncio.as_completed(searches):
        provider, rows = await task
        for track, ref in rows:
            if (provider.PREFIX, ref) == skip or not same_recording(
                    meta, track['artist'], track['title'], track['duration']):
                continue
            try:
                path = await asyncio.to_thread(provider.download, ref, cache_dir / vid)
                return path, provider.PREFIX, ref
            except Exception as exc:
                log.info("%s fallback download failed: %s", provider.NAME, str(exc)[:120])
    raise LookupError("no match on other sources")


def stream_to(url: str, dest: Path, headers: dict | None = None) -> Path:
    """Download a plain audio URL to dest (via a .part file, so a broken download never looks cached)."""
    tmp = dest.with_name(dest.name + ".part")
    tmp.unlink(missing_ok=True)
    with httpx.stream("GET", url, headers={**HEADERS, 'Accept-Encoding': 'identity', **(headers or {})}, timeout=30, follow_redirects=True) as r:
        r.raise_for_status()
        with open(tmp, "wb") as f:
            marker = dest.with_suffix('.size')
            length = r.headers.get('content-length', '')
            try:
                if r.headers.get('content-encoding', 'identity') == 'identity':
                    if not length and dest.suffix == '.mp3':
                        marker.write_text('.mp3 0')
                    elif length.isdigit() and int(length) >= 10000:
                        marker.write_text(f'{dest.suffix} {length}')
                for chunk in r.iter_bytes(65536):
                    f.write(chunk)
            finally:
                marker.unlink(missing_ok=True)
    if tmp.stat().st_size < 10_000:
        tmp.unlink(missing_ok=True)
        raise RuntimeError("audio too small")
    tmp.replace(dest)
    return dest
