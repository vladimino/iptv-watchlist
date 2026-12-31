// AIR-1113 (ADR 0296 decisions 1 and 5): «Возможные дубли» of «Люди»: pairs of programme People with the same name, one line per pair. A line opens the card of one of them with the merge confirmation of the other
// (the owner merge of src/admin/person-merge-client.js). It never merges by itself. «Это разные люди» of that confirmation
// (AIR-1119) stores the pair as a queue preference through `adminPost` here, so the answer is applied even when the card is gone; «Вернуть» takes it back. POST /api/admin/people/duplicates is the only write.
// The pairs are computed over all programme People (about 26,000 rows), so they are read once per page visit, by themselves and beside the rest of the page (AIR-1196); a search hides the block and reads nothing again.
// `adminEscape` comes from the page script and `adminCall` and the person reads from the modules bundled with it.
// The first page is five pairs, as each line costs up to two Person reads on a visit; a press of «Показать ещё» adds twenty (at most forty reads, two at a time).
const ADMIN_DUPLICATES_PAGE = 5;
const ADMIN_DUPLICATES_MORE = 20;
const adminDuplicates = {seq: 0, host: null, visible: false, pairs: [], people: new Map(), shown: ADMIN_DUPLICATES_PAGE, status: 'idle', dismissed: [],
  // AIR-1310: the pairs that merge by themselves, listed only on request.
  auto: [], autoEnabled: false, autoListed: false, autoShown: ADMIN_DUPLICATES_PAGE,
  // The pair just removed {pair, name}, whether all removed pairs are on screen, and a refused «Вернуть».
  // The line whose card was opened {key, id}, and whether a further page is being read.
  selected: null, reading: false,
  said: null, listed: false, failed: null, restoring: false, loading: null, deps: {}};
// The two ids of a pair in either order.
const adminDuplicatesKey = pair => [...pair].sort().join(' ');

async function adminDuplicatesPerson(id) {
  const person = adminPersonDetailView(await adminCall(adminPersonPath(id), {}, adminListOptions(adminDuplicates.deps.fetch))).person;
  if (!person) return null;
  const name = (person.name && person.name.value) || adminPersonLatinName(person.originalName, person.aliases) || person.originalName || 'без имени';
  return {name, roles: person.roles || [], gender: person.gender, films: person.counters ? person.counters.films : null};
}
// The two names (one when they are the same) and the roles of both; null while a Person is not read.
function adminDuplicatesLabel(pair) {
  const sides = pair.map(id => adminDuplicates.people.get(id));
  if (sides.some(side => !side)) return null;
  return {name: [...new Set(sides.map(side => side.name))].join(' · '), roles: [...new Set(sides.flatMap(side => side.roles))],
    // Both counts in the order of the pair, or neither.
    films: sides.every(side => Number.isInteger(side.films)) ? sides.map(side => adminPersonFilmCount(side.films)).join(' vs ') : '', gender: sides.every(side => side.gender === 'female') ? 'female' : undefined};
}
function adminDuplicatesRow(pair) {
  const label = adminDuplicatesLabel(pair);
  if (!label) return '';
  const current = adminDuplicates.selected && adminDuplicates.selected.key === adminDuplicatesKey(pair) ? ' aria-current="true"' : '';
  return `<li><button type="button" class="pl-row"${current} data-duplicate="${adminEscape(pair[0])}" data-duplicate-partner="${adminEscape(pair[1])}"><span class="pl-name">${adminEscape(label.name)}</span><span class="pl-role">${[adminPersonRoles(label.roles, label.gender), label.films].filter(Boolean).join(' · ')}</span></button></li>`;
}
// «Вернуть»: for the pair just removed and in the list of all removed pairs.
function adminDuplicatesBack(pair, text) {
  return `<span class="pl-name">${adminEscape(text)}</span><button type="button" class="pc-link" data-different-restore="${adminEscape(adminDuplicatesKey(pair))}">Вернуть</button>`;
}
function adminDuplicatesSaid(model) {
  const said = model.said ? `<div class="pl-pair pl-said" role="status">${adminDuplicatesBack(model.said.pair, 'Разные люди: ' + model.said.name)}</div>` : '';
  return said + (model.failed ? `<p class="pl-note" role="alert">${adminEscape(model.failed)}</p>` : '');
}
// AIR-1310: what merges by itself stays out of the list; before the merge is switched on the owner looks through it here.
function adminDuplicatesAuto(model) {
  if (!model.auto || !model.auto.length) return '';
  const label = (model.autoEnabled ? 'Объединятся сами, пар: ' : 'Объединятся сами после включения, пар: ') + model.auto.length;
  const toggle = `<button type="button" class="pc-link pl-more" data-auto-list aria-expanded="${model.autoListed}">${model.autoListed ? 'Скрыть объединяемые' : label}</button>`;
  if (!model.autoListed) return toggle;
  const more = model.auto.length > model.autoShown ? '<button type="button" class="pc-link pl-more" data-auto-more>Показать ещё из объединяемых</button>' : '';
  return toggle + `<ul class="pl-list">${model.auto.slice(0, model.autoShown).map(adminDuplicatesRow).join('')}</ul>` + more;
}
// A pair whose names cannot be read is still listed, so it can be taken back.
function adminDuplicatesRemoved(model) {
  if (!model.dismissed.length) return '';
  const toggle = `<button type="button" class="pc-link pl-more" data-different-list aria-expanded="${model.listed}">${model.listed ? 'Скрыть «разные люди»' : 'Отмеченные как разные люди: ' + model.dismissed.length}</button>`;
  if (!model.listed) return toggle;
  return toggle + `<ul class="pl-list">${model.dismissed.map(pair => { const label = adminDuplicatesLabel(pair); return `<li class="pl-pair">${adminDuplicatesBack(pair, label ? label.name : 'Имена не прочитаны')}</li>`; }).join('')}</ul>`;
}
function adminDuplicatesMarkup(model) {
  const title = '<h2 id="admin-duplicates-title" class="pl-title">Возможные дубли</h2>';
  if (model.status === 'idle') return '';
  const head = title + adminDuplicatesSaid(model);
  if (model.status === 'loading') return head + '<p class="pl-note" role="status">Читаю…</p>';
  if (model.status === 'unavailable') return head + '<p class="pl-note" role="status">Список сейчас недоступен. <button type="button" class="pc-link" data-duplicates-restart>Повторить</button></p>';
  if (model.status === 'error') return head + '<p class="pl-note" role="alert">Список не прочитан. <button type="button" class="pc-link" data-duplicates-restart>Повторить</button></p>';
  const rows = model.pairs.slice(0, model.shown).map(adminDuplicatesRow).join('');
  // Pairs whose People could not be read are not «no duplicates». The answer covers the People of the programme only.
  const empty = model.pairs.length ? '<p class="pl-note" role="alert">Имена не прочитаны. <button type="button" class="pc-link" data-duplicates-restart>Повторить</button></p>'
    // Nothing is left to the owner, but the pairs above are still duplicates.
    : model.auto.length ? '' : '<p class="pl-note" role="status">Среди людей из программы возможных дублей нет.</p>';
  const list = !rows ? empty
    : `<ul class="pl-list">${rows}</ul>` + (model.pairs.length > model.shown ? '<button type="button" class="pc-link pl-more" data-duplicates-more>Показать ещё</button>' : '');
  // What merges by itself stands above the manual lines, so a long list does not bury it.
  // Under an unfolded auto list the manual lines need their own start, or they read as its continuation.
  const manual = rows && model.autoListed && model.auto.length ? '<p class="pl-manual">Проверить вручную</p>' : '';
  return head + adminDuplicatesAuto(model) + manual + list + adminDuplicatesRemoved(model);
}
function adminDuplicatesPaint() {
  const host = adminDuplicates.host;
  if (!host) return;
  host.innerHTML = adminDuplicatesMarkup(adminDuplicates);
  host.hidden = !adminDuplicates.visible;
}
// The names of the pairs on screen; a Person already read is not read again.
async function adminDuplicatesNames(seq) {
  const removed = adminDuplicates.listed ? adminDuplicates.dismissed : [];
  const auto = adminDuplicates.autoListed ? adminDuplicates.auto.slice(0, adminDuplicates.autoShown) : [];
  const wanted = [...new Set([...adminDuplicates.pairs.slice(0, adminDuplicates.shown), ...auto, ...removed].flat())].filter(id => !adminDuplicates.people.has(id));
  // A read still waiting for the gate is not made once a newer list was asked.
  const read = await Promise.all(wanted.map(id => adminListRead(() => (seq === adminDuplicates.seq ? adminDuplicatesPerson(id) : null))));
  if (seq !== adminDuplicates.seq) return false;
  wanted.forEach((id, at) => { if (read[at]) adminDuplicates.people.set(id, read[at]); });
  return true;
}
// The line of the opened card is marked in place, so the pressed button stays in the document.
function adminDuplicatesMark() {
  const host = adminDuplicates.host;
  if (!host || !host.querySelectorAll) return;
  for (const row of host.querySelectorAll('[data-duplicate]')) {
    if (adminDuplicates.selected && adminDuplicatesKey([row.getAttribute('data-duplicate'), row.getAttribute('data-duplicate-partner')]) === adminDuplicates.selected.key) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
  }
}
// One further page at a time: presses while its names are read add nothing.
async function adminDuplicatesFurther(count) {
  if (adminDuplicates.reading) return null;
  adminDuplicates.reading = true;
  adminDuplicates[count] += ADMIN_DUPLICATES_MORE;
  try {
    if (await adminDuplicatesNames(adminDuplicates.seq)) adminDuplicatesPaint();
  } finally {
    adminDuplicates.reading = false;
  }
  return null;
}
function adminDuplicatesLoad() {
  adminDuplicates.loading = adminDuplicatesFetch();
  return adminDuplicates.loading;
}
// Settles when the list asked for last is answered, with its names: the other list of the page starts only then.
async function adminDuplicatesSettled() {
  let waited = null;
  while (waited !== adminDuplicates.loading) { waited = adminDuplicates.loading; await waited; }
}
async function adminDuplicatesFetch() {
  if (!adminDuplicates.host) return;
  const seq = ++adminDuplicates.seq;
  adminDuplicates.status = 'loading';
  adminDuplicatesPaint();
  const result = await adminCall('/people/duplicates', {}, adminListOptions(adminDuplicates.deps.fetch));
  if (seq !== adminDuplicates.seq) return;
  const body = result.body;
  adminDuplicates.people = new Map();
  const status = !result.ok || !body || !Array.isArray(body.pairs) ? 'error' : body.unavailable ? 'unavailable' : 'ready';
  adminDuplicates.pairs = status === 'ready' ? body.pairs : [];
  adminDuplicates.dismissed = status === 'ready' && Array.isArray(body.dismissed) ? body.dismissed : [];
  adminDuplicates.auto = status === 'ready' && Array.isArray(body.auto) ? body.auto : [];
  adminDuplicates.autoEnabled = !!(body && body.autoEnabled);
  if (!await adminDuplicatesNames(seq)) return;
  adminDuplicates.status = status;
  adminDuplicatesPaint();
}
// One POST. Repeating it is harmless, so a lost answer only asks to press again.
async function adminDuplicatesSend(action, pair) {
  const result = await adminPost('/people/duplicates', {action, personIds: pair}, {fetch: adminDuplicates.deps.fetch});
  if (result.ok && result.body && result.body.ok) return null;
  return result.error === 'person_changed' ? 'Список устарел. Обновите страницу.' : 'Не получилось. Нажмите ещё раз.';
}
function adminDuplicatesMove(key, from, to) {
  const at = adminDuplicates[from].findIndex(pair => adminDuplicatesKey(pair) === key);
  if (at >= 0) adminDuplicates[to].unshift(...adminDuplicates[from].splice(at, 1));
}
// «Это разные люди» of the merge confirmation. -> null when stored, else the text for the owner. A stored answer is applied whatever is on screen by now.
async function adminDuplicatesDismiss(pair, name) {
  const error = await adminDuplicatesSend('dismiss', pair);
  if (error) return error;
  adminDuplicates.said = {pair, name};
  adminDuplicates.failed = null;
  const key = adminDuplicatesKey(pair);
  adminDuplicatesMove(key, adminDuplicates.auto.some(each => adminDuplicatesKey(each) === key) ? 'auto' : 'pairs', 'dismissed');
  // A list not read yet, or being read (its answer may be older than this write), is read now.
  if (adminDuplicates.status !== 'ready') adminDuplicatesLoad();
  else if (await adminDuplicatesNames(adminDuplicates.seq)) adminDuplicatesPaint();
  return null;
}
async function adminDuplicatesRestore(key) {
  const said = adminDuplicates.said && adminDuplicatesKey(adminDuplicates.said.pair) === key ? adminDuplicates.said.pair : null;
  const pair = said || adminDuplicates.dismissed.find(each => adminDuplicatesKey(each) === key);
  if (!pair || adminDuplicates.restoring) return;
  adminDuplicates.restoring = true;
  adminDuplicates.failed = null;
  const error = await adminDuplicatesSend('restore', pair);
  adminDuplicates.restoring = false;
  if (error) adminDuplicates.failed = error;
  else {
    adminDuplicatesMove(key, 'dismissed', 'pairs');
    if (adminDuplicates.said && adminDuplicatesKey(adminDuplicates.said.pair) === key) adminDuplicates.said = null;
    if (adminDuplicates.status === 'loading') return void adminDuplicatesLoad();
  }
  if (await adminDuplicatesNames(adminDuplicates.seq)) adminDuplicatesPaint();
}
async function adminDuplicatesClick(event) {
  const target = event.target;
  if (!target || !target.closest) return null;
  if (target.closest('[data-duplicates-restart]')) return adminDuplicatesLoad();
  if (target.closest('[data-duplicates-more]')) return adminDuplicatesFurther('shown');
  const back = target.closest('[data-different-restore]');
  if (back) return adminDuplicatesRestore(back.getAttribute('data-different-restore'));
  const unfold = target.closest('[data-auto-list]'), further = target.closest('[data-auto-more]');
  if (further) return adminDuplicatesFurther('autoShown');
  if (unfold) {
    adminDuplicates.autoListed = !adminDuplicates.autoListed;
    if (await adminDuplicatesNames(adminDuplicates.seq)) adminDuplicatesPaint();
    return null;
  }
  if (target.closest('[data-different-list]')) {
    adminDuplicates.listed = !adminDuplicates.listed;
    if (await adminDuplicatesNames(adminDuplicates.seq)) adminDuplicatesPaint();
    return null;
  }
  const row = target.closest('[data-duplicate]');
  if (!row) return null;
  const id = row.getAttribute('data-duplicate'), partner = row.getAttribute('data-duplicate-partner');
  adminDuplicates.selected = {key: adminDuplicatesKey([id, partner]), id};
  adminDuplicatesMark();
  return adminDuplicates.deps.open(id, partner);
}
function adminDuplicatesBind(host, open, deps) {
  if (!host) return;
  adminDuplicates.host = host;
  adminDuplicates.deps = {...(deps || {}), open};
  host.addEventListener('click', adminDuplicatesClick);
}
// After a merge or an undo the pairs have changed: an opened block is read again, a closed one stays unread.
function adminDuplicatesRefresh() {
  adminDuplicates.said = adminDuplicates.failed = null;
  // Back to one page: a refresh does not read again every name that was once unfolded.
  adminDuplicates.shown = adminDuplicates.autoShown = ADMIN_DUPLICATES_PAGE;
  adminDuplicates.listed = adminDuplicates.autoListed = false;
  return adminDuplicates.status === 'idle' ? null : adminDuplicatesLoad();
}
// On screen in «Люди» without a search. The first time it is shown it is read; coming back reads nothing.
function adminDuplicatesSync(state) {
  if (!adminDuplicates.host) return;
  adminDuplicates.visible = state.view === 'people' && !state.q;
  // The card was closed or another one opened.
  if (adminDuplicates.selected && (!adminDuplicates.visible || state.id !== adminDuplicates.selected.id)) {
    adminDuplicates.selected = null;
    adminDuplicatesMark();
  }
  // Not awaited: the page and the search do not wait for it.
  if (adminDuplicates.visible && adminDuplicates.status === 'idle') adminDuplicatesLoad();
  else adminDuplicatesPaint();
}
