// AIR-903 (ADR 0246 G3, Stage A). Worker seam for Stage A. Before any recorded flip every function returns
// not-handled and the document path is unchanged. After the flip, open-at-generation is the relational path.
// A recorded flip that is not open fails closed and does not fall back to documents. Stages B and C are untouched.
import {database} from './film-person-authority.js';
import {writeObservation,publishFloor} from './personal-facts.js';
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

export async function writeObservations(env,{factKey,links,observations,floors}={}){
 const marker=await stageAMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1')throw refuse('stage_a_unavailable');
 const foreign=(observations||[]).filter(item=>item.fact!=='rating'&&item.fact!=='watched');
 if(foreign.length)throw refuse('stage_a_unrouted');
 const db=database(env);
 const filmId=await filmOf(db,links||{});
 if(!filmId)throw refuse('stage_a_film_unresolved');
 if(links?.letterboxd&&links?.tmdb!=null&&typeof PersonalClaimPlanner!=='undefined'){
  const claim=await PersonalClaimPlanner.planRelationalLetterboxdClaim(env,{lid:String(links.letterboxd),tmdb:String(links.tmdb)});
  if(claim.verdict!=='pass')throw refuse(claim.reason||'stage_a_claim_refused');
 }
 const sourceKey=links?.letterboxd?'letterboxd:'+links.letterboxd:'tmdb:'+links.tmdb;
 const guards=guardsFromEnv(env);
 const outcomes=[];
 for(const item of observations||[]){
  const written=await writeObservation(env,{filmId,kind:item.fact,observation:item.observation,sourceKey,compatBump:true,guards});
  outcomes.push({fact:item.fact,outcome:written.outcome,observationId:item.observation.observationId});
 }
 for(const [kind,floor] of Object.entries(floors||{})){
  if((kind!=='rating'&&kind!=='watched')||!floor)continue;
  await publishFloor(env,{filmId,kind,observation:floor,sourceKey,compatBump:true,guards});
 }
 return {handled:true,result:{factKey,record:null,outcomes,relational:true}};
}

const unavailable={status:'unavailable',reason:'personal_unavailable',source:'d1:personal',token:null,tokenStatus:'unavailable'};

// null keeps the document section. Anything else replaces it, including a held marker, so legacy rows are not read after a flip.
export async function aggregatePersonal(env,filmId){
 const marker=await stageAMarker(env);
 if(marker.authority==='legacy'||!filmId)return null;
 if(marker.authority!=='d1'||typeof PersonalAggregate==='undefined')return {...unavailable,reason:marker.reason||'personal_unavailable'};
 return PersonalAggregate.readPersonalAggregate(env,filmId);
}
