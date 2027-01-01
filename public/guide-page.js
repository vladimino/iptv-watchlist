'use strict';
// ADR 0284 decisions 4 to 6, amended by ADR 0288: the «Программа» section. The window index of shows is read as a whole, the browser orders, filters,
// counts and pages it, one channel at a time, and card facts are read by `film.id` for the cards of the view only. No server cursor, no polling. Rendering of one card belongs to app.js.
const GuideModel = (() => {
  const ARCHIVE_MS = 72 * 3600000, REFRESH_MS = 600000, PAGE = 24, VIEW_MAX = 240;
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  // The total order of decision 4: (start, channelId, filmId). It also orders a Show key that is no longer in the list.
  const compare = (a, b) => a.start - b.start || cmp(String(a.channelId), String(b.channelId)) || cmp(String(a.filmId), String(b.filmId));
  const keyOf = show => ({start: show.start, channelId: show.channelId, filmId: show.filmId});
  const idOf = show => show.start + '|' + show.channelId + '|' + show.filmId;

  const fact = value => value === 1 || value === 0 ? value : null;
  // ADR 0288: «В Watchlist» and «Просмотрено», each 'all' | 'yes' | 'no'. An unknown fact (null) matches «Все» only; a fact the index does not
  // report as 'ok' cannot filter, so its choice counts as «Все».
  function effective(filters, facts) {
    const pick = name => facts?.[name] === 'ok' && (filters?.[name] === 'yes' || filters?.[name] === 'no') ? filters[name] : 'all';
    return {watchlist: pick('watchlist'), watched: pick('watched')};
  }
  function matching(shows, filters, facts) {
    const chosen = Object.entries(effective(filters, facts)).filter(([, value]) => value !== 'all');
    return chosen.length ? shows.filter(show => chosen.every(([name, value]) => show[name] === (value === 'yes' ? 1 : 0))) : shows;
  }
  // `flags` of a show: {basis, matchReason} for a `title_duration` match (ADR 0284 Amendment 1) and `correct: 1` on a show the owner can correct (ADR 0333); absent otherwise.
  function flatten(index) {
    const films = Array.isArray(index?.films) ? index.films : [], seen = new Set(), out = [];
    for (const channel of Array.isArray(index?.channels) ? index.channels : []) {
      for (const row of Array.isArray(channel.shows) ? channel.shows : []) {
        const [start, end, position, flags] = row, film = films[position];
        if (!Number.isFinite(start) || !film) continue;
        const show = {start: start * 1000, end: Number.isFinite(end) ? end * 1000 : null, filmId: String(film[0]), runtime: film[1] ?? null,
          channelId: String(channel.channelId), channelName: String(channel.name || channel.channelId), basis: flags?.basis ?? null, matchReason: flags?.matchReason ?? null,
          watchlist: fact(film[2]), watched: fact(film[3]), rare: fact(film[4]), correct: flags?.correct === 1};
        const id = idOf(show);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(show);
      }
    }
    return out.sort(compare);
  }
  // A show leaves at the exact millisecond the 72-hour catch-up ends.
  const alive = (shows, now) => shows.filter(show => show.start + ARCHIVE_MS > now);
  const byChannel = (shows, channelId) => channelId ? shows.filter(show => show.channelId === channelId) : shows;
  // The first position not before `key`.
  function lowerBound(list, key) {
    let low = 0, high = list.length;
    while (low < high) {const mid = (low + high) >> 1; if (compare(list[mid], key) < 0) low = mid + 1; else high = mid;}
    return low;
  }
  const viewOf = (list, from, to) => from < to ? {first: keyOf(list[from]), last: keyOf(list[to - 1])} : null;
  // The positions [from, to) of a view named by the Show keys of its ends.
  function range(list, view) {
    if (!view) return {from: 0, to: 0};
    const from = lowerBound(list, view.first);
    let to = lowerBound(list, view.last);
    if (to < list.length && compare(list[to], view.last) === 0) to++;
    return {from: Math.min(from, to), to};
  }
  const firstFuture = (list, now) => {const at = list.findIndex(show => show.start > now); return at < 0 ? list.length : at;};
  // AIR-1140: the show the feed opens at: the one on air, else the next one. `list.length` when neither is known.
  function focusAt(list, now) {
    const next = firstFuture(list, now), show = list[next - 1];
    const end = show && (show.end ?? (show.runtime > 0 ? show.start + show.runtime * 60000 : null));
    return end > now ? next - 1 : next;
  }
  // A page of archive before the show on air, then exactly one following show.
  const edge = (list, now) => Math.min(list.length, firstFuture(list, now) + 1);
  function initialView(list, now) {
    return viewOf(list, Math.max(0, focusAt(list, now) - PAGE), edge(list, now));
  }
  // The view follows the clock: it always ends at or after the next show.
  function reach(list, view, now) {
    const {from, to} = range(list, view), end = edge(list, now);
    return from < to && end > to && end - from <= VIEW_MAX ? viewOf(list, from, end) : view;
  }
  function extendLater(list, view) {
    const {from, to} = range(list, view), end = Math.min(list.length, to + PAGE);
    return viewOf(list, Math.max(from, end - VIEW_MAX), end);
  }
  function extendEarlier(list, view) {
    const {from, to} = range(list, view), start = Math.max(0, from - PAGE);
    return viewOf(list, start, Math.min(to, start + VIEW_MAX));
  }
  // The index or a filter replaced the list: keep as many shows before the anchor as the old view had. The new view ends at the new next show,
  // unless the reader had gone past the next one with «Более поздние»: then it ends where it ended. A missing anchor gives its place to the next show in order.
  function reanchor(oldList, view, anchor, newList, now) {
    const old = range(oldList, view);
    if (!newList.length) return {view: null, anchor: null};
    if (!anchor || old.to <= old.from) return {view: initialView(newList, now), anchor: null};
    const later = old.to > edge(oldList, now), end = edge(newList, now);
    const at = Math.min(Math.max(lowerBound(oldList, anchor), old.from), old.to - 1);
    const next = Math.min(lowerBound(newList, anchor), later ? newList.length - 1 : end - 1);
    const from = Math.max(0, next - (at - old.from));
    const kept = later ? range(newList, {first: keyOf(newList[from]), last: keyOf(oldList[old.to - 1])}).to : 0;
    return {view: viewOf(newList, from, Math.min(from + VIEW_MAX, Math.max(kept, end))), anchor: keyOf(newList[next])};
  }
  // The next show in order for a key that may be gone: the first one not before it, else the last one; -1 in an empty list.
  const nextAt = (list, key) => Math.min(lowerBound(list, key), list.length - 1);
  // A view kept from earlier (history state, or one the clock has emptied) is made to show something: when none of its shows is left, a page from
  // the next show in order; a missing anchor gives its place to the next show in order, which the view then includes.
  function settle(list, view, anchor, now) {
    if (!list.length) return {view, anchor: null};
    let {from, to} = range(list, view);
    if (!view) ({from, to} = range(list, initialView(list, now)));
    else if (from >= to) {from = Math.min(nextAt(list, view.first), Math.max(0, list.length - PAGE)); to = Math.min(list.length, from + PAGE);}
    if (!anchor) return {view: viewOf(list, from, to), anchor: null};
    const at = nextAt(list, anchor);
    return {view: viewOf(list, Math.min(from, at), Math.max(to, at + 1)), anchor: keyOf(list[at])};
  }
  return {effective, matching, REFRESH_MS, ARCHIVE_MS, PAGE, VIEW_MAX, nextAt, settle, compare, keyOf, idOf, flatten, alive, byChannel, range, focusAt, initialView, reach, extendLater, extendEarlier, reanchor};
})();

const GuidePage = (() => {
  const M = GuideModel;
  const HORIZON = 'Дальше суток в программе только фильмы из Watchlist: другие фильмы пока известны лишь на сутки после обновления программы';
  const PARTIAL = new Set(['replay_not_complete', 'reference_less_run', 'unbound_rows', 'stale_binding', 'identity_fanout', 'channel_catalog_unavailable']);
  const CATEGORY_KEY = 'guide.categories', CHANNEL_KEY = 'guide.channel', FILTER_KEY = 'guide.filters', ONLY_KEY = 'guide.anticipated', RARE_KEY = 'guide.rare', NONE = '';
  // ADR 0294: the owner's favourite channels.
  const FAVOURITES_URL = '/api/channel-favourites', FAVOURITES_CONTRACT = 'channel-favourites/1', FAVOURITES_TIMEOUT_MS = 10000;
  const LISTED = [['all', 'Все'], ['yes', 'В списке'], ['no', 'Не в списке']], SEEN = [['all', 'Все'], ['yes', 'Да'], ['no', 'Нет']];
  const FILTERS = [['watchlist', 'Watchlist', LISTED], ['watched', 'Просмотрено?', SEEN, 'f-line']];
  const escape = value => String(value).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const madrid = (ms, options) => new Intl.DateTimeFormat('ru', {timeZone: 'Europe/Madrid', ...options}).format(new Date(ms));
  const dayKey = ms => new Intl.DateTimeFormat('en-CA', {timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(ms));
  const capital = text => text.charAt(0).toLocaleUpperCase('ru') + text.slice(1);

  let root = null, hooks = null, active = false, channel = null, view = null;
  let index = null, shows = [], indexPromise = null, indexError = false, unavailable = false;
  const cards = new Map(), stale = new Map(), requested = new Set();
  // ADR 0285 amendment 1: the «Особо жду» filter, kept in the address as `anticipated=1`. It only narrows the shows of the index.
  let only = false;
  // ADR 0322: «Редкие гости», kept like it (`rare=1`): the shows of rare Films. The index answers it for the whole window.
  let rareOnly = false;
  let search = '', panelOpen = false, restore = null, noPast = false;
  // When the index was last asked for: a visible guide asks again after GuideModel.REFRESH_MS (ADR 0288).
  let readAt = 0;
  // True from opening the feed until the owner does something: each repaint then puts the show on air and the next one in view.
  let opening = false;
  // `filters` is the owner's choice; `picked` is true while the channel came from the storage or from the first category, not from the address.
  let filters = {watchlist: 'all', watched: 'all'}, picked = false, openSelected = false;
  const expanded = new Set();
  let scenarios = null, applying = 0;
  let timer = null, saveTimer = null, epochAsked = null, listening = false;
  // ADR 0333: the one press «Не тот фильм» that can still be undone, and the Film chosen after it: {show, title, requestId, state, press, undoId, focus, query, found, tmdb, choice, kept}.
  // `choice` is {key, named, title, requestId, press, undoId}, `named` the {filmId} or {tmdbId} sent; `kept` says why a Film the choice added stayed. No list of past answers.
  const CORRECTION_URL = '/api/airing-correction', PICK_MIN = 2, PICK_DELAY_MS = 300;
  let correction = null, pickTimer = null, pickTurn = 0;
  // ADR 0294: `favourites` is meaningful only while `favouritesState` is 'ready'. `choosing` is true while the default channel waits for the first answer.
  let favourites = new Set(), favouritesState = 'loading', favouritesTurn = 0, saving = false, saveFailed = null, choosing = false;

  const now = () => Date.now();
  // With the filter on and the list not read, nothing is known about the shows: neither all of them nor none.
  const listStatus = () => typeof anticipatedStatus !== 'function' ? 'unavailable' : anticipatedStatus();
  const rareKnown = () => index?.facts?.rare === 'ok';
  const gap = () => only && listStatus() !== 'ready' ? listStatus() : rareOnly && index && !rareKnown() ? 'rare' : null;
  const narrow = all => gap() ? [] : !only && !rareOnly ? all : all.filter(show => (!only || matchAnticipated(show.filmId)) && (!rareOnly || show.rare === 1));
  // Every show of the one channel of the view, and the ones the filters leave.
  const whole = () => channel ? M.byChannel(M.alive(shows, now()), channel) : [];
  const filtered = all => narrow(M.matching(all, filters, index?.facts));
  const list = () => filtered(whole());
  const stored = key => {try {return localStorage.getItem(key);} catch {return null;}};
  const store = (key, value) => {try {localStorage.setItem(key, value);} catch {}};
  function storedFilters() {
    try {return JSON.parse(stored(FILTER_KEY)) || {};} catch {return {};}
  }
  const $ = selector => root?.querySelector(selector);

  async function getJson(url, options) {
    const response = await fetch(url, {headers: {Accept: 'application/json'}, ...options});
    let body = null;
    try {body = await response.json();} catch {}
    if (!response.ok || !body) throw Object.assign(new Error('guide_read_failed'), {status: response.status, body});
    return body;
  }

  // One index request at a time; an answer replaces the index as a whole and keeps the view around the first visible card.
  function readIndex() {
    if (indexPromise) return indexPromise;
    const asked = channel;
    readAt = now();
    indexPromise = (async () => {
      try {
        const body = await getJson('/api/guide/index' + (asked ? '?channel=' + encodeURIComponent(asked) : ''));
        if (body.state === 'unavailable' || !Array.isArray(body.channels)) throw new Error('unavailable');
        apply(body);
        indexError = false;
        unavailable = false;
        return true;
      } catch {
        indexError = true;
        unavailable = !index;
        if (active) paint();
        return false;
      } finally {
        indexPromise = null;
        // The channel changed while this read was in flight: ask again when the answer cannot name the new one.
        if (active && !indexError && channel && channel !== asked && !whole().length) readIndex();
      }
    })();
    return indexPromise;
  }
  function apply(body) {
    const oldList = list(), position = active ? anchorCard() : null;
    index = body;
    shows = M.flatten(body);
    if (!active) return;
    chooseChannel();
    const nextList = list();
    let keep = null;
    if (restore) view = restore.view;
    else if (!opening && view && position) {
      const moved = M.reanchor(oldList, view, position.key, nextList, now());
      view = moved.view;
      keep = moved.anchor && {key: moved.anchor, top: position.top};
    } else view = M.initialView(nextList, now());
    paint(keep);
    readCards();
  }

  async function readCards() {
    if (!active || !index) return;
    const current = list(), {from, to} = M.range(current, view);
    const wanted = [...new Set(current.slice(from, to).map(show => show.filmId))].filter(id => !cards.has(id) && !requested.has(id));
    if (!wanted.length) return;
    const chunks = [];
    for (let i = 0; i < wanted.length; i += M.PAGE) chunks.push(wanted.slice(i, i + M.PAGE));
    wanted.forEach(id => requested.add(id));
    await Promise.all(chunks.map(async ids => {
      let body = null;
      try {body = await getJson('/api/guide/cards?' + ids.map(id => 'film=' + encodeURIComponent(id)).join('&'));} catch {}
      for (const id of ids) {
        requested.delete(id);
        // A failed read keeps the card the reader has, outside `cards`, so the next tick asks for it again.
        if (!body?.films?.[id] && stale.has(id)) continue;
        stale.delete(id);
        cards.set(id, body?.films?.[id] || {state: 'unavailable'});
      }
      if (active) paint();
      // Another publication than the one of the index: read it again, once per epoch; the card cache stays.
      if (body?.epoch != null && index && JSON.stringify(body.epoch) !== JSON.stringify(index.epoch) && JSON.stringify(body.epoch) !== epochAsked) {
        epochAsked = JSON.stringify(body.epoch);
        await readIndex();
      }
    }));
  }
  function dropCards() {
    for (const [id, card] of cards) stale.set(id, card);
    cards.clear();
  }
  async function refresh() {
    dropCards();
    if (await readIndex()) readCards();
  }

  const items = () => root ? [...root.querySelectorAll('.guide-item')] : [];
  function anchorCard() {
    const nodes = items();
    // A card still being read changes its height, so the first visible read card is preferred: cards prepended above it then cannot push it.
    const visible = nodes.filter(item => item.getBoundingClientRect().bottom > 0 && item.getBoundingClientRect().top < window.innerHeight);
    const node = visible.find(item => !item.querySelector('.guide-skeleton')) || visible[0] || nodes.find(item => item.getBoundingClientRect().bottom > 0) || nodes.at(-1);
    if (!node) return null;
    return {key: {start: Number(node.dataset.start), channelId: node.dataset.channelId, filmId: node.dataset.filmId}, top: node.getBoundingClientRect().top};
  }
  function place(anchor) {
    const nodes = items(), keys = nodes.map(item => ({start: Number(item.dataset.start), channelId: item.dataset.channelId, filmId: item.dataset.filmId}));
    const node = nodes[M.nextAt(keys, anchor.key)];
    if (node) window.scrollBy(0, node.getBoundingClientRect().top - anchor.top);
  }

  // The card the feed opens at: the show on air, else the next one, else the last.
  function nowCard() {
    const current = list(), {from} = M.range(current, view);
    return items()[Math.min(M.focusAt(current, now()), current.length - 1) - from] || null;
  }
  function atNowInView() {
    const box = nowCard()?.getBoundingClientRect();
    return !!box && box.bottom > 0 && box.top < window.innerHeight;
  }
  // AIR-1140: the end of the feed (the next show and «Более поздние») sits at the bottom of the screen with the archive above; the card on air
  // never goes under the top edge or the phone's sticky button. With little archive the page stays on top.
  function openAtNow() {
    const card = nowCard();
    if (!card) return;
    const toggle = $('.guide-toggle')?.getBoundingClientRect().height || 0;
    window.scrollBy(0, Math.min($('.guide-feed').getBoundingClientRect().bottom + 8 - window.innerHeight, card.getBoundingClientRect().top - toggle - 8));
  }

  // Keeps the nodes that did not change, so an opened synopsis and the focus survive a repaint.
  function reconcile(container, blocks) {
    const old = new Map([...container.children].map(node => [node.dataset.block, node]));
    let cursor = container.firstElementChild;
    for (const [key, html] of blocks) {
      let node = old.get(key);
      if (!node || node.guideHtml !== html) {
        const template = document.createElement('template');
        template.innerHTML = html;
        const fresh = template.content.firstElementChild;
        fresh.dataset.block = key;
        fresh.guideHtml = html;
        if (node) {if (cursor === node) cursor = fresh; node.replaceWith(fresh);}
        node = fresh;
      }
      old.delete(key);
      if (node === cursor) cursor = cursor.nextElementSibling;
      else container.insertBefore(node, cursor);
    }
    for (const node of old.values()) node.remove();
  }

  function channelInfo(id) {
    const listed = index?.channels.find(item => String(item.channelId) === id);
    if (listed) return {name: listed.name || id, known: true};
    const selected = index?.selected && String(index.selected.channelId) === id ? index.selected : null;
    return selected ? {name: selected.name || id, known: selected.known !== false} : {name: id, known: true};
  }

  function openCategories() {
    try {return JSON.parse(stored(CATEGORY_KEY)) || {};} catch {return {};}
  }
  // The channels of the index under their categories, in the order of the sidebar. A channel is listed while it has a show in the window.
  function groups() {
    const listed = new Set(M.alive(shows, now()).map(show => show.channelId));
    const categories = [...(index?.categories || [])].sort((a, b) => a.position - b.position), known = new Set(categories.map(item => String(item.key)));
    const map = new Map([...categories.map(item => [String(item.key), {name: item.name, channels: []}]), [NONE, {name: 'Без категории', channels: []}]]);
    for (const item of index?.channels || []) {
      const id = String(item.channelId);
      if (!listed.has(id) && id !== channel) continue;
      const category = item.category != null && known.has(String(item.category)) ? String(item.category) : NONE;
      map.get(category).channels.push({id, name: item.name || id});
    }
    const drawn = [...map].filter(([, group]) => group.channels.length);
    for (const [, group] of drawn) group.channels.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    return drawn;
  }
  const byName = (a, b) => a.name.localeCompare(b.name, 'ru');
  // The first favourite that the category lists: with a show the filters leave (any show while they cannot be counted).
  function firstFavourite() {
    if (favouritesState !== 'ready') return null;
    const all = M.alive(shows, now()), listed = new Set((gap() ? all : filtered(all)).map(show => show.channelId));
    return (index?.channels || []).map(item => ({id: String(item.channelId), name: item.name || String(item.channelId)}))
      .filter(item => favourites.has(item.id) && listed.has(item.id)).sort(byName)[0]?.id ?? null;
  }
  // The feed always shows one channel (ADR 0288): without one in the address it is the last chosen, else the first favourite (ADR 0294), else
  // the first of the first category. That default waits for the favourites to be read or to fail, so a slow read cannot change what is remembered.
  // The choice is written into the address, so it is a permanent link and travels to a Film page and back.
  function chooseChannel() {
    choosing = false;
    if (!index) return;
    const has = id => index.channels.some(item => String(item.channelId) === id);
    // The channel of a press stays while its «Отменить» is offered, also when that was its only show.
    if (!channel || picked && !has(channel) && correction?.show.channelId !== channel) {
      if (favouritesState === 'loading') {channel = null; choosing = true; return;}
      channel = firstFavourite() ?? groups()[0]?.[1].channels[0]?.id ?? null;
      if (!channel) return;
      address();
    }
    if (has(channel)) store(CHANNEL_KEY, channel);
  }

  // A favourites request that does not answer in time is aborted, its body included: the read is then unavailable, the write failed.
  async function bounded(run) {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), FAVOURITES_TIMEOUT_MS);
    try {return await run(controller.signal);} finally {clearTimeout(timeout);}
  }

  // ADR 0294 decision 8: read on page load, on return to a visible tab and after each write. Only the latest read may answer, and none that a
  // write has overtaken. Anything but the contract means unavailable, never «not a favourite».
  async function readFavourites() {
    const turn = ++favouritesTurn;
    let next = null;
    try {
      const body = await bounded(signal => getJson(FAVOURITES_URL, {signal}));
      if (body.contract === FAVOURITES_CONTRACT && Array.isArray(body.items) && body.items.every(item => typeof item?.channelId === 'string')) {
        next = new Set(body.items.map(item => item.channelId));
      }
    } catch {}
    if (turn !== favouritesTurn || saving) return;
    favourites = next || new Set();
    favouritesState = next ? 'ready' : 'unavailable';
    if (saveFailed && next && next.has(saveFailed.channelId) === saveFailed.favourite) saveFailed = null;
    onFavourites();
  }
  function onFavourites() {
    if (!active) return;
    if (choosing) {
      chooseChannel();
      view = restore ? restore.view : M.initialView(list(), now());
      paint();
      readCards();
    } else paint();
  }
  async function toggleFavourite() {
    if (saving || !channel) return;
    if (favouritesState !== 'ready') {
      if (favouritesState === 'unavailable') readFavourites();
      return;
    }
    const channelId = channel, favourite = !favourites.has(channelId);
    const set = on => {favourites = new Set(favourites); if (on) favourites.add(channelId); else favourites.delete(channelId);};
    saving = true;
    saveFailed = null;
    favouritesTurn++;
    set(favourite);
    paint();
    let saved = false;
    try {
      const response = await bounded(signal => fetch(FAVOURITES_URL, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({channelId, favourite}), signal}));
      saved = response.ok;
    } catch {}
    saving = false;
    if (!saved) {set(!favourite); saveFailed = {channelId, favourite};}
    if (active) paint();
    await readFavourites();
  }
  // The one control of the relation, beside the channel name. A channel the index cannot name has it only while it is a favourite, so it can
  // be removed.
  function paintStar(named) {
    const star = $('.guide-star'), note = $('.guide-star-note');
    const ready = favouritesState === 'ready', on = ready && favourites.has(channel);
    const shown = !!(channel && index && (named || on));
    star.hidden = !shown;
    const reason = ready ? '' : favouritesState === 'loading' ? 'Избранное загружается' : 'Избранное сейчас недоступно';
    star.textContent = on ? '★' : '☆';
    star.title = reason || (on ? 'Убрать из избранного' : 'В избранное');
    // A toggle keeps one name and says its state by aria-pressed; without a known state the name is the reason.
    star.setAttribute('aria-label', reason || 'Избранный канал');
    if (ready) star.setAttribute('aria-pressed', String(on)); else star.removeAttribute('aria-pressed');
    // aria-disabled, not disabled: a disabled button drops keyboard focus while its write is running.
    star.setAttribute('aria-disabled', String(!ready || saving));
    star.setAttribute('aria-busy', String(saving));
    const message = !shown ? '' : reason || (saveFailed?.channelId === channel ? 'Не удалось сохранить. Нажми на звезду ещё раз.' : '');
    note.textContent = message;
    note.hidden = !message;
  }

  function address() {
    if (window.location.pathname.replace(/\/+$/, '') !== '/guide') return;
    const url = new URL(window.location.href);
    if (channel) url.searchParams.set('channel', channel);
    if (only) url.searchParams.set('anticipated', '1');
    if (rareOnly) url.searchParams.set('rare', '1');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    hooks.addressed?.();
  }

  // The chevron is turned by the stylesheet from aria-expanded.
  const head = (attrs, open, name, count, current) => `<button type="button" class="guide-cat${current ? ' is-selected' : ''}" ${attrs} aria-expanded="${open}"${current ? ' aria-current="true"' : ''}><span class="guide-chevron" aria-hidden="true">▸</span><span>${escape(name)}</span><span class="guide-count">${count}</span></button>`;
  function paintChannels() {
    const counts = new Map(), counted = filtered(M.alive(shows, now()));
    for (const show of counted) counts.set(show.channelId, (counts.get(show.channelId) || 0) + 1);
    // Under «Особо жду» with an unread list nothing is counted.
    const count = value => gap() ? '—' : value;
    const all = groups(), saved = openCategories(), query = search.trim().toLocaleLowerCase('ru');
    // A channel without a show under the filters is left out, and so is a category left with none; the selected channel stays. An uncounted
    // list («—») hides nothing.
    const listedChannel = item => gap() || !index || item.id === channel || counts.get(item.id) > 0;
    const drawn = all.map(([key, group]) => [key, {...group, channels: group.channels.filter(listedChannel)}]).filter(([, group]) => group.channels.length);
    const selected = drawn.find(([, group]) => group.channels.some(item => item.id === channel))?.[0];
    // The category of the selected channel is open when the screen opens or the channel changes; after that the owner's choice holds.
    if (openSelected && selected !== undefined) {openSelected = false; saved[selected] = true; store(CATEGORY_KEY, JSON.stringify(saved));}
    const open = key => query ? true : saved[key] ?? key === selected;
    const button = (item, favourite) => `<button type="button" class="guide-ch" data-guide-channel="${escape(item.id)}"${favourite ? ' data-guide-in="favourites"' : ''} aria-pressed="${item.id === channel}"><span>${escape(item.name)}</span><span class="guide-count">${count(counts.get(item.id) || 0)}</span></button>`;
    const info = channel ? channelInfo(channel) : null;
    // The total under the filters: a header, not a control.
    let html = `<div class="guide-all"><span>Все каналы</span><span class="guide-count">${index ? count(counted.length) : ''}</span></div>`;
    // A permanent link to a channel without a show keeps the selection visible.
    if (channel && index && !index.channels.some(item => String(item.channelId) === channel)) html += button({id: channel, name: info.name});
    const match = item => !query || item.name.toLocaleLowerCase('ru').includes(query);
    const section = text => `<div class="guide-sec">${text}</div>`;
    const group = (key, name, channels, isOpen, current) => {
      const matches = channels.filter(match);
      if (!matches.length) return '';
      const total = channels.reduce((sum, item) => sum + (counts.get(item.id) || 0), 0);
      return `<div class="guide-group">${head(`data-guide-category="${escape(key)}"`, isOpen, name, count(total), current)}`
        + `${isOpen ? `<div class="guide-group-channels">${matches.map(item => button(item)).join('')}</div>` : ''}</div>`;
    };
    // ADR 0294: «Избранное» repeats favourite channels first, in a block that does not collapse; they stay in their own categories and
    // «Все каналы» counts each show once.
    if (favouritesState === 'ready') {
      const chosen = all.flatMap(([, item]) => item.channels).filter(item => favourites.has(item.id) && listedChannel(item));
      // A selected favourite that the index does not list stays listed, so both of its rows agree.
      if (channel && index && favourites.has(channel) && !chosen.some(item => item.id === channel)) chosen.push({id: channel, name: info.name});
      const matches = chosen.sort(byName).filter(match);
      if (matches.length) html += section('<span aria-hidden="true">★ </span>Избранное')
        + `<div class="guide-fav" role="group" aria-label="Избранное">${matches.map(item => button(item, true)).join('')}</div>`;
    }
    const categories = drawn.map(([key, item]) => group(key, item.name, item.channels, open(key), key === selected)).join('');
    if (categories) html += section('Категории') + categories;
    const node = $('.guide-channels');
    if (node.guideHtml !== html) {
      const focused = node.contains(document.activeElement) ? document.activeElement : null;
      let selector = focused && ['data-guide-category', 'data-guide-channel'].map(name => focused.hasAttribute(name) ? `[${name}="${CSS.escape(focused.getAttribute(name))}"]` : null).find(Boolean);
      // A favourite has two rows: the focus stays in the one it was in.
      if (selector && focused.hasAttribute('data-guide-channel')) selector += focused.hasAttribute('data-guide-in') ? '[data-guide-in]' : ':not([data-guide-in])';
      node.innerHTML = html;
      node.guideHtml = html;
      if (selector) node.querySelector(selector)?.focus({preventScroll: true});
    }
    // The chosen channel stays named above the feed, whatever the tree shows.
    const title = $('.guide-channel-name');
    // Only a name the index holds: before it, and for an unknown channel, there is no heading rather than an internal id.
    const named = channel && index ? (index.channels.find(item => String(item.channelId) === channel)?.name
      || (String(index.selected?.channelId) === channel ? index.selected.name : '')) || '' : '';
    if (title.textContent !== named) title.textContent = named;
    title.hidden = !named;
    paintStar(named);
    paintFilters();
    const toggle = $('.guide-toggle');
    toggle.setAttribute('aria-expanded', String(panelOpen));
    toggle.querySelector('span').textContent = (channel ? info.name : 'Каналы') + (selectedCount() ? ` · выбрано: ${selectedCount()}` : '');
    $('.guide-side').dataset.open = String(panelOpen);
  }
  // A fact the index cannot report disables its filter; the owner's choice is kept for the next index.
  function paintFilters() {
    const chosen = M.effective(filters, index?.facts);
    for (const [name] of FILTERS) {
      const row = $(`[data-guide-filter="${name}"]`), usable = index?.facts?.[name] === 'ok';
      row.querySelector('.guide-filter-note').hidden = usable || !index;
      for (const button of row.querySelectorAll('button')) {
        button.disabled = !usable;
        button.setAttribute('aria-pressed', String(button.value === chosen[name]));
      }
    }
    paintAnticipatedFilter();
    paintRareFilter();
    FilterUI.paintReset($('[data-guide-reset]'), selectedCount());
    scenarios?.refresh();
  }
  // The filters the owner has chosen, available or not; the channel is not one of them.
  const selectedCount = () => Object.values(filters).filter(value => value === 'yes' || value === 'no').length + (only ? 1 : 0) + (rareOnly ? 1 : 0);
  // ADR 0285 amendment 1: an unread list disables the filter; a filter named by the address stays on and can be left.
  function paintAnticipatedFilter() {
    const row = $('[data-guide-filter="anticipated"]'), status = listStatus(), note = row.querySelector('.guide-filter-note');
    note.hidden = status === 'ready';
    note.textContent = status === 'loading' ? 'загружается…' : 'сейчас недоступно';
    const button = row.querySelector('button');
    button.disabled = status !== 'ready' && !only;
    FilterUI.paintSwitch(button, only);
  }
  // Offered only while the index answers rarity; a filter already on stays reachable so it can be turned off.
  function paintRareFilter() {
    const row = $('[data-guide-filter="rare"]');
    row.hidden = !rareOnly && !rareKnown();
    row.querySelector('.guide-filter-note').hidden = !index || rareKnown();
    FilterUI.paintSwitch(row.querySelector('button'), rareOnly);
  }
  // The availability window of the loaded index, as the main page words it: the 72-hour catch-up and the last show the index really holds.
  function paintWindow() {
    const node = $('.guide-window');
    let text = '';
    if (index?.window) {
      const time = now(), stamp = ms => madrid(ms, {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
      const last = shows.reduce((max, show) => Math.max(max, show.start), 0), until = Math.min(last, index.window.toMs);
      text = `Архив с ${stamp(Math.max(index.window.fromMs, time - M.ARCHIVE_MS))}` + (until > time ? ` · Программа до ${stamp(until)}` : ' · расписание дальше неизвестно');
    }
    if (node.textContent !== text) node.textContent = text;
  }

  async function postCorrection(body) {
    try {
      const response = await fetch(CORRECTION_URL, {method: 'POST', headers: {'Content-Type': 'application/json', Accept: 'application/json'}, body: JSON.stringify(body)});
      const answer = await response.json();
      return response.ok && Number.isInteger(answer.press) ? {press: answer.press, film: answer.film} : {code: answer.code || 'failed'};
    } catch {return {code: 'failed'};}
  }
  // A read started before the press does not show it.
  async function reread() {
    if (indexPromise) await indexPromise;
    if (await readIndex()) readCards();
  }
  // A repeat keeps the request id, so it appends nothing when the first one did arrive.
  async function detach(press) {
    correction = press;
    press.state = 'sending';
    paint();
    const answer = await postCorrection({action: 'detach', requestId: press.requestId, channelId: press.show.channelId, startMs: press.show.start, filmId: press.show.filmId});
    if (correction !== press) return reread();
    press.state = answer.press ? 'done' : answer.code === 'airing_gone' ? 'gone' : 'failed';
    press.press = answer.press;
    press.focus = true;
    paint();
    if (press.state !== 'failed') await reread();
  }
  async function undo(press) {
    press.state = 'undoing';
    press.undoId ??= crypto.randomUUID();
    paint();
    const answer = await postCorrection({action: 'undo', requestId: press.undoId, press: press.press});
    if (correction === press) {
      if (answer.press) correction = null;
      else {press.state = STALE.has(answer.code) ? 'stale' : 'undo_failed'; press.focus = true;}
      paint();
    }
    if (answer.press || STALE.has(answer.code)) await reread();
  }
  // The catalogue title search of the choice; an answer to an older query is dropped.
  async function searchFilms(press) {
    const turn = ++pickTurn, query = press.query.trim();
    let found;
    try {
      const response = await fetch(CORRECTION_URL + '/films?q=' + encodeURIComponent(query), {headers: {Accept: 'application/json'}});
      const answer = await response.json();
      found = response.ok && Array.isArray(answer.films) ? {films: answer.films, more: !!answer.more} : {failed: true};
    } catch {found = {failed: true};}
    if (turn !== pickTurn || correction !== press) return;
    press.found = found;
    dress();
  }
  // TMDB is asked only on the owner's button, for the title typed now.
  async function searchTmdb(press) {
    const turn = pickTurn, query = press.query.trim();
    if (query.length < PICK_MIN || press.tmdb?.searching) return;
    press.tmdb = {searching: true};
    dress();
    let found;
    try {
      const response = await fetch(CORRECTION_URL + '/tmdb', {method: 'POST', headers: {'Content-Type': 'application/json', Accept: 'application/json'}, body: JSON.stringify({query})});
      const answer = await response.json();
      found = response.ok && Array.isArray(answer.movies) ? {movies: answer.movies, more: !!answer.more} : {failed: true};
    } catch {found = {failed: true};}
    if (turn !== pickTurn || correction !== press) return;
    press.tmdb = found;
    dress();
  }
  function type(press, value) {
    press.query = value;
    press.error = null;
    press.tmdb = null;
    clearTimeout(pickTimer);
    pickTurn++;
    const enough = value.trim().length >= PICK_MIN;
    press.found = enough ? {searching: true} : null;
    if (enough) pickTimer = setTimeout(() => searchFilms(press), PICK_DELAY_MS);
    dress();
  }
  // The refusals that wrote nothing and leave the detach the newest press, so it can still be undone. After `STALE` it cannot; any other answer leaves the outcome unknown.
  const REFUSED = {film_not_offered: 'Этот фильм выбрать нельзя.', airing_gone: 'Программа уже изменилась: фильм не выбран.',
    repair_in_progress: 'Идёт восстановление истории эфиров: фильм не выбран.',
    film_removed: 'Этот фильм убран из каталога: сначала верните его.', film_excluded: 'Этот фильм исключён из каталога: добавить нельзя.',
    policy_excluded: 'Документальные фильмы и концерты не добавляются.', tmdb_retired: 'TMDB больше не использует этот фильм.',
    tmdb_not_found: 'Фильм не найден в TMDB.', tmdb_unavailable: 'TMDB не отвечает: фильм не выбран, попробуйте ещё раз.',
    writer_closed: 'Добавление фильмов сейчас недоступно.', removal_unavailable: 'Добавление фильмов сейчас недоступно.',
    catalogue_unread: 'Каталог сейчас не читается: фильм не выбран.', lease_held: 'Идёт поиск фильмов: нажмите ещё раз чуть позже.',
    admission_refused: 'Не удалось добавить фильм в каталог.', add_unstored: 'Не удалось добавить фильм: попробуйте ещё раз.',
    film_unresolved: 'Фильм не добавился до конца: нажмите на него ещё раз.'};
  const STALE = new Set(['press_superseded', 'press_undone', 'press_not_found']);
  // One tap, no confirmation. A repeat of the same Film keeps its request id, so it learns the outcome of a lost reply and appends nothing.
  async function choose(press, named, title) {
    if (press.state !== 'picking' && press.state !== 'choose_unknown') return;
    const key = named.filmId || 'tmdb:' + named.tmdbId;
    if (press.choice?.key !== key) press.choice = {key, named, title, requestId: crypto.randomUUID()};
    press.state = 'choosing';
    press.error = null;
    paint();
    const answer = await postCorrection({action: 'choose', requestId: press.choice.requestId, press: press.press, ...named});
    if (correction !== press) return reread();
    if (answer.press) {press.state = 'chosen'; press.choice.press = answer.press;}
    else if (REFUSED[answer.code]) {press.state = 'picking'; press.error = REFUSED[answer.code];}
    else press.state = STALE.has(answer.code) ? 'stale' : 'choose_unknown';
    press.focus = true;
    paint();
    if (press.state !== 'picking') await reread();
  }
  // Why the Film the choice added stayed in the catalogue; a passing cause is offered again with the same request.
  const KEPT = {other_answer: 'он выбран и для другого показа', refused: 'он уже используется (оценка, просмотр или список)', lease_held: 'идёт поиск фильмов', storage_unavailable: 'каталог сейчас не отвечает',
    unreadable: 'не удалось проверить, используется ли он', unavailable: 'удаление сейчас недоступно', changed: 'фильм изменился в этот момент', merged: 'его объединили с другим фильмом', absent: 'его нет в каталоге'};
  const PASSING = new Set(['lease_held', 'storage_unavailable', 'unreadable', 'unavailable', 'changed']);
  // Back to the detached airing: it can be given another Film, or the detach undone.
  async function unchoose(press) {
    press.state = 'unchoosing';
    press.choice.undoId ??= crypto.randomUUID();
    paint();
    const answer = await postCorrection({action: 'undo', requestId: press.choice.undoId, press: press.choice.press});
    if (correction === press) {
      if (answer.press) {
        const reason = answer.film?.reasons?.includes('unreadable') ? 'unreadable' : answer.film?.reason;
        press.kept = answer.film && !answer.film.removed ? {reason, retry: PASSING.has(reason) ? press.choice : null} : null;
        press.state = 'done'; press.choice = null;
      }
      else press.state = STALE.has(answer.code) ? 'stale' : 'unchoose_failed';
      press.focus = true;
      paint();
    }
    if (answer.press || STALE.has(answer.code)) await reread();
  }
  function pickResults() {
    const {found, error, query, tmdb} = correction, note = text => `<p class="guide-pick-note">${text}</p>`;
    const failed = error ? note(escape(error)) : '';
    if (!found) return failed + note('Введите название фильма');
    if (found.searching) return failed + note('Ищем…');
    const busy = correction.state === 'choosing' ? ' disabled' : '';
    const offer = (film, id, extra) => {
      const facts = [film.year, film.originalTitle !== film.title ? film.originalTitle : null, extra].filter(Boolean).join(' · ');
      return `<button type="button" class="guide-pick-film" ${id} data-title="${escape(film.year ? `${film.title} (${film.year})` : film.title)}"${busy}><b>${escape(film.title)}</b>${facts ? ` <span>${escape(facts)}</span>` : ''}</button>`;
    };
    const catalogue = found.failed ? note('Поиск не удался')
      : !found.films.length ? note(found.more ? 'Уточните название' : `В каталоге нет подходящего фильма по запросу «${escape(query.trim())}»`)
      : found.films.map(film => offer(film, `data-guide-film="${escape(film.filmId)}"`, film.adds ? 'будет добавлен' : null)).join('') + (found.more ? note('Показаны не все совпадения: уточните название') : '');
    const beyond = !tmdb ? `<button type="button" class="catalog-button" data-guide-tmdb${busy}>Искать в TMDB</button>`
      : tmdb.searching ? note('Ищем в TMDB…')
      : tmdb.failed ? note('TMDB не отвечает') + `<button type="button" class="catalog-button" data-guide-tmdb${busy}>Повторить поиск в TMDB</button>`
      : !tmdb.movies.length ? note('В TMDB такого фильма нет')
      : note('Из TMDB') + tmdb.movies.map(movie => offer(movie, `data-guide-tmdb-film="${escape(movie.tmdbId)}"`, null)).join('') + (tmdb.more ? note('Показаны не все совпадения: уточните название') : '');
    return failed + catalogue + beyond;
  }
  function correctionBlock() {
    if (!correction || correction.state === 'sending' || correction.show.channelId !== channel) return null;
    const {state, show, title, choice} = correction;
    const time = madrid(show.start, {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
    const of = `${time}${title ? ` от фильма «${title}»` : ''}`, to = choice?.title ? ` фильма «${choice.title}»` : ' выбранного фильма';
    const picking = state === 'picking' || state === 'choosing';
    const kept = state === 'done' && correction.kept ? correction.kept : null;
    const stayed = kept ? ` ${kept.reason === 'merged' || kept.reason === 'absent' ? 'Фильм не убран' : 'Фильм остался в каталоге'}: ${KEPT[kept.reason] || 'удалить не получилось'}.` : '';
    const text = {done: `Показ ${of} отвязан.${stayed}`, failed: `Не удалось отвязать показ ${of}.`, gone: 'Программа уже изменилась: показ не отвязан.',
      undoing: `Возвращаем показ ${of}…`, undo_failed: `Не удалось вернуть показ ${of}.`, picking: `Показ ${of} отвязан. Какой это фильм?`,
      choosing: `Привязываем показ ${time}…`, choose_unknown: `Не удалось узнать, выбран ли фильм${choice?.title ? ` «${choice.title}»` : ''} для показа ${time}.`, stale: `Программа уже изменилась: нажатие для показа ${time} отменить нельзя.`, chosen: `Показ ${time} теперь у${to}.`, unchoosing: `Отменяем выбор${to}…`, unchoose_failed: `Не удалось отменить выбор${to}.`}[state];
    const button = (name, label) => `<button type="button" class="catalog-button" ${name}>${label}</button>`;
    const actions = state === 'done' ? button('data-guide-pick', 'Выбрать фильм') + button('data-guide-undo', 'Отменить') + (kept?.retry ? button('data-guide-unadd', 'Убрать фильм из каталога') : '')
      : state === 'undo_failed' || state === 'picking' ? button('data-guide-undo', 'Отменить')
      : state === 'chosen' || state === 'unchoose_failed' ? button('data-guide-unchoose', 'Отменить')
      : state === 'failed' ? button('data-guide-resend', 'Повторить') : state === 'choose_unknown' ? button('data-guide-rechoose', 'Повторить') : '';
    const calm = ['done', 'undoing', 'picking', 'choosing', 'chosen', 'unchoosing'].includes(state);
    const picker = picking ? '<div class="guide-pick"><input type="search" class="guide-pick-input" data-guide-focus maxlength="100" autocomplete="off" placeholder="Название фильма" aria-label="Название правильного фильма"><div class="guide-pick-results" aria-live="polite"></div></div>' : '';
    return block('correction', `<div class="guide-note guide-correction${calm ? '' : ' guide-warning'}" role="status"><span>${escape(text)}</span>${actions ? `<div class="guide-correction-actions">${actions}</div>` : ''}${picker}</div>`);
  }

  const block = (key, html) => [key, html];
  function status() {
    const out = [], reasons = index?.reasons || [];
    if (indexError && index) out.push(block('stale', '<p class="guide-note guide-warning" role="status">Не удалось прочитать программу заново: данные могут быть устаревшими</p>'));
    if (reasons.includes('replay_not_complete')) out.push(block('updating', '<p class="guide-note guide-warning" role="status">Программа обновляется</p>'));
    if (partial()) out.push(block('partial', '<p class="guide-note guide-warning">Показаны не все фильмы</p>'));
    return out;
  }
  const partial = () => index?.state === 'partial' || (index?.reasons || []).some(reason => PARTIAL.has(reason));
  const note = (key, text) => block(key, `<p class="guide-note">${text}</p>`);

  const HEAD_NOTE = 'Дальше в прошлое записей нет: архив хранится 72 часа';
  const more = (key, name, text) => block(key, `<div class="guide-more"><button type="button" class="catalog-button" ${name}>${text}</button></div>`);
  function feedBlocks() {
    if (unavailable) return [block('failed', '<div class="guide-empty"><p>Программу сейчас прочитать не удалось</p><button type="button" class="catalog-button" data-guide-retry>Повторить</button></div>')];
    if (!index || choosing) return Array.from({length: 3}, (_, i) => block('skeleton' + i, '<div class="movie-card guide-skeleton" aria-hidden="true"></div>'));
    const current = list(), {from, to} = M.range(current, view), time = now();
    const blocks = status(), warning = hooks.warning?.();
    if (warning) blocks.push(block('warning', `<p class="guide-note guide-warning" role="alert">${escape(warning)}</p>`));
    let pressed = correctionBlock();
    // With no show to list, the press stands above the empty note.
    if (pressed && !current.length) blocks.push(pressed);
    if (channel && !whole().length && !channelInfo(channel).known) return [...blocks, block('empty', '<p class="guide-empty">Канал не найден</p>')];
    if (gap() === 'loading') return [...blocks, block('empty', '<p class="guide-empty" role="status">Загружаем «Особо жду»…</p>')];
    if (gap() === 'rare') return [...blocks, block('empty', '<div class="guide-empty" role="alert"><p>Фильтр «Редкие гости» сейчас недоступен. Это не пустая программа.</p><button type="button" class="catalog-button" data-guide-retry>Повторить</button></div>')];
    if (gap()) return [...blocks, block('empty', '<div class="guide-empty" role="alert"><p>Список «Особо жду» недоступен. Это не пустая программа.</p><button type="button" class="catalog-button" data-guide-anticipated-retry>Повторить</button></div>')];
    if (only && !rareOnly && whole().length && !narrow(whole()).length) return [...blocks, block('empty', `<p class="guide-empty">${partial() ? 'Показы неизвестны: расписание неполное' : 'Среди известных показов этого канала нет фильмов из «Особо жду»'}</p>`), note('horizon-end', HORIZON + '.')];
    if (!current.length && whole().length) return [...blocks, block('empty', '<p class="guide-empty">На этом канале нет показов под выбранные фильтры.</p>')];
    if (!current.length) return [...blocks, block('empty', `<p class="guide-empty">${partial() ? 'Показы неизвестны: расписание неполное' : 'В этом окне нет известных показов фильмов' + (channel ? ' на этом канале' : '')}</p>`), note('horizon-end', HORIZON + '.')];
    blocks.push(from === 0 && noPast ? note('no-past', HEAD_NOTE) : more('earlier', 'data-guide-earlier', 'Более ранние'));
    let day = null;
    for (let i = from; i < to; i++) {
      const show = current[i], key = M.idOf(show);
      // Where the detached show was; above the card of the chosen Film.
      if (pressed && (M.compare(show, correction.show) > 0 || correction.state === 'chosen' && show.start === correction.show.start)) {blocks.push(pressed); pressed = null;}
      if (dayKey(show.start) !== day) {
        day = dayKey(show.start);
        blocks.push(block('day' + day, `<h3 class="guide-day"><span>${escape(capital(madrid(show.start, {weekday: 'long', day: 'numeric', month: 'long'})))}</span></h3>`));
      }
      const card = cards.get(show.filmId) || stale.get(show.filmId) || null;
      blocks.push(block(key, `<div class="guide-item" data-key="${escape(key)}" data-start="${show.start}" data-channel-id="${escape(show.channelId)}" data-film-id="${escape(show.filmId)}">${hooks.card(card, show, time)}</div>`));
    }
    if (pressed) blocks.push(pressed);
    blocks.push(more('later', 'data-guide-later', 'Более поздние'));
    if (to === current.length) blocks.push(note('horizon-end', 'Позже показы пока не известны. ' + HORIZON + '.'));
    return blocks;
  }
  // State the card markup does not carry, so a repaint keeps it: the opened cards, and the progress of the show on air.
  function dress() {
    for (const item of items()) {
      const open = expanded.has(item.dataset.key), button = item.querySelector('[data-guide-more]');
      item.classList.toggle('is-open', open);
      if (button) {button.textContent = open ? 'Свернуть' : 'Ещё'; button.setAttribute('aria-expanded', String(open));}
      const wrong = item.querySelector('[data-guide-wrong]');
      if (wrong) wrong.disabled = correction?.state === 'sending' && M.idOf(correction.show) === item.dataset.key;
    }
    if (typeof CardAbout !== 'undefined') CardAbout.fit(root);
    // The picker keeps its input node while the results under it change.
    const results = root.querySelector('.guide-pick-results');
    if (results && correction) {
      const input = root.querySelector('.guide-pick-input'), html = pickResults();
      if (input && !input.value && correction.query) input.value = correction.query;
      if (results.guideHtml !== html) {results.innerHTML = html; results.guideHtml = html;}
    }
    for (const bar of root.querySelectorAll('[data-guide-progress]')) {
      const start = Number(bar.dataset.start), end = Number(bar.dataset.end);
      bar.firstElementChild.style.width = Math.min(100, Math.max(0, (now() - start) / (end - start) * 100)) + '%';
    }
  }
  const cardsRead = () => {const current = list(), {from, to} = M.range(current, view); return !requested.size && current.slice(from, to).every(show => cards.has(show.filmId));};
  // Every repaint keeps the first visible card at the same screen position.
  function paint(keep) {
    if (!active || !root) return;
    const anchor = keep || (restore || opening ? null : anchorCard());
    if (index && !gap()) {
      const settled = M.settle(list(), view, restore?.anchor?.key, now());
      // Under the filter the ends of the view stay while it still shows something: a card a refused write brings back is inside it again.
      const held = only && !restore && view && M.range(list(), view);
      if (!held || held.from >= held.to) view = settled.view;
      view = M.reach(list(), view, now());
      if (settled.anchor) restore.anchor = {key: settled.anchor, top: restore.anchor.top};
    }
    paintChannels();
    paintWindow();
    // A repaint that moves the answer of a press would drop the focus from its action or its input.
    const focused = $('.guide-correction')?.contains(document.activeElement) ? document.activeElement : null;
    reconcile($('.guide-feed'), feedBlocks());
    if (focused && correction && document.activeElement !== focused) correction.focus = true;
    dress();
    if (restore && index && !gap() && !choosing) {
      if (restore.anchor) place(restore.anchor);
      // Repeated while the cards arrive and change the heights above.
      if (cardsRead()) restore = null;
    } else if (anchor) place(anchor);
    else if (opening && index && !gap() && !choosing) {
      openAtNow();
      if (cardsRead()) opening = false;
    }
    // The answer of a press is brought into view once, with the focus on its action.
    const answer = correction?.focus ? $('.guide-correction') : null;
    if (answer) {
      correction.focus = false;
      release();
      answer.scrollIntoView({block: 'nearest'});
      (answer.querySelector('[data-guide-focus]') || answer.querySelector('button'))?.focus({preventScroll: true});
    }
    arm();
  }

  // One timer to the next moment a label changes, a show leaves the window or the index is due to be read again. No read while the tab is hidden:
  // the return to it reads at once.
  const due = () => !document.hidden && now() - readAt >= M.REFRESH_MS;
  function tick() {
    if (!active) return;
    // A refresh reads the cards itself once the index has answered; after a failed one the next tick does.
    const refreshing = due() && !indexPromise;
    if (refreshing) refresh();
    paint();
    if (!refreshing) readCards();
  }
  function arm() {
    clearTimeout(timer);
    const time = now();
    // Once a minute the window line and the progress of the show on air move.
    let next = index ? time + 60000 : Infinity;
    if (index && readAt + M.REFRESH_MS > time) next = Math.min(next, readAt + M.REFRESH_MS);
    for (const show of M.alive(shows, time)) {
      for (const at of [show.start, show.end ?? (show.runtime > 0 ? show.start + show.runtime * 60000 : null), show.start + M.ARCHIVE_MS]) if (at > time && at < next) next = at;
    }
    if (next !== Infinity) timer = setTimeout(tick, Math.min(next - time + 20, 3600000));
  }

  // The view and the first visible show live in the history entry, so Back and a reload return to them.
  function save() {
    clearTimeout(saveTimer);
    if (!active || !index || restore || choosing || gap() || window.location.pathname.replace(/\/+$/, '') !== '/guide') return;
    window.history.replaceState({...window.history.state, guide: {view, anchor: view ? anchorCard() : null, filters}}, '', window.location.href);
  }

  function release() {
    opening = false;
    restore = null;
  }

  function onClick(event) {
    const target = event.target;
    const channelLink = target.closest?.('[data-guide-channel]');
    if (channelLink) {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      panelOpen = false;
      applying++;
      const id = channelLink.dataset.guideChannel;
      if (id !== channel) hooks.select(id); else paint();
      return;
    }
    if (target.closest?.('[data-guide-favourite]')) {toggleFavourite(); return;}
    if (target.closest?.('.guide-toggle')) {panelOpen = !panelOpen; paintChannels(); return;}
    const category = target.closest?.('[data-guide-category]');
    if (category) {
      const saved = openCategories();
      saved[category.dataset.guideCategory] = category.getAttribute('aria-expanded') !== 'true';
      store(CATEGORY_KEY, JSON.stringify(saved));
      paintChannels();
      return;
    }
    const choice = target.closest?.('[data-guide-filter] button');
    if (choice) {
      const name = choice.closest('[data-guide-filter]').dataset.guideFilter;
      if (name === 'anticipated') filter(!only); else if (name === 'rare') filterRare(!rareOnly); else setFilter({[name]: choice.value});
      return;
    }
    if (target.closest?.('[data-guide-reset]')) {reset(); return;}
    const moreButton = target.closest?.('[data-guide-more]');
    if (moreButton) {
      const key = moreButton.closest('.guide-item').dataset.key;
      if (!expanded.delete(key)) expanded.add(key);
      release();
      dress();
      return;
    }
    const wrong = target.closest?.('[data-guide-wrong]');
    if (wrong) {
      if (correction?.state === 'sending') return;
      release();
      const item = wrong.closest('.guide-item'), show = {start: Number(item.dataset.start), channelId: item.dataset.channelId, filmId: item.dataset.filmId};
      clearTimeout(pickTimer);
      pickTurn++;
      detach({show, title: (card => card?.title || card?.originalTitle || '')(cards.get(show.filmId) || stale.get(show.filmId)), requestId: crypto.randomUUID()});
      return;
    }
    if (target.closest?.('[data-guide-undo]')) {undo(correction); return;}
    if (target.closest?.('[data-guide-pick]')) {release(); Object.assign(correction, {state: 'picking', query: '', found: null, tmdb: null, error: null, kept: null, focus: true}); paint(); return;}
    if (target.closest?.('[data-guide-tmdb]')) {searchTmdb(correction); return;}
    const movie = target.closest?.('[data-guide-tmdb-film]');
    if (movie) {choose(correction, {tmdbId: movie.dataset.guideTmdbFilm}, movie.dataset.title); return;}
    // The repeat of the same undo removes the Film a passing cause left.
    if (target.closest?.('[data-guide-unadd]')) {correction.choice = correction.kept.retry; unchoose(correction); return;}
    const picked = target.closest?.('[data-guide-film]');
    if (picked) {choose(correction, {filmId: picked.dataset.guideFilm}, picked.dataset.title); return;}
    if (target.closest?.('[data-guide-unchoose]')) {unchoose(correction); return;}
    if (target.closest?.('[data-guide-rechoose]')) {choose(correction, correction.choice.named, correction.choice.title); return;}
    if (target.closest?.('[data-guide-resend]')) {detach(correction); return;}
    if (target.closest?.('[data-guide-anticipated-retry]')) {loadAnticipated(); return;}
    if (target.closest?.('[data-guide-retry]')) {unavailable = false; paint(); readIndex(); return;}
    if (target.closest?.('[data-guide-earlier]')) {
      release();
      if (M.range(list(), view).from === 0) noPast = true;
      else view = M.extendEarlier(list(), view);
      paint();
      readCards();
      return;
    }
    if (target.closest?.('[data-guide-later]')) {release(); later(); return;}
    hooks.click(event);
  }
  // Another filter keeps the first visible show, or gives its place to the next one that passes.
  function setFilter(change) {
    applying++;
    release();
    // Read before the filters change: the cards on screen belong to the old list.
    const oldList = list(), position = anchorCard(), top = !(window.scrollY > 0) || atNowInView();
    filters = {...filters, ...change};
    store(FILTER_KEY, JSON.stringify(filters));
    const nextList = list();
    noPast = false;
    let keep = null;
    // On top of the page, or with the show on air still in view, the feed opens at now again; elsewhere it keeps the place.
    if (!top && view && position) {
      const moved = M.reanchor(oldList, view, position.key, nextList, now());
      view = moved.view;
      keep = moved.anchor && {key: moved.anchor, top: position.top};
    } else {
      view = M.initialView(nextList, now());
      opening = true;
      window.scrollTo(0, 0);
    }
    paint(keep);
    save();
    readCards();
  }
  // «Сбросить» clears the filters and keeps the channel.
  function reset() {
    filter(false);
    filterRare(false);
    setFilter({watchlist: 'all', watched: 'all'});
  }
  // A switch («Особо жду», «Редкие гости») rewrites the current history entry and starts the view at now, on top of the page.
  function filter(on) {
    applying++;
    store(ONLY_KEY, on ? '1' : '');
    if (on === only) return;
    only = on;
    switched('anticipated', on);
  }
  function filterRare(on) {
    applying++;
    store(RARE_KEY, on ? '1' : '');
    if (on === rareOnly) return;
    rareOnly = on;
    switched('rare', on);
  }
  function switched(param, on) {
    release();
    const url = new URL(window.location.href);
    if (on) url.searchParams.set(param, '1'); else url.searchParams.delete(param);
    const {guide, ...state} = window.history.state || {};
    window.history.replaceState(state, '', url.pathname + url.search + url.hash);
    hooks.addressed?.();
    noPast = false;
    view = index ? M.initialView(list(), now()) : null;
    opening = true;
    window.scrollTo(0, 0);
    paint();
    save();
    readCards();
  }
  // The list was read, lost or changed by a bell. Without the filter only its control changes: the bells patch themselves.
  function onAnticipated() {
    if (!active) return;
    if (!only) {paintFilters(); return;}
    paint();
    readCards();
  }
  // AIR-1106: a scenario of «Программа» holds the three filters and the channel.
  const choiceOf = value => value === 'yes' || value === 'no' ? value : 'all';
  function scenarioQuery() {
    if (!channel) return null;
    const params = new URLSearchParams();
    for (const [name] of FILTERS) if (choiceOf(filters[name]) !== 'all') params.set(name, filters[name]);
    if (only) params.set('anticipated', '1');
    if (rareOnly) params.set('rare', '1');
    params.set('channel', channel);
    return params.toString();
  }
  function isScenario(query) {
    const params = new URLSearchParams(query), named = params.get('channel');
    return FILTERS.every(([name]) => choiceOf(params.get(name)) === choiceOf(filters[name])) && (params.get('anticipated') === '1') === only && (params.get('rare') === '1') === rareOnly && (!named || named === channel);
  }
  // Only the server can say a channel is gone: one missing from the index may just have no show in the window.
  async function gone(id) {
    if (!index || index.channels.some(item => String(item.channelId) === id)) return false;
    try {return (await getJson('/api/guide/index?channel=' + encodeURIComponent(id))).selected?.known === false;} catch {return false;}
  }
  // Controls, address, storage and the history entry change together, and the view starts at now. A gone channel keeps the current one.
  async function applyScenario(query) {
    const params = new URLSearchParams(query), turn = ++applying, named = params.get('channel');
    // Before the index nothing tells a gone channel from a listed one.
    if (named && !index) await readIndex();
    const missing = !!named && turn === applying && await gone(named);
    if (turn !== applying || !active) return '';
    release();
    filters = {watchlist: choiceOf(params.get('watchlist')), watched: choiceOf(params.get('watched'))};
    only = params.get('anticipated') === '1';
    rareOnly = params.get('rare') === '1';
    store(RARE_KEY, rareOnly ? '1' : '');
    store(FILTER_KEY, JSON.stringify(filters));
    store(ONLY_KEY, only ? '1' : '');
    if (named && !missing) {channel = named; picked = false; choosing = false; openSelected = true; store(CHANNEL_KEY, channel);}
    if (window.location.pathname.replace(/\/+$/, '') === '/guide') {
      const url = new URL(window.location.href);
      if (channel) url.searchParams.set('channel', channel);
      if (only) url.searchParams.set('anticipated', '1'); else url.searchParams.delete('anticipated');
      if (rareOnly) url.searchParams.set('rare', '1'); else url.searchParams.delete('rare');
      const {guide, ...state} = window.history.state || {};
      window.history.replaceState(state, '', url.pathname + url.search + url.hash);
      hooks.addressed?.();
    }
    noPast = false;
    view = index && !choosing ? M.initialView(list(), now()) : null;
    opening = true;
    window.scrollTo(0, 0);
    paint();
    save();
    // A channel the index in memory has no show of is asked for by name.
    if (index && channel && !whole().length) await readIndex();
    readCards();
    return missing ? 'Канала из этого сценария больше нет. Фильтры применены, канал остался прежним.' : '';
  }
  // At the end of the index it is read again first: shows that entered the 168 hours meanwhile appear.
  async function later() {
    const current = list();
    if (M.range(current, view).to === current.length && !await readIndex()) return;
    view = view ? M.extendLater(list(), view) : M.initialView(list(), now());
    paint();
    readCards();
  }

  const filterRow = (name, label, control, extra = '') => `<div class="guide-filter${extra ? ' ' + extra : ''}" data-guide-filter="${name}">${label}${control}<small class="guide-filter-note" hidden>сейчас недоступно</small></div>`;
  const segmented = (name, label, choices, extra) => filterRow(name, `<span class="f-label">${label}</span>`, `<div class="f-seg" role="group" aria-label="${label}">`
    + choices.map(([value, text]) => `<button type="button" value="${value}" aria-pressed="${value === 'all'}">${text}</button>`).join('') + '</div>', extra);
  function mount() {
    if (root.querySelector('.guide-feed')) return;
    root.innerHTML = '<div class="guide-workspace"><button type="button" class="guide-toggle" aria-expanded="false" aria-controls="guide-side"><span></span> · фильтры</button>'
      + '<aside class="guide-side" id="guide-side" aria-label="Каналы и фильтры"><div class="f-head"><h2>Фильтры</h2><button type="button" class="reset" data-guide-reset disabled>Сбросить</button></div><section class="presets" data-guide-scenarios></section><input type="search" class="facet-search guide-search" placeholder="Найти канал" aria-label="Найти канал">'
      + FILTERS.map(row => segmented(...row)).join('') + filterRow('anticipated', '', FilterUI.switchHTML('Особо жду')) + filterRow('rare', '', FilterUI.switchHTML('Редкие гости')) + '<div class="guide-channels"></div></aside>'
      + '<div class="guide-main"><div class="guide-heading"><h1>Программа</h1><span class="guide-window"></span></div><div class="guide-channel-head"><h2 class="guide-channel-name"></h2><button type="button" class="guide-star" data-guide-favourite hidden></button><small class="guide-star-note" role="status" hidden></small></div><section class="guide-feed" aria-label="Показы"></section></div></div>';
    if (typeof Scenarios !== 'undefined') scenarios = Scenarios.mount(root.querySelector('[data-guide-scenarios]'),
      {page: 'guide', getQuery: scenarioQuery, apply: applyScenario, isCurrent: isScenario, note: 'Сохраняет фильтры и выбранный канал'});
    root.querySelector('.guide-search').addEventListener('input', event => {search = event.target.value; paintChannels();});
    root.addEventListener('click', onClick);
    root.addEventListener('input', event => {if (correction && event.target.classList?.contains('guide-pick-input')) type(correction, event.target.value);});
  }
  function listen() {
    if (listening) return;
    listening = true;
    if (typeof onAnticipatedChange === 'function') onAnticipatedChange(onAnticipated);
    document.addEventListener('visibilitychange', () => {
      if (!active) return;
      if (document.hidden) save(); else {refresh(); readFavourites();}
    });
    window.addEventListener('pagehide', save);
    window.addEventListener('scroll', () => {
      if (!active) return;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 150);
    }, {passive: true});
    for (const name of ['wheel', 'touchstart', 'keydown', 'mousedown']) window.addEventListener(name, () => {if (active) release();}, {passive: true});
  }

  // `navigation` is 'load', 'push' or 'pop'. A load and a pop return to the view of the history entry; a push opens at the show on air.
  function show(element, options) {
    applying++;
    root = element;
    hooks = options.hooks;
    mount();
    listen();
    if (typeof Scenarios !== 'undefined') Scenarios.ensure();
    active = true;
    clearTimeout(saveTimer);
    const named = options.url.searchParams.get('channel') || null;
    picked = !named;
    channel = named || stored(CHANNEL_KEY) || null;
    only = options.url.searchParams.get('anticipated') === '1';
    rareOnly = options.url.searchParams.get('rare') === '1';
    // AIR-1204: «Особо жду» is remembered like the other filters. An address that names a channel or the filter is taken as it is.
    const recalled = !only && !named && options.navigation !== 'pop' && stored(ONLY_KEY) === '1';
    if (recalled) only = true;
    const recalledRare = !rareOnly && !named && options.navigation !== 'pop' && stored(RARE_KEY) === '1';
    if (recalledRare) rareOnly = true;
    const saved = options.navigation === 'push' ? null : window.history.state?.guide;
    filters = {watchlist: 'all', watched: 'all', ...storedFilters(), ...saved?.filters};
    // Filters returned by Back are the current choice again, also for the next visit.
    if (saved?.filters) store(FILTER_KEY, JSON.stringify(filters));
    restore = saved?.view ? saved : null;
    noPast = false;
    panelOpen = false;
    openSelected = true;
    if (channel && !named || recalled || recalledRare) address();
    chooseChannel();
    view = restore ? restore.view : index ? M.initialView(list(), now()) : null;
    opening = !restore;
    if (!restore) window.scrollTo(0, 0);
    paint();
    const empty = index && channel && !whole().length;
    // A history navigation to a channel without a show reads the index again, as does a name the index in memory does not hold.
    readFavourites();
    if (!index || empty && (options.navigation === 'pop' || String(index.selected?.channelId ?? '') !== channel)) readIndex();
    else readCards();
  }
  function hide() {
    applying++;
    active = false;
    correction = null;
    clearTimeout(pickTimer);
    clearTimeout(timer);
    clearTimeout(saveTimer);
    restore = null;
  }
  return {show, hide, save, paint: () => paint()};
})();
