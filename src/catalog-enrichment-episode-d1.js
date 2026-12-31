// AIR-737 slice (b), ADR 0247 (Accepted), AIR-739 / ADR 0268: the Catalog Enrichment EPISODE as a small domain entity on D1. INERT until the numbered episode schema is applied AND an owner-gated activation inserts the first open episode row
// (`openAdmission`, called by no Worker path; the dormant admission operator is a separate module the Worker never imports). Without the schema every function reports `absent` and writes nothing.
//   - reportTick: the terminal tick update and the first-positive pointer in ONE best-effort reporting batch, separate from the effects. A failed batch is an honest partial observation, never recovered from memory.
//   - sealEpisode: ONE guarded batch. It refuses unless `projection_run.attempt_gen` is the generation it read and no lease is live, freezes the result from the ticks of [lower_gen, closed_through] (unknown stays NULL),
//     and inserts the next open row at closed_through+1 unless admission is being stopped.
//   - closeHourlyEpisodeProgress: create-only hourly progress Events from completed UTC hours that had useful work, computed from ticks (no new column, scheduler or flag). Silence on an empty hour. Residual of the close hour stays on the final. EPISODE_DELIVERY_MAX bounds unpublished owed hours of this invocation; an existing create-only id is a replay and does not consume the cap. Candidate hours are a cheap distinct-hour aggregate over the episode generation range (oldest first, no LIMIT / finished_at window). Existence is bind-limited PK IN of ids derived from those hours, not an anti-join. Full tick bodies are read only for the unpublished hours this invocation will mint.
//   - deliverEpisodes: owed warning / error / final Events through `publishEvent` with a witness that marks the delivered column in the same batch; oldest due first, bounded, per-row backoff.
// AIR-804 keep: the episode transport ack (`warning_delivered_at` / `error_delivered_at` / `final_delivered_at`, `attempts`, `next_attempt_at`) stays. Owed work is those NULL marks (and the owed index / backoff), not absence of `event_record` (ADR 0240 decision 2, class (c)). Tick `delivered_at` / `delivery_attempts` are leftover unused after AIR-927; no DROP here.
import {readSchemaFact} from './schema-fact.js';
import {database,many,one,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,personNameTablePresent,readPersonNameRows} from './film-person-authority.js';
import {displayTitles} from './canonical-read-model.js';
import {canonicalCreditName} from './domain/canonical-person-read-model.js';
import {declaredLanguage} from './localization-resolution.js';
import {publishEvent} from './event-record-store.js';
import {readEventAuthority,eventRoute} from './event-authority.js';
import {episodeProvenance} from './canonical-receipt-measure.js';

export const EPISODE_EVENT_TYPE='catalog_enrichment';
export const EPISODE_DELIVERY_MAX=8; // unpublished owed Events of one invocation (hourly catch-up and owed rows); already-published create-only ids do not consume it
export const EPISODE_HOUR_ID_CHUNK=90; // D1 allows 100 bound parameters; PK IN of derived hour ids, not a journal scan
export const EPISODE_RETRY_MS=3600000;
const PROJECTION='catalog_enrichment';
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const whole=value=>Number.isInteger(value)&&value>=0?value:null;
export const EPISODE_PROBE="SELECT (SELECT COUNT(*) FROM pragma_table_info('projection_run') WHERE name='attempt_gen') AS run_gen,(SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_tick') WHERE name='attempt_gen') AS tick_gen,(SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_tick') WHERE name='covered') AS covered,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='catalog_enrichment_episode') AS episode";

// -> 'active' (the staged episode schema is complete), 'absent' (none of it), 'invalid' (a part is missing: fail closed, write nothing). The probe pins the objects, not a version number.
export async function episodeSchema(handle){
 try{return await readSchemaFact(handle,'catalog_enrichment_episode.schema',()=>probeEpisodeSchema(handle),verdict=>verdict==='active');}catch{return 'invalid';}
}
async function probeEpisodeSchema(handle){
 const row=await one(handle,EPISODE_PROBE,[]);
 const parts=[Number(row?.run_gen)>0,Number(row?.tick_gen)>0,Number(row?.covered)>0,Number(row?.episode)>0];
 if(parts.every(Boolean))return 'active';
 return parts.some(Boolean)?'invalid':'absent';
}
// True when a generationless tick must be omitted: the episode schema is partial or unreadable, or an open row exists (admission mode). Absence of the whole schema is the legacy period.
export async function admissionOpen(env){
 try{
  const handle=database(env);
  const schema=await episodeSchema(handle);
  if(schema==='absent')return false;
  if(schema!=='active')return true;
  return !!(await openRow(handle));
 }catch{return true;}
}
const openRow=handle=>one(handle,'SELECT lower_gen,first_warning_gen,first_error_gen FROM catalog_enrichment_episode WHERE closed_through IS NULL',[]);
const runRow=handle=>one(handle,'SELECT attempt_gen,lease_id,lease_until FROM projection_run WHERE projection=?',[PROJECTION]);
// The current operational generation (NULL schema or row: null). A caller reads it BEFORE its idle recheck and passes it to the seal, which never rereads a newer one.
export async function readAttemptGen(env){
 try{const n=Number((await runRow(database(env)))?.attempt_gen);return Number.isInteger(n)&&n>=1?n:null;}catch{return null;}
}
// -> {gen, failed}: `failed` tells an unreadable generation from an absent one (both give gen=null).
export async function readAttemptGenChecked(env){
 try{const n=Number((await runRow(database(env)))?.attempt_gen);return {gen:Number.isInteger(n)&&n>=1?n:null,failed:false};}catch(error){return {gen:null,failed:!/no such (column|table)/i.test(String(error?.message||error))};}
}
const leaseLive=(run,now)=>!!run?.lease_id&&!!run?.lease_until&&run.lease_until>now;
const stopOf=json=>{try{const c=JSON.parse(json);return c&&typeof c==='object'?c:null;}catch{return null;}};

// ---- reporting: terminal tick + coverage + first-positive pointer, one best-effort batch ----
// `covered` is fixed here, once, from the episode interval of this tick's own generation. A pointer is set only from a PERSISTED terminal tick (the predicate reads the row this very batch just updated), so a tick whose start insert
// failed and whose update matched nothing sets nothing. A positive count on a partial tick (stop `error`) is a stored positive too.
export async function reportTick(env,{tickId,attemptGen,state,finishedAt,counts,stop,budget}){
 if(typeof tickId!=='string'||!tickId)return false;
 const handle=database(env);
 const body=JSON.stringify({...counts,stop,budget});
 const gen=Number.isInteger(attemptGen)&&attemptGen>=1?attemptGen:null;
 const schema=gen?await episodeSchema(handle):'absent';
 // an unreadable or partial capability is an honest partial observation: no terminal write, so a covered-generation tick can never be left terminal with covered NULL and later delivered per tick
 if(schema==='invalid')return false;
 const statements=[schema==='active'
  ?handle.prepare('UPDATE catalog_enrichment_tick SET state=?,finished_at=?,counts_json=?,covered=CASE WHEN EXISTS (SELECT 1 FROM catalog_enrichment_episode e WHERE e.lower_gen<=? AND (e.closed_through IS NULL OR ?<=e.closed_through)) THEN 1 END WHERE tick_id=?').bind(state,finishedAt,body,gen,gen,tickId)
  :handle.prepare('UPDATE catalog_enrichment_tick SET state=?,finished_at=?,counts_json=? WHERE tick_id=?').bind(state,finishedAt,body,tickId)];
 if(schema==='active'){
  const persisted="EXISTS (SELECT 1 FROM catalog_enrichment_tick WHERE tick_id=? AND attempt_gen=? AND state IN ('finished','stopped') AND finished_at IS NOT NULL)";
  if(whole(counts?.failedStatements)>0)statements.push(handle.prepare(`UPDATE catalog_enrichment_episode SET first_warning_gen=COALESCE(first_warning_gen,?) WHERE closed_through IS NULL AND lower_gen<=? AND ${persisted}`).bind(gen,gen,tickId,gen));
  if(whole(counts?.errors)>0)statements.push(handle.prepare(`UPDATE catalog_enrichment_episode SET first_error_gen=COALESCE(first_error_gen,?) WHERE closed_through IS NULL AND lower_gen<=? AND ${persisted}`).bind(gen,gen,tickId,gen));
 }
 try{await handle.batch(statements);return true;}catch{return false;}
}

// ---- items that could not be written after several retries (owner rule 25 Dec 2026) ----
// Compute-first from the state rows: a Film (or a Person work row) still unsettled with STUCK_AFTER_FAILURES consecutive failures of one kind (`failures`: repairable or Person lookups; `transport_streak`: transport and thrown
// units), last attempted inside [from, until). The two counters are not added. Every attempt leaves `retry_at` at or after its own time and at most a day or so ahead, so the partial runnable indexes are read over that range only.
export const STUCK_AFTER_FAILURES=3;
const RETRY_SPAN_MS=48*3600000;
const STUCK_WHERE=`COALESCE(s.retry_at,'')>=? AND COALESCE(s.retry_at,'')<? AND (s.failures>=${STUCK_AFTER_FAILURES} OR s.transport_streak>=${STUCK_AFTER_FAILURES}) AND s.updated_at>=? AND s.updated_at<?`;
export const STUCK_FILMS_SQL=`SELECT COUNT(*) AS n FROM (SELECT s.film_id FROM catalog_enrichment_state s INDEXED BY catalog_enrichment_state_runnable WHERE s.cohort IN ('live','history') AND s.part<>'film' AND s.status IN ('due','deferred_repair') AND s.held=0 AND COALESCE(s.reason,'')<>'owner_blocked' AND ${STUCK_WHERE} UNION SELECT s.film_id FROM catalog_enrichment_state s INDEXED BY catalog_enrichment_state_anchor WHERE s.cohort IN ('live','history') AND s.part='film' AND s.status='active' AND s.reason='check_anchors' AND s.held=0 AND ${STUCK_WHERE})`;
export const STUCK_PERSONS_SQL=`SELECT COUNT(DISTINCT s.person_id) AS n FROM person_enrichment_state s INDEXED BY person_enrichment_state_runnable WHERE s.cohort IN ('live','new','history') AND s.part<>'person' AND s.status IN ('due','deferred_repair') AND ${STUCK_WHERE}`;
// -> a whole number, or null when either read failed (unknown, never a zero)
export async function countStuck(handle,{from,until}){
 const binds=[from,new Date(Date.parse(until)+RETRY_SPAN_MS).toISOString(),from,until];
 try{
  const films=whole((await one(handle,STUCK_FILMS_SQL,[...binds,...binds]))?.n),persons=whole((await one(handle,STUCK_PERSONS_SQL,binds))?.n);
  return films===null||persons===null?null:films+persons;
 }catch{return null;}
}
// WHICH items are stuck (owner request 25 Dec 2026): the same rows and predicate, grouped per Film / Person, the most attempts first, at most STUCK_LIST_MAX in all. `parts` are the stuck parts; the UI words them.
export const STUCK_LIST_MAX=20;
const STUCK_ATTEMPTS='MAX(s.failures,s.transport_streak) AS attempts';
export const STUCK_FILM_ITEMS_SQL=`SELECT q.film_id AS id,f.original_title AS original,json_group_array(q.part) AS parts,MAX(q.attempts) AS attempts FROM (SELECT s.film_id,s.part,${STUCK_ATTEMPTS} FROM catalog_enrichment_state s INDEXED BY catalog_enrichment_state_runnable WHERE s.cohort IN ('live','history') AND s.part<>'film' AND s.status IN ('due','deferred_repair') AND s.held=0 AND COALESCE(s.reason,'')<>'owner_blocked' AND ${STUCK_WHERE} UNION ALL SELECT s.film_id,s.part,${STUCK_ATTEMPTS} FROM catalog_enrichment_state s INDEXED BY catalog_enrichment_state_anchor WHERE s.cohort IN ('live','history') AND s.part='film' AND s.status='active' AND s.reason='check_anchors' AND s.held=0 AND ${STUCK_WHERE}) q JOIN film f ON f.id=q.film_id GROUP BY q.film_id ORDER BY attempts DESC,q.film_id LIMIT ${STUCK_LIST_MAX}`;
export const STUCK_PERSON_ITEMS_SQL=`SELECT s.person_id AS id,json_group_array(s.part) AS parts,MAX(MAX(s.failures,s.transport_streak)) AS attempts FROM person_enrichment_state s INDEXED BY person_enrichment_state_runnable WHERE s.cohort IN ('live','new','history') AND s.part<>'person' AND s.status IN ('due','deferred_repair') AND ${STUCK_WHERE} GROUP BY s.person_id ORDER BY attempts DESC,s.person_id LIMIT ${STUCK_LIST_MAX}`;
// The Person display name by the one canonical policy, the same SQL the credit readers use.
const STUCK_PERSON_NAMES_SQL='SELECT j.value AS person_id,NULL AS name,'+PERSON_NAME_FACTS_SQL('j.value')+' AS name_facts,'+PERSON_ORIGINAL_SQL('j.value')+' AS original FROM json_each(?) j';
// Names are presentation: a failed read leaves the Film's original title or no name, and never blocks the Event.
async function stuckNames(env,handle,items){
 const films=items.filter(item=>item.kind==='film'),persons=items.filter(item=>item.kind==='person');
 let titles=new Map(),names=new Map();
 if(films.length)try{titles=(await displayTitles(env,films.map(item=>item.id))).titles;}catch{/* the original title is shown */}
 if(persons.length)try{const ids=persons.map(item=>item.id),rows=await personNameTablePresent(handle)?await readPersonNameRows((sql,params)=>many(handle,sql,params),ids):await many(handle,STUCK_PERSON_NAMES_SQL,[JSON.stringify(ids)]);names=new Map(rows.map(row=>[row.person_id,canonicalCreditName(row,declaredLanguage).name??null]));}catch{/* no name, the link stays */}
 return items.map(({kind,id,original,parts,attempts})=>{
  const title=titles.get(id),conflict=title?.tier==='owner_conflict',fallback=kind==='film'&&!conflict&&!title?.value&&!!original;
  const name=kind==='person'?names.get(id)??null:conflict?null:title?.value??original??null;
  return {kind,id,name,...(conflict?{titleState:'title_conflict'}:{}),...(fallback?{titleLabel:'original_title'}:{}),parts,attempts};
 });
}
// -> {} when the count is unknown, else {stuck} plus `stuckItems` when something is stuck and the list could be read.
export async function stuckFacts(env,handle,window){
 const stuck=await countStuck(handle,window);
 if(stuck===null)return {};
 if(!stuck)return {stuck};
 try{
  const binds=[window.from,new Date(Date.parse(window.until)+RETRY_SPAN_MS).toISOString(),window.from,window.until];
  const rows=[
   ...(await many(handle,STUCK_FILM_ITEMS_SQL,[...binds,...binds])).map(row=>({...row,kind:'film'})),
   ...(await many(handle,STUCK_PERSON_ITEMS_SQL,binds)).map(row=>({...row,kind:'person'})),
  ].map(row=>({...row,attempts:Number(row.attempts),parts:[...new Set(JSON.parse(row.parts))].sort()}))
   .sort((a,b)=>b.attempts-a.attempts||(a.id<b.id?-1:a.id>b.id?1:0)).slice(0,STUCK_LIST_MAX);
  return {stuck,stuckItems:await stuckNames(env,handle,rows)};
 }catch{return {stuck};}
}
// The facts of a final's interval that its row does not freeze: the stuck items, and the Person records committed in it (by the ticks of either executor, over the start index).
const FINAL_PERSON_SQL="SELECT SUM(CASE WHEN json_type(counts_json,'$.personCommitted')='integer' THEN json_extract(counts_json,'$.personCommitted') END) AS n FROM catalog_enrichment_tick WHERE started_at>=? AND started_at<=? AND state IN ('finished','stopped')";
async function finalFacts(env,handle,row){
 try{
  const from=(await one(handle,'SELECT started_at FROM catalog_enrichment_tick WHERE attempt_gen=?',[row.lower_gen]))?.started_at;
  if(!from||!row.closed_at)return {};
  const until=new Date(Date.parse(row.closed_at)+1).toISOString();
  const stuck=await stuckFacts(env,handle,{from,until}),committed=whole((await one(handle,FINAL_PERSON_SQL,[from,row.closed_at]))?.n);
  return {...stuck,...(committed>0?{person:{committed}}:{})};
 }catch{return {};}
}

// ---- the frozen result of an interval, from its ticks ----
const SUM_KEYS=[['units','units'],['film_steps','steps'],['errors','errors'],['failed_statements','failedStatements']];
const SOURCE_KEYS=['requests','transport','failed','cooldownSkips'];
export function freeze(ticks,lower,upper){
 const byGen=new Map(ticks.map(t=>[t.attempt_gen,t]));
 let complete=true;
 const parsed=[];
 for(let gen=lower;gen<=upper;gen++){
  const t=byGen.get(gen);
  const counts=t&&['finished','stopped'].includes(t.state)?stopOf(t.counts_json):null;
  // a missing observation, a tick that stopped with `error` or one without a stop is NOT a complete tick: the totals stay unknown
  if(!counts||counts.stop==='error'||counts.stop===undefined){complete=false;parsed.push(null);continue;}
  parsed.push(counts);
 }
 const result={units:null,film_steps:null,errors:null,failed_statements:null,by_source_json:null,complete};
 if(complete){
  for(const [column,key] of SUM_KEYS){
   const values=parsed.map(c=>whole(c[key]));
   result[column]=values.every(v=>v!==null)?values.reduce((a,b)=>a+b,0):null;
  }
  // the producer's own per-source shape: {requests, transport, failed, cooldownSkips} per source, summed field by field; any malformed entry leaves the whole map unknown
  const merged={};let known=true;
  for(const c of parsed){
   if(!c.bySource||typeof c.bySource!=='object'||Array.isArray(c.bySource)){known=false;break;}
   for(const [name,entry] of Object.entries(c.bySource)){
    if(!entry||typeof entry!=='object'||Array.isArray(entry)){known=false;break;}
    const into=merged[name]||={requests:0,transport:0,failed:0,cooldownSkips:0};
    for(const key of SOURCE_KEYS){const v=whole(entry[key]);if(v===null){known=false;break;}into[key]+=v;}
    if(!known)break;
   }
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

// Hourly progress (ADR 0268): freeze ONLY the ticks that finished in that hour. A generation that finished in another hour is not a gap in this hour.
export function freezeHour(ticks){
 const parsed=[];
 let complete=true;
 for(const t of [...ticks].sort((a,b)=>a.attempt_gen-b.attempt_gen)){
  const counts=t&&['finished','stopped'].includes(t.state)?stopOf(t.counts_json):null;
  // stop=error still stores observed counters on the tick; omitting them made a busy hour's progress Event all-unknown («неизвестно»).
  if(!counts||counts.stop===undefined){complete=false;parsed.push(null);continue;}
  parsed.push(counts);
 }
 const result={units:null,film_steps:null,errors:null,failed_statements:null,by_source_json:null,complete};
 if(complete&&parsed.length){
  for(const [column,key] of SUM_KEYS){
   const values=parsed.map(c=>whole(c[key]));
   result[column]=values.every(v=>v!==null)?values.reduce((a,b)=>a+b,0):null;
  }
  const merged={};let known=true;
  for(const c of parsed){
   if(!c.bySource||typeof c.bySource!=='object'||Array.isArray(c.bySource)){known=false;break;}
   for(const [name,entry] of Object.entries(c.bySource)){
    if(!entry||typeof entry!=='object'||Array.isArray(entry)){known=false;break;}
    const into=merged[name]||={requests:0,transport:0,failed:0,cooldownSkips:0};
    for(const key of SOURCE_KEYS){const v=whole(entry[key]);if(v===null){known=false;break;}into[key]+=v;}
    if(!known)break;
   }
   if(!known)break;
  }
  result.by_source_json=known?JSON.stringify(merged):null;
 }
 return result;
}
// AIR-981 U1b: the PROVEN Person counters of the ticks of an hour (src/person-enrichment-counters.js). Kept apart from `freezeHour`, whose Film result is unchanged. A tick without the keys (scope off, lane not run, read error,
// or a tick written before this key existed) contributes nothing and is never read as 0; no tick with the keys => null (no Person line). A malformed value in a present key makes that key unknown (absent), never a partial sum.
const PERSON_SUM_KEYS=['personAttempted','personCommitted','personNamesWritten','personPortraitsWritten','personFailed','personDeferred'];
export function freezePersonHour(ticks){
 const observed=[];
 for(const t of ticks||[]){
  const c=['finished','stopped'].includes(t?.state)?stopOf(t.counts_json):null;
  if(c&&PERSON_SUM_KEYS.every(key=>c[key]!==undefined))observed.push(c);
 }
 if(!observed.length)return null;
 const out={ticks:observed.length};
 for(const key of PERSON_SUM_KEYS){
  const values=observed.map(c=>whole(c[key]));
  if(values.every(v=>v!==null))out[key]=values.reduce((a,b)=>a+b,0);
 }
 const at=observed.map(c=>c.personProgressAt).filter(v=>typeof v==='string'&&ISO.test(v)).sort().pop();
 if(at)out.personProgressAt=at;
 return out;
}
export const HOUR_MS=3600000;
export const HOUR_KEY=/^(\d{4})(\d{2})(\d{2})t(\d{2})$/;
export function hourKeyOf(iso){
 if(typeof iso!=='string'||!ISO.test(iso))return null;
 return iso.slice(0,4)+iso.slice(5,7)+iso.slice(8,10)+'t'+iso.slice(11,13);
}
export function hourStartOf(key){
 const m=HOUR_KEY.exec(String(key||''));
 if(!m)return null;
 const iso=`${m[1]}-${m[2]}-${m[3]}T${m[4]}:00:00.000Z`;
 return ISO.test(iso)&&new Date(iso).toISOString()===iso?iso:null;
}
export const episodeHourEventId=(lower,key)=>`ceep-${lower}-hour-${key}`;
export function ticksHaveProgress(ticks){
 for(const t of ticks){
  const c=stopOf(t.counts_json);
  if(whole(c?.units)>0||whole(c?.errors)>0||whole(c?.failedStatements)>0)return true;
  // ADR 0268 addendum (AIR-981 U4): a PROVEN committed Person unit is useful work. Attempts alone (guarded_out) and failed/deferred (counted only after a commit) add no other trigger.
  if(whole(c?.personCommitted)>0&&PERSON_SUM_KEYS.every(key=>whole(c[key])!==null))return true;
 }
 return false;
}

// ---- seal: one guarded batch ----
// Closes the open episode at the generation read from the DB NOW, which the caller obtains at its idle recheck or at a confirmed stopped control. Guards inside the batch: `attempt_gen` is still that generation, no lease is live,
// and (with `requireStopped`) the control is not active. A taken generation with no persisted observation is UNKNOWN, not empty: the episode still closes, with unknown totals. Provenance is the one measured C1 freeze of
// ADR 0244 decision 20 / ADR 0247 decision 8: the direct disjoint SUM over the receipts' `measure_gen` in [lower_gen, closed_through], stored once in this same batch — NULL when the interval holds no measured
// receipt at all (pre-measurement schema or code), never a false zero. Its stored scope is that gen-attributed subset only (`coverage:'attributed_subset'`, `complete:false` always): receipts measured without a
// generation are invisible to the interval sum, so subset cleanliness never proves complete episode coverage; the live residual reader exposes the rest.
// -> {sealed:true,lowerGen,closedThrough} | {sealed:false,reason}. Reasons: absent | no_open | not_ready (no generation taken inside the interval) | lease_live | moved (a guard failed or the readback differs) | unavailable.
const STOPPED_GUARD="NOT EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id=1 AND state='active')";
export async function sealEpisode(env,{now,reason='quiescence',stopping=false,requireStopped=false,observedGen=undefined}={}){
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
  const current=Number(run?.attempt_gen);
  // with `observedGen` the verdict was taken at THAT generation: a successor that took and released a lease since is never folded into it (the batch guard also asserts it)
  if(observedGen!==undefined&&current!==observedGen)return {sealed:false,reason:'moved'};
  const gen=observedGen!==undefined?observedGen:current;
  if(!Number.isInteger(gen)||gen<open.lower_gen)return {sealed:false,reason:'not_ready'};
  if(leaseLive(run,now))return {sealed:false,reason:'lease_live'};
  const ticks=await many(handle,'SELECT attempt_gen,state,counts_json FROM catalog_enrichment_tick WHERE attempt_gen BETWEEN ? AND ?',[open.lower_gen,gen]);
  const frozen=freeze(ticks,open.lower_gen,gen);
  let provenanceJson=null;
  try{
   const prov=await episodeProvenance(handle,{lower:open.lower_gen,upper:gen});
   if(prov.available&&(prov.measured>0||prov.settled>0||prov.unmeasured>0||prov.unknown>0))provenanceJson=JSON.stringify({complete:false,coverage:'attributed_subset',receipts:prov.receipts,measured:prov.measured,attributed:prov.attributed,unattributed:prov.unattributed,settled:prov.settled,unmeasured:prov.unmeasured,unknown:prov.unknown,counts:prov.measured>0?prov.counts:null});
  }catch{provenanceJson=null;}
  const guard="EXISTS (SELECT 1 FROM projection_run WHERE projection=? AND attempt_gen=? AND (lease_id IS NULL OR lease_until IS NULL OR lease_until<=?))"+(requireStopped?" AND "+STOPPED_GUARD:"");
  const guardBinds=[PROJECTION,gen,now];
  const statements=[handle.prepare(`UPDATE catalog_enrichment_episode SET closed_through=?,closed_at=?,close_reason=?,units=?,film_steps=?,errors=?,failed_statements=?,by_source_json=?,provenance_json=?,first_warning_gen=COALESCE(first_warning_gen,?),first_error_gen=COALESCE(first_error_gen,?) WHERE lower_gen=? AND closed_through IS NULL AND ${guard}`)
   .bind(gen,now,reason,frozen.units,frozen.film_steps,frozen.errors,frozen.failed_statements,frozen.by_source_json,provenanceJson,frozen.first_warning??null,frozen.first_error??null,open.lower_gen,...guardBinds)];
  if(!stopping)statements.push(handle.prepare(`INSERT INTO catalog_enrichment_episode (lower_gen) SELECT ? WHERE EXISTS (SELECT 1 FROM catalog_enrichment_episode WHERE lower_gen=? AND closed_through=?) AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_episode WHERE closed_through IS NULL) AND ${guard}`).bind(gen+1,open.lower_gen,gen,...guardBinds));
  try{await handle.batch(statements);}catch{/* a lost reply: the readback below decides */}
  const after=await one(handle,'SELECT closed_through FROM catalog_enrichment_episode WHERE lower_gen=?',[open.lower_gen]);
  return after?.closed_through===gen?{sealed:true,lowerGen:open.lower_gen,closedThrough:gen}:{sealed:false,reason:'moved'};
 }catch{return {sealed:false,reason:'unavailable'};}
}

// ---- admission: called by the owner-gated activation only (AIR-739), never by the runtime ----
// The first open row starts at attempt_gen+1 and is inserted only when Events authority is `d1` (fail closed). Returns {opened, lowerGen?, reason?}.
export async function openAdmission(env,{now}){
 void now;
 const handle=database(env);
 if(await episodeSchema(handle)!=='active')return {opened:false,reason:'schema'};
 let route;
 try{route=eventRoute(await readEventAuthority(env));}catch{return {opened:false,reason:'authority_unavailable'};}
 if(route!=='d1')return {opened:false,reason:'authority_not_d1'};
 // ONE statement: lower_gen = attempt_gen+1 is computed inside the insert, so a lease taken between a read and the write can never leave the row below the generation
 try{await handle.prepare('INSERT INTO catalog_enrichment_episode (lower_gen) SELECT COALESCE((SELECT attempt_gen FROM projection_run WHERE projection=?),0)+1 WHERE NOT EXISTS (SELECT 1 FROM catalog_enrichment_episode WHERE closed_through IS NULL)').bind(PROJECTION).run();}catch{return {opened:false,reason:'unavailable'};}
 const open=await openRow(handle);
 return open?{opened:true,lowerGen:open.lower_gen}:{opened:false,reason:'unavailable'};
}
// Stopping admission at a confirmed paused or inactive control: an open episode with a taken generation is sealed without a successor (unknown totals when nothing was observed); a truly UNUSED open row (no generation taken
// since it opened, no observation) is removed.
export async function stopAdmission(env,{now}){
 const handle=database(env);
 if(await episodeSchema(handle)!=='active')return {stopped:false,reason:'schema'};
 let open,run;
 try{open=await openRow(handle);run=await runRow(handle);}catch{return {stopped:false,reason:'unavailable'};}
 if(!open)return {stopped:true,sealed:false};
 const gen=Number(run?.attempt_gen);
 if(!Number.isInteger(gen)||gen<open.lower_gen){
  try{await handle.prepare(`DELETE FROM catalog_enrichment_episode WHERE closed_through IS NULL AND lower_gen=? AND first_warning_gen IS NULL AND first_error_gen IS NULL AND COALESCE((SELECT attempt_gen FROM projection_run WHERE projection=?),0)<lower_gen AND ${STOPPED_GUARD}`).bind(open.lower_gen,PROJECTION).run();}catch{return {stopped:false,reason:'unavailable'};}
  try{return {stopped:!(await openRow(handle)),sealed:false};}catch{return {stopped:false,reason:'unavailable'};}
 }
 const sealed=await sealEpisode(env,{now,reason:'stopped',stopping:true,requireStopped:true});
 return sealed.sealed?{stopped:true,sealed:true}:{stopped:false,reason:sealed.reason};
}

// ---- Events ----
const COLUMN={sql_warning:'warning_delivered_at',enrichment_error:'error_delivered_at',final:'final_delivered_at'};
export const episodeEventId=(lower,kind)=>kind==='final'?`ceep-${lower}-final`:`ceep-${lower}-${kind}-1`;
const UNKNOWN_COUNTS={units:null,filmSteps:null,errors:null,failedStatements:null};
const COUNT_KEYS=['units','filmSteps','errors','failedStatements'];
// AIR-1108: film steps alone (attempts that applied nothing) are not news. NULL (unknown) totals are.
const zeroWork=row=>row.units===0&&row.errors===0&&row.failed_statements===0;
const unknownCount=value=>!Number.isInteger(value)||value<0;
export function countsNeedFill(counts){
 if(!counts||typeof counts!=='object'||Array.isArray(counts))return true;
 return COUNT_KEYS.some(key=>unknownCount(counts[key]));
}
// The first-positive tick's own stored counters (units, steps→filmSteps, errors, failedStatements). Not the episode freeze.
export function countsOfTick(tick){
 const counts=stopOf(tick?.counts_json);
 if(!counts)return {...UNKNOWN_COUNTS};
 return {units:whole(counts.units),filmSteps:whole(counts.steps),errors:whole(counts.errors),failedStatements:whole(counts.failedStatements)};
}
function mergeKnownCounts(target,from){
 const out=target&&typeof target==='object'&&!Array.isArray(target)?{...target}:{...UNKNOWN_COUNTS};
 for(const key of COUNT_KEYS)if(unknownCount(out[key])&&!unknownCount(from?.[key]))out[key]=from[key];
 return out;
}
// A transition carries the REAL observation of the first tick that stored a positive count, and its occurrence is that tick's own end.
// `counts` are that tick's stored counters (NULL only when the tick did not store the key). They are not the episode freeze; the freeze stays on the final.
export function transitionEventInput(row,kind,tick){
 const stored=stopOf(tick?.counts_json);
 const key=kind==='sql_warning'?'failedStatements':'errors';
 const value=whole(stored?.[key]);
 if(!(value>0)||typeof tick?.finished_at!=='string'||!ISO.test(tick.finished_at))return null;
 return {id:episodeEventId(row.lower_gen,kind),type:EPISODE_EVENT_TYPE,occurredAt:tick.finished_at,
  details:{report:'transition',transition:kind,episode:{lowerGen:row.lower_gen},counts:countsOfTick(tick),observation:{[key]:value,generation:tick.attempt_gen}},refs:[],sources:[]};
}
export function finalEventInput(row,facts={}){
 return {id:episodeEventId(row.lower_gen,'final'),type:EPISODE_EVENT_TYPE,occurredAt:row.closed_at,
  details:{report:'final',episode:{lowerGen:row.lower_gen,closedThrough:row.closed_through},counts:{units:row.units,filmSteps:row.film_steps,errors:row.errors,failedStatements:row.failed_statements},
   stop:row.close_reason==='stopped'?'stopped':'quiescence',bySource:row.by_source_json?JSON.parse(row.by_source_json):null,provenance:stopOf(row.provenance_json),...facts},refs:[],sources:[]};
}
// ADR 0268 addendum: the Person section of an hourly body, or null (no `person` key at all). Present ONLY when freezePersonHour proved every counter of the hour; one unknown counter drops the whole section, never a partial sum or a zero.
export function personSection(person){
 if(!person)return null;
 const keys=[['attempted','personAttempted'],['committed','personCommitted'],['namesWritten','personNamesWritten'],['portraitsWritten','personPortraitsWritten'],['failed','personFailed'],['deferred','personDeferred']];
 const out={};
 for(const [name,key] of keys){
  if(!Number.isInteger(person[key])||person[key]<0)return null;
  out[name]=person[key];
 }
 return out;
}
export function progressEventInput(row,hourKey,frozen,person=null,facts={}){
 const from=hourStartOf(hourKey);
 if(!from||!frozen)return null;
 const until=new Date(Date.parse(from)+HOUR_MS).toISOString();
 return {id:episodeHourEventId(row.lower_gen,hourKey),type:EPISODE_EVENT_TYPE,occurredAt:from,
  details:{report:'progress',episode:{lowerGen:row.lower_gen},hour:hourKey,from,until,
   counts:{units:frozen.units,filmSteps:frozen.film_steps,errors:frozen.errors,failedStatements:frozen.failed_statements},
   bySource:frozen.by_source_json?JSON.parse(frozen.by_source_json):null,...(personSection(person)?{person:personSection(person)}:{}),...facts},refs:[],sources:[]};
}
const HOUR_PRESENT_QUERY="SELECT attempt_gen,state,counts_json,finished_at FROM catalog_enrichment_tick WHERE attempt_gen>=? AND finished_at>=? AND finished_at<? AND finished_at IS NOT NULL AND state IN ('finished','stopped')";
// GET /api/events presentation only (ADR 0107): fill unknown `counts` on already-stored transition/progress Events from the tick rows those payloads already name. SELECT-only; never writes or republishes.
export async function presentEpisodeEventCounts(env,events){
 if(!Array.isArray(events)||!events.length)return;
 const transitions=[],hours=[];
 for(const event of events){
  if(event?.type!==EPISODE_EVENT_TYPE||!countsNeedFill(event.counts))continue;
  if(event.report==='transition'){
   const gen=Number(event.observation?.generation);
   if(Number.isInteger(gen)&&gen>=1)transitions.push({event,gen});
  }else if(event.report==='progress'){
   const lower=Number(event.episode?.lowerGen);
   const from=typeof event.from==='string'&&ISO.test(event.from)?event.from:hourStartOf(event.hour);
   const until=typeof event.until==='string'&&ISO.test(event.until)?event.until:(from?new Date(Date.parse(from)+HOUR_MS).toISOString():null);
   if(Number.isInteger(lower)&&lower>=1&&from&&until)hours.push({event,lower,from,until,hour:event.hour});
  }
 }
 if(!transitions.length&&!hours.length)return;
 try{
  const handle=database(env);
  if(!handle||await episodeSchema(handle)!=='active')return;
  if(transitions.length){
   const unique=[...new Set(transitions.map(item=>item.gen))];
   const rows=await many(handle,'SELECT attempt_gen,counts_json FROM catalog_enrichment_tick WHERE attempt_gen IN ('+unique.map(()=>'?').join(',')+')',unique);
   const byGen=new Map((rows||[]).map(row=>[Number(row.attempt_gen),row]));
   for(const item of transitions){
    const tick=byGen.get(item.gen);
    if(!tick)continue;
    item.event.counts=mergeKnownCounts(item.event.counts,countsOfTick(tick));
   }
  }
  for(const item of hours){
   let ticks;
   try{ticks=await many(handle,HOUR_PRESENT_QUERY,[item.lower,item.from,item.until]);}catch{continue;}
   const frozen=freezeHour((ticks||[]).filter(tick=>!item.hour||hourKeyOf(tick.finished_at)===item.hour));
   item.event.counts=mergeKnownCounts(item.event.counts,{units:frozen.units,filmSteps:frozen.film_steps,errors:frozen.errors,failedStatements:frozen.failed_statements});
  }
 }catch{/* presentation: leave the stored counts */}
}
// The owed predicate, the same text as the partial index of the staged episode schema: a proven zero-work interval owes no final (its row stays as history).
// AIR-804 keep: reachability is this predicate + `next_attempt_at`, never an anti-join on `event_record`. A delivered mark without an Event is not owed; a NULL mark without an Event is.
const OWED_WHERE="((first_warning_gen IS NOT NULL AND warning_delivered_at IS NULL) OR (first_error_gen IS NOT NULL AND error_delivered_at IS NULL) OR (closed_through IS NOT NULL AND final_delivered_at IS NULL AND NOT (units IS 0 AND film_steps IS 0 AND errors IS 0 AND failed_statements IS 0)))";
// AIR-1108: `OWED_WHERE` stays verbatim so the partial index still applies; this narrows it, so a steps-only final is never owed (no migration).
const NEWS_WHERE="((first_warning_gen IS NOT NULL AND warning_delivered_at IS NULL) OR (first_error_gen IS NOT NULL AND error_delivered_at IS NULL) OR NOT (units IS 0 AND errors IS 0 AND failed_statements IS 0))";
export const OWED_EPISODES_QUERY=`SELECT lower_gen,closed_through,closed_at,close_reason,units,film_steps,errors,failed_statements,by_source_json,provenance_json,first_warning_gen,first_error_gen,warning_delivered_at,error_delivered_at,final_delivered_at,attempts,next_attempt_at FROM catalog_enrichment_episode WHERE ${OWED_WHERE} AND ${NEWS_WHERE} AND next_attempt_at<=? ORDER BY next_attempt_at,lower_gen LIMIT ?`;
const readTick=(handle,gen)=>one(handle,'SELECT attempt_gen,finished_at,counts_json FROM catalog_enrichment_tick WHERE attempt_gen=?',[gen]);
// -> {taken, delivered, failed}. Only on the D1 Events route; the legacy route never receives an episode Event. Delivery is independent of sealing: transitions are delivered at every terminal tick boundary.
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
  if(row.closed_through!==null&&row.final_delivered_at===null&&!zeroWork(row))owed.push('final');
  let allOk=true;
  for(const kind of owed){
   const column=COLUMN[kind];
   let input=null;
   try{input=kind==='final'?finalEventInput(row,await finalFacts(env,handle,row)):transitionEventInput(row,kind,await readTick(handle,kind==='sql_warning'?row.first_warning_gen:row.first_error_gen));}catch{input=null;}
   if(!input){stats.failed++;allOk=false;continue;} // an unreadable first tick is never replaced by the current time or a guess
   const marked=`SELECT ${column} IS NOT NULL FROM catalog_enrichment_episode WHERE lower_gen=?`;
   const ack=handle.prepare(`UPDATE catalog_enrichment_episode SET ${column}=? WHERE lower_gen=? AND ${column} IS NULL`).bind(now,row.lower_gen);
   let ok=false;
   try{await publishEvent(env,input,{witness:[{statement:ack,settled:{sql:marked,binds:[row.lower_gen]}}]});ok=true;}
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

// ---- hourly progress (ADR 0268) ----
// Create-only Events for each completed UTC hour that had useful work, computed from ticks of the open episode and of the latest sealed one.
// The Event row is the witness: an existing id is never rebuilt and does not consume EPISODE_DELIVERY_MAX. The current hour of an open episode, and the close hour of a sealed one, are residual and stay on the final (or wait until the hour completes).
// An hour of only idle zeros publishes nothing. No new column, scheduler or flag; the existing reconcile / drain delivery path calls this. Catch-up of missed completed hours is bounded per invocation by unpublished owed hours, not by how many hours already exist.
// Reads: HOUR_TICKS_QUERY is a cheap distinct-hour + useful-work aggregate over the same attempt_gen range (no LIMIT, no finished_at window). Existence is bind-limited PK IN of ids derived from those hours (not NOT EXISTS / a journal scan). Full tick bodies are fetched only for the unpublished hours this invocation will mint.
const HOUR_EPISODES_QUERY="SELECT lower_gen,closed_through,closed_at FROM catalog_enrichment_episode WHERE closed_through IS NULL UNION ALL SELECT lower_gen,closed_through,closed_at FROM catalog_enrichment_episode WHERE lower_gen=(SELECT MAX(lower_gen) FROM catalog_enrichment_episode WHERE closed_through IS NOT NULL)";
// A Person commit is useful work only when the tick carries the FULL integer key set (same proof as freezePersonHour), so an hour never publishes Film zeros without a Person section. json_type guards a string/real 'x'>0.
const PERSON_USEFUL_SQL=PERSON_SUM_KEYS.map(k=>`json_type(counts_json,'$.${k}')='integer'`).join(' AND ')+" AND json_extract(counts_json,'$.personCommitted')>0";
const HOUR_TICKS_QUERY="SELECT substr(finished_at,1,4)||substr(finished_at,6,2)||substr(finished_at,9,2)||'t'||substr(finished_at,12,2) AS hour_key, MAX(CASE WHEN json_extract(counts_json,'$.units')>0 OR json_extract(counts_json,'$.errors')>0 OR json_extract(counts_json,'$.failedStatements')>0 OR ("+PERSON_USEFUL_SQL+") THEN 1 ELSE 0 END) AS useful FROM catalog_enrichment_tick WHERE attempt_gen>=? AND (? IS NULL OR attempt_gen<=?) AND finished_at IS NOT NULL AND state IN ('finished','stopped') GROUP BY 1 ORDER BY 1";
const HOUR_BODY_SQL=n=>"SELECT attempt_gen,state,counts_json,finished_at FROM catalog_enrichment_tick WHERE attempt_gen>=? AND (? IS NULL OR attempt_gen<=?) AND finished_at IS NOT NULL AND state IN ('finished','stopped') AND ("+Array.from({length:Math.max(1,n|0)},()=>'(finished_at>=? AND finished_at<?)').join(' OR ')+')';
// ADR 0290: the Person section of an hour comes from the Person executor's ticks (no episode generation), bounded by the start index over the hour and the minute before it
const PERSON_HOUR_SQL="SELECT state,counts_json,finished_at FROM catalog_enrichment_tick WHERE started_at>=? AND started_at<? AND tick_id>='person:' AND tick_id<'person;' AND finished_at>=? AND finished_at<? AND state IN ('finished','stopped')";
async function existingHourEventIds(handle,ids){
 const found=new Set();
 for(let i=0;i<ids.length;i+=EPISODE_HOUR_ID_CHUNK){
  const chunk=ids.slice(i,i+EPISODE_HOUR_ID_CHUNK);
  const rows=await many(handle,'SELECT id FROM event_record WHERE id IN ('+chunk.map(()=>'?').join(',')+')',chunk);
  for(const row of rows)if(row?.id)found.add(row.id);
 }
 return found;
}
// AIR-946: the open episode was re-aggregated on every invocation although the owed hours change once an hour. A pass that left nothing owed is remembered in the ISOLATE (no stored cursor, ADR 0268), keyed by the binding,
// the UTC hour and the episode rows, so a new hour, a seal or a new episode reads again. A failed or capped pass is not remembered. The first minutes of an hour are not either: a tick stamped just before the boundary may still be committing.
const hourlyDone=new WeakMap();
export const HOURLY_SETTLE_MS=120000;
// The isolate memo does not reach a step that runs in another isolate. The per-step pass (`frequent`) therefore asks the Events first: hours publish oldest first, so a row whose newest completed hour has its Event is not
// aggregated. An older hour that failed to publish is left to the full pass of the reconcile cron and of a seal, which never takes this shortcut.
const newestCompletedHour=residual=>hourKeyOf(new Date(Date.parse(hourStartOf(residual))-HOUR_MS).toISOString());
export async function closeHourlyEpisodeProgress(env,{nowMs=Date.now(),limit=EPISODE_DELIVERY_MAX,frequent=false}={}){
 const stats={taken:0,delivered:0,failed:0};
 const handle=database(env);
 if(await episodeSchema(handle)!=='active')return {...stats,skipped:'absent'};
 let route;
 try{route=eventRoute(await readEventAuthority(env));}catch{return {...stats,skipped:'authority_unavailable'};}
 if(route!=='d1')return {...stats,skipped:'authority_not_d1'};
 const currentHour=hourKeyOf(new Date(nowMs).toISOString());
 let rows;
 try{
  const raw=await many(handle,HOUR_EPISODES_QUERY,[]);
  const seen=new Set();
  rows=[];
  for(const row of raw){if(!seen.has(row.lower_gen)){seen.add(row.lower_gen);rows.push(row);}}
 }catch{return {...stats,skipped:'unavailable'};}
 const cap=Math.max(1,Math.min(EPISODE_DELIVERY_MAX,Number(limit)||EPISODE_DELIVERY_MAX));
 const seenKey=currentHour+'|'+rows.map(row=>row.lower_gen+':'+row.closed_through).join(',');
 const memoKey=env.DB?.[Symbol.for('iptv.d1.binding')]??env.DB;
 const done=hourlyDone.get(memoKey);
 if(done?.key===seenKey&&(frequent||done.full))return stats;
 let truncated=false,skippedRow=false;
 const residualOf=row=>row.closed_at?hourKeyOf(row.closed_at):currentHour;
 const newestId=row=>episodeHourEventId(row.lower_gen,newestCompletedHour(residualOf(row)));
 let witnessed=new Set();
 if(frequent)try{witnessed=await existingHourEventIds(handle,rows.filter(residualOf).map(newestId));}catch{/* every row is aggregated */}
 for(const row of rows){
  if(stats.taken>=cap)return stats;
  const residual=residualOf(row);
  if(residual&&witnessed.size&&witnessed.has(newestId(row))){skippedRow=true;continue;}
  let hours;
  try{hours=await many(handle,HOUR_TICKS_QUERY,[row.lower_gen,row.closed_through,row.closed_through]);}catch{stats.failed++;continue;}
  const candidates=[];
  for(const item of hours){
   const key=item.hour_key;
   if(!HOUR_KEY.test(String(key||''))||(residual&&key>=residual))continue;
   if(Number(item.useful)>0)candidates.push(key);
  }
  if(!candidates.length)continue;
  let existing;
  try{existing=await existingHourEventIds(handle,candidates.map(hour=>episodeHourEventId(row.lower_gen,hour)));}catch{stats.failed++;continue;}
  const remaining=cap-stats.taken;
  const unpublished=[];
  for(const hour of candidates){
   if(existing.has(episodeHourEventId(row.lower_gen,hour)))continue;
   unpublished.push(hour);
   if(unpublished.length>=remaining){truncated=true;break;}
  }
  if(!unpublished.length)continue;
  let ticks;
  try{
   const windows=[];
   for(const hour of unpublished){
    const from=hourStartOf(hour);
    if(!from)continue;
    windows.push(from,new Date(Date.parse(from)+HOUR_MS).toISOString());
   }
   if(!windows.length)continue;
   ticks=await many(handle,HOUR_BODY_SQL(windows.length/2),[row.lower_gen,row.closed_through,row.closed_through,...windows]);
  }catch{stats.failed++;continue;}
  const byHour=new Map(unpublished.map(hour=>[hour,[]]));
  for(const tick of ticks){
   const key=hourKeyOf(tick.finished_at);
   const list=byHour.get(key);
   if(list)list.push(tick);
  }
  for(const hour of unpublished){
   if(stats.taken>=cap)return stats;
   const hourTicks=byHour.get(hour)||[];
   if(!ticksHaveProgress(hourTicks))continue;
   const frozen=freezeHour(hourTicks);
   let personTicks=[];
   const from=hourStartOf(hour),until=new Date(Date.parse(from)+HOUR_MS).toISOString();
   try{personTicks=await many(handle,PERSON_HOUR_SQL,[new Date(Date.parse(from)-60000).toISOString(),until,from,until]);}catch{/* no Person section, never a zero */}
   const input=progressEventInput(row,hour,frozen,freezePersonHour([...hourTicks,...personTicks]),await stuckFacts(env,handle,{from,until}));
   if(!input)continue;
   stats.taken++;
   let ok=false;
   try{await publishEvent(env,input);ok=true;}
   catch{
    try{ok=!!(await one(handle,'SELECT id FROM event_record WHERE id=?',[input.id]));}catch{ok=false;}
   }
   if(ok)stats.delivered++;else stats.failed++;
  }
 }
 // a row answered by its Event alone was not examined for older hours: such a pass is remembered for the step passes only
 if(!truncated&&!stats.failed&&nowMs-Date.parse(hourStartOf(currentHour))>=HOURLY_SETTLE_MS)hourlyDone.set(memoKey,{key:seenKey,full:!skippedRow});
 return stats;
}
