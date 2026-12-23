import { player } from './player.js';
import { t } from './i18n.js';
import { esc, h, icon, toast } from './ui.js';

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

export function playRelease(track, state, openPlayer) {
  const dock = h(`<div class="music-release">
    <iframe title="${esc(track.artist + ' — ' + track.title)}" referrerpolicy="strict-origin-when-cross-origin"
      allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>
    <div class="music-release__keys">
      <button class="icon-btn" data-close aria-label="${esc(t('close'))}">${icon('close')}</button>
      <button class="icon-btn" data-expand aria-label="${esc(t('settings_player'))}">${icon('down')}</button>
      <button class="icon-btn" data-previous aria-label="${esc(t('control_previous'))}">${icon('prev')}</button>
    </div></div>`);
  dock.querySelector('[data-close]').onclick = () => player.closeRelease();
  dock.querySelector('[data-expand]').onclick = openPlayer;
  dock.querySelector('[data-previous]').onclick = () => player.prev();
  const frame = dock.querySelector('iframe');
  frame.src = 'https://www.youtube-nocookie.com/embed/' + track.id + '?playsinline=1&enablejsapi=1&origin=' +
    encodeURIComponent(location.origin) + '&start=' + Math.max(0, Math.floor(state.time)) + '&rel=0';
  document.body.append(dock);
  // Moving a live iframe between DOM parents reloads it. Align it with the deck in place.
  const stage = document.querySelector('.fp__stage');
  const layout = () => {
    dock.removeAttribute('style');
    if (!document.body.classList.contains('player-open')) return;
    const width = Math.min(stage.clientWidth, 640);
    const height = Math.min(stage.clientHeight, Math.max(200, width * 9 / 16));
    dock.style.cssText = `left:${stage.offsetLeft + (stage.clientWidth - width) / 2}px;top:${stage.offsetTop + (stage.clientHeight - height) / 2}px;width:${width}px;height:${height}px`;
  };
  const observer = new ResizeObserver(layout);
  observer.observe(stage);
  document.addEventListener('player-open', layout);
  layout();
  let yt, timer, buffering, pendingSeek, ready = false;
  const active = () => dock.isConnected && player.release === state;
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
      observer.disconnect();
      document.removeEventListener('player-open', layout);
      dock.remove();
      yt?.destroy();
    },
  };
}
