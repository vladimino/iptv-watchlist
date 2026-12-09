// AIR-791 / ADR 0240 follow-up 4 (decisions 4, 6, 8 and 10). Reference and mutation compatibility over the D1 Event schema (migration 0059).
// INERT: no route, producer, Workflow or the legacy removal path calls this module, nothing here is bundled into a read route, and a deploy
// applies no schema. The legacy R2 paths (`enrichRecentRemovalRatings`, `settleRemovalRefs`, `linkLegacyRemovalRefs`, `writeDiscoveryEvent`) stay
// active and unchanged until the Events switch (AIR-720).
//
// What it provides, and nothing else:
//  1. REFERENCE RESOLUTION (`parseEventRef`, `resolveEventRefs`). The removal queue stores up to 20 `eventKey` strings per film and keeps
//     doing so: no key is rewritten. Both historical key families are accepted, `events/items/<13 digits>-<id>.json` (id of 1 to 160
//     characters, the legacy reference grammar, so an ARCHIVE identity of 121 to 160 characters resolves) and `events/pub/<id>.json` (a live
//     identity of at most 120). A key resolves to the stable Event `id`: an `events/pub/` key names the id directly; an `events/items/` key
//     is found in `event_legacy_key` (the alias table), or, when the Event exists without an alias row, only if the key IS the deterministic
//     key derived from its id and time. A key that names no Event yet is PENDING: its alias is deterministic (`legacyKeyOf`), so the FIRST D1
//     publication of that id registers it in the same batch as the Event, and a reference issued before any object or manifest row existed is
//     never stranded. An alias that names another id, an id that exists at another time, or a malformed key is AMBIGUOUS or INVALID, never a
//     guess. Reads only: SELECT statements in one batch, no write, no repair, no R2 (ADR 0107).
//  2. REMOVAL RATING ENRICHMENT through the shared publisher (`settleRemovalRefD1`, `enrichRecentRemovalRatingsD1`). A rating reaches the
//     frozen `removed` reference of a `watchlist` Event by the publisher's `rev` compare-and-swap mutation (ADR 0240 decision 4): the value is
//     filled once and never changed or cleared, the reference as written (title, year, tmdb, order) is untouched, no new `seq`,
//     `published_at` or announcement exists. A film that already carries a confirmed rating is KEPT (the legacy merge keeps the stored tuple),
//     never a conflict. The recent-window pass reads the newest watchlist Events from the `(type, sort_key)` index, archive rows included,
//     so there is no R2 scan and no second window for a second store. An unknown identity is not applied and not repaired: it reports
//     `event_missing` and the WRITER retries (the removal queue keeps the reference unresolved and re-checks it).
//  3. DISCOVERY REPLACEMENT through the shared publisher (`discoveryEventOfD1`, `publishDiscoveryEventD1`): the closed graph of decision 4
//     (`report_failed -> provisional`, `report_failed -> final`, `provisional -> final`), the replaced body not retained, a stale outcome a settled
//     no-op, a replay of the original recognised by its admission digest. The result words are the legacy ones (`written`, `exists`, `failed`).
//
// NOT delivered here (named gate, not a silent omission): the D1 replacement of `linkLegacyRemovalRefs`. It attaches removal events to a
// version-1 queue entry by the LETTERBOXD id of a removed film. `event_ref` has an index by the RESOLVED `film_id` (`event_ref_by_film`) but none
// by `(role, source_ref)`, so the lookup would be an unindexed scan; adding an index is a schema change this card does not authorise. It is
// needed only by those legacy entries. Whether it is needed at all is an open pre-apply question (the legacy entries may be proven settled in the
// manifest and quiescence plan, AIR-793 and AIR-794, or an inert index or link step is scoped separately) and an AIR-720 switch gate; it is not moved to AIR-795.
//
// AUTHORITY (AIR-796): the two LIVE mutation entry points (`settleRemovalRefD1`, `enrichRecentRemovalRatingsD1`) and the Discovery adapter prove the Events
// authority `d1` through the shared `requireD1Route` BEFORE resolving, reading or acknowledging anything, so a no-op or already settled answer is never
// given from a non-authoritative archive (`issue: null` lets the queue acknowledge a durable obligation). A refusal THROWS and writes nothing. The reference
// resolver (`resolveEventRefs`) stays a plain read for the pre-switch import and verification work.
import {requireD1Route} from './event-authority.js';
import {PROBE_SQL,eventRecordSchemaVerdict,eventOccurredAt,legacyKeyOf,publishEvent,readEvent} from './event-record-store.js';

export const REF_BATCH=25;
export const RECENT_WINDOW=100;
// The legacy reference grammar of the removal queue (src/enrichment.js REMOVAL_EVENT_KEY), kept character for character.
const ITEMS_KEY=/^events\/items\/(\d{13})-([A-Za-z0-9_-]{1,160})\.json$/;
const PUB_KEY=/^events\/pub\/([A-Za-z0-9_.:-]{1,120})\.json$/;
const LETTERBOXD_ID=/^[A-Za-z0-9_-]{1,80}$/;

const fault=code=>{const error=new Error(code);error.code=code;return error;};
const unavailable=()=>fault('event_record_unavailable');
const confirmedHalfStar=value=>{const rating=Number(value);return value!=null&&value!==''&&Number.isFinite(rating)&&rating>=.5&&rating<=5&&rating*2%1===0?rating:null;};

// ---- reference grammar ----------------------------------------------------------------------------------------------------
// `occurredAt` of an `events/items/` key is decoded from its reverse timestamp (the legacy key's own prefix); a prefix that is not a real date is invalid.
export function parseEventRef(eventKey){
 const key=String(eventKey??'');
 const items=ITEMS_KEY.exec(key);
 if(items){
  const ms=9999999999999-Number(items[1]);
  if(!Number.isFinite(new Date(ms).getTime()))return null;
  return {family:'items',id:items[2],occurredAt:new Date(ms).toISOString(),legacyKey:key};
 }
 const pub=PUB_KEY.exec(key);
 if(pub)return {family:'pub',id:pub[1],occurredAt:null,legacyKey:key};
 return null;
}

// ---- resolution -------------------------------------------------------------------------------------------------------------
const RECORD="SELECT id,type,origin,occurred_at FROM event_record WHERE id=?";
const ALIAS="SELECT k.event_id AS event_id,r.type AS type,r.origin AS origin,r.occurred_at AS occurred_at FROM event_legacy_key k LEFT JOIN event_record r ON r.id=k.event_id WHERE k.legacy_key=?";
const recordOf=row=>row?{id:String(row.id),type:String(row.type),origin:String(row.origin),occurredAt:String(row.occurred_at)}:null;

function classify(parsed,aliasRow,idRow){
 const base={eventKey:parsed.legacyKey,family:parsed.family,id:parsed.id,occurredAt:parsed.occurredAt};
 if(parsed.family==='pub')return idRow?{...base,status:'resolved',via:'id',...recordOf(idRow),eventKey:parsed.legacyKey}:{...base,status:'pending'};
 if(aliasRow){
  // The alias table is the authority for a legacy key. An alias that names another id than the key embeds, or a dangling alias, is not guessed.
  if(String(aliasRow.event_id)!==parsed.id||aliasRow.type==null)return {...base,status:'ambiguous',reason:'alias_identity'};
  return {...base,status:'resolved',via:'legacy_key',...recordOf({id:aliasRow.event_id,type:aliasRow.type,origin:aliasRow.origin,occurred_at:aliasRow.occurred_at}),eventKey:parsed.legacyKey};
 }
 if(!idRow)return {...base,status:'pending',alias:parsed.legacyKey};
 // The Event exists but this key is not a registered alias: it resolves only when it IS the deterministic key of that Event.
 if(legacyKeyOf(idRow.id,idRow.occurred_at)===parsed.legacyKey)return {...base,status:'resolved',via:'derived',...recordOf(idRow),eventKey:parsed.legacyKey};
 return {...base,status:'ambiguous',reason:'occurred_at'};
}

// One batch of SELECTs for up to REF_BATCH distinct keys (two reads each, plus the schema probe). An absent, partial or unreadable schema is the explicit
// degraded error (`event_record_unavailable`); it is NEVER reported as `pending`, because "the database cannot say" is not "the Event does not exist yet".
export async function resolveEventRefs(env,eventKeys){
 const asked=(Array.isArray(eventKeys)?eventKeys:[]).map(key=>String(key??''));
 const keys=[...new Set(asked)];
 const out=new Map();
 const parsedList=[];
 for(const key of keys){
  const parsed=parseEventRef(key);
  if(parsed)parsedList.push(parsed);else out.set(key,{eventKey:key,status:'invalid'});
 }
 for(let start=0;start<parsedList.length;start+=REF_BATCH){
  const chunk=parsedList.slice(start,start+REF_BATCH);
  let results;
  try{
   const db=env?.DB;
   if(!db)throw unavailable();
   const statements=[db.prepare(PROBE_SQL).bind()];
   for(const parsed of chunk)statements.push(db.prepare(ALIAS).bind(parsed.legacyKey),db.prepare(RECORD).bind(parsed.id));
   results=await db.batch(statements);
   if(!Array.isArray(results)||results.length!==statements.length)throw unavailable();
  }catch{throw unavailable();}
  let verdict;
  try{verdict=eventRecordSchemaVerdict(results[0]?.results?.[0]);}catch{throw unavailable();}
  if(verdict!=='active')throw unavailable();
  chunk.forEach((parsed,index)=>{
   out.set(parsed.legacyKey,classify(parsed,results[1+index*2]?.results?.[0]??null,results[2+index*2]?.results?.[0]??null));
  });
 }
 return asked.map(key=>out.get(key));
}
export async function resolveEventRef(env,eventKey){return (await resolveEventRefs(env,[eventKey]))[0];}

// ---- the stored Event as a publication input ------------------------------------------------------------------------------
// The publisher classifies by the digest of a whole body, so a mutation is expressed as the CURRENT body with one fill. The references are exactly as
// stored (frozen evidence); only the rating tuple of the patched removed reference differs.
function inputOf(state,patches=[]){
 const {row,refs,sources}=state;
 return {
  id:row.id,type:row.type,occurredAt:row.occurred_at,phase:row.phase??null,details:JSON.parse(row.details),
  refs:refs.map(ref=>{
   const out={role:ref.role,ord:Number(ref.ord),sourceKind:ref.source_kind,sourceRef:ref.source_ref,title:ref.title??null,year:ref.year==null?null:ref.year,tmdb:ref.tmdb??null,
    rating:ref.rating==null?null:Number(ref.rating),previousRating:ref.previous_rating==null?null:Number(ref.previous_rating),ratingObservedAt:ref.rating_observed_at??null,explainedBy:ref.explained_by??null};
   if(ref.film_id!=null)out.filmId=String(ref.film_id);
   const fill=patches.find(patch=>patch.role===ref.role&&patch.ord===Number(ref.ord));
   if(fill){
    if(fill.rating!=null)out.rating=fill.rating;
    if(fill.ratingObservedAt)out.ratingObservedAt=fill.ratingObservedAt;
    if(fill.explainedBy)out.explainedBy=fill.explainedBy;
   }
   return out;
  }),
  sources:sources.map(source=>({kind:source.kind,ord:Number(source.ord),ref:source.ref})),
 };
}
// The established explanation shape (letterboxd-sync): a non-empty list of `watched` / `rated`, stored as a JSON array; anything else is absent.
const explanationOf=value=>{const list=Array.isArray(value)?[...new Set(value.filter(item=>item==='watched'||item==='rated'))]:[];return list.length?list:null;};
const stampOf=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?value:null;
const REFUSAL={event_identity_conflict:'event_identity',event_inline_bound_exceeded:'refused',event_record_contended:'contended'};
const revOf=state=>state?`${state.row.rev}:${state.row.rev_digest}`:null;

// ---- the shared fill planner ----------------------------------------------------------------------------------------------
// ONE planner for both entry points. `wanted(sourceRef)` gives the confirmed rating an observation carries for a film (or undefined). For every `removed`
// Letterboxd copy of such a film, the publisher's fill-once rule is applied attribute by attribute, never beyond it:
//  - the rating value is filled only while it is empty; a stored value (also a different one) is kept;
//  - `ratingObservedAt` is filled when absent, and only if the observation evidences the copy's value (the stored or just-filled value equals it) and carries
//    a valid stamp; a stamp already stored is kept, so the same value under another stamp changes nothing;
//  - `explainedBy` is filled only when the caller supplies it and the copy has none; nothing is invented.
// A patch is returned only for a copy that actually gains something, so an already settled Event plans nothing (`kept`).
// AIR-789 seam: the removed films of an EPG-run watchlist Event are archived (and live-mapped) with source kind `other` (the watchlist has no `outcome`), the same ids a Letterboxd copy would carry. Those copies are eligible only for an
// Event PROVEN to be an EPG occurrence: type `watchlist`, identity `<runId>-watchlist` (or the one `baseline-watchlist`), details with no `outcome` and a numeric `total` (the shape the history mapper and the live adapter give it). The scope says
// which: `{sourceRunId}` (the typed removal handover) settles exactly that run's own Event; `{recent:true}` (the recent-window pass) any proven EPG occurrence, as the legacy window does. No scope sees only `letterboxd` copies, as before.
// The stored source kind is never rewritten (no reclassification, no reimport, no new seq), and `other` is never matched generically.
export function epgOccurrenceOf(state){
 const row=state?.row;
 if(!row||row.type!=='watchlist')return null;
 let details;try{details=JSON.parse(row.details);}catch{return null;}
 if(!details||typeof details!=='object'||Array.isArray(details)||Object.hasOwn(details,'outcome')||!Number.isInteger(details.total))return null;
 if(row.id==='baseline-watchlist')return 'baseline';
 const match=/^(.+)-watchlist$/.exec(String(row.id));
 return match?match[1]:null;
}
const eligibleOf=(state,scope)=>{
 const run=scope?epgOccurrenceOf(state):null;
 const epg=run!==null&&(scope.recent===true||(typeof scope.sourceRunId==='string'&&scope.sourceRunId===run));
 return item=>item.role==='removed'&&(item.source_kind==='letterboxd'||epg&&item.source_kind==='other');
};
function planFills(state,wanted,stamp,explainedBy=null,eligible=null){
 const patches=[];
 for(const ref of state.refs){
  if(!(eligible?eligible(ref):ref.role==='removed'&&ref.source_kind==='letterboxd'))continue;
  const value=wanted(String(ref.source_ref));
  if(value==null)continue;
  const patch={role:ref.role,ord:Number(ref.ord)};
  const effective=ref.rating==null?value:Number(ref.rating);
  if(ref.rating==null)patch.rating=value;
  if(ref.rating_observed_at==null&&stamp&&effective===value)patch.ratingObservedAt=stamp;
  if(ref.explained_by==null&&explainedBy)patch.explainedBy=explainedBy;
  if(patch.rating!=null||patch.ratingObservedAt||patch.explainedBy)patches.push(patch);
 }
 return patches;
}
// Reads the Event, plans, publishes the fills as ONE revision and reads the result back. A publisher `event_identity_conflict` is not swallowed: the same
// Event is re-read and re-planned against its CURRENT ratings (a competing writer may have filled a value or a stamp, which turns this plan into `kept`).
// The conflict stands only if the Event did not change since the plan (a real identity or content conflict); a bounded number of re-reads then ends in contention.
async function applyFills(env,id,wanted,stamp,explainedBy=null,scope=null){
 let state=await readEvent(env,id);
 for(let attempt=0;attempt<3;attempt++){
  if(!state)return {issue:'event_missing'};
  const patches=planFills(state,wanted,stamp,explainedBy,eligibleOf(state,scope));
  if(!patches.length)return {outcome:'kept',state};
  try{
   const result=await publishEvent(env,inputOf(state,patches),{registerLegacyKey:false});
   return {outcome:result.outcome,state:await readEvent(env,id)};
  }catch(error){
   if(error?.code!=='event_identity_conflict')throw error;
   const next=await readEvent(env,id);
   if(!next||revOf(next)===revOf(state))return {issue:'event_identity'};
   state=next;
  }
 }
 throw fault('event_record_contended');
}

// ---- one removal reference ------------------------------------------------------------------------------------------------
// The D1 form of `settleRemovalRefs` for one `(film, eventKey)` obligation. `issue` uses the removal queue's own vocabulary (`event_missing`, `film_not_in_event`,
// `event_unrated`, `event_identity`), so the queue marks the obligation resolved only when `issue` is null: the stored Event lists the film as removed and
// EVERY listed copy (duplicates included) carries a confirmed rating, verified by readback after the write. An unknown identity is `event_missing` and is
// never created or repaired here; the writer retries.
export async function settleRemovalRefD1(env,{eventKey,filmId,rating,observedAt=null,explainedBy=null,sourceRunId=null}){
 const id=String(filmId??''),confirmed=confirmedHalfStar(rating);
 if(!LETTERBOXD_ID.test(id)||confirmed==null)throw fault('removal_ref_invalid');
 await requireD1Route(env);
 const ref=await resolveEventRef(env,eventKey);
 if(ref.status==='pending')return {issue:'event_missing',outcome:null,id:ref.id};
 if(ref.status!=='resolved'||ref.type!=='watchlist')return {issue:'event_identity',outcome:null,id:ref.id??null};
 const state=await readEvent(env,ref.id);
 if(!state)return {issue:'event_missing',outcome:null,id:ref.id};
 const scope=typeof sourceRunId==='string'&&sourceRunId?{sourceRunId}:null,eligible=eligibleOf(state,scope);
 if(!state.refs.some(item=>eligible(item)&&String(item.source_ref)===id))return {issue:'film_not_in_event',outcome:null,id:ref.id};
 const result=await applyFills(env,ref.id,film=>film===id?confirmed:undefined,stampOf(observedAt),explanationOf(explainedBy),scope);
 if(result.issue)return {issue:result.issue,outcome:null,id:ref.id};
 const copies=result.state.refs.filter(item=>eligibleOf(result.state,scope)(item)&&String(item.source_ref)===id);
 if(!copies.length)return {issue:'film_not_in_event',outcome:null,id:ref.id};
 return {issue:copies.every(item=>confirmedHalfStar(item.rating)!=null)?null:'event_unrated',outcome:result.outcome,id:ref.id};
}

// ---- the recent window ----------------------------------------------------------------------------------------------------
// The D1 form of `enrichRecentRemovalRatings`: the newest watchlist Events by the immutable feed order (an indexed read, archive rows included once
// imported), at most `limit`. `ratings` maps a Letterboxd film id to a rating; only confirmed half-stars are used. Each Event is one publication;
// one Event failing never skips the rest, and each failure is counted by kind. Nothing is retried here: a contended or refused Event is reported and the
// next ratings step finds it still unrated.
export async function enrichRecentRemovalRatingsD1(env,ratings,observedAt=null,{limit=RECENT_WINDOW}={}){
 await requireD1Route(env);
 const source=ratings instanceof Map?Object.fromEntries(ratings):ratings||{};
 const confirmed=new Map();
 for(const [id,value] of Object.entries(source)){const rating=confirmedHalfStar(value);if(rating!=null&&LETTERBOXD_ID.test(id))confirmed.set(id,rating);}
 const summary={scanned:0,enriched:0,mutated:0,replayed:0,settled:0,kept:0,conflicts:0,refused:0,contended:0,failed:0};
 if(!confirmed.size)return summary;
 const bound=Math.max(1,Math.min(RECENT_WINDOW,Number.isInteger(limit)?limit:RECENT_WINDOW));
 let ids;
 try{
  const db=env?.DB;
  if(!db)throw unavailable();
  const results=await db.batch([db.prepare(PROBE_SQL).bind(),db.prepare("SELECT id FROM event_record WHERE type='watchlist' ORDER BY sort_key LIMIT ?").bind(bound)]);
  if(eventRecordSchemaVerdict(results?.[0]?.results?.[0])!=='active')throw unavailable();
  ids=(results[1]?.results??[]).map(row=>String(row.id));
 }catch{throw unavailable();}
 const stamp=stampOf(observedAt);
 for(const id of ids){
  summary.scanned++;
  try{
   const state=await readEvent(env,id);
   if(!state)continue;
   // One revision per Event: every rateable removed copy (a film listed twice is filled once per copy) is filled, and missing stamps with it.
   const result=await applyFills(env,id,film=>confirmed.get(film),stamp,null,{recent:true});
   if(result.issue){if(result.issue==='event_identity')summary.conflicts++;continue;}
   if(result.outcome==='kept')summary.kept++;
   else{summary.enriched++;summary[result.outcome]++;}
  }catch(error){
   const kind=REFUSAL[error?.code];
   if(kind==='event_identity')summary.conflicts++;
   else if(kind==='refused')summary.refused++;
   else if(kind==='contended')summary.contended++;
   else summary.failed++;
  }
 }
 return summary;
}

// ---- Discovery replacement ---------------------------------------------------------------------------------------------
// A legacy-shaped Discovery event as a D1 publication input. The phase is the hourly report graph of decision 4: a `report_failed` notice, a
// `provisional` hour report (written without the record because a projector window refused it), a final hour report. Any other Discovery event
// (the `resumed` start, the historical per-chain kinds) has no phase and is create-only: the same body replays, another body under the id is a conflict.
// `details` is the payload as written, without the envelope fields the Event row owns; it is replaced only together with a phase step.
export function discoveryEventOfD1(event){
 if(!event||typeof event!=='object'||Array.isArray(event)||event.type!=='discovery'||typeof event.id!=='string')throw fault('event_invalid_discovery');
 const occurredAt=eventOccurredAt(event.at);
 if(!occurredAt)throw fault('event_invalid_occurred_at');
 const kind=event.kind;
 const phase=kind==='report_failed'?'report_failed':kind==='hour'?(event.provisional===true?'provisional':'final'):null;
 const details={};
 for(const [key,value] of Object.entries(event)){if(['id','type','at','pub'].includes(key)||value===undefined)continue;details[key]=value;}
 return {id:event.id,type:'discovery',occurredAt,phase,details:JSON.parse(JSON.stringify(details)),refs:[],sources:[]};
}
const LEGACY_WORD={published:'written',mutated:'written',replayed:'exists',settled:'exists'};
// Returns {result, outcome, code}: `result` is the word `writeDiscoveryEvent` returns (`written`, `exists`, `failed`); `outcome` is the publisher's own
// (`published`, `mutated`, `replayed`, `settled`); `code` names a refusal. A failure is reported, never thrown, as the legacy writer does.
export async function publishDiscoveryEventD1(env,event){
 let input;
 try{input=discoveryEventOfD1(event);}catch(error){return {result:'failed',outcome:null,code:error.code||'event_invalid_discovery'};}
 try{
  // ADR 0239 decision 6: normal live Discovery admits no new provisional report and never progresses a notice (or nothing) to `provisional`. A
  // provisional input is only compatible with a STORED historical `provisional` (replay) or a later `final` (settled); the shared graph itself is unchanged.
  await requireD1Route(env);
  if(input.phase==='provisional'){
   const stored=await readEvent(env,input.id);
   if(!stored||!['provisional','final'].includes(stored.row.phase))return {result:'failed',outcome:null,code:'discovery_provisional_not_admitted'};
  }
  const published=await publishEvent(env,input);
  return {result:LEGACY_WORD[published.outcome],outcome:published.outcome,code:null};
 }catch(error){return {result:'failed',outcome:null,code:error?.code||'event_record_unavailable'};}
}
