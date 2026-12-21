const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const flush = () => new Promise(resolve => setImmediate(resolve));
const tracks = ['a', 'b', 'c'].map(id => ({ id, duration: 90 }));

async function start(patch = {}) {
  const settings = { playerMode: 'record', speed: 'normal', reverb: 'off', ...patch };
  const window = new EventTarget(), navigator = { onLine: true }, history = [];
  class Audio extends EventTarget {
    paused = true; volume = 1; currentTime = 0; duration = 90; readyState = 4;
    set src(value) { this.url = value; this.currentTime = 0; this.error = null; this.paused = true; }
    get src() { return this.url; }
    removeAttribute() { this.src = ''; }
    load() {}
    play() { this.paused = false; this.dispatchEvent(new Event('playing')); return Promise.resolve(); }
    pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  }
  const api = { streamUrl: id => id, addHistory: async tr => history.push(tr.id), prefetch: async () => {} };
  const context = vm.createContext({ Audio, EventTarget, Event, CustomEvent, navigator, window, setTimeout, clearTimeout, setInterval, clearInterval, URL });
  const deps = {
    './api.js': { api },
    './store.js': { heard: new Set(), settings, onSettings: () => {}, phonoMode: () => settings.playerMode === 'phonograph', radioMode: () => settings.playerMode.startsWith('radio-') },
    './offline.js': { audioUrl: () => null, isSaved: () => false },
    './radio.js': { receiver: () => ({ band: 'fm' }) },
  };
  const mod = new vm.SourceTextModule(fs.readFileSync('docs/js/player.js', 'utf8'), { context });
  await mod.link(s => new vm.SyntheticModule(Object.keys(deps[s]), function () {
    Object.entries(deps[s]).forEach(([k, v]) => this.setExport(k, v));
  }, { context }));
  await mod.evaluate();
  const { player } = mod.namespace;
  player.playQueue(tracks);
  await flush();
  const network = online => { navigator.onLine = online; window.dispatchEvent(new Event(online ? 'online' : 'offline')); };
  return { player, network, history };
}

test('a network error resumes the same song at its position without another history entry', async () => {
  const { player, network, history } = await start({ speed: 'slow' });
  player.audio.currentTime = 32;
  network(false);
  player.audio.error = { code: 2 };
  player.audio.pause();
  player.audio.dispatchEvent(new Event('error'));
  assert.equal(player.loading, true);
  network(true);
  await flush();
  player.audio.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(player.audio.currentTime, 32);
  assert.equal(player.playing, true);
  assert.deepEqual(history, ['a']);
});

test('pausing or choosing another song cancels a pending network restart', async () => {
  const { player, network, history } = await start();
  network(false);
  player.next();
  player.toggle();
  network(true);
  await flush();
  assert.equal(player.playing, false);
  assert.deepEqual(history, ['a']);
  player.toggle();
  await flush();
  player.next();
  await flush();
  player.audio.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(player.audio.src, 'c');
  assert.deepEqual(history, ['a', 'c']);
});
