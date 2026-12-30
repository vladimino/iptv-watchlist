// AIR-860: 0121 retires the unused v1 show tables of 0001 (ADR 0248 decision 14). Offline: scratch sqlite over the real chain
// and the local D1 engine of workerd; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M121 = fs.readFileSync('migrations/0121_retire_v1_show_tables.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const DROPPED = ['film_epg_last_airing', 'film_generation', 'film_show', 'film_show_by_generation', 'published_film_show'];
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M121).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

// Rows in all three tables, as production has them: they must not refuse the apply.
const T = '2026-12-30T00:00:00.000Z';
const ROWS = `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:zz',1,'Invented','${T}');
INSERT INTO programme_generation (programme_run_id,phase,published_at) VALUES ('run-1','published','${T}');
INSERT INTO film_generation (programme_run_id,film_id) VALUES ('run-1','film:zz');
INSERT INTO film_show (programme_run_id,film_id,channel_id,start_ms) VALUES ('run-1','film:zz','c',1);
INSERT INTO film_epg_last_airing (film_id,airing_ms,programme_run_id) VALUES ('film:zz',1,'run-1');`;
const populated = () => { const file = migrated(120); exec(file, ROWS); return file; };

// Predecessor, partial and repeated applies and foreign references refuse and change nothing.
refuse(migrated(119), 'version 119');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing no-downgrade trigger', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['missing view', 'DROP VIEW published_film_show;'],
  ['missing index', 'DROP INDEX film_show_by_generation;'],
  ['missing table', 'DROP TABLE film_epg_last_airing;'],
  ['another index on a dropped table', 'CREATE INDEX zz_index ON film_generation(film_id);'],
  ['a trigger on a dropped table', 'CREATE TRIGGER zz_trigger AFTER INSERT ON film_show BEGIN SELECT 1; END;'],
  ['a view over a dropped table', 'CREATE VIEW zz_view AS SELECT * FROM Film_Show;'],
  ['a trigger of another table', 'CREATE TRIGGER zz_other AFTER INSERT ON film BEGIN DELETE FROM film_epg_last_airing; END;'],
  ['a foreign key', 'CREATE TABLE zz_child (run TEXT, film TEXT, FOREIGN KEY (run,film) REFERENCES film_generation(programme_run_id,film_id));'],
]) { const file = populated(); exec(file, statement); refuse(file, label); }

// The apply removes exactly the five objects, keeps every other object and row, and cannot be repeated.
{
  const file = populated();
  const before = objects(file);
  const tables = before.filter(o => o.type === 'table' && !DROPPED.includes(o.name) && o.name !== 'schema_contract').map(o => o.name);
  const data = () => tables.map(name => [name, sql(file, 'SELECT * FROM "' + name + '"')]);
  const kept = data();
  exec(file, M121);
  assert.equal(version(file), 121);
  assert.deepEqual(objects(file), before.filter(o => !DROPPED.includes(o.name)), 'only the five objects are gone');
  assert.deepEqual(data(), kept, 'every other row is unchanged');
  for (const name of ['film_show_episode', 'stage_film_show', 'stage_film_generation']) assert.ok(tables.includes(name), name + ' stays');
  assert.deepEqual(sql(file, 'PRAGMA foreign_key_check'), []);
  refuse(file, 'a second apply');
}

// The same batch on the local D1 engine, over a populated predecessor.
{
  const d1 = await workerdD1(populated());
  try {
    await d1.DB.batch(migrationStatements(M121).map(s => d1.DB.prepare(s).bind()));
    assert.equal((await d1.DB.prepare('SELECT version FROM schema_contract WHERE id=1').first()).version, 121);
    assert.equal((await d1.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('" + DROPPED.join("','") + "')").first()).n, 0);
  } finally { await d1.close(); }
}
console.log('migration 0121 retire v1 show tables: refusals, rows dropped, only five objects removed, D1 engine');
