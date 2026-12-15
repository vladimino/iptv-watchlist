// AIR-903 (ADR 0246 G3, Stage A). The Worker seam that moves Stage A readers and writers together with the marker.
// Before the flip (no row, or flip_generation null) every function returns "not handled" and the existing document path runs unchanged.
// After the flip, an open stage at its flip generation is the only path that accepts a rating or watched observation; a flipped stage
// that is not open fails closed and does not fall back to the document writer. Stages B and C are not this module's writers.
// The Worker bundle names this module. A direct Node import is the same code the bundle runs.
import {database} from './film-person-authority.js';
import {writeObservation,publishFloor,readFilm} from './personal-facts.js';
import {guardsFromEnv} from './personal-guards.js';

const STAGE_SQL="SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='A'";
const FILM_SQL="SELECT film_id AS filmId FROM film_external_id WHERE scheme=? AND external_id=? AND status='trusted' AND retired_at IS NULL";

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

async function filmOf(db,links){
 if(links?.letterboxd){
  const row=await db.prepare(FILM_SQL).bind('letterboxd',String(links.letterboxd)).first();
  if(row)return row.filmId;
 }
 if(links?.tmdb!=null){
  const row=await db.prepare(FILM_SQL).bind('tmdb_movie',String(links.tmdb)).first();
  if(row)return row.filmId;
 }
 return null;
}

// Called from the legacy observation writer. handled:false keeps that writer. handled:true replaces it.
export async function writeObservations(env,{factKey,links,observations,floors}={}){
 const marker=await stageAMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1'){const error=new Error('stage_a_unavailable');error.code='stage_a_unavailable';throw error;}
 const db=database(env);
 const filmId=await filmOf(db,links||{});
 if(!filmId){const error=new Error('stage_a_film_unresolved');error.code='stage_a_film_unresolved';throw error;}
 const sourceKey=links?.letterboxd?'letterboxd:'+links.letterboxd:'tmdb:'+links.tmdb;
 const guards=guardsFromEnv(env);
 const outcomes=[];
 for(const item of observations||[]){
  if(item.fact!=='rating'&&item.fact!=='watched')continue;
  await writeObservation(env,{filmId,kind:item.fact,observation:item.observation,sourceKey,compatBump:true,guards});
  outcomes.push({fact:item.fact,outcome:'replaces',observationId:item.observation.observationId});
 }
 for(const [kind,floor] of Object.entries(floors||{})){
  if(kind!=='rating'&&kind!=='watched'||!floor)continue;
  await publishFloor(env,{filmId,kind,observation:floor,sourceKey,compatBump:true,guards});
 }
 return {handled:true,result:{factKey,record:{factKey,links:links||{},relational:true},outcomes,relational:true}};
}

// The aggregate asks this before the document personal section. null keeps that section.
export async function aggregatePersonal(env,filmId){
 const marker=await stageAMarker(env);
 if(marker.authority!=='d1'||!filmId)return null;
 const read=await readFilm(env,filmId);
 if(read.coverage.status==='unavailable')return {status:'unavailable',reason:read.coverage.reason,source:'d1:personal_fact',token:null,tokenStatus:'unavailable',coverage:read.coverage};
 const rating=read.facts.rating,watched=read.facts.watched;
 return {status:'present',source:'d1:personal_fact',filmId,rating:rating?rating.value:null,watched:watched?watched.value:null,coverage:read.coverage,token:{generation:marker.generation,source:'d1:personal_fact'}};
}
