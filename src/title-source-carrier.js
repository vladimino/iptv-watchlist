// AIR-933 / ADR 0120 titleSource carrier helpers shared by the canonical film writers and the Predictions P3 diagnostic reader.
// Legacy shape is {source,at} (rank only = unproven). Value-bound proof adds field:'original_title', value:<string matching film.original_title>,
// and for source=tmdb a trusted anchor {scheme:'tmdb',value}.

export const TITLE_SOURCE_ORDER=Object.freeze(['owner','dictionary','tmdb','letterboxd','watchlist','epg','discovery']);

const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);

export function readTitleSource(row){
 try{
  const value=JSON.parse(row?.provenance_json||'null')?.titleSource;
  return plain(value)&&typeof value.source==='string'&&value.source?value:null;
 }catch{return null;}
}

export function titleSourceValueBound(record,storedTitle,trustedTmdbId=null){
 if(!plain(record)||TITLE_SOURCE_ORDER.indexOf(record.source)<0)return false;
 if(record.field!=='original_title'||typeof record.value!=='string'||!record.value.trim())return false;
 if(record.value!==storedTitle)return false;
 if(record.source==='tmdb'){
  if(!plain(record.anchor)||record.anchor.scheme!=='tmdb'||record.anchor.value==null||record.anchor.value==='')return false;
  if(trustedTmdbId==null||String(trustedTmdbId)==='')return false;
  return String(record.anchor.value)===String(trustedTmdbId);
 }
 return true;
}

export function sameTitleSourceCarrier(existing,next){
 if(!plain(existing)||!plain(next))return false;
 if(existing.source!==next.source)return false;
 if(!!existing.field!==!!next.field)return false;
 if(existing.field&&(existing.field!==next.field||existing.value!==next.value))return false;
 const a=existing.anchor,b=next.anchor;
 if(!!a!==!!b)return false;
 if(a&&(a.scheme!==b.scheme||String(a.value)!==String(b.value)))return false;
 return true;
}
const rank=source=>{const index=TITLE_SOURCE_ORDER.indexOf(source);return index<0?-1:TITLE_SOURCE_ORDER.length-index;};
// AIR-933: classify G2 from the STORED title + carrier + protected standing + trusted TMDB anchor (never from unit state or the mere presence of an offered titleProof).
// facts: {originalTitle, identityStatus, identityAuthority, titleSource} from a revision-consistent read. observation: typed TMDB originalTitle field or null.
export function classifyStoredOriginalTitleG2({facts,observation,offeredValue=null,trustedTmdbId=null,wrote=false}){
 if(plain(observation)){
  if(observation.coverage==='unreadable')return {outcome:'unreadable',source:'tmdb'};
  if(observation.coverage==='absent')return {outcome:'missing',source:'tmdb'};
 }
 if(typeof offeredValue!=='string'||!offeredValue.trim())return null;
 const offered=offeredValue.trim();
 const stored=typeof facts?.originalTitle==='string'&&facts.originalTitle.trim()?facts.originalTitle.trim():null;
 const carrier=plain(facts?.titleSource)&&typeof facts.titleSource.source==='string'?facts.titleSource:null;
 const strong=!!facts&&(facts.identityStatus==='reviewed'||facts.identityAuthority==='owner');
 if(strong&&facts.identityAuthority==='owner')return {outcome:'owner_kept',source:'tmdb',value:offered,reason:'owner_kept',stored};
 if(strong)return {outcome:'dictionary_kept',source:'tmdb',value:offered,reason:'reviewed_kept',stored};
 if(titleSourceValueBound(carrier,stored,trustedTmdbId)&&carrier.source==='tmdb'&&stored===offered)
  return {outcome:wrote?'attested':'attested_idempotent',source:'tmdb',value:stored,proof:true};
 if(stored===offered&&carrier?.source&&rank(carrier.source)>rank('tmdb'))
  return {outcome:'refused_lower',source:'tmdb',value:offered,reason:'lower_precedence',stored,rankedSource:carrier.source};
 if(carrier?.source==='tmdb'&&stored===offered)
  return {outcome:'unproven',source:'tmdb',value:stored,proof:false};
 if(stored===offered&&(!carrier||TITLE_SOURCE_ORDER.indexOf(carrier.source)<0))
  return {outcome:'unproven',source:'tmdb',value:stored,proof:false};
 return {outcome:'observed',source:'tmdb',value:offered,stored};
}
