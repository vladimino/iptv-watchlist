// AIR-1270 / ADR 0322 (Accepted): the shared domain rules of the derived "Airing Rarity" projection. Readers and writers use this module and nothing else to decide an answer:
// one cached schema readiness probe, one reliability evaluation, one predicate (a SQL condition for a statement BEFORE its LIMIT, and a keyed batch read over the same SQL).
// Read only. The maintenance writer is src/airing-rarity-maintenance.js, the history repair protocol src/airing-rarity-repair.js.
import {readSchemaFact} from './schema-fact.js';
import {madridDayKey,madridInstant} from './domain/orchestration-policy.js';

export const RARITY_WINDOW_DAYS=60;                    // Madrid days ending with today (owner decision)
export const RARITY_MAX_DAYS=5;                        // rare: at most this many airing days in the window
export const RARITY_MIN_COVERED_DAYS=45;
export const RARITY_KEPT_DAYS=RARITY_MAX_DAYS+1;       // recent_days holds at most this many
export const RARITY_ARCHIVE_MS=72*3600000;             // the archive a publication carries; also how long an episode stays current
export const RARITY_SUCCESS_MAX_AGE_MS=48*3600000;     // last success of the maintenance step and of the notification pass
export const RARITY_REFILL_AFTER_MS=60*24*3600000;     // a maintained publication older than this needs a refill
export const RARITY_REDIRECT_HOPS=8;                   // the identity contract's redirect depth bound (a test pins them)

// One database answer for both tables. A positive answer is a shared schema fact; an absent or partial schema is read every time.
export const RARITY_SCHEMA_PROBE_SQL="SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('film_airing_rarity','film_airing_rarity_state')";
export async function rarityTablesPresent(db){
 return readSchemaFact(db,'airing_rarity.tables',async()=>Number((await db.prepare(RARITY_SCHEMA_PROBE_SQL).first())?.n)===2);
}

// ADR 0322 phase 6: when the rare notifications were activated, or null (no tables, no state row, not activated). Only the owner-run activation sets it.
export const RARITY_ACTIVATED_SQL='SELECT activated_at FROM film_airing_rarity_state WHERE id=1';
export async function rarityActivatedAt(db){
 if(!(await rarityTablesPresent(db)))return null;
 return (await db.prepare(RARITY_ACTIVATED_SQL).first())?.activated_at??null;
}

// ---- Madrid days (keys are YYYY-MM-DD) ----
export const addDays=(day,n)=>new Date(Date.parse(day+'T12:00:00Z')+n*24*3600000).toISOString().slice(0,10);
export const dayStartMs=day=>madridInstant(day,0,0);
export const windowFirstDay=today=>addDays(today,1-RARITY_WINDOW_DAYS);

// ---- coverage ----
// Published generations that carry the Discovery replay mark, from a publication time on. Retained headers are enough (ADR 0314).
export const RARITY_MARKED_SQL="SELECT COALESCE(published_at,created_at) AS at FROM published_epg_generation WHERE phase='published' AND discovery_replayed_at IS NOT NULL AND COALESCE(published_at,created_at)>=?";
// The covered days in [from,to]: marked generations from strict_from_day on, the stored earlier days before it, never before the stored history.
export function coveredRarityDays({generations,strictFromDay,earlyDays,historySince,from,to}){
 const out=new Set(),first=historySince&&historySince>from?historySince:from;
 if(!strictFromDay)return out;
 for(const day of earlyDays)if(day<strictFromDay&&day>=first&&day<=to)out.add(day);
 for(const {at} of generations){
  const published=Date.parse(at);
  if(!Number.isFinite(published))continue;
  const last=madridDayKey(published);
  for(let day=madridDayKey(published-RARITY_ARCHIVE_MS);day<=last;day=addDays(day,1))if(day>=strictFromDay&&day>=first&&day<=to)out.add(day);
 }
 return out;
}
export const parseDays=text=>{try{const out=JSON.parse(text??'[]');return Array.isArray(out)?out.map(String):[];}catch{return [];}};

// ---- reliability ----
export const RARITY_RELIABILITY_SQL='SELECT s.fill_completed_at,s.needs_refill,s.repair_run,s.maintained_published_at,s.last_success_at,s.strict_from_day,s.early_covered_days,s.history_since,'
 +'(SELECT last_success_at FROM notification_pass WHERE id=1) AS pass_success_at FROM film_airing_rarity_state s WHERE s.id=1';
// {reliable,reason,nowMs,today,coveredDays}. Unreliable means every Film is `unknown` and a rarity filter answers unavailable, never an empty list. A read failure is thrown to the caller.
export async function readRarityReliability(db,{nowMs=Date.now()}={}){
 const today=madridDayKey(nowMs),no=(reason,extra={})=>({reliable:false,reason,nowMs,today,...extra});
 if(!(await rarityTablesPresent(db)))return no('schema_absent');
 const state=await db.prepare(RARITY_RELIABILITY_SQL).first();
 if(!state)return no('not_filled');
 const old=(value,max)=>!(nowMs-Date.parse(value??'')<=max);
 if(!state.fill_completed_at)return no('not_filled');
 if(Number(state.needs_refill))return no('needs_refill');
 if(state.repair_run!=null)return no('repair_in_progress');
 if(old(state.maintained_published_at,RARITY_REFILL_AFTER_MS))return no('publication_too_old');
 if(old(state.last_success_at,RARITY_SUCCESS_MAX_AGE_MS))return no('maintenance_late');
 if(old(state.pass_success_at,RARITY_SUCCESS_MAX_AGE_MS))return no('notification_pass_late');
 const from=windowFirstDay(today);
 const generations=(await db.prepare(RARITY_MARKED_SQL).bind(new Date(dayStartMs(from)).toISOString()).all()).results;
 const covered=coveredRarityDays({generations,strictFromDay:state.strict_from_day,earlyDays:parseDays(state.early_covered_days),historySince:state.history_since,from,to:today}).size;
 if(covered<RARITY_MIN_COVERED_DAYS)return no('coverage_thin',{coveredDays:covered});
 return {reliable:true,reason:null,nowMs,today,coveredDays:covered};
}

// ---- the predicate ----
const COLUMN=/^[A-Za-z_]+\.[A-Za-z_]+$/;
const PINNED='(SELECT programme_run_id FROM published_epg_authority WHERE id=1)';
// The answer of one Film, 'rare' | 'not_rare' | 'unknown', as a SQL expression over `column` (a table-qualified canonical Film id of the outer statement; NULL, an unresolved show key, is unknown).
// `knownShow` says the outer statement already selects only Films with a current or future show; else the pinned run is probed. Only for a RELIABLE context: the caller answers unavailable otherwise.
// Removed Films (ADR 0311) stay the caller's existing rule.
export function rarityAnswerSql(column,reliability,{knownShow=false}={}){
 if(!COLUMN.test(column))throw new Error('rarity_column_unqualified');
 if(!reliability?.reliable)throw new Error('rarity_unreliable');
 const {today,nowMs}=reliability;
 const show=knownShow?{sql:'1',params:[]}:{sql:'EXISTS (SELECT 1 FROM published_epg_show rar_w WHERE rar_w.canonical_film_id='+column+' AND rar_w.canonical_film_id IS NOT NULL AND rar_w.programme_run_id='+PINNED+' AND COALESCE(rar_w.end_ms,rar_w.start_ms)>?)',params:[nowMs]};
 const current='EXISTS (SELECT 1 FROM film_show_episode rar_e WHERE rar_e.film_id=rar_x.film_id AND rar_e.episode_at=rar_x.held_episode_at AND rar_e.last_show_start_ms>=?)';
 const currentFrom=nowMs-RARITY_ARCHIVE_MS;
 const sql='CASE WHEN '+column+' IS NULL THEN \'unknown\''
  +' WHEN EXISTS (SELECT 1 FROM film_airing_rarity rar_s WHERE rar_s.film_id='+column+' AND rar_s.stale=1) THEN \'unknown\''
  // A merge not yet folded in: a retired id behind this Film still has a row.
  +' WHEN EXISTS (WITH RECURSIVE rar_f(id,n) AS (SELECT r.from_id,1 FROM film_redirect r WHERE r.to_film_id='+column+' UNION ALL SELECT r.from_id,rar_f.n+1 FROM rar_f CROSS JOIN film_redirect r ON r.to_film_id=rar_f.id WHERE rar_f.n<'+RARITY_REDIRECT_HOPS+')'
  +' SELECT 1 FROM rar_f CROSS JOIN film_airing_rarity rar_r ON rar_r.film_id=rar_f.id) THEN \'unknown\''
  +' ELSE COALESCE((SELECT CASE WHEN rar_x.latest_day IS NULL AND NOT '+show.sql+' THEN \'unknown\''
  +' WHEN rar_x.held_state=\'rare\' AND rar_x.held_until>=? AND '+current+' THEN \'rare\''
  +' WHEN rar_x.rare_from IS NULL OR rar_x.rare_from<=? THEN \'rare\''
  +' WHEN rar_x.held_state=\'unknown\' AND '+current+' THEN \'unknown\''
  +' ELSE \'not_rare\' END FROM film_airing_rarity rar_x WHERE rar_x.film_id='+column+'),CASE WHEN '+show.sql+' THEN \'rare\' ELSE \'unknown\' END) END';
 return {sql,params:[...show.params,today,currentFrom,today,currentFrom,...show.params]};
}
// The filter: a condition of the statement that selects the page, before its LIMIT. Splice `sql` into WHERE and `params` at the same position.
export function rareFilterSql(column,reliability,options){
 const answer=rarityAnswerSql(column,reliability,options);
 return {sql:'('+answer.sql+")='rare'",params:answer.params};
}
// The keyed read of given canonical Film ids, over the same expression. {reliable,reason,films:Map id -> answer}; unreliable answers every id `unknown`.
export async function readFilmRarity(db,filmIds,{nowMs=Date.now(),knownShow=false,reliability=null}={}){
 const state=reliability??await readRarityReliability(db,{nowMs});
 const films=new Map(filmIds.map(id=>[id,'unknown']));
 if(state.reliable&&filmIds.length){
  const answer=rarityAnswerSql('j.value',state,{knownShow});
  const rows=(await db.prepare('SELECT j.value AS film_id,'+answer.sql+' AS answer FROM json_each(?) j').bind(...answer.params,JSON.stringify(filmIds)).all()).results;
  for(const row of rows)films.set(row.film_id,row.answer);
 }
 return {reliable:state.reliable,reason:state.reason,films};
}
