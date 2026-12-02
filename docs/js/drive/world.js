/** The town of the driving game: a square of 8 × 8 blocks, 960 m on a side (under a kilometre), a grid of roads with
 *  pavements, houses, two cinemas, a park, lamps, traffic lights (always green), zebra crossings and trees. Pure data and geometry: no
 *  browser, no imports, so it can be tested on its own.
 *
 *  Coordinates are in metres: x to the east, y to the north, height up. Road i of each axis lies on the line i × CELL. */

export const CELL = 120, N = 8, SIZE = CELL * N, ROAD = 12, HALF = ROAD / 2, WALK = 3;

export function hash(text) {
  let a = 2166136261;
  for (const ch of String(text)) a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
  return a >>> 0;
}

/** A small seeded random generator: the same seed always makes the same town. */
export function rng(seed) {
  let a = typeof seed === 'number' ? seed >>> 0 : hash(seed);
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const river = { x0: -CELL, y0: 5 * CELL + HALF + WALK, x1: SIZE + CELL, y1: 6 * CELL - HALF - WALK };
const bridgeLines = [1, 7];
const bridges = bridgeLines.map(i => ({
  x0: i * CELL - HALF - WALK, x1: i * CELL + HALF + WALK, y0: river.y0, y1: river.y1,
}));

function verticalStreet(i, j) {
  if (j === 5) return bridgeLines.includes(i);
  return j !== 4 || i <= 1 || i >= 7;
}

export function onRoad(x, y) {
  if (x < -HALF || x > SIZE + HALF || y < -HALF || y > SIZE + HALF) return false;
  if (Math.abs(y - Math.round(y / CELL) * CELL) <= HALF) return true;
  const i = Math.round(x / CELL);
  return Math.abs(x - i * CELL) <= HALF && verticalStreet(i, Math.floor(y / CELL));
}

/**
 * Builds the town for a style (see styles.js). Blocks run from -1 to N: the outer ring only closes the view with
 * houses, the cars never reach it.
 */
export function makeWorld(seed, style) {
  const rnd = rng(seed);
  const buildings = [], blocks = [], lamps = [], lights = [], trees = [], crossings = [];
  const roads = [], closures = [], junctions = [];
  for (let i = 0; i <= N; i++) for (let j = 0; j <= N; j++) {
    const x = i * CELL, y = j * CELL;
    if (i < N) roads.push({ x0: x, y0: y, x1: x + CELL, y1: y });
    if (j < N) {
      if (verticalStreet(i, j)) roads.push({ x0: x, y0: y, x1: x, y1: y + CELL });
      else closures.push({ x0: x - HALF, y0: y + HALF, x1: x + HALF, y1: y + CELL - HALF });
    }
    if ((j > 0 && verticalStreet(i, j - 1)) || (j < N && verticalStreet(i, j))) junctions.push({ x, y });
  }
  const cinemas = new Set(), park = `${N / 2 - 1},${N / 2}`;
  while (cinemas.size < 2) {
    const i = 1 + Math.floor(rnd() * (N - 2)), j = 1 + Math.floor(rnd() * (N - 2));
    if (j !== 5 && `${i},${j}` !== park) cinemas.add(`${i},${j}`);
  }
  let id = 0;
  for (let i = -1; i <= N; i++) for (let j = -1; j <= N; j++) {
    if (j === 5) continue; // the river occupies this entire row, including the outer ring
    const x0 = i * CELL + HALF + WALK, x1 = (i + 1) * CELL - HALF - WALK, y0 = j * CELL + HALF + WALK, y1 = (j + 1) * CELL - HALF - WALK;
    const real = i >= 0 && i < N && j >= 0 && j < N, key = `${i},${j}`;
    const kind = !real ? 'ring' : key === park ? 'park' : cinemas.has(key) ? 'cinema' : 'town';
    blocks.push({ x0, y0, x1, y1, kind, real });
    const height = () => style.heights[0] + rnd() * (style.heights[1] - style.heights[0]);
    const add = (bx0, by0, bx1, by1, h, extra = {}) => buildings.push({ id: id++, x0: bx0, y0: by0, x1: bx1, y1: by1, h, tone: Math.floor(rnd() * style.walls.length), ...extra });
    if (kind === 'ring') add(x0, y0, x1, y1, 16 + rnd() * 20);
    else if (kind === 'park') {
      for (let k = 0; k < 36; k++) trees.push({ x: x0 + 6 + rnd() * (x1 - x0 - 12), y: y0 + 6 + rnd() * (y1 - y0 - 12), s: 0.8 + rnd() * 0.7 });
    } else if (kind === 'cinema') {
      add(x0, y0, x1, y1, 12 + rnd() * 3, { cinema: true });
    } else {
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, gap = 2;
      for (const [ax, ay, bx, by] of [[x0, y0, mx - gap, my - gap], [mx + gap, y0, x1, my - gap], [x0, my + gap, mx - gap, y1], [mx + gap, my + gap, x1, y1]]) {
        if (rnd() < 0.08) { // an empty lot with a few trees
          trees.push({ x: (ax + bx) / 2, y: (ay + by) / 2, s: 1 });
          continue;
        }
        const inset = rnd() * 3;
        add(ax, ay, bx - inset, by - inset, height());
      }
    }
  }
  // lamps along every road, both pavements, away from the crossings; trees between the lamps now and then
  for (let line = 0; line <= N; line++) for (let at = 18; at < SIZE; at += 30) {
    const near = Math.abs(at - Math.round(at / CELL) * CELL) < ROAD + 4;
    if (near) continue;
    for (const side of [-1, 1]) {
      const off = line * CELL + side * (HALF + 1.2);
      if (verticalStreet(line, Math.floor(at / CELL))) lamps.push({ x: off, y: at, arm: -side, axis: 'v' });
      lamps.push({ x: at, y: off, arm: -side, axis: 'h' });
      if (rnd() < 0.3) { const o = line * CELL + side * (HALF + 1.5); trees.push({ x: o, y: at + 15, s: 0.7 + rnd() * 0.4 }, { x: at + 15, y: o, s: 0.7 + rnd() * 0.4 }); }
    }
  }
  // traffic lights at every crossing: the green lamp is the only one lit
  for (const { x, y } of junctions) for (const sx of [-1, 1]) for (const sy of [-1, 1]) lights.push({ x: x + sx * (HALF + 1.4), y: y + sy * (HALF + 1.4) });
  // a zebra crossing on each arm of a crossing that has a road beyond it: across the road, from kerb to kerb (where the stripes are drawn)
  for (let i = 0; i <= N; i++) for (let j = 0; j <= N; j++) for (const [ax, ay] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if (i + ax < 0 || i + ax > N || j + ay < 0 || j + ay > N) continue;
    if (!verticalStreet(i, j) && !verticalStreet(i, j - 1)) continue;
    if (ay && !verticalStreet(i, ay > 0 ? j : j - 1)) continue;
    const x = i * CELL + ax * (HALF + 1.6), y = j * CELL + ay * (HALF + 1.6), ex = Math.abs(ay) * (HALF + 1.2), ey = Math.abs(ax) * (HALF + 1.2);
    crossings.push({ x, y, ax: x - ex, ay: y - ey, bx: x + ex, by: y + ey });
  }
  return { river, bridges, roads, closures, junctions, size: SIZE, cell: CELL, half: HALF, walk: WALK, buildings, blocks, lamps, lights, crossings, trees: trees.filter(t => !onRoad(t.x, t.y) && !(t.y >= river.y0 && t.y <= river.y1)), onRoad };
}

/** Start on the south approach to the iron bridge, in the lane used by local traffic. */
export function startSpot(lht) {
  return { x: bridgeLines[0] * CELL + (lht ? -3 : 3), y: river.y0 - 45, h: Math.PI / 2 };
}
