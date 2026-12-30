// AIR-982 S6b-2: the controller of the owner merge and undo on the Person card (ADR 0270 decision 7). It holds the state, calls the three commands of POST /api/admin/people/<id>/name-review (`ownerLedger`, `ownerPreview`, `ownerConfirm`) through
// the shared `adminPost`, and re-renders its slot with the pure view. It owns no storage and never retries on its own: a missing answer is an UNKNOWN outcome the owner is told to re-read; a confirm is only ever sent with the digest of the
// preview the owner saw, and "Retry the same confirmation" re-sends exactly that pair (the orchestration resumes, it never writes twice). `deps`: {fetch, reload, pick: () => {personId, name}|null}.
function adminMergeFailure(result) {
  const body = result && result.body && typeof result.body === 'object' ? result.body : null;
  return {code: result.error || 'network', status: result.status || 0, ...(body && body.bound ? {bound: body.bound} : {}), ...(body && Array.isArray(body.blockers) ? {blockers: body.blockers} : {}), ...(body && body.progress ? {progress: body.progress} : {}), ...(body && Array.isArray(body.conflict) ? {conflict: body.conflict} : {})};
}
function adminMergeCall(person, payload, deps) {
  return adminPost('/people/' + encodeURIComponent(person.personId) + '/name-review', {personId: person.personId, ...payload}, {fetch: deps.fetch});
}
function adminPersonMergeMount(host, person, deps) {
  const state = {phase: 'idle', ledger: {state: 'loading'}, open: false, query: '', found: null, differ: Boolean(deps.different), ...(deps.initial || {})};
  // The host outlives the card: a late answer must never paint over the merge block of another Person.
  const slot = () => { const node = host.querySelector('[data-merge-editor]'); const owner = node && node.getAttribute ? node.getAttribute('data-merge-person') : null; return owner && owner !== person.personId ? null : node; };
  const paint = () => {
    const node = disposed ? null : slot();
    if (!node) return;
    const doc = node.ownerDocument, active = doc ? doc.activeElement : null;
    const free = !active || active === doc.body || Boolean(node.contains && node.contains(active));
    node.outerHTML = adminPersonMergeEditor(person, state);
    if (free && state.phase !== 'idle' && state.phase !== 'busy') { const panel = host.querySelector('[data-merge-state]'); if (panel && typeof panel.focus === 'function') panel.focus(); }
  };
  async function loadLedger() {
    const result = await adminMergeCall(person, {ownerLedger: true}, deps);
    if (result.ok && result.body && result.body.ok && Array.isArray(result.body.ledger)) state.ledger = {state: 'ready', items: result.body.ledger};
    else state.ledger = {state: 'error', code: result.error || 'network'};
    // Only the ledger node changes, so a name being typed into the search of the second Person is not repainted.
    const part = slot() && host.querySelector('[data-merge-ledger-slot]');
    if (part) part.innerHTML = adminMergeLedger(state.ledger, person);
    else paint();
  }
  // AIR-1113: only the latest request may answer, and a controller that a new mount has replaced answers nothing. The two sides, the input and the preview are set together, so what is shown is what is confirmed.
  let latest = 0, disposed = false, writing = false;
  const start = () => { state.phase = 'busy'; paint(); return ++latest; };
  const stale = mine => disposed || mine !== latest;
  const refuse = error => { state.phase = 'refused'; state.error = error; state.preview = null; state.input = null; paint(); };
  async function previewOf(input, sides, mine) {
    state.notice = null;
    const result = await adminMergeCall(person, {ownerPreview: input}, deps);
    if (stale(mine)) return;
    if (!(result.ok && result.body && result.body.ok && result.body.preview)) return refuse(adminMergeFailure(result));
    state.phase = 'preview'; state.sides = sides; state.input = input; state.preview = result.body.preview;
    paint();
  }
  // What tells two People of one name apart: photo, original name, roles and up to five films. An unread list only says so.
  async function side(of, portrait) {
    const films = await loadAdminPersonFilmography(of.personId, {fetch: deps.fetch, limit: 5});
    const original = adminPersonLatinName(of.originalName, of.aliases) || of.originalName || null;
    return {
      id: of.personId, name: (of.name && of.name.value) || original || 'без имени', original, roles: of.roles || [], gender: of.gender,
      portrait: portrait && portrait.status === 'present' ? adminPersonPortraitUrl(portrait.reference) : null,
      films: films.state === 'ready' ? films.films.filter(film => film.readable).slice(0, 5).map(film => ({title: film.title || film.titleFallback || film.originalTitle || 'без названия', year: film.year})) : null,
    };
  }
  const readDetail = async id => adminPersonDetailView(await adminCall(adminPersonPath(id), {}, {fetch: deps.fetch}));
  // The other Person is read through the S4 detail route: it must be a live (found) Person, and its revision is the one the preview pins.
  async function mergeWith(partnerId) {
    if (writing || disposed) return;
    if (!partnerId || partnerId === person.personId) { latest += 1; return refuse({code: 'person_owner_input_invalid', status: 400}); }
    const mine = start();
    const detail = await readDetail(partnerId);
    if (stale(mine)) return;
    if (detail.verdict === 'redirected') return refuse({code: 'partner_redirected', status: 409});
    if ((detail.verdict !== 'found' && detail.verdict !== 'conflict') || !detail.person || !Number.isSafeInteger(detail.person.revision)) return refuse({code: 'partner_unavailable', status: 409});
    const own = await readDetail(person.personId);
    const sides = [await side(person, own.portrait), await side(detail.person, detail.portrait)];
    if (stale(mine)) return;
    return previewOf({action: 'merge', personIds: [person.personId, detail.person.personId], revisions: {[person.personId]: person.revision, [detail.person.personId]: detail.person.revision}}, sides, mine);
  }
  async function confirm() {
    if (writing || disposed || state.phase === 'busy' || !state.input || !state.preview || !adminMergeSidesMatch(state)) return;
    writing = true;
    const {input, preview: shown} = state;
    const since = deps.touched ? deps.touched() : 0;
    state.phase = 'busy'; paint();
    const result = await adminMergeCall(person, {ownerConfirm: {input, digest: shown.digest}}, deps);
    writing = false;
    if (result.ok && result.body && result.body.ok && result.body.result) {
      const untouched = !deps.touched || deps.touched() === since;
      state.phase = 'result'; state.result = result.body.result; state.open = false; paint();
      if (state.result.state === 'applied' && deps.reload) { if (deps.keep) deps.keep(state.result); await deps.reload(shown, untouched); }
      return;
    }
    state.phase = 'refused'; state.error = adminMergeFailure(result); paint();
    if ((disposed || !slot()) && deps.lost) deps.lost(adminMergeRefusalText(state.error.code));
  }
  // AIR-1119: «Это разные люди». The write and its effect on the list belong to `deps.different` (-> null or a text), so they survive this card. `deps.removed` leaves the card, only while the owner is still on it.
  async function different() {
    if (writing || disposed || !deps.different || state.phase !== 'preview' || !state.input || state.input.action !== 'merge' || !adminMergeSidesMatch(state)) return;
    writing = true;
    state.dismissing = true; state.notice = null; paint();
    // Read after the repaint: moving the focus to the panel counts as a touch of the section.
    const since = deps.touched ? deps.touched() : 0;
    const error = await deps.different(state.input.personIds, [...new Set(state.sides.map(side => side.name))].join(' · '));
    writing = false; state.dismissing = false;
    if (error) {
      state.notice = error; paint();
      if ((disposed || !slot()) && deps.lost) deps.lost(error);
      return;
    }
    // Whether the owner turned elsewhere is asked before the last repaint, which moves the focus itself.
    const stayed = !disposed && Boolean(slot()) && (!deps.touched || deps.touched() === since);
    state.phase = 'idle'; state.preview = null; state.input = null; state.open = false; paint();
    if (stayed && deps.removed) await deps.removed();
  }
  // The search of the second Person. Only the answers node is repainted, so the field keeps its caret.
  let searchSeq = 0, timer = null;
  const paintFound = () => { const node = slot() && host.querySelector('[data-merge-found]'); if (node) node.innerHTML = adminMergeFound(state.found); };
  async function search() {
    const query = state.query.trim(), seq = ++searchSeq;
    if (!query) { state.found = null; paintFound(); return; }
    state.found = {state: 'busy', rows: []}; paintFound();
    const view = await loadAdminPersonSearch({q: query, sort: ''}, {fetch: deps.fetch});
    if (seq !== searchSeq) return;
    state.found = view.state === 'ready' ? {state: 'ready', rows: view.items.filter(row => row.id && row.id !== person.personId).slice(0, 8)} : {state: 'error', rows: []};
    paintFound();
  }
  const onInput = event => {
    const field = event.target && event.target.closest ? event.target.closest('[data-merge-query]') : null;
    if (!field) return;
    state.query = String(field.value || '');
    if (timer) clearTimeout(timer);
    timer = setTimeout(search, 250);
  };
  const onClick = async event => {
    const target = event.target && event.target.closest ? event.target.closest('[data-merge-act]') : null;
    if (!target) return;
    const act = target.getAttribute('data-merge-act');
    if (act === 'open') {
      if (writing) return;
      // A second press closes the search; a comparison or an answer on screen gives way to it.
      if (state.open && (state.phase === 'idle' || state.phase === 'refused')) { latest += 1; searchSeq += 1; state.open = false; state.query = ''; state.found = null; state.phase = 'idle'; paint(); return; }
      latest += 1; state.phase = 'idle'; state.preview = null; state.input = null; state.open = true; paint(); const field = host.querySelector('[data-merge-query]'); if (field && field.focus) field.focus(); return; }
    if (act === 'close') { latest += 1; state.open = false; state.query = ''; state.found = null; state.phase = 'idle'; state.preview = null; state.input = null; searchSeq += 1; paint(); return; }
    if (act === 'choose') return mergeWith(target.getAttribute('data-merge-partner'));
    if (act === 'confirm') return confirm();
    if (act === 'different') return different();
    if (act === 'cancel') { if (writing) return; latest += 1; state.phase = 'idle'; state.preview = null; state.input = null; paint(); return; }
    if (act === 'reload') { if (deps.reload) await deps.reload(); return; }
    if (act === 'undo') { if (writing) return; state.open = false; const mine = start(); return previewOf({action: 'undo', personId: person.personId, revision: person.revision, mergeId: target.getAttribute('data-merge-id')}, [], mine); }
  };
  // The host outlives a re-render: the previous controller's listeners are removed, so one click is handled once.
  if (host.removeEventListener) { if (host.__mergeClick) host.removeEventListener('click', host.__mergeClick); if (host.__mergeInput) host.removeEventListener('input', host.__mergeInput); }
  if (host.__mergeDispose) host.__mergeDispose();
  host.__mergeDispose = () => { disposed = true; if (timer) clearTimeout(timer); };
  host.__mergeClick = onClick; host.__mergeInput = onInput;
  host.addEventListener('click', onClick);
  host.addEventListener('input', onInput);
  if (!deps.initial || deps.initial.ledger === undefined) loadLedger();
  // A saved name changes the journal, not the rest of the block.
  const journal = () => { const part = !disposed && slot() && host.querySelector('[data-merge-ledger-slot]'); if (part) part.innerHTML = adminMergeLedger(state.ledger, person); };
  return {state, paint, journal, click: onClick, input: onInput, loadLedger, search, offer: mergeWith};
}
