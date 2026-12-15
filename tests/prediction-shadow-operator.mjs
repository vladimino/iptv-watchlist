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

const IDENTITY = {tmdb_1: 'film:1'};
const resolve = key => IDENTITY[key] ? {filmId: IDENTITY[key]} : {fence: 'identity_unproven'};
const spellingsOf = filmId => Object.entries(IDENTITY).filter(([, f]) => f === filmId).map(([k]) => k);
const domain = vm.runInNewContext(['profile-impact', 'prediction-compatibility', 'fingerprint-compatibility'].map(f => fs.readFileSync('src/domain/' + f + '.js', 'utf8')).join('\n') + '\n;({predictionTransitionCompatibility})', {});
const BASE = JSON.parse(fs.readFileSync('src/enrichment.js', 'utf8').split('\n').find(line => line.startsWith('const FINGERPRINT_SCHEMA_BASE=')).replace('const FINGERPRINT_SCHEMA_BASE=', '').replace(/;\s*$/, ''));
const compatibility = L.ruleCompatibility({evaluate: domain.predictionTransitionCompatibility, registry: [], target: {fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 2}, profile: {version: 3, profileHash: PROFILE, lineage: [{version: 3, profileHash: PROFILE, changeImpact: null}]}, mode: {fingerprint: 'strict', prompt: 'strict', profile: 'strict'}, options: {vocabulary: BASE, digest: () => null}, optionsContract: 'fingerprint-options-v1', evaluatorVersion: 'adr0035-v1', metadataRevision: 'genres-r1', assessorContract: ASSESSOR});

function relationalWorld(){
 const file = migrated();
 sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','" + T + "')");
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
const fpEvent = filmId => ({family: 'fingerprint', kind: 'changed', evidence: {filmId, generatedAt: '2026-12-15T11:00:00.000Z', producedBy: 'run1', binding: {filmId}, row: {film_id: filmId, note: 'catch-up'}}});
const recoveryEvent = filmId => ({family: 'recovery_intent', kind: 'changed', evidence: {cohortId: 'c1', filmId, state: 'open', tokens: ['t']}});

const legacy = legacyWorld();
const fp = legacy.fingerprintOf('tmdb_1', 'f1');
const pred = legacy.predictionOf('tmdb_1', fp);
legacy.writeFingerprintRow('tmdb_1', fp);
legacy.writePointer('tmdb_1', pred, fp);
const rel = relationalWorld();
const limits = {pageLimit: 50, maxPages: 20};

const ctx = {legacyDb: legacy.db, relationalDb: rel.db, repo: rel.repo, readObject: legacy.readObject, resolve, spellingsOf, compatibility, assess, mappingDigest: MAPPING, journalLimits: limits, now: () => T};

// ---- dry review writes nothing ------------------------------------------------------------------------------------------------------------------------------------------------
const reviewed = await OP.runOfflineCycle(ctx);
assert.equal(reviewed.phase, 'plan');
assert.equal(reviewed.review.ok, true, JSON.stringify(reviewed.review));
assert.equal(reviewed.baseline.problem, null);
assert.equal(reviewed.review.counts.unaccounted, 0);
assert.equal(reviewed.review.counts.inventoried, reviewed.review.counts.recorded);
assert.equal(reviewed.plan.ok, true, JSON.stringify(reviewed.plan));
assert.equal(reviewed.plan.accounting.planned, 1);
assert.equal(reviewed.plan.recoveryClaimable, false);
assert.equal(sql(rel.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0, 'a review does not write');
assert.equal(sql(rel.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0);
const go = reviewed.review.go;
assert.equal(go.names.bindingDigest, reviewed.review.operation.digest);
assert.equal(go.names.receiptDigest, reviewed.review.receipt.digest);
assert.ok(go.livePreflightStillRequired.length >= 4);
assert.equal(go.notAuthorizedByThisTemplate.includes('ENABLE'), true);
assert.equal(SB.verifyOperation(reviewed.review.operation).digest, go.names.bindingDigest);

// a second review under the same pin is the same operation
const again = await OP.runOfflineCycle(ctx);
assert.equal(again.review.operation.digest, reviewed.review.operation.digest, 'the binding is reproducible');

// unbalanced counts never become an operation
assert.equal(OP.reviewBaseline({control: await MC.readControl(rel.db), sourcePin: reviewed.sourcePin, baseline: {problem: 'loader_coverage_unproven'}, limits}).ok, false);

// ---- commit, then the initial acknowledgement at the activation point --------------------------------------------------------------------------------------------------------
const committed = await OP.runOfflineCycle({...ctx, commit: true, consume: true});
assert.equal(committed.phase, 'consume', JSON.stringify({plan: committed.plan, commit: committed.commit, consume: committed.consume && {status: committed.consume.status, report: committed.consume.report}}));
assert.equal(committed.commit.accounting.committed, 1);
assert.equal(committed.consume.status, 'acknowledged_to_watermark');
assert.equal(committed.consume.cutoverReady, false);
assert.equal(committed.consume.ack.lastCommitId, null, 'the first acknowledgement is the activation point');
assert.equal(sql(rel.file, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:1' AND state='present'")[0].n, 1);
const ack1 = sql(rel.file, 'SELECT binding_digest b, baseline_receipt r, applied_seq s FROM prediction_shadow_ack')[0];
assert.equal(ack1.b, go.names.bindingDigest);
assert.equal(ack1.r, go.names.receiptDigest);

// exact replay: a second cycle writes no new shadow row and keeps the same ack
const pointers = sql(rel.file, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n;
const replayed = await OP.runOfflineCycle({...ctx, commit: true, consume: true});
assert.equal(replayed.commit.accounting.replay, 1);
assert.equal(replayed.commit.accounting.committed, 0);
assert.equal(sql(rel.file, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n, pointers, 'replay does not regenerate rows');
assert.equal(replayed.consume.status, 'acknowledged_to_watermark');
assert.equal(sql(rel.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 1);

// ---- incremental catch-up: a validated journal group is replanned (replay) and acknowledged ---------------------------------------------------
await commit(rel.db, {commitId: 'catch-1', events: [fpEvent('film:1')]});
const pinned = {operation: reviewed.review.operation, receipt: reviewed.review.receipt};
const caught = await OP.runOfflineCycle({...ctx, ...pinned, commit: true, consume: true});
assert.equal(caught.consume.status, 'acknowledged_to_watermark');
assert.equal(caught.consume.ack.lastCommitId, 'catch-1');
assert.equal(sql(rel.file, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n, pointers, 'the catch-up replay adds no row');

// a blocked replan stops before the acknowledgement moves
await commit(rel.db, {commitId: 'catch-2', events: [fpEvent('film:1')]});
const before = sql(rel.file, 'SELECT applied_seq s, last_commit_id c FROM prediction_shadow_ack')[0];
await assert.rejects(() => OP.runOfflineCycle({...ctx, ...pinned, commit: true, consume: true, replan: async () => ({ok: false, blocked: true, detail: 'pointer_no_longer_proven'})}), /plan_blocked/);
const after = sql(rel.file, 'SELECT applied_seq s, last_commit_id c FROM prediction_shadow_ack')[0];
assert.deepEqual(after, before, 'a blocked replan leaves the acknowledgement and is not a silent skip');
assert.equal(sql(rel.file, 'SELECT COUNT(*) n FROM film_prediction_version')[0].n, pointers);
const cleared = await OP.runOfflineCycle({...ctx, ...pinned, commit: true, consume: true});
assert.equal(cleared.consume.ack.lastCommitId, 'catch-2', 'forward reconciliation acknowledges the group once the replan succeeds');

// recovery is named and not written; the journal group is still acknowledged
await commit(rel.db, {commitId: 'catch-2b', events: [recoveryEvent('film:1')]});
const deferred = await OP.runOfflineCycle({...ctx, ...pinned, commit: true, consume: true, replan: async () => { throw new Error('recovery must not be replanned'); }});
assert.equal(deferred.consume.status, 'acknowledged_to_watermark');
assert.equal(deferred.consume.deferred.length, 1);
assert.equal(deferred.consume.deferred[0].reason, 'recovery_family_not_in_0064');
assert.equal(deferred.consume.deferred[0].applied, false);
assert.equal(deferred.consume.ack.lastCommitId, 'catch-2b');

// ---- holdpoint, then resume under the same binding ---------------------------------------------------------------------------------------------------------------------------
for(let i = 0; i < 3; i++) await commit(rel.db, {commitId: 'page-' + i, events: [fpEvent('film:1')]});
const drained = await OP.runOfflineCycle({...ctx, ...pinned, commit: true, consume: true});
assert.equal(drained.consume.status, 'acknowledged_to_watermark');
assert.equal(drained.consume.ack.lastCommitId, 'page-2');
const otherLimits = SB.operationBinding({token: reviewed.review.token, manifestDigest: reviewed.review.operation.manifestDigest, counts: reviewed.review.counts, limits: {pageLimit: 50, maxPages: 1}});
assert.notEqual(otherLimits.digest, reviewed.review.operation.digest, 'another page budget is another operation');
await assert.rejects(() => SB.consumeJournal({db: rel.db, ledger: OP.ackLedger(rel.db), apply: async () => [], operation: otherLimits, baselineReceipt: SB.baselineReceiptOf({operation: otherLimits, counts: reviewed.review.counts}), now: () => T}), /binding_mismatch/);

// holdpoint on a fresh activation is proven by a second relational world with a one-page budget and three groups
const rel2 = relationalWorld();
sql(rel2.file, 'DELETE FROM film_prediction_pointer'); // none yet
const opTight = SB.operationBinding({token: SB.snapshotToken(await MC.readControl(rel2.db), {source: reviewed.sourcePin}), manifestDigest: reviewed.review.operation.manifestDigest, counts: reviewed.review.counts, limits: {pageLimit: 2, maxPages: 1}});
const receiptTight = SB.baselineReceiptOf({operation: opTight, counts: reviewed.review.counts});
for(let i = 0; i < 3; i++) await commit(rel2.db, {commitId: 'tight-' + i, events: [fpEvent('film:1')]});
const hold = await SB.consumeJournal({db: rel2.db, ledger: OP.ackLedger(rel2.db), apply: async () => [], operation: opTight, baselineReceipt: receiptTight, now: () => T});
assert.equal(hold.status, 'holdpoint', JSON.stringify(hold.report));
assert.notEqual(hold.ack.lastCommitId, 'tight-2', 'one page does not acknowledge the whole journal');
let status = 'holdpoint', last = hold, guard = 0;
while(status !== 'acknowledged_to_watermark' && guard++ < 6){
 last = await SB.consumeJournal({db: rel2.db, ledger: OP.ackLedger(rel2.db), apply: async () => [], operation: opTight, baselineReceipt: receiptTight, now: () => T});
 status = last.status;
}
assert.equal(status, 'acknowledged_to_watermark');
assert.equal(last.ack.lastCommitId, 'tight-2');
assert.equal(sql(rel2.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 1);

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
