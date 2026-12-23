// AIR-976 / ADR 0267: numbered 0091, nullable published_epg_generation.discovery_replayed_at. Offline scratch sqlite only.
// Number 0091 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied.
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import {d1Standin} from './d1-standin.mjs';

const M91 = fs.readFileSync('migrations/0091_discovery_replayed_mark.sql', 'utf8');
const STAGED = fs.readFileSync('migrations/staged/discovery-replayed-mark.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const fails = (file, text, label, pattern) => { const r = run(file, text); assert.notEqual(r.status, 0, label); if (pattern) assert.match(String(r.stderr), pattern, label); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const hasMark = file => sql(file, "SELECT name FROM pragma_table_info('published_epg_generation') WHERE name='discovery_replayed_at'").length === 1;

{
 const item = Op.V90_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0091_discovery_replayed_mark.sql');
 assert.equal(Op.filePinned(item, bytes), true);
 assert.match(STAGED, /^-- STAGED CARRIER/);
 assert.doesNotMatch(STAGED, /UPDATE schema_contract/);
 assert.doesNotMatch(STAGED, /INSERT INTO schema_contract/);
 const staged = STAGED.split('\n').filter(line => !line.startsWith('--')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
 const first = M91.indexOf('ALTER TABLE published_epg_generation'), last = M91.indexOf('UPDATE schema_contract');
 assert.ok(first > 0 && last > first);
 assert.equal(M91.slice(first, last).trim(), staged, 'the numbered DDL is the staged carrier, byte for byte');
 assert.match(M91.slice(0, first), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
 assert.match(M91.slice(last), /SET version = 91[\s\S]*WHERE id = 1 AND version = 90;\s*$/);
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 3, statements.map(text => text.slice(0, 40)).join(' | '));
 assert.match(statements[0], /^INSERT INTO schema_contract/);
 assert.match(statements[2], /^UPDATE schema_contract/);
}

const v90 = migrated(90);
assert.equal(version(v90), 90);
assert.equal(hasMark(v90), false);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M91).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(89)), 'version 89');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing published_epg_generation', 'PRAGMA foreign_keys=OFF; DROP TABLE published_epg_generation;'],
  ['column already there (partial schema)', 'ALTER TABLE published_epg_generation ADD COLUMN discovery_replayed_at TEXT;'],
  ['version 91 already', 'UPDATE schema_contract SET version=91 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
]) { const file = copyOf(v90); exec(file, statement); refuse(file, label); }

// A populated v90: rows, pins and slots survive, every constraint and index of the table is unchanged, and nothing is marked or backfilled.
const full = copyOf(v90);
exec(full, STAGE_A_OPEN_SQL);
exec(full, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run-a','published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z'),('run-b','published','2026-12-21T00:00:00Z','x','2026-12-21T00:00:00Z');
 UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-b',generation=2,watchlist_generation=2;
 INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES ('run-a','tmdb_1001','c1',1000,2000,'C','discovery','slot'),('run-b','tmdb_1002','c2',3000,4000,'C','discovery','slot');`);
const READ = {programmeRunId: 'run-b', generation: 2, from: 0, to: 10_000, now: 1500, minRating: 4, minProbability: .7, limit: 16};
const indexesOf = file => sql(file, "SELECT name, tbl_name, sql FROM sqlite_master WHERE type IN ('index','trigger') ORDER BY name");
const beforeIndexes = indexesOf(full);
const beforeNames = names(v90);
const beforeRows = sql(full, 'SELECT programme_run_id, phase, published_at, payload_sha256, created_at FROM published_epg_generation ORDER BY programme_run_id');
const beforeShows = sql(full, 'SELECT * FROM published_epg_show ORDER BY programme_run_id, channel_id');
const beforeAuthority = sql(full, 'SELECT * FROM published_epg_authority');
const oldWorkerRead = await PublishedEpg.readFindsPage({DB: d1Standin(full)}, READ).catch(error => ({failed: String(error && error.message)}));
exec(full, M91);
assert.equal(version(full), 91);
assert.equal(hasMark(full), true);
assert.deepEqual(names(full).filter(n => !beforeNames.includes(n)), [], 'no new named object besides the altered table');
assert.deepEqual(indexesOf(full), beforeIndexes, 'no index or trigger added, dropped or changed');
assert.deepEqual(sql(full, 'SELECT programme_run_id, phase, published_at, payload_sha256, created_at FROM published_epg_generation ORDER BY programme_run_id'), beforeRows);
assert.deepEqual(sql(full, 'SELECT * FROM published_epg_show ORDER BY programme_run_id, channel_id'), beforeShows);
assert.deepEqual(sql(full, 'SELECT * FROM published_epg_authority'), beforeAuthority);
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM published_epg_generation WHERE discovery_replayed_at IS NOT NULL')[0].n, 0, 'nothing is marked or backfilled');
// The delivered code on the new schema, with no mark present, reads what it read before the column: the pinned run only (ADR 0267: carry-over needs a marked predecessor).
const newWorkerRead = await PublishedEpg.readFindsPage({DB: d1Standin(full)}, READ).catch(error => ({failed: String(error && error.message)}));
assert.equal(oldWorkerRead.failed, undefined, String(oldWorkerRead.failed));
assert.deepEqual(newWorkerRead, oldWorkerRead, 'old and new schema return the same Finds page while no run is marked');
refuse(copyOf(full), 'second apply');
// The column is nullable TEXT and takes any text, write-once is the writer\'s guard (UPDATE ... IS NULL), not a CHECK here.
exec(full, "UPDATE published_epg_generation SET discovery_replayed_at='2026-12-21T14:00:00Z' WHERE programme_run_id='run-a';");
assert.equal(sql(full, "SELECT discovery_replayed_at AS at FROM published_epg_generation WHERE programme_run_id='run-a'")[0].at, '2026-12-21T14:00:00Z');
fails(full, 'UPDATE schema_contract SET version=90 WHERE id=1;', 'no downgrade');

{
 const chain = migrated(91);
 assert.equal(version(chain), 91);
 assert.equal(hasMark(chain), true);
 assert.deepEqual(names(chain).filter(n => !names(full).includes(n)), [], 'the full chain carries the same objects as the numbered apply');
}

console.log('migration 0091 published_epg_generation.discovery_replayed_at: refusals, populated v90, preserved rows and objects, old and new schema reads, no downgrade');
