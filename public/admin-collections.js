// Admin section «Списки» (AIR-1264): the exclusions (restore, move between one list and everywhere) and the waiting import items (match with a Film by the «Лимб» cards, or
// «Не фильм»). Nothing runs on page open but reads; every write is confirmed in place and is one command of /api/collections.
const CL_TABS = ['exclusions', 'unsettled'];
const CL_PAGE = 20;
const CL_REASONS = {identity_mismatch: 'идентификаторы расходятся', film_unknown: 'нет в каталоге', external_id_unknown: 'неизвестный внешний id', no_trusted_identity: 'нет надёжного id', year_mismatch: 'год не совпадает', not_a_movie: 'не фильм', policy_excluded: 'такие фильмы не добавляются', title_missing: 'нет названия'};
const CL_MATCH_FAILED = {not_a_movie: 'В TMDB это не фильм.', policy_excluded: 'Документальные фильмы и концерты в каталог не добавляются.', title_missing: 'У записи TMDB нет названия.', source_unavailable: 'TMDB не ответил. Попробуй ещё раз.'};
const CL_MOVE_REFUSED = 'Исключения уже изменились, ничего не перенесено. Список перечитан.';
const CL_ANSWERED = 'Эту позицию уже разобрали, например в другой вкладке. Сейчас ничего не изменено.';
const CL_UNKNOWN = 'Неизвестно, сохранилось ли. Список перечитан: проверь его, прежде чем повторять.';
const clState = {tab: 'exclusions', q: '', data: null, confirm: null, busy: false, turn: 0, find: null, timer: null};
const clEl = selector => document.querySelector(selector);
const clEsc = wzEscape;
const clNames = list => list.map(item => `«${item.name}»`).join(', ');
function clMessage(text, failed) {
  const node = clEl('#cl-message');
  node.hidden = !text;
  node.textContent = text || '';
  node.className = 'admin-note' + (failed ? ' is-failed' : '');
  if (text) node.focus();
}
const clOff = () => clState.busy ? ' disabled' : '';
const clLink = (key, label) => `<button type="button" class="pc-link" data-ask="${clEsc(key)}"${clOff()}>${label}</button>`;
// One pending confirmation at a time, under the row that asked for it. `choices` are the lists one of which must be picked.
function clAsk(key) {
  const asked = clState.confirm;
  if (asked?.key !== key) return '';
  const choices = asked.choices ? `<div class="cl-choices" role="group" aria-label="Список">${asked.choices.map(list => `<button type="button" class="pc-button is-quiet" data-list="${clEsc(list.collectionId)}" aria-pressed="${list.collectionId === asked.picked}"${clOff()}>«${clEsc(list.name)}»</button>`).join('')}</div>` : '';
  return `<div class="pc-confirm"><p>${clEsc(typeof asked.text === 'function' ? asked.text(asked.picked) : asked.text)}</p>${choices}<div class="ch-actions"><button type="button" class="pc-button" data-yes${clState.busy || (asked.choices && !asked.picked) ? ' disabled' : ''}>${clState.busy ? 'Сохраняю…' : clEsc(asked.yes)}</button><button type="button" class="pc-button is-quiet" data-no${clOff()}>Отмена</button></div></div>`;
}
function clRow(name, year, where, acts, panel) {
  return `<li class="cl-item"><div class="cl-row"><span class="cl-text">${name}${year ? `<span class="cl-dim">, ${clEsc(year)}</span>` : ''}<span class="cl-where"><span class="cl-arrow">→</span><span class="cl-dim">${where}</span></span></span><span class="cl-acts">${acts}</span></div>${panel ? `<div class="cl-panel">${panel}</div>` : ''}</li>`;
}

// ---- exclusions ----
const clExclusionKey = item => item.scope === 'global' ? 'global:' + item.filmId : `local:${item.collectionId}:${item.filmId}`;
function clExclusionHtml(item) {
  const key = clExclusionKey(item);
  const name = `<a href="/admin/films?${new URLSearchParams({kind: 'film', id: item.filmId})}">${clEsc(item.title || 'Без названия')}</a>`;
  const where = (item.scope === 'global' ? 'везде' : `«${clEsc(item.name)}»`) + (item.removed ? ' · убран из каталога' : '');
  const move = 'move:' + key;
  // No move onto an exclusion that already exists: it would swallow this one.
  const movable = item.scope === 'global' ? clChoices(item).length : !item.global;
  return clRow(name, item.year, where, clLink(key, 'Вернуть') + (movable ? clLink(move, item.scope === 'global' ? 'Только в списке' : 'Везде') : ''), clAsk(key) + clAsk(move));
}
// The lists a global exclusion can be moved to: those without their own exclusion of the Film.
function clChoices(item) {
  const hidden = new Set(item.hiddenIn.map(list => list.collectionId));
  return (item.memberOf.length ? item.memberOf : clState.data.lists).filter(list => !hidden.has(list.collectionId));
}
// A restore of the row, or the move of its exclusion between one list and everywhere.
function clExclusionAsk(key) {
  const move = key.startsWith('move:');
  // Ids hold colons, so the key is matched whole and never split.
  const item = clState.data.items.find(entry => clExclusionKey(entry) === (move ? key.slice(5) : key));
  const name = item.title || 'Без названия', filmId = item.filmId;
  const hidden = new Set(item.hiddenIn.map(list => list.collectionId));
  const back = item.memberOf.filter(list => !hidden.has(list.collectionId));
  const removed = item.removed ? ' Фильм убран из каталога и не появится, пока не восстановлен.' : '';
  if (!move && item.scope === 'global') return {key, yes: 'Вернуть везде', command: {action: 'restore_global', filmId},
    text: `Снять общий запрет с «${name}»? ` + (back.length ? `Вернётся в ${clNames(back)}.` : 'Ни в один список он сейчас не вернётся.') + (item.hiddenIn.length ? ` Останется скрыт в ${clNames(item.hiddenIn)}: там отдельное исключение.` : '') + removed,
    done: () => `Общий запрет с «${name}» снят.`};
  if (!move) return {key, yes: 'Вернуть', command: {action: 'restore', collectionId: item.collectionId, filmId},
    text: `Вернуть «${name}» в «${item.name}»?` + (hidden.size && item.global ? ' Общий запрет сильнее: фильм не появится, пока он не снят.' : '') + removed,
    done: body => body.visibility === 'active' ? `«${name}» снова в «${item.name}».`
      : body.visibility === 'excluded_global' ? `Исключение в «${item.name}» снято, но фильм всё ещё скрыт во всех списках.`
      : body.visibility === 'hidden_removed' ? `Исключение в «${item.name}» снято, но фильм убран из каталога и не показывается.`
      : `Исключение в «${item.name}» снято. В этом списке фильм не записан.`};
  if (item.scope === 'list') return {key, yes: 'Скрыть везде', command: {action: 'exclusion_scope', filmId, collectionId: item.collectionId, scope: 'global'},
    text: `Скрыть «${name}» во всех списках, включая будущие? Записи о том, кто и куда его добавил, сохранятся. Вернуть можно здесь же.`,
    done: body => body.changed ? `«${name}» теперь скрыт везде.` : CL_MOVE_REFUSED};
  const choices = clChoices(item);
  return {key, yes: 'Скрыть только там', choices, picked: choices.length === 1 ? choices[0].collectionId : '', command: collectionId => ({action: 'exclusion_scope', filmId, collectionId, scope: 'list'}),
    text: picked => {
      const returns = back.filter(list => list.collectionId !== picked);
      return `В каком списке оставить «${name}» скрытым? ` + (returns.length ? (picked ? `В ${clNames(returns)} он появится снова.` : 'В остальных он появится снова.') : 'Общий запрет будет снят.') + removed;
    },
    done: body => body.changed ? `«${name}» теперь скрыт только в выбранном списке.` : CL_MOVE_REFUSED};
}

// ---- waiting import items ----
const clItemId = item => JSON.stringify([item.importKey, item.itemKey]);
const clItemName = item => item.title || item.itemKey;
function clCandidate(film) {
  const numbers = [film.year ? `<b>${clEsc(film.year)}</b>` : '', film.runtime ? `<b>${clEsc(film.runtime)} мин</b>` : '', clEsc((film.countries || []).map(wzCountry).join(', '))].filter(Boolean).join(' · ');
  const tmdb = film.tmdbId ? `<a href="https://www.themoviedb.org/movie/${clEsc(film.tmdbId)}" target="_blank" rel="noopener">TMDB ↗</a>` : '';
  const pick = film.removed ? '<em>Убран из каталога</em>' : `<button type="button" class="wz-btn" data-ask="pick:${clEsc(film.tmdbId || film.filmId)}"${clOff()}>Выбрать</button>`;
  return wzFilmHtml(film, numbers, `<div class="wz-side">${!film.filmId ? '<em>добавится в каталог</em>' : ''}${tmdb}${pick}</div>`) + clAsk('pick:' + (film.tmdbId || film.filmId));
}
function clFindHtml(item) {
  const find = clState.find;
  if (find?.id !== clItemId(item)) return '';
  const films = find.films;
  const results = films === undefined ? '<p class="pl-note" role="status">Ищу…</p>'
    : films.length ? `<div class="wz-list">${films.map(clCandidate).join('')}</div>`
    : `<p class="pl-note" role="status">${find.failed ? 'Поиск сейчас не отвечает. Нажми «Найти» ещё раз.' : 'Ничего не найдено. Вставь другое название или ссылку TMDB.'}</p>`;
  return `<form class="wz-form" role="search" data-find><div class="wz-find"><input type="search" name="q" value="${clEsc(find.q)}" placeholder="Название или ссылка TMDB" aria-label="Название или ссылка на фильм в TMDB" autocomplete="off" enterkeyhint="search" maxlength="200"><button type="submit" class="wz-btn is-main">Найти</button></div></form>${results}<div class="wz-nope"><span>Ничего не подошло?</span><button type="button" class="wz-btn" data-ask="${clEsc('drop:' + clItemId(item))}"${clOff()}>Не фильм</button></div>`;
}
function clUnsettledHtml(item) {
  const id = clItemId(item), drop = 'drop:' + id;
  const why = item.outcome === 'pending' ? 'не обработано' : CL_REASONS[item.reason] || item.reason;
  return clRow(clEsc(clItemName(item)), item.year, `«${clEsc(item.collectionName)}» · ${clEsc(why)}`,
    `<button type="button" class="pc-link" data-find-item="${clEsc(id)}" aria-expanded="${clState.find?.id === id}"${clOff()}>Добавить</button>${clLink(drop, 'Убрать')}`,
    clFindHtml(item) + clAsk(drop));
}
function clUnsettledAsk(key) {
  if (key.startsWith('drop:')) {
    const item = clState.data.items.find(entry => clItemId(entry) === key.slice(5));
    return {key, yes: 'Убрать', command: {action: 'dismiss', importKey: item.importKey, itemKey: item.itemKey},
      text: `Убрать «${clItemName(item)}» из нерешённых? В список он не попадёт.`, done: body => body.changed ? `«${clItemName(item)}» убран из нерешённых.` : CL_ANSWERED};
  }
  const item = clState.data.items.find(entry => clItemId(entry) === clState.find.id);
  const id = key.slice(5), film = clState.find.films.find(entry => (entry.tmdbId || entry.filmId) === id);
  const name = film.title || 'Без названия';
  return {key, yes: 'Добавить', command: {action: 'match', importKey: item.importKey, itemKey: item.itemKey, ...(film.filmId ? {filmId: film.filmId} : {tmdbId: film.tmdbId})},
    text: `Добавить «${name}»${film.year ? ' (' + film.year + ')' : ''} в «${item.collectionName}»?` + (film.filmId ? '' : ' Фильм добавится в каталог.'),
    // An item answered earlier reports that answer's Film, which may not be the picked one.
    done: body => body.answered ? (body.filmId && body.filmId === film.filmId ? `«${name}» уже записан по этой позиции. Сейчас ничего не изменено.` : CL_ANSWERED)
      : body.outcome === 'added' || body.outcome === 'already_member' ? `«${name}» в «${item.collectionName}».`
      : body.outcome === 'excluded_global' ? `Записано, но «${name}» скрыт во всех списках.`
      : body.outcome === 'excluded_local' ? `Записано, но «${name}» скрыт в «${item.collectionName}».`
      : body.outcome === 'hidden_removed' ? `Записано, но «${name}» убран из каталога.`
      : null,
    failed: body => CL_MATCH_FAILED[body.reason] || 'Добавить не получилось. Позиция осталась в нерешённых.'};
}
// The catalogue search refuses (400) more than 200 characters or 8 words, so a long stored title is cut and shown as cut.
function clQuery(text) {
  const ninth = [...String(text).matchAll(/[\p{L}\p{N}\p{M}]+/gu)][8];
  return [...(ninth ? String(text).slice(0, ninth.index) : String(text))].slice(0, 200).join('').trim();
}
// A Film title of the catalogue search is a value object.
const clTitle = film => [film?.title?.value, film?.title, film?.originalTitle].find(value => typeof value === 'string' && value) || 'Без названия';
// TMDB candidates of the server, then catalogue Films no candidate stands for (a Film without a TMDB movie is found only there).
async function clSearch(query) {
  const find = clState.find, item = clState.data.items.find(entry => clItemId(entry) === find.id);
  const linked = /themoviedb\.org\//.test(query);
  find.q = linked ? query.trim() : clQuery(query);
  Object.assign(find, {films: undefined, failed: false});
  clState.confirm = null;
  clRender();
  const [tmdb, catalog] = await Promise.all([
    collectionsGet('/candidates', {importKey: item.importKey, itemKey: item.itemKey, q: find.q === clQuery(item.title || '') ? '' : find.q}),
    linked || !find.q ? null : collectionsFindFilm(find.q),
  ]);
  if (clState.find !== find) return;
  const candidates = tmdb.ok ? tmdb.body.candidates : [];
  const known = new Set(candidates.map(film => film.filmId));
  const others = (catalog?.films || []).filter(film => !known.has(film.filmId)).slice(0, 4).map(film => ({filmId: film.filmId, title: clTitle(film), year: film.year}));
  Object.assign(find, {films: [...candidates, ...others], failed: !tmdb.ok || tmdb.body.searchFailed});
  clRender();
}

// ---- page ----
async function clConfirmed() {
  const asked = clState.confirm;
  if (!asked || clState.busy) return;
  clState.busy = true;
  clRender();
  const result = await collectionsPost(typeof asked.command === 'function' ? asked.command(asked.picked) : asked.command);
  clState.busy = false;
  clState.confirm = null;
  const said = result.ok ? asked.done(result.body) : null;
  await clLoad({keep: true});
  if (said) clMessage(said);
  else if (result.ok) clMessage(asked.failed(result.body), true);
  else clMessage(collectionsUnknown(result) ? CL_UNKNOWN : `Не получилось (${result.error}). Ничего не изменено.`, true);
}
const clMore = () => clState.data.next === null ? '' : '<button type="button" class="pc-link pl-more" data-more>Показать еще</button>';
function clRender() {
  const data = clState.data;
  for (const button of document.querySelectorAll('#cl-tabs button')) {
    button.setAttribute('aria-pressed', String(button.dataset.tab === clState.tab));
    const count = data?.counts?.[button.dataset.tab], small = button.querySelector('small');
    if (small && count !== undefined) small.textContent = count;
  }
  const node = clEl('#cl-content');
  if (!data) {node.innerHTML = ''; return;}
  const unsettled = clState.tab === 'unsettled';
  const list = data.items.length ? `<ul class="pl-list">${data.items.map(unsettled ? clUnsettledHtml : clExclusionHtml).join('')}</ul>${clMore()}`
    : `<p class="pl-note">${clState.q ? 'Ничего не найдено.' : unsettled ? 'Нерешённых позиций нет.' : 'Исключений нет.'}</p>`;
  node.innerHTML = (unsettled && data.items.length ? '<p class="cl-note">Строка уходит из списка, когда фильм добавлен или убран тобой.</p>' : '') + list;
}
const clRead = params => collectionsGet(clState.tab === 'unsettled' ? '/unsettled' : '/exclusions', {...(clState.tab === 'unsettled' ? {} : {detail: 1}), q: clState.q, ...params});
// `keep` reads again as many rows as are shown, after a write.
async function clLoad({keep} = {}) {
  const turn = ++clState.turn;
  const shown = keep ? clState.data?.items.length || 0 : 0;
  clEl('#cl-loading').hidden = !!keep;
  const result = await clRead(shown > CL_PAGE ? {limit: Math.min(shown, 200)} : {});
  if (turn !== clState.turn) return;
  clEl('#cl-loading').hidden = true;
  Object.assign(clState, {data: result.ok ? result.body : null, find: null, confirm: null});
  clRender();
  if (!result.ok) clMessage('Не удалось прочитать. Обнови страницу.', true);
}
async function clLoadMore(button) {
  const data = clState.data, turn = clState.turn;
  button.disabled = true;
  const page = await clRead({offset: data.next});
  if (clState.data !== data || turn !== clState.turn) return;
  if (!page.ok) {clMessage('Не удалось прочитать дальше.', true); button.disabled = false; return;}
  Object.assign(data, {items: [...data.items, ...page.body.items], next: page.body.next});
  clRender();
}
function clUrl() {
  const params = new URLSearchParams(location.search);
  for (const [name, value] of [['tab', clState.tab === 'exclusions' ? '' : clState.tab], ['q', clState.q]]) value ? params.set(name, value) : params.delete(name);
  history.replaceState(history.state, '', location.pathname + (String(params) ? '?' + params : ''));
}
async function clClick(event) {
  const target = event.target.closest('button');
  if (!target || target.type === 'submit') return;
  if (target.dataset.tab) {
    if (target.dataset.tab === clState.tab) return;
    Object.assign(clState, {tab: target.dataset.tab, data: null, confirm: null, find: null});
    clMessage('');
    clUrl();
    clRender();
    await clLoad();
  } else if ('ask' in target.dataset) {
    const key = target.dataset.ask;
    clState.confirm = clState.tab === 'exclusions' ? clExclusionAsk(key) : clUnsettledAsk(key);
    clMessage('');
    clRender();
  } else if ('list' in target.dataset) {clState.confirm.picked = target.dataset.list; clRender();}
  else if ('yes' in target.dataset) await clConfirmed();
  else if ('no' in target.dataset) {clState.confirm = null; clRender();}
  else if (target.dataset.findItem) {
    const id = target.dataset.findItem;
    clState.confirm = null;
    if (clState.find?.id === id) {clState.find = null; clRender(); return;}
    const item = clState.data.items.find(entry => clItemId(entry) === id);
    clState.find = {id, q: '', films: undefined};
    await clSearch(item.title || '');
  } else if ('more' in target.dataset) await clLoadMore(target);
}
async function clStart() {
  const params = new URLSearchParams(location.search);
  clState.tab = CL_TABS.includes(params.get('tab')) ? params.get('tab') : 'exclusions';
  clState.q = params.get('q') || '';
  clEl('#cl-q').value = clState.q;
  clEl('.cl').addEventListener('click', clClick);
  clEl('#cl-content').addEventListener('submit', event => {event.preventDefault(); const query = event.target.q.value.trim(); if (query) clSearch(query);});
  clEl('#cl-search').addEventListener('submit', event => event.preventDefault());
  clEl('#cl-q').addEventListener('input', event => {
    clState.q = event.target.value.trim();
    clUrl();
    clearTimeout(clState.timer);
    clState.timer = setTimeout(() => {clMessage(''); clLoad();}, 250);
  });
  clRender();
  await clLoad();
}
clStart();
