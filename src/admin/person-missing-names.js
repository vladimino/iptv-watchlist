// AIR-1112 (ADR 0296 decisions 1 and 6): the list of «Люди» without a search: the People of the live programme queue `localization-missing`, one line each (name, role). A line opens the card, where the name is saved;
// a saved Person leaves the list and the next one is offered. It reads through the existing GET routes, writes nothing and stores nothing.
// `adminEscape`, `adminUrl` come from the page script and `adminCall` and the person reads from the modules bundled with it.
const ADMIN_NAMELESS_PAGE = 20;
// One press reads at most this many queue batches: the names that are missing are sparse among all People of the programme.
const ADMIN_NAMELESS_BATCHES = 6;
const ADMIN_NAMELESS_PARALLEL = 4;
const adminNameless = {seq: 0, host: null, visible: false, rows: [], next: null, status: 'loading', current: '', deps: {}};

function adminNamelessRow(row) {
  const href = adminUrl({view: 'people', kind: 'person', id: row.id, q: '', sort: ''});
  const name = row.name || (row.phase === 'loading' ? 'Читаю…' : 'Имя неизвестно');
  return `<li data-nameless-row="${adminEscape(row.id)}">${adminPersonRowLink(row.id, href, adminNameless.current === row.id ? ' aria-current="true"' : '', name, row.roles)}</li>`;
}
function adminNamelessFoot(model) {
  if (model.status === 'loading') return '<p class="pl-note" role="status">Читаю…</p>';
  if (model.status === 'unavailable') return '<p class="pl-note" role="alert">Список сейчас недоступен. Это не значит, что все имена есть.</p>';
  if (model.status === 'error') return '<p class="pl-note" role="alert">Список не прочитан. <button type="button" class="pc-link" data-nameless-restart>Повторить</button></p>';
  const empty = model.rows.length ? '' : `<p class="pl-note" role="status">${model.next ? 'Пока никого не нашлось, список прочитан не весь.' : 'У всех людей из программы есть имя по-русски.'}</p>`;
  return empty + (model.next ? '<button type="button" class="pc-link pl-more" data-nameless-more>Показать ещё</button>' : '');
}
function adminNamelessMarkup(model) {
  return `<h2 id="admin-nameless-title" class="pl-title">Без русского имени</h2><ul class="pl-list" data-nameless-list>${model.rows.map(adminNamelessRow).join('')}</ul><div data-nameless-foot>${adminNamelessFoot(model)}</div>`;
}

// The whole list is painted only when it is read from its start. Every later change touches its own node.
function adminNamelessPaint() {
  if (adminNameless.host) adminNameless.host.innerHTML = adminNamelessMarkup(adminNameless);
}
function adminNamelessNode(selector) {
  const host = adminNameless.host;
  return host && host.querySelector ? host.querySelector(selector) : null;
}
function adminNamelessRowNode(row) {
  return adminNamelessNode('[data-nameless-row="' + String(row.id).replace(/["\\]/g, '\\$&') + '"]');
}
function adminNamelessPaintRow(row) {
  const node = adminNamelessRowNode(row);
  if (node) node.outerHTML = adminNamelessRow(row);
}
function adminNamelessPaintFoot() {
  const foot = adminNamelessNode('[data-nameless-foot]');
  if (foot) foot.innerHTML = adminNamelessFoot(adminNameless);
}
// Removes the Person from the list. -> the line that takes its place (the next one, else the previous), null when the Person was not listed or the list is empty.
function adminNamelessDrop(id) {
  const at = adminNameless.rows.findIndex(row => row.id === id);
  if (at < 0) return null;
  const node = adminNamelessRowNode(adminNameless.rows[at]);
  adminNameless.rows.splice(at, 1);
  if (node) node.remove();
  adminNamelessPaintFoot();
  if (!adminNameless.rows.length && adminNameless.next && adminNameless.status === 'ready') adminNamelessLoad(false);
  return adminNameless.rows[at] || adminNameless.rows[at - 1] || null;
}

// The facts of one line: the Latin name and the roles. A Person that has got a name meanwhile leaves the list.
async function adminNamelessRead(row) {
  const person = adminPersonDetailView(await adminCall(adminPersonPath(row.id), {}, {fetch: adminNameless.deps.fetch})).person;
  if (person && person.name && person.name.value) return 'named';
  if (person) {
    row.name = adminPersonLatinName(person.originalName, person.aliases) || person.originalName || row.name;
    row.roles = person.roles;
  }
  row.phase = 'ready';
  return 'kept';
}

async function adminNamelessHydrate(rows, seq) {
  const queue = rows.slice();
  await Promise.all(Array.from({length: ADMIN_NAMELESS_PARALLEL}, async () => {
    while (queue.length && seq === adminNameless.seq) {
      const row = queue.shift();
      const outcome = await adminNamelessRead(row);
      if (seq !== adminNameless.seq) return;
      if (outcome === 'named') adminNamelessDrop(row.id);
      else adminNamelessPaintRow(row);
    }
  }));
}

async function adminNamelessLoad(restart) {
  const seq = restart ? ++adminNameless.seq : adminNameless.seq;
  if (restart) Object.assign(adminNameless, {rows: [], next: null});
  let cursor = restart ? null : adminNameless.next;
  adminNameless.status = 'loading';
  if (restart) adminNamelessPaint();
  else adminNamelessPaintFoot();
  const found = [];
  for (let batch = 0; batch < ADMIN_NAMELESS_BATCHES && found.length < ADMIN_NAMELESS_PAGE; batch += 1) {
    const result = await adminCall('/people', {queue: 'localization-missing', limit: ADMIN_NAMELESS_PAGE, cursor}, {fetch: adminNameless.deps.fetch});
    if (seq !== adminNameless.seq) return;
    const body = result.body;
    if (!result.ok || !body || !Array.isArray(body.items)) {
      // A cursor of an older catalogue is answered by reading the list from the start.
      if (result.error === 'stale_cursor' && !restart) return adminNamelessLoad(true);
      adminNameless.status = 'error';
      adminNamelessPaintFoot();
      return;
    }
    if (body.unavailable) { adminNameless.status = 'unavailable'; adminNamelessPaintFoot(); return; }
    for (const item of body.items) if (item && item.personId) found.push({id: item.personId, name: item.original || null, roles: [], phase: 'loading'});
    cursor = body.nextCursor || null;
    if (!cursor) break;
  }
  const known = new Set(adminNameless.rows.map(row => row.id));
  const fresh = found.filter(row => !known.has(row.id));
  adminNameless.rows.push(...fresh);
  adminNameless.next = cursor;
  adminNameless.status = 'ready';
  const list = adminNamelessNode('[data-nameless-list]');
  if (list) list.insertAdjacentHTML('beforeend', fresh.map(adminNamelessRow).join(''));
  adminNamelessPaintFoot();
  if (restart && fresh.length && adminNameless.deps.ready) adminNameless.deps.ready(fresh[0]);
  await adminNamelessHydrate(fresh, seq);
}

function adminNamelessClick(event) {
  const target = event.target;
  if (!target || !target.closest) return null;
  if (target.closest('[data-nameless-more]')) return adminNamelessLoad(false);
  if (target.closest('[data-nameless-restart]')) return adminNamelessLoad(true);
  return null;
}

function adminNamelessBind(host, openRecord, deps) {
  if (!host) return;
  adminNameless.host = host;
  adminNameless.deps = deps || {};
  host.addEventListener('click', adminNamelessClick);
  host.addEventListener('click', openRecord);
}
// The line of the opened card is marked without repainting the list.
function adminNamelessMark(id) {
  adminNameless.current = id;
  const host = adminNameless.host;
  if (!host || !host.querySelectorAll) return;
  for (const link of host.querySelectorAll('[data-admin-id]')) {
    if (link.getAttribute('data-admin-id') === id) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
}
// The list is on screen in «Люди» without a search; each time it comes back it is read again.
function adminNamelessSync(state) {
  if (!adminNameless.host) return;
  const show = state.view === 'people' && !state.q;
  adminNameless.host.hidden = !show;
  adminNamelessMark(show || state.view === 'people' ? state.id : '');
  if (show === adminNameless.visible) return;
  adminNameless.visible = show;
  if (show) adminNamelessLoad(true);
}
