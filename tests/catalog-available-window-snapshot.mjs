// AIR-903. GET /api/catalog/available on the D1 published path reads the 96h catalogFilms window
// (identity SEARCH), not a title-witness UNION ALL of every current discovery_admission. The route
// then filters, sorts by predicted rating, and applies title uniqueness on that page.
// Watchlist-only filters skip the catalog snapshot.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

const source=fs.readFileSync('src/worker.js','utf8');
assert.match(source,/function availableWindowTmdbIds\(/);
assert.match(source,/titleWitness:false/);
assert.doesNotMatch(source,/completedOnly\?\{fields:AVAILABLE_CATALOG_FIELDS,wideFields:AVAILABLE_WIDE_FIELDS,wideTmdbIds,onlyTmdbIds:wideTmdbIds,titleWitness:true\}:\{\}/);
assert.match(source,/function presentAvailablePage\(/);
assert.match(source,/function availablePageQuery\(/);

const records=new Map();
const bucket={
 async get(key){return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;},
 async put(key,value){records.set(key,JSON.parse(value));return {etag:'e'};},
 async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key,customMetadata:{}})),truncated:false};}
};
const env={BUCKET:bucket};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},
 fetch:async()=>{throw new Error('unexpected outbound request');}});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);
const worker=context.worker,constant=name=>vm.runInContext(name,context);
const get=async(search='')=>{
 const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'+search),env,{waitUntil(){}});
 return {status:response.status,body:await response.json()};
};

const hour=3600000,now=Date.now(),G1='22222222-2222-4222-8222-222222222222';
const profile={version:1,profileHash:'p1'};
const prediction=()=>({predictedRating:4.5,probability4Plus:.74,confidence:'high',matchSignals:[],mainRisk:null,tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1});
const current=()=>({prediction:prediction(),fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint:{fingerprintHash:'f',plotMechanics:['investigation'],execution:{payoff:'strong'}}});
const show=(start)=>({channelId:'c1',channel:'One',start,end:start+2*hour});
const film=(id,tmdbId,shows,extra={})=>({id,tmdbId:String(tmdbId),canonicalIdentity:'tmdb:'+tmdbId,title:'Film '+id,original:'Original '+id,year:2020,runtime:100,genres:extra.genres||['Драма'],poster:null,url:'https://www.themoviedb.org/movie/'+tmdbId,directors:[{id:'tmdb_director/1',name:'Director'}],actors:[{id:'tmdb_actor/2',name:'Actor'}],shows,showsProgrammeRunId:G1,...extra});

function seed(){
 records.clear();
 records.set('epg/published-generation.json',{phase:'published',programmeRunId:G1});
 for(const key of ['programme.json','epg/generations/'+G1+'/programme.json'])records.set(key,{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],catalogFilms:[
  {tmdbId:'7',title:'Seven',shows:[show(now-3*hour)]},
  {tmdbId:'15',title:'Fifteen',shows:[show(now+23*hour)]},
  {tmdbId:'99',title:'Outside',shows:[show(now-80*hour)]}
 ],stats:{}});
 records.set('watchlist.json',{updatedAt:new Date(now).toISOString(),films:[]});
 records.set(constant('profileKey'),profile);
 const catalog={
  tmdb_7:film('tmdb_7',7,[show(now-3*hour)]),
  tmdb_15:film('tmdb_15',15,[show(now+23*hour)],{genres:['Комедия']}),
  tmdb_99:film('tmdb_99',99,[show(now-80*hour)])
 };
 for(const key of ['epg/discovered-films.json','epg/generations/'+G1+'/discovered-films.json'])records.set(key,structuredClone(catalog));
 records.set(constant('ENRICHMENT_KEY')+'view-index.json',{tmdb_7:current(),tmdb_15:current(),tmdb_99:current()});
}

seed();
let r=await get();
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films.map(f=>f.id),['tmdb_7','tmdb_15'],'the page is the window, sorted archive before soon');
assert.equal(r.body.total,2);
assert.ok(!r.body.films.some(f=>f.id==='tmdb_99'),'a show outside the 96h window is not a Find');

r=await get('?genre=Комедия');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films.map(f=>f.id),['tmdb_15'],'genre is applied before the page');

r=await get('?started=1');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films,[],'watchlist-only filters skip Finds');
assert.equal(r.body.total,0);

r=await get('?viewing=rewatch');
assert.equal(r.status,200);
assert.deepEqual(r.body.films,[]);

r=await get('?actor=tmdb_actor/2');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films.map(f=>f.id),['tmdb_7','tmdb_15'],'stored actor credit is a server filter');

r=await get('?actor=tmdb_actor/missing');
assert.equal(r.status,200);
assert.deepEqual(r.body.films,[],'an unknown actor credit yields an empty page');

const ids=vm.runInContext(`availableWindowTmdbIds({catalogFilms:[
 {tmdbId:7,shows:[{start:${now-hour},channel:'One'}]},
 {tmdbId:8,shows:[{start:${now-80*hour},channel:'One'}]},
 {tmdbId:9,shows:[{start:${now-hour},channel:'Two'}]}
]},${now},new Set(['Two']))`,context);
assert.equal(JSON.stringify([...ids]),JSON.stringify(['9']),'channel filter is applied to the window id set');

console.log('catalog-available-window-snapshot ok');
