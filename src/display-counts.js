// ADR 0315. The one stored summary of display counts: the table probe, the only statement that writes it, the reads and the shared percentage.
// The writer is the summary step of the scheduled handler (`refreshDisplayCounts`); every reader here is a pure SELECT (ADR 0107).
// An absent table is the proven inert state: the callers keep their computation on read. Stored counts are for display only; nothing chooses work by them.
import {readSchemaFact} from './schema-fact.js';

export const DISPLAY_COUNTS_MAX_AGE_MS=60*60000;
export const DISPLAY_COUNTS_STALE_FACTOR=3;
export const CATALOGUE_COUNTS=['total','watched','rated','watchlist','confirmedFilms','currentPredictions','stalePredictions','noPrediction','windowTotal','windowWithoutPrediction','offWindowTotal','offWindowPending'];

// The one percentage of two stored counts: none when either is unknown or the total is zero; 100 only when every one of them is counted.
export function displayPercent(current,total){
 if(!Number.isInteger(current)||!Number.isInteger(total)||total<=0)return null;
 if(current===total)return 100;
 const tenths=Math.round(current/total*1000);
 return tenths>=1000?99.9:tenths/10;
}

// True only for a proven table. A failed probe is false, so a read error before the apply changes nothing.
export async function displayCountsInstalled(env){
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function')return false;
 try{
  return await readSchemaFact(db,'display_count_summary',async()=>{
   const result=await db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='display_count_summary'").all();
   return Number(result?.results?.[0]?.n)===1;
  });
 }catch{return false;}
}

const validCounts=counts=>!!counts&&typeof counts==='object'&&CATALOGUE_COUNTS.every(name=>Number.isInteger(counts[name])&&counts[name]>=0);

// {state:'absent'} no table, {state:'empty'} no row yet, {state:'unreadable'} a row that cannot be trusted (unknown, never zero), or {state:'ok',computedAt,profileVersion,counts,stale}.
export async function readCatalogueCounts(env,now=Date.now()){
 if(!(await displayCountsInstalled(env)))return {state:'absent'};
 try{
  const result=await env.DB.prepare("SELECT computed_at,profile_version,counts_json FROM display_count_summary WHERE count_group='catalogue'").all();
  if(!result||result.success===false||!Array.isArray(result.results))return {state:'unreadable'};
  const row=result.results[0];
  if(!row)return {state:'empty'};
  const counts=JSON.parse(row.counts_json),at=Date.parse(row.computed_at);
  if(!validCounts(counts)||!Number.isFinite(at))return {state:'unreadable'};
  return {state:'ok',computedAt:row.computed_at,profileVersion:row.profile_version??null,counts,stale:now-at>DISPLAY_COUNTS_STALE_FACTOR*DISPLAY_COUNTS_MAX_AGE_MS};
 }catch{return {state:'unreadable'};}
}

// Replaces the group as a whole; incomplete counts are refused and keep the previous row. A slower, older computation never overwrites a newer one.
export async function writeCatalogueCounts(env,{counts,computedAt,profileVersion=null}){
 if(!validCounts(counts))throw new Error('display_counts_incomplete');
 await env.DB.prepare("INSERT INTO display_count_summary (count_group,computed_at,profile_version,counts_json) VALUES ('catalogue',?,?,?) ON CONFLICT(count_group) DO UPDATE SET computed_at=excluded.computed_at,profile_version=excluded.profile_version,counts_json=excluded.counts_json WHERE excluded.computed_at>=display_count_summary.computed_at")
  .bind(computedAt,Number.isInteger(profileVersion)?profileVersion:null,JSON.stringify(Object.fromEntries(CATALOGUE_COUNTS.map(name=>[name,counts[name]])))).run();
}
