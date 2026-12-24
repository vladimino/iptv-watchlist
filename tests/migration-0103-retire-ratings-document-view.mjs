// AIR-1040: 0103, the retirement of the empty ratings_view and ratings_document tables of 0010. Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M103 = fs.readFileSync('migrations/0103_retire_ratings_document_view.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, 'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name');
const at102 = () => migrated(102);
const T = '2026-12-24T10:00:00.000Z';

assert.equal(migrationStatements(M103).length, 4, 'guard, two drops, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M103).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(101), 'version 101');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 103 already', 'UPDATE schema_contract SET version=103 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0102 table missing', 'DROP TABLE channel_favourite;'],
  ['view table missing', 'DROP TABLE ratings_view;'],
  ['document table missing', 'DROP TABLE ratings_document;'],
  ['0055 index missing', 'DROP INDEX ratings_view_fact_key;'],
  ['a row in ratings_view', `INSERT INTO ratings_view (alias_id,fact_key,rating_known,updated_at) VALUES ('a','tmdb-1',0,'${T}');`],
  ['a row in ratings_document', `INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('k',0,'{}','e','${T}');`],
  ['an unexpected index', 'CREATE INDEX zz_index ON ratings_view (updated_at);'],
  ['an unexpected trigger on a dropped table', 'CREATE TRIGGER zz_trigger AFTER INSERT ON ratings_document BEGIN SELECT 1; END;'],
  ['a view', 'CREATE VIEW zz_view AS SELECT alias_id FROM ratings_view;'],
  ['a mixed-case view', 'CREATE VIEW zz_view AS SELECT * FROM RATINGS_DOCUMENT;'],
  ['a trigger on another table', 'CREATE TRIGGER zz_trigger AFTER INSERT ON film BEGIN SELECT 1 FROM Ratings_View; END;'],
  ['a foreign key of another table', 'CREATE TABLE zz_ref (a TEXT REFERENCES ratings_view(alias_id));'],
]) { const file = at102(); exec(file, statement); refuse(file, label); }

const full = at102();
exec(full, "UPDATE ratings_domain_authority SET mode='d1', generation=1 WHERE id=1;");
const before = objects(full);
const rows = () => sql(full, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('schema_contract','ratings_view','ratings_document') AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .map(t => [t.name, sql(full, 'SELECT * FROM "' + t.name + '"')]);
const kept = rows();
exec(full, M103);
assert.equal(version(full), 103);
const GONE = ['ratings_view', 'ratings_document'];
assert.deepEqual(objects(full), before.filter(o => !GONE.includes(o.tbl_name)), 'only the two tables and their indexes are gone');
assert.deepEqual(before.filter(o => GONE.includes(o.tbl_name)).map(o => o.name).sort(),
  ['ratings_document', 'ratings_view', 'ratings_view_fact_key', 'sqlite_autoindex_ratings_document_1', 'sqlite_autoindex_ratings_view_1']);
assert.deepEqual(rows(), kept, 'no row of any other table changed');
assert.deepEqual(sql(full, 'PRAGMA foreign_key_check'), []);

refuse(full, 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=102 WHERE id=1;').status, 0, 'no downgrade');
assert.equal(version(migrated(103)), 103);

console.log('migration 0103 retire ratings_document and ratings_view: refusals, only the two empty tables dropped, no downgrade');
