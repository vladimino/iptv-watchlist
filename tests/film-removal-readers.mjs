// AIR-1195 / ADR 0311: the removal condition over the real migrated schema, with and without the view.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {notRemoved,removalAware} from '../src/film-removal-sql.js';
import {many,one} from '../src/film-person-authority.js';
import {startedFilmSpellings} from '../src/canonical-catalog-reader.js';

// A bare column would bind to the view's own `film_id` and read every Film as removed.
assert.throws(()=>notRemoved('film_id'),/film_removal_column_unqualified/);

const file=migrated();
sql(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:gone',1,'Gone','2026-01-01T00:00:00.000Z'),('film:kept',1,'Kept','2026-01-01T00:00:00.000Z');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:gone','tmdb','11',1,0),('film:kept','tmdb','12',1,0);
INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('r1','film:gone','remove',NULL,'site','2026-01-02T00:00:00.000Z')`);
const env={DB:d1Standin(file)};
const live='SELECT f.id AS id FROM film f WHERE '+notRemoved('f.id')+' ORDER BY f.id';
assert.deepEqual((await many(env.DB,live)).map(row=>row.id),['film:kept'],'only the removed Film is left out');
const marks=await startedFilmSpellings(env,['tmdb_11','tmdb_12']);
assert.equal(marks.get('tmdb_11').removed,true);
assert.equal(marks.get('tmdb_12').removed,undefined,'another Film is not affected');

// Before migration 0113 the same readers answer as before.
sql(file,'DROP TRIGGER film_catalog_removal_decision_remove; DROP TRIGGER film_catalog_removal_decision_restore; DROP VIEW film_removed');
assert.deepEqual((await many(env.DB,live)).map(row=>row.id),['film:gone','film:kept']);
assert.equal((await one(env.DB,'SELECT '+notRemoved('f.id')+" AS live FROM film f WHERE f.id='film:gone'")).live,1);
assert.equal((await startedFilmSpellings(env,['tmdb_11'])).get('tmdb_11').removed,undefined);
await assert.rejects(removalAware(async()=>{throw new Error('no such table: film');}),/no such table: film$/,'only the absent view is forgiven');
console.log('film-removal-readers: ok');
