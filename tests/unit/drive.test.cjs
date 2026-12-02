const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// the pure modules of the driving game have no imports: each loads on its own
const load = (file) => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../../docs/js/drive/', file), 'utf8')));
const setup = async (country = 'it', year = 1965, id = 'fiat500') => {
  const [W, P, T, S] = await Promise.all([load('world.js'), load('physics.js'), load('traffic.js'), load('styles.js')]);
  const style = S.styleFor(country, year);
  const world = W.makeWorld(id, style);
  return { W, P, T, S, style, world, spec: S.carSpec(id) };
};

test('the town is under a kilometre, the same for the same seed, and every house stands off the road', async () => {
  const { W, world, style } = await setup();
  assert.ok(world.size <= 1000);
  assert.equal(JSON.stringify(W.makeWorld('fiat500', style).buildings), JSON.stringify(world.buildings));
  assert.ok(world.buildings.length > 200 && world.lamps.length > 500 && world.lights.length === 4 * world.junctions.length);
  assert.equal(world.buildings.filter((b) => b.cinema).length, 2);
  for (const b of world.buildings) for (const [x, y] of [[b.x0, b.y0], [b.x1, b.y0], [b.x0, b.y1], [b.x1, b.y1]]) assert.ok(!world.onRoad(x, y), `a house on the road at ${x},${y}`);
  assert.ok(world.onRoad(480, 100) && world.onRoad(100, 480) && !world.onRoad(60, 60) && !world.onRoad(-30, 480) && !world.onRoad(480, 1000));
});

test('whatever the driver does, the car never leaves the road (no way onto the pavement)', async () => {
  for (const [country, year, id] of [['it', 1965, 'fiat500'], ['uk', 1961, 'etype'], ['us', 1984, 'corvette']]) {
    const { W, P, S, world, style, spec } = await setup(country, year, id);
    const car = P.makeCar(spec, W.startSpot(style.lht));
    let seed = 7;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    let input = { throttle: 1, brake: 0, steer: 0, hand: false };
    for (let step = 0; step < 60 * 240; step++) {
      if (step % 45 === 0) input = { throttle: rnd() < 0.8 ? 1 : 0, brake: rnd() < 0.15 ? 1 : 0, steer: rnd() * 2 - 1, hand: rnd() < 0.05 };
      P.stepCar(car, input, 1 / 60, world.onRoad);
      assert.ok(P.outline(car).every(([x, y]) => world.onRoad(x, y)), `${id} left the road at step ${step}`);
    }
    assert.ok(Math.abs(car.v) <= spec.top / 3.6 + 1e-9);
    assert.ok(car.rpm >= spec.idle * 0.7 && car.rpm <= spec.red * 1.2);
    assert.ok(S.carSpec('nonsense').top > 0);
  }
});

test('a car pulls away, reaches speed, stops when braking and then reverses when brake is held', async () => {
  const { W, P, world, style, spec } = await setup();
  const car = P.makeCar(spec, W.startSpot(style.lht));
  const go = (inp, secs) => { for (let i = 0; i < 60 * secs; i++) P.stepCar(car, { steer: 0, hand: false, throttle: 0, brake: 0, ...inp }, 1 / 60, world.onRoad); };
  go({ throttle: 1 }, 8);
  assert.ok(car.v > 8, `speed ${car.v}`);
  assert.ok(car.gear >= 2);
  go({ brake: 1 }, 6);
  assert.ok(car.v <= 0 && car.v >= -5);
  go({}, 16);
  assert.ok(Math.abs(car.v) < 0.5);
  const reading = P.speedReading(car);
  assert.ok(reading.unit === 'km/h' && reading.value >= 0);
});

test('other cars keep to roads and lanes, never overlap each other and never touch the pavement; people stay on pavements', async () => {
  for (const [country, year, id] of [['it', 1965, 'fiat500'], ['jp', 1985, 'ae86']]) {
    const { W, T, world, style } = await setup(country, year, id);
    const tr = T.makeTraffic(world, W.rng(id + 'traffic'), style);
    assert.ok(tr.cars.length >= 12 && tr.peds.length === 90);
    const player = { x: 480, y: 280, h: Math.PI / 2, v: 0 };
    let worst = 0;
    for (let step = 0; step < 60 * 300; step++) {
      T.stepTraffic(tr, player, 1 / 20);
      if (step % 20) continue;
      for (const c of tr.cars) assert.ok(world.onRoad(c.x, c.y), `a car off the road at ${c.x.toFixed(1)},${c.y.toFixed(1)}`);
      for (const p of tr.peds) if (!p.cross || p.state !== 'go') assert.ok(!world.onRoad(p.x, p.y), `a person on the road at ${p.x.toFixed(1)},${p.y.toFixed(1)}`); // on the road only on a zebra, only walking over
      for (let i = 0; i < tr.cars.length; i++) for (let j = i + 1; j < tr.cars.length; j++) {
        const hit = T.overlap({ ...tr.cars[i], len: 3.6, wid: 1.5 }, { ...tr.cars[j], len: 3.6, wid: 1.5 });
        if (hit) worst = Math.max(worst, hit.depth);
      }
    }
    assert.ok(worst < 1.2, `cars drove into each other (${worst.toFixed(2)} m)`);
    const keeps = tr.cars.every((c) => { const lane = Math.min(Math.abs(c.x - Math.round(c.x / 120) * 120), Math.abs(c.y - Math.round(c.y / 120) * 120)); return lane < 6.01; });
    assert.ok(keeps);
  }
});

test('traffic drives on the left in Britain and Japan and on the right elsewhere', async () => {
  const left = await setup('uk', 1961, 'etype'), right = await setup('de', 1960, 'beetle');
  assert.equal(left.style.lht, true);
  assert.equal(right.style.lht, false);
  const bridge = left.world.bridges[0], axis = (bridge.x0 + bridge.x1) / 2;
  assert.ok(left.W.startSpot(true).x < axis);
  assert.ok(right.W.startSpot(false).x > axis);
  const dir = (s) => { const tr = s.T.makeTraffic(s.world, s.W.rng('x'), s.style); const car = tr.cars[0]; const next = { ...car, ...{} }; return { car, next }; };
  for (const s of [left, right]) {
    const { car } = dir(s);
    const before = { x: car.x, y: car.y };
    s.T.stepTraffic({ cars: [car], peds: [] }, { x: -999, y: -999, h: 0, v: 0 }, 0.5);
    // the lane is on the driver's left or right of the road's middle line, whichever the country keeps
    const nx = Math.sin(car.h), ny = -Math.cos(car.h); // to the right of the heading
    const cx = Math.round(car.x / 120) * 120, cy = Math.round(car.y / 120) * 120;
    const offset = Math.abs(Math.cos(car.h)) > 0.7 ? (car.y - cy) * ny : (car.x - cx) * nx; // positive: right of the middle line
    if (Math.abs(offset) > 1) assert.equal(offset > 0, !s.style.lht, 'wrong side of the road');
    assert.ok(before.x !== undefined);
  }
});

test('two rectangles that overlap are pushed apart, apart ones are left alone', async () => {
  const { T } = await setup();
  assert.equal(T.overlap({ x: 0, y: 0, h: 0, len: 4, wid: 2 }, { x: 10, y: 0, h: 0, len: 4, wid: 2 }), null);
  const hit = T.overlap({ x: 0, y: 0, h: 0, len: 4, wid: 2 }, { x: 3, y: 0, h: 0, len: 4, wid: 2 });
  assert.ok(hit && hit.depth > 0 && Math.abs(hit.x) === 1);
});

test('the zebra crossings lie across the roads, from kerb to kerb, and none leads out of the town', async () => {
  const { world } = await setup();
  assert.ok(world.crossings.length > 200);
  for (const c of world.crossings) {
    assert.ok(world.onRoad((c.ax + c.bx) / 2, (c.ay + c.by) / 2), 'the middle of a crossing is on the road');
    assert.ok(!world.onRoad(c.ax, c.ay) && !world.onRoad(c.bx, c.by), 'its ends are on the pavements');
  }
});

test('people wait at the kerb for a car that is coming, the player included, then cross; cars stop for them', async () => {
  const { W, T, world, style } = await setup();
  const tr = T.makeTraffic(world, W.rng('crossing'), style);
  const crossers = tr.peds.filter((p) => p.cross);
  assert.equal(crossers.length, 30);
  const p = crossers[0], c = p.cross;
  tr.peds = [p]; tr.cars = [];
  p.state = 'wait'; p.timer = 0;
  // the player's car driving at the crossing along the road, 8 m away: they wait
  const dir = Math.abs(c.bx - c.ax) > Math.abs(c.by - c.ay) ? [0, 1] : [1, 0]; // along the road: across the crossing's line
  const player = { x: c.x - dir[0] * 8, y: c.y - dir[1] * 8, h: Math.atan2(dir[1], dir[0]), v: 9 };
  for (let i = 0; i < 20; i++) T.stepTraffic(tr, player, 0.1);
  assert.equal(p.state, 'wait', 'stepped out in front of a car that was coming');
  // the same car further off: they go, and it is the driver who has to slow down
  const far = { ...player, x: c.x - dir[0] * 16, y: c.y - dir[1] * 16 };
  for (let i = 0; i < 10; i++) T.stepTraffic(tr, far, 0.1);
  assert.equal(p.state, 'go');
  // someone walking over: a car of the traffic comes up to them and stops before them
  const car = { id: 0, x: c.x - dir[0] * 25, y: c.y - dir[1] * 25, h: Math.atan2(dir[1], dir[0]), v: 9, cruise: 9, wait: 0, braking: false, path: { pts: [[c.x - dir[0] * 25, c.y - dir[1] * 25], [c.x + dir[0] * 25, c.y + dir[1] * 25]], dist: [0, 50, 100], length: 100 }, s: 0, len: 4, wid: 1.75 };
  tr.cars = [car]; p.t = 0.45; p.dir = 1;
  const away = { x: -500, y: -500, h: 0, v: 0 };
  let nearest = 99;
  for (let i = 0; i < 40; i++) { T.stepTraffic(tr, away, 0.1); if (p.state === 'go') nearest = Math.min(nearest, Math.hypot(car.x - p.x, car.y - p.y)); }
  assert.ok(nearest > 2, `the car came within ${nearest.toFixed(1)} m of a person on the crossing`);
  // and the player who does not slow down hits them
  p.state = 'go'; p.t = 0.5; p.x = c.x; p.y = c.y;
  assert.equal(T.pedHit({ x: c.x - dir[0] * 1.5, y: c.y - dir[1] * 1.5, h: Math.atan2(dir[1], dir[0]), len: 4, wid: 1.7 }, p), true);
  assert.equal(T.pedHit({ x: c.x - dir[0] * 9, y: c.y - dir[1] * 9, h: Math.atan2(dir[1], dir[0]), len: 4, wid: 1.7 }, p), false);
  p.state = 'wait';
  assert.equal(T.pedHit({ x: c.x, y: c.y, h: 0, len: 4, wid: 1.7 }, p), false, 'those waiting at the kerb cannot be hit');
});

test('records: a clean run is a record only from 50 m on, a race counts from the first movement and costs seconds for touches, nothing leaves the device', async () => {
  const R = await load('records.js');
  const mem = new Map(), storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const rec = R.loadRecords(storage);
  assert.deepEqual(rec, { clean: 0, race: 0 });
  const run = R.makeRun();
  run.clean = 30; assert.equal(R.endRun(run, rec), 0); // too short
  run.clean = 412.7; assert.equal(R.endRun(run, rec), 412); assert.equal(rec.clean, 412); assert.equal(run.clean, 0);
  run.clean = 300; assert.equal(R.endRun(run, rec), 0); // not a record
  R.saveRecords(storage, rec);
  assert.deepEqual(R.loadRecords(storage), { clean: 412, race: 0 });
  assert.deepEqual(R.loadRecords({ getItem() { throw new Error('private mode'); } }), { clean: 0, race: 0 });
  assert.deepEqual(R.loadRecords({ getItem: () => 'not json' }), { clean: 0, race: 0 });
  assert.doesNotThrow(() => R.saveRecords({ setItem() { throw new Error('full'); } }, rec));

  const { W, world } = await (async () => { const s = await setup(); return { W: s.W, world: s.world }; })();
  const car = { x: 483, y: 280, v: 0 };
  const course = R.makeCourse(world, W.rng('race'), car);
  assert.equal(course.points.length, 6);
  assert.equal(JSON.stringify(course.points), JSON.stringify(R.makeCourse(world, W.rng('race'), car).points)); // the same race for the same seed
  for (const p of course.points) assert.ok(world.onRoad(p.x, p.y), 'a checkpoint off the road');
  R.stepCourse(course, car, 5);
  assert.equal(course.time, 0, 'the clock waits for the car to move');
  car.v = 3;
  R.stepCourse(course, car, 2);
  assert.equal(course.time, 2);
  let events = [];
  for (const p of course.points) { Object.assign(car, { x: p.x, y: p.y }); events.push(R.stepCourse(course, car, 10)); }
  assert.deepEqual(events, ['point', 'point', 'point', 'point', 'point', 'finish']);
  assert.equal(course.done, true);
  course.touches = 2;
  assert.equal(R.courseTotal(course), course.time + 2 * R.PENALTY);
  const first = R.finishCourse(course, rec);
  assert.equal(first.best, true); assert.equal(rec.race, first.total);
  course.touches = 5;
  assert.equal(R.finishCourse(course, rec).best, false); // slower: the record stays
  assert.equal(R.clock(75.4), '1:15');
});

test('steering remembers a tap between ticks and releasing one key keeps its alias held', async () => {
  const { createControls } = await load('controls.js');
  const previous = global.window;
  global.window = new EventTarget();
  const element = () => Object.assign(new EventTarget(), { classList: { toggle() {} } });
  const parts = Object.fromEntries(['left', 'right', 'gas', 'brake', 'lights', 'horn'].map(name => [name, element()]));
  const controls = createControls(parts, { horn() {} });
  const key = (type, code) => window.dispatchEvent(Object.assign(new Event(type), { code }));
  try {
    key('keydown', 'KeyD');
    key('keyup', 'KeyD');
    assert.ok(controls.read(1 / 60).steer > 0);
    assert.equal(controls.read(1 / 60).steer, 0);
    key('keydown', 'KeyA');
    key('keydown', 'ArrowLeft');
    key('keyup', 'KeyA');
    controls.read(1 / 60);
    assert.ok(controls.read(1 / 60).steer < -0.05);
    window.dispatchEvent(new Event('blur'));
    assert.equal(controls.read(1 / 60).steer, 0);
  } finally {
    controls.destroy();
    if (previous === undefined) delete global.window;
    else global.window = previous;
  }
});

test('a steady curve follows the same arc at different physics step sizes', async () => {
  const { P, spec } = await setup();
  const turn = hz => {
    const car = P.makeCar(spec, { x: 0, y: 0, h: 0 });
    car.v = 10;
    for (let i = 0; i < hz; i++) P.stepCar(car, { throttle: 0, brake: 0, steer: 0.5 }, 1 / hz, () => true);
    return car;
  };
  const slow = turn(30), fast = turn(120);
  assert.ok(fast.y < -1 && fast.h < 0);
  assert.ok(Math.hypot(slow.x - fast.x, slow.y - fast.y) < 0.15);
});

test('only bridge decks carry traffic across the river and the quay stays uninterrupted', async () => {
  const { W, T, world, style } = await setup();
  const { river, bridges } = world;
  assert.equal(bridges.length, 2);
  const mid = (river.y0 + river.y1) / 2;
  for (let x = 0; x <= world.size; x++) {
    const onDeck = bridges.some(b => x >= b.x0 + world.walk && x <= b.x1 - world.walk);
    assert.equal(world.onRoad(x, mid), onDeck);
    assert.ok(world.onRoad(x, 600));
  }
  for (const c of world.crossings) {
    assert.ok(c.y < river.y0 || c.y > river.y1);
    assert.ok(c.y !== 600 || c.x <= 130 || c.x >= 830);
  }
  for (const p of T.makeTraffic(world, W.rng('quay'), style).peds) {
    if (Math.min(p.ay, p.by) > mid || Math.max(p.ay, p.by) < mid) continue;
    assert.ok(bridges.some(b => p.ax >= b.x0 && p.ax <= b.x1 && p.bx >= b.x0 && p.bx <= b.x1));
  }
  for (const road of world.roads) {
    for (let i = 0; i <= 12; i++) {
      assert.ok(world.onRoad(road.x0 + i / 12 * (road.x1 - road.x0), road.y0 + i / 12 * (road.y1 - road.y0)));
    }
  }
});
