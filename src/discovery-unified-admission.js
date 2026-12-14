// ADR 0256 slice S7. Discovery's immediate, reconcile and sweep admission through the existing unified commit, for a verified eligible TMDB movie whose
// Letterboxd id is unknown. The Discovery admission producer calls `reconcileDiscoveryMovie`. This module makes no upstream request and retains no raw TMDB
// document: the proof is recomputed from the committed `discovery_admission` row the caller already stored. `applyDiscoveryAdmission` remains the historical
// `mutateFilm` unit and is not called from here.
import {database,failed,many,one} from './film-person-authority.js';
import {TMDB_MOVIE_PROOF_KIND,admitUnified,proofFromDiscoveryRow,tmdbMovieProofDigest} from './film-admission-unified.js';
import {policyExcludedPresentedFilm as presentedFilmPolicy} from './presented-film-policy.js';

const CURRENT_SQL="SELECT film_id,tmdb_id,media_kind,canonical_identity,observation_key,generation,state,payload_json FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current'";
// The same sample the live sweep uses (`ORDER BY random()`), so a refused prefix cannot occupy every later page. There is no cursor and no queue.
const SWEEP_SQL="SELECT film_id,tmdb_id,media_kind,canonical_identity,observation_key,generation,state,payload_json FROM discovery_admission a WHERE a.state='current' AND a.media_kind='movie' AND NOT EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb_id AND e.trusted=1 AND e.conflicting=0) ORDER BY random() LIMIT ?";

// The same exclusion the Discovery presentation gate already applies. Absent function fails closed: an unknown policy is not an eligible movie.
export function presentedFilmExcluded(entry){
 if(typeof presentedFilmPolicy!=='function')throw failed('film_person_unavailable');
 return presentedFilmPolicy(entry)===true;
}

// Pure aside from the digest. A committed current movie row becomes the TMDB-movie proof, or a typed refusal. Eligibility and the original title are the same
// derivation the direct entry re-reads. TV, a mismatched identity and an excluded presentation never become a proof. No network and no payload beyond the row.
export async function discoveryMovieProof(row){
 const built=proofFromDiscoveryRow(row);
 if(!built.ok)return built;
 const facts=built.facts;
 let proofDigest;
 try{proofDigest=await tmdbMovieProofDigest(facts);}
 catch{return {ok:false,reason:'not_verified'};}
 return {ok:true,proof:{tmdb:facts.tmdb,kind:TMDB_MOVIE_PROOF_KIND,proofDigest,source:'discovery',canonicalIdentity:'tmdb:'+facts.tmdb,generation:facts.generation,observationKey:facts.observationKey,title:facts.title}};
}

// Immediate: one committed admission row, already verified by Discovery. The row is the source; this function does not fetch.
export async function admitDiscoveryMovie(env,row,{now}={}){
 const built=await discoveryMovieProof(row);
 if(!built.ok)return {outcome:'refused',terminal:true,reason:built.reason};
 return admitUnified(env,{tmdb:built.proof.tmdb,proof:built.proof,...(now!==undefined?{now}:{})});
}

// Reconcile: re-read the current admission of one movie and admit from that row. A generation that moved is a different proof; a Film already holding the
// claim is `present` and is not rewritten.
export async function reconcileDiscoveryMovie(env,tmdbId,{now}={}){
 const row=await one(database(env),CURRENT_SQL,[String(tmdbId)]);
 if(!row)return {outcome:'source_unavailable',terminal:false,reason:'source_unavailable'};
 return admitDiscoveryMovie(env,row,{now});
}

// Sweep helper for a direct caller. The live producer keeps its own sample and calls `reconcileDiscoveryMovie`, so this function is not that loop.
// `deadline` is the same stop (`Date.now()>=deadline` before the sample and between rows). A past deadline attempts nothing. Refused rows stay eligible to be
// sampled again, and the random order means a later call can reach a movie this call did not draw.
export async function sweepDiscoveryMovies(env,{limit=5,now,deadline=null}={}){
 if(!Number.isInteger(limit)||limit<1)throw failed('film_person_invalid');
 const late=()=>Number.isFinite(deadline)&&Date.now()>=deadline;
 if(late())return {results:[]};
 const rows=await many(database(env),SWEEP_SQL,[limit]);
 const results=[];
 for(const row of rows){
  if(late())break;
  results.push({tmdbId:String(row.tmdb_id),...await admitDiscoveryMovie(env,row,{now})});
 }
 return {results};
}
