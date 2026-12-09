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
//   no silent loss     an Event that does not fit the inline path is REFUSED WHOLE (`event_inline_bound_exceeded`), never truncated and never capped: the mark stays, the legacy path is unchanged, and the sizing gate says why. The uncapped
//                      EPG watchlist is a product fact, not a limit. The exceptional sealed staging of decision 7 and the real D1 limits stay pre-activation gates of AIR-720 (a separately agreed bounded proof), not decided here.
//
// NOT HERE: a second publisher, a universal outbox, a scheduler, a new table, column or index, or any Worker wiring. Late ratings and removal references use the delivered AIR-791 module (`settleRemovalRefD1`,
// `enrichRecentRemovalRatingsD1`, `resolveEventRefs`); this module only reads reference states for a run record (`removalRefStatesD1`).
import {INLINE_MAX_DETAILS_BYTES,INLINE_MAX_REFS,INLINE_MAX_SOURCES,REFS_PER_STATEMENT,STATEMENT_BYTES,classifyAgainstVisible,legacyKeyOf,planEventInsert,publishEvent,readEvent,validateEvent,eventOccurredAt} from './event-record-store.js';
import {mapLegacyObject} from './event-history-import.js';
import {resolveEventRefs} from './event-reference-d1.js';
import {FENCE_VIOLATION,d1BatchCondition,fenceStatement,requireD1Route} from './event-authority.js';

export const RUN_RECORD_TYPES=Object.freeze(['epg','watchlist','ratings']);
// The R2 publication marker `pub` of a frozen legacy event is a transport marker of the legacy carrier, not Event content (the same rule as the Predictions adapter).
export const TRANSPORT_FIELDS=Object.freeze(['pub']);
// The Ratings carrier's retry policy, copied from src/letterboxd-ratings.js (EVENT_RETRY_BASE_MS, EVENT_RETRY_MAX_MS, retryDelay): 15 minutes doubling to a day. The caller may pass its own delay function; this one is the default.
export const RATINGS_RETRY_BASE_MS=15*60000,RATINGS_RETRY_MAX_MS=24*60*60000;
export const ratingsRetryDelay=attempts=>Math.min(RATINGS_RETRY_MAX_MS,RATINGS_RETRY_BASE_MS*2**Math.min(Number(attempts)||0,7));

const encoder=new TextEncoder();
const bytesOf=value=>encoder.encode(String(value)).length;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fault=(code,detail)=>Object.assign(new Error(code),{code,...(detail!==undefined?{detail}:{})});

// ---- the mapping: frozen legacy event -> shared publisher input --------------------------------------------------------------------------------------------------------------------------------------------------
// The frozen event is mapped by the history import's own mapper, over the key the legacy journal would use, so the live and the archive shape of a type are one. An event that does not fit (an unknown film field, an id that is not
// a string, a reserved top-level name, a body the mapper cannot reproduce) is `event_unmappable_shape` with the mapper's code as evidence: a gap to surface, never a lossy admission.
export function runRecordEventInput(event){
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
 const mapped=mapLegacyObject(key,encoder.encode(JSON.stringify(body)));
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
 const input=runRecordEventInput(event);
 let state;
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
function removalAnchored(run,event){
 const key=legacyKeyOf(event.id,event.at),pubKey='events/pub/'+event.id+'.json';
 const value=run?.removalRefs,items=Array.isArray(value)?value:value?[value]:[];
 return items.some(item=>item?.ref&&(item.ref.eventKey===key||item.ref.eventKey===pubKey));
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
// The statements: an Event not yet visible is inserted by the shared publisher's first-visibility plan; an Event already visible is only ASSERTED at commit (same row, same revision and digest as read), so a mark is never cleared on an
// Event that is not exactly there. A permitted fill-once successor is first published by the publisher's own mutation batch (idempotent), then acknowledged.
async function composeFor(env,verdict){
 if(verdict.state==='missing')return (await planEventInsert(env,verdict.input)).statements;
 const authority=await requireD1Route(env);
 const {row}=verdict;
 return [fenceStatement(env,d1BatchCondition(authority)),
  env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT EXISTS (SELECT 1 FROM event_record WHERE id=? AND rev=? AND rev_digest=?), 'moved'").bind(row.id,row.rev,row.rev_digest)];
}
async function acknowledgeAtomically(env,run,event,saveWith,{change,restore}){
 let verdict=await runRecordEventState(env,event);
 if(verdict.state==='conflict')throw fault('event_identity_conflict');
 if(verdict.state==='corrupt')throw fault('event_record_inconsistent');
 if(verdict.state==='unreadable')throw fault('event_record_unavailable');
 const validated=runRecordEventInput(event);
 try{validateEvent(validated);}catch(error){throw classify(error);}
 let published=null;
 if(verdict.state==='owed'){
  published=(await publishRunRecordEvent(env,event)).outcome;
  verdict=await runRecordEventState(env,event);
  if(verdict.state!=='visible')throw fault('event_visibility_unproven');
 }
 const compose=await composeFor(env,verdict);
 change();
 let saved;
 try{saved=await saveWith(run,compose);}catch(error){restore();throw classify(error);}
 if(!saved?.ok){restore();return {ok:false,code:'checkpoint_'+String(saved?.reason||'failed')};}
 const after=await runRecordEventState(env,event);
 if(after.state!=='visible')throw fault('event_visibility_unproven');
 return {ok:true,published:published||(verdict.state==='missing'?'published':'replayed')};
}

// `epgEventPending` of a run that is durably complete. Mirrors `flushEpgEvent`. Never throws for a refused or failed publication, and never reads or changes the watchlist mark.
export async function flushEpgRunEventD1(env,run,{saveWith}){
 if(typeof saveWith!=='function')throw fault('run_record_save_required');
 const pending=run?.epgEventPending;
 if(!pending)return {outcome:'none'};
 if(run.stage!=='complete'||!run.completedAt)return {outcome:'not_complete'};
 if(pending.type!=='epg'||pending.id!==ownId(run,'epg'))return refused('refused',fault('run_record_witness_mismatch'));
 if(pending.at!==run.completedAt)return refused('refused',fault('run_record_event_unfrozen'));
 try{
  const out=await acknowledgeAtomically(env,run,pending,saveWith,{change:()=>{delete run.epgEventPending;},restore:()=>{run.epgEventPending=pending;}});
  return out.ok?{outcome:'acknowledged',published:out.published}:{outcome:'pending',code:out.code};
 }catch(error){return refused('pending',error);}
}

// The `watchlist` Event of a run whose timestamp is fixed. Mirrors `flushWatchlistEvent` and `watchlistEventOwed`. `enrich` is the Worker's existing stored-rating pass (`storedRemovalRatings`): it runs after completion even when the Event is
// already visible, returns `{event, probed, rated, ms, failed?}`, and a different event is accepted only as a fill-once successor of the frozen one (`fillOnceSuccessor`). The run's `removalPublication` accounting is kept as today.
export function watchlistWitnessVerdict(run){
 if(!run?.watchlistEventFixed){
  if(run?.watchlistEventPending)return {ok:false,code:'run_record_witness_unfixed'};
  return {ok:true,none:true};
 }
 const found=watchlistWitness(run);
 if(!found||!finite(found.event.at))return {ok:false,code:'run_record_witness_missing'};
 if(found.event.id!==ownId(run,'watchlist')&&found.event.id!=='baseline-watchlist')return {ok:false,code:'run_record_witness_mismatch'};
 if(run.stage!=='complete'||!run.completedAt)return {ok:false,code:'run_record_witness_unconfirmed'};
 return {ok:true,found};
}
async function timeProven(env,run,event){
 if(event.at===run.completedAt||removalAnchored(run,event))return true;
 const verdict=await runRecordEventState(env,event);
 return verdict.state==='visible'||verdict.state==='owed';
}
export async function watchlistEventOwedD1(env,run){
 if(run?.watchlistEventPending)return true;
 if(Array.isArray(run?.watchlistRemovalFilms)&&run.watchlistRemovalFilms.length)return true;
 if(!run?.watchlistEventFixed)return false;
 const verdict=watchlistWitnessVerdict(run);
 if(!verdict.ok)throw fault(verdict.code);
 return !(await runRecordEventVisible(env,verdict.found.event));
}
export async function flushWatchlistRunEventD1(env,run,{saveWith,enrich=null}){
 if(typeof saveWith!=='function')throw fault('run_record_save_required');
 const verdict=watchlistWitnessVerdict(run);
 if(!verdict.ok)return refused('refused',fault(verdict.code));
 if(verdict.none)return {outcome:'none'};
 const {index,event:frozen}=verdict.found;
 if(!await timeProven(env,run,frozen).catch(()=>false))return refused('refused',fault('run_record_event_untimed'));
 try{
  let event=frozen,probe=null;
  if(typeof enrich==='function'){
   probe=await enrich(frozen);
   if(probe?.event&&probe.event!==frozen){
    if(!fillOnceSuccessor(frozen,probe.event))return refused('refused',fault('run_record_enrich_not_successor'));
    event=probe.event;
   }
  }
  const state=await runRecordEventState(env,event);
  // Nothing is owed: the event is exactly visible, nothing was enriched and no mark is set. (The legacy flush rewrites nothing in that case either.)
  if(state.state==='visible'&&event===frozen&&!run.watchlistEventPending)return {outcome:'visible'};
  const hadPending=run.watchlistEventPending,before=run.removalPublication;
  const out=await acknowledgeAtomically(env,run,event,saveWith,{
   change:()=>{delete run.watchlistEventPending;if(event!==frozen)run.events[index]=event;if(probe?.probed)run.removalPublication={probed:probe.probed,rated:probe.rated,ms:probe.ms,...(probe.failed?{failed:true}:{})};},
   restore:()=>{if(hadPending)run.watchlistEventPending=true;run.events[index]=frozen;if(before===undefined)delete run.removalPublication;else run.removalPublication=before;},
  });
  if(!out.ok){run.watchlistEventPending=true;return {outcome:'pending',code:out.code};}
  return {outcome:'acknowledged',published:out.published};
 }catch(error){
  // A refused or failed publication leaves the owed mark on the run record, as today; the mark itself is saved best effort by the caller's next checked save.
  run.watchlistEventPending=true;
  return refused('pending',error);
 }
}
// The two flushes in the order `finishSync` runs them, each isolated from the other.
export async function flushRunRecordEventsD1(env,run,{saveWith,enrich=null}){
 const epg=await flushEpgRunEventD1(env,run,{saveWith});
 const watchlist=await flushWatchlistRunEventD1(env,run,{saveWith,enrich});
 return {epg,watchlist};
}

// The journal written with the watchlist and the scan (`persistEvents`): the watchlist event of a run whose time is fixed (never `epg`). The same committed-witness rules as the flush apply, and a fixed witness that is missing, foreign or
// unconfirmed is a typed refusal (it THROWS: a silent skip would leave the run without its Event). A failure of the publication THROWS, as `persistEvents` does, so the step retries the same frozen events; a replay is a no-op. `enrich` is the
// Worker's stored-rating pass and is held to `fillOnceSuccessor`.
export async function publishRunRecordJournalD1(env,run,{enrich=null}={}){
 const out=[];
 const verdict=watchlistWitnessVerdict(run);
 if(!verdict.ok)throw fault(verdict.code);
 if(verdict.none)return out;
 const {index,event:frozen}=verdict.found;
 if(!await timeProven(env,run,frozen))throw fault('run_record_event_untimed');
 let event=frozen,probe=null;
 if(typeof enrich==='function'){
  probe=await enrich(frozen);
  if(probe?.event&&probe.event!==frozen){
   if(!fillOnceSuccessor(frozen,probe.event))throw fault('run_record_enrich_not_successor');
   event=probe.event;
  }
 }
 const published=await publishRunRecordEvent(env,event);
 if(event!==frozen)run.events[index]=event;
 if(probe?.probed)run.removalPublication={probed:probe.probed,rated:probe.rated,ms:probe.ms,...(probe.failed?{failed:true}:{})};
 out.push({id:event.id,outcome:published.outcome});
 return out;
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

// ---- the historical Ratings run record ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// `owed` is the carrier's own list, `[{event, attempts, nextAt}]` (what `owedEvents(run)` returns: the pending list plus the run's own event when it is not marked delivered). Each due item is one publication; an item not yet due is
// kept as it is; one failure never skips another, and a failed item is kept with `attempts + 1` and the carrier's own back-off, never dropped (the bounded drop of 60 stays in `carryOwed`). The function changes no record: the caller
// writes `keep` as `pendingEvents` (and marks its own event delivered) with its existing checked compare-and-swap, which IS the external acknowledgement. A lost compare-and-swap only means the next look repeats the idempotent publication.
// -> {delivered:[eventId], keep:[item], failures:[{id,code}]}
export async function deliverOwedRatingsEventsD1(env,owed,{now=Date.now(),retryDelay=ratingsRetryDelay}={}){
 const delivered=[],keep=[],failures=[];
 if(!Array.isArray(owed))throw fault('run_record_owed_invalid');
 for(const item of owed){
  if(!item?.event?.id)throw fault('run_record_owed_invalid');
  if(Number(item.nextAt||0)>now){keep.push(item);continue;}
  try{
   if(item.event.type!=='ratings')throw fault('run_record_event_type',String(item.event.type));
   await publishRunRecordEvent(env,item.event);
   delivered.push(String(item.event.id));
  }catch(error){
   failures.push({id:String(item.event.id),code:code(error)});
   keep.push({event:item.event,attempts:(item.attempts||0)+1,nextAt:now+retryDelay(item.attempts||0)});
  }
 }
 return {delivered,keep,failures};
}
