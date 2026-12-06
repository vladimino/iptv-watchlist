// AIR-737 slice (a): migration 0065, the one partial expression index that makes the owed per-tick delivery indexed. Offline scratch sqlite only: refusals, an additive and inert
// apply, and the REAL query text of deliverTicks planned on the real migrated chain (a SEARCH of the index, no scan, no temporary B-tree), plus the equality of the index expression and DUE_MS.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {DELIVERY_RETRY_MS, DUE_QUERY} from '../src/catalog-enrichment-store.js';

const M65 = fs.readFileSync('migrations/0065_catalog_enrichment_tick_pending_due.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const v64 = migrated(64);
assert.equal(version(v64), 64);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M65).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(63)), 'version 63');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing tick table', 'DROP TABLE catalog_enrichment_tick;'],
  ['index name taken', 'CREATE INDEX catalog_enrichment_tick_pending_due ON catalog_enrichment_tick (tick_id);'],
  ['version 65 already', 'UPDATE schema_contract SET version=65 WHERE id=1;'],
]) { const file = copyOf(v64); exec(file, statement); refuse(file, label); }

// An additive, inert apply: one new index, no row changes, the version moves to 65 and never goes down.
const full = copyOf(v64);
const before = names(v64);
const ticks = sql(full, 'SELECT COUNT(*) AS n FROM catalog_enrichment_tick');
exec(full, M65);
assert.equal(version(full), 65);
assert.deepEqual(names(full).filter(n => !before.includes(n)), ['catalog_enrichment_tick_pending_due']);
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.deepEqual(sql(full, 'SELECT COUNT(*) AS n FROM catalog_enrichment_tick'), ticks, 'no tick row changes');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=64 WHERE id=1;').status, 0, 'no downgrade');
refuse(copyOf(full), 'second apply');

// The index expression equals the Worker expression (whitespace aside), so the planner can use it.
const norm = text => String(text).replace(/\s+/g, '').toLowerCase();
const stored = sql(full, "SELECT sql FROM sqlite_master WHERE name='catalog_enrichment_tick_pending_due'")[0].sql;
const dueFromWorker = DUE_QUERY.match(/AND (\(CAST.*?\))<=\?/)[1];
assert.ok(norm(stored).includes(norm(dueFromWorker.replace('delivery_attempts*' + DELIVERY_RETRY_MS, 'delivery_attempts*3600000'))), 'index expression equals DUE_MS');
assert.equal(DELIVERY_RETRY_MS, 3600000, 'the migration pins the one-hour back-off');

// The real query on the real migrated chain, planned with and without the index.
const plan = (file, query) => { const r = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + query.replace(/\?/g, '1') + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout).replace(/\s+/g, ' '); };
const without = plan(v64, DUE_QUERY);
assert.match(without, /SCAN catalog_enrichment_tick/, 'before the index: a scan');
assert.match(without, /TEMP B-TREE FOR ORDER BY/, 'before the index: a sort');
const withIndex = plan(full, DUE_QUERY);
assert.match(withIndex, /SEARCH catalog_enrichment_tick USING INDEX catalog_enrichment_tick_pending_due/, 'after the index: a search of the pending index');
assert.doesNotMatch(withIndex, /SCAN|TEMP B-TREE/, 'after the index: no scan and no temporary sort');

// Behaviour: the same rows in the same order with and without the index, and a delivered row leaves the index.
const seed = file => exec(file, "INSERT INTO catalog_enrichment_tick (tick_id,state,started_at,finished_at,delivery_attempts,counts_json) VALUES ('t1','finished','2026-12-06T08:00:00.000Z','2026-12-06T08:00:01.100Z',0,'{}'),('t2','stopped','2026-12-06T07:00:00.000Z','2026-12-06T07:00:01.200Z',0,'{}'),('t3','finished','2026-12-06T06:00:00.000Z','2026-12-06T06:00:01.300Z',2,'{}'),('t4','finished','2026-12-06T05:00:00.000Z','2026-12-06T05:00:01.400Z',0,'{}'),('t5','started','2026-12-06T09:00:00.000Z',NULL,0,'{}');UPDATE catalog_enrichment_tick SET delivered_at='2026-12-06T05:30:00.000Z' WHERE tick_id='t4';");
const columns = sql(v64, "SELECT name FROM pragma_table_info('catalog_enrichment_tick')").map(r => r.name);
assert.ok(['tick_id', 'state', 'started_at', 'finished_at', 'delivered_at', 'delivery_attempts'].every(c => columns.includes(c)));
const a = copyOf(v64), b = copyOf(full);
seed(a); seed(b);
const ask = file => sql(file, DUE_QUERY.replace(/<=\?/, '<=9999999999999').replace(/LIMIT \?/, 'LIMIT 10')).map(r => r.tick_id);
assert.deepEqual(ask(b), ask(a), 'same rows, same order');
assert.deepEqual(ask(b), ['t2', 't1', 't3'], 'oldest due first; delivered and started rows are not owed');
console.log('migration 0065 tick pending due: refusals, inert apply, the real query planned as an index SEARCH, same rows and order');
