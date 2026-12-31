// AIR-779 (ADR 0243 S1): conformance of the shared Film search normalization and same-name matching.
// The fixture (fixtures/film-search-conformance.json) is the contract every consumer must reproduce; this test runs it against the ES module and against the
// scoped (Worker/browser) bundle of the same source, pins the module to the actual old folds, and keeps the slice inert.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {scoped} from '../scripts/bundle-scope.mjs';
import * as search from '../src/domain/film-search.js';

const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/film-search-conformance.json', import.meta.url), 'utf8'));
assert.equal(fixture.schema, 'film_search_conformance_v1');

const bundled = vm.runInNewContext(scoped('src/domain/film-search.js', 'FilmSearch') + '\nFilmSearch;', {});
assert.deepEqual(Object.keys(bundled).sort(), Object.keys(search).sort(), 'the scoped bundle hands over exactly the module exports');

function conformance(api, label) {
  for (const row of fixture.normalize) assert.equal(api.normalizeFilmSearchText(row.in), row.out, `${label} normalize ${JSON.stringify(row.in)}`);
  for (const row of fixture.parse) assert.deepEqual(JSON.parse(JSON.stringify(api.parseFilmSearchQuery(row.in))), {normalized: row.normalized, tokens: row.tokens, truncated: row.truncated}, `${label} parse ${JSON.stringify(row.in)}`);
  for (const row of fixture.names) assert.deepEqual(JSON.parse(JSON.stringify(api.normalizeFilmSearchNames(row.in))), row.out, `${label} names`);
  for (const row of fixture.match) {
    const parsed = api.parseFilmSearchQuery(row.query);
    const name = api.normalizeFilmSearchText(row.name);
    assert.equal(api.filmSearchNameTier(name, parsed), row.tier, `${label} tier ${JSON.stringify(row.name)} / ${JSON.stringify(row.query)}`);
    if (row.tier === 3 || row.tier === null) assert.equal(api.filmSearchNameMatches(name, parsed.tokens), row.matches, `${label} matches ${JSON.stringify(row.name)} / ${JSON.stringify(row.query)}`);
    if (row.tier === 1 || row.tier === 2) assert.equal(api.filmSearchNameMatches(name, parsed.tokens), true, `${label} tier ${row.tier} implies a token match`);
    assert.equal(row.matches, row.tier !== null, 'fixture is self-consistent');
  }
  for (const group of fixture.sameName) {
    for (const row of group.cases) {
      const parsed = api.parseFilmSearchQuery(row.query);
      const found = Object.entries(group.films)
        .filter(([, titles]) => api.filmSearchBestMatch(api.normalizeFilmSearchNames(titles), parsed) !== null)
        .map(([id]) => id);
      assert.deepEqual(found, row.matches, `${label} same-name ${JSON.stringify(row.query)}`);
    }
  }
  for (const row of fixture.bestMatch) {
    const parsed = api.parseFilmSearchQuery(row.query);
    assert.deepEqual(JSON.parse(JSON.stringify(api.filmSearchBestMatch(row.names, parsed))), row.best, `${label} best ${JSON.stringify(row.names)} / ${JSON.stringify(row.query)}`);
  }
}
conformance(search, 'module');
conformance(bundled, 'bundle');

// Cross-name negative, spelled out beyond the fixture: tokens that fall in two different names of one Film never match; the same tokens in one name do.
{
  const names = search.normalizeFilmSearchNames(['Ёжик в тумане', 'Hedgehog in the Fog']);
  assert.equal(search.filmSearchBestMatch(names, search.parseFilmSearchQuery('ежик fog')), null, 'cross-name within one Film');
  assert.notEqual(search.filmSearchBestMatch(names, search.parseFilmSearchQuery('ежик туман')), null);
}

// Short tokens are word prefixes, never mid-word; long tokens are substrings (the C1.1 B and C1.5 B decision).
for (const [name, query, expected] of [['ежик в тумане', 'ум', false], ['ежик в тумане', 'уман', true], ['abc', 'bc', false], ['abc', 'abc', true], ['xabcx', 'abc', true], ['ab abc', 'bc', false], ['a b', 'b', true]]) {
  assert.equal(search.filmSearchNameMatches(name, search.parseFilmSearchQuery(query).tokens), expected, `${name} / ${query}`);
}
// Length is counted in code points, not UTF-16 units: an astral two-character token is still a prefix token.
assert.equal(search.filmSearchNameMatches('𝒜𝒷 film', ['𝒷']), false, 'astral letter inside a word is not a word start');
assert.equal(search.filmSearchNameMatches('x 𝒜𝒷 film', ['𝒜𝒷']), true, 'a two-code-point token is a prefix token');
assert.equal(search.filmSearchNameMatches('x 𝒜𝒷cd film', ['𝒷c']), false, 'two code points mid-word are not a prefix');
assert.equal(search.filmSearchNameMatches('x 𝒜𝒷cd film', ['𝒷cd']), true, 'three code points are a substring token');

// Defensive inputs never throw and never match.
for (const bad of [undefined, null, 5, {}, [], '']) assert.equal(search.filmSearchNameMatches(bad, ['a']), false);
assert.equal(search.filmSearchNameMatches('abc', []), false);
assert.equal(search.filmSearchNameMatches('abc', ['']), false);
assert.equal(search.filmSearchNameTier('abc', null), null);
assert.equal(search.filmSearchBestMatch(null, search.parseFilmSearchQuery('a')), null);
assert.deepEqual(search.normalizeFilmSearchNames(null), []);
assert.equal(search.FILM_SEARCH_MAX_TOKENS, 8);
assert.equal(search.FILM_SEARCH_SUBSTRING_MIN, 3);

// AIR-940 (S10): Main and Admin call the module; there is no second Latin NFD fold. Finds suppression stays a distinct key.
const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
assert.match(read('public/app.js'), /^function normalizeSearch\(value\)\{return FilmSearch\.normalizeFilmSearchText\(value\);\}$/m, 'Main normalizeSearch is the shared fold');
assert.match(read('public/app.js'), /^const normalizeTitle=normalizeSearch;$/m, 'normalizeTitle is the same alias');
assert.match(read('src/domain/admin-query.js'), /^import \{normalizeFilmSearchText as fold\} from '\.\/film-search\.js';$/m, 'Admin fold is the shared import');
assert.doesNotMatch(read('public/app.js'), /\.normalize\('NFD'\)/, 'app.js has no private Latin NFD fold');
assert.doesNotMatch(read('src/domain/admin-query.js'), /\.normalize\('NFD'\)/, 'admin-query has no private Latin NFD fold');
const findsKey = new Function(`${read('src/worker.js').match(/^const findsTitleKey=[^\n]*;$/m)[0]}\nreturn findsTitleKey;`)();
const corpus = [
  ...fixture.normalize.map(row => row.in),
  'Zażółć', 'ŁÓDŹ', 'Ǆ', 'ǅ', 'ß', 'Straße', 'Æon', 'ÀÉÎÕÜ', 'àéîõü', 'İ', 'ı', 'ǀ', '—', '«Ёлки-Палки»', 'Ё Ё', 'ёё', 'ЁЁ', 'Ёж и Ёрш', 'Šmejkal', 'Čapek', 'Ñandú',
  'Hello\tWorld\n', '  a  b  ', '1,000', '３Ｄ', 'Ⅻ', 'x\u0000y', 'έ', 'é̂', '🎬 Кино', 'a_b', "Rock 'n' Roll",
];
for (const value of corpus) assert.equal(typeof search.normalizeFilmSearchText(value), 'string', `fold stays total ${JSON.stringify(value)}`);
// Different questions, different keys: these inputs separate the Finds suppression key from the search fold; the equal set shows where they coincide.
for (const value of fixture.findsSuppressionDiffers) assert.notEqual(findsKey(value), search.normalizeFilmSearchText(value), `findsTitleKey differs ${JSON.stringify(value)}`);
for (const value of ['Ёлки–Палки!', 'Dr. Strangelove…', 'The  Raid: Redemption', '28 дней спустя', 'Sci-Fi/Horror', 'Йорк']) assert.equal(findsKey(value), search.normalizeFilmSearchText(value), `findsTitleKey coincides ${JSON.stringify(value)}`);
assert.notEqual(findsKey('Amélie'), search.normalizeFilmSearchText('Amélie'), 'findsTitleKey keeps diacritics: it is a different key and stays in Finds');
assert.equal(findsKey('Amélie'), 'amélie');

// S10 consumers: the page asset, AdminQuery, the index builder and the search reader. The module stays import-free so it can be scoped.
const importers = [];
for (const dir of ['src', 'public']) {
  const walk = path => fs.readdirSync(path, {withFileTypes: true}).forEach(entry => {
    const full = path + '/' + entry.name;
    if (entry.isDirectory()) return walk(full);
    if (/\.(m?js|html)$/.test(entry.name) && full !== 'src/domain/film-search.js' && /film-search\.js/.test(fs.readFileSync(new URL('../' + full, import.meta.url), 'utf8'))) importers.push(full);
  });
  walk(dir);
}
assert.deepEqual(importers.sort(), ['public/index.html', 'src/collections-read.js', 'src/domain/admin-query.js', 'src/domain/film-search-index.js', 'src/domain/person-search-index.js', 'src/film-search-reader.js', 'src/letterboxd-archive-reconcile.js', 'src/person-catalog-reader.js', 'src/person-page-route.js', 'src/person-same-film-facts.js', 'src/person-search-reader.js'].sort(), 'the named runtime consumers of the fold filename');
const buildHits = read('build.mjs').match(/film-search\.js/g) || [];
assert.ok(buildHits.length >= 3, 'the bundle serves the browser asset, scopes FilmSearch and injects the AdminQuery fold');
assert.match(read('build.mjs'), /assets\['\/film-search\.js'\]/);
assert.match(read('public/index.html'), /<script src="\/film-search\.js"><\/script>/);
assert.equal(/^\s*import\s/m.test(read('src/domain/film-search.js')), false, 'the module stays import-free so it can be scoped');

console.log('film-search: ok');
