// AIR-756 (ADR 0236 section 5-7). ONE unit of Person Enrichment against INJECTED ports. Runs only inside the Person executor's lane, and nothing here reads or writes while the `person` scope is off (the default).
//
// The WRITER PORT contract (`deps.commit`) mirrors the approved conditional receipt+state batch: the port receives the effect AND the exact guarded outcome statement and MUST execute both in ONE fenced batch (the outcome
// applies only when its guards hold: lease, control generation, plan and refresh epochs, parent Person epoch, no pending causal signal, not retired), under an idempotent request id. It answers one of
//   'applied'     the effect and the outcome committed together
//   'noop'        the identical request already committed (replay or a lost acknowledgment): nothing was repeated
//   'guarded_out' a guard failed: neither the effect nor the outcome was written
// Any other answer is refused. The production adapter is src/person-enrichment-writer.js (commitPersonEnrichment), wired by src/person-enrichment-lane.js; this module never infers success from the effect it asked for.
// deps: {readPerson(env,personId)->{keys:{tmdb_person?,wikidata?},original,effective:<the PERSISTED fact of the stored display: {recordId,origin,status,source,authority,value,language,provenance,sourceVersion,observedAt}>|null,revision}|null, commit, fetchImpl, aiRunner}
// A decided display that does not replace the stored one is still a credible alias: keep it as a variant (never the stored display itself).
const keptAsVariant=(decision,replaced,current)=>decision.display&&!replaced&&decision.display.value!==current?.value?[{value:decision.display.value,source:decision.display.source,kind:decision.display.kind||'alias'},...decision.variants]:decision.variants;
import {decideName,mayReplace,rankOf,aiEligible,candidateOfFact,clean,retryAt as backoff,recheckAt,causeDigest} from './person-enrichment-plan.js';
import {declaredLanguage} from './localization-resolution.js';
import {lookup,lookupPortrait} from './person-enrichment-sources.js';
import {runBatch,ATTEMPT_CAP,BROKEN_CAP,PROMPT_VERSION,DEFAULT_MODEL,STRONG_MODEL,inputDigest,scriptOf} from './person-enrichment-ai.js';
import {readScope,recordOutcome,outcomeStatement,aiOutcomeStatement,readAiState,answeredDigestOf} from './person-enrichment-store.js';

export const CODE_VERSION='pn-1';
const COMMIT_STATUS=new Set(['applied','noop','guarded_out']);
const checked=result=>{if(!result||!COMMIT_STATUS.has(result.status))throw Object.assign(new Error('person_commit_contract'),{code:'person_commit_contract'});return result.status;};

// The PERSISTED, value-bound evidence of ONE name, in the shape the shared `candidateOfFact` reads back. External names carry their typed kind, value-bound Russian language evidence (the existing `declaredLanguage`
// predicate) and the identity-verified response proof {key, responseDigest}; an AI name carries validated:true, model, prompt version, input digest and the accepted value. A name is a DISPLAY only when the shared
// leaf maps exactly what we persist back to a candidate (`accepted`); otherwise it is kept as a searchable variant only.
const RUSSIAN_LETTER=/[а-яё]/i;
function persistedName(entry,{proof=null,ai=null}){
 const value=clean(entry.value);
 const provenance=ai?{validated:true,kind:'ru_translation',model:ai.model,promptVersion:ai.promptVersion,inputDigest:ai.inputDigest,acceptedValue:value,confidence:ai.confidence,quality:ai.quality}
  :{kind:entry.kind,...(proof?{proof:{key:proof.key,responseDigest:proof.responseDigest}}:{})};
 if(RUSSIAN_LETTER.test(value))Object.assign(provenance,{language:'ru',languageBasis:'explicit',languageValue:value});
 const name={value,source:entry.source,kind:entry.kind,language:declaredLanguage({value,provenance}),provenance};
 return {...name,accepted:Boolean(candidateOfFact({origin:'source',recordId:'effect',status:'provisional',...name}))};
}
function effectNames(decision,replaceDisplay,current,ctx){
 const make=entry=>persistedName(entry,ctx);
 let display=null;
 if(replaceDisplay&&decision.display){const named=make(decision.display);if(named.accepted)display=named;}
 const strip=({accepted,...name})=>name;
 return {display:display?strip(display):null,variants:keptAsVariant(decision,Boolean(display),current).map(make).map(strip)};
}

export async function stepWork(env,{work,deps,generation,leaseId,now}){
 const scope=await readScope(env);
 if(!scope.activated||!scope.enabled)return {ran:false,reason:'scope_off'};
 const guards={generation,leaseId,planEpoch:work.planEpoch,refreshEpoch:work.refreshEpoch,parentEpoch:work.parentEpoch};
 const record=outcome=>recordOutcome(env,{work,outcome,generation,leaseId,now}).then(result=>({ran:true,outcome,...result}));
 const person=await deps.readPerson(env,work.personId);
 if(!person)return record({status:'not_applicable',reason:'person_gone'});
 const key=work.source==='tmdb'?person.keys?.tmdb_person:person.keys?.wikidata;
 // a missing key is NOT a proven absence of the human: it is non-applicable until a causal re-arm brings a key
 if(!key)return record({status:'not_applicable',reason:'no_proven_key'});
 // AIR-757 (ADR 0236 section 8): the portrait part is planned from the same proven key and the same fences, through the same writer port, but its
 // effect is the per-record portrait source row, never a name. It is independent of the name outcome in both directions: a name failure or gap
 // neither blocks nor is blocked by the portrait, and the portrait is never identity evidence.
 if(work.part==='portrait'){
  const found=await lookupPortrait({source:work.source,key,fetchImpl:deps.fetchImpl,coordinator:deps.coordinator||null,token:deps.token||''});
  if(found.status==='cooldown')return record({status:'due',reason:'upstream_cooldown',noFailure:true,retryAt:found.until?new Date(found.until).toISOString():backoff(now,1)});
  if(found.status==='failed'){
   const transport=found.reason==='transport'||/^http_(429|5)/.test(found.reason||'');
   return record({status:'due',reason:found.reason,failureClass:transport?'transport':'repairable',failureSignature:found.reason,retryAt:backoff(now,work.failures+1)});
  }
  if(found.status==='unverified')return record({status:'deferred_repair',reason:found.reason||'unverified',failureClass:'repairable',failureSignature:'unverified:'+(found.reason||'response'),retryAt:backoff(now,work.failures+1)});
  // present, absent and unusable are all settled source answers that are REMEMBERED as a portrait source row (the negative-index idea for absent;
  // the rejected candidate as evidence for unusable); a transient failure above wrote nothing, so a previously usable row is never removed by an error.
  // The source version binds BOTH rounds for the wikidata source: a Commons license/image change with an unchanged P18 still moves the version (and the
  // request id), so the new answer is re-derived instead of reading as unchanged.
  const sourceVersion=found.proof?.commonsResponseDigest?await causeDigest({source:work.source,key:found.proof.key,status:found.status,sourceFile:found.sourceFile,license:found.license,entityDigest:found.proof.responseDigest,commonsDigest:found.proof.commonsResponseDigest})
   :found.proof?.responseDigest||await causeDigest({source:work.source,key:String(key),status:found.reason||found.status});
  if(work.refreshEpoch>0&&work.sourceVersion===sourceVersion&&work.status==='due'&&work.reason==='unchanged')return record({status:'complete',reason:'unchanged',sourceVersion,digest:sourceVersion,codeVersion:CODE_VERSION,recheckAt:recheckAt(now,'complete')});
  const outcome=found.status==='present'?{status:'complete',reason:'written',sourceVersion,digest:sourceVersion,codeVersion:CODE_VERSION,recheckAt:recheckAt(now,'complete')}
   :found.status==='absent'?{status:'complete',reason:'absent',sourceVersion,digest:sourceVersion,codeVersion:CODE_VERSION,recheckAt:recheckAt(now,'absent')}
   :{status:'complete_with_gaps',reason:'unusable',sourceVersion,digest:sourceVersion,codeVersion:CODE_VERSION,recheckAt:recheckAt(now,'gaps'),gaps:['portrait_unusable']};
  const unitKey=`enrich:pn:${work.personId}:portrait:${work.source}`;
  const requestId=await causeDigest({unitKey,sourceVersion,refreshEpoch:work.refreshEpoch,planEpoch:work.planEpoch});
  const effect={portrait:{status:found.status,reference:found.reference,sourceFile:found.sourceFile,license:found.license,licenseUrl:found.licenseUrl,attribution:found.attribution},...(found.gender?{gender:found.gender}:{}),proof:found.proof,sourceVersion};
  const result=await deps.commit(env,{personId:work.personId,unitKey,requestId,at:now,source:work.source,part:'portrait',guards:{...guards,personRevision:person.revision},effect,outcomeStatement:outcomeStatement({work,outcome,generation,leaseId,now,personRevision:person.revision})});
  const status=checked(result);
  return {ran:true,outcome,recorded:status==='applied',status,...(status==='guarded_out'?{reason:'guarded_out'}:{})};
 }
 const found=await lookup({source:work.source,key,fetchImpl:deps.fetchImpl,coordinator:deps.coordinator||null,token:deps.token||''});
 // a shared-cooldown skip (UC1) is a wait, never a failure: the unit stays due until the cooldown ends and no attempt is counted
 if(found.status==='cooldown')return record({status:'due',reason:'upstream_cooldown',noFailure:true,retryAt:found.until?new Date(found.until).toISOString():backoff(now,1)});
 if(found.status==='failed'){
  const transport=found.reason==='transport'||/^http_(429|5)/.test(found.reason||'');
  return record({status:'due',reason:found.reason,failureClass:transport?'transport':'repairable',failureSignature:found.reason,retryAt:backoff(now,work.failures+1)});
 }
 // a response that does not prove the entity that was asked for is a data problem, never an absence
 if(found.status==='unverified')return record({status:'deferred_repair',reason:found.reason||'unverified',failureClass:'repairable',failureSignature:'unverified:'+(found.reason||'response'),retryAt:backoff(now,work.failures+1)});
 if(found.status==='absent'){const digest=found.proof?.responseDigest||await causeDigest({source:work.source,key:String(found.proof?.key||''),status:found.reason||'absent'});return record({status:'complete',reason:'absent',recheckAt:recheckAt(now,'absent'),sourceVersion:digest,digest,codeVersion:CODE_VERSION});}
 const sourceVersion=found.proof.responseDigest;
 if(work.refreshEpoch>0&&work.sourceVersion===sourceVersion&&work.status==='due'&&work.reason==='unchanged')return record({status:'complete',reason:'unchanged',sourceVersion,digest:sourceVersion,codeVersion:CODE_VERSION,recheckAt:recheckAt(now,'complete')});
 const decision=decideName({original:found.original||person.original,candidates:found.candidates});
 const replaceDisplay=Boolean(decision.display)&&mayReplace(person.effective,decision.display);
 const names=effectNames(decision,replaceDisplay,person.effective,{proof:found.proof});
 const effect={
  display:names.display,
  // every accepted original and variant is persisted with its own provenance, whether or not the display changes (an owner-protected display still receives credible aliases; Latin-only originals are kept)
  variants:names.variants,original:decision.original,conflicts:decision.conflicts,
  proof:found.proof,sourceVersion,...(found.gender?{gender:found.gender}:{}),
 };
 const hasWork=Boolean(effect.display)||effect.variants.length>0||Boolean(effect.original);
 const outcome={status:decision.display?'complete':'complete_with_gaps',reason:names.display?'written':decision.display?'display_kept':'no_russian_name',sourceVersion,digest:sourceVersion,codeVersion:CODE_VERSION,recheckAt:recheckAt(now,decision.display&&rankOf(decision.display)>=70?'complete':'gaps'),gaps:decision.display?null:['no_russian_name']};
 if(!hasWork)return record(outcome);
 const unitKey=`enrich:pn:${work.personId}:name:${work.source}`;
 const requestId=await causeDigest({unitKey,sourceVersion,refreshEpoch:work.refreshEpoch,planEpoch:work.planEpoch});
 const result=await deps.commit(env,{personId:work.personId,unitKey,requestId,at:now,source:work.source,guards:{...guards,personRevision:person.revision},effect,outcomeStatement:outcomeStatement({work,outcome,generation,leaseId,now,personRevision:person.revision})});
 const status=checked(result);
 return {ran:true,outcome,recorded:status==='applied',status,...(status==='guarded_out'?{reason:'guarded_out'}:{})};
}

// The AI fallback for ONE batch. Each person carries the FACTS the planner read: {personId, cohort, effective, keys:{tmdb_person,wikidata} (typed inventory, null = proven absent), lookups:{tmdb,wikidata}, original, aliases, revision, parentEpoch, planEpoch}.
// The AI row snapshot (revision, terminal answer) is read HERE, before the model call, and travels in every outcome's guards: a late or replayed response of an older attempt no longer matches and writes nothing.
// Eligibility is decided per person from those facts and the exact input digest (model + prompt version + input line); a failed, stale or already answered input is never sent. Every item (accepted, null or retry) is ONE conditional
// outcome through the same fenced port (`effect:null` for state-only), under an idempotent request id.
// the counts of one input, kept in `gaps_json`: answered attempts, broken single-Person answers and whether the stronger model has answered
const countGaps=(attempts,broken,strong=false)=>[...(attempts?['attempts:'+attempts]:[]),...(broken?['broken:'+broken]:[]),...(strong?['strong']:[])];
const exhaustedReason=(attempts,broken)=>attempts>=ATTEMPT_CAP?'model_exhausted':broken>=BROKEN_CAP?'model_broken_exhausted':null;
const closedOutcome=(reason,digest,attempts,broken,strong)=>({status:'complete_with_gaps',reason,sourceVersion:digest,codeVersion:PROMPT_VERSION,gaps:[reason,...countGaps(attempts,broken,strong)]});
const REASKED=new Set(['model_null','model_exhausted']);
// Which model is asked (owner decision 2026-12-25, ADR 0236 amendment). The INPUT digest stays bound to the first model, so escalation never changes it and never restarts the counts: only the row state of that digest says whether
// an ask already failed. `reask` is the reason of a row closed before the stronger model existed (or without ever asking it): it is asked once and closed again whatever the answer says.
function routeOf(row,digest){
 const same=Boolean(row)&&row.sourceVersion===digest;
 const reask=same&&row.status==='complete_with_gaps'&&REASKED.has(row.reason)&&!row.strong?row.reason:null;
 const unsettled=same&&(row.attempts>0||row.broken>0||((row.status==='due'||row.status==='deferred_repair')&&row.failures>0));
 return {same,reask,strong:unsettled||Boolean(reask)};
}
const sumCost=costs=>costs.every(cost=>cost.known)?{known:true,...Object.fromEntries(['inputTokens','outputTokens','usd','neurons'].map(key=>[key,costs.reduce((sum,cost)=>sum+cost[key],0)])),usage:null}:{known:false,inputTokens:null,outputTokens:null,usd:null,neurons:null,usage:null};
export async function stepAi(env,{persons,deps,generation,leaseId,now,model=DEFAULT_MODEL,strongModel=STRONG_MODEL}){
 const scope=await readScope(env);
 if(!scope.activated||!scope.enabled)return {ran:false,reason:'scope_off'};
 const eligible=[],skippedSettled=[];
 const stateOnly=async(entry,outcome)=>{
  const person=entry.person;
  const unitKey=`enrich:pn:${person.personId}:name:ai:${PROMPT_VERSION}`;
  const requestId=await causeDigest({unitKey,inputDigest:entry.digest,planEpoch:person.planEpoch,aiRevision:person.aiRevision,status:outcome.status,reason:outcome.reason});
  const result=await deps.commit(env,{personId:person.personId,unitKey,requestId,at:now,source:'ai',guards:{generation,leaseId,planEpoch:person.planEpoch,parentEpoch:person.parentEpoch,personRevision:person.revision,aiRevision:person.aiRevision},effect:null,
   outcomeStatement:aiOutcomeStatement({personId:person.personId,parentEpoch:person.parentEpoch,planEpoch:person.planEpoch,outcome,generation,leaseId,now,cohort:person.cohort,expectedRevision:person.aiRevision,personRevision:person.revision})});
  return {id:person.personId,outcome:outcome.reason,state:outcome.status,status:checked(result)};
 };
 for(const base of persons){
  const row=await readAiState(env,base.personId);
  const person={...base,aiRevision:row?row.revision:null,aiFailures:row?.failures||0,aiAttempts:0,aiBroken:0};
  const item={id:person.personId,original:person.original,aliases:person.aliases,script:scriptOf(person.original)};
  const digest=await inputDigest({model,promptVersion:PROMPT_VERSION,items:[item]});
  // the count belongs to one exact input: a changed input, model or prompt version starts again
  const route=routeOf(row,digest);
  if(route.same){person.aiAttempts=row.attempts;person.aiBroken=row.broken;person.aiStrong=row.strong;}
  person.answeredDigest=route.reask?null:answeredDigestOf(row);
  const verdict=aiEligible({cohort:person.cohort,effectiveFact:person.effective,keys:person.keys,lookups:person.lookups,original:person.original,inputDigest:digest,answeredDigest:person.answeredDigest});
  // a causal re-arm reopens an exhausted row with the same input: it is closed again without asking the model
  const spent=verdict.eligible&&!route.reask&&exhaustedReason(person.aiAttempts,person.aiBroken);
  if(spent)skippedSettled.push(await stateOnly({person,digest},closedOutcome(spent,digest,person.aiAttempts,person.aiBroken,person.aiStrong)));
  else if(verdict.eligible)eligible.push({person,item,digest,strong:route.strong,reask:route.reask});
  // An AI row that is due (a retry) but whose Person no longer needs the model is settled by the typed state itself: a sufficient name, a non-historical Person, no original or an answer that is already current is `not_applicable`
  // (a causal re-arm reopens it). Without this a due row of an ineligible Person would be picked again and again. Unanswered lookups are a wait, not a verdict: the row stays due.
  else if(row&&(row.status==='due'||row.status==='deferred_repair')&&verdict.reason!=='lookups_unanswered'&&verdict.reason!=='inventory_unknown')skippedSettled.push(await stateOnly({person,digest},{status:'not_applicable',reason:verdict.reason,sourceVersion:digest,codeVersion:PROMPT_VERSION}));
 }
 const closed=skippedSettled.filter(item=>item.status==='applied').length; // rows closed `not_applicable` by this call, without asking the model
 if(!eligible.length)return {ran:false,reason:'none_eligible',skipped:persons.length,settled:skippedSettled.length,closed};
 // At most TWO bounded requests: the first asks to the cheap model, the repeated ones to the stronger model. A thrown call of the second group, after the first one was committed, is left unwritten and asked again.
 const results=[],writtenByAttempt={},calls=[],retry=[],rejected=[];let exhausted=0,brokenExhausted=0,strongAsked=0,strongWritten=0;
 const acceptedIds=new Set();
 for(const [strong,group] of [[false,eligible.filter(entry=>!entry.strong)],[true,eligible.filter(entry=>entry.strong)]]){
  if(!group.length)continue;
  const asked=strong?strongModel:model;
  let batch;
  try{batch=await runBatch({runner:deps.aiRunner,model:asked,items:group.map(entry=>entry.item)});}
  catch(error){
   if(!calls.length)throw error;
   try{console.warn(JSON.stringify({event:'person_ai_call_failed',model:asked,items:group.length}));}catch{/* logging never changes the outcome */}
   continue;
  }
  calls.push({...batch,model:asked});
  if(strong){strongAsked+=group.length;try{console.log(JSON.stringify({event:'person_ai_escalated',model:asked,items:group.length}));}catch{/* logging never changes the outcome */}}
  await settleGroup(group,batch,asked,strong);
 }
 const costs=calls.map(call=>call.cost),unusableCalls=calls.filter(call=>call.unusable);
 return {ran:true,results,closed,written:results.filter(item=>item.status==='applied'&&acceptedIds.has(item.id)&&!item.outcome).map(item=>item.id),retry,rejected,cost:sumCost(costs),costs,unusable:unusableCalls[0]?.unusable??null,unusableCalls:unusableCalls.length,writtenByAttempt,exhausted,brokenExhausted,strongAsked,strongWritten,model:calls[0].model,inputDigest:calls[0].inputDigest};

 async function settleGroup(group,batch,asked,strong){
 const byId=new Map(group.map(entry=>[entry.item.id,entry]));
 // AIR-1003: a billed call that settled nothing must not be silent. Counts and a fixed reason only: no payload, no ids, no names.
 if(batch.unusable)try{console.warn(JSON.stringify({event:'person_ai_batch_unusable',reason:batch.unusable,model:asked,items:group.length,outputTokens:batch.cost.outputTokens}));}catch{/* logging never changes the outcome */}
 for(const item of batch.accepted)acceptedIds.add(item.id);
 retry.push(...batch.retry);rejected.push(...batch.rejected);
 for(const accepted of batch.accepted){
  const entry=byId.get(accepted.id);
  const candidate={value:accepted.value,source:'ai',kind:'ru_translation',validated:true};
  const decision=decideName({original:entry.person.original,candidates:[candidate]});
  const replaceDisplay=Boolean(decision.display)&&mayReplace(entry.person.effective,candidate);
  const names=effectNames(decision,replaceDisplay,entry.person.effective,{ai:{model:asked,promptVersion:PROMPT_VERSION,inputDigest:entry.digest,confidence:accepted.confidence,quality:accepted.quality}});
  const attempt=entry.person.aiAttempts+1;
  const outcome={status:'complete',reason:names.display?'written':'display_kept',sourceVersion:entry.digest,codeVersion:PROMPT_VERSION,gaps:countGaps(attempt,entry.person.aiBroken,strong||entry.person.aiStrong)};
  const unitKey=`enrich:pn:${entry.person.personId}:name:ai:${PROMPT_VERSION}`;
  const requestId=await causeDigest({unitKey,inputDigest:entry.digest,planEpoch:entry.person.planEpoch,aiRevision:entry.person.aiRevision,status:'complete'});
  const result=await deps.commit(env,{personId:entry.person.personId,unitKey,requestId,at:now,source:'ai',guards:{generation,leaseId,planEpoch:entry.person.planEpoch,parentEpoch:entry.person.parentEpoch,personRevision:entry.person.revision,aiRevision:entry.person.aiRevision},
   effect:{display:names.display,variants:names.variants,original:entry.person.original,conflicts:[],proof:{source:'ai',model:asked,promptVersion:PROMPT_VERSION,inputDigest:entry.digest,confidence:accepted.confidence,quality:accepted.quality},sourceVersion:entry.digest},
   outcomeStatement:aiOutcomeStatement({personId:entry.person.personId,parentEpoch:entry.person.parentEpoch,planEpoch:entry.person.planEpoch,outcome,generation,leaseId,now,cohort:entry.person.cohort,expectedRevision:entry.person.aiRevision,personRevision:entry.person.revision})});
  const status=checked(result);
  if(status==='applied'){writtenByAttempt[attempt]=(writtenByAttempt[attempt]||0)+1;if(strong)strongWritten++;}
  results.push({id:accepted.id,state:outcome.status,status});
 }
 // every other item: a null entry of the right shape, or one the response did not settle
 const nulls=batch.rejected.filter(item=>item.reason==='null_name').map(item=>item.id);
 for(const id of [...nulls,...batch.retry]){
  const entry=byId.get(id);
  if(!entry)continue;
  const isNull=nulls.includes(id);
  const reason=isNull?'model_null':(batch.rejected.find(item=>item.id===id)||{}).reason||batch.batchFailure||'unanswered';
  // only a well-formed answer about this Person is an attempt (a null or `batch.attempted`); a broken answer counts apart, and only when this Person was asked alone. The backoff is unchanged
  const answered=isNull||batch.attempted.includes(id),alone=Boolean(batch.unusable)&&group.length===1;
  const attempts=entry.person.aiAttempts+(answered?1:0);
  const broken=entry.person.aiBroken+(alone?1:0);
  const askedStrong=entry.person.aiStrong||(strong&&answered);
  if(entry.reask){
   // a re-asked closed row never goes back to `due`: an answer closes it for good; broken single answers are counted up to their cap; anything else writes nothing
   if(answered||alone)results.push(await stateOnly(entry,closedOutcome(entry.reask,entry.digest,attempts,broken,askedStrong||broken>=BROKEN_CAP)));
   continue;
  }
  // a null of the cheap model is not final: the stronger model is asked next
  if(isNull&&strong){results.push(await stateOnly(entry,closedOutcome(reason,entry.digest,attempts,broken,true)));continue;}
  const spent=exhaustedReason(attempts,broken);
  if(spent){
   const closedRow=await stateOnly(entry,closedOutcome(spent,entry.digest,attempts,broken,askedStrong));
   if(closedRow.status==='applied'){if(spent==='model_exhausted')exhausted++;else brokenExhausted++;}
   results.push(closedRow);
   continue;
  }
  const gaps=countGaps(attempts,broken,askedStrong);
  results.push(await stateOnly(entry,{status:'due',reason,failureClass:'repairable',failureSignature:reason,retryAt:backoff(now,entry.person.aiFailures+1),sourceVersion:entry.digest,codeVersion:PROMPT_VERSION,gaps:gaps.length?gaps:null}));
 }
 }
}
