// AIR-712 S2b. Binds observePredictionIdentity to bounded identity captures and one coherent fact read per chunk.
// This module is not in the Worker bundle and nothing in the runner imports it. It only reads.
// Coverage and the commit fence are later slices. The result is an identity and holder proof, not a
// permission to predict: coverage is not read here.
//
// A missing, moved or partial read defers. It is never returned as an empty snapshot. The prediction marker's `writes` column is the import fence of the r2 mode
// (ADR 0162 decision 1), not part of the rule that serves a domain: `mode` d1 with `writes` held is the normal state after activation and never defers here, and a flip of it
// is not a movement. A real hold (the Film/Person or ratings cutover, a lease) is read elsewhere. Every
// coexisting pointer, fingerprint and lineage row is kept on the token. The value passed to the pure
// observation has one dominant class per spelling: a verified pointer, otherwise a fingerprint, otherwise
// a lineage row. Two occupied spellings are multi_holder. An unverified pointer stays unproven for that
// spelling even when a fingerprint or a lineage row is also present. The pointer body is checked with the
// same canonical JSON hash the prediction domain uses. The answer is taken from the last complete identity
// capture, then checked again after the fact read.

import {createStatementBudget,IDENTITY_MAX_ROUNDS,resolveFilmIdentityBatch} from './film-aggregate-resolver.js';
import {database} from './film-person-authority.js';
import {observePredictionIdentity} from './prediction-identity-observation.js';

const CHUNK=80;
const AUTHORITY_SQL='SELECT mode, generation, queue_generation AS queueGeneration, profile_generation AS profileGeneration, writes FROM prediction_domain_authority WHERE id=1';
// `attrs` carries the mutable version attributes of each row that currentness, denial and reuse read, beside the body identity (r2_key, content_sha256) and the stamp:
//   pointer:     taste profile version and hash, fingerprint hash, fingerprint schema version, prediction prompt version, predicted rating;
//   fingerprint: fingerprint hash, schema version, prompt version, invalidated_at and the stored features (their provenance fields are outside the immutable body);
//   lineage:     predicted rating, taste profile version, fingerprint hash.
// Not carried, on purpose: `display_json` of a pointer and of a lineage row, a projection of the verified body that no decision reads.
const FACT_SQL=`SELECT kind, film_id AS filmId, r2_key AS r2Key, content_sha256 AS contentSha256, stamp, attrs FROM (
 SELECT 'pointer' AS kind, film_id, r2_key, content_sha256, updated_at AS stamp, json_array(taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating) AS attrs FROM prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?))
 UNION ALL
 SELECT 'fingerprint', film_id, r2_key, content_sha256, generated_at, json_array(fingerprint_hash,schema_version,prompt_version,invalidated_at,features_json) FROM prediction_fingerprint WHERE film_id IN (SELECT value FROM json_each(?))
 UNION ALL
 SELECT 'lineage', film_id, r2_key, content_sha256, replaced_at, json_array(predicted_rating,taste_profile_version,fingerprint_hash) FROM prediction_lineage WHERE film_id IN (SELECT value FROM json_each(?))
) ORDER BY kind, filmId, r2Key, contentSha256, stamp, attrs`;

function defer(queueId,reason){
 return {queueId,status:'defer',reason,filmId:null,authorized:null,facts:null,representative:null,observation:null,token:null};
}

function canonical(value){
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
 return value;
}
async function sha256(value){
 const text=typeof value==='string'?value:JSON.stringify(canonical(value));
 const bytes=new TextEncoder().encode(text);
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
async function objectText(object){
 if(object==null)return null;
 if(typeof object.text==='function')return object.text();
 if(typeof object.json==='function')return JSON.stringify(await object.json());
 if(object.body!=null)return new Response(object.body).text();
 return null;
}

function chunks(list){
 const out=[];
 for(let at=0;at<list.length;at+=CHUNK)out.push(list.slice(at,at+CHUNK));
 return out;
}

function instrument(env,counter){
 const db=database(env);
 const DB=db&&typeof db.prepare==='function'?{
  prepare(sql){counter.statements++;return db.prepare(sql);},
  ...(typeof db.batch==='function'?{batch(statements){counter.statements+=statements?.length||0;return db.batch(statements);}}:{}),
  dump:typeof db.dump==='function'?db.dump.bind(db):undefined,
  exec:typeof db.exec==='function'?db.exec.bind(db):undefined,
 }:db;
 const bucket=env?.BUCKET;
 const BUCKET=bucket&&typeof bucket.get==='function'?{get:async key=>{counter.r2Reads++;return bucket.get(key);}}:bucket;
 return {...env,DB,BUCKET};
}

function reasonOf(found){
 if(found?.reason==='identity_fanout')return 'identity_fanout';
 return found?.verdict==='retired'?'retired':found?.verdict==='conflict'?'identity_conflict':found?.verdict==='cycle'?'redirect_cycle':found?.verdict==='invalid'?'spelling_invalid':found?.verdict==='unavailable'?'identity_unavailable':found?.verdict==='unverified'?'identity_unproven':'identity_unproven';
}

function sameMembers(left,right){
 if(!Array.isArray(left)||!Array.isArray(right)||left.length!==right.length)return false;
 const a=[...left].map(String).sort(),b=[...right].map(String).sort();
 return a.every((value,index)=>value===b[index]);
}

function spellingsOf(found){
 const own=new Set((found.claims||[]).filter(row=>row.trusted&&!row.conflicting&&!row.retired).map(row=>row.scheme+'\t'+row.value));
 const lids=[],movies=[];
 for(const row of found.claims||[]){
  if(!own.has(row.scheme+'\t'+row.value)||row.retired)continue;
  if(row.scheme==='letterboxd')lids.push(row.value);
  if(row.scheme==='tmdb')movies.push('tmdb_'+row.value);
 }
 return [...lids,...movies].sort();
}

function project(bag){
 if(bag.pointer.length){
  if(bag.pointer.some(row=>row.bodyVerified!==true))return {unproven:true};
  return {pointer:true,bodyVerified:true};
 }
 if(bag.fingerprint.length)return {fingerprint:true};
 if(bag.lineage.length)return {lineage:true};
 return null;
}

async function strictRows(db,sql,params){
 if(typeof db?.prepare!=='function')throw new Error('read_incomplete');
 const outcome=await db.prepare(sql).bind(...params).all();
 if(!outcome||!Array.isArray(outcome.results))throw new Error('read_incomplete');
 return outcome.results;
}

async function readFacts(db,ids){
 const grouped=new Map();
 if(!ids.length)return {grouped};
 for(const part of chunks(ids)){
  const payload=JSON.stringify(part);
  const rows=await strictRows(db,FACT_SQL,[payload,payload,payload]);
  for(const row of rows){
   if(!row||typeof row.filmId!=='string'||!['pointer','fingerprint','lineage'].includes(row.kind))throw new Error('facts_malformed');
   const bag=grouped.get(row.filmId)||{pointer:[],fingerprint:[],lineage:[]};
   let attrs;
   try{attrs=JSON.parse(row.attrs);}catch{throw new Error('facts_malformed');}
   if(!Array.isArray(attrs))throw new Error('facts_malformed');
   bag[row.kind].push({r2Key:row.r2Key,contentSha256:row.contentSha256,stamp:row.stamp??null,attrs});
   grouped.set(row.filmId,bag);
  }
 }
 return {grouped};
}

function markerOf(row){
 if(!row||row.mode!=='d1'||(row.writes!=='open'&&row.writes!=='held'))return null;
 if(!Number.isInteger(row.generation)||!Number.isInteger(row.queueGeneration)||!Number.isInteger(row.profileGeneration))return null;
 return {mode:row.mode,generation:row.generation,queueGeneration:row.queueGeneration,profileGeneration:row.profileGeneration,writes:row.writes};
}

async function readMarker(db){
 const rows=await strictRows(db,AUTHORITY_SQL,[]);
 if(rows.length!==1)throw new Error('read_incomplete');
 return markerOf(rows[0]);
}

export async function readPredictionIdentityObservations(env,queueIds){
 const ids=Array.isArray(queueIds)?queueIds.slice():[];
 const started=Date.now();
 const counter={statements:0,r2Reads:0};
 const counted=instrument(env,counter);
 const evidence=()=>({statements:counter.statements,r2Reads:counter.r2Reads,ms:Date.now()-started});
 let first;
 try{first=await resolveFilmIdentityBatch(counted,ids,{budget:createStatementBudget(3+Math.max(ids.length,1)*(IDENTITY_MAX_ROUNDS+2))});}
 catch{return {results:ids.map(queueId=>defer(queueId,'identity_unavailable')),evidence:evidence()};}
 const db=database(counted);
 let marker=null;
 try{marker=await readMarker(db);}catch{marker=null;}
 const spellings=[];
 for(const result of first.results)if(result?.http===200)spellings.push(...spellingsOf(result));
 let facts=null;
 if(marker){
  try{facts=await readFacts(db,[...new Set(spellings)]);}catch{facts=null;}
 }
 if(facts){
  for(const bag of facts.grouped.values()){
   for(const row of bag.pointer){
    try{
     const text=await objectText(await counted.BUCKET?.get(row.r2Key));
     const parsed=text==null?null:JSON.parse(text);
     row.bodyVerified=parsed!=null&&await sha256(parsed)===row.contentSha256;
    }catch{row.bodyVerified=false;}
   }
  }
 }
 let finalFacts=null;
 if(facts){
  try{finalFacts=await readFacts(db,[...new Set(spellings)]);}catch{finalFacts=null;}
 }
 let finalMarker=null,second=null;
 try{finalMarker=await readMarker(db);}catch{finalMarker=null;}
 try{second=await resolveFilmIdentityBatch(counted,ids,{budget:createStatementBudget(3+Math.max(ids.length,1)*(IDENTITY_MAX_ROUNDS+2))});}
 catch{second=null;}
 const authorityMoved=!marker||!finalMarker||marker.generation!==finalMarker.generation||marker.queueGeneration!==finalMarker.queueGeneration||marker.profileGeneration!==finalMarker.profileGeneration||marker.mode!==finalMarker.mode;
 const bagSignature=bag=>JSON.stringify(['pointer','fingerprint','lineage'].map(kind=>(bag[kind]||[]).map(row=>[row.r2Key,row.contentSha256,row.stamp??null,row.attrs??null])));
 const movedSpellings=new Set();
 if(!facts||!finalFacts){for(const spelling of new Set(spellings))movedSpellings.add(spelling);}
 else{
  const keys=new Set([...facts.grouped.keys(),...finalFacts.grouped.keys()]);
  for(const key of keys){
   if(bagSignature(facts.grouped.get(key)||{})!==bagSignature(finalFacts.grouped.get(key)||{}))movedSpellings.add(key);
  }
 }
 const results=ids.map((queueId,index)=>{
  const found=first.results[index];
  const again=second?.results?.[index];
  if(!found||found.http!==200)return defer(queueId,reasonOf(found));
  const capture=found.capture;
  if(!capture?.snapshot)return defer(queueId,'identity_unavailable');
  const authorized=spellingsOf(found);
  const token={
   generation:capture.generation,digest:capture.digest,predictionGeneration:marker?.generation??null,queueGeneration:marker?.queueGeneration??null,profileGeneration:marker?.profileGeneration??null,writes:marker?.writes??null,
   survivor:found.filmId,authorized,facts:null,
   revisions:capture.snapshot.revisions,redirects:capture.snapshot.redirects,retirements:capture.snapshot.decisions,claims:capture.snapshot.claimed,owned:capture.snapshot.owned,films:capture.snapshot.films,keys:capture.keys,
  };
  const same=again&&again.http===found.http&&again.verdict===found.verdict&&again.filmId===found.filmId&&again.capture?.digest===capture.digest&&JSON.stringify(spellingsOf(again))===JSON.stringify(authorized);
  if(!same)return {...defer(queueId,'identity_moved'),token};
  if(!marker)return {...defer(queueId,'facts_unavailable'),token};
  if(authorityMoved)return {...defer(queueId,'identity_moved'),token};
  if(!facts)return {...defer(queueId,'facts_unavailable'),token};
  const coexisting=[];
  const factMap=new Map();
  let unproven=false,moved=false;
  for(const key of authorized){
   const bag=facts.grouped.get(key)||{pointer:[],fingerprint:[],lineage:[]};
   coexisting.push({spelling:key,pointer:bag.pointer,fingerprint:bag.fingerprint,lineage:bag.lineage});
   if(movedSpellings.has(key)){moved=true;continue;}
   const projected=project(bag);
   if(projected?.unproven){unproven=true;continue;}
   factMap.set(key,projected);
  }
  token.facts=coexisting;
  if(moved)return {queueId,status:'defer',reason:'identity_moved',filmId:found.filmId,authorized,facts:null,representative:null,observation:null,token};
  if(unproven)return {queueId,status:'defer',reason:'unproven_body',filmId:found.filmId,authorized,facts:null,representative:null,observation:null,token};
  const observation=observePredictionIdentity({
   queueId:typeof queueId==='string'?queueId:'',
   claims:(capture.snapshot.claimed||[]).map(row=>({film:row.film,scheme:row.scheme,value:row.value,trusted:row.trusted?1:0,conflicting:row.conflicting?1:0})),
   redirects:(capture.snapshot.redirects||[]).map(row=>({from:row.from,to:row.to})),
   retirements:(capture.snapshot.decisions||[]).map(row=>({seq:row.seq,kind:row.kind,movie:row.movie,supersedes:row.supersedes})),
   films:capture.snapshot.films||[],
   facts:factMap,
  });
  if(observation.status==='ready'&&(observation.filmId!==found.filmId||!sameMembers(observation.authorized,authorized)))return {...defer(queueId,'identity_conflict'),token};
  return {queueId,...observation,token};
 });
 return {results,evidence:evidence()};
}
