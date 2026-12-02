const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

// radio.js with its neighbours replaced by stand-ins: what the station asks of the server, and what it plays
async function radio({ liked = [], recommended = [{ id: 'server-pick' }] } = {}) {
  const calls = { recommend: 0, radio: 0, queued: null, toast: [] };
  const settings = { playerMode: 'radio-car', radioCar: 'fiat500', radioStation: '' };
  const player = { queueSession: 0, playing: false, addEventListener() {}, playQueue(tracks) { this.queue = calls.queued = tracks; this.index = 0; this.queueSession += 1; } };
  const context = vm.createContext({ EventTarget, CustomEvent, Math, Promise });
  const mock = (obj) => new vm.SyntheticModule(Object.keys(obj), function () { Object.entries(obj).forEach(([k, v]) => this.setExport(k, v)); }, { context });
  const car = { id: 'fiat500', kind: 'car', year: 1965, country: 'it', band: 'am' };
  const deps = {
    './api.js': mock({ api: { recommend: async () => { calls.recommend += 1; return { tracks: recommended }; }, radio: async () => { calls.radio += 1; return { tracks: [{ id: 'station' }] }; } } }),
    './player.js': mock({ player }),
    './store.js': mock({ settings, updateSettings: (patch) => Object.assign(settings, patch), likedList: async () => liked, onSettings: () => {}, radioMode: () => true }),
    './i18n.js': mock({ t: (k) => k }),
    './devices/receivers.js': mock({ RECEIVERS: [car], receiverById: (id) => (id === 'fiat500' ? car : null) }),
    './ui.js': mock({ esc: (s) => s, h: () => ({}), haptic() {}, sheet: async () => null, toast: (m) => calls.toast.push(m) }),
  };
  const mod = new vm.SourceTextModule(fs.readFileSync('docs/js/radio.js', 'utf8'), { context });
  await mod.link((s) => deps[s]); await mod.evaluate();
  return { radio: mod.namespace, calls, settings };
}
const tracks = (n) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: `Song ${i}` }));

test('wave combines recommendations and favourites into fifteen unique tracks', async () => {
  const many = await radio({ liked: tracks(25) });
  assert.equal(await many.radio.tune('mine'), true);
  assert.equal(many.calls.queued.length, 15);
  assert.equal(new Set(many.calls.queued.map(track => track.id)).size, 15);
  assert.equal(many.calls.queued[0].id, 'server-pick');
  assert.equal(many.calls.recommend, 1);
  const country = await radio({ liked: tracks(12) });
  await country.radio.tune('it'); // another station does not touch the favourites
  assert.equal(country.calls.radio, 1);
  assert.equal(country.calls.queued[0].id, 'station');
});

test('a first-time listener can start Side B with an empty library', async () => {
  const guest = await radio({ recommended: [] });
  assert.equal(await guest.radio.startWave(), true);
  assert.equal(guest.calls.queued[0].id, 'station');
});

test('night mode: on, off, or by the clock from 22:00 to 07:00', async () => {
  const { radio: r, settings } = await radio();
  const at = (h) => new Date(2026, 0, 5, h, 30);
  settings.radioNight = 'off';
  assert.equal(r.nightOn(at(23)), false);
  settings.radioNight = 'on';
  assert.equal(r.nightOn(at(12)), true);
  settings.radioNight = 'auto';
  for (const [hour, night] of [[6, true], [7, false], [12, false], [21, false], [22, true], [23, true], [0, true]]) assert.equal(r.nightOn(at(hour)), night, `${hour}:30`);
});

test('the dial cycles between the personal Side B preset and the home country', async () => {
  const { radio: r } = await radio();
  assert.equal(r.stationName('mine'), 'radio_personal_station');
  await r.tune('it');
  await r.tuneBy(-1);
  assert.equal(r.onAir(), 'mine');
  await r.tuneBy(1);
  assert.equal(r.onAir(), 'it');
});

test('switching away during personal station tuning does not report a failure', async () => {
  const { radio: r, calls } = await radio();
  const personal = r.tune('mine');
  await r.tune('it');
  assert.equal(await personal, false);
  assert.deepEqual(calls.toast, []);
  assert.equal(r.onAir(), 'it');
});
