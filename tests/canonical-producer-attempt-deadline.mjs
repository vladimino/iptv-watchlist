// AIR-772 stage 2, slice 2 (ADR 0238 decision 2.1): ONE absolute attempt deadline on one clock across the Workflow work step and the driver, on the real Workflow path.
// Time is simulated: the clock jumps when a chosen admitted operation is observed (time passing during the phase that follows its admission). Fixture: canonical-producer-budget-lib.mjs.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import {CHAIN_SLICE_SIZE} from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,producerWorld,driveChain} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow,PRODUCER_STEP_TIMEOUT_MS,PRODUCER_ATTEMPT_PHASE_FLOOR_MS}=await import('../src/canonical-producer-workflow.js');
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};
const steps={do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()};

// Runs ONE instance. `jumps`: [{op, nth, ms}] - when the nth admission of `op` is observed, the clock advances by `ms`. Returns the result and every admitted operation in order,
// with the index at which the first jump fired.
async function runOne(world,epoch,jumps,limitCalls){
 let now=Date.parse(AT);const seen=[];const counts=new Map();let firedAt=null;
 const observe=(op)=>{
  if(op==='end')return;
  seen.push(op);counts.set(op,(counts.get(op)||0)+1);
  for(const j of jumps)if(j.op===op&&counts.get(op)===j.nth&&!j.done){j.done=true;now+=j.ms;if(firedAt===null)firedAt=seen.length;}
 };
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch},steps,{hold:false,observe,clock:()=>now,...(limitCalls?{limitCalls}:{})}));
 return {result,seen,firedAt};
}
const afterJump=out=>out.seen.slice(out.firedAt);
const chainRow=world=>rows(world.file,'SELECT owner_state,owner_epoch,stopped_by,recovery_class FROM canonical_producer_chain')[0];
const EXPIRE=PRODUCER_STEP_TIMEOUT_MS; // far past any allowance

// 1. Time runs out during the snapshot (after the invocation admission): no plan, no receipt page, no unit, no completion; transient `producer_timeout`, not budget-infeasible.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const out=await runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:EXPIRE}]);
 assert.deepEqual(out.result,{state:'stopped',code:'producer_timeout'},JSON.stringify(out.result));
 assert.equal(afterJump(out).filter(op=>['receipt','unit','complete'].includes(op)).length,0,'no expensive phase after the boundary: '+afterJump(out));
 assert.deepEqual(chainRow(world),{owner_state:'stopped',owner_epoch:1,stopped_by:'producer_timeout',recovery_class:'transient'});
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0,'no run opened');
 assert.equal(world.created.length,0);
}

// 2. Time runs out during the receipt drain that follows the plan: the pass is never opened (no unit, no run row), no completion claim.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const out=await runOne(world,launched.epoch,[{op:'receipt',nth:1,ms:EXPIRE}]);
 assert.deepEqual(out.result,{state:'stopped',code:'producer_timeout'},JSON.stringify(out.result));
 assert.equal(afterJump(out).filter(op=>['unit','complete'].includes(op)).length,0);
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0);
}

// 3. Time runs out between units after an acknowledged slice: the instance hands over (reason deadline) with its durable prefix; no unit is evaluated after the boundary and no completion.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const out=await runOne(world,launched.epoch,[{op:'unit',nth:CHAIN_SLICE_SIZE+3,ms:EXPIRE}]);
 assert.equal(out.result.state,'handoff',JSON.stringify(out.result));assert.equal(out.result.reason,'deadline');
 assert.equal(afterJump(out).filter(op=>['unit','complete'].includes(op)).length,0,'no unit or completion after the boundary: '+afterJump(out));
 assert.ok(Number(one(world.file,'SELECT n_applied+n_noop+n_kept+n_failed FROM canonical_producer_run LIMIT 1'))>=CHAIN_SLICE_SIZE,'the acknowledged prefix is kept');
 assert.equal(chainRow(world).owner_epoch,2);assert.equal(world.created.length,1,'the successor is created');
}

// 4. The relative slice deadline passes first (a second pass would continue), then the ABSOLUTE deadline cuts the second pass: a relative-only timer would have started fresh time.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const out=await runOne(world,launched.epoch,[{op:'unit',nth:CHAIN_SLICE_SIZE+3,ms:300000},{op:'unit',nth:CHAIN_SLICE_SIZE+8,ms:260000}],40000);
 assert.equal(out.result.state,'handoff',JSON.stringify(out.result));assert.equal(out.result.reason,'deadline');
 assert.equal(afterJump(out).filter(op=>op==='complete').length,0);
}

// 5. The final completion drain: the first `complete` admission (last instance) is followed by the boundary: no completion claim in that instance; the chain still completes later with a normal clock.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 let epoch=launched.epoch,fired=null;
 for(let i=0;i<80&&fired===null;i++){
  const out=await runOne(world,epoch,[{op:'complete',nth:1,ms:EXPIRE}]);
  if(out.firedAt!==null){
   fired=out;
   assert.notEqual(out.result.state,'complete',JSON.stringify(out.result));
   assert.notEqual(rows(world.file,'SELECT owner_state FROM canonical_producer_chain')[0].owner_state,'complete');
   assert.notEqual(rows(world.file,"SELECT pass_state FROM canonical_producer_run LIMIT 1")[0].pass_state,'passed','no completion claim after the boundary');
  }else if(out.result.state==='handoff')epoch=out.result.epoch;
  else break;
 }
 assert.ok(fired,'the completion boundary was reached');
 const rest=await driveChain(world,{generation:10,recover:true});
 assert.equal(rest.last.state,'complete',JSON.stringify(rest.last));
}

// 6. Normal time: unchanged behaviour (the existing budget test covers the whole chain); a single instance with a clock that never advances reaches its budget handoff, not a deadline.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const out=await runOne(world,launched.epoch,[]);
 assert.equal(out.result.state,'handoff');assert.equal(out.result.reason,'budget');
}
assert.ok(PRODUCER_ATTEMPT_PHASE_FLOOR_MS<PRODUCER_STEP_TIMEOUT_MS);
console.log('canonical-producer-attempt-deadline: the absolute attempt deadline gates snapshot, plan, receipt pages, units, completion and the second pass; typed yields keep the acknowledged prefix passed');
