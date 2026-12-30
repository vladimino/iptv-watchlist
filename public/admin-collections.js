// Admin section «Списки» (AIR-1264): exclusions with restore, sources and imports, unsettled import items. Nothing runs on page open but reads; every write is
// confirmed in place and sends one existing command of /api/collections. No identity workflow of its own: an item is never marked resolved by this page.
const CL_TABS = ['exclusions', 'history', 'unsettled'];
const CL_OUTCOMES = [['added', 'добавлено'], ['already_member', 'уже было'], ['excluded_local', 'скрыто в списке'], ['excluded_global', 'скрыто везде'], ['hidden_removed', 'убрано из каталога'], ['unresolved', 'не решено'], ['refused', 'отклонено'], ['pending', 'не обработано']];
const CL_STATES = {open: 'открыт', processed: 'обработан', closed: 'закрыт'};
const CL_REASONS = {identity_mismatch: 'переданные идентификаторы указывают на разное', film_unknown: 'такого фильма в каталоге нет', external_id_unknown: 'внешний идентификатор неизвестен', no_trusted_identity: 'нет надёжного идентификатора (название и год не считаются)', year_mismatch: 'год не совпадает', not_a_movie: 'в TMDB это не фильм', policy_excluded: 'такие фильмы в каталог не добавляются', title_missing: 'у записи TMDB нет названия'};
const CL_CURRENT = {admissible: 'Сейчас в каталоге нет; приём возможен по TMDB id', absent: 'Сейчас в каталоге нет', unidentified: 'Сейчас фильм по этим данным не определить', member: 'Сейчас фильм уже в этом списке', not_member: 'Сейчас фильм есть в каталоге, но не в этом списке', excluded_local: 'Сейчас фильм скрыт в этом списке', excluded_global: 'Сейчас фильм скрыт во всех списках', hidden_removed: 'Сейчас фильм убран из каталога'};
const CL_UNKNOWN = 'Неизвестно, сохранилось ли. Список перечитан: проверь его, прежде чем повторять.';
const CL_ADD_NOTE = 'Добавление будет ручным: источник за этим фильмом не записывается, и позиция импорта останется в этой вкладке.';
const clState = {tab: 'exclusions', collection: '', q: '', collections: [], data: null, confirm: null, busy: false, turn: 0, report: null, find: null};
const clEl = selector => document.querySelector(selector);
const clEsc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
const clDate = value => value ? new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Madrid', day: 'numeric', month: 'short', year: 'numeric'}).format(new Date(value)) : '';
const clFilm = (film, id) => `<a href="/admin/films?${new URLSearchParams({kind: 'film', id})}">${clEsc(film.title || 'Без названия')}</a>${film.year ? ` <span class="cl-dim">${clEsc(film.year)}</span>` : ''}`;
// A stored source address is provider text: only a web address becomes a link.
const clSource = (name, url) => /^https?:\/\//i.test(url || '') ? `<a href="${clEsc(url)}" target="_blank" rel="noopener noreferrer">${clEsc(name)}</a>` : clEsc(name);
const clCounts = counts => CL_OUTCOMES.filter(([key]) => counts?.[key]).map(([key, name]) => `${name}: ${counts[key]}`).join(' · ') || 'позиций нет';
// A Film title of the catalogue search is a value object; the other reads give a plain string.
const clTitle = film => [film?.title?.value, film?.title, film?.originalTitle].find(value => typeof value === 'string' && value) || 'Без названия';
const clNames = list => list.map(item => `«${item.name}»`).join(', ');
function clMessage(text, failed) {
  const node = clEl('#cl-message');
  node.hidden = !text;
  node.textContent = text || '';
  node.className = 'admin-note' + (failed ? ' is-failed' : '');
  if (text) node.focus();
}
// One pending confirmation at a time; it stands under the row that asked for it.
const clButton = (key, label, quiet = true) => `<button type="button" class="pc-button${quiet ? ' is-quiet' : ''}" data-ask="${clEsc(key)}"${clState.busy ? ' disabled' : ''}>${label}</button>`;
const clAsk = key => clState.confirm?.key === key ? `<div class="pc-confirm cl-confirm"><p>${clEsc(clState.confirm.text)}</p><div class="ch-actions"><button type="button" class="pc-button" data-yes${clState.busy ? ' disabled' : ''}>${clState.busy ? 'Сохраняю…' : clEsc(clState.confirm.yes)}</button><button type="button" class="pc-button is-quiet" data-no${clState.busy ? ' disabled' : ''}>Отмена</button></div></div>` : '';

// ---- exclusions ----
const clMatches = title => !clState.q || String(title || '').toLocaleLowerCase('ru').includes(clState.q.toLocaleLowerCase('ru'));
function clExclusionRows() {
  const only = clState.collection;
  return clState.data.items.filter(film => clMatches(film.title) && (!only || film.local.some(item => item.collectionId === only) || (film.global && film.memberOf.some(item => item.collectionId === only))));
}
function clExclusionHtml(film) {
  const hidden = new Set(film.local.map(item => item.collectionId));
  const provenance = film.memberOf.map(item => `«${clEsc(item.name)}»: ${[item.sources.length ? 'источников ' + item.sources.length : '', item.manual ? 'добавлен вручную' : ''].filter(Boolean).join(', ')}`).join('; ');
  const rows = [];
  if (film.global) rows.push(`<div class="cl-line"><span><b>Скрыт во всех списках</b> <span class="cl-dim">${clDate(film.global.excludedAt)}</span></span>${clButton('global:' + film.filmId, 'Вернуть везде')}</div>${clAsk('global:' + film.filmId)}`);
  for (const item of film.local) {
    if (clState.collection && item.collectionId !== clState.collection) continue;
    const key = `local:${item.collectionId}:${film.filmId}`;
    rows.push(`<div class="cl-line"><span>Скрыт в «${clEsc(item.name)}» <span class="cl-dim">${clDate(item.excludedAt)}</span></span>${clButton(key, 'Вернуть в этот список')}</div>${clAsk(key)}`);
  }
  const back = film.memberOf.filter(item => !hidden.has(item.collectionId));
  return `<li class="cl-item"><h2>${clFilm(film, film.filmId)}</h2>${film.removed ? '<p class="cl-dim">Убран из каталога: в списках не появится, пока не восстановлен.</p>' : ''}${rows.join('')}<p class="cl-dim">${provenance ? 'Происхождение: ' + provenance : 'Ни в одном списке не записан'}${film.global && back.length ? ` · после общего возврата: ${clEsc(clNames(back))}` : ''}</p></li>`;
}
function clRestoreAsk(key) {
  // Ids hold colons, so the key is matched whole and never split.
  const film = clState.data.items.find(item => key === 'global:' + item.filmId || item.local.some(list => key === `local:${list.collectionId}:${item.filmId}`));
  const filmId = film.filmId, kind = key === 'global:' + filmId ? 'global' : 'local';
  const name = film.title || 'Без названия';
  if (kind === 'global') {
    const hidden = new Set(film.local.map(item => item.collectionId));
    const back = film.memberOf.filter(item => !hidden.has(item.collectionId));
    return {key, yes: 'Вернуть везде', command: {action: 'restore_global', filmId},
      text: `Снять общий запрет с «${name}»? ` + (back.length ? `Вернётся в ${clNames(back)}.` : 'Ни в один список он сейчас не вернётся.') + (film.local.length ? ` Останется скрыт в ${clNames(film.local)}: там отдельное исключение.` : '') + (film.removed ? ' Фильм убран из каталога и не появится, пока не восстановлен.' : ''),
      done: () => `Общий запрет с «${name}» снят.`};
  }
  const list = film.local.find(item => key === `local:${item.collectionId}:${filmId}`);
  const collectionId = list.collectionId;
  return {key, yes: 'Вернуть', command: {action: 'restore', collectionId, filmId},
    text: `Вернуть «${name}» в «${list.name}»?` + (film.global ? ' Общий запрет сильнее: фильм не появится, пока он не снят.' : ''),
    done: body => body.visibility === 'active' ? `«${name}» снова в «${list.name}».`
      : body.visibility === 'excluded_global' ? `Исключение в «${list.name}» снято, но фильм всё ещё скрыт во всех списках.`
      : body.visibility === 'hidden_removed' ? `Исключение в «${list.name}» снято, но фильм убран из каталога и не показывается.`
      : `Исключение в «${list.name}» снято. В этом списке фильм не записан.`};
}

// ---- sources and imports ----
function clImportHtml(item) {
  const key = item.importKey, open = clState.report?.importKey === key;
  const actions = item.state === 'open' ? `<div class="ch-actions">${clButton('step:' + key, 'Продолжить импорт')}${clButton('close:' + key, 'Закрыть импорт')}</div>${clAsk('step:' + key)}${clAsk('close:' + key)}` : '';
  return `<li class="cl-item"><h2>${clSource(item.sourceName, item.sourceUrl)} → «${clEsc(item.collectionName)}»</h2><p class="cl-dim">${clDate(item.startedAt)} · ${CL_STATES[item.state] || clEsc(item.state)} · ${clEsc(key)}</p><p>${clCounts(item.counts)}</p><button type="button" class="pc-link" data-report="${clEsc(key)}" aria-expanded="${open}">${open ? 'Скрыть отчёт' : 'Отчёт'}</button>${open ? clReportHtml() : ''}${actions}</li>`;
}
function clReportHtml() {
  const report = clState.report;
  if (report.error) return '<p class="pl-note" role="alert">Отчёт не прочитался.</p>';
  if (!report.body) return '<p class="pl-note" role="status">Читаю…</p>';
  const {body, items, next} = report;
  return `<p class="cl-dim">Новых фильмов в каталоге: ${body.newlyAdmittedFilms} · в списке сейчас ${body.size.after}, без добавленных этим импортом ${body.size.before}</p>
    <ul class="cl-positions">${items.map(item => `<li><span>${clEsc(item.supplied.title || item.itemKey)}${item.supplied.year ? ' ' + clEsc(item.supplied.year) : ''}</span><span class="cl-dim">${(CL_OUTCOMES.find(entry => entry[0] === item.outcome) || [0, item.outcome])[1]}${item.sourceIsNew ? ', новый источник' : ''}${item.reason ? ': ' + clEsc(CL_REASONS[item.reason] || item.reason) : ''}</span></li>`).join('')}</ul>${next ? '<button type="button" class="pc-link" data-report-more>Показать ещё</button>' : ''}`;
}
function clHistoryHtml() {
  const {sources, imports, more} = clState.data;
  return `<h2 class="pl-title">Источники</h2>${sources.length ? `<ul class="pl-list">${sources.map(item => `<li class="cl-item">${clSource(item.name, item.url)}<p class="cl-dim">«${clEsc(item.collectionName)}» · фильмов: ${item.films}</p></li>`).join('')}</ul>` : '<p class="pl-note">Источников пока нет.</p>'}
    <h2 class="pl-title">Импорты</h2>${imports.length ? `<ul class="pl-list">${imports.map(clImportHtml).join('')}</ul>` : '<p class="pl-note">Импортов пока нет.</p>'}${more ? '<p class="pl-note">Показаны последние 200. Выбери список, чтобы увидеть старые.</p>' : ''}`;
}

// ---- unsettled ----
const clItemId = item => JSON.stringify([item.importKey, item.itemKey]);
function clFindHtml(item) {
  const find = clState.find;
  if (find?.id !== clItemId(item)) return '';
  const results = find.results === null ? '<p class="pl-note" role="alert">Поиск не ответил.</p>' : (find.results || []).slice(0, 8).map(film => {
    const title = clTitle(film), key = 'add:' + film.filmId;
    return `<li><div class="cl-line"><span>${clEsc(title)} <span class="cl-dim">${clEsc(film.year || '')}</span></span>${clButton(key, 'Выбрать')}</div>${clAsk(key)}</li>`;
  }).join('') || (find.results ? `<li class="pl-note">${find.more ? 'Пока ничего не найдено, поиск не дошёл до конца. Уточни название.' : 'Ничего не найдено.'}</li>` : '');
  return `<form class="cl-find" data-find><input class="pc-input" name="q" aria-label="Найти фильм в каталоге" value="${clEsc(find.q)}" autocomplete="off"><button class="pc-button is-quiet">Искать</button></form><ul class="cl-positions">${results}</ul>`;
}
function clUnsettledHtml(item) {
  const supplied = item.supplied, current = item.current, id = clItemId(item);
  const ids = [supplied.tmdbId ? `<a href="https://www.themoviedb.org/movie/${encodeURIComponent(supplied.tmdbId)}" target="_blank" rel="noopener noreferrer">TMDB ${clEsc(supplied.tmdbId)}</a>` : '', supplied.externalScheme ? clEsc(supplied.externalScheme + ' ' + supplied.externalValue) : '', clEsc(supplied.filmId || '')].filter(Boolean).join(' · ');
  const now = (CL_CURRENT[current.state] || current.state) + (current.filmId ? ': ' + clFilm(current, current.filmId) : '');
  const direct = current.state === 'not_member' ? 'now:' + id : '';
  const resume = item.importState === 'open' ? `${clButton('step:' + item.importKey + '\n' + id, 'Продолжить импорт')}${clButton('close:' + item.importKey + '\n' + id, 'Закрыть импорт')}` : '';
  return `<li class="cl-item" data-item="${clEsc(id)}"><h2>${clEsc(supplied.title || item.itemKey)}${supplied.year ? ` <span class="cl-dim">${clEsc(supplied.year)}</span>` : ''}</h2>
    <p><b>${item.outcome === 'pending' ? 'Не обработано' : item.outcome === 'refused' ? 'Отклонено' : 'Не решено'}</b>${item.reason ? ': ' + clEsc(CL_REASONS[item.reason] || item.reason) : ''}</p><p>${now}</p>
    <p class="cl-dim">«${clEsc(item.collectionName)}» · ${clSource(item.sourceName, item.sourceUrl)} · импорт ${CL_STATES[item.importState]} ${clDate(item.startedAt)}${ids ? ' · ' + ids : ''}</p>
    <div class="ch-actions">${direct ? clButton(direct, 'Добавить этот фильм вручную') : ''}<button type="button" class="pc-button is-quiet" data-search="${clEsc(id)}">Найти фильм и добавить</button>${resume}</div>
    ${clAsk(direct)}${clAsk('step:' + item.importKey + '\n' + id)}${clAsk('close:' + item.importKey + '\n' + id)}${clFindHtml(item)}</li>`;
}
function clAskFor(key) {
  if (clState.tab === 'exclusions') return clRestoreAsk(key);
  if (key.startsWith('add:') || key.startsWith('now:')) {
    const item = clState.data.items.find(entry => clItemId(entry) === (key.startsWith('now:') ? key.slice(4) : clState.find.id));
    const filmId = key.startsWith('add:') ? key.slice(4) : item.current.filmId;
    const found = key.startsWith('add:') ? (clState.find.results || []).find(film => film.filmId === filmId) : item.current;
    const name = clTitle(found);
    return {key, yes: 'Добавить вручную', command: {action: 'add', collectionId: item.collectionId, filmId}, text: `Добавить «${name}» в «${item.collectionName}»? ${CL_ADD_NOTE}`,
      done: body => body.visibility === 'active' ? `«${name}» ${body.changed ? 'добавлен вручную' : 'уже был добавлен вручную'} в «${item.collectionName}». Позиция импорта осталась как была.`
        : `Добавление записано, но «${name}» в списке не виден: ${body.visibility === 'excluded_global' ? 'он скрыт во всех списках' : body.visibility === 'excluded_local' ? 'он скрыт в этом списке' : 'он убран из каталога'}.`};
  }
  const [kind] = key.split(':'), importKey = key.slice(kind.length + 1).split('\n')[0];
  if (kind === 'close') return {key, yes: 'Закрыть', command: {action: 'import_close', importKey}, text: 'Закрыть импорт? Необработанные позиции останутся необработанными, продолжить его будет нельзя.', done: () => 'Импорт закрыт.'};
  return {key, yes: 'Продолжить', step: importKey, text: 'Сделать следующий шаг импорта? Сервер примет в каталог не больше пяти новых фильмов за раз.',
    done: body => body.import.state !== 'open' && !body.step.settled && !body.step.admissionAttempts ? `Импорт уже ${CL_STATES[body.import.state]}: шаг не выполнялся.`
      : `Шаг выполнен: решено позиций ${body.step.settled}, не обработано ${body.counts.pending || 0}.` + (body.step.stoppedBy ? ' Шаг остановлен до конца.' : '')};
}
// The `import` command is keyed by its content: the stored items are read back and sent unchanged.
async function clImportCommand(importKey) {
  const source = (clState.data.imports || clState.data.items).find(item => item.importKey === importKey);
  const items = [];
  let after = '', head = null;
  do {
    const page = await collectionsGet('/imports/' + encodeURIComponent(importKey), {limit: 200, after});
    if (!page.ok) return null;
    head = page.body.import;
    for (const item of page.body.items) items.push(Object.fromEntries(Object.entries({itemKey: item.itemKey, ...item.supplied}).filter(([, value]) => value !== null)));
    after = page.body.next;
  } while (after);
  return {action: 'import', importKey, collectionId: head.collectionId, source: {sourceKey: head.sourceKey, name: source.sourceName, url: source.sourceUrl}, items};
}
async function clConfirmed() {
  const asked = clState.confirm;
  if (!asked || clState.busy) return;
  clState.busy = true;
  clRender();
  const command = asked.command || await clImportCommand(asked.step);
  const result = command ? await collectionsPost(command) : null;
  clState.busy = false;
  clState.confirm = null;
  await clLoad();
  if (!result) clMessage('Не удалось прочитать позиции импорта. Ничего не изменено.', true);
  else if (result.ok) clMessage(asked.done(result.body));
  else clMessage(collectionsUnknown(result) ? CL_UNKNOWN : `Не получилось (${result.error}). Ничего не изменено.`, true);
}

// ---- the limits of the overview ----
const CL_LIMITS = [{key: 'collections.near_percent', input: '#cl-near', max: 50}, {key: 'collections.few_count', input: '#cl-few', max: 999}];
const clLimits = {items: null, busy: false};
function clLimitsShow(values, status) {
  const items = values?.editable?.available ? values.editable.items : null;
  clLimits.items = items;
  for (const limit of CL_LIMITS) {
    clEl(limit.input).value = items ? items[limit.key].value : '';
    clEl(limit.input).disabled = !items;
  }
  clEl('#cl-limits-save').disabled = !items;
  clEl('#cl-limits-status').textContent = items ? status || '' : 'Сохранённые пороги не прочитаны: менять их сейчас нельзя.';
}
async function clLimitsLoad(status) {
  const answer = await collectionsLimitsGet();
  clLimitsShow(answer.status === 200 ? answer.body : null, status);
}
async function clLimitsSave() {
  if (clLimits.busy || !clLimits.items) return;
  const wanted = CL_LIMITS.map(limit => ({...limit, value: Number(clEl(limit.input).value), item: clLimits.items[limit.key]}));
  if (wanted.some(limit => !Number.isInteger(limit.value) || limit.value < 1 || limit.value > limit.max)) {
    clEl('#cl-limits-status').textContent = 'Нужны целые числа: процент от 1 до 50, фильмы от 1 до 999.';
    return;
  }
  const changed = wanted.filter(limit => limit.value !== limit.item.value);
  if (!changed.length) {clEl('#cl-limits-status').textContent = 'Нечего сохранять.'; return;}
  clLimits.busy = true;
  clEl('#cl-limits-save').disabled = true;
  let message = 'Сохранено.';
  for (const limit of changed) {
    const answer = await collectionsLimitPost({key: limit.key, value: limit.value === limit.item.default ? null : limit.value, expectedRevision: limit.item.revision});
    if (answer.status === 200 && answer.body?.outcome === 'applied') continue;
    message = answer.status === 409 && answer.body?.outcome === 'rejected' ? 'Значение уже изменилось в другом месте. Показано то, что записано сейчас.'
      : 'Сайт не подтвердил запись. Показано то, что записано сейчас.';
    break;
  }
  clLimits.busy = false;
  await clLimitsLoad(message);
}

// ---- page ----
function clRender() {
  for (const button of document.querySelectorAll('#cl-tabs button')) button.setAttribute('aria-pressed', String(button.dataset.tab === clState.tab));
  clEl('#cl-q').hidden = clState.tab !== 'exclusions';
  const node = clEl('#cl-content'), data = clState.data;
  if (!data) {node.innerHTML = ''; return;}
  if (clState.tab === 'history') node.innerHTML = clHistoryHtml();
  else if (clState.tab === 'unsettled') node.innerHTML = data.items.length ? `<ul class="pl-list">${data.items.map(clUnsettledHtml).join('')}</ul>${data.next ? '<button type="button" class="pc-link pl-more" data-more>Показать ещё</button>' : ''}` : '<p class="pl-note">Нерешённых позиций нет.</p>';
  else {
    const rows = clExclusionRows();
    node.innerHTML = rows.length ? `<ul class="pl-list">${rows.map(clExclusionHtml).join('')}</ul>` : `<p class="pl-note">${data.items.length ? 'Ничего не найдено.' : 'Исключений нет.'}</p>`;
  }
}
async function clLoad() {
  const turn = ++clState.turn, tab = clState.tab;
  clEl('#cl-loading').hidden = false;
  const result = tab === 'exclusions' ? await collectionsGet('/exclusions', {detail: 1}) : await collectionsGet('/' + tab, {collectionId: clState.collection});
  if (turn !== clState.turn) return;
  clEl('#cl-loading').hidden = true;
  Object.assign(clState, {data: result.ok ? result.body : null, report: null, find: null});
  clRender();
  if (!result.ok) clMessage('Не удалось прочитать. Обнови страницу.', true);
}
function clUrl() {
  const params = new URLSearchParams(location.search);
  for (const [name, value] of [['tab', clState.tab === 'exclusions' ? '' : clState.tab], ['list', clState.collection], ['q', clState.q]]) value ? params.set(name, value) : params.delete(name);
  history.replaceState(history.state, '', location.pathname + (String(params) ? '?' + params : ''));
}
function clSwitch() {
  Object.assign(clState, {data: null, confirm: null});
  clMessage('');
  clUrl();
  clRender();
  clLoad();
}
async function clReport(importKey, more) {
  const report = more ? clState.report : (clState.report = {importKey, items: []});
  clRender();
  const page = await collectionsGet('/imports/' + encodeURIComponent(importKey), {limit: 50, after: more ? report.next : ''});
  if (clState.report !== report) return;
  if (!page.ok) report.error = true;
  else Object.assign(report, {body: page.body, items: [...report.items, ...page.body.items], next: page.body.next});
  clRender();
}
async function clClick(event) {
  const target = event.target.closest('button');
  if (!target) return;
  if (target.dataset.tab) {if (target.dataset.tab !== clState.tab) {clState.tab = target.dataset.tab; clSwitch();}}
  else if ('ask' in target.dataset) {clState.confirm = clAskFor(target.dataset.ask); clMessage(''); clRender();}
  else if ('yes' in target.dataset) await clConfirmed();
  else if ('no' in target.dataset) {clState.confirm = null; clRender();}
  else if (target.dataset.report) {
    if (clState.report?.importKey === target.dataset.report) {clState.report = null; clRender();}
    else await clReport(target.dataset.report);
  } else if ('reportMore' in target.dataset) await clReport(clState.report.importKey, true);
  else if (target.dataset.search) {
    const item = clState.data.items.find(entry => clItemId(entry) === target.dataset.search);
    Object.assign(clState, {find: {id: target.dataset.search, q: clQuery(item.supplied.title || ''), results: undefined}, confirm: null});
    clRender();
    if (clState.find.q) await clSearch(clState.find.q);
  } else if ('more' in target.dataset) {
    const data = clState.data;
    target.disabled = true;
    const page = await collectionsGet('/unsettled', {collectionId: clState.collection, ...data.next});
    if (clState.data !== data) return;
    if (!page.ok) {clMessage('Не удалось прочитать дальше.', true); target.disabled = false; return;}
    Object.assign(data, {items: [...data.items, ...page.body.items], next: page.body.next});
    clRender();
  }
}
// The catalogue search refuses (400) more than 200 characters or 8 words, so a long stored title is cut and shown as cut.
function clQuery(text) {
  const ninth = [...String(text).matchAll(/[\p{L}\p{N}\p{M}]+/gu)][8];
  return [...(ninth ? String(text).slice(0, ninth.index) : String(text))].slice(0, 200).join('').trim();
}
async function clSearch(query) {
  const find = clState.find;
  find.q = clQuery(query);
  const answer = await collectionsFindFilm(find.q);
  if (clState.find !== find) return;
  Object.assign(find, {results: answer && answer.films, more: answer?.more});
  clRender();
}
async function clStart() {
  const params = new URLSearchParams(location.search);
  clState.tab = CL_TABS.includes(params.get('tab')) ? params.get('tab') : 'exclusions';
  clState.q = params.get('q') || '';
  clEl('#cl-q').value = clState.q;
  clEl('#cl-limits').addEventListener('submit', event => {event.preventDefault(); clLimitsSave();});
  clLimitsLoad();
  clEl('.cl').addEventListener('click', clClick);
  clEl('#cl-content').addEventListener('submit', event => {event.preventDefault(); const query = event.target.q.value.trim(); if (query) clSearch(query);});
  clEl('#cl-q').addEventListener('input', event => {clState.q = event.target.value.trim(); clState.confirm = null; clUrl(); if (clState.tab === 'exclusions') clRender();});
  clEl('#cl-collection').addEventListener('change', event => {clState.collection = event.target.value; clSwitch();});
  const lists = await collectionsGet('');
  if (lists.ok) {
    clState.collections = lists.body.items;
    clEl('#cl-collection').innerHTML = '<option value="">Все списки</option>' + clState.collections.map(item => `<option value="${clEsc(item.id)}">${clEsc(item.name)}</option>`).join('');
    clState.collection = clState.collections.some(item => item.id === params.get('list')) ? params.get('list') : '';
    clEl('#cl-collection').value = clState.collection;
  }
  clRender();
  await clLoad();
}
clStart();
