import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-982 S4 (ADR 0270 decision 5): the Admin Person DETAIL and paginated FILMOGRAPHY contracts over the S7 canonical Person reader, on the REAL migration chain. NO term index is installed in this world: detail and
// filmography must work without it (they use person_record, person_redirect and the S7 reader). Offline scratch sqlite only: no provider, no network, no write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {world, canonize, seedPerson, bulkPersons, ownerName, films, credit, exec, rows, merge, counting, plain, AT, q, rev, writeEnv} from './support/person-search-fixture.mjs';
import * as Members from '../src/canonical-person-membership.js';
import * as Route from '../src/person-detail-route.js';

globalThis.fetch = () => { throw new Error('network is forbidden for the Person routes'); };
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', Y = 'person:tmdb_actor/191', AA = 'person:tmdb_actor/600', AD = 'person:tmdb_director/600', CA = 'person:tmdb_actor/500', CD = 'person:tmdb_director/500';
const ZA = 'person:tmdb_actor/810', ZB = 'person:actor/zed-split';
const Z1 = 'person:tmdb_actor/801', Z2 = 'person:actor/zed-two', RET = 'person:tmdb_actor/803', K = 'person:tmdb_actor/804';
const FILMS = Array.from({length: 50}, (_, i) => 'film:f/' + String(i).padStart(4, '0'));
const file = world();
for (const [id, name] of [[TA, 'Clint Eastwood'], [TD, 'Clint Eastwood'], [Y, 'Yolkin Test'], [AA, 'Split Human'], [AD, 'Split Human'], [CA, 'Contested Person'], [CD, 'Contested Person'], [Z1, 'Zed One'], [Z2, 'Zed One'], [RET, 'Retired Credit'], [K, 'Key Conflict'], [ZA, 'Zed Split'], [ZB, 'Zed Split']]) await seedPerson(file, id, [name]);
ownerName(file, TA, 'Клинт Иствуд');
ownerName(file, CA, 'Спорный Первый', '2026-12-01T00:00:00.000Z');
ownerName(file, CD, 'Спорный Второй', '2026-12-10T00:00:00.000Z');
films(file, [...FILMS, 'film:r/gone', 'film:r/kept']);
exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');`);
exec(file, `INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('${FILMS[0]}','localization','provisional','wikidata','p','{"sources":[]}','Первый фильм','automatic','${AT}');`);
exec(file, [
  ...FILMS.slice(0, 40).map((film, i) => credit(TD, TD, film, 'director', 0) + (i % 2 ? credit(TD, TD, film, 'director', 1) : '')),
  ...FILMS.slice(10, 50).map(film => credit(TA, TA, film, 'actor')),
  credit(Z1, Z1, FILMS[0], 'actor'), credit(Z1, Z1, FILMS[1], 'actor'), credit(Z1, Z1, FILMS[2], 'actor'), credit(Z1, Z1, FILMS[3], 'actor'), credit(Z2, Z2, FILMS[4], 'actor'), credit(Z2, Z2, FILMS[5], 'actor'), credit(Z1, Z1, 'film:tmdb:1', 'actor'), credit(Z2, Z2, 'film:tmdb:1', 'actor'),
  ...FILMS.slice(0, 25).map(film => credit(ZA, ZA, film, 'actor')), ...FILMS.slice(20, 31).map(film => credit(ZB, ZB, film, 'director')),
  credit(ZA, ZA, 'film:tmdb:1', 'actor'), credit(ZB, ZB, 'film:tmdb:1', 'actor'),
  credit(RET, RET, 'film:r/gone', 'actor'), credit(RET, RET, 'film:r/kept', 'actor'),
].join('\n'));
exec(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:r/gone','film:r/kept','${AT}');`);
// the retired Film must exist as a row for the FK; the shadow credit can still name it (ADR 0270 decision 5)
exec(file, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('${K}','${K}','wikidata','Q99',1,1,'tmdb','bridge','${AT}');`);
exec(file, `INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,license,license_url,attribution,observed_at,updated_at) VALUES ('${TA}','${TA}','tmdb','present','/p/clint.jpg','CC-BY','https://example.test/l','Photo by T','${AT}','${AT}');`);
exec(file, `INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES ('${TA}','person','*','complete',NULL,'new','${AT}','${AT}'),('${TA}','name','wikidata','complete_with_gaps','no_ru_label','new','${AT}','${AT}'),('${TA}','portrait','tmdb','needs_attention','license_missing','new','${AT}','${AT}');`);
await merge(file, [TA, TD]);
const SURVIVOR = rows(file, `SELECT person_id FROM person_record WHERE record_id='${TA}'`)[0].person_id;
const SOURCE = SURVIVOR === TA ? TD : TA;
await merge(file, [CA, CD]);
const CSURV = rows(file, `SELECT person_id FROM person_record WHERE record_id='${CA}'`)[0].person_id;
await Members.mergePersons(writeEnv(file), {mergeId: 'm:' + [ZA, ZB].join('+'), personIds: [ZA, ZB], expectedRevisions: {[ZA]: rev(file, ZA), [ZB]: rev(file, ZB)}, basis: 'co_credit', evidence: {films: ['film:tmdb:1'], names: ['zed split']}, at: AT});
const ZSURV = rows(file, `SELECT person_id FROM person_record WHERE record_id='${ZA}'`)[0].person_id;
canonize(file);
const seg = id => encodeURIComponent(id);
const detail = (env, id, deps = {}) => Route.personDetailVerdict(env, id.startsWith('%') ? id : seg(id), {requireCanonical: true, ...deps});
const film = (env, id, params = {}, deps = {}) => Route.personFilmographyResponse(env, seg(id), new URLSearchParams(params), {requireCanonical: true, ...deps});
const {env, seen, stats} = counting(file);

// ---- detail: found, redirected, absent, ambiguous, conflict, invalid; no index installed ----
{
  const body = await detail(env, SURVIVOR);
  assert.equal(body.contract, 'admin-person-detail/1');
  assert.equal(body.verdict, 'found');
  assert.equal(body.apiStatus, 200);
  assert.equal(body.personId, SURVIVOR);
  assert.equal(body.person.name.value, 'Клинт Иствуд');
  assert.equal(body.person.name.status, 'owner');
  assert.equal(body.person.name.tier, 'owner');
  assert.equal(body.person.nameState, 'resolved');
  assert.deepEqual(plain(body.person.roles), ['director', 'actor']);
  assert.deepEqual(plain(body.person.records).map(record => record.recordId).sort(), [TA, TD].sort(), 'both records of one human, one Person');
  assert.deepEqual(plain(body.person.formerIds), [SOURCE], 'the retired id is a former id of the survivor');
  assert.ok(body.person.aliases.some(alias => alias.value === 'Clint Eastwood'));
  assert.equal(body.person.externalIds[0].effective, true);
  assert.equal(body.person.adminFilmographyPath, '/api/admin/person-id/' + encodeURIComponent(SURVIVOR) + '/filmography');
  assert.deepEqual(plain(body.portrait), {reference: '/p/clint.jpg', source: 'tmdb', license: 'CC-BY', attribution: 'Photo by T', licenseUrl: 'https://example.test/l', status: 'present', recordId: TA}, 'portrait status with provenance and license');
  assert.equal(body.enrichment.state, 'read');
  assert.deepEqual(plain(body.enrichment.name).map(row => [row.source, row.status, row.reason]), [['wikidata', 'complete_with_gaps', 'no_ru_label']]);
  assert.deepEqual(plain(body.enrichment.portrait).map(row => [row.source, row.status, row.reason]), [['tmdb', 'needs_attention', 'license_missing']]);
  assert.deepEqual(plain(body.conflicts), {name: null, keys: []});
  assert.equal(body.authority.mode, 'canonical');
  const viaKey = await detail(env, 'tmdb_person:190');
  assert.equal(viaKey.verdict, 'found');
  assert.equal(viaKey.personId, SURVIVOR);
  const viaRecord = await detail(env, SURVIVOR === TA ? TD : TA);
  assert.equal(viaRecord.verdict, 'redirected', 'the retired id resolves to the survivor');
  assert.equal(viaRecord.redirectedFrom, SOURCE);
  assert.equal(viaRecord.personId, SURVIVOR);
  assert.equal(viaRecord.apiStatus, 200);
  const absent = await detail(env, 'person:tmdb_actor/424242');
  assert.deepEqual([absent.verdict, absent.apiStatus, absent.reason], ['absent', 404, 'no_person_for_input']);
  assert.equal((await detail(env, 'tmdb_person:999999')).verdict, 'absent');
  const ambiguous = await detail(env, 'tmdb_person:600');
  assert.deepEqual([ambiguous.verdict, ambiguous.apiStatus], ['ambiguous', 409]);
  assert.equal(JSON.stringify(ambiguous).includes(AA) || JSON.stringify(ambiguous).includes(AD), false, 'no competing id');
  const conflict = await detail(env, CSURV);
  assert.equal(conflict.verdict, 'conflict');
  assert.equal(conflict.apiStatus, 200, 'a conflict is shown, the Person is present');
  assert.equal(conflict.person.nameState, 'owner_name_conflict');
  assert.equal(conflict.conflicts.name.signal, 'owner_name_conflict');
  assert.deepEqual(plain(conflict.conflicts.name.candidates).map(entry => entry.value), ['Спорный Первый'], 'nothing is elected beyond the S7 rule');
  const keyConflict = await detail(env, K);
  assert.equal(keyConflict.verdict, 'conflict');
  assert.deepEqual(plain(keyConflict.conflicts.keys).map(entry => [entry.scheme, entry.value, entry.conflictingAssertions]), [['wikidata', 'Q99', 1]]);
  const missing = await detail(env, AA);
  assert.equal(missing.person.nameState, 'name_missing');
  assert.deepEqual(plain(missing.person.nameFallback), {value: 'Split Human', label: 'original_name'});
  for (const bad of ['Clint', '%E0%A4%A', 'a%2Fb', 'tmdb_person:0', '', 'x'.repeat(1100)]) {
    const answer = await Route.personDetailVerdict(env, bad, {requireCanonical: true});
    assert.deepEqual([answer.verdict, answer.apiStatus], ['invalid', 400], JSON.stringify(bad));
  }
  assert.equal(stats.written, 0, 'a GET writes nothing');
  assert.ok(seen.statements.every(statement => /^\s*(SELECT|WITH)/i.test(statement)), 'reads only');
  assert.equal(seen.statements.some(statement => /person_search_/.test(statement)), false, 'detail never touches the term index');
}

// ---- detail: mode and gate branches, enrichment schema absent ----
{
  const legacy = file.replace(/\.sqlite$/, '-legacy.sqlite');
  fs.copyFileSync(file, legacy);
  exec(legacy, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");
  const refused = await detail(counting(legacy).env, SURVIVOR);
  assert.deepEqual([refused.verdict, refused.apiStatus, refused.reason], ['unavailable', 503, 'person_authority_legacy'], 'Admin branches on the mode: no programme fallback');
  assert.equal((await film(counting(legacy).env, SURVIVOR)).reason, 'person_authority_legacy');
  assert.equal((await Route.personDetailVerdict(counting(legacy).env, seg(SURVIVOR), {requireCanonical: false})).verdict, 'found', 'the reader reports the mode, the route enforces it');
  const held = file.replace(/\.sqlite$/, '-held.sqlite');
  fs.copyFileSync(file, held);
  exec(held, "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
  assert.equal((await detail(counting(held).env, SURVIVOR)).reason, 'film_person_held');
  const empty = file.replace(/\.sqlite$/, '-empty.sqlite');
  fs.writeFileSync(empty, '');
  assert.equal((await detail({DB: d1Standin(empty)}, SURVIVOR)).reason, 'canonical_person_schema');
  const noEnrichment = file.replace(/\.sqlite$/, '-noenr.sqlite');
  fs.copyFileSync(file, noEnrichment);
  const stripped = {DB: d1Standin(noEnrichment, {rewrite: text => text.replace(/person_enrichment_state/g, 'person_enrichment_state_missing')})};
  const body = await detail(stripped, SURVIVOR);
  assert.equal(body.verdict, 'found', 'a missing enrichment schema never fails the Person');
  assert.deepEqual(plain(body.enrichment), {state: 'unavailable', reason: 'enrichment_schema_absent'});
}

// ---- filmography: distinct Films, every role, stable keyset cursor, links, no programme ----
{
  const all = [];
  let cursor = null, pages = 0;
  do {
    const page = await film(env, SURVIVOR, {limit: '7', ...(cursor ? {cursor} : {})});
    assert.equal(page.contract, 'admin-person-filmography/1');
    assert.equal(page.verdict, 'found');
    all.push(...page.films);
    cursor = page.next || null;
    pages += 1;
    assert.equal(page.complete, !cursor, 'complete is true only on the last page');
    assert.ok(pages < 30);
  } while (cursor);
  assert.deepEqual(all.map(item => item.filmId), FILMS, 'every distinct Film once, in film-id order: directed (0-39) and acted (10-49), duplicates collapsed');
  assert.deepEqual(plain(all[0].roles), ['director']);
  assert.deepEqual(plain(all[20].roles), ['director', 'actor'], 'a Film with both roles is ONE row with every role');
  assert.deepEqual(plain(all[45].roles), ['actor']);
  assert.equal(all[0].title.value, 'Первый фильм');
  assert.equal(all[0].titleState, 'resolved');
  assert.equal(all[1].titleState, 'title_missing');
  assert.deepEqual(plain(all[1].titleFallback), {value: 'Original ' + FILMS[1], label: 'original_title'});
  assert.equal(all[0].adminPath, '/api/admin/film-id/' + encodeURIComponent(FILMS[0]), 'a link to the canonical Film');
  assert.equal(all[0].inWatchlist, false);
  assert.equal(all.every(item => item.readable), true, 'Films with no EPG programme are listed like any other');
  assert.equal(pages, 8);
  // the role filter decides inclusion only: every role of an included Film is still shown
  const actors = [];
  cursor = null;
  do { const page = await film(env, SURVIVOR, {role: 'actor', limit: '50', ...(cursor ? {cursor} : {})}); actors.push(...page.films); cursor = page.next || null; } while (cursor);
  assert.deepEqual(actors.map(item => item.filmId), FILMS.slice(10));
  assert.deepEqual(plain(actors[0].roles), ['director', 'actor']);
  for (const [params, reason] of [[{limit: '0'}, 'invalid_limit'], [{limit: '51'}, 'invalid_limit'], [{limit: 'x'}, 'invalid_limit'], [{role: 'writer'}, 'invalid_role'], [{cursor: 'x'.repeat(2001)}, 'invalid_cursor']]) {
    const answer = await film(env, SURVIVOR, params);
    assert.deepEqual([answer.verdict, answer.reason, answer.apiStatus], ['invalid', reason, 400], JSON.stringify(params));
  }
  const badCursor = await film(env, SURVIVOR, {cursor: 'garbage'});
  assert.deepEqual([badCursor.verdict, badCursor.reason], ['invalid', 'person_cursor_invalid']);
  assert.equal((await film(env, 'person:tmdb_actor/424242')).verdict, 'absent');
  assert.equal((await film(env, 'tmdb_person:600')).verdict, 'ambiguous');
  assert.equal(stats.written, 0);
  assert.equal(seen.statements.some(statement => /person_search_/.test(statement)), false);
}

// ---- filmography: redirects, merges and splits between requests are typed, never mixed or empty ----
{
  const work = file.replace(/\.sqlite$/, '-walk.sqlite');
  fs.copyFileSync(file, work);
  const walkEnv = counting(work);
  // a redirect: walking through the RETIRED id is reported as `redirected` on every page and stays one consistent walk
  const first = await film(walkEnv.env, SOURCE, {limit: '20'});
  assert.equal(first.verdict, 'redirected');
  assert.equal(first.redirectedFrom, SOURCE);
  assert.equal(first.personId, SURVIVOR);
  const second = await film(walkEnv.env, SOURCE, {limit: '20', cursor: first.next});
  assert.equal(second.verdict, 'redirected');
  assert.equal(second.films[0].filmId, FILMS[20], 'the redirected walk continues where it stopped');
  // a SPLIT between two requests (the survivor loses a record): the cursor meets another membership digest
  const page = await film(walkEnv.env, ZSURV, {limit: '10'});
  assert.ok(page.next);
  const split = await Members.splitPerson(writeEnv(work), {splitId: 's:walk', personId: ZSURV, expectedRevision: rev(work, ZSURV), separate: [ZB], reverts: 'm:' + [ZA, ZB].join('+'), basis: 'split', at: AT});
  assert.ok(split);
  const stale = await film(walkEnv.env, ZSURV, {limit: '10', cursor: page.next});
  assert.deepEqual([stale.verdict, stale.reason, stale.apiStatus], ['unavailable', 'person_cursor_stale', 503], 'a Person split into two between requests is a stale cursor, never a mixed page and never an empty complete list');
  assert.equal(stale.films, undefined);
  assert.equal(stale.complete, undefined);
  const again = await film(walkEnv.env, ZSURV, {limit: '10'});
  assert.equal(again.verdict, 'found', 'a fresh walk over the new membership works');
  // a MERGE between two requests
  const mergeWalk = file.replace(/\.sqlite$/, '-merge.sqlite');
  fs.copyFileSync(file, mergeWalk);
  const mergeEnv = counting(mergeWalk);
  const one = await film(mergeEnv.env, Z1, {limit: '2'});
  assert.equal(one.verdict, 'found');
  assert.ok(one.next);
  await Members.mergePersons(writeEnv(mergeWalk), {mergeId: 'm:z', personIds: [Z1, Z2], expectedRevisions: {[Z1]: rev(mergeWalk, Z1), [Z2]: rev(mergeWalk, Z2)}, basis: 'co_credit', evidence: {films: ['film:tmdb:1'], names: ['zed one']}, at: AT});
  const afterMerge = await film(mergeEnv.env, Z1, {limit: '2', cursor: one.next});
  assert.deepEqual([afterMerge.verdict, afterMerge.reason], ['unavailable', 'person_cursor_stale'], 'a merge between requests is a stale cursor');
  assert.equal(afterMerge.films, undefined);
  // a cursor of another Person is not a continuation of this one
  const foreign = await film(walkEnv.env, Y, {limit: '2', cursor: page.next});
  assert.notEqual(foreign.verdict, 'found');
  // a credit that names a retired Film makes the page typed unavailable, and GET never repairs
  const retired = await film(env, RET);
  assert.deepEqual([retired.verdict, retired.reason, retired.filmId, retired.redirectedTo], ['unavailable', 'person_filmography_noncanonical', 'film:r/gone', 'film:r/kept']);
  assert.equal(retired.films, undefined, 'no page of a half-repaired list');
  assert.equal(rows(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='film:r/gone'`)[0].n, 1, 'the credit is still there: GET repairs nothing');
  assert.equal(stats.written, 0);
}
console.log('person-detail-route: ok');
