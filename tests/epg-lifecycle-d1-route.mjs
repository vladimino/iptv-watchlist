import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 (review of PR 1434, P1.2): the EPG/Watchlist run LIFECYCLE decisions follow the ONE Events authority, not only the flush. The REAL Worker functions (`watchlistEventOwed`, `watchlistEventStored`,
// `prepareEpgCompletion`, `flushRemovalHandover`, `bootstrapEvents`, the orchestration `journalOwed` seam) run over the REAL migrations, the REAL run-record adapter, the REAL EPG checkpoint and the REAL
// shared publisher. The bucket THROWS on any `events/` key: a single R2 journal get, head, list, put or delete after the switch fails the test.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import * as V from '../src/run-record-event-visibility-d1.js';
import * as Ref from '../src/event-reference-d1.js';
import * as Store from '../src/event-record-store.js';
import * as Checkpoint from '../src/epg-checkpoint-d1.js';
import * as Authority from '../src/event-authority.js';
import {scoped} from '../scripts/bundle-scope.mjs';

const context=loadWorker();
const build=(name,...args)=>{context.__args=args;return JSON.parse(JSON.stringify(vm.runInContext(`${name}(...__args)`,context)));};
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const COMPLETED='2026-12-09T10:00:00.000Z';
const report=(updatedAt=COMPLETED)=>({updatedAt,films:[{id:'f1',shows:[{start:Date.parse(updatedAt)-3600000}]},{id:'f2',shows:[{start:Date.parse(updatedAt)+3600000}]}],stats:{uniqueFilms:2,scanned:10}});
const film=(i,extra={})=>({id:'lb'+i,title:'Фильм '+i,year:1990+(i%30),...extra});
const epgEvent=(runId='run-1',at=COMPLETED)=>({...build('epgEvent',report(at),runId+'-epg'),at});
const watchlistEvent=({added=[film(1)],removed=[film(2),film(3)],runId='run-1',at=COMPLETED}={})=>build('watchlistEvent',{films:[...removed,film(9)]},{updatedAt:at,films:[...added,film(9)]},{films:[]},{films:[]},runId+'-watchlist');
const completeRun=(over={})=>({runId:'run-1',stage:'complete',completedAt:COMPLETED,updatedAt:COMPLETED,epgEventPending:{...epgEvent(),pub:2},events:[epgEvent(),watchlistEvent()],watchlistEventFixed:true,...over});
const AT_KEY=event=>Store.legacyKeyOf(event.id,event.at);

const T0='2026-11-20T10:00:00.000Z',NOW=Date.parse(T0);
const LEASE="INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('mode','{\"schemaVersion\":1,\"mode\":\"cloudflare\",\"target\":null,\"epoch\":1,\"drain\":null}',1,'"+T0+"');INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('lease','{\"holder\":\"h1\",\"kind\":\"executor\",\"modeRevision\":1,\"released\":false,\"expiresAt\":\"2026-11-20T10:05:00.000Z\"}',1,'"+T0+"');";
const ctx=(extra={})=>({step:{holder:'h1',modeRevision:1},fence:{revision:1},leaseBound:new Date(NOW+15000).toISOString(),now:NOW,...extra});
// A scratch D1 with the REAL migrations, the Events authority at d1 (or r2) and the EPG checkpoint authority at d1 with a live step lease.
function world({events='d1',file:given=null}={}){
 const file=given||migrated();
 if(events==='d1')switchEventsToD1(file);
 sql(file,"UPDATE epg_checkpoint_authority SET mode='d1',generation=1 WHERE id=1");
 for(const statement of LEASE.split(';').filter(Boolean))sql(file,statement);
 const hooks={afterBatch:null,beforeBatch:null};
 const real=d1Standin(file);
 const db=new Proxy(real,{get(target,key){
  if(key==='batch')return async list=>{
   if(hooks.beforeBatch&&list.some(item=>/UPDATE epg_checkpoint_run/.test(item.text||''))){const fire=hooks.beforeBatch;hooks.beforeBatch=null;fire();}
   const out=await target.batch(list);
   if(hooks.afterBatch&&list.some(item=>/UPDATE epg_checkpoint_run/.test(item.text||''))){const fire=hooks.afterBatch;hooks.afterBatch=null;fire();}
   return out;};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 return {file,env:{DB:db},hooks};
}
const rows=file=>sql(file,'SELECT seq,id,type,occurred_at,rev,gen,child_count FROM event_record ORDER BY seq');
// A REAL completed checkpoint run (createRun, completeRun, loadRun) carrying the frozen witness.
async function completed(w,{runId='run-1',marks=true,events=null,extra={}}={}){
 const made={runId,startedAt:T0,runKey:'2026-11-20',updatedAt:T0,stage:'metadata',watchlist:[{id:'f0',title:'F',peopleVersion:1,metadata:{}}],pending:[],cursor:0,remaining:0,pages:1,failures:[]};
 let out=await Checkpoint.createRun(w.env.DB,made,{...ctx(),attempt:{id:'a1',startedAt:T0}});assert.equal(out.ok,true,JSON.stringify(out));
 const loaded=(await Checkpoint.loadRun(w.env.DB)).run;
 delete loaded.watchlist;
 Object.assign(loaded,{stage:'complete',completedAt:COMPLETED,events:events||[epgEvent(runId),watchlistEvent({runId})],watchlistEventFixed:true,...(marks?{epgEventPending:{...epgEvent(runId),pub:2},watchlistEventPending:true}:{}),...extra});
 out=await Checkpoint.completeRun(w.env.DB,loaded,{...ctx(),queueAttempted:true});assert.equal(out.ok,true,JSON.stringify(out));
 return (await Checkpoint.loadRun(w.env.DB)).run;
}
const saveWith=w=>(run,compose)=>Checkpoint.saveRun(w.env.DB,run,{...ctx({now:NOW+1000}),compose});
const stored=async w=>(await Checkpoint.loadRun(w.env.DB)).run;
const revisionOf=file=>Number(sql(file,'SELECT revision FROM epg_checkpoint_run')[0].revision);
Object.assign(context,{EventAuthority:Authority,RunRecordEventVisibilityD1:V,EventReferenceD1:Ref});
const journalTouches=[];
const bucket=()=>{
 const trap=async key=>{if(String(key).startsWith('events/')){journalTouches.push(String(key));throw new Error('R2 journal access: '+key);}return null;};
 return {get:trap,head:trap,put:trap,delete:trap,async list(options){if(String(options?.prefix||'').startsWith('events/')){journalTouches.push('list:'+options.prefix);throw new Error('R2 journal list');}return {objects:[],truncated:false};}};
};
const envOf=w=>({...w.env,BUCKET:bucket()});
const run=(name,env,...args)=>{context.__args=[env,...args];return vm.runInContext(`${name}(...__args)`,context);};
const plainOf=value=>JSON.parse(JSON.stringify(value));

// ---- 1. d1: an unpublished Event is owed; after the D1 publication it is NOT owed, stored, and its removal reference is ready -------------------
{
 const w=world();const env=envOf(w);
 const frozen=await completed(w,{marks:false});
 assert.equal(await run('watchlistEventOwed',env,frozen),true,'a fixed Event with no D1 row is owed');
 assert.equal(await run('watchlistEventStored',env,frozen),false);
 const published=await V.flushWatchlistRunEventD1(w.env,frozen,{saveWith:saveWith(w)});
 assert.ok(['acknowledged','none','visible'].includes(published.outcome),JSON.stringify(published));
 const after=await stored(w);
 assert.equal(await run('watchlistEventOwed',env,after),false,'a D1-only Event is NOT owed forever (the regression the review found)');
 assert.equal(await run('watchlistEventStored',env,after),true,'the removal handover may proceed');
 // The removal handover resolves the reference through the D1 reader, never an R2 get.
 const event=after.events.find(item=>item.type==='watchlist');
 const item={ref:{eventKey:Store.legacyKeyOf(event.id,event.at),sourceRunId:after.runId,at:event.at},films:[{id:'lb2'}]};
 after.removalRefs=[item];
 const handed=await run('flushRemovalHandover',env,after);
 assert.equal(handed,true,'a reference to a D1-visible Event is ready');
 assert.deepEqual(plainOf(journalTouches),[],'no R2 journal access in the whole lifecycle on d1');
}
// ---- 2. d1: the bootstrap writer is retired and touches no R2 object --------------------------------------------------------------------------------
{
 const w=world();const env=envOf(w);
 assert.equal(await run('bootstrapEvents',env),'retired');assert.deepEqual(plainOf(journalTouches),[]);
}
// ---- 3. an unreadable marker fails closed everywhere: owed stays owed, nothing is handed over, completion refuses ------------------------------------------
{
 const w=world();const env=envOf(w);
 const frozen=await completed(w,{marks:false});
 await V.flushWatchlistRunEventD1(w.env,frozen,{saveWith:saveWith(w)});
 const after=await stored(w);
 sql(w.file,'DROP TRIGGER event_authority_one_way;');
 assert.equal(await run('watchlistEventOwed',env,after),true,'an unreadable marker never reads as delivered');
 after.removalRefs=[{ref:{eventKey:'events/pub/x.json',sourceRunId:'r',at:COMPLETED},films:[{id:'lb2'}]}];
 assert.equal(await run('flushRemovalHandover',env,after),false);
 const refusal=await run('eventDelivered',env,after.events.find(i=>i.type==='watchlist')).then(()=>null,error=>error.code);
 assert.equal(refusal,'event_publication_unavailable');
 const boot=await run('bootstrapEvents',env).then(()=>null,error=>error.code);assert.equal(boot,'event_publication_unavailable');
 assert.deepEqual(plainOf(journalTouches),[],'a degraded marker reads no journal either');
}
// ---- 3b. P1.2a: prepareEpgCompletion proves delivery ONLY from an exactly visible record --------------------------------------------------------------
{
 const baseRun=()=>({runId:'run-1',stage:'complete',events:[epgEvent()]});
 const prepare=async(env,runObj)=>{context.__env=env;context.__run=runObj;context.__report=report();return vm.runInContext('prepareEpgCompletion(__env,__run,__report)',context);};
 // missing: not delivered, so the completion is stamped and the witness is parked
 {const w=world();const runObj=baseRun();await prepare(envOf(w),runObj);assert.ok(runObj.completedAt,'missing: completion stamped');assert.ok(runObj.epgEventPending,'missing: pending witness kept');}
 // visible: delivered, so nothing is re-stamped
 {const w=world();await V.publishRunRecordEvent?.(w.env,epgEvent());const probe=await V.runRecordEventState(w.env,epgEvent());
  if(probe.state==='missing'){await Store.publishEvent(w.env,V.runRecordEventInput(epgEvent()));}
  const runObj=baseRun();await prepare(envOf(w),runObj);assert.equal(runObj.epgEventPending,undefined,'visible: no second event');}
 // conflict / corrupt: a typed failure blocks the completion and leaves the witness untouched
 {const w=world();await Store.publishEvent(w.env,V.runRecordEventInput(epgEvent()));
  sql(w.file,"DROP TRIGGER IF EXISTS event_record_update_guard;");
  sql(w.file,"UPDATE event_record SET details='{\"tampered\":true}' WHERE id='run-1-epg'");
  const runObj=baseRun();const failure=await code(prepare(envOf(w),runObj));
  assert.ok(failure,'a conflicting or corrupt record is a typed failure, never "delivered"');
  assert.equal(runObj.completedAt,undefined,'the completion is not stamped over an invalid record');assert.equal(runObj.epgEventPending,undefined);}
}
// ---- 4. r2: the legacy lifecycle is unchanged (the journal IS read) ------------------------------------------------------------------------------------
{
 const w=world({events:'r2'});
 const reads=[];
 const env={...w.env,BUCKET:{async get(key){reads.push(key);return null;},async head(key){reads.push(key);return null;},async put(){},async list(){return {objects:[],truncated:false};}}};
 const frozen=await completed(w,{marks:false});
 assert.equal(await run('watchlistEventOwed',env,frozen),true,'legacy: no journal object means owed');
 assert.ok(reads.some(key=>key.startsWith('events/')),'the legacy route still proves delivery in the R2 journal');
}
// ---- 5. the REAL beginSync over the real checkpoint (P1.2a): an owed Event keeps the finished run, a delivered one lets a new run start --------------------------------
{
 const w=world();
 const frozen=await completed(w);
 const env={...envOf(w),epgStep:{holder:'h1',modeRevision:1},epgFence:{revision:1}};
 Object.assign(context,{
  getHTML:async()=>'<html></html>',parseWatchlist:()=>({total:1,films:[{id:'lb1',title:'A'}],next:null}),
  sourceConfig:()=>({watchlist:'https://letterboxd.example/u/watchlist/',letterboxdUsername:'u'}),
  requirePausePresence:async()=>false,sealedPublishAvailable:async()=>false,ratingsGate:async()=>({active:false}),
 });
 vm.runInContext("globalThis.MetadataCache=globalThis.MetadataCache||{loadMetadataWorkingSet:async()=>({records:{}}),mergeWatchlistFilm:(film,cached)=>({...film,...(cached||{})}),metadataPending:()=>true};",context);
 // owed (pending marks, nothing visible): beginSync returns the SAME run, never starts a new one over an undelivered Event
 // ONE module instance, as in the bundle: the checkpoint base registry is identity-keyed, so the Worker and the adapter must share it.
 context.EpgCheckpointD1=Checkpoint;vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy'),context);
 const owed=await run('beginSync',env);
 assert.equal(owed.runId,frozen.runId,'an owed Event keeps its finished run');assert.equal(owed.stage,'complete');
 assert.equal(count(w.file,'event_record'),0,'beginSync itself publishes nothing');
 // delivered through the real checkpoint save: the same call no longer holds the run
 const flushed=await V.flushRunRecordEventsD1(w.env,await stored(w),{saveWith:saveWith(w)});
 assert.equal(flushed.epg.outcome,'acknowledged');assert.equal(flushed.watchlist.outcome,'acknowledged');
 // The fixture's step lease expires at T0+5min, which the REAL clock (the Worker's and the database's) passed long ago: renew it into the real future, nothing else is faked. The real beginSync then
 // creates the next run through the real checkpoint under that lease.
 sql(w.file,"UPDATE epg_orchestration_document SET body=replace(body,'2026-11-20T10:05:00.000Z','"+new Date(Date.now()+3600000).toISOString()+"') WHERE key='lease'");
 let after;
 after=await run('beginSync',env);
 assert.notEqual(after.runId,frozen.runId,'delivered: beginSync leaves the finished run and COMMITS a new one');
 const next=await stored(w);
 assert.equal(next.runId,after.runId,'the new run is the actual committed checkpoint run');
 assert.notEqual(next.stage,'complete');
 assert.equal(count(w.file,'event_record'),2,'the two delivered Events of the old run are still stored exactly once (nothing lost, nothing republished)');
 assert.equal(next.epgEventPending,undefined,'no obligation of the old run is carried into the new one');
 // replay: the same call over the committed new run returns that run (a repeat or a lost reply never starts a third run)
 const again=await run('beginSync',env);
 assert.equal(again.runId,after.runId,'replay: the committed new run is returned again, never a third run');
 assert.equal(count(w.file,'epg_checkpoint_run'),1,'one checkpoint run row');
 // unknown response: the create batch COMMITS and its reply is lost. The checkpoint reads its own write back by write id, so the SAME call answers with the committed run, and a retry returns it again: never a second run.
 {
  const v=world();
  const old=await completed(v);
  const vEnv={...envOf(v),epgStep:{holder:'h1',modeRevision:1},epgFence:{revision:1}};
  sql(v.file,"UPDATE epg_orchestration_document SET body=replace(body,'2026-11-20T10:05:00.000Z','"+new Date(Date.now()+3600000).toISOString()+"') WHERE key='lease'");
  const delivered=await V.flushRunRecordEventsD1(v.env,await stored(v),{saveWith:saveWith(v)});assert.equal(delivered.epg.outcome,'acknowledged');
  v.hooks.afterBatch=()=>{throw new Error('reply lost');};
  let failure=null,answer=null;try{answer=await run('beginSync',vEnv);}catch(error){failure=error;}
  assert.equal(failure,null);
  const committed=await stored(v);
  assert.notEqual(committed.runId,old.runId,'the create batch had committed');
  assert.equal(answer.runId,committed.runId,'the lost reply was reconciled to the committed run');
  const next=await run('beginSync',vEnv);
  assert.equal(next.runId,committed.runId,'the retry returns the committed run');
  assert.equal(count(v.file,'epg_checkpoint_run'),1);
 }
 assert.equal(journalTouches.length,0,'no R2 journal access on the d1 route');
}
console.log('epg-lifecycle-d1-route: ok');
