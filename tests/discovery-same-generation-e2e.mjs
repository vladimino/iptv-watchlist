import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
import {admitDiscoveryFilms,discoveryAdmissionRegistry,DISCOVERY_ORIGIN} from '../src/canonical-discovery-admission-producer.js';
import {reconcileReceipts} from '../src/canonical-receipts.js';
import {migratedCopyOf} from './schema-template.mjs';

const verified=extra=>({status:'verified',filmId:'member-1',tmdbId:'101',identitySource:'tmdb_detail',anchor:[90],evidenceKey:'film r|2001|90|c:1',...extra});

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-revalidation-'));
// The FULL migration chain, in order, as production applies it (not a prefix).
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>name.replace(/\.sql$/,''));
let databases=0;
const migrated=()=>{
 const file=path.join(root,'r-'+(databases++)+'.sqlite');
 migratedCopyOf(file,chain);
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
 const hook={fn:null,log:null,query:null},loadOptions=[];
 const env={DB:d1Standin(file,{onBatch:statements=>{hook.log?.push(statements.map(item=>item.text));return hook.fn?.(statements,file);},onQuery:text=>hook.query?.(text)}),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
 const fetched=[];
 const movie={id:101,title:'Film R',original_title:'Film R',release_date:'2001-05-01',runtime:movieRuntime,genres:[{id:18,name:'Drama'}],credits:{crew:[],cast:[]},translations:{translations:movieTitles.translations},alternative_titles:{titles:movieTitles.alternatives}};
 const context=vm.createContext({console,Date:SteppedDate,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){const parsed=new URL(url);fetched.push(parsed.pathname);if(parsed.pathname.includes('/movie/'))clock.offset+=advance.ms;if(failFetch.value)return Promise.resolve(new Response('{}',{status:429,headers:{'Retry-After':'30'}}));return Promise.resolve(new Response(JSON.stringify(parsed.pathname.includes('/movie/')?movie:{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
  nextCatchUpAt:()=>new Date(Math.floor(Date.now()/3600000+1)*3600000).toISOString(),DiscoveryAuthority:authority,PublishedEpg,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
  // AIR-946 O4a: the recovery callers' `archiveCounts:false` is forwarded to the routed read and their full options are recorded in `loadOptions`; the item stream and the resolver preflight's descriptor read keep this harness's earlier behaviour (both are covered through the real Worker loadJSON in tests/discovery-recovery-archive-optout.mjs and tests/discovery-ledger-archive-optout.mjs).
  loadJSON:async(target,key,options)=>{const forwarded=options&&options.descriptor!==true&&options.archiveCounts===false?{archiveCounts:false}:undefined;if(key==='epg/discovery-latest.json')loadOptions.push(options||null);if(key==='programme.json')return {runId:RUN,films:report.films};if(key==='epg/published-generation.json')return published.phase===null?null:{phase:published.phase??'published',programmeRunId:published.run};const routed=await Authority.routeRead(target,key,forwarded);if(routed.handled)return routed.value;const object=await target.BUCKET.get(key);return object?await object.json():null;},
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
 return {file,env,chunk,advance:advanceChunk,advance_with,hook,loadOptions,context,fetched,item,clock};
}
async function setPointer(env,phase){if(phase===null)await env.BUCKET.delete('epg/published-generation.json');else await env.BUCKET.put('epg/published-generation.json',JSON.stringify({phase,programmeRunId:RUN}));}
const decisionOf=(file,key='film r|2001')=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_decision WHERE observation_key='${key}'`)[0].payload_json);
const admissionOf=(file,id)=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_admission WHERE film_id='${id}'`)[0].payload_json);
const rowsOf=file=>sql(file,"SELECT channel_id, start_ms, end_ms, basis FROM published_epg_show ORDER BY start_ms");

const GEN=RUN,ownId='discovery_'+RUN.replace(/[^0-9A-Za-z]/g,'').slice(0,32)+'_0';

const iso=ms=>new Date(ms).toISOString();
const PRIOR='prior-run',STATUS_HOP='status-hop-1',DEAD_HOP='dead-hop-1';
const OWNER={instanceId:ownId,series:0};
// AIR-988: no wall-clock waits. `idle` yields whole event-loop turns (a bound that does not depend on elapsed time). "Time passes" for the host-side Authority (which reads Date.now())
// and for the Worker context (SteppedDate) is one shared virtual skew, applied only inside scenario 17 and always reset: leases are 60 s and the skew is 61 s.
const hostClock={ms:0};
Date.now=()=>realNow()+hostClock.ms;
const skew=ms=>{hostClock.ms=ms;clock.offset=ms;};
const idle=async turns=>{for(let i=0;i<turns;i++)await new Promise(resolve=>setImmediate(resolve));};
const expiryOf=file=>Number(sql(file,'SELECT expires_at AS e FROM discovery_lease WHERE id=1')[0].e);
const elapse=()=>skew(61000);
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
 const archiveSql=[];w.hook.query=text=>{if(/^SELECT COUNT\(\*\) AS n FROM discovery_(observation WHERE residence='(archive|unreferenced)'|segment WHERE residence='archive')/.test(text))archiveSql.push(text);};
 await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 w.hook.query=null;
 // Writer inventory of the real run: every batch that wrote a pinned record (status, checkpoint, continuation, Workflow) advanced the discovery generation in the SAME batch.
 const writers=w.hook.log.filter(batch=>batch.some(text=>/UPDATE (discovery_status|discovery_checkpoint|discovery_continuation|discovery_workflow)\b/.test(text)));
 assert.ok(writers.length>0);
 for(const batch of writers)assert.ok(batch.some(text=>/UPDATE discovery_authority SET generation=generation\+1/.test(text)),'a pinned-record batch without a generation advance: '+batch.map(t=>t.slice(0,60)).join(' | '));
 w.hook.log=null;
 assert.equal(trace.interruptedRecovery.permit,'eligible',JSON.stringify(trace.interruptedRecovery));
 assert.equal(trace.interruptedRecovery.proof,'same_generation_unfinished');
 assert.equal(trace.branch,'chunk',JSON.stringify(trace));
 // AIR-946 O4a: the real recovery callers' live-ledger reads reach the routed read with the opt-out (this harness forwards the options), keep their item stream, and no archive count ran.
 const recoveryReads=w.loadOptions.filter(options=>options&&options.archiveCounts===false&&options.descriptor!==true&&typeof options.item==='function');
 assert.ok(recoveryReads.length>=2,'both recovery callers read the live ledger with archiveCounts:false and the item stream: '+recoveryReads.length);
 assert.equal(archiveSql.length,3*w.loadOptions.filter(options=>!options||options.descriptor===true||options.archiveCounts!==false).length,'archive counts ran only for the live-ledger reads that did not pass the opt-out (the harness leaves the resolver preflight descriptor read default), none for the recovery callers');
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
 assert.deepEqual(plan({permit:'refused',reason:'lease_live',cause:'lease_live',viaSnapshot:true}),{write:false},'a dedicated live-lease verdict defers: attribution is not a guard at the later write');
 for(const cause of ['continuation_changed','workflow_state','not_owner','backoff'])assert.deepEqual(plan({permit:'refused',reason:'backoff',cause,viaSnapshot:true}),{write:false},cause+' is changed context: no write');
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
  const noteAt=iso(Date.now()-60000);// one value for the continuation and its noted checkpoint (AIR-992)
  await seedSame(r,{continuation:{at:noteAt},workflow:{phase:'running',recovery:armed?{attempts:1,reason:'interrupted',at:noteAt,dueAt:iso(Date.now()+3600000),quarantined:false,checkpoint:{hopId:DEAD_HOP,interruptions:2,at:noteAt}}:null}});
  const state=await r.context.readWorkflowState(r.env),was=wfRow(r.file);
  r.hook.fn=statements=>{if(statements.some(item=>snapshotRead.test(item.text)))throw new Error('snapshot unavailable');};
  const done=await r.context.reconcileInterruptedCompletion(r.env,state.record,state,RUN,'complete');r.hook.fn=null;
  assert.deepEqual(wfRow(r.file),was,'reconcile armed='+armed+' '+JSON.stringify(done));assert.equal(done?.reason,'write_conflict','the snapshot outage defers with a write_conflict, armed or not (an early null would not): '+JSON.stringify(done));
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

// 11. P1.1a / P1.2a: a refusal never writes an unpinned or stale state, armed or not, and a stable refusal is never written over a context that moved since the caller's read.
// Every assertion compares the FULL Workflow row (revision and payload), not only the hold.
{
 const rowEquals=(file,before,note)=>assert.deepEqual(wfRow(file),before,note);
 const bumpWorkflow=(file,patch)=>{const row=wfRow(file),record=JSON.parse(row.payload_json);Object.assign(record,patch(record));sql(file,`UPDATE discovery_workflow SET payload_json=${lit(JSON.stringify(record))}, revision=revision+1 WHERE id=1`);};
 const failSnapshotMutation=(w,mutate)=>{let fired=false;w.hook.fn=statements=>{if(!fired&&statements.some(item=>snapshotRead.test(item.text))){fired=true;mutate(w);}};return ()=>{w.hook.fn=null;return fired;};};
 // (a) The continuation moves between the pre-read and the snapshot: continuation_changed is context contention. The verdict is `backoff`/`continuation_changed`, the plan writes
 // nothing, and the real loop re-evaluates afresh (the retry sees the moved continuation coherently) instead of persisting a wait from the stale refusal.
 { const w=await world({durations:[90,96],decision:null});const seeded=await seedSame(w);const before=wfRow(w.file);
   const done=failSnapshotMutation(w,x=>{const row=continuationOf(x.file);row.at=iso(Date.now()-30000);sql(x.file,`UPDATE discovery_continuation SET payload_json=${lit(JSON.stringify(row))}, revision=revision+1 WHERE id=1`);sql(x.file,'UPDATE discovery_authority SET generation=generation+1 WHERE id=1');});
   const verdict=await w.context.interruptedRecoveryFacts(w.env,{now:Date.now(),current:seeded.cont,lease:await w.env.BUCKET.get('epg/resolver-lease.json').then(()=>null).catch(()=>null),published:RUN,programmeRunId:RUN,admission:{kind:'gate',owner:OWNER}});
   assert.equal(done(),true);assert.equal(verdict.permit,'refused',JSON.stringify(verdict));assert.equal(verdict.cause,'continuation_changed');
   assert.deepEqual(JSON.parse(JSON.stringify(w.context.refusalWritePlan(verdict))),{write:false},'changed context is never written');
   rowEquals(w.file,before,'the evaluation itself wrote nothing');
 }
 // (b) The same owner arms a future delay between the gate's read and the snapshot, and the status is malformed: the context moved, so no hold replaces the scheduled recovery.
 { const w=await world({durations:[90,96],decision:null});await seedSame(w,{status:{finishedAt:'not a date'}});
   const done=failSnapshotMutation(w,x=>bumpWorkflow(x.file,record=>({recovery:{...record.recovery,dueAt:iso(Date.now()+3600000)}})));
   const out=await loop(w);assert.equal(done(),true);const after=await workflowOf(w);
   assert.equal(after.recovery.hold,undefined,'no hold over a newly armed delay: '+out.names.join()+JSON.stringify(after.recovery));assert.ok(Date.parse(after.recovery.dueAt)>Date.now(),'the scheduled recovery is kept');
 }
 // (c) A moved noted checkpoint at the completed-instance reconcile: no witness, no hold, row unchanged.
 { const w=await world({durations:[90,96],decision:null});
   await seedSame(w,{status:{finishedAt:'not a date'},workflow:{phase:'running',recovery:{attempts:1,reason:'interrupted',at:iso(Date.now()-60000),dueAt:iso(Date.now()-1000),quarantined:false,checkpoint:{hopId:'older-hop',interruptions:1,at:iso(Date.now()-90000)}}}});
   const state=await w.context.readWorkflowState(w.env),before=wfRow(w.file);
   const out=await w.context.reconcileInterruptedCompletion(w.env,state.record,state,RUN,'complete');
   rowEquals(w.file,before,'a mismatched note defers: '+JSON.stringify(out));
 }
 // (d) The armed reconcile on every dedicated verdict kind. A stable refusal with its witness keeps the delay and is written against the witness (pointer movement at commit loses the
 // write); a malformed ring and a drifted continuation write nothing.
 // AIR-992: the noted checkpoint must be byte-identical to the seeded continuation (sameCheckpoint compares `at` as a string). Two separate `iso(Date.now()-60000)` calls differ whenever the millisecond
// ticks between them, so the reconcile returned early (null) and never reached the code under test. One shared value makes the identity deterministic.
const armedAt=iso(Date.now()-60000);
const armed=()=>({attempts:1,reason:'interrupted',at:armedAt,dueAt:iso(Date.now()+3600000),quarantined:false,checkpoint:{hopId:DEAD_HOP,interruptions:2,at:armedAt}});
 const armedWorld=async(status={},workflowExtra={})=>{const w=await world({durations:[90,96],decision:null});await seedSame(w,{status,continuation:{at:armedAt},workflow:{phase:'running',recovery:armed(),...workflowExtra}});return w;};
 { const w=await armedWorld({finishedAt:'not a date'});const state=await w.context.readWorkflowState(w.env);
   const out=await w.context.reconcileInterruptedCompletion(w.env,state.record,state,RUN,'complete');
   const after=await workflowOf(w);assert.equal(out?.reason,'recovery_waiting',JSON.stringify(out));assert.equal(after.recovery.hold,undefined);assert.equal(after.recovery.dueAt,state.record.recovery.dueAt,'the armed delay is kept');assert.equal(after.phase,'stopped');
 }
 { const w=await armedWorld({finishedAt:'not a date'});const state=await w.context.readWorkflowState(w.env),before=wfRow(w.file);let fired=false;
   w.hook.fn=statements=>{if(!fired&&statements.some(item=>/UPDATE discovery_workflow/.test(item.text))){fired=true;sql(w.file,'UPDATE published_epg_authority SET generation=generation+1 WHERE id=1');}};
   const out=await w.context.reconcileInterruptedCompletion(w.env,state.record,state,RUN,'complete');w.hook.fn=null;
   assert.equal(fired,true,'reached its workflow write: '+JSON.stringify(out));assert.equal(out?.reason,'write_conflict',JSON.stringify(out));rowEquals(w.file,before,'the armed stable refusal is bound to its witness (pointer moved at commit)');
 }
 { const w=await armedWorld({});await w.env.BUCKET.put(DIAG,JSON.stringify({recent:'not an array'}));const state=await w.context.readWorkflowState(w.env),before=wfRow(w.file);
   const out=await w.context.reconcileInterruptedCompletion(w.env,state.record,state,RUN,'complete');
   rowEquals(w.file,before,'the armed malformed ring writes nothing: '+JSON.stringify(out));
 }
 { const w=await armedWorld({});const state=await w.context.readWorkflowState(w.env),before=wfRow(w.file);
   const done=failSnapshotMutation(w,x=>{const row=continuationOf(x.file);row.hopId='other-dead-hop';sql(x.file,`UPDATE discovery_continuation SET payload_json=${lit(JSON.stringify(row))}, revision=revision+1 WHERE id=1`);sql(x.file,'UPDATE discovery_authority SET generation=generation+1 WHERE id=1');});
   const out=await w.context.reconcileInterruptedCompletion(w.env,state.record,state,RUN,'complete');assert.equal(done(),true,'reached its snapshot read: '+JSON.stringify(out));
   rowEquals(w.file,before,'the armed continuation drift writes nothing: '+JSON.stringify(out));
 }
}

const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
const ADMISSION_D1="UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-25T10:00:00.000Z' WHERE id=1;";
const canonicalOpen=file=>{
 sql(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 sql(file,VERIFY);
 sql(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
 sql(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 sql(file,BASELINE+ADMISSION_D1);
};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const admissionPayload=(id,tmdb,title)=>JSON.stringify({id,tmdbId:String(tmdb),canonicalIdentity:'tmdb:'+tmdb,title,original:title,originalTitle:title});
const canonicalCounts=file=>JSON.stringify(['film','film_external_id','canonical_revision','canonical_write_receipt'].map(table=>count(file,table)));

// 12. ADR 0261 test item 6 (old owner), on the REAL writers: a delayed Discovery-fenced write of the previous owner (its lease, the real routeWrite/writeStatus) lands only while its lease is
// live (before the takeover), where the fresh snapshot of the recovery observes it; once its lease expired, or after the takeover, the fence refuses it; a non-lease compare-and-swap
// write with a stale revision after the opening is refused by its own revision; and the recovery makes no duplicate durable effect.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const old={DB:d1Standin(w.file),BUCKET:w.env.BUCKET,discoveryLease:null};
 const L1=(await Authority.acquireLease(old,{programmeRunId:RUN})).lease;old.discoveryLease=L1;
 // While the old owner's lease is live the recovery is refused (transient), never a hold: nothing runs.
 const live={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace:live});
 assert.equal(live.interruptedRecovery.permit,'refused');assert.equal(decisions(w.file),0);assert.equal(continuationOf(w.file).hopId,DEAD_HOP);
 // The delayed batch lands while its lease is live: the status of the old owner becomes the same-generation unfinished status the recovery then evaluates.
 const record={programmeRunId:RUN,hopId:'old-owner-hop',startedAt:iso(Date.now()-3600000),at:iso(Date.now()-3000000),stage:'partial',checkpoint:'cheap_pass'};
 await Authority.routeWrite(old,'epg/discovery-status.json',record,{lease:L1});
 assert.equal(statusRun(w.file),RUN);
 // Its lease expires (still named by the row): the same real writer is now refused by the fence and the status is unchanged.
 sql(w.file,'UPDATE discovery_lease SET expires_at=0 WHERE id=1');
 const before=JSON.stringify(sql(w.file,'SELECT payload_json FROM discovery_status WHERE id=1'));
 await assert.rejects(Authority.routeWrite(old,'epg/discovery-status.json',{...record,hopId:'delayed-after-expiry'},{lease:L1}));
 assert.equal(JSON.stringify(sql(w.file,'SELECT payload_json FROM discovery_status WHERE id=1')),before,'an expired lease cannot write');
 // The recovery takes over on the facts the landed write produced (the old owner hop's unfinished status), opens the hop and settles a chunk.
 const trace={};w.hook.log=[];await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});w.hook.log=null;
 assert.equal(trace.interruptedRecovery.proof,'same_generation_unfinished',JSON.stringify(trace.interruptedRecovery));assert.ok(decisions(w.file)>0);
 // After the takeover the old owner's delayed batch fails (the lease row names the successor and the generation moved).
 const afterTakeover=JSON.stringify(sql(w.file,'SELECT payload_json FROM discovery_status WHERE id=1'));
 await assert.rejects(Authority.routeWrite(old,'epg/discovery-status.json',{...record,hopId:'delayed-after-takeover'},{lease:L1}));
 assert.equal(JSON.stringify(sql(w.file,'SELECT payload_json FROM discovery_status WHERE id=1')),afterTakeover);
 // A non-lease CAS write (the continuation) of the old owner with a revision older than the opening is refused by its own revision.
 const revision=Number(sql(w.file,'SELECT revision FROM discovery_continuation WHERE id=1')[0].revision);
 const stale=await Authority.writeContinuation(old,{...continuationOf(w.file),remainingChunks:99},'d1:'+(revision-1));
 assert.equal(stale.saved,false,'a stale revision after the opening loses its own compare-and-swap');assert.notEqual(continuationOf(w.file).remainingChunks,99);
 // No duplicate durable effects of the recovery run: one decision per observation key, one admission per film.
 assert.equal(count(w.file,'discovery_decision'),Number(sql(w.file,'SELECT COUNT(DISTINCT observation_key) AS n FROM discovery_decision')[0].n));
 assert.equal(count(w.file,'discovery_admission'),Number(sql(w.file,'SELECT COUNT(DISTINCT film_id) AS n FROM discovery_admission')[0].n));
}

// 13. ADR 0261 test items 6-7 (canonical Film admission and its localization catch-up), on the SAME database after a real recovery chunk: the successor admits one Film and one claim; the
// delayed replay of the previous hop (same operation key) adds nothing; a moved source fails the in-batch current-source witness; a lost commit response is resolved by readback by operation key,
// never by a second Film; two concurrent callers (receipt contention) leave one Film and one claim.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const trace={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 assert.equal(trace.interruptedRecovery.proof,'same_generation_unfinished');
 // The recovered database holds the dying hop's observation; the verified admission of the film is what the canonical writer consumes.
 if(!sql(w.file,"SELECT film_id FROM discovery_admission WHERE media_kind='movie' AND tmdb_id='101'").length)sql(w.file,`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('tmdb_101','101','movie','tmdb:101','film r|2001',${lit(RUN)},1,'current',${lit(admissionPayload('tmdb_101',101,'Film R'))})`);
 const admission=sql(w.file,"SELECT film_id, tmdb_id, payload_json FROM discovery_admission WHERE state='current' AND media_kind='movie' AND tmdb_id='101'")[0];
 assert.ok(admission,'the verified admission exists');
 canonicalOpen(w.file);
 const payload=JSON.parse(admission.payload_json);
 const entry={id:admission.film_id,tmdbId:String(admission.tmdb_id),canonicalIdentity:'tmdb:'+admission.tmdb_id,title:payload.title||'Film R'};
 const SOON=()=>new Date(Date.now()+120000).toISOString();
 const envFor=(options)=>({DB:d1Standin(w.file,options)});
 const call=(env,extra={})=>admitDiscoveryFilms(env,{films:{[entry.id]:entry},written:[entry.id],now:SOON,routeSkipMs:0,sweepLimit:0,localizationLimit:0,...extra});
 const first=await call(envFor());assert.equal(first.state,'done',JSON.stringify(first));assert.equal(first.applied,1,JSON.stringify(first));
 assert.equal(count(w.file,'film','id='+lit('film:tmdb:'+admission.tmdb_id)),1);const once=canonicalCounts(w.file);
 // The delayed replay of the previous hop and a second successor call: nothing is added (idempotent by operation key, no duplicate Film, claim or receipt).
 for(let i=0;i<2;i++){const replay=await call(envFor());assert.equal(replay.applied,0,JSON.stringify(replay));assert.equal(canonicalCounts(w.file),once,'replay '+i+' adds no durable effect');}
 // A moved source: a second observation whose admission row is superseded between the plan and the batch is never written.
 sql(w.file,`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('tmdb_202','202','movie','tmdb:202','film x|2002',${lit(RUN)},1,'current',${lit(admissionPayload('tmdb_202',202,'Film Two'))})`);
 const e2={id:'tmdb_202',tmdbId:'202',canonicalIdentity:'tmdb:202',title:'Film Two'};
 let moved=false;
 const out=await admitDiscoveryFilms(envFor({onBatch:async statements=>{if(!moved&&statements.some(item=>/INSERT INTO film \(/.test(item.text))){moved=true;sql(w.file,"UPDATE discovery_admission SET state='superseded' WHERE tmdb_id='202'");}}}),{films:{tmdb_202:e2},written:['tmdb_202'],now:SOON,routeSkipMs:0,sweepLimit:0,localizationLimit:0});
 assert.equal(moved,true,JSON.stringify(out));assert.equal(count(w.file,'film','id='+lit('film:tmdb:202')),0,'a moved source never creates the Film');
 // A lost commit response: the batch IS applied but the caller sees an error. The effects and the applied receipt exist BEFORE the retry; the retry resolves by readback by operation key and
 // adds no second applied effect (the revision, the Film and the claim are unchanged; more than one legitimate receipt attempt is allowed).
 sql(w.file,"UPDATE discovery_admission SET state='current' WHERE tmdb_id='202'");
 const real=d1Standin(w.file);let lose=true;
 const lossy={DB:{...real,batch:async(...args)=>{const result=await real.batch(...args);if(lose&&JSON.stringify(args).includes('INSERT INTO film (')){lose=false;throw new Error('commit response lost');}return result;}}};
 let lostOutcome=null;
 await admitDiscoveryFilms(lossy,{films:{tmdb_202:e2},written:['tmdb_202'],now:SOON,routeSkipMs:0,sweepLimit:0,localizationLimit:0}).then(value=>{lostOutcome=value;},error=>{lostOutcome={thrown:String(error?.message||error)};});
 assert.equal(lose,false,'the lossy commit ran');
 const revisionOf=id=>sql(w.file,`SELECT revision FROM canonical_revision WHERE kind='film' AND id=${lit(id)}`).map(row=>Number(row.revision));
 const appliedBefore=count(w.file,'canonical_write_receipt',"state='applied' AND target_id="+lit('film:tmdb:202'));
 assert.equal(count(w.file,'film','id='+lit('film:tmdb:202')),1,'the applied effects exist before any retry: '+JSON.stringify(lostOutcome));
 assert.ok(appliedBefore>=1,'the applied receipt exists before any retry');const revisionBefore=revisionOf('film:tmdb:202');
 await admitDiscoveryFilms(envFor(),{films:{tmdb_202:e2},written:['tmdb_202'],now:SOON,routeSkipMs:0,sweepLimit:5,localizationLimit:0});
 await reconcileReceipts(envFor(),{operations:discoveryAdmissionRegistry(envFor(),SOON),origin:DISCOVERY_ORIGIN,limit:5,now:SOON});
 assert.equal(count(w.file,'film','id='+lit('film:tmdb:202')),1,'exactly one Film after the lost response');
 assert.equal(count(w.file,'film_external_id','film_id='+lit('film:tmdb:202')+" AND scheme='tmdb'"),1,'exactly one claim');
 assert.deepEqual(revisionOf('film:tmdb:202'),revisionBefore,'no second applied effect: the Film revision did not move on the retry');
 // Receipt contention with a barrier: both callers reach the Film batch before either commits. Both are observed arriving; the effects are asserted BEFORE any further call.
 sql(w.file,`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('tmdb_303','303','movie','tmdb:303','film y|2003',${lit(RUN)},1,'current',${lit(admissionPayload('tmdb_303',303,'Film Three'))})`);
 const e3={id:'tmdb_303',tmdbId:'303',canonicalIdentity:'tmdb:303',title:'Film Three'};
 let arrived=0,release;const together=new Promise(resolve=>{release=resolve;});
 const contender=()=>admitDiscoveryFilms(envFor({onBatch:async statements=>{if(arrived<2&&statements.some(item=>/INSERT[^;]*INTO canonical_write_receipt/.test(item.text))){arrived++;if(arrived>=2)release();await Promise.race([together,idle(2000)]);}}}),{films:{tmdb_303:e3},written:['tmdb_303'],now:SOON,routeSkipMs:0,sweepLimit:0,localizationLimit:0});
 const settledBoth=await Promise.allSettled([contender(),contender()]);
 assert.equal(arrived,2,'both contenders reached the pending-receipt reservation before either committed');
 assert.equal(count(w.file,'film','id='+lit('film:tmdb:303')),1,'one Film under receipt contention, before any further call: '+JSON.stringify(settledBoth));
 assert.equal(count(w.file,'film_external_id','film_id='+lit('film:tmdb:303')+" AND scheme='tmdb'"),1,'one claim under receipt contention');
 assert.deepEqual(revisionOf('film:tmdb:303'),[1],'exactly one applied Film write');
}
// 13b. A call IN FLIGHT across the Discovery takeover: the canonical Film batch is held at its barrier while the real recovery takes over and settles a chunk; the batch then lands once with a still
// current source, or fails the in-batch current-source witness when the source moved; the applied receipt and effects are captured before the retry and the retry adds nothing.
for(const moved of [false,true]){
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 sql(w.file,`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('tmdb_101','101','movie','tmdb:101','film r|2001',${lit(RUN)},1,'current',${lit(admissionPayload('tmdb_101',101,'Film R'))})`);
 canonicalOpen(w.file);
 const entry101={id:'tmdb_101',tmdbId:'101',canonicalIdentity:'tmdb:101',title:'Film R'};
 const SOON2=()=>new Date(Date.now()+120000).toISOString();
 let crossed=false,recovery={};
 const inflight=admitDiscoveryFilms({DB:d1Standin(w.file,{onBatch:async statements=>{
  if(!crossed&&statements.some(item=>/INSERT INTO film \(/.test(item.text))){
   crossed=true;await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace:recovery});
   if(moved)sql(w.file,"UPDATE discovery_admission SET state='superseded' WHERE tmdb_id='101'");
  }}})},{films:{tmdb_101:entry101},written:['tmdb_101'],now:SOON2,routeSkipMs:0,sweepLimit:0,localizationLimit:0});
 const outcome=await inflight.then(value=>value,error=>({thrown:String(error?.message||error)}));
 assert.equal(crossed,true,'the in-flight batch crossed the takeover');assert.equal(recovery.interruptedRecovery?.proof,'same_generation_unfinished',JSON.stringify(recovery.interruptedRecovery));assert.ok(decisions(w.file)>0,'the takeover settled a chunk while the batch was held');
 const film101=count(w.file,'film','id='+lit('film:tmdb:101'));
 if(moved){assert.equal(film101,0,'a moved source fails the in-batch witness: '+JSON.stringify(outcome));}
 else{
  assert.equal(film101,1,'a still-current source lands once: '+JSON.stringify(outcome));
  const applied=count(w.file,'canonical_write_receipt',"state='applied' AND target_id="+lit('film:tmdb:101'));assert.ok(applied>=1);const before=canonicalCounts(w.file);
  const retry=await admitDiscoveryFilms({DB:d1Standin(w.file)},{films:{tmdb_101:entry101},written:['tmdb_101'],now:SOON2,routeSkipMs:0,sweepLimit:5,localizationLimit:0});
  assert.equal(retry.applied,0,JSON.stringify(retry));assert.equal(canonicalCounts(w.file),before,'the retry adds no second applied effect');
 }
}
// 13c. A REAL eligible localization obligation (explicit ru proof equal to the stored title) on the recovered database: two callers race their cursor compare-and-set behind a barrier at the
// receipted localization write; the obligation settles exactly once, is neither lost nor duplicated, and a later call finds nothing pending.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const trace={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});assert.equal(trace.interruptedRecovery.proof,'same_generation_unfinished');
 const ruPayload=JSON.stringify({id:'tmdb_101',tmdbId:'101',canonicalIdentity:'tmdb:101',title:'Фильм Р',original:'Film R',originalTitle:'Film R',titleSource:{source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Фильм Р',originalTitle:'Film R',observedAt:'2026-12-09T10:00:00.000Z'}});
 sql(w.file,`INSERT OR REPLACE INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('tmdb_101','101','movie','tmdb:101','film r|2001',${lit(RUN)},1,'current',${lit(ruPayload)})`);
 canonicalOpen(w.file);sql(w.file,fs.readFileSync('migrations/staged/discovery-localization-position.sql','utf8'));
 const SOON3=()=>new Date(Date.now()+120000).toISOString();
 const base={films:{tmdb_101:{id:'tmdb_101',tmdbId:'101',canonicalIdentity:'tmdb:101',title:'Фильм Р'}},written:['tmdb_101'],now:SOON3,routeSkipMs:0,sweepLimit:0};
 const created=await admitDiscoveryFilms({DB:d1Standin(w.file)},{...base,localizationLimit:0});assert.equal(created.applied,1,JSON.stringify(created));
 assert.equal(count(w.file,'film_localization_source',"source='discovery'"),0,'the obligation is open before the race');
 let arrived=0,release;const together=new Promise(resolve=>{release=resolve;});
 const racer=()=>admitDiscoveryFilms({DB:d1Standin(w.file,{onBatch:async statements=>{if(arrived<2&&statements.some(item=>/INSERT[^;]*INTO canonical_write_receipt/.test(item.text))){arrived++;if(arrived>=2)release();await Promise.race([together,idle(2000)]);}}})},{...base,films:{},written:[],localizationLimit:1});
 const both=await Promise.allSettled([racer(),racer()]);
 assert.equal(arrived,2,'both callers reached the receipt reservation of the localization write behind the barrier: '+JSON.stringify(both));
 assert.equal(count(w.file,'film_localization_source',"source='discovery' AND film_id="+lit('film:tmdb:101')+" AND value="+lit('Фильм Р')),1,'the obligation settled exactly once, neither lost nor duplicated');
 const position=sql(w.file,'SELECT after_tmdb_id AS after, revision FROM discovery_localization_position WHERE id=1')[0];assert.ok(Number(position.revision)>=1,'the cursor moved: '+JSON.stringify(position));
 const later=await admitDiscoveryFilms({DB:d1Standin(w.file)},{...base,films:{},written:[],localizationLimit:5});
 assert.equal(later.localizationSwept,undefined,'nothing is pending afterwards: '+JSON.stringify(later));
}
// 14. ADR 0261 test item 8, writer inventory. Static: every statement of the source that writes a pinned record (status, checkpoint, continuation, Workflow) lives in a function whose batch also
// advances the discovery generation (or is the rearm batch, which does), and no module outside the authority writes those tables; the callers that reach the writers (the Workflow state
// writer, the continuation writer, the rearm, and the wake/event visibility path) are exactly the known set, so a new writer path fails here and needs review. Dynamic: the wake/event path's
// writer (`writeWorkflow`, called by src/discovery-event-visibility-d1.js) advances the pinned counter, so a recovery pinned on the earlier snapshot loses its write.
{
 const authoritySource=fs.readFileSync('src/discovery-authority.js','utf8');
 const functions=authoritySource.split(/\n(?=(?:export )?(?:async )?function )/);
 const writers=functions.filter(text=>/UPDATE discovery_(status|checkpoint|continuation|workflow)\b/.test(text));
 assert.ok(writers.length>=4,'the writers were found: '+writers.length);
 for(const text of writers)assert.ok(/generation=generation\+1/.test(text)||/generation=\?/.test(text.split('\n')[0]+text),'a pinned-record writer without a generation advance: '+text.slice(0,80));
 const outside=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='discovery-authority.js').filter(name=>/(UPDATE|INSERT INTO|DELETE FROM) discovery_(status|checkpoint|continuation|workflow)\b/.test(fs.readFileSync('src/'+name,'utf8')));
 assert.deepEqual(outside,[],'no module outside the authority writes a pinned record');
 const callers=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='discovery-authority.js').filter(name=>/(DiscoveryAuthority|Authority)\.(writeWorkflow|writeContinuation|rearmWatchlistDiscovery)\(|\bwriteWorkflow\(env/.test(fs.readFileSync('src/'+name,'utf8'))).sort();
 assert.deepEqual(callers,['discovery-event-visibility-d1.js','discovery-workflow.js','discovery.js','watchlist-discovery-intent.js'],'the writer callers are the reviewed set: '+callers.join());
 // Dynamic: the wake/event writer moves the generation.
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const snapshot=await Authority.readRecoveryProofSnapshot(w.env);
 const pins={generation:snapshot.authority.generation,pointer:{programmeRunId:snapshot.pointer.programmeRunId,generation:snapshot.pointer.generation},workflowRevision:snapshot.workflow.revision,continuationRevision:snapshot.continuation.revision,noLiveLease:true};
 const state=await w.context.readWorkflowState(w.env);
 const woke=await Authority.writeWorkflow(w.env,{...state.record,updatedAt:new Date().toISOString()},state.etag);
 assert.equal(woke.saved,true,JSON.stringify(woke));
 const after=await Authority.readRecoveryProofSnapshot(w.env);
 assert.equal(after.authority.generation,snapshot.authority.generation+1,'the wake/event writer advanced the pinned counter');
 const lost=await Authority.writeContinuation(w.env,{...continuationOf(w.file),at:iso(Date.now())},'d1:'+snapshot.continuation.revision,{recoveryPins:pins});
 assert.equal(lost.saved,false);assert.equal(lost.pinConflict,true,'a recovery write pinned on the earlier snapshot loses after a wake/event write');
}

// 15. ADR 0261 test item 1 and the remaining refusal races on the real loop: a real held record -> held re-evaluation -> due tick -> successor creation carrying the recovery state -> the
// actual Workflow loop (gate, note, pre/post lease) -> a settled useful chunk of the current generation, with a pointer move or a moved status identity between the pre- and post-lease
// reads that must take the BUSY loop (no hold, attempts unchanged, lease released) before the lawful second admission. No duplicate durable effect.
async function acceptanceSame({race}){
 const w=await world({durations:[90,96],decision:null});
 const creates=[];
 w.env.DISCOVERY_WORKFLOW={async create(request){creates.push(JSON.parse(JSON.stringify(request)));return {id:request.id};},async get(){return {status:'running'};}};
 const seeded=await seedSame(w,{workflow:{phase:'stopped',reason:'interrupted',recovery:null}});
 const held={attempts:1,reason:'ineligible',at:seeded.cont.at,dueAt:null,quarantined:false,hold:'owner_investigation',checkpoint:{hopId:DEAD_HOP,interruptions:2,at:seeded.cont.at}};
 const first=await w.context.readWorkflowState(w.env);
 assert.equal((await Authority.writeWorkflow(w.env,{...seeded.wf,phase:'stopped',reason:'interrupted',recovery:held},first.etag)).saved,true);
 const attemptsOf=async()=>(await w.context.readWorkflowState(w.env)).record?.recovery?.attempts??null;
 w.hook.log=[];
 const armed=await w.context.ensureDiscoveryWorkflow(w.env);
 assert.equal(armed.reason,'recovery_waiting',JSON.stringify(armed));
 const afterArm=(await w.context.readWorkflowState(w.env)).record;
 assert.equal(afterArm.recovery.hold,undefined);assert.equal(afterArm.recovery.attempts,1);assert.equal(creates.length,0);
 sql(w.file,`UPDATE discovery_workflow SET payload_json=json_set(payload_json,'$.recovery.dueAt',${lit(iso(Date.now()-1000))},'$.waitingUntil',${lit(iso(Date.now()-1000))}) WHERE id=1`);
 const ticked=await w.context.ensureDiscoveryWorkflow(w.env);
 assert.equal(ticked.started,true,JSON.stringify(ticked));assert.equal(creates.length,1);
 const successor=creates[0].params;assert.equal(successor.series,1);
 const startedRecord=(await w.context.readWorkflowState(w.env)).record;
 assert.equal(startedRecord.instanceId,creates[0].id);assert.equal(startedRecord.recovery.attempts,1);assert.equal(startedRecord.recovery.hold,undefined);assert.equal(startedRecord.recovery.quarantined,false);
 let fired=0;
 const bump={
  same_run:()=>sql(w.file,'UPDATE published_epg_authority SET generation=generation+1 WHERE id=1'),
  status_hop:()=>{const record={programmeRunId:RUN,hopId:'moved-status-hop',startedAt:iso(Date.now()-3600000),at:iso(Date.now()-3000000),stage:'partial',checkpoint:'cheap_pass'};const text=JSON.stringify(record);sql(w.file,`UPDATE discovery_status SET payload_json=${lit(text)} WHERE id=1`);sql(w.file,`UPDATE discovery_checkpoint SET hop_id='moved-status-hop', payload_json=${lit(text)} WHERE id=1`);sql(w.file,'UPDATE discovery_authority SET generation=generation+1 WHERE id=1');},
 }[race];
 if(race)w.hook.fn=statements=>{if(fired===0&&statements.some(item=>/UPDATE discovery_lease/.test(item.text))){fired++;bump();}};
 const names=[],attempts=[];
 const step={
  async do(name,fn){names.push(name);return fn();},
  async sleepUntil(name){
   names.push(name);attempts.push(await attemptsOf());
   const record=(await w.context.readWorkflowState(w.env)).record;
   assert.equal(record.recovery?.hold,undefined,'no hold after a conflict');
   assert.ok(Number(sql(w.file,'SELECT expires_at AS e FROM discovery_lease WHERE id=1')[0].e)<=Date.now(),'the lease is released');
   assert.equal(continuationOf(w.file).hopId,DEAD_HOP,'no hop was opened by the conflicting pass');
   assert.equal(decisions(w.file),0,'no write of the conflicting pass');
  }
 };
 const result=await w.context.runDiscoveryWorkflow(w.env,{programmeRunId:RUN,series:1,chunkLimit:2},step).catch(e=>e);
 return {w,names,attempts,result,hooklog:w.hook.log};
}
for(const race of [null,'same_run','status_hop']){
 const r=await acceptanceSame({race});
 assert.ok(r.names.some(n=>n.startsWith('interrupted-gate'))&&r.names.some(n=>n.startsWith('chunk')),String(race)+': '+r.names.join());
 if(race){assert.ok(r.names.some(n=>n.startsWith('busy-sleep')),race+': the conflict took the busy loop: '+r.names.join()+JSON.stringify(r.result));assert.ok(!r.names.some(n=>n.startsWith('interrupted-refusal')),race+': '+r.names.join());assert.ok(r.attempts.every(a=>a===1),race+': '+JSON.stringify(r.attempts));}
 assert.ok(decisions(r.w.file)>0,String(race)+': the lawful admission settled a useful chunk: '+r.names.join()+JSON.stringify(r.result));assert.equal(statusRun(r.w.file),RUN);assert.notEqual(continuationOf(r.w.file).hopId,DEAD_HOP);
 assert.equal(count(r.w.file,'discovery_decision'),Number(sql(r.w.file,'SELECT COUNT(DISTINCT observation_key) AS n FROM discovery_decision')[0].n),'no duplicate decision');
 const writers=r.hooklog.filter(batch=>batch.some(text=>/UPDATE (discovery_status|discovery_checkpoint|discovery_continuation|discovery_workflow)\b/.test(text)));
 assert.ok(writers.length>0);for(const batch of writers)assert.ok(batch.some(text=>/UPDATE discovery_authority SET generation=generation\+1/.test(text)),String(race)+': a pinned-record batch without a generation advance');
}

// 16. P1.1b: a coherent dedicated lease_live verdict at the real gate, followed by a newer same-instance hold before settlement, writes nothing; the intervening hold survives.
{
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 let armed=false,hold=false;
 w.hook.fn=statements=>{if(!armed&&statements.some(item=>snapshotRead.test(item.text))){armed=true;sql(w.file,`UPDATE discovery_lease SET lease_id='foreign', expires_at=${Date.now()+60000} WHERE id=1`);}};
 w.hook.query=text=>{if(armed&&!hold&&/FROM discovery_workflow/.test(text)){hold=true;const row=wfRow(w.file),record=JSON.parse(row.payload_json);record.recovery={...record.recovery,hold:'owner_investigation',reason:'ineligible',dueAt:null};sql(w.file,`UPDATE discovery_workflow SET payload_json=${lit(JSON.stringify(record))}, revision=revision+1 WHERE id=1`);}};
 const out=await loop(w);w.hook.fn=null;w.hook.query=null;
 assert.equal(armed&&hold,true,'the interleaving occurred: '+out.names.join());
 const after=await workflowOf(w);
 assert.equal(after.recovery.hold,'owner_investigation','the newer hold survives');assert.equal(after.recovery.wait,undefined,'no stale wait record replaced it: '+JSON.stringify(after.recovery));
 assert.equal(continuationOf(w.file).hopId,DEAD_HOP);assert.equal(decisions(w.file),0);
}

// 17. P1.4a (old owner, delayed PREPARED batch). The real writer prepares its fenced batch (the fence binds the preparation clock), a barrier in the stand-in's onBatch holds the batch while
// the lease expires by wall clock WITHOUT changing its id: the batch lands before the takeover and the fresh recovery proof observes its status. Repeated with a real successor acquisition
// inside the barrier: the same prepared batch then rolls back. A real continuation and a real Workflow compare-and-swap of the old owner each win before the opening (the pinned opening
// then loses and no hop is opened) and lose after it.
const delayedOld=(w,{during}={})=>{
 const state={arrived:false};
 const env={DB:d1Standin(w.file,{onBatch:async statements=>{if(!state.arrived&&statements.some(item=>/UPDATE discovery_status/.test(item.text))){state.arrived=true;await during();}}}),BUCKET:w.env.BUCKET,discoveryLease:null};
 return {env,state};
};
const OLD_STATUS={programmeRunId:RUN,hopId:'old-owner-hop',startedAt:iso(Date.now()-3600000),at:iso(Date.now()-3000000),stage:'partial',checkpoint:'cheap_pass'};
{
 // (a) lands after wall-clock expiry, before any takeover
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const prep=delayedOld(w,{during:async()=>{assert.ok(expiryOf(w.file)>Date.now(),'time not advanced: the lease is still held while the batch is prepared');elapse();assert.ok(expiryOf(w.file)<Date.now(),'time advanced: the lease has expired while the batch is held');}});
 const L1=(await Authority.acquireLease(prep.env,{programmeRunId:RUN})).lease;prep.env.discoveryLease=L1;
 sql(w.file,`UPDATE discovery_lease SET expires_at=${Date.now()+60000} WHERE id=1`);
 await Authority.routeWrite(prep.env,'epg/discovery-status.json',OLD_STATUS,{lease:L1});
 assert.equal(prep.state.arrived,true);
 assert.equal(JSON.parse(sql(w.file,'SELECT payload_json AS p FROM discovery_status WHERE id=1')[0].p).hopId,'old-owner-hop','the prepared batch landed after expiry, before the takeover');
 const trace={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace});
 assert.equal(trace.interruptedRecovery.proof,'same_generation_unfinished',JSON.stringify(trace.interruptedRecovery));
 assert.equal(trace.interruptedRecovery.identity?.statusHop,'old-owner-hop','the fresh proof observed the landed batch');assert.ok(decisions(w.file)>0);
 skew(0);
}
{
 // (b) the same prepared batch, with a real successor acquisition inside the barrier: rollback
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const succ={DB:d1Standin(w.file),BUCKET:w.env.BUCKET,discoveryLease:null};
 const seen={};// observed inside the barrier, asserted outside it: an assertion thrown inside would reject routeWrite and satisfy the `assert.rejects` below for the wrong reason
 const prep=delayedOld(w,{during:async()=>{seen.early=await Authority.acquireLease(succ,{programmeRunId:RUN});elapse();seen.taken=await Authority.acquireLease(succ,{programmeRunId:RUN});}});
 const L1=(await Authority.acquireLease(prep.env,{programmeRunId:RUN})).lease;prep.env.discoveryLease=L1;
 sql(w.file,`UPDATE discovery_lease SET expires_at=${Date.now()+60000} WHERE id=1`);
 const before=JSON.stringify(sql(w.file,'SELECT payload_json FROM discovery_status WHERE id=1'));
 await assert.rejects(Authority.routeWrite(prep.env,'epg/discovery-status.json',OLD_STATUS,{lease:L1}));
 assert.equal(prep.state.arrived,true);assert.ok(!seen.early?.lease,'time not advanced: the live lease refuses the successor: '+JSON.stringify(seen.early));assert.ok(seen.taken?.lease,'time advanced: the successor took over: '+JSON.stringify(seen.taken));assert.equal(JSON.stringify(sql(w.file,'SELECT payload_json FROM discovery_status WHERE id=1')),before,'the prepared batch rolled back after the takeover');
 skew(0);
}
for(const kind of ['continuation','workflow']){
 // (c) the old owner's real CAS wins before the opening: the pinned opening loses, nothing opens; the next pass admits lawfully. After the opening the old revision loses.
 const w=await world({durations:[90,96],decision:null});await seedSame(w);
 const oldB={DB:d1Standin(w.file),BUCKET:w.env.BUCKET,discoveryLease:null};
 let landed=null;
 w.hook.fn=async statements=>{
  if(landed===null&&statements.some(item=>/UPDATE discovery_continuation SET/.test(item.text))){
   if(kind==='continuation'){const rev=Number(sql(w.file,'SELECT revision AS r FROM discovery_continuation WHERE id=1')[0].r);landed=await Authority.writeContinuation(oldB,{...continuationOf(w.file),remainingChunks:4},'d1:'+rev);}
   else{const state=await w.context.readWorkflowState(oldB);landed=await Authority.writeWorkflow(oldB,{...state.record,updatedAt:new Date().toISOString()},state.etag);}
  }
 };
 const first={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace:first});w.hook.fn=null;
 assert.equal(landed?.saved,true,kind+': the old owner CAS won before the opening: '+JSON.stringify(landed));
 assert.equal(continuationOf(w.file).hopId,DEAD_HOP,kind+': the pinned opening lost, nothing opened');assert.equal(decisions(w.file),0);
 const second={};await w.advance_with({recoverInterrupted:true,recoveryOwner:OWNER,trace:second});
 assert.ok(decisions(w.file)>0,kind+': the next pass admitted lawfully on the fresh facts');
 // after the opening the old (now stale) revision loses
 if(kind==='continuation')assert.equal((await Authority.writeContinuation(oldB,{...continuationOf(w.file),remainingChunks:3},'d1:'+(Number(sql(w.file,'SELECT revision AS r FROM discovery_continuation WHERE id=1')[0].r)-1))).saved,false);
 else assert.equal((await Authority.writeWorkflow(oldB,{...(await w.context.readWorkflowState(oldB)).record,updatedAt:new Date().toISOString()},'d1:workflow:0')).saved,false);
}
console.log('discovery-same-generation-e2e: ok');
