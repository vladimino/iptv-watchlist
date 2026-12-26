// AIR-1113 (ADR 0296 decisions 1 and 5): «Возможные дубли» of «Люди»: pairs of programme People with the same name, one line per pair. A line opens the card of one of them with the merge confirmation of the other
// (the owner merge of src/admin/person-merge-client.js). It never merges by itself. «Это разные люди» on a line (AIR-1119)
// asks once with the films of both and then stores the pair as a queue preference; «Вернуть» takes it back. POST /api/admin/people/duplicates through `adminPost` is its only write.
// The pairs are computed over all programme People (about 26,000 rows), so they are read once per page visit, by themselves and beside the rest of the page (AIR-1196); a search hides the block and reads nothing again.
// `adminEscape` comes from the page script and `adminCall` and the person reads from the modules bundled with it.
const ADMIN_DUPLICATES_PAGE = 5;
const adminDuplicates = {seq: 0, host: null, visible: false, pairs: [], dismissed: [], people: new Map(), shown: ADMIN_DUPLICATES_PAGE, status: 'idle',
  // The one open question {key, pair, films, busy, error}, the pair just removed and whether the removed pairs are on screen.
  ask: null, said: null, listed: false, failed: null, restoring: false, deps: {}};
const adminDuplicatesKey = pair => pair.join(' ');

async function adminDuplicatesPerson(id) {
  const person = adminPersonDetailView(await adminCall(adminPersonPath(id), {}, {fetch: adminDuplicates.deps.fetch})).person;
  if (!person) return null;
  const name = (person.name && person.name.value) || adminPersonLatinName(person.originalName, person.aliases) || person.originalName || 'без имени';
  return {name, roles: person.roles || []};
}
// The two names (one when they are the same) and the roles of both.
function adminDuplicatesLabel(pair) {
  const sides = pair.map(id => adminDuplicates.people.get(id));
  if (sides.some(side => !side)) return null;
  return {name: [...new Set(sides.map(side => side.name))].join(' · '), roles: [...new Set(sides.flatMap(side => side.roles))], sides};
}
function adminDuplicatesQuestion(label, ask) {
  const films = list => (list === undefined ? 'Читаю фильмы…' : list === null ? 'фильмы не прочитаны' : adminEscape(list.join(', ') || 'фильмов нет'));
  const sides = label.sides.map((side, at) => `<p class="pl-note"><b>${adminEscape(side.name)}</b> (${adminPersonRoles(side.roles)}): ${films(ask.films && ask.films[at])}</p>`).join('');
  return `<li><div class="pc-confirm" role="group" aria-labelledby="admin-duplicates-question"><h4 id="admin-duplicates-question" tabindex="-1">Это разные люди?</h4>${sides}<p>Эта пара больше не будет предлагаться. Её можно вернуть.</p>`
    + (ask.error ? `<p class="pc-warn" role="alert">${adminEscape(ask.error)}</p>` : '')
    + `<div class="pc-actions"><button type="button" class="pc-button" data-different-confirm${ask.busy ? ' disabled' : ''}>Да, разные люди</button><button type="button" class="pc-link" data-different-cancel${ask.busy ? ' disabled' : ''}>Отмена</button></div></div></li>`;
}
function adminDuplicatesRow(pair) {
  const label = adminDuplicatesLabel(pair);
  if (!label) return '';
  const ask = adminDuplicates.ask;
  if (ask && ask.key === adminDuplicatesKey(pair)) return adminDuplicatesQuestion(label, ask);
  return `<li class="pl-pair"><button type="button" class="pl-row" data-duplicate="${adminEscape(pair[0])}" data-duplicate-partner="${adminEscape(pair[1])}"><span class="pl-name">${adminEscape(label.name)}</span><span class="pl-role">${adminPersonRoles(label.roles)}</span></button>`
    + `<button type="button" class="pc-link" data-different="${adminEscape(adminDuplicatesKey(pair))}">Это разные люди</button></li>`;
}
// «Вернуть»: for the pair just removed and in the list of all removed pairs.
function adminDuplicatesBack(pair, text) {
  return `<span class="pl-name">${adminEscape(text)}</span><button type="button" class="pc-link" data-different-restore="${adminEscape(adminDuplicatesKey(pair))}">Вернуть</button>`;
}
function adminDuplicatesRemoved(model) {
  const said = model.said && model.dismissed.find(pair => adminDuplicatesKey(pair) === model.said);
  const label = said && adminDuplicatesLabel(said);
  let html = label ? `<div class="pl-pair pl-said" role="status">${adminDuplicatesBack(said, 'Убрано: ' + label.name)}</div>` : '';
  if (model.failed) html += `<p class="pl-note" role="alert">${adminEscape(model.failed)}</p>`;
  if (!model.dismissed.length) return html;
  html += `<button type="button" class="pc-link pl-more" data-different-list aria-expanded="${model.listed}">${model.listed ? 'Скрыть «разные люди»' : 'Отмеченные как разные люди: ' + model.dismissed.length}</button>`;
  if (!model.listed) return html;
  return html + `<ul class="pl-list">${model.dismissed.map(pair => { const each = adminDuplicatesLabel(pair); return each ? `<li class="pl-pair">${adminDuplicatesBack(pair, each.name)}</li>` : ''; }).join('')}</ul>`;
}
function adminDuplicatesMarkup(model) {
  const title = '<h2 id="admin-duplicates-title" class="pl-title">Возможные дубли</h2>';
  if (model.status === 'idle') return '';
  if (model.status === 'loading') return title + '<p class="pl-note" role="status">Читаю…</p>';
  if (model.status === 'unavailable') return title + '<p class="pl-note" role="status">Список сейчас недоступен.</p>';
  if (model.status === 'error') return title + '<p class="pl-note" role="alert">Список не прочитан. <button type="button" class="pc-link" data-duplicates-restart>Повторить</button></p>';
  const rows = model.pairs.slice(0, model.shown).map(adminDuplicatesRow).join('');
  // Pairs whose People could not be read are not «no duplicates». The answer covers the People of the programme only.
  const empty = model.pairs.length ? '<p class="pl-note" role="alert">Имена не прочитаны. <button type="button" class="pc-link" data-duplicates-restart>Повторить</button></p>'
    : '<p class="pl-note" role="status">Среди людей из программы возможных дублей нет.</p>';
  const list = !rows ? empty
    : `<ul class="pl-list">${rows}</ul>` + (model.pairs.length > model.shown ? '<button type="button" class="pc-link pl-more" data-duplicates-more>Показать ещё</button>' : '');
  return title + list + adminDuplicatesRemoved(model);
}
function adminDuplicatesPaint() {
  const host = adminDuplicates.host;
  if (!host) return;
  host.innerHTML = adminDuplicatesMarkup(adminDuplicates);
  host.hidden = !adminDuplicates.visible;
}
// The names of the pairs on screen; a Person already read is not read again.
async function adminDuplicatesNames(seq) {
  // The removed pairs are named only when they are on screen.
  const removed = adminDuplicates.listed ? adminDuplicates.dismissed : adminDuplicates.dismissed.filter(pair => adminDuplicatesKey(pair) === adminDuplicates.said);
  const wanted = [...new Set([...adminDuplicates.pairs.slice(0, adminDuplicates.shown), ...removed].flat())].filter(id => !adminDuplicates.people.has(id));
  const read = await Promise.all(wanted.map(adminDuplicatesPerson));
  if (seq !== adminDuplicates.seq) return false;
  wanted.forEach((id, at) => { if (read[at]) adminDuplicates.people.set(id, read[at]); });
  return true;
}
async function adminDuplicatesLoad() {
  if (!adminDuplicates.host) return;
  const seq = ++adminDuplicates.seq;
  adminDuplicates.status = 'loading';
  adminDuplicates.ask = adminDuplicates.said = adminDuplicates.failed = null;
  adminDuplicatesPaint();
  const result = await adminCall('/people/duplicates', {}, {fetch: adminDuplicates.deps.fetch});
  if (seq !== adminDuplicates.seq) return;
  const body = result.body;
  adminDuplicates.people = new Map();
  const status = !result.ok || !body || !Array.isArray(body.pairs) ? 'error' : body.unavailable ? 'unavailable' : 'ready';
  adminDuplicates.pairs = status === 'ready' ? body.pairs : [];
  adminDuplicates.dismissed = status === 'ready' && Array.isArray(body.dismissed) ? body.dismissed : [];
  if (!await adminDuplicatesNames(seq)) return;
  adminDuplicates.status = status;
  adminDuplicatesPaint();
}
function adminDuplicatesFocus() {
  const heading = adminDuplicates.host && adminDuplicates.host.querySelector && adminDuplicates.host.querySelector('#admin-duplicates-question');
  if (heading && heading.focus) heading.focus();
}
// The question shows up to three films of each, so the owner can decide on the line.
async function adminDuplicatesAsk(pair) {
  const ask = adminDuplicates.ask = {key: adminDuplicatesKey(pair), pair};
  adminDuplicates.failed = null;
  adminDuplicatesPaint();
  adminDuplicatesFocus();
  const films = await Promise.all(pair.map(async id => {
    const read = await loadAdminPersonFilmography(id, {fetch: adminDuplicates.deps.fetch, limit: 3});
    return read.state === 'ready' ? read.films.filter(film => film.readable).slice(0, 3).map(film => `${film.title || film.titleFallback || film.originalTitle || 'без названия'}${film.year ? ` (${film.year})` : ''}`) : null;
  }));
  if (adminDuplicates.ask !== ask) return;
  ask.films = films;
  adminDuplicatesPaint();
  adminDuplicatesFocus();
}
// One POST. Repeating it is harmless, so a lost answer only asks to press again. The lists move in place: the pairs are not computed again.
async function adminDuplicatesSend(action, pair) {
  const result = await adminPost('/people/duplicates', {action, personIds: pair}, {fetch: adminDuplicates.deps.fetch});
  if (result.ok && result.body && result.body.ok) return null;
  return result.error === 'person_changed' ? 'Список устарел. Обновите страницу.' : 'Не получилось. Нажмите ещё раз.';
}
function adminDuplicatesMove(key, from, to) {
  const at = adminDuplicates[from].findIndex(pair => adminDuplicatesKey(pair) === key);
  if (at >= 0) adminDuplicates[to].unshift(...adminDuplicates[from].splice(at, 1));
}
async function adminDuplicatesDismiss() {
  const ask = adminDuplicates.ask;
  if (!ask || ask.busy) return;
  ask.busy = true; ask.error = null;
  adminDuplicatesPaint();
  const error = await adminDuplicatesSend('dismiss', ask.pair);
  ask.busy = false;
  // A list read again while the answer was on its way already shows what is stored.
  if (adminDuplicates.ask !== ask) return;
  if (error) ask.error = error;
  else { adminDuplicatesMove(ask.key, 'pairs', 'dismissed'); adminDuplicates.said = ask.key; adminDuplicates.ask = null; }
  if (await adminDuplicatesNames(adminDuplicates.seq)) adminDuplicatesPaint();
}
async function adminDuplicatesRestore(key) {
  const pair = adminDuplicates.dismissed.find(each => adminDuplicatesKey(each) === key);
  if (!pair || adminDuplicates.restoring) return;
  adminDuplicates.restoring = true;
  adminDuplicates.failed = null;
  const seq = adminDuplicates.seq;
  const error = await adminDuplicatesSend('restore', pair);
  adminDuplicates.restoring = false;
  if (seq !== adminDuplicates.seq) return;
  if (error) adminDuplicates.failed = error;
  else { adminDuplicatesMove(key, 'dismissed', 'pairs'); if (adminDuplicates.said === key) adminDuplicates.said = null; }
  if (await adminDuplicatesNames(seq)) adminDuplicatesPaint();
}
async function adminDuplicatesClick(event) {
  const target = event.target;
  if (!target || !target.closest) return null;
  if (target.closest('[data-duplicates-restart]')) return adminDuplicatesLoad();
  if (target.closest('[data-duplicates-more]')) {
    adminDuplicates.shown += ADMIN_DUPLICATES_PAGE;
    if (await adminDuplicatesNames(adminDuplicates.seq)) adminDuplicatesPaint();
    return null;
  }
  const different = target.closest('[data-different]');
  if (different) {
    const key = different.getAttribute('data-different');
    const pair = adminDuplicates.pairs.find(each => adminDuplicatesKey(each) === key);
    return pair ? adminDuplicatesAsk(pair) : null;
  }
  if (target.closest('[data-different-confirm]')) return adminDuplicatesDismiss();
  if (target.closest('[data-different-cancel]')) { adminDuplicates.ask = null; adminDuplicatesPaint(); return null; }
  const back = target.closest('[data-different-restore]');
  if (back) return adminDuplicatesRestore(back.getAttribute('data-different-restore'));
  if (target.closest('[data-different-list]')) {
    adminDuplicates.listed = !adminDuplicates.listed;
    if (await adminDuplicatesNames(adminDuplicates.seq)) adminDuplicatesPaint();
    return null;
  }
  const row = target.closest('[data-duplicate]');
  if (row) return adminDuplicates.deps.open(row.getAttribute('data-duplicate'), row.getAttribute('data-duplicate-partner'));
  return null;
}
function adminDuplicatesBind(host, open, deps) {
  if (!host) return;
  adminDuplicates.host = host;
  adminDuplicates.deps = {...(deps || {}), open};
  host.addEventListener('click', adminDuplicatesClick);
}
// After a merge or an undo the pairs have changed: an opened block is read again, a closed one stays unread.
function adminDuplicatesRefresh() {
  return adminDuplicates.status === 'idle' ? null : adminDuplicatesLoad();
}
// On screen in «Люди» without a search. The first time it is shown it is read; coming back reads nothing.
function adminDuplicatesSync(state) {
  if (!adminDuplicates.host) return;
  adminDuplicates.visible = state.view === 'people' && !state.q;
  // Not awaited: the page and the search do not wait for it.
  if (adminDuplicates.visible && adminDuplicates.status === 'idle') adminDuplicatesLoad();
  else adminDuplicatesPaint();
}
