import { api } from '../api.js';
import { t } from '../i18n.js';
import { viewScope } from '../lifecycle.js';
import { player } from '../player.js';
import { countries, setCabinet, tvArt } from '../podcast-tv.js';
import { confirmSheet, esc, fmt, h, icon, loader, sheet, toast } from '../ui.js';

const speeds = [0.75, 1, 1.25, 1.5, 1.75, 2];
const storageKey = () => 'musique.podcasts.' + api.user?.id;
let library, media, episode, mini, visible, timer, deadline = 0, lastSaved = 0;
let status = '', retryTimer = 0, wantsPlayback = false;

function readLibrary() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(storageKey())); } catch {}
  return {
    country: countries.includes(saved?.country) ? saved.country : countries[0],
    speed: speeds.includes(saved?.speed) ? saved.speed : 1,
    shows: Array.isArray(saved?.shows) ? saved.shows : [],
    history: Array.isArray(saved?.history) ? saved.history : [],
  };
}

function save() {
  try { localStorage.setItem(storageKey(), JSON.stringify(library)); }
  catch { toast(t('pod_storage'), 'error'); }
}

const same = (a, b) => a.url === b.url && a.id === b.id;
const savedEpisode = (item) => library.history.find(row => same(row, item));
const watching = () => media?.tagName === 'VIDEO';
const duration = () => Number.isFinite(media?.duration) ? media.duration : episode?.duration || 0;
const position = () => media?.readyState && !media.error ? media.currentTime : episode?.time || 0;
function seek(seconds) {
  if (!episode) return;
  const target = Math.max(0, Math.min(seconds, duration() || seconds));
  episode.time = target;
  if (media?.readyState && !media.error) media.currentTime = target;
  updateTime();
}

function remember() {
  if (!media || !episode || !media.readyState || media.error) return;
  episode.time = media.ended ? 0 : Math.floor(media.currentTime);
  episode.duration = Math.floor(duration());
  library.history = [episode, ...library.history.filter(row => !same(row, episode))].slice(0, 100);
  lastSaved = Date.now();
  save();
}

// Playback belongs to the app, so navigating away never destroys the audio element or the timer.
function setTimer(minutes) {
  clearTimeout(timer);
  deadline = minutes ? Date.now() + minutes * 60000 : 0;
  if (deadline) timer = setTimeout(checkTimer, minutes * 60000);
  sync();
}

function checkTimer() {
  if (deadline && Date.now() >= deadline) {
    pauseMedia();
    setTimer(0);
  }
}

function lockScreen() {
  const session = navigator.mediaSession;
  if (!session) return;
  if (!episode) {
    player._mediaSession();
    if (player.current) player._updateMediaSession(player.current);
    else session.metadata = null;
    session.playbackState = player.playing ? 'playing' : player.current ? 'paused' : 'none';
    return;
  }
  if (window.MediaMetadata) session.metadata = new MediaMetadata({ title: episode.title, artist: episode.show });
  const actions = { play: playMedia, pause: pauseMedia, seekto: e => seek(e.seekTime),
    previoustrack: () => seek(position() - 15), nexttrack: () => seek(position() + 30) };
  for (const [key, fn] of Object.entries(actions)) {
    try { session.setActionHandler(key, fn); } catch {}
  }
}

function sync() {
  if (!mini) return;
  const playing = media && (!media.paused || (media.error && wantsPlayback));
  const label = t(playing ? 'pod_pause' : 'play');
  const showMini = !!episode && !visible;
  document.body.classList.toggle('pod-mini-on', showMini);
  mini.hidden = !showMini;
  if (episode) {
    mini.querySelector('strong').textContent = episode.title;
    mini.querySelector('small').textContent = t('podcasts') + ' · ' + episode.show;
    if (navigator.mediaSession) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  }
  for (const button of [mini, visible].filter(Boolean).map(el => el.querySelector('[data-pod-play]'))) {
    button.innerHTML = icon(playing ? 'pause' : 'play');
    button.setAttribute('aria-label', label);
  }
  if (!visible) return;
  const find = selector => visible.querySelector(selector);
  find('.pod-controls').hidden = !episode;
  find('.pod-glass').classList.toggle('is-playing', !!playing);
  find('.pod-glass').classList.toggle('has-episode', !!episode);
  find('.pod-glass').disabled = !episode;
  find('.pod-glass').setAttribute('aria-label', label);
  find('[data-pod-status]').textContent = status ? t(status) : '';
  find('[data-speed]').textContent = library.speed + '×';
  find('[data-sleep]').textContent = deadline ? fmt(Math.ceil((deadline - Date.now()) / 1000)) : t('sleep_menu_off');
  find('[data-background]').hidden = !episode?.video;
  find('[data-background]').textContent = t(watching() ? 'pod_background' : 'pod_watch');
  find('.pod-now').textContent = episode?.title || '';
  const cover = find('.pod-art');
  const source = !watching() && episode?.cover;
  if (source && /^https:\/\//i.test(source)) {
    if (cover.getAttribute('src') !== source) {
      cover.hidden = true;
      cover.onload = () => { cover.hidden = false; };
      cover.onerror = () => { cover.hidden = true; };
      cover.src = source;
    }
  } else {
    cover.hidden = true;
    cover.removeAttribute('src');
  }
  if (watching() && media.parentNode !== find('.pod-glass')) find('.pod-glass').append(media);
  updateTime();
}

function updateTime() {
  if (!visible || !episode) return;
  const range = visible.querySelector('[type=range]');
  range.max = duration();
  range.disabled = !media.readyState || !duration();
  range.value = position();
  const time = fmt(position()) + ' / ' + fmt(duration());
  range.setAttribute('aria-valuetext', time);
  visible.querySelector('output').textContent = time;
  if (deadline) visible.querySelector('[data-sleep]').textContent = fmt(Math.ceil((deadline - Date.now()) / 1000));
}

function release() {
  clearTimeout(retryTimer);
  if (!media) return;
  remember();
  const old = media;
  media = null;
  old.pause();
  old.removeAttribute('src');
  old.load();
  old.remove();
}

function stop() {
  if (!episode) return;
  release();
  episode = null;
  status = '';
  setTimer(0);
  lockScreen();
}

function pauseMedia() {
  wantsPlayback = false;
  clearTimeout(retryTimer);
  media?.pause();
  status = '';
  sync();
}

function playMedia() {
  if (media?.error) { start(episode, watching()); return; }
  wantsPlayback = true;
  if (player.playing) player.toggle();
  const current = media;
  current.play().catch(error => {
    if (media !== current || error.name === 'AbortError' || current.error?.code === 2) return;
    wantsPlayback = false;
    status = 'pod_error';
    sync();
  });
}

function toggle() {
  if (!media) return;
  if (media.error ? !wantsPlayback : media.paused) playMedia();
  else pauseMedia();
}

// Keep one visible iframe mounted across tab changes. Moving an iframe reloads it on iOS.
let youtube, observer, compact = false, layoutFrame = 0;
function positionVideo() {
  if (!youtube) return;
  if (youtube.classList.contains('is-release')) { youtube.classList.add('is-docked'); return; }
  const screen = visible?.querySelector('.pod-glass');
  const box = screen?.getBoundingClientRect();
  // Fit a full rectangle inside the rounded glass. Never clip YouTube controls.
  const inset = 4;
  const docked = compact || !box || box.top < 0 || box.bottom > innerHeight ||
    Math.min(box.width, box.height) < 200 + 2 * inset;
  youtube.classList.toggle('is-docked', docked);
  if (!docked) {
    youtube.style.cssText = `left:${box.left + inset}px;top:${box.top + inset}px;width:${box.width - 2*inset}px;height:${box.height - 2*inset}px`;
  } else youtube.removeAttribute('style');
}

function scheduleVideo() {
  if (!layoutFrame && youtube) layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; positionVideo(); });
}

function attachVideo(root) {
  observer.disconnect();
  root.classList.add('has-youtube');
  observer.observe(root.querySelector('.pod-glass'));
  scheduleVideo();
}

function closeVideo() {
  if (youtube?.classList.contains('is-release')) player.closeRelease();
  else removeVideo();
}

function removeVideo() {
  if (!youtube) return;
  observer.disconnect();
  document.removeEventListener('scroll', scheduleVideo, true);
  window.removeEventListener('resize', scheduleVideo);
  visible?.classList.remove('has-youtube');
  visible?.querySelector('[data-rss-audio]')?.remove();
  youtube.remove();
  youtube = null;
}

// Only load the official SDK for a selected album track, never for a search.
let sdk;
function youtubeAPI() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!sdk) sdk = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    script.onerror = () => { sdk = null; script.remove(); reject(); };
    script.src = 'https://www.youtube.com/iframe_api';
    document.head.append(script);
  });
  return sdk;
}

let clearRecovery;
function showRecovery(track, restricted) {
  clearRecovery?.();
  const panel = h(`<div class="release-recovery" role="group" aria-label="${esc(track.title)}">
    <button data-retry>${esc(t('retry'))}</button>
    <button data-youtube>YouTube ↗</button>
    <button data-next aria-label="${esc(t('control_next'))}">${icon('next')}</button>
  </div>`);
  const open = () => {
    if (player.current !== track || !player.release) return;
    const seconds = Math.floor(player.time);
    const url = 'https://www.youtube.com/watch?v=' + encodeURIComponent(track.id) + (seconds > 0 ? '&t=' + seconds + 's' : '');
    const tg = window.Telegram?.WebApp;
    if (tg?.initData && tg.openLink) tg.openLink(url);
    else window.open(url, '_blank', 'noopener');
  };
  const retry = panel.querySelector('[data-retry]');
  const next = panel.querySelector('[data-next]');
  retry.onclick = () => player.toggle();
  panel.querySelector('[data-youtube]').onclick = open;
  next.onclick = () => player.next();
  const update = () => { next.disabled = player.queue.length < 2; };
  const controller = new AbortController();
  const options = { signal: controller.signal };
  clearRecovery = () => {
    controller.abort();
    panel.remove();
    clearRecovery = null;
  };
  player.addEventListener('track', clearRecovery, options);
  player.addEventListener('state', () => {
    if (player.current !== track || !player.release || player.playing) clearRecovery();
    else panel.hidden = !!player.release.controls;
  }, options);
  player.addEventListener('queue', update, options);
  update();
  document.body.append(panel);
  toast(t(restricted ? 'release_restricted' : 'release_error'), 'error', { label: 'YouTube', run: open });
}

export function playRelease(track, nav, state, openPlayer) {
  initPlayback(nav);
  watchVideo({ id: track.id, title: track.artist + ' — ' + track.title }, nav, state, openPlayer);
  const dock = youtube, frame = dock.querySelector('iframe');
  let yt, timer, buffering, pendingSeek, ready = false;
  const active = () => youtube === dock && player.release === state;
  const tick = () => {
    if (!active() || !ready) return;
    state.time = yt.getCurrentTime() || 0;
    state.duration = yt.getDuration();
    player._emit('time');
  };
  const failed = event => {
    if (!active()) return;
    player.closeRelease();
    const restricted = event?.data === 101 || event?.data === 150;
    if (event?.data === 5 && player.tryReviewed(() => showRecovery(track, false))) return;
    showRecovery(track, restricted);
  };
  const timeout = setTimeout(failed, 15000);
  const play = () => {
    if (!active() || document.hidden || !ready) return;
    const rect = frame.getBoundingClientRect();
    if (Math.min(rect.bottom, innerHeight) - Math.max(0, rect.top) > rect.height / 2) yt.playVideo();
  };
  youtubeAPI().then(YT => {
    if (!active()) return;
    yt = new YT.Player(frame, { events: {
      onReady() {
        if (!active()) return;
        clearTimeout(timeout);
        ready = true;
        if (pendingSeek != null) yt.seekTo(pendingSeek, true);
        play();
      },
      onStateChange({ data }) {
        if (!active() || !ready) return;
        clearInterval(timer);
        clearTimeout(buffering);
        if (data === 3) buffering = setTimeout(() => {
          if (active()) toast(t('release_wait'));
        }, 20000);
        if (data === 0 || data === 1 || data === 2) tick();
        if (data === 1) timer = setInterval(tick, 400);
        player.releaseState(state, data);
      },
      onAutoplayBlocked() {
        if (!active()) return;
        player.releaseState(state, 2);
        toast(t('release_tap'));
      },
      onError: failed,
    }});
  }).catch(failed);
  const hide = () => { if (document.hidden && active()) player.closeRelease(); };
  document.addEventListener('visibilitychange', hide);
  return {
    play,
    pause() { if (ready) yt.pauseVideo(); else player.closeRelease(); },
    seek(time) { if (ready) yt.seekTo(time, true); else pendingSeek = time; },
    destroy() {
      clearTimeout(timeout);
      clearInterval(timer);
      clearTimeout(buffering);
      document.removeEventListener('visibilitychange', hide);
      removeVideo();
      yt?.destroy();
    },
  };
}

function watchVideo(video, nav, music = false, openPlayer) {
  stop();
  closeVideo();
  if (player.playing) player.toggle();
  compact = false;
  youtube = h(`<div class="pod-youtube"><div class="pod-dock-bar">
    ${music ? `<button class="icon-btn" data-previous aria-label="${esc(t('control_previous'))}">${icon('prev')}</button>` : ''}
    <button class="link" data-expand>${esc(t(music ? 'settings_player' : 'pod_expand'))}</button>
    <button class="icon-btn" data-close aria-label="${esc(t(music ? 'close' : 'pod_stop'))}">${icon('close')}</button></div>
    <iframe title="${esc(video.title)}" referrerpolicy="strict-origin-when-cross-origin"
      allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe></div>`);
  if (music) {
    youtube.classList.add('is-release');
    youtube.querySelector('[data-previous]').onclick = () => player.prev();
  }
  youtube.querySelector('[data-close]').onclick = closeVideo;
  youtube.querySelector('[data-expand]').onclick = () => {
    if (music) return openPlayer();
    compact = false;
    if (!visible) nav.push('podcasts');
    else visible.querySelector('.pod-tv').scrollIntoView({block:'center'});
    scheduleVideo();
  };
  observer = new ResizeObserver(scheduleVideo);
  if (visible && !music) {
    attachVideo(visible);
    visible.querySelector('[data-yt-title]').textContent = video.title;
    visible.querySelector('.pod-tv').scrollIntoView({block:'center', behavior:'instant'});
  }
  positionVideo();
  youtube.querySelector('iframe').src = 'https://www.youtube-nocookie.com/embed/' + video.id + '?playsinline=1' +
    (music ? '&enablejsapi=1&origin=' + encodeURIComponent(location.origin) +
      '&start=' + Math.max(0, Math.floor(music.time)) : '&autoplay=1') + '&rel=0';
  document.body.append(youtube);
  document.addEventListener('scroll', scheduleVideo, true);
  window.addEventListener('resize', scheduleVideo);
}

function start(item, video = !!item.video, play = true, retries = 0) {
  const src = video ? item.video : item.audio || item.video;
  if (!/^https:\/\//i.test(src)) { toast(t('pod_bad_feed'), 'error'); return; }
  closeVideo();
  release();
  episode = { ...item, time: item === episode ? item.time : savedEpisode(item)?.time ?? item.time ?? 0 };
  const current = media = document.createElement(video ? 'video' : 'audio');
  wantsPlayback = play;
  current.playsInline = true;
  current.preload = 'metadata';
  const on = (name, fn) => current.addEventListener(name, () => { if (current === media) fn(); });
  on('loadedmetadata', () => { if (episode.time) seek(episode.time); else updateTime(); });
  on('playing', () => { status = ''; remember(); sync(); });
  on('pause', () => { remember(); sync(); });
  on('ended', () => { remember(); setTimer(0); });
  on('waiting', () => { status = 'pod_buffering'; sync(); });
  on('error', () => {
    if (current.error?.code === 2 && wantsPlayback && retries < 2) {
      episode.time = current.currentTime || episode.time;
      status = 'pod_buffering';
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (media === current) start(episode, video, true, retries + 1);
      }, retries ? 4500 : 1500);
    } else if (wantsPlayback) { wantsPlayback = false; status = 'pod_error'; }
    sync();
  });
  on('timeupdate', () => {
    checkTimer();
    if (Date.now() - lastSaved >= 5000) remember();
    updateTime();
  });
  current.src = src;
  current.defaultPlaybackRate = current.playbackRate = library.speed;
  status = play ? 'pod_buffering' : '';
  lockScreen();
  sync();
  if (play) playMedia();
}

function initPlayback(nav) {
  if (mini) return;
  library = readLibrary();
  mini = h(`<div class="mini pod-mini" hidden>
    <button class="mini__meta" data-open><strong class="mini__title"></strong><small class="mini__artist"></small></button>
    <button class="icon-btn" data-pod-play></button>
    <button class="icon-btn" data-stop aria-label="${esc(t('pod_stop'))}">${icon('close')}</button></div>`);
  mini.querySelector('[data-open]').onclick = () => nav.push('podcasts');
  mini.querySelector('[data-pod-play]').onclick = toggle;
  mini.querySelector('[data-stop]').onclick = stop;
  document.body.append(mini);
  player.addEventListener('state', () => { if (player.playing && !player.release) { stop(); closeVideo(); } });
  window.addEventListener('pagehide', remember);
  document.addEventListener('visibilitychange', () => { if (document.hidden) remember(); checkTimer(); });
}

function paintTV(root) {
  setCabinet(root, library.country);
  if (youtube) scheduleVideo();
  root.querySelector('[data-country-name]').textContent = t('country_' + library.country);
}

async function chooseTV(root) {
  const content = h(`<div class="pod-choices">${countries.map(country =>
    `<button data-tv="${country}" aria-pressed="${country === library.country}">${tvArt(country)}${esc(t('country_' + country))}</button>`
  ).join('')}</div>`);
  content.onclick = e => {
    const country = e.target.closest('[data-tv]')?.dataset.tv;
    if (!country) return;
    library.country = country;
    paintTV(root);
    save();
    content.closest('.sheet').close();
  };
  await sheet({ title: esc(t('pod_choose')), content });
}

function controls(root) {
  root.querySelector('[data-yt-stop]').onclick = closeVideo;
  root.querySelector('[data-dock]').onclick = () => { compact = true; positionVideo(); };
  root.querySelector('[data-choose]').onclick = () => chooseTV(root);
  root.querySelector('[data-pod-play]').onclick = root.querySelector('.pod-glass').onclick = toggle;
  root.querySelector('[data-stop]').onclick = stop;
  root.querySelector('[data-back]').onclick = () => seek(position() - 15);
  root.querySelector('[data-forward]').onclick = () => seek(position() + 30);
  root.querySelector('[type=range]').oninput = e => seek(Number(e.target.value));
  root.querySelector('[data-background]').onclick = () => start(episode, !watching(), !media.paused);
  root.querySelector('[data-speed]').onclick = async () => {
    const index = await sheet({ title: esc(t('pod_speed')), items: speeds.map(n => ({
      label: n + '×', icon: n === library.speed ? 'check' : 'speed',
    })) });
    if (index === null || !media) return;
    media.playbackRate = library.speed = speeds[index];
    save();
    sync();
  };
  root.querySelector('[data-sleep]').onclick = async () => {
    const times = [15, 30, 45, 60, 0];
    const index = await sheet({ title: esc(t('sleep_menu_off')), items: times.map(n => ({
      label: n ? t('sleep_min', { n }) : t('sleep_off'), icon: n ? 'moon' : 'close',
    })) });
    if (index !== null && media) setTimer(times[index]);
  };
}

function receiver() {
  const colors = ['#e7dfcb', '#cebd63', '#6ab7b9', '#72945a', '#a46e85', '#b54c3b', '#365271'];
  return `<div class="pod-player">
    <div class="pod-tv">
      <div class="pod-cabinet"></div>
      <button class="pod-glass" disabled>
        <svg viewBox="0 0 210 140" aria-hidden="true" preserveAspectRatio="xMidYMid slice">
          <rect width="210" height="140" fill="#1d2d2c"/>
          <g class="pod-card">
            ${colors.map((c, i) => `<rect x="${i * 30}" width="30" height="106" fill="${c}"/>`).join('')}
            <circle cx="105" cy="70" r="53" stroke="#f0e9d4" stroke-width="1.5" fill="none"/>
            <path d="M105 14v112M49 70h112" stroke="#f0e9d4"/>
            <rect x="54" y="54" width="102" height="32" rx="2" fill="#21292c"/>
            <text x="105" y="76" text-anchor="middle" font-family="Georgia, serif" font-size="19" fill="#f0e9d4">Musique</text>
          </g>
          <g class="pod-wave">${Array.from({length: 31}, (_, i) => {
            const height = 10 + Math.round(68 * Math.abs(Math.sin(i * 2.51) * Math.cos(i * .2)));
            return `<rect style="animation-delay:-${i * 117}ms" x="${14 + i * 6}" y="${70 - height / 2}" width="3" height="${height}" rx="1.5" fill="#c4e2b0"/>`;
          }).join('')}</g>
        </svg>
        <img class="pod-art" alt="" referrerpolicy="no-referrer" hidden>
      </button>
    </div>
    <button class="link" data-choose>${esc(t('pod_tv'))} · <b data-country-name></b>${icon('down')}</button>
    <div class="pod-yt-actions">
      <strong data-yt-title></strong>
      <button class="link" data-dock>${esc(t('pod_dock'))}</button>
      <button class="icon-btn" data-yt-stop aria-label="${esc(t('pod_stop'))}">${icon('close')}</button>
    </div>
    <div class="pod-controls" hidden>
      <div class="pod-caption"><h2 class="section__title pod-now"></h2>
        <button class="icon-btn" data-stop aria-label="${esc(t('pod_stop'))}">${icon('close')}</button></div>
      <div class="pod-time"><input type="range" min="0" step="1" value="0" aria-label="${esc(t('pod_seek'))}"><output></output></div>
      <div class="pod-actions">
        <button class="link" data-speed title="${esc(t('pod_speed'))}"></button>
        <button data-back aria-label="${esc(t('pod_back'))}">−15</button>
        <button class="icon-btn" data-pod-play></button>
        <button data-forward aria-label="${esc(t('pod_forward'))}">+30</button>
        <button class="link" data-sleep title="${esc(t('sleep_menu_off'))}"></button>
      </div>
      <button class="link" data-background></button>
      <div class="view__sub" role="status" data-pod-status></div>
    </div>
  </div>`;
}

export function render(_, nav) {
  initPlayback(nav);
  const root = h(`<div class="view podcasts">
    <header class="view__head"><h1 class="view__title">${esc(t('podcasts'))}</h1></header>
    <div class="pod-layout">${receiver()}
      <div class="pod-catalog">
        <form role="search">
          <label for="pod-q" class="section__title">${esc(t('pod_search_title'))}</label>
          <div class="pod-search"><input id="pod-q" class="field" type="search" required maxlength="2048" placeholder="${esc(t('pod_search'))}">
            <button class="icon-btn icon-btn--accent" aria-label="${esc(t('pod_search_title'))}">${icon('search')}</button></div>
        </form>
        <p class="view__sub">${esc(t('pod_intro'))}</p>
        <div class="segmented">${['nav_search', 'pod_subs', 'pod_history'].map((key, i) =>
          `<button data-page="${i}">${esc(t(key))}</button>`).join('')}</div>
        <p class="view__sub">${esc(t('pod_publisher'))}</p>
        <section class="pod-results" aria-live="polite"></section>
      </div>
    </div>
  </div>`);
  const scope = viewScope(root);
  const results = root.querySelector('.pod-results');
  const query = root.querySelector('[type=search]');
  let request, page = 1, feed, shows, videos;
  const hide = () => {
    if (visible !== root) return;
    if (youtube) {
      observer.disconnect();
      root.classList.remove('has-youtube');
      root.querySelector('[data-rss-audio]')?.remove();
    }
    visible = null;
    positionVideo();
    if (watching() && !media.paused && !media.error) start(episode, false);
    sync();
  };
  root.onHide = hide;
  scope.keep(() => { request?.abort(); hide(); });
  root.onShow = () => {
    visible = root;
    if (youtube && !youtube.classList.contains('is-release')) {
      compact = false;
      attachVideo(root);
      root.querySelector('[data-yt-title]').textContent = youtube.querySelector('iframe').title;
      requestAnimationFrame(() => {
        if (visible === root && youtube) root.querySelector('.pod-tv').scrollIntoView({block:'center'});
      });
    }
    paintTV(root);
    sync();
    display();
  };

  function message(key) {
    results.innerHTML = `<div class="empty empty--inline"><p class="empty__text">${esc(t(key))}</p></div>`;
  }

  function rows(items, episodes = false, limit = 20) {
    for (const item of items.slice(0, limit)) {
      const resume = episodes && savedEpisode(item)?.time;
      const sub = episodes ? [page === 2 ? item.show : '', t(item.video ? 'pod_video' : 'pod_audio'),
        item.duration ? fmt(item.duration) : '', resume ? t('pod_resume', { time: fmt(resume) }) : ''].filter(Boolean).join(' · ')
        : item.author || new URL(item.url).hostname;
      const button = h(`<button class="pod-row">${icon(episodes ? 'play' : 'mic')}
        <span><strong>${esc(item.title)}</strong><small>${esc(sub)}</small></span>${episodes ? '' : icon('right')}</button>`);
      button.onclick = () => {
        if (!episodes) { fetchResults(item.url, true); return; }
        start(item);
        root.querySelector('.pod-player').scrollIntoView({ block: 'nearest' });
        root.querySelector('[data-pod-play]').focus({ preventScroll: true });
      };
      results.append(button);
    }
    if (items.length > limit) {
      const next = h(`<button class="link">${esc(t('pod_more'))}</button>`);
      next.onclick = () => { next.remove(); rows(items.slice(limit), episodes); };
      results.append(next);
    }
  }

  function display() {
    root.querySelectorAll('[data-page]').forEach(button => {
      const on = Number(button.dataset.page) === page;
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-pressed', String(on));
    });
    if (request) return;
    results.replaceChildren();
    if (page === 1) return library.shows.length ? rows(library.shows) : message('pod_no_subs');
    if (page === 2) {
      if (!library.history.length) return message('pod_no_history');
      const clear = h(`<button class="link">${esc(t('clear_history'))}</button>`);
      clear.onclick = async () => {
        if (!await confirmSheet({ title: t('confirm_clear_history'), action: t('clear_history') })) return;
        stop();
        library.history = [];
        save();
        display();
      };
      results.append(clear);
      rows(library.history, true);
      return;
    }
    if (!feed) {
      for (const video of videos || []) {
        if (!/^[a-zA-Z0-9_-]{11}$/.test(video.id)) continue;
        const sub = [video.author, t('pod_youtube')].filter(Boolean).join(' · ');
        const link = h(`<button class="pod-row" data-yt-video>${icon('play')}
          <span><strong>${esc(video.title)}</strong><small>${esc(sub)}</small></span>${icon('right')}</button>`);
        link.onclick = async () => {
          watchVideo(video, nav);
          const current = youtube;
          const key = text => (text || '').trim().toLowerCase().replace(/\s+/g, ' ');
          const author = key(video.author);
          if (!author) return;
          const show = [...(shows || []), ...library.shows].find(s => key(s.author) === author);
          if (!show) return;
          try {
            const feed = await api.podcastFeed(show.url);
            if (youtube !== current || !visible || key(feed.author) !== author) return;
            const item = feed.episodes.find(e => e.audio && key(e.title) === key(video.title));
            if (!item) return;
            const offer = h(`<button class="link" data-rss-audio>RSS · ${esc(t('pod_background'))}</button>`);
            offer.onclick = () => start({ ...item, show: feed.title, url: show.url }, false);
            root.querySelector('.pod-yt-actions').after(offer);
          } catch { /* The optional publisher feed must not interrupt the video. */ }
        };
        results.append(link);
      }
      if (shows?.length) rows(shows);
      else if (shows && !videos?.length) message('search_nothing');
      return;
    }
    const current = feed;
    const following = () => library.shows.some(row => row.url === current.url);
    const header = h(`<div class="pod-heading"><h2 class="section__title">${esc(current.title)}</h2>
      <button class="btn btn--outline"></button></div>`);
    const follow = header.querySelector('button');
    const update = () => { follow.textContent = t(following() ? 'pod_unsubscribe' : 'pod_subscribe'); };
    follow.onclick = () => {
      if (following()) library.shows = library.shows.filter(row => row.url !== current.url);
      else library.shows.unshift({ title: current.title, url: current.url, author: current.author });
      save();
      update();
    };
    update();
    results.append(header);
    if (!current.episodes.length) results.append(h(`<p class="view__sub">${esc(t('pod_no_media'))}</p>`));
    else rows(current.episodes.map(item => ({ ...item, cover: item.cover || current.cover, url: current.url, show: current.title })), true);
  }

  async function fetchResults(value, isFeed) {
    request?.abort();
    const controller = request = new AbortController();
    page = 0;
    display();
    results.innerHTML = loader();
    try {
      if (!isFeed && value.length > 160) throw new Error('too long');
      if (isFeed) {
        const data = await api.podcastFeed(value, controller.signal);
        if (controller.signal.aborted) return;
        feed = { ...data, url: value };
      } else {
        const country = document.documentElement.lang === 'ru' ? 'RU' : 'US';
        const [directory, youtube] = await Promise.allSettled([
          api.podcastSearch(value, country, controller.signal),
          api.podcastVideos(value, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        feed = null;
        shows = directory.value?.shows || [];
        videos = youtube.value?.videos || [];
        if (!shows.length && !videos.length && (directory.status === 'rejected' || youtube.status === 'rejected')) {
          throw new Error('search unavailable');
        }
      }
      request = null;
      display();
    } catch (error) {
      if (controller.signal.aborted) return;
      request = null;
      message(isFeed && error.message === 'http-400' ? 'pod_bad_feed' : 'pod_failed');
      const retry = h(`<button class="btn btn--outline">${esc(t('retry'))}</button>`);
      retry.onclick = () => fetchResults(value, isFeed);
      results.append(retry);
    }
  }

  root.querySelector('form').onsubmit = e => {
    e.preventDefault();
    const value = query.value.trim();
    if (value) fetchResults(value, /^[a-z][a-z\d+.-]*:\/\//i.test(value));
  };
  root.querySelectorAll('[data-page]').forEach(button => {
    button.onclick = () => {
      request?.abort();
      request = null;
      page = Number(button.dataset.page);
      feed = null;
      display();
      if (!page && !shows) query.focus();
    };
  });
  controls(root);
  root.onShow();
  return root;
}
