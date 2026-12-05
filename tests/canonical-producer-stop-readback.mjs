// AIR-772 stage 2, slice 4 (ADR 0238 decision 2.4): a stop is followed by a readback of the chain and takes ONE table, bounded by the reserved counts; the work step is wrapped so that a
// thrown error takes the table instead of failing the step into a platform replay. Every row of the table is exercised on the real Workflow path (fixture: canonical-producer-budget-lib.mjs).
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,sqlite,producerWorld} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};
const steps=()=>({do:(n,f)=>n==='nonce'?Promise.resolve(crypto.randomUUID()):f()});
const STOPPED=/SET owner_state='stopped'/;
const chainRow=world=>rows(world.file,'SELECT owner_state,owner_epoch,stopped_by,recovery_class,revision FROM canonical_producer_chain')[0];

// A world whose run stops at its first budget check (no durable progress): the ordinary stop path of the table. `hooks` observe every statement that reaches the database.
async function stopRun({limitCalls=1000,stopBatch=()=>{},readFail=()=>false}={}){
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const log={stopWrites:0,reads:0};
 const inner=world.env.DB;
 const isRead=text=>/^SELECT[^;]*FROM canonical_producer_chain/.test(text)&&!/FROM published_epg/.test(text);
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='prepare')return text=>{
   const wrap=stmt=>new Proxy(stmt,{get(t,prop){const v=Reflect.get(t,prop,t);
    if(typeof v!=='function')return v;
    if(prop==='bind')return(...args)=>wrap(v.apply(t,args));
    if(['first','all','raw'].includes(prop)&&isRead(text))return async(...args)=>{if(log.afterStop){log.reads++;if(readFail(log))throw new Error('read unavailable');}return v.apply(t,args);};
    return v.bind(t);}});
   return wrap(d.prepare(text));
  };
  if(p==='batch')return async list=>{
   if(list.some(item=>STOPPED.test(item?.text||''))){log.stopWrites++;log.afterStop=true;const verdict=stopBatch(log,d,world);if(verdict==='fail')throw new Error('Network connection lost.');if(verdict==='commit-lose'){await d.batch(list);throw new Error('Network connection lost.');}if(typeof verdict==='function'){await verdict();throw new Error('Network connection lost.');}}
   return d.batch(list);};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps(),{hold:false,limitCalls}));
 return {world,result,log,launched};
}

// Row 1: `stopped`, same epoch, expected cause (also when the reply of the write was lost): durable, done - no second write, one read.
{
 const out=await stopRun({stopBatch:()=>'commit-lose'});
 assert.deepEqual(out.result,{state:'stopped',code:'producer_budget_infeasible'},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,1,'a lost reply is not a failed stop: no retry write');
 assert.equal(out.log.reads,1,'one readback');
 assert.equal(chainRow(out.world).stopped_by,'producer_budget_infeasible');
}
// A clean stop: one write, one readback.
{
 const out=await stopRun();
 assert.deepEqual(out.result,{state:'stopped',code:'producer_budget_infeasible'});
 assert.equal(out.log.stopWrites,1);assert.equal(out.log.reads,1);
}
// Row 2: `active`, same epoch and nonce (the stop did not commit): retried ONCE at the read revision; durable on the retry.
{
 const out=await stopRun({stopBatch:log=>log.stopWrites===1?'fail':'ok'});
 assert.deepEqual(out.result,{state:'stopped',code:'producer_budget_infeasible'},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,2,'the first write failed, the retry committed');
 assert.equal(out.log.reads,3,'one readback after the failed write, then the retry\'s own read before and after its commit');
 assert.equal(chainRow(out.world).owner_state,'stopped');
}
// ... and a stop that never commits is retried at most STOP_TRIES times, then ends quietly (no durable stop is claimed).
{
 const out=await stopRun({stopBatch:()=>'fail'});
 assert.deepEqual(out.result,{state:'dormant',code:'producer_stop_unverified'},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,Fence.STOP_TRIES);
 assert.ok(out.log.reads<=Fence.READBACK_MAX);
 assert.equal(chainRow(out.world).owner_state,'active','the chain was never stopped on the record');
}
// Row 3: another epoch or state (the chain moved to a successor): not the owner any more - end quietly, no further write.
{
 const out=await stopRun({stopBatch:(log,d,world)=>async()=>{
  const walked=sqlite(world.file,"UPDATE canonical_producer_chain SET owner_epoch=2,owner_instance='"+Fence.producerInstanceId(P,2)+"',owner_state='pending',claim_nonce=NULL,handoff_count=handoff_count+1,revision=revision+1 WHERE programme_run_id='"+P+"'");
  assert.equal(walked.status,0,String(walked.stderr));
 }});
 assert.deepEqual(out.result,{state:'not_owner'},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,1,'no write after the chain moved to another epoch');
 assert.equal(chainRow(out.world).owner_epoch,2);
}
// Row 4: unreadable - re-read at most READBACK_MAX times in all, NEVER write; then end quietly (the lease falls to the takeover).
{
 const out=await stopRun({stopBatch:()=>'fail',readFail:()=>true});
 assert.deepEqual(out.result,{state:'dormant',code:'producer_stop_unverified'},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,1,'an unreadable answer never triggers a second write');
 assert.equal(out.log.reads,Fence.READBACK_MAX,'the re-reads are bounded by READBACK_MAX');
}

// The work step is wrapped: a thrown error reaches the instance body and takes the table, with the classified cause, instead of failing the step into a replay.
async function thrown(code){
 // an error thrown inside the work step, outside any chain write (the first admission of the work, through the test observation hook)
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const observe=op=>{if(op==='invocation')throw Object.assign(new Error('boom'),code===undefined?{}:{code});};
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps(),{hold:false,observe}));
 return {world,result};
}
for(const [code,expected,klass] of [['producer_storage','producer_storage','transient'],[undefined,'film_person_unavailable','transient'],['film_person_held','film_person_held','authority'],['producer_outcome_schema_invalid','film_person_unavailable','transient']]){
 const out=await thrown(code);
 assert.deepEqual(out.result,{state:'stopped',code:expected},String(code)+' '+JSON.stringify(out.result));
 assert.equal(chainRow(out.world).stopped_by,expected);assert.equal(chainRow(out.world).recovery_class,klass);
}
assert.equal(Fence.STOP_TRIES,2);assert.equal(Fence.READBACK_MAX,4);
void one;
console.log('canonical-producer-stop-readback: every row of the stop table is exercised, the writes and reads are bounded, an unreadable answer never writes, and a thrown error takes the table with its classified cause');
