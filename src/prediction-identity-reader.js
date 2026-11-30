// AIR-712 S2b. Binds observePredictionIdentity to one shared identity capture and one chunked fact read.
// This module is not in the Worker bundle and nothing in the runner imports it. It only reads.
// Coverage and the commit fence are later slices. The result is an identity and
// holder proof, not a permission to predict: coverage is not read here.
//
// A missing, held, moved or partial read defers. It is never returned as an empty snapshot. Every
// coexisting pointer, fingerprint and lineage row is kept on the token. The value passed to the pure
// observation has one holder class per spelling; two classes on one spelling defer as multi_holder.
// The pointer body is checked with the same canonical JSON hash the prediction domain uses. A second
// identity capture after the fact read refuses the answer when the digest moved.

import {createStatementBudget,resolveFilmIdentityBatch} from './film-aggregate-resolver.js';
import {database,many} from './film-person-authority.js';
import {observePredictionIdentity} from './prediction-identity-observation.js';

const CHUNK=80;
const FACTS=[
 ['prediction_pointer','pointer','updated_at'],
 ['prediction_fingerprint','fingerprint','generated_at'],
 ['prediction_lineage','lineage','replaced_at'],
];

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

async function predictionRows(db,table,stamp,ids){
 const rows=[];
 for(const part of chunks(ids)){
  const read=await many(db,`SELECT film_id AS filmId, r2_key AS r2Key, content_sha256 AS contentSha256, ${stamp} AS stamp FROM ${table} WHERE film_id IN (SELECT value FROM json_each(?))`,[JSON.stringify(part)]);
  rows.push(...read);
 }
 return rows;
}

function project(classes){
 if(!classes.length)return null;
 if(classes.length>1)return {multi:true};
 const kind=classes[0];
 if(kind==='pointer')return {pointer:true,bodyVerified:true};
 return {[kind]:true};
}

export async function readPredictionIdentityObservations(env,queueIds){
 const ids=Array.isArray(queueIds)?queueIds.map(id=>String(id??'')):[];
 const started=Date.now();
 let statements=0;
 const count=db=>{
  const inner=database(db);
  if(!inner||inner.__counted)return db;
  const prepare=inner.prepare.bind(inner);
  inner.prepare=sql=>{statements++;return prepare(sql);};
  inner.__counted=true;
  return db;
 };
 const counted=count(env);
 let first;
 try{first=await resolveFilmIdentityBatch(counted,ids,{budget:createStatementBudget()});}
 catch{return {results:ids.map(queueId=>defer(queueId,'identity_unavailable')),evidence:{statements,ms:Date.now()-started}};}
 const db=database(counted);
 let mode=null,predictionGeneration=null;
 try{
  const marker=await many(db,'SELECT mode, generation FROM prediction_domain_authority WHERE id=1',[]);
  mode=marker[0]?.mode??null;
  predictionGeneration=marker[0]?.generation??null;
 }catch{mode=null;}
 const spellings=[];
 for(const result of first.results){
  if(result?.http!==200)continue;
  for(const claim of result.authorized?.letterboxd_lid||[])spellings.push(claim);
  for(const claim of result.authorized?.tmdb_movie||[])spellings.push('tmdb_'+claim);
 }
 const grouped=new Map();
 let factsRead=mode==='d1';
 if(factsRead){
  try{
   for(const [table,kind,stamp] of FACTS){
    for(const row of await predictionRows(db,table,stamp,[...new Set(spellings)])){
     const bag=grouped.get(row.filmId)||{pointer:[],fingerprint:[],lineage:[]};
     bag[kind].push({r2Key:row.r2Key,contentSha256:row.contentSha256,stamp:row.stamp??null});
     grouped.set(row.filmId,bag);
    }
   }
  }catch{factsRead=false;}
 }
 let bodyFailure=false;
 if(factsRead){
  for(const bag of grouped.values()){
   for(const row of bag.pointer){
    try{
     const text=await objectText(await env.BUCKET?.get(row.r2Key));
     const parsed=text==null?null:JSON.parse(text);
     row.bodyVerified=parsed!=null&&await sha256(parsed)===row.contentSha256;
    }catch{row.bodyVerified=false;bodyFailure=true;}
   }
  }
 }
 let second;
 try{second=await resolveFilmIdentityBatch(counted,ids,{budget:createStatementBudget()});}
 catch{second=null;}
 const moved=!second||second.digest!==first.digest||second.generation!==first.generation;
 const results=ids.map((queueId,index)=>{
  const found=first.results[index];
  if(!found||found.http!==200){
   const reason=found?.verdict==='retired'?'retired':found?.verdict==='conflict'?'identity_conflict':found?.verdict==='cycle'?'redirect_cycle':found?.verdict==='invalid'?'spelling_invalid':found?.verdict==='unavailable'?'identity_unavailable':'identity_unproven';
   return defer(queueId,reason);
  }
  if(moved)return defer(queueId,'identity_moved');
  if(!factsRead||!first.snapshot)return defer(queueId,'facts_unavailable');
  const claims=(first.snapshot.claimed||[]).map(row=>({film:row.film,scheme:row.scheme,value:row.value,trusted:row.trusted?1:0,conflicting:row.conflicting?1:0}));
  const authorized=[...(found.authorized?.letterboxd_lid||[]),...(found.authorized?.tmdb_movie||[]).map(value=>'tmdb_'+value)];
  const coexisting=[];
  const facts={};
  let sameKey=false,unproven=false;
  for(const key of authorized){
   const bag=grouped.get(key)||{pointer:[],fingerprint:[],lineage:[]};
   const present=['pointer','fingerprint','lineage'].filter(kind=>bag[kind].length);
   coexisting.push({spelling:key,pointer:bag.pointer,fingerprint:bag.fingerprint,lineage:bag.lineage});
   if(present.length>1){sameKey=true;continue;}
   if(bag.pointer.some(row=>row.bodyVerified!==true)){unproven=true;facts[key]={pointer:true,bodyVerified:false};continue;}
   facts[key]=project(present);
  }
  const token={generation:first.generation,digest:first.digest,predictionGeneration,survivor:found.filmId,authorized,facts:coexisting};
  if(sameKey)return {queueId,status:'defer',reason:'multi_holder',filmId:found.filmId,authorized,facts:null,representative:null,observation:null,token};
  if(unproven||bodyFailure)return {queueId,status:'defer',reason:'unproven_body',filmId:found.filmId,authorized,facts:null,representative:null,observation:null,token};
  const observation=observePredictionIdentity({
   queueId,
   claims,
   redirects:(first.snapshot.redirects||[]).map(row=>({from:row.from,to:row.to})),
   retirements:(first.snapshot.decisions||[]).map(row=>({seq:row.seq,kind:row.kind,movie:row.movie,supersedes:row.supersedes})),
   films:first.snapshot.films||[],
   facts,
  });
  if(observation.status==='ready'&&observation.filmId!==found.filmId)return defer(queueId,'identity_conflict');
  return {queueId,...observation,token};
 });
 return {results,evidence:{statements,ms:Date.now()-started}};
}
