// AIR-937 review P1.1: GET /api/catalog/available closes prediction, metadata and the title marker AFTER the title read.
// A held or unreadable marker is a typed 503. The explicit legacy stand-in keeps the catalog record title. No writes.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';

const records=new Map();let puts=[];
const bucket={
 async get(key){return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;},
 async put(key,value){puts.push(key);return {etag:'e'};},
 async list(){return {objects:[],truncated:false};}
};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},
 fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);
const worker=context.worker,constant=name=>vm.runInContext(name,context);
const get=async env=>{puts=[];const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),env,{waitUntil(){}});return {status:response.status,body:await response.json(),puts:[...puts]};};

const hour=3600000,now=Date.now(),G1='22222222-2222-4222-8222-222222222222';
const profile={version:1,profileHash:'p1'};
const prediction=()=>({predictedRating:4.5,probability4Plus:.74,confidence:'high',matchSignals:[],mainRisk:'Slow start',moodLabels:[],tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:2,predictionPromptVersion:1});
const show=start=>({channelId:'c1',channel:'One',start,end:start+2*hour});
records.set('epg/published-generation.json',{phase:'published',programmeRunId:G1});
for(const key of ['programme.json','epg/generations/'+G1+'/programme.json'])records.set(key,{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],stats:{}});
records.set('watchlist.json',{updatedAt:new Date(now).toISOString(),films:[]});
records.set(constant('profileKey'),profile);
const film={id:'tmdb_7',tmdbId:'7',canonicalIdentity:'tmdb:7',title:'Document title',original:'Original Seven',year:2020,runtime:100,genres:['Драма'],poster:null,url:null,aliases:['ALIAS-7'],directors:[],actors:[],shows:[show(now-hour)],showsProgrammeRunId:G1,discoveredAt:new Date(now).toISOString()};
for(const key of ['epg/discovered-films.json','epg/generations/'+G1+'/discovered-films.json'])records.set(key,{tmdb_7:film});
records.set(constant('ENRICHMENT_KEY')+'view-index.json',{tmdb_7:{prediction:prediction(),fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:2,fingerprintPromptVersion:1},fingerprint:{fingerprintHash:'f',plotMechanics:[],moodLabels:[],execution:{}}}});

const env={BUCKET:bucket};
const bare=await get(env);
assert.equal(bare.status,200,JSON.stringify(bare.body));
assert.equal(bare.body.films[0].title,'Document title','a worker without the title reader keeps the catalog record title');
assert.deepEqual(bare.puts,[]);

const refuse=(code)=>{const error=new Error(code);error.code=code;return error;};
let mode='existing',failGate=null,move=null,armed=null,paints=0,closes=0,markerCloses=0;
context.CanonicalCatalogReader={
 async catalogReaderGate(){if(failGate)throw refuse(failGate);return {mode,generation:2,state:mode==='d1'?'open':'legacy'};},
 async catalogReaderStill(){closes++;if(armed!=='marker'&&armed!=='unreadable')return;markerCloses++;if(markerCloses<2)return;throw refuse(armed==='unreadable'?'film_person_unavailable':'film_person_generation_moved');},
 async catalogMetadataFromD1(){return {};},
 async applySurfaceTitles(_env,films){paints++;armed=move;if(move)return;films[0].title='Канон';films[0].titleState='resolved';}
};
context.CanonicalReadModel={displayTitles:async()=>new Map()};
const recovery={ready:true,revision:'r',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false};
context.PredictionViewRead={
 async select(){
  if(branch==='legacy')return {legacy:true,async still(){closes++;if(armed==='prediction')throw refuse('prediction_view_route_moved');if(armed==='identity')throw refuse('prediction_view_identity_moved');}};
  return {async read(keys){const index=records.get(constant('ENRICHMENT_KEY')+'view-index.json');const byKey={};for(const key of keys)byKey[key]=index[key]?.prediction?{state:'present',filmId:'film:'+key,entry:index[key]}:{state:'absent'};return {byKey,captures:[],route:'film_id',token:'t'};},async recovery(){return recovery;},async still(){closes++;if(armed==='prediction')throw refuse('prediction_view_route_moved');if(armed==='identity')throw refuse('prediction_view_identity_moved');}};
 }
};
let branch='legacy';

mode='existing';failGate=null;move=null;paints=0;closes=0;
const standin=await get(env);
assert.equal(standin.status,200);
assert.equal(standin.body.films[0].title,'Document title','the explicit legacy stand-in keeps the catalog record title');
assert.equal(paints,0);
assert.ok(closes>0,'the legacy stand-in still closes the observations after the gate read');
assert.deepEqual(standin.puts,[]);

for(const code of ['film_person_held','film_person_unavailable']){
 failGate=code;move=null;
 const refused=await get(env);
 failGate=null;
 assert.equal(refused.status,503,code);
 assert.equal(refused.body.reason,code);
 assert.equal(refused.body.films,undefined,code+' does not answer the catalog title');
 assert.deepEqual(refused.puts,[]);
}

// The rows the title read proved carry their production countries (ADR 0244 amendment): one bulk read keyed by the proven film.id.
{
 const paint=context.CanonicalCatalogReader.applySurfaceTitles,asked=[];
 context.CanonicalCatalogReader.applySurfaceTitles=async(_env,films)=>{films[0].filmId='film:seven';};
 context.FilmTmdbDetail={async readCountriesByFilm(_env,ids){asked.push([...ids]);return new Map([['film:seven',['FR','US']]]);}};
 mode='d1';branch='legacy';move=null;
 const named=await get(env);
 assert.equal(named.status,200,JSON.stringify(named.body));
 assert.deepEqual([named.body.films[0].countries,asked],[['FR','US'],[['film:seven']]]);
 delete context.FilmTmdbDetail;context.CanonicalCatalogReader.applySurfaceTitles=paint;
}

mode='d1';
for(const next of ['legacy','scoped']){
 branch=next;move=null;paints=0;closes=0;
 const open=await get(env);
 assert.equal(open.status,200,next+' '+JSON.stringify(open.body));
 assert.equal(open.body.films[0].title,'Канон',next+' paints the canonical title');
 assert.ok(paints>0,next+' reads titles');
 assert.ok(closes>0,next+' closes after the title read');
 assert.deepEqual(open.puts,[]);
 for(const kind of ['prediction','identity','marker','unreadable']){
  move=kind;armed=null;paints=0;markerCloses=0;const before=puts.length;
  const moved=await get(env);
  move=null;armed=null;
  assert.ok(paints>0,next+' '+kind+' moved during the title read');
  assert.ok(kind==='prediction'||kind==='identity'||markerCloses>=2,next+' '+kind+' lets the metadata close succeed and refuses on the last title observation');
  const reason=kind==='marker'?'film_person_generation_moved':kind==='unreadable'?'film_person_unavailable':kind==='identity'?'prediction_view_identity_moved':'prediction_view_route_moved';
  assert.equal(moved.status,503,next+' '+kind);
  assert.equal(moved.body.reason,reason,next+' '+kind);
  assert.equal(moved.body.films,undefined,next+' '+kind+' does not return the composed page');
  assert.equal(moved.puts.length,before);
 }
}

console.log('catalog-available title fence: both prediction branches refuse a move during the title read, and a held marker is not a catalog title');
