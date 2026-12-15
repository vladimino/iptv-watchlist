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
 const fingerprintOf = (id, label) => {
  const {fingerprintHash: _h, ...content} = fingerprintFixture({label, supported: 10, notApplicable: 2, evidence: true});
  const body = {...content, filmId: id};
  body.fingerprintHash = H({...content, filmId: id});
  return {body, hash: body.fingerprintHash, key: fingerprintKey(id, body.fingerprintHash), digest: H(body), schemaVersion: 1, prompt: 1};
 };
 const featuresJson = (fp, generatedAt) => JSON.stringify({fingerprintHash: fp.hash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, invalidatedAt: null, generatedAt, produced: 'generated', previous: null, plotMechanics: [], moodLabels: [], execution: {}, fields: ['plotMechanics']});
 const writeFingerprintRow = (id, fp) => {
  put(fp.key, fp.body);
  insert('prediction_fingerprint', {film_id: id, fingerprint_hash: fp.hash, schema_version: 1, prompt_version: 1, generated_at: '2026-11-01T10:00:00.000Z', invalidated_at: null, r2_key: fp.key, content_sha256: fp.digest, features_json: featuresJson(fp, '2026-11-01T10:00:00.000Z')});
 };
 const predictionOf = (id, fp) => {
  const payload = {filmId: id, predictedRating: 3.5, probability4Plus: 0.4, confidence: 'medium', generatedAt: '2026-11-02T10:00:00.000Z', tasteProfileVersion: 3, tasteProfileHash: PROFILE, fingerprintHash: fp.hash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 2, runId: 'run-1', trigger: 'scheduled'};
  const digest = H(payload), key = 'enrichment/films/' + encodeURIComponent(id) + '/predictions/' + digest + '.json';
  return {payload, digest, key, at: '2026-11-02T10:00:00.000Z', profile: PROFILE};
 };
 const writePointer = (id, p, fp) => {
  put(p.key, p.payload);
  insert('prediction_pointer', {film_id: id, taste_profile_version: 3, taste_profile_hash: p.profile, fingerprint_hash: fp.hash, fingerprint_schema_version: 1, prediction_prompt_version: 2, predicted_rating: p.payload.predictedRating, r2_key: p.key, content_sha256: p.digest, updated_at: p.at, display_json: JSON.stringify(p.payload)});
 };
 return {file, db, readObject, fingerprintOf, writeFingerprintRow, predictionOf, writePointer};
}

const IDENTITY = {tmdb_1: 'film:1', tmdb_2: 'film:2'};
const resolve = key => IDENTITY[key] ? {filmId: IDENTITY[key]} : {fence: 'identity_unproven'};
const spellingsOf = filmId => Object.entries(IDENTITY).filter(([, f]) => f === filmId).map(([k]) => k);
const domain = vm.runInNewContext(['profile-impact', 'prediction-compatibility', 'fingerprint-compatibility'].map(f => fs.readFileSync('src/domain/' + f + '.js', 'utf8')).join('\n') + '\n;({predictionTransitionCompatibility})', {});
const BASE = JSON.parse(fs.readFileSync('src/enrichment.js', 'utf8').split('\n').find(line => line.startsWith('const FINGERPRINT_SCHEMA_BASE=')).replace('const FINGERPRINT_SCHEMA_BASE=', '').replace(/;\s*$/, ''));
const compatibility = L.ruleCompatibility({evaluate: domain.predictionTransitionCompatibility, registry: [], target: {fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 2}, profile: {version: 3, profileHash: PROFILE, lineage: [{version: 3, profileHash: PROFILE, changeImpact: null}]}, mode: {fingerprint: 'strict', prompt: 'strict', profile: 'strict'}, options: {vocabulary: BASE, digest: () => null}, optionsContract: 'fingerprint-options-v1', evaluatorVersion: 'adr0035-v1', metadataRevision: 'genres-r1', assessorContract: ASSESSOR});

function relationalWorld(){
 const file = migrated();
 sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','" + T + "'),('film:2',1,'Film 2','" + T + "')");
 sql(file, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 sql(file, "UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
 sql(file, "UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
 sql(file, "UPDATE prediction_migration_control SET journal_active=1, main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1), aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1), recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1");
 const db = d1Standin(file);
 const repo = R.createFilmPredictionRepository(db, {now: () => T});
 return {file, db, repo};
}

const STEP = {main: 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1'};
const COUNTER = {main: 'prediction_domain_authority WHERE id=1 AND generation=?'};
let clock = 0;
async function commit(db, {commitId, events, stream = 'main'}){
 const control = await MC.readControl(db);
 const statements = [MC.writerGuardStatement(), MC.commitHeadStatement({commitId, stream, generation: control.counters[stream] + 1, writer: 'ref', committedAt: '2026-12-15T11:' + String(clock++ % 60).padStart(2, '0') + ':00.000Z', events}),
  ['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM ' + COUNTER[stream] + ') WHERE id=1', [control.counters[stream]]],
  [STEP[stream], []], ...MC.eventStatements({commitId, events})];
 return db.batch(statements.map(([s, p]) => db.prepare(s).bind(...p)));
}
const fpEvent = (filmId, key, hash, generatedAt, invalidatedAt) => ({family: 'fingerprint', kind: 'changed', evidence: {filmId, generatedAt, producedBy: 'legacy-writer', binding: {filmId, key, fingerprintHash: hash}, row: {film_id: key, fingerprint_hash: hash, generated_at: generatedAt, invalidated_at: invalidatedAt}}});
const recoveryEvent = filmId => ({family: 'recovery_intent', kind: 'changed', evidence: {cohortId: 'c1', filmId, state: 'open', tokens: ['t']}});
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
const substituted = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true, resume: page.checkpoint, maxPages: 1, loaderLimits: {pageKeys: 1}});
assert.equal(substituted.problem, 'checkpoint_kind', JSON.stringify(substituted));
assert.equal(pointers(), 0, 'a read-only checkpoint cannot resume an import');
assert.equal(ackCount(), 0);

const committed = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true, maxPages: 1, loaderLimits: {pageKeys: 1}});
assert.equal(committed.phase, 'holdpoint', JSON.stringify({problem: committed.problem, costs: committed.costs}));
assert.equal(committed.receipt, null);
assert.equal(ackCount(), 0);
assert.equal(pointers(), 1, 'one page writes one Film and does not certify the corpus');
const finished = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true, loaderLimits: {pageKeys: 1}, resume: committed.checkpoint});
assert.equal(finished.phase, 'consume', JSON.stringify({problem: finished.problem, detail: finished.detail, consume: finished.consume}));
assert.equal(finished.consume.status, 'acknowledged_to_watermark');
assert.equal(pointers(), 2);
assert.equal(ackCount(), 1);
const go = finished.review.go;
assert.equal(go.notAuthorizedByThisTemplate.includes('ENABLE'), true);
const identity = await L.readInventoryIdentity(legacy.db);
const pin = {identity, mappingDigest: MAPPING, readMappingDigest, comparison: compatibility.pin};
const artifact = await OP.collectItems({db: legacy.db, readObject: legacy.readObject, resolve, spellingsOf, compatibility, pin});
assert.equal(finished.artifact.length, 2);
assert.equal(sha256Hex(canonicalJson(artifact.find(item => item.film === 'film:1').holders)), finished.artifact.find(row => row.filmId === 'film:1').digest);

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
await proveStop(recoveryEvent('film:1'), 'unresolved_family');
await proveStop(deletionEvent('film:1'), 'unresolved_family');
await proveStop(stageEvent(), 'outside_scope');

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
 assert.deepEqual(importers.filter(f => f !== 'src/prediction-shadow-operator.js' && !f.startsWith('scripts/test-classification')), [], 'no Worker, runner, route or tool imports the operator');
 assert.ok(!fs.readFileSync('build.mjs', 'utf8').includes('prediction-shadow-operator'));
}
console.log('prediction-shadow-operator: ok');
