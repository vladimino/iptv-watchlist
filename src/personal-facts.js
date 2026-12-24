// AIR-836 (ADR 0246 node I1). The relational Personal facts: the ONE fact writer, the scan-floor publication, the source observation and lineage writers and the ONE typed reader. OFFLINE and INERT:
// the Worker bundle names this module (AIR-903) and routes through it only while Stage A is open at its flip generation; until that flip the document path is unchanged. The schema it needs lives in the I1+I4 section of migrations/0073_personal_facts_g1_candidate.sql and the
// authority that serves Personal today (`ratings_document` / `ratings_view`) is not read or written here. A schema without the staged objects is the PROVEN inert state: the reader answers `unavailable`
// (`schema_absent`) and the writer refuses; an absent or closed `personal_stage` row does the same.
//
// The ordering is NOT rewritten. The comparator code of `src/letterboxd-facts.js` (`compareObservations`, `diaryReadOrder`, `greater`, `applyObservation`, the rating-history rule of `recordRatingChange`) is loaded
// UNCHANGED and run on a transient in-memory record built from the stored rows; the writer only translates what it decided into one guarded D1 batch. When the Worker activates this module, the loader below is
// the seam a bundle scope replaces with a binding to the same `LetterboxdFacts` global (the same vm-loader pattern as the other dormant aggregate readers).
//
// Contract: docs/reference/integrations/letterboxd-user-facts.md ("Relational Personal facts"), docs/reference/data/d1-schema.md.
import fs from 'node:fs';
import vm from 'node:vm';
import {database} from './film-person-authority.js';
import {PersonalGuardError,documentGuardsCondition,validateGuardStatements,STAGE_OPEN_SQL,STAGE_OPEN_GUARD_SQL,LID_OWNER_GUARD_SQL} from './personal-guards.js';
import {personalTouchStatements} from './personal-updated.js';
export {STAGE_OPEN_SQL};

// The retained comparator, with the two browser-style globals `observation()` needs to hash an observation id (the comparator itself uses neither).
const retained=vm.runInNewContext(fs.readFileSync(new URL('./letterboxd-facts.js',import.meta.url),'utf8')+'\n;LetterboxdFacts',{crypto:globalThis.crypto,TextEncoder});
export const {applyObservation,compareObservations,validValue,observation:observe,SOURCE_RANK}=retained;

export const KINDS=Object.freeze(['rating','watched']);
// A project bound of this seam (not a provider limit, not a product constraint): the largest Film set one read answers. It keeps the answer under 2 x 500 fact rows and the JSON parameter far under the 2 MB string limit;
// larger candidate sets page by keyset (`readPage`) or chunk. The consumer cards raise it with evidence.
export const READ_MAX_FILMS=500;
export const WRITE_ATTEMPTS=5;
export const PAGE_MAX=200;

export class PersonalFactsError extends Error{
 constructor(code,detail,cause){super(detail?code+': '+detail:code);this.name='PersonalFactsError';this.code=code;if(detail!==undefined)this.detail=detail;if(cause){this.cause=cause;}}
}
const refuse=(code,detail,cause)=>new PersonalFactsError(code,detail,cause);

const FILM_ID=/^film:[^\s]{1,190}$/;
const HEX64=/^[0-9a-f]{64}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const CHECK_FAILED=/CHECK constraint failed/i;
const FOREIGN_KEY=/FOREIGN KEY constraint failed/i;
const NO_TABLE=/no such table|no such column/i;
const NAMED_ABORT=/\b(personal_floor_without_fact|personal_history_provenance_immutable|personal_history_holder_needs_ledger|personal_history_append_only)\b/;
const message=error=>String(error?.cause?.message??error?.message??error);

const handle=env=>{const db=database(env);if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw refuse('personal_unavailable','no database binding');return db;};
const run=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));
const nowIso=()=>new Date().toISOString();

// ---- observation <-> row ----
const num=value=>value===null||value===undefined?null:Number(value);
export const rowObservation=(kind,row)=>({value:kind==='watched'?Number(row.value)===1:num(row.value),effectiveOn:row.effective_on??null,observedAt:row.observed_at,source:row.source,sourceRef:row.source_ref??null,observationId:row.observation_id,...(row.ingested_at?{ingestedAt:row.ingested_at}:{})});
const columnValue=(kind,value)=>kind==='watched'?(value?1:0):value;

export function checkObservation(kind,o){
 if(!KINDS.includes(kind))throw refuse('invalid_observation','kind');
 if(!o||typeof o!=='object')throw refuse('invalid_observation','observation');
 if(!validValue(kind,o.value))throw refuse('invalid_observation','value');
 if(typeof o.observedAt!=='string'||!ISO.test(o.observedAt)||Number.isNaN(Date.parse(o.observedAt)))throw refuse('invalid_observation','observedAt');
 if(typeof o.source!=='string'||!Object.hasOwn(SOURCE_RANK,o.source))throw refuse('invalid_observation','source');
 if(typeof o.observationId!=='string'||!HEX64.test(o.observationId))throw refuse('invalid_observation','observationId');
 if(o.sourceRef!=null&&(typeof o.sourceRef!=='string'||!o.sourceRef.length||o.sourceRef.length>200))throw refuse('invalid_observation','sourceRef');
 if(o.ingestedAt!=null&&(o.source!=='letterboxd_diary'||typeof o.ingestedAt!=='string'||!ISO.test(o.ingestedAt)||Number.isNaN(Date.parse(o.ingestedAt))))throw refuse('invalid_observation','ingestedAt');
 if(o.effectiveOn!=null&&(typeof o.effectiveOn!=='string'||!o.effectiveOn.length||o.effectiveOn.length>40))throw refuse('invalid_observation','effectiveOn');
}
const checkFilm=filmId=>{if(typeof filmId!=='string'||!FILM_ID.test(filmId))throw refuse('invalid_film_id');};
const checkSourceKey=sourceKey=>{if(typeof sourceKey!=='string'||sourceKey.length<1||sourceKey.length>200)throw refuse('invalid_source_key');};

// ---- the stage marker ----
// One predicate for readers and writers: the stage is open AND its generation is the generation the flip committed at. A marker that moved since (held, or reopened at another generation) is not served until the
// owner re-establishes parity (fail closed; ADR 0246 decision 5 "open at its flip generation").
// The Stage A marker is still open at the generation the caller read: an assertion for a batch the caller builds itself.
export const stageAOpenStatement=generation=>[STAGE_OPEN_GUARD_SQL,['A',generation]];
// A caller's assertion that the Letterboxd id belongs to exactly this Film, for a fact batch or a link step.
export const lidOwnerStatement=(lid,filmId)=>[LID_OWNER_GUARD_SQL,[String(lid),String(filmId)]];
export function markerState(row){
 if(!row)return {open:false,reason:'stage_not_open',detail:'absent'};
 if(row.state!=='open')return {open:false,reason:'stage_not_open',detail:String(row.state),generation:Number(row.generation)};
 if(row.flip_generation==null||Number(row.generation)!==Number(row.flip_generation))return {open:false,reason:'marker_generation_mismatch',generation:Number(row.generation)};
 return {open:true,generation:Number(row.generation)};
}

// ---- state read (one D1 batch: the fact, the floor and the stage marker of one `(film, kind)`) ----
async function readState(db,filmId,kind,stage){
 let out;
 try{
  out=await db.batch([
   db.prepare('SELECT film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev FROM personal_fact WHERE film_id=? AND kind=?').bind(filmId,kind),
   db.prepare('SELECT film_id,kind,value,observed_at,source,source_ref,source_key,observation_id FROM personal_floor WHERE film_id=? AND kind=?').bind(filmId,kind),
   db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage)]);
 }catch(error){
  if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);
  throw refuse('personal_unavailable','read',error);
 }
 return {fact:out[0].results?.[0]??null,floor:out[1].results?.[0]??null,marker:out[2].results?.[0]??null};
}

// ---- the decision (the retained comparator on a transient record) ----
// `floorMode` is the one exact exception of ADR 0246 decision 3: the floor being published is the INCOMING observation and is decided against the stored fact only (compared with an effective state that
// already contains it, the retained equal-id rule would silently skip it). The floor row itself is replaced only by a newer scan (the retained order), never by an older one.
function plan(kind,incoming,state,floorMode){
 const record={};
 if(state.fact)record[kind]=rowObservation(kind,state.fact);
 if(kind==='rating')record.ratingHistory=[];
 const floorObservation=state.floor?rowObservation(kind,state.floor):null;
 let floorWrite=false;
 if(floorMode){
  if(!floorObservation)floorWrite=true;
  else if(floorObservation.observationId!==incoming.observationId){
   if(compareObservations(incoming,floorObservation)<0)return {write:false,outcome:'older_floor',factChanged:false,floorWrite:false,entry:null};
   floorWrite=true;
  }
 }
 const result=applyObservation(record,kind,incoming,{floor:floorMode?null:floorObservation});
 const factChanged=result.outcome==='new'||result.outcome==='replaces';
 const entry=factChanged&&kind==='rating'?(record.ratingHistory[0]??null):null;
 return {write:factChanged||floorWrite,outcome:result.outcome,tie:result.tie===true,factChanged,floorWrite,entry};
}

function guardStatement({stage,marker,state,kind,filmId,floorMode}){
 const factCondition=state.fact?'EXISTS (SELECT 1 FROM personal_fact WHERE film_id=? AND kind=? AND rev=?)':'NOT EXISTS (SELECT 1 FROM personal_fact WHERE film_id=? AND kind=?)';
 const floorCondition=state.floor?'EXISTS (SELECT 1 FROM personal_floor WHERE film_id=? AND kind=? AND observation_id=?)':'NOT EXISTS (SELECT 1 FROM personal_floor WHERE film_id=? AND kind=?)';
 const params=[stage,marker.generation,filmId,kind,...(state.fact?[Number(state.fact.rev)]:[]),filmId,kind,...(state.floor?[state.floor.observation_id]:[])];
 return ['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+' AND '+factCondition+' AND '+floorCondition+' THEN 1 ELSE 0 END WHERE id=1',params];
}
// Extra guards are the carrier of the cross-stage guards ported by AIR-840 (`src/personal-guards.js`: the reservation
// effectGuard, the admission assertions, the sync epoch, the executor and producer fences, in their exact legacy shapes).
// Internal code only, never request input; only those exact shapes are accepted here.
function extraGuards(list){
 try{return validateGuardStatements(list);}
 catch(error){if(error instanceof PersonalGuardError)throw refuse('invalid_guard',error.detail);throw error;}
}

const HISTORY_SQL='INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id) '
 +"SELECT ?||'|a|'||?||'|'||n,?,?,?,n,?,?,?,?,?,?,?,?,?,?,? FROM (SELECT COUNT(*) AS n FROM personal_rating_history WHERE origin_film_id=? AND entry_kind<>'rolled_back' AND observation_id=?)";
export const historyStatement=(filmId,entry,recordedAt)=>[HISTORY_SQL,[filmId,entry.observationId,filmId,filmId,entry.kind,recordedAt,entry.value,entry.observedAt,entry.source,entry.sourceRef??null,entry.observationId,entry.previous?1:0,entry.previous?entry.previous.value:null,entry.previous?.observedAt??null,entry.previous?.source??null,entry.previous?.observationId??null,filmId,entry.observationId]];
// AIR-915 / ADR 0246 G5: live writers no longer bump the legacy generation. The statement remains only for an explicit `compatBump:true` opt-in (tests of the retired path). G3 cutover packages still carry their one-time flip bump.
const COMPAT_BUMP_SQL="UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open'";

function batch({stage,marker,state,kind,filmId,incoming,sourceKey,decision,floorMode,now,guards,compatBump,companions}){
 const at=now();
 const statements=[guardStatement({stage,marker,state,kind,filmId,floorMode}),...documentGuardsCondition(guards),...guards];
 const value=columnValue(kind,incoming.value);
 if(decision.factChanged){
  if(state.fact)statements.push(['UPDATE personal_fact SET value=?,observed_at=?,source=?,source_ref=?,source_key=?,ingested_at=?,observation_id=?,effective_on=?,rev=rev+1,updated_at=? WHERE film_id=? AND kind=? AND rev=?',
   [value,incoming.observedAt,incoming.source,incoming.sourceRef??null,sourceKey,incoming.ingestedAt??null,incoming.observationId,incoming.effectiveOn??null,at,filmId,kind,Number(state.fact.rev)]]);
  else statements.push(['INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?)',
   [filmId,kind,value,incoming.observedAt,incoming.source,incoming.sourceRef??null,sourceKey,incoming.ingestedAt??null,incoming.observationId,incoming.effectiveOn??null,at]]);
  if(decision.entry)statements.push(historyStatement(filmId,decision.entry,at));
 }
 if(decision.floorWrite)statements.push(['INSERT INTO personal_floor (film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id,kind) DO UPDATE SET value=excluded.value,observed_at=excluded.observed_at,source=excluded.source,source_ref=excluded.source_ref,source_key=excluded.source_key,observation_id=excluded.observation_id,updated_at=excluded.updated_at',
  [filmId,kind,value,incoming.observedAt,incoming.source,incoming.sourceRef??null,sourceKey,incoming.observationId,at]]);
 if(compatBump)statements.push([COMPAT_BUMP_SQL,[]]);
 // ADR 0285 decision 4: effects a caller owns (not assertions; the guard list is not reused) ride in the same batch as the fact, only when the fact row itself changes.
 if(decision.factChanged)statements.push(...companions);
 return statements;
}

// The shared loop: read, decide with the retained comparator, commit ONE guarded batch, and on a refused guard (a concurrent writer or a moved floor) decide again on the new effective state, at most
// WRITE_ATTEMPTS times (today's five CAS attempts). The stage marker generation read first is PINNED for the whole loop: a
// retry may re-decide the fact against a moved row or floor, but a marker that has moved to another generation is a new
// authority admission the caller never made, so it refuses (`marker_generation_moved`) instead of silently re-admitting the
// write at the new generation; row/floor contention within the pinned generation retries as before. A batch whose answer was lost is re-read: when the decision is then "the same observation is already effective", the write landed and the result is a replay.
async function apply(env,{filmId,kind,observation,sourceKey,stage='A',now=nowIso,guards,compatBump=false,attempts=WRITE_ATTEMPTS,companions=[]},floorMode){
 checkFilm(filmId);checkSourceKey(sourceKey);checkObservation(kind,observation);
 const db=handle(env);
 const extra=extraGuards(guards);
 let ambiguous=null,pinnedGeneration=null;
 for(let attempt=0;attempt<attempts;attempt++){
  const state=await readState(db,filmId,kind,stage);
  const marker=markerState(state.marker);
  if(!marker.open)throw refuse(marker.reason,marker.detail);
  if(pinnedGeneration===null)pinnedGeneration=marker.generation;
  else if(marker.generation!==pinnedGeneration)throw refuse('marker_generation_moved',String(pinnedGeneration)+'->'+String(marker.generation));
  const decision=plan(kind,observation,state,floorMode);
  if(!decision.write){
   const replay=ambiguous!==null&&(decision.outcome==='unchanged'||decision.outcome==='older');
   return {outcome:decision.outcome,written:false,...(replay?{replay:true}:{}),rev:state.fact?Number(state.fact.rev):null};
  }
  // AIR-1035: only a changed value is a change for «Недавно изменялись». A bulk export never is; a films-list scan only when it replaces a stored value, never on a first observation
  // (a first scan or baseline carries the whole library at once).
  const bulk=observation.source==='letterboxd_export'||(observation.source==='letterboxd_films_list'&&!state.fact);
  const touch=decision.factChanged&&!bulk&&(!state.fact||state.fact.value!==columnValue(kind,observation.value))?await personalTouchStatements(db,filmId,now()):[];
  try{
   await run(db,batch({stage,marker,state,kind,filmId,incoming:observation,sourceKey,decision,floorMode,now,guards:extra,compatBump,companions:[...companions,...touch]}));
  }catch(error){
   const text=message(error);
   if(FOREIGN_KEY.test(text))throw refuse('film_unknown',filmId,error);
   const named=NAMED_ABORT.exec(text);
   if(named)throw refuse(named[1],undefined,error);
   if(CHECK_FAILED.test(text)){ambiguous=null;continue;}
   ambiguous=error;continue;
  }
  return {outcome:decision.outcome,written:true,fact:decision.factChanged,floor:decision.floorWrite,history:decision.entry?decision.entry.kind:null,rev:(state.fact?Number(state.fact.rev):0)+(decision.factChanged?1:0)};
 }
 if(ambiguous)throw refuse('personal_unavailable','write',ambiguous);
 throw refuse('write_contention');
}

// The one fact writer: decides `observation` against the EFFECTIVE state (the greater of the stored fact and the floor).
export const writeObservation=(env,options)=>apply(env,options,false);
// Floor publication: one batch, guarded by the fact rev and the floor observation id, applies the floor to the fact (with history when greater) and upserts the floor row.
export const publishFloor=(env,options)=>apply(env,options,true);
// A carry of an existing floor is the same call: `unchanged` when the fact already materializes it, and a repair of a floor-only state otherwise (absence from a scan loses nothing).
export async function carryFloor(env,{filmId,kind,stage='A',now,guards,compatBump}){
 checkFilm(filmId);
 const db=handle(env);
 const state=await readState(db,filmId,kind,stage);
 if(!state.floor)return {outcome:'no_floor',written:false};
 return publishFloor(env,{filmId,kind,observation:rowObservation(kind,state.floor),sourceKey:state.floor.source_key,stage,now,guards,compatBump});
}

// ---- the set-based form of the one fact writer (AIR-1078, ADR 0292 section 3) ----
// The same comparator (`plan`) decides every observation; only the reads and writes are set-based: the states of many Films are read in three statements and the decided rows
// are written in at most four, whatever their number. The caller commits the statements in ONE batch together with its own progress, so both land or neither does.
const BULK_FACT_SQL='SELECT film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev FROM personal_fact WHERE film_id IN (SELECT value FROM json_each(?))';
const BULK_FLOOR_SQL='SELECT film_id,kind,value,observed_at,source,source_ref,source_key,observation_id FROM personal_floor WHERE film_id IN (SELECT value FROM json_each(?))';
const stateKey=(filmId,kind)=>filmId+'\u0000'+kind;
export async function readFactStates(env,filmIds,{stage='A'}={}){
 const db=handle(env),ids=JSON.stringify([...new Set(filmIds)]);
 let out;
 try{out=await db.batch([db.prepare(BULK_FACT_SQL).bind(ids),db.prepare(BULK_FLOOR_SQL).bind(ids),db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage)]);}
 catch(error){if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);throw refuse('personal_unavailable','read',error);}
 const marker=markerState(out[2].results?.[0]??null);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 const by=rows=>new Map((rows||[]).map(row=>[stateKey(row.film_id,row.kind),row]));
 return {stage,marker,facts:by(out[0].results),floors:by(out[1].results)};
}
// `items` are {filmId,kind,observation,sourceKey}, at most one per (filmId,kind). Answers the statements of the write and the number of facts it changes.
export function bulkFactStatements(states,items,{now=nowIso}={}){
 const at=now(),seen=new Set(),guards=[],inserts=[],updates=[],histories=[];
 for(const {filmId,kind,observation,sourceKey} of items){
  checkFilm(filmId);checkSourceKey(sourceKey);checkObservation(kind,observation);
  const key=stateKey(filmId,kind);
  if(seen.has(key))throw refuse('invalid_observation','duplicate film and kind');
  seen.add(key);
  const fact=states.facts.get(key)??null,floor=states.floors.get(key)??null;
  const decision=plan(kind,observation,{fact,floor},false);
  if(!decision.factChanged)continue;
  guards.push({f:filmId,k:kind,rev:fact?Number(fact.rev):0,floor:floor?floor.observation_id:null});
  const row={f:filmId,k:kind,v:columnValue(kind,observation.value),at:observation.observedAt,s:observation.source,ref:observation.sourceRef??null,key:sourceKey,id:observation.observationId,on:observation.effectiveOn??null};
  (fact?updates:inserts).push(fact?{...row,rev:Number(fact.rev)}:row);
  const entry=decision.entry;
  if(entry)histories.push({f:filmId,kind:entry.kind,v:entry.value,at:entry.observedAt,s:entry.source,ref:entry.sourceRef??null,id:entry.observationId,pp:entry.previous?1:0,pv:entry.previous?entry.previous.value:null,pat:entry.previous?.observedAt??null,ps:entry.previous?.source??null,pid:entry.previous?.observationId??null});
 }
 if(!guards.length)return {statements:[],written:0};
 const j=name=>"json_extract(j.value,'$."+name+"')";
 const statements=[["UPDATE personal_guard SET ok=CASE WHEN "+STAGE_OPEN_SQL+" AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE COALESCE((SELECT rev FROM personal_fact WHERE film_id="+j('f')+" AND kind="+j('k')+"),0)<>"+j('rev')
  +" OR (SELECT observation_id FROM personal_floor WHERE film_id="+j('f')+" AND kind="+j('k')+") IS NOT "+j('floor')+") THEN 1 ELSE 0 END WHERE id=1",[states.stage,states.marker.generation,JSON.stringify(guards)]]];
 if(inserts.length)statements.push(['INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) SELECT '+[j('f'),j('k'),j('v'),j('at'),j('s'),j('ref'),j('key'),'NULL',j('id'),j('on'),'1','?'].join(',')+' FROM json_each(?) j',[at,JSON.stringify(inserts)]]);
 if(updates.length)statements.push(['UPDATE personal_fact SET value='+j('v')+',observed_at='+j('at')+',source='+j('s')+',source_ref='+j('ref')+',source_key='+j('key')+',ingested_at=NULL,observation_id='+j('id')+',effective_on='+j('on')+',rev=personal_fact.rev+1,updated_at=? FROM json_each(?) j WHERE personal_fact.film_id='+j('f')+' AND personal_fact.kind='+j('k')+' AND personal_fact.rev='+j('rev'),[at,JSON.stringify(updates)]]);
 if(histories.length){
  const n="(SELECT COUNT(*) FROM personal_rating_history h WHERE h.origin_film_id="+j('f')+" AND h.entry_kind<>'rolled_back' AND h.observation_id="+j('id')+")";
  statements.push(['INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id) SELECT '
   +[j('f')+"||'|a|'||"+j('id')+"||'|'||"+n,j('f'),j('f'),j('kind'),n,'?',j('v'),j('at'),j('s'),j('ref'),j('id'),j('pp'),j('pv'),j('pat'),j('ps'),j('pid')].join(',')+' FROM json_each(?) j',[at,JSON.stringify(histories)]]);
 }
 return {statements,written:guards.length};
}

// The baseline parity checker of ADR 0246 decision 3: the floor rows whose fact is missing or older. Keyset-paged over the floor primary key; must be zero before the Stage A flip.
export async function floorParity(env,{after=null,limit=500}={}){
 const db=handle(env);
 const size=Math.max(1,Math.min(Number(limit)||500,1000));
 const [filmAfter,kindAfter]=after?after.split('\u0000'):['',''];
 const rows=(await db.prepare('SELECT g.film_id,g.kind,g.value AS g_value,g.observed_at AS g_observed_at,g.source AS g_source,g.source_ref AS g_source_ref,g.observation_id AS g_observation_id,f.film_id AS f_film,f.value AS f_value,f.observed_at AS f_observed_at,f.source AS f_source,f.source_ref AS f_source_ref,f.observation_id AS f_observation_id,f.ingested_at AS f_ingested_at,f.effective_on AS f_effective_on '
  +'FROM personal_floor g LEFT JOIN personal_fact f ON f.film_id=g.film_id AND f.kind=g.kind WHERE (g.film_id>? OR (g.film_id=? AND g.kind>?)) ORDER BY g.film_id,g.kind LIMIT ?').bind(filmAfter,filmAfter,kindAfter,size).all()).results||[];
 let missing=0,older=0;
 const bad=[];
 for(const row of rows){
  if(row.f_film==null){missing++;bad.push({filmId:row.film_id,kind:row.kind,problem:'missing'});continue;}
  const floor=rowObservation(row.kind,{value:row.g_value,observed_at:row.g_observed_at,source:row.g_source,source_ref:row.g_source_ref,observation_id:row.g_observation_id});
  const fact=rowObservation(row.kind,{value:row.f_value,observed_at:row.f_observed_at,source:row.f_source,source_ref:row.f_source_ref,observation_id:row.f_observation_id,ingested_at:row.f_ingested_at,effective_on:row.f_effective_on});
  if(compareObservations(fact,floor)<0){older++;bad.push({filmId:row.film_id,kind:row.kind,problem:'older'});}
 }
 const last=rows.at(-1);
 return {checked:rows.length,missing,older,bad,next:rows.length===size&&last?last.film_id+'\u0000'+last.kind:null};
}

// ---- history import (the occurrence identity makes a re-import idempotent) ----
// Legacy entries of one record, in stored order, become rows whose identity is (origin, kind a|r, observation id, occurrence), exactly the identity `ratingHistoryIdentities` of the retained code derives.
export function planHistoryImport(filmId,entries){
 checkFilm(filmId);
 if(!Array.isArray(entries)||entries.length>2000)throw refuse('invalid_history');
 const seen=new Map();
 return entries.map(entry=>{
  if(!entry||!['first_observed','changed','rolled_back'].includes(entry.kind)||typeof entry.observationId!=='string'||!HEX64.test(entry.observationId)||typeof entry.observedAt!=='string'||!ISO.test(entry.observedAt)||!Object.hasOwn(SOURCE_RANK,entry.source)||typeof entry.recordedAt!=='string'||!ISO.test(entry.recordedAt))throw refuse('invalid_history','entry');
  if(!validValue('rating',entry.value))throw refuse('invalid_history','value');
  const family=entry.kind==='rolled_back'?'r':'a',key=family+'|'+entry.observationId,occurrence=seen.get(key)||0;
  seen.set(key,occurrence+1);
  const previous=entry.previous?{value:entry.previous.value,observedAt:entry.previous.observedAt,source:entry.previous.source,observationId:entry.previous.observationId}:null;
  if(entry.kind==='first_observed'&&previous)throw refuse('invalid_history','first_observed with previous');
  if(entry.kind!=='first_observed'&&!previous)throw refuse('invalid_history','previous');
  if(previous&&(!validValue('rating',previous.value)||!ISO.test(previous.observedAt)||!Object.hasOwn(SOURCE_RANK,previous.source)||!HEX64.test(previous.observationId)))throw refuse('invalid_history','previous');
  return {eventId:filmId+'|'+key+'|'+occurrence,filmId,kind:entry.kind,occurrence,recordedAt:entry.recordedAt,value:entry.value,observedAt:entry.observedAt,source:entry.source,sourceRef:entry.sourceRef??null,observationId:entry.observationId,previous};
 });
}
export async function importRatingHistory(env,{filmId,entries,stage='A',guards}){
 const rows=planHistoryImport(filmId,entries);
 const extra=extraGuards(guards);
 const db=handle(env);
 const state=await readState(db,filmId,'rating',stage);
 const marker=markerState(state.marker);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 const statements=[['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+' THEN 1 ELSE 0 END WHERE id=1',[stage,marker.generation]],...documentGuardsCondition(extra),...extra,
  ...rows.map(row=>['INSERT OR IGNORE INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [row.eventId,filmId,filmId,row.kind,row.occurrence,row.recordedAt,row.value,row.observedAt,row.source,row.sourceRef,row.observationId,row.previous?1:0,row.previous?row.previous.value:null,row.previous?.observedAt??null,row.previous?.source??null,row.previous?.observationId??null]])];
 try{await run(db,statements);}catch(error){
  if(FOREIGN_KEY.test(message(error)))throw refuse('film_unknown',filmId,error);
  if(CHECK_FAILED.test(message(error)))throw refuse('write_contention');
  throw refuse('personal_unavailable','write',error);
 }
 return {planned:rows.length};
}

// ---- source observations (evidence of an unattributed observation) and lineage ----
const SCHEMES=['letterboxd','tmdb'];
// `guards` are the caller's lease assertions; they commit in the batch of the write. An observation that is read again while it is still open keeps its row and takes the later reading time: a rating changed
// A, B, A shows A last, and the comparator can only tell that from `ingested_at`.
export async function recordSourceObservation(env,{sourceKey,kind,observation,claim,manifestId=null,now=nowIso,guards}){
 checkSourceKey(sourceKey);checkObservation(kind,observation);
 if(!claim||!SCHEMES.includes(claim.scheme)||typeof claim.value!=='string'||!claim.value.length||claim.value.length>100)throw refuse('invalid_claim');
 const db=handle(env);
 const before=await db.prepare('SELECT status FROM personal_source_observation WHERE source_key=? AND kind=? AND observation_id=?').bind(sourceKey,kind,observation.observationId).first();
 const extra=extraGuards(guards),fenced=[...documentGuardsCondition(extra),...extra];
 const write=async statement=>{
  try{await run(db,[...fenced,statement]);}
  catch(error){if(CHECK_FAILED.test(message(error))&&fenced.length)throw refuse('write_contention');throw refuse('personal_unavailable','write',error);}
 };
 if(before){
  if(observation.ingestedAt&&['pending','conflict'].includes(before.status))await write(["UPDATE personal_source_observation SET ingested_at=? WHERE source_key=? AND kind=? AND observation_id=? AND status IN ('pending','conflict') AND (ingested_at IS NULL OR ingested_at<?)",[observation.ingestedAt,sourceKey,kind,observation.observationId,observation.ingestedAt]]);
  return {outcome:'duplicate',status:before.status,written:false};
 }
 await write(['INSERT OR IGNORE INTO personal_source_observation (source_key,kind,observation_id,claimed_scheme,claimed_value,status,reason,film_id,manifest_id,value,observed_at,source,source_ref,ingested_at,recorded_at) VALUES (?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,?,?)',
  [sourceKey,kind,observation.observationId,claim.scheme,claim.value,'pending',manifestId,columnValue(kind,observation.value),observation.observedAt,observation.source,observation.sourceRef??null,observation.ingestedAt??null,now()]]);
 return {outcome:'recorded',status:'pending',written:true};
}
// The open Diary observations whose Letterboxd id now has exactly one claim, a trusted and uncontested one: what an admission outcome made attributable. Every open row of at most 20 films, the film with the
// oldest row first, so a film is never split between two calls; an indexed read of the open rows only.
const ATTRIBUTABLE_SQL="WITH due AS (SELECT o.source_key,o.kind,o.observation_id,o.claimed_value,o.status,o.value,o.observed_at,o.source,o.source_ref,o.ingested_at FROM personal_source_observation o"
 +" WHERE o.claimed_scheme='letterboxd' AND o.status IN ('pending','conflict') AND o.source='letterboxd_diary'"
 +" AND EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='letterboxd' AND e.value=o.claimed_value AND e.trusted=1 AND e.conflicting=0)"
 +" AND (SELECT COUNT(*) FROM film_external_id e WHERE e.scheme='letterboxd' AND e.value=o.claimed_value)=1)"
 +" SELECT * FROM due WHERE claimed_value IN (SELECT claimed_value FROM due GROUP BY claimed_value ORDER BY MIN(observed_at),claimed_value LIMIT 20) ORDER BY observed_at,claimed_value,kind DESC,observation_id";
export async function attributableDiaryObservations(env){return (await handle(env).prepare(ATTRIBUTABLE_SQL).bind().all()).results||[];}
// A status change of one open observation, compare-and-swap on the status that was read. `attributed` needs the Film; `conflict` and `excluded` need a reason. It records EVIDENCE only: a fact is written by the fact writer.
// `guards` commit in the batch of the change: one that no longer holds is `write_contention` and the observation stays open.
export async function settleSourceObservation(env,{sourceKey,kind,observationId,from='pending',status,filmId=null,reason=null,guards}){
 if(!['pending','conflict','attributed','duplicate','excluded'].includes(status)||!['pending','conflict'].includes(from))throw refuse('invalid_status');
 if(status==='attributed')checkFilm(filmId);else if(filmId!==null)throw refuse('invalid_status','film only for attributed');
 if((status==='conflict'||status==='excluded')&&(typeof reason!=='string'||!reason.length||reason.length>200))throw refuse('invalid_status','reason');
 const db=handle(env),extra=extraGuards(guards),fenced=[...documentGuardsCondition(extra),...extra];
 let out;
 try{
  out=await run(db,[...fenced,['UPDATE personal_source_observation SET status=?,film_id=?,reason=? WHERE source_key=? AND kind=? AND observation_id=? AND status=?',[status,status==='attributed'?filmId:null,reason,sourceKey,kind,observationId,from]],['SELECT changes() AS n',[]]]);
 }catch(error){
  if(FOREIGN_KEY.test(message(error)))throw refuse('film_unknown',String(filmId),error);
  if(fenced.length&&CHECK_FAILED.test(message(error)))throw refuse('write_contention');
  throw refuse('personal_unavailable','write',error);
 }
 if(Number(out.at(-1)?.results?.[0]?.n)!==1)throw refuse('observation_moved');
 return {status,written:true};
}
export async function recordLineage(env,{legacyKey,filmId,manifestId=null,now=nowIso}){
 checkFilm(filmId);
 if(typeof legacyKey!=='string'||!/^(tmdb-[1-9]\d{0,11}|lb-[A-Za-z0-9_-]{1,80})$/.test(legacyKey))throw refuse('invalid_lineage');
 const db=handle(env);
 const existing=await db.prepare('SELECT film_id FROM personal_lineage WHERE legacy_key=?').bind(legacyKey).first();
 if(existing){if(existing.film_id===filmId)return {outcome:'unchanged',written:false};throw refuse('lineage_conflict',existing.film_id);}
 try{await db.prepare('INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES (?,?,?,?)').bind(legacyKey,filmId,manifestId,now()).run();}
 catch(error){if(FOREIGN_KEY.test(message(error)))throw refuse('film_unknown',filmId,error);throw refuse('personal_unavailable','write',error);}
 return {outcome:'recorded',written:true};
}
export async function lineageOf(env,legacyKeys){
 if(!Array.isArray(legacyKeys)||legacyKeys.length>READ_MAX_FILMS)throw refuse('batch_too_large');
 if(!legacyKeys.length)return {};
 const rows=(await handle(env).prepare('SELECT legacy_key,film_id FROM personal_lineage WHERE legacy_key IN (SELECT value FROM json_each(?))').bind(JSON.stringify([...new Set(legacyKeys)])).all()).results||[];
 return Object.fromEntries(rows.map(row=>[row.legacy_key,row.film_id]));
}

// ---- the typed reader (ADR 0246 decision 5) ----
// `watched` and `rating` are typed objects, deliberately not raw booleans: a missing fact must never be a truthy or falsy JavaScript value, so "unknown" cannot be mistaken for "not watched" or for "new".
// Coverage is NEVER inferred from the absence of a row: `complete` needs the Stage A marker open at its flip generation AND no open (pending or conflict) source observation that names a verified external id of
// the Film; an open `conflict` is `conflict`, an open `pending` is `partial` (`open_source_observation`); a stage that is not open, a generation mismatch or an absent schema is `unavailable` (typed reason) and the
// fact rows are then NOT exposed (one authority at a time). History (Diary viewings) is `history_migration_pending` until the Diary stage is open at its flip generation.
const UNKNOWN_WATCHED=Object.freeze({state:'unknown'});
const UNKNOWN_RATING=Object.freeze({state:'unknown'});
export function deriveFilm(filmId,facts,coverage,history){
 const watchedRow=facts.watched??null,ratingRow=facts.rating??null;
 const watched=watchedRow?{state:'known',value:Number(watchedRow.value)===1}:UNKNOWN_WATCHED;
 const rating=ratingRow?(ratingRow.value===null?{state:'none'}:{state:'known',value:Number(ratingRow.value)}):UNKNOWN_RATING;
 // Presentation only: a verified watched=true or a known non-null rating. A rating never produces watched=true, and an explicit false with a rating keeps both.
 const consumed=watched.state==='known'&&watched.value===true||rating.state==='known';
 return {filmId,watched,rating,consumed,firstWatchCandidate:coverage.state==='complete'&&!consumed,coverage,history};
}
const unavailable=(filmId,reason,history)=>deriveFilm(filmId,{},{state:'unavailable',reason},history);

const READ_FACTS='SELECT film_id,kind,value,observed_at,source,observation_id,rev FROM personal_fact WHERE film_id IN (SELECT value FROM json_each(?))';
const READ_OPEN="SELECT e.film_id AS film_id,MAX(CASE o.status WHEN 'conflict' THEN 2 ELSE 1 END) AS level FROM film_external_id e JOIN personal_source_observation o ON o.claimed_scheme=e.scheme AND o.claimed_value=e.value AND o.status IN ('pending','conflict') WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.trusted=1 AND e.conflicting=0 GROUP BY e.film_id";
const READ_MARKERS="SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage IN ('A','B')";

export async function readFilms(env,filmIds,{max=READ_MAX_FILMS}={}){
 if(!Array.isArray(filmIds))throw refuse('invalid_film_id');
 const ids=[...new Set(filmIds)];
 if(ids.length>max)throw refuse('batch_too_large',String(ids.length));
 for(const id of ids)checkFilm(id);
 if(!ids.length)return [];
 const db=handle(env);
 const json=JSON.stringify(ids);
 let out;
 try{
  out=await db.batch([db.prepare(READ_MARKERS).bind(),db.prepare(READ_FACTS).bind(json),db.prepare(READ_OPEN).bind(json)]);
 }catch(error){
  if(NO_TABLE.test(message(error))){const history={state:'partial',reason:'history_migration_pending'};return ids.map(id=>unavailable(id,'schema_absent',history));}
  throw refuse('personal_unavailable','read',error);
 }
 const markers=Object.fromEntries((out[0].results||[]).map(row=>[row.stage,row]));
 const a=markerState(markers.A),b=markerState(markers.B);
 const history=b.open?{state:'complete'}:{state:'partial',reason:'history_migration_pending'};
 if(!a.open)return ids.map(id=>unavailable(id,a.reason,history));
 const byFilm=new Map(ids.map(id=>[id,{}]));
 for(const row of out[1].results||[])byFilm.get(row.film_id)[row.kind]=row;
 const open=new Map((out[2].results||[]).map(row=>[row.film_id,Number(row.level)]));
 return ids.map(id=>{
  const level=open.get(id)||0;
  const coverage=level>=2?{state:'conflict',reason:'source_conflict'}:level===1?{state:'partial',reason:'open_source_observation'}:{state:'complete'};
  return deriveFilm(id,byFilm.get(id),coverage,history);
 });
}
export async function readFilm(env,filmId){return (await readFilms(env,[filmId]))[0];}
// Keyset page over the Films that have a fact: the primary key order, no offset, no whole-collection read.
export async function readPage(env,{after=null,limit=100}={}){
 const size=Math.max(1,Math.min(Number(limit)||100,PAGE_MAX));
 if(after!==null)checkFilm(after);
 const db=handle(env);
 let rows;
 try{rows=(await db.prepare('SELECT DISTINCT film_id FROM personal_fact WHERE film_id>? ORDER BY film_id LIMIT ?').bind(after??'',size).all()).results||[];}
 catch(error){
  if(NO_TABLE.test(message(error)))return {films:[],next:null,unavailable:'schema_absent'};
  throw refuse('personal_unavailable','read',error);
 }
 const ids=rows.map(row=>row.film_id);
 return {films:ids.length?await readFilms(env,ids):[],next:ids.length===size?ids.at(-1):null};
}
