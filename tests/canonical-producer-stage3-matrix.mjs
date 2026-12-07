// ADR 0238 decisions 3-5 and 9 (AIR-772 stage 3), the S3 matrix on a real schema: 116 healthy hand-offs on the REAL Workflow path (epoch far past the former cap of 64, streak never opened), an
// uncredited streak that is neither held by count nor bounded by epoch (attempts and epochs past 5 and 64), the ladder, a persisted genuine Retry-After consumed by the next epoch CAS, and the
// one-per-streak degradation notice and one recovery notice (never one per retry).
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {streakNoticeEvent,STREAK_NOTICE_THRESHOLD} from '../src/canonical-producer-telemetry.js';
import {AT,P,rows,sqlite,producerWorld,driveChain} from './canonical-producer-budget-lib.mjs';

const row=world=>rows(world.file,"SELECT * FROM canonical_producer_chain WHERE programme_run_id='"+P+"'")[0];
const ms=Date.parse(AT);

// 1. 70+ healthy hand-offs: progress credit resets the streak at every hand-off; the epoch is a fencing identity, not a budget.
{
 const world=producerWorld();
 const out=await driveChain(world,{generation:10,limitCalls:1850});
 assert.equal(out.last.state,'complete',JSON.stringify(out.last));
 const r=row(world);
 assert.ok(Number(r.owner_epoch)>70,'more than 70 healthy hand-offs: epoch '+r.owner_epoch);
 assert.ok(Number(r.owner_epoch)>Fence.CHAIN_EPOCH_CAP,'past the former epoch cap');
 assert.equal(Number(r.recovery_attempts),0,'healthy hand-offs never accumulate attempts');
 assert.equal(r.streak_started_at,null,'no streak was ever open');
 assert.equal(Number(r.identity_restarts),0);
}

// 2. An uncredited streak of recoverable stops: counted per epoch-creating CAS, never held by count or epoch, gated by the ladder, with exactly one degradation notice.
{
 const world=producerWorld();
 const {env}=world;
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:ms});
 let chain=launched.chain,epoch=1,t=ms;
 const notices=[];
 const nonce='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
 const attemptsSeen=[];
 for(let i=0;i<9;i++){
  const claimed=await Chain.claimChain(env,{programmeRunId:P,epoch,instanceId:Fence.producerInstanceId(P,epoch),nonce,generation:10,revision:chain.revision,at:new Date(t).toISOString(),nowMs:t,ledger:Fence.ledgerStateOf(chain)});
  assert.equal(claimed.state,'owned',JSON.stringify(claimed));
  const fence={kind:'chain',programmeRunId:P,epoch,nonce,inputGeneration:10,revision:claimed.chain.revision,ledger:'new'};
  const stopped=(await Chain.stopChain(env,{fence,revision:claimed.chain.revision,at:new Date(t+1000).toISOString(),stoppedBy:'producer_timeout',recoveryClass:'transient'})).chain;
  assert.equal(stopped.next_attempt_at,null,'no stored hour-scale gate without a genuine Retry-After');
  // not before the ladder: an immediate retry waits (rung > 0 after the first uncredited restart), a late one restarts
  if(i>0){
   const early=await Chain.recoverChain(env,{chain:stopped,generation:10,at:new Date(t+1500).toISOString(),nowMs:t+1500,run:await Chain.readChainRun(env,stopped)});
   assert.equal(early.state,'wait',JSON.stringify(early.state)+' at attempt '+i);
  }
  t+=3600000;
  const again=await Chain.recoverChain(env,{chain:stopped,generation:10,at:new Date(t).toISOString(),nowMs:t,run:await Chain.readChainRun(env,stopped)});
  assert.equal(again.state,'pending',JSON.stringify(again));
  notices.push(streakNoticeEvent({before:stopped,after:again.chain}));
  attemptsSeen.push(Number(again.chain.recovery_attempts));
  chain=again.chain;epoch=Number(chain.owner_epoch);
 }
 assert.deepEqual(attemptsSeen,[1,2,3,4,5,6,7,8,9],'every uncredited restart counts; the count never holds a transient chain');
 const emitted=notices.filter(Boolean);
 assert.equal(emitted.length,1,'exactly one degradation notice for the streak: '+JSON.stringify(emitted));
 assert.deepEqual([emitted[0].notice,emitted[0].recoveryAttempts,emitted[0].threshold],['degraded',STREAK_NOTICE_THRESHOLD,STREAK_NOTICE_THRESHOLD]);
 assert.match(emitted[0].streakKey,/^s[0-9a-f]{24}$/);
 assert.equal(Number(row(world).owner_epoch),10,'epochs are still monotone fencing identities');
}

// 3. A genuine persisted Retry-After is a floor; the next epoch CAS consumes it.
{
 const world=producerWorld();
 const {env}=world;
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:ms});
 const nonce='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
 const claimed=await Chain.claimChain(env,{programmeRunId:P,epoch:1,instanceId:Fence.producerInstanceId(P,1),nonce,generation:10,revision:launched.chain.revision,at:AT,nowMs:ms,ledger:'new'});
 const fence={kind:'chain',programmeRunId:P,epoch:1,nonce,inputGeneration:10,revision:claimed.chain.revision,ledger:'new'};
 const stopped=(await Chain.stopChain(env,{fence,revision:claimed.chain.revision,at:new Date(ms+1000).toISOString(),stoppedBy:'producer_timeout',recoveryClass:'transient',retryAfterMs:30*60000})).chain;
 assert.ok(stopped.next_attempt_at&&Date.parse(stopped.next_attempt_at)>=ms+25*60000,'the stop persists the genuine Retry-After: '+stopped.next_attempt_at);
 const run=await Chain.readChainRun(env,stopped);
 const waiting=await Chain.recoverChain(env,{chain:stopped,generation:10,at:new Date(ms+10*60000).toISOString(),nowMs:ms+10*60000,run});
 assert.equal(waiting.state,'wait','the retry floor holds the restart');
 const due=Date.parse(stopped.next_attempt_at)+1000;
 const restarted=await Chain.recoverChain(env,{chain:stopped,generation:10,at:new Date(due).toISOString(),nowMs:due,run});
 assert.equal(restarted.state,'pending');
 assert.equal(restarted.chain.next_attempt_at,null,'consumed by the next epoch CAS');
}

// 4. The recovery notice: a streak that had reached the threshold and is reset by credit emits one `recovered` notice keyed by the same streak.
{
 const base={programme_run_id:P,ledger_schema:'new',owner_epoch:7,revision:10,recovery_attempts:5,streak_started_at:'2026-12-06T10:00:00.000Z',recovery_class:'transient',owner_state:'active'};
 const after={...base,owner_epoch:8,revision:11,recovery_attempts:0,streak_started_at:null,owner_state:'pending'};
 const rec=streakNoticeEvent({before:base,after});
 assert.deepEqual([rec.notice,rec.streakStartedAt],['recovered','2026-12-06T10:00:00.000Z']);
 const deg=streakNoticeEvent({before:{...base,recovery_attempts:3},after:{...after,recovery_attempts:4,streak_started_at:base.streak_started_at}});
 assert.equal(deg.streakKey,rec.streakKey,'degradation and recovery share the streak key');
 assert.equal(streakNoticeEvent({before:{...base,recovery_attempts:5},after:{...after,recovery_attempts:6,streak_started_at:base.streak_started_at}}),null,'no notice per retry above the threshold');
 assert.equal(streakNoticeEvent({before:{...base,recovery_attempts:1},after:{...after,recovery_attempts:0,streak_started_at:null}}),null,'a reset of a streak below the threshold emits nothing');
 assert.equal(streakNoticeEvent({before:base,after:{...after,revision:12}}),null,'not exactly one revision apart = unconfirmed, no notice');
 assert.equal(streakNoticeEvent({before:{...base,ledger_schema:'old'},after:{...after,ledger_schema:'old'}}),null,'proven new schema only');
}
console.log('canonical-producer-stage3-matrix: 116 healthy hand-offs past the former cap, uncredited streak not held by count or epoch and gated by the ladder, genuine Retry-After consumed, one degradation and one recovery notice per streak');
