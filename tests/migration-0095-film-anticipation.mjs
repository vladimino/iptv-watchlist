// AIR-1047 / ADR 0285: numbered 0095, the owner preference film_anticipation. Offline scratch sqlite only.
// Number 0095 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M95 = fs.readFileSync('migrations/0095_film_anticipation.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name <> 'film_anticipation' ORDER BY name");
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

assert.match(M95, /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
assert.match(M95.slice(M95.indexOf('UPDATE schema_contract')), /SET version = 95[\s\S]*WHERE id = 1 AND version = 94;\s*$/);
assert.equal(Op.filePinned(Op.V94_MANIFEST[0], Buffer.from(M95)), true);

const v94 = migrated(94);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M95).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(93)), 'version 93');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['table already', 'CREATE TABLE film_anticipation (id INTEGER);'],
  ['version 95 already', 'UPDATE schema_contract SET version=95 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['incomplete 0094', 'DROP TABLE monitor_incident;'],
]) { const file = copyOf(v94); exec(file, statement); refuse(file, label); }

const full = copyOf(v94);
const before = objects(full);
exec(full, M95);
assert.equal(version(full), 95);
assert.deepEqual(objects(full), before, 'no existing object changed');
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM film_anticipation')[0].n, 0, 'no backfill');
const insert = (film, at, on) => run(full, "PRAGMA foreign_keys=ON; INSERT INTO film_anticipation VALUES ('" + film + "','" + at + "','" + on + "');").status;
exec(full, "INSERT INTO film (id, contract_version, updated_at) VALUES ('film:one',1,'2026-12-23T00:00:00.000Z');");
assert.notEqual(insert('film:none', '2026-12-23T09:00:00.000Z', '2026-12-23'), 0, 'foreign key');
assert.notEqual(insert('film:one', '2026-12-23T09:00:00Z', '2026-12-23'), 0, 'epoch length');
assert.notEqual(insert('film:one', '2026-12-23T09:00:00.000Z', '2026-12-2'), 0, 'date length');
assert.equal(insert('film:one', '2026-12-23T09:00:00.000Z', '2026-12-23'), 0);
assert.notEqual(insert('film:one', '2026-12-23T09:00:00.000Z', '2026-12-23'), 0, 'one row per Film');
refuse(copyOf(full), 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=94 WHERE id=1;').status, 0, 'no downgrade');
assert.equal(version(migrated(95)), 95);

console.log('migration 0095 film anticipation: refusals, populated v94 objects preserved, constraints, no backfill, no downgrade');
