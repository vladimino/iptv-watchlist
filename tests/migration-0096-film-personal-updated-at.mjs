// AIR-1035 / ADR 0243 amendment: numbered 0096, film.personal_updated_at. Offline scratch sqlite only.
// Number 0096 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M96 = fs.readFileSync('migrations/0096_film_recent_changes.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('film','film_personal_updated') ORDER BY name");
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

assert.equal(Op.filePinned(Op.V95_MANIFEST[0], Buffer.from(M96)), true);

const v95 = migrated(95);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M96).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(94)), 'version 94');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['column already', 'ALTER TABLE film ADD COLUMN personal_updated_at TEXT;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['incomplete 0095', 'DROP TABLE film_anticipation;'],
]) { const file = copyOf(v95); exec(file, statement); refuse(file, label); }

const full = copyOf(v95);
exec(full, "INSERT INTO film (id, contract_version, updated_at) VALUES ('film:one',1,'2026-12-23T00:00:00.000Z');");
const before = objects(full);
exec(full, M96);
assert.equal(version(full), 96);
assert.deepEqual(objects(full), before, 'no other object changed');
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM film WHERE personal_updated_at IS NOT NULL')[0].n, 0, 'no backfill');
refuse(copyOf(full), 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=95 WHERE id=1;').status, 0, 'no downgrade');

console.log('migration 0096 film personal_updated_at: refusals, existing objects preserved, no backfill, no downgrade');
