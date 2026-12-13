// ADR 0256 slice S7, DORMANT. Discovery's immediate, reconcile and sweep admission through the existing unified commit, for a verified eligible TMDB movie
// whose Letterboxd id is unknown. Nothing imports this module from a Worker route, job, cron, producer or Admin action, and it is not bundled. It makes no
// upstream request and retains no raw TMDB document: the proof is recomputed from the committed `discovery_admission` row the caller already stored.
// The live Discovery writer remains `mutateFilm` in src/canonical-discovery-admission-producer.js until a separately gated activation replaces that call.
import {database,failed,many,one} from './film-person-authority.js';
import {TMDB_MOVIE_PROOF_KIND,admitUnified,tmdbMovieProofDigest} from './film-admission-unified.js';
import {admissionInput} from './canonical-discovery-admission-producer.js';

const CURRENT_SQL="SELECT film_id,tmdb_id,media_kind,canonical_identity,observation_key,generation,state,payload_json FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current'";
const SWEEP_SQL="SELECT film_id,tmdb_id,media_kind,canonical_identity,observation_key,generation,state,payload_json FROM discovery_admission a WHERE a.state='current' AND a.media_kind='movie' AND NOT EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb_id AND e.trusted=1 AND e.conflicting=0) ORDER BY a.tmdb_id LIMIT ?";

// The same exclusion the Discovery presentation gate already applies. Absent function fails closed: an unknown policy is not an eligible movie.
export function presentedFilmExcluded(entry){
 const fn=globalThis.policyExcludedPresentedFilm;
 if(typeof fn!=='function')throw failed('film_person_unavailable');
 return fn(entry)===true;
}

// Pure aside from the digest. A committed current movie row becomes the TMDB-movie proof, or a typed refusal. TV, a mismatched identity and an excluded
// presentation never become a proof. No network and no payload beyond the row.
export async function discoveryMovieProof(row){
 const refuse=reason=>({ok:false,reason});
 if(!row||typeof row!=='object'||row.state!=='current'||row.media_kind!=='movie')return refuse('not_a_current_movie');
 const tmdb=String(row.tmdb_id??'');
 if(!tmdb||row.canonical_identity!=='tmdb:'+tmdb)return refuse('canonical_identity');
 let entry=null;
 try{entry=JSON.parse(row.payload_json);}catch{return refuse('payload');}
 if(!entry||typeof entry!=='object'||Array.isArray(entry))return refuse('payload');
 const input=admissionInput('tmdb_'+tmdb,entry,'1970-01-01T00:00:00.000Z');
 if(!input)return refuse('not_eligible');
 if(presentedFilmExcluded(entry))return refuse('policy_excluded');
 const generation=Number(row.generation);
 if(!Number.isSafeInteger(generation)||generation<0)return refuse('generation');
 const observationKey=row.observation_key==null?null:String(row.observation_key);
 let proofDigest;
 try{proofDigest=await tmdbMovieProofDigest({tmdb,generation,observationKey,title:input.title});}
 catch{return refuse('not_verified');}
 return {ok:true,proof:{tmdb,kind:TMDB_MOVIE_PROOF_KIND,proofDigest,source:'discovery',canonicalIdentity:'tmdb:'+tmdb,generation,observationKey,title:input.title}};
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
 if(!row)return {outcome:'refused',terminal:true,reason:'source_unavailable'};
 return admitDiscoveryMovie(env,row,{now});
}

// Sweep: current movie admissions that have no trusted canonical Film, bounded by `limit`, in tmdb id order. Each row is admitted from storage alone.
export async function sweepDiscoveryMovies(env,{limit=5,now}={}){
 if(!Number.isInteger(limit)||limit<1)throw failed('film_person_invalid');
 const rows=await many(database(env),SWEEP_SQL,[limit]);
 const results=[];
 for(const row of rows)results.push({tmdbId:String(row.tmdb_id),...await admitDiscoveryMovie(env,row,{now})});
 return {results};
}
