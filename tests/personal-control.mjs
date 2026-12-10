// AIR-841 (ADR 0246 node I5b): the Stage C control and import state — Diary-identity reservation/backlog, rated candidates, chunk intent/per-item/receipt, documents-manifest, sync run lease,
// executor mode and orchestration control — OFFLINE and INERT, on the REAL migration chain plus the two staged Personal schemas. Covered:
//  A  routing and the proven inert state: absent control schema answers `doc`/refuses typed, a held or generation-mismatched C marker is never rows
//  B  Diary identity: exclusive reservation (concurrent loser, lost-response replay, expiry takeover), retained charging classes and backoffs, the attempt cap, entry-changed on owner action,
//     backlog move and overlap triggers, the retained caps, and the compat generation bump on commits only
//  C  rated candidates: registration idempotence and archive revision, the charge-and-terminal atomicity at the budget of 6, terminal disposition under the operation-history fingerprint
//     (moved history and unresolved receipts refuse whole), replay, the documents-manifest gate, and the receipt budget of 5 write attempts under a concurrent bumper
//  D  the documents-manifest: sorted canonical keys, inventory digest, replay/conflict, incomplete and tampered manifests fail closed
//  E  baseline chunk: intent before effects, per-item application separate from the terminal receipt (a real I1 fact write between them), seal refusals (planned items, moved history),
//     counts asserted by trigger, replay, and receipt immutability
//  F  executor switch retained transitions, run lease ownership/expiry/finish/unknown-close, epoch fences, and the orchestration budget (consecutive/total caps, progress reset, quarantine clear)
//  G  dormancy: nothing imports the module, the Worker bundle holds none of it, the chain and schema version are untouched, the staged SQL adds only personal_* objects
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {world,before,factsOnly,after,clock,rows,one,sql,T0,SHA,generation,receiptSql,diaryRow,backlogRow,candidateRow,STAGED_SQL} from './personal-control-support.mjs';
import {
 PersonalControlError,controlRoute,stageCState,reserveDiaryCheck,releaseDiaryReservation,settleDiaryCheck,enqueueDiaryBacklog,
 ownerDiaryAction,dueDiaryEntries,reservationGuardStatement,diaryReservationHolds,registerRatedCandidates,chargeRatedSourceAttempt,
 applyRatedTerminal,readRatedCandidate,publishDocumentsManifest,validateDocumentsManifest,openImportChunk,recordChunkItemApplication,
 sealImportChunk,readImportChunk,readExecutor,switchExecutor,readRun,startRun,acquireRunLease,writeRunRecord,releaseRunLease,
 finishRun,closeRunUnknown,readOrchestration,recordOrchestrationFailure,recordOrchestrationProgress,clearOrchestrationQuarantine,
} from '../src/personal-control.js';
import {writeObservation,observe} from '../src/personal-facts.js';

const rejects=async(promise,code,detail)=>{await assert.rejects(promise,error=>{assert.ok(error instanceof PersonalControlError,String(error));assert.equal(error.code,code);if(detail!==undefined)assert.equal(error.detail,detail);return true;});};
const HOUR=3600000,MINUTE=60000;

// ---- A  routing and the proven inert state ----
{
 const w=world({template:factsOnly,stageA:true,stageC:false});
 assert.deepEqual(await controlRoute(w.env),{authority:'doc',reason:'stage_not_open',detail:'absent'});
 await rejects(reserveDiaryCheck(w.env,{lid:'lidA',checkId:'check-0001',now:clock()}),'stage_not_open','schema_absent');
 await rejects(validateDocumentsManifest(w.env),'stage_not_open','schema_absent');
 const ex=await readExecutor(w.env);assert.equal(ex.mode,'external');assert.equal(ex.epoch,0);assert.equal(ex.rev,0);
 const wb=world({template:before});
 assert.deepEqual(await controlRoute(wb.env),{authority:'doc',reason:'schema_absent'});
 await rejects(stageCState(wb.env),'stage_not_open','schema_absent');
 const wh=world({stageCState:'held'});
 sql(wh.file,"UPDATE personal_stage SET flip_generation=1 WHERE stage='C';");
 const held=await controlRoute(wh.env);
 assert.equal(held.authority,'unavailable');assert.equal(held.reason,'stage_not_open');assert.equal(held.detail,'held');
 await rejects(readExecutor(wh.env),'stage_not_open','held');
 await rejects(reserveDiaryCheck(wh.env,{lid:'lidA',checkId:'check-0001',now:clock()}),'stage_not_open','held');
 const wm=world({});
 sql(wm.file,"UPDATE personal_stage SET generation=2 WHERE stage='C';");
 const mism=await controlRoute(wm.env);
 assert.equal(mism.authority,'unavailable');assert.equal(mism.reason,'marker_generation_mismatch');
 await rejects(readExecutor(wm.env),'marker_generation_mismatch');
 await rejects(readOrchestration(wm.env),'marker_generation_mismatch');
 // before any flip is recorded, a stray executor row is not authority: the absent-document default answers
 const pre=world({stageC:false});
 sql(pre.file,`INSERT INTO personal_executor (id,mode,from_mode,target_mode,epoch,rev) VALUES (1,'cloudflare',NULL,NULL,9,1);`);
 assert.deepEqual([(await readExecutor(pre.env)).mode,(await readExecutor(pre.env)).epoch],['external',0]);
 await rejects(reserveDiaryCheck(wm.env,{lid:'lidA',checkId:'check-0001',now:clock()}),'marker_generation_mismatch');
 const wo=world({});
 assert.deepEqual(await controlRoute(wo.env),{authority:'rows',stage:'C',generation:1});
 const batchesBefore=wo.env.DB.calls.batches;
 await readExecutor(wo.env);
 assert.equal(wo.env.DB.calls.batches-batchesBefore,1,'executor read is one coherent marker+row batch');
 const orchBatchesBefore=wo.env.DB.calls.batches;
 await readOrchestration(wo.env);
 assert.equal(wo.env.DB.calls.batches-orchBatchesBefore,1,'orchestration read is one coherent marker+row batch');
}

// ---- B  Diary identity reservation, settlement, backlog, owner actions ----
{
 const now=clock(),w=world({films:[]}),env=w.env;
 const r1=await reserveDiaryCheck(env,{lid:'lidA',slug:'film-a',checkId:'check-0001',now});
 assert.deepEqual(r1,{outcome:'reserved',rev:1,reservationUntil:'2026-12-07T10:05:00.000Z'});
 assert.deepEqual(await reserveDiaryCheck(env,{lid:'lidA',checkId:'check-0001',now}),{outcome:'already_reserved',replay:true,rev:1});
 const loser=await reserveDiaryCheck(env,{lid:'lidA',checkId:'check-0002',now});
 assert.equal(loser.outcome,'in_flight');assert.equal(loser.retryAt,'2026-12-07T10:05:00.000Z');
 assert.equal(await diaryReservationHolds(env,'lidA','check-0001',1),true);
 assert.equal(await diaryReservationHolds(env,'lidA','check-0001',2),false,'a stale generation never holds');
 assert.equal(await diaryReservationHolds(env,'lidA','check-0002',1),false);
 const [gsql,gparams]=reservationGuardStatement('lidA','check-0001',1);
 await env.DB.batch([env.DB.prepare(gsql).bind(...gparams)]);
 assert.deepEqual(await releaseDiaryReservation(env,{lid:'lidA',checkId:'check-0002',now}),{outcome:'not_owner',rev:1});
 assert.deepEqual(await releaseDiaryReservation(env,{lid:'lidA',checkId:'check-0001',now}),{outcome:'released',rev:2});
 assert.equal(await diaryReservationHolds(env,'lidA','check-0001',1),false);
 await assert.rejects(env.DB.batch([env.DB.prepare(gsql).bind(...gparams)]));
 assert.deepEqual(await releaseDiaryReservation(env,{lid:'lidA',checkId:'check-0001',now}),{outcome:'already_released',rev:2});
 // charging classes on lidB, each settle needs its own reservation
 const settle=async(checkId,reason,extra={})=>{await reserveDiaryCheck(env,{lid:'lidB',checkId,now});return settleDiaryCheck(env,{lid:'lidB',checkId,reason,now,...extra});};
 let s=await settle('chg-b001','timeout');
 assert.deepEqual([s.outcome,s.class,s.attempts,s.streak,s.nextAttemptAt],['settled','transport',0,1,'2026-12-07T10:15:00.000Z']);
 s=await settle('chg-b002','timeout');
 assert.deepEqual([s.class,s.attempts,s.streak,s.nextAttemptAt],['transport',0,2,'2026-12-07T10:30:00.000Z']);
 s=await settle('chg-b003','forbidden');
 assert.deepEqual([s.class,s.streak,s.nextAttemptAt],['transport',3,'2026-12-07T11:00:00.000Z']);
 s=await settle('chg-b004','not_found');
 assert.deepEqual([s.class,s.attempts,s.streak,s.nextAttemptAt],['gone',1,0,'2026-12-07T22:00:00.000Z']);
 s=await settle('chg-b005','slug_mismatch');
 assert.deepEqual([s.class,s.attempts,s.nextAttemptAt],['definite',2,'2026-12-08T10:00:00.000Z']);
 s=await settle('chg-b006','deferred');
 assert.deepEqual([s.class,s.attempts,s.nextAttemptAt],['not_now',2,'2026-12-08T10:00:00.000Z']);
 s=await settle('chg-b007','verified');
 assert.deepEqual([s.class,s.attempts,s.nextAttemptAt,s.terminal],['settled',2,null,false]);
 // a settled entry is not fresh-check work: the owner's requeue (resetting the budget) reopens it
 const requeueB=await ownerDiaryAction(env,{action:'requeue',lid:'lidB',expectedRev:diaryRow(w.file,'lidB').rev,by:'owner',now});
 assert.equal(requeueB.outcome,'applied');
 assert.deepEqual([diaryRow(w.file,'lidB').reason,diaryRow(w.file,'lidB').attempts],[ 'owner_requeued',0]);
 // lost response: the same settle replayed charges nothing twice
 s=await settle('chg-b008','not_found');
 assert.equal(s.attempts,1);
 const replay=await settleDiaryCheck(env,{lid:'lidB',checkId:'chg-b008',reason:'not_found',now});
 assert.deepEqual([replay.outcome,replay.replay,replay.attempts],[ 'already_settled',true,1]);
 // the cap: attempts 2..6 charge; the next charged answer writes and releases only (no seventh charge)
 for(const [id,attempts] of [['chg-b009',2],['chg-b010',3],['chg-b011',4],['chg-b012',5],['chg-b013',6]]){
  const out=await settle(id,'slug_mismatch');
  assert.deepEqual([out.attempts,out.terminal],[attempts,attempts===6]);
 }
 const revAtCap=diaryRow(w.file,'lidB').rev,genAtCap=generation(w.file);
 assert.equal((await reserveDiaryCheck(env,{lid:'lidB',checkId:'chg-b014',now})).outcome,'at_cap','a capped entry is never admitted as fresh check work, so no reservation can strand');
 const capped=await settleDiaryCheck(env,{lid:'lidB',checkId:'chg-b014',reason:'slug_mismatch',now});
 assert.equal(capped.outcome,'entry_changed','no reservation was ever granted to settle against');
 assert.equal(diaryRow(w.file,'lidB').rev,revAtCap);
 assert.equal(diaryRow(w.file,'lidB').attempts,6);
 assert.equal(diaryRow(w.file,'lidB').reservation_check_id,null);
 assert.ok(generation(w.file)>=genAtCap);
 assert.equal((await reserveDiaryCheck(env,{lid:'lidB',checkId:'chg-b013',now})).outcome,'at_cap','a capped entry is not admitted as fresh work');
 await reserveDiaryCheck(env,{lid:'lidS',checkId:'chg-s001',now});
 await settleDiaryCheck(env,{lid:'lidS',checkId:'chg-s001',reason:'verified',now});
 assert.equal((await reserveDiaryCheck(env,{lid:'lidS',checkId:'chg-s002',now})).outcome,'settled','a settled entry is owner work, not fresh check work');
 // entry changed: an expired reservation is taken over, the old holder's settle writes nothing
 const w2=world({films:[]}),now2=clock();
 await reserveDiaryCheck(w2.env,{lid:'lidC',checkId:'chg-c001',now:now2});
 now2.advanceMs(6*MINUTE);
 await reserveDiaryCheck(w2.env,{lid:'lidC',checkId:'chg-c002',now:now2});
 const genBefore=generation(w2.file);
 assert.deepEqual(await settleDiaryCheck(w2.env,{lid:'lidC',checkId:'chg-c001',reason:'timeout',now:now2}),{outcome:'entry_changed',rev:2});
 assert.equal(generation(w2.file),genBefore,'a refused settle bumps no compat generation');
 // owner actions: a live reservation refuses, after expiry the action lands and voids the old holder
 const w3=world({films:[]}),now3=clock();
 await reserveDiaryCheck(w3.env,{lid:'lidD',checkId:'own-d001',now:now3});
 assert.deepEqual(await ownerDiaryAction(w3.env,{action:'requeue',lid:'lidD',expectedRev:1,by:'owner',now:now3}),{outcome:'check_in_flight',retryAt:'2026-12-07T10:05:00.000Z'});
 now3.advanceMs(6*MINUTE);
 assert.deepEqual(await ownerDiaryAction(w3.env,{action:'requeue',lid:'lidD',expectedRev:99,by:'owner',now:now3}),{outcome:'stale_revision',rev:1});
 const requeued=await ownerDiaryAction(w3.env,{action:'requeue',lid:'lidD',expectedRev:1,by:'owner',why:'retry please',now:now3});
 assert.deepEqual([requeued.outcome,requeued.rev],[ 'applied',2]);
 const dRow=diaryRow(w3.file,'lidD');
 assert.deepEqual([dRow.reason,dRow.class,dRow.attempts,dRow.requeued_by,dRow.requeued_why],[ 'owner_requeued','not_now',0,'owner','retry please']);
 assert.equal((await settleDiaryCheck(w3.env,{lid:'lidD',checkId:'own-d001',reason:'timeout',now:now3})).outcome,'entry_changed');
 await reserveDiaryCheck(w3.env,{lid:'lidD',checkId:'own-d002',now:now3});
 await settleDiaryCheck(w3.env,{lid:'lidD',checkId:'own-d002',reason:'not_found',now:now3});
 now3.advanceMs(6*MINUTE);
 const cur=diaryRow(w3.file,'lidD');
 const dismissed=await ownerDiaryAction(w3.env,{action:'dismiss',lid:'lidD',expectedRev:cur.rev,by:'owner',now:now3});
 assert.deepEqual([dismissed.outcome,dismissed.rev],[ 'applied',cur.rev+1]);
 const dRow2=diaryRow(w3.file,'lidD');
 assert.deepEqual([dRow2.reason,dRow2.class,dRow2.next_attempt_at],[ 'owner_dismissed','settled',null]);
 // backlog: queue, keep, move into the identity table with its queue time and attempts intact
 const w4=world({films:[]}),now4=clock();
 assert.deepEqual(await enqueueDiaryBacklog(w4.env,{lid:'lidE',slug:'film-e',queuedAt:T0,attempts:2,now:now4}),{outcome:'queued'});
 assert.deepEqual(await enqueueDiaryBacklog(w4.env,{lid:'lidE',queuedAt:T0,attempts:0,now:now4}),{outcome:'already_backlog',replay:true});
 assert.throws(()=>sql(w4.file,`INSERT INTO personal_diary_identity (lid,reason,class,attempts,streak,queued_at,rev,updated_at) VALUES ('lidE','checking','not_now',0,0,'${T0}',1,'${T0}');`),/personal_diary_identity_overlap/);
 const moved=await reserveDiaryCheck(w4.env,{lid:'lidE',checkId:'mov-e001',now:now4});
 assert.deepEqual([moved.outcome,moved.movedFromBacklog],[ 'reserved',true]);
 assert.equal(backlogRow(w4.file,'lidE'),undefined);
 const eRow=diaryRow(w4.file,'lidE');
 assert.deepEqual([eRow.queued_at,eRow.attempts,eRow.slug],[T0,2,'film-e']);
 assert.deepEqual(await enqueueDiaryBacklog(w4.env,{lid:'lidE',queuedAt:T0,now:now4}),{outcome:'has_entry'});
 // due entries: indexed window over next_attempt_at, attempts below the cap
 const w5=world({films:[]}),now5=clock();
 await reserveDiaryCheck(w5.env,{lid:'lidB',checkId:'due-0001',now:now5});
 await settleDiaryCheck(w5.env,{lid:'lidB',checkId:'due-0001',reason:'not_found',now:now5});
 assert.deepEqual((await dueDiaryEntries(w5.env,{now:()=> '2026-12-07T21:00:00.000Z'})).map(row=>row.lid),[]);
 assert.deepEqual((await dueDiaryEntries(w5.env,{now:()=> '2026-12-07T22:00:00.000Z'})).map(row=>row.lid),['lidB']);
 // the retained caps as row counts
 const w6=world({films:[]});
 const seed200=Array.from({length:200},(_,i)=>`INSERT INTO personal_diary_identity (lid,reason,class,attempts,streak,queued_at,rev,updated_at) VALUES ('cap${String(i).padStart(3,'0')}','checking','not_now',0,0,'${T0}',1,'${T0}');`).join('\n');
 sql(w6.file,seed200);
 assert.deepEqual(await reserveDiaryCheck(w6.env,{lid:'lidNew',checkId:'cap-0001',now:clock()}),{outcome:'diary_cap',count:200});
 const seed2000=Array.from({length:2000},(_,i)=>`INSERT INTO personal_diary_backlog (lid,queued_at,attempts,rev,updated_at) VALUES ('blk${String(i).padStart(4,'0')}','${T0}',0,1,'${T0}');`).join('\n');
 sql(w6.file,seed2000);
 assert.deepEqual(await enqueueDiaryBacklog(w6.env,{lid:'lidFull',queuedAt:T0,now:clock()}),{outcome:'backlog_full',count:2000});
 // a capped backlog row never admits a fresh reserve; owner requeue reopens it in place
 const w7=world({films:[]}),now7=clock();
 assert.deepEqual(await enqueueDiaryBacklog(w7.env,{lid:'lidCapB',queuedAt:T0,attempts:6,now:now7}),{outcome:'queued'});
 assert.equal((await reserveDiaryCheck(w7.env,{lid:'lidCapB',checkId:'cap-b001',now:now7})).outcome,'at_cap');
 assert.deepEqual([backlogRow(w7.file,'lidCapB').attempts,diaryRow(w7.file,'lidCapB')],[6,undefined],'queue position and record preserved');
 assert.equal((await ownerDiaryAction(w7.env,{action:'requeue',lid:'lidCapB',expectedRev:backlogRow(w7.file,'lidCapB').rev,by:'owner',now:now7})).outcome,'applied');
 assert.equal((await reserveDiaryCheck(w7.env,{lid:'lidCapB',checkId:'cap-b002',now:now7})).outcome,'reserved');
}

// ---- C  rated candidates, operation history, manifest pin, receipt budget ----
{
 const now=clock(),w=world({}),env=w.env;
 const cand=(code,state='pending')=>({code,state,reason:null,rating:4,observedAt:T0,name:'Film '+code,year:2001,historicalTmdb:'101'});
 const reg=await registerRatedCandidates(env,{archiveSha:SHA,generatedAt:T0,chunk:7,now,candidates:[cand('code1','admitting'),cand('code2'),cand('code3'),cand('code4')]});
 assert.deepEqual([reg.added,reg.kept,reg.revision],[['code1','code2','code3','code4'],[],1]);
 const regReplay=await registerRatedCandidates(env,{archiveSha:SHA,generatedAt:T0,chunk:7,now,candidates:[cand('code1','admitting'),cand('code2')]});
 assert.deepEqual([regReplay.added,regReplay.kept,regReplay.revision],[[] ,['code1','code2'],1]);
 const reg2=await registerRatedCandidates(env,{archiveSha:SHA,generatedAt:T0,chunk:7,now,candidates:[cand('code5'),cand('code6'),cand('code7'),cand('code9')]});
 assert.deepEqual([reg2.added,reg2.revision],[['code5','code6','code7','code9'],2]);
 const histOf=code=>({origin:'rated_admission_retention',operationKey:'admission:lid:'+code,fingerprint:{count:1,applied:1}});
 const MANIFEST='documents-manifest';
 // transport answers park without charging (the retained page.stop path); source answers charge admitting rows only
 const parked=await chargeRatedSourceAttempt(env,{archiveSha:SHA,code:'code1',expectedRev:candidateRow(w.file,'code1').rev,reason:'timeout',answerClass:'stop',now});
 assert.deepEqual([parked.outcome,parked.attempts],['parked',0]);
 assert.equal(candidateRow(w.file,'code1').source_attempts,0);
 assert.ok(JSON.parse(one(w.file,`SELECT checkpoint_stopped_json FROM personal_rated_archive WHERE archive_sha256='${SHA}'`).checkpoint_stopped_json).reason==='timeout');
 assert.equal((await chargeRatedSourceAttempt(env,{archiveSha:SHA,code:'code2',expectedRev:candidateRow(w.file,'code2').rev,reason:'slug_mismatch',answerClass:'source',now})).outcome,'not_eligible','a pending row is dispositioned, not charged');
 for(let i=1;i<=5;i++){
  const row=candidateRow(w.file,'code1');
  const out=await chargeRatedSourceAttempt(env,{archiveSha:SHA,code:'code1',expectedRev:row.rev,reason:'slug_mismatch',answerClass:'source',now});
  assert.deepEqual([out.outcome,out.attempts,out.terminal,out.state],['charged',i,false,'admitting']);
 }
 sql(w.file,receiptSql({requestId:'req-hist-code1-a',operationKey:'admission:lid:code1'}));
 const capRow=()=>candidateRow(w.file,'code1');
 let out=await chargeRatedSourceAttempt(env,{archiveSha:SHA,code:'code1',expectedRev:capRow().rev,reason:'slug_mismatch',answerClass:'source',now});
 assert.deepEqual([out.outcome,out.reason,capRow().source_attempts],['refused','terminal_reason_required',5],'the cap answer without a terminal reason writes nothing');
 out=await chargeRatedSourceAttempt(env,{archiveSha:SHA,code:'code1',expectedRev:capRow().rev,reason:'slug_mismatch',answerClass:'source',terminalReason:'page_mismatch',now});
 assert.deepEqual([out.outcome,out.reason,capRow().source_attempts],['refused','history_required',5]);
 out=await chargeRatedSourceAttempt(env,{archiveSha:SHA,code:'code1',expectedRev:capRow().rev,reason:'slug_mismatch',answerClass:'source',terminalReason:'page_mismatch',history:histOf('code1'),now});
 assert.deepEqual([out.outcome,out.reason,capRow().source_attempts],['refused','manifest_incomplete',5],'no validated manifest, no cap charge');
 await publishDocumentsManifest(env,{keys:[`letterboxd/imports/${SHA}/rated-candidates.json`],now});
 const sixth=await chargeRatedSourceAttempt(env,{archiveSha:SHA,code:'code1',expectedRev:capRow().rev,reason:'slug_mismatch',answerClass:'source',terminalReason:'page_mismatch',history:histOf('code1'),manifestId:MANIFEST,now});
 assert.deepEqual([sixth.outcome,sixth.attempts,sixth.terminal,sixth.state],['charged',6,true,'needs_review']);
 const row6b=capRow();
 assert.deepEqual([row6b.source_attempts,row6b.state,row6b.reason],[6,'needs_review','page_mismatch']);
 assert.equal((await chargeRatedSourceAttempt(env,{archiveSha:SHA,code:'code1',expectedRev:row6b.rev,reason:'slug_mismatch',answerClass:'source',now})).outcome,'already_terminal');
 // terminal disposition: history and the validated manifest are required, never silently omitted
 sql(w.file,receiptSql({requestId:'req-hist-code2-a',operationKey:'admission:lid:code2'}));
 const row2=candidateRow(w.file,'code2');
 await rejects(applyRatedTerminal(env,{archiveSha:SHA,code:'code2',expectedRev:row2.rev,state:'verified',tmdb:'555',manifestId:MANIFEST,now}),'history_required');
 await rejects(applyRatedTerminal(env,{archiveSha:SHA,code:'code2',expectedRev:row2.rev,state:'verified',tmdb:'555',history:histOf('code2'),now}),'manifest_required');
 const termArgs={archiveSha:SHA,code:'code2',expectedRev:row2.rev,state:'verified',tmdb:'555',filmId:'film:a',proofDigest:'f'.repeat(64),history:histOf('code2'),manifestId:MANIFEST,now};
 const term2=await applyRatedTerminal(env,termArgs);
 assert.deepEqual([term2.outcome,term2.state,term2.rev],['applied','verified',row2.rev+1]);
 assert.equal(candidateRow(w.file,'code2').tmdb,'555');
 assert.equal((await applyRatedTerminal(env,{...termArgs,expectedRev:row2.rev})).outcome,'already','an exact replay answers from committed state');
 assert.equal((await applyRatedTerminal(env,{...termArgs,expectedRev:row2.rev+1,proofDigest:'e'.repeat(64)})).outcome,'already_terminal','same state/TMDB but another proof is a conflicting disposition, not a replay');
 assert.equal((await applyRatedTerminal(env,{...termArgs,expectedRev:row2.rev+1,state:'needs_review'})).outcome,'already_terminal');
 await rejects(applyRatedTerminal(env,{archiveSha:SHA,code:'code3',expectedRev:1,state:'verified',tmdb:'556',history:{origin:'rated_admission_retention',operationKey:'admission:lid:code4',fingerprint:{count:1,applied:1}},manifestId:MANIFEST,now}),'history_scope_mismatch','admission:lid:code3');
 await rejects(applyRatedTerminal(env,{archiveSha:SHA,code:'code3',expectedRev:1,state:'verified',tmdb:'556',history:{origin:'wrong_origin',operationKey:'admission:lid:code3',fingerprint:{count:1,applied:1}},manifestId:MANIFEST,now}),'history_scope_mismatch','admission:lid:code3');
 // a moved history refuses the whole disposition and writes nothing
 sql(w.file,receiptSql({requestId:'req-hist-code3-a',operationKey:'admission:lid:code3'}));
 sql(w.file,receiptSql({requestId:'req-hist-code3-b',operationKey:'admission:lid:code3'}));
 const row3=candidateRow(w.file,'code3'),genBefore=generation(w.file);
 const moved=await applyRatedTerminal(env,{archiveSha:SHA,code:'code3',expectedRev:row3.rev,state:'verified',tmdb:'556',history:{origin:'rated_admission_retention',operationKey:'admission:lid:code3',fingerprint:{count:1,applied:1}},manifestId:MANIFEST,now});
 assert.deepEqual([moved.outcome,moved.reason],['refused','history_moved']);
 assert.equal(candidateRow(w.file,'code3').state,'pending');
 assert.equal(candidateRow(w.file,'code3').rev,row3.rev);
 assert.equal(generation(w.file),genBefore);
 // an unresolved receipt under the key refuses even at a matching fingerprint
 sql(w.file,receiptSql({requestId:'req-hist-code4-a',operationKey:'admission:lid:code4',state:'pending'}));
 const row4=candidateRow(w.file,'code4');
 const unresolved=await applyRatedTerminal(env,{archiveSha:SHA,code:'code4',expectedRev:row4.rev,state:'needs_review',reason:'page_mismatch',history:{origin:'rated_admission_retention',operationKey:'admission:lid:code4',fingerprint:{count:1,applied:0}},manifestId:MANIFEST,now});
 assert.deepEqual([unresolved.outcome,unresolved.reason],['refused','history_moved']);
 // stale revision on a live candidate
 assert.equal((await applyRatedTerminal(env,{archiveSha:SHA,code:'code3',expectedRev:999,state:'removed',history:histOf('code3'),manifestId:MANIFEST,now})).outcome,'stale_revision');
 // an unpublished manifest id refuses; the published validated pin admits (with its own history)
 sql(w.file,receiptSql({requestId:'req-hist-code5-a',operationKey:'admission:lid:code5'}));
 const row5=candidateRow(w.file,'code5');
 const gated=await applyRatedTerminal(env,{archiveSha:SHA,code:'code5',expectedRev:row5.rev,state:'verified',tmdb:'777',history:histOf('code5'),manifestId:'never-published',now});
 assert.deepEqual([gated.outcome,gated.reason],['refused','manifest_incomplete']);
 assert.equal((await applyRatedTerminal(env,{archiveSha:SHA,code:'code5',expectedRev:row5.rev,state:'verified',tmdb:'777',history:histOf('code5'),manifestId:MANIFEST,now})).outcome,'applied');
 // owned attempt: a live pending attempt inside its window holds; an expired one does not
 sql(w.file,receiptSql({requestId:'req-hist-code6-a',operationKey:'admission:lid:code6'}));
 sql(w.file,receiptSql({requestId:'own-req-6',operationKey:'admission:lid:code6',state:'pending',nextAttemptAt:'2027-01-01T00:00:00.000Z'}));
 const row6=candidateRow(w.file,'code6');
 await rejects(applyRatedTerminal(env,{archiveSha:SHA,code:'code6',expectedRev:row6.rev,state:'verified',tmdb:'606',history:histOf('code6'),manifestId:MANIFEST,ownedAttempt:{origin:'rated_admission_retention',operationKey:'admission:lid:code7',requestId:'own-req-6',attempt:1},now}),'attempt_scope_mismatch','admission:lid:code6');
 const owned=await applyRatedTerminal(env,{archiveSha:SHA,code:'code6',expectedRev:row6.rev,state:'verified',tmdb:'606',history:histOf('code6'),manifestId:MANIFEST,ownedAttempt:{origin:'rated_admission_retention',operationKey:'admission:lid:code6',requestId:'own-req-6',attempt:1},now});
 assert.equal(owned.outcome,'applied');
 sql(w.file,receiptSql({requestId:'req-hist-code7-a',operationKey:'admission:lid:code7'}));
 sql(w.file,receiptSql({requestId:'own-req-7',operationKey:'admission:lid:code7',state:'pending',nextAttemptAt:'2026-12-07T09:00:00.000Z'}));
 const row7=candidateRow(w.file,'code7');
 const expiredOwn=await applyRatedTerminal(env,{archiveSha:SHA,code:'code7',expectedRev:row7.rev,state:'verified',tmdb:'707',history:histOf('code7'),manifestId:MANIFEST,ownedAttempt:{origin:'rated_admission_retention',operationKey:'admission:lid:code7',requestId:'own-req-7',attempt:1},now});
 assert.deepEqual([expiredOwn.outcome,expiredOwn.reason,candidateRow(w.file,'code7').state],['refused','attempt_not_owned','pending']);
 // a tampered manifest digest refuses disposition (the pin is validated, not just complete=1)
 sql(w.file,`UPDATE personal_documents_manifest SET inventory_sha256='${'c'.repeat(64)}' WHERE manifest_id='${MANIFEST}';`);
 const row3b=candidateRow(w.file,'code3');
 const tampered=await applyRatedTerminal(env,{archiveSha:SHA,code:'code3',expectedRev:row3b.rev,state:'verified',tmdb:'556',history:{origin:'rated_admission_retention',operationKey:'admission:lid:code3',fingerprint:{count:2,applied:2}},manifestId:MANIFEST,now});
 assert.deepEqual([tampered.outcome,tampered.reason],['refused','manifest_inconsistent']);
 // the receipt budget: a concurrent bumper forces every write attempt to lose, bounded at 5
 let wf=null,bumps=0;
 const onBatch=async statements=>{
  if(wf&&statements.some(statement=>/UPDATE personal_rated_candidate/.test(statement.text))){
   bumps++;
   sql(wf,`UPDATE personal_rated_archive SET revision=revision+1,updated_at='${T0}' WHERE archive_sha256='${SHA}';`);
  }
 };
 const wb=world({onBatch});wf=wb.file;
 await registerRatedCandidates(wb.env,{archiveSha:SHA,generatedAt:T0,now,candidates:[cand('code9')]});
 await publishDocumentsManifest(wb.env,{keys:[`letterboxd/imports/${SHA}/rated-candidates.json`],now});
 sql(wb.file,receiptSql({requestId:'req-hist-code9-a',operationKey:'admission:lid:code9'}));
 await rejects(applyRatedTerminal(wb.env,{archiveSha:SHA,code:'code9',expectedRev:1,state:'verified',tmdb:'999',history:histOf('code9'),manifestId:MANIFEST,now}),'write_contention');
 assert.equal(bumps,5);
 assert.equal(candidateRow(wb.file,'code9').state,'pending');
 // a marker that moves between attempts is refused, never silently re-admitted at the new generation
 let wf2=null,movedOnce=false;
 const onBatch2=async statements=>{
  if(wf2&&!movedOnce&&statements.some(statement=>/UPDATE personal_rated_candidate/.test(statement.text))){
   movedOnce=true;
   sql(wf2,"UPDATE personal_stage SET generation=2,flip_generation=2 WHERE stage='C';");
  }
 };
 const wm2=world({onBatch:onBatch2});wf2=wm2.file;
 await registerRatedCandidates(wm2.env,{archiveSha:SHA,generatedAt:T0,now,candidates:[cand('code10')]});
 await publishDocumentsManifest(wm2.env,{keys:[`letterboxd/imports/${SHA}/rated-candidates.json`],now});
 sql(wm2.file,receiptSql({requestId:'req-hist-code10-a',operationKey:'admission:lid:code10'}));
 await rejects(applyRatedTerminal(wm2.env,{archiveSha:SHA,code:'code10',expectedRev:1,state:'verified',tmdb:'111',history:histOf('code10'),manifestId:MANIFEST,now}),'marker_generation_moved');
 // a owned attempt that expires between the read and the batch is refused by the database-time assertion
 let wf3=null,expiredOnce=false;
 const onBatch3=async statements=>{
  if(wf3&&!expiredOnce&&statements.some(statement=>/UPDATE personal_rated_candidate/.test(statement.text))){
   expiredOnce=true;
   sql(wf3,"UPDATE canonical_write_receipt SET attempts=attempts+1,next_attempt_at='2020-01-01T00:00:00.000Z' WHERE request_id='own-req-8';");
  }
 };
 const wd=world({onBatch:onBatch3});wf3=wd.file;
 await registerRatedCandidates(wd.env,{archiveSha:SHA,generatedAt:T0,now,candidates:[cand('code8')]});
 await publishDocumentsManifest(wd.env,{keys:[`letterboxd/imports/${SHA}/rated-candidates.json`],now});
 sql(wd.file,receiptSql({requestId:'req-hist-code8-a',operationKey:'admission:lid:code8'}));
 sql(wd.file,receiptSql({requestId:'own-req-8',operationKey:'admission:lid:code8',state:'pending',nextAttemptAt:'2027-01-01T00:00:00.000Z'}));
 const delayed=await applyRatedTerminal(wd.env,{archiveSha:SHA,code:'code8',expectedRev:1,state:'verified',tmdb:'808',history:histOf('code8'),manifestId:MANIFEST,ownedAttempt:{origin:'rated_admission_retention',operationKey:'admission:lid:code8',requestId:'own-req-8',attempt:1},now});
 assert.deepEqual([delayed.outcome,delayed.reason,candidateRow(wd.file,'code8').state],['refused','attempt_not_owned','pending']);
 // the batch envelope: 1000 fresh candidates register in constant statements
 let maxStmts=0;
 const we=world({onBatch:async statements=>{maxStmts=Math.max(maxStmts,statements.length);}});
 const bulk=await registerRatedCandidates(we.env,{archiveSha:SHA,generatedAt:T0,now,candidates:Array.from({length:1000},(_,i)=>cand('bulk'+String(i).padStart(4,'0')))});
 assert.equal(bulk.added.length,1000);
 assert.ok(maxStmts<=10,'registration stays inside the batch envelope, got '+maxStmts);
}

// ---- D  documents-manifest ----
{
 const now=clock(),w=world({}),env=w.env;
 const ratedKey=`letterboxd/imports/${SHA}/rated-candidates.json`,intentKey=`letterboxd/imports/${SHA}/chunks/000001.intent.json`;
 const pub=await publishDocumentsManifest(env,{keys:[ratedKey,intentKey],now});
 assert.deepEqual([pub.outcome,pub.count],['published',2]);
 const valid=await validateDocumentsManifest(env);
 assert.deepEqual([valid.count,valid.keys],[2,[intentKey,ratedKey]]);
 assert.deepEqual(await publishDocumentsManifest(env,{keys:[ratedKey,intentKey],now}),{outcome:'already',replay:true,count:2});
 assert.equal((await publishDocumentsManifest(env,{keys:[ratedKey],now})).outcome,'manifest_conflict');
 await rejects(publishDocumentsManifest(env,{manifestId:'bad-keys',keys:['letterboxd/imports/nope.json'],now}),'admission_documents_inconsistent');
 await publishDocumentsManifest(env,{manifestId:'incomplete-one',complete:false,keys:[],now});
 await rejects(validateDocumentsManifest(env,{manifestId:'incomplete-one'}),'admission_documents_not_imported','incomplete-one');
 sql(w.file,`UPDATE personal_documents_manifest SET inventory_sha256='${'c'.repeat(64)}' WHERE manifest_id='documents-manifest';`);
 await rejects(validateDocumentsManifest(env),'admission_documents_inconsistent','inventorySha256');
 await publishDocumentsManifest(env,{manifestId:'v2-manifest',schemaVersion:2,complete:true,keys:[],now});
 await rejects(validateDocumentsManifest(env,{manifestId:'v2-manifest'}),'admission_documents_not_imported','v2-manifest');
 // the batch envelope: a 2000-key complete manifest publishes in constant statements, never split pieces
 let maxStmts=0;
 const we=world({onBatch:async statements=>{maxStmts=Math.max(maxStmts,statements.length);}});
 const manyKeys=Array.from({length:2000},(_,i)=>`letterboxd/imports/${SHA}/chunks/${String(i).padStart(6,'0')}.intent.json`);
 assert.equal((await publishDocumentsManifest(we.env,{keys:manyKeys,now})).count,2000);
 assert.ok(maxStmts<=10,'manifest publication stays inside the batch envelope, got '+maxStmts);
 assert.equal((await validateDocumentsManifest(we.env)).count,2000);
}

// ---- E  baseline chunk: intent, per-item application, terminal receipt ----
{
 const now=clock(),w=world({}),env=w.env;
 sql(w.file,"INSERT INTO film_external_id VALUES ('film:a','tmdb','101',1,0,NULL),('film:b','tmdb','202',1,0,NULL),('film:b','letterboxd','lidB',1,0,NULL),('film:b','tmdb','103',1,0,NULL),('film:a','tmdb','303',1,0,NULL),('film:a','tmdb','404',1,0,NULL),('film:a','tmdb','606',1,0,NULL);");
 sql(w.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:c',2,NULL,'T film:c','2026-12-07T09:00:00.000Z');");
 const ratedRow=(film,tmdb,code)=>`INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('${film}','${tmdb}','${code}','${SHA}','Rated ${code}',1999,'tmdb_${tmdb}','tmdb_${tmdb}','2026-12-07T09:00:00.000Z','req-${code}','2026-12-07T09:00:00.000Z');`;
 sql(w.file,ratedRow('film:b','202','lidB'));
 await publishDocumentsManifest(env,{keys:[`letterboxd/imports/${SHA}/rated-candidates.json`],now});
 const items=[
  {lid:'lidA',tmdb:'101',facts:{rating:4,watched:true},effectiveOn:{}},
  {lid:'lidB',tmdb:'202',identity:'inferred',admit:{title:'Film B',year:1999},facts:{watched:true},effectiveOn:{}},
 ];
 const normalized=[
  {lid:'lidA',tmdb:'101',facts:{rating:4,watched:true},effectiveOn:{}},
  {lid:'lidB',tmdb:'202',facts:{watched:true},effectiveOn:{},identity:'inferred',admit:{title:'Film B',year:1999}},
 ];
 const expectedHash=createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
 const open=await openImportChunk(env,{archiveSha:SHA,chunk:3,originGeneratedAt:T0,originGeneratedSource:'archive_name',items,now});
 assert.deepEqual([open.outcome,open.items,open.itemsHash],['opened',2,expectedHash],'the module derives the retained normalized items hash itself');
 assert.equal((await openImportChunk(env,{archiveSha:SHA,chunk:3,originGeneratedAt:T0,originGeneratedSource:'archive_name',items,now})).outcome,'intent_replay');
 await rejects(openImportChunk(env,{archiveSha:SHA,chunk:3,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{...items[0],tmdb:'102'},items[1]],now}),'chunk_conflict');
 await rejects(openImportChunk(env,{archiveSha:SHA,chunk:3,originGeneratedAt:T0,originGeneratedSource:'owner_declared',items,now}),'chunk_conflict');
 const early=await sealImportChunk(env,{archiveSha:SHA,chunk:3,manifestId:'documents-manifest',now});
 assert.equal(early.outcome,'refused');assert.equal(early.reason,'items_incomplete');
 assert.deepEqual([...early.planned].sort(),['lidA','lidB']);
 assert.equal((await readImportChunk(env,SHA,3)).receipt,null);
 await rejects(sealImportChunk(env,{archiveSha:SHA,chunk:3,now}),'manifest_required');
 // the per-item record asserts actual completed effects: expected observations, the Film the pinned claims name,
 // and readback from fact/floor state
 const obsFor=async(filmId,fact,value)=>observe({factKey:filmId,fact,value,observedAt:T0,source:'letterboxd_export',sourceRef:SHA});
 const ratingObs=await obsFor('film:a','rating',4),watchedObsA=await obsFor('film:a','watched',true);
 const wrongFilm=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidA',filmId:'film:b',facts:[{kind:'rating',observationId:ratingObs.observationId,outcome:'new'},{kind:'watched',observationId:watchedObsA.observationId,outcome:'new'}],now});
 assert.deepEqual([wrongFilm.outcome,wrongFilm.reason],['refused','film_mismatch'],'the Film must be the one the pinned item claims name');
 const noWrite=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidA',filmId:'film:a',facts:[{kind:'rating',observationId:ratingObs.observationId,outcome:'new'},{kind:'watched',observationId:watchedObsA.observationId,outcome:'new'}],now});
 assert.deepEqual([noWrite.outcome,noWrite.reason],['refused','readback_failed'],'applied without the fact write is refused');
 assert.equal((await recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidA',filmId:'film:a',facts:[],now})).reason,'planned_facts_incomplete');
 await rejects(recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidA',filmId:'film:a',facts:[{kind:'rating',observationId:'e'.repeat(64),outcome:'new'},{kind:'watched',observationId:watchedObsA.observationId,outcome:'new'}],now}),'chunk_item_conflict','lidA');
 const wRating=await writeObservation(env,{filmId:'film:a',kind:'rating',observation:ratingObs,sourceKey:'letterboxd:lidA',now});
 const wWatched=await writeObservation(env,{filmId:'film:a',kind:'watched',observation:watchedObsA,sourceKey:'letterboxd:lidA',now});
 assert.deepEqual([wRating.outcome,wWatched.outcome],['new','new']);
 const appliedFacts=[{kind:'rating',observationId:ratingObs.observationId,outcome:'new'},{kind:'watched',observationId:watchedObsA.observationId,outcome:'new'}];
 const applied=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidA',filmId:'film:a',outcome:'new',facts:appliedFacts,now});
 assert.deepEqual([applied.outcome,applied.state],['recorded','applied']);
 assert.equal((await readImportChunk(env,SHA,3)).items.find(item=>item.lid==='lidA').film_id,'film:a','the applied item retains its bound Film');
 assert.equal((await recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidA',filmId:'film:a',outcome:'new',facts:appliedFacts,now})).outcome,'already_applied');
 const replayedWrite=await writeObservation(env,{filmId:'film:a',kind:'rating',observation:ratingObs,sourceKey:'letterboxd:lidA',now});
 assert.deepEqual([replayedWrite.outcome,replayedWrite.written],['unchanged',false],'a lost-response replay of the same observation is a no-op in the fact writer');
 await rejects(recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidA',filmId:'film:a',facts:[{kind:'rating',observationId:'e'.repeat(64),outcome:'new'}],now}),'chunk_item_conflict','lidA');
 const watchedObsB=await obsFor('film:b','watched',true);
 assert.equal((await writeObservation(env,{filmId:'film:b',kind:'watched',observation:watchedObsB,sourceKey:'letterboxd:lidB',now})).outcome,'new');
 assert.deepEqual(await recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidB',filmId:'film:b',verdict:'present',outcome:'new',facts:[{kind:'watched',observationId:watchedObsB.observationId,outcome:'new'}],now}).then(out=>[out.outcome,out.state]),['recorded','applied']);
 // a replay claiming a different verdict than the retained one is a conflict, not a replay (before seal)
 await rejects(recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidB',filmId:'film:b',verdict:'admitted',outcome:'new',facts:[{kind:'watched',observationId:watchedObsB.observationId,outcome:'new'}],now}),'chunk_item_conflict','lidB');
 // seal: applicable admission guards are mandatory, two independent history keys seal together, tampered fact rows unprove
 const keyB='admission:lid:lidB';
 sql(w.file,receiptSql({requestId:'req-chunk-3-a',operationKey:keyB}));
 sql(w.file,receiptSql({requestId:'req-chunk-3-b',operationKey:keyB}));
 const assertionB={origin:'rated_admission_retention',operationKey:keyB,fingerprint:{count:2,applied:2}};
 const assertionA={origin:'rated_admission_retention',operationKey:'admission:lid:lidA',fingerprint:{count:0,applied:0}};
 const genBefore=generation(w.file);
 const noGuard=await sealImportChunk(env,{archiveSha:SHA,chunk:3,manifestId:'documents-manifest',historyAssertions:[assertionA],now});
 assert.deepEqual([noGuard.outcome,noGuard.reason,noGuard.items],['refused','applicable_guard_missing',['lidB']],'an inferred/admit item cannot seal without its own reconciled history');
 const moved=await sealImportChunk(env,{archiveSha:SHA,chunk:3,manifestId:'documents-manifest',historyAssertions:[{...assertionB,fingerprint:{count:1,applied:1}},assertionA],now});
 assert.deepEqual([moved.outcome,moved.reason],['refused','history_moved']);
 assert.equal((await readImportChunk(env,SHA,3)).receipt,null);
 assert.equal(generation(w.file),genBefore);
 sql(w.file,"DELETE FROM film_rated_admission WHERE source_code='lidB';");
 const noVerdictEvidence=await sealImportChunk(env,{archiveSha:SHA,chunk:3,manifestId:'documents-manifest',historyAssertions:[assertionB,assertionA],now});
 assert.deepEqual([noVerdictEvidence.outcome,noVerdictEvidence.reason,noVerdictEvidence.items],['refused','verdict_evidence_missing',['lidB']],'a trusted TMDB claim alone does not prove the admission verdict at seal');
 sql(w.file,ratedRow('film:b','202','lidB'));
 sql(w.file,"DELETE FROM personal_import_chunk_item_fact WHERE lid='lidB';");
 const unproven=await sealImportChunk(env,{archiveSha:SHA,chunk:3,manifestId:'documents-manifest',historyAssertions:[assertionB,assertionA],now});
 assert.deepEqual([unproven.outcome,unproven.reason,unproven.items],['refused','items_unproven',['lidB']]);
 sql(w.file,`INSERT INTO personal_import_chunk_item_fact (archive_sha256,chunk_no,lid,fact_kind,observation_id,outcome) VALUES ('${SHA}',3,'lidB','watched','${watchedObsB.observationId}','new');`);
 const sealed=await sealImportChunk(env,{archiveSha:SHA,chunk:3,manifestId:'documents-manifest',historyAssertions:[assertionB,assertionA],now});
 assert.equal(sealed.outcome,'sealed');
 assert.equal(sealed.receipt.items_hash,expectedHash);
 const chunk=await readImportChunk(env,SHA,3);
 assert.deepEqual([chunk.receipt.item_count,chunk.receipt.conflict_count],[2,0]);
 assert.deepEqual(chunk.items.map(item=>[item.lid,item.state]),[['lidA','applied'],['lidB','applied']]);
 assert.equal(chunk.facts.length,3);
 assert.equal((await sealImportChunk(env,{archiveSha:SHA,chunk:3,manifestId:'documents-manifest',historyAssertions:[assertionB,assertionA],now})).outcome,'already');
 assert.equal((await openImportChunk(env,{archiveSha:SHA,chunk:3,originGeneratedAt:T0,originGeneratedSource:'archive_name',items,now})).outcome,'sealed','a sealed chunk replays only to its exact content');
 await rejects(openImportChunk(env,{archiveSha:SHA,chunk:3,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{...items[0],tmdb:'102'},items[1]],now}),'chunk_conflict');
 assert.equal((await recordChunkItemApplication(env,{archiveSha:SHA,chunk:3,lid:'lidA',filmId:'film:a',facts:appliedFacts,now})).outcome,'sealed');
 assert.throws(()=>sql(w.file,'UPDATE personal_import_receipt SET item_count=99 WHERE chunk_no=3;'),/personal_import_receipt_immutable/);
 // an older planned observation reads back behind a greater stored fact and records as `older`
 const olderItems=[{lid:'lidC',tmdb:'103',facts:{rating:4,watched:true},effectiveOn:{}}];
 await openImportChunk(env,{archiveSha:SHA,chunk:4,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:olderItems,now});
 const rating5Obs=await observe({factKey:'film:b',fact:'rating',value:5,observedAt:'2026-12-08T10:00:00.000Z',source:'letterboxd_export',sourceRef:SHA});
 assert.equal((await writeObservation(env,{filmId:'film:b',kind:'rating',observation:rating5Obs,sourceKey:'letterboxd:lidC',now})).outcome,'new');
 const rating4ObsB=await obsFor('film:b','rating',4);
 const older=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:4,lid:'lidC',filmId:'film:b',outcome:'older',facts:[{kind:'rating',observationId:rating4ObsB.observationId,outcome:'older'},{kind:'watched',observationId:watchedObsB.observationId,outcome:'unchanged'}],now});
 assert.deepEqual([older.outcome,older.state],['recorded','applied']);
 // a missing admission/link effect refuses the record: no claim names this item's Film
 await openImportChunk(env,{archiveSha:SHA,chunk:6,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidE',tmdb:'999',identity:'inferred',admit:{title:'Film E',year:2000},facts:{watched:true},effectiveOn:{}}],now});
 const unbound=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:6,lid:'lidE',filmId:'film:b',verdict:'admitted',outcome:'new',facts:[{kind:'watched',observationId:watchedObsB.observationId,outcome:'new'}],now});
 assert.deepEqual([unbound.outcome,unbound.reason],['refused','admission_missing']);
 // a watchlist-only item has no relational fact: an explicit outcome with no fact rows is its genuine proof
 await openImportChunk(env,{archiveSha:SHA,chunk:5,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidD',tmdb:'104',facts:{watchlist:true},effectiveOn:{}}],now});
 assert.deepEqual(await recordChunkItemApplication(env,{archiveSha:SHA,chunk:5,lid:'lidD',outcome:'watchlist_only',facts:[],now}).then(out=>[out.outcome,out.state]),['recorded','applied']);
 // the admission verdict itself: a pre-existing TMDB Film without the admission effect cannot be recorded applied
 await openImportChunk(env,{archiveSha:SHA,chunk:7,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidX',tmdb:'303',identity:'inferred',admit:{title:'Film X',year:2003},facts:{watched:true},effectiveOn:{}}],now});
 const missingAdmission=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:7,lid:'lidX',filmId:'film:a',verdict:'admitted',outcome:'unchanged',facts:[{kind:'watched',observationId:watchedObsA.observationId,outcome:'unchanged'}],now});
 assert.deepEqual([missingAdmission.outcome,missingAdmission.reason],['refused','admission_missing'],'a trusted TMDB claim proves identity, not the admission effect');
 sql(w.file,ratedRow('film:a','303','lidX'));
 assert.deepEqual(await recordChunkItemApplication(env,{archiveSha:SHA,chunk:7,lid:'lidX',filmId:'film:a',verdict:'admitted',outcome:'unchanged',facts:[{kind:'watched',observationId:watchedObsA.observationId,outcome:'unchanged'}],now}).then(out=>[out.outcome,out.state]),['recorded','applied'],'the performed admission read back from film_rated_admission records');
 assert.equal((await readImportChunk(env,SHA,7)).items[0].verdict,'admitted');
 // inferred link-only (no admit planned): an already catalog-held movie links by lineage + trusted claim, no admission row demanded
 await openImportChunk(env,{archiveSha:SHA,chunk:8,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidZ',tmdb:'202',identity:'inferred',facts:{watched:true},effectiveOn:{}}],now});
 sql(w.file,`INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES ('lb-lidZ','film:b',NULL,'${T0}');`);
 assert.deepEqual(await recordChunkItemApplication(env,{archiveSha:SHA,chunk:8,lid:'lidZ',filmId:'film:b',outcome:'unchanged',facts:[{kind:'watched',observationId:watchedObsB.observationId,outcome:'unchanged'}],now}).then(out=>[out.outcome,out.state]),['recorded','applied']);
 // legitimate conflict: the lid is admitted on another Film; only a conflict record (no facts) is terminal
 sql(w.file,ratedRow('film:c','505','lidC2'));
 await openImportChunk(env,{archiveSha:SHA,chunk:9,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidC2',tmdb:'404',identity:'inferred',admit:{title:'Film C2',year:2004},facts:{watched:true},effectiveOn:{}}],now});
 assert.equal((await recordChunkItemApplication(env,{archiveSha:SHA,chunk:9,lid:'lidC2',filmId:'film:a',verdict:'admitted',outcome:'new',facts:[{kind:'watched',observationId:watchedObsA.observationId,outcome:'new'}],now})).reason,'verdict_mismatch');
 assert.deepEqual(await recordChunkItemApplication(env,{archiveSha:SHA,chunk:9,lid:'lidC2',state:'conflict',verdict:'conflict',outcome:'alias_conflict',facts:[],now}).then(out=>[out.outcome,out.state]),['recorded','conflict']);
 assert.equal((await readImportChunk(env,SHA,9)).items[0].film_id,'film:a','the conflict item retains the planner-resolved TMDB target, never the opposing holder');
 sql(w.file,receiptSql({requestId:'req-chunk-9-a',operationKey:'admission:lid:lidC2'}));
 sql(w.file,receiptSql({requestId:'req-chunk-9-b',operationKey:'admission:lid:lidC2'}));
 const sealed9=await sealImportChunk(env,{archiveSha:SHA,chunk:9,manifestId:'documents-manifest',historyAssertions:[{origin:'rated_admission_retention',operationKey:'admission:lid:lidC2',fingerprint:{count:2,applied:2}}],now});
 assert.deepEqual([sealed9.outcome,sealed9.receipt.conflict_count],['sealed',1],'the legitimate conflict seals end to end');
 // an unsettled admission attempt cannot become terminal evidence
 sql(w.file,receiptSql({requestId:'own-lidH-1',operationKey:'admission:lid:lidH',state:'pending'}));
 await openImportChunk(env,{archiveSha:SHA,chunk:10,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidH',tmdb:'606',identity:'inferred',admit:{title:'Film H',year:2006},facts:{watched:true},effectiveOn:{}}],now});
 const unsettled=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:10,lid:'lidH',filmId:'film:a',verdict:'admitted',outcome:'unchanged',facts:[{kind:'watched',observationId:watchedObsA.observationId,outcome:'unchanged'}],now});
 assert.deepEqual([unsettled.outcome,unsettled.reason],['refused','admission_unsettled']);
 // watchlist-only inferred item: the verdict and Film binding still apply, with no fact rows
 sql(w.file,`INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES ('lb-lidW','film:b',NULL,'${T0}');`);
 await openImportChunk(env,{archiveSha:SHA,chunk:11,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidW',tmdb:'202',identity:'inferred',facts:{watchlist:true},effectiveOn:{}}],now});
 assert.deepEqual(await recordChunkItemApplication(env,{archiveSha:SHA,chunk:11,lid:'lidW',filmId:'film:b',outcome:'watchlist_only',facts:[],now}).then(out=>[out.outcome,out.state]),['recorded','applied']);
 assert.deepEqual((await readImportChunk(env,SHA,11)).items.map(item=>[item.film_id,item.verdict]),[['film:b',null]]);
 // inferred link-only (no admit planned): the existing link/lineage evidence, not a rated admission, is the proof
 sql(w.file,`INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES ('lb-lidL','film:b',NULL,'${T0}');`);
 await openImportChunk(env,{archiveSha:SHA,chunk:12,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidL',tmdb:'202',identity:'inferred',facts:{watched:true},effectiveOn:{}}],now});
 assert.deepEqual(await recordChunkItemApplication(env,{archiveSha:SHA,chunk:12,lid:'lidL',filmId:'film:b',outcome:'unchanged',facts:[{kind:'watched',observationId:watchedObsB.observationId,outcome:'unchanged'}],now}).then(out=>[out.outcome,out.state]),['recorded','applied']);
 sql(w.file,"DELETE FROM personal_lineage WHERE legacy_key='lb-lidL';");
 const linkGone=await sealImportChunk(env,{archiveSha:SHA,chunk:12,manifestId:'documents-manifest',now});
 assert.deepEqual([linkGone.outcome,linkGone.reason,linkGone.items],['refused','link_evidence_missing',['lidL']],'a changed link cannot authorize the terminal seal');
 sql(w.file,`INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES ('lb-lidL','film:b',NULL,'${T0}');`);
 assert.equal((await sealImportChunk(env,{archiveSha:SHA,chunk:12,manifestId:'documents-manifest',now})).outcome,'sealed','link-only seals on manifest and link evidence, no admission history demanded');
 await openImportChunk(env,{archiveSha:SHA,chunk:13,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidM',tmdb:'202',identity:'inferred',facts:{watched:true},effectiveOn:{}}],now});
 const noLink=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:13,lid:'lidM',filmId:'film:b',outcome:'unchanged',facts:[{kind:'watched',observationId:watchedObsB.observationId,outcome:'unchanged'}],now});
 assert.deepEqual([noLink.outcome,noLink.reason],['refused','link_missing'],'inferred provenance without the link row is not evidence');
 // held (competing claim) and redirect targets refuse through the retained planner, never a parallel resolver
 sql(w.file,"INSERT INTO film_external_id VALUES ('film:a','tmdb','707',1,0,NULL),('film:b','tmdb','707',1,1,NULL);");
 await openImportChunk(env,{archiveSha:SHA,chunk:14,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidHeld',tmdb:'707',identity:'inferred',admit:{title:'Film H',year:2007},facts:{watched:true},effectiveOn:{}}],now});
 const heldObs=await obsFor('film:a','watched',true);
 const held=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:14,lid:'lidHeld',filmId:'film:a',verdict:'admitted',outcome:'new',facts:[{kind:'watched',observationId:heldObs.observationId,outcome:'new'}],now});
 assert.deepEqual([held.outcome,held.reason],['refused','admission_held']);
 sql(w.file,"INSERT INTO film_external_id VALUES ('film:a','tmdb','808',1,0,NULL);INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:a','film:b','2026-12-07T09:00:00.000Z');");
 await openImportChunk(env,{archiveSha:SHA,chunk:15,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidR',tmdb:'808',identity:'inferred',admit:{title:'Film R',year:2008},facts:{watched:true},effectiveOn:{}}],now});
 const redirected=await recordChunkItemApplication(env,{archiveSha:SHA,chunk:15,lid:'lidR',filmId:'film:a',verdict:'admitted',outcome:'new',facts:[{kind:'watched',observationId:heldObs.observationId,outcome:'new'}],now});
 assert.deepEqual([redirected.outcome,redirected.reason],['refused','admission_redirect']);
 // commit-time interleaving: a competing claim landing between the seal read and the receipt batch aborts the seal
 let wp=null,claimBumped=false;
 const w5=world({onBatch:async statements=>{
  if(wp&&!claimBumped&&statements.some(statement=>/INSERT INTO personal_import_receipt/.test(statement.text))){
   claimBumped=true;
   sql(wp.file,"INSERT INTO film_external_id VALUES ('film:a','tmdb','202',1,1,NULL);");
  }
 }});wp=w5;
 sql(w5.file,"INSERT INTO film_external_id VALUES ('film:b','tmdb','202',1,0,NULL);");
 sql(w5.file,ratedRow('film:b','202','lidP'));
 await publishDocumentsManifest(w5.env,{keys:[`letterboxd/imports/${SHA}/rated-candidates.json`],now});
 await openImportChunk(w5.env,{archiveSha:SHA,chunk:20,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidP',tmdb:'202',identity:'inferred',admit:{title:'Film P',year:2020},facts:{watched:true},effectiveOn:{}}],now});
 const watchedP=await obsFor('film:b','watched',true);
 assert.equal((await writeObservation(w5.env,{filmId:'film:b',kind:'watched',observation:watchedP,sourceKey:'letterboxd:lidP',now})).outcome,'new');
 assert.equal((await recordChunkItemApplication(w5.env,{archiveSha:SHA,chunk:20,lid:'lidP',filmId:'film:b',verdict:'present',outcome:'new',facts:[{kind:'watched',observationId:watchedP.observationId,outcome:'new'}],now})).state,'applied');
 sql(w5.file,receiptSql({requestId:'req-chunk-20-a',operationKey:'admission:lid:lidP'}));
 const raced=await sealImportChunk(w5.env,{archiveSha:SHA,chunk:20,manifestId:'documents-manifest',historyAssertions:[{origin:'rated_admission_retention',operationKey:'admission:lid:lidP',fingerprint:{count:1,applied:1}}],now});
 assert.deepEqual([raced.outcome,raced.reason,raced.items],['refused','verdict_evidence_missing',['lidP']],'a competing claim between read and receipt batch cannot seal on the stale verdict');
 assert.equal((await readImportChunk(w5.env,SHA,20)).receipt,null);
 // link pin interleaving: deleting the lineage row between read and receipt batch aborts the link-only seal
 let wq=null,linkBumped=false;
 const w6=world({onBatch:async statements=>{
  if(wq&&!linkBumped&&statements.some(statement=>/INSERT INTO personal_import_receipt/.test(statement.text))){
   linkBumped=true;
   sql(wq.file,"DELETE FROM personal_lineage WHERE legacy_key='lb-lidL2';");
  }
 }});wq=w6;
 sql(w6.file,"INSERT INTO film_external_id VALUES ('film:b','tmdb','202',1,0,NULL);");
 sql(w6.file,`INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES ('lb-lidL2','film:b',NULL,'${T0}');`);
 await publishDocumentsManifest(w6.env,{keys:[`letterboxd/imports/${SHA}/rated-candidates.json`],now});
 await openImportChunk(w6.env,{archiveSha:SHA,chunk:21,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidL2',tmdb:'202',identity:'inferred',facts:{watched:true},effectiveOn:{}}],now});
 const watchedL2=await obsFor('film:b','watched',true);
 assert.equal((await writeObservation(w6.env,{filmId:'film:b',kind:'watched',observation:watchedL2,sourceKey:'letterboxd:lidL2',now})).outcome,'new');
 assert.equal((await recordChunkItemApplication(w6.env,{archiveSha:SHA,chunk:21,lid:'lidL2',filmId:'film:b',outcome:'new',facts:[{kind:'watched',observationId:watchedL2.observationId,outcome:'new'}],now})).state,'applied');
 const linkRaced=await sealImportChunk(w6.env,{archiveSha:SHA,chunk:21,manifestId:'documents-manifest',now});
 assert.deepEqual([linkRaced.outcome,linkRaced.reason,linkRaced.items],['refused','link_evidence_missing',['lidL2']]);
 assert.equal((await readImportChunk(w6.env,SHA,21)).receipt,null);
 // owner-claim pin interleaving: deleting the sole trusted TMDB claim between read and receipt batch aborts the link-only seal
 let wr=null,claimDeleted=false;
 const w7=world({onBatch:async statements=>{
  if(wr&&!claimDeleted&&statements.some(statement=>/INSERT INTO personal_import_receipt/.test(statement.text))){
   claimDeleted=true;
   sql(wr.file,"DELETE FROM film_external_id WHERE scheme='tmdb' AND value='203';");
  }
 }});wr=w7;
 sql(w7.file,"INSERT INTO film_external_id VALUES ('film:b','tmdb','203',1,0,NULL);");
 sql(w7.file,`INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES ('lb-lidL3','film:b',NULL,'${T0}');`);
 await publishDocumentsManifest(w7.env,{keys:[`letterboxd/imports/${SHA}/rated-candidates.json`],now});
 await openImportChunk(w7.env,{archiveSha:SHA,chunk:22,originGeneratedAt:T0,originGeneratedSource:'archive_name',items:[{lid:'lidL3',tmdb:'203',identity:'inferred',facts:{watched:true},effectiveOn:{}}],now});
 const watchedL3=await obsFor('film:b','watched',true);
 assert.equal((await writeObservation(w7.env,{filmId:'film:b',kind:'watched',observation:watchedL3,sourceKey:'letterboxd:lidL3',now})).outcome,'new');
 assert.equal((await recordChunkItemApplication(w7.env,{archiveSha:SHA,chunk:22,lid:'lidL3',filmId:'film:b',outcome:'new',facts:[{kind:'watched',observationId:watchedL3.observationId,outcome:'new'}],now})).state,'applied');
 const claimRaced=await sealImportChunk(w7.env,{archiveSha:SHA,chunk:22,manifestId:'documents-manifest',now});
 assert.deepEqual([claimRaced.outcome,claimRaced.reason,claimRaced.items],['refused','link_evidence_missing',['lidL3']]);
 assert.equal((await readImportChunk(w7.env,SHA,22)).receipt,null);
 assert.equal(one(w7.file,"SELECT COUNT(*) AS n FROM personal_lineage WHERE legacy_key='lb-lidL3'").n,1,'lineage unchanged');
}

// ---- F  executor, run lease, orchestration budget ----
{
 const now=clock(),w=world({}),env=w.env;
 assert.deepEqual([ (await readExecutor(env)).mode,(await readExecutor(env)).epoch ],['external',0]);
 assert.equal((await switchExecutor(env,{action:'close_admission',target:'cloudflare',expectedRev:0,now})).reason,'legacy_executor_retired');
 assert.equal((await readExecutor(env)).rev,0);
 sql(w.file,`INSERT INTO personal_executor (id,mode,from_mode,target_mode,epoch,drain,drain_checked_at,changed_at,completed_at,rev) VALUES (1,'cloudflare',NULL,NULL,3,NULL,NULL,'${T0}',NULL,1);`);
 const switched=await switchExecutor(env,{action:'close_admission',target:'external',expectedRev:1,now});
 assert.deepEqual([switched.outcome,switched.mode,switched.epoch,switched.rev],['switched','switching',4,2]);
 const undrained=await switchExecutor(env,{action:'complete',expectedRev:2,drain:'lease_live',now});
 assert.deepEqual([undrained.outcome,undrained.reason,undrained.drain,undrained.rev],['refused','drain_not_verified','lease_live',3]);
 assert.equal(one(w.file,'SELECT mode,drain FROM personal_executor WHERE id=1').mode,'switching');
 assert.equal((await startRun(env,{runId:'run-sw',trigger:'manual',epoch:4,now})).outcome,'mode_fence','no run starts while the executor is switching');
 const completed=await switchExecutor(env,{action:'complete',expectedRev:3,drain:'verified',now});
 assert.deepEqual([completed.outcome,completed.mode,completed.epoch],['completed','external',4]);
 assert.equal((await switchExecutor(env,{action:'close_admission',target:'external',expectedRev:1,now})).outcome,'stale_revision');
 // run lifecycle: one active run, retained step writes, expiry closes rather than resumes
 assert.equal((await startRun(env,{runId:'run-1',trigger:'manual',epoch:99,now})).outcome,'epoch_fence');
 assert.deepEqual([ (await startRun(env,{runId:'run-1',trigger:'manual',epoch:4,now})).outcome ],['started']);
 assert.equal((await startRun(env,{runId:'run-1',trigger:'manual',epoch:4,now})).outcome,'already_run');
 assert.deepEqual(await startRun(env,{runId:'run-other',trigger:'manual',epoch:4,now}),{outcome:'run_active',runId:'run-1'},'one active run owns the record');
 const leased=await acquireRunLease(env,{runId:'run-1',stepId:'step-1',epoch:4,now});
 assert.deepEqual([leased.outcome,leased.expiresAt,leased.rev],['leased','2026-12-07T10:03:00.000Z',2]);
 assert.equal((await acquireRunLease(env,{runId:'run-1',stepId:'step-2',epoch:4,now})).outcome,'busy');
 assert.equal((await acquireRunLease(env,{runId:'run-1',stepId:'step-1',epoch:4,now})).outcome,'already_owner');
 assert.equal((await acquireRunLease(env,{runId:'run-1',stepId:'step-9',epoch:99,now})).outcome,'epoch_fence');
 assert.equal((await writeRunRecord(env,{runId:'run-1',stepId:'step-2',epoch:4,patch:{phase:'removal'},now})).outcome,'not_owner');
 assert.equal((await writeRunRecord(env,{runId:'run-1',stepId:'step-1',epoch:99,patch:{phase:'removal'},now})).outcome,'epoch_fence');
 const wrote=await writeRunRecord(env,{runId:'run-1',stepId:'step-1',epoch:4,patch:{phase:'removal',checkpointDiaryNextPage:3,diaryPagesRead:2},now});
 assert.deepEqual([wrote.outcome,wrote.rev],['written',3]);
 const runRow=await readRun(env,'run-1');
 assert.deepEqual([runRow.phase,runRow.checkpoint_diary_next_page,runRow.diary_pages_read],['removal',3,2]);
 now.advanceMs(4*MINUTE);
 assert.equal((await writeRunRecord(env,{runId:'run-1',stepId:'step-1',epoch:4,patch:{diaryPagesRead:9},now})).outcome,'lease_lost');
 assert.equal((await acquireRunLease(env,{runId:'run-1',stepId:'step-2',epoch:4,now})).outcome,'run_stale','an expired lease is closed, never silently resumed');
 assert.equal((await closeRunUnknown(env,{runId:'run-1',expectedRev:(await readRun(env,'run-1')).rev,cause:'lease_expired',interruptedPhase:'removal',now})).outcome,'closed_unknown');
 assert.equal((await startRun(env,{runId:'run-1b',trigger:'manual',epoch:4,now})).outcome,'started');
 assert.equal((await acquireRunLease(env,{runId:'run-1b',stepId:'step-2',epoch:4,now})).outcome,'leased');
 assert.equal((await releaseRunLease(env,{runId:'run-1b',stepId:'step-2',epoch:4,patch:{outcome:'diary_off'},now})).outcome,'released');
 assert.equal((await acquireRunLease(env,{runId:'run-1b',stepId:'step-3',epoch:4,now})).outcome,'leased','ordinary release then reacquire is the retained path');
 now.advanceMs(4*MINUTE);
 assert.equal((await finishRun(env,{runId:'run-1b',stepId:'step-3',epoch:4,now})).outcome,'lease_lost','an expired step cannot finish');
 assert.equal((await releaseRunLease(env,{runId:'run-1b',stepId:'step-3',epoch:4,now})).outcome,'lease_lost','an expired step cannot release either');
 assert.equal((await acquireRunLease(env,{runId:'run-1b',stepId:'step-3',epoch:4,now})).outcome,'run_stale');
 assert.equal((await closeRunUnknown(env,{runId:'run-1b',expectedRev:(await readRun(env,'run-1b')).rev,cause:'lease_expired',interruptedPhase:'removal',now})).outcome,'closed_unknown');
 assert.equal((await startRun(env,{runId:'run-1c',trigger:'manual',epoch:4,now})).outcome,'started');
 assert.equal((await acquireRunLease(env,{runId:'run-1c',stepId:'step-3',epoch:4,now})).outcome,'leased');
 assert.equal((await releaseRunLease(env,{runId:'run-1c',stepId:'step-3',epoch:4,now})).outcome,'released','an empty-patch release is a well-formed single statement');
 assert.equal((await acquireRunLease(env,{runId:'run-1c',stepId:'step-3',epoch:4,now})).outcome,'leased');
 const finished=await finishRun(env,{runId:'run-1c',stepId:'step-3',epoch:4,outcome:'done',now});
 assert.deepEqual([finished.outcome,finished.state],['finished','finished']);
 const finRow=await readRun(env,'run-1c');
 assert.deepEqual([finRow.state,finRow.phase,finRow.lease_step],[ 'finished','done',null]);
 assert.equal((await acquireRunLease(env,{runId:'run-1c',stepId:'step-4',epoch:4,now})).outcome,'run_closed');
 assert.equal((await finishRun(env,{runId:'run-1c',stepId:'step-3',epoch:4,now})).outcome,'already_closed');
 // interrupted close: a live lease refuses the unknown close; after expiry it lands
 await startRun(env,{runId:'run-3',trigger:'schedule',epoch:4,now});
 await acquireRunLease(env,{runId:'run-3',stepId:'step-a',epoch:4,now});
 assert.equal((await closeRunUnknown(env,{runId:'run-3',expectedRev:2,cause:'lease_expired',interruptedPhase:'diary',now})).outcome,'lease_live');
 now.advanceMs(4*MINUTE);
 const closed=await closeRunUnknown(env,{runId:'run-3',expectedRev:2,cause:'lease_expired',interruptedPhase:'diary',isolation:{scope:'run',reason:'interrupted'},now});
 assert.equal(closed.outcome,'closed_unknown');
 const unk=await readRun(env,'run-3');
 assert.deepEqual([unk.state,unk.cause,unk.interrupted_phase],[ 'unknown','lease_expired','diary']);
 assert.deepEqual(JSON.parse(unk.isolation_json),{scope:'run',reason:'interrupted'});
 assert.equal((await acquireRunLease(env,{runId:'run-3',stepId:'step-b',epoch:4,now})).outcome,'run_closed');
 // orchestration budget: caps, progress reset, quarantine, clear
 const orch0=await readOrchestration(env);
 assert.deepEqual([orch0.rev,orch0.phase,orch0.budget_consecutive,orch0.budget_total],[0,'idle',0,0]);
 const fail=async(expectedRev,code='network_error')=>recordOrchestrationFailure(env,{expectedRev,code,now});
 let f1=await fail(0);
 assert.deepEqual([f1.outcome,f1.budget.consecutive,f1.budget.total,f1.quarantine],[ 'charged',1,1,null]);
 assert.ok(f1.cooldownUntil);
 await assert.rejects(fail(1,'bogus_code'),/unknown failure code/);
 const prog=await recordOrchestrationProgress(env,{expectedRev:1,now});
 assert.deepEqual([prog.outcome,prog.budget.consecutive,prog.budget.total],['progress',0,1]);
 let rev=2,last=null;
 for(let i=0;i<5;i++){last=await fail(rev);rev++;}
 assert.deepEqual([last.budget.consecutive,last.budget.total],[5,6]);
 assert.deepEqual(last.quarantine,{scope:'run',reason:'budget_exhausted'});
 assert.equal(last.cooldownUntil,null);
 assert.equal((await fail(0)).outcome,'stale_revision');
 const cleared=await clearOrchestrationQuarantine(env,{expectedRev:rev,now});
 assert.equal(cleared.outcome,'cleared');
 const orch1=await readOrchestration(env);
 assert.deepEqual([orch1.budget_consecutive,orch1.budget_total,orch1.quarantine_json,orch1.cooldown_until],[0,0,null,null]);
}

// ---- G  dormancy ----
{
 const objects=name=>rows(name,"SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'personal_%' AND name NOT LIKE 'sqlite_%' ORDER BY type,name");
 assert.deepEqual(objects(after),objects(before),'the staged files add only personal_* objects');
 assert.deepEqual(one(after,'SELECT version FROM schema_contract WHERE id=1'),one(before,'SELECT version FROM schema_contract WHERE id=1'),'the staged apply raises no schema version');
 const stagedSql=STAGED_SQL.replace(/--.*$/gm,'');
 assert.ok(!/schema_contract|ratings_document|ratings_view|canonical_write_receipt/.test(stagedSql),'the staged SQL names no existing authority table');
 const FORBIDDEN=/personal-control|personal_diary_identity|personal_rated_candidate|personal_rated_archive|personal_import_|personal_documents_manifest|personal_sync_run|personal_executor|personal_orchestration/;
 for(const file of fs.readdirSync('src').filter(name=>name.endsWith('.js')&&!/^personal-/.test(name)))
  assert.ok(!FORBIDDEN.test(fs.readFileSync('src/'+file,'utf8')),file+' does not import the Stage C control module');
 for(const file of ['build.mjs','scripts/bundle-scope.mjs','src/worker.js'])
  assert.ok(!FORBIDDEN.test(fs.readFileSync(file,'utf8')),file);
 const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});
 assert.equal(built.status,0,built.stderr);
 const bundle=fs.readFileSync('dist/server/index.js','utf8');
 for(const name of ['personal_diary_identity','personal_diary_backlog','personal_rated_archive','personal_rated_candidate','personal_import_intent','personal_import_chunk_item','personal_import_receipt','personal_documents_manifest','personal_sync_run','personal_executor','personal_orchestration','PersonalControlError','reserveDiaryCheck','sealImportChunk','applyRatedTerminal','recordOrchestrationFailure'])
  assert.ok(!bundle.includes(name),'the bundle does not contain '+name);
 assert.deepEqual(fs.readdirSync('migrations').filter(name=>/personal/i.test(name)),['0073_personal_facts_g1_candidate.sql'],'the numbered G1 file is the only Personal migration; the staged carriers are retired');
}

console.log('personal-control: ok');
