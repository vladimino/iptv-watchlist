// AIR-712 S2, identity and holder observation only. The Worker bundle does not include this
// module, and nothing in the runner imports it. It does not read D1 or R2. A later slice binds
// the set-based statements and the ratings-link coverage verdict. The commit fence stays in S3.
//
// Input contract. `claims`, `redirects`, `retirements`, `films` and `facts` are one complete
// observation each. Omitting any of them, or passing null, is not an empty observation. An
// explicit empty list or bag proves absence. A fact key left out of a complete bag is empty. A
// fact value of `{unknown:true}` or any shape this function does not recognize is not absence.
// `facts` is a Map or a plain object. A pointer counts only when `bodyVerified` is true.

const LID=/^[A-Za-z0-9_-]{1,80}$/;
const TMDB=/^tmdb_([1-9]\d{0,11})$/;

function bag(value){
 if(value instanceof Map)return {has:key=>value.has(key),get:key=>value.get(key)};
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 return {has:key=>Object.hasOwn(value,key),get:key=>value[key]};
}

function spellingOf(claim){
 if(!claim||claim.trusted!==1||claim.conflicting!==0)return null;
 if(claim.scheme==='letterboxd'&&LID.test(String(claim.value??'')))return String(claim.value);
 if(claim.scheme==='tmdb'&&/^[1-9]\d{0,11}$/.test(String(claim.value??'')))return 'tmdb_'+claim.value;
 return null;
}

function queueKind(queueId){
 const queue=String(queueId??'');
 if(queue.startsWith('tmdb_tv'))return {action:'defer',reason:'tv_key'};
 const movie=TMDB.exec(queue);
 if(movie)return {kind:'tmdb',value:movie[1],queue};
 if(LID.test(queue)&&!queue.startsWith('tmdb_'))return {kind:'letterboxd',value:queue,queue};
 return {action:'defer',reason:'spelling_invalid'};
}

export function observePredictionIdentity({queueId,claims,redirects,retirements,films,facts}={}){
 const parsed=queueKind(queueId);
 if(parsed.action)return {status:'defer',reason:parsed.reason,filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
 if(!Array.isArray(claims)||!Array.isArray(redirects)||!Array.isArray(retirements)||!Array.isArray(films)){
  return {status:'defer',reason:'identity_unavailable',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
 }
 const readFact=bag(facts);
 if(!readFact)return {status:'defer',reason:'facts_unavailable',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
 const filmById=new Map();
 for(const film of films){
  if(!film||typeof film.id!=='string'||!film.id)return {status:'defer',reason:'identity_unavailable',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
  if(filmById.has(film.id))return {status:'defer',reason:'identity_conflict',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
  filmById.set(film.id,film.canonicalIdentity??null);
 }
 const owners=[];
 for(const claim of claims){
  if(claim?.scheme===parsed.kind&&String(claim.value)===parsed.value&&claim.trusted===1&&claim.conflicting===0)owners.push(String(claim.filmId));
  else if(claim?.scheme===parsed.kind&&String(claim.value)===parsed.value)return {status:'defer',reason:'identity_conflict',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
 }
 const landed=new Set();
 for(const owner of new Set(owners)){
  const hops=redirects.filter(row=>row&&row.fromId===owner);
  if(hops.length>1)return {status:'defer',reason:'redirect_unresolved',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
  const target=hops.length?String(hops[0].toId??''):owner;
  if(!filmById.has(target)||(hops.length&&redirects.some(row=>row&&row.fromId===target)))return {status:'defer',reason:'redirect_unresolved',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
  landed.add(target);
 }
 if(landed.size!==1)return {status:'defer',reason:landed.size?'identity_conflict':'identity_unproven',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
 const filmId=[...landed][0];
 const retired=new Set(retirements.filter(row=>row&&row.kind==='retire'&&row.open===true).map(row=>String(row.movieId)));
 const authorized=[];
 const seen=new Set();
 for(const claim of claims){
  if(String(claim?.filmId)!==filmId)continue;
  if(claim.scheme==='tmdb_tv')return {status:'defer',reason:'tv_key',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
  const spelling=spellingOf(claim);
  if(!spelling){
   if(claim&&(claim.trusted!==1||claim.conflicting!==0))return {status:'defer',reason:'identity_conflict',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
   continue;
  }
  if(spelling.startsWith('tmdb_')&&retired.has(spelling.slice(5)))continue;
  const rivals=claims.filter(other=>other!==claim&&spellingOf(other)===spelling&&String(other.filmId)!==filmId&&!redirects.some(row=>row&&row.fromId===String(other.filmId)&&String(row.toId)===filmId));
  if(rivals.length)return {status:'defer',reason:'identity_conflict',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
  if(seen.has(spelling))continue;
  seen.add(spelling);
  authorized.push(spelling);
 }
 const identity=filmById.get(filmId);
 const movie=authorized.find(key=>key.startsWith('tmdb_'));
 if(identity!=null&&identity!==(movie?('tmdb:'+movie.slice(5)):identity))return {status:'defer',reason:'identity_conflict',filmId:null,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
 if(!authorized.includes(parsed.queue))return {status:'defer',reason:parsed.kind==='tmdb'&&retired.has(parsed.value)?'retired':'redirected',filmId,authorized:null,facts:null,representative:null,identityToken:null,holderToken:null};
 const out=new Map();
 const classes=new Map();
 for(const key of authorized){
  if(!readFact.has(key)){out.set(key,null);continue;}
  const fact=readFact.get(key);
  if(fact==null){out.set(key,null);continue;}
  if(typeof fact!=='object'||Array.isArray(fact)||fact.unknown===true)return {status:'defer',reason:'facts_unavailable',filmId,authorized,facts:null,representative:null,identityToken:null,holderToken:null};
  if(fact.pointer){
   if(fact.bodyVerified!==true)return {status:'defer',reason:'unproven_body',filmId,authorized,facts:null,representative:null,identityToken:null,holderToken:null};
   out.set(key,{pointer:true,bodyVerified:true,etag:fact.etag??null});
   classes.set(key,'prediction');
  }else if(fact.fingerprint){
   out.set(key,{fingerprint:true,etag:fact.etag??null});
   classes.set(key,'fingerprint');
  }else if(fact.lineage){
   out.set(key,{lineage:true,etag:fact.etag??null});
   classes.set(key,'lineage');
  }else return {status:'defer',reason:'facts_unavailable',filmId,authorized,facts:null,representative:null,identityToken:null,holderToken:null};
 }
 if(classes.size>1)return {status:'defer',reason:'multi_holder',filmId,authorized,facts:out,representative:null,identityToken:null,holderToken:null};
 const holder=classes.size===1?[...classes.keys()][0]:null;
 const identityToken=filmId+'|'+authorized.slice().sort().join(',');
 const holderToken=(holder||'none')+'|'+[...out.keys()].sort().map(key=>{const fact=out.get(key);return key+':'+(fact?Object.keys(fact).sort().map(name=>name+'='+fact[name]).join('&'):'empty');}).join(',');
 return {status:'ready',reason:holder?'unique_holder':'no_holder',filmId,authorized,facts:out,representative:holder||parsed.queue,identityToken,holderToken};
}
