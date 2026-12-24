// AIR-1112 (ADR 0296 decisions 1 and 6): «Нет имени по-русски» of the section «Люди». The list is the live programme queue `localization-missing` of People; each line shows the Latin name, up to three films, a field and
// «Сохранить» (one press: the preview and the confirm of the owner editor). It reads through the existing GET routes, writes only through `adminSavePersonName`, and stores nothing.
// `adminEscape`, `adminUrl` come from the page script and `adminCall`, the person reads and `adminSavePersonName` from the modules bundled with it.
const ADMIN_NAMELESS_PAGE = 10;
// One press reads at most this many queue batches: the names that are missing are sparse among all People of the programme.
const ADMIN_NAMELESS_BATCHES = 6;
const ADMIN_NAMELESS_PARALLEL = 4;
const adminNameless = {seq: 0, host: null, visible: false, rows: [], next: null, status: 'loading', total: null, saved: '', drafts: {}, deps: {}, touched: 0};

function adminNamelessRow(row) {
  const href = adminUrl({view: 'people', kind: 'person', id: row.id, q: '', sort: ''});
  const name = row.name || (row.phase === 'loading' ? 'Читаю…' : 'Имя неизвестно');
  const films = row.films === null ? (row.phase === 'loading' ? '' : 'Фильмы не прочитаны') : row.films.length ? 'Фильмы: ' + row.films.join(', ') : 'Фильмов нет';
  const locked = row.phase === 'loading' || row.phase === 'busy' || row.phase === 'unknown' || !row.person;
  const lock = locked ? ' disabled' : '';
  const check = row.phase === 'unknown' || (row.phase === 'refused' && ADMIN_OWNER_REREAD.includes(row.code)) || row.phase === 'unreadable';
  const message = row.phase === 'busy' ? 'Сохраняю…'
    : row.phase === 'unreadable' ? 'Карточка сейчас не читается.'
      : row.phase === 'unknown' ? ADMIN_OWNER_UNKNOWN_TEXT
        : row.phase === 'refused' ? adminOwnerRefusalText(row.code) : row.note || '';
  return `<li data-nameless-row="${adminEscape(row.id)}" data-nameless-phase="${row.phase}"><div class="admin-nameless-who"><a href="${adminEscape(href)}" data-admin-kind="person" data-admin-id="${adminEscape(row.id)}">${adminEscape(name)}</a><span>${adminEscape(films)}</span></div>`
    + `<div class="admin-nameless-edit"><input type="text" maxlength="200" autocomplete="off" aria-label="Имя по-русски: ${adminEscape(name)}" placeholder="Имя по-русски" data-nameless-input value="${adminEscape(adminNameless.drafts[row.id] || '')}"${lock}><button type="button" data-nameless-save${lock}>Сохранить</button></div>`
    + (message ? `<p class="admin-nameless-message" role="${row.phase === 'busy' ? 'status' : 'alert'}">${adminEscape(message)}${check ? ' <button type="button" data-nameless-check>Проверить</button>' : ''}</p>` : '') + '</li>';
}

function adminNamelessTitle(model) {
  return 'Нет имени по-русски' + (typeof model.total === 'number' ? ` <small>${adminEscape(model.total)}</small>` : '');
}
function adminNamelessFoot(model) {
  const state = model.status === 'loading' ? '<p class="muted" role="status">Читаю…</p>'
    : model.status === 'unavailable' ? '<p class="muted" role="alert">Список сейчас недоступен. Это не значит, что все имена есть.</p>'
      : model.status === 'error' ? '<p class="muted" role="alert">Список не прочитан. <button type="button" data-nameless-restart>Повторить</button></p>'
        : !model.rows.length ? `<p class="muted" role="status">${model.next ? 'Пока никого не нашлось, список прочитан не весь.' : 'У всех людей из программы есть имя по-русски.'}</p>` : '';
  return state + (model.status === 'ready' && model.next ? '<button type="button" data-nameless-more>Показать ещё</button>' : '');
}
function adminNamelessMarkup(model) {
  return `<h2 id="admin-nameless-title">${adminNamelessTitle(model)}</h2><p class="muted">Люди из программы.</p><p data-nameless-saved role="status">${adminEscape(model.saved)}</p><ul data-nameless-list>${model.rows.map(adminNamelessRow).join('')}</ul><div data-nameless-foot>${adminNamelessFoot(model)}</div>`;
}

// The whole section is painted only when the list is read from its start. Every later change touches its own node, so a field the owner is typing in is never replaced by a change elsewhere.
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
function adminNamelessPaintAround() {
  const title = adminNamelessNode('#admin-nameless-title'), saved = adminNamelessNode('[data-nameless-saved]'), foot = adminNamelessNode('[data-nameless-foot]');
  if (title) title.innerHTML = adminNamelessTitle(adminNameless);
  if (saved) saved.textContent = adminNameless.saved;
  if (foot) foot.innerHTML = adminNamelessFoot(adminNameless);
}
function adminNamelessDrop(row) {
  const at = adminNameless.rows.indexOf(row);
  if (at < 0) return null;
  const node = adminNamelessRowNode(row);
  adminNameless.rows.splice(at, 1);
  delete adminNameless.drafts[row.id];
  if (node) node.remove();
  adminNamelessPaintAround();
  return adminNameless.rows[at] || adminNameless.rows[at - 1] || null;
}

// The facts of one line: the card (Latin name, revision) and up to three films. A Person that has got a name meanwhile leaves the list.
async function adminNamelessRead(row) {
  const fetch = adminNameless.deps.fetch;
  const detail = adminPersonDetailView(await adminCall(adminPersonPath(row.id), {}, {fetch}));
  const person = detail.person;
  if (!person) { row.phase = 'unreadable'; row.person = null; return 'kept'; }
  if (person.name && person.name.value) { row.stored = person.name.value; return 'named'; }
  row.name = adminPersonLatinName(person.originalName, person.aliases) || person.originalName || row.name;
  const editable = detail.authority && detail.authority.mode === 'canonical' && (detail.verdict === 'found' || detail.verdict === 'conflict') && Number.isSafeInteger(person.revision);
  row.person = editable ? {personId: person.personId, revision: person.revision} : null;
  const films = await loadAdminPersonFilmography(row.id, {fetch, limit: 3});
  row.films = films.state === 'ready' ? films.films.filter(film => film.readable).slice(0, 3).map(film => film.title || film.titleFallback || film.originalTitle || 'без названия') : null;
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
      if (outcome === 'named') adminNamelessDrop(row);
      else adminNamelessPaintRow(row);
    }
  }));
}

async function adminNamelessCount(seq) {
  const result = await adminCall('/overview', {}, {fetch: adminNameless.deps.fetch});
  const queue = result.ok && result.body && Array.isArray(result.body.queues) ? result.body.queues.find(item => item.kind === 'person' && item.code === 'localization-missing') : null;
  if (seq !== adminNameless.seq || !queue || typeof queue.count !== 'number') return;
  adminNameless.total = queue.count;
  adminNamelessPaintAround();
}

async function adminNamelessLoad(restart) {
  const seq = restart ? ++adminNameless.seq : adminNameless.seq;
  if (restart) Object.assign(adminNameless, {rows: [], next: null, total: null, saved: ''});
  let cursor = restart ? null : adminNameless.next;
  adminNameless.status = 'loading';
  if (restart) { adminNamelessPaint(); adminNamelessCount(seq); }
  else adminNamelessPaintAround();
  const found = [];
  for (let batch = 0; batch < ADMIN_NAMELESS_BATCHES && found.length < ADMIN_NAMELESS_PAGE; batch += 1) {
    const result = await adminCall('/people', {queue: 'localization-missing', limit: ADMIN_NAMELESS_PAGE, cursor}, {fetch: adminNameless.deps.fetch});
    if (seq !== adminNameless.seq) return;
    const body = result.body;
    if (!result.ok || !body || !Array.isArray(body.items)) {
      // A cursor of an older catalogue is answered by reading the list from the start.
      if (result.error === 'stale_cursor' && !restart) return adminNamelessLoad(true);
      adminNameless.status = 'error';
      adminNamelessPaintAround();
      return;
    }
    if (body.unavailable) { adminNameless.status = 'unavailable'; adminNamelessPaintAround(); return; }
    for (const item of body.items) if (item && item.personId) found.push({id: item.personId, name: item.original || null, films: null, person: null, phase: 'loading'});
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
  adminNamelessPaintAround();
  await adminNamelessHydrate(fresh, seq);
}

// After a save the focus goes to the next field only if the owner has done nothing since and it still rests in the saved line or nowhere: otherwise what is typed next, and its Enter, would land on another Person.
function adminNamelessMayMove(row, since) {
  if (since !== adminNameless.touched) return false;
  const doc = adminNameless.host && adminNameless.host.ownerDocument;
  const active = doc ? doc.activeElement : null;
  if (!active || active === doc.body) return true;
  const node = adminNamelessRowNode(row);
  return Boolean(node && node.contains && node.contains(active));
}
function adminNamelessFocus(row) {
  const node = row && adminNamelessRowNode(row);
  const field = node && node.querySelector ? node.querySelector('[data-nameless-input]') : null;
  if (field && field.focus) field.focus();
}
function adminNamelessSaved(row, value, since) {
  adminNameless.saved = 'Сохранено: ' + value + (row.name ? ' — ' + row.name : '');
  if (typeof adminNameless.total === 'number' && adminNameless.total > 0) adminNameless.total -= 1;
  const move = adminNamelessMayMove(row, since);
  const next = adminNamelessDrop(row);
  if (move) adminNamelessFocus(next);
  if (!adminNameless.rows.length && adminNameless.next && adminNameless.status === 'ready') return adminNamelessLoad(false);
}

async function adminNamelessSave(row) {
  if (!row.person || (row.phase !== 'ready' && row.phase !== 'refused')) return;
  const value = adminNameless.drafts[row.id] || '';
  row.phase = 'busy';
  const since = ++adminNameless.touched;
  // Read before the repaint: the disabled field loses the focus to the page.
  const doc = adminNameless.host && adminNameless.host.ownerDocument;
  const node = adminNamelessRowNode(row);
  const elsewhere = Boolean(doc && doc.activeElement && doc.activeElement !== doc.body && !(node && node.contains && node.contains(doc.activeElement)));
  adminNamelessPaintRow(row);
  const outcome = await adminSavePersonName(row.person, value, adminNameless.deps);
  if (!adminNameless.rows.includes(row)) return;
  if (outcome.state === 'saved') return adminNamelessSaved(row, outcome.value, elsewhere ? -1 : since);
  row.phase = outcome.state;
  row.code = outcome.code;
  adminNamelessPaintRow(row);
}

// After an unknown or stale answer: read the card again. It has a name now (the line leaves) or it does not (the field opens again).
async function adminNamelessCheck(row) {
  const unknown = row.phase === 'unknown';
  row.phase = 'loading';
  row.note = '';
  const since = ++adminNameless.touched;
  adminNamelessPaintRow(row);
  const outcome = await adminNamelessRead(row);
  if (!adminNameless.rows.includes(row)) return;
  if (outcome === 'named') return adminNamelessSaved(row, row.stored, since);
  if (unknown && row.phase === 'ready') row.note = 'Имя не записано. Можно сохранить ещё раз.';
  adminNamelessPaintRow(row);
}

function adminNamelessRowOf(target) {
  const node = target && target.closest ? target.closest('[data-nameless-row]') : null;
  return node ? adminNameless.rows.find(row => row.id === node.getAttribute('data-nameless-row')) || null : null;
}
function adminNamelessClick(event) {
  const target = event.target;
  if (!target || !target.closest) return null;
  if (target.closest('[data-nameless-more]')) return adminNamelessLoad(false);
  if (target.closest('[data-nameless-restart]')) return adminNamelessLoad(true);
  const row = adminNamelessRowOf(target);
  if (!row) return null;
  if (target.closest('[data-nameless-save]')) return adminNamelessSave(row);
  if (target.closest('[data-nameless-check]')) return adminNamelessCheck(row);
  return null;
}
function adminNamelessTouch() { adminNameless.touched += 1; }
function adminNamelessInput(event) {
  adminNamelessTouch();
  const row = adminNamelessRowOf(event.target);
  if (row && typeof event.target.value === 'string') adminNameless.drafts[row.id] = event.target.value;
}
function adminNamelessKey(event) {
  if (event.key !== 'Enter' || !event.target || !event.target.closest || !event.target.closest('[data-nameless-input]')) return null;
  const row = adminNamelessRowOf(event.target);
  if (!row) return null;
  event.preventDefault();
  return adminNamelessSave(row);
}

function adminNamelessBind(host, openRecord, deps) {
  if (!host) return;
  adminNameless.host = host;
  adminNameless.deps = deps || {};
  host.addEventListener('click', adminNamelessClick);
  host.addEventListener('click', openRecord);
  host.addEventListener('input', adminNamelessInput);
  host.addEventListener('focusin', adminNamelessTouch);
  host.addEventListener('keydown', adminNamelessKey);
}
// The list is on screen in «Люди» without a search and without an opened card; each time it comes back it is read again.
function adminNamelessSync(state) {
  if (!adminNameless.host) return;
  const show = state.view === 'people' && !state.q && !state.id;
  adminNameless.host.hidden = !show;
  if (show === adminNameless.visible) return;
  adminNameless.visible = show;
  if (show) adminNamelessLoad(true);
}
