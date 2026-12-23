import { api } from './api.js';
import { heard, onSettings, phonoMode, radioMode, settings } from './store.js';
import { audioUrl as savedUrl, isSaved as stored } from './offline.js';
import { receiver } from './radio.js';

export const RATES = { slow: 0.85, normal: 1, fast: 45 / (100 / 3) }; // fast = 1.35: a 45 rpm record played at 45 instead of 33⅓
const PLAIN = 'normal-off';
// A legacy local copy indexed by video ID alone has no verified provenance.
const videoID = id => /^[A-Za-z0-9_-]{11}$/.test(id);
const isSaved = id => !videoID(id) && stored(id);
const official = track => track.official_player && track.release_id && videoID(track.id);

/** The sound chosen in the Sound sheet as the server names it: "<speed>-<reverb>", e.g. "slow-hall". */
const chosenFx = () => `${RATES[settings.speed] ? settings.speed : 'normal'}-${['room', 'hall'].includes(settings.reverb) ? settings.reverb : 'off'}`;

/** Audio engine: queue, shuffle/repeat, Media Session. UI listens to events on `player`. */
class Player extends EventTarget {
  constructor() {
    super();
    this.audio = new Audio();
    this.spare = new Audio();
    // Some WebViews ignore volume changes. Never start two full-volume songs there.
    try {
      this.spare.volume = 0;
      this.canCrossfade = this.spare.volume === 0;
      this.spare.volume = 1;
    } catch { this.canCrossfade = false; }
    this.queue = [];
    this.queueSession = 0;
    this.original = null; // queue order before shuffle
    this.index = -1;
    this.shuffle = false;
    this.repeat = 'off'; // off | all | one
    this.loading = false;
    this._retries = 0;
    this._logged = null;
    this._seq = 0;
    this._blobs = new Map(); // "track id|fx" -> Promise<object URL>
    // slowed, sped up and reverb are rendered by the server (a phone's own resampler crackles): the file already
    // runs at that pace, the element always plays at 1. `fx` is what the loaded file was rendered with
    this.fx = PLAIN;
    this._plainFor = null; // a track whose rendering failed plays plain
    this._errTimer = 0;
    this._lastState = '';
    this.stopAfter = false; // sleep timer "end of track": stop instead of moving on

    this._listen(this.audio);
    this._listen(this.spare);
    // WebKit (iOS 16.4+): declare this page a music player, so the audio is not treated as ambient and
    // is not cut by the mute switch or the lock screen. Unsupported browsers simply skip it.
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    this._mediaSession();
    window.addEventListener?.('offline', () => { this._offlinePlaying = this.playing; });
    window.addEventListener?.('online', () => {
      this._offlinePlaying = false;
      if (this.current && this.playing && this.loading && !this._standby && (this._resume || !isSaved(this.current.id))) this._reload();
    });
    onSettings(() => {
      if (!this._fadeSeconds()) this.finishCrossfade();
      if (this.current && (!this._resume || navigator.onLine) && this._fxFor(this.current) !== this.fx) this._reload();
    });
  }

  _listen(a) {
    a.preload = 'auto';
    if (!api.usesBlob) a.crossOrigin = 'anonymous';
    const on = (type, fn) => a.addEventListener(type, () => { if (this.audio === a && !this.release) fn(); });
    on('playing', () => {
      if (a.paused) return;
      this._startFade();
      this.loading = false;
      this._retries = 0;
      this._state();
      this._logPlay();
    });
    on('pause', () => {
      if (a.paused) this.finishCrossfade();
      if (!a.error && a.paused) this._offlinePlaying = false;
      this._state();
    });
    on('waiting', () => { this.loading = true; this._state(); });
    on('canplay', () => { this.loading = false; this._state(); });
    on('timeupdate', () => {
      if (this._backup && a.currentTime > 0) this._backup.position = a.currentTime;
      this._emit('time');
      this._prepareAhead();
      this._checkFade();
    });
    on('seeking', () => this.finishCrossfade());
    on('durationchange', () => this._emit('time'));
    on('ended', () => {
      if (this.stopAfter) { this.stopAfter = false; this._emit('stopped'); this._state(); return; }
      if (this.repeat === 'one') { a.currentTime = 0; a.play(); return; }
      this.next(true);
    });
    on('error', () => {
      this.finishCrossfade();
      if (!this.current) return;
      if (this._backup) { this._backup.failed(); return; }
      if (this._standby) { this.loading = false; this._state(); return; } // a restored queue that cannot load yet: wait for play, never move on by itself
      if (!navigator.onLine) { this._waitOnline(); return; }
      if (this.fx !== PLAIN && this._plainFor !== this.current.id) { // no rendering for it: play it as it is
        this._plainFor = this.current.id;
        this._reload();
        return;
      }
      // Retain the requested recording and position even when all sources fail.
      this._resume ??= { time: this.time * this.rate, play: true };
      const track = this.current, seq = this._seq;
      api.why(track.id).then((r) => r.reason || '', () => 'server').then((reason) => {
        if (seq !== this._seq || track !== this.current || !this._resume?.play) return; // the listener has moved on meanwhile
        if (!navigator.onLine) { this._waitOnline(); return; }
        // Older likes may have lost the album marker. Keep the exact video ID.
        if (['notfound', 'youtube'].includes(reason) && !radioMode() && !phonoMode() &&
            /^[A-Za-z0-9_-]{11}$/.test(track.id) && track.artist_id && track.duration && !isSaved(track.id)) {
          const time = this._resume.time;
          this._resume = null;
          this._startRelease(time);
          this._state();
          return;
        }
        const delays = reason === 'busy' ? [5000, 10000, 15000] : [2000, 6000];
        const temporary = ['', 'server', 'busy', 'youtube'].includes(reason);
        if (temporary && this._resume?.play && this._retries < delays.length) {
          this.loading = true;
          this._state();
          clearTimeout(this._errTimer);
          // Spread a full queue’s retries without shortening the server’s five-second minimum.
          const jitter = reason === 'busy' ? Math.random() * 1000 : 0;
          this._errTimer = setTimeout(() => {
            if (seq === this._seq && this._resume?.play && navigator.onLine) this._reload();
          }, delays[this._retries++] + jitter);
          return;
        }
        this.loading = false;
        this._retries = 0;
        if (this._resume) this._resume.play = false;
        this._emit('error', { track, reason });
        this._state();
      });
    });
  }

  _logPlay() {
    const tr = this.current;
    if (tr && this._logged !== tr.id) {
      this._logged = tr.id;
      heard.add(tr.id);
      api.addHistory(tr).catch(() => {});
    }
  }

  get current() { return this.queue[this.index] || null; }
  get playing() { return this.release?.playing ?? this._resume?.play ?? !this.audio.paused; }
  get time() { return this.release ? this.release.time : this._resume ? this._resume.time / this.rate : this.audio.currentTime || 0; }
  get duration() {
    if (this.release) return this.release.duration || this.current.duration || 0;
    const d = this.audio.duration;
    return Number.isFinite(d) && d > 0 ? d : (this.current?.duration || 0) / this.rate;
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  /** 'state' only when something visible changed: buffering on a weak network fires these in bursts. */
  _state() {
    // the lock screen and Control Center read this to show the right play/pause button
    try { if (navigator.mediaSession) navigator.mediaSession.playbackState = this.current ? (this.playing ? 'playing' : 'paused') : 'none'; } catch {}
    const key = `${this.playing}|${this.loading}|${this.index}|${this.current?.id}`;
    if (key === this._lastState) return;
    this._lastState = key;
    this._emit('state');
  }

  playQueue(tracks, start = 0, { shuffle = false } = {}) {
    // a player may refuse a track (the phonograph plays only its cylinders): app.js sets the guard
    if (this.guard && !this.guard(tracks, start)) return;
    this.queueSession++;
    this.queue = tracks.slice();
    this.original = null;
    this.index = start;
    if (shuffle) {
      this.index = Math.floor(Math.random() * this.queue.length);
      this.shuffle = true;
    }
    if (this.shuffle) this._shuffleRest();
    this._load(0);
    this._emit('queue');
  }

  playNext(track) {
    if (!this.current) return this.playQueue([track], 0);
    this.queue.splice(this.index + 1, 0, track);
    this.original?.push(track);
    this._emit('queue');
  }

  /** Play a track already in the queue right now. */
  jumpTo(i) {
    if (i < 0 || i >= this.queue.length || i === this.index) return;
    const dir = i > this.index ? 1 : -1;
    this.index = i;
    this._load(dir);
    this._emit('queue');
  }

  /** Take an upcoming track out of the queue (and out of the order shuffle would restore). */
  removeAt(i) {
    if (i <= this.index || i >= this.queue.length) return;
    const [tr] = this.queue.splice(i, 1);
    if (this.original) {
      const j = this.original.indexOf(tr);
      if (j >= 0) this.original.splice(j, 1);
    }
    this._emit('queue');
  }

  /** Reorder upcoming tracks: both positions are queue indexes after the current track. */
  move(from, to) {
    const n = this.queue.length;
    if (from === to || from <= this.index || to <= this.index || from >= n || to >= n) return;
    const [tr] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, tr);
    this._emit('queue');
  }

  clearUpcoming() {
    const kept = this.queue.slice(0, this.index + 1);
    if (kept.length === this.queue.length) return;
    this.queue = kept;
    if (this.original) this.original = this.original.filter((t) => kept.includes(t));
    this._emit('queue');
  }

  /** Undo removes only: never replace a queue opened by the user in the meantime. */
  insertUpcoming(tracks, offset = 1, session = this.queueSession) {
    if (session !== this.queueSession || !this.current) return false;
    this.queue.splice(Math.min(this.queue.length, this.index + Math.max(1, offset)), 0, ...tracks);
    this.original?.push(...tracks);
    this._emit('queue');
    return true;
  }

  /** How fast the loaded file runs against the original (0.85 slowed, 1.35 at 45): the record spins at it,
   *  and timed lyrics turn the file's time back into the song's with it. */
  get rate() { return RATES[this.fx.split('-')[0]] || 1; }

  _fxFor(track) {
    // without a network a saved track plays as it was saved: the server cannot render effects now
    if (official(track) || track.id === this._plainFor || (!navigator.onLine && isSaved(track.id))) return PLAIN;
    if (phonoMode()) return 'phono'; // Edison's phonograph: narrow, crackling, unsteady, rendered by the server
    // a radio: no speed or reverb; the sets of the 30s-60s sound like medium wave (rendered once per song by the server)
    if (radioMode()) return settings.radioEra && receiver().band === 'am' ? 'am' : PLAIN;
    return chosenFx();
  }

  // Wait out rapid skips. Queue edits can change the next track during playback.
  _prepareAhead() {
    if (this._backup || !navigator.onLine || this.audio.paused || this.loading || this._resume ||
        this.repeat === 'one' || this.stopAfter || this.time < 4) return;
    const track = this.queue[this.index + 1] || (this.repeat === 'all' && this.queue[0]);
    if (!track || official(track) || track.id === this.current?.id) return;
    const fx = this._fxFor(track);
    const key = track.id + '|' + fx;
    if (this._prepared === key || (fx === PLAIN && isSaved(track.id))) return;
    this._prepared = key;
    if (api.usesBlob) this._audioUrl(track.id, fx).catch(() => {});
    else api.prefetch(track, fx, 1).catch(() => {});
  }

  _fadeSeconds() {
    return this.canCrossfade && !radioMode() && !phonoMode() ? settings.crossfade || 0 : 0;
  }

  /** Fetch only the immediate successor into the spare element, close to the end of the song. */
  _checkFade() {
    const seconds = this._fadeSeconds(), a = this.audio;
    if (this._backup || !seconds || this._fade || this._resume || a.paused || a.seeking || this.loading || this.stopAfter || this.repeat === 'one') return;
    const left = a.duration - a.currentTime;
    if (!Number.isFinite(left) || left <= 0 || left > seconds + 12 || a.volume !== (this.baseVolume ?? 1)) return;
    const track = this.queue[this.index + 1] || (this.repeat === 'all' && this.queue[0]);
    if (!track || official(track) || track.id === this.current?.id || (!navigator.onLine && !isSaved(track.id))) return;
    const fx = this._fxFor(track);
    if (this._warm?.track !== track || this._warm.fx !== fx) {
      const warm = this._warm = { track, fx };
      this._audioUrl(track.id, fx).then(url => {
        if (this._warm !== warm) return;
        this.spare.src = url;
        warm.loaded = true;
      }).catch(() => {}); // ordinary playback retries when the current song ends
      return;
    }
    if (this._warm.loaded && this.spare.readyState >= 3 && !this.spare.error &&
        left <= Math.min(seconds, a.duration / 2, this.spare.duration / 2)) this.next(true);
  }

  _startFade() {
    const fade = this._fade;
    if (!fade || fade.timer) return;
    const a = this.audio, old = this.spare;
    const seconds = Math.min(fade.seconds, old.duration - old.currentTime, a.duration / 2);
    if (!(seconds > 0)) { this.finishCrossfade(); return; }
    clearTimeout(fade.timeout);
    // Equal-power curves avoid a dip halfway through. Follow the song clock even in a background tab.
    fade.timer = setInterval(() => {
      if (a.paused || old.paused || a.currentTime >= seconds || a.volume !== fade.volume) { this.finishCrossfade(); return; }
      const angle = a.currentTime / seconds * Math.PI / 2;
      old.volume = Math.cos(angle) * fade.base;
      a.volume = Math.sin(angle) * fade.base;
      fade.volume = a.volume;
    }, 40);
  }

  finishCrossfade() {
    const fade = this._fade;
    if (!fade) return;
    this._fade = null;
    clearTimeout(fade.timeout);
    clearInterval(fade.timer);
    this.spare.pause();
    this.spare.volume = 1;
    if (this.audio.volume === fade.volume) this.audio.volume = this.baseVolume ?? 1;
  }

  /** Index of the nearest saved track from the current one in `step` direction (wrapping round), or -1. */
  _nearestSaved(step) {
    const n = this.queue.length;
    for (let k = 1; k <= n; k++) {
      const i = (((this.index + step * k) % n) + n) % n;
      if (isSaved(this.queue[i].id)) return i;
    }
    return -1;
  }

  _waitOnline(time = this.time * this.rate) {
    clearTimeout(this._errTimer);
    this._resume = { time, play: this._resume?.play ?? !!(this.playing || this.loading || this._offlinePlaying) };
    this.loading = this._resume.play;
    this._state();
  }

  /** Keep position in song seconds across a network interruption or a change of rendering. */
  _reload() {
    if (this.release) return;
    const tr = this.current;
    if (!tr) return;
    this.finishCrossfade();
    this._warm = null;
    clearTimeout(this._errTimer);
    this._resume ??= { time: this.time * this.rate, play: this.playing || this.loading };
    const fx = this._fxFor(tr);
    const seq = ++this._seq;
    this.fx = fx;
    this.loading = true;
    this._state();
    const source = this._backup ? Promise.resolve(api.reviewedUrl(tr)) : this._audioUrl(tr.id, fx);
    source.then((url) => {
      if (seq !== this._seq) return;
      const a = this.audio;
      a.addEventListener('loadedmetadata', () => {
        if (seq !== this._seq) return;
        const { time, play } = this._resume;
        this._resume = null;
        a.currentTime = Math.max(0, time / this.rate);
        if (play) a.play().catch(() => {
          if (seq !== this._seq) return;
          if (this._backup) this._backup.failed();
          else { this.loading = false; this._state(); }
        });
      }, { once: true });
      a.src = url;
    }).catch(() => { if (seq === this._seq) this.audio.dispatchEvent(new Event('error')); });
    this._emit('fx');
  }

  // The server binds a reviewed full recording to this exact video and release.
  tryReviewed(onFailure) {
    if (!this.current?.reviewed_backup || !this.release || this.release.controls ||
        document.hidden || !navigator.onLine || api.usesBlob) return false;
    const state = this.release;
    this.release = null;
    this._standby = false;
    this._resume = { time: state.time, play: true };
    const backup = this._backup = { position: state.time, failed: () => {
      if (this._backup !== backup) return;
      state.time = this.time || backup.position;
      this._backup = this._resume = null;
      this.release = state;
      this.loading = false;
      this._seq++;
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
      this._state();
      onFailure();
    }};
    this._reload();
    const seq = this._seq;
    setTimeout(() => {
      if (this._seq === seq && this._resume?.play) backup.failed();
    }, 20000);
    return true;
  }

  // Keep the queue and last known position when the visible player is closed.
  closeRelease() {
    const r = this.release;
    if (!r?.controls) return;
    r.controls.destroy();
    r.controls = null;
    r.playing = this.loading = false;
    this._state();
  }

  _startRelease(time = 0, play = true, preferAudio = true) {
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.fx = PLAIN;
    const r = this.release = { time, playing: false };
    this.loading = play && !document.hidden;
    if (this.loading && preferAudio && this.tryReviewed(() => {
      this._startRelease(r.time, true, false);
      this._state();
    })) return;
    if (this.loading) r.controls = this.openRelease(this.current, r);
    this._emit('time');
  }

  releaseState(r, state) {
    if (this.release !== r || !r.controls) return;
    this.loading = state === 3;
    r.playing = state === 1 || (state === 3 && r.playing);
    if (r.playing) this._logPlay();
    if (state === 0) {
      if (this.stopAfter) { this.stopAfter = false; this._emit('stopped'); }
      else if (this.repeat === 'one') { this.seek(0); r.controls.play(); }
      else { this.next(true); return; }
    }
    this._state();
  }

  toggle() {
    if (this.release) {
      const r = this.release;
      if (!r.controls) { this._startRelease(r.time); this._state(); }
      else if (r.playing || this.loading) r.controls.pause();
      else r.controls.play();
      return;
    }
    if (!this.current) return;
    this.finishCrossfade();
    if (this._resume) {
      this._resume.play = !this._resume.play;
      this.loading = this._resume.play;
      if (!this._resume.play) { clearTimeout(this._errTimer); this.audio.pause(); }
      else if (navigator.onLine) this._reload();
      this._state();
      return;
    }
    if (this._standby) { // a restored queue: the first play
      this._standby = false;
      if (this.audio.error || !this.audio.src) { this._load(0); return; } // its file did not load: start the track properly
    }
    this.audio.preload = 'auto';
    if (this.audio.paused) this.audio.play().catch(() => {});
    else this.audio.pause();
  }

  /** Take the queue another device left (tracks, place in it, place in the track, shuffle, repeat) and stand ready
   *  to play it: paused, only the start of the file fetched. `time` is in the song's own seconds. */
  restore({ tracks, index, time = 0, shuffle = false, repeat = 'off' }) {
    if (!tracks?.length) return;
    this.release?.controls?.destroy();
    this._backup = null;
    this.release = null;
    this.finishCrossfade();
    this._warm = null;
    this._resume = null;
    this.queueSession++;
    clearTimeout(this._errTimer);
    this.queue = tracks.slice();
    this.original = null;
    this.index = Math.min(Math.max(0, index), this.queue.length - 1);
    this.shuffle = !!shuffle;
    this.repeat = ['off', 'all', 'one'].includes(repeat) ? repeat : 'off';
    const tr = this.current;
    const seq = ++this._seq;
    this._standby = true; // paused on purpose until someone presses play
    this.fx = this._fxFor(tr);
    this.loading = false;
    this.audio.pause();
    this.audio.preload = 'metadata'; // not the whole file until someone presses play
    if (official(tr)) this._startRelease(time, false);
    else this._audioUrl(tr.id, this.fx).then((url) => {
      if (seq !== this._seq) return;
      const a = this.audio;
      a.addEventListener('loadedmetadata', () => {
        if (seq === this._seq && time > 0) a.currentTime = Math.min(time / this.rate, Math.max(0, (a.duration || Infinity) - 1));
      }, { once: true });
      a.src = url;
    }).catch(() => {});
    this._emit('track', { track: tr, dir: 0 });
    this._emit('queue');
    this._emit('modes');
    this._state();
    this._updateMediaSession(tr);
  }

  next(auto = false) {
    if (!this.queue.length) return;
    if (this.index < this.queue.length - 1) this.index += 1;
    else if (this.repeat === 'all' || !auto) this.index = 0;
    else { this._state(); return; }
    this._load(1);
  }

  prev() {
    if (!this.queue.length) return;
    if (this.time > 3) { this.seek(0); return; }
    this.index = this.index > 0 ? this.index - 1 : this.queue.length - 1;
    this._load(-1);
  }

  seek(sec) {
    if (!Number.isFinite(sec)) return;
    this.finishCrossfade();
    const time = Math.max(0, Math.min(sec, this.duration - 0.5));
    if (this._backup) this._backup.position = time;
    if (this.release) {
      this.release.time = time;
      this.release.controls?.seek(time);
      this._emit('time');
    } else if (this._resume) this._resume.time = time * this.rate;
    else this.audio.currentTime = time;
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    if (this.shuffle) this._shuffleRest();
    else if (this.original) {
      const cur = this.current;
      this.queue = this.original;
      this.index = Math.max(0, this.queue.findIndex((t) => t.id === cur?.id));
      this.original = null;
    }
    this._emit('modes');
    this._emit('queue');
  }

  cycleRepeat() {
    this.repeat = { off: 'all', all: 'one', one: 'off' }[this.repeat];
    this._emit('modes');
  }

  _shuffleRest() {
    this.original = this.original || this.queue.slice();
    const head = this.queue.slice(0, this.index + 1);
    const rest = this.queue.slice(this.index + 1);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    this.queue = head.concat(rest);
  }

  _load(dir) {
    let tr = this.current;
    if (!tr) return;
    this.finishCrossfade();
    this.release?.controls?.destroy();
    this._backup = null;
    this.release = null;
    const warm = this._warm;
    this._warm = null;
    clearTimeout(this._errTimer);
    this._resume = null;
    this._standby = false;
    this._prepared = null;
    this._retries = 0;
    const seq = ++this._seq;
    if (!navigator.onLine && !isSaved(tr.id)) { // no network: only what is saved on the phone can play
      const i = dir === 0 ? -1 : this._nearestSaved(dir);
      if (i === -1 || i === this.index) {
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.audio.load();
        this.fx = this._fxFor(tr);
        this.loading = true;
        this._waitOnline(0);
        this._emit('offline-miss');
        this._emit('track', { track: tr, dir });
        this._updateMediaSession(tr);
        this._state();
        return;
      }
      this.index = i;
      tr = this.current;
    }
    if (official(tr)) {
      this._startRelease();
      this._emit('track', { track: tr, dir });
      this._state();
      this._updateMediaSession(tr);
      return;
    }
    const fx = this._fxFor(tr);
    const ready = warm?.loaded && warm.track === tr && warm.fx === fx && !this.spare.error;
    const seconds = this._fadeSeconds();
    if (seconds && !this.loading && !this.audio.paused && this.audio.volume === (this.baseVolume ?? 1) &&
        !this.stopAfter && this._logged !== tr.id && (!api.usesBlob || ready)) {
      [this.audio, this.spare] = [this.spare, this.audio];
      this.audio.volume = 0;
      this._fade = { seconds, base: this.spare.volume, volume: 0, timeout: setTimeout(() => this.finishCrossfade(), 4000) };
    } else this.audio.pause();
    this.loading = true;
    this.audio.preload = 'auto';
    this.fx = fx;
    // IndexedDB and blob URLs can arrive after the listener has paused or scrubbed.
    const pending = this._resume = { time: 0, play: true };
    const source = ready && this._fade ? Promise.resolve(null) : this._audioUrl(tr.id, fx);
    source.then((url) => {
      if (seq !== this._seq || pending !== this._resume) return;
      this._resume = null;
      if (url) this.audio.src = url;
      if (pending.time) this.audio.currentTime = pending.time / this.rate;
      if (!pending.play) { this.loading = false; this._state(); return; }
      this.audio.play().catch((err) => {
        if (seq !== this._seq) return;
        this.finishCrossfade();
        if (err?.name === 'NotAllowedError') { this.loading = false; this._state(); }
      });
    }).catch(() => {
      if (seq === this._seq) this.audio.dispatchEvent(new Event('error'));
    });
    this._emit('track', { track: tr, dir });
    this._state();
    this._updateMediaSession(tr);
  }

  /** Playable URL for a track. Behind ngrok the audio is fetched with a header and played from memory. */
  _audioUrl(id, fx = PLAIN) {
    // a saved track plays from the phone: it starts at once, costs no traffic and needs no network
    if (fx === PLAIN && isSaved(id)) return savedUrl(id).then((url) => url || this._remoteUrl(id, fx));
    return this._remoteUrl(id, fx);
  }

  _remoteUrl(id, fx) {
    if (!api.usesBlob) return Promise.resolve(api.streamUrl(id, fx));
    const key = `${id}|${fx}`;
    if (!this._blobs.has(key)) {
      const p = api.audioBlob(id, fx);
      p.catch(() => this._blobs.delete(key));
      this._blobs.set(key, p);
      while (this._blobs.size > 3) {
        const old = [...this._blobs.keys()].find((k) => !k.startsWith(`${this.current?.id}|`) && k !== key);
        if (!old) break;
        this._blobs.get(old).then((u) => URL.revokeObjectURL(u), () => {});
        this._blobs.delete(old);
      }
    }
    return this._blobs.get(key);
  }

  _mediaSession() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const handlers = {
      play: () => { if (!this.playing) this.toggle(); },
      pause: () => { if (this.playing) this.toggle(); },
      previoustrack: () => this.prev(),
      nexttrack: () => this.next(),
      seekto: (e) => this.seek(e.seekTime),
    };
    for (const [k, fn] of Object.entries(handlers)) {
      try { ms.setActionHandler(k, fn); } catch {}
    }
  }

  _updateMediaSession(tr) {
    if (!navigator.mediaSession || !window.MediaMetadata) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: tr.title,
      artist: tr.artist,
      artwork: tr.cover ? [{ src: tr.cover, sizes: '544x544' }] : [],
    });
  }
}

export const player = new Player();
