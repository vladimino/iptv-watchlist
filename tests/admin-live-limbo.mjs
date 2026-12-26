// AIR-1030 / ADR 0273 slice S7: Limb and identity work as live reads paged by key. The routes of the BUILT Worker bundle over the real migration chain: the live Film records, no snapshot and no pin,
// pages that survive a publication and changed facts, and the typed refusals. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {world, canonize, exec, counting, q, AT} from './support/person-search-fixture.mjs';

let built = fs.readFileSync(workerBundle().index, 'utf8');
// The mutation check (tests/admin-live-limbo-mutation.mjs) replaces one rule of the built text.
if (process.env.ADMIN_LIVE_LIMBO_MUTATION) {
  const [from, to] = JSON.parse(process.env.ADMIN_LIVE_LIMBO_MUTATION);
  assert.equal(built.split(from).length, 2, 'the mutation text must occur exactly once in the bundle: ' + from);
  built = built.replace(from, () => to);
}
const script = built.replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__limbo=adminLimboRoute;globalThis.__identity=adminIdentityWorkRoute;';
let snapshotLoads = 0;
const context = vm.createContext({console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, ReadableStream, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone,
  __loads: () => { snapshotLoads++; }});
vm.runInContext(script, context, {filename: 'admin-live-limbo.js'});
// The view index and the computed diagnostics are the predictions domain's own reads, covered by tests/admin-limbo-api.mjs: here the queue is absent and the index empty.
vm.runInContext('adminLoadSnapshot=async()=>{__loads();throw new Error("snapshot stub")};derivedViewIndex=async()=>({});viewIndexD1Version=async()=>"d1:test";PredictionComputedDiagnostics.readerFor=()=>({operation:({legacy})=>legacy()});', context);

const file = world();
const film = (id, original) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(original)},${q(AT)});`;
const claim = (id, scheme, value) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,0);`;
const metadata = id => `INSERT INTO film_metadata (film_id,schema_version,year,synopsis,genres_json,people_version,payload_json,updated_at) VALUES (${q(id)},1,2000,'S','["Drama"]',1,'{}','2020-01-01T00:00:00.000Z');`;
// Film a..f without metadata (one limb item each), g complete.
const member = key => film('film:' + key, key + ' original') + claim('film:' + key, 'letterboxd', key) + claim('film:' + key, 'tmdb', String(key.charCodeAt(0)));
const MEMBERS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
exec(file, MEMBERS.map(member).join('\n') + metadata('film:g'));
const publish = (run, keys) => exec(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(run)},'published',${q(new Date(Date.now() - 3600000).toISOString())},'x',${q(AT)});`
  + keys.map((key, i) => `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES (${q(run)},'programme',${i},${q(key)});`).join('')
  + `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(run)},generation=generation+1 WHERE id=1;`);
publish('run1', MEMBERS);
exec(file, "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;");
canonize(file);

const access = counting(file);
const env = {...access.env, BUCKET: {get: async () => null, head: async () => null}};
const call = async (route, path) => {
  const url = new URL('https://admin.test' + path);
  const response = await context[route](new context.Request(url), env, url);
  return {status: response.status, body: await response.json()};
};
const limbo = query => call('__limbo', '/api/admin/limbo' + query);
const identity = query => call('__identity', '/api/admin/identity-work?type=film' + query);
const next = r => '&cursor=' + encodeURIComponent(r.body.nextCursor);

const first = await limbo('?limit=2&subsystem=metadata');
assert.equal(first.status, 200, JSON.stringify(first.body));
assert.equal(snapshotLoads, 0, 'Limb reads no snapshot');
assert.ok(!access.seen.statements.some(text => /published_epg_document/.test(text)), 'no programme document');
assert.deepEqual([first.body.pin, first.body.snapshot, first.body.filmRead.runId, first.body.total], [undefined, undefined, 'run1', 6]);
assert.deepEqual(first.body.items.map(item => item.subjectId), ['film:a', 'film:b']);
assert.deepEqual([first.body.items[0].film.title, first.body.items[0].film.identity.canonicalIdentity, first.body.items[0].links.film], ['a original', 'tmdb:97', '/admin?kind=film&id=film%3Aa']);
assert.equal(first.body.items.some(item => item.reason === 'metadata_stale'), false, 'the age of stored metadata is not judged');
const clock = first.body.filmRead.evaluatedAt;
const work = await identity('&limit=2');
assert.equal(work.status, 200, JSON.stringify(work.body));
assert.equal(work.body.pin, undefined);
assert.deepEqual(work.body.rows.map(row => row.key), ['film:film:a', 'film:film:b']);

// A publication that drops the served rows and a Film that got its metadata: no 409, nothing skipped or repeated, the clock of the first page stands.
exec(file, metadata('film:c'));
publish('run2', MEMBERS.filter(key => key !== 'a' && key !== 'b'));
const second = await limbo('?limit=2&subsystem=metadata' + next(first));
assert.equal(second.status, 200, JSON.stringify(second.body));
assert.deepEqual([second.body.filmRead.runId, second.body.filmRead.evaluatedAt, second.body.total], ['run2', clock, 3]);
assert.deepEqual(second.body.items.map(item => item.subjectId), ['film:d', 'film:e']);
const third = await limbo('?limit=2&subsystem=metadata' + next(second));
assert.deepEqual([third.body.items.map(item => item.subjectId), third.body.nextCursor], [['film:f'], null]);
const workNext = await identity('&limit=2' + next(work));
assert.equal(workNext.status, 200, JSON.stringify(workNext.body));
assert.equal(workNext.body.rows.some(row => ['film:film:a', 'film:film:b'].includes(row.key)), false, 'no served row repeats');
assert.equal((await limbo('?limit=2&subsystem=metadata&pin=an-older-tab')).status, 200, 'a pin of an older page is ignored');
assert.equal((await limbo('?limit=2' + next(first))).body.error, 'stale_cursor', 'another filter');

// What could not be read is unread, never clear; a held authority is a typed 503, also inside a walk.
exec(file, "UPDATE owner_review_authority SET mode='r2' WHERE id=1;");
assert.ok((await limbo('?limit=2')).body.unread.some(entry => entry.subsystem === 'localization' && entry.evidence === 'unreadable'));
exec(file, "UPDATE owner_review_authority SET mode='d1' WHERE id=1;");
// A fact domain the first page could read and a later one cannot refuses that page; a walk that began without it, or a filter that does not depend on it, goes on.
const whole = await limbo('?limit=2'), narrow = await limbo('?limit=2&subsystem=metadata'), workWhole = await identity('&limit=2');
exec(file, "UPDATE owner_review_authority SET mode='r2' WHERE id=1;");
const lost = await limbo('?limit=2' + next(whole)), lostWork = await identity('&limit=2' + next(workWhole));
assert.deepEqual([lost.status, lost.body.error, lostWork.status, lostWork.body.error], [503, 'localization_unavailable', 503, 'localization_unavailable']);
assert.equal((await limbo('?limit=2&subsystem=metadata' + next(narrow))).status, 200);
const blind = await limbo('?limit=2');
assert.equal((await limbo('?limit=2' + next(blind))).status, 200);
exec(file, "UPDATE owner_review_authority SET mode='d1' WHERE id=1;");
assert.equal((await limbo('?limit=2' + next(whole))).status, 200, 'the same cursor serves once the facts are read again');
exec(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
const held = await limbo('?limit=2');
assert.deepEqual([held.status, held.body.reason], [503, 'film_person_held']);
assert.equal((await identity('&limit=2' + next(work))).status, 503, 'the walk is refused, not ended early');
// A later page that depends on the observation index or the coordination objects is a typed 503, never an empty end of the list.
exec(file, "UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1;");
vm.runInContext(`var __index = 'ok', __judged = true;
discoveryIndexRead = async () => __index === 'ok' ? {state: 'fresh', reasons: [], programmeRunId: 'run2', records: ['k1', 'k2', 'k3'].map(key => ({key, programmeRunId: 'run2', normalizedTitle: key, shows: [], decision: {status: 'needs_verification'}})), manifest: {programmeRunId: 'run2', writtenAt: new Date().toISOString(), writer: {kind: 'd1'}, coverage: {complete: true}, counts: null}}
  : {state: 'stale', reasons: ['generation_moved'], programmeRunId: 'run2', manifest: null, records: []};
limboReadCoordination = async (env, index) => ({judged: limboIndexReadable(index) && __judged, reason: __judged ? null : 'coordination_status', continuation: {}});
limboJudgeRecord = () => ({now: true, checked: true});`, context);
const source = async (index, judged = true) => vm.runInContext(`__index = '${index}'; __judged = ${judged};`, context);
const observed = await limbo('?kind=observation&limit=1'), mixed = await limbo('?limit=1'), action = await limbo('?attention=now&limit=1');
assert.ok(observed.body.nextCursor && mixed.body.nextCursor && action.body.nextCursor, JSON.stringify([observed.body.total, action.body.total]));
const refused = async (query, first, error) => { const r = await limbo(query + next(first)); assert.deepEqual([r.status, r.body.error], [503, error], query); };
await source('moved');
await refused('?kind=observation&limit=1', observed, 'observation_index_unavailable');
await refused('?limit=1', mixed, 'observation_index_unavailable');
await refused('?attention=now&limit=1', action, 'observation_index_unavailable');
// a walk that began without the index is not refused: its first page said what it could not read
const without = await limbo('?limit=1');
assert.equal((await limbo('?limit=1' + next(without))).status, 200);
await source('ok', false);
await refused('?attention=now&limit=1', action, 'coordination_unavailable');
await source('ok');
assert.equal((await limbo('?attention=now&limit=1' + next(action))).body.items.length, 1, 'the same cursor serves once the sources are read again');

assert.equal(access.stats.written, 0, 'every read above wrote nothing');
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH)/i.test(text)), 'only SELECT statements reach the database');
console.log('admin-live-limbo: ok');
