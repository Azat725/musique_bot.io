/** Draws the town from the driver's seat on a canvas: a small perspective engine of our own (flat polygons, painter's
 *  order, no gradients). Everything is a flat colour; the darkness and the distance are colours mixed towards the sky,
 *  step by step. The time of day (night, dusk, day) and the rain change the palette below. No imports: the world, the
 *  style and the state come in as arguments. */

const NEAR = 0.5, EYE = 1.15, FOV = 78 * Math.PI / 180;
/** The palettes. `dim` is how far the colours of houses, cars and people sink towards `shade` (night 1, day 0), `vis` the sight in
 *  metres without and with the headlights, `win` the dark, the lit and the shop windows, `rain` the colour of falling drops. */
const TIMES = {
  night: { sky: ['#04070D', '#070C16', '#0B1322', '#111B30', '#1A2842', '#25365A'], fog: '#1B2744', asphalt: '#14161B', wet: '#222A3A', pavement: '#2D323A', mark: '#B4B096', zebra: '#9A9884', park: '#142A1E',
    tree: ['#0D2A1F', '#0A2018'], shade: '#04060B', dim: 1, stars: 1, vis: [190, 330], win: ['#0C1018', '#F3C25A', '#FFB347'], lamps: true, cloud: '#0B1018', rain: 'rgba(170,190,225,0.3)', sun: 0 },
  dusk: { sky: ['#2B2A52', '#4A3F6E', '#7A4F72', '#B8615F', '#E58B56', '#F6BE72'], fog: '#6A5470', asphalt: '#2B2C33', wet: '#4A4458', pavement: '#4B4A55', mark: '#CFC8A8', zebra: '#CFC9B4', park: '#26402F',
    tree: ['#1E3A2C', '#17301F'], shade: '#1B1730', dim: 0.5, stars: 0.3, vis: [280, 340], win: ['#1D2132', '#F3C25A', '#FFB347'], lamps: true, cloud: '#3C3548', rain: 'rgba(210,200,230,0.3)', sun: 0.84 },
  day: { sky: ['#5C8DD0', '#76A4DA', '#92B8E3', '#AFCBEA', '#CFE0F2', '#E7EEF6'], fog: '#C6D5E5', asphalt: '#4B4E54', wet: '#3C4451', pavement: '#8D8E89', mark: '#E8E4CE', zebra: '#EEECE2', park: '#44824F',
    tree: ['#2F6B3F', '#3B7C4B'], shade: '#0B0C10', dim: 0, stars: 0, vis: [420, 420], win: ['#3B5069', '#6F90B2', '#86A0BA'], lamps: false, cloud: '#8C96A2', rain: 'rgba(90,105,130,0.4)', sun: 0.26 },
};

const rgbCache = new Map(), mixCache = new Map();
const rgb = (c) => { let v = rgbCache.get(c); if (!v) { v = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)); rgbCache.set(c, v); } return v; };
/** `a` mixed towards `b` by t (0..1), in 16 steps so the same strings come back. */
function mix(a, b, t) {
  const k = Math.round(Math.min(1, Math.max(0, t)) * 16), key = a + b + k;
  let v = mixCache.get(key);
  if (!v) { const x = rgb(a), y = rgb(b), u = k / 16; v = '#' + x.map((c, i) => Math.round(c + (y[i] - c) * u).toString(16).padStart(2, '0')).join(''); mixCache.set(key, v); }
  return v;
}
const hashInt = (a, b, c, d) => (Math.imul(a + 1, 73856093) ^ Math.imul(b + 1, 19349663) ^ Math.imul(c + 1, 83492791) ^ Math.imul(d + 1, 2654435761)) >>> 0;

export function createRenderer(canvas, world, style) {
  const ctx = canvas.getContext('2d', { alpha: false });
  const signFont = '600 32px Georgia, serif';
  ctx.font = signFont;
  // Some WebViews have no Japanese font and paint no ink for these glyphs.
  const glyph = ctx.measureText(style.cinema[0]);
  const signText = glyph.actualBoundingBoxLeft === 0 && glyph.actualBoundingBoxRight === 0 ? 'CINEMA' : style.cinema;
  let W = 1, H = 1, focal = 1, hor = 0, vis = 200, visWanted = 200, quality = 1, vx = 0.5; // vx: where along the screen the eye looks straight ahead (0..1)
  let theme = TIMES.night, raining = false;
  const night = (c, t = 0.7) => mix(c, theme.shade, t * theme.dim);
  const drops = Array.from({ length: 140 }, (_, i) => ({ x: (hashInt(i, 11, 2, 3) % 1000) / 1000, y: (hashInt(i, 5, 12, 6) % 1000) / 1000, s: 0.8 + (hashInt(i, 7, 8, 13) % 100) / 160, l: 9 + (hashInt(i, 14, 8, 9) % 14) }));
  let camX = 0, camY = 0, cosH = 1, sinH = 0, camH = 0, jitterX = 0;
  const stars = Array.from({ length: 90 }, (_, i) => ({ a: ((hashInt(i, 1, 2, 3) % 6283) / 1000) - Math.PI, e: (hashInt(i, 4, 5, 6) % 1000) / 1000, s: 1 + (hashInt(i, 7, 8, 9) % 3) * 0.4 }));

  function resize() {
    const box = canvas.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2) * quality;
    W = Math.max(1, Math.round(box.width)); H = Math.max(1, Math.round(box.height));
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    focal = W / (2 * Math.tan(FOV / 2));
    hor = H * 0.37;
  }

  // ----- projection -----
  const fwd = (x, y) => (x - camX) * cosH + (y - camY) * sinH;
  const side = (x, y) => (x - camX) * sinH - (y - camY) * cosH;
  const sx = (r, f) => W * vx + jitterX + focal * r / f;
  const sy = (z, f) => hor + focal * (EYE - z) / f;
  const fog = (c, d) => mix(c, theme.fog, Math.pow(Math.min(1, d / vis), 1.35) * 0.92);

  /** A flat polygon in the world → screen points (clipped at the near plane), or null. */
  function project(pts) {
    const cam = pts.map((p) => [side(p[0], p[1]), EYE - p[2], fwd(p[0], p[1])]);
    const out = [];
    for (let i = 0; i < cam.length; i++) {
      const a = cam[i], b = cam[(i + 1) % cam.length], ina = a[2] >= NEAR, inb = b[2] >= NEAR;
      if (ina) out.push(a);
      if (ina !== inb) { const t = (NEAR - a[2]) / (b[2] - a[2]); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, NEAR]); }
    }
    return out.length < 3 ? null : out.map((p) => [W * vx + jitterX + focal * p[0] / p[2], hor + focal * p[1] / p[2]]);
  }
  function fillPoly(pts, color) {
    const s = project(pts);
    if (!s) return false;
    ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(s[0][0], s[0][1]);
    for (let i = 1; i < s.length; i++) ctx.lineTo(s[i][0], s[i][1]);
    ctx.closePath(); ctx.fill();
    return true;
  }
  const dist = (x, y) => Math.hypot(x - camX, y - camY);

  // ----- the sky -----
  function drawSky(t) {
    const bandH = hor / theme.sky.length;
    theme.sky.forEach((c, i) => { ctx.fillStyle = raining ? mix(c, theme.cloud, 0.55) : c; ctx.fillRect(0, i * bandH, W, bandH + 1); });
    // A few broad cloud banks give the skyline a direction as the driver turns.
    for (let i = 0; i < 15; i++) {
      const bearing = i * 2 * Math.PI / 15 + Math.sin(i * 19) * 0.06 + t * 0.0007 - camH;
      const angle = Math.atan2(Math.sin(bearing), Math.cos(bearing));
      if (Math.abs(angle) > FOV) continue;
      const x = W * vx + Math.tan(angle) * focal;
      const y = hor * (0.32 + (i % 5) * 0.1);
      const w = W * (0.08 + (i % 3) * 0.045), h = hor * (0.025 + (i % 4) * 0.012);
      ctx.fillStyle = mix(theme.sky[3], raining ? theme.cloud : theme.sky[5], 0.7);
      ctx.beginPath(); ctx.moveTo(x - w, y);
      ctx.bezierCurveTo(x - w * 0.8, y - h, x - w * 0.65, y - h, x - w * 0.5, y - h * 0.75);
      ctx.bezierCurveTo(x - w * 0.25, y - h * 2.8, x + w * 0.18, y - h * 2.4, x + w * 0.27, y - h);
      ctx.bezierCurveTo(x + w * 0.5, y - h * 1.4, x + w * 0.65, y - h * 0.2, x + w, y);
      ctx.closePath(); ctx.fill();
    }
    const starry = theme.stars * (raining ? 0.25 : 1);
    if (starry) {
      ctx.fillStyle = '#E8E4D2';
      for (const s of stars) {
        let a = s.a - camH; a = Math.atan2(Math.sin(a), Math.cos(a));
        if (Math.abs(a) > FOV / 2 + 0.1) continue;
        ctx.globalAlpha = (0.5 + 0.4 * Math.sin(t * 1.3 + s.a * 9)) * starry;
        ctx.fillRect(W * vx + jitterX + a * focal, s.e * hor * 0.8, s.s, s.s);
      }
      ctx.globalAlpha = 1;
    }
    if (raining) return; // the clouds hide the moon and the sun
    let m = 2.2 - camH; m = Math.atan2(Math.sin(m), Math.cos(m));
    if (Math.abs(m) >= FOV / 2 + 0.2) return;
    const mx = W * vx + jitterX + m * focal;
    if (theme.sun) { // the sun: a flat disc with a paler ring round it
      const my = hor * theme.sun, rad = Math.max(10, W * 0.02);
      ctx.fillStyle = theme.dim ? '#FFD59A' : '#FFF4C8'; ctx.globalAlpha = 0.3; ctx.beginPath(); ctx.arc(mx, my, rad * 1.9, 0, 7); ctx.fill(); ctx.globalAlpha = 1;
      ctx.fillStyle = theme.dim ? '#FFB36A' : '#FFFBE6'; ctx.beginPath(); ctx.arc(mx, my, rad, 0, 7); ctx.fill();
    } else {
      const my = hor * 0.3;
      ctx.fillStyle = '#F3EEDC'; ctx.beginPath(); ctx.arc(mx, my, Math.max(8, W * 0.016), 0, 7); ctx.fill();
      ctx.fillStyle = theme.sky[2]; ctx.beginPath(); ctx.arc(mx + 5, my - 3, Math.max(7, W * 0.014), 0, 7); ctx.fill();
    }
  }

  // ----- the ground: the road, the pavements, the markings -----
  function groundRect(x0, y0, x1, y1, color) {
    fillPoly([[x0, y0, 0], [x1, y0, 0], [x1, y1, 0], [x0, y1, 0]], color);
  }

  const spans = [];
  for (const [index, bridge] of world.bridges.entries()) {
    const length = (bridge.y1 - bridge.y0) / 8;
    for (let i = 0; i < 8; i++) for (const x of [bridge.x0, bridge.x1]) {
      spans.push({ x, y: bridge.y0 + (i + 0.5) * length, length, i, iron: index === 0 });
    }
  }

  function bridgeRail(span, d) {
    const { x, y, length, i, iron } = span;
    const a = y - length / 2, b = y + length / 2;
    const beam = (a, b, za, zb, width, color) => fillPoly([
      [x, a, za], [x, b, zb], [x, b, zb + width], [x, a, za + width],
    ], color);
    const metal = fog(night(iron ? '#425E60' : '#505862'), d);
    const stone = fog(night('#A99D87'), d);
    beam(a, b, 0, 0, 0.34, stone);
    beam(a, b, 0.86, 0.86, 0.16, metal);
    for (let j = 0; j < 4; j++) beam(a + j * length / 4, a + j * length / 4 + 0.14, 0.32, 0.32, 0.55, metal);
    if (iron) {
      // The top chord rises above the central bays. Each diagonal meets the next upright.
      const height = i => 1.45 + 3.9 * Math.sin(Math.PI * i / 8);
      const h0 = height(i), h1 = height(i + 1);
      beam(a, b, h0, h1, 0.38, metal);
      beam(a, a + 0.34, 0.32, 0.32, h0 - 0.32, metal);
      beam(a, b, i % 2 ? h0 : 0.32, i % 2 ? 0.32 : h1, 0.28, metal);
    } else {
      beam(a, a + 0.75, 0.32, 0.32, 1.08, stone);
    }
  }

  function drawWater(time, asphalt) {
    const r = world.river;
    if (camY < r.y0 - 380 || camY > r.y1 + 380) return;
    const water = mix(night('#477C89'), theme.fog, 0.25);
    groundRect(r.x0, r.y0, r.x1, r.y1, water);
    const glint = mix(water, theme.sky[4], 0.36);
    const drift = (time * 0.65) % 18;
    for (let row = 0; row < 8; row++) {
      const y = r.y0 + row * 12 + 6;
      for (let i = -7; i <= 7; i++) {
        const x = (Math.floor(camX / 18) + i) * 18 + drift + (row * 13 % 18);
        if (fwd(x, y) > 0) groundRect(x, y, x + 3 + row % 4, y + 0.25, glint);
      }
    }
    const quay = fog(night('#AE9E88'), Math.min(Math.abs(camY - r.y0), Math.abs(camY - r.y1)));
    for (const y of [r.y0, r.y1]) groundRect(r.x0, y - 2, r.x1, y + 2, quay);
    for (const b of world.bridges) {
      groundRect(b.x0, b.y0, b.x1, b.y1, theme.pavement);
      groundRect(b.x0 + world.walk, b.y0, b.x1 - world.walk, b.y1, asphalt);
    }
  }

  function drawGround(time) {
    const asphalt = raining ? mix(theme.asphalt, theme.wet, 0.6) : theme.asphalt; // a wet road is lighter and bluer
    ctx.fillStyle = asphalt; ctx.fillRect(0, hor, W, H - hor);
    for (const [d, k] of [[320, 1], [220, 0.8], [150, 0.6], [100, 0.4], [60, 0.25]]) { // the far ground fades into the haze
      const y = sy(0, d);
      ctx.fillStyle = mix(asphalt, theme.fog, k); ctx.fillRect(0, y, W, H - y);
    }
    const { blocks, cell, half, walk } = world;
    for (const b of blocks) {
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, d = dist(cx, cy);
      if (d > 360 || (fwd(cx, cy) < -90)) continue;
      const pad = walk; // the pavement runs 3 m past the houses
      fillPoly([[b.x0 - pad, b.y0 - pad, 0], [b.x1 + pad, b.y0 - pad, 0], [b.x1 + pad, b.y1 + pad, 0], [b.x0 - pad, b.y1 + pad, 0]], fog(b.kind === 'park' ? theme.park : theme.pavement, Math.max(0, d - 40)));
    }
    for (const c of world.closures) {
      if (Math.abs(camY - c.y0) < 400) groundRect(c.x0, c.y0, c.x1, c.y1, theme.pavement);
    }
    drawWater(time, asphalt);
    // the middle line and the crossings, only near the car
    const near = 170;
    for (let line = 0; line <= world.size / cell; line++) {
      const at = line * cell;
      for (const vertical of [true, false]) {
        const off = vertical ? Math.abs(camX - at) : Math.abs(camY - at);
        if (off > near) continue;
        const along = vertical ? camY : camX;
        for (let p = Math.floor((along - near) / 9) * 9; p < along + near; p += 9) {
          if (p < -half || p > world.size + half) continue;
          if (vertical && !world.onRoad(at, p + 1.6)) continue;
          const mod = ((p % cell) + cell) % cell;
          if (mod < half + 4 || mod > cell - half - 4) continue;
          const d = off + Math.abs(p - along);
          fillPoly(vertical ? [[at - 0.1, p, 0.01], [at + 0.1, p, 0.01], [at + 0.1, p + 3.2, 0.01], [at - 0.1, p + 3.2, 0.01]] : [[p, at - 0.1, 0.01], [p + 3.2, at - 0.1, 0.01], [p + 3.2, at + 0.1, 0.01], [p, at + 0.1, 0.01]], fog(theme.mark, d));
        }
      }
    }
    for (const crossing of world.crossings) {
      const { x, y } = crossing, d = dist(x, y);
      if (d > 110 || fwd(x, y) < -10) continue;
      const alongX = crossing.ay === crossing.by;
      for (let k = -2; k < 3; k++) {
        const px = alongX ? x + k * 2.2 : x, py = alongX ? y : y + k * 2.2;
        const w = alongX ? 0.55 : 1.2, l = alongX ? 1.2 : 0.55;
        fillPoly([[px - w, py - l, 0.01], [px + w, py - l, 0.01], [px + w, py + l, 0.01], [px - w, py + l, 0.01]], fog(theme.zebra, d));
      }
    }
  }

  function drawBeams(car) {
    const c = Math.cos(car.h), s = Math.sin(car.h), p = (a, b, z = 0.02) => [car.x + a * c - b * s, car.y + a * s + b * c, z];
    fillPoly([p(2, -1), p(2, 1), p(46, 11), p(46, -11)], 'rgba(255,232,180,0.05)');
    fillPoly([p(2, -0.8), p(2, 0.8), p(28, 5), p(28, -5)], 'rgba(255,232,180,0.06)');
    fillPoly([p(2, -0.6), p(2, 0.6), p(14, 2.2), p(14, -2.2)], 'rgba(255,232,180,0.07)');
  }

  // ----- walls with their windows -----
  const SIDE_SHADE = [0, 0.16, 0.05, 0.26]; // the four sides of a building catch the light differently, so it reads as a solid
  function wall(b, ax, ay, bx, by, index, d) {
    const fa = fwd(ax, ay), fb = fwd(bx, by), ra = side(ax, ay), rb = side(bx, by);
    if (fa < NEAR && fb < NEAR) return;
    // the part of the wall in front of the near plane, as a share u of its length
    let u0 = 0, u1 = 1;
    if (fa < NEAR) u0 = (NEAR - fa) / (fb - fa); else if (fb < NEAR) u1 = (fa - NEAR) / (fa - fb);
    // Clip the facade to the two edges of the windscreen before drawing its windows.
    for (const edge of [0, W]) {
      const bound = (edge - W * vx - jitterX) / focal;
      const sign = edge === 0 ? 1 : -1;
      const a = sign * (ra - fa * bound), b = sign * (rb - fb * bound);
      if (a < 0 && b < 0) return;
      if (a < 0) u0 = Math.max(u0, a / (a - b));
      if (b < 0) u1 = Math.min(u1, a / (a - b));
    }
    if (u0 >= u1) return;
    const L = Math.hypot(bx - ax, by - ay), tone = mix(night(style.walls[b.tone] || style.walls[0], 0.74), '#0B0C10', SIDE_SHADE[index] * (1 - theme.dim * 0.35));
    const r = (u) => ra + (rb - ra) * u, f = (u) => fa + (fb - fa) * u;
    const quad = (ua, ub, z0, z1) => { ctx.moveTo(sx(r(ua), f(ua)), sy(z0, f(ua))); ctx.lineTo(sx(r(ub), f(ub)), sy(z0, f(ub))); ctx.lineTo(sx(r(ub), f(ub)), sy(z1, f(ub))); ctx.lineTo(sx(r(ua), f(ua)), sy(z1, f(ua))); ctx.closePath(); };
    ctx.fillStyle = fog(tone, d); ctx.beginPath(); quad(u0, u1, 0, b.h); ctx.fill();
    ctx.fillStyle = fog(mix(tone, '#0B0C10', 0.32), d); ctx.beginPath(); quad(u0, u1, b.h - 0.7, b.h); quad(u0, u1, 0, 0.55); ctx.fill(); // the cornice and the plinth
    const wide = Math.abs(sx(r(u1), f(u1)) - sx(r(u0), f(u0)));
    if (wide < 10 || d > 225) return;
    const cols = Math.max(1, Math.floor(L / style.col)), floors = Math.max(1, Math.floor(b.h / style.floor));
    const spacing = 1.05 / L, halfSign = (signText.length * spacing + 1.6 / L) / 2;
    const lit = [], dark = [], shop = [];
    for (let c = 0; c < cols; c++) {
      const ua = Math.max(u0, (c + 0.22) / cols), ub = Math.min(u1, (c + 0.78) / cols);
      if (ua >= ub) continue;
      for (let row = 0; row < floors; row++) {
        const z0 = row === 0 ? 0.5 : row * style.floor + 0.9, z1 = row === 0 ? 2.7 : z0 + 1.45;
        if (z1 > b.h - 0.3) continue;
        if (b.cinema && z0 < 5.2 && ub > 0.5 - halfSign && ua < 0.5 + halfSign) continue;
        if (sy(z0, f(ua)) - sy(z1, f(ua)) < 1.6) continue;
        const h = hashInt(b.id, index, c, row) % 100;
        (row === 0 ? (h < 82 ? shop : dark) : h < 46 ? lit : dark).push([ua, ub, z0, z1]);
      }
    }
    for (const [list, colour, near] of [[dark, theme.win[0], 1], [lit, theme.win[1], 0.55], [shop, theme.win[2], 0.55]]) {
      if (!list.length) continue;
      ctx.fillStyle = fog(colour, d * near); ctx.beginPath();
      for (const q of list) quad(q[0], q[1], q[2], q[3]);
      ctx.fill();
    }
    if (!b.cinema && d < 85 && wide > 70) {
      // Cloth valances above the shop windows.
      const awning = fog(night(style.walls[(b.tone + 2) % style.walls.length], 0.42), d);
      ctx.fillStyle = awning; ctx.beginPath();
      for (let c = 0; c < cols; c += 3) {
        const lo = Math.max(u0, (c + 0.12) / cols), hi = Math.min(u1, (c + 1.9) / cols);
        if (hi > lo) quad(lo, hi, 2.6, 3.2);
      }
      ctx.fill();
    }
    if (!b.cinema) return;
    // A fixed-size enamel sign centred above the entrance. Clip its frame and lettering to the visible wall.
    const left = Math.max(u0, 0.5 - halfSign), right = Math.min(u1, 0.5 + halfSign);
    if (left >= right) return;
    ctx.fillStyle = fog(night('#334853'), d); ctx.beginPath();
    for (const centre of [-0.73, 0.73]) {
      const lo = Math.max(left, 0.5 + (centre - 0.68) / L), hi = Math.min(right, 0.5 + (centre + 0.68) / L);
      if (hi > lo) quad(lo, hi, 0.06, 3.28);
    }
    ctx.fill();
    ctx.fillStyle = fog('#493039', d); ctx.beginPath(); quad(left, right, 3.3, 5.2); ctx.fill();
    ctx.fillStyle = fog('#CBAD7A', d); ctx.beginPath();
    quad(left, right, 3.37, 3.46); quad(left, right, 5.04, 5.13); ctx.fill();
    ctx.save(); ctx.beginPath(); quad(left, right, 3.46, 5.04); ctx.clip();
    ctx.fillStyle = fog('#FFF0CF', d); ctx.font = signFont;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (let i = 0; i < signText.length; i++) {
      const u = 0.5 + (i + 0.5 - signText.length / 2) * spacing;
      if (u + spacing / 2 < left || u - spacing / 2 > right) continue;
      const depth = f(u);
      if (depth < NEAR) continue;
      // Local axes of the wall at this letter; the baseline follows the street perspective.
      const k = focal / depth, dx = k * ((rb - ra) - r(u) * (fb - fa) / depth) / L;
      const dy = k * (4.25 - EYE) * (fb - fa) / (depth * L);
      if (dx < 1 || k < 2) continue;
      ctx.save();
      ctx.transform(dx / 28, dy / 28, 0, k / 28, sx(r(u), depth), sy(4.25, depth));
      ctx.fillText(signText[i], 0, 0, 26);
      ctx.restore();
    }
    ctx.restore();
  }

  function building(b, d) {
    // each of the four walls, when the camera is outside it
    if (camY < b.y0) wall(b, b.x0, b.y0, b.x1, b.y0, 0, d);
    if (camX > b.x1) wall(b, b.x1, b.y0, b.x1, b.y1, 1, d);
    if (camY > b.y1) wall(b, b.x1, b.y1, b.x0, b.y1, 2, d);
    if (camX < b.x0) wall(b, b.x0, b.y1, b.x0, b.y0, 3, d);
  }

  // ----- the other cars -----
  const SHAPE = { round: { cab: [-1.05, 0.75], body: 0.98, roof: 1.52 }, box: { cab: [-1.35, 0.8], body: 0.88, roof: 1.46 }, smooth: { cab: [-0.9, 0.95], body: 0.84, roof: 1.36 } };
  const at = (car, a, b, z) => { const c = Math.cos(car.h), s = Math.sin(car.h); return [car.x + a * c - b * s, car.y + a * s + b * c, z]; };
  /** Is the face of a car with this outward direction (in the car's own frame) turned towards the camera? */
  function facing(car, na, nb, a, b) {
    const c = Math.cos(car.h), s = Math.sin(car.h), nx = na * c - nb * s, ny = na * s + nb * c, p = at(car, a, b, 0);
    return (camX - p[0]) * nx + (camY - p[1]) * ny > 0;
  }
  function vehicle(car, d) {
    const L = car.len / 2, Wd = car.wid / 2, shape = SHAPE[style.cars], body = night(car.colour, 0.55);
    const box = (z0, z1, x0, x1, cabin) => {
      for (const [a0, b0, a1, b1, na, nb] of [[x1, Wd, x1, -Wd, 1, 0], [x0, -Wd, x0, Wd, -1, 0], [x1, -Wd, x0, -Wd, 0, -1], [x0, Wd, x1, Wd, 0, 1]]) {
        if (!facing(car, na, nb, (a0 + a1) / 2, (b0 + b1) / 2)) continue;
        const colour = cabin ? mix('#0B121C', body, 0.25) : mix(body, '#000000', na ? 0 : 0.14);
        fillPoly([at(car, a0, b0, z0), at(car, a1, b1, z0), at(car, a1, b1, z1), at(car, a0, b0, z1)], fog(colour, d));
      }
    };
    fillPoly([at(car, L + 0.35, Wd + 0.3, 0.02), at(car, L + 0.35, -Wd - 0.3, 0.02), at(car, -L - 0.35, -Wd - 0.3, 0.02), at(car, -L - 0.35, Wd + 0.3, 0.02)], 'rgba(0,0,0,0.26)'); // its shadow
    box(0.28, shape.body, -L, L, false);
    fillPoly([at(car, L, Wd, shape.body), at(car, L, -Wd, shape.body), at(car, -L, -Wd, shape.body), at(car, -L, Wd, shape.body)], fog(mix(body, '#FFFFFF', 0.1), d)); // the bonnet, seen from above
    box(shape.body, shape.roof, shape.cab[0], shape.cab[1], true);
    for (const sg of [1, -1]) if (facing(car, 0, sg, 0, sg * Wd)) for (const wa of [-L * 0.62, L * 0.62]) fillPoly([at(car, wa - 0.34, sg * Wd, 0), at(car, wa + 0.34, sg * Wd, 0), at(car, wa + 0.34, sg * Wd, 0.66), at(car, wa - 0.34, sg * Wd, 0.66)], fog('#06080C', d));
    const front = facing(car, 1, 0, L, 0), back = facing(car, -1, 0, -L, 0);
    if ((front || back) && d < 150) { // headlamps in front, tail lamps behind (brighter when braking)
      const lamp = front ? '#FFF3C4' : car.braking ? '#FF5A4A' : '#C42424', e = front ? L : -L, bz = style.cars === 'round' ? 0.58 : 0.62;
      for (const sg of [-1, 1]) {
        fillPoly([at(car, e, sg * Wd * 0.8, bz - 0.1), at(car, e, sg * Wd * 0.4, bz - 0.1), at(car, e, sg * Wd * 0.4, bz + 0.12), at(car, e, sg * Wd * 0.8, bz + 0.12)], lamp);
        const q = at(car, e, sg * Wd * 0.6, bz), f = fwd(q[0], q[1]);
        if (f > NEAR && raining) streak(sx(side(q[0], q[1]), f), sy(0, f), focal / f * 0.8, lamp, 0.3);
        if (f > NEAR) { ctx.globalAlpha = 0.28; ctx.fillStyle = lamp; ctx.beginPath(); ctx.arc(sx(side(q[0], q[1]), f), sy(bz, f), Math.max(2, focal * 0.4 / f), 0, 7); ctx.fill(); ctx.globalAlpha = 1; }
      }
    }
  }

  /** Falling rain: short slanted strokes, the same ones every frame so that they only move. */
  function drawRain(t) {
    ctx.strokeStyle = theme.rain; ctx.lineWidth = 1; ctx.beginPath();
    const n = Math.round(drops.length * Math.min(1, quality + 0.3));
    for (let i = 0; i < n; i++) {
      const d = drops[i], y = (d.y * H + t * H * 1.1 * d.s) % H, x = ((d.x * (W + 40) - y * 0.16) % (W + 40) + W + 40) % (W + 40) - 20;
      ctx.moveTo(x, y); ctx.lineTo(x - d.l * 0.16, y + d.l);
    }
    ctx.stroke();
  }

  /** The next checkpoint of a race: a flat ring on the road and a tall pillar of light that can be seen over the roofs. */
  function beaconAt(p, d) {
    const f = fwd(p.x, p.y);
    const ring = (rad) => Array.from({ length: 16 }, (_, i) => [p.x + Math.cos(i / 16 * 6.283) * rad, p.y + Math.sin(i / 16 * 6.283) * rad, 0.03]);
    fillPoly(ring(11), 'rgba(77,141,255,0.24)'); fillPoly(ring(6.5), 'rgba(120,170,255,0.3)');
    if (f < 1.5) return;
    const k = focal / f, x = sx(side(p.x, p.y), f), top = sy(70, f), bottom = sy(0, f);
    ctx.fillStyle = 'rgba(120,170,255,0.5)'; ctx.fillRect(x - 0.9 * k, top, 1.8 * k, bottom - top);
    ctx.fillStyle = 'rgba(214,230,255,0.9)'; ctx.fillRect(x - 0.25 * k, top, 0.5 * k, bottom - top);
  }

  // ----- people, lamps, lights, trees: billboards -----
  const SKIN = ['#F1CBA6', '#E3B38C', '#C98F66', '#9C6B49', '#6E4832'], HAIR = ['#1B1410', '#3A281C', '#6B4A2B', '#B28B4C', '#8C8C8C', '#C9B27C'];
  const TROUSERS = ['#2A3142', '#3A3A40', '#4A3B2C', '#23303A', '#55402F'];
  /** A rounded rectangle (our own: older WebViews have no roundRect). */
  function pill(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); ctx.fill();
  }
  /** A person seen from the front, built like a person: shoes, legs, a coat with shoulders, arms and hands, a neck, a head with hair
   *  (long, short or a hat); they swing arms and legs as they walk and stand still while they wait. */
  function person(p, d) {
    const f = fwd(p.x, p.y);
    if (f < 1.2 || f > 95) return;
    const k = focal / f, x = sx(side(p.x, p.y), f), y = sy(0, f), hgt = 1.72 * p.tall * k;
    if (x < -60 || x > W + 60) return;
    const seed = p.rs || 0, skin = fog(night(SKIN[seed % 5], 0.45), d), hair = fog(night(HAIR[(seed >>> 3) % 6], 0.4), d);
    const trousers = fog(night(TROUSERS[(seed >>> 6) % 5], 0.5), d), shoes = fog('#0B0D12', d), coat = fog(night(p.coat, 0.5), d), dark = fog(night(mix(p.coat, '#000000', 0.3), 0.5), d);
    const dress = (seed >> 9) % 4 === 0, longHair = dress || (seed >> 11) % 5 === 0, bag = (seed >> 14) % 4 === 0;
    const stride = p.state === 'wait' ? 0 : Math.sin(p.phase), u = hgt / 1.72; // u: pixels per metre of this person
    // the shadow on the ground
    ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.beginPath(); ctx.ellipse(x, y, 0.36 * u, 0.07 * u, 0, 0, 7); ctx.fill();
    // legs (a little apart, swinging) and shoes
    const hip = y - 0.9 * u, legW = 0.13 * u;
    for (const sg of [-1, 1]) {
      const lx = x + sg * 0.085 * u + sg * -stride * 0.07 * u, foot = lx + sg * 0.01 * u;
      ctx.fillStyle = dress ? skin : trousers; pill(lx - legW / 2, hip, legW, 0.9 * u - 0.05 * u, legW / 2.2);
      ctx.fillStyle = shoes; pill(foot - 0.095 * u, y - 0.075 * u, 0.19 * u, 0.075 * u, 0.04 * u);
    }
    // arms behind the coat, hanging and swinging opposite to the legs
    const shoulderY = y - 1.42 * u;
    ctx.lineCap = 'round';
    for (const sg of [-1, 1]) {
      const hx = x + sg * (0.27 + 0.03 * stride * sg * -1) * u, hy = y - (0.78 + 0.04 * stride * sg) * u;
      ctx.strokeStyle = coat; ctx.lineWidth = 0.1 * u; ctx.beginPath(); ctx.moveTo(x + sg * 0.2 * u, shoulderY + 0.05 * u); ctx.lineTo(hx, hy - 0.04 * u); ctx.stroke();
      ctx.fillStyle = skin; ctx.beginPath(); ctx.arc(hx, hy, 0.05 * u, 0, 7); ctx.fill();
    }
    // the body: a coat (or a dress that widens to the knees)
    ctx.fillStyle = coat;
    if (dress) { ctx.beginPath(); ctx.moveTo(x - 0.19 * u, shoulderY); ctx.lineTo(x + 0.19 * u, shoulderY); ctx.lineTo(x + 0.27 * u, y - 0.5 * u); ctx.lineTo(x - 0.27 * u, y - 0.5 * u); ctx.closePath(); ctx.fill(); }
    else pill(x - 0.215 * u, shoulderY, 0.43 * u, 0.62 * u, 0.1 * u);
    ctx.fillStyle = dark; ctx.fillRect(x - 0.012 * u, shoulderY + 0.06 * u, 0.024 * u, dress ? 0.5 * u : 0.52 * u); // the seam down the front
    if (bag) { ctx.fillStyle = dark; pill(x + 0.2 * u, y - 0.95 * u, 0.2 * u, 0.2 * u, 0.04 * u); ctx.strokeStyle = dark; ctx.lineWidth = 0.03 * u; ctx.beginPath(); ctx.moveTo(x - 0.15 * u, shoulderY + 0.02 * u); ctx.lineTo(x + 0.3 * u, y - 0.95 * u); ctx.stroke(); }
    // the neck and the head
    const headY = y - 1.6 * u;
    ctx.fillStyle = skin; ctx.fillRect(x - 0.04 * u, shoulderY - 0.1 * u, 0.08 * u, 0.14 * u);
    if (longHair) { ctx.fillStyle = hair; for (const sg of [-1, 1]) pill(x + sg * 0.1 * u - 0.035 * u, headY - 0.06 * u, 0.07 * u, 0.3 * u, 0.035 * u); } // long hair falls at the sides of the face
    ctx.fillStyle = skin; ctx.beginPath(); ctx.ellipse(x, headY, 0.088 * u, 0.108 * u, 0, 0, 7); ctx.fill();
    ctx.fillStyle = hair; ctx.beginPath(); ctx.ellipse(x, headY - 0.045 * u, 0.098 * u, 0.082 * u, 0, Math.PI, 0); ctx.fill(); // the hair over the forehead
    if (p.hat) { ctx.fillStyle = fog('#15161A', d); ctx.fillRect(x - 0.15 * u, headY - 0.085 * u, 0.3 * u, 0.04 * u); pill(x - 0.092 * u, headY - 0.19 * u, 0.184 * u, 0.12 * u, 0.04 * u); }
  }
  /** The long smear of a light on the wet road: two flat strips under it (x, y of its foot, k = pixels per metre). */
  function streak(x, y, k, colour, alpha) {
    const len = Math.min(H - y, k * 5);
    if (len < 2) return;
    ctx.fillStyle = colour; ctx.globalAlpha = alpha * 0.55; ctx.fillRect(x - 0.45 * k, y, 0.9 * k, len);
    ctx.globalAlpha = alpha; ctx.fillRect(x - 0.15 * k, y, 0.3 * k, len * 0.8); ctx.globalAlpha = 1;
  }
  function lamp(l, d) {
    const hx = l.x + (l.axis === 'v' ? l.arm * 1.4 : 0), hy = l.y + (l.axis === 'h' ? l.arm * 1.4 : 0);
    const f0 = fwd(l.x, l.y), f1 = fwd(hx, hy);
    if (f0 < NEAR || f1 < NEAR) return;
    const k = focal / f0, x0 = sx(side(l.x, l.y), f0), y0 = sy(0, f0), y1 = sy(6.4, f0), x1 = sx(side(hx, hy), f1), yh = sy(6.4, f1);
    ctx.strokeStyle = fog('#0B0E14', d); ctx.lineWidth = Math.max(1, 0.16 * k);
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x0, y1); ctx.lineTo(x1, yh); ctx.stroke();
    ctx.fillStyle = style.lamp; ctx.beginPath(); ctx.arc(x1, yh, Math.max(1.5, 0.28 * focal / f1), 0, 7); ctx.fill();
    if (!theme.lamps) return; // by day the lamps are just poles
    ctx.globalAlpha = 0.16; ctx.beginPath(); ctx.arc(x1, yh, Math.max(3, 1.6 * focal / f1), 0, 7); ctx.fill(); ctx.globalAlpha = 1;
    if (raining && f1 > 3) streak(x1, sy(0, f1), focal / f1, style.lamp, 0.3);
    if (d < 85) { // the pool of light on the ground
      const pool = (rad) => Array.from({ length: 12 }, (_, i) => [hx + Math.cos(i / 12 * 6.283) * rad, hy + Math.sin(i / 12 * 6.283) * rad, 0.02]);
      fillPoly(pool(6.5), 'rgba(255,214,150,0.07)'); fillPoly(pool(3.2), 'rgba(255,214,150,0.09)');
    }
  }
  function trafficLight(l, d) {
    const f = fwd(l.x, l.y);
    if (f < 1 || f > 130) return;
    const k = focal / f, x = sx(side(l.x, l.y), f), y0 = sy(0, f), y1 = sy(3.7, f);
    ctx.strokeStyle = fog('#0B0E14', d); ctx.lineWidth = Math.max(1, 0.12 * k); ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke();
    ctx.fillStyle = fog('#0B0E14', d); ctx.fillRect(x - 0.17 * k, y1 - 0.9 * k, 0.34 * k, 0.95 * k);
    ctx.fillStyle = '#3A1212'; ctx.beginPath(); ctx.arc(x, y1 - 0.72 * k, 0.1 * k, 0, 7); ctx.fill();
    ctx.fillStyle = '#3A2E12'; ctx.beginPath(); ctx.arc(x, y1 - 0.45 * k, 0.1 * k, 0, 7); ctx.fill();
    ctx.fillStyle = '#4CFF92'; ctx.beginPath(); ctx.arc(x, y1 - 0.18 * k, 0.11 * k, 0, 7); ctx.fill(); // always green
    if (raining && theme.lamps) streak(x, y0, k, '#4CFF92', 0.28);
    ctx.globalAlpha = 0.25; ctx.beginPath(); ctx.arc(x, y1 - 0.18 * k, 0.45 * k, 0, 7); ctx.fill(); ctx.globalAlpha = 1;
  }
  function tree(t, d) {
    const f = fwd(t.x, t.y);
    if (f < 1 || f > 120) return;
    const k = focal / f, x = sx(side(t.x, t.y), f), y = sy(0, f);
    ctx.fillStyle = 'rgba(0,0,0,0.2)'; ctx.beginPath(); ctx.ellipse(x, y, 1.6 * k * t.s, 0.3 * k * t.s, 0, 0, 7); ctx.fill();
    ctx.fillStyle = fog('#0B0D10', d); ctx.fillRect(x - 0.14 * k * t.s, y - 2.4 * k * t.s, 0.28 * k * t.s, 2.4 * k * t.s);
    ctx.fillStyle = fog(theme.tree[0], d); ctx.beginPath(); ctx.arc(x, y - 4 * k * t.s, 2.3 * k * t.s, 0, 7); ctx.fill();
    ctx.fillStyle = fog(theme.tree[1], d); ctx.beginPath(); ctx.arc(x + 0.9 * k * t.s, y - 3.3 * k * t.s, 1.7 * k * t.s, 0, 7); ctx.fill();
    ctx.fillStyle = fog(mix(theme.tree[1], '#FFFFFF', 0.14 * (1 - theme.dim)), d); ctx.beginPath(); ctx.arc(x - 0.7 * k * t.s, y - 4.5 * k * t.s, 1.1 * k * t.s, 0, 7); ctx.fill(); // the lit side
  }

  /** Draws one frame. `f` = { car, traffic, lights, time, shake, beacon }. */
  function draw(f) {
    const { car, traffic, lights, time, shake = 0, beacon = null } = f;
    camH = car.h; cosH = Math.cos(car.h); sinH = Math.sin(car.h);
    const seat = (style.lht ? 1 : -1) * (car.spec?.wid ?? 1.6) / 4; // centre of the driver's half of the cabin
    camX = car.x + cosH * 0.3 + sinH * seat; camY = car.y + sinH * 0.3 - cosH * seat;
    jitterX = shake ? (Math.random() - 0.5) * shake : 0;
    visWanted = (lights ? theme.vis[1] : theme.vis[0]) * (raining ? 0.75 : 1); vis += (visWanted - vis) * 0.08;
    drawSky(time);
    drawGround(time);
    if (lights) drawBeams(car);
    const items = [];
    for (const b of world.buildings) {
      const nx = Math.max(b.x0, Math.min(camX, b.x1)), ny = Math.max(b.y0, Math.min(camY, b.y1)), d = Math.hypot(nx - camX, ny - camY);
      if (d > 290) continue;
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, reach = Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 2;
      if (fwd(cx, cy) < -reach) continue;
      items.push({ k: 0, o: b, d });
    }
    for (const l of world.lamps) { const d = dist(l.x, l.y); if (d < 115 && fwd(l.x, l.y) > 0) items.push({ k: 1, o: l, d }); }
    for (const l of world.lights) { const d = dist(l.x, l.y); if (d < 120 && fwd(l.x, l.y) > 0) items.push({ k: 2, o: l, d }); }
    for (const t of world.trees) { const d = dist(t.x, t.y); if (d < 120 && fwd(t.x, t.y) > 0) items.push({ k: 3, o: t, d }); }
    for (const c of traffic.cars) { const d = dist(c.x, c.y); if (d < 200 && fwd(c.x, c.y) > -6) items.push({ k: 4, o: c, d }); }
    for (const p of traffic.peds) { const d = dist(p.x, p.y); if (d < 70 && fwd(p.x, p.y) > 0) items.push({ k: 5, o: p, d }); }
    for (const s of spans) {
      const d = dist(s.x, s.y);
      if (d < 320 && fwd(s.x, s.y) > -s.length) items.push({ k: 7, o: s, d });
    }
    if (beacon) items.push({ k: 6, o: beacon, d: dist(beacon.x, beacon.y) });
    items.sort((a, b) => b.d - a.d);
    for (const it of items) {
      if (it.k === 0) building(it.o, it.d); else if (it.k === 1) lamp(it.o, it.d); else if (it.k === 2) trafficLight(it.o, it.d);
      else if (it.k === 3) tree(it.o, it.d); else if (it.k === 4) vehicle(it.o, it.d); else if (it.k === 6) beaconAt(it.o, it.d); else if (it.k === 7) bridgeRail(it.o, it.d); else person(it.o, it.d);
    }
    if (raining) drawRain(time);
  }

  resize();
  return { draw, resize, setQuality(q) { quality = q; resize(); }, /** Horizontal vanishing point in the windscreen, independent of the seat offset. */ setView(x) { vx = x; }, /** The time of day ('night' | 'dusk' | 'day') and whether it rains. */ setEnv({ time = 'night', rain = false } = {}) { theme = TIMES[time] || TIMES.night; raining = !!rain; } };
}
