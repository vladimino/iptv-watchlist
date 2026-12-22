// AIR-982 S6b-2 (ADR 0270 decision 7): the pure markup of the OWNER MERGE and UNDO on the canonical Person card of Admin. Strings in, strings out: no DOM, no fetch, no state of its own. The state is the one the controller
// (src/admin/person-merge-client.js) holds: the merge ledger of the Person, a preview (the exact consequences, the typed blockers and the confirm step), a result or a typed refusal. English copy. Every value that came from the server
// is escaped with `adminEscape` (the page script bundled after this file); a code without a text is shown as the code and is never turned into a success.
const ADMIN_MERGE_BLOCKER_TEXT = {
  merge_missing: 'This merge is not in the ledger.',
  not_a_merge: 'The ledger entry is a split, not a merge.',
  already_reverted: 'This merge was already undone.',
  survivor_mismatch: 'This Person is not the one that survived this merge.',
  survivor_redirected: 'This Person was later merged into another Person, so this merge can no longer be undone exactly.',
  member_moved: 'A record of this merge has since moved to another Person.',
  later_operation: 'A later merge or split involves this Person. Undo that first.',
  restored_id_state: 'A Person that would be restored changed state: it is missing, holds records, or no longer redirects here.',
  fact_spans_groups: 'A stored name fact spans records that would go back to different Persons, so it cannot be split exactly.',
  redirect_not_derivable: 'An older redirect to this Person cannot be traced back to the earlier merge that made it, so it cannot be restored exactly.',
  separate_differs: 'The recorded decision no longer matches the ledger (record set).',
  restore_set_differs: 'The recorded decision no longer matches the ledger (restored Persons).',
};
const ADMIN_MERGE_BLOCKER_REASON = {absent: 'no earlier merge explains it', ambiguous: 'more than one earlier merge could explain it', survivor_outside_set: 'its earlier merge was won by a Person outside this merge'};
const ADMIN_MERGE_REFUSAL_TEXT = {
  person_owner_input_invalid: 'The command is not valid. Nothing was written.',
  person_preview_digest_invalid: 'The confirmation is damaged. Preview again.',
  person_preview_digest_mismatch: 'The state changed after the preview, so the confirmation was not accepted. Nothing further was written. Preview again.',
  person_owner_decision_stale: 'A Person changed since you saw it. Nothing was merged or undone. Reload the card and preview again.',
  person_owner_decision_state: 'The command does not fit the current state of these Persons (one is not live, or the evidence does not prove one human).',
  person_owner_decision_conflict: 'An owner decision on these records contradicts this command. Nothing was written.',
  person_owner_decision_unproven: 'That decision is not valid any more.',
  person_merge_unproven: 'The stored evidence does not prove that these Persons are one human, so they were not merged.',
  person_merge_id_reused: 'This command id was already used for a different merge.',
  person_decision_consumed: 'This decision was already used.',
  person_authority_legacy: 'The Person catalogue is not in canonical mode yet: merge and undo are closed.',
  person_owner_unit_bound: 'The merge would rewrite too many search entries for one atomic write. Nothing was written. Merge fewer Persons.',
  film_person_bounded: 'Too many rows for one atomic write. Nothing was written.',
  film_person_precondition: 'A Person or its neighbours changed while the command was being written. Nothing was merged or undone. Preview again.',
  film_person_revision_conflict: 'A Person changed while the command was being written. Nothing was merged or undone. Preview again.',
  film_person_held: 'The Person catalogue is temporarily held. Retry later.',
  film_person_unavailable: 'The Person catalogue is not answering. Retry later.',
  canonical_person_schema: 'The Person catalogue schema is not ready. Nothing was written.',
  person_owner_authority_unavailable: 'The owner decision store is unavailable.',
  person_owner_writes_held: 'Owner decision writes are held. Retry later.',
  person_owner_registration_version_conflict: 'Another owner write happened at the same time. Retry with the same confirmation.',
  scope_off: 'Writing is off: the Person Enrichment scope is not enabled. Nothing was written.',
  undo_not_exact: 'This merge cannot be undone exactly. Nothing was written. Reasons:',
  partner_unavailable: 'The other Person could not be read as a live Person, so no preview was made.',
  partner_redirected: 'That id is a retired Person that redirects elsewhere. Use the Person it points to.',
  network: 'No answer from the server. The outcome is unknown: reload the card before repeating.',
  aborted: 'The request was interrupted. The outcome is unknown: reload the card.',
};
const ADMIN_MERGE_RESULT_TEXT = {
  applied: 'Done. The card was reloaded from the server.',
  replayed: 'This command was already written earlier. Nothing was written again.',
  noop: 'The writer found nothing to change.',
  skipped: 'The decision was accepted but the writer route is not open yet. Nothing was written to the catalogue.',
  unknown: 'The outcome of the write is unknown. Reload the card before repeating; the same confirmation is safe to send again.',
};
const ADMIN_MERGE_RETRIABLE = ['person_owner_writes_held', 'person_owner_registration_version_conflict', 'film_person_held', 'film_person_unavailable', 'person_owner_authority_unavailable'];
function adminMergeRefusalText(code) { return ADMIN_MERGE_REFUSAL_TEXT[code] || 'Refused: ' + code + '. Nothing further was written.'; }
function adminMergeBlockers(list) {
  const items = (Array.isArray(list) ? list : []).map(item => {
    const text = ADMIN_MERGE_BLOCKER_TEXT[item && item.code] || 'Blocked: ' + (item && item.code);
    const extra = [item && item.from ? item.from : null, item && item.recordId ? item.recordId : null, item && item.reason ? (ADMIN_MERGE_BLOCKER_REASON[item.reason] || item.reason) : null].filter(Boolean).join(' · ');
    return `<li data-merge-blocker="${adminEscape(item && item.code)}">${adminEscape(text)}${extra ? ' <span class="muted">(' + adminEscape(extra) + ')</span>' : ''}</li>`;
  });
  return items.length ? `<ul class="admin-person-list" data-merge-blockers>${items.join('')}</ul>` : '';
}
function adminMergeProgress(progress) {
  if (!progress) return '';
  const lines = [];
  if (progress.evidenceWritten) lines.push(progress.evidenceRemoved ? 'The "same person" evidence written for this merge was taken back.' : 'The "same person" evidence for this merge is stored; the merge itself was not written.');
  if (progress.revoked) lines.push('The merge evidence was revoked; the merge itself is still in force.');
  if (progress.decisionRegistered && !progress.evidenceRemoved) lines.push('The decision is registered; confirming again with the same preview resumes it.');
  return lines.length ? `<ul class="admin-person-list" data-merge-progress>${lines.map(line => `<li>${adminEscape(line)}</li>`).join('')}</ul>` : '';
}
function adminMergeEffects(preview) {
  const e = preview.effects || {};
  const li = text => `<li>${adminEscape(text)}</li>`;
  const rows = [];
  if (preview.action === 'merge') {
    rows.push(li(`Survivor: ${e.survivor}. Retired into it: ${(e.retired || []).join(', ')}.`));
    for (const item of e.movedRecords || []) rows.push(li(`Record ${item.recordId} moves from ${item.fromPerson} to the survivor.`));
    for (const row of e.movedKeyRows || []) rows.push(li(`Key ${row.scheme} ${row.value} moves with record ${row.recordId}.`));
    for (const item of (e.redirects && e.redirects.written) || []) rows.push(li(`Redirect written: ${item.from} → ${item.to}.`));
    for (const item of (e.redirects && e.redirects.repointed) || []) rows.push(li(`Older redirect repointed: ${item.from} → ${item.to}.`));
    const evidence = e.evidence || {links: [], alreadyStored: []};
    rows.push(li(`Evidence written first: ${(evidence.links || []).map(link => link[0] + ' = ' + link[1]).join('; ')}${(evidence.alreadyStored || []).length ? ' (already stored)' : ''}.`));
    rows.push(li('Nothing is copied or deleted: names, keys, credits and portraits stay with their records. Undo restores the original ids exactly, from the ledger.'));
  } else {
    for (const item of e.restored || []) rows.push(li(`Restored: ${item.personId} with records ${(item.recordIds || []).join(', ')}.`));
    for (const id of (e.redirects && e.redirects.deleted) || []) rows.push(li(`Redirect removed: ${id}.`));
    for (const item of (e.redirects && e.redirects.repointed) || []) rows.push(li(`Earlier redirect restored: ${item.from} → ${item.to}.`));
    const evidence = e.ownerEvidence || {revoke: []};
    rows.push(li(`Evidence revoked first: ${(evidence.revoke || []).map(link => link[0] + ' = ' + link[1]).join('; ') || 'none left'}${evidence.alreadyRevoked ? ' (already revoked)' : ''}.`));
    rows.push(li('Records written after the merge go back with their record. Nothing else changes.'));
  }
  return rows.join('');
}
function adminMergePreviewPanel(state) {
  const p = state.preview;
  const b = p.bound && p.bound.state === 'checked' ? `Search entries rewritten: ${p.bound.units}; statements ${p.bound.statements} of ${p.bound.limit.statements}.` : 'Search index not built: nothing to rewrite there.';
  const title = p.action === 'merge' ? 'Preview: merge Persons' : 'Preview: undo merge';
  return `<div class="admin-owner-preview" data-merge-state="preview" tabindex="-1" role="group" aria-label="${title}"><h4>${title}</h4><p class="muted">Nothing is written yet. Confirming writes the steps below in order.</p><ul class="admin-person-list" data-merge-effects>${adminMergeEffects(p)}</ul>`
    + `<p class="muted">${adminEscape(b)}</p><p class="admin-provenance">Preview ${adminEscape(p.digest.slice(0, 12))}</p>`
    + '<div class="admin-owner-actions"><button type="button" class="admin-owner-confirm" data-merge-act="confirm">Confirm and write</button> <button type="button" data-merge-act="cancel">Cancel</button></div></div>';
}
function adminMergeLedger(ledger) {
  if (!ledger || ledger.state === 'loading') return '<p class="muted" data-merge-ledger="loading">Reading the merge ledger…</p>';
  if (ledger.state === 'error') return `<p class="muted" data-merge-ledger="error">The merge ledger could not be read (${adminEscape(ledger.code)}).</p>`;
  if (!ledger.items.length) return '<p class="muted" data-merge-ledger="empty">This Person has not absorbed any other Person.</p>';
  return '<ul class="admin-person-list" data-merge-ledger="ready">' + ledger.items.map(item => `<li data-merge-id="${adminEscape(item.mergeId)}">${adminEscape((item.retired || []).join(', '))} merged in (${adminEscape(item.basis)}, ${adminEscape(String(item.at).slice(0, 10))}), ${adminEscape((item.recordIds || []).length)} record(s) <button type="button" data-merge-act="undo" data-merge-id="${adminEscape(item.mergeId)}">Undo this merge</button></li>`).join('') + '</ul>';
}
// state: {phase: idle|busy|preview|result|refused, preview?, result?, error?: {code, status, bound?, blockers?, progress?, conflict?}, ledger, draft?: {partner}}; ctx: {pick: {personId, name}|null}.
function adminPersonMergeEditor(person, state, ctx) {
  const st = state || {phase: 'idle', ledger: {state: 'loading'}};
  const busy = st.phase === 'busy';
  const lock = busy ? ' disabled' : '';
  const pick = ctx && ctx.pick && ctx.pick.personId && ctx.pick.personId !== person.personId ? ctx.pick : null;
  const partner = st.draft && typeof st.draft.partner === 'string' ? st.draft.partner : '';
  let panel = '';
  if (st.phase === 'preview') panel = adminMergePreviewPanel(st);
  else if (st.phase === 'result') panel = `<div class="admin-owner-result" data-merge-state="result" tabindex="-1" data-merge-result="${adminEscape(st.result.state)}" role="status"><p><b>${adminEscape(ADMIN_MERGE_RESULT_TEXT[st.result.state] || st.result.state)}</b></p><button type="button" data-merge-act="reload">Reload card</button></div>`;
  else if (st.phase === 'refused') {
    const err = st.error;
    const retry = ADMIN_MERGE_RETRIABLE.includes(err.code) && st.input && st.preview ? ' <button type="button" data-merge-act="confirm">Retry the same confirmation</button>' : '';
    panel = `<div class="admin-owner-refused" data-merge-state="refused" tabindex="-1" data-merge-code="${adminEscape(err.code)}" role="alert"><p><b>${adminEscape(adminMergeRefusalText(err.code))}</b></p>${adminMergeBlockers(err.blockers)}${adminMergeProgress(err.progress)}`
      + `${err.conflict ? '<p class="muted">Conflicting evidence: ' + adminEscape(err.conflict.map(link => link.join(' = ')).join('; ')) + '</p>' : ''}${err.bound ? `<p class="muted">Measured: ${adminEscape(err.bound.statements)} statements, ${adminEscape(err.bound.bytes)} bytes (limit ${adminEscape(err.bound.limit.statements)} / ${adminEscape(err.bound.limit.bytes)}).</p>` : ''}<p>${retry}<button type="button" data-merge-act="reload">Reload card</button></p></div>`;
  } else if (busy) panel = '<p class="muted" data-merge-state="busy" role="status">Working…</p>';
  const pickRow = pick ? `<p data-merge-pick-row>Selected in search: <b>${adminEscape(pick.name || pick.personId)}</b> <span class="muted">${adminEscape(pick.personId)}</span> <button type="button" data-merge-act="merge-picked"${lock}>Merge with this Person</button></p>` : '<p class="muted">Select another Person in the search results (Select for merge), or enter its id below.</p>';
  return `<section class="admin-merge-editor" data-merge-editor data-merge-revision="${adminEscape(person.revision)}"><h3>Merge and undo</h3>`
    + '<p class="muted">Merging makes two Person ids one. The survivor is chosen by the evidence, never by you. Every action first shows its exact effects and writes nothing; writing happens only after you confirm.</p>'
    + `${pickRow}<div class="admin-owner-name"><label for="admin-merge-partner">Other Person id</label> <input id="admin-merge-partner" type="text" maxlength="300" autocomplete="off" data-merge-partner value="${adminEscape(partner)}"${lock}> <button type="button" data-merge-act="merge-typed"${lock}>Preview merge</button></div>`
    + `<h4>Merges this Person absorbed</h4>${adminMergeLedger(st.ledger)}<div class="admin-owner-panel" data-merge-panel aria-live="polite">${panel}</div></section>`;
}
function adminMergePickButton(row, picked) {
  const on = picked && picked.personId === row.id;
  return `<button type="button" class="admin-merge-pick" data-merge-pick="${adminEscape(row.id)}" data-merge-name="${adminEscape(row.name || row.id)}" aria-pressed="${on ? 'true' : 'false'}">${on ? 'Selected for merge' : 'Select for merge'}</button>`;
}
