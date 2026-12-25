// AIR-1025 / ADR 0273 slice S3: the Admin Person queues and the overview as live reads. `adminReadRoute` of the BUILT Worker bundle over the real migration chain: counts equal to the lists, pages that walk
// empty batches, keyset cursors across a publication, an owner edit and a merge, queue search, typed unavailable queues, refusals and a write audit. The snapshot loader is a counting stand-in: no queue read may call it. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {world, seedPerson, bulkPersons, ownerName, canonize, credit, merge, exec, counting, q, AT} from './support/person-search-fixture.mjs';

let built = fs.readFileSync(workerBundle().index, 'utf8');
// The mutation check (tests/admin-live-person-queues-mutation.mjs) replaces one rule of the built text.
if (process.env.ADMIN_LIVE_PEOPLE_MUTATION) {
  const [from, to] = JSON.parse(process.env.ADMIN_LIVE_PEOPLE_MUTATION);
  assert.equal(built.split(from).length, 2, 'the mutation text must occur exactly once in the bundle: ' + from);
  built = built.replace(from, () => to);
}
const script = built.replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__route=adminReadRoute;';
let snapshotLoads = 0;
const context = vm.createContext({console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone,
  __loads: () => { snapshotLoads++; }});
vm.runInContext(script, context, {filename: 'admin-live-person-queues.js'});
vm.runInContext('adminLoadSnapshot=async()=>{__loads();throw new Error("snapshot stub")}', context);

// ---- the world ----
const file = world();
const pad = i => String(i).padStart(3, '0');
const FILLERS = Array.from({length: 230}, (_, i) => 'person:actor/f-' + pad(i));
const OWNED = 'person:actor/a-owned', NAMELESS = 'person:actor/z-nameless', PROG = 'person:actor/z-programme', TWIN_A = 'person:actor/z-twin', TWIN_B = 'person:director/z-twin';
const HOLDER = 'person:tmdb_actor/77', CLAIMER = 'person:actor/z-claimer';
const CAST = Array.from({length: 12}, (_, i) => 'person:actor/c-' + pad(i));
for (const [id, name] of [[OWNED, 'Owned One'], [NAMELESS, 'No Name'], [PROG, 'Prog Only'], [TWIN_A, 'Twin A'], [TWIN_B, 'Twin B'], [HOLDER, 'Native Holder'], [CLAIMER, 'Claim Er']]) await seedPerson(file, id, [name]);
bulkPersons(file, [...FILLERS, ...CAST].map(id => [id, 'Bulk ' + id.slice(-5)]));
// Fillers and the first cast members have an owner name, so the first batch of `localization-missing` is empty.
for (const id of [OWNED, ...FILLERS]) ownerName(file, id, 'Имя Владельца ' + id.slice(-5));
const film = id => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(id)},${q(AT)});INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'letterboxd',${q(id.slice(5))},1,0);`;
const extraRecord = (person, record) => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(record)},${q(record.slice(7))},1,${q(AT)});INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(record)},${q(person)},'letterboxd',${q(AT)},${q(AT)});`;
const asLegacy = statement => statement.replace("'tmdb'", "'legacy'"); // the source the bounded head reads
exec(file, [
  film('film:big'), film('film:cast'),
  ...[OWNED, ...FILLERS, NAMELESS, PROG, TWIN_A, TWIN_B, HOLDER, CLAIMER].map((id, i) => credit(id, id, 'film:big', 'director', i)),
  // film:cast: one human holds two of the first actor credits, so its first ten PEOPLE reach the eleventh credit, not the twelfth.
  extraRecord(CAST[0], 'person:actor/c-second'), asLegacy(credit(CAST[0], CAST[0], 'film:cast', 'actor', 0)), asLegacy(credit(CAST[0], 'person:actor/c-second', 'film:cast', 'actor', 1)),
  ...CAST.slice(1).map((id, i) => asLegacy(credit(id, id, 'film:cast', 'actor', i + 20))), // past the head bound
  // CLAIMER asserts the native key of HOLDER.
  `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES (${q(CLAIMER)},${q(CLAIMER)},'tmdb_person','77',0,1,'tmdb','credit',${q(AT)},'{}');`,
].join('\n'));
const publish = (run, keys, generation) => exec(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(run)},'published',${q(AT)},'x',${q(AT)});`
  + keys.map((key, i) => `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES (${q(run)},'programme',${i},${q(key)});`).join('')
  + `INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES (${q(run)},'programme',0,${q(JSON.stringify({runId: run, updatedAt: AT, films: [{id: 'big', original: 'big', directors: [{id: PROG.slice(7), original: 'Prog Only', name: 'Имя Из Программы'}], actors: []}]}))});`
  + `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(run)},generation=${generation} WHERE id=1;`);
publish('run1', ['big', 'cast'], 1);
exec(file, "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;");
canonize(file);

const access = counting(file), env = access.env;
const call = async path => {
  const url = new URL('https://admin.test' + path);
  const response = await context.__route(new context.Request(url), env, url);
  return {status: response.status, body: await response.json()};
};
const ok = async path => { const answer = await call(path); assert.equal(answer.status, 200, path + ' ' + JSON.stringify(answer.body)); return answer.body; };
const ids = body => body.items.map(item => item.id);
const walk = async (queue, limit, query = '') => {
  const found = [], pages = [];
  let cursor = null;
  do {
    const body = await ok('/api/admin/people?queue=' + queue + '&limit=' + limit + query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    pages.push(body); found.push(...ids(body)); cursor = body.nextCursor; assert.ok(pages.length < 200);
  } while (cursor);
  return {found, pages};
};

// ---- the programme People: directors and the first ten actors by PERSON, not by credit ----
const MISSING = [...CAST.slice(0, 10), CLAIMER, NAMELESS, PROG, TWIN_A, TWIN_B, HOLDER].sort();
const missing = await walk('localization-missing', 25);
const overview = await ok('/api/admin/overview');
const queues = Object.fromEntries(overview.queues.filter(item => item.kind === 'person').map(item => [item.code, item]));
assert.equal(overview.counts.people, 1 + FILLERS.length + 6 + 10, 'ten people of the cast, not ten credits');
for (const code of ['localization-missing', 'localization-provisional', 'localization-conflict', 'external-id-conflict']) {
  const listed = (await walk(code, 7)).found;
  assert.equal(queues[code].count, listed.length, 'each count is the list it opens: ' + code);
  assert.equal(new Set(listed).size, listed.length, 'no row twice: ' + code);
}
assert.deepEqual([...missing.found].sort(), MISSING);
assert.deepEqual((await walk('external-id-conflict', 25)).found, [CLAIMER, TWIN_A, TWIN_B], 'a key that is another Person\'s native id, or that two Persons share, is a conflict');
assert.equal((await walk('localization-provisional', 25)).found.includes(PROG), false, 'a name only the programme document holds is no name (ADR 0273 amendment 8)');
assert.equal(snapshotLoads, 0, 'no queue or overview read loads the snapshot');

// ---- a batch with nothing to show is an empty page with a continuation ----
const [first] = missing.pages;
assert.deepEqual([first.examined, first.total], [200, overview.counts.people]);
const emptyFirst = await ok('/api/admin/people?queue=external-id-conflict');
assert.deepEqual([emptyFirst.items, typeof emptyFirst.nextCursor, emptyFirst.examined], [[], 'string', 200], 'empty batch, not the end');
const row = missing.pages.flatMap(page => page.items).find(item => item.id === NAMELESS);
assert.deepEqual([row.live, row.canonicalPerson, row.original, row.localization.status], [true, true, 'No Name', 'missing']);

// AIR-1053: a page cut at the limit counts only the People up to its cursor, so "examined N of M" never exceeds M.
for (const limit of [1, 3, 25]) {
  const {pages} = await walk('localization-missing', limit);
  assert.equal(pages.reduce((sum, page) => sum + page.examined, 0), overview.counts.people, 'examined adds up at limit ' + limit);
}
// AIR-1053: punctuation only is a text that names nobody.
assert.deepEqual((await walk('localization-missing', 25, '&q=' + encodeURIComponent('!!'))).found, []);
// Owner decision of 2026-12-25: the programme and the whole catalogue judge a Person by the same facts.
assert.equal((await walk('localization-missing', 25, '&population=all')).found.includes(PROG), true);
assert.equal((await walk('localization-provisional', 25, '&population=all')).found.includes(PROG), false);
assert.ok(!access.seen.statements.some(text => /published_epg_document/.test(text)), 'no Person read opens the programme document');

// ---- queue search ----
assert.deepEqual((await walk('localization-missing', 1, '&q=' + encodeURIComponent('twin'))).found, [TWIN_A, TWIN_B]);
assert.deepEqual((await walk('localization-missing', 2, '&q=nothing')).found, []);

// ---- a keyset cursor survives a publication, an owner edit and a merge: no 409, nothing repeated ----
let page = await ok('/api/admin/people?queue=localization-missing&limit=3&pin=old-tab-pin');
const seen = ids(page);
assert.equal(seen.length, 3, 'a pin of an older tab is ignored');
publish('run2', ['big', 'cast'], 2);
ownerName(file, NAMELESS, 'Безымянный');
await merge(file, [TWIN_A, TWIN_B]);
let cursor = page.nextCursor;
const rest = [];
while (cursor) {
  page = await ok('/api/admin/people?queue=localization-missing&limit=3&cursor=' + encodeURIComponent(cursor));
  assert.equal(page.runId, 'run2');
  rest.push(...ids(page)); cursor = page.nextCursor;
}
assert.equal(rest.includes(NAMELESS), false, 'the named Person left the queue');
assert.equal([TWIN_A, TWIN_B].filter(id => rest.includes(id)).length, 1, 'the merged human is one row');
assert.equal(rest.some(id => seen.includes(id)), false);

// ---- refusals ----
const bound = (await ok('/api/admin/people?queue=localization-missing&limit=1')).nextCursor;
for (const path of ['queue=localization-missing&limit=2&cursor=' + bound, 'queue=external-id-conflict&limit=1&cursor=' + bound, 'queue=localization-missing&limit=1&q=twin&cursor=' + bound, 'queue=localization-missing&cursor=garbage', 'queue=localization-missing&cursor=']) {
  const answer = await call('/api/admin/people?' + path);
  assert.deepEqual([answer.status, answer.body.error], [400, 'stale_cursor'], path);
}
for (const [path, error] of [['queue=nope', 'unknown_queue'], ['queue=metadata-missing', 'unknown_queue'], ['queue=prediction-not-current', 'queue_unavailable'], ['queue=localization-missing&limit=26', 'invalid_limit'], ['queue=localization-missing&q=%20', 'invalid_query']]) {
  const answer = await call('/api/admin/people?' + path);
  assert.deepEqual([answer.status, answer.body.error], [400, error], path);
}

// ---- AIR-1037: one read of the members for both halves; People past one batch of 500 are each counted once ----
const small = await ok('/api/admin/overview');
const MORE = Array.from({length: 600}, (_, i) => 'person:actor/m-' + pad(i));
bulkPersons(file, MORE.map(id => [id, 'More ' + id.slice(-5)]));
exec(file, MORE.map((id, i) => credit(id, id, 'film:big', 'director', 1000 + i)).join('\n'));
access.seen.statements.length = 0;
const grown = await ok('/api/admin/overview');
assert.equal(access.seen.statements.filter(text => /FROM published_epg_member /.test(text)).length, 1, 'the members of the run are read once');
assert.equal(grown.filmRead.runId, grown.personRead.runId);
const personCounts = body => Object.fromEntries(body.queues.filter(item => item.kind === 'person').map(item => [item.code, item.count]));
assert.equal(grown.counts.people, small.counts.people + MORE.length);
assert.deepEqual(personCounts(grown), {...personCounts(small), 'localization-missing': personCounts(small)['localization-missing'] + MORE.length});
assert.equal((await walk('localization-missing', 25)).found.length, personCounts(grown)['localization-missing'], 'the count over batches is the list');

// ---- unavailable is never zero ----
exec(file, "UPDATE owner_review_authority SET mode='r2' WHERE id=1;");
const unreadable = await ok('/api/admin/people?queue=localization-missing');
assert.deepEqual([unreadable.items, unreadable.nextCursor, unreadable.unavailable], [[], null, {reason: 'owner_review_unavailable'}]);
exec(file, "UPDATE owner_review_authority SET mode='d1' WHERE id=1;");
exec(file, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");
const legacy = await ok('/api/admin/people?queue=localization-missing');
assert.deepEqual([legacy.items, legacy.unavailable], [[], {reason: 'person_authority_legacy'}]);
const legacyOverview = await ok('/api/admin/overview');
assert.equal(legacyOverview.counts.people, null);
assert.deepEqual(legacyOverview.queues.filter(item => item.kind === 'person').map(item => [item.count, item.unavailable]), Array(4).fill([null, 'person_authority_legacy']));
assert.equal(legacyOverview.counts.films, 2, 'the Film half is served');
exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1;");
exec(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
assert.equal((await call('/api/admin/people?queue=localization-missing')).status, 503);
assert.equal((await call('/api/admin/overview')).status, 503);

assert.equal(access.stats.written, 0, 'every read above wrote nothing');
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH)/i.test(text)), 'only SELECT statements reach the database');
console.log('admin-live-person-queues: ok');
