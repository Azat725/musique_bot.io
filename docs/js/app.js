import { api, inTelegram } from './api.js';
import { setLang, setLook, t } from './i18n.js';
import { player } from './player.js';
import { likes, loadHeard, loadLikes, onSettings, phonoMode, settings, syncCloudSettings, tapeMode, toggleLike, updateSettings } from './store.js';
import { EASE_IO, brandMark, confirmSheet, cover, esc, fitMarquee, h, haptic, icon, loader, markPlaying, offerLikeUndo, openArtist, reducedMotion, tg, toast } from './ui.js';
import { initFx } from './graph.js';
import { initOffline, syncOffline } from './offline.js';
import { initSync } from './sync.js';
import { syncVinylNoise } from './sfx.js';
import { offerShared, pendingToken, pendingTrack } from './share.js';
import './theme-effects.js';
import './alarm.js'; // the radio's alarm clock: checks the time while the app is open
import { maybeShowStories, maybeShowSupport } from './stories.js';
import { CLASSIC_BG, THEMES } from './themes.js';
import { loadTypeface } from './fonts.js';
import { closePlayer, deviceKey, initFullPlayer, isPlayerOpen, openPlayer, translate as translatePlayer } from './vinyl.js';
import * as artist from './views/artist.js';
import * as artists from './views/artists.js';
import * as home from './views/home.js';
import * as library from './views/library.js';
import * as playlist from './views/playlist.js';
import * as search from './views/search.js';
import * as settingsView from './views/settings.js';
import * as downloads from './views/downloads.js';
import * as podcasts from './views/podcasts.js';

const VIEWS = { home, search, library, settings: settingsView, downloads, podcasts, playlist, artist, artists };
const TABS = [['home', 'home', 'nav_home'], ['search', 'search', 'nav_search'], ['library', 'library', 'nav_library'], ['settings', 'settings', 'nav_settings']];
const COLORS = CLASSIC_BG; // --bg of each classic theme, for Telegram's header and bars

const main = document.getElementById('main');
const nav = document.getElementById('nav');
const mini = document.getElementById('mini');
const stacks = Object.fromEntries(TABS.map(([k]) => [k, [{ name: k, params: {} }]]));
let tab = 'home';

// ---------- theme & language ----------

function resolvedTheme() {
  if (settings.theme !== 'system') return settings.theme;
  if (inTelegram && tg?.colorScheme) return tg.colorScheme;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme() {
  const custom = THEMES[settings.colorTheme];
  // data-theme picks the palette, data-mode tells components (and the theme's two palettes) whether it is light or dark:
  // Auto / Light / Dark applies to every theme
  const mode = resolvedTheme();
  const theme = custom ? settings.colorTheme : mode;
  const doc = document.documentElement;
  doc.dataset.theme = theme;
  doc.dataset.mode = mode;
  doc.toggleAttribute('data-snow', theme === 'winter' && settings.winterSnow);
  const snow = document.getElementById('winter-snow');
  if (theme !== 'winter' || !settings.winterSnow) snow?.remove();
  else if (!snow) {
    const layer = h('<div id="winter-snow" aria-hidden="true"></div>');
    for (let i = 0; i < 36; i++) {
      const flake = document.createElement('i');
      flake.style.cssText = `left:${(i + .5) * 100 / 36}%; animation-duration:${9 + i % 9}s; animation-delay:-${(i * 7.31) % 16}s`;
      layer.append(flake);
    }
    document.body.append(layer);
  }
  if (settings.recordColor && settings.recordColor !== 'black') doc.dataset.vinyl = settings.recordColor;
  else delete doc.dataset.vinyl;
  if (settings.deckColor && settings.deckColor !== 'walnut') doc.dataset.deck = settings.deckColor;
  else delete doc.dataset.deck;
  // the player, and its family: CSS anywhere in the app can tell (covers, loaders, the launch screen are tapes for the
  // cassette deck and the reels)
  doc.dataset.player = settings.playerMode;
  if (tapeMode()) doc.dataset.family = 'tape';
  else delete doc.dataset.family;
  if (settings.tapeColor && settings.tapeColor !== 'black') doc.dataset.tape = settings.tapeColor;
  else delete doc.dataset.tape;
  if (settings.recorderColor && settings.recorderColor !== 'silver') doc.dataset.recorder = settings.recorderColor;
  else delete doc.dataset.recorder;
  doc.dataset.lid = settings.lidColor === 'silver' ? 'silver' : 'clear'; // the CD player's lid
  doc.dataset.cd = settings.cdColor || 'silver';
  doc.dataset.reel = settings.reelColor || 'silver';
  doc.dataset.themeFont = settings.themeFont ? (settings.colorTheme || 'classic') : 'off';
  if(settings.themeFont) loadTypeface(settings.colorTheme);
  const color = custom ? custom[mode].bg : COLORS[mode];
  try {
    if (tg?.isVersionAtLeast?.('6.1')) { tg.setHeaderColor(color); tg.setBackgroundColor(color); }
    if (tg?.isVersionAtLeast?.('7.10')) tg.setBottomBarColor(color);
  } catch {}
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
}

// ---------- navigation ----------

const navApi = {
  push(name, params = {}, { reuse = false } = {}) {
    const stack = stacks[tab];
    stack[stack.length - 1].scroll = main.scrollTop;
    stack.push({ name, params });
    if (!reuse) webPush('view');
    show('forward');
  },
  back() {
    const stack = stacks[tab];
    if (stack.length > 1) { stack.pop().el?.dispose?.(); show('back'); }
  },
};

// ---------- the site in a browser: no Telegram back button, so the browser's own history does that job ----------
// Each step deeper and each opening of the player is a history entry; the system back (Android, a swipe, the
// browser's button) goes back or closes the player. webStack says what each of our entries stands for.
const webNav = !(window.Telegram?.WebApp?.BackButton && window.Telegram.WebApp.isVersionAtLeast?.('6.1'));
const webStack = [];
let ignorePops = 0, closingFromHistory = false;

function webPush(kind) {
  if (!webNav) return;
  webStack.push(kind);
  history.pushState({ musique: webStack.length }, '');
}

/** Our entries vanish without acting on them (switching tabs leaves the old tab's depth behind). */
function webForget() {
  if (!webNav || !webStack.length) return;
  ignorePops++;
  history.go(-webStack.length);
  webStack.length = 0;
}

/** The in-app back: through the history when the step has an entry, so the browser stays in step. */
function goBack() {
  if (webNav && webStack[webStack.length - 1] === 'view') history.back();
  else navApi.back();
}

addEventListener('popstate', () => {
  if (!webNav) return;
  if (ignorePops) { ignorePops--; return; }
  const kind = webStack.pop();
  if (document.body.classList.contains('drive-open')) { // the browser's Back leaves the game, not the player under it
    if (kind) { webStack.push(kind); history.pushState({ musique: webStack.length }, ''); }
    document.dispatchEvent(new Event('drive-close'));
    return;
  }
  if (kind === 'player' && isPlayerOpen()) {
    closingFromHistory = true;
    closePlayer();
    closingFromHistory = false;
  } else if (kind === 'view') navApi.back();
});

document.addEventListener('keydown', (e) => { // a keyboard: Escape closes the player or goes back
  if (e.key !== 'Escape' || document.querySelector('.sheet, .dialog') || document.body.classList.contains('drive-open')) return;
  if (isPlayerOpen()) closePlayer();
  else if (stacks[tab].length > 1) goBack();
});

/** A back arrow in the head of deeper screens, where Telegram would show its own. */
function addBackArrow(el) {
  if (!webNav || el.querySelector('.view__back')) return;
  const head = el.querySelector('.view__head');
  if (!head) return;
  const btn = h(`<button class="icon-btn view__back" aria-label="${esc(t('back'))}">${icon('down')}</button>`);
  btn.addEventListener('click', () => { haptic('light'); goBack(); });
  head.prepend(btn);
}

// how the incoming and the outgoing screen move: deeper slides in from the right, back from the left, tabs cross-fade
const MOVES = {
  forward: { in: [{ opacity: 0, transform: 'translateX(28px)' }, { opacity: 1, transform: 'none' }],
    out: [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(-14px)' }] },
  back: { in: [{ opacity: 0, transform: 'translateX(-28px)' }, { opacity: 1, transform: 'none' }],
    out: [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(28px)' }] },
  tab: { in: [{ opacity: 0, transform: 'scale(.985)' }, { opacity: 1, transform: 'none' }],
    out: [{ opacity: 1 }, { opacity: 0 }] },
};
let finishLeaving = null;

/** Put `next` on screen. The old screen is lifted out of the flow where it stands and fades away over the new one. */
function transition(next, dir) {
  finishLeaving?.(); // a second tap first finishes the transition still running
  const prev = main.firstElementChild;
  if (prev === next) return;
  prev?.onHide?.();
  if (!prev || !dir) {
    main.replaceChildren(next);
    next.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: EASE_IO });
    return;
  }
  const move = reducedMotion() ? MOVES.tab : MOVES[dir];
  const { top, left, width } = prev.getBoundingClientRect();
  Object.assign(prev.style, { position: 'fixed', top: `${top}px`, left: `${left}px`, width: `${width}px`, zIndex: '1', pointerEvents: 'none' });
  main.append(next);
  next.animate(move.in, { duration: 440, easing: EASE_IO });
  const out = prev.animate(move.out, { duration: 300, easing: EASE_IO, fill: 'forwards' });
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    prev.remove();
    prev.removeAttribute('style'); // cached screens are shown again later
    out.cancel();
    if (finishLeaving === done) finishLeaving = null;
  };
  finishLeaving = done;
  out.finished.then(done, done);
  setTimeout(done, 700); // animations stall while the WebView is in the background; never leave the old screen behind
}

async function show(dir = null) {
  const stack = stacks[tab];
  const entry = stack[stack.length - 1];
  renderNav();
  syncBackButton();
  if (!entry.el) {
    const generation = entry.generation = (entry.generation || 0) + 1;
    const skeleton = h(`<div class="view">${loader()}</div>`);
    transition(skeleton, dir);
    main.scrollTo(0, 0);
    try {
      const rendered = await VIEWS[entry.name].render(entry.params, navApi);
      if (!stack.includes(entry) || entry.generation !== generation) { rendered.dispose?.(); return; }
      entry.el = rendered;
    } catch (e) {
      if (entry.generation !== generation || !stack.includes(entry)) return;
      console.error(e);
      entry.el = errorView(() => { entry.el = null; show(); });
    }
    if (stacks[tab][stacks[tab].length - 1] !== entry) return; // user navigated away meanwhile
    if (stack.length > 1) addBackArrow(entry.el);
    if (skeleton.isConnected) {
      skeleton.replaceWith(entry.el);
      entry.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: EASE_IO });
    } else {
      transition(entry.el, null);
    }
  } else {
    entry.el.onShow?.();
    if (stack.length > 1) addBackArrow(entry.el);
    transition(entry.el, dir);
  }
  markPlaying(main);
  main.scrollTo(0, entry.scroll || 0);
}

function switchTab(next) {
  if (next === tab) {
    // tapping the active tab returns to its root
    if (stacks[tab].length > 1) { stacks[tab].splice(1).forEach((e) => e.el?.dispose?.()); webForget(); show('back'); }
    else main.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  stacks[tab][stacks[tab].length - 1].scroll = main.scrollTop;
  webForget();
  tab = next;
  haptic('select');
  show('tab');
}

/** Built once (and again on a language change); navigation only moves the `is-on` class. */
function renderNav(rebuild = false) {
  if (rebuild || !nav.firstChild) {
    nav.innerHTML = `<div class="brand nav__brand">${brandMark()}<span class="brand__name">Musique</span></div>` + TABS.map(([key, ic, label]) =>
      `<button class="nav__item" data-tab="${key}">${icon(ic)}<span>${esc(t(label))}</span></button>`).join('')
      + '<span class="nav__needle" aria-hidden="true"></span>';
  }
  nav.querySelectorAll('.nav__item').forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle('is-on', active);
    b.setAttribute('aria-current', active ? 'page' : 'false');
  });
  nav.style.setProperty('--tab', TABS.findIndex(([key]) => key === tab)); // the needle slides under the active tab
}

nav.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tab]');
  if (btn) switchTab(btn.dataset.tab);
});

const hasBackButton = !!tg?.BackButton && !!tg.isVersionAtLeast?.('6.1');

function syncBackButton() {
  if (!hasBackButton) return;
  if (isPlayerOpen() || stacks[tab].length > 1) tg.BackButton.show();
  else tg.BackButton.hide();
}

if (hasBackButton) tg.BackButton.onClick(() => {
  if (document.body.classList.contains('drive-open')) { document.dispatchEvent(new Event('drive-close')); return; } // the driving game goes first
  if (isPlayerOpen()) closePlayer();
  else navApi.back();
});
document.addEventListener('open-artist', (e) => {
  const top = stacks[tab][stacks[tab].length - 1];
  // leaving the player for an artist: its history entry becomes the artist's (no back-and-push race)
  const reuse = isPlayerOpen() && webNav && webStack[webStack.length - 1] === 'player';
  if (reuse) webStack[webStack.length - 1] = 'view';
  if (isPlayerOpen()) closePlayer();
  if (top.name === 'artist' && (top.params.id ? top.params.id === e.detail.id : top.params.name === e.detail.name)) {
    if (reuse) { webStack.pop(); ignorePops++; history.back(); }
    return;
  }
  navApi.push('artist', { ...e.detail }, { reuse });
});
document.addEventListener('player-open', (e) => {
  document.body.classList.toggle('player-open', e.detail);
  syncBackButton();
  if (e.detail) webPush('player');
  else if (!closingFromHistory && webNav && webStack[webStack.length - 1] === 'player') { // closed by its own arrow
    webStack.pop();
    ignorePops++;
    history.back();
  }
});

function errorView(retry) {
  const el = h(`<div class="view"><div class="empty">${icon('vinyl', 'empty__icon')}
    <div class="empty__title">${esc(t('toast_error'))}</div>
    <button class="btn btn--outline">${esc(t('retry'))}</button></div></div>`);
  el.querySelector('button').addEventListener('click', retry);
  return el;
}

// ---------- mini player ----------

function renderMini() {
  const tr = player.current;
  document.body.classList.toggle('has-mini', !!tr);
  if (!tr) { mini.innerHTML = ''; return; }
  if (mini.dataset.id !== tr.id) {
    mini.dataset.id = tr.id;
    mini.innerHTML = `<div class="mini__progress"></div>
      ${cover(tr.cover, 'mini__cover')}
      <div class="mini__meta"><div class="mini__title"><span class="marquee">${esc(tr.title)}</span></div><div class="mini__artist">${esc(tr.artist)}</div></div>
      <button class="icon-btn mini__like" data-mini-like aria-label="like"></button>
      <button class="icon-btn" data-mini-play aria-label="play"></button>
      <button class="icon-btn" data-mini-next aria-label="next">${icon('next')}</button>`;
    fitMarquee(mini.querySelector('.mini__title'));
  }
  const liked = likes.has(tr.id);
  const like = mini.querySelector('[data-mini-like]');
  if (like.dataset.on !== String(liked)) {
    like.dataset.on = String(liked);
    like.classList.toggle('is-on', liked);
    like.innerHTML = icon(liked ? 'heartFill' : 'heart');
  }
  mini.querySelector('[data-mini-play]').innerHTML = icon(player.playing ? 'pause' : 'play');
  mini.classList.toggle('is-loading', player.loading);
}

mini.addEventListener('click', (e) => {
  if (e.target.closest('[data-mini-play]')) { haptic('light'); deviceKey(player.playing ? 'pause' : 'play'); player.toggle(); return; }
  if (e.target.closest('[data-mini-like]')) {
    haptic('light');
    const track=player.current;
    if(!track)return;
    toggleLike(track).then((liked) => { document.dispatchEvent(new CustomEvent('likes-changed')); if(!liked) offerLikeUndo(track); }, () => toast(t('toast_error'), 'error'));
    renderMini();
    return;
  }
  if (e.target.closest('.mini__artist')) { openArtist(player.current); return; }
  if (e.target.closest('[data-mini-next]')) { haptic('light'); player.next(); return; }
  haptic('light');
  openPlayer();
});

// the phonograph plays only its own cylinders: anything else asks to change the player first
let cylinderIds = null;
export function cylinders() {
  return api.phonograph().then(({ tracks }) => { cylinderIds = new Set(tracks.map((tr) => tr.id)); return tracks; });
}
player.guard = (tracks, start) => {
  if (!phonoMode()) return true;
  if (!cylinderIds) { cylinders().catch(() => {}); return true; } // not known yet: no reason to refuse
  if (cylinderIds.has(tracks[start]?.id)) return true;
  confirmSheet({ title: t('phono_only_title'), text: t('phono_only_text'), action: t('phono_switch'), icon: 'pm_record' }).then((yes) => {
    if (!yes) return;
    updateSettings({ playerMode: 'record' });
    player.playQueue(tracks, start);
  });
  return false;
};

player.addEventListener('track', () => { renderMini(); markPlaying(main); });
document.addEventListener('likes-changed', renderMini);
const noiseOn = () => syncVinylNoise(player.playing && !player.loading);
player.addEventListener('state', () => { renderMini(); markPlaying(main); noiseOn(); });
player.addEventListener('time', () => {
  if (isPlayerOpen()) return; // the mini player is hidden under the full one
  const bar = mini.firstElementChild; // .mini__progress
  if (bar) bar.style.setProperty('--p', player.duration ? player.time / player.duration : 0);
});
const WHY = ['region', 'removed', 'age', 'youtube', 'notfound', 'busy'];
player.addEventListener('error', (e) => {
  if (!navigator.onLine) { toast(t('why_offline'), 'error'); return; }
  const reason = e.detail?.reason || ''; // the player has already asked the server why
  toast(t(reason === 'server' ? 'why_server' : WHY.includes(reason) ? 'why_' + reason : 'toast_unavailable'), 'error');
});
let busyShown = '';
player.addEventListener('busy', (e) => { // said once per track, while the player quietly asks again
  if (busyShown === e.detail.track.id) return;
  busyShown = e.detail.track.id;
  toast(t('player_busy'));
});
player.addEventListener('offline-miss', () => toast(t('offline_miss'), 'error'));
// the network went away: say once that what is saved keeps playing
addEventListener('offline', () => { if (settings.offlineLikes) toast(t('offline_now'), 'done'); });

// a cover that fails to load: a smaller size that always exists, otherwise the vinyl placeholder
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img.tagName !== 'IMG') return;
  if (img.src.includes('/hq720.jpg')) img.src = img.src.replace('/hq720.jpg', '/mqdefault.jpg');
  else if (img.src.includes('square250')) img.src = img.src.replace('square250', 'square100'); // Zaycev lacks some sizes
  else if (img.closest('.record__label')) img.remove(); // the label stays plain bordeaux
  else {
    // no picture at all: the vinyl placeholder instead of a broken-image icon or an empty square
    img.replaceWith(h(`<div class="${img.className} img-empty">${icon('vinyl')}</div>`));
  }
}, true);

// ---------- boot ----------

/** The record goes back into its sleeve and the launch screen fades away. */
function dismissBoot() {
  const boot = document.querySelector('.boot');
  if (!boot) return;
  boot.classList.add('is-done');
  setTimeout(() => boot.remove(), 1000);
}

function noServer() {
  dismissBoot();
  const el = h(`<div class="view"><div class="empty empty--full">${icon('vinyl', 'empty__icon')}
    <div class="empty__title">${esc(t('no_server_title'))}</div>
    <div class="empty__text">${esc(t('no_server_text'))}</div>
    <button class="btn btn--accent">${esc(t('retry'))}</button></div></div>`);
  el.querySelector('button').addEventListener('click', () => location.reload());
  main.replaceChildren(el);
  nav.hidden = true;
}

let shownLang = null, shownMode = null; // a new player brings other icons, texts and (the phonograph) its own shelf

onSettings(() => {
  applyTheme(); // CSS-only, no re-render needed
  noiseOn();
  if (settings.lang === shownLang && settings.playerMode === shownMode) return;
  shownLang = settings.lang;
  shownMode = settings.playerMode;
  setLang(settings.lang);
  setLook(settings.playerMode); // records, tapes or discs: icons, texts and pictures all change
  translatePlayer();
  renderNav(true);
  // re-render views in the new language (or with the new pictures), keeping navigation and the place on the screen
  const entry = stacks[tab][stacks[tab].length - 1];
  entry.scroll = main.scrollTop;
  Object.values(stacks).forEach((stack) => stack.forEach((e) => { e.generation=(e.generation||0)+1; e.el?.dispose?.(); e.el = null; }));
  show();
});

async function boot() {
  window.__musiqueStarted = true; // read by the load diagnostics in index.html
  try {
    tg?.expand(); // ready() is already called in index.html
    if (tg?.isVersionAtLeast?.('7.7')) tg.disableVerticalSwipes();
  } catch {}
  // the server round trips don't depend on the settings: start them before waiting for CloudStorage
  // (a slow VPN or a cold tunnel can miss the first /me attempt)
  const me = api.hasServer() ? api.me().catch(() => api.me()) : null;
  if (me) { me.catch(() => {}); api.preloadHome(); }
  await syncCloudSettings();
  shownLang = settings.lang;
  shownMode = settings.playerMode;
  setLang(settings.lang);
  setLook(settings.playerMode);
  applyTheme();
  tg?.onEvent?.('themeChanged', applyTheme);
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);
  initFullPlayer();
  initFx();
  renderNav();

  if (!me) return noServer();
  try {
    await me;
    document.body.classList.toggle('is-guest', api.isGuest());
    // the account's look and queue from the other devices: awaited a moment, so the first screen already has the right theme
    await Promise.race([initSync(), new Promise((resolve) => setTimeout(resolve, 1500))]);
    initOffline().then(() => loadLikes()).then(() => syncOffline(), () => {});
    loadHeard().catch(() => {});
  } catch {
    return noServer();
  }
  setTimeout(dismissBoot, 6000); // a slow first screen keeps its own small loader, not the launch screen
  const token = pendingTrack();
  const homeReady = show();
  if (!token) await homeReady;
  dismissBoot();
  if (token) {
    try {
      const track = await api.sharedTrack(token);
      player.playQueue([track]);
      if (player.current?.id === track.id) openPlayer();
    } catch (err) { toast(t(err.message === 'http-404' ? 'share_track_gone' : 'toast_error'), 'error'); }
    return;
  }
  const shared = pendingToken(); // opened from a shared playlist's link
  if (shared) offerShared(shared);
  maybeShowStories().then(() => setTimeout(maybeShowSupport, 4000)); // the intro, once, for someone who has never used Musique; after two weeks, the support page, once
}

boot();
