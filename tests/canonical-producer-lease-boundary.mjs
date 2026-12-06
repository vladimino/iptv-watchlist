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
async function runOne(world,epoch,jumps=[],limitCalls,writes=()=>0,ack=null,slow=null){
 let now=Date.parse(AT);const seen=[];const counts=new Map();const clockAt=[];const writesAt=[];const spentAt=[];
 // `ack`: {armed,ms} - the acknowledgement of the next lease-renewing batch reaches the caller `ms` later (the statement's build time is already fixed), as a slow D1 answer would.
 if(ack){const inner=world.env.DB;world.env.DB=new Proxy(inner,{get(d,p){if(p==='batch')return async list=>{const out=await d.batch(list);if(ack.armed&&list.some(item=>/SET lease_expires_at=/.test(item?.text||''))){ack.armed=false;ack.fired=(ack.fired||0)+1;now+=ack.ms;}return out;};const v=d[p];return typeof v==='function'?v.bind(d):v;}});}
 // `slow`: {armed,re,ms,fail} - once armed, the next statement PREPARED inside an operation that matches `re` advances the clock by `ms` (time spent inside that operation's scope) and, with `fail`, throws a transport error.
 if(slow){const inner=world.env.DB;world.env.DB=new Proxy(inner,{get(d,p){if(p==='prepare')return sql=>{if(slow.armed&&slow.re.test(sql)){slow.armed=false;slow.fired=(slow.fired||0)+1;now+=slow.ms;if(slow.fail)throw Object.assign(new Error('Network connection lost.'),{code:'producer_transport'});}return d.prepare(sql);};const v=d[p];return typeof v==='function'?v.bind(d):v;}});}
 const observe=(op,detail,spent)=>{
  if(op==='end')return;
  seen.push(op);spentAt.push(spent||null);counts.set(op,(counts.get(op)||0)+1);
  clockAt.push(now);writesAt.push(writes());
  for(const j of jumps)if(j.op===op&&counts.get(op)===j.nth&&!j.done){j.done=true;now+=j.ms;j.run?.();}
 };
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch},steps,{hold:false,observe,clock:()=>now,...(limitCalls?{limitCalls}:{})}));
 return {result,seen,clockAt,writesAt,spentAt,now:()=>now};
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

const logsOf=event=>lines.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.event===event);
const opsAfter=(out,op)=>out.seen.slice(out.seen.indexOf(op)+1);
const EXPENSIVE=['receipt','snapshot_read','unit','claim','page'];

// 7. The acknowledgement of the renewal is SLOW (fault injection on the renewing batch). The renewal's timestamp is its build time, so the latency eats lease and attempt time; BOTH bounds are asked again
// before the next operation is admitted. (a) lease exhaustion: lease left 35 s, ack 230 s later leaves 55 s < the 60 s phase bound; (b) attempt-deadline exhaustion: 500 s in, 70 s of attempt time left,
// a 20 s ack leaves 50 s < the 60 s phase floor while the fresh lease is ample. In both the epoch is a TIME stop (never budget, never a receipt conflict), exactly one renewal was written, and no further phase ran.
for(const [label,first,latency] of [['lease',250000,230000],['deadline',500000,20000]]){
 const {world,launched}=await startWorld();
 const writes=leaseWrites(world);const ack={armed:false,ms:latency};
 const before=lines.length;
 const out=await runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:first},{op:'renew',nth:1,ms:0,run:()=>{ack.armed=true;}}],undefined,writes,ack);
 assert.equal(ack.fired,1,label+': the slow acknowledgement was injected on the renewal batch');
 assert.equal(out.seen.filter(op=>op==='renew').length,1,label+': exactly one renewal');
 assert.deepEqual([out.result.state,out.result.code],['stopped','producer_timeout'],label+': a time stop, not a budget one: '+JSON.stringify(out.result));
 assert.deepEqual(opsAfter(out,'renew').filter(op=>EXPENSIVE.includes(op)),[],label+': no phase was admitted after the renewal that did not fit: '+out.seen.join(','));
 assert.equal(chainRow(world).stopped_by,'producer_timeout');
 assert.equal(Number(one(world.file,'SELECT COUNT(*) FROM canonical_producer_run')),0,label+': nothing written for the run');
}

// 8. The RECEIPT gates (the receipt drain is the producer's longest read loop). The gate after a page asks the lease before the next page: 250 s spent inside the first page leaves 35 s < the phase bound, so
// one renewal is admitted AFTER that page and before any further page, and the epoch then continues.
{
 const {world,launched}=await startWorld();
 const out=await runOne(world,launched.epoch,[{op:'receipt',nth:1,ms:250000}]);
 assert.ok(['complete','handoff'].includes(out.result.state),'no false stop: '+JSON.stringify(out.result));
 assert.equal(out.seen.filter(op=>op==='renew').length,1,'one renewal at the page gate: '+out.seen.slice(0,12).join(','));
 const r=out.seen.indexOf('renew');
 assert.equal(out.seen[r-1],'receipt','the renewal follows the page that consumed the time');
 assert.equal(logsOf('canonical_producer_lease_renewed').length>=1,true);
}
// 9. A renewal REFUSED by the budget. Ceilings are upper bounds, so a renewal (the cheapest operation) is refused only when the call before it spent nearly its whole ceiling; to force exactly that, the
// instance limit is lowered for the renewal's admission ONLY (a test option), to one call below its admission edge computed from the calibrated spend. The pure rule first: each dimension refuses alone.
{
 const cost=Fence.operationCost('renew');
 assert.equal(Fence.admitOperation({spentCalls:0,spentStatements:0,cost,limitCalls:Math.ceil((cost+R.calls)/Fence.CHAIN_HEADROOM)}),true);
 assert.equal(Fence.admitOperation({spentCalls:0,spentStatements:0,cost,limitCalls:Math.ceil((cost+R.calls)/Fence.CHAIN_HEADROOM)-2}),false,'calls dimension refuses');
 assert.equal(Fence.admitOperation({spentCalls:0,spentStatements:cap-cost-R.statements+1,cost}),false,'statements dimension refuses alone');
 assert.equal(Fence.admitOperation({spentCalls:0,spentStatements:cap-cost-R.statements,cost}),true);
 for(const [name,gate] of [['receipt page gate',[{op:'receipt',nth:1,ms:250000}]],['phase boundary',[{op:'invocation',nth:1,ms:250000}]]]){
  const cal=await startWorld();
  const calOut=await runOne(cal.world,cal.launched.epoch,gate.map(j=>({...j})));
  const k=calOut.seen.indexOf('renew');assert.ok(k>0,name);
  const spent=calOut.spentAt[k];
  const edge=Math.floor((spent.calls+cost+R.calls-1)/Fence.CHAIN_HEADROOM);
  assert.equal(Fence.admitOperation({spentCalls:spent.calls,spentStatements:spent.statements,cost,limitCalls:edge}),false,name+': one call below the admission edge');
  assert.equal(Fence.admitOperation({spentCalls:spent.calls,spentStatements:spent.statements,cost,limitCalls:edge+2}),true,name+': at the edge');
  const {world,launched}=await startWorld();
  const before={calls:world.meter.calls,statements:world.meter.statements};
  const out=await runOne(world,launched.epoch,gate.map(j=>({...j})),op=>op==='renew'?edge:undefined);
  assert.deepEqual(out.seen.filter(op=>op!=='end_path'),calOut.seen.slice(0,k),name+': the same operations up to the refused renewal, none after (end_path is the stop marker, not an operation)');
  assert.ok(!out.seen.includes('renew'),'the renewal was not admitted');
  const code=out.result.state==='stopped'?out.result.code:out.result.reason;
  assert.equal(code,out.result.state==='stopped'?'producer_budget_infeasible':'budget',name+': the BUDGET disposition: '+JSON.stringify(out.result));
  assert.notEqual(out.result.code,'producer_timeout');assert.notEqual(out.result.reason,'deadline');
  const used={calls:world.meter.calls-before.calls,statements:world.meter.statements-before.statements};
  assert.ok(used.calls<=cap&&used.statements<=cap,name+': inside the cap in both dimensions '+JSON.stringify(used));
  const row=chainRow(world);
  assert.ok(row.stopped_by==='producer_budget_infeasible'||row.owner_state==='pending'||row.owner_epoch>launched.epoch,name+': an honest durable disposition '+JSON.stringify(row));
 }
}

// 11. Aggregate observation: ONE `canonical_producer_lease_summary` per execution, on every path, with bounded keys and no identifier. A quiet run reports zero boundary renewals; a slow phase shows up in
// `phaseMaxMs`, the renewal count and its latency; it flags `phaseOverBound` against the ASSUMED bound, so a natural run reveals an assumption that does not hold.
{
 const KEYS='boundaryRenewals,epoch,event,gapOverBound,phaseOverBound,renewalFailed,renewalGapMaxMs,renewalLatencyMaxMs,renewals,result,scopes,tailMs,unitOverBound';
 const SCOPE_KEYS='chain_read,complete,complete_chain,coverage,entry,flush,held_read,open,pin,plan,plan2,receipt_page,setup,snapshot,sweep,unit,fingerprint'.split(',').sort().join();
 const summaries=fn=>{const b=lines.length;return fn().then(out=>({out,summary:lines.slice(b).map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.event==='canonical_producer_lease_summary')}));};
 {
  const {world,launched}=await startWorld();
  const {out,summary}=await summaries(()=>runOne(world,launched.epoch));
  assert.equal(summary.length,1,'one summary per execution');
  assert.equal(Object.keys(summary[0]).sort().join(),KEYS,'bounded keys, no identifiers: '+JSON.stringify(summary[0]));
  assert.equal(Object.keys(summary[0].scopes).sort().join(),SCOPE_KEYS,'a fixed set of scope keys');
  assert.ok(summary[0].scopes.chain_read.n>=1&&summary[0].scopes.unit.n>=1&&summary[0].scopes.flush.n>=1&&summary[0].scopes.plan2.n>=1,'every real operation scope was observed: '+JSON.stringify(summary[0].scopes));
  assert.deepEqual(summary[0].scopes.complete,{n:0,failed:0,maxMs:null,over:0},'a scope that never ran is n=0 with maxMs null, not a fast zero');
  assert.equal(summary[0].boundaryRenewals,0);assert.equal(summary[0].phaseOverBound,0);assert.equal(summary[0].unitOverBound,0);assert.equal(summary[0].epoch,launched.epoch);
  assert.equal(summary[0].result,out.result.state);
 }
 {
  const {world,launched}=await startWorld();
  const {summary}=await summaries(()=>runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:250000}]));
  assert.equal(summary.length,1);
  assert.equal(summary[0].boundaryRenewals,1);
  assert.equal(summary[0].renewalGapMaxMs,250000,'the longest gap between acknowledged renewals');
  assert.equal(summary[0].gapOverBound,1);
  assert.equal(summary[0].phaseOverBound,0,'time that passed BEFORE a scope started (the admission jump) is not a scope time: it is the gap, not a phase over its bound');
 }
 {
  const {world,launched}=await startWorld();
  const takeover=()=>{sqlite(world.file,"UPDATE canonical_producer_chain SET owner_epoch=owner_epoch+1,owner_instance='"+Fence.producerInstanceId(P,launched.epoch+1)+"',owner_state='active',claim_nonce='"+crypto.randomUUID()+"',handoff_count=handoff_count+1,revision=revision+1");};
  const {out,summary}=await summaries(()=>runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:LEASE+MARGIN+1000,run:takeover}]));
  assert.equal(out.result.state,'not_owner');
  assert.equal(summary.length,1,'also on a fenced/failed path');
  assert.equal(Object.keys(summary[0]).sort().join(),KEYS);
 }
}


// 12. The summary measures ACTUAL operation scopes (try/finally around each awaited operation), so a slow or failing operation cannot hide in a neighbouring bucket or in a default zero.
const summaryOf=async fn=>{const b=lines.length;const out=await fn();return {out,summary:lines.slice(b).map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.event==='canonical_producer_lease_summary')};};
{
 // (a) a slow chain read (70 s inside the scope, over the 60 s phase bound): its own bucket, n, maxMs and one phase violation.
 const {world,launched}=await startWorld();
 const slow={armed:false,re:/FROM canonical_producer_chain/,ms:70000};
 const {summary}=await summaryOf(()=>runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:0,run:()=>{slow.armed=true;}}],undefined,undefined,null,slow));
 assert.equal(slow.fired,1);assert.equal(summary.length,1);
 assert.equal(summary[0].scopes.chain_read.maxMs>=70000,true,JSON.stringify(summary[0].scopes.chain_read));
 assert.equal(summary[0].scopes.chain_read.over>=1,true);assert.equal(summary[0].phaseOverBound>=1,true);
 assert.equal(summary[0].scopes.snapshot.maxMs<60000,true,'the neighbouring bucket is not charged');
}
{
 // (b) a FAILING awaited operation is recorded too (failed=1, its elapsed time kept) and the summary is still written once.
 const {world,launched}=await startWorld();
 const slow={armed:false,re:/FROM canonical_producer_chain/,ms:65000,fail:true};
 const {summary}=await summaryOf(()=>runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:0,run:()=>{slow.armed=true;}}],undefined,undefined,null,slow));
 assert.equal(slow.fired,1);assert.equal(summary.length,1,'one summary even when an operation threw');
 assert.equal(summary[0].scopes.chain_read.failed,1,JSON.stringify(summary[0].scopes.chain_read));
 assert.equal(summary[0].scopes.chain_read.n>=1&&summary[0].scopes.chain_read.maxMs>=65000,true);
 assert.equal(summary[0].phaseOverBound>=1,true,'the failing late operation still counts as a violation');
}
{
 // (c) a slow SLICE FLUSH (a 20 s acknowledgement of the renewing slice commit, over the 15 s flush reserve): its own bucket and a unit-class violation.
 const {world,launched}=await startWorld();
 const ack={armed:false,ms:20000};
 const {summary}=await summaryOf(()=>runOne(world,launched.epoch,[{op:'unit',nth:1,ms:0,run:()=>{ack.armed=true;}}],undefined,undefined,ack));
 assert.equal(ack.fired,1);assert.equal(summary.length,1);
 assert.equal(summary[0].scopes.flush.maxMs>=20000,true,JSON.stringify(summary[0].scopes.flush));
 assert.equal(summary[0].scopes.flush.over>=1&&summary[0].unitOverBound>=1,true);
 assert.equal(summary[0].scopes.chain_read.over,0);
}
{
 // (d) a LONG TAIL without any later acknowledged renewal: the renewal that the time called for is refused by the budget, the epoch ends, and no second renewal was ever acknowledged. The gap is still seen through
 // the tail from the last acknowledged renewal to the end of the execution (not a default zero), with the violation.
 const gate=[{op:'receipt',nth:1,ms:250000}];
 const cal=await startWorld();
 const calOut=await runOne(cal.world,cal.launched.epoch,gate.map(j=>({...j})));
 const k=calOut.seen.indexOf('renew');const spent=calOut.spentAt[k];
 const edge=Math.floor((spent.calls+Fence.operationCost('renew')+R.calls-1)/Fence.CHAIN_HEADROOM);
 const {world,launched}=await startWorld();
 const {summary}=await summaryOf(()=>runOne(world,launched.epoch,gate.map(j=>({...j})),op=>op==='renew'?edge:undefined));
 assert.equal(summary.length,1);
 assert.equal(summary[0].boundaryRenewals,0);assert.equal(summary[0].renewalFailed,0);
 assert.equal(summary[0].tailMs>=250000,true,'the tail since the last acknowledged renewal: '+JSON.stringify(summary[0]));
 assert.equal(summary[0].renewalGapMaxMs>=250000&&summary[0].gapOverBound,1);
}
{
 // (e) a renewal that FAILS (the route refuses it) is counted, with its latency, instead of vanishing.
 const {world,launched}=await startWorld();
 const slow={armed:false,re:/SET lease_expires_at=/,ms:3000,fail:true};
 const {summary}=await summaryOf(()=>runOne(world,launched.epoch,[{op:'invocation',nth:1,ms:250000},{op:'renew',nth:1,ms:0,run:()=>{slow.armed=true;}}],undefined,undefined,null,slow));
 assert.equal(summary.length,1);
 assert.equal(summary[0].renewalFailed>=1,true,JSON.stringify(summary[0]));
}

console.log('canonical-producer-lease-boundary: the lease is renewed at phase boundaries only, a phase or unit is admitted only while its assumed bound fits the lease left minus the margin, a late instance is fenced, healthy runs are unchanged');
