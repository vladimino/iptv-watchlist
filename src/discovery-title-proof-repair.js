// AIR-721. The PREPARED single-target repair of a Discovery admission that predates the title proof (Wolf Man, tmdb 710295). It is NOT wired to any route, MCP tool, Workflow, Task or Cron, it is not part of the Worker bundle (`build.mjs` does not import
// it), and nothing calls it outside tests: it exists so that an owner-approved live operation has an exact, tested entrypoint and does not have to be improvised. Exposing it (and running it) needs a separate owner decision and GO.
//
// Entry points (both take ONE tmdb id; no list, no cohort, no scan):
//   preflightTitleProofRepair(env,{tmdbId})                      READ ONLY (D1 only, no provider call). Returns the pins {generation,payloadDigest,title} of the one current admission and the Film state.
//   runTitleProofRepair(env,{tmdbId,pins,now,fetchImpl,coordination}) The callable wrapper (still inert, not wired): acquires the Discovery lease, makes at most ONE TMDB request, calls the function below, releases the lease.
//   applyTitleProofRepair(env,{tmdbId,pins,fetchDetail,lease,now}) Pins are ALWAYS required (holder Film, identity, generation, payload digests, planned observation time). Re-reads them, makes ONE provider observation through `fetchDetail(tmdbId)` (the TMDB movie detail with translations; the caller supplies the existing TMDB client, this module has none),
//                                                                derives the proof, then two DISTINCT commits:
//     1. the admission commit  : `applyTitleProof` (discovery-authority.js): behind the Discovery lease/generation fence, sets `titleSource` on that ONE row and moves its generation;
//     2. the projection commit : `applyDiscoveryLocalization` (canonical-discovery-admission-producer.js): the receipted `film_localization_projection` unit, itself fenced at commit time on the committed admission row.
// No Discovery chunk, no wake, no sweep, no catch-up, no other producer, no other Film. Preconditions are checked before the provider call; a refusal writes nothing.
// Partial completion and lost replies: the authorization covers ONE provider observation. A provider failure is `spent`; an uncertain commit 1 returns the derived proof as `resume`, so a re-run never re-observes (`resume {spent:true}` without a proof stops). A repeat after commit 1 finds the same proof stored (`present`), makes NO provider call and goes straight to commit 2, which is bound to the pinned Film and admission identity and ends in an exact readback; a repeat after commit 2 is a settled no-op (the unit's digest binds the observation). The ordinary
// catch-up of the producer settles an unfinished commit 2 by itself once the proof is committed, so a lost commit 2 is never a dead end.
import {database,many,one} from './film-person-authority.js';
import {applyTitleProof,assertTitleProofLease,acquireLease,releaseLease} from './discovery-authority.js';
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

// The pins are the approval: the row the owner saw, byte for byte (`payloadDigest`), its proof-free content (`baseDigest`, stable across the proof write), its holders and the observation time the owner authorized.
const hex=async text=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
const stable=value=>Array.isArray(value)?'['+value.map(stable).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+stable(value[key])).join(',')+'}':JSON.stringify(value??null);
const isoOf=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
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
 const {titleSource,...base}=payload;
 return {state:'ok',filmId:claims[0].film_id,admissionFilmId:row.film_id,generation:Number(row.generation),canonicalIdentity:row.canonical_identity,title,hasProof:titleSource!=null,proof:titleSource??null,payloadDigest:await hex(row.payload_json),baseDigest:await hex(stable(base)),sources};
}

export async function preflightTitleProofRepair(env,{tmdbId,now=()=>new Date().toISOString()}={}){
 if(!ID.test(String(tmdbId??'')))return {state:'refused',reason:'invalid_tmdb_id'};
 const target=await readTarget(env,String(tmdbId));
 if(target.state!=='ok')return target;
 return {state:target.hasProof?'proven':'ready',tmdbId:String(tmdbId),filmId:target.filmId,pins:{filmId:target.filmId,admissionFilmId:target.admissionFilmId,canonicalIdentity:target.canonicalIdentity,generation:target.generation,payloadDigest:target.payloadDigest,baseDigest:target.baseDigest,title:target.title,plannedObservedAt:target.hasProof?null:now()},hasProof:target.hasProof,sourceRows:target.sources.length};
}

const PIN_STRINGS=['filmId','admissionFilmId','canonicalIdentity','payloadDigest','baseDigest','title'];
const pinsValid=pins=>!!pins&&typeof pins==='object'&&PIN_STRINGS.every(key=>typeof pins[key]==='string'&&pins[key])&&Number.isSafeInteger(pins.generation)&&isoOf(pins.plannedObservedAt);
// The stored proof is exactly the authorized observation: the pinned title and time, a complete explicit tmdb `ru` proof (an original title is the provider's and is not pinned).
const authorized=(proof,pins)=>!!proof&&proof.source==='tmdb'&&proof.language==='ru'&&proof.languageBasis==='explicit'&&proof.languageValue===pins.title&&proof.observedAt===pins.plannedObservedAt&&(proof.originalTitle===undefined||typeof proof.originalTitle==='string');

export async function applyTitleProofRepair(env,{tmdbId,pins,fetchDetail,lease,resume=null,now=()=>new Date().toISOString()}={}){
 const out={tmdbId:String(tmdbId??''),providerCalls:0,commits:{admission:null,projection:null}};
 if(!ID.test(out.tmdbId)||typeof fetchDetail!=='function')return {...out,state:'refused',reason:'invalid_input'};
 if(!pinsValid(pins))return {...out,state:'refused',reason:'pins_required'};
 if(Date.parse(pins.plannedObservedAt)>Date.parse(now()))return {...out,state:'refused',reason:'pins_moved'};
 const target=await readTarget(env,out.tmdbId);
 if(target.state!=='ok')return {...out,...target};
 // the holders and the proof-free content are pinned in every path
 if(pins.filmId!==target.filmId||pins.admissionFilmId!==target.admissionFilmId||pins.canonicalIdentity!==target.canonicalIdentity||pins.title!==target.title||pins.baseDigest!==target.baseDigest)return {...out,state:'refused',reason:'pins_moved'};
 let generation;
 if(!target.hasProof){
  if(pins.generation!==target.generation||pins.payloadDigest!==target.payloadDigest)return {...out,state:'refused',reason:'pins_moved'};
  // The authorization covers ONE provider observation. A re-run that reports an earlier observation (carried proof) reuses it; one that reports a spent observation without evidence stops: it never re-observes under the old pins.
  let proof=null;
  if(resume&&resume.proof){
   const carried=resume.proof;
   if(!authorized(carried,pins)||carried.languageValue!==target.title)return {...out,state:'refused',reason:'resume_evidence_invalid'};
   proof=carried;
  }else if(resume&&resume.spent)return {...out,state:'refused',reason:'observation_spent',next:'the one authorized provider observation was spent without a stored proof; a new owner-approved pin set (new plannedObservedAt) is needed'};
  // the same gate and lease the writer is fenced on, BEFORE the one provider request
  try{await assertTitleProofLease(env,lease);}catch(error){return {...out,state:'refused',reason:String(error?.code||'discovery_lease')};}
  if(!proof){
   let movie;
   try{out.providerCalls=1;movie=await fetchDetail(out.tmdbId);}catch{return {...out,state:'refused',reason:'provider_failed',spent:true,next:'the request may have been sent: re-run only with resume {spent:true} (it refuses) or with new owner-approved pins'};}
   if(String(movie?.id)!==out.tmdbId)return {...out,state:'refused',reason:'provider_identity_mismatch',spent:true};
   proof=titleProofFromDetail(movie,target.title,()=>pins.plannedObservedAt);
   if(!proof)return {...out,state:'refused',reason:'no_proof',spent:true};
  }
  let written;
  try{written=await applyTitleProof(env,{filmId:target.admissionFilmId,tmdbId:out.tmdbId,title:target.title,expectedGeneration:target.generation,titleSource:proof},{lease});}
  catch(error){return {...out,state:'unknown',reason:String(error?.code||'admission_commit_failed'),spent:true,resume:{proof},next:'re-run with the same pins and this `resume`: a landed proof is found, otherwise the carried observation is written; the provider is not called again'};}
  out.commits.admission=written.status;
  if(written.status!=='written')return {...out,state:'refused',reason:'admission_moved'};
  generation=written.generation;
 }else{
  // A repeat or a lost reply: the stored proof must be exactly the observation the pins authorized, on a row that moved only by that write.
  if(!authorized(target.proof,pins)||target.generation<=pins.generation)return {...out,state:'refused',reason:'stored_proof_not_authorized'};
  out.commits.admission='present';
  generation=target.generation;
 }
 // the projection commit is bound to the pinned holder Film and admission identity and to the exact committed observation
 let done;
 try{done=await applyDiscoveryLocalization(env,{tmdbId:out.tmdbId,now:()=>now(),expect:{generation,observedAt:pins.plannedObservedAt,languageValue:target.title,filmId:pins.filmId,admissionFilmId:pins.admissionFilmId,canonicalIdentity:pins.canonicalIdentity}});}
 catch(error){return {...out,state:'partial',reason:String(error?.code||'projection_commit_failed'),next:'re-run with the same pins: the proof is committed, the provider is not called again'};}
 out.commits.projection=done.state;
 if(done.state==='moved')return {...out,state:'moved',reason:done.holder==='moved'?'holder_moved_before_projection':'admission_moved_before_projection',generation};
 // `done` only on an EXACT readback of the authorized publication: same Film, admission identity, generation and proof, the source row of exactly the authorized observation, and a terminal projection outcome
 const after=await readTarget(env,out.tmdbId);
 if(after.state!=='ok')return {...out,state:'moved',reason:'admission_gone_before_readback',generation};
 if(after.filmId!==pins.filmId||after.admissionFilmId!==pins.admissionFilmId||after.canonicalIdentity!==pins.canonicalIdentity||after.generation!==generation||!authorized(after.proof,pins))return {...out,state:'moved',reason:after.filmId!==pins.filmId?'holder_moved_before_readback':'admission_moved_before_readback',generation};
 const exact=after.sources.find(item=>item.value===target.title&&String(item.observed_at)===pins.plannedObservedAt);
 if(exact&&(done.state==='applied'||done.state==='noop'))return {...out,state:'done',projection:done.state,generation,sourceRows:after.sources.length};
 if(!exact&&after.sources.some(item=>String(item.observed_at)>pins.plannedObservedAt))return {...out,state:'superseded',reason:'newer_observation_present',projection:done.state,generation,sourceRows:after.sources.length};
 return {...out,state:'partial',reason:exact?'projection_not_terminal':'readback_mismatch',projection:done.state,generation,sourceRows:after.sources.length,next:'re-run with the same pins'};
}

// The callable form of the repair: inert (nothing imports it), and a call is a production write that needs its own owner GO. It takes the Discovery lease, makes AT MOST ONE TMDB request (a budget of one, enforced here), and releases the lease in every path.
export async function runTitleProofRepair(env,{tmdbId,pins,resume=null,now=()=>new Date().toISOString(),fetchImpl=fetch,coordination=null,timeoutMs=12000}={}){
 const id=String(tmdbId??'');
 if(!ID.test(id)||!pinsValid(pins))return {tmdbId:id,providerCalls:0,state:'refused',reason:pinsValid(pins)?'invalid_input':'pins_required'};
 if(!env?.TMDB_API_READ_ACCESS_TOKEN)return {tmdbId:id,providerCalls:0,state:'refused',reason:'tmdb_not_configured'};
 let taken;
 try{taken=await acquireLease(env,{});}catch(error){return {tmdbId:id,providerCalls:0,state:'refused',reason:String(error?.code||'lease_unavailable')};}
 if(!taken?.handled||!taken.lease)return {tmdbId:id,providerCalls:0,state:'refused',reason:'lease_unavailable',...(taken?.busy?{busy:taken.busy.kind||true}:{})};
 let requests=0;
 const fetchDetail=async movieId=>{
  if(requests>=1)throw new Error('request budget of one is spent');
  requests++;
  const request=['https://api.themoviedb.org/3/movie/'+encodeURIComponent(movieId)+'?language=ru-RU&append_to_response=credits,translations,alternative_titles',{headers:{Authorization:'Bearer '+env.TMDB_API_READ_ACCESS_TOKEN,Accept:'application/json'},signal:AbortSignal.timeout(Math.min(12000,Math.max(1000,timeoutMs)))}];
  const response=coordination?await coordination.fetch(fetchImpl,...request,{scope:'tmdb'}):await fetchImpl(...request);
  if(!response.ok)throw new Error('TMDB HTTP '+response.status);
  return response.json();
 };
 let result;
 try{result=await applyTitleProofRepair(env,{tmdbId:id,pins,fetchDetail,lease:taken.lease,resume,now});}
 finally{
  var released=false;
  try{await releaseLease(env,taken.lease);released=true;}catch{released=false;}
 }
 return {...result,lease:{acquired:true,released},requests};
}
