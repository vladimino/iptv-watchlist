// AIR-832 (ADR 0245 node P1): migration 0064, the inert relational Predictions model keyed by film.id. Offline scratch sqlite only: refusals (wrong predecessor, partial schema),
// additive and inert apply, FK / unique / immutability constraints, content-vs-generation, exact binding, pointer / lineage / basis semantics, the P0 identity and ledger
// fixtures loaded into the real tables (parity by version and generation), real query plans of ADR 0245 section 3, and the measured profile body bound (decision 11).
// No oracle result is runtime conformance: nothing in src/ reads or writes these tables (asserted below); P2 delivers the repository.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as P0 from './prediction-p0/index.mjs';
import {valueDigest, storedValue} from '../src/film-metadata-provenance.js';

const M64 = fs.readFileSync('migrations/0064_film_predictions_relational.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
const count = (file, table) => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const plan = (file, query) => { const r = run(file, 'EXPLAIN QUERY PLAN ' + query + ';'); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout).split('\n').map(l => l.replace(/^[|`\\\-\s]+/, '')).filter(l => l && l !== 'QUERY PLAN'); };

const NEW_OBJECTS = [
  'film_prediction_fingerprint', 'film_prediction_fingerprint_generation', 'film_prediction_generation_replay', 'film_prediction_generation_by_content', 'film_prediction_version',
  'film_prediction_assessment', 'film_prediction_basis', 'film_prediction_basis_by_version', 'film_prediction_basis_by_generation', 'film_prediction_pointer', 'film_prediction_pointer_conflict',
  'film_prediction_lineage', 'film_prediction_lineage_by_time', 'film_prediction_reconciliation', 'film_prediction_retry', 'film_prediction_retry_by_attempts', 'film_prediction_retry_by_time',
  'prediction_profile_record', 'prediction_profile_record_active', 'prediction_profile_chunk',
];
const TABLES = ['film_prediction_fingerprint', 'film_prediction_fingerprint_generation', 'film_prediction_version', 'film_prediction_assessment', 'film_prediction_basis', 'film_prediction_pointer', 'film_prediction_lineage', 'film_prediction_reconciliation', 'film_prediction_retry', 'prediction_profile_record', 'prediction_profile_chunk'];

// ---- No runtime reader or writer: the schema is inert whether or not the tables exist --------------------------------------------------------------------------
// ADR 0245 decision 10: the owner recovery intent reads the current relational tokens (read only) under `film_id`.
// AIR-1271: the owner-run Airing Rarity fill reads the current pointer and version (read only) to count likely rare finds in its calibration.
// AIR-1298 (ADR 0152 amendment 1): the Film card and the stuck list read the pointer, version and retry rows; «Вернуть в очередь» removes one exhausted retry row.
// AIR-1192: the profile record tables have live readers and writers (the profile store, its owner switch and the publisher of a switched store); they change nothing until that switch.
{
  const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const hits = [...walk('src'), ...walk('scripts')]
    .filter(f => /\.(m?js|html|sql)$/.test(f)).filter(f => ![path.join('src', 'mcp-tools', 'analytics.js'), path.join('src', 'film-prediction-repository.js'), path.join('src', 'film-prediction-selection.js'), path.join('src', 'film-prediction-computed-diagnostics.js'), path.join('src', 'film-prediction-baseline.js'), path.join('src', 'film-prediction-work-providers.js'), path.join('src', 'film-prediction-runtime.js'), path.join('src', 'prediction-recovery-intent.js'), path.join('scripts', 'finds-parity.mjs'), path.join('scripts', 'prediction-view-scoped-measure.mjs'), path.join('scripts', 'prediction-baseline-production.mjs'), path.join('scripts', 'footer-memory-profile.mjs'), path.join('scripts', 'air-854-availability-providers-workerd.mjs'), path.join('scripts', 'prediction-shadow-schema-candidate.mjs'), path.join('scripts', 'd1-migration-window-production.mjs'), path.join('scripts', 'air-891-selection-scale.mjs'), path.join('src', 'published-epg.js'), path.join('src', 'prediction-profile-store.js'), path.join('src', 'taste-profile-store-operator.js'), path.join('src', 'prediction-d1.js'), path.join('src', 'film-prediction-export.js'), path.join('src', 'film-history-sources.js'), path.join('src', 'admin', 'film-prediction.js'), path.join('scripts', 'airing-rarity-fill.mjs'), path.join('scripts', 'tmdb-tv-identity-plan.mjs')].includes(f)).filter(f => { let text = fs.readFileSync(f, 'utf8'); if ([path.join('src', 'prediction-research-store.js'), path.join('src', 'prediction-executor-sources.js'), path.join('src', 'prediction-executor.js')].includes(f)) text = text.replaceAll('film_prediction_research', ''); return /film_prediction_|prediction_profile_chunk|prediction_profile_record/.test(text); });
  assert.deepEqual(hits, [], 'no runtime source or script references the new tables (the dormant P2 repository, the dormant P5 selection planner, the dormant P17d computed diagnostics, the dormant P10 baseline and its offline operator, the dormant P11a W1 work relations, the inert P8 production caller/schema package, the offline X3 cost measurement, the offline AIR-891 selection cost harness, the numbered 0084-0086 apply window, (the ADR 0318 research store may name only its own migration 0117 table, which shares the prefix) are the allowed exceptions)');
  // AIR-891: the Finds page at the `film_id` route applies its floor and order before the LIMIT, so its one read statement joins the pointer and the current version; nothing else there names them.
  // AIR-1166: analytics_query reads versions, their bound content and the current pointer by film.id at the `film_id` route; it only reads.
  const analytics = fs.readFileSync(path.join('src', 'mcp-tools', 'analytics.js'), 'utf8').split('\n').filter(line => !line.trimStart().startsWith('//') && /film_prediction_|prediction_profile_chunk|prediction_profile_record/.test(line));
  assert.equal(analytics.length, 3, 'the versions, the bound content and the current pointer statements');
  assert.ok(analytics.every(line => !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/.test(line)), 'and they only read');
  const finds = fs.readFileSync(path.join('src', 'published-epg.js'), 'utf8').split('\n').filter(line => !line.trimStart().startsWith('//') && /film_prediction_|prediction_profile_chunk|prediction_profile_record/.test(line));
  assert.equal(finds.length, 1, 'the Finds page names the tables on one line: the read join shared by its page statement and its kept candidate set');
  assert.match(finds[0], /^const FINDS_FILM_PREDICTION=" CROSS JOIN /, 'and only in its read join');
  assert.doesNotMatch(finds[0], /INSERT|UPDATE|DELETE/);
  // AIR-921: the offline profiler only COUNTS statements that name the tables (one classifier pattern); it issues no statement of its own on them.
  const profiler = fs.readFileSync(path.join('scripts', 'footer-memory-profile.mjs'), 'utf8').split('\n').filter(line => /film_prediction_|prediction_profile_chunk|prediction_profile_record/.test(line));
  assert.equal(profiler.length, 1, 'the profiler names the tables on one line');
  assert.match(profiler[0], /RELATIONAL_PREDICTION = \/\\bfilm_prediction_\[a-z_\]\+\\b\//, 'and only in its statement classifier');
  // AIR-854: the offline cost measurement holds every Hot Film by retry rows in the disposable local database it builds itself, to price a selection that fills behind Hot.
  const measurement = fs.readFileSync(path.join('scripts', 'air-854-availability-providers-workerd.mjs'), 'utf8').split('\n').filter(line => /film_prediction_|prediction_profile_chunk|prediction_profile_record/.test(line));
  assert.equal(measurement.length, 1, 'the measurement names the tables on one line');
  assert.match(measurement[0], /INSERT INTO film_prediction_retry \(/, 'and only to hold Films in its own database');
}

// ---- Refusals and an additive, inert apply -------------------------------------------------------------------------------------------------------------------
const v63 = migrated(63);
assert.equal(version(v63), 63);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M64).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(62)), 'version 62');
{
  // An older database whose stamp was only raised to 63 lacks the receipt measurement columns (v62 shape), the Events authority marker (v61) or the typed refusal ledger (v60). The guard checks the contract, not the number.
  for (const [from, label] of [[62, 'a version 62 shape stamped 63'], [61, 'a version 61 shape stamped 63'], [60, 'a version 60 shape stamped 63']]) {
    const stamped = copyOf(migrated(from));
    exec(stamped, "UPDATE schema_contract SET version=63 WHERE id=1;");
    refuse(stamped, label);
  }
}
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing film_search_term', 'DROP TABLE film_search_term;'],
  ['missing prediction_profile', 'DROP TABLE prediction_profile;'],
  ['missing film', 'PRAGMA foreign_keys=OFF; DROP TABLE film;'],
  ['missing film_redirect', 'DROP TABLE film_redirect;'],
  ['missing film_metadata', 'DROP TABLE film_metadata;'],
  ['missing film_person_credit', 'DROP TABLE film_person_credit;'],
  ['missing person', 'PRAGMA foreign_keys=OFF; DROP TABLE person;'],
  ['missing film_search_sort', 'DROP TABLE film_search_sort;'],
  ['missing prediction_pointer', 'DROP TABLE prediction_pointer;'],
  ['missing prediction_fingerprint', 'DROP TABLE prediction_fingerprint;'],
  ['missing prediction_lineage', 'DROP TABLE prediction_lineage;'],
  // The predecessor guard names the indexes it depends on: a v63 whose index is gone is refused, not silently completed.
  ['missing index film_search_term_by_film', 'DROP INDEX film_search_term_by_film;'],
  // The defining objects of version 61 (the typed refusal ledger): each one missing is refused, the database unchanged.
  ...['film_identity_evidence_insert_open', 'film_identity_evidence_lookup_open', 'film_identity_evidence_insert_conflict', 'film_identity_evidence_no_update', 'film_identity_evidence_no_delete', 'film_identity_evidence_insert_shape',
    'film_identity_evidence_source_order', 'film_identity_evidence_film_bound', 'film_identity_evidence_scope_target', 'film_identity_evidence_supersedes_target', 'film_identity_evidence_scope_arrival',
    'discovery_decision_history_commit_fence', 'film_external_id_bridge_claim_commit_fence'].map(n => ['missing v61 trigger ' + n, `DROP TRIGGER ${n};`]),
  ...['film_identity_evidence_subject', 'film_identity_evidence_object', 'film_identity_evidence_scope', 'film_identity_evidence_superseded_once', 'film_identity_evidence_scope_ref'].map(n => ['missing v61 index ' + n, `DROP INDEX ${n};`]),
  // The defining objects of version 63 (the receipt effect measurement): each trigger and index missing is refused, the database unchanged; the measurement columns are covered by the stamped older shapes below.
  ...['canonical_write_receipt_measure_insert', 'canonical_write_receipt_measure_shape', 'canonical_write_receipt_measure_witness', 'film_metadata_provenance_measure_gate'].map(n => ['missing v63 trigger ' + n, `DROP TRIGGER ${n};`]),
  ...['canonical_write_receipt_measure_run', 'canonical_write_receipt_measure_gen'].map(n => ['missing v63 index ' + n, `DROP INDEX ${n};`]),
  // The defining objects of version 62 (the Events authority marker): each one missing is refused, the database unchanged.
  ...['event_authority', 'event_authority_assert'].map(n => ['missing v62 table ' + n, `PRAGMA foreign_keys=OFF; DROP TABLE ${n};`]),
  ...['event_authority_assert_insert', 'event_authority_one_way', 'event_authority_chain', 'event_authority_no_replace', 'event_authority_keep'].map(n => ['missing v62 trigger ' + n, `DROP TRIGGER ${n};`]),
  ['leftover of the v61 rebuild', 'CREATE TABLE film_identity_evidence_v61 (x INTEGER);'],
  ['missing index film_search_sort_order', 'DROP INDEX film_search_sort_order;'],
  ['missing index film_person_credit_order', 'DROP INDEX film_person_credit_order;'],
  ['missing film_metadata_field', 'DROP TABLE film_metadata_field;'],
  ['version 64 already', 'UPDATE schema_contract SET version=64 WHERE id=1;'],
  ['no downgrade guard', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ...NEW_OBJECTS.filter(n => TABLES.includes(n)).map(n => ['partial schema: table ' + n, `CREATE TABLE ${n} (x INTEGER);`]),
  ['partial schema: index name taken', 'CREATE INDEX film_prediction_retry_by_time ON film (updated_at);'],
  ['partial schema: foreign name pattern', 'CREATE TABLE film_prediction_extra (x INTEGER);'],
  ['partial schema: profile record name pattern', 'CREATE TABLE prediction_profile_record_extra (x INTEGER);'],
  ['partial schema: profile chunk name pattern', 'CREATE INDEX prediction_profile_chunk_stray ON film (updated_at);'],
  ['partial schema: trigger name pattern', 'CREATE TRIGGER film_prediction_stray BEFORE DELETE ON film BEGIN SELECT 1; END;'],
]) { const file = copyOf(v63); exec(file, statement); refuse(file, label); }

// Seed legacy rows of every authority the new model must not touch, then apply.
const SEED = `
INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:1',1,'Amélie','2026-12-05T00:00:00.000Z'),('film:2',1,'Léon','2026-12-05T00:00:00.000Z');
INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json)
 VALUES ('tmdb_1',1,'${P0.hashOf('legacy-profile')}','${P0.hashOf('legacy-fp')}',1,1,3.5,'predictions/tmdb_1.json','${P0.hashOf('legacy-body')}','2026-12-05T00:00:00.000Z','{"predictedRating":3.5}');
INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (1,'${P0.hashOf('legacy-profile')}',1,'2026-12-05T00:00:00.000Z','enrichment/profile/versions/1.json','${P0.hashOf('legacy-record')}',NULL);`;
const before = names(v63);
const legacyObjects = sql(v63, "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const full = copyOf(v63);
exec(full, 'PRAGMA foreign_keys=ON;\n' + SEED);
const legacyRows = Object.fromEntries(['film', 'prediction_pointer', 'prediction_profile', 'prediction_fingerprint', 'prediction_lineage', 'prediction_queue', 'prediction_domain_authority'].map(t => [t, sql(full, `SELECT * FROM ${t}`)]));
exec(full, M64);
assert.equal(version(full), 64);
const added = names(full).filter(n => !before.includes(n));
assert.deepEqual(added.filter(n => !/_no_(update|delete)$|_invalidate_only$|_baseline_never|_lineage_not_current$|_owner_fixed$|_active_only$|_within_count$/.test(n)).sort(), [...NEW_OBJECTS].sort(), 'exactly the tables and indexes of the card, plus guard triggers');
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.deepEqual(sql(full, "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name IN (" + legacyObjects.map(o => "'" + o.name + "'").join(',') + ') ORDER BY name'), legacyObjects, 'no existing object definition changed');
for (const [table, rows] of Object.entries(legacyRows)) assert.deepEqual(sql(full, `SELECT * FROM ${table}`), rows, `${table}: legacy rows are byte-identical after the apply`);
for (const table of TABLES) assert.equal(count(full, table), 0, `${table} is empty: no backfill, no writer`);
assert.notEqual(run(full, 'UPDATE schema_contract SET version=63 WHERE id=1;').status, 0, 'no downgrade');
refuse(copyOf(full), 'second apply');
{
  const terminal = Math.max(...fs.readdirSync('migrations').filter(n => /^\d{4}_.*\.sql$/.test(n)).map(n => Number(n.slice(0, 4))));
  assert.ok(terminal >= 64);
  assert.equal(version(migrated(64)), 64, 'the chain through 0064 ends at 64');
  const chain = migrated();
  assert.equal(version(chain), terminal, 'the full discovered chain ends at the discovered terminal version');
  assert.ok(NEW_OBJECTS.every(n => names(chain).includes(n)), 'the objects of 0064 are in every later chain');
}

// ---- Constraints ---------------------------------------------------------------------------------------------------------------------------------------------
const T = '2026-12-05T12:00:00.000Z', T2 = '2026-12-06T12:00:00.000Z';
const H = label => P0.hashOf(label);
const q = v => v === null ? 'NULL' : typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
const insert = (table, row) => `INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(q).join(',')});`;
const fp = (film, label, extra = {}) => insert('film_prediction_fingerprint', {film_id: film, fingerprint_hash: H(label), features_json: '{"f":"' + label + '"}', content_sha256: H('body:' + label), created_at: T, ...extra});
const gen = (film, id, label, extra = {}) => insert('film_prediction_fingerprint_generation', {film_id: film, generation_event_id: id, fingerprint_hash: H(label), schema_version: 1, prompt_version: 1, origin: 'submit', run_id: 'run-' + id, input_digest: 'digest-' + id, discriminator: 0, produced: 'generated', generated_at: T, created_at: T, ...extra});
const ver = (film, id, genId, label, extra = {}) => insert('film_prediction_version', {film_id: film, version_id: H('version:' + id), predicted_rating: 3.5, probability_4plus: 0.45, confidence: 'medium', profile_version: 1, profile_hash: H('profile-a'), prediction_prompt_version: 1, run_id: 'run-' + id, generated_at: T,
  bound_fingerprint_generation_id: genId, bound_fingerprint_hash: H(label), bound_fingerprint_schema_version: 1, payload_json: '{"predictedRating":3.5}', payload_sha256: H('payload:' + id), created_at: T, ...extra});
const ptr = (film, id, genId, extra = {}) => insert('film_prediction_pointer', {film_id: film, state: 'present', version_id: H('version:' + id), current_fingerprint_generation_id: genId, reason: null, updated_at: T, ...extra});
const BASE = fp('film:1', 'c1') + gen('film:1', 'g1', 'c1') + ver('film:1', 'v1', 'g1', 'c1') + fp('film:2', 'c2') + gen('film:2', 'g2', 'c2') + ver('film:2', 'v2', 'g2', 'c2');
const base = copyOf(full);
exec(base, 'PRAGMA foreign_keys=ON;\n' + BASE);
const bad = (statement, label, message) => { const file = copyOf(base); const r = run(file, 'PRAGMA foreign_keys=ON;\n' + statement); assert.notEqual(r.status, 0, label + ' is refused'); if (message) assert.match(String(r.stderr), message, label + ': the refusal names its reason'); };
const ok = (statement, label) => { const file = copyOf(base); const r = run(file, 'PRAGMA foreign_keys=ON;\n' + statement); assert.equal(r.status, 0, (label || statement) + ': ' + r.stderr); return file; };

// fingerprint content
ok(fp('film:1', 'c9'), 'a new content row');
bad(fp('film:404', 'c9'), 'content of an unknown Film', /FOREIGN KEY/);
bad(fp('film:1', 'c1'), 'a second row of one content', /UNIQUE|PRIMARY/);
bad(fp('film:1', 'c9', {fingerprint_hash: 'xyz'}), 'a malformed hash');
bad(fp('film:1', 'c9', {fingerprint_hash: 'A'.repeat(64)}), 'an upper-case hash');
bad(fp('film:1', 'c9', {features_json: 'not json'}), 'a body that is not JSON');
bad(fp('film:1', 'c9', {features_json: '"' + 'x'.repeat(12000) + '"'}), 'a body beyond 12,000 characters (the existing validator bound)');
ok(fp('film:1', 'c9', {features_json: '"' + 'x'.repeat(11998) + '"'}), 'a body of exactly 12,000 characters');
ok(fp('film:1', 'c1').replace("'film:1'", "'film:2'"), 'equal content under another Film is its own row (ownership by film.id)');

// generation: content identity is not generation identity
ok(gen('film:1', 'g1b', 'c1'), 'a second occurrence of identical content is a NEW generation row, never a collapse into the first');
ok(gen('film:1', 'g1b', 'c1', {run_id: 'run-g1', input_digest: 'digest-g1', discriminator: 1}), 'the same submit identity with another discriminator is an independent regeneration');
bad(gen('film:1', 'g1b', 'c1', {run_id: 'run-g1', input_digest: 'digest-g1'}), 'an exact replay under a different event id', /UNIQUE/);
bad(gen('film:1', 'g1', 'c1', {run_id: 'other', input_digest: 'digest-other'}), 'a duplicate event id', /UNIQUE|PRIMARY/);
bad(gen('film:1', 'g1c', 'nope'), 'a generation of content that does not exist', /FOREIGN KEY/);
bad(gen('film:2', 'g1c', 'c1'), 'a generation that cites another Film’s content', /FOREIGN KEY/);
bad(gen('film:1', 'g1c', 'c1', {schema_version: 0}), 'schema 0');
bad(gen('film:1', 'g1c', 'c1', {run_id: null}), 'a generated occurrence without its run');
bad(gen('film:1', 'g1c', 'c1', {input_digest: null}), 'a generated occurrence without its input digest');
bad(gen('film:1', 'g1c', 'c1', {generated_at: null}), 'a generated occurrence without generatedAt (the ADR 0165 token)');
bad(gen('film:1', 'g1c', 'c1', {produced: 'unknown'}), 'a generated occurrence that claims produced=unknown');
bad(gen('film:1', 'g1c', 'c1', {produced: 'partial'}), 'partial without its regenerated fields');
ok(gen('film:1', 'g1c', 'c1', {produced: 'partial', produced_fields_json: '["genres"]'}), 'partial with its regenerated fields');
bad(gen('film:1', 'g1c', 'c1', {produced_fields_json: '["genres"]'}), 'regenerated fields on a non-partial occurrence');
const legacy = {origin: 'legacy_import', run_id: null, input_digest: null, produced: 'unknown', generated_at: null, prompt_version_source: 'defaulted_absent'};
ok(gen('film:1', 'gl', 'c1', legacy), 'a legacy import with no provable provenance: produced=unknown, prompt version 1 defaulted, no run, never a fabricated generation');
bad(gen('film:1', 'gl', 'c1', {...legacy, prompt_version: 2}), 'an unknown legacy import with an invented prompt version');
// The prompt stamp and the produced value are independent facts (second review): absence of produced does not prove absence of the stamp, and a defaulted stamp is version 1 whatever produced is.
ok(gen('film:1', 'gl2', 'c1', {...legacy, prompt_version: 2, prompt_version_source: 'recorded'}), 'an unknown-produced legacy import keeps a proven recorded stamp (prompt 2)');
ok(gen('film:1', 'gl3', 'c1', {...legacy, prompt_version: 1, prompt_version_source: 'recorded'}), 'an unknown-produced legacy import with a recorded stamp of 1');
bad(gen('film:1', 'gl', 'c1', {...legacy, prompt_version: 2, prompt_version_source: 'defaulted_absent'}), 'an unknown-produced import that defaults an absent stamp to 2 (a default is 1)');
bad(gen('film:1', 'gl', 'c1', {origin: 'legacy_import', run_id: null, input_digest: null, produced: 'generated', generated_at: T, prompt_version: 2, prompt_version_source: 'defaulted_absent'}), 'a known generated import that defaults an absent stamp to 2');
bad(gen('film:1', 'gl', 'c1', {origin: 'legacy_import', run_id: null, input_digest: null, produced: 'partial', produced_fields_json: '["genres"]', generated_at: T, prompt_version: 3, prompt_version_source: 'defaulted_absent'}), 'a known partial import that defaults an absent stamp to 3');
ok(gen('film:1', 'gl4', 'c1', {origin: 'legacy_import', run_id: null, input_digest: null, produced: 'generated', generated_at: T, prompt_version: 1, prompt_version_source: 'defaulted_absent'}), 'a known generated import with an absent stamp: defaulted 1');
bad(gen('film:1', 'gl5', 'c1', {prompt_version: 2, prompt_version_source: 'defaulted_absent'}), 'a new submit that defaults its stamp');
bad(gen('film:1', 'gl', 'c1', {...legacy, run_id: 'r'}), 'a legacy import with an invented run');
bad(gen('film:1', 'gl', 'c1', {...legacy, input_digest: 'd'}), 'a legacy import with an invented input digest');
bad(gen('film:1', 'gl', 'c1', {...legacy, discriminator: 1}), 'a legacy import with an invented discriminator');
bad(gen('film:1', 'gl', 'c1', {...legacy, produced_fields_json: '["genres"]'}), 'an unknown legacy import with regenerated fields');
bad(gen('film:1', 'gl', 'c1', {...legacy, legacy_record_json: '[1]'}), 'a legacy record that is not an object');
// Known legacy provenance is imported as known (the review finding): generated and partial records keep how and when they were produced, with the verbatim record as evidence.
const KNOWN = {origin: 'legacy_import', run_id: null, input_digest: null, discriminator: 0};
ok(gen('film:1', 'gk1', 'c1', {...KNOWN, produced: 'generated', generated_at: T, prompt_version: 2, prompt_version_source: 'recorded', legacy_record_json: '{"filmId":"tmdb_1","produced":"generated","fingerprintPromptVersion":2,"previous":null}'}), 'a known generated legacy record keeps its recorded prompt version, generatedAt and verbatim record');
ok(gen('film:1', 'gk2', 'c1', {...KNOWN, produced: 'generated', generated_at: T, prompt_version: 1, prompt_version_source: 'defaulted_absent', legacy_record_json: '{"filmId":"tmdb_1","produced":"generated"}'}), 'a known generated legacy record with an absent prompt stamp: version 1 by the ADR 0035 default, marked defaulted_absent');
ok(gen('film:1', 'gk3', 'c1', {...KNOWN, produced: 'partial', produced_fields_json: '["genres","year"]', generated_at: T, legacy_record_json: '{"produced":"partial","fields":["genres","year"]}'}), 'a known partial legacy record keeps its regenerated fields');
ok(gen('film:1', 'gk4', 'c1', {...KNOWN, produced: 'generated', generated_at: T, legacy_record_json: null}), 'a known legacy occurrence without a stored verbatim record');
bad(gen('film:1', 'gk5', 'c1', {...KNOWN, produced: 'generated', generated_at: null}), 'known legacy provenance without its generatedAt');
ok(gen('film:1', 'gk5', 'c1', {...KNOWN, produced: 'partial', generated_at: T}), 'a partial legacy record whose fields were never stored is still imported as partial (fields unknown, nothing invented)');
bad(gen('film:1', 'gk5', 'c1', {run_id: 'r', input_digest: 'd', legacy_record_json: '{}'}), 'a new submit that carries a legacy record');
bad(gen('film:1', 'gk5', 'c1', {prompt_version_source: 'defaulted_absent'}), 'a new submit with a defaulted stamp (a new submit records its stamp)');
bad(gen('film:1', 'gk5', 'c1', {origin: 'invented'}), 'an unknown origin');
{
  // A restoration is not a generation occurrence: the legacy shape produced='restored' has no row here. It is reconciliation evidence only (asserted with the fixtures below).
  bad(gen('film:1', 'gr', 'c1', {...KNOWN, produced: 'restored', generated_at: T}), "produced='restored' is not an occurrence");
}
ok(gen('film:1', 'gi', 'c1', {invalidated_at: T2}), 'an occurrence may be recorded as already invalidated (an imported fact)');
bad(gen('film:1', 'gx', 'c1', {evidence_json: '{broken'}), 'evidence that is not JSON');

// generation: invalidated_at is the one legitimate mutation, once, for the occurrence it names
{
  const file = ok(gen('film:1', 'g1b', 'c1') + ptr('film:1', 'v1', 'g1'), 'setup');
  exec(file, `UPDATE film_prediction_fingerprint_generation SET invalidated_at='${T2}' WHERE film_id='film:1' AND generation_event_id='g1';`);
  assert.equal(sql(file, "SELECT invalidated_at FROM film_prediction_fingerprint_generation WHERE generation_event_id='g1'")[0].invalidated_at, T2, 'the invalidation is recorded');
  assert.equal(sql(file, "SELECT invalidated_at FROM film_prediction_fingerprint_generation WHERE generation_event_id='g1b'")[0].invalidated_at, null, 'it names the occurrence, not the shared content row nor a sibling occurrence of identical content');
  for (const statement of [
    `UPDATE film_prediction_fingerprint_generation SET invalidated_at='2026-12-07T12:00:00.000Z' WHERE generation_event_id='g1'`,
    `UPDATE film_prediction_fingerprint_generation SET invalidated_at=NULL WHERE generation_event_id='g1'`,
    `UPDATE film_prediction_fingerprint_generation SET prompt_version=2 WHERE generation_event_id='g1b'`,
    `UPDATE film_prediction_fingerprint_generation SET invalidated_at='${T2}', generated_at='${T2}' WHERE generation_event_id='g1b'`,
    `UPDATE film_prediction_fingerprint_generation SET evidence_json='{}' WHERE generation_event_id='g1b'`,
    `UPDATE film_prediction_fingerprint_generation SET legacy_record_json='{}' WHERE generation_event_id='g1b'`,
    `UPDATE film_prediction_fingerprint_generation SET prompt_version_source='defaulted_absent' WHERE generation_event_id='g1b'`,
    `DELETE FROM film_prediction_fingerprint_generation WHERE generation_event_id='g1b'`,
  ]) assert.notEqual(run(file, statement).status, 0, statement + ' is refused');
}

// version: exact binding to one generation (id, hash and schema version together)
ok(ver('film:1', 'v1b', 'g1', 'c1'), 'a second version bound to the same generation');
bad(ver('film:1', 'v1b', 'g1', 'c2'), 'a binding with another content hash than the generation holds', /FOREIGN KEY/);
bad(ver('film:1', 'v1b', 'g1', 'c1', {bound_fingerprint_schema_version: 2}), 'a binding with another schema version', /FOREIGN KEY/);
bad(ver('film:1', 'v1b', 'g2', 'c2'), 'a binding to another Film’s generation', /FOREIGN KEY/);
bad(ver('film:1', 'v1b', 'nope', 'c1'), 'a binding to a generation that does not exist', /FOREIGN KEY/);
bad(ver('film:404', 'v1b', 'g1', 'c1'), 'a version of an unknown Film', /FOREIGN KEY/);
bad(ver('film:1', 'v1', 'g1', 'c1'), 'a duplicate (film_id, version_id)', /UNIQUE|PRIMARY/);
bad(ver('film:1', 'v1b', 'g1', 'c1', {predicted_rating: 0}), 'a rating below 0.5');
bad(ver('film:1', 'v1b', 'g1', 'c1', {predicted_rating: 5.5}), 'a rating above 5');
bad(ver('film:1', 'v1b', 'g1', 'c1', {predicted_rating: 3.3}), 'a rating off the half-star step');
bad(ver('film:1', 'v1b', 'g1', 'c1', {probability_4plus: 1.1}), 'a probability above 1');
bad(ver('film:1', 'v1b', 'g1', 'c1', {confidence: 'certain'}), 'an unknown confidence');
bad(ver('film:1', 'v1b', 'g1', 'c1', {payload_json: '[1]'}), 'a payload that is not an object');
bad(ver('film:1', 'v1b', 'g1', 'c1', {version_id: 'not-a-hash'}), 'a version id that is not a content hash');
ok(ver('film:1', 'v1b', 'g1', 'c1', {run_id: null, generated_at: null}), 'a legacy version without run or generatedAt');
for (const statement of [
  `UPDATE film_prediction_version SET predicted_rating=4 WHERE film_id='film:1'`,
  `UPDATE film_prediction_version SET bound_fingerprint_generation_id='g2' WHERE film_id='film:1'`,
  `DELETE FROM film_prediction_version WHERE film_id='film:1'`,
  `UPDATE film_prediction_fingerprint SET features_json='{}' WHERE film_id='film:1'`,
  `DELETE FROM film_prediction_fingerprint WHERE film_id='film:1'`,
]) assert.notEqual(run(base, statement).status, 0, statement + ' is refused (immutable)');
{
  // A generation or content row that a version references can never be removed: the binding is evidence.
  assert.notEqual(run(base, "DELETE FROM film_prediction_fingerprint_generation WHERE generation_event_id='g1'").status, 0);
}

// assessment: child of one version, at most 3,000 bytes
ok(insert('film_prediction_assessment', {film_id: 'film:1', version_id: H('version:v1'), assessment_json: '{"a":1}', created_at: T}), 'an assessment');
bad(insert('film_prediction_assessment', {film_id: 'film:1', version_id: H('version:v1'), assessment_json: '{"a":"' + 'x'.repeat(2995) + '"}', created_at: T}), 'an assessment beyond 3,000 bytes');
ok(insert('film_prediction_assessment', {film_id: 'film:1', version_id: H('version:v1'), assessment_json: '{"a":"' + 'x'.repeat(2992) + '"}', created_at: T}), 'an assessment of exactly 3,000 bytes');
bad(insert('film_prediction_assessment', {film_id: 'film:1', version_id: H('version:v1'), assessment_json: '{"a":"' + 'я'.repeat(1500) + '"}', created_at: T}), 'the bound counts bytes, not characters');
bad(insert('film_prediction_assessment', {film_id: 'film:1', version_id: H('version:none'), assessment_json: '{}', created_at: T}), 'an assessment of an unknown version', /FOREIGN KEY/);
bad(insert('film_prediction_assessment', {film_id: 'film:2', version_id: H('version:v1'), assessment_json: '{}', created_at: T}), 'an assessment of another Film’s version', /FOREIGN KEY/);
bad(insert('film_prediction_assessment', {film_id: 'film:1', version_id: H('version:v1'), assessment_json: '{}', created_at: T}) + insert('film_prediction_assessment', {film_id: 'film:1', version_id: H('version:v1'), assessment_json: '{}', created_at: T}), 'two assessments of one version', /UNIQUE|PRIMARY/);

// basis: exactly one owner, a closed role, generated_with is never accompanied by an observed baseline
const PRESENT = {basis_version: 1, year_state: 'present', year_digest: H('y'), year_digest_source: 'field_row', runtime_state: 'present', runtime_digest: H('r'), runtime_digest_source: 'field_row', synopsis_state: 'present', synopsis_digest: H('s'), synopsis_digest_source: 'field_row',
  genres_state: 'present', genres_digest: H('g'), genres_digest_source: 'field_row', original_title_state: 'present', original_title: 'Amélie', credits_state: 'present', credits_signature: 'actor:person:a|director:person:d', credits_people_version: 1};
const UNKNOWN = {basis_version: 1, year_state: 'unknown', year_digest: null, year_digest_source: null, runtime_state: 'unknown', runtime_digest: null, runtime_digest_source: null, synopsis_state: 'unknown', synopsis_digest: null, synopsis_digest_source: null,
  genres_state: 'unknown', genres_digest: null, genres_digest_source: null, original_title_state: 'unknown', original_title: null, credits_state: 'unknown', credits_signature: null, credits_people_version: null};
const basis = (extra = {}) => insert('film_prediction_basis', {film_id: 'film:1', version_id: H('version:v1'), generation_event_id: null, role: 'generated_with', basis_status: null, observed_at: null, ...PRESENT, recorded_at: T, ...extra});
ok(basis(), 'a generated_with basis of a version');
ok(basis({version_id: null, generation_event_id: 'g1'}), 'a generated_with basis of a generation (its own basis, independent of the version)');
ok(basis(UNKNOWN), 'every fact unknown: states say so, values stay NULL, nothing is fabricated');
ok(basis({...UNKNOWN, year_state: 'missing', original_title_state: 'missing', credits_state: 'missing'}), 'missing is its own state, distinct from unknown');
ok(basis({year_digest_source: 'value'}), 'a digest computed from the stored value (no provenance row) is a first-class source');
bad(basis({year_state: 'unknown'}), 'a digest beside an unknown state');
bad(basis({year_state: 'missing'}), 'a digest beside a missing state');
bad(basis({year_digest: null}), 'a present state without its digest (the NULL-means-equal hole)');
bad(basis({year_digest_source: null}), 'a digest without its source');
bad(basis({year_digest_source: 'sql_hash'}), 'a digest source outside field_row / value');
bad(basis({...UNKNOWN, year_digest_source: 'value'}), 'a source without a digest');
bad(basis({year_state: 'stale'}), 'a state outside present / missing / unknown');
bad(basis({original_title_state: 'present', original_title: null}), 'a present title without its text');
bad(basis({original_title_state: 'unknown'}), 'a title text beside an unknown state');
bad(basis({original_title: ''}), 'an empty title is missing, not present');
bad(basis({credits_state: 'present', credits_signature: null}), 'present credits without their signature');
bad(basis({credits_state: 'missing'}), 'a signature beside missing credits');
bad(basis({basis_version: 0}), 'basis version 0');
bad(basis({version_id: null}), 'a basis with no owner');
bad(basis({generation_event_id: 'g1'}), 'a basis with two owners');
bad(basis({role: 'guess'}), 'an unknown role');
bad(basis({basis_status: 'observed_unproven_interval'}), 'generated_with with a baseline status');
bad(basis({observed_at: T}), 'generated_with with an observation time');
bad(basis({role: 'observed_baseline'}), 'a baseline without status and time');
bad(basis({role: 'observed_baseline', basis_status: 'made_up', observed_at: T}), 'a baseline with a status outside the contract');
bad(basis({year_digest: 'zz'}), 'a malformed digest');
bad(basis({film_id: 'film:2'}), 'a basis of another Film’s version', /FOREIGN KEY/);
bad(basis() + basis(), 'two generated_with bases of one version', /UNIQUE/);
bad(basis({version_id: H('version:none')}), 'a basis of an unknown version', /FOREIGN KEY/);
const baseline = {role: 'observed_baseline', basis_status: 'observed_unproven_interval', observed_at: T2};
ok(basis(baseline), 'an observed baseline of a legacy version');
ok(basis({version_id: null, generation_event_id: 'g1', ...baseline}), 'an observed baseline of a legacy generation');
bad(basis() + basis(baseline), 'an observed baseline over a real generated_with basis of the same version', /baseline_over_generated/);
bad(basis({version_id: null, generation_event_id: 'g1'}) + basis({version_id: null, generation_event_id: 'g1', ...baseline}), 'an observed baseline over a real generated_with basis of the same generation', /baseline_over_generated/);
ok(basis({version_id: null, generation_event_id: 'g1'}) + basis(baseline), 'a baseline of a version beside a generated_with of the generation: owners differ, nothing is overwritten');
bad(basis(baseline) + basis(baseline), 'two baselines of one version', /UNIQUE/);
{
  const file = ok(basis(), 'setup');
  for (const statement of ['UPDATE film_prediction_basis SET credits_signature=\'x\'', 'DELETE FROM film_prediction_basis']) assert.notEqual(run(file, statement).status, 0, statement + ' is refused (immutable)');
}

// pointer: two independent references, present or conflict
ok(ptr('film:1', 'v1', 'g1'), 'a present pointer');
ok(ptr('film:1', 'v1', null), 'a present pointer whose current fingerprint generation is missing (a selection fact, not an error)');
bad(ptr('film:1', 'v1', 'g1') + ptr('film:1', 'v1', 'g1'), 'a second pointer of one Film', /UNIQUE|PRIMARY/);
bad(ptr('film:1', 'v1', 'g2'), 'a current generation of another Film', /FOREIGN KEY/);
bad(ptr('film:2', 'v1', 'g2'), 'a pointer to another Film’s version', /FOREIGN KEY/);
bad(ptr('film:1', 'none', 'g1'), 'a pointer to a version that does not exist', /FOREIGN KEY/);
bad(ptr('film:404', 'v1', 'g1'), 'a pointer of an unknown Film', /FOREIGN KEY/);
bad(ptr('film:1', 'v1', 'g1', {state: 'stale'}), 'a state outside present / conflict');
bad(ptr('film:1', 'v1', 'g1', {version_id: null}), 'present without a version');
ok(ptr('film:1', 'v1', null, {state: 'conflict', version_id: null, reason: 'unresolvable_c3a'}), 'a conflict marker: current unknown, with the reason');
bad(ptr('film:1', 'v1', null, {state: 'conflict', reason: 'x'}), 'a conflict that still names a version');
bad(ptr('film:1', 'v1', null, {state: 'conflict', version_id: null}), 'a conflict without its reason');
{
  // An identical-content regeneration: the pointer keeps the prediction bound to the ORIGINAL generation and moves only the current fingerprint generation.
  const file = ok(gen('film:1', 'g1b', 'c1', {run_id: 'run-g1', input_digest: 'digest-g1', discriminator: 1, generated_at: T2}) + ptr('film:1', 'v1', 'g1'), 'setup');
  exec(file, `UPDATE film_prediction_fingerprint_generation SET invalidated_at='${T2}' WHERE generation_event_id='g1'; UPDATE film_prediction_pointer SET current_fingerprint_generation_id='g1b', updated_at='${T2}' WHERE film_id='film:1';`);
  const row = sql(file, `SELECT p.version_id, p.current_fingerprint_generation_id AS current_gen, v.bound_fingerprint_generation_id AS bound_gen, g.invalidated_at AS bound_invalidated, c.invalidated_at AS current_invalidated
    FROM film_prediction_pointer p JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id
    JOIN film_prediction_fingerprint_generation g ON g.film_id=v.film_id AND g.generation_event_id=v.bound_fingerprint_generation_id
    JOIN film_prediction_fingerprint_generation c ON c.film_id=p.film_id AND c.generation_event_id=p.current_fingerprint_generation_id`)[0];
  assert.equal(row.bound_gen, 'g1', 'the prediction keeps its exact immutable binding');
  assert.equal(row.current_gen, 'g1b', 'the current usable fingerprint generation is the later occurrence');
  assert.equal(row.bound_invalidated, T2, 'the older occurrence stays as invalidated evidence');
  assert.equal(row.current_invalidated, null);
  assert.equal(count(file, 'film_prediction_fingerprint'), 2, 'identical content stays one content row (film:1 c1 plus film:2 c2)');
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM film_prediction_fingerprint_generation WHERE film_id='film:1'")[0].n, 2, 'but two generation occurrences');
  assert.notEqual(run(file, "UPDATE film_prediction_pointer SET film_id='film:2' WHERE film_id='film:1'").status, 0, 'the owner of a pointer never changes (a merge moves ownership by redirect)');
}

// lineage: append only, closed reasons, never the current version
const lineage = (extra = {}) => insert('film_prediction_lineage', {film_id: 'film:1', version_id: H('version:v1b'), replaced_at: T2, reason: 'superseded', detail_json: null, ...extra});
const WITH_V1B = ver('film:1', 'v1b', 'g1', 'c1');
{
  const file = ok(WITH_V1B + ptr('film:1', 'v1', 'g1') + lineage(), 'a lineage row of a version that is not current');
  assert.notEqual(run(file, insert('film_prediction_lineage', {film_id: 'film:1', version_id: H('version:v1'), replaced_at: T2, reason: 'superseded', detail_json: null})).status, 0, 'the current version cannot be lineage');
  // The pointer moves, and only then the replaced version is recorded, in the same batch.
  exec(file, `UPDATE film_prediction_pointer SET version_id='${H('version:v1b')}', updated_at='${T2}' WHERE film_id='film:1'; DELETE FROM film_prediction_pointer WHERE 0;`);
  assert.equal(run(file, insert('film_prediction_lineage', {film_id: 'film:1', version_id: H('version:v1'), replaced_at: T2, reason: 'superseded', detail_json: '{"step":"supersede"}'})).status, 0, 'the replaced version becomes lineage after the pointer moved');
}
for (const reason of ['superseded', 'reconciled_equivalent', 'reconciled_dominated', 'stale_vs_compatible', 'conflict_evidence', 'unproven']) ok(WITH_V1B + lineage({reason}), 'lineage reason ' + reason);
bad(WITH_V1B + lineage({reason: 'whim'}), 'an unknown lineage reason');
bad(WITH_V1B + lineage({film_id: 'film:2'}), 'lineage of another Film’s version', /FOREIGN KEY/);
bad(WITH_V1B + lineage() + lineage(), 'a version recorded twice as lineage', /UNIQUE|PRIMARY/);
bad(WITH_V1B + lineage({detail_json: 'x'}), 'a detail that is not JSON');
{
  const file = ok(WITH_V1B + lineage(), 'setup');
  for (const statement of ['UPDATE film_prediction_lineage SET reason=\'unproven\'', 'DELETE FROM film_prediction_lineage']) assert.notEqual(run(file, statement).status, 0, statement + ' is refused (append only)');
}

// reconciliation: one row per attributed historical holder version, append only
const rec = (extra = {}) => insert('film_prediction_reconciliation', {film_id: 'film:1', historical_key: 'tmdb_1', version_ref: 'ref-1', kind: 'prediction', content_hash: H('version:v1'), source_object_key: 'predictions/versions/tmdb_1/x.json', classification: 'chosen_current', reason: 'sole_holder', version_id: H('version:v1'), generation_event_id: null, comparator_version: 1, explanation_json: '{"step":6}', recorded_at: T, ...extra});
ok(rec(), 'a chosen prediction version');
ok(rec({kind: 'fingerprint', version_id: null, generation_event_id: 'g1', version_ref: 'ref-g1'}), 'a bound fingerprint generation');
ok(rec({classification: 'lineage', reason: 'reconciled_equivalent', version_id: null, historical_key: '21io'}), 'a lineage holder version with no new-domain row yet');
ok(rec({classification: 'unproven', reason: 'body_hash_mismatch', version_id: null, content_hash: null, source_object_key: null}), 'an unproven holder version kept as evidence');
bad(rec({classification: 'chosen_current', version_id: null}), 'a chosen row that names nothing');
bad(rec({generation_event_id: 'g1'}), 'a prediction row that names a generation');
bad(rec({kind: 'fingerprint', version_id: H('version:v1'), generation_event_id: null}), 'a fingerprint row that names a version');
bad(rec({classification: 'fenced'}), 'a fenced holder is a report, not a Film row');
bad(rec({explanation_json: 'x'}), 'an explanation that is not JSON');
bad(rec({comparator_version: 0}), 'comparator version 0');
bad(rec({film_id: 'film:404'}), 'a holder of an unknown Film', /FOREIGN KEY/);
bad(rec({film_id: 'film:2'}), 'a row that names another Film’s version', /FOREIGN KEY/);
bad(rec() + rec({classification: 'lineage', version_id: null}), 'one version of one holder recorded twice', /UNIQUE|PRIMARY/);
{
  const file = ok(rec(), 'setup');
  for (const statement of ["UPDATE film_prediction_reconciliation SET reason='x'", 'DELETE FROM film_prediction_reconciliation']) assert.notEqual(run(file, statement).status, 0, statement + ' is refused (append only)');
}

// retry or hold: the only mutable per-Film control state; a success deletes it
const retry = (extra = {}) => insert('film_prediction_retry', {film_id: 'film:1', attempts: 1, retry_at: T2, failed_at: T, kind: 'parse_error', last_run_id: 'run-x', validation_summary_json: '{"codes":["too_long"]}', updated_at: T, ...extra});
ok(retry(), 'a retry record');
ok(retry({retry_at: null, last_run_id: null, validation_summary_json: null}), 'a record without backoff or summary');
bad(retry({attempts: 0}), 'attempts 0 (a record exists only after a saved failure)');
bad(retry({film_id: 'film:404'}), 'a retry of an unknown Film', /FOREIGN KEY/);
bad(retry() + retry(), 'two retry records of one Film', /UNIQUE|PRIMARY/);
bad(retry({kind: ''}), 'an empty kind');
{
  const file = ok(retry(), 'setup');
  exec(file, "UPDATE film_prediction_retry SET attempts=2 WHERE film_id='film:1'");
  assert.equal(sql(file, 'SELECT attempts FROM film_prediction_retry')[0].attempts, 2, 'the counter is mutable control state');
  exec(file, "DELETE FROM film_prediction_retry WHERE film_id='film:1'");
  assert.equal(count(file, 'film_prediction_retry'), 0, 'a success deletes the record (ADR 0152)');
}

// profile record and chunks: a D1-native body with NO R2 key; the legacy prediction_profile header is neither required nor touched
const prof = (extra = {}) => insert('prediction_profile_record', {version: 1, profile_hash: H('profile-a'), origin: 'd1', legacy_r2_key: null, content_sha256: H('record-1'), total_bytes: 40, chunk_count: 2, lineage_json: null, active: 0, created_at: T, ...extra});
const chunk = (extra = {}) => insert('prediction_profile_chunk', {version: 1, ordinal: 0, chunk_text: '{"version":1}', ...extra});
ok(prof(), 'a D1-native profile header with no R2 key and no legacy header behind it');
{
  const file = ok(prof() + chunk() + chunk({ordinal: 1, chunk_text: 'x'}), 'a header with its two chunks');
  assert.equal(count(file, 'prediction_profile'), 1, 'the legacy header table is untouched (only the seeded legacy row)');
  assert.deepEqual(sql(file, 'SELECT * FROM prediction_profile'), legacyRows.prediction_profile, 'the legacy header rows are byte-identical');
}
ok(prof({version: 7}), 'a version with no legacy counterpart');
ok(prof({origin: 'legacy_import', legacy_r2_key: 'enrichment/profile/versions/1.json'}), 'an imported historical header keeps its R2 key as evidence only');
bad(prof({origin: 'd1', legacy_r2_key: 'enrichment/profile/versions/1.json'}), 'a D1-native header that claims an R2 key');
bad(prof({origin: 'r2'}), 'an unknown origin');
bad(prof({chunk_count: 0}), 'a header of no chunks');
bad(prof({total_bytes: 1}), 'a header smaller than any record');
bad(prof({version: 0}), 'version 0');
bad(prof({profile_hash: 'zz'}), 'a malformed profile hash');
bad(prof({content_sha256: 'zz'}), 'a malformed content hash');
bad(prof() + prof(), 'two headers of one version', /UNIQUE|PRIMARY/);
bad(prof({active: 2}), 'an active flag outside 0/1');
bad(prof({active: 1}) + prof({version: 2, active: 1}), 'two active headers (the dormant flag keeps its single-active shape)', /UNIQUE/);
ok(prof({active: 1}) + prof({version: 2}), 'one active header beside an inactive one');
{
  const file = ok(prof(), 'setup');
  exec(file, 'UPDATE prediction_profile_record SET active=1 WHERE version=1');
  assert.equal(Number(sql(file, 'SELECT active AS a FROM prediction_profile_record')[0].a), 1, 'the dormant active flag is the one mutable column');
  for (const statement of ["UPDATE prediction_profile_record SET content_sha256='" + H('x') + "'", 'UPDATE prediction_profile_record SET chunk_count=9', "UPDATE prediction_profile_record SET legacy_r2_key='k', origin='legacy_import'", 'DELETE FROM prediction_profile_record']) assert.notEqual(run(file, statement).status, 0, statement + ' is refused');
}
bad(chunk(), 'a chunk whose header does not exist', /FOREIGN KEY/);
ok(prof() + chunk(), 'a chunk of an existing header');
bad(prof() + chunk({version: 7}), 'a chunk of a profile version that does not exist', /FOREIGN KEY/);
bad(prof() + chunk() + chunk(), 'a second chunk with one ordinal', /UNIQUE|PRIMARY/);
bad(prof() + chunk({chunk_text: ''}), 'an empty chunk');
bad(prof() + chunk({ordinal: -1}), 'a negative ordinal');
bad(prof() + chunk({ordinal: 2}), 'a chunk beyond the header chunk_count', /prediction_profile_chunk_ordinal/);
ok(prof() + chunk({chunk_text: 'x'.repeat(65536)}), 'a chunk of exactly 65,536 bytes');
bad(prof() + chunk({chunk_text: 'x'.repeat(65537)}), 'a chunk above 65,536 bytes, the hard bound under the 100 KB statement limit');
bad(prof() + chunk({chunk_text: 'я'.repeat(32769)}), 'the chunk bound counts UTF-8 bytes');
{
  const file = ok(prof() + chunk(), 'setup');
  for (const statement of ["UPDATE prediction_profile_chunk SET chunk_text='x'", 'DELETE FROM prediction_profile_chunk']) assert.notEqual(run(file, statement).status, 0, statement + ' is refused (immutable)');
  assert.notEqual(run(file, 'PRAGMA foreign_keys=ON;\nDELETE FROM prediction_profile_record WHERE version=1;').status, 0, 'the header cannot be removed from under its body');
}

// ---- The P0 identity and ledger fixtures loaded into the real tables: parity by version and by generation ------------------------------------------------------
// A test-local loader (not a repository): it writes what the oracle decided, so the schema is proven able to hold, bind and account every historical version.
function loadScenario(file, scenario) {
  const expected = P0.expectedBinding(scenario), recorded = P0.recordsOf(scenario), statements = [];
  if (!expected.filmId) return {statements: [], expected, recorded};
  const film = expected.filmId, contents = new Set(), generationsById = new Map(), versionsSeen = new Set();
  statements.push(`INSERT OR IGNORE INTO film (id,contract_version,original_title,updated_at) VALUES (${q(film)},1,'t','${T}');`);
  const live = scenario.holders.filter(h => !P0.resolveKey(h.key).fence && P0.resolveKey(h.key).filmId === film);
  for (const h of live) {
    for (const g of h.generations) {
      if (!contents.has(g.contentHash)) { contents.add(g.contentHash); statements.push(insert('film_prediction_fingerprint', {film_id: film, fingerprint_hash: g.contentHash, features_json: '{"c":"' + g.contentHash.slice(0, 8) + '"}', content_sha256: P0.hashOf('b:' + g.contentHash), created_at: T})); }
      const legacyGen = g.produced === 'unknown';
      generationsById.set(g.eventId, g);
      statements.push(insert('film_prediction_fingerprint_generation', {film_id: film, generation_event_id: g.eventId, fingerprint_hash: g.contentHash, schema_version: g.schema, prompt_version: g.prompt, origin: 'legacy_import', prompt_version_source: legacyGen ? 'defaulted_absent' : 'recorded',
        run_id: null, input_digest: null, discriminator: 0, produced: g.produced, generated_at: g.generatedAt, invalidated_at: g.invalidatedAt, created_at: T}));
    }
  }
  for (const h of live) for (const v of h.versions) {
    if (versionsSeen.has(v.versionId)) continue;
    versionsSeen.add(v.versionId);
    const g = generationsById.get(v.boundGeneration);
    statements.push(insert('film_prediction_version', {film_id: film, version_id: v.versionId, predicted_rating: v.outcome.predictedRating, probability_4plus: v.outcome.probability4Plus, confidence: v.outcome.confidence, profile_version: 1, profile_hash: P0.hashOf('profile-a'),
      prediction_prompt_version: 1, run_id: null, generated_at: g.generatedAt, bound_fingerprint_generation_id: g.eventId, bound_fingerprint_hash: g.contentHash, bound_fingerprint_schema_version: g.schema, payload_json: JSON.stringify({text: v.text, ...v.outcome}), payload_sha256: P0.hashOf('p:' + v.versionId), created_at: T}));
  }
  statements.push(insert('film_prediction_pointer', {film_id: film, state: 'present', version_id: expected.versionId, current_fingerprint_generation_id: expected.boundGeneration, reason: null, updated_at: T}));
  for (const r of recorded.records) {
    if (r.classification.startsWith('fenced')) continue;
    const isPrediction = r.kind === 'prediction', chosen = isPrediction ? r.classification === 'chosen' : r.classification === 'bound';
    statements.push(insert('film_prediction_reconciliation', {film_id: film, historical_key: r.holder, version_ref: r.ref, kind: isPrediction ? 'prediction' : 'fingerprint', content_hash: isPrediction ? r.ref : r.contentHash, source_object_key: null,
      classification: chosen ? 'chosen_current' : 'lineage', reason: isPrediction ? (chosen ? 'chosen' : r.classification) : (chosen ? 'bound' : 'lineage'), version_id: isPrediction ? r.ref : null, generation_event_id: isPrediction ? null : r.ref, comparator_version: 1, explanation_json: '{"source":"p0 oracle"}', recorded_at: T}));
    if (isPrediction && !chosen) statements.push(insert('film_prediction_lineage', {film_id: film, version_id: r.ref, replaced_at: T, reason: r.classification, detail_json: null}));
  }
  return {statements, expected, recorded};
}
{
  let loaded = 0, fenced = 0;
  for (const scenario of P0.identityScenarios) {
    const file = copyOf(full);
    const {statements, expected, recorded} = loadScenario(file, scenario);
    if (!expected.filmId) {
      fenced += 1;
      assert.equal(statements.length, 0, scenario.id + ': a fenced holder writes nothing');
      for (const table of TABLES) assert.equal(count(file, table), 0, `${scenario.id}: ${table} stays empty (nothing adopted, nothing generated)`);
      continue;
    }
    const r = run(file, 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + statements.join('\n') + '\nCOMMIT;');
    assert.equal(r.status, 0, scenario.id + ': ' + r.stderr);
    loaded += 1;
    const parity = P0.parityOf(scenario, recorded.records);
    assert.ok(parity.accounted, scenario.id + ': the oracle accounts every historical entry');
    const one = sql => Number(sql(file, sql)[0].n);
    const n = text => Number(sql(file, text)[0].n);
    assert.equal(n('SELECT COUNT(*) AS n FROM film_prediction_version'), recorded.accounting.predictionVersions, scenario.id + ': prediction versions of the table equal the inventory');
    assert.equal(n('SELECT COUNT(*) AS n FROM film_prediction_fingerprint_generation'), recorded.accounting.fingerprintGenerations, scenario.id + ': generation occurrences of the table equal the inventory');
    assert.equal(n('SELECT COUNT(*) AS n FROM film_prediction_fingerprint'), recorded.accounting.contentRows, scenario.id + ': content rows are counted apart from occurrences');
    assert.equal(n("SELECT COUNT(*) AS n FROM film_prediction_reconciliation WHERE kind='prediction'"), recorded.accounting.predictionVersions, scenario.id + ': one reconciliation row per version');
    assert.equal(n("SELECT COUNT(*) AS n FROM film_prediction_reconciliation WHERE kind='fingerprint'"), recorded.accounting.fingerprintGenerations, scenario.id + ': one reconciliation row per generation occurrence');
    assert.equal(n("SELECT COUNT(*) AS n FROM film_prediction_reconciliation WHERE kind='prediction' AND classification='chosen_current'") + n('SELECT COUNT(*) AS n FROM film_prediction_lineage'), recorded.accounting.predictionVersions, scenario.id + ': chosen current plus lineage accounts every version, zero unaccounted');
    const pointer = sql(file, 'SELECT p.film_id, p.version_id, v.bound_fingerprint_generation_id AS bound FROM film_prediction_pointer p JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id')[0];
    assert.deepEqual([pointer.film_id, pointer.version_id, pointer.bound], [expected.filmId, expected.versionId, expected.boundGeneration], scenario.id + ': one pointer, owned by the one film.id, bound to the generation the chosen version was made from');
    assert.equal(n('SELECT COUNT(*) AS n FROM film_prediction_pointer'), 1, scenario.id + ': one current per Film');
    void one;
    if (scenario.expected.legacyGeneration) {
      const g = sql(file, 'SELECT origin, produced, prompt_version, run_id, generated_at FROM film_prediction_fingerprint_generation')[0];
      assert.deepEqual(g, {origin: 'legacy_import', produced: 'unknown', prompt_version: 1, run_id: null, generated_at: null}, scenario.id + ': a legacy generation is imported as unknown, never fabricated');
    }
    if (scenario.id === 'multiple_generation_occurrences') {
      assert.equal(n("SELECT COUNT(*) AS n FROM film_prediction_fingerprint_generation WHERE schema_version=2 AND invalidated_at IS NOT NULL"), 1, 'the invalidated schema-2 occurrence keeps both facts');
      assert.equal(n('SELECT COUNT(*) AS n FROM film_prediction_fingerprint_generation g JOIN film_prediction_fingerprint c ON c.film_id=g.film_id AND c.fingerprint_hash=g.fingerprint_hash GROUP BY c.fingerprint_hash HAVING COUNT(*) = 2'), 2, 'two occurrences share one content row');
    }
  }
  assert.ok(loaded >= 5 && fenced >= 4, 'the P0 scenarios were loaded (' + loaded + ') and fenced (' + fenced + ')');
}
// The P0 fingerprint ledger cases against the real constraints: submit replay, independent regeneration with identical content, the current generation, invalidation.
{
  for (const testCase of P0.fingerprintIdentityCases) {
    const oracle = P0.runLedgerCase(testCase), expected = oracle.events, file = copyOf(full);
    const seen = new Map(), events = [];
    for (const step of testCase.steps) {
      if (step.op === 'invalidate') { exec(file, `UPDATE film_prediction_fingerprint_generation SET invalidated_at='${step.when}' WHERE generation_event_id='${events[step.at]}'`); continue; }
      const a = step.args, hash = P0.hashOf('content:' + a.content), id = [a.runId, 'film:1', a.inputDigest, a.discriminator || 'g1'].join('|');
      exec(file, `INSERT OR IGNORE INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES ('film:1','${hash}','{}','${hash}','${T}');`);
      if (seen.has(id)) {
        // An exact replay: the same identity under the same event id is refused by the key, under another event id by the replay index; the writer reuses the event.
        assert.notEqual(run(file, 'PRAGMA foreign_keys=ON;\n' + gen('film:1', id + '#again', 'c1').replace(/'run-[^']*'/, q(a.runId)).replace(/'digest-[^']*'/, q(a.inputDigest))).status, 0, testCase.id + ': replay refused');
        continue;
      }
      seen.set(id, true); events.push(id);
      exec(file, 'PRAGMA foreign_keys=ON;\n' + insert('film_prediction_fingerprint_generation', {film_id: 'film:1', generation_event_id: id, fingerprint_hash: hash, schema_version: a.schema || 1, prompt_version: a.prompt || 1, origin: 'submit', run_id: a.runId, input_digest: a.inputDigest,
        discriminator: a.discriminator ? Number(String(a.discriminator).replace(/\D/g, '')) : 1, produced: 'generated', generated_at: a.generatedAt, created_at: T}));
    }
    assert.equal(count(file, 'film_prediction_fingerprint_generation'), expected, testCase.id + ': generation occurrences');
    assert.equal(count(file, 'film_prediction_fingerprint'), oracle.contentRows, testCase.id + ': content rows counted apart from occurrences');
    const current = sql(file, "SELECT generation_event_id FROM film_prediction_fingerprint_generation WHERE invalidated_at IS NULL ORDER BY generated_at DESC LIMIT 1")[0];
    assert.equal(current ? events.indexOf(current.generation_event_id) : null, oracle.currentEvent, testCase.id + ': the current usable generation equals the P0 ledger oracle');
    assert.equal(Number(sql(file, 'SELECT COUNT(*) AS n FROM film_prediction_fingerprint_generation WHERE invalidated_at IS NOT NULL')[0].n), oracle.invalidatedKept, testCase.id + ': invalidated occurrences kept');
  }
}

// ---- Legacy generation record shapes (src/enrichment.js generation record): known provenance survives, a restoration is evidence and never an occurrence ------------
{
  const records = [
    {filmId: 'tmdb_1', fingerprintHash: H('c1'), fingerprintSchemaVersion: 1, fingerprintPromptVersion: 3, generatedAt: T, produced: 'generated', previous: null},
    {filmId: 'tmdb_1', fingerprintHash: H('c1'), fingerprintSchemaVersion: 1, generatedAt: T2, produced: 'partial', fields: ['genres'], previous: 'x'},
    {filmId: 'tmdb_1', fingerprintHash: H('c1'), fingerprintSchemaVersion: 1, generatedAt: T2, produced: 'restored', previous: 'x'},
  ];
  const file = copyOf(base);
  let n = 0;
  for (const r of records) {
    if (r.produced === 'restored') {
      // Not an occurrence: it proves the content was restored, not that it was generated again. Reconciliation evidence only, the version stays tied to its real occurrence.
      exec(file, 'PRAGMA foreign_keys=ON;\n' + insert('film_prediction_reconciliation', {film_id: 'film:1', historical_key: 'tmdb_1', version_ref: 'restored-' + n, kind: 'fingerprint', content_hash: r.fingerprintHash, source_object_key: null, classification: 'unproven', reason: 'restored_not_an_occurrence',
        version_id: null, generation_event_id: null, comparator_version: 1, explanation_json: JSON.stringify({record: r}), recorded_at: T}));
      continue;
    }
    n += 1;
    exec(file, 'PRAGMA foreign_keys=ON;\n' + insert('film_prediction_fingerprint_generation', {film_id: 'film:1', generation_event_id: 'legacy-' + n, fingerprint_hash: r.fingerprintHash, schema_version: r.fingerprintSchemaVersion, prompt_version: r.fingerprintPromptVersion || 1,
      prompt_version_source: r.fingerprintPromptVersion ? 'recorded' : 'defaulted_absent', origin: 'legacy_import', run_id: null, input_digest: null, discriminator: 0, produced: r.produced, produced_fields_json: r.fields ? JSON.stringify(r.fields) : null, generated_at: r.generatedAt, legacy_record_json: JSON.stringify(r), created_at: T}));
  }
  const rows = sql(file, "SELECT generation_event_id AS id, produced, prompt_version, prompt_version_source AS src, generated_at, produced_fields_json AS fields, legacy_record_json AS rec FROM film_prediction_fingerprint_generation WHERE origin='legacy_import' ORDER BY id");
  assert.deepEqual(rows.map(r => [r.id, r.produced, r.prompt_version, r.src, r.generated_at, r.fields]), [['legacy-1', 'generated', 3, 'recorded', T, null], ['legacy-2', 'partial', 1, 'defaulted_absent', T2, '["genres"]']], 'known legacy provenance is kept exactly, a missing stamp is the defaulted version 1');
  assert.deepEqual(rows.map(r => JSON.parse(r.rec)), records.slice(0, 2), 'the verbatim legacy record is kept losslessly');
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM film_prediction_fingerprint_generation WHERE origin='legacy_import'")[0].n, 2, 'two real occurrences; the restored record added none');
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM film_prediction_reconciliation WHERE reason='restored_not_an_occurrence'")[0].n, 1, 'the restoration is reconciliation evidence');
}

// ---- Material input basis: one versioned, lossless contract with the P3 adapter; the indexed read is a conservative prefilter that never declares equal what it cannot prove ----
// The contract is exercised here with a test-local mirror of the P3 shape (state per fact, stored-value digest with its source, raw original title, credits signature) and of its pure comparison
// (same / changed / unknown). P3 (AIR-833) is a separate PR; this proves the P1 storage can round trip its basis and that the SQL prefilter and the application comparison agree on every case.
{
  const FACTS = ['year', 'runtime', 'synopsis', 'genres'];
  const rowOf = (b, extra = {}) => ({basis_version: b.basisVersion,
    ...Object.fromEntries(FACTS.flatMap(f => [[f + '_state', b.facts[f].state], [f + '_digest', b.facts[f].digest ?? null], [f + '_digest_source', b.facts[f].source ?? null]])),
    original_title_state: b.originalTitle.state, original_title: b.originalTitle.value ?? null, credits_state: b.credits.state, credits_signature: b.credits.signature ?? null, credits_people_version: b.credits.peopleVersion ?? null, ...extra});
  const basisOf = r => ({basisVersion: r.basis_version, facts: Object.fromEntries(FACTS.map(f => [f, {state: r[f + '_state'], digest: r[f + '_digest'], source: r[f + '_digest_source']}])),
    originalTitle: {state: r.original_title_state, value: r.original_title}, credits: {state: r.credits_state, signature: r.credits_signature, peopleVersion: r.credits_people_version}});
  // The pure comparison (P3 semantics): unknown on either side keeps the result unknown unless another fact is proven different; present/missing flips are changes; a version mismatch is unknown.
  const compare = (stored, current) => {
    if (!stored || stored.basisVersion !== current.basisVersion) return 'unknown';
    const cmp = (a, b, key) => a.state === 'unknown' || b.state === 'unknown' ? 'unknown' : a.state !== b.state ? 'changed' : a.state === 'missing' ? 'same' : a[key] === b[key] ? 'same' : 'changed';
    const parts = [...FACTS.map(f => cmp(stored.facts[f], current.facts[f], 'digest')), cmp(stored.originalTitle, current.originalTitle, 'value'), cmp(stored.credits, current.credits, 'signature')];
    return parts.includes('changed') ? 'changed' : parts.includes('unknown') ? 'unknown' : 'same';
  };
  const file = copyOf(base);
  // The real contracts of the Film domain, not test-local copies: the stored value of a field and its digest are exactly what film-metadata-provenance.js computes (SHA-256 of the JSON of the stored value).
  const field = (name, extra = {}) => insert('film_metadata_field', {film_id: 'film:1', field: name, tier: 'automatic', source: 'tmdb', origin: 'catalog_enrichment', anchor_scheme: 'tmdb', anchor_value: '1', anchor_digest: H('anchor'), agreement: 'confirmed', language: null, language_basis: null,
    observed_at: T, checked_at: T, value_digest: valueDigest(storedValue(metadataRow(), name)), write_key: 'k-' + name, written_revision: 1, updated_at: T, ...extra});
  const metadataRow = () => sql(file, "SELECT * FROM film_metadata WHERE film_id='film:1'")[0];
  const credit = (person, role, ordinal) => insert('film_person_credit', {film_id: 'film:1', person_id: person, role, ordinal});
  const people = ['a', 'b', 'd', 'e'].map(n => insert('person', {id: 'person:' + n, role_id: 'role-' + n, contract_version: 1, updated_at: T})).join('\n');
  // The canonical values live in the real film_metadata columns; every edit below is a real UPDATE, so migration 0049's invalidation triggers fire exactly as in production.
  const edit = set => exec(file, `UPDATE film_metadata SET ${set} WHERE film_id='film:1'`);
  exec(file, 'PRAGMA foreign_keys=ON;\n' + insert('film_metadata', {film_id: 'film:1', schema_version: 1, year: 1999, runtime: 100, synopsis: 'a', poster: 'p-a.jpg', url: 'https://letterboxd.com/film/a/', genres_json: '["Comedy"]', people_version: 1, payload_json: '{}', updated_at: T})
    + people + credit('person:d', 'director', 0) + credit('person:a', 'actor', 0) + credit('person:b', 'actor', 1));
  const SIG = `(SELECT group_concat(role || ':' || person_id, '|') FROM (SELECT role, person_id FROM film_person_credit WHERE film_id = FILMID ORDER BY role, ordinal))`;
  const provenance = () => Object.fromEntries(sql(file, "SELECT field, value_digest FROM film_metadata_field WHERE film_id='film:1'").map(r => [r.field, r.value_digest]));
  // The current basis read from the queried rows, as an adapter would: bound provenance digest, else the digest of the stored value; a provenance row that contradicts the stored value is unknown.
  const fact = (name, row, prov) => {
    const value = storedValue(row, name), digest = value === null ? null : valueDigest(value);
    if (value === null) return {state: 'missing', digest: null, source: null};
    if (prov[name] === undefined) return {state: 'present', digest, source: 'value'};
    return prov[name] === digest ? {state: 'present', digest, source: 'field_row'} : {state: 'unknown', digest: null, source: null};
  };
  const current = (over = {}) => {
    const prov = provenance(), row = metadataRow(), title = sql(file, "SELECT original_title AS t FROM film WHERE id='film:1'")[0].t, sig = sql(file, `SELECT ${SIG.replace('FILMID', "'film:1'")} AS s`)[0].s;
    return {basisVersion: 1, facts: Object.fromEntries(FACTS.map(f => [f, fact(f, row, prov)])), originalTitle: title ? {state: 'present', value: title} : {state: 'missing', value: null},
      credits: sig ? {state: 'present', signature: sig, peopleVersion: row.people_version} : {state: 'missing', signature: null, peopleVersion: row.people_version}, ...over};
  };
  let owner = 0;
  const store = (b, role = 'generated_with') => {
    owner += 1;
    exec(file, 'PRAGMA foreign_keys=ON;\n' + insert('film_prediction_fingerprint_generation', {film_id: 'film:1', generation_event_id: 'bg' + owner, fingerprint_hash: H('c1'), schema_version: 1, prompt_version: 1, origin: 'legacy_import', run_id: null, input_digest: null, discriminator: 0, produced: 'unknown', generated_at: null, prompt_version_source: 'defaulted_absent', created_at: T})
      + insert('film_prediction_basis', {film_id: 'film:1', version_id: null, generation_event_id: 'bg' + owner, role, basis_status: role === 'observed_baseline' ? 'observed_unproven_interval' : null, observed_at: role === 'observed_baseline' ? T : null, ...rowOf(b), recorded_at: T}));
    return 'bg' + owner;
  };
  const read = id => basisOf(sql(file, `SELECT * FROM film_prediction_basis WHERE generation_event_id='${id}'`)[0]);
  // The indexed prefilter. SQL three-valued logic: a LEFT JOIN with no provenance row yields NULL, and NOT (... AND NULL) is NULL, which WHERE would drop (a false negative). The proof of sameness is therefore
  // wrapped as (all_same) IS NOT TRUE: the Film is a candidate whenever sameness is not TRUE, whether it is FALSE or NULL.
  const SAME = `(b.basis_version = 1
        AND b.year_state = 'present' AND b.year_digest_source = 'field_row' AND b.year_digest = fy.value_digest
        AND b.runtime_state = 'present' AND b.runtime_digest_source = 'field_row' AND b.runtime_digest = fr.value_digest
        AND b.synopsis_state = 'present' AND b.synopsis_digest_source = 'field_row' AND b.synopsis_digest = fs.value_digest
        AND b.genres_state = 'present' AND b.genres_digest_source = 'field_row' AND b.genres_digest = fg.value_digest
        AND ((b.original_title_state = 'present' AND b.original_title = f.original_title) OR (b.original_title_state = 'missing' AND (f.original_title IS NULL OR trim(f.original_title) = '')))
        AND ((b.credits_state = 'present' AND b.credits_signature = ${SIG.replace('FILMID', 'b.film_id')}) OR (b.credits_state = 'missing' AND ${SIG.replace('FILMID', 'b.film_id')} IS NULL)))`;
  const FROM = `FROM film_prediction_basis b
    JOIN film f ON f.id = b.film_id
    LEFT JOIN film_metadata_field fy ON fy.film_id = b.film_id AND fy.field = 'year'
    LEFT JOIN film_metadata_field fr ON fr.film_id = b.film_id AND fr.field = 'runtime'
    LEFT JOIN film_metadata_field fs ON fs.film_id = b.film_id AND fs.field = 'synopsis'
    LEFT JOIN film_metadata_field fg ON fg.film_id = b.film_id AND fg.field = 'genres'`;
  const candidates = id => sql(file, `SELECT b.id ${FROM} WHERE b.film_id = 'film:1' AND b.generation_event_id = '${id}' AND ${SAME} IS NOT TRUE`).length === 1;
  // The broken form the review reproduced, kept as a negative control: it silently drops a Film whose provenance row vanished.
  const brokenCandidates = id => sql(file, `SELECT b.id ${FROM} WHERE b.film_id = 'film:1' AND b.generation_event_id = '${id}' AND NOT ${SAME}`).length === 1;
  const decide = id => candidates(id) ? compare(read(id), current()) : 'same';
  // The SQL prefilter and the application comparison must never disagree in the dangerous direction: SQL says "not a candidate" only when the comparison is same.
  const consistent = (id, label) => { const sqlSaysSame = !candidates(id), app = compare(read(id), current()); assert.ok(!sqlSaysSame || app === 'same', label + ': SQL declared equal what the comparison finds ' + app); return app; };

  // Round trip: every state and source survives storage unchanged.
  const mixed = {basisVersion: 1, facts: {year: {state: 'present', digest: H('y'), source: 'field_row'}, runtime: {state: 'present', digest: H('r'), source: 'value'}, synopsis: {state: 'missing', digest: null, source: null}, genres: {state: 'unknown', digest: null, source: null}},
    originalTitle: {state: 'missing', value: null}, credits: {state: 'unknown', signature: null, peopleVersion: null}};
  for (const b of [current(), mixed]) assert.deepEqual(read(store(b)), b, 'a basis round-trips through the table with every state, digest, source, raw title and credits signature');

  // 1. Provenance rows bound to the real stored values, nothing changed: SQL proves sameness (an exact fast path), no work.
  exec(file, 'PRAGMA foreign_keys=ON;\n' + ['year', 'runtime', 'synopsis', 'genres', 'poster', 'url'].map(n => field(n)).join('\n'));
  const withProv = store(current());
  assert.ok(FACTS.every(f => read(withProv).facts[f].source === 'field_row' && read(withProv).facts[f].digest === valueDigest(storedValue(metadataRow(), f))), 'the bound digests are the real valueDigest of the stored values');
  assert.equal(candidates(withProv), false, 'unchanged with provenance rows: SQL proves every fact same, not a candidate');
  assert.equal(decide(withProv), 'same');
  // 2. Display-only change (poster, source URL), through the real columns: the invalidation trigger removes those provenance rows; they are not in the basis, so no work.
  edit("poster='p-b.jpg', url='https://letterboxd.com/film/b/'");
  assert.deepEqual(Object.keys(provenance()).sort(), ['genres', 'runtime', 'synopsis', 'year'], 'migration 0049 invalidated exactly the poster and url provenance rows');
  assert.equal(candidates(withProv), false); assert.equal(decide(withProv), 'same', 'a display-only change creates no work');
  // 3. The review's counterexample: a basis bound while every provenance row existed, then ONE provenance row disappears and the other facts stay equal.
  //    3a. a real canonical edit through the actual column: the 0049 trigger deletes the synopsis row; the joined digest is NULL.
  edit("synopsis='b'");
  assert.equal(provenance().synopsis, undefined, 'the real invalidation trigger removed the non-owner synopsis row');
  assert.equal(brokenCandidates(withProv), false, 'negative control: NOT (... AND NULL) is NULL and silently drops the Film (the reproduced false negative)');
  assert.equal(candidates(withProv), true, 'the IS NOT TRUE form keeps it a candidate');
  assert.equal(consistent(withProv, 'canonical edit invalidating one provenance row'), 'changed', 'and the application comparison finds the real change');
  edit("synopsis='a'");
  //    3b. the same row lost while the canonical value is unchanged: still a candidate (not proven same in SQL), and the comparison finds it unchanged, so no work and not stale forever.
  assert.equal(provenance().synopsis, undefined, 'a row removed by the trigger does not come back by itself');
  assert.equal(brokenCandidates(withProv), false, 'negative control again for the unchanged value');
  assert.equal(candidates(withProv), true, 'a missing joined provenance row makes the Film a candidate whatever the value');
  assert.equal(consistent(withProv, 'one provenance row lost, value unchanged'), 'same', 'the stored-value digest equals the bound digest (one digest contract): unchanged, no work');
  //    3c. each of the four joined rows lost in turn while everything else stays equal (rows removed directly, as a repair or a manual delete would).
  for (const name of ['year', 'runtime', 'genres']) {
    exec(file, `DELETE FROM film_metadata_field WHERE film_id='film:1' AND field='${name}'`);
    assert.equal(candidates(withProv), true, name + ': losing one provenance row keeps the Film a candidate');
    assert.equal(consistent(withProv, name + ' provenance row lost'), 'same');
    exec(file, 'PRAGMA foreign_keys=ON;\n' + field(name));
  }
  exec(file, 'PRAGMA foreign_keys=ON;\n' + field('synopsis'));
  assert.equal(candidates(withProv), false, 'with every provenance row bound again the Film is proven same');
  // 3d. a digest that disagrees with the stored value is not a bound digest: the current fact is unknown (provenance_mismatch), never equal.
  exec(file, "UPDATE film_metadata_field SET value_digest='" + H('wrong') + "' WHERE field='runtime'");
  assert.equal(candidates(withProv), true); assert.equal(compare(read(withProv), current()), 'unknown', 'a provenance digest that contradicts the stored value is unknown, never equal');
  exec(file, "UPDATE film_metadata_field SET value_digest='" + valueDigest(storedValue(metadataRow(), 'runtime')) + "' WHERE field='runtime'");
  assert.equal(candidates(withProv), false);

  // 4. NO provenance rows. The basis holds the stored-value digest with source 'value'.
  exec(file, "DELETE FROM film_metadata_field WHERE film_id='film:1'");
  const noProv = store(current());
  assert.ok(FACTS.every(f => read(noProv).facts[f].source === 'value'), 'without provenance rows the digests are computed from the stored values');
  assert.equal(candidates(noProv), true, 'SQL cannot prove sameness without a provenance digest: the Film stays a candidate (not stale, not fresh)');
  assert.equal(compare(read(noProv), current()), 'same', 'the application comparison with the same digest contract finds unchanged: no work, not stale forever');
  assert.equal(decide(noProv), 'same');
  edit("synopsis='b'");
  assert.equal(compare(read(noProv), current()), 'changed', 'a real metadata edit without a provenance row is detected');
  assert.equal(consistent(noProv, 'edit without provenance'), 'changed');
  edit("synopsis='a'");
  assert.equal(decide(noProv), 'same');
  // A provenance row appearing later for an unchanged value: the digest contract is the same hash space, so the comparison stays same.
  exec(file, 'PRAGMA foreign_keys=ON;\n' + field('synopsis'));
  assert.equal(compare(read(noProv), current()), 'same', 'a provenance row that agrees with the stored-value digest does not move the comparison');
  assert.equal(candidates(noProv), true, 'the prefilter stays conservative for a stored source of value');
  exec(file, "DELETE FROM film_metadata_field WHERE film_id='film:1'");

  // 5. Unknown versus missing. A stored unknown is a candidate and never equal; missing versus present is a change; missing versus missing is same.
  const unknownBasis = {...current(), facts: {...current().facts, genres: {state: 'unknown', digest: null, source: null}}};
  const unk = store(unknownBasis);
  assert.equal(candidates(unk), true, 'an unknown fact keeps the Film a candidate (P5 must not call it fresh)');
  assert.equal(compare(read(unk), current()), 'unknown', 'unknown is neither equal nor changed');
  edit("synopsis='b'");
  assert.equal(compare(read(unk), current()), 'changed', 'a proven change stands beside an unknown fact');
  edit("synopsis='a'");
  const missingGenres = store({...current(), facts: {...current().facts, genres: {state: 'missing', digest: null, source: null}}});
  assert.equal(compare(read(missingGenres), current()), 'changed', 'stored missing, now present: a change');
  edit("genres_json='[]'");
  assert.equal(compare(read(missingGenres), current()), 'same', 'missing on both sides is the same, not a perpetual candidate in the application');
  edit("genres_json='[\"Comedy\"]'");
  assert.equal(compare({...read(withProv), basisVersion: 2}, current()), 'unknown', 'another basis version is unknown, never equal');
  assert.equal(compare(null, current()), 'unknown', 'no recorded basis (a legacy version) is unknown');

  // 6. Observed baseline compares exactly like generated_with: a later change is detected against it.
  const baseline = store(current(), 'observed_baseline');
  assert.equal(decide(baseline), 'same');
  edit('runtime=101');
  assert.equal(compare(read(baseline), current()), 'changed', 'a change after an observed baseline is detected exactly as against generated_with');
  edit('runtime=100');

  // 7. Credits (signature, with people_version unchanged) and the raw original title.
  exec(file, 'PRAGMA foreign_keys=ON;\nDELETE FROM film_person_credit WHERE person_id=\'person:b\'; ' + credit('person:e', 'actor', 1));
  assert.equal(Number(sql(file, 'SELECT people_version AS v FROM film_metadata')[0].v), 1, 'film_metadata.people_version did not change: it is a format stamp');
  assert.equal(compare(read(noProv), current()), 'changed', 'a credits replacement is detected although people_version is unchanged');
  assert.equal(consistent(withProv, 'credits replacement'), 'changed');
  exec(file, 'PRAGMA foreign_keys=ON;\nDELETE FROM film_person_credit WHERE person_id=\'person:e\'; ' + credit('person:b', 'actor', 1));
  exec(file, "PRAGMA foreign_keys=ON;\nDELETE FROM film_person_credit WHERE role='actor'; " + credit('person:b', 'actor', 0) + credit('person:a', 'actor', 1));
  assert.equal(compare(read(noProv), current()), 'changed', 'a reorder of the billing is a credits change');
  exec(file, "PRAGMA foreign_keys=ON;\nDELETE FROM film_person_credit WHERE role='actor'; " + credit('person:a', 'actor', 0) + credit('person:b', 'actor', 1));
  exec(file, "UPDATE person SET updated_at='" + T2 + "' WHERE id='person:a'");
  assert.equal(compare(read(noProv), current()), 'same', 'a person row touch does not change the credits signature (a display-name change is a P3 question)');
  exec(file, "UPDATE film SET original_title='Le fabuleux destin' WHERE id='film:1'");
  assert.equal(compare(read(noProv), current()), 'changed', 'an original-title change is compared as stored text, with no hashing');
  assert.equal(consistent(withProv, 'title change'), 'changed');
  exec(file, "UPDATE film SET original_title='Amélie' WHERE id='film:1'");
  assert.equal(compare(read(noProv), current()), 'same');

  // The prefilter is one keyed read per owner: every table is reached by key, and the only scan is over the credit rows of the one Film already selected.
  const lines = plan(file, `SELECT b.id FROM film_prediction_basis b JOIN film f ON f.id = b.film_id
    LEFT JOIN film_metadata_field fy ON fy.film_id = b.film_id AND fy.field = 'year'
    WHERE b.film_id = 'film:1' AND b.generation_event_id = 'x' AND (b.credits_signature = ${SIG.replace('FILMID', 'b.film_id')}) IS NOT TRUE`);
  assert.ok(lines.some(l => /film_prediction_basis USING INDEX film_prediction_basis_by_generation \(film_id=\? AND generation_event_id=\?\)/.test(l) || /^SEARCH b USING INDEX film_prediction_basis_by_generation/.test(l)), 'the basis is reached through its by-owner index: ' + lines.join(' ; '));
  assert.ok(lines.some(l => /film_person_credit USING (COVERING )?INDEX film_person_credit_order \(film_id=\?\)/.test(l)), 'the credits signature walks film_person_credit_order by film: ' + lines.join(' ; '));
  assert.ok(lines.every(l => !/^SCAN /.test(l) || /^SCAN \(subquery-\d+\)$/.test(l)), 'no catalog table is scanned: ' + lines.join(' ; '));
}

// ---- Real query plans of ADR 0245 section 3: read by Film, N Films, the no-false-negative predicate, lineage, retry, conflict, replay, profile body ---------------
{
  const file = copyOf(base);
  exec(file, 'PRAGMA foreign_keys=ON;\n' + ptr('film:1', 'v1', 'g1'));
  const searches = (lines, table) => lines.filter(l => new RegExp('^(SEARCH|SCAN) ' + table + '\\b').test(l));
  const only = (label, query, expectations) => {
    const lines = plan(file, query), text = lines.join(' ; ');
    for (const [table, rule] of Object.entries(expectations)) {
      const hit = searches(lines, table);
      assert.ok(hit.length >= 1, `${label}: ${table} appears in the plan: ${text}`);
      assert.ok(hit.every(l => rule.test(l)), `${label}: ${table} is reached through ${rule}: ${hit.join(' | ')}`);
    }
    assert.ok(!lines.some(l => /^SCAN /.test(l) && !/USING (COVERING )?INDEX|USING (INTEGER )?PRIMARY KEY/.test(l) && !/^SCAN (CONSTANT ROW)/.test(l)), `${label}: no full table scan: ${text}`);
    return text;
  };
  const PK = /USING (COVERING )?(INDEX sqlite_autoindex_\w+|PRIMARY KEY)/;
  only('read by Film', "SELECT * FROM film_prediction_pointer WHERE film_id='film:1'", {film_prediction_pointer: /PRIMARY KEY \(film_id=\?\)/});
  only('N Films', "SELECT * FROM film_prediction_pointer WHERE film_id IN ('film:1','film:2','film:3')", {film_prediction_pointer: /PRIMARY KEY \(film_id=\?\)/});
  only('payload by current pointer', "SELECT v.payload_json FROM film_prediction_pointer p JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE p.film_id='film:1'", {p: PK, v: PK});
  // The no-false-negative necessary condition of section 3, as one keyed read per candidate Film in keyset order. film is the driving table; every Predictions table is a keyed probe.
  const necessary = `SELECT f.id FROM film f
    LEFT JOIN film_prediction_pointer p ON p.film_id = f.id
    LEFT JOIN film_prediction_version v ON v.film_id = p.film_id AND v.version_id = p.version_id
    LEFT JOIN film_prediction_fingerprint_generation cg ON cg.film_id = p.film_id AND cg.generation_event_id = p.current_fingerprint_generation_id
    LEFT JOIN film_prediction_retry r ON r.film_id = f.id
    WHERE f.id > 'film:0' AND (r.film_id IS NULL OR r.retry_at IS NULL OR r.retry_at <= '${T}')
      AND (p.film_id IS NULL OR p.state = 'conflict' OR cg.generation_event_id IS NULL OR cg.invalidated_at IS NOT NULL OR v.bound_fingerprint_hash <> cg.fingerprint_hash
        OR v.profile_hash <> '${H('profile-b')}' OR cg.schema_version <> 1 OR cg.prompt_version <> 2 OR v.prediction_prompt_version <> 1)
    ORDER BY f.id LIMIT 50`;
  const text = only('necessary condition', necessary, {p: /PRIMARY KEY \(film_id=\?\)/, v: /PRIMARY KEY \(film_id=\? AND version_id=\?\)/, cg: /PRIMARY KEY \(film_id=\? AND generation_event_id=\?\)/, r: /PRIMARY KEY \(film_id=\?\)/});
  assert.ok(/^(SEARCH|SCAN) f /.test(plan(file, necessary)[0]) && /id>\?|USING (COVERING )?INDEX|PRIMARY KEY/.test(plan(file, necessary)[0]), 'the keyset walks film in id order: ' + text);
  assert.ok(!/USE TEMP B-TREE FOR ORDER BY/.test(text), 'no sort of the catalog: the keyset order is the index order: ' + text);
  const g = (t, e) => only(t, e.query, e.expect);
  g('lineage history', {query: "SELECT version_id FROM film_prediction_lineage WHERE film_id='film:1' ORDER BY replaced_at DESC, version_id DESC", expect: {film_prediction_lineage: /USING (COVERING )?INDEX film_prediction_lineage_by_time \(film_id=\?\)/}});
  g('retry exhausted count', {query: "SELECT COUNT(*) FROM film_prediction_retry WHERE attempts >= 10", expect: {film_prediction_retry: /USING COVERING INDEX film_prediction_retry_by_attempts \(attempts>\?\)/}});
  g('next retry', {query: "SELECT MIN(retry_at) FROM film_prediction_retry WHERE retry_at IS NOT NULL", expect: {film_prediction_retry: /USING COVERING INDEX film_prediction_retry_by_time/}});
  g('conflict diagnostics', {query: "SELECT COUNT(*) FROM film_prediction_pointer WHERE state='conflict'", expect: {film_prediction_pointer: /USING COVERING INDEX film_prediction_pointer_conflict/}});
  g('replay lookup', {query: "SELECT generation_event_id FROM film_prediction_fingerprint_generation WHERE film_id='film:1' AND run_id='r' AND input_digest='d' AND discriminator=0", expect: {film_prediction_fingerprint_generation: /USING (COVERING )?INDEX film_prediction_generation_replay \(film_id=\? AND run_id=\? AND input_digest=\? AND discriminator=\?\)/}});
  g('generations of one content', {query: "SELECT generation_event_id FROM film_prediction_fingerprint_generation WHERE film_id='film:1' AND fingerprint_hash='x' ORDER BY generated_at", expect: {film_prediction_fingerprint_generation: /USING (COVERING )?INDEX film_prediction_generation_by_content \(film_id=\? AND fingerprint_hash=\?\)/}});
  g('basis of a version', {query: "SELECT * FROM film_prediction_basis WHERE film_id='film:1' AND version_id='x' AND role='generated_with'", expect: {film_prediction_basis: /USING INDEX film_prediction_basis_by_version \(film_id=\? AND version_id=\? AND role=\?\)/}});
  g('basis of a generation', {query: "SELECT * FROM film_prediction_basis WHERE film_id='film:1' AND generation_event_id='x' AND role='observed_baseline'", expect: {film_prediction_basis: /USING INDEX film_prediction_basis_by_generation \(film_id=\? AND generation_event_id=\? AND role=\?\)/}});
  g('assessment of a version', {query: "SELECT * FROM film_prediction_assessment WHERE film_id='film:1' AND version_id='x'", expect: {film_prediction_assessment: PK}});
  g('reconciliation of a Film', {query: "SELECT * FROM film_prediction_reconciliation WHERE film_id='film:1'", expect: {film_prediction_reconciliation: /PRIMARY KEY \(film_id=\?\)/}});
  g('profile body', {query: "SELECT chunk_text FROM prediction_profile_chunk WHERE version=1 ORDER BY ordinal", expect: {prediction_profile_chunk: /PRIMARY KEY \(version=\?\)/}});
}

// ---- Profile body: measured bound and bounded chunk storage (decision 11) -------------------------------------------------------------------------------------
// The accepted text said the validators cap no profile size. They do: validateProfile rejects a profile whose JSON is longer than 60,000 characters. This pins that constant from the source,
// builds the largest valid profile (ASCII and a 3-byte alphabet), measures the stored record and the chunk count, and proves a lossless round trip through the real table.
{
  const src = fs.readFileSync('src/enrichment.js', 'utf8');
  const cap = /if\(JSON\.stringify\(p\)\.length>(\d+)\)return 'Profile too large'/.exec(src);
  assert.ok(cap, 'the profile size validator exists in src/enrichment.js');
  const CAP = Number(cap[1]);
  assert.equal(CAP, 60000, 'the existing validator bound is 60,000 characters of profile JSON');
  const fieldMax = {ratingScale: 1000, characterLogic: 2000, pace: 2000, payoffEnding: 2000, calibration: 3000, genrePreferences: 3000, comedyPreferences: 3000, horrorPreferences: 3000, scifiAdventurePreferences: 3000, actionPreferences: 3000};
  const structuralMax = Object.values(fieldMax).reduce((a, b) => a + b, 0) + 3 * 50 * 500 + 100 * (200 + 1000 + 8);
  assert.ok(structuralMax > CAP, 'the per-field maxima alone allow more than the total bound, so the 60,000 bound is the binding one (' + structuralMax + ' > ' + CAP + ')');
  const build = ch => {
    const p = {positiveSignals: [], negativeSignals: [], hardSkips: [], anchorFilms: []};
    for (const [k, n] of Object.entries(fieldMax)) p[k] = ch.repeat(n);
    let size = () => JSON.stringify(p).length, i = 0;
    while (size() < CAP - 600 && i < 50) { p.positiveSignals.push(ch.repeat(500)); i += 1; }
    i = 0;
    while (size() < CAP - 20 && i < 100) { p.anchorFilms.push({title: ch.repeat(10), rating: 3.5, reason: ch.repeat(Math.min(1000, CAP - 20 - size() - 40 > 0 ? CAP - 20 - size() - 40 : 1))}); i += 1; }
    return p;
  };
  const measure = ch => {
    const profile = build(ch), jsonLength = JSON.stringify(profile).length;
    assert.ok(jsonLength <= CAP, 'a valid profile is within the bound: ' + jsonLength);
    const record = JSON.stringify({version: 12, schemaVersion: 1, updatedAt: T, profileHash: H('profile'), profile, changeImpact: null, tasteProfileEventExpected: true, publicationMode: 2});
    return {profile, record, jsonLength, bytes: Buffer.byteLength(record, 'utf8')};
  };
  const ascii = measure('a'), cjk = measure('語');
  assert.ok(ascii.jsonLength > 55000 && cjk.jsonLength > 55000, 'both fixtures sit at the validator bound (ascii ' + ascii.jsonLength + ', 3-byte ' + cjk.jsonLength + ' characters)');
  assert.ok(cjk.bytes <= 3 * CAP + 1000, 'the stored record of a bound profile is at most 3 UTF-8 bytes per character plus the envelope: ' + cjk.bytes);
  const CHUNK = 32768; // an internal engineering parameter below the schema's hard 65,536 bound; it is not a product limit
  const split = text => { const out = []; let cur = '', size = 0; for (const c of text) { const b = Buffer.byteLength(c); if (size + b > CHUNK) { out.push(cur); cur = ''; size = 0; } cur += c; size += b; } if (cur) out.push(cur); return out; };
  const file = copyOf(full);
  let v = 100;
  const results = {};
  for (const [label, m] of [['ascii', ascii], ['3-byte', cjk]]) {
    const chunks = split(m.record);
    v += 1;
    const sha = P0.sha256(m.record);
    exec(file, 'PRAGMA foreign_keys=ON;\n' + insert('prediction_profile_record', {version: v, profile_hash: H('profile'), origin: 'd1', legacy_r2_key: null, content_sha256: sha, total_bytes: Buffer.byteLength(m.record), chunk_count: chunks.length, lineage_json: null, active: 0, created_at: T}) + chunks.map((c, i) => insert('prediction_profile_chunk', {version: v, ordinal: i, chunk_text: c})).join('\n'));
    assert.equal(sql(file, `SELECT COUNT(*) AS n FROM prediction_profile WHERE version=${v}`)[0].n, 0, label + ': the version exists with no legacy header and therefore no R2 key (the review finding: no R2 dependency for a new version)');
    assert.deepEqual(sql(file, `SELECT origin, legacy_r2_key, total_bytes, chunk_count FROM prediction_profile_record WHERE version=${v}`)[0], {origin: 'd1', legacy_r2_key: null, total_bytes: Buffer.byteLength(m.record), chunk_count: chunks.length}, label + ': header facts');
    const back = sql(file, `SELECT chunk_text FROM prediction_profile_chunk WHERE version=${v} ORDER BY ordinal`).map(r => r.chunk_text).join('');
    assert.equal(P0.sha256(back), sha, label + ': lossless round trip, verified against the existing header content_sha256');
    assert.equal(back, m.record);
    const biggestStatement = Math.max(...chunks.map(c => Buffer.byteLength(insert('prediction_profile_chunk', {version: v, ordinal: 0, chunk_text: c}))));
    assert.ok(biggestStatement < 100 * 1024, label + ': the largest chunk statement is below the 100 KB D1 statement limit (' + biggestStatement + ' bytes)');
    results[label] = {characters: m.jsonLength, recordBytes: m.bytes, chunks: chunks.length, largestStatementBytes: biggestStatement};
  }
  assert.ok(results['3-byte'].chunks <= 6 && results.ascii.chunks <= 2, 'a profile at the validator bound needs a handful of rows: ' + JSON.stringify(results));
  console.log('profile body measurement ' + JSON.stringify({validatorBoundCharacters: CAP, chunkBytes: CHUNK, ...results}));
}
console.log('migration 0064 film predictions relational ok');
