import { api } from './api.js';
import { NATIVE_MODE, THEMES } from './themes.js';

const tg = window.Telegram?.WebApp;
const KEY = 'musique.settings';
const listeners = new Set();

function load() {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
}

const tgLang = tg?.initDataUnsafe?.user?.language_code || navigator.language || 'en';

// themes that were renamed or removed: whoever had them is moved to the new name (or to the classic look)
const RENAMED_THEMES = { oldmoney: 'richesse', sky: 'classic' };
function migrate() {
  if (!Number.isInteger(settings.crossfade) || settings.crossfade < 0 || settings.crossfade > 12) settings.crossfade = 4;
  if (settings.colorTheme === 'winter' && !THEMES.winter) {
    settings.colorTheme = THEMES[settings.beforeWinter] ? settings.beforeWinter : 'classic';
  }
  const next = RENAMED_THEMES[settings.colorTheme];
  if (next) settings.colorTheme = next;
  // light and dark came to every colour theme: until then Auto / Light / Dark did nothing for them, so whoever has one
  // keeps the mode it was drawn in (once; after that the choice is theirs)
  if (!settings.themeModeSet) {
    if (NATIVE_MODE[settings.colorTheme]) settings.theme = NATIVE_MODE[settings.colorTheme];
    settings.themeModeSet = true;
  }
  // Codex's first radio kept a model, a country and a decade apart: the receiver now decides all three
  for (const k of ['radioDecade', 'radioCountry', 'radioColor', 'radioSource', 'radioProfileCar', 'radioProfileHome']) delete settings[k];
  // the 33 / 45 switch grew into a speed with a slowed setting
  if (settings.rpm45 && settings.speed === 'normal') settings.speed = 'fast';
  delete settings.rpm45;
}

export const settings = {
  theme: 'system',
  lang: /^(ru|uk|be|kk)/i.test(tgLang) ? 'ru' : 'en',
  sounds: true,
  eq: { on: false, preset: 'flat', gains: [0, 0, 0, 0, 0] },
  vinylNoise: 0, // background record noise while music plays: 0 off, 1-3 louder
  plSort: 'new',
  likesSort: 'default', // tracklist.js SORT_KEYS: the order of the favourites list
  searchMode: 'all',
  name: '', // optional name for the home greeting
  colorTheme: 'classic', // themes.js; 'classic' follows `theme` (auto / light / dark)
  playerMode: 'record', // devices/index.js PLAYER_MODES: record, turntable, cassette, reel, cd, phonograph, radio-car, radio-home
  bareDeck: false, // "only the machine": no title, bar or buttons under it, the device itself is played
  lidColor: 'clear', // the portable CD player's lid: 'clear' or 'silver'
  cdColor: 'silver', // the portable player's body
  reelColor: 'silver', // the reel-to-reel recorder's cabinet
  winterSnow: true, beforeWinter: 'classic',
  themeFont: false, // keep the familiar type until explicitly enabled
  // the radio: which car and which home set (devices/receivers.js), the station on air, and the car's surroundings
  radioCar: 'fiat500', radioHome: 'spidola', radioStation: '',
  radioEra: true, // sets of the 30s-60s sound like medium wave (rendered by the server: fx "am")
  radioRain: false, radioRoad: false,
  radioAlarm: { on: false, time: '07:30', station: '' }, // the radio's alarm clock (alarm.js): rings only while the app is open, and only on this device
  radioNight: 'off', // night mode of the radio: 'off' | 'on' | 'auto' (22:00 to 07:00): the set dims and the sound is 6 dB quieter
  recordColor: 'black',
  deckColor: 'walnut', // the turntable's colourway, see css/tokens.css
  tapeColor: 'black', // the cassette's shell, see themes.js TAPE_COLORS
  recorderColor: 'silver', // the tape recorder's body
  idleDelay: 20, // seconds before the player's interface fades away; 0 never
  hapticSeek: true, // a tick under the finger while seeking
  sleeve: true, // a track heard for the first time comes out of its sleeve
  speed: 'normal', // 'slow' 0.85×, 'normal' 33⅓ rpm, 'fast' 45 rpm 1.35×: the record spins and plays at that pace, pitch following
  reverb: 'off', // 'room' | 'hall'; with a slowed record this is the slowed + reverb sound
  crossfade: 4, // overlap in seconds, 0 disables it
  offlineLikes: false, // favourites are downloaded to the phone and play without a network (offline.js)
  downloadsPaused: false,
  firstUse: 0, // when Musique was first opened (ms): two weeks later the one-time "support the author" page may come (stories.js)
  supportAsked: false,
  lookPresets: [],
  deviceHints: {},
  ...load(),
};
migrate();

// what belongs to this device alone and stays out of the account's look: downloads live on one phone, and the
// "just so you know" notes are shown once per device
const DEVICE_ONLY = new Set(['offlineLikes', 'downloadsPaused', 'deviceHints', 'fxNoted', 'eqNoted', 'radioAlarm']);

/** The settings that follow the account to every device. */
export function sharedSettings() {
  return Object.fromEntries(Object.entries(settings).filter(([k, v]) => !DEVICE_ONLY.has(k) && v !== undefined));
}

/** `remote`: the change came from the account (another device), so it is not to be sent back. */
export function updateSettings(patch, { remote = false } = {}) {
  if (remote) { // only what a device may take over, and only known keys
    patch = Object.fromEntries(Object.entries(patch).filter(([k]) => !DEVICE_ONLY.has(k) && k in settings));
  }
  if (!remote && patch.colorTheme === 'winter' && settings.colorTheme !== 'winter') {
    settings.beforeWinter = settings.colorTheme;
  }
  Object.assign(settings, patch);
  if (remote) migrate();
  const json = JSON.stringify(settings);
  try { localStorage.setItem(KEY, json); } catch {}
  try { if (tg?.isVersionAtLeast?.('6.9')) tg.CloudStorage.setItem(KEY, json); } catch {}
  listeners.forEach((fn) => fn(settings, { remote }));
}

/** The tape views (the cassette deck and the reels): cassettes instead of records all over the app. */
export const tapeMode = () => settings.playerMode === 'cassette' || settings.playerMode === 'reel';

/** Edison's phonograph: its own shelf of cylinders, its own sound that nothing in the control panel changes. */
export const phonoMode = () => settings.playerMode === 'phonograph';
export const radioMode = () => settings.playerMode === 'radio-car' || settings.playerMode === 'radio-home';

export function onSettings(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Pull settings saved on another device via Telegram CloudStorage. */
export function syncCloudSettings() {
  return new Promise((resolve) => {
    if (!tg?.CloudStorage || !tg.isVersionAtLeast?.('6.9')) return resolve(false);
    setTimeout(() => resolve(false), 1200); // never let a silent client block startup
    tg.CloudStorage.getItem(KEY, (err, value) => {
      if (err || !value) return resolve(false);
      try {
        Object.assign(settings, JSON.parse(value));
        migrate();
        try { localStorage.setItem(KEY, value); } catch {}
        resolve(true);
      } catch { resolve(false); }
    });
  });
}

// ---------- likes ----------

export const likes = new Set();
let likedTracks = [];
let likesLoaded = null;
export const hasServerLikes = () => likesLoaded !== null;
const LIKES_KEY = 'musique.likes'; // the last list seen, so Favourites opens (and plays) without a network

function keepLikes() {
  try { localStorage.setItem(LIKES_KEY, JSON.stringify(likedTracks)); } catch {}
}

function useLikes(tracks) {
  likedTracks = tracks;
  likes.clear();
  tracks.forEach((t) => likes.add(t.id));
}

/** Liked tracks, downloaded once per session and then kept in step with toggleLike().
 *  Without a network the list last seen is used, and the server is asked again next time. */
export function loadLikes() {
  likesLoaded ||= api.likes().then(({ tracks }) => { useLikes(tracks); keepLikes(); }, (err) => {
    likesLoaded = null;
    let kept = null;
    try { kept = JSON.parse(localStorage.getItem(LIKES_KEY)); } catch {}
    if (!Array.isArray(kept)) throw err;
    useLikes(kept);
  });
  return likesLoaded;
}

export async function rememberUploadedTrack(track) {
  await loadLikes().catch(() => {});
  useLikes([track, ...likedTracks.filter(item => item.id !== track.id)]);
  keepLikes();
  document.dispatchEvent(new CustomEvent('likes-changed'));
}

export async function likedList() {
  await loadLikes();
  return likedTracks.slice();
}

const likeWrites = new Map();
export function setLike(track, wanted) {
  const previous = likeWrites.get(track.id) || Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    const before = likes.has(track.id);
    if (before === wanted) return wanted;
    const apply = (on) => {
      if (on) { likes.add(track.id); likedTracks = [track, ...likedTracks.filter((tr) => tr.id !== track.id)]; }
      else { likes.delete(track.id); likedTracks = likedTracks.filter((tr) => tr.id !== track.id); }
      keepLikes();
    };
    apply(wanted);
    try { if (wanted) await api.like(track); else await api.unlike(track.id); }
    catch (error) { apply(before); document.dispatchEvent(new CustomEvent('likes-changed')); throw error; }
    return wanted;
  });
  likeWrites.set(track.id, write);
  write.finally(() => { if (likeWrites.get(track.id) === write) likeWrites.delete(track.id); }).catch(() => {});
  return write;
}
export function toggleLike(track) { return setLike(track, !likes.has(track.id)); }

// ---------- tracks already heard (the sleeve is only for a first listen) ----------

export const heard = new Set();
export let heardReady = false; // until the list arrives nobody is sure what is new: no sleeve then

export async function loadHeard() {
  const { ids } = await api.heardIds();
  heard.clear();
  ids.forEach((id) => heard.add(id));
  heardReady = true;
}

// ---------- favourite artists ----------

export const favArtists = new Set();
let favArtistList = [];
let favArtistsLoaded = null;

export function loadFavArtists() {
  favArtistsLoaded ||= api.favArtists().then(({ artists }) => {
    favArtistList = artists;
    favArtists.clear();
    artists.forEach((a) => favArtists.add(a.id));
  });
  favArtistsLoaded.catch(() => { favArtistsLoaded = null; });
  return favArtistsLoaded;
}

export async function favArtistsList() {
  await loadFavArtists();
  return favArtistList.slice();
}

/** Add or remove an artist ({id, name, cover}); returns whether it is now a favourite. */
export async function toggleFavArtist(artist) {
  const now = !favArtists.has(artist.id);
  if (now) {
    favArtists.add(artist.id);
    favArtistList = [artist, ...favArtistList.filter((a) => a.id !== artist.id)];
    await api.addFavArtist(artist);
  } else {
    favArtists.delete(artist.id);
    favArtistList = favArtistList.filter((a) => a.id !== artist.id);
    await api.removeFavArtist(artist.id);
  }
  document.dispatchEvent(new CustomEvent('fav-artists-changed'));
  return now;
}

// ---------- playlists ----------

let playlistsCache = null;

/** The user's playlists, fetched once and refetched only after a change. */
export function getPlaylists() {
  playlistsCache ||= api.playlists().then((r) => r.playlists);
  playlistsCache.catch(() => { playlistsCache = null; });
  return playlistsCache;
}

export function invalidatePlaylists() {
  playlistsCache = null;
  document.dispatchEvent(new CustomEvent('playlists-changed'));
}

// ---------- recent searches ----------

const RECENT = 'musique.recent';

export function recentSearches() {
  try { return JSON.parse(localStorage.getItem(RECENT)) || []; } catch { return []; }
}

export function pushRecentSearch(q) {
  const list = [q, ...recentSearches().filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8);
  try { localStorage.setItem(RECENT, JSON.stringify(list)); } catch {}
}

export function clearRecentSearches() {
  try { localStorage.removeItem(RECENT); } catch {}
}
