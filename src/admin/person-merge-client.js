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
  const state = {phase: 'idle', ledger: {state: 'loading'}, draft: {partner: ''}, ...(deps.initial || {})};
  const slot = () => host.querySelector('[data-merge-editor]');
  const paint = () => {
    // A preview of the picked person must not stay confirmable after the pick has changed.
    const picked = deps.pick ? deps.pick() : null;
    if (state.phase === 'preview' && state.pickedId && (!picked || picked.personId !== state.pickedId)) { state.phase = 'idle'; state.preview = null; state.input = null; state.pickedId = null; }
    const node = slot();
    if (node) node.outerHTML = adminPersonMergeEditor(person, state, {pick: deps.pick ? deps.pick() : null});
    if (state.phase !== 'idle' && state.phase !== 'busy') { const panel = host.querySelector('[data-merge-state]'); if (panel && typeof panel.focus === 'function') panel.focus(); }
  };
  const readPartner = () => { const field = host.querySelector('[data-merge-partner]'); if (field && typeof field.value === 'string') state.draft.partner = field.value.trim(); return state.draft.partner; };
  async function loadLedger() {
    const result = await adminMergeCall(person, {ownerLedger: true}, deps);
    if (result.ok && result.body && result.body.ok && Array.isArray(result.body.ledger)) state.ledger = {state: 'ready', items: result.body.ledger};
    else state.ledger = {state: 'error', code: result.error || 'network'};
    paint();
  }
  async function previewOf(input) {
    state.phase = 'busy'; paint();
    const result = await adminMergeCall(person, {ownerPreview: input}, deps);
    if (result.ok && result.body && result.body.ok && result.body.preview) { state.phase = 'preview'; state.preview = result.body.preview; state.input = input; }
    else { state.phase = 'refused'; state.error = adminMergeFailure(result); state.preview = null; state.input = null; }
    paint();
  }
  // «этот человек «Имя» (фильмы: …)»: up to three films tell two people of one name apart. An unread list only leaves them out.
  async function label(which, of) {
    const films = await loadAdminPersonFilmography(of.personId, {fetch: deps.fetch, limit: 3});
    const titles = films.state === 'ready' ? films.films.filter(film => film.readable).slice(0, 3).map(film => (film.title || film.titleFallback || film.originalTitle || 'без названия') + (film.year ? ', ' + film.year : '')) : [];
    const name = (of.name && of.name.value) || of.originalName || 'без имени';
    return `${which} «${name}» (${titles.length ? 'фильмы: ' + titles.join('; ') : 'фильмы не прочитаны'})`;
  }
  // The other Person is read through the S4 detail route: it must be a live (found) Person, and its revision is the one the preview pins.
  async function mergeWith(partnerId) {
    if (!partnerId || partnerId === person.personId) { state.phase = 'refused'; state.error = {code: 'person_owner_input_invalid', status: 400}; paint(); return; }
    state.phase = 'busy'; paint();
    const raw = await adminCall(adminPersonPath(partnerId), {}, {fetch: deps.fetch});
    const detail = adminPersonDetailView(raw);
    if (detail.verdict === 'redirected') { state.phase = 'refused'; state.error = {code: 'partner_redirected', status: 409}; paint(); return; }
    if ((detail.verdict !== 'found' && detail.verdict !== 'conflict') || !detail.person || !Number.isSafeInteger(detail.person.revision)) { state.phase = 'refused'; state.error = {code: 'partner_unavailable', status: 409}; paint(); return; }
    state.labels = {[person.personId]: await label('этот человек', person), [detail.person.personId]: await label('выбранный в поиске', detail.person)};
    return previewOf({action: 'merge', personIds: [person.personId, detail.person.personId], revisions: {[person.personId]: person.revision, [detail.person.personId]: detail.person.revision}});
  }
  async function confirm() {
    if (!state.input || !state.preview) return;
    const {input, preview: shown} = state;
    state.phase = 'busy'; paint();
    const result = await adminMergeCall(person, {ownerConfirm: {input, digest: shown.digest}}, deps);
    if (result.ok && result.body && result.body.ok && result.body.result) {
      state.phase = 'result'; state.result = result.body.result; paint();
      if (state.result.state === 'applied' && deps.reload) { if (deps.keep) deps.keep(state.result); await deps.reload(); }
      return;
    }
    state.phase = 'refused'; state.error = adminMergeFailure(result); paint();
  }
  const onClick = async event => {
    const target = event.target && event.target.closest ? event.target.closest('[data-merge-act]') : null;
    if (!target) return;
    const act = target.getAttribute('data-merge-act');
    if (act === 'confirm') return confirm();
    if (act === 'cancel') { state.phase = 'idle'; state.preview = null; state.input = null; paint(); return; }
    if (act === 'reload') { if (deps.reload) await deps.reload(); return; }
    if (act === 'merge-typed') return mergeWith(readPartner());
    if (act === 'merge-picked') { const picked = deps.pick ? deps.pick() : null; state.pickedId = picked && picked.personId; return mergeWith(picked && picked.personId); }
    if (act === 'undo') return previewOf({action: 'undo', personId: person.personId, revision: person.revision, mergeId: target.getAttribute('data-merge-id')});
  };
  // The host outlives a re-render: the previous controller's listener is removed, so one click is handled once.
  if (host.__mergeClick && host.removeEventListener) host.removeEventListener('click', host.__mergeClick);
  host.__mergeClick = onClick;
  host.addEventListener('click', onClick);
  if (!deps.initial || deps.initial.ledger === undefined) loadLedger();
  return {state, paint, click: onClick, loadLedger};
}
