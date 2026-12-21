// ADR 0238 3.4 (AIR-772 stage 3, second review round P1-1) on the REAL Workflow: the named hand-off scenarios beside the A/B alternation of canonical-producer-plan-discontinuity.mjs.
//  1. late return JUST AFTER the run open with receipts consumed before it: a stable plan hands off (receipt consumption is genuine), a replan (different pass) always stops transient `producer_no_progress`;
//  2. stable failed-only plan (a durable planner refusal) and a stable receipt backlog both hand off and complete without ever stopping `producer_no_progress`;
//  3. an unobserved or unadmitted plan fact is UNKNOWN (transient stop), never a proven within-plan hand-off: the late boundary starts no read of its own.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import {AT,P,one,rows,sqlite,producerWorld,driveChain} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};
const steps={do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()};
const replan="UPDATE published_epg_document SET payload_json=replace(payload_json,'\"actor/a200\"','\"actor/a9200\"') WHERE kind='watchlist'";

// A world at the start of epoch 3: baseline pass 1, one open receipt left by a lost response, units that the next epoch drains BEFORE it opens the run.
async function worldAtEpoch3(){
 const world=producerWorld({loseReceiptResponses:3});
 const {env,file}=world;
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 let epoch=1;
 for(let i=0;i<2;i++){
  const out=await quiet(()=>runProducerWorkflow(env,{programmeRunId:P,epoch},steps,{hold:false,limitCalls:2400}));
  sqlite(file,"UPDATE canonical_write_receipt SET next_attempt_at='2020-01-01T00:00:00.000Z',attempts=attempts+(state='pending') WHERE state IN ('pending','failed','unknown') AND next_attempt_at IS NOT NULL");
  if(out.state==='handoff'){epoch=out.epoch;continue;}
  assert.equal(out.state,'stopped');
  const stopped=await Chain.readChain(env,P);
  const t=stopped.next_attempt_at?Date.parse(stopped.next_attempt_at)+1000:Date.now()+3600000;
  const again=await Chain.recoverChain(env,{chain:stopped,generation:10,at:new Date(t).toISOString(),nowMs:t});
  assert.equal(again.state,'pending');
  epoch=again.chain.owner_epoch;
 }
 assert.equal(Number((await Chain.readChain(env,P)).progress_pass),1,'the epoch carries a reference pass');
 return {world,epoch};
}
// the clock jumps past the attempt deadline right after the statement that OPENS the run was prepared: the driver returns `deadline` before any slice, after the open row was acknowledged
async function lateAfterOpen({replanFirst}){
 const {world,epoch}=await worldAtEpoch3();
 const {env,file}=world;
 if(replanFirst)assert.equal(sqlite(file,replan).status,0);
 let jumped=false,consumedBeforeOpen=0;
 const real=env.DB;
 const guarded={...env,DB:new Proxy(real,{get(db,prop){
  if(prop==='prepare')return sql=>{
   if(/^UPDATE canonical_write_receipt SET state='applied'/.test(sql))consumedBeforeOpen++;
   if(/^INSERT INTO canonical_producer_run \(origin,run_key,source_generation/.test(sql))jumped=true;
   return db.prepare(sql);
  };
  const v=Reflect.get(db,prop,db);return typeof v==='function'?v.bind(db):v;}})};
 const base=Date.now();
 const out=await quiet(()=>runProducerWorkflow(guarded,{programmeRunId:P,epoch},steps,{hold:false,limitCalls:2400,clock:()=>base+(jumped?3600000:0)}));
 assert.ok(consumedBeforeOpen>0,'receipts were settled before the open');
 assert.ok(jumped,'the open happened');
 return {out,chain:rows(file,"SELECT owner_epoch,owner_state,stopped_by,recovery_class,recovery_attempts FROM canonical_producer_chain")[0],epoch};
}
{
 const stable=await lateAfterOpen({replanFirst:false});
 assert.equal(stable.out.state,'handoff','a stable plan with receipt consumption hands off on a late return: '+JSON.stringify(stable.out));
 assert.equal(stable.out.reason,'deadline');
}
{
 const replanned=await lateAfterOpen({replanFirst:true});
 assert.deepEqual([replanned.out.state,replanned.out.code],['stopped','producer_no_progress'],'a different pass always stops, even though a receipt was consumed: '+JSON.stringify(replanned.out));
 assert.equal(replanned.chain.recovery_class,'transient');
 assert.equal(Number(replanned.chain.owner_epoch),replanned.epoch,'no successor epoch was created');
}
// stable failed-only plan and stable receipt backlog: every epoch hands off and the chain completes
for(const lose of [0,3]){
 const world=producerWorld({loseReceiptResponses:lose});
 const out=await driveChain(world,{generation:10,recover:lose>0});
 assert.equal(out.last.state,'complete',JSON.stringify(out.last));
 assert.ok(!out.reasons.has('producer_no_progress'),'no epoch of a stable plan stops producer_no_progress');
 const failed=Number(one(world.file,"SELECT n_failed FROM canonical_producer_run WHERE run_key='epg:run-p:10'"));
 if(lose===0)assert.ok(failed>=1,'the person_mutation planner refusal is a failed-only consumption that still hands off');
}
// unknown plan: a boundary that no longer has the time for ONE operation reads nothing and stops transient (never a within-plan hand-off)
{
 const {world,epoch}=await worldAtEpoch3();
 const {env,file}=world;
 assert.equal(sqlite(file,replan).status,0);
 let reads=0,jumped=false;
 const real=env.DB;
 const guarded={...env,DB:new Proxy(real,{get(db,prop){
  if(prop==='prepare')return sql=>{
   if(jumped&&/SELECT pass_no,n_applied,n_noop,n_kept FROM canonical_producer_run/.test(sql))reads++;
   if(/^UPDATE canonical_write_receipt SET state='applied'/.test(sql))jumped=true;
   return db.prepare(sql);
  };
  const v=Reflect.get(db,prop,db);return typeof v==='function'?v.bind(db):v;}})};
 const base=Date.now();
 const out=await quiet(()=>runProducerWorkflow(guarded,{programmeRunId:P,epoch},steps,{hold:false,limitCalls:2400,clock:()=>base+(jumped?3600000:0)}));
 assert.equal(reads,0,'no plan read at a terminal boundary');
 assert.notEqual(out.state,'handoff','an unobserved plan is not a hand-off: '+JSON.stringify(out));
}
console.log('canonical-producer-handoff-scenarios: late return after the run open with prior receipt consumption (stable hands off, replan stops), stable failed-only and receipt backlog, unobserved plan at a terminal boundary reads nothing and does not hand off');
