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
import {listRemovedFilms,ratingsEventWithoutRemoved,removedReferences,withoutRemovedFilms} from '../src/film-removal.js';
import {MEMBERS_WITH_REMOVAL_SQL} from '../src/watchlist-d1.js';
import {LISTED_SQL} from '../src/letterboxd-archive-job.js';
import {factViewOfKeys,overlayFactView} from '../src/ratings-d1.js';
import {SCOPE_FILMS_SQL} from '../src/admin-name-dead-end.js';
import {POSTER_READ_STATEMENTS} from '../src/canonical-poster-read.js';
import {ANCHOR_WHERE} from '../src/catalog-enrichment-store.js';
import {readLetterboxdCheck} from '../src/film-letterboxd-check.js';
import {personsSql} from '../src/person-enrichment-priority.js';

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

// «Убранные» holds what a removed Film stores now; the lists, the archive line and the person priority leave it out of the rest.
const T='2026-01-03T00:00:00.000Z',H='a'.repeat(64);
sql(file,`DROP TRIGGER IF EXISTS watchlist_current_regress;
DROP TRIGGER film_person_credit_record_membership_insert;
DROP TRIGGER film_person_credit_record_marker_insert;
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:gone','letterboxd','lidG',1,0),('film:kept','letterboxd','lidK',1,0);
INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:gone','${T}'),('film:kept','${T}');
INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('film:gone','rating',4,'${T}','owner','k1','${H}',1,'${T}'),('film:kept','rating',3,'${T}','owner','k2','${H}',1,'${T}');
INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,year,url) VALUES ('s1',0,'lidG','Gone',2000,'u'),('s1',1,'lidK','Kept',2000,'u'),('s1',2,'lidNew','New',2000,'u');
UPDATE watchlist_current SET snapshot_id='s1',list_sha256='${H}',film_count=3,version=version+1,revision=revision+1 WHERE id=1;
INSERT INTO letterboxd_import_film (job_id,code,uri,name,year,watched,film_id) VALUES ('j','cG','u','Gone',2000,1,'film:gone'),('j','cK','u','Kept',2000,1,'film:kept');
INSERT INTO letterboxd_import_unrecognised (job_id,item_key,reason,name) VALUES ('j','film:cX','identity_contested','Unknown')`);
assert.deepEqual(await listRemovedFilms(env),[{filmId:'film:gone',removedAt:'2026-01-02T00:00:00.000Z',originalTitle:'Gone',year:null,watchlist:true,rating:4,watched:true}]);
assert.deepEqual((await many(env.DB,MEMBERS_WITH_REMOVAL_SQL)).map(row=>[row.lid,Number(row.live)]),[['lidG',0],['lidK',1],['lidNew',1]],'a member the catalogue does not know stays listed');
assert.deepEqual((await many(env.DB,LISTED_SQL,['j','j'])).map(row=>[row.reason,row.name]),[['identity_contested','Unknown'],['removed_film','Gone']]);
sql(file,`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:gone','r1','p-gone','director','tmdb',0,'${T}'),('film:kept','r2','p-kept','director','tmdb',0,'${T}')`);
for(const top of [true,false])assert.deepEqual((await many(env.DB,personsSql(top),['["film:gone","film:kept"]'])).map(row=>row.person_id),['p-kept'],'a removed Film gives a Person no rank');

sql(file,`UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;
INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'${T}')`);
const overlaid=async()=>[await factViewOfKeys(env,{},['tmdb_11','tmdb_12']),await overlayFactView(env,{})].map(view=>[view.tmdb_11?.actualRating,view.tmdb_12?.actualRating]);
assert.deepEqual(await overlaid(),[[undefined,3],[undefined,3]],'the overlays count no fact of a removed Film');

// Admin name dead ends, posters, Catalog Enrichment selection and the Letterboxd check.
assert.deepEqual((await many(env.DB,SCOPE_FILMS_SQL,['','',10])).map(row=>row.film_id),['film:kept']);
const posters=async()=>(await many(env.DB,POSTER_READ_STATEMENTS.FILM_SQL,['["film:gone","film:kept"]'])).map(row=>row.id).sort();
assert.deepEqual(await posters(),['film:kept']);
sql(file,`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at,held) VALUES ('film:gone','film','*',0,'active','check_anchors','${T}','${T}',0),('film:kept','film','*',0,'active','check_anchors','${T}','${T}',0)`);
const anchors=async()=>(await many(env.DB,'SELECT s.film_id AS film_id FROM catalog_enrichment_state s WHERE '+ANCHOR_WHERE+' ORDER BY s.film_id')).map(row=>row.film_id);
assert.deepEqual(await anchors(),['film:kept'],'a removed Film justifies no selection; its state row stays');
assert.deepEqual(await readLetterboxdCheck(env,'film:gone'),{state:'none'});

// Events: a removed Film is recognised by its id, a merged id and its trusted claims; a new Event leaves it out, and withholds every name when the removals cannot be read.
sql(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:gone','${T}')`);
const named=await removedReferences(env);
for(const film of [{id:'lidG'},{id:'tmdb_11'},{id:'film:gone'},{id:'film:old'},{id:'lidOther',tmdb:'11'},{filmId:'film:gone'}])assert.equal(named(film),true,JSON.stringify(film));
for(const film of [{id:'lidK'},{id:'tmdb_12'},{id:'film:kept'},{}])assert.equal(named(film),false,JSON.stringify(film));
const events=await withoutRemovedFilms(env,{added:[{id:'lidG'},{id:'lidK'}],removed:[{id:'tmdb_11'}]});
assert.deepEqual(events,{lists:{added:[{id:'lidK'}],removed:[]},hidden:{added:1,removed:1}});
assert.deepEqual(await ratingsEventWithoutRemoved(env,{id:'e',details:{added:[{id:'lidG'}],updated:[{id:'lidK'}]}}),{id:'e',details:{updated:[{id:'lidK'}]}});
assert.deepEqual(await ratingsEventWithoutRemoved(env,{id:'e',details:{rated:[{id:'lidG'}]}}),{id:'e'});
const broken={DB:{prepare:()=>({bind:()=>({all:async()=>{throw new Error('D1_ERROR: overloaded');}})})}};
assert.deepEqual(await withoutRemovedFilms(broken,{added:[{id:'lidK'}]}),{lists:{added:[]},hidden:{added:0}});
assert.deepEqual(await withoutRemovedFilms(broken,{added:[],removed:[]}),{lists:{added:[],removed:[]},hidden:{added:0,removed:0}},'nothing to name, nothing read');

// Before migration 0113 the same readers answer as before.
sql(file,'DROP TRIGGER film_catalog_removal_decision_remove; DROP TRIGGER film_catalog_removal_decision_restore; DROP VIEW film_removed');
assert.deepEqual((await many(env.DB,live)).map(row=>row.id),['film:gone','film:kept']);
assert.equal((await one(env.DB,'SELECT '+notRemoved('f.id')+" AS live FROM film f WHERE f.id='film:gone'")).live,1);
assert.equal((await startedFilmSpellings(env,['tmdb_11'])).get('tmdb_11').removed,undefined);
assert.equal((await readFilmNameInputs(env.DB,'film:gone')).removed,undefined);
assert.ok((await unit('film:gone')).rows.terms.length>0);
assert.equal(Number((await readLocalizationSnapshot(env,'film:gone')).film.live),1);
await assert.rejects(removalAware(async()=>{throw new Error('no such table: film');}),/no such table: film$/,'only the absent view is forgiven');
assert.deepEqual(await listRemovedFilms(env),[]);
assert.deepEqual((await many(env.DB,MEMBERS_WITH_REMOVAL_SQL)).map(row=>Number(row.live)),[1,1,1]);
assert.deepEqual((await many(env.DB,LISTED_SQL,['j','j'])).map(row=>row.reason),['identity_contested']);
assert.equal((await many(env.DB,personsSql(true),['["film:gone","film:kept"]'])).length,2);
assert.deepEqual(await overlaid(),[[4,3],[4,3]]);
assert.equal((await many(env.DB,SCOPE_FILMS_SQL,['','',10])).length,2);
assert.deepEqual(await posters(),['film:gone','film:kept']);
assert.equal((await anchors()).length,2);
console.log('film-removal-readers: ok');
