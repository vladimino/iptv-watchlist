// ADR 0275 decision 4: the Film of a Diary feed item is named by its TMDB movie or TV id, through the trusted, non-conflicting `tmdb` or `tmdb_tv` claim. A TV id admits nothing (AIR-1302). A movie no Film claims is admitted through
// canonical Film admission from the verified TMDB movie. No Letterboxd page is read, and nothing is guessed from a title or a slug. An item that cannot be resolved or admitted now
// answers no Film: the run counts it, and it is tried again while it stays in the feed.
import {database,many,one} from './film-person-authority.js';
import {replacedMovieSuccessor} from './film-former-ids.js';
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

// The Film's trusted movie id the facts of a viewing are keyed by: the item's own when the Film claims it, else its only one, else none.
async function movieOf(db,filmId,tmdb){
 const rows=(await many(db,"SELECT value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme='tmdb'",[filmId])).filter(trusted).map(row=>row.value);
 return rows.includes(tmdb)?tmdb:rows.length===1?rows[0]:null;
}
const answer=async(db,filmId,tmdb)=>({filmId,lid:await lidOf(db,filmId),tmdb:await movieOf(db,filmId,tmdb)});

// A stored viewing names its Film: by its film id, or for an entry of the page reader by the trusted claim of its lid.
async function storedFilm(db,entry){
 if(entry.filmId)return filmOf(db,entry.filmId);
 const lid=entry.identity?.value;
 if(!lid)return null;
 const claims=(await many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=?",[lid])).filter(trusted);
 return claims.length===1?filmOf(db,claims[0].film_id):null;
}

// A slug already tied to something known: a stored viewing, a slug alias of a Film, a lid-only admission, or a Film's own Letterboxd permalink. Such a movie may be a Film under
// another id, so it is never admitted. A lid-only Film that carries none of these cannot be tied from stored data.
async function slugTied(db,slug,entries){
 if(!slug)return false;
 if(entries.some(entry=>(entry.aliases||[]).some(alias=>alias?.type==='letterboxd_slug'&&alias.value===slug)))return true;
 return !!(await one(db,"SELECT 1 AS hit FROM film_external_id WHERE scheme='letterboxd_slug' AND value=?",[slug])
  ||await one(db,'SELECT 1 AS hit FROM film_lid_admission WHERE slug=?',[slug])
  ||await one(db,'SELECT 1 AS hit FROM film_metadata WHERE url=?',['https://letterboxd.com/film/'+slug+'/']));
}

async function claimedFilm(db,tmdb,claims){
 if(claims.length!==1||!trusted(claims[0]))return null;
 const filmId=await filmOf(db,claims[0].film_id);
 return filmId?answer(db,filmId,tmdb):null;
}

// AIR-1302 (ADR 0275 amendment): an id one Film alone left for a successor movie (ADR 0305) names that Film, under the successor's claim. Asked only for an id with no `tmdb` claim,
// so a retired id (ADR 0057, it keeps an untrusted claim) is not followed; a TV successor and an id two Films left are not either.
async function replacedFilm(db,tmdb){
 const successor=await replacedMovieSuccessor((sql,params)=>many(db,sql,params),tmdb);
 return successor?claimedFilm(db,successor,await claimsOf(db,successor)):null;
}

async function resolveOne(env,db,tmdb,tied,remaining){
 let claims=await claimsOf(db,tmdb);
 if(!claims.length){
  const moved=await replacedFilm(db,tmdb);
  if(moved)return moved;
  if(await tied()||remaining()<ADMIT_MARGIN_MS)return null;
  // A refusal, a closed admission marker, an unavailable or cooled-down TMDB and a lost race all leave the item for a later read.
  try{await admit(env,tmdb);}catch(error){console.warn(JSON.stringify({event:'diary_feed_admission_failed',code:String(error?.code||error?.name||'error').slice(0,60)}));return null;}
  claims=await claimsOf(db,tmdb);
 }
 return claimedFilm(db,tmdb,claims);
}

// AIR-1302 (ADR 0275 amendment): a TV item names the one live Film that holds its TV id. Any other claim row of the id, whatever its trust, contests it, and a merged-away Film takes nothing. A removed Film takes its facts like any other (ADR 0311).
async function seriesFilm(db,tvId){
 const claims=await many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='tmdb_tv' AND value=?",[tvId]);
 if(claims.length!==1||!trusted(claims[0]))return null;
 const id=claims[0].film_id;
 return await filmOf(db,id)===id?id:null;
}
// A TV viewing states no movie id.
const series=async(db,filmId)=>filmId?{filmId,lid:await lidOf(db,filmId),tmdb:null}:null;

// -> one entry per row: {filmId, lid, tmdb} or null. `entries` is the stored history, read first: a stored viewing id names its Film whatever the item's movie id says.
// A database failure is thrown: the read fails and is repeated.
export async function resolveFeedFilms(env,rows,{remaining=()=>Infinity,entries={}}={}){
 const db=database(env),seen=new Map(),out=[],stored=Object.values(entries);
 const own=row=>row.viewingId?entries['viewing:'+row.viewingId]:undefined;
 // A movie id of which one item is a stored viewing, or has a known slug, is not an unknown movie.
 const tied=async tmdb=>{for(const row of rows.filter(row=>row.tmdb===tmdb))if(own(row)||await slugTied(db,row.slug,stored))return true;return false;};
 for(const row of rows){
  if(!db){out.push(null);continue;}
  const tv=row.mediaType==='tv',entry=own(row);
  if(entry){const filmId=await storedFilm(db,entry);out.push(tv?await series(db,filmId):filmId?await answer(db,filmId,row.tmdb):null);continue;}
  if(tv){out.push(row.tvId?await series(db,await seriesFilm(db,row.tvId)):null);continue;}
  if(!row.tmdb){out.push(null);continue;}
  if(!seen.has(row.tmdb))seen.set(row.tmdb,await resolveOne(env,db,row.tmdb,()=>tied(row.tmdb),remaining));
  out.push(seen.get(row.tmdb));
 }
 return out;
}

// Stored film ids that a merge has since redirected: Map old -> survivor.
export async function survivingFilms(env,filmIds){
 const db=database(env),out=new Map();
 if(db)for(const id of new Set(filmIds)){const survivor=await filmOf(db,id);if(survivor&&survivor!==id)out.set(id,survivor);}
 return out;
}

// The Film a lid or a `tmdb_<n>` id names, by its one trusted claim (indexed), and the trusted lids of a Film.
export async function filmOfId(env,id){
 const db=database(env);if(!db)return null;
 const movie=/^tmdb_([1-9]\d{0,11})$/.exec(id);
 const claims=(await many(db,'SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme=? AND value=?',[movie?'tmdb':'letterboxd',movie?movie[1]:id])).filter(trusted);
 return claims.length===1?filmOf(db,claims[0].film_id):null;
}
export async function lidsOfFilm(env,filmId){
 const db=database(env);if(!db||!filmId)return [];
 return (await many(db,"SELECT value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme='letterboxd'",[filmId])).filter(trusted).map(row=>row.value);
}
