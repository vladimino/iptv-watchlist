// AIR-1097, ADR 0294 decisions 6-8: the favourite-channel routes of the BUILT Worker on scratch sqlite with the real migration chain. No production, no network.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {setChannelFavourite, CHANNEL_FAVOURITE_ROW_LIMIT} from '../src/channel-favourites.js';

const ORIGIN = 'https://iptv.vladimino.workers.dev';
const worker = (await import(pathToFileURL(workerBundle().index).href)).default;
const bucket = {async get() { return null; }, async head() { return null; }, async put() { throw new Error('unexpected R2 write'); }, async delete() { throw new Error('unexpected R2 delete'); }, async list() { return {objects: [], truncated: false}; }};
function world(upTo = Infinity) {
  const file = migrated(upTo);
  return {file, env: {DB: d1Standin(file)}};
}
const call = async (env, {method = 'GET', body, raw, origin = ORIGIN, type = 'application/json'} = {}) => {
  const response = await worker.fetch(new Request(ORIGIN + '/api/channel-favourites', {method, headers: method === 'POST' ? {Origin: origin, 'Content-Type': type} : {}, body: raw ?? (body === undefined ? undefined : JSON.stringify(body))}), {BUCKET: bucket, ...env}, {waitUntil() {}});
  const text = await response.text();
  return {status: response.status, cache: response.headers.get('Cache-Control'), body: text ? JSON.parse(text) : null};
};
const post = (env, channelId, favourite, options) => call(env, {method: 'POST', body: {channelId, favourite}, ...options});
const stored = file => sql(file, 'SELECT channel_id, added_at FROM channel_favourite ORDER BY channel_id');
const CONTRACT = 'channel-favourites/1';

{
  const {file, env} = world();
  assert.deepEqual(await call(env), {status: 200, cache: 'no-store', body: {contract: CONTRACT, items: []}});
  // A channel with no `epg_channel` row is a favourite like any other.
  const on = await post(env, 'no.catalog.row', true);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  const {addedAt} = on.body;
  assert.match(addedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(on.body, {contract: CONTRACT, channelId: 'no.catalog.row', favourite: true, addedAt});
  await setChannelFavourite(env, 'no.catalog.row', true, {now: () => Date.parse('2030-01-01T00:00:00.000Z')});
  assert.deepEqual((await post(env, 'no.catalog.row', true)).body, on.body, 'a repeated add keeps the first added_at');
  assert.deepEqual(await call(env), {status: 200, cache: 'no-store', body: {contract: CONTRACT, items: [{channelId: 'no.catalog.row', addedAt}]}});
  assert.deepEqual(await call(env, {method: 'HEAD'}), {status: 200, cache: 'no-store', body: null});

  const long = '\u{1F4FA}'.repeat(100);
  const escaped = '{"channelId":"' + '\\ud83d\\udcfa'.repeat(100) + '","favourite":true}';
  assert.equal((await call(env, {method: 'POST', raw: escaped})).body.channelId, long, '100 characters, fully escaped, fit the body bound');
  assert.equal((await post(env, long, false)).status, 200);
  assert.equal((await post(env, 'x'.repeat(100), true)).status, 200);
  assert.equal((await post(env, 'x'.repeat(100), false)).status, 200);

  const before = stored(file);
  assert.equal((await post(env, 'a', true, {origin: 'https://evil.example'})).status, 403);
  assert.equal((await post(env, 'a', true, {type: 'text/plain'})).status, 415);
  assert.equal((await call(env, {method: 'POST', raw: '{'})).status, 400);
  assert.equal((await call(env, {method: 'POST', raw: '{"channelId":"a","favourite":true}' + ' '.repeat(2048)})).status, 400);
  for (const body of [null, [], {channelId: 'a'}, {favourite: true}, {channelId: '', favourite: true}, {channelId: 'x'.repeat(101), favourite: true}, {channelId: 1, favourite: true},
    {channelId: 'a\u0000', favourite: true}, {channelId: 'a', favourite: 1}, {channelId: 'a', favourite: true, x: 1}]) {
    const refused = await call(env, {method: 'POST', body});
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.body.code, 'invalid_request');
  }
  assert.equal((await call(env, {method: 'PUT'})).status, 405);
  assert.deepEqual(stored(file), before, 'refusals write nothing');

  const off = {contract: CONTRACT, channelId: 'no.catalog.row', favourite: false, addedAt: null};
  assert.deepEqual((await post(env, 'no.catalog.row', false)).body, off);
  assert.deepEqual((await post(env, 'no.catalog.row', false)).body, off, 'removing an absent row succeeds');
  assert.deepEqual(stored(file), []);
}

// Before migration 0102, with no binding, or past the row bound: a typed 503, never an empty list.
const UNAVAILABLE = {status: 503, cache: 'no-store', body: {error: 'The favourite channels are not readable right now', code: 'channel_favourites_unavailable'}};
const logged = console.error;
console.error = () => {};
try {
  for (const env of [world(101).env, {}]) {
    assert.deepEqual(await call(env), UNAVAILABLE);
    assert.deepEqual(await call(env, {method: 'HEAD'}), {status: 503, cache: 'no-store', body: null});
    for (const favourite of [true, false]) assert.deepEqual(await post(env, 'a', favourite), UNAVAILABLE);
    assert.equal((await post(env, '', true)).status, 400, 'validation does not need the table');
  }
  const {file, env} = world();
  sql(file, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=${CHANNEL_FAVOURITE_ROW_LIMIT}) INSERT INTO channel_favourite SELECT 'c'||i,'2026-12-24T00:00:00.000Z' FROM n;`);
  assert.deepEqual(await call(env), UNAVAILABLE);
} finally {
  console.error = logged;
}
console.log('channel favourites: list, idempotent add and remove, guards, unavailable before migration 0102');
