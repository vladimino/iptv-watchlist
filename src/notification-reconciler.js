// AIR-1070 / ADR 0291 (Accepted), stage 1: the one level-triggered reconciling step of the Notification Center. It keeps one `film_show_episode` row per canonical Film and appends the reasons
// `anticipated` and `find` to one notification per (Film, episode). No persons, no rare guest, no API, no UI.
//
// Inert unless the Worker variable NOTIFICATIONS is exactly `on`: with any other value nothing is read and nothing is written. Input is `readGuideWindow`; an `unavailable` answer writes nothing.
// Everything it reads is an owning domain (published EPG, film_redirect, film_external_id, anticipation, Personal, Watchlist, Predictions); it writes only its own tables of migration 0099.
// No foreign key to `film`: merges are resolved through `film_redirect` here (episode rows of one survivor are combined, notifications are looked up across the retired ids).
import {database,many,one} from './film-person-authority.js';
import {readGuideWindow} from './availability-reader.js';
import {anticipationPresent,listAnticipated} from './film-anticipation.js';
import {readFactAuthorities,watchedFilmSql} from './person-film-facts.js';
import {createPredictionReadFacade,DORMANT_ROUTE,MAX_FILMS_PER_CALL} from './film-prediction-read-facade.js';
import {madridDayKey} from './domain/orchestration-policy.js';

export const NOTIFICATION_PAUSE_MS=48*3600000;   // ADR 0291 section 5, provisional
export const NOTIFICATION_GAP_DAYS=14;            // ADR 0291 section 3: covered Madrid days without a known show
export const NOTIFICATION_FIND_RATING=4.5;
export const NOTIFICATION_FIND_HIGH_RATING=4.0;
const COVERED_BEFORE_MS=72*3600000;
// A generation can cover days up to 7 days after it was published: older ones cannot reach a gap that starts after the last known show.
const GENERATION_REACH_MS=9*24*3600000;
export const NOTIFICATION_REDIRECT_HOPS=8;   // the identity contract's redirect depth bound (a test pins the two)
const BULK_ROWS=2000;       // Films per bound JSON parameter: an engineering batch size, never a limit
const BATCH_STATEMENTS=90;    // statements per D1 batch of the Films that get a reason
const SUBJECT='';             // `anticipated` and `find` have no subject

const STATE_SQL='SELECT baseline_at,last_success_at FROM notification_pass WHERE id=1';
const SETTINGS_SQL='SELECT kind,enabled,enabled_at FROM notification_setting';
const GENERATION_SQL='SELECT published_at,created_at FROM published_epg_generation WHERE programme_run_id=?';
// The retired ids behind each Film (itself excluded), by the existing film_redirect_by_target index.
const FAMILY_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.from_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.to_film_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') SELECT root,id FROM f WHERE depth>0';
const EPISODE_SQL='SELECT film_id,episode_at,silent,last_show_start_ms,merged_episode_ats FROM film_show_episode WHERE film_id IN (SELECT value FROM json_each(?))';
const claim=(scheme,column)=>'(s.'+column+' IS NULL OR EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=p.root AND e.scheme=\''+scheme+'\' AND e.value=s.'+column+' AND e.trusted=1 AND e.conflicting=0))';
// The latest ACCEPTED stored show of each Film (or of a Film merged into it) before the given start. A stale attachment (a source reference the Film does not hold) does not count.
const HISTORY_SQL="WITH p(root,id,before) AS (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?)) "
 +'SELECT p.root AS root,MAX(s.start_ms) AS start FROM p CROSS JOIN published_epg_show s ON s.canonical_film_id=p.id AND s.canonical_film_id IS NOT NULL '
 +'WHERE s.start_ms<p.before AND '+claim('letterboxd','source_lid')+' AND '+claim('tmdb','source_tmdb')+' GROUP BY p.root';
const COVERAGE_SQL="SELECT COALESCE(g.published_at,g.created_at) AS at,(SELECT MAX(start_ms) FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=g.programme_run_id) AS maxStart "
 +"FROM published_epg_generation g WHERE g.phase='published' AND g.discovery_replayed_at IS NOT NULL AND COALESCE(g.published_at,g.created_at)>=?";
const FIND_DONE_SQL="SELECT DISTINCT n.film_id AS film_id FROM notification n JOIN notification_reason r ON r.notification_id=n.id AND r.kind='find' WHERE n.film_id IN (SELECT value FROM json_each(?))";
const NOTES_SQL='SELECT n.id,n.film_id,n.episode_at,(SELECT json_group_array(r.kind) FROM notification_reason r WHERE r.notification_id=n.id) AS kinds FROM notification n WHERE n.film_id IN (SELECT value FROM json_each(?))';
const VIEWED_SQL='SELECT j.value AS film_id FROM json_each(?) j WHERE '+watchedFilmSql('j.value')+' OR EXISTS (SELECT 1 FROM personal_viewing v WHERE v.film_id=j.value)';
const LISTED_SQL='SELECT film_id FROM watchlist_film WHERE film_id IN (SELECT value FROM json_each(?))';
const PREDICTION_AUTHORITY_SQL='SELECT mode FROM prediction_domain_authority WHERE id=1';
// The legacy Predictions authority: pointers are keyed by storage ids, the Film's own trusted claims. With two pointers the latest wins.
const LEGACY_PREDICTION_SQL="SELECT e.film_id AS film_id,p.predicted_rating AS rating,json_extract(p.display_json,'$.confidence') AS confidence,p.updated_at AS updatedAt "
 +"FROM film_external_id e CROSS JOIN prediction_pointer p ON p.film_id=CASE e.scheme WHEN 'tmdb' THEN 'tmdb_'||e.value ELSE e.value END "
 +"WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('letterboxd','tmdb') AND e.trusted=1 AND e.conflicting=0";

const iso=ms=>new Date(ms).toISOString();
const list=ids=>JSON.stringify(ids);
const chunks=(items,size)=>Array.from({length:Math.ceil(items.length/size)},(_,at)=>items.slice(at*size,at*size+size));
async function manyFor(db,sql,items){
 const out=[];
 for(const part of chunks(items,BULK_ROWS))out.push(...await many(db,sql,[list(part)]));
 return out;
}

// Covered Madrid days: every day from the day of (published_at - 72 h) to the day of the latest show start of a published and replayed generation.
const nextDay=key=>new Date(Date.parse(key+'T12:00:00Z')+24*3600000).toISOString().slice(0,10);
export function coveredDays(generations){
 const days=new Set();
 for(const {at,maxStart} of generations){
  const from=Date.parse(at);
  if(!Number.isFinite(from)||maxStart==null)continue;
  const last=madridDayKey(Number(maxStart));
  for(let day=madridDayKey(from-COVERED_BEFORE_MS);day<=last;day=nextDay(day))days.add(day);
 }
 return days;
}
export function coveredBetween(days,fromMs,toMs){
 const from=madridDayKey(fromMs),to=madridDayKey(toMs);
 let count=0;
 for(const day of days)if(day>from&&day<to)count++;
 return count;
}

const parseAts=value=>{if(!value)return [];try{const parsed=JSON.parse(value);return Array.isArray(parsed)?parsed.map(String):[];}catch{return [];}};
// ADR 0291 section 7: the episode rows of one surviving Film become one. The maximum start wins with its episode_at and silent (a tie: silent, then the earlier time).
export function combineEpisodes(rows){
 const [head,...rest]=[...rows].sort((a,b)=>b.last-a.last||b.silent-a.silent||(a.episodeAt<b.episodeAt?-1:a.episodeAt>b.episodeAt?1:0));
 const merged=new Set([...head.merged,...rest.flatMap(row=>[row.episodeAt,...row.merged])]);
 merged.delete(head.episodeAt);
 return {episodeAt:head.episodeAt,silent:head.silent,last:head.last,merged:[...merged].sort()};
}

// The Predictions answer by canonical film id through the authority-routed facade. This module does not choose the authority: `readRoute` is the caller's seam.
async function predictionsOf(env,filmIds,{readRoute=DORMANT_ROUTE,repository=null}={}){
 const db=database(env);
 const legacy={async current(ids){
  if((await one(db,PREDICTION_AUTHORITY_SQL))?.mode!=='d1')return Object.fromEntries(ids.map(id=>[id,{state:'unknown',reason:'prediction_domain_not_authoritative'}]));
  const best=new Map();
  for(const row of await many(db,LEGACY_PREDICTION_SQL,[list(ids)])){const held=best.get(row.film_id);if(!held||row.updatedAt>held.updatedAt)best.set(row.film_id,row);}
  return Object.fromEntries(ids.map(id=>{const row=best.get(id);return [id,row?{state:'present',predictedRating:row.rating,confidence:row.confidence}:{state:'absent'}];}));
 }};
 const facade=createPredictionReadFacade({repository,legacy,readRoute});
 const out={};
 for(const part of chunks(filmIds,Math.min(BULK_ROWS,MAX_FILMS_PER_CALL)))Object.assign(out,(await facade.current(part)).films);
 return out;
}
const isFind=answer=>answer?.state==='present'&&(answer.predictedRating>=NOTIFICATION_FIND_RATING||(answer.predictedRating>=NOTIFICATION_FIND_HIGH_RATING&&answer.confidence==='high'));

// The reasons true now for the Films whose episode may carry them. An authority that cannot be read skips its kind for this pass.
async function reasonsOf(env,{films,enabledAfter,predictions}){
 const db=database(env),reasons=new Map(),skipped=[];
 const add=(filmId,kind,details)=>{if(!reasons.has(filmId))reasons.set(filmId,[]);reasons.get(filmId).push({kind,details:{...details,firstShow:films.get(filmId).firstShow}});};
 const eligible=kind=>{const after=enabledAfter.get(kind);return after===null?[]:[...films].filter(([,film])=>!film.silent&&film.episodeAt>after);};

 const anticipated=eligible('anticipated');
 if(anticipated.length){
  try{
   if(await anticipationPresent(env)){
    const active=new Map((await listAnticipated(env)).map(item=>[item.filmId,item.subscribedAt]));
    for(const [filmId,film] of anticipated){
     const subscribedAt=active.get(filmId);
     if(subscribedAt!==undefined&&Date.parse(film.episodeAt)>Date.parse(subscribedAt))add(filmId,'anticipated',{subscribedAt});
    }
   }
  }catch{skipped.push('anticipated');}
 }

 const open=eligible('find');
 if(open.length){
  try{
   const done=new Set((await manyFor(db,FIND_DONE_SQL,open.flatMap(([,film])=>film.family))).map(row=>row.film_id));
   let candidates=open.filter(([,film])=>!film.family.some(id=>done.has(id))).map(([filmId])=>filmId);
   const authorities=await readFactAuthorities(env);
   if(!authorities.personal.ok||!authorities.watchlist.ok)throw new Error('facts_unavailable');
   const answers=await predictionsOf(env,candidates,predictions);
   if(candidates.length&&candidates.every(id=>answers[id]?.state==='unknown'))throw new Error('predictions_unavailable');
   candidates=candidates.filter(id=>isFind(answers[id]));
   if(candidates.length){
    const ids=candidates.flatMap(id=>films.get(id).family);
    const viewed=new Set((await manyFor(db,VIEWED_SQL,ids)).map(row=>row.film_id));
    const listed=new Set((await manyFor(db,LISTED_SQL,ids)).map(row=>row.film_id));
    for(const filmId of candidates){
     if(films.get(filmId).family.some(id=>viewed.has(id)||listed.has(id)))continue;
     add(filmId,'find',{predictedRating:answers[filmId].predictedRating,confidence:answers[filmId].confidence});
    }
   }
  }catch{skipped.push('find');}
 }
 return {reasons,skipped};
}

// ---- writes ----
// Every notification statement is conditioned on the episode still being the one the pass decided on (compare-and-set) and on the reason not existing anywhere in the Film family,
// so a repeat or an overlapping pass adds nothing. `find` is once per Film ever; `anticipated` once per episode (with the values a merge kept).
const CAS_SQL='EXISTS (SELECT 1 FROM film_show_episode WHERE film_id=? AND episode_at=? AND silent=0)';
const absent=(film,kind)=>({
 sql:'NOT EXISTS (SELECT 1 FROM notification x JOIN notification_reason r ON r.notification_id=x.id WHERE x.film_id IN (SELECT value FROM json_each(?)) AND r.kind=? AND r.subject_id=?'
  +(kind==='find'?'':' AND x.episode_at IN (SELECT value FROM json_each(?))')+')',
 params:[list(film.family),kind,SUBJECT,...(kind==='find'?[]:[list([film.episodeAt,...film.merged])])],
});
function reasonStatements(filmId,film,reasons,notes,now){
 const cas=[filmId,film.episodeAt],ats=[film.episodeAt,...film.merged];
 const own=notes.filter(note=>film.family.includes(note.film_id)&&ats.includes(note.episode_at));
 const fresh=reasons.filter(reason=>!(reason.kind==='find'?notes.filter(note=>film.family.includes(note.film_id)):own).some(note=>note.kinds.includes(reason.kind)));
 if(!fresh.length)return [];
 const target=own.sort((a,b)=>(b.film_id===filmId&&b.episode_at===film.episodeAt)-(a.film_id===filmId&&a.episode_at===film.episodeAt)||a.id-b.id)[0];
 const statements=[];
 if(!target){
  const guards=fresh.map(reason=>absent(film,reason.kind));
  statements.push(['INSERT OR IGNORE INTO notification (film_id,episode_at,created_at) SELECT ?,?,? WHERE '+CAS_SQL+' AND ('+guards.map(guard=>guard.sql).join(' OR ')+')',
   [filmId,film.episodeAt,now,...cas,...guards.flatMap(guard=>guard.params)]]);
 }
 for(const reason of fresh){
  const guard=absent(film,reason.kind);
  statements.push(['INSERT OR IGNORE INTO notification_reason (notification_id,kind,subject_id,added_at,details_json) SELECT n.id,?,?,?,? FROM notification n WHERE '
   +(target?'n.id=?':'n.film_id=? AND n.episode_at=?')+' AND '+CAS_SQL+' AND '+guard.sql,
   [reason.kind,SUBJECT,now,JSON.stringify(reason.details),...(target?[target.id]:[filmId,film.episodeAt]),...cas,...guard.params]]);
 }
 return statements;
}

const mergedValue=merged=>merged.length?JSON.stringify(merged):null;
const INSERT_SQL="INSERT INTO film_show_episode (film_id,episode_at,silent,last_show_start_ms,merged_episode_ats) SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]') FROM json_each(?) WHERE true ON CONFLICT(film_id) DO NOTHING";
// The compare-and-set of an existing row: it changes only while it still holds the episode the pass read; last_show_start_ms never moves back.
const UPDATE_SQL="UPDATE film_show_episode SET episode_at=json_extract(v.value,'$[1]'),silent=json_extract(v.value,'$[2]'),last_show_start_ms=MAX(last_show_start_ms,json_extract(v.value,'$[3]')),merged_episode_ats=json_extract(v.value,'$[4]') "
 +"FROM json_each(?) v WHERE film_show_episode.film_id=json_extract(v.value,'$[0]') AND film_show_episode.episode_at=json_extract(v.value,'$[5]')";
const COMBINE_SQL='INSERT INTO film_show_episode (film_id,episode_at,silent,last_show_start_ms,merged_episode_ats) VALUES (?,?,?,?,?) ON CONFLICT(film_id) DO UPDATE SET episode_at=excluded.episode_at,silent=excluded.silent,last_show_start_ms=excluded.last_show_start_ms,merged_episode_ats=excluded.merged_episode_ats WHERE excluded.last_show_start_ms>=film_show_episode.last_show_start_ms';
const DELETE_SQL='DELETE FROM film_show_episode WHERE film_id IN (SELECT value FROM json_each(?))';
const rowOf=(filmId,film)=>[filmId,film.episodeAt,film.silent,film.last,mergedValue(film.merged)];

async function write(db,films,reasons,notes,now){
 const inserts=[],updates=[],groups=[];
 for(const [filmId,film] of films){
  const own=reasons.has(filmId)?reasonStatements(filmId,film,reasons.get(filmId),notes,now):[];
  const changed=!film.stored||film.stored.episodeAt!==film.episodeAt||film.stored.silent!==film.silent||film.last>film.stored.last||mergedValue(film.stored.merged)!==mergedValue(film.merged);
  const episode=[];
  if(film.retired.length)episode.push([COMBINE_SQL,rowOf(filmId,film)],[DELETE_SQL,[list(film.retired)]]);
  else if(changed){
   const row=rowOf(filmId,film);
   if(!own.length){if(film.stored)updates.push([...row,film.stored.episodeAt]);else inserts.push(row);}
   else episode.push(film.stored?[UPDATE_SQL,[list([[...row,film.stored.episodeAt]])]]:[INSERT_SQL,[list([row])]]);
  }
  // One Film's episode and notification go into one batch.
  if(episode.length||own.length)groups.push([...episode,...own]);
 }
 const statements=[...chunks(inserts,BULK_ROWS).map(rows=>[[INSERT_SQL,[list(rows)]]]),...chunks(updates,BULK_ROWS).map(rows=>[[UPDATE_SQL,[list(rows)]]]),...groups];
 let batch=[],batches=0;
 const flush=async()=>{if(!batch.length)return;await db.batch(batch.map(([sql,params])=>db.prepare(sql).bind(...params)));batch=[];batches++;};
 for(const group of statements){
  if(batch.length+group.length>BATCH_STATEMENTS)await flush();
  batch.push(...group);
 }
 await flush();
 return {episodes:inserts.length+updates.length+groups.length,batches};
}

async function pass(env,{nowMs,predictions,read}){
 const db=database(env),now=iso(nowMs);
 const state=await one(db,STATE_SQL);
 const window=await read(env,{nowMs});
 if(window.status!=='ok'&&window.status!=='partial')return {outcome:'window_unavailable',reason:window.reason??null};
 const mode=!state?'baseline':nowMs-Date.parse(state.last_success_at)>NOTIFICATION_PAUSE_MS?'rebaseline':'normal';
 if(mode!=='normal'&&window.reasons.includes('replay_not_complete'))return {outcome:'awaiting_replay',mode};

 const shows=new Map();
 for(const show of window.shows){
  const held=shows.get(show.filmId);
  if(!held)shows.set(show.filmId,{earliest:show.startMs,latest:show.startMs,firstShow:{startMs:show.startMs,channelId:show.channelId,channel:show.channel}});
  else held.latest=Math.max(held.latest,show.startMs);
 }
 const ids=[...shows.keys()];
 const family=new Map(ids.map(id=>[id,[id]]));
 for(const row of await manyFor(db,FAMILY_SQL,ids))family.get(row.root).push(row.id);
 const stored=new Map((await manyFor(db,EPISODE_SQL,[...family.values()].flat())).map(row=>[row.film_id,{filmId:row.film_id,episodeAt:row.episode_at,silent:Number(row.silent),last:Number(row.last_show_start_ms),merged:parseAts(row.merged_episode_ats)}]));

 const films=new Map(),probes=[];
 for(const [filmId,show] of shows){
  const own=family.get(filmId),rows=own.map(id=>stored.get(id)).filter(Boolean),retired=rows.filter(row=>row.filmId!==filmId).map(row=>row.filmId);
  const held=rows.length?combineEpisodes(rows):null;
  const film={...show,family:own,retired,stored:stored.get(filmId)??null,held,merged:held?.merged??[]};
  films.set(filmId,film);
  // The gap rule needs stored history only for a Film with no row (never in a baseline or a rebaseline) or whose earliest show starts after everything known.
  if(held?show.earliest>held.last:mode==='normal')for(const id of own)probes.push([filmId,id,show.earliest]);
 }
 const history=new Map();
 for(const part of chunks(probes,BULK_ROWS))for(const row of await many(db,HISTORY_SQL,[list(part)])){
  if(row.start!=null)history.set(row.root,Math.max(history.get(row.root)??0,Number(row.start)));
 }
 // The start the gap is measured from, or null when there is no gap to measure.
 const gapFrom=(filmId,film)=>{
  const before=history.get(filmId);
  if(!film.held)return before??null;
  return film.earliest>film.held.last&&!(before>film.held.last)?film.held.last:null;
 };
 const froms=[...films].map(([filmId,film])=>gapFrom(filmId,film)).filter(value=>value!=null);
 const days=froms.length?coveredDays(await many(db,COVERAGE_SQL,[iso(froms.reduce((a,b)=>Math.min(a,b))-GENERATION_REACH_MS)])):new Set();
 const generation=await one(db,GENERATION_SQL,[window.marker.programmeRunId]);
 const published=Date.parse(generation?.published_at??generation?.created_at??'');
 if(!Number.isFinite(published))return {outcome:'generation_unreadable',mode};
 const generationAt=iso(published);

 for(const [filmId,film] of films){
  const held=film.held,from=gapFrom(filmId,film),gap=from!=null&&coveredBetween(days,from,film.earliest)>=NOTIFICATION_GAP_DAYS;
  film.last=Math.max(held?.last??0,film.latest);
  if(mode!=='normal'){
   film.silent=1;
   film.episodeAt=held&&!(mode==='rebaseline'&&gap)?held.episodeAt:now;
   if(held&&mode==='rebaseline'&&gap)film.merged=[];
  }else if(gap||(!held&&!history.has(filmId))){
   film.silent=0;film.episodeAt=generationAt;film.merged=[];
  }else if(held){
   film.silent=held.silent;film.episodeAt=held.episodeAt;
  }else{
   film.silent=1;film.episodeAt=now;
  }
 }

 let reasons=new Map(),skipped=[],notes=[];
 if(mode==='normal'){
  const settings=new Map((await many(db,SETTINGS_SQL)).map(row=>[row.kind,row]));
  const enabledAfter=new Map(['anticipated','find'].map(kind=>{
   const setting=settings.get(kind);
   if(setting&&!setting.enabled)return [kind,null];
   return [kind,setting?.enabled_at>state.baseline_at?setting.enabled_at:state.baseline_at];
  }));
  ({reasons,skipped}=await reasonsOf(env,{films,enabledAfter,predictions}));
  if(reasons.size)notes=(await manyFor(db,NOTES_SQL,[...reasons.keys()].flatMap(id=>films.get(id).family))).map(row=>({...row,kinds:JSON.parse(row.kinds)}));
 }
 const written=await write(db,films,reasons,notes,now);
 // Written last: a partial pass is completed by the next one, and only a complete baseline is recorded as one.
 await db.prepare('INSERT INTO notification_pass (id,baseline_at,last_success_at) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET last_success_at=MAX(last_success_at,excluded.last_success_at)').bind(now,now).run();
 return {outcome:'ok',mode,window:window.status,films:films.size,...written,filmsWithReasons:reasons.size,skipped};
}

// The hourly entry. `predictions` is {readRoute,repository} of the Predictions seam; `read` is the window reader. One typed log line per pass while the flag is on; no film id or title in it.
export async function reconcileNotifications(env,{now=Date.now(),predictions={},read=readGuideWindow,log=line=>console.log(line)}={}){
 if(env?.NOTIFICATIONS!=='on')return {outcome:'disabled'};
 const started=Date.now();
 let result;
 try{result=await pass(env,{nowMs:now,predictions,read});}
 catch(error){result={outcome:'failed',reason:String(error?.message||error).slice(0,160)};}
 log(JSON.stringify({event:'notification_pass',...result,ms:Date.now()-started}));
 return result;
}
