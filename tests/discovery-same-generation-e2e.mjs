// AIR-952 / ADR 0261 end to end: a same-generation foreign UNFINISHED cheap_pass status no longer vetoes interrupted recovery, and every durable refusal is
// written only against its evaluated witness. Real Workflow code and the real advanceDiscovery over the real D1 authority (sqlite stand-in). Nothing here calls Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import {candidateOwedDay} from '../src/domain/epg-priority-pause.js';
import * as PublishedEpg from '../src/published-epg.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const verified=extra=>({status:'verified',filmId:'member-1',tmdbId:'101',identitySource:'tmdb_detail',anchor:[90],evidenceKey:'film r|2001|90|c:1',...extra});

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-revalidation-'));
// The FULL migration chain, in order, as production applies it (not a prefix).
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>name.replace(/\.sql$/,''));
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
 // The full chain includes the EPG-priority pause: the day's run is published and certified before any lease is taken, as in production.
 sql(file,"UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL, override_day_key=NULL WHERE id=1");
 sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z')`);
 sql(file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7, madrid_run_key='${candidateOwedDay(Date.now())}', finalized_run_id='${RUN}'`);
 sql(file,`UPDATE discovery_authority SET published_programme_run_id='${RUN}' WHERE id=1`);
 const setup={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null};
 const taken=await Authority.acquireLease(setup,{programmeRunId:null});
 setup.discoveryLease=taken.lease;
 const item={key:observed.normalized+'|2001',title:observed.title,normalizedTitle:observed.normalized,year:2001,durations:[...durations],duration:durations[0],shows:durations.map((minutes,index)=>({channelId:'c'+index,channel:'C'+index,start:START+index*4*3600000,end:START+index*4*3600000+minutes*MIN})),seenInLatestSnapshot:true,lastAiring:START};
 await Authority.ingestLedger(setup,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){yield item;for(let index=0;index<fillers;index++)yield {key:'filler '+index+'|2005',title:'Filler '+index,normalizedTitle:'filler '+index,year:2005,durations:[100],duration:100,shows:[{channelId:'f',channel:'F',start:START+index*1000,end:START+index*1000+100*MIN}],seenInLatestSnapshot:true,lastAiring:START+index*1000+1};})()});
 sql(file,`INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',0,'member-1')`);
 sql(file,`INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId:RUN,films:[{id:'member-1',tmdbId:'101',shows:[]}]})}')`);
 if(decision){const stored={...decision,evidenceKey:sql(file,`SELECT evidence_key FROM discovery_observation WHERE observation_key='${item.key}'`)[0].evidence_key};
 const wrote=await Authority.writeDecisionDelta(setup,{[item.key]:{previous:null,next:stored}},{lease:taken.lease});
 assert.deepEqual(wrote.written,[item.key],JSON.stringify(wrote));}
 if(catalog){const seeded=await Authority.upsertAdmissions(setup,{[catalog.id]:catalog},{lease:taken.lease});assert.deepEqual(seeded.written,[catalog.id],JSON.stringify(seeded));}
 await Authority.releaseLease(setup,taken.lease);
 const hook={fn:null,log:null};
 const env={DB:d1Standin(file,{onBatch:statements=>{hook.log?.push(statements.map(item=>item.text));hook.fn?.(statements,file);}}),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
 const fetched=[];
 const movie={id:101,title:'Film R',original_title:'Film R',release_date:'2001-05-01',runtime:movieRuntime,genres:[{id:18,name:'Drama'}],credits:{crew:[],cast:[]},translations:{translations:movieTitles.translations},alternative_titles:{titles:movieTitles.alternatives}};
 const context=vm.createContext({console,Date:SteppedDate,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){const parsed=new URL(url);fetched.push(parsed.pathname);if(parsed.pathname.includes('/movie/'))clock.offset+=advance.ms;if(failFetch.value)return Promise.resolve(new Response('{}',{status:429,headers:{'Retry-After':'30'}}));return Promise.resolve(new Response(JSON.stringify(parsed.pathname.includes('/movie/')?movie:{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
  nextCatchUpAt:()=>new Date(Math.floor(Date.now()/3600000+1)*3600000).toISOString(),DiscoveryAuthority:authority,PublishedEpg,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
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
 return {file,env,chunk,advance:advanceChunk,advance_with,hook,context,fetched,item,clock};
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
async function seedSame(w,{status={},workflow={},continuation={}}={}){
 const at=iso(Date.now()-60000);
 // The EPG-priority pause is part of the full chain: the fixture is in its `clear` posture, as production is outside an owed-day window.
 sql(w.file,"UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL, override_day_key=NULL WHERE id=1");
 sql(w.file,`UPDATE discovery_authority SET programme_run_id=${lit(RUN)}, published_programme_run_id=${lit(RUN)} WHERE id=1`);
 sql(w.file,`UPDATE published_epg_authority SET madrid_run_key=${lit(candidateOwedDay(Date.now()))}, finalized_run_id=programme_run_id WHERE id=1`);
 const record={programmeRunId:RUN,hopId:STATUS_HOP,startedAt:iso(Date.now()-3600000),at:iso(Date.now()-3000000),stage:'partial',checkpoint:'cheap_pass',...status};
 for(const key of Object.keys(record))if(record[key]===undefined)delete record[key];
 const text=JSON.stringify(record);
 sql(w.file,`UPDATE discovery_status SET programme_run_id=${lit(RUN)}, payload_json=${lit(text)} WHERE id=1`);
 sql(w.file,`UPDATE discovery_checkpoint SET programme_run_id=${lit(RUN)}, hop_id=${lit(record.hopId)}, payload_json=${lit(text)} WHERE id=1`);
 const cont={stage:'paused',reason:'interrupted',at,hopId:DEAD_HOP,remainingChunks:5,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN,interruptions:2,...continuation};
 assert.equal((await Authority.writeContinuation(w.env,cont,null)).saved,true);
 const wf={schemaVersion:1,programmeRunId:RUN,series:0,instanceId:ownId,phase:'running',updatedAt:at,waitingUntil:null,reason:null,chunksThisInstance:0,lastProgress:null,recovery:{attempts:1,reason:'interrupted',at,dueAt:iso(Date.now()-1000),quarantined:false,checkpoint:{hopId:DEAD_HOP,interruptions:2,at}},...workflow};
 assert.equal((await Authority.writeWorkflow(w.env,wf,null)).saved,true);
 await w.env.BUCKET.put('sync.json',JSON.stringify({stage:'complete'}));
 return {cont,wf};
}

published.run=RUN;
const statusRun=file=>sql(file,'SELECT programme_run_id AS run FROM discovery_status WHERE id=1')[0].run;
const continuationOf=file=>JSON.parse(sql(file,'SELECT payload_json FROM discovery_continuation WHERE id=1')[0].payload_json);
const workflowOf=async w=>(await w.context.readWorkflowState(w.env)).record;

// 1. ADR 0261: a foreign UNFINISHED cheap_pass status of the SAME generation no longer vetoes. The real advanceDiscovery with the owner identity takes the lease,
// re-reads one coherent snapshot, opens the hop under the post-lease pins and settles a real chunk of the current generation.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const trace={};w.hook.log=[];
 await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 // Writer inventory of the real run: every batch that wrote a pinned record (status, checkpoint, continuation, Workflow) advanced the discovery generation in the SAME batch.
 const writers=w.hook.log.filter(batch=>batch.some(text=>/UPDATE (discovery_status|discovery_checkpoint|discovery_continuation|discovery_workflow)\b/.test(text)));
 assert.ok(writers.length>0);
 for(const batch of writers)assert.ok(batch.some(text=>/UPDATE discovery_authority SET generation=generation\+1/.test(text)),'a pinned-record batch without a generation advance: '+batch.map(t=>t.slice(0,60)).join(' | '));
 w.hook.log=null;
 assert.equal(trace.interruptedRecovery.permit,'eligible',JSON.stringify(trace.interruptedRecovery));
 assert.equal(trace.interruptedRecovery.proof,'same_generation_unfinished');
 assert.equal(trace.branch,'chunk',JSON.stringify(trace));
 assert.ok(decisions(w.file)>0,'the recovery hop made durable progress');
 assert.notEqual(continuationOf(w.file).hopId,DEAD_HOP,'the continuation was opened by the recovery hop');
}
// 2. The HTTP stop (no owner identity) keeps the old refusal and writes nothing.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const trace={};
 await w.advance_with({recoverInterrupted:true,trace});
 assert.equal(trace.branch,'recovery_refused',JSON.stringify(trace));
 assert.equal(trace.interruptedRecovery.cause,'status_other_hop');
 assert.equal(decisions(w.file),0);assert.equal(continuationOf(w.file).hopId,DEAD_HOP);
}
// 3. Pointer-only publication movement between the pre-lease verdict and the post-lease read: a retryable conflict, no opening, no hold; the next pass runs.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 let fired=false;
 w.hook.fn=statements=>{if(!fired&&statements.some(item=>/UPDATE discovery_lease/.test(item.text))){fired=true;sql(w.file,'UPDATE published_epg_authority SET generation=generation+1 WHERE id=1');}};
 const trace={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 assert.equal(fired,true);assert.equal(trace.branch,'record_changed',JSON.stringify(trace));
 assert.equal(continuationOf(w.file).hopId,DEAD_HOP);assert.equal(decisions(w.file),0);
 w.hook.fn=null;
 const again={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace:again});
 assert.equal(again.branch,'chunk',JSON.stringify(again));
}
// 4. Each negative of the predicate has its own cause: a malformed or present-but-empty finishedAt is NOT absent, another stage, a missing, unparseable or future startedAt.
{
 const cases=[
  [{finishedAt:''},'status_malformed'],[{finishedAt:12},'status_malformed'],[{checkpoint:'revalidation'},'status_other_hop'],[{checkpoint:undefined},'status_other_hop'],
  [{startedAt:undefined},'status_malformed'],[{startedAt:'not a date'},'status_malformed'],[{startedAt:iso(Date.now()+3600000)},'status_malformed'],
 ];
 for(const [status,cause] of cases){
  const w=await world({durations:[90,96],decision:null});await seedSame(w,{status});
  const trace={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
  assert.equal(trace.interruptedRecovery.cause,cause,JSON.stringify([status,trace.interruptedRecovery]));
  assert.equal(trace.interruptedRecovery.permit,'refused');assert.equal(decisions(w.file),0);assert.equal(continuationOf(w.file).hopId,DEAD_HOP);
 }
 // A status naming the dying hop itself is a same-hop status: the legacy same-hop branches decide, the new shape never admits it.
 const w=await world({durations:[90,96],decision:null});await seedSame(w,{status:{hopId:DEAD_HOP}});
 const trace={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 assert.notEqual(trace.interruptedRecovery.proof,'same_generation_unfinished');
 // A live foreign lease is the transient retry, never a hold.
 const live=await world({durations:[90,96],decision:null});await seedSame(live);
 sql(live.file,`UPDATE discovery_lease SET lease_id='foreign', expires_at=${Date.now()+60000} WHERE id=1`);
 const t2={};await live.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace:t2});
 assert.equal(t2.interruptedRecovery.reason,'lease_live');assert.equal(decisions(live.file),0);
}
// 5. The read-only report says it would be eligible and writes nothing.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const before=sql(w.file,'SELECT generation FROM discovery_authority WHERE id=1')[0].generation;
 const out=await w.advance_with({recoverInterrupted:true,chunks:0,trace:{}});
 assert.equal(out.recovery.cause,'would_be_eligible',JSON.stringify(out.recovery));assert.equal(out.recovery.proof,'same_generation_unfinished');
 assert.equal(sql(w.file,'SELECT generation FROM discovery_authority WHERE id=1')[0].generation,before);
}
// 6. Held re-evaluation clears the hold with the pins; a pointer-only move between read and write loses the write and the hold stays; a refused proof writes nothing.
{
 const heldRecovery=at=>({attempts:1,reason:'ineligible',at:iso(Date.now()-60000),dueAt:null,quarantined:false,hold:'owner_investigation',checkpoint:{hopId:DEAD_HOP,interruptions:2,at}});
 const setup=async(status)=>{
  const w=await world({durations:[90,96],decision:null});const seeded=await seedSame(w,{status,workflow:{phase:'stopped',reason:'interrupted',recovery:null}});
  const state0=await w.context.readWorkflowState(w.env);
  assert.equal((await Authority.writeWorkflow(w.env,{...seeded.wf,phase:'stopped',reason:'interrupted',recovery:heldRecovery(seeded.cont.at)},state0.etag)).saved,true);
  return {w,state:await w.context.readWorkflowState(w.env)};
 };
 { const {w,state}=await setup();
  const out=await w.context.clearHeldInterruptedRecovery(w.env,state.record,state,RUN);
  assert.equal(out?.cleared,true,JSON.stringify(out));assert.equal((await workflowOf(w)).recovery.hold,undefined);
 }
 { const {w,state}=await setup();let fired=false;
  w.hook.fn=statements=>{if(!fired&&statements.some(item=>/UPDATE discovery_workflow/.test(item.text))){fired=true;sql(w.file,'UPDATE published_epg_authority SET generation=generation+1 WHERE id=1');}};
  const out=await w.context.clearHeldInterruptedRecovery(w.env,state.record,state,RUN);
  assert.equal(fired,true);assert.equal(out?.reason,'write_conflict',JSON.stringify(out));
  assert.equal((await workflowOf(w)).recovery.hold,'owner_investigation');
 }
 { const {w,state}=await setup({finishedAt:''});const stored=JSON.stringify(state.record);
  assert.equal(await w.context.clearHeldInterruptedRecovery(w.env,state.record,state,RUN),null);
  assert.equal(JSON.stringify(await workflowOf(w)),stored);
 }
}
// 7. ADR 0261 decision 3a on the real completed-instance reconcile: a positively evaluated stable refusal installs its hold ONLY against the evaluated witness.
{
 const run=async(mutate)=>{
  const w=await world({durations:[90,96],decision:null});await seedSame(w,{status:{finishedAt:''},workflow:{phase:'running',recovery:null}});
  const state=await w.context.readWorkflowState(w.env);const stored=JSON.stringify(state.record);let fired=false;
  if(mutate)w.hook.fn=statements=>{if(!fired&&statements.some(item=>/UPDATE discovery_workflow/.test(item.text))){fired=true;mutate(w);}};
  const out=await w.context.reconcileInterruptedCompletion(w.env,state.record,state,RUN,'complete');
  return {w,out,fired,stored};
 };
 { const {w,out}=await run(null);
   assert.equal(out?.reason,'stopped',JSON.stringify(out));assert.equal((await workflowOf(w)).recovery.hold,'owner_investigation','the stable refusal is held against its witness');
 }
 // Only the pointer moves: no stale hold.
 { const {w,out,fired,stored}=await run(x=>sql(x.file,'UPDATE published_epg_authority SET generation=generation+1 WHERE id=1'));
   assert.equal(fired,true);assert.equal(out?.reason,'write_conflict',JSON.stringify(out));assert.equal(JSON.stringify(await workflowOf(w)),stored);
 }
 // Only the continuation/status moves (a writer advances the discovery generation and the continuation revision): no stale hold.
 { const {w,out,fired,stored}=await run(x=>{sql(x.file,'UPDATE discovery_continuation SET revision=revision+1 WHERE id=1');sql(x.file,'UPDATE discovery_authority SET generation=generation+1 WHERE id=1');});
   assert.equal(fired,true);assert.equal(out?.reason,'write_conflict',JSON.stringify(out));assert.equal(JSON.stringify(await workflowOf(w)),stored);
 }
 // The snapshot is unavailable: no hold and no execution; nothing durable on unproved identity.
 { const w=await world({durations:[90,96],decision:null});await seedSame(w,{status:{finishedAt:''},workflow:{phase:'running',recovery:null}});
   const state=await w.context.readWorkflowState(w.env);
   w.hook.fn=statements=>{if(statements.some(item=>/published_epg_generation WHERE programme_run_id=\(SELECT/.test(item.text)))throw new Error('snapshot unavailable');};
   const out=await w.context.reconcileInterruptedCompletion(w.env,state.record,state,RUN,'complete');
   w.hook.fn=null;
   const after=await workflowOf(w);
   assert.equal(after.recovery?.hold,undefined,JSON.stringify([out,after.recovery]));
   assert.notEqual(out?.reason,'started');
 }
}
// 8. The refusal write plan and the pinned settle, the shared path of the gate, busy-retry and post-chunk refusals.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w,{workflow:{phase:'running',recovery:null}});
 const plan=value=>JSON.parse(JSON.stringify(w.context.refusalWritePlan(value)));
 assert.deepEqual(plan({permit:'refused',reason:'owner_investigation'}),{write:true});
 assert.deepEqual(plan({permit:'refused',reason:'lease_live',viaSnapshot:true}),{write:true});
 assert.deepEqual(plan({permit:'refused',reason:'owner_investigation',viaSnapshot:true}),{write:false});
 assert.deepEqual(plan({permit:'refused',reason:'authority_unavailable',viaSnapshot:true,unproved:true}),{write:false},'an unavailable snapshot is never written');
 assert.deepEqual(plan({permit:'refused',reason:'backoff',viaSnapshot:true,drift:true}),{write:false},'drift between the two reads is never written');
 const witness={generation:1,pointer:{programmeRunId:RUN,generation:1},workflowRevision:1,continuationRevision:1,noLiveLease:true};
 assert.deepEqual(plan({permit:'refused',reason:'owner_investigation',viaSnapshot:true,witness}),{write:true,pins:{recoveryPins:witness}});
 // A settle bound to a witness whose evaluated revision is stale writes nothing (the owner CAS alone would have succeeded on the freshly read revision).
 const state=await w.context.readWorkflowState(w.env),before=JSON.stringify(state.record);
 const snap=await Authority.readRecoveryProofSnapshot(w.env);
 const stale={generation:snap.authority.generation,pointer:{programmeRunId:snap.pointer.programmeRunId,generation:snap.pointer.generation},workflowRevision:snap.workflow.revision-1,continuationRevision:snap.continuation.revision,noLiveLease:true};
 const refused=await w.context.settleWorkflowIfOwner(w.env,ownId,{phase:'stopped',reason:'interrupted',recovery:{hold:'owner_investigation'}},{recoveryPins:stale});
 assert.equal(refused.saved,false);assert.equal(JSON.stringify(await workflowOf(w)),before);
 const saved=await w.context.settleWorkflowIfOwner(w.env,ownId,{phase:'stopped',reason:'interrupted',recovery:{hold:'owner_investigation'}},{recoveryPins:{...stale,workflowRevision:snap.workflow.revision}});
 assert.equal(saved.saved,true,JSON.stringify(saved));
}

// 9. ADR 0261 decision 3a on the REAL Workflow loop (runDiscoveryWorkflow with a recording step): gate, busy-retry and post-chunk refusals. The full Workflow record
// (payload and revision) is compared, not only the hold.
const DIAG='epg/resolver-continuation-diagnostics.json';
const claimedRing={recent:[{phase:'checkpointed',checkpoint:{hopId:DEAD_HOP,owned:true}}]};
const wfRow=file=>sql(file,'SELECT revision, payload_json FROM discovery_workflow WHERE id=1')[0];
async function loop(w,{before={}}={}){
 const names=[];
 const step={
  async do(name,fn){names.push(name);for(const key of Object.keys(before))if(name.startsWith(key)&&before[key]){const hook=before[key];before[key]=null;await hook();}return fn();},
  async sleepUntil(name){names.push(name);throw new Error('stop');}
 };
 const result=await w.context.runDiscoveryWorkflow(w.env,{programmeRunId:RUN,series:0,chunkLimit:2},step).catch(error=>({thrown:String(error?.message||error)}));
 return {names,result};
}
const snapshotRead=/published_epg_generation WHERE programme_run_id=\(SELECT/;
// (a) A stable same-generation refusal of attributable evidence (an unparseable finishedAt) at the owner gate is held against its witness.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w,{status:{finishedAt:'not a date'}});
 const {names,result}=await loop(w);
 const after=await workflowOf(w);
 assert.equal(after.recovery.hold,'owner_investigation',names.join()+JSON.stringify([result,after.recovery]));assert.equal(after.phase,'stopped');assert.equal(decisions(w.file),0);
 assert.equal(continuationOf(w.file).hopId,DEAD_HOP,'no hop was opened');
}
// (b) A successor gate whose evidence is eligible but whose diagnostics positively claim the checkpoint holds with the witness WITHOUT an owner pin (the owner pin would reject the
// hold the same batch writes); a malformed diagnostics ring is deferred: the full Workflow record and revision are untouched.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);await w.env.BUCKET.put(DIAG,JSON.stringify(claimedRing));
 const {names,result}=await loop(w);const after=await workflowOf(w);
 assert.equal(after.recovery.hold,'owner_investigation',names.join()+JSON.stringify([result,after.recovery]));assert.equal(decisions(w.file),0);
 const m=await world({durations:[90,96],decision:null});await seedSame(m);await m.env.BUCKET.put(DIAG,JSON.stringify({recent:'not an array'}));
 const before=wfRow(m.file);const out=await loop(m);
 assert.deepEqual(wfRow(m.file),before,'malformed diagnostics write nothing: '+out.names.join()+JSON.stringify(out.result));assert.equal(decisions(m.file),0);
}
// (c) An unavailable snapshot at the gate: no hold, no wait, no attempt, and the Workflow row (revision and payload) is byte for byte unchanged. Same for an unproved reconcile
// with an ARMED delay (the armed branch must not write either) and for the unarmed one.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const before=wfRow(w.file);
 w.hook.fn=statements=>{if(statements.some(item=>snapshotRead.test(item.text)))throw new Error('snapshot unavailable');};
 const out=await loop(w);w.hook.fn=null;
 assert.deepEqual(wfRow(w.file),before,'gate: '+out.names.join()+JSON.stringify(out.result));assert.equal(decisions(w.file),0);
 for(const armed of [false,true]){
  const r=await world({durations:[90,96],decision:null});
  await seedSame(r,{workflow:{phase:'running',recovery:armed?{attempts:1,reason:'interrupted',at:iso(Date.now()-60000),dueAt:iso(Date.now()+3600000),quarantined:false,checkpoint:{hopId:DEAD_HOP,interruptions:2,at:iso(Date.now()-60000)}}:null}});
  const state=await r.context.readWorkflowState(r.env),was=wfRow(r.file);
  r.hook.fn=statements=>{if(statements.some(item=>snapshotRead.test(item.text)))throw new Error('snapshot unavailable');};
  const done=await r.context.reconcileInterruptedCompletion(r.env,state.record,state,RUN,'complete');r.hook.fn=null;
  assert.deepEqual(wfRow(r.file),was,'reconcile armed='+armed+' '+JSON.stringify(done));assert.notEqual(done?.reason,'started');
 }
}
// (d) The same owner changes the recovery (attempts) between the gate's first read and its snapshot: the refusal is derived from the evaluated revision, so the newer attempt
// count survives and is never reset by an older patch; a revision that moves between the snapshot and the write is a lost CAS, never a stale overwrite.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w,{status:{finishedAt:'not a date'}});
 let moved=false;
 w.hook.fn=statements=>{if(!moved&&statements.some(item=>snapshotRead.test(item.text))){moved=true;const row=wfRow(w.file),record=JSON.parse(row.payload_json);record.recovery={...record.recovery,attempts:3};sql(w.file,`UPDATE discovery_workflow SET payload_json=${lit(JSON.stringify(record))}, revision=revision+1 WHERE id=1`);}};
 const out=await loop(w);w.hook.fn=null;
 const after=await workflowOf(w);
 assert.equal(moved,true);assert.equal(after.recovery.attempts,3,'the newer recovery survives: '+out.names.join()+JSON.stringify(after.recovery));
 const race=await world({durations:[90,96],decision:null});await seedSame(race,{status:{finishedAt:'not a date'}});
 let bumped=false;
 race.hook.fn=statements=>{if(!bumped&&statements.some(item=>/UPDATE discovery_workflow/.test(item.text))){bumped=true;const row=wfRow(race.file),record=JSON.parse(row.payload_json);record.recovery={...record.recovery,attempts:4};sql(race.file,`UPDATE discovery_workflow SET payload_json=${lit(JSON.stringify(record))}, revision=revision+1 WHERE id=1`);}};
 await loop(race);race.hook.fn=null;
 const final=await workflowOf(race);
 assert.equal(bumped,true);assert.equal(final.recovery.attempts,4,'a lost CAS never resets the newer attempts: '+JSON.stringify(final.recovery));
}
// (e) A quarantined record at the evaluated revision is never cleared by a refusal write, and a missing or foreign owner/continuation context yields no witness at all.
{
 const w=await world({durations:[90,96],decision:null});
 await seedSame(w,{status:{finishedAt:'not a date'},workflow:{phase:'stopped',reason:'recovery_exhausted',recovery:{attempts:4,reason:'recovery_exhausted',at:iso(Date.now()-60000),dueAt:null,quarantined:true}}});
 const before=await workflowOf(w);const out=await loop(w);const kept=await workflowOf(w);
 assert.deepEqual(kept.recovery,before.recovery,'quarantine untouched: '+out.names.join()+JSON.stringify(out.result));assert.equal(kept.reason,'recovery_exhausted');assert.equal(kept.recovery.hold,undefined);
 const patch=w.context.refusalPatch(RUN,0,{permit:'refused',reason:'owner_investigation'});
 assert.deepEqual(JSON.parse(JSON.stringify(patch({recovery:{quarantined:true,attempts:4}}))),{recovery:{quarantined:true,attempts:4}});
}
// (f) The post-chunk refusal path: the gate admits, the diagnostics claim the checkpoint before the chunk, and the chunk's own admission refuses with its witness; the loop
// persists that refusal as a hold against the witness (no owner pin) and the hop is never opened.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const {names,result}=await loop(w,{before:{chunk:()=>w.env.BUCKET.put(DIAG,JSON.stringify(claimedRing))}});
 const after=await workflowOf(w);
 assert.ok(names.some(n=>n.startsWith('chunk')),names.join());
 assert.equal(after.recovery.hold,'owner_investigation',names.join()+JSON.stringify([result,after.recovery]));assert.equal(continuationOf(w.file).hopId,DEAD_HOP);assert.equal(decisions(w.file),0);
}

// 10. The witness rules of the evidence itself, on a real snapshot: a witness exists only for a stable refusal of attributable context, carries no owner pin, and is absent for a
// missing or foreign owner, a wrong continuation stage, a hold or quarantine, an unproved authority, and for the legacy finished shape.
{
 const witnessOf=async({status={},workflow={},continuation={},admission={kind:'gate',owner:OWNER},mutate=null})=>{
  const w=await world({durations:[90,96],decision:null});const seeded=await seedSame(w,{status,workflow,continuation});if(mutate)mutate(w);
  const snapshot=await Authority.readRecoveryProofSnapshot(w.env);
  return w.context.priorGenerationEvidence(snapshot,seeded.cont,{now:Date.now(),...admission});
 };
 const ok=await witnessOf({status:{finishedAt:'not a date'}});
 assert.equal(ok.ok,false);assert.equal(ok.cause,'status_malformed');assert.ok(ok.witness&&!('owner' in ok.witness),JSON.stringify(ok));
 assert.equal(ok.witness.noLiveLease,true);
 // Eligible evidence still carries the refusal witness for a later `checkpoint_claimed`, without the owner pin; its eligible pins keep the owner.
 const eligible=await witnessOf({});assert.equal(eligible.ok,true);assert.ok(eligible.witness&&!('owner' in eligible.witness));assert.ok(eligible.pins.owner);
 for(const [name,args,cause] of [
  ['missing owner',{status:{finishedAt:'not a date'},admission:{kind:'gate'}},null],
  ['foreign owner',{status:{finishedAt:'not a date'},admission:{kind:'gate',owner:{instanceId:'discovery_other_0',series:0}}},null],
  ['wrong owner series',{status:{finishedAt:'not a date'},admission:{kind:'gate',owner:{instanceId:ownId,series:9}}},null],
  ['continuation not interrupted',{status:{finishedAt:'not a date'},continuation:{stage:'running',reason:null}},null],
  ['held workflow at an owner gate',{status:{finishedAt:'not a date'},workflow:{recovery:{attempts:1,reason:'ineligible',at:iso(Date.now()-60000),dueAt:null,quarantined:false,hold:'owner_investigation'}}},null],
  ['quarantined',{status:{finishedAt:'not a date'},workflow:{recovery:{attempts:4,reason:'recovery_exhausted',at:iso(Date.now()-60000),dueAt:null,quarantined:true}}},null],
  ['parseable finished status (legacy drift)',{status:{finishedAt:iso(Date.now()-3500000)}},'status_generation'],
  ['pointer cutover held',{status:{finishedAt:'not a date'},mutate:w=>sql(w.file,"UPDATE published_epg_authority SET cutover='held' WHERE id=1")},null],
 ]){
  const evidence=await witnessOf(args);
  assert.equal(evidence.ok,false,name);if(cause)assert.equal(evidence.cause,cause,name+' '+JSON.stringify(evidence));assert.equal(evidence.witness,undefined,name+' must carry no witness');
 }
}
console.log('discovery-same-generation-e2e: ok');
