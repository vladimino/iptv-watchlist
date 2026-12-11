// AIR-721. The PREPARED single-target repair of a Discovery admission that predates the title proof (Wolf Man, tmdb 710295). It is NOT wired to any route, MCP tool, Workflow, Task or Cron, it is not part of the Worker bundle (`build.mjs` does not import
// it), and nothing calls it outside tests: it exists so that an owner-approved live operation has an exact, tested entrypoint and does not have to be improvised. Exposing it (and running it) needs a separate owner decision and GO.
//
// Entry points (both take ONE tmdb id; no list, no cohort, no scan):
//   preflightTitleProofRepair(env,{tmdbId})                      READ ONLY (D1 only, no provider call). Returns the pins {generation,payloadDigest,title} of the one current admission and the Film state.
//   applyTitleProofRepair(env,{tmdbId,pins,fetchDetail,lease,now}) Re-reads the pins, makes ONE provider observation through `fetchDetail(tmdbId)` (the TMDB movie detail with translations; the caller supplies the existing TMDB client, this module has none),
//                                                                derives the proof, then two DISTINCT commits:
//     1. the admission commit  : `applyTitleProof` (discovery-authority.js): behind the Discovery lease/generation fence, sets `titleSource` on that ONE row and moves its generation;
//     2. the projection commit : `applyDiscoveryLocalization` (canonical-discovery-admission-producer.js): the receipted `film_localization_projection` unit, itself fenced at commit time on the committed admission row.
// No Discovery chunk, no wake, no sweep, no catch-up, no other producer, no other Film. Preconditions are checked before the provider call; a refusal writes nothing.
// Partial completion and lost replies: a repeat after commit 1 finds the same proof stored (`present`), makes NO provider call and goes straight to commit 2; a repeat after commit 2 is a settled no-op (the unit's digest binds the observation). The ordinary
// catch-up of the producer settles an unfinished commit 2 by itself once the proof is committed, so a lost commit 2 is never a dead end.
import {database,many,one} from './film-person-authority.js';
import {applyTitleProof} from './discovery-authority.js';
import {applyDiscoveryLocalization} from './canonical-discovery-admission-producer.js';

const RUSSIAN_TEXT=/[а-яё]/i;
const ID=/^[1-9]\d{0,11}$/;

// The same rule as `movieTitleSource` of src/discovery.js (a `ru` translation whose title equals the detail title, Russian text), kept in step by tests/discovery-title-proof-repair.mjs which runs both on the same fixtures. `old` keeps the observation time of an unchanged value.
export function titleProofFromDetail(movie,storedTitle,now=()=>new Date().toISOString()){
 const title=typeof movie?.title==='string'?movie.title.trim():'';
 if(!title||title!==storedTitle||!RUSSIAN_TEXT.test(title))return null;
 const hit=(movie?.translations?.translations||[]).some(item=>item?.iso_639_1==='ru'&&typeof item?.data?.title==='string'&&item.data.title.trim()===title);
 if(!hit)return null;
 const original=typeof movie?.original_title==='string'&&movie.original_title.trim()?movie.original_title.trim():null;
 return {source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:title,...(original?{originalTitle:original}:{}),observedAt:now()};
}

// The pin is the digest of the exact stored payload text (SHA-256 hex): the row the owner saw, byte for byte.
const payloadDigestOf=async json=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(json)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
async function readTarget(env,tmdbId){
 const db=database(env);
 const row=await one(db,"SELECT film_id, tmdb_id, generation, canonical_identity, payload_json FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current'",[tmdbId]);
 if(!row)return {state:'refused',reason:'no_current_admission'};
 let payload=null;try{payload=JSON.parse(row.payload_json);}catch{return {state:'refused',reason:'admission_unreadable'};}
 const title=typeof payload?.title==='string'?payload.title.trim():'';
 if(!title)return {state:'refused',reason:'admission_without_title'};
 const claims=await many(db,"SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0",[tmdbId]);
 if(claims.length!==1)return {state:'refused',reason:claims.length?'ambiguous_film':'no_film'};
 const sources=await many(db,"SELECT value, observed_at FROM film_localization_source WHERE film_id=? AND source='discovery'",[claims[0].film_id]);
 return {state:'ok',filmId:claims[0].film_id,admissionFilmId:row.film_id,generation:Number(row.generation),canonicalIdentity:row.canonical_identity,title,hasProof:payload.titleSource!=null,proof:payload.titleSource??null,payloadDigest:await payloadDigestOf(row.payload_json),sources};
}

export async function preflightTitleProofRepair(env,{tmdbId}={}){
 if(!ID.test(String(tmdbId??'')))return {state:'refused',reason:'invalid_tmdb_id'};
 const target=await readTarget(env,String(tmdbId));
 if(target.state!=='ok')return target;
 return {state:target.hasProof?'proven':'ready',tmdbId:String(tmdbId),filmId:target.filmId,pins:{generation:target.generation,payloadDigest:target.payloadDigest,title:target.title},hasProof:target.hasProof,sourceRows:target.sources.length};
}

export async function applyTitleProofRepair(env,{tmdbId,pins,fetchDetail,lease,now=()=>new Date().toISOString()}={}){
 const out={tmdbId:String(tmdbId??''),providerCalls:0,commits:{admission:null,projection:null}};
 if(!ID.test(out.tmdbId)||typeof fetchDetail!=='function')return {...out,state:'refused',reason:'invalid_input'};
 const target=await readTarget(env,out.tmdbId);
 if(target.state!=='ok')return {...out,...target};
 let proofGeneration=target.generation;
 if(!target.hasProof){
  // The pins are the approval: the row the owner saw. A moved row is refused BEFORE any provider call.
  if(!pins||pins.generation!==target.generation||pins.payloadDigest!==target.payloadDigest||pins.title!==target.title)return {...out,state:'refused',reason:'pins_moved'};
  let movie;
  try{out.providerCalls=1;movie=await fetchDetail(out.tmdbId);}catch{return {...out,state:'refused',reason:'provider_failed'};}
  if(String(movie?.id)!==out.tmdbId)return {...out,state:'refused',reason:'provider_identity_mismatch'};
  const proof=titleProofFromDetail(movie,target.title,now);
  if(!proof)return {...out,state:'refused',reason:'no_proof'};
  let written;
  try{written=await applyTitleProof(env,{filmId:target.admissionFilmId,tmdbId:out.tmdbId,title:target.title,expectedGeneration:target.generation,titleSource:proof},{lease});}
  catch(error){return {...out,state:'unknown',reason:String(error?.code||'admission_commit_failed'),next:'re-run: a stored proof is found and the provider is not called again'};}
  out.commits.admission=written.status;
  if(written.status!=='written'&&written.status!=='present')return {...out,state:'refused',reason:'admission_moved'};
  proofGeneration=written.generation;
 }else{
  // A lost reply or a repeat: the proof is stored. It must be a complete explicit tmdb `ru` proof of THIS title, otherwise nothing is built on it.
  const p=target.proof;
  if(!p||p.source!=='tmdb'||p.language!=='ru'||p.languageBasis!=='explicit'||p.languageValue!==target.title)return {...out,state:'refused',reason:'stored_proof_invalid'};
  out.commits.admission='present';
 }
 let done;
 try{done=await applyDiscoveryLocalization(env,{tmdbId:out.tmdbId,now:()=>now()});}
 catch(error){return {...out,state:'partial',reason:String(error?.code||'projection_commit_failed'),next:'re-run: the proof is committed, the provider is not called again'};}
 out.commits.projection=done.state;
 const after=await readTarget(env,out.tmdbId);
 const sources=after.state==='ok'?after.sources.length:null;
 return {...out,state:done.state==='applied'||done.state==='noop'?'done':'partial',projection:done.state,generation:proofGeneration,sourceRows:sources};
}
