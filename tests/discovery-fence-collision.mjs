// AIR-534: a discovery_fence that is only a CAS collision on discovery_authority.generation must not end the series as programme_changed.
// The pure plan first, then the real chunk against a sqlite stand-in with a recording TMDB stub. Nothing here calls Cloudflare, TMDB or production D1.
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
  loadJSON:async(target,key)=>{if(key==='programme.json')return {runId:RUN,films:report.films};if(key==='epg/published-generation.json')return published.phase===null?null:{phase:published.phase??'published',programmeRunId:published.run};const routed=await Authority.routeRead(target,key);return routed.handled?routed.value:null;},
  saveJSON:async(target,key,value)=>{const routed=await Authority.routeWrite(target,key,value);if(!routed.handled)await target.BUCKET.put(key,JSON.stringify(value));}});
 for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context);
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
 return {file,env,chunk,advance:advanceChunk,hook,context,fetched,item};
}
async function setPointer(env,phase){if(phase===null)await env.BUCKET.delete('epg/published-generation.json');else await env.BUCKET.put('epg/published-generation.json',JSON.stringify({phase,programmeRunId:RUN}));}
const decisionOf=(file,key='film r|2001')=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_decision WHERE observation_key='${key}'`)[0].payload_json);
const admissionOf=(file,id)=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_admission WHERE film_id='${id}'`)[0].payload_json);
const rowsOf=file=>sql(file,"SELECT channel_id, start_ms, end_ms, basis FROM published_epg_show ORDER BY start_ms");
const movieCalls=fetched=>fetched.filter(pathname=>pathname.includes('/movie/')).length;


const OTHER='run-other';
const fenceError=()=>Object.assign(new Error('discovery_fence'),{code:'discovery_fence'});
// A. One collision (generation bumped by a concurrent writer, same published run): the chunk retries and finishes; no programme_changed.
{
 const state={left:1,calls:0};let fileRef=null;
 const wrapped={...Authority,writeDecisionDelta:async(...args)=>{state.calls++;if(state.left>0){state.left--;sql(fileRef,"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");throw fenceError();}return Authority.writeDecisionDelta(...args);}};
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]}),authority:wrapped});fileRef=w.file;state.left=1;state.calls=0;
 const result=await w.chunk();
 assert.notEqual(result.stage,'programme_changed',JSON.stringify(result));
 assert.equal(result.generationCollision,undefined);
 assert.equal(result.timings.fenceRetries>=1,true,'the collision was retried: '+JSON.stringify(result.timings));
}
// B. Collisions that never clear (bounded): a deferral with retryAt, never programme_changed, and a bounded number of attempts.
{
 const state={calls:0};let fileRef=null;
 const wrapped={...Authority,writeDecisionDelta:async()=>{state.calls++;sql(fileRef,"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");throw fenceError();}};
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]}),authority:wrapped});fileRef=w.file;state.calls=0;
 const result=await w.chunk();
 assert.equal(result.stage,'partial',JSON.stringify(result));
 assert.equal(result.generationCollision,true);
 assert.equal(typeof result.retryAt,'string');assert.equal(result.error,null);
 assert.equal(state.calls<=3,true,'at most one try and two retries per write, got '+state.calls);
}
// C. A true generation switch (published run moved) still fails closed with programme_changed and is not retried.
{
 const state={calls:0};let fileRef=null;
 const wrapped={...Authority,writeDecisionDelta:async()=>{state.calls++;sql(fileRef,"UPDATE discovery_authority SET generation=generation+1, programme_run_id='run-other' WHERE id=1");throw fenceError();}};
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]}),authority:wrapped});fileRef=w.file;state.calls=0;published.run=RUN;
 // The lease is tied to the run: a real switch of the generation loses it, so the chunk aborts (fail closed) and is never retried.
 await assert.rejects(()=>w.chunk(),error=>error.name==='LeaseLostError');
 assert.equal(state.calls,1,'no retry on a real switch');
 void fileRef;published.run=RUN;
}
// D. AIR-534 review P1: a collision that never clears in the batched replay and in a freshly verified (revalidated) slot assignment defers the chunk the same way.
for(const [label,name] of [['bulk replay','replayUnassignedSlots'],['slot assignment','assignObservationSlots']]){
 const state={calls:0};let fileRef=null;
 const wrapped={...Authority,[name]:async()=>{state.calls++;sql(fileRef,"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");throw fenceError();}};
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]}),authority:wrapped});fileRef=w.file;state.calls=0;
 const result=await w.chunk();
 assert.equal(result.stage,'partial',label+': '+JSON.stringify(result).slice(0,300));
 assert.equal(result.generationCollision,true,label);assert.equal(typeof result.retryAt,'string',label);
 assert.equal(state.calls>=1&&state.calls<=3,true,label+': bounded attempts, got '+state.calls);
}
// E. The same two paths with a real run switch are not turned into a deferral.
for(const name of ['replayUnassignedSlots','assignObservationSlots']){
 let fileRef=null;
 const wrapped={...Authority,[name]:async()=>{sql(fileRef,"UPDATE discovery_authority SET generation=generation+1, programme_run_id='run-other' WHERE id=1");throw fenceError();}};
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]}),authority:wrapped});fileRef=w.file;
 await assert.rejects(()=>w.chunk(),error=>error.name==='LeaseLostError',name);
}


// F. AIR-687, the incident mechanism on the real sqlite D1 fixture: a competing writer bumps discovery_authority.generation right before the final status batch (an unguarded write).
// The real D1 batch fence fails with a CHECK failure, `discovery_fence` is thrown outside `guarded`, and advanceDiscovery checkpoints it. Before the change that was `stage: error` waiting for the next hour boundary.
const statusBatch=statements=>statements.some(item=>/UPDATE discovery_status/i.test(item.text));
const bumpOnStatus=(w,times,extra=null)=>{w.hook.left=times;w.hook.fn=(statements,file)=>{if(w.hook.left>0&&statusBatch(statements)){w.hook.left--;sql(file,"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");return extra?.(file);}};};
const recordOf=async w=>(await Authority.readContinuation(w.env)).record;
const hourBoundary=()=>Math.floor(Date.now()/3600000+1)*3600000;
const loadWorkflow=w=>{vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/export \{[^}]+\};/g,'').replace(/^export /gm,''),w.context);return w.context;};
const count=(file,table)=>sql(file,`SELECT COUNT(*) AS n FROM ${table}`)[0].n;
{
 // A real actionable candidate (no decision yet). The first status batch (the cheap-pass checkpoint) is refused before any candidate work: nothing is persisted. The recovery chunk really settles the candidate
 // and durably assigns its slots, with before/after rows and no duplicates, and the Workflow checkpoint and the queue/monitor reading are the real ones.
 published.run=RUN;
 const w=await world({durations:[90,96],decision:null});
 const wf=loadWorkflow(w);
 assert.deepEqual([count(w.file,'discovery_decision'),count(w.file,'published_epg_show')],[0,0],'before');
 bumpOnStatus(w,1);
 const meter={statements:0,batches:0},tally={total:0};
 const settle=async(outcome,chunks)=>wf.settleWorkflowIfOwner(w.env,'inst-0',record=>wf.workflowProgressPatch(record,{outcome,pinned:RUN,series:0,chunks,meter,tally,chunkKey:'inst-0:'+chunks,ownVersion:{}}));
 const chunk1=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(chunk1.progress,true,'the collision checkpoint was saved by this hop');
 assert.equal(chunk1.usefulProgress,false,'but no queue work was done');
 assert.deepEqual([count(w.file,'discovery_decision'),count(w.file,'published_epg_show')],[0,0],'the refused batch persisted no work');
 const record=await recordOf(w);
 assert.equal(record.stage,'paused');assert.equal(record.reason,'backoff');assert.equal(record.fenceCollisions,1);
 const wait=Date.parse(record.retryAt)-Date.now();
 assert.ok(wait>0&&wait<=31000,'a 30 s retry, not the hour boundary: '+wait);
 assert.equal(chunk1.summary.generationCollision,true);assert.equal(chunk1.summary.fenceCollisions,1);assert.equal(chunk1.summary.failureKind,'fence');
 assert.equal(JSON.stringify(chunk1.summary).includes('CHECK constraint'),false,'bounded: no raw SQL');
 assert.equal((await settle(chunk1,1)).saved,true);
 let state=(await wf.readWorkflowState(w.env)).record;
 assert.equal(state.lastUsefulProgressAt,null);assert.equal(typeof state.usefulProgressTrackedSince,'string');assert.equal(state.lastProgress.usefulProgress,false);
 // The Workflow plan wakes at the retry, not at the hour.
 const plan=wf.workflowPlan({published:RUN,pinned:RUN,record,lease:null,now:Date.now(),chunks:1,last:null,uncertainWrites:0,used:0});
 assert.equal(plan.action,'wait');assert.ok(plan.until-Date.now()<=31000,'wake: '+(plan.until-Date.now()));
 // After the deferral the same real chunk runs with no competing write.
 clock.offset+=31000;
 const chunk2=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(chunk2.usefulProgress,true,JSON.stringify(chunk2.summary));
 assert.deepEqual([count(w.file,'discovery_decision'),count(w.file,'published_epg_show')],[1,2],'after: the candidate is settled and its slots assigned');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM (SELECT channel_id,start_ms FROM published_epg_show GROUP BY channel_id,start_ms)")[0].n,2,'no duplicate slot');
 assert.equal(decisionOf(w.file).status,'verified');
 const after=await recordOf(w);
 assert.equal(after.fenceCollisions,undefined);assert.notEqual(after.stage,'error');
 await settle(chunk2,2);
 state=(await wf.readWorkflowState(w.env)).record;
 assert.equal(typeof state.lastUsefulProgressAt,'string');assert.equal(state.lastProgress.usefulProgress,true);
 // The same-generation clock survives a recovery or successor start; another programme run starts its own.
 assert.deepEqual([state.lastUsefulProgressAt,state.usefulProgressTrackedSince],[wf.workflowProgressPatch(state,{outcome:{summary:{},usefulProgress:false},pinned:RUN,series:0,chunks:3,meter,tally,chunkKey:'k',ownVersion:{}}).lastUsefulProgressAt,state.usefulProgressTrackedSince]);
 const other=wf.workflowProgressPatch(state,{outcome:{summary:{},usefulProgress:false},pinned:OTHER,series:0,chunks:1,meter,tally,chunkKey:'k',ownVersion:{}});
 assert.equal(other.lastUsefulProgressAt,null,'not carried into a new programme');assert.notEqual(other.usefulProgressTrackedSince,state.usefulProgressTrackedSince);
 // The shared queue classification carries the clock of the same programme run only, and the Monitor judges by it.
 const evidence=(workflow,at=Date.now())=>({observedAt:new Date(at).toISOString(),published:RUN,authority:{state:'open'},unavailable:[],records:{continuation:after,status:null,workflow,lease:null},pause:null});
 const queueNow=wf.discoveryQueueState(evidence(state));
 assert.equal(queueNow.usefulProgressAt,state.lastUsefulProgressAt);assert.equal(queueNow.usefulProgressSince,state.usefulProgressTrackedSince);
 const foreign=wf.discoveryQueueState(evidence({...state,programmeRunId:OTHER}));
 assert.deepEqual([foreign.usefulProgressAt,foreign.usefulProgressSince],[null,null],'another programme run is not read');
 clock.offset=0;
}
const P=await import('../src/domain/monitor-policy.js');
{
 // The incident mechanism through the real chain: a long series of saved zero-work collision/error checkpoints with an owed queue must not clear an open incident; genuine persisted work does.
 published.run=RUN;
 const w=await world({durations:[90,96],decision:null});
 const wf=loadWorkflow(w);
 const meter={statements:0,batches:0},tally={total:0};
 bumpOnStatus(w,1);
 const collided=await wf.runWorkflowChunk(w.env,meter);
 const hour=3600000,now=Date.now();
 // A record written before the change: no useful-work fields. The first new-version chunk saves a zero-work collision checkpoint and starts tracking; that is not recovery of the open incident.
 const stored={schemaVersion:1,programmeRunId:RUN,series:0,instanceId:'inst-0',phase:'running'};
 await wf.writeWorkflowState(w.env,stored,null);
 await wf.settleWorkflowIfOwner(w.env,'inst-0',record=>wf.workflowProgressPatch(record,{outcome:collided,pinned:RUN,series:0,chunks:1,meter,tally,chunkKey:'inst-0:1',ownVersion:{}}));
 const readQueue=async at=>{const wfState=(await wf.readWorkflowState(w.env)).record;return wf.discoveryQueueState({observedAt:new Date(at).toISOString(),published:RUN,authority:{state:'open'},unavailable:[],records:{continuation:(await recordOf(w)),status:(await Authority.routeRead(w.env,'epg/discovery-status.json')).value,workflow:wfState,lease:null},pause:null},at);};
 const queue=await readQueue(now);
 assert.equal(queue.owed,true);assert.equal(collided.usefulProgress,false);
 const open={key:'discovery_stalled',firstSeenAt:new Date(now-4*hour).toISOString(),metrics:{},metricsAt:new Date(now-hour).toISOString()};
 const judged=P.evaluateDiscovery({executor:'workflow',continuation:await recordOf(w),queue,health:null,publishedRunId:RUN,readout:null},now,{open});
 assert.equal(queue.fenceCollisions,1);assert.equal(queue.usefulProgressAt,null);assert.equal(typeof queue.usefulProgressSince,'string');
 assert.deepEqual(judged.issues.map(item=>item.key),['discovery_stalled'],'starting to track on a zero-work collision checkpoint does not recover the incident');assert.equal(judged.facts.recovery,null);assert.equal(judged.issues[0].metrics.held,'progress_unconfirmed');
 // Genuine work: the recovery chunk settles the candidate; the Workflow records it; the incident recovers.
 clock.offset+=31000;
 const worked=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(worked.usefulProgress,true);
 await wf.settleWorkflowIfOwner(w.env,'inst-0',record=>wf.workflowProgressPatch(record,{outcome:worked,pinned:RUN,series:0,chunks:2,meter,tally,chunkKey:'inst-0:2',ownVersion:{}}));
 const queue2=await readQueue(Date.now());
 const recovered=P.evaluateDiscovery({executor:'workflow',continuation:await recordOf(w),queue:queue2,health:null,publishedRunId:RUN,readout:null},Date.now(),{open});
 assert.deepEqual(recovered.issues.map(item=>item.key),[]);assert.equal(recovered.facts.recovery,'queue_empty','the candidate was really settled and the queue is proven empty (the within_policy disposition is covered in tests/monitor-policy.mjs)');
 clock.offset=0;
}
// G. Consecutive refusals back off from 30 s, doubling, capped at the existing five-minute no-progress backoff; there is no count-based hour tier. The obstruction ends right after the twelfth assessment and the real Workflow
// chunk resumes durable work within the cap, with the counter cleared; a repeated hourly collision sequence never waits for an hour boundary.
const readFence=(w,state)=>({...Authority,selectActionableObservations:async(...args)=>{if(state.left>0){state.left--;sql(w.file(),"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");throw fenceError();}return Authority.selectActionableObservations(...args);}});
const hostNow=Date.now;
const withHostClock=async fn=>{Date.now=()=>realNow()+clock.offset;try{return await fn();}finally{Date.now=hostNow;clock.offset=0;}};
await withHostClock(async()=>{
 published.run=RUN;
 const state={left:0},holder={};
 const wrapped={...Authority,selectActionableObservations:async(...args)=>{if(state.left>0){state.left--;sql(holder.file,"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");throw fenceError();}return Authority.selectActionableObservations(...args);}};
 const w=await world({durations:[90,96],decision:null,fillers:400,authority:wrapped});holder.file=w.file;
 const wf=loadWorkflow(w);const meter={statements:0,batches:0};
 const decisions=()=>count(w.file,'discovery_decision');
 assert.equal((await wf.runWorkflowChunk(w.env,meter)).usefulProgress,true);
 const before=decisions();
 state.left=1e9;
 const waits=[];
 for(let attempt=1;attempt<=12;attempt++){
  const out=await wf.runWorkflowChunk(w.env,meter);
  assert.equal(out.summary.fenceRevalidation,true,'attempt '+attempt+': '+JSON.stringify(out.summary).slice(0,200));
  const record=await recordOf(w);
  assert.equal(record.fenceCollisions,attempt);assert.equal(record.stage,'paused');assert.equal(record.reason,'backoff');
  const delay=Date.parse(record.retryAt)-Date.now();
  waits.push(Math.round(delay/1000));
  const plan=wf.workflowPlan({published:RUN,pinned:RUN,record,lease:null,now:Date.now(),chunks:attempt,last:null,uncertainWrites:0,used:0});
  assert.equal(plan.action,'wait');assert.ok(plan.until-Date.now()<=301000,'the Workflow wakes at the backoff, never at an hour boundary: attempt '+attempt+' '+JSON.stringify({until:plan.until-Date.now(),delay,reason:plan.reason,retryAt:record.retryAt,next:record.nextCatchUpAt}));
  clock.offset+=delay+1000;
 }
 const expected=[30,60,120,240,300,300,300,300,300,300,300,300];
 waits.forEach((seconds,index)=>assert.ok(Math.abs(seconds-expected[index])<=2,'wait '+(index+1)+' is '+seconds+' s, expected '+expected[index]+' s: '+waits.join(',')));
 assert.equal(decisions(),before,'nothing persisted by the refused chunks');
 // The obstruction ends just after the last assessment: the next re-evaluation resumes durable work.
 state.left=0;
 const resumed=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(resumed.usefulProgress,true,JSON.stringify(resumed.summary));
 assert.ok(decisions()>before,'durable decisions after budget exhaustion: '+before+' -> '+decisions());
 assert.equal((await recordOf(w)).fenceCollisions,undefined,'cleared by the first useful chunk');
});
// G2. A repeated hourly collision sequence (the night of 26 to 27 Nov): at every hour boundary one refusal, and each time the work resumes within seconds, never at the next boundary.
await withHostClock(async()=>{
 published.run=RUN;
 const state={left:0},holder={};
 const wrapped={...Authority,selectActionableObservations:async(...args)=>{if(state.left>0){state.left--;sql(holder.file,"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");throw fenceError();}return Authority.selectActionableObservations(...args);}};
 const w=await world({durations:[90,96],decision:null,fillers:400,authority:wrapped});holder.file=w.file;
 const wf=loadWorkflow(w);const meter={statements:0,batches:0};
 let last=count(w.file,'discovery_decision');
 for(let hour=1;hour<=3;hour++){
  state.left=1;
  const refused=await wf.runWorkflowChunk(w.env,meter);
  assert.equal(refused.summary.fenceRevalidation,true,'hour '+hour);
  const record=await recordOf(w),delay=Date.parse(record.retryAt)-Date.now();
  assert.ok(delay>0&&delay<=31000,'hour '+hour+': a short wait, not the next boundary: '+delay);
  clock.offset+=delay+1000;
  const resumed=await wf.runWorkflowChunk(w.env,meter);
  assert.equal(resumed.usefulProgress,true,'hour '+hour);
  const now=count(w.file,'discovery_decision');assert.ok(now>last,'hour '+hour+': durable progress '+last+' -> '+now);last=now;
  clock.offset+=3600000-delay;
 }
});
// H. WRITE safety is not wake: a refusal whose blocking fact can still clear (a replaced or expired hop lease, a pointer that is not confirmed as published, a loading transfer) is re-evaluated after a short wait, and once the obstruction
// is gone the real chunk of a fresh hop persists its work before the hour; the refused hop wrote nothing. A positively superseded run keeps the fail-closed error; a held authority refuses the checkpoint itself.
async function setPointerRun(env,phase,run){if(phase===null)await env.BUCKET.delete('epg/published-generation.json');else await env.BUCKET.put('epg/published-generation.json',JSON.stringify({phase,programmeRunId:run}));}
for(const [label,basis,obstruct,repair] of [
 ['lease replaced','lease_lost',file=>sql(file,"UPDATE discovery_lease SET lease_id='other-hop', expires_at="+(Date.now()+30000)+" WHERE id=1"),w=>sql(w.file,"UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1")],
 ['lease expired','lease_lost',file=>sql(file,"UPDATE discovery_lease SET expires_at=1 WHERE id=1"),()=>{}],
 ['pointer not published','pointer_unconfirmed',(file,w)=>setPointer(w.env,'candidate'),w=>setPointer(w.env,'published')],
 ['pointer missing','pointer_unconfirmed',(file,w)=>setPointer(w.env,null),w=>setPointer(w.env,'published')],
 ['loading transfer','authority_loading',file=>sql(file,"UPDATE discovery_transfer SET state='loading'"),w=>sql(w.file,"UPDATE discovery_transfer SET state='idle'")],
]){
 published.run=RUN;
 const w=await world({durations:[90,96],decision:null});
 const wf=loadWorkflow(w);const meter={statements:0,batches:0};
 bumpOnStatus(w,1,file=>obstruct(file,w));
 const refused=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(refused.summary.fenceRevalidation,true,label);assert.equal(refused.summary.fenceBasis,basis,label);assert.equal(refused.usefulProgress,false,label);
 assert.deepEqual([count(w.file,'discovery_decision'),count(w.file,'published_epg_show')],[0,0],label+': the refused hop wrote nothing');
 const record=await recordOf(w);
 assert.equal(record.stage,'paused',label);assert.equal(record.reason,'backoff',label);assert.equal(record.fenceBasis,basis,label);
 const wait=Date.parse(record.retryAt)-Date.now();
 assert.ok(wait>0&&wait<=31000,label+': a short wait, not the hour boundary: '+wait);
 // The obstruction clears: a fresh hop resumes and persists its work before the hour, once, with no duplicate.
 await repair(w);
 clock.offset+=31000;
 const resumed=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(resumed.usefulProgress,true,label+': '+JSON.stringify(resumed.summary).slice(0,300));
 assert.deepEqual([count(w.file,'discovery_decision'),count(w.file,'published_epg_show')],[1,2],label+': durable work after the restoration');
 assert.equal((await recordOf(w)).fenceCollisions,undefined,label);
 clock.offset=0;
}
// A held authority refuses the checkpoint write itself: the genuine fence is kept (the chunk is not recorded as done), nothing is retried behind it.
{
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]})});
 bumpOnStatus(w,1,file=>sql(file,"UPDATE discovery_authority SET cutover='held' WHERE id=1"));
 await assert.rejects(()=>w.advance(),error=>error.code==='discovery_unavailable','a held authority refuses the checkpoint');
 assert.notEqual((await recordOf(w).catch(()=>null))?.reason,'backoff');
}
// A positively superseded run (the pointer names another run as published, or the authority is bound to another run) keeps the fail-closed error with the fact recorded: another chunk of this series would be wrong.
for(const [label,basis,obstruct] of [
 ['pointer names another run','run_superseded',(file,w)=>setPointerRun(w.env,'published','run-other')],
 ['authority bound to another run','other_programme',(file)=>sql(file,"UPDATE discovery_authority SET programme_run_id='run-other' WHERE id=1")],
]){
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]})});
 bumpOnStatus(w,1,file=>obstruct(file,w));
 let out=null,thrown=null;try{out=await w.advance();}catch(e){thrown=e;}
 assert.ok(!out?.fenceRevalidation,label+': never re-evaluated');
 if(out){assert.equal(out.stage,'error',label);assert.equal(out.fenceBasis,basis,label);assert.equal((await recordOf(w)).reason,'discovery_fence',label);assert.equal((await recordOf(w)).fenceBasis,basis,label);}
 else assert.ok(thrown,label+': fail closed');
}
// I. The assessment itself, on the real fixture: the decision follows the authoritative state read back after the refusal, not the completeness of the error's own classification.
{
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]})});
 const lease=(await Authority.acquireLease(w.env,{programmeRunId:RUN})).lease;
 const generation=Number((await Authority.readAuthority(w.env)).generation);
 const refusal=extra=>Object.assign(new Error('discovery_fence'),{code:'discovery_fence',cause:new Error('Runtime error: CHECK constraint failed: ok = 1 (19)'),fenceGeneration:generation-1,...extra});
 const bare=()=>Object.assign(new Error('discovery_fence'),{code:'discovery_fence'});
 const assess=(error,run=RUN,held=lease)=>w.context.assessFenceRefusal(w.env,error,run,held);
 const view=async(error,run,held)=>{const out=await assess(error,run,held);return [out.revalidate,out.cause,out.basis];};
 // Whatever the refusal looks like, a confirmed state needs another chunk; the cause only labels it.
 assert.deepEqual(await view(refusal()),[true,'generation_moved','state_confirmed']);
 assert.deepEqual(await view(refusal({fenceGeneration:generation})),[true,'batch_fence','state_confirmed'],'the counter has not moved past what the fence expected: still re-evaluated, labelled');
 assert.deepEqual(await view(refusal({fenceGeneration:undefined})),[true,'batch_check','state_confirmed'],'a CHECK without the generation');
 assert.deepEqual(await view(bare()),[true,'read_or_direct','state_confirmed'],'no cause at all (a read-side compare, a direct refusal, a partial diagnostic)');
 // A fact that can still clear is re-evaluated too; it is named, never confused with a superseded run.
 sql(w.file,"UPDATE discovery_transfer SET state='loading'");
 assert.deepEqual(await view(refusal()),[true,'generation_moved','authority_loading']);
 sql(w.file,"UPDATE discovery_transfer SET state='idle'");
 sql(w.file,"UPDATE discovery_lease SET lease_id='other-hop' WHERE id=1");
 assert.deepEqual(await view(bare()),[true,'read_or_direct','lease_lost'],'the hop lease is gone: the old hop writes nothing, a fresh hop may resume');
 sql(w.file,"UPDATE discovery_lease SET lease_id='"+lease.id+"', expires_at=1 WHERE id=1");
 assert.deepEqual(await view(bare()),[true,'read_or_direct','lease_lost'],'the hop lease expired');
 sql(w.file,"UPDATE discovery_lease SET expires_at="+(Date.now()+60000)+" WHERE id=1");
 await setPointer(w.env,'candidate');
 assert.deepEqual(await view(bare()),[true,'read_or_direct','pointer_unconfirmed']);
 await setPointer(w.env,null);
 assert.deepEqual(await view(bare()),[true,'read_or_direct','pointer_unconfirmed'],'a missing pointer is unconfirmed, not superseded');
 await setPointer(w.env,'published');
 // Temporarily incomplete readback is re-evaluated later, with its own basis.
 const throwing={...w.env,BUCKET:{get:async()=>{throw new Error('R2 unavailable');}}};
 assert.deepEqual(await w.context.assessFenceRefusal(throwing,bare(),RUN,lease).then(out=>[out.revalidate,out.basis]),[true,'state_unreadable']);
 // Only a positively superseded run needs no further chunk of this series.
 assert.deepEqual(await view(bare(),'run-other'),[false,'read_or_direct','run_superseded'],'the pointer names another run as published');
 sql(w.file,"UPDATE discovery_authority SET programme_run_id='run-other'");
 assert.deepEqual(await view(bare()),[false,'read_or_direct','other_programme'],'the authority moved to another run');
 // The assessment is read-only: it never extends the lease (no renewal, no write).
 const expiry=()=>sql(w.file,"SELECT expires_at FROM discovery_lease WHERE id=1")[0].expires_at;
 sql(w.file,"UPDATE discovery_authority SET programme_run_id='"+RUN+"'");
 const before=expiry();await view(refusal());assert.equal(expiry(),before,'the lease row is untouched by the assessment');
}
// M. A refusal AFTER durable effects (the final status write of a chunk whose decisions and assignments are already committed). The existing mechanism is enough and is shown, not rebuilt: decisions and slot assignments are idempotent per
// key, the refused chunk's real counts travel into the re-evaluation checkpoint so the report counts them once, and the retry neither loses nor repeats them. A replay of the same checkpoint adds nothing.
{
 published.run=RUN;
 const w=await world({durations:[90,96],decision:verified({anchor:[90]}),fillers:400});
 const seeded=1;// the verified decision seeded before the chunk: its replay assigns the slots first, the fillers are the candidates
 const wf=loadWorkflow(w);const meter={statements:0,batches:0},tally={total:0};
 const decisions=()=>count(w.file,'discovery_decision'),shows=()=>count(w.file,'published_epg_show');
 w.hook.left=1;w.hook.fn=(statements,file)=>{if(w.hook.left>0&&statusBatch(statements)&&count(file,'discovery_decision')>seeded){w.hook.left--;sql(file,"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");}};
 const settle=async(outcome,chunks)=>wf.settleWorkflowIfOwner(w.env,'inst-0',record=>wf.workflowProgressPatch(record,{outcome,pinned:RUN,series:0,chunks,meter,tally,chunkKey:'inst-0:'+chunks,ownVersion:{}}));
 const refused=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(refused.summary.fenceRevalidation,true,JSON.stringify(refused.summary).slice(0,300));
 const durable=decisions(),slotsDurable=shows();
 assert.ok(durable>0,'the decisions of the refused chunk are already durable: '+durable);
 assert.equal(slotsDurable,1,'and so is its slot assignment (the replay of the verified decision, anchored on one airing): '+slotsDurable);
 assert.ok(refused.summary.checked>0&&refused.usefulProgress===true,'the real work is reported, not zero: '+refused.summary.checked);
 const record=await recordOf(w);
 assert.equal(record.stage,'paused');assert.equal(record.reason,'backoff');
 const wait=Date.parse(record.retryAt)-Date.now();assert.ok(wait>0&&wait<=31000,'a short wait: '+wait);
 await settle(refused,1);await settle(refused,1);
 let report=(await wf.readWorkflowState(w.env)).record.report;
 assert.equal(report.chunks,1,'a replayed checkpoint is counted once');assert.equal(report.checked,refused.summary.checked,'the report holds the refused chunk\'s real work once');
 clock.offset+=31000;
 const retried=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(retried.usefulProgress,true);
 await settle(retried,2);
 report=(await wf.readWorkflowState(w.env)).record.report;
 assert.equal(decisions(),durable+retried.summary.checked,'the retry adds only new decisions: none lost, none repeated');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM (SELECT observation_key FROM discovery_decision GROUP BY observation_key)")[0].n,decisions(),'no duplicate decision');
 assert.equal(report.checked,refused.summary.checked+retried.summary.checked,'the report neither loses nor repeats a contribution');
 assert.equal(report.checked,decisions()-seeded,'and equals the durable decisions made by the chunks');
 assert.equal(shows(),slotsDurable,'the retry neither loses nor repeats a slot assignment');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM (SELECT channel_id,start_ms FROM published_epg_show GROUP BY channel_id,start_ms)")[0].n,shows(),'no duplicate slot');
 clock.offset=0;
}
// N. An UNKNOWN acknowledgement: a batch COMMITS and the client then loses the answer (a network error after the commit). This is a typed `discovery_unavailable`, not a fence, and the existing contracts are shown, not rebuilt.
// N1, the decision batch: the chunk's own per-key reconciliation (the readback of the committed state, the idempotent write) absorbs it: every committed decision is counted exactly once, none is lost or repeated.
// N2, the final checkpoint after durable decisions: the fail-closed contract: the chunk is recorded as an error (no false progress) and waits for its gate; the next chunk's readback continues, with unique decisions and slots.
for(const [label,pattern] of [['N1 decision batch',/^\s*(INSERT|UPDATE|DELETE)\b[^;]*discovery_decision/i],['N2 final checkpoint',/^\s*(INSERT|UPDATE|DELETE)\b[^;]*discovery_checkpoint/i]]){
 await withHostClock(async()=>{
  published.run=RUN;
  const w=await world({durations:[90,96],decision:null,fillers:400});
  const wf=loadWorkflow(w);const meter={statements:0,batches:0},tally={total:0};
  const decisions=()=>count(w.file,'discovery_decision'),shows=()=>count(w.file,'published_epg_show');
  const real=w.env.DB;let armed=1;
  w.env.DB={...real,batch:async statements=>{
   const result=await real.batch(statements);
   if(armed>0&&statements.some(item=>pattern.test(item.text))&&(label.startsWith('N1')||decisions()>0)){armed--;throw new Error('network connection lost');}
   return result;
  }};
  const settle=async(outcome,chunks)=>wf.settleWorkflowIfOwner(w.env,'inst-0',record=>wf.workflowProgressPatch(record,{outcome,pinned:RUN,series:0,chunks,meter,tally,chunkKey:'inst-0:'+chunks,ownVersion:{}}));
  const first=await wf.runWorkflowChunk(w.env,meter);
  assert.equal(armed,0,label+': the acknowledgement was lost');
  const committed=decisions();
  assert.ok(committed>0,label+': the batch committed although its acknowledgement was lost: '+committed);
  if(label.startsWith('N1')){
   assert.equal(first.summary.error,null,'reconciled inside the chunk');assert.equal(first.usefulProgress,true);
   assert.equal(first.summary.checked,committed,'each committed decision is counted exactly once: none lost, none repeated');
  }else{
   assert.equal(first.usefulProgress,false,'an unconfirmed chunk is never reported as progress');
   const record=await recordOf(w);
   assert.equal(record.stage,'paused',label);assert.equal(record.reason,'backoff',label);
   assert.equal(record.availabilityBasis,'state_confirmed',label);
   assert.notEqual(record.fenceRevalidation,true,'not relabelled as a fence');
   const wait=Date.parse(record.retryAt)-Date.now();
   assert.ok(wait>0&&wait<=31000,label+': reconcile on the next chunk after a short wait, not the hour: '+wait);
   clock.offset+=wait+1000;
  }
  await settle(first,1);
  const next=await wf.runWorkflowChunk(w.env,meter);
  assert.equal(next.usefulProgress,true,label+': '+JSON.stringify(next.summary).slice(0,300));
  assert.ok(decisions()>committed,label+': the queue moved on: '+committed+' -> '+decisions());
  assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM (SELECT observation_key FROM discovery_decision GROUP BY observation_key)")[0].n,decisions(),label+': no duplicate decision');
  assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM (SELECT channel_id,start_ms FROM published_epg_show GROUP BY channel_id,start_ms)")[0].n,shows(),label+': no duplicate slot');
  await settle(next,2);
  const report=(await wf.readWorkflowState(w.env)).record.report;
  assert.ok(report.checked<=decisions(),label+': the report never exceeds the durable decisions');
  if(label.startsWith('N1'))assert.equal(report.checked,decisions(),'N1: the report equals the durable decisions');
  else assert.equal(report.checked,next.summary.checked,'N2: only confirmed work is reported (the unconfirmed chunk\'s committed decisions show in the queue counts: a known undercount of the hourly breakdown, never a double count)');
 });
}
// AIR-722. A typed discovery_unavailable with an incomplete diagnostic (checked=0, no failedAt) is the 29 Nov 2026 hour idle:
// the chunk is saved as stage=error and the Workflow waits for the next hour. The same assessment and backoff as a fence
// resume useful work once the transient cause is gone, without a second retry loop and without calling the refusal a fence.
// A run the pointer names as another publication stays fail-closed. Repeated refusals stay on the capped backoff.
await withHostClock(async()=>{
 published.run=RUN;
 const unavailable=()=>Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable'});
 const state={left:0},holder={};
 const wrapped={...Authority,selectActionableObservations:async(...args)=>{if(state.left>0){state.left--;throw unavailable();}return Authority.selectActionableObservations(...args);}};
 const w=await world({durations:[90,96],decision:null,fillers:400,authority:wrapped});holder.file=w.file;
 const wf=loadWorkflow(w);const meter={statements:0,batches:0};
 const decisions=()=>count(w.file,'discovery_decision');
 const productive=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(productive.usefulProgress,true);
 const shows=()=>count(w.file,'published_epg_show');
 await wf.writeWorkflowState(w.env,{schemaVersion:1,programmeRunId:RUN,series:0,instanceId:'inst-0',phase:'running'},null);
 await wf.settleWorkflowIfOwner(w.env,'inst-0',record=>wf.workflowProgressPatch(record,{outcome:productive,pinned:RUN,series:0,chunks:1,meter,tally:{total:0},chunkKey:'inst-0:1',ownVersion:{}}));
 const before=decisions(),slotsBefore=shows();
 clock.offset+=3*3600000;
 state.left=1;
 const refused=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(refused.summary.error,null);assert.equal(refused.summary.availabilityRevalidation,true);assert.equal(refused.summary.fenceRevalidation,undefined);
 assert.equal(refused.summary.checked,0);assert.equal(refused.usefulProgress,false);
 const record=await recordOf(w);
 assert.equal(record.stage,'paused');assert.equal(record.reason,'backoff');assert.equal(record.availabilityCollisions,1);assert.equal(record.availabilityBasis,'state_confirmed');
 const wait=Date.parse(record.retryAt)-Date.now();
 assert.ok(wait>0&&wait<=31000,'short wait: '+wait);
 const plan=wf.workflowPlan({published:RUN,pinned:RUN,record,lease:null,now:Date.now(),chunks:2,last:{programmeRunId:RUN,remaining:40},uncertainWrites:0,used:0});
 assert.equal(plan.action,'wait');assert.equal(plan.reason,'backoff');assert.ok(plan.until-Date.now()<=31000);
 assert.equal(decisions(),before,'the refused chunk wrote no decision');
 assert.equal(shows(),slotsBefore,'the refused chunk wrote no slot');
 const readQueue=async at=>{const wfState=(await wf.readWorkflowState(w.env)).record;return wf.discoveryQueueState({observedAt:new Date(at).toISOString(),published:RUN,authority:{state:'open'},unavailable:[],records:{continuation:await recordOf(w),status:(await Authority.routeRead(w.env,'epg/discovery-status.json')).value,workflow:wfState,lease:null},pause:null},at);};
 const judgedAt=Date.now();
 const queue=await readQueue(judgedAt);
 assert.equal(queue.availabilityCollisions,1,'the persisted count reaches the queue the monitor reads');
 assert.ok(Date.parse(queue.allowedAt)>judgedAt,'the retry gate is still in the future');
 const fresh=P.evaluateDiscovery({executor:'workflow',continuation:await recordOf(w),queue,health:null,publishedRunId:RUN,readout:null},judgedAt,null);
 assert.deepEqual(fresh.issues.map(item=>item.key),['discovery_stalled'],'a zero-work unavailable loop is not hidden by its future gate');
 const open={key:'discovery_stalled',firstSeenAt:new Date(judgedAt-4*3600000).toISOString(),metrics:{lastProgressAt:new Date(judgedAt-4*3600000).toISOString()},metricsAt:new Date(judgedAt-3600000).toISOString()};
 const held=P.evaluateDiscovery({executor:'workflow',continuation:await recordOf(w),queue,health:null,publishedRunId:RUN,readout:null},judgedAt,{open});
 assert.deepEqual(held.issues.map(item=>item.key),['discovery_stalled']);assert.equal(held.facts.recovery,null,'a fresh backoff checkpoint is not recovery');
 const cooldown=P.evaluateDiscovery({executor:'workflow',continuation:await recordOf(w),queue:{...queue,availabilityCollisions:null,fenceCollisions:null,state:'backlog',reason:'backoff'},health:null,publishedRunId:RUN,readout:null},judgedAt,null);
 assert.equal(cooldown.state,'waiting');assert.deepEqual(cooldown.issues.map(item=>item.key),[],'a cooldown without a collision count keeps its gate');
 const paused=P.evaluateDiscovery({executor:'workflow',continuation:await recordOf(w),queue:{state:'paused',reason:'epg_priority',owed:true,eligible:false},health:null,publishedRunId:RUN,readout:null},judgedAt,{open});
 assert.equal(paused.facts.recovery,'epg_priority');
 state.left=0;
 clock.offset+=wait+1000;
 const resumed=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(resumed.usefulProgress,true,JSON.stringify(resumed.summary).slice(0,240));
 assert.ok(decisions()>before,'the queue moved before the next hour');
 assert.equal((await recordOf(w)).availabilityCollisions,undefined);
 await wf.settleWorkflowIfOwner(w.env,'inst-0',record=>wf.workflowProgressPatch(record,{outcome:resumed,pinned:RUN,series:0,chunks:2,meter,tally:{total:0},chunkKey:'inst-0:2',ownVersion:{}}));
 const recovered=P.evaluateDiscovery({executor:'workflow',continuation:await recordOf(w),queue:await readQueue(Date.now()),health:null,publishedRunId:RUN,readout:null},Date.now(),{open});
 assert.equal(recovered.facts.recovery!=null,true,'newer durable progress recovers the incident: '+(recovered.facts.recovery||recovered.issues.map(item=>item.key).join(',')));
 // A persistent transient refusal doubles up to the five-minute cap and never becomes the hour by attempt count.
 state.left=1e9;
 const frozen=decisions();
 const waits=[];
 for(let attempt=1;attempt<=6;attempt++){
  const out=await wf.runWorkflowChunk(w.env,meter);
  assert.equal(out.usefulProgress,false);assert.equal(out.summary.availabilityRevalidation,true);
  const saved=await recordOf(w);
  const delay=Date.parse(saved.retryAt)-Date.now();
  waits.push(Math.round(delay/1000));
  assert.ok(delay<=301000&&delay>=29000);
  clock.offset+=delay+500;
 }
 assert.deepEqual(waits.slice(0,5),[30,60,120,240,300]);
 assert.equal(decisions(),frozen,'the refused chunks wrote no further decision');
 const stable=frozen;
 state.left=0;
 const after=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(after.usefulProgress,true);
 assert.ok(decisions()>=stable);
});
await withHostClock(async()=>{
 published.run=RUN;
 const unavailable=()=>Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable'});
 const holder={};
 const wrapped={...Authority,selectActionableObservations:async()=>{await setPointerRun(holder.env,'published','run-other');throw unavailable();}};
 const w=await world({durations:[90,96],decision:null,authority:wrapped});holder.env=w.env;
 const wf=loadWorkflow(w);
 const decisions=()=>count(w.file,'discovery_decision'),shows=()=>count(w.file,'published_epg_show');
 const before=[decisions(),shows()];
 const out=await w.advance();
 assert.equal(out.availabilityRevalidation,undefined);
 assert.equal(out.stage,'error');assert.equal(out.availabilityBasis,'run_superseded');
 const closed=await recordOf(w);
 assert.equal(closed.stage,'error');assert.equal(closed.reason,'discovery_unavailable');assert.equal(closed.availabilityBasis,'run_superseded');
 assert.equal(closed.retryAt,null);
 assert.deepEqual([decisions(),shows()],before,'a superseded run writes nothing');
 const plan=wf.workflowPlan({published:'run-other',pinned:RUN,record:closed,lease:null,now:Date.now(),chunks:1,last:null,uncertainWrites:0,used:0});
 assert.equal(plan.action,'stop');assert.equal(plan.reason,'stale_generation');
});
// Incomplete readback, a lost hop lease and a held cutover (the authority read throws, so the assessment records state_unreadable) stay on the short backoff and write nothing. Each clears, and the next chunk persists work once.
for(const [label,basis,beforeThrow,repair] of [
 ['unreadable pointer','state_unreadable',h=>{const get=h.env.BUCKET.get.bind(h.env.BUCKET);h.savedGet=get;h.throws=1;h.env.BUCKET.get=async key=>{if(key==='epg/published-generation.json'&&h.throws>0){h.throws--;throw new Error('R2 unavailable');}return get(key);};},h=>{h.env.BUCKET.get=h.savedGet;}],
 ['lease lost','lease_lost',h=>{sql(h.file,"UPDATE discovery_lease SET lease_id='other-hop', expires_at="+(Date.now()+60000)+" WHERE id=1");},h=>{sql(h.file,"UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1");}],
]){
 await withHostClock(async()=>{
  published.run=RUN;
  const unavailable=()=>Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable'});
  const state={left:0},holder={};
  const wrapped={...Authority,selectActionableObservations:async(...args)=>{if(state.left>0){state.left--;await beforeThrow(holder);throw unavailable();}return Authority.selectActionableObservations(...args);}};
  const w=await world({durations:[90,96],decision:null,fillers:80,authority:wrapped});holder.w=w;holder.file=w.file;holder.env=w.env;
  const wf=loadWorkflow(w);const meter={statements:0,batches:0};
  const decisions=()=>count(w.file,'discovery_decision'),shows=()=>count(w.file,'published_epg_show');
  assert.equal((await wf.runWorkflowChunk(w.env,meter)).usefulProgress,true,label);
  const before=decisions(),slots=shows();
  state.left=1;
  const refused=await wf.runWorkflowChunk(w.env,meter);
  assert.equal(refused.threw,false,label+' threw '+JSON.stringify(refused).slice(0,400));
  assert.equal(refused.summary.availabilityRevalidation,true,label+' '+JSON.stringify(refused.summary).slice(0,220));
  assert.equal(refused.usefulProgress,false,label);
  const record=await recordOf(w);
  assert.equal(record.stage,'paused',label);assert.equal(record.reason,'backoff',label);
  assert.equal(record.availabilityBasis,basis,label);
  const wait=Date.parse(record.retryAt)-Date.now();
  assert.ok(wait>0&&wait<=31000,label+': '+wait);
  assert.deepEqual([decisions(),shows()],[before,slots],label+': no write behind the refusal');
  await repair(holder);
  state.left=0;
  clock.offset+=wait+1000;
  const resumed=await wf.runWorkflowChunk(w.env,meter);
  assert.equal(resumed.usefulProgress,true,label);
  assert.ok(decisions()>=before,label);
  assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM (SELECT observation_key FROM discovery_decision GROUP BY observation_key)")[0].n,decisions(),label+': no duplicate decision');
 });
}
// A held cutover refuses the checkpoint write itself. The step throws, nothing new is stored, and after the cutover is open again the next chunk persists work once.
await withHostClock(async()=>{
 published.run=RUN;
 const unavailable=()=>Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable'});
 const state={left:0},holder={};
 const wrapped={...Authority,selectActionableObservations:async(...args)=>{if(state.left>0){state.left--;sql(holder.file,"UPDATE discovery_authority SET cutover='held' WHERE id=1");throw unavailable();}return Authority.selectActionableObservations(...args);}};
 const w=await world({durations:[90,96],decision:null,fillers:40,authority:wrapped});holder.file=w.file;
 const wf=loadWorkflow(w);const meter={statements:0,batches:0};
 const decisions=()=>count(w.file,'discovery_decision');
 assert.equal((await wf.runWorkflowChunk(w.env,meter)).usefulProgress,true);
 const before=decisions();
 state.left=1;
 const refused=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(refused.threw,true);assert.equal(refused.saved,false);assert.equal(refused.error,'discovery_unavailable');
 assert.equal(decisions(),before,'no write behind the held cutover');
 sql(w.file,"UPDATE discovery_authority SET cutover='open' WHERE id=1");
 sql(w.file,"UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1");
 const left=await recordOf(w);
 assert.equal(left.stage,'running','the hop opened and the checkpoint write did not land');
 assert.notEqual(left.reason,'backoff');
 const resumed=await wf.runWorkflowChunk(w.env,meter);
 assert.equal(resumed.usefulProgress,true);
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM (SELECT observation_key FROM discovery_decision GROUP BY observation_key)")[0].n,decisions(),'no duplicate decision');
});
// A checkpoint write that throws before it commits is not saved as a backoff. The chunk's own decisions stay, and the next chunk does not repeat them.
await withHostClock(async()=>{
 published.run=RUN;
 const w=await world({durations:[90,96],decision:null,fillers:30});
 const real=w.env.DB;let armed=1;
 w.env.DB={...real,batch:async statements=>{
  if(armed>0&&statements.some(item=>/discovery_continuation/.test(item.text))){armed--;throw Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable'});}
  return real.batch(statements);
 }};
 const before=count(w.file,'discovery_decision');
 await assert.rejects(()=>w.advance(),error=>error.code==='discovery_unavailable');
 assert.equal(armed,0,'the checkpoint write was refused');
 const record=await recordOf(w);
 assert.notEqual(record?.reason,'backoff','an uncommitted checkpoint is not a short retry record');
 const committed=count(w.file,'discovery_decision');
 assert.ok(committed>=before);
 w.env.DB=real;
 const next=await w.advance();
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM (SELECT observation_key FROM discovery_decision GROUP BY observation_key)")[0].n,count(w.file,'discovery_decision'));
 assert.ok(count(w.file,'discovery_decision')>=committed);
 assert.notEqual(next.stage,'error');
});
console.log('discovery fence collision ok');
