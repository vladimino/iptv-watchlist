// AIR-822 part 3: 0127, the retirement of the Catalog Enrichment Film membership and Film emitters. Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {mutateFilm, mergeFilms} from '../src/canonical-mutations.js';

const M127 = fs.readFileSync('migrations/0127_retire_catalog_enrichment_film_scopes.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, 'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name');
const at126 = () => migrated(126);
const T = '2026-12-31T00:00:00.000Z';
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M127).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

// The realistic state: a universal active control, Film and person scope rows, a membership, a state row, staged and pending admitted signals.
const seed = "INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:1',1,'"+T+"');" +
  "INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by,universal_enabled) VALUES (1,'active',1,1,'" + T + "','t',1);" +
  "INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('c3a',1,1,1,'" + T + "'),('discovery',1,0,1,'" + T + "'),('person',1,1,1,'" + T + "');" +
  "INSERT INTO catalog_enrichment_member VALUES ('film:tmdb:1','c3a','" + T + "','k');" +
  "INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at,plan_epoch) VALUES ('film:tmdb:1','film','*',0,'active','check_anchors','"+T+"','"+T+"',0);" +
  "INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,armed_at,attempts) VALUES ('admitted','tmdb:2','discovery','',1,0,'staged','" + T + "',0),('admitted','tmdb:3','rated','',1,0,'pending','" + T + "',0);";

refuse(migrated(125), 'version 125');
for (const [label, statement] of [
  ['version 127 already', 'UPDATE schema_contract SET version=127 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['an emitter missing', 'DROP TRIGGER discovery_enrichment_settle;'],
  ['an active control with the flag off', 'UPDATE catalog_enrichment_control SET universal_enabled=0,generation=generation+1,revision=revision+1;'],
  ['a held Film row', 'UPDATE catalog_enrichment_state SET held=1;'],
  ['a view of the member table', 'CREATE VIEW zz_view AS SELECT film_id FROM Catalog_Enrichment_Member;'],
  ['a trigger on another table that reads it', 'CREATE TRIGGER zz AFTER INSERT ON film BEGIN SELECT 1 FROM catalog_enrichment_member; END;'],
]) { const file = at126(); exec(file, seed); exec(file, statement); refuse(file, label); }

// An empty database (the whole chain) applies.
assert.equal(version(migrated(127)), 127);

const file = at126();
exec(file, seed);
const before = objects(file);
const tables = () => sql(file, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('schema_contract','catalog_enrichment_member','enrichment_signal') AND substr(name,1,7)<>'sqlite_' ORDER BY name")
  .map(t => [t.name, sql(file, 'SELECT * FROM "' + t.name + '"')]);
const kept = tables();
exec(file, M127);
assert.equal(version(file), 127);
const GONE = ['catalog_enrichment_member', 'catalog_enrichment_member_by_scope', 'catalog_enrichment_member_released', 'catalog_enrichment_rated_admitted',
  'catalog_enrichment_scope_disabled', 'catalog_enrichment_scope_enabled', 'catalog_enrichment_scope_inserted_enabled',
  'discovery_enrichment_admitted', 'discovery_enrichment_loading', 'discovery_enrichment_settle', 'discovery_enrichment_staged', 'sqlite_autoindex_catalog_enrichment_member_1'];
assert.deepEqual(before.map(o => o.name).filter(name => !objects(file).some(o => o.name === name)).sort(), [...GONE].sort(), 'exactly the retired objects are gone');
assert.deepEqual(objects(file), before.filter(o => !GONE.includes(o.name)), 'nothing else is changed');
assert.deepEqual(tables(), kept, 'no kept row changed');
assert.deepEqual(sql(file, 'SELECT subject, state FROM enrichment_signal WHERE kind=\'admitted\''), [{subject: 'tmdb:3', state: 'pending'}], 'only the unreachable staged row is deleted');
assert.deepEqual(sql(file, 'PRAGMA foreign_key_check'), []);

// The kept triggers still work after the drop: the Film insert emits `present`, the person scope toggles fence the control.
exec(file, "INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:4',1,'"+T+"');");
assert.equal(sql(file, "SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='present' AND subject='film:tmdb:4'")[0].n, 1);
const generation = () => sql(file, 'SELECT generation FROM catalog_enrichment_control')[0].generation;
const start = generation();
exec(file, "UPDATE catalog_enrichment_scope SET enabled=0,revision=revision+1 WHERE scope='person';UPDATE catalog_enrichment_scope SET enabled=1,revision=revision+1 WHERE scope='person';" +
  "UPDATE catalog_enrichment_scope SET enabled=0,revision=revision+1 WHERE scope='c3a';");
assert.equal(generation(), start + 3);

refuse(file, 'second apply');
assert.notEqual(run(file, 'UPDATE schema_contract SET version=126 WHERE id=1;').status, 0, 'no downgrade');

// The merge writer works before the apply (the member rows go with the retired Film) and after it (no member table).
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
for (const schema of [126, 127]) {
  const db = migrated(schema), env = {DB: d1Standin(db)};
  exec(db, "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;" +
    "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;" +
    "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;" +
    "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'" + T + "');" +
    "INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','" + T + "');");
  for (const id of ['701', '702']) await mutateFilm(env, {id: 'film:tmdb:' + id, expectedRevision: 0, at: T, film: {contractVersion: 1, externalIds: [{scheme: 'tmdb', value: id, trusted: true}], aliases: []}});
  if (schema === 126) exec(db, "INSERT INTO catalog_enrichment_member VALUES ('film:tmdb:701','rated','" + T + "','k');");
  exec(db, 'DELETE FROM film_search_term;DELETE FROM film_search_sort;');
  await mergeFilms(env, {from: 'film:tmdb:701', to: 'film:tmdb:702', expected: {from: 1, to: 1}, at: T, evidence: {verified: true}});
  assert.equal(sql(db, "SELECT COUNT(*) AS n FROM film WHERE id='film:tmdb:701'")[0].n, 0, 'merged at ' + schema);
  assert.deepEqual(sql(db, 'SELECT film_id, part FROM catalog_enrichment_state'), [{film_id: 'film:tmdb:702', part: 'film'}]);
  if (schema === 126) assert.equal(sql(db, 'SELECT COUNT(*) AS n FROM catalog_enrichment_member')[0].n, 0);
}

// The runbook names this file, its pins and the apply command, and its read-only SQL runs on both sides with the stated answers.
const runbook = fs.readFileSync('docs/runbooks/catalog-enrichment-film-scope-retirement-0127-apply.md', 'utf8');
const NAME = 'migrations/0127_retire_catalog_enrichment_film_scopes.sql';
assert.ok(runbook.includes('npx wrangler d1 execute iptv --remote --file=' + NAME));
assert.ok(runbook.includes(createHash('sha256').update(M127).digest('hex')), 'SHA-256 pin');
assert.ok(runbook.includes(createHash('sha1').update('blob ' + Buffer.byteLength(M127) + '\0' + M127).digest('hex')), 'git blob pin');
const block = heading => runbook.split('\n## ' + heading + '\n')[1].split('\n## ')[0].split('```sql\n')[1].split('```')[0];
const statements = heading => block(heading).split('\n').filter(Boolean).map(line => line.slice(0, line.indexOf(';') + 1));
const answers = (db, heading) => statements(heading).map(text => sql(db, text.slice(0, -1)));
const live = at126();
exec(live, seed);
const pre = answers(live, 'Preflight (read-only)');
assert.equal(pre[0][0].version, 126);
assert.deepEqual(pre[1], [{state: 'active', universal_enabled: 1}]);
assert.deepEqual([Object.values(pre[2][0])[0], Object.values(pre[3][0])[0]], [0, 9]);
assert.ok(pre[4].every(row => GONE.includes(row.name)));
assert.equal(Object.values(pre[6][0])[0], 10, 'the kept triggers before');
assert.equal(answers(live, 'Before-image')[0].length, 1, 'the membership is in the before-image');
exec(live, M127);
const post = answers(live, 'Readback');
assert.equal(post[0][0].version, 127);
assert.deepEqual([Object.values(post[1][0])[0], Object.values(post[2][0])[0], Object.values(post[4][0])[0]], [0, 0, 0]);
assert.equal(post[3].length, 3);
assert.deepEqual(post[5], []);
assert.equal(Object.values(post[6][0])[0], 10, 'the kept triggers after');

console.log('migration 0127 retire catalog enrichment Film scopes: refusals, the retired objects only, no downgrade, merge before and after, runbook pins and SQL');
