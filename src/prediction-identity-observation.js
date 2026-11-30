// AIR-712 S2, identity and holder observation only. The Worker bundle does not include this
// module, and nothing in the runner imports it. It does not read D1 or R2. Coverage, the
// set-based statement binding and the commit fence stay in later slices.
//
// Identity follows the pure canonical snapshot evaluation. One trusted owner of the requested
// typed pair, then that Film's redirect chain (at most eight hops, a cycle or a missing Film
// row refuses). Every competing, untrusted or conflicting row of that pair refuses before the
// chain. Retired movie claims leave the alias set before conflict evaluation. A non-section
// scheme such as letterboxd_slug does not fail the Film. A requested retired movie id refuses
// even when its claim is missing or untrusted. This function does not apply canonical_identity
// or a queue-admission rule.
//
// Input contract. claims, redirects, retirements, films and facts are each one complete
// observation. Omitting one, or passing null, is not an empty observation. facts is a Map
// or a plain object (Object.prototype or a null prototype). A key left out, or present as
// null, is empty. A present undefined, an unrecognized value, or a non-boolean holder flag
// is not empty. A letterboxd value that is not a lid spelling is not a movie storage key.

const SECTION=new Set(['tmdb','tmdb_tv','letterboxd']);
const HOPS=8;
const MOVIE=/^tmdb_([1-9]\d{0,11})$/;
const TV=/^tmdb_tv:([1-9]\d{0,11})$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;

function parseRequest(input){
 if(typeof input!=='string')return null;
 if(input.startsWith('tmdb_tv:')){const match=TV.exec(input);return match?{scheme:'tmdb_tv',value:match[1]}:null;}
 if(input.startsWith('tmdb_')){const match=MOVIE.exec(input);return match?{scheme:'tmdb_movie',value:match[1]}:null;}
 if(input.startsWith('film:'))return null;
 if(LID.test(input))return {scheme:'letterboxd_lid',value:input};
 return null;
}

function plainBag(value){
 if(value instanceof Map)return {keys:[...value.keys()],get:key=>value.get(key),has:key=>value.has(key)};
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const proto=Object.getPrototypeOf(value);
 if(proto!==Object.prototype&&proto!==null)return null;
 return {keys:Object.keys(value),get:key=>value[key],has:key=>Object.hasOwn(value,key)};
}

function defer(reason,extra={}){
 return {status:'defer',reason,filmId:null,authorized:null,facts:null,representative:null,...extra};
}

function own(row){return row.trusted===1&&row.conflicting===0;}

function activeRetirements(decisions){
 const superseded=new Set(decisions.filter(row=>row&&row.supersedes!=null).map(row=>row.supersedes));
 return decisions.filter(row=>row&&row.kind==='retire'&&!superseded.has(row.seq));
}

function storageKey(scheme,value){
 const text=String(value);
 if(scheme==='tmdb'&&/^[1-9]\d{0,11}$/.test(text))return 'tmdb_'+text;
 if(scheme==='letterboxd'&&LID.test(text)&&!text.startsWith('tmdb_')&&!text.startsWith('film:'))return text;
 return null;
}

export function observePredictionIdentity({queueId,claims,redirects,retirements,films,facts}={}){
 if(!Array.isArray(claims)||!Array.isArray(redirects)||!Array.isArray(retirements)||!Array.isArray(films))return defer('identity_unavailable');
 const request=parseRequest(typeof queueId==='string'?queueId:'');
 if(!request)return defer('spelling_invalid');
 if(request.scheme==='tmdb_tv')return defer('tv_key');
 const readFact=plainBag(facts);
 if(!readFact)return defer('facts_unavailable');
 for(const key of readFact.keys){
  if(typeof key!=='string'||!parseRequest(key))return defer('facts_unavailable');
  if(readFact.get(key)===undefined)return defer('facts_unavailable');
 }
 const filmIds=new Set();
 for(const id of films){
  if(typeof id!=='string'||filmIds.has(id))return defer('identity_unavailable');
  filmIds.add(id);
 }
 const retiredMovies=new Set(activeRetirements(retirements).map(row=>String(row.movie)));
 if(request.scheme==='tmdb_movie'&&retiredMovies.has(request.value))return defer('retired');
 const scheme=request.scheme==='tmdb_movie'?'tmdb':'letterboxd';
 const rows=claims.filter(row=>row&&row.scheme===scheme&&String(row.value)===request.value);
 if(!rows.length)return defer('identity_unproven');
 const owners=[...new Set(rows.filter(own).map(row=>String(row.film)))];
 if(owners.length!==1||rows.some(row=>!(own(row)&&String(row.film)===owners[0])))return defer(owners.length?'identity_conflict':'identity_unproven');
 const redirectOf=id=>redirects.filter(row=>row&&row.from===id).map(row=>String(row.to));
 const chain=[];
 const seen=new Set([owners[0]]);
 let survivor=owners[0];
 for(;;){
  const next=redirectOf(survivor);
  if(next.length>1)return defer('redirect_unresolved');
  if(!next.length)break;
  chain.push(survivor);
  if(chain.length>HOPS)return defer('redirect_unresolved');
  if(seen.has(next[0]))return defer('redirect_cycle');
  seen.add(next[0]);
  survivor=next[0];
 }
 if(!filmIds.has(survivor))return defer('identity_unavailable');
 const authorized=[];
 const seenKey=new Set();
 for(const row of claims){
  if(!row||String(row.film)!==survivor)continue;
  const isRetired=row.scheme==='tmdb'&&retiredMovies.has(String(row.value));
  if(isRetired||!SECTION.has(row.scheme))continue;
  const competing=claims.filter(other=>other&&other.scheme===row.scheme&&String(other.value)===String(row.value)&&!(String(other.film)===survivor&&own(other)));
  if(!own(row)||competing.length)return defer('identity_conflict');
  if(row.scheme==='tmdb_tv')continue;
  const key=storageKey(row.scheme,row.value);
  if(!key)return defer('unrepresentable_spelling');
  if(seenKey.has(key))return defer('unrepresentable_spelling');
  seenKey.add(key);
  authorized.push(key);
 }
 if(!authorized.length)return defer('identity_unproven');
 const out=new Map();
 const classes=new Map();
 for(const key of authorized){
  if(!readFact.has(key)||readFact.get(key)===null){out.set(key,null);continue;}
  const fact=readFact.get(key);
  if(!fact||typeof fact!=='object'||Array.isArray(fact)||fact.unknown===true)return defer('facts_unavailable',{filmId:survivor,authorized});
  const flags=['pointer','fingerprint','lineage'].filter(name=>Object.hasOwn(fact,name));
  if(flags.length!==1||fact[flags[0]]!==true)return defer('facts_unavailable',{filmId:survivor,authorized});
  if(flags[0]==='pointer'){
   if(fact.bodyVerified!==true)return defer('unproven_body',{filmId:survivor,authorized});
   out.set(key,{pointer:true,bodyVerified:true});
   classes.set(key,'prediction');
  }else{
   out.set(key,{[flags[0]]:true});
   classes.set(key,flags[0]);
  }
 }
 if(classes.size>1)return defer('multi_holder',{filmId:survivor,authorized,facts:out});
 const holder=classes.size===1?[...classes.keys()][0]:null;
 return {status:'ready',reason:holder?'unique_holder':'no_holder',filmId:survivor,authorized,facts:out,representative:holder};
}
