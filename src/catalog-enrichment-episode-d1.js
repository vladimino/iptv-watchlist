// AIR-737 slice (b), ADR 0247 (Accepted): the Catalog Enrichment EPISODE as a small domain entity on D1. INERT: nothing here runs until migration 0068 is applied AND an owner-gated activation inserts the first open episode row
// (`openAdmission`, called by no code path in this change). Without the schema every function reports `absent` and writes nothing; per-tick delivery of slice (a) stays the only reporting path.
//   - reportTick: the terminal tick update and the first-positive pointer in ONE best-effort reporting batch, separate from the effects. A failed batch is an honest partial observation, never recovered from memory.
//   - sealEpisode: ONE guarded batch. It refuses unless `projection_run.attempt_gen` is the generation it read and no lease is live, freezes the result from the ticks of [lower_gen, closed_through] (unknown stays NULL),
//     and inserts the next open row at closed_through+1 unless admission is being stopped.
//   - deliverEpisodes: owed warning / error / final Events through `publishEvent` with a witness that marks the delivered column in the same batch; oldest due first, bounded, per-row backoff.
import {database,many,one} from './film-person-authority.js';
import {publishEvent} from './event-record-store.js';
import {readEventAuthority,eventRoute} from './event-authority.js';

// The receipt vocabulary stays private to the receipt module (a guard test pins that), so the provenance read proves its own columns instead of importing the capability probe.
async function receiptsAttributable(handle){
 try{const r=await one(handle,"SELECT (SELECT COUNT(*) FROM pragma_table_info('canonical_write_receipt') WHERE name='measure_gen') AS g",[]);return Number(r?.g)>0;}catch{return false;}
}
export const EPISODE_EVENT_TYPE='catalog_enrichment';
export const EPISODE_DELIVERY_MAX=8;
export const EPISODE_RETRY_MS=3600000;
const PROJECTION='catalog_enrichment';
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const whole=value=>Number.isInteger(value)&&value>=0?value:null;
const PROBE="SELECT (SELECT COUNT(*) FROM pragma_table_info('projection_run') WHERE name='attempt_gen') AS run_gen,(SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_tick') WHERE name='attempt_gen') AS tick_gen,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='catalog_enrichment_episode') AS episode";

// -> 'active' (the schema of 0068 is complete), 'absent' (none of it), 'invalid' (a part is missing: fail closed, write nothing). The probe pins the objects, not a version number.
export async function episodeSchema(handle){
 try{
  const row=await one(handle,PROBE,[]);
  const parts=[Number(row?.run_gen)>0,Number(row?.tick_gen)>0,Number(row?.episode)>0];
  if(parts.every(Boolean))return 'active';
  return parts.some(Boolean)?'invalid':'absent';
 }catch{return 'invalid';}
}
const openRow=handle=>one(handle,'SELECT lower_gen,first_warning_gen,first_error_gen FROM catalog_enrichment_episode WHERE closed_through IS NULL',[]);
const runRow=handle=>one(handle,'SELECT attempt_gen,lease_id,lease_until FROM projection_run WHERE projection=?',[PROJECTION]);
const leaseLive=(run,now)=>!!run?.lease_id&&!!run?.lease_until&&run.lease_until>now;
const stopOf=json=>{try{const c=JSON.parse(json);return c&&typeof c==='object'?c:null;}catch{return null;}};

// ---- reporting: terminal tick + first-positive pointer, one best-effort batch ----
// `counts` are the run's counters. A positive `failedStatements` is the first SQL warning, a positive `errors` the first error of the open episode that covers this generation.
export async function reportTick(env,{tickId,attemptGen,state,finishedAt,counts,stop,budget}){
 const handle=database(env);
 const body=JSON.stringify({...counts,stop,budget});
 const statements=[handle.prepare('UPDATE catalog_enrichment_tick SET state=?,finished_at=?,counts_json=? WHERE tick_id=?').bind(state,finishedAt,body,tickId)];
 if(Number.isInteger(attemptGen)&&attemptGen>=1&&await episodeSchema(handle)==='active'){
  if(whole(counts?.failedStatements)>0)statements.push(handle.prepare('UPDATE catalog_enrichment_episode SET first_warning_gen=COALESCE(first_warning_gen,?) WHERE closed_through IS NULL AND lower_gen<=?').bind(attemptGen,attemptGen));
  if(whole(counts?.errors)>0&&stop!=='error')statements.push(handle.prepare('UPDATE catalog_enrichment_episode SET first_error_gen=COALESCE(first_error_gen,?) WHERE closed_through IS NULL AND lower_gen<=?').bind(attemptGen,attemptGen));
 }
 try{await handle.batch(statements);return true;}catch{return false;}
}

// ---- the frozen result of an interval, from its ticks ----
const SUM_KEYS=[['units','units'],['film_steps','steps'],['errors','errors'],['failed_statements','failedStatements']];
export function freeze(ticks,lower,upper){
 const byGen=new Map(ticks.map(t=>[t.attempt_gen,t]));
 let complete=true;
 const parsed=[];
 for(let gen=lower;gen<=upper;gen++){
  const t=byGen.get(gen);
  const counts=t&&['finished','stopped'].includes(t.state)?stopOf(t.counts_json):null;
  if(!counts||counts.stop==='error'||counts.stop===undefined){complete=false;parsed.push(null);continue;}
  parsed.push(counts);
 }
 const result={units:null,film_steps:null,errors:null,failed_statements:null,by_source_json:null,complete};
 if(complete){
  for(const [column,key] of SUM_KEYS){
   const values=parsed.map(c=>whole(c[key]));
   result[column]=values.every(v=>v!==null)?values.reduce((a,b)=>a+b,0):null;
  }
  const merged={};let known=true;
  for(const c of parsed){
   if(!c.bySource||typeof c.bySource!=='object'||Array.isArray(c.bySource)){known=false;break;}
   for(const [name,n] of Object.entries(c.bySource)){const v=whole(n);if(v===null){known=false;break;}merged[name]=(merged[name]||0)+v;}
   if(!known)break;
  }
  result.by_source_json=known?JSON.stringify(merged):null;
 }
 // first positives come from STORED ticks only, whatever their completeness
 for(const t of [...ticks].sort((a,b)=>a.attempt_gen-b.attempt_gen)){
  const c=stopOf(t.counts_json);
  if(!c)continue;
  if(result.first_warning===undefined&&whole(c.failedStatements)>0)result.first_warning=t.attempt_gen;
  if(result.first_error===undefined&&whole(c.errors)>0)result.first_error=t.attempt_gen;
 }
 return result;
}

// ---- seal: one guarded batch ----
// -> {sealed:true,lowerGen,closedThrough} | {sealed:false,reason}. Reasons: absent | no_open | not_ready (generation before the interval) | lease_live | empty | moved (a guard failed or the readback differs) | unavailable.
export async function sealEpisode(env,{now,reason='quiescence',stopping=false}={}){
 if(typeof now!=='string'||!ISO.test(now))return {sealed:false,reason:'unavailable'};
 const handle=database(env);
 let schema;
 try{schema=await episodeSchema(handle);}catch{return {sealed:false,reason:'unavailable'};}
 if(schema==='absent')return {sealed:false,reason:'absent'};
 if(schema!=='active')return {sealed:false,reason:'unavailable'};
 try{
  const open=await openRow(handle);
  if(!open)return {sealed:false,reason:'no_open'};
  const run=await runRow(handle);
  const gen=Number(run?.attempt_gen);
  if(!Number.isInteger(gen)||gen<open.lower_gen)return {sealed:false,reason:'not_ready'};
  if(leaseLive(run,now))return {sealed:false,reason:'lease_live'};
  const ticks=await many(handle,'SELECT attempt_gen,state,counts_json FROM catalog_enrichment_tick WHERE attempt_gen BETWEEN ? AND ?',[open.lower_gen,gen]);
  if(!ticks.length)return {sealed:false,reason:'empty'};
  const frozen=freeze(ticks,open.lower_gen,gen);
  let provenance=null;
  if(await receiptsAttributable(handle)){
   try{const r=await one(handle,'SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE measure_gen BETWEEN ? AND ?',[open.lower_gen,gen]);if(whole(Number(r?.n))!==null)provenance=JSON.stringify({appliedReceipts:Number(r.n)});}catch{provenance=null;}
  }
  const guard="EXISTS (SELECT 1 FROM projection_run WHERE projection=? AND attempt_gen=? AND (lease_id IS NULL OR lease_until IS NULL OR lease_until<=?))";
  const guardBinds=[PROJECTION,gen,now];
  const statements=[handle.prepare(`UPDATE catalog_enrichment_episode SET closed_through=?,closed_at=?,close_reason=?,units=?,film_steps=?,errors=?,failed_statements=?,by_source_json=?,provenance_json=?,first_warning_gen=COALESCE(first_warning_gen,?),first_error_gen=COALESCE(first_error_gen,?) WHERE lower_gen=? AND closed_through IS NULL AND ${guard}`)
   .bind(gen,now,reason,frozen.units,frozen.film_steps,frozen.errors,frozen.failed_statements,frozen.by_source_json,provenance,frozen.first_warning??null,frozen.first_error??null,open.lower_gen,...guardBinds)];
  if(!stopping)statements.push(handle.prepare(`INSERT INTO catalog_enrichment_episode (lower_gen) SELECT ? WHERE EXISTS (SELECT 1 FROM catalog_enrichment_episode WHERE lower_gen=? AND closed_through=?) AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_episode WHERE closed_through IS NULL) AND ${guard}`).bind(gen+1,open.lower_gen,gen,...guardBinds));
  try{await handle.batch(statements);}catch{/* a lost reply: the readback below decides */}
  const after=await one(handle,'SELECT closed_through FROM catalog_enrichment_episode WHERE lower_gen=?',[open.lower_gen]);
  return after?.closed_through===gen?{sealed:true,lowerGen:open.lower_gen,closedThrough:gen}:{sealed:false,reason:'moved'};
 }catch{return {sealed:false,reason:'unavailable'};}
}

// ---- admission: called by the owner-gated activation only (AIR-739), never by the runtime ----
// The first open row starts at attempt_gen+1 and is inserted only when Events authority is `d1` (fail closed). Returns {opened, lowerGen?, reason?}.
export async function openAdmission(env,{now}){
 const handle=database(env);
 if(await episodeSchema(handle)!=='active')return {opened:false,reason:'schema'};
 let route;
 try{route=eventRoute(await readEventAuthority(env));}catch{return {opened:false,reason:'authority_unavailable'};}
 if(route!=='d1')return {opened:false,reason:'authority_not_d1'};
 const run=await runRow(handle);
 const next=(Number.isInteger(Number(run?.attempt_gen))?Number(run.attempt_gen):0)+1;
 try{await handle.prepare('INSERT INTO catalog_enrichment_episode (lower_gen) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM catalog_enrichment_episode WHERE closed_through IS NULL)').bind(next).run();}catch{return {opened:false,reason:'unavailable'};}
 const open=await openRow(handle);
 return open?{opened:true,lowerGen:open.lower_gen}:{opened:false,reason:'unavailable'};
}
// Stopping admission: seal without a successor, or remove a proven-empty open row (no observation of its own).
export async function stopAdmission(env,{now}){
 const handle=database(env);
 if(await episodeSchema(handle)!=='active')return {stopped:false,reason:'schema'};
 const sealed=await sealEpisode(env,{now,reason:'stopped',stopping:true});
 if(sealed.sealed)return {stopped:true,sealed:true};
 if(sealed.reason==='empty'){
  try{await handle.prepare('DELETE FROM catalog_enrichment_episode WHERE closed_through IS NULL AND first_warning_gen IS NULL AND first_error_gen IS NULL AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_tick WHERE catalog_enrichment_tick.attempt_gen>=catalog_enrichment_episode.lower_gen)').run();}catch{return {stopped:false,reason:'unavailable'};}
  return {stopped:!(await openRow(handle)),sealed:false};
 }
 return sealed.reason==='no_open'?{stopped:true,sealed:false}:{stopped:false,reason:sealed.reason};
}

// ---- Events ----
const COLUMN={sql_warning:'warning_delivered_at',enrichment_error:'error_delivered_at',final:'final_delivered_at'};
export const episodeEventId=(lower,kind)=>kind==='final'?`ceep-${lower}-final`:`ceep-${lower}-${kind}-1`;
const countsOf=row=>({units:row.units,filmSteps:row.film_steps,errors:row.errors,failedStatements:row.failed_statements});
export function episodeEventInput(row,kind,at){
 const details={report:kind==='final'?'final':'transition',...(kind==='final'?{}:{transition:kind}),episode:{lowerGen:row.lower_gen,closedThrough:row.closed_through??null},
  counts:countsOf(row),...(kind==='final'?{stop:row.close_reason==='stopped'?'stopped':'quiescence',bySource:row.by_source_json?JSON.parse(row.by_source_json):null,provenance:row.provenance_json?JSON.parse(row.provenance_json):null}:{observation:{generation:kind==='sql_warning'?row.first_warning_gen:row.first_error_gen}})};
 return {id:episodeEventId(row.lower_gen,kind),type:EPISODE_EVENT_TYPE,occurredAt:at,details,refs:[],sources:[]};
}
const OWED_WHERE="((first_warning_gen IS NOT NULL AND warning_delivered_at IS NULL) OR (first_error_gen IS NOT NULL AND error_delivered_at IS NULL) OR (closed_through IS NOT NULL AND final_delivered_at IS NULL))";
export const OWED_EPISODES_QUERY=`SELECT lower_gen,closed_through,closed_at,close_reason,units,film_steps,errors,failed_statements,by_source_json,provenance_json,first_warning_gen,first_error_gen,warning_delivered_at,error_delivered_at,final_delivered_at,attempts,next_attempt_at FROM catalog_enrichment_episode WHERE ${OWED_WHERE} AND next_attempt_at<=? ORDER BY next_attempt_at,lower_gen LIMIT ?`;
async function tickEnd(handle,gen,fallback){
 try{const t=await one(handle,'SELECT finished_at FROM catalog_enrichment_tick WHERE attempt_gen=?',[gen]);return typeof t?.finished_at==='string'&&ISO.test(t.finished_at)?t.finished_at:fallback;}catch{return fallback;}
}
// -> {taken, delivered, failed}. Only on the D1 Events route; the legacy route never receives an episode Event.
export async function deliverEpisodes(env,{nowMs=Date.now(),limit=EPISODE_DELIVERY_MAX}={}){
 const stats={taken:0,delivered:0,failed:0};
 const handle=database(env);
 if(await episodeSchema(handle)!=='active')return {...stats,skipped:'absent'};
 let route;
 try{route=eventRoute(await readEventAuthority(env));}catch{return {...stats,skipped:'authority_unavailable'};}
 if(route!=='d1')return {...stats,skipped:'authority_not_d1'};
 const now=new Date(nowMs).toISOString();
 let rows;
 try{rows=await many(handle,OWED_EPISODES_QUERY,[nowMs,Math.max(1,Math.min(EPISODE_DELIVERY_MAX,Number(limit)||EPISODE_DELIVERY_MAX))]);}catch{return {...stats,skipped:'unavailable'};}
 for(const row of rows){
  stats.taken++;
  const owed=[];
  if(row.first_warning_gen!==null&&row.warning_delivered_at===null)owed.push('sql_warning');
  if(row.first_error_gen!==null&&row.error_delivered_at===null)owed.push('enrichment_error');
  if(row.closed_through!==null&&row.final_delivered_at===null)owed.push('final');
  let allOk=true;
  for(const kind of owed){
   const column=COLUMN[kind];
   const gen=kind==='sql_warning'?row.first_warning_gen:kind==='enrichment_error'?row.first_error_gen:null;
   const at=kind==='final'?row.closed_at:await tickEnd(handle,gen,now);
   const marked=`SELECT ${column} IS NOT NULL FROM catalog_enrichment_episode WHERE lower_gen=?`;
   const ack=handle.prepare(`UPDATE catalog_enrichment_episode SET ${column}=? WHERE lower_gen=? AND ${column} IS NULL`).bind(now,row.lower_gen);
   let ok=false;
   try{await publishEvent(env,episodeEventInput(row,kind,at),{witness:[{statement:ack,settled:{sql:marked,binds:[row.lower_gen]}}]});ok=true;}
   catch{
    // an ambiguous result: the durable marker is the truth (Event and marker commit in one batch)
    try{const m=await many(handle,marked,[row.lower_gen]);ok=Object.values(m[0]||{})[0]===1;}catch{ok=false;}
   }
   if(ok)stats.delivered++;else{stats.failed++;allOk=false;}
  }
  if(!allOk){
   try{await handle.prepare('UPDATE catalog_enrichment_episode SET attempts=attempts+1,next_attempt_at=? WHERE lower_gen=? AND attempts=?').bind(nowMs+EPISODE_RETRY_MS*(row.attempts+1),row.lower_gen,row.attempts).run();}catch{/* the row stays due */}
  }
 }
 return stats;
}

// One call for the workflow: seal when quiescent, then deliver what is owed. Never throws.
export async function reportEpisodes(env,{now,nowMs,reason='quiescence'}={}){
 let sealed=null,delivered=null;
 try{sealed=await sealEpisode(env,{now,reason});}catch{sealed={sealed:false,reason:'unavailable'};}
 try{delivered=await deliverEpisodes(env,{nowMs});}catch{delivered={taken:0,delivered:0,failed:0,skipped:'unavailable'};}
 return {sealed,delivered};
}
