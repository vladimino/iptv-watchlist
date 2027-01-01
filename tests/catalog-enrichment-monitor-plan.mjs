// The Monitor's attention aggregates read the partial index of 0111 instead of the whole state table, and answer the same rows. Offline scratch sqlite.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {MONITOR_ATTENTION_SQL, MONITOR_REPAIR_SQL} from '../src/catalog-enrichment-store.js';

const file = migrated(111);
const at = '2027-01-01T00:00:00.000Z';
const rows = ['identity_disagreement', 'needs_attention', 'deferred_repair', 'due', 'complete'].map((status, i) => `('f${i}','core','tmdb','${status}','${at}','${at}')`);
const seeded = sqliteSync([file, `INSERT INTO catalog_enrichment_state (film_id, part, source, status, due_since, updated_at) VALUES ${rows.join(',')}`], {encoding: 'utf8'});
assert.equal(seeded.status, 0, String(seeded.stderr));
const plan = query => String(sqliteSync([file, 'EXPLAIN QUERY PLAN ' + query], {encoding: 'utf8'}).stdout);
for (const query of [MONITOR_ATTENTION_SQL, MONITOR_REPAIR_SQL]) {
  assert.match(plan(query), /USING INDEX catalog_enrichment_state_attention/);
  // The added term is the index predicate only: the rows are those of the query without it.
  const plain = query.replace(/ AND status IN \('identity_disagreement','needs_attention','deferred_repair'\)/, '');
  assert.notEqual(plain, query);
  assert.deepEqual(sql(file, query), sql(file, plain));
  assert.ok(sql(file, query).length > 0);
}
console.log('catalog enrichment monitor: attention aggregates use the 0111 partial index');
