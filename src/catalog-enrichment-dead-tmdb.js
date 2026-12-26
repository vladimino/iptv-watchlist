// ADR 0305: a Film whose trusted TMDB movie id answers 404 moves to the surviving TMDB record of the same work when an IMDb id of the dead record resolves to exactly one movie. The Film keeps its `film.id`; the dead id stays
// as an untrusted `tmdb_dead` row (never a `tmdb` claim again), so the old address still resolves. No claim is changed on any doubt: every refusal is typed and logged.
import {database,failed,many,one} from './film-person-authority.js';
import {mutateFilm} from './canonical-mutations.js';
import {fetchImdbFromWikidata,findTmdbByImdb,fetchImdbRedirect,fetchTmdbIdentity} from './catalog-enrichment-sources.js';

export const DEAD_SCHEME='tmdb_dead';
export const RECHECK_MS=7*24*3600000;
export const UNAVAILABLE_RECHECK_MS=24*3600000;
export const DEAD_IDS_PER_RUN=2;

// Due only on a fresh 404 of the anchored movie, once the core part is in deferred repair (or on the answer that stops it, ADR 0219 amendment of 2026-12-26) and its previous failure was not-found too (never one answer), and no earlier than the recorded next attempt.
export function deadTmdbDue({answer,row,priorFailure,anchor,state,now}){
 if(!anchor||answer?.status!=='failed'||answer.httpStatus!==404||!(row?.status==='deferred_repair'||(row?.status==='needs_attention'&&row.reason==='not_found_stopped'))||priorFailure!=='not_found')return false;
 return !(state?.tmdbId===anchor.value&&state.nextAt>now);
}
const answerOf=answer=>answer.status==='ok'?(answer.ids.length?'imdb':'no_imdb'):answer.reason;
// Why this Film is outside the automatic path, or null.
async function outsideScope(db,filmId,tmdbId){
 const claims=await many(db,"SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','tmdb_tv','letterboxd')",[filmId]);
 if(claims.some(row=>row.scheme==='letterboxd'))return 'has_letterboxd_claim';
 if(claims.length!==1||claims[0].scheme!=='tmdb'||claims[0].value!==tmdbId||Number(claims[0].trusted)!==1||Number(claims[0].conflicting)!==0)return 'claims_not_single';
 const film=await one(db,'SELECT canonical_identity FROM film WHERE id=?',[filmId]);
 if(film?.canonical_identity!=null&&film.canonical_identity!=='tmdb:'+tmdbId)return 'canonical_identity_differs';
 if(await one(db,"SELECT 1 AS x FROM film_dimension WHERE film_id=? AND dimension='identity' AND (status='reviewed' OR COALESCE(authority,'')='owner')",[filmId]))return 'identity_owner_held';
 if(await one(db,'SELECT 1 AS x FROM tmdb_retirement_decision WHERE film_id=? LIMIT 1',[filmId]))return 'owner_retirement';
 if(await one(db,'SELECT 1 AS x FROM film_rated_admission WHERE film_id=?',[filmId]))return 'rated_admission';
 return null;
}
// The successor id must be free: no claim of any trust state, no Film or redirect spelled by it. An existing survivor needs a merge, which this path does not do.
export const FREE_SQL="NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme IN ('tmdb','tmdb_dead') AND value=?) AND NOT EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)";
export const freeParams=next=>[next,'film:tmdb:'+next,'film:tmdb:'+next];

// The same facts as `outsideScope`, asserted inside the write batch: they can change while the sources are read. Binds the Film id (4 times) and the dead movie id.
const HELD_SQL="NOT EXISTS (SELECT 1 FROM film_dimension WHERE film_id=? AND dimension='identity' AND (status='reviewed' OR COALESCE(authority,'')='owner')) AND NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE film_id=?) AND NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','tmdb_tv','letterboxd') AND NOT (scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0)) AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision WHERE film_id=?)";
const heldParams=(filmId,tmdbId)=>[filmId,filmId,filmId,tmdbId,filmId];
export const comparable=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,'');
// What the Film itself stores to compare a successor with: its year, titles, and the TMDB ids and names of its directors and cast.
export async function storedIdentity(db,filmId){
 const year=Number((await one(db,'SELECT year FROM film_metadata WHERE film_id=?',[filmId]))?.year??0);
 const titles=await many(db,"SELECT original_title AS value FROM film WHERE id=? UNION ALL SELECT value FROM film_alias WHERE film_id=? AND kind<>'letterboxd_short_code' UNION ALL SELECT value FROM film_localization_source WHERE film_id=?",[filmId,filmId,filmId]);
 const people=await many(db,"SELECT person_id,NULL AS value FROM film_person_credit WHERE film_id=? UNION ALL SELECT c.person_id,a.value FROM film_person_credit c JOIN person_alias a ON a.person_id=c.person_id WHERE c.film_id=? UNION ALL SELECT c.person_id,'tmdb:'||e.value FROM film_person_credit c JOIN person_external_id e ON e.person_id=c.person_id AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 WHERE c.film_id=?",[filmId,filmId,filmId]);
 const ids=new Set(),names=[];
 for(const row of people){
  const id=/^person:tmdb_(?:actor|director)\/([1-9]\d*)$/.exec(row.person_id)?.[1]??/^tmdb:([1-9]\d*)$/.exec(row.value??'')?.[1];
  if(id)ids.add(id);
  if(row.value&&!row.value.startsWith('tmdb:'))names.push(comparable(row.value));
 }
 return {year,titles:new Set(titles.map(row=>comparable(row.value)).filter(Boolean)),ids,names:new Set(names.filter(Boolean))};
}
// The successor must also look like the Film: a stored title, or a stored director or cast member (by TMDB person id or name), and no year further than one apart.
async function successorMismatch(db,filmId,identity){
 const stored=await storedIdentity(db,filmId);
 if(stored.year&&identity.year&&Math.abs(stored.year-identity.year)>1)return 'successor_year_differs';
 if(!stored.titles.size&&!stored.ids.size&&!stored.names.size)return 'successor_nothing_to_compare';
 if(identity.titles.some(value=>stored.titles.has(comparable(value))))return null;
 if(identity.people.some(person=>stored.ids.has(person.id)||person.names.some(name=>stored.names.has(comparable(name)))))return null;
 return 'successor_does_not_match';
}

// The one write of a replaced movie id, shared by this path and the owner's manual choice (ADR 0305): one fenced batch removes the old `tmdb` claim, adds the new one and keeps the old id as the untrusted `tmdb_dead` row.
// `expectedRevision` (the manual choice) refuses a Film that changed since the owner looked; without it the revision is read here.
export async function writeSuccessor(env,{filmId,from,to,contractVersion,now,source,proof,guards,evidence=[],expectedRevision=null}){
 const db=database(env);
 const stored=await one(db,'SELECT canonical_identity FROM film WHERE id=?',[filmId]);
 const revision=expectedRevision??Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[filmId]))?.revision??0);
 await mutateFilm(env,{id:filmId,expectedRevision:revision,at:now,requireExisting:true,
  film:{contractVersion,...(stored?.canonical_identity?{canonicalIdentity:'tmdb:'+to}:{}),
   removeExternalIds:[{scheme:'tmdb',value:from}],
   externalIds:[{scheme:'tmdb',value:to,trusted:true,conflicting:false,provenance:{source,verified:true,replaced:from,...proof}},
    {scheme:DEAD_SCHEME,value:from,trusted:false,conflicting:false,provenance:{source,reason:'movie_not_found',replacedBy:to,...proof}}]},
  guards,
  evidence:[["UPDATE film_dimension SET provenance_json=json_set(provenance_json,'$.tmdbId',?) WHERE film_id=? AND dimension='identity' AND json_valid(provenance_json) AND json_extract(provenance_json,'$.tmdbId')=?",[to,filmId,from]],...evidence]});
}

// -> {moved, reason, successor?}. `record(state)` persists the pacing state BEFORE any identity write, so a failing write is not retried in a loop.
export async function followDeadTmdbId(env,{filmId,tmdbId,contractVersion,now,coordinator=null,fetchImpl=fetch,guards,record}){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const sources={};
 const end=async(reason,{retry=RECHECK_MS,successor=null,moved=false,imdb=null}={})=>{
  if(!moved)await record({tmdbId,checkedAt:now,nextAt:new Date(Date.parse(now)+retry).toISOString(),reason});
  console.warn(JSON.stringify({event:'catalog_enrichment_dead_tmdb',filmId,tmdbId,moved,reason,...sources,...(imdb?{imdb}:{}),...(successor?{successor}:{})}));
  return {moved,reason,...(successor?{successor}:{})};
 };
 const outside=await outsideScope(db,filmId,tmdbId);
 if(outside)return end(outside);
 // Wikidata only: Letterboxd refuses the Worker on this address, and each refusal paused its other Letterboxd requests (ADR 0305, amendment of 2026-12-26)
 const wikidata=await fetchImdbFromWikidata(env,{tmdbId,coordinator,fetchImpl});
 sources.wikidata=answerOf(wikidata);
 const ids=wikidata.status==='ok'?[...new Set(wikidata.ids)]:[];
 // a refusal is an answer of its own (no evidence) and waits the full interval; an outage or a cooldown is asked again sooner
 const unavailable=wikidata.status==='transport'&&!['forbidden','challenge'].includes(wikidata.reason);
 if(!ids.length)return end('no_imdb_evidence',{retry:unavailable?UNAVAILABLE_RECHECK_MS:RECHECK_MS});
 if(ids.length>1)return end('imdb_ids_disagree');
 let imdb=ids[0],redirectedFrom=null;
 let found=await findTmdbByImdb(env,{imdbId:imdb,coordinator,fetchImpl});
 // the id of the dead record can itself be a merged IMDb title: one redirect step, only when TMDB knows nothing under the old id
 if(found.status==='ok'&&!found.tv&&!found.movies.length){
  const redirect=await fetchImdbRedirect(env,{imdbId:imdb,coordinator,fetchImpl});
  sources.imdbPage=redirect.status==='ok'?'redirect':redirect.reason;
  if(redirect.status==='ok'){redirectedFrom=imdb;imdb=redirect.id;found=await findTmdbByImdb(env,{imdbId:imdb,coordinator,fetchImpl});}
  else if(redirect.status==='transport'&&!['forbidden','challenge'].includes(redirect.reason))return end('imdb_unresolved',{retry:UNAVAILABLE_RECHECK_MS,imdb});
 }
 if(found.status!=='ok')return end('find_'+found.reason,{retry:UNAVAILABLE_RECHECK_MS,imdb});
 if(found.tv)return end('imdb_is_tv',{imdb});
 if(found.movies.length!==1)return end(found.movies.length?'imdb_several_movies':'imdb_unresolved',{imdb});
 const successor=found.movies[0];
 if(!/^[1-9]\d{0,11}$/.test(successor)||successor===tmdbId)return end('imdb_unresolved',{imdb});
 if(!await one(db,'SELECT 1 AS x WHERE '+FREE_SQL,freeParams(successor)))return end('successor_exists',{imdb,successor});
 const identity=await fetchTmdbIdentity(env,{id:successor,coordinator,fetchImpl});
 if(identity.status!=='ok')return end('successor_'+identity.reason,{retry:UNAVAILABLE_RECHECK_MS,imdb,successor});
 const mismatch=await successorMismatch(db,filmId,identity);
 if(mismatch)return end(mismatch,{imdb,successor});
 // paced before the write as well: a write that fails or is refused waits like any other attempt
 await record({tmdbId,checkedAt:now,nextAt:new Date(Date.parse(now)+UNAVAILABLE_RECHECK_MS).toISOString(),reason:'moving'});
 const proof={adr:'0305',imdb,...(redirectedFrom?{imdbRedirectedFrom:redirectedFrom}:{}),evidence:['wikidata'],observedAt:now};
 try{
 await writeSuccessor(env,{filmId,from:tmdbId,to:successor,contractVersion,now,source:'tmdb_successor',proof,
  guards:[...guards,{sql:FREE_SQL,params:freeParams(successor)},{sql:HELD_SQL,params:heldParams(filmId,tmdbId)}]});
 }catch(error){
  // a guard or the revision refused the batch: nothing was written; the next attempt reads the Film again
  if(error?.code!=='film_person_precondition'&&error?.code!=='film_person_revision_conflict')throw error;
  return end('write_refused',{retry:UNAVAILABLE_RECHECK_MS,imdb,successor});
 }
 return end('imdb_successor',{moved:true,imdb,successor});
}
