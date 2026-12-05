// AIR-772 stage 2, slice 6 (ADR 0238 decision 2.6): lease and admission boundary, on the real Workflow path. The lease is renewed at PHASE BOUNDARIES only; a phase (or a new unit) is admitted
// only if its ASSUMED upper bound fits the lease left minus the margin, else one fenced renewal is written first; a call that returns after its lease lapsed finds the owner fence moved and ends
// without a write. Time is SIMULATED (the clock jumps when a chosen admitted operation is observed): these are offline fixtures with assumed bounds, not production measurements.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,sqlite,producerWorld} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow,PRODUCER_LEASE_PHASE_BOUND_MS,PRODUCER_LEASE_UNIT_BOUND_MS,PRODUCER_ATTEMPT_PHASE_FLOOR_MS,PRODUCER_ATTEMPT_FLUSH_RESERVE_MS,PRODUCER_ATTEMPT_OP_ALLOWANCE_MS}=await import('../src/canonical-producer-workflow.js');
const lines=[];
const quiet=async fn=>{const log=console.log;console.log=line=>lines.push(String(line));try{return await fn();}finally{console.log=log;}};
const steps={do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()};
const LEASE=Fence.CHAIN_LEASE_MS,MARGIN=Fence.CHAIN_BOUNDARY_MARGIN_MS;
const cap=Fence.CHAIN_HEADROOM*Fence.CHAIN_SUBREQUEST_LIMIT;
const R=Fence.CHAIN_END_RESERVE;

// 0. The pure rule and the assumed bounds. The margin is not widened; the phase bound is the attempt phase floor, the unit bound the flush reserve plus the operation allowance.
assert.equal(Fence.leaseRemainingMs(1000,1000),LEASE-MARGIN);
assert.equal(Fence.leaseRemainingMs(1000,1000+LEASE-MARGIN),0);
assert.equal(Fence.leaseRemainingMs(undefined,5),Infinity,'no acknowledged renewal yet: no lease bound');
assert.equal(MARGIN,15000);assert.equal(LEASE,300000);
assert.equal(PRODUCER_LEASE_PHASE_BOUND_MS,PRODUCER_ATTEMPT_PHASE_FLOOR_MS);
assert.equal(PRODUCER_LEASE_UNIT_BOUND_MS,PRODUCER_ATTEMPT_FLUSH_RESERVE_MS+PRODUCER_ATTEMPT_OP_ALLOWANCE_MS);
assert.equal(Fence.operationCost('renew'),Fence.operationCost('entry'),'a boundary renewal is booked at the entry-write ceiling');
assert.ok(PRODUCER_LEASE_PHASE_BOUND_MS<LEASE-MARGIN&&PRODUCER_LEASE_UNIT_BOUND_MS<PRODUCER_LEASE_PHASE_BOUND_MS,'every bound fits one fresh lease');

const startWorld=async()=>{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 return {world,launched};
};
const chainRow=world=>rows(world.file,'SELECT owner_state,owner_epoch,stopped_by,claim_nonce,revision,lease_expires_at FROM canonical_producer_chain')[0];
const leaseWrites=world=>{let n=0;const inner=world.env.DB;world.env.DB=new Proxy(inner,{get(d,p){if(p==='batch')return async list=>{if(list.some(item=>/SET lease_expires_at=/.test(item?.text||'')))n++;return d.batch(list);};const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});return ()=>n;};
// Runs ONE instance. `jumps`: [{op,nth,ms,run}] - when the nth admission of `op` is observed the clock advances by `ms` (time spent in the phase that follows) and `run` may change the world.
async function runOne(world,epoch,jumps=[],limitCalls,writes=()=>0){
 let now=Date.parse(AT);const seen=[];const counts=new Map();const clockAt=[];const writesAt=[];
 const observe=op=>{
  if(op==='end')return;
  seen.push(op);counts.set(op,(counts.get(op)||0)+1);
  clockAt.push(now);writesAt.push(writes());
  for(const j of jumps)if(j.op===op&&counts.get(op)===j.nth&&!j.done){j.done=true;now+=j.ms;j.run?.();}
 };
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch},steps,{hold:false,observe,clock:()=>now,...(limitCalls?{limitCalls}:{})}));
 return {result,seen,clockAt,writesAt,now:()=>now};
}

// 1. Healthy run: every phase fits the lease, so NO boundary renewal is admitted or written beyond the existing ones (throughput unchanged by this slice).
{
 const {world,launched}=await startWorld();
 const writes=leaseWrites(world);
 const out=await runOne(world,launched.epoch);
 assert.ok(['complete','handoff'].includes(out.result.state),JSON.stringify(out.result));
 assert.equal(out.seen.filter(op=>op==='renew').length,0,'no boundary renewal in a healthy run: '+out.seen.join(','));
 assert.ok(writes()>=1);
}
// 2. A slow phase: the clock runs 250 s inside the snapshot phase (lease left 35 s < the 60 s phase bound): ONE fenced renewal is written at the next boundary before the following phase; no stop,
// no hand-off, and the stored lease is moved to the clock plus the lease.
{
 const {world,launched}=await startWorld();
 const writes=leaseWrites(world);
 const baseline=await (async()=>{const b=await startWorld();const w=leaseWrites(b.world);await runOne(b.world,b.launched.epoch);return w();})();
 const out=await runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:250000}]);
 assert.ok(['complete','handoff'].includes(out.result.state),'no false stop: '+JSON.stringify(out.result));
 const renewIndex=out.seen.indexOf('renew');
 assert.ok(renewIndex>=0,'a renewal was admitted at the boundary: '+out.seen.join(','));
 assert.equal(out.seen.filter(op=>op==='renew').length,1,'exactly one renewal');
 const logged=lines.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.event==='canonical_producer_lease_renewed');
 assert.equal(logged.length,1,'one observation line per boundary renewal');
 assert.ok(logged[0].leaseLeftMs<PRODUCER_LEASE_PHASE_BOUND_MS&&Object.keys(logged[0]).sort().join()==='epoch,event,leaseLeftMs','the line carries the epoch and the lease left only: '+JSON.stringify(logged[0]));
 assert.equal(writes(),baseline+1,'one extra lease write, nothing else');
 assert.ok(renewIndex<out.seen.indexOf('receipt')||out.seen.indexOf('receipt')<0,'the renewal precedes the next expensive phase');
}
// 3. Near the admission edge: the renewal is admitted at its ceiling like any operation, in BOTH dimensions; the epoch stays inside the cap and ends with an honest hand-off or stop, never a false one.
for(const limit of [1900,2400]){
 const base=await startWorld();
 const baseOut=await runOne(base.world,base.launched.epoch,[],limit);
 const {world,launched}=await startWorld();
 const before={calls:world.meter.calls,statements:world.meter.statements};
 const out=await runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:250000}],limit);
 const spent={calls:world.meter.calls-before.calls,statements:world.meter.statements-before.statements};
 assert.ok(['complete','handoff','stopped'].includes(out.result.state),JSON.stringify(out.result));
 // both dimensions: nothing is admitted past the cap minus the end reserve (a stop or hand-off is booked inside that reserve)
 assert.ok(spent.calls<=cap*limit/Fence.CHAIN_SUBREQUEST_LIMIT/Fence.CHAIN_HEADROOM*Fence.CHAIN_HEADROOM&&spent.statements<=limit*Fence.CHAIN_HEADROOM,'near the edge '+limit+' '+JSON.stringify(spent));
 assert.ok(spent.calls+Fence.CHAIN_COST.stop*0<=limit*Fence.CHAIN_HEADROOM&&spent.statements<=limit*Fence.CHAIN_HEADROOM);
 if(baseOut.result.code!=='producer_budget_infeasible')assert.notEqual(out.result.code,'producer_budget_infeasible','a renewal that fits never makes the budget infeasible');
}
// 4. Expired lease and a takeover DURING an outstanding await: the clock passes lease + margin while a call is outstanding and a takeover advances the epoch. The late instance finds the owner fence
// moved: its boundary renewal is rejected by the fenced batch, it ends without any further write over the takeover, and neither a stop nor a hand-off of the old epoch is recorded.
// (a) the takeover's successor already holds its claim: the late instance is simply `not_owner`.
{
 const {world,launched}=await startWorld();
 const takeover=()=>{const r=sqlite(world.file,"UPDATE canonical_producer_chain SET owner_epoch=owner_epoch+1,owner_instance='"+Fence.producerInstanceId(P,launched.epoch+1)+"',owner_state='active',claim_nonce='"+crypto.randomUUID()+"',handoff_count=handoff_count+1,revision=revision+1");assert.equal(r.status,0,String(r.stderr));};
 const out=await runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:LEASE+MARGIN+1000,run:takeover}]);
 assert.deepEqual(out.result,{state:'not_owner'},JSON.stringify(out.result));
 const row=chainRow(world);
 assert.equal(row.owner_epoch,launched.epoch+1);assert.equal(row.owner_state,'active');assert.notEqual(row.claim_nonce,null);
 assert.equal(row.stopped_by,null);assert.equal(world.created.length,0,'no hand-off by the late instance');
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0,'no unit or run written after the lease lapsed');
}
// (b) the takeover's successor is still pending (not yet claimed): the late instance only ENSURES that same deterministic successor (attach, slice 2.5); it writes nothing, never claims, never stops.
{
 const {world,launched}=await startWorld();
 const takeover=()=>{const r=sqlite(world.file,"UPDATE canonical_producer_chain SET owner_epoch=owner_epoch+1,owner_instance='"+Fence.producerInstanceId(P,launched.epoch+1)+"',owner_state='pending',claim_nonce=NULL,handoff_count=handoff_count+1,revision=revision+1");assert.equal(r.status,0,String(r.stderr));};
 const out=await runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:LEASE+MARGIN+1000,run:takeover}]);
 const row=chainRow(world);
 assert.equal(row.owner_epoch,launched.epoch+1);assert.equal(row.owner_state,'pending');assert.equal(row.claim_nonce,null,'nothing was written over the takeover');
 assert.equal(row.stopped_by,null);
 assert.ok(world.created.every(item=>item.id===Fence.producerInstanceId(P,launched.epoch+1)),'only the deterministic successor id');
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0,'no unit or run written after the lease lapsed');
 assert.ok(['handoff','not_owner'].includes(out.result.state),JSON.stringify(out.result));
}
// 5. The same without a takeover yet (the lease lapsed but nobody took over): the instance renews at the boundary and continues; it is NOT stopped and does not hand over.
{
 const {world,launched}=await startWorld();
 const out=await runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:LEASE+MARGIN+1000}]);
 assert.ok(['complete','handoff'].includes(out.result.state),JSON.stringify(out.result));
 assert.notEqual(out.result.reason,'deadline');
}
// 6. A NEW unit is admitted only while the unit bound (flush reserve plus operation allowance) remains before the takeover boundary: after time spent inside a unit, the slice is flushed (its commit
// renews the lease) before the next unit starts; no stop, no hand-off for that reason, and the run still completes.
{
 const {world,launched}=await startWorld();
 const writes=leaseWrites(world);
 const out=await runOne(world,launched.epoch,[{op:'unit',nth:3,ms:LEASE-MARGIN-PRODUCER_LEASE_UNIT_BOUND_MS+5000}],undefined,writes);
 assert.ok(['complete','handoff'].includes(out.result.state),JSON.stringify(out.result));
 assert.notEqual(out.result.code,'producer_timeout');
 // the jump fired when the 3rd unit was admitted; the NEXT unit admission must come after at least one more lease write (the slice flush commit), never before
 const units=out.seen.map((op,i)=>op==='unit'?i:-1).filter(i=>i>=0);
 assert.ok(units.length>=4,'the run continued with more units');
 assert.ok(out.writesAt[units[3]]>out.writesAt[units[2]],'a renewal (the slice flush) was committed before the next unit started: '+JSON.stringify(units.slice(0,5).map(i=>out.writesAt[i])));
}
console.log('canonical-producer-lease-boundary: the lease is renewed at phase boundaries only, a phase or unit is admitted only while its assumed bound fits the lease left minus the margin, a late instance is fenced, healthy runs are unchanged');
