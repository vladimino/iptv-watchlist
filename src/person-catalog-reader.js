// AIR-997 (ADR 0271 decisions 1, 2, 6 and 7): the user catalog of Persons, `GET /api/catalog/persons` (`person-catalog/1`, the frozen shapes of docs/reference/api/catalog.md).
// It READS ONLY: SELECTs over the shared Person index, the canonical credits, the personal facts and the Watchlist, plus the published programme window. No write, no provider call, no stored counter.
//  - SEARCH is the shared reader of ADR 0270 (src/person-search-reader.js): text, relevance order, id and key input, cursor envelope, gates, names. This module adds the filters (through its `accept` seam), the
//    browse and count orders and the card counters. It never matches text itself. An unbuilt index is the typed 503 `person_search_index_unbuilt`; an id or key query needs no index and still answers.
//  - FILTERS cover every role of a Person, combine with AND and are applied before LIMIT. Their Films come from the one fact module (src/person-film-facts.js). A filter or sort whose authority cannot be read refuses the
//    request; a counter whose authority cannot be read is null.
//  - ORDER. `name` walks the sort index; `films` and `watched` order the WHOLE filtered set by the computed count, then name, then id. With a text query a count order needs the complete candidate set of the shared
//    reader (its set bound); a broader query is the typed 422 `sort_unavailable`.
//  - PROGRAMME: the whole window is read once, as one D1 batch. An `incomplete` set still filters (its Films are true members) and the answer says so; an unavailable one is 503, never a list (docs/reference/api/catalog.md).
//  - POPULATION. Persons the index marks `unnamed` never appear. An id query, which reads no index, applies the same rule to the current names (`isNamed`, the rule of the index builder).
//  - SUBSCRIBED (AIR-1136). `subscribed=1` keeps the Persons with a Person bell (ADR 0291), resolved to their survivors. It drives the statement from that small set, so the other filters probe only those Persons. With
//    no subscription table the request is 503 `person_subscriptions_unavailable`.
//  - WORK. A Watchlist or programme filter drives the statement from the credits of its Films. Every other list reads each candidate Person's own credits, at most one pass over the credit index.
//  - HELD ORDER. Ordering the whole catalog by a count costs about a million rows on production, so a browse count order (not `subscribed`) is computed once and held in isolate memory, at most an hour; a page only
//    reads its own cards. A slot is one query shape; its version holds what the owner changes (personal facts, Watchlist, removed and merged Films, Person merges, programme Films, authority generations), so those
//    rebuild it at once. Requests that need the same version share one computation. Nothing is written to any store.
import {personPaths} from './person-path.js';
import {notRemoved} from './film-removal-sql.js';
import {normalizeFilmSearchText} from './domain/film-search.js';
import {NAMED_PERSONS_SQL,PersonSearchError,comparePersonSearchText,encodePersonSearchCursor,femalePersons,hydratePersonCards,openPersonSearchCursor,parsePersonSearchRequest,personQueryDigest,personSearchCompleteSet,personSearchContext,personSearchGate,personSearchIndexVerdict,personSearchReads,searchPersons} from './person-search-reader.js';
import {JSON_FILM_IDS_SQL,WATCHED_FILM_IDS_SQL,WATCHLIST_FILM_IDS_SQL,filmInJsonSql,programmeState,readFactAuthorities,readProgrammeSet,sameFactAuthorities,watchedFilmSql,watchlistFilmSql} from './person-film-facts.js';
import {UNREAD_PORTRAIT,personPortraits} from './film-credits-reader.js';
import {database} from './film-person-authority.js';
import {personSubscriptionsPresent,readSubscribedPersons} from './person-subscriptions.js';

export const PERSON_CATALOG_CONTRACT='person-catalog/1';
export const PERSON_CATALOG_ROLES=Object.freeze(['actor','director','both']);
const SHARED_SORTS=Object.freeze({name:'alphabetical',relevance:'relevance'});
const COUNT_SORTS=Object.freeze(['films','watched']);
const FLAGS=Object.freeze(['watched','watchlist','programme','archive','soon','subscribed']);
// The programme window filters: each is its own presence filter. `programme` (the old address) is the union of the two states of `filmAvailability`; `archive` and `soon` are one each, as in the «Фильмы» catalog.
const WINDOW_FLAGS=Object.freeze(['programme','archive','soon']);
const asksProgramme=filters=>WINDOW_FLAGS.some(key=>filters[key]);

const refuse=(http,code,reason=null)=>new PersonSearchError(http,code,reason);
const invalid=reason=>refuse(400,'invalid_request',reason);
const unavailable=reason=>refuse(503,'unavailable',reason);

// ---- request ---------------------------------------------------------------------------------------------------------------------
export function parsePersonCatalogRequest(input={}){
 const source=typeof input?.entries==='function'&&typeof input.get==='function'?Object.fromEntries(input.entries()):input||{};
 const given=key=>source[key]==null||source[key]===''?null:source[key];
 const role=given('role');
 if(role!==null&&!PERSON_CATALOG_ROLES.includes(role))throw invalid('invalid_role');
 const flags={};
 for(const key of FLAGS){
  if(given(key)!==null&&given(key)!=='1')throw invalid('invalid_'+key);
  flags[key]=given(key)==='1';
 }
 // A text with nothing left after the search fold («!!!») matches nobody. The shared parser reads it as no text at all, which would answer it with the whole catalog.
 const typed=typeof source.q==='string'&&source.q.trim()!=='';
 // Without a text the default order is the watched count, most first (ADR 0271, amendment of 2026-12-23); a text keeps relevance.
 const wanted=given('sort')??(typed?null:'watched');
 if(wanted!==null&&!Object.hasOwn(SHARED_SORTS,wanted)&&!COUNT_SORTS.includes(wanted))throw invalid('invalid_sort');
 const counted=COUNT_SORTS.includes(wanted),dir=given('dir');
 if(dir!==null&&dir!=='asc'&&dir!=='desc')throw invalid('invalid_direction');
 const shared=parsePersonSearchRequest({q:source.q,limit:source.limit,cursor:source.cursor,sort:wanted===null||counted||wanted==='relevance'&&typed?null:SHARED_SORTS[wanted],direction:counted?null:dir});
 const nothing=typed&&shared.mode==='browse',relevance=!counted&&(wanted==='relevance'||wanted===null&&(nothing||shared.sort==='relevance'));
 if(relevance&&dir==='desc')throw invalid('direction_not_supported');
 // `defaulted`: the request names no order at all, so the watched count is our choice and may be replaced by the name order when it cannot be read.
 return {...shared,defaulted:!typed&&given('sort')===null&&dir===null,...(relevance&&!nothing?{sort:'relevance'}:{}),direction:dir??(counted?'desc':'asc'),order:counted?wanted:relevance&&!nothing?'relevance':'name',nothing,filters:{role,...flags},
  // The split filters are appended only when asked, so a cursor made before them keeps its scope.
  scope:JSON.stringify(['catalog',role,flags.watched,flags.watchlist,flags.programme,...['archive','soon','subscribed'].filter(key=>flags[key]),...(nothing?['nothing']:[])])};
}

// ---- the candidate set -------------------------------------------------------------------------------------------------------------
// ADR 0311: a removed Film counts, filters and orders nothing; a Person left with none stays listed (decision 3).
const CREDITS='film_person_credit_record c WHERE c.person_id=s.person_id AND '+notRemoved('c.film_id');
const drivenBy=(films,params)=>({from:'(SELECT DISTINCT c.person_id FROM ('+films+') f CROSS JOIN film_person_credit_record c ON c.film_id=f.film_id WHERE '+notRemoved('c.film_id')+') k CROSS JOIN '+NAMED_PERSONS_SQL+' s ON s.person_id=k.person_id',params});
// The Persons one request may answer with, as FROM and WHERE over the named Persons `s` of the shared reader (or over bare ids, for an id query that reads no index). `ids` (at most the reader's set bound) are Persons already chosen by the
// text; their facts are probed per credit. Without them the personal facts are read once as a set, because the statement visits many Persons.
// `counted`: the statement computes the watched count itself and keeps the Persons above zero, so the filter is not probed twice.
// `programmeSets`: the Film ids of each asked window filter. A Person needs one Film in every set (different Films may serve different sets).
function candidates({filters,ids=null,indexed=true,counted=false,subscribed=null},programmeSets){
 const where=[],params=[],sets=(programmeSets||[]).map(set=>JSON.stringify(set));
 let source=null;
 if(ids)source={from:indexed?'json_each(?) j CROSS JOIN '+NAMED_PERSONS_SQL+' s ON s.person_id=j.value':'(SELECT value AS person_id FROM json_each(?)) s',params:[JSON.stringify(ids)]};
 else if(subscribed)source={from:'json_each(?) j CROSS JOIN '+NAMED_PERSONS_SQL+' s ON s.person_id=j.value',params:[JSON.stringify(subscribed)]};
 else if(sets.length)source=drivenBy(JSON_FILM_IDS_SQL,[sets[0]]);
 else if(filters.watchlist)source=drivenBy(WATCHLIST_FILM_IDS_SQL,[]);
 else source={from:NAMED_PERSONS_SQL+' s',params:[]};
 for(const role of filters.role==='both'?['actor','director']:filters.role?[filters.role]:[])where.push("EXISTS (SELECT 1 FROM "+CREDITS+" AND c.role='"+role+"')");
 if(ids&&subscribed){where.push('s.person_id IN (SELECT value FROM json_each(?))');params.push(JSON.stringify(subscribed));}
 for(const json of ids||subscribed?sets:sets.slice(1)){where.push('EXISTS (SELECT 1 FROM '+CREDITS+' AND '+filmInJsonSql('c.film_id')+')');params.push(json);}
 if(filters.watchlist&&(ids||subscribed||sets.length))where.push('EXISTS (SELECT 1 FROM '+CREDITS+' AND '+watchlistFilmSql('c.film_id')+')');
 if(filters.watched&&!counted)where.push('EXISTS (SELECT 1 FROM '+CREDITS+' AND '+watchedCredit(ids)+')');
 return {from:source.from,where:where.length?where.join(' AND '):'1',params:[...source.params,...params]};
}
const watchedCredit=ids=>ids?watchedFilmSql('c.film_id'):'c.film_id IN ('+WATCHED_FILM_IDS_SQL+')';
const filmCount=(kind,ids)=>'(SELECT COUNT(DISTINCT c.film_id) FROM '+CREDITS+(kind==='watched'?' AND '+watchedCredit(ids):'')+')';

// One page of a set. `after` is the last key of the page before: [sort_key, person_id] for names, [count, sort_key, person_id] for a count order (ties are always А-Я, then id).
export function catalogPageStatement({order,direction,after=null,limit,positive=false},set,ids=null){
 const desc=direction==='desc';
 if(order==='name'){
  const way=desc?' DESC':'';
  return {sql:'SELECT s.person_id,s.sort_key FROM '+set.from+' WHERE '+set.where+(after?' AND (s.sort_key,s.person_id)'+(desc?'<':'>')+'(?,?)':'')+' ORDER BY s.sort_key'+way+',s.person_id'+way+' LIMIT ?',params:[...set.params,...(after||[]),limit]};
 }
 // LIMIT -1 OFFSET 0 keeps the count computed once per Person: a flattened subquery would repeat it in the key test and in the order.
 const counted='SELECT s.person_id AS person_id,s.sort_key AS sort_key,'+filmCount(order,ids)+' AS n FROM '+set.from+' WHERE '+set.where+' LIMIT -1 OFFSET 0';
 // The first page counts the set it has just computed; a second statement would probe every filter again.
 return {sql:'SELECT person_id,sort_key,n'+(after?'':',COUNT(*) OVER () AS total')+' FROM ('+counted+') WHERE n>='+(positive?1:0)+(after?' AND (n'+(desc?'<':'>')+'? OR (n=? AND (sort_key,person_id)>(?,?)))':'')+' ORDER BY n'+(desc?' DESC':'')+',sort_key,person_id LIMIT ?',params:[...set.params,...(after?[after[0],...after]:[]),limit]};
}
export const catalogTotalStatement=set=>({sql:'SELECT COUNT(*) AS total FROM '+set.from+' WHERE '+set.where,params:set.params});
export const catalogCandidates=candidates;
export const catalogCountersStatement=(ids,watched)=>({sql:'SELECT s.person_id,'+filmCount('films')+' AS films,'+(watched?filmCount('watched',ids):'NULL')+' AS watched FROM (SELECT value AS person_id FROM json_each(?)) s',params:[JSON.stringify(ids)]});

// ---- the held count order ------------------------------------------------------------------------------------------------------------
export const PERSON_CATALOG_ORDER_TTL_MS=3600000;
// The default order and one other. A slot is one query shape; a new version of it replaces its list.
const HELD_MAX=2;
// How long a request waits for the computation of another one before it computes the order itself (the request that started it may have been cancelled).
export const PERSON_CATALOG_ORDER_WAIT_MS=10000;
// One per D1 binding: the Worker wraps the binding per request to count its cost, and names the binding behind the wrapper.
const HELD=new WeakMap();
const bindingOf=db=>db?.[Symbol.for('iptv.d1.binding')]??db;
const LIVE_CREDIT='(NOT EXISTS (SELECT 1 FROM film_removed) OR '+notRemoved('c.film_id')+')';
// The named Persons of the set in name order, and the count of every Person that has one. SQLite orders the names; the count order is a stable sort of that list.
export function catalogOrderStatements(order,set){
 const credits=order==='watched'?'('+WATCHED_FILM_IDS_SQL+') f CROSS JOIN film_person_credit_record c ON c.film_id=f.film_id':'film_person_credit_record c';
 return [{sql:'SELECT s.person_id,s.sort_key FROM '+set.from+' WHERE '+set.where+' ORDER BY s.sort_key,s.person_id',params:set.params},
  {sql:'SELECT c.person_id AS person_id,COUNT(DISTINCT c.film_id) AS n FROM '+credits+' WHERE '+LIVE_CREDIT+' GROUP BY c.person_id',params:[]}];
}
// What changes the order at once. `removed` falls back to the view where its decision table does not exist.
async function orderVersion(ctx,request){
 const parts=['(SELECT MAX(seq) FROM person_merge) AS merges','(SELECT MAX(rowid) FROM film_redirect) AS films'];
 if(request.order==='watched'||request.filters.watched)parts.push("(SELECT COUNT(*)||':'||TOTAL(rev)||':'||IFNULL(MAX(updated_at),'') FROM personal_fact) AS personal");
 if(request.filters.watchlist)parts.push("(SELECT COUNT(*)||':'||IFNULL(MAX(updated_at),'') FROM watchlist_film) AS watchlist");
 const read=removed=>personSearchReads(ctx,[{sql:'SELECT '+[...parts,removed].join(','),params:[]}],'probeStatements');
 try{return JSON.stringify((await read('(SELECT MAX(seq) FROM film_catalog_removal_decision) AS removed'))[0][0]);}
 catch(error){
  if(!/no such table: (main\.)?film_catalog_removal_decision/.test(String(error?.cause?.message)+' '+String(error?.cause?.cause?.message)))throw error;
  return JSON.stringify((await read("(SELECT COUNT(*)||':'||IFNULL(MAX(film_id),'') FROM film_removed) AS removed"))[0][0]);
 }
}
// A held order as two strings with offsets and the counts: a list of the whole catalog is a few megabytes instead of an object per Person.
// Its own scope: the accessor must keep the packed values only, not the rows or the arrays they were packed from.
const packed=(length,ids,idAt,keys,keyAt,n)=>({length,row:i=>({person_id:ids.slice(idAt[i],idAt[i+1]),sort_key:keys.slice(keyAt[i],keyAt[i+1]),n:n[i]})});
const joined=(rows,field,at)=>{
 const parts=new Array(rows.length);
 for(let i=0;i<rows.length;i++){parts[i]=rows[i][field];at[i+1]=at[i]+parts[i].length;}
 return parts.join('');
};
export function packCatalogOrder(rows){
 const length=rows.length,n=new Int32Array(length),idAt=new Uint32Array(length+1),keyAt=new Uint32Array(length+1);
 for(let i=0;i<length;i++)n[i]=rows[i].n;
 return packed(length,joined(rows,'person_id',idAt),idAt,joined(rows,'sort_key',keyAt),keyAt,n);
}
async function computeOrder(ctx,request,set){
 const [names,counts]=await personSearchReads(ctx,catalogOrderStatements(request.order,set),'probeStatements');
 const count=new Map(counts.map(row=>[row.person_id,Number(row.n)]));
 const sign=request.direction==='desc'?-1:1,floor=request.filters.watched&&request.order==='watched'?1:0;
 return packCatalogOrder(names.map(row=>({person_id:row.person_id,sort_key:row.sort_key,n:count.get(row.person_id)||0})).filter(row=>row.n>=floor).sort((a,b)=>sign*(a.n-b.n)));
}
const TIMED_OUT=Symbol('timed_out');
async function within(promise,ms){
 let timer;
 try{return await Promise.race([promise,new Promise(resolve=>{timer=setTimeout(resolve,ms,TIMED_OUT);})]);}
 finally{clearTimeout(timer);}
}
// Single flight: requests of one isolate that need the same version share its computation. workerd resolves another request's promise in the waiter's own context; a computation that never
// settles (its request was cancelled) is given up after the wait. A failed computation is dropped and fails those who waited for it, so nothing repeats it at once.
async function heldOrder(env,ctx,request,set,{slot,version,now}){
 const binding=bindingOf(database(env));
 let map=HELD.get(binding);
 if(!map)HELD.set(binding,map=new Map());
 const waitMs=ctx.deps.orderWaitMs??PERSON_CATALOG_ORDER_WAIT_MS;
 for(;;){
  const found=map.get(slot);
  if(found?.version!==version)break;
  if(found.list){
   if(now-found.at<PERSON_CATALOG_ORDER_TTL_MS&&now>=found.at)return found.list;
   break;
  }
  const list=await within(found.pending,waitMs);
  if(list!==TIMED_OUT)return list;
  if(map.get(slot)===found)map.delete(slot);
 }
 const entry={version,at:now,list:null,pending:null};
 map.delete(slot);
 map.set(slot,entry);
 while(map.size>HELD_MAX)map.delete(map.keys().next().value);
 entry.pending=computeOrder(ctx,request,set);
 try{entry.list=await entry.pending;}
 catch(error){if(map.get(slot)===entry)map.delete(slot);throw error;}
 entry.pending=null;
 return entry.list;
}
// The rows after a cursor [count, sort_key, person_id], as the keyset condition of `catalogPageStatement`: the list is ordered, so the first later row is searched for.
function rowsAfter(list,direction,after,limit){
 let start=0;
 if(after){
  const [n,key,id]=after,later=row=>row.n!==n?(direction==='desc'?row.n<n:row.n>n):(comparePersonSearchText(row.sort_key,key)||comparePersonSearchText(row.person_id,id))>0;
  let end=list.length;
  while(start<end){const middle=(start+end)>>1;if(later(list.row(middle)))end=middle;else start=middle+1;}
 }
 const rows=[];
 for(let i=start;i<list.length&&rows.length<limit;i++)rows.push(list.row(i));
 return rows;
}

// ---- cursor of the browse and count orders ---------------------------------------------------------------------------------------------
const KEYS=['v','s','d','k','qd','g'];
// Whichever order made the cursor, one of another query, filter or sort is a mismatch, not a malformed cursor.
function sameQuery(request,digest){
 if(request.cursor===null)return null;
 const payload=openPersonSearchCursor(request.cursor);
 if(typeof payload?.qd!=='string')throw refuse(400,'invalid_cursor','shape');
 if(payload.qd!==digest)throw refuse(400,'cursor_mismatch','query_digest');
 return payload;
}
function catalogCursor(request,digest){
 const payload=sameQuery(request,digest);
 if(!payload)return null;
 const k=payload.k,named=request.order==='name'?k:Array.isArray(k)?k.slice(1):null;
 const ok=Object.keys(payload).length===KEYS.length&&KEYS.every(key=>Object.hasOwn(payload,key))&&payload.v===1&&payload.s===request.order&&payload.d===request.direction&&Number.isInteger(payload.g)
  &&Array.isArray(named)&&named.length===2&&named.every(item=>typeof item==='string')&&(request.order==='name'||Number.isInteger(k[0])&&k[0]>=0);
 if(!ok)throw refuse(400,'invalid_cursor','position');
 return payload;
}

// ---- cards -----------------------------------------------------------------------------------------------------------------------------
const text=value=>typeof value==='string'&&value.trim()?value:null;
// The rule of the index builder (`unnamed` of `buildPersonSearchRows`): a preferred or an original name that is not empty after the search fold.
export const isNamed=(name,original)=>[name,original].some(value=>typeof value==='string'&&normalizeFilmSearchText(value)!=='');
async function cards(ctx,people,authorities){
 const named=people.filter(item=>isNamed(item.name,item.originalName));
 if(!named.length)return [];
 const ids=named.map(item=>item.personId);
 const [rows]=await personSearchReads(ctx,[catalogCountersStatement(ids,authorities.personal.ok)],'hydrationStatements');
 const counts=new Map(rows.map(row=>[row.person_id,row]));
 const portraits=await personPortraits(ctx.db,ids);
 const female=await femalePersons(ctx.db,ids);
 const paths=await personPaths(ctx.env,ids);
 const count=value=>value==null?null:Number(value);
 return named.map(item=>({personId:item.personId,...(paths.has(item.personId)?{path:paths.get(item.personId)}:{}),name:text(item.name),originalName:text(item.originalName),roles:[...item.roles],...(female.has(item.personId)?{gender:'female'}:{}),
  counters:{films:count(counts.get(item.personId)?.films),watched:count(counts.get(item.personId)?.watched)},portrait:portraits?.get(item.personId)??{...UNREAD_PORTRAIT}}));
}

// ---- the facts of one request ------------------------------------------------------------------------------------------------------------
// Read once and only when asked. A filter or sort that needs an unreadable authority refuses the request.
function factsOf(env,request,deps){
 let pending=null;
 const open=async()=>{
  const {filters}=request;
  const authorities=await (deps.authorities||readFactAuthorities)(env);
  if((filters.watched||request.order==='watched')&&!authorities.personal.ok)throw unavailable(authorities.personal.reason);
  if(filters.watchlist&&!authorities.watchlist.ok)throw unavailable(authorities.watchlist.reason);
  let subscribed=null;
  if(filters.subscribed){
   if(!await personSubscriptionsPresent(env))throw unavailable('person_subscriptions_unavailable');
   subscribed=[...(await readSubscribedPersons(database(env))).keys()];
  }
  if(!asksProgramme(filters))return {authorities,programme:null,programmeSets:null,subscribed};
  const programme=await (deps.programme||readProgrammeSet)(env,{nowMs:(deps.now||Date.now)()});
  if(programme.state==='unavailable')throw unavailable(programme.reason);
  const programmeSets=WINDOW_FLAGS.filter(key=>filters[key]).map(key=>key==='programme'?programme.filmIds:programme.filmIds.filter(id=>programme.marks.get(id)===key));
  return {authorities,programme:programmeState(programme),programmeSets,subscribed};
 };
 return ()=>pending??=open();
}
async function matching(ctx,request,facts,ids,indexed){
 const {programmeSets,subscribed}=await facts();
 const set=candidates({filters:request.filters,ids,indexed,subscribed},programmeSets);
 const [rows]=await personSearchReads(ctx,[{sql:'SELECT s.person_id FROM '+set.from+' WHERE '+set.where,params:set.params}],'probeStatements');
 return new Set(rows.map(row=>row.person_id));
}

// ---- the two plans -------------------------------------------------------------------------------------------------------------------------
// Relevance, name order of a text query, and an id or key: the shared search, with the filters inside its traversal.
async function searched(env,request,deps,ctx,facts){
 sameQuery(request,personQueryDigest(request,request.scope));
 const answer=await searchPersons(env,request,{...deps,db:ctx.db,requireCanonical:true,namedOnly:true,scope:request.scope,accept:(inner,ids)=>matching(inner,request,facts,ids,true)});
 if(answer.http!==200)throw refuse(answer.http,answer.body.reason==='person_search_index_unbuilt'?answer.body.reason:'unavailable',answer.body.reason==='person_search_index_unbuilt'?null:answer.body.reason??null);
 await facts();
 const people=[];
 for(const item of answer.body.items){
  if(item.kind!=='identity'){people.push(item);continue;}
  // One key held by two Persons, or an id that cannot be read, is not proof of absence.
  if(item.verdict==='ambiguous'||item.verdict==='unavailable')throw unavailable(item.reason??'identity_unavailable');
  if(item.person&&(await matching(ctx,request,facts,[item.personId],false)).has(item.personId))people.push(item.person);
 }
 return {people,next:answer.body.next??null,total:null,generation:answer.body.authority.generation};
}
// Browse and the count orders: one statement over the whole filtered set.
async function ordered(env,ctx,request,facts){
 const digest=personQueryDigest({...request,sort:request.order},request.scope);
 const cursor=catalogCursor(request,digest);
 const {generation}=await personSearchGate(ctx);
 if(cursor&&cursor.g!==generation)throw refuse(409,'stale_cursor','authority_moved');
 const ready=await personSearchIndexVerdict(ctx);
 if(ready.state!=='open')throw refuse(503,'person_search_index_unbuilt');
 ctx.indexOpen=true;
 const {programmeSets,subscribed}=await facts();
 let ids=request.nothing?[]:null,filters=request.filters;
 if(request.mode==='text'){
  const found=await personSearchCompleteSet(ctx);
  if(!found)throw refuse(422,'sort_unavailable','query_too_broad');
  ids=found.map(item=>item.personId);filters={};
 }
 const positive=!!filters.watched&&request.order==='watched';
 // A text order's ids are already filtered by the shared reader.
 const set=candidates({filters,ids,counted:positive,subscribed:request.mode==='text'?null:subscribed},request.mode==='text'?null:programmeSets);
 const named=request.order==='name';
 let rows,total;
 if(!named&&request.mode==='browse'&&!request.nothing&&!subscribed){
  const {authorities}=await facts();
  const slot=JSON.stringify([request.order,request.direction,request.scope]);
  const version=JSON.stringify([generation,authorities.personal.generation??null,authorities.watchlist.generation??null,await orderVersion(ctx,request),programmeSets?personQueryDigest(request,JSON.stringify(programmeSets)):null]);
  const list=await heldOrder(env,ctx,request,set,{slot,version,now:(ctx.deps.now||Date.now)()});
  rows=rowsAfter(list,request.direction,cursor?.k??null,request.limit+1);
  total=list.length;
 }else{
  const statements=[catalogPageStatement({order:request.order,direction:request.direction,after:cursor?.k??null,limit:request.limit+1,positive},set,ids)];
  if(!cursor&&named)statements.push(catalogTotalStatement(set));
  const [found,totals]=await personSearchReads(ctx,statements,'probeStatements');
  rows=found;
  total=Number((named?totals:found)?.[0]?.total??0);
 }
 const page=rows.slice(0,request.limit),last=page[page.length-1];
 const byId=await hydratePersonCards(ctx,page.map(row=>row.person_id));
 const people=page.map(row=>byId.get(row.person_id)).filter(Boolean).map(card=>({personId:card.personId,name:card.name.value,originalName:card.original,roles:card.roles}));
 const next=rows.length>request.limit?encodePersonSearchCursor({v:1,s:request.order,d:request.direction,k:[...(named?[]:[Number(last.n)]),last.sort_key,last.person_id],qd:digest,g:generation}):null;
 return {people,next,total:cursor||request.mode==='text'?null:total,generation};
}

// The name order standing in for the default one. Its cursor is that of `sort=name`.
const byName=request=>({...request,order:'name',direction:'asc'});
const personalUnread=error=>error instanceof PersonSearchError&&error.code==='unavailable'&&(String(error.reason).startsWith('personal_')||error.reason==='film_facts_moved');

// The default order falls back to names when the personal facts cannot be read or move during the read: people with unknown counters are more use than a refusal.
// A list keeps one order: a name cursor continues by name, and a watched-count cursor that can no longer be served is stale, so the client restarts from the first page.
async function catalog(env,input,deps){
 const request=parsePersonCatalogRequest(input);
 if(!request.defaulted)return answer(env,request,deps);
 const after=request.cursor===null?null:openPersonSearchCursor(request.cursor)?.s;
 if(after!=='name'){
  try{return await answer(env,request,deps);}
  catch(error){
   if(!personalUnread(error))throw error;
   if(after)throw refuse(409,'stale_cursor','order_unavailable');
  }
 }
 const fallback=await answer(env,byName(request),deps);
 return {...fallback,body:{...fallback.body,fallbackSort:'name'}};
}
// AIR-993: the time of each step of a slow or refused list, step names and milliseconds only.
export const PERSON_CATALOG_SLOW_MS=1500;
async function answer(env,request,deps){
 const clock=deps.now||Date.now,started=clock(),spent={};
 const timed=async(step,work)=>{const at=clock();try{return await work();}finally{spent[step]=(spent[step]||0)+clock()-at;}};
 const open=factsOf(env,request,deps),facts=()=>timed('facts',open);
 let done=false;
 try{const out=await steps(env,request,deps,facts,timed);done=true;return out;}
 finally{
  const total=clock()-started;
  if(!done||total>=PERSON_CATALOG_SLOW_MS)console.log(JSON.stringify({event:'person_catalog_stages',ok:done,total,...spent}));
 }
}
async function steps(env,request,deps,facts,timed){
 const ctx=personSearchContext(env,request,{...deps,requireCanonical:true,accept:(inner,ids)=>matching(inner,request,facts,ids,true)});
 const own=request.mode==='browse'||request.mode==='text'&&COUNT_SORTS.includes(request.order);
 const found=await timed('select',()=>own?ordered(env,ctx,request,facts):searched(env,request,deps,ctx,facts));
 const {authorities,programme}=await facts();
 let items=await timed('cards',()=>cards(ctx,found.people,authorities));
 // The answer describes one Person authority, and its facts one state of their own authorities. A moved personal authority only costs the counter, unless the request was filtered or ordered by it.
 if((await personSearchGate(ctx)).generation!==found.generation)throw unavailable('person_generation_moved');
 const after=await (deps.authorities||readFactAuthorities)(env);
 const moved=domain=>!sameFactAuthorities({[domain]:authorities[domain]},{[domain]:after[domain]});
 if((request.filters.watched||request.order==='watched')&&moved('personal')||request.filters.watchlist&&moved('watchlist'))throw unavailable('film_facts_moved');
 if(moved('personal'))items=items.map(item=>({...item,counters:{...item.counters,watched:null}}));
 const body={contract:PERSON_CATALOG_CONTRACT,state:'ok',items};
 if(found.next)body.next=found.next;
 if(found.total!==null)body.total=found.total;
 if(programme)body.programme=programme;
 return {http:200,body};
}

// `{http, body}`: 200 `ok`, or a typed error (400, 409, 422, 503), never an empty list in place of an unreadable fact.
export async function personCatalogResponse(env,input,deps={}){
 try{return await catalog(env,input,deps);}
 catch(error){
  const known=error instanceof PersonSearchError;
  // `failure`: the D1 error behind a refusal, for the log line only; never part of the answer.
  return {http:known?error.http:503,failure:known?error.cause??null:error,body:{contract:PERSON_CATALOG_CONTRACT,state:'error',error:{code:known?error.code:'unavailable',reason:known?error.reason??null:'person_catalog_unavailable'}}};
 }
}
