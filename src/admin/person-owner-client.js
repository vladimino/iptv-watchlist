// AIR-982 S6a, AIR-1112 (ADR 0296 decision 6): one press writes a Russian Person name (`prefer`) or a variant (`add_alias`). `adminSavePersonName` runs the no-write preview (`ownerPreview`) and then the confirm (`ownerConfirm`) with that preview's digest, both on
// POST /api/admin/people/<id>/name-review through the shared `adminPost`. It never repeats a write: a confirm without a clear answer is an UNKNOWN outcome the owner is told to check. It owns no storage.
function adminOwnerFailureCode(result) { return (result && result.error) || 'network'; }
async function adminOwnerCall(person, payload, deps) {
  return adminPost('/people/' + encodeURIComponent(person.personId) + '/name-review', {personId: person.personId, ...payload}, {fetch: deps.fetch});
}
// -> {state: 'saved', result} | {state: 'refused', code} (nothing was written) | {state: 'unknown', code}
async function adminSavePersonName(person, value, deps, action = 'prefer', replaces = '') {
  // A name to delete is sent as stored: it addresses a row, it is not new text.
  const name = action === 'remove_name' ? String(value ?? '') : String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return {state: 'refused', code: 'person_owner_input_invalid'};
  const input = {action, personId: person.personId, revision: person.revision, value: name, ...(replaces ? {replaces} : {})};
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
  // What the page does after a save (a re-read of the card). The next save waits for it, so it pins the new revision.
  let settling = null;
  // The host outlives the card: a late answer must never paint over the editor of another Person.
  const slot = () => { const node = host.querySelector('[data-owner-editor]'); const owner = node && node.getAttribute ? node.getAttribute('data-owner-person') : null; return owner && owner !== person.personId ? null : node; };
  // After a paint the focus moves to the answer, so a keyboard or screen-reader owner lands on it, but only while the focus still rests in the editor or nowhere.
  const paint = () => {
    const node = slot();
    if (!node) return false;
    const doc = node.ownerDocument, active = doc ? doc.activeElement : null;
    const free = !active || active === doc.body || Boolean(node.contains && node.contains(active));
    node.outerHTML = adminPersonOwnerEditor(person, state);
    if (free && state.phase !== 'idle' && state.phase !== 'busy') { const panel = host.querySelector('[data-owner-state]'); if (panel && typeof panel.focus === 'function') panel.focus(); }
    return true;
  };
  const read = () => { const field = host.querySelector('[data-owner-value]'); if (field && typeof field.value === 'string') state.draft = {value: field.value}; return state.draft ? state.draft.value : ''; };
  const answer = (phase, fields) => { Object.assign(state, {phase}, fields); paint(); };
  // `chosen` is a variant of the list («Сделать главным»); without it the field is added: a variant, or the main name when the Person has none.
  async function write(chosen, removed) {
    if (state.phase === 'busy') return;
    const typed = read(), picked = typeof chosen === 'string', removing = typeof removed === 'string';
    const editing = !picked && !removing ? state.editing || '' : '';
    const value = removing ? removed : String(picked ? chosen : typed).replace(/\s+/g, ' ').trim();
    if (editing && value === editing) { stopEditing(); return answer('result', {result: {state: 'unchanged'}}); }
    const since = deps.touched ? deps.touched() : 0;
    state.phase = 'busy'; paint();
    // The command is chosen after the re-read of the last save: the Person may have got its main name from it.
    if (settling) await settling;
    const main = (person.name && person.name.value) || '';
    const action = removing ? 'remove_name' : editing ? (editing === main ? 'prefer' : 'add_alias') : picked || !main ? 'prefer' : 'add_alias';
    if (action === 'add_alias' && value === main) return answer('result', {result: {state: 'current'}});
    const outcome = await adminSavePersonName(person, value, deps, action, editing);
    // A variant the Person already has, perhaps one the list leaves out: it is listed, so it can be made the main one.
    if (action === 'add_alias' && !editing && outcome.state === 'refused' && outcome.code === 'person_owner_already_effective') {
      state.extra = person.extraVariants = [...(state.extra || []), value]; state.draft = {value: ''};
      return answer('result', {result: {state: 'listed'}});
    }
    if (outcome.state === 'saved') {
      // Read before the paint: the answer takes the focus, which is not the owner turning to something else.
      const untouched = !deps.touched || deps.touched() === since;
      // A deleted or edited value leaves the list of refused additions, and an edit of it ends.
      if (removing || editing) state.extra = person.extraVariants = (state.extra || []).filter(item => item !== (removing ? value : editing));
      if (editing || (removing && state.editing === value)) stopEditing();
      else if (!picked && !removing) state.draft = {value: ''};
      const said = outcome.result.state !== 'applied' ? outcome.result.state : removing ? 'removed' : action === 'add_alias' && !editing ? 'added' : 'applied';
      answer('result', {result: {...outcome.result, state: said}});
      // A deleted or edited name may be the main line itself: the whole editor is painted again over the re-read card.
      if (deps.saved) return (settling = (removing || editing) ? Promise.resolve(deps.saved(outcome, untouched, action, Boolean(editing))).then(() => { read(); paint(); }) : deps.saved(outcome, untouched, action));
      if (deps.reload) { if (deps.keep) deps.keep(outcome.result); await deps.reload(); }
      return;
    }
    state.phase = outcome.state; state.error = {code: outcome.code};
    if (!paint() && deps.lost) deps.lost(state.phase === 'unknown' ? ADMIN_OWNER_UNKNOWN_TEXT : adminOwnerRefusalText(outcome.code));
  }
  const stopEditing = () => { state.editing = ''; state.draft = {value: ''}; state.open = false; };
  const focusField = () => { const field = host.querySelector('[data-owner-value]'); if (field && field.focus) field.focus(); };
  const onClick = async event => {
    const target = event.target && event.target.closest ? event.target.closest('[data-owner-act]') : null;
    const act = target && target.getAttribute('data-owner-act');
    if (!act) {
      const spell = event.target && event.target.closest ? event.target.closest('[data-person-spellings]') : null;
      if (spell && spell.getAttribute('data-person-spellings') !== null) { read(); state.spellings = !state.spellings; paint(); return undefined; }
      const pencil = event.target && event.target.closest ? event.target.closest('[data-owner-edit]') : null;
      const old = pencil && pencil.getAttribute('data-owner-edit');
      if (old) {
        if (state.phase === 'busy') return undefined;
        Object.assign(state, {phase: 'idle', editing: old, draft: {value: old}}); paint(); return focusField();
      }
      const cross = event.target && event.target.closest ? event.target.closest('[data-owner-remove]') : null;
      const gone = cross && cross.getAttribute('data-owner-remove');
      if (gone) return write(undefined, gone);
      const pick = event.target && event.target.closest ? event.target.closest('[data-owner-variant]') : null;
      const value = pick && pick.getAttribute('data-owner-variant');
      return value ? write(value) : undefined;
    }
    if (act === 'open') { state.open = true; paint(); return focusField(); }
    if (act === 'cancel') { if (state.phase === 'busy') return undefined; stopEditing(); state.phase = 'idle'; paint(); return undefined; }
    if (act === 'add') return write();
    if (act === 'reload' && deps.reload) await deps.reload();
  };
  const onKey = async event => { if (event.key === 'Enter' && !event.isComposing && event.target && event.target.closest && event.target.closest('[data-owner-value]')) { event.preventDefault(); return write(); } };
  // The host outlives a re-render: the previous controller's listeners are removed, so one press is handled once.
  if (host.removeEventListener) { if (host.__ownerClick) host.removeEventListener('click', host.__ownerClick); if (host.__ownerKey) host.removeEventListener('keydown', host.__ownerKey); }
  // «Добавить» is off while the field is empty.
  const onInput = event => {
    if (!(event.target && event.target.closest && event.target.closest('[data-owner-value]'))) return;
    const button = host.querySelector('[data-owner-act="add"]');
    if (button) button.disabled = !String(event.target.value || '').trim();
  };
  if (host.removeEventListener && host.__ownerInput) host.removeEventListener('input', host.__ownerInput);
  host.__ownerClick = onClick; host.__ownerKey = onKey; host.__ownerInput = onInput;
  host.addEventListener('input', onInput);
  host.addEventListener('click', onClick);
  host.addEventListener('keydown', onKey);
  return {state, paint, click: onClick};
}
