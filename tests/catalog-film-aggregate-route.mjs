// AIR-649: the built Worker reads the public film page through the readiness composition whenever Film/Person is open. There is no flag:
// `catalogFilmAggregateConsumer===false` is the test-only hook that serves the previous read for comparison. An unproved fact is never the legacy negative.
import assert from 'node:assert/strict';
import {buildFilmWorld,loadBundle} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const bundle=await loadBundle();
const world=await buildFilmWorld({open:true});
const db=d1Standin(world.dbFile);
const T='2026-11-25T10:00:00.000Z';
const sha='a'.repeat(64);
const display=(extra)=>JSON.stringify({probability4Plus:0.8,confidence:'high',matchSignals:['a'],...extra}).replaceAll("'","''");
db.sql(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:director/d5','director/d5',1,'${T}'),('person:actor/a5','actor/a5',1,'${T}');
INSERT INTO person_dimension (person_id,dimension,status,value,updated_at) VALUES ('person:director/d5','localization','provisional','Режиссёр','${T}'),('person:actor/a5','localization','reviewed','Актёр','${T}');
INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:5','person:director/d5','director',0),('film:tmdb:5','person:actor/a5','actor',0);
INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis) VALUES ('run-1','l5','c9',5000,8000,'Nine','Later','title');
INSERT INTO prediction_pointer (film_id,taste_profile_version,fingerprint_hash,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES
 ('tmdb_5',3,'f',4.2,'pv/tmdb_5','${sha}','${T}','${display({})}'),
 ('l5',9,'g',4.2,'pv/l5','${sha}','${T}','${display({probability4Plus:0.1})}');`);
const env={DB:db,BUCKET:{async get(){return null;},async put(){throw new Error('write');},async list(){return {objects:[]};}}};
const get=async id=>{
 const response=await bundle.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film/'+id),env,{waitUntil(){}});
 return {status:response.status,body:await response.json()};
};

globalThis.catalogFilmAggregateConsumer=false;
let off=await get('5');
assert.equal(off.status,200);
assert.equal(off.body.aggregate,undefined,'the test hook serves the previous read');
assert.equal(off.body.status,'found');

delete globalThis.catalogFilmAggregateConsumer;
const unset=await get('5');
assert.equal(unset.body.aggregate?.contract,'film-aggregate/v1','a Worker with no hook set reads the aggregate at open (the deployed state)');
globalThis.catalogFilmAggregateConsumer=true;
const on=await get('5');
assert.equal(on.status,200,JSON.stringify(on.body));
assert.equal(on.body.aggregate.contract,'film-aggregate/v1');
assert.equal(on.body.aggregate.identity.verdict,'found');
assert.equal(on.body.aggregate.history,undefined);
assert.equal(on.body.aggregate.identity.permalink,'/film/tmdb_5');
assert.equal(Object.hasOwn(on.body.film,'watched'),false,'no ratings row is not watched:false');
assert.deepEqual(on.body.film.directors,off.body.film.directors);
assert.deepEqual(on.body.film.actors,off.body.film.actors);
assert.deepEqual(on.body.film.directors,[{id:'director/d5',name:'Режиссёр'}]);
assert.deepEqual(on.body.film.actors,[{id:'actor/a5',name:'Актёр'}]);
assert.equal(on.body.programmeRunId,'run-1');
assert.equal(on.body.film.shows.length,1);
assert.equal(on.body.film.shows[0].channelId,'c9');
assert.equal(on.body.film.predictionUnknown,true);
assert.equal(on.body.aggregate.predictions.current.length,2);
assert.notEqual(on.body.aggregate.predictions.current[0].display.probability4Plus,on.body.aggregate.predictions.current[1].display.probability4Plus);
assert.equal(Object.hasOwn(on.body.film,'prediction'),false,'two aliases with the same rating and different displays are not one forecast');

const retired=await get('8');
assert.deepEqual([retired.status,retired.body.status],[410,'retired']);
const conflict=await get('7');
assert.deepEqual([conflict.status,conflict.body.status],[409,'conflict']);
const missing=await get('999');
assert.equal(missing.status,503);
assert.notEqual(missing.body.status,'absent','an unreadable catalog is not absence');

globalThis.catalogFilmAggregateConsumer=false;
off=await get('5');
assert.equal(off.body.aggregate,undefined,'the hook turns the previous read back on');

const closedWorld=await buildFilmWorld({open:false});
const closedDb=d1Standin(closedWorld.dbFile);
globalThis.catalogFilmAggregateConsumer=true;
const below=await bundle.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film/5'),{DB:closedDb,BUCKET:env.BUCKET},{waitUntil(){}});
const belowBody=await below.json();
assert.equal(belowBody.aggregate,undefined,'seam on, Film/Person not open: the legacy answer, not an aggregate page');
assert.notEqual(belowBody.film?.predictionUnknown,true);

let markerReads=0;
const schemaDb=d1Standin(world.dbFile,{onQuery(text){if(String(text).includes('AS marker_rows')&&++markerReads===11)throw new Error('no such table: film_aggregate_schema');}});
globalThis.catalogFilmAggregateConsumer=true;
const missedResponse=await bundle.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film/5'),{DB:schemaDb,BUCKET:env.BUCKET},{waitUntil(){}});
const missed=await missedResponse.json();
assert.equal(missedResponse.status,200,'missing aggregate schema stays a film page: '+JSON.stringify(missed).slice(0,400));
assert.equal(missed.aggregate,undefined,'a missing aggregate schema does not embed a failed read');
assert.notEqual(missed.film?.predictionUnknown,true,'legacy forecast is kept when the aggregate schema is absent');
assert.deepEqual(missed.film.directors,[{id:'director/d5',name:'Режиссёр'}]);
assert.deepEqual(missed.film.actors,[{id:'actor/a5',name:'Актёр'}]);

// AIR-656/AIR-649: a cast above the 200-per-role read bound is a partial page on both paths. The 60-credit display selection of the aggregate never replaces the canonical page.
const bigWorld=await buildFilmWorld({open:true});
const bigDb=d1Standin(bigWorld.dbFile);
const people=(role,n)=>Array.from({length:n},(_,i)=>`('person:${role}/${role[0]}b${i}','${role}/${role[0]}b${i}',1,'${T}')`).join(',');
const names=(role,n,status)=>Array.from({length:n},(_,i)=>`('person:${role}/${role[0]}b${i}','localization','${status}','${role} ${i}','${T}')`).join(',');
const credits=(role,n)=>Array.from({length:n},(_,i)=>`('film:tmdb:5','person:${role}/${role[0]}b${i}','${role}',${i})`).join(',');
bigDb.sql(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${people('director',3)},${people('actor',230)};
INSERT INTO person_dimension (person_id,dimension,status,value,updated_at) VALUES ${names('director',3,'reviewed')},${names('actor',230,'reviewed')};
INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ${credits('director',3)},${credits('actor',230)};`);
const bigGet=async()=>{
 const response=await bundle.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film/5'),{DB:bigDb,BUCKET:env.BUCKET},{waitUntil(){}});
 return {status:response.status,body:await response.json()};
};
globalThis.catalogFilmAggregateConsumer=false;
const bigOff=await bigGet();
globalThis.catalogFilmAggregateConsumer=true;
const bigOn=await bigGet();
for(const [label,result] of [['seam off',bigOff],['seam on',bigOn]]){
 assert.equal(result.status,200,label+': '+JSON.stringify(result.body).slice(0,300));
 assert.equal(result.body.film.directors.length,3,label+': every director is kept');
 assert.equal(result.body.film.actors.length,200,label+': the actor range is the canonical 200, not the 60-credit display selection');
 assert.equal(result.body.film.creditsPartial,true,label+': a cast above the bound is reported partial');
}
assert.deepEqual(bigOn.body.film.directors,bigOff.body.film.directors,'credits parity: directors');
assert.deepEqual(bigOn.body.film.actors,bigOff.body.film.actors,'credits parity: actors');
assert.equal(bigOn.body.film.creditsPartial,bigOff.body.film.creditsPartial,'credits parity: partial flag');
assert.equal(bigOn.body.aggregate.contract,'film-aggregate/v1');

globalThis.catalogFilmAggregateConsumer=false;
console.log('catalog-film-aggregate-route: default reads the aggregate at open; the test hook restores the previous page; projects shows and keeps both credit roles; below open and a missing schema stay on the legacy page; a cast above 200 per role is the same partial page with the seam on or off');
