// Which «Начал просмотр» marks a later viewing or rating has finished. READ ONLY: the clear itself is the `finished` removal of POST /api/started (src/worker.js, no Event),
// run by the hourly Worker tick for newly arrived facts and by scripts/started-finished-backfill.mjs for the older ones. Contract: docs/reference/domain/film-search.md.
//
// `day` is the Europe/Madrid calendar day of the mark's `startedAt`; Diary dates have no time. A fact finishes a mark when it is:
//  - a Diary viewing dated `day` or later, first observed after `startedAt` (a rewatch begun after a viewing already seen that day survives);
//  - a rating or watched=1 from the owner, a film page or the watchlist removal lookup observed after `startedAt`;
//  - a Diary fact dated after `day`, or dated `day` and read (`ingested_at`) after `startedAt`;
//  - an export fact whose viewing date (`effective_on`) is `day` or later, observed after `startedAt`;
//  - a films-list rating only when it CHANGED a stored rating after `startedAt`: a first observation carries the whole library and has no viewing date.
// `updated_at` is never a viewing time; it only bounds when a fact ARRIVED (`arrivedSince`).
import {database,many} from './film-person-authority.js';
import {readPersonalConsumerAuthority} from './personal-consumers.js';
import {listMarks} from './started-d1.js';

const DAY=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'});
const AFTER=column=>'julianday('+column+')>julianday(m.at)';
const ARRIVED=column=>'julianday('+column+')>=julianday(m.since)';
const FACT="(x.kind='watched' AND x.value=1 OR x.kind='rating' AND x.value IS NOT NULL)";
const sql=viewings=>"WITH m AS (SELECT json_extract(value,'$[0]') AS id,json_extract(value,'$[1]') AS scheme,json_extract(value,'$[2]') AS key,json_extract(value,'$[3]') AS at,json_extract(value,'$[4]') AS day,json_extract(value,'$[5]') AS since FROM json_each(?)) "
 +'SELECT DISTINCT m.id AS id FROM m CROSS JOIN film_external_id e ON e.scheme=m.scheme AND e.value=m.key AND e.trusted=1 AND e.conflicting=0 WHERE '
 +(viewings?'EXISTS (SELECT 1 FROM personal_viewing v WHERE v.film_id=e.film_id AND v.watched_date>=m.day AND '+AFTER('v.first_observed_at')+' AND '+ARRIVED('v.first_observed_at')+') OR ':'')
 +'EXISTS (SELECT 1 FROM personal_fact x WHERE x.film_id=e.film_id AND '+FACT+' AND '+ARRIVED('x.updated_at')+' AND ('
 +"x.source IN ('owner','letterboxd_film_page','letterboxd_watchlist') AND "+AFTER('x.observed_at')
 +" OR x.source='letterboxd_diary' AND (substr(x.observed_at,1,10)>m.day OR substr(x.observed_at,1,10)=m.day AND "+AFTER('x.ingested_at')+')'
 +" OR x.source='letterboxd_export' AND substr(x.effective_on,1,10)>=m.day AND "+AFTER('x.observed_at')+')) '
 +"OR EXISTS (SELECT 1 FROM personal_rating_history h WHERE h.film_id=e.film_id AND h.entry_kind='changed' AND h.source='letterboxd_films_list' AND h.value IS NOT NULL AND "+AFTER('h.observed_at')+' AND '+ARRIVED('h.recorded_at')+')';

// -> {ok:true,marks:[{id,startedAt,title}]} | {ok:false}: the marks or the facts cannot be read now (held, moved, storage error). Before Personal stage A was ever opened D1 holds no facts.
export async function finishedStartedMarks(env,{arrivedSince='1970-01-01T00:00:00.000Z'}={}){
 try{
  const read=await listMarks(env);
  if(!read.ok)return {ok:false};
  const on=new Map(),rows=[];
  for(const mark of read.marks){
   const at=Date.parse(mark.startedAt||'');
   if(!mark.started||!Number.isFinite(at))continue;
   const tmdb=/^tmdb_([1-9]\d{0,11})$/.exec(mark.id);
   on.set(mark.id,{id:mark.id,startedAt:mark.startedAt,title:mark.lastEvent?.film?.title??null});
   rows.push([mark.id,tmdb?'tmdb':'letterboxd',tmdb?tmdb[1]:mark.id,mark.startedAt,DAY.format(at),arrivedSince]);
  }
  if(!rows.length)return {ok:true,marks:[]};
  const personal=await readPersonalConsumerAuthority(env);
  if(personal.authority==='legacy')return {ok:true,marks:[]};
  if(personal.authority!=='d1')return {ok:false};
  const db=database(env);
  const [b]=await many(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='B'");
  const viewings=!!b&&b.flip_generation!=null;
  if(viewings&&(b.state!=='open'||Number(b.generation)!==Number(b.flip_generation)))return {ok:false};
  return {ok:true,marks:(await many(db,sql(viewings),[JSON.stringify(rows)])).map(row=>on.get(row.id))};
 }catch{return {ok:false};}
}
