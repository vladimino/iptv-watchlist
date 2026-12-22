// AIR-996 (ADR 0246 decisions 5 and 6, ADR 0216 decision 6a). The rating events and the current rating of ONE canonical Film for the multi-alias history, from the indexed relational rows
// (`personal_rating_history` and `personal_fact` by `film_id`). The frozen documents (`links.json`, `films/<factKey>.json`) and `ratings_view` stopped moving at the Stage A flip, so a rating written after it exists only here.
//
// One authority at a time, named by the Stage A marker of the same statement: no recorded flip answers `legacy` (the caller keeps the document evidence); open at the flip generation answers `open`; a recorded flip that
// is held or moved is typed `unavailable` and never falls back to the documents.
//
// ONE statement captures the markers, the fact rows, the open-observation level and the history rows; `after()` runs it again and the read stands only when nothing moved. The facts and the coverage come from the one
// typed derivation of `personal-aggregate.js`. The ratings authority row is part of the capture because the Diary source of the same history is gated by it: a move between the reads is caught by this fence.
// Contract: docs/reference/api/film-history.md.
import {PERSONAL_AGGREGATE_SQL,personalReadFromRow} from './personal-aggregate.js';
import {sha256Hex} from './sha256-sync.js';

// More rows than this for one Film is a typed refusal, never a shortened history. The rows leave D1 as one JSON text and a D1 value is limited to 2 MB; a row is below 1.5 KB at its schema bounds.
export const PERSONAL_HISTORY_MAX=1000;
const COLUMNS='origin_film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id';
export const PERSONAL_RATING_HISTORY_SQL=PERSONAL_AGGREGATE_SQL
 +",(SELECT json_group_array(json_array(n,mode,cutover,generation)) FROM (SELECT COUNT(*) AS n,MAX(mode) AS mode,MAX(cutover) AS cutover,MAX(generation) AS generation FROM ratings_domain_authority WHERE id=1)) AS ratings"
 +',(SELECT json_group_array(json_array('+COLUMNS+')) FROM (SELECT '+COLUMNS+' FROM personal_rating_history WHERE film_id=? ORDER BY recorded_at,event_id LIMIT ?)) AS history';
// Only the absence of the marker table itself means that no flip can be recorded. Any other schema difference is a failed read, never a reason to serve the frozen documents.
const NO_MARKER=/no such table: (?:main\.)?personal_stage\b/i;
const parse=value=>typeof value==='string'?JSON.parse(value):value;
const digestOf=value=>'sha256:'+sha256Hex(JSON.stringify(value));
const overBudget=error=>error?.code==='budget_exceeded'||error?.cause?.code==='budget_exceeded';

function entryOf(row){
 const [origin,kind,occurrence,recordedAt,value,observedAt,source,sourceRef,observationId,prevPresent,prevValue,prevObservedAt,prevSource,prevObservationId]=row;
 return {origin,entry:{kind,occurrence:Number(occurrence),recordedAt,value,observedAt,source,sourceRef,observationId,
  previous:Number(prevPresent)===1?{value:prevValue,observedAt:prevObservedAt,source:prevSource,observationId:prevObservationId}:null}};
}
// The records the history assembles, one per origin Film: an event keeps the Film it was recorded for in its identity, so a later reassignment never renames it. The current rating stays with the origin that holds its
// observation, or with the Film itself when no history row names it.
function factsOf(filmId,fact,entries){
 const byOrigin=new Map();
 const record=origin=>{if(!byOrigin.has(origin))byOrigin.set(origin,{filmId,factKey:origin,aliases:[filmId],record:{rating:null,ratingHistory:[]}});return byOrigin.get(origin).record;};
 for(const {origin,entry} of entries)record(origin).ratingHistory.push(entry);
 if(fact){
  const holder=entries.findLast(({entry})=>entry.kind!=='rolled_back'&&entry.observationId===fact.observation_id);
  record(holder?.origin??filmId).rating={value:fact.value,observedAt:fact.observed_at,source:fact.source,sourceRef:fact.source_ref,observationId:fact.observation_id};
 }
 return [...byOrigin.values()].sort((a,b)=>a.factKey<b.factKey?-1:1);
}

// `db` is the counted binding of the request. -> {state:'legacy'} | {state:'unavailable',reason} | {state:'open',coverage:{status,reason?,token},facts,after}. A budget refusal is thrown as it is; every other failure is typed.
export async function readPersonalRatingHistory(db,filmId){
 const capture=async()=>{
  const found=(await db.prepare(PERSONAL_RATING_HISTORY_SQL).bind(filmId,filmId,filmId,PERSONAL_HISTORY_MAX+1).all()).results||[];
  if(found.length!==1)throw new Error('personal_history_malformed');
  const row=found[0],marker=parse(row.markerA);
  if(!marker||marker.flipGeneration==null)return {legacy:true};
  const {read,tokenMaterial}=personalReadFromRow(filmId,row),history=parse(row.history);
  return {read,facts:tokenMaterial.facts,history,material:{...tokenMaterial,ratings:parse(row.ratings),history}};
 };
 let first;
 try{first=await capture();}
 catch(error){
  if(overBudget(error))throw error;
  return NO_MARKER.test(String(error?.cause?.message??error?.message??error))?{state:'legacy'}:{state:'unavailable',reason:'personal_unavailable'};
 }
 if(first.legacy)return {state:'legacy'};
 if(first.read.coverage.state==='unavailable')return {state:'unavailable',reason:first.read.coverage.reason};
 if(first.history.length>PERSONAL_HISTORY_MAX)return {state:'unavailable',reason:'history_source_over_cap'};
 const token=digestOf(first.material);
 const rating=first.facts.find(item=>item[0]==='rating');
 const fact=rating?{value:rating[1],observed_at:rating[2],source:rating[3],source_ref:rating[4],observation_id:rating[5]}:null;
 return {state:'open',coverage:{status:first.read.coverage.state==='complete'?'complete':'incomplete',...(first.read.coverage.reason?{reason:first.read.coverage.reason}:{}),token},
  facts:factsOf(filmId,fact,first.history.map(entryOf)),
  after:async()=>{const again=await capture();return !again.legacy&&digestOf(again.material)===token;}};
}
