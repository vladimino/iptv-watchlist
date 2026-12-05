// AIR-772 stage 2, slice 7 (ADR 0238 decision 2.7): FIRST-CAUSE retention on the real Workflow path. The first failure of a work execution is logged ONCE where it happened, as a bounded allowlisted
// `canonical_producer_failure_cause` line (error name, D1 category, unit kind, epoch, instance, pass, phase); a later failure (the stop or its readback) is a bounded follow-up that names the ORIGINAL cause and
// never replaces it. The `stopped_by` mapping, the recovery policy, the schema, the lease and the budget are untouched. The unit-level cases are in canonical-producer-driver.mjs (section 16).
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,producerWorld} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
const {MAX_CAUSE_LINES}=await import('../src/canonical-producer-driver.js');
const lines=[];
const quiet=async fn=>{const log=console.log;console.log=line=>lines.push(String(line));try{return await fn();}finally{console.log=log;}};
const steps={do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()};
const causesSince=from=>lines.slice(from).filter(line=>line.includes('canonical_producer_failure_cause')).map(line=>JSON.parse(line));
const ALLOWED=['event','phase','name','d1','kind','passNo','mapped','epoch','instance','first','firstMapped','firstPhase'];
const startWorld=async()=>{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 return {world,launched};
};
// Faults: once armed (at the first admitted operation of the work step), the next statement PREPARED that matches `re` throws `make()`; each fault fires at most `times` times.
function inject(world,faults){
 const inner=world.env.DB;
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='prepare')return sql=>{for(const fault of faults){if(fault.armed&&fault.fired<fault.times&&fault.re.test(sql)){fault.fired++;throw fault.make();}}return d.prepare(sql);};
  const v=d[p];return typeof v==='function'?v.bind(d):v;
 }});
}
const fault=(re,make,times=1)=>({re,make,times,fired:0,armed:false});
async function run(world,epoch,faults){
 inject(world,faults);
 const from=lines.length;
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch},steps,{hold:false,observe:op=>{if(op==='invocation')for(const f of faults)f.armed=true;}}));
 return {result,from,causes:causesSince(from)};
}
const transport=()=>Object.assign(new TypeError('D1_ERROR: secret SELECT film:tmdb:100 Bearer abc'),{code:'producer_transport'});
const plain=()=>new Error('boom secret');

// 1. A healthy execution logs no cause line.
{
 const {world,launched}=await startWorld();
 const out=await run(world,launched.epoch,[]);
 assert.ok(['complete','handoff'].includes(out.result.state),JSON.stringify(out.result));
 assert.equal(out.causes.length,0);
}
// 2. A PHASE failure (the chain read of the work step throws): one line at the failure site, first:true, phase `step`, epoch and the deterministic instance id, name and D1 category, nothing from the message, an id or
// SQL. The stop mapping is the one of the failure class (unchanged by this slice).
{
 const {world,launched}=await startWorld();
 const f=fault(/FROM canonical_producer_chain/,transport);
 const out=await run(world,launched.epoch,[f]);
 assert.equal(f.fired,1);
 assert.equal(out.causes.length,1,'exactly one first cause: '+lines.slice(out.from).join('|').slice(0,500));
 const [line]=out.causes;
 assert.deepEqual({phase:line.phase,name:line.name,d1:line.d1,mapped:line.mapped,epoch:line.epoch,instance:line.instance,first:line.first},{phase:'step',name:'TypeError',d1:'D1_ERROR',mapped:'producer_run_unreadable',epoch:launched.epoch,instance:Fence.producerInstanceId(P,launched.epoch),first:true});
 assert.ok(Object.keys(line).every(key=>ALLOWED.includes(key)));
 assert.ok(!/secret|film:tmdb|SELECT|Bearer/.test(lines.slice(out.from).join('')),'no message, id or SQL text');
 assert.equal(out.result.state,'stopped');assert.equal(out.result.code,'producer_run_unreadable','stopped_by keeps its mapping (the wrapper class); the raw name and D1 category come from the wrapped cause');
}
// 3. A plain Error without any code is wrapped by the store like any raw failure: the line keeps the wrapper class and the raw name, never the message, and the stop mapping is that class (unchanged). The
// `unclassified` marker for a code outside the classification is covered at the unit boundary (canonical-producer-driver.mjs, section 16).
{
 const {world,launched}=await startWorld();
 const out=await run(world,launched.epoch,[fault(/FROM canonical_producer_chain/,plain)]);
 assert.equal(out.causes.length,1);assert.equal(out.causes[0].mapped,'producer_run_unreadable');assert.equal(out.causes[0].name,'Error');assert.equal(out.causes[0].d1,undefined);
 assert.equal(out.result.code,'producer_run_unreadable');
 assert.ok(!lines.slice(out.from).join('').includes('boom secret'));
}
// 4. A TERMINAL failure after the first one: the stop write itself fails. The original cause stays the first line; later failures are bounded follow-ups that name it (`firstMapped`, `firstPhase`) and never replace
// it, capped at MAX_CAUSE_LINES. Nothing is logged twice as a first cause. The result is the honest unverified outcome of slice 4.
{
 const {world,launched}=await startWorld();
 const first=fault(/FROM canonical_producer_chain/,transport);
 const stopWrite=fault(/stopped_by\s*=/,()=>Object.assign(new Error('stop failed secret'),{code:'producer_cas_lost'}),99);
 const out=await run(world,launched.epoch,[first,stopWrite]);
 assert.ok(stopWrite.fired>=1,'the stop write was attempted and failed');
 assert.equal(out.causes.filter(line=>line.first===true).length,1,'one first cause');
 assert.deepEqual([out.causes[0].first,out.causes[0].phase,out.causes[0].mapped],[true,'step','producer_run_unreadable']);
 const follow=out.causes.slice(1);
 assert.ok(follow.length>=1&&out.causes.length<=MAX_CAUSE_LINES,'bounded follow-ups: '+out.causes.length);
 for(const line of follow){assert.equal(line.first,false);assert.equal(line.phase,'stop');assert.equal(line.firstMapped,'producer_run_unreadable');assert.equal(line.firstPhase,'step');}
 assert.ok(!lines.slice(out.from).join('').includes('stop failed secret'));
 assert.ok(out.result.state==='dormant'||out.result.state==='stopped',JSON.stringify(out.result));
}
// 5. A failure of the stop's own readback is a follow-up too, never the first cause when an earlier failure exists, and the line count stays bounded however many reads fail.
{
 const {world,launched}=await startWorld();
 const first=fault(/FROM canonical_producer_chain/,transport,50);
 const out=await run(world,launched.epoch,[first]);
 assert.equal(out.causes.filter(line=>line.first===true).length,1);
 assert.ok(out.causes.length<=MAX_CAUSE_LINES,'bounded: '+out.causes.length);
 assert.ok(out.causes.some(line=>line.first===false&&line.phase==='stop'&&line.firstPhase==='step'),'a failed readback is a follow-up naming the original: '+JSON.stringify(out.causes));
}
console.log('canonical-producer-first-cause: the first failure of an execution is logged once and allowlisted, later stop and readback failures are bounded follow-ups that name it, the stop mapping is unchanged');
