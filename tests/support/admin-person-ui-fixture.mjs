// AIR-982 S5: the shared fixture of the Admin Person UI tests (and of the rendered QA): the REAL migration chain, the real S4 reader and routes (`src/admin/read.js` in a bare context, as
// tests/admin-person-routes.mjs loads them), and a small Person corpus that covers every typed state the UI renders: a merged Person (two records, one human) with an owner name, a retired id that redirects,
// a portrait with provenance, enrichment state, a 50-Film back-filmography with Films outside any programme, a name conflict, a key conflict, a Person with no name, a roleId bookmark, a block of Persons
// for cursor paging, and (via copies of the file) an unbuilt term index and a legacy authority mode. Offline scratch sqlite only: no Cloudflare, no provider, no network.
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {d1Standin} from '../d1-standin.mjs';
import {world, canonize, seedPerson, bulkPersons, ownerName, films, credit, exec, rows, reindex, merge, INDEX_DDL, AT, rev, writeEnv} from './person-search-fixture.mjs';
import * as Members from '../../src/canonical-person-membership.js';
import * as SearchReader from '../../src/person-search-reader.js';
import * as DetailRoute from '../../src/person-detail-route.js';
import * as FilmSearchReader from '../../src/film-search-reader.js';
import * as FilmDetailRoute from '../../src/film-detail-route.js';
import * as CanonicalReadModel from '../../src/canonical-read-model.js';
import * as FilmAggregateResolver from '../../src/film-aggregate-resolver.js';
import * as CanonicalPersonOwnerPreview from '../../src/canonical-person-owner-preview.js';
import {scoped, scopedImports} from '../../scripts/bundle-scope.mjs';

export const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', Y = 'person:tmdb_actor/191', H = 'person:actor/hong-gil-dong';
export const CA = 'person:tmdb_actor/500', CD = 'person:tmdb_director/500', K = 'person:tmdb_actor/804', N = 'person:actor/nameless-credit';
export const Z1 = 'person:tmdb_actor/801', Z2 = 'person:actor/zed-two', RET = 'person:tmdb_actor/803', ZA = 'person:tmdb_actor/810', ZB = 'person:actor/zed-split';
export const FILMS = Array.from({length: 50}, (_, i) => 'film:f/' + String(i).padStart(4, '0'));
export const PORTRAIT = 'https://image.tmdb.org/t/p/w500/clint.jpg';

export async function buildWorld() {
  const file = world();
  for (const [id, name] of [[TA, 'Clint Eastwood'], [TD, 'Clint Eastwood'], [Y, 'Yolkin Test'], [H, 'Hong Gil-dong'], [CA, 'Contested Person'], [CD, 'Contested Person'], [K, 'Key Conflict'], [N, 'Nameless Credit'], [Z1, 'Zed One'], [Z2, 'Zed One'], [RET, 'Retired Credit'], [ZA, 'Zed Split'], [ZB, 'Zed Split']]) await seedPerson(file, id, [name]);
  bulkPersons(file, Array.from({length: 60}, (_, i) => ['person:tmdb_actor/' + (900 + i), 'Page Person ' + String(i).padStart(2, '0')]));
  ownerName(file, TA, 'Клинт Иствуд');
  ownerName(file, H, 'Хон Гиль-дон');
  ownerName(file, CA, 'Спорный Первый', '2026-12-01T00:00:00.000Z');
  ownerName(file, CD, 'Спорный Второй', '2026-12-10T00:00:00.000Z');
  films(file, [...FILMS, 'film:r/gone', 'film:r/kept']);
  exec(file, `INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('${FILMS[0]}','localization','provisional','wikidata','p','{"sources":[]}','Первый фильм','automatic','${AT}');`);
  exec(file, [
    ...FILMS.slice(0, 40).map((film, i) => credit(TD, TD, film, 'director', 0) + (i % 2 ? credit(TD, TD, film, 'director', 1) : '')),
    ...FILMS.slice(10, 50).map(film => credit(TA, TA, film, 'actor')),
    ...FILMS.slice(0, 6).map(film => credit(Z1, Z1, film, 'actor')), credit(Y, Y, FILMS[3], 'actor'),
    credit(RET, RET, 'film:r/gone', 'actor'), credit(RET, RET, 'film:r/kept', 'actor'),
  ].join('\n'));
  exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');`);
  exec(file, [...FILMS.slice(0, 30).map(film => credit(ZA, ZA, film, 'actor')), ...FILMS.slice(20, 31).map(film => credit(ZB, ZB, film, 'director')), credit(ZA, ZA, 'film:tmdb:1', 'actor'), credit(ZB, ZB, 'film:tmdb:1', 'actor')].join('\n'));
  exec(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:r/gone','film:r/kept','${AT}');`);
  exec(file, `INSERT INTO watchlist_film (film_id,updated_at) VALUES ('${FILMS[2]}','${AT}');`);
  exec(file, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('${K}','${K}','wikidata','Q99',1,1,'tmdb','bridge','${AT}');`);
  exec(file, `INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,license,license_url,attribution,observed_at,updated_at) VALUES ('${TA}','${TA}','tmdb','present','${PORTRAIT}','CC-BY','https://example.test/license','Photo by T','${AT}','${AT}');`);
  exec(file, `INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,license,license_url,attribution,observed_at,updated_at) VALUES ('${Y}','${Y}','wikidata','unusable',NULL,'CC-BY-NC',NULL,NULL,'${AT}','${AT}');`);
  exec(file, `INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES ('${TA}','person','*','complete',NULL,'new','${AT}','${AT}'),('${TA}','name','wikidata','complete_with_gaps','no_ru_label','new','${AT}','${AT}'),('${TA}','portrait','tmdb','needs_attention','license_missing','new','${AT}','${AT}');`);
  await merge(file, [TA, TD]);
  const SURVIVOR = rows(file, `SELECT person_id FROM person_record WHERE record_id='${TA}'`)[0].person_id;
  const SOURCE = SURVIVOR === TA ? TD : TA;
  await merge(file, [CA, CD]);
  const CSURV = rows(file, `SELECT person_id FROM person_record WHERE record_id='${CA}'`)[0].person_id;
  await Members.mergePersons(writeEnv(file), {mergeId: 'm:' + [ZA, ZB].join('+'), personIds: [ZA, ZB], expectedRevisions: {[ZA]: rev(file, ZA), [ZB]: rev(file, ZB)}, basis: 'co_credit', evidence: {films: ['film:tmdb:1'], names: ['zed split']}, at: AT});
  const ZSURV = rows(file, `SELECT person_id FROM person_record WHERE record_id='${ZA}'`)[0].person_id;
  canonize(file);
  exec(file, INDEX_DDL);
  const people = [SURVIVOR, CSURV, ZSURV, Y, H, K, N, Z1, Z2, RET, ...Array.from({length: 60}, (_, i) => 'person:tmdb_actor/' + (900 + i))];
  await reindex(file, people);
  exec(file, "INSERT INTO person_search_state (id,state) VALUES (1,'open')");
  return {file, SURVIVOR, SOURCE, CSURV, ZSURV};
}

// A copy of the world with the term index absent, and one with the legacy authority mode (the two typed states that are not data).
export function variant(file, name, sqlText) {
  const copy = file.replace(/\.sqlite$/, '-' + name + '.sqlite');
  fs.copyFileSync(file, copy);
  if (sqlText) exec(copy, sqlText);
  return copy;
}

// The Admin read route over one database file, with the same counters as the route tests: snapshot reads, network, statements.
export function adminRoute(file, options = {}) {
  const counters = {snapshot: 0, fetch: 0, statements: [], written: 0};
  const stats = {read: 0, written: 0};
  const context = vm.createContext({
    Response, Request, Headers, URL, URLSearchParams, Date, Intl, Map, Set, JSON, Promise, Object, Array, Number, String, Error, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, console,
    json: (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}}),
    PersonSearchReader: SearchReader, PersonDetailRoute: DetailRoute, CanonicalPersonOwnerPreview, FilmSearchReader, FilmDetailRoute, CanonicalReadModel, FilmAggregateResolver,
    fetch: () => { counters.fetch += 1; throw new Error('network must not be touched'); },
  });
  // `options.programme`: the snapshot routes (queues, `people/<id>`) read a projection of this programme by the real query library instead of the refusing stub.
  if (options.programme) {
    for (const source of ['src/domain/film-person.js', 'src/domain/person-name-review.js']) vm.runInContext(fs.readFileSync(source, 'utf8'), context);
    vm.runInContext(scoped('src/domain/film-search.js', 'FilmSearch') + '\n' + scopedImports('src/domain/admin-query.js', 'AdminQuery', 'const {normalizeFilmSearchText:fold}=FilmSearch;'), context);
  }
  vm.runInContext(fs.readFileSync(JSON.parse(process.env.PERSONPAGE_SOURCE_MAP || '{}')['src/admin/read.js'] ?? 'src/admin/read.js', 'utf8'), context);
  context.__count = () => { counters.snapshot += 1; };
  vm.runInContext('adminLoadSnapshot=async()=>{__count();throw new Error("snapshot stub")}', context);
  if (options.programme) {
    context.__programme = options.programme;
    vm.runInContext('adminLoadSnapshot=async()=>({records:adminProjection(__programme,{},{},"' + AT + '",null),tuple:{programmeRunId:"r",generationEtag:"g",programmeEtag:"p",titlesVersion:null,peopleVersion:null,reviewsVersion:null},info:{},filmPersonGate:null})', context);
  }
  const bucket = new Proxy({}, {get() { throw new Error('object storage must not be touched'); }});
  const env = () => ({DB: d1Standin(file, {rowStats: stats, onQuery: text => { counters.statements.push(text); }, ...(options.standin || {})}), BUCKET: bucket});
  const route = vm.runInContext('adminReadRoute', context);
  const handle = async (input, init = {}) => {
    const url = new URL(String(input), 'https://admin.test');
    const response = await route(new Request(url, {method: init.method || 'GET'}), env(), url);
    return response;
  };
  return {handle, counters, stats, merge: ids => merge(file, ids), env, route, rev: id => rev(file, id), writeEnv: () => writeEnv(file), Members};
}
