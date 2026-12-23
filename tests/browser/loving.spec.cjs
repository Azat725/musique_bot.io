const { test, expect } = require('@playwright/test');

for (const reduced of [false, true]) {
  test(`Loving note stays in the header, reduced motion: ${reduced}`, async ({ page, baseURL }, info) => {
    const lang = reduced ? 'en' : 'ru';
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await page.addInitScript(({ lang, reduced }) => {
      localStorage.setItem('musique.settings', JSON.stringify({
        storiesSeen: true, themeModeSet: true, lang, theme: reduced ? 'dark' : 'light', colorTheme: 'loving',
      }));
    }, { lang, reduced });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== baseURL) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      return route.fulfill({ json: {
        '/api/guest': { session: 'test' }, '/api/me': { user: { id: -1, kind: 'guest' }, token: 'test' },
        '/api/home': { recent: [], genres: [] }, '/api/recommend': { tracks: [] },
        '/api/likes': { tracks: [] }, '/api/history/ids': { ids: [] }, '/api/playlists': { playlists: [] },
        '/api/artists': { artists: [] }, '/api/state': { settings: null, queue: null },
      }[url.pathname] || {} });
    });
    await page.goto('/?api=' + baseURL);
    const button = page.getByRole('button', { name: reduced ? 'Open note' : 'Открыть записку' });
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width);
    const hero = page.locator('.hero');
    const before = await hero.boundingBox();
    await button.evaluate(el => {
      window.beats = 0;
      const svg = el.querySelector('svg');
      const animate = svg.animate.bind(svg);
      svg.animate = (...args) => { window.beats++; return animate(...args); };
    });
    if (reduced) await button.press('Enter');
    else await button.click();
    await expect(hero.getByRole('status')).toHaveText(reduced ? 'You know who this is for ♡' : 'Ты знаешь, для кого ♡');
    expect(await page.evaluate(() => window.beats)).toBe(reduced ? 0 : 1);
    expect(await hero.boundingBox()).toEqual(before);
    await hero.screenshot({ path: info.outputPath('header.png') });
    await expect(hero.locator('.hero__title')).toBeVisible();
    await page.locator('[data-tab="settings"]').click();
    await page.locator('.theme-tile[data-value="classic"]').click();
    await page.locator('[data-tab="home"]').click();
    await expect(hero).toBeVisible();
    await expect(button).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}
