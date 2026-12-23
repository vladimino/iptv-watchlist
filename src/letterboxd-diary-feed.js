// ADR 0275 decision 4: the Film of a Diary feed item is named by its TMDB movie id, through the trusted, non-conflicting `tmdb` claim. A movie no Film claims is admitted through
// canonical Film admission from the verified TMDB movie. No Letterboxd page is read, and nothing is guessed from a title or a slug. An item that cannot be resolved or admitted now
// answers no Film: the run counts it, and it is tried again while it stays in the feed.
import {database,many,one} from './film-person-authority.js';
import {TMDB_DIARY_PROOF_KIND,admitUnified,tmdbDiaryProofDigest} from './film-admission-unified.js';
import {policyExcludedPresentedFilm as presentedFilmPolicy} from './presented-film-policy.js';

const REDIRECT_HOPS=4,ADMIT_MARGIN_MS=5000;
const trusted=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;
const claimsOf=(db,tmdb)=>many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='tmdb' AND value=?",[tmdb]);

async function filmOf(db,claim){
 let id=claim;
 for(let hop=0;hop<=REDIRECT_HOPS;hop++){
  const next=await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[id]);
  if(!next)return await one(db,'SELECT 1 AS hit FROM film WHERE id=?',[id])?id:null;
  id=next.to_film_id;
 }
 return null;
}
// The Film's one trusted Letterboxd id, or none. It is filled when the Film has one and is otherwise empty.
async function lidOf(db,filmId){
 const rows=(await many(db,"SELECT value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme='letterboxd'",[filmId])).filter(trusted);
 return rows.length===1?rows[0].value:null;
}

// The shape the shared presented-film policy (documentary, concert) reads.
const presented=(movie,tmdb)=>({title:movie.title,original:movie.original_title,overview:movie.overview,runtime:movie.runtime,year:Number(String(movie.release_date||'').slice(0,4))||null,tmdbId:tmdb,
 genres:(movie.genres||[]).map(genre=>genre.name),genreIds:(movie.genres||[]).map(genre=>genre.id)});

async function admit(env,tmdb){
 const movie=await tmdbRequest(env,'movie/'+tmdb+'?language=ru-RU&append_to_response=translations,credits,keywords');
 if(!movie||String(movie.id)!==tmdb||movie.adult===true||presentedFilmPolicy(presented(movie,tmdb)))return;
 const title=String(movie.original_title||movie.title||'').trim();
 if(!title)return;
 await admitUnified(env,{tmdb,proof:{tmdb,kind:TMDB_DIARY_PROOF_KIND,source:'letterboxd_diary',canonicalIdentity:'tmdb:'+tmdb,title,proofDigest:await tmdbDiaryProofDigest({tmdb,title})}});
}

async function resolveOne(env,db,tmdb,remaining){
 let claims=await claimsOf(db,tmdb);
 if(!claims.length){
  if(remaining()<ADMIT_MARGIN_MS)return null;
  // A refusal, a closed admission marker, an unavailable or cooled-down TMDB and a lost race all leave the item for a later read.
  try{await admit(env,tmdb);}catch(error){console.warn(JSON.stringify({event:'diary_feed_admission_failed',code:String(error?.code||error?.name||'error').slice(0,60)}));return null;}
  claims=await claimsOf(db,tmdb);
 }
 if(claims.length!==1||!trusted(claims[0]))return null;
 const filmId=await filmOf(db,claims[0].film_id);
 return filmId?{filmId,lid:await lidOf(db,filmId)}:null;
}

// -> one entry per row: {filmId, lid} or null. A database failure is thrown: the read fails and is repeated.
export async function resolveFeedFilms(env,rows,{remaining=()=>Infinity}={}){
 const db=database(env),seen=new Map(),out=[];
 for(const row of rows){
  if(!db||row.mediaType!=='movie'||!row.tmdb){out.push(null);continue;}
  if(!seen.has(row.tmdb))seen.set(row.tmdb,await resolveOne(env,db,row.tmdb,remaining));
  out.push(seen.get(row.tmdb));
 }
 return out;
}
