// AIR-982 S6a: the controller of the owner editor (ADR 0270 decision 6). It holds the editor state, calls the two routes (`ownerPreview`, `ownerConfirm` of POST /api/admin/people/<id>/name-review through the shared `adminPost`) and
// re-renders the editor slot with the pure view. It owns no storage and never retries a write: a missing answer is an UNKNOWN outcome the owner is told to re-read, and a confirm is only ever sent with the digest of the preview the owner saw.
// `host` is the slot element: {innerHTML, querySelector, addEventListener}. `deps`: {fetch, reload: () => Promise, person}.
const ADMIN_OWNER_ACTIONS = ['prefer', 'add_alias', 'reject', 'reverse', 'detach'];
function adminOwnerInputOf(action, person, attrs, value) {
  const base = {action, personId: person.personId, revision: person.revision};
  if (action === 'prefer' || action === 'add_alias') return {...base, value};
  if (action === 'detach') return {...base, recordIds: [attrs.record]};
  return {...base, recordId: attrs.record, scheme: attrs.scheme, value: attrs.key};
}
function adminOwnerFailure(result) {
  const body = result && result.body && typeof result.body === 'object' ? result.body : null;
  return {code: result.error || 'network', status: result.status || 0, ...(body && body.bound ? {bound: body.bound} : {})};
}
async function adminOwnerCall(person, payload, deps) {
  return adminPost('/people/' + encodeURIComponent(person.personId) + '/name-review', {personId: person.personId, ...payload}, {fetch: deps.fetch});
}
function adminPersonOwnerMount(host, person, deps) {
  const state = {phase: 'idle', draft: {value: ''}, ...(deps.initial || {})};
  const slot = () => host.querySelector('[data-owner-editor]');
  // After a paint the focus moves to the panel that now needs the owner (preview with its confirm button, result, refusal), so a keyboard or screen-reader owner lands on it.
  const paint = () => {
    const node = slot();
    if (node) node.outerHTML = adminPersonOwnerEditor(person, state);
    if (state.phase !== 'idle' && state.phase !== 'busy') { const panel = host.querySelector('[data-owner-state]'); if (panel && typeof panel.focus === 'function') panel.focus(); }
  };
  const read = () => { const field = host.querySelector('[data-owner-value]'); if (field && typeof field.value === 'string') state.draft.value = field.value; return state.draft.value; };
  async function preview(input) {
    state.phase = 'busy'; paint();
    const result = await adminOwnerCall(person, {ownerPreview: input}, deps);
    if (result.ok && result.body && result.body.ok && result.body.preview) { state.phase = 'preview'; state.preview = result.body.preview; state.input = input; }
    else { state.phase = 'refused'; state.error = adminOwnerFailure(result); }
    paint();
  }
  async function confirm() {
    if (state.phase !== 'preview') return;
    const {input, preview: shown} = state;
    state.phase = 'busy'; paint();
    const result = await adminOwnerCall(person, {ownerConfirm: {input, digest: shown.digest}}, deps);
    if (result.ok && result.body && result.body.ok && result.body.result) {
      state.phase = 'result'; state.result = result.body.result;
      paint();
      if (state.result.state === 'applied' && deps.reload) { if (deps.keep) deps.keep(state.result); await deps.reload(); }
      return;
    }
    state.phase = 'refused'; state.error = adminOwnerFailure(result); paint();
  }
  const onClick = async event => {
    const target = event.target && event.target.closest ? event.target.closest('[data-owner-act]') : null;
    if (!target) return;
    const act = target.getAttribute ? target.getAttribute('data-owner-act') : target.dataset && target.dataset.ownerAct;
    const attr = name => (target.getAttribute ? target.getAttribute(name) : null);
    if (act === 'confirm') return confirm();
    if (act === 'cancel') { state.phase = 'idle'; state.preview = null; paint(); return; }
    if (act === 'reload') { if (deps.reload) await deps.reload(); return; }
    if (!ADMIN_OWNER_ACTIONS.includes(act)) return;
    return preview(adminOwnerInputOf(act, person, {record: attr('data-owner-record'), scheme: attr('data-owner-scheme'), key: attr('data-owner-key')}, read()));
  };
  host.addEventListener('click', onClick);
  return {state, paint, click: onClick};
}
