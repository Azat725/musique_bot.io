const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const flush = () => new Promise(resolve => setImmediate(resolve));
const tracks = ['a', 'b', 'c'].map(id => ({ id, duration: 90 }));

async function start(patch = {}, fixedVolume = false) {
  const settings = { playerMode: 'record', speed: 'normal', reverb: 'off', ...patch };
  const window = new EventTarget(), navigator = { onLine: true }, history = [];
  class Audio extends EventTarget {
    paused = true; volume = 1; currentTime = 0; duration = 90; readyState = 4;
    constructor() {
      super();
      if (fixedVolume) Object.defineProperty(this, 'volume', { get: () => 1, set() {} });
    }
    set src(value) { this.url = value; this.currentTime = 0; this.error = null; this.paused = true; }
    get src() { return this.url; }
    removeAttribute() { this.src = ''; }
    load() {}
    play() { this.paused = false; this.dispatchEvent(new Event('playing')); return Promise.resolve(); }
    pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  }
  const prepared = [];
  const api = { why: async () => ({ reason: 'notfound' }), streamUrl: id => id, addHistory: async tr => history.push(tr.id), prefetch: async tr => prepared.push(tr.id) };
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
  return { player, network, history, prepared, api, context };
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

test('preloading is silent and a queued transition uses both songs until pause', async () => {
  const { player, history } = await start({ crossfade: 4 });
  const old = player.audio, incoming = player.spare;
  old.currentTime = 80;
  old.dispatchEvent(new Event('timeupdate'));
  await flush();
  assert.equal(incoming.src, 'b');
  assert.equal(incoming.paused, true);
  assert.deepEqual(history, ['a']);
  old.currentTime = 86;
  old.dispatchEvent(new Event('timeupdate'));
  await flush();
  assert.equal(player.audio, incoming);
  assert.equal(incoming.volume, 0);
  assert.equal(old.paused, false);
  old.dispatchEvent(new Event('ended'));
  assert.deepEqual(history, ['a', 'b']);
  player.toggle();
  assert.ok(old.paused && incoming.paused);
  assert.equal(incoming.volume, 1);
});

test('manual skips, seeking and rapid changes leave only the selected song audible', async () => {
  const { player, history } = await start({ crossfade: 4 });
  player.next();
  await flush();
  assert.equal(player.spare.paused, false);
  player.seek(3);
  assert.equal(player.spare.paused, true);
  assert.equal(player.audio.volume, 1);
  player.next();
  player.next();
  await flush();
  assert.equal(player.audio.src, 'a');
  assert.deepEqual(history, ['a', 'b', 'a']);
  assert.equal(player.spare.paused, true);
  assert.equal(player.audio.volume, 1);
});

test('pause and seek still apply while the next song URL is pending', async () => {
  const { player, history } = await start({ crossfade: 4 });
  let resolve;
  player._audioUrl = () => new Promise(done => { resolve = done; });
  player.next();
  player.seek(22);
  player.toggle();
  resolve('b');
  await flush();
  assert.equal(player.audio.src, 'b');
  assert.equal(player.time, 22);
  assert.ok(player.audio.paused && player.spare.paused);
  assert.deepEqual(history, ['a']);
});

test('radio, cylinders, repeat-one, sleep and zero seconds keep ordinary endings', async () => {
  for (const patch of [{ playerMode: 'radio-car' }, { playerMode: 'phonograph' }, { crossfade: 0 }, { repeat: 'one' }, { stopAfter: true }]) {
    const { player } = await start({ crossfade: 4, ...patch });
    if (patch.repeat) player.repeat = patch.repeat;
    if (patch.stopAfter) player.stopAfter = true;
    for (const time of [81, 88]) {
      player.audio.currentTime = time;
      player.audio.dispatchEvent(new Event('timeupdate'));
      await flush();
    }
    assert.equal(player.current.id, 'a');
    assert.equal(player.spare.src, undefined);
  }
});

test('a browser with fixed media volume never plays two songs at full volume', async () => {
  const { player } = await start({ crossfade: 4 }, true);
  const first = player.audio;
  assert.equal(player.canCrossfade, false);
  player.next();
  await flush();
  assert.equal(player.audio, first);
  assert.equal(player.audio.src, 'b');
  assert.equal(player.spare.paused, true);
});

test('a shuffled or edited queue cannot promote the wrong preloaded song', async () => {
  const { player } = await start({ crossfade: 4 });
  player.audio.currentTime = 83;
  player.audio.dispatchEvent(new Event('timeupdate'));
  await flush();
  assert.equal(player.spare.src, 'b');
  player.move(2, 1);
  player.audio.currentTime = 87;
  player.audio.dispatchEvent(new Event('timeupdate'));
  await flush();
  assert.equal(player.spare.src, 'c');
  player.spare.readyState = 1;
  player.audio.dispatchEvent(new Event('timeupdate'));
  assert.equal(player.current.id, 'a');
  player.spare.readyState = 4;
  player.audio.dispatchEvent(new Event('timeupdate'));
  await flush();
  assert.equal(player.audio.src, 'c');
  player.toggle();
});

test('missing audio stays selected and play retries at the same position', async () => {
  const { player } = await start();
  player.audio.currentTime = 21;
  player.audio.error = { code: 2 };
  player.audio.pause();
  player.audio.dispatchEvent(new Event('error'));
  await flush();
  assert.equal(player.current.id, 'a');
  assert.equal(player.playing, false);
  assert.equal(player._errTimer, 0);
  player.toggle();
  await flush();
  player.audio.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(player.time, 21);
  assert.equal(player.playing, true);
});

test('only the next song is prepared once after four seconds', async () => {
  const { player, prepared } = await start();
  for (const time of [1, 3, 4, 5]) {
    player.audio.currentTime = time;
    player.audio.dispatchEvent(new Event('timeupdate'));
    assert.deepEqual(prepared, time < 4 ? [] : ['b']);
  }
});

test('busy retries spread out after Retry-After and stop on pause', async () => {
  const { player, api, context } = await start();
  api.why = async () => ({ reason: 'busy' });
  let retry, delay;
  context.Math = { random: () => 0.75 };
  context.setTimeout = (fn, ms) => { retry = fn; delay = ms; };
  player.audio.error = { code: 2 };
  player.audio.dispatchEvent(new Event('error'));
  await flush();
  assert.equal(delay, 5750);
  player.toggle();
  retry();
  assert.equal(player.current.id, 'a');
  assert.equal(player.audio.paused, true);
});

test('older song entries retain the exact ID when the original stream fails', async () => {
  const { player, api, context } = await start();
  context.document = { hidden: false };
  api.why = async () => ({ reason: 'youtube' });
  let opened;
  player.openRelease = track => { opened = track.id; return {destroy(){}}; };
  const song = {id:'CHIWNDAwTqQ', artist_id:'UCtest', duration:332};
  player.playQueue([song, tracks[1]]);
  await flush();
  player.audio.currentTime = 16;
  player.audio.error = {code:2};
  player.audio.dispatchEvent(new Event('error'));
  await flush();
  assert.equal(opened, song.id);
  assert.equal(player.current.id, song.id);
  assert.equal(player.time,16);
  assert.equal(player.audio.paused,true);
});
