"""Local, sequential metadata sample. No stream requests or credentials required."""
import asyncio
import json
import os
import tempfile
import time
from pathlib import Path


async def sample():
    from server import music, sources

    seeds = json.loads(Path("server/radio_seeds.json").read_text())
    groups = [(country, decade, rows) for country, eras in seeds.items() for decade, rows in eras.items() if rows]
    cases = [("ru", "?", "", "На дальней станции сойду"), ("us", "1990", "Metallica", "Enter Sandman"),
             ("ru", "2010", "SEREBRO", "Mi Mi Mi")]
    for i in range(10):
        for country, decade, rows in groups:
            if len(rows) > i:
                cases.append((country, decade, *rows[i][:2]))
    failures = 0
    for country, decade, artist, title in cases[:105]:
        q = (artist + " " + title).strip()
        start = time.monotonic()
        try:
            rows = await asyncio.wait_for(music.search(q, videos=False), 20)
            cold = time.monotonic() - start
            start = time.monotonic()
            warm = await music.search(q, videos=False)
            elapsed = time.monotonic() - start
            best = sources.exact_candidate(q, rows) if artist else None
            status = "empty" if not rows else "ambiguous" if not artist else "unconfirmed" if not best else "album" if best.get("release_id") else "other"
            print(json.dumps(dict(country=country, decade=decade, query=q, status=status,
                                  cold=round(cold, 3), warm=round(elapsed, 6), cached=warm is rows,
                                  hits=[{k:t.get(k) for k in ("id","artist","title","release_id","duration")} for t in rows[:4]]),
                             ensure_ascii=False), flush=True)
            failures = 0 if rows else failures + 1
        except Exception as exc:
            failures += 1
            print(json.dumps(dict(query=q, status=type(exc).__name__)), flush=True)
        if failures >= 3:
            break
        await asyncio.sleep(4)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data:
        os.environ.update(BOT_TOKEN="123:TEST", ENV_FILE=os.devnull, DATA_DIR=data)
        asyncio.run(sample())
