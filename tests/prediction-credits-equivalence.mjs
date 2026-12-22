import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-764 G8: the read-only equivalence of a STORED v1 credits basis (a legacy `role:recordId|...` signature) against the CURRENT canonical effective credits, on the real schema and with the real Person writers.
// Proven here: unchanged, name-only edit, duplicate record of one human in a role, a holder in both roles, merge and split (real mergePersons/splitPerson), true add/remove/reorder, missing or unparseable
// historical witness, an unresolved redirect, mode and membership races, rollback, and that the raw legacy signature is never compared with the canonical holder signature as a string. Offline: scratch sqlite only.
// Persisted v1 rows are never written, the basis_version and the queue are untouched. This fixture writes shadow credits only, so the persistable form is the typed unknown `canonical_only_credits`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';
import {compareStoredCredits, compareStoredCreditsBasis, parseCreditsSignature, readModelInputs} from '../src/prediction-model-input.js';

const AT = '2026-12-19T10:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/ada', TB = 'person:tmdb_actor/191';
const FILM = 'film:tmdb:1';
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const chain = migrated();
exec(chain, `
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${FILM}',1,'tmdb:1','${AT}');
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${TA}','tmdb_actor/190',1,'${AT}'),('${TD}','tmdb_director/190',1,'${AT}'),('${LA}','actor/ada',1,'${AT}'),('${TB}','tmdb_actor/191',1,'${AT}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${FILM}','tmdb','1',1,0,NULL);
`);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-e' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const envOf = file => ({DB: d1Standin(file)});
const rev = (file, kind, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0) r`)[0].r);
const evidence = (scheme, value, source, obtained = 'credit') => ({scheme, value, trusted: true, source, obtained, observedAt: AT});
const bridge = source => evidence('imdb_nm', 'nm0000001', source, 'external_ids');
const credit = (role, ordinal) => ({filmId: FILM, role, source: 'legacy', sourceOrdinal: ordinal, observedAt: AT});
const write = (file, personId, source, scheme, value, credits, extra = []) => Store.writeRecordEvidence(envOf(file), {personId, expectedRevision: rev(file, 'person', personId), at: AT, records: [{recordId: personId, source, externalIds: [evidence(scheme, value, source), ...extra], aliases: [], credits}]});
// the legacy signature, as production wrote it: role:recordId in (role, ordinal) order
const legacyRows = file => sql(file, `SELECT role,record_id,source_ordinal FROM film_person_credit_record WHERE film_id='${FILM}' AND source='legacy' ORDER BY role,source_ordinal`);
const signatureOf = file => legacyRows(file).map(row => row.role + ':' + row.record_id).join('|');
const present = signature => ({state: 'present', signature});

// the world: legacy mode wrote directors [TD] and actors [TA, LA, TB]
const world = async (file, withBridge) => {
await write(file, TA, 'tmdb', 'tmdb_person', '190', [credit('actor', 0)], (withBridge ? [bridge('tmdb')] : []));
await write(file, TD, 'tmdb', 'tmdb_person', '190', [credit('director', 0)]);
await write(file, LA, 'letterboxd', 'letterboxd_person', 'ada', [credit('actor', 1)], (withBridge ? [bridge('letterboxd')] : []));
await write(file, TB, 'tmdb', 'tmdb_person', '191', [credit('actor', 2)]);
exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;");
};
const plain = copyOf(chain);
await world(chain, true);
await world(plain, false);
const SIG = signatureOf(chain);
assert.equal(SIG, `actor:${TA}|actor:${LA}|actor:${TB}|director:${TD}`, 'the format the legacy reader writes: role lexically, then ordinal');
const compare = (file, stored = present(SIG), options) => compareStoredCreditsBasis(envOf(file), FILM, stored, options);
const same = {status: 'same', reason: null};

// ---- the pure rules -------------------------------------------------------------------------------------------------------------------------------------------------------------------------
assert.deepEqual(parseCreditsSignature(SIG).map(t => t.role), ['actor', 'actor', 'actor', 'director']);
for (const bad of [null, '', 'actor', 'actor:', ':x', 'writer:person:a/1', 'director:person:b/2|actor:person:a/1', 'actor:person:a/1||actor:person:a/2']) assert.equal(parseCreditsSignature(bad), null, String(bad));
{
  const holders = new Map([['r1', 'h1'], ['r2', 'h1'], ['r3', 'h2']]);
  const eff = [{role: 'actor', personId: 'h1', ordinal: 0}, {role: 'actor', personId: 'h2', ordinal: 1}];
  assert.deepEqual(compareStoredCredits({stored: present('actor:r1|actor:r2|actor:r3'), effective: eff, holderOfRecord: holders}), same, 'two records of one holder are one credit');
  assert.equal(compareStoredCredits({stored: present('actor:r1|actor:r3'), effective: [...eff].reverse().map((c, i) => ({...c, ordinal: i})), holderOfRecord: holders}).detail.actor.reordered, true);
  assert.equal(compareStoredCredits({stored: present('actor:r1'), effective: null, holderOfRecord: holders}).reason, 'current_unproven', 'an unproven current side is never same or changed');
  assert.equal(compareStoredCredits({stored: {state: 'unknown', signature: null}, effective: eff, holderOfRecord: holders}).reason, 'stored_unknown');
  assert.equal(compareStoredCredits({stored: null, effective: eff, holderOfRecord: holders}).reason, 'no_recorded_basis');
  assert.deepEqual(compareStoredCredits({stored: {state: 'missing', signature: null}, effective: [], holderOfRecord: new Map()}), same);
  assert.equal(compareStoredCredits({stored: {state: 'missing', signature: null}, effective: eff, holderOfRecord: holders}).reason, 'credits_added');
  assert.equal(compareStoredCredits({stored: present('actor:r1|actor:rX'), effective: eff, holderOfRecord: holders}).reason, 'historical_record_unresolved');
  // a name match, an empty cast or a string compare is no proof: only mapped holders decide
  assert.equal(compareStoredCredits({stored: present('actor:r1'), effective: [], holderOfRecord: holders}).status, 'changed');
}

// ---- 1. unchanged, and a name-only edit ----------------------------------------------------------------------------------------------------------------------------------------------------
{
  const file = copyOf(chain);
  assert.deepEqual(await compare(file), same);
  exec(file, `INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES ('${TA}','localization','reviewed','owner','Новое имя','owner','${AT}');`);
  assert.deepEqual(await compare(file), same, 'a display name is not credit identity');
  const before = sql(file, 'SELECT COUNT(*) n FROM film_prediction_basis')[0].n;
  await compare(file);
  assert.equal(sql(file, 'SELECT COUNT(*) n FROM film_prediction_basis')[0].n, before, 'persisted bases are not written');
  fs.rmSync(file, {force: true});
}

// ---- 2. merge of two records of one human in one role, and its split (the real writers) -------------------------------------------------------------------------------------------
{
  const file = copyOf(chain);
  await Members.mergePersons(envOf(file), {mergeId: 'm:bridge', personIds: [TA, TD, LA], expectedRevisions: {[TA]: rev(file, 'person', TA), [TD]: rev(file, 'person', TD), [LA]: rev(file, 'person', LA)}, basis: 'external_bridge', evidence: {note: 'fixture'}, at: AT});
  assert.deepEqual(await compare(file), same, 'a bridge merge collapses two actor records into one credit: identity regrouping, no change');
  const canonical = (await readModelInputs(envOf(file), [FILM])).get(FILM);
  assert.equal(canonical.state, 'unknown');
  assert.equal(canonical.reason, 'canonical_only_credits', 'a credit the legacy table does not carry stays a typed unknown');
  await Members.splitPerson(envOf(file), {splitId: 's:bridge', personId: TA, expectedRevision: rev(file, 'person', TA), separate: [LA], reverts: 'm:bridge', at: AT});
  assert.deepEqual(await compare(file), same, 'the split restores two holders for the same two records');
  fs.rmSync(file, {force: true});
}

// ---- 3. a holder credited in both roles: two credits, one per role -------------------------------------------------------------------------------------------------------------------
{
  const file = copyOf(plain);
  await Members.mergePersons(envOf(file), {mergeId: 'm:same-key', personIds: [TA, TD], expectedRevisions: {[TA]: rev(file, 'person', TA), [TD]: rev(file, 'person', TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  assert.deepEqual(await compare(file), same, 'a holder in both roles keeps one credit per role');
  fs.rmSync(file, {force: true});
}

// ---- 4. true add / remove / reorder against the stored set ---------------------------------------------------------------------------------------------------------------------------------
{
  const file = copyOf(chain);
  exec(file, `DELETE FROM film_person_credit_record WHERE film_id='${FILM}' AND record_id='${TB}'`);
  const removed = await compare(file);
  assert.deepEqual([removed.status, removed.detail.actor.removed], ['changed', [TB]]);
  exec(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','${TB}','${TB}','actor','legacy',2,NULL,NULL,'${AT}'),('${FILM}','${TB}','${TB}','actor','tmdb',9,NULL,NULL,'${AT}')`);
  assert.deepEqual(await compare(file), same, 'the legacy credit back, a second source of the same holder is dedup');
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/192','tmdb_actor/192',1,'${AT}');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/192','person:tmdb_actor/192','tmdb','${AT}','${AT}');INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','person:tmdb_actor/192','person:tmdb_actor/192','actor','tmdb',0,NULL,NULL,'${AT}')`);
  const added = await compare(file);
  assert.deepEqual([added.status, added.detail.actor.added], ['changed', ['person:tmdb_actor/192']], 'a credit of another source for a new holder is a real addition');
  exec(file, `DELETE FROM film_person_credit_record WHERE record_id='person:tmdb_actor/192'; DELETE FROM film_person_credit_record WHERE record_id='${TA}' AND source='legacy'; INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','${TA}','${TA}','actor','legacy',10,NULL,NULL,'${AT}')`);
  const moved = await compare(file);
  assert.deepEqual([moved.status, moved.detail.actor.reordered], ['changed', true], 'a re-ordered cast is a change');
  fs.rmSync(file, {force: true});
}

// ---- 5. missing or ambiguous historical witness, unparseable stored, unresolved current redirect -------------------------------------------------------------------------------------
{
  const file = copyOf(chain);
  const missing = await compare(file, present('actor:person:tmdb_actor/999|' + SIG));
  assert.deepEqual([missing.status, missing.reason, missing.records], ['unknown', 'historical_record_unresolved', ['person:tmdb_actor/999']], 'a stored record with no current membership proves nothing');
  assert.equal((await compare(file, present('x|y'))).reason, 'stored_signature_unparseable');
  assert.equal((await compare(file, {state: 'unknown', signature: null})).reason, 'stored_unknown');
  assert.deepEqual(await compare(file, {state: 'missing', signature: null}), {status: 'changed', reason: 'credits_added', detail: {current: {director: [TD], actor: [TA, LA, TB]}}});
  exec(file, `INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('${TB}','${LA}','${AT}'),('${LA}','${TB}','${AT}')`);
  assert.equal((await compare(file)).reason, 'current_unproven', 'a redirect cycle is neither fresh nor stale');
  fs.rmSync(file, {force: true});
}

// ---- 6. deterministic interleavings: mode, generation, membership and revision moves; rollback -----------------------------------------------------------------------------------------
{
  const racing = (file, pattern, action, nth = 1) => { let seen = 0; return {DB: d1Standin(file, {onQuery: async text => { if (pattern.test(text) && ++seen === nth) action(file); }})}; };
  const flip = file => exec(file, "UPDATE canonical_person_authority SET mode='legacy',generation=generation+1 WHERE id=1");
  const flipAndBack = file => { flip(file); exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1"); };
  const MEMBERS = /FROM person_record WHERE record_id IN/;
  let file = copyOf(chain);
  await assert.rejects(() => compareStoredCreditsBasis(racing(file, MEMBERS, flip), FILM, present(SIG)), error => error.code === 'person_reader_moved', 'a mode flip during the read refuses');
  fs.rmSync(file, {force: true});
  file = copyOf(chain);
  await assert.rejects(() => compareStoredCreditsBasis(racing(file, MEMBERS, flipAndBack), FILM, present(SIG)), error => error.code === 'person_reader_moved', 'a flip and flip-back (generation +2) refuses');
  fs.rmSync(file, {force: true});
  file = copyOf(chain);
  const bump = f => exec(f, `INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${FILM}',9,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1`);
  const raced = await compareStoredCreditsBasis(racing(file, MEMBERS, bump), FILM, present(SIG));
  assert.deepEqual([raced.status, raced.reason], ['unknown', 'revision_moved'], 'a Film revision write during the read is never a verdict');
  fs.rmSync(file, {force: true});
  file = copyOf(chain);
  const regroup = f => exec(f, `UPDATE person_record SET person_id='${TB}' WHERE record_id='${LA}'`);
  const moved = await compareStoredCreditsBasis(racing(file, MEMBERS, regroup, 2), FILM, present(SIG));
  assert.deepEqual([moved.status, moved.reason], ['unknown', 'membership_moved'], 'a membership move between the two reads is never a verdict');
  fs.rmSync(file, {force: true});
  // the REAL writers interleaved between the two membership reads (actual revision bumps and membership change)
  file = copyOf(plain);
  const realMerge = async f => Members.mergePersons(envOf(f), {mergeId: 'm:race', personIds: [TA, TD], expectedRevisions: {[TA]: rev(f, 'person', TA), [TD]: rev(f, 'person', TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  let seen = 0;
  const liveRace = await compareStoredCreditsBasis({DB: d1Standin(file, {onQuery: async text => { if (MEMBERS.test(text) && ++seen === 2) await realMerge(file); }})}, FILM, present(SIG));
  assert.equal(liveRace.status, 'unknown', 'an actual merge between the reads is never a verdict');
  assert.ok(['revision_moved', 'membership_moved'].includes(liveRace.reason), liveRace.reason);
  assert.deepEqual(await compare(file), same, 'after the merge a fresh read proves identity regrouping again');
  fs.rmSync(file, {force: true});
  // an absent Film is no proof of an empty cast
  file = copyOf(chain);
  assert.deepEqual(await compareStoredCreditsBasis(envOf(file), 'film:tmdb:404', {state: 'missing', signature: null}), {status: 'unknown', reason: 'film_unproven', detail: 'absent'});
  fs.rmSync(file, {force: true});
  // Film identity precondition (the addressed proofs of the chunk reader): a redirect source, a conflicting claim and a retired movie are never `same` for a stored missing cast
  for (const [label, setup, reason] of [
    ['redirect source', f => exec(f, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:2',1,'tmdb:2','${AT}'); INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${FILM}','film:tmdb:2','${AT}')`), 'redirect_redirected'],
    ['conflicting claim', f => exec(f, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:3',1,'tmdb:3','${AT}'); INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:3','tmdb','1',0,1,NULL)`), 'conflict'],
    ['retired movie', f => exec(f, `INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','${FILM}','retire','abc','1','1','{}','{"by":"owner","at":"${AT}","source":"x"}','owner_request','{}','${AT}')`), 'retired'],
  ]) {
    file = copyOf(chain);
    exec(file, "DELETE FROM film_person_credit_record WHERE film_id='" + FILM + "'");
    setup(file);
    const verdict = await compareStoredCreditsBasis(envOf(file), FILM, {state: 'missing', signature: null});
    assert.deepEqual([label, verdict.status, verdict.reason, verdict.detail], [label, 'unknown', 'film_unproven', reason]);
    fs.rmSync(file, {force: true});
  }
  // the identity read-set moving between the opening and closing proof is never a verdict
  file = copyOf(chain);
  const claimMoves = await compareStoredCreditsBasis({DB: d1Standin(file, {onQuery: async text => { if (MEMBERS.test(text)) exec(file, `INSERT OR IGNORE INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:3',1,'tmdb:3','${AT}'); INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:3','tmdb','1',0,1,NULL)`); }})}, FILM, present(SIG));
  assert.deepEqual([claimMoves.status, claimMoves.reason], ['unknown', 'identity_moved']);
  fs.rmSync(file, {force: true});
  // rollback: the legacy marker is not this contract's case, and going back to canonical proves the same again
  file = copyOf(chain);
  exec(file, "UPDATE canonical_person_authority SET mode='legacy',generation=generation+1 WHERE id=1");
  assert.deepEqual(await compare(file), {status: 'not_applicable', reason: 'person_mode_legacy'});
  exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1");
  assert.deepEqual(await compare(file), same);
  fs.rmSync(file, {force: true});
}
console.log('prediction-credits-equivalence: ok');
