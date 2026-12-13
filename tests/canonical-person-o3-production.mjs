// AIR-764 (ADR 0236 decision 11 steps 6-7, ADR 0242, ADR 0253): the dormant O3 operator. Offline only: a scratch world reconciled by the real O2 operator, a PASS-only
// retained artifact published by the real V1 runner, then O3 preflight (verify, working copy, causal delta, revalidation, grounding), the one-batch CAS cutover, races,
// STOP semantics and the rollback. Nothing here calls Cloudflare or production; no real data in fixtures.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as O2 from '../scripts/canonical-person-o2-production.mjs';
import * as V1 from '../scripts/canonical-person-v1-parity.mjs';
import * as Retained from '../scripts/canonical-person-v1-retained.mjs';
import * as O3 from '../scripts/canonical-person-o3-production.mjs';
import * as Store from '../src/canonical-person-store.js';
import {stableJson} from '../src/canonical-person-key.js';

const AT = '2026-12-13T10:00:00.000Z';
const now = () => AT;
const sha = O3.operatorSha256();
assert.match(sha, /^[0-9a-f]{64}$/);
assert.notEqual(sha, V1.operatorSha256());
const exec = (file, statements) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + statements, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const reason = async (promise, expected) => { try { await promise; } catch (error) { assert.equal(error.reason, expected, String(error.reason) + ' ' + String(error.stack).slice(0, 500)); return error; } assert.fail('expected ' + expected); };
const LA = s => 'person:actor/' + s, LD = s => 'person:director/' + s, TA = n => 'person:tmdb_actor/' + n, TD = n => 'person:tmdb_director/' + n;
const ALL = [LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190), LA('b-actor'), TA(700), TA(600), TA(601), 'person:role/alone'];
const NAMES = {[LA('clint-eastwood')]: 'Clint Eastwood', [LD('clint-eastwood')]: 'Clint Eastwood', [TA(190)]: 'Clint Eastwood', [TD(190)]: 'Clint Eastwood', [TA(600)]: 'Same Name', [TA(601)]: 'Same Name'};

// ---- the reconciled world (the same legacy shape the V1 retention test uses), O2 seed + run with saved state ----
const file = migrated();
exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,'tmdb:2','${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ALL.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
  INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'person',id,1,'${AT}' FROM person;
  INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
    ('${LA('clint-eastwood')}','wikidata','Q43203',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(190)}','wikidata','Q43203',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
    ('${LA('b-actor')}','imdb','nm0000999',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(700)}','imdb','nm0000999',1,0,'{"source":"tmdb","obtained":"external_ids"}');
  INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ${ALL.map(id => `('${id}','name','${NAMES[id] ?? id.split('/')[1]}','{"source":"legacy"}')`).join(',')};
  INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES
    ('film:tmdb:1','${LA('clint-eastwood')}','actor',0),('film:tmdb:1','${TA(190)}','actor',1),('film:tmdb:1','${LD('clint-eastwood')}','director',0),('film:tmdb:1','${TD(190)}','director',1),
    ('film:tmdb:1','${TA(600)}','actor',2),('film:tmdb:1','${TA(601)}','actor',3),('film:tmdb:2','${TA(700)}','actor',0),('film:tmdb:2','${LA('b-actor')}','actor',1);
`);
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air764-o2-'));
{
  const db = d1Standin(file), o2sha = O2.operatorSha256();
  await O2.execute('seed', {binding: db, params: {operatorSha256: o2sha, at: AT, batchSize: 4}, now});
  await O2.execute('preflight', {binding: db, now, params: {stateDir}});
  const ran = await O2.execute('run', {binding: db, params: {operatorSha256: o2sha, at: AT, stateDir}, now});
  assert.equal(ran.validation.ok, true);
}
const o2 = V1.loadO2State(stateDir);

// ---- one retained PASS artifact from the real V1 runner; each scenario works on its own copy of the live world ----
const TREE = 'a'.repeat(40);
const tmp = tag => fs.mkdtempSync(path.join(os.tmpdir(), 'air764-' + tag + '-'));
const base = tmp('art'), report = path.join(base, 'report.json'), retain = path.join(base, 'artifact');
const v1 = await V1.runCanonicalPersonV1Parity({argv: ['node', 'v1', '--target', 'iptv', '--verify', '--operator-sha256', V1.operatorSha256(), '--tree', TREE, '--state-dir', stateDir, '--work-dir', path.join(tmp('w'), 'replica'), '--witnesses-per-class', '3', '--report-file', report, '--retain-pass-replica', retain], deps: {binding: d1Standin(file), now, gitProbe: () => ({tree: TREE, commit: 'b'.repeat(40), clean: true}), sleep: async () => {}}});
assert.equal(v1.exit, 0, JSON.stringify(v1.result).slice(0, 300));
assert.equal(v1.result.passed, true);
const accepted = v1.result.evidenceSha256;
const artifactDigest = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(retain, 'replica.sqlite'))).digest('hex');
const originalDigest = artifactDigest();
const expected = {approved: {operatorSha256: V1.operatorSha256(), tree: TREE}, consumer: await Retained.currentCompatibility()};
const retained = (over = {}) => ({dir: retain, acceptedEvidenceSha256: accepted, reportFile: report, expected, ...over});
let copies = 0;
const world = () => { const copy = file.replace(/\.sqlite$/, '-o3-' + (copies++) + '.sqlite'); fs.copyFileSync(file, copy); return copy; };
const READY = O3.CONSUMERS.map(item => ({...item, ready: true}));
const plan = (copy, extra = {}) => O3.preflight({live: d1Standin(copy), retained: retained(), o2, workDir: path.join(tmp('wc'), 'wc'), consumers: READY, now, sleep: async () => {}, ...extra});
const authority = copy => sql(copy, 'SELECT mode,generation FROM canonical_person_authority')[0];
const claims = copy => JSON.stringify(sql(copy, 'SELECT scheme,value,person_id,revision FROM person_key_claim ORDER BY scheme,value'));
const writeEvidence = (copy, personId, recordId, value) => Store.writeRecordEvidence({DB: d1Standin(copy)}, {at: AT, personId, expectedRevision: Number(sql(copy, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${personId}'),0) r`)[0].r), records: [{recordId, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value, trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
const holderOf = (copy, recordId) => sql(copy, `SELECT person_id FROM person_record WHERE record_id='${recordId}'`)[0].person_id;

// ---- consumer readiness is pinned against the code: the S7 reader is not wired, so the real registry blocks the cutover ----
{
  const readiness = O3.consumerReadiness();
  assert.equal(readiness.ready, false);
  assert.deepEqual(readiness.blockers.map(item => item.id), ['person_reader']);
  const imports = fs.readdirSync('src').filter(name => name.endsWith('.js') && !name.startsWith('canonical-person-reader')).filter(name => /canonical-person-reader\.js/.test(fs.readFileSync(path.join('src', name), 'utf8')));
  assert.deepEqual(imports, ['person-enrichment-lane.js'], 'only the dormant O4 Person Enrichment lane imports the S7 reader; when a read route does, update O3.CONSUMERS (person_reader) in the same change');
}

// ---- status, and a quiet world: no delta, the retained V1 grounding stands ----
{
  const copy = world();
  const status = await O3.execute('status', {binding: d1Standin(copy)});
  assert.deepEqual([status.writes, status.authority.mode, status.authority.generation, status.operatorSha256], [false, 'legacy', 0, sha]);
  const before = fs.readFileSync(copy);
  const out = await O3.preflight({live: d1Standin(copy), retained: retained(), o2, workDir: path.join(tmp('wc'), 'wc'), now, sleep: async () => {}});
  assert.ok(before.equals(fs.readFileSync(copy)), 'preflight writes nothing to the live database');
  assert.equal(out.writes, false);
  assert.equal(out.production.writes, 0);
  assert.equal(out.plan.delta.touchedPersons, 0);
  assert.equal(out.plan.grounding.calls, 0);
  assert.equal(out.plan.validation.ok, true);
  assert.equal(out.plan.consumers.ready, false);
  assert.equal(out.planSha256, crypto.createHash('sha256').update(stableJson(out.plan)).digest('hex'));
  assert.equal(artifactDigest(), originalDigest, 'the retained original is never modified');
  // the real registry refuses the cutover: nothing written
  await reason(O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT}), 'o3_consumers_not_ready');
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0});
}

// ---- natural writes after V1: the delta is followed, revalidated and grounded, then the one-batch CAS flips the mode and creates no claim ----
{
  const copy = world();
  await writeEvidence(copy, holderOf(copy, TA(600)), TA(600), 'nm0000600');
  const out = await plan(copy);
  assert.ok(out.plan.delta.touchedPersons >= 1, JSON.stringify(out.plan.delta));
  assert.ok(out.plan.delta.affectedHolders >= 1);
  assert.ok(out.plan.grounding.calls > 0, 'the moved holders and their keys were grounded live');
  assert.equal(out.plan.consumers.ready, true);
  const claimsBefore = claims(copy);
  const fingerprint = await O3.readFingerprint(d1Standin(copy));
  assert.deepEqual(fingerprint, out.plan.validated.fingerprint);
  const done = await O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: READY});
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
  assert.equal(done.readback.flipped, true);
  assert.equal(claims(copy), claimsBefore, 'no claim is created, deleted or changed by the flip');
  assert.deepEqual(await O3.readFingerprint(d1Standin(copy)), fingerprint, 'no revision moves at the flip');
  assert.equal(done.rollbackCheckpoint.expectedGeneration, 1);
  // the same plan again: refused by the CAS (the authority moved), nothing written
  await reason(O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: READY}), 'o3_cas_failed');
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
  // a second preflight refuses on a canonical authority
  await reason(plan(copy), 'o3_authority_not_legacy');

  // after O3: enforcement is live (a second owner of a claimed bridge-only key is refused, whole batch), writers keep working on the new generation
  const other = holderOf(copy, TA(601));
  assert.notEqual(other, holderOf(copy, TA(600)));
  await assert.rejects(writeEvidence(copy, other, TA(601), 'nm0000600'), error => /person_key_claim_conflict/.test(error.code || error.message));
  assert.equal(sql(copy, "SELECT COUNT(*) n FROM person_record_external_id WHERE value='nm0000600'")[0].n, 1);
  await writeEvidence(copy, other, TA(601), 'nm0000601');
  const postSwitch = JSON.stringify(sql(copy, "SELECT record_id,person_id,scheme,value FROM person_record_external_id WHERE value='nm0000601'"));
  const postLegacy = JSON.stringify(sql(copy, "SELECT * FROM person_record_external_id WHERE value='nm0000601'"));
  const postClaim = JSON.stringify(sql(copy, "SELECT * FROM person_key_claim WHERE value='nm0000601'"));
  assert.notEqual(postClaim, '[]', 'the post-switch write derived its claim');

  // rollback: a stale generation refuses whole; the right one returns to legacy and keeps every post-switch write in both shapes
  await reason(O3.rollback({binding: d1Standin(copy), expectedGeneration: 0, at: AT}), 'o3_rollback_cas_failed');
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
  const rolled = await O3.rollback({binding: d1Standin(copy), expectedGeneration: 1, at: AT});
  assert.deepEqual(rolled.authority, {mode: 'legacy', generation: 2});
  assert.equal(JSON.stringify(sql(copy, "SELECT record_id,person_id,scheme,value FROM person_record_external_id WHERE value='nm0000601'")), postSwitch);
  assert.equal(JSON.stringify(sql(copy, "SELECT * FROM person_record_external_id WHERE value='nm0000601'")), postLegacy);
  assert.equal(JSON.stringify(sql(copy, "SELECT * FROM person_key_claim WHERE value='nm0000601'")), postClaim, 'rollback drops no claim');
  // in legacy mode the second-owner refusal is off again (the claim map stays derived)
  await writeEvidence(copy, other, TA(601), 'nm0000600');
  assert.equal(artifactDigest(), originalDigest);
}

// ---- races: a writer between the validated watermark and the flip fails the CAS whole; a new preflight follows the bounded delta ----
{
  const copy = world();
  const first = await plan(copy);
  await writeEvidence(copy, holderOf(copy, TA(700)), TA(700), 'nm0000700');
  const racing = await reason(O3.cutover({binding: d1Standin(copy), plan: first.plan, planSha256: first.planSha256, at: AT, consumers: READY}), 'o3_cas_failed');
  assert.match(racing.details.next, /preflight/);
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0}, 'nothing written by a failed CAS');
  const second = await plan(copy);
  assert.ok(second.plan.delta.touchedPersons >= 1);
  assert.notDeepEqual(second.plan.validated.fingerprint, first.plan.validated.fingerprint);
  await O3.cutover({binding: d1Standin(copy), plan: second.plan, planSha256: second.planSha256, at: AT, consumers: READY});
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
}
// a bump-less row change (no revision moves) and a moved marker also fail the CAS
for (const [tag, change] of [['count', copy => exec(copy, `INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:gone/1','${holderOf(copy, TA(700))}','${AT}');`)], ['marker', copy => exec(copy, "UPDATE owner_review_authority SET generation=2 WHERE id=1;")]]) {
  const copy = world();
  const out = await plan(copy);
  change(copy);
  await reason(O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: READY}), 'o3_cas_failed');
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0}, tag);
}
// an in-flight writer that read the legacy authority before the flip and commits after it fails closed (it asserts the mode/generation it read)
{
  const copy = world();
  const out = await plan(copy);
  const personId = holderOf(copy, TA(700));
  const input = {at: AT, personId, expectedRevision: Number(sql(copy, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${personId}'),0) r`)[0].r), records: [{recordId: TA(700), source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: 'nm0000777', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]};
  // the flip lands after every read of the writer and before its batch runs (onBatch fires before the batch executes)
  let flipped = false;
  const live = d1Standin(copy, {onBatch: statements => { if (!flipped) { assert.ok(statements.some(item => /canonical_person_authority/.test(item.text ?? item.sql ?? String(item))), 'the writer batch asserts the authority it read'); flipped = true; return O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: READY}); } }});
  await assert.rejects(Store.writeRecordEvidence({DB: live}, input));
  assert.equal(flipped, true);
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
  assert.equal(sql(copy, "SELECT COUNT(*) n FROM person_record_external_id WHERE value='nm0000777'")[0].n, 0, 'the stale batch wrote nothing');
}

// ---- refusals before any write: artifact, anchor, plan integrity, delta bounds ----
{
  const copy = world();
  await reason(O3.preflight({live: d1Standin(copy), retained: retained({acceptedEvidenceSha256: 'f'.repeat(64)}), o2, workDir: path.join(tmp('wc'), 'wc'), now}), 'retained_evidence_mismatch');
  await reason(O3.preflight({live: d1Standin(copy), retained: retained({expected: {...expected, approved: {...expected.approved, tree: 'c'.repeat(40)}}}), o2, workDir: path.join(tmp('wc'), 'wc'), now}), 'retained_pins_incompatible');
  await writeEvidence(copy, holderOf(copy, TA(700)), TA(700), 'nm0000701');
  await reason(plan(copy, {witnessCap: 1}), 'o3_delta_too_large');
  const out = await plan(copy);
  const tampered = structuredClone(out.plan); tampered.validated.fingerprint.person.s += 1;
  await reason(O3.cutover({binding: d1Standin(copy), plan: tampered, planSha256: out.planSha256, at: AT, consumers: READY}), 'o3_plan_digest_mismatch');
  const foreign = structuredClone(out.plan); foreign.operatorSha256 = '0'.repeat(64);
  const foreignSha = crypto.createHash('sha256').update(stableJson(foreign)).digest('hex');
  await reason(O3.cutover({binding: d1Standin(copy), plan: foreign, planSha256: foreignSha, at: AT, consumers: READY}), 'o3_plan_operator_mismatch');
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0});
  // the write commands need the exact operator bytes
  await reason(O3.execute('cutover', {binding: d1Standin(copy), params: {operatorSha256: '0'.repeat(64)}}), 'operator_sha256_mismatch');
  assert.equal(artifactDigest(), originalDigest);
}
// a validation failure on the working copy (a claim the derived map does not explain, written past the writers) stops before any plan
{
  const copy = world();
  const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_key_claim'");
  exec(copy, triggers.map(row => `DROP TRIGGER ${row.name};`).join('\n') + `\nINSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('wikidata','Q999','${holderOf(copy, TA(700))}',1);\nUPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${holderOf(copy, TA(700))}';\n` + triggers.map(row => row.sql + ';').join('\n'));
  await reason(plan(copy), 'o3_validation_failed');
}

// ---- arguments ----
{
  const P = (...args) => O3.parseArgs(['node', 'o3', ...args]);
  assert.deepEqual(P().report, {configured: false, writes: false, writeState: 'none'});
  assert.throws(() => P('--target', 'other'), error => error.reason === 'target_invalid');
  assert.throws(() => P('--cutover', '--target', 'iptv', '--confirm', 'rollback', '--operator-sha256', sha, '--at', AT, '--plan-file', '/x', '--plan-sha256', 'a'.repeat(64)), error => error.reason === 'confirm');
  assert.throws(() => P('--status', '--target', 'iptv', '--at', AT), error => error.reason === 'usage', 'read commands take no write options');
  assert.throws(() => P('--preflight', '--target', 'iptv'), error => error.reason === 'usage');
  assert.deepEqual(P('--rollback', '--target', 'iptv', '--confirm', 'rollback', '--operator-sha256', sha, '--at', AT, '--expected-generation', '1').params, {operatorSha256: sha, at: AT, expectedGeneration: 1});
  const cli = await O3.runCanonicalPersonO3Production({argv: ['node', 'o3', '--status', '--target', 'iptv'], deps: {binding: d1Standin(world())}});
  assert.equal(cli.exit, 0);
  assert.equal(cli.result.consumers.ready, false);
}

console.log('canonical-person-o3-production: ok');
