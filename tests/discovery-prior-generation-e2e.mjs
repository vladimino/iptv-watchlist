// AIR-881 / ADR 0251 end to end: a first-generation interrupted series whose stored status is the PREVIOUS generation's settled status resumes through the
// real Workflow loop and the real `advanceDiscovery` over the real D1 authority (sqlite stand-in, recording TMDB stub). Nothing here calls Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const verified=extra=>({status:'verified',filmId:'member-1',tmdbId:'101',identitySource:'tmdb_detail',anchor:[90],evidenceKey:'film r|2001|90|c:1',...extra});

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-revalidation-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
let databases=0;
const migrated=()=>{
 const file=path.join(root,'r-'+(databases++)+'.sqlite');
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 return file;
};
const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const RUN='run-reval',MIN=60000,START=Date.now()+3600000;
// A controllable clock for the chunk's own code: the stub below can move it forward when TMDB answers, to cross the persist limit between the read and the writes.
const published={run:'run-reval'};
const clock={offset:0},advance={ms:0};
const realNow=Date.now.bind(Date);
class SteppedDate extends Date{constructor(...args){if(args.length===0)super(realNow()+clock.offset);else super(...args);}static now(){return realNow()+clock.offset;}}

async function world({durations,decision,movieRuntime=96,failFetch=false,fillers=0,cachedRuntime=90,observed={title:'Film R',normalized:'film r'},catalog=null,movieTitles={translations:[],alternatives:[]},authority=Authority}){
 clock.offset=0;advance.ms=0;
 const file=migrated();
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 const setup={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null};
 const taken=await Authority.acquireLease(setup,{programmeRunId:null});
 setup.discoveryLease=taken.lease;
 const item={key:observed.normalized+'|2001',title:observed.title,normalizedTitle:observed.normalized,year:2001,durations:[...durations],duration:durations[0],shows:durations.map((minutes,index)=>({channelId:'c'+index,channel:'C'+index,start:START+index*4*3600000,end:START+index*4*3600000+minutes*MIN})),seenInLatestSnapshot:true,lastAiring:START};
 await Authority.ingestLedger(setup,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){yield item;for(let index=0;index<fillers;index++)yield {key:'filler '+index+'|2005',title:'Filler '+index,normalizedTitle:'filler '+index,year:2005,durations:[100],duration:100,shows:[{channelId:'f',channel:'F',start:START+index*1000,end:START+index*1000+100*MIN}],seenInLatestSnapshot:true,lastAiring:START+index*1000+1};})()});
 sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z')`);
 sql(file,`INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',0,'member-1')`);
 sql(file,`INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId:RUN,films:[{id:'member-1',tmdbId:'101',shows:[]}]})}')`);
 sql(file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
 if(decision){const stored={...decision,evidenceKey:sql(file,`SELECT evidence_key FROM discovery_observation WHERE observation_key='${item.key}'`)[0].evidence_key};
 const wrote=await Authority.writeDecisionDelta(setup,{[item.key]:{previous:null,next:stored}},{lease:taken.lease});
 assert.deepEqual(wrote.written,[item.key],JSON.stringify(wrote));}
 if(catalog){const seeded=await Authority.upsertAdmissions(setup,{[catalog.id]:catalog},{lease:taken.lease});assert.deepEqual(seeded.written,[catalog.id],JSON.stringify(seeded));}
 await Authority.releaseLease(setup,taken.lease);
 const hook={fn:null};
 const env={DB:d1Standin(file,{onBatch:statements=>hook.fn?.(statements,file)}),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
 const fetched=[];
 const movie={id:101,title:'Film R',original_title:'Film R',release_date:'2001-05-01',runtime:movieRuntime,genres:[{id:18,name:'Drama'}],credits:{crew:[],cast:[]},translations:{translations:movieTitles.translations},alternative_titles:{titles:movieTitles.alternatives}};
 const context=vm.createContext({console,Date:SteppedDate,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){const parsed=new URL(url);fetched.push(parsed.pathname);if(parsed.pathname.includes('/movie/'))clock.offset+=advance.ms;if(failFetch.value)return Promise.resolve(new Response('{}',{status:429,headers:{'Retry-After':'30'}}));return Promise.resolve(new Response(JSON.stringify(parsed.pathname.includes('/movie/')?movie:{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
  nextCatchUpAt:()=>new Date(Math.floor(Date.now()/3600000+1)*3600000).toISOString(),DiscoveryAuthority:authority,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
  loadJSON:async(target,key)=>{if(key==='programme.json')return {runId:RUN,films:report.films};if(key==='epg/published-generation.json')return published.phase===null?null:{phase:published.phase??'published',programmeRunId:published.run};const routed=await Authority.routeRead(target,key);if(routed.handled)return routed.value;const object=await target.BUCKET.get(key);return object?await object.json():null;},
  saveJSON:async(target,key,value)=>{const routed=await Authority.routeWrite(target,key,value);if(!routed.handled)await target.BUCKET.put(key,JSON.stringify(value));}});
 for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context);
 vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/export \{[^}]+\};/g,'').replace(/^export (async function|function|const)/gm,'$1'),context);
 const report={films:catalog?[]:[{id:'member-1',tmdbId:'101',title:'Film R',original:'Film R',year:2001,runtime:cachedRuntime,canonicalIdentity:'tmdb:101',shows:[]}]};
 const chunk=async()=>{
  const lease=await Authority.acquireLease(env,{programmeRunId:RUN});env.discoveryLease=lease.lease;
  try{
   sql(file,"DELETE FROM discovery_status");
   return await context.resolveDiscoveryChunk(env,report,24,lease.lease);
  }finally{await Authority.releaseLease(env,lease.lease);}
 };
 await setPointer(env,'published');
 const advanceChunk=()=>context.advanceDiscovery(env,{caller:'internal',chunkBudgetMs:60000});
 const advance_with=extra=>context.advanceDiscovery(env,{caller:'internal',chunkBudgetMs:60000,...extra});
 return {file,env,chunk,advance:advanceChunk,advance_with,hook,context,fetched,item};
}
async function setPointer(env,phase){if(phase===null)await env.BUCKET.delete('epg/published-generation.json');else await env.BUCKET.put('epg/published-generation.json',JSON.stringify({phase,programmeRunId:RUN}));}
const decisionOf=(file,key='film r|2001')=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_decision WHERE observation_key='${key}'`)[0].payload_json);
const admissionOf=(file,id)=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_admission WHERE film_id='${id}'`)[0].payload_json);
const rowsOf=file=>sql(file,"SELECT channel_id, start_ms, end_ms, basis FROM published_epg_show ORDER BY start_ms");

const GEN=RUN,ownId='discovery_'+RUN.replace(/[^0-9A-Za-z]/g,'').slice(0,32)+'_0';

const iso=ms=>new Date(ms).toISOString();
const PRIOR='prior-run',STATUS_HOP='status-hop-1',DEAD_HOP='dead-hop-1';
const OWNER={instanceId:ownId,series:0};
const lit=value=>"'"+String(value).replace(/'/g,"''")+"'";
const decisions=file=>Number(sql(file,'SELECT COUNT(*) AS n FROM discovery_decision')[0].n);
async function seedPrior(w,{status={},workflow={},continuation={}}={}){
 const at=iso(Date.now()-60000);
 sql(w.file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES (${lit(PRIOR)},'published','2026-11-14T09:00:00Z','x','2026-11-14T09:02:00Z')`);
 sql(w.file,`UPDATE discovery_authority SET programme_run_id=${lit(RUN)}, published_programme_run_id=${lit(RUN)} WHERE id=1`);
 const record={programmeRunId:PRIOR,hopId:STATUS_HOP,startedAt:'2026-11-14T09:03:00.000Z',finishedAt:'2026-11-14T09:04:00.000Z',stage:'complete',...status};
 const text=JSON.stringify(record);
 sql(w.file,`UPDATE discovery_status SET programme_run_id=${lit(PRIOR)}, payload_json=${lit(text)} WHERE id=1`);
 sql(w.file,`UPDATE discovery_checkpoint SET programme_run_id=${lit(PRIOR)}, hop_id=${lit(record.hopId)}, payload_json=${lit(text)} WHERE id=1`);
 const cont={stage:'paused',reason:'interrupted',at,hopId:DEAD_HOP,remainingChunks:5,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN,interruptions:2,...continuation};
 assert.equal((await Authority.writeContinuation(w.env,cont,null)).saved,true);
 const wf={schemaVersion:1,programmeRunId:RUN,series:0,instanceId:ownId,phase:'running',updatedAt:at,waitingUntil:null,reason:null,chunksThisInstance:0,lastProgress:null,recovery:{attempts:1,reason:'interrupted',at,dueAt:iso(Date.now()-1000),quarantined:false,checkpoint:{hopId:DEAD_HOP,interruptions:2,at}},...workflow};
 assert.equal((await Authority.writeWorkflow(w.env,wf,null)).saved,true);
 await w.env.BUCKET.put('sync.json',JSON.stringify({stage:'complete'}));
 return {cont,wf};
}
const statusRun=file=>sql(file,'SELECT programme_run_id AS run FROM discovery_status WHERE id=1')[0].run;
const continuationOf=file=>JSON.parse(sql(file,'SELECT payload_json FROM discovery_continuation WHERE id=1')[0].payload_json);
published.run=RUN;

// 1. advanceDiscovery with the owner identity: the prior-generation proof is admitted, the lease is taken, the hop opens under the post-lease pins, a real
// chunk settles and the status names the current generation.
{
 const w=await world({durations:[90,96],decision:null});await seedPrior(w);
 const trace={};
 const out=await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 assert.equal(trace.interruptedRecovery.permit,'eligible',JSON.stringify(trace.interruptedRecovery));
 assert.equal(trace.interruptedRecovery.proof,'prior_generation_settled');
 assert.equal(trace.branch,'chunk',JSON.stringify(trace));
 assert.ok(decisions(w.file)>0,'the recovery hop made durable progress');
 assert.equal(statusRun(w.file),RUN,'the status now names the current generation');
}
// 2. The HTTP stop (no owner identity) is not admitted for this proof and writes nothing.
{
 const w=await world({durations:[90,96],decision:null});const seeded=await seedPrior(w);
 const trace={};
 await w.advance_with({recoverInterrupted:true,trace});
 assert.equal(trace.branch,'recovery_refused',JSON.stringify(trace));
 assert.equal(trace.interruptedRecovery.cause,'status_generation');
 assert.equal(decisions(w.file),0);assert.equal(continuationOf(w.file).hopId,DEAD_HOP);
}
// 3. A publication that moves only the pointer between the pre-lease verdict and the post-lease read is a retryable conflict: the lease is released, the
// continuation is not opened, no hold is installed.
{
 const w=await world({durations:[90,96],decision:null});await seedPrior(w);
 let fired=false;
 w.hook.fn=statements=>{if(!fired&&statements.some(item=>/UPDATE discovery_lease/.test(item.text))){fired=true;sql(w.file,'UPDATE published_epg_authority SET generation=generation+1 WHERE id=1');}};
 const trace={};
 const out=await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 assert.equal(fired,true);assert.equal(trace.branch,'record_changed',JSON.stringify(trace));
 assert.equal(continuationOf(w.file).hopId,DEAD_HOP,'the continuation is not opened');
 assert.equal(decisions(w.file),0);
 assert.ok(Number(sql(w.file,'SELECT expires_at AS e FROM discovery_lease WHERE id=1')[0].e)<=Date.now(),'the lease is released (no live lease)');
 w.hook.fn=null;
 // The next pass re-reads and runs.
 const again={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace:again});
 assert.equal(again.branch,'chunk',JSON.stringify(again));
}
// 4. Refusals keep the existing outcomes: a status finished after the current publication is a hold-class evidence refusal; a live foreign lease is the retry.
{
 const w=await world({durations:[90,96],decision:null});await seedPrior(w,{status:{finishedAt:'2026-11-16T00:00:00.000Z'}});
 const trace={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 assert.equal(trace.interruptedRecovery.cause,'status_after_publication');
 assert.equal(trace.interruptedRecovery.reason,'owner_investigation');
 const live=await world({durations:[90,96],decision:null});await seedPrior(live);
 sql(live.file,`UPDATE discovery_lease SET lease_id='foreign', expires_at=${Date.now()+60000} WHERE id=1`);
 const t2={};await live.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace:t2});
 assert.equal(t2.interruptedRecovery.reason,'lease_live');
 assert.equal(decisions(live.file),0);
}
// 5. The report-only status never admits and never writes: it says the proof would be eligible.
{
 const w=await world({durations:[90,96],decision:null});await seedPrior(w);
 const before=sql(w.file,'SELECT generation FROM discovery_authority WHERE id=1')[0].generation;
 const out=await w.advance_with({recoverInterrupted:true,chunks:0,trace:{}});
 assert.equal(out.recovery.cause,'would_be_eligible',JSON.stringify(out.recovery));assert.equal(out.recovery.proof,'prior_generation_settled');
 assert.equal(sql(w.file,'SELECT generation FROM discovery_authority WHERE id=1')[0].generation,before);
}

// 6. The held re-evaluation (`clearHeldInterruptedRecovery`) clears the hold only with the pins; a pointer-only publication between its read and its
// write is a lost write (the existing `write_conflict`), never a clear, and a live foreign lease leaves the hold exactly as stored.
{
 const heldRecovery={attempts:1,reason:'ineligible',at:iso(Date.now()-60000),dueAt:null,quarantined:false,hold:'owner_investigation',checkpoint:{hopId:DEAD_HOP,interruptions:2,at:null}};
 const setup=async()=>{
  const w=await world({durations:[90,96],decision:null});const seeded=await seedPrior(w,{workflow:{phase:'stopped',reason:'interrupted',recovery:null}});
  const recovery={...heldRecovery,checkpoint:{hopId:DEAD_HOP,interruptions:2,at:seeded.cont.at}};
  const state0=await w.context.readWorkflowState(w.env);
  assert.equal((await Authority.writeWorkflow(w.env,{...seeded.wf,phase:'stopped',reason:'interrupted',recovery},state0.etag)).saved,true);
  const state=await w.context.readWorkflowState(w.env);
  return {w,state};
 };
 { const {w,state}=await setup();
  const out=await w.context.clearHeldInterruptedRecovery(w.env,state.record,state,RUN);
  assert.equal(out?.cleared,true,JSON.stringify(out));
  const after=(await w.context.readWorkflowState(w.env)).record;assert.equal(after.recovery.hold,undefined);assert.ok(after.recovery.dueAt);assert.equal(after.recovery.attempts,1,'attempts are preserved');
 }
 { const {w,state}=await setup();let fired=false;
  w.hook.fn=statements=>{if(!fired&&statements.some(item=>/UPDATE discovery_workflow/.test(item.text))){fired=true;sql(w.file,'UPDATE published_epg_authority SET generation=generation+1 WHERE id=1');}};
  const out=await w.context.clearHeldInterruptedRecovery(w.env,state.record,state,RUN);
  assert.equal(fired,true);assert.equal(out?.reason,'write_conflict',JSON.stringify(out));
  assert.equal((await w.context.readWorkflowState(w.env)).record.recovery.hold,'owner_investigation','the hold stays');
 }
 { const {w,state}=await setup();
  sql(w.file,`UPDATE discovery_lease SET lease_id='foreign', expires_at=${Date.now()+60000} WHERE id=1`);
  assert.equal(await w.context.clearHeldInterruptedRecovery(w.env,state.record,state,RUN),null);
  assert.equal((await w.context.readWorkflowState(w.env)).record.recovery.hold,'owner_investigation');
 }
}
// 7. The real Workflow loop. The first chunk step loses the lease race to another holder (busy, owner left `waiting`), the durable sleep passes, the loop re-enters
// `interrupted-gate` as the same owner in `waiting`, is admitted by the exact owner identity and settles a chunk of the current generation.
{
 const w=await world({durations:[90,96],decision:null});await seedPrior(w);
 const names=[],sleeps=[];let first=true;const phases=[];
 const step={
  async do(name,fn){
   names.push(name);
   // The verdict is eligible before the lease; another holder takes the lease in the window between that verdict and this chunk's own acquisition.
   if(name.startsWith('chunk')&&first){first=false;w.hook.fn=statements=>{if(statements.some(item=>/UPDATE discovery_lease/.test(item.text))){w.hook.fn=null;sql(w.file,`UPDATE discovery_lease SET lease_id='foreign', expires_at=${Date.now()+60000} WHERE id=1`);}};}
   return fn();
  },
  async sleepUntil(name,date){
   names.push(name);sleeps.push(date.getTime());
   phases.push((await w.context.readWorkflowState(w.env)).record?.phase);
   if(sleeps.length===1){sql(w.file,'UPDATE discovery_lease SET expires_at=0 WHERE id=1');return;}
   throw new Error('stop');
  }
 };
 const result=await w.context.runDiscoveryWorkflow(w.env,{programmeRunId:RUN,series:0,chunkLimit:2},step).catch(e=>e);
 assert.equal(phases[0],'waiting','the busy outcome leaves the owner waiting');
 assert.ok(decisions(w.file)>0,'after the wait the same owner is admitted again and makes progress: '+names.join()+' '+JSON.stringify(result));
 assert.equal(statusRun(w.file),RUN);
 assert.equal(names.filter(n=>n.startsWith('interrupted-gate')).length>=2,true,'the gate was re-entered: '+names.join());
}
// 8. Completion reconciliation: an unheld record with an interrupted continuation and a prior-generation status arms the existing recovery, no hold.
{
 const w=await world({durations:[90,96],decision:null});const seeded=await seedPrior(w,{workflow:{phase:'running',recovery:null}});
 const state=await w.context.readWorkflowState(w.env);
 const out=await w.context.reconcileInterruptedCompletion(w.env,state.record,state,RUN,'complete');
 assert.equal(out?.reason,'recovery_waiting',JSON.stringify(out));
 const after=(await w.context.readWorkflowState(w.env)).record;
 assert.equal(after.recovery.hold,undefined);assert.equal(after.phase,'stopped');assert.ok(after.recovery.dueAt);
}
// 9. A fresh interruption not yet noted (no `recovery.checkpoint`) and a checkpoint that a further death moved: the note step rewrites the identity from the
// continuation read in the snapshot, and the chunk is admitted.
for(const checkpoint of [undefined,{hopId:'older-hop',interruptions:1,at:'2026-11-15T00:00:00.000Z'}]){
 const w=await world({durations:[90,96],decision:null});
 await seedPrior(w,{workflow:{recovery:{attempts:1,reason:'interrupted',at:iso(Date.now()-60000),dueAt:iso(Date.now()-1000),quarantined:false,...(checkpoint?{checkpoint}:{})}}});
 const names=[];
 const step={async do(name,fn){names.push(name);return fn();},async sleepUntil(name){names.push(name);throw new Error('stop');}};
 await w.context.runDiscoveryWorkflow(w.env,{programmeRunId:RUN,series:0,chunkLimit:1},step).catch(e=>e);
 assert.ok(decisions(w.file)>0,'admitted: '+names.join()+' '+JSON.stringify(checkpoint));
 assert.ok(names.some(n=>n.startsWith('interrupted-note')),'the note step ran: '+names.join());
 assert.equal(statusRun(w.file),RUN);
}
console.log('discovery-prior-generation-e2e: ok');
