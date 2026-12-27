// AIR-1195 / ADR 0311: the removal condition over the real migrated schema, with and without the view.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {notRemoved,removalAware} from '../src/film-removal-sql.js';
import {many,one} from '../src/film-person-authority.js';
import {startedFilmSpellings} from '../src/canonical-catalog-reader.js';
import {readFilmNameInputs} from '../src/film-search-index-writer.js';
import {planFilmSearchIndexUnit} from '../src/film-search-index-unit.js';
import {readFilmSnapshot,readLocalizationSnapshot} from '../src/canonical-film-writers.js';
import {planFilmLocalizationProjection} from '../src/film-localization-projection.js';
import {planLocalizationReconcile} from '../src/film-localization-reconciler.js';
import {planMetadataSyncIntent} from '../src/canonical-metadata-sync-producer.js';
import {fenced} from '../src/canonical-mutations.js';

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

// The derived search unit, the projection, the reconciler and the metadata sync stop for the removed Film only.
const unit=async id=>(await planFilmSearchIndexUnit(env,{id,assertSql:fenced.assertSql,token:{values:[],links:[id],rows:[],edges:[]}}));
assert.equal((await readFilmNameInputs(env.DB,'film:gone')).removed,true);
assert.equal((await readFilmNameInputs(env.DB,'film:kept')).removed,undefined);
assert.equal((await unit('film:gone')).rows.terms.length,0,'a removed Film has an empty search unit');
assert.ok((await unit('film:kept')).rows.terms.length>0);
const snapshot=async id=>readFilmSnapshot(env,id);
assert.equal(Number((await snapshot('film:gone')).film.live),0);
assert.equal(Number((await snapshot('film:kept')).film.live),1);
assert.equal(Number((await readLocalizationSnapshot(env,'film:kept')).film.live),1);
const token={values:[],digest:'d'};
assert.deepEqual(planFilmLocalizationProjection(await snapshot('film:gone'),token,{id:'film:gone',at:'2026-01-03T00:00:00.000Z',requestId:'q',sources:[],inputs:{}}).held,{reason:'film_removed'});
assert.equal(planLocalizationReconcile(await readLocalizationSnapshot(env,'film:gone'),token,{id:'film:gone',at:'2026-01-03T00:00:00.000Z'}).reason,'film_removed');
const synced=await planMetadataSyncIntent(env,{event:'e',films:[{id:'film:gone',tmdbId:'11',year:2000,metadataAt:'2026-01-03T00:00:00.000Z'},{id:'film:kept',tmdbId:'12',year:2000,metadataAt:'2026-01-03T00:00:00.000Z'}],now:'2026-01-03T00:00:00.000Z'});
assert.deepEqual([...new Set(synced.units.map(item=>item.target.id))],['film:kept'],'no unit is planned for the removed Film');
assert.deepEqual(synced.absent,[],'removed is never reported as absent');

// Before migration 0113 the same readers answer as before.
sql(file,'DROP TRIGGER film_catalog_removal_decision_remove; DROP TRIGGER film_catalog_removal_decision_restore; DROP VIEW film_removed');
assert.deepEqual((await many(env.DB,live)).map(row=>row.id),['film:gone','film:kept']);
assert.equal((await one(env.DB,'SELECT '+notRemoved('f.id')+" AS live FROM film f WHERE f.id='film:gone'")).live,1);
assert.equal((await startedFilmSpellings(env,['tmdb_11'])).get('tmdb_11').removed,undefined);
assert.equal((await readFilmNameInputs(env.DB,'film:gone')).removed,undefined);
assert.ok((await unit('film:gone')).rows.terms.length>0);
assert.equal(Number((await readLocalizationSnapshot(env,'film:gone')).film.live),1);
await assert.rejects(removalAware(async()=>{throw new Error('no such table: film');}),/no such table: film$/,'only the absent view is forgiven');
console.log('film-removal-readers: ok');
