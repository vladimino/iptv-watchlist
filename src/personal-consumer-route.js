// Stage A consumer adoption. The route asks `readPersonalConsumerAuthority` once: `legacy` leaves
// today's paths untouched, `d1` resolves Film identity and calls the I2 adapters, and `unavailable`
// is the existing typed fail-closed answer. Identity comes from verified `film_external_id` claims
// of the Film domain; this module never guesses from titles and never reads `film_alias`. Legacy readers stay in place until
// their own retirement. No write.
import {database,many,readAuthority} from './film-person-authority.js';
import {readFilm} from './personal-facts.js';
import {readPersonalConsumerAuthority,readPersonalConsumerTerms,readFindsPersonalExclusions,applyFilmPagePersonal,attachPersonalToEntries,readFooterPersonalCounts,diagnosticsRatingDisposition} from './personal-consumers.js';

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
  out.push(...await many(db,"SELECT film_id AS filmId,scheme,value,trusted,conflicting FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND scheme IN ('tmdb','letterboxd')",[JSON.stringify(chunk)]));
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
 const owners=new Set();
 const decided=addressed.map(item=>{
  const movie=item.tmdbId?ownerOf(byTmdb.get(item.tmdbId)||[]):{filmId:null};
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
 return decided.map(item=>{
  if(!item.filmId||item.conflict||held.has(item.filmId)||!FILM_ID.test(item.filmId))return {key:item.key,filmId:null,sourceKeys:[]};
  const rows=claimsByFilm.get(item.filmId)||[];
  if(rows.some(row=>!isOwn(row)))return {key:item.key,filmId:null,sourceKeys:[]};
  const sourceKeys=[];
  for(const row of rows){
   if(row.scheme==='tmdb'&&/^[1-9]\d{0,11}$/.test(String(row.value)))sourceKeys.push('tmdb:'+row.value);
   if(row.scheme==='letterboxd'&&LID.test(String(row.value)))sourceKeys.push('letterboxd:'+row.value);
  }
  if(item.tmdbId&&!sourceKeys.includes('tmdb:'+item.tmdbId))return {key:item.key,filmId:null,sourceKeys:[]};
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

export async function filmPagePersonalRoute(env,page,{tmdbId,letterboxd=null}={}){
 const authority=await consumerAuthority(env);
 if(authority.authority==='legacy')return {state:'legacy',page};
 if(authority.authority!=='d1')return {state:'unavailable',reason:authority.reason||'unavailable'};
 if(await identityUnavailable(env))return {state:'unavailable',reason:'unavailable'};
 try{
  const key='tmdb_'+tmdbId;
  const [item]=await resolveConsumerItems(env,[{key,tmdbId:String(tmdbId),letterboxd}]);
  const terms=await readPersonalConsumerTerms(env,[item||{key,filmId:null,sourceKeys:[]}],{needListing:false});
  if(terms.state==='legacy')return {state:'legacy',page};
  if(terms.state!=='ok')return {state:'unavailable',reason:terms.reason||'unavailable'};
  const read=terms.terms.get(item?.key||key)?.read;
  if(!read)return {state:'unavailable',reason:'unavailable'};
  return {state:'ok',page:applyFilmPagePersonal(page,read)};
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

export async function footerPersonalRoute(env,items){
 const authority=await consumerAuthority(env);
 if(authority.authority==='legacy')return {state:'legacy'};
 if(authority.authority!=='d1')return {state:'unknown',rating40to44:null,rating45plus:null};
 if(await identityUnavailable(env))return {state:'unknown',rating40to44:null,rating45plus:null};
 try{
  const addresses=(items||[]).map(item=>item.address);
  const resolved=await resolveConsumerItems(env,addresses);
  const byKey=new Map(resolved.map(item=>[item.key,item]));
  return await readFooterPersonalCounts(env,(items||[]).map(item=>({address:byKey.get(item.address.key)||{key:item.address.key,filmId:null,sourceKeys:[]},predictionBucket:item.predictionBucket})));
 }catch{return {state:'unknown',rating40to44:null,rating45plus:null};}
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
