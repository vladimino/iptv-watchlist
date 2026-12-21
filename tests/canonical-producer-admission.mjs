// ADR 0238 decisions 3.2, 3.4, 4 and 5 (AIR-772 stage 3): the PURE rules. The ladder, the credit rule, the due function (lease floor, ladder floor, retry floor), the epoch rule per schema state, the proof-gated predicates
// per schema state and the handoff admission. No I/O: the CAS, the Workflow and the fast path are proven on a real schema in the sibling files.
import assert from 'node:assert/strict';
import * as Fence from '../src/canonical-producer-fence.js';

const MIN=60000;
const iso=ms=>new Date(ms).toISOString();
const T0=Date.parse('2026-12-07T10:00:00.000Z');
const row=(over={})=>({owner_state:'stopped',recovery_class:'transient',recovery_attempts:0,input_generation:10,updated_at:iso(T0),lease_expires_at:iso(T0+5*MIN),next_attempt_at:null,
 ledger_schema:'new',progress_generation:10,progress_pass:1,progress_mark:100,identity_restarts:0,owner_epoch:3,...over});
const run=(over={})=>({pass_no:1,n_applied:60,n_noop:30,n_kept:10,n_failed:0,...over});

// ---- the ladder: 0, 2, 4, 8 minutes, then the 15-minute plateau; pure, monotone, no terminal-by-count ----------------------------------------------------------
{
 assert.deepEqual([0,1,2,3,4,5,50,1e6].map(Fence.ladderDelayMs),[0,2*MIN,4*MIN,8*MIN,15*MIN,15*MIN,15*MIN,15*MIN]);
 for(let rung=0;rung<200;rung++)assert.ok(Fence.ladderDelayMs(rung+1)>=Fence.ladderDelayMs(rung),'monotone at '+rung);
 assert.equal(Fence.ladderDelayMs(1e9),Fence.LADDER_PLATEAU_MS,'the plateau never ends and never stops anything');
 for(const bad of [-1,1.5,NaN,'x',null,undefined])assert.equal(Fence.ladderDelayMs(bad),Fence.LADDER_PLATEAU_MS,String(bad)+' is the conservative plateau, never zero');
 assert.equal(Fence.ladderDelayMs('2'),4*MIN,'a stored numeric text rung is the same rung');
}

// ---- useful progress U = applied + noop + kept; failed, revision and anything else is never progress -----------------------------------------------------------
{
 assert.equal(Fence.usefulProgress(run()),100);
 assert.equal(Fence.usefulProgress(run({n_failed:900})),100,'n_failed is not progress');
 for(const bad of [null,undefined,{},{n_applied:1,n_noop:1},{n_applied:-1,n_noop:0,n_kept:0},{n_applied:1.5,n_noop:0,n_kept:0},'x',{n_applied:null,n_noop:0,n_kept:0}])assert.equal(Fence.usefulProgress(bad),null,JSON.stringify(bad)+' is unknown, never zero');
}

// ---- 3.2 credit: only the same generation, the same pass_no and U strictly above the mark, under a PROVEN new schema ------------------------------------------------
{
 assert.equal(Fence.creditOf(row(),run({n_applied:61})),true,'U 101 > 100 inside one (generation, pass)');
 assert.equal(Fence.creditOf(row(),run()),false,'U equal to the mark is not growth');
 assert.equal(Fence.creditOf(row(),run({n_applied:10})),false,'U below the mark (a replay prefix) is not growth');
 assert.equal(Fence.creditOf(row(),run({pass_no:2,n_applied:500})),false,'another pass_no (a replan): the counters survive a replay, so a higher U there is NOT credit');
 assert.equal(Fence.creditOf(row({progress_generation:9}),run({n_applied:500})),false,'baseline of another generation');
 assert.equal(Fence.creditOf(row({progress_generation:null}),run({n_applied:500})),false,'NULL baseline generation (initial launch, an old writer)');
 assert.equal(Fence.creditOf(row({progress_pass:null}),run({n_applied:500})),false,'NULL baseline pass');
 assert.equal(Fence.creditOf(row({progress_mark:null}),run({n_applied:500})),false,'NULL baseline mark');
 assert.equal(Fence.creditOf(row(),null),false,'no run row');
 assert.equal(Fence.creditOf(row(),undefined),false,'unread run');
 assert.equal(Fence.creditOf(row({ledger_schema:'old'}),run({n_applied:500})),false,'old schema never credits');
 assert.equal(Fence.creditOf(row({ledger_schema:'invalid'}),run({n_applied:500})),false,'invalid schema never credits');
 assert.equal(Fence.creditOf(row({ledger_schema:undefined}),run({n_applied:500})),false,'a missing probe is invalid, never new');
 assert.equal(Fence.creditOf(row(),run({n_applied:null})),false,'an unreadable counter is not credit');
}

// ---- 5 the due function: notBefore = max(lease floor, ladder floor, retry floor), real time, unknown is no decision --------------------------------------------------
{
 const stopped=row({recovery_attempts:0});
 let d=Fence.producerDue(stopped,run(),T0+2*MIN-1);
 assert.deepEqual([d.known,d.due,d.rung,d.credit],[true,false,1,false],'a first no-credit stop waits rung 1 = two minutes');
 d=Fence.producerDue(stopped,run(),T0+2*MIN);
 assert.deepEqual([d.due,d.notBefore],[true,T0+2*MIN]);
 // rung = recovery_attempts + 1 without credit; plateau reached, then constant.
 const expected=[2,4,8,15,15,15];
 expected.forEach((minutes,attempts)=>assert.equal(Fence.producerNotBefore(row({recovery_attempts:attempts}),run()).notBefore,T0+minutes*MIN,'attempts '+attempts));
 assert.equal(Fence.producerNotBefore(row({recovery_attempts:9999}),run()).notBefore,T0+15*MIN,'no terminal-by-count at any attempt count');
 // credit resets the rung to 0: due at the stop time itself (the next tick).
 const credited=Fence.producerNotBefore(row({recovery_attempts:7}),run({n_applied:61}));
 assert.deepEqual([credited.credit,credited.rung,credited.notBefore],[true,0,T0]);
 // lease floor for pending and active; none for stopped.
 const expired=row({owner_state:'active',lease_expires_at:iso(T0+5*MIN)});
 assert.equal(Fence.producerNotBefore(expired,run()).floors.lease,T0+5*MIN+Fence.CHAIN_BOUNDARY_MARGIN_MS);
 assert.equal(Fence.producerNotBefore(expired,run({n_applied:61})).notBefore,T0+5*MIN+Fence.CHAIN_BOUNDARY_MARGIN_MS,'a dead owner that made progress is due at lease + margin (rung 0)');
 assert.equal(Fence.producerNotBefore(row({owner_state:'pending',recovery_attempts:3}),run()).notBefore,Math.max(T0+5*MIN+Fence.CHAIN_BOUNDARY_MARGIN_MS,T0+15*MIN),'the later floor wins');
 assert.equal('lease' in Fence.producerNotBefore(stopped,run()).floors,false,'a stopped chain has no lease floor');
 // retry floor: the persisted Retry-After only, honoured as a max; absent is not zero.
 assert.equal(Fence.producerNotBefore(row({next_attempt_at:iso(T0+40*MIN)}),run()).notBefore,T0+40*MIN,'Retry-After dominates a shorter ladder');
 assert.equal(Fence.producerNotBefore(row({next_attempt_at:iso(T0+1*MIN)}),run()).notBefore,T0+2*MIN,'a Retry-After shorter than the ladder does not shorten it');
 assert.equal('retry' in Fence.producerNotBefore(row(),run()).floors,false,'no Retry-After is no floor, never an invented one');
 assert.equal(Fence.producerNotBefore(row({next_attempt_at:iso(T0+60*MIN)}),run()).notBefore,T0+60*MIN,'an old hour-scale writer value is honoured once (conservative)');
 // unknown facts are NO decision, never a due time and never "due".
 for(const [label,bad] of [['no chain',null],['no state',row({owner_state:'complete'})],['no updated_at',row({updated_at:null})],['bad lease',row({owner_state:'active',lease_expires_at:'x'})],
  ['bad attempts',row({recovery_attempts:'x'})],['negative attempts',row({recovery_attempts:-1})],['bad retry',row({next_attempt_at:'garbage'})]]){
  const out=Fence.producerDue(bad,run(),T0+1e12);
  assert.deepEqual([out.known,out.due],[false,false],label+' is a typed non-decision: '+JSON.stringify(out));
  assert.equal(typeof out.reason,'string',label+' names why');
 }
 assert.equal(Fence.producerDue(stopped,run(),NaN).due,false,'an unreadable clock is never due');
 // the same function for both paths: the hourly reconcile and the fast path call it with the same row and run, so the same answer.
 assert.deepEqual(Fence.producerDue(stopped,run(),T0+3*MIN),Fence.producerDue({...stopped},{...run()},T0+3*MIN));
}

// ---- 4 the epoch rule per schema state -------------------------------------------------------------------------------------------------------------------------
{
 assert.equal(Fence.epochAdmitted('new',1),true);
 assert.equal(Fence.epochAdmitted('new',Fence.CHAIN_EPOCH_CAP+1),true,'no cap under a proven new schema');
 assert.equal(Fence.epochAdmitted('new',1e9),true);
 assert.equal(Fence.epochAdmitted('old',Fence.CHAIN_EPOCH_CAP),true);
 assert.equal(Fence.epochAdmitted('old',Fence.CHAIN_EPOCH_CAP+1),false,'today\'s cap under the old schema');
 assert.equal(Fence.epochAdmitted('invalid',Fence.CHAIN_EPOCH_CAP+1),false,'ordinary hourly recovery stays as today under an invalid schema');
 for(const bad of [0,-1,1.5,'x',null,undefined,NaN])assert.equal(Fence.epochAdmitted('new',bad),false,'epoch '+String(bad)+' is never admitted');
}

// ---- 4 and 7 the proof-gated predicate per schema state: the ledger is the ONLY bound under a proven new schema ------------------------------------------------
{
 const gated=(over={})=>row({recovery_class:'fail_closed',stopped_by:Fence.PROOF_GATED_CODE,...over});
 assert.equal(Fence.proofGatedRecoverable(gated({recovery_attempts:40,owner_epoch:900,identity_restarts:4})),true,'a transient streak and a high epoch do not exhaust the proof budget');
 assert.equal(Fence.proofGatedRecoverable(gated({identity_restarts:5})),false,'five admitted proof restarts block');
 assert.equal(Fence.proofGatedRecoverable(gated({identity_restarts:null})),false,'a missing count is not zero');
 assert.equal(Fence.proofGatedRecoverable(gated({ledger_schema:'invalid'})),false,'invalid fails closed');
 assert.equal(Fence.proofGatedRecoverable(gated({ledger_schema:'old',recovery_attempts:5,identity_restarts:undefined})),false,'old: the shared attempt cap still applies');
 assert.equal(Fence.proofGatedRecoverable(gated({ledger_schema:'old',owner_epoch:Fence.CHAIN_EPOCH_CAP,identity_restarts:undefined})),false,'old: the epoch cap still applies');
 assert.equal(Fence.proofGatedRecoverable(gated({ledger_schema:'old',recovery_attempts:4,owner_epoch:63,identity_restarts:undefined})),true);
 assert.equal(Fence.proofGatedRecoverable(gated({input_generation:11}),10),false,'another generation');
 const sqlNew=Fence.proofGatedOpenSql('new'),sqlOld=Fence.proofGatedOpenSql('old');
 assert.match(sqlNew,/identity_restarts<5/);
 assert.doesNotMatch(sqlNew,/owner_epoch|recovery_attempts/,'the new predicate names neither the epoch nor the shared streak counter');
 assert.match(sqlOld,/recovery_attempts<5 AND owner_epoch<64/);
 assert.equal(Fence.proofGatedOpenSql('invalid'),'(0)');
 assert.equal(Fence.PROOF_GATED_OPEN_SQL,sqlOld);
}

// ---- 3.4 the handoff admission ---------------------------------------------------------------------------------------------------------------------------------
{
 const A=Fence.handoffAdmission;
 assert.deepEqual(A({consumed:3}),{admit:true},'consumption inside the reference plan hands off');
 assert.deepEqual(A({receiptAcks:1}),{admit:true},'an acknowledged receipt settlement is consumption');
 assert.deepEqual(A({consumed:50,discontinuity:true}),{admit:false,code:'producer_no_progress'},'a plan discontinuity never hands off, whatever was consumed in the new plan');
 assert.deepEqual(A({receiptAcks:5,discontinuity:true}),{admit:false,code:'producer_no_progress'});
 assert.deepEqual(A({}),{admit:false,code:'producer_budget_infeasible'},'nothing consumed and nothing ambiguous: the budget provably cannot fit');
 assert.deepEqual(A({ambiguous:true}),{admit:false,code:'producer_no_progress'},'a lost reply never produces a false infeasible');
 assert.deepEqual(A({idleCode:'producer_timeout'}),{admit:false,code:'producer_timeout'},'the time boundary keeps its transient timeout');
 assert.deepEqual(A({idleCode:'producer_timeout',ambiguous:true}),{admit:false,code:'producer_timeout'});
 assert.deepEqual(A({consumed:0,receiptAcks:0,idleCode:'producer_no_progress'}),{admit:false,code:'producer_no_progress'});
 assert.deepEqual(A({consumed:-5}),{admit:false,code:'producer_budget_infeasible'},'a negative or unknown count is not consumption');
 assert.deepEqual(A({consumed:9,planUnknown:true}),{admit:false,code:'producer_no_progress'},'an unknown plan is not a proven within-plan handoff');
 assert.deepEqual(A({planUnknown:true}),{admit:false,code:'producer_no_progress'},'an unknown plan is not a proven infeasible budget either (transient, never fail_closed)');
 assert.deepEqual(A({receiptAcks:2,planUnknown:true,idleCode:'producer_timeout'}),{admit:false,code:'producer_no_progress'});
 assert.equal(Fence.recoveryClassOf('producer_no_progress'),'transient','ADR 3.4: producer_no_progress is class transient');
 assert.equal(Fence.recoveryClassOf('producer_budget_infeasible'),'fail_closed','a genuine infeasible stays fail_closed');
}

console.log('canonical-producer-admission: ladder, credit, due function, epoch rule, proof-gated predicates and handoff admission');
