import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-913 / ADR 0246: numbered 0089, nullable personal_sync_run.working_json. Offline scratch sqlite only.
// Number 0089 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M89 = fs.readFileSync('migrations/0089_personal_sync_run_working.sql', 'utf8');
const STAGED = fs.readFileSync('migrations/staged/personal-sync-run-working.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const fails = (file, text, label, pattern) => { const r = run(file, text); assert.notEqual(r.status, 0, label); if (pattern) assert.match(String(r.stderr), pattern, label); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const hasWorking = file => sql(file, "SELECT name FROM pragma_table_info('personal_sync_run') WHERE name='working_json'").length === 1;

{
 const item = Op.V88_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0089_personal_sync_run_working.sql');
 assert.equal(Op.filePinned(item, bytes), true);
 assert.match(STAGED, /^-- STAGED CARRIER/);
 assert.doesNotMatch(STAGED, /UPDATE schema_contract/);
 assert.doesNotMatch(STAGED, /INSERT INTO schema_contract/);
 const staged = STAGED.split('\n').filter(line => !line.startsWith('--')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
 const first = M89.indexOf('ALTER TABLE personal_sync_run'), last = M89.indexOf('UPDATE schema_contract');
 assert.ok(first > 0 && last > first);
 assert.equal(M89.slice(first, last).trim(), staged);
 assert.match(M89.slice(0, first), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
 assert.match(M89.slice(last), /SET version = 89[\s\S]*WHERE id = 1 AND version = 88;\s*$/);
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 3, statements.map(text => text.slice(0, 40)).join(' | '));
 assert.match(statements[0], /^INSERT INTO schema_contract/);
 assert.match(statements[2], /^UPDATE schema_contract/);
}

const v88 = migrated(88);
assert.equal(version(v88), 88);
assert.equal(hasWorking(v88), false);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M89).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(87)), 'version 87');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing personal_sync_run', 'PRAGMA foreign_keys=OFF; DROP TABLE personal_sync_run;'],
  ['column already there', 'ALTER TABLE personal_sync_run ADD COLUMN working_json TEXT;'],
  ['version 89 already', 'UPDATE schema_contract SET version=89 WHERE id=1;'],
]) { const file = copyOf(v88); exec(file, statement); refuse(file, label); }

const full = copyOf(v88);
exec(full, `INSERT INTO personal_sync_run (run_id,state,phase,epoch,diary_pages_read,started_at,updated_at,rev) VALUES ('keep-run','error','done',0,0,'2026-12-21T00:00:00.000Z','2026-12-21T00:00:00.000Z',1);`);
const beforeNames = names(v88);
const beforeRow = sql(full, "SELECT run_id,state,rev FROM personal_sync_run WHERE run_id='keep-run'")[0];
exec(full, M89);
assert.equal(version(full), 89);
assert.equal(hasWorking(full), true);
assert.deepEqual(names(full).filter(n => !beforeNames.includes(n)), [], 'no new named object besides the altered table');
assert.deepEqual(sql(full, "SELECT run_id,state,rev,working_json FROM personal_sync_run WHERE run_id='keep-run'")[0], {...beforeRow, working_json: null});
fails(full, "UPDATE personal_sync_run SET working_json='' WHERE run_id='keep-run';", 'empty working_json refused');
fails(full, 'UPDATE schema_contract SET version=88 WHERE id=1;', 'no downgrade');
refuse(copyOf(full), 'second apply');
exec(full, `UPDATE personal_sync_run SET working_json='{"slotKey":"2026-12-21T0430"}' WHERE run_id='keep-run';`);
assert.equal(JSON.parse(sql(full, "SELECT working_json FROM personal_sync_run WHERE run_id='keep-run'")[0].working_json).slotKey, '2026-12-21T0430');

{
 const chain = migrated();
 assert.equal(version(chain), 91);
 assert.equal(hasWorking(chain), true);
}

console.log('migration 0089 personal_sync_run.working_json: refusals, inert apply, preserved row, CHECK, no downgrade');
