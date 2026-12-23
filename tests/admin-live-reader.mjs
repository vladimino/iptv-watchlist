// AIR-1023 / ADR 0273 slice S1: the Admin live read model. It is not connected, so this test scopes it into a copy of the BUILT Worker bundle exactly as build.mjs would (a binding the preamble
// does not provide is a ReferenceError here, not after S2 wires it) and runs it over the real migration chain. Parity is measured against TODAY's projection of the same data: the programme
// document of the published run, the D1 dictionaries of the current Admin snapshot and `adminProjection`, counted by the same queue library. Every difference is listed below. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {scopedImports} from '../scripts/bundle-scope.mjs';
import {world, seedPerson, bulkPersons, ownerName, canonize, credit, exec, counting, q, AT} from './support/person-search-fixture.mjs';

// ---- the bundle: nothing calls the module, so the production bundle must not contain it ----
const built = fs.readFileSync(workerBundle().index, 'utf8');
assert.ok(!built.includes('readAdminLivePopulation'), 'S1 is not connected: the Worker bundle does not carry the live reader');
// The mutation check (tests/admin-live-reader-mutation.mjs) points this at a mutated copy.
const scope = scopedImports(process.env.ADMIN_LIVE_READER_FILE || 'src/admin-live-reader.js', 'AdminLiveReader', [
  'const {CREDIT_HOLDERS_SQL,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,database,failed,many,readAuthority,readServedMarker,readSource}=FilmPersonAuthority;',
  'const {typedClaimVerdict}=CanonicalCatalogReader;',
  'const {displayTitles}=CanonicalReadModel;',
  'const {parseTypedFilmId}=FilmAggregateResolver;',
  'const {externalIdProjectionBatch}=PersonKeys;',
  'const {openPersonGate}=CanonicalPersonReader;',
  'const {canonicalCreditName}=CanonicalPersonReadModel;',
  'const {declaredLanguage}=LocalizationResolution;',
  'const {currentGeneration,readMembers}=PublishedEpg;',
].join('\n'));
const script = built.replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '')
  + '\n' + scope + '\nglobalThis.__t={AdminLiveReader,AdminQuery,adminProjection,adminProgrammePeople,CanonicalCatalogReader,FilmPersonAuthority};';
const context = vm.createContext({console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone, performance});
vm.runInContext(script, context, {filename: path.join(os.tmpdir(), 'admin-live-bundle.js')});
const {AdminLiveReader: Live, AdminQuery, adminProjection, adminProgrammePeople, CanonicalCatalogReader, FilmPersonAuthority} = context.__t;
const plain = value => JSON.parse(JSON.stringify(value));
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code || assert.fail(String(error.code || error.stack)));

// ---- one world, seeded once: eight programme members, one Film outside the programme, Persons of every name and key state ----
const file = world();
const A = 'person:tmdb_actor/11', B = 'person:actor/bora', B2 = 'person:tmdb_actor/12', C = 'person:tmdb_director/13', D = 'person:actor/nameless', OUT = 'person:actor/outside';
for (const [id, name] of [[A, 'Anna Owner'], [B, 'Bora Held'], [B2, 'Bora Other'], [C, 'Carl Known'], [D, 'Dee Unnamed'], [OUT, 'Out Side']]) await seedPerson(file, id, [name]);
ownerName(file, A, 'Анна Владельца');
ownerName(file, C, 'Карл Известный');
const film = (id, original) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(original)},${q(AT)});`;
const claim = (id, scheme, value, trusted = 1, conflicting = 0) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`;
const title = (id, value, status = 'provisional', authority = 'automatic', source = 'wikidata') => `INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(id)},'localization',${q(status)},${q(source)},'1','{}',${q(value)},${q(authority)},${q(AT)});`;
const metadata = id => `INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES (${q(id)},1,2000,'[]','{}',${q(AT)});`;
const state = (id, status, part = 'core') => `INSERT OR REPLACE INTO catalog_enrichment_state (film_id,part,source,status,due_since,updated_at) VALUES (${q(id)},${q(part)},'tmdb',${q(status)},${q(AT)},${q(AT)});`;
exec(file, [
  film('film:heat', 'Heat'), claim('film:heat', 'letterboxd', 'heat'), claim('film:heat', 'tmdb', '949'), title('film:heat', 'Жара'), metadata('film:heat'), state('film:heat', 'complete'),
  film('film:five', 'Five'), claim('film:five', 'tmdb', '5'), title('film:five', 'Пять', 'reviewed', 'owner', 'owner'),
  film('film:mess', 'Mess'), claim('film:mess', 'letterboxd', 'mess'), claim('film:mess', 'tmdb', '66', 0, 1), metadata('film:mess'), state('film:mess', 'needs_attention', 'credits'),
  film('film:held', 'Held'), claim('film:held', 'letterboxd', 'held'), claim('film:held', 'tmdb', '70'), title('film:held', 'Решено', 'reviewed', 'owner', 'owner'), metadata('film:held'),
  `INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('film:held','tmdb','Иначе','1','{}','r1',${q(AT)},${q(AT)});`,
  film('film:dual-a', 'Dual A'), claim('film:dual-a', 'letterboxd', 'dual', 0, 1), film('film:dual-b', 'Dual B'), claim('film:dual-b', 'letterboxd', 'dual', 0, 1),
  film('film:old', 'Old'), metadata('film:old'), claim('film:old', 'letterboxd', 'old'), claim('film:old', 'tmdb', '80'), title('film:old', 'Старый'),
  film('film:out', 'Outside'), title('film:out', 'Снаружи'),
  film('film:gone', 'Gone'), `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:gone','film:out',${q(AT)});`,
  credit(A, A, 'film:heat', 'actor'), credit(B, B, 'film:heat', 'actor', 1), credit(C, C, 'film:five', 'director'), credit(D, D, 'film:mess', 'actor'), credit(OUT, OUT, 'film:out', 'actor'),
  // B holds a rejected assertion of a key; B2 is a second holder of a trusted bridge key with it.
  `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES (${q(B)},${q(B)},'wikidata','Q1',0,1,'wikidata','credit',${q(AT)},'{}');`,
].join('\n'));
const MEMBERS = ['heat', 'tmdb_5', 'mess', 'held', 'dual', 'ghost', 'old', 'bare'];
exec(file, film('film:bare', 'Bare') + claim('film:bare', 'letterboxd', 'bare'));
exec(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run1','published',${q(AT)},'x',${q(AT)});`
  + MEMBERS.map((key, i) => `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run1','programme',${i},${q(key)});`).join('')
  + `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=1 WHERE id=1;`);
canonize(file);

const access = counting(file), env = access.env;
const all = async (kind, population, limit) => {
  const items = [];
  let after = null, pages = 0;
  do { const answer = plain(await Live.readAdminLivePopulation(env, {kind, population, after, limit})); items.push(...answer.items); after = answer.next; assert.ok(++pages < 50); } while (after !== null);
  return items;
};

// ---- population ----
const programme = await all('film', 'programme', 3);
assert.deepEqual(programme.map(item => [item.key, item.filmId, item.mapping]), [
  ['bare', 'film:bare', 'mapped'], ['dual', null, 'claim_conflict'], ['ghost', null, 'no_film'], ['heat', 'film:heat', 'mapped'], ['held', 'film:held', 'mapped'],
  ['mess', 'film:mess', 'mapped'], ['old', 'film:old', 'mapped'], ['tmdb_5', 'film:five', 'mapped'],
], 'every member stays a row, in stored-key order, whatever the page size');
const catalogue = (await all('film', 'all', 4)).map(item => item.filmId);
assert.ok(catalogue.includes('film:out') && !catalogue.includes('film:gone'), 'all catalogue has the Film outside the programme and no retired id');
assert.ok(!programme.some(item => item.filmId === 'film:out'));
const people = (await all('person', 'programme', 2)).map(item => item.personId);
assert.deepEqual(people, [B, D, A, C].sort(), 'programme People are the holders of the mapped Films\' canonical credits; the outside Person is not one');
assert.ok((await all('person', 'all', 2)).some(item => item.personId === OUT));

// The set-based holder statement is the union of the shared per-Film credit selection.
const perFilm = new Set();
for (const item of programme.filter(item => item.filmId)) {
  const answer = await env.DB.prepare(FilmPersonAuthority.CANONICAL_CREDIT_SELECTION_SQL).bind(item.filmId, 200, item.filmId, 200).all();
  for (const row of answer.results) perFilm.add(row.person_id);
}
assert.deepEqual([...perFilm].sort(), people);

await rejects(Live.readAdminLivePopulation(env, {kind: 'film', limit: 501}), 'admin_live_invalid');
await rejects(Live.readAdminLiveFilms(env, Array.from({length: 501}, (_, i) => ({key: 'k' + i, filmId: null}))), 'admin_live_invalid');

// ---- a marker that moves during a read refuses the whole answer ----
let bumps = 0;
const moving = {DB: new Proxy(env.DB, {get(target, name) {
  const member = Reflect.get(target, name);
  if (typeof member !== 'function') return member;
  return (...args) => { if (!bumps && name === 'prepare' && /FROM film f/.test(args[0])) { bumps++; exec(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;"); } return member.apply(target, args); };
}})};
await rejects(Live.readAdminLivePopulation(moving, {kind: 'film', population: 'all'}), 'film_person_generation_moved');
assert.equal(bumps, 1);
exec(file, "UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1;");

// ---- the live records and the queue library over them ----
const live = plain(await Live.readAdminLiveFilms(env, programme));
assert.deepEqual(live.unavailable, {});
const record = key => live.items.find(item => item.storedId === key);
assert.deepEqual(record('ghost'), {id: 'member:ghost', storedId: 'ghost', filmId: null, mapping: 'no_film', identity: {status: 'unresolved'}, preferred: null, externalIds: [], aliases: []}, 'unmapped: typed, no link, nothing else claimed');
assert.equal(record('dual').mapping, 'claim_conflict', 'two owners');
assert.deepEqual(record('heat').title, {state: 'value', value: 'Жара', tier: 'automatic', source: 'wikidata'});
assert.deepEqual(record('mess').title.state, 'absent');
assert.deepEqual(record('held').localizationConflicts, [{value: 'Иначе', source: 'tmdb', reason: 'owner_kept'}]);
assert.deepEqual([record('mess').metadata.failed, record('mess').metadata.enrichmentState, record('tmdb_5').metadata.enrichmentState], [true, true, false]);
const missing = plain(await Live.readAdminLiveFilms(env, [{key: 'x', filmId: 'film:nope'}, {key: 'y', filmId: 'film:gone'}]));
assert.deepEqual(missing.items.map(item => [item.state, item.to]), [['not_found', undefined], ['redirected', 'film:out']], 'a missing row and a retired id are typed, never an empty record');

// ---- TODAY'S projection of the same eight members ----
const doc = (id, extra) => ({id, original: id, ...extra});
const actor = (id, name) => ({id: id.slice(7), original: name, name});
const synopsis = {metadataAt: AT, synopsis: 's'};
const body = {updatedAt: AT, films: [
  doc('heat', {tmdbId: '949', original: 'Heat', ...synopsis, actors: [actor(A, 'Anna Owner'), actor(B, 'Bora Held')], directors: []}),
  doc('tmdb_5', {tmdbId: '5', original: 'Five', ...synopsis, directors: [actor(C, 'Carl Known')], actors: []}),
  doc('mess', {tmdbId: '66', original: 'Mess', ...synopsis, actors: [actor(D, 'Dee Unnamed')], directors: []}),
  doc('held', {tmdbId: '70', original: 'Held', ...synopsis}),
  doc('dual', {tmdbId: '71', original: 'Dual', ...synopsis}),
  doc('ghost', {original: 'Ghost'}),
  doc('old', {tmdbId: '80', original: 'Old', metadataAt: '2020-01-01T00:00:00.000Z'}),
  doc('bare', {original: 'Bare', ...synopsis}),
]};
const gate = await CanonicalCatalogReader.catalogReaderGate(env);
const titles = plain(await CanonicalCatalogReader.catalogTitlesFromD1(env, body.films, gate));
const names = plain(await CanonicalCatalogReader.catalogPeopleFromD1(env, plain(adminProgrammePeople(body)), gate));
const owner = value => ({localization: {status: 'reviewed', value, provenance: {authority: 'owner'}}});
const today = plain(adminProjection(body, titles, names, AT, {films: {tmdb_5: owner('Пять'), held: owner('Решено')}}));

const members = (records, queue, key, unit) => records.filter(item => AdminQuery[unit === 'film' ? 'filmQueueCounts' : 'personQueueCounts']([item])[queue] === 1).map(key).sort();
const FILM_QUEUES = ['localization-missing', 'localization-provisional', 'localization-conflict', 'identity-unresolved', 'identity-ambiguous', 'identity-rejected', 'metadata-missing', 'metadata-stale', 'metadata-failed', 'external-id-conflict'];
const difference = (queues, before, after, key, unit) => Object.fromEntries(queues.map(queue => {
  const old = members(before, queue, key.before, unit), now = members(after, queue, key.after, unit);
  return [queue, {lost: old.filter(item => !now.includes(item)), gained: now.filter(item => !old.includes(item))}];
}).filter(([, value]) => value.lost.length || value.gained.length));
assert.deepEqual(today.films.map(item => item.storedId).sort(), live.items.map(item => item.storedId).sort(), 'parity of the population itself: the same eight members');

// EVERY INTENDED DIFFERENCE of the Film queues (ADR 0273 section 3). A queue that is not named here is identical.
assert.deepEqual(difference(FILM_QUEUES, today.films, live.items, {before: item => item.storedId, after: item => item.storedId}, 'film'), {
  // Unmapped members (dual: two owners, ghost: no Film) were not evaluated for a title, so they leave the title queue; they are counted in identity-unresolved.
  'localization-missing': {lost: ['dual', 'ghost'], gained: []},
  // The resolver's held values count as a conflict: the programme copy carried none.
  'localization-conflict': {lost: [], gained: ['held']},
  // Claims decide, not the programme's tmdbId: a claim two Films hold (dual) and a conflicting TMDB claim (mess) are unresolved.
  'identity-unresolved': {lost: [], gained: ['dual', 'mess']},
  // A film_metadata row is the test. Today tested the programme copy's fetch stamp and synopsis: tmdb_5 and bare have them there and no row; ghost has neither and no Film.
  'metadata-missing': {lost: ['ghost'], gained: ['bare', 'tmdb_5']},
  // Removed by the Product Owner: the live read has no programme clock.
  'metadata-stale': {lost: ['old'], gained: []},
  // Revived from facts; both were hardcoded empty.
  'metadata-failed': {lost: [], gained: ['mess']},
  'external-id-conflict': {lost: [], gained: ['mess']},
});

const livePeople = plain(await Live.readAdminLivePeople(env, people));
assert.deepEqual(livePeople.unavailable, {});
const PERSON_QUEUES = ['localization-missing', 'localization-provisional', 'localization-conflict', 'external-id-conflict'];
assert.deepEqual(today.people.map(item => 'person:' + item.roleId).sort(), people, 'parity of the programme People');
assert.deepEqual(difference(PERSON_QUEUES, today.people, livePeople.items, {before: item => 'person:' + item.roleId, after: item => item.personId}, 'person'), {
  // The key-conflict rule of the canonical Person card; the programme copy never carried one.
  'external-id-conflict': {lost: [], gained: [B]},
});
assert.equal(livePeople.items.find(item => item.personId === A).preferred, 'Анна Владельца');
assert.deepEqual(livePeople.items.find(item => item.personId === D).name, {state: 'absent', value: null, tier: 'missing'});

// ---- the batched name-fact reader: the statement count does not depend on the number of Persons ----
const bulk = Array.from({length: 500}, (_, i) => ['person:tmdb_actor/' + (1000 + i), 'Bulk ' + i]);
bulkPersons(file, bulk);
const cost = async ids => { const from = access.seen.statements.length; await Live.readAdminLiveNameFacts(env, ids); return access.seen.statements.length - from; };
const one = await cost([bulk[0][0]]), many = await cost(bulk.map(item => item[0]));
assert.equal(many, one, 'one statement per kind per batch');
await rejects(Live.readAdminLiveNameFacts(env, [...bulk.map(item => item[0]), A]), 'admin_live_invalid');
exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/retired','actor/retired',1,${q(AT)});INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:actor/retired',${q(B)},${q(AT)});`);
const moved = plain([...(await Live.readAdminLiveNameFacts(env, [B, 'person:actor/retired', 'person:actor/absent'])).items]);
assert.deepEqual(moved.map(([, item]) => [item.state, item.to]), [['found', undefined], ['redirected', B], ['not_found', undefined]], 'a merge between two reads is typed');
assert.equal(access.stats.written, 0, 'every read above wrote nothing');

// ---- unreadable and held facts are typed, never zero ----
exec(file, 'ALTER TABLE catalog_enrichment_state RENAME TO catalog_enrichment_state_x;');
const partial = plain(await Live.readAdminLiveFilms(env, programme));
assert.deepEqual(partial.unavailable, {'metadata-failed': 'canonical_read_unavailable'});
assert.equal(partial.items.find(item => item.storedId === 'mess').metadata.failed, null);
exec(file, 'ALTER TABLE catalog_enrichment_state_x RENAME TO catalog_enrichment_state;');
exec(file, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");
await rejects(Live.readAdminLivePopulation(env, {kind: 'person'}), 'person_authority_legacy');
await rejects(Live.readAdminLivePeople(env, [A]), 'person_authority_legacy');
exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1; UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
for (const attempt of [() => Live.readAdminLivePopulation(env, {kind: 'film'}), () => Live.readAdminLiveFilms(env, programme), () => Live.readAdminLivePeople(env, [A])]) await rejects(attempt(), 'film_person_held');
console.log('admin-live-reader: ok');
