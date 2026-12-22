// AIR-903 (ADR 0246 G3, Stage A). Worker seam for Stage A. Before any recorded flip every function returns
// not-handled and the document path is unchanged. After the flip, open-at-generation is the relational path.
// A recorded flip that is not open fails closed and does not fall back to documents. Stages B and C are untouched.
import {database} from './film-person-authority.js';
import {STAGE_OPEN_SQL,writeObservation,publishFloor,rowObservation,recordSourceObservation,settleSourceObservation} from './personal-facts.js';
import {guardsFromEnv,stageCReservationGuard} from './personal-guards.js';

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

// The one Film that owns every given claim, or a typed state. Read only: after the flip a Personal write never creates an alias (AIR-996).
export async function claimedFilm(env,links){
 const db=database(env);
 try{const filmId=await filmOf(db,links||{});return filmId?{state:'owned',filmId}:{state:'unresolved'};}
 catch(error){if(error?.code==='stage_a_identity_conflict')return {state:'conflict'};throw error;}
}
// The claim that names the Film is asserted again inside each write batch: an id that moved after the lookup writes nothing.
const ownerGuard=(filmId,scheme,value)=>['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0) THEN 1 ELSE 0 END WHERE id=1',[filmId,scheme,String(value)]];
// The Film of one archive item {letterboxd, tmdb}, by claims. An item whose Letterboxd id no Film owns yet is written through its TMDB claim alone; a Film that already holds another Letterboxd id is a conflict.
export async function archiveTarget(env,links){
 const owner=await claimedFilm(env,links);
 if(owner.state!=='owned'||links?.letterboxd==null)return {...owner,links};
 const held=(await database(env).prepare("SELECT value FROM film_external_id WHERE film_id=? AND scheme='letterboxd'").bind(owner.filmId).all()).results||[];
 if(held.some(row=>String(row.value)===String(links.letterboxd)))return {...owner,links};
 return held.length?{state:'conflict'}:{...owner,links:{tmdb:links.tmdb}};
}
const routeGuards=async env=>guardsFromEnv(env.effectGuard?{...env,effectGuard:await stageCReservationGuard(database(env),env.effectGuard)}:env);
async function openStage(env){
 const marker=await stageAMarker(env);
 if(marker.authority!=='d1')throw refuse('stage_a_unavailable');
 return ['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+' THEN 1 ELSE 0 END WHERE id=1',['A',marker.generation]];
}
// ADR 0246 decision 4: an observation of an external id that no Film owns yet is kept as a pending source observation. It is never read as a fact until it is attributed.
export async function holdObservations(env,{links,observations}){
 const guards=[await openStage(env),...await routeGuards(env)];
 const scheme=links?.letterboxd?'letterboxd':'tmdb',value=String(links?.letterboxd||links?.tmdb||'');
 let held=0;
 for(const item of observations||[]){
  const result=await recordSourceObservation(env,{sourceKey:scheme+':'+value,kind:item.fact,observation:item.observation,claim:{scheme,value},guards});
  if(result.written)held++;
 }
 return {held};
}
// Pending observations whose claimed id has exactly one owner now. The fact is written first and the evidence is settled after it, so a cut between the two is repeated and writes nothing twice. Both batches assert the stage, the route guards and the owning claim: an id that moved keeps its evidence waiting.
// The two-value status term lets the partial index `personal_source_observation_open` serve the read. `stored` is the value of the Film before this call.
const ATTRIBUTABLE_SQL="SELECT o.source_key,o.kind,o.observation_id,o.value,o.observed_at,o.source,o.source_ref,o.ingested_at,NULL AS effective_on,e.film_id,e.scheme,e.value AS claimed,(SELECT f.value FROM personal_fact f WHERE f.film_id=e.film_id AND f.kind=o.kind) AS stored FROM personal_source_observation o JOIN film_external_id e ON e.scheme=o.claimed_scheme AND e.value=o.claimed_value"
 +" WHERE o.status IN ('pending','conflict') AND o.status='pending' AND NOT EXISTS (SELECT 1 FROM film_external_id x WHERE x.scheme=e.scheme AND x.value=e.value AND (x.film_id<>e.film_id OR x.trusted<>1 OR x.conflicting<>0))";
const ATTRIBUTE_MAX=100;
export async function attributeObservations(env,{lid=null}={}){
 const stage=await openStage(env),db=database(env);
 const rows=(await db.prepare(ATTRIBUTABLE_SQL+(lid===null?'':" AND o.claimed_scheme='letterboxd' AND o.claimed_value=?")+' ORDER BY o.recorded_at,o.source_key,o.kind LIMIT ?').bind(...(lid===null?[]:[String(lid)]),ATTRIBUTE_MAX).all()).results||[];
 if(!rows.length)return {attributed:[]};
 const route=[stage,...await routeGuards(env)],attributed=[],typed=(row,value)=>row.kind==='watched'&&value!=null?Number(value)===1:value;
 for(const row of rows){
  const guards=[...route,ownerGuard(row.film_id,row.scheme,row.claimed)];
  let written=null;
  try{
   written=await writeObservation(env,{filmId:row.film_id,kind:row.kind,observation:rowObservation(row.kind,row),sourceKey:row.source_key,guards});
   await settleSourceObservation(env,{sourceKey:row.source_key,kind:row.kind,observationId:row.observation_id,status:'attributed',filmId:row.film_id,guards});
  }catch(error){
   // Only a claim that moved lets the other rows go on. Any other refused guard (stage, sync epoch, reservation) ends the call.
   if(error?.code!=='observation_moved'&&!(error?.code==='write_contention'&&ownerOf(await claims(db,row.scheme,row.claimed)).filmId!==row.film_id))throw error;
  }
  if(written)attributed.push({sourceKey:row.source_key,filmId:row.film_id,kind:row.kind,value:typed(row,row.value),stored:typed(row,row.stored),outcome:written.outcome});
 }
 return {attributed};
}

export async function writeObservations(env,{factKey,links,observations,floors,extra,identity=null,lidOnly=false,attach=null,rewrite=false,archive=false}={}){
 const marker=await stageAMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1')throw refuse('stage_a_unavailable');
 const personal=(observations||[]).filter(item=>item.fact==='rating'||item.fact==='watched');
 const foreign=(observations||[]).filter(item=>item.fact!=='rating'&&item.fact!=='watched'&&item.fact!=='watchlist');
 if(foreign.length)throw refuse('stage_a_unrouted');
 const watchlist=(observations||[]).filter(item=>item.fact==='watchlist');
 const record={links:{letterboxd:links?.letterboxd??null,tmdb:links?.tmdb!=null?String(links.tmdb):null},identity:identity||null,lidOnly:lidOnly===true,attach:attach||null,rewrite:rewrite===true};
 if(!personal.length&&watchlist.length){
  if(archive)return {handled:true,result:{factKey,filmId:null,record,outcomes:[],relational:true,watchlist:'not_applied'}};
  return {handled:false};
 }
 const db=database(env);
 const filmId=await filmOf(db,links||{});
 if(!filmId)throw refuse('stage_a_film_unresolved');
 const sourceKey=links?.letterboxd?'letterboxd:'+links.letterboxd:'tmdb:'+links.tmdb;
 const ownerGuards=[...(links?.letterboxd?[ownerGuard(filmId,'letterboxd',links.letterboxd)]:[]),...(links?.tmdb!=null?[ownerGuard(filmId,'tmdb',links.tmdb)]:[])];
 const envGuards=await routeGuards(env);
 const guards=[...envGuards,...ownerGuards,...(extra||[])];
 if(!personal.length){
  if(watchlist.length)return {handled:false};
  if(!record.links.letterboxd&&record.links.tmdb==null)return {handled:false};
  if(guards.length)await db.batch(guards.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));
  return {handled:true,result:{factKey,filmId,record,outcomes:[],relational:true}};
 }
 const outcomes=[];
 for(const item of personal){
  const written=await writeObservation(env,{filmId,kind:item.fact,observation:item.observation,sourceKey,guards});
  outcomes.push({fact:item.fact,outcome:written.outcome,observationId:item.observation.observationId});
 }
 // An archive import does not publish a legacy scan floor into the open stage. Scan producers call this without `archive` and keep their floor write.
 if(!archive){
  for(const [kind,floor] of Object.entries(floors||{})){
   if((kind!=='rating'&&kind!=='watched')||!floor)continue;
   await publishFloor(env,{filmId,kind,observation:floor,sourceKey,guards});
  }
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
const CHUNK=80;
const chunks=list=>{const out=[];for(let i=0;i<list.length;i+=CHUNK)out.push(list.slice(i,i+CHUNK));return out;};
const linkKey=(links)=>String(links?.letterboxd??'')+'\0'+(links?.tmdb==null?'':String(links.tmdb));

async function markerBatch(db,statements){
 let out;
 try{out=await db.batch([db.prepare(STAGE_SQL).bind(),...statements]);}
 catch(error){if(/no such table/i.test(String(error?.message||error)))return {moved:{authority:'unavailable',reason:'stage_unreadable'}};throw error;}
 const marker=openMarker(out[0].results?.[0]);
 if(marker.authority!=='d1')return {moved:marker.authority==='legacy'?{authority:'unavailable',reason:'stage_not_open'}:marker};
 return {out,marker};
}

// One routing read of the marker, then bounded set reads of claims, facts and floors. Every fact batch rechecks the marker. Legacy means the caller keeps documents.
export async function previewArchiveFacts(env,linksList){
 const db=database(env);
 if(!db)return {authority:'legacy',reason:'no_database'};
 let markerRow;
 try{markerRow=await db.prepare(STAGE_SQL).bind().first();}
 catch(error){if(/no such table/i.test(String(error?.message||error)))return {authority:'legacy'};return {authority:'unavailable',reason:'stage_unreadable'};}
 const routed=openMarker(markerRow);
 if(routed.authority!=='d1')return routed;
 const items=Array.isArray(linksList)?linksList:[];
 const lids=[...new Set(items.map(item=>item?.letterboxd).filter(value=>value!=null&&value!=='').map(String))];
 const movies=[...new Set(items.map(item=>item?.tmdb).filter(value=>value!=null&&value!=='').map(String))];
 const claimed=new Map();
 for(const [scheme,values] of [['letterboxd',lids],['tmdb',movies]]){
  for(const part of chunks(values)){
   const sql='SELECT value,film_id AS filmId,trusted,conflicting FROM film_external_id WHERE scheme=? AND value IN ('+part.map(()=>'?').join(',')+')';
   const read=await markerBatch(db,[db.prepare(sql).bind(scheme,...part)]);
   if(read.moved)return read.moved;
   for(const row of read.out[1].results||[]){
    const key=scheme+'\0'+row.value;
    const list=claimed.get(key)||[];
    list.push(row);
    claimed.set(key,list);
   }
  }
 }
 const filmOfLinks=links=>{
  const lid=ownerOf(claimed.get('letterboxd\0'+String(links?.letterboxd??''))||[]);
  const movie=ownerOf(claimed.get('tmdb\0'+String(links?.tmdb??''))||[]);
  if(lid.conflict||movie.conflict||(lid.filmId&&movie.filmId&&lid.filmId!==movie.filmId))return {reason:'stage_a_identity_conflict'};
  if(!lid.filmId&&!movie.filmId)return {reason:'stage_a_film_unresolved'};
  return {filmId:lid.filmId||movie.filmId};
 };
 const resolved=items.map(filmOfLinks);
 // A Film reached by its TMDB claim alone must not hold another Letterboxd id: the same rule as `archiveTarget`.
 const viaMovie=[...new Set(items.flatMap((links,index)=>links?.letterboxd&&resolved[index].filmId&&!(claimed.get('letterboxd\0'+String(links.letterboxd))||[]).length?[resolved[index].filmId]:[]))],taken=new Set();
 for(const part of chunks(viaMovie)){
  const read=await markerBatch(db,[db.prepare("SELECT DISTINCT film_id FROM film_external_id WHERE scheme='letterboxd' AND film_id IN ("+part.map(()=>'?').join(',')+')').bind(...part)]);
  if(read.moved)return read.moved;
  for(const row of read.out[1].results||[])taken.add(row.film_id);
 }
 items.forEach((links,index)=>{if(taken.has(resolved[index].filmId)&&!(claimed.get('letterboxd\0'+String(links?.letterboxd??''))||[]).length)resolved[index]={reason:'stage_a_identity_conflict'};});
 const filmIds=[...new Set(resolved.map(item=>item.filmId).filter(Boolean))];
 const facts=new Map(),floors=new Map();
 let generation=routed.generation;
 if(!filmIds.length){
  const read=await markerBatch(db,[]);
  if(read.moved)return read.moved;
  generation=read.marker.generation;
 }
 for(const part of chunks(filmIds)){
  const marks=part.map(()=>'?').join(',');
  const factSql='SELECT film_id,kind,value,observed_at,source,source_ref,observation_id,ingested_at,effective_on FROM personal_fact WHERE kind IN (\'rating\',\'watched\') AND film_id IN ('+marks+')';
  const floorSql='SELECT film_id,kind,value,observed_at,source,source_ref,observation_id FROM personal_floor WHERE kind IN (\'rating\',\'watched\') AND film_id IN ('+marks+')';
  const read=await markerBatch(db,[db.prepare(factSql).bind(...part),db.prepare(floorSql).bind(...part)]);
  if(read.moved)return read.moved;
  generation=read.marker.generation;
  for(const row of read.out[1].results||[])facts.set(row.film_id+'\0'+row.kind,row);
  for(const row of read.out[2].results||[])floors.set(row.film_id+'\0'+row.kind,row);
 }
 const byKey={};
 items.forEach((links,index)=>{
  const found=resolved[index];
  if(found.reason){byKey[linkKey(links)]={reason:found.reason};return;}
  const id=found.filmId;
  byKey[linkKey(links)]={filmId:id,rating:mapped('rating',facts.get(id+'\0rating')),watched:mapped('watched',facts.get(id+'\0watched')),ratingFloor:mapped('rating',floors.get(id+'\0rating')),watchedFloor:mapped('watched',floors.get(id+'\0watched'))};
 });
 return {authority:'d1',generation,byKey};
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
// Offline overlay of every personal_fact row onto a legacy index. Do not call this from derivedViewIndex or any other
// request-wide view-index GET: the join pages the whole table, and after Stage A that path overloads D1. User surfaces
// read typed facts through PersonalConsumerRoute or paintItems for a bounded key set.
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
