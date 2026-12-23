// AIR-1015 / ADR 0272 node N1: numbered 0094, the Monitor control state. Offline scratch sqlite only.
// Number 0094 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
// The table constraints are proven on the staged carrier in monitor-control-state-schema.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M94 = fs.readFileSync('migrations/0094_monitor_control_state.sql', 'utf8');
const STAGED = fs.readFileSync('migrations/staged/monitor-control-state.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name NOT LIKE 'monitor_%' ORDER BY name");
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const strip = text => text.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n').trim();
const first = M94.indexOf('CREATE TABLE'), last = M94.indexOf('UPDATE schema_contract');
assert.ok(first > 0 && last > first);
assert.equal(M94.slice(first, last).trim(), strip(STAGED), 'the numbered statements are the staged carrier, byte for byte');
assert.match(M94.slice(0, first), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
assert.match(M94.slice(last), /SET version = 94[\s\S]*WHERE id = 1 AND version = 93;\s*$/);
assert.equal(Op.filePinned(Op.V93_MANIFEST[0], Buffer.from(M94)), true);

const v93 = migrated(93);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M94).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(92)), 'version 92');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['control table already', 'CREATE TABLE monitor_control (id INTEGER);'],
  ['incident table already', 'CREATE TABLE monitor_incident (id INTEGER);'],
  ['version 94 already', 'UPDATE schema_contract SET version=94 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['incomplete 0093', 'ALTER TABLE personal_diary_identity DROP COLUMN intent_tmdb;'],
]) { const file = copyOf(v93); exec(file, statement); refuse(file, label); }

const full = copyOf(v93);
const before = objects(full);
exec(full, M94);
assert.equal(version(full), 94);
assert.deepEqual(objects(full), before, 'no existing object changed');
assert.deepEqual(sql(full, 'SELECT id, imported_at, queue_sequence FROM monitor_control'), [{id: 1, imported_at: null, queue_sequence: 0}]);
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM monitor_incident')[0].n, 0);
refuse(copyOf(full), 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=93 WHERE id=1;').status, 0, 'no downgrade');
assert.equal(version(migrated(94)), 94);

console.log('migration 0094 monitor control state: carrier equality, refusals, populated v93 objects preserved, seed row, no downgrade');
