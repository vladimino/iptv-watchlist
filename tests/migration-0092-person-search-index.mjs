// AIR-982 / ADR 0270: numbered 0092, the derived Person search index. Offline scratch sqlite only.
// Number 0092 assigned by the Product Owner on 22 Dec 2026. Assignment is not an apply GO. Not applied.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M92 = fs.readFileSync('migrations/0092_person_search_index.sql', 'utf8');
const STAGED = fs.readFileSync('migrations/staged/person-search-index.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const strip = text => text.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
const first = M92.indexOf('CREATE TABLE person_search_term'), last = M92.indexOf('UPDATE schema_contract');
assert.ok(first > 0 && last > first);
assert.equal(M92.slice(first, last).trim(), strip(STAGED), 'the numbered statements are the staged carrier, byte for byte');
assert.match(M92.slice(0, first), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
assert.match(M92.slice(last), /SET version = 92[\s\S]*WHERE id = 1 AND version = 91;\s*$/);
assert.equal(Op.filePinned(Op.V91_MANIFEST[0], Buffer.from(M92)), true);

const v91 = migrated(91);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M92).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(90)), 'version 90');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['partial schema', 'CREATE TABLE person_search_sort (person_id TEXT);'],
  ['version 92 already', 'UPDATE schema_contract SET version=92 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
]) { const file = copyOf(v91); exec(file, statement); refuse(file, label); }

const full = copyOf(v91);
exec(full, "INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:p1','role:p1',1,'2026-12-21T00:00:00.000Z');");
const before = objects(full), persons = sql(full, 'SELECT * FROM person');
exec(full, M92);
assert.equal(version(full), 92);
const names = before.map(row => row.name);
assert.deepEqual(objects(full).filter(row => !names.includes(row.name)).map(row => row.name), ['person_search_sort', 'person_search_sort_order', 'person_search_state', 'person_search_term', 'person_search_term_by_person']);
assert.deepEqual(objects(full).filter(row => names.includes(row.name)), before, 'no existing object changed');
assert.deepEqual(sql(full, 'SELECT * FROM person'), persons);
assert.deepEqual(sql(full, 'SELECT * FROM person_search_state'), [{id: 1, state: 'closed'}]);
refuse(copyOf(full), 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=91 WHERE id=1;').status, 0, 'no downgrade');
// The recovery of the runbook: the derived objects drop without touching anything else (the version stays 92).
exec(full, 'DROP TABLE person_search_term; DROP TABLE person_search_sort; DROP TABLE person_search_state;');
assert.deepEqual(objects(full), before);
assert.equal(version(migrated(92)), 92);

console.log('migration 0092 person search index: carrier equality, refusals, populated v91, preserved objects, closed marker, no downgrade');
