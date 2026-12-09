// AIR-789 / ADR 0240 decision 5 (the `epg`/`watchlist` EPG run row and the `ratings` run-record row of the per-type matrix, class (b), EXTERNAL witness) over decisions 3, 4 and 7. INERT: no Worker path imports this module,
// no drainer calls it and the legacy delivery (`writeEvent` to the R2 journal, `flushEpgEvent`, `flushWatchlistEvent`, `persistEvents`, the Ratings `reconcileEvent`) is untouched. It is the per-type visibility adapter of the run-record
// carriers, ready for a later, separately authorized switch (AIR-720).
//
// THE WITNESS IS EXTERNAL, AND NO ATOMICITY IS CLAIMED. The frozen Event of an EPG run lives in the run record `sync.json` (`run.events`, `epgEventPending`, `watchlistEventFixed`, `watchlistEventPending`, `removalRefs`), which `saveJSON`
// routes to `EpgCheckpointD1.saveRun` (the checkpoint authority `d1`) or to R2 (`r2`); the historical Ratings carrier is the `pendingEvents` list of the Letterboxd Ratings run record, an R2 object written by a checked compare-and-swap.
// Neither shares the Event batch: the checkpoint save is fenced by its own step context and revision, and the ratings record by its etag. Putting the Event rows in those transactions would add a failure to an effect that is independent today
// (ADR 0240 decision 2 (a)), so this adapter keeps the contract of class (b) with an external witness: a durable FROZEN witness (identity, content, timestamp, confirmed completion), a VERIFIED idempotent publication through the shared
// publisher, and an EXTERNAL acknowledgement made by the caller's own checked save only AFTER the Event is proven visible. A lost reply, a lost acknowledgement and a replay of a pending mark are the same case: the publisher finds the row and
// the mark is cleared by the next checked save. Exit condition: the compatibility ends when the run record or the ratings record becomes a D1 row of the same database (another domain's change), where the flip joins one batch.
//
// WHAT IT KEEPS (nothing here changes a legacy fact):
//   frozen timestamp   `occurredAt` is the event's own frozen `at` (the run's `completedAt` for `epg`, `watchlistEventFixed` for `watchlist`, the run's finish for `ratings`); nothing is re-stamped, a retry keeps it;
//   confirmed          an `epg` mark is published only on a run that is durably `complete` with its `completedAt`; a mark whose `at` is not that time is refused, never re-stamped;
//   failure isolation  the `epg` and the `watchlist` Event are published and acknowledged independently, and neither failure fails the other or the run; a refusal never throws out of the flush;
//   acknowledgement    only after the Event is read back through the shared reader; a failed checked save keeps the mark (the next replay is a no-op), and a mark whose identity is not the run's own is refused (wrong witness);
//   historical shape   the mapping is the one the history import applies to the archive (`mapLegacyObject`), including its self-proof that the mapped Event reproduces the legacy object, so a live and an imported Event of one type share a shape;
//   no overwrite       an `epg` or `ratings` Event is create-only: a different body under the same id is `event_identity_conflict`, an inventory finding, never an overwrite. Only a `watchlist` removed film may be filled once with a
//                      rating, by the shared publisher's closed lifecycle table (ADR 0240 decision 4); a replay of the frozen body of an enriched Event is a settled no-op;
//   no silent loss     an Event that does not fit the inline path is REFUSED WHOLE (`event_inline_bound_exceeded`), never truncated and never capped: the mark stays, the legacy path is unchanged, and the sizing gate says why. The uncapped
//                      EPG watchlist is a product fact, not a limit. The exceptional sealed staging of decision 7 and the real D1 limits stay pre-activation gates of AIR-720 (a separately agreed bounded proof), not decided here.
//
// NOT HERE: a second publisher, a universal outbox, a scheduler, a new table, column or index, or any Worker wiring. Late ratings and removal references use the delivered AIR-791 module (`settleRemovalRefD1`,
// `enrichRecentRemovalRatingsD1`, `resolveEventRefs`); this module only reads reference states for a run record (`removalRefStatesD1`).
import {INLINE_MAX_DETAILS_BYTES,INLINE_MAX_REFS,INLINE_MAX_SOURCES,REFS_PER_STATEMENT,STATEMENT_BYTES,legacyKeyOf,publishEvent,readEvent,validateEvent,eventOccurredAt} from './event-record-store.js';
import {mapLegacyObject} from './event-history-import.js';
import {resolveEventRefs} from './event-reference-d1.js';
import {FENCE_VIOLATION} from './event-authority.js';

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
// The point lookup of the bounded current record: is this frozen event already visible under its identity and time? Never an anti-join over history; a store that cannot answer throws (it is not "absent").
export async function runRecordEventVisible(env,event){
 const input=runRecordEventInput(event);
 let state;
 try{state=await readEvent(env,input.id);}catch(error){throw classify(error);}
 if(!state)return false;
 if(state.row.type!==input.type||state.row.occurred_at!==input.occurredAt)throw fault('event_identity_conflict');
 return true;
}

// ---- the EPG run record ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const ownId=(run,suffix)=>String(run?.runId||'')+'-'+suffix;
const code=error=>String(error?.code||error?.message||'failed').slice(0,80);
const refused=(outcome,error)=>({outcome,code:code(error)});

// `epgEventPending` of a run that is durably complete. Mirrors `flushEpgEvent`: publish, then clear the mark through the caller's checked save of the complete run record; a failed save restores the mark (the Event is already
// visible, the next call replays it as a no-op). Never throws for a refused or failed publication.
export async function flushEpgRunEventD1(env,run,{save}){
 if(typeof save!=='function')throw fault('run_record_save_required');
 const pending=run?.epgEventPending;
 if(!pending)return {outcome:'none'};
 // Confirmed completion: the mark belongs to a run that is durably complete, and its frozen time IS that completion.
 if(run.stage!=='complete'||!run.completedAt)return {outcome:'not_complete'};
 if(pending.type!=='epg'||pending.id!==ownId(run,'epg'))return refused('refused',fault('run_record_witness_mismatch'));
 if(pending.at!==run.completedAt)return refused('refused',fault('run_record_event_unfrozen'));
 let published;
 try{published=await publishRunRecordEvent(env,pending);}catch(error){return refused('pending',error);}
 delete run.epgEventPending;
 try{await save(run);}catch(error){run.epgEventPending=pending;return {outcome:'published_unacknowledged',published:published.outcome,code:code(error)};}
 return {outcome:'acknowledged',published:published.outcome};
}

// The `watchlist` Event of a run whose timestamp is fixed (`watchlistEventFixed`). Mirrors `flushWatchlistEvent` and `watchlistEventOwed`: owed when marked pending, when removal films are still to be handed over, or when the fixed
// event is not visible (a point lookup of the run's own event). Publication is the idempotent replay of the frozen body; the `watchlistEventPending` mark is cleared by the caller's checked save after the proof, and re-set (best
// effort, as today) when the publication fails. The EPG event is independent: this never reads or changes `epgEventPending`.
function watchlistEventOf(run){
 const index=(run?.events||[]).findIndex(item=>item?.type==='watchlist');
 return index<0?null:{index,event:run.events[index]};
}
export async function watchlistEventOwedD1(env,run){
 if(run?.watchlistEventPending)return true;
 if(Array.isArray(run?.watchlistRemovalFilms)&&run.watchlistRemovalFilms.length)return true;
 if(!run?.watchlistEventFixed)return false;
 const found=watchlistEventOf(run);
 if(!found||!Number.isFinite(Date.parse(found.event.at)))return false;
 return !(await runRecordEventVisible(env,found.event));
}
export async function flushWatchlistRunEventD1(env,run,{save}){
 if(typeof save!=='function')throw fault('run_record_save_required');
 if(!run?.watchlistEventFixed)return {outcome:'none'};
 const found=watchlistEventOf(run);
 if(!found||!Number.isFinite(Date.parse(found.event.at)))return {outcome:'none'};
 if(found.event.id!==ownId(run,'watchlist')&&found.event.id!=='baseline-watchlist')return refused('refused',fault('run_record_witness_mismatch'));
 let published;
 try{published=await publishRunRecordEvent(env,found.event);}
 catch(error){
  run.watchlistEventPending=true;
  try{await save(run);}catch{}
  return refused('pending',error);
 }
 if(!run.watchlistEventPending)return {outcome:'visible',published:published.outcome};
 delete run.watchlistEventPending;
 try{await save(run);}catch(error){run.watchlistEventPending=true;return {outcome:'published_unacknowledged',published:published.outcome,code:code(error)};}
 return {outcome:'acknowledged',published:published.outcome};
}
// The two flushes in the order `finishSync` runs them, each isolated from the other.
export async function flushRunRecordEventsD1(env,run,{save}){
 const epg=await flushEpgRunEventD1(env,run,{save});
 const watchlist=await flushWatchlistRunEventD1(env,run,{save});
 return {epg,watchlist};
}

// The journal written with the watchlist and the scan (`persistEvents`): every event of `run.events` except `epg`, the watchlist only once its timestamp is fixed. `enrich` is the caller's existing stored-rating pass
// (`storedRemovalRatings`), kept in the Worker: it returns `{event}` (and may return a different, rated event, which replaces the frozen one in the run exactly as today). A failure THROWS, as `persistEvents` does today, so the
// step retries the same frozen events; a replay is a no-op.
export async function publishRunRecordJournalD1(env,run,{enrich=null}={}){
 const out=[];
 for(let index=0;index<(run?.events||[]).length;index++){
  const event=run.events[index];
  if(event?.type==='epg'||event?.type==='watchlist'&&!run.watchlistEventFixed)continue;
  const probe=typeof enrich==='function'?await enrich(event):{event};
  const published=await publishRunRecordEvent(env,probe.event);
  if(probe.event!==event)run.events[index]=probe.event;
  out.push({id:probe.event.id,outcome:published.outcome});
 }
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
 for(const item of Array.isArray(owed)?owed:[]){
  if(!item?.event?.id)continue;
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
