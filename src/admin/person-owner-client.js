// AIR-982 S6a, AIR-1112 (ADR 0296 decision 6): one press saves a Russian Person name. `adminSavePersonName` runs the no-write preview (`ownerPreview`) and then the confirm (`ownerConfirm`) with that preview's digest, both on
// POST /api/admin/people/<id>/name-review through the shared `adminPost`. It never repeats a write: a confirm without a clear answer is an UNKNOWN outcome the owner is told to check. It owns no storage.
function adminOwnerFailureCode(result) { return (result && result.error) || 'network'; }
async function adminOwnerCall(person, payload, deps) {
  return adminPost('/people/' + encodeURIComponent(person.personId) + '/name-review', {personId: person.personId, ...payload}, {fetch: deps.fetch});
}
// -> {state: 'saved', result} | {state: 'refused', code} (nothing was written) | {state: 'unknown', code}
async function adminSavePersonName(person, value, deps) {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return {state: 'refused', code: 'person_owner_input_invalid'};
  const input = {action: 'prefer', personId: person.personId, revision: person.revision, value: name};
  const shown = await adminOwnerCall(person, {ownerPreview: input}, deps);
  if (!(shown.ok && shown.body && shown.body.ok && shown.body.preview)) {
    const code = adminOwnerFailureCode(shown);
    return {state: 'refused', code: code === 'network' || code === 'aborted' ? 'preview_network' : code};
  }
  const done = await adminOwnerCall(person, {ownerConfirm: {input, digest: shown.body.preview.digest}}, deps);
  if (done.ok && done.body && done.body.ok && done.body.result) {
    return done.body.result.state === 'skipped' ? {state: 'refused', code: 'skipped'} : {state: 'saved', result: done.body.result, value: name};
  }
  const code = adminOwnerFailureCode(done);
  const known = code !== 'network' && code !== 'aborted' && !(done.body && done.body.progress) && Object.prototype.hasOwnProperty.call(ADMIN_OWNER_REFUSAL_TEXT, code);
  return {state: known ? 'refused' : 'unknown', code};
}
// The controller of the card's editor. `host`: {querySelector, addEventListener, removeEventListener?}. `deps`: {fetch, reload: () => Promise, keep, initial}.
function adminPersonOwnerMount(host, person, deps) {
  const state = {phase: 'idle', ...(deps.initial || {})};
  const slot = () => host.querySelector('[data-owner-editor]');
  // After a paint the focus moves to the answer, so a keyboard or screen-reader owner lands on it.
  const paint = () => {
    const node = slot();
    if (node) node.outerHTML = adminPersonOwnerEditor(person, state);
    if (state.phase !== 'idle' && state.phase !== 'busy') { const panel = host.querySelector('[data-owner-state]'); if (panel && typeof panel.focus === 'function') panel.focus(); }
  };
  const read = () => { const field = host.querySelector('[data-owner-value]'); if (field && typeof field.value === 'string') state.draft = {value: field.value}; return state.draft ? state.draft.value : ''; };
  async function save() {
    if (state.phase === 'busy') return;
    const value = read();
    state.phase = 'busy'; paint();
    const outcome = await adminSavePersonName(person, value, deps);
    if (outcome.state === 'saved') {
      state.phase = 'result'; state.result = outcome.result; paint();
      if (deps.reload) { if (deps.keep) deps.keep(outcome.result); await deps.reload(); }
      return;
    }
    state.phase = outcome.state; state.error = {code: outcome.code}; paint();
  }
  const onClick = async event => {
    const target = event.target && event.target.closest ? event.target.closest('[data-owner-act]') : null;
    if (!target) return;
    const act = target.getAttribute('data-owner-act');
    if (act === 'save') return save();
    if (act === 'reload' && deps.reload) await deps.reload();
  };
  const onKey = async event => { if (event.key === 'Enter' && event.target && event.target.closest && event.target.closest('[data-owner-value]')) { event.preventDefault(); return save(); } };
  // The host outlives a re-render: the previous controller's listeners are removed, so one press is handled once.
  if (host.removeEventListener) { if (host.__ownerClick) host.removeEventListener('click', host.__ownerClick); if (host.__ownerKey) host.removeEventListener('keydown', host.__ownerKey); }
  host.__ownerClick = onClick; host.__ownerKey = onKey;
  host.addEventListener('click', onClick);
  host.addEventListener('keydown', onKey);
  return {state, paint, click: onClick};
}
