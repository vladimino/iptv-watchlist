// AIR-809 (ADR 0243 decisions 2, 4, 5, 7, 8 and 10, slice S5a): the DARK Film search reader. A pure request/response contract over the derived index of migration 0060
// (film_search_term, film_search_sort) and the canonical Film tables. It is INERT: no Worker route, browser script, Admin page or build asset imports it, no permalink is
// emitted (the seam `deps.permalink` is S6's), and a deploy does not apply 0060. The legacy grids, Finds and Admin keep running unchanged whether or not the schema exists.
//
// Contract (every line is a decision of the Accepted ADR 0243, not an invention here):
//  - READ ONLY. SELECTs only; no write, no repair, no retry, no external call, no R2 read (ADR 0107, INV-3). The route that will wrap `filmSearchResponse` is owner-Access protected.
//  - REQUEST. `q` at most 200 characters and at most 8 normalized tokens: more is a typed 400 (`query_too_long`, `query_too_many_tokens`), never a silent truncation. `limit` 1..50,
//    default 25. Order: relevance (default for a title query), alphabetical by canonical display title (default for browse), or a DOMAIN sort that is typed `unavailable`
//    until its owning domain delivers it. A facet that is `unavailable` (a domain sort, availability, rated, watched, has_prediction) is REFUSED in the envelope: the result is
//    empty, the facet is named, and the filter is never dropped or the order approximated.
//  - TYPED INPUT (pure, before any read): `tmdb_<n>` / `tmdb:<n>`, `film:<id>`, `lid:<code>` / `boxd.it/<code>` are id candidates answered by the typed identity read
//    (`resolveFilmIdentity`); `letterboxd.com/film/<slug>/` is an UNTRUSTED claim, one indexed lookup of `film_external_id` scheme `letterboxd_slug`, typed `unverified`, never
//    forwarded to the resolver; a bare positive integer is BOTH a TMDB candidate and a title query (the identity hit comes first and the same Film is excluded from the title
//    pages through the Film id carried in the cursor); anything else is a title query only. An identity verdict item is its own typed item ahead of the results, per-item
//    status inside HTTP 200; one failing verdict never fails the title results.
//  - MATCHING is S1's (src/domain/film-search.js), verified against the full normalized name read from the `name` row: every token inside ONE name; a token of three or more
//    characters is a substring, a shorter one a word prefix. Relevance tiers: 1 whole name equals the query, 2 name starts with it, 3 token match.
//  - ORDER AND COMPLETENESS. Relevance is three phases, each a keyset range of one index in its own order (tier 1 `name` rows by (film_id, name_id); tier 2 `name` rows by
//    (term, film_id, name_id); tier 3 the `gram` rows of ONE trigram of the query by (film_id, name_id), or, when every token is shorter than three characters, the `token` rows by
//    (term, film_id, name_id)); a Film is emitted only in its best tier and only on its first row in driver order, so there is one result per film.id and no Film is repeated across
//    pages. Alphabetical order is the sort rows by (sort_key, film_id) (named Films first, unnamed Films last by film_id; `direction` reverses within each group), reached by ONE
//    of two plans that yield the IDENTICAL sequence and share one position space: a keyset WALK of the sort rows with per-row verification, or, only when an indexed candidate source
//    (the chosen trigram or token postings, or watchlist membership) is demonstrably complete and not larger than `setMax`, that complete candidate set verified and GLOBALLY sorted.
//    Candidates are never truncated before ordering, and there is no total result cap and no mandatory filter.
//  - CONTINUATION. A request visits at most `workBound` raw driver rows (a provisional engineering default measured later on D1, not a product cap). `next` is the position after the
//    last row visited and is ABSENT if and only if the driver has no row after it; a request that spent its budget answers `workBound: true`, possibly with no items, and a `next`.
//    Pagination is a LIVE keyset, not a snapshot: Films whose own terms and facet values did not change are never missed or repeated; a Film that moved across the cursor may be.
//  - CURSOR. Opaque. It binds the sort, direction, phase, position, the chosen text driver, the query digest (query, sort, direction, filters), the identity Film excluded from title
//    pages and the Film/Person authority generation. A malformed or altered one is 400 `invalid_cursor` (the checksum detects corruption; it is NOT authentication: a forged position
//    only picks a start key in an owner-only listing), another query is 400 `cursor_mismatch`, a moved authority is 409 `stale_cursor`, a held or closed authority is 503.
//  - ITEM. film.id, the canonical display title from the INJECTED resolver (`displayTitles`, the `resolved()` responsibility: typed `title_conflict`, typed `title_missing` with the
//    original title as an explicitly labelled fallback), matched kind from `src_mask`, original title, year, poster reference, permalink seam, membership and the typed per-facet
//    capability. No credits and no history. A matched term that is not among the Film's CURRENT names is returned as `matchedStale: true` and counted in `indexLag`, never dropped.
//  - FAIL CLOSED. An absent or partial schema is 503 `film_search_schema_absent` / `film_search_schema_incomplete`; a held or unreadable authority is 503; a failing statement is
//    503 `film_search_unavailable`. There is no fallback to another search path.
//  - AVAILABILITY (AIR-856, ADR 0248 decision 10). The filters `available`, `soon` and `showing` (either of the two states) and the sort `availability` exist only when the caller injects `deps.availability` (`openAvailabilityWindow` of the
//    availability reader). The Main and Admin Film search routes inject it; without it the facet is `unavailable`, and either way a basic request issues the same statements with or without the injection. The domain reads its whole
//    window once per request and owns the order and the verdict; this reader owns the page: matching, the other filters, the cursor and the work bound. When the domain cannot answer, only this facet is refused.
//  - «ОСОБО ЖДУ» (ADR 0285 decision 6). `anticipated` filters like `watchlist`, through film-anticipation.js, which owns the one active-subscription predicate. The active list is read once, first:
//    it is the membership test, and a candidate source of the set plan when it fits `setMax`. A failed read refuses this facet alone (`anticipation_unavailable`).
//  - INSTRUMENTATION. Every response carries `work`: statements, round trips, rows read, raw driver rows, probe and hydration statements, the selectivity probe, the plan, whether
//    the page was an empty continuation, and the observed latency. That is an OBSERVATION of the logical page work on whatever database ran it; it is not a D1 performance claim.
import {normalizeFilmSearchText,parseFilmSearchQuery,filmSearchNameTier,filmSearchBestMatch,FILM_SEARCH_SUBSTRING_MIN} from './domain/film-search.js';
import {parseTypedFilmId,resolveFilmIdentity} from './film-aggregate-resolver.js';
import {readAuthority,readServedMarker} from './film-person-authority.js';
import {displayTitles as canonicalDisplayTitles} from './canonical-read-model.js';
import {listAnticipated} from './film-anticipation.js';
import {personalUpdatedPresent} from './personal-updated.js';
import {notRemoved,removalAware} from './film-removal-sql.js';

export const FILM_SEARCH_CONTRACT='film-search/1';
export const FILM_SEARCH_QUERY_MAX_CHARS=200;
export const FILM_SEARCH_LIMIT_DEFAULT=25;
export const FILM_SEARCH_LIMIT_MAX=50;
// Provisional engineering defaults (ADR 0243 decision 4: `W` and the complete-candidate-set bound are measured on D1 in S5b, not fixed here). Neither is a product cap:
// `workBound` limits the raw driver rows of one request, `setMax` limits only the one plan that sorts a complete candidate set in memory.
export const FILM_SEARCH_WORK_BOUND=200;
export const FILM_SEARCH_SET_MAX=500;
const CHUNK=80;
const FILM_SEARCH_COUNTRY_MAX=50;
const SELECTIVITY_TRIGRAMS=8;
export const FILM_SEARCH_PREFIX_TOP='\u{10FFFF}';
const TOP=FILM_SEARCH_PREFIX_TOP;

// Capabilities (decision 4). Basic search needs only the Film tables; everything keyed by another domain is typed unavailable until that domain delivers it.
export const FILM_SEARCH_SORTS=Object.freeze({relevance:'available',alphabetical:'available',recent:'available',predicted_rating:'unavailable',own_rating:'unavailable',year:'unavailable',availability:'unavailable'});
export const FILM_SEARCH_FILTERS=Object.freeze({watchlist:'available',anticipated:'available',year:'available',runtime:'available',genre:'available',country:'available',available:'unavailable',rated:'available',watched:'available',has_prediction:'unavailable'});
const FACETS=Object.freeze({watchlist:'available',anticipated:'available',year:'available',runtime:'available',genre:'available',availability:'unavailable',rated:'available',watched:'available',prediction:'unavailable'});
// The same tables when the availability domain is injected.
const WITH_AVAILABILITY=Object.freeze({
 sorts:Object.freeze({...FILM_SEARCH_SORTS,availability:'available'}),
 filters:Object.freeze({...FILM_SEARCH_FILTERS,available:'available',soon:'available'}),
 facets:Object.freeze({...FACETS,availability:'available'}),
});
const UNAVAILABLE_FILTER_PARAMS=Object.freeze({available:'availability',has_prediction:'prediction'});
const SCHEMA_OBJECTS=['film_search_term','film_search_term_by_film','film_search_sort','film_search_sort_order'];
const SCHEMA_PIN_SQL="SELECT (SELECT 1 FROM film_search_term INDEXED BY film_search_term_by_film LIMIT 1) AS term,(SELECT 1 FROM film_search_sort INDEXED BY film_search_sort_order LIMIT 1) AS sort";
const NO_SUCH_SCHEMA=/no such (table|index)/i;

export class FilmSearchError extends Error{
 constructor(http,code,reason=null){super(code);this.http=http;this.code=code;this.reason=reason;}
}
const bad=(code,reason)=>new FilmSearchError(400,code,reason);
const unavailable=reason=>new FilmSearchError(503,'unavailable',reason);

// SQLite BINARY order is the order of UTF-8 bytes, which is the order of code points, not of UTF-16 units (they differ for astral characters).
export function compareFilmSearchText(a,b){
 const left=Array.from(String(a)),right=Array.from(String(b));
 for(let i=0;i<Math.min(left.length,right.length);i++){const diff=left[i].codePointAt(0)-right[i].codePointAt(0);if(diff)return diff;}
 return left.length-right.length;
}
const cmp=compareFilmSearchText;
const charCount=text=>{let n=0;for(const _ of text)n++;return n;};
const clamp=(value,low)=>Math.max(low,value);

// ---- typed input translation (pure) ----------------------------------------------------------------------------------------------
const TMDB=/^tmdb[_:]([1-9]\d{0,11})$/i;
const BARE_INTEGER=/^[1-9]\d{0,11}$/;
const FILM_ID=/^film:[\x21-\x7e]{1,200}$/;
const LID=/^lid:([A-Za-z0-9_-]{1,80})$/i;
const BOXD=/^(?:https?:\/\/)?boxd\.it\/([A-Za-z0-9_-]{1,80})\/?$/i;
const SLUG=/^(?:https?:\/\/)?(?:www\.)?letterboxd\.com\/film\/([a-z0-9][a-z0-9-]{0,199})\/?$/i;

// {ids: [{form, input}], slug, title}. `input` is the string the existing typed identity read accepts. A slug is NOT an input of that read. `title` is whether the text
// is also a title query. Free text never becomes an id (a bare word that fits the Letterboxd id grammar stays a title query).
export function translateFilmSearchInput(raw){
 const text=typeof raw==='string'?raw.trim():'';
 const none={ids:[],slug:null,title:true};
 if(!text)return none;
 let m=TMDB.exec(text);
 if(m)return {ids:[{form:'tmdb',input:'tmdb_'+m[1]}],slug:null,title:false};
 if(BARE_INTEGER.test(text))return {ids:[{form:'tmdb_bare',input:'tmdb_'+text}],slug:null,title:true};
 if(FILM_ID.test(text)){try{parseTypedFilmId(text);return {ids:[{form:'film',input:text}],slug:null,title:false};}catch{return none;}}
 m=LID.exec(text)||BOXD.exec(text);
 if(m)return {ids:[{form:'letterboxd_lid',input:m[1]}],slug:null,title:false};
 m=SLUG.exec(text);
 if(m)return {ids:[],slug:m[1].toLowerCase(),title:false};
 return none;
}

// ---- request ---------------------------------------------------------------------------------------------------------------------
const intIn=(value,low,high,code)=>{
 if(typeof value==='number'&&Number.isInteger(value)&&value>=low&&value<=high)return value;
 if(typeof value==='string'&&/^-?\d{1,9}$/.test(value)){const n=Number(value);if(n>=low&&n<=high)return n;}
 throw bad('invalid_request',code);
};
const bool=(value,code)=>{
 if(value===true||value==='true'||value==='1')return true;
 if(value===false||value==='false'||value==='0')return false;
 throw bad('invalid_request',code);
};

const ratingOf=value=>{
 const n=typeof value==='number'?value:typeof value==='string'&&/^[0-5](\.[05])?$/.test(value)?Number(value):NaN;
 if(n>=0.5&&n<=5&&Number.isInteger(n*2))return n;
 throw bad('invalid_request','invalid_rating');
};

// Accepts a URLSearchParams-like or a plain object. Unknown parameters (UTM keys and any other unrecognized name) are ignored: they are not validated, not bound into the query digest or cursor, and never reach SQL, plan selection or the work budget. Known parameters stay strictly validated. Write and control APIs keep their own contracts.
// `availability` is whether the caller injected that domain; without it its filters and its sort are refused.
export function parseFilmSearchRequest(input={},{availability=false}={}){
 const source=typeof input?.entries==='function'&&typeof input.get==='function'?Object.fromEntries(input.entries()):input||{};
 const rawQuery=source.q==null?'':source.q;
 if(typeof rawQuery!=='string')throw bad('invalid_request','invalid_query');
 if(charCount(rawQuery)>FILM_SEARCH_QUERY_MAX_CHARS)throw bad('invalid_request','query_too_long');
 const translation=translateFilmSearchInput(rawQuery);
 const parsed=parseFilmSearchQuery(rawQuery);
 const text=translation.title&&parsed.tokens.length>0;
 // The explicit validation of the card: more than eight normalized words is refused, the extra words are never silently dropped.
 if(text&&parsed.truncated)throw bad('invalid_request','query_too_many_tokens');
 const limit=source.limit==null||source.limit===''?FILM_SEARCH_LIMIT_DEFAULT:intIn(source.limit,1,FILM_SEARCH_LIMIT_MAX,'invalid_limit');
 const identityOnly=!translation.title&&(translation.ids.length>0||translation.slug!==null);
 let sort=source.sort==null||source.sort===''?(text?'relevance':'alphabetical'):String(source.sort);
 if(!Object.hasOwn(FILM_SEARCH_SORTS,sort))throw bad('invalid_request','invalid_sort');
 const direction=source.direction==null||source.direction===''?'asc':String(source.direction);
 if(direction!=='asc'&&direction!=='desc')throw bad('invalid_request','invalid_direction');
 const unavailableSort=(availability?WITH_AVAILABILITY.sorts:FILM_SEARCH_SORTS)[sort]==='unavailable';
 if(sort==='relevance'&&!text&&!identityOnly)throw bad('invalid_request','sort_requires_query');
 if((sort==='relevance'||sort==='recent')&&direction==='desc')throw bad('invalid_request','direction_not_supported');
 // AIR-1035: «Недавно изменялись» is a browse order.
 if(sort==='recent'&&text)throw bad('invalid_request','sort_requires_browse');
 const filters={watchlist:null,yearMin:null,yearMax:null,runtimeMin:null,runtimeMax:null,genre:null};
 if(source.watchlist!=null&&source.watchlist!=='')filters.watchlist=bool(source.watchlist,'invalid_watchlist');
 // Present only when used, so the query digest of every other request is unchanged.
 if(source.archive!=null&&source.archive!=='')filters.archive=bool(source.archive,'invalid_archive');
 if(source.started!=null&&source.started!=='')filters.started=bool(source.started,'invalid_started');
 if(source.anticipated!=null&&source.anticipated!=='')filters.anticipated=bool(source.anticipated,'invalid_anticipated');
 // AIR-1272 «Редкие гости»: `rare=1` only; present only when used.
 if(source.rare!=null&&source.rare!==''&&bool(source.rare,'invalid_rare'))filters.rare=true;
 if(source.year_min!=null&&source.year_min!=='')filters.yearMin=intIn(source.year_min,0,9999,'invalid_year');
 if(source.year_max!=null&&source.year_max!=='')filters.yearMax=intIn(source.year_max,0,9999,'invalid_year');
 if(source.runtime_min!=null&&source.runtime_min!=='')filters.runtimeMin=intIn(source.runtime_min,0,99999,'invalid_runtime');
 if(source.runtime_max!=null&&source.runtime_max!=='')filters.runtimeMax=intIn(source.runtime_max,0,99999,'invalid_runtime');
 if(source.genre!=null&&source.genre!==''){
  if(typeof source.genre!=='string'||charCount(source.genre)>80)throw bad('invalid_request','invalid_genre');
  const genre=normalizeFilmSearchText(source.genre);
  if(!genre)throw bad('invalid_request','invalid_genre');
  filters.genre=genre;
 }
 // «Страны»: a comma list of ISO 3166-1 codes, OR inside it. Present only when used, so the query digest of every other request is unchanged.
 if(source.country!=null&&source.country!==''){
  if(typeof source.country!=='string'||source.country.length>3*FILM_SEARCH_COUNTRY_MAX||!/^[A-Z]{2}(,[A-Z]{2})*$/.test(source.country))throw bad('invalid_request','invalid_country');
  filters.countries=[...new Set(source.country.split(','))].sort();
 }
 for(const param of ['watched','rated'])if(source[param]!=null&&source[param]!=='')filters[param]=bool(source[param],'invalid_'+param);
 if(source.rating_min!=null&&source.rating_min!=='')filters.ratingMin=ratingOf(source.rating_min);
 if(source.rating_max!=null&&source.rating_max!=='')filters.ratingMax=ratingOf(source.rating_max);
 // Present only when used, so the query digest of every other request is unchanged.
 if(availability)for(const param of ['available','soon','showing'])if(source[param]!=null&&source[param]!=='')filters[param]=bool(source[param],'invalid_'+param);
 const refused=[];
 if(unavailableSort)refused.push({kind:'sort',facet:sort,capability:'unavailable'});
 for(const [param,facet] of Object.entries(UNAVAILABLE_FILTER_PARAMS))if(!Object.hasOwn(filters,param)&&source[param]!=null&&source[param]!=='')refused.push({kind:'filter',facet,capability:'unavailable'});
 const cursor=source.cursor==null||source.cursor===''?null:String(source.cursor);
 if(cursor!==null&&cursor.length>2000)throw bad('invalid_cursor','too_long');
 return {q:rawQuery,normalized:parsed.normalized,tokens:text?parsed.tokens:[],translation,mode:identityOnly?'identity':text?'text':'browse',limit,sort,direction,filters,refused,cursor};
}

// ---- cursor ----------------------------------------------------------------------------------------------------------------------
// FNV-1a 64 over the UTF-8 bytes: a corruption check and a digest, not a secret.
function fnv(text){
 let h=0xcbf29ce484222325n;
 for(const byte of new TextEncoder().encode(text)){h^=BigInt(byte);h=(h*0x100000001b3n)&0xffffffffffffffffn;}
 return h.toString(16).padStart(16,'0');
}
const b64=text=>{const bytes=new TextEncoder().encode(text);let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte);return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');};
const unb64=text=>{const padded=text.replace(/-/g,'+').replace(/_/g,'/');const binary=atob(padded+'==='.slice((padded.length+3)%4));return new TextDecoder().decode(Uint8Array.from(binary,char=>char.charCodeAt(0)));};

export function queryDigest(request){
 // The digest binds the canonical translated query: the identity semantics (typed ids and the slug) are part of it, so a cursor of `603` (identity hit excluded from the title pages) never continues `603!`.
 const translation=request.translation||{ids:[],slug:null};
 return fnv(JSON.stringify([request.mode,request.tokens.join(' '),translation.ids.map(entry=>entry.input),translation.slug,request.sort,request.direction,request.filters]));
}
export function encodeFilmSearchCursor(payload){
 const json=JSON.stringify(payload);
 return b64(json)+'.'+fnv(json);
}
const SHAPES={
 // relevance phases: 0 tier 1 names, 1 tier 2 names, 2 tier 3 (gram or token driver)
 'relevance:0':['s','n'],'relevance:1':['s','s','n'],'relevance:2:gram':['s','n'],'relevance:2:token':['s','s','n'],
 'alphabetical:0':['s','s'],'alphabetical:1':['s'],
 // recent phases: 0 changed Films by (time, film_id), 1 and 2 the others in alphabetical order (named, unnamed)
 'recent:0':['s','s'],'recent:1':['s','s'],'recent:2':['s'],
 // availability phases: 0 the valued Films by (rank, value, film_id), 1 the others by film_id
 'availability:0':['n','v','s'],'availability:1':['s'],
};
const POSITION={s:value=>typeof value==='string',n:value=>Number.isInteger(value)&&value>=0,v:value=>value===null||Number.isSafeInteger(value)};
// The evaluation instant of the first page and the pinned published run and generation, carried by every page that uses availability.
const availabilityBinding=a=>a&&typeof a==='object'&&Object.keys(a).length===3&&Number.isSafeInteger(a.t)&&a.t>=0&&typeof a.r==='string'&&a.r!==''&&Number.isInteger(a.g);
export function decodeFilmSearchCursor(cursor,{availability=false}={}){
 let payload;
 try{
  const at=cursor.lastIndexOf('.');
  if(at<1)throw new Error('shape');
  const json=unb64(cursor.slice(0,at));
  if(fnv(json)!==cursor.slice(at+1))throw new Error('checksum');
  payload=JSON.parse(json);
 }catch{throw bad('invalid_cursor','malformed');}
 const keys=['v','s','d','ph','k','dr','qd','x','g'];
 if(availability&&payload&&Object.hasOwn(payload,'a'))keys.push('a');
 const ok=payload&&typeof payload==='object'&&!Array.isArray(payload)&&Object.keys(payload).length===keys.length&&keys.every(key=>Object.hasOwn(payload,key))
  &&payload.v===1&&(payload.s==='relevance'||payload.s==='alphabetical'||payload.s==='recent'||(availability&&payload.s==='availability'))&&(payload.d==='asc'||payload.d==='desc')
  &&Number.isInteger(payload.ph)&&payload.ph>=0&&payload.ph<=(payload.s==='relevance'||payload.s==='recent'?2:1)
  &&typeof payload.qd==='string'&&/^[0-9a-f]{16}$/.test(payload.qd)&&(payload.x===null||(typeof payload.x==='string'&&FILM_ID.test(payload.x)))
  &&(payload.g===null||Number.isInteger(payload.g))&&(!keys.includes('a')||availabilityBinding(payload.a));
 if(!ok)throw bad('invalid_cursor','shape');
 const dr=payload.dr;
 if(dr!==null){
  if(payload.s!=='relevance'||payload.ph!==2||typeof dr!=='object'||Array.isArray(dr)||Object.keys(dr).length!==2||(dr.t!=='gram'&&dr.t!=='token')||typeof dr.term!=='string'||!dr.term)throw bad('invalid_cursor','driver');
 }
 if(payload.k!==null){
  const shape=SHAPES[payload.s+':'+payload.ph+(payload.s==='relevance'&&payload.ph===2?':'+(dr?.t||'gram'):'')];
  if(!Array.isArray(payload.k)||!shape||payload.k.length!==shape.length||!payload.k.every((value,i)=>POSITION[shape[i]](value)))throw bad('invalid_cursor','position');
 }
 return payload;
}

// ---- storage helpers -------------------------------------------------------------------------------------------------------------
function sessionOf(env,deps){
 const db=deps.db??env?.DB;
 if(!db)throw unavailable('film_search_no_database');
 if(typeof db.withSession!=='function')return db;
 try{return db.withSession('first-primary');}catch{throw unavailable('film_search_unavailable');}
}
const placeholders=list=>list.map(()=>'?').join(',');
const chunks=(list,size=CHUNK)=>{const out=[];for(let i=0;i<list.length;i+=size)out.push(list.slice(i,i+size));return out;};

function context(env,request,deps){
 const options=deps.options||{};
 const stats={statements:0,roundTrips:0,rowsRead:0,driverRows:0,probeStatements:0,hydrationStatements:0,selectivityStatements:0,schemaStatements:0,identityResolved:0};
 const ctx={env,request,deps,db:sessionOf(env,deps),stats,now:deps.now||(()=>Date.now()),
  workBound:clamp(Number.isInteger(options.workBound)?options.workBound:FILM_SEARCH_WORK_BOUND,1),
  setMax:clamp(Number.isInteger(options.setMax)?options.setMax:FILM_SEARCH_SET_MAX,1),
  spent:0,plan:null,driver:null,selectivity:null,indexLag:0,availability:null};
 return ctx;
}
// One round trip for a list of read statements ({sql, params}); a failing statement fails the request closed. `bucket` names what the statements are for.
async function reads(ctx,statements,bucket){
 if(!statements.length)return [];
 let results;
 try{
  results=await removalAware(async text=>{
   const prepared=statements.map(({sql,params})=>ctx.db.prepare(text(sql)).bind(...params));
   return prepared.length===1?[await prepared[0].all()]:ctx.db.batch(prepared);
  });
 }catch{throw unavailable('film_search_unavailable');}
 if(!Array.isArray(results)||results.length!==statements.length)throw unavailable('film_search_unavailable');
 ctx.stats.roundTrips+=1;
 ctx.stats.statements+=statements.length;
 ctx.stats[bucket]+=statements.length;
 return results.map(result=>{
  if(!result||result.success===false||result.error||!Array.isArray(result.results))throw unavailable('film_search_unavailable');
  ctx.stats.rowsRead+=result.results.length;
  return result.results;
 });
}
const read=async(ctx,sql,params,bucket)=>(await reads(ctx,[{sql,params}],bucket))[0];

async function schemaVerdict(ctx){
 // AIR-903. Installed serving pin uses INDEXED BY LIMIT 1 on both index tables (proves tables and covering indexes). sqlite_master IN of the four names scans the catalogue (~1000 rows_read) and is reserved for `no such table|index`.
 try{
  const result=await ctx.db.prepare(SCHEMA_PIN_SQL).bind().all();
  ctx.stats.roundTrips+=1;ctx.stats.statements+=1;ctx.stats.schemaStatements+=1;
  if(!result||result.success===false||result.error||!Array.isArray(result.results))throw unavailable('film_search_unavailable');
  ctx.stats.rowsRead+=result.results.length;
  return;
 }catch(error){
  if(error instanceof FilmSearchError)throw error;
  if(!NO_SUCH_SCHEMA.test(String(error?.message||error?.cause?.message||error)))throw unavailable('film_search_unavailable');
 }
 const rows=await read(ctx,`SELECT name FROM sqlite_master WHERE name IN (${placeholders(SCHEMA_OBJECTS)})`,SCHEMA_OBJECTS,'schemaStatements');
 const present=new Set(rows.map(row=>row.name));
 if(present.size===0)throw unavailable('film_search_schema_absent');
 if(SCHEMA_OBJECTS.some(name=>!present.has(name)))throw unavailable('film_search_schema_incomplete');
}

// ---- drivers: one statement shape per phase, each a keyset range of one index ------------------------------------------------------
function qualify(term){return {low:term,high:term+TOP};}

async function fetchRelevance(ctx,ph,pos,n){
 const q=ctx.request.normalized;
 if(ph===0){
  const sql="SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=?"+(pos?' AND (film_id,name_id)>(?,?)':'')+' ORDER BY film_id,name_id LIMIT ?';
  return (await read(ctx,sql,[q,...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.film_id,row.name_id],filmId:row.film_id,nameId:row.name_id}));
 }
 if(ph===1){
  const {high}=qualify(q);
  const sql="SELECT term,film_id,name_id FROM film_search_term WHERE kind='name' AND term>? AND term<?"+(pos?' AND (term,film_id,name_id)>(?,?,?)':'')+' ORDER BY term,film_id,name_id LIMIT ?';
  return (await read(ctx,sql,[q,high,...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.term,row.film_id,row.name_id],term:row.term,filmId:row.film_id,nameId:row.name_id}));
 }
 const driver=await textDriver(ctx);
 if(driver.t==='gram'){
  const sql="SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term=?"+(pos?' AND (film_id,name_id)>(?,?)':'')+' ORDER BY film_id,name_id LIMIT ?';
  return (await read(ctx,sql,[driver.term,...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.film_id,row.name_id],filmId:row.film_id,nameId:row.name_id}));
 }
 const {high}=qualify(driver.term);
 const sql="SELECT term,film_id,name_id FROM film_search_term WHERE kind='token' AND term>=? AND term<?"+(pos?' AND (term,film_id,name_id)>(?,?,?)':'')+' ORDER BY term,film_id,name_id LIMIT ?';
 return (await read(ctx,sql,[driver.term,high,...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.term,row.film_id,row.name_id],term:row.term,filmId:row.film_id,nameId:row.name_id}));
}

// The tier 3 driver is chosen ONCE per traversal (the cursor carries it afterwards): the trigram of a long token with the fewest postings (a bounded count, a
// selectivity PROBE and not a result cap), or the token rows of the first token when every token is shorter than three characters.
async function textDriver(ctx){
 if(ctx.driver)return ctx.driver;
 const carried=ctx.cursor?.dr;
 if(carried){ctx.driver=carried;return carried;}
 const tokens=ctx.request.tokens;
 const long=tokens.filter(token=>charCount(token)>=FILM_SEARCH_SUBSTRING_MIN);
 if(!long.length){ctx.driver={t:'token',term:tokens[0]};ctx.selectivity={driver:'token',candidates:[]};return ctx.driver;}
 const grams=[];
 for(const token of long){
  const points=Array.from(token);
  const last=points.length-3;
  for(const index of [0,Math.floor(last/2),last]){const gram=points.slice(index,index+3).join('');if(!grams.includes(gram))grams.push(gram);}
 }
 const candidates=grams.slice(0,SELECTIVITY_TRIGRAMS);
 const cap=ctx.setMax+1;
 const counts=await reads(ctx,candidates.map(term=>({sql:"SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind='gram' AND term=? LIMIT ?)",params:[term,cap]})),'selectivityStatements');
 const measured=candidates.map((term,i)=>({term,count:Number(counts[i][0]?.n)||0}));
 let best=measured[0];
 for(const item of measured)if(item.count<best.count)best=item;
 ctx.driver={t:'gram',term:best.term};
 ctx.selectivity={driver:'gram',cap,candidates:measured};
 return ctx.driver;
}

async function fetchSort(ctx,ph,pos,n){
 const desc=ctx.request.direction==='desc';
 if(ph===0){
  const sql='SELECT sort_key,film_id FROM film_search_sort WHERE unnamed=0'+(pos?` AND (sort_key,film_id)${desc?'<':'>'}(?,?)`:'')+` ORDER BY sort_key${desc?' DESC':''},film_id${desc?' DESC':''} LIMIT ?`;
  return (await read(ctx,sql,[...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.sort_key,row.film_id],filmId:row.film_id,sortKey:row.sort_key,unnamed:0}));
 }
 const sql="SELECT film_id FROM film_search_sort WHERE unnamed=1 AND sort_key=''"+(pos?` AND film_id${desc?'<':'>'}?`:'')+` ORDER BY film_id${desc?' DESC':''} LIMIT ?`;
 return (await read(ctx,sql,[...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.film_id],filmId:row.film_id,sortKey:'',unnamed:1}));
}

// ---- «Особо жду» (ADR 0285) -------------------------------------------------------------------------------------------------------
class AnticipationUnavailable extends Error{}
// Before any traversal, through the module that owns the predicate: an absent table or a Diary domain that cannot answer refuses the facet even when no row of the page would reach it.
// The owner's rows are few and bounded by that module (it refuses, never truncates), so the list is the whole membership.
async function openAnticipation(ctx){
 let items;
 try{items=await listAnticipated(ctx.db);}catch{throw new AnticipationUnavailable();}
 ctx.stats.roundTrips+=1;ctx.stats.statements+=2;ctx.stats.probeStatements+=2;
 ctx.stats.rowsRead+=items.length;
 ctx.anticipated=new Set(items.map(item=>item.filmId));
}

// ---- «Страны» (AIR-1236) ----------------------------------------------------------------------------------------------------------
// A Film passes when it has ANY selected production country (`film_production_country`, one row per value); a Film without stored countries matches none.
class CountriesUnavailable extends Error{}
const SELECTED_COUNTRIES='country_code IN (SELECT value FROM json_each(?))';
const COUNTRY_FILMS_SQL='SELECT film_id FROM film_production_country INDEXED BY film_production_country_by_code WHERE '+SELECTED_COUNTRIES;
// Before any traversal, so an absent or unreadable table refuses the facet even when no row would reach it.
async function openCountries(ctx){
 try{await read(ctx,COUNTRY_FILMS_SQL+' LIMIT 1',[JSON.stringify(ctx.request.filters.countries)],'probeStatements');}catch{throw new CountriesUnavailable();}
}
// The countries of the catalog, the most frequent first (the order of the picker). One covering-index aggregate, kept in the isolate for an hour.
const COUNTRY_OPTIONS_SQL='SELECT country_code FROM film_production_country INDEXED BY film_production_country_by_code GROUP BY country_code ORDER BY COUNT(*) DESC,country_code';
const COUNTRY_OPTIONS_TTL_MS=3600000;
const countryOptionsCache=new WeakMap();
export async function filmCountryOptions(env,{now=Date.now}={}){
 const answer=(status,body)=>({http:status,body:{contract:'film-countries/1',...body}});
 const db=env?.DB,at=now(),held=db&&countryOptionsCache.get(db);
 if(held&&at-held.at<COUNTRY_OPTIONS_TTL_MS)return answer(200,{countries:held.countries});
 let result;
 try{result=await db.prepare(COUNTRY_OPTIONS_SQL).bind().all();}catch{result=null;}
 if(!result||result.success===false||!Array.isArray(result.results))return answer(503,{error:{code:'unavailable',reason:'countries_unavailable'}});
 const countries=result.results.map(row=>row.country_code);
 // An empty table (the fill has not started) is not kept.
 if(countries.length)countryOptionsCache.set(db,{at,countries});
 return answer(200,{countries});
}

// ---- «Редкие гости» (AIR-1272, ADR 0322) ------------------------------------------------------------------------------------------
// The predicate belongs to the rarity domain, injected as `deps.rarity`; it runs over the candidate ids, before the page limit. A projection that cannot answer refuses the facet.
const rareStatement=(ctx,ids)=>{const where=ctx.rare('j.value');return {sql:'SELECT j.value AS film_id FROM json_each(?) j WHERE '+where.sql,params:[JSON.stringify(ids),...where.params]};};

// ---- «Недосмотрено» (AIR-1035) ----------------------------------------------------------------------------------------------------
// The Films with a «Начал просмотр» mark. The mark domain (started-d1.js, injected as `deps.started`) answers only under its d1 marker; a mark names a storage id, so a Film is
// started when a mark names one of its trusted, non-conflicting claims. A mark under a doubted claim names no Film here.
class StartedUnavailable extends Error{}
const STARTED_FILMS_SQL="SELECT DISTINCT film_id FROM film_external_id WHERE trusted=1 AND conflicting=0 AND ((scheme='tmdb' AND value IN (SELECT value FROM json_each(?))) OR (scheme='letterboxd' AND value IN (SELECT value FROM json_each(?))))";
// The canonical Films a list of mark storage ids names; the Person page reads the same statement.
export function startedFilmsStatement(ids){
 const tmdb=[],lids=[];
 for(const id of ids){const m=/^tmdb_([1-9]\d{0,11})$/.exec(id);if(m)tmdb.push(m[1]);else lids.push(id);}
 return {sql:STARTED_FILMS_SQL,params:[JSON.stringify(tmdb),JSON.stringify(lids)]};
}
async function openStarted(ctx){
 let marks;
 try{marks=await ctx.deps.started?.(ctx.env);}catch{throw new StartedUnavailable();}
 if(!marks?.ok)throw new StartedUnavailable();
 const statement=startedFilmsStatement(marks.ids);
 const rows=marks.ids.length?await read(ctx,statement.sql,statement.params,'probeStatements'):[];
 ctx.started=new Set(rows.map(row=>row.film_id));
}

// ---- «Есть в архиве» (AIR-1035) ---------------------------------------------------------------------------------------------------
// The programme set of the Person catalog (ADR 0271: `readProgrammeSet`, the one whole-window read of the availability reader, injected as `deps.programme`), narrowed to
// the Films in state `available`, the «В архиве» of the card. It is not the dormant `available` facet of ADR 0248. An incomplete read keeps its true members and says so.
class ProgrammeUnavailable extends Error{}
async function openArchive(ctx){
 let set;
 try{set=await ctx.deps.programme?.(ctx.env,{nowMs:ctx.now()});}catch{throw new ProgrammeUnavailable();}
 if(!set||set.state!=='complete'&&set.state!=='incomplete')throw new ProgrammeUnavailable();
 ctx.programmeState=set.state;
 ctx.archive=new Set([...set.marks].filter(([,mark])=>mark==='archive').map(([filmId])=>filmId));
}

// ---- narrowing a programme filter (AIR-856) ------------------------------------------------------------------------------------
// Under a programme filter the other filters are SQL facts of a few Films, so they cut the candidates BEFORE they are driven.
// It only removes Films that `passesFilters` would refuse; every Film that stays is still verified as before. A basic search never comes here.
const positiveProgramme=f=>f.archive===true||f.available===true||f.soon===true||f.showing===true;
const narrowable=f=>f.yearMin!==null||f.yearMax!==null||f.runtimeMin!==null||f.runtimeMax!==null||f.genre!==null||f.countries!=null||f.watchlist===true||f.anticipated===true||f.started===true||f.rare===true||personalSource(f)!==null;
// The ids of `ids` that pass the filters answered by stored facts, in one round trip.
async function narrowIds(ctx,ids){
 const f=ctx.request.filters;
 if(!ids.length||!narrowable(f))return ids;
 const json=JSON.stringify(ids),statements=[],tests=[];
 const add=(sql,params,keep)=>{statements.push({sql,params});tests.push(keep);};
 const listed=rows=>new Set(rows.map(row=>row.film_id));
 if(f.watchlist===true)add('SELECT film_id FROM watchlist_film WHERE film_id IN (SELECT value FROM json_each(?))',[json],listed);
 if(f.rare){const statement=rareStatement(ctx,ids);add(statement.sql,statement.params,listed);}
 if(f.countries)add('SELECT film_id FROM film_production_country WHERE film_id IN (SELECT value FROM json_each(?)) AND '+SELECTED_COUNTRIES,[json,JSON.stringify(f.countries)],listed);
 const personal=personalSource(f);
 if(personal)add(personal.films+' AND x.film_id IN (SELECT value FROM json_each(?))',[...personal.params,json],listed);
 if(wantsMeta(f))add('SELECT film_id,year,runtime,genres_json FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))',[json],rows=>new Set(rows.filter(row=>passesMeta(f,row)).map(row=>row.film_id)));
 const kept=(await reads(ctx,statements,'probeStatements')).map((rows,i)=>tests[i](rows));
 if(f.anticipated===true)kept.push(ctx.anticipated);
 if(f.started===true)kept.push(ctx.started);
 return ids.filter(id=>kept.every(set=>set.has(id)));
}
// The complete candidate list of a positive programme filter, narrowed: the driver of every order but relevance.
async function openMembers(ctx){
 const {filters}=ctx.request;
 if(!positiveProgramme(filters))return;
 const window=ctx.availability&&(filters.available===true||filters.soon===true||filters.showing===true);
 let ids=window?availabilityMembers(ctx):[...ctx.archive];
 if(window&&filters.archive===true)ids=ids.filter(id=>ctx.archive.has(id));
 ctx.members={kind:filters.archive===true?'archive':'availability',ids:await narrowIds(ctx,ids)};
}

// ---- watched and rating (AIR-1035) ------------------------------------------------------------------------------------------------
// Both are facts of Personal keyed by film.id. «Watched» is a watched fact or a known rating, as on the Person page; no fact is «not watched» here.
class PersonalUnavailable extends Error{}
const STAGE_A_SQL="SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='A'";
const WATCHED_ROW="((x.kind='watched' AND x.value=1) OR (x.kind='rating' AND x.value IS NOT NULL))";
const personalFilters=f=>f.watched!=null||f.rated!=null||f.ratingMin!=null||f.ratingMax!=null;
async function openPersonal(ctx){
 let marker;
 try{marker=await ctx.db.prepare(STAGE_A_SQL).bind().first();}catch{throw new PersonalUnavailable();}
 ctx.stats.roundTrips+=1;ctx.stats.statements+=1;ctx.stats.probeStatements+=1;
 if(!marker||marker.state!=='open'||marker.flip==null||Number(marker.generation)!==Number(marker.flip))throw new PersonalUnavailable();
}
function passesPersonal(f,fact){
 const rating=fact?.rating??null;
 if(f.watched!=null&&!!fact?.watched!==f.watched)return false;
 if(f.rated!=null&&(rating!==null)!==f.rated)return false;
 if(f.ratingMin!=null&&!(rating!==null&&rating>=f.ratingMin))return false;
 if(f.ratingMax!=null&&!(rating!==null&&rating<=f.ratingMax))return false;
 return true;
}
// A filter that keeps only Films with a personal fact is driven by the sort rows of those Films, in one statement per page, not by a walk of the catalog.
function personalSource(f){
 if(f.ratingMin!=null||f.ratingMax!=null||f.rated===true){
  const where=["x.kind='rating' AND x.value IS NOT NULL"],params=[];
  if(f.ratingMin!=null){where.push('x.value>=?');params.push(f.ratingMin);}
  if(f.ratingMax!=null){where.push('x.value<=?');params.push(f.ratingMax);}
  return {films:factFilms(where.join(' AND ')),params};
 }
 return f.watched===true?{films:factFilms(WATCHED_ROW),params:[]}:null;
}
// The Films a positive archive or availability filter can keep, as one bound driver of the ordered walk; null when neither is set.
const programmeSource=ctx=>ctx.members&&{films:'SELECT value FROM json_each(?)',params:[JSON.stringify(ctx.members.ids)]};
const availabilityMembers=ctx=>[...ctx.availability.films.values()].filter(film=>passesAvailability(ctx.request.filters,film.availability.state)).map(film=>film.filmId);
const factFilms=where=>'SELECT x.film_id FROM personal_fact x WHERE '+where;
// The same driver serves an archive, `available` or `soon` set too large for the set plan.
const filmsSpec=source=>({phases:2,decide:(ctx,ph,rows)=>decideAlphabetical(ctx,rows),fetch:async(ctx,ph,pos,n)=>{
 const desc=ctx.request.direction==='desc',after=desc?'<':'>',order=desc?' DESC':'';
 const matching='film_id IN ('+source.films+')';
 if(ph===0){
  const sql='SELECT sort_key,film_id FROM film_search_sort WHERE unnamed=0 AND '+matching+(pos?` AND (sort_key,film_id)${after}(?,?)`:'')+` ORDER BY sort_key${order},film_id${order} LIMIT ?`;
  return (await read(ctx,sql,[...source.params,...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.sort_key,row.film_id],filmId:row.film_id}));
 }
 const sql="SELECT film_id FROM film_search_sort WHERE unnamed=1 AND sort_key='' AND "+matching+(pos?` AND film_id${after}?`:'')+` ORDER BY film_id${order} LIMIT ?`;
 return (await read(ctx,sql,[...source.params,...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.film_id],filmId:row.film_id}));
}});

// ---- per-candidate probes, one batch for a chunk of Films --------------------------------------------------------------------------
async function probe(ctx,filmIds,{names=false,sort=false}={}){
 const ids=[...new Set(filmIds)];
 const out={names:new Map(),sort:new Map(),watch:new Set(),countries:new Set(),meta:new Map(),personal:new Map(),rare:new Set()};
 const f=ctx.request.filters;
 const wantMeta=wantsMeta(f);
 for(const group of chunks(ids)){
  const marks=placeholders(group);
  const statements=[],kinds=[];
  if(names){statements.push({sql:`SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (${marks}) AND kind='name' ORDER BY film_id,name_id`,params:group});kinds.push('names');}
  if(sort){statements.push({sql:`SELECT film_id,sort_key,unnamed FROM film_search_sort WHERE film_id IN (${marks})`,params:group});kinds.push('sort');}
  if(f.watchlist!==null){statements.push({sql:`SELECT film_id FROM watchlist_film WHERE film_id IN (${marks})`,params:group});kinds.push('watch');}
  if(f.countries){statements.push({sql:`SELECT film_id FROM film_production_country WHERE film_id IN (${marks}) AND ${SELECTED_COUNTRIES}`,params:[...group,JSON.stringify(f.countries)]});kinds.push('countries');}
  if(f.rare){statements.push(rareStatement(ctx,group));kinds.push('rare');}
  if(wantMeta){statements.push({sql:`SELECT film_id,year,runtime,genres_json FROM film_metadata WHERE film_id IN (${marks})`,params:group});kinds.push('meta');}
  if(personalFilters(f)){statements.push({sql:`SELECT film_id,kind,value FROM personal_fact WHERE film_id IN (${marks})`,params:group});kinds.push('personal');}
  if(!statements.length)continue;
  const results=await reads(ctx,statements,'probeStatements');
  results.forEach((rows,i)=>{
   const kind=kinds[i];
   for(const row of rows){
    if(kind==='names'){if(!out.names.has(row.film_id))out.names.set(row.film_id,[]);out.names.get(row.film_id).push({nameId:Number(row.name_id),text:row.term,mask:Number(row.src_mask)});}
    else if(kind==='sort')out.sort.set(row.film_id,{sortKey:row.sort_key,unnamed:Number(row.unnamed)});
    else if(kind==='watch')out.watch.add(row.film_id);
    else if(kind==='countries')out.countries.add(row.film_id);
    else if(kind==='rare')out.rare.add(row.film_id);
    else if(kind==='personal'){
     const fact=out.personal.get(row.film_id)||{watched:false,rating:null};
     if(row.kind==='rating'&&row.value!==null){fact.rating=Number(row.value);fact.watched=true;}
     if(row.kind==='watched'&&Number(row.value)===1)fact.watched=true;
     out.personal.set(row.film_id,fact);
    }else out.meta.set(row.film_id,row);
   }
  });
 }
 return out;
}

export function genresOf(json){
 try{
  const list=JSON.parse(json||'[]');
  return (Array.isArray(list)?list:[]).map(item=>normalizeFilmSearchText(typeof item==='string'?item:item?.name??'')).filter(Boolean);
 }catch{return [];}
}
// One genre has several stored names (TMDB ru-RU, the Letterboxd mapping and English); the groups follow PROFILE_GENRE_ALIASES of src/domain/prediction-compatibility.js.
const GENRE_SYNONYMS=[['история','исторический','history'],['музыка','музыкальный','music'],['телевизионный фильм','телефильм','tv movie']];
export const genreKey=name=>GENRE_SYNONYMS.find(group=>group.includes(name))?.[0]??name;
const passesAvailability=(filters,state)=>(filters.available==null||(state==='available')===filters.available)&&(filters.soon==null||(state==='soon')===filters.soon)&&(filters.showing==null||(state!=='unavailable')===filters.showing);
function passesFilters(ctx,filmId,probed){
 const filters=ctx.request.filters,{anticipated,started,archive}=ctx;
 if(ctx.availability&&!passesAvailability(filters,ctx.availability.of(filmId).availability.state))return false;
 if(filters.watchlist!==null&&probed.watch.has(filmId)!==filters.watchlist)return false;
 if(filters.countries&&!probed.countries.has(filmId))return false;
 if(filters.rare&&!probed.rare.has(filmId))return false;
 if(filters.anticipated!=null&&anticipated.has(filmId)!==filters.anticipated)return false;
 if(filters.started!=null&&started.has(filmId)!==filters.started)return false;
 if(filters.archive!=null&&archive.has(filmId)!==filters.archive)return false;
 if(personalFilters(filters)&&!passesPersonal(filters,probed.personal.get(filmId)))return false;
 return !wantsMeta(filters)||passesMeta(filters,probed.meta.get(filmId));
}
const wantsMeta=f=>f.yearMin!==null||f.yearMax!==null||f.runtimeMin!==null||f.runtimeMax!==null||f.genre!==null;
function passesMeta(filters,meta){
 if(!meta)return false;
 if(filters.yearMin!==null&&!(meta.year!=null&&meta.year>=filters.yearMin))return false;
 if(filters.yearMax!==null&&!(meta.year!=null&&meta.year<=filters.yearMax))return false;
 if(filters.runtimeMin!==null&&!(meta.runtime!=null&&meta.runtime>=filters.runtimeMin))return false;
 if(filters.runtimeMax!==null&&!(meta.runtime!=null&&meta.runtime<=filters.runtimeMax))return false;
 if(filters.genre!==null&&!genresOf(meta.genres_json).map(genreKey).includes(genreKey(filters.genre)))return false;
 return true;
}
const filtersPresent=f=>f.watchlist!==null||f.yearMin!==null||f.yearMax!==null||f.runtimeMin!==null||f.runtimeMax!==null||f.genre!==null;

// ---- relevance decisions -----------------------------------------------------------------------------------------------------------
const nameInfo=name=>({nameId:name.nameId,text:name.text,mask:name.mask});
function relevanceDecision(ctx,ph,row,names){
 const parsed={normalized:ctx.request.normalized,tokens:ctx.request.tokens};
 if(!names||!names.length)return null;
 const own=names.find(name=>name.nameId===row.nameId);
 if(!own)return null;
 const tiers=names.map(name=>({name,tier:filmSearchNameTier(name.text,parsed)}));
 const ownTier=tiers.find(item=>item.name===own).tier;
 if(ph===0)return ownTier===1?{filmId:row.filmId,tier:1,name:own}:null;
 if(tiers.some(item=>item.tier===1))return null;
 if(ph===1){
  if(ownTier!==2)return null;
  const rows=tiers.filter(item=>item.tier===2).map(item=>item.name).sort((a,b)=>cmp(a.text,b.text)||a.nameId-b.nameId);
  return rows[0].nameId===own.nameId?{filmId:row.filmId,tier:2,name:own}:null;
 }
 if(tiers.some(item=>item.tier===2)||ownTier!==3)return null;
 const verified=tiers.filter(item=>item.tier===3).map(item=>item.name);
 const driver=ctx.driver;
 if(driver.t==='gram'){
  const first=verified.slice().sort((a,b)=>a.nameId-b.nameId)[0];
  return first.nameId===own.nameId?{filmId:row.filmId,tier:3,name:own}:null;
 }
 // Token driver: the rows are the words of the verified names that start with the first token; the Film's first row in (term, name_id) order.
 const rowsOf=name=>name.text.split(' ').filter(word=>word.startsWith(driver.term)).map(word=>({term:word,nameId:name.nameId}));
 const all=verified.flatMap(rowsOf).sort((a,b)=>cmp(a.term,b.term)||a.nameId-b.nameId);
 return all.length&&all[0].term===row.term&&all[0].nameId===own.nameId?{filmId:row.filmId,tier:3,name:own}:null;
}

async function decideRelevance(ctx,ph,rows){
 const probed=await probe(ctx,rows.map(row=>row.filmId),{names:true});
 return rows.map(row=>{
  const decision=relevanceDecision(ctx,ph,row,probed.names.get(row.filmId));
  return decision&&passesFilters(ctx,row.filmId,probed)?decision:null;
 });
}
// `member`: the rows come from another domain, so each must also be a row of the search catalog.
async function decideAlphabetical(ctx,rows,{member=false}={}){
 const text=ctx.request.mode==='text';
 const probed=await probe(ctx,rows.map(row=>row.filmId),{names:text,sort:member});
 const parsed={normalized:ctx.request.normalized,tokens:ctx.request.tokens};
 return rows.map(row=>{
  if(member&&!probed.sort.has(row.filmId))return null;
  if(!passesFilters(ctx,row.filmId,probed))return null;
  if(!text)return {filmId:row.filmId,tier:null,name:null};
  const names=(probed.names.get(row.filmId)||[]).slice().sort((a,b)=>a.nameId-b.nameId);
  const best=filmSearchBestMatch(names.map(name=>name.text),parsed);
  return best?{filmId:row.filmId,tier:best.tier,name:names[best.nameIndex]}:null;
 });
}

// ---- the keyset walk shared by every plan that pages a driver -----------------------------------------------------------------
async function firstRowExists(ctx,spec,from){
 for(let ph=from;ph<spec.phases;ph++)if((await spec.fetch(ctx,ph,null,1)).length)return ph;
 return -1;
}
async function walk(ctx,spec){
 const cursor=ctx.cursor;
 let ph=cursor?cursor.ph:0,pos=cursor?cursor.k:null;
 const emitted=[];
 const exclude=ctx.excluded;
 while(ph<spec.phases&&emitted.length<ctx.request.limit&&ctx.spent<ctx.workBound){
  const room=Math.min(CHUNK,ctx.workBound-ctx.spent,Math.max(2*ctx.request.limit,20));
  const rows=await spec.fetch(ctx,ph,pos,room+1);
  const more=rows.length>room;
  const slice=more?rows.slice(0,room):rows;
  const decisions=slice.length?await spec.decide(ctx,ph,slice):[];
  let stopped=false;
  for(let i=0;i<slice.length;i++){
   ctx.spent+=1;ctx.stats.driverRows+=1;
   pos=slice[i].pos;
   const decision=decisions[i];
   if(decision&&!exclude.has(decision.filmId))emitted.push({...decision,position:{ph,k:slice[i].pos}});
   if(emitted.length>=ctx.request.limit){stopped=i<slice.length-1||more;if(!stopped&&!more)pos=null;break;}
  }
  if(!more&&!stopped){ph+=1;pos=null;}
 }
 // Where the traversal stands now: (ph, pos). A request is exhausted only when the driver has no row after it.
 let next=null;
 if(ph<spec.phases){
  if(pos!==null)next={ph,k:pos};
  else{
   const at=await firstRowExists(ctx,spec,ph);
   if(at>=0)next={ph:at,k:null};
  }
 }
 return {emitted,next,workBound:ctx.spent>=ctx.workBound&&next!==null};
}

// ---- «Недавно изменялись» (AIR-1035) ---------------------------------------------------------------------------------------------
const UNTOUCHED=' AND NOT EXISTS (SELECT 1 FROM film f WHERE f.id=film_search_sort.film_id AND f.personal_updated_at IS NOT NULL)';
async function fetchRecent(ctx,ph,pos,n){
 if(ph===0){
  const members=programmeSource(ctx);
  const sql='SELECT personal_updated_at AS at,id FROM film INDEXED BY film_personal_updated WHERE personal_updated_at IS NOT NULL'+(members?' AND id IN ('+members.films+')':'')+(pos?' AND (personal_updated_at,id)<(?,?)':'')+' ORDER BY personal_updated_at DESC,id DESC LIMIT ?';
  return (await read(ctx,sql,[...(members?.params||[]),...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.at,row.id],filmId:row.id}));
 }
 const source=ctx.recentDriver,params=source?source.params:[];
 const only=source?' AND film_id IN ('+source.films+')':'';
 if(ph===1){
  const sql='SELECT sort_key,film_id FROM film_search_sort WHERE unnamed=0'+only+(pos?' AND (sort_key,film_id)>(?,?)':'')+UNTOUCHED+' ORDER BY sort_key,film_id LIMIT ?';
  return (await read(ctx,sql,[...params,...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.sort_key,row.film_id],filmId:row.film_id}));
 }
 const sql="SELECT film_id FROM film_search_sort WHERE unnamed=1 AND sort_key=''"+only+(pos?' AND film_id>?':'')+UNTOUCHED+' ORDER BY film_id LIMIT ?';
 return (await read(ctx,sql,[...params,...(pos||[]),n],'probeStatements')).map(row=>({pos:[row.film_id],filmId:row.film_id}));
}
// A changed Film must also be a row of the search catalog.
const RECENT_SPEC={phases:3,fetch:fetchRecent,decide:(ctx,ph,rows)=>decideAlphabetical(ctx,rows,{member:ph===0})};
// The complete candidate set of a selective filter, ordered the same way.
async function recentSet(ctx,source){
 const set=await setSurvivors(ctx,source);
 if(!set)return null;
 const at=new Map();
 for(const group of chunks(set.survivors.map(item=>item.filmId)))for(const row of await read(ctx,`SELECT id,personal_updated_at AS at FROM film WHERE id IN (${placeholders(group)}) AND personal_updated_at IS NOT NULL`,group,'probeStatements'))at.set(row.id,row.at);
 const changed=set.survivors.filter(item=>at.has(item.filmId)).sort((a,b)=>cmp(at.get(b.filmId),at.get(a.filmId))||cmp(b.filmId,a.filmId));
 const others=set.survivors.filter(item=>!at.has(item.filmId)).sort((a,b)=>alphaOrder(a,b,false));
 const row=(item,pos)=>({filmId:item.filmId,pos,decision:{filmId:item.filmId,tier:null,name:null}});
 const lists=[changed.map(item=>row(item,[at.get(item.filmId),item.filmId])),...[0,1].map(unnamed=>others.filter(item=>item.unnamed===unnamed).map(item=>row(item,alphaPosition(item).k)))];
 const order=(ph,a,b)=>ph===0?cmp(b[0],a[0])||cmp(b[1],a[1]):ph===1?cmp(a[0],b[0])||cmp(a[1],b[1]):cmp(a[0],b[0]);
 ctx.spent+=set.candidates;
 // The set is already bounded by `setMax`; the walk only pages it.
 ctx.workBound=ctx.spent+set.candidates+1;
 return walk(ctx,{phases:3,fetch:listFetch(lists,order),decide:(_,ph,rows)=>rows.map(row=>row.decision)});
}

const RELEVANCE_SPEC={phases:3,fetch:fetchRelevance,decide:decideRelevance};
const ALPHA_SPEC={phases:2,fetch:fetchSort,decide:(ctx,ph,rows)=>decideAlphabetical(ctx,rows)};

// ---- the complete-candidate-set plan (alphabetical and browse only) -----------------------------------------------------------------
// Chooses the smallest indexed candidate source that is demonstrably complete: the chosen trigram postings or token postings (they contain EVERY name that matches), or the
// watchlist membership or the active «Особо жду» rows when they are the filter, or the window Films that pass a positive availability filter. Complete means the bounded count is not above setMax; otherwise the walk is the plan.
async function setSource(ctx){
 const request=ctx.request,sources=[];
 const cap=ctx.setMax+1;
 if(request.mode==='text'){
  const driver=await textDriver(ctx);
  if(driver.t==='gram'){
   const measured=ctx.selectivity?.candidates?.find(item=>item.term===driver.term);
   let count=measured?measured.count:null;
   if(count===null)count=Number((await read(ctx,"SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind='gram' AND term=? LIMIT ?)",[driver.term,cap],'selectivityStatements'))[0]?.n)||0;
   sources.push({kind:'gram',count,sql:"SELECT film_id FROM film_search_term WHERE kind='gram' AND term=? LIMIT ?",params:[driver.term,cap]});
  }else{
   const {high}=qualify(driver.term);
   const count=Number((await read(ctx,"SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind='token' AND term>=? AND term<? LIMIT ?)",[driver.term,high,cap],'selectivityStatements'))[0]?.n)||0;
   sources.push({kind:'token',count,sql:"SELECT film_id FROM film_search_term WHERE kind='token' AND term>=? AND term<? LIMIT ?",params:[driver.term,high,cap]});
  }
 }
 if(request.filters.watchlist===true){
  const count=Number((await read(ctx,'SELECT COUNT(*) AS n FROM (SELECT 1 FROM watchlist_film LIMIT ?)',[cap],'selectivityStatements'))[0]?.n)||0;
  sources.push({kind:'watchlist',count,sql:'SELECT film_id FROM watchlist_film LIMIT ?',params:[cap]});
 }
 if(request.filters.countries){
  const json=JSON.stringify(request.filters.countries);
  const count=Number((await read(ctx,'SELECT COUNT(*) AS n FROM ('+COUNTRY_FILMS_SQL+' LIMIT ?)',[json,cap],'selectivityStatements'))[0]?.n)||0;
  sources.push({kind:'country',count,sql:COUNTRY_FILMS_SQL+' LIMIT ?',params:[json,cap]});
 }
 if(request.filters.anticipated===true){
  const ids=[...ctx.anticipated];
  sources.push({kind:'anticipated',count:ids.length,rows:ids.map(film_id=>({film_id}))});
 }
 if(request.filters.started===true){
  const ids=[...ctx.started];
  sources.push({kind:'started',count:ids.length,rows:ids.map(film_id=>({film_id}))});
 }
 // A Film in the archive, `available` or `soon` has a known show, so it is in the window set.
 if(ctx.members)sources.push({kind:ctx.members.kind,count:ctx.members.ids.length,rows:ctx.members.ids.map(film_id=>({film_id}))});
 if(!sources.length)return null;
 let best=sources[0];
 for(const source of sources)if(source.count<best.count)best=source;
 ctx.selectivity={...(ctx.selectivity||{}),sources:sources.map(({kind,count})=>({kind,count})),chosen:best.kind,setMax:ctx.setMax};
 return best.count<=ctx.setMax?best:null;
}

const alphaOrder=(a,b,desc)=>{
 if(a.unnamed!==b.unnamed)return a.unnamed-b.unnamed;
 const sign=desc?-1:1;
 if(!a.unnamed){const diff=cmp(a.sortKey,b.sortKey);if(diff)return sign*diff;}
 return sign*cmp(a.filmId,b.filmId);
};

// Every Film of the complete set that matches the query and the filters, with its alphabetical position, unordered; null when the set turned out larger than `setMax`.
async function setSurvivors(ctx,source){
 const request=ctx.request;
 const rows=source.rows??await read(ctx,source.sql,source.params,'probeStatements');
 ctx.stats.driverRows+=rows.length;
 if(rows.length>ctx.setMax)return null;
 const ids=[...new Set(rows.map(row=>row.film_id))].filter(id=>!ctx.excluded.has(id));
 const probed=await probe(ctx,ids,{names:request.mode==='text',sort:true});
 const parsed={normalized:request.normalized,tokens:request.tokens};
 const survivors=[];
 for(const id of ids){
  const sort=probed.sort.get(id);
  if(!sort||!passesFilters(ctx,id,probed))continue;
  let name=null,tier=null;
  if(request.mode==='text'){
   const names=(probed.names.get(id)||[]).slice().sort((a,b)=>a.nameId-b.nameId);
   const best=filmSearchBestMatch(names.map(item=>item.text),parsed);
   if(!best)continue;
   name=names[best.nameIndex];tier=best.tier;
  }
  survivors.push({filmId:id,tier,name,unnamed:sort.unnamed,sortKey:sort.sortKey});
 }
 return {survivors,candidates:rows.length};
}
const alphaPosition=item=>item.unnamed?{ph:1,k:[item.filmId]}:{ph:0,k:[item.sortKey,item.filmId]};
async function setPlan(ctx,source){
 const request=ctx.request,desc=request.direction==='desc',set=await setSurvivors(ctx,source);
 if(!set)return null;
 ctx.spent+=set.candidates;
 const {survivors}=set;
 survivors.sort((a,b)=>alphaOrder(a,b,desc));
 let start=0;
 const cursor=ctx.cursor;
 if(cursor){
  const marker=cursor.ph===0?{unnamed:0,sortKey:cursor.k?cursor.k[0]:null,filmId:cursor.k?cursor.k[1]:null}:{unnamed:1,sortKey:'',filmId:cursor.k?cursor.k[0]:null};
  if(cursor.k===null){while(start<survivors.length&&survivors[start].unnamed<cursor.ph)start++;}
  else while(start<survivors.length&&alphaOrder(survivors[start],marker,desc)<=0)start++;
 }
 const page=survivors.slice(start,start+request.limit);
 const emitted=page.map(item=>({filmId:item.filmId,tier:item.tier,name:item.name,position:alphaPosition(item)}));
 const last=emitted[emitted.length-1];
 const more=start+page.length<survivors.length;
 return {emitted,next:more&&last?last.position:null,workBound:false,candidates:set.candidates};
}

// ---- availability filter and sort (only with `deps.availability`) ----------------------------------------------------------------------
// The domain has already answered every Film (`ctx.availability.of`, one read of its whole window), so a filter is one more test in `passesFilters` and every plan of the basic search applies it as it is.
// Only the sort needs its own driver: phase 0 the valued Films, which are window Films, by (rank, value, film_id); phase 1 every other matching Film by film_id, over the search catalog, or over complete lists
// when the candidate set is complete or the filter is positive (only a window Film passes it).

// A driver over complete lists in memory, one per phase; `order(ph, a, b)` compares two positions.
const listFetch=(lists,order)=>async(ctx,ph,pos,n)=>{
 const list=lists[ph],from=pos?list.findIndex(row=>order(ph,row.pos,pos)>0):0;
 return from<0?[]:list.slice(from,from+n);
};

async function availabilitySort(ctx){
 const domain=ctx.availability,{filters,direction}=ctx.request,positive=Boolean(ctx.members);
 const source=await setSource(ctx),set=source&&await setSurvivors(ctx,source);
 // The survivors of a complete set are already matched and filtered; a window Film still has to be.
 const decisionOf=set?new Map(set.survivors.map(({filmId,tier,name})=>[filmId,{filmId,tier,name}])):null;
 let pool=set?set.survivors.map(item=>domain.of(item.filmId)):positive?ctx.members.ids.map(domain.of):[...domain.films.values()].filter(film=>passesAvailability(filters,film.availability.state));
 // Without a positive filter the valued Films are cut by the stored facts too; the walk of phase 1 verifies row by row.
 if(!set&&!positive){const kept=new Set(await narrowIds(ctx,pool.map(film=>film.filmId)));pool=pool.filter(film=>kept.has(film.filmId));}
 const position=k=>({rank:k[0],valueMs:k[1],filmId:k[2]});
 const valued=pool.filter(film=>film.key).sort((a,b)=>domain.compare(a.key,b.key,direction)).map(({key,filmId})=>({filmId,pos:[key.rank,key.valueMs,filmId]}));
 const complete=Boolean(set)||positive;
 const others=complete?pool.filter(film=>!film.key).map(({filmId})=>({filmId,pos:[filmId]})).sort((a,b)=>cmp(a.filmId,b.filmId)):[];
 const fetchList=listFetch([valued,others],(ph,a,b)=>ph?cmp(a[0],b[0]):domain.compare(position(a),position(b),direction));
 return {plan:set?'set:'+source.kind:'window',spec:{phases:2,
  fetch:async(_,ph,pos,n)=>{
   if(ph===0||complete)return fetchList(ctx,ph,pos,n);
   const rows=await read(ctx,'SELECT film_id FROM film_search_sort'+(pos?' WHERE film_id>?':'')+' ORDER BY film_id LIMIT ?',[...(pos||[]),n],'probeStatements');
   return rows.map(row=>({filmId:row.film_id,pos:[row.film_id]}));
  },
  decide:async(_,ph,rows)=>{
   const decisions=set?rows.map(row=>decisionOf.get(row.filmId)):await decideAlphabetical(ctx,rows,{member:ph===0||positive});
   // The catalog walk of phase 1 passes the Films that phase 0 already listed.
   return ph===1&&!complete?decisions.map((decision,i)=>decision&&!domain.of(rows[i].filmId).key?decision:null):decisions;
  },
 }};
}
const publicAvailability=({availability,coverage,reasons})=>{
 const {state,label,appearsAt,appearsAtKnown,appearsAtEstimated,archiveUntil,onAir}=availability;
 return {state,label,appearsAt,appearsAtKnown,appearsAtEstimated,archiveUntil,onAir,coverage:{status:coverage,reasons}};
};

// ---- identity items ----------------------------------------------------------------------------------------------------------------
const publicVerdict=result=>{
 const base={verdict:result.verdict,http:result.http??null};
 if(result.reason)base.reason=result.reason;
 return base;
};
async function identityItems(ctx){
 const {translation}=ctx.request;
 const items=[];
 const hits=new Set();
 const resolve=ctx.deps.identity||((id)=>resolveFilmIdentity(ctx.env,id));
 for(const entry of ctx.cursor?[]:translation.ids){
  const requested={form:entry.form,input:entry.input};
  let result;
  try{result=await resolve(entry.input);}catch{result={verdict:'unavailable',reason:'identity_unavailable',http:503};}
  ctx.stats.identityResolved+=1;
  if(result?.verdict==='found'||result?.verdict==='redirected'){
   hits.add(result.filmId);
   items.push({kind:'identity',tier:0,requested,verdict:result.verdict,http:200,filmId:result.filmId,redirectedFrom:result.redirectedFrom??null});
  }else{
   // A typed verdict item carries the resolver's reason code and NEVER competing ids.
   items.push({kind:'identity',tier:0,requested,...publicVerdict(result||{verdict:'unavailable',reason:'identity_unavailable',http:503})});
  }
 }
 if(translation.slug!==null){
  // The untrusted claim collection is complete and resumable: owners are paged by film_id keyset (one item per owning Film, no total cap); the cursor of an identity request carries the last Film shown.
  const alpha=ctx.request.sort!=='relevance';
  const after=ctx.cursor?.k?ctx.cursor.k[alpha?1:0]:'';
  const limit=ctx.request.limit;
  const rows=await read(ctx,"SELECT DISTINCT film_id FROM film_external_id WHERE scheme='letterboxd_slug' AND value=? AND film_id>? ORDER BY film_id LIMIT ?",[translation.slug,after,limit+1],'probeStatements');
  const owners=rows.map(row=>row.film_id);
  const shown=owners.slice(0,limit);
  for(const filmId of shown){hits.add(filmId);items.push({kind:'identity',tier:0,requested:{form:'letterboxd_slug',input:translation.slug},verdict:'unverified',http:409,reason:'untrusted_slug_claim',filmId});}
  if(!shown.length&&!ctx.cursor)items.push({kind:'identity',tier:0,requested:{form:'letterboxd_slug',input:translation.slug},verdict:'absent',http:404,reason:'no_slug_claim'});
  if(owners.length>limit)ctx.identityNext={ph:0,k:alpha?['',shown[shown.length-1]]:[shown[shown.length-1],0]};
 }
 return {items,hits};
}

// ---- hydration ---------------------------------------------------------------------------------------------------------------------
const KIND_OF=mask=>mask&1?'title':mask&2?'original':'alias';
const KINDS_OF=mask=>[mask&1?'title':null,mask&2?'original':null,mask&4?'alias':null].filter(Boolean);

async function hydrate(ctx,found){
 const ids=[...new Set(found.map(item=>item.filmId))];
 const info=new Map(),removed=new Set();
 for(const group of chunks(ids)){
  const marks=placeholders(group);
  const [films,aliases,meta,watch,redirects]=await reads(ctx,[
   // `deps.removal:false` is a measurement harness whose database holds only the search tables: its statement stays the plain one.
   {sql:`SELECT id,original_title${ctx.deps.removal===false?'':','+notRemoved('film.id')+' AS live'} FROM film WHERE id IN (${marks})`,params:group},
   {sql:`SELECT film_id,value FROM film_alias WHERE film_id IN (${marks})`,params:group},
   {sql:`SELECT film_id,year,poster FROM film_metadata WHERE film_id IN (${marks})`,params:group},
   {sql:`SELECT film_id FROM watchlist_film WHERE film_id IN (${marks})`,params:group},
   {sql:`SELECT from_id FROM film_redirect WHERE from_id IN (${marks})`,params:group},
  ],'hydrationStatements');
  const redirected=new Set(redirects.map(row=>row.from_id)),inWatch=new Set(watch.map(row=>row.film_id));
  const byAlias=new Map(),byMeta=new Map(meta.map(row=>[row.film_id,row]));
  for(const row of aliases){if(!byAlias.has(row.film_id))byAlias.set(row.film_id,[]);byAlias.get(row.film_id).push(row.value);}
  // ADR 0311: a removed Film is dropped where its row is read, so no read is added.
  for(const row of films)if(row.live!==undefined&&Number(row.live)===0)removed.add(row.id);else if(!redirected.has(row.id))info.set(row.id,{originalTitle:row.original_title??null,aliases:byAlias.get(row.id)||[],year:byMeta.get(row.id)?.year??null,poster:byMeta.get(row.id)?.poster??null,inWatchlist:inWatch.has(row.id)});
 }
 const live=[...info.keys()];
 let titles=new Map(),resolverVersion=null;
 if(live.length){
  const titleReader=ctx.deps.displayTitles||(list=>canonicalDisplayTitles(ctx.env,list,ctx.servedGate));
  let answer;
  try{answer=await titleReader(live);}catch{throw unavailable('film_search_title_unavailable');}
  titles=answer?.titles instanceof Map?answer.titles:new Map(Object.entries(answer?.titles||{}));
  resolverVersion=answer?.resolverVersion??null;
 }
 ctx.resolverVersion=resolverVersion;
 return {info,titles,removed};
}

function titleOf(entry,original){
 if(entry&&entry.tier==='owner_conflict')return {state:'title_conflict',title:null,fallback:null,conflict:{candidates:(entry.ownerConflict||[]).map(item=>({value:item.value}))}};
 if(entry&&typeof entry.value==='string'&&entry.value)return {state:'resolved',title:{value:entry.value,tier:entry.tier,source:entry.source??null},fallback:null,conflict:null};
 return {state:'title_missing',title:null,fallback:original?{value:original,label:'original_title'}:null,conflict:null};
}

function listItem(ctx,found,info,titles){
 const film=info.get(found.filmId);
 if(!film){ctx.indexLag+=1;return null;}
 const display=titleOf(titles.get(found.filmId),film.originalTitle);
 const item={kind:found.kind||'film',filmId:found.filmId,title:display.title,titleState:display.state,originalTitle:film.originalTitle,year:film.year,poster:film.poster,
  permalink:typeof ctx.deps.permalink==='function'?ctx.deps.permalink(found.filmId)??null:null,inWatchlist:film.inWatchlist,facets:ctx.capabilities.facets};
 if(found.availability)item.availability=publicAvailability(found.availability);
 if(display.fallback)item.titleFallback=display.fallback;
 if(display.conflict)item.titleConflict=display.conflict;
 if(found.name){
  const current=new Set(normalizeNames([display.title?.value,film.originalTitle,...film.aliases]));
  const stale=!current.has(found.name.text);
  item.matched={kind:KIND_OF(found.name.mask),kinds:KINDS_OF(found.name.mask),term:found.name.text,tier:found.tier};
  if(stale){item.matchedStale=true;ctx.indexLag+=1;}
 }
 return item;
}
const normalizeNames=values=>values.filter(value=>typeof value==='string').map(value=>normalizeFilmSearchText(value)).filter(Boolean);

// ---- search ------------------------------------------------------------------------------------------------------------------------
async function authorityGate(ctx,close=false){
 const read=ctx.deps.authority||(()=>close?readServedMarker(ctx.env):readAuthority(ctx.env));
 let gate;
 try{gate=await read();}catch(error){throw unavailable(error?.code==='film_person_held'?'film_person_held':'film_person_unavailable');}
 if(gate?.state==='held')throw unavailable('film_person_held');
 if(!gate||gate.state!=='open')throw unavailable('film_person_unavailable');
 return gate;
}

export async function searchFilms(env,input,deps={}){
 let request=input&&Object.hasOwn(input,'mode')&&Object.hasOwn(input,'filters')&&Object.hasOwn(input,'translation')?input:parseFilmSearchRequest(input,{availability:Boolean(deps.availability)});
 const ctx=context(env,request,deps);
 // AIR-1035: before migration 0096 the recent order is the alphabetical one.
 if(request.sort==='recent'&&!(await personalUpdatedPresent(ctx.db)))ctx.request=request={...request,sort:'alphabetical'};
 ctx.capabilities=deps.availability?WITH_AVAILABILITY:{sorts:FILM_SEARCH_SORTS,filters:FILM_SEARCH_FILTERS,facets:FACETS};
 // An identity lookup has no order and no filter to apply.
 const usesAvailability=Boolean(deps.availability)&&request.mode!=='identity'&&(request.sort==='availability'||['available','soon','showing'].some(param=>Object.hasOwn(request.filters,param)));
 const cursorSort=request.sort==='relevance'||request.sort==='recent'||(request.sort==='availability'&&usesAvailability)?request.sort:'alphabetical';
 const started=ctx.now();
 const digest=queryDigest(request);
 let cursor=null;
 if(request.cursor!==null){
  cursor=decodeFilmSearchCursor(request.cursor,{availability:Boolean(deps.availability)});
  if(cursor.qd!==digest||cursor.s!==cursorSort||cursor.d!==request.direction)throw bad('cursor_mismatch','query_digest');
  if(Object.hasOwn(cursor,'a')!==usesAvailability)throw bad('invalid_cursor','shape');
 }
 ctx.cursor=cursor;
 await schemaVerdict(ctx);
 const gate=await authorityGate(ctx);
 ctx.servedGate=ctx.deps.authority?null:gate;
 if(cursor&&cursor.g!==(gate.generation??null))throw new FilmSearchError(409,'stale_cursor','authority_moved');
 const base={contract:FILM_SEARCH_CONTRACT,total:'unknown',capabilities:{sorts:ctx.capabilities.sorts,filters:ctx.capabilities.filters}};
 const refusal=(refused,capabilities=base.capabilities)=>({http:200,body:{...base,capabilities,items:[],unavailable:refused,workBound:false,indexLag:0,work:finish(ctx,started,{plan:'refused'})}});
 if(request.refused.length)return refusal(request.refused);
 // The availability domain has its own schema, marker and generation: what it cannot answer refuses its facet with the typed reason and leaves every other search as it is.
 const refuseAvailability=error=>{
  if(error?.code!=='availability_unavailable')throw error;
  const facet={capability:'unavailable',reason:error.reason};
  return refusal([...(request.sort==='availability'?[{kind:'sort',facet:'availability',...facet}]:[]),...(['available','soon','showing'].some(param=>Object.hasOwn(request.filters,param))?[{kind:'filter',facet:'availability',...facet}]:[])],{sorts:FILM_SEARCH_SORTS,filters:FILM_SEARCH_FILTERS});
 };
 // An identity lookup applies no filter.
 if(personalFilters(request.filters)&&request.mode!=='identity'){
  try{await openPersonal(ctx);}catch(error){
   if(!(error instanceof PersonalUnavailable))throw error;
   return refusal(['watched','rated'].map(facet=>({kind:'filter',facet,capability:'unavailable',reason:'personal_unavailable'})),{sorts:ctx.capabilities.sorts,filters:{...ctx.capabilities.filters,watched:'unavailable',rated:'unavailable'}});
  }
 }
 if(request.filters.rare&&request.mode!=='identity'){
  const rare=ctx.deps.rarity?await ctx.deps.rarity(env,{nowMs:ctx.now()}):{available:false,reason:'rarity_unloaded'};
  if(!rare.available)return refusal([{kind:'filter',facet:'rare',capability:'unavailable',reason:rare.reason}]);
  ctx.rare=rare.where;
 }
 if(request.filters.countries&&request.mode!=='identity'){
  try{await openCountries(ctx);}catch(error){
   if(!(error instanceof CountriesUnavailable))throw error;
   return refusal([{kind:'filter',facet:'country',capability:'unavailable',reason:'countries_unavailable'}],{sorts:ctx.capabilities.sorts,filters:{...ctx.capabilities.filters,country:'unavailable'}});
  }
 }
 if(request.filters.anticipated!=null&&request.mode!=='identity'){
  try{await openAnticipation(ctx);}catch(error){
   if(!(error instanceof AnticipationUnavailable))throw error;
   return refusal([{kind:'filter',facet:'anticipated',capability:'unavailable',reason:'anticipation_unavailable'}],{sorts:ctx.capabilities.sorts,filters:{...ctx.capabilities.filters,anticipated:'unavailable'}});
  }
 }
 if(request.filters.started!=null&&request.mode!=='identity'){
  try{await openStarted(ctx);}catch(error){
   if(!(error instanceof StartedUnavailable))throw error;
   return refusal([{kind:'filter',facet:'started',capability:'unavailable',reason:'started_unavailable'}]);
  }
 }
 // One window read per request (AIR-856): where the availability read is made anyway, the archive is its `available` Films, the same state `readProgrammeSet` marks, at the same instant.
 const oneRead=usesAvailability&&request.filters.archive!=null&&Boolean(deps.programme);
 if(request.filters.archive!=null&&request.mode!=='identity'&&!oneRead){
  try{await openArchive(ctx);}catch(error){
   if(!(error instanceof ProgrammeUnavailable))throw error;
   return refusal([{kind:'filter',facet:'archive',capability:'unavailable',reason:'programme_unavailable'}]);
  }
 }
 if(usesAvailability){
  try{ctx.availability=await deps.availability(env,{nowMs:ctx.now(),binding:cursor?.a??null});}
  catch(error){
   if(oneRead&&error?.code==='availability_unavailable')return refusal([{kind:'filter',facet:'archive',capability:'unavailable',reason:'programme_unavailable'}]);
   return refuseAvailability(error);
  }
  if(ctx.availability.stale)throw new FilmSearchError(409,'stale_cursor','published_generation_moved');
  if(oneRead){
   ctx.programmeState=ctx.availability.stats.status==='ok'?'complete':'incomplete';
   ctx.archive=new Set([...ctx.availability.films.values()].filter(film=>film.availability.state==='available').map(film=>film.filmId));
  }
 }
 ctx.excluded=new Set(cursor?cursor.x?[cursor.x]:[]:[]);
 let identity={items:[],hits:new Set()};
 if((!cursor||request.mode==='identity')&&request.mode!=='browse'&&(request.translation.ids.length||request.translation.slug!==null)){
  identity=await identityItems(ctx);
  for(const id of identity.hits)ctx.excluded.add(id);
 }
 let traversal={emitted:[],next:null,workBound:false};
 let plan='none';
 if(request.mode!=='identity'){
  if(request.sort!=='relevance')await openMembers(ctx);
  if(ctx.availability&&request.sort==='availability'){const sorted=await availabilitySort(ctx);plan=sorted.plan;traversal=await walk(ctx,sorted.spec);}
  else if(request.sort==='relevance'){plan='relevance';traversal=await walk(ctx,RELEVANCE_SPEC);}
  else if(request.sort==='recent'){
   const personal=!ctx.members&&personalSource(request.filters),source=!personal&&await setSource(ctx),done=source&&await recentSet(ctx,source);
   if(done){plan='set:'+source.kind;traversal=done;}
   else{
    // A filter too wide for the set plan drives the unchanged Films, as in the alphabetical order.
    ctx.recentDriver=personal||programmeSource(ctx);
    plan='walk:recent';traversal=await walk(ctx,RECENT_SPEC);
   }
  }
  else if(!ctx.members&&personalSource(request.filters)){plan='personal';traversal=await walk(ctx,filmsSpec(personalSource(request.filters)));}
  else{
   const source=await setSource(ctx);
   let done=null;
   if(source){done=await setPlan(ctx,source);if(done){plan='set:'+source.kind;traversal=done;}}
   const driven=!done&&programmeSource(ctx);
   if(driven){plan=ctx.members.kind;traversal=await walk(ctx,filmsSpec(driven));}
   else if(!done){plan='walk';traversal=await walk(ctx,ALPHA_SPEC);}
  }
 }
 const foundAll=[...identity.items.filter(item=>item.filmId).map(item=>({filmId:item.filmId,kind:'identity',name:null,tier:null})),...traversal.emitted];
 // ADR 0311: the removed Films are dropped at hydration, so a page may be short, as with any row the catalogue no longer answers.
 const {info,titles,removed}=foundAll.length?await hydrate(ctx,foundAll):{info:new Map(),titles:new Map(),removed:new Set()};
 const items=[];
 for(const entry of identity.items){
  // A removed Film answers its own id like an unknown one and is no owner of a slug claim.
  if(entry.filmId&&removed.has(entry.filmId)){
   if(entry.requested.form!=='letterboxd_slug')items.push({kind:'identity',tier:0,requested:entry.requested,...publicVerdict({verdict:'absent',reason:null,http:404})});
   continue;
  }
  if(!entry.filmId){items.push(entry);continue;}
  const film=listItem(ctx,{filmId:entry.filmId,kind:'film'},info,titles);
  if(film)items.push({...entry,film});
  else items.push({kind:'identity',tier:0,requested:entry.requested,verdict:'unavailable',http:503,reason:'film_not_readable'});
 }
 for(const found of traversal.emitted){if(removed.has(found.filmId))continue;const film=listItem(ctx,ctx.availability?{...found,availability:ctx.availability.of(found.filmId)}:found,info,titles);if(film)items.push(film);}
 const again=await authorityGate(ctx,true);
 if((again.generation??null)!==(gate.generation??null))throw unavailable('film_person_generation_moved');
 const body={...base,items};
 if(ctx.identityNext&&request.mode==='identity')traversal={...traversal,next:ctx.identityNext};
 if(traversal.next){
  const x=request.mode==='identity'?null:identity.hits.size===1?[...identity.hits][0]:cursor?.x??null;
  body.next=encodeFilmSearchCursor({v:1,s:cursorSort,d:request.direction,ph:traversal.next.ph,k:traversal.next.k,dr:request.sort==='relevance'&&traversal.next.ph===2?(ctx.driver||cursor?.dr||null):null,qd:digest,x,g:gate.generation??null,...(ctx.availability?{a:ctx.availability.binding}:{})});
 }
 body.workBound=traversal.workBound;
 if(ctx.programmeState)body.programme={state:ctx.programmeState};
 body.indexLag=ctx.indexLag;
 if(ctx.resolverVersion!=null)body.titleResolver={version:ctx.resolverVersion};
 body.work=finish(ctx,started,{plan,empty:items.filter(item=>item.kind!=='identity').length===0&&Boolean(traversal.next)});
 return {http:200,body};
}

function finish(ctx,started,extra){
 return {...ctx.stats,workBound:ctx.workBound,setMax:ctx.setMax,selectivity:ctx.selectivity,latencyMs:Math.max(0,ctx.now()-started),...(ctx.availability?{availability:{asOf:ctx.availability.asOf,...ctx.availability.stats}}:{}),...extra};
}

// The route contract: `{http, body}` for a request, with the typed envelope errors of decision 4 (400 invalid request, 409 stale_cursor, 503 the search as a whole cannot run).
// Nothing registers it: no route imports it before S6/S7 and the activation gate of decision 8.
export async function filmSearchResponse(env,input,deps={}){
 try{return await searchFilms(env,input,deps);}
 catch(error){
  if(error instanceof FilmSearchError)return {http:error.http,body:{contract:FILM_SEARCH_CONTRACT,error:{code:error.code,reason:error.reason}}};
  return {http:503,body:{contract:FILM_SEARCH_CONTRACT,error:{code:'unavailable',reason:'film_search_unavailable'}}};
 }
}
