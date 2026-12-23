import { api } from '../api.js';
import { viewScope } from '../lifecycle.js';
import { t } from '../i18n.js';
import { clearRecentSearches, pushRecentSearch, recentSearches, settings, updateSettings } from '../store.js';
import { artistRow, confirmSheet, esc, h, haptic, icon, loader, trackList } from '../ui.js';

const MODES = ['all', 'tracks', 'artists'];
const SUGGEST_DELAY = 200; // ms of quiet typing before asking the server: one request per pause, not per key
const suggestCache = new Map(); // query -> what the server suggested, so going back a letter is instant
let last = null; // { q, mode, tracks, more, artists }

const mode = () => (MODES.includes(settings.searchMode) ? settings.searchMode : 'all');
const isEmpty = (r) => !r.tracks.length && !r.more.length && !r.artists.length;

function section(title, content) {
  const s = h(`<section class="section"><div class="section__head"><h2 class="section__title">${esc(title)}</h2></div></section>`);
  s.append(content);
  return s;
}

// Keep provider queues independent. Never promote unrelated tracks from broad catalog searches.
const words = text => (text || '').toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu)?.join(' ') || '';
function preferred(track, query, first) {
  if (!/^(au|ov)\./.test(track.id)) return false;
  const artist = words(track.artist), title = words(track.title);
  if (!artist || !title) return false;
  if (first && words(first.title) === title && words(first.artist) === artist) {
    return Math.abs(first.duration - track.duration) <= Math.min(8, Math.max(3, first.duration * .03));
  }
  return [artist, title, artist + ' ' + title, title + ' ' + artist].includes(query);
}

function results(r) {
  const frag = document.createDocumentFragment();
  if (r.artists.length) {
    const list = h('<div class="artists"></div>');
    r.artists.forEach((a) => list.append(artistRow(a)));
    frag.append(r.mode === 'artists' ? list : section(t('search_artists'), list));
  }
  const query = words(r.q);
  const audio = r.more.filter(track => preferred(track, query, r.tracks[0]));
  const rest = r.more.filter(track => !audio.includes(track));
  if (audio.length) frag.append(section(t('search_audio'), trackList(audio)));
  if (r.tracks.length) frag.append(r.artists.length || audio.length ? section(t('search_tracks'), trackList(r.tracks)) : trackList(r.tracks));
  if (rest.length) frag.append(section(t('search_more'), trackList(rest)));
  return frag;
}

export async function render() {
  const root = h(`<div class="view">
    <header class="view__head"><h1 class="view__title">${esc(t('nav_search'))}</h1></header>
    <div class="searchbar">
      ${icon('search')}
      <input type="search" role="combobox" aria-label="${esc(t('search_placeholder'))}" aria-controls="search-suggestions" aria-autocomplete="list" aria-expanded="false" enterkeyhint="search" autocomplete="off" placeholder="${esc(t('search_placeholder'))}">
      <button class="icon-btn searchbar__clear" aria-label="clear" hidden>${icon('close')}</button>
    </div>
    <div class="suggest" id="search-suggestions" role="listbox" hidden></div>
    <div class="segmented search__modes" role="tablist">
      ${MODES.map((m) => `<button role="tab" data-mode="${m}">${esc(t('search_mode_' + m))}</button>`).join('')}
    </div>
    <div class="search__status" role="status" aria-live="polite"></div><div class="search__body"></div>
  </div>`);
  const input = root.querySelector('input');
  const scope = viewScope(root);
  const status = root.querySelector('.search__status');
  const clear = root.querySelector('.searchbar__clear');
  const body = root.querySelector('.search__body');
  const modes = root.querySelector('.search__modes');
  const suggestBox = root.querySelector('.suggest');
  let timer, seq = 0, inflight = null, suggestTimer = 0, suggestSeq = 0, suggestAbort = null;
  let activeSuggestion = -1;
  root.onHide = () => { clearTimeout(timer); hideSuggest(); inflight?.abort(); seq++; status.replaceChildren(); body.removeAttribute('aria-busy'); };
  scope.keep(() => root.onHide());
  const syncModes = () => modes.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('is-on', b.dataset.mode === mode());
    b.setAttribute('aria-selected', b.dataset.mode === mode());
  });
  syncModes();
  modes.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b || b.dataset.mode === mode()) return;
    haptic('select');
    updateSettings({ searchMode: b.dataset.mode });
    syncModes();
    if (input.value.trim()) run(input.value);
  });

  function showIdle() {
    const recent = recentSearches();
    body.innerHTML = '';
    if (!recent.length) {
      body.append(h(`<div class="empty">${icon('vinyl', 'empty__icon')}
        <div class="empty__title">${esc(t('search_hint'))}</div>
</div>`));
      return;
    }
    const head = h(`<div class="section__head"><h2 class="section__title">${esc(t('search_recent'))}</h2>
      <button class="link">${esc(t('search_clear'))}</button></div>`);
    head.querySelector('button').addEventListener('click', async () => {
      if (!await confirmSheet({ title: t('search_recent'), text: t('confirm_clear_search'), action: t('search_clear') })) return;
      clearRecentSearches();
      showIdle();
    });
    const chips = h('<div class="chips"></div>');
    recent.forEach((q) => {
      const chip = h(`<button class="chip">${esc(q)}</button>`);
      chip.addEventListener('click', () => { input.value = q; run(q, true); });
      chips.append(chip);
    });
    body.append(head, chips);
  }

  // ---------- completions as the user types: what they searched before, then what YouTube Music suggests ----------

  function hideSuggest() {
    clearTimeout(suggestTimer);
    suggestAbort?.abort();
    suggestSeq++;
    suggestBox.hidden = true;
    input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); activeSuggestion = -1;
    suggestBox.replaceChildren();
  }

  function showSuggest(q, fromServer = []) {
    const low = q.toLowerCase();
    const mine = recentSearches().filter((r) => r.toLowerCase().startsWith(low) && r.toLowerCase() !== low).slice(0, 3);
    const items = [...mine.map((text) => ({ text, past: true })),
      ...fromServer.filter((s) => s.toLowerCase() !== low && !mine.some((m) => m.toLowerCase() === s.toLowerCase())).map((text) => ({ text, past: false }))].slice(0, 8);
    activeSuggestion = -1; input.removeAttribute('aria-activedescendant');
    suggestBox.replaceChildren(...items.map(({ text, past }, i) => {
      const row = h(`<button class="suggest__item" role="option" aria-selected="false" id="suggestion-${i}" tabindex="-1">${icon(past ? 'clock' : 'search')}<span>${esc(text)}</span></button>`);
      // pointerdown, not click: the field loses focus first, and that would close the list under the finger
      row.addEventListener('pointerdown', (e) => e.preventDefault());
      row.addEventListener('click', () => {
        haptic('select');
        input.value = text;
        hideSuggest();
        input.blur();
        run(text, true);
      });
      return row;
    }));
    suggestBox.hidden = !items.length;
    input.setAttribute('aria-expanded', String(!!items.length));
  }

  function askSuggest() {
    const q = input.value.trim();
    clearTimeout(suggestTimer);
    if (!q || document.activeElement !== input) { hideSuggest(); return; }
    const known = suggestCache.get(q.toLowerCase());
    showSuggest(q, known || []); // what is already known appears at once
    if (known) return;
    suggestTimer = setTimeout(async () => {
      suggestAbort?.abort(); // a superseded query must not keep the server busy
      suggestAbort = new AbortController();
      const my = ++suggestSeq;
      try {
        const { suggestions = [] } = await api.suggest(q, suggestAbort.signal);
        suggestCache.set(q.toLowerCase(), suggestions);
        if (suggestCache.size > 200) suggestCache.delete(suggestCache.keys().next().value);
        if (my === suggestSeq && input.value.trim() === q && document.activeElement === input) showSuggest(q, suggestions);
      } catch { /* no suggestions is fine */ }
    }, SUGGEST_DELAY);
  }

  async function run(q, remember = false) {
    clearTimeout(timer); // A suggestion or mode selection supersedes the pending typed query.
    q = q.trim();
    clear.hidden = !q;
    if (!q) { seq++; inflight?.abort(); status.replaceChildren(); body.removeAttribute('aria-busy'); last = null; showIdle(); return; }
    const my = ++seq, m = mode();
    inflight?.abort(); // a superseded query must not keep the server busy
    inflight = new AbortController();
    status.textContent = t('search_loading');
    body.setAttribute('aria-busy', 'true');
    if (!body.children.length) body.innerHTML = loader();
    try {
      let response = await api.search(q, inflight.signal, m, true);
      if (my !== seq) return;
      // The completion popup covers the first results. Dismiss it when they
      // arrive, unless a keyboard selection or a newer query is in progress.
      if (activeSuggestion < 0 && input.value.trim() === q) hideSuggest();
      if (response.partial) {
        last = { q, mode: m, ...response };
        body.replaceChildren(results(last));
        response = await api.search(q, inflight.signal, m);
      }
      const { tracks = [], more = [], artists = [] } = response;
      if (my !== seq) return;
      status.replaceChildren(); body.removeAttribute('aria-busy');
      last = { q, mode: m, tracks, more, artists };
      if (remember) pushRecentSearch(q);
      body.innerHTML = '';
      body.append(isEmpty(last) ? h(`<div class="empty"><div class="empty__title">${esc(t('search_nothing'))}</div></div>`) : results(last));
    } catch (error) {
      if (my !== seq || error.name === 'AbortError') return;
      hideSuggest();
      body.removeAttribute('aria-busy');
      status.replaceChildren(h(`<span>${esc(t(navigator.onLine ? 'search_failed' : 'why_offline'))}</span>`));
      const retry = h(`<button class="link">${esc(t('retry'))}</button>`);
      retry.addEventListener('click', () => run(q, remember)); status.append(retry);
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    ++seq;
    inflight?.abort();
    timer = setTimeout(() => run(input.value), 350);
    askSuggest();
  });
  input.addEventListener('focus', askSuggest);
  input.addEventListener('keydown', (e) => {
    const rows = [...suggestBox.querySelectorAll('[role="option"]')];
    if (['ArrowDown', 'ArrowUp'].includes(e.key) && rows.length && !suggestBox.hidden) {
      e.preventDefault(); activeSuggestion = (activeSuggestion + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      rows.forEach((row, i) => row.setAttribute('aria-selected', String(i === activeSuggestion)));
      input.setAttribute('aria-activedescendant', rows[activeSuggestion].id); rows[activeSuggestion].scrollIntoView({ block: 'nearest' }); return;
    }
    if (e.key === 'Escape') { hideSuggest(); return; }
    if (e.key === 'Enter' && activeSuggestion >= 0 && rows[activeSuggestion]) { e.preventDefault(); rows[activeSuggestion].click(); return; }
    if (e.key === 'Enter') { hideSuggest(); run(input.value, true); input.blur(); }
  });
  input.addEventListener('blur', () => {
    hideSuggest();
    if (input.value.trim() && last && !isEmpty(last)) pushRecentSearch(input.value.trim());
  });
  clear.addEventListener('click', () => { input.value = ''; hideSuggest(); run(''); input.focus(); });

  if (last && last.mode === mode()) {
    input.value = last.q;
    clear.hidden = false;
    body.append(isEmpty(last) ? h(`<div class="empty"><div class="empty__title">${esc(t('search_nothing'))}</div></div>`) : results(last));
  } else if (last) {
    input.value = last.q;
    run(last.q);
  } else {
    showIdle();
  }
  root.onShow = () => { if (!input.value) setTimeout(() => input.focus(), 100); };
  return root;
}
