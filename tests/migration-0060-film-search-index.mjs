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
assert.equal(migrated().length > 0, true);
assert.equal(version(migrated()), 60, 'the full chain ends at 60');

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
console.log(`film-search-index fixture: ${films.size} Films, ${termRows} term rows (${(termRows / films.size).toFixed(1)} rows/Film; a measurement of this synthetic corpus, not a quota)`);
// Every term row carries the name_id of an existing name row of its Film, and every name row's mask is the union of its sources.
assert.equal(Number(sql(full, "SELECT COUNT(*) AS n FROM film_search_term t WHERE kind<>'name' AND NOT EXISTS (SELECT 1 FROM film_search_term n WHERE n.kind='name' AND n.film_id=t.film_id AND n.name_id=t.name_id AND n.src_mask=t.src_mask)")[0].n), 0, 'every gram and token row names a name row of the same Film and mask');

// ---- Oracle: the SQL candidate drivers + full-name verification equal the S1 semantics on every query ---------------------------
const nameText = new Map(); // film -> [{text}] read back from the stored `name` rows (the verification step reads the full name from the row)
for (const row of sql(full, "SELECT film_id,name_id,term,src_mask FROM film_search_term WHERE kind='name' ORDER BY film_id,name_id")) {
  if (!nameText.has(row.film_id)) nameText.set(row.film_id, []);
  nameText.get(row.film_id)[row.name_id] = {text: row.term, mask: row.src_mask};
}
const upper = prefix => prefix + '\u{10FFFF}';
function driverResults(query) {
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
  assert.equal(nameText.get('film:f1')[1].mask, Index.FILM_SEARCH_SRC_ORIGINAL, 'the exact name positions a result and its mask says: original title');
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

// ---- Unit replace, merge and rebuild feasibility -----------------------------------------------------------------------------
const snapshot = () => sql(full, 'SELECT * FROM film_search_term ORDER BY kind,term,film_id,name_id');
const filmRowsOf = id => sql(full, `SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id=${lit(id)} ORDER BY kind,term,name_id`);
{
  // Idempotent rebuild from authority: replacing a Film's rows with the same builder output changes nothing.
  const base = snapshot();
  for (const id of ['film:f1', 'film:x1', 'film:x7']) await db.batch(plans.get(id).map(s => db.prepare(s.sql).bind(...s.params)));
  assert.deepEqual(snapshot(), base, 'rebuild from authority reproduces the same rows');
  // A changed name set replaces exactly that Film's rows: a stale alias is gone, a new alias is found, other Films are untouched.
  const others = sql(full, "SELECT * FROM film_search_term WHERE film_id<>'film:f1' ORDER BY kind,term,film_id,name_id");
  const edited = Index.buildFilmSearchRows({filmId: 'film:f1', displayTitle: 'Ёжик в тумане', originalTitle: 'Hedgehog in the Fog', aliases: ['Zzyzx Road']});
  await db.batch(Index.planFilmSearchReplace(edited).map(s => db.prepare(s.sql).bind(...s.params)));
  assert.deepEqual(sql(full, "SELECT * FROM film_search_term WHERE film_id<>'film:f1' ORDER BY kind,term,film_id,name_id"), others, 'other Films are untouched');
  assert.equal(filmRowsOf('film:f1').some(r => r.term === 'zzyzx road'), true);
  // Merge: the survivor takes the source's names as aliases and is rebuilt; the source's rows are removed; old names find the survivor only.
  const source = films.get('film:x1'), survivor = films.get('film:x0');
  const merged = Index.buildFilmSearchRows({filmId: 'film:x0', ...survivor, aliases: [...survivor.aliases, source.displayTitle, source.originalTitle, ...source.aliases]});
  await db.batch([...Index.planFilmSearchReplace(merged).map(s => db.prepare(s.sql).bind(...s.params)), db.prepare('DELETE FROM film_search_term WHERE film_id = ?').bind('film:x1'), db.prepare('DELETE FROM film_search_sort WHERE film_id = ?').bind('film:x1')]);
  assert.equal(filmRowsOf('film:x1').length, 0);
  assert.equal(count(full, 'film_search_sort'), films.size - 1, 'the merge batch removed the source sort row and kept one row for every other Film');
}
assert.equal(Number(sql(full, "SELECT COUNT(*) AS n FROM film_search_sort WHERE film_id='film:x1'")[0].n), 0, 'the merged-away Film has no sort row');
assert.equal(Number(sql(full, "SELECT COUNT(*) AS n FROM film_search_term WHERE film_id='film:x1'")[0].n), 0, 'the merged-away Film has no term row');
assert.equal(driverResults('елки 2010').has('film:x0'), true, 'an old alias of the source finds the survivor');
assert.equal(driverResults('elki').has('film:x1'), false);
// Dropping the derived projection is possible without touching any other table (retirement of the index).
{ const file = copyOf(full); exec(file, 'DROP TABLE film_search_term; DROP TABLE film_search_sort;'); assert.equal(count(file, 'film'), films.size); }

// ---- D1 statement limits on fixtures: chunks respect 100 bound parameters and 100 000 bytes; an unusually long name set still plans ---
{
  const long = 'длинное название '.repeat(11).trim();
  const heavy = Index.buildFilmSearchRows({filmId: 'film:heavy', displayTitle: long, originalTitle: long.slice(0, 190), aliases: Array.from({length: 120}, (_, i) => `псевдоним номер ${i} ${'слово '.repeat(8)}`)});
  const statements = Index.planFilmSearchReplace(heavy);
  assert.ok(heavy.terms.length > 2000, 'a heavy Film has thousands of rows');
  assert.ok(statements.every(s => s.params.length <= 100 && s.sql.split('?').length - 1 === s.params.length));
  assert.equal(statements.slice(3).reduce((n, s) => n + s.params.length / 5, 0), heavy.terms.length, 'every row is inserted exactly once');
  assert.equal(statements.slice(0, 3).map(s => s.sql.split(' ')[0] + ' ' + s.sql.split(' ')[2]).join(','), 'DELETE film_search_term,DELETE film_search_sort,INSERT film_search_sort');
  // A single statement never exceeds the byte limit even when names are very long (only a hard provider limit, not a product cap).
  const wide = Index.buildFilmSearchRows({filmId: 'film:wide', displayTitle: 'я'.repeat(45000), aliases: ['ю'.repeat(45000)]});
  const wideStatements = Index.planFilmSearchReplace(wide);
  assert.ok(wideStatements.every(s => new TextEncoder().encode(s.sql).length + s.params.reduce((n, p) => n + (typeof p === 'string' ? new TextEncoder().encode(p).length : 8), 0) <= Index.D1_MAX_STATEMENT_BYTES));
  assert.throws(() => Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:huge', displayTitle: 'я'.repeat(60000)})), /film_search_index_row_too_large/, 'a row beyond the statement limit is a typed failure, never truncated');
  const rowsPerFilm = termRows / films.size;
  assert.ok(rowsPerFilm > 5 && rowsPerFilm < 200, 'sanity of the measured rows/Film (a measurement, not a quota)');
}

// ---- Inert delivery: no runtime path imports the builder, the build does not serve it, old paths are unchanged -----------------------
{
  const importers = [];
  for (const dir of ['src', 'public']) {
    const walk = path => fs.readdirSync(path, {withFileTypes: true}).forEach(entry => {
      const file = path + '/' + entry.name;
      if (entry.isDirectory()) return walk(file);
      if (/\.(m?js|html)$/.test(entry.name) && file !== 'src/domain/film-search-index.js' && /film-search-index|film_search_(term|sort)/.test(fs.readFileSync(file, 'utf8'))) importers.push(file);
    });
    walk(dir);
  }
  assert.deepEqual(importers, [], 'no runtime path reads, writes or imports the index yet (S3 and S5 do)');
  assert.equal(/film-search-index/.test(fs.readFileSync('build.mjs', 'utf8')), false, 'no served asset and no Worker bundle entry');
  assert.equal(fs.readFileSync('src/domain/film-search-index.js', 'utf8').match(/^import .*$/gm).join('\n'), "import {normalizeFilmSearchText} from './film-search.js';", 'the builder depends on S1 only');
}
console.log('migration-0060-film-search-index: ok');
