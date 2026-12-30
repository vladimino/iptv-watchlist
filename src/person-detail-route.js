// AIR-982 S4 (ADR 0270 decision 5, Accepted): the Admin Person DETAIL and paginated FILMOGRAPHY contracts over the S7 canonical Person reader. Composed from `readCanonicalPerson`, `readPersonFilmography`,
// the Person Enrichment state and the canonical Film display read, and nothing else: no programme snapshot, no R2, no provider lookup, no model call, no write and no repair on GET (ADR 0107).
//
//  - SEGMENT. One raw path segment of `/api/admin/person-id/<segment>`, decoded ONCE (a malformed escape is invalid), then the same typed grammar as the search reader: a canonical id `person:<opaque>`, a
//    role-neutral or legacy roleId (a record id, `person:actor/<n>`: it has a slash, so it arrives percent-encoded), or a key `tmdb_person:<n>`, `letterboxd_person:<code>`, `wikidata:<Q..>`. Free text is invalid.
//  - VERDICTS, every one a distinct state: `found`; `redirected` (the survivor and the requested id); `conflict` (a name or key conflict, shown as such: the Person is present and nothing is elected);
//    `absent` (no record carries the id or key); `ambiguous` (a key that two Persons hold, no guess and no competing id); `invalid` (malformed); `unavailable` (held marker, schema not ready, fence, budget,
//    a fault, or `person_authority_legacy`). Status table: found/redirected/conflict 200, absent 404, ambiguous 409, invalid 400, unavailable 503.
//  - MODE. The reader reports `canonical_person_authority.mode` and does not enforce it; this ROUTE branches on it: any mode but `canonical` is typed `unavailable` / `person_authority_legacy`. There is never a
//    programme fallback (ADR 0270 decision 5).
//  - NO TERM INDEX. Detail and filmography use `person_record`, `person_redirect` and the S7 reader only, so they keep working while the derived index is unbuilt.
//  - FILMOGRAPHY. `readPersonFilmography`: one seek per distinct Film, every role of an included Film, keyset, cursor bound to the membership digest. A cursor taken before a merge or split meets another membership
//    digest: typed `unavailable` / `person_cursor_stale`, never an empty complete list; a redirect during the walk is reported (`redirected`); a credit that names a retired Film is typed `unavailable` /
//    `person_filmography_noncanonical` and is never repaired. Each page Film is hydrated with the canonical display title (`displayTitles`, typed `title_conflict` / `title_missing`) and links to the canonical
//    Film by `filmId` and `adminPath`. A Film outside the current EPG is listed like any other: the programme is never read.
import {database,many,one} from './film-person-authority.js';
import {FILMOGRAPHY_MAX_LIMIT,readCanonicalPerson,readPersonFilmography,readPersonGate} from './canonical-person-reader.js';
import {displayTitles as canonicalDisplayTitles} from './canonical-read-model.js';
import {decodeCursor} from './domain/canonical-person-read-model.js';
import {personFaultReason,resolvePersonInput,translatePersonSearchInput} from './person-search-reader.js';

export const PERSON_DETAIL_CONTRACT='admin-person-detail/1';
export const PERSON_FILMOGRAPHY_CONTRACT='admin-person-filmography/1';
export const PERSON_DETAIL_STATUS=Object.freeze({found:200,redirected:200,conflict:200,absent:404,ambiguous:409,invalid:400,unavailable:503});
export const PERSON_FILMOGRAPHY_DEFAULT_LIMIT=25;
export const PERSON_FILMOGRAPHY_MAX_PAGE=50;
const MAX_SEGMENT_LENGTH=1024;
const ENRICHMENT_ROW_CAP=40;

// The one raw segment of a `/person-id/<segment>` suffix (no literal slash), or null. -> {entry} | {invalid:true}
export function personDetailEntry(rawSegment){
 if(typeof rawSegment!=='string'||!rawSegment||rawSegment.length>MAX_SEGMENT_LENGTH||rawSegment.includes('/'))return {invalid:true};
 let decoded;
 try{decoded=decodeURIComponent(rawSegment);}catch{return {invalid:true};}
 const translation=translatePersonSearchInput(decoded);
 if(translation.title||translation.ids.length!==1)return {invalid:true};
 return {entry:translation.ids[0]};
}
const answer=(verdict,extra={})=>({contract:PERSON_DETAIL_CONTRACT,verdict,apiStatus:PERSON_DETAIL_STATUS[verdict],...extra});
const refused=(verdict,reason,extra={})=>answer(verdict,{reason,...extra});

// The shared front of detail and filmography: segment, gate, mode branch, typed id verdict. -> {stop: body} | {resolved: {personId, requestedId, redirectedFrom, authority}}
async function front(env,rawSegment,deps){
 const parsed=personDetailEntry(rawSegment);
 if(parsed.invalid)return {stop:refused('invalid','invalid_person_segment')};
 let authority;
 try{authority=(deps.gate?await deps.gate():await readPersonGate(env)).authority;}catch(error){return {stop:refused('unavailable',personFaultReason(error))};}
 if(deps.requireCanonical!==false&&authority.mode!=='canonical')return {stop:refused('unavailable','person_authority_legacy',{authority})};
 const verdict=await (deps.identity||(entry=>resolvePersonInput(env,entry)))(parsed.entry);
 if(verdict.verdict==='resolved'||verdict.verdict==='redirected')return {resolved:{personId:verdict.personId,form:parsed.entry.form,requestedId:parsed.entry.input,redirectedFrom:verdict.redirectedFrom??null,via:verdict.via??null,authority}};
 const map={unknown:'absent',ambiguous:'ambiguous',invalid:'invalid',unavailable:'unavailable'};
 return {stop:refused(map[verdict.verdict]||'unavailable',verdict.reason||(verdict.verdict==='unknown'?'no_person_for_input':'identity_unavailable'),{requestedId:parsed.entry.input,authority})};
}

// The Person Enrichment state of the Person (AIR-756): the typed part/source rows with their status and reason. A schema without the table is the typed `enrichment_schema_absent`, never an error and never an invented status.
async function readEnrichment(db,personId){
 try{
  const rows=await many(db,'SELECT part,source,status,reason,cohort,failure_class,source_version,retry_at,recheck_at,updated_at FROM person_enrichment_state WHERE person_id=? ORDER BY part,source LIMIT ?',[personId,ENRICHMENT_ROW_CAP+1]);
  const shown=rows.slice(0,ENRICHMENT_ROW_CAP).map(row=>({part:row.part,source:row.source,status:row.status,reason:row.reason??null,cohort:row.cohort,failureClass:row.failure_class??null,sourceVersion:row.source_version??null,retryAt:row.retry_at??null,recheckAt:row.recheck_at??null,updatedAt:row.updated_at}));
  const byPart=part=>shown.filter(row=>row.part===part);
  return {state:'read',rows:shown,truncated:rows.length>ENRICHMENT_ROW_CAP,name:byPart('name'),portrait:byPart('portrait')};
 }catch(error){
  if(/no such table/i.test(String(error?.cause?.message||error?.message||error)))return {state:'unavailable',reason:'enrichment_schema_absent'};
  return {state:'unavailable',reason:'enrichment_unreadable'};
 }
}

const keyConflicts=ids=>ids.filter(item=>item.holder==='ambiguous'||item.holder==='other'||item.assertions.some(entry=>entry.conflicting)).map(item=>({scheme:item.scheme,value:item.value,holder:item.holder,holderPersonId:item.holder==='other'?item.holderPersonId:null,conflictingAssertions:item.assertions.filter(entry=>entry.conflicting).length}));

// `GET /api/admin/person-id/<segment>`: {contract:'admin-person-detail/1', verdict, apiStatus, ...}. `apiStatus` is the HTTP status and is removed from the body by the route.
export async function personDetailVerdict(env,rawSegment,deps={}){
 try{
  const first=await front(env,rawSegment,deps);
  if(first.stop)return first.stop;
  const {personId,requestedId,redirectedFrom,authority}=first.resolved;
  const person=await readCanonicalPerson(env,personId);
  if(!person.found)return refused('absent','person_has_no_record',{requestedId,authority});
  const db=database(env);
  const enrichment=await readEnrichment(db,person.id);
  // AIR-982 S6a: the revision the owner editor pins (a read of the same row the writers fence on; 0 when the Person has none).
  const revision=Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='person' AND id=?",[person.id]))?.revision??0);
  const name=person.name;
  const nameConflict=name.signal?{signal:name.signal,candidates:name.conflicts.map(entry=>({value:entry.value,source:entry.source,recordId:entry.recordId}))}:null;
  const keys=keyConflicts(person.externalIds);
  const conflicts={name:nameConflict,keys};
  const conflicted=Boolean(nameConflict)||keys.length>0;
  const verdict=redirectedFrom?'redirected':conflicted?'conflict':'found';
  const body=answer(verdict,{
   requestedId,personId:person.id,redirectedFrom,via:first.resolved.via,authority:person.authority,
   person:{
    personId:person.id,revision,name,
    nameState:name.status==='missing'?'name_missing':name.signal?(name.signal==='owner_name_conflict'?'owner_name_conflict':'name_conflict'):'resolved',
    nameFallback:name.status==='missing'&&name.original?{value:name.original,label:'original_name'}:null,
    originalName:name.original??null,
    aliases:person.aliases,aliasCursor:person.aliasCursor,externalIds:person.externalIds,roles:person.roles,...(person.gender?{gender:person.gender}:{}),records:person.records,formerIds:person.formerIds,partial:person.partial,
    adminFilmographyPath:'/api/admin/person-id/'+encodeURIComponent(person.id)+'/filmography',
   },
   conflicts,
   portrait:person.portrait,
   enrichment,
  });
  return body;
 }catch(error){
  if(error?.code==='person_read_invalid')return refused('invalid','person_read_invalid');
  return refused('unavailable',personFaultReason(error));
 }
}

// ---- filmography ---------------------------------------------------------------------------------------------------------------------------------
const FILM_PAGE_SQL=ids=>({
 films:'SELECT j.value AS film_id,f.original_title AS original_title,m.year AS year,m.poster AS poster,EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=j.value) AS in_watchlist FROM json_each(?) j LEFT JOIN film f ON f.id=j.value LEFT JOIN film_metadata m ON m.film_id=j.value',
 params:[JSON.stringify(ids)],
});
function titleOf(entry,original){
 if(entry&&entry.tier==='owner_conflict')return {state:'title_conflict',title:null,fallback:null,conflict:{candidates:(entry.ownerConflict||[]).map(item=>({value:item.value}))}};
 if(entry&&typeof entry.value==='string'&&entry.value)return {state:'resolved',title:{value:entry.value,tier:entry.tier,source:entry.source??null},fallback:null,conflict:null};
 return {state:'title_missing',title:null,fallback:original?{value:original,label:'original_title'}:null,conflict:null};
}
async function hydrateFilms(env,db,films,deps){
 const ids=films.map(item=>item.filmId);
 if(!ids.length)return [];
 const statement=FILM_PAGE_SQL(ids);
 const [rows,titled]=await Promise.all([many(db,statement.films,statement.params),(deps.displayTitles||(list=>canonicalDisplayTitles(env,list)))(ids)]);
 const byFilm=new Map(rows.map(row=>[row.film_id,row]));
 const titles=titled?.titles instanceof Map?titled.titles:new Map(Object.entries(titled?.titles||{}));
 return films.map(item=>{
  const row=byFilm.get(item.filmId);
  if(!row||row.original_title===undefined)return {filmId:item.filmId,roles:item.roles,readable:false};
  const display=titleOf(titles.get(item.filmId),row.original_title);
  const out={filmId:item.filmId,roles:item.roles,readable:true,title:display.title,titleState:display.state,originalTitle:row.original_title??null,year:row.year??null,poster:row.poster??null,inWatchlist:Number(row.in_watchlist)===1,adminPath:'/api/admin/film-id/'+encodeURIComponent(item.filmId)};
  if(display.fallback)out.titleFallback=display.fallback;
  if(display.conflict)out.titleConflict=display.conflict;
  return out;
 });
}
const cursorFault={person_cursor_invalid:'person_cursor_invalid',person_cursor_stale:'person_cursor_stale',person_filmography_noncanonical:'person_filmography_noncanonical'};

// `GET /api/admin/person-id/<segment>/filmography?limit&cursor&role`. -> {contract:'admin-person-filmography/1', verdict, apiStatus, films, complete, next}. `next` is absent only on the last page.
export async function personFilmographyResponse(env,rawSegment,params={},deps={}){
 const base=(verdict,extra={})=>({...answer(verdict,extra),contract:PERSON_FILMOGRAPHY_CONTRACT});
 try{
  const source=typeof params?.entries==='function'&&typeof params.get==='function'?Object.fromEntries(params.entries()):params||{};
  let limit=PERSON_FILMOGRAPHY_DEFAULT_LIMIT;
  if(source.limit!=null&&source.limit!==''){
   if(!/^\d{1,3}$/.test(String(source.limit)))return base('invalid',{reason:'invalid_limit'});
   limit=Number(source.limit);
   if(limit<1||limit>Math.min(PERSON_FILMOGRAPHY_MAX_PAGE,FILMOGRAPHY_MAX_LIMIT))return base('invalid',{reason:'invalid_limit'});
  }
  const role=source.role==null||source.role===''?null:String(source.role);
  if(role!==null&&role!=='director'&&role!=='actor')return base('invalid',{reason:'invalid_role'});
  const cursor=source.cursor==null||source.cursor===''?null:String(source.cursor);
  if(cursor!==null&&cursor.length>2000)return base('invalid',{reason:'invalid_cursor'});
  const first=await front(env,rawSegment,deps);
  if(first.stop)return {...first.stop,contract:PERSON_FILMOGRAPHY_CONTRACT};
  const {personId,requestedId,redirectedFrom}=first.resolved;
  // A cursor is bound to the id the walk STARTED with (the requested id for an id segment) and to the membership digest of the Person that holds it now, so a merge or split between two requests is
  // `person_cursor_stale` (typed, never an empty complete list) and a redirect that appears mid-walk is reported (`redirected`), not followed silently.
  const walkId=first.resolved.form==='person_id'?requestedId:personId;
  if(cursor!==null){
   const carried=decodeCursor(cursor);
   if(!carried||carried.kind!=='film')return base('invalid',{reason:'person_cursor_invalid',requestedId,personId});
   if(carried.personId!==walkId&&carried.role===role)return base('unavailable',{reason:'person_cursor_stale',requestedId,personId});
  }
  let page;
  try{page=await readPersonFilmography(env,{personId:walkId,role,limit,cursor});}
  catch(error){
   const reason=cursorFault[error?.code]||personFaultReason(error);
   const extra={reason,requestedId,personId};
   if(error?.code==='person_filmography_noncanonical'){extra.filmId=error.filmId??null;extra.redirectedTo=error.redirectedTo??null;}
   if(error?.code==='person_cursor_invalid')return base('invalid',extra);
   return base('unavailable',extra);
  }
  if(!page.found)return base('absent',{reason:'person_has_no_record',requestedId,personId});
  const db=database(env);
  let films;
  try{films=await hydrateFilms(env,db,page.films,deps);}catch{return base('unavailable',{reason:'film_display_unavailable',requestedId,personId:page.id});}
  const verdict=redirectedFrom||page.redirected?'redirected':'found';
  const out=base(verdict,{requestedId,personId:page.id,redirectedFrom:redirectedFrom||(page.redirected?page.requestedId:null),authority:page.authority,role,limit,films,complete:page.complete});
  if(page.nextCursor)out.next=page.nextCursor;
  return out;
 }catch(error){
  if(error?.code==='person_read_invalid')return base('invalid',{reason:'person_read_invalid'});
  return base('unavailable',{reason:personFaultReason(error)});
 }
}
