// ADR 0318: migration 0117 and the store of extracted facts, spend and series membership. Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {writeResearch, readResearch, recordSpend, readSpend, writeFilmCollection, readSeriesFilmIds} from '../src/prediction-research-store.js';

const M117 = fs.readFileSync('migrations/0117_prediction_research_spend_collection.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const refuse = (file, text, label) => assert.notEqual(run(file, text).status, 0, label + ' aborts');
refuse(migrated(115), M117, 'version 115');

const file = migrated(116), env = {DB: d1Standin(file)}, NOW = '2026-12-28T10:00:00.000Z', DIGEST = 'a'.repeat(64);
const research = {filmId: 'film:a', inputDigest: DIGEST, model: 'm', facts: {ending: 'x'}, sources: ['https://example.org/a'], now: NOW};
// before the apply every entry point is inert, and no spend answer means no spending
assert.equal(await writeResearch(env, research), 'inert');
assert.equal(await readResearch(env, 'film:a'), null);
assert.equal(await recordSpend(env, {service: 'model', usd: 0.001, now: NOW}), 'inert');
assert.equal(await readSpend(env, NOW), null);
assert.equal(await writeFilmCollection(env, {filmId: 'film:a', tmdbId: 11, collectionId: 1, now: NOW}), 'inert');
assert.deepEqual(await readSeriesFilmIds(env, 'film:a'), []);

const columns = sql(file, "SELECT name, \"notnull\" AS required, dflt_value AS fallback, type, pk FROM pragma_table_info('film')");
const addFilm = (id, tmdb) => {
  const names = columns.filter(c => c.pk || (c.required && c.fallback === null));
  exec(file, `INSERT INTO film (${names.map(c => c.name).join(',')}) VALUES (${names.map(c => c.pk ? `'${id}'` : c.type === 'INTEGER' ? '1' : `'x'`).join(',')});`);
  exec(file, `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${tmdb}',1,0);`);
};
exec(file, M117);
assert.equal(Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version), 117);
refuse(file, M117, 'second apply');
addFilm('film:a', '11'); addFilm('film:b', '22'); addFilm('film:c', '33');

assert.equal(await writeResearch(env, research), 'written');
await writeResearch(env, {...research, facts: {ending: 'y'}});
assert.deepEqual(await readResearch(env, 'film:a'), {inputDigest: DIGEST, model: 'm', facts: {ending: 'y'}, sources: ['https://example.org/a'], extractedAt: NOW});
await assert.rejects(writeResearch(env, {...research, inputDigest: 'raw text'}), 'a digest is 64 hex characters');

await recordSpend(env, {service: 'model', usd: 0.0015, now: '2026-11-30T23:00:00.000Z'});
await recordSpend(env, {service: 'model', usd: 0.0015, now: NOW});
await recordSpend(env, {service: 'model', usd: 0.0000001, now: NOW});
await recordSpend(env, {service: 'search', usd: 0.002, now: NOW});
assert.deepEqual(await readSpend(env, NOW), {month: '2026-12', usd: 0.003501, firstMonth: '2026-11'});
assert.equal(sql(file, "SELECT calls FROM prediction_spend WHERE month='2026-12' AND service='model'")[0].calls.toString(), '2');
await assert.rejects(recordSpend(env, {service: 'model', usd: -1, now: NOW}), /invalid_spend/);

for (const [filmId, tmdbId, collectionId] of [['film:a', 11, 7], ['film:b', 22, 7], ['film:c', 33, null]]) await writeFilmCollection(env, {filmId, tmdbId, collectionId, now: NOW});
assert.deepEqual(await readSeriesFilmIds(env, 'film:a'), ['film:b']);
assert.deepEqual(await readSeriesFilmIds(env, 'film:c'), [], 'observed, no series');
exec(file, "UPDATE film_external_id SET value='99' WHERE film_id='film:b' AND scheme='tmdb';");
assert.deepEqual(await readSeriesFilmIds(env, 'film:a'), [], 'a membership of the previous TMDB record does not count');
exec(file, "DELETE FROM film_external_id WHERE film_id='film:a'; DELETE FROM film WHERE id='film:a';");
assert.equal(Number(sql(file, "SELECT (SELECT COUNT(*) FROM film_prediction_research)+(SELECT COUNT(*) FROM film_tmdb_collection WHERE film_id='film:a') AS n")[0].n), 0, 'rows follow their Film');
console.log('prediction research store: migration 0117, inert before apply, facts, spend, series membership, cascade');
