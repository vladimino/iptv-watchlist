// AIR-1112 (ADR 0296 decisions 1 and 6), AIR-1151: the list of «Люди» without a search: the People automatic enrichment cannot name (directors and leading actors of the owner's Films), one line each (name, role). A line opens the card, where the name is saved;
// a saved Person leaves the list and the next one is offered. It reads through the existing GET routes, writes nothing and stores nothing.
// AIR-1243 (owner decision of 2026-12-28): the block is collapsed, and nothing of the list is read until the owner opens it; closing it ends the walk, as leaving «Люди» does.
// AIR-1196: the list continues by itself over batches that hold nobody (ADR 0273 section 4: one request after another, what was examined is shown, the owner can stop) until it has a line, reaches
// the end, fails or meets the cap. It says nobody is left only after the end was reached.
// `adminEscape`, `adminUrl` come from the page script and `adminCall` and the person reads from the modules bundled with it.
const ADMIN_NAMELESS_PAGE = 20;
// Once the list has a line, one walk reads at most this many batches to fill the page.
const ADMIN_NAMELESS_BATCHES = 6;
// One walk makes at most this many requests by itself (900 scope Films); «Продолжить» starts the next walk from there.
const ADMIN_NAMELESS_REQUESTS = 30;
// Between two requests of a walk, so that the walk does not press on D1.
const ADMIN_NAMELESS_PAUSE_MS = 400;
const ADMIN_NAMELESS_PARALLEL = 2;
const adminNameless = {seq: 0, host: null, visible: false, rows: [], next: null, status: 'loading', read: 0, stop: false, started: false, interrupted: false,
  // Requests made since the owner last asked, and whether the first line was offered to be opened.
  spent: 0, opened: false, current: '', expanded: false, painted: false, deps: {}};
// The walk reads no further by itself: the owner stopped it, or it met the cap.
function adminNamelessHeld() {
  return adminNameless.stop || adminNameless.spent >= ADMIN_NAMELESS_REQUESTS;
}

function adminNamelessRow(row) {
  const href = adminUrl({view: 'people', kind: 'person', id: row.id, q: '', sort: ''});
  const name = row.name || (row.phase === 'loading' ? 'Читаю…' : 'Имя неизвестно');
  return `<li data-nameless-row="${adminEscape(row.id)}">${adminPersonRowLink(row.id, href, adminNameless.current === row.id ? ' aria-current="true"' : '', name, row.roles, '', row.gender)}</li>`;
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
function adminNamelessBody(model) {
  if (!model.expanded) return '';
  return `<ul class="pl-list" data-nameless-list>${model.rows.map(adminNamelessRow).join('')}</ul><div data-nameless-foot>${adminNamelessFoot(model)}</div>`;
}
function adminNamelessMarkup(model) {
  return `<h2 id="admin-nameless-title" class="pl-title"><button type="button" class="pl-toggle" data-nameless-toggle aria-expanded="${model.expanded}">Без русского имени</button></h2><div data-nameless-body>${adminNamelessBody(model)}</div>`;
}

// The whole list is painted only when it is read from its start or opened. Every later change touches its own node. The title stays in place, so its button keeps the focus.
function adminNamelessPaint() {
  if (!adminNameless.host) return;
  const body = adminNamelessNode('[data-nameless-body]');
  if (body) body.innerHTML = adminNamelessBody(adminNameless);
  else adminNameless.host.innerHTML = adminNamelessMarkup(adminNameless);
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
  if (!adminNameless.rows.length && adminNameless.next && adminNameless.status === 'ready' && adminNameless.visible && !adminNamelessHeld()) adminNamelessLoad(false, true);
  return adminNameless.rows[at] || adminNameless.rows[at - 1] || null;
}

// The facts of one line: the Latin name and the roles. A Person that has got a name meanwhile leaves the list.
async function adminNamelessRead(row) {
  const person = adminPersonDetailView(await adminCall(adminPersonPath(row.id), {}, adminListOptions(adminNameless.deps.fetch))).person;
  if (person && person.name && person.name.value) return 'named';
  if (person) {
    row.name = adminPersonLatinName(person.originalName, person.aliases) || person.originalName || row.name;
    row.roles = person.roles;
    row.gender = person.gender;
  }
  row.phase = 'ready';
  return 'kept';
}

// Takes the lines not read yet and not already taken by a hydration of this walk, so that no card is read twice.
async function adminNamelessHydrate(seq) {
  const queue = adminNameless.rows.filter(row => row.phase === 'loading' && row.claim !== seq);
  for (const row of queue) row.claim = seq;
  await Promise.all(Array.from({length: ADMIN_NAMELESS_PARALLEL}, async () => {
    while (queue.length && seq === adminNameless.seq) {
      const row = queue.shift();
      const outcome = await adminListRead(() => (seq === adminNameless.seq ? adminNamelessRead(row) : null));
      // A card that was read is shown even if the walk was interrupted meanwhile; a list read anew has other rows.
      // Nothing was read: a newer walk has taken over. A line removed meanwhile is passed over.
      if (!outcome) return;
      if (!adminNameless.rows.includes(row)) continue;
      if (outcome === 'named') adminNamelessDrop(row.id);
      else adminNamelessPaintRow(row);
    }
  }));
}

// Every answer is kept as it comes (its lines and its cursor), so an interrupted walk goes on from there.
// `auto`: the page reads on by itself, within what is left of the cap; without it the owner asked.
async function adminNamelessLoad(restart, auto) {
  const seq = restart ? ++adminNameless.seq : adminNameless.seq;
  if (restart) Object.assign(adminNameless, {rows: [], next: null, opened: false});
  if (!auto) Object.assign(adminNameless, {spent: 0, stop: false});
  let cursor = restart ? null : adminNameless.next;
  Object.assign(adminNameless, {status: 'loading', read: 0, started: true, interrupted: false});
  if (restart) adminNamelessPaint();
  else adminNamelessPaintFoot();
  if (adminNameless.deps.after) {
    await adminNameless.deps.after();
    if (seq !== adminNameless.seq) return;
  }
  const pause = adminNameless.deps.pause || (ms => new Promise(done => setTimeout(done, ms)));
  // Also the lines an interrupted walk left unread.
  const hydrations = [adminNamelessHydrate(seq)];
  let added = 0;
  // A read from the start with nothing left of the cap makes no request, so it has not read to the end: «Повторить» asks again.
  let status = !cursor && adminNameless.spent >= ADMIN_NAMELESS_REQUESTS ? 'error' : 'ready';
  for (let request = 1; adminNameless.spent < ADMIN_NAMELESS_REQUESTS; request += 1) {
    if (request > 1) {
      await pause(ADMIN_NAMELESS_PAUSE_MS);
      if (seq !== adminNameless.seq) return;
      if (adminNameless.stop) break;
    }
    adminNameless.spent += 1;
    const result = await adminCall('/people/name-dead-end', {limit: ADMIN_NAMELESS_PAGE, cursor}, adminListOptions(adminNameless.deps.fetch));
    if (seq !== adminNameless.seq) return;
    const body = result.body;
    if (!result.ok || !body || !Array.isArray(body.items)) {
      // A cursor of an older catalogue is answered by reading the list from the start.
      if (result.error === 'stale_cursor' && !restart) return adminNamelessLoad(true, true);
      // No repeat by itself: `cursor` stays where it failed, so «Повторить» goes on from there.
      status = 'error';
      break;
    }
    if (body.unavailable) { status = 'unavailable'; break; }
    const known = new Set(adminNameless.rows.map(row => row.id));
    const fresh = body.items.filter(item => item && item.personId && !known.has(item.personId)).map(item => ({id: item.personId, name: item.original || null, roles: [], phase: 'loading'}));
    adminNameless.rows.push(...fresh);
    added += fresh.length;
    const list = adminNamelessNode('[data-nameless-list]');
    if (list && fresh.length) list.insertAdjacentHTML('beforeend', fresh.map(adminNamelessRow).join(''));
    cursor = body.nextCursor || null;
    adminNameless.next = cursor;
    if (!adminNameless.opened && adminNameless.rows.length) {
      adminNameless.opened = true;
      if (adminNameless.deps.ready) adminNameless.deps.ready(adminNameless.rows[0]);
    }
    // The lines of this batch are read while the walk goes on.
    if (fresh.length) hydrations.push(adminNamelessHydrate(seq));
    if (!cursor || adminNameless.stop || added >= ADMIN_NAMELESS_PAGE || (added && request >= ADMIN_NAMELESS_BATCHES)) break;
    adminNameless.read = request;
    adminNamelessPaintFoot();
  }
  adminNameless.next = cursor;
  adminNameless.status = status;
  adminNamelessPaintFoot();
  await Promise.all(hydrations);
}

function adminNamelessClick(event) {
  const target = event.target;
  if (!target || !target.closest) return null;
  const toggle = target.closest('[data-nameless-toggle]');
  if (toggle) {
    adminNameless.expanded = !adminNameless.expanded;
    if (toggle.setAttribute) toggle.setAttribute('aria-expanded', String(adminNameless.expanded));
    adminNamelessPaint();
    adminNamelessShow(adminNameless.expanded);
    return null;
  }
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
// The block is shown in «Люди» without a search; its list is on screen only while the owner keeps it open.
function adminNamelessSync(state) {
  if (!adminNameless.host) return;
  const show = state.view === 'people' && !state.q;
  adminNameless.host.hidden = !show;
  // Painted when first shown, collapsed.
  if (show && !adminNameless.painted) { adminNameless.painted = true; adminNamelessPaint(); }
  adminNamelessMark(show || state.view === 'people' ? state.id : '');
  adminNamelessShow(show && adminNameless.expanded);
}
// The list is read once per visit: coming back shows what was read, and a walk that leaving or closing interrupted goes on from its cursor.
function adminNamelessShow(show) {
  if (show === adminNameless.visible) return;
  adminNameless.visible = show;
  if (!show) {
    // A walk on its way is dropped. A stopped one that has a cursor is simply left as far as it got.
    if (adminNameless.status === 'loading' && adminNameless.started) {
      adminNameless.seq += 1;
      if (adminNameless.stop && adminNameless.next) {
        adminNameless.status = 'ready';
        adminNamelessPaintFoot();
      } else adminNameless.interrupted = true;
    }
    return;
  }
  if (!adminNameless.started || adminNameless.interrupted) adminNamelessLoad(!adminNameless.next, adminNameless.started);
  // Every line was saved while the list was away.
  else if (adminNameless.status === 'ready' && adminNameless.next && !adminNameless.rows.length && !adminNamelessHeld()) adminNamelessLoad(false, true);
  else if (adminNameless.status !== 'loading') adminNamelessHydrate(adminNameless.seq);
}
