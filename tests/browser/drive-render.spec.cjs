const { test } = require('@playwright/test');

test('a pedestrian with a high-bit crossing seed can be rendered', async ({ page }) => {
  await page.route('**/renderer-test', route => route.fulfill({
    contentType: 'text/html',
    body: '<canvas width="812" height="375"></canvas>',
  }));
  await page.goto('/renderer-test');
  await page.evaluate(async () => {
    const { makeWorld } = await import('/js/drive/world.js');
    const { styleFor } = await import('/js/drive/styles.js');
    const { createRenderer } = await import('/js/drive/render.js');
    const style = styleFor('it', 1965);
    const renderer = createRenderer(document.querySelector('canvas'), makeWorld('fiat500', style), style);
    const car = { x: 123, y: 585, h: Math.PI / 2 };
    const ped = { x: 123, y: 596, rs: 0x80000000, tall: 1, phase: 0, coat: style.coats[0] };
    renderer.draw({ car, traffic: { cars: [], peds: [ped] }, time: 1 });
  });
});
