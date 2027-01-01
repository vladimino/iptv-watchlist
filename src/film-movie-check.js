// The check of one TMDB movie document before an admission by id (ADR 0321 decision 6, ADR 0337): movie only, adult and the Documentary/concert policy, a title. Writes nothing.
import {policyExcludedPresentedFilm as presentedFilmPolicy} from './presented-film-policy.js';

// The shape the shared presented-film policy (documentary, concert) reads.
const presented=(movie,tmdb)=>({title:movie.title,original:movie.original_title,overview:movie.overview,runtime:movie.runtime,year:Number(String(movie.release_date||'').slice(0,4))||null,tmdbId:tmdb,
 genres:(movie.genres||[]).map(genre=>genre.name),genreIds:(movie.genres||[]).map(genre=>genre.id)});

// `readMovie(env,tmdb)` answers the TMDB movie document. -> {movie,title,year} | {outcome:'refused',reason} | {pending:'source_unavailable'}. A failed read is never absence.
export async function checkTmdbMovie(env,tmdb,readMovie){
 let movie;
 try{movie=await readMovie(env,tmdb);}
 catch(error){return error?.message==='TMDB HTTP 404'?{outcome:'refused',reason:'not_a_movie'}:{pending:'source_unavailable'};}
 if(!movie||String(movie.id)!==tmdb)return {pending:'source_unavailable'};
 if(movie.adult===true||presentedFilmPolicy(presented(movie,tmdb)))return {outcome:'refused',reason:'policy_excluded'};
 const title=String(movie.original_title||movie.title||'').trim();
 if(!title)return {outcome:'refused',reason:'title_missing'};
 return {movie,title,year:Number(String(movie.release_date||'').slice(0,4))||null};
}
