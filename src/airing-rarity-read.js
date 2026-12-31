// AIR-1272 / ADR 0322: the one rarity READER of the API and MCP answers, by canonical film.id. The answer (`rare` | `not_rare` | `unknown`) and the filter come from src/airing-rarity.js alone;
// this module adds the stored context of a known answer and maps the storage ids of list cards to their Film. Read only (ADR 0107): keyed reads of the projection, never of the airing history.
// Until the projection is reliable (schema absent, not filled, late, thin coverage) or when its read fails, a card carries NO `rarity` key, so every existing answer is unchanged.
import {database} from './film-person-authority.js';
import {RARITY_ARCHIVE_MS,RARITY_KEPT_DAYS,RARITY_MAX_DAYS,RARITY_WINDOW_DAYS,parseDays,rareFilterSql,readFilmRarity,readRarityReliability,windowFirstDay} from './airing-rarity.js';

// The stored context of given Films. `recent_days` holds the latest 6 distinct airing days, so a count of 6 inside the window means "at least 6".
// `episode` is the snapshot of the CURRENT show episode only (held_episode_at equals its episode_at and it is current).
export const RARITY_CONTEXT_SQL='SELECT r.film_id,r.recent_days,r.latest_day,r.held_state,r.held_from_day,r.held_previous_day,'
 +'EXISTS (SELECT 1 FROM film_show_episode e WHERE e.film_id=r.film_id AND e.episode_at=r.held_episode_at AND e.last_show_start_ms>=?) AS current_episode '
 +'FROM json_each(?) j CROSS JOIN film_airing_rarity r ON r.film_id=j.value';
// Canonical Films of storage ids: trusted, non-conflicting claims only (at most one Film per claim).
export const RARITY_CLAIMS_SQL="SELECT c.scheme,c.value,c.film_id FROM json_each(?) j CROSS JOIN film_external_id c ON c.scheme='tmdb' AND c.value=j.value AND c.trusted=1 AND c.conflicting=0"
 +" UNION ALL SELECT c.scheme,c.value,c.film_id FROM json_each(?) j CROSS JOIN film_external_id c ON c.scheme='letterboxd' AND c.value=j.value AND c.trusted=1 AND c.conflicting=0";

const refusedLog=reason=>{try{console.log(JSON.stringify({event:'rarity_read_failed',reason}));}catch{/* a log line is never part of the answer */}};
async function reliabilityOf(db,nowMs){
 if(!db||typeof db.prepare!=='function')return {reliable:false,reason:'schema_absent'};
 try{return await readRarityReliability(db,{nowMs});}
 catch{refusedLog('rarity_read_unavailable');return {reliable:false,reason:'rarity_read_unavailable'};}
}
function contextOf(status,row,reliability){
 if(status==='unknown')return {status};
 const from=windowFirstDay(reliability.today),days=parseDays(row?.recent_days),inWindow=days.filter(day=>day>=from&&day<=reliability.today),exact=inWindow.length<RARITY_KEPT_DAYS;
 const episode=row&&Number(row.current_episode)&&row.held_state!=='unknown'&&row.held_from_day?{startDay:row.held_from_day,previousAiringDay:row.held_previous_day??null,firstKnown:row.held_previous_day==null}:null;
 return {status,window:{days:RARITY_WINDOW_DAYS,maxRareDays:RARITY_MAX_DAYS,coveredDays:reliability.coveredDays,from,to:reliability.today,
   airingDays:inWindow.length,airingDaysExact:exact,firstAiringDay:exact&&inWindow.length?inWindow.reduce((a,b)=>a<b?a:b):null},
  lastAiringDay:row?.latest_day??null,...(episode?{episode}:{})};
}
async function contextRead(db,filmIds,reliability){
 const {films}=await readFilmRarity(db,filmIds,{reliability});
 const rows=(await db.prepare(RARITY_CONTEXT_SQL).bind(reliability.nowMs-RARITY_ARCHIVE_MS,JSON.stringify(filmIds)).all()).results;
 const byFilm=new Map(rows.map(row=>[row.film_id,row]));
 return new Map(filmIds.map(id=>[id,contextOf(films.get(id),byFilm.get(id),reliability)]));
}

// One Film for the film page: always an answer, `unknown` with the reason when the projection cannot give one.
export async function filmRarity(env,filmId,{nowMs=Date.now()}={}){
 const db=database(env),reliability=await reliabilityOf(db,nowMs);
 if(!reliability.reliable)return {state:'unavailable',status:'unknown',reason:reliability.reason};
 try{return {state:'present',...(await contextRead(db,[filmId],reliability)).get(filmId)};}
 catch{refusedLog('rarity_read_unavailable');return {state:'unavailable',status:'unknown',reason:'rarity_read_unavailable'};}
}
// Canonical Film ids -> rarity. null when the projection gives no answer.
export async function rarityByFilm(env,filmIds,{nowMs=Date.now()}={}){
 const ids=[...new Set(filmIds)];
 if(!ids.length)return null;
 const db=database(env),reliability=await reliabilityOf(db,nowMs);
 if(!reliability.reliable)return null;
 try{return await contextRead(db,ids,reliability);}
 catch{refusedLog('rarity_read_unavailable');return null;}
}
// Adds `rarity` to list cards keyed by storage ids (`tmdb_<n>`, a Letterboxd id, `film:…`) with an optional `tmdbId`: three keyed reads for the whole list. A card whose claims name no
// one Film is `unknown`. Mutates the cards it is given.
export async function attachRarity(env,cards,{nowMs=Date.now()}={}){
 if(!cards?.length)return;
 const db=database(env),reliability=await reliabilityOf(db,nowMs);
 if(!reliability.reliable)return;
 try{
  const keys=cards.map(card=>{
   const id=String(card?.id??''),own=/^tmdb_([1-9]\d{0,11})$/.exec(id),tmdb=card?.tmdbId!=null?String(card.tmdbId):own?.[1]??null;
   return {card,film:id.startsWith('film:')?id:null,tmdb,lid:own||id.startsWith('film:')?null:id||null};
  });
  const claims=(await db.prepare(RARITY_CLAIMS_SQL).bind(JSON.stringify(keys.map(key=>key.tmdb).filter(Boolean)),JSON.stringify(keys.map(key=>key.lid).filter(Boolean))).all()).results;
  const owner=new Map(claims.map(row=>[row.scheme+':'+row.value,row.film_id]));
  for(const key of keys){
   const found=new Set([key.film,key.tmdb&&owner.get('tmdb:'+key.tmdb),key.lid&&owner.get('letterboxd:'+key.lid)].filter(Boolean));
   key.filmId=found.size===1?[...found][0]:null;
  }
  const ids=[...new Set(keys.map(key=>key.filmId).filter(Boolean))],answers=ids.length?await contextRead(db,ids,reliability):new Map();
  for(const key of keys)key.card.rarity=answers.get(key.filmId)??{status:'unknown'};
 }catch{refusedLog('rarity_read_unavailable');}
}
// Which of the given Films are `rare`, by one set statement (a whole «Программа» window). null when the projection gives no answer.
export async function rareFilmsOf(env,filmIds,{nowMs=Date.now()}={}){
 const db=database(env),reliability=await reliabilityOf(db,nowMs);
 if(!reliability.reliable)return null;
 try{
  const where=rareFilterSql('j.value',reliability);
  const rows=(await db.prepare('SELECT j.value AS film_id FROM json_each(?) j WHERE '+where.sql).bind(JSON.stringify(filmIds),...where.params).all()).results;
  return new Set(rows.map(row=>row.film_id));
 }catch{refusedLog('rarity_read_unavailable');return null;}
}
// The stored answer of each given canonical Film (`rare` | `not_rare` | `unknown`), for a statistic. {available:false,reason} when the projection cannot answer.
export async function rarityStatuses(env,filmIds,{nowMs=Date.now()}={}){
 const db=database(env),reliability=await reliabilityOf(db,nowMs);
 if(!reliability.reliable)return {available:false,reason:reliability.reason};
 try{return {available:true,films:(await readFilmRarity(db,filmIds,{reliability})).films};}
 catch{refusedLog('rarity_read_unavailable');return {available:false,reason:'rarity_read_unavailable'};}
}
// The filter of a page statement. {available:false,reason} when the projection cannot answer (the caller refuses, never an empty list), else {available:true,predicate:{sql,params},where(column)}.
export async function rarityFilter(env,{nowMs=Date.now()}={}){
 const reliability=await reliabilityOf(database(env),nowMs);
 return reliability.reliable?{available:true,where:column=>rareFilterSql(column,reliability)}:{available:false,reason:reliability.reason};
}
