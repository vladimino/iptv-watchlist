// AIR-1112 (ADR 0296 decisions 1 and 6), AIR-1151: the list of «Люди» without a search: the People automatic enrichment cannot name (directors and leading actors of the owner's Films), one line each (name, role). A line opens the card, where the name is saved;
// a saved Person leaves the list and the next one is offered. It reads through the existing GET routes, writes nothing and stores nothing.
// AIR-1196: the list continues by itself over batches that hold nobody (ADR 0273 section 4: one request after another, what was examined is shown, the owner can stop) until it has a line, reaches
// the end, fails or meets the cap. It says nobody is left only after the end was reached.
// `adminEscape`, `adminUrl` come from the page script and `adminCall` and the person reads from the modules bundled with it.
const ADMIN_NAMELESS_PAGE = 20;
// Once the list has a line, one walk reads at most this many batches to fill the page.
const ADMIN_NAMELESS_BATCHES = 6;
// One walk makes at most this many requests by itself (6,000 scope Films); «Продолжить» starts the next walk from there.
const ADMIN_NAMELESS_REQUESTS = 200;
const ADMIN_NAMELESS_PARALLEL = 4;
const adminNameless = {seq: 0, host: null, visible: false, rows: [], next: null, status: 'loading', read: 0, stop: false, current: '', deps: {}};

function adminNamelessRow(row) {
  const href = adminUrl({view: 'people', kind: 'person', id: row.id, q: '', sort: ''});
  const name = row.name || (row.phase === 'loading' ? 'Читаю…' : 'Имя неизвестно');
  return `<li data-nameless-row="${adminEscape(row.id)}">${adminPersonRowLink(row.id, href, adminNameless.current === row.id ? ' aria-current="true"' : '', name, row.roles)}</li>`;
}
function adminNamelessFoot(model) {
  if (model.status === 'loading') {
    const walking = model.read ? `Читаю дальше, прочитано порций: ${model.read}. <button type="button" class="pc-link" data-nameless-stop>Остановить</button>` : 'Читаю…';
    return `<p class="pl-note" role="status">${walking}</p>`;
  }
  if (model.status === 'unavailable') return '<p class="pl-note" role="alert">Список сейчас недоступен. Это не значит, что все имена есть. <button type="button" class="pc-link" data-nameless-restart>Повторить</button></p>';
  if (model.status === 'error') return '<p class="pl-note" role="alert">Список не прочитан до конца. <button type="button" class="pc-link" data-nameless-restart>Повторить</button></p>';
  if (model.next && !model.rows.length) return '<p class="pl-note" role="status">Прочитана только часть списка, в ней никого.</p><button type="button" class="pc-link pl-more" data-nameless-more>Продолжить</button>';
  if (model.next) return '<button type="button" class="pc-link pl-more" data-nameless-more>Показать ещё</button>';
  return model.rows.length ? '' : '<p class="pl-note" role="status">Вручную называть некого.</p>';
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
  Object.assign(adminNameless, {status: 'loading', read: 0, stop: false});
  if (restart) adminNamelessPaint();
  else adminNamelessPaintFoot();
  const found = [];
  let status = 'ready';
  for (let request = 1; request <= ADMIN_NAMELESS_REQUESTS; request += 1) {
    const result = await adminCall('/people/name-dead-end', {limit: ADMIN_NAMELESS_PAGE, cursor}, {fetch: adminNameless.deps.fetch});
    if (seq !== adminNameless.seq) return;
    const body = result.body;
    if (!result.ok || !body || !Array.isArray(body.items)) {
      // A cursor of an older catalogue is answered by reading the list from the start.
      if (result.error === 'stale_cursor' && !restart) return adminNamelessLoad(true);
      // No repeat by itself: `cursor` stays where it failed, so «Повторить» goes on from there.
      status = 'error';
      break;
    }
    if (body.unavailable) { status = 'unavailable'; break; }
    for (const item of body.items) if (item && item.personId) found.push({id: item.personId, name: item.original || null, roles: [], phase: 'loading'});
    cursor = body.nextCursor || null;
    if (!cursor || adminNameless.stop || found.length >= ADMIN_NAMELESS_PAGE || (found.length && request >= ADMIN_NAMELESS_BATCHES)) break;
    adminNameless.read = request;
    adminNamelessPaintFoot();
  }
  const known = new Set(adminNameless.rows.map(row => row.id));
  const fresh = found.filter(row => !known.has(row.id));
  adminNameless.rows.push(...fresh);
  adminNameless.next = cursor;
  adminNameless.status = status;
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
  if (target.closest('[data-nameless-restart]')) return adminNamelessLoad(!adminNameless.next);
  // The request on the way is still taken; no further one follows.
  if (target.closest('[data-nameless-stop]')) adminNameless.stop = true;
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
// The list is on screen in «Люди» without a search; each time it comes back it is read again, unless this visit already read it to the end and found nobody. Leaving it ends a walk.
function adminNamelessSync(state) {
  if (!adminNameless.host) return;
  const show = state.view === 'people' && !state.q;
  adminNameless.host.hidden = !show;
  adminNamelessMark(show || state.view === 'people' ? state.id : '');
  if (show === adminNameless.visible) return;
  adminNameless.visible = show;
  if (!show) {
    // A walk or a hydration on its way is dropped; the list is read again when it comes back.
    if (adminNameless.status === 'loading') adminNameless.seq += 1;
    return;
  }
  if (adminNameless.status === 'ready' && !adminNameless.next && !adminNameless.rows.length) return;
  adminNamelessLoad(true);
}
