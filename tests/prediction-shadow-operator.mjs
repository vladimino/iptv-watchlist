// AIR-925: the dormant P8 operator on the real schema. Offline only: injected sqlite handles, no production read or write.
// Proves one cycle: loader dry-run -> balanced baseline -> snapshot token, operation and typed receipt -> guarded import -> durable ack,
// then a bounded journal catch-up (replay, refusal that loses nothing, a deferred recovery family, a holdpoint and a resume).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import * as L from '../src/prediction-legacy-holder-loader.js';
import * as MC from '../src/prediction-migration-control.js';
import * as OP from '../src/prediction-shadow-operator.js';
import * as R from '../src/film-prediction-repository.js';
import * as SB from '../src/prediction-shadow-backfill.js';
import * as CUT from '../scripts/prediction-cutover-production.mjs';
import {requireAuxD1} from '../src/prediction-aux-d1.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {fingerprintKey} from '../src/prediction-d1.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {assess as assessRaw, fingerprintFixture} from './prediction-p0/assessor.mjs';

const ASSESSOR = 'assessor-v1';
const PROFILE = 'a'.repeat(64);
const assess = Object.assign((...a) => assessRaw(...a), {contract: ASSESSOR});
const T = '2026-12-15T10:00:00.000Z';
const H = value => sha256Hex(canonicalJson(value));
const q = text => "'" + String(text).replace(/'/g, "''") + "'";
const lit = v => v == null ? 'NULL' : typeof v === 'number' ? String(v) : q(v);
const utf8 = text => new TextEncoder().encode(text).length;
const MAPPING = 'mapping-digest-air-925';

function legacyWorld(){
 const file = migrated(), objects = new Map();
 const db = d1Standin(file);
 const readObject = async (key, {maxBytes} = {}) => {
  if(!objects.has(key)) return null;
  const text = objects.get(key), bytes = utf8(text);
  return {bytes, text: bytes > maxBytes ? null : text};
 };
 const put = (key, value) => { objects.set(key, typeof value === 'string' ? value : JSON.stringify(value)); };
 const insert = (table, row) => sql(file, 'INSERT INTO ' + table + ' (' + Object.keys(row).join(',') + ') VALUES (' + Object.values(row).map(lit).join(',') + ')');
 const fingerprintOf = (id, label, supported = 10) => {
  const {fingerprintHash: _h, ...content} = fingerprintFixture({label, supported, notApplicable: 2, evidence: true});
  const body = {...content, filmId: id};
  body.fingerprintHash = H({...content, filmId: id});
  return {body, hash: body.fingerprintHash, key: fingerprintKey(id, body.fingerprintHash), digest: H(body), schemaVersion: 1, prompt: 1};
 };
 const featuresJson = (fp, generatedAt) => JSON.stringify({fingerprintHash: fp.hash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, invalidatedAt: null, generatedAt, produced: 'generated', previous: null, plotMechanics: [], moodLabels: [], execution: {}, fields: ['plotMechanics']});
 const writeFingerprintRow = (id, fp) => {
  put(fp.key, fp.body);
  insert('prediction_fingerprint', {film_id: id, fingerprint_hash: fp.hash, schema_version: 1, prompt_version: 1, generated_at: '2026-11-01T10:00:00.000Z', invalidated_at: null, r2_key: fp.key, content_sha256: fp.digest, features_json: featuresJson(fp, '2026-11-01T10:00:00.000Z')});
 };
 const predictionOf = (id, fp, {set = {}} = {}) => {
  const payload = {filmId: id, predictedRating: 3.5, probability4Plus: 0.4, confidence: 'medium', generatedAt: '2026-11-02T10:00:00.000Z', tasteProfileVersion: 3, tasteProfileHash: PROFILE, fingerprintHash: fp.hash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 2, runId: 'run-1', trigger: 'scheduled'};
  Object.assign(payload, set);
  const digest = H(payload), key = 'enrichment/films/' + encodeURIComponent(id) + '/predictions/' + digest + '.json';
  return {payload, digest, key, at: '2026-11-02T10:00:00.000Z', profile: PROFILE};
 };
 const writePointer = (id, p, fp) => {
  put(p.key, p.payload);
  insert('prediction_pointer', {film_id: id, taste_profile_version: 3, taste_profile_hash: p.profile, fingerprint_hash: fp.hash, fingerprint_schema_version: 1, prediction_prompt_version: 2, predicted_rating: p.payload.predictedRating, r2_key: p.key, content_sha256: p.digest, updated_at: p.at, display_json: JSON.stringify(p.payload)});
 };
 return {file, db, readObject, fingerprintOf, writeFingerprintRow, predictionOf, writePointer, objectsPut: put};
}

const IDENTITY = {tmdb_1: 'film:1', tmdb_2: 'film:2'};
const resolve = key => IDENTITY[key] ? {filmId: IDENTITY[key]} : {fence: 'identity_unproven'};
const spellingsOf = filmId => Object.entries(IDENTITY).filter(([, f]) => f === filmId).map(([k]) => k);
const domain = vm.runInNewContext(['profile-impact', 'prediction-compatibility', 'fingerprint-compatibility'].map(f => fs.readFileSync('src/domain/' + f + '.js', 'utf8')).join('\n') + '\n;({predictionTransitionCompatibility})', {});
const BASE = JSON.parse(fs.readFileSync('src/enrichment.js', 'utf8').split('\n').find(line => line.startsWith('const FINGERPRINT_SCHEMA_BASE=')).replace('const FINGERPRINT_SCHEMA_BASE=', '').replace(/;\s*$/, ''));
const compatibility = L.ruleCompatibility({evaluate: domain.predictionTransitionCompatibility, registry: [], target: {fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 2}, profile: {version: 3, profileHash: PROFILE, lineage: [{version: 3, profileHash: PROFILE, changeImpact: null}]}, mode: {fingerprint: 'strict', prompt: 'strict', profile: 'strict'}, options: {vocabulary: BASE, digest: () => null}, optionsContract: 'fingerprint-options-v1', evaluatorVersion: 'adr0035-v1', metadataRevision: 'genres-r1', assessorContract: ASSESSOR});

function relationalWorld(prepare){
 const file = migrated();
 sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','" + T + "'),('film:2',1,'Film 2','" + T + "')");
 sql(file, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 sql(file, "UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
 sql(file, "UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
 if(prepare) prepare(file); // fixture rows that existed BEFORE the journal was activated
 sql(file, "UPDATE prediction_migration_control SET journal_active=1, main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1), aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1), recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1");
 // G5-A decision history and the snapshot-artifact witness: numbered 0085 and 0084 install them; a predecessor fixture still applies the staged carriers.
 if(!sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_reconciliation_decision'")[0].n) sql(file, fs.readFileSync('migrations/staged/film-prediction-reconciliation-decision.sql', 'utf8'));
 if(!sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_shadow_artifact'")[0].n) sql(file, fs.readFileSync('migrations/staged/prediction-shadow-artifact-witness.sql', 'utf8'));
 const db = d1Standin(file);
 const repo = R.createFilmPredictionRepository(db, {now: () => T, decisionHistory: true});
 return {file, db, repo};
}

const STEP = {main: 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1', recovery: 'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1'};
const COUNTER = {main: 'prediction_domain_authority WHERE id=1 AND generation=?', recovery: 'prediction_recovery_revision WHERE id=1 AND revision=?'};
let clock = 0;
async function commit(db, {commitId, events, stream = 'main'}){
 const control = await MC.readControl(db);
 const statements = [MC.writerGuardStatement(), MC.commitHeadStatement({commitId, stream, generation: control.counters[stream] + 1, writer: 'ref', committedAt: '2026-12-15T11:' + String(clock++ % 60).padStart(2, '0') + ':00.000Z', events}),
  ['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM ' + COUNTER[stream] + ') WHERE id=1', [control.counters[stream]]],
  [STEP[stream], []], ...MC.eventStatements({commitId, events})];
 return db.batch(statements.map(([s, p]) => db.prepare(s).bind(...p)));
}
const fpEvent = (filmId, key, hash, generatedAt, invalidatedAt) => ({family: 'fingerprint', kind: 'changed', evidence: {filmId, generatedAt, producedBy: 'legacy-writer', binding: {filmId, key, fingerprintHash: hash}, row: {film_id: key, fingerprint_hash: hash, generated_at: generatedAt, invalidated_at: invalidatedAt}}});
const recoveryEvent = filmId => ({family: 'recovery_intent', kind: 'changed', evidence: {cohortId: 'c1', filmId, state: 'active', tokens: ['t'], row: {cohort_id: 'c1', film_id: null, canonical_film_id: filmId, tmdb: null, lid: null, mode: 'x', prediction_token: 't', fingerprint_token: null, state: 'active', created_at: '2026-12-15T00:00:00.000Z', expires_at: '2026-12-16T00:00:00.000Z', closed_at: null}}});
const deletionEvent = filmId => ({family: 'deletion', kind: 'changed', evidence: {family: 'fingerprint', key: filmId, reason: 'removed'}});
const stageEvent = () => ({family: 'stage', kind: 'changed', evidence: {filmId: 'film:1', itemDigest: 'd', heldByRunId: 'run', drained: false}});

const legacy = legacyWorld();
for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){
 const fp = legacy.fingerprintOf(id, label);
 legacy.writeFingerprintRow(id, fp);
 legacy.writePointer(id, legacy.predictionOf(id, fp), fp);
}
const rel = relationalWorld();
const limits = {pageLimit: 50, maxPages: 20};
const readMappingDigest = async () => MAPPING;
const ctx = {legacyDb: legacy.db, relationalDb: rel.db, repo: rel.repo, readObject: legacy.readObject, resolve, spellingsOf, compatibility, assess, mappingDigest: MAPPING, readMappingDigest, journalLimits: limits, now: () => T};
const ackCount = () => sql(rel.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n;
const pointers = () => sql(rel.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n;

const reviewed = await OP.runOfflineCycle(ctx);
assert.equal(reviewed.phase, 'review', JSON.stringify({problem: reviewed.problem, dry: reviewed.dry, baseline: reviewed.baseline && reviewed.baseline.problem}));
assert.equal(reviewed.review.ok, true, JSON.stringify(reviewed.review));
assert.equal(reviewed.receipt, null, 'a review does not mint a baseline receipt');
assert.equal(reviewed.review.counts.films, 2);
assert.equal(pointers(), 0);
assert.equal(ackCount(), 0);
const again = await OP.runOfflineCycle(ctx);
assert.equal(again.review.operation.digest, reviewed.review.operation.digest);
const moved = await OP.runOfflineCycle({...ctx, readMappingDigest: async () => 'other-digest'});
assert.equal(moved.problem, 'mapping_moved');
assert.equal(pointers(), 0);
{
 let n = 0;
 // after a successful pin remint, control-start does not remint: the next call is the close remint
 const readFailed = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true, readMappingDigest: async () => { if(++n === 1) return MAPPING; throw new Error('mapping remint failed'); }});
 assert.equal(readFailed.problem, 'control_unproven', JSON.stringify({problem: readFailed.problem, control: readFailed.control}));
 assert.deepEqual(readFailed.control.codes, ['mapping_read_failed']);
 assert.equal(n, 2, 'pin remint then close remint; no control-start remint');
 assert.equal(readFailed.wrote, false);
 assert.equal(readFailed.receipt, null);
 assert.equal(pointers(), 0);
 assert.equal(ackCount(), 0);
}

const page = await OP.runOfflineCycle({...ctx, maxPages: 1, loaderLimits: {pageKeys: 1}});
assert.equal(page.dry.status, 'holdpoint', JSON.stringify(page.dry));
assert.equal(page.receipt, null);
assert.ok(page.checkpoint);
const resumed = await OP.runOfflineCycle({...ctx, loaderLimits: {pageKeys: 1}, resume: page.checkpoint});
assert.equal(resumed.review.ok, true, JSON.stringify({problem: resumed.problem, dry: resumed.dry, baseline: resumed.baseline}));
assert.equal(resumed.review.operation.digest, reviewed.review.operation.digest);

const stale = SB.operationBinding({token: reviewed.review.token, manifestDigest: reviewed.review.operation.manifestDigest, counts: reviewed.review.counts, limits: {pageLimit: 2, maxPages: 1}});
const refused = await OP.runOfflineCycle({...ctx, operation: stale, commit: true, consume: true});
assert.equal(refused.problem, 'snapshot_moved');
assert.equal(pointers(), 0);
assert.equal(ackCount(), 0);

{
 const leg = legacyWorld();
 for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){
  const fp = leg.fingerprintOf(id, label);
  leg.writeFingerprintRow(id, fp);
  leg.writePointer(id, leg.predictionOf(id, fp), fp);
 }
 const w = relationalWorld();
 const local = {...ctx, legacyDb: leg.db, readObject: leg.readObject, relationalDb: w.db, repo: w.repo};
 const rev = await OP.runOfflineCycle(local);
 assert.equal(rev.review && rev.review.ok, true, JSON.stringify({problem: rev.problem, dry: rev.dry, review: rev.review && {ok: rev.review.ok, problem: rev.review.problem}}));
 const opening = rev.review.token.source.inventoryDigest;
 assert.notEqual(rev.review.extra.inventoryDigest, opening, 'loader chain extra.inventoryDigest differs from the opening token source');
 assert.equal(rev.review.extra.closeInventoryDigest, opening, 'quiet close identity pin equals the opening pin');
 assert.equal(rev.review.operation.closeInventoryDigest, opening);
 assert.equal(OP.closeInventoryDigestOf(rev.review.operation, rev.review.extra), opening);
 assert.equal(rev.review.extra.closeComparison, compatibility.pin);
 assert.equal(rev.review.operation.closeComparison, compatibility.pin);
 assert.equal(OP.closeComparisonOf(rev.review.operation, rev.review.extra), compatibility.pin);
 const mappingStill = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true, readMappingDigest: async () => 'other-digest'});
 assert.equal(mappingStill.problem, 'mapping_moved', 'mapping_moved is unchanged');
 assert.equal(sql(w.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
 const {closeInventoryDigest: _drop, ...bare} = rev.review.operation;
 const missing = await OP.runOfflineCycle({...local, operation: bare, commit: true, consume: true});
 assert.equal(missing.problem, 'snapshot_moved', 'a missing close pin fail-closes');
 assert.equal(sql(w.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
 sql(leg.file, 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
 const closeLive = L.sourcePinOf(await L.readInventoryIdentity(leg.db), MAPPING, compatibility.pin);
 assert.notEqual(closeLive.inventoryDigest, opening);
 const pinnedClose = {...rev.review.operation, closeInventoryDigest: closeLive.inventoryDigest};
 const ok = await OP.runOfflineCycle({...local, operation: pinnedClose, commit: true, consume: true});
 assert.notEqual(ok.problem, 'snapshot_moved', JSON.stringify({problem: ok.problem, phase: ok.phase, detail: ok.detail}));
 console.log('PROOF --commit after review whose extra.inventoryDigest≠opening token source does not snapshot_moved when live equals close: ' + JSON.stringify({opening: opening.slice(0, 8), extraInventoryDigest: rev.review.extra.inventoryDigest.slice(0, 8), close: closeLive.inventoryDigest.slice(0, 8), problem: ok.problem || null, phase: ok.phase, wrote: ok.wrote}));
 sql(leg.file, 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
 const movedLive = await OP.runOfflineCycle({...local, operation: pinnedClose, commit: true, consume: true});
 assert.equal(movedLive.problem, 'snapshot_moved');
 assert.equal(movedLive.wrote, false);
 console.log('PROOF snapshot_moved still fires when live ≠ close: ' + JSON.stringify({close: closeLive.inventoryDigest.slice(0, 8), problem: movedLive.problem, wrote: movedLive.wrote}));
 const identityBeforeCompose = await L.readInventoryIdentity(leg.db);
 const digestBeforeCompose = L.sourcePinOf(identityBeforeCompose, MAPPING, compatibility.pin).inventoryDigest;
 sql(leg.file, 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
 const remintedCompat = Object.assign(async (...a) => compatibility(...a), compatibility, {pin: 'f'.repeat(64)});
 const skippedCompose = await OP.runOfflineCycle({
  ...local,
  compatibility: remintedCompat,
  inventoryIdentity: identityBeforeCompose,
  operation: {...rev.review.operation, closeInventoryDigest: digestBeforeCompose},
  commit: true,
  consume: true,
 });
 assert.notEqual(skippedCompose.problem, 'snapshot_moved', JSON.stringify({problem: skippedCompose.problem, phase: skippedCompose.phase, detail: skippedCompose.detail}));
 assert.notEqual(skippedCompose.problem, 'fence_required', JSON.stringify({problem: skippedCompose.problem, phase: skippedCompose.phase, detail: skippedCompose.detail, filmId: skippedCompose.filmId}));
 assert.notEqual(skippedCompose.detail, 'source_observation_mismatch');
 console.log('PROOF --commit does not remint identity or comparison after compose: ' + JSON.stringify({problem: skippedCompose.problem || null, phase: skippedCompose.phase, wrote: skippedCompose.wrote}));
 console.log('PROOF --commit import does not refuse source_observation_mismatch after compose remint when mapping is quiet: ' + JSON.stringify({problem: skippedCompose.problem || null, detail: skippedCompose.detail || null, filmId: skippedCompose.filmId || null, phase: skippedCompose.phase, wrote: skippedCompose.wrote}));
 const remintedObservation = {loaderVersion: rev.review.token.source.loaderVersion, inventoryDigest: '9'.repeat(64)};
 assert.notEqual(remintedObservation.inventoryDigest, rev.review.token.source.inventoryDigest);
 const aligned = OP.historicalInput({filmId: 'film:1', item: {holders: []}, operation: rev.review.operation, sourcePin: remintedObservation, resolve, assess, spellingsOf, expected: {state: 'absent'}});
 assert.equal(aligned.sourceObservation.inventoryDigest, rev.review.token.source.inventoryDigest, 'import sourceObservation uses token.source, not a reminted pin');
 assert.equal(aligned.provider.sourcePin.inventoryDigest, rev.review.token.source.inventoryDigest);
 const writerMismatch = await w.repo.planHistoricalImport({
  filmId: 'film:1', expected: {state: 'absent'}, holders: [], reconciled: {decision: 'unavailable'},
  identity: {spellings: spellingsOf('film:1')},
  provider: {recompute: async () => ({decision: 'unavailable'}), sourcePin: remintedObservation},
  sourceObservation: remintedObservation,
  fence: {control: {journalActive: true, operation: rev.review.operation}},
 });
 assert.equal(writerMismatch.ok, false);
 assert.equal(writerMismatch.refusal, 'fence_required');
 assert.match(String(writerMismatch.detail), /source_observation_mismatch/, 'the writer still refuses a reminted observation that is not token.source');
 const remintedLive = await OP.runOfflineCycle({
  ...local,
  operation: {...rev.review.operation, closeInventoryDigest: digestBeforeCompose},
  commit: true,
  consume: true,
 });
 assert.equal(remintedLive.problem, 'snapshot_moved', 'live identity reminted after close still snapshot_moved');
 assert.equal(remintedLive.wrote, false);
}
const substituted = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true, resume: page.checkpoint, maxPages: 1, loaderLimits: {pageKeys: 1}});
assert.equal(substituted.problem, 'checkpoint_kind', JSON.stringify(substituted));
assert.equal(pointers(), 0, 'a read-only checkpoint cannot resume an import');
assert.equal(ackCount(), 0);

let remints = 0;
const committed = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true, maxPages: 1, loaderLimits: {pageKeys: 1}, readMappingDigest: async () => { remints++; return MAPPING; }});
assert.equal(committed.phase, 'holdpoint', JSON.stringify({problem: committed.problem, costs: committed.costs}));
assert.equal(remints, 2, 'pin and control close; inventory opening skipped after mappingStartObserved');
console.log('PROOF observe opening remint skipped after mappingStartObserved: remints=' + remints + ' (pin + control close; opening not called)');
assert.equal(committed.receipt, null);
assert.equal(ackCount(), 0);
assert.equal(pointers(), 1, 'one page writes one Film and does not certify the corpus');
const identity = await L.readInventoryIdentity(legacy.db);
const pin = {identity, mappingDigest: MAPPING, readMappingDigest, comparison: compatibility.pin};
const omitted = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true, loaderLimits: {pageKeys: 1}, resume: committed.checkpoint});
assert.equal(omitted.consume && omitted.consume.status, 'acknowledged_to_watermark', 'omitted baseline holders are restored from the exact retained source and verified, never skipped: ' + JSON.stringify({problem: omitted.problem}));
const finished = omitted;
assert.equal(finished.phase, 'consume', JSON.stringify({problem: finished.problem, detail: finished.detail, consume: finished.consume}));
assert.equal(finished.consume.status, 'acknowledged_to_watermark');
assert.equal(pointers(), 2);
assert.equal(ackCount(), 1);
const go = finished.review.go;
assert.equal(go.notAuthorizedByThisTemplate.includes('ENABLE'), true);
const artifact = await OP.collectItems({db: legacy.db, readObject: legacy.readObject, resolve, spellingsOf, compatibility, pin});
assert.equal(finished.artifact.length, 2);
assert.equal(sha256Hex(canonicalJson(artifact.find(item => item.film === 'film:1').holders)), finished.artifact.find(row => row.filmId === 'film:1').digest);

// P1.1d: the resumed prefix is verified against the EXACT durable disposition (pointer version AND generation, the lineage set and the retry control row), not the pointer's existence.
// (A lineage row for the current version is refused by the 0064 trigger, so the lineage dimension of the digest is exercised by the catch-up scenarios below.)
let prefixChecks = 0;
for(const [label, mutate] of [
 ['a lost reconciliation observation row', file => sql(file, "DELETE FROM film_prediction_reconciliation WHERE (film_id,historical_key,version_ref) IN (SELECT film_id,historical_key,version_ref FROM film_prediction_reconciliation WHERE film_id IN (SELECT film_id FROM film_prediction_pointer ORDER BY film_id LIMIT 1) LIMIT 1)")],
 ['a G5 decision record that appeared after the checkpoint', file => sql(file, "INSERT INTO film_prediction_reconciliation_decision (film_id,historical_key,version_ref,decision_seq,classification,reason,version_id,generation_event_id,comparator_version,explanation_json,recorded_at) SELECT film_id,historical_key,version_ref,1,'lineage','late_proof',NULL,NULL,comparator_version,'{}',recorded_at FROM film_prediction_reconciliation WHERE film_id IN (SELECT film_id FROM film_prediction_pointer ORDER BY film_id LIMIT 1) LIMIT 1")],
 ['a moved same-version generation', file => sql(file, "UPDATE film_prediction_pointer SET current_fingerprint_generation_id=NULL WHERE film_id IN (SELECT film_id FROM film_prediction_pointer ORDER BY film_id LIMIT 1)")],
 ['a retry control record that appeared after the checkpoint', file => sql(file, "INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) SELECT film_id,1,NULL,'2026-12-15T09:00:00.000Z','parse_error',NULL,NULL,'2026-12-15T09:00:00.000Z' FROM film_prediction_pointer ORDER BY film_id LIMIT 1")],
]){
 const w = relationalWorld(), local = {...ctx, relationalDb: w.db, repo: w.repo};
 const rev = await OP.runOfflineCycle(local);
 const first = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, maxPages: 1, loaderLimits: {pageKeys: 1}});
 assert.equal(first.phase, 'holdpoint', label + ' setup ' + JSON.stringify({problem: first.problem}));
 let mutated = true;
 try{ mutate(w.file); }catch(error){ mutated = false; process.stderr.write('mutation refused: ' + label + ' ' + String(error.message).slice(0, 200) + '\n'); }
 if(!mutated) continue;
 const moved = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, loaderLimits: {pageKeys: 1}, resume: first.checkpoint});
 assert.equal(moved.problem, 'prefix_moved', label + ' ' + JSON.stringify({problem: moved.problem}));
 assert.equal(sql(w.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0, label + ': nothing acknowledged');
 prefixChecks++;
 }
assert.equal(prefixChecks, 3, 'every applicable durable mutation was refused (an observation row is immutable by the schema, so its loss is not a legal state)');

{
 // a pass that dies after a page leaves a durable cursor; the next run continues from it and reaches the receipt
 const w = relationalWorld(), local = {...ctx, relationalDb: w.db, repo: w.repo};
 const rev = await OP.runOfflineCycle(local);
 let saved = null;
 const died = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true, loaderLimits: {pageKeys: 1}, onCheckpoint: cp => { saved = JSON.parse(JSON.stringify(cp)); throw new Error('killed'); }});
 assert.equal(died.problem, 'import_failed', JSON.stringify({problem: died.problem}));
 assert.equal(saved.films.length, 1);
 const done = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true, loaderLimits: {pageKeys: 1}, resume: saved});
 assert.equal(done.consume && done.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: done.problem}));
 assert.equal(done.artifact.length, 2);
}

const versions = sql(rel.file, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n;
const replayed = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true, snapshotItems: artifact, artifactIndex: finished.artifact});
assert.equal(replayed.phase, 'consume', JSON.stringify({problem: replayed.problem, detail: replayed.detail, phase: replayed.phase}));
assert.equal(replayed.consume.status, 'acknowledged_to_watermark');
assert.equal(sql(rel.file, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n, versions);

const fpRow = sql(legacy.file, "SELECT fingerprint_hash h, generated_at g FROM prediction_fingerprint WHERE film_id='tmdb_1'")[0];
const invalidatedAt = '2026-12-15T12:00:00.000Z';
await commit(rel.db, {commitId: 'inv-1', events: [fpEvent('film:1', 'tmdb_1', fpRow.h, fpRow.g, invalidatedAt)]});
const forged = structuredClone(artifact);
forged[0].holders = [...forged[0].holders, {key: 'forged'}];
const broken = OP.journalApply({operation: reviewed.review.operation, snapshotItems: artifact, sourcePin: reviewed.sourcePin, repo: rel.repo, resolve, assess, spellingsOf, readObject: async () => ({text: 'nope', bytes: 4})});
const digestEvent = fpEvent('film:1', 'tmdb_1', fpRow.h, fpRow.g, invalidatedAt);
digestEvent.evidence.row.r2_key = 'objects/missing';
digestEvent.evidence.row.content_sha256 = 'b'.repeat(64);
await assert.rejects(() => broken([{commitId: 'digest', events: [digestEvent]}]), /retained object digest/);
const piece = fpEvent('film:1', 'tmdb_1', fpRow.h, fpRow.g, invalidatedAt);
piece.evidence.row.features_json = 'aa';
piece.evidence.row.features_json_piece = 0;
piece.evidence.row.features_json_pieces = 2;
await assert.rejects(() => broken([{commitId: 'chunk', events: [piece]}]), /chunk_incomplete/);
const tampered = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, consume: true, snapshotItems: forged, artifactIndex: finished.artifact});
assert.equal(tampered.problem, 'snapshot_artifact_mismatch');
assert.equal(sql(rel.file, 'SELECT last_commit_id c FROM prediction_shadow_ack')[0].c, null);
const applied = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, consume: true, snapshotItems: artifact, artifactIndex: finished.artifact});
assert.equal(applied.consume && applied.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: applied.problem, detail: applied.detail, consume: applied.consume}));
assert.equal(applied.consume.ack.lastCommitId, 'inv-1');
const invalidated = sql(rel.file, "SELECT invalidated_at a FROM film_prediction_fingerprint_generation WHERE film_id='film:1'");
assert.ok(invalidated.some(row => row.a === invalidatedAt), JSON.stringify(invalidated));
const doubled = structuredClone(artifact.find(item => item.film === 'film:1'));
const generation = doubled.holders.flatMap(holder => holder.generations || []).find(gen => gen.contentHash === fpRow.h);
assert.ok(generation);
doubled.holders[0].generations = [generation, {...generation}];
const ambiguous = OP.applyJournalEvidence(doubled, [fpEvent('film:1', 'tmdb_1', fpRow.h, fpRow.g, invalidatedAt)]);
assert.equal(ambiguous.stop, 'change_unproven');

const before = sql(rel.file, 'SELECT applied_seq s, last_commit_id c FROM prediction_shadow_ack')[0];
await commit(rel.db, {commitId: 'new-film', events: [fpEvent('film:9', 'tmdb_9', fpRow.h, fpRow.g, invalidatedAt)]});
const unknown = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, consume: true, snapshotItems: artifact, artifactIndex: finished.artifact});
assert.equal(unknown.problem, 'change_unproven');
assert.deepEqual(sql(rel.file, 'SELECT applied_seq s, last_commit_id c FROM prediction_shadow_ack')[0], before);
async function proveStop(event, code){
 const world = relationalWorld();
 const local = {...ctx, relationalDb: world.db, repo: world.repo};
 const rev = await OP.runOfflineCycle(local);
 const done = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true});
 assert.equal(done.consume.status, 'acknowledged_to_watermark', code + ' setup ' + JSON.stringify({problem: done.problem, detail: done.detail}));
 await commit(world.db, {commitId: 'stop-' + code, events: [event]});
 const stopped = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems});
 assert.equal(stopped.problem, code, JSON.stringify(stopped.consume));
 assert.equal(sql(world.file, 'SELECT last_commit_id c FROM prediction_shadow_ack')[0].c, null);
}
{
 const world = relationalWorld();
 const local = {...ctx, relationalDb: world.db, repo: world.repo, journalLimits: {pageLimit: 50, maxPages: 20, maxWriteStatements: 4}};
 const rev = await OP.runOfflineCycle(local);
 const tight = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true});
 assert.equal(tight.problem, 'resource_limited', JSON.stringify({problem: tight.problem, detail: tight.detail}));
 assert.equal(sql(world.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
 assert.equal(sql(world.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0);
}
await proveStop(recoveryEvent('film:1'), 'change_unproven'); // recovery rows with no authoritative cohort are never accepted
await proveStop(deletionEvent('film:1'), 'unresolved_family');
await proveStop(stageEvent(), 'outside_scope');

// ---- item 1: journal-proven pointer, lineage, new occurrence and new Film, applied onto the artifact with exact readback ---------------------------------------------------------------------------------
{
 // the legacy rows exactly as the producer journals them (the three legacy tables), with the immutable objects they name
 const pointerRowOf = (id, p) => ({film_id: id, taste_profile_version: 3, taste_profile_hash: p.profile, fingerprint_hash: p.payload.fingerprintHash, fingerprint_schema_version: 1, prediction_prompt_version: 2, predicted_rating: p.payload.predictedRating, r2_key: p.key, content_sha256: p.digest, updated_at: p.at, display_json: JSON.stringify(p.payload)});
 const lineageRowOf = (id, p, replacedAt) => ({film_id: id, replaced_at: replacedAt, predicted_rating: p.payload.predictedRating, taste_profile_version: 3, fingerprint_hash: p.payload.fingerprintHash, r2_key: p.key, content_sha256: p.digest, display_json: JSON.stringify(p.payload)});
 const fpRowOf = (id, fp, generatedAt) => ({film_id: id, fingerprint_hash: fp.hash, schema_version: 1, prompt_version: 1, generated_at: generatedAt, invalidated_at: null, r2_key: fp.key, content_sha256: fp.digest, features_json: JSON.stringify({fingerprintHash: fp.hash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, invalidatedAt: null, generatedAt, produced: 'generated', previous: null, plotMechanics: [], moodLabels: [], execution: {}, fields: ['plotMechanics']})});
 const pointerEvent = (kind, id, row) => ({family: 'pointer', kind, evidence: {filmId: id, binding: {tasteProfileVersion: 3, tasteProfileHash: PROFILE, fingerprintHash: row.fingerprint_hash, contentSha256: row.content_sha256}, row}});
 const lineageEvent = (id, row) => ({family: 'lineage', kind: 'added', evidence: {filmId: id, replacedAt: row.replaced_at, binding: {r2Key: row.r2_key, contentSha256: row.content_sha256}, rotatedOut: row.content_sha256, row}});
 const fingerprintEvent = (id, row) => ({family: 'fingerprint', kind: 'changed', evidence: {filmId: id, generatedAt: row.generated_at, producedBy: 'legacy-writer', binding: {filmId: id, key: id, fingerprintHash: row.fingerprint_hash}, row}});

 // a fresh world through the baseline and the first acknowledgement, so each scenario starts from a proven artifact
 async function started(){
  const world = relationalWorld();
  const local = {...ctx, relationalDb: world.db, repo: world.repo};
  const rev = await OP.runOfflineCycle(local);
  const done = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true});
  assert.equal(done.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: done.problem, detail: done.detail}));
  const items = await OP.collectItems({db: legacy.db, readObject: legacy.readObject, resolve, spellingsOf, compatibility, pin: {identity: await L.readInventoryIdentity(legacy.db), mappingDigest: MAPPING, readMappingDigest, comparison: compatibility.pin}});
  return {world, local, rev, done: {...done, snapshotItems: items}};
 }
 const rows = (world, sqlText) => sql(world.file, sqlText);

 // (1) a new prediction version under the SAME current occurrence: the pointer moves, the displaced version rotates into the lineage
 {
  const {world, local, rev, done} = await started();
  const fp = legacy.fingerprintOf('tmdb_1', 'f1');
  const before = legacy.predictionOf('tmdb_1', fp);
  const next = legacy.predictionOf('tmdb_1', fp);
  next.payload = {...next.payload, predictedRating: 4.5, probability4Plus: 0.8, generatedAt: '2026-12-15T09:00:00.000Z', runId: 'run-2'};
  next.digest = H(next.payload); next.key = 'enrichment/films/tmdb_1/predictions/' + next.digest + '.json'; next.at = '2026-12-15T09:00:00.000Z';
  legacy.objectsPut(next.key, next.payload);
   await commit(world.db, {commitId: 'ptr-1', events: [pointerEvent('changed', 'tmdb_1', pointerRowOf('tmdb_1', next)), lineageEvent('tmdb_1', lineageRowOf('tmdb_1', before, '2026-12-15T09:00:00.000Z'))]});
  const applied = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems, artifactIndex: done.artifact});
  assert.equal(applied.consume && applied.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: applied.problem, detail: applied.detail}));
  // two versions of equal evidence strength and different outcomes are a TRUE conflict by the accepted policy (C3: no timestamp winner): the pointer is the conflict pointer, the displaced version is conflict evidence
  const pointerRow = rows(world, "SELECT state s, version_id v, reason r FROM film_prediction_pointer WHERE film_id='film:1'")[0];
  assert.equal(pointerRow.s, 'conflict', JSON.stringify(pointerRow));
  assert.notEqual(rows(world, "SELECT COUNT(*) n FROM film_prediction_version WHERE film_id='film:1'")[0].n, 1, 'the new version is stored with its bound occurrence');
  assert.ok(rows(world, "SELECT version_id v FROM film_prediction_lineage WHERE film_id='film:1'").length >= 1);
  // exact readback and a bounded, evolved artifact: the digest index follows the changed Film only
  const digest = row => row.digest;
  const before2 = new Map(done.artifact.map(r => [r.filmId, digest(r)])), after2 = new Map(applied.artifactIndex.map(r => [r.filmId, digest(r)]));
  assert.notEqual(after2.get('film:1'), before2.get('film:1'));assert.equal(after2.get('film:2'), before2.get('film:2'));
  // replay: the same group again composes to guards and writes nothing new
  const versions = rows(world, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n;
  const again = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: applied.snapshotItems, artifactIndex: applied.artifactIndex});
  assert.equal(again.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: again.problem, detail: again.detail}));
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n, versions);
 }
 // (2) a new, stronger occurrence plus the prediction bound to it: the fingerprint row, the pointer and the lineage rotation arrive as one commit and the new version wins under the unchanged comparator
 {
  const {world, local, rev, done} = await started();
  const old = legacy.predictionOf('tmdb_1', legacy.fingerprintOf('tmdb_1', 'f1'));
  const fp2 = legacy.fingerprintOf('tmdb_1', 'f1-strong', 40);
  legacy.objectsPut(fp2.key, fp2.body);
  const next = legacy.predictionOf('tmdb_1', fp2);
  next.payload = {...next.payload, predictedRating: 4.5, probability4Plus: 0.8, generatedAt: '2026-12-15T09:00:00.000Z', runId: 'run-4'};
  next.digest = H(next.payload); next.key = 'enrichment/films/tmdb_1/predictions/' + next.digest + '.json'; next.at = '2026-12-15T09:00:00.000Z';
  legacy.objectsPut(next.key, next.payload);
  const oldVersion = rows(world, "SELECT version_id v FROM film_prediction_pointer WHERE film_id='film:1'")[0].v;
  const generations = rows(world, "SELECT COUNT(*) n FROM film_prediction_fingerprint_generation WHERE film_id='film:1'")[0].n;
  await commit(world.db, {commitId: 'occ-1', events: [fingerprintEvent('tmdb_1', fpRowOf('tmdb_1', fp2, '2026-12-15T08:59:00.000Z')), pointerEvent('changed', 'tmdb_1', pointerRowOf('tmdb_1', next)), lineageEvent('tmdb_1', lineageRowOf('tmdb_1', old, '2026-12-15T09:00:00.000Z'))]});
  const applied = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems, artifactIndex: done.artifact});
  assert.equal(applied.consume && applied.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: applied.problem, detail: applied.detail}));
  const pointer = rows(world, "SELECT state s, version_id v, current_fingerprint_generation_id g FROM film_prediction_pointer WHERE film_id='film:1'")[0];
  assert.equal(pointer.s, 'present', JSON.stringify(pointer));
  assert.notEqual(pointer.v, oldVersion);
  assert.equal(rows(world, "SELECT predicted_rating r FROM film_prediction_version WHERE film_id='film:1' AND version_id='" + pointer.v + "'")[0].r, 4.5);
  assert.equal(rows(world, "SELECT COUNT(*) n FROM film_prediction_fingerprint_generation WHERE film_id='film:1'")[0].n, generations + 1, 'one new occurrence, the stored one keeps its exact binding');
  assert.ok(rows(world, "SELECT version_id v FROM film_prediction_lineage WHERE film_id='film:1'").some(r => r.v === oldVersion), 'the displaced version is lineage');
  assert.ok(rows(world, 'SELECT COUNT(*) n FROM film_prediction_reconciliation_decision')[0].n >= 1, 'the changed decision of the displaced source is appended');
  // exact readback of the evolved artifact: replaying the same commit composes to guards and appends nothing
  const stable = JSON.stringify(rows(world, 'SELECT * FROM film_prediction_version ORDER BY film_id, version_id'));
  const again = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: applied.snapshotItems, artifactIndex: applied.artifactIndex});
  assert.equal(again.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: again.problem, detail: again.detail}));
  assert.equal(JSON.stringify(rows(world, 'SELECT * FROM film_prediction_version ORDER BY film_id, version_id')), stable);
 }

 // (2b) G5-A through the operator: repeated displacement A -> B -> C under stronger occurrences. Each step appends its decision, the displaced versions stay immutable lineage, replay writes nothing, the ack and the witness move atomically. (A -> B -> A, where a displaced version wins again, needs a holder to LEAVE the evidence set; the journal never removes lineage, so that path is the import path proven in the import tests and composed by the same planner.)
 {
  const {world, local, rev, done} = await started();
  const fpA = legacy.fingerprintOf('tmdb_1', 'f1');
  const A = legacy.predictionOf('tmdb_1', fpA);
  const fpB = legacy.fingerprintOf('tmdb_1', 'f1-strong', 40);
  legacy.objectsPut(fpB.key, fpB.body);
  const B = legacy.predictionOf('tmdb_1', fpB);
  B.payload = {...B.payload, predictedRating: 4.5, probability4Plus: 0.8, generatedAt: '2026-12-15T09:00:00.000Z', runId: 'run-b'};
  B.digest = H(B.payload); B.key = 'enrichment/films/tmdb_1/predictions/' + B.digest + '.json'; B.at = '2026-12-15T09:00:00.000Z';
  legacy.objectsPut(B.key, B.payload);
  const versionA = rows(world, "SELECT version_id v FROM film_prediction_pointer WHERE film_id='film:1'")[0].v;
  await commit(world.db, {commitId: 'aba-1', events: [fingerprintEvent('tmdb_1', fpRowOf('tmdb_1', fpB, '2026-12-15T08:59:00.000Z')), pointerEvent('changed', 'tmdb_1', pointerRowOf('tmdb_1', B)), lineageEvent('tmdb_1', lineageRowOf('tmdb_1', A, '2026-12-15T09:00:00.000Z'))]});
  const toB = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems, artifactIndex: done.artifact});
  assert.equal(toB.consume && toB.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: toB.problem, detail: toB.detail}));
  const versionB = rows(world, "SELECT version_id v FROM film_prediction_pointer WHERE film_id='film:1'")[0].v;
  assert.notEqual(versionB, versionA);
  const decisionsB = rows(world, 'SELECT COUNT(*) n FROM film_prediction_reconciliation_decision')[0].n;
  // a still stronger occurrence C displaces B in turn (repeated displacement): lineage keeps A and B, each decision is appended
  const fpC = legacy.fingerprintOf('tmdb_1', 'f1-stronger', 80);
  legacy.objectsPut(fpC.key, fpC.body);
  const C = legacy.predictionOf('tmdb_1', fpC);
  C.payload = {...C.payload, predictedRating: 4.8, probability4Plus: 0.9, generatedAt: '2026-12-15T10:00:00.000Z', runId: 'run-c'};
  C.digest = H(C.payload); C.key = 'enrichment/films/tmdb_1/predictions/' + C.digest + '.json'; C.at = '2026-12-15T10:00:00.000Z';
  legacy.objectsPut(C.key, C.payload);
  await commit(world.db, {commitId: 'aba-2', events: [fingerprintEvent('tmdb_1', fpRowOf('tmdb_1', fpC, '2026-12-15T09:59:00.000Z')), pointerEvent('changed', 'tmdb_1', pointerRowOf('tmdb_1', C)), lineageEvent('tmdb_1', lineageRowOf('tmdb_1', B, '2026-12-15T10:00:00.000Z'))]});
  const toA = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: toB.snapshotItems, artifactIndex: toB.artifactIndex});
  assert.equal(toA.consume && toA.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: toA.problem, detail: toA.detail}));
  const back = rows(world, "SELECT version_id v, state s FROM film_prediction_pointer WHERE film_id='film:1'")[0];
  assert.notEqual(back.v, versionB, 'the pointer moved on again');
  assert.ok(rows(world, 'SELECT COUNT(*) n FROM film_prediction_reconciliation_decision')[0].n > decisionsB, 'the second displacement appends its decision, nothing is overwritten');
  assert.equal(rows(world, "SELECT COUNT(*) n FROM film_prediction_version WHERE film_id='film:1' AND version_id IN ('" + versionA + "','" + versionB + "')")[0].n, 2, 'both displaced versions stay immutable');
  assert.ok(rows(world, "SELECT version_id v FROM film_prediction_lineage WHERE film_id='film:1'").map(r => r.v).includes(versionA) && rows(world, "SELECT version_id v FROM film_prediction_lineage WHERE film_id='film:1'").map(r => r.v).includes(versionB), 'lineage holds A and B');
  // replay of the whole history writes nothing and the ack is stable
  const stable = JSON.stringify([rows(world, 'SELECT * FROM film_prediction_reconciliation_decision ORDER BY film_id, historical_key, version_ref, decision_seq'), rows(world, 'SELECT * FROM film_prediction_pointer ORDER BY film_id')]);
  const replayed = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: toA.snapshotItems, artifactIndex: toA.artifactIndex});
  assert.equal(replayed.consume && replayed.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: replayed.problem, detail: replayed.detail}));
  assert.equal(JSON.stringify([rows(world, 'SELECT * FROM film_prediction_reconciliation_decision ORDER BY film_id, historical_key, version_ref, decision_seq'), rows(world, 'SELECT * FROM film_prediction_pointer ORDER BY film_id')]), stable);
 }

 // a replaced pointer without its lineage rotation is a typed stop, the acknowledgement does not move
 {
  const {world, local, rev, done} = await started();
  const fp = legacy.fingerprintOf('tmdb_1', 'f1');
  const next = legacy.predictionOf('tmdb_1', fp);
  next.payload = {...next.payload, predictedRating: 1.5, generatedAt: '2026-12-15T09:30:00.000Z', runId: 'run-3'};
  next.digest = H(next.payload); next.key = 'enrichment/films/tmdb_1/predictions/' + next.digest + '.json'; next.at = '2026-12-15T09:30:00.000Z';
  legacy.objectsPut(next.key, next.payload);
  await commit(world.db, {commitId: 'ptr-norot', events: [pointerEvent('changed', 'tmdb_1', pointerRowOf('tmdb_1', next))]});
  const stopped = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems, artifactIndex: done.artifact});
  assert.equal(stopped.problem, 'change_unproven', JSON.stringify(stopped.consume));
  assert.match(String(stopped.detail), /lineage rotation/);
  assert.equal(rows(world, 'SELECT last_commit_id c FROM prediction_shadow_ack')[0].c, null);
 }
 // an object that does not hash to the digest the evidence names is refused before anything is derived from it
 {
  const {world, local, rev, done} = await started();
  const fp = legacy.fingerprintOf('tmdb_1', 'f1');
  const next = legacy.predictionOf('tmdb_1', fp);
  next.payload = {...next.payload, predictedRating: 2.5, generatedAt: '2026-12-15T09:40:00.000Z', runId: 'run-5'};
  next.digest = H(next.payload); next.key = 'enrichment/films/tmdb_1/predictions/' + next.digest + '.json'; next.at = '2026-12-15T09:40:00.000Z';
  legacy.objectsPut(next.key, {...next.payload, predictedRating: 5});   // the stored object is not the one the row names
  await commit(world.db, {commitId: 'ptr-tamper', events: [pointerEvent('changed', 'tmdb_1', pointerRowOf('tmdb_1', next)), lineageEvent('tmdb_1', lineageRowOf('tmdb_1', legacy.predictionOf('tmdb_1', fp), '2026-12-15T09:40:00.000Z'))]});
  const stopped = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems, artifactIndex: done.artifact});
  assert.equal(stopped.problem, 'change_unproven', JSON.stringify(stopped));
  assert.match(String(stopped.detail), /retained object digest/);
  assert.equal(rows(world, 'SELECT last_commit_id c FROM prediction_shadow_ack')[0].c, null, 'the acknowledgement does not move');
 }

 // (3) a Film the journal admits after the baseline: rows and objects by key, digest-verified, then the pointer
 {
  const {world, local, rev, done} = await started();
  sql(world.file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:3',1,'Film 3','" + T + "')");
  const ids = {tmdb_3: 'film:3'};
  const res = key => ids[key] ? {filmId: ids[key]} : resolve(key), sp = filmId => filmId === 'film:3' ? ['tmdb_3'] : spellingsOf(filmId);
  const fp = legacy.fingerprintOf('tmdb_3', 'f3');
  legacy.objectsPut(fp.key, fp.body);
  const p = legacy.predictionOf('tmdb_3', fp);
  legacy.objectsPut(p.key, p.payload);
  await commit(world.db, {commitId: 'new-film-real', events: [fingerprintEvent('tmdb_3', fpRowOf('tmdb_3', fp, '2026-11-01T10:00:00.000Z')), pointerEvent('added', 'tmdb_3', pointerRowOf('tmdb_3', p))]});
  const applied = await OP.runOfflineCycle({...local, resolve: res, spellingsOf: sp, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems, artifactIndex: done.artifact});
  assert.equal(applied.consume && applied.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: applied.problem, detail: applied.detail}));
  assert.equal(rows(world, "SELECT state s FROM film_prediction_pointer WHERE film_id='film:3'")[0].s, 'present');
  assert.ok(applied.artifactIndex.some(r => r.filmId === 'film:3') && applied.snapshotItems.some(i => i.film === 'film:3'), 'the admitted Film is part of the evolved artifact');
 }

 // (5) P1.2d: the consuming artifact is bound to the DURABLE witness of the acknowledged baseline and of every acknowledged advancement
 {
  const {world, local, rev, done} = await started();
  const wit = () => rows(world, 'SELECT film_id f, holder_digest d, applied_seq s, evolved_json IS NOT NULL e FROM film_prediction_shadow_artifact ORDER BY film_id');
  const seeded = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems});
  assert.equal(seeded.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: seeded.problem}));
  assert.deepEqual(wit().map(r => r.f), ['film:1', 'film:2'], 'the baseline witness holds one row per Film');
  const ackBefore = JSON.stringify(rows(world, 'SELECT * FROM prediction_shadow_ack'));
  const bad = async (items, label) => {
   const res = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: items});
   assert.equal(res.problem, 'snapshot_artifact_mismatch', label + ' ' + JSON.stringify({problem: res.problem}));
   assert.equal(JSON.stringify(rows(world, 'SELECT * FROM prediction_shadow_ack')), ackBefore, label + ': the acknowledgement does not move');
  };
  // a modified item WITH a matching modified index cannot pass: the digest is checked against the durable witness
  const forged = structuredClone(done.snapshotItems);
  forged[0].holders = [...forged[0].holders, {key: 'forged', versions: [], generations: []}];
  await bad(forged, 'modified item and its matching index');
  // a Film dropped from both the items and the index is refused: the witness still names it
  await bad(done.snapshotItems.filter(it => it.film !== 'film:2'), 'dropped item and index entry');
  // an item the witness never held is refused
  await bad([...done.snapshotItems, {film: 'film:9', holders: [], loader: {ownerKey: null, spellings: [], problems: []}}], 'unknown item');

  // an advance rewrites the witness atomically with the ack; a lost response is recoverable from the witness alone
  const old = legacy.predictionOf('tmdb_1', legacy.fingerprintOf('tmdb_1', 'f1'));
  const fp2 = legacy.fingerprintOf('tmdb_1', 'f1-strong', 40);
  legacy.objectsPut(fp2.key, fp2.body);
  const next = legacy.predictionOf('tmdb_1', fp2);
  next.payload = {...next.payload, predictedRating: 4.5, probability4Plus: 0.8, generatedAt: '2026-12-15T09:00:00.000Z', runId: 'run-w'};
  next.digest = H(next.payload); next.key = 'enrichment/films/tmdb_1/predictions/' + next.digest + '.json'; next.at = '2026-12-15T09:00:00.000Z';
  legacy.objectsPut(next.key, next.payload);
  await commit(world.db, {commitId: 'wit-1', events: [fingerprintEvent('tmdb_1', fpRowOf('tmdb_1', fp2, '2026-12-15T08:59:00.000Z')), pointerEvent('changed', 'tmdb_1', pointerRowOf('tmdb_1', next)), lineageEvent('tmdb_1', lineageRowOf('tmdb_1', old, '2026-12-15T09:00:00.000Z'))]});
  const applied = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems});
  assert.equal(applied.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: applied.problem, detail: applied.detail}));
  const w1 = wit().find(r => r.f === 'film:1'), w2 = wit().find(r => r.f === 'film:2');
  const ack = rows(world, 'SELECT applied_seq s FROM prediction_shadow_ack')[0].s;
  assert.equal(w1.e, 1); assert.equal(w1.s, ack, 'the witness row is stamped with the acknowledged sequence it advanced with');
  assert.equal(w2.e, 0); assert.equal(w2.s, 0, 'an untouched Film keeps its baseline witness');
  assert.deepEqual(applied.artifactIndex.map(r => [r.filmId, r.digest]), wit().map(r => [r.f, r.d]), 'the returned index IS the durable witness');
  // the response is lost: the caller still holds the PRE-advance artifact; the witness restores the evolved Film and nothing is applied twice
  const versions = rows(world, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n, decisions = rows(world, 'SELECT COUNT(*) n FROM film_prediction_reconciliation_decision')[0].n;
  const lost = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems});
  assert.equal(lost.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: lost.problem, detail: lost.detail}));
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n, versions);
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM film_prediction_reconciliation_decision')[0].n, decisions);
  assert.deepEqual(wit(), [w1, w2].map(r => r).sort((a, b) => a.f < b.f ? -1 : 1), 'the witness is unchanged by the replay');
  // the witness is the authority: tampering with an evolved row is refused before anything is derived from it
  sql(world.file, "UPDATE film_prediction_shadow_artifact SET evolved_json=json_set(evolved_json,'$.film','film:7') WHERE film_id='film:1'");
  const tampered = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems});
  assert.equal(tampered.problem, 'snapshot_artifact_mismatch');
 }

 // P1.2e: exact witness membership. A lost baseline witness row and an extra baseline-stamped row are refused before anything is applied; the acknowledgement does not move
 {
  for(const [label, mutate] of [
   ['missing witness row', file => sql(file, "DELETE FROM film_prediction_shadow_artifact WHERE film_id='film:2'")],
   ['extra witness row', file => sql(file, "INSERT INTO film_prediction_shadow_artifact(pass_id,film_id,holder_digest,evolved_json,applied_seq) SELECT pass_id,'film:9',holder_digest,NULL,0 FROM film_prediction_shadow_artifact LIMIT 1")],
   ['drifted baseline digest', file => sql(file, "UPDATE film_prediction_shadow_artifact SET holder_digest='" + 'f'.repeat(64) + "' WHERE film_id='film:1'")]]){
   const {world, local, rev, done} = await started();
   mutate(world.file);
   await commit(world.db, {commitId: 'witness-' + label.replace(/ /g, '-'), events: [fpEvent('tmdb_1', 'tmdb_1', 'fp-new', '2026-12-15T12:00:00.000Z', null)]});
   const stopped = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true});
   assert.equal(stopped.problem, 'snapshot_artifact_mismatch', label + ': ' + JSON.stringify({problem: stopped.problem}));
   assert.equal(rows(world, 'SELECT last_commit_id c FROM prediction_shadow_ack')[0].c, null, label + ': the acknowledgement does not move');
  }
 }
 // P1.2e: a seed interrupted after its first row leaves a partial witness; the restart completes it idempotently and acknowledges, never treating the partial rows as a finished seed
 {
  const world = relationalWorld(), local = {...ctx, relationalDb: world.db, repo: world.repo};
  const rev = await OP.runOfflineCycle(local);
  const flaky = {...world.repo, seedArtifactWitness: async (passId, rows) => { await world.repo.seedArtifactWitness(passId, rows.slice(0, 1)); throw new Error('interrupted'); }};
  const broken = await OP.runOfflineCycle({...local, repo: flaky, operation: rev.review.operation, commit: true, consume: true}).catch(error => ({thrown: String(error.message)}));
  assert.equal(broken.thrown, 'interrupted');
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM film_prediction_shadow_artifact')[0].n, 1, 'a partial seed is durable');
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0, 'nothing is acknowledged');
  const resumed = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true});
  assert.equal(resumed.consume && resumed.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: resumed.problem, detail: resumed.detail}));
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM film_prediction_shadow_artifact')[0].n, 2, 'the missing baseline rows are completed');
 }
 // (4) retries-only Films (AIR-925 producer repair): the journal carries the EXACT ADR 0152 record; the operator reconstructs, maps and reads it back, and a removal clears it
 {
  const retryRec = {attempts: 2, retryAt: 1765000000000, failedAt: '2026-12-15T09:00:00.000Z', kind: 'parse_error', lastRunId: 'run-9', validationSummary: {errors: ['x']}};
  const retryEvent = (kind, id, rec, extra = {}) => ({family: 'retry_or_hold', kind, evidence: kind === 'removed'
   ? {filmId: id, state: 'removed', reason: 'queue_write', until: null}
   : {filmId: id, state: rec.attempts >= 10 ? 'held' : 'retry', reason: rec.kind, until: rec.retryAt, row: {film_id: id, record_json: canonicalJson(rec)}, ...extra}});
  const {world, local, rev, done} = await started();
  await commit(world.db, {commitId: 'retry-add', events: [retryEvent('added', 'tmdb_2', retryRec)]});
  const applied = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems, artifactIndex: done.artifact});
  assert.equal(applied.consume && applied.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: applied.problem, detail: applied.detail}));
  const stored = rows(world, "SELECT attempts a, retry_at r, failed_at f, kind k, last_run_id l, validation_summary_json v FROM film_prediction_retry WHERE film_id='film:2'")[0];
  assert.deepEqual([stored.a, stored.r, stored.f, stored.k, stored.l], [2, new Date(1765000000000).toISOString(), '2026-12-15T09:00:00.000Z', 'parse_error', 'run-9']);
  assert.deepEqual(JSON.parse(stored.v), {errors: ['x']});
  // replay writes nothing new
  const again = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: applied.snapshotItems || done.snapshotItems, artifactIndex: applied.artifactIndex || done.artifact});
  assert.equal(again.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: again.problem, detail: again.detail}));
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM film_prediction_retry')[0].n, 1);
  // a removal clears the stored row
  await commit(world.db, {commitId: 'retry-del', events: [retryEvent('removed', 'tmdb_2')]});
  const removed = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: applied.snapshotItems || done.snapshotItems, artifactIndex: applied.artifactIndex || done.artifact});
  assert.equal(removed.consume && removed.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: removed.problem, detail: removed.detail}));
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM film_prediction_retry')[0].n, 0);
 }
 // a canonical Film with NO prediction artifact (admitted after the baseline) still receives its retry or hold record: canonical admission, not prediction existence, owns the Film
 {
  const rec = {attempts: 3, retryAt: 1765000000000, failedAt: '2026-12-15T09:00:00.000Z', kind: 'parse_error', lastRunId: 'run-3'};
  const {world, local, rev, done} = await started();
  sql(world.file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:3',1,'Film 3','" + T + "')");
  const res = key => key === 'tmdb_3' ? {filmId: 'film:3'} : resolve(key), sp = filmId => filmId === 'film:3' ? ['tmdb_3'] : spellingsOf(filmId);
  await commit(world.db, {commitId: 'retry-admitted', events: [{family: 'retry_or_hold', kind: 'added', evidence: {filmId: 'tmdb_3', state: 'retry', reason: rec.kind, until: rec.retryAt, row: {film_id: 'tmdb_3', record_json: canonicalJson(rec)}}}]});
  const applied = await OP.runOfflineCycle({...local, resolve: res, spellingsOf: sp, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems});
  assert.equal(applied.consume && applied.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: applied.problem, detail: applied.detail}));
  assert.equal(rows(world, "SELECT attempts a FROM film_prediction_retry WHERE film_id='film:3'")[0].a, 3, 'the retry record of the prediction-less Film is applied');
  assert.equal(rows(world, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:3'")[0].n, 0, 'no prediction is invented');
  assert.equal(rows(world, "SELECT COUNT(*) n FROM film_prediction_shadow_artifact WHERE film_id='film:3'")[0].n, 1, 'the admitted Film joins the durable artifact witness');
 }
 // G4-A consumer: a canonical-only Film (no legacy key, no prediction) with a cohort and an active intent already authoritative in the 0024 family is covered in place and acknowledged; no recovery row is written by the operator
 {
  const cid = 'pr_' + 'a'.repeat(24), H = 'b'.repeat(64), iso = '2026-12-15T10:00:00.000Z', exp = '2026-12-16T10:00:00.000Z';
  const cohortRow = {cohort_id: cid, idempotency_key: 'k'.repeat(20), scope_hash: H, request_digest: H, mode: 'prediction_only', film_count: 1, state: 'active', created_at: iso, expires_at: exp, cancelled_at: null};
  const intentRow = {cohort_id: cid, film_id: 'tmdb_3', canonical_film_id: 'film:3', tmdb: null, lid: null, mode: 'prediction_only', prediction_token: 'tok-3', fingerprint_token: null, state: 'active', created_at: iso, expires_at: exp, closed_at: null};
  const events = [
   {family: 'recovery_intent', kind: 'changed', evidence: {cohortId: cid, filmId: null, state: 'cohort:active', tokens: null, row: {scope: 'cohort', ...cohortRow}}},
   {family: 'recovery_intent', kind: 'changed', evidence: {cohortId: cid, filmId: 'tmdb_3', state: 'active', tokens: ['tok-3'], row: intentRow}}];
  const {world, local, rev, done} = await started();
  sql(world.file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:3',1,'Film 3','" + T + "')");
  const res = key => key === 'tmdb_3' ? {filmId: 'film:3'} : resolve(key), sp = filmId => filmId === 'film:3' ? ['tmdb_3'] : spellingsOf(filmId);
  local.resolve = res; local.spellingsOf = sp;
  await commit(world.db, {commitId: 'p18:recovery:1', stream: 'recovery', events});
  // the authoritative family has NOT got the rows yet: nothing is accepted
  const missing = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems});
  assert.ok(missing.problem, 'recovery evidence without its authoritative rows stops: ' + JSON.stringify(missing.consume));
  assert.equal(rows(world, 'SELECT last_commit_id c FROM prediction_shadow_ack')[0].c, null);
  // the authoritative rows exist (written by the lifecycle that journaled them): covered in place, acknowledged, nothing written into the family by the operator
  sql(world.file, "INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at,cancelled_at) VALUES ('" + cid + "','" + cohortRow.idempotency_key + "','" + H + "','" + H + "','prediction_only',1,'active','" + iso + "','" + exp + "',NULL)");
  sql(world.file, "INSERT INTO prediction_recovery_intent (cohort_id,canonical_film_id,film_id,tmdb,lid,mode,prediction_token,fingerprint_token,state,created_at,expires_at,closed_at) VALUES ('" + cid + "','film:3','tmdb_3',NULL,NULL,'prediction_only','tok-3',NULL,'active','" + iso + "','" + exp + "',NULL)");
  const before = rows(world, 'SELECT COUNT(*) n FROM prediction_recovery_intent')[0].n;
  const ok = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems});
  assert.equal(ok.consume && ok.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: ok.problem, detail: ok.detail}));
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM prediction_recovery_intent')[0].n, before, 'no duplicate recovery writer');
 }
 // a descriptor that is not the one its record derives, a record-less retry and a Film the artifact does not hold stop before the acknowledgement moves
 {
  const rec = {attempts: 2, retryAt: 1765000000000, failedAt: '2026-12-15T09:00:00.000Z', kind: 'parse_error'};
  const base = (id, over = {}, row) => ({family: 'retry_or_hold', kind: 'added', evidence: {filmId: id, state: 'retry', reason: 'parse_error', until: rec.retryAt, ...over, ...(row === null ? {} : {row: row || {film_id: id, record_json: canonicalJson(rec)}})}});
  for(const [event, detail] of [[base('tmdb_2', {state: 'held'}), /descriptor|retry/i], [base('tmdb_2', {}, {film_id: 'tmdb_2'}), /exact record/], [base('tmdb_999'), /./]]){
   const {world, local, rev, done} = await started();
   await commit(world.db, {commitId: 'retry-bad', events: [event]});
   const stopped = await OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true, snapshotItems: done.snapshotItems, artifactIndex: done.artifact});
   assert.ok(stopped.problem, 'stopped: ' + JSON.stringify(event.evidence));
   assert.equal(rows(world, 'SELECT last_commit_id c FROM prediction_shadow_ack')[0].c, null, 'the acknowledgement does not move');
  }
 }
}

// ---- dormant ------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const root = path.resolve(import.meta.dirname, '..'), importers = [];
 const walk = dir => { for(const e of fs.readdirSync(dir, {withFileTypes: true})){
  if(['node_modules', '.git', 'docs', 'dist', '.wrangler'].includes(e.name)) continue;
  const p = path.join(dir, e.name);
  if(e.isDirectory()){ walk(p); continue; }
  if(/\.(m?js|ts)$/.test(e.name) && fs.readFileSync(p, 'utf8').includes('prediction-shadow-operator')) importers.push(path.relative(root, p));
 }};
 for(const dir of ['src', 'scripts', 'public']) if(fs.existsSync(path.join(root, dir))) walk(path.join(root, dir));
 assert.deepEqual(importers.filter(f => f !== 'src/prediction-shadow-operator.js' && f !== 'scripts/prediction-shadow-operator-production.mjs' && f !== 'tests/prediction-shadow-operator-production.mjs' && !f.startsWith('scripts/test-classification')), [], 'no Worker, runner, route or tool imports the operator except the inert production caller');
 assert.ok(!fs.readFileSync('build.mjs', 'utf8').includes('prediction-shadow-operator'));
}

// ---- G4-A baseline composition: the delivered loader's complete pinned cohort/intent/revision facts, a canonical-only recovery Film, a cohort-only cohort and the typed refusals ---------------------------------------------
{
 const canonicalSql = fs.readFileSync('migrations/staged/prediction-recovery-canonical-owner.sql', 'utf8');
 const cidA = 'pr_' + 'a'.repeat(24), cidB = 'pr_' + 'b'.repeat(24), H64 = 'c'.repeat(64), iso = '2026-12-15T10:00:00.000Z', exp = '2026-12-16T10:00:00.000Z', cancelledAt = '2026-12-15T11:00:00.000Z';
 let legacyFile = null;
 const familyRows = (file, o = {}) => {
  if(!/PRIMARY KEY \(cohort_id, canonical_film_id\)/.test(sql(file, "SELECT sql FROM sqlite_master WHERE name='prediction_recovery_intent'")[0].sql)) sql(file, canonicalSql);
  if(file === legacyFile) for(const {name} of sql(file, "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'prediction_recovery%_open'")) sql(file, 'DROP TRIGGER ' + name);
  sql(file, "INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at,cancelled_at) VALUES ('" + cidA + "','" + 'k'.repeat(20) + "','" + H64 + "','" + H64 + "','prediction_only',2,'active','" + iso + "','" + exp + "',NULL)" + (o.skipCohortB ? '' : ",('" + cidB + "','" + 'j'.repeat(20) + "','" + H64 + "','" + H64 + "','prediction_only',1,'active','" + iso + "','" + exp + "',NULL)"));
  if(!o.skipCohortB) sql(file, "UPDATE prediction_recovery_cohort SET state='cancelled', cancelled_at='" + cancelledAt + "' WHERE cohort_id='" + cidB + "'");
  const intentRow = (film, key, token) => "('" + cidA + "','" + film + "'," + (key ? "'" + key + "'" : 'NULL') + ",NULL,NULL,'prediction_only','" + token + "',NULL,'active','" + iso + "','" + exp + "',NULL)";
  const intentRows = [intentRow('film:1', 'tmdb_1', o.token1 || 'tok-1'), ...(o.noFilm3 ? [] : [intentRow('film:3', null, 'tok-3')]), ...(o.extraActive ? [intentRow('film:2', 'tmdb_2', 'tok-2')] : [])];
  sql(file, "INSERT INTO prediction_recovery_intent (cohort_id,canonical_film_id,film_id,tmdb,lid,mode,prediction_token,fingerprint_token,state,created_at,expires_at,closed_at) VALUES " + intentRows.join(','));
  if(o.extraCohort) sql(file, "INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at,cancelled_at) VALUES ('pr_" + 'f'.repeat(24) + "','" + 'x'.repeat(20) + "','" + H64 + "','" + H64 + "','prediction_only',1,'active','" + iso + "','" + exp + "',NULL)");
  for(let i = 0; i < 3 + (o.extraCohort ? 1 : 0); i++) sql(file, 'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
 };
 const legacyR = legacyWorld();
 for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){ const fp = legacyR.fingerprintOf(id, label); legacyR.writeFingerprintRow(id, fp); legacyR.writePointer(id, legacyR.predictionOf(id, fp), fp); }
 legacyFile = legacyR.file;
 familyRows(legacyR.file);
 const world = relationalWorld(file => {
  sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:3',1,'Film 3','" + T + "')");
  familyRows(file);
 });
 const c2 = {...ctx, legacyDb: legacyR.db, readObject: legacyR.readObject, relationalDb: world.db, repo: world.repo};
 const rev2 = await OP.runOfflineCycle(c2);
 assert.equal(rev2.review && rev2.review.ok, true, 'review: ' + JSON.stringify({problem: rev2.problem, control: rev2.control}));
 assert.deepEqual(rev2.control && rev2.control.controlOnly, ['film:3'], 'the canonical-only recovery Film is a control-only member');
 const done2 = await OP.runOfflineCycle({...c2, operation: rev2.review.operation, commit: true, consume: true});
 assert.equal(done2.consume && done2.consume.status, 'acknowledged_to_watermark', JSON.stringify({phase: done2.phase, problem: done2.problem, detail: done2.detail, stopped: done2.filmId, consume: done2.consume, control: done2.control}));
 assert.equal(sql(world.file, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:3'")[0].n, 0, 'no prediction is invented for the recovery-only Film');
 assert.equal(sql(world.file, "SELECT COUNT(*) n FROM film_prediction_shadow_artifact WHERE film_id='film:3'")[0].n, 1, 'the recovery-only Film is a baseline witness member');
 assert.equal(sql(world.file, 'SELECT COUNT(*) n FROM prediction_recovery_intent')[0].n, 2, 'the operator wrote nothing into the recovery family');

 // negative baselines: a missing or mismatched destination row, a missing cohort-only cohort, a missing canonical-only intent and an unexpected active intent under an absence proof never mint a receipt or an acknowledgement
 for(const [label, opts] of [['missing cohort-only cohort', {skipCohortB: true}], ['mismatched destination intent', {token1: 'tok-other'}], ['missing canonical-only intent', {noFilm3: true}], ['unexpected active intent', {extraActive: true}]]){
  const bad = relationalWorld(file => {
   sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:3',1,'Film 3','" + T + "')");
   familyRows(file, opts);
  });
  const cb = {...c2, relationalDb: bad.db, repo: bad.repo};
  const r = await OP.runOfflineCycle(cb);
  const d = r.review && r.review.ok ? await OP.runOfflineCycle({...cb, operation: r.review.operation, commit: true, consume: true}) : r;
  assert.ok(d.problem, label + ' is refused: ' + JSON.stringify({phase: d.phase, consume: d.consume && d.consume.status}));
  assert.equal(d.receipt ?? null, null, label + ': no receipt');
  assert.equal(sql(bad.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0, label + ': no acknowledgement');
 }
 // initial-ack race: a cohort-only change lands AFTER the baseline proof and BEFORE the initial acknowledgement transaction: the guard fails, no receipt and no acknowledgement exist; a restart under a new valid proof succeeds
 {
  const cidC = 'pr_' + 'f'.repeat(24);
  const addCohort = file => {
   sql(file, "INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at,cancelled_at) VALUES ('" + cidC + "','" + 'x'.repeat(20) + "','" + H64 + "','" + H64 + "','prediction_only',1,'active','" + iso + "','" + exp + "',NULL)");
   sql(file, 'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
  };
  const w = relationalWorld(file => { sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:3',1,'Film 3','" + T + "')"); familyRows(file); });
  const lw = legacyWorld();
  for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){ const fp = lw.fingerprintOf(id, label); lw.writeFingerprintRow(id, fp); lw.writePointer(id, lw.predictionOf(id, fp), fp); }
  legacyFile = lw.file; familyRows(lw.file);
  const base = {...ctx, legacyDb: lw.db, readObject: lw.readObject, relationalDb: w.db, repo: w.repo};
  const rv = await OP.runOfflineCycle(base);
  assert.equal(rv.review && rv.review.ok, true, JSON.stringify({problem: rv.problem}));
  let raced = false;
  const racing = {...w.repo, recoveryRevisionFence: revision => { const fence = w.repo.recoveryRevisionFence(revision); if(!raced){ raced = true; addCohort(w.file); } return fence; }};
  const lost = await OP.runOfflineCycle({...base, repo: racing, operation: rv.review.operation, commit: true, consume: true});
  assert.equal(raced, true, 'the cohort-only change landed between the proof and the initial ack');
  assert.notEqual(lost.consume && lost.consume.status, 'acknowledged_to_watermark');
  assert.equal(sql(w.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0, 'no acknowledgement');
  // restart: with the destination ahead of the pinned baseline the pass is refused (a larger revision alone proves no history)
  const ahead = await OP.runOfflineCycle({...base, operation: rv.review.operation, commit: true, consume: true});
  assert.ok(ahead.problem, 'a destination ahead of the pinned baseline is refused');
  assert.equal(sql(w.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0);
  // restart under a NEW valid proof: a snapshot whose pinned baseline already contains the extra cohort is reviewed, imported and acknowledged
  const w2 = relationalWorld(file => { sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:3',1,'Film 3','" + T + "')"); familyRows(file, {extraCohort: true}); });
  const lw2 = legacyWorld();
  for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){ const fp = lw2.fingerprintOf(id, label); lw2.writeFingerprintRow(id, fp); lw2.writePointer(id, lw2.predictionOf(id, fp), fp); }
  legacyFile = lw2.file; familyRows(lw2.file, {extraCohort: true});
  const base2 = {...ctx, legacyDb: lw2.db, readObject: lw2.readObject, relationalDb: w2.db, repo: w2.repo};
  const again = await OP.runOfflineCycle(base2);
  assert.equal(again.review && again.review.ok, true, JSON.stringify({problem: again.problem, control: again.control}));
  const ok = await OP.runOfflineCycle({...base2, operation: again.review.operation, commit: true, consume: true});
  assert.equal(ok.consume && ok.consume.status, 'acknowledged_to_watermark', JSON.stringify({phase: ok.phase, problem: ok.problem, detail: ok.detail, control: ok.control}));
 }
}

// ---- G4-A journal consumer with the REAL #1632 producer: confirm, cancel, zero-active cancel, another active cohort, replay, mismatch, revision race, rollback ---------------------------------------------------------
{
 const Intent = await import('../src/prediction-recovery-intent.js');
 const world = relationalWorld(file => {
  sql(file, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1");
  sql(file, "UPDATE film_person_baseline SET state='verified' WHERE id=1");
  sql(file, "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
  sql(file, "UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
  for(const n of [7, 8, 9]){
   sql(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:" + n + "',1,'tmdb:" + n + "','Orig " + n + "','" + T + "')");
   sql(file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:" + n + "','tmdb','" + n + "',1,0,NULL)");
   // the producer reserves a recovery intent only for a live legacy pointer whose token is the intent's token
   sql(file, "INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_" + n + "',3,'ph','fh',1,2,3.5,'k" + n + "','" + String(n).repeat(64).slice(0, 64) + "','" + T + "','{\"generatedAt\":\"2026-11-02T10:00:00.000Z\",\"fingerprintHash\":\"fh\",\"tasteProfileHash\":\"ph\"}')");
  }
 });
 const env = {DB: world.db, PREDICTION_DB_REQUIRED: 'on'};
 const res = key => /^tmdb_[789]$/.test(key) ? {filmId: 'film:tmdb:' + key.slice(5)} : resolve(key);
 const sp = filmId => /^film:tmdb:[789]$/.test(filmId) ? ['tmdb_' + filmId.slice(10)] : spellingsOf(filmId);
 const local = {...ctx, relationalDb: world.db, repo: world.repo, resolve: res, spellingsOf: sp};
 const rev = await OP.runOfflineCycle(local);
 const base = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true});
 assert.equal(base.consume && base.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: base.problem, detail: base.detail}));
 const consume = () => OP.runOfflineCycle({...local, operation: rev.review.operation, consume: true});
 const family = () => sql(world.file, 'SELECT (SELECT COUNT(*) FROM prediction_recovery_cohort) c, (SELECT COUNT(*) FROM prediction_recovery_intent) i, (SELECT revision FROM prediction_recovery_revision) r')[0];
 const ackOf = () => sql(world.file, 'SELECT applied_seq s, last_commit_id c FROM prediction_shadow_ack')[0];
 const nowMs = Date.parse('2026-12-03T00:00:00.000Z');
 const mk = (n, key, cohort) => ({cohortId: 'pr_' + cohort.repeat(24), scopeHash: 'b'.repeat(64), requestDigest: 'c'.repeat(64), idempotencyKey: key.repeat(20), mode: 'prediction_only', ttlHours: 72, revision: family().r, filmPersonGeneration: 2, films: [{filmId: 'tmdb_' + n, canonicalFilmId: 'film:tmdb:' + n, tmdb: String(n), lid: null, predictionToken: Intent.predictionToken({generatedAt: '2026-11-02T10:00:00.000Z', fingerprintHash: 'fh', tasteProfileHash: 'ph'}), fingerprintToken: null}]});
 // confirm: producer events (cohort birth + intent) are covered in place by the authoritative rows
 await Intent.confirmCohort(env, mk(7, 'k', 'a'), nowMs);
 const before = family();
 const confirmed = await consume();
 assert.equal(confirmed.consume && confirmed.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: confirmed.problem, detail: confirmed.detail, consume: confirmed.consume}));
 assert.deepEqual(family(), before, 'the operator wrote nothing into the recovery family');
 assert.equal(sql(world.file, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:tmdb:7'")[0].n, 0, 'a recovery-only Film receives no invented prediction');
 // replay: the same pass again applies nothing new
 const priorAck = ackOf();
 const replay = await consume();
 assert.equal(replay.consume && replay.consume.status, 'acknowledged_to_watermark');
 assert.deepEqual([family(), ackOf()], [before, priorAck], 'replay writes nothing and the acknowledgement is unchanged');
 // another still-active cohort OUTSIDE the touched group stays untouched while a second cohort is confirmed
 await Intent.confirmCohort(env, mk(8, 'm', 'b'), nowMs + 1000);
 const second = await consume();
 assert.equal(second.consume && second.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: second.problem, detail: second.detail}));
 assert.equal(sql(world.file, "SELECT state s FROM prediction_recovery_intent WHERE canonical_film_id='film:tmdb:7'")[0].s, 'active', 'the other cohort is still active');
 // zero-active cancellation of a still-active cohort: the producer SETTLES the only active intent of cohort b (a new confirmation of the same Film under a new prediction), then cancels the cohort
 {
  sql(world.file, "UPDATE prediction_pointer SET display_json='{\"generatedAt\":\"2026-12-01T10:00:00.000Z\",\"fingerprintHash\":\"fh\",\"tasteProfileHash\":\"ph\"}' WHERE film_id='tmdb_8'");
  const next = mk(8, 'n', 'c'); next.films[0].predictionToken = Intent.predictionToken({generatedAt: '2026-12-01T10:00:00.000Z', fingerprintHash: 'fh', tasteProfileHash: 'ph'});
  await Intent.confirmCohort(env, next, nowMs + 1500);
  const settled = await consume();
  assert.equal(settled.consume && settled.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: settled.problem, detail: settled.detail}));
  assert.equal(sql(world.file, "SELECT COUNT(*) n FROM prediction_recovery_intent WHERE cohort_id='pr_" + 'b'.repeat(24) + "' AND state='active'")[0].n, 0, 'cohort b has no active intent left');
  await Intent.cancelCohort(env, 'pr_' + 'b'.repeat(24), nowMs + 1700);
  const zeroActive = await consume();
  assert.equal(zeroActive.consume && zeroActive.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: zeroActive.problem, detail: zeroActive.detail}));
 }
 // cancel: the cohort and intent events of the cancellation are covered by the lifecycle that journaled them
 await Intent.cancelCohort(env, 'pr_' + 'a'.repeat(24), nowMs + 2000);
 const cancelled = await consume();
 assert.equal(cancelled.consume && cancelled.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: cancelled.problem, detail: cancelled.detail}));
 // a repeated cancel is a producer replay that writes and journals nothing: the consumer pass stays at the watermark
 await Intent.cancelCohort(env, 'pr_' + 'a'.repeat(24), nowMs + 3000).catch(() => null);
 const zero = await consume();
 assert.equal(zero.consume && zero.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: zero.problem, detail: zero.detail}));
 // cohort-only group (no intent, no plan): still acknowledged only with the recovery witness bound to the ack; a journaled cohort that the family does not hold stops
 {
  const stored = sql(world.file, "SELECT * FROM prediction_recovery_cohort WHERE cohort_id='pr_" + 'b'.repeat(24) + "'")[0];
  const cohortEvent = row => ({family: 'recovery_intent', kind: 'changed', evidence: {cohortId: row.cohort_id, filmId: null, state: 'cohort:' + row.state, tokens: null, row: {scope: 'cohort', cohort_id: row.cohort_id, idempotency_key: row.idempotency_key, scope_hash: row.scope_hash, request_digest: row.request_digest, mode: row.mode, film_count: row.film_count, state: row.state, created_at: row.created_at, expires_at: row.expires_at, cancelled_at: row.cancelled_at}}});
  await commit(world.db, {commitId: 'p18:recovery:' + (family().r + 1), stream: 'recovery', events: [cohortEvent(stored)]});
  const only = await consume();
  assert.equal(only.consume && only.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: only.problem, detail: only.detail, consume: only.consume}));
  // a REAL mutation between the coverage read and the acknowledgement batch (a legal later cancellation of the cohort being proven): the guard fails and the whole batch rolls back
  {
   await Intent.confirmCohort(env, mk(9, 'p', 'd'), nowMs + 1800);
   const priorAck2 = ackOf(), priorFamily = family();
   let mutated = false;
   const racing = {...world.repo, recoveryWitnessStatements: observed => {
    const statements = world.repo.recoveryWitnessStatements(observed);
    if(!mutated){ mutated = true; sql(world.file, "UPDATE prediction_recovery_cohort SET state='cancelled', cancelled_at='2026-12-03T00:00:05.000Z' WHERE cohort_id='pr_" + 'd'.repeat(24) + "'"); }
    return statements;
   }};
   const lost = await OP.runOfflineCycle({...local, repo: racing, operation: rev.review.operation, consume: true});
   assert.equal(mutated, true, 'the mutation happened between the coverage read and the ack batch');
   assert.notEqual(lost.consume && lost.consume.status, 'acknowledged_to_watermark', 'a family that moved after the read is never acknowledged');
   assert.deepEqual(ackOf(), priorAck2, 'the acknowledgement did not move');
   assert.equal(sql(world.file, "SELECT COUNT(*) n FROM prediction_recovery_cohort")[0].n, priorFamily.c, 'nothing else was written');
   // the cancellation is a real producer-side lifecycle the journal does not hold yet: the family stays unacknowledged (never proven by a larger revision alone)
   const still = await consume();
   assert.notEqual(still.consume && still.consume.status, 'acknowledged_to_watermark', 'an unjournaled lifecycle is not proven');
  }
  // revision race: the family moved with NO journaled commit (not a legal producer path): the coverage vector refuses to reach the watermark
  const before2 = ackOf();
  sql(world.file, 'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
  const raced = await consume();
  assert.notEqual(raced.consume && raced.consume.status, 'acknowledged_to_watermark', 'an unjournaled revision move is never acknowledged');
  assert.deepEqual(ackOf(), before2, 'the acknowledgement does not move');

  const ghost = {...stored, cohort_id: 'pr_' + 'e'.repeat(24)};
  await commit(world.db, {commitId: 'p18:recovery:' + (family().r + 1), stream: 'recovery', events: [cohortEvent(ghost)]});
  const refused = await consume();
  assert.notEqual(refused.consume && refused.consume.status, 'acknowledged_to_watermark', 'a journaled cohort the authoritative family lacks is never acknowledged');
  // the stored revision no longer matches the journal (the ghost commit advanced it): this block ends the world's recovery stream
 }
}
{
  // First inventoried Film is P4 unavailable (the payload's fingerprintPromptVersion stamp is invalid). Commit continues the corpus: classified no-write, second Film imported.
  const legacyU = legacyWorld();
  for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){
    const fp = legacyU.fingerprintOf(id, label);
    legacyU.writeFingerprintRow(id, fp);
    legacyU.writePointer(id, legacyU.predictionOf(id, fp, id === 'tmdb_1' ? {set: {fingerprintPromptVersion: 0}} : {}), fp);
  }
  const relU = relationalWorld();
  const local = {legacyDb: legacyU.db, relationalDb: relU.db, repo: relU.repo, readObject: legacyU.readObject, resolve, spellingsOf, compatibility, assess, mappingDigest: MAPPING, readMappingDigest, journalLimits: limits, now: () => T};
  const rev = await OP.runOfflineCycle(local);
  assert.equal(rev.review.ok, true, JSON.stringify(rev.review));
  assert.equal(rev.review.counts.films, 2);
  assert.equal(rev.review.counts.unavailable, 1);
  const committed = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true});
  assert.ok(!committed.problem, JSON.stringify({phase: committed.phase, problem: committed.problem, detail: committed.detail, costs: committed.costs && committed.costs.import}));
  assert.equal(committed.phase, 'consume');
  assert.equal(committed.consume && committed.consume.status, 'acknowledged_to_watermark');
  assert.deepEqual(committed.films, ['film:1', 'film:2']);
  const absent = committed.artifact.find(row => row.filmId === 'film:1');
  const present = committed.artifact.find(row => row.filmId === 'film:2');
  assert.equal(absent.state, 'absent');
  assert.equal(present.state, 'present');
  assert.equal(committed.costs.import.planned, 2);
  assert.equal(committed.costs.import.committed, 1);
  assert.equal(committed.costs.import.refused, 1);
  assert.equal(sql(relU.file, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:1'")[0].n, 0);
  assert.equal(sql(relU.file, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:2'")[0].n, 1);
  console.log('PROOF --commit continues after first Film P4 unavailable: ' + JSON.stringify({phase: committed.phase, problem: committed.problem, films: committed.films, artifact: committed.artifact.map(row => ({filmId: row.filmId, state: row.state})), import: committed.costs.import, pointers: {film1: sql(relU.file, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:1'")[0].n, film2: sql(relU.file, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:2'")[0].n}}));
}
{
  // Every other plan refusal still fail-closes the corpus. filmId and detail are on the write-path JSON.
  const legacyF = legacyWorld();
  for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){
    const fp = legacyF.fingerprintOf(id, label);
    legacyF.writeFingerprintRow(id, fp);
    legacyF.writePointer(id, legacyF.predictionOf(id, fp), fp);
  }
  const relF = relationalWorld();
  const baseRepo = relF.repo;
  const repo = {...baseRepo, planHistoricalImport: async input => {
    if(input.filmId === 'film:1') return {ok: false, refusal: 'chosen_not_importable', detail: 'forced_other_refusal'};
    return baseRepo.planHistoricalImport(input);
  }};
  const local = {legacyDb: legacyF.db, relationalDb: relF.db, repo, readObject: legacyF.readObject, resolve, spellingsOf, compatibility, assess, mappingDigest: MAPPING, readMappingDigest, journalLimits: limits, now: () => T};
  const rev = await OP.runOfflineCycle(local);
  assert.equal(rev.review.ok, true, JSON.stringify(rev.review));
  const stopped = await OP.runOfflineCycle({...local, operation: rev.review.operation, commit: true, consume: true});
  assert.equal(stopped.problem, 'chosen_not_importable', JSON.stringify({phase: stopped.phase, problem: stopped.problem, filmId: stopped.filmId, detail: stopped.detail}));
  assert.equal(stopped.filmId, 'film:1');
  assert.equal(stopped.detail, 'forced_other_refusal');
  assert.equal(stopped.wrote, false);
  assert.equal(sql(relF.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
  assert.equal(sql(relF.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0);
}
console.log('prediction-shadow-operator: ok');

{
 // AIR-1103: baseline, then a journaled legacy writer change, then a supplement. The supplement refuses before any write, the baseline artifact still matches and the catch-up applies the change.
 const legacyS = legacyWorld(), relS = relationalWorld();
 for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){
  const fp = legacyS.fingerprintOf(id, label);
  legacyS.writeFingerprintRow(id, fp);
  legacyS.writePointer(id, legacyS.predictionOf(id, fp), fp);
 }
 const local = {legacyDb: legacyS.db, relationalDb: relS.db, repo: relS.repo, readObject: legacyS.readObject, resolve, spellingsOf, compatibility, assess, mappingDigest: MAPPING, readMappingDigest, journalLimits: limits, now: () => T};
 const operation = (await OP.runOfflineCycle(local)).review.operation;
 const items = await OP.collectItems({db: legacyS.db, readObject: legacyS.readObject, resolve, spellingsOf, compatibility, pin: {identity: await L.readInventoryIdentity(legacyS.db), mappingDigest: MAPPING, readMappingDigest, comparison: compatibility.pin}});
 const first = await OP.runOfflineCycle({...local, operation, commit: true, consume: true});
 assert.equal(first.consume && first.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: first.problem, detail: first.detail}));
 const snapshot = () => JSON.stringify(['prediction_shadow_ack', 'film_prediction_shadow_artifact', 'film_prediction_pointer', 'film_prediction_fingerprint_generation'].map(table => sql(relS.file, 'SELECT * FROM ' + table + ' ORDER BY 1, 2')));
 const row = sql(legacyS.file, "SELECT fingerprint_hash h, generated_at g FROM prediction_fingerprint WHERE film_id='tmdb_1'")[0];
 const change = commitId => commit(relS.db, {commitId, events: [fpEvent('film:1', 'tmdb_1', row.h, row.g, '2026-12-15T12:00:00.000Z')]});

 // a change that lands while the supplement runs: the witness is not restated
 const before = sql(relS.file, 'SELECT * FROM film_prediction_shadow_artifact ORDER BY film_id');
 let injected = false;
 const during = await OP.runOfflineCycle({...local, operation, commit: true, supplement: true, onCheckpoint: () => {}, progress: null,
  repo: {...relS.repo, readDurableDigests: async films => { if(!injected){ injected = true; await change('p18:main:supplement-1'); } return relS.repo.readDurableDigests(films); }}});
 assert.equal(during.problem, 'supplement_journal_pending', JSON.stringify({problem: during.problem}));
 assert.deepEqual(sql(relS.file, 'SELECT * FROM film_prediction_shadow_artifact ORDER BY film_id'), before);

 // a change already pending at the start: nothing at all is written
 const held = snapshot();
 const refused = await OP.runOfflineCycle({...local, operation, commit: true, supplement: true});
 assert.equal(refused.problem, 'supplement_journal_pending');
 assert.equal(refused.family, 'fingerprint');
 assert.equal(refused.wrote, false);
 assert.equal(snapshot(), held);

 const caught = await OP.runOfflineCycle({...local, operation, consume: true, snapshotItems: items});
 assert.equal(caught.consume && caught.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: caught.problem, detail: caught.detail}));
 assert.equal(sql(relS.file, "SELECT invalidated_at a FROM film_prediction_fingerprint_generation WHERE film_id='film:1'")[0].a, '2026-12-15T12:00:00.000Z');

 // the journal is consumed, but an advanced witness row still refuses the supplement before any write
 const advanced = snapshot();
 const late = await OP.runOfflineCycle({...local, operation, commit: true, supplement: true});
 assert.equal(late.problem, 'snapshot_artifact_mismatch', JSON.stringify({problem: late.problem}));
 assert.equal(late.reason, 'advanced_witness_row');
 assert.equal(late.wrote, false);
 assert.equal(snapshot(), advanced);
}

{
 // AIR-1104: baseline, then a legacy writer replaces a prediction. --absorb-journal re-reads the source and moves the acknowledgement; the journal then closes with nothing left to apply.
 const legacyA = legacyWorld(), relA = relationalWorld();
 const fps = {};
 for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){
  const fp = fps[id] = legacyA.fingerprintOf(id, label);
  legacyA.writeFingerprintRow(id, fp);
  legacyA.writePointer(id, legacyA.predictionOf(id, fp), fp);
 }
 const local = {legacyDb: legacyA.db, relationalDb: relA.db, repo: relA.repo, readObject: legacyA.readObject, resolve, spellingsOf, compatibility, assess, mappingDigest: MAPPING, readMappingDigest, journalLimits: limits, now: () => T};
 const operation = (await OP.runOfflineCycle(local)).review.operation;
 const first = await OP.runOfflineCycle({...local, operation, commit: true, consume: true});
 assert.equal(first.consume && first.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: first.problem, detail: first.detail}));
 const ack = () => sql(relA.file, 'SELECT * FROM prediction_shadow_ack')[0];
 const pointer = () => sql(relA.file, "SELECT version_id v FROM film_prediction_pointer WHERE film_id='film:1'")[0].v;
 const before = ack(), oldVersion = pointer();

 sql(legacyA.file, "DELETE FROM prediction_pointer WHERE film_id='tmdb_1'");
 legacyA.writePointer('tmdb_1', legacyA.predictionOf('tmdb_1', fps.tmdb_1, {set: {predictedRating: 4.5, generatedAt: '2026-12-10T10:00:00.000Z'}}), fps.tmdb_1);
 const row = sql(legacyA.file, "SELECT fingerprint_hash h, generated_at g FROM prediction_fingerprint WHERE film_id='tmdb_1'")[0];
 const pointerRow = sql(legacyA.file, "SELECT film_id, fingerprint_hash, content_sha256, r2_key FROM prediction_pointer WHERE film_id='tmdb_1'")[0];
 await commit(relA.db, {commitId: 'p18:main:absorb-1', events: [fpEvent('film:1', 'tmdb_1', row.h, row.g, null), {family: 'pointer', kind: 'changed', evidence: {filmId: 'tmdb_1', binding: {tasteProfileVersion: 3, tasteProfileHash: PROFILE, fingerprintHash: pointerRow.fingerprint_hash, contentSha256: pointerRow.content_sha256}, row: pointerRow}}]});
 const review = await OP.runOfflineCycle(local);
 const next = review.review.operation;
 assert.equal(review.problem, 'binding_mismatch');
 assert.equal((await OP.runOfflineCycle({...local, operation: next, commit: true, supplement: true})).problem, 'supplement_journal_pending');
 assert.equal((await OP.runOfflineCycle({...local, operation: next, commit: true, absorbJournal: true})).problem, 'absorb_requires_supplement');

 const done = await OP.runOfflineCycle({...local, operation: next, commit: true, supplement: true, absorbJournal: true});
 assert.equal(done.phase, 'supplemented', JSON.stringify({problem: done.problem, detail: done.detail}));
 assert.notEqual(pointer(), oldVersion, 'the replaced prediction is current in shadow');
 const after = ack();
 assert.equal(after.applied_seq, sql(relA.file, 'SELECT MAX(seq) s FROM prediction_change_journal')[0].s);
 assert.equal(after.binding_digest, before.binding_digest);
 assert.equal(after.baseline_receipt, before.baseline_receipt);
 assert.equal(after.applied_main, before.applied_main + 1);

 const again = await OP.runOfflineCycle({...local, operation: next, commit: true, supplement: true, absorbJournal: true});
 assert.equal(again.phase, 'supplemented');
 assert.equal(again.wrote, false);
 assert.deepEqual(ack(), after);
 // the original operation resumes from the absorbed position
 const resumed = await SB.consumeJournal({db: relA.db, ledger: OP.ackLedger(relA.db), apply: async () => [], operation, now: () => T});
 assert.equal(resumed.status, 'acknowledged_to_watermark', resumed.status);
 console.log('prediction-shadow-operator: absorb ok');

 // AIR-891: the P11 closure operator on the same acknowledged world. An empty commit after the baseline is acknowledged without a corpus pass; the fence refuses anything that moved; verify and reopen read back.
 const dbA = relA.db, seq = () => sql(relA.file, 'SELECT MAX(seq) s FROM prediction_change_journal')[0].s;
 const cutover = (...argv) => CUT.runCutover({args: CUT.parseArgs([...argv, '--target', 'iptv']), db: dbA, now: () => Date.parse(T)});
 assert.equal((await CUT.runCutover({args: CUT.parseArgs([]), db: null})).kind, 'inert');
 await assert.rejects(() => cutover('--fence', '--epoch', '0', '--journal-head', String(seq())), /go_required/);
 assert.deepEqual((await cutover('--status')).fenceBlockers, []);
 for(const bad of ['', ' ', '-1', '1e1', undefined]) assert.throws(() => CUT.parseArgs(['--fence', '--epoch', ...(bad === undefined ? [] : [bad])]), /argument_invalid/);
 const env = {D1_BACKFILL_ACCOUNT_ID: 'a'.repeat(32), D1_BACKFILL_API_TOKEN: 't'.repeat(40), D1_BACKFILL_DATABASE_ID: '00000000-0000-0000-0000-000000000000'};
 assert.throws(() => CUT.productionTarget(env), /target_mismatch/);
 assert.equal(CUT.productionTarget({...env, D1_BACKFILL_DATABASE_ID: CUT.PRODUCTION_DATABASE_ID}).databaseId, CUT.PRODUCTION_DATABASE_ID);
 // a stream counter ahead of the acknowledged vector with the same journal head. The counters are one-way, so both cases run on copies of the database.
 const copyDb = name => { const file = relA.file + '.' + name; fs.copyFileSync(relA.file, file); return {file, db: d1Standin(file)}; };
 const BUMP = 'UPDATE prediction_aux_authority SET generation=generation+1';
 const fenceOn = (db, nowMs = Date.parse(T)) => CUT.runCutover({args: CUT.parseArgs(['--fence', '--target', 'iptv', '--confirm', 'fence', '--epoch', '0', '--journal-head', String(seq())]), db, now: () => nowMs});
 const ahead = copyDb('ahead');
 sql(ahead.file, BUMP);
 assert.deepEqual((await fenceOn(ahead.db)).blockers, ['counters_past_acknowledgement']);
 // the same move between the preflight and the batch: the batch's own guard rolls it back
 const late = copyDb('late');
 let bumping = false;
 await assert.rejects(() => fenceOn({prepare: s => { bumping ||= s.includes('fence_epoch=fence_epoch+1'); return late.db.prepare(s); }, batch: async statements => { if(bumping) sql(late.file, BUMP); return late.db.batch(statements); }}));
 assert.ok(bumping);
 assert.equal((await MC.readControl(late.db)).state, 'open');
 const attempt = (nowMs = Date.parse(T), stageRows = 0) => CUT.runCutover({args: CUT.parseArgs(['--fence', '--target', 'iptv', '--confirm', 'fence', '--epoch', '0', '--journal-head', String(seq()), '--stage-rows', String(stageRows)]), db: dbA, now: () => nowMs});
 assert.deepEqual((await attempt(Date.parse(T), 1)).blockers, ['stage_count_differs']);
 sql(relA.file, "INSERT OR REPLACE INTO prediction_lease(name,token,expires_at,document_json) VALUES ('runner','t'," + (Date.parse(T) + 1000) + ",'{}')");
 assert.deepEqual((await attempt()).blockers, ['live_lease']);
 sql(relA.file, "DELETE FROM prediction_lease WHERE name='runner'");
 assert.equal((await MC.readControl(dbA)).state, 'open');
 await commit(dbA, {commitId: 'p18:main:lease-1', events: []});
 assert.deepEqual((await cutover('--status')).fenceBlockers, ['unacknowledged_commit_markers']);
 const early = await cutover('--fence', '--confirm', 'fence', '--epoch', '0', '--journal-head', String(seq()));
 assert.equal(early.problem, 'fence_refused');
 assert.equal(early.wrote, false);
 const moved = await cutover('--advance-markers', '--confirm', 'ack-advance');
 assert.equal(moved.wrote, true);
 assert.equal(ack().applied_seq, seq());
 assert.equal(ack().binding_digest, before.binding_digest);
 assert.equal((await cutover('--advance-markers', '--confirm', 'ack-advance')).wrote, false);

 // a commit that lands between the preflight and the batch rolls the whole fence back
 const head = seq();
 let raced = false;
 let fencing = false;
 const racing = {prepare: s => { fencing ||= s.includes('fence_epoch=fence_epoch+1'); return dbA.prepare(s); }, batch: async statements => { if(fencing && !raced){ raced = true; await commit(dbA, {commitId: 'p18:main:race-1', events: []}); } return dbA.batch(statements); }};
 await assert.rejects(() => CUT.runCutover({args: CUT.parseArgs(['--fence', '--target', 'iptv', '--confirm', 'fence', '--epoch', '0', '--journal-head', String(head)]), db: racing, now: () => Date.parse(T)}));
 assert.ok(raced);
 assert.equal((await MC.readControl(dbA)).state, 'open');
 await cutover('--advance-markers', '--confirm', 'ack-advance');

 const fenced = await cutover('--fence', '--confirm', 'fence', '--epoch', '0', '--journal-head', String(seq()));
 assert.equal(fenced.wrote, true, JSON.stringify(fenced.blockers));
 assert.equal(fenced.fenceEpoch, 1);
 assert.deepEqual((await cutover('--verify', '--epoch', '1')).problems, []);
 // the recorded flip blocker, pinned on the real schema: under a fence the film.id repository's own first guard refuses
 await assert.rejects(() => dbA.batch([MC.writerGuardStatement(true)].map(([s, p]) => dbA.prepare(s).bind(...p))));
 await assert.rejects(() => requireAuxD1(dbA, {DB: dbA, PREDICTION_DB_REQUIRED: 'on'}), /prediction_aux/);

 await assert.rejects(() => cutover('--reopen', '--confirm', 'reopen', '--epoch', '0'));
 // reopen reads nothing before its batch; a readback that fails after it says that the write may have landed
 let wrote = false;
 const blind = {prepare: s => { if(!wrote && /^\s*SELECT/.test(s) && !s.includes('prediction_domain_cas')) throw new Error('read before the batch'); if(wrote) throw new Error('readback down'); return dbA.prepare(s); }, batch: async statements => { const out = await dbA.batch(statements); wrote = true; return out; }};
 await assert.rejects(() => CUT.runCutover({args: CUT.parseArgs(['--reopen', '--target', 'iptv', '--confirm', 'reopen', '--epoch', '1']), db: blind}), /write_may_have_landed/);
 const open = await cutover('--status');
 assert.equal(open.control.state, 'open');
 assert.deepEqual(open.control.modes, {main: 'd1', aux: 'd1'});
 assert.equal(open.control.fenceEpoch, 2);
 // a later empty commit is still acknowledged after the reopen, and a typed event is not
 await commit(dbA, {commitId: 'p18:main:after-reopen', events: []});
 assert.equal((await cutover('--advance-markers', '--confirm', 'ack-advance')).wrote, true);
 await commit(dbA, {commitId: 'p18:main:event-1', events: [fpEvent('film:1', 'tmdb_1', row.h, row.g, null)]});
 await assert.rejects(() => cutover('--advance-markers', '--confirm', 'ack-advance'), /unabsorbed_events/);
 assert.deepEqual((await cutover('--status')).fenceBlockers, ['unabsorbed_events']);
 console.log('prediction-shadow-operator: P11 closure operator ok');
}

{
 // AIR-1104 review: everything an absorbing pass cannot restate refuses and leaves the acknowledgement where it was.
 const build = async () => {
  const legacyR = legacyWorld(), relR = relationalWorld(), fps = {};
  for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){
   const fp = fps[id] = legacyR.fingerprintOf(id, label);
   legacyR.writeFingerprintRow(id, fp);
   legacyR.writePointer(id, legacyR.predictionOf(id, fp), fp);
  }
  const local = {legacyDb: legacyR.db, relationalDb: relR.db, repo: relR.repo, readObject: legacyR.readObject, resolve, spellingsOf, compatibility, assess, mappingDigest: MAPPING, readMappingDigest, journalLimits: limits, now: () => T};
  const operation = (await OP.runOfflineCycle(local)).review.operation;
  const first = await OP.runOfflineCycle({...local, operation, commit: true, consume: true});
  assert.equal(first.consume && first.consume.status, 'acknowledged_to_watermark');
  const row = sql(legacyR.file, "SELECT fingerprint_hash h, generated_at g FROM prediction_fingerprint WHERE film_id='tmdb_1'")[0];
  const absorb = async (extra = {}) => {
   const next = (await OP.runOfflineCycle(local)).review.operation;
   return OP.runOfflineCycle({...local, operation: next, commit: true, supplement: true, absorbJournal: true, ...extra});
  };
  return {legacyR, relR, fps, row, absorb, ack: () => JSON.stringify(sql(relR.file, 'SELECT * FROM prediction_shadow_ack'))};
 };
 const refusesWith = async (world, problem, extra) => {
  const held = world.ack();
  const out = await world.absorb(extra);
  assert.equal(out.problem, problem, JSON.stringify({problem: out.problem, detail: out.detail}));
  assert.equal(world.ack(), held, problem + ' must not move the acknowledgement');
  return out;
 };
 {
  const w = await build();
  await commit(w.relR.db, {commitId: 'p18:main:r-stage', events: [stageEvent()]});
  assert.equal((await refusesWith(w, 'absorb_outside_scope')).wrote, false);
 }
 {
  const w = await build();
  await commit(w.relR.db, {commitId: 'p18:main:r-removed', events: [{family: 'pointer', kind: 'removed', evidence: {filmId: 'tmdb_1', binding: {tasteProfileVersion: 3, tasteProfileHash: PROFILE, fingerprintHash: w.row.h, contentSha256: 'c'.repeat(64)}}}]});
  assert.equal((await refusesWith(w, 'absorb_removal_unrepresentable')).wrote, false);
 }
 {
  // invalidated, then gone from the source before the pass: the invalidation is history the shadow cannot read back
  const w = await build();
  await commit(w.relR.db, {commitId: 'p18:main:r-history', events: [fpEvent('film:1', 'tmdb_1', w.row.h, w.row.g, '2026-12-15T12:00:00.000Z')]});
  await refusesWith(w, 'absorb_history_unrepresented');
 }
 {
  const w = await build();
  sql(w.legacyR.file, "DELETE FROM prediction_pointer WHERE film_id='tmdb_1'");
  w.legacyR.writePointer('tmdb_1', w.legacyR.predictionOf('tmdb_1', w.fps.tmdb_1, {set: {fingerprintPromptVersion: 0}}), w.fps.tmdb_1);
  await commit(w.relR.db, {commitId: 'p18:main:r-unavailable', events: [fpEvent('film:1', 'tmdb_1', w.row.h, w.row.g, null)]});
  await refusesWith(w, 'import_unavailable');
 }
 {
  const w = await build();
  await commit(w.relR.db, {commitId: 'p18:main:r-recovery', events: [fpEvent('film:1', 'tmdb_1', w.row.h, w.row.g, null)]});
  const bump = () => sql(w.relR.file, 'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
  // moved during the pass: the final inventory proof refuses
  await refusesWith(w, 'recovery_revision_ahead', {repo: {...w.relR.repo, readDurableDigests: async films => { bump(); return w.relR.repo.readDurableDigests(films); }}});
 }
 {
  // the fixture keeps legacy and shadow in two files, so a moved shadow revision stays moved: a fresh world
  const w = await build();
  await commit(w.relR.db, {commitId: 'p18:main:r-fence', events: [fpEvent('film:1', 'tmdb_1', w.row.h, w.row.g, null)]});
  const bump = () => sql(w.relR.file, 'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
  let reads = 0; // the first witness read is the pre-pass blocker, the second follows the final proof
  // moved after the final proof: only the fence inside the acknowledgement batch can refuse
  await refusesWith(w, 'absorb_ack_refused', {repo: {...w.relR.repo, readArtifactWitness: async passId => { if(++reads === 2) bump(); return w.relR.repo.readArtifactWitness(passId); }}});
  const proof = await w.absorb({repo: {...w.relR.repo, recoveryBaselineProof: async () => ({problem: 'recovery_family_mismatch'})}});
  assert.equal(proof.problem, 'recovery_family_mismatch');
  assert.equal(proof.wrote, false);
 }
 console.log('prediction-shadow-operator: absorb refusals ok');
}

{
 // Supplement exceptions: one Film's refusal is listed and the pass goes on; a lost write outcome, a run of refusals and an absorbed Film still stop.
 const n = 12, keys = Array.from({length: n}, (_, i) => 'tmdb_' + (i + 1));
 const resolveN = key => keys.includes(key) ? {filmId: 'film:' + key.slice(5)} : {fence: 'identity_unproven'};
 const legacyE = legacyWorld();
 const relE = relationalWorld(file => { for(let i = 3; i <= n; i++) sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:" + i + "',1,'Film " + i + "','" + T + "')"); });
 for(const id of keys){
  const fp = legacyE.fingerprintOf(id, 'f' + id);
  legacyE.writeFingerprintRow(id, fp);
  legacyE.writePointer(id, legacyE.predictionOf(id, fp), fp);
 }
 const local = {legacyDb: legacyE.db, relationalDb: relE.db, repo: relE.repo, readObject: legacyE.readObject, resolve: resolveN, spellingsOf: filmId => ['tmdb_' + filmId.slice(5)], compatibility, assess, mappingDigest: MAPPING, readMappingDigest, journalLimits: limits, now: () => T};
 const operation = (await OP.runOfflineCycle(local)).review.operation;
 const first = await OP.runOfflineCycle({...local, operation, commit: true, consume: true});
 assert.equal(first.consume && first.consume.status, 'acknowledged_to_watermark', JSON.stringify({problem: first.problem, detail: first.detail}));
 assert.deepEqual(first.exceptions, []);
 const snapshot = () => JSON.stringify([sql(relE.file, 'SELECT * FROM prediction_shadow_ack'), sql(relE.file, "SELECT * FROM film_prediction_shadow_artifact WHERE film_id='film:2'")]);
 const held = snapshot();
 const run = (over, extra = {}) => OP.runOfflineCycle({...local, operation, commit: true, supplement: true, repo: {...relE.repo, ...over}, ...extra});
 const refusePlan = (films, refusal) => ({planHistoricalImport: async input => films(input.filmId) ? {ok: false, refusal, detail: 'injected'} : relE.repo.planHistoricalImport(input)});

 const one = await run(refusePlan(f => f === 'film:2', 'import_decision_mismatch'));
 assert.equal(one.phase, 'supplemented', JSON.stringify({problem: one.problem, detail: one.detail}));
 assert.deepEqual(one.exceptions, [{filmId: 'film:2', code: 'import_decision_mismatch', detail: 'injected'}]);
 assert.equal(one.films, n - 1, 'the excepted Film has no artifact row');
 assert.equal(snapshot(), held, 'neither the acknowledgement nor the excepted witness row moves');

 let commits = 0;
 const perFilm = await run({commitHistoricalImport: async plan => ++commits === 2 ? {ok: false, refusal: 'pointer_moved', detail: 'injected'} : relE.repo.commitHistoricalImport(plan)}, {importParallel: 1});
 assert.equal(perFilm.phase, 'supplemented', JSON.stringify({problem: perFilm.problem}));
 assert.deepEqual(perFilm.exceptions.map(e => e.code), ['pointer_moved']);

 let drift = 0; // the last durable read is the final readback
 const readback = await run({readDurableDigests: async films => { const out = await relE.repo.readDurableDigests(films); if(++drift === 2) out.set('film:3', 'moved'); return out; }});
 assert.equal(readback.phase, 'supplemented', JSON.stringify({problem: readback.problem}));
 assert.deepEqual(readback.exceptions.map(e => [e.filmId, e.code]), [['film:3', 'import_not_durable']]);

 const unknown = await run({commitHistoricalImport: async () => ({ok: false, refusal: 'unavailable', detail: 'injected'})});
 assert.equal(unknown.problem, 'unavailable', 'an unknown write outcome stops the pass');

 const systemic = await run(refusePlan(() => true, 'payload_too_large'));
 assert.equal(systemic.problem, 'too_many_film_failures', JSON.stringify({problem: systemic.problem}));
 assert.ok(systemic.exceptions.length >= OP.FILM_FAILURES_CONSECUTIVE);
 assert.equal(snapshot(), held);

 // the initial pass of a fresh world stays strict
 const relF = relationalWorld(file => { for(let i = 3; i <= n; i++) sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:" + i + "',1,'Film " + i + "','" + T + "')"); });
 const strictLocal = {...local, relationalDb: relF.db, repo: relF.repo};
 const strictOperation = (await OP.runOfflineCycle(strictLocal)).review.operation;
 const strict = await OP.runOfflineCycle({...strictLocal, operation: strictOperation, commit: true, consume: true, repo: {...relF.repo, planHistoricalImport: async input => input.filmId === 'film:2' ? {ok: false, refusal: 'import_decision_mismatch'} : relF.repo.planHistoricalImport(input)}});
 assert.equal(strict.problem, 'import_decision_mismatch');
 assert.equal(sql(relF.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0);

 // a Film named by an absorbed event is not excepted
 const row = sql(legacyE.file, "SELECT fingerprint_hash h, generated_at g FROM prediction_fingerprint WHERE film_id='tmdb_1'")[0];
 await commit(relE.db, {commitId: 'p18:main:except-named', events: [fpEvent('film:1', 'tmdb_1', row.h, row.g, null)]});
 const ackBefore = snapshot();
 const named = await run(refusePlan(f => f === 'film:1', 'import_decision_mismatch'), {absorbJournal: true});
 assert.equal(named.problem, 'import_decision_mismatch');
 assert.equal(snapshot(), ackBefore);

 // the total limit, and import_unavailable listed without counting
 const tally = OP.failureTally([]);
 for(let i = 0; i < 80; i++) tally.add({code: 'import_unavailable'});
 assert.equal(tally.over, null);
 for(let i = 0; i < OP.FILM_FAILURES_TOTAL; i++){ tally.add({code: 'x'}); tally.ok(); }
 assert.equal(tally.over, null);
 tally.add({code: 'x'});
 assert.match(tally.over, /in total/);
 console.log('prediction-shadow-operator: supplement exceptions ok');
}
