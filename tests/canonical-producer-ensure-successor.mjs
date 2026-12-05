// AIR-772 stage 2, slice 5 (ADR 0238 decision 2.5): verified hand-off and ensure-successor. An uncertain create is retried only for the SAME deterministic id, after each revalidation of the
// successor (pending at epoch N+1, that owner_instance, no claim; unchanged published (P, g); marker d1/open), at most CREATE_TRIES times; a predecessor replayed after the hand-off CAS gets an
// attach-only branch before `not_owner`; `handoff` is reported only for a verified create or attach, or an observed claim. Fixture: canonical-producer-budget-lib.mjs on the real Workflow path.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {AT,P,one,rows,sqlite,producerWorld} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};
const cachedSteps=()=>{const cache=new Map();return {cache,do:async(name,fn)=>{if(cache.has(name))return cache.get(name);const value=name==='nonce'?crypto.randomUUID():await fn();cache.set(name,value);return value;}};};
const chainRow=world=>rows(world.file,'SELECT owner_epoch,owner_instance,owner_state,claim_nonce,revision,input_generation FROM canonical_producer_chain')[0];
const successorId=Fence.producerInstanceId(P,2);
const uncertain=()=>Object.assign(new Error('Network connection lost.'),{});
// A platform binding whose create answers per its script: 'ok' creates, 'lost' fails BEFORE any effect, 'effect' creates and then fails (the reply is lost), 'exists' answers already exists.
// `between(world,call)` runs just before the call is answered (a change of the world between two tries).
function binding(world,script,between=()=>{}){
 const log={calls:[],effects:0};
 world.env.PRODUCER_WORKFLOW={create:async({id,params})=>{
  const call=log.calls.length;log.calls.push({id,epoch:params?.epoch});
  between(world,call);
  const answer=script[Math.min(call,script.length-1)];
  if(answer==='lost')throw uncertain();
  if(answer==='exists')throw new Error('workflow instance already exists');
  log.effects++;world.created.push({id,params});
  if(answer==='effect')throw uncertain();
 }};
 return log;
}
async function handOff(script,between){
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const log=binding(world,script,between);
 const steps=cachedSteps();
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},steps,{hold:false}));
 return {world,launched,log,steps,result};
}

// 1. The first create is lost before any effect: ONE retry for the same id after a revalidation, then a verified start.
{
 const out=await handOff(['lost','ok']);
 assert.equal(out.result.state,'handoff',JSON.stringify(out.result));
 assert.deepEqual(out.log.calls.map(c=>c.id),[successorId,successorId],'the same deterministic id, twice');
 assert.equal(out.log.effects,1);
 assert.equal(chainRow(out.world).owner_epoch,2,'the epoch never advances on a retry');
 assert.equal(chainRow(out.world).owner_state,'pending');
}
// 2. The create took effect and its reply was lost: the retry finds the id existing (`attached`), still the same id and epoch, one instance created.
{
 const out=await handOff(['effect','exists']);
 assert.equal(out.result.state,'handoff',JSON.stringify(out.result));
 assert.equal(out.log.effects,1,'one platform instance for the id');
 assert.deepEqual(out.log.calls.map(c=>c.epoch),[2,2]);
 assert.equal(chainRow(out.world).owner_epoch,2);
}
// 3. Repeated uncertainty: bounded by CREATE_TRIES, honest `handoff_unverified`, the chain stays pending at N+1 for the lease and the takeover.
{
 const out=await handOff(['lost']);
 assert.equal(out.result.state,'handoff_unverified',JSON.stringify(out.result));
 assert.equal(out.log.calls.length,Fence.CREATE_TRIES,'bounded by CREATE_TRIES, no hidden retry loop');
 assert.deepEqual(chainRow(out.world).owner_state,'pending');assert.equal(chainRow(out.world).owner_epoch,2);
}
// 4. The world moves between two tries (during the first, failing create): an observed claim is a verified hand-off and needs no further create; a moved epoch or instance, a changed
// generation, a held authority and an unreadable revalidation each stop the retries (no further create, honest `handoff_unverified`).
const change=sql=>(world,call)=>{if(call!==0)return;const r=sqlite(world.file,sql);assert.equal(r.status,0,String(r.stderr));};
{
 const claimed=await handOff(['lost','ok'],change("UPDATE canonical_producer_chain SET owner_state='active',claim_nonce='"+crypto.randomUUID()+"',revision=revision+1"));
 assert.equal(claimed.result.state,'handoff',JSON.stringify(claimed.result));assert.equal(claimed.result.verified,'claimed');
 assert.equal(claimed.log.calls.length,1,'a claimed successor is observed, not created again');
}
for(const [name,sql] of [
 ['moved epoch',"UPDATE canonical_producer_chain SET owner_epoch=3,owner_instance='"+Fence.producerInstanceId(P,3)+"',handoff_count=handoff_count+1,revision=revision+1"],
 ['other owner instance',"UPDATE canonical_producer_chain SET owner_instance='"+Fence.producerInstanceId(P,3)+"',revision=revision+1"],
 ['held authority',"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1"],
]){
 const out=await handOff(['lost','ok'],change(sql));
 assert.equal(out.result.state,'handoff_unverified',name+' '+JSON.stringify(out.result));
 assert.equal(out.log.calls.length,1,name+': no create after the revalidation failed');
}
{
 // a changed published generation: the chain's input is no longer the published (P, g)
 const out=await handOff(['lost','ok'],change("UPDATE published_epg_authority SET generation=generation+1 WHERE id=1"));
 assert.equal(out.result.state,'handoff_unverified',JSON.stringify(out.result));assert.equal(out.log.calls.length,1);
}
// 5. A predecessor replayed AFTER its hand-off CAS (fresh memory, cached steps): the ensure branch attaches the same id before `not_owner`; it never claims and never advances the epoch.
{
 const out=await handOff(['lost']);
 assert.equal(out.result.state,'handoff_unverified');
 const before=chainRow(out.world);
 const ensure=binding(out.world,['ok']);
 const replay=await quiet(()=>runProducerWorkflow(out.world.env,{programmeRunId:P,epoch:out.launched.epoch},out.steps,{hold:false}));
 assert.equal(replay.state,'handoff',JSON.stringify(replay));
 assert.deepEqual(ensure.calls,[{id:successorId,epoch:2}],'one create, the deterministic id');
 assert.deepEqual(chainRow(out.world),before,'no claim, no epoch or revision change');
 // the chain is already claimed: no branch, `not_owner`, nothing created
 sqlite(out.world.file,"UPDATE canonical_producer_chain SET owner_state='active',claim_nonce='"+crypto.randomUUID()+"',revision=revision+1");
 const claimedLog=binding(out.world,['ok']);
 const quietEnd=await quiet(()=>runProducerWorkflow(out.world.env,{programmeRunId:P,epoch:out.launched.epoch},out.steps,{hold:false}));
 assert.deepEqual(quietEnd,{state:'not_owner'});assert.equal(claimedLog.calls.length,0);
}
{
 // pending at N+1 but another owner instance, and a moved epoch: not ours to start, no create
 const out=await handOff(['lost']);
 sqlite(out.world.file,"UPDATE canonical_producer_chain SET owner_instance='"+Fence.producerInstanceId(P,9)+"',revision=revision+1");
 const log=binding(out.world,['ok']);
 const replay=await quiet(()=>runProducerWorkflow(out.world.env,{programmeRunId:P,epoch:out.launched.epoch},out.steps,{hold:false}));
 assert.deepEqual(replay,{state:'not_owner'},JSON.stringify(replay));assert.equal(log.calls.length,0);
}
{
 // the replayed predecessor revalidates before its FIRST create: a changed generation means no create at all
 const out=await handOff(['lost']);
 sqlite(out.world.file,"UPDATE published_epg_authority SET generation=generation+1 WHERE id=1");
 const log=binding(out.world,['ok']);
 const replay=await quiet(()=>runProducerWorkflow(out.world.env,{programmeRunId:P,epoch:out.launched.epoch},out.steps,{hold:false}));
 assert.equal(replay.state,'not_owner',JSON.stringify(replay));assert.equal(log.calls.length,0);
}
// 6. A lost hand-off acknowledgement (the CAS committed, its reply lost) is recognised by the existing read-back: one create, one recorded hand-off.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const inner=world.env.DB;let lostOnce=true;
 world.env.DB=new Proxy(inner,{get(d,p){
  if(p==='batch')return async list=>{const out=await d.batch(list);if(lostOnce&&list.some(item=>/handoff_count=handoff_count\+1/.test(item?.text||''))){lostOnce=false;throw new Error('Network connection lost.');}return out;};
  const v=Reflect.get(d,p,d);return typeof v==='function'?v.bind(d):v;}});
 const log=binding(world,['ok']);
 const result=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},cachedSteps(),{hold:false}));
 assert.equal(result.state,'handoff',JSON.stringify(result));
 assert.equal(log.calls.length,1);assert.equal(Number(one(world.file,'SELECT handoff_count FROM canonical_producer_chain')),1);
}
assert.equal(Fence.CREATE_TRIES,Fence.CHAIN_CREATE_ATTEMPTS);
console.log('canonical-producer-ensure-successor: an uncertain create is retried only for the same id after each revalidation, bounded by CREATE_TRIES; a replayed predecessor attaches without claiming; only a verified create, attach or observed claim is a hand-off');
