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
