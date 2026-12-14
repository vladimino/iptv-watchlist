// AIR-944: the unnumbered discovery-order candidate on a populated chain head. Offline sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {DISCOVERY_ORDER_EXPR, discoveryOrderMergeStatement} from '../src/film-discovery-order.js';
import {COLUMNS, INDEX_NAME, buildCandidate, decideOutcome, filmDigest, statementsOf} from '../scripts/film-discovery-order-candidate.mjs';

const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr || r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const columnsOf = file => sql(file, "SELECT name FROM pragma_table_info('film')").map(row => row.name).filter(name => COLUMNS.includes(name));
const indexed = file => sql(file, "SELECT 1 AS n FROM sqlite_master WHERE type='index' AND name='" + INDEX_NAME + "'").length === 1;
const preserved = file => sql(file, 'SELECT id, contract_version, canonical_identity, original_title, updated_at FROM film ORDER BY id');
const snap = file => ({version: version(file), columns: columnsOf(file).length, index: indexed(file), digest: filmDigest(preserved(file))});
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const planOf = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'EXPLAIN QUERY PLAN ' + text + ';\n', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const vmSteps = (file, text) => { const r = sqliteSync(['-bail', file], {input: '.stats vmstep\n' + text + ';\n', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const m = /VM-steps:\s*(\d+)/.exec(String(r.stdout)); assert.ok(m, String(r.stdout)); return Number(m[1]); };

const numbered = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name));
assert.equal(numbered.some(name => fs.readFileSync('migrations/' + name, 'utf8').includes(INDEX_NAME)), false, 'no numbered file contains the index');
assert.equal(fs.existsSync('migrations/0077_film_discovery_order.sql'), false);
assert.equal(fs.existsSync('migrations/0078_film_discovery_order.sql'), false);

const head = migrated(76);
assert.equal(version(head), 76);
const T = '2026-12-14T18:00:00.000Z';
exec(head, `INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES
 ('film:tmdb:1', 2, 'tmdb:1', 'Alpha', '${T}'),
 ('film:tmdb:2', 2, 'tmdb:2', 'Beta', '${T}'),
 ('film:lb:only', 2, NULL, 'Letterboxd', '${T}');`);
const beforeRows = JSON.stringify(preserved(head));
const definitions = file => JSON.stringify(sql(file, "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('film', '" + INDEX_NAME + "') ORDER BY type, name"));
const beforeDefs = definitions(head);

const candidate = buildCandidate({predecessor: version(head)});
assert.equal(candidate.next, 77, 'the in-memory bump is predecessor+1; it is not a reserved file');
assert.equal(/\?/.test(candidate.text), false, 'D1 DDL uses no bound parameters');
assert.equal(candidate.statements[0].startsWith('INSERT INTO schema_contract'), true);
assert.equal(candidate.statements.at(-1).startsWith('UPDATE schema_contract'), true);

const applied = copyOf(head);
exec(applied, candidate.text);
assert.equal(version(applied), 77);
assert.deepEqual(columnsOf(applied), COLUMNS);
assert.equal(indexed(applied), true);
assert.equal(JSON.stringify(preserved(applied)), beforeRows, 'existing film rows keep every pre-existing column');
const facts = sql(applied, 'SELECT id, discovered_at_ms, discovery_source FROM film ORDER BY id');
assert.deepEqual(facts, [
 {id: 'film:lb:only', discovered_at_ms: null, discovery_source: null},
 {id: 'film:tmdb:1', discovered_at_ms: null, discovery_source: null},
 {id: 'film:tmdb:2', discovered_at_ms: null, discovery_source: null},
]);
assert.equal(definitions(applied), beforeDefs, 'no other object definition changes');
assert.notEqual(run(copyOf(applied), candidate.text).status, 0, 'a second apply aborts');

const wrong = copyOf(head);
exec(wrong, 'DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version = 75 WHERE id = 1;');
exec(wrong, "CREATE TRIGGER schema_contract_no_downgrade BEFORE UPDATE OF version ON schema_contract FOR EACH ROW WHEN NEW.version < OLD.version BEGIN SELECT RAISE(ABORT, 'schema_contract_downgrade'); END;");
assert.notEqual(run(wrong, buildCandidate({predecessor: 76}).text).status, 0, 'version 75 is refused');
assert.equal(version(wrong), 75);
assert.equal(columnsOf(wrong).length, 0);

const partial = copyOf(head);
exec(partial, 'ALTER TABLE film ADD COLUMN discovered_at_ms INTEGER;');
assert.notEqual(run(partial, candidate.text).status, 0, 'a partial column set is refused');
assert.equal(version(partial), 76);
assert.deepEqual(columnsOf(partial), ['discovered_at_ms']);

const early = copyOf(head);
exec(early, "CREATE INDEX film_discovery_order ON film (id);");
assert.notEqual(run(early, candidate.text).status, 0, 'an index of the same name is refused');
assert.equal(version(early), 76);

const atomic = copyOf(head);
const broken = 'BEGIN;\n' + candidate.text + "\nINSERT INTO schema_contract (id, version, note) VALUES (0, 0, 'x');\nCOMMIT;\n";
assert.notEqual(run(atomic, broken).status, 0);
assert.deepEqual(snap(atomic), snap(head), 'a failed batch leaves the predecessor untouched');

const lost = decideOutcome({transport: 'lost_response', before: snap(head), after: null});
assert.equal(lost.stop, 'readback_unreadable');
const rejected = decideOutcome({transport: 'rejected', before: snap(head), after: snap(head)});
assert.equal(rejected.stop, 'statement_failed');
assert.equal(rejected.landing, 'not_landed');
const landed = decideOutcome({transport: 'ok', before: snap(head), after: snap(applied)});
assert.equal(landed.landing, 'landed');
const partialLand = decideOutcome({transport: 'lost_response', before: snap(head), after: {...snap(applied), index: false, version: 76}});
assert.equal(partialLand.stop, 'partial_or_mismatch');
const moved = decideOutcome({transport: 'ok', before: snap(head), after: {...snap(applied), digest: 'other'}});
assert.equal(moved.stop, 'rows_changed');

const hex = 'ab'.repeat(32);
exec(applied, `UPDATE film SET discovered_at_ms=1000, discovery_source='discovery', discovery_generation=4, discovery_programme_run_id='run-1', discovery_proof_digest='${hex}' WHERE id='film:tmdb:1'`);
exec(applied, `UPDATE film SET discovered_at_ms=3000, discovery_source='discovery', discovery_generation=4, discovery_programme_run_id='run-1', discovery_proof_digest='${'cd'.repeat(32)}' WHERE id='film:tmdb:2'`);
const statement = await discoveryOrderMergeStatement(d1Standin(applied), 'film:tmdb:1', 'film:tmdb:2');
assert.ok(statement);
const bound = statement[0].replace(/\?/g, () => { const value = statement[1].shift(); return typeof value === 'string' ? "'" + value.replaceAll("'", "''") + "'" : String(value); });
exec(applied, bound);
assert.equal(sql(applied, "SELECT discovered_at_ms FROM film WHERE id='film:tmdb:2'")[0].discovered_at_ms, 1000);
assert.equal(sql(applied, "SELECT original_title FROM film WHERE id='film:tmdb:2'")[0].original_title, 'Beta');
assert.equal(sql(applied, "SELECT discovered_at_ms FROM film WHERE id='film:lb:only'")[0].discovered_at_ms, null);

const first = `SELECT id FROM film ORDER BY ${DISCOVERY_ORDER_EXPR} DESC, id LIMIT 10`;
const older = `SELECT id FROM film WHERE ${DISCOVERY_ORDER_EXPR} < 3000 ORDER BY ${DISCOVERY_ORDER_EXPR} DESC, id LIMIT 10`;
const tie = `SELECT id FROM film WHERE ${DISCOVERY_ORDER_EXPR} = 0 AND id > 'film:lb:only' ORDER BY id LIMIT 10`;
for (const [name, text] of Object.entries({first, older, tie})) {
 const plan = planOf(applied, text);
 assert.match(plan, /USING INDEX film_discovery_order/, name + ' ' + plan);
 assert.equal(/TEMP B-TREE FOR ORDER BY/.test(plan), false, name);
}

function buildCost(size) {
 const file = copyOf(head);
 const alters = statementsOf(fs.readFileSync('migrations/staged/film-discovery-order.sql', 'utf8')).filter(part => part.startsWith('ALTER'));
 exec(file, alters.join(';\n'));
 exec(file, `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<${size})
  INSERT INTO film (id, contract_version, original_title, updated_at)
  SELECT 'film:n:'||printf('%05d', i), 1, 'N', '${T}' FROM c`);
 const create = statementsOf(fs.readFileSync('migrations/staged/film-discovery-order.sql', 'utf8')).find(part => part.startsWith('CREATE INDEX'));
 return vmSteps(file, create);
}
const cost400 = buildCost(400);
const cost1600 = buildCost(1600);
console.log('film_discovery_order CREATE INDEX VM steps at 400 / 1,600:', cost400, cost1600);
assert.ok(cost1600 < cost400 * 6, 'index build stays near-linear on the bounded fixture: ' + cost400 + ' / ' + cost1600);
assert.ok(cost1600 < 2_000_000, 'bounded fixture stays far under a material rewrite');

console.log('film-discovery-order-candidate ok');
