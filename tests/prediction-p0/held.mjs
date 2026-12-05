// AIR-810: held-stage, late-submit, concurrency and cutover-fence fixtures (ADR 0245 decisions 8 and 16; the AIR-748 regression obligation).
//
// STATUS: stage items are data; the scenarios are DECLARATIVE target expectations taken from the accepted text (nothing here simulates a runner, so nothing here passes as an implemented
// behaviour). `validateCutoverOrder` is a pure checker of a recorded phase trace against the protocol order of decision 16; the P11 runner will feed it a real trace.
import {byteLength,canonical,hashOf,T0} from './det.mjs';

// The stage caps of main (src/enrichment.js, ADR 0194): at most 10 items and 57,344 bytes.
export const STAGE_CAP=Object.freeze({items:10,bytes:57344});
// The recorded AIR-748 incident stage: 7 held rows, 38,020 bytes (docs/evidence/prediction/air-748-held-stage-drain-memory-2026-12-02.md).
export const AIR748_STAGE=Object.freeze({rows:7,bytes:38020,kills:9,killsAtStageDrain:8});

const item=(n,pad)=>({filmId:'film:tmdb:'+(9000+n),itemDigest:hashOf('item:'+n),
 origin:{runId:'run-p0-held',profileHash:'profile-a',fingerprintSchemaVersion:1,promptVersion:1,registryDigest:hashOf('registry'),filmInputHash:hashOf('input:'+n)},
 prediction:{predictedRating:3.5,probability4Plus:.45,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['dark']},pad});

// A stage of `rows` items whose canonical JSON sums to exactly `bytes` (the padding is deterministic ASCII). Throws when `bytes` cannot be reached.
export function stageFixture({rows=AIR748_STAGE.rows,bytes=AIR748_STAGE.bytes}={}){
 const items=Array.from({length:rows},(_,n)=>item(n+1,''));
 const base=items.reduce((sum,it)=>sum+byteLength(it),0);
 if(bytes<base)throw new Error('stageFixture: '+bytes+' bytes is below the '+base+' bytes of the bare items');
 let remaining=bytes-base;
 const share=Math.floor(remaining/rows);
 items.forEach((it,at)=>{const give=at===rows-1?remaining:share;it.pad='x'.repeat(give);remaining-=give;});
 return {items,bytes:items.reduce((sum,it)=>sum+byteLength(it),0),digest:hashOf(items.map(it=>it.itemDigest).join(','))};
}
// Boundary stages for the typed refusal of a stage that does not fit (never a truncation).
export const stageBoundaries=()=>({
 atCap:stageFixture({rows:STAGE_CAP.items,bytes:STAGE_CAP.bytes}),
 overItems:stageFixture({rows:STAGE_CAP.items+1,bytes:STAGE_CAP.bytes}),
 overBytes:stageFixture({rows:STAGE_CAP.items,bytes:STAGE_CAP.bytes+1}),
});

const sc=(id,adr,description,steps,expected,extra={})=>({id,adr,description,steps,input:{},expected,target:true,...extra});

// ---- Held, moved and staged proof (decision 8; AIR-748 regression) -----------------------------------------------------------------------------------------------
export const heldScenarios=[
 // The synthetic stage is part of the scenario INPUT (an adapter drains these exact items). Counters are separated by what they mean:
//   wholeCollectionDecodes / wholeDocumentReadsPerHeldFilm: what ADR 0245 forbids (a decode of a whole collection or a read of a whole document for each held Film); target zero.
//   indexedPerFilmReads, statements, bytes, workingSet: MEASURED and reported, never capped here; legitimate indexed per-Film reads and writes may scale with the held work.
//   committed / consumedStageDigest: the actual stage result, proving the adapter consumed this stage and did the work (not a canned answer).
 sc('held_drain_no_collection_decode','§15 bounded memory and statements','A start that finds the recorded AIR-748 stage (7 rows, 38,020 bytes) drains it without decoding any whole collection and without reading a whole document for each held Film.',
  ['stage:'+AIR748_STAGE.rows+'x'+AIR748_STAGE.bytes,'start','drain'],
  {wholeCollectionDecodes:0,wholeDocumentReadsPerHeldFilm:0,committedCount:AIR748_STAGE.rows,measured:{statements:'integer',indexedPerFilmReads:'integer',bytesRead:'integer',bytesWritten:'integer',workingSetBytes:'integer'}},
  {input:{stage:stageFixture(),expectedStageDigest:stageFixture().digest},existingBaseline:'tests/prediction-held-drain-reads.mjs (a historical measurement of the old runner, not a production OOM proof)'}),
 sc('held_drain_scale','§15 bounded memory and statements','At 2, 7 and 10 held rows no whole collection is decoded and no whole document is read per held Film; the indexed per-Film work is measured and may scale with the held work.',
  ['stage:2','drain','stage:7','drain','stage:10','drain'],
  {wholeCollectionDecodes:0,wholeDocumentReadsPerHeldFilm:0,committedCount:'all',measured:{statements:'integer',indexedPerFilmReads:'integer',bytesRead:'integer',bytesWritten:'integer',workingSetBytes:'integer'}},
  {input:{stages:[2,7,10].map(rows=>stageFixture({rows,bytes:rows===7?AIR748_STAGE.bytes:rows*5000})),scaleMayGrow:'indexedPerFilmReads'}}),
 sc('stage_drain_digest_fenced_drop','§8 transferable stage with its digest-fenced drop','A staged row is dropped only by the digest that was committed; a different digest for the same Film is hold_conflict and stays.',
  ['hold:a','commit:a','drop:digest(a)'],{dropped:true,wrongDigestDropped:false,sameFilmDifferentDigest:'hold_conflict'}),
 sc('use_held_submit','§8 useHeld','A submit with useHeld commits the held items without regenerating them.',['hold:a,b','submit:useHeld'],{committed:['a','b'],regenerated:0}),
 sc('idempotent_replay','§8 idempotent replay','A replay of (runId, filmId, inputDigest) commits nothing twice; the digest comparison of a replay after a crash window agrees with the first answer.',['submit:a','crash','submit:a'],{versions:1,secondAnswer:'replay'}),
 sc('crash_after_batch_before_run_save','§8 crash windows','A crash after the one guarded batch and before the run save leaves the version committed, the pointer moved and the next start settling the previous run.',['submit:a','crash:after_batch'],{versionCommitted:true,orphanBodies:0}),
 sc('mixed_held_stage','§15 held, moved and staged proof','A held stage in which one Film is already committed settles without a second forecast or lineage row.',['hold:a,b,c','commit:a','drain'],{secondForecast:0,secondLineageRow:0,remainingHeld:['b','c']}),
 sc('manifest_transfer','§15 held, moved and staged proof','Stage and manifest rows are drained rather than moved: nothing in flight is silently discarded across the fence.',['manifest:ready','fence:drain'],{silentlyDiscarded:0}),
];

// ---- Recovery and late submit (decision 8) ---------------------------------------------------------------------------------------------------------------------
export const lateSubmitScenarios=[
 sc('submit_after_lease_loss','§15 recovery and late submit','A submit after the lease moved writes nothing and answers lease_lost; no version, retry record, settle or progress write.',['lease:lost','submit:a'],{answer:'lease_lost',writes:0}),
 sc('submit_after_gate_loss','§15 recovery and late submit','A submit after the commit gate closed answers gate_lost and writes nothing.',['gate:closed','submit:a'],{answer:'gate_lost',writes:0}),
 sc('batch_in_flight_when_lease_moves','§8 late submit','A batch in flight when the lease moves is rolled back by the guard statement of its own batch.',['submit:a','lease:moves_during_batch'],{rolledBack:true,partialRows:0}),
];

// ---- Concurrency and fencing (decision 8, §15) ----------------------------------------------------------------------------------------------------------------
export const concurrencyScenarios=[
 sc('two_runners','§15 concurrency and fencing','Two runners: the lease holder commits, the other is refused (wrong_owner or lease_lost); no duplicate and no missed work.',['runner:A','runner:B'],{winner:'A',loser:'refused',duplicateWork:0,missedWork:0}),
 sc('epoch_change','§15 concurrency and fencing','An epoch change refuses the old epoch’s batch in its own guard.',['epoch:bump','submit:oldEpoch'],{refused:true}),
 sc('per_film_isolation','§8 per-film isolation of a submit','One Film failing validation does not stop the others in the same submit.',['submit:a,bad,c'],{committed:['a','c'],failed:['bad']}),
 sc('stale_owner_after_merge','§15 redirect, merge, retirement of a Film','A writer holding a stale owner after a merge by redirect is refused by the guard in its own batch; no version row is rewritten.',['merge:redirect','write:staleOwner'],{refused:true,reason:'owner_guard',rewrittenRows:0}),
 sc('redirect_pointer_follows_survivor','§15 redirect, merge, retirement of a Film','After a merge the pointer follows the survivor; versions are preserved; a split restores.',['merge','split'],{pointerFollowsSurvivor:true,versionsPreserved:true,splitRestores:true}),
 sc('concurrent_stage_merge','§8 concurrent merge','Two concurrent stage merges by head-revision compare-and-set: one wins, the other re-reads; the same digest is a replay.',['merge:A','merge:B'],{oneWinner:true,lostUpdates:0}),
];

// ---- Cutover fence (decision 16) ---------------------------------------------------------------------------------------------------------------------------------
// The protocol order of P11. A trace is the list of phase names a real run recorded.
export const CUTOVER_PHASES=Object.freeze(['stop_new_work','drain_in_flight','bump_lease_epoch','close_commit_gate','close_old_writers','catch_up','baseline_coverage','final_parity','flip_marker','reopen_writers']);
const RANK=new Map(CUTOVER_PHASES.map((name,at)=>[name,at]));
// bump/close_gate/close_old_writers may interleave among themselves ("bump the lease and epoch, close the commit gate and make old writers refuse by the marker"); every other phase is strictly ordered.
const GROUP=name=>['bump_lease_epoch','close_commit_gate','close_old_writers'].includes(name)?2.5:RANK.get(name);
export function validateCutoverOrder(trace){
 const problems=[];
 for(const name of trace)if(!RANK.has(name))problems.push('unknown phase '+name);
 for(const name of CUTOVER_PHASES)if(!trace.includes(name))problems.push('missing phase '+name);
 for(let at=1;at<trace.length;at++){
  const a=GROUP(trace[at-1]),b=GROUP(trace[at]);
  if(a!==undefined&&b!==undefined&&b<a)problems.push(trace[at]+' before '+trace[at-1]);
 }
 return {ok:problems.length===0,problems};
}
export const CUTOVER_CATCH_UP_SET=Object.freeze(['versions','retry_or_hold','recovery_intents','recovery_revision','stage','manifests','leases','epoch']);

export const cutoverScenarios=[
 sc('write_after_interim_parity','§16 tests','A commit after the informational interim parity (P9) is not lost: the final catch-up from the snapshot token carries it; the interim parity is not a cutover proof.',['interim_parity','old_writer:commit','final_catch_up'],{commitCarried:true,interimParityIsProof:false}),
 sc('late_submit_during_fence','§16 tests','A late submit during the fence answers lease_lost or gate_lost and writes nothing.',['fence:closed','submit:late'],{answer:['lease_lost','gate_lost'],writes:0}),
 sc('merge_during_fence','§16 tests','A Film merge during the fence is integrated by redirect and is reflected in the exact final parity.',['fence:closed','film:merge'],{redirected:true,parityExact:true}),
 sc('old_code_after_marker','§16 tests','Old code running after the marker flip refuses to write (the marker, not a deploy, is the fence).',['marker:flipped','old_code:write'],{refused:true,writes:0}),
 sc('version_level_rollback','§16 rollback boundary','After the first post-cutover commit a return to the old authority is a version-level procedure that exports versions and their fingerprint generations back; a code rollback reverts no data.',['marker:flipped','commit:new','rollback:request'],{versionsExported:true,codeRollbackRevertsData:false}),
 sc('baseline_races_pointer_change','§16 tests','A baseline racing a pointer change writes nothing for a version that is no longer current (compare-and-set).',['baseline:read','pointer:move','baseline:write'],{written:false,reason:'pointer_moved_compare_and_set'}),
 sc('final_catch_up_set','§16 control state','The final catch-up carries every control family: '+CUTOVER_CATCH_UP_SET.join(', ')+'. Control state is migrated, not recomputed.',['catch_up'],{carries:[...CUTOVER_CATCH_UP_SET]}),
 sc('exact_final_parity','§9 parity / §16','Exact parity under old-writer closure counts prediction versions and fingerprint generation occurrences separately; zero unaccounted entries.',['final_parity'],{unaccounted:0,countsOccurrencesAndContentSeparately:true}),
];
export const KNOWN_TRACE_OK=Object.freeze([...CUTOVER_PHASES]);
export const stageDigestOf=items=>hashOf(canonical(items.map(it=>it.itemDigest)));
export const FIXTURE_NOW=T0;
