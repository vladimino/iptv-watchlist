// Production caller of the existing P8 cycle. Offline fixture only: no production read or write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function worlds({staged = true} = {}) {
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
    const digest = H(payload), pkey = 'enrichment/films/' + encodeURIComponent(id) + '/predictions/' + digest + '.json';
    put(pkey, payload);
    insert('prediction_pointer', {film_id: id, taste_profile_version: 3, taste_profile_hash: PROFILE, fingerprint_hash: body.fingerprintHash, fingerprint_schema_version: 1, prediction_prompt_version: 2, predicted_rating: 3.5, r2_key: pkey, content_sha256: digest, updated_at: '2026-11-02T10:00:00.000Z', display_json: JSON.stringify(payload)});
  }
  const relFile = migrated();
  sql(relFile, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','" + T + "'),('film:2',1,'Film 2','" + T + "')");
  sql(relFile, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
  sql(relFile, "UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
  sql(relFile, "UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
  sql(relFile, "UPDATE prediction_migration_control SET journal_active=1, main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1), aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1), recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1");
  if (staged) {
    sql(relFile, fs.readFileSync('migrations/staged/film-prediction-reconciliation-decision.sql', 'utf8'));
    sql(relFile, fs.readFileSync('migrations/staged/prediction-shadow-artifact-witness.sql', 'utf8'));
    sql(relFile, fs.readFileSync('migrations/staged/prediction-recovery-canonical-owner.sql', 'utf8'));
  }
  return {legacyDb, relDb: d1Standin(relFile), relFile, readObject};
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
  await assert.rejects(() => P.runProduction({args: P.parseArgs(['--review']), db: {}, readObject: async () => null}), /target_required/);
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
    args: P.parseArgs(['--commit', '--target', 'iptv', '--confirm', 'shadow-write', '--binding-digest', 'a'.repeat(64), '--page-limit', '50', '--max-pages', '20']),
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
  const source = fs.readFileSync('scripts/prediction-shadow-operator-production.mjs', 'utf8');
  assert.match(source, /runOfflineCycle/);
  assert.doesNotMatch(source, /INSERT INTO film_prediction_/);
  assert.doesNotMatch(source, /importHistorical|planHistoricalImport/);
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

console.log('prediction-shadow-operator-production: ok');
