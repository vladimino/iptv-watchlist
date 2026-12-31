// AIR-893: 0124 retires the unread prediction tables of 0001 and 0007 (ADR 0245 decisions 10 and 12). Offline: scratch sqlite over the real chain
// and the local D1 engine of workerd; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M124 = fs.readFileSync('migrations/0124_retire_v1_prediction_tables.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const TABLES = ['prediction_current', 'prediction_history', 'prediction_queue'];
const TRIGGERS = ['insert', 'update', 'delete'].map(op => 'prediction_serving_closes_prediction_queue_' + op);
const DROPPED = [...TABLES, ...TRIGGERS];
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M124).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

// Rows in all three tables: they must not refuse the apply.
const T = '2026-12-31T00:00:00.000Z';
const ROWS = `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:zz',1,'Invented','${T}');
INSERT INTO prediction_current (film_id,updated_at) VALUES ('film:zz','${T}');
INSERT INTO prediction_history (film_id,replaced_at,payload_json,r2_key,content_sha256) VALUES ('film:zz','${T}','{}','k','s');
INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (0,'{}',0);`;
const populated = () => { const file = migrated(123); exec(file, ROWS); return file; };

// Predecessor, partial and repeated applies and foreign references refuse and change nothing.
refuse(migrated(122), 'version 122');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing no-downgrade trigger', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['missing table', 'DROP TABLE prediction_history;'],
  ['another index on a dropped table', 'CREATE INDEX zz_index ON prediction_current(updated_at);'],
  ['another trigger on a dropped table', 'CREATE TRIGGER zz_trigger AFTER INSERT ON prediction_queue BEGIN SELECT 1; END;'],
  ['a view over a dropped table', 'CREATE VIEW zz_view AS SELECT * FROM Prediction_History;'],
  ['a trigger of another table', 'CREATE TRIGGER zz_other AFTER INSERT ON film BEGIN DELETE FROM prediction_current; END;'],
]) { const file = populated(); exec(file, statement); refuse(file, label); }

// The apply removes exactly the three tables with their triggers, keeps every other object and row, and cannot be repeated.
{
  const file = populated();
  const before = objects(file);
  for (const name of DROPPED) assert.ok(before.some(o => o.name === name), name + ' exists before');
  const tables = before.filter(o => o.type === 'table' && !DROPPED.includes(o.name) && o.name !== 'schema_contract').map(o => o.name);
  const data = () => tables.map(name => [name, sql(file, 'SELECT * FROM "' + name + '"')]);
  const kept = data();
  exec(file, M124);
  assert.equal(version(file), 124);
  assert.deepEqual(objects(file), before.filter(o => !DROPPED.includes(o.name)), 'only the three tables and their triggers are gone');
  assert.deepEqual(data(), kept, 'every other row is unchanged');
  assert.deepEqual(sql(file, 'PRAGMA foreign_key_check'), []);
  refuse(file, 'a second apply');
}

// The same batch on the local D1 engine, over a populated predecessor.
{
  const d1 = await workerdD1(populated());
  try {
    await d1.DB.batch(migrationStatements(M124).map(s => d1.DB.prepare(s).bind()));
    assert.equal((await d1.DB.prepare('SELECT version FROM schema_contract WHERE id=1').first()).version, 124);
    assert.equal((await d1.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('" + DROPPED.join("','") + "')").first()).n, 0);
  } finally { await d1.close(); }
}
console.log('migration 0124 retire v1 prediction tables: refusals, rows dropped, only three tables and their triggers removed, D1 engine');
