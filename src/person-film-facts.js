// AIR-997 / ADR 0271: the ONE set of building blocks for the per-Film facts of the public Person reads (watched, rating, Watchlist, current programme).
// Used by the Person page (src/person-page-route.js) and by the Person catalog list (filters and counters). It only reads D1: no write, no network, no R2.
//
// 1. SQL predicates over a film-id EXPRESSION, for a WHERE clause or a COUNT over one Person's credits. No binds:
//      watchedFilmSql('c.film_id')     a watched fact OR a stored rating (decision 2: a stored rating counts, also beside an explicit watched=0)
//      watchlistFilmSql('c.film_id')   the film-keyed Watchlist membership (ADR 0203)
//    and one with ONE bind, the JSON array of film ids (`programme.filmIds` below):
//      filmInJsonSql('c.film_id')
// 2. The same facts as SETS (one column `film_id`, distinct), to DRIVE a query from the fact instead of from the credits:
//      WATCHED_FILM_IDS_SQL, WATCHLIST_FILM_IDS_SQL (no binds), JSON_FILM_IDS_SQL (one bind, the JSON array)
// 3. The authorities. A predicate says nothing while its authority cannot be read, so ask first and refuse or answer null:
//      const authority=await readFactAuthorities(env)
//        -> {personal:{ok,reason?,generation?}, watchlist:{ok,reason?,mode?,generation?}}   (never throws)
//      sameFactAuthorities(before,after)    the closing fence of a multi-statement read
//    personal.ok is ONLY Stage A open at its flip generation (ADR 0246), as the Personal consumer seam (src/personal-consumers.js) routes it; `legacy` there is not readable here. No other store is ever substituted (ADR 0271 decision 8).
// 4. Current programme = ADR 0114 `available` or `soon`, computed only by filmAvailability behind the two availability readers:
//      await readProgrammeSet(env,{nowMs})              the whole pinned window (readAvailabilityWindow), for a filter
//      await readProgrammeMarks(env,filmIds,{nowMs})    the given Films only (readAvailabilityByFilm), for the marks of a page (at most PROGRAMME_MARKS_MAX)
//        -> {state:'complete'|'incomplete'|'unavailable', reason, marks:Map(filmId->'archive'|'soon'), filmIds:[...marks.keys()]}   (never throws)
//    `complete`: a Film outside `marks` is proven outside the programme. `incomplete`: `marks` are true members, the rest is NOT proven.
//    `unavailable`: `marks` is empty and proves nothing; a filter must refuse, never answer an empty list. The public `programme.state` is programmeState(set).
// 5. Per-Film projection in the frozen shape of docs/reference/api/catalog.md, for a page of Films:
//      await readPersonalMarks(env,filmIds)              -> Map(filmId -> {watched:{mark,coverage}, rating:{state,value}})   (never throws)
//      await readWatchlistMarks(env,filmIds,authority)   -> Map(filmId -> true|false|null)                                  (never throws)
//      await readWatchedMarks(env,filmIds,authority)     -> the same shape: only the watched mark, by the set predicate, for a whole window (AIR-1044)
import {database,many,one} from './film-person-authority.js';
import {readPersonalConsumerAuthority,readPersonalConsumerTerms} from './personal-consumers.js';
import {readAvailabilityByFilm,readAvailabilityWindow} from './availability-reader.js';

const WATCHED_ROW="((x.kind='watched' AND x.value=1) OR (x.kind='rating' AND x.value IS NOT NULL))";
export const watchedFilmSql=film=>'EXISTS (SELECT 1 FROM personal_fact x WHERE x.film_id='+film+' AND '+WATCHED_ROW+')';
export const watchlistFilmSql=film=>'EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id='+film+')';
export const filmInJsonSql=film=>film+' IN (SELECT value FROM json_each(?))';
export const WATCHED_FILM_IDS_SQL='SELECT DISTINCT x.film_id AS film_id FROM personal_fact x WHERE '+WATCHED_ROW;
export const WATCHLIST_FILM_IDS_SQL='SELECT w.film_id AS film_id FROM watchlist_film w';
export const JSON_FILM_IDS_SQL='SELECT DISTINCT value AS film_id FROM json_each(?)';

// ---- authorities ----
const WATCHLIST_MARKER_SQL='SELECT mode,generation FROM watchlist_membership_authority WHERE id=1';
const refused=reason=>({ok:false,reason});
export async function readFactAuthorities(env){
 let db=null;
 try{db=database(env);}catch{db=null;}
 if(!db)return {personal:refused('personal_unavailable'),watchlist:refused('watchlist_unavailable')};
 const personal=async()=>{
  try{
   const stage=await readPersonalConsumerAuthority(env);
   if(stage.authority==='d1')return {ok:true,generation:stage.generation};
   return refused('personal_'+(stage.authority==='legacy'?'stage_not_open':stage.reason));
  }catch{return refused('personal_unavailable');}
 };
 // `producer` and `sync` name the ONE writer of watchlist_film (ADR 0203); either way the table is the membership projection. A missing marker or table proves nothing.
 const watchlist=async()=>{
  try{
   const row=await one(db,WATCHLIST_MARKER_SQL);
   return row&&(row.mode==='sync'||row.mode==='producer')?{ok:true,mode:row.mode,generation:Number(row.generation)}:refused('watchlist_unavailable');
  }catch{return refused('watchlist_unavailable');}
 };
 const [p,w]=await Promise.all([personal(),watchlist()]);
 return {personal:p,watchlist:w};
}
const authorityKey=item=>JSON.stringify([item?.ok===true,item?.mode??null,item?.generation??null]);
export const sameFactAuthorities=(a,b)=>authorityKey(a?.personal)===authorityKey(b?.personal)&&authorityKey(a?.watchlist)===authorityKey(b?.watchlist);

// ---- current programme ----
export const PROGRAMME_MARKS_MAX=50;
const MARK=Object.freeze({available:'archive',soon:'soon'});
const programme=(state,reason,marks=new Map(),deadlines=new Map())=>({state,reason,marks,deadlines,filmIds:[...marks.keys()]});
function programmeOf(read,incompleteReason){
 if(!read||(read.status!=='ok'&&read.status!=='partial'))return programme('unavailable',read?.reason||'availability_unavailable');
 const marks=new Map(),deadlines=new Map();
 for(const film of read.films||[]){
  const mark=MARK[film.availability?.state];
  if(!mark||typeof film.filmId!=='string')continue;
  marks.set(film.filmId,mark);
  // The archive deadline («последний шанс») only of a Film whose shows were all read: a partial one could hide a later recording.
  if(mark==='archive'&&!film.partial&&Number.isFinite(film.availability.archiveUntil))deadlines.set(film.filmId,film.availability.archiveUntil);
 }
 return read.status==='ok'?programme('complete',null,marks,deadlines):programme('incomplete',incompleteReason(read),marks,deadlines);
}
// The first typed reason of a partial read: of the whole window its own, of the by-film read its request cap or a Film's.
const partialReason=read=>read.reasons?.[0]||(read.caps?.globalTruncated?'window_truncated':(read.films||[]).find(film=>film.partial||film.coverage==='incomplete')?.reasons?.[0]||'availability_partial');
export async function readProgrammeSet(env,{nowMs,read=readAvailabilityWindow,...options}={}){
 try{return programmeOf(await read(env,{...options,nowMs}),partialReason);}
 catch{return programme('unavailable','availability_unavailable');}
}
export async function readProgrammeMarks(env,filmIds,{nowMs,read=readAvailabilityByFilm,...options}={}){
 if(!filmIds.length)return programme('complete',null);
 if(filmIds.length>PROGRAMME_MARKS_MAX)return programme('unavailable','too_many_films');
 try{return programmeOf(await read(env,filmIds,{...options,nowMs}),partialReason);}
 catch{return programme('unavailable','availability_unavailable');}
}
// The public `programme.state` has two values: only a complete read proves absence.
export const programmeState=set=>({state:set?.state==='complete'?'complete':'incomplete'});

// ---- per-Film projection ----
export const UNREAD_PERSONAL=Object.freeze({watched:Object.freeze({mark:'unavailable',coverage:'unavailable'}),rating:Object.freeze({state:'unavailable',value:null})});
const personalMark=film=>{
 const coverage=film?.coverage?.state;
 if(coverage!=='complete'&&coverage!=='partial'&&coverage!=='conflict')return UNREAD_PERSONAL;
 return {watched:{mark:film.consumed===true?'watched':'unmarked',coverage},rating:film.rating?.state==='known'?{state:'rated',value:film.rating.value}:{state:'none',value:null}};
};
export async function readPersonalMarks(env,filmIds){
 const out=new Map(filmIds.map(id=>[id,UNREAD_PERSONAL]));
 if(!filmIds.length)return out;
 try{
  const read=await readPersonalConsumerTerms(env,filmIds.map(id=>({key:id,filmId:id})),{needListing:false});
  if(read.state==='ok')for(const [id,term] of read.terms)out.set(id,personalMark(term.read));
 }catch{return new Map(filmIds.map(id=>[id,UNREAD_PERSONAL]));}
 return out;
}
// `wholeSet` (AIR-1102) is for a caller with thousands of ids: the membership table (hundreds of rows) is read once and intersected here, instead of a probe per id.
export async function readWatchlistMarks(env,filmIds,authority,{wholeSet=false}={}){
 const unread=()=>new Map(filmIds.map(id=>[id,null]));
 if(!filmIds.length||authority?.watchlist?.ok!==true)return unread();
 try{
  const members=new Set((await (wholeSet?many(database(env),WATCHLIST_FILM_IDS_SQL):many(database(env),'SELECT film_id FROM watchlist_film WHERE film_id IN (SELECT value FROM json_each(?))',[JSON.stringify(filmIds)]))).map(row=>row.film_id));
  return new Map(filmIds.map(id=>[id,members.has(id)]));
 }catch{return unread();}
}
// The watched mark alone, as one set statement over the watched facts (never a probe per id), intersected here: true is the mark of watchedFilmSql, false is "no mark" (also on incomplete history coverage), null is unread.
export async function readWatchedMarks(env,filmIds,authority){
 const unread=()=>new Map(filmIds.map(id=>[id,null]));
 if(!filmIds.length||authority?.personal?.ok!==true)return unread();
 try{
  const watched=new Set((await many(database(env),WATCHED_FILM_IDS_SQL)).map(row=>row.film_id));
  return new Map(filmIds.map(id=>[id,watched.has(id)]));
 }catch{return unread();}
}
