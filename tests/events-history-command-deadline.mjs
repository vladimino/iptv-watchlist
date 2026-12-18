// AIR-720 budget slice: the TOTAL deadline of one listing, read or apply invocation (scripts/events-history-import-production.mjs, createCommandDeadline). Offline; no production read or write.
import assert from 'node:assert/strict';
import {COMMAND_DEADLINE_DEFAULT_MS,COMMAND_DEADLINE_HARD_MS,createCommandDeadline,openProductionBinding,operatorSha256,parseArgs,runEventsHistoryImportProduction} from '../scripts/events-history-import-production.mjs';
import {PRODUCTION_ACCOUNT_ID} from '../scripts/published-epg-production.mjs';

const SHA=operatorSha256(),GO='https://example.test/owner-go-air720-deadline';
const base=command=>['--'+command,'--target','iptv','--confirm',command,'--operator-sha256',SHA,'--go',GO];
const reason=argv=>{try{parseArgs(argv);return null;}catch(error){return error.reason;}};
const parsed=argv=>parseArgs(argv);

// 1. the flag: only listing, read and apply; lower-only; a bounded default so no invocation is ever unbounded
assert.equal(COMMAND_DEADLINE_DEFAULT_MS,600000);assert.equal(COMMAND_DEADLINE_HARD_MS,1800000);
for(const command of ['listing','read','apply']){
 const extra=command==='listing'?['--kind','final']:[];
 assert.equal(parsed([...base(command),...extra]).deadlineMs,COMMAND_DEADLINE_DEFAULT_MS,command+' default');
 assert.equal(parsed([...base(command),...extra,'--deadline-ms','90000']).deadlineMs,90000);
 assert.equal(parsed([...base(command),...extra,'--deadline-ms',String(COMMAND_DEADLINE_HARD_MS)]).deadlineMs,COMMAND_DEADLINE_HARD_MS);
 for(const bad of ['0','-1','1.5','x',String(COMMAND_DEADLINE_HARD_MS+1)])assert.equal(reason([...base(command),...extra,'--deadline-ms',bad]),'deadline_ms_invalid',command+' '+bad);
}
for(const command of ['status','parity','decisions'])assert.equal(reason([...base(command),'--deadline-ms','1000']),'usage',command+' does not take the flag');

// 2. the wrapper: R2 requests are clamped to what is left, D1 requests are not aborted early, nothing is dispatched after the deadline
{
 let clock=0;const seen=[];
 const wrapped=createCommandDeadline({deadlineMs:40000,now:()=>clock}).wrapFetch(async(url,init)=>{seen.push({url,signal:init.signal});return {ok:true};});
 await wrapped('https://acct.r2.cloudflarestorage.com/iptv?list-type=2',{});
 assert.ok(seen[0].signal instanceof AbortSignal,'an R2 request carries a clamped signal');
 const d1Init={signal:'caller-owned'};
 await wrapped('https://api.cloudflare.com/client/v4/accounts/a/d1/database/b/query',d1Init);
 assert.equal(seen[1].signal,'caller-owned','a D1 request keeps its own signal: a write is never aborted early');
 clock=40000;
 await assert.rejects(()=>wrapped('https://x.r2.cloudflarestorage.com/iptv'),error=>error.reason==='command_deadline');
 await assert.rejects(()=>wrapped('https://api.cloudflare.com/client/v4/accounts/a/d1/database/b/query',{}),error=>error.reason==='command_deadline');
 assert.equal(seen.length,2,'no request after the deadline reached the transport');
}
// the stop wins over the generic network error of a clamped request, only once the budget is spent
{
 let clock=0;const deadline=createCommandDeadline({deadlineMs:1000,now:()=>clock});
 assert.equal(deadline.stopFor(new Error('network')),null);
 clock=1000;assert.equal(deadline.stopFor(new Error('network')).reason,'command_deadline');
 assert.equal(deadline.report().deadlineMs,1000);
}

// 3. through the production wiring: a spent deadline refuses the very first request with a typed stop and dispatches nothing
{
 const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',R2_SNAPSHOT_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,R2_SNAPSHOT_ACCESS_KEY_ID:'AKID',R2_SNAPSHOT_SECRET_ACCESS_KEY:'SECRET-R2-VALUE'};
 for(const command of ['listing','read','apply']){
  let calls=0,ticks=0;
  await assert.rejects(()=>runEventsHistoryImportProduction({argv:[...base(command),...(command==='listing'?['--kind','baseline']:[]),'--deadline-ms','1000'],env:ENV,fetchImpl:async()=>{calls++;return {ok:true};},commandNow:()=>++ticks===1?0:10**9,out:()=>{}}),error=>error.reason==='command_deadline'&&error.exit===3,command);
  assert.equal(calls,0,command+': nothing was dispatched');
 }
}

// 4. refined stop mapping: only the refusal itself or a transport error of the command is reported as the deadline
{
 let clock=0;const d=createCommandDeadline({deadlineMs:1000,now:()=>clock});
 const net=Object.assign(new Error('network'),{kind:'network'});
 assert.equal(d.stopFor(net,'command'),null,'budget not spent: unchanged');
 clock=1000;
 assert.equal(d.stopFor(net,'command').reason,'command_deadline','spent + masked transport error');
 assert.equal(d.stopFor(net,'binding_open').reason,'command_deadline');
 assert.equal(d.stopFor(net,'local_output'),null,'a local output failure keeps its own meaning');
 assert.equal(d.stopFor(net,'result_acceptance'),null);
 const uncertain=Object.assign(new Error('x'),{kind:'write_uncertain'});
 assert.equal(d.stopFor(uncertain,'command'),null,'write_uncertain is never relabelled');
 const auth=new (Object.getPrototypeOf(d.stopFor(net,'command')).constructor)('authorization',3);
 assert.equal(d.stopFor(auth,'command'),null,'an operator stop with its own reason is unchanged');
}

// 5. the write gate through the real adapter + trackProductionWrites: a write refused by the deadline is a certain non-write
{
 const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE'};
 let clock=0,calls=0;
 const deadline=createCommandDeadline({deadlineMs:1000,now:()=>clock});
 const fetchImpl=deadline.wrapFetch(async()=>{calls++;return {ok:true,status:200,json:async()=>({success:true,result:[{success:true,results:[],meta:{}}]}),text:async()=>JSON.stringify({success:true,result:[{success:true,results:[],meta:{}}]})};});
 const ctx={writeState:'none'};
 const opened=openProductionBinding(ENV,fetchImpl,ctx,deadline);
 await opened.adapter.run('UPDATE t SET a=1');
 assert.equal(ctx.writeState,'committed');assert.equal(calls,1);
 clock=1000;
 await assert.rejects(()=>opened.adapter.run('UPDATE t SET a=2'),error=>error.reason==='command_deadline'&&error.exit===3);
 assert.equal(calls,1,'the refused write was never dispatched');
 assert.equal(ctx.writeState,'committed','the refusal does not turn the state into unknown');
 // no latch: the refusal is the same typed stop again, never write_uncertain
 await assert.rejects(()=>opened.adapter.run('UPDATE t SET a=3'),error=>error.reason==='command_deadline');
 // a fresh run refused before any write keeps writeState none
 let c2=0;const d2=createCommandDeadline({deadlineMs:1,now:()=>c2});const ctx2={writeState:'none'};
 const o2=openProductionBinding(ENV,d2.wrapFetch(async()=>{throw new Error('must not dispatch');}),ctx2,d2);
 c2=5;
 await assert.rejects(()=>o2.adapter.run('UPDATE t SET a=1'),error=>error.reason==='command_deadline');
 assert.equal(ctx2.writeState,'none');
}
console.log('events history command deadline: bounded default, lower-only flag, R2 clamped, D1 never aborted early, nothing dispatched after the deadline');
