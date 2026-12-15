// AIR-903 (ADR 0246 G3, Stage A). Worker seam for Stage A. Before any recorded flip every function returns
// not-handled and the document path is unchanged. After the flip, open-at-generation is the relational path.
// A recorded flip that is not open fails closed and does not fall back to documents. Stages B and C are untouched.
import {database} from './film-person-authority.js';
import {writeObservation,publishFloor,rowObservation} from './personal-facts.js';
import {guardsFromEnv} from './personal-guards.js';

const STAGE_SQL="SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='A'";
const CLAIM_SQL="SELECT film_id AS filmId,trusted,conflicting FROM film_external_id WHERE scheme=? AND value=?";

export async function stageAMarker(env){
 const db=database(env);
 if(!db)return {authority:'legacy',reason:'no_database'};
 try{
  const row=await db.prepare(STAGE_SQL).first();
  if(!row||row.flip==null)return {authority:'legacy'};
  if(row.state==='open'&&Number(row.generation)===Number(row.flip))return {authority:'d1',generation:Number(row.generation)};
  return {authority:'unavailable',reason:'stage_not_open'};
 }catch(error){
  if(/no such table/i.test(String(error?.message||error)))return {authority:'legacy'};
  return {authority:'unavailable',reason:'stage_unreadable'};
 }
}

function refuse(code){const error=new Error(code);error.code=code;return error;}

async function claims(db,scheme,value){
 if(value==null||value==='')return [];
 return (await db.prepare(CLAIM_SQL).bind(scheme,String(value)).all()).results||[];
}
function ownerOf(rows){
 const own=rows.filter(row=>Number(row.trusted)===1&&Number(row.conflicting)===0);
 if(rows.some(row=>!(Number(row.trusted)===1&&Number(row.conflicting)===0&&row.filmId===own[0]?.filmId)))return {conflict:true};
 if(own.length!==1)return {conflict:rows.length>0};
 return {filmId:own[0].filmId};
}

async function filmOf(db,links){
 const lids=links?.letterboxd?await claims(db,'letterboxd',links.letterboxd):[];
 const movies=links?.tmdb!=null?await claims(db,'tmdb',links.tmdb):[];
 const lid=ownerOf(lids),movie=ownerOf(movies);
 if(lid.conflict||movie.conflict)throw refuse('stage_a_identity_conflict');
 if(lid.filmId&&movie.filmId&&lid.filmId!==movie.filmId)throw refuse('stage_a_identity_conflict');
 return lid.filmId||movie.filmId||null;
}

export async function writeObservations(env,{factKey,links,observations,floors,extra,identity=null,lidOnly=false,attach=null,rewrite=false}={}){
 const marker=await stageAMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1')throw refuse('stage_a_unavailable');
 const personal=(observations||[]).filter(item=>item.fact==='rating'||item.fact==='watched');
 const foreign=(observations||[]).filter(item=>item.fact!=='rating'&&item.fact!=='watched'&&item.fact!=='watchlist');
 if(foreign.length)throw refuse('stage_a_unrouted');
 const watchlist=(observations||[]).filter(item=>item.fact==='watchlist');
 if(!personal.length&&watchlist.length)return {handled:false};
 const db=database(env);
 const filmId=await filmOf(db,links||{});
 if(!filmId)throw refuse('stage_a_film_unresolved');
 const sourceKey=links?.letterboxd?'letterboxd:'+links.letterboxd:'tmdb:'+links.tmdb;
 const ownerGuard=(scheme,value)=>['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0) THEN 1 ELSE 0 END WHERE id=1',[filmId,scheme,String(value)]];
 const ownerGuards=[...(links?.letterboxd?[ownerGuard('letterboxd',links.letterboxd)]:[]),...(links?.tmdb!=null?[ownerGuard('tmdb',links.tmdb)]:[])];
 const guards=[...guardsFromEnv(env),...ownerGuards,...(extra||[])];
 const record={links:{letterboxd:links?.letterboxd??null,tmdb:links?.tmdb!=null?String(links.tmdb):null},identity:identity||null,lidOnly:lidOnly===true,attach:attach||null,rewrite:rewrite===true};
 if(!personal.length){
  if(watchlist.length)return {handled:false};
  if(!record.links.letterboxd&&record.links.tmdb==null)return {handled:false};
  if(guards.length)await db.batch(guards.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));
  return {handled:true,result:{factKey,filmId,record,outcomes:[],relational:true}};
 }
 const outcomes=[];
 for(const item of personal){
  const written=await writeObservation(env,{filmId,kind:item.fact,observation:item.observation,sourceKey,compatBump:true,guards});
  outcomes.push({fact:item.fact,outcome:written.outcome,observationId:item.observation.observationId});
 }
 for(const [kind,floor] of Object.entries(floors||{})){
  if((kind!=='rating'&&kind!=='watched')||!floor)continue;
  await publishFloor(env,{filmId,kind,observation:floor,sourceKey,compatBump:true,guards});
 }
 return {handled:true,result:{factKey,filmId,record,outcomes,relational:true}};
}

const FACT_ROW='SELECT value,observed_at,source,source_ref,observation_id,ingested_at,effective_on FROM personal_fact WHERE film_id=? AND kind=?';
const FLOOR_ROW='SELECT value,observed_at,source,source_ref,observation_id FROM personal_floor WHERE film_id=? AND kind=?';

function openMarker(row){
 if(!row||row.flip==null)return {authority:'legacy'};
 if(row.state==='open'&&Number(row.generation)===Number(row.flip))return {authority:'d1',generation:Number(row.generation)};
 return {authority:'unavailable',reason:'stage_not_open'};
}

// One batch: the Stage A marker and the fact row. A marker that is not the open flip refuses, even when the row is still there.
export async function readCommittedFact(env,filmId,kind){
 let out;
 try{out=await database(env).batch([database(env).prepare(STAGE_SQL).bind(),database(env).prepare(FACT_ROW).bind(filmId,kind)]);}
 catch(error){if(/no such table/i.test(String(error?.message||error)))throw refuse('stage_a_unavailable');throw error;}
 if(openMarker(out[0].results?.[0]).authority!=='d1')throw refuse('stage_a_unavailable');
 const row=out[1].results?.[0];
 return row?rowObservation(kind,row):null;
}

function mapped(kind,row){return row?rowObservation(kind,row):null;}

// Preview of rating and watched for one film. The marker is read on its own: a missing fact table after a recorded flip is unavailable, not a return to documents. An unresolved or conflicting identity is that typed reason, not an empty fact.
export async function previewPersonalFacts(env,links){
 const db=database(env);
 if(!db)return {authority:'legacy',reason:'no_database'};
 let markerRow;
 try{markerRow=await db.prepare(STAGE_SQL).bind().first();}
 catch(error){if(/no such table/i.test(String(error?.message||error)))return {authority:'legacy'};return {authority:'unavailable',reason:'stage_unreadable'};}
 const marker=openMarker(markerRow);
 if(marker.authority!=='d1')return marker;
 let filmId;
 try{filmId=await filmOf(db,links||{});}
 catch(error){if(error&&error.code==='stage_a_identity_conflict')return {authority:'unavailable',reason:'stage_a_identity_conflict'};throw error;}
 if(!filmId)return {authority:'unavailable',reason:'stage_a_film_unresolved'};
 let out;
 try{out=await db.batch([
  db.prepare(FACT_ROW).bind(filmId,'rating'),db.prepare(FACT_ROW).bind(filmId,'watched'),
  db.prepare(FLOOR_ROW).bind(filmId,'rating'),db.prepare(FLOOR_ROW).bind(filmId,'watched')]);}
 catch(error){if(/no such table/i.test(String(error?.message||error)))return {authority:'unavailable',reason:'stage_unreadable'};return {authority:'unavailable',reason:'stage_unreadable'};}
 return {authority:'d1',filmId,rating:mapped('rating',out[0].results?.[0]),watched:mapped('watched',out[1].results?.[0]),ratingFloor:mapped('rating',out[2].results?.[0]),watchedFloor:mapped('watched',out[3].results?.[0])};
}

export async function effectiveWatched(env,tmdb){
 const db=database(env);
 const row=await db.prepare("SELECT f.value AS value FROM personal_fact f JOIN film_external_id e ON e.film_id=f.film_id WHERE e.scheme='tmdb' AND e.value=? AND e.trusted=1 AND e.conflicting=0 AND f.kind='watched'").bind(String(tmdb)).first();
 return row?{value:Number(row.value)===1}:null;
}

async function personalRows(db){
 const out=[];let after='';
 for(;;){
  const page=(await db.prepare("SELECT e.scheme||':'||e.value||':'||f.kind AS cursor, e.scheme, e.value, f.kind, f.value AS fact FROM personal_fact f JOIN film_external_id e ON e.film_id=f.film_id AND e.trusted=1 AND e.conflicting=0 AND e.scheme IN ('letterboxd','tmdb') WHERE e.scheme||':'||e.value||':'||f.kind > ? ORDER BY 1 LIMIT 500").bind(after).all()).results||[];
  out.push(...page);
  if(page.length<500)return out;
  if(out.length>200000)throw refuse('stage_a_overlay_bounded');
  after=page.at(-1).cursor;
 }
}
function paint(index,rows){
 const byKey={};
 for(const row of rows){
  const key=row.scheme==='tmdb'?'tmdb_'+row.value:row.value;
  const item=byKey[key]||{};
  if(row.kind==='watched')item.watched=Number(row.fact)===1;
  if(row.kind==='rating')item.actualRating=row.fact==null?null:Number(row.fact);
  byKey[key]=item;
 }
 const base=index&&typeof index==='object'&&!Array.isArray(index)?index:{};
 const next={};
 for(const [id,item] of Object.entries(base)){
  const copy=item&&typeof item==='object'?{...item}:{};
  delete copy.actualRating;delete copy.watched;
  if(byKey[id])Object.assign(copy,byKey[id]);
  next[id]=copy;
 }
 for(const [id,item] of Object.entries(byKey))if(!next[id])next[id]={...item};
 return next;
}
export async function paintFacts(env,index){
 const marker=await stageAMarker(env);
 if(marker.authority==='legacy')return null;
 if(marker.authority!=='d1')throw refuse('stage_a_unavailable');
 return paint(index,await personalRows(database(env)));
}
export async function paintItems(env,keys,facts){
 const marker=await stageAMarker(env);
 if(marker.authority==='legacy')return null;
 if(marker.authority!=='d1')throw refuse('stage_a_unavailable');
 const pairs=[];
 for(const key of keys||[]){
  const movie=/^tmdb_([1-9]\d{0,11})$/.exec(key);
  if(movie)pairs.push(['tmdb',movie[1]]);
  else if(typeof key==='string'&&key&&!key.startsWith('tmdb_')&&!key.startsWith('film:'))pairs.push(['letterboxd',key]);
 }
 if(!pairs.length)return paint(facts,[]);
 const db=database(env);
 const rows=[];
 for(let i=0;i<pairs.length;i+=40){
  const chunk=pairs.slice(i,i+40);
  const page=(await db.prepare("SELECT e.scheme, e.value, f.kind, f.value AS fact FROM personal_fact f JOIN film_external_id e ON e.film_id=f.film_id AND e.trusted=1 AND e.conflicting=0 WHERE (e.scheme, e.value) IN ("+chunk.map(()=>'(?,?)').join(',')+")").bind(...chunk.flat()).all()).results||[];
  rows.push(...page);
 }
 return paint(facts,rows);
}

const unavailable={status:'unavailable',reason:'personal_unavailable',source:'d1:personal',token:null,tokenStatus:'unavailable'};

// null keeps the document section. Anything else replaces it, including a held marker, so legacy rows are not read after a flip.
export async function aggregatePersonal(env,filmId){
 const marker=await stageAMarker(env);
 if(marker.authority==='legacy'||!filmId)return null;
 if(marker.authority!=='d1'||typeof PersonalAggregate==='undefined')return {...unavailable,reason:marker.reason||'personal_unavailable'};
 return PersonalAggregate.readPersonalAggregate(env,filmId);
}
