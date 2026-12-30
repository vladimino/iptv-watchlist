// Stage A consumer adoption. The route asks `readPersonalConsumerAuthority` once: `legacy` leaves
// today's paths untouched, `d1` resolves Film identity and calls the I2 adapters, and `unavailable`
// is the existing typed fail-closed answer. Identity comes from verified `film_external_id` claims
// of the Film domain; this module never guesses from titles and never reads `film_alias`. Legacy readers stay in place until
// their own retirement. No write.
import {database,many,readAuthority} from './film-person-authority.js';
import {isRetiredHistoryClaim,retiredHistoryValues} from './canonical-catalog-reader.js';
import {readFilm} from './personal-facts.js';
import {formerMovieIds,uncontestedFormerMovieIds} from './film-former-ids.js';
import {readPersonalConsumerAuthority,readPersonalConsumerTerms,readFindsPersonalExclusions,attachPersonalToEntries,diagnosticsRatingDisposition} from './personal-consumers.js';

const TMDB_KEY=/^tmdb_([1-9]\d{0,11})$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const FILM_ID=/^film:[^\s]{1,190}$/;
const CHUNK=200;

const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;

export async function consumerAuthority(env){
 return readPersonalConsumerAuthority(env);
}

function addressOf(entry){
 if(!entry||typeof entry!=='object')return null;
 const key=typeof entry.key==='string'?entry.key:'';
 if(!key)return null;
 const tmdb=entry.tmdbId!=null&&/^[1-9]\d{0,11}$/.test(String(entry.tmdbId))?String(entry.tmdbId):(TMDB_KEY.exec(key)?.[1]||null);
 const letterboxd=typeof entry.letterboxd==='string'&&LID.test(entry.letterboxd)?entry.letterboxd:(!tmdb&&LID.test(key)?key:null);
 return {key,tmdbId:tmdb,letterboxd};
}

async function claimsOf(db,scheme,values){
 const out=[];
 for(let at=0;at<values.length;at+=CHUNK){
  const chunk=values.slice(at,at+CHUNK);
  if(!chunk.length)continue;
  out.push(...await many(db,'SELECT scheme,value,film_id AS filmId,trusted,conflicting FROM film_external_id WHERE scheme=? AND value IN (SELECT value FROM json_each(?))',[scheme,JSON.stringify(chunk)]));
 }
 return out;
}

async function filmClaims(db,filmIds){
 const out=[];
 for(let at=0;at<filmIds.length;at+=CHUNK){
  const chunk=filmIds.slice(at,at+CHUNK);
  if(!chunk.length)continue;
  out.push(...await many(db,"SELECT film_id AS filmId,scheme,value,trusted,conflicting FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND scheme IN ('tmdb','letterboxd','tmdb_dead')",[JSON.stringify(chunk)]));
 }
 return out;
}

async function redirected(db,filmIds){
 const found=new Set();
 for(let at=0;at<filmIds.length;at+=CHUNK){
  const chunk=filmIds.slice(at,at+CHUNK);
  if(!chunk.length)continue;
  for(const row of await many(db,'SELECT from_id AS filmId FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))',[JSON.stringify(chunk)]))found.add(row.filmId);
 }
 return found;
}

function ownerOf(rows){
 const own=rows.filter(isOwn);
 if(!rows.length)return {filmId:null};
 if(rows.some(row=>!(isOwn(row)&&row.filmId===own[0]?.filmId))||own.length!==1)return {conflict:true};
 return {filmId:own[0].filmId};
}

async function filmPersonOpen(env){
 try{
  const gate=await readAuthority(env);
  return gate?.state==='open';
 }catch{return false;}
}

// Resolve caller keys to `{key, filmId, sourceKeys}`. An unresolved or conflicting identity stays
// on the item with `filmId: null` so the I2 terms fail that film closed without poisoning the batch.
export async function resolveConsumerItems(env,entries){
 const addressed=(entries||[]).map(addressOf).filter(Boolean);
 const unresolved=()=>addressed.map(item=>({key:item.key,filmId:null,sourceKeys:[]}));
 const db=database(env);
 if(!db||!(await filmPersonOpen(env)))return unresolved();
 const tmdbIds=[...new Set(addressed.map(item=>item.tmdbId).filter(Boolean))];
 const lids=[...new Set(addressed.map(item=>item.letterboxd).filter(Boolean))];
 const tmdbClaims=tmdbIds.length?await claimsOf(db,'tmdb',tmdbIds):[];
 const lidClaims=lids.length?await claimsOf(db,'letterboxd',lids):[];
 const byTmdb=new Map(),byLid=new Map();
 for(const row of tmdbClaims){const list=byTmdb.get(String(row.value))||[];list.push(row);byTmdb.set(String(row.value),list);}
 for(const row of lidClaims){const list=byLid.get(String(row.value))||[];list.push(row);byLid.set(String(row.value),list);}
 const statedRetired=lids.length?await retiredHistoryValues(db,tmdbClaims):new Set();
 const owners=new Set();
 const decided=addressed.map(item=>{
  const movieRows=item.tmdbId?byTmdb.get(item.tmdbId)||[]:[];
  // Beside a Letterboxd id a retired claim is history; a bare retired movie id still names no Film.
  const movie=item.tmdbId?ownerOf(item.letterboxd?movieRows.filter(row=>!isRetiredHistoryClaim(row,statedRetired)):movieRows):{filmId:null};
  const lid=item.letterboxd?ownerOf(byLid.get(item.letterboxd)||[]):{filmId:null};
  if(movie.conflict||lid.conflict)return {...item,filmId:null,conflict:true};
  if(movie.filmId&&lid.filmId&&movie.filmId!==lid.filmId)return {...item,filmId:null,conflict:true};
  const filmId=movie.filmId||lid.filmId||null;
  if(filmId)owners.add(filmId);
  return {...item,filmId};
 });
 const ownerIds=[...owners];
 const held=ownerIds.length?await redirected(db,ownerIds):new Set();
 const ownRows=ownerIds.length?await filmClaims(db,ownerIds):[];
 const claimsByFilm=new Map();
 for(const row of ownRows){
  const list=claimsByFilm.get(row.filmId)||[];
  list.push(row);
  claimsByFilm.set(row.filmId,list);
 }
 // A retired movie claim is history (ADR 0057): it neither holds the Film nor becomes a source key, and a stated movie id equal to it does not contradict the Letterboxd id.
 const retired=await retiredHistoryValues(db,ownRows);
 // AIR-1302: the movie ids a Film has left stay source keys of its listing evidence, unless another Film claims one.
 const formerByFilm=await uncontestedFormerMovieIds((sql,params)=>many(db,sql,params),new Map([...claimsByFilm].map(([filmId,rows])=>[filmId,formerMovieIds(rows,claim=>isRetiredHistoryClaim(claim,retired))])));
 return decided.map(item=>{
  if(!item.filmId||item.conflict||held.has(item.filmId)||!FILM_ID.test(item.filmId))return {key:item.key,filmId:null,sourceKeys:[]};
  const stored=claimsByFilm.get(item.filmId)||[],rows=stored.filter(row=>row.scheme!=='tmdb_dead'&&!isRetiredHistoryClaim(row,retired));
  if(rows.some(row=>!isOwn(row)))return {key:item.key,filmId:null,sourceKeys:[]};
  const sourceKeys=[];
  for(const row of rows){
   if(row.scheme==='tmdb'&&/^[1-9]\d{0,11}$/.test(String(row.value)))sourceKeys.push('tmdb:'+row.value);
   if(row.scheme==='letterboxd'&&LID.test(String(row.value)))sourceKeys.push('letterboxd:'+row.value);
  }
  sourceKeys.push(...(formerByFilm.get(item.filmId)||[]).map(id=>'tmdb:'+id));
  const stated=item.tmdbId&&!stored.some(row=>String(row.value)===item.tmdbId&&isRetiredHistoryClaim(row,retired));
  if(stated&&!sourceKeys.includes('tmdb:'+item.tmdbId))return {key:item.key,filmId:null,sourceKeys:[]};
  return {key:item.key,filmId:item.filmId,sourceKeys:[...new Set(sourceKeys)]};
 });
}

async function identityUnavailable(env){
 return !(await filmPersonOpen(env));
}

export async function findsPersonalRoute(env,catalog){
 const authority=await consumerAuthority(env);
 if(authority.authority==='legacy')return {state:'legacy'};
 if(authority.authority!=='d1')return {state:'unavailable',reason:authority.reason||'unavailable'};
 if(await identityUnavailable(env))return {state:'unavailable',reason:'unavailable'};
 try{
  const addresses=[];
  for(const film of Object.values(catalog||{})){
   if(!film||!film.tmdbId||film.canonicalIdentity!=='tmdb:'+String(film.tmdbId))continue;
   addresses.push({key:String(film.id),tmdbId:String(film.tmdbId)});
  }
  const items=await resolveConsumerItems(env,addresses);
  return await readFindsPersonalExclusions(env,items);
 }catch{return {state:'unavailable',reason:'unavailable'};}
}

export async function attachViewPersonalRoute(env,films){
 const authority=await consumerAuthority(env);
 if(authority.authority==='legacy')return {state:'legacy',films};
 if(authority.authority!=='d1')return {state:'unavailable',reason:authority.reason||'unavailable'};
 if(await identityUnavailable(env))return {state:'unavailable',reason:'unavailable'};
 try{
  const addresses=Object.keys(films||{}).map(key=>({key}));
  const items=await resolveConsumerItems(env,addresses);
  const terms=await readPersonalConsumerTerms(env,items,{needListing:false});
  if(terms.state==='legacy')return {state:'legacy',films};
  if(terms.state!=='ok')return {state:'unavailable',reason:terms.reason||'unavailable'};
  const reads=new Map();
  for(const [key,term] of terms.terms)reads.set(key,term.read);
  return {state:'ok',films:attachPersonalToEntries(films,reads)};
 }catch{return {state:'unavailable',reason:'unavailable'};}
}

export async function freezePersonalRoute(env,filmKey){
 const authority=await consumerAuthority(env);
 if(authority.authority==='legacy')return {state:'legacy'};
 if(authority.authority!=='d1')return {state:'unavailable',reason:authority.reason||'unavailable'};
 if(await identityUnavailable(env))return {state:'unavailable',reason:'unavailable'};
 try{
  const [item]=await resolveConsumerItems(env,[{key:String(filmKey)}]);
  if(!item?.filmId)return {state:'ok',disposition:{disposition:'unknown',ratingState:'unknown',coverageState:'unavailable'},actualAtFreeze:null};
  const read=await readFilm(env,item.filmId);
  const disposition=diagnosticsRatingDisposition(read);
  return {state:'ok',disposition,actualAtFreeze:disposition.disposition==='rated'?read.rating.value:null};
 }catch{return {state:'unavailable',reason:'unavailable'};}
}
