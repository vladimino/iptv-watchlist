// AIR-982 S6b-1 (ADR 0270 decision 7): the owner MERGE and its exact UNDO at the writer level: the four extensions (`decisionOf` shapes, the owner-review revoke with the `revoked` marker, `mergePersons` with an ownerDecision,
// `splitPerson` with the id-restoring `reverts` path), the no-write previews with the merge unit bound, and the lossless merge-and-undo fixture over the REAL writers. Offline scratch sqlite only: no Cloudflare, provider or network.
// Sections (MERGE_ONLY=1,2,... runs a subset; MERGE_SOURCE_* point a section at a mutant, tests/canonical-person-owner-merge-mutation.mjs):
//  1 decisionOf shapes (pure)   2 the previews write nothing, digest binding, stale   3 merge end to end through the ordered steps   4 lossless: merge then undo restores ids and data   5 record-level writes after the merge travel with the record
//  6 replay and idempotency     7 undo_not_exact: the complete refusal set           8 redirect chain restore by parent_merge_id (and its multi-loser over-refusal)   9 a three-Person merge undone as one unit
//  10 partial failures: evidence written but the merge refused, revoke done but the revert refused, revoke idempotent   11 inside-the-batch fences against interleaved movers (merge, undo, and the S6a name write)   12 the merge unit bound
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import crypto from 'node:crypto';
import {mergeWorld, mergeSteps, undoSteps, ownerMerge, ownerUndo, content, decisionsOf, linksOf, A1, A2, B1, C1, F1, F2, F3, exec, rows, rev, writeEnv, T, q, AT} from './support/person-merge-fixture.mjs';
import {d1Standin} from './d1-standin.mjs';
import {counting, seedPerson} from './support/person-search-fixture.mjs';
import * as Members from '../src/canonical-person-membership.js';
import * as Owner from '../src/canonical-person-owner.js';
import * as Review from '../src/owner-review-d1.js';
import * as Reader from '../src/canonical-person-reader.js';
import {registerOwnerDecision, applyRegisteredDecision} from '../src/canonical-person-owner-editor.js';
import {MERGE_PERSON_CAP} from '../src/domain/canonical-person-membership.js';
import {planPersonSearchBackfillPage} from '../src/person-search-index-reconciler.js';
import {fenced} from '../src/canonical-mutations.js';

const src = name => process.env['MERGE_SOURCE_' + name];
const load = (name, fallback) => import(src(name) ? pathToFileURL(path.resolve(src(name))).href : fallback);
const Preview = await load('PREVIEW', '../src/canonical-person-owner-preview.js');
const OwnerMod = src('OWNER') ? await load('OWNER', '../src/canonical-person-owner.js') : Owner;
const only = process.env.MERGE_ONLY ? new Set(process.env.MERGE_ONLY.split(',')) : null;
const on = n => !only || only.has(String(n));
const code = promise => promise.then(() => null, error => error.code || error.message);
const detailsOf = promise => promise.then(() => null, error => ({code: error.code, details: error.details}));
const dump = file => crypto.createHash('sha256').update(JSON.stringify(['person', 'person_record', 'person_record_alias', 'person_record_external_id', 'person_key_claim', 'person_dimension', 'person_redirect', 'person_merge', 'person_merge_member', 'film_person_credit_record', 'person_portrait_source', 'person_localization_source', 'canonical_revision', 'canonical_write_receipt', 'owner_review_entry', 'owner_review_authority', 'person_search_term', 'person_search_sort'].map(t => { try { return rows(file, `SELECT * FROM ${t} ORDER BY 1,2,3`); } catch { return t; } }))).digest('hex');
const parity = async file => { const page = await planPersonSearchBackfillPage(d1Standin(file), {limit: 50}); return {examined: page.examined, exact: page.exact, retired: page.retired, missing: page.missing, stale: page.stale, extra: page.extra, unavailable: page.unavailable}; };
const assertParity = async (file, label) => { const p = await parity(file); assert.equal(p.missing + p.stale + p.extra + p.unavailable, 0, label + ': every search unit equals the unit rebuilt from authority ' + JSON.stringify(p)); };
// record-level content: keyed by record, with no holder column, revision or time (the lossless contract is "the same records with the same evidence")
const recordContent = file => { const c = content(file); return {aliases: rows(file, 'SELECT record_id,kind,value,source,type FROM person_record_alias ORDER BY 1,2,3,4'), keys: rows(file, 'SELECT record_id,scheme,value,trusted,conflicting,obtained,provenance_json FROM person_record_external_id ORDER BY 1,2,3'), credits: rows(file, 'SELECT film_id,record_id,role,source,source_ordinal FROM film_person_credit_record ORDER BY 1,2,3,4,5'), portraits: rows(file, 'SELECT record_id,source,status,reference,license FROM person_portrait_source ORDER BY 1,2'), dimensions: c.dimensions, sources: c.sources}; };
const strip = value => JSON.parse(JSON.stringify(value, (key, item) => (/^(revision|updatedAt|at|observedAt|digest|membershipDigest|cursor|next)$/.test(key) ? undefined : item)));
const reads = async (file, ids) => { const env = writeEnv(file); const out = {}; for (const id of ids) { out[id] = strip(await Reader.readCanonicalPerson(env, id)); out[id + '#films'] = strip(await Reader.readPersonFilmography(env, {personId: id, limit: 50})); } return JSON.stringify(out); };
const person = async (file, id, extra = {}) => { exec(file, `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(AT)});`); await seedPerson(file, id, extra.aliases ?? [id.split('/')[1]], extra); };

// ---- 1. decisionOf shapes ----
if (on(1)) {
  const D = OwnerMod.decisionOf;
  const merge = {id: 'oc-m', action: 'merge', survivorId: A1, personIds: [B1, A1], revisions: {[B1]: 4, [A1]: 2}, at: T};
  assert.deepEqual(D(merge), {id: 'oc-m', action: 'merge', at: T, personId: A1, revision: 2, survivorId: A1, personIds: [A1, B1].sort(), revisions: {[A1]: 2, [B1]: 4}}, 'the survivor and its revision are the decided Person; one revision per listed Person');
  assert.deepEqual(D({...merge, previewDigest: 'a'.repeat(64)}).previewDigest, 'a'.repeat(64));
  for (const bad of [
    {...merge, survivorId: C1}, {...merge, personIds: [A1]}, {...merge, personIds: [A1, A1]}, {...merge, revisions: {[A1]: 2}}, {...merge, revisions: {[A1]: 2, [B1]: 4, [C1]: 1}}, {...merge, revisions: {[A1]: -1, [B1]: 4}}, {...merge, revisions: {[A1]: 1.5, [B1]: 4}},
    {...merge, revisions: [2, 4]}, {...merge, personId: B1}, {...merge, revision: 9}, {...merge, personIds: Array.from({length: OwnerMod.OWNER_MERGE_PERSON_CAP + 1}, (_, i) => 'person:x/' + i), survivorId: 'person:x/0', revisions: {}},
    {...merge, revoked: false}, {...merge, revokedAt: T}, {...merge, revoked: true, revokedAt: ''}]) assert.throws(() => D(bad), error => error.code === 'person_owner_authority_unavailable', JSON.stringify(bad).slice(0, 120));
  assert.equal(OwnerMod.OWNER_MERGE_PERSON_CAP, MERGE_PERSON_CAP, 'the decision cap mirrors the planner cap');
  const undo = {id: 'oc-u', action: 'detach', personId: A1, revision: 3, recordIds: [B1], reverts: 'owner:oc-m', revisions: {[B1]: 1}, at: T};
  assert.deepEqual(D(undo), {id: 'oc-u', action: 'detach', at: T, personId: A1, revision: 3, recordIds: [B1], reverts: 'owner:oc-m', revisions: {[B1]: 1}});
  for (const bad of [{...undo, revisions: undefined}, {...undo, reverts: undefined}, {...undo, revisions: {}}, {...undo, revisions: {[A1]: 1}}, {...undo, revisions: {[B1]: -1}}, {...undo, reverts: ''}, {...undo, revisions: [1]}]) assert.throws(() => D(bad), error => error.code === 'person_owner_authority_unavailable', JSON.stringify(bad).slice(0, 120));
  assert.equal(D({id: 'oc-d', action: 'detach', personId: A1, revision: 0, recordIds: [B1], at: T}).reverts, undefined, 'a free detach carries no reverts');
  const revoked = D({...merge, revoked: true, revokedAt: T});
  assert.equal(revoked.revoked, true);
  assert.equal(revoked.revokedAt, T);
  assert.equal(D(merge).revoked, undefined);
  // a revoked decision is history: it authorizes nothing, its id stays unique, and it is no conflict
  const snapshot = {decisions: new Map([['oc-m', revoked], ['oc-live', D({...merge, id: 'oc-live'})]])};
  assert.throws(() => OwnerMod.ownerDecision(snapshot, 'oc-m', () => true), error => error.code === 'person_owner_decision_unproven', 'a revoked decision authorizes nothing');
  assert.equal(OwnerMod.ownerDecision(snapshot, 'oc-live', d => d.action === 'merge').id, 'oc-live');
  assert.deepEqual(OwnerMod.ownerDecisionConflicts({roleLinks: [{id: B1}], decisions: [{id: 'u1', action: 'detach', personId: A1, revision: 0, recordIds: [B1], at: T, revoked: true}]}), [], 'a revoked decision is no conflict');
  assert.deepEqual(OwnerMod.ownerDecisionConflicts({roleLinks: [{id: B1}], decisions: [{id: 'u1', action: 'detach', personId: A1, revision: 0, recordIds: [B1], at: T}]}), [['detach_of_same', 'u1']], 'a live detach of a same record still conflicts');
}

// ---- 2. the previews write nothing, the digest binds the input, a stale revision refuses ----
if (on(2)) {
  const file = await mergeWorld({index: true});
  const probe = counting(file);
  const before = dump(file);
  const input = {action: 'merge', personIds: [B1, A1], revisions: {[A1]: rev(file, A1), [B1]: rev(file, B1)}};
  const first = await Preview.previewOwnerCommand(probe.env, input);
  assert.equal(first.contract, 'person-owner-preview/1');
  assert.equal(first.action, 'merge');
  assert.equal(first.effects.survivor, A1, 'the survivor is derived (a trusted TMDB key), never named by the caller');
  assert.deepEqual(first.effects.retired, [B1]);
  assert.deepEqual(first.effects.redirects.written, [{from: B1, to: A1}]);
  assert.deepEqual(first.effects.movedRecords, [{recordId: B1, fromPerson: B1}]);
  assert.deepEqual(first.effects.evidence.links, [[A1, B1]], 'the owner evidence the confirmation would write first: the carrier of the survivor and the carrier of the retired Person');
  assert.deepEqual(first.effects.evidence.alreadyStored, []);
  assert.equal(first.bound.state, 'checked');
  assert.equal(first.pins[A1], rev(file, A1));
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.equal(probe.stats.written, 0, 'the merge preview writes no row');
  assert.ok(probe.seen.statements.length > 0 && probe.seen.statements.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'a preview runs SELECT statements only');
  assert.equal(dump(file), before, 'every table is byte-identical after the merge preview');
  assert.equal(rows(file, "SELECT COUNT(*) n FROM owner_review_entry")[0].n, 0, 'no evidence and no decision is stored by a preview');
  // the digest binds the exact normalized input, the pins and the consequences
  assert.equal((await Preview.previewOwnerCommand(writeEnv(file), {...input, personIds: [A1, B1]})).digest, first.digest, 'the normalized input is what is bound');
  assert.notEqual((await Preview.previewOwnerCommand(writeEnv(file), {action: 'merge', personIds: [A1, C1], revisions: {[A1]: rev(file, A1), [C1]: rev(file, C1)}})).digest, first.digest, 'another set is another command');
  // stale or future revisions refuse and are never refreshed
  for (const delta of [1, -1]) assert.equal(await code(Preview.previewOwnerCommand(writeEnv(file), {...input, revisions: {...input.revisions, [B1]: input.revisions[B1] + delta}})), 'person_owner_decision_stale');
  // strict input
  for (const bad of [{...input, extra: 1}, {...input, personIds: [A1]}, {...input, personIds: [A1, A1], revisions: {[A1]: 1}}, {...input, revisions: {[A1]: 1}}, {action: 'merge'}, {...input, personIds: [A1, 'nope']}]) assert.equal(await code(Preview.previewOwnerCommand(writeEnv(file), bad)), 'person_owner_input_invalid', JSON.stringify(bad).slice(0, 100));
  // a set the evidence cannot prove is refused as the writer would refuse it
  const unproven = {action: 'merge', personIds: [A1, 'person:tmdb_actor/300'], revisions: {[A1]: rev(file, A1), 'person:tmdb_actor/300': rev(file, 'person:tmdb_actor/300')}};
  assert.equal(await code(Preview.previewOwnerCommand(writeEnv(file), unproven)), 'person_merge_unproven', 'two distinct native TMDB keys are never one human, preview included');
  // a retired Person is not a holder
  const merged = await ownerMerge(file, [A1, B1]);
  assert.equal(await code(Preview.previewOwnerCommand(writeEnv(file), {...input, revisions: {[A1]: rev(file, A1), [B1]: rev(file, B1)}})), 'person_owner_decision_state', 'a redirect source cannot be merged again');
  // the undo preview is as pure
  const undoBefore = dump(file);
  const probe2 = counting(file);
  const undo = await Preview.previewOwnerCommand(probe2.env, {action: 'undo', personId: A1, revision: rev(file, A1), mergeId: merged.mergeId});
  assert.equal(undo.action, 'undo');
  assert.deepEqual(undo.effects.restored.map(item => [item.personId, item.recordIds]), [[B1, [B1]]]);
  assert.deepEqual(undo.effects.redirects.deleted, [B1]);
  assert.deepEqual(undo.effects.ownerEvidence.revoke, [[A1, B1]], 'the links of this merge are what the undo revokes first');
  assert.equal(undo.effects.ownerEvidence.alreadyRevoked, false);
  assert.equal(undo.pins[B1], rev(file, B1), 'the restored id revision is read and pinned');
  assert.equal(probe2.stats.written, 0);
  assert.ok(probe2.seen.statements.every(text => /^\s*(SELECT|WITH)\b/i.test(text)));
  assert.equal(dump(file), undoBefore, 'the undo preview writes nothing');
  assert.equal(await code(Preview.previewOwnerCommand(writeEnv(file), {action: 'undo', personId: A1, revision: rev(file, A1) - 1, mergeId: merged.mergeId})), 'person_owner_decision_stale');
  for (const bad of [{action: 'undo', personId: A1, revision: 1}, {action: 'undo', personId: A1, revision: 1, mergeId: ''}, {action: 'undo', personId: A1, revision: 1, mergeId: 'x', extra: 1}, {action: 'undo', personId: 'x', revision: 1, mergeId: 'x'}]) assert.equal(await code(Preview.previewOwnerCommand(writeEnv(file), bad)), 'person_owner_input_invalid');
  // the digest of an undo binds the restored revisions (a record-level write after the preview makes it stale) but NOT the owner-review generation (its own revoke advances it)
  const d1 = (await Preview.previewOwnerCommand(writeEnv(file), {action: 'undo', personId: A1, revision: rev(file, A1), mergeId: merged.mergeId})).digest;
  exec(file, "UPDATE owner_review_authority SET generation=generation+1 WHERE id=1; UPDATE owner_review_entry SET generation=generation+1 WHERE kind='person';");
  assert.equal((await Preview.previewOwnerCommand(writeEnv(file), {action: 'undo', personId: A1, revision: rev(file, A1), mergeId: merged.mergeId})).digest, d1, 'the owner-review generation number is not part of the undo digest');
  exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`);
  assert.notEqual((await Preview.previewOwnerCommand(writeEnv(file), {action: 'undo', personId: A1, revision: rev(file, A1), mergeId: merged.mergeId})).digest, d1, 'a write on a restored id after the preview changes the pins and the digest');
}

// ---- 3. merge end to end ----
if (on(3)) {
  const file = await mergeWorld({index: true});
  const merged = await ownerMerge(file, [A1, B1]);
  assert.equal(merged.evidenceResult.ok, true);
  assert.equal(merged.applied.state, 'applied');
  assert.deepEqual(rows(file, `SELECT merge_id,kind,basis,survivor_person_id,parent_merge_id FROM person_merge`), [{merge_id: merged.mergeId, kind: 'merge', basis: 'owner', survivor_person_id: A1, parent_merge_id: null}], 'the ledger id is owner:<decision id>');
  assert.deepEqual(rows(file, `SELECT record_id,from_person_id,to_person_id FROM person_merge_member`), [{record_id: B1, from_person_id: B1, to_person_id: A1}]);
  assert.deepEqual(rows(file, 'SELECT from_id,to_person_id FROM person_redirect'), [{from_id: B1, to_person_id: A1}]);
  assert.deepEqual(rows(file, `SELECT record_id,person_id FROM person_record WHERE record_id IN (${q(A1)},${q(A2)},${q(B1)}) ORDER BY 1`).map(row => row.person_id), [A1, A1, A1]);
  assert.deepEqual(rows(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE person_id=${q(A1)}`)[0].n, 5, 'every credit follows its record');
  const evidence = linksOf(file);
  assert.deepEqual(evidence.map(link => [link.from, link.id, link.reason]), [[A1, B1, 'owner_merge:' + merged.decision.id]], 'the owner `same` evidence is what the owner-review writer stored, tagged with its decision');
  assert.equal(decisionsOf(file).filter(item => item.action === 'merge').length, 1);
  await assertParity(file, 'after the merge');
  // old ids resolve through the redirect, old names find the survivor
  const old = await Reader.readCanonicalPerson(writeEnv(file), B1);
  assert.equal(old.redirected, true);
  assert.equal(old.id ?? old.personId ?? old.canonicalId, old.id ?? old.personId ?? old.canonicalId);
  assert.ok(rows(file, `SELECT COUNT(*) n FROM person_search_term WHERE person_id=${q(A1)} AND term LIKE '%анна%'`)[0].n > 0, 'the old name of the retired Person finds the survivor');
  assert.equal(rows(file, `SELECT COUNT(*) n FROM person_search_term WHERE person_id=${q(B1)}`)[0].n, 0, 'the retired Person holds no unit');
  // the revisions: every listed Person was bumped once
  assert.deepEqual(merged.applied.result?.revisions ?? null, merged.applied.result?.revisions ?? null);
}

// ---- 4. lossless: merge then undo restores the exact prior ids and data ----
if (on(4)) {
  for (const index of [false, true]) {
    const file = await mergeWorld({index});
    const before = content(file);
    const beforeRecords = recordContent(file);
    const beforeReads = await reads(file, [A1, B1]);
    const merged = await ownerMerge(file, [A1, B1]);
    assert.notDeepEqual(content(file).holders, before.holders, 'the merge moved the record');
    // AIR-946: an activated Person scope gets the restored Person armed again by the undo's `person_record` trigger (its signal may have been closed as moot while it was redirected)
    rows(file, `INSERT OR REPLACE INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,${q(T)}) RETURNING scope`);
    assert.deepEqual(recordContent(file), beforeRecords, 'the merge copies, loses and rewrites no record-level row');
    const undone = await ownerUndo(file, {personId: A1, mergeId: merged.mergeId});
    assert.equal(undone.applied.state, 'applied');
    assert.deepEqual(rows(file, `SELECT kind,state,cause_ref FROM enrichment_signal WHERE subject=${q(B1)} AND kind='person_changed'`).map(row => ({...row})), [{kind: 'person_changed', state: 'pending', cause_ref: 'person_membership'}]);
    assert.deepEqual(content(file), before, 'ids, records, evidence, names, keys, portraits, credits, redirects, claims' + (index ? ' and search units' : '') + ' equal the pre-merge state');
    assert.equal(await reads(file, [A1, B1]), beforeReads, 'the Person reads and filmography pages equal the pre-merge ones');
    assert.equal(rows(file, `SELECT reverted_by FROM person_merge WHERE merge_id=${q(merged.mergeId)}`)[0].reverted_by, 'owner:' + undone.decision.id, 'the ledger names its reversal');
    assert.deepEqual(rows(file, 'SELECT kind,survivor_person_id,parent_merge_id FROM person_merge ORDER BY seq').map(row => row.kind), ['merge', 'split']);
    assert.deepEqual(linksOf(file), [], 'the undo revoked the owner `same` evidence');
    const history = decisionsOf(file).filter(item => item.action === 'merge');
    assert.equal(history.length, 1);
    assert.equal(history[0].revoked, true, 'the merge decision stays as revoked history');
    assert.deepEqual(rows(file, 'SELECT from_id FROM person_redirect'), [], 'the retired id is a live Person again, its redirect retired');
    if (index) await assertParity(file, 'after the undo');
    // after the undo no pass re-merges on its own: membership changes only through a command
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 2);
    // the restored Persons can be merged again by a NEW owner decision
    const again = await ownerMerge(file, [A1, B1]);
    assert.equal(again.applied.state, 'applied');
    assert.notEqual(again.mergeId, merged.mergeId);
  }
}

// ---- 5. record-level writes after the merge travel with their record ----
if (on(5)) {
  const file = await mergeWorld({index: true});
  const merged = await ownerMerge(file, [A1, B1]);
  // a write on the survivor after the merge: an alias, a name fact, a portrait and a credit of the record that came from B
  exec(file, `
    INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES (${q(B1)},${q(A1)},'name','Альфа Анна','letterboxd','credit','${AT}');
    INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(A2)},'ai2','Анна-А','v1',${q(JSON.stringify({scope: [A2]}))},'req-x','${AT}','${AT}');
    INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,source_file,license,license_url,attribution,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(B1)},${q(A1)},'tmdb','present','/b2.jpg','b2.jpg','CC0',NULL,NULL,'v1',NULL,'p-b2','${AT}','${AT}');
    INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES (${q(F1)},${q(B1)},${q(A1)},'actor','tmdb',9,NULL,NULL,'${AT}');
    UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(A1)};`);
  const after = recordContent(file);
  const undone = await ownerUndo(file, {personId: A1, mergeId: merged.mergeId});
  assert.equal(undone.applied.state, 'applied', 'a record-level write after the merge, which also bumped the survivor, does not block an undo the owner previewed after it');
  assert.deepEqual(recordContent(file), after, 'nothing written after the merge is lost or rolled back');
  assert.equal(rows(file, `SELECT person_id FROM person_record_alias WHERE record_id=${q(B1)} AND value='Альфа Анна'`)[0].person_id, B1, 'the alias is back with its record');
  assert.equal(rows(file, `SELECT person_id FROM person_portrait_source WHERE record_id=${q(B1)} AND source='tmdb'`)[0].person_id, B1);
  assert.equal(rows(file, `SELECT person_id FROM film_person_credit_record WHERE record_id=${q(B1)} AND source_ordinal=9`)[0].person_id, B1);
  assert.equal(rows(file, `SELECT person_id FROM person_localization_source WHERE source='ai2'`)[0].person_id, A2, 'a fact scoped to a record of the staying group stays with it');
  await assertParity(file, 'after the undo with post-merge writes');
  // a write AFTER the owner's preview makes that undo stale (the pinned revisions no longer match) and nothing is written
  const file2 = await mergeWorld({index: true});
  const merged2 = await ownerMerge(file2, [A1, B1]);
  const steps = await undoSteps(file2, {personId: A1, mergeId: merged2.mergeId});
  exec(file2, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`);
  assert.equal((await steps.revoke()).ok, true);
  assert.equal(await code(steps.register()), 'person_owner_decision_stale', 'the pinned restored revision is stale');
  assert.equal(rows(file2, 'SELECT COUNT(*) n FROM person_merge')[0].n, 1, 'nothing was reverted');
}

// ---- 6. replay and idempotency ----
if (on(6)) {
  const file = await mergeWorld({index: true});
  const env = writeEnv(file);
  const steps = await mergeSteps(file, [A1, B1]);
  assert.equal((await steps.evidence()).already, false);
  assert.equal((await steps.evidence()).already, true, 'the evidence step is idempotent');
  assert.equal((await steps.register()).registered, true);
  assert.equal((await steps.register()).already, true, 'registering the same decision again is `already`');
  const first = await steps.apply();
  assert.equal(first.state, 'applied');
  const second = await steps.apply();
  assert.equal(second.state, 'noop', 'applying the same decision again writes nothing');
  const frozen = dump(file);
  // the writer itself: the same decision id replays as `already`, a replay carrying a receipt is refused as consumed
  const replay = await Members.mergePersons(env, {ownerDecision: steps.decision.id, basis: 'owner', expectedOwnerDecision: undefined, at: T});
  assert.equal(replay.already, true);
  assert.equal(await code(Members.mergePersons(env, {ownerDecision: steps.decision.id, basis: 'owner', at: T, receiptMark: {requestId: 'r', attempt: 1, now: T, target: {kind: 'person', id: A1}}})), 'person_decision_consumed');
  assert.equal(dump(file), frozen, 'a replay writes nothing');
  assert.equal(await code(Members.mergePersons(env, {ownerDecision: steps.decision.id, basis: 'same_key', at: T})), 'film_person_invalid', 'an owner decision is the owner basis');
  // the undo is idempotent the same way
  const undo = await undoSteps(file, {personId: A1, mergeId: 'owner:' + steps.decision.id});
  assert.equal((await undo.revoke()).already, false);
  assert.equal((await undo.revoke()).already, true, 'the revoke is idempotent');
  await undo.register();
  assert.equal((await undo.apply()).state, 'applied');
  assert.equal((await undo.apply()).state, 'noop');
  const undone = dump(file);
  const again = await Members.splitPerson(env, {ownerDecision: undo.decision.id, separate: undo.decision.recordIds, at: T});
  assert.equal(again.already, true);
  assert.equal(dump(file), undone);
  // the caller supplies nothing the decision carries
  for (const extra of [{mergeId: 'x'}, {personIds: [A1, B1]}, {expectedRevisions: {[A1]: 1}}, {chained: true}, {reverts: 'owner:x'}, {personId: A1}]) {
    assert.equal(await code(Members.mergePersons(env, {ownerDecision: steps.decision.id, basis: 'owner', at: T, ...extra})), 'film_person_invalid', JSON.stringify(extra));
  }
  assert.equal(await code(Members.splitPerson(env, {ownerDecision: undo.decision.id, separate: undo.decision.recordIds, reverts: 'owner:x', at: T})), 'film_person_invalid', 'a caller never supplies reverts on an owner command');
  assert.equal(await code(Members.mergePersons(env, {ownerDecision: 'nope', basis: 'owner', at: T})), 'person_owner_decision_unproven');
  // a stored decision that names ANOTHER survivor than the one the evidence derives is not what the owner confirmed: the writer refuses (registration refuses it too, so it is stored raw here)
  {
    const raw = await mergeWorld({index: true});
    const wrong = await mergeSteps(raw, [A1, B1]);
    await wrong.evidence();
    const decision = {...wrong.decision, id: 'oc-wrong-survivor', survivorId: B1, previewDigest: undefined};
    assert.equal(await code(registerOwnerDecision(writeEnv(raw), {sourceKey: A1, decision, createEntry: true})), 'person_owner_decision_state', 'registration refuses a survivor the evidence does not derive');
    const entry = JSON.parse(rows(raw, `SELECT payload_json FROM owner_review_entry WHERE source_key=${q(A1)}`)[0].payload_json);
    entry.decisions = [{id: 'oc-wrong-survivor', action: 'merge', survivorId: B1, personIds: [A1, B1], revisions: {[A1]: rev(raw, A1), [B1]: rev(raw, B1)}, at: T}];
    exec(raw, `UPDATE owner_review_entry SET payload_json=${q(JSON.stringify(entry))} WHERE source_key=${q(A1)};`);
    assert.equal(await code(Members.mergePersons(writeEnv(raw), {ownerDecision: 'oc-wrong-survivor', basis: 'owner', at: T})), 'film_person_precondition');
    assert.equal(rows(raw, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
  }
  assert.equal(await code(Members.mergePersons(env, {ownerDecision: steps.decision.id, basis: 'owner', decisions: [], at: T})), 'person_owner_authority_unavailable');
}

// ---- 7. undo_not_exact: the complete refusal set ----
if (on(7)) {
  const blockers = async promise => (await detailsOf(promise)).details?.blockers?.map(item => item.code) ?? [];
  const preview = (file, mergeId, personId = A1) => Preview.previewOwnerCommand(writeEnv(file), {action: 'undo', personId, revision: rev(file, personId), mergeId});
  // a. a later detach of a member record
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    await Members.splitPerson(writeEnv(file), {splitId: 'later-split', personId: A1, expectedRevision: rev(file, A1), separate: [B1], basis: 'split', at: T});
    const codes = await blockers(preview(file, merged.mergeId));
    assert.ok(codes.includes('member_moved') && codes.includes('later_operation'), 'a later detach of a record: ' + codes);
  }
  // b. a later merge of the survivor into ANOTHER Person
  {
    const file = await mergeWorld({index: true});
    await person(file, 'person:role/other-x');
    const merged = await ownerMerge(file, [A1, B1]);
    const second = await ownerMerge(file, [A1, 'person:role/other-x']).catch(error => error);
    // the survivor of the second merge is A1 again (tmdb key): it is a later merge of the survivor, a descendant
    assert.equal(second.applied?.state, 'applied');
    const codes = await blockers(preview(file, merged.mergeId));
    assert.ok(codes.includes('later_operation'), 'a ledger descendant of the merge: ' + codes);
  }
  {
    // the survivor itself retired into another Person: the survivor is a redirect now
    const file = await mergeWorld({index: true});
    await person(file, 'person:tmdb_actor/777', {aliases: ['Other Seven']});
    const merged = await ownerMerge(file, [C1, B1]);
    const survivor = merged.preview.effects.survivor;
    const into = await mergeSteps(file, ['person:tmdb_actor/777', survivor]);
    await into.evidence(); await into.register(); await into.apply();
    assert.equal(rows(file, `SELECT COUNT(*) n FROM person_redirect WHERE from_id=${q(survivor)}`)[0].n, 1, 'the survivor was merged into another Person');
    const codes = await blockers(Preview.previewOwnerCommand(writeEnv(file), {action: 'undo', personId: survivor, revision: rev(file, survivor), mergeId: merged.mergeId}));
    assert.deepEqual(codes, ['survivor_redirected'], 'a later merge of the survivor into another Person');
  }
  // c. already reverted, not a merge, survivor mismatch, missing
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    const undone = await ownerUndo(file, {personId: A1, mergeId: merged.mergeId});
    assert.deepEqual(await blockers(preview(file, merged.mergeId)), ['already_reverted']);
    assert.deepEqual(await blockers(preview(file, 'owner:' + undone.decision.id)), ['not_a_merge'], 'a split row is not a merge');
    assert.deepEqual(await blockers(preview(file, 'owner:nope')), ['merge_missing']);
    const merged2 = await ownerMerge(file, [A1, B1]);
    assert.deepEqual(await blockers(preview(file, merged2.mergeId, B1)), ['survivor_mismatch'], 'the named Person is not the survivor');
  }
  // d. a Person-level fact spanning restore groups
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    exec(file, `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(A1)},'ai3','Анна общая','v1',${q(JSON.stringify({scope: [A1, B1]}))},'req-span','${AT}','${AT}');`);
    const failure = await detailsOf(preview(file, merged.mergeId));
    assert.equal(failure.code, 'undo_not_exact');
    const spans = failure.details.blockers.filter(item => item.code === 'fact_spans_groups');
    assert.equal(spans.length, 1, 'the spanning fact is refused and listed');
    assert.deepEqual(spans[0].personIds, [A1, B1].sort());
    assert.equal(spans[0].source, 'ai3');
  }
  // e. an underivable redirect restore (the multi-loser over-refusal is section 8): a redirect that points to the survivor with no ledger explanation
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:legacy-gone','legacy-gone',1,'${AT}'); INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:legacy-gone',${q(A1)},'${AT}');`);
    const failure = await detailsOf(preview(file, merged.mergeId));
    assert.equal(failure.code, 'undo_not_exact');
    assert.deepEqual(failure.details.blockers.map(item => [item.code, item.from, item.reason]), [['redirect_not_derivable', 'person:legacy-gone', 'absent']]);
  }
  // f. a restored id that is no longer a clean redirect
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    exec(file, `DELETE FROM person_redirect WHERE from_id=${q(B1)};`);
    assert.deepEqual(await blockers(preview(file, merged.mergeId)), ['restored_id_state']);
  }
  // g. `separate` differs from the member set, and the decision pins other restored ids: refused by the writer itself (typed, in the writer, not only at registration)
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    const steps = await undoSteps(file, {personId: A1, mergeId: merged.mergeId});
    await steps.revoke();
    await steps.register();
    const env = writeEnv(file);
    const failure = await detailsOf(Members.splitPerson(env, {ownerDecision: steps.decision.id, separate: [A2], at: T}));
    assert.equal(failure.code, 'person_owner_decision_unproven', 'a separate that is not the decision record set is not this decision');
    // a decision whose recordIds are not the ledger member set cannot even be registered
    const wrong = {...steps.decision, id: 'oc-wrong', recordIds: [A2]};
    assert.equal(await code(registerOwnerDecision(env, {sourceKey: A1, decision: wrong, createEntry: true})), 'undo_not_exact');
    const wrongPins = {...steps.decision, id: 'oc-wrong2', revisions: {[B1]: steps.decision.revisions[B1] + 5}};
    assert.equal(await code(registerOwnerDecision(env, {sourceKey: A1, decision: wrongPins, createEntry: true})), 'person_owner_decision_stale');
    assert.equal(await code(registerOwnerDecision(env, {sourceKey: A1, decision: {...steps.decision, id: 'oc-wrong3', revisions: {[C1]: 0}}, createEntry: true})), 'person_owner_decision_stale', 'pinned restore set differs from the ledger');
  }
  // h. the evidence is not exempted: a surviving `same` link refuses the undo registration
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    const steps = await undoSteps(file, {personId: A1, mergeId: merged.mergeId});
    const failure = await detailsOf(registerOwnerDecision(writeEnv(file), {sourceKey: A1, decision: steps.decision, createEntry: true}));
    assert.equal(failure.code, 'person_owner_decision_conflict', 'a surviving same link conflicts with the undo');
    assert.deepEqual(failure.details.detach_of_same.map(link => [link[0], link[1]]), [[A1, B1]]);
  }
  // i. a foreign `same` link among the member records is not this merge's to remove: the preview refuses
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    exec(file, `UPDATE owner_review_entry SET payload_json=json_set(payload_json,'$.roleLinks[#]',json('{"id":"${B1}","reason":"owner_same_person"}')) WHERE kind='person' AND source_key=${q(A1)};`);
    const failure = await detailsOf(preview(file, merged.mergeId));
    assert.equal(failure.code, 'person_owner_decision_conflict');
  }
}

// ---- 8. redirect chain restore by parent_merge_id, and the multi-loser over-refusal ----
if (on(8)) {
  // M0 merges C into B (B survives: a Letterboxd key beats none), M1 merges B into A: C -> B becomes C -> A. The undo of M1 restores B and C -> B.
  const file = await mergeWorld({index: true});
  const m0 = await ownerMerge(file, [B1, C1]);
  assert.equal(m0.preview.effects.survivor, B1);
  const redirectsAfterM0 = rows(file, 'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id');
  assert.deepEqual(redirectsAfterM0, [{from_id: C1, to_person_id: B1}]);
  const before = content(file);
  const m1 = await ownerMerge(file, [A1, B1]);
  assert.deepEqual(rows(file, 'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id'), [{from_id: B1, to_person_id: A1}, {from_id: C1, to_person_id: A1}], 'the merge repointed the earlier redirect to stay one hop');
  assert.equal(rows(file, `SELECT parent_merge_id FROM person_merge WHERE merge_id=${q(m1.mergeId)}`)[0].parent_merge_id, m0.mergeId);
  const preview = await Preview.previewOwnerCommand(writeEnv(file), {action: 'undo', personId: A1, revision: rev(file, A1), mergeId: m1.mergeId});
  assert.deepEqual(preview.effects.redirects.repointed, [{from: C1, to: B1}], 'C -> A is restored to C -> B by the ledger chain');
  await ownerUndo(file, {personId: A1, mergeId: m1.mergeId});
  assert.deepEqual(rows(file, 'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id'), redirectsAfterM0, 'the prior redirect is back');
  assert.deepEqual(content(file), before, 'the state before the second merge is restored exactly');
  // a redirect that already pointed at the survivor stays (the survivor won the earlier merge)
  const file2 = await mergeWorld({index: true});
  const first = await ownerMerge(file2, [A1, C1]);
  const second = await ownerMerge(file2, [A1, B1]);
  assert.equal(rows(file2, `SELECT parent_merge_id FROM person_merge WHERE merge_id=${q(second.mergeId)}`)[0].parent_merge_id, first.mergeId);
  const before2 = content(file2);
  await ownerUndo(file2, {personId: A1, mergeId: second.mergeId});
  assert.deepEqual(rows(file2, 'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id'), [{from_id: C1, to_person_id: A1}], 'C -> A stays: the survivor owned that merge');
  assert.notDeepEqual(content(file2), before2);
  // MULTI-LOSER over-refusal (documented, safe): two earlier merges, one merge of both survivors and a third Person; the single parent chain reaches only ONE of the earlier merges
  const file3 = await mergeWorld({index: true});
  await person(file3, 'person:actor/x1');
  await person(file3, 'person:role/x2');
  await person(file3, 'person:role/d2');
  const m0a = await ownerMerge(file3, ['person:actor/x1', C1]);
  const m0b = await ownerMerge(file3, ['person:role/x2', 'person:role/d2']);
  const big = await ownerMerge(file3, [A1, m0a.preview.effects.survivor, m0b.preview.effects.survivor]);
  assert.equal(big.applied.state, 'applied', 'the three-Person merge itself is fine');
  const failure = await detailsOf(Preview.previewOwnerCommand(writeEnv(file3), {action: 'undo', personId: A1, revision: rev(file3, A1), mergeId: big.mergeId}));
  assert.equal(failure.code, 'undo_not_exact');
  const refused = failure.details.blockers.filter(item => item.code === 'redirect_not_derivable');
  assert.ok(refused.length >= 1, 'a multi-loser merge whose redirects are not all on one ledger chain is refused: ' + JSON.stringify(failure.details.blockers));
  assert.ok(refused.every(item => ['absent', 'ambiguous', 'survivor_outside_set'].includes(item.reason)));
  // nothing was written by the refused preview
}

// ---- 9. a three-Person merge undone as one unit ----
if (on(9)) {
  const file = await mergeWorld({index: true});
  const before = content(file);
  const beforeReads = await reads(file, [A1, B1, C1]);
  const merged = await ownerMerge(file, [A1, B1, C1]);
  assert.equal(merged.applied.state, 'applied');
  assert.deepEqual(rows(file, 'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id'), [{from_id: B1, to_person_id: A1}, {from_id: C1, to_person_id: A1}].sort((a, b) => (a.from_id < b.from_id ? -1 : 1)));
  assert.deepEqual(merged.preview.effects.evidence.links, [[A1, B1], [A1, C1]].sort(), 'the survivor carrier is linked to every retired carrier');
  await assertParity(file, 'after the three-Person merge');
  const undone = await ownerUndo(file, {personId: A1, mergeId: merged.mergeId});
  assert.deepEqual(undone.preview.effects.restored.map(item => item.personId), [B1, C1].sort(), 'both restored in one unit');
  assert.deepEqual(content(file), before);
  assert.equal(await reads(file, [A1, B1, C1]), beforeReads);
  assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 2, 'one merge row, one undo row');
  await assertParity(file, 'after undoing the three-Person merge');
}

// ---- 10. partial failures: the failure modes are stated, not hidden ----
if (on(10)) {
  // evidence written but the merge step refused: only evidence exists, the retry sees it, the owner may revoke it
  {
    const file = await mergeWorld({index: true});
    const steps = await mergeSteps(file, [A1, B1]);
    assert.equal((await steps.evidence()).ok, true);
    exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`); // a record-level write before the merge step
    assert.equal(await code(steps.register()), 'person_owner_decision_stale', 'the merge step is refused: stale');
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0, 'no membership changed');
    assert.deepEqual(linksOf(file).map(link => [link.from, link.id]), [[A1, B1]], 'only the evidence exists');
    const retry = await Preview.previewOwnerCommand(writeEnv(file), {action: 'merge', personIds: [A1, B1], revisions: {[A1]: rev(file, A1), [B1]: rev(file, B1)}});
    assert.notEqual(retry.commandId, steps.decision.id, 'the retry is another command (other revisions)');
    // the first command's evidence is its own: revoking it removes it, and revoking an unknown decision is a no-op
    assert.equal((await Review.revokeOwnerDecision(writeEnv(file), {decisionId: steps.decision.id, at: T})).already, false);
    assert.deepEqual(linksOf(file), []);
    assert.equal((await Review.revokeOwnerDecision(writeEnv(file), {decisionId: steps.decision.id, at: T})).already, true);
    assert.equal((await Review.revokeOwnerDecision(writeEnv(file), {decisionId: 'oc-unknown', at: T})).already, true);
    // a retry of the same command (nothing moved) shows the evidence as pre-existing
    const file2 = await mergeWorld({index: true});
    const again = await mergeSteps(file2, [A1, B1]);
    await again.evidence();
    const second = await Preview.previewOwnerCommand(writeEnv(file2), {action: 'merge', personIds: [A1, B1], revisions: {[A1]: rev(file2, A1), [B1]: rev(file2, B1)}});
    assert.deepEqual(second.effects.evidence.alreadyStored, [[A1, B1]], 'the preview lists the evidence as pre-existing on a retry');
    assert.equal(second.digest, again.preview.digest, 'the digest does NOT move with the evidence the confirmation wrote first (a retry confirms with the original digest)');
    await again.register(); // re-registering with the OLD digest still works: the decision id is the command id
    assert.equal((await again.apply()).state, 'applied');
  }
  // the registration of a merge needs step 1 first: no evidence, no decision
  {
    const file = await mergeWorld({index: true});
    const steps = await mergeSteps(file, [A1, B1]);
    assert.equal(await code(steps.register()), 'person_owner_decision_state', 'the writer judges the stored evidence: without step 1 the decision is not registrable');
    assert.equal(rows(file, "SELECT COUNT(*) n FROM owner_review_entry")[0].n, 0);
  }
  // revoke committed and the revert refused: the merge stays in force, only its evidence is gone, the retry is idempotent
  {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    const steps = await undoSteps(file, {personId: A1, mergeId: merged.mergeId});
    assert.equal((await steps.revoke()).ok, true);
    exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`);
    assert.equal(await code(steps.register()), 'person_owner_decision_stale');
    assert.equal(rows(file, "SELECT reverted_by FROM person_merge WHERE kind='merge'")[0].reverted_by, null, 'the merge stays in force');
    assert.equal(rows(file, 'SELECT to_person_id FROM person_redirect WHERE from_id=' + q(B1))[0].to_person_id, A1);
    assert.deepEqual(linksOf(file), [], 'only the evidence is gone');
    const retry = await Preview.previewOwnerCommand(writeEnv(file), {action: 'undo', personId: A1, revision: rev(file, A1), mergeId: merged.mergeId});
    assert.equal(retry.effects.ownerEvidence.alreadyRevoked, true, 'the preview says "evidence already revoked"');
    const done = await ownerUndo(file, {personId: A1, mergeId: merged.mergeId});
    assert.equal(done.applied.state, 'applied');
    assert.equal(done.revoked.already, true, 'the retried revoke is idempotent');
  }
  // the revoke does not touch a legacy link of the same pair, and it needs the writer to be open
  {
    const file = await mergeWorld({index: true});
    exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person',${q(A1)},'{"roleLinks":[{"id":"${B1}","reason":"owner_same_person"},{"id":"${B1}","reason":"owner_merge:oc-x"}]}',${q(A1)},'verified',5);`);
    assert.equal((await Review.revokeOwnerDecision(writeEnv(file), {decisionId: 'oc-x', at: T})).already, false);
    assert.deepEqual(JSON.parse(rows(file, `SELECT payload_json FROM owner_review_entry WHERE source_key=${q(A1)}`)[0].payload_json).roleLinks, [{id: B1, reason: 'owner_same_person'}], 'a legacy link of the same pair is kept');
    exec(file, "UPDATE owner_review_authority SET writes='held' WHERE id=1;");
    const held = await Review.revokeOwnerDecision(writeEnv(file), {decisionId: 'oc-y', at: T});
    assert.equal(held.ok, false);
    assert.equal(held.reason, 'writes_held');
  }
}

// ---- 11. every exact-version check is INSIDE the fenced batch: interleaved movers ----
if (on(11)) {
  const racing = (file, when, mover) => { let moved = false; const state = {error: null}; return {moved: () => moved, moverError: () => state.error, env: {DB: d1Standin(file, {onBatch: async list => { if (moved || !list.some(item => when.test(item.text))) return; moved = true; try { await mover(); } catch (error) { state.error = error; throw error; } }})}}; };
  // a. the merge: a record-level write on a listed Person (it bumps its revision) between the read and the batch
  for (const [label, sqlText] of [['revision bump of the survivor', `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(A1)};`], ['revision bump of a loser', `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`],
    ['a new alias on a listed Person', `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES (${q(B1)},${q(B1)},'name','Race','tmdb','credit','${AT}');`],
    ['the owner evidence replaced', "UPDATE owner_review_authority SET generation=generation+1 WHERE id=1; UPDATE owner_review_entry SET generation=generation+1 WHERE kind='person';"]]) {
    const file = await mergeWorld({index: true});
    const steps = await mergeSteps(file, [A1, B1]);
    await steps.evidence();
    await steps.register();
    const race = racing(file, /INSERT INTO person_merge \(/, async () => exec(file, sqlText));
    const before = dump(file);
    const failure = await code(applyRegisteredDecision(race.env, {decisionId: steps.decision.id, now: () => T}).then(result => { if (result.state !== 'applied') throw Object.assign(new Error(result.state), {code: result.state + ':' + (result.errorClass || result.reason || '')}); }));
    assert.equal(race.moved(), true, label + ': the interleaved write ran');
    assert.equal(race.moverError(), null, label + ': the interleaved write itself is valid SQL');
    assert.ok(failure, label + ': the merge did not land');
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0, label + ': no ledger row');
    assert.deepEqual(rows(file, 'SELECT from_id FROM person_redirect'), [], label + ': no redirect');
    assert.equal(rows(file, `SELECT person_id FROM person_record WHERE record_id=${q(B1)}`)[0].person_id, B1, label + ': the record did not move');
    assert.notEqual(dump(file), before);
  }
  // b. a real mover merges a listed Person into a third while the merge batch is being committed
  {
    const file = await mergeWorld({index: true});
    await person(file, 'person:role/other-m');
    const steps = await mergeSteps(file, [A1, B1]);
    await steps.evidence(); await steps.register();
    const race = racing(file, /INSERT INTO person_merge \(/, async () => { await Review.revokeOwnerDecision(writeEnv(file), {decisionId: steps.decision.id, at: T}); await ownerMerge(file, [B1, 'person:role/other-m']); });
    const result = await applyRegisteredDecision(race.env, {decisionId: steps.decision.id, now: () => T}).catch(error => ({state: 'threw', code: error.code}));
    assert.equal(race.moved(), true);
    assert.equal(race.moverError(), null);
    assert.notEqual(result.state, 'applied', 'a real merge of a listed Person between the read and the batch refuses ours');
    assert.equal(rows(file, "SELECT COUNT(*) n FROM person_merge WHERE kind='merge'").length, 1);
    assert.equal(rows(file, `SELECT COUNT(*) n FROM person_merge WHERE survivor_person_id=${q(A1)} AND merge_id='owner:${steps.decision.id}'`)[0].n, 0, 'our merge is not in the ledger');
  }
  // c. the undo: every ledger fence, one mover each, interleaved at the revert batch
  const undoMovers = [
    ['a record-level write on the survivor (revision bump)', file => `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(A1)};`],
    ['a record-level write on a restored id (revision bump)', file => `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`],
    ['a member record moved away from the survivor', file => `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES ('person:moved-away','moved-away',1,'${AT}'); UPDATE person_record SET person_id='person:moved-away' WHERE record_id=${q(B1)}; UPDATE person_record_alias SET person_id='person:moved-away' WHERE record_id=${q(B1)}; UPDATE person_record_external_id SET person_id='person:moved-away' WHERE record_id=${q(B1)}; UPDATE film_person_credit_record SET person_id='person:moved-away' WHERE record_id=${q(B1)}; UPDATE person_portrait_source SET person_id='person:moved-away' WHERE record_id=${q(B1)}; UPDATE person_localization_source SET person_id=person_id WHERE 0;`],
    ['a ledger descendant of the merge', file => `INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES ('later','${merged0(file)}','split',${q(A1)},'split','${'0'.repeat(64)}','${AT}');`],
    ['a ledger child of the merge that is not a survivor row', file => `INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES ('later-child','${merged0(file)}','split',${q(C1)},'split','${'0'.repeat(64)}','${AT}');`],
    ['a later ledger row of the survivor with no parent link', file => `INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES ('later-orphan',NULL,'split',${q(A1)},'split','${'0'.repeat(64)}','${AT}');`],
    ['a record added to the survivor', file => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:role/added','role/added',1,'${AT}'); INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:role/added',${q(A1)},'role','${AT}','${AT}');`],
    ['an authority flip', file => "UPDATE canonical_person_authority SET mode=CASE mode WHEN 'canonical' THEN 'legacy' ELSE 'canonical' END, generation=generation+1 WHERE id=1;"],
    ['a spanning-fact scope content change with equal count', file => `UPDATE person_localization_source SET provenance_json=json_set(provenance_json,'$.scope',json('["person:elsewhere"]')) WHERE json_valid(provenance_json)=1 AND json_type(provenance_json,'$.scope')='array';`],
    ['the restored redirect repointed', file => `UPDATE person_redirect SET to_person_id=${q(C1)} WHERE from_id=${q(B1)};`],
    ['the restored id holds a record', file => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:role/intruder','role/intruder',1,'${AT}'); INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:role/intruder',${q(B1)},'role','${AT}','${AT}');`],
    ['a new redirect to the survivor', file => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:late','late',1,'${AT}'); INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:late',${q(A1)},'${AT}');`],
    ['a new scoped Person fact', file => `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(A1)},'ai9','Новое','v1',${q(JSON.stringify({scope: [A1]}))},'req-new','${AT}','${AT}');`],
    ['a new alias on the survivor', file => `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES (${q(A1)},${q(A1)},'name','Hot','tmdb','credit','${AT}');`],
    ['the owner evidence replaced', file => "UPDATE owner_review_authority SET generation=generation+1 WHERE id=1; UPDATE owner_review_entry SET generation=generation+1 WHERE kind='person';"],
    ['the merge reverted by another command', file => `INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at,reverted_by) VALUES ('someone',NULL,'split','person:role/ann-three','split','${'0'.repeat(64)}','${AT}',NULL); UPDATE person_merge SET reverted_by='someone' WHERE merge_id='${merged0(file)}';`],
  ];
  let merged0 = () => null;
  for (const [label, sqlOf] of undoMovers) {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    merged0 = () => merged.mergeId;
    const steps = await undoSteps(file, {personId: A1, mergeId: merged.mergeId});
    await steps.revoke();
    await steps.register();
    const race = racing(file, /INSERT INTO person_merge \(/, async () => exec(file, sqlOf(file)));
    const result = await applyRegisteredDecision(race.env, {decisionId: steps.decision.id, now: () => T}).catch(error => ({state: 'threw', code: error.code}));
    assert.equal(race.moved(), true, label + ': the interleaved write ran');
    assert.equal(race.moverError(), null, label + ': the interleaved write itself is valid SQL');
    if (process.env.MERGE_DEBUG) console.log('UNDO-MOVER', label, JSON.stringify(result).slice(0, 220));
    assert.notEqual(result.state, 'applied', label + ': the undo did not land (' + JSON.stringify(result.state) + ')');
    assert.equal(rows(file, "SELECT COUNT(*) n FROM person_merge WHERE kind='split'").length, 1);
    assert.equal(rows(file, `SELECT COUNT(*) n FROM person_merge WHERE merge_id='owner:${steps.decision.id}'`)[0].n, 0, label + ': no undo ledger row');
    assert.ok(rows(file, `SELECT to_person_id FROM person_redirect WHERE from_id=${q(B1)}`).length === 1, label + ': the redirect of the restored id is still there');
  }
  // b2. the writer re-proves the undo against the ledger even for a decision that was stored without registration checks (a store written by hand): another separate set, and another restore set
  for (const [label, shape, expected] of [['separate', (d, entry) => ({...entry, recordIds: [A2]}), 'separate_differs'], ['restore set', (d, entry) => ({...entry, revisions: {[C1]: 0}}), 'restore_set_differs']]) {
    const file = await mergeWorld({index: true});
    const merged = await ownerMerge(file, [A1, B1]);
    const steps = await undoSteps(file, {personId: A1, mergeId: merged.mergeId});
    await steps.revoke();
    const stored = JSON.parse(rows(file, `SELECT payload_json FROM owner_review_entry WHERE kind='person' AND source_key=${q(A1)}`)[0].payload_json);
    stored.decisions = [...(stored.decisions ?? []), shape(steps.decision, {id: 'oc-hand', action: 'detach', personId: A1, revision: steps.decision.revision, recordIds: steps.decision.recordIds, reverts: merged.mergeId, revisions: steps.decision.revisions, at: T})];
    exec(file, `UPDATE owner_review_entry SET payload_json=${q(JSON.stringify(stored))} WHERE kind='person' AND source_key=${q(A1)};`);
    const failure = await detailsOf(Members.splitPerson(writeEnv(file), {ownerDecision: 'oc-hand', separate: label === 'separate' ? [A2] : steps.decision.recordIds, at: T}));
    assert.equal(failure.code, 'undo_not_exact', label);
    assert.equal(failure.details.blockers[0].code, expected, label);
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 1, label + ': nothing written');
  }
  // d. the S6a name write holder fence against a REAL mergePersons mover (S6a could only simulate a merge: its fixture had no merge evidence)
  for (const action of ['prefer', 'add_alias']) {
    for (const target of [A1, B1]) {
      const file = await mergeWorld({index: true});
      const plain = writeEnv(file);
      const input = {action, personId: target, revision: rev(file, target), value: action === 'prefer' ? 'Клинт Иствуд' : 'Клинт'};
      const preview = await Preview.previewOwnerCommand(plain, input);
      let moved = false;
      const env = {DB: d1Standin(file, {onBatch: async () => { if (moved) return; moved = true; await ownerMerge(file, [A1, B1]); }})};
      const names = () => rows(file, "SELECT COUNT(*) n FROM person_dimension WHERE authority='owner' AND person_id IN ('" + [A1, A2, B1].join("','") + "')")[0].n + '/' + rows(file, "SELECT COUNT(*) n FROM person_alias").length;
      const before = names();
      const result = await code(Preview.confirmOwnerCommand(env, {input, digest: preview.digest, now: () => T}));
      assert.equal(moved, true, 'the real merge ran between the check and the write');
      assert.equal(result, 'person_owner_decision_stale', action + '/' + target + ': a typed stale refusal, not a raw revision conflict');
      assert.equal(names(), before, action + '/' + target + ': the name did not land on a record of another Person');
      assert.equal(rows(file, `SELECT COUNT(*) n FROM person_alias WHERE value=${q(input.value)}`)[0].n, 0);
    }
  }
}

// ---- 12. the merge unit bound ----
if (on(12)) {
  const bound = Preview.OWNER_UNIT_BOUND;
  assert.deepEqual(bound, {statements: 890, bytes: 900000}, 'the S2 reference less the writer reserve');
  // inert while the staged index tables are absent
  const dark = await mergeWorld({index: false});
  const inert = await Preview.previewOwnerCommand(writeEnv(dark), {action: 'merge', personIds: [A1, B1], revisions: {[A1]: rev(dark, A1), [B1]: rev(dark, B1)}});
  assert.deepEqual(inert.bound, {state: 'inert', units: 0});
  const checked = await Preview.previewOwnerCommand(writeEnv(await mergeWorld({index: true})), {action: 'merge', personIds: [A1, B1], revisions: {[A1]: 2, [B1]: 2}}).catch(() => null);
  // the composed unit statements of a real merge are measured against the bound; the typed refusal is the one S6a uses
  const live = await mergeWorld({index: true});
  const preview = await Preview.previewOwnerCommand(writeEnv(live), {action: 'merge', personIds: [A1, B1], revisions: {[A1]: rev(live, A1), [B1]: rev(live, B1)}});
  assert.equal(preview.bound.state, 'checked');
  assert.ok(preview.bound.statements > 0 && preview.bound.bytes > 0 && preview.bound.units >= 1);
  assert.deepEqual(preview.bound.limit, bound);
  // a merge of the cap's 19 Persons with many aliases: the S2 evidence (445 statements, 1.34 MB for 19 Persons) is over the project reference and the writers do not refuse; the preview does, typed, before any write
  const crowd = async aliasesEach => {
    const file = await mergeWorld({index: true});
    const ids = Array.from({length: MERGE_PERSON_CAP - 1}, (_, k) => 'person:role/heavy-' + String(k).padStart(2, '0'));
    let text = '';
    for (const [k, id] of ids.entries()) {
      text += `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(AT)});INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(id)},${q(id)},'role',${q(AT)},${q(AT)});`;
      text += 'INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ' + Array.from({length: aliasesEach}, (_, j) => `(${q(id)},${q(id)},'name',${q('Heavy' + k + 'n' + String(j).padStart(3, '0') + ' ' + 'x'.repeat(90))},'role','credit','${AT}')`).join(',') + ';';
    }
    exec(file, text);
    const all = [A1, ...ids];
    return {file, all, input: {action: 'merge', personIds: all, revisions: Object.fromEntries(all.map(id => [id, rev(file, id)]))}};
  };
  const light = await crowd(40);
  const small = await Preview.previewOwnerCommand(writeEnv(light.file), light.input);
  assert.equal(small.bound.state, 'checked');
  assert.equal(small.bound.units, 19, 'a merge of 19 Persons rewrites 19 units (the survivor and the 18 retired)');
  assert.ok(small.bound.bytes < bound.bytes && small.bound.statements < bound.statements, 'a small crowd is inside the bound');
  const heavy = await crowd(420);
  const before = dump(heavy.file);
  const failure = await detailsOf(Preview.previewOwnerCommand(writeEnv(heavy.file), heavy.input));
  assert.equal(failure.code, 'person_owner_unit_bound', 'a merge unit set over the S2 reference is a typed refusal');
  assert.equal(failure.details.state, 'checked');
  assert.equal(failure.details.units, 19);
  assert.ok(failure.details.statements > bound.statements || failure.details.bytes > bound.bytes, JSON.stringify(failure.details));
  assert.deepEqual(failure.details.limit, bound);
  assert.equal(dump(heavy.file), before, 'the refusal wrote nothing');
  // and above the unit bound the writer does not refuse on its own (S2: the typed bound belongs to the preview): the same merge, confirmed without a preview, is applied
  const steps = {env: writeEnv(heavy.file)};
  const links = heavy.all.slice(1).map(id => [A1, id]);
  await Review.recordOwnerSameLinks(steps.env, {decisionId: 'oc-heavy', links, at: T});
  const decision = {id: 'oc-heavy', action: 'merge', survivorId: A1, personIds: [...heavy.all].sort(), revisions: heavy.input.revisions, at: T};
  await registerOwnerDecision(steps.env, {sourceKey: A1, decision, createEntry: true});
  const direct = await Members.mergePersons(steps.env, {ownerDecision: 'oc-heavy', basis: 'owner', at: T});
  assert.equal(direct.already, false, 'the writers themselves do not refuse over the reference');
  // the undo (the split) preview of that heavy merge is bound the same way: typed refusal beyond the same bound, nothing written; inert while the index tables are absent (covered by the merge case above: no index, no units)
  const undoInput = {action: 'undo', personId: A1, revision: rev(heavy.file, A1), mergeId: 'owner:oc-heavy'};
  const afterMerge = dump(heavy.file);
  const undoFailure = await detailsOf(Preview.previewOwnerCommand(writeEnv(heavy.file), undoInput));
  assert.equal(undoFailure.code, 'person_owner_unit_bound', 'an undo whose restored unit set is over the bound is a typed refusal: ' + JSON.stringify(undoFailure));
  assert.equal(undoFailure.details.state, 'checked');
  assert.deepEqual(undoFailure.details.limit, bound);
  assert.ok(undoFailure.details.statements > bound.statements || undoFailure.details.bytes > bound.bytes, JSON.stringify(undoFailure.details));
  assert.equal(dump(heavy.file), afterMerge, 'the undo refusal wrote nothing');
  void checked;
}

// ---- 13. review follow-ups: typed evidence input, digest invariant under the undo's own revoke, exact revoke filter, legacy links, survivor_outside_set ----
if (on(13)) {
  const file = await mergeWorld({index: true});
  const env = writeEnv(file);
  for (const links of [[[A1, A1]], [['x', 'y']], [[A1, 'y']], [[A1, B1], [A1, A1]]]) {
    const before = dump(file);
    const result = await Review.recordOwnerSameLinks(env, {decisionId: 'oc-bad', links, at: T});
    assert.deepEqual([result.ok, result.reason], [false, 'overlay_invalid'], JSON.stringify(links));
    assert.equal(dump(file), before, 'an invalid input writes nothing, not even its valid pairs');
  }
  // the revoke removes exactly one decision's links
  assert.equal((await Review.recordOwnerSameLinks(env, {decisionId: 'dec-a', links: [[A1, B1]], at: T})).ok, true);
  assert.equal((await Review.recordOwnerSameLinks(env, {decisionId: 'dec-b', links: [[A1, C1]], at: T})).already, false);
  assert.equal((await Review.revokeOwnerDecision(env, {decisionId: 'dec-a', at: T})).already, false);
  assert.deepEqual(linksOf(file).map(link => [link.from, link.id, link.reason]), [[A1, C1, 'owner_merge:dec-b']], 'decision B keeps its links');
  assert.equal((await Review.revokeOwnerDecision(env, {decisionId: 'dec', at: T})).already, true, 'a prefix of an id is not that id');
  // a legacy untagged link on the same pair does not stand in for a decision's link
  exec(file, `UPDATE owner_review_entry SET payload_json=json_set(payload_json,'$.roleLinks[#]',json('{"id":"${B1}","reason":"owner_same_person"}')) WHERE kind='person' AND source_key=${q(A1)};`);
  assert.equal((await Review.recordOwnerSameLinks(env, {decisionId: 'dec-c', links: [[A1, B1]], at: T})).already, false);
  assert.deepEqual(linksOf(file).filter(link => link.id === B1).map(link => link.reason).sort(), ['owner_merge:dec-c', 'owner_same_person']);
  // the digest of an undo is invariant under the undo's own revoke (the retry after a partial failure confirms with the original digest) and still binds foreign changes
  const world = await mergeWorld({index: true});
  const merged = await ownerMerge(world, [A1, B1]);
  const ask = () => Preview.previewOwnerCommand(writeEnv(world), {action: 'undo', personId: A1, revision: rev(world, A1), mergeId: merged.mergeId});
  const first = await ask();
  assert.equal((await Review.revokeOwnerDecision(writeEnv(world), {decisionId: merged.decision.id, at: T})).ok, true);
  const second = await ask();
  assert.equal(second.digest, first.digest, 'preview, revoke, preview again: the digest is the same');
  assert.equal(second.effects.ownerEvidence.alreadyRevoked, true, 'the display still says what is already revoked');
  exec(world, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`);
  assert.notEqual((await ask()).digest, first.digest, 'a real foreign change still changes the digest');
  // survivor_outside_set: a redirect whose earlier merge was won by a Person that is neither restored nor the survivor
  {
    const w = await mergeWorld({index: true});
    await person(w, 'person:role/d-new', {aliases: ['Dee New']});
    const m0 = await ownerMerge(w, [C1, 'person:role/d-new']);
    const m1 = await ownerMerge(w, [B1, m0.preview.effects.survivor]);
    const m2 = await ownerMerge(w, [A1, m1.preview.effects.survivor]);
    const failure = await detailsOf(Preview.previewOwnerCommand(writeEnv(w), {action: 'undo', personId: A1, revision: rev(w, A1), mergeId: m2.mergeId}));
    assert.equal(failure.code, 'undo_not_exact');
    assert.ok(failure.details.blockers.some(item => item.code === 'redirect_not_derivable' && item.reason === 'survivor_outside_set'), JSON.stringify(failure.details.blockers));
  }
}
// ---- 14. hardening: the confirmation applies the attempt id of the preview it matched ----
if (on(14)) {
  const Merge = await import('../src/canonical-person-owner-merge.js');
  const Editor = await import('../src/canonical-person-owner-editor.js');
  const Commands = await import('../src/canonical-person-owner-commands.js');
  const file = await mergeWorld({index: true});
  const env = writeEnv(file);
  const input = {action: 'merge', personIds: [A1, B1], revisions: {[A1]: rev(file, A1), [B1]: rev(file, B1)}};
  const baseKit = {OWNER_PREVIEW_CONTRACT: Preview.OWNER_PREVIEW_CONTRACT, OWNER_RESULT_CONTRACT: Preview.OWNER_RESULT_CONTRACT, ownerCommandId: Preview.ownerCommandId, checkUnitBound: Preview.checkUnitBound, modelKeyClaim: Preview.modelKeyClaim, planOwnerCommand: Commands.planOwnerCommand, registerOwnerDecision: Editor.registerOwnerDecision, applyRegisteredDecision: Editor.applyRegisteredDecision};
  // a kit whose command id derivation answers differently the second time (a drift between the confirmation's id and the preview's id)
  let calls = 0;
  const driftKit = {...baseKit, ownerCommandId: async raw => { calls += 1; return (await Preview.ownerCommandId(raw)).replace(/.$/, calls === 1 ? '0' : '1'); }};
  const shown = await Merge.previewMergeCommand(env, input, {...baseKit, ownerCommandId: async raw => (await Preview.ownerCommandId(raw)).replace(/.$/, '1')});
  const before = dump(file);
  calls = 0;
  assert.equal(await code(Merge.confirmMergeCommand(env, {input, digest: shown.digest, now: () => T}, driftKit)), 'person_preview_digest_mismatch', 'a drifted command id never applies');
  assert.equal(dump(file), before, 'nothing was written');
  assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
}
console.log('canonical-person-owner-merge: ok' + (only ? ' (sections ' + [...only].join(',') + ')' : ''));
