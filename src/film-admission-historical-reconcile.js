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
// One page is 200 Films. Ten stored rows per Film is the most one page statement may return or count before the pass stops.
export const BODY_PAGE_ROW_CAP=PAGE_SIZE*10;
// The same bounded window the migration operators use. It is the operator clock already on the receipt, checked before the next statement.
export const BODY_TIME_STOP_MS=15*60*1000;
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
// from_id is the retired id. It is not a Film id, so a keyset on film.id does not cover a retired id that sorts after the last Film.
export const REDIRECT_KEYSET_SQL="SELECT from_id, to_film_id FROM film_redirect WHERE from_id > ? ORDER BY from_id LIMIT ?";
export const CLAIMS_COUNT_SQL="SELECT COUNT(*) AS n FROM film_external_id";
export const ALIAS_COUNT_SQL="SELECT COUNT(*) AS n FROM film_alias";
export const ALIAS_SHORT_COUNT_SQL="SELECT COUNT(*) AS n FROM film_alias WHERE kind = 'letterboxd_short_code'";
export const REDIRECT_COUNT_SQL="SELECT COUNT(*) AS n FROM film_redirect";
// The body page stops when the range would return more than the cap. LIMIT is the cap plus one, so the extra row is the overflow and the rest is not read.
export const BODY_PAGE_PROBE_LIMIT=BODY_PAGE_ROW_CAP+1;
export const BODY_CLAIMS_SQL=CLAIMS_PAGE_SQL+" LIMIT ?";
export const BODY_ALIAS_SQL=ALIAS_PAGE_SQL+" LIMIT ?";
export const LOOKUP_PROBE_LIMIT=LOOKUP_ROW_CAP+1;
// Indexed cap+1 probe. The reader stops when this many rows come back and does not ask for the rest.
// No ORDER BY: film_external_id_by_scheme_value is (scheme, value) on a rowid table, so ordering by film_id would sort every match before LIMIT. The reader sorts the accepted rows itself.
export const VALUE_LOOKUP_SQL="SELECT film_id, trusted, conflicting FROM film_external_id WHERE scheme = ? AND value = ? LIMIT ?";
// One catalog scan for the whole required set. sqlite_master has no index on name, so five single-name probes would scan it five times.
export const INDEXES_PRESENT_SQL="SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?,?,?,?,?)";
export const FILM_COUNT_SQL="SELECT COUNT(*) AS n FROM film";
// The database id is the wrangler binding, re-checked live; it is not a second copy of authority.
export const PREFLIGHT_DATABASE_NAME='iptv';
export const PREFLIGHT_DATABASE_ID='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
// Read-only REST, counted apart from SQL. The bookmark GET is a reference for the observation, not a snapshot that pins the later SQL.
export const PREFLIGHT_DATABASE_GET='/accounts/{account_id}/d1/database/'+PREFLIGHT_DATABASE_ID;
export const PREFLIGHT_BOOKMARK_GET=PREFLIGHT_DATABASE_GET+'/time_travel/bookmark';
export const PREFLIGHT_QUERY_POST=PREFLIGHT_DATABASE_GET+'/query';
// Observed after a statement returns. It is not a ceiling the caller can enforce before D1 runs COUNT(*).
export const PREFLIGHT_ROWS_READ_STOP=FILM_ROW_STOP+REQUIRED_INDEXES.length;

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
export function privateDigest(bundles,redirects=[]){
 const lines=bundles.map(evidenceLine);
 for(const row of redirects)lines.push(['redirect',String(row.from_id),String(row.to_film_id)].join('\t'));
 return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

export function comparePasses(left,right,leftRedirects=[],rightRedirects=leftRedirects){
 if(privateDigest(left,leftRedirects)!==privateDigest(right,rightRedirects))throw new Error('pass_mismatch');
}

// Pages are evidence bundles (claims, provenance, aliases, redirect, lookups), not classified rows. The digest is that evidence. The published report is the classification of the same bundles.
export function corpusLookups(films){
 const index=new Map();
 for(const film of films){
  for(const claim of film.claims||[]){
   if(claim.scheme!=='tmdb'&&claim.scheme!=='letterboxd')continue;
   const key=claim.scheme+':'+String(claim.value);
   const list=index.get(key)||[];
   list.push({film_id:String(film.id),trusted:Number(claim.trusted),conflicting:Number(claim.conflicting)});
   index.set(key,list);
  }
 }
 return films.map(film=>{
  const keys=new Set();
  for(const claim of film.claims||[]){
   if(claim.scheme==='tmdb'||claim.scheme==='letterboxd')keys.add(claim.scheme+':'+String(claim.value));
  }
  for(const code of film.shortCodes||[])keys.add('letterboxd:'+String(code));
  const historical=historicalLid(film.id);
  if(historical)keys.add('letterboxd:'+historical);
  const lookups={};
  for(const key of keys)lookups[key]=index.get(key)||[];
  return {...film,lookups};
 });
}

export function reconcilePages(pages,{pageSize=PAGE_SIZE,expectedFilms,redirects=[]}={}){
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
 const covered=corpusLookups(films);
 const classified=classifyCorpus(covered,film=>film.lookups);
 return {published:aggregate(classified),digest:privateDigest(covered,redirects),films:covered};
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

// Not an authorization. `filmCount` is a fresh count, any integer from 0 through 50,000. `redirectCount` is the fresh count of film_redirect.
// Film pages do not send VALUE_LOOKUP_SQL. Lookups are the claim rows of the whole corpus. Redirects are their own keyset, because from_id is not a Film id.
// A COUNT(*) may read more rows than a page cap. That budget is separate from the cap+1 on a page SELECT.
export function bodyPassPlan({filmCount,redirectCount=0,pageSize=PAGE_SIZE}={}){
 if(!Number.isInteger(filmCount)||filmCount<0||!Number.isInteger(redirectCount)||redirectCount<0||!Number.isInteger(pageSize)||pageSize<1)return {ok:false,decision:'count_unreadable',bodyRead:false};
 if(filmCount>FILM_ROW_STOP)return {ok:false,decision:'film_row_stop',bodyRead:false};
 if(redirectCount>FILM_ROW_STOP)return {ok:false,decision:'redirect_row_stop',bodyRead:false};
 const pages=filmCount===0?0:Math.ceil(filmCount/pageSize);
 const lastPageRows=filmCount===0?0:filmCount-(pages-1)*pageSize;
 const terminalFilmPage=lastPageRows===pageSize?1:0;
 const filmPageStatements=pages*4+terminalFilmPage;
 const redirectPages=redirectCount===0?1:Math.ceil(redirectCount/pageSize);
 const redirectTerminal=redirectCount>0&&redirectCount%pageSize===0?1:0;
 const perPass=5+filmPageStatements+redirectPages+redirectTerminal;
 const statementCap=perPass*2;
 return {
  ok:true,
  decision:null,
  bodyRead:false,
  passes:2,
  pageSize,
  pages,
  lastPageRows,
  terminalFilmPages:terminalFilmPage,
  filmPageStatements,
  redirectPages,
  redirectTerminalPages:redirectTerminal,
  statementsPerPass:perPass,
  statementCap,
  filmCount,
  redirectCount,
  pageRowCap:BODY_PAGE_ROW_CAP,
  pageProbeLimit:BODY_PAGE_PROBE_LIMIT,
  countStatements:5,
  rowsReadStop:statementCap*BODY_PAGE_ROW_CAP,
  rowsReadStopKind:'post_statement_accounting',
  valueLookupStatements:0,
  timeStopMs:BODY_TIME_STOP_MS,
  metadataGetCap:3,
  consistency:'two_pass_repeatability_not_snapshot',
  bookmarkPinsSql:false,
  bookmarkGatesPass:false,
  retries:0,
  restore:false,
 };
}

export function bodySlots(plan){
 if(!plan||plan.ok!==true)return [];
 const one=['count:film','count:claims','count:alias','count:alias_short','count:redirect'];
 for(let index=0;index<plan.pages;index++)one.push('page:film','page:claims','page:alias','page:alias_range');
 for(let index=0;index<plan.terminalFilmPages;index++)one.push('page:film');
 for(let index=0;index<plan.redirectPages+plan.redirectTerminalPages;index++)one.push('redirect');
 return one.concat(one);
}

// The response already in hand is folded before the stop. A COUNT is not a page overflow. Completion needs the plan's slot list and covered:true.
// The 15-minute check is the clock on the responses, not a guarantee made before the statement runs.
export function bodyObserve(events,{plan,covered,pageSize=PAGE_SIZE}={}){
 const slots=bodySlots(plan);
 let rowsRead=0,rowsWritten=0,rowsReadKnown=true,rowsWrittenKnown=true,sql=0,startedAt,previousAt;
 const report=(decision,sendNext)=>({
  decision,
  sendNext,
  sqlSubmissions:sql,
  rowsRead:rowsReadKnown?rowsRead:null,
  rowsWritten:rowsWrittenKnown?rowsWritten:null,
  startedAt:startedAt??null,
 });
 if(!plan||plan.ok!==true||slots.length!==plan.statementCap)return report('plan_unreadable',null);
 if(!Array.isArray(events))return report('accounting_unknown',null);
 for(const event of events){
  const expected=slots[sql];
  sql+=1;
  if(!Number.isInteger(event?.rowsRead)||event.rowsRead<0)rowsReadKnown=false;
  else if(rowsReadKnown)rowsRead+=event.rowsRead;
  if(!Number.isInteger(event?.rowsWritten))rowsWrittenKnown=false;
  else if(rowsWrittenKnown)rowsWritten+=event.rowsWritten;
  if(sql>plan.statementCap)return report('statement_cap',null);
  const stamp=typeof event?.observedAt==='string'?Date.parse(event.observedAt):NaN;
  const clockBad=!Number.isFinite(stamp)||(previousAt!=null&&stamp<previousAt);
  if(Number.isFinite(stamp)){
   if(startedAt==null)startedAt=event.observedAt;
   previousAt=stamp;
  }
  if(!event||event.name!==expected)return report('unexpected_statement',null);
  if(event.success!==true)return report('statement_unsuccessful',null);
  if(!rowsReadKnown||!rowsWrittenKnown||clockBad)return report(clockBad&&rowsReadKnown&&rowsWrittenKnown?'clock_unreadable':'accounting_unknown',null);
  if(event.rowsWritten!==0)return report('rows_written',null);
  if(startedAt!=null&&stamp-Date.parse(startedAt)>=plan.timeStopMs)return report('time_stop',null);
  if((event.name.startsWith('count:')||event.name==='page:alias_range')&&(!Number.isInteger(event.n)||event.n<0))return report('count_unreadable',null);
  if(event.name==='count:film'&&event.n>FILM_ROW_STOP)return report('film_row_stop',null);
  if(event.name==='count:redirect'&&event.n>FILM_ROW_STOP)return report('redirect_row_stop',null);
  if(sql>plan.statementsPerPass&&event.name.startsWith('count:')){
   const prior=events.slice(0,sql-1).find(item=>item.name===event.name);
   if(!prior||prior.n!==event.n)return report('count_changed',null);
  }
  if(event.name==='count:film'&&event.n!==plan.filmCount)return report('count_disagrees',null);
  if(event.name==='count:redirect'&&event.n!==plan.redirectCount)return report('count_disagrees',null);
  if((event.name==='page:film'||event.name==='redirect')&&event.limit!==pageSize)return report('limit_mismatch',null);
  if((event.name==='page:claims'||event.name==='page:alias')&&event.limit!==plan.pageProbeLimit)return report('limit_mismatch',null);
  if((event.name==='page:film'||event.name==='page:claims'||event.name==='page:alias'||event.name==='redirect')&&(!Number.isInteger(event.returned)||event.returned>=plan.pageProbeLimit))return report('page_overflow',null);
  if(rowsRead>plan.rowsReadStop)return report('rows_read_stop',null);
  if(sql===plan.statementsPerPass&&covered!==true)return report('coverage_unproven',null);
 }
 const done=sql===plan.statementCap;
 return report(done?(covered===true?null:'coverage_unproven'):null,done?null:slots[sql]??null);
}

// Counts are checked before any lookup map is built. A short claim list stops; it does not become an empty lookup.
export function reconcileBody({films,claims,shortCodes,aliasRangeTotal,redirects,filmCount,claimCount,aliasCount,shortCount,redirectCount,pageSize=PAGE_SIZE}){
 if(!Array.isArray(films)||films.length!==filmCount)throw new Error('coverage');
 if(!Array.isArray(claims)||claims.length!==claimCount)throw new Error('claim_coverage');
 if(!Array.isArray(shortCodes)||shortCodes.length!==shortCount)throw new Error('alias_short_coverage');
 if(aliasRangeTotal!==aliasCount)throw new Error('alias_range_coverage');
 if(!Array.isArray(redirects)||redirects.length!==redirectCount)throw new Error('redirect_coverage');
 const claimKey=row=>[String(row.film_id),String(row.scheme),String(row.value)].join('\u001f');
 const aliasKey=row=>[String(row.film_id),String(row.value)].join('\u001f');
 if(new Set(claims.map(claimKey)).size!==claims.length)throw new Error('claim_coverage');
 if(new Set(shortCodes.map(aliasKey)).size!==shortCodes.length)throw new Error('alias_short_coverage');
 const ids=new Set(films.map(film=>String(film.id)));
 if(claims.some(row=>!ids.has(String(row.film_id))))throw new Error('claim_coverage');
 if(shortCodes.some(row=>!ids.has(String(row.film_id))))throw new Error('alias_short_coverage');
 if(new Set(redirects.map(row=>String(row.from_id))).size!==redirects.length)throw new Error('redirect_coverage');
 const byId=new Map();
 for(const film of films){
  if(byId.has(film.id))throw new Error('coverage');
  byId.set(film.id,{...film,canonicalIdentity:film.canonicalIdentity??film.canonical_identity??null,claims:[],shortCodes:[],redirectTo:null});
 }
 for(const claim of claims)byId.get(claim.film_id).claims.push(claim);
 for(const alias of shortCodes)byId.get(alias.film_id).shortCodes.push(alias.value);
 for(const redirect of redirects){
  const film=byId.get(redirect.from_id);
  if(film)film.redirectTo=redirect.to_film_id;
 }
 const ordered=[...byId.values()];
 const pages=[];
 for(let index=0;index<ordered.length;index+=pageSize)pages.push(ordered.slice(index,index+pageSize));
 return reconcilePages(pages.length?pages:[[]],{pageSize,expectedFilms:filmCount,redirects});
}

// One offline sequence. The plan is built from the first five counts. Pass 2 starts only after reconcileBody accepts pass 1. There is no retry.
export function driveBody(query,{pageSize=PAGE_SIZE}={}){
 const events=[];
 const sent=[];
 const ask=(name,fields={})=>{
  const spec={name,limit:fields.limit,after:fields.after??'',upper:fields.upper??''};
  sent.push(spec);
  const raw=query(spec);
  const row=raw&&typeof raw==='object'?raw:{};
  events.push({
   name,
   success:row.success,
   rowsRead:row.rowsRead,
   rowsWritten:row.rowsWritten,
   observedAt:row.observedAt,
   n:row.n,
   returned:Array.isArray(row.rows)?row.rows.length:row.returned,
   limit:fields.limit,
  });
  return row;
 };
 const prefixPlan=()=>{
  const filmN=events.find(event=>event.name==='count:film')?.n;
  const redirectN=events.find(event=>event.name==='count:redirect')?.n??0;
  const filmOk=Number.isInteger(filmN)&&filmN>=0&&filmN<=FILM_ROW_STOP;
  const redirectOk=Number.isInteger(redirectN)&&redirectN>=0&&redirectN<=FILM_ROW_STOP;
  const draft=bodyPassPlan({filmCount:filmOk?filmN:0,redirectCount:filmOk&&redirectOk?redirectN:0,pageSize});
  return draft.ok?draft:bodyPassPlan({filmCount:0,redirectCount:0,pageSize});
 };
 const stop=(plan,covered)=>({sent,events,plan:plan??null,receipt:bodyObserve(events,{plan,covered,pageSize})});
 const first={};
 for(const name of ['count:film','count:claims','count:alias','count:alias_short','count:redirect']){
  first[name]=ask(name).n;
  const seen=bodyObserve(events,{plan:prefixPlan(),covered:false,pageSize});
  if(seen.decision)return {sent,events,plan:prefixPlan(),receipt:{...seen,provisionalBudget:!events.some(event=>event.name==='count:redirect')}};
 }
 const plan=bodyPassPlan({filmCount:first['count:film'],redirectCount:first['count:redirect'],pageSize});
 if(!plan.ok)return stop(prefixPlan(),false);
 const slots=bodySlots(plan);
 const bag=()=>({films:[],claims:[],shortCodes:[],redirects:[],aliasRangeTotal:0,after:'',redirectAfter:'',pageLower:'',pageUpper:''});
 let current=bag();
 const passes=[];
 const passRedirects=[];
 const second={};
 for(let index=5;index<slots.length;index++){
  const name=slots[index];
  if(name.startsWith('count:')){
   second[name]=ask(name).n;
  }else if(name==='page:film'){
   const page=ask(name,{limit:pageSize,after:current.after}).rows||[];
   if(page.length){current.pageLower=current.after;current.pageUpper=page.at(-1).id;current.after=current.pageUpper;current.films.push(...page);}
  }else if(name==='page:claims'){
   current.claims.push(...(ask(name,{limit:plan.pageProbeLimit,after:current.pageLower,upper:current.pageUpper}).rows||[]));
  }else if(name==='page:alias'){
   current.shortCodes.push(...(ask(name,{limit:plan.pageProbeLimit,after:current.pageLower,upper:current.pageUpper}).rows||[]));
  }else if(name==='page:alias_range'){
   current.aliasRangeTotal+=ask(name,{after:current.pageLower,upper:current.pageUpper}).n||0;
  }else if(name==='redirect'){
   const page=ask(name,{limit:pageSize,after:current.redirectAfter}).rows||[];
   if(page.length){current.redirectAfter=page.at(-1).from_id;current.redirects.push(...page);}
  }
  if(index+1===plan.statementsPerPass){
   let pass;
   try{pass=reconcileBody({films:current.films,claims:current.claims,shortCodes:current.shortCodes,aliasRangeTotal:current.aliasRangeTotal,redirects:current.redirects,filmCount:first['count:film'],claimCount:first['count:claims'],aliasCount:first['count:alias'],shortCount:first['count:alias_short'],redirectCount:first['count:redirect'],pageSize});}
   catch(error){return {sent,events,plan,receipt:{...bodyObserve(events,{plan,covered:false,pageSize}),decision:'coverage',sendNext:null},error:error.message};}
   passes.push(pass);
   passRedirects.push(current.redirects);
   current=bag();
  }
  const seen=bodyObserve(events,{plan,covered:passes.length===1,pageSize});
  if(seen.decision)return {sent,events,plan,receipt:seen,passes};
 }
 let secondPass;
 try{secondPass=reconcileBody({films:current.films,claims:current.claims,shortCodes:current.shortCodes,aliasRangeTotal:current.aliasRangeTotal,redirects:current.redirects,filmCount:second['count:film'],claimCount:second['count:claims'],aliasCount:second['count:alias'],shortCount:second['count:alias_short'],redirectCount:second['count:redirect'],pageSize});}
 catch(error){return {...stop(plan,false),error:error.message,passes};}
 const receipt=bodyObserve(events,{plan,covered:true,pageSize});
 try{comparePasses(passes[0].films,secondPass.films,passRedirects[0],current.redirects);}
 catch(error){return {sent,events,plan,passes:[passes[0],secondPass],receipt:{...receipt,decision:'pass_mismatch',sendNext:null},error:error.message};}
 return {sent,events,plan,passes:[passes[0],secondPass],receipt:{...receipt,provisionalBudget:false}};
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

export function indexSetDecision(names){
 if(!Array.isArray(names)||names.some(name=>typeof name!=='string'||name==='') )return 'index_set_unreadable';
 if(new Set(names).size!==names.length)return 'duplicate_index';
 const required=new Set(REQUIRED_INDEXES);
 if(names.length===REQUIRED_INDEXES.length&&names.every(name=>required.has(name)))return null;
 if(names.length<REQUIRED_INDEXES.length&&names.every(name=>required.has(name)))return 'missing_index';
 return 'wrong_index_set';
}

function sqlAccounting(event){
 if(event.success!==true)return 'statement_unsuccessful';
 if(!Number.isInteger(event.rowsRead)||event.rowsRead<0)return 'accounting_unknown';
 if(!Number.isInteger(event.rowsWritten))return 'accounting_unknown';
 if(event.rowsWritten!==0)return 'rows_written';
 if(event.attempts!=null&&(!Number.isInteger(event.attempts)||event.attempts<1))return 'accounting_unknown';
 return null;
}

export function preflightPlan(){
 return {
  databaseName:PREFLIGHT_DATABASE_NAME,
  databaseId:PREFLIGHT_DATABASE_ID,
  metadataGets:[
   {kind:'database',method:'GET',path:PREFLIGHT_DATABASE_GET},
   {kind:'bookmark',method:'GET',path:PREFLIGHT_BOOKMARK_GET},
  ],
  query:{method:'POST',path:PREFLIGHT_QUERY_POST},
  statements:[
   {kind:'indexes',sql:INDEXES_PRESENT_SQL,names:[...REQUIRED_INDEXES]},
   {kind:'count',sql:FILM_COUNT_SQL},
  ],
  statementCap:2,
  metadataGetCap:2,
  filmRowStop:FILM_ROW_STOP,
  rowsReadStop:PREFLIGHT_ROWS_READ_STOP,
  rowsReadStopKind:'post_statement_accounting',
  bookmarkPinsSql:false,
  restore:false,
  retries:0,
  bodyRead:false,
 };
}

function foldSql(event,totals){
 totals.sql+=1;
 if(Number.isInteger(event.rowsRead)&&event.rowsRead>=0&&totals.rowsReadKnown)totals.rowsRead+=event.rowsRead;
 else totals.rowsReadKnown=false;
 if(Number.isInteger(event.rowsWritten)&&event.rowsWritten>=0&&totals.rowsWrittenKnown)totals.rowsWritten+=event.rowsWritten;
 else totals.rowsWrittenKnown=false;
 if(Number.isInteger(event.attempts)&&event.attempts>=0&&totals.attemptsKnown)totals.attempts+=event.attempts;
 else totals.attemptsKnown=false;
}

function foldClock(event,totals){
 const at=typeof event.observedAt==='string'&&event.observedAt.length>0?event.observedAt:null;
 if(totals.startedAt===undefined)totals.startedAt=at;
 totals.endedAt=at;
 if(at==null)totals.clockKnown=false;
}

// Events are the responses already received, in order: database, bookmark, indexes, count.
// `sendNext` is the only request the caller may issue. A stop leaves it null.
// A stop still keeps every counter the violating response actually carried. A missing counter is null, not the previous sum and not zero.
// `startedAt` and `endedAt` are the operator clock on the first and last response in hand. They are not another request, and they do not pin the SQL.
// `continue` still does not authorize a body pass.
export function preflightWalk(events){
 const steps=['database','bookmark','indexes','count'];
 const totals={rowsRead:0,rowsWritten:0,attempts:0,rowsReadKnown:true,rowsWrittenKnown:true,attemptsKnown:true,sql:0,gets:0,bookmark:null,filmCount:null,startedAt:undefined,endedAt:null,clockKnown:true};
 const report=decision=>({
  decision,
  sendNext:null,
  sqlSubmissions:totals.sql,
  metadataGets:totals.gets,
  rowsRead:totals.rowsReadKnown?totals.rowsRead:null,
  rowsWritten:totals.rowsWrittenKnown?totals.rowsWritten:null,
  attempts:totals.attemptsKnown?totals.attempts:null,
  startedAt:totals.startedAt??null,
  endedAt:totals.endedAt,
  timestampsComplete:totals.clockKnown&&totals.startedAt!=null&&totals.endedAt!=null,
  bookmark:totals.bookmark,
  filmCount:totals.filmCount,
 });
 if(!Array.isArray(events))return report('accounting_unknown');
 for(let i=0;i<events.length;i++){
  const event=events[i];
  if(!event||event.kind!==steps[i])return report('accounting_unknown');
  foldClock(event,totals);
  if(event.kind==='database'||event.kind==='bookmark'){
   totals.gets+=1;
   if(event.success!==true)return report('metadata_unreadable');
   if(event.kind==='database'){
    if(event.uuid!==PREFLIGHT_DATABASE_ID||event.name!==PREFLIGHT_DATABASE_NAME)return report('identity_mismatch');
   }else if(typeof event.bookmark!=='string'||event.bookmark.length===0){
    return report('bookmark_unreadable');
   }else totals.bookmark=event.bookmark;
   continue;
  }
  if(totals.rowsReadKnown&&totals.rowsRead>PREFLIGHT_ROWS_READ_STOP)return report('rows_read_stop');
  foldSql(event,totals);
  const accounted=sqlAccounting(event);
  if(accounted)return report(accounted);
  if(event.kind==='indexes'){
   if(!Array.isArray(event.names))return report('index_set_unreadable');
   const names=event.names.map(row=>typeof row==='string'?row:row&&row.name);
   const indexStop=indexSetDecision(names);
   if(indexStop)return report(indexStop);
   if(totals.rowsRead>PREFLIGHT_ROWS_READ_STOP)return report('rows_read_stop');
   continue;
  }
  if(!Number.isInteger(event.filmCount)||event.filmCount<0)return report('count_unreadable');
  totals.filmCount=event.filmCount;
  if(totals.filmCount>FILM_ROW_STOP)return report('film_row_stop');
  if(totals.rowsRead>PREFLIGHT_ROWS_READ_STOP)return report('rows_read_stop');
  if(events.length>i+1)return report('accounting_unknown');
  return report('continue');
 }
 const next=steps[events.length]??null;
 if((next==='indexes'||next==='count')&&totals.rowsReadKnown&&totals.rowsRead>PREFLIGHT_ROWS_READ_STOP)return report('rows_read_stop');
 return {...report(null),sendNext:next};
}

// `rows` is the result of VALUE_LOOKUP_SQL with LIMIT LOOKUP_PROBE_LIMIT. One extra row means the cap overflowed; the statement did not read past that limit.
export function acceptLookup(rows){
 if(!Array.isArray(rows)||rows.length>=LOOKUP_PROBE_LIMIT)return {ok:false,stop:'lookup_row_cap'};
 const sorted=[...rows].sort((left,right)=>String(left.film_id??left.filmId)<String(right.film_id??right.filmId)?-1:String(left.film_id??left.filmId)>String(right.film_id??right.filmId)?1:0);
 return {ok:true,rows:sorted};
}
