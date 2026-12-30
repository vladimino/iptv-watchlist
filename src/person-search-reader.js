// AIR-982 S4 (ADR 0270 decisions 1, 2, 4, 5 and 9, Accepted): the shared Person search reader `person-search/1`. A pure request/response contract over the Person-owned derived term index
// Index bounds (ADR 0270 decision 3): a name is indexed cut at 120 code points and at most the first 20 distinct words of a name are `token` rows. The reader verifies every tier against the FULL stored
// name (S7 authority); a query longer than the cut looks up the cut of the query. A word after the 20th is found only through its trigrams (tokens of three or more characters); a token shorter than three
// characters past word 20 matches nothing. A substring match lying wholly after character 120 has no gram row and is found only if a gram of the query lies before the cut.
// (reached ONLY through the seam of src/person-search-index-access.js) and the canonical Person tables of migration 0058. Admin consumes it through GET /api/admin/person-search; no catalog route
// and no public Person page is added (ADR 0270 decision 8).
//
// It mirrors the Film reader (src/film-search-reader.js, ADR 0243) and adapts its traversal; the Film reader is NOT edited, so no Film behaviour can move (the Film tests stay the regression proof).
//  - READ ONLY. SELECTs only: no write, no repair, no retry, no provider lookup, no model call, no R2 and no programme-snapshot read (ADR 0107). The route that wraps it is owner-Access protected.
//  - REQUEST. `q` at most 200 characters and 8 normalized tokens (typed 400 `query_too_long`, `query_too_many_tokens`), `limit` 1..50 (default 25), opaque `cursor`, sort `relevance` (default for a
//    name query) or `alphabetical` (default for browse), `direction` asc|desc (relevance is asc only). Unknown parameters are ignored and never reach SQL or the cursor.
//  - TYPED INPUT (pure, before any read; ADR 0270 decision 4): `person:<opaque>` (a canonical id, or a role-neutral / legacy roleId such as `person:actor/<n>`: a record id, resolved to the Person that holds
//    that record), `tmdb_person:<n>` / `tmdb_person_<n>`, `letterboxd_person:<code>`, `wikidata:<Q..>` are id or key candidates answered by typed verdict items (`resolved`, `redirected`, `ambiguous`, `unknown`,
//    `unavailable`); one failing verdict never fails other items, an ambiguous key names no competing id. Any other text is a name query only. Id, key and roleId lookups use `person_record`,
//    `person_redirect` and the S7 reader, NEVER the term index: they keep working while the index is unbuilt.
//  - MATCHING is the Film fold and name semantics (src/domain/film-search.js, ADR 0243 decision 2 owns it): every token inside ONE name; three or more characters are a substring verified against the full
//    normalized name read from the `name` row, one or two characters a word prefix. Tiers: 1 whole name equals the query, 2 name starts with it, 3 token match. ONE RESULT PER `person.id` (role-neutral:
//    an actor record and a director record of one human are one result).
//  - ORDER AND COMPLETENESS, CONTINUATION, CURSOR: as the Film reader (three relevance phases, each a keyset range of one index; alphabetical is the sort rows by (sort_key, person_id), by a keyset walk or by a
//    complete bounded candidate set; a request visits at most `workBound` raw driver rows; `next` is absent only when the driver has no row after it; a live keyset, not a snapshot). The cursor binds sort, direction,
//    phase, position, the text driver, the query digest and the Person authority generation: malformed 400 `invalid_cursor`, another query 400 `cursor_mismatch`, a moved authority 409 `stale_cursor`.
//  - ITEM. The Person id, the S7 display name (`preferredName`: value, status, tier; a missing name shows the original-alphabet name with an explicit label; a same-tier conflict stays typed and nothing is elected),
//    roles, matched kind, `indexed: complete|partial`. A matched term that is not among the Person's CURRENT names (every stored
//    name fact, accepted or not, as the index builder takes them) is `matchedStale: true` and counted in `indexLag`, never dropped. A Person that holds no
//    record or is a redirect source is never its own result (an index lag, counted in `indexLag` and
//    in `indexDropped`, the rows not shown).
//  - FAIL CLOSED, TYPED STATES. Person schema absent/invalid, a held marker, a legacy authority mode (when the caller requires canonical, as Admin does) or a failing statement are typed 503 `unavailable` with a
//    reason; an unbuilt term index answers 503 `{state:'unavailable', reason:'person_search_index_unbuilt'}` for a name or browse query and still answers id/key/roleId queries. There is NO programme fallback.
//  - CONSUMERS. The user catalog (src/person-catalog-reader.js, ADR 0271) uses this same search with a few in-code options of `deps` (never request input): `accept(ctx, ids)` keeps only the candidates that pass its
//    filters, INSIDE the traversal and the work bound; `namedOnly` stops the alphabetical walk before the unnamed Persons; `scope` joins the query digest, so a cursor belongs to one filter set. Admin passes none.
import {isPersonId} from './domain/person-id-rule.js';
import {normalizeFilmSearchText,parseFilmSearchQuery,filmSearchNameTier,filmSearchBestMatch,FILM_SEARCH_SUBSTRING_MIN} from './domain/film-search.js';
import {personSearchNames,PERSON_SEARCH_SOURCE,PERSON_SEARCH_MAX_NAME_LENGTH,truncateName} from './domain/person-search-names.js';
import {database,many} from './film-person-authority.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {readFemalePersons,readPersonGate,resolvePersonByKey} from './canonical-person-reader.js';
import {resolvePersonId,validKey} from './canonical-person-key.js';
import {declaredLanguage} from './localization-sources.js';
import {nameFactOf,originalName,preferredName,ROLES} from './domain/canonical-person-read-model.js';
import {PersonSearchIndex,readyVerdict,NAMED_PERSONS_RELATION,READY_SQL,NO_SUCH_SCHEMA} from './person-search-index-access.js';

// The named Persons as a relation (person_id, sort_key), for the catalog's own filters and orders: a consumer never names an index table.
export const NAMED_PERSONS_SQL=NAMED_PERSONS_RELATION;
export const PERSON_SEARCH_CONTRACT='person-search/1';
export const PERSON_SEARCH_QUERY_MAX_CHARS=200;
export const PERSON_SEARCH_LIMIT_DEFAULT=25;
export const PERSON_SEARCH_LIMIT_MAX=50;
// Provisional engineering defaults, as for Film (ADR 0243 decision 4): `workBound` limits the raw driver rows of ONE request, `setMax` only the plan that sorts a complete candidate set in memory.
export const PERSON_SEARCH_WORK_BOUND=200;
export const PERSON_SEARCH_SET_MAX=500;
// Rows one hydration statement may return for a page of Persons (names, facts and aliases of the page); reaching it is a typed `person_search_hydration_budget`, never a silent cut.
export const PERSON_SEARCH_HYDRATION_ROWS=4000;
export const PERSON_SEARCH_SORTS=Object.freeze({relevance:'available',alphabetical:'available'});
// The lookups that need no term index (the UI shows them beside the typed `person_search_index_unbuilt`).
export const PERSON_SEARCH_UNAFFECTED=Object.freeze(['id','key','roleId','detail','filmography']);
const CHUNK=80;
const SELECTIVITY_TRIGRAMS=8;

export class PersonSearchError extends Error{
 constructor(http,code,reason=null){super(code);this.http=http;this.code=code;this.reason=reason;}
}
const bad=(code,reason)=>new PersonSearchError(400,code,reason);
const unavailable=reason=>new PersonSearchError(503,'unavailable',reason);

// SQLite BINARY order is the order of code points (see the Film reader).
export function comparePersonSearchText(a,b){
 const left=Array.from(String(a)),right=Array.from(String(b));
 for(let i=0;i<Math.min(left.length,right.length);i++){const diff=left[i].codePointAt(0)-right[i].codePointAt(0);if(diff)return diff;}
 return left.length-right.length;
}
const cmp=comparePersonSearchText;
const charCount=text=>{let n=0;for(const _ of text)n++;return n;};
const clamp=(value,low)=>Math.max(low,value);

// ---- typed input (pure) ------------------------------------------------------------------------------------------------------------
const TMDB_PERSON=/^tmdb_person[_:]([1-9]\d{0,11})$/i;
const LB_PERSON=/^letterboxd_person[_:]([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/i;
const WIKIDATA=/^wikidata[_:](Q[1-9]\d{0,11})$/i;
// {ids: [{form, input, scheme?, value?}], title}. A typed id or key is never also a name query; any other text is a name query only.
export function translatePersonSearchInput(raw){
 const text=typeof raw==='string'?raw.trim():'';
 const none={ids:[],title:true};
 if(!text)return none;
 let m=TMDB_PERSON.exec(text);
 if(m)return {ids:[{form:'tmdb_person',input:'tmdb_person:'+m[1],scheme:'tmdb_person',value:m[1]}],title:false};
 m=LB_PERSON.exec(text);
 if(m&&validKey('letterboxd_person',m[1]))return {ids:[{form:'letterboxd_person',input:'letterboxd_person:'+m[1],scheme:'letterboxd_person',value:m[1]}],title:false};
 m=WIKIDATA.exec(text);
 if(m)return {ids:[{form:'wikidata',input:'wikidata:'+m[1].toUpperCase(),scheme:'wikidata',value:m[1].toUpperCase()}],title:false};
 if(isPersonId(text))return {ids:[{form:'person_id',input:text}],title:false};
 return none;
}

// ---- request -----------------------------------------------------------------------------------------------------------------------
const intIn=(value,low,high,code)=>{
 if(typeof value==='number'&&Number.isInteger(value)&&value>=low&&value<=high)return value;
 if(typeof value==='string'&&/^-?\d{1,9}$/.test(value)){const n=Number(value);if(n>=low&&n<=high)return n;}
 throw bad('invalid_request',code);
};
export function parsePersonSearchRequest(input={}){
 const source=typeof input?.entries==='function'&&typeof input.get==='function'?Object.fromEntries(input.entries()):input||{};
 const rawQuery=source.q==null?'':source.q;
 if(typeof rawQuery!=='string')throw bad('invalid_request','invalid_query');
 if(charCount(rawQuery)>PERSON_SEARCH_QUERY_MAX_CHARS)throw bad('invalid_request','query_too_long');
 const translation=translatePersonSearchInput(rawQuery);
 const parsed=parseFilmSearchQuery(rawQuery);
 const text=translation.title&&parsed.tokens.length>0;
 if(text&&parsed.truncated)throw bad('invalid_request','query_too_many_tokens');
 const limit=source.limit==null||source.limit===''?PERSON_SEARCH_LIMIT_DEFAULT:intIn(source.limit,1,PERSON_SEARCH_LIMIT_MAX,'invalid_limit');
 const identityOnly=!translation.title&&translation.ids.length>0;
 const sort=source.sort==null||source.sort===''?(text?'relevance':'alphabetical'):String(source.sort);
 if(!Object.hasOwn(PERSON_SEARCH_SORTS,sort))throw bad('invalid_request','invalid_sort');
 const direction=source.direction==null||source.direction===''?'asc':String(source.direction);
 if(direction!=='asc'&&direction!=='desc')throw bad('invalid_request','invalid_direction');
 if(sort==='relevance'&&!text&&!identityOnly)throw bad('invalid_request','sort_requires_query');
 if(sort==='relevance'&&direction==='desc')throw bad('invalid_request','direction_not_supported');
 const cursor=source.cursor==null||source.cursor===''?null:String(source.cursor);
 if(cursor!==null&&cursor.length>2000)throw bad('invalid_cursor','too_long');
 return {q:rawQuery,normalized:parsed.normalized,tokens:text?parsed.tokens:[],translation,mode:identityOnly?'identity':text?'text':'browse',limit,sort,direction,cursor};
}

// ---- cursor ------------------------------------------------------------------------------------------------------------------------
function fnv(text){
 let h=0xcbf29ce484222325n;
 for(const byte of new TextEncoder().encode(text)){h^=BigInt(byte);h=(h*0x100000001b3n)&0xffffffffffffffffn;}
 return h.toString(16).padStart(16,'0');
}
const b64=text=>{const bytes=new TextEncoder().encode(text);let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte);return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');};
const unb64=text=>{const padded=text.replace(/-/g,'+').replace(/_/g,'/');const binary=atob(padded+'==='.slice((padded.length+3)%4));return new TextDecoder().decode(Uint8Array.from(binary,char=>char.charCodeAt(0)));};
export function personQueryDigest(request,scope=null){
 return fnv(JSON.stringify([request.mode,request.tokens.join(' '),request.translation.ids.map(entry=>entry.input),request.sort,request.direction,...(scope===null?[]:[scope])]));
}
export function encodePersonSearchCursor(payload){
 const json=JSON.stringify(payload);
 return b64(json)+'.'+fnv(json);
}
const SHAPES={
 'relevance:0':['s','n'],'relevance:1':['s','s','n'],'relevance:2:gram':['s','n'],'relevance:2:token':['s','s','n'],
 'alphabetical:0':['s','s'],'alphabetical:1':['s'],
};
// The envelope alone (encoding and checksum); the caller checks the payload it expects.
export function openPersonSearchCursor(cursor){
 try{
  const at=cursor.lastIndexOf('.');
  if(at<1)throw new Error('shape');
  const json=unb64(cursor.slice(0,at));
  if(fnv(json)!==cursor.slice(at+1))throw new Error('checksum');
  return JSON.parse(json);
 }catch{throw bad('invalid_cursor','malformed');}
}
export function decodePersonSearchCursor(cursor){
 const payload=openPersonSearchCursor(cursor);
 const keys=['v','s','d','ph','k','dr','qd','g'];
 const ok=payload&&typeof payload==='object'&&!Array.isArray(payload)&&Object.keys(payload).length===keys.length&&keys.every(key=>Object.hasOwn(payload,key))
  &&payload.v===1&&(payload.s==='relevance'||payload.s==='alphabetical')&&(payload.d==='asc'||payload.d==='desc')
  &&Number.isInteger(payload.ph)&&payload.ph>=0&&payload.ph<=(payload.s==='relevance'?2:1)
  &&typeof payload.qd==='string'&&/^[0-9a-f]{16}$/.test(payload.qd)&&(payload.g===null||Number.isInteger(payload.g));
 if(!ok)throw bad('invalid_cursor','shape');
 const dr=payload.dr;
 if(dr!==null){
  if(payload.s!=='relevance'||payload.ph!==2||typeof dr!=='object'||Array.isArray(dr)||Object.keys(dr).length!==2||(dr.t!=='gram'&&dr.t!=='token')||typeof dr.term!=='string'||!dr.term)throw bad('invalid_cursor','driver');
 }
 if(payload.k!==null){
  const shape=SHAPES[payload.s+':'+payload.ph+(payload.s==='relevance'&&payload.ph===2?':'+(dr?.t||'gram'):'')];
  if(!Array.isArray(payload.k)||!shape||payload.k.length!==shape.length||!payload.k.every((value,i)=>shape[i]==='s'?typeof value==='string':Number.isInteger(value)&&value>=0))throw bad('invalid_cursor','position');
 }
 return payload;
}

// The failed D1 call stays on the refusal as `cause`, so a log can name its class; the answer does not carry it.
const unreadable=cause=>Object.assign(unavailable('person_search_unavailable'),{cause});

// ---- storage ---------------------------------------------------------------------------------------------------------------------
function sessionOf(env,deps){
 const db=deps.db??database(env);
 if(!db)throw unavailable('person_search_no_database');
 if(typeof db.withSession!=='function')return db;
 try{return db.withSession('first-primary');}catch(error){throw unreadable(error);}
}
const placeholders=list=>list.map(()=>'?').join(',');
const chunks=(list,size=CHUNK)=>{const out=[];for(let i=0;i<list.length;i+=size)out.push(list.slice(i,i+size));return out;};

export function personSearchContext(env,request,deps={}){
 const options=deps.options||{};
 const stats={statements:0,roundTrips:0,rowsRead:0,driverRows:0,probeStatements:0,hydrationStatements:0,selectivityStatements:0,schemaStatements:0,identityResolved:0};
 return {env,request,deps,db:sessionOf(env,deps),stats,now:deps.now||(()=>Date.now()),
  workBound:clamp(Number.isInteger(options.workBound)?options.workBound:PERSON_SEARCH_WORK_BOUND,1),
  setMax:clamp(Number.isInteger(options.setMax)?options.setMax:PERSON_SEARCH_SET_MAX,1),
  spent:0,plan:null,driver:null,selectivity:null,indexLag:0,indexDropped:0,fullNames:new Map()};
}
// One round trip for a list of read statements ({sql, params}); a failing statement fails the request closed.
export async function personSearchReads(ctx,statements,bucket){
 if(!statements.length)return [];
 let results;
 try{
  results=await removalAware(async text=>{
   const prepared=statements.map(({sql,params})=>ctx.db.prepare(text(sql)).bind(...params));
   return prepared.length===1?[await prepared[0].all()]:ctx.db.batch(prepared);
  });
 }catch(error){throw unreadable(error);}
 if(!Array.isArray(results)||results.length!==statements.length)throw unavailable('person_search_unavailable');
 ctx.stats.roundTrips+=1;
 ctx.stats.statements+=statements.length;
 ctx.stats[bucket]+=statements.length;
 return results.map(result=>{
  if(!result||result.success===false||result.error||!Array.isArray(result.results))throw unavailable('person_search_unavailable');
  ctx.stats.rowsRead+=result.results.length;
  return result.results;
 });
}
const read=async(ctx,statement,bucket)=>(await personSearchReads(ctx,[statement],bucket))[0];
// A seam statement with a `row` mapper: the rows come back as {pos, personId, ...}.
const readRows=async(ctx,statement,bucket='probeStatements')=>(await read(ctx,statement,bucket)).map(statement.row);

// Typed refusal of the whole search (the readiness of the derived index): `unbuilt` is NOT a fault, it is the state the owner sees until the activation gate.
export async function personSearchIndexVerdict(ctx){
 try{
  const result=await ctx.db.prepare(READY_SQL).bind().all();
  ctx.stats.roundTrips+=1;ctx.stats.statements+=1;ctx.stats.schemaStatements+=1;
  if(!result||result.success===false||result.error||!Array.isArray(result.results))throw unavailable('person_search_unavailable');
  ctx.stats.rowsRead+=result.results.length;
  return readyVerdict(result.results[0]);
 }catch(error){
  if(error instanceof PersonSearchError)throw error;
  if(NO_SUCH_SCHEMA.test(String(error?.message||error?.cause?.message||error)))return {state:'unbuilt',reason:'person_search_index_unbuilt',detail:'schema_absent'};
  throw unreadable(error);
 }
}

// ---- drivers -----------------------------------------------------------------------------------------------------------------------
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
 const counts=await personSearchReads(ctx,candidates.map(term=>PersonSearchIndex.gramCount(term,cap)),'selectivityStatements');
 const measured=candidates.map((term,i)=>({term,count:Number(counts[i][0]?.n)||0}));
 // A gram with no rows is not evidence of an empty answer: it can lie past the 120-character cut of a long name, where no gram row exists. The driver is the most selective gram that HAS rows;
 // only when none has, the first gram (the one a match that starts before the cut always indexes).
 let best=measured[0];
 for(const item of measured)if(item.count>0&&(best.count===0||item.count<best.count))best=item;
 ctx.driver={t:'gram',term:best.term};
 ctx.selectivity={driver:'gram',cap,candidates:measured};
 return ctx.driver;
}

// The index holds a name cut at NAME_CUT code points (trailing space removed), the verification reads the FULL stored name (ADR 0270 decision 3). A query longer than the cut looks up the
// cut of the query: the rows of every name that shares those first characters, inclusive, and the full-name check decides the tier.
const NAME_CUT=PERSON_SEARCH_MAX_NAME_LENGTH;
const TOKEN_CAP=20;
const cutTerm=text=>truncateName(text).trimEnd();
async function fetchRelevance(ctx,ph,pos,n){
 const q=ctx.request.normalized;
 const long=charCount(q)>NAME_CUT;
 const key=long?cutTerm(q):q;
 if(ph===0)return readRows(ctx,PersonSearchIndex.exact(key,pos,n));
 if(ph===1)return readRows(ctx,PersonSearchIndex.prefix(key,pos,n,long));
 const driver=await textDriver(ctx);
 return readRows(ctx,driver.t==='gram'?PersonSearchIndex.gram(driver.term,pos,n):PersonSearchIndex.token(driver.term,pos,n));
}
async function fetchSort(ctx,ph,pos,n){
 const desc=ctx.request.direction==='desc';
 return readRows(ctx,ph===0?PersonSearchIndex.sortNamed(desc,pos,n):PersonSearchIndex.sortUnnamed(desc,pos,n));
}

// ---- per-candidate probes ----------------------------------------------------------------------------------------------------------
async function probe(ctx,personIds,{names=false,sort=false}={}){
 const ids=[...new Set(personIds)];
 const out={names:new Map(),sort:new Map()};
 for(const group of chunks(ids)){
  const statements=[],kinds=[];
  if(names){statements.push(PersonSearchIndex.namesOf(group));kinds.push('names');}
  if(sort){statements.push(PersonSearchIndex.sortOf(group));kinds.push('sort');}
  if(!statements.length)continue;
  const results=await personSearchReads(ctx,statements,'probeStatements');
  results.forEach((rows,i)=>{
   for(const row of rows){
    if(kinds[i]==='names'){if(!out.names.has(row.person_id))out.names.set(row.person_id,[]);out.names.get(row.person_id).push({nameId:Number(row.name_id),text:row.term,mask:Number(row.src_mask)});}
    else out.sort.set(row.person_id,{sortKey:row.sort_key,unnamed:Number(row.unnamed),partial:Number(row.partial)});
   }
  });
 }
 await verifyCapped(ctx,out.names);
 return out;
}
// A name at the cut is checked against the full stored name: the full distinct names of the Person (S7 authority) whose cut is that indexed text. Several full names can share one cut; each
// becomes a candidate of the same name_id and the decisions take the best tier among them.
async function verifyCapped(ctx,namesByPerson){
 const capped=[...namesByPerson].filter(([,names])=>names.some(name=>charCount(name.text)>=NAME_CUT-1)).map(([id])=>id);
 if(!capped.length)return;
 const missing=capped.filter(id=>!ctx.fullNames.has(id));
 if(missing.length){
  const cards=await hydratePersonCards(ctx,missing);
  for(const id of missing)ctx.fullNames.set(id,cards.get(id)?.full||[]);
 }
 for(const id of capped){
  const full=ctx.fullNames.get(id);
  namesByPerson.set(id,namesByPerson.get(id).flatMap(name=>{
   if(charCount(name.text)<NAME_CUT-1)return [name];
   const matches=full.filter(text=>text!==name.text&&cutTerm(text)===name.text);
   return matches.length?matches.map(text=>({...name,text})):[name];
  }));
 }
}

// ---- relevance decisions (the Film decisions, over person rows) -----------------------------------------------------------------------
function relevanceDecision(ctx,ph,row,candidates){
 const parsed={normalized:ctx.request.normalized,tokens:ctx.request.tokens};
 if(!candidates||!candidates.length)return null;
 // one entry per name_id: the candidate (a cut name can stand for several full names) with the best tier
 const best=new Map();
 for(const name of candidates){const tier=filmSearchNameTier(name.text,parsed)||99;const held=best.get(name.nameId);if(!held||tier<held.tier)best.set(name.nameId,{name,tier});}
 const names=[...best.values()].map(item=>item.name);
 const own=names.find(name=>name.nameId===row.nameId);
 if(!own)return null;
 const tiers=names.map(name=>({name,tier:filmSearchNameTier(name.text,parsed)}));
 const ownTier=tiers.find(item=>item.name===own).tier;
 if(ph===0)return ownTier===1?{personId:row.personId,tier:1,name:own}:null;
 if(tiers.some(item=>item.tier===1))return null;
 if(ph===1){
  if(ownTier!==2)return null;
  const rows=tiers.filter(item=>item.tier===2).map(item=>item.name).sort((a,b)=>cmp(a.text,b.text)||a.nameId-b.nameId);
  return rows[0].nameId===own.nameId?{personId:row.personId,tier:2,name:own}:null;
 }
 if(tiers.some(item=>item.tier===2)||ownTier!==3)return null;
 const verified=tiers.filter(item=>item.tier===3).map(item=>item.name);
 const driver=ctx.driver;
 if(driver.t==='gram'){
  const first=verified.slice().sort((a,b)=>a.nameId-b.nameId)[0];
  return first.nameId===own.nameId?{personId:row.personId,tier:3,name:own}:null;
 }
 const rowsOf=name=>[...new Set(name.text.split(' '))].slice(0,TOKEN_CAP).filter(word=>word.startsWith(driver.term)).map(word=>({term:word,nameId:name.nameId}));
 const all=verified.flatMap(rowsOf).sort((a,b)=>cmp(a.term,b.term)||a.nameId-b.nameId);
 return all.length&&all[0].term===row.term&&all[0].nameId===own.nameId?{personId:row.personId,tier:3,name:own}:null;
}
async function decideRelevance(ctx,ph,rows){
 const probed=await probe(ctx,rows.map(row=>row.personId),{names:true});
 return rows.map(row=>relevanceDecision(ctx,ph,row,probed.names.get(row.personId)));
}
async function decideAlphabetical(ctx,rows){
 const text=ctx.request.mode==='text';
 const probed=await probe(ctx,rows.map(row=>row.personId),{names:text});
 const parsed={normalized:ctx.request.normalized,tokens:ctx.request.tokens};
 return rows.map(row=>{
  if(!text)return {personId:row.personId,tier:null,name:null};
  const names=(probed.names.get(row.personId)||[]).slice().sort((a,b)=>a.nameId-b.nameId);
  const best=filmSearchBestMatch(names.map(name=>name.text),parsed);
  return best?{personId:row.personId,tier:best.tier,name:names[best.nameIndex]}:null;
 });
}

// The consumer's filter over decided candidates (`deps.accept`): a refused candidate is a row of the traversal like any other that does not match.
async function accepted(ctx,list){
 const ids=ctx.deps.accept?[...new Set(list.filter(Boolean).map(item=>item.personId))]:[];
 if(!ids.length)return list;
 const kept=await ctx.deps.accept(ctx,ids);
 return list.map(item=>item&&kept.has(item.personId)?item:null);
}

// ---- the keyset walk -----------------------------------------------------------------------------------------------------------------
async function firstRowExists(ctx,spec,from){
 for(let ph=from;ph<spec.phases;ph++)if((await spec.fetch(ctx,ph,null,1)).length)return ph;
 return -1;
}
async function walk(ctx,spec){
 const cursor=ctx.cursor;
 let ph=cursor?cursor.ph:0,pos=cursor?cursor.k:null;
 const emitted=[];
 while(ph<spec.phases&&emitted.length<ctx.request.limit&&ctx.spent<ctx.workBound){
  const room=Math.min(CHUNK,ctx.workBound-ctx.spent,Math.max(2*ctx.request.limit,20));
  const rows=await spec.fetch(ctx,ph,pos,room+1);
  const more=rows.length>room;
  const slice=more?rows.slice(0,room):rows;
  const decisions=slice.length?await accepted(ctx,await spec.decide(ctx,ph,slice)):[];
  let stopped=false;
  for(let i=0;i<slice.length;i++){
   ctx.spent+=1;ctx.stats.driverRows+=1;
   pos=slice[i].pos;
   const decision=decisions[i];
   if(decision)emitted.push({...decision,position:{ph,k:slice[i].pos}});
   if(emitted.length>=ctx.request.limit){stopped=i<slice.length-1||more;if(!stopped&&!more)pos=null;break;}
  }
  if(!more&&!stopped){ph+=1;pos=null;}
 }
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
const RELEVANCE_SPEC={phases:3,fetch:fetchRelevance,decide:decideRelevance};
const ALPHA_SPEC={phases:2,fetch:fetchSort,decide:(ctx,ph,rows)=>decideAlphabetical(ctx,rows)};

// ---- the complete-candidate-set plan (alphabetical text queries only) --------------------------------------------------------------------
async function setSource(ctx){
 const request=ctx.request;
 if(request.mode!=='text')return null;
 const cap=ctx.setMax+1;
 const driver=await textDriver(ctx);
 let count,statement;
 if(driver.t==='gram'){
  const measured=ctx.selectivity?.candidates?.find(item=>item.term===driver.term);
  count=measured?measured.count:null;
  if(count===null)count=Number((await read(ctx,PersonSearchIndex.gramCount(driver.term,cap),'selectivityStatements'))[0]?.n)||0;
  statement=PersonSearchIndex.gramPostings(driver.term,cap);
 }else{
  count=Number((await read(ctx,PersonSearchIndex.tokenCount(driver.term,cap),'selectivityStatements'))[0]?.n)||0;
  statement=PersonSearchIndex.tokenPostings(driver.term,cap);
 }
 ctx.selectivity={...(ctx.selectivity||{}),sources:[{kind:driver.t,count}],chosen:driver.t,setMax:ctx.setMax};
 return count<=ctx.setMax?{kind:driver.t,count,statement}:null;
}
const alphaOrder=(a,b,desc)=>{
 if(a.unnamed!==b.unnamed)return a.unnamed-b.unnamed;
 const sign=desc?-1:1;
 if(!a.unnamed){const diff=cmp(a.sortKey,b.sortKey);if(diff)return sign*diff;}
 return sign*cmp(a.personId,b.personId);
};
// Every Person that matches the text query and passes the consumer's filter, unordered; null when the set is over the bound.
async function completeSet(ctx,source){
 const request=ctx.request;
 const rows=await read(ctx,source.statement,'probeStatements');
 ctx.stats.driverRows+=rows.length;
 if(rows.length>ctx.setMax)return null;
 ctx.spent+=rows.length;
 const ids=[...new Set(rows.map(row=>row.person_id))];
 const probed=await probe(ctx,ids,{names:true,sort:true});
 const parsed={normalized:request.normalized,tokens:request.tokens};
 const survivors=[];
 for(const id of ids){
  const sort=probed.sort.get(id);
  if(!sort)continue;
  const names=(probed.names.get(id)||[]).slice().sort((a,b)=>a.nameId-b.nameId);
  const best=filmSearchBestMatch(names.map(item=>item.text),parsed);
  if(!best)continue;
  survivors.push({personId:id,tier:best.tier,name:names[best.nameIndex],unnamed:sort.unnamed,sortKey:sort.sortKey});
 }
 return {candidates:rows.length,survivors:(await accepted(ctx,survivors)).filter(Boolean)};
}
// The complete set of a text query for a consumer that orders it itself (the count sorts of the user catalog), or null when the query is too broad for the set bound.
export async function personSearchCompleteSet(ctx){
 const source=await setSource(ctx);
 return source?(await completeSet(ctx,source))?.survivors??null:null;
}
async function setPlan(ctx,source){
 const request=ctx.request,desc=request.direction==='desc';
 const set=await completeSet(ctx,source);
 if(!set)return null;
 const survivors=set.survivors;
 survivors.sort((a,b)=>alphaOrder(a,b,desc));
 let start=0;
 const cursor=ctx.cursor;
 if(cursor){
  const marker=cursor.ph===0?{unnamed:0,sortKey:cursor.k?cursor.k[0]:null,personId:cursor.k?cursor.k[1]:null}:{unnamed:1,sortKey:'',personId:cursor.k?cursor.k[0]:null};
  if(cursor.k===null){while(start<survivors.length&&survivors[start].unnamed<cursor.ph)start++;}
  else while(start<survivors.length&&alphaOrder(survivors[start],marker,desc)<=0)start++;
 }
 const page=survivors.slice(start,start+request.limit);
 const emitted=page.map(item=>({personId:item.personId,tier:item.tier,name:item.name,position:item.unnamed?{ph:1,k:[item.personId]}:{ph:0,k:[item.sortKey,item.personId]}}));
 const last=emitted[emitted.length-1];
 const more=start+page.length<survivors.length;
 return {emitted,next:more&&last?last.position:null,workBound:false,candidates:set.candidates};
}

// ---- typed id and key verdicts (no term index) -------------------------------------------------------------------------------------------
const FAULTS={canonical_person_schema:'canonical_person_schema',film_person_held:'film_person_held',person_redirect_unresolvable:'person_redirect_unresolvable',film_person_unavailable:'film_person_unavailable'};
export const personFaultReason=error=>(typeof error?.code==='string'&&FAULTS[error.code])||'person_read_unavailable';
const ID_UNKNOWN=Object.freeze({verdict:'unknown',http:404});
// -> {verdict: resolved|redirected|ambiguous|unknown|unavailable|invalid, http, personId?, redirectedFrom?, via?, reason?}. `entry` is {form, input, scheme?, value?}. The caller has passed the Person gate.
// An id verdict follows `person_redirect` (bounded, a cycle is typed `unavailable`); a role-neutral or legacy roleId is a RECORD id and resolves to the Person that holds that record now.
export async function resolvePersonInput(env,entry){
 try{
  if(entry.form==='person_id'){
   const requested=entry.input;
   const db=database(env);
   const first=await resolvePersonId(env,requested);
   if(first.cycle||first.truncated)return {verdict:'unavailable',http:503,reason:'person_redirect_unresolvable'};
   const members=await many(db,'SELECT 1 AS present FROM person_record WHERE person_id=? LIMIT 1',[first.id]);
   if(members.length)return first.redirected?{verdict:'redirected',http:200,personId:first.id,redirectedFrom:requested}:{verdict:'resolved',http:200,personId:first.id,via:'person'};
   const held=(await many(db,'SELECT person_id FROM person_record WHERE record_id=?',[requested]))[0]?.person_id;
   if(!held)return {...ID_UNKNOWN};
   const second=await resolvePersonId(env,held);
   if(second.cycle||second.truncated)return {verdict:'unavailable',http:503,reason:'person_redirect_unresolvable'};
   return {verdict:'resolved',http:200,personId:second.id,via:'record'};
  }
  const result=await resolvePersonByKey(env,{scheme:entry.scheme,value:entry.value});
  if(result.state==='resolved')return {verdict:'resolved',http:200,personId:result.personId,via:'key'};
  if(result.state==='ambiguous')return {verdict:'ambiguous',http:409,reason:'key_ambiguous'};
  return {...ID_UNKNOWN};
 }catch(error){
  if(error?.code==='person_read_invalid')return {verdict:'invalid',http:400,reason:'person_read_invalid'};
  return {verdict:'unavailable',http:503,reason:personFaultReason(error)};
 }
}
const publicVerdict=result=>{
 const base={verdict:result.verdict,http:result.http};
 if(result.reason)base.reason=result.reason;
 if(result.personId)base.personId=result.personId;
 if(result.redirectedFrom)base.redirectedFrom=result.redirectedFrom;
 if(result.via)base.via=result.via;
 return base;
};
async function identityItems(ctx){
 const items=[];
 const resolve=ctx.deps.identity||(entry=>resolvePersonInput(ctx.env,entry));
 for(const entry of ctx.cursor?[]:ctx.request.translation.ids){
  const requested={form:entry.form,input:entry.input};
  let result;
  try{result=await resolve(entry);}catch{result={verdict:'unavailable',http:503,reason:'identity_unavailable'};}
  ctx.stats.identityResolved+=1;
  items.push({kind:'identity',tier:0,requested,...publicVerdict(result||{verdict:'unavailable',http:503,reason:'identity_unavailable'})});
 }
 return items;
}

// ---- hydration -----------------------------------------------------------------------------------------------------------------------
const KIND_OF=mask=>mask&PERSON_SEARCH_SOURCE.preferred?'preferred':mask&PERSON_SEARCH_SOURCE.fact?'name_fact':mask&PERSON_SEARCH_SOURCE.original?'original':'alias';
const KINDS_OF=mask=>[mask&PERSON_SEARCH_SOURCE.preferred?'preferred':null,mask&PERSON_SEARCH_SOURCE.fact?'name_fact':null,mask&PERSON_SEARCH_SOURCE.original?'original':null,mask&PERSON_SEARCH_SOURCE.alias?'alias':null].filter(Boolean);
const HYDRATE_ROWS=PERSON_SEARCH_HYDRATION_ROWS;
const FACT_DIMENSION="SELECT r.person_id AS person_id,d.person_id AS record_id,d.status,d.source,d.authority,d.value,d.provenance_json,d.updated_at AS observed_at FROM json_each(?) j JOIN person_record r ON r.person_id=j.value JOIN person_dimension d ON d.person_id=r.record_id AND d.dimension='localization' ORDER BY r.person_id,r.record_id LIMIT "+HYDRATE_ROWS;
const FACT_SOURCE="SELECT r.person_id AS person_id,s.person_id AS record_id,s.source,s.value,s.source_version,s.provenance_json,s.observed_at,CASE WHEN json_valid(s.provenance_json) AND json_type(s.provenance_json,'$.scope')='array' AND EXISTS (SELECT 1 FROM json_each(s.provenance_json,'$.scope') x WHERE x.value NOT IN (SELECT m.record_id FROM person_record m WHERE m.person_id=r.person_id)) THEN 1 ELSE 0 END AS scope_spans FROM json_each(?) j JOIN person_record r ON r.person_id=j.value JOIN person_localization_source s ON s.person_id=r.record_id ORDER BY r.person_id,r.record_id,s.source LIMIT "+HYDRATE_ROWS;
const NAME_ALIASES="SELECT r.person_id AS person_id,a.record_id,a.value,a.type,a.source FROM json_each(?) j JOIN person_record r ON r.person_id=j.value JOIN person_record_alias a ON a.record_id=r.record_id AND a.kind='name' ORDER BY r.person_id,a.record_id,a.value,a.source LIMIT "+HYDRATE_ROWS;
const LIVE_AND_ROLES="SELECT j.value AS person_id,EXISTS (SELECT 1 FROM person_record WHERE person_id=j.value) AS present,EXISTS (SELECT 1 FROM person_redirect WHERE from_id=j.value) AS redirected,EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.person_id=j.value AND c.role='director' AND "+notRemoved('c.film_id')+") AS director,EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.person_id=j.value AND c.role='actor' AND "+notRemoved('c.film_id')+") AS actor FROM json_each(?) j";

const group=(rows,key='person_id')=>{const out=new Map();for(const row of rows){if(!out.has(row[key]))out.set(row[key],[]);out.get(row[key]).push(row);}return out;};
const adminPath=personId=>'/api/admin/person-id/'+encodeURIComponent(personId);

// The source gender of a page of cards, for the catalog reader (AIR-1291).
export const femalePersons=(db,ids)=>readFemalePersons(db,ids);

// The cards of up to 50 Persons: the display name (S7 hierarchy), every current stored name, roles, liveness, the sort row's `partial` flag. A Person that holds no record or is a redirect source is NOT a result.
export async function hydratePersonCards(ctx,personIds){
 const ids=[...new Set(personIds)];
 const cards=new Map();
 if(!ids.length)return cards;
 const json=JSON.stringify(ids);
 const [live,dimension,sources,aliases,sorts]=await personSearchReads(ctx,[
  {sql:LIVE_AND_ROLES,params:[json]},{sql:FACT_DIMENSION,params:[json]},{sql:FACT_SOURCE,params:[json]},{sql:NAME_ALIASES,params:[json]},
  // The sort rows (the `partial` flag) exist only with the derived index; an id lookup answered while the index is unbuilt has `indexed: null`.
  ...(ctx.indexOpen?[PersonSearchIndex.sortOf(ids)]:[]),
 ],'hydrationStatements').then(list=>ctx.indexOpen?list:[...list,[]]);
 for(const rows of [dimension,sources,aliases])if(rows.length>=HYDRATE_ROWS)throw unavailable('person_search_hydration_budget');
 const byDimension=group(dimension),bySource=group(sources),byAlias=group(aliases),bySort=new Map(sorts.map(row=>[row.person_id,row]));
 for(const row of live){
  if(!Number(row.present)||Number(row.redirected))continue;
  const personId=row.person_id;
  const facts=[...(byDimension.get(personId)||[]).map(item=>nameFactOf({...item,origin:'dimension'},declaredLanguage)),...(bySource.get(personId)||[]).map(item=>nameFactOf({...item,origin:'source'},declaredLanguage))];
  const aliasRows=byAlias.get(personId)||[];
  const original=originalName(aliasRows.map(item=>({kind:'name',value:item.value,type:item.type,recordId:item.record_id})));
  const name=preferredName(facts,original);
  const set=personSearchNames({preferred:name.value,original,facts:facts.map(fact=>fact.value),aliases:aliasRows.map(item=>item.value)},normalizeFilmSearchText);
  const sortRow=bySort.get(personId);
  cards.set(personId,{
   personId,
   name,
   original,
   roles:ROLES.filter(role=>Number(row[role])===1),
   adminPath:adminPath(personId),
   full:[...set.all],
   currentNames:new Set([...set.all,...[...set.all].map(truncateName)]),
   indexed:sortRow?(Number(sortRow.partial)===1?'partial':'complete'):null,
  });
 }
 return cards;
}
function cardItem(ctx,card,found){
 const {name}=card;
 const item={kind:found?.kind||'person',personId:card.personId,
  name:name.value,nameState:name.status==='missing'?'name_missing':name.signal?name.signal==='owner_name_conflict'?'owner_name_conflict':'name_conflict':'resolved',
  nameStatus:name.status,nameTier:name.tier,nameSource:name.source,originalName:card.original,roles:card.roles,...(card.female?{gender:'female'}:{}),indexed:card.indexed,adminPath:card.adminPath};
 if(name.status==='missing'&&card.original)item.nameFallback={value:card.original,label:'original_name'};
 if(name.signal)item.nameConflict={signal:name.signal,candidates:name.conflicts.map(entry=>({value:entry.value,source:entry.source}))};
 if(found?.name){
  item.matched={kind:KIND_OF(found.name.mask),kinds:KINDS_OF(found.name.mask),term:found.name.text,tier:found.tier};
  // A partial Person's name list was cut by the builder: a term outside the first names we can recompute is not proof of staleness.
  if(card.indexed!=='partial'&&!card.currentNames.has(found.name.text)){item.matchedStale=true;ctx.indexLag+=1;}
 }
 return item;
}

// ---- search ---------------------------------------------------------------------------------------------------------------------------
export async function personSearchGate(ctx){
 let gate;
 try{gate=ctx.deps.gate?await ctx.deps.gate():await readPersonGate(ctx.env);}catch(error){throw Object.assign(unavailable(personFaultReason(error)),{cause:error});}
 if(ctx.deps.requireCanonical&&gate.authority.mode!=='canonical')throw unavailable('person_authority_legacy');
 return gate.authority;
}

export async function searchPersons(env,input,deps={}){
 const request=input&&Object.hasOwn(input,'mode')&&Object.hasOwn(input,'translation')?input:parsePersonSearchRequest(input);
 const ctx=personSearchContext(env,request,deps);
 const started=ctx.now();
 const digest=personQueryDigest(request,deps.scope??null);
 let cursor=null;
 if(request.cursor!==null){
  cursor=decodePersonSearchCursor(request.cursor);
  if(cursor.qd!==digest||cursor.s!==(request.sort==='relevance'?'relevance':'alphabetical')||cursor.d!==request.direction)throw bad('cursor_mismatch','query_digest');
 }
 ctx.cursor=cursor;
 const authority=await personSearchGate(ctx);
 if(cursor&&cursor.g!==authority.generation)throw new PersonSearchError(409,'stale_cursor','authority_moved');
 const base={contract:PERSON_SEARCH_CONTRACT,total:'unknown',capabilities:{sorts:PERSON_SEARCH_SORTS},authority};
 // Id, key and roleId verdicts first: they need no term index.
 const identity=(!cursor||request.mode==='identity')&&request.mode!=='browse'&&request.translation.ids.length?await identityItems(ctx):[];
 let traversal={emitted:[],next:null,workBound:false};
 let plan='none';
 if(request.mode!=='identity'){
  const ready=await personSearchIndexVerdict(ctx);
  ctx.indexOpen=ready.state==='open';
  if(ready.state!=='open')return {http:503,body:{contract:PERSON_SEARCH_CONTRACT,state:'unavailable',reason:ready.reason,detail:ready.detail,unaffected:PERSON_SEARCH_UNAFFECTED,authority,items:[],work:finish(ctx,started,{plan:'unbuilt'})}};
  if(request.sort==='relevance'){plan='relevance';traversal=await walk(ctx,RELEVANCE_SPEC);}
  else{
   const source=await setSource(ctx);
   let done=null;
   if(source){done=await setPlan(ctx,source);if(done){plan='set:'+source.kind;traversal=done;}}
   if(!done){plan='walk';traversal=await walk(ctx,deps.namedOnly?{...ALPHA_SPEC,phases:1}:ALPHA_SPEC);}
  }
 }
 const wanted=[...identity.filter(item=>item.personId).map(item=>item.personId),...traversal.emitted.map(item=>item.personId)];
 const cards=await hydratePersonCards(ctx,wanted);
 for(const personId of await readFemalePersons(ctx.db,[...cards.keys()]))cards.get(personId).female=true;
 const items=[];
 for(const entry of identity){
  if(!entry.personId){items.push(entry);continue;}
  const card=cards.get(entry.personId);
  if(card)items.push({...entry,person:cardItem(ctx,card,null)});
  else items.push({kind:'identity',tier:0,requested:entry.requested,verdict:'unavailable',http:503,reason:'person_not_readable'});
 }
 for(const found of traversal.emitted){
  const card=cards.get(found.personId);
  if(!card){ctx.indexLag+=1;ctx.indexDropped+=1;continue;}
  items.push(cardItem(ctx,card,found));
 }
 const again=await personSearchGate(ctx);
 if(again.generation!==authority.generation)throw unavailable('person_generation_moved');
 const body={...base,items};
 if(traversal.next){
  body.next=encodePersonSearchCursor({v:1,s:request.sort==='relevance'?'relevance':'alphabetical',d:request.direction,ph:traversal.next.ph,k:traversal.next.k,dr:request.sort==='relevance'&&traversal.next.ph===2?(ctx.driver||cursor?.dr||null):null,qd:digest,g:authority.generation});
 }
 body.workBound=traversal.workBound;
 body.indexLag=ctx.indexLag;
 body.indexDropped=ctx.indexDropped;
 body.work=finish(ctx,started,{plan,empty:items.filter(item=>item.kind!=='identity').length===0&&Boolean(traversal.next)});
 return {http:200,body};
}
function finish(ctx,started,extra){
 return {...ctx.stats,workBound:ctx.workBound,setMax:ctx.setMax,selectivity:ctx.selectivity,latencyMs:Math.max(0,ctx.now()-started),...extra};
}

// The route contract: `{http, body}` with the typed envelope errors (400 invalid request, 409 stale_cursor, 503 the search as a whole cannot run). Admin passes `requireCanonical: true`.
export async function personSearchResponse(env,input,deps={}){
 try{return await searchPersons(env,input,deps);}
 catch(error){
  if(error instanceof PersonSearchError)return {http:error.http,body:{contract:PERSON_SEARCH_CONTRACT,error:{code:error.code,reason:error.reason}}};
  return {http:503,body:{contract:PERSON_SEARCH_CONTRACT,error:{code:'unavailable',reason:'person_search_unavailable'}}};
 }
}
