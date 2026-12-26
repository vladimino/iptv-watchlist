// AIR-809 (ADR 0243 S5a): the DARK Film search reader (src/film-search-reader.js) on the REAL migrations 0001..0060 and the REAL S1/S2 modules, offline scratch sqlite only.
// Nothing here touches production, R2, TMDB, a route or a flag. The identity read, the title resolver and the authority gate are injected stand-ins (the reader owns none of them);
// one block wires the real defaults over an opened Film/Person marker. Offline evidence is NOT a D1 performance claim: it proves order, completeness, the plans on the real schema
// and the logical page work (statement, row and request counts).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Search from '../src/domain/film-search.js';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';
import * as ReadModel from '../src/canonical-read-model.js';
import * as TitlePolicy from '../src/film-title-policy.js';
import * as Projection from '../src/film-localization-projection.js';
import * as LocalizationSources from '../src/localization-sources.js';

const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const lit = value => value == null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + String(value).replace(/'/g, "''") + "'";
const inline = ({sql: text, params}) => { let i = 0; return text.replace(/\?/g, () => lit(params[i++])); };
const T = '2026-12-05T00:00:00.000Z';
const cmp = Reader.compareFilmSearchText;

// ---- the corpus: skewed on purpose (a dense word, a rare word, cross-tier names, same-name traps, unnamed Films, stale index rows) -------------------------------
const films = new Map();
const add = (id, f) => films.set(id, {displayTitle: null, originalTitle: null, aliases: [], indexOnlyAliases: [], year: null, runtime: null, genres: null, watch: false, conflict: false, ...f});
const pad = (n, w = 3) => String(n).padStart(w, '0');
for (let i = 0; i < 300; i += 1) add('film:n' + pad(i), {displayTitle: `Ночь номер ${i}`, originalTitle: `Night number ${i}`, aliases: i % 7 === 0 ? [`Night shift ${i}`] : [], year: 1950 + (i % 70), runtime: 80 + (i % 60), genres: i % 3 ? ['Drama'] : ['Horror', 'Drama'], watch: i % 25 === 0});
for (let i = 0; i < 120; i += 1) add('film:d' + pad(i), {displayTitle: `День ${i} в городе`, originalTitle: `Day ${i} in the city`, year: 1980 + (i % 40), runtime: 90 + (i % 30), genres: ['Comedy'], watch: i % 40 === 0});
for (let i = 0; i < 6; i += 1) add('film:z' + pad(i, 2), {displayTitle: i % 2 ? 'Зефирин ' + i : 'Zephyrine ' + i, originalTitle: 'Zephyrine', aliases: i === 3 ? ['Zephyrine Blues'] : [], year: 2001 + i, runtime: 100, genres: ['Music']});
for (let i = 0; i < 5; i += 1) add('film:q' + pad(i, 2), {displayTitle: `Highway 300 part ${i}`});
for (let i = 0; i < 12; i += 1) add('film:e' + pad(i, 2), {displayTitle: 'Echo', originalTitle: i % 3 ? null : 'Echo Chamber ' + i});
add('film:t6', {displayTitle: 'Fog Bank', aliases: ['Dense fog']});
add('film:t1', {displayTitle: 'Fog'});
add('film:t2', {displayTitle: 'Fog City'});
add('film:t3', {displayTitle: 'The Fog'});
add('film:t4', {displayTitle: 'Dense fog bank'});
add('film:t5', {displayTitle: 'Mist', aliases: ['Fog', 'The Fog Bank']});
add('film:s1', {displayTitle: 'Red', aliases: ['Blue']});
add('film:s2', {displayTitle: 'Red Blue'});
add('film:s3', {displayTitle: 'Red', originalTitle: 'Blue Sky'});
add('film:dup', {displayTitle: 'Dup Name', originalTitle: 'dup name', aliases: ['DUP NAME', 'Dup-Name']});
add('film:m1', {originalTitle: 'Only Original Fog'});
add('film:c1', {conflict: true, originalTitle: 'Conflict Original', aliases: ['Conflict Fog Alias']});
add('film:u1', {});
add('film:u2', {});
add('film:a1', {aliases: ['Alias Only Fog']});
add('film:x1', {displayTitle: '𝒜𝒷cd Fog'});
add('film:sh1', {displayTitle: 'A B C'});
add('film:sh2', {displayTitle: 'AB'});
add('film:sh3', {displayTitle: 'Ab cd'});
add('film:st1', {displayTitle: 'Staleish', indexOnlyAliases: ['Stale Qwerty']});
add('film:Zcase', {displayTitle: 'Zebra Fog', year: 1999, runtime: 95, genres: ['Drama'], watch: true});
for (const [id, film] of films) { film.indexTitle = film.conflict ? null : film.displayTitle; film.rows = Index.buildFilmSearchRows({filmId: id, displayTitle: film.indexTitle, originalTitle: film.originalTitle, aliases: [...film.aliases, ...film.indexOnlyAliases]}); }

const file = migrated(60);
let script = '';
for (const [id, film] of films) {
  script += `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${lit(id)},1,${lit(film.originalTitle)},'${T}');\n`;
  for (const alias of film.aliases) script += `INSERT INTO film_alias (film_id,kind,value) VALUES (${lit(id)},'alias',${lit(alias)});\n`;
  if (film.year != null || film.genres) script += `INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES (${lit(id)},1,${lit(film.year)},${lit(film.runtime)},NULL,${lit('https://p.example/' + id + '.jpg')},NULL,${lit(JSON.stringify(film.genres || []))},NULL,'{}',NULL,NULL,'${T}');\n`;
  if (film.watch) script += `INSERT INTO watchlist_film (film_id,updated_at) VALUES (${lit(id)},'${T}');\n`;
  for (const statement of Index.planFilmSearchReplace(film.rows)) script += inline(statement) + ';\n';
}
script += `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:t1','letterboxd_slug','fog',0,0,NULL),('film:t3','letterboxd_slug','fog',0,0,NULL),('film:z00','tmdb','603',1,0,NULL);\n`;
exec(file, script);

// ---- stand-ins and counters -------------------------------------------------------------------------------------------------------------------------------------------------
const seen = [];
const standin = d1Standin(file, {onQuery: text => { seen.push(text); }, onBatch: statements => { seen.push(...statements.map(item => item.text)); }});
const env = {DB: standin};
let generation = 7, authorityState = 'open';
const calls = {identity: [], titles: 0};
const IDENTITY = {
  tmdb_603: {verdict: 'found', filmId: 'film:z00', http: 200},
  tmdb_604: {verdict: 'redirected', filmId: 'film:z01', redirectedFrom: 'film:old', http: 200},
  tmdb_700: {verdict: 'retired', reason: 'tmdb_retired', http: 410},
  tmdb_701: {verdict: 'conflict', reason: 'identity_conflict', http: 409, competing: ['film:a', 'film:b']},
  tmdb_702: {verdict: 'unverified', reason: 'untrusted_only', http: 409},
  tmdb_703: {verdict: 'unavailable', reason: 'film_person_held', http: 503},
  'film:t2': {verdict: 'found', filmId: 'film:t2', http: 200},
  'film:gone': {verdict: 'absent', reason: 'no_such_film', http: 404},
  tmdb_300: {verdict: 'found', filmId: 'film:z300', http: 200},
};
const titleOf = id => {
  const film = films.get(id);
  if (!film) return null;
  if (film.conflict) return {value: null, tier: 'owner_conflict', source: null, held: [], rejected: [], ownerConflict: [{value: 'Конфликт А'}, {value: 'Конфликт Б'}]};
  if (film.displayTitle) return {value: film.displayTitle, tier: 'automatic', source: 'tmdb', held: [], rejected: []};
  return {value: null, tier: 'none', source: null, held: [], rejected: []};
};
let tick = 0;
const deps = (extra = {}) => ({
  authority: async () => ({state: authorityState, generation}),
  identity: async input => { calls.identity.push(input); const answer = IDENTITY[input]; return answer ? {...answer} : {verdict: 'absent', reason: 'no_such_id', http: 404}; },
  displayTitles: async ids => { calls.titles += 1; return {titles: new Map(ids.map(id => [id, titleOf(id)])), resolverVersion: 'stub-1'}; },
  now: () => (tick += 3),
  ...extra,
});
const run = (input, extra) => Reader.searchFilms(env, input, deps(extra));
const code = async promise => { try { await promise; return null; } catch (error) { return error instanceof Reader.FilmSearchError ? `${error.http}:${error.code}:${error.reason}` : 'other:' + error.message; } };

// ---- the brute-force oracle (S1 semantics + the ADR 0243 order), independent of every SQL statement of the reader ----------------------------------------------
const passes = (film, f) => {
  if (f.watchlist !== null && film.watch !== f.watchlist) return false;
  const metaFilter = f.yearMin !== null || f.yearMax !== null || f.runtimeMin !== null || f.runtimeMax !== null || f.genre !== null;
  if (!metaFilter) return true;
  if (film.year == null && !film.genres) return false;
  if (f.yearMin !== null && !(film.year != null && film.year >= f.yearMin)) return false;
  if (f.yearMax !== null && !(film.year != null && film.year <= f.yearMax)) return false;
  if (f.runtimeMin !== null && !(film.runtime != null && film.runtime >= f.runtimeMin)) return false;
  if (f.runtimeMax !== null && !(film.runtime != null && film.runtime <= f.runtimeMax)) return false;
  if (f.genre !== null && !(film.genres || []).map(Search.normalizeFilmSearchText).includes(f.genre)) return false;
  return true;
};
const noFilters = {watchlist: null, yearMin: null, yearMax: null, runtimeMin: null, runtimeMax: null, genre: null};
const cmpKey = (a, b) => { for (let i = 0; i < Math.min(a.length, b.length); i += 1) { const d = cmp(a[i], b[i]); if (d) return d; } return a.length - b.length; };
function oracleRelevance(query, filters = noFilters, exclude = new Set()) {
  const parsed = Search.parseFilmSearchQuery(query);
  const long = parsed.tokens.some(token => Array.from(token).length >= Search.FILM_SEARCH_SUBSTRING_MIN);
  const rows = [];
  for (const [id, film] of films) {
    if (exclude.has(id) || !passes(film, filters)) continue;
    const names = film.rows.names;
    const tiers = names.map(name => Search.filmSearchNameTier(name.text, parsed));
    const best = Math.min(...tiers.filter(t => t !== null), 9);
    if (best === 9) continue;
    const matched = names.filter((_, i) => tiers[i] === best);
    let key, name;
    if (best === 1) { key = [id]; name = matched[0]; }
    else if (best === 2) { const sorted = matched.slice().sort((a, b) => cmp(a.text, b.text) || a.nameId - b.nameId); key = [sorted[0].text, id]; name = sorted[0]; }
    else if (long) { name = matched.slice().sort((a, b) => a.nameId - b.nameId)[0]; key = [id]; }
    else {
      const all = matched.flatMap(n => n.text.split(' ').filter(word => word.startsWith(parsed.tokens[0])).map(word => ({word, nameId: n.nameId, n}))).sort((a, b) => cmp(a.word, b.word) || a.nameId - b.nameId);
      name = all[0].n; key = [all[0].word, id];
    }
    rows.push({id, tier: best, key, name});
  }
  rows.sort((a, b) => a.tier - b.tier || cmpKey(a.key, b.key));
  return rows;
}
function oracleAlpha(query, filters = noFilters, direction = 'asc', exclude = new Set()) {
  const parsed = query ? Search.parseFilmSearchQuery(query) : null;
  const rows = [];
  for (const [id, film] of films) {
    if (exclude.has(id) || !passes(film, filters)) continue;
    let name = null, tier = null;
    if (parsed && parsed.tokens.length) {
      const best = Search.filmSearchBestMatch(film.rows.names.map(n => n.text), parsed);
      if (!best) continue;
      name = film.rows.names[best.nameIndex]; tier = best.tier;
    }
    rows.push({id, tier, name, unnamed: film.rows.sort.unnamed, sortKey: film.rows.sort.sortKey});
  }
  const sign = direction === 'desc' ? -1 : 1;
  rows.sort((a, b) => a.unnamed - b.unnamed || (a.unnamed ? 0 : sign * cmp(a.sortKey, b.sortKey)) || sign * cmp(a.id, b.id));
  return rows;
}

async function drain(input, {options, limit = 25} = {}) {
  const pages = [], items = [];
  let cursor = null;
  for (let guard = 0; guard < 3000; guard += 1) {
    const response = await run({...input, limit, cursor}, {options});
    assert.equal(response.http, 200, 'a page of a valid request is 200');
    pages.push(response.body);
    items.push(...response.body.items.filter(item => item.kind !== 'identity'));
    cursor = response.body.next ?? null;
    if (!cursor) break;
    assert.ok(guard < 2999, 'a traversal terminates');
  }
  return {pages, items, ids: items.map(item => item.filmId), requests: pages.length};
}
const same = (actual, expected, label) => assert.deepEqual(actual, expected, label);

// ---- pure request contract: validation, no silent truncation, typed input translation --------------------------------------------------------------------------------
{
  const parse = input => { try { return Reader.parseFilmSearchRequest(input); } catch (error) { return error; } };
  assert.equal(parse({q: 'x'.repeat(200)}).mode, 'text');
  assert.equal(parse({q: 'x'.repeat(201)}).reason, 'query_too_long');
  assert.equal(parse({q: 'я'.repeat(200)}).mode, 'text', 'the length is counted in characters, not bytes');
  assert.equal(parse({q: 'a b c d e f g h'}).tokens.length, 8);
  assert.equal(parse({q: 'a b c d e f g h i'}).reason, 'query_too_many_tokens', 'the ninth word is refused, never silently dropped');
  assert.equal(parse({q: 'a-b c.d e f g h i j k'}).reason, 'query_too_many_tokens', 'tokens are counted after normalization');
  assert.equal(parse({limit: 0}).reason, 'invalid_limit');
  assert.equal(parse({limit: 51}).reason, 'invalid_limit');
  assert.equal(parse({limit: '2.5'}).reason, 'invalid_limit');
  assert.equal(parse({limit: 50}).limit, 50);
  assert.equal(parse({}).limit, 25);
  assert.equal(parse({sort: 'popularity'}).reason, 'invalid_sort');
  assert.equal(parse({q: 'fog', direction: 'desc'}).reason, 'direction_not_supported');
  assert.equal(parse({direction: 'sideways'}).reason, 'invalid_direction');
  assert.equal(parse({sort: 'relevance'}).reason, 'sort_requires_query', 'relevance is meaningless without text');
  const fog = parse({q: 'fog'});
  assert.equal(fog.mode, 'text');
  assert.equal(parse({bogus: 1}).mode, parse({}).mode, 'an unknown key is ignored, never unknown_parameter');
  assert.equal(parse({q: 'fog', utm_source: 'chatgpt.com', utm_medium: 'email', utm_campaign: 'x'}).sort, fog.sort);
  assert.deepEqual(parse({q: 'fog', utm_source: 'chatgpt.com'}).filters, fog.filters);
  assert.equal(Reader.queryDigest(parse({q: 'fog', utm_source: 'chatgpt.com', extra: '1'})), Reader.queryDigest(fog), 'ignored keys are not part of the digest');
  assert.equal(parse(new URLSearchParams('q=fog&limit=5&utm_source=chatgpt.com')).limit, 5);
  assert.equal(parse({q: 'fog', foo: 'bar', limit: 0}).reason, 'invalid_limit', 'a bad known value is still refused beside an ignored key');
  assert.equal(parse({q: 'fog', unknown: '1', watchlist: 'maybe'}).reason, 'invalid_watchlist');
  assert.deepEqual(parse({sort: 'predicted_rating', has_prediction: 'true', utm_source: 'x'}).refused, [{kind: 'sort', facet: 'predicted_rating', capability: 'unavailable'}, {kind: 'filter', facet: 'prediction', capability: 'unavailable'}], 'typed unavailable stays refused beside ignored keys');
  assert.equal(parse({watchlist: 'maybe'}).reason, 'invalid_watchlist');
  assert.equal(parse({year_min: 'x'}).reason, 'invalid_year');
  assert.equal(parse({q: 'fog'}).sort, 'relevance');
  assert.equal(parse({}).sort, 'alphabetical');
  assert.equal(parse({q: ' '}).mode, 'browse', 'an empty query is a browse');
  assert.equal(parse(new URLSearchParams('q=fog&limit=5&watchlist=true')).filters.watchlist, true);
  assert.deepEqual(parse({sort: 'predicted_rating', has_prediction: 'true'}).refused, [{kind: 'sort', facet: 'predicted_rating', capability: 'unavailable'}, {kind: 'filter', facet: 'prediction', capability: 'unavailable'}]);
  const t = Reader.translateFilmSearchInput;
  assert.deepEqual(t('tmdb_603'), {ids: [{form: 'tmdb', input: 'tmdb_603'}], slug: null, title: false});
  assert.deepEqual(t('tmdb:603').ids, [{form: 'tmdb', input: 'tmdb_603'}]);
  assert.deepEqual(t('TMDB_603').ids, [{form: 'tmdb', input: 'tmdb_603'}]);
  assert.deepEqual(t('603'), {ids: [{form: 'tmdb_bare', input: 'tmdb_603'}], slug: null, title: true}, 'a bare integer is an id AND a title query');
  assert.deepEqual(t('0603'), {ids: [], slug: null, title: true});
  assert.deepEqual(t('tmdb_0603').ids, [], 'no leading zero');
  assert.deepEqual(t('tmdb_1234567890123').ids, [], 'at most 12 digits');
  assert.deepEqual(t('film:abc'), {ids: [{form: 'film', input: 'film:abc'}], slug: null, title: false});
  assert.deepEqual(t('film: abc').ids, [], 'a film id has no space');
  assert.deepEqual(t('lid:AbC1').ids, [{form: 'letterboxd_lid', input: 'AbC1'}]);
  assert.deepEqual(t('https://boxd.it/AbC1').ids, [{form: 'letterboxd_lid', input: 'AbC1'}]);
  assert.deepEqual(t('boxd.it/AbC1/').ids, [{form: 'letterboxd_lid', input: 'AbC1'}]);
  assert.deepEqual(t('amelie'), {ids: [], slug: null, title: true}, 'a bare word that fits the Letterboxd id grammar is a title query only');
  assert.deepEqual(t('https://letterboxd.com/film/amelie/'), {ids: [], slug: 'amelie', title: false}, 'a slug is NOT a Letterboxd id');
  assert.deepEqual(t('letterboxd.com/film/Amelie'), {ids: [], slug: 'amelie', title: false});
  assert.deepEqual(t('fog city'), {ids: [], slug: null, title: true});
  assert.deepEqual(t(null), {ids: [], slug: null, title: true});
}

// ---- cursor: opaque, bound, tamper-evident ----------------------------------------------------------------------------------------------------------------------
{
  const request = Reader.parseFilmSearchRequest({q: 'night'});
  const digest = Reader.queryDigest(request);
  assert.notEqual(digest, Reader.queryDigest(Reader.parseFilmSearchRequest({q: 'night', watchlist: 'true'})), 'filters are part of the digest');
  assert.notEqual(digest, Reader.queryDigest(Reader.parseFilmSearchRequest({q: 'night', sort: 'alphabetical'})), 'the sort is part of the digest');
  assert.notEqual(Reader.queryDigest(Reader.parseFilmSearchRequest({q: 'night', sort: 'alphabetical'})), Reader.queryDigest(Reader.parseFilmSearchRequest({q: 'night', sort: 'alphabetical', direction: 'desc'})), 'the direction is part of the digest');
  assert.equal(digest, Reader.queryDigest(Reader.parseFilmSearchRequest({q: '  NIGHT!! '})), 'the digest is of the normalized query');
  const good = Reader.encodeFilmSearchCursor({v: 1, s: 'relevance', d: 'asc', ph: 2, k: ['film:n001', 0], dr: {t: 'gram', term: 'nig'}, qd: digest, x: null, g: 7});
  assert.equal(Reader.decodeFilmSearchCursor(good).dr.term, 'nig');
  const flip = text => text.slice(0, 3) + (text[3] === 'A' ? 'B' : 'A') + text.slice(4);
  for (const [label, text] of [['flipped character', flip(good)], ['no checksum', good.split('.')[0]], ['empty', '.'], ['garbage', '!!!.zzzz'], ['truncated', good.slice(0, 20)]]) assert.throws(() => Reader.decodeFilmSearchCursor(text), error => error.http === 400 && error.code === 'invalid_cursor', label);
  const forged = payload => Reader.encodeFilmSearchCursor({v: 1, s: 'relevance', d: 'asc', ph: 0, k: ['film:n001', 0], dr: null, qd: digest, x: null, g: 7, ...payload});
  for (const [label, payload] of [['phase beyond the plan', {ph: 3}], ['negative phase', {ph: -1}], ['alphabetical phase 2', {s: 'alphabetical', ph: 2, k: null}], ['position of the wrong shape', {ph: 1, k: ['film:n001', 0]}], ['driver outside the text phase', {ph: 0, dr: {t: 'gram', term: 'nig'}}], ['unknown driver', {ph: 2, dr: {t: 'fts', term: 'x'}}], ['unknown sort', {s: 'rating'}], ['extra key', {extra: 1}], ['bad digest', {qd: 'nope'}], ['bad excluded film', {x: 'tmdb_1'}], ['fractional generation', {g: 1.5}]]) assert.throws(() => Reader.decodeFilmSearchCursor(forged(payload)), error => error.code === 'invalid_cursor', label);
  const {k, ...withoutPosition} = {v: 1, s: 'relevance', d: 'asc', ph: 0, dr: null, qd: digest, x: null, g: 7};
  assert.throws(() => Reader.decodeFilmSearchCursor(Reader.encodeFilmSearchCursor(withoutPosition)), error => error.code === 'invalid_cursor', 'a missing field');
}

// ---- complete traversal against the oracle: every mode, every plan, many page sizes ----------------------------------------------------------------------------------
const TINY = {workBound: 15, setMax: 25};      // forces empty continuations and the walk
const BIG = {workBound: 200, setMax: 5000};    // forces the complete-candidate-set plan wherever a source exists
const WALK = {workBound: 200, setMax: 1};      // never the set plan
const modes = [['default', undefined], ['tiny', TINY], ['big', BIG], ['walk', WALK]];
const relevanceQueries = ['fog', 'fog city', 'the fog', 'the fog bank', 'red blue', 'red', 'blue', 'a', 'ab c', 'ab', 'a b', 'ночь', 'night', 'night number 1', 'night 12', 'zephyrine', 'зефирин', 'phyri', 'ephy', 'dup', 'dup name', 'alias only', '𝒷cd', 'qwerty', 'xyzxyz', 'ём', 'staleish', 'ум', 'day city', 'ни', 'city 1', 'echo', 'echo chamber', 'chamber'];
let relevanceChecks = 0, empties = 0;
for (const [label, options] of modes) {
  for (const query of relevanceQueries) {
    const expected = oracleRelevance(query);
    for (const limit of [7, 25]) {
      const result = await drain({q: query}, {options, limit});
      same(result.ids, expected.map(row => row.id), `relevance ${JSON.stringify(query)} (${label}, limit ${limit}): the concatenated pages equal the oracle in order, once each`);
      assert.equal(new Set(result.ids).size, result.ids.length, 'one result per film.id');
      result.items.forEach((item, i) => { assert.equal(item.matched.tier, expected[i].tier, `${query}: tier`); assert.equal(item.matched.term, expected[i].name.text, `${query}: matched name`); assert.equal(item.matched.kind, Index.FILM_SEARCH_SRC_TITLE & expected[i].name.srcMask ? 'title' : Index.FILM_SEARCH_SRC_ORIGINAL & expected[i].name.srcMask ? 'original' : 'alias', `${query}: matched kind from src_mask`); });
      result.pages.forEach((page, i) => {
        assert.ok(page.items.filter(item => item.kind !== 'identity').length <= limit, 'a page never exceeds the limit');
        if (!page.next && i < result.pages.length - 1) assert.fail('next is absent only at the end');
        if (page.next && page.items.length === 0) { assert.equal(page.workBound, true, 'an empty page that carries a cursor is a spent work budget, never a silent end'); empties += 1; }
        assert.ok(page.work.driverRows <= (options?.workBound ?? Reader.FILM_SEARCH_WORK_BOUND), 'raw driver rows never exceed the work bound');
        assert.equal(page.total, 'unknown');
      });
      relevanceChecks += 1;
    }
  }
}
console.log(`film-search-reader relevance: ${relevanceChecks} traversals equal the oracle; ${empties} empty continuations carried a cursor`);

// All three tiers appear for one query and a cross-tier Film is emitted once, in its best tier.
{
  const result = await drain({q: 'fog'}, {limit: 50});
  const tiers = result.items.map(item => item.matched.tier);
  assert.deepEqual([...new Set(tiers)], [1, 2, 3], 'tiers 1, 2 and 3 all occur, in that order');
  assert.deepEqual(tiers, [...tiers].sort(), 'tiers never interleave');
  assert.equal(result.items.filter(item => item.filmId === 'film:t5').length, 1, 'a Film with a tier 1 alias and a tier 3 alias is one tier 1 result');
  assert.equal(result.items.find(item => item.filmId === 'film:t5').matched.kind, 'alias');
  assert.equal(result.ids.includes('film:u1'), false, 'an unnamed Film matches no text');
}
// Same-name semantics: tokens never combine across names or Films.
{
  const ids = (await drain({q: 'red blue'})).ids;
  assert.deepEqual(ids, ['film:s2'].sort(cmp), 'only the Film that has one name with both words');
  assert.equal(ids.includes('film:s1'), false, 'title Red and alias Blue are two names');
  assert.equal(ids.includes('film:s3'), false, 'title Red and original Blue Sky are two names');
}
// Substring: a trigram candidate that does not contain the query is rejected (no false positive); a short token is a word prefix only.
{
  assert.deepEqual((await drain({q: 'ephy'})).ids.sort(), ['film:z00', 'film:z01', 'film:z02', 'film:z03', 'film:z04', 'film:z05'].sort(), 'a mid-word substring matches (the title or the original title)');
  assert.equal((await drain({q: 'ab'})).ids.includes('film:sh3'), true, 'a short token is the prefix of a word: Ab cd');
  assert.equal((await drain({q: 'b'})).ids.includes('film:sh2'), false, 'a short token is NOT a mid-word substring: AB has no word starting with b');
  assert.equal((await drain({q: 'xyzxyz'})).ids.length, 0);
}

// Alphabetical and browse, with and without text and filters, ascending and descending, on every plan.
const alphaCases = [
  [{}, 'browse the whole catalog'],
  [{watchlist: 'true'}, 'sparse membership'],
  [{watchlist: 'false'}, 'dense negation'],
  [{q: 'night', sort: 'alphabetical'}, 'dense text'],
  [{q: 'zephyrine', sort: 'alphabetical'}, 'selective text'],
  [{q: 'fog', sort: 'alphabetical'}, 'cross-tier text'],
  [{q: 'echo', sort: 'alphabetical'}, 'equal titles tie by film_id'],
  [{q: 'ни', sort: 'alphabetical'}, 'short token'],
  [{q: 'night', sort: 'alphabetical', watchlist: 'true'}, 'text and sparse membership'],
  [{year_min: '2000', year_max: '2010'}, 'year range'],
  [{genre: 'Horror'}, 'genre'],
  [{genre: 'drama', runtime_min: '100', year_max: '1980'}, 'combined metadata'],
  [{q: 'day', sort: 'alphabetical', runtime_max: '95'}, 'text and runtime'],
  [{q: 'xyzxyz', sort: 'alphabetical'}, 'no match'],
];
let alphaChecks = 0;
for (const [label, options] of modes) {
  for (const [input, what] of alphaCases) {
    for (const direction of ['asc', 'desc']) {
      const request = Reader.parseFilmSearchRequest({...input, direction});
      const expected = oracleAlpha(request.mode === 'text' ? input.q : '', request.filters, direction);
      const result = await drain({...input, direction}, {options, limit: 25});
      same(result.ids, expected.map(row => row.id), `alphabetical ${what} ${direction} (${label}): the concatenated pages equal the oracle`);
      assert.equal(new Set(result.ids).size, result.ids.length);
      result.pages.forEach(page => { if (page.next && page.items.length === 0) assert.equal(page.workBound, true, 'an empty alphabetical page with a cursor is a spent work budget'); });
      alphaChecks += 1;
    }
  }
}
console.log(`film-search-reader alphabetical: ${alphaChecks} traversals equal the oracle on every plan`);
{
  const all = oracleAlpha('');
  assert.equal(all.length, films.size, 'the whole catalog is browsable: every Film has a sort row');
  const result = await drain({}, {limit: 50});
  assert.equal(result.ids.length, films.size, 'browse with no text and no filter returns every admitted Film');
  const unnamed = result.items.filter(item => item.titleState === 'title_missing' && films.get(item.filmId).rows.sort.unnamed);
  assert.deepEqual(result.ids.slice(-unnamed.length), unnamed.map(item => item.filmId), 'unnamed Films sort last');
  assert.deepEqual(result.ids.slice(-unnamed.length), [...result.ids.slice(-unnamed.length)].sort(cmp), 'by film_id');
  const desc = await drain({direction: 'desc'}, {limit: 50});
  assert.deepEqual(desc.ids.slice(-unnamed.length), [...desc.ids.slice(-unnamed.length)].sort(cmp).reverse(), 'descending reverses within the unnamed group, which stays last');
  assert.equal(new Set(desc.ids).size, films.size);
}

// ---- driver selection and the request storm ---------------------------------------------------------------------------------------------------------------------
{
  const selective = await drain({q: 'zephyrine', sort: 'alphabetical'}, {limit: 50});
  assert.equal(selective.requests, 1, 'a selective alphabetical query is ONE request: the complete indexed candidate set is verified and sorted');
  assert.match(selective.pages[0].work.plan, /^set:/);
  assert.equal(selective.pages[0].work.driverRows <= Reader.FILM_SEARCH_SET_MAX, true);
  assert.ok(selective.pages[0].work.selectivity.candidates.length >= 1, 'the trigram was chosen by a measured posting count');
  const walked = await drain({q: 'zephyrine', sort: 'alphabetical'}, {options: WALK, limit: 5});
  assert.equal(walked.pages[0].work.plan, 'walk');
  assert.ok(walked.requests > selective.requests, 'the walk is the correctness fallback and costs more requests (the storm the ADR names)');
  same(walked.ids, selective.ids, 'both plans return the identical full ordered sequence');
  seen.length = 0;
  const dense = await drain({q: 'night', sort: 'alphabetical'}, {options: {workBound: 200, setMax: 50}, limit: 25});
  assert.equal(seen.some(text => /FROM film_search_term WHERE kind='gram' AND term='[^']*' LIMIT 51$/.test(text)), false, 'a dense source is never fetched as a candidate set');
  assert.equal(dense.pages[0].work.plan, 'walk', 'a dense candidate source is not complete within setMax, so the walk is the plan');
  assert.equal(dense.pages[0].work.selectivity.chosen, 'gram');
  const sparse = await drain({watchlist: 'true'}, {limit: 50});
  assert.equal(sparse.pages[0].work.plan, 'set:watchlist', 'sparse membership is its own complete candidate source');
  assert.equal(sparse.requests, 1);
  const negated = await drain({watchlist: 'false'}, {options: {workBound: 200, setMax: 5}, limit: 50});
  assert.equal(negated.pages[0].work.plan, 'walk', 'a negation has no complete source and walks the sort rows');
  // Relevance never needs the Worker to sort: its drivers are already in the answer order, and the trigram driver is the most selective measured candidate.
  const rel = await run({q: 'zephyrine', limit: 50});
  assert.equal(rel.body.work.selectivity.driver, 'gram');
  assert.equal(rel.body.next, undefined);
  // The driver is the MOST selective measured trigram, not the first one: "night" is dense, "zephyrine" is rare and comes second.
  seen.length = 0;
  const two = await run({q: 'night zephyrine', limit: 50});
  const counts = two.body.work.selectivity.candidates;
  assert.ok(counts.length > 3 && counts[0].count > Math.min(...counts.map(c => c.count)), 'the first candidate is not the most selective one');
  const driverTerms = seen.map(text => /kind='gram' AND term='([^']*)' ORDER BY film_id,name_id/.exec(text)?.[1]).filter(Boolean);
  assert.ok(driverTerms.length >= 1 && driverTerms.every(term => counts.find(c => c.term === term).count === Math.min(...counts.map(c => c.count))), 'the trigram driver is the minimum-count candidate');
  // Logical page work is observed, including statements and rows; the statement count is the number of statements the database actually saw.
  seen.length = 0;
  const probeRun = await run({q: 'night', limit: 10});
  const counted = probeRun.body.work;
  assert.equal(counted.statements, seen.length - 0 - seen.filter(text => /film_person|schema_contract/.test(text)).length, 'work.statements equals the statements the database saw (authority is injected here)');
  assert.ok(counted.roundTrips <= counted.statements && counted.rowsRead > 0 && counted.driverRows > 0 && counted.latencyMs >= 0);
  assert.equal(counted.statements, counted.schemaStatements + counted.probeStatements + counted.hydrationStatements + counted.selectivityStatements, 'every statement belongs to one bucket');
}

// ---- the plans of the statements the reader actually ran (real schema, every driver, no scan and no temporary sort) ------------------------------------------------
{
  const shapes = new Map();
  const shape = text => text.replace(/unnamed=(\d)/g, 'unnamed=U$1').replace(/'(?:[^']|'')*'/g, '?').replace(/\b\d+\b/g, '?').replace(/IN \([?,\s]*\)/g, 'IN (?)');
  for (const text of seen) if (/film_search_|watchlist_film|film_metadata|film_alias|film_redirect|FROM film /.test(text) && !shapes.has(shape(text))) shapes.set(shape(text), text);
  // Exercise every statement class once more with all optional paths, so the inventory is complete.
  seen.length = 0;
  for (const input of [{q: 'night', limit: 5}, {q: 'ни', limit: 5}, {q: 'fog', sort: 'alphabetical', limit: 5}, {q: 'fog', sort: 'alphabetical', direction: 'desc', limit: 5}, {direction: 'desc', limit: 5}, {limit: 5}, {q: 'night', watchlist: 'true', year_min: '1990', genre: 'drama', limit: 5}, {q: 'https://letterboxd.com/film/fog/'}, {q: 'zephyrine', sort: 'alphabetical'}, {watchlist: 'true'}]) {
    let cursor = null;
    for (let i = 0; i < 4; i += 1) { const response = await run({...input, cursor}, {options: i % 2 ? WALK : undefined}); cursor = response.body.next ?? null; if (!cursor) break; }
  }
  await run({q: 'fog', limit: 5}, {options: WALK});
  await run({q: 'ab', sort: 'alphabetical', limit: 5}, {options: WALK});
  await drain({}, {limit: 50});
  await drain({direction: 'desc'}, {limit: 50});
  await drain({q: 'fog'}, {limit: 50});
  await drain({q: 'ни'}, {limit: 50, options: TINY});
  for (const text of seen) if (!shapes.has(shape(text))) shapes.set(shape(text), text);
  const plans = [];
  for (const [key, text] of shapes) {
    // ADR 0311: the removal read runs against a view this hand-built world does not have (tests/migration-0113 builds it).
    if (text.includes('FROM film_removed')) continue;
    const result = sqliteSync(['-bail', file], {input: 'EXPLAIN QUERY PLAN ' + text + ';', encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr + '\n' + text);
    const lines = String(result.stdout).split('\n').map(l => l.replace(/^[|`\\\-\s]+/, '')).filter(l => l && l !== 'QUERY PLAN').join(' ; ');
    plans.push({text, lines});
    // The one exception is the slug claim lookup: it orders the few Films that hold ONE untrusted slug (a probe restricted to one external claim), never a candidate range.
    if (!/scheme='letterboxd_slug'|scheme=\?/.test(text) || /film_search_/.test(text)) assert.doesNotMatch(lines, /TEMP B-TREE/, `no temporary sort: ${key.slice(0, 120)}`);
    if (/FROM film_search_term/.test(text) && !/INDEXED BY film_search_term_by_film LIMIT \?/.test(key) && !/INDEXED BY film_search_term_by_film LIMIT 1/.test(text)) assert.doesNotMatch(lines, /SCAN film_search_term/, `no scan of the term table: ${key.slice(0, 120)}`);
    if (/FROM film_search_sort/.test(text) && /ORDER BY/.test(text)) assert.match(lines, /COVERING INDEX film_search_sort_order/, 'the sort walk is a keyset range of the covering sort index');
  }
  const planOf = pattern => plans.filter(p => pattern.test(p.text));
  const must = (pattern, expected, label) => { const found = planOf(pattern); assert.ok(found.length, label + ': the statement class ran'); for (const p of found) assert.match(p.lines, expected, label + ' ' + p.lines); };
  must(/kind='name' AND term='[^']*'( AND \(film_id,name_id\)>)?/, /USING (COVERING )?(INDEX sqlite_autoindex_film_search_term_1|PRIMARY KEY) \(kind=\? AND term=\?/, 'tier 1 name driver');
  must(/kind='name' AND term>'/, /\(kind=\? AND term>\? AND term<\?\)/, 'tier 2 prefix driver');
  must(/kind='gram' AND term='[^']*' AND \(film_id,name_id\)>|kind='gram' AND term='[^']*' ORDER BY film_id,name_id/, /\(kind=\? AND term=\?/, 'trigram driver');
  must(/kind='token' AND term>='[^']*' AND term<'[^']*' ORDER BY|kind='token' AND term>='[^']*' AND term<'[^']*' AND \(term,film_id,name_id\)>/, /\(kind=\? AND term>\? AND term<\?\)/, 'short token driver');
  must(/INDEXED BY film_search_term_by_film WHERE film_id IN/, /USING (COVERING )?INDEX film_search_term_by_film \(film_id=\? AND kind=\?\)/, 'per-Film name probe');
  must(/FROM film_search_sort WHERE unnamed=0/, /COVERING INDEX film_search_sort_order \(unnamed=\?/, 'named sort walk');
  must(/FROM film_search_sort WHERE unnamed=1/, /COVERING INDEX film_search_sort_order \(unnamed=\? AND sort_key=\?/, 'unnamed sort walk');
  must(/FROM film_search_sort WHERE film_id IN/, /USING (COVERING )?INDEX sqlite_autoindex_film_search_sort_1|PRIMARY KEY \(film_id=\?\)/, 'sort row probe');
  must(/FROM film_external_id WHERE scheme='letterboxd_slug'/, /film_external_id_by_scheme_value \(scheme=\? AND value=\?\)/, 'slug lookup');
  must(/FROM watchlist_film WHERE film_id IN/, /PRIMARY KEY \(film_id=\?\)|USING (COVERING )?INDEX sqlite_autoindex_watchlist_film_1/, 'membership probe');
  must(/FROM film_metadata WHERE film_id IN/, /PRIMARY KEY \(film_id=\?\)|sqlite_autoindex_film_metadata_1/, 'metadata probe');
  must(/FROM film WHERE id IN/, /PRIMARY KEY \(id=\?\)|sqlite_autoindex_film_1/, 'hydration film read');
  console.log(`film-search-reader plans: ${plans.length} distinct statement shapes explained, none with a scan of the term table or a temporary sort`);
  // The reader only reads.
  for (const text of seen) assert.match(text, /^\s*SELECT/i, 'every statement is a SELECT: ' + text.slice(0, 80));
}

// ---- cursor binding in a live traversal ---------------------------------------------------------------------------------------------------------------------------
{
  const first = await run({q: 'night', limit: 5});
  const cursor = first.body.next;
  assert.ok(cursor);
  const payload = Reader.decodeFilmSearchCursor(cursor);
  assert.equal(payload.s, 'relevance');
  assert.equal(payload.g, 7);
  assert.equal(payload.qd, Reader.queryDigest(Reader.parseFilmSearchRequest({q: 'night'})));
  assert.equal(await code(run({q: 'night', limit: 5, cursor})), null, 'the same request continues');
  assert.equal(await code(run({q: 'night', limit: 5, cursor, utm_source: 'chatgpt.com'})), null, 'an ignored UTM key does not mismatch a cursor issued without it');
  assert.equal(await code(run({q: 'night', limit: 10, cursor})), null, 'the page size is not part of the position');
  assert.equal(await code(run({q: 'day', limit: 5, cursor})), '400:cursor_mismatch:query_digest', 'another query');
  assert.equal(await code(run({q: 'night', watchlist: 'true', limit: 5, cursor})), '400:cursor_mismatch:query_digest', 'another filter set');
  assert.equal(await code(run({q: 'night', sort: 'alphabetical', limit: 5, cursor})), '400:cursor_mismatch:query_digest', 'another sort');
  assert.equal(await code(run({q: 'night', limit: 5, cursor: cursor.slice(0, 5) + 'x' + cursor.slice(6)})), '400:invalid_cursor:malformed', 'a tampered cursor');
  generation = 8;
  assert.equal(await code(run({q: 'night', limit: 5, cursor})), '409:stale_cursor:authority_moved', 'a moved authority generation');
  generation = 7;
  authorityState = 'held';
  assert.equal(await code(run({q: 'night', limit: 5, cursor})), '503:unavailable:film_person_held', 'a held authority');
  assert.equal(await code(run({q: 'night', limit: 5})), '503:unavailable:film_person_held', 'a held authority is never an empty list');
  authorityState = 'closed';
  assert.equal(await code(run({q: 'night', limit: 5})), '503:unavailable:film_person_unavailable');
  authorityState = 'open';
  // The text driver chosen on the first request is carried: a later page uses the same trigram even when another trigram became more selective.
  const tierThree = await run({q: 'night nu', limit: 50});
  const walkCursor = tierThree.body.next;
  if (walkCursor) assert.ok(Reader.decodeFilmSearchCursor(walkCursor).dr === null || ['gram', 'token'].includes(Reader.decodeFilmSearchCursor(walkCursor).dr.t));
  // A traversal stopped in the third phase carries its driver.
  let page = await run({q: 'fog', limit: 3}, {options: {workBound: 4, setMax: 25}});
  let phase3 = null;
  for (let i = 0; i < 60 && page.body.next; i += 1) { const decoded = Reader.decodeFilmSearchCursor(page.body.next); if (decoded.ph === 2) { phase3 = decoded; break; } page = await run({q: 'fog', limit: 3, cursor: page.body.next}, {options: {workBound: 4, setMax: 25}}); }
  assert.ok(phase3 && phase3.dr && phase3.dr.t === 'gram', 'the chosen trigram is recorded in the cursor of the tier 3 phase');
  // A forged cursor that names another driver of the same shape keeps the traversal valid (the position is a start key): it can only choose where to begin.
  const forged = Reader.encodeFilmSearchCursor({...phase3, dr: {t: 'gram', term: 'fog'}});
  const resumed = await run({q: 'fog', limit: 50, cursor: forged});
  assert.equal(resumed.http, 200);
  // Phase marker: an alphabetical cursor in the unnamed phase continues in the unnamed phase.
  const fromNamed = await run({limit: 50, cursor: null});
  const fromUnnamed = await run({limit: 50, cursor: Reader.encodeFilmSearchCursor({v: 1, s: 'alphabetical', d: 'asc', ph: 1, k: ['film:u1'], dr: null, qd: Reader.queryDigest(Reader.parseFilmSearchRequest({})), x: null, g: 7})});
  same(fromUnnamed.body.items.map(i => i.filmId), ['film:u2'], 'the unnamed phase continues strictly after its position');
  assert.ok(fromNamed.body.items.length > 0);
}

// ---- unknown query parameters are ignored: same page, cursor, plan and logical work ----------------------------------------------
{
  const ids = response => response.body.items.filter(item => item.kind !== 'identity').map(item => item.filmId);
  const clean = await run({q: 'night', limit: 5});
  const utm = await run({q: 'night', limit: 5, utm_source: 'chatgpt.com', utm_medium: 'email'});
  const extra = await run({q: 'night', limit: 5, foo: 'bar'});
  same(ids(utm), ids(clean), 'UTM keys do not change the page');
  same(ids(extra), ids(clean), 'an arbitrary unknown key does not change the page');
  assert.equal(utm.body.work.driverRows, clean.body.work.driverRows, 'ignored keys do not change raw driver rows');
  assert.equal(utm.body.work.statements, clean.body.work.statements, 'ignored keys do not change statement count');
  assert.equal(utm.body.work.plan, clean.body.work.plan);
  assert.equal(utm.body.next, clean.body.next, 'the cursor is identical when only ignored keys differ');
  assert.ok(clean.body.next);
  const continuedUtm = await run({q: 'night', limit: 5, cursor: clean.body.next, utm_campaign: 'other'});
  const continuedClean = await run({q: 'night', limit: 5, cursor: utm.body.next});
  same(ids(continuedUtm), ids(continuedClean), 'a cursor issued with UTM continues without it, and a cursor issued without UTM continues with another ignored key');
  const withUtm = await drain({q: 'fog', utm_source: 'chatgpt.com'}, {limit: 7});
  const without = await drain({q: 'fog'}, {limit: 7});
  same(withUtm.ids, without.ids, 'a full traversal with UTM equals the same query without it');
  const refused = await run({q: 'fog', sort: 'year', utm_source: 'x'});
  assert.equal(refused.http, 200);
  assert.deepEqual(refused.body.items, [], 'unavailable stays empty beside an ignored key');
  assert.ok(refused.body.unavailable.some(item => item.facet === 'year' && item.capability === 'unavailable'));
  const heldWas = authorityState;
  authorityState = 'held';
  assert.equal(await code(run({q: 'night', utm_source: 'chatgpt.com'})), '503:unavailable:film_person_held', 'a held authority is unchanged beside an ignored key');
  authorityState = heldWas;
}

// ---- typed capability: unavailable facets are refused, never dropped or approximated ------------------------------------------------------------------------------
{
  for (const input of [{sort: 'predicted_rating'}, {sort: 'own_rating'}, {sort: 'year'}, {sort: 'availability'}, {available: 'true'}, {has_prediction: 'true'}, {q: 'fog', sort: 'year', watchlist: 'true'}]) {
    const response = await run(input);
    assert.equal(response.http, 200, 'a refused facet is a search that ran');
    assert.deepEqual(response.body.items, [], 'nothing is returned instead of a broader or approximated result: ' + JSON.stringify(input));
    assert.ok(response.body.unavailable.length >= 1 && response.body.unavailable.every(item => item.capability === 'unavailable' && item.facet), 'the envelope names the refused facet');
    assert.equal(response.body.next, undefined);
  }
  const basic = await run({q: 'fog'});
  assert.ok(basic.body.items.length > 0, 'basic search never waits for a domain');
  assert.equal(basic.body.capabilities.sorts.predicted_rating, 'unavailable');
  assert.equal(basic.body.capabilities.sorts.alphabetical, 'available');
  assert.equal(basic.body.capabilities.filters.has_prediction, 'unavailable');
  assert.equal(basic.body.items[0].facets.availability, 'unavailable', 'the item carries the typed per-facet capability');
  assert.equal(basic.body.items[0].facets.watchlist, 'available');
}

// ---- identity: typed verdict items, bare-integer dual mode, the slug claim ---------------------------------------------------------------------------------------
{
  calls.identity.length = 0;
  const found = await run({q: 'tmdb_603', limit: 5});
  assert.equal(found.body.items.length, 1);
  assert.equal(found.body.items[0].kind, 'identity');
  assert.equal(found.body.items[0].verdict, 'found');
  assert.equal(found.body.items[0].film.filmId, 'film:z00');
  assert.equal(found.body.items[0].tier, 0);
  assert.deepEqual(calls.identity, ['tmdb_603'], 'the existing typed identity read is the only id authority');
  assert.equal(found.body.next, undefined, 'an id query has no title pages');
  const redirected = await run({q: 'tmdb:604'});
  assert.equal(redirected.body.items[0].verdict, 'redirected');
  assert.equal(redirected.body.items[0].redirectedFrom, 'film:old');
  for (const [text, verdict, http] of [['tmdb_700', 'retired', 410], ['tmdb_701', 'conflict', 409], ['tmdb_702', 'unverified', 409], ['tmdb_703', 'unavailable', 503], ['film:gone', 'absent', 404]]) {
    const response = await run({q: text});
    assert.equal(response.http, 200, `${verdict}: an item status never becomes the envelope status`);
    assert.equal(response.body.items[0].verdict, verdict);
    assert.equal(response.body.items[0].http, http);
    assert.equal(response.body.items[0].film, undefined);
    assert.equal(Object.hasOwn(response.body.items[0], 'competing'), false, 'a conflict item carries a reason code and NO competing ids');
    assert.equal(JSON.stringify(response.body).includes('film:a'), false);
  }
  assert.equal((await run({q: 'tmdb_701'})).body.items[0].reason, 'identity_conflict');
  // A throwing resolver is a typed unavailable item, never an envelope failure.
  const thrown = await run({q: 'tmdb_603'}, {identity: async () => { throw new Error('boom'); }});
  assert.equal(thrown.http, 200);
  assert.equal(thrown.body.items[0].verdict, 'unavailable');
  // Bare integer: identity first, the same Film excluded from every title page, a bad verdict does not fail the title results.
  add('film:z300', {displayTitle: 'Тристо', originalTitle: 'Three Hundred', year: 2006});
  const extra = films.get('film:z300'); extra.rows = Index.buildFilmSearchRows({filmId: 'film:z300', displayTitle: 'Тристо', originalTitle: 'Three Hundred', aliases: ['Movie 300']});
  exec(file, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:z300',1,'Three Hundred','${T}');INSERT INTO film_alias (film_id,kind,value) VALUES ('film:z300','alias','Movie 300');` + Index.planFilmSearchReplace(extra.rows).map(inline).join(';\n') + ';');
  extra.aliases = ['Movie 300'];
  const dual = await drain({q: '300'}, {limit: 2});
  assert.equal(dual.pages[0].items[0].kind, 'identity', 'the identity hit comes first');
  assert.equal(dual.pages[0].items[0].film.filmId, 'film:z300');
  assert.equal(dual.ids.includes('film:z300'), false, 'the identity Film matches the text too and is excluded from every title page');
  assert.ok(dual.ids.includes('film:q00'), 'the other Films that match the text are listed');
  assert.ok(oracleRelevance('300').some(row => row.id === 'film:z300'), 'without the exclusion the identity Film would be listed again');
  same(dual.ids, oracleRelevance('300', noFilters, new Set(['film:z300'])).map(row => row.id), 'title pages equal the oracle minus the identity hit');
  assert.ok(dual.pages.length >= 2, 'several pages');
  assert.equal(dual.pages.slice(1).every(page => page.items.every(item => item.kind !== 'identity')), true, 'the verdict item is on the first page only');
  for (const page of dual.pages.slice(1)) assert.equal(Reader.decodeFilmSearchCursor(page.next ?? dual.pages[0].next).x, 'film:z300', 'the cursor carries the excluded Film');
  add('film:n301', {displayTitle: 'Beyond', aliases: ['Seven 701']});
  const mixed = await run({q: '701'});
  assert.equal(mixed.http, 200);
  assert.equal(mixed.body.items[0].kind, 'identity');
  assert.equal(mixed.body.items[0].verdict, 'conflict', 'a conflict verdict is its own typed item');
  films.delete('film:n301');
  const held = await run({q: '703', limit: 5});
  assert.equal(held.body.items[0].verdict, 'unavailable');
  assert.equal(held.http, 200, 'an unavailable verdict never fails the envelope');
  // The slug is an UNTRUSTED claim: one indexed lookup, typed unverified per owning Film, never given to the identity resolver.
  calls.identity.length = 0;
  const slug = await run({q: 'https://letterboxd.com/film/fog/'});
  assert.deepEqual(slug.body.items.map(item => [item.verdict, item.film?.filmId, item.http, item.reason]), [['unverified', 'film:t1', 409, 'untrusted_slug_claim'], ['unverified', 'film:t3', 409, 'untrusted_slug_claim']]);
  assert.deepEqual(calls.identity, [], 'a slug is never forwarded to resolveFilmIdentity');
  const none = await run({q: 'letterboxd.com/film/nothing-here/'});
  assert.equal(none.body.items[0].verdict, 'absent');
  assert.equal(await code(run({q: 'fog', cursor: null})), null);
  // A free word that fits the Letterboxd id grammar is a title query, not an id.
  calls.identity.length = 0;
  await run({q: 'fog'});
  assert.deepEqual(calls.identity, [], 'free text never reaches the identity read');
}

// ---- review fixes: the digest binds identity semantics; a >50-owner slug claim set is complete and resumable --------------------------------------------------------------------
{
  // q=300 (identity hit film:z300 excluded from title pages) and q=300! (title-only) share mode and tokens: their cursors must not be interchangeable.
  const first = await run({q: '300', limit: 2});
  const titleOnly = await run({q: '300!', limit: 2});
  assert.ok(first.body.next && titleOnly.body.next, 'both have a continuation');
  assert.notEqual(Reader.decodeFilmSearchCursor(first.body.next).qd, Reader.decodeFilmSearchCursor(titleOnly.body.next).qd, 'the digest differs');
  assert.equal(await code(run({q: '300!', limit: 2, cursor: first.body.next})), '400:cursor_mismatch:query_digest', 'the identity cursor does not continue the title-only query');
  assert.equal(await code(run({q: '300', limit: 2, cursor: titleOnly.body.next})), '400:cursor_mismatch:query_digest', 'the title-only cursor does not continue the identity query');
  const titleAll = await drain({q: '300!'}, {limit: 2});
  assert.ok(titleAll.ids.includes('film:z300'), 'the title-only sequence still lists the Film the identity query excludes');
  // Equivalent text-only spellings keep one digest.
  assert.equal(Reader.queryDigest(Reader.parseFilmSearchRequest({q: 'fog city'})), Reader.queryDigest(Reader.parseFilmSearchRequest({q: '  Fog   CITY '})));
}
{
  const bulk = migrated(60);
  const tail = new Array(130).fill(0).map((_, i) => `('film:bulk${String(i).padStart(3, '0')}',1,'Bulk ${i}','${T}')`).join(',');
  exec(bulk, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ${tail};INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) SELECT id,'letterboxd_slug','crowded',0,0,NULL FROM film;`);
  const bulkEnv = {DB: d1Standin(bulk)};
  const bulkCalls = [];
  const bulkDeps = {authority: async () => ({state: 'open', generation: 1}), identity: async id => { bulkCalls.push(id); return {verdict: 'absent', http: 404}; }, displayTitles: async () => ({titles: new Map(), resolverVersion: 'v'})};
  for (const sort of ['alphabetical', 'relevance']) {
  const seenOwners = [];
  let cursor = null, pages = 0;
  do {
    const page = await Reader.filmSearchResponse(bulkEnv, {q: 'letterboxd.com/film/crowded/', limit: 50, cursor, sort}, bulkDeps);
    assert.equal(page.http, 200, JSON.stringify(page.body));
    assert.equal('identityClaimsTruncated' in page.body, false, 'nothing is truncated');
    for (const item of page.body.items) { assert.equal(item.verdict, 'unverified'); assert.equal(item.reason, 'untrusted_slug_claim'); seenOwners.push(item.filmId); }
    cursor = page.body.next ?? null; pages += 1;
  } while (cursor && pages < 20);
  assert.equal(pages, 3, '130 owners at 50 per page');
  assert.equal(seenOwners.length, 130);
  assert.equal(new Set(seenOwners).size, 130, 'no duplicated claim');
  assert.deepEqual(seenOwners, [...seenOwners].sort(), 'owners are returned in film_id order');
  }
  assert.deepEqual(bulkCalls, [], 'the slug is never given to the identity resolver');
}

// ---- titles: one canonical display title, typed conflict/missing, stale hits, hydration shape ------------------------------------------------------------------------
{
  const result = await drain({q: 'fog'}, {limit: 50});
  const by = id => result.items.find(item => item.filmId === id);
  assert.deepEqual(by('film:t1').title, {value: 'Fog', tier: 'automatic', source: 'tmdb'});
  assert.equal(by('film:t1').titleState, 'resolved');
  assert.equal(by('film:m1').titleState, 'title_missing', 'no tier has a value');
  assert.deepEqual(by('film:m1').titleFallback, {value: 'Only Original Fog', label: 'original_title'}, 'only title_missing falls back to the original title, labelled');
  assert.equal(by('film:m1').title, null);
  assert.equal(by('film:c1').titleState, 'title_conflict', 'an owner conflict is not title_missing');
  assert.equal(by('film:c1').title, null, 'no value and no lower tier replaces a conflict');
  assert.equal(by('film:c1').originalTitle, 'Conflict Original', 'the original title stays a separate fact');
  assert.equal('titleFallback' in by('film:c1'), false, 'a title_conflict never exposes a display fallback (decision 2 allows it for title_missing only)');
  assert.deepEqual(by('film:c1').titleConflict.candidates, [{value: 'Конфликт А'}, {value: 'Конфликт Б'}]);
  assert.equal(by('film:c1').matched.kind, 'alias', 'a conflicted Film is still searchable by its other names');
  assert.equal(by('film:a1').titleState, 'title_missing');
  assert.equal(by('film:a1').titleFallback, undefined, 'an alias is not a title fallback');
  assert.equal(by('film:t1').permalink, null, 'no permalink is emitted before S6');
  assert.equal(by('film:t1').originalTitle, null);
  assert.equal(by('film:x1').matched.term, '𝒜𝒷cd fog');
  assert.equal(calls.titles > 0, true);
  assert.equal(result.pages[0].titleResolver.version, 'stub-1', 'the resolver version is echoed');
  // The permalink seam is S6's: a supplied builder is used, nothing else.
  const seam = await run({q: 'zephyrine'}, {permalink: id => '/film/' + encodeURIComponent(id)});
  assert.equal(seam.body.items[0].permalink, '/film/' + encodeURIComponent(seam.body.items[0].filmId));
  // Metadata: year and poster, membership.
  const night = (await run({q: 'night number 25', limit: 5})).body.items[0];
  assert.equal(night.filmId, 'film:n025');
  assert.equal(night.year, 1975);
  assert.equal(night.inWatchlist, true);
  assert.equal(night.poster, 'https://p.example/film:n025.jpg');
  // A stale hit: the index still holds a name that the authority no longer has. It is returned, flagged and counted, never dropped or shown as a normal match.
  const stale = await run({q: 'qwerty'});
  assert.equal(stale.body.items.length, 1);
  assert.equal(stale.body.items[0].filmId, 'film:st1');
  assert.equal(stale.body.items[0].matchedStale, true);
  assert.equal(stale.body.items[0].matched.term, 'stale qwerty', 'the matched text is shown as a matched former name');
  assert.equal(stale.body.indexLag, 1, 'counted in the indexLag counter');
  const fresh = await run({q: 'staleish'});
  assert.equal(fresh.body.items[0].matchedStale, undefined);
  assert.equal(fresh.body.indexLag, 0);
  // The displayed title is the CURRENT title even when the index holds an older one: a Film whose index title differs from the resolver still shows the resolver's title.
  const drift = await run({q: 'staleish'}, {displayTitles: async ids => ({titles: new Map(ids.map(id => [id, {value: 'Brand New Title', tier: 'owner', source: 'owner', held: [], rejected: []}]))})});
  assert.equal(drift.body.items[0].title.value, 'Brand New Title');
  assert.equal(drift.body.items[0].matchedStale, true, 'and the indexed title that the authority no longer has is a stale hit');
  assert.equal(drift.body.indexLag, 1);
  // A failing resolver fails the page closed (no title is invented).
  assert.equal(await code(run({q: 'fog'}, {displayTitles: async () => { throw new Error('boom'); }})), '503:unavailable:film_search_title_unavailable');
  // A Film that is a redirect source or no longer exists is never its own result and is counted, not shown.
  exec(file, "PRAGMA foreign_keys=OFF;INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:t4','film:t1','2026-12-05T00:00:00.000Z');");
  const redirect = await run({q: 'dense fog bank', limit: 5});
  assert.equal(redirect.body.items.length, 0, 'a redirect source is dropped at hydration');
  assert.equal(redirect.body.indexLag, 1, 'and counted');
  exec(file, "DELETE FROM film_redirect WHERE from_id='film:t4';");
}

// ---- a selective filter yields honest empty continuations; a dense one does not; sparse and dense agree ----------------------------------------------------------------
{
  const input = {q: 'night', watchlist: 'true'};
  const expected = oracleRelevance('night', {...noFilters, watchlist: true}).map(row => row.id);
  const tiny = await drain(input, {options: {workBound: 10, setMax: 5}, limit: 3});
  same(tiny.ids, expected, 'a sparse filter under a tiny work bound still returns the complete oracle sequence');
  assert.ok(tiny.pages.some(page => page.items.length === 0 && page.next && page.workBound), 'an empty intermediate page carries a cursor');
  assert.equal(tiny.pages[tiny.pages.length - 1].next, undefined, 'next is absent at true exhaustion');
  const roomy = await drain(input, {limit: 3});
  same(roomy.ids, expected);
  assert.ok(roomy.requests < tiny.requests, 'a larger work bound is fewer requests for the same sequence');
}

// ---- a candidate source that grew after its count was taken falls back to the walk, never to a truncated set --------------------------------------------------------------
{
  const liar = {prepare(text) { const real = standin.prepare(text); return {bind: (...params) => { const statement = real.bind(...params); return /SELECT COUNT\(\*\) AS n FROM \(SELECT 1 FROM watchlist_film/.test(text) ? {text: statement.text, all: async () => ({results: [{n: 1}]})} : statement; }}; }, batch: list => standin.batch(list)};
  const lied = [];
  let cursor = null;
  for (let guard = 0; guard < 50; guard += 1) {
    const response = await Reader.searchFilms({DB: liar}, {watchlist: 'true', limit: 5, cursor}, deps({options: {workBound: 200, setMax: 5}}));
    assert.equal(response.body.work.plan, 'walk', 'more rows than setMax came back: the complete set is not complete, the walk answers');
    lied.push(...response.body.items.map(item => item.filmId));
    cursor = response.body.next ?? null;
    if (!cursor) break;
  }
  same(lied, oracleAlpha('', {...noFilters, watchlist: true}).map(row => row.id), 'and the sequence is still the oracle sequence');
  assert.ok(lied.length > 5, 'the fallback really had more than setMax Films');
}

// ---- fail closed: absent and partial schema, failing statements ----------------------------------------------------------------------------------------------------
{
  const v59 = d1Standin(migrated(59));
  const absent = await Reader.filmSearchResponse({DB: v59}, {q: 'fog'}, deps());
  assert.equal(absent.http, 503);
  assert.deepEqual(absent.body.error, {code: 'unavailable', reason: 'film_search_schema_absent'}, 'a database without the index is a typed 503, not an empty list');
  const partialFile = migrated(60);
  exec(partialFile, 'DROP INDEX film_search_sort_order;');
  const partial = await Reader.filmSearchResponse({DB: d1Standin(partialFile)}, {q: 'fog'}, deps());
  assert.deepEqual(partial.body.error, {code: 'unavailable', reason: 'film_search_schema_incomplete'});
  const failing = await Reader.filmSearchResponse({DB: d1Standin(file, {rewrite: text => /FROM film_search_term WHERE kind='name'/.test(text) ? 'SELECT nope FROM nowhere' : text})}, {q: 'fog'}, deps());
  assert.deepEqual(failing.body.error, {code: 'unavailable', reason: 'film_search_unavailable'}, 'a failing statement fails closed');
  const noDb = await Reader.filmSearchResponse({}, {q: 'fog'}, deps());
  assert.equal(noDb.http, 503);
  const invalid = await Reader.filmSearchResponse(env, {q: 'x'.repeat(201)}, deps());
  assert.equal(invalid.http, 400);
  assert.equal(invalid.body.error.reason, 'query_too_long');
  const mismatch = await Reader.filmSearchResponse(env, {q: 'fog', cursor: Reader.encodeFilmSearchCursor({v: 1, s: 'relevance', d: 'asc', ph: 0, k: null, dr: null, qd: '0'.repeat(16), x: null, g: 7})}, deps());
  assert.equal(mismatch.http, 400);
  assert.equal(mismatch.body.error.code, 'cursor_mismatch');
  const stale = await Reader.filmSearchResponse(env, {q: 'fog', cursor: Reader.encodeFilmSearchCursor({v: 1, s: 'relevance', d: 'asc', ph: 0, k: null, dr: null, qd: Reader.queryDigest(Reader.parseFilmSearchRequest({q: 'fog'})), x: null, g: 3})}, deps());
  assert.equal(stale.http, 409);
  assert.equal(stale.body.error.code, 'stale_cursor');
  // The authority moving DURING the request is a typed 503, never a page that mixes two generations.
  let reads = 0;
  const moving = await Reader.filmSearchResponse(env, {q: 'fog'}, deps({authority: async () => ({state: 'open', generation: ++reads})}));
  assert.deepEqual(moving.body.error, {code: 'unavailable', reason: 'film_person_generation_moved'});
}

// ---- live keyset: unchanged Films are never missed or repeated while others change between requests ------------------------------------------------------------------
{
  const input = {sort: 'alphabetical'};
  const baseline = oracleAlpha('').map(row => row.id);
  const pages = [];
  let cursor = null;
  const moved = new Set();
  let step = 0;
  do {
    const response = await run({...input, limit: 20, cursor});
    pages.push(response.body);
    cursor = response.body.next ?? null;
    step += 1;
    // Between pages: rename a few Films far from the cursor and delete one index row's neighbour (the Films that did not change must be untouched).
    if (step === 3) {
      for (const id of ['film:n010', 'film:d010']) {
        const film = films.get(id);
        const before = film.rows;
        moved.add(id);
        film.displayTitle = film.displayTitle + ' Я';
        film.rows = Index.buildFilmSearchRows({filmId: id, displayTitle: film.displayTitle, originalTitle: film.originalTitle, aliases: [...film.aliases]});
        exec(file, Index.planFilmSearchReplace(film.rows).map(inline).join(';\n') + ';');
        assert.notDeepEqual(before.sort, film.rows.sort);
      }
    }
  } while (cursor);
  const returned = pages.flatMap(page => page.items.map(item => item.filmId));
  const counts = new Map();
  for (const id of returned) counts.set(id, (counts.get(id) || 0) + 1);
  for (const id of baseline) if (!moved.has(id)) assert.equal(counts.get(id), 1, `${id} did not change and appears exactly once`);
  for (const id of moved) assert.ok((counts.get(id) || 0) <= 2, 'a Film that moved may be repeated or missed, never more');
  console.log(`film-search-reader live keyset: ${baseline.length} Films, ${moved.size} mutated between pages, every unchanged Film exactly once`);
}

// ---- default wiring: the real authority read and the real canonical title resolver over an opened Film/Person marker ---------------------------------------------------------
{
  const wired = migrated(60);
  const VERIFY = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
  exec(wired, VERIFY + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;");
  exec(wired, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:w1',1,'Heat','${T}'),('film:w2',1,'Nameless Original','${T}');
   INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:w1','localization','provisional','wikidata','p','{"sources":[]}','Жара','automatic','${T}');`
   + [['film:w1', 'Жара', 'Heat'], ['film:w2', null, 'Nameless Original']].flatMap(([id, title, original]) => Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: id, displayTitle: title, originalTitle: original})).map(inline)).join(';\n') + ';');
  const wiredEnv = {DB: d1Standin(wired)};
  const direct = await ReadModel.displayTitles(wiredEnv, ['film:w1', 'film:w2']);
  assert.equal(direct.generation, 2);
  assert.equal(direct.titles.get('film:w2').value, null, 'no tier has a value: title_missing');
  const answer = await Reader.searchFilms(wiredEnv, {q: 'heat'}, {});
  assert.equal(answer.http, 200);
  assert.equal(answer.body.items.length, 1);
  assert.equal(answer.body.items[0].filmId, 'film:w1');
  assert.equal(direct.resolverVersion, TitlePolicy.filmTitlePolicyId(TitlePolicy.ACTIVE_FILM_TITLE_POLICY), 'the real resolver reports the active policy identity');
  assert.equal(answer.body.titleResolver.version, TitlePolicy.filmTitlePolicyId(TitlePolicy.ACTIVE_FILM_TITLE_POLICY), 'the default reader echoes the version derived from the active descriptor, not a stub');
  assert.deepEqual(TitlePolicy.FILM_TITLE_POLICY, Projection.PROJECTION_RESOLVER, 'the historical fixed-order descriptor IS the projection receipt resolver identity (shape and digest unchanged)');
  assert.deepEqual([...TitlePolicy.FILM_TITLE_POLICY.order], LocalizationSources.AUTOMATIC_SOURCE_ORDER);
  assert.equal(TitlePolicy.filmTitlePolicyId(TitlePolicy.FILM_TITLE_POLICY), LocalizationSources.POLICY_FIXED_ORDER + '/v1');
  assert.equal(fs.readFileSync('src/film-title-policy.js', 'utf8').split('\n').some(line => /^\s*import\b/.test(line)), false, 'the descriptor is dependency-free');
  assert.equal(answer.body.items[0].titleState, direct.titles.get('film:w1').value ? 'resolved' : 'title_missing', 'the default reader shows the resolver output');
  const browse = await Reader.searchFilms(wiredEnv, {}, {});
  assert.deepEqual(browse.body.items.map(item => item.filmId), ['film:w1', 'film:w2'].sort((a, b) => cmp(Index.buildFilmSearchRows({filmId: a, displayTitle: a === 'film:w1' ? 'Жара' : null, originalTitle: a === 'film:w1' ? 'Heat' : 'Nameless Original'}).sort.sortKey, Index.buildFilmSearchRows({filmId: b, displayTitle: b === 'film:w1' ? 'Жара' : null, originalTitle: b === 'film:w1' ? 'Heat' : 'Nameless Original'}).sort.sortKey)));
  exec(wired, "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
  const heldResponse = await Reader.filmSearchResponse(wiredEnv, {q: 'heat'}, {});
  assert.equal(heldResponse.http, 503);
  assert.equal(heldResponse.body.error.reason, 'film_person_held', 'the real authority gate holds the search');
}

// ---- inert delivery -----------------------------------------------------------------------------------------------------------------------------------------------------
{
  const importers = [];
  for (const dir of ['src', 'public']) {
    const walk = path => fs.readdirSync(path, {withFileTypes: true}).forEach(entry => {
      const entryPath = path + '/' + entry.name;
      if (entry.isDirectory()) return walk(entryPath);
      if (/\.(m?js|html)$/.test(entry.name) && entryPath !== 'src/film-search-reader.js' && /film-search-reader|filmSearchResponse/.test(fs.readFileSync(entryPath, 'utf8'))) importers.push(entryPath);
    });
    walk(dir);
  }
  assert.ok(importers.includes('src/worker.js'), 'the Worker registers the reader');
  assert.match(fs.readFileSync('src/worker.js', 'utf8'), /catalog\/search|catalog\\\/search/);
  assert.match(fs.readFileSync('build.mjs', 'utf8'), /film-search-reader/);
  assert.equal(/canonicalFilmPermalink|\/film\/'?\+encodeURIComponent\(filmId\)/.test(fs.readFileSync('public/app.js', 'utf8')), false, 'the SPA does not emit the canonical permalink');
  const source = fs.readFileSync('src/film-search-reader.js', 'utf8');
  assert.equal(/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b\s+(INTO|FROM|TABLE|INDEX|\w+\s+SET)/i.test(source.replace(/\/\/.*$/gm, '')), false, 'the reader contains no write statement');
  assert.equal(/(^|[^.\w])fetch\(|R2|BUCKET/.test(source.replace(/\/\/.*$/gm, '')), false, 'no external call and no R2 read');
}
// AIR-1035: one genre under its several stored names (the z Films store 'Music').
{
  const named = async genre => (await run({genre, limit: 50})).body.items.map(item => item.filmId);
  const music = await named('Music');
  assert.equal(music.length, 6);
  for (const genre of ['Музыкальный', 'музыка']) assert.deepEqual(await named(genre), music, genre);
}
// ADR 0311: a removed Film leaves the browse list and its own identity lookup answers like an unknown id.
{
  const all = async () => { const ids = []; let cursor = null; do { const body = (await run({limit: 50, cursor})).body; ids.push(...body.items.map(item => item.filmId)); cursor = body.next ?? null; } while (cursor); return ids; };
  const before = await all(), gone = before[0];
  // This world is not built from the migrations: a stand-in for the view of migration 0113.
  sql(file, "CREATE TABLE film_removed (film_id TEXT); INSERT INTO film_removed VALUES ('" + gone + "')");
  assert.deepEqual(await all(), before.slice(1));
  const [item] = (await run({q: gone})).body.items;
  assert.equal(item.verdict, 'absent');
  assert.equal(item.filmId, undefined);
}
console.log('film-search-reader: ok');
