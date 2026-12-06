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
async function stopRun({limitCalls=1300,stopBatch=()=>{},readFail=()=>false,readError='read unavailable',onInvocation=()=>{}}={}){
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const log={stopWrites:0,reads:0};
 const inner=world.env.DB;
 const isRead=text=>/^SELECT[\s\S]*FROM canonical_producer_chain/.test(text)&&!/FROM published_epg/.test(text);
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='prepare')return text=>{
   const wrap=stmt=>new Proxy(stmt,{get(t,prop){const v=Reflect.get(t,prop,t);
    if(typeof v!=='function')return v;
    if(prop==='bind')return(...args)=>wrap(v.apply(t,args));
    if(['first','all','raw'].includes(prop)&&isRead(text))return async(...args)=>{if(log.afterStop){log.reads++;if(readFail(log))throw new Error(readError);}return v.apply(t,args);};
    return v.bind(t);}});
   return wrap(d.prepare(text));
  };
  if(p==='batch')return async list=>{
   if(list.some(item=>STOPPED.test(item?.text||''))){log.stopWrites++;log.afterStop=true;const verdict=stopBatch(log,d,world);if(verdict==='fail')throw new Error('Network connection lost.');if(verdict==='commit-lose'){await d.batch(list);throw new Error('Network connection lost.');}if(typeof verdict==='function'){await verdict();throw new Error('Network connection lost.');}}
   return d.batch(list);};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const observe=op=>{if(op==='invocation')onInvocation(world,log);if(op==='end_path'&&log.armEnd)log.afterStop=true;if(op==='end_path'&&!log.endAt)log.endAt={calls:world.meter.calls,statements:world.meter.statements};};
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps(),{hold:false,limitCalls,observe}));
 if(log.endAt)log.spent={calls:world.meter.calls-log.endAt.calls,statements:world.meter.statements-log.endAt.statements};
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
for(const [code,expected,klass] of [['receipt_operation_key_missing','receipt_operation_key_missing','fail_closed'],['owner_review_check_failed','owner_review_check_failed','fail_closed'],['receipt_schema_missing','receipt_schema_missing','terminal'],['producer_storage','producer_storage','transient'],[undefined,'film_person_unavailable','transient'],['film_person_held','film_person_held','authority'],['producer_outcome_schema_invalid','film_person_unavailable','transient']]){
 const out=await thrown(code);
 assert.deepEqual(out.result,{state:'stopped',code:expected},String(code)+' '+JSON.stringify(out.result));
 assert.equal(chainRow(out.world).stopped_by,expected);assert.equal(chainRow(out.world).recovery_class,klass);
}

// P1-3: the table certifies a stop only for THIS epoch with EXACTLY the requested cause. Another or an absent cause is observed and never certified, rewritten or made up.
async function racedStop(setSql){
 return stopRun({stopBatch:(log,d,world)=>{
  // the stop of this instance did not run; another writer left the chain stopped (same epoch) before the readback
  const done=sqlite(world.file,setSql);assert.equal(done.status,0,String(done.stderr));return 'fail';
 }});
}
{
 const out=await racedStop("UPDATE canonical_producer_chain SET owner_state='stopped',stopped_by='producer_other_cause',recovery_class='transient',revision=revision+1");
 assert.deepEqual(out.result,{state:'dormant',code:'producer_stop_unverified',observed:{stoppedBy:'producer_other_cause'}},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,1,'an already stopped row is never rewritten');
 assert.equal(chainRow(out.world).stopped_by,'producer_other_cause','the stored cause is untouched');
}
{
 const out=await racedStop("UPDATE canonical_producer_chain SET owner_state='stopped',stopped_by=NULL,recovery_class='transient',revision=revision+1");
 assert.equal(out.result.state,'dormant',JSON.stringify(out.result));
 assert.deepEqual(out.result.observed,{stoppedBy:null},'an absent cause is reported as absent, never substituted by the requested one');
 assert.equal(out.log.stopWrites,1);assert.equal(chainRow(out.world).stopped_by,null);
}
// the same epoch with another claim nonce or state is not our chain: end quietly, no further write
{
 const out=await racedStop("UPDATE canonical_producer_chain SET claim_nonce='"+crypto.randomUUID()+"',revision=revision+1");
 assert.deepEqual(out.result,{state:'not_owner'},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,1);
}
{
 const out=await racedStop("UPDATE canonical_producer_chain SET owner_state='pending',claim_nonce=NULL,revision=revision+1");
 assert.deepEqual(out.result,{state:'not_owner'},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,1);
}
// Provenance of "no write": `producer_store_missing` is thrown by readChain also AFTER a committed stop, so it is no proof of a refused write. The stop batch commits, its own post-commit
// read throws `no such table`, the next bounded read succeeds: exactly one stop batch and a certified stop. A persistently unreadable chain stays dormant without a second write.
{
 const noTable='no such table: canonical_producer_chain';
 const out=await stopRun({readFail:log=>log.reads===1,readError:noTable});
 assert.deepEqual(out.result,{state:'stopped',code:'producer_budget_infeasible'},JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,1,'exactly one stop batch');
 assert.ok(out.log.reads>=2,'the bounded readback ran after the failed post-commit read: '+out.log.reads);
 assert.equal(chainRow(out.world).stopped_by,'producer_budget_infeasible');
 const persistent=await stopRun({readFail:()=>true,readError:noTable});
 assert.deepEqual(persistent.result,{state:'dormant',code:'producer_stop_unverified'},JSON.stringify(persistent.result));
 assert.equal(persistent.log.stopWrites,1,'no second write on persistent unreadability');
 assert.equal(persistent.log.reads,Fence.READBACK_MAX+1,'the explicit readbacks stay bounded by READBACK_MAX (plus the one post-commit read inside stopChain itself)');
}
// authority held after the claim: the route refuses the write; it is not retried, not read back and never reported as a stop
{
 const out=await stopRun({stopBatch:()=>'ok',limitCalls:1400,onInvocation:(world,log)=>{log.armEnd=true;const r=sqlite(world.file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1");assert.equal(r.status,0,String(r.stderr));}});
 assert.ok(['dormant'].includes(out.result.state),JSON.stringify(out.result));
 assert.equal(out.log.stopWrites,0,'no stop write reaches the database through a closed route');
 assert.equal(out.log.reads,1,'only the finalizer\'s verifying read: the refused write is neither read back nor retried (either would add a second read)');
 assert.deepEqual(out.result,{state:'dormant',code:'producer_stop_unverified'});
}
// a snapshot refusal that is not an identity refusal writes nothing, so it is `dormant` (never a reported stop); the lease and the takeover apply
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const inner=world.env.DB;const writes={stops:0};
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='prepare')return text=>{if(/FROM watchlist_membership_authority/i.test(text))throw new Error('D1_ERROR: boom');return d.prepare(text);};
  if(p==='batch')return async list=>{if(list.some(item=>STOPPED.test(item?.text||'')))writes.stops++;return d.batch(list);};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps(),{hold:false}));
 assert.deepEqual(result,{state:'dormant',code:'producer_membership_marker_unreadable'},JSON.stringify(result));
 assert.equal(writes.stops,0,'no stop is written, none is reported');
 assert.equal(chainRow(world).owner_state,'active');
}

// P1-1: the stop of a failed work step runs in the instance body, OUTSIDE the timed step, and the rejection of the awaited step itself takes the same path.
const commitThenDie=(world,pattern)=>{
 const inner=world.env.DB,state={armed:true,hit:0};
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='batch')return async list=>{const out=await d.batch(list);if(state.armed&&list.some(item=>pattern.test(item?.text||''))){state.armed=false;state.hit++;world.dead=true;throw new Error('Network connection lost.');}return out;};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 return state;
};
const MARKER=/SET lease_expires_at/;
// Explicit aborted-step model: the callback runs, its result is UNACKNOWLEDGED (discarded) and `step.do` itself rejects. `heal` restores the database before the rejection reaches the body.
const abortedStep=(world,{heal=false}={})=>({log:[],do:async function(name,fn){
 if(name==='nonce')return crypto.randomUUID();
 if(name!=='work')return fn();
 let outcome;try{outcome=await fn();}catch{}
 this.log.push(outcome);
 if(heal)world.dead=false;
 throw new Error('Workflow step timed out');
}});
{
 // (a) the marker and durable progress committed, the instance died, the step was aborted: the body reads the chain (the revision moved past the claim), stops it ONCE at the read
 // revision with the classified cause, and no work runs twice
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const died=commitThenDie(world,MARKER);
 const step=abortedStep(world,{heal:true});
 const writes={stops:0};const inner=world.env.DB;
 world.env.DB=new Proxy(inner,{get(d,p){if(p==='batch')return async list=>{if(list.some(item=>STOPPED.test(item?.text||'')))writes.stops++;return d.batch(list);};const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},step,{hold:false}));
 assert.equal(died.hit,1,'the marker committed before the instance died');
 assert.deepEqual(result,{state:'stopped',code:'film_person_unavailable'},JSON.stringify(result));
 assert.equal(writes.stops,1,'one stop at the revision that the verifying read returned: no stale CAS, no second write');
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0,'no unit work was repeated');
 assert.equal(chainRow(world).stopped_by,'film_person_unavailable');
}
{
 // (b) the instance died and stays unreachable: the failure path cannot read, so it never writes; the chain stays active for the lease and the takeover
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 commitThenDie(world,MARKER);
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},abortedStep(world),{hold:false}));
 assert.deepEqual(result,{state:'dormant',code:'producer_stop_unverified'},JSON.stringify(result));
 assert.equal(chainRow(world).owner_state,'active');
}
{
 // (c) the callback itself finished the epoch (the stop committed) and only the acknowledgement was lost: the rejected step finds the chain stopped with ANOTHER cause than the failure
 // cause and certifies nothing, rewrites nothing
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const step=abortedStep(world);
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},step,{hold:false,limitCalls:1400}));
 assert.equal(step.log[0].state,'stopped');
 assert.equal(result.state,'dormant',JSON.stringify(result));
 assert.deepEqual(result.observed,{stoppedBy:'producer_budget_infeasible'});
 assert.equal(chainRow(world).stopped_by,'producer_budget_infeasible');
}
{
 // (d) the callback handed the chain over (a successor epoch exists) and the acknowledgement was lost: the body is not the owner any more and writes nothing; since ADR 0238 2.5 it ensures the SAME successor id (attach only)
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 world.env.PRODUCER_WORKFLOW={create:async({id,params})=>{world.created.push({id,params});}};
 const step=abortedStep(world);
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},step,{hold:false}));
 assert.equal(step.log[0].state,'handoff');
 assert.deepEqual(result,{state:'handoff',epoch:2},JSON.stringify(result));
 assert.equal(chainRow(world).owner_epoch,2);assert.equal(Number(rows(world.file,'SELECT handoff_count FROM canonical_producer_chain')[0].handoff_count),1,'no second hand-off');assert.equal(new Set(world.created.map(item=>item.id)).size,1,'only the one deterministic successor id');
}

// Bounded spend of the whole terminal path (explicit readbacks versus the internal reads of the stop itself), measured on the stop paths of an entered epoch.
{
 const booked={calls:Fence.STOP_TRIES*Fence.CHAIN_COST.stop+Fence.READBACK_MAX*Fence.CHAIN_COST.read};
 for(const [name,opts,writes,reads] of [
  ['clean',{},1,1],['lost reply',{stopBatch:()=>'commit-lose'},1,1],['both writes fail',{stopBatch:()=>'fail'},Fence.STOP_TRIES,3],
  ['unreadable',{stopBatch:()=>'fail',readFail:()=>true},1,Fence.READBACK_MAX],['lost reply, unreadable',{stopBatch:()=>'commit-lose',readFail:()=>true},1,Fence.READBACK_MAX],
 ]){
  const out=await stopRun(opts);
  assert.equal(out.log.stopWrites,writes,name+' writes');
  assert.ok(out.log.reads<=reads,name+' explicit reads '+out.log.reads);
  assert.ok(out.log.spent.calls<=booked.calls&&out.log.spent.statements<=booked.calls,name+' '+JSON.stringify(out.log.spent)+' within the booked '+booked.calls);
 }
}
assert.equal(Fence.STOP_TRIES,2);assert.equal(Fence.READBACK_MAX,4);assert.equal(Fence.REPLAY_TRIES,1);assert.equal(Fence.REPLAY_READS,1);
console.log('canonical-producer-stop-readback: every row of the stop table is exercised, the writes and reads are bounded, an unreadable answer never writes, a thrown or rejected step takes the table in the body with its classified cause, and only the expected stop is certified');
