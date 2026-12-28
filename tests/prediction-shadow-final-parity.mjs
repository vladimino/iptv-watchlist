// ADR 0245 P11: the final parity producer on the real schema. One sqlite file holds the legacy authority and the film.id shadow filled by the real P8 operator;
// the fence is the real P18 one and completion() consumes the produced result. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import * as L from '../src/prediction-legacy-holder-loader.js';
import * as MC from '../src/prediction-migration-control.js';
import * as OP from '../src/prediction-shadow-operator.js';
import * as R from '../src/film-prediction-repository.js';
import {finalParity, judge, readOnlyDb} from '../scripts/prediction-shadow-final-parity.mjs';
import * as CUT from '../scripts/prediction-cutover-production.mjs';
import {createServingCutover, readServing} from '../src/film-prediction-serving.js';
import {MARKER_SEAM, createPredictionWiring} from '../src/film-prediction-wiring.js';
import {requireAuxD1} from '../src/prediction-aux-d1.js';
import {compareParity, readSnapshot} from '../scripts/prediction-shadow-interim-parity.mjs';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {fingerprintKey} from '../src/prediction-d1.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {unflipAfterCanary} from './film-prediction-runtime-canary-lib.mjs';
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
 const featuresJson = (fp, generatedAt) => JSON.stringify({fingerprintHash: fp.hash, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, invalidatedAt: null, generatedAt, produced: 'generated', previous: null, plotMechanics: fp.body.plotMechanics, moodLabels: fp.body.moodLabels, execution: fp.body.execution, fields: ['plotMechanics']});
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
 return {file, db, objects, readObject, fingerprintOf, writeFingerprintRow, predictionOf, writePointer, objectsPut: put};
}

const IDENTITY = {tmdb_1: 'film:1', tmdb_2: 'film:2'};
const resolve = key => IDENTITY[key] ? {filmId: IDENTITY[key]} : {fence: 'identity_unproven'};
const spellingsOf = filmId => Object.entries(IDENTITY).filter(([, f]) => f === filmId).map(([k]) => k);
const domain = vm.runInNewContext(['profile-impact', 'prediction-compatibility', 'fingerprint-compatibility'].map(f => fs.readFileSync('src/domain/' + f + '.js', 'utf8')).join('\n') + '\n;({predictionTransitionCompatibility})', {});
const BASE = JSON.parse(fs.readFileSync('src/enrichment.js', 'utf8').split('\n').find(line => line.startsWith('const FINGERPRINT_SCHEMA_BASE=')).replace('const FINGERPRINT_SCHEMA_BASE=', '').replace(/;\s*$/, ''));
const compatibility = L.ruleCompatibility({evaluate: domain.predictionTransitionCompatibility, registry: [], target: {fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 2}, profile: {version: 3, profileHash: PROFILE, lineage: [{version: 3, profileHash: PROFILE, changeImpact: null}]}, mode: {fingerprint: 'strict', prompt: 'strict', profile: 'strict'}, options: {vocabulary: BASE, digest: () => null}, optionsContract: 'fingerprint-options-v1', evaluatorVersion: 'adr0035-v1', metadataRevision: 'genres-r1', assessorContract: ASSESSOR});

const world = legacyWorld();
sql(world.file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','" + T + "'),('film:2',1,'Film 2','" + T + "')");
for(const [id, film] of [['1','film:1'],['2','film:2']]) sql(world.file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (" + q(film) + ",'tmdb'," + q(id) + ",1,0)");
sql(world.file, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
sql(world.file, "UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
sql(world.file, "UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
for(const [id, label] of [['tmdb_1', 'f1'], ['tmdb_2', 'f2']]){
 const fp = world.fingerprintOf(id, label);
 world.writeFingerprintRow(id, fp);
 world.writePointer(id, world.predictionOf(id, fp), fp);
}
sql(world.file, "UPDATE prediction_migration_control SET journal_active=1, main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1), aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1), recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1");
for(const [table, file] of [['film_prediction_reconciliation_decision', 'film-prediction-reconciliation-decision'], ['film_prediction_shadow_artifact', 'prediction-shadow-artifact-witness']])
 if(!sql(world.file, "SELECT COUNT(*) n FROM sqlite_master WHERE name=" + q(table))[0].n) sql(world.file, fs.readFileSync('migrations/staged/' + file + '.sql', 'utf8'));
const {db} = world;
const repo = R.createFilmPredictionRepository(db, {now: () => T, decisionHistory: true});
const ctx = {legacyDb: db, relationalDb: db, repo, readObject: world.readObject, resolve, spellingsOf, compatibility, assess, mappingDigest: MAPPING, readMappingDigest: async () => MAPPING, journalLimits: {pageLimit: 50, maxPages: 20}, now: () => T};

// Before any import: nothing is accounted.
const empty = await finalParity(db);
assert.equal(empty.done, false);
assert.ok(empty.blockers.includes('old_writers_not_fenced'));
assert.equal(empty.differences.unaccounted_version.count, 2);
assert.equal(empty.differences.unaccounted_fingerprint.count, 2);

const reviewed = await OP.runOfflineCycle(ctx);
assert.equal(reviewed.review?.ok, true, JSON.stringify({problem: reviewed.problem, dry: reviewed.dry}));
const committed = await OP.runOfflineCycle({...ctx, operation: reviewed.review.operation, commit: true, consume: true});
assert.equal(sql(world.file, 'SELECT COUNT(*) n FROM film_prediction_pointer')[0].n, 2, JSON.stringify({problem: committed.problem, phase: committed.phase}));

const open = await finalParity(db);
assert.deepEqual(open.blockers, ['old_writers_not_fenced'], JSON.stringify(open.differences));

await db.batch(MC.fenceStatements(0).map(([s, p]) => db.prepare(s).bind(...p)));
const writes = () => JSON.stringify(sql(world.file, 'SELECT total_changes() n')) + sql(world.file, 'SELECT COUNT(*) n FROM prediction_change_journal')[0].n;
const untouched = writes();
const result = await finalParity(db);
assert.equal(result.done, true, JSON.stringify({blockers: result.blockers, differences: result.differences}));
assert.equal(writes(), untouched, 'the producer writes nothing');
assert.deepEqual(result.films, ['film:1', 'film:2']);
assert.equal((await finalParity(db)).digest, result.digest, 'deterministic');

// completion() accepts the produced result against its own closing read.
const completionReasons = async parity => {
 const control = await MC.readControl(db);
 const cp = {passId: MC.passIdOf(control), appliedSeq: control.journalHigh};
 return (await MC.completion(db, cp, {finalParity: parity, films: result.films, identityScope: result.identityScope, coverage: await MC.verifyCoverage(db, control)})).reasons;
};
const reasons = await completionReasons(result);
assert.ok(!reasons.some(r => /parity|identity/.test(r)), reasons.join());
// a Film redirect between parity and completion is refused
sql(world.file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:3',1,'Film 3','" + T + "')");
sql(world.file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:2','film:3','" + T + "')");
assert.ok((await completionReasons(result)).includes('stale_parity'));
sql(world.file, "DELETE FROM film_redirect WHERE from_id='film:2'");

// Each legacy-versus-shadow difference blocks.
const data = (await readSnapshot(async text => (await db.prepare(text).all()).results)).data;
assert.deepEqual(judge(data).differences, {});
const names = change => { const copy = structuredClone(data); change(copy); return Object.keys(judge(copy).differences); };
assert.ok(names(d => { d.shadowVersions[0].predicted_rating = 1; }).includes('wrong_version_column_predicted_rating'));
assert.ok(names(d => { d.shadowPointers.shift(); d.shadowVersions.shift(); }).includes('unaccounted_version'));
assert.ok(names(d => { d.shadowGenerations = []; }).includes('unaccounted_fingerprint'));
assert.ok(names(d => { d.shadowGenerations[0].invalidated_at = T; }).includes('unaccounted_fingerprint'));
assert.ok(names(d => { d.shadowGenerations[0].schema_version = 2; }).includes('unaccounted_fingerprint'));
assert.ok(names(d => { d.shadowGenerations[0].prompt_version = 2; }).includes('unaccounted_fingerprint'));
// unproven evidence accounts only for the fingerprint it names
const evidence = hash => d => { const row = d.fingerprints[0]; d.shadowGenerations = []; d.reconciliation.push({film_id: 'film:1', historical_key: row.film_id, version_ref: 'e', kind: 'fingerprint', content_hash: hash || row.fingerprint_hash, classification: 'unproven'}); };
const left = change => { const copy = structuredClone(data); change(copy); return judge(copy).differences.unaccounted_fingerprint.count; };
assert.equal(left(evidence()), 1);
assert.equal(left(evidence('f'.repeat(64))), 2, 'stale evidence of another fingerprint accounts for nothing');
assert.ok(names(d => { d.shadowPointers[0].state = 'conflict'; }).includes('version_neither_current_nor_lineage'));
assert.ok(names(d => { d.redirects = Array.from({length: 5000}, (_, i) => ({from_id: 'x' + i, to_film_id: 'y'})); }).includes('truncated_read'));
// A version that was not imported is excused only by its own `unproven` evidence, in a Film that does have a shadow pointer (the comparator still reports it as missing_version).
const dropped = data.lineage.length ? null : data.pointers[0];
const OLDER = H({older: true});
const older = {...dropped, content_sha256: OLDER, display_json: canonicalJson({older: true, replacedAt: T}), replaced_at: T};
const holding = (...classifications) => d => {
 d.lineage.push(older);
 for(const [i, classification] of classifications.entries()) d.reconciliation.push({film_id: 'film:1', historical_key: older.film_id, version_ref: 'v' + i, kind: 'prediction', content_hash: older.content_sha256, classification});
};
assert.equal(older.film_id, 'tmdb_1');
assert.deepEqual(names(holding('unproven')), []);
const excused = structuredClone(data); holding('unproven')(excused);
assert.equal(compareParity(excused).differences.missing_version.count, 1, 'the interim comparator keeps reporting it');
assert.equal(judge(excused).accounting.unprovenVersions, 1);
assert.deepEqual(names(holding()), ['missing_reconciliation_record', 'missing_version', 'unaccounted_version']);
for(const claim of ['lineage', 'chosen_current']){
 assert.deepEqual(names(holding(claim)), ['missing_version', 'unaccounted_version'], claim + ' without its relational row is a loss');
 assert.deepEqual(names(holding('unproven', claim)), ['missing_version'], claim + ' beside unproven is still a loss');
}
// the evidence of another version, or of another holder of the same Film, excuses nothing
const elsewhere = patch => d => { holding('unproven')(d); Object.assign(d.reconciliation.at(-1), patch); };
assert.ok(names(elsewhere({content_hash: 'd'.repeat(64)})).includes('missing_version'));
assert.ok(names(elsewhere({historical_key: 'other-key'})).includes('missing_version'));
assert.ok(names(elsewhere({kind: 'fingerprint'})).includes('missing_version'));
// The effective classification is the latest appended decision: it takes the excuse away, and a later `unproven` does not erase a claimed first observation.
const redecided = (first, later) => d => { holding(first)(d); d.shadowDecisions.push({film_id: 'film:1', historical_key: older.film_id, version_ref: 'v0', classification: later}); };
assert.deepEqual(names(redecided('unproven', 'lineage')), ['missing_version', 'unaccounted_version']);
assert.deepEqual(names(redecided('unproven', 'unproven')), []);
assert.deepEqual(names(redecided('lineage', 'unproven')), ['missing_version']);
assert.ok(names(d => { d.shadowDecisions = Array.from({length: 5000}, () => ({})); }).includes('truncated_read'));
// an identity change between the snapshot and the binding is not certified, although the binding itself is taken after it
let waters = 0, armed = false;
const racing = {
 prepare: text => { if(text.includes('AS schemaVersion') && ++waters === 2) armed = true; return db.prepare(text); },
 batch: statements => { if(armed){ armed = false; sql(world.file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:2','film:3','" + T + "')"); } return db.batch(statements); },
};
const raced = await finalParity(racing);
assert.equal(raced.done, false);
assert.deepEqual(raced.blockers, ['identity_moved_during_read']);
sql(world.file, "DELETE FROM film_redirect WHERE from_id='film:2'");
assert.throws(() => readOnlyDb(db).prepare('DELETE FROM film'), /not_select_only/);
// ---- P11a: the flip of the serving marker (migration 0109) on the same fenced, acknowledged world. ------------------------------------------------------------------------------------------
const run = (d, argv, extra = {}) => CUT.runCutover({args: CUT.parseArgs([...argv, '--target', 'iptv']), db: d, now: () => Date.parse(T), runtimeBlockers: [], ...extra});
const copy = name => { const file = world.file + '.' + name; fs.copyFileSync(world.file, file); return {file, db: d1Standin(file)}; };
const FLIP = ['--flip', '--confirm', 'flip', '--epoch', '1'];
const serving = d => readServing(d);
assert.deepEqual(await serving(db), {installed: true, keyScheme: 'legacy', generation: 0, newCommits: 0});
await assert.rejects(() => run(db, ['--flip', '--epoch', '1']), /go_required/);
// the bundle names the marker seam, so the runtime no longer blocks the flip
assert.deepEqual(CUT.RUNTIME_BLOCKERS, []);
// ADR 0245 decision 16: a current owner without a basis holds the flip until the P10 baseline covers it
const uncovered = await run(db, FLIP);
assert.equal(uncovered.wrote, false);
assert.deepEqual(uncovered.blockers, ['unbased_owner_count_differs']);
assert.equal(uncovered.unbasedOwners, 4);
// what a P10 apply leaves: one observed baseline per current owner (the P10 operator itself is covered by its own test)
for(const [column, owner] of [['version_id', 'version_id'], ['generation_event_id', 'current_fingerprint_generation_id']])
 sql(world.file, 'INSERT INTO film_prediction_basis (film_id,' + column + ",role,basis_status,observed_at,recorded_at) SELECT film_id," + owner + ",'observed_baseline','observed_unproven_interval','" + T + "','" + T + "' FROM film_prediction_pointer WHERE " + owner + ' IS NOT NULL');
assert.equal((await run(db, ['--status'])).unbasedOwners, 0);
// the reviewed number of owners that cannot be proven is named exactly
assert.deepEqual((await run(db, [...FLIP, '--unbased-owners', '1'])).blockers, ['unbased_owner_count_differs']);
assert.deepEqual((await run(db, ['--flip', '--confirm', 'flip', '--epoch', '2'])).blockers, ['epoch_differs']);
// a legacy run left `running` (its lease expired) would refuse every film.id start: neither the fence nor the flip lets it through
const stuck = copy('stuck');
sql(stuck.file, "INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES ('legacy-run',1,'" + T + "','" + JSON.stringify({runId: 'legacy-run', status: 'running', protocol: 'batch_v2'}) + "')");
const blocked = await run(stuck.db, FLIP);
assert.equal(blocked.wrote, false);
assert.ok(blocked.blockers.includes('legacy_run_open'), blocked.blockers.join());
assert.deepEqual(blocked.openLegacyRun, {runId: 'legacy-run', status: 'running'});
assert.ok((await run(stuck.db, ['--status'])).fenceBlockers.includes('legacy_run_open'));
for(const ended of [{status: 'complete'}, {status: 'partial'}, {status: 'interrupted', recoveredByRunId: 'next'}]){
 sql(stuck.file, "UPDATE prediction_run SET document_json='" + JSON.stringify(ended) + "' WHERE run_id='legacy-run'");
 assert.equal((await run(stuck.db, ['--status'])).openLegacyRun, null, ended.status);
}
const small = await run(db, FLIP, {limits: {...CUT.FLIP_LIMITS, statements: 5}});
assert.equal(small.problem, 'batch_exceeds_limits');
assert.equal(small.wrote, false);
assert.equal((await serving(db)).keyScheme, 'legacy');
// the marker cannot move outside the fence, and the legacy writers are untouched while it says legacy
const opened = copy('opened');
await opened.db.batch(MC.reopenStatements(1).map(([s, p]) => opened.db.prepare(s).bind(...p)));
assert.throws(() => sql(opened.file, "UPDATE prediction_serving SET key_scheme='film_id', generation=1"), /flip_requires_fence/);
sql(opened.file, 'UPDATE prediction_pointer SET updated_at=updated_at');
assert.equal((await run(opened.db, FLIP)).problem, 'flip_refused');
// a fact that moves between the proof and the batch rolls back the marker AND the reopen
const racedFlip = copy('raced-flip');
let moved = false;
let flipping = false;
const racingFlip = {prepare: s => { flipping ||= s.startsWith("UPDATE prediction_serving SET key_scheme='film_id'"); return racedFlip.db.prepare(s); }, batch: async statements => {
 if(!moved && flipping){ moved = true; sql(racedFlip.file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:2','film:3','" + T + "')"); }
 return racedFlip.db.batch(statements);
}};
await assert.rejects(() => run(racingFlip, FLIP));
assert.ok(moved);
assert.equal((await serving(racedFlip.db)).keyScheme, 'legacy');
assert.equal((await MC.readControl(racedFlip.db)).state, 'fenced');

// The flip uses the same judgement: an older legacy version the shadow never took blocks it without evidence, and passes with its own `unproven` row.
const holder = sql(world.file, "SELECT * FROM prediction_pointer WHERE film_id='tmdb_1'")[0];
const unprovenWorld = copy('unproven');
const addOlder = file => sql(file, 'INSERT INTO prediction_lineage (film_id,replaced_at,predicted_rating,taste_profile_version,fingerprint_hash,r2_key,content_sha256,display_json) VALUES (' + ['tmdb_1', T, 3, 3, holder.fingerprint_hash, 'k', OLDER, older.display_json].map(lit).join(',') + ')');
addOlder(unprovenWorld.file);
const refused = await run(unprovenWorld.db, FLIP);
assert.equal(refused.wrote, false);
assert.ok(refused.blockers.includes('missing_version') && refused.blockers.includes('unaccounted_version'), refused.blockers.join());
await unprovenWorld.db.batch([unprovenWorld.db.prepare("INSERT INTO film_prediction_reconciliation (film_id,historical_key,version_ref,kind,content_hash,source_object_key,classification,reason,version_id,generation_event_id,comparator_version,explanation_json,recorded_at) VALUES ('film:1','tmdb_1',?,'prediction',?,NULL,'unproven','unproven',NULL,NULL,1,'{}',?)").bind(OLDER, OLDER, T)]);
const excusedParity = await finalParity(unprovenWorld.db);
assert.ok(!excusedParity.blockers.includes('missing_version') && !excusedParity.blockers.includes('unaccounted_version'), excusedParity.blockers.join());
assert.equal(excusedParity.accounting.unprovenVersions, 1);
// the same evidence, later reclassified to a `lineage` with no version row: the appended decision blocks the gate
const demoted = copy('demoted');
addOlder(demoted.file);
for(const [table, columns, extra] of [['film_prediction_reconciliation', 'kind,content_hash,source_object_key,', "'prediction'," + q(OLDER) + ',NULL,'], ['film_prediction_reconciliation_decision', 'decision_seq,', '1,']])
 sql(demoted.file, 'INSERT INTO ' + table + ' (film_id,historical_key,version_ref,' + columns + 'classification,reason,version_id,generation_event_id,comparator_version,explanation_json,recorded_at) VALUES (' + ["'film:1'", "'tmdb_1'", q(OLDER)].join(',') + ',' + extra + (table.endsWith('decision') ? "'lineage','superseded'" : "'unproven','unproven'") + ",NULL,NULL,1,'{}'," + q(T) + ')');
const demotedParity = await finalParity(demoted.db);
assert.ok(demotedParity.blockers.includes('missing_version') && demotedParity.blockers.includes('unaccounted_version'), demotedParity.blockers.join());
assert.equal((await run(demoted.db, FLIP)).wrote, false);
const flippedUnproven = await run(unprovenWorld.db, FLIP);
assert.equal(flippedUnproven.wrote, true, JSON.stringify(flippedUnproven));
const flipped = await run(db, FLIP);
assert.equal(flipped.wrote, true, JSON.stringify(flipped));
assert.equal(flipped.control.state, 'open');
assert.deepEqual(flipped.control.modes, {main: 'd1', aux: 'd1'});
assert.deepEqual(flipped.serving, {installed: true, keyScheme: 'film_id', generation: 1, newCommits: 0});
assert.ok(flipped.batch.statements < CUT.FLIP_LIMITS.statements && flipped.batch.parametersPerStatement <= 100, JSON.stringify(flipped.batch));
// new writers are admitted, every legacy queue / pointer / lineage / fingerprint write is refused
await db.batch([db.prepare(MC.writerGuardStatement(true)[0]).bind()]);
await requireAuxD1(db, {DB: db, PREDICTION_DB_REQUIRED: 'on'});
for(const text of ['UPDATE prediction_pointer SET updated_at=updated_at', 'DELETE FROM prediction_pointer', 'DELETE FROM prediction_fingerprint',
 "INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (999,'x',1)", "INSERT INTO prediction_lineage (film_id) VALUES ('x')"])
 assert.throws(() => sql(world.file, text), /legacy_prediction_writes_closed/, text);
assert.equal((await serving(db)).newCommits, 0, 'a refused legacy write is not a new commit');
const cutoverSeam = createServingCutover(db);
assert.deepEqual(await cutoverSeam.read(), {state: 'open', keyScheme: 'film_id', generation: 1});
const guard = async generation => { const g = cutoverSeam.guard(generation); return Object.values(await db.prepare(g.condition).bind(...g.binds).first())[0]; };
assert.deepEqual([await guard(1), await guard(0)], [1, 0]);
const routed = createPredictionWiring(MARKER_SEAM);
assert.deepEqual(await routed.route({DB: db}), {route: 'film_id', token: 'serving:1'});
assert.equal((await run(db, ['--status'])).serving.keyScheme, 'film_id');
assert.ok((await run(db, ['--status'])).fenceBlockers.includes('serving_film_id'));

// reversal while nothing was committed under film_id
const reversible = copy('reversible');
const back = await run(reversible.db, ['--unflip', '--confirm', 'unflip', '--generation', '1']);
assert.deepEqual(back.serving, {installed: true, keyScheme: 'legacy', generation: 2, newCommits: 0});
sql(reversible.file, 'UPDATE prediction_pointer SET updated_at=updated_at');
assert.deepEqual(await createServingCutover(reversible.db).read(), {state: 'closed', keyScheme: 'legacy', generation: 2});
for(const ending of ['completed','abandoned']){
 const canary=copy('canary-'+ending);
 await unflipAfterCanary({file:canary.file,db:canary.db,profileHash:PROFILE,ending,bodies:world.objects,unflip:()=>run(canary.db,['--unflip','--confirm','unflip','--generation','1'],{now:()=>Date.now()})});
}
// after the first new commit there is no way back
sql(world.file, 'UPDATE film_prediction_pointer SET updated_at=updated_at');
assert.equal((await serving(db)).newCommits, 1);
await assert.rejects(() => run(db, ['--unflip', '--confirm', 'unflip', '--generation', '1']));
assert.throws(() => sql(world.file, "UPDATE prediction_serving SET key_scheme='legacy', generation=2"), /closed_after_new_commit/);
assert.equal((await serving(db)).keyScheme, 'film_id');
console.log('prediction shadow final parity: ok');
// ---- P11a W5: the built Worker on this fenced and flipped world. --------------------------------------------------------------------------------------------------------------------------------
const {runtimeEndToEnd}=await import('./film-prediction-runtime-e2e-lib.mjs');
const {consumersAfterFlip}=await import('./film-prediction-runtime-consumers-lib.mjs');
const {tasteProfilePreviewCounts}=await import('./taste-profile-preview-lib.mjs');
// The start over many Films (on copies, before the run below): bounded D1 round trips and the same inputs.
const {setwiseStart}=await import('./film-prediction-start-setwise-lib.mjs');
await setwiseStart({file:world.file,profileHash:PROFILE});
// A failed start releases what it took (on copies).
const {failedStart}=await import('./film-prediction-start-failure-lib.mjs');
await failedStart({file:world.file,profileHash:PROFILE});
// ADR 0180: a turned-away start (on a copy).
const {turnedAway}=await import('./film-prediction-turned-away-lib.mjs');
await turnedAway({file:world.file,profileHash:PROFILE});
const {formatStorm}=await import('./film-prediction-storm-lib.mjs');
await formatStorm({file:world.file,profileHash:PROFILE});
const {pendingDelivery}=await import('./film-prediction-delivery-lib.mjs');
await pendingDelivery({file:world.file,profileHash:PROFILE});
const {executorCase}=await import('./film-prediction-executor-lib.mjs');
await executorCase({file:world.file,profileHash:PROFILE});
// AIR-748 residual: interruption, replay and the mixed held stage on the wired runner (copies of the same world).
const {heldRecovery}=await import('./film-prediction-held-recovery-lib.mjs');
await heldRecovery({file:world.file,profileHash:PROFILE});
// AIR-892: Task ownership and lease expiry on the film.id route (on copies).
const {taskOwnership}=await import('./film-prediction-task-ownership-lib.mjs');
await taskOwnership({file:world.file,profileHash:PROFILE});
// ADR 0245 decision 10: the owner's recovery intent on the wired Worker (a copy of the same world).
const {recoveryAtFilmId}=await import('./film-prediction-recovery-lib.mjs');
await recoveryAtFilmId({file:world.file,profileHash:PROFILE});
await runtimeEndToEnd({file:world.file,db:world.db,profileHash:PROFILE,after:async context=>{await tasteProfilePreviewCounts(context);await consumersAfterFlip(context);}});
