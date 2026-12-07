// ADR 0238 3.4 (AIR-772 stage 3, PR review P1-1) on the REAL Workflow path: the handoff guard compares the plan of the actual acknowledged open row with the epoch's reference plan. A replan inside the same generation
// (alternating plans A, B, A, B across many epochs) never hands off, even though every epoch consumes units; the stop is the transient `producer_no_progress`, counted by the streak; a stable plan keeps handing off.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,sqlite,producerWorld} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};
const steps={do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()};
const world=producerWorld();
const {env,file}=world;
const ms=Date.parse(AT);
const chainRow=()=>rows(file,"SELECT * FROM canonical_producer_chain WHERE programme_run_id='"+P+"'")[0];
const runEpoch=epoch=>quiet(()=>runProducerWorkflow(env,{programmeRunId:P,epoch},steps,{hold:false,limitCalls:1850}));
const plans={A:"UPDATE published_epg_document SET payload_json=replace(payload_json,'\"actor/a9200\"','\"actor/a200\"') WHERE kind='watchlist'",B:"UPDATE published_epg_document SET payload_json=replace(payload_json,'\"actor/a200\"','\"actor/a9200\"') WHERE kind='watchlist'"};
// the plan the epoch opens is decided by the snapshot's documents: alternate them between epochs
await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:ms});
// epoch 1 under plan A: consumes units and hands off (the reference plan is the one it first opened)
let out=await runEpoch(1);
assert.equal(out.state,'handoff',JSON.stringify(out));
const first=chainRow();
assert.equal(Number(first.owner_epoch),2);
assert.equal(Number(first.progress_pass),1,'the hand-off credited pass 1');
// a stable plan keeps handing off (healthy throughput is not lost)
out=await runEpoch(2);
assert.equal(out.state,'handoff',JSON.stringify(out));
assert.equal(Number(chainRow().recovery_attempts),0);
// plan B, A, B, A, ...: each epoch consumes units inside a DIFFERENT pass than the reference, and none hands off
let epoch=3,stops=0,t=Date.now();
const statuses=[];
for(let i=0;i<6;i++){
 assert.equal(sqlite(file,i%2===0?plans.B:plans.A).status,0);
 const before=chainRow();
 const res=await runEpoch(epoch);
 statuses.push(res.state+(res.code?':'+res.code:''));
 if(res.state==='handoff'){break;}
 assert.deepEqual([res.state,res.code],['stopped','producer_no_progress'],'a replan inside the same generation stops transient: '+JSON.stringify(res));
 stops++;
 const stopped=chainRow();
 assert.equal(stopped.recovery_class,'transient');
 t+=3*3600000*(i+1);
 const again=await Chain.recoverChain(env,{chain:await Chain.readChain(env,P),generation:10,at:new Date(t).toISOString(),nowMs:t,run:await Chain.readChainRun(env,stopped)});
 assert.equal(again.state,'pending',JSON.stringify(again.state));
 epoch=Number(again.chain.owner_epoch);
 void before;
}
assert.equal(stops,6,'six alternating plans, six stops, no hand-off: '+JSON.stringify(statuses));
assert.ok(Number(chainRow().recovery_attempts)>=6,'the streak counts every uncredited restart');
console.log('canonical-producer-plan-discontinuity: a stable plan hands off; alternating plans A,B,A,B over many epochs never hand off and stop transient producer_no_progress');
