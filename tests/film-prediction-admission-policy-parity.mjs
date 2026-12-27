// AIR-896: can the content policy (ADR 0154: documentary / concert, `policyExcludedPresentedFilm` over `admissionPolicy`) be evaluated EXACTLY in SQL over the existing Film fields, and does any
// persisted fact tell a Film mint from an attach? PINNED to the migration prefix through 0083. L0: real migrated sqlite stand-in, no production read. It decides no rule and changes no code.
// Result: (1) a NAIVE SQL predicate diverges from the code on the inputs the code normalizes (Unicode case, NFKC, punctuation): naive SQL is not the answer, and that divergence is not a proof that no exact SQL exists;
// (2) the exact-name / ASCII-exact SQL of canonicalPolicyRelation equals the code wherever it decides (every canonical genre combination here; the text cases in film-prediction-admission-provider.mjs) and leaves a
// stated remainder typed unknown (a CONSERVATIVE narrowing, not a limit of SQLite for ASCII); (3) the receipt row stores no mint/attach discriminator, so a mint time is not provable from it.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {policyExcludedPresentedFilm} from '../src/presented-film-policy.js';
import {TMDB_GENRES} from '../src/catalog-enrichment-plan.js';
import fs from 'node:fs';
import vm from 'node:vm';
import {canonicalPolicyRelation, POLICY_PHRASES} from '../src/film-prediction-admission-provider.js';

const file = migrated(83);
const q = text => text.replace(/'/g, "''");
const fixtures = [
  {id: 'film:f1', label: 'documentary id', genres: [{id: 99, name: 'Documentary'}], title: 'A', overview: ''},
  {id: 'film:f2', label: 'documentary ascii name', genres: ['Documentary'], title: 'B', overview: ''},
  {id: 'film:f3', label: 'documentary Cyrillic upper case', genres: ['Документальный'], title: 'C', overview: ''},
  {id: 'film:f4', label: 'documentary fullwidth (NFKC)', genres: ['ＤＯＣＵＭＥＮＴＡＲＹ'], title: 'D', overview: ''},
  {id: 'film:f5', label: 'feature', genres: [{id: 18, name: 'Drama'}], title: 'E', overview: ''},
  {id: 'film:f6', label: 'music + plain phrase', genres: [{id: 10402, name: 'Music'}], title: 'Queen Live at Wembley', overview: ''},
  {id: 'film:f7', label: 'music + punctuated phrase', genres: [{id: 10402, name: 'Music'}], title: 'Queen: Live - at Wembley', overview: ''},
  {id: 'film:f8', label: 'music + phrase in an alias only', genres: [{id: 10402, name: 'Music'}], title: 'Q', aliases: ['Queen — LIVE at Wembley'], overview: ''},
];
for (const f of fixtures) {
  sql(file, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${f.id}',1,'${q(f.title)}','t')`);
  sql(file, `INSERT INTO film_metadata (film_id,schema_version,synopsis,genres_json,payload_json,updated_at) VALUES ('${f.id}',1,'${q(f.overview)}','${q(JSON.stringify(f.genres))}','{}','t')`);
  for (const alias of f.aliases || []) sql(file, `INSERT INTO film_alias (film_id,kind,value) VALUES ('${f.id}','alias','${q(alias)}')`);
}
// The naive SQL a provider could write over the existing fields: documentary by id or lower-cased name, concert by a lower-cased LIKE of the performance phrase in title, original title, aliases and synopsis.
const NAIVE = `SELECT f.id AS id,
 (EXISTS (SELECT 1 FROM json_each(m.genres_json) j WHERE (j.type='object' AND json_extract(j.value,'$.id')=99) OR lower(CASE WHEN j.type='object' THEN json_extract(j.value,'$.name') ELSE j.value END) IN ('documentary','документальный','документальний'))
  OR (EXISTS (SELECT 1 FROM json_each(m.genres_json) j WHERE j.type='object' AND json_extract(j.value,'$.id')=10402)
      AND lower(COALESCE(f.original_title,'')||' '||COALESCE(m.synopsis,'')||' '||COALESCE((SELECT group_concat(a.value,' ') FROM film_alias a WHERE a.film_id=f.id),'')) LIKE '%live at%')) AS excluded
 FROM film f JOIN film_metadata m ON m.film_id=f.id ORDER BY f.id`;
const naive = new Map(sql(file, NAIVE).map(row => [row.id, row.excluded === 1]));
const diverging = [];
for (const f of fixtures) {
  const code = policyExcludedPresentedFilm({title: f.title, original: f.title, aliases: f.aliases || [], genres: f.genres, overview: f.overview});
  if (code !== naive.get(f.id)) diverging.push(f.label);
}
assert.deepEqual(diverging, ['documentary Cyrillic upper case', 'documentary fullwidth (NFKC)', 'music + punctuated phrase'],
  'the naive SQL agrees with the code on plain input and diverges on Unicode case, NFKC and punctuation normalization');
// The plain ASCII inputs agree, so the divergence is the normalization and not a wrong fixture.
for (const id of ['film:f1', 'film:f2', 'film:f5', 'film:f6', 'film:f8']) assert.equal(naive.get(id), policyExcludedPresentedFilm(((f) => ({title: f.title, original: f.title, aliases: f.aliases || [], genres: f.genres, overview: f.overview}))(fixtures.find(f => f.id === id))), id);

// CANONICAL genre names (TMDB_GENRES, English and Russian, exact spelling), every single name and every pair, with a plain title and no synopsis: where the exact-name SQL (canonicalPolicyRelation) DECIDES, it equals the
// code on every case; where it does not decide, the code's answer needs the title/alias/synopsis text, and the SQL never calls an excluded Film clear. Music or TV Movie alone is undecided (text), as is a spelling outside the vocabulary.
{
  // TMDB ru-RU also names genre 10770 'телевизионный фильм' (AIR-1201); the display dictionary does not carry that spelling.
  const names = [...Object.values(TMDB_GENRES).flat(), 'телевизионный фильм'];
  const combos = [...names.map(n => [n]), ...names.flatMap(a => names.map(b => [a, b]))];
  const inserts = combos.map((genres, i) => {
    const id = 'film:g' + i;
    return `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${id}',1,'Plain','t'); INSERT INTO film_metadata (film_id,schema_version,synopsis,genres_json,payload_json,updated_at) VALUES ('${id}',1,'','${q(JSON.stringify(genres))}','{}','t');`;
  });
  sql(file, inserts.join('\n'));
  const exact = new Map(sql(file, `SELECT film_id, policy_class FROM (${canonicalPolicyRelation().sql}) WHERE film_id LIKE 'film:g%'`).map(row => [row.film_id, row.policy_class]));
  let decided = 0, undecided = 0;
  combos.forEach((genres, i) => {
    const cls = exact.get('film:g' + i), code = policyExcludedPresentedFilm({title: 'Plain', original: 'Plain', aliases: [], genres, overview: ''});
    if (cls === null) { undecided++; return; }
    decided++;
    assert.equal(cls === 'documentary', code, 'exact SQL equals the code for ' + JSON.stringify(genres));
  });
  assert.ok(decided === combos.length && undecided === 0, `decided ${decided}, undecided ${undecided}: plain ASCII text decides every canonical genre combination`);
  // the 5 Music/TV Movie pairs and singles are undecided without text; the code decides an actual concert only from the text
  assert.equal(policyExcludedPresentedFilm({title: 'Queen Live at Wembley', original: 'Queen Live at Wembley', aliases: [], genres: ['Музыкальный'], overview: ''}), true);
}

// A TV-movie concert under the ru-RU name: title and synopsis each prove the recording, so both copies exclude it.
{
  const film = {title: 'Hall Live at the Arena', overview: 'A filmed live performance.', genres: ['телевизионный фильм']};
  sql(file, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tvru',1,'${film.title}','t'); INSERT INTO film_metadata (film_id,schema_version,synopsis,genres_json,payload_json,updated_at) VALUES ('film:tvru',1,'${film.overview}','${JSON.stringify(film.genres)}','{}','t')`);
  assert.equal(sql(file, `SELECT policy_class FROM (${canonicalPolicyRelation().sql}) WHERE film_id='film:tvru'`)[0].policy_class, 'concert');
  assert.equal(policyExcludedPresentedFilm({...film, original: film.title, aliases: []}), true);
}

// Drift guard: the phrase lists of the provider are the code's own constants.
{
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(new URL('../src/domain/resolution-acceptance.js', import.meta.url), 'utf8'), context);
  assert.deepEqual([...POLICY_PHRASES.performance], [...vm.runInContext('PERFORMANCE_PHRASES', context)]);
  assert.deepEqual([...POLICY_PHRASES.overview], [...vm.runInContext('OVERVIEW_PHRASES', context)]);
}

// The receipt row has no mint / attach discriminator: the columns of this prefix.
{
  const columns = sql(file, "SELECT name FROM pragma_table_info('canonical_write_receipt')").map(row => row.name);
  assert.deepEqual(columns.filter(name => /mint|attach|creat|first|outcome/.test(name)), ['created_at'], 'only the receipt creation time; no column says that the Film was minted');
  assert.ok(columns.includes('planned_revision') && columns.includes('applied_revision'));
}
console.log('film-prediction-admission-policy-parity: ok');
