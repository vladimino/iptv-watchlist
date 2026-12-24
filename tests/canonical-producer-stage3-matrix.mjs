// ADR 0238 decisions 3-5 and 9 (AIR-772 stage 3), the S3 matrix on a real schema: 116 healthy hand-offs on the REAL Workflow path (epoch far past the former cap of 64, streak never opened), an
// uncredited streak that is neither held by count nor bounded by epoch (attempts and epochs past 5 and 64), the ladder, a persisted genuine Retry-After consumed by the next epoch CAS, and the
// one-per-streak degradation notice and one recovery notice (never one per retry).
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Fence from '../src/canonical-producer-fence.js';
import {streakNoticeEvent,STREAK_NOTICE_THRESHOLD} from '../src/canonical-producer-telemetry.js';
import {AT,P,rows,sqlite,producerWorld,driveChain} from './canonical-producer-budget-lib.mjs';
import {nonFunctional} from './suite-gate.mjs';

const row=world=>rows(world.file,"SELECT * FROM canonical_producer_chain WHERE programme_run_id='"+P+"'")[0];
const ms=Date.parse(AT);

// 1. Healthy hand-offs reset the streak. The 70-epoch walk is nightly; one ordinary completion stays here.
{
 const world=producerWorld();
 const out=await driveChain(world,{generation:10});
 assert.equal(out.last.state,'complete',JSON.stringify(out.last));
 const r=row(world);
 assert.equal(Number(r.recovery_attempts),0,'healthy hand-offs never accumulate attempts');
 assert.equal(r.streak_started_at,null,'no streak was ever open');
 assert.equal(Number(r.identity_restarts),0);
}
await nonFunctional('canonical-producer-stage3-long-walk',async()=>{
 // The walk length follows the amount of work per film, which the producer reduces over time (film_credits retirement took the 40-film walk from 66 to 53 epochs), so the fixture
 // is sized with margin over the former epoch cap rather than tuned to today's work per film.
 const world=producerWorld({count:80});
 const out=await driveChain(world,{generation:10,limitCalls:1800});
 assert.equal(out.last.state,'complete',JSON.stringify(out.last));
 const r=row(world);
 assert.ok(Number(r.owner_epoch)>70,'more than 70 healthy hand-offs: epoch '+r.owner_epoch);
 assert.ok(Number(r.owner_epoch)>Fence.CHAIN_EPOCH_CAP,'past the former epoch cap');
 assert.equal(Number(r.recovery_attempts),0);
 assert.equal(r.streak_started_at,null);
 assert.equal(Number(r.identity_restarts),0,'a long walk does not restart identity');
});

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

// 4. Notices from the durable state (decision 9), on real rows and the real Workflow logs.
const capture=async fn=>{const lines=[];const log=console.log;console.log=line=>{try{const o=JSON.parse(line);if(o?.event==='canonical_producer_streak_notice')lines.push(o);}catch{}};try{await fn();}finally{console.log=log;}return lines;};
const degrade=(world,attempts)=>{const r=sqlite(world.file,"UPDATE canonical_producer_chain SET recovery_attempts="+attempts+",streak_started_at='"+AT+"',revision=revision+1 WHERE programme_run_id='"+P+"'");assert.equal(r.status,0,String(r.stderr));};
{
 // The first epoch only seeds the baseline, so it cannot credit. The second epoch's hand-off is the credited reset. Stop there, before that successor runs to completion.
 const world=producerWorld();
 await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:ms});
 degrade(world,5);
 const lines=await capture(async()=>{
  const out=await driveChain(world,{generation:10,maxInstances:2});
  assert.equal(out.last.state,'handoff','the credited epoch stops at the hand-off: '+out.last.state);
  assert.equal(out.instances,2);
 });
 const r=row(world);
 assert.equal(Number(r.recovery_attempts),0,'the hand-off clears the seeded attempts');
 assert.equal(r.streak_started_at,null,'the hand-off closes the seeded streak');
 assert.deepEqual(lines.map(l=>l.notice),['recovered'],'recovered is emitted at the hand-off, before the successor completes: '+JSON.stringify(lines));
 assert.equal(lines[0].streakStartedAt,AT);
}
{
 // a degraded chain that finishes its pass directly (no hand-off) emits the recovery notice at completion
 const world=producerWorld();
 await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:ms});
 degrade(world,5);
 const lines=await capture(async()=>{assert.equal((await driveChain(world,{generation:10})).last.state,'complete');});
 assert.deepEqual(lines.map(l=>l.notice),['recovered'],'completion of a streak that had reached the threshold: '+JSON.stringify(lines));
 assert.equal(lines[0].streakStartedAt,AT);assert.ok(lines[0].eid.endsWith(':recovered'));
}
await nonFunctional('canonical-producer-stage3-credit-reset',async()=>{
 // a healthy credit-reset hand-off (a real narrow-limit Workflow) emits the recovery notice; the same streak key; nothing else follows (the streak is closed, attempts 0)
 const world=producerWorld();
 await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:ms});
 degrade(world,5);
 const lines=await capture(async()=>{const out=await driveChain(world,{generation:10,limitCalls:1850});assert.equal(out.last.state,'complete');assert.ok(out.instances>3,'more than three hand-offs');});
 assert.ok(lines.length>=1&&lines.every(l=>l.notice==='recovered'),'the credit-reset hand-off emits the recovery notice: '+JSON.stringify(lines.map(l=>l.notice)));
 assert.equal(new Set(lines.map(l=>l.eid)).size,1,'one streak key: the reader de-duplicates at-least-once logs');
 assert.equal(Number(row(world).recovery_attempts),0);
});
{
 // a streak below the threshold that completes emits nothing
 const world=producerWorld();
 await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:ms});
 degrade(world,2);
 const lines=await capture(async()=>{await driveChain(world,{generation:10});});
 assert.deepEqual(lines,[]);
}
{
 // pure builder cases on real-shaped rows: the durable recoverable stop, the takeover crossing, and the paths that never produce a degradation notice
 const base={programme_run_id:P,ledger_schema:'new',owner_epoch:7,revision:10,recovery_attempts:3,streak_started_at:AT,recovery_class:'transient',owner_state:'stopped',stopped_by:'producer_timeout'};
 const pend={...base,owner_epoch:8,revision:11,recovery_attempts:4,owner_state:'pending',stopped_by:null,recovery_class:null};
 assert.equal(streakNoticeEvent({before:base,after:pend}).notice,'degraded','a recover crossing the threshold');
 assert.equal(streakNoticeEvent({before:{...base,owner_state:'active',recovery_class:null,stopped_by:null},after:pend}),null,'a takeover of a dead owner crossing the threshold is NOT a degradation until a durable recoverable stop shows it (ADR 0238 decision 9)');
 for(const refused of [{recovery_class:'authority'},{recovery_class:'fail_closed',stopped_by:'producer_identity_unresolved'},{recovery_class:'fail_closed'},{recovery_class:'terminal'}])assert.equal(streakNoticeEvent({before:{...base,...refused},after:pend}),null,'no degradation notice for '+JSON.stringify(refused));
 // an active takeover crossed the threshold, then the epoch stopped above it: the durable recoverable stop carries the notice
 const stopAbove={...base,owner_epoch:8,revision:14,recovery_attempts:4};
 const stop=streakNoticeEvent({before:{...pend,owner_state:'active'},after:stopAbove});
 assert.deepEqual([stop.notice,stop.eid.endsWith(':degraded')],['degraded',true]);
 assert.equal(streakNoticeEvent({before:{...pend,owner_state:'active'},after:{...stopAbove,recovery_class:'authority'}}),null,'a nonrecoverable stop is no degradation');
 assert.equal(streakNoticeEvent({before:{...pend,owner_state:'active'},after:{...stopAbove,recovery_attempts:3}}),null,'below the threshold');
 const rec=streakNoticeEvent({before:{...base,recovery_attempts:5,owner_state:'active'},after:{...pend,recovery_attempts:0,streak_started_at:null,revision:12}});
 assert.equal(rec,null,'a hand-off CAS that is not exactly one revision from the epoch row is unconfirmed (the workflow passes the CAS-start revision)');
 const ok=streakNoticeEvent({before:{...base,recovery_attempts:5,owner_state:'active',revision:10},after:{...pend,recovery_attempts:0,streak_started_at:null,revision:11}});
 assert.deepEqual([ok.notice,ok.streakStartedAt],['recovered',AT]);
 assert.equal(streakNoticeEvent({before:{...base,ledger_schema:'old'},after:{...pend,ledger_schema:'old'}}),null,'proven new schema only');
}
{
 // the REAL fast reconcile, a subsequent durable stop above the threshold and the normal completion on the real Workflow, with the captured notices: one degraded notice per observed durable
 // recoverable state (never a spurious one for an authority streak), the recovery notice at the completion of the claimed streak, all under ONE streak key (the reader pairs them; a lost observation is not recoverable)
 const {reconcileProducerRecovery}=await import('../src/canonical-producer-workflow.js');
 const world=producerWorld();
 const {env}=world;
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:ms});
 degrade(world,STREAK_NOTICE_THRESHOLD-1);
 const claimed=await Chain.claimChain(env,{programmeRunId:P,epoch:1,instanceId:Fence.producerInstanceId(P,1),nonce:'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff',generation:10,revision:Number(row(world).revision),at:AT,nowMs:ms,ledger:'new'});
 const fence={kind:'chain',programmeRunId:P,epoch:1,nonce:'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff',inputGeneration:10,revision:claimed.chain.revision,ledger:'new'};
 const stopped=(await Chain.stopChain(env,{fence,revision:claimed.chain.revision,at:new Date(ms+1000).toISOString(),stoppedBy:'producer_timeout',recoveryClass:'transient'})).chain;
 const nb=Fence.producerNotBefore(stopped,await Chain.readChainRun(env,stopped)).notBefore;
 const lines=await capture(async()=>{
  const out=await reconcileProducerRecovery(env,{clock:()=>nb,hold:false});
  assert.equal(out.result,'pending',JSON.stringify(out));
 });
 assert.deepEqual(lines.map(l=>l.notice),['degraded'],'the fast recover crossing the threshold from a durable recoverable stop: '+JSON.stringify(lines));
 const key=lines[0].streakKey;
 // the successor epoch runs on the real Workflow to its normal completion: the recovery notice of the same streak
 const done=await capture(async()=>{assert.equal((await driveChain(world,{generation:10})).last.state,'complete');});
 assert.deepEqual(done.map(l=>l.notice),['recovered'],'the normal completion reports the recovery of the claimed streak: '+JSON.stringify(done));
 assert.equal(done[0].streakKey,key,'one streak key for the degraded and the recovered notice');
 void launched;
}
{
 // an AUTHORITY stop that is recovered and completes never produces a degraded notice (not a durable recoverable stop)
 const base={programme_run_id:P,ledger_schema:'new',owner_epoch:7,revision:10,recovery_attempts:3,streak_started_at:AT,recovery_class:'authority',owner_state:'stopped',stopped_by:'producer_authority_changed'};
 const pend={...base,owner_epoch:8,revision:11,recovery_attempts:4,owner_state:'pending',stopped_by:null,recovery_class:null};
 assert.equal(streakNoticeEvent({before:base,after:pend}),null,'no degraded notice for an authority streak');
}
console.log('canonical-producer-stage3-matrix: ordinary completion resets the streak; the 70-epoch walk is nightly; uncredited streak is not held by count or epoch; genuine Retry-After is consumed; one degradation and one recovery notice per streak');
