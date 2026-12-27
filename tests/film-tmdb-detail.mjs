// ADR 0244 amendment (27 Dec 2026): migration 0116 and the countries and characters of a Film. Offline scratch sqlite, injected answers; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {parseCharacters, tmdbDetailOf, writeFilmTmdbDetail, backfillTmdbDetail, readProductionCountries} from '../src/film-tmdb-detail.js';
import {fetchTmdbDetail} from '../src/catalog-enrichment-sources.js';
import {epgPublicationWindow} from '../src/catalog-enrichment-drain.js';

// parsing: one value per row
assert.deepEqual(parseCharacters('Shrek / Blind Mouse (voice)'), [{name: 'Shrek', voice: true}, {name: 'Blind Mouse', voice: true}]);
assert.deepEqual(parseCharacters('Guards / Villager #4 (voice) (uncredited)'), [{name: 'Guards', voice: true}, {name: 'Villager #4', voice: true}]);
assert.deepEqual(parseCharacters('Carla Purty'), [{name: 'Carla Purty', voice: false}]);
assert.deepEqual(parseCharacters('(voice)'), [{name: null, voice: true}]);
assert.deepEqual(parseCharacters(''), []);
const detail = tmdbDetailOf({production_countries: [{iso_3166_1: 'DE'}, {iso_3166_1: 'US'}, {iso_3166_1: 'DE'}], credits: {cast: [
  {id: 7, order: 1, character: 'Mom'}, {id: 5, order: 0, character: 'A / B'}, {id: 5, order: 9, character: 'B (voice) / C'},
]}});
assert.deepEqual(detail.countries, ['DE', 'US']);
assert.deepEqual(detail.characters, [['person:tmdb_actor/5', 0, 'A', 0], ['person:tmdb_actor/5', 1, 'B', 1], ['person:tmdb_actor/5', 2, 'C', 0], ['person:tmdb_actor/7', 0, 'Mom', 0]]);
assert.equal(tmdbDetailOf({credits: {cast: []}}), null, 'an unreadable section is not "none"');

const M116 = fs.readFileSync('migrations/0116_film_tmdb_detail.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const refuse = (file, text, label) => assert.notEqual(run(file, text).status, 0, label + ' aborts');
refuse(migrated(114), M116, 'version 114');

const file = migrated(115);
// the schema is absent: everything is inert
const env = {DB: d1Standin(file)};
assert.deepEqual(await backfillTmdbDetail(env, {fetchDetail: () => assert.fail('no request before the schema')}), {state: 'inert'});
assert.deepEqual(await readProductionCountries(env, 'film:a'), []);

const columns = sql(file, "SELECT name, \"notnull\" AS required, dflt_value AS fallback, type, pk FROM pragma_table_info('film')");
const addFilm = id => {
  const names = columns.filter(c => c.pk || (c.required && c.fallback === null));
  exec(file, `INSERT INTO film (${names.map(c => c.name).join(',')}) VALUES (${names.map(c => c.pk ? `'${id}'` : c.type === 'INTEGER' ? '1' : `'x'`).join(',')});`);
};
const anchor = (id, value) => exec(file, `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${value}',1,0);`);
addFilm('film:a'); anchor('film:a', '11');
exec(file, M116);
assert.equal(version(file), 116);
refuse(file, M116, 'second apply');
const queue = () => sql(file, 'SELECT film_id,tmdb_id,observed_at,failures,retry_at FROM film_tmdb_detail ORDER BY film_id');
assert.deepEqual(queue().map(r => [r.film_id, r.tmdb_id, r.observed_at]), [['film:a', '11', null]], 'the existing Film is queued by the apply');
addFilm('film:b'); anchor('film:b', '22');
assert.equal(queue().length, 2, 'a new anchor queues itself');

const NOW = '2026-12-27T10:00:00.000Z';
exec(file, "INSERT OR IGNORE INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'2026-12-27T00:00:00.000Z','t'); UPDATE catalog_enrichment_control SET state='active' WHERE state<>'active';");
const answers = {'11': {status: 'ok', detail}, '22': {status: 'failed', reason: 'not_found'}};
let asked = 0;
const fetchDetail = async (_env, {id}) => { asked++; return answers[id]; };
exec(file, `INSERT INTO projection_run (projection,lease_id,lease_until) VALUES ('person_enrichment','l','2026-12-27T11:00:00.000Z') ON CONFLICT(projection) DO UPDATE SET lease_id='l',lease_until='2026-12-27T11:00:00.000Z';`);
assert.equal((await backfillTmdbDetail(env, {fetchDetail, clock: () => NOW})).state, 'yielded', 'Person work goes first');
exec(file, "DELETE FROM projection_run WHERE projection='person_enrichment';");
assert.equal((await backfillTmdbDetail(env, {fetchDetail, clock: () => NOW, hold: async () => ({})})).state, 'yielded');
// the census window, through the hold the Worker passes: the firing is skipped with no request
assert.equal((await backfillTmdbDetail(env, {fetchDetail, clock: () => NOW, hold: () => epgPublicationWindow(env, Date.parse('2026-12-27T10:09:00.000Z'))})).state, 'yielded');
assert.equal(asked, 0);
assert.deepEqual(await backfillTmdbDetail(env, {fetchDetail, clock: () => NOW}), {state: 'ran', written: 1, failed: 1});
assert.deepEqual(sql(file, "SELECT country_code FROM film_production_country WHERE film_id='film:a' ORDER BY position").map(r => r.country_code), ['DE', 'US']);
assert.equal(sql(file, "SELECT COUNT(*) AS n FROM film_character WHERE film_id='film:a'")[0].n, 4);
assert.equal(queue()[1].failures, 1);
assert.equal(queue()[1].retry_at, '2026-12-28T10:00:00.000Z');
assert.deepEqual(await backfillTmdbDetail(env, {fetchDetail, clock: () => NOW}), {state: 'idle'}, 'nothing is asked twice');
assert.equal(await writeFilmTmdbDetail(env, {filmId: 'film:a', tmdbId: '11', detail, now: NOW}), 'unchanged');
assert.equal(await writeFilmTmdbDetail(env, {filmId: 'film:a', tmdbId: '99', detail, now: NOW}), 'not_queued', 'an answer for another TMDB id writes nothing');
// A record that never answers steps aside without a counted failure, and a thrown error does not stop the Films behind it.
exec(file, "UPDATE film_tmdb_detail SET observed_at=NULL,failures=0,retry_at='';");
assert.deepEqual(await backfillTmdbDetail(env, {fetchDetail: async () => ({status: 'transport'}), clock: () => NOW}), {state: 'ran', written: 0, failed: 0});
assert.deepEqual(queue().map(r => [r.failures, r.retry_at]), [[0, '2026-12-27T11:00:00.000Z'], [0, '']], 'the next firing starts with the next Film');
exec(file, "UPDATE film_tmdb_detail SET retry_at='';");
assert.deepEqual(await backfillTmdbDetail(env, {fetchDetail: async (_env, {id}) => { if (id === '11') throw new Error('boom'); return {status: 'ok', detail}; }, clock: () => NOW}), {state: 'ran', written: 1, failed: 1});
assert.equal(queue()[0].failures, 1);
exec(file, "DELETE FROM film_character WHERE film_id='film:b'; DELETE FROM film_production_country WHERE film_id='film:b';");

// a changed TMDB id drops the facts of the old record and owes a new observation
exec(file, "UPDATE film_external_id SET value='33' WHERE film_id='film:a' AND scheme='tmdb';");
assert.equal(queue()[0].observed_at, null);
assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM film_character')[0].n, 0);
assert.deepEqual(await readProductionCountries(env, 'film:a'), []);
// the rows follow their Film: a merge deletes the retired film row
await writeFilmTmdbDetail(env, {filmId: 'film:a', tmdbId: '33', detail, now: NOW});
exec(file, "DELETE FROM film_external_id WHERE film_id='film:a'; DELETE FROM film WHERE id='film:a';");
assert.equal(sql(file, "SELECT (SELECT COUNT(*) FROM film_production_country)+(SELECT COUNT(*) FROM film_character)+(SELECT COUNT(*) FROM film_tmdb_detail WHERE film_id='film:a') AS n")[0].n, 0);

// the request of the background fill
let url;
const answer = await fetchTmdbDetail({}, {id: '5', fetchImpl: async value => { url = value; return new Response(JSON.stringify({id: 5, production_countries: [], credits: {cast: []}})); }});
assert.equal(url, 'https://api.themoviedb.org/3/movie/5?append_to_response=credits');
assert.deepEqual(answer, {status: 'ok', detail: {countries: [], characters: []}});

console.log('film TMDB detail: parsing, migration 0116, inert before apply, background fill, anchor change, cascade');
