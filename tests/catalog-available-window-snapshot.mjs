// AIR-903. GET /api/catalog/available on the D1 published path reads the 96h catalogFilms window
// (identity SEARCH), not a title-witness UNION ALL of every current discovery_admission. The route
// then filters, sorts by predicted rating, and applies title uniqueness on that page.
// Watchlist-only filters skip the catalog snapshot.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const source=fs.readFileSync('src/worker.js','utf8');
assert.match(source,/function availableWindowTmdbIds\(/);
assert.match(source,/function availableOnChannel\(/);
assert.match(source,/availableOnChannel\(show,query\?\.channels\)/);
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

const archiveA={channelId:'cA',channel:'Alpha',start:now-70*hour,end:now-68*hour};
const futureB={channelId:'cB',channel:'Beta',start:now+12*hour,end:now+14*hour};
function seedSplit(){
 records.clear();
 records.set('epg/published-generation.json',{phase:'published',programmeRunId:G1});
 for(const key of ['programme.json','epg/generations/'+G1+'/programme.json'])records.set(key,{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],catalogFilms:[
  {tmdbId:'21',title:'Split',shows:[archiveA,futureB]}
 ],stats:{}});
 records.set('watchlist.json',{updatedAt:new Date(now).toISOString(),films:[]});
 records.set(constant('profileKey'),profile);
 const catalog={tmdb_21:film('tmdb_21',21,[archiveA,futureB],{title:'Split'})};
 for(const key of ['epg/discovered-films.json','epg/generations/'+G1+'/discovered-films.json'])records.set(key,structuredClone(catalog));
 records.set(constant('ENRICHMENT_KEY')+'view-index.json',{tmdb_21:current()});
}
seedSplit();
r=await get('?channel=Beta&period=soon');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films.map(f=>f.id),['tmdb_21'],'archive on A and future on B is soon on B');
assert.equal(r.body.films[0].availability.state,'soon');
assert.deepEqual(r.body.films[0].shows.map(show=>show.channel),['Beta'],'returned shows are the selected channel');

r=await get('?channel=Alpha&period=soon');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films,[],'the same film is not soon on A');

r=await get('?channel=Alpha&period=archive');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films.map(f=>f.id),['tmdb_21']);
assert.equal(r.body.films[0].availability.state,'available');
assert.deepEqual(r.body.films[0].shows.map(show=>show.channel),['Alpha']);

r=await get('?channel=Beta&period=archive');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films,[],'future-only on B is not archive');

r=await get('?channel=Beta&lastChance=1');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films,[],'lastChance uses the scoped archiveUntil, not Alpha');

r=await get('?channel=Alpha&lastChance=1');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(r.body.films.map(f=>f.id),['tmdb_21'],'lastChance on A still sees the ready archive');

const d1File=migrated();
sql(d1File,"UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+G1+"' WHERE id=1");
const splitFilm=film('tmdb_21',21,[archiveA,futureB],{title:'Split'});
const noiseFilm=film('tmdb_99',99,[archiveA],{title:'Noise'});
sql(d1File,"INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, observation_key, programme_run_id, generation, state, payload_json) VALUES "
 +[splitFilm,noiseFilm].map(item=>"('"+item.id+"','"+item.tmdbId+"','movie','"+item.canonicalIdentity+"',NULL,'"+G1+"',1,'current','"+JSON.stringify(item).replace(/'/g,"''")+"')").join(','));
const catalogSql=[];
const db=d1Standin(d1File,{onQuery:text=>catalogSql.push(text)});
const programme={runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],catalogFilms:[{tmdbId:'21',title:'Split',shows:[archiveA,futureB]}],stats:{}};
const watchlist={updatedAt:new Date(now).toISOString(),films:[]};
const PublishedEpg={
 async currentGeneration(){return {programmeRunId:G1,phase:'published',fence:'fence',generation:1};},
 async readDocumentAt(_env,_run,name){return name==='programme'?programme:watchlist;}
};
const DiscoveryAuthority={ownsKey:Authority.ownsKey,readAuthority:Authority.readAuthority,readFilmAdmission:Authority.readFilmAdmission,routeRead:(env,key,options)=>Authority.routeRead(env,key,options)};
const d1Records=new Map();
const d1Bucket={
 async get(key){return d1Records.has(key)?{etag:'e',json:async()=>structuredClone(d1Records.get(key))}:null;},
 async put(key,value){d1Records.set(key,JSON.parse(value));return {etag:'e'};},
 async list(){return {objects:[],truncated:false};}
};
const d1Context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},DiscoveryAuthority,PublishedEpg});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),d1Context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),d1Context);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),d1Context);
installViewIndexFixture(d1Context);
const d1Worker=d1Context.worker;
const d1ProfileKey=vm.runInContext('profileKey',d1Context),d1EnrichmentKey=vm.runInContext('ENRICHMENT_KEY',d1Context);
d1Records.set(d1ProfileKey,profile);
d1Records.set('metadata.json',{});
d1Records.set(d1EnrichmentKey+'view-index.json',{tmdb_21:current()});
catalogSql.length=0;
const d1Response=await d1Worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available?channel=Beta&period=soon'),{BUCKET:d1Bucket,DB:db},{waitUntil(){}});
const d1Body=await d1Response.json();
assert.equal(d1Response.status,200,JSON.stringify(d1Body));
assert.deepEqual(d1Body.films.map(f=>f.id),['tmdb_21'],'D1 GET keeps the soon find on B');
assert.equal(d1Body.films[0].availability.state,'soon');
const admissionSql=catalogSql.filter(text=>text.includes('FROM discovery_admission')&&text.includes("state='current'"));
assert.ok(admissionSql.length,'the GET opened a current-admission snapshot');
assert.equal(admissionSql.filter(text=>text.includes('UNION ALL')).length,0,'GET-path D1 is identity SEARCH, not title-witness UNION ALL');
const d1Plan=sqliteSync([d1File],{input:'EXPLAIN QUERY PLAN '+admissionSql[0]+';\n',encoding:'utf8'});
assert.equal(d1Plan.status,0,d1Plan.stderr);
assert.ok(d1Plan.stdout.includes('discovery_admission_identity')&&d1Plan.stdout.includes('SEARCH'),d1Plan.stdout);

console.log('catalog-available-window-snapshot ok');
