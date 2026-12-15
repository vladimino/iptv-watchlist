// AIR-937: the published Finds route, on the real D1 catalog reader, before and after naming fields.
// Core proves response equivalence on four admissions. The production row count (14 653), forced GC and the
// heap and serialized-byte comparison run only from the non-functional callback. This does not reproduce a Worker isolate OOM.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {nonFunctional} from './suite-gate.mjs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const hour=3600000,G1='22222222-2222-4222-8222-222222222222';
const show=start=>({channelId:'c1',channel:'One',start,end:start+2*hour});
const prediction=()=>({predictedRating:4.5,probability4Plus:.74,confidence:'high',matchSignals:[],mainRisk:'Slow start',moodLabels:[],tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1});
const fingerprint={fingerprintHash:'f',plotMechanics:['investigation'],moodLabels:[],execution:{payoff:'strong',pacing:'unknown'}};
const current=()=>({prediction:prediction(),fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint});

function settle(){return new Promise(resolve=>setImmediate(resolve));}
async function collect(measure){if(!measure)return;for(let i=0;i<3;i++){global.gc();await settle();}}

async function prove(N,{measure}){
const now=Date.now();
const file=migrated();
sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+G1+"' WHERE id=1");
const shows=Array.from({length:6},(_,i)=>({channelId:'c'+i,channel:'Channel',start:i,end:i+1,title:'show-'+i}));
for(let at=1;at<=N;at+=400){
 const rows=[];
 const end=Math.min(N,at+399);
 for(let n=at;n<=end;n++){
  const id='tmdb_'+n;
  const payload=JSON.stringify({id,tmdbId:String(n),canonicalIdentity:'tmdb:'+n,title:'Film '+n,original:'Original '+n,year:1999,runtime:100,genres:['Драма'],genreIds:[18],overview:'o'.repeat(500),synopsis:'s'.repeat(240),aliases:['Alias'],normalizedTitle:'film',categories:['фильм'],poster:null,url:null,directors:[{id:'d',name:'Director'}],actors:[{id:'a',name:'Actor'}],shows,discoveredAt:'CANARY-UNUSED'});
  rows.push("('"+id+"','"+n+"','movie','tmdb:"+n+"',NULL,'"+G1+"',1,'current','"+payload.replace(/'/g,"''")+"')");
 }
 sql(file,'INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, observation_key, programme_run_id, generation, state, payload_json) VALUES '+rows.join(','));
}

const measured={bytes:0,heap:0};
const db=d1Standin(file,{onQuery(){}});
const prepare=db.prepare.bind(db);
db.prepare=sqlText=>{
 const statement=prepare(sqlText);
 const wrap=target=>{
  const all=target.all.bind(target);
  target.all=async()=>{
   const out=await all();
   if(measure&&sqlText.includes('discovery_admission')&&sqlText.includes("state='current'")&&sqlText.includes('ORDER BY film_id')){
    await collect(true);
    measured.bytes=Buffer.byteLength(JSON.stringify(out.results));
    measured.heap=process.memoryUsage().heapUsed;
   }
   return out;
  };
  return target;
 };
 wrap(statement);
 const bind=statement.bind.bind(statement);
 statement.bind=(...params)=>wrap(bind(...params));
 return statement;
};

const records=new Map();const puts=[];
const bucket={
 async get(key){return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;},
 async put(key,value){puts.push(key);records.set(key,JSON.parse(value));return {etag:'e'};},
 async list(){return {objects:[],truncated:false};}
};
const programme={runId:G1,updatedAt:new Date(now).toISOString(),films:[],catalogFilms:[1,2,3].map(n=>({id:'tmdb_'+n,tmdbId:String(n),title:'Film '+n,shows:[show(now-hour)]}))};
const watchlist={updatedAt:new Date(now).toISOString(),films:[]};
const PublishedEpg={
 async currentGeneration(){return {programmeRunId:G1,phase:'published',fence:'fence',generation:1};},
 async readDocumentAt(_env,_run,name){return name==='programme'?programme:watchlist;}
};
const dropFields={value:false};
const DiscoveryAuthority={
 ownsKey:Authority.ownsKey,
 readAuthority:Authority.readAuthority,
 readFilmAdmission:Authority.readFilmAdmission,
 routeRead(env,key,options){
  const next=dropFields.value&&options?{...options}:options;
  if(dropFields.value&&next)delete next.fields;
  return Authority.routeRead(env,key,next);
 }
};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},DiscoveryAuthority,PublishedEpg});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const src of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(src,'utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);
const worker=context.worker;
const profileKey=vm.runInContext('profileKey',context),enrichmentKey=vm.runInContext('ENRICHMENT_KEY',context);
records.set(profileKey,{version:1,profileHash:'p1'});
records.set('metadata.json',{});
records.set(enrichmentKey+'view-index.json',{tmdb_1:current(),tmdb_2:current(),tmdb_3:current()});
const env={BUCKET:bucket,DB:db};

async function call(drop){
 dropFields.value=drop;
 const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),env,{waitUntil(){}});
 const text=await response.text();
 return {status:response.status,body:text.startsWith('{')?JSON.parse(text):text,bytes:measured.bytes,heap:measured.heap};
}

const full=await call(true);
await collect(measure);
const slim=await call(false);
assert.equal(full.status,200,JSON.stringify(full.body).slice(0,300));
assert.equal(slim.status,200,JSON.stringify(slim.body).slice(0,300));
assert.ok(full.body.films.length>0&&slim.body.films.length>0);
const comparable=body=>{const copy=structuredClone(body);delete copy.generatedAt;delete copy.window;return copy;};
assert.deepEqual(comparable(slim.body),comparable(full.body),'field projection and the route response stay equivalent');
assert.deepEqual(puts,[]);
if(measure){
 assert.ok(slim.bytes<full.bytes*0.85, 'field rows '+slim.bytes+' vs payload rows '+full.bytes);
 assert.ok(slim.heap<full.heap, 'field heap '+slim.heap+' vs payload heap '+full.heap);
 console.log(JSON.stringify({films:slim.body.films.length,payloadBytes:full.bytes,fieldBytes:slim.bytes,payloadHeap:full.heap,fieldHeap:slim.heap}));
}
return slim.body.films.length;
}

if(process.env.CATALOG_FIELD_BYTES_SCALE==='production'){
 if(typeof global.gc!=='function')throw new Error('production scale needs --expose-gc');
 const films=await prove(14653,{measure:true});
 console.log('catalog-available-field-bytes production films '+films);
}else{
 const films=await prove(4,{measure:false});
 assert.ok(films>0);
 console.log('catalog-available-field-bytes core films '+films);
 await nonFunctional('catalog-available-field-bytes-production',()=>{
  const child=spawnSync(process.execPath,['--expose-gc',process.argv[1]],{stdio:'inherit',env:{...process.env,CATALOG_FIELD_BYTES_SCALE:'production',IPTV_TEST_SUITE:'non-functional'}});
  assert.equal(child.status,0,'production field-bytes child failed');
 });
}
