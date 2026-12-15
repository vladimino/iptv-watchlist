// AIR-950 (ADR 0241 S9, amended by ADR 0256 and ADR 0255). Read-only classification of stored Film facts.
// Nothing in the Worker imports this module. It does not resolve, import, guess or write.
// A stored alias or a historical id suffix is a lead. It is not an S10 candidate: this read does not include
// the Ratings link of ADR 0184 decision 2 or the retirement ledger, and those reads are not added here.
// A TMDB Film with no Letterboxd id is not a gap. An inferred-trusted claim is recognized only when its provenance
// is the object the AIR-930 writer stores.

import {createHash} from 'node:crypto';
import {HISTORICAL_INFERRED_RULE} from './identity-evidence-vocabulary.js';

export const PAGE_SIZE=200;
export const FILM_ROW_STOP=50000;
export const LOOKUP_ROW_CAP=20;
export const REQUIRED_INDEXES=Object.freeze([
 'sqlite_autoindex_film_1',
 'sqlite_autoindex_film_external_id_1',
 'film_external_id_by_scheme_value',
 'sqlite_autoindex_film_alias_1',
 'sqlite_autoindex_film_redirect_1',
]);

export const FILM_PAGE_SQL="SELECT id, canonical_identity FROM film WHERE id > ? ORDER BY id LIMIT ?";
export const CLAIMS_PAGE_SQL="SELECT film_id, scheme, value, trusted, conflicting, provenance_json FROM film_external_id WHERE film_id > ? AND film_id <= ? ORDER BY film_id, scheme, value";
export const ALIAS_PAGE_SQL="SELECT film_id, value FROM film_alias WHERE film_id > ? AND film_id <= ? AND kind = 'letterboxd_short_code' ORDER BY film_id, kind, value";
// Rows the alias primary-key range can visit, including other kinds. The returned short codes are not that count.
export const ALIAS_RANGE_COUNT_SQL="SELECT COUNT(*) AS n FROM film_alias WHERE film_id > ? AND film_id <= ?";
export const REDIRECT_PAGE_SQL="SELECT from_id, to_film_id FROM film_redirect WHERE from_id > ? AND from_id <= ? ORDER BY from_id";
export const VALUE_LOOKUP_SQL="SELECT film_id, trusted, conflicting FROM film_external_id WHERE scheme = ? AND value = ? ORDER BY film_id";
export const INDEX_PRESENT_SQL="SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?";

const LID=/^[A-Za-z0-9_-]{1,80}$/;
const TMDB=/^[1-9]\d{0,11}$/;
const HEX64=/^[0-9a-f]{64}$/;
const INFERRED_SOURCE='historical_inferred';
const INFERRED_BASES=new Set(['recomputed','persisted_basis']);
const GROUPS=['owner_collision','historical_lid_film','inferred_trusted','adr_0184_lead','lid_absent_allowed'];
const DISPOSITIONS=['conflict','insufficient_evidence','no_change','lead','s10_candidate'];

export function historicalLid(id){
 const match=/^film:(?!tmdb:)([A-Za-z0-9_-]{1,80})$/.exec(String(id||''));
 return match&&LID.test(match[1])?match[1]:null;
}

function provenanceOf(raw){
 if(raw==null||raw==='')return {ok:true,parsed:null};
 let parsed;
 try{ parsed=JSON.parse(raw); }
 catch{ return {ok:false,parsed:null}; }
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return {ok:false,parsed:null};
 return {ok:true,parsed};
}

function inferredMatch(parsed,tmdb){
 if(!parsed)return false;
 return parsed.source===INFERRED_SOURCE&&parsed.rule===HISTORICAL_INFERRED_RULE&&INFERRED_BASES.has(parsed.basis)&&typeof parsed.evidenceKey==='string'&&HEX64.test(parsed.evidenceKey)&&Number(parsed.adr)===255&&String(parsed.tmdb)===String(tmdb);
}

function own(row){ return Number(row.trusted)===1&&Number(row.conflicting)===0; }

function lookup(lookups,scheme,value){
 if(!lookups||typeof lookups!=='object'||!Object.prototype.hasOwnProperty.call(lookups,scheme+':'+value))return {ok:false};
 const rows=lookups[scheme+':'+value];
 if(!Array.isArray(rows))return {ok:false};
 if(rows.length>LOOKUP_ROW_CAP)return {ok:false,capped:true};
 return {ok:true,rows};
}

function finish(film,disposition,reason,groups,extra){
 return {id:film.id,disposition,reason,groups:[...groups].sort(),tmdb:extra.tmdb??null,proposedLid:extra.proposedLid??null};
}

// `lookups` must contain an own entry for every value this Film asks about, including an empty array when the lookup ran and found nobody.
// A missing key is an incomplete read, never "no other owner".
export function classifyFilm(film,lookups){
 const claims=(film.claims||[]).filter(row=>row.scheme==='tmdb'||row.scheme==='letterboxd').map(row=>({...row,provenance:provenanceOf(row.provenance_json??row.provenanceJson??null)}));
 const aliases=[...(film.shortCodes||[])].map(String).sort();
 const lid=historicalLid(film.id);
 const groups=new Set();
 if(lid)groups.add('historical_lid_film');
 const badFlag=claims.some(row=>![0,1].includes(Number(row.trusted))||![0,1].includes(Number(row.conflicting)));
 const unsettled=claims.some(row=>Number(row.conflicting)===1||Number(row.trusted)===0);
 const unread=claims.some(row=>!row.provenance.ok);
 const trustedTmdb=claims.filter(row=>row.scheme==='tmdb'&&own(row)).map(row=>String(row.value));
 const trustedLid=claims.filter(row=>row.scheme==='letterboxd'&&own(row)).map(row=>String(row.value));
 const identity=film.canonicalIdentity??film.canonical_identity??null;
 const tmdb=trustedTmdb.length===1&&TMDB.test(trustedTmdb[0])?trustedTmdb[0]:null;
 const identityBad=identity!=null&&(tmdb==null||identity!=='tmdb:'+tmdb);
 if(aliases.some(value=>!LID.test(value)))return finish(film,'insufficient_evidence','invalid_stored_identifier',groups,{tmdb});
 if(badFlag||unsettled||trustedTmdb.length>1||trustedLid.length>1||identityBad||film.redirectTo){
  groups.add('owner_collision');
  return finish(film,'conflict','owner_collision',groups,{tmdb});
 }
 if(unread)return finish(film,'conflict','provenance_unreadable',groups,{tmdb});
 if(!tmdb)return finish(film,'insufficient_evidence','no_trusted_tmdb',groups,{});
 const tmdbLookup=lookup(lookups,'tmdb',tmdb);
 if(tmdbLookup.capped)return finish(film,'insufficient_evidence','lookup_capped',groups,{tmdb});
 if(!tmdbLookup.ok)return finish(film,'insufficient_evidence','lookup_incomplete',groups,{tmdb});
 const ownerRow=tmdbLookup.rows.find(row=>String(row.film_id??row.filmId)===film.id&&own(row));
 if(!ownerRow||tmdbLookup.rows.some(row=>String(row.film_id??row.filmId)!==film.id)){
  groups.add('owner_collision');
  return finish(film,'conflict','tmdb_lookup_disagrees',groups,{tmdb});
 }
 const inferredRows=claims.filter(row=>row.scheme==='letterboxd'&&row.provenance.parsed&&row.provenance.parsed.source===INFERRED_SOURCE);
 if(inferredRows.some(row=>!(own(row)&&inferredMatch(row.provenance.parsed,tmdb))))return finish(film,'conflict','inferred_provenance_not_writer_shape',groups,{tmdb});
 if(lid&&trustedLid.length===1&&trustedLid[0]!==lid)return finish(film,'conflict','historical_lid_disagrees',groups,{tmdb});
 if(aliases.length>1)return finish(film,'conflict','alias_ambiguous',groups,{tmdb});
 if(aliases.length===1&&trustedLid.length===1&&aliases[0]!==trustedLid[0])return finish(film,'conflict','alias_disagrees',groups,{tmdb});
 if(aliases.length===1&&lid&&aliases[0]!==lid)return finish(film,'conflict','alias_disagrees_with_historical_id',groups,{tmdb});
 for(const value of trustedLid){
  const found=lookup(lookups,'letterboxd',value);
  if(found.capped)return finish(film,'insufficient_evidence','lookup_capped',groups,{tmdb});
  if(!found.ok)return finish(film,'insufficient_evidence','lookup_incomplete',groups,{tmdb});
  if(found.rows.some(row=>String(row.film_id??row.filmId)!==film.id)||!found.rows.some(row=>String(row.film_id??row.filmId)===film.id&&own(row))){
   groups.add('owner_collision');
   return finish(film,'conflict','value_held_elsewhere',groups,{tmdb});
  }
 }
 if(trustedLid.length===1){
  if(inferredRows.length)groups.add('inferred_trusted');
  return finish(film,'no_change',inferredRows.length?'inferred_trusted_already_applied':'letterboxd_claim_present',groups,{tmdb});
 }
 const proposed=aliases.length===1?aliases[0]:lid;
 if(!proposed){
  groups.add('lid_absent_allowed');
  return finish(film,'no_change','lid_absent_allowed',groups,{tmdb});
 }
 const proposedLookup=lookup(lookups,'letterboxd',proposed);
 if(proposedLookup.capped)return finish(film,'insufficient_evidence','lookup_capped',groups,{tmdb,proposedLid:proposed});
 if(!proposedLookup.ok)return finish(film,'insufficient_evidence','lookup_incomplete',groups,{tmdb,proposedLid:proposed});
 if(proposedLookup.rows.length){
  groups.add('owner_collision');
  return finish(film,'conflict','value_held_elsewhere',groups,{tmdb,proposedLid:proposed});
 }
 if(aliases.length===1)groups.add('adr_0184_lead');
 return finish(film,'lead',aliases.length===1?'stored_alias_needs_adr_0184_proof':'historical_id_needs_proof',groups,{tmdb,proposedLid:proposed});
}

// Two Films that propose the same lid are not both clear. Neither becomes an S10 candidate.
export function classifyCorpus(films,lookupsFor){
 const rows=films.map(film=>classifyFilm(film,typeof lookupsFor==='function'?lookupsFor(film):lookupsFor));
 const byLid=new Map();
 for(const row of rows){
  if(row.disposition!=='lead'||!row.proposedLid)continue;
  const list=byLid.get(row.proposedLid)||[];
  list.push(row);
  byLid.set(row.proposedLid,list);
 }
 for(const list of byLid.values()){
  if(list.length<2)continue;
  for(const row of list){
   row.disposition='conflict';
   row.reason='proposed_lid_shared';
   if(!row.groups.includes('owner_collision'))row.groups.push('owner_collision');
   row.groups.sort();
  }
 }
 return rows;
}

export function privateDigest(films){
 const lines=films.map(film=>[film.id,film.disposition,film.reason,film.tmdb??'',film.proposedLid??'',(film.groups||[]).join(',')].join('\t')).sort();
 return createHash('sha256').update(lines.join('\n')).digest('hex');
}

export function comparePasses(left,right){
 if(privateDigest(left)!==privateDigest(right))throw new Error('pass_mismatch');
}

export function reconcilePages(pages,{pageSize=PAGE_SIZE,expectedFilms}={}){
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
 if(expectedFilms!=null&&films.length!==expectedFilms)throw new Error('coverage');
 return {published:aggregate(films),digest:privateDigest(films)};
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
 return {films:films.length,byDisposition,byGroup,intersections,leadCount:byDisposition.lead,candidateCount:byDisposition.s10_candidate};
}

// An estimate, not a bound. `boundIfCapsEnforced` counts every alias-range row and caps each value lookup at LOOKUP_ROW_CAP.
// The reader stops when a lookup returns more than that cap or when film rows exceed FILM_ROW_STOP.
export function estimateCost({filmRows,claimRows,aliasRangeRows,redirectRows,valueLookups}){
 const pages=filmRows===0?0:Math.ceil(filmRows/PAGE_SIZE);
 return {
  kind:'estimate',
  notABound:true,
  pageSize:PAGE_SIZE,
  filmPages:pages,
  indexedStatements:pages*5+valueLookups,
  stop:filmRows>FILM_ROW_STOP?'film_row_stop':'continue',
  boundIfCapsEnforced:filmRows+claimRows+aliasRangeRows+redirectRows+valueLookups*LOOKUP_ROW_CAP,
 };
}

export function acceptLookup(rows){
 if(!Array.isArray(rows)||rows.length>LOOKUP_ROW_CAP)return {ok:false,stop:'lookup_row_cap'};
 return {ok:true,rows};
}
