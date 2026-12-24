// AIR-1007 / ADR 0246: numbered 0093, the nullable Stage C row fields. Offline scratch sqlite only.
// Number 0093 assigned by the Product Owner on 22 Dec 2026. Assignment is not an apply GO. Not applied.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M93 = fs.readFileSync('migrations/0093_personal_stage_c_fields.sql', 'utf8');
const STAGED = fs.readFileSync('migrations/staged/personal-stage-c-fields.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const columns = (file, table) => sql(file, "SELECT name FROM pragma_table_info('" + table + "') ORDER BY cid").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const strip = text => text.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
const first = M93.indexOf('ALTER TABLE'), last = M93.indexOf('UPDATE schema_contract');
assert.ok(first > 0 && last > first);
assert.equal(M93.slice(first, last).trim(), strip(STAGED), 'the numbered statements are the staged carrier, byte for byte');
assert.match(M93.slice(0, first), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
assert.match(M93.slice(last), /SET version = 93[\s\S]*WHERE id = 1 AND version = 92;\s*$/);
assert.equal(Op.filePinned(Op.V92_MANIFEST[0], Buffer.from(M93)), true);

const v92 = migrated(92);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M93).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(91)), 'version 91');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['one candidate column already', 'ALTER TABLE personal_rated_candidate ADD COLUMN reasons_json TEXT;'],
  ['one Diary column already', 'ALTER TABLE personal_diary_identity ADD COLUMN lid_proof_digest TEXT;'],
  ['version 93 already', 'UPDATE schema_contract SET version=93 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['candidate table missing', 'PRAGMA foreign_keys=OFF; DROP TABLE personal_rated_candidate;'],
]) { const file = copyOf(v92); exec(file, statement); refuse(file, label); }

const full = copyOf(v92);
exec(full, "INSERT INTO personal_diary_identity (lid,reason,class,attempts,streak,queued_at,rev,updated_at) VALUES ('Aa1','linking','intent',0,0,'2026-12-08T10:00:00.000Z',1,'2026-12-08T10:00:00.000Z');");
const before = objects(full), rowsBefore = sql(full, 'SELECT * FROM personal_diary_identity');
const widthBefore = ['personal_rated_candidate', 'personal_diary_identity'].map(t => columns(full, t).length);
exec(full, M93);
assert.equal(version(full), 93);
assert.deepEqual(['personal_rated_candidate', 'personal_diary_identity'].map((t, i) => columns(full, t).length - widthBefore[i]), [8, 5]);
assert.deepEqual(objects(full).map(row => row.name), before.map(row => row.name), 'no object added or removed');
assert.deepEqual(objects(full).filter(row => !['personal_rated_candidate', 'personal_diary_identity'].includes(row.name)), before.filter(row => !['personal_rated_candidate', 'personal_diary_identity'].includes(row.name)), 'no other object changed');
const rowsAfter = sql(full, 'SELECT * FROM personal_diary_identity');
assert.deepEqual(rowsAfter.map(row => Object.fromEntries(Object.keys(rowsBefore[0]).map(key => [key, row[key]]))), rowsBefore, 'rows preserved');
assert.deepEqual([rowsAfter[0].intent_tmdb, rowsAfter[0].evidence_due, rowsAfter[0].lid_proof_digest], [null, null, null], 'no backfill');
assert.notEqual(run(full, "UPDATE personal_diary_identity SET intent_tmdb='0900' WHERE lid='Aa1';").status, 0, 'the CHECK holds');
refuse(copyOf(full), 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=92 WHERE id=1;').status, 0, 'no downgrade');
assert.equal(version(migrated(93)), 93);

console.log('migration 0093 personal stage C fields: carrier equality, refusals, populated v92, preserved rows and objects, no backfill, no downgrade');
