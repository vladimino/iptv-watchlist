// AIR-1262: collection.number (migration 0129), the short address of a collection page. Real migration chain on a sqlite D1 stand-in,
// before and after the apply, without a second deploy; the built Worker's document redirect and API by number. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {loadBundle, SITE} from './get-write-audit-lib.mjs';
import * as C from '../src/collections-store.js';

const M129 = fs.readFileSync('migrations/0129_collection_number.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const at = day => `2026-12-0${day}T00:00:00.000Z`;
const held = file => sql(file, 'SELECT id,number FROM collection ORDER BY number');

const file = migrated(128);
const env = {DB: d1Standin(file)};
// Before the apply every read and write works and names no number. Creation order differs from id order.
assert.equal((await C.createCollection(env, {id: 'collection:z', name: 'First', at: at(1)})).collection.number, undefined);
await C.createCollection(env, {id: 'collection:a', name: 'Second', at: at(2)});
await C.createCollection(env, {id: 'collection:m', name: 'Gone', at: at(3)});
await C.deleteCollection(env, {id: 'collection:m'});
assert.deepEqual((await C.listCollectionRows(env)).map(row => 'number' in row), [false, false]);
assert.deepEqual([...await C.readNumbers(env, ['collection:a', 'collection:none'])], [['collection:a', null]]);
assert.equal(await C.collectionIdAt(env, 'collection:a'), 'collection:a');
for (const segment of ['1', '01', '0', '1.5', '-1', '1234567890', 'x']) await assert.rejects(C.collectionIdAt(env, segment), error => error.code === 'collection_unknown', segment);

// A wrong predecessor is refused before anything changes.
const early = migrated(127);
assert.notEqual(run(early, M129).status, 0);
assert.equal(sql(early, "SELECT COUNT(*) AS n FROM pragma_table_info('collection') WHERE name='number'")[0].n, 0);

exec(file, M129);
assert.equal(Number(sql(file, 'SELECT version FROM schema_contract')[0].version), 129);
assert.deepEqual(held(file), [{id: 'collection:z', number: 1}, {id: 'collection:a', number: 2}], 'creation order');
assert.notEqual(run(file, M129).status, 0, 'a second run is refused');

// The same running code names the numbers at once.
assert.equal((await C.getCollection(env, 'collection:a')).number, 2);
assert.equal(await C.collectionIdAt(env, '2'), 'collection:a');
assert.deepEqual((await C.listCollectionRows(env)).map(row => row.number), [2, 1]);

// Concurrent creates get distinct numbers, a replay keeps its number and spends none, a deleted number is never given again.
const made = await Promise.all(['b', 'c'].map(id => C.createCollection(env, {id: 'collection:' + id, name: id, at: at(4)})));
assert.deepEqual(made.map(row => row.collection.number).sort(), [3, 4]);
const replay = await C.createCollection(env, {id: 'collection:b', name: 'b', at: at(5)});
assert.deepEqual([replay.changed, replay.collection.number], [false, made[0].collection.number]);
await C.deleteCollection(env, {id: 'collection:c'});
await C.deleteCollection(env, {id: 'collection:b'});
assert.equal((await C.createCollection(env, {id: 'collection:d', name: 'd', at: at(6)})).collection.number, 5);
// A writer that knows nothing of the column (code older than this release) is numbered too.
exec(file, `INSERT INTO collection (id,name,created_at,updated_at) VALUES ('collection:old','old','${at(7)}','${at(7)}');`);
assert.equal((await C.getCollection(env, 'collection:old')).number, 6);
assert.notEqual(run(file, "UPDATE collection SET number=9 WHERE id='collection:a';").status, 0);
assert.notEqual(run(file, 'UPDATE collection_number_sequence SET last=0;').status, 0);

// The built Worker: the old address is replaced with the short one, keeping the filters; the short one and an unknown id are served.
const {worker} = await loadBundle();
const ctx = {waitUntil() {}};
const document = (target, world = env) => worker.fetch(new Request(SITE + target), world, ctx);
const moved = await document('/collections/collection%3Aa?watched=no');
assert.deepEqual([moved.status, moved.headers.get('Location')], [302, '/collections/2?watched=no']);
assert.equal((await document('/collections/2')).status, 200);
assert.equal((await document('/collections/collection%3Anone')).status, 200);
assert.equal((await document('/collections/collection%3Aa', {DB: d1Standin(migrated(128))})).status, 200, 'before the apply the old address stays');
console.log('collection-number: ok');
