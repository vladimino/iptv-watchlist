// AIR-944: the unnumbered discovery-order candidate on the accepted chain head. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {DISCOVERY_ORDER_EXPR, DISCOVERY_ORDER_STATE, discoveryOrderMergeStatement} from '../src/film-discovery-order.js';
import {COLUMNS, INDEX_NAME, acceptanceGaps, buildCandidate, carrierBody, chainHead, numberedCarrier, statementsOf} from '../scripts/film-discovery-order-candidate.mjs';

const sha = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const planOf = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'EXPLAIN QUERY PLAN ' + text + ';\n', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const vmSteps = (file, text) => { const r = sqliteSync(['-bail', file], {input: '.stats vmstep\n' + text + ';\n', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const m = /VM-steps:\s*(\d+)/.exec(String(r.stdout)); assert.ok(m, String(r.stdout)); return Number(m[1]); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const filmSql = file => sql(file, "SELECT sql FROM sqlite_master WHERE type='table' AND name='film'")[0].sql;
const indexSql = file => sql(file, "SELECT sql FROM sqlite_master WHERE name='" + INDEX_NAME + "'")[0]?.sql ?? null;
const columnInfo = file => sql(file, "SELECT * FROM pragma_table_info('film')").map(row => ({name: row.name, notnull: row.notnull, dflt_value: row.dflt_value, pk: row.pk}));
const otherDigest = file => sha(sql(file, "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND NOT (type='table' AND name='film') AND name != '" + INDEX_NAME + "' ORDER BY type, name"));
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const headInfo = chainHead();
const admitted = numberedCarrier();
const body = carrierBody();
if (admitted) {
  assert.ok(admitted.text.includes(body), 'the numbered file carries the module DDL');
  assert.match(admitted.text, new RegExp('version = ' + (admitted.version - 1)));
  assert.equal(admitted.version, headInfo.version);
  assert.equal(/\?/.test(statementsOf(admitted.text).join('\n')), false);
} else {
  assert.equal(admitted, null);
  assert.equal(headInfo.version >= 77, true, 'the accepted chain includes 0077');
}

const head = migrated(headInfo.version);
assert.equal(version(head), headInfo.version);
const predecessor = version(head);
const T = '2026-12-14T18:00:00.000Z';
const oldColumns = sql(head, "SELECT name FROM pragma_table_info('film') ORDER BY cid").map(row => row.name);
assert.equal(oldColumns.some(name => COLUMNS.includes(name)), false);
const quote = name => '"' + name.replaceAll('"', '""') + '"';
run(head, `INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES
 ('film:tmdb:1', 2, 'tmdb:1', 'Alpha', '${T}'),
 ('film:tmdb:2', 2, 'tmdb:2', 'Beta', '${T}'),
 ('film:lb:only', 2, NULL, 'Letterboxd', '${T}');`);
if (run(head, "INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb:1', 2, 'tmdb:1', 'Alpha', '" + T + "');").status === 0) throw new Error('duplicate insert should fail');
const filmRows = file => sql(file, 'SELECT ' + oldColumns.map(quote).join(', ') + ' FROM film ORDER BY id');
const newFacts = file => sql(file, 'SELECT id, ' + COLUMNS.map(quote).join(', ') + ' FROM film ORDER BY id');
const beforeRows = filmRows(head);
const beforeDigest = sha(beforeRows);
const beforeOther = otherDigest(head);
assert.equal(/^[0-9a-f]{64}$/.test(beforeDigest), true);

const candidate = buildCandidate({predecessor});
assert.equal(candidate.next, predecessor + 1);
assert.equal(candidate.statements[0].startsWith('INSERT INTO schema_contract'), true);
assert.equal(candidate.statements.at(-1).startsWith('UPDATE schema_contract'), true);

async function applyBatch(file, statements) {
  const db = d1Standin(file);
  await db.batch(statements.map(text => db.prepare(text).bind()));
}
const applied = copyOf(head);
await applyBatch(applied, candidate.statements);
const readback = file => ({
  version: version(file),
  filmSql: filmSql(file),
  indexSql: indexSql(file),
  columns: columnInfo(file),
  rowDigest: sha(filmRows(file)),
  beforeDigest,
  otherDigest: otherDigest(file),
  beforeOtherDigest: beforeOther,
  preserved: JSON.stringify(filmRows(file).filter(row => beforeRows.some(old => old.id === row.id))) === JSON.stringify(beforeRows),
  newValuesNull: newFacts(file).filter(row => beforeRows.some(old => old.id === row.id)).every(row => COLUMNS.every(name => row[name] == null)),
});
const landed = readback(applied);
assert.deepEqual(acceptanceGaps(landed, {predecessor, body}), []);
assert.equal(landed.rowDigest, beforeDigest);
assert.deepEqual(newFacts(applied).map(row => Object.fromEntries(COLUMNS.map(name => [name, row[name]]))), beforeRows.map(() => Object.fromEntries(COLUMNS.map(name => [name, null]))));
assert.equal(JSON.stringify(filmRows(applied)), JSON.stringify(beforeRows));

assert.deepEqual(acceptanceGaps(null, {predecessor, body}), ['readback_unreadable']);
assert.ok(acceptanceGaps({...landed, rowDigest: undefined}, {predecessor, body}).includes('row_digest_missing'));
assert.ok(acceptanceGaps({...landed, beforeDigest: null}, {predecessor, body}).includes('before_digest_missing'));
assert.ok(acceptanceGaps({...landed, indexSql: 'CREATE INDEX film_discovery_order ON film (id)'}, {predecessor, body}).includes('index_sql'));
assert.ok(acceptanceGaps({...landed, filmSql: landed.filmSql.replace('discovered_at_ms > 0', 'discovered_at_ms > 1')}, {predecessor, body}).includes('column_sql:discovered_at_ms'));
assert.ok(acceptanceGaps({...landed, columns: landed.columns.map(row => row.name === 'discovered_at_ms' ? {...row, notnull: 1} : row)}, {predecessor, body}).includes('column_nullable:discovered_at_ms'));
assert.ok(acceptanceGaps({...landed, preserved: false}, {predecessor, body}).includes('existing_rows'));
assert.ok(acceptanceGaps({...landed, newValuesNull: false}, {predecessor, body}).includes('new_values'));
assert.ok(acceptanceGaps({...landed, otherDigest: 'ab'.repeat(32)}, {predecessor, body}).includes('other_objects'));

const concurrent = copyOf(applied);
run(concurrent, `INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:tmdb:9', 2, 'Later', '${T}');`);
const afterInsert = readback(concurrent);
assert.equal(afterInsert.preserved, true, 'a film inserted after the batch is not an apply rewrite of the rows that existed');
assert.equal(afterInsert.newValuesNull, true);
assert.deepEqual(acceptanceGaps(afterInsert, {predecessor, body}).filter(gap => gap !== 'other_objects'), []);
const rewritten = copyOf(applied);
run(rewritten, "UPDATE film SET original_title = 'Changed' WHERE id = 'film:tmdb:1'");
assert.equal(readback(rewritten).preserved, false);

await assert.rejects(applyBatch(copyOf(applied), candidate.statements));
const wrong = copyOf(head);
run(wrong, "DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version = " + (predecessor - 1) + " WHERE id = 1;");
run(wrong, "CREATE TRIGGER schema_contract_no_downgrade BEFORE UPDATE OF version ON schema_contract FOR EACH ROW WHEN NEW.version < OLD.version BEGIN SELECT RAISE(ABORT, 'schema_contract_downgrade'); END;");
await assert.rejects(applyBatch(copyOf(wrong), buildCandidate({predecessor}).statements));
assert.equal(version(wrong), predecessor - 1);
const partial = copyOf(head);
run(partial, 'ALTER TABLE film ADD COLUMN discovered_at_ms INTEGER;');
await assert.rejects(applyBatch(copyOf(partial), candidate.statements));
assert.equal(version(partial), predecessor);
const early = copyOf(head);
run(early, 'CREATE INDEX film_discovery_order ON film (id);');
await assert.rejects(applyBatch(copyOf(early), candidate.statements));
assert.equal(version(early), predecessor);
const atomic = copyOf(head);
const db = d1Standin(atomic);
await assert.rejects(db.batch([...candidate.statements.map(text => db.prepare(text).bind()), db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0, 0, 'x')").bind()]));
assert.equal(version(atomic), predecessor);
assert.equal(columnInfo(atomic).some(row => COLUMNS.includes(row.name)), false);
assert.equal(indexSql(atomic), null);
assert.equal(sha(filmRows(atomic)), beforeDigest);

const hex = 'ab'.repeat(32);
run(applied, `UPDATE film SET discovered_at_ms=1000, discovery_source='discovery', discovery_generation=4, discovery_programme_run_id='run-1', discovery_proof_digest='${hex}' WHERE id='film:tmdb:1'`);
run(applied, `UPDATE film SET discovered_at_ms=3000, discovery_source='discovery', discovery_generation=4, discovery_programme_run_id='run-1', discovery_proof_digest='${'cd'.repeat(32)}' WHERE id='film:tmdb:2'`);
const statement = await discoveryOrderMergeStatement(d1Standin(applied), 'film:tmdb:1', 'film:tmdb:2');
const merge = d1Standin(applied);
await merge.batch([merge.prepare(statement[0]).bind(...statement[1])]);
assert.equal(sql(applied, "SELECT discovered_at_ms, original_title FROM film WHERE id='film:tmdb:2'")[0].original_title, 'Beta');
assert.equal(sql(applied, "SELECT discovered_at_ms FROM film WHERE id='film:tmdb:2'")[0].discovered_at_ms, 1000);
assert.equal(sql(applied, "SELECT discovered_at_ms FROM film WHERE id='film:lb:only'")[0].discovered_at_ms, null);

function seekFixture(size) {
  const file = copyOf(head);
  const db = d1Standin(file);
  return db.batch(candidate.statements.map(text => db.prepare(text).bind())).then(() => {
    run(file, `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<${size})
     INSERT INTO film (id, contract_version, updated_at, discovered_at_ms, discovery_source, discovery_generation, discovery_programme_run_id, discovery_proof_digest)
     SELECT 'film:'||printf('%05d', i), 1, '${T}',
      CASE WHEN i%5=0 THEN NULL WHEN i<=500 AND i%5=1 THEN 5000000000000 ELSE 9000000000000-i*1000000 END,
      CASE WHEN i%5=0 THEN NULL ELSE 'discovery' END,
      CASE WHEN i%5=0 THEN NULL ELSE 4 END,
      CASE WHEN i%5=0 THEN NULL ELSE 'run-1' END,
      CASE WHEN i%5=0 THEN NULL ELSE '${'aa'.repeat(32)}' END
     FROM c`);
    const first = `SELECT id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, ${DISCOVERY_ORDER_STATE} AS state FROM film ORDER BY ${DISCOVERY_ORDER_EXPR} DESC, id LIMIT 100`;
    const olderSql = `SELECT id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, ${DISCOVERY_ORDER_STATE} AS state FROM film WHERE ${DISCOVERY_ORDER_EXPR} < 8998500000000 ORDER BY ${DISCOVERY_ORDER_EXPR} DESC, id LIMIT 100`;
    const tieSql = `SELECT id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, ${DISCOVERY_ORDER_STATE} AS state FROM film WHERE ${DISCOVERY_ORDER_EXPR} = 5000000000000 AND id > 'film:00020' ORDER BY id LIMIT 100`;
    const zeroSql = `SELECT id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, ${DISCOVERY_ORDER_STATE} AS state FROM film WHERE ${DISCOVERY_ORDER_EXPR} = 0 AND id > 'film:00100' ORDER BY id LIMIT 100`;
    const offsetSql = `SELECT id FROM film ORDER BY ${DISCOVERY_ORDER_EXPR} DESC, id LIMIT 100 OFFSET ${Math.floor(size * 0.75)}`;
    const plans = {first: planOf(file, first), older: planOf(file, olderSql), tie: planOf(file, tieSql), zero: planOf(file, zeroSql)};
    for (const [name, text] of Object.entries(plans)) {
      assert.match(text, /USING INDEX film_discovery_order/, name + ' ' + text);
      assert.equal(/TEMP B-TREE FOR ORDER BY/.test(text), false, name);
    }
    assert.match(plans.tie, /<expr>=\? AND id>\?/);
    assert.match(plans.zero, /<expr>=\? AND id>\?/);
    assert.match(plans.older, /<expr></);
    return {first: vmSteps(file, first), older: vmSteps(file, olderSql), tie: vmSteps(file, tieSql), zero: vmSteps(file, zeroSql), offset: vmSteps(file, offsetSql)};
  });
}
const small = await seekFixture(2000);
const large = await seekFixture(4000);
console.log('chain discovery-order VM steps at 2,000 / 4,000:', JSON.stringify({small, large}));
for (const key of ['first', 'older', 'tie', 'zero']) assert.ok(large[key] < small[key] * 1.5, key + ' does not grow with the catalog: ' + small[key] + ' / ' + large[key]);
assert.ok(large.zero < large.offset, 'a zero-class keyset is cheaper than an offset: ' + large.zero + ' vs ' + large.offset);
assert.ok(large.older < large.offset);

function batchCost(size) {
  const file = copyOf(head);
  run(file, `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<${size})
   INSERT INTO film (id, contract_version, original_title, updated_at)
   SELECT 'film:n:'||printf('%05d', i), 1, 'N', '${T}' FROM c`);
  const steps = {};
  for (const part of statementsOf(body)) {
    const label = part.startsWith('CREATE INDEX') ? 'create_index' : part.split(' ')[5];
    steps[label] = vmSteps(file, part);
  }
  return steps;
}
const cost200 = batchCost(200);
const cost800 = batchCost(800);
console.log('discovery-order DDL VM steps at 200 / 800:', JSON.stringify({cost200, cost800}));
const sum = bag => Object.values(bag).reduce((total, value) => total + value, 0);
assert.ok(sum(cost800) < sum(cost200) * 6, 'the whole DDL stays near-linear: ' + sum(cost200) + ' / ' + sum(cost800));
for (const key of Object.keys(cost200)) assert.ok(cost800[key] >= cost200[key], key);

console.log('film-discovery-order-candidate ok');
