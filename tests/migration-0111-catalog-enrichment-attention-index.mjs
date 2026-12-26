// AIR-1181: 0111, the partial index of the Catalog Enrichment attention rows. Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M111 = fs.readFileSync('migrations/0111_catalog_enrichment_attention_index.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M111).length, 3, 'guard, one index, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M111).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(109), 'version 109');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 111 already', 'UPDATE schema_contract SET version=111 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0110 table missing', 'DROP TABLE background_pause;'],
  ['runnable index missing', 'DROP INDEX catalog_enrichment_state_runnable;'],
  ['name taken', 'CREATE TABLE catalog_enrichment_state_attention (x);'],
]) { const file = migrated(110); exec(file, statement); refuse(file, label); }

const full = migrated(110);
const before = objects(full);
exec(full, M111);
assert.equal(version(full), 111);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
assert.deepEqual(after.filter(o => !before.some(b => b.name === o.name)).map(o => [o.type, o.name, o.tbl_name]), [['index', 'catalog_enrichment_state_attention', 'catalog_enrichment_state']]);

refuse(full, 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=110 WHERE id=1;').status, 0);
assert.equal(version(migrated(111)), 111);

console.log('migration 0111 attention index: refusals, one partial index, no downgrade');
