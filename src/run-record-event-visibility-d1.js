// AIR-789 / ADR 0240 decision 5 (the `epg`/`watchlist` EPG run row and the `ratings` run-record row of the per-type matrix, class (b), EXTERNAL witness) over decisions 3, 4 and 7. INERT: no Worker path imports this module,
// no drainer calls it and the legacy delivery (`writeEvent` to the R2 journal, `flushEpgEvent`, `flushWatchlistEvent`, `persistEvents`, the Ratings `reconcileEvent`) is untouched. It is the per-type visibility adapter of the run-record
// carriers, ready for a later, separately authorized switch (AIR-720).
//
// TWO WITNESSES, TWO CONTRACTS. The frozen Event of an EPG run lives in the run record `sync.json` (`run.events`, `epgEventPending`, `watchlistEventFixed`, `watchlistEventPending`, `removalRefs`). In production the checkpoint authority is
// `d1`: the run record is a row set of the SAME D1 database (`EpgCheckpointD1`: generation, step lease, base revision, body digest, write receipt). ADR 0240 decision 2 therefore applies in its same-database form: the Event rows (or, for an
// already visible Event, a commit-time assertion of its exact revision) and the cleared pending mark are ONE checked batch (`EpgCheckpointD1.saveRun(source, run, {..., compose})`); a stale revision, generation, step or lease, or any failing
// statement, rolls both back, and the write receipt proves both. Completion (certificate, `completedAt`) stays committed first and independently. The historical Ratings carrier (`pendingEvents` of the Letterboxd Ratings run record) is
// still an R2 object written by a checked compare-and-swap: that witness is EXTERNAL (class (b) with an external acknowledgement), the Event is proven visible first and the carrier's own checked save is the acknowledgement. Exit condition of
// that arm: the Ratings run record becomes a D1 row of the same database, where its flip joins one batch like the EPG one.
//
// WHAT IT KEEPS (nothing here changes a legacy fact):
//   frozen timestamp   `occurredAt` is the event's own frozen `at` (the run's `completedAt` for `epg`, `watchlistEventFixed` for `watchlist`, the run's finish for `ratings`); nothing is re-stamped, a retry keeps it;
//   confirmed          an `epg` mark is published only on a run that is durably `complete` with its `completedAt`; a mark whose `at` is not that time is refused, never re-stamped;
//   failure isolation  the `epg` and the `watchlist` Event are published and acknowledged independently, and neither failure fails the other or the run; a refusal never throws out of the flush;
//   acknowledgement    EPG: atomic with the Event (one checkpoint batch; a failed save leaves the mark and no new Event); Ratings: after the Event is proven visible, by the carrier's checked save; a mark whose identity is not the run's own is refused (wrong witness);
//   historical shape   the mapping is the one the history import applies to the archive (`mapLegacyObject`), including its self-proof that the mapped Event reproduces the legacy object, so a live and an imported Event of one type share a shape;
//   no overwrite       an `epg` or `ratings` Event is create-only: a different body under the same id is `event_identity_conflict`, an inventory finding, never an overwrite. Only a `watchlist` removed film may be filled once with a
//                      rating, by the shared publisher's closed lifecycle table (ADR 0240 decision 4); a replay of the frozen body of an enriched Event is a settled no-op;
//   no silent loss     an Event above the inline bound is NEVER truncated or capped (the uncapped EPG watchlist is a product fact). Its children are staged under the caller's FINITE grant (`stageBudget`, ADR 0240 decision 7) and the
//                      finalization joins the checkpoint batch like the inline plan; a grant that does not cover it is the typed owed `event_stage_in_progress` (the mark stays), and without the staging carrier it is refused whole
//                      (`event_inline_bound_exceeded`). The sizing gate (`measureRunRecordEvent`) still reports against the inline bound.
//
// NOT HERE: a second publisher, a universal outbox, a scheduler, a new table, column or index, or any Worker wiring. Late ratings and removal references use the delivered AIR-791 module (`settleRemovalRefD1`,
// `enrichRecentRemovalRatingsD1`, `resolveEventRefs`); this module only reads reference states for a run record (`removalRefStatesD1`).
import {admissionDigest,makeStageBudget,planStagedFinalization,stageEvent,INLINE_MAX_DETAILS_BYTES,INLINE_MAX_REFS,INLINE_MAX_SOURCES,REFS_PER_STATEMENT,STATEMENT_BYTES,classifyAgainstVisible,legacyKeyOf,planEventPublication,publishEvent,readEvent,validateEvent,eventOccurredAt} from './event-record-store.js';
import {mapLegacyObject} from './event-history-import.js';
import {resolveEventRefs} from './event-reference-d1.js';
import {baseOf,loadRun as loadCheckpointRun} from './epg-checkpoint-d1.js';
import {FENCE_VIOLATION,d1BatchCondition,fenceStatement,requireD1Route} from './event-authority.js';

export const RUN_RECORD_TYPES=Object.freeze(['epg','watchlist','ratings']);
// The R2 publication marker `pub` of a frozen legacy event is a transport marker of the legacy carrier, not Event content (the same rule as the Predictions adapter).
export const TRANSPORT_FIELDS=Object.freeze(['pub']);
const encoder=new TextEncoder();
const bytesOf=value=>encoder.encode(String(value)).length;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fault=(code,detail)=>Object.assign(new Error(code),{code,...(detail!==undefined?{detail}:{})});

// ---- the mapping: frozen legacy event -> shared publisher input --------------------------------------------------------------------------------------------------------------------------------------------------
// The frozen event is mapped by the history import's own mapper, over the key the legacy journal would use, so the live and the archive shape of a type are one. An event that does not fit (an unknown film field, an id that is not
// a string, a reserved top-level name, a body the mapper cannot reproduce) is `event_unmappable_shape` with the mapper's code as evidence: a gap to surface, never a lossy admission.
export function runRecordEventInput(event,{staged=false}={}){
 if(!isObject(event))throw fault('event_unmappable_shape','not_an_object');
 if(!RUN_RECORD_TYPES.includes(event.type))throw fault('run_record_event_type',String(event.type));
 if(typeof event.id!=='string'||!event.id)throw fault('event_unmappable_shape','id');
 // A frozen event has its own timestamp. An event without one is not frozen yet (the watchlist event before `stampWatchlistCompletion`) and is never published, never stamped here.
 const occurred=typeof event.at==='string'?eventOccurredAt(event.at):null;
 if(!occurred)throw fault('run_record_event_unfrozen');
 const body={};
 for(const name of Object.keys(event))if(!TRANSPORT_FIELDS.includes(name)&&event[name]!==undefined)body[name]=event[name];
 body.at=occurred;
 const key=legacyKeyOf(event.id,occurred);
 const mapped=mapLegacyObject(key,encoder.encode(JSON.stringify(body)),{staged});
 if(!mapped.ok)throw fault(mapped.code==='inline_bound_exceeded'?'event_inline_bound_exceeded':'event_unmappable_shape',{code:mapped.code,...mapped.evidence});
 return mapped.event;
}

// ---- the sizing gate ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Measures the REAL mapped event against the shared publisher's inline bound (INLINE_MAX_REFS references, INLINE_MAX_SOURCES, INLINE_MAX_DETAILS_BYTES of mapped `details`; a statement carries REFS_PER_STATEMENT rows and
// STATEMENT_BYTES of bound text). `fits` is the only claim: a watchlist above the bound is admitted by the domain (uncapped) and refused here whole. It never truncates and never invents a cap.
export function measureRunRecordEvent(event){
 let input,mapRefusal=null;
 try{input=runRecordEventInput(event);}catch(error){mapRefusal=error;}
 const base={inlineMaxRefs:INLINE_MAX_REFS,inlineMaxSources:INLINE_MAX_SOURCES,inlineMaxDetailsBytes:INLINE_MAX_DETAILS_BYTES,refsPerStatement:REFS_PER_STATEMENT,statementBytes:STATEMENT_BYTES};
 if(!input){
  const oversized=mapRefusal?.code==='event_inline_bound_exceeded';
  return {...base,type:event?.type??null,id:event?.id??null,refs:Array.isArray(event?.added)||Array.isArray(event?.removed)?(event.added?.length||0)+(event.removed?.length||0):null,fits:false,refusal:mapRefusal?.code||'event_unmappable_shape',oversized,detail:mapRefusal?.detail??null};
 }
 const detailsBytes=bytesOf(JSON.stringify(input.details));
 let refusal=null;
 try{validateEvent(input);}catch(error){refusal=error.code||'event_unmappable_shape';}
 return {...base,type:input.type,id:input.id,refs:input.refs.length,sources:input.sources.length,detailsBytes,refStatementsAtLeast:Math.ceil(input.refs.length/REFS_PER_STATEMENT),fits:refusal===null,refusal,oversized:refusal==='event_inline_bound_exceeded'};
}

// A failure of the shared publisher keeps its code when it is one of the contract's; an unknown failure is `event_visibility_unavailable` (the mark stays, nothing is acknowledged).
function classify(error){
 if(error?.code&&/^(event_|run_record_)/.test(String(error.code)))return error;
 const message=String(error?.message??error);
 if(FENCE_VIOLATION.test(message))return fault('event_authority_stale');
 if(/event_identity_conflict|event_ref_conflict|event_source_conflict|event_legacy_key_conflict|event_record_immutable|event_ref_immutable|event_record_details|event_record_rev|event_record_phase/.test(message))return fault('event_identity_conflict');
 if(/event_incomplete/.test(message))return fault('event_record_incomplete');
 return fault('event_visibility_unavailable');
}

// ---- one publication ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// -> {outcome, id, gen, seq, publishedAt, acknowledged}. `outcome` is the shared publisher's: `published`, `replayed` (also a lost reply or a replay after acknowledgement), `settled` (a replay of a frozen watchlist body whose removed
// films were already filled), `mutated` (the fill-once of a removed film's rating). `acknowledged` is `null` without an `acknowledge` callback, `true` after it returned and `false` when it threw (the Event is visible and the mark stays:
// the caller's checked save lost, so the next replay is a no-op and clears it). A refusal (authority not `d1`, inline bound, conflicting identity, unavailable store) THROWS a typed error and writes nothing.
export async function publishRunRecordEvent(env,event,{acknowledge=null}={}){
 const input=runRecordEventInput(event);
 try{validateEvent(input);}catch(error){throw classify(error);}
 let result;
 try{result=await publishEvent(env,input);}catch(error){throw classify(error);}
 // The publisher reads the row back after its batch; the Event is proven here by the shared reader (a complete, self-consistent generation of this identity and time) BEFORE anything is acknowledged.
 let state;
 try{state=await readEvent(env,input.id);}catch(error){throw classify(error);}
 if(!state||state.row.type!==input.type||state.row.occurred_at!==input.occurredAt)throw fault('event_visibility_unproven');
 const out={outcome:result.outcome,id:input.id,gen:result.gen,seq:result.seq,publishedAt:result.publishedAt,acknowledged:null};
 if(typeof acknowledge==='function'){
  try{await acknowledge({id:input.id,type:input.type,occurredAt:input.occurredAt,outcome:result.outcome});out.acknowledged=true;}
  catch(error){out.acknowledged=false;out.acknowledgeError=String(error?.code||error?.message||'acknowledge_failed').slice(0,80);}
 }
 return out;
}

// ---- exact visibility of a frozen event (read only) ----------------------------------------------------------------------------------------------------------------------------------------------------------------
// -> {state, input, row?}. `visible`: the stored row IS this frozen event (the admission or current digest) or a genuinely settled successor of it (a watchlist whose removed films already carry every rating the frozen body supplies);
// `owed`: the row exists and the frozen body is a permitted next transition (a rating still to be filled), so the publisher must mutate it; `missing`: no row; `conflict`: another body under this identity; `corrupt`: a row or child set that does not
// reproduce its own digest; `unreadable`: the store could not answer. Classification is by the shared publisher's own rules (`classifyAgainstVisible`); it never writes and never repairs.
export async function runRecordEventState(env,event){
 const input=runRecordEventInput(event,{staged:true});
 // The shared Events authority gate comes BEFORE any visibility proof: readEvent also serves the history import, so under a non-`d1` marker a hidden archive row could otherwise be taken as visible. A refusal is a typed error, never "not visible".
 await requireD1Route(env);
 let state;
 // A WIDE Event already visible at exactly this body is proven by its head row alone (one read, never the whole child set): the generation or current revision digest IS the body digest.
 try{
  const head=input.refs.length>INLINE_MAX_REFS?await env.DB.prepare('SELECT occurred_at,gen,rev_digest FROM event_record WHERE id=?').bind(input.id).first():null;
  if(head&&head.occurred_at===input.occurredAt){
   const digest=await admissionDigest(input);
   if(digest===head.gen||digest===head.rev_digest)return {state:'visible',input,head};
  }
 }catch(error){return {state:'unreadable',input,code:error?.code||'event_record_unavailable'};}
 try{state=await readEvent(env,input.id);}
 catch(error){return {state:error?.code==='event_record_inconsistent'?'corrupt':'unreadable',input,code:error?.code||'event_record_unavailable'};}
 if(!state)return {state:'missing',input};
 if(state.row.occurred_at!==input.occurredAt)return {state:'conflict',input,code:'event_identity_conflict'};
 const verdict=await classifyAgainstVisible(state,input);
 if(verdict.kind==='conflict')return {state:'conflict',input,row:state.row,code:'event_identity_conflict'};
 return {state:verdict.kind==='mutation'?'owed':'visible',input,row:state.row,visible:state};
}
// True only for an exactly visible event. A conflicting, corrupt or unreadable store THROWS its typed error: it is never reported as "not visible" and never as "visible".
export async function runRecordEventVisible(env,event){
 const verdict=await runRecordEventState(env,event);
 if(verdict.state==='conflict')throw fault('event_identity_conflict');
 if(verdict.state==='corrupt')throw fault('event_record_inconsistent');
 if(verdict.state==='unreadable')throw fault(verdict.code||'event_record_unavailable');
 return verdict.state==='visible';
}

// ---- the committed witness of a run -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Nothing is published for a run unless its frozen witness is exactly the run's own: the identity (`<runId>-epg`, `<runId>-watchlist`, or the one baseline), the confirmed completion (`stage` `complete` with `completedAt`), and the frozen time:
// an `epg` event IS the completion time; a `watchlist` event is the completion time, or the occurrence it already has (the one the removal references anchor, or one already visible): an old event is never retimed.
const ownId=(run,suffix)=>String(run?.runId||'')+'-'+suffix;
const code=error=>String(error?.code||error?.message||'failed').slice(0,80);
const refused=(outcome,error)=>({outcome,code:code(error)});
const finite=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
// A reference that anchors a frozen occurrence names THIS run and THIS occurrence: a matching key alone is not proof of a foreign handover.
function removalAnchored(run,event){
 const key=legacyKeyOf(event.id,event.at),pubKey='events/pub/'+event.id+'.json';
 const value=run?.removalRefs,items=Array.isArray(value)?value:value?[value]:[];
 const removed=new Set((Array.isArray(event.removed)?event.removed:[]).map(film=>String(film?.id??'')).filter(Boolean));
 // The membership names ACTUAL removed films of this very Event: a non-empty array of anything else is not an anchor.
 return items.some(item=>Array.isArray(item?.films)&&item.films.length&&item.films.every(film=>removed.has(String(film?.id??'')))&&item.ref&&(item.ref.eventKey===key||item.ref.eventKey===pubKey)&&item.ref.sourceRunId===run.runId&&item.ref.at===event.at);
}
function watchlistWitness(run){
 const index=(run?.events||[]).findIndex(item=>item?.type==='watchlist');
 return index<0?null:{index,event:run.events[index]};
}
// The enriched variant of a frozen watchlist event (the Worker's stored-rating pass): the same identity, time and body, with ratings (value, stamp, explanation) added to REMOVED films only, never changed. Anything else is not a successor.
export function fillOnceSuccessor(frozen,enriched){
 if(!isObject(frozen)||!isObject(enriched)||frozen.type!=='watchlist'||frozen.id!==enriched.id||frozen.type!==enriched.type||frozen.at!==enriched.at)return false;
 const keys=new Set([...Object.keys(frozen),...Object.keys(enriched)]);
 for(const key of keys)if(key!=='removed'&&JSON.stringify(frozen[key])!==JSON.stringify(enriched[key]))return false;
 const before=Array.isArray(frozen.removed)?frozen.removed:[],after=Array.isArray(enriched.removed)?enriched.removed:[];
 if(before.length!==after.length)return false;
 for(let index=0;index<before.length;index++){
  const a=before[index],b=after[index];
  if(!isObject(a)||!isObject(b))return false;
  for(const name of new Set([...Object.keys(a),...Object.keys(b)])){
   if(['rating','ratingObservedAt','explainedBy'].includes(name)){if(a[name]!=null&&JSON.stringify(a[name])!==JSON.stringify(b[name]))return false;continue;}
   if(JSON.stringify(a[name])!==JSON.stringify(b[name]))return false;
  }
 }
 return true;
}

// ---- composition with the checkpoint transaction -------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The EPG run record is a ROW SET of the same D1 database (EpgCheckpointD1: generation, step lease, base revision, body digest and chunks, a write receipt). ADR 0240 decision 2 (b) therefore applies in its same-database form: the Event
// rows and the cleared pending mark are ONE batch. The completion (certificate, `completedAt`) stays independently committed first; this acknowledgement is a LATER checked save of the same run record. `saveWith(run, compose)` is the caller's
// existing checked save with the statements of this module appended to its batch (`EpgCheckpointD1.saveRun(source, run, {...step, compose})`): its generation, step, lease, revision, identity and body guards run first, and any failing guard or
// statement rolls the Event rows back with the save. `{ok:false}` (stale revision, generation or step, or an unknown outcome the write receipt could not prove) leaves the mark and no Event.
// The statements come from ONE shared plan (below): an Event not yet visible is inserted by the first-visibility plan, an already visible Event is asserted at commit, and a permitted fill-once successor is a mutation planned into the SAME
// checkpoint batch (there is no separate mutation batch), so a mark is never cleared on an Event that is not exactly there.
// ONE shared plan for every state of the Event (`planEventPublication`): first visibility inserts; an already visible Event is replayed (premise of the original or current revision), settled or MUTATED (the permitted fill-once), each with the
// commit-time complete-generation assertion. The plan joins the checkpoint save, so a permitted mutation of an existing row commits or rolls back WITH the pending-mark clear: a stale revision, generation, step or lease, a competing writer or a
// failing statement leaves the prior revision, digest, rating and the mark exactly as they were.
async function acknowledgeAtomically(env,run,event,saveWith,{change,restore,stageBudget=null}){
 // The WIDE path (ADR 0240 decision 7) is the SAME composition with the staged set in front of it: the Event above the inline bound is mapped by the same mapper, its children are staged under the caller's FINITE grant,
 // and the finalization statements (parent insert, sealed-complete assertion, fence) join the checkpoint batch exactly like the inline plan. The grant is spent before the commit (`reserve`), so it can never run out after it.
 let input;
 try{input=runRecordEventInput(event,{staged:true});}catch(error){throw classify(error);}
 let wide=false;
 try{validateEvent(input);}catch(error){if(error?.code==='event_inline_bound_exceeded')wide=true;else throw classify(error);}
 let plan,staged=null;
 try{
  if(wide){
   const budget=makeStageBudget(stageBudget??undefined);
   budget.spend();
   const authority=await requireD1Route(env);
   staged=await stageEvent(env,input,{budget,authority});
   plan=await planStagedFinalization(env,input,{authority,budget,head:staged.visible?staged.head:null,attempt:staged.attempt??null});
   plan.reserve();
  }else plan=await planEventPublication(env,input);
 }catch(error){throw classify(error);}
 change();
 let saved;
 try{saved=await saveWith(run,plan.statements);}catch(error){restore();throw classify(error);}
 if(!saved?.ok){
  restore();
  // A wide Event is never re-read whole here: the checkpoint's own reason is the answer, and the next call replays against the durable state (a lost reply costs nothing).
  if(wide)return {ok:false,code:'checkpoint_'+String(saved?.reason||'failed')};
  // The checkpoint reports an Event statement that aborted as `unavailable`; a typed reason is recovered by classifying against what is visible now.
  const now=await runRecordEventState(env,event).catch(error=>({state:'unreadable',code:code(error)}));
  if(now.state==='conflict'||now.state==='corrupt'||now.state==='unreadable')return {ok:false,code:now.code||'event_record_unavailable'};
  return {ok:false,code:'checkpoint_'+String(saved?.reason||'failed')};
 }
 if(wide){
  // Committed. A read-back that cannot be confirmed is still a committed acknowledgement (the mark is cleared in the same batch): never reported as a failure.
  try{await plan.confirm(env);}catch{return {ok:true,published:staged.visible?'replayed':'published',readbackUnconfirmed:true};}
  return {ok:true,published:staged.visible?'replayed':'published'};
 }
 const after=await runRecordEventState(env,event);
 if(after.state!=='visible')throw fault('event_visibility_unproven');
 return {ok:true,published:plan.outcome};
}

// `epgEventPending` of a run that is durably complete. Mirrors `flushEpgEvent`. Never throws for a refused or failed publication, and never reads or changes the watchlist mark.
export async function flushEpgRunEventD1(env,run,{saveWith,stageBudget=null}){
 if(typeof saveWith!=='function')throw fault('run_record_save_required');
 const pending=run?.epgEventPending;
 if(!pending)return {outcome:'none'};
 if(run.stage!=='complete'||!run.completedAt)return {outcome:'not_complete'};
 if(pending.type!=='epg'||pending.id!==ownId(run,'epg'))return refused('refused',fault('run_record_witness_mismatch'));
 if(pending.at!==run.completedAt)return refused('refused',fault('run_record_event_unfrozen'));
 try{
  const out=await acknowledgeAtomically(env,run,pending,saveWith,{stageBudget,change:()=>{delete run.epgEventPending;},restore:()=>{run.epgEventPending=pending;}});
  return out.ok?{outcome:'acknowledged',published:out.published}:{outcome:'pending',code:out.code};
 }catch(error){return refused('pending',error);}
}

// The `watchlist` Event of a run whose timestamp is fixed. Mirrors `flushWatchlistEvent` and `watchlistEventOwed`. `enrich` is the Worker's existing stored-rating pass (`storedRemovalRatings`): it runs after completion even when the Event is
// already visible, returns `{event, probed, rated, ms, failed?}`, and a different event is accepted only as a fill-once successor of the frozen one (`fillOnceSuccessor`). The run's `removalPublication` accounting is kept as today.
// The committed witness. A fixed frozen watchlist Event is proven from the checkpoint ITSELF, never from the caller's object: the run record is read back from the same D1 (`loadRun`: one verified snapshot) and must be the very record the
// caller holds (identity, generation and revision of its `baseOf`; a stale or superseded checkpoint is refused). What the caller supplies is only compared with what the checkpoint persisted: the frozen watchlist Event (identity, time and
// body, byte for byte) and `watchlistEventFixed`. Then ONE of two proofs, both read from the persisted record: (a) the confirmed completion (stage `complete`, `completedAt`, and the event's time IS that time); (b) a HISTORICAL occurrence
// anchored by the persisted record's own removal reference: the key, THIS run as `sourceRunId` and THIS time as `at`, all three present and exact (a nullable field or a key alone proves nothing). An old occurrence is never retimed, on a
// running or on a completed record. `requireComplete` (the flush) additionally demands that the persisted record is `complete`. Anything else is a typed refusal; nothing is published from an unproven record.
async function committedRecord(env,run){
 const base=baseOf(run);
 if(!base)return {ok:false,code:'run_record_witness_unconfirmed'};
 let loaded;
 try{loaded=await loadCheckpointRun(env);}catch{return {ok:false,code:'run_record_witness_unavailable'};}
 if(!loaded?.ok)return {ok:false,code:'run_record_witness_unavailable'};
 const fresh=loaded.run,now=fresh?baseOf(fresh):null;
 if(!fresh||!now||now.runId!==base.runId||now.generation!==base.generation||now.revision!==base.revision)return {ok:false,code:'run_record_witness_stale'};
 return {ok:true,fresh};
}
export async function watchlistWitnessVerdict(env,run,{requireComplete=false}={}){
 if(!run?.watchlistEventFixed){
  if(run?.watchlistEventPending)return {ok:false,code:'run_record_witness_unfixed'};
  return {ok:true,none:true};
 }
 const found=watchlistWitness(run);
 if(!found||!finite(found.event.at))return {ok:false,code:'run_record_witness_missing'};
 if(found.event.id!==ownId(run,'watchlist')&&found.event.id!=='baseline-watchlist')return {ok:false,code:'run_record_witness_mismatch'};
 await requireD1Route(env);
 const committed=await committedRecord(env,run);
 if(!committed.ok)return committed;
 const {fresh}=committed;
 const persisted=watchlistWitness(fresh);
 if(run.stage!==fresh.stage||(run.completedAt??null)!==(fresh.completedAt??null)||!fresh.watchlistEventFixed||!persisted||JSON.stringify(persisted.event)!==JSON.stringify(found.event))return {ok:false,code:'run_record_witness_unconfirmed'};
 if(requireComplete&&!(fresh.stage==='complete'&&finite(fresh.completedAt)))return {ok:false,code:'run_record_witness_unconfirmed'};
 const complete=fresh.stage==='complete'&&finite(fresh.completedAt)&&persisted.event.at===fresh.completedAt;
 if(complete||removalAnchored(fresh,persisted.event))return {ok:true,found,persisted:persisted.event};
 // A COMPLETED record whose older occurrence is already in the store (the normal state after the removal handover consumed the references, as `stampWatchlistCompletion` accepts an already delivered key): proven by the shared classifier
 // against the persisted frozen body, exactly visible or a permitted lifecycle successor still owed. This proves the historical occurrence only: an absent Event is never inserted on this proof, and a conflicting, corrupt or unreadable
 // store is its typed finding, never "unconfirmed".
 if(fresh.stage==='complete'&&finite(fresh.completedAt)){
  const state=await runRecordEventState(env,persisted.event);
  if(state.state==='visible'||state.state==='owed')return {ok:true,found,persisted:persisted.event,alreadyVisible:true};
  if(state.state==='conflict')return {ok:false,code:'event_identity_conflict'};
  if(state.state==='corrupt')return {ok:false,code:'event_record_inconsistent'};
  if(state.state==='unreadable')return {ok:false,code:state.code||'event_record_unavailable'};
 }
 return {ok:false,code:'run_record_witness_unconfirmed'};
}
// The occurrence is proven by the committed witness above; an event stamped before the run's completion is also proven by being VISIBLE (or owed) already. Store errors are typed and propagate; only a genuinely absent event is untimed.
async function timeProven(env,run,event){
 if(event.at===run.completedAt||removalAnchored(run,event))return true;
 const verdict=await runRecordEventState(env,event);
 return verdict.state==='visible'||verdict.state==='owed';
}
export async function watchlistEventOwedD1(env,run){
 if(run?.watchlistEventPending)return true;
 if(Array.isArray(run?.watchlistRemovalFilms)&&run.watchlistRemovalFilms.length)return true;
 if(!run?.watchlistEventFixed)return false;
 const verdict=await watchlistWitnessVerdict(env,run);
 if(!verdict.ok)throw fault(verdict.code);
 return !(await runRecordEventVisible(env,verdict.found.event));
}
// The Worker's stored-rating pass, measured as the current caller measures it: `storedRemovalRatings` returns `{event, probed, rated, failed?}` and NO elapsed time, so the wall time of the pass is taken here. A different event is
// accepted only as a fill-once successor of the frozen one.
async function enrichFrozen(enrich,frozen){
 if(typeof enrich!=='function')return {event:frozen,probe:null,ms:0};
 const started=Date.now(),probe=await enrich(frozen),ms=Date.now()-started;
 if(!isObject(probe))throw fault('run_record_enrich_invalid');
 let event=frozen;
 if(probe.event&&probe.event!==frozen){
  if(!fillOnceSuccessor(frozen,probe.event))throw fault('run_record_enrich_not_successor');
  event=probe.event;
 }
 return {event,probe,ms};
}
const accountingOf=(probe,ms)=>probe?.probed?{probed:probe.probed,rated:probe.rated,ms,...(probe.failed?{failed:true}:{})}:undefined;
export async function flushWatchlistRunEventD1(env,run,{saveWith,enrich=null,stageBudget=null}){
 if(typeof saveWith!=='function')throw fault('run_record_save_required');
 let verdict;
 try{verdict=await watchlistWitnessVerdict(env,run,{requireComplete:true});}
 catch(error){if(run?.watchlistEventFixed)run.watchlistEventPending=true;return refused('pending',error);}
 if(!verdict.ok)return refused('refused',fault(verdict.code));
 if(verdict.none)return {outcome:'none'};
 const {index,event:frozen}=verdict.found;
 try{
  if(!await timeProven(env,run,frozen))return refused('refused',fault('run_record_event_untimed'));
  const {event,probe,ms}=await enrichFrozen(enrich,frozen);
  const accounting=accountingOf(probe,ms);
  const state=await runRecordEventState(env,event);
  // Nothing is owed: exactly visible, nothing enriched, no accounting and no mark. (The legacy flush rewrites nothing in that case either.)
  if(state.state==='visible'&&event===frozen&&!accounting&&!run.watchlistEventPending)return {outcome:'visible'};
  const hadPending=run.watchlistEventPending,before=run.removalPublication;
  const out=await acknowledgeAtomically(env,run,event,saveWith,{
   stageBudget,change:()=>{delete run.watchlistEventPending;if(event!==frozen)run.events[index]=event;if(accounting)run.removalPublication=accounting;},
   restore:()=>{if(hadPending)run.watchlistEventPending=true;run.events[index]=frozen;if(before===undefined)delete run.removalPublication;else run.removalPublication=before;},
  });
  if(!out.ok){run.watchlistEventPending=true;return {outcome:'pending',code:out.code};}
  return {outcome:'acknowledged',published:out.published};
 }catch(error){
  // A refused or failed publication leaves the owed mark on the run record, as today.
  run.watchlistEventPending=true;
  return refused('pending',error);
 }
}
// The two flushes in the order `finishSync` runs them, each isolated from the other.
export async function flushRunRecordEventsD1(env,run,{saveWith,enrich=null,stageBudget=null}){
 const epg=await flushEpgRunEventD1(env,run,{saveWith,stageBudget});
 const watchlist=await flushWatchlistRunEventD1(env,run,{saveWith,enrich,stageBudget});
 return {epg,watchlist};
}

// The journal written with the watchlist and the scan (`persistEvents`): the watchlist event of a run whose time is fixed (never `epg`). The same committed-witness proof as the flush applies (read back from the checkpoint), and a fixed
// witness that is missing, foreign, stale or unconfirmed is a typed refusal (it THROWS: a silent skip would leave the run without its Event). An Event that is ALREADY exactly visible and needs nothing else is only a replay: no write, no new
// seq, no retiming. Anything that must be written (first visibility, a fill-once rating, the removal accounting) goes through the SAME checked checkpoint composition as the flush (`saveWith`), never an unfenced publication: a failure THROWS,
// as `persistEvents` does, and the step retries the same frozen events. `enrich` is the Worker's stored-rating pass and is held to `fillOnceSuccessor`.
export async function publishRunRecordJournalD1(env,run,{saveWith=null,enrich=null,stageBudget=null}={}){
 const verdict=await watchlistWitnessVerdict(env,run);
 if(!verdict.ok)throw fault(verdict.code);
 if(verdict.none)return [];
 // Nothing is written on a refusal: the authority gate and every proof precede the publication.
 await requireD1Route(env);
 const {index,event:frozen}=verdict.found;
 if(!await timeProven(env,run,frozen))throw fault('run_record_event_untimed');
 const {event,probe,ms}=await enrichFrozen(enrich,frozen);
 const accounting=accountingOf(probe,ms);
 const state=await runRecordEventState(env,event);
 if(state.state==='conflict')throw fault('event_identity_conflict');
 if(state.state==='corrupt')throw fault('event_record_inconsistent');
 if(state.state==='unreadable')throw fault(state.code||'event_record_unavailable');
 if(state.state==='visible'&&event===frozen&&!accounting)return [{id:event.id,outcome:'replayed'}];
 if(typeof saveWith!=='function')throw fault('run_record_save_required');
 const before=run.removalPublication;
 const out=await acknowledgeAtomically(env,run,event,saveWith,{
  stageBudget,change:()=>{if(event!==frozen)run.events[index]=event;if(accounting)run.removalPublication=accounting;},
  restore:()=>{run.events[index]=frozen;if(before===undefined)delete run.removalPublication;else run.removalPublication=before;},
 });
 if(!out.ok)throw fault(out.code);
 return [{id:event.id,outcome:out.published}];
}

// ---- removal references of a run record --------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// `run.removalRefs` is one `{ref:{eventKey,sourceRunId,at},films}` or a list of them. Each key is resolved through the delivered AIR-791 reader (reads only): `resolved` (the Event is visible), `pending` (the key names an Event not
// yet published; its alias is deterministic and registered by its first publication, so a reference fixed before the Event exists is never stranded), `ambiguous` or `invalid`. A store that cannot answer throws (degraded), it is
// never reported as pending.
export async function removalRefStatesD1(env,run){
 const value=run?.removalRefs;
 const items=(Array.isArray(value)?value:value?[value]:[]).filter(item=>Array.isArray(item?.films)&&item.films.length&&item.ref?.eventKey);
 if(!items.length)return [];
 const states=await resolveEventRefs(env,items.map(item=>item.ref.eventKey));
 return items.map((item,index)=>({eventKey:item.ref.eventKey,films:item.films.length,status:states[index]?.status??'invalid',...(states[index]?.reason?{reason:states[index].reason}:{})}));
}

// ---- the historical Ratings run record -------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The Ratings carrier (`src/letterboxd-ratings.js`: `ratingsEventOf`, `owedEvents`, `carryOwed`, `reconcileEvent`) owns everything about its obligations: which events are owed, the slot-owned suppression, the own-event retry that is
// independent of the pending back-off, the `ratingsEventAt` marker, the bounded carry-forward and the checked R2 compare-and-swap that IS the acknowledgement. Nothing of that is copied here. Its one delivery seam is the Worker function
// `writeRatingsEvent(env, event)` (`'failed'` keeps the obligation owed with the carrier's own back-off). This is that seam's D1 form: the Event is published through the shared publisher and proven visible BEFORE it answers, so the
// carrier marks it delivered only after exact visibility. A replay, a lost reply and a lost compare-and-swap are the same case: the next due look publishes the same frozen event as a no-op. An unfrozen, unmappable, conflicting or refused
// event answers `'failed'` (the obligation is retained, never dropped, never overwritten).
export async function writeRatingsEventD1(env,event){
 try{
  if(event?.type!=='ratings')throw fault('run_record_event_type',String(event?.type));
  await publishRunRecordEvent(env,event);
  return 'written';
 }catch{return 'failed';}
}
