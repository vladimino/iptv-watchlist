// AIR-1266: numbered 0120, film_release and the release part of the Catalog Enrichment state (ADR 0321 decision 5).
// Offline: scratch sqlite and the local D1 engine of workerd; nothing is applied anywhere and no request leaves the process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';
import * as D from '../src/catalog-enrichment-drain.js';

const M120 = fs.readFileSync('migrations/0120_film_release.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const rejects = (file, text, label) => assert.notEqual(run(file, text).status, 0, label);
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name");
const columns = file => sql(file, "SELECT name, type, \"notnull\" AS nn, dflt_value, pk FROM pragma_table_info('catalog_enrichment_state') ORDER BY cid");
const stateRows = file => sql(file, 'SELECT rowid AS state_rowid, ' + OLD_COLUMNS + ' FROM catalog_enrichment_state ORDER BY rowid');
const predecessor = () => {
  const file = migrated(119);
  assert.equal(version(file), 119, 'the real chain reaches version 119');
  return file;
};
const OLD_COLUMNS = 'film_id,part,source,slot,status,reason,cohort,held,anchor,source_version,refresh_epoch,plan_epoch,failures,transport_streak,failure_class,failure_signature,code_version,response_digest,pending_since,retry_at,due_since,expected_json,gaps_json,conflicts_json,hints_json,film_json,updated_at';
const AT = '2026-12-30T10:00:00.000Z';

assert.equal(migrationStatements(M120).length, 14, 'guard, copy, drop, table, rows back, drop copy, six indexes, film_release, version step');

// ---- refusals leave the database unchanged ----
const refuse = (file, label) => { const before = dump(file); rejects(file, M120, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(118), 'version 118');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 120 already', 'UPDATE schema_contract SET version=120 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0119 table missing', 'DROP TABLE collection_baseline_member;'],
  ['unexpected column', 'ALTER TABLE catalog_enrichment_state ADD COLUMN later TEXT;'],
  ['unexpected index', 'CREATE INDEX later_index ON catalog_enrichment_state (status);'],
  ['missing index', 'DROP INDEX catalog_enrichment_state_attention;'],
  ['unexpected trigger', 'CREATE TRIGGER later_trigger AFTER INSERT ON catalog_enrichment_state BEGIN SELECT 1; END;'],
  ['film_release taken', 'CREATE TABLE film_release (x);'],
  ['copy name taken', 'CREATE TABLE catalog_enrichment_state_copy (x);'],
  ['index name taken', 'CREATE TABLE catalog_enrichment_state_recheck (x);'],
]) { const file = predecessor(); exec(file, statement); refuse(file, label); }

// ---- a populated predecessor: every row, rowid, column, index and trigger of the rebuilt table is kept ----
const films = Array.from({length: 40}, (_, i) => 'film:tmdb:' + (i + 1));
const hex = 'a'.repeat(64);
const seed = [
  `INSERT INTO film (id,contract_version,updated_at) VALUES ${films.map(id => `('${id}',1,'${AT}')`).join(',')};`,
  `INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${AT}');`,
  `INSERT INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) VALUES ${films.map((id, i) => `('${id}','rated','${AT}','k${i}')`).join(',')};`,
];
for (const [i, id] of films.entries()) {
  seed.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,updated_at,plan_epoch,film_json) VALUES ('${id}','film','*',0,'${i % 9 ? 'active' : 'identity_disagreement'}',${i % 2 ? "'check_anchors'" : 'NULL'},'${i % 3 ? 'live' : 'history'}',${i % 5 ? 0 : 1},'${AT}','${AT}',${i},'{"a":${i}}');`);
  seed.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,cohort,held,anchor,source_version,refresh_epoch,failures,transport_streak,failure_class,failure_signature,code_version,response_digest,pending_since,retry_at,due_since,expected_json,gaps_json,conflicts_json,hints_json,updated_at) VALUES ('${id}','core','tmdb',0,'${['due', 'deferred_repair', 'complete', 'needs_attention'][i % 4]}','live',0,'a${i}','v1',2,3,4,'repairable','sig','c1','${hex}','${AT}','${AT}','${AT}','[1]','["g"]','{"c":1}','[]','${AT}');`);
  seed.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES ('${id}','credits','tmdb',${i % 2},'complete_with_gaps','credits_other_namespace','${AT}','${AT}'),('${id}','localization','wikidata',0,'not_applicable',NULL,'${AT}','${AT}');`);
}
// Gaps in the rowid sequence, so a copy that renumbers rows is seen.
seed.push("DELETE FROM catalog_enrichment_state WHERE film_id IN ('film:tmdb:2','film:tmdb:7');");

const full = predecessor();
exec(full, seed.join('\n'));
const before = {rows: stateRows(full), objects: objects(full), columns: columns(full)};
assert.ok(before.rows.length > 150);
exec(full, M120);
assert.equal(version(full), 120);
assert.deepEqual(stateRows(full), before.rows, 'every row with its rowid and every column value');
assert.equal(sql(full, 'SELECT COUNT(*) n FROM catalog_enrichment_state WHERE recheck_at IS NOT NULL')[0].n, 0, 'nothing is seeded');
assert.equal(sql(full, 'SELECT COUNT(*) n FROM film_release')[0].n, 0, 'nothing is backfilled');
assert.deepEqual(columns(full), [...before.columns, {name: 'recheck_at', type: 'TEXT', nn: 0, dflt_value: null, pk: 0}]);
const after = objects(full);
const added = after.filter(o => !before.objects.some(b => b.name === o.name));
assert.deepEqual(added.map(o => [o.type, o.name]), [['index', 'catalog_enrichment_state_recheck'], ['table', 'film_release']]);
assert.deepEqual(after.filter(o => o.name !== 'catalog_enrichment_state' && before.objects.some(b => b.name === o.name)), before.objects.filter(o => o.name !== 'catalog_enrichment_state'), 'every other object, the indexes and triggers included, is byte for byte the same');
// The table itself differs from the predecessor only by the wider part list, the new column and comment text.
const bare = text => text.replace(/--[^\n]*\n/g, '').replace(/\s+/g, ' ');
const tableOf = list => bare(list.find(o => o.name === 'catalog_enrichment_state').sql);
assert.equal(tableOf(after), tableOf(before.objects).replace("'localization'))", "'localization', 'release'))").replace("= 24), PRIMARY KEY", "= 24), recheck_at TEXT CHECK (recheck_at IS NULL OR length(recheck_at) = 24), PRIMARY KEY"));
assert.deepEqual(sql(full, 'PRAGMA foreign_key_check'), []);
assert.deepEqual(sql(full, 'PRAGMA integrity_check'), [{integrity_check: 'ok'}]);
refuse(full, 'second apply');
rejects(full, 'UPDATE schema_contract SET version=119 WHERE id=1;', 'no downgrade');

// A statement that fails after the table was dropped rolls the whole batch back.
{
  const file = predecessor(); exec(file, seed.join('\n'));
  const was = dump(file);
  const broken = M120.replace('CREATE INDEX catalog_enrichment_state_recheck ON catalog_enrichment_state (recheck_at,', 'CREATE INDEX catalog_enrichment_state_recheck ON catalog_enrichment_state (no_such_column,');
  assert.notEqual(broken, M120);
  rejects(file, broken, 'a late failure aborts');
  assert.equal(dump(file), was, 'the partial apply is rolled back');
}

// ---- the old constraints still hold, the release part and film_release are admitted and bounded ----
const state = (part, source, status, extra = '', values = '') => `INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at${extra}) VALUES ('film:tmdb:2','${part}','${source}',0,'${status}','${AT}','${AT}'${values});`;
exec(full, state('release', 'tmdb', 'complete', ',recheck_at', `,'${AT}'`));
rejects(full, state('release', 'tmdb', 'complete'), 'one release row per Film and source');
for (const [label, statement] of [
  ['unknown part', state('other', 'tmdb', 'due')],
  ['release is not the film row', state('release', '*', 'due')],
  ['release is not active', state('release', 'wikidata', 'active')],
  ['short recheck time', state('release', 'wikidata', 'complete', ',recheck_at', ",'2026'")],
  ['release has no chunk slot', state('release', 'wikidata', 'due').replace(",0,'due'", ",1,'due'")],
  ['unknown Film', state('release', 'tmdb', 'due').replace('film:tmdb:2', 'film:tmdb:999')],
]) rejects(full, statement, label);
const release = (film, over = {}) => {
  const row = {film_id: film, source: 'tmdb_movie', source_id: '42', release_date: '2027-03-01', release_status: 'Planned', observed_at: AT, ...over};
  const value = v => (v === null ? 'NULL' : `'${v}'`);
  return `INSERT INTO film_release (${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(value).join(',')});`;
};
exec(full, release('film:tmdb:1'));
exec(full, release('film:tmdb:3', {source: 'tmdb_tv', release_date: null, release_status: null}));
exec(full, "UPDATE film_release SET release_date='2027-04-02', release_status='Released' WHERE film_id='film:tmdb:1';");
for (const [label, over] of [
  ['year only', {release_date: '2027'}], ['impossible date', {release_date: '2027-02-30'}], ['date with time', {release_date: AT}],
  ['unknown source', {source: 'letterboxd'}], ['no source id', {source_id: null}], ['empty status', {release_status: ''}], ['no observation time', {observed_at: null}],
]) rejects(full, release('film:tmdb:4', over), label);
rejects(full, release('film:tmdb:999'), 'unknown Film');
rejects(full, release('film:tmdb:1'), 'one row per Film');
exec(full, "DELETE FROM catalog_enrichment_state WHERE film_id='film:tmdb:3'; DELETE FROM catalog_enrichment_member WHERE film_id='film:tmdb:3'; DELETE FROM film WHERE id='film:tmdb:3';");
assert.equal(sql(full, "SELECT COUNT(*) n FROM film_release WHERE film_id='film:tmdb:3'")[0].n, 0, 'the facts follow a deleted Film row (a merge)');
// The four triggers of the scope and membership tables still move `held` on the rebuilt table.
exec(full, "UPDATE catalog_enrichment_scope SET enabled=0, revision=2 WHERE scope='rated';");
assert.equal(sql(full, 'SELECT COUNT(*) n FROM catalog_enrichment_state WHERE held=0')[0].n, 0);
exec(full, "UPDATE catalog_enrichment_scope SET enabled=1, revision=3 WHERE scope='rated';");
assert.equal(sql(full, 'SELECT COUNT(*) n FROM catalog_enrichment_state WHERE held=1')[0].n, 0);

// ---- the unchanged runtime does the same work, with the same plans, on the old and the new schema ----
const VERIFY = "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE = `INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'${EMPTY}','${EMPTY}','2026-11-11T09:00:01.000Z');`;
const T = '2026-11-26T10:12:00.000Z';
const ids = [100, 101, 102];
const world = schema => {
  const file = predecessor();
  if (schema === 120) exec(file, M120);
  exec(file, VERIFY + BASELINE + ids.map(id => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);`).join('')
    + `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`
    + ids.map(id => `INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join(''));
  return file;
};
const response = body => ({status: 200, ok: true, headers: {get: () => null}, text: async () => JSON.stringify(body), body: null});
const fetchImpl = async url => {
  url = String(url);
  if (url.startsWith('https://query.wikidata.org/')) return response({results: {bindings: []}});
  const id = Number(/movie\/(\d+)/.exec(url)[1]);
  return response({id, release_date: '1999-03-30', runtime: 100, overview: 's' + id, poster_path: '/p.jpg', genres: [{id: 18, name: 'G'}], credits: {cast: [{id: id * 1000, name: 'A', order: 0}], crew: [{id: id * 10 + 1, name: 'D', job: 'Director'}]}, translations: {translations: [{iso_639_1: 'ru', iso_3166_1: 'RU', data: {title: 'Т' + id, overview: ''}}]}, images: {posters: []}});
};
const drain = async schema => {
  const file = world(schema), statements = new Set();
  const note = text => { if (/catalog_enrichment_state/.test(text)) statements.add(text); };
  const env = {DB: d1Standin(file, {onQuery: note, onBatch: async list => list.forEach(item => note(item.text))})};
  let tick = 0;
  const clock = () => new Date(Date.parse(T) + (tick++) * 1000).toISOString();
  const stops = [];
  for (let n = 0; n < 2; n += 1) stops.push((await D.drain(env, {runId: 'run-' + n, clock, tools: {}, fetchImpl})).stop);
  return {file, statements: [...statements], stops};
};
const old = await drain(119), fresh = await drain(120);
assert.deepEqual(fresh.stops, old.stops);
const settled = file => sql(file, 'SELECT ' + OLD_COLUMNS + " FROM catalog_enrichment_state WHERE part<>'release' ORDER BY film_id,part,source,slot").map(row => ({...row, code_version: null, due_since: null, updated_at: null, film_json: row.film_json?.replace(/"anchorCheckedAt":"[^"]*"/, '') ?? null})); // the release writer asks the clock too
assert.ok(settled(old.file).length >= 9 && settled(old.file).some(row => row.status === 'complete'), 'the run did real work');
assert.deepEqual(settled(fresh.file), settled(old.file), 'the same state rows');
// The release writer (AIR-1267) adds its own settled rows on 120 and nothing on 119.
assert.equal(sql(old.file, "SELECT COUNT(*) n FROM catalog_enrichment_state WHERE part='release'")[0].n, 0);
assert.equal(sql(fresh.file, "SELECT COUNT(*) n FROM catalog_enrichment_state WHERE part='release' AND status='complete'")[0].n, ids.length);
assert.equal(sql(fresh.file, 'SELECT COUNT(*) n FROM film_release')[0].n, ids.length);
assert.ok(old.statements.length > 10, 'statements of the state table were seen');
const plan = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'EXPLAIN QUERY PLAN ' + text.trim().replace(/;$/, '') + ';', encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr + text); return String(r.stdout); };
for (const text of old.statements) assert.equal(plan(fresh.file, text), plan(old.file, text), 'the same query plan: ' + text.slice(0, 200));

// ---- the D1 engine of workerd applies the whole file as one batch ----
{
  const file = predecessor(); exec(file, seed.join('\n'));
  const d1 = await workerdD1(file);
  try {
    const read = async () => (await d1.DB.prepare('SELECT rowid AS state_rowid, ' + OLD_COLUMNS + ' FROM catalog_enrichment_state ORDER BY rowid').all()).results;
    const was = await read();
    await d1.DB.batch(migrationStatements(M120).map(text => d1.DB.prepare(text).bind()));
    assert.deepEqual(await read(), was);
    assert.equal((await d1.DB.prepare('SELECT version FROM schema_contract WHERE id=1').first()).version, 120);
    await assert.rejects(d1.run(release('film:tmdb:1', {release_date: '2027-02-30'})), /CHECK/);
    await d1.run(release('film:tmdb:1'));
  } finally { await d1.close(); }
}

console.log('migration 0120 release schema: refusals, rows and objects preserved, constraints, same work and plans on 119 and 120, D1 engine');
