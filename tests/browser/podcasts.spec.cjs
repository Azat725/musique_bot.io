const { test, expect } = require('@playwright/test');

const show = { title: 'Station one', url: 'https://feeds.example.org/news.xml', author: 'Host' };
const episodes = [
  { id: 'video', title: 'From the studio', video: 'https://media.example.org/video.mp4', duration: 120 },
  { id: 'audio', title: 'The radio hour', audio: 'https://media.example.org/audio.mp3', duration: 120 },
];

async function boot(page, lang, theme) {
  await page.addInitScript(({lang, theme}) => {
    localStorage.setItem('musique.settings', JSON.stringify({ storiesSeen: true, themeModeSet: true, lang, theme, sounds: false }));
    const state = new WeakMap();
    const proto = HTMLMediaElement.prototype;
    Object.defineProperties(proto, {
      src: { writable: true, value: '' },
      paused: { get() { return !state.get(this)?.playing; } },
      readyState: { get() { return state.has(this) ? 4 : 0; } },
      duration: { get() { return 120; } },
      currentTime: { get() { return state.get(this)?.time || 0; }, set(time) { state.get(this).time = time; } },
    });
    proto.play = async function() {
      window.played = this;
      if (!state.has(this)) {
        state.set(this, { playing: false, time: 0 });
        this.dispatchEvent(new Event('loadedmetadata'));
      }
      state.get(this).playing = true;
      this.dispatchEvent(new Event('playing'));
    };
    proto.pause = function() {
      if (!this.paused) { state.get(this).playing = false; this.dispatchEvent(new Event('pause')); }
    };
  }, {lang, theme});
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) {
      const json = {
        '/api/guest': { session: 'test' }, '/api/me': { user: { id: -1, kind: 'guest' }, token: 'test' },
        '/api/home': { recent: [], genres: [] }, '/api/recommend': { tracks: [] }, '/api/likes': { tracks: [] },
        '/api/history/ids': { ids: [] }, '/api/state': { settings: null, queue: null },
        '/api/playlists': { playlists: [] }, '/api/podcasts/search': { shows: [show] },
        '/api/podcasts/feed': { ...show, episodes, cover: 'https://media.example.org/cover.svg' },
      }[url.pathname] || {};
      return route.fulfill({ json });
    }
    if (url.hostname === 'media.example.org') {
      if (url.pathname.endsWith('.svg')) return route.fulfill({ contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="teal"/><circle cx="40" cy="40" r="16" fill="ivory"/></svg>' });
      return route.abort();
    }
    return url.hostname === '127.0.0.1' ? route.continue() : route.abort();
  });
  await page.goto('/?api=http://127.0.0.1:18761');
  await page.locator('[data-podcasts]').click();
  await expect(page.locator('.pod-tv')).toBeVisible();
}

test('find, follow and watch a podcast independently of the TV, then listen in the background', async ({ page }) => {
  await boot(page, 'en', 'light');
  await page.locator('#pod-q').fill('Station');
  await page.locator('#pod-q').press('Enter');
  await page.locator('.pod-row').click();
  await page.getByRole('button', { name: 'Follow', exact: true }).click();
  await page.locator('.pod-row').first().click();
  await expect(page.locator('.pod-glass video')).toHaveCount(1);
  await page.locator('[data-choose]').click();
  await expect(page.locator('[data-tv]')).toHaveCount(6);
  await page.locator('[data-tv="jp"]').click();
  await expect(page.locator('[data-country-name]')).toHaveText('Japan');
  expect(await page.evaluate(() => window.played === document.querySelector('.pod-glass video'))).toBe(true);
  await page.locator('[data-forward]').click();
  await page.locator('[data-background]').click();
  await expect(page.locator('.pod-art')).toBeVisible();
  expect(await page.evaluate(() => [window.played.tagName, window.played.currentTime])).toEqual(['AUDIO', 30]);
  await page.locator('.pod-controls [data-speed]').click();
  await page.getByRole('button', { name: '1.5×', exact: true }).click();
  expect(await page.evaluate(() => window.played.playbackRate)).toBe(1.5);
  await page.locator('.pod-controls [data-sleep]').click();
  await page.getByRole('button', { name: '15 minutes', exact: true }).click();
  await page.locator('[data-tab="library"]').click();
  await expect(page.locator('.pod-mini')).toBeVisible();
  expect(await page.evaluate(() => window.played.paused)).toBe(false);
  await page.evaluate(() => {
    const now = Date.now();
    Date.now = () => now + 16 * 60000;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(await page.evaluate(() => window.played.paused)).toBe(true);
  await page.reload();
  await page.locator('[data-podcasts]').click();
  await expect(page.locator('.pod-row')).toContainText(show.title);
  await expect(page.locator('[data-country-name]')).toHaveText('Japan');
  await page.locator('[data-page="2"]').click();
  await expect(page.locator('.pod-row')).toContainText('Resume at 0:30');
  await page.locator('.pod-row').click();
  expect(await page.evaluate(() => window.played.currentTime)).toBe(30);
});

test('open public RSS and play audio without horizontal overflow', async ({ page }) => {
  await boot(page, 'ru', 'dark');
  await page.locator('#pod-q').fill(show.url);
  await page.locator('#pod-q').press('Enter');
  await page.locator('.pod-row').last().click();
  await expect(page.locator('.pod-now')).toHaveText('The radio hour');
  await expect(page.locator('[data-background]')).toBeHidden();
  await expect(page.locator('.pod-art')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('.pod-controls [data-pod-play]').click();
  expect(await page.evaluate(() => window.played.paused)).toBe(true);
});

test('open publisher videos by title even when the podcast directory fails', async ({ page }) => {
  await boot(page, 'ru', 'dark');
  await page.route('**/api/podcasts/search', route => route.fulfill({ status: 503 }));
  const items = [
    ['БРЕЙВИК: Что он сделал на том острове? / Серийный номер 24 / МИНАЕВ', 'QtUyKytRGZ0'],
    ['Возможно, у нас есть выбор | ALI', 'AXFbpc5a8mc'],
  ];
  await page.route('**/api/podcasts/videos', route => {
    const [title, id] = items.find(([name]) => name === route.request().postDataJSON().q);
    return route.fulfill({ json: { videos: [{ title, id }] } });
  });
  await page.route('https://www.youtube-nocookie.com/embed/**', route =>
    route.fulfill({ contentType: 'text/html', body: '<body>Video</body>' }));
  for (const [title, id] of items) {
    await page.locator('#pod-q').fill(title);
    await page.locator('#pod-q').press('Enter');
    await page.locator('[data-yt-video]').filter({hasText:title}).click();
    const frame = page.locator('.pod-youtube iframe');
    await expect(frame).toHaveAttribute('src', 'https://www.youtube-nocookie.com/embed/' + id + '?playsinline=1&autoplay=1&rel=0');
    await expect(frame).toHaveAttribute('title', title);
    await expect(page.locator('.pod-youtube:not(.is-docked)')).toBeVisible();
    const box = await frame.boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(200);
    expect(box.width).toBeGreaterThanOrEqual(200);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width);
    await page.locator('[data-dock]').click();
    await expect(page.locator('.pod-youtube.is-docked')).toBeVisible();
    await page.locator('[data-expand]').click();
    await expect(page.locator('.pod-youtube:not(.is-docked)')).toBeVisible();
    await page.locator('[data-yt-stop]').click();
    await expect(frame).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.locator('[data-yt-video]').click();
  await page.locator('.pod-youtube iframe').evaluate(el => el.dataset.original = 'yes');
  await page.locator('[data-tab="library"]').click();
  await expect(page.locator('[data-go="likes"]')).toBeVisible();
  await expect(page.locator('.pod-youtube.is-docked iframe')).toHaveAttribute('data-original','yes');
  await page.locator('[data-expand]').click();
  await expect(page.locator('.pod-youtube:not(.is-docked) iframe')).toHaveAttribute('data-original','yes');
  await page.locator('[data-yt-stop]').click();
  await expect(page.locator('.pod-youtube')).toHaveCount(0);
});

test('a publisher network failure restores playback at the interrupted position', async ({page}) => {
  await boot(page, 'en', 'dark');
  await page.locator('#pod-q').fill(show.url);
  await page.locator('#pod-q').press('Enter');
  await page.locator('.pod-row').last().click();
  await page.evaluate(() => {
    const a = window.interrupted = window.played;
    a.currentTime = 53;
    Object.defineProperty(a, 'error', {value:{code:2}});
    a.dispatchEvent(new Event('error'));
  });
  await expect.poll(() => page.evaluate(() => window.played !== window.interrupted && window.played.currentTime)).toBe(53);
});

test('pausing during a network retry never restarts the episode', async ({page}) => {
  await boot(page, 'en', 'light');
  await page.locator('#pod-q').fill(show.url);
  await page.locator('#pod-q').press('Enter');
  await page.locator('.pod-row').last().click();
  await page.evaluate(() => {
    const a = window.interrupted = window.played;
    Object.defineProperty(a, 'error', {value:{code:2}});
    a.dispatchEvent(new Event('error'));
  });
  await page.locator('.pod-controls [data-pod-play]').click();
  await page.waitForTimeout(1800);
  expect(await page.evaluate(() => window.played === window.interrupted && window.played.paused)).toBe(true);
});

test('official video fits all six cabinets and matching publisher audio continues off tab', async ({page}) => {
  await boot(page, 'ru', 'dark');
  const title = 'Episode one', author = 'Station', url = 'https://example.org/feed';
  await page.route('**/api/podcasts/search', r=>r.fulfill({json:{shows:[{title:author,author,url}]}}));
  await page.route('**/api/podcasts/videos', r=>r.fulfill({json:{videos:[{title,author,id:'AXFbpc5a8mc'}]}}));
  await page.route('**/api/podcasts/feed', r=>r.fulfill({json:{title:author,author,episodes:[{title,id:'1',audio:'https://example.org/audio.mp3'}]}}));
  await page.locator('#pod-q').fill(title);
  await page.locator('#pod-q').press('Enter');
  await page.locator('[data-yt-video]').click();
  const frame = page.locator('.pod-youtube:not(.is-docked) iframe');
  for (const country of await page.evaluate(async ()=>(await import('/js/podcast-tv.js')).countries)) {
    await expect(page.locator('.pod-choices')).toHaveCount(0);
    await page.locator('[data-choose]').click();
    await page.locator('[data-tv="'+country+'"]').click();
    await page.locator('.pod-tv').evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    await expect.poll(async()=>frame.evaluateAll(nodes=>{
      if(!nodes.length)return false;
      const f=nodes[0].getBoundingClientRect(),g=document.querySelector('.pod-glass').getBoundingClientRect();
      return f.width>=200&&f.height>=200&&f.left>=g.left+3&&f.right<=g.right-3&&f.top>=g.top+3&&f.bottom<=g.bottom-3;
    })).toBe(true);
  }
  await page.locator('[data-rss-audio]').click();
  await expect(page.locator('.pod-youtube')).toHaveCount(0);
  await page.locator('[data-tab="library"]').click();
  expect(await page.evaluate(()=>[window.played.tagName,window.played.paused])).toEqual(['AUDIO',false]);
});
