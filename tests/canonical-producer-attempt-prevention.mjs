// AIR-772 stage 2 (ADR 0238 decision 2): absolute attempt deadline, verified handoff and first-cause logging on the real Workflow path. Fixture: canonical-producer-budget-lib.mjs.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import {AT,P,one,rows,producerWorld} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow,PRODUCER_STEP_TIMEOUT_MS}=await import('../src/canonical-producer-workflow.js');
const quiet=async fn=>{const log=console.log;const lines=[];console.log=line=>lines.push(String(line));try{return {value:await fn(),lines};}finally{console.log=log;}};

// 1. The deadline is already spent when the first phase would start and nothing is acknowledged: transient `producer_timeout`, never `producer_budget_infeasible`, no work written.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 let calls=0;const t0=Date.now();
 const clock=()=>(calls++===0?t0:t0+PRODUCER_STEP_TIMEOUT_MS);
 const {value}=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},undefined,{hold:false,clock}));
 assert.deepEqual(value,{state:'stopped',code:'producer_timeout'});
 const chain=rows(world.file,'SELECT owner_state,stopped_by,recovery_class FROM canonical_producer_chain')[0];
 assert.deepEqual(chain,{owner_state:'stopped',stopped_by:'producer_timeout',recovery_class:'transient'});
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0,'no work was admitted after the deadline');
 assert.equal(world.created.length,0,'no successor without progress');
}

// 2. An unverified create is never reported as a handoff: the same deterministic id is retried while the chain is still pending at the successor epoch, then the chain is left to the lease.
{
 const world=producerWorld();
 world.env.PRODUCER_WORKFLOW.create=async({id,params})=>{world.created.push({id,params});throw new Error('platform_unavailable');};
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const {value,lines}=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},undefined,{hold:false,limitCalls:1700}));
 assert.equal(value.state,'handoff_unverified',JSON.stringify(value));
 const ids=new Set(world.created.map(item=>item.id));
 assert.equal(ids.size,1,'every retry uses the same deterministic instance id');
 const chain=rows(world.file,'SELECT owner_state,owner_epoch FROM canonical_producer_chain')[0];
 assert.deepEqual(chain,{owner_state:'pending',owner_epoch:2},'the chain stays pending at the successor epoch for the lease takeover');
 assert.ok(lines.some(line=>/canonical_producer_handoff_unverified/.test(line)),'the unverified create is logged once');
}

// 3. First-cause line: a thrown error is logged with a bounded allowlist and still propagates unchanged.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 world.failBatch=list=>list.some(item=>/handoff_count=handoff_count\+1/.test(item?.text||""));
 const {lines,value}=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},undefined,{hold:false}).then(r=>r,e=>({thrown:e})));
 const line=lines.map(l=>{try{return JSON.parse(l);}catch{return null;}}).find(l=>l?.event==='canonical_producer_work_failed');
 assert.ok(value?.thrown,"the failure propagates");{assert.ok(line,'first-cause line emitted');assert.equal(line.epoch,1);assert.ok(Object.keys(line).every(k=>['event','name','code','d1','instance','epoch'].includes(k)));}
}
console.log('canonical-producer-attempt-prevention: attempt deadline, verified handoff and first-cause line passed');
