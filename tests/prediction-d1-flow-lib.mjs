import {scratchDir} from './scratch-dir.mjs';
// A prediction run on the real Worker code with the prediction domain in D1 mode (as production runs it) over a sqlite D1 stand-in and an in-memory R2.
// Shared by the AIR-441 tests. Local stand-ins only; nothing here calls Cloudflare, TMDB or production.
import fs from 'node:fs';import vm from 'node:vm';import os from 'node:os';import path from 'node:path';import {installViewIndexFixture} from './view-index-fixture.mjs';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PredictionAux from '../src/prediction-aux-d1.js';
import * as FilmPredictionExport from '../src/film-prediction-export.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';

const root=scratchDir('iptv-prediction-flow-');
let databases=0;
let LABEL_STARTS=false;
export const labelStarts=(on=true)=>{LABEL_STARTS=on;};
export const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=(result.stdout||'').trim();return out?JSON.parse(out):[];};
// AIR-987: a private copy of the run-level schema template (tests/schema-template.mjs); only the migration-chain tests replay the chain themselves.
export function migrated(upTo=Infinity){
 return migratedCopy(path.join(root,'flow-'+(databases++)+'.sqlite'),upTo);
}
// `extra(n)` adds fields to film n (for example genres or a synopsis that fingerprint evidence cites).
// AIR-553: `aux:'closed'` sets the marker to closed (ADR 0196); `aux:'d1'` goes r2 -> closed -> d1 (the only chain the schema allows) and flips the auxiliary-state marker (stage, sources, manifest, outbox in D1) and gives the Worker scope the PredictionAux module; `aux:'r2'` gives the module with the marker at r2
// (the production default before the activation); without the option the module is absent, as in every older test.
export async function flowWorld({scope=true,films=40,extra=null,aux='d1',schema=Infinity,rowStats=null,policy=false,logicalClock=false,existing=null}={}){
 const hooks={write:null,query:null};
 const records=new Map(),etags=new Map();let revision=0;
 const bucket={
  async get(key){return records.has(key)?{etag:etags.get(key),size:JSON.stringify(records.get(key)).length,json:async()=>structuredClone(records.get(key)),text:async()=>JSON.stringify(records.get(key))}:null;},
  async put(key,value,options={}){const c=options.onlyIf;if(c?.etagDoesNotMatch==='*'&&records.has(key)||c?.etagMatches&&c.etagMatches!==etags.get(key))return null;records.set(key,JSON.parse(value));etags.set(key,String(++revision));return {etag:etags.get(key)};},
  async head(key){return records.has(key)?{etag:etags.get(key)}:null;},list:async()=>({objects:[],truncated:false}),delete:async()=>{}
 };
 const logs=[],capture={log:(...a)=>logs.push(a.join(' ')),info:()=>{},error:()=>{},warn:()=>{}};
 // `existing`: a database that already holds its authorities (a flipped and unflipped world); only the discovery one is opened here
 const file=existing??migrated(schema);
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 if(existing)aux='as_is';else sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 if(aux==='closed'||aux==='d1')sql(file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
 if(aux==='d1')sql(file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
 // A D1 round trip is a statement run on its own (`queries`) or a batch (`batches`); a batch of reads is not seen by `onQuery`.
 const stats={queries:0,batches:0,writeBatches:0};
 // hooks.query(text) sees every statement, run on its own or inside a batch (a test can count or react to the statements it cares about).
 const db=d1Standin(file,{rowStats,onQuery:text=>{stats.queries++;if(hooks.query)return hooks.query(text);},onBatch:async statements=>{stats.batches++;if(hooks.query)for(const item of statements)await hooks.query(item.text);if(!statements.every(item=>/^\s*SELECT/i.test(item.text))){stats.writeBatches++;if(hooks.write)await hooks.write(statements,stats.writeBatches);}}});
 const env={BUCKET:bucket,DB:db,PREDICTION_DB_REQUIRED:'on'};
 const module=scope?PredictionD1:{...PredictionD1,scopeRequest:undefined};
 // A logical clock moves only when a scheduled wait fires, and by that delay. Date is a real Date. No timer handle is kept. JOIN_WAIT_MS in the Worker is unchanged.
 let logical=Date.now(),waits=0,markAt=logical,markWaits=0;
 const waitHook={fn:null};
 class ClockDate extends Date{static now(){return logical;}constructor(...args){super(...(args.length?args:[logical]));}}
 const logicalSetTimeout=(fn,ms)=>{const delay=Number(ms)||0;queueMicrotask(()=>{logical+=delay;waits++;if(waitHook.fn)waitHook.fn({delay,waits:waits-markWaits,advanced:logical-markAt});fn();});return 0;};
 const ctx=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date:logicalClock?ClockDate:Date,Intl,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console:capture,setTimeout:logicalClock?logicalSetTimeout:setTimeout,clearTimeout:logicalClock?()=>{}:clearTimeout,DiscoveryAuthority:Authority,PredictionD1:module,PredictionAux,encodeURIComponent,decodeURIComponent});
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
 if(policy)for(const f of ['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js'])vm.runInContext(fs.readFileSync(f,'utf8'),ctx);
 for(const f of ['src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(f,'utf8').replace('export default','globalThis.worker='),ctx);
 ctx.FilmPredictionExport=FilmPredictionExport;
 installViewIndexFixture(ctx);vm.runInContext('derivedViewIndex=async function(env,options){return PredictionD1.derivedIndex(env,options?.moodFacet===undefined?canonicalMoodFacet:options.moodFacet);}',ctx);// AIR-558: the prediction domain is real D1 here, so the derived index is its own rows (no ratings overlay in this world)
 // ADR 0195: the plain call, exactly as sent (the ownership tests use it for calls without a label).
 const rawApi=async(route,body)=>{const r=await ctx.worker.fetch(new Request('https://site.example/api/enrichment/'+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),env);return {status:r.status,data:await r.json()};};
 // A call of a run that carries a Task label sends that label, as the standing Task does; a run without one is called without. A test may opt in (`labelStarts()`) to label its real scheduled starts.
 const api=async(route,body)=>{
  if(LABEL_STARTS&&route==='batch/start'&&body&&body.trigger==='scheduled'&&body.dryRun!==true&&body.taskId===undefined)body={...body,taskId:'task00'};
  if(['heartbeat','complete','batch/hold','batch/submit'].includes(route)&&body&&typeof body.runId==='string'&&body.taskId===undefined&&body.dryRun!==true&&/^[A-Za-z0-9_-]{1,100}$/.test(body.runId)){
   const rows=sql(file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+body.runId+"'");const label=rows[0]?JSON.parse(rows[0].d).taskId:undefined;if(label)body={...body,taskId:label};
  }
  return rawApi(route,body);
 };
 const now=Date.now(),film=n=>({id:'tmdb_'+n,title:'tmdb_'+n,original:'tmdb_'+n,year:2020,tmdbId:String(n),canonicalIdentity:'tmdb:'+n,genres:[],actors:[],directors:[],shows:[{start:now}],...(extra?extra(n):{})});
 const list=[];for(let n=1;n<=films;n++)list.push(film(n));
 sql(file,"INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, observation_key, programme_run_id, generation, state, payload_json) VALUES "+list.map(f=>"('"+f.id+"','"+f.tmdbId+"','movie','"+f.canonicalIdentity+"','"+f.id+"','p1',1,'current','"+JSON.stringify(f).replace(/'/g,"''")+"')").join(','));
 records.set('programme.json',{runId:'p1',films:[]});records.set('sync.json',{runId:'p1',stage:'complete'});
 const profile={version:1,profileHash:'p',profile:{ratingScale:'Half stars'}};
 records.set('enrichment/profile/versions/1.json',profile);
 await PredictionD1.saveMutable(env,'enrichment/profile/current.json',profile);
 const EXECUTION=JSON.parse(JSON.stringify(vm.runInContext('EXECUTION',ctx)));
 const execution=Object.fromEntries(Object.entries(EXECUTION).map(([k,v])=>[k,v.includes('unknown')?'unknown':v[0]]));
 const fingerprint={fingerprintSchemaVersion:2,plotMechanics:['heist','investigation'],execution,moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle'],risks:['Mixed payoff'],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:['model_knowledge']};
 const prediction={predictedRating:3.5,probability4Plus:.45,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
 const manifests=new Map();
 const clock={mark(){markAt=logical;markWaits=waits;},onWait(fn){waitHook.fn=fn;},get waits(){return waits-markWaits;},get advanced(){return logical-markAt;}};
 return {records,file,env,db,stats,hooks,api,rawApi,logs,ctx,fingerprint,prediction,clock,
  // Batch runner v2 (the only runner since ADR 0167): rebuild the queue, then one batch start whose answer is the manifest (runId, lease.epoch, films).
  async reconcileAndStart(body={}){const built=await api('queue/reconcile',{});const start=await api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:LABEL_STARTS?'scheduled':'manual',capacity:{remainingPercent:100},...body});if(start.status===200&&start.data.runId)manifests.set(start.data.runId,{manifest:start.data,sent:new Set()});return {built,start};},
  // One film per batch submit: the next manifest film of the run not yet sent. Returns the answer and the D1 round trips of the submit.
  async pair(runId,item={}){
   const held=manifests.get(runId);if(!held)throw new Error('pair: no manifest for run '+runId);
   const film=held.manifest.films.find(f=>!held.sent.has(f.filmId));if(!film)throw new Error('pair: manifest spent');held.sent.add(film.filmId);
   const trips=()=>stats.queries+stats.batches,q0=trips();
   const submit=await api('batch/submit',{runId,epoch:held.manifest.lease.epoch,items:[{filmId:film.filmId,...(film.plan==='prediction_only'?{}:{fingerprint}),prediction,...item}]});
   return {filmId:film.filmId,plan:film.plan,submit,submitQueries:trips()-q0};
  }};
}

// AIR-591: the four auxiliary families live only in D1; these read them back through the repository module over the world's database (never an R2 key).
export const auxManifest=(w,runId)=>PredictionAux.readManifest(w.db,runId);
export const auxSource=async(w,runId)=>(await PredictionAux.readSource(w.db,runId))?.value??null;
export const auxStage=async w=>(await PredictionAux.readStage(w.db)).items;
export const outboxRows=w=>sql(w.file,'SELECT event_key AS key, state, attempts, event_json AS json FROM prediction_event_outbox ORDER BY event_key').map(row=>({...row,event:row.json?JSON.parse(row.json):null}));
export const outboxRow=(w,key)=>outboxRows(w).find(row=>row.key===key)||null;
// Test-only: makes a run's persisted manifest invisible (its rows are renamed under a hidden id; the immutability triggers are dropped for the move and recreated at once) and returns the function that
// brings it back. It stands in for "the manifest is not stored yet" of the legacy R2 tests, which deleted and re-created the R2 object.
export function hideManifest(w,runId){
 const names=['prediction_run_manifest_no_update','prediction_run_manifest_piece_no_update'];
 const triggers=sql(w.file,"SELECT sql FROM sqlite_master WHERE type='trigger' AND name IN ('"+names.join("','")+"')").map(row=>row.sql+';').join('\n');
 const hidden='hidden~'+runId.slice(0,60);
 const move=(from,to)=>sql(w.file,names.map(name=>'DROP TRIGGER IF EXISTS '+name+';').join('\n')+"\nUPDATE prediction_run_manifest SET run_id='"+to+"' WHERE run_id='"+from+"';\nUPDATE prediction_run_manifest_piece SET run_id='"+to+"' WHERE run_id='"+from+"';\n"+triggers.replace(/;\n?$/,''));
 move(runId,hidden);
 return ()=>move(hidden,runId);
}
// Test-only: calls `fn` once, at the first statement that reads the persisted manifest of `runId` (the D1 stand-in of the legacy "the manifest key is read" hook).
export function onceOnManifestRead(w,runId,fn){
 let fired=false;const prev=w.hooks.query;
 w.hooks.query=text=>{if(!fired&&/FROM prediction_run_manifest\b/.test(text)&&text.includes(runId)){fired=true;fn();}if(prev)prev(text);};
 return ()=>fired;
}
// Test-only: runs `fn` once, before the first D1 write batch that has a statement matching `pattern` (fn may throw to inject a storage fault or replace the lease to inject a takeover).
export function onceOnWrite(w,pattern,fn){
 let fired=false;const prev=w.hooks.write;
 w.hooks.write=async(statements,n)=>{if(!fired&&statements.some(item=>pattern.test(item.text))){fired=true;await fn();}if(prev)await prev(statements,n);};
 return ()=>fired;
}
// Test-only: seeds the held stage directly (the D1 stand-in of writing the legacy R2 stage document).
export function seedStage(w,items){
 const digest=item=>'seed-'+String(item.filmId).padEnd(8,'0');
 items=items.map(item=>({...item,itemDigest:digest(item)}));
 const body=items.map(item=>JSON.stringify(item));
 const total=2+body.reduce((n,s)=>n+s.length,0)+Math.max(0,body.length-1);
 sql(w.file,"DELETE FROM prediction_batch_stage;"+items.map((item,i)=>"INSERT INTO prediction_batch_stage (film_id,position,item_digest,held_by_run_id,held_at,body_bytes,item_json) VALUES ('"+item.filmId+"',"+i+",'"+digest(item)+"',NULL,NULL,"+body[i].length+",'"+body[i].replace(/'/g,"''")+"');").join('')+"UPDATE prediction_batch_stage_head SET item_count="+items.length+",total_bytes="+total+",revision=revision+1,updated_at='"+new Date().toISOString()+"' WHERE id=1");
}
