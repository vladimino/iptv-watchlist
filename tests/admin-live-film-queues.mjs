// AIR-1024 / ADR 0273 slice S2: the Admin Film queues as live reads. `adminReadRoute` of the BUILT Worker bundle over the real migration chain: overview counts, queue pages, keyset cursors across a
// publication and an owner edit, queue search, typed unavailable queues and refusals. The snapshot loader is a counting stand-in: no Film route may call it. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {world, canonize, exec, counting, q, AT} from './support/person-search-fixture.mjs';

let built = fs.readFileSync(workerBundle().index, 'utf8');
// The mutation check (tests/admin-live-film-queues-mutation.mjs) replaces one rule of the built text.
if (process.env.ADMIN_LIVE_FILMS_MUTATION) {
  const [from, to] = JSON.parse(process.env.ADMIN_LIVE_FILMS_MUTATION);
  assert.equal(built.split(from).length, 2, 'the mutation text must occur exactly once in the bundle: ' + from);
  built = built.replace(from, () => to);
}
const script = built.replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__route=adminReadRoute;';
let snapshotLoads = 0;
const context = vm.createContext({console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone,
  __loads: () => { snapshotLoads++; }});
vm.runInContext(script, context, {filename: 'admin-live-film-queues.js'});
vm.runInContext('adminLoadSnapshot=async()=>{__loads();throw new Error("snapshot stub")}', context);

const file = world();
const film = (id, original) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(original)},${q(AT)});`;
const claim = (id, scheme, value, trusted = 1, conflicting = 0) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`;
const title = (id, value, status = 'provisional', authority = 'automatic', source = 'wikidata') => `INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(id)},'localization',${q(status)},${q(source)},'1','{}',${q(value)},${q(authority)},${q(AT)});`;
const metadata = id => `INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES (${q(id)},1,2000,'[]','{}',${q(AT)});`;
const state = (id, status, part = 'core') => `INSERT INTO catalog_enrichment_state (film_id,part,source,status,due_since,updated_at) VALUES (${q(id)},${q(part)},'tmdb',${q(status)},${q(AT)},${q(AT)});`;
const member = (key, extra = '') => film('film:' + key, key + ' original') + claim('film:' + key, 'letterboxd', key) + metadata('film:' + key) + extra;
exec(file, [
  member('a-failed', title('film:a-failed', 'Альфа') + state('film:a-failed', 'needs_attention') + claim('film:a-failed', 'tmdb', '1')),
  member('b-conflict', title('film:b-conflict', 'Бета') + claim('film:b-conflict', 'tmdb', '2', 0, 1) + state('film:b-conflict', 'complete')),
  member('c-missing'), member('d-missing'), member('e-missing'),
  member('f-owner', title('film:f-owner', 'Решено', 'reviewed', 'owner', 'owner') + claim('film:f-owner', 'tmdb', '6')
    + `INSERT INTO localization_conflict (id,entity_kind,entity_id,value,source,authority,reason,at) VALUES ('k1','film','film:f-owner','Старое','tmdb','owner','owner_kept',${q(AT)});`),
].join('\n'));
const MEMBERS = ['a-failed', 'b-conflict', 'c-missing', 'd-missing', 'e-missing', 'f-owner', 'ghost', 'tmdb_6']; // `tmdb_6` is a second member of the Film of `f-owner`
const publish = (run, keys, generation) => exec(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(run)},'published',${q(AT)},'x',${q(AT)});`
  + keys.map((key, i) => `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES (${q(run)},'programme',${i},${q(key)});`).join('')
  + `INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES (${q(run)},'programme',0,${q(JSON.stringify({runId: run, updatedAt: AT, films: keys.map(key => ({id: key, original: key + ' original', title: key === 'c-missing' ? 'Название из программы' : undefined}))}))});`
  + `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(run)},generation=${generation} WHERE id=1;`);
publish('run1', MEMBERS, 1);
exec(file, "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;");
canonize(file);

const access = counting(file), env = access.env;
const call = async path => {
  const url = new URL('https://admin.test' + path);
  const response = await context.__route(new context.Request(url), env, url);
  return {status: response.status, body: await response.json()};
};
const ok = async path => { const answer = await call(path); assert.equal(answer.status, 200, path + ' ' + JSON.stringify(answer.body)); return answer.body; };
const ids = body => body.items.map(item => item.storedId);
const walk = async (queue, limit, query = '') => {
  const found = [];
  let cursor = null, pages = 0;
  do {
    const body = await ok('/api/admin/films?queue=' + queue + '&limit=' + limit + query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    found.push(...ids(body)); cursor = body.nextCursor; assert.ok(++pages < 20);
  } while (cursor);
  return found;
};

// ---- the queues and their counts: non-zero for every revived one, and each count is the list it opens ----
const EXPECTED = {
  'localization-missing': ['c-missing', 'd-missing', 'e-missing'],
  'localization-provisional': ['a-failed', 'b-conflict'],
  'localization-conflict': ['f-owner'],
  'identity-unresolved': ['b-conflict', 'c-missing', 'd-missing', 'e-missing', 'ghost'],
  'metadata-missing': [],
  'metadata-failed': ['a-failed'],
  'external-id-conflict': ['b-conflict'],
};
for (const [queue, expected] of Object.entries(EXPECTED)) assert.deepEqual(await walk(queue, 2), expected, queue);
const ghost = (await ok('/api/admin/films?queue=identity-unresolved&limit=25')).items.at(-1);
assert.deepEqual([ghost.live, ghost.id, ghost.filmId, ghost.mapping], [true, 'member:ghost', null, 'no_film']);
assert.equal(snapshotLoads, 0, 'no Film queue reads the snapshot');
assert.ok(!access.seen.statements.some(text => /published_epg_document/.test(text)), 'no programme document without a query');

// ---- unavailable is never zero ----
for (const queue of ['fingerprint-not-current', 'prediction-not-current']) {
  const body = await ok('/api/admin/films?queue=' + queue);
  assert.deepEqual([body.items, body.nextCursor, body.unavailable], [[], null, {reason: 'predictions_domain_not_read'}]);
}

// ---- the overview: live Film half; the Person half is the snapshot and stays out of this stand-in ----
vm.runInContext('globalThis.__keep=adminLoadSnapshot;adminLoadSnapshot=async()=>{__loads();return {records:{films:[],people:[]},tuple:{programmeRunId:"r",generationEtag:"g",programmeEtag:"p",titlesVersion:null,peopleVersion:null,reviewsVersion:null},info:{},filmPersonGate:null};}', context);
const beforeOverview = access.seen.statements.length;
const overview = await ok('/api/admin/overview');
assert.ok(!access.seen.statements.slice(beforeOverview).some(text => /published_epg_document/.test(text)), 'the overview reads no programme document for Films');
assert.deepEqual([overview.counts.films, overview.filmRead.runId], [7, 'run1']);
const queues = Object.fromEntries(overview.queues.filter(item => item.kind === 'film').map(item => [item.code, item]));
for (const [queue, expected] of Object.entries(EXPECTED)) assert.equal(queues[queue].count, expected.length, queue);
assert.deepEqual([queues['metadata-failed'].evaluated, queues['metadata-failed'].population], [2, 7]);
assert.deepEqual([queues['fingerprint-not-current'].count, queues['fingerprint-not-current'].unavailable], [null, 'predictions_domain_not_read']);
vm.runInContext('adminLoadSnapshot=__keep', context);
snapshotLoads = 0;

// ---- queue search: the programme inputs (EPG title) match; key order, not rank ----
assert.deepEqual(await walk('localization-missing', 1, '&q=' + encodeURIComponent('из программы')), ['c-missing']);
assert.deepEqual(await walk('localization-missing', 1, '&q=missing'), ['c-missing', 'd-missing', 'e-missing']);
assert.deepEqual(await walk('localization-missing', 1, '&q=nothing'), []);

// ---- a keyset cursor survives a publication and an owner edit: no 409, nothing repeated ----
let page = await ok('/api/admin/films?queue=localization-missing&limit=1&pin=old-tab-pin');
assert.deepEqual(ids(page), ['c-missing'], 'a pin of an older tab is ignored');
publish('run2', [...MEMBERS, 'e2-new'], 2);
exec(file, title('film:d-missing', 'Дельта', 'reviewed', 'owner', 'owner') + member('e2-new'));
const rest = [];
let cursor = page.nextCursor;
while (cursor) {
  page = await ok('/api/admin/films?queue=localization-missing&limit=1&cursor=' + encodeURIComponent(cursor));
  assert.equal(page.runId, 'run2');
  rest.push(...ids(page)); cursor = page.nextCursor;
}
assert.deepEqual(rest, ['e-missing', 'e2-new'], 'the reviewed Film left the queue, the new member entered ahead of the cursor');

// ---- refusals ----
const first = (await ok('/api/admin/films?queue=localization-missing&limit=1')).nextCursor;
for (const path of ['queue=localization-missing&limit=2&cursor=' + first, 'queue=identity-unresolved&limit=1&cursor=' + first, 'queue=localization-missing&limit=1&q=missing&cursor=' + first, 'queue=localization-missing&cursor=garbage', 'queue=localization-missing&cursor=']) {
  const answer = await call('/api/admin/films?' + path);
  assert.deepEqual([answer.status, answer.body.error], [400, 'stale_cursor'], path);
}
for (const [path, error] of [['', 'invalid_query'], ['q=alpha', 'invalid_query'], ['queue=nope', 'unknown_queue'], ['queue=metadata-stale', 'unknown_queue'], ['queue=localization-missing&limit=26', 'invalid_limit'], ['queue=localization-missing&q=%20', 'invalid_query']]) {
  const answer = await call('/api/admin/films?' + path);
  assert.deepEqual([answer.status, answer.body.error], [400, error], path);
}

exec(file, "UPDATE owner_review_authority SET mode='r2' WHERE id=1;");
const unreadable = await ok('/api/admin/films?queue=localization-missing');
assert.deepEqual([unreadable.items, unreadable.unavailable], [[], {reason: 'owner_review_unavailable'}]);
assert.deepEqual(ids(await ok('/api/admin/films?queue=identity-unresolved')).length > 0, true, 'a queue that needs no review is served');
exec(file, "UPDATE owner_review_authority SET mode='d1' WHERE id=1;");
exec(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
const held = await call('/api/admin/films?queue=identity-unresolved');
assert.equal(held.status, 503, JSON.stringify(held.body));
assert.equal(access.stats.written, 0, 'every read above wrote nothing');
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH)/i.test(text)), 'only SELECT statements reach the database');
console.log('admin-live-film-queues: ok');
