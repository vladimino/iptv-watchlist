// Production caller of the existing P8 cycle. Offline fixture only: no production read or write.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import * as L from '../src/prediction-legacy-holder-loader.js';
import * as OP from '../src/prediction-shadow-operator.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {fingerprintKey} from '../src/prediction-d1.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {assess as assessRaw, fingerprintFixture} from './prediction-p0/assessor.mjs';
import * as P from '../scripts/prediction-shadow-operator-production.mjs';

const ASSESSOR = 'assessor-v1';
const PROFILE = 'a'.repeat(64);
const assess = Object.assign((...a) => assessRaw(...a), {contract: ASSESSOR});
const T = '2026-12-15T10:00:00.000Z';
const H = value => sha256Hex(canonicalJson(value));
const q = text => "'" + String(text).replace(/'/g, "''") + "'";
const lit = v => v == null ? 'NULL' : typeof v === 'number' ? String(v) : q(v);
const utf8 = text => new TextEncoder().encode(text).length;

function worlds({staged = true, badPromptOn = [], noPromptOn = []} = {}) {
  const objects = new Map();
  const legacyFile = migrated();
  const legacyDb = d1Standin(legacyFile);
  const readObject = async (key, {maxBytes} = {}) => {
    if (!objects.has(key)) return null;
    const text = objects.get(key), bytes = utf8(text);
    return {bytes, text: bytes > maxBytes ? null : text};
  };
  const put = (key, value) => { objects.set(key, typeof value === 'string' ? value : JSON.stringify(value)); };
  const insert = (table, row) => sql(legacyFile, 'INSERT INTO ' + table + ' (' + Object.keys(row).join(',') + ') VALUES (' + Object.values(row).map(lit).join(',') + ')');
  for (const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]) {
    const {fingerprintHash: _h, ...content} = fingerprintFixture({label, supported: 10, notApplicable: 2, evidence: true});
    const body = {...content, filmId: id};
    body.fingerprintHash = H({...content, filmId: id});
    const key = fingerprintKey(id, body.fingerprintHash);
    put(key, body);
    insert('prediction_fingerprint', {film_id: id, fingerprint_hash: body.fingerprintHash, schema_version: 1, prompt_version: 1, generated_at: '2026-11-01T10:00:00.000Z', invalidated_at: null, r2_key: key, content_sha256: H(body), features_json: JSON.stringify({fingerprintHash: body.fingerprintHash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, invalidatedAt: null, generatedAt: '2026-11-01T10:00:00.000Z', produced: 'generated', previous: null, plotMechanics: [], moodLabels: [], execution: {}, fields: ['plotMechanics']})});
    const payload = {filmId: id, predictedRating: 3.5, probability4Plus: 0.4, confidence: 'medium', generatedAt: '2026-11-02T10:00:00.000Z', tasteProfileVersion: 3, tasteProfileHash: PROFILE, fingerprintHash: body.fingerprintHash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 2, runId: 'run-1', trigger: 'scheduled'};
    if (badPromptOn.includes(id)) payload.fingerprintPromptVersion = 0;
    if (noPromptOn.includes(id)) delete payload.fingerprintPromptVersion;
    const digest = H(payload), pkey = 'enrichment/films/' + encodeURIComponent(id) + '/predictions/' + digest + '.json';
    put(pkey, payload);
    insert('prediction_pointer', {film_id: id, taste_profile_version: 3, taste_profile_hash: PROFILE, fingerprint_hash: body.fingerprintHash, fingerprint_schema_version: 1, prediction_prompt_version: 2, predicted_rating: 3.5, r2_key: pkey, content_sha256: digest, updated_at: '2026-11-02T10:00:00.000Z', display_json: JSON.stringify(payload)});
  }
  const relFile = migrated(staged ? Infinity : 83);
  sql(relFile, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','" + T + "'),('film:2',1,'Film 2','" + T + "')");
  sql(relFile, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
  sql(relFile, "UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
  sql(relFile, "UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
  sql(relFile, "UPDATE prediction_migration_control SET journal_active=1, main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1), aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1), recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1");
  if (staged) {
    if (!sql(relFile, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_reconciliation_decision'")[0].n) sql(relFile, fs.readFileSync('migrations/staged/film-prediction-reconciliation-decision.sql', 'utf8'));
    if (!sql(relFile, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_shadow_artifact'")[0].n) sql(relFile, fs.readFileSync('migrations/staged/prediction-shadow-artifact-witness.sql', 'utf8'));
    if (!sql(relFile, "SELECT COUNT(*) n FROM sqlite_master WHERE name='prediction_recovery_intent_one_active_canonical'")[0].n) sql(relFile, fs.readFileSync('migrations/staged/prediction-recovery-canonical-owner.sql', 'utf8'));
  }
  return {legacyDb, legacyFile, objects, relDb: d1Standin(relFile), relFile, readObject};
}

const IDENTITY = {tmdb_1: 'film:1', tmdb_2: 'film:2'};
const mapping = {
  byKey: {tmdb_1: {filmId: 'film:1'}, tmdb_2: {filmId: 'film:2'}},
  films: new Map([['film:1', ['tmdb_1']], ['film:2', ['tmdb_2']]]),
};
mapping.mappingDigest = P.mappingDigestOf(mapping.byKey);

const domain = vm.runInNewContext(['profile-impact', 'prediction-compatibility', 'fingerprint-compatibility'].map(f => fs.readFileSync('src/domain/' + f + '.js', 'utf8')).join('\n') + '\n;({predictionTransitionCompatibility})', {});
const BASE = JSON.parse(fs.readFileSync('src/enrichment.js', 'utf8').split('\n').find(line => line.startsWith('const FINGERPRINT_SCHEMA_BASE=')).replace('const FINGERPRINT_SCHEMA_BASE=', '').replace(/;\s*$/, ''));
const compatibility = L.ruleCompatibility({evaluate: domain.predictionTransitionCompatibility, registry: [], target: {fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 2}, profile: {version: 3, profileHash: PROFILE, lineage: [{version: 3, profileHash: PROFILE, changeImpact: null}]}, mode: {fingerprint: 'strict', prompt: 'strict', profile: 'strict'}, options: {vocabulary: BASE, digest: () => null}, optionsContract: 'fingerprint-options-v1', evaluatorVersion: 'adr0035-v1', metadataRevision: 'genres-r1', assessorContract: ASSESSOR});

async function fixtureCycle(world, {allowWrite = false} = {}) {
  const db = P.gatedDb(world.relDb, {allowWrite});
  const resolve = key => mapping.byKey[key] || {fence: 'identity_unproven'};
  const spellingsOf = filmId => mapping.films.get(filmId) || [];
  return {
    db,
    ctx: {
      legacyDb: world.legacyDb,
      relationalDb: db,
      repo: (await import('../src/film-prediction-repository.js')).createFilmPredictionRepository(db, {now: () => T, decisionHistory: true}),
      readObject: world.readObject,
      resolve,
      spellingsOf,
      compatibility,
      assess,
      mappingDigest: mapping.mappingDigest,
      readMappingDigest: async () => mapping.mappingDigest,
      journalLimits: {pageLimit: 50, maxPages: 20},
      now: () => T,
    },
  };
}

{
  assert.deepEqual(P.parseArgs([]).mode, 'inert');
  const inert = await P.runProduction({args: P.parseArgs([])});
  assert.equal(inert.wrote, false);
  assert.equal(inert.problem, 'inert');
  await assert.rejects(() => P.runProduction({args: P.parseArgs(['--commit', '--target', 'iptv']), db: {}, readObject: async () => null}), /l3_go_required/);
  await assert.rejects(() => P.runProduction({args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write']), db: {}, readObject: async () => null}), /l3_go_required/);
  await assert.rejects(() => P.runProduction({args: P.parseArgs(['--review']), db: {}, readObject: async () => null}), /target_required/);
  assert.deepEqual(P.JOURNAL_LIMITS_DEFAULT, {pageLimit: 50, maxPages: 20});
  assert.deepEqual(P.journalLimitsOf(P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', 'a'.repeat(64)])), {pageLimit: 50, maxPages: 20});
  assert.deepEqual(P.journalLimitsOf(P.parseArgs(['--commit', '--page-limit', '10'])), {pageLimit: 50, maxPages: 20});
  assert.deepEqual(P.journalLimitsOf(P.parseArgs(['--review', '--page-limit', '10', '--max-pages', '3'])), {pageLimit: 10, maxPages: 3});
  assert.equal(P.parseArgs(['--commit', '--operation-file', 'review.json']).operationFile, 'review.json');
  assert.equal(P.operationFrom({digest: 'a'.repeat(64), token: {digest: 'b'.repeat(64)}, manifestDigest: 'c'.repeat(64)}).manifestDigest, 'c'.repeat(64));
  assert.equal(P.operationFrom({result: {review: {operation: {digest: 'd'.repeat(64), token: {}, manifestDigest: 'e'.repeat(64)}}}}).digest, 'd'.repeat(64));
  assert.equal(P.operationFrom(null), null);
}

{
  const world = worlds({staged: false});
  const status = await P.readStatus(P.gatedDb(world.relDb, {allowWrite: false}));
  assert.equal(status.wrote, false);
  assert.equal(status.schema.ready, false);
  assert.equal(status.ackRows, 0);
  const refused = P.gatedDb(world.relDb, {allowWrite: false});
  await assert.rejects(() => refused.prepare('INSERT INTO film_prediction_pointer(film_id) VALUES (?)').bind('film:1').run(), /write_refused/);
  const commit = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', 'a'.repeat(64)]),
    db: world.relDb,
    readObject: world.readObject,
    mapping,
  });
  assert.equal(commit.problem, 'schema_absent');
  assert.equal(commit.wrote, false);
  assert.equal(sql(world.relFile, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
}

{
  const world = worlds({staged: true});
  const {ctx} = await fixtureCycle(world, {allowWrite: false});
  const reviewed = await OP.runOfflineCycle(ctx);
  assert.equal(reviewed.phase, 'review', JSON.stringify({problem: reviewed.problem, dry: reviewed.dry}));
  assert.equal(reviewed.wrote, false);
  assert.equal(sql(world.relFile, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
  const digest = reviewed.review.operation.digest;
  const blocked = await OP.runOfflineCycle({...ctx, commit: true, consume: true, operation: reviewed.review.operation}).catch(error => ({wrote: false, problem: error.code || String(error.message || error)}));
  assert.equal(blocked.wrote, false);
  assert.ok(blocked.problem, JSON.stringify(blocked));
  assert.equal(sql(world.relFile, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
  assert.equal(sql(world.relFile, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 0);
  const writable = await fixtureCycle(world, {allowWrite: true});
  const committed = await OP.runOfflineCycle({...writable.ctx, commit: true, consume: true, operation: reviewed.review.operation});
  assert.equal(committed.phase, 'consume', JSON.stringify({phase: committed.phase, problem: committed.problem, detail: committed.detail}));
  assert.equal(sql(world.relFile, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 1);
  assert.equal(sql(world.relFile, 'SELECT binding_digest FROM prediction_shadow_ack')[0].binding_digest, digest);
}

{
  const world = worlds({staged: true, badPromptOn: ['tmdb_1']});
  const {ctx} = await fixtureCycle(world, {allowWrite: false});
  const reviewed = await OP.runOfflineCycle(ctx);
  assert.equal(reviewed.review.ok, true, JSON.stringify(reviewed.review));
  assert.equal(reviewed.review.counts.unavailable, 1);
  assert.equal(reviewed.review.counts.films, 2);
  const writable = await fixtureCycle(world, {allowWrite: true});
  const committed = await OP.runOfflineCycle({...writable.ctx, commit: true, consume: true, operation: reviewed.review.operation});
  assert.ok(!committed.problem, JSON.stringify({phase: committed.phase, problem: committed.problem, detail: committed.detail, films: committed.films, import: committed.costs && committed.costs.import}));
  assert.equal(committed.phase, 'consume');
  assert.deepEqual(committed.films, ['film:1', 'film:2']);
  assert.equal(committed.artifact.find(row => row.filmId === 'film:1').state, 'absent');
  assert.equal(committed.artifact.find(row => row.filmId === 'film:2').state, 'present');
  assert.equal(committed.costs.import.planned, 2);
  assert.equal(committed.costs.import.committed, 1);
  assert.equal(committed.costs.import.refused, 1);
  assert.equal(sql(world.relFile, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:1'")[0].n, 0);
  assert.equal(sql(world.relFile, "SELECT COUNT(*) n FROM film_prediction_pointer WHERE film_id='film:2'")[0].n, 1);
  console.log('PROOF production --commit continues after first Film P4 unavailable: ' + JSON.stringify({phase: committed.phase, problem: committed.problem, films: committed.films, artifact: committed.artifact.map(row => ({filmId: row.filmId, state: row.state})), import: committed.costs.import}));
}

{
  // AIR-1103: a legacy prediction without a fingerprint prompt stamp reads as version 1 (ADR 0035 section 1); its body and version id are unchanged.
  const world = worlds({staged: true, noPromptOn: ['tmdb_1']});
  const {ctx} = await fixtureCycle(world, {allowWrite: false});
  const reviewed = await OP.runOfflineCycle(ctx);
  assert.equal(reviewed.review.counts.unavailable, 0, JSON.stringify(reviewed.review));
  const writable = await fixtureCycle(world, {allowWrite: true});
  const committed = await OP.runOfflineCycle({...writable.ctx, commit: true, consume: true, operation: reviewed.review.operation});
  assert.ok(!committed.problem, JSON.stringify({problem: committed.problem, detail: committed.detail}));
  const stored = sql(world.relFile, "SELECT version_id FROM film_prediction_pointer WHERE film_id='film:1'")[0];
  const legacy = sql(world.legacyFile, "SELECT content_sha256 FROM prediction_pointer WHERE film_id='tmdb_1'")[0];
  assert.equal(stored.version_id, legacy.content_sha256);
  const generation = sql(world.relFile, "SELECT prompt_version AS p FROM film_prediction_fingerprint_generation WHERE film_id='film:1'")[0];
  assert.equal(generation.p, 1);
}

{
  // AIR-1103: the second import into a pass that already has its acknowledgement. The first pass leaves film:1 out (its prediction body is unreadable), as the loader defect did in production.
  const world = worlds({staged: true});
  const key = sql(world.legacyFile, "SELECT r2_key FROM prediction_pointer WHERE film_id='tmdb_1'")[0].r2_key;
  const body = world.objects.get(key);
  world.objects.delete(key);
  const first = await fixtureCycle(world, {allowWrite: true});
  const reviewed = await OP.runOfflineCycle(first.ctx);
  const committed = await OP.runOfflineCycle({...first.ctx, commit: true, consume: true, operation: reviewed.review.operation});
  assert.ok(!committed.problem, JSON.stringify({problem: committed.problem, detail: committed.detail}));
  assert.equal(committed.artifact.find(row => row.filmId === 'film:1').state, 'absent');
  const ack = () => sql(world.relFile, 'SELECT * FROM prediction_shadow_ack');
  const witness = () => sql(world.relFile, "SELECT film_id, holder_digest, applied_seq FROM film_prediction_shadow_artifact ORDER BY film_id");
  const ackBefore = ack(), witnessBefore = witness();

  world.objects.set(key, body);
  const again = await fixtureCycle(world, {allowWrite: true});
  const fresh = await OP.runOfflineCycle(again.ctx);
  assert.equal(fresh.problem, 'binding_mismatch', 'a review over an acknowledged pass still returns the reviewed operation');
  const operation = fresh.review.operation;
  assert.notEqual(operation.digest, reviewed.review.operation.digest);
  const plain = await OP.runOfflineCycle({...again.ctx, commit: true, consume: true, operation});
  assert.equal(plain.problem, 'binding_mismatch', 'the ordinary commit cannot run again');
  assert.equal(plain.wrote, false);
  const supplemented = await OP.runOfflineCycle({...again.ctx, commit: true, supplement: true, operation});
  assert.equal(supplemented.phase, 'supplemented', JSON.stringify({problem: supplemented.problem, filmId: supplemented.filmId}));
  assert.deepEqual(supplemented.witness, {rewritten: 1, seeded: 0});
  assert.equal(supplemented.costs.committed, 1);
  assert.equal(supplemented.costs.replay, 1);
  assert.equal(sql(world.relFile, "SELECT COUNT(*) n FROM film_prediction_pointer")[0].n, 2);
  assert.deepEqual(ack(), ackBefore, 'the acknowledgement and its receipt never move');
  assert.notEqual(witness()[0].holder_digest, witnessBefore[0].holder_digest);
  assert.deepEqual(witness()[1], witnessBefore[1]);

  const replay = await OP.runOfflineCycle({...again.ctx, commit: true, supplement: true, operation});
  assert.equal(replay.phase, 'supplemented', JSON.stringify({problem: replay.problem}));
  assert.equal(replay.wrote, false);
  assert.deepEqual(replay.witness, {rewritten: 0, seeded: 0});

  const bare = worlds({staged: true});
  const empty = await fixtureCycle(bare, {allowWrite: true});
  const op = (await OP.runOfflineCycle(empty.ctx)).review.operation;
  const refused = await OP.runOfflineCycle({...empty.ctx, commit: true, supplement: true, operation: op});
  assert.equal(refused.problem, 'supplement_without_baseline');
  assert.equal(sql(bare.relFile, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
  assert.equal(P.parseArgs(['--commit', '--supplement']).supplement, true);
}

{
  // AIR-1103: the --supplement flag reaches the cycle through runProduction
  const world = productionWorld();
  // the fixture's retry record gets the failure time every stored record carries, so the whole commit can finish
  const chunk = JSON.parse(sql(world.file, 'SELECT chunk_text AS c FROM prediction_queue WHERE seq=0')[0].c);
  chunk.retries.tmdb_3.failedAt = '2026-12-15T09:00:00.000Z';
  sql(world.file, 'UPDATE prediction_queue SET chunk_text=' + q(JSON.stringify(chunk)) + ' WHERE seq=0');
  const reviewArgs = P.parseArgs(['--review', '--target', 'iptv', '--confirm', 'review']);
  const run = async (operation, extra = []) => P.runProduction({args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', operation.digest, ...extra]), db: world.db, readObject: world.readObject, operation});
  const reviewed = await P.runProduction({args: reviewArgs, db: world.db, readObject: world.readObject});
  const operation = reviewed.result.review.operation;
  const early = await run(operation, ['--supplement']);
  assert.equal(early.result.problem, 'supplement_without_baseline');
  const first = await run(operation);
  assert.equal(sql(world.file, 'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n, 1, JSON.stringify({problem: first.result?.problem || first.problem, detail: first.result?.detail}));
  const ack = sql(world.file, 'SELECT * FROM prediction_shadow_ack');
  const again = await run(operation, ['--supplement']);
  assert.equal(again.result.phase, 'supplemented', JSON.stringify({problem: again.result.problem, reason: again.result.reason}));
  assert.equal(again.wrote, false);
  assert.deepEqual(sql(world.file, 'SELECT * FROM prediction_shadow_ack'), ack);
}

{
  const source = fs.readFileSync('scripts/prediction-shadow-operator-production.mjs', 'utf8');
  assert.match(source, /runOfflineCycle/);
  assert.doesNotMatch(source, /INSERT INTO film_prediction_/);
  assert.doesNotMatch(source, /importHistorical|planHistoricalImport/);
  assert.match(source, /stop\('l3_go_required', '--confirm shadow-write'\)/);
  assert.match(source, /stop\('l3_go_required', '--binding-digest'\)/);
  assert.doesNotMatch(source, /stop\('l3_go_required', '--page-limit'\)/);
  assert.doesNotMatch(source, /stop\('l3_go_required', '--max-pages'\)/);
  assert.ok(!fs.readFileSync('build.mjs', 'utf8').includes('prediction-shadow-operator-production'));
  const root = path.resolve(import.meta.dirname, '..');
  const importers = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      if (['node_modules', '.git', 'docs', 'dist', '.wrangler'].includes(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(m?js|ts)$/.test(entry.name) && fs.readFileSync(file, 'utf8').includes('prediction-shadow-operator-production')) importers.push(path.relative(root, file));
    }
  };
  for (const dir of ['src', 'scripts', 'public']) if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir));
  assert.deepEqual(importers.filter(name => name !== 'scripts/prediction-shadow-operator-production.mjs' && name !== 'src/prediction-shadow-operator.js' && !name.startsWith('scripts/test-classification')), []);
}

{
  const refused = P.gatedDb({prepare() { return {bind() { return {text: 'WITH x AS (SELECT 1) INSERT INTO film(id) VALUES (1)', run: async () => ({success: true})}; }, text: ''}; }, async batch() { throw new Error('batch_should_not_run'); }}, {allowWrite: false});
  await assert.rejects(() => refused.batch([refused.prepare('WITH x AS (SELECT 1) INSERT INTO film(id) VALUES (1)').bind()]), /write_refused/);
  const readable = P.gatedDb({prepare(sql) { return {bind() { return {text: sql, all: async () => ({results: []})}; }, all: async () => ({results: []}), text: sql}; }, async batch(statements) { return statements.map(() => ({success: true, results: []})); }}, {allowWrite: false});
  const read = await readable.batch([readable.prepare('WITH x AS (SELECT 1 AS n) SELECT n FROM x').bind()]);
  assert.equal(read[0].success, true);
}

{
  const cli = spawnSync(process.execPath, ['scripts/prediction-shadow-operator-production.mjs', '--review'], {encoding: 'utf8'});
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /target_required/);
  assert.doesNotMatch(cli.stderr + cli.stdout, /D1_|CLOUDFLARE|credential/i);
  const commitCli = spawnSync(process.execPath, ['scripts/prediction-shadow-operator-production.mjs', '--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', 'a'.repeat(64)], {
    encoding: 'utf8',
    env: {PATH: process.env.PATH},
  });
  assert.equal(commitCli.status, 2);
  assert.doesNotMatch(commitCli.stderr, /l3_go_required/);
  assert.match(commitCli.stderr, /D1_BACKFILL_ACCOUNT_ID must be the 32-character account id/);
}

function productionWorld() {
  const objects = new Map();
  const file = migrated();
  const readObject = async (key, {maxBytes} = {}) => {
    if (!objects.has(key)) return null;
    const text = objects.get(key), bytes = utf8(text);
    return {bytes, text: bytes > maxBytes ? null : text};
  };
  const put = (key, value) => { objects.set(key, typeof value === 'string' ? value : JSON.stringify(value)); };
  const insert = (table, row) => sql(file, 'INSERT INTO ' + table + ' (' + Object.keys(row).join(',') + ') VALUES (' + Object.values(row).map(lit).join(',') + ')');
  sql(file, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1");
  sql(file, "UPDATE film_person_baseline SET state='verified' WHERE id=1");
  sql(file, "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
  sql(file, "UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
  sql(file, "INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:1',1,'tmdb:1','Film 1','" + T + "'),('film:2',1,'tmdb:2','Film 2','" + T + "'),('film:3',1,'tmdb:3','Film 3','" + T + "')");
  sql(file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:1','tmdb','1',1,0,NULL),('film:2','tmdb','2',1,0,NULL),('film:3','tmdb','3',1,0,NULL)");
  sql(file, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
  sql(file, "UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
  sql(file, "UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
  sql(file, "INSERT INTO prediction_profile (version, profile_hash, active, created_at, r2_key, content_sha256, lineage_json) VALUES (3, '" + PROFILE + "', 1, '" + T + "', 'profile/3', '" + PROFILE + "', '" + JSON.stringify([{version: 3, profileHash: PROFILE, changeImpact: null}]).replace(/'/g, "''") + "')");
  for (const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]) {
    const {fingerprintHash: _h, ...content} = fingerprintFixture({label, supported: 10, notApplicable: 2, evidence: true});
    const body = {...content, filmId: id};
    body.fingerprintHash = H({...content, filmId: id});
    const key = fingerprintKey(id, body.fingerprintHash);
    put(key, body);
    insert('prediction_fingerprint', {film_id: id, fingerprint_hash: body.fingerprintHash, schema_version: 1, prompt_version: 1, generated_at: '2026-11-01T10:00:00.000Z', invalidated_at: null, r2_key: key, content_sha256: H(body), features_json: JSON.stringify({fingerprintHash: body.fingerprintHash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, invalidatedAt: null, generatedAt: '2026-11-01T10:00:00.000Z', produced: 'generated', previous: null, plotMechanics: [], moodLabels: [], execution: {}, fields: ['plotMechanics']})});
    const payload = {filmId: id, predictedRating: 3.5, probability4Plus: 0.4, confidence: 'medium', generatedAt: '2026-11-02T10:00:00.000Z', tasteProfileVersion: 3, tasteProfileHash: PROFILE, fingerprintHash: body.fingerprintHash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1, runId: 'run-1', trigger: 'scheduled'};
    const digest = H(payload), pkey = 'enrichment/films/' + encodeURIComponent(id) + '/predictions/' + digest + '.json';
    put(pkey, payload);
    insert('prediction_pointer', {film_id: id, taste_profile_version: 3, taste_profile_hash: PROFILE, fingerprint_hash: body.fingerprintHash, fingerprint_schema_version: 1, prediction_prompt_version: 1, predicted_rating: 3.5, r2_key: pkey, content_sha256: digest, updated_at: '2026-11-02T10:00:00.000Z', display_json: JSON.stringify(payload)});
  }
  const queueGeneration = sql(file, 'SELECT queue_generation AS g FROM prediction_domain_authority WHERE id=1')[0].g;
  sql(file, 'DELETE FROM prediction_queue');
  sql(file, "INSERT INTO prediction_queue (seq, chunk_text, generation) VALUES (0, " + q(JSON.stringify({schemaVersion: 3, pending: [], hotPending: [], coldPending: [], retries: {tmdb_3: {kind: 'storage_error', attempts: 1, retryAt: 1}}})) + ', ' + queueGeneration + ')');
  sql(file, "UPDATE prediction_migration_control SET journal_active=1, main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1), aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1), recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1");
  if (!sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_reconciliation_decision'")[0].n) sql(file, fs.readFileSync('migrations/staged/film-prediction-reconciliation-decision.sql', 'utf8'));
  if (!sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_shadow_artifact'")[0].n) sql(file, fs.readFileSync('migrations/staged/prediction-shadow-artifact-witness.sql', 'utf8'));
  if (!sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='prediction_recovery_intent_one_active_canonical'")[0].n) sql(file, fs.readFileSync('migrations/staged/prediction-recovery-canonical-owner.sql', 'utf8'));
  return {file, db: d1Standin(file), readObject};
}

{
  const world = productionWorld();
  const keys = await P.holderKeys(world.db);
  assert.deepEqual(keys, ['tmdb_1', 'tmdb_2']);
  assert.deepEqual(await P.retryKeys(world.db), ['tmdb_3']);
  const holderOnly = await P.loadMapping(world.db, keys);
  assert.equal(holderOnly.byKey.tmdb_3, undefined);
  const reviewArgs = P.parseArgs(['--review', '--target', 'iptv', '--confirm', 'review']);
  const blocked = await P.runProduction({args: reviewArgs, db: world.db, readObject: world.readObject, mapping: holderOnly});
  assert.equal(blocked.wrote, false);
  assert.equal(blocked.result.problem, 'retry_mapping_unresolved', JSON.stringify({problem: blocked.result.problem, dry: blocked.result.dry, control: blocked.result.control, review: blocked.result.review && blocked.result.review.ok}));
  assert.equal(sql(world.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
  const loaded = await P.loadCycleMapping(world.db);
  assert.equal(loaded.mappingDigest, holderOnly.mappingDigest);
  assert.equal(loaded.byKey.tmdb_3.filmId, 'film:3');
  const reviewed = await P.runProduction({args: reviewArgs, db: world.db, readObject: world.readObject});
  assert.equal(reviewed.wrote, false);
  assert.equal(reviewed.mappingDigest, holderOnly.mappingDigest);
  assert.notEqual(reviewed.result.problem, 'retry_mapping_unresolved', JSON.stringify({problem: reviewed.result.problem, dry: reviewed.result.dry, control: reviewed.result.control, review: reviewed.result.review && reviewed.result.review.ok}));
  assert.equal(reviewed.result.review && reviewed.result.review.ok, true, JSON.stringify({problem: reviewed.result.problem, dry: reviewed.result.dry, baseline: reviewed.result.baseline}));
  assert.ok((reviewed.result.control.controlOnly || []).includes('film:3'), JSON.stringify(reviewed.result.control));
  assert.equal(sql(world.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 0);
  const commit = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', reviewed.result.review.operation.digest]),
    db: world.db,
    readObject: world.readObject,
    operation: reviewed.result.review.operation,
  });
  // --commit does not remint an inner review. The write compose remints live mapping and does not echo a review snapshot.
  assert.notEqual(commit.result?.problem, 'retry_mapping_unresolved', JSON.stringify({problem: commit.result?.problem, wrote: commit.wrote, phase: commit.result?.phase}));
  assert.notEqual(commit.problem, 'retry_mapping_unresolved');
}

{
  assert.equal(P.CORPUS_HTTP_READ_RETRIES, 4);
  assert.equal(P.CORPUS_BUDGET.seconds, Infinity);
  assert.equal(P.CORPUS_BUDGET.requests, 100000);
  assert.equal(P.CORPUS_BUDGET.statements, 2000000);
  assert.ok(Number.isFinite(P.CORPUS_BUDGET.requests) && Number.isFinite(P.CORPUS_BUDGET.statements) && Number.isFinite(P.CORPUS_BUDGET.boundValues) && Number.isFinite(P.CORPUS_BUDGET.requestBytes));
  assert.match(fs.readFileSync('scripts/prediction-shadow-operator-production.mjs', 'utf8'), /retries:\s*CORPUS_HTTP_READ_RETRIES/);
  const world = productionWorld();
  const keys = await P.holderKeys(world.db);
  const boom = Object.assign(new Error('D1 DB is overloaded'), {code: 'film_person_unavailable'});
  const broken = {
    prepare(sql) {
      if (/film_person_authority|film_person_baseline/.test(sql)) throw boom;
      return world.db.prepare(sql);
    },
    batch: (...a) => world.db.batch(...a),
  };
  await assert.rejects(() => P.loadMapping(broken, keys), error => error instanceof P.OperatorStop && error.code === 'identity_read_unavailable' && /film_person_unavailable/.test(error.message));
  const snapshot = {
    prepare(sql) {
      if (/json_each/.test(sql)) throw new Error('D1 request failed');
      return world.db.prepare(sql);
    },
    batch: (...a) => world.db.batch(...a),
  };
  await assert.rejects(() => P.loadMapping(snapshot, keys), error => error instanceof P.OperatorStop && error.code === 'identity_read_unavailable' && /canonical_read_unavailable/.test(error.message));
}

{
  const dummy = {endpoint: 'https://x.test/client/v4', accountId: 'a'.repeat(32), apiToken: 't', databaseId: 'b'.repeat(36)};
  const ok = async () => ({ok: true, status: 200, headers: {get: () => null}, json: async () => ({success: true, result: [{success: true, results: [{n: 1}], meta: {rows_read: 1, rows_written: 0}}]})});
  let reviewSent = 0, writeSent = 0;
  const reviewHttp = P.createCorpusHttpEnv(dummy, {fetchImpl: async () => { reviewSent++; return ok(); }});
  const writeHttp = P.createCorpusHttpEnv(dummy, {fetchImpl: async () => { writeSent++; return ok(); }});
  reviewHttp.stats.requests = P.CORPUS_BUDGET.requests - 1;
  await reviewHttp.env.DB.prepare('SELECT 1 AS n').first();
  assert.equal(reviewSent, 1);
  await assert.rejects(() => reviewHttp.env.DB.prepare('SELECT 1 AS n').first(), error => error.code === 'budget_exceeded' && error.what === 'requests');
  await writeHttp.env.DB.prepare('SELECT 1 AS n').first();
  assert.equal(writeSent, 1);
  assert.equal(writeHttp.stats.requests, 1, 'writable compose HTTP env does not share CORPUS_BUDGET.requests with the review remints');
  assert.equal(reviewHttp.stats.requests, P.CORPUS_BUDGET.requests);
  console.log('PROOF writable composeCycle HTTP env is separate: review.requests=' + reviewHttp.stats.requests + ' (exhausted) write.requests=' + writeHttp.stats.requests + ' (fresh CORPUS_BUDGET)');
}

{
  const world = productionWorld();
  const reviewArgs = P.parseArgs(['--review', '--target', 'iptv', '--confirm', 'review']);
  const reviewed = await P.runProduction({args: reviewArgs, db: world.db, readObject: world.readObject});
  assert.equal(reviewed.result.review && reviewed.result.review.ok, true, JSON.stringify({problem: reviewed.result.problem, dry: reviewed.result.dry}));
  const holderSql = /FROM prediction_pointer UNION SELECT film_id FROM prediction_lineage/;
  const reviewKeys = [], writeKeys = [];
  let writeRequests = 0, reviewRequestsAtWrite = null;
  const reviewCount = {n: 0};
  const reviewDb = {
    prepare(sql) {
      reviewCount.n++;
      if (holderSql.test(sql)) reviewKeys.push('holderKeys');
      return world.db.prepare(sql);
    },
    batch: (...a) => { reviewCount.n++; return world.db.batch(...a); },
  };
  const writeDb = {
    prepare(sql) {
      writeRequests++;
      if (holderSql.test(sql)) writeKeys.push('holderKeys');
      return world.db.prepare(sql);
    },
    batch: (...a) => { writeRequests++; return world.db.batch(...a); },
  };
  const commit = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', reviewed.result.review.operation.digest]),
    db: reviewDb,
    createWriteDb: () => { reviewRequestsAtWrite = reviewCount.n; return writeDb; },
    readObject: world.readObject,
    operation: reviewed.result.review.operation,
  });
  assert.equal(reviewKeys.length, 0, 'commit does not remint an inner review of holder keys');
  assert.ok(writeKeys.length > 0, 'writable composeCycle reminted live mapping');
  assert.ok(writeRequests > 0);
  assert.ok(reviewRequestsAtWrite > 0, 'schema check used the first handle before the write env was created');
  assert.equal(typeof commit.result, 'object');
  console.log('PROOF write compose did not receive composed.mapping: reviewHolderKeys=' + reviewKeys.length + ' writeHolderKeys=' + writeKeys.length + ' writeRequests=' + writeRequests + ' reviewRequestsAtWrite=' + reviewRequestsAtWrite);
  const source = fs.readFileSync('scripts/prediction-shadow-operator-production.mjs', 'utf8');
  assert.match(source, /createWriteDb/);
  assert.match(source, /createCorpusHttpEnv/);
  assert.match(source, /composeCycle\(\{db: writeDb, readObject, allowWrite: true, journalLimits: limits, progress, journaled: /);
  assert.match(source, /readInventoryIdentity\(peekDb\)/);
  assert.match(source, /inventoryIdentity/);
  assert.doesNotMatch(source, /composeCycle\(\{db: writeDb[\s\S]{0,80}mapping\}/);
  assert.doesNotMatch(source, /prediction-shadow-backfill/, 'the production caller does not name the dormant P8 module; verifyOperation stays inside runOfflineCycle');
}

{
  const world = productionWorld();
  const reviewArgs = P.parseArgs(['--review', '--target', 'iptv', '--confirm', 'review']);
  const reviewed = await P.runProduction({args: reviewArgs, db: world.db, readObject: world.readObject});
  assert.equal(reviewed.result.review && reviewed.result.review.ok, true, JSON.stringify({problem: reviewed.result.problem, dry: reviewed.result.dry}));
  const operation = reviewed.result.review.operation;
  const goDigest = operation.digest;
  const missing = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', goDigest]),
    db: world.db,
    readObject: world.readObject,
  });
  assert.equal(missing.problem, 'operation_required');
  assert.equal(missing.wrote, false);
  sql(world.file, 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
  const reminted = await P.runProduction({args: reviewArgs, db: world.db, readObject: world.readObject});
  const remintedDigest = reminted.result.review && reminted.result.review.ok ? reminted.result.review.operation.digest : null;
  assert.ok(remintedDigest, JSON.stringify({problem: reminted.result?.problem, dry: reminted.result?.dry, review: reminted.result?.review && reminted.result.review.ok}));
  assert.notEqual(remintedDigest, goDigest, 'a fresh remint mints a different digest after counters move');
  const mismatch = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', 'b'.repeat(64)]),
    db: world.db,
    readObject: world.readObject,
    operation,
  });
  assert.equal(mismatch.problem, 'binding_mismatch');
  assert.equal(mismatch.wrote, false);
  assert.equal(mismatch.expected, 'b'.repeat(64));
  assert.equal(mismatch.observed, goDigest, 'observed is the reviewed GO pin, not a reminted digest');
  assert.notEqual(mismatch.observed, remintedDigest);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-926-op-'));
  const file = path.join(dir, 'review.json');
  fs.writeFileSync(file, JSON.stringify(reviewed));
  const fromFile = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', 'b'.repeat(64), '--operation-file', file]),
    db: world.db,
    readObject: world.readObject,
  });
  assert.equal(fromFile.problem, 'binding_mismatch');
  assert.equal(fromFile.observed, goDigest);
  const matched = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', goDigest, '--token-digest', operation.token.digest]),
    db: world.db,
    readObject: world.readObject,
    operation,
  });
  assert.notEqual(matched.problem, 'binding_mismatch', JSON.stringify({problem: matched.problem, result: matched.result && {phase: matched.result.phase, problem: matched.result.problem}}));
  console.log('PROOF --commit pin check stdout: ' + JSON.stringify({kind: mismatch.kind, wrote: mismatch.wrote, problem: mismatch.problem, expected: mismatch.expected, observed: mismatch.observed}));
  console.log('PROOF --commit does not remint operation digest before pin check: go=' + goDigest + ' remint=' + remintedDigest + ' mismatch.observed=' + mismatch.observed + ' matched.problem=' + (matched.problem || null));
}

{
  const world = productionWorld();
  const reviewArgs = P.parseArgs(['--review', '--target', 'iptv', '--confirm', 'review']);
  const reviewed = await P.runProduction({args: reviewArgs, db: world.db, readObject: world.readObject});
  assert.equal(reviewed.result.review && reviewed.result.review.ok, true, JSON.stringify({problem: reviewed.result.problem, dry: reviewed.result.dry}));
  const opening = reviewed.result.review.operation.token.source.inventoryDigest;
  const extraChain = reviewed.result.review.extra.inventoryDigest;
  assert.notEqual(extraChain, opening, 'review extra.inventoryDigest (loader chain) ≠ opening token source');
  assert.equal(reviewed.result.review.extra.closeInventoryDigest, opening);
  assert.equal(reviewed.result.review.extra.closeComparison, reviewed.comparisonPin);
  sql(world.file, 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
  const liveClose = L.sourcePinOf(await L.readInventoryIdentity(world.db), reviewed.mappingDigest, reviewed.comparisonPin);
  assert.notEqual(liveClose.inventoryDigest, opening);
  const envelope = structuredClone(reviewed);
  envelope.result.review.extra.closeInventoryDigest = liveClose.inventoryDigest;
  envelope.result.review.operation.closeInventoryDigest = liveClose.inventoryDigest;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-926-close-'));
  const file = path.join(dir, 'review.json');
  fs.writeFileSync(file, JSON.stringify(envelope));
  const loaded = P.loadOperationFile(file);
  assert.equal(loaded.closeInventoryDigest, liveClose.inventoryDigest);
  assert.notEqual(loaded.token.source.inventoryDigest, loaded.closeInventoryDigest);
  const ok = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', loaded.digest, '--token-digest', loaded.token.digest, '--operation-file', file]),
    db: world.db,
    readObject: world.readObject,
  });
  assert.notEqual(ok.result?.problem, 'snapshot_moved', JSON.stringify({problem: ok.problem, result: ok.result && {phase: ok.result.phase, problem: ok.result.problem}}));
  assert.notEqual(ok.problem, 'snapshot_moved');
  console.log('PROOF production --commit live=close after extra.inventoryDigest≠opening: ' + JSON.stringify({opening: opening.slice(0, 8), extra: extraChain.slice(0, 8), close: liveClose.inventoryDigest.slice(0, 8), problem: ok.result?.problem || ok.problem || null, phase: ok.result?.phase, wrote: ok.wrote}));
  sql(world.file, 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
  const movedLive = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', loaded.digest, '--token-digest', loaded.token.digest, '--operation-file', file]),
    db: world.db,
    readObject: world.readObject,
  });
  assert.equal(movedLive.result?.problem, 'snapshot_moved');
  assert.equal(movedLive.wrote, false);
  console.log('PROOF production --commit snapshot_moved when live ≠ close: ' + JSON.stringify({problem: movedLive.result.problem, wrote: movedLive.wrote}));
}

{
  const world = productionWorld();
  const reviewArgs = P.parseArgs(['--review', '--target', 'iptv', '--confirm', 'review']);
  const reviewed = await P.runProduction({args: reviewArgs, db: world.db, readObject: world.readObject});
  assert.equal(reviewed.result.review && reviewed.result.review.ok, true, JSON.stringify({problem: reviewed.result.problem, dry: reviewed.result.dry}));
  const opening = reviewed.result.review.operation.token.source.inventoryDigest;
  assert.equal(reviewed.result.review.extra.closeInventoryDigest, opening);
  const commitArgs = P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', reviewed.result.review.operation.digest, '--token-digest', reviewed.result.review.operation.token.digest]);
  const skippedCompose = await P.runProduction({
    args: commitArgs,
    db: world.db,
    readObject: world.readObject,
    operation: reviewed.result.review.operation,
    createWriteDb: () => {
      sql(world.file, 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
      return world.db;
    },
  });
  assert.notEqual(skippedCompose.result?.problem, 'snapshot_moved', JSON.stringify({problem: skippedCompose.problem, result: skippedCompose.result && {phase: skippedCompose.result.phase, problem: skippedCompose.result.problem, detail: skippedCompose.result.detail}}));
  assert.notEqual(skippedCompose.problem, 'snapshot_moved');
  assert.notEqual(skippedCompose.result?.problem, 'fence_required', JSON.stringify({problem: skippedCompose.problem, result: skippedCompose.result && {phase: skippedCompose.result.phase, problem: skippedCompose.result.problem, detail: skippedCompose.result.detail, filmId: skippedCompose.result.filmId}}));
  assert.notEqual(skippedCompose.result?.detail, 'source_observation_mismatch');
  console.log('PROOF production --commit does not remint identity after composeCycle: ' + JSON.stringify({opening: opening.slice(0, 8), close: reviewed.result.review.extra.closeInventoryDigest.slice(0, 8), problem: skippedCompose.result?.problem || skippedCompose.problem || null, phase: skippedCompose.result?.phase, wrote: skippedCompose.wrote}));
  console.log('PROOF production --commit first film is not source_observation_mismatch when mapping and close did not move: ' + JSON.stringify({opening: opening.slice(0, 8), close: reviewed.result.review.extra.closeInventoryDigest.slice(0, 8), mappingDigest: reviewed.mappingDigest, mappingAfter: skippedCompose.mappingDigest, problem: skippedCompose.result?.problem || skippedCompose.problem || null, detail: skippedCompose.result?.detail || null, filmId: skippedCompose.result?.filmId || null, phase: skippedCompose.result?.phase, wrote: skippedCompose.wrote}));
  const worldMoved = productionWorld();
  const reviewedMoved = await P.runProduction({args: reviewArgs, db: worldMoved.db, readObject: worldMoved.readObject});
  assert.equal(reviewedMoved.result.review && reviewedMoved.result.review.ok, true);
  sql(worldMoved.file, 'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
  const liveMoved = await P.runProduction({
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', reviewedMoved.result.review.operation.digest, '--token-digest', reviewedMoved.result.review.operation.token.digest]),
    db: worldMoved.db,
    readObject: worldMoved.readObject,
    operation: reviewedMoved.result.review.operation,
  });
  assert.equal(liveMoved.result?.problem, 'snapshot_moved');
  assert.equal(liveMoved.wrote, false);
  console.log('PROOF production --commit snapshot_moved when pre-compose live ≠ close: ' + JSON.stringify({problem: liveMoved.result.problem, wrote: liveMoved.wrote}));
}

console.log('prediction-shadow-operator-production: ok');

{
  // Read-ahead of one page of bodies: the later read is served from the prefetched answer; a failed prefetch is repeated by the ordinary read.
  const calls = [];
  let failing = true;
  const r2 = {async get(key) {
    calls.push(key);
    if (key === 'b' && failing) { failing = false; throw new Error('transient'); }
    return {size: 2, body: new Blob([key + key]).stream()};
  }};
  const read = P.readObjectFrom(r2);
  await read.readAhead(['a', 'b', 'a'], {maxBytes: 10});
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(await read('a', {maxBytes: 10}), {bytes: 2, text: 'aa'});
  assert.deepEqual(await read('b', {maxBytes: 10}), {bytes: 2, text: 'bb'});
  assert.deepEqual(calls, ['a', 'b', 'b']);
}

{
  // A request budget or any other failure inside the write pass is named, never reported as the loader status alone.
  const world = worlds({staged: true});
  const {ctx} = await fixtureCycle(world, {allowWrite: false});
  const reviewed = await OP.runOfflineCycle(ctx);
  const writable = await fixtureCycle(world, {allowWrite: true});
  const repo = {...writable.ctx.repo, commitHistoricalImport: async () => { throw Object.assign(new Error('budget exceeded: requests'), {code: 'budget_exceeded'}); }};
  const stopped = await OP.runOfflineCycle({...writable.ctx, repo, commit: true, consume: true, operation: reviewed.review.operation});
  assert.equal(stopped.problem, 'budget_exceeded', JSON.stringify(stopped));
  assert.match(stopped.detail, /requests/);
  assert.equal(stopped.wrote, false);
  // the same operation then completes, and the group is reported to the progress callback
  const seen = [];
  const done = await OP.runOfflineCycle({...writable.ctx, commit: true, consume: true, operation: reviewed.review.operation, progress: p => seen.push(p.films)});
  assert.equal(done.phase, 'consume', JSON.stringify({problem: done.problem, detail: done.detail}));
  assert.deepEqual(seen, [2]);
}

{
  // The loader names the stored bodies of a page to the reader before it reads them.
  const world = worlds({staged: true});
  const {ctx} = await fixtureCycle(world, {allowWrite: false});
  const named = new Set();
  const readObject = (key, options) => world.readObject(key, options);
  readObject.readAhead = async keys => { for (const key of keys) named.add(key); };
  const reviewed = await OP.runOfflineCycle({...ctx, readObject});
  assert.equal(reviewed.review.ok, true, JSON.stringify(reviewed.review));
  assert.equal(named.size, 4);
}

{
 const {checkpointStore, parseArgs} = await import('../scripts/prediction-shadow-operator-production.mjs');
 const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
 const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cp-')), 'cp.json');
 assert.deepEqual(checkpointStore(null), {});
 assert.equal(checkpointStore(file).resume, null);
 checkpointStore(file).onCheckpoint({kind: 'import', films: ['film:1']});
 assert.deepEqual(checkpointStore(file).resume, {kind: 'import', films: ['film:1']});
 assert.equal(parseArgs(['--commit', '--checkpoint-file', file]).checkpointFile, file);
}

{
 // AIR-1104: a restarted --commit compares with the inputs the first run read, so genre enrichment between runs does not move the comparison pin of its checkpoint.
 const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
 const world = productionWorld();
 const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cp-')), 'cp.json.inputs.json');
 const pin = async (frozen) => (await P.composeCycle({db: world.db, readObject: world.readObject, frozen})).ctx.compatibility.pin;
 const first = await pin({file, operationDigest: 'a'});
 sql(world.file, "INSERT INTO film_metadata (film_id, schema_version, genres_json, payload_json, updated_at) VALUES ('film:1', 1, '[\"Drama\"]', '{}', '" + T + "') ON CONFLICT(film_id) DO UPDATE SET genres_json=excluded.genres_json");
 assert.equal(await pin({file, operationDigest: 'a'}), first);
 assert.notEqual(await pin({}), first, 'live genres moved the pin');
 assert.notEqual(await pin({file, operationDigest: 'b'}), first, 'another operation never reuses the inputs');
 fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('film:1', 'film:9'));
 await assert.rejects(pin({file, operationDigest: 'b'}), {code: 'comparison_inputs_invalid'});
 assert.equal(P.parseArgs(['--commit', '--supplement', '--absorb-journal']).absorbJournal, true);
}
