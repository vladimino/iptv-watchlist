import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-738 / ADR 0247: numbered 0088, the inert Catalog Enrichment episode schema. Offline scratch sqlite only.
// Number 0088 assigned by the Product Owner on 20 Dec 2026. Assignment is not an apply GO. Not applied. AIR-739 is not this file.
import {OWED_EPISODES_QUERY} from '../src/catalog-enrichment-episode-d1.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M88 = fs.readFileSync('migrations/0088_catalog_enrichment_episode.sql', 'utf8');
const STAGED = fs.readFileSync('migrations/staged/catalog-enrichment-episode.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const fails = (file, text, label, pattern) => { const r = run(file, text); assert.notEqual(r.status, 0, label); if (pattern) assert.match(String(r.stderr), pattern, label); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const AT = '2026-12-06T10:00:00.000Z';

{
 const item = Op.V87_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0088_catalog_enrichment_episode.sql');
 assert.equal(Op.filePinned(item, bytes), true);
 assert.match(STAGED, /^-- STAGED CARRIER/);
 assert.doesNotMatch(STAGED, /UPDATE schema_contract/);
 assert.doesNotMatch(STAGED, /INSERT INTO schema_contract/);
 const staged = STAGED.split('\n').filter(line => !line.startsWith('--')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
 const first = M88.indexOf('ALTER TABLE projection_run'), last = M88.indexOf('UPDATE schema_contract');
 assert.ok(first > 0 && last > first);
 assert.equal(M88.slice(first, last).trim(), staged);
 assert.match(M88.slice(0, first), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
 assert.match(M88.slice(last), /SET version = 88[\s\S]*WHERE id = 1 AND version = 87;\s*$/);
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 13, statements.map(text => text.slice(0, 40)).join(' | '));
 assert.match(statements[0], /^INSERT INTO schema_contract/);
 assert.match(statements[12], /^UPDATE schema_contract/);
}

const v87 = migrated(87);
assert.equal(version(v87), 87);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M88).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(86)), 'version 86');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing 0066 index', 'DROP INDEX catalog_enrichment_tick_pending_due;'],
  ['missing tick table', 'PRAGMA foreign_keys=OFF; DROP TABLE catalog_enrichment_tick;'],
  ['lease column already there', 'ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER;'],
  ['tick column already there', 'ALTER TABLE catalog_enrichment_tick ADD COLUMN attempt_gen INTEGER;'],
  ['episode name taken', 'CREATE TABLE catalog_enrichment_episode (x INTEGER);'],
  ['generation index name taken', 'CREATE INDEX catalog_enrichment_tick_gen ON catalog_enrichment_tick (tick_id);'],
  ['version 88 already', 'UPDATE schema_contract SET version=88 WHERE id=1;'],
]) { const file = copyOf(v87); exec(file, statement); refuse(file, label); }

// An additive, inert apply: no row written anywhere, the pending index is replaced under the same name, the version moves to 88 and never goes down.
const full = copyOf(v87);
const before = names(v87);
const counts = file => ({ticks: sql(file, 'SELECT COUNT(*) AS n FROM catalog_enrichment_tick')[0].n, runs: sql(file, 'SELECT COUNT(*) AS n FROM projection_run')[0].n});
const seen = counts(full);
exec(full, M88);
assert.equal(version(full), 88);
assert.deepEqual(names(full).filter(n => !before.includes(n)), ['catalog_enrichment_episode', 'catalog_enrichment_episode_keep', 'catalog_enrichment_episode_open', 'catalog_enrichment_episode_owed', 'catalog_enrichment_episode_sealed', 'catalog_enrichment_tick_gen']);
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.deepEqual(counts(full), seen, 'no row written');
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM catalog_enrichment_episode')[0].n, 0, 'no gate row: the episode table is empty until the activation');
assert.deepEqual(sql(full, "SELECT name FROM pragma_table_info('projection_run') WHERE name='attempt_gen'"), [{name: 'attempt_gen'}]);
assert.deepEqual(sql(full, "SELECT name FROM pragma_table_info('catalog_enrichment_tick') WHERE name='attempt_gen'"), [{name: 'attempt_gen'}]);
fails(full, 'UPDATE schema_contract SET version=86 WHERE id=1;', 'no downgrade');
refuse(copyOf(full), 'second apply');

// The tick generation is unique and at least 1; a tick without a generation is unchanged.
const tick = (file, id, gen) => exec(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,attempt_gen) VALUES ('${id}','${AT}','started','{}',${gen});`);
{
 const file = copyOf(full);
 tick(file, 'a-g1', 1); tick(file, 'b-g2', 2); tick(file, 'plain', 'NULL'); tick(file, 'plain2', 'NULL');
 fails(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,attempt_gen) VALUES ('dup','${AT}','started','{}',1);`, 'a generation is unique');
 fails(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,attempt_gen) VALUES ('zero','${AT}','started','{}',0);`, 'generation >= 1');
 fails(file, "UPDATE projection_run SET attempt_gen=0 WHERE projection='x';INSERT INTO projection_run (projection,attempt_gen) VALUES ('catalog_enrichment',0);", 'lease generation >= 1');
}

// The episode row.
const open = (file, lower) => exec(file, `INSERT INTO catalog_enrichment_episode (lower_gen) VALUES (${lower});`);
{
 const file = copyOf(full);
 open(file, 5);
 fails(file, 'INSERT INTO catalog_enrichment_episode (lower_gen) VALUES (9);', 'at most one open episode', /UNIQUE/);
 fails(file, 'INSERT INTO catalog_enrichment_episode (lower_gen) VALUES (0);', 'lower_gen >= 1');
 fails(file, `UPDATE catalog_enrichment_episode SET closed_through=4,closed_at='${AT}',close_reason='quiescence' WHERE lower_gen=5;`, 'closed_through >= lower_gen');
 fails(file, `UPDATE catalog_enrichment_episode SET closed_through=6 WHERE lower_gen=5;`, 'the three close columns move together');
 fails(file, `UPDATE catalog_enrichment_episode SET units=3 WHERE lower_gen=5;`, 'no frozen result while open');
 fails(file, `UPDATE catalog_enrichment_episode SET warning_delivered_at='${AT}' WHERE lower_gen=5;`, 'a delivered mark needs its generation');
 fails(file, `UPDATE catalog_enrichment_episode SET first_warning_gen=4 WHERE lower_gen=5;`, 'first_warning_gen >= lower_gen');
 fails(file, `UPDATE catalog_enrichment_episode SET closed_through=6,closed_at='${AT}',close_reason='paused' WHERE lower_gen=5;`, 'closed reason set');
 exec(file, "UPDATE catalog_enrichment_episode SET first_warning_gen=6 WHERE lower_gen=5;");
 fails(file, "UPDATE catalog_enrichment_episode SET first_warning_gen=7 WHERE lower_gen=5;", 'first_warning_gen is set once', /sealed/);
 fails(file, `UPDATE catalog_enrichment_episode SET closed_through=5,closed_at='${AT}',close_reason='quiescence' WHERE lower_gen=5;`, 'a warning after the close is refused');
 exec(file, `UPDATE catalog_enrichment_episode SET closed_through=8,closed_at='${AT}',close_reason='quiescence',units=NULL,film_steps=4,errors=0,failed_statements=NULL WHERE lower_gen=5;`);
 assert.deepEqual(sql(file, 'SELECT units,film_steps,errors,failed_statements FROM catalog_enrichment_episode WHERE lower_gen=5'), [{units: null, film_steps: 4, errors: 0, failed_statements: null}], 'NULL is unknown, not zero');
 for (const statement of ["UPDATE catalog_enrichment_episode SET film_steps=5 WHERE lower_gen=5;", "UPDATE catalog_enrichment_episode SET closed_through=9 WHERE lower_gen=5;", "UPDATE catalog_enrichment_episode SET provenance_json='{}' WHERE lower_gen=5;", "UPDATE catalog_enrichment_episode SET lower_gen=2 WHERE lower_gen=5;"]) fails(file, statement, 'a sealed episode is immutable: ' + statement, /sealed/);
 fails(file, "DELETE FROM catalog_enrichment_episode WHERE lower_gen=5;", 'a sealed episode cannot be deleted', /keep/);
 open(file, 9);
 exec(file, `UPDATE catalog_enrichment_episode SET warning_delivered_at='${AT}',attempts=attempts+1,next_attempt_at=5 WHERE lower_gen=5;`);
 fails(file, `UPDATE catalog_enrichment_episode SET warning_delivered_at='2026-12-06T11:00:00.000Z' WHERE lower_gen=5;`, 'a delivered mark is written once', /sealed/);
 exec(file, 'DELETE FROM catalog_enrichment_episode WHERE lower_gen=9;');
 open(file, 9);
 exec(file, 'UPDATE catalog_enrichment_episode SET first_error_gen=9 WHERE lower_gen=9;');
 fails(file, 'DELETE FROM catalog_enrichment_episode WHERE lower_gen=9;', 'an episode with an observation cannot be deleted', /keep/);
}

// The owed index: the owed query is a SEARCH of the partial index, and a delivered row leaves it.
{
 const file = copyOf(full);
 open(file, 1);
 exec(file, `UPDATE catalog_enrichment_episode SET closed_through=3,closed_at='${AT}',close_reason='quiescence',first_warning_gen=2 WHERE lower_gen=1;`);
 exec(file, `INSERT INTO catalog_enrichment_episode (lower_gen) VALUES (4);`);
 const owed = OWED_EPISODES_QUERY.replace(/^SELECT .*? FROM catalog_enrichment_episode/, 'SELECT lower_gen FROM catalog_enrichment_episode').replace('next_attempt_at<=?','next_attempt_at<=9999').replace('LIMIT ?','LIMIT 10');
 const plan = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + owed + ';', encoding: 'utf8'});
 const text = String(plan.stdout).replace(/\s+/g, ' ');
 assert.match(text, /SEARCH catalog_enrichment_episode USING INDEX catalog_enrichment_episode_owed/, text);
 assert.doesNotMatch(text, /SCAN|TEMP B-TREE/, text);
 assert.deepEqual(sql(file, owed).map(r => r.lower_gen), [1], 'the sealed episode with an undelivered warning and final is owed; the open empty one is not');
 exec(file, `UPDATE catalog_enrichment_episode SET warning_delivered_at='${AT}',final_delivered_at='${AT}' WHERE lower_gen=1;`);
 assert.deepEqual(sql(file, owed), [], 'a delivered episode leaves the owed set');
 exec(file, `UPDATE catalog_enrichment_episode SET closed_through=5,closed_at='${AT}',close_reason='quiescence',units=0,film_steps=0,errors=0,failed_statements=0 WHERE lower_gen=4;`);
 assert.deepEqual(sql(file, owed), [], 'zero work: no final owed');
 exec(file, `INSERT INTO catalog_enrichment_episode (lower_gen,closed_through,closed_at,close_reason) VALUES (6,6,'${AT}','quiescence');`);
 assert.deepEqual(sql(file, owed).map(r => r.lower_gen), [6], 'unknown totals (NULL) are not zero work: the final is owed');
}
// The tick pending index is REPLACED by one that excludes covered ticks: same name, same due expression.
{
 const idx = sql(full, "SELECT sql FROM sqlite_master WHERE type='index' AND name='catalog_enrichment_tick_pending_due'")[0].sql;
 assert.match(idx, /AND covered IS NULL/, 'the pending index excludes covered diagnostic ticks');
 assert.equal(sql(v87, "SELECT sql FROM sqlite_master WHERE name='catalog_enrichment_tick_pending_due'")[0].sql.includes('covered'), false, 'before 0088 the 0066 index is unchanged');
 const file = copyOf(full);
 exec(file, "INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen,covered) VALUES ('c1','2026-12-06T10:00:00.000Z','2026-12-06T10:00:01.000Z','finished','{}',1,1);");
 assert.throws(() => exec(file, "INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,covered) VALUES ('c2','2026-12-06T10:00:00.000Z','finished','{}',0);"), /CHECK|constraint/i, 'covered is 1 or NULL');
}
console.log('migration 0088 catalog enrichment episode schema: refusals, inert apply, closed constraints, open-once, sealed and keep triggers, owed index SEARCH');
