import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-913 / ADR 0246: numbered 0090, empty personal_import_chunk_candidates. Offline scratch sqlite only.
// Number 0090 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied. Predecessor is 0089.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M90 = fs.readFileSync('migrations/0090_personal_import_chunk_candidates.sql', 'utf8');
const STAGED = fs.readFileSync('migrations/staged/personal-import-chunk-candidates.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const fails = (file, text, label, pattern) => { const r = run(file, text); assert.notEqual(r.status, 0, label); if (pattern) assert.match(String(r.stderr), pattern, label); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const SHA = 'a'.repeat(64);
const HASH = 'b'.repeat(64);

{
 const item = Op.V89_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0090_personal_import_chunk_candidates.sql');
 assert.equal(Op.filePinned(item, bytes), true);
 assert.match(STAGED, /^-- STAGED CARRIER/);
 assert.doesNotMatch(STAGED, /UPDATE schema_contract/);
 assert.doesNotMatch(STAGED, /INSERT INTO schema_contract/);
 const staged = STAGED.split('\n').filter(line => !line.startsWith('--')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
 const first = M90.indexOf('CREATE TABLE personal_import_chunk_candidates'), last = M90.indexOf('UPDATE schema_contract');
 assert.ok(first > 0 && last > first);
 assert.equal(M90.slice(first, last).trim(), staged);
 assert.match(M90.slice(0, first), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
 assert.match(M90.slice(last), /SET version = 90[\s\S]*WHERE id = 1 AND version = 89;\s*$/);
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 3, statements.map(text => text.slice(0, 40)).join(' | '));
 assert.match(statements[0], /^INSERT INTO schema_contract/);
 assert.match(statements[2], /^UPDATE schema_contract/);
}

const v89 = migrated(89);
assert.equal(version(v89), 89);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M90).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(88)), 'version 88');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['working_json absent', null],
  ['table already there', 'CREATE TABLE personal_import_chunk_candidates (archive_sha256 TEXT);'],
  ['version 90 already', 'UPDATE schema_contract SET version=90 WHERE id=1;'],
]) {
  const file = copyOf(label === 'working_json absent' ? migrated(88) : v89);
  if (label === 'working_json absent') exec(file, 'UPDATE schema_contract SET version=89 WHERE id=1;');
  else if (statement) exec(file, statement);
  refuse(file, label);
}

const full = copyOf(v89);
const before = names(v89);
exec(full, M90);
assert.equal(version(full), 90);
assert.deepEqual(names(full).filter(n => !before.includes(n)), ['personal_import_chunk_candidates']);
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM personal_import_chunk_candidates')[0].n, 0, 'the table is empty');
fails(full, `INSERT INTO personal_import_chunk_candidates (archive_sha256,chunk_no,items_hash,body_json,committed_at) VALUES ('zz',0,'${HASH}','{}','2026-12-21T00:00:00.000Z');`, 'sha must be 64 hex');
exec(full, `INSERT INTO personal_import_chunk_candidates (archive_sha256,chunk_no,items_hash,body_json,committed_at) VALUES ('${SHA}',0,'${HASH}','{"itemsHash":"${HASH}"}','2026-12-21T00:00:00.000Z');`);
fails(full, `INSERT INTO personal_import_chunk_candidates (archive_sha256,chunk_no,items_hash,body_json,committed_at) VALUES ('${SHA}',0,'${HASH}','{}','2026-12-21T00:00:01.000Z');`, 'primary key is write-once identity');
fails(full, 'UPDATE schema_contract SET version=89 WHERE id=1;', 'no downgrade');
refuse(copyOf(full), 'second apply');

{
 const chain = migrated();
 assert.equal(version(chain), 91);
 assert.equal(sql(chain, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='personal_import_chunk_candidates'")[0].n, 1);
}

console.log('migration 0090 personal_import_chunk_candidates: refusals, inert empty apply, CHECK, write-once key, no downgrade');
