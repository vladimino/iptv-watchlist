// Compact Finds route contract that does not re-execute under --expose-gc and does not build the 2,000-film catalog.
// The WeakRef lifetime check stays in catalog-available-retention.mjs (nightly).
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';

const source=fs.readFileSync('src/worker.js','utf8');
const hour=3600000,now=Date.now(),G1='22222222-2222-4222-8222-222222222222';
const profile={version:1,profileHash:'p1'};
const prediction=()=>({predictedRating:4.5,probability4Plus:.74,confidence:'high',matchSignals:[],mainRisk:'Slow start',moodLabels:[],tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1});
const show=start=>({channelId:'c1',channel:'One',start,end:start+2*hour});
let branch='legacy';

const records=new Map();const puts=[];
const film={id:'tmdb_7',tmdbId:'7',canonicalIdentity:'tmdb:7',title:'Document title',original:'Original Seven',year:2020,runtime:100,genres:['Драма'],poster:null,url:null,aliases:[],directors:[],actors:[],shows:[show(now-hour)],showsProgrammeRunId:G1,discoveredAt:new Date(now).toISOString()};
const catalogDoc={tmdb_7:film};
const watchlistDoc={updatedAt:new Date(now).toISOString(),films:[],retention:'watchlist'};
const indexDoc={tmdb_7:{prediction:prediction(),fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint:{fingerprintHash:'f',plotMechanics:[],moodLabels:[],execution:{}},retention:'index'}};
const bucket={
 async get(key){
  if(key.endsWith('discovered-films.json'))return {etag:'e',json:async()=>catalogDoc};
  if(key.endsWith('watchlist.json'))return {etag:'e',json:async()=>watchlistDoc};
  if(key.endsWith('view-index.json'))return {etag:'e',json:async()=>indexDoc};
  return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;
 },
 async put(key){puts.push(key);return {etag:'e'};},
 async list(){return {objects:[],truncated:false};}
};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js']){
 vm.runInContext((file==='src/worker.js'?source:fs.readFileSync(file,'utf8')).replace('export default','globalThis.worker='),context);
}
installViewIndexFixture(context);
let statements=0,paints=0,personReads=0;
context.CanonicalCatalogReader={
 async catalogReaderGate(){statements++;return {mode:'d1',generation:2,state:'open'};},
 async catalogReaderStill(){statements++;},
 async catalogMetadataFromD1(){statements++;return {};},
 async catalogEmbeddedCast(){statements++;const error=new Error('canonical_read_unavailable');error.code='canonical_read_unavailable';throw error;},
 async catalogCastStill(){statements++;},
 async applySurfaceTitles(_env,films){paints++;statements++;films[0].title='Канон';films[0].titleState='resolved';}
};
context.CanonicalReadModel={displayTitles:async()=>{statements++;return new Map();}};
const recovery={ready:true,revision:'r',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false};
context.PredictionViewRead={
 async select(){
  if(branch==='legacy')return {legacy:true,async still(){statements++;}};
  return {async read(keys){statements++;const byKey={};for(const key of keys)byKey[key]=indexDoc[key]?.prediction?{state:'present',filmId:'film:'+key,entry:indexDoc[key]}:{state:'absent'};return {byKey,captures:[],route:'film_id',token:'t'};},async recovery(){statements++;return recovery;},async still(){statements++;}};
 }
};
const env={BUCKET:bucket,DB:{prepare(){return {async first(){personReads++;statements++;return {mode:'canonical',generation:4};}};}}};
const worker=context.worker;
const profileKey=vm.runInContext('profileKey',context);
records.set('epg/published-generation.json',{phase:'published',programmeRunId:G1});
for(const key of ['programme.json','epg/generations/'+G1+'/programme.json'])records.set(key,{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],stats:{}});
records.set(profileKey,profile);
for(const next of ['legacy','scoped']){
 branch=next;paints=0;personReads=0;puts.length=0;
 const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),env,{waitUntil(){}});
 const body=await response.json();
 assert.equal(response.status,200,next+' '+JSON.stringify(body.error||body));
 assert.equal(body.films.length,1,next);
 assert.equal(body.films[0].title,'Канон',next);
 assert.equal(body.films[0].titleState,'resolved',next);
 assert.equal(body.personReader.mode,'canonical',next+' keeps the person fence');
 assert.equal(body.personReader.generation,4,next);
 assert.equal(body.castOverlap,'unavailable',next+' keeps the films when only the cast read fails');
 assert.equal(paints,1,next+' paints once');
 assert.ok(personReads>=2,next+' reads the person marker before and after the body');
 assert.deepEqual(puts,[]);
}
console.log('catalog-available retention contract: person fence, cast unavailable, resolved title, one paint, no write');
