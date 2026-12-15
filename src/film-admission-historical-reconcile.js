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
export const LOOKUP_PROBE_LIMIT=LOOKUP_ROW_CAP+1;
// Indexed cap+1 probe. The reader stops when this many rows come back and does not ask for the rest.
// No ORDER BY: film_external_id_by_scheme_value is (scheme, value) on a rowid table, so ordering by film_id would sort every match before LIMIT. The reader sorts the accepted rows itself.
export const VALUE_LOOKUP_SQL="SELECT film_id, trusted, conflicting FROM film_external_id WHERE scheme = ? AND value = ? LIMIT ?";
export const INDEX_PRESENT_SQL="SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?";
export const FILM_COUNT_SQL="SELECT COUNT(*) AS n FROM film";
// The preflight is these statements and nothing after them. The database id is the wrangler binding, re-checked live; it is not a second copy of authority.
export const PREFLIGHT_DATABASE_NAME='iptv';
export const PREFLIGHT_DATABASE_ID='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';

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
 if(aliases.some(value=>!LID.test(value))||trustedLid.some(value=>!LID.test(value)))return finish(film,'insufficient_evidence','invalid_stored_identifier',groups,{tmdb});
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

function storedLids(film){
 const lids=new Set();
 for(const code of film.shortCodes||[])if(LID.test(String(code)))lids.add(String(code));
 const historical=historicalLid(film.id);
 if(historical)lids.add(historical);
 for(const claim of film.claims||[])if(claim.scheme==='letterboxd'&&LID.test(String(claim.value)))lids.add(String(claim.value));
 return lids;
}

// A lid stored on another Film counts even when that Film is not a lead: a trusted claim, an alias or a historical suffix.
export function classifyCorpus(films,lookupsFor){
 const rows=films.map(film=>classifyFilm(film,typeof lookupsFor==='function'?lookupsFor(film):lookupsFor));
 const carriers=new Map();
 films.forEach(film=>{
  for(const lid of storedLids(film)){
   const list=carriers.get(lid)||[];
   list.push(film.id);
   carriers.set(lid,list);
  }
 });
 rows.forEach((row,index)=>{
  const shared=[...storedLids(films[index])].some(lid=>(carriers.get(lid)||[]).some(id=>id!==row.id));
  if(!shared||(row.disposition!=='lead'&&row.disposition!=='no_change'))return;
  row.disposition='conflict';
  row.reason='proposed_lid_shared';
  if(!row.groups.includes('owner_collision'))row.groups.push('owner_collision');
  row.groups.sort();
 });
 return rows;
}

function evidenceLine(bundle){
 const claims=[...(bundle.claims||[])].map(row=>[row.scheme,String(row.value),Number(row.trusted),Number(row.conflicting),String(row.provenance_json??row.provenanceJson??'')].join('\u001f')).sort();
 const aliases=[...(bundle.shortCodes||[])].map(String).sort();
 const lookups=Object.keys(bundle.lookups||{}).sort().map(key=>key+'='+JSON.stringify([...(bundle.lookups[key]||[])].map(row=>[String(row.film_id??row.filmId),Number(row.trusted),Number(row.conflicting)]).sort()));
 return [bundle.id,String(bundle.canonicalIdentity??bundle.canonical_identity??''),String(bundle.redirectTo??''),claims.join('\u001e'),aliases.join('\u001e'),lookups.join('\u001e')].join('\t');
}

// Digest of the stored rows the pass used, not of the disposition. The published aggregate stays counts only.
export function privateDigest(bundles){
 return createHash('sha256').update(bundles.map(evidenceLine).sort().join('\n')).digest('hex');
}

export function comparePasses(left,right){
 if(privateDigest(left)!==privateDigest(right))throw new Error('pass_mismatch');
}

// Pages are evidence bundles (claims, provenance, aliases, redirect, lookups), not classified rows. The digest is that evidence. The published report is the classification of the same bundles.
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
 const classified=classifyCorpus(films,film=>film.lookups);
 return {published:aggregate(classified),digest:privateDigest(films)};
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

// An estimate of one forward pass. It is not a total: it does not add the alias range count on top of the alias page, the cap+1 overflow row, index preflight, the terminal empty page, or the second pass.
export function estimateCost({filmRows,valueLookups}){
 const pages=filmRows===0?0:Math.ceil(filmRows/PAGE_SIZE);
 return {
  kind:'estimate',
  notABound:true,
  scope:'one_forward_pass_only',
  pageSize:PAGE_SIZE,
  filmPages:pages,
  indexedStatements:pages*5+valueLookups,
  stop:filmRows>FILM_ROW_STOP?'film_row_stop':'continue',
 };
}

// `rows` is the result of VALUE_LOOKUP_SQL with LIMIT LOOKUP_PROBE_LIMIT. One extra row means the cap overflowed; the statement did not read past that limit.
export function preflightPlan(){
 return {
  databaseName:PREFLIGHT_DATABASE_NAME,
  databaseId:PREFLIGHT_DATABASE_ID,
  statements:[
   ...REQUIRED_INDEXES.map(name=>({kind:'index',sql:INDEX_PRESENT_SQL,name})),
   {kind:'count',sql:FILM_COUNT_SQL},
  ],
  statementCap:REQUIRED_INDEXES.length+1,
  filmRowStop:FILM_ROW_STOP,
  bodyRead:false,
 };
}

// `indexes` is one boolean per REQUIRED_INDEXES, in that order. `rowsRead` is the sum of D1 meta.rows_read. `continue` still does not authorize a body pass.
export function preflightDecision({indexes,filmCount,rowsRead}){
 if(!Array.isArray(indexes)||indexes.length!==REQUIRED_INDEXES.length||indexes.some(present=>present!==true))return 'missing_index';
 if(!Number.isInteger(filmCount)||filmCount<0)return 'count_unreadable';
 if(filmCount>FILM_ROW_STOP)return 'film_row_stop';
 if(!Number.isInteger(rowsRead)||rowsRead<0||rowsRead>FILM_ROW_STOP+REQUIRED_INDEXES.length)return 'rows_read_stop';
 return 'continue';
}

export function acceptLookup(rows){
 if(!Array.isArray(rows)||rows.length>=LOOKUP_PROBE_LIMIT)return {ok:false,stop:'lookup_row_cap'};
 const sorted=[...rows].sort((left,right)=>String(left.film_id??left.filmId)<String(right.film_id??right.filmId)?-1:String(left.film_id??left.filmId)>String(right.film_id??right.filmId)?1:0);
 return {ok:true,rows:sorted};
}
