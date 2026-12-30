// AIR-1258: 0119, the Collections domain schema (ADR 0321). Offline: scratch sqlite over the real chain and the local D1 engine of workerd; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M119 = fs.readFileSync('migrations/0119_collections.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, text, label) => { const before = dump(file); assert.notEqual(run(file, text).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

const TABLES = ['collection', 'collection_baseline', 'collection_baseline_member', 'collection_evaluation_cursor', 'collection_exclusion', 'collection_global_exclusion',
  'collection_import', 'collection_import_item', 'collection_manual_addition', 'collection_recommendation', 'collection_source'];

// Predecessor, partial and repeated applies refuse and change nothing.
refuse(migrated(117), M119, 'version 117');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 119 already', 'UPDATE schema_contract SET version=119 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0118 index missing', 'DROP INDEX person_record_alias_original;'],
  ['partial apply', 'CREATE TABLE collection_source (x);'],
  ['name taken by an index', 'CREATE INDEX collection_import_by_collection ON film (updated_at);'],
]) { const file = migrated(118); exec(file, statement); refuse(file, M119, label); }

// The whole file is one batch: a failure in the last statement leaves nothing behind.
{ const file = migrated(118); refuse(file, M119 + "\nINSERT INTO schema_contract (id,version,note) VALUES (0,0,'fail');", 'a late failure'); }

const full = migrated(118);
const before = objects(full);
exec(full, M119);
assert.equal(version(full), 119);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
const added = after.filter(o => !before.some(b => b.name === o.name));
assert.ok(added.every(o => o.name.startsWith('collection')), 'only collection names');
assert.deepEqual(added.filter(o => o.type === 'table').map(o => o.name), TABLES);
assert.deepEqual(added.filter(o => o.type === 'index').map(o => o.name), ['collection_baseline_member_by_film', 'collection_exclusion_by_film',
  'collection_import_by_collection', 'collection_import_item_by_film', 'collection_import_item_by_outcome', 'collection_manual_addition_by_film', 'collection_recommendation_by_film']);
assert.deepEqual(added.filter(o => o.type === 'trigger').map(o => o.name), ['collection_import_final', 'collection_import_fixed', 'collection_import_item_fixed', 'collection_recommendation_fixed']);
for (const table of TABLES) assert.equal(Number(sql(full, `SELECT COUNT(*) AS n FROM ${table}`)[0].n), 0, table + ' starts empty');
refuse(full, M119, 'second apply');
refuse(full, 'UPDATE schema_contract SET version=118 WHERE id=1;', 'downgrade');
assert.equal(version(migrated(119)), 119);

// Every film reference has no cascade; every collection-owned row cascades from its collection.
for (const table of TABLES) for (const fk of sql(full, `SELECT "table" AS t, on_delete AS d FROM pragma_foreign_key_list('${table}')`)) {
  if (fk.t === 'film' || fk.t === 'collection_source') assert.equal(fk.d, 'NO ACTION', table + ' -> ' + fk.t);
  else assert.equal(fk.d, 'CASCADE', table + ' -> ' + fk.t);
}
assert.deepEqual(TABLES.filter(table => sql(full, `SELECT "table" AS t FROM pragma_foreign_key_list('${table}')`).some(fk => fk.t === 'film')),
  ['collection_baseline_member', 'collection_exclusion', 'collection_global_exclusion', 'collection_import_item', 'collection_manual_addition', 'collection_recommendation']);

const AT = '2026-12-30T00:00:00.000Z', DIGEST = 'a'.repeat(64);
const item = (key, outcome, extra = {}) => {
  const row = {import_key: 'i1', item_key: key, outcome, ...extra};
  return `INSERT INTO collection_import_item (${Object.keys(row)}) VALUES (${Object.values(row).map(v => v === null ? 'NULL' : `'${v}'`)});`;
};
exec(full, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:a',1,'A','${AT}'),('film:b',1,'B','${AT}');
INSERT INTO collection VALUES ('collection:1','One','${AT}','${AT}'),('collection:2','Two','${AT}','${AT}');
INSERT INTO collection_source VALUES ('s1','Source 1','https://example.org/1','${AT}'),('s2','Source 2','https://example.org/2','${AT}');
INSERT INTO collection_recommendation VALUES ('collection:1','film:a','s1','${AT}'),('collection:1','film:a','s2','${AT}'),('collection:2','film:a','s1','${AT}');
INSERT INTO collection_manual_addition VALUES ('collection:1','film:b','site','${AT}');
INSERT INTO collection_exclusion VALUES ('collection:1','film:a','mcp','${AT}');
INSERT INTO collection_global_exclusion VALUES ('film:b','site','${AT}');
INSERT INTO collection_import (import_key,collection_id,source_key,content_digest,started_at,updated_at) VALUES ('i1','collection:1','s1','${DIGEST}','${AT}','${AT}');
INSERT INTO collection_baseline (collection_id,revision,evaluated_at) VALUES ('collection:1',1,'${AT}');
INSERT INTO collection_baseline_member VALUES ('collection:1','film:a',1);
INSERT INTO collection_evaluation_cursor VALUES (1,'');
${item('k0', 'pending', {tmdb_id: '550', title: 'T', year: '1999'})}
${item('k1', 'added', {film_id: 'film:a'})}
${item('k2', 'already_member', {film_id: 'film:a', source_is_new: '1'})}
${item('k3', 'excluded_local', {film_id: 'film:a'})}
${item('k4', 'excluded_global', {film_id: 'film:b'})}
${item('k5', 'hidden_removed', {film_id: 'film:b'})}
${item('k6', 'unresolved', {reason: 'year_mismatch', supplied_film_id: 'film:unknown'})}
${item('k7', 'refused', {reason: 'not_a_movie', external_scheme: 'letterboxd', external_value: 'abc'})}`);

for (const [label, statement] of [
  ['the same recommendation twice', `INSERT INTO collection_recommendation VALUES ('collection:1','film:a','s1','${AT}');`],
  ['the same manual addition twice', `INSERT INTO collection_manual_addition VALUES ('collection:1','film:b','site','${AT}');`],
  ['the same local exclusion twice', `INSERT INTO collection_exclusion VALUES ('collection:1','film:a','site','${AT}');`],
  ['the same global exclusion twice', `INSERT INTO collection_global_exclusion VALUES ('film:b','mcp','${AT}');`],
  ['a reused import key', `INSERT INTO collection_import (import_key,collection_id,source_key,content_digest,started_at,updated_at) VALUES ('i1','collection:2','s2','${DIGEST}','${AT}','${AT}');`],
  ['the same item key', item('k0', 'pending')],
  ['a second cursor', "INSERT INTO collection_evaluation_cursor VALUES (2,'');"],
  ['an unknown Film', `INSERT INTO collection_recommendation VALUES ('collection:1','film:none','s1','${AT}');`],
  ['an unknown source', `INSERT INTO collection_recommendation VALUES ('collection:1','film:b','s9','${AT}');`],
  ['an unknown collection', `INSERT INTO collection_manual_addition VALUES ('collection:9','film:b','site','${AT}');`],
  ['a baseline member without a baseline', `INSERT INTO collection_baseline_member VALUES ('collection:2','film:a',0);`],
  ['a collection id shape', `INSERT INTO collection VALUES ('x','n','${AT}','${AT}');`],
  ['an empty name', `INSERT INTO collection VALUES ('collection:3','','${AT}','${AT}');`],
  ['an unknown origin', `INSERT INTO collection_manual_addition VALUES ('collection:2','film:b','import','${AT}');`],
  ['a digest shape', `INSERT INTO collection_import (import_key,collection_id,source_key,content_digest,started_at,updated_at) VALUES ('i2','collection:2','s2','xyz','${AT}','${AT}');`],
  ['an unknown outcome', item('x', 'done')],
  ['a tmdb id shape', item('x', 'pending', {tmdb_id: '0x1'})],
  ['half an external identity', item('x', 'pending', {external_scheme: 'letterboxd'})],
  ['added without a Film', item('x', 'added')],
  ['pending with a Film', item('x', 'pending', {film_id: 'film:a'})],
  ['already a member without the source flag', item('x', 'already_member', {film_id: 'film:a'})],
  ['a source flag elsewhere', item('x', 'added', {film_id: 'film:a', source_is_new: '0'})],
  ['unresolved without a reason', item('x', 'unresolved')],
  ['a reason elsewhere', item('x', 'added', {film_id: 'film:a', reason: 'r'})],
  ['a recommendation moved to another collection', "UPDATE collection_recommendation SET collection_id='collection:2' WHERE source_key='s2';"],
  ['a recommendation moved to another source', "UPDATE collection_recommendation SET source_key='s2' WHERE collection_id='collection:2';"],
  ['a changed import digest', `UPDATE collection_import SET content_digest='${'b'.repeat(64)}';`],
  ['a changed supplied TMDB id', "UPDATE collection_import_item SET tmdb_id='551' WHERE item_key='k0';"],
  ['a deleted Film that a collection still names', "DELETE FROM film WHERE id='film:a';"],
  ['a deleted source in use', "DELETE FROM collection_source WHERE source_key='s1';"],
]) refuse(full, statement, label);

// An item is processed by changing its outcome; an import is closed or processed once.
exec(full, "UPDATE collection_import_item SET outcome='added', film_id='film:a' WHERE item_key='k0';");
exec(full, "UPDATE collection_import SET state='closed';");
refuse(full, "UPDATE collection_import SET state='open';", 'a reopened import');
refuse(full, "UPDATE collection_import SET state='processed';", 'a closed import processed');

// A Film merge can move every reference, after which the retired Film can be deleted.
{
  const file = migrated(119);
  exec(file, dump(full).split('\n').filter(line => /^INSERT INTO "?(film|collection\w*)"? /.test(line)).join('\n'));
  refuse(file, "DELETE FROM film WHERE id='film:a';", 'a merge that forgets Collections');
  exec(file, `INSERT OR IGNORE INTO collection_recommendation SELECT collection_id,'film:b',source_key,added_at FROM collection_recommendation WHERE film_id='film:a';
DELETE FROM collection_recommendation WHERE film_id='film:a';
UPDATE OR REPLACE collection_exclusion SET film_id='film:b' WHERE film_id='film:a';
UPDATE OR REPLACE collection_baseline_member SET film_id='film:b' WHERE film_id='film:a';
UPDATE collection_import_item SET film_id='film:b' WHERE film_id='film:a';
DELETE FROM film WHERE id='film:a';`);
}

// Deleting a collection removes its own rows only.
exec(full, "DELETE FROM collection WHERE id='collection:1';");
const count = table => Number(sql(full, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
for (const table of ['collection_manual_addition', 'collection_exclusion', 'collection_import', 'collection_import_item', 'collection_baseline', 'collection_baseline_member']) assert.equal(count(table), 0, table);
assert.deepEqual([count('collection'), count('collection_recommendation'), count('collection_source'), count('collection_global_exclusion'), count('film')], [1, 1, 2, 1, 2]);

// The bounded reads of ADR 0321 decision 4 search an index on D1's own engine; no full scan of a Collections table.
const d1 = await workerdD1(migrated(119));
try {
  const plan = async statement => (await d1.DB.prepare('EXPLAIN QUERY PLAN ' + statement).all()).results.map(row => row.detail);
  const members = `SELECT m.film_id FROM (SELECT film_id FROM collection_recommendation WHERE collection_id='collection:1' UNION SELECT film_id FROM collection_manual_addition WHERE collection_id='collection:1') m
    WHERE NOT EXISTS (SELECT 1 FROM collection_exclusion e WHERE e.collection_id='collection:1' AND e.film_id=m.film_id) AND NOT EXISTS (SELECT 1 FROM collection_global_exclusion g WHERE g.film_id=m.film_id)`;
  const ofFilm = `SELECT collection_id FROM collection_recommendation WHERE film_id='film:a' UNION SELECT collection_id FROM collection_manual_addition WHERE film_id='film:a'`;
  for (const [label, statement, expected] of [
    ['members of a collection', members, [/SEARCH collection_recommendation USING PRIMARY KEY \(collection_id=\?\)/, /SEARCH collection_manual_addition USING PRIMARY KEY \(collection_id=\?\)/, /SEARCH e USING PRIMARY KEY/, /SEARCH g USING PRIMARY KEY/]],
    ['collections of a Film', ofFilm, [/collection_recommendation USING (COVERING )?INDEX collection_recommendation_by_film \(film_id=\?\)/, /collection_manual_addition USING (COVERING )?INDEX collection_manual_addition_by_film \(film_id=\?\)/]],
    ['a global exclusion', "SELECT 1 FROM collection_global_exclusion WHERE film_id='film:a'", [/SEARCH collection_global_exclusion USING PRIMARY KEY/]],
    ['open imports of a collection', "SELECT import_key FROM collection_import WHERE collection_id='collection:1' AND state='open'", [/collection_import_by_collection \(collection_id=\? AND state=\?\)/]],
    ['pending items of an import', "SELECT item_key FROM collection_import_item WHERE import_key='i1' AND outcome='pending' AND item_key>'' ORDER BY item_key LIMIT 20", [/collection_import_item_by_outcome \(import_key=\? AND outcome=\? AND item_key>\?\)/]],
    ['import items of a Film', "SELECT item_key FROM collection_import_item WHERE film_id='film:a'", [/collection_import_item_by_film \(film_id=\?\)/]],
    ['baseline members of a Film', "SELECT collection_id FROM collection_baseline_member WHERE film_id='film:a'", [/collection_baseline_member_by_film \(film_id=\?\)/]],
    ['the evaluation page', "SELECT id FROM collection WHERE id>'' ORDER BY id LIMIT 20", [/SEARCH collection USING PRIMARY KEY \(id>\?\)/]],
  ]) {
    const lines = await plan(statement);
    for (const pattern of expected) assert.ok(lines.some(line => pattern.test(line)), label + ': ' + lines.join(' | '));
    assert.ok(!lines.some(line => /^SCAN collection/.test(line)), label + ' scans: ' + lines.join(' | '));
  }
} finally { await d1.close(); }

assert.equal(migrationStatements(M119).length, 24, 'guard, 11 tables, 7 indexes, 4 triggers, version step');
console.log('migration 0119 collections: refusals, keys, foreign keys, merge and delete paths, indexed reads');
