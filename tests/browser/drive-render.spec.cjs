const { test, expect } = require('@playwright/test');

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

test('passing a shop at night leaves the opposite side of the street clear', async ({ page }) => {
  await page.route('**/renderer-test', route => route.fulfill({
    contentType: 'text/html', body: '<canvas width="812" height="375"></canvas>',
  }));
  await page.goto('/renderer-test');
  const sameStreet = await page.evaluate(async () => {
    const { makeWorld } = await import('/js/drive/world.js');
    const { styleFor } = await import('/js/drive/styles.js');
    const { createRenderer } = await import('/js/drive/render.js');
    const style = styleFor('ussr', 2007), world = makeWorld('priora', style);
    // The left end of this shopfront has just passed the driver. Its projection used to wrap onto the road on the right.
    world.buildings = [];
    const canvas = document.querySelector('canvas');
    const frame = { car: { x: 505, y: 480, h: 0 }, traffic: { cars: [], peds: [] }, time: 1 };
    const rightHalf = () => {
      const renderer = createRenderer(canvas, world, style);
      renderer.setEnv({ time: 'night', rain: true });
      renderer.draw(frame);
      return canvas.getContext('2d').getImageData(canvas.width / 2, 0, canvas.width / 2, canvas.height).data;
    };
    const before = rightHalf();
    world.buildings.push({ id: 3, tone: 0, x0: 480, x1: 580, y0: 489, y1: 539, h: 14 });
    return rightHalf().every((value, i) => value === before[i]);
  });
  expect(sameStreet).toBe(true);
});
