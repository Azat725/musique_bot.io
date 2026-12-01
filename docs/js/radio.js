import { api } from './api.js';
import { player } from './player.js';
import { likedList, onSettings, radioMode, settings, updateSettings } from './store.js';
import { t } from './i18n.js';
import { RECEIVERS, receiverById } from './devices/receivers.js';
import { esc, h, haptic, sheet, toast } from './ui.js';

/** The radio as a time machine: the receiver sets the era and its home country (a Fiat 500 of 1965 plays Italy's
 *  sixties). Its stations are the same decade in seven countries, plus "Your wave": from your favourites when there are enough
 *  of them (shuffled, nothing is searched), otherwise picked by the server from what you have played.
 *  The receiver, not a menu, decides what you hear: one model, one era, countries on its buttons. */

export const COUNTRIES = ['us', 'uk', 'ussr', 'de', 'fr', 'it', 'jp'];
const DEFAULT = { car: 'fiat500', home: 'spidola' };
// where each station sits on the dial: medium wave (kHz) for the sets of the 30s-60s, FM (MHz) for the later ones
const AM = { us: 770, uk: 908, ussr: 548, de: 1017, fr: 1206, it: 846, jp: 594, mine: 1440 };
const FM = { us: 101.1, uk: 98.8, ussr: 104.2, de: 93.6, fr: 95.2, it: 92.4, jp: 80.0, mine: 107.7 };

export const radioKind = () => (settings.playerMode === 'radio-car' ? 'car' : 'home');
export const receiver = (kind = radioKind()) => receiverById(settings[kind === 'car' ? 'radioCar' : 'radioHome']) || receiverById(DEFAULT[kind]);
// `era` moves a set into the decade whose stations suit it when its own year falls between two (a car of 1938 may sit in the forties)
export const decadeOf = (r = receiver()) => Math.floor((r.era || r.year) / 10) * 10;
export const stations = (r = receiver()) => [r.country, ...COUNTRIES.filter((c) => c !== r.country), 'mine'];

/** The figure on the dial, and where on the scale (0..1) the needle stands for it. */
export function frequency(id, r = receiver()) {
  if (r.band === 'am') return { text: `${AM[id]}`, unit: t('radio_khz'), at: (AM[id] - 530) / (1610 - 530) };
  return { text: FM[id].toFixed(1), unit: t('radio_mhz'), at: (FM[id] - 76) / (108 - 76) };
}

/** A station's name: the country's radio of that time (after 1991 the Soviet one is Russia's, said as such). */
export function stationName(id, r = receiver()) {
  if (id === 'mine') return t('station_mine');
  if (id === 'ussr' && decadeOf(r) >= 1990) return t('station_ru');
  return t('station_' + id);
}

export const countryName = (c, r = receiver()) => t(c === 'ussr' && decadeOf(r) >= 1990 ? 'country_ru' : 'country_' + c);

/** The drawing of a receiver at any size (Settings, the Garage, Home). */
export const receiverArt = (r) => `<svg class="rx-art" viewBox="0 0 400 ${r.kind === 'car' ? 240 : 300}" aria-hidden="true">${r.art()}</svg>`;

// ---------- night mode: the set dims, the sound is 6 dB quieter (where the page can set the volume: not on iPhone) ----------

/** Is it night for the radio: switched on, or "at night" and between 22:00 and 07:00. */
export const nightOn = (now = new Date()) => settings.radioNight === 'on' || (settings.radioNight === 'auto' && (now.getHours() >= 22 || now.getHours() < 7));

let nightApplied = false;
function applyNight() {
  const night = radioMode() && nightOn();
  if (night === nightApplied) return;
  nightApplied = night;
  document.documentElement.toggleAttribute('data-radio-night', night); // css/devices.css dims the set
  const a = player.audio, was = player.baseVolume ?? 1, now = night ? 0.5 : 1;
  player.baseVolume = now; // sleep.js and the alarm fade to and from this
  if (a && Math.abs(a.volume - was) < 0.01) a.volume = now; // not in the middle of a fade
}
if (typeof document !== 'undefined') {
  onSettings(applyNight);
  setInterval(applyNight, 60000); // "at night" begins and ends by the clock
  Promise.resolve().then(applyNight); // after the whole graph is loaded: player.js and this file import each other
}

// ---------- on air ----------

let onAirSession = -1; // the player's queue that a station put on: the station stays on air while it plays
export const onAir = () => (player.queueSession === onAirSession && settings.radioStation ? settings.radioStation : null);
const events = new EventTarget(); // 'tuning' (a station is being found), 'tuned', 'failed'
export const radioEvents = events;
let tuning = 0;

let waveSession = -1;
let filling = -1;

async function waveBatch(seed, seen) {
  const [recommended, liked] = await Promise.all([
    api.recommend(seed?.id).then(data => data.tracks).catch(() => []),
    likedList().catch(() => []),
  ]);
  const batch = [];
  const add = track => {
    if (track && !seen.has(track.id) && batch.length < 15) {
      seen.add(track.id);
      batch.push(track);
    }
  };
  if (seed && !seen.size) add(seed);
  recommended.forEach((track, index) => {
    add(track);
    if (index % 4 === 3) add(liked[Math.floor(Math.random() * liked.length)]);
  });
  liked.forEach(add);
  if (!batch.length && !seen.size) {
    const r = receiver();
    const starter = await api.radio(r.country, decadeOf(r)).catch(() => ({ tracks: [] }));
    starter.tracks.forEach(add);
  }
  return batch;
}

async function refill() {
  const session = player.queueSession;
  if (session !== waveSession || filling === session || player.queue.length - player.index > 4) return;
  filling = session;
  try {
    const batch = await waveBatch(player.current, new Set(player.queue.map(track => track.id)));
    if (batch.length && player.insertUpcoming(batch, player.queue.length, session) && player.audio.ended) player.next(true);
  } finally {
    if (filling === session) filling = -1;
  }
}

export async function startWave(seed) {
  const seq = ++tuning, session = player.queueSession;
  const tracks = await waveBatch(seed, new Set());
  if (seq !== tuning || session !== player.queueSession || !tracks.length) return false;
  player.playQueue(tracks);
  if (session === player.queueSession) return false;
  waveSession = player.waveSession = player.queueSession;
  player.addEventListener('track', refill);
  refill();
  return true;
}

/** Tune in a station: its songs (the country's decade, in a fresh order) start playing. */
export async function tune(id = settings.radioStation || receiver().country) {
  const r = receiver();
  if (!stations(r).includes(id)) id = r.country;
  const seq = ++tuning;
  updateSettings({ radioStation: id });
  events.dispatchEvent(new CustomEvent('tuning', { detail: { id } }));
  try {
    if (id === 'mine') {
      if (!await startWave(player.current)) throw new Error('empty');
      onAirSession = player.queueSession;
      events.dispatchEvent(new CustomEvent('tuned', { detail: { id } }));
      return true;
    }
    const { tracks = [] } = await api.radio(id, decadeOf(r));
    if (seq !== tuning) return false; // tuned elsewhere meanwhile
    if (!tracks.length) throw new Error('empty');
    player.playQueue(tracks, 0);
    onAirSession = player.queueSession;
    events.dispatchEvent(new CustomEvent('tuned', { detail: { id } }));
    return true;
  } catch {
    if (seq !== tuning && id !== 'mine') return false;
    events.dispatchEvent(new CustomEvent('failed', { detail: { id } }));
    toast(t(id === 'mine' ? 'radio_mine_empty' : 'radio_no_match'), 'error');
    return false;
  }
}

/** The next station on the dial (dir 1) or the previous one (-1). */
export function tuneBy(dir) {
  const list = stations();
  const i = list.indexOf(onAir() || settings.radioStation);
  return tune(list[(i + dir + list.length) % list.length]);
}

// ---------- choosing a receiver: the Garage (cars) or the Living room (home sets), by decade ----------

export async function openReceivers(kind = radioKind()) {
  const list = RECEIVERS.filter((r) => r.kind === kind).sort((a, b) => a.year - b.year);
  const current = receiver(kind).id;
  const decades = [...new Set(list.map((r) => decadeOf(r)))];
  const countries = [...new Set(list.map((r) => r.country))];
  const content = h(`<div class="garage"><div class="garage__filter" role="group">${['', ...countries].map((c) => `<button class="chip ${c ? '' : 'is-on'}" data-country="${c}">${esc(c ? t('country_' + c) : t('radio_all_countries'))}</button>`).join('')}</div>${decades.map((d) => `<section class="garage__decade"><h3 class="garage__year">${esc(t('radio_decade_label', { d }))}</h3>
    <div class="garage__row">${list.filter((r) => decadeOf(r) === d).map((r) => `<button class="garage__item ${r.id === current ? 'is-on' : ''}" data-id="${r.id}" data-from="${r.country}" aria-pressed="${r.id === current}">
      <span class="garage__art">${receiverArt(r)}</span><span class="garage__name">${esc(r.name)}</span>
      <span class="garage__meta">${r.year} · ${esc(countryName(r.country, r))} · ${esc(r.unit)}</span></button>`).join('')}</div></section>`).join('')}</div>`);
  content.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-country]');
    if (chip) { // show one country's sets, or all
      haptic('select');
      content.querySelectorAll('[data-country]').forEach((b) => b.classList.toggle('is-on', b === chip));
      content.querySelectorAll('[data-from]').forEach((b) => { b.hidden = !!chip.dataset.country && b.dataset.from !== chip.dataset.country; });
      content.querySelectorAll('.garage__decade').forEach((d) => { d.hidden = !d.querySelector('[data-from]:not([hidden])'); });
      return;
    }
    const item = e.target.closest('[data-id]');
    if (!item) return;
    haptic('select');
    const r = receiverById(item.dataset.id);
    updateSettings({ [kind === 'car' ? 'radioCar' : 'radioHome']: r.id, radioStation: r.country });
    content.closest('.sheet')?.querySelector('.sheet__cancel')?.click();
    if (player.playing && onAir()) tune(r.country); // a new era on air at once
  });
  return sheet({ title: esc(t(kind === 'car' ? 'radio_garage' : 'radio_room')), content, done: true, swipe: true, cls: 'sheet--garage' });
}
