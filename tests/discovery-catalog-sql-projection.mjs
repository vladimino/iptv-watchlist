// AIR-746: a projecting reader of the catalog (`options.project` with `options.fields`) lets D1 extract the few fields it needs from each stored payload (`json_type` + `json_extract`), instead of
// sending the 32 MB of payload text of the whole catalog to the Worker to be parsed and thrown away (65% of a steady Discovery chunk's allocation volume). Local stand-ins only: a sqlite D1 stand-in.
//
//  1. The film the projected read builds has exactly the own properties and values of the parsed payload for those fields: present, absent, explicit null, numbers, booleans, arrays, objects,
//     unicode, quotes and backslashes, a very long string. `project` therefore answers what it answered before.
//  2. The statement is one SELECT that does not return the payload; without `fields` the whole-payload statement is unchanged; `fields` without `project` is ignored.
//  3. A payload SQLite cannot parse, and a payload whose identity does not match its columns, end with the same typed `discovery_unavailable` as before.
//  4. Field names are code constants checked against a pattern: a name that is not one is never put in SQL, and the read falls back to the whole payload.
import assert from 'node:assert/strict';
import {flowWorld, sql} from './prediction-d1-flow-lib.mjs';
import * as Authority from '../src/discovery-authority.js';

const FIELDS = ['id', 'tmdbId', 'canonicalIdentity', 'title', 'original', 'aliases', 'year', 'runtime', 'movieTitles'];
const KEY = 'epg/discovered-films.json';
const copyFields = film => {const out = {}; for (const name of FIELDS) if (Object.hasOwn(film, name)) out[name] = film[name]; return out;};
const quote = value => "'" + String(value).replace(/'/g, "''") + "'";
const code = error => error?.code ?? null;

const world = await flowWorld({films: 14, policy: true, extra: n => ({overview: 'Описание ' + n, genres: ['Drama'], actors: [{id: 'a' + n}]})});
const {env, file} = world;
sql(file, 'DROP TABLE IF EXISTS discovery_epg_priority');
const identities = Object.fromEntries(sql(file, "SELECT film_id, canonical_identity, tmdb_id FROM discovery_admission WHERE state='current' ORDER BY film_id").map(row => [row.film_id, row]));
const ids = Object.keys(identities);
assert.ok(ids.length >= 12, 'the stand-in catalog has rows to rewrite');
const setPayload = (filmId, extra, {identity = true} = {}) => {
  const row = identities[filmId];
  const payload = {id: filmId, tmdbId: row.tmdb_id, canonicalIdentity: identity ? row.canonical_identity : 'tmdb:other', ...extra};
  sql(file, `UPDATE discovery_admission SET payload_json=${quote(JSON.stringify(payload))} WHERE film_id=${quote(filmId)}`);
};
const long = 'я'.repeat(50000);
const cases = [
  {title: 'Полный', original: 'Full', aliases: ['A', 'Б'], year: 1999, runtime: 100, movieTitles: ['M1', 'M2'], overview: 'не выбирается', actors: [{id: 'x'}]},
  {title: 'Без original и aliases', year: 2001},
  {title: 'Явные null', original: null, aliases: null, year: null, runtime: null, movieTitles: null},
  {title: 'Типы', year: '1999', runtime: 99.5, aliases: [], movieTitles: ['с "кавычками"', "и 'апострофами'", 'и \\ слэшем', '😀 emoji', 'перевод\nстроки']},
  {title: 'Булевы и объекты', year: true, runtime: false, original: {nested: [1, {a: null}]}, aliases: [{id: 1}]},
  {title: long, original: long.slice(0, 10), aliases: [long.slice(0, 100)]},
  {title: 'Нули', year: 0, runtime: 0, original: '', aliases: ['']},
  {title: 'Лишние поля', unknown: {deep: [1, 2, 3]}, 'with.dot': 1, aliasesExtra: 'no', year: 2020},
];
for (const [index, extra] of cases.entries()) setPayload(ids[index], extra);
// The remaining rows keep the stand-in's own payloads.

const statements = [];
world.hooks.query = text => {statements.push(String(text));};
const catalogStatements = () => statements.filter(text => /FROM discovery_admission WHERE state='current' ORDER BY film_id/.test(text));
const read = async options => {statements.length = 0; return (await Authority.routeRead(env, KEY, options)).value;};

// 1. The same films.
const parsed = await read({project: copyFields});
const projected = await read({project: copyFields, fields: FIELDS});
assert.deepEqual(Object.keys(projected), Object.keys(parsed), 'the same films');
for (const filmId of Object.keys(parsed)) {
  assert.deepEqual(projected[filmId], parsed[filmId], 'the same film ' + filmId);
  assert.deepEqual(Object.keys(projected[filmId]), Object.keys(parsed[filmId]), 'the same own properties of ' + filmId);
  assert.equal(JSON.stringify(projected[filmId]), JSON.stringify(parsed[filmId]), 'the same serialization of ' + filmId);
}
assert.equal(Object.hasOwn(projected[ids[1]], 'original'), false, 'an absent field stays absent');
assert.equal(Object.hasOwn(projected[ids[2]], 'original') && projected[ids[2]].original === null, true, 'an explicit null stays an own null');
assert.equal(projected[ids[3]].year, '1999', 'a string year stays a string');
assert.equal(projected[ids[3]].runtime, 99.5);
assert.equal(projected[ids[4]].year, true, 'a boolean stays a boolean');
assert.equal(projected[ids[4]].runtime, false);
assert.deepEqual(projected[ids[4]].original, {nested: [1, {a: null}]}, 'an object field is parsed');
assert.equal(projected[ids[5]].title.length, 50000, 'a long string is whole');
assert.equal(projected[ids[6]].year, 0); assert.equal(projected[ids[6]].original, '');
assert.equal(projected[ids[0]].overview, undefined, 'a field outside the list is not read');
assert.deepEqual(projected[ids[3]].movieTitles, ['с "кавычками"', "и 'апострофами'", 'и \\ слэшем', '😀 emoji', 'перевод\nстроки']);
// `project` sees only the requested fields (what it was given before, restricted to them).
const seen = await read({project: film => film, fields: ['title']});
assert.deepEqual(Object.keys(seen[ids[0]]).sort(), ['canonicalIdentity', 'title', 'tmdbId'], 'the identity fields are always read, nothing else');

// 2. The statements.
await read({project: copyFields, fields: FIELDS});
assert.equal(catalogStatements().length, 1, 'one catalog statement: ' + catalogStatements().join(' | '));
assert.match(catalogStatements()[0], /json_extract\(payload_json,'\$\.title'\)/);
assert.doesNotMatch(catalogStatements()[0], /SELECT film_id, payload_json/, 'the payload is not returned');
await read({project: copyFields});
assert.equal(catalogStatements().length, 1);
assert.match(catalogStatements()[0], /^\s*SELECT film_id, payload_json, canonical_identity, tmdb_id, media_kind FROM discovery_admission/, 'without fields the whole-payload statement is unchanged');
const whole = await read({fields: FIELDS});
assert.equal(whole[ids[0]].overview, 'не выбирается', 'fields without project is ignored: the stored payloads');
assert.match(catalogStatements()[0], /SELECT film_id, payload_json/);

// 4. Field names.
for (const bad of [["title') FROM x; --"], ['a b'], ['1abc'], [''], [7], [[]], 'title', [], Array.from({length: 17}, (_, i) => 'f' + i)]) {
  const result = await read({project: copyFields, fields: bad});
  assert.deepEqual(result, parsed, 'a field list that is not valid falls back to the whole payload: ' + JSON.stringify(bad).slice(0, 60));
  assert.equal(catalogStatements().every(text => !/json_extract/.test(text)), true, 'no SQL built from ' + JSON.stringify(bad).slice(0, 60));
}

// 3. Failures are the typed ones, as before.
setPayload(ids[7], {title: 'x'}, {identity: false});
for (const options of [{project: copyFields}, {project: copyFields, fields: FIELDS}]) {
  await assert.rejects(() => Authority.routeRead(env, KEY, options), error => code(error) === 'discovery_unavailable', 'an identity that does not match its columns: ' + JSON.stringify(Object.keys(options)));
}
setPayload(ids[7], {title: 'x'});
sql(file, `UPDATE discovery_admission SET payload_json=${quote('{"id": "broken", "title": ')} WHERE film_id=${quote(ids[8])}`);
for (const options of [{project: copyFields}, {project: copyFields, fields: FIELDS}]) {
  await assert.rejects(() => Authority.routeRead(env, KEY, options), error => code(error) === 'discovery_unavailable', 'a payload that is not JSON: ' + JSON.stringify(Object.keys(options)));
}
setPayload(ids[8], {title: 'y'});
sql(file, `UPDATE discovery_admission SET tmdb_id='999999' WHERE film_id=${quote(ids[9])}`);
for (const options of [{project: copyFields}, {project: copyFields, fields: FIELDS}]) {
  await assert.rejects(() => Authority.routeRead(env, KEY, options), error => code(error) === 'discovery_unavailable', 'a tmdb id that does not match the payload: ' + JSON.stringify(Object.keys(options)));
}
console.log('discovery-catalog-sql-projection: ok');
