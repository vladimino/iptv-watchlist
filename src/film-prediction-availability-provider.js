// AIR-854 (X3, E5b): the Hot and start relations of the P5 selection planner, read from the published EPG rows by canonical Film id (ADR 0245 decision 6 rule 1, ADR 0248 decisions 6 to 11). src/film-prediction-runtime.js composes them.
// It only builds SELECT text and reads: no write, no stored projection, no per-Film copy, no queue, no R2. EPG here is PRIORITY only: nothing in this module says whether a Film is eligible, ready or stale.
//
// THE FACTS (the accepted `predictionPriority`, plus the ending rank of ADR 0319). Over the valid shows of one Film in the window [now-72h, now+24h): Hot = any; `expires_in_ms` = latest start + 72h - now; `available` = a start that is past, or on the
// current Europe/Madrid day; rank 0 (Last Chance) = the deadline is at most 24h away, which implies a past start; rank 2 = the deadline is less than 3h away, too late to watch, so it follows the other Hot Films (ADR 0319); `earliest_start_ms` = the first start of the WHOLE publication, not of the window. `start` is the same earliest
// start for the Films that are not Hot. A Film whose earliest start lies inside the window is Hot by definition, so the start relation leaves it out and an ordered page steps over the window on index entries alone.
//
// IDENTITY. A row counts for the SURVIVOR of its `canonical_film_id` (forward walk over film_redirect, at most IDENTITY_MAX_REDIRECT_HOPS; a cycle or a longer chain has no survivor and counts for nobody) and only while EVERY
// typed reference of the row is a claim held by that survivor alone, trusted and not conflicting, as the resolver requires (decision 6). An unbound row (NULL) counts for nobody. An invalid row never hides a later valid one.
//   NOT checked here, because one page statement cannot carry the resolver's whole read-set: a competing claim on a reference the row does not name, the pair-veto ledger, the Film/Person marker and the capture guards. A Film
//   refused for its own retirement or its own conflicting claim is already ineligible in the admission relation. What is left can move a Film earlier or later in the order; it cannot make a Film eligible or change model input.
//
// TWO FORMS OF ONE RELATION. The planner reads a relation in two ways: it WALKS the driver in order, and it LOOKS UP one Film (every join and uniqueness probe). `sql` is the walk, from the published rows in start order; there
// `film_id` is computed through the redirects, so a lookup in it would read the whole run. `keyed` is the same relation written from `film.id`, through the by-film index. Both use the same validity text.
//
// The run ids and instants are written as escaped literals, so `binds` is empty: the planner repeats each relation in one statement, and D1 allows 100 binds.
import {readSchemaFact} from './schema-fact.js';
import {IDENTITY_MAX_REDIRECT_HOPS} from './film-aggregate-resolver.js';
import {AVAILABILITY_COLUMNS_PROBE_SQL} from './availability-reader.js';
import {effectiveRows,effectiveParams,resolveCarryOver} from './published-epg.js';
import {madridDayKey,madridInstant} from './domain/orchestration-policy.js';

const HOUR=3600000;
export const HOT_BACK_MS=72*HOUR;             // the accepted window and archive life (ADR 0114, filmIsHot)
export const HOT_AHEAD_MS=24*HOUR;
export const LAST_CHANCE_MS=24*HOUR;
export const ENDING_MS=3*HOUR;            // ADR 0319: a deadline closer than this ranks after every other Hot Film (rank 2)
export const PRIORITY_CARRY_MS=36*HOUR;       // ADR 0154 decision 3, inclusive

const literal=value=>typeof value==='number'?String(value):"'"+value.replace(/'/g,"''")+"'";
const inline=(sql,params)=>{let at=0;return sql.replace(/\?/g,()=>literal(params[at++]));};
const instant=(name,value)=>{if(!Number.isSafeInteger(value))throw new Error('availability_provider_'+name);return value;};
const runId=(name,value)=>{if(typeof value!=='string'||!value||value.includes('\u0000'))throw new Error('availability_provider_'+name);return value;};

// The survivor of a stored Film id: the end of its redirect chain, or NULL (cycle, or a chain longer than the bound).
// The Film itself is by far the common case and costs one key probe; only a redirect source is walked.
const survivorOf=id=>`CASE WHEN NOT EXISTS (SELECT 1 FROM film_redirect z WHERE z.from_id=${id}) THEN ${id} ELSE (WITH RECURSIVE up(id,n) AS (SELECT ${id},0 UNION ALL SELECT r.to_film_id,up.n+1 FROM up CROSS JOIN film_redirect r ON r.from_id=up.id WHERE up.n<${IDENTITY_MAX_REDIRECT_HOPS}) SELECT up.id FROM up WHERE NOT EXISTS (SELECT 1 FROM film_redirect z WHERE z.from_id=up.id) LIMIT 1) END`;
// The stored ids whose rows count for a Film: the Film and its redirect ancestors within the same bound.
const ancestorsOf=id=>`WITH RECURSIVE anc(id,n) AS (SELECT ${id},0 UNION ALL SELECT r.from_id,anc.n+1 FROM anc CROSS JOIN film_redirect r INDEXED BY film_redirect_by_target ON r.to_film_id=anc.id WHERE anc.n<${IDENTITY_MAX_REDIRECT_HOPS})`;
// Exactly one claim row of the value exists, and it is the Film's own settled one (own = 1, anything else adds 2, no row is NULL, hence IS).
const claimed=(row,column,scheme,film)=>`(${row}.${column} IS NULL OR (SELECT SUM(CASE WHEN x.film_id=${film} AND x.trusted=1 AND x.conflicting=0 THEN 1 ELSE 2 END) FROM film_external_id x INDEXED BY film_external_id_by_scheme_value WHERE x.scheme='${scheme}' AND x.value=${row}.${column}) IS 1)`;
const validFor=(row,film)=>`${claimed(row,'source_tmdb','tmdb',film)} AND ${claimed(row,'source_lid','letterboxd',film)}`;

// The clock of one evaluation. `availableBeforeMs`: every start from the window's edge up to the end of the Madrid day is past or today.
export function priorityClock(nowMs){
 const now=instant('now',nowMs),[year,month,day]=madridDayKey(now).split('-').map(Number);
 const tomorrow=new Date(Date.UTC(year,month-1,day+1)).toISOString().slice(0,10);
 return {nowMs:now,fromMs:now-HOT_BACK_MS,toMs:now+HOT_AHEAD_MS,availableBeforeMs:Math.min(madridInstant(tomorrow,0,0),now+HOT_AHEAD_MS)};
}

const runsOf=(programmeRunId,carryRunId)=>{
 const run=runId('run',programmeRunId),carry=carryRunId===null?null:runId('carry_run',carryRunId);
 if(carry===run)throw new Error('availability_provider_carry_run');
 return {run,carry};
};
// The rows of one publication: the pinned run, plus, while it waits for its replay, the Finds rows of the last replayed run by the published reader's own predicate (ADR 0267 decisions 1 and 5).
const countedRows=(run,carry)=>row=>carry===null?`${row}.programme_run_id=${literal(run)}`:`${inline(effectiveRows(row),effectiveParams(run,carry))} AND (${row}.programme_run_id=${literal(run)} OR ${row}.basis='discovery')`;

// The two relations of one publication at one instant. `carryRunId` is the last replayed run while the pinned run is not replayed.
// `withStarts:false` is the carried priority: the legacy carry keeps rank, expiry and availability and knows no show, so no start breaks a tie.
export function availabilityProviders({programmeRunId,nowMs,carryRunId=null,withStarts=true}={}){
 const {run,carry}=runsOf(programmeRunId,carryRunId),clock=priorityClock(nowMs);
 const counted=countedRows(run,carry);
 const inWindow=row=>`${row}.start_ms>=${clock.fromMs} AND ${row}.start_ms<${clock.toMs}`;
 const byRun='published_epg_show s INDEXED BY published_epg_show_by_generation',survivor=survivorOf('s.canonical_film_id');
 // one value over the valid rows of a Film, through the by-film index
 const over=(film,value,extra='')=>`(${ancestorsOf(film)} SELECT ${value} FROM anc CROSS JOIN published_epg_show e INDEXED BY published_epg_show_by_film WHERE e.canonical_film_id=anc.id AND ${counted('e')}${extra} AND ${validFor('e',film)})`;
 const window=film=>value=>over(film,value,' AND '+inWindow('e'));
 const rank=last=>`WHEN ${last}<${clock.nowMs+ENDING_MS-HOT_BACK_MS} THEN 2 WHEN ${last}<=${clock.nowMs+LAST_CHANCE_MS-HOT_BACK_MS} THEN 0 ELSE 1 END AS rank`;
 const facts=(last,first,earliest)=>`CASE ${rank(last)}, ${last}+${HOT_BACK_MS-clock.nowMs} AS expires_in_ms, CASE WHEN ${first}<${clock.availableBeforeMs} THEN 1 ELSE 0 END AS available, ${earliest} AS earliest_start_ms`;
 const earliest=film=>withStarts?over(film,'MIN(e.start_ms)'):'NULL',ofFilm=window('y.id');
 const current='NOT EXISTS (SELECT 1 FROM film_redirect z WHERE z.from_id=y.id)';
 // The whole publication in ONE pass: the rows are grouped by the three values validity depends on (stored Film id and the two references), so the survivor walk and the claim probes run once per group and not once per
 // show (AIR-891: per-row validation and the per-Film keyed form inside a whole-catalog statement read ~1.5M rows a page on production). `sql` of `hot` and `full` of `start` are this pass.
 const groups=`(SELECT s.canonical_film_id AS canonical_film_id, s.source_tmdb AS source_tmdb, s.source_lid AS source_lid, MIN(s.start_ms) AS earliest_ms, MAX(CASE WHEN ${inWindow('s')} THEN s.start_ms END) AS last_ms, MIN(CASE WHEN ${inWindow('s')} THEN s.start_ms END) AS first_ms FROM ${byRun} WHERE ${counted('s')} AND s.canonical_film_id IS NOT NULL GROUP BY 1,2,3)`;
 // CAST: an expression column has no affinity, and then SQLite builds no automatic index for the join by film id (a scan of the pass per Film)
 const groupSurvivor=survivorOf('g0.canonical_film_id');
 const onePassPerFilm=`SELECT CAST(${groupSurvivor} AS TEXT) AS film_id, MIN(g0.earliest_ms) AS earliest_ms, MAX(g0.last_ms) AS last_ms, MIN(g0.first_ms) AS first_ms FROM ${groups} g0 WHERE ${groupSurvivor} IS NOT NULL AND ${validFor('g0',groupSurvivor)} GROUP BY 1`;
 const hot={
  sql:`SELECT g.film_id AS film_id, ${facts('g.last_ms','g.first_ms',withStarts?'g.earliest_ms':'NULL')} FROM (${onePassPerFilm}) g WHERE g.last_ms IS NOT NULL`,binds:[],
  keyed:{sql:`SELECT y.id AS film_id, ${facts(ofFilm('MAX(e.start_ms)'),ofFilm('MIN(e.start_ms)'),earliest('y.id'))} FROM film y WHERE ${current} AND ${ofFilm('MIN(e.start_ms)')} IS NOT NULL`,binds:[]},
 };
 // The Hot Films alone, for the census counts: the same grouping and validity over the rows of the window only, so the rest of the publication is not walked.
 const windowGroups=`(SELECT s.canonical_film_id AS canonical_film_id, s.source_tmdb AS source_tmdb, s.source_lid AS source_lid FROM ${byRun} WHERE ${counted('s')} AND ${inWindow('s')} AND s.canonical_film_id IS NOT NULL GROUP BY 1,2,3)`;
 hot.members={sql:`SELECT DISTINCT CAST(${groupSurvivor} AS TEXT) AS film_id FROM ${windowGroups} g0 WHERE ${groupSurvivor} IS NOT NULL AND ${validFor('g0',groupSurvivor)}`,binds:[]};
 if(!withStarts)return {hot};
 const outside=value=>`${value} NOT BETWEEN ${clock.fromMs} AND ${clock.toMs-1}`;
 const start={
  sql:`SELECT ${survivor} AS film_id, s.start_ms AS earliest_start_ms FROM ${byRun} WHERE ${counted('s')} AND ${outside('s.start_ms')} AND ${survivor} IS NOT NULL AND ${validFor('s',survivor)} AND NOT EXISTS (${ancestorsOf(survivor)} SELECT 1 FROM anc CROSS JOIN published_epg_show e INDEXED BY published_epg_show_by_film WHERE e.canonical_film_id=anc.id AND ${counted('e')} AND e.start_ms<=s.start_ms AND (e.start_ms<s.start_ms OR e.rowid<s.rowid) AND ${validFor('e',survivor)})`,binds:[],
  keyed:{sql:`SELECT y.id AS film_id, ${earliest('y.id')} AS earliest_start_ms FROM film y WHERE ${current} AND ${outside(earliest('y.id'))}`,binds:[]},
  full:{sql:`SELECT g.film_id AS film_id, g.earliest_ms AS earliest_start_ms FROM (${onePassPerFilm}) g WHERE ${outside('g.earliest_ms')}`,binds:[]},
 };
 // A statement over many Films needs both relations: one pass carries both. A Film that is not Hot has no rank, and its earliest start is the whole publication's, which is the start relation's row.
 hot.full={sql:`SELECT g.film_id AS film_id, CASE WHEN g.last_ms IS NULL THEN NULL ${rank('g.last_ms')}, g.last_ms+${HOT_BACK_MS-clock.nowMs} AS expires_in_ms, CASE WHEN g.first_ms<${clock.availableBeforeMs} THEN 1 ELSE 0 END AS available, g.earliest_ms AS earliest_start_ms FROM (${onePassPerFilm}) g`,binds:[],carriesStarts:true};
 return {hot,start};
}

// Every row of the publication, classified once (a full pass over the run: an audit, not part of a selection). `stale`: attached, but with no survivor or with a reference that is not the survivor's own settled claim.
export function availabilityAuditSql({programmeRunId,carryRunId=null}={}){
 const {run,carry}=runsOf(programmeRunId,carryRunId),survivor=survivorOf('s.canonical_film_id'),valid=`(${survivor} IS NOT NULL AND ${validFor('s',survivor)})`;
 return `SELECT COUNT(*) AS total, COALESCE(SUM(s.canonical_film_id IS NULL),0) AS unbound, COALESCE(SUM(s.source_lid IS NULL AND s.source_tmdb IS NULL),0) AS reference_less, COALESCE(SUM(s.canonical_film_id IS NOT NULL AND NOT ${valid}),0) AS stale FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE ${countedRows(run,carry)('s')}`;
}

// ---- the state the relations are valid in -------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Unknown is typed and never reads as "nobody is Hot":
//   {status:'unavailable', reason}  the marker is not d1/open, no run is pinned, the by-film columns are absent, a read failed, or the pin moved during the read. There are NO providers.
//   {status:'neutral', reason}      the pinned run is not completed and no completed publication younger than 36 hours is proven (ADR 0154: every Film is neutral). There are NO providers.
//   {status:'ok', basis, ...}       `basis:'completed'`: the pinned run holds its completion certificate (ADR 0175); its age does not matter, as today. `basis:'carried'`: it does not, and the last completed publication is
//                                   honored. `coverage:'incomplete'` with `reasons` says that some rows of the source could not count, so a Film without a Hot row is NOT known to be cold.
//
// THE 36-HOUR CARRY, from published rows. The published tables keep the completion certificate for the pinned run only; for an earlier run they keep its publication time and its replay mark, and the mark is written only for a
// certified run. So the last PROVEN completed publication is the newest earlier replayed run. Its priority is frozen, as the queue froze it: it is evaluated at the instant the next run was published over it, and it is honored
// while now is at most 36 hours after its own publication. The queue counted from its first rebuild on that completed run, which is never earlier, so this carry never outlives the old one.
const STATE_SQL="SELECT a.mode AS mode, a.cutover AS cutover, a.programme_run_id AS run, a.generation AS generation, a.finalized_run_id AS finalized, g.published_at AS published_at, g.discovery_replayed_at AS replayed_at FROM published_epg_authority a LEFT JOIN published_epg_generation g ON g.programme_run_id=a.programme_run_id WHERE a.id=1";
const COVERAGE_SQL=`SELECT (SELECT g.published_at FROM published_epg_generation g WHERE g.programme_run_id=?) AS origin,
 (SELECT COUNT(*) FROM (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id=? LIMIT 1)) AS present,
 (SELECT COUNT(*) FROM json_each(?) j WHERE EXISTS (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_unbound_tmdb WHERE s.programme_run_id=j.value AND s.canonical_film_id IS NULL AND s.source_tmdb IS NOT NULL) OR EXISTS (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_unbound_lid WHERE s.programme_run_id=j.value AND s.canonical_film_id IS NULL AND s.source_lid IS NOT NULL)) AS unbound,
 (SELECT COUNT(*) FROM json_each(?) j WHERE EXISTS (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_reference_less WHERE s.programme_run_id=j.value AND s.source_lid IS NULL AND s.source_tmdb IS NULL)) AS reference_less`;
export async function readAvailabilityPriority(db,{nowMs,audit=false}={}){
 const now=instant('now',nowMs),first=async(sql,binds=[])=>db.prepare(sql).bind(...binds).first();
 const unavailable=reason=>({status:'unavailable',reason,providers:null}),neutral=(reason,pin)=>({status:'neutral',basis:'neutral',reason,providers:null,pin});
 try{
  if((await readSchemaFact(db,'published_epg.source_refs',async()=>Number((await first(AVAILABILITY_COLUMNS_PROBE_SQL))?.n),n=>n===2))!==2)return unavailable('availability_schema_absent');
  const state=await first(STATE_SQL);
  if(state?.mode!=='d1'||state.cutover!=='open')return unavailable('published_marker_invalid');
  if(!state.run)return unavailable('no_published_generation');
  const pin={programmeRunId:state.run,generation:Number(state.generation),certified:state.finalized===state.run,replayed:state.replayed_at!==null};
  // the newest earlier replayed run, or null when the pinned run is replayed itself (a replayed run is a certified one)
  const earlier=await resolveCarryOver({DB:db},state.run);
  const source=pin.certified?state.run:earlier,carryRunId=pin.certified?earlier:null;
  if(!source)return neutral('no_completed_publication',pin);
  const runs=JSON.stringify(carryRunId===null?[source]:[source,carryRunId]),found=await first(COVERAGE_SQL,[source,source,runs,runs]);
  let evaluatedAtMs=now,originMs=null;
  if(!pin.certified){
   originMs=Date.parse(found.origin||'');const replacedMs=Date.parse(state.published_at||'');
   if(!Number.isFinite(originMs)||!Number.isFinite(replacedMs))return neutral('carry_origin_unknown',pin);
   if(now-originMs>PRIORITY_CARRY_MS)return neutral('carry_expired',pin);
   evaluatedAtMs=Math.min(now,replacedMs);
  }
  const counts=audit?await first(availabilityAuditSql({programmeRunId:source,carryRunId})):null;
  // the reads above are several statements: they describe one publication only when the pin did not move between them
  if(JSON.stringify(await first(STATE_SQL))!==JSON.stringify(state))return unavailable('generation_moved');
  const reasons=[];
  if(!Number(found.present))reasons.push('empty_run');
  if(Number(found.unbound))reasons.push('unbound_rows');
  if(Number(found.reference_less))reasons.push('reference_less_run');
  if(pin.certified&&!pin.replayed)reasons.push('discovery_replay_pending');
  if(counts?.stale)reasons.push('stale_binding');
  return {status:'ok',basis:pin.certified?'completed':'carried',pin,programmeRunId:source,carryRunId,evaluatedAtMs,originMs,coverage:reasons.length?'incomplete':'known_only',reasons,...(counts?{counts}:{}),
   fence:JSON.stringify([state,earlier]),providers:availabilityProviders({programmeRunId:source,nowMs:evaluatedAtMs,carryRunId,withStarts:pin.certified})};
 }catch{return unavailable('canonical_read_unavailable');}
}
