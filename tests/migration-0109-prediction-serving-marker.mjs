// ADR 0245 P11a: 0109, the Predictions serving marker. Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {readServing} from '../src/film-prediction-serving.js';
import {MARKER_SEAM, createPredictionWiring} from '../src/film-prediction-wiring.js';

const M109 = fs.readFileSync('migrations/0109_prediction_serving_marker.sql', 'utf8');
const version = file => sql(file, 'SELECT version FROM schema_contract')[0].version;
const objects = file => sql(file, "SELECT name FROM sqlite_master WHERE name LIKE 'prediction_serving%' ORDER BY name").map(r => r.name);

// Not applied: the marker is absent and the legacy authority serves; an unreadable marker refuses.
const before = migrated(108);
assert.deepEqual(await readServing(d1Standin(before)), {installed: false, keyScheme: 'legacy', generation: 0, newCommits: 0});
assert.deepEqual(await createPredictionWiring(MARKER_SEAM).route({DB: d1Standin(before)}), {route: 'legacy', token: 'serving:0'});
const lines = [], realLog = console.log;
console.log = line => lines.push(line);
try {
 assert.deepEqual(await createPredictionWiring(MARKER_SEAM).route({DB: {prepare: () => { throw new Error('D1_ERROR: overloaded'); }}}), {problem: 'route_unreadable'});
} finally { console.log = realLog; }
assert.deepEqual(lines.map(line => JSON.parse(line)), [{event: 'prediction_route_read_failed', class: 'd1_overloaded'}]);

const refused = migrated(107);
assert.throws(() => sql(refused, M109), 'follows a complete 108 only');
assert.deepEqual(objects(refused), []);
assert.equal(version(refused), 107);

sql(before, M109);
assert.equal(version(before), 109);
assert.equal(objects(before).filter(n => n.startsWith('prediction_serving_closes_')).length, 12);
assert.equal(objects(before).filter(n => n.startsWith('prediction_serving_commit_')).length, 9);
assert.deepEqual(await readServing(d1Standin(before)), {installed: true, keyScheme: 'legacy', generation: 0, newCommits: 0});
assert.throws(() => sql(before, M109), 'no second apply');
for(const text of ['DELETE FROM prediction_serving', "INSERT OR REPLACE INTO prediction_serving VALUES (1,'film_id',1,0)", 'UPDATE prediction_serving SET generation=5', 'UPDATE prediction_serving SET new_commits=1', "UPDATE prediction_serving SET key_scheme='film_id', generation=1", 'UPDATE schema_contract SET version=108'])
 assert.throws(() => sql(before, text), undefined, text);
console.log('migration 0109 prediction serving marker: refusals, inert legacy row, guards');
