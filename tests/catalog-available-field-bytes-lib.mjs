// AIR-937 / AIR-948: shared Finds field-projection fixture. Executing this file runs no check.
// tests/catalog-available-field-bytes.mjs proves route equivalence on four admissions.
// tests/catalog-available-field-bytes-production.mjs measures the 14 653-admission heap and byte comparison.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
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

export async function prove(N,{measure,bounded=false,airing=[1,2,3],conflict=false}={}){
const shown=conflict?[...airing,42]:[...airing];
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
if(bounded){
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 const poster='https://image.example/'+'p'.repeat(180)+'.jpg';
 for(let at=1;at<=N;at+=400){
  const films=[],claims=[],meta=[];
  const end=Math.min(N,at+399);
  for(let n=at;n<=end;n++){
   const id='film:tmdb_'+n;
   films.push("('"+id+"',1,'tmdb:"+n+"','Film "+n+"','2026-12-15T00:00:00.000Z')");
   claims.push("('"+id+"','tmdb','"+n+"',1,0),('"+id+"','letterboxd','lid"+n+"',1,0)");
   meta.push("('"+id+"',1,1999,NULL,NULL,'"+poster+"','https://letterboxd.com/film/n"+n+"/','[]',NULL,'{}',NULL,NULL,'2026-12-15T00:00:00.000Z')");
  }
  sql(file,'INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES '+films.join(','));
  sql(file,'INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES '+claims.join(','));
  sql(file,'INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES '+meta.join(','));
 }
 if(conflict){
  const airingPayload=JSON.stringify({id:'tmdb_42',tmdbId:'42',canonicalIdentity:'tmdb:42',title:'Unresolved',original:'Unresolved',year:1999,runtime:100,genres:['Драма'],poster:null,url:null,shows:[]}).replace(/'/g,"''");
  const witnessPayload=JSON.stringify({id:'tmdb_900000',tmdbId:'900000',canonicalIdentity:'tmdb:900000',title:'Physical',original:'Physical',year:1999,runtime:100,genres:['Драма'],poster:null,url:null,shows:[]}).replace(/'/g,"''");
  sql(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:900000',1,'tmdb:42','Physical','2026-12-15T00:00:00.000Z')");
  sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:900000','tmdb','42',1,0)");
  sql(file,"INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES ('film:tmdb:900000',1,1999,NULL,NULL,'https://image.example/physical-claim.jpg','https://letterboxd.com/film/physical/','[]',NULL,'{}',NULL,NULL,'2026-12-15T00:00:00.000Z')");
  sql(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('tmdb_42','42','movie','tmdb:42',NULL,'"+G1+"',1,'current','"+airingPayload+"'),('tmdb_900000','900000','movie','tmdb:900000',NULL,'"+G1+"',1,'current','"+witnessPayload+"')");
 }
}

const measured={bytes:0,heap:0,metaRows:0,metaStatements:0,metaBytes:0,metaHeapHighWater:0,stages:[]};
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
   if(bounded&&/FROM film\b|film_external_id|film_metadata/.test(sqlText)){measured.metaStatements++;measured.metaRows+=(out.results||[]).length;measured.metaBytes+=Buffer.byteLength(JSON.stringify(out.results||[]));const used=process.memoryUsage().heapUsed;if(used>measured.metaHeapHighWater)measured.metaHeapHighWater=used;}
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
const programme={runId:G1,updatedAt:new Date(now).toISOString(),films:[],catalogFilms:shown.map(n=>({id:'tmdb_'+n,tmdbId:String(n),title:'Film '+n,shows:[show(now-hour)]}))};
const watchlist={updatedAt:new Date(now).toISOString(),films:[]};
const PublishedEpg={
 async currentGeneration(){return {programmeRunId:G1,phase:'published',fence:'fence',generation:1};},
 async readDocumentAt(_env,_run,name){return name==='programme'?programme:watchlist;}
};
const priorMode={value:false};
const DiscoveryAuthority={
 ownsKey:Authority.ownsKey,
 readAuthority:Authority.readAuthority,
 readFilmAdmission:Authority.readFilmAdmission,
 routeRead(env,key,options){
  const next=priorMode.value&&options?{...options}:options;
  if(priorMode.value&&next){if(bounded){delete next.onlyTmdbIds;delete next.titleWitness;}else delete next.fields;}
  return Authority.routeRead(env,key,next);
 }
};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},DiscoveryAuthority,PublishedEpg});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
if(bounded){vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority'),context);vm.runInContext(catalogReaderScope(context),context);}
for(const src of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(src,'utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);
if(bounded)vm.runInContext(`{
 const next=findsCatalogMetadata;
 findsCatalogMetadata=async function(env,catalog,programme,watchlist,index,airing){
  const out=env&&env.findsMetadataPrior===true?await catalogMetadataRead(env,catalogBridgeIds({catalog,programme,watchlist,index})):await next(env,catalog,programme,watchlist,index,airing);
  sampleStage('metadataReturn',sampleHeap());
  return out;
 };
 const compose=catalogAvailable;
 catalogAvailable=function(input){
  const name=input&&input.collectCandidates?'dry':'final';
  sampleStage(name+'Before',sampleHeap());
  const answer=compose(input);
  sampleStage(name+'After',sampleHeap());
  return answer;
 };
 const finish=finishAvailableAnswer;
 finishAvailableAnswer=async function(env,answer,still,close){
  sampleStage('afterCompositionRelease',sampleHeap());
  const out=await finish(env,answer,still,close);
  sampleStage('afterTitleFinish',sampleHeap());
  return out;
 };
}`,context);
context.sampleHeap=()=>process.memoryUsage().heapUsed;
context.sampleStage=(name,heap)=>{measured.stages.push([name,heap]);};
const worker=context.worker;
const profileKey=vm.runInContext('profileKey',context),enrichmentKey=vm.runInContext('ENRICHMENT_KEY',context);
records.set(profileKey,{version:1,profileHash:'p1'});
records.set('metadata.json',{});
records.set(enrichmentKey+'view-index.json',Object.fromEntries(shown.map(n=>['tmdb_'+n,current()])));
if(bounded)context.PredictionViewRead={async select(){return {async read(keys){const index=records.get(enrichmentKey+'view-index.json')||{};const byKey={};for(const key of keys)byKey[key]=index[key]?{state:'present',filmId:'film:'+key,entry:index[key]}:{state:'absent',filmId:'film:'+key};return {byKey};},async recovery(){return {ready:true,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false};},async still(){}};}};
const env={BUCKET:bucket,DB:db};

async function call(prior){
 priorMode.value=prior;
 measured.metaRows=0;measured.metaStatements=0;measured.metaBytes=0;measured.metaHeapHighWater=0;measured.stages=[];
 env.findsMetadataPrior=bounded&&prior;
 const started=Date.now(),cpu=process.cpuUsage();
 const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),env,{waitUntil(){}});
 const text=await response.text();
 const spent=process.cpuUsage(cpu);
 return {status:response.status,body:text.startsWith('{')?JSON.parse(text):text,bytes:measured.bytes,heap:measured.heap,metaRows:measured.metaRows,metaStatements:measured.metaStatements,metaBytes:measured.metaBytes,metaHeapHighWater:measured.metaHeapHighWater,stages:measured.stages.map(([name,heap])=>[name,heap]),wallMs:Date.now()-started,cpuUserUs:spent.user,cpuSystemUs:spent.system};
}

const full=await call(true);
await collect(measure);
const slim=await call(false);
assert.equal(full.status,200,JSON.stringify(full.body).slice(0,300));
assert.equal(slim.status,200,JSON.stringify(slim.body).slice(0,300));
assert.ok(full.body.films.length>0&&slim.body.films.length>0);
const comparable=body=>{const copy=structuredClone(body);delete copy.generatedAt;delete copy.window;return copy;};
assert.deepEqual(comparable(slim.body),comparable(full.body),'field projection and the route response stay equivalent');
if(conflict)assert.equal(slim.body.films.find(film=>String(film.tmdbId)==='42').poster,'https://image.example/physical-claim.jpg');
assert.deepEqual(puts,[]);
if(measure&&!bounded){
 assert.ok(slim.bytes<full.bytes*0.85, 'field rows '+slim.bytes+' vs payload rows '+full.bytes);
 assert.ok(slim.heap<full.heap, 'field heap '+slim.heap+' vs payload heap '+full.heap);
 console.log(JSON.stringify({films:slim.body.films.length,payloadBytes:full.bytes,fieldBytes:slim.bytes,payloadHeap:full.heap,fieldHeap:slim.heap}));
}
if(measure&&bounded){
 await collect(true);
 const after=process.memoryUsage().heapUsed;
 if(N>100)assert.ok(slim.metaBytes<full.metaBytes, 'metadata bytes '+slim.metaBytes+' vs prior '+full.metaBytes);
 console.log(JSON.stringify({films:slim.body.films.length,note:'Node heapUsed samples, not a Worker isolate peak. metaBytes is the sum of serialized SQL results, not a peak. metaRows is a row count, not bytes.',priorCatalogBytes:full.bytes,boundedCatalogBytes:slim.bytes,priorCatalogHeap:full.heap,boundedCatalogHeap:slim.heap,priorMetaBytes:full.metaBytes,boundedMetaBytes:slim.metaBytes,priorMetaRows:full.metaRows,boundedMetaRows:slim.metaRows,metaRowsUnchanged:full.metaRows===slim.metaRows,priorMetaStatements:full.metaStatements,boundedMetaStatements:slim.metaStatements,priorMetaHeapHighWater:full.metaHeapHighWater,boundedMetaHeapHighWater:slim.metaHeapHighWater,priorStages:full.stages,boundedStages:slim.stages,priorWallMs:full.wallMs,boundedWallMs:slim.wallMs,priorCpuUserUs:full.cpuUserUs,boundedCpuUserUs:slim.cpuUserUs,priorCpuSystemUs:full.cpuSystemUs,boundedCpuSystemUs:slim.cpuSystemUs,heapAfterRoute:after}));
}
return slim.body.films.length;
}
