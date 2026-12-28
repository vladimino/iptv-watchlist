// AIR-780 (ADR 0243 S2): migration 0060, the inert derived Film search index. Offline scratch sqlite only: refusals, additive/inert apply, constraints,
// real query plans for every driver, oracle correctness of the SQL drivers against the S1 semantics, unit replace / merge / rebuild, D1 statement limits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Search from '../src/domain/film-search.js';
import * as Index from '../src/domain/film-search-index.js';

const M60 = fs.readFileSync('migrations/0060_film_search_index.sql', 'utf8');
const fixture = JSON.parse(fs.readFileSync('fixtures/film-search-conformance.json', 'utf8'));
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
const count = (file, table) => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const plan = (file, query) => { const r = run(file, 'EXPLAIN QUERY PLAN ' + query + ';'); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout).split('\n').map(l => l.replace(/^[|`\\\-\s]+/, '')).filter(l => l && l !== 'QUERY PLAN').join(' ; '); };
const lit = value => typeof value === 'number' ? String(value) : "'" + String(value).replace(/'/g, "''") + "'";

// ---- Refusals and an additive, inert apply ---------------------------------------------------------------------------------
const v59 = migrated(59);
assert.equal(version(v59), 59);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M60).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(58)), 'version 58');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing 0059 table', 'DROP TABLE event_record;'],
  ['missing film_redirect', 'DROP TABLE film_redirect;'],
  ['name taken', 'CREATE TABLE film_search_term (x INTEGER);'],
  ['index name taken', 'CREATE INDEX film_search_sort_order ON film (updated_at);'],
  ['version 60 already', 'UPDATE schema_contract SET version=60 WHERE id=1;'],
]) { const file = copyOf(v59); exec(file, statement); refuse(file, label); }

const before = names(v59);
const full = copyOf(v59);
exec(full, "INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:1',1,'Amélie','2026-12-05T00:00:00.000Z')");
const filmRows = sql(full, 'SELECT * FROM film');
exec(full, M60);
assert.equal(version(full), 60);
assert.deepEqual(names(full).filter(n => !before.includes(n)), ['film_search_sort', 'film_search_sort_order', 'film_search_term', 'film_search_term_by_film']);
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.deepEqual(sql(full, 'SELECT * FROM film'), filmRows, 'existing rows are untouched');
assert.equal(count(full, 'film_search_term') + count(full, 'film_search_sort'), 0, 'no row is written');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=59 WHERE id=1;').status, 0, 'no downgrade');
refuse(copyOf(full), 'second apply');
// The pinned proof uses migrated(60); the full discovered chain is checked against its own terminal version, so the next migration does not break this test.
assert.equal(version(migrated(60)), 60, 'the chain through 0060 ends at 60');
{
  const terminal = Math.max(...fs.readdirSync('migrations').filter(n => /^\d{4}_.*\.sql$/.test(n)).map(n => Number(n.slice(0, 4))));
  assert.ok(terminal >= 60);
  const chain = migrated();
  assert.equal(version(chain), terminal, 'the full discovered chain ends at the discovered terminal version');
  assert.ok(['film_search_term', 'film_search_term_by_film', 'film_search_sort', 'film_search_sort_order'].every(n => names(chain).includes(n)), 'the objects of 0060 are in every later chain');
}

// ---- Constraints: one Film relation, shapes of the three kinds, a closed mask, one sort row per Film ----------------------
const bad = (statement, label) => { const file = copyOf(full); assert.notEqual(run(file, 'PRAGMA foreign_keys=ON;\n' + statement).status, 0, label); };
const ok = statement => { const file = copyOf(full); const r = run(file, 'PRAGMA foreign_keys=ON;\n' + statement); assert.equal(r.status, 0, r.stderr); };
ok("INSERT INTO film_search_term VALUES ('name','amelie','film:1',0,2),('gram','ame','film:1',0,2),('token','amelie','film:1',0,2)");
bad("INSERT INTO film_search_term VALUES ('name','x','film:404',0,1)", 'unknown Film (foreign key)');
bad("INSERT INTO film_search_term VALUES ('word','x','film:1',0,1)", 'unknown kind');
bad("INSERT INTO film_search_term VALUES ('gram','ab','film:1',0,1)", 'gram is exactly three characters');
bad("INSERT INTO film_search_term VALUES ('gram','abcd','film:1',0,1)", 'gram is exactly three characters');
bad("INSERT INTO film_search_term VALUES ('token','a b','film:1',0,1)", 'token has no space');
bad("INSERT INTO film_search_term VALUES ('name','','film:1',0,1)", 'empty term');
bad("INSERT INTO film_search_term VALUES ('name','x','film:1',-1,1)", 'negative name_id');
bad("INSERT INTO film_search_term VALUES ('name','x','film:1',0,0)", 'empty mask');
bad("INSERT INTO film_search_term VALUES ('name','x','film:1',0,8)", 'mask beyond title, original, alias');
bad("INSERT INTO film_search_term VALUES ('name','x','film:1',0,1),('name','x','film:1',0,2)", 'one row per (kind, term, film, name)');
ok("INSERT INTO film_search_term VALUES ('gram','é𝒜b','film:1',0,1)"); // length counts code points, not bytes or UTF-16 units
ok("INSERT INTO film_search_sort VALUES ('film:1','amelie',0)");
ok("INSERT INTO film_search_sort VALUES ('film:1','',1)");
bad("INSERT INTO film_search_sort VALUES ('film:1','amelie',0),('film:1','other',0)", 'one sort row per Film');
bad("INSERT INTO film_search_sort VALUES ('film:1','x',1)", 'unnamed Film has the empty key');
bad("INSERT INTO film_search_sort VALUES ('film:1','',0)", 'named Film has a key');
bad("INSERT INTO film_search_sort VALUES ('film:404','x',0)", 'sort row of an unknown Film');

// ---- The builder: coalescing keeps src_mask, name_id association and the sort rule ---------------------------------------------
{
  const r = Index.buildFilmSearchRows({filmId: 'film:7', displayTitle: 'Ёжик в тумане', originalTitle: 'ёжик  в тумане!', aliases: ['Hedgehog in the Fog', 'ЕЖИК В ТУМАНЕ', 5, null, '']});
  assert.deepEqual(r.names, [{nameId: 0, text: 'ежик в тумане', srcMask: 7}, {nameId: 1, text: 'hedgehog in the fog', srcMask: 4}], 'three sources of one name are one name with the union of its bits');
  assert.deepEqual(r.names.map(n => n.text), Search.normalizeFilmSearchNames(['Ёжик в тумане', 'ёжик  в тумане!', 'Hedgehog in the Fog', 'ЕЖИК В ТУМАНЕ']), 'same names, same order as S1');
  assert.deepEqual(r.sort, {filmId: 'film:7', sortKey: 'ежик в тумане', unnamed: 0});
  assert.deepEqual(r.terms.filter(t => t.kind === 'name').map(t => [t.term, t.nameId, t.srcMask]), [['ежик в тумане', 0, 7], ['hedgehog in the fog', 1, 4]]);
  assert.deepEqual(r.terms.filter(t => t.kind === 'token' && t.nameId === 1).map(t => t.term), ['hedgehog', 'in', 'the', 'fog']);
  assert.equal(r.terms.some(t => t.kind === 'gram' && t.term.includes(' ')), false, 'no trigram spans a space');
  assert.equal(new Set(r.terms.map(t => [t.kind, t.term, t.nameId].join('|'))).size, r.terms.length, 'rows are distinct');
  assert.deepEqual(Index.buildFilmSearchRows({filmId: 'film:7', displayTitle: 'Ёжик в тумане', originalTitle: 'ёжик  в тумане!', aliases: ['Hedgehog in the Fog', 'ЕЖИК В ТУМАНЕ']}), r, 'a pure function of the name set');
  assert.equal(Index.buildFilmSearchRows({filmId: 'film:8', displayTitle: null, originalTitle: 'Zażółć'}).sort.sortKey, Search.normalizeFilmSearchText('Zażółć'), 'title missing: the original title is the key');
  assert.deepEqual(Index.buildFilmSearchRows({filmId: 'film:9'}).sort, {filmId: 'film:9', sortKey: '', unnamed: 1}, 'a Film without a name sorts last');
  assert.deepEqual(Index.buildFilmSearchRows({filmId: 'film:9', aliases: ['Only alias']}).sort, {filmId: 'film:9', sortKey: '', unnamed: 1}, 'an alias alone is searchable but is not a sort title');
  assert.equal(Index.buildFilmSearchRows({filmId: 'film:9', aliases: ['Only alias']}).terms.length > 0, true);
  const astral = Index.buildFilmSearchRows({filmId: 'film:10', displayTitle: '𝒜𝒷cd'}).terms.filter(t => t.kind === 'gram').map(t => t.term);
  assert.deepEqual(astral, ['𝒜𝒷c', '𝒷cd'], 'trigrams are counted in code points');
  assert.throws(() => Index.buildFilmSearchRows({filmId: 'x'}), /film_search_index_film_id/);
}

// ---- Determinism: the rows are a function of the authoritative name SET, never of the order a writer lists the aliases in ----------------------
{
  const aliases = ['Beta', 'Alpha', 'Ёлки-палки', 'ёлки палки', 'Ya', 'Zebra', 'ALPHA', 'Ёжик в тумане', 'Hedgehog', '𝒜𝒷cd', 'Ｂeta', 'été', 'ete', '', null, 7];
  const reference = Index.buildFilmSearchRows({filmId: 'film:p', displayTitle: 'Ёжик в тумане', originalTitle: 'Hedgehog', aliases});
  assert.deepEqual(reference.names.slice(0, 2).map(n => [n.nameId, n.text, n.srcMask]), [[0, 'ежик в тумане', 5], [1, 'hedgehog', 2 | 4]], 'title first (also an alias: mask union), original second (also an alias)');
  const aliasTail = reference.names.slice(2).map(n => n.text);
  assert.deepEqual(aliasTail, [...aliasTail].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), 'the other alias names are in ascending code point order (the order of UTF-8 bytes)');
  assert.ok(aliasTail.includes('елки палки') && aliasTail.includes('ete') && aliasTail.includes('𝒜𝒷cd'));
  assert.equal(aliasTail.filter(t => t === 'beta').length, 1, 'duplicates from several spellings are one name');
  const same = (a, b, label) => { assert.deepEqual(a, b, label); assert.deepEqual(Index.planFilmSearchReplace(a), Index.planFilmSearchReplace(b), label + ' (replacement statements)'); };
  // Every permutation of a small alias set, and shuffles of the large one, give identical names, terms, sort and replacement rows.
  const permute = list => list.length < 2 ? [list] : list.flatMap((item, i) => permute([...list.slice(0, i), ...list.slice(i + 1)]).map(rest => [item, ...rest]));
  for (const order of permute(['Beta', 'alpha', 'Ёлки', 'ALPHA', '𝒜𝒷cd', 'été'])) same(Index.buildFilmSearchRows({filmId: 'film:q', displayTitle: 'Beta', aliases: order}), Index.buildFilmSearchRows({filmId: 'film:q', displayTitle: 'Beta', aliases: ['Beta', 'alpha', 'Ёлки', 'ALPHA', '𝒜𝒷cd', 'été']}), 'permutation ' + JSON.stringify(order));
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  for (let round = 0; round < 50; round += 1) {
    const shuffled = [...aliases].sort(() => (next() % 3) - 1);
    same(Index.buildFilmSearchRows({filmId: 'film:p', displayTitle: 'Ёжик в тумане', originalTitle: 'Hedgehog', aliases: shuffled}), reference, 'shuffle ' + round);
  }
  // Code point order differs from UTF-16 order for astral characters: U+1D49C sorts after U+FF21 by code point, before it by code unit.
  const astral = Index.buildFilmSearchRows({filmId: 'film:r', aliases: ['\u{1D49C}x', '\uFF21x'.toLowerCase(), '\uFF5Ax']}).names.map(n => n.text);
  assert.deepEqual(astral, [...astral].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), 'order is UTF-8 byte order');
  // The same name from several sources is one name whichever source lists it; precedence of title and original is fixed.
  assert.deepEqual(Index.buildFilmSearchRows({filmId: 'film:s', displayTitle: 'A B', originalTitle: 'a-b', aliases: ['A  B']}).names, [{nameId: 0, text: 'a b', srcMask: 7}]);
  assert.deepEqual(Index.buildFilmSearchRows({filmId: 'film:s', displayTitle: null, originalTitle: 'Z', aliases: ['A']}).names.map(n => [n.nameId, n.text, n.srcMask]), [[0, 'z', 2], [1, 'a', 4]], 'no title: the original is ordinal 0, aliases follow');
}

// ---- Fixture corpus: the S1 conformance Films plus a production-shaped spread -------------------------------------------------
const films = new Map();
for (const group of fixture.sameName) for (const [id, titles] of Object.entries(group.films)) films.set('film:' + id, {displayTitle: titles[0], originalTitle: titles[1] ?? null, aliases: titles.slice(2)});
for (const row of fixture.bestMatch) films.set('film:bm' + films.size, {displayTitle: row.names[0], originalTitle: row.names[1] ?? null, aliases: row.names.slice(2)});
const extra = [
  ['Ёлки', 'Yolki', ['Елки 2010']], ['Амели', 'Le Fabuleux Destin d’Amélie Poulain', ['Amélie', 'Amelie']], ['Zażółć gęślą jaźń', null, []], ['Dr. Strangelove', 'Dr. Strangelove or: How I Learned to Stop Worrying', []],
  ['28 дней спустя', '28 Days Later', ['28 days']], ['A B', 'AB', ['a b c']], ['Hedgehog', null, ['Hedgehog in the Fog']], [null, 'Original only', []], [null, null, ['Alias only title']], ['Ёж', 'Ёж', ['ёж']],
  ['Фильм', 'Film', ['Кино', 'Movie']], ['The Fog', 'The Fog', []], ['Fog', 'Brouillard', []], ['𝒜𝒷cd 𝒜𝒷', null, []], ['Il était une fois', 'Once Upon a Time', ['C’era una volta']],
];
extra.forEach(([displayTitle, originalTitle, aliases], i) => films.set('film:x' + i, {displayTitle, originalTitle, aliases}));
for (let i = 0; i < 60; i += 1) films.set('film:g' + String(i).padStart(3, '0'), {displayTitle: `Фильм номер ${i} о ${['море', 'лесе', 'городе'][i % 3]}`, originalTitle: `Movie number ${i} about the ${['sea', 'forest', 'city'][i % 3]}`, aliases: i % 5 ? [] : [`Alt ${i} title`]});

const db = d1Standin(full, {maxBinds: Index.D1_MAX_BOUND_PARAMETERS}); // as D1: more than 100 bound parameters in one statement fails
exec(full, "DELETE FROM film WHERE id='film:1'");
for (const id of films.keys()) exec(full, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${lit(id)},1,NULL,'2026-12-05T00:00:00.000Z')`);
const plans = new Map();
for (const [id, film] of films) {
  const rows = Index.buildFilmSearchRows({filmId: id, ...film});
  const statements = Index.planFilmSearchReplace(rows);
  plans.set(id, statements);
  for (const s of statements) {
    assert.ok(s.params.length <= Index.D1_MAX_BOUND_PARAMETERS, 'bound parameters stay within the D1 limit');
    assert.ok(new TextEncoder().encode(s.sql).length <= Index.D1_MAX_STATEMENT_BYTES);
  }
  await db.batch(statements.map(s => db.prepare(s.sql).bind(...s.params)));
}
const termRows = count(full, 'film_search_term');
assert.equal(count(full, 'film_search_sort'), films.size, 'exactly one sort row per Film');
for (const row of sql(full, 'SELECT film_id, COUNT(*) AS n FROM film_search_term GROUP BY film_id')) assert.equal(row.n, Index.buildFilmSearchRows({filmId: row.film_id, ...films.get(row.film_id)}).terms.length, row.film_id + ': stored rows equal the builder rows');
assert.equal(sql(full, 'SELECT COUNT(DISTINCT film_id) AS n FROM film_search_term')[0].n, [...films.values()].filter(f => Index.buildFilmSearchRows({filmId: 'film:z', ...f}).terms.length).length, 'every Film with a name has rows');
console.log(`film-search-index fixture: ${films.size} Films, ${termRows} term rows (${(termRows / films.size).toFixed(1)} rows/Film; a measurement of this synthetic corpus, not a quota)`);
// Every term row carries the name_id of an existing name row of its Film, and every name row's mask is the union of its sources.
assert.equal(Number(sql(full, "SELECT COUNT(*) AS n FROM film_search_term t WHERE kind<>'name' AND NOT EXISTS (SELECT 1 FROM film_search_term n WHERE n.kind='name' AND n.film_id=t.film_id AND n.name_id=t.name_id AND n.src_mask=t.src_mask)")[0].n), 0, 'every gram and token row names a name row of the same Film and mask');

// ---- Oracle: the SQL candidate drivers + full-name verification equal the S1 semantics (the SET of matching Films and each best tier). It defines no result order: ordering, cursors and the default driver are S5. ----
// The verification step reads the CURRENT full name from the stored `name` row, so every call reads the rows again (never a map built before a write).
const loadNames = () => {
  const map = new Map();
  for (const row of sql(full, "SELECT film_id,name_id,term,src_mask FROM film_search_term WHERE kind='name' ORDER BY film_id,name_id")) {
    if (!map.has(row.film_id)) map.set(row.film_id, []);
    map.get(row.film_id)[row.name_id] = {text: row.term, mask: row.src_mask};
  }
  return map;
};
const upper = prefix => prefix + '\u{10FFFF}';
function driverResults(query) {
  const nameText = loadNames();
  const parsed = Search.parseFilmSearchQuery(query);
  if (!parsed.tokens.length) return new Map();
  const best = new Map();
  const consider = (filmId, nameId, tier) => { const cur = best.get(filmId); if (!cur || tier < cur.tier || (tier === cur.tier && nameId < cur.nameId)) best.set(filmId, {tier, nameId}); };
  for (const r of sql(full, `SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=${lit(parsed.normalized)}`)) consider(r.film_id, r.name_id, 1);
  for (const r of sql(full, `SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term>=${lit(parsed.normalized)} AND term<${lit(upper(parsed.normalized))}`)) consider(r.film_id, r.name_id, parsed.normalized === nameText.get(r.film_id)[r.name_id].text ? 1 : 2);
  const long = parsed.tokens.find(t => Array.from(t).length >= Search.FILM_SEARCH_SUBSTRING_MIN);
  let candidates;
  if (long) { const gram = Array.from(long).slice(0, 3).join(''); candidates = sql(full, `SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term=${lit(gram)} ORDER BY film_id,name_id`); }
  else { const first = parsed.tokens[0]; candidates = sql(full, `SELECT film_id,name_id FROM film_search_term WHERE kind='token' AND term>=${lit(first)} AND term<${lit(upper(first))} ORDER BY term,film_id,name_id`); }
  for (const r of candidates) if (Search.filmSearchNameMatches(nameText.get(r.film_id)[r.name_id].text, parsed.tokens)) consider(r.film_id, r.name_id, 3);
  return best;
}
const oracle = query => {
  const parsed = Search.parseFilmSearchQuery(query);
  const out = new Map();
  for (const [id, film] of films) {
    const match = Search.filmSearchBestMatch(Index.buildFilmSearchRows({filmId: id, ...film}).names.map(n => n.text), parsed);
    if (match) out.set(id, {tier: match.tier, nameId: match.nameIndex});
  }
  return out;
};
const queries = new Set(['', ' ', 'fog', 'fog city', 'ежик туман', 'hedgehog туман', 'ежик hedgehog', 'a', 'a b', 'ab', 'в', 'ум', 'уман', 'ёж', 'еж', '28', '28 d', 'amelie', 'amélie', 'zażółć', 'zazołc', 'сто', 'кино', 'movie number 1', 'alias only', 'only', 'film', 'the fog', '𝒜𝒷', '𝒷cd', 'ночь', 'x', 'dr', 'dr strangelove or', 'number', 'номер 1 о', 'alt 10', 'alt', 'a b c', 'c era', 'была', 'ь']);
for (const group of fixture.sameName) for (const c of group.cases) queries.add(c.query);
for (const row of fixture.match) { queries.add(row.query); queries.add(row.name); }
for (const film of films.values()) for (const title of [film.displayTitle, film.originalTitle, ...film.aliases]) {
  const n = Search.normalizeFilmSearchText(title); if (!n) continue;
  queries.add(n); queries.add(n.slice(0, 2)); queries.add(n.slice(0, 5)); queries.add(n.slice(2, 6)); queries.add(n.slice(-4)); queries.add(n.split(' ').slice(0, 2).join(' ')); queries.add(n.split(' ').reverse().join(' '));
}
let checked = 0;
for (const query of queries) {
  const expected = oracle(query), actual = driverResults(query);
  assert.deepEqual([...actual].sort(), [...expected].sort(), `driver results equal the oracle for ${JSON.stringify(query)}`);
  checked += 1;
}
console.log(`film-search-index oracle: ${checked} queries, driver results equal the S1 semantics`);
// The tier recovered from the rows carries provenance: the matched name's src_mask names title, original or alias.
{
  const hit = driverResults('hedgehog in the fog').get('film:f1');
  assert.deepEqual(hit, {tier: 1, nameId: 1});
  assert.equal(loadNames().get('film:f1')[1].mask, Index.FILM_SEARCH_SRC_ORIGINAL, 'the exact name positions a result and its mask says: original title');
}

// ---- Query plans on the real schema (every driver is a keyset range of one index; no temp B-tree) ---------------------------------
const plans2 = {
  exact: plan(full, "SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term='fog'"),
  prefix: plan(full, "SELECT term,film_id,name_id FROM film_search_term WHERE kind='name' AND term>='fog' AND term<'foh' ORDER BY term,film_id,name_id"),
  gram: plan(full, "SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term='fog' AND (film_id,name_id)>('film:f1',0) ORDER BY film_id,name_id LIMIT 100"),
  token: plan(full, "SELECT term,film_id,name_id FROM film_search_term WHERE kind='token' AND term>='fo' AND term<'fp' ORDER BY term,film_id,name_id"),
  verifyName: plan(full, "SELECT term FROM film_search_term WHERE kind='name' AND film_id='film:f1' AND name_id=1"),
  byFilm: plan(full, "SELECT kind,name_id FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id='film:f1' AND kind='name' ORDER BY name_id"),
  noEarlierName: plan(full, "SELECT 1 FROM film_search_term WHERE kind='name' AND film_id='film:f1' AND name_id<1 LIMIT 1"),
  noEarlierGram: plan(full, "SELECT 1 FROM film_search_term WHERE kind='gram' AND term='fog' AND film_id='film:f1' AND name_id<1 LIMIT 1"),
  sortWalk: plan(full, "SELECT film_id FROM film_search_sort WHERE (unnamed,sort_key,film_id)>(0,'fog','film:f1') ORDER BY unnamed,sort_key,film_id LIMIT 25"),
  sortBrowse: plan(full, 'SELECT film_id FROM film_search_sort ORDER BY unnamed,sort_key,film_id LIMIT 25'),
  sortProbe: plan(full, "SELECT sort_key FROM film_search_sort WHERE film_id='film:f1'"),
  replaceTerms: plan(full, "DELETE FROM film_search_term WHERE film_id='film:f1'"),
  replaceSort: plan(full, "DELETE FROM film_search_sort WHERE film_id='film:f1'"),
};
assert.match(plans2.exact, /SEARCH film_search_term USING PRIMARY KEY \(kind=\? AND term=\?\)/);
assert.match(plans2.prefix, /USING PRIMARY KEY \(kind=\? AND term>\? AND term<\?\)/);
assert.match(plans2.gram, /USING PRIMARY KEY \(kind=\? AND term=\? AND \(film_id,name_id\)>\(\?,\?\)\)/);
assert.match(plans2.token, /USING PRIMARY KEY \(kind=\? AND term>\? AND term<\?\)/);
assert.match(plans2.verifyName, /USING (COVERING )?INDEX film_search_term_by_film \(film_id=\? AND kind=\? AND name_id=\?\)/);
assert.match(plans2.byFilm, /USING COVERING INDEX film_search_term_by_film \(film_id=\? AND kind=\?\)/);
assert.match(plans2.noEarlierName, /film_search_term_by_film \(film_id=\? AND kind=\? AND name_id<\?\)/);
assert.match(plans2.noEarlierGram, /USING PRIMARY KEY \(kind=\? AND term=\? AND film_id=\? AND name_id<\?\)/);
assert.match(plans2.sortWalk, /COVERING INDEX film_search_sort_order/);
assert.match(plans2.sortBrowse, /COVERING INDEX film_search_sort_order/);
assert.match(plans2.sortProbe, /USING PRIMARY KEY \(film_id=\?\)/);
assert.match(plans2.replaceTerms, /USING (COVERING )?INDEX film_search_term_by_film \(film_id=\?\)/);
assert.match(plans2.replaceSort, /USING PRIMARY KEY \(film_id=\?\)/);
for (const [label, text] of Object.entries(plans2)) assert.doesNotMatch(text, /TEMP B-TREE/, `${label}: no temporary sort`);
for (const [label, text] of Object.entries(plans2)) if (label !== 'sortBrowse') assert.doesNotMatch(text, /SCAN film_search/, `${label}: no scan`);
assert.match(plans2.sortBrowse, /SCAN film_search_sort USING COVERING INDEX film_search_sort_order/, 'browse walks the sort index in order and stops at the LIMIT');

// ---- Unit replace, merge and rebuild feasibility (S2 feasibility only: the production merge writers, owner fencing and alias preservation are S3) --
const snapshot = () => sql(full, 'SELECT * FROM film_search_term ORDER BY kind,term,film_id,name_id');
const apply = plan => db.batch(plan.map(s => db.prepare(s.sql).bind(...s.params)));
const storedTerms = id => sql(full, `SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id=${lit(id)} ORDER BY kind,term,name_id`);
const storedSort = id => sql(full, `SELECT film_id,sort_key,unnamed FROM film_search_sort WHERE film_id=${lit(id)}`);
const expectedTerms = id => Index.buildFilmSearchRows({filmId: id, ...films.get(id)}).terms.map(t => ({kind: t.kind, term: t.term, name_id: t.nameId, src_mask: t.srcMask})).sort((a, b) => (a.kind + '\u0000' + a.term + '\u0000' + String(a.name_id).padStart(9, '0')).localeCompare(b.kind + '\u0000' + b.term + '\u0000' + String(b.name_id).padStart(9, '0'), 'en'));
const sameAsAuthority = id => {
  const built = Index.buildFilmSearchRows({filmId: id, ...films.get(id)});
  const key = r => [r.kind, r.term, r.name_id].join('\u0000');
  assert.deepEqual(storedTerms(id).map(key).sort(), expectedTerms(id).map(key).sort(), id + ': stored terms equal a rebuild from the authoritative inputs');
  assert.deepEqual(storedTerms(id).map(r => [key(r), r.src_mask]).sort(), expectedTerms(id).map(r => [key(r), r.src_mask]).sort(), id + ': stored masks equal a rebuild');
  assert.deepEqual(storedSort(id), [{film_id: id, sort_key: built.sort.sortKey, unnamed: built.sort.unnamed}], id + ': stored sort row equals a rebuild');
};
const sameAsOracle = list => { for (const q of list) assert.deepEqual([...driverResults(q)].sort(), [...oracle(q)].sort(), `driver equals the oracle on current rows for ${JSON.stringify(q)}`); };
const addFilm = async (id, film) => { films.set(id, film); exec(full, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${lit(id)},1,NULL,'2026-12-05T00:00:00.000Z')`); await apply(Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: id, ...film}))); sameAsAuthority(id); };
{
  // Idempotent rebuild: replacing a Film's rows with the same builder output changes nothing.
  const base = snapshot();
  for (const id of ['film:f1', 'film:x1', 'film:x7']) await apply(plans.get(id));
  assert.deepEqual(snapshot(), base, 'rebuild from authority reproduces the same rows');
  // An edited name set: the stale alias is gone, the new alias is found, the other Films are untouched, and the rows equal a rebuild of the new authority.
  films.get('film:f1').aliases = ['Stale Alias Qwerty'];
  await apply(Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:f1', ...films.get('film:f1')})));
  assert.deepEqual([...driverResults('qwerty').keys()], ['film:f1']);
  const others = sql(full, "SELECT * FROM film_search_term WHERE film_id<>'film:f1' ORDER BY kind,term,film_id,name_id");
  films.get('film:f1').aliases = ['Zzyzx Road'];
  await apply(Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:f1', ...films.get('film:f1')})));
  assert.deepEqual(sql(full, "SELECT * FROM film_search_term WHERE film_id<>'film:f1' ORDER BY kind,term,film_id,name_id"), others, 'other Films are untouched');
  assert.equal(driverResults('qwerty').size, 0, 'the stale alias no longer finds the Film');
  assert.deepEqual([...driverResults('zzyzx road').keys()], ['film:f1'], 'the new alias finds it');
  sameAsAuthority('film:f1');
  sameAsOracle(['qwerty', 'zzyzx', 'zzyzx road', 'hedgehog in the fog', 'ежик туман']);

  // Merge. A source with a unique display title, original title and alias is found before the merge; after it only the survivor is found by every old name.
  await addFilm('film:ms', {displayTitle: 'Уникальный Исходник', originalTitle: 'Unique Source Original', aliases: ['Source Only Alias']});
  await addFilm('film:mv', {displayTitle: 'Выживший', originalTitle: 'Survivor Film', aliases: []});
  const oldNames = ['исходник', 'уникальный исходник', 'unique source', 'source only alias', 'rce only alias'];
  for (const q of oldNames) assert.deepEqual([...driverResults(q).keys()], ['film:ms'], 'before the merge the source is found by ' + q);
  assert.equal(driverResults('survivor').has('film:mv'), true);
  sameAsOracle([...oldNames, 'survivor', 'выживший']);
  const beforeAll = snapshot();
  const beforeSort = sql(full, 'SELECT * FROM film_search_sort ORDER BY film_id');
  const survivorAfter = {...films.get('film:mv'), aliases: ['Уникальный Исходник', 'Unique Source Original', 'Source Only Alias']};
  const mergeBatch = (extra) => [...Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:mv', ...survivorAfter})), ...extra];
  const prep = (sqlText, ...params) => ({sql: sqlText, params});
  // Foreign keys are enforced: deleting the source Film while its term or sort rows remain fails and rolls the WHOLE batch back (the survivor rebuild too).
  await assert.rejects(apply(mergeBatch([prep('DELETE FROM film WHERE id = ?', 'film:ms')])), /FOREIGN KEY|constraint/i, 'a Film with remaining index rows cannot be deleted');
  assert.deepEqual(snapshot(), beforeAll, 'the failed merge rolled back the survivor rebuild');
  assert.deepEqual(sql(full, 'SELECT * FROM film_search_sort ORDER BY film_id'), beforeSort, 'and the sort rows');
  assert.equal(count(full, "film WHERE id='film:ms'"), 1);
  // Deleting only the term rows still leaves the sort row: also refused, and nothing changes.
  await assert.rejects(apply(mergeBatch([prep('DELETE FROM film_search_term WHERE film_id = ?', 'film:ms'), prep('DELETE FROM film WHERE id = ?', 'film:ms')])), /FOREIGN KEY|constraint/i, 'the sort row also blocks the Film delete');
  assert.deepEqual(snapshot(), beforeAll);
  // The complete merge batch, in the same transaction: survivor rebuilt, source term and sort rows removed, source Film deleted.
  await apply(mergeBatch([prep('DELETE FROM film_search_term WHERE film_id = ?', 'film:ms'), prep('DELETE FROM film_search_sort WHERE film_id = ?', 'film:ms'), prep('DELETE FROM film WHERE id = ?', 'film:ms')]));
  films.set('film:mv', survivorAfter);
  films.delete('film:ms');
  assert.equal(count(full, "film WHERE id='film:ms'"), 0, 'the source Film is deleted');
  assert.equal(storedTerms('film:ms').length + storedSort('film:ms').length, 0, 'no term or sort row of the source remains');
  for (const q of oldNames) assert.deepEqual([...driverResults(q).keys()], ['film:mv'], 'after the merge the survivor alone is found by ' + q);
  assert.deepEqual(driverResults('survivor').get('film:mv') && 'ok', 'ok', 'the survivor keeps its own names');
  sameAsAuthority('film:mv');
  sameAsOracle([...oldNames, 'survivor', 'выживший']);
  // A rebuild from the resulting authority reproduces the same rows (terms and sort), and the sort row count is one per remaining Film.
  const settled = snapshot();
  await apply(Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:mv', ...films.get('film:mv')})));
  assert.deepEqual(snapshot(), settled, 'rebuilding the survivor changes nothing');
  assert.equal(count(full, 'film_search_sort'), films.size, 'one sort row per remaining Film');
}
// Dropping the derived projection is possible without touching any other table (retirement of the index).
{ const file = copyOf(full); exec(file, 'DROP TABLE film_search_term; DROP TABLE film_search_sort;'); assert.equal(count(file, 'film'), films.size); }

// ---- Statement limits on fixtures. The SQL text is fixed with `?` placeholders; the binding limit is 100 bound parameters; a string above the documented ------
// ---- D1 string/row size is a typed refusal (to be re-verified live before S3), never a truncation and never a product cap. ------------------------------------
{
  const long = 'длинное название '.repeat(11).trim();
  const heavy = Index.buildFilmSearchRows({filmId: 'film:heavy', displayTitle: long, originalTitle: long.slice(0, 190), aliases: Array.from({length: 120}, (_, i) => `псевдоним номер ${i} ${'слово '.repeat(8)}`)});
  const statements = Index.planFilmSearchReplace(heavy);
  assert.ok(heavy.terms.length > 2000, 'a heavy Film has thousands of rows');
  assert.ok(statements.every(s => s.params.length <= Index.D1_MAX_BOUND_PARAMETERS && s.sql.split('?').length - 1 === s.params.length));
  assert.ok(statements.every(s => new TextEncoder().encode(s.sql).length <= Index.D1_MAX_STATEMENT_BYTES), 'every returned statement is far below the SQL text limit');
  assert.equal(statements.slice(3).reduce((n, s) => n + s.params.length / 5, 0), heavy.terms.length, 'every row is inserted exactly once');
  assert.equal(statements.slice(0, 3).map(s => s.sql.split(' ')[0] + ' ' + s.sql.split(' ')[2]).join(','), 'DELETE film_search_term,DELETE film_search_sort,INSERT film_search_sort');
  // A very long but representable title is NOT rejected: 45 000 characters (90 000 bytes) per name plans and splits only by bound parameters.
  const wide = Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:wide', displayTitle: 'я'.repeat(45000), aliases: ['ю'.repeat(45000)]}));
  assert.ok(wide.every(s => s.params.length <= 100), 'a long representable name is planned');
  // Above the documented string/row size: a typed refusal for the sort statement, for a term statement, and nothing is truncated.
  const huge = 'я'.repeat(1100000);
  assert.throws(() => Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:huge', displayTitle: huge})), /film_search_index_row_too_large/, 'the sort row is checked too');
  assert.throws(() => Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:huge', displayTitle: 'ok', aliases: [huge]})), /film_search_index_row_too_large/, 'an oversized alias is refused in its term statement');
  assert.throws(() => Index.planFilmSearchReplace({filmId: 'film:' + 'x'.repeat(2000001), terms: [], sort: {sortKey: 'a', unnamed: 0}}), /film_search_index_row_too_large/, 'the delete statements are checked as well');
  assert.equal(Index.D1_MAX_ROW_BYTES, 2000000);
}

// ---- Inert delivery: no runtime path imports the builder, the build does not serve it, old paths are unchanged -----------------------
{
  const importers = [];
  for (const dir of ['src', 'public']) {
    const walk = path => fs.readdirSync(path, {withFileTypes: true}).forEach(entry => {
      const file = path + '/' + entry.name;
      if (entry.isDirectory()) return walk(file);
      if (/\.(m?js|html)$/.test(entry.name) && file !== 'src/domain/film-search-index.js' && file !== 'src/film-search-reader.js' && file !== 'src/film-search-index-writer.js' && /film-search-index|film_search_(term|sort)/.test(fs.readFileSync(file, 'utf8'))) importers.push(file);
    });
    walk(dir);
  }
  // AIR-808 S3.2b: the fenced index unit planner and the two canonical Film writers that call it (mutateFilm, writeFilmFacts) now name the index; every other path is unchanged (AIR-808 S3.3 to S3.6 wire the remaining writers, AIR-809 S5 the route).
  // AIR-876 S3b: the bounded localization reconciler also names the index — with both tables present it plans the expected unit through the shared planner for its index-only outcome and parity report (dormant, unrouted; proved in tests/film-localization-reconciler-index.mjs and tests/film-search-index-schema-states.mjs).
  // AIR-1195 (ADR 0311): the owner removal writer plans the Film's unit inside its own decision batch.
  // AIR-1224: the archive import's last step reads the stored name terms as one more reason to leave a Film's marks (tests/letterboxd-archive-job.mjs).
  // AIR-877 S4: the backfill operator and its MCP tool listing, which named the index, were retired by AIR-971.
  assert.deepEqual(importers.sort(), ['src/canonical-film-writers.js', 'src/canonical-mutations.js', 'src/canonical-person-owner-preview.js', 'src/film-admission-unified.js', 'src/film-admission.js', 'src/film-localization-projection.js', 'src/film-localization-reconciler.js', 'src/film-removal-owner.js', 'src/film-search-index-unit.js', 'src/letterboxd-archive-reconcile.js', 'src/localization-sources.js', 'src/owner-review-d1.js'], 'no runtime path reads, writes or imports the index yet (S3 and S5 do) beyond the covered writers, the S3b reconciler and the dark S5a reader (AIR-809, unrouted and proved inert); the inert seam src/film-search-index-writer.js is the only other file that names it (AIR-808 slice 1)');
  // the bundle scopes the builder, the seam and the unit planner only as dependencies of the canonical writers; nothing is served
  assert.equal((fs.readFileSync('build.mjs', 'utf8').match(/src\/(?:domain\/)?film-search-index[a-z-]*\.js/g) || []).length, 3, 'the bundle scopes exactly the builder, the seam and the unit planner');
  assert.equal(fs.readFileSync('src/domain/film-search-index.js', 'utf8').match(/^import .*$/gm).join('\n'), "import {normalizeFilmSearchText} from './film-search.js';", 'the builder depends on S1 only');
}
console.log('migration-0060-film-search-index: ok');
