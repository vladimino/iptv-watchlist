// AIR-1112 (ADR 0296 decisions 1 and 6): «Нет имени по-русски» of the section «Люди». The list is the live programme queue `localization-missing` of People; each line shows the Latin name, up to three films, a field and
// «Сохранить» (one press: the preview and the confirm of the owner editor). It reads through the existing GET routes, writes only through `adminSavePersonName`, and stores nothing.
// `adminEscape`, `adminUrl` come from the page script and `adminCall`, the person reads and `adminSavePersonName` from the modules bundled with it.
const ADMIN_NAMELESS_PAGE = 10;
// One press reads at most this many queue batches: the names that are missing are sparse among all People of the programme.
const ADMIN_NAMELESS_BATCHES = 6;
const ADMIN_NAMELESS_PARALLEL = 4;
const adminNameless = {seq: 0, host: null, visible: false, rows: [], next: null, status: 'loading', total: null, saved: '', drafts: {}, deps: {}};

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

function adminNamelessMarkup(model) {
  const count = typeof model.total === 'number' ? ` <small>${model.total}</small>` : '';
  const state = model.status === 'loading' ? '<p class="muted" role="status">Читаю…</p>'
    : model.status === 'unavailable' ? '<p class="muted" role="alert">Список сейчас недоступен. Это не значит, что все имена есть.</p>'
      : model.status === 'error' ? '<p class="muted" role="alert">Список не прочитан. <button type="button" data-nameless-restart>Повторить</button></p>'
        : !model.rows.length ? `<p class="muted" role="status">${model.next ? 'Пока никого не нашлось, список прочитан не весь.' : 'У всех людей из программы есть имя по-русски.'}</p>` : '';
  const more = model.status === 'ready' && model.next ? '<button type="button" data-nameless-more>Показать ещё</button>' : '';
  return `<h2 id="admin-nameless-title">Нет имени по-русски${count}</h2><p class="muted">Люди из программы.</p><p data-nameless-saved role="status">${adminEscape(model.saved)}</p><ul>${model.rows.map(adminNamelessRow).join('')}</ul>${state}${more}`;
}

function adminNamelessPaint() {
  if (adminNameless.host) adminNameless.host.innerHTML = adminNamelessMarkup(adminNameless);
}
// One line is repainted alone, so what is typed in another line and its focus stay.
function adminNamelessPaintRow(row) {
  const host = adminNameless.host;
  const node = host && host.querySelector ? host.querySelector('[data-nameless-row="' + String(row.id).replace(/["\\]/g, '\\$&') + '"]') : null;
  if (node) node.outerHTML = adminNamelessRow(row);
}
function adminNamelessDrop(row) {
  const at = adminNameless.rows.indexOf(row);
  if (at < 0) return null;
  adminNameless.rows.splice(at, 1);
  delete adminNameless.drafts[row.id];
  adminNamelessPaint();
  return adminNameless.rows[at] || adminNameless.rows[at - 1] || null;
}

// The facts of one line: the card (Latin name, revision) and up to three films. A Person that has got a name meanwhile leaves the list.
async function adminNamelessRead(row) {
  const fetch = adminNameless.deps.fetch;
  const detail = adminPersonDetailView(await adminCall(adminPersonPath(row.id), {}, {fetch}));
  const person = detail.person;
  if (!person) { row.phase = 'unreadable'; row.person = null; return 'kept'; }
  if (person.name && person.name.value) return 'named';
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
  const title = adminNameless.host && adminNameless.host.querySelector ? adminNameless.host.querySelector('#admin-nameless-title') : null;
  if (title) title.innerHTML = 'Нет имени по-русски <small>' + adminEscape(queue.count) + '</small>';
}

async function adminNamelessLoad(restart) {
  const seq = restart ? ++adminNameless.seq : adminNameless.seq;
  if (restart) Object.assign(adminNameless, {rows: [], next: null, total: null, saved: ''});
  let cursor = restart ? null : adminNameless.next;
  adminNameless.status = 'loading';
  adminNamelessPaint();
  if (restart) adminNamelessCount(seq);
  const found = [];
  for (let batch = 0; batch < ADMIN_NAMELESS_BATCHES && found.length < ADMIN_NAMELESS_PAGE; batch += 1) {
    const result = await adminCall('/people', {queue: 'localization-missing', limit: ADMIN_NAMELESS_PAGE, cursor}, {fetch: adminNameless.deps.fetch});
    if (seq !== adminNameless.seq) return;
    const body = result.body;
    if (!result.ok || !body || !Array.isArray(body.items)) {
      // A cursor of an older catalogue is answered by reading the list from the start.
      if (result.error === 'stale_cursor' && !restart) return adminNamelessLoad(true);
      adminNameless.status = 'error';
      adminNamelessPaint();
      return;
    }
    if (body.unavailable) { adminNameless.status = 'unavailable'; adminNamelessPaint(); return; }
    for (const item of body.items) if (item && item.personId) found.push({id: item.personId, name: item.original || null, films: null, person: null, phase: 'loading'});
    cursor = body.nextCursor || null;
    if (!cursor) break;
  }
  const known = new Set(adminNameless.rows.map(row => row.id));
  const fresh = found.filter(row => !known.has(row.id));
  adminNameless.rows.push(...fresh);
  adminNameless.next = cursor;
  adminNameless.status = 'ready';
  adminNamelessPaint();
  await adminNamelessHydrate(fresh, seq);
}

function adminNamelessFocus(row) {
  const host = adminNameless.host;
  const field = row && host && host.querySelector ? host.querySelector('[data-nameless-row="' + String(row.id).replace(/["\\]/g, '\\$&') + '"] [data-nameless-input]') : null;
  if (field && field.focus) field.focus();
}
function adminNamelessSaved(row, value) {
  adminNameless.saved = 'Сохранено: ' + value + (row.name ? ' — ' + row.name : '');
  if (typeof adminNameless.total === 'number' && adminNameless.total > 0) adminNameless.total -= 1;
  const next = adminNamelessDrop(row);
  adminNamelessFocus(next);
  if (!adminNameless.rows.length && adminNameless.next) return adminNamelessLoad(false);
}

async function adminNamelessSave(row) {
  if (!row.person || (row.phase !== 'ready' && row.phase !== 'refused')) return;
  const value = adminNameless.drafts[row.id] || '';
  row.phase = 'busy';
  adminNamelessPaintRow(row);
  const outcome = await adminSavePersonName(row.person, value, adminNameless.deps);
  if (!adminNameless.rows.includes(row)) return;
  if (outcome.state === 'saved') return adminNamelessSaved(row, outcome.value);
  row.phase = outcome.state;
  row.code = outcome.code;
  adminNamelessPaintRow(row);
}

// After an unknown or stale answer: read the card again. It has a name now (the line leaves) or it does not (the field opens again).
async function adminNamelessCheck(row) {
  const unknown = row.phase === 'unknown';
  row.phase = 'loading';
  row.note = '';
  adminNamelessPaintRow(row);
  const outcome = await adminNamelessRead(row);
  if (!adminNameless.rows.includes(row)) return;
  if (outcome === 'named') return adminNamelessSaved(row, adminNameless.drafts[row.id] || 'имя уже есть');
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
function adminNamelessInput(event) {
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
