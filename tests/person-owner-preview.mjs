// AIR-982 S6a (ADR 0270 decision 6): the owner command contract of the canonical Person editor. Offline scratch sqlite only: the REAL migration chain, writers, readers and receipts; no Cloudflare, provider or network.
// Sections (OWNER_PREVIEW_ONLY=1,2,... runs a subset; OWNER_PREVIEW_SOURCE points the file at a mutant, tests/person-owner-preview-mutation.mjs):
//  1 input and identity (pure)   2 the preview writes nothing   3 the digest binds the exact input   4 stale revision refuses and is never refreshed   5 prefer and add_alias end to end, replay
//  6 reject and reverse end to end (the modeled claim equals the real claim)   7 detach end to end (minted ids, modeled claims, bound)   8 the unit bound   9 refusals   10 the overlay disposition
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import crypto from 'node:crypto';
import {ownerWorld, TA, TD, LA, S, Y, IMDB, T, exec, rows, rev, writeEnv} from './support/person-owner-fixture.mjs';
import {counting} from './support/person-search-fixture.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Members from '../src/canonical-person-membership.js';
import {overlayDisposition, OVERLAY_DISPOSITIONS} from '../src/canonical-person-owner-overlay.js';

const M = await import(process.env.OWNER_PREVIEW_SOURCE ? pathToFileURL(path.resolve(process.env.OWNER_PREVIEW_SOURCE)).href : '../src/canonical-person-owner-preview.js');
const only = process.env.OWNER_PREVIEW_ONLY ? new Set(process.env.OWNER_PREVIEW_ONLY.split(',')) : null;
const on = n => !only || only.has(String(n));
const code = promise => promise.then(() => null, error => error.code || error.message);
const dump = file => crypto.createHash('sha256').update(JSON.stringify(['person','person_record','person_record_alias','person_record_external_id','person_key_claim','person_dimension','person_alias','person_redirect','canonical_revision','canonical_write_receipt','owner_review_entry','person_search_term','person_search_sort'].map(t => { try { return rows(file, `SELECT * FROM ${t} ORDER BY 1,2,3`); } catch { return t; } }))).digest('hex');
const confirm = (env, input, digest) => M.confirmOwnerCommand(env, {input, digest, now: () => T});
const withRev = (file, input) => ({...input, revision: rev(file, input.personId)});
const PREFER = {action: 'prefer', personId: TA, value: 'Клинт Иствуд'};
const ALIAS = {action: 'add_alias', personId: TA, value: 'Клинт'};
const REJECT = {action: 'reject', personId: TA, recordId: TD, scheme: 'imdb_nm', value: IMDB};
const DETACH = {action: 'detach', personId: TA, recordIds: [LA]};

// ---- 1. input and identity ----
if (on(1)) {
  const n = M.normalizeOwnerInput({action: 'prefer', personId: TA, revision: 2, value: '  Клинт \u00a0 Иствуд '});
  assert.deepEqual(n, {action: 'prefer', personId: TA, revision: 2, value: 'Клинт Иствуд'}, 'NFC, collapsed whitespace, trimmed');
  for (const bad of [null, [], {}, {action: 'merge', personId: TA, revision: 0}, {action: 'prefer', personId: 'x', revision: 0, value: 'a'}, {action: 'prefer', personId: TA, revision: -1, value: 'a'}, {action: 'prefer', personId: TA, revision: 1.5, value: 'a'},
    {action: 'prefer', personId: TA, revision: 0, value: ''}, {action: 'prefer', personId: TA, revision: 0, value: 'a\u0000b'}, {action: 'prefer', personId: TA, revision: 0, value: 'x'.repeat(201)}, {action: 'prefer', personId: TA, revision: 0, value: 'a', extra: 1},
    {action: 'detach', personId: TA, revision: 0, recordIds: []}, {action: 'detach', personId: TA, revision: 0, recordIds: [LA, LA]}, {action: 'detach', personId: TA, revision: 0, recordIds: ['nope']},
    {action: 'reject', personId: TA, revision: 0, recordId: TD, scheme: 'nope', value: 'x'}, {action: 'reject', personId: TA, revision: 0, recordId: TD, scheme: 'imdb_nm'}]) {
    assert.throws(() => M.normalizeOwnerInput(bad), error => error.code === 'person_owner_input_invalid', JSON.stringify(bad));
  }
  assert.deepEqual(M.normalizeOwnerInput({action: 'detach', personId: TA, revision: 0, recordIds: [TD, LA]}).recordIds, [LA, TD].sort(), 'record ids are sorted');
  const id = await M.ownerCommandId(n);
  assert.match(id, /^oc-[0-9a-f]{40}$/);
  assert.equal(id, await M.ownerCommandId({...n}), 'the id is a function of the input alone');
  assert.notEqual(id, await M.ownerCommandId({...n, value: 'Другой'}));
  assert.notEqual(id, await M.ownerCommandId({...n, revision: 3}), 'the revision the owner saw is part of the command');
  assert.deepEqual([...M.OWNER_ACTIONS], ['prefer', 'add_alias', 'remove_name', 'reject', 'reverse', 'detach'], '"different" is no action');
}

// ---- 2. the preview writes nothing ----
if (on(2)) {
  const file = await ownerWorld({index: true});
  const before = dump(file);
  const probe = counting(file);
  for (const input of [PREFER, ALIAS, REJECT, DETACH]) {
    const preview = await M.previewOwnerCommand(probe.env, withRev(file, input));
    assert.equal(preview.contract, 'person-owner-preview/1');
    assert.match(preview.digest, /^[0-9a-f]{64}$/);
    assert.equal(preview.confirmable, true);
  }
  assert.equal(probe.stats.written, 0, 'no row is written by a preview');
  assert.ok(probe.seen.statements.length > 0 && probe.seen.statements.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'a preview runs SELECT statements only');
  assert.equal(dump(file), before, 'every table is byte-identical after the previews');
  assert.equal(rows(file, 'SELECT COUNT(*) n FROM owner_review_entry')[0].n, 0, 'no owner decision is registered');
}

// ---- 3. the digest binds the exact input ----
if (on(3)) {
  const file = await ownerWorld();
  const env = writeEnv(file);
  const base = withRev(file, PREFER);
  const first = await M.previewOwnerCommand(env, base);
  assert.equal((await M.previewOwnerCommand(env, base)).digest, first.digest, 'the same input gives the same digest');
  assert.equal((await M.previewOwnerCommand(env, {...base, value: ' Клинт   Иствуд'})).digest, first.digest, 'the normalized input is what is bound');
  const other = await M.previewOwnerCommand(env, {...base, value: 'Клинт Иствуд-мл'});
  assert.notEqual(other.digest, first.digest, 'another value is another digest');
  const before = dump(file);
  assert.equal(await code(confirm(env, {...base, value: 'Клинт Иствуд-мл'}, first.digest)), 'person_preview_digest_mismatch', 'a digest of another input is refused');
  assert.equal(await code(confirm(env, base, 'zz')), 'person_preview_digest_invalid');
  assert.equal(await code(confirm(env, base, '0'.repeat(64))), 'person_preview_digest_mismatch', 'a forged digest is refused');
  assert.equal(dump(file), before, 'a refused confirmation writes nothing');
  assert.equal((await confirm(env, base, first.digest)).state, 'applied');
}

// ---- 4. a stale revision refuses and is never refreshed ----
if (on(4)) {
  const file = await ownerWorld();
  const env = writeEnv(file);
  const seen = rev(file, TA);
  const preview = await M.previewOwnerCommand(env, {...PREFER, revision: seen});
  // somebody else moves the Person first
  assert.equal((await confirm(env, {...ALIAS, revision: seen}, (await M.previewOwnerCommand(env, {...ALIAS, revision: seen})).digest)).state, 'applied');
  assert.ok(rev(file, TA) > seen);
  const before = dump(file);
  assert.equal(await code(confirm(env, {...PREFER, revision: seen}, preview.digest)), 'person_owner_decision_stale');
  assert.equal(await code(M.previewOwnerCommand(env, {...PREFER, revision: seen})), 'person_owner_decision_stale', 'the preview itself refuses a stale revision');
  assert.equal(await code(M.previewOwnerCommand(env, {...PREFER, revision: seen + 5})), 'person_owner_decision_stale', 'a future revision is stale too');
  assert.equal(dump(file), before, 'nothing is refreshed or written');
}

// ---- 5. prefer and add_alias end to end ----
if (on(5)) {
  const file = await ownerWorld({index: true});
  const env = writeEnv(file);
  const input = withRev(file, PREFER);
  const preview = await M.previewOwnerCommand(env, input);
  assert.equal(preview.effects.name.after.value, 'Клинт Иствуд');
  const done = await confirm(env, input, preview.digest);
  assert.equal(done.state, 'applied');
  const carrier = preview.effects.carrier.recordId;
  assert.equal(rows(file, `SELECT status,authority,value FROM person_dimension WHERE person_id='${carrier}' AND dimension='localization'`)[0].authority, 'owner');
  const detail = (await import('../src/canonical-person-reader.js')).readCanonicalPerson;
  const read = await detail(env, TA);
  assert.deepEqual([read.name.value, read.name.tier], ['Клинт Иствуд', 'owner'], 'the canonical reader now shows the owner name');
  assert.ok(rows(file, `SELECT term FROM person_search_term WHERE person_id='${TA}'`).some(row => /клинт/.test(row.term)), 'the search unit was rewritten by the same batch');
  const stamp = dump(file);
  const replay = await confirm(env, input, preview.digest);
  assert.deepEqual([replay.state, replay.already], ['replayed', true], 'the same command again is a replay, even though the revision moved');
  assert.equal(dump(file), stamp, 'a replay writes nothing');
  assert.equal(await code(confirm(env, input, '1'.repeat(64))), 'person_preview_digest_mismatch', 'a replay under another digest is refused');
  assert.equal(await code(M.previewOwnerCommand(env, withRev(file, PREFER))), 'person_owner_already_effective', 'a fresh preview of an effective name says so');
  // alias
  const aliasInput = withRev(file, ALIAS);
  const aliasPreview = await M.previewOwnerCommand(env, aliasInput);
  assert.equal((await confirm(env, aliasInput, aliasPreview.digest)).state, 'applied');
  const aliasRow = rows(file, "SELECT record_id,kind,value,source FROM person_record_alias WHERE value='Клинт'");
  assert.equal(aliasRow.length, 1);
  assert.equal(aliasRow[0].source, 'owner');
  assert.equal(rows(file, "SELECT value FROM person_dimension WHERE dimension='localization' AND authority='owner'")[0].value, 'Клинт Иствуд', 'adding a variant never changes the preferred name');
  assert.equal((await confirm(env, aliasInput, aliasPreview.digest)).state, 'replayed');
  assert.equal(await code(M.previewOwnerCommand(env, withRev(file, ALIAS))), 'person_owner_already_effective');
}

// ---- 6. reject and reverse: the modeled claim equals the real claim after the write ----
if (on(6)) {
  const file = await ownerWorld();
  const env = writeEnv(file);
  const claim = () => rows(file, `SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm' AND value='${IMDB}'`)[0]?.person_id ?? null;
  const input = withRev(file, REJECT);
  const preview = await M.previewOwnerCommand(env, input);
  assert.deepEqual(preview.effects.row.after, {trusted: 0, conflicting: 1});
  assert.equal(preview.bound.state, 'not_applicable', 'a key row rewrites no search unit');
  const done = await confirm(env, input, preview.digest);
  assert.equal(done.state, 'applied');
  const row = rows(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0];
  assert.deepEqual([row.trusted, row.conflicting], [0, 1]);
  assert.equal(claim(), preview.effects.claim.after.holder, 'the modeled claim holder is the real one');
  assert.equal(rows(file, 'SELECT COUNT(*) n FROM canonical_write_receipt')[0].n, 1, 'one receipt');
  assert.equal(rows(file, "SELECT state FROM canonical_write_receipt")[0].state, 'applied');
  assert.equal((await confirm(env, input, preview.digest)).state, 'replayed');
  // reverse (the owner saw the new revision)
  const back = withRev(file, {...REJECT, action: 'reverse'});
  const backPreview = await M.previewOwnerCommand(env, back);
  assert.deepEqual(backPreview.effects.row.after, {trusted: 1, conflicting: 0});
  assert.equal((await confirm(env, back, backPreview.digest)).state, 'applied');
  const restored = rows(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0];
  assert.deepEqual([restored.trusted, restored.conflicting], [1, 0]);
  assert.equal(claim(), backPreview.effects.claim.after.holder);
  // the claim model itself: native first, then the one holder of trusted rows, else ambiguous or none
  const claimRow = (person_id, trusted = 1, conflicting = 0) => ({person_id, trusted, conflicting});
  assert.deepEqual(M.modelKeyClaim(['A'], [claimRow('B')]), {holder: 'A', state: 'held'}, 'a native holder wins over a trusted bridge row');
  assert.deepEqual(M.modelKeyClaim(['A', 'B'], []), {holder: null, state: 'ambiguous'});
  assert.deepEqual(M.modelKeyClaim([], [claimRow('B'), claimRow('C')]), {holder: null, state: 'ambiguous'});
  assert.deepEqual(M.modelKeyClaim([], [claimRow('B'), claimRow('B')]), {holder: 'B', state: 'held'});
  assert.deepEqual(M.modelKeyClaim([], [claimRow('B', 0, 1), claimRow('C', 0, 0)]), {holder: null, state: 'none'}, 'a rejected or untrusted row holds nothing');
  // refusals
  assert.equal(await code(M.previewOwnerCommand(env, withRev(file, {...REJECT, action: 'reverse'}))), 'person_owner_decision_state', 'no active rejection to reverse');
  assert.equal(await code(M.previewOwnerCommand(env, withRev(file, {...REJECT, recordId: LA, scheme: 'letterboxd_person', value: 'clint-eastwood'}))), 'person_native_key_fixed', 'a native row is fixed');
  assert.equal(await code(M.previewOwnerCommand(env, withRev(file, {...REJECT, value: 'nm0000999'}))), 'person_owner_decision_state', 'no such row');
}

// ---- 7. detach: minted ids, modeled claims, the bound ----
if (on(7)) {
  const file = await ownerWorld({index: true});
  const env = writeEnv(file);
  const input = withRev(file, DETACH);
  const preview = await M.previewOwnerCommand(env, input);
  assert.deepEqual(preview.effects.staying.recordIds, [TA, TD].sort());
  assert.equal(preview.effects.created.length, 1);
  assert.deepEqual(preview.effects.redirects, {written: [], retired: []});
  assert.equal(preview.bound.state, 'checked');
  assert.ok(preview.bound.statements > 0 && preview.bound.statements < M.OWNER_UNIT_BOUND.statements);
  const done = await confirm(env, input, preview.digest);
  assert.equal(done.state, 'applied');
  const minted = preview.effects.created[0].personId;
  assert.equal(rows(file, `SELECT person_id FROM person_record WHERE record_id='${LA}'`)[0].person_id, minted, 'the preview named the exact minted id');
  for (const item of preview.effects.claims) assert.equal(rows(file, `SELECT person_id FROM person_key_claim WHERE scheme='${item.scheme}' AND value='${item.value}'`)[0]?.person_id ?? null, item.after.holder, 'modeled claim ' + item.scheme);
  assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_redirect')[0].n, 0, 'no redirect is written');
  assert.ok(rows(file, `SELECT 1 FROM person_search_sort WHERE person_id='${minted}'`).length === 1, 'the new Person has its search unit');
  assert.equal((await confirm(env, input, preview.digest)).state, 'replayed');
}

// ---- 8. the unit bound ----
if (on(8)) {
  const stmts = n => Array.from({length: n}, (_, i) => ['INSERT INTO t VALUES (?)', [i]]);
  assert.equal(M.checkUnitBound(null, 3).state, 'inert', 'absent staged tables: inert');
  assert.equal(M.checkUnitBound(stmts(890), 1).state, 'checked', 'exactly the bound passes');
  assert.throws(() => M.checkUnitBound(stmts(891), 1), error => error.code === 'person_owner_unit_bound' && error.details.statements === 891, 'one over the statement bound refuses');
  assert.throws(() => M.checkUnitBound([['INSERT INTO t VALUES (?)', ['x'.repeat(900001)]]], 1), error => error.code === 'person_owner_unit_bound', 'one over the byte bound refuses');
  assert.deepEqual({...M.OWNER_UNIT_BOUND}, {statements: 890, bytes: 900000});
  const file = await ownerWorld();
  assert.equal((await M.previewOwnerCommand(writeEnv(file), withRev(file, PREFER))).bound.state, 'inert', 'staged index tables absent: inert in the preview too');
}

// ---- 9. refusals ----
if (on(9)) {
  const file = await ownerWorld();
  const env = writeEnv(file);
  assert.equal(await code(M.previewOwnerCommand(env, {...DETACH, revision: rev(file, S), personId: S, recordIds: [S]})), 'person_owner_decision_state', 'nothing would remain');
  assert.equal(await code(M.previewOwnerCommand(env, withRev(file, {...DETACH, recordIds: [S]}))), 'person_owner_decision_state', 'a record the Person does not hold');
  assert.equal(await code(M.previewOwnerCommand(env, {...PREFER, personId: 'person:nobody/1', revision: 0})), 'person_owner_decision_state', 'no such Person');
  assert.equal(await code(M.previewOwnerCommand(env, {...PREFER, extra: 1, revision: 0})), 'person_owner_input_invalid');
  const legacy = await ownerWorld({canonical: false});
  assert.equal(await code(M.previewOwnerCommand(writeEnv(legacy), withRev(legacy, PREFER))), 'person_authority_legacy', 'the legacy mode has no canonical editor');
  assert.equal(await M.canonicalMode(env), true);
  assert.equal(await M.canonicalMode(writeEnv(legacy)), false);
}

// ---- 10. the overlay disposition (pure) ----
if (on(10)) {
  const canonical = {name: {value: 'Клинт Иствуд', tier: 'owner'}, aliases: ['Клинт']};
  const same = overlayDisposition({localization: {value: 'клинт иствуд'}, aliases: ['Клинт', 'Иствуд'], nameReviews: [1, 2], localizationConflicts: [1], roleLinks: [1], decisions: [1, 2, 3]}, canonical);
  assert.equal(same.localization.disposition, 'canonical_equal');
  assert.deepEqual(same.aliases.map(item => item.disposition), ['canonical_present', 'owner_may_add_alias']);
  assert.deepEqual([same.nameReviews.disposition, same.localizationConflicts.disposition, same.roleLinks.disposition, same.decisions.disposition], ['history_retained', 'history_retained', 'evidence_kept', 'command_authorization_kept']);
  assert.equal(overlayDisposition({localization: {value: 'Другое'}}, canonical).localization.disposition, 'owner_must_redecide');
  assert.equal(overlayDisposition({localization: {value: 'Клинт Иствуд'}}, {name: {value: 'Клинт Иствуд', tier: 'external'}, aliases: []}).localization.disposition, 'owner_must_redecide', 'an equal value that is not an owner name is still re-decided');
  assert.equal(overlayDisposition({}, canonical).localization.disposition, 'none');
  assert.equal(overlayDisposition(null, null).decisions.count, 0);
  for (const [field, list] of Object.entries(OVERLAY_DISPOSITIONS)) assert.ok(list.length > 0, field);
}

// ---- 11. the holder is fenced INSIDE the name batch (a split or merge between the check and the write) ----
if (on(11)) {
  for (const mover of ['split', 'merge', 'bump', 'rename', 'membership']) {
    for (const action of ['prefer', 'add_alias']) {
      const file = await ownerWorld({index: true});
      const plain = writeEnv(file);
      const input = withRev(file, action === 'prefer' ? PREFER : ALIAS);
      const preview = await M.previewOwnerCommand(plain, input);
      let moved = false;
      const env = {DB: d1Standin(file, {onBatch: async () => {
        if (moved) return; moved = true;
        if (mover === 'split') await Members.splitPerson(plain, {splitId: 'race-split', personId: TA, expectedRevision: rev(file, TA), separate: [LA], basis: 'split', at: T});
        else if (mover === 'merge') exec(file, `UPDATE person_record SET person_id='${Y}' WHERE record_id='${LA}'; UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA}';`); // what a merge does to the carrier's membership and the holder revision, without touching the carrier record revision
        else if (mover === 'membership') exec(file, `UPDATE person_record SET person_id='${Y}' WHERE record_id='${LA}';`); // ONLY the carrier's membership moves: the holder revision stays equal, so the EXISTS person_record clause of the in-batch fence is the sole guard
        else if (mover === 'bump') exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA}';`); // only the holder revision moves (a merge into this Person): the carrier record and its revision are untouched
        else { const other = withRev(file, {...ALIAS, value: 'Гонка'}); await M.confirmOwnerCommand(plain, {input: other, digest: (await M.previewOwnerCommand(plain, other)).digest, now: () => T}); }
      }})};
      const before = rows(file, 'SELECT COUNT(*) n FROM person_alias')[0].n + '/' + rows(file, "SELECT COUNT(*) n FROM person_dimension WHERE authority='owner'")[0].n;
      const result = await code(M.confirmOwnerCommand(env, {input, digest: preview.digest, now: () => T}));
      assert.equal(moved, true, 'the interleaved write ran');
      assert.equal(result, 'person_owner_decision_stale', mover + '/' + action + ': a typed stale refusal, not a raw revision conflict');
      const owner = rows(file, "SELECT COUNT(*) n FROM person_dimension WHERE authority='owner'")[0].n;
      assert.equal(owner, mover === 'rename' && action === 'prefer' ? 0 : before.split('/')[1] * 1, mover + '/' + action + ': the name did not land');
      assert.equal(rows(file, `SELECT COUNT(*) n FROM person_alias WHERE value='${input.value}'`)[0].n, 0, 'the variant did not land');
    }
  }
  // the carrier's membership moves AFTER the confirmation's own holder check but BEFORE the state writer plans its shadow (no revision moves: no real writer does this, it is the defense in depth of the `EXISTS person_record` clause of the holder fence).
  // The shadow then plans the NEW holder and asserts that one, so the clause is the only guard that still binds the batch to the holder the owner saw.
  for (const action of ['prefer', 'add_alias']) {
    const file = await ownerWorld({index: true});
    const plain = writeEnv(file);
    const input = withRev(file, action === 'prefer' ? PREFER : ALIAS);
    const preview = await M.previewOwnerCommand(plain, input);
    let moved = false;
    const env = {DB: d1Standin(file, {onQuery: async text => {
      if (!moved && /^SELECT dimension,status/.test(text) && /dimension='localization'/.test(text)) { moved = true; exec(file, `UPDATE person_record SET person_id='${Y}' WHERE record_id='${LA}';`); }
    }})};
    const result = await code(M.confirmOwnerCommand(env, {input, digest: preview.digest, now: () => T}));
    assert.equal(moved, true, 'the membership moved before the plan');
    assert.equal(result, 'person_owner_decision_stale', action + ': a typed stale refusal, the holder fence binds the batch to the holder the owner saw');
    assert.equal(rows(file, "SELECT COUNT(*) n FROM person_dimension WHERE authority='owner'")[0].n, 0, action + ': no owner name landed');
    assert.equal(rows(file, `SELECT COUNT(*) n FROM person_alias WHERE value='${input.value}'`)[0].n, 0, action + ': no variant landed');
  }
  // an AUTHORITY fence (the Film-Person marker was held and its generation moved inside the batch window) is not a stale decision: it surfaces as its own typed code, never as person_owner_decision_stale
  {
    const file = await ownerWorld({index: true});
    const plain = writeEnv(file);
    const input = withRev(file, PREFER);
    const preview = await M.previewOwnerCommand(plain, input);
    let moved = false;
    const env = {DB: d1Standin(file, {onBatch: async () => { if (moved) return; moved = true; exec(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;"); }})};
    const result = await code(M.confirmOwnerCommand(env, {input, digest: preview.digest, now: () => T}));
    assert.equal(moved, true);
    assert.equal(result, 'film_person_fence', 'a moved authority generation is reported as the fence, not as a stale decision');
    assert.equal(rows(file, "SELECT COUNT(*) n FROM person_dimension WHERE authority='owner'")[0].n, 0, 'nothing landed');
  }
  // a concurrent second confirm of the very same command is a recognised replay
  const file = await ownerWorld({index: true});
  const plain = writeEnv(file);
  const input = withRev(file, PREFER);
  const preview = await M.previewOwnerCommand(plain, input);
  let once = false;
  const env = {DB: d1Standin(file, {onBatch: async () => { if (once) return; once = true; await M.confirmOwnerCommand(plain, {input, digest: preview.digest, now: () => T}); }})};
  const second = await M.confirmOwnerCommand(env, {input, digest: preview.digest, now: () => T});
  assert.equal(second.state, 'replayed', 'a concurrent second confirm is a replay');
}
console.log('person-owner-preview: ok' + (only ? ' (sections ' + [...only].join(',') + ')' : ''));
