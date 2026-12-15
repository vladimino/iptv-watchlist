// AIR-950 (ADR 0241 S9, amended by ADR 0256 and ADR 0255). Read-only classification of stored Film facts.
// Nothing in the Worker imports this module. It does not resolve, import, guess or write.
// A TMDB Film with no Letterboxd id is not a gap. An inferred-trusted claim already accepted by AIR-930 is no_change.
// S10 candidates are a report only; applying them is a separate owner-gated operation.

export const PAGE_SIZE=200;
export const FILM_ROW_STOP=50000;
export const REQUIRED_INDEXES=Object.freeze([
 'sqlite_autoindex_film_1',
 'sqlite_autoindex_film_external_id_1',
 'film_external_id_by_scheme_value',
 'sqlite_autoindex_film_alias_1',
 'sqlite_autoindex_film_redirect_1',
]);

// Keyset on the primary key. Claims, aliases and redirects of one page use the same id bounds, so each statement is a primary-key range.
export const FILM_PAGE_SQL="SELECT id, canonical_identity FROM film WHERE id > ? ORDER BY id LIMIT ?";
export const CLAIMS_PAGE_SQL="SELECT film_id, scheme, value, trusted, conflicting, provenance_json FROM film_external_id WHERE film_id > ? AND film_id <= ? ORDER BY film_id, scheme, value";
export const ALIAS_PAGE_SQL="SELECT film_id, value FROM film_alias WHERE film_id > ? AND film_id <= ? AND kind = 'letterboxd_short_code' ORDER BY film_id, kind, value";
export const REDIRECT_PAGE_SQL="SELECT from_id, to_film_id FROM film_redirect WHERE from_id > ? AND from_id <= ? ORDER BY from_id";
export const VALUE_LOOKUP_SQL="SELECT film_id, trusted, conflicting FROM film_external_id WHERE scheme = ? AND value = ? ORDER BY film_id";
export const INDEX_PRESENT_SQL="SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?";

const LID=/^[A-Za-z0-9_-]{1,80}$/;
const TMDB=/^[1-9]\d{0,11}$/;
const GROUPS=['owner_collision','historical_lid_film','inferred_trusted','adr_0184_repair','lid_absent_allowed'];
const DISPOSITIONS=['conflict','insufficient_evidence','no_change','s10_candidate'];

export function historicalLid(id){
 const match=/^film:(?!tmdb:)([A-Za-z0-9_-]{1,80})$/.exec(String(id||''));
 return match&&LID.test(match[1])?match[1]:null;
}

function provenanceOf(raw){
 if(raw==null||raw==='')return {ok:true,inferred:false};
 let parsed;
 try{ parsed=JSON.parse(raw); }
 catch{ return {ok:false,inferred:false}; }
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return {ok:false,inferred:false};
 const inferred=parsed.source==='historical_inferred'||parsed.rule==='historical_inferred_v1';
 return {ok:true,inferred,tmdb:parsed.tmdb==null?null:String(parsed.tmdb)};
}

function own(row){ return Number(row.trusted)===1&&Number(row.conflicting)===0; }

// One Film. `lookups` maps `${scheme}:${value}` to every stored row of that value (any Film). Omit it and a would-be candidate stays insufficient: the cross-film check is part of the proof.
export function classifyFilm(film,lookups){
 const claims=(film.claims||[]).filter(row=>row.scheme==='tmdb'||row.scheme==='letterboxd').map(row=>({...row,provenance:provenanceOf(row.provenance_json??row.provenanceJson??null)}));
 const aliases=[...(film.shortCodes||[])].map(String).sort();
 const lid=historicalLid(film.id);
 const trustedTmdb=claims.filter(row=>row.scheme==='tmdb'&&own(row)).map(row=>String(row.value));
 const trustedLid=claims.filter(row=>row.scheme==='letterboxd'&&own(row)).map(row=>String(row.value));
 const groups=new Set();
 const reasons=[];
 if(lid)groups.add('historical_lid_film');
 const badFlag=claims.some(row=>![0,1].includes(Number(row.trusted))||![0,1].includes(Number(row.conflicting)));
 const unsettled=claims.some(row=>Number(row.conflicting)===1||Number(row.trusted)===0);
 const unread=claims.some(row=>!row.provenance.ok);
 const identity=film.canonicalIdentity??film.canonical_identity??null;
 const tmdb=trustedTmdb.length===1?trustedTmdb[0]:null;
 const identityBad=identity!=null&&identity!=='tmdb:'+tmdb;
 const otherTmdb=trustedTmdb.length>1;
 const otherLid=trustedLid.length>1;
 if(badFlag||unsettled||otherTmdb||otherLid||identityBad||film.redirectTo){
  groups.add('owner_collision');
  reasons.push('owner_collision');
 }
 if(unread)reasons.push('provenance_unreadable');
 if(lid&&trustedLid.length===1&&trustedLid[0]!==lid)reasons.push('historical_lid_disagrees');
 if(aliases.length>1)reasons.push('alias_ambiguous');
 if(aliases.length===1&&trustedLid.length===1&&aliases[0]!==trustedLid[0])reasons.push('alias_disagrees');
 const inferred=claims.filter(row=>row.provenance.inferred);
 if(inferred.some(row=>!(row.scheme==='letterboxd'&&own(row)))){
  groups.add('owner_collision');
  reasons.push('inferred_not_on_trusted_lid');
 }
 if(tmdb&&inferred.some(row=>row.provenance.tmdb!=null&&row.provenance.tmdb!==tmdb))reasons.push('inferred_tmdb_disagrees');
 const stored=aliases.length===1?aliases[0]:lid;
 if(aliases.length===1&&lid&&aliases[0]!==lid)reasons.push('alias_disagrees_with_historical_id');
 let heldElsewhere=false;
 if(lookups&&tmdb){
  const pairs=[['tmdb',tmdb],...trustedLid.map(value=>['letterboxd',value])];
  if(stored)pairs.push(['letterboxd',stored]);
  for(const [scheme,value] of pairs){
   const rows=lookups[scheme+':'+value]||[];
   if(rows.some(row=>row.film_id!==film.id&&row.filmId!==film.id))heldElsewhere=true;
  }
  if(heldElsewhere){
   groups.add('owner_collision');
   reasons.push('value_held_elsewhere');
  }
 }
 if(inferred.length&&!reasons.includes('inferred_not_on_trusted_lid')&&!reasons.includes('inferred_tmdb_disagrees'))groups.add('inferred_trusted');
 let disposition;
 let reason;
 if(reasons.length){
  disposition='conflict';
  reason=reasons[0];
 }else if((lid||aliases.length===1)&&!tmdb){
  disposition='insufficient_evidence';
  reason='no_trusted_tmdb';
 }else if(!tmdb||!TMDB.test(tmdb)){
  disposition='insufficient_evidence';
  reason='no_trusted_tmdb';
 }else if(trustedLid.length===1){
  disposition='no_change';
  reason=groups.has('inferred_trusted')?'inferred_trusted_already_applied':'letterboxd_claim_present';
 }else if(!stored){
  disposition='no_change';
  reason='lid_absent_allowed';
  groups.add('lid_absent_allowed');
 }else if(!lookups){
  disposition='insufficient_evidence';
  reason='cross_film_unchecked';
 }else{
  disposition='s10_candidate';
  reason=aliases.length===1?'adr_0184_stored_alias':'historical_film_id_lid';
  if(aliases.length===1)groups.add('adr_0184_repair');
 }
 return {
  id:film.id,
  disposition,
  reason,
  groups:[...groups].sort(),
  storedLid:disposition==='s10_candidate'?stored:null,
 };
}

export function reconcilePages(pages,{pageSize=PAGE_SIZE}={}){
 const films=[];
 let previous='';
 for(let index=0;index<pages.length;index++){
  const page=pages[index];
  if(index<pages.length-1&&page.length!==pageSize)throw new Error('short_page_before_end');
  if(index===pages.length-1&&page.length>pageSize)throw new Error('page_over_cap');
  for(const film of page){
   if(!(film.id>previous))throw new Error('id_order');
   previous=film.id;
   films.push(film);
  }
 }
 return aggregate(films);
}

export function aggregate(films){
 const byDisposition=Object.fromEntries(DISPOSITIONS.map(name=>[name,0]));
 const byGroup=Object.fromEntries(GROUPS.map(name=>[name,0]));
 const intersections={};
 for(const film of films){
  byDisposition[film.disposition]+=1;
  for(const group of film.groups)byGroup[group]+=1;
  const names=[...film.groups].sort();
  for(let i=0;i<names.length;i++)for(let j=i+1;j<names.length;j++){
   const key=names[i]+'+'+names[j];
   intersections[key]=(intersections[key]||0)+1;
  }
 }
 const candidates=films.filter(film=>film.disposition==='s10_candidate').map(film=>film.id).sort();
 return {
  films:films.length,
  byDisposition,
  byGroup,
  intersections,
  candidateCount:candidates.length,
  candidates,
 };
}

export function estimateCost({filmRows,claimRows,aliasRows,redirectRows,valueLookups}){
 const pages=filmRows===0?0:Math.ceil(filmRows/PAGE_SIZE);
 return {
  pageSize:PAGE_SIZE,
  filmPages:pages,
  indexedStatements:pages*4+valueLookups,
  rowsReadUpperBound:filmRows+claimRows+aliasRows+redirectRows+valueLookups,
  stop:filmRows>FILM_ROW_STOP?'film_row_stop':'continue',
 };
}
