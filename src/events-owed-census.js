// AIR-720 S-count (slice 2): the exact, UNFILTERED census of the D1 carriers that can still owe an Event, for the switch window.
// Why not the Monitor facts (`readPublicationMonitorFacts`): those are `pub_mode=2` lower bounds that never count quarantined Prediction rows or the Started witnesses, and they are shown, never judged.
// This census is read-only and typed: every carrier is `counted` (an exact non-negative integer) or `unknown` (the statement failed, returned no row or returned a malformed aggregate);
// an unknown is never a zero, `complete` is true only when EVERY carrier is counted, and `zero` is true only when complete and every count is 0. Each statement is its own observation:
// a zero here is not a stable zero (the answer is `consistency: 'per_statement_observations'`) and is never a drain or exclusion proof; the integration must also require the closed carrier and the positive drain.
// It writes nothing, reads no R2 and returns typed counts and timestamps only, never payloads, ids or keys.
const CARRIERS=Object.freeze([
 ['letterboxd_slot_event',"SELECT COUNT(*) AS n, MIN(at) AS oldest FROM letterboxd_slot_event WHERE status='pending'"],
 ['canonical_producer_outcome',"SELECT COUNT(*) AS n, MIN(at) AS oldest FROM canonical_producer_outcome WHERE state='pending'"],
 ['prediction_event_outbox_pending',"SELECT COUNT(*) AS n, MIN(since) AS oldest FROM prediction_event_outbox WHERE state='pending'"],
 ['prediction_event_outbox_quarantined',"SELECT COUNT(*) AS n, MIN(since) AS oldest FROM prediction_event_outbox WHERE state='quarantined'"],
 ['started_owed_witness',"SELECT COUNT(*) AS n, MIN(m.started_at) AS oldest FROM started_mark m WHERE m.last_event_json IS NOT NULL AND NOT EXISTS (SELECT 1 FROM event_record r WHERE r.id=json_extract(m.last_event_json,'$.id'))"],
]);
export const OWED_CENSUS_CARRIERS=Object.freeze(CARRIERS.map(([name])=>name));
export const OWED_CENSUS_SQL=Object.freeze(Object.fromEntries(CARRIERS));
const validCount=value=>(typeof value==='number'&&Number.isInteger(value)&&value>=0)||(typeof value==='string'&&/^\d+$/.test(value.trim()));
const stamp=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(Date.parse(value)).toISOString():null;
export async function readOwedCensus(env){
 if(!env?.DB||typeof env.DB.prepare!=='function')return {complete:false,zero:false,consistency:'per_statement_observations',reason:'owed_census_no_database',carriers:Object.fromEntries(OWED_CENSUS_CARRIERS.map(name=>[name,{state:'unknown',count:null,oldestAt:null}]))};
 const entries=await Promise.all(CARRIERS.map(async([name,statement])=>{
  try{
   const row=await env.DB.prepare(statement).bind().first();
   return validCount(row?.n)?[name,{state:'counted',count:Number(row.n),oldestAt:stamp(row.oldest)}]:[name,{state:'unknown',count:null,oldestAt:null}];
  }catch{return [name,{state:'unknown',count:null,oldestAt:null}];}
 }));
 const carriers=Object.fromEntries(entries);
 const complete=entries.every(([,item])=>item.state==='counted');
 return {complete,zero:complete&&entries.every(([,item])=>item.count===0),consistency:'per_statement_observations',carriers};
}
