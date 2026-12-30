// AIR-1195 / ADR 0311: the owner's «Убрать из каталога» and «Вернуть в каталог», the one writer of `film_catalog_removal_decision`. Only an owner action calls it; no automatic process restores a Film.
// The refusal conditions of decision 9 are read for the answer and asserted again inside the batch that inserts the decision, together with the Film's search unit (decision 8).
import {assertWritable,database,failed,many,one,readWriterGate} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {planFilmSearchIndexUnit} from './film-search-index-unit.js';
import {ACTIVE_ANTICIPATION_SQL} from './film-anticipation.js';
import {CANONICAL_READ_MAX_IDS,displayTitles} from './canonical-read-model.js';
import {readAvailabilityByFilm} from './availability-reader.js';
import {listRemovedFilms} from './film-removal.js';

const FILM_ID=/^film:[^\s/]{1,190}$/;
const ABSENT=/no such table: (main\.)?film_removed\b/;
const ACTIVE_REMOVAL_SQL='SELECT seq,removed_at AS removedAt FROM film_removed WHERE film_id=?';
const INSERT_SQL='INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES (?,?,?,?,?,?)';

const CLAIMS=scheme=>`SELECT c.value FROM film_external_id c WHERE c.film_id=? AND c.scheme='${scheme}'`;
// Each condition is a boolean over the Film, whose id is bound at every `?`; 1 refuses the removal. `unreadable` is a fact whose owner cannot be asked now, which is not «no» (decision 9).
const CONDITIONS=Object.freeze({
 unreadable:"NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='A' AND state='open' AND generation=flip_generation)"
  +" OR EXISTS (SELECT 1 FROM personal_stage WHERE stage='B' AND flip_generation IS NOT NULL AND NOT (state='open' AND generation=flip_generation))"
  +" OR NOT EXISTS (SELECT 1 FROM watchlist_authority WHERE id=1 AND mode='d1')",
 rating:"EXISTS (SELECT 1 FROM personal_fact p WHERE p.film_id=? AND p.kind='rating' AND p.value IS NOT NULL)",
 viewing:"EXISTS (SELECT 1 FROM personal_viewing v WHERE v.film_id=?)",
 watched:"EXISTS (SELECT 1 FROM personal_fact p WHERE p.film_id=? AND p.kind='watched' AND CAST(p.value AS INTEGER)=1)",
 // The membership row, and the current list itself: an added id that is not applied yet is still on the Watchlist.
 watchlist:"EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=?) OR EXISTS (SELECT 1 FROM watchlist_current c JOIN watchlist_member m ON m.snapshot_id=c.snapshot_id WHERE c.id=1 AND m.lid IN ("+CLAIMS('letterboxd')+"))",
 anticipated:'EXISTS (SELECT 1 FROM ('+ACTIVE_ANTICIPATION_SQL+') x WHERE x.film_id=?)',
 sync:"EXISTS (SELECT 1 FROM watchlist_membership_handoff h WHERE h.state='pending' AND h.lid IN ("+CLAIMS('letterboxd')+"))",
 import:"EXISTS (SELECT 1 FROM letterboxd_import_job j JOIN letterboxd_import_film f ON f.job_id=j.id WHERE j.state IN ('running','paused') AND f.state='pending' AND (f.film_id=? OR f.code IN ("+CLAIMS('letterboxd')+")))"
  +" OR EXISTS (SELECT 1 FROM personal_import_intent n CROSS JOIN personal_import_chunk_item i ON i.archive_sha256=n.archive_sha256 AND i.chunk_no=n.chunk_no"
  +" WHERE NOT EXISTS (SELECT 1 FROM personal_import_receipt r WHERE r.archive_sha256=n.archive_sha256 AND r.chunk_no=n.chunk_no) AND i.state<>'conflict' AND (i.film_id=? OR i.lid IN ("+CLAIMS('letterboxd')+") OR i.tmdb IN ("+CLAIMS('tmdb')+")))",
});
export const REMOVAL_REFUSAL_SQL='SELECT '+Object.entries(CONDITIONS).map(([name,sql])=>'('+sql+') AS "'+name+'"').join(',');

const filmParams=(sql,filmId)=>Array(sql.split('?').length-1).fill(filmId);
const checkId=filmId=>{if(!FILM_ID.test(String(filmId)))throw failed('film_person_invalid');return String(filmId);};

// `displayTitles` refuses more than its maximum of ids in one call. A chunk that cannot be read leaves only its own Films with their original titles.
async function titlesOf(env,ids){
 const titles=new Map();
 for(let at=0;at<ids.length;at+=CANONICAL_READ_MAX_IDS){
  try{for(const [id,value] of (await displayTitles(env,ids.slice(at,at+CANONICAL_READ_MAX_IDS))).titles)titles.set(id,value);}
  catch{/* the original titles are shown */}
 }
 return titles;
}

// The state of one Film for the card. A pure read. -> {state:'unavailable'|'absent'|'merged'|'live'|'removed', to?, removedAt?}
export async function readFilmRemovalState(env,filmId){
 const id=checkId(filmId),db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const redirect=await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[id]);
 if(redirect)return {state:'merged',to:redirect.to_film_id};
 if(!await one(db,'SELECT 1 AS x FROM film WHERE id=?',[id]))return {state:'absent'};
 let removal;
 try{removal=await one(db,ACTIVE_REMOVAL_SQL,[id]);}
 catch(error){
  // Decision 12: before the schema the action is unavailable.
  if(ABSENT.test(String(error?.message)+' '+String(error?.cause?.message)))return {state:'unavailable'};
  throw error;
 }
 return removal?{state:'removed',removedAt:removal.removedAt}:{state:'live'};
}

async function refusals(db,filmId){
 let row;
 try{row=await one(db,REMOVAL_REFUSAL_SQL,filmParams(REMOVAL_REFUSAL_SQL,filmId));}
 catch{return {reasons:['unreadable']};}
 if(!row||Number(row.unreadable)!==0)return {reasons:['unreadable']};
 const reasons=Object.keys(CONDITIONS).filter(name=>Number(row[name])!==0);
 if(!reasons.length)return {reasons};
 // What the refusal names: the owner's own values.
 const rating=reasons.includes('rating')?Number((await one(db,"SELECT value FROM personal_fact WHERE film_id=? AND kind='rating'",[filmId]))?.value):null;
 const viewings=reasons.includes('viewing')?(await many(db,'SELECT watched_date FROM personal_viewing WHERE film_id=? ORDER BY watched_date DESC LIMIT 5',[filmId])).map(item=>item.watched_date??null):[];
 return {reasons,rating,viewings};
}

async function titleOf(env,db,filmId){
 let title=null;
 try{title=(await displayTitles(env,[filmId])).titles.get(filmId)?.value??null;}catch{/* the original title is shown */}
 return title||(await one(db,'SELECT original_title FROM film WHERE id=?',[filmId]))?.original_title||'без названия';
}

// What the confirmation shows. No write. -> {result:'ready', title, shows, directors, actors} | {result:'refused', reasons, ...} | {result:'removed'|'unavailable'|'absent'|'merged'}
export async function previewFilmRemoval(env,filmId,{nowMs=Date.now()}={}){
 const state=await readFilmRemovalState(env,filmId);
 if(state.state!=='live')return {result:state.state,...(state.to?{to:state.to}:{})};
 const db=database(env),refused=await refusals(db,filmId);
 if(refused.reasons.length)return {result:'refused',...refused};
 // The programme count is information only: an unread programme is said so, never «0».
 let shows=null;
 try{
  const read=await readAvailabilityByFilm(env,[filmId],{nowMs});
  if(read.status==='ok'||read.status==='partial')shows=read.films[0].shows.filter(show=>(show.endMs??show.startMs)>nowMs).length;
 }catch{/* unknown */}
 const credits=await many(db,'SELECT role,COUNT(DISTINCT person_id) AS n FROM film_person_credit WHERE film_id=? GROUP BY role',[filmId]);
 const countOf=role=>Number(credits.find(row=>row.role===role)?.n??0);
 return {result:'ready',title:await titleOf(env,db,filmId),shows,directors:countOf('director'),actors:countOf('actor')};
}

async function write(env,filmId,{kind,supersedes,origin,requestId,at,guards}){
 const db=database(env),gate=assertWritable(await readWriterGate(env));
 const revision=Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[filmId]))?.revision??0);
 const entities=[{kind:'film',id:filmId,expected:revision}];
 const statements=[...fenced.head(gate,entities),[fenced.assertSql('NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[filmId]],...guards,
  [INSERT_SQL,[requestId,filmId,kind,supersedes,origin,at]],[fenced.BUMP,['film',filmId,at]]];
 // A removed Film has an empty search unit, written with the decision; a restore writes it again. Null while the index is absent.
 const index=await planFilmSearchIndexUnit(env,{id:filmId,assertSql:fenced.assertSql,removed:kind==='remove'});
 await fenced.commit(env,gate,statements,entities,[],index?index.statements:[]);
}
// A request id that already recorded this very decision: a repeat of a call whose answer was lost.
const recorded=(db,requestId,filmId,kind)=>one(db,'SELECT 1 AS x FROM film_catalog_removal_decision WHERE request_id=? AND film_id=? AND kind=?',[requestId,filmId,kind]);

// -> {result:'removed'} | {result:'refused', reasons} | {result:'unavailable'|'absent'|'merged'|'changed'}
export async function removeFilm(env,filmId,{origin='site',requestId=crypto.randomUUID(),now=()=>new Date().toISOString()}={}){
 const state=await readFilmRemovalState(env,filmId);
 if(state.state==='removed')return {result:'removed',removedAt:state.removedAt};
 if(state.state!=='live')return {result:state.state,...(state.to?{to:state.to}:{})};
 const db=database(env),refused=await refusals(db,filmId);
 if(refused.reasons.length)return {result:'refused',...refused};
 const at=now();
 const guards=Object.values(CONDITIONS).map(sql=>[fenced.assertSql('NOT ('+sql+')'),filmParams(sql,filmId)]);
 try{await write(env,filmId,{kind:'remove',supersedes:null,origin,requestId,at,guards});}
 catch(error){
  if(await recorded(db,requestId,filmId,'remove'))return {result:'removed',removedAt:at};
  const again=await refusals(db,filmId);
  if(again.reasons.length)return {result:'refused',...again};
  if(['film_person_precondition','film_person_revision_conflict'].includes(error?.code))return {result:'changed'};
  throw error;
 }
 console.log(JSON.stringify({event:'film_catalog_removal',kind:'remove',filmId,origin}));
 if(typeof CollectionEvaluator!=='undefined')await CollectionEvaluator.evaluateForFilms(env,[filmId]); // ADR 0321: the composition of its collections changed
 return {result:'removed',removedAt:at};
}

// -> {result:'restored'} (also when the Film is not removed) | {result:'unavailable'|'absent'|'merged'|'changed'}
// `bulkOnly` is «Вернуть все»: a removal not marked as coming from the reviewed list is refused. The mark is read on the very decision the restore supersedes.
export async function restoreFilm(env,filmId,{bulkOnly=false,origin='site',requestId=crypto.randomUUID(),now=()=>new Date().toISOString()}={}){
 const state=await readFilmRemovalState(env,filmId);
 if(state.state==='live')return {result:'restored'};
 if(state.state!=='removed')return {result:state.state,...(state.to?{to:state.to}:{})};
 const db=database(env),removal=await one(db,ACTIVE_REMOVAL_SQL,[filmId]);
 if(!removal)return {result:'restored'};
 if(bulkOnly&&!await one(db,'SELECT 1 AS x FROM film_catalog_removal_decision WHERE seq=? AND request_id GLOB ?',[removal.seq,BULK_REQUEST_PREFIX+'*']))return {result:'refused',reasons:['not_bulk']};
 try{await write(env,filmId,{kind:'restore',supersedes:Number(removal.seq),origin,requestId,at:now(),guards:[]});}
 catch(error){
  if(await recorded(db,requestId,filmId,'restore'))return {result:'restored'};
  if(['film_person_precondition','film_person_revision_conflict'].includes(error?.code))return {result:'changed'};
  throw error;
 }
 console.log(JSON.stringify({event:'film_catalog_removal',kind:'restore',filmId,origin}));
 if(typeof CollectionEvaluator!=='undefined')await CollectionEvaluator.evaluateForFilms(env,[filmId]); // ADR 0321: the composition of its collections changed
 return {result:'restored'};
}

// ADR 0311, amendment of 27 December 2026: the owner removes the recordings retired by ADR 0172 from a reviewed list. `tmdbIds` is that code list, passed by the route.
// A candidate is a live Film that holds a listed TMDB id and no current admission of it. Every read is by key: the ids drive the joins, and no decision history is read.
const CANDIDATE_FROM=" FROM json_each(?) l CROSS JOIN film_external_id e ON e.scheme='tmdb' AND e.value=l.value AND e.trusted=1 AND e.conflicting=0";
const NOT_ADMITTED="NOT EXISTS (SELECT 1 FROM discovery_admission a WHERE a.media_kind='movie' AND a.tmdb_id=e.value AND a.state='current')";
export const POLICY_CANDIDATES_SQL="SELECT f.id AS filmId,e.value AS tmdbId,f.original_title AS originalTitle,m.year AS year,m.genres_json AS genres,"
 +"EXISTS (SELECT 1 FROM film_catalog_removal_decision d WHERE d.film_id=f.id AND d.kind='restore') AS returned"
 +CANDIDATE_FROM+" CROSS JOIN film f ON f.id=e.film_id LEFT JOIN film_metadata m ON m.film_id=f.id"
 +" WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND NOT EXISTS (SELECT 1 FROM film_removed rm WHERE rm.film_id=f.id) AND "+NOT_ADMITTED;
// The refusal conditions of decision 9 for all candidates in one statement: the same texts, with the Film id of the candidate row instead of a bound one.
// `import` is the exception: its text walks the pending import rows and the open import intents, so for a list it would walk them once per candidate. Here each is read once, and the Films they name are matched as one set.
// The removal itself still asserts the per-Film text above. Both `?` take the candidate ids.
const IMPORTING="WITH job AS MATERIALIZED (SELECT f.film_id,f.code FROM letterboxd_import_job j JOIN letterboxd_import_film f ON f.job_id=j.id WHERE j.state IN ('running','paused') AND f.state='pending'),"
 +" intent AS MATERIALIZED (SELECT i.film_id,i.lid,i.tmdb FROM personal_import_intent n CROSS JOIN personal_import_chunk_item i ON i.archive_sha256=n.archive_sha256 AND i.chunk_no=n.chunk_no"
 +" WHERE NOT EXISTS (SELECT 1 FROM personal_import_receipt r WHERE r.archive_sha256=n.archive_sha256 AND r.chunk_no=n.chunk_no) AND i.state<>'conflict'),"
 +" importing AS MATERIALIZED (SELECT film_id FROM job WHERE film_id IS NOT NULL UNION SELECT film_id FROM intent WHERE film_id IS NOT NULL"
 +" UNION SELECT c.film_id FROM json_each(?) b CROSS JOIN film_external_id c ON c.film_id=b.value"
 +" WHERE (c.scheme='letterboxd' AND (c.value IN (SELECT code FROM job) OR c.value IN (SELECT lid FROM intent))) OR (c.scheme='tmdb' AND c.value IN (SELECT tmdb FROM intent))) ";
const listCondition=(name,sql)=>name==='import'?'bulk.film_id IN (SELECT film_id FROM importing)':sql.replaceAll('?','bulk.film_id');
export const POLICY_REFUSALS_SQL=IMPORTING+'SELECT bulk.film_id AS filmId,'+Object.entries(CONDITIONS).map(([name,sql])=>'('+listCondition(name,sql)+') AS "'+name+'"').join(',')
 +",(SELECT p.value FROM personal_fact p WHERE p.film_id=bulk.film_id AND p.kind='rating' AND p.value IS NOT NULL) AS ratingValue"
 +' FROM (SELECT value AS film_id FROM json_each(?)) AS bulk';

// -> {result:'ready', items:[{filmId,tmdbId,title,year,genres,returned}], blocked:[{..., reasons, rating}]} | {result:'unavailable'}. A pure read.
export async function readPolicyRemovalList(env,tmdbIds){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 let rows;
 try{rows=await many(db,POLICY_CANDIDATES_SQL,[JSON.stringify(tmdbIds)]);}
 catch(error){
  if(/no such table: (main\.)?(film_removed|film_catalog_removal_decision)\b/.test(String(error?.message)+' '+String(error?.cause?.message)))return {result:'unavailable'};
  throw error;
 }
 if(!rows.length)return {result:'ready',items:[],blocked:[]};
 const filmIds=rows.map(row=>row.filmId);
 let refused=new Map();
 try{refused=new Map((await many(db,POLICY_REFUSALS_SQL,[JSON.stringify(filmIds),JSON.stringify(filmIds)])).map(row=>[row.filmId,row]));}
 catch{/* a fact that cannot be read refuses the removal (decision 9): every candidate is shown as unreadable */}
 const titles=await titlesOf(env,filmIds);
 const items=[],blocked=[];
 for(const row of rows){
  const film={filmId:row.filmId,tmdbId:String(row.tmdbId),title:titles.get(row.filmId)?.value||row.originalTitle||'без названия',year:row.year??null,genres:genreNames(row.genres),returned:Boolean(row.returned)};
  const facts=refused.get(row.filmId);
  const reasons=!facts||Number(facts.unreadable)!==0?['unreadable']:Object.keys(CONDITIONS).filter(name=>Number(facts[name])!==0);
  if(reasons.length)blocked.push({...film,reasons,rating:facts?.ratingValue==null?null:Number(facts.ratingValue)});
  else items.push(film);
 }
 const byTitle=(a,b)=>a.title.localeCompare(b.title,'ru');
 return {result:'ready',items:items.sort(byTitle),blocked:blocked.sort(byTitle)};
}
function genreNames(json){
 try{return JSON.parse(json||'[]').map(item=>typeof item==='string'?item:item?.name).filter(name=>typeof name==='string'&&name);}catch{return [];}
}

// One Film of that list: still a candidate now, then `removeFilm` with all its refusals. `batch` marks the decision for «Вернуть все».
export const BULK_REQUEST_PREFIX='bulk-policy:';
const BATCH=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export async function removeListedFilm(env,filmId,batch,tmdbIds){
 const id=checkId(filmId),db=database(env);
 if(!BATCH.test(String(batch)))throw failed('film_person_invalid');
 if(!db)throw failed('film_person_unavailable');
 const claim=await one(db,"SELECT "+NOT_ADMITTED+" AS free FROM film_external_id e WHERE e.film_id=? AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 AND e.value IN (SELECT value FROM json_each(?))",[id,JSON.stringify(tmdbIds)]);
 if(!claim)return {result:'refused',reasons:['not_listed']};
 if(!Number(claim.free))return {result:'refused',reasons:['admitted']};
 return removeFilm(env,id,{requestId:BULK_REQUEST_PREFIX+batch+':'+id});
}

// «Убранные»: the list of src/film-removal.js with the titles and the TMDB id the screen shows.
export async function readRemovedList(env){
 const items=await listRemovedFilms(env);
 if(!items.length)return {items};
 const titles=await titlesOf(env,items.map(item=>item.filmId));
 const claims=await many(database(env),"SELECT film_id,value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND film_id IN (SELECT value FROM json_each(?))",[JSON.stringify(items.map(item=>item.filmId))]);
 const tmdb=new Map(claims.map(row=>[row.film_id,String(row.value)]));
 // The active removals that came from the reviewed list: each is read by the key of its decision.
 const bulk=new Set((await many(database(env),"SELECT rm.film_id AS filmId FROM film_removed rm CROSS JOIN film_catalog_removal_decision d ON d.seq=rm.seq WHERE d.request_id GLOB ?",[BULK_REQUEST_PREFIX+'*'])).map(row=>row.filmId));
 return {items:items.map(item=>({...item,bulk:bulk.has(item.filmId),title:titles.get(item.filmId)?.value||item.originalTitle||'без названия',tmdbId:tmdb.get(item.filmId)??null}))};
}
