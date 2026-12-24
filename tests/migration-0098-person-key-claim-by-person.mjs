// AIR-946: numbered 0098, the person_id index of person_key_claim, and the plan of the runtime deletes that need it.
// Offline scratch sqlite only. Number 0098 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M98 = fs.readFileSync('migrations/0098_person_key_claim_by_person.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'person_key_claim_by_person' ORDER BY name");
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

assert.equal(Op.filePinned(Op.V97_MANIFEST[0], Buffer.from(M98)), true);
const statements = migrationStatements(M98);
assert.equal(statements.length, 3);
assert.match(statements[0], /^INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
assert.equal(statements[1], 'CREATE INDEX person_key_claim_by_person ON person_key_claim (person_id)');
assert.match(statements[2], /SET version = 98[\s\S]*WHERE id = 1 AND version = 97$/);

// The predecessor is populated through the fixture without the claim triggers, which are restored before the apply.
const populated = migrated(97);
const triggers = sql(populated, "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_key_claim'");
assert.ok(triggers.length);
exec(populated, triggers.map(t => 'DROP TRIGGER ' + t.name + ';').join('') + `PRAGMA foreign_keys=OFF;
INSERT INTO person_key_claim (scheme, value, person_id, revision) VALUES ('tmdb_person','1','person:a',1), ('imdb_nm','nm1','person:a',1), ('tmdb_person','2','person:b',1);
` + triggers.map(t => t.sql + ';').join(''));

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M98).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(96)), 'version 96');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 98 already', 'UPDATE schema_contract SET version=98 WHERE id=1;'],
  ['index already', 'CREATE INDEX person_key_claim_by_person ON person_key_claim (person_id);'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['incomplete 0097', 'ALTER TABLE discovery_authority DROP COLUMN archive_revision;'],
  ['0096 index missing', 'DROP INDEX film_personal_updated;'],
  ['claim table missing', 'DROP TABLE person_key_claim;'],
]) { const file = copyOf(populated); exec(file, statement); refuse(file, label); }

const full = copyOf(populated);
const before = {objects: objects(full), claims: sql(full, 'SELECT * FROM person_key_claim ORDER BY scheme, value')};
exec(full, M98);
assert.equal(version(full), 98);
assert.deepEqual(objects(full), before.objects, 'no other object changed');
assert.deepEqual(sql(full, 'SELECT * FROM person_key_claim ORDER BY scheme, value'), before.claims, 'every claim is preserved');
assert.equal(sql(full, 'PRAGMA integrity_check')[0].integrity_check, 'ok');
refuse(copyOf(full), 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=97 WHERE id=1;').status, 0, 'no downgrade');

// The plan of every claim delete of the membership writer, taken from its source text.
const source = fs.readFileSync('src/canonical-person-membership.js', 'utf8');
const merge = /statements\.push\(\['(DELETE FROM person_key_claim WHERE person_id IN \(.*?)', \[\.\.\.ids, \.\.\.ids\]\]\);/.exec(source);
assert.ok(merge, 'the merge delete is present');
const mergeSql = merge[1].replaceAll("' + marks(ids) + '", '?,?');
const single = 'DELETE FROM person_key_claim WHERE person_id=?';
assert.equal(source.split("['" + single + "', [person]]").length - 1, 2, 'the two single-Person deletes are present');
const planOf = (file, text) => { const r = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const chain = migrated(98);
for (const text of [mergeSql, single]) {
  const plan = planOf(chain, text);
  assert.match(plan, /person_key_claim_by_person/, plan);
  assert.doesNotMatch(plan, /SCAN person_key_claim\b/, plan);
}
assert.match(planOf(chain, mergeSql), /MULTI-INDEX OR/);
assert.match(planOf(migrated(97), mergeSql), /SCAN person_key_claim\b/, 'without the index the table is scanned');

console.log('migration 0098 person key claim index: refusals, claims preserved, no downgrade, the claim deletes use the index');
