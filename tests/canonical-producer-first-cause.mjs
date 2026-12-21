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
// 2. A PHASE failure (the chain read of the work step throws): one line at the failure site, first:true, phase `chain_read`, epoch and the deterministic instance id, name and D1 category, nothing from the message, an id or
// SQL. The stop mapping is the one of the failure class (unchanged by this slice).
{
 const {world,launched}=await startWorld();
 const f=fault(/FROM canonical_producer_chain/,transport);
 const out=await run(world,launched.epoch,[f]);
 assert.equal(f.fired,1);
 assert.equal(out.causes.length,1,'exactly one first cause: '+lines.slice(out.from).join('|').slice(0,500));
 const [line]=out.causes;
 assert.deepEqual({phase:line.phase,name:line.name,d1:line.d1,mapped:line.mapped,epoch:line.epoch,instance:line.instance,first:line.first},{phase:'chain_read',name:'TypeError',d1:'D1_ERROR',mapped:'producer_run_unreadable',epoch:launched.epoch,instance:Fence.producerInstanceId(P,launched.epoch),first:true});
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
 assert.deepEqual([out.causes[0].first,out.causes[0].phase,out.causes[0].mapped],[true,'chain_read','producer_run_unreadable']);
 const follow=out.causes.slice(1);
 assert.ok(follow.length>=1&&out.causes.length<=MAX_CAUSE_LINES,'bounded follow-ups: '+out.causes.length);
 for(const line of follow){assert.equal(line.first,false);assert.equal(line.phase,'stop');assert.equal(line.firstMapped,'producer_run_unreadable');assert.equal(line.firstPhase,'chain_read');}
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
 assert.ok(out.causes.some(line=>line.first===false&&line.phase==='stop'&&line.firstPhase==='chain_read'),'a failed readback is a follow-up naming the original: '+JSON.stringify(out.causes));
}
// 6. The pre-work inconsistent-schema stop (review of slice 7, P1-1): the recorder exists before the first possible use. The probe itself ARMS the faults (the stop runs before `observe('invocation')`), the test asserts the
// probe ran and that each intended fault fired on its own operation. The schema reason is the FIRST cause (logged before the stop), so a failed stop is never misidentified as the first cause.
const SCHEMA_REASON='producer_outcome_schema_invalid';
const inconsistentProbe=(world,onProbe)=>{
 const inner=world.env.DB;
 world.env.DB=new Proxy(inner,{get(d,p){if(p==='prepare')return sql=>/canonical_producer_outcome%/.test(sql)?{first:async()=>{onProbe();return {version:1,version_type:'integer',objects:3,table_sql:null,indexes:0,triggers:0};}}:d.prepare(sql);const v=d[p];return typeof v==='function'?v.bind(d):v;}});
};
{
 // 6a. persistent unreadability: the stop write and every readback fail.
 const {world,launched}=await startWorld();
 // the stop's own write fails first; only then does every readback fail (stopChain reads the chain itself before it writes)
 const readback=fault(/FROM canonical_producer_chain/,transport,99);
 const stopWrite=fault(/UPDATE canonical_producer_chain SET owner_state='stopped'/,()=>{readback.armed=true;return Object.assign(new Error('lost ack secret'),{code:'producer_transport'});},99);
 let probes=0;
 inconsistentProbe(world,()=>{probes++;stopWrite.armed=true;});
 const before=world.meter.calls;
 const out=await run(world,launched.epoch,[stopWrite,readback]);
 assert.equal(probes,1,'the inconsistent probe ran once');
 assert.ok(stopWrite.fired>=1&&readback.fired>=1,'both faults fired on their own operations: '+[stopWrite.fired,readback.fired]);
 assert.ok(out.result&&typeof out.result==='object'&&!(out.result instanceof Error),'the Workflow promise resolved: '+JSON.stringify(out.result));
 assert.deepEqual([out.result.state,out.result.code],['dormant','producer_stop_unverified'],JSON.stringify(out.result));
 assert.deepEqual([out.causes[0].first,out.causes[0].phase,out.causes[0].reason],[true,'schema',SCHEMA_REASON],'the schema reason is the first cause: '+JSON.stringify(out.causes));
 assert.ok(out.causes.length<=MAX_CAUSE_LINES&&out.causes.slice(1).every(line=>line.first===false&&line.firstPhase==='schema'),JSON.stringify(out.causes));
 assert.ok(stopWrite.fired<=4&&readback.fired<=6,'the stop and readback stay inside the reduced table: '+[stopWrite.fired,readback.fired]);
 assert.ok(!lines.slice(out.from).join('').includes('lost ack secret'));
 assert.equal(one(world.file,"SELECT COALESCE(stopped_by,'none') FROM canonical_producer_chain"),'none','no stop was written');
}
{
 // 6b. committed stop with a LOST acknowledgement: the stop batch commits, its answer is lost, the readback succeeds and certifies the exact stored cause.
 const {world,launched}=await startWorld();
 let probes=0,armed=false,lost=0;
 inconsistentProbe(world,()=>{probes++;armed=true;});
 const inner=world.env.DB;
 // statements keep their SQL through `bind`, and `batch` receives the raw ones
 const wrap=(raw,sql)=>new Proxy(raw,{get(t,p){if(p==='__raw')return t;if(p==='__sql')return sql;if(p==='bind')return (...args)=>wrap(t.bind(...args),sql);const v=t[p];return typeof v==='function'?v.bind(t):v;}});
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='prepare')return sql=>wrap(d.prepare(sql),sql);
  if(p==='batch')return async list=>{const out=await d.batch(list.map(item=>item.__raw??item));if(armed&&lost===0&&list.some(item=>/owner_state='stopped'/.test(item.__sql||''))){lost++;throw Object.assign(new Error('lost ack secret'),{code:'producer_transport'});}return out;};
  const v=d[p];return typeof v==='function'?v.bind(d):v;
 }});
 const from=lines.length;
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps,{hold:false}));
 const causes=causesSince(from);
 assert.equal(probes,1);assert.equal(lost,1,'the stop batch committed and its acknowledgement was lost');
 assert.deepEqual([result.state,result.code],['stopped',SCHEMA_REASON],JSON.stringify(result));
 assert.equal(one(world.file,'SELECT stopped_by FROM canonical_producer_chain'),SCHEMA_REASON,'the stored cause is exact');
 assert.equal(causes.filter(line=>line.first===true).length,1);assert.deepEqual([causes[0].phase,causes[0].reason],['schema',SCHEMA_REASON]);
 assert.ok(causes.length<=MAX_CAUSE_LINES);
}
// 7. The REAL default Film writer fails on D1 (a read of its own control table throws): the raw name and D1 category survive the applier boundary, one `unit` line, the stored stopped_by is the unchanged mapping, no leak.
{
 const {world,launched}=await startWorld();
 const f=fault(/FROM film_metadata_provenance_control/,()=>new TypeError('D1_ERROR: secret SELECT film:tmdb:1 Bearer abc'));
 const out=await run(world,launched.epoch,[f]);
 assert.equal(f.fired,1);
 assert.equal(out.causes.length,1,lines.slice(out.from).join('|').slice(0,400));
 const [line]=out.causes;
 assert.deepEqual([line.phase,line.name,line.d1,line.kind,line.mapped,line.first],['unit','TypeError','D1_ERROR','film_facts','film_person_unavailable',true]);
 assert.equal(out.result.state,'stopped');assert.equal(out.result.code,'film_person_unavailable');
 assert.equal(one(world.file,"SELECT stopped_by FROM canonical_producer_run WHERE run_key LIKE 'epg:%'"),'film_person_unavailable','the stored stopped_by is unchanged');
 assert.ok(!/secret|film:tmdb|SELECT|Bearer/.test(lines.slice(out.from).join('')));
 assert.ok(Object.keys(line).every(key=>ALLOWED.includes(key)));
}
// 8. The REAL Person writer fails on D1 after every Film applied: a `person_mutation` unit line from the real catch.
{
 const {world,launched}=await startWorld();
 const f=fault(/FROM canonical_revision WHERE kind='person'/,()=>new TypeError('D1_ERROR: secret person:x'));
 const out=await run(world,launched.epoch,[f]);
 assert.equal(f.fired,1);
 assert.equal(out.causes.length,1,lines.slice(out.from).join('|').slice(0,400));
 assert.deepEqual([out.causes[0].phase,out.causes[0].name,out.causes[0].d1,out.causes[0].kind,out.causes[0].first],['unit','TypeError','D1_ERROR','person_mutation',true]);
 assert.equal(out.result.code,'film_person_unavailable');
 assert.ok(!lines.slice(out.from).join('').includes('secret'));
}
// 9. Distinct NAMED Workflow phases keep their own phase (no `step` fallback): the pin write throws -> `pin` (test 2 covered `chain_read`); the unreadable membership marker refuses the snapshot -> `snapshot`
// (a named terminal refusal is logged where it is classified, not an expected supersession).
{
 const {world,launched}=await startWorld();
 const f=fault(/SET release_pin/,transport);
 const out=await run(world,launched.epoch,[f]);
 assert.equal(out.causes.length,1);assert.deepEqual([out.causes[0].phase,out.causes[0].first,out.causes[0].d1],['pin',true,'D1_ERROR']);
}
{
 const {world,launched}=await startWorld();
 const f=fault(/FROM watchlist_membership_authority/,transport);
 const out=await run(world,launched.epoch,[f]);
 assert.equal(out.result.state,'dormant');assert.equal(out.result.code,'producer_membership_marker_unreadable');
 assert.equal(out.causes.length,1,lines.slice(out.from).join('|').slice(0,300));assert.deepEqual([out.causes[0].phase,out.causes[0].first,out.causes[0].name,out.causes[0].d1,out.causes[0].reason],['snapshot',true,'TypeError','D1_ERROR','producer_membership_marker_unreadable'],'the raw name and D1 category and the named reason survive the snapshot catch');
}
// 10. The driver's own stop commit fails after a real unit failure: the swallowed error is a bounded follow-up that names the original (`unit`), never the first cause.
{
 const {world,launched}=await startWorld();
 const unit=fault(/FROM film_metadata_provenance_control/,()=>new TypeError('D1_ERROR: secret'));
 const driverStop=fault(/UPDATE canonical_producer_run SET[^;]*pass_state='stopped'/,()=>new TypeError('D1_ERROR: stop secret'),99);
 const out=await run(world,launched.epoch,[unit,driverStop]);
 assert.ok(driverStop.fired>=1,'the driver stop commit was attempted and failed');
 assert.equal(out.causes.filter(line=>line.first===true).length,1);
 assert.deepEqual([out.causes[0].first,out.causes[0].phase],[true,'unit']);
 const follow=out.causes.find(line=>line.first===false&&line.phase==='stop');
 assert.ok(follow,'the swallowed stop failure is a follow-up: '+JSON.stringify(out.causes));
 assert.deepEqual([follow.firstMapped,follow.firstPhase],['film_person_unavailable','unit']);
 assert.ok(out.causes.length<=MAX_CAUSE_LINES);assert.ok(!lines.slice(out.from).join('').includes('stop secret'));
}
// 11. The completion path: the completion write throws on the final epoch -> `complete` (with a chain gate the chain completion is part of the pass completion batch), logged once (the outer catches find the same throw already logged).
{
 const {world,launched}=await startWorld();
 const f=fault(/SET owner_state='complete'/,transport);
 let epoch=launched.epoch,out=null;
 for(let i=0;i<30;i++){
  out=await run(world,epoch,[f]);
  if(f.fired||out.result.state!=='handoff')break;
  epoch=out.result.epoch;
 }
 assert.equal(f.fired,1,'the completion write was reached');
 const phases=out.causes.map(line=>line.phase);
 assert.deepEqual(phases.filter(phase=>phase==='complete'),['complete'],'logged once at the completion: '+JSON.stringify(out.causes));
 assert.equal(out.causes.filter(line=>line.first===true).length,1);
}
// 12. A named identity refusal of the snapshot (the identity reads fail): the raw cause and the named reason are logged before the identity stop; the chain stop keeps its mapping.
{
 const {world,launched}=await startWorld();
 const f=fault(/FROM film_external_id WHERE s/,transport);
 const out=await run(world,launched.epoch,[f]);
 assert.equal(f.fired,1);
 assert.equal(out.result.code,'producer_identity_unreadable',JSON.stringify(out.result));
 assert.deepEqual([out.causes[0].phase,out.causes[0].first,out.causes[0].name,out.causes[0].d1,out.causes[0].reason],['snapshot',true,'TypeError','D1_ERROR','producer_identity_unreadable'],JSON.stringify(out.causes));
 assert.equal(out.causes.filter(line=>line.first===true).length,1);
}
// 13. The receipt drain fails: logged ONCE (phase `receipt`, mapped to the drain's own `receipt_state_conflict` classification), never duplicated by the scope or the outer step handler. The drain classifies its read failure itself, so the raw name stays the wrapper's.
{
 const {world,launched}=await startWorld();
 const f=fault(/SELECT request_id FROM canonical_write_receipt WHERE origin='epg'/,transport);
 const out=await run(world,launched.epoch,[f]);
 assert.equal(f.fired,1,'the receipt read was reached');
 assert.equal(out.causes.filter(line=>line.first===true).length,1);
 assert.deepEqual(out.causes.filter(line=>line.first===true).map(line=>line.phase),['receipt'],JSON.stringify(out.causes));assert.equal(out.causes.length,1,'one line: '+JSON.stringify(out.causes));
}
console.log('canonical-producer-first-cause: the first failure of an execution is logged once and allowlisted, later stop and readback failures are bounded follow-ups that name it, the stop mapping is unchanged');
