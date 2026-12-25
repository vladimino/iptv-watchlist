// AIR-1023 / ADR 0273: the Admin live read model. This test scopes its own copy of the module (under another name, so a mutated copy can be tested) into the BUILT Worker bundle with the preamble of
// build.mjs, and runs it over the real migration chain. Parity is measured against TODAY's projection of the same data: the programme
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

// ---- the bundle carries the module once (AIR-1024 connects it) ----
const built = fs.readFileSync(workerBundle().index, 'utf8');
assert.equal(built.split('function readAdminLivePopulation(').length, 2, 'the Worker bundle carries the live reader once');
assert.ok(built.includes('AdminLiveReader.readAdminLiveReview('), 'AIR-1027: the Admin routes call the review read');
// The mutation check (tests/admin-live-reader-mutation.mjs) points this at a mutated copy.
const scope = scopedImports(process.env.ADMIN_LIVE_READER_FILE || 'src/admin-live-reader.js', 'AdminLiveReaderUnderTest', [
  'const {PROGRAMME_CAST_HEAD_SQL,PROGRAMME_CAST_SQL,PROGRAMME_ORDINAL_BOUND,PROGRAMME_ACTOR_LIMIT,programmeHolders,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,database,failed,many,readAuthority,readServedMarker,readSource}=FilmPersonAuthority;',
  'const {typedClaimVerdict}=CanonicalCatalogReader;',
  'const {displayTitles}=CanonicalReadModel;',
  'const {parseTypedFilmId}=FilmAggregateResolver;',
  'const {externalIdProjectionBatch,nativeKeyOf}=PersonKeys;',
  'const {PersonSearchIndex,readyVerdict,READY_SQL,NO_SUCH_SCHEMA}=PersonSearchIndexAccess;',
  'const {openPersonGate}=CanonicalPersonReader;',
  'const {canonicalCreditName,dictionaryNameStatus}=CanonicalPersonReadModel;',
  'const {declaredLanguage}=LocalizationResolution;',
  'const {currentGeneration,readDocument,readMembers}=PublishedEpg;',
  'const {loadSnapshotReviews,ownerText}=OwnerReview;',
].join('\n'));
const script = built.replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '')
  + '\n' + scope + '\nglobalThis.__t={parseFilm,AdminLiveReader:AdminLiveReaderUnderTest,AdminQuery,adminProjection,adminProgrammePeople,CanonicalCatalogReader,FilmPersonAuthority};';
const context = vm.createContext({console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone, performance});
vm.runInContext(script, context, {filename: path.join(os.tmpdir(), 'admin-live-bundle.js')});
const {parseFilm, AdminLiveReader: Live, AdminQuery, adminProjection, adminProgrammePeople, CanonicalCatalogReader, FilmPersonAuthority} = context.__t;
const plain = value => JSON.parse(JSON.stringify(value));
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code || assert.fail(String(error.code || error.stack)));

// ---- one world, seeded once: the programme members, one Film outside the programme, Persons of every name, conflict and key state ----
const file = world();
const A = 'person:tmdb_actor/11', B = 'person:actor/bora', B2 = 'person:tmdb_actor/12', C = 'person:tmdb_director/13', D = 'person:actor/nameless', OUT = 'person:actor/outside';
const H = 'person:actor/hist', P = 'person:actor/prog', N = 'person:actor/two-names', NEW = 'person:actor/just-credited', CL = 'person:actor/carl-lb', GONE = 'person:actor/left-the-cast';
const EXTRA = Array.from({length: 11}, (_, i) => 'person:actor/extra-' + String(i).padStart(2, '0'));
for (const [id, name] of [[A, 'Anna Owner'], [B, 'Bora Held'], [B2, 'Bora Other'], [C, 'Carl Known'], [D, 'Dee Unnamed'], [OUT, 'Out Side'], [H, 'Hist Orical'], [P, 'Prog Only'], [N, 'Two Names'], [NEW, 'Just Credited'], [GONE, 'Left Cast']]) await seedPerson(file, id, [name]);
bulkPersons(file, EXTRA.map((id, i) => [id, 'Extra ' + i]));
ownerName(file, A, 'Анна Владельца');
ownerName(file, C, 'Карл Известный');
const dimension = (record, value, status, source, authority, provenance = {}) => `INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,provenance_json,updated_at) VALUES (${q(record)},'localization',${q(status)},${q(source)},${q(value)},${q(authority)},${q(JSON.stringify(provenance))},${q(AT)});`;
const personSource = (record, source, value) => `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(record)},${q(source)},${q(value)},'1',${q(JSON.stringify({language: 'ru', languageBasis: 'explicit', languageValue: value, kind: 'ru_label', proof: {key: 'Q' + record, responseDigest: 'd'}}))},'r',${q(AT)},${q(AT)});`;
const aiName = (record, value) => `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(record)},'ai',${q(value)},'m@p',${q(JSON.stringify({validated: true, kind: 'ru_translation', model: '@cf/test/model', promptVersion: '1', inputDigest: 'in:1', acceptedValue: value, confidence: 'high', quality: 'shape_only', scope: [record]}))},'r',${q(AT)},${q(AT)});`;
const extraRecord = (person, record) => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(record)},${q(record.slice(7))},1,${q(AT)});INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(record)},${q(person)},'letterboxd',${q(AT)},${q(AT)});`;
const film = (id, original) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(original)},${q(AT)});`;
const claim = (id, scheme, value, trusted = 1, conflicting = 0) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`;
const title = (id, value, status = 'provisional', authority = 'automatic', source = 'wikidata') => `INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(id)},'localization',${q(status)},${q(source)},'1','{}',${q(value)},${q(authority)},${q(AT)});`;
const metadata = id => `INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES (${q(id)},1,2000,'[]','{}',${q(AT)});`;
const state = (id, status, part = 'core') => `INSERT OR REPLACE INTO catalog_enrichment_state (film_id,part,source,status,due_since,updated_at) VALUES (${q(id)},${q(part)},'tmdb',${q(status)},${q(AT)},${q(AT)});`;
const simple = (key, value) => film('film:' + key, value) + claim('film:' + key, 'letterboxd', key) + metadata('film:' + key);
exec(file, [
  film('film:heat', 'Heat'), claim('film:heat', 'letterboxd', 'heat'), claim('film:heat', 'tmdb', '949'), title('film:heat', 'Жара'), metadata('film:heat'), state('film:heat', 'complete'),
  film('film:five', 'Five'), claim('film:five', 'tmdb', '5'), title('film:five', 'Пять', 'reviewed', 'owner', 'owner'),
  film('film:mess', 'Mess'), claim('film:mess', 'letterboxd', 'mess'), claim('film:mess', 'tmdb', '66', 0, 1), metadata('film:mess'), state('film:mess', 'needs_attention', 'credits'),
  film('film:held', 'Held'), claim('film:held', 'letterboxd', 'held'), claim('film:held', 'tmdb', '70'), title('film:held', 'Решено', 'reviewed', 'owner', 'owner'), metadata('film:held'),
  `INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('film:held','tmdb','Иначе','1','{}','r1',${q(AT)},${q(AT)});`,
  film('film:dual-a', 'Dual A'), claim('film:dual-a', 'letterboxd', 'dual', 0, 1), film('film:dual-b', 'Dual B'), claim('film:dual-b', 'letterboxd', 'dual', 0, 1),
  film('film:old', 'Old'), metadata('film:old'), claim('film:old', 'letterboxd', 'old'), claim('film:old', 'tmdb', '80'), title('film:old', 'Старый'),
  film('film:bare', 'Bare') + claim('film:bare', 'letterboxd', 'bare'),
  simple('verified', 'Verified'), simple('cached', 'Cached'), simple('fresh', 'Fresh'), title('film:fresh', 'Свежий'), simple('clash', 'Clash'), simple('reviewed', 'Reviewed'), title('film:reviewed', 'Разобран'),
  film('film:out', 'Outside'), title('film:out', 'Снаружи'),
  `INSERT INTO localization_conflict (id,entity_kind,entity_id,value,source,authority,reason,at) VALUES ('c1','film','film:bare','Голая','tmdb','automatic','unresolved',${q(AT)});`,
  film('film:gone', 'Gone'), `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:gone','film:out',${q(AT)});`,
  // A second role record of C: today two programme People, live one.
  extraRecord(C, CL),
  dimension(H, 'Исторический', 'reviewed', 'dictionary', 'dictionary'),
  aiName(EXTRA[3], 'Экстра Черновая'),
  personSource(EXTRA[0], 'wikidata', 'Экстра Словарная'),
  personSource(N, 'wikidata', 'Первое Имя'),
  extraRecord(N, 'person:actor/two-names-b'), personSource('person:actor/two-names-b', 'wikidata', 'Второе Имя'),
  credit(A, A, 'film:heat', 'actor'), credit(B, B, 'film:heat', 'actor', 1), credit(H, H, 'film:heat', 'actor', 2), credit(P, P, 'film:heat', 'actor', 3), credit(N, N, 'film:heat', 'actor', 4),
  credit(NEW, NEW, 'film:heat', 'actor', 5), credit(C, C, 'film:five', 'director'), credit(C, CL, 'film:five', 'actor'), credit(D, D, 'film:mess', 'actor'), credit(OUT, OUT, 'film:out', 'actor'),
  ...EXTRA.map((id, i) => credit(id, id, 'film:held', 'actor', i)),
  // B holds a rejected assertion of a key.
  `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES (${q(B)},${q(B)},'wikidata','Q1',0,1,'wikidata','credit',${q(AT)},'{}');`,
].join('\n'));
const MEMBERS = ['heat', 'tmdb_5', 'mess', 'held', 'dual', 'ghost', 'old', 'bare', 'verified', 'cached', 'fresh', 'clash', 'reviewed'];

// ---- TODAY's inputs of the same members: the programme document of the run and the owner reviews ----
const doc = (id, extra) => ({id, original: id, ...extra});
const synopsis = {metadataAt: AT, synopsis: 's'};
const role = (id, original, name = original, extra = {}) => ({id: id.slice(7), original, name, ...extra});
const body = {runId: 'run1', updatedAt: AT, films: [
  doc('heat', {tmdbId: '949', original: 'Heat', title: 'Heat EPG', aliases: ['Heat Alias'], ...synopsis, directors: [], actors: [role(A, 'Anna Owner'), role(B, 'Bora Held'), role(H, 'Hist Orical'),
    role(P, 'Prog Only', 'Прог Из Программы'), role(N, 'Two Names', 'Two Names', {nameConflicts: []}), role(GONE, 'Left Cast')]}),
  doc('tmdb_5', {tmdbId: '5', original: 'Five', ...synopsis, directors: [role(C, 'Carl Known')], actors: [role(CL, 'Carl Known')]}),
  doc('mess', {tmdbId: '66', original: 'Mess', ...synopsis, actors: [role(D, 'Dee Unnamed', 'Dee Unnamed', {nameConflicts: [{value: 'Ди', source: 'letterboxd', reason: 'name_conflict'}]})], directors: []}),
  // Today's programme record holds the first ten actors of a Film (parseFilm).
  doc('held', {tmdbId: '70', original: 'Held', ...synopsis, directors: [], actors: EXTRA.slice(0, 10).map((id, i) => role(id, 'Extra ' + i, i === 1 ? 'Экстра Из Программы' : 'Extra ' + i))}),
  doc('dual', {tmdbId: '71', original: 'Dual', ...synopsis}),
  doc('ghost', {original: 'Ghost'}),
  doc('old', {tmdbId: '80', original: 'Old', metadataAt: '2020-01-01T00:00:00.000Z'}),
  doc('bare', {original: 'Bare', ...synopsis}),
  doc('verified', {original: 'Verified', titleRu: 'Проверено', titleStatus: 'verified', ...synopsis}),
  doc('cached', {original: 'Cached', titleRu: 'Из Кэша', titleStatus: 'provisional', ...synopsis}),
  doc('fresh', {original: 'Fresh', titleConflicts: [{value: 'Заменённый', source: 'dictionary', reason: 'unresolved'}], ...synopsis}),
  doc('clash', {original: 'Clash', titleConflicts: [{value: 'Из Программы', source: 'dictionary', reason: 'unresolved'}], ...synopsis}),
  doc('reviewed', {original: 'Reviewed', ...synopsis}),
]};
// A review whose owner name differs from the live name: the shared rule keeps the displaced one as an `owner_kept` conflict and an alias. EXTRA[0] has an accepted name, EXTRA[1] only the programme one.
const ownerEntry = value => ({localization: {status: 'reviewed', value, provenance: {authority: 'owner'}}});
const reviews = {
  films: {
    // Applied (it has an alias): its conflicts replace the programme copy's ones. Not applied (conflicts only): today ignores it.
    fresh: {aliases: [{value: 'Fresh Alias', provenance: {added: 'alias'}}], localizationConflicts: []},
    cached: {localizationConflicts: [{value: 'Не Применён', source: 'wikidata', reason: 'owner_kept'}]},
    reviewed: {aliases: [{value: 'Owner Alias', provenance: {added: 'alias'}}], localizationConflicts: [{value: 'Спорно', source: 'wikidata', reason: 'owner_kept'}]}},
  people: {[EXTRA[0]]: ownerEntry('Экстра Владельца'), [EXTRA[1]]: ownerEntry('Другой Владельца'), [A]: {aliases: [{value: 'Anna Review Alias'}], localizationConflicts: [{value: 'Аня', source: 'wikidata', reason: 'owner_kept'}]}},
};
const entry = (kind, key, value) => `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES (${q(kind)},${q(key)},${q(JSON.stringify(value))},NULL,'unlinked',1);`;
exec(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run1','published',${q(AT)},'x',${q(AT)});`
  + MEMBERS.map((key, i) => `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run1','programme',${i},${q(key)});`).join('')
  + `INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('run1','programme',0,${q(JSON.stringify(body))});`
  + `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=1 WHERE id=1;`
  + Object.entries(reviews.films).map(([key, value]) => entry('film', key, value)).join('') + Object.entries(reviews.people).map(([key, value]) => entry('person', key, value)).join('')
  + `UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;`);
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
assert.deepEqual(programme.map(item => item.key), [...MEMBERS].sort(), 'every member stays a row, in stored-key order, whatever the page size');
assert.deepEqual(programme.filter(item => item.mapping !== 'mapped').map(item => [item.key, item.mapping]), [['dual', 'claim_conflict'], ['ghost', 'no_film']]);
const catalogue = (await all('film', 'all', 4)).map(item => item.filmId);
assert.ok(catalogue.includes('film:out') && !catalogue.includes('film:gone'), 'all catalogue has the Film outside the programme and no retired id');
assert.ok(!programme.some(item => item.filmId === 'film:out'));
const people = (await all('person', 'programme', 4)).map(item => item.personId);
assert.deepEqual(people, [A, B, C, D, H, N, NEW, P, ...EXTRA.slice(0, 10)].sort(), 'holders of the mapped Films\' directors and first ten actors; the eleventh actor, the outside and the departed Person are not');
assert.ok((await all('person', 'all', 5)).some(item => item.personId === OUT));
await rejects(Live.readAdminLivePopulation(env, {kind: 'film', limit: 501}), 'admin_live_invalid');
await rejects(Live.readAdminLiveFilms(env, Array.from({length: 501}, (_, i) => ({key: 'k' + i, filmId: null}))), 'admin_live_invalid');

// The set-based holder rule is what the shared per-Film selection answers at the programme actor cap, and the cap is parseFilm's.
const perFilm = new Set();
for (const item of programme.filter(item => item.filmId)) {
  const answer = await env.DB.prepare(FilmPersonAuthority.CANONICAL_CREDIT_SELECTION_SQL).bind(item.filmId, 200, item.filmId, FilmPersonAuthority.PROGRAMME_ACTOR_LIMIT).all();
  for (const row of answer.results) perFilm.add(row.person_id);
}
assert.deepEqual([...perFilm].sort(), people);
const cast = Array.from({length: 14}, (_, i) => ({name: 'Actor ' + i, sameAs: '/actor/a-' + i + '/'}));
const parsed = parseFilm(`<script type="application/ld+json">${JSON.stringify({name: 'X', director: cast.map(item => ({...item, sameAs: item.sameAs.replace('/actor/', '/director/')})), actor: cast})}</script>`, {});
assert.deepEqual([parsed.actors.length, parsed.directors.length], [FilmPersonAuthority.PROGRAMME_ACTOR_LIMIT, 14]);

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

// ---- the whole programme under one gate, and the same records page by page ----
const live = plain(await Live.readAdminLiveProgramme(env, {kind: 'film'}));
assert.deepEqual(live.unavailable, {});
const record = key => live.items.find(item => item.storedId === key);
assert.deepEqual(record('ghost'), {id: 'member:ghost', storedId: 'ghost', filmId: null, mapping: 'no_film', identity: {status: 'unresolved'}, preferred: null, originalTitle: 'Ghost', epgTitle: null, externalIds: [{scheme: 'letterboxd', value: 'ghost'}], aliases: []}, 'unmapped: typed, no link, nothing else claimed');
assert.equal(record('dual').mapping, 'claim_conflict', 'two owners');
assert.deepEqual(record('heat').title, {state: 'value', value: 'Жара', tier: 'automatic', source: 'wikidata'});
assert.deepEqual([record('mess').title.state, record('mess').preferred], ['absent', null], 'no title is no preferred value, as today');
assert.deepEqual([record('held').localizationConflicts, record('held').todayConflict], [[], false], 'a value an automatic source holds against the accepted title is no conflict (owner decision, ADR 0273 amendment 2)');
assert.deepEqual(record('reviewed').localizationConflicts.map(item => [item.value, item.origin]), [['Спорно', 'review']], 'a conflict stored in an owner review keeps feeding the queue');
assert.deepEqual([record('mess').metadata.failed, record('mess').metadata.enrichmentState, record('tmdb_5').metadata.enrichmentState], [true, true, false]);
const paged = plain(await Live.readAdminLiveFilms(env, programme, {runId: 'run1'}));
assert.deepEqual(paged.items, live.items);
const missing = plain(await Live.readAdminLiveFilms(env, [{key: 'x', filmId: 'film:nope'}, {key: 'y', filmId: 'film:gone'}]));
assert.deepEqual(missing.items.map(item => [item.state, item.to]), [['not_found', undefined], ['redirected', 'film:out']], 'a missing row and a retired id are typed, never an empty record');

assert.deepEqual(record('bare').localizationConflicts, [], 'a stored conflict of automatic sources does not enter');

// ---- TODAY'S projection of the same data ----
const gate = await CanonicalCatalogReader.catalogReaderGate(env);
const titles = plain(await CanonicalCatalogReader.catalogTitlesFromD1(env, body.films, gate));
const names = plain(await CanonicalCatalogReader.catalogPeopleFromD1(env, plain(adminProgrammePeople(body)), gate));
assert.equal(names[H.slice(7)], undefined, 'AIR-980: a dictionary-era row is no name in today\'s dictionary either');
const today = plain(adminProjection(body, titles, names, AT, {films: {...reviews.films, tmdb_5: ownerEntry('Пять'), held: ownerEntry('Решено')}, people: reviews.people}));

const members = (records, queue, key, unit) => records.filter(item => AdminQuery[unit === 'film' ? 'filmQueueCounts' : 'personQueueCounts']([item])[queue] === 1).map(key).sort();
const FILM_QUEUES = ['localization-missing', 'localization-provisional', 'localization-conflict', 'identity-unresolved', 'identity-ambiguous', 'identity-rejected', 'metadata-missing', 'metadata-stale', 'metadata-failed', 'external-id-conflict'];
const difference = (queues, before, after, key, unit) => Object.fromEntries(queues.map(queue => {
  const old = members(before, queue, key.before, unit), now = members(after, queue, key.after, unit);
  return [queue, {lost: old.filter(item => !now.includes(item)), gained: now.filter(item => !old.includes(item))}];
}).filter(([, value]) => value.lost.length || value.gained.length));
assert.deepEqual(today.films.map(item => item.storedId).sort(), live.items.map(item => item.storedId).sort(), 'parity of the Film population');

// EVERY INTENDED DIFFERENCE of the Film queues (ADR 0273 section 3). A queue or member that is not named here is identical.
assert.deepEqual(difference(FILM_QUEUES, today.films, live.items, {before: item => item.storedId, after: item => item.storedId}, 'film'), {
  // Unmapped members are not evaluated for a title (they are in identity-unresolved). A title only the programme copy holds (verified, built-in dictionary or cache) is gone: canonical facts decide.
  'localization-missing': {lost: ['dual', 'ghost'], gained: ['verified']},
  // A conflict only the programme copy holds (clash) is gone; a held automatic value (held) does not enter.
  'localization-conflict': {lost: ['clash'], gained: []},
  // Claims decide, not the programme's tmdbId.
  'identity-unresolved': {lost: [], gained: ['dual', 'mess']},
  // A film_metadata row is the test, not the programme copy's fetch stamp and synopsis.
  'metadata-missing': {lost: ['ghost'], gained: ['bare', 'tmdb_5']},
  // Removed by the Product Owner.
  'metadata-stale': {lost: ['old'], gained: []},
  // Revived from facts.
  'metadata-failed': {lost: [], gained: ['mess']},
  'external-id-conflict': {lost: [], gained: ['mess']},
});

const livePeople = plain(await Live.readAdminLiveProgramme(env, {kind: 'person', aliases: true}));
assert.deepEqual(livePeople.unavailable, {});
assert.deepEqual(plain(await Live.readAdminLivePeople(env, people, {aliases: true, runId: 'run1'})).items, livePeople.items);
const PERSON_QUEUES = ['localization-missing', 'localization-provisional', 'localization-conflict', 'external-id-conflict'];
const todayIds = today.people.map(item => 'person:' + item.roleId).sort();
// EVERY INTENDED DIFFERENCE of the programme People: canonical credits as they are now, one row per Person.
assert.deepEqual({lost: todayIds.filter(id => !people.includes(id)), gained: people.filter(id => !todayIds.includes(id))}, {
  // GONE left the canonical cast and the copy still shows it; CL is the second role record of C.
  lost: [CL, GONE].sort(),
  // NEW was credited after the copy was published.
  gained: [NEW],
});
const same = todayIds.filter(id => people.includes(id));
const shared = (records, key) => records.filter(item => same.includes(key(item)));
assert.deepEqual(difference(PERSON_QUEUES, shared(today.people, item => 'person:' + item.roleId), shared(livePeople.items, item => item.personId), {before: item => 'person:' + item.roleId, after: item => item.personId}, 'person'), {
  // A conflict only the programme copy holds (D) is gone; two automatic names of one tier (N) do not enter.
  'localization-conflict': {lost: [D], gained: []},
  // The key-conflict rule of the canonical Person card.
  'external-id-conflict': {lost: [], gained: [B]},
});
const liveOf = id => livePeople.items.find(item => item.personId === id), todayOf = id => today.people.find(item => 'person:' + item.roleId === id);
for (const id of same) assert.deepEqual([liveOf(id).preferred, liveOf(id).localization.status], [todayOf(id).preferred, todayOf(id).localization.status], 'preferred name and status as today: ' + id);
// The displaced name of an owner-reviewed Person stays a conflict and stays searchable.
for (const [id, displaced] of [[EXTRA[0], 'Экстра Словарная'], [EXTRA[1], 'Экстра Из Программы']]) {
  assert.deepEqual(liveOf(id).localizationConflicts.map(item => [item.value, item.reason, item.origin]), [[displaced, 'owner_kept', 'review']]);
  assert.ok(liveOf(id).aliases.some(alias => alias.value === displaced), 'searchable by ' + displaced);
  assert.ok(AdminQuery.personQueueCounts([todayOf(id)])['localization-conflict'] === 1 && todayOf(id).aliases.some(alias => alias.value === displaced), 'as today');
}
assert.deepEqual([record('cached').localizationConflicts, record('fresh').localizationConflicts, record('fresh').todayConflict], [[], [], false]);
assert.deepEqual([liveOf(H).localization.status, liveOf(P).preferred, liveOf(P).localization.status, liveOf(D).preferred], ['missing', 'Прог Из Программы', 'provisional', null]);
assert.deepEqual([liveOf(EXTRA[3]).preferred, liveOf(EXTRA[3]).localization.status], ['Экстра Черновая', 'provisional'], 'an accepted AI name stays provisional');

// ---- search inputs: everything today's queue search reads is in the live record ----
const fold = value => String(value ?? '').toLocaleLowerCase('und').trim();
const inputs = item => [item.preferred, item.originalTitle, item.epgTitle, item.original, ...(item.aliases || []).map(alias => alias.value), ...(item.externalIds || []).map(external => external.value)].filter(Boolean).map(fold);
const gaps = (before, after, key) => Object.fromEntries(before.map(item => { const found = after.find(other => key.after(other) === key.before(item)); return found ? [key.before(item), inputs(item).filter(value => !inputs(found).includes(value))] : null; }).filter(entry => entry && entry[1].length));
// No gap over the programme members: with the run's copy every input is kept. (All-catalogue records have no copy inputs.)
assert.deepEqual(gaps(today.films, live.items, {before: item => item.storedId, after: item => item.storedId}), {});
assert.deepEqual(gaps(today.people, livePeople.items, {before: item => 'person:' + item.roleId, after: item => item.personId}), {});

// ---- the live conflict queue adds nothing over today (held and automatic values stay out) ----
assert.deepEqual(plain(await Live.countAdminLiveConflictAdditions(env)), {
  films: {population: 13, today: 2, live: 1, added: 0, addedOnlyByHeld: 0},
  people: {population: 18, today: 4, live: 3, added: 0, addedOnlyByHeld: 0},
});
// The operator script runs the reader as a module, outside the bundle: the same counts through its read-only guard.
const operator = await import('../scripts/admin-live-conflict-count.mjs');
const offline = await import('../src/admin-live-reader.js');
assert.deepEqual(await offline.countAdminLiveConflictAdditions(operator.readOnly(env)), plain(await Live.countAdminLiveConflictAdditions(env)));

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

// ---- AsFNr3Zs: an old owner-review name never overrides the name saved on the Person card ----
exec(file, `UPDATE owner_review_entry SET payload_json=${q(JSON.stringify({...reviews.people[A], ...ownerEntry('Старая Запись')}))} WHERE kind='person' AND source_key=${q(A)};`);
const [carded] = plain(await Live.readAdminLivePeople(env, [A])).items;
assert.equal(carded.preferred, 'Анна Владельца');
assert.deepEqual([carded.name.value, carded.name.tier, carded.localization.value], ['Анна Владельца', 'owner', 'Анна Владельца']);
assert.ok(carded.aliases.some(alias => (alias.value ?? alias) === 'Anna Review Alias'), 'the stored review variants stay searchable');
// The programme route overlays the stored reviews first and paints the canonical cast after, so the card name is what GET /api/programme answers.
const route = {films: [{id: 'heat', actors: [{id: A.slice(7), name: 'Программное Имя'}], directors: []}]};
context.__data = route;context.__env = env;
context.__store = {contractVersion: 1, people: {['person:' + A.slice(7)]: ownerEntry('Старая Запись')}};
await vm.runInContext('(async()=>{overlaySurfacePeople(__data,__store);await applyEmbeddedCast(__env,__data);})()', context);
assert.equal(route.films[0].actors.find(person => person.id === A.slice(7)).name, 'Анна Владельца');
exec(file, `UPDATE owner_review_entry SET payload_json=${q(JSON.stringify(reviews.people[A]))} WHERE kind='person' AND source_key=${q(A)};`);

// ---- unreadable and held facts are typed, never zero ----
exec(file, 'ALTER TABLE catalog_enrichment_state RENAME TO catalog_enrichment_state_x;');
const partial = plain(await Live.readAdminLiveFilms(env, programme));
assert.deepEqual(partial.unavailable, {'metadata-failed': 'canonical_read_unavailable'});
assert.equal(partial.items.find(item => item.storedId === 'mess').metadata.failed, null);
exec(file, 'ALTER TABLE catalog_enrichment_state_x RENAME TO catalog_enrichment_state;');
const holderless = {DB: new Proxy(env.DB, {get(target, name) {
  const member = Reflect.get(target, name);
  if (typeof member !== 'function') return member;
  return (...args) => { if (name === 'prepare' && /AS director,CASE/.test(args[0])) throw new Error('boom'); return member.apply(target, args); };
}})};
const keyless = plain(await Live.readAdminLivePeople(holderless, [B]));
assert.deepEqual(Object.keys(keyless.unavailable), ['external-id-conflict']);
assert.equal(keyless.items[0].externalIds, null, 'unreadable key holders are null, never an empty list');
exec(file, "UPDATE owner_review_authority SET mode='r2' WHERE id=1;");
const unreviewed = plain(await Live.readAdminLiveProgramme(env, {kind: 'film'}));
assert.deepEqual(Object.keys(unreviewed.unavailable).sort(), ['localization-conflict', 'localization-missing', 'localization-provisional']);
assert.ok(unreviewed.items.every(item => item.localization === undefined));
await rejects(Live.countAdminLiveConflictAdditions(env), 'owner_review_unavailable');
assert.deepEqual(Object.keys(plain(await Live.readAdminLivePeople(env, [A])).unavailable).sort(), ['localization-conflict', 'localization-missing', 'localization-provisional']);
exec(file, "UPDATE owner_review_authority SET mode='d1' WHERE id=1;");
exec(file, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");
await rejects(Live.readAdminLivePopulation(env, {kind: 'person'}), 'person_authority_legacy');
await rejects(Live.readAdminLivePeople(env, [A]), 'person_authority_legacy');
exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1; UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
for (const attempt of [() => Live.readAdminLivePopulation(env, {kind: 'film'}), () => Live.readAdminLiveFilms(env, programme), () => Live.readAdminLivePeople(env, [A])]) await rejects(attempt(), 'film_person_held');
console.log('admin-live-reader: ok');
