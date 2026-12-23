// AIR-903. GET /api/catalog/available on the D1 published path filters+sorts+LIMIT in SQL (window,
// channel, watchlist, watched/rated, credits, period lifecycle), then identity SEARCH of that page
// (~16 ids), never the 96h catalogFilms dump. Title uniqueness runs on that page.
// Watchlist-only filters skip the catalog snapshot.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import * as RealPublishedEpg from '../src/published-epg.js';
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
assert.match(source,/PublishedEpg\.readFindsPage/);
assert.match(source,/predictionAuthority:predictionScope\?'film_id':'legacy'/);
assert.match(source,/actorNeedles:availableCreditNeedles/);
assert.match(source,/directorNeedles:availableCreditNeedles/);
assert.match(source,/readSealedDocumentAt/);
assert.match(source,/pinWatchlistForFinds/);
assert.match(source,/findsStage='page'/);
assert.match(source,/pageTmdbIds/);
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

assert.equal(vm.runInContext('availablePageSqlLimit(availablePageQuery({url:"https://iptv.example/api/catalog/available"}))',context),16,'default GET is the page LIMIT');
assert.equal(vm.runInContext('availablePageSqlLimit(availablePageQuery({url:"https://iptv.example/api/catalog/available?actor=tmdb_actor/2"}))',context),16,'actor is in SQL so LIMIT stays the page');
assert.equal(vm.runInContext('availablePageSqlLimit(availablePageQuery({url:"https://iptv.example/api/catalog/available?q=heat"}))',context),80,'extra filters raise the cap, not the 96h dump');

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

function jsonEachArrays(text){
 const out=[];
 const re=/json_each\('(\[[^']*\])'\)/g;
 let match;
 while((match=re.exec(text)))out.push(JSON.parse(match[1]));
 return out;
}
const pageFile=migrated();
sql(pageFile,"UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+G1+"' WHERE id=1");
sql(pageFile,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${G1}','published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z')`);
sql(pageFile,"UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+G1+"', generation=1, watchlist_generation=1");
const pageProgramme={runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],stats:{}};
const pageWatchlist={updatedAt:new Date(now).toISOString(),films:[]};
sql(pageFile,"INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('"+G1+"','programme',0,'"+JSON.stringify(pageProgramme).replace(/'/g,"''")+"'),('"+G1+"','watchlist',0,'"+JSON.stringify(pageWatchlist).replace(/'/g,"''")+"')");
const pageFilms=[],pageShows=[],pagePointers=[],pageIndex={};
for(let n=1;n<=40;n++){
 const item=film('tmdb_'+(1000+n),1000+n,[show(now-hour)],{title:'Page '+n});
 pageFilms.push(item);
 pageShows.push("('"+G1+"','"+item.id+"','c1',"+Number(item.shows[0].start)+","+(Number(item.shows[0].start)+2*hour)+",'One','discovery','slot')");
 const rating=5-(n-1)*0.01;
 pagePointers.push("('"+item.id+"','pv/"+item.id+"','sha','2026-12-20T00:00:00.000Z','"+JSON.stringify({predictedRating:rating,probability4Plus:.8,confidence:'high',stale:false}).replace(/'/g,"''")+"',"+rating+")");
 pageIndex[item.id]=current();
}
for(let n=1;n<=30;n++){
 const item=film('tmdb_'+(2000+n),2000+n,[show(now-hour)],{title:'Noise '+n});
 pageFilms.push(item);
 pageShows.push("('"+G1+"','"+item.id+"','c1',"+Number(item.shows[0].start)+","+(Number(item.shows[0].start)+2*hour)+",'One','discovery','slot')");
 pagePointers.push("('"+item.id+"','pv/"+item.id+"','sha','2026-12-20T00:00:00.000Z','"+JSON.stringify({predictedRating:3,probability4Plus:.5,confidence:'high',stale:false}).replace(/'/g,"''")+"',3)");
 pageIndex[item.id]=current();
}
sql(pageFile,"INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, observation_key, programme_run_id, generation, state, payload_json) VALUES "
 +pageFilms.map(item=>"('"+item.id+"','"+item.tmdbId+"','movie','"+item.canonicalIdentity+"',NULL,'"+G1+"',1,'current','"+JSON.stringify(item).replace(/'/g,"''")+"')").join(','));
sql(pageFile,"INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, basis, match_reason) VALUES "+pageShows.join(','));
sql(pageFile,"INSERT INTO prediction_pointer (film_id, r2_key, content_sha256, updated_at, display_json, predicted_rating) VALUES "+pagePointers.join(','));
const pageSql=[];
const pageDb=d1Standin(pageFile,{onQuery:text=>pageSql.push(text)});
const pageContext=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},DiscoveryAuthority,PublishedEpg:RealPublishedEpg});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),pageContext);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),pageContext);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),pageContext);
installViewIndexFixture(pageContext);
const pageWorker=pageContext.worker;
const pageRecords=new Map();
const pageBucket={
 async get(key){return pageRecords.has(key)?{etag:'e',json:async()=>structuredClone(pageRecords.get(key))}:null;},
 async put(key,value){pageRecords.set(key,JSON.parse(value));return {etag:'e'};},
 async list(){return {objects:[],truncated:false};}
};
const pageProfileKey=vm.runInContext('profileKey',pageContext),pageEnrichmentKey=vm.runInContext('ENRICHMENT_KEY',pageContext);
pageRecords.set(pageProfileKey,profile);
pageRecords.set('metadata.json',{});
pageRecords.set(pageEnrichmentKey+'view-index.json',pageIndex);
const pageResponse=await pageWorker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),{BUCKET:pageBucket,DB:pageDb},{waitUntil(){}});
const pageBody=await pageResponse.json();
assert.equal(pageResponse.status,200,JSON.stringify(pageBody));
assert.ok(pageBody.films.length<=16,pageBody.films.length+' films: GET must not materialize the 96h window');
assert.ok(pageBody.films.length>=1,'the page is not empty');
assert.ok(!pageBody.films.some(item=>String(item.id).startsWith('tmdb_200')),'below-floor window films are not in the answer');
const dumpShows=pageSql.filter(text=>/FROM published_epg_show/.test(text)&&/basis='discovery'/.test(text)&&!/json_each/.test(text)&&!/LIMIT/.test(text)&&!/prediction_pointer/.test(text));
assert.equal(dumpShows.length,0,'GET does not read every assigned discovery show of the run');
const pageAdmission=pageSql.filter(text=>text.includes('FROM discovery_admission')&&text.includes("state='current'"));
assert.ok(pageAdmission.length,'the GET opened a current-admission snapshot');
assert.equal(pageAdmission.filter(text=>text.includes('UNION ALL')).length,0,'page GET is identity SEARCH, not title-witness UNION ALL');
for(const text of pageAdmission){
 const arrays=jsonEachArrays(text).filter(ids=>ids.every(id=>/^[1-9]\d{0,11}$/.test(String(id))));
 assert.ok(arrays.length,text);
 for(const ids of arrays)assert.ok(ids.length<=16,'identity SEARCH IN list is the page, not the window: '+ids.length);
}
const pagePlan=sqliteSync([pageFile],{input:'EXPLAIN QUERY PLAN '+pageAdmission[0]+';\n',encoding:'utf8'});
assert.equal(pagePlan.status,0,pagePlan.stderr);
assert.ok(pagePlan.stdout.includes('discovery_admission_identity')&&pagePlan.stdout.includes('SEARCH'),pagePlan.stdout);

function seedPublishedRun(file){
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+G1+"' WHERE id=1");
 sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${G1}','published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z')`);
 sql(file,"UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+G1+"', generation=1, watchlist_generation=1");
 const programme={runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],stats:{}};
 const watchlist={updatedAt:new Date(now).toISOString(),films:[]};
 sql(file,"INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('"+G1+"','programme',0,'"+JSON.stringify(programme).replace(/'/g,"''")+"'),('"+G1+"','watchlist',0,'"+JSON.stringify(watchlist).replace(/'/g,"''")+"')");
}
function insertPageFilm(file,item,rating,shows){
 sql(file,"INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, observation_key, programme_run_id, generation, state, payload_json) VALUES ('"+item.id+"','"+item.tmdbId+"','movie','"+item.canonicalIdentity+"',NULL,'"+G1+"',1,'current','"+JSON.stringify(item).replace(/'/g,"''")+"')");
 sql(file,"INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, basis, match_reason) VALUES "+shows.map(s=>"('"+G1+"','"+item.id+"','"+s.channelId+"',"+Number(s.start)+","+Number(s.end)+",'"+s.channel+"','discovery','slot')").join(','));
 sql(file,"INSERT INTO prediction_pointer (film_id, r2_key, content_sha256, updated_at, display_json, predicted_rating) VALUES ('"+item.id+"','pv/"+item.id+"','sha','2026-12-20T00:00:00.000Z','"+JSON.stringify({predictedRating:rating,probability4Plus:.8,confidence:'high',stale:false}).replace(/'/g,"''")+"',"+rating+")");
}
async function fetchD1Available(file,index,search=''){
 const sqlLog=[];
 const db=d1Standin(file,{onQuery:text=>sqlLog.push(text)});
 const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},DiscoveryAuthority,PublishedEpg:RealPublishedEpg});
 vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),ctx);
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
 for(const name of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(name,'utf8').replace('export default','globalThis.worker='),ctx);
 installViewIndexFixture(ctx);
 const records=new Map();
 const bucket={
  async get(key){return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;},
  async put(key,value){records.set(key,JSON.parse(value));return {etag:'e'};},
  async list(){return {objects:[],truncated:false};}
 };
 records.set(vm.runInContext('profileKey',ctx),profile);
 records.set('metadata.json',{});
 records.set(vm.runInContext('ENRICHMENT_KEY',ctx)+'view-index.json',index);
 const response=await ctx.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'+search),{BUCKET:bucket,DB:db},{waitUntil(){}});
 return {status:response.status,body:await response.json(),sql:sqlLog};
}

const archiveSlot=show(now-hour);
const watchedFile=migrated();
seedPublishedRun(watchedFile);
const watchedIndex={};
const unwatchedIds=[];
for(let n=1;n<=16;n++){
 const item=film('tmdb_'+(3000+n),3000+n,[archiveSlot],{title:'Watched '+n});
 insertPageFilm(watchedFile,item,5-(n-1)*0.01,[archiveSlot]);
 watchedIndex[item.id]=current();
}
sql(watchedFile,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES "
 +Array.from({length:16},(_,i)=>"('tmdb_"+(3001+i)+"','tmdb-"+(3001+i)+"',1,NULL,NULL,0,'2026-12-20T00:00:00.000Z')").join(','));
for(let n=1;n<=5;n++){
 const item=film('tmdb_'+(3100+n),3100+n,[archiveSlot],{title:'Open '+n});
 insertPageFilm(watchedFile,item,4.8-(n-1)*0.01,[archiveSlot]);
 watchedIndex[item.id]=current();
 unwatchedIds.push(item.id);
}
const watchedGet=await fetchD1Available(watchedFile,watchedIndex);
assert.equal(watchedGet.status,200,JSON.stringify(watchedGet.body));
assert.deepEqual(watchedGet.body.films.map(item=>item.id),unwatchedIds,'16 watched floor-passing films do not starve the 5 unwatched');
assert.equal(watchedGet.sql.filter(text=>/FROM published_epg_document/.test(text)).length,0,'D1 Finds GET does not dump published programme/watchlist JSON');
assert.equal(watchedGet.sql.filter(text=>/FROM watchlist_member/.test(text)&&!/LIMIT 1/.test(text)).length,0,'D1 Finds GET does not dump watchlist_member');

const listedFile=migrated();
seedPublishedRun(listedFile);
const listedIndex={};
const listedOpen=[];
for(let n=1;n<=16;n++){
 const item=film('tmdb_'+(3500+n),3500+n,[archiveSlot],{title:'Listed '+n});
 insertPageFilm(listedFile,item,5-(n-1)*0.01,[archiveSlot]);
 listedIndex[item.id]=current();
}
sql(listedFile,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES "
 +Array.from({length:16},(_,i)=>"('tmdb_"+(3501+i)+"','tmdb-"+(3501+i)+"',NULL,NULL,1,0,'2026-12-20T00:00:00.000Z')").join(','));
for(let n=1;n<=5;n++){
 const item=film('tmdb_'+(3600+n),3600+n,[archiveSlot],{title:'Unlisted '+n});
 insertPageFilm(listedFile,item,4.8-(n-1)*0.01,[archiveSlot]);
 listedIndex[item.id]=current();
 listedOpen.push(item.id);
}
const listedGet=await fetchD1Available(listedFile,listedIndex);
assert.equal(listedGet.status,200,JSON.stringify(listedGet.body));
assert.deepEqual(listedGet.body.films.map(item=>item.id),listedOpen,'16 watchlist-fact floor-passing films do not starve the 5 unlisted');

const AT='2026-12-20T00:00:00.000Z';
const SHA='a'.repeat(64);
function seedTrustedLid(file,tmdb,lid){
 sql(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:"+tmdb+"',1,'"+AT+"')");
 sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+tmdb+"','tmdb','"+tmdb+"',1,0,NULL),('film:tmdb:"+tmdb+"','letterboxd','"+lid+"',1,0,NULL)");
}

const lidFile=migrated();
seedPublishedRun(lidFile);
const lidIndex={};
const lidOpen=[];
for(let n=1;n<=16;n++){
 const tmdb=3700+n,lid='wlid'+tmdb;
 const item=film('tmdb_'+tmdb,tmdb,[archiveSlot],{title:'Lid '+n});
 insertPageFilm(lidFile,item,5-(n-1)*0.01,[archiveSlot]);
 seedTrustedLid(lidFile,tmdb,lid);
 sql(lidFile,"INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('"+G1+"','watchlist',"+(n-1)+",'"+lid+"')");
 lidIndex[item.id]=current();
}
for(let n=1;n<=5;n++){
 const item=film('tmdb_'+(3800+n),3800+n,[archiveSlot],{title:'Lid-open '+n});
 insertPageFilm(lidFile,item,4.8-(n-1)*0.01,[archiveSlot]);
 lidIndex[item.id]=current();
 lidOpen.push(item.id);
}
const lidGet=await fetchD1Available(lidFile,lidIndex);
assert.equal(lidGet.status,200,JSON.stringify(lidGet.body));
assert.deepEqual(lidGet.body.films.map(item=>item.id),lidOpen,'16 lid members with tmdb_<n> shows do not starve LIMIT');
assert.ok(!lidGet.body.films.some(item=>String(item.id).startsWith('tmdb_370')),'a lid member is not a Find');
assert.ok(lidGet.sql.some(text=>/film_external_id/.test(text)&&/published_epg_member/.test(text)),'GET page SQL bridges lid members through trusted TMDB claims');
assert.equal(lidGet.sql.filter(text=>/FROM watchlist_member/.test(text)&&!/LIMIT 1/.test(text)).length,0,'lid EXISTS is not a watchlist_member dump');

const snapFile=migrated();
seedPublishedRun(snapFile);
sql(snapFile,"UPDATE watchlist_authority SET mode='d1'");
const snapIndex={};
const snapOpen=[];
const snapMembers=[];
for(let n=1;n<=16;n++){
 const tmdb=3900+n,lid='cur'+tmdb;
 const item=film('tmdb_'+tmdb,tmdb,[archiveSlot],{title:'Snap '+n});
 insertPageFilm(snapFile,item,5-(n-1)*0.01,[archiveSlot]);
 seedTrustedLid(snapFile,tmdb,lid);
 snapMembers.push("('snap-lid',"+(n-1)+",'"+lid+"','Snap "+n+"','https://letterboxd.com/film/"+lid+"/')");
 snapIndex[item.id]=current();
}
for(let n=1;n<=5;n++){
 const item=film('tmdb_'+(4000+n),4000+n,[archiveSlot],{title:'Snap-open '+n});
 insertPageFilm(snapFile,item,4.8-(n-1)*0.01,[archiveSlot]);
 snapIndex[item.id]=current();
 snapOpen.push(item.id);
}
sql(snapFile,"INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES ('snap-lid','a',16,'"+SHA+"','"+AT+"')");
sql(snapFile,"INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES ('snap-lid',1,'scan','"+AT+"','"+AT+"',16,'"+SHA+"',0)");
sql(snapFile,'INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,url) VALUES '+snapMembers.join(','));
sql(snapFile,"UPDATE watchlist_current SET version=1,snapshot_id='snap-lid',list_sha256='"+SHA+"',film_count=16,revision=revision+1,updated_at='"+AT+"' WHERE id=1");
sql(snapFile,"INSERT INTO watchlist_film (film_id,updated_at) SELECT film_id,'"+AT+"' FROM film_external_id WHERE scheme='letterboxd' AND value LIKE 'cur39%'");
const snapGet=await fetchD1Available(snapFile,snapIndex);
assert.equal(snapGet.status,200,JSON.stringify(snapGet.body));
assert.deepEqual(snapGet.body.films.map(item=>item.id),snapOpen,'16 member Films do not starve LIMIT');
assert.ok(!snapGet.body.films.some(item=>String(item.id).startsWith('tmdb_390')),'a member Film is not a Find');
assert.ok(snapGet.sql.some(text=>/watchlist_film/.test(text)&&/film_external_id/.test(text)),'GET uses indexed membership by film_id, not readCurrent');
assert.equal(snapGet.sql.filter(text=>/FROM watchlist_member/.test(text)&&!/LIMIT 1/.test(text)).length,0,'current-snapshot EXISTS is not a member dump');

const actorFile=migrated();
seedPublishedRun(actorFile);
const actorIndex={};
let actorHit=null;
for(let n=1;n<=81;n++){
 const extra=n===81?{title:'Actor hit',actors:[{id:'tmdb_actor/special',name:'Special'}]}:{title:'Actor miss '+n};
 const item=film('tmdb_'+(3200+n),3200+n,[archiveSlot],extra);
 insertPageFilm(actorFile,item,5-(n-1)*0.01,[archiveSlot]);
 actorIndex[item.id]=current();
 if(n===81)actorHit=item.id;
}
const actorGet=await fetchD1Available(actorFile,actorIndex,'?actor=tmdb_actor/special');
assert.equal(actorGet.status,200,JSON.stringify(actorGet.body));
assert.deepEqual(actorGet.body.films.map(item=>item.id),[actorHit],'an actor match at predicted-rating rank 81 is in the page');

const periodFile=migrated();
seedPublishedRun(periodFile);
const periodIndex={};
const soonOnly=[];
const archiveOnB={channelId:'cB',channel:'Beta',start:now-3*hour,end:now-hour};
const futureOnB={channelId:'cB',channel:'Beta',start:now+12*hour,end:now+14*hour};
for(let n=1;n<=16;n++){
 const item=film('tmdb_'+(3300+n),3300+n,[archiveOnB,futureOnB],{title:'Repeat '+n});
 insertPageFilm(periodFile,item,4.99-(n-1)*0.001,[archiveOnB,futureOnB]);
 periodIndex[item.id]=current();
}
for(let n=1;n<=5;n++){
 const item=film('tmdb_'+(3400+n),3400+n,[futureOnB],{title:'Soon '+n});
 insertPageFilm(periodFile,item,4.5-(n-1)*0.01,[futureOnB]);
 periodIndex[item.id]=current();
 soonOnly.push(item.id);
}
const periodGet=await fetchD1Available(periodFile,periodIndex,'?channel=Beta&period=soon');
assert.equal(periodGet.status,200,JSON.stringify(periodGet.body));
assert.deepEqual(periodGet.body.films.map(item=>item.id),soonOnly,'period=soon excludes archive+future on the selected channel before LIMIT');
assert.ok(!periodGet.body.films.some(item=>String(item.id).startsWith('tmdb_330')),'LIMIT is not spent on archive+future rows');

console.log('catalog-available-window-snapshot ok');
