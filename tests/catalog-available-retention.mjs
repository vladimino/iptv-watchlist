// AIR-937 review: the Finds route itself, on one fixture, with and without dropping the composition maps.
// A WeakRef at the blocked title read is the lifetime check. Heap numbers are printed, not asserted.
// This does not reproduce a Worker isolate OOM.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';

if(typeof global.gc!=='function'){
 const child=spawnSync(process.execPath,['--expose-gc',process.argv[1]],{stdio:'inherit'});
 process.exit(child.status??1);
}

const source=fs.readFileSync('src/worker.js','utf8');
const hour=3600000,now=Date.now(),G1='22222222-2222-4222-8222-222222222222';
const profile={version:1,profileHash:'p1'};
const prediction=()=>({predictedRating:4.5,probability4Plus:.74,confidence:'high',matchSignals:[],mainRisk:'Slow start',moodLabels:[],tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1});
const show=start=>({channelId:'c1',channel:'One',start,end:start+2*hour});

function settle(){return new Promise(resolve=>setImmediate(resolve));}
async function collect(){for(let i=0;i<4;i++){global.gc();await settle();}}

function live(ref){return ref.deref()!==undefined;}

async function run(label,workerSource){
 workerSource=workerSource.replace(
  "[catalog,[watchlist,index,profile,titleExclusion]]=await Promise.all([pinnedRunId?catalogGenerationCopy(env,publication,pinnedRunId,'discovered-films.json',projection):loadJSON(env,'epg/discovered-films.json').then(value=>projectCatalogObject(value,projection)),others]);",
  "[catalog,[watchlist,index,profile,titleExclusion]]=await Promise.all([pinnedRunId?catalogGenerationCopy(env,publication,pinnedRunId,'discovered-films.json',projection):loadJSON(env,'epg/discovered-films.json').then(value=>projectCatalogObject(value,projection)),others]);globalThis.__held={catalog,watchlist,index};"
 );
 assert.ok(workerSource.includes('globalThis.__held'),label+' marks the composed maps');
 const records=new Map();const puts=[];
 const holder={catalogDoc:null,watchlistDoc:null,indexDoc:null};
 function plant(){
  const film={id:'tmdb_7',tmdbId:'7',canonicalIdentity:'tmdb:7',title:'Document title',original:'Original Seven',year:2020,runtime:100,genres:['Драма'],poster:null,url:null,aliases:['ALIAS-7'],directors:[],actors:[],shows:[show(now-hour)],showsProgrammeRunId:G1,discoveredAt:new Date(now).toISOString()};
  const catalogDoc={tmdb_7:film};
  for(let i=8;i<2008;i++)catalogDoc['tmdb_'+i]={id:'tmdb_'+i,tmdbId:String(i),canonicalIdentity:'tmdb:'+i,title:'Skeleton '+i,original:'Original '+i,year:1990,aliases:[]};
  const watchlistDoc={updatedAt:new Date(now).toISOString(),films:[],retention:'watchlist'};
  const indexDoc={tmdb_7:{prediction:prediction(),fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint:{fingerprintHash:'f',plotMechanics:[],moodLabels:[],execution:{}}},retention:'index'};
  for(let i=8;i<2008;i++)indexDoc['tmdb_'+i]={prediction:prediction(),fingerprintHash:'f'};
  holder.catalogDoc=catalogDoc;holder.watchlistDoc=watchlistDoc;holder.indexDoc=indexDoc;
 }
 const bucket={
  async get(key){
   if(key.endsWith('discovered-films.json'))return {etag:'e',json:async()=>holder.catalogDoc};
   if(key.endsWith('watchlist.json'))return {etag:'e',json:async()=>holder.watchlistDoc};
   if(key.endsWith('view-index.json'))return {etag:'e',json:async()=>holder.indexDoc};
   return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;
  },
  async put(key){puts.push(key);return {etag:'e'};},
  async list(){return {objects:[],truncated:false};}
 };
 const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,WeakRef,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,setImmediate,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},fetch:async()=>new Response('unexpected',{status:599})});
 vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
 for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js']){
  const text=file==='src/worker.js'?workerSource:fs.readFileSync(file,'utf8');
  vm.runInContext(text.replace('export default','globalThis.worker='),context);
 }
 installViewIndexFixture(context);
 const worker=context.worker;
 const profileKey=vm.runInContext('profileKey',context),enrichment=vm.runInContext('ENRICHMENT_KEY',context);
 records.set('epg/published-generation.json',{phase:'published',programmeRunId:G1});
 for(const key of ['programme.json','epg/generations/'+G1+'/programme.json'])records.set(key,{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],stats:{}});
 records.set(profileKey,profile);
 let statements=0,paints=0,markerCloses=0,personReads=0;
 let openGate=()=>{},opened=()=>{};
 context.CanonicalCatalogReader={
  async catalogReaderGate(){statements++;return {mode:'d1',generation:2,state:'open'};},
  async catalogReaderStill(){statements++;markerCloses++;},
  async catalogMetadataFromD1(){statements++;return {};},
  async catalogEmbeddedCast(){statements++;const error=new Error('canonical_read_unavailable');error.code='canonical_read_unavailable';throw error;},
  async catalogCastStill(){statements++;},
  async applySurfaceTitles(_env,films){
   paints++;statements++;
   const heldRefs=context.__held;
   context.__held=null;
   holder.catalogDoc=holder.watchlistDoc=holder.indexDoc=null;
   const seenRefs={catalog:new WeakRef(heldRefs.catalog),watchlist:new WeakRef(heldRefs.watchlist),index:new WeakRef(heldRefs.index)};
   heldRefs.catalog=heldRefs.watchlist=heldRefs.index=null;
   await collect();
   const atTitle={catalog:live(seenRefs.catalog),watchlist:live(seenRefs.watchlist),index:live(seenRefs.index),heap:process.memoryUsage().heapUsed};
   openGate=()=>{};
   const release=new Promise(resolve=>{openGate=resolve;});
   opened({atTitle});
   await release;
   films[0].title='Канон';films[0].titleState='resolved';
  }
 };
 context.CanonicalReadModel={displayTitles:async()=>{statements++;return new Map();}};
 const recovery={ready:true,revision:'r',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false};
 context.PredictionViewRead={
  async select(){
   if(branch==='legacy')return {legacy:true,async still(){statements++;}};
   return {async read(keys){statements++;const byKey={};const index=holder.indexDoc||{};for(const key of keys)byKey[key]=index[key]?.prediction?{state:'present',filmId:'film:'+key,entry:index[key]}:{state:'absent'};return {byKey,captures:[],route:'film_id',token:'t'};},async recovery(){statements++;return recovery;},async still(){statements++;}};
  }
 };
 const env={BUCKET:bucket,DB:{prepare(){return {async first(){personReads++;statements++;return {mode:'canonical',generation:4};}};}}};
 const get=async()=>{puts.length=0;const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),env,{waitUntil(){}});return {status:response.status,body:await response.json(),puts:[...puts]};};
 const out={};
 for(const next of ['legacy','scoped']){
  branch=next;paints=0;markerCloses=0;personReads=0;statements=0;plant();
  const openedPromise=new Promise(resolve=>{opened=resolve;});
  const pending=get().catch(error=>{console.error(label,next,'route failed',error);throw error;});
  const seen=await Promise.race([openedPromise,pending.then(()=>{throw new Error(label+' '+next+' returned before the title read');})]);
  const heapAtTitle=seen.atTitle.heap;
  openGate();
  const answered=await pending;
  assert.equal(answered.status,200,label+' '+next+' '+JSON.stringify(answered.body.error||answered.body));
  assert.equal(answered.body.films.length,1,label+' '+next);
  assert.equal(answered.body.films[0].title,'Канон',label+' '+next);
  assert.equal(answered.body.films[0].titleState,'resolved',label+' '+next);
  assert.equal(answered.body.personReader.mode,'canonical',label+' '+next+' keeps the person fence');
  assert.equal(answered.body.personReader.generation,4,label+' '+next);
  assert.equal(answered.body.castOverlap,'unavailable',label+' '+next+' keeps the films when only the cast read fails');
  assert.equal(paints,1,label+' '+next+' paints once');
  assert.ok(markerCloses>0,label+' '+next+' closes the title marker');
  assert.ok(personReads>=2,label+' '+next+' reads the person marker before and after the body');
  assert.deepEqual(answered.puts,[]);
  out[next]={body:answered.body,atTitle:seen.atTitle,statements,heapAtTitle};
 }
 return out;
}

let branch='legacy';
const released=await run('released',source);
const heldSource=source.replace(/\n *releaseComposition\(\);\n/g,'\n');
assert.notEqual(heldSource,source,'the held variant removes the release calls');
const held=await run('held',heldSource);

for(const next of ['legacy','scoped']){
 assert.equal(held[next].atTitle.catalog,true,next+' without the release still holds the catalog at the title read');
 assert.equal(held[next].atTitle.watchlist,true,next+' without the release still holds the Watchlist promise result');
 assert.equal(held[next].atTitle.index,true,next+' without the release still holds the view index');
 assert.equal(released[next].atTitle.catalog,false,next+' drops the catalog before the title read');
 assert.equal(released[next].atTitle.watchlist,false,next+' drops the Watchlist document before the title read');
 assert.equal(released[next].atTitle.index,false,next+' drops the view index before the title read');
 const comparable=body=>{const copy=structuredClone(body);delete copy.generatedAt;delete copy.window;return copy;};
 assert.deepEqual(comparable(released[next].body),comparable(held[next].body),next+' answer is the same either way');
 assert.equal(released[next].statements,held[next].statements,next+' does the same stubbed reads either way');
 console.log(JSON.stringify({branch:next,heldHeap:held[next].heapAtTitle,releasedHeap:released[next].heapAtTitle,statements:released[next].statements}));
}

console.log('catalog-available retention: both paths drop the catalog, Watchlist and view index before the title read; the answer, person fence and read count stay');
