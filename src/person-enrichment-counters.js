// AIR-981 U1b: PROVEN per-run Person enrichment counters of one drain tick, stored in the tick's `counts_json` (no schema change).
// Every counter is derived from the RESULT of the single writer port call that committed (or refused) the unit's effect + outcome + receipt batch, never from the plan:
//   status 'applied'      this call committed the batch (effect, guarded outcome, revision bump, receipt).
//   status 'noop'         the same request was already applied (replay / lost acknowledgment): nothing is counted again.
//   status 'guarded_out'  nothing committed: nothing is counted except the attempt.
//   recorded === true     a state-only outcome (no canonical effect) moved the guarded row; `RETURNING` makes a replay at the old revision read false.
// The keys exist ONLY when the Person executor's work ran in the tick (`initPersonTick`); a tick whose scope is off, whose scope read failed, or that never reached the lane carries none of them (never 0).
// The writer cannot prove that a committed row differs from the stored one (the source upserts are conditional on `observed_at`), so there is deliberately no changed/unchanged counter.
export const PERSON_TICK_KEYS=Object.freeze(['personAttempted','personCommitted','personNamesWritten','personPortraitsWritten','personFailed','personDeferred']);
export const PERSON_PROGRESS_KEY='personProgressAt';

export function initPersonTick(counts){
 for(const key of PERSON_TICK_KEYS)if(counts[key]===undefined)counts[key]=0;
 return counts;
}
// `personProgressAt` dates only work a source answered for: the row ended `complete` or `complete_with_gaps` (an applied effect always does). `due` (a failure or a cooldown wait) and `deferred_repair` settled
// nothing, and `not_applicable` closes a row without asking anybody (no proven key, Person gone, no need for the model), so a lane whose every lookup fails never shows progress. The counters above are not affected.
// `personClosedAt` dates exactly those `not_applicable` closures: the lane worked through a row, but no source was heard. The status model takes it as a sign of a running lane, never as a success.
const SETTLED=new Set(['complete','complete_with_gaps']);
const stamp=(counts,at)=>{if(typeof at==='string'&&(counts.personProgressAt===undefined||at>counts.personProgressAt))counts.personProgressAt=at;};
const stampClosed=(counts,at)=>{if(typeof at==='string'&&(counts.personClosedAt===undefined||at>counts.personClosedAt))counts.personClosedAt=at;};

// One TMDB/Wikidata name or portrait unit: `result` is stepWork's answer, `work` the picked unit, `at` the instant the unit was committed at.
export function tallyPersonUnit(counts,{work,result,at}){
 if(counts.personAttempted===undefined||!result?.ran)return;
 counts.personAttempted++;
 const effectApplied=result.status==='applied';
 if(!effectApplied&&result.recorded!==true)return; // guarded_out, noop (replay) or a refused guard: nothing committed by this call
 counts.personCommitted++;
 const outcome=result.outcome||{};
 if(SETTLED.has(outcome.status))stamp(counts,at);else if(outcome.status==='not_applicable')stampClosed(counts,at);
 if(effectApplied&&outcome.reason==='written'){if(work?.part==='portrait')counts.personPortraitsWritten++;else counts.personNamesWritten++;}
 if(outcome.status==='deferred_repair'||outcome.noFailure===true)counts.personDeferred++;
 else if(outcome.status==='due'&&outcome.failureClass)counts.personFailed++;
}
// One Workers AI batch / row: `ran` is stepAi's answer; `written` lists only Persons whose ai name committed (status applied) in this call.
export function tallyPersonAi(counts,{ran,at}){
 if(counts.personAttempted===undefined||!ran)return;
 if(ran.closed>0)stampClosed(counts,at); // also when no row was eligible and the model was not called
 if(!ran.ran)return;
 counts.personAttempted++;
 const applied=(ran.results||[]).filter(item=>item.status==='applied').length;
 if(!applied)return;
 counts.personCommitted+=applied;
 counts.personNamesWritten+=Array.isArray(ran.written)?ran.written.length:0;
 // `applied` says the outcome row moved, also for a `due` retry: the item's `state` says whether it settled
 if(ran.results.some(item=>item.status==='applied'&&SETTLED.has(item.state)))stamp(counts,at);
}
// AIR-1117: one pass of the name check (ADR 0296). Keys appear only once a model request was sent, so a tick with the check off carries none.
export function tallyNameCheck(counts,ran){
 if(ran?.reason==='call_failed')counts.personNameCheckFailed=(counts.personNameCheckFailed||0)+1;
 if(!ran?.ran)return;
 counts.personNameCheckAsked=(counts.personNameCheckAsked||0)+ran.asked;
 counts.personNameConfirmed=(counts.personNameConfirmed||0)+ran.confirmed;
 counts.personNameDoubts=(counts.personNameDoubts||0)+ran.doubts;
}
