// AIR-1113 (ADR 0296 decisions 1 and 5): «Возможные дубли» of «Люди»: pairs of programme People with the same name, one line per pair. A line opens the card of one of them with the merge confirmation of the other
// (the owner merge of src/admin/person-merge-client.js). It reads through GET routes only, stores nothing and never merges by itself.
// The pairs are computed over all programme People, so they are read only after the owner opens the block: until then it is one line and costs nothing.
// `adminEscape` comes from the page script and `adminCall` and the person reads from the modules bundled with it.
const ADMIN_DUPLICATES_PAGE = 5;
const adminDuplicates = {seq: 0, host: null, visible: false, pairs: [], people: new Map(), shown: ADMIN_DUPLICATES_PAGE, status: 'idle', deps: {}};

async function adminDuplicatesPerson(id) {
  const person = adminPersonDetailView(await adminCall(adminPersonPath(id), {}, {fetch: adminDuplicates.deps.fetch})).person;
  if (!person) return null;
  const name = (person.name && person.name.value) || adminPersonLatinName(person.originalName, person.aliases) || person.originalName || 'без имени';
  return {name, roles: person.roles || []};
}
// The two names (one when they are the same) and the roles of both.
function adminDuplicatesRow(pair) {
  const sides = pair.map(id => adminDuplicates.people.get(id));
  if (sides.some(side => !side)) return '';
  const names = [...new Set(sides.map(side => side.name))];
  const roles = [...new Set(sides.flatMap(side => side.roles))];
  return `<li><button type="button" class="pl-row" data-duplicate="${adminEscape(pair[0])}" data-duplicate-partner="${adminEscape(pair[1])}"><span class="pl-name">${adminEscape(names.join(' · '))}</span><span class="pl-role">${adminPersonRoles(roles)}</span></button></li>`;
}
function adminDuplicatesMarkup(model) {
  const title = '<h2 id="admin-duplicates-title" class="pl-title">Возможные дубли</h2>';
  if (model.status === 'idle') return '<button type="button" id="admin-duplicates-title" class="pc-link pl-more" data-duplicates-open>Показать возможные дубли</button>';
  if (model.status === 'loading') return title + '<p class="pl-note" role="status">Читаю…</p>';
  if (model.status === 'unavailable') return title + '<p class="pl-note" role="status">Список сейчас недоступен.</p>';
  if (model.status === 'error') return title + '<p class="pl-note" role="alert">Список не прочитан. <button type="button" class="pc-link" data-duplicates-restart>Повторить</button></p>';
  const rows = model.pairs.slice(0, model.shown).map(adminDuplicatesRow).join('');
  if (!rows) return title + '<p class="pl-note" role="status">Возможных дублей нет.</p>';
  return title + `<ul class="pl-list">${rows}</ul>` + (model.pairs.length > model.shown ? '<button type="button" class="pc-link pl-more" data-duplicates-more>Показать ещё</button>' : '');
}
function adminDuplicatesPaint() {
  const host = adminDuplicates.host;
  if (!host) return;
  host.innerHTML = adminDuplicatesMarkup(adminDuplicates);
  host.hidden = !adminDuplicates.visible;
}
// The names of the pairs on screen; a Person already read is not read again.
async function adminDuplicatesNames(seq) {
  const wanted = [...new Set(adminDuplicates.pairs.slice(0, adminDuplicates.shown).flat())].filter(id => !adminDuplicates.people.has(id));
  const read = await Promise.all(wanted.map(adminDuplicatesPerson));
  if (seq !== adminDuplicates.seq) return false;
  wanted.forEach((id, at) => { if (read[at]) adminDuplicates.people.set(id, read[at]); });
  return true;
}
async function adminDuplicatesLoad() {
  if (!adminDuplicates.host) return;
  const seq = ++adminDuplicates.seq;
  adminDuplicates.status = 'loading';
  adminDuplicatesPaint();
  const result = await adminCall('/people/duplicates', {}, {fetch: adminDuplicates.deps.fetch});
  if (seq !== adminDuplicates.seq) return;
  const body = result.body;
  adminDuplicates.people = new Map();
  const status = !result.ok || !body || !Array.isArray(body.pairs) ? 'error' : body.unavailable ? 'unavailable' : 'ready';
  adminDuplicates.pairs = status === 'ready' ? body.pairs : [];
  if (!await adminDuplicatesNames(seq)) return;
  adminDuplicates.status = status;
  adminDuplicatesPaint();
}
async function adminDuplicatesClick(event) {
  const target = event.target;
  if (!target || !target.closest) return null;
  if (target.closest('[data-duplicates-open]') || target.closest('[data-duplicates-restart]')) return adminDuplicatesLoad();
  if (target.closest('[data-duplicates-more]')) {
    adminDuplicates.shown += ADMIN_DUPLICATES_PAGE;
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
// On screen in «Люди» without a search. Coming back reads nothing.
function adminDuplicatesSync(state) {
  if (!adminDuplicates.host) return;
  adminDuplicates.visible = state.view === 'people' && !state.q;
  adminDuplicatesPaint();
}
