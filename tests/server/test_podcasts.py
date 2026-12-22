import asyncio
import json
import unittest
from unittest.mock import AsyncMock, Mock, patch

import aiohttp
import httpx

from server import api, config, podcasts

RSS = b"""<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
<title>Example &amp; Co.</title><image><url>https://example.org/cover.jpg</url></image><itunes:author>The host</itunes:author>
<item><title>Episode one</title><itunes:image href="https://example.org/one.jpg"/><guid>1</guid><itunes:duration>1:02:03</itunes:duration>
<enclosure url="https://cdn.example.org/1.mp4" type="video/mp4"/>
<enclosure url="https://cdn.example.org/1.mp3" type="audio/mpeg"/></item>
<item><title>Duplicate</title><guid>1</guid><enclosure url="https://cdn.example.org/1.mp3"/></item>
<item><title>Episode two</title><enclosure url="https://cdn.example.org/2.m4a"/></item>
<item><title>Other file</title><enclosure url="https://cdn.example.org/readme.pdf"/></item>
<item><title>Plain HTTP</title><enclosure url="http://cdn.example.org/2.mp3"/></item>
</channel></rss>"""


class PodcastTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enterContext(patch.object(config, "DEBUG", False))
        podcasts._cache.clear()
        podcasts._searches.clear()
        api._buckets.pop((-72, "podcasts"), None)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=api.app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)

    def authorize(self):
        api.app.dependency_overrides[api._user] = lambda: {"id": -72}
        self.addCleanup(api.app.dependency_overrides.pop, api._user)

    def test_rss_types_identifiers_and_duration(self):
        feed = podcasts._feed(RSS)
        self.assertEqual((feed["title"], feed["author"]), ("Example & Co.", "The host"))
        self.assertEqual(len(feed["episodes"]), 2)
        first, second = feed["episodes"]
        self.assertEqual((feed["cover"], first["cover"]), ("https://example.org/cover.jpg", "https://example.org/one.jpg"))
        self.assertEqual(first["duration"], 3723)
        self.assertTrue(first["video"].endswith(".mp4") and first["audio"].endswith(".mp3"))
        self.assertEqual(second["audio"], second["id"])
        for raw in [b"bad", b"<rss/>", b"<!DOCTYPE rss>" + RSS, RSS.decode().encode("utf-16")]:
            with self.assertRaises(podcasts.InvalidFeed):
                podcasts._feed(raw)

    async def test_only_public_addresses_and_redirects(self):
        for raw in ["http://example.org", "https://localhost", "https://127.0.0.1", "https://[::1]/",
                    "https://example.org:9000", "https://user@example.org", "https://a.internal/"]:
            with self.assertRaises(podcasts.InvalidFeed):
                podcasts._url(raw)
        with patch.object(aiohttp.ThreadedResolver, "resolve", return_value=[{"host": "192.168.0.2"}]):
            with self.assertRaises(podcasts.InvalidFeed):
                await podcasts._PublicDNS().resolve("example.org", 443)
        with patch.object(aiohttp.ClientSession, "get") as get:
            response = get.return_value.__aenter__.return_value
            response.status = 302
            response.headers = {"Location": "https://127.0.0.1/feed"}
            with self.assertRaises(podcasts.InvalidFeed):
                await podcasts._read("https://example.org/feed")
            get.assert_called_once()
            response.status = 200
            response.raise_for_status = Mock()
            response.content_length = podcasts.MAX_BYTES + 1
            with self.assertRaises(podcasts.InvalidFeed):
                await podcasts._read("https://example.org/feed")

    async def test_auth_limits_coalescing_and_cache(self):
        path = "/api/podcasts/feed"
        data = {"url": "https://example.org/podcast"}
        self.assertEqual((await self.client.post(path, json=data)).status_code, 401)
        self.authorize()
        self.assertEqual((await self.client.post(path, json={"url": "x" * 2049})).status_code, 422)
        self.assertEqual((await self.client.post(path, json={"url": "file:///feed"})).status_code, 400)
        with patch.object(podcasts, "_read", AsyncMock(return_value=RSS)) as read:
            replies = await asyncio.gather(*(self.client.post(path, json=data) for _ in range(6)))
            self.assertTrue(all(r.json()["title"] == "Example & Co." for r in replies))
            self.assertEqual((await self.client.post(path, json=data)).status_code, 200)
            self.assertEqual((await self.client.post(path, json=data)).status_code, 429)
            read.assert_awaited_once()

    async def test_search_and_temporary_failure(self):
        self.authorize()
        shows = [{"collectionName": "Music", "feedUrl": "https://example.org/show"}, {"feedUrl": "file:///podcast"}]
        path = "/api/podcasts/search"
        with patch.object(podcasts, "_read", side_effect=[TimeoutError(), json.dumps({"results": shows}).encode()]):
            self.assertEqual((await self.client.post(path, json={"q": "music"})).status_code, 503)
            result = (await self.client.post(path, json={"q": "music"})).json()
            self.assertEqual(result["shows"], [{"title": "Music", "url": "https://example.org/show", "author": ""}])

    async def test_video_titles_and_search(self):
        self.authorize()
        path = "/api/podcasts/videos"
        with patch.object(podcasts.music, "_offload", new_callable=AsyncMock) as fetch:
            for title, vid in [
                ("БРЕЙВИК: Что он сделал на том острове? / Серийный номер 24 / МИНАЕВ", "QtUyKytRGZ0"),
                ("Возможно, у нас есть выбор | ALI", "AXFbpc5a8mc"),
            ]:
                result = await self.client.post(path, json={"q": title.lower()})
                self.assertEqual(result.json()["videos"][0]["id"], vid)
            fetch.assert_not_awaited()
            fetch.side_effect = [RuntimeError(), [
                {"id": "abcdefghijk", "title": "Reaction to Test Show"},
                {"id": "01234567890", "title": "Test Show"},
            ]]
            self.assertEqual((await self.client.post(path, json={"q": "Test Show"})).status_code, 503)
            for _ in range(2):
                result = await self.client.post(path, json={"q": "Test Show"})
                self.assertEqual(result.json()["videos"][0]["id"], "01234567890")
            self.assertEqual(fetch.await_count, 2)
