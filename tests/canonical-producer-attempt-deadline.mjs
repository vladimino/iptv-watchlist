// AIR-772 stage 2, slice 2 (ADR 0238 decision 2.1): ONE absolute attempt deadline on one clock across the Workflow work step and the driver, on the real Workflow path.
// Time is simulated: the clock jumps when a chosen admitted operation is observed (time passing during the phase that follows its admission). Fixture: canonical-producer-budget-lib.mjs.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import {CHAIN_SLICE_SIZE} from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,sqlite,producerWorld,driveChain} from './canonical-producer-budget-lib.mjs';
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

// Real asynchronous delay INSIDE a phase: the world's database is wrapped so that every statement is logged and, once a hook is armed, the first COMPLETED statement matching its pattern
// advances the clock (time spent in that very call). Assertions then read the log and the database, not only the observed admissions.
function timed(world,epochMs){
 const state={now:epochMs,log:[],hooks:[],armed:new Set()};
 const settle=sqlText=>{state.log.push(sqlText);for(const h of state.hooks)if(!h.done&&(h.armedBy===null||state.armed.has(h.armedBy))&&h.pattern.test(sqlText)&&(h.skip=(h.skip??0)-1)<0){h.done=true;state.now+=h.ms;h.at=state.log.length;if(h.run)h.run();}};
 const inner=world.env.DB;
 const wrapStmt=(stmt,sqlText)=>new Proxy(stmt,{get(t,prop){const v=Reflect.get(t,prop,t);
  if(typeof v!=='function')return v;
  if(['all','first','run','raw'].includes(prop))return async(...args)=>{const out=await v.apply(t,args);settle(sqlText);return out;};
  if(prop==='bind')return(...args)=>wrapStmt(v.apply(t,args),sqlText);
  return v.bind(t);}});
 world.env.DB=new Proxy(inner,{get(db,prop){
  if(prop==='prepare')return sqlText=>wrapStmt(db.prepare(sqlText),sqlText);
  if(prop==='batch')return async list=>{const out=await db.batch(list);settle(list.map(item=>item?.text||'').join(' ; '));return out;};
  const v=Reflect.get(db,prop,db);return typeof v==='function'?v.bind(db):v;}});
 return state;
}
async function runTimed(world,epoch,{hooks=[],arms={},limitCalls}={}){
 const clockState=timed(world,Date.parse(AT));
 clockState.hooks=hooks;
 const observe=op=>{if(op==='end')return;for(const [name,when] of Object.entries(arms))if(when===op)clockState.armed.add(name);};
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch},steps,{hold:false,observe,clock:()=>clockState.now,...(limitCalls?{limitCalls}:{})}));
 const after=hook=>clockState.log.slice(hook.at||clockState.log.length);
 return {result,state:clockState,after};
}
const touches=(log,re)=>log.filter(sqlText=>re.test(sqlText)).length;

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

// 7. Real delay inside phases (the review's counterexamples), asserted on actual statements and database state.
{
 // 7a. expiry during the readChain that follows the invocation admission: no snapshot read, no run, no pin.
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const hook={pattern:/FROM canonical_producer_chain/,ms:EXPIRE,armedBy:'inv',done:false};
 const out=await runTimed(world,launched.epoch,{hooks:[hook],arms:{inv:'invocation'}});
 assert.ok(hook.done,'the delay happened');
 assert.deepEqual(out.result,{state:'stopped',code:'producer_timeout'},JSON.stringify(out.result));
 const log=out.after(hook);
 assert.equal(touches(log,/published_epg_document|published_epg_member/),0,'no snapshot read after the boundary');
 assert.equal(touches(log,/(INSERT INTO|UPDATE) canonical_producer_run/),0);
 assert.equal(touches(log,/UPDATE canonical_producer_chain SET[^;]*release_pin/),0,'no release pin');
}
{
 // 7b. expiry during the snapshot (its document read): no pin write, no plan, no run.
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const hook={pattern:/FROM published_epg_document/,ms:EXPIRE,armedBy:'inv',done:false};
 const out=await runTimed(world,launched.epoch,{hooks:[hook],arms:{inv:'invocation'}});
 assert.ok(hook.done,'the delay happened inside the snapshot');
 assert.deepEqual(out.result,{state:'stopped',code:'producer_timeout'},JSON.stringify(out.result));
 const log=out.after(hook);
 assert.equal(touches(log,/UPDATE canonical_producer_chain SET[^;]*release_pin/),0,'no release pin after the boundary');
 assert.equal(touches(log,/(INSERT INTO|UPDATE) canonical_producer_run/),0,'no run');
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0);
}
{
 // 7c. expiry during the final receipt page (after the completion admission): no completion claim, run not passed, chain not complete.
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 let epoch=launched.epoch,hit=null;
 for(let i=0;i<80&&!hit;i++){
  const hook={pattern:/canonical_write_receipt/,ms:EXPIRE,armedBy:'done',done:false};
  const out=await runTimed(world,epoch,{hooks:[hook],arms:{done:'complete'}});
  if(hook.done){
   hit=out;
   assert.notEqual(out.result.state,'complete',JSON.stringify(out.result));
   assert.equal(touches(out.after(hook),/pass_state\s*=\s*'passed'|applied_generation/),0,'no completion claim after the final page returned late');
   assert.notEqual(rows(world.file,'SELECT pass_state FROM canonical_producer_run LIMIT 1')[0].pass_state,'passed');
   assert.notEqual(chainRow(world).owner_state,'complete');
  }else if(out.result.state==='handoff')epoch=out.result.epoch;else break;
 }
 assert.ok(hit,'the final receipt page boundary was reached');
}
{
 // 7d. an expired no-progress attempt whose stop cannot be verified (the authority is held when the stop is attempted) is never reported as a durable stop.
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const hook={pattern:/FROM canonical_producer_chain/,ms:EXPIRE,armedBy:'inv',done:false,run:()=>{const r=sqlite(world.file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1");assert.equal(r.status,0,String(r.stderr));}};
 const out=await runTimed(world,launched.epoch,{hooks:[hook],arms:{inv:'invocation'}});
 assert.ok(hook.done,'the delay and the marker change happened');
 assert.deepEqual(out.result,{state:'dormant',code:'producer_stop_unverified'},JSON.stringify(out.result));
 assert.notEqual(chainRow(world).owner_state,'stopped','no durable stop is recorded');
}
{
 // 7e. time and a budget that cannot fit at once: the time stop wins, never a false `producer_budget_infeasible`.
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 // the second chain UPDATE is the entry marker inside the work step (the first is the claim step)
 const hook={pattern:/UPDATE canonical_producer_chain SET/,ms:EXPIRE,armedBy:null,done:false,skip:1};
 const out=await runTimed(world,launched.epoch,{hooks:[hook],limitCalls:300});
 assert.ok(hook.done,'the delay happened inside the work step');
 assert.deepEqual(out.result,{state:'stopped',code:'producer_timeout'},JSON.stringify(out.result));
 assert.equal(chainRow(world).recovery_class,'transient');
}

{
 // 7f. expiry during the entry read of the work step: the entry marker is never written; time stop, no unit, no run.
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 // chain reads: the claim step reads twice (before and after its fenced write); the entry read is the third
 const hook={pattern:/^SELECT[\s\S]*FROM canonical_producer_chain/,ms:EXPIRE,armedBy:null,done:false,skip:2};
 const out=await runTimed(world,launched.epoch,{hooks:[hook]});
 assert.ok(hook.done,'the delay happened at the entry read');
 assert.deepEqual(out.result,{state:'stopped',code:'producer_timeout'},JSON.stringify(out.result));
 const log=out.after(hook);
 assert.equal(touches(log,/SET lease_expires_at/),0,'no entry write after the boundary');
 assert.equal(touches(log,/(INSERT INTO|UPDATE) canonical_producer_run/),0);
}

// 6. Normal time: unchanged behaviour (the existing budget test covers the whole chain); a single instance with a clock that never advances reaches its budget handoff, not a deadline.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const out=await runOne(world,launched.epoch,[]);
 assert.equal(out.result.state,'handoff');assert.equal(out.result.reason,'budget');
}
// the step timeout the Workflow platform enforces is the value the deadline is computed from: the generated entrypoint literal is pinned to the shared constant.
{
 const {readFileSync}=await import('node:fs');
 const build=readFileSync(new URL('../build.mjs',import.meta.url),'utf8');
 const m=build.match(/name === \\'work\\' \? step\.do\(name, \{ retries: \{ limit: (\d+), delay: \\'10 seconds\\', backoff: \\'exponential\\' \}, timeout: (\d+) \}, fn\)/);
 assert.ok(m,'the work step carries an explicit retry limit and timeout in the generated entrypoint');
 assert.equal(Number(m[2]),PRODUCER_STEP_TIMEOUT_MS);
 const {PRODUCER_STEP_RETRY_LIMIT,REPLAY_MAX}=await import('../src/canonical-producer-fence.js');
 assert.equal(Number(m[1]),PRODUCER_STEP_RETRY_LIMIT,'the configured retry limit is the replay count the end reserve books');
 assert.equal(REPLAY_MAX,PRODUCER_STEP_RETRY_LIMIT);
 assert.ok(PRODUCER_ATTEMPT_PHASE_FLOOR_MS<PRODUCER_STEP_TIMEOUT_MS);
}
console.log('canonical-producer-attempt-deadline: the absolute attempt deadline gates snapshot, plan, receipt pages, units, completion and the second pass; typed yields keep the acknowledged prefix passed');
