// AIR-772 stage 2, slice 3 (ADR 0238 decision 2.3): ONE D5 budget across all attempts of an epoch. The end path is reserved up front as
// R_end = entry + REPLAY_MAX x r_replay + STOP_TRIES x r_stop + READBACK_MAX x r_read + CREATE_TRIES x r_create, over calls and statements separately; the work admission ceiling is
// the instance cap minus R_end. Fixture: canonical-producer-budget-lib.mjs on the real Workflow path.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,producerWorld,driveChain} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
const C=Fence.CHAIN_COST;
const cap=Fence.CHAIN_HEADROOM*Fence.CHAIN_SUBREQUEST_LIMIT;
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};

// 1. The formula: every term is present, calls and statements are separate (a create is a platform call, not a D1 statement), and nothing is the former flat 80.
{
 const d1=C.entry+Fence.REPLAY_MAX*C.replay+Fence.STOP_TRIES*C.stop+Fence.READBACK_MAX*C.read;
 assert.deepEqual({...Fence.endReserve()},{calls:d1+Fence.CREATE_TRIES*C.createPlatformCalls,statements:d1});
 assert.deepEqual({...Fence.CHAIN_END_RESERVE},{...Fence.endReserve()});
 assert.equal(Fence.REPLAY_MAX,5);assert.equal(Fence.CREATE_TRIES,Fence.CHAIN_CREATE_ATTEMPTS);
 assert.ok(Fence.CHAIN_END_RESERVE.calls>Fence.CHAIN_END_RESERVE.statements,'the create platform calls are booked on calls only');
 // a re-entry is booked at its own ceiling REPLAY_MAX times: dropping the replay term would shrink the reserve by exactly that much
 assert.ok(Fence.CHAIN_END_RESERVE.statements>=Fence.REPLAY_MAX*C.replay+C.entry+C.stop);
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

// 2. Measured end path (a stop and a hand-off, on the real Workflow): the real calls and statements from the end write to the end of the instance stay under their ceilings.
async function measured(name,limitCalls,pattern){
 const world=producerWorld();const m=world.meter;
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 let at=null,end=null;
 const inner=world.env.DB;
 world.env.DB=new Proxy(inner,{get(d,p){if(p==='batch')return async list=>{if(at===null&&list.some(item=>pattern.test(item?.text||'')))at={calls:m.calls,statements:m.statements};return d.batch(list);};const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const out=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},{do:(n,f)=>n==='nonce'?Promise.resolve(crypto.randomUUID()):f()},{hold:false,...(limitCalls?{limitCalls}:{}),observe:(op,detail,spent)=>{if(op==='end')end=spent;}}));
 assert.ok(at&&end,name+': the end write and the end of the instance were observed');
 return {out,calls:end.calls-at.calls,statements:end.statements-at.statements,created:world.created.length};
}
{
 const stop=await measured('stop',300,/UPDATE canonical_producer_chain SET owner_state='stopped'/);
 assert.deepEqual(stop.out,{state:'stopped',code:'producer_budget_infeasible'});
 assert.ok(stop.calls<=C.stop&&stop.statements<=C.stop,'stop '+stop.calls+'/'+stop.statements+' under '+C.stop);
 const hand=await measured('handoff',undefined,/handoff_count=handoff_count\+1/);
 assert.equal(hand.out.state,'handoff');assert.equal(hand.created,1);
 assert.ok(hand.calls<=C.stop&&hand.statements<=C.stop,'hand-off '+hand.calls+'/'+hand.statements+' under '+C.stop);
}

// 3. Cumulative spend across every attempt of ONE epoch. The original attempt runs to the admission edge and dies at its hand-off (the response is lost); the platform then re-enters the
// step REPLAY_MAX times in fresh memory. A re-entry never trusts a fresh meter as a fresh allowance: the sum over all attempts stays inside the instance cap, each re-entry inside its
// ceiling, the epoch ends stopped `producer_work_replayed`, and nothing is written twice.
{
 const world=producerWorld();const m=world.meter;
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const cache=new Map();
 const steps={do:async(name,fn)=>{if(cache.has(name))return cache.get(name);const value=name==='nonce'?crypto.randomUUID():await fn();cache.set(name,value);return value;}};
 world.failBatch=list=>list.some(item=>/handoff_count=handoff_count\+1/.test(item?.text||''));
 const start={calls:m.calls,statements:m.statements};
 let attemptEnd=null;
 await assert.rejects(()=>quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps,{hold:false,observe:(op,detail,spent)=>{if(op==='end')attemptEnd=spent;}})),error=>error?.code==='producer_transport');
 const original={calls:m.calls-start.calls,statements:m.statements-start.statements};
 assert.ok(original.calls>cap-Fence.CHAIN_END_RESERVE.calls-800,'the original attempt ran to the admission edge: '+original.calls);
 assert.ok(original.calls<=cap-Fence.CHAIN_END_RESERVE.calls+C.stop,'the original attempt stayed under cap - R_end (+ its own failed end write)');
 // every re-entry but the last also loses its own stop (a failed fenced write): each is a full re-entry at its own ceiling, none a fresh allowance
 let last=null;
 for(let i=0;i<Fence.REPLAY_MAX;i++){
  const final=i===Fence.REPLAY_MAX-1;
  world.failBatch=final?null:list=>list.some(item=>/SET owner_state='stopped'/.test(item?.text||''));
  const before={calls:m.calls,statements:m.statements};
  if(final)last=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps,{hold:false}));
  else await assert.rejects(()=>quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps,{hold:false})),error=>error?.code==='producer_transport','re-entry '+i);
  const spent={calls:m.calls-before.calls,statements:m.statements-before.statements};
  assert.ok(spent.calls<=C.replay&&spent.statements<=C.replay,'re-entry '+i+' spent '+spent.calls+'/'+spent.statements+' under its ceiling '+C.replay);
 }
 assert.deepEqual(last,{state:'stopped',code:'producer_work_replayed'});
 const total={calls:m.calls-start.calls,statements:m.statements-start.statements};
 assert.ok(total.calls<=cap&&total.statements<=cap,'the epoch, all attempts together: '+total.calls+'/'+total.statements+' within '+cap);
 assert.deepEqual(rows(world.file,'SELECT owner_state,stopped_by,recovery_class,owner_epoch FROM canonical_producer_chain')[0],{owner_state:'stopped',stopped_by:'producer_work_replayed',recovery_class:'transient',owner_epoch:1});
 assert.equal(world.created.length,0,'the lost hand-off created no successor');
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
