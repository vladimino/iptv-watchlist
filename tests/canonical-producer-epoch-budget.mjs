// AIR-772 stage 2, slice 3 (ADR 0238 decision 2.3): ONE D5 budget across all attempts of an epoch. The end path is reserved up front as
// R_end = entry + (REPLAY_MAX + FINALIZERS) x r_replay + STOP_TRIES x r_stop + READBACK_MAX x r_read + CREATE_TRIES x r_create, over calls and statements separately; the work admission ceiling is
// the instance cap minus R_end. Fixture: canonical-producer-budget-lib.mjs on the real Workflow path.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,sqlite,producerWorld,driveChain} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
const C=Fence.CHAIN_COST;
const cap=Fence.CHAIN_HEADROOM*Fence.CHAIN_SUBREQUEST_LIMIT;
const PRODUCER_STEP_JUMP=Fence.CHAIN_LEASE_MS*10;
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};

// 1. The formula: every term is present, calls and statements are separate (a create is a platform call, not a D1 statement), and nothing is the former flat 80.
{
 const d1=C.entry+(Fence.REPLAY_MAX+Fence.FINALIZERS)*C.replay+Fence.STOP_TRIES*C.stop+Fence.READBACK_MAX*C.read+Fence.CREATE_TRIES*C.revalidate;
 assert.deepEqual({...Fence.endReserve()},{calls:d1+Fence.CREATE_TRIES*C.createPlatformCalls,statements:d1});
 assert.deepEqual({...Fence.CHAIN_END_RESERVE},{...Fence.endReserve()});
 assert.equal(Fence.REPLAY_MAX,5);assert.equal(Fence.CREATE_TRIES,Fence.CHAIN_CREATE_ATTEMPTS);
 assert.ok(Fence.CHAIN_END_RESERVE.calls>Fence.CHAIN_END_RESERVE.statements,'the create platform calls are booked on calls only');
 // a re-entry is booked at its own ceiling REPLAY_MAX times: dropping the replay term would shrink the reserve by exactly that much
 assert.ok(Fence.CHAIN_END_RESERVE.statements>=(Fence.REPLAY_MAX+Fence.FINALIZERS)*C.replay+C.entry+C.stop);
 // the work admission ceiling is the instance cap minus R_end, for calls and statements independently
 const R=Fence.CHAIN_END_RESERVE;
 assert.equal(Fence.admitOperation({spentCalls:cap-R.calls-100,spentStatements:0,cost:100}),true);
 assert.equal(Fence.admitOperation({spentCalls:cap-R.calls-99,spentStatements:0,cost:100}),false);
 assert.equal(Fence.admitOperation({spentCalls:0,spentStatements:cap-R.statements-100,cost:100}),true);
 assert.equal(Fence.admitOperation({spentCalls:0,spentStatements:cap-R.statements-99,cost:100}),false);
 // the hand-over decision uses the same reserve
 assert.equal(Fence.successorDecision({spentCalls:cap-R.calls-Fence.CHAIN_FLOOR_D1_CALLS,spentStatements:0}).continue,true);
 assert.equal(Fence.successorDecision({spentCalls:cap-R.calls-Fence.CHAIN_FLOOR_D1_CALLS+1,spentStatements:0}).continue,false);
 assert.equal(Fence.successorDecision({spentCalls:0,spentStatements:cap-R.statements-Fence.CHAIN_FLOOR_D1_STATEMENTS+1}).continue,false,'statements too');
}

// Fixture helpers. ONE meter throughout: the world's external D1 meter (launchChain included only where a baseline is taken before it) and the workflow's own instance meter, which
// `observe` reports and which differs from the external one by exactly the entry pre-charge. Failure injection: `world.failBatch` throws BEFORE a batch runs (a failed write);
// `lossy` runs the batch, COMMITS it, and then throws (a committed write whose reply is lost).
const uuidSteps=()=>({do:(n,f)=>n==='nonce'?Promise.resolve(crypto.randomUUID()):f()});
const cachedSteps=()=>{const cache=new Map();return {cache,do:async(name,fn)=>{if(cache.has(name))return cache.get(name);const value=name==='nonce'?crypto.randomUUID():await fn();cache.set(name,value);return value;}};};
function lossy(world,pattern){
 const inner=world.env.DB,state={armed:true,hit:0};
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='batch')return async list=>{const out=await d.batch(list);if(state.armed&&list.some(item=>pattern.test(item?.text||''))){state.armed=false;state.hit++;throw new Error('Network connection lost.');}return out;};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 return state;
}
const spendOf=world=>({calls:world.meter.calls,statements:world.meter.statements});
const diff=(a,b)=>({calls:a.calls-b.calls,statements:a.statements-b.statements});
const nonNegative=(delta,label)=>{assert.ok(delta.calls>=0&&delta.statements>=0,label+' non-negative '+JSON.stringify(delta));return delta;};
// One execution on the real Workflow path; returns the result, the observed meters and the real (external) spend of the whole execution.
async function execute(world,epoch,{limitCalls,steps=uuidSteps(),clock}={}){
 const marks={};const before=spendOf(world);
 const innerDb=world.env.DB;
 world.env.DB=new Proxy(innerDb,{get(d,p){if(p==='batch')return async list=>{const out=await d.batch(list);if(list.some(item=>/SET owner_state='active'/.test(item?.text||'')))marks.afterClaim??=spendOf(world);return out;};const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch},steps,{hold:false,...(limitCalls?{limitCalls}:{}),...(clock?{clock}:{}),observe:(op,detail,spent)=>{if(!(op in marks)||op==='end_path')marks[op]??=spent;if(op==='invocation')marks.invocationExternal??=spendOf(world);}}));
 world.env.DB=innerDb;
 return {result,marks,spent:diff(spendOf(world),before),before};
}
const launch=world=>Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
// The end path of one execution, measured from its own first terminal call (route, schema and readback prepares, the fenced write, its classification) to the end of the execution.
const endPathOf=(run,label)=>nonNegative(diff(run.marks.end,run.marks.end_path),label+' end path');

// 2. Measured prelude and end paths on ONE meter, from the entry to the complete stop / hand-off path.
{
 // 2a. The real cost from the claim write to the first admission (claim read-back, outcome-schema probe, entry read, entry marker) stays under the entry ceiling.
 const world=producerWorld();const launched=await launch(world);
 const first=await execute(world,launched.epoch,{limitCalls:1400});
 const entryReal=nonNegative(diff(first.marks.invocationExternal,first.marks.afterClaim),'claim to first admission');assert.ok(entryReal.calls<=C.entry&&entryReal.statements<=C.entry,'claim read-back, schema probe, entry read and marker '+JSON.stringify(entryReal)+' under the entry ceiling '+C.entry);
 assert.deepEqual(first.result,{state:'stopped',code:'producer_budget_infeasible'});
 // 2b. a budget stop with no durable progress (the fixed part does not fit)
 const stop=endPathOf(first,'budget stop');
 assert.ok(stop.calls<=C.stop&&stop.statements<=C.stop,'budget stop '+JSON.stringify(stop)+' under '+C.stop);
 }
{
 // 2c. a hand-off with a verified create, 2d. the same with every create attempt failing (D1 cost unchanged, platform attempts bounded and booked separately)
 for(const createFails of [false,true]){
  const world=producerWorld();const launched=await launch(world);
  let attempts=0;
  world.env.PRODUCER_WORKFLOW={create:async({id,params})=>{attempts++;if(createFails)throw new Error('transient platform error');world.created.push({id,params});}};
  const run=await execute(world,launched.epoch);
  assert.equal(run.result.state,createFails?'handoff_unverified':'handoff',JSON.stringify(run.result));
  const hand=endPathOf(run,'hand-off');
  // the hand-off proper stays under its ceiling; the revalidations before the retried creates are booked on their own (CREATE_TRIES - 1 of them)
  const revalidations=createFails?(Fence.CREATE_TRIES-1)*C.revalidate:0;
  assert.ok(hand.calls<=C.stop+revalidations&&hand.statements<=C.stop+revalidations,'hand-off '+JSON.stringify(hand)+' under '+(C.stop+revalidations));
  if(createFails)assert.ok(hand.calls-9<=revalidations&&hand.statements-8<=revalidations,'the revalidations of the retried creates '+JSON.stringify(hand)+' stay within their booking');
  assert.equal(attempts,createFails?Fence.CHAIN_CREATE_ATTEMPTS:1,'the existing create retry bound');
  assert.ok(attempts<=Fence.CREATE_TRIES&&attempts*1<=Fence.CREATE_TRIES*C.createPlatformCalls,'platform create attempts inside their booked calls');
  if(createFails)assert.equal(Number(one(world.file,'SELECT owner_epoch FROM canonical_producer_chain')),2,'the chain stays pending at the successor epoch for the takeover');
 }
}
{
 // 2e. the hand-off the epoch cap refuses: the chain is STOPPED on the record, within the same end ceiling
 const world=producerWorld();const launched=await launch(world);
 // walk the chain to the cap through the legal hand-off transition (one epoch at a time), exactly as the hand-offs would have
 const walk=[];
 for(let epoch=2;epoch<=Fence.CHAIN_EPOCH_CAP;epoch++)walk.push("UPDATE canonical_producer_chain SET owner_epoch="+epoch+",owner_instance='"+Fence.producerInstanceId(P,epoch)+"',owner_state='pending',claim_nonce=NULL,handoff_count=handoff_count+1,revision=revision+1 WHERE programme_run_id='"+P+"'");
 const walked=sqlite(world.file,walk.join(';\n'));
 assert.equal(walked.status,0,String(walked.stderr));
 void launched;
 const run=await execute(world,Fence.CHAIN_EPOCH_CAP);
 assert.deepEqual([run.result.state,run.result.code],['stopped','producer_chain_epoch_cap'],JSON.stringify(run.result));
 const refused=endPathOf(run,'epoch cap refusal');
 assert.ok(refused.calls<=C.stop&&refused.statements<=C.stop,'refused hand-off then stop '+JSON.stringify(refused)+' under '+C.stop);
 assert.equal(one(world.file,"SELECT stopped_by||'/'||recovery_class FROM canonical_producer_chain"),'producer_chain_epoch_cap/fail_closed');
}
{
 // 2f. a time stop (yieldTime) without progress
 const world=producerWorld();const launched=await launch(world);
 let now=Date.parse(AT);
 const run=await execute(world,launched.epoch,{clock:()=>{const t=now;now+=PRODUCER_STEP_JUMP;return t;}});
 assert.deepEqual(run.result,{state:'stopped',code:'producer_timeout'},JSON.stringify(run.result));
 const timed=endPathOf(run,'time stop');
 assert.ok(timed.calls<=C.stop&&timed.statements<=C.stop,'time stop '+JSON.stringify(timed)+' under '+C.stop);
}
// A KILLED instance (ADR 0238 2.4 puts every thrown error on the stop-with-readback table, so only a dead instance reaches the platform replay): the database stays unreachable from the
// first matching batch on, so no stop and no readback are possible and the instance ends quietly. `commitThenDie` first COMMITS the matching batch and then kills the instance.
function commitThenDie(world,pattern){
 const inner=world.env.DB,state={armed:true,hit:0};
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='batch')return async list=>{const out=await d.batch(list);if(state.armed&&list.some(item=>pattern.test(item?.text||''))){state.armed=false;state.hit++;world.dead=true;throw new Error('Network connection lost.');}return out;};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 return state;
}
// A write that fails EVERY time before it runs (failBatch is one-shot): a persistent transport failure of the matching batch.
function failAlways(world,test){
 const inner=world.env.DB,state={hits:0,on:true};
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='batch')return async list=>{if(state.on&&list.some(item=>test(item?.text||''))){state.hits++;throw new Error('Network connection lost.');}return d.batch(list);};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 return state;
}
const revive=(world,steps)=>{world.dead=false;steps.cache.delete('work');};
const dieOn=(world,pattern)=>{world.dieOn=list=>list.some(item=>pattern.test(item?.text||''));};
const MARKER=/SET lease_expires_at/,STOPPED=/SET owner_state='stopped'/;
{
 // 2g. a replayed re-entry: the real spend of the WHOLE fresh-memory execution (prelude reads, active outcome schema, enter read, replay read, fenced stop and its readback) stays under its ceiling
 const world=producerWorld();const launched=await launch(world);
 const steps=cachedSteps();
 const marker=commitThenDie(world,MARKER);
 const quietEnd=await execute(world,launched.epoch,{steps});
 assert.equal(marker.hit,1,'the marker batch committed and the instance died');
 assert.deepEqual(quietEnd.result,{state:'dormant',code:'producer_stop_unverified'},'a dead instance ends quietly');
 revive(world,steps);
 const replay=await execute(world,launched.epoch,{steps});
 assert.deepEqual(replay.result,{state:'stopped',code:'producer_work_replayed'},JSON.stringify(replay.result));
 assert.ok(replay.spent.calls<=C.replay&&replay.spent.statements<=C.replay,'replay '+JSON.stringify(replay.spent)+' under '+C.replay);
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0,'no work after the committed marker');
}

// 3. Cumulative spend across every attempt of ONE epoch, on real failure shapes. Bounds are asserted for calls AND statements, and the total includes the platform create attempts.
const R=Fence.CHAIN_END_RESERVE;
{
 // 3a. REPLAY_MAX attempts are killed BEFORE the entry marker commits (the revision stays at the claim, so each fresh execution starts over: prelude, entry read, the dead marker, the quiet
 // end of the stop path), then a healthy attempt runs to the admission edge. Everything together stays inside the instance cap; each killed attempt fits its booked re-entry ceiling.
 const world=producerWorld();const launched=await launch(world);
 const steps=cachedSteps();
 const start=spendOf(world);
 let failed={calls:0,statements:0};
 for(let i=0;i<Fence.REPLAY_MAX;i++){
  dieOn(world,MARKER);
  const before=spendOf(world);
  const out=await execute(world,launched.epoch,{steps});
  assert.deepEqual(out.result,{state:'dormant',code:'producer_stop_unverified'},'killed attempt '+i);
  const spent=diff(spendOf(world),before);
  if(i>0)assert.ok(spent.calls<=C.replay&&spent.statements<=C.replay,'killed re-entry '+i+' '+JSON.stringify(spent)+' under '+C.replay);
  failed={calls:failed.calls+spent.calls,statements:failed.statements+spent.statements};
  revive(world,steps);
 }
 assert.equal(Number(one(world.file,'SELECT revision FROM canonical_producer_chain')),2,'no marker was ever committed: the chain is still at the claim revision');
 let platformCreates=0;
 world.env.PRODUCER_WORKFLOW={create:async({id,params})=>{platformCreates++;world.created.push({id,params});}};
 const healthy=await execute(world,launched.epoch,{steps});
 assert.equal(healthy.result.state,'handoff',JSON.stringify(healthy.result));
 const total=diff(spendOf(world),start);
 assert.ok(healthy.spent.calls<=cap-R.calls+C.stop&&healthy.spent.statements<=cap-R.statements+C.stop,'the healthy attempt stays under cap - R_end: '+JSON.stringify(healthy.spent));
 assert.ok(total.calls+platformCreates<=cap&&total.statements<=cap,'all attempts together '+JSON.stringify(total)+' + '+platformCreates+' creates within '+cap);
 assert.ok(failed.calls<=Fence.REPLAY_MAX*C.replay+C.entry&&failed.statements<=Fence.REPLAY_MAX*C.replay+C.entry,'the killed attempts fit the re-entry bookings: '+JSON.stringify(failed));
}
{
 // 3b. a thrown failure at the entry marker (the write throws before it runs) is no longer a platform replay: the table stops the epoch durably and cheaply, no work allowance is spent
 const world=producerWorld();const launched=await launch(world);
 world.failBatch=list=>list.some(item=>MARKER.test(item?.text||''));
 const run=await execute(world,launched.epoch);
 assert.deepEqual(run.result,{state:'stopped',code:'producer_transport'},JSON.stringify(run.result));
 assert.equal(one(world.file,"SELECT owner_state||'/'||recovery_class FROM canonical_producer_chain"),'stopped/transient');
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0,'no run, no cursor');
 assert.ok(run.spent.calls<=C.replay+C.entry&&run.spent.statements<=C.replay+C.entry,'the whole attempt is small: '+JSON.stringify(run.spent));
}
{
 // 3c. the HAND-OFF commits and its reply is lost after the original attempt ran to the admission edge. The existing `handoffChain` reads the chain back and recognises its own
 // committed hand-off (one bounded read, inside the booked stop path): the attempt completes with exactly ONE create, no second write, and stays under cap - R_end for calls and statements.
 const world=producerWorld();const launched=await launch(world);
 const handoff=lossy(world,/handoff_count=handoff_count\+1/);
 let platformCreates=0;
 world.env.PRODUCER_WORKFLOW={create:async({id,params})=>{platformCreates++;world.created.push({id,params});}};
 const start=spendOf(world);
 const run=await execute(world,launched.epoch);
 assert.equal(handoff.hit,1,'the hand-off batch committed and its reply was lost');
 assert.equal(run.result.state,'handoff',JSON.stringify(run.result));
 assert.equal(platformCreates,1,'one create, no duplicate');
 const original=diff(spendOf(world),start);
 assert.ok(original.calls+platformCreates<=cap-R.calls+C.stop&&original.statements<=cap-R.statements+C.stop,'the attempt stays under cap - R_end for calls (with its create) and statements: '+JSON.stringify(original));
 assert.deepEqual(rows(world.file,'SELECT owner_state,owner_epoch,handoff_count FROM canonical_producer_chain')[0],{owner_state:'pending',owner_epoch:2,handoff_count:1},'one hand-off recorded');
 const end=endPathOf(run,'hand-off with a lost reply');
 assert.ok(end.calls<=C.stop+C.read&&end.statements<=C.stop+C.read,'the lost-reply hand-off adds one bounded readback: '+JSON.stringify(end));
}
{
 // 3d. a STOP commits and its reply is lost: the readback finds the durable stop of this epoch with the expected cause - done, no second write, no throw
 const world=producerWorld();const launched=await launch(world);
 const stopLost=lossy(world,STOPPED);
 const stopWrites=[];
 const inner=world.env.DB;
 world.env.DB=new Proxy(inner,{get(d,p){if(p==='batch')return async list=>{if(list.some(item=>STOPPED.test(item?.text||'')))stopWrites.push(1);return d.batch(list);};const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const run=await execute(world,launched.epoch,{limitCalls:1400});
 assert.equal(stopLost.hit,1);
 assert.deepEqual(run.result,{state:'stopped',code:'producer_budget_infeasible'},JSON.stringify(run.result));
 assert.equal(stopWrites.length,1,'the stop is written once: a lost reply is not retried');
 assert.equal(one(world.file,"SELECT owner_state||'/'||stopped_by||'/'||recovery_class FROM canonical_producer_chain"),'stopped/producer_budget_infeasible/fail_closed');
}
{
 // 3e. REPLAY_MAX re-entries of a killed epoch that each die at their own stop (the earlier case, on the new semantics): each at its own ceiling, the last one completes the stop
 const world=producerWorld();const launched=await launch(world);
 const steps=cachedSteps();
 const start=spendOf(world);
 commitThenDie(world,MARKER);
 const original=await execute(world,launched.epoch,{steps});
 assert.equal(original.result.state,'dormant');
 revive(world,steps);
 let last=null;
 for(let i=0;i<Fence.REPLAY_MAX;i++){
  const final=i===Fence.REPLAY_MAX-1;
  if(!final)dieOn(world,STOPPED);
  const out=await execute(world,launched.epoch,{steps});
  if(final)last=out;else{assert.equal(out.result.state,'dormant','re-entry '+i+' died at its own stop');revive(world,steps);}
  assert.ok(out.spent.calls<=C.replay&&out.spent.statements<=C.replay,'re-entry '+i+' '+JSON.stringify(out.spent)+' under '+C.replay);
 }
 assert.deepEqual(last.result,{state:'stopped',code:'producer_work_replayed'});
 const total=diff(spendOf(world),start);
 assert.ok(total.calls<=cap&&total.statements<=cap,'the epoch, all attempts together: '+JSON.stringify(total)+' within '+cap);
 assert.equal(world.created.length,0);
}

// Realistic aborted-callback model (explicit; it does not claim to be the platform scheduler): the callback runs and its result is UNACKNOWLEDGED, the runtime retries it, and when the retries
// are exhausted `step.do` rejects into the instance body, whose finalizer runs. SAME memory: all callback invocations share the closure and the meter of the body.
function abortedSameMemory(world,{retries=Fence.REPLAY_MAX}={}){
 const marks=[];const cache=new Map();
 return {marks,do:async(name,fn)=>{
  if(name==='nonce'||name==='claim'){if(!cache.has(name))cache.set(name,name==='nonce'?crypto.randomUUID():await fn());return cache.get(name);}
  if(name!=='work')return fn();
  for(let i=0;i<=retries;i++){const before=spendOf(world);let value;try{value=await fn();}catch{}marks.push({attempt:i,spent:diff(spendOf(world),before),value});}
  marks.endedAt=spendOf(world);
  throw new Error('Workflow step retries exhausted');
 }};
}
// A stop write that loses its revision CAS every time: the revision moves under it just before the batch runs (the batch then fails its own CAS and rolls back).
function casLostAlways(world){
 const inner=world.env.DB;
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='batch')return async list=>{if(list.some(item=>STOPPED.test(item?.text||''))){const moved=sqlite(world.file,"UPDATE canonical_producer_chain SET revision=revision+1 WHERE programme_run_id='"+P+"' AND owner_state='active'");assert.equal(moved.status,0,String(moved.stderr));}return d.batch(list);};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
}
for(const shape of ['transport','cas']){
 // 3f. Near-cap original attempt whose hand-off fails (the callback returns a TYPED FAILURE: no table is spent inside it), then REPLAY_MAX unacknowledged re-invocations of the callback IN THE SAME MEMORY, each of whose single
 // stop fails with the chain readable, then the rejection of the step reaches the body finalizer. Each re-invocation stays under its booked ceiling, the finalizer under its own, and the whole
 // epoch inside the cap, for calls and statements; the full table is not reopened by the re-invocations or by the finalizer.
 const world=producerWorld();const launched=await launch(world);
 failAlways(world,text=>/handoff_count=handoff_count\+1/.test(text));
 if(shape==='transport')failAlways(world,text=>STOPPED.test(text));else casLostAlways(world);
 const stopWrites=[];const probe=world.env.DB;
 world.env.DB=new Proxy(probe,{get(d,p){if(p==='batch')return async list=>{if(list.some(item=>STOPPED.test(item?.text||'')))stopWrites.push(1);return d.batch(list);};const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const steps=abortedSameMemory(world);
 const start=spendOf(world);
 const run=await execute(world,launched.epoch,{steps});
 assert.deepEqual(run.result,{state:'dormant',code:'producer_stop_unverified'},shape+' '+JSON.stringify(run.result));
 assert.equal(steps.marks.length,Fence.REPLAY_MAX+1,'the callback ran once and was re-invoked REPLAY_MAX times');
 const originalSpent=steps.marks[0].spent;
 assert.ok(originalSpent.calls<=cap-(R.calls-(Fence.STOP_TRIES*C.stop+Fence.READBACK_MAX*C.read))&&originalSpent.statements<=cap-(R.statements-(Fence.STOP_TRIES*C.stop+Fence.READBACK_MAX*C.read)),shape+' original '+JSON.stringify(originalSpent));
 assert.ok(originalSpent.calls>=cap-R.calls-200,shape+' the original callback ran close to its admission edge: '+JSON.stringify(originalSpent));
 for(const mark of steps.marks.slice(1))assert.ok(mark.spent.calls<=C.replay&&mark.spent.statements<=C.replay,shape+' re-invocation '+mark.attempt+' '+JSON.stringify(mark.spent)+' under '+C.replay);
 const finalizer=diff(spendOf(world),steps.marks.endedAt);
 assert.ok(finalizer.calls<=C.replay&&finalizer.statements<=C.replay,shape+' finalizer '+JSON.stringify(finalizer)+' under '+C.replay);
 const total=diff(spendOf(world),start);
 assert.ok(total.calls<=cap&&total.statements<=cap,shape+' the whole epoch '+JSON.stringify(total)+' within '+cap);
 assert.ok(stopWrites.length<=Fence.STOP_TRIES+Fence.REPLAY_MAX*Fence.REPLAY_TRIES+Fence.FINALIZERS*Fence.REPLAY_TRIES,shape+' stop writes '+stopWrites.length+' bounded by the booked tables');
 assert.equal(one(world.file,'SELECT owner_state FROM canonical_producer_chain'),'active');
}
// The original attempt that EXHAUSTS the full table inside its callback (a budget stop at the admission edge whose stop writes fail, the chain readable) and whose acknowledgement is lost, then
// REPLAY_MAX unacknowledged retries in the same memory and the finalizer; and the same epoch in FRESH memory (each execution replays the cached steps, its callback is unacknowledged too).
for(const shape of ['transport','cas']){
 const edge=1400,edgeCap=edge*Fence.CHAIN_HEADROOM;
 const world=producerWorld();const launched=await launch(world);
 if(shape==='transport')failAlways(world,text=>STOPPED.test(text));else casLostAlways(world);
 const steps=abortedSameMemory(world);
 const start=spendOf(world);
 const run=await execute(world,launched.epoch,{steps,limitCalls:edge});
 assert.deepEqual(run.result,{state:'dormant',code:'producer_stop_unverified'},shape+' '+JSON.stringify(run.result));
 const full=steps.marks[0];
 // The raw step value also carries the small telemetry observation (AIR-772 decision 9) next to the result; the result itself is unchanged.
 {const {telemetryObs,...value}=full.value;assert.ok(telemetryObs&&typeof telemetryObs==='object','the observation travels with the work result');assert.deepEqual(value,{state:'dormant',code:'producer_stop_unverified'},'the original callback spent its full table and returned dormant');}
 const tableBooked=Fence.STOP_TRIES*C.stop+Fence.READBACK_MAX*C.read;
 assert.ok(full.spent.calls<=C.entry+tableBooked&&full.spent.statements<=C.entry+tableBooked,shape+' original callback '+JSON.stringify(full.spent));
 for(const mark of steps.marks.slice(1))assert.ok(mark.spent.calls<=C.replay&&mark.spent.statements<=C.replay,shape+' same-memory re-invocation '+mark.attempt+' '+JSON.stringify(mark.spent));
 const finalizer=diff(spendOf(world),steps.marks.endedAt);
 assert.ok(finalizer.calls<=C.replay&&finalizer.statements<=C.replay,shape+' finalizer after an exhausted table '+JSON.stringify(finalizer)+' under '+C.replay);
 const total=diff(spendOf(world),start);
 assert.ok(total.calls<=edgeCap&&total.statements<=edgeCap,shape+' same memory: the epoch '+JSON.stringify(total)+' within the real cap '+edgeCap);
 assert.equal(world.created.length,0,'no create: the epoch never handed over');
 // fresh memory
 const fresh=producerWorld();const freshLaunch=await launch(fresh);
 if(shape==='transport')failAlways(fresh,text=>STOPPED.test(text));else casLostAlways(fresh);
 const cache=new Map();
 const freshSteps=()=>({do:async(name,fn)=>{
  if(name==='nonce'||name==='claim'){if(!cache.has(name))cache.set(name,name==='nonce'?crypto.randomUUID():await fn());return cache.get(name);}
  if(name!=='work')return fn();
  try{await fn();}catch{}
  throw new Error('Workflow step aborted');
 }});
 const begin=spendOf(fresh);
 const per=[];
 for(let i=0;i<=Fence.REPLAY_MAX;i++){
  const before=spendOf(fresh);
  const out=await execute(fresh,freshLaunch.epoch,{steps:freshSteps(),limitCalls:edge});
  assert.equal(out.result.state,'dormant',shape+' fresh '+i+' '+JSON.stringify(out.result));
  per.push(diff(spendOf(fresh),before));
 }
 for(const spent of per.slice(1))assert.ok(spent.calls<=C.replay&&spent.statements<=C.replay,shape+' fresh execution (callback and finalizer) '+JSON.stringify(spent)+' under '+C.replay);
 const freshTotal=diff(spendOf(fresh),begin);
 assert.ok(freshTotal.calls<=edgeCap&&freshTotal.statements<=edgeCap,shape+' fresh memory: the epoch '+JSON.stringify(freshTotal)+' within the real cap '+edgeCap);
 assert.equal(fresh.created.length,0,'no create');
}
{
 // 3i. ADR 0238 2.5, near the admission edge: the original attempt's hand-off commits and EVERY create is uncertain (three platform calls and the two revalidations between them), then REPLAY_MAX
 // predecessor re-entries in fresh memory each take the ensure branch (revalidated before the first create, up to CREATE_TRIES creates, never a claim). Each stays under its replay ceiling with its
 // platform calls added, the original under cap - (R_end - booked), and the whole epoch inside the cap for calls (platform calls included) and statements.
 const world=producerWorld();const launched=await launch(world);
 let platform=0;
 world.env.PRODUCER_WORKFLOW={create:async()=>{platform++;throw new Error('transient platform error');}};
 const steps=cachedSteps();
 const start=spendOf(world);
 const original=await execute(world,launched.epoch,{steps});
 assert.equal(original.result.state,'handoff_unverified',JSON.stringify(original.result));
 assert.equal(platform,Fence.CREATE_TRIES,'the original is bounded by CREATE_TRIES');
 const originalSpent=diff(spendOf(world),start);
 const bookedEnd=C.stop+Fence.CREATE_TRIES*C.revalidate;
 assert.ok(originalSpent.calls+platform*C.createPlatformCalls<=cap-(R.calls-bookedEnd)&&originalSpent.statements<=cap-(R.statements-bookedEnd),'near-edge original '+JSON.stringify(originalSpent)+' + '+platform+' creates');
 assert.ok(originalSpent.calls>=cap-R.calls-200,'the original ran close to its admission edge: '+JSON.stringify(originalSpent));
 const chainBefore=rows(world.file,'SELECT owner_epoch,owner_state,claim_nonce,revision FROM canonical_producer_chain')[0];
 for(let i=0;i<Fence.REPLAY_MAX;i++){
  const before=spendOf(world);const platformBefore=platform;
  const out=await execute(world,launched.epoch,{steps});
  assert.equal(out.result.state,'handoff_unverified','predecessor replay '+i+' '+JSON.stringify(out.result));
  const spent=diff(spendOf(world),before);const creates=platform-platformBefore;
  assert.equal(creates,Fence.CREATE_TRIES,'bounded creates in the ensure branch');
  assert.ok(spent.calls+creates*C.createPlatformCalls<=C.replay&&spent.statements<=C.replay,'predecessor replay '+i+' '+JSON.stringify(spent)+' + '+creates+' creates under '+C.replay);
 }
 assert.deepEqual(rows(world.file,'SELECT owner_epoch,owner_state,claim_nonce,revision FROM canonical_producer_chain')[0],chainBefore,'the ensure branch never claims and never moves the epoch or revision');
 const total=diff(spendOf(world),start);
 assert.ok(total.calls+platform*C.createPlatformCalls<=cap&&total.statements<=cap,'the whole epoch '+JSON.stringify(total)+' + '+platform+' creates within '+cap);
}
{
 // 3j. ADR 0238 2.5, SAME memory (the explicit aborted-callback model of slice 4, not the platform scheduler): the hand-off CAS commits, every create is uncertain, and the callback result is
 // UNACKNOWLEDGED; REPLAY_MAX same-memory callback re-invocations and then the body finalizer each take the read-only ensure branch (never the predecessor's marker, claim or unit write).
 // Per execution: D1 calls plus createPlatformCalls per create try under the replay ceiling, statements under it; the whole epoch inside the cap in both dimensions; one deterministic id.
 const world=producerWorld();const launched=await launch(world);
 const ids=[];let platform=0;
 world.env.PRODUCER_WORKFLOW={create:async({id})=>{platform++;ids.push(id);throw new Error('transient platform error');}};
 let writes=0;const probe=world.env.DB;
 world.env.DB=new Proxy(probe,{get(d,p){if(p==='batch')return async list=>{writes++;return d.batch(list);};const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const marks=[];const cache=new Map();
 const steps={do:async(name,fn)=>{
  if(name==='nonce'||name==='claim'){if(!cache.has(name))cache.set(name,name==='nonce'?crypto.randomUUID():await fn());return cache.get(name);}
  if(name!=='work')return fn();
  for(let i=0;i<=Fence.REPLAY_MAX;i++){const before=spendOf(world),platformBefore=platform,writesBefore=writes;let value;try{value=await fn();}catch{}marks.push({attempt:i,spent:diff(spendOf(world),before),creates:platform-platformBefore,writes:writes-writesBefore,value});}
  marks.endedAt={...spendOf(world),platform,writes};
  throw new Error('Workflow step retries exhausted');
 }};
 const start=spendOf(world);
 const run=await execute(world,launched.epoch,{steps});
 assert.equal(run.result.state,'handoff_unverified',JSON.stringify(run.result));
 assert.equal(marks.length,Fence.REPLAY_MAX+1);
 const original=marks[0];
 assert.equal(original.value.state,'handoff_unverified');
 const bookedEnd=C.stop+Fence.CREATE_TRIES*C.revalidate;
 assert.ok(original.spent.calls+original.creates*C.createPlatformCalls<=cap-(R.calls-bookedEnd)&&original.spent.statements<=cap-(R.statements-bookedEnd),'original '+JSON.stringify(original.spent)+' + '+original.creates+' creates');
 const chainAfterOriginal=rows(world.file,'SELECT owner_epoch,owner_state,claim_nonce,revision,handoff_count FROM canonical_producer_chain')[0];
 for(const mark of marks.slice(1)){
  assert.equal(mark.creates,Fence.CREATE_TRIES,'bounded creates per re-invocation '+mark.attempt);
  assert.equal(mark.writes,0,'a same-memory ensure re-invocation writes nothing (no marker, claim, unit or epoch)');
  assert.ok(mark.spent.calls+mark.creates*C.createPlatformCalls<=C.replay&&mark.spent.statements<=C.replay,'re-invocation '+mark.attempt+' '+JSON.stringify(mark.spent)+' + '+mark.creates+' creates under '+C.replay);
 }
 const finalizer={calls:spendOf(world).calls-marks.endedAt.calls,statements:spendOf(world).statements-marks.endedAt.statements,creates:platform-marks.endedAt.platform,writes:writes-marks.endedAt.writes};
 assert.equal(finalizer.creates,Fence.CREATE_TRIES,'bounded creates in the finalizer');assert.equal(finalizer.writes,0);
 assert.ok(finalizer.calls+finalizer.creates*C.createPlatformCalls<=C.replay&&finalizer.statements<=C.replay,'finalizer '+JSON.stringify(finalizer)+' under '+C.replay);
 assert.deepEqual(rows(world.file,'SELECT owner_epoch,owner_state,claim_nonce,revision,handoff_count FROM canonical_producer_chain')[0],chainAfterOriginal,'no claim, marker, unit, epoch or revision change after the original');
 assert.equal(new Set(ids).size,1,'one deterministic successor id');
 const total=diff(spendOf(world),start);
 assert.ok(total.calls+platform*C.createPlatformCalls<=cap&&total.statements<=cap,'the whole epoch '+JSON.stringify(total)+' + '+platform+' creates within '+cap);
}
{
 // 3g. the ORIGINAL attempt runs to the admission edge; its hand-off fails, the failure path verifies the chain and the full table runs with both stop writes failing. The whole terminal path
 // (hand-off attempt, verifying read, two stops, their readbacks) stays inside what is booked for it, and the attempt inside cap - (R_end - booked), for calls and statements.
 const booked=Fence.STOP_TRIES*C.stop+Fence.READBACK_MAX*C.read;
 const world=producerWorld();const launched=await launch(world);
 failAlways(world,text=>/handoff_count=handoff_count\+1/.test(text)||STOPPED.test(text));
 const start=spendOf(world);
 const run=await execute(world,launched.epoch);
 assert.deepEqual(run.result,{state:'dormant',code:'producer_stop_unverified'},JSON.stringify(run.result));
 const end=endPathOf(run,'failed hand-off then the full table');
 assert.ok(end.calls<=booked&&end.statements<=booked,'the terminal path '+JSON.stringify(end)+' within the booked '+booked);
 const original=diff(spendOf(world),start);
 assert.ok(original.calls<=cap-(R.calls-booked)&&original.statements<=cap-(R.statements-booked),'near-cap attempt '+JSON.stringify(original)+' under cap - (R_end - booked)');
}
{
 // 3h. the same terminal path when the readbacks are unreadable after the first failed stop: no second write, the explicit reads are bounded and the spend stays inside the booking
 const booked=Fence.STOP_TRIES*C.stop+Fence.READBACK_MAX*C.read;
 const world=producerWorld();const launched=await launch(world);
 let unreadable=false;
 const inner=world.env.DB;
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='prepare')return text=>{
   const wrap=stmt=>new Proxy(stmt,{get(t,prop){const v=Reflect.get(t,prop,t);if(typeof v!=='function')return v;if(prop==='bind')return(...args)=>wrap(v.apply(t,args));if(['first','all','raw'].includes(prop)&&unreadable&&/^SELECT[\s\S]*FROM canonical_producer_chain/.test(text))return async()=>{throw new Error('read unavailable');};return v.bind(t);}});
   return wrap(d.prepare(text));
  };
  if(p==='batch')return async list=>{if(list.some(item=>STOPPED.test(item?.text||''))){unreadable=true;throw new Error('Network connection lost.');}return d.batch(list);};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const start=spendOf(world);
 const run=await execute(world,launched.epoch,{limitCalls:1400});
 assert.deepEqual(run.result,{state:'dormant',code:'producer_stop_unverified'},JSON.stringify(run.result));
 const end=endPathOf(run,'unreadable readbacks');
 assert.ok(end.calls<=booked&&end.statements<=booked,'unreadable terminal path '+JSON.stringify(end)+' within the booked '+booked);
 void start;
}

// 4. The chain still completes at the default and at a narrow limit with the larger reserve (the feasibility floor is unchanged in kind): no spurious budget infeasibility.
for(const limitCalls of [undefined,3000]){
 const world=producerWorld();
 const out=await driveChain(world,{generation:10,limitCalls});
 assert.equal(out.last.state,'complete',String(limitCalls)+' '+JSON.stringify(out.last));
 assert.ok(!out.reasons.has('producer_budget_infeasible'));
}
// ... and a limit whose headroom cannot hold the floor plus R_end is the one infeasible configuration, judged on the real reserve.
assert.equal(Fence.successorDecision({limitCalls:2*(Fence.CHAIN_FLOOR_D1_STATEMENTS+Fence.CHAIN_END_RESERVE.statements)-2}).reason,'producer_budget_infeasible');
assert.equal(Number(one(producerWorld().file,'SELECT COUNT(*) FROM canonical_producer_chain')),0);
console.log('canonical-producer-epoch-budget: R_end is reserved up front over REPLAY_MAX re-entries, the stop/hand-off and the create; the sum over every attempt of an epoch stays inside the instance cap');
