// AIR-997 / ADR 0271 decisions 3, 5 and 7: the public read API of ONE Person. Exact answers: docs/reference/api/catalog.md, "Frozen response shapes".
//
//   GET|HEAD /api/catalog/person/<segment>                `person-detail/1`       header, roles, counters, portrait
//   GET|HEAD /api/catalog/person/<segment>/filmography    `person-filmography/1`  ?role ?status ?watchlist ?programme ?order ?limit ?cursor
//   GET|HEAD /api/catalog/person/<segment>/stats          `person-stats/1`        watched progress and my ratings over the WHOLE filmography (AIR-1020)
//   GET|HEAD /api/catalog/person/<segment>/to-watch       `person-to-watch/1`     unmarked films of the current programme; separate because the window read is slow
//
// It only reads D1: no write, no repair, no R2, no provider, and it never touches the derived Person search index (an unnamed Person opens here too).
// - `<segment>` is a canonical Person id or a role id, percent-encoded once. A source key (`tmdb_person:…`) is an Admin input and is `invalid` here, so the frozen shape needs no `ambiguous`.
// - Only `canonical_person_authority.mode='canonical'` is served; anything else is `unavailable`, never another store.
// - The Person, its films and their order come from the S7 reader; the facts from src/person-film-facts.js. A mark that cannot be read is its typed `unavailable`/null on a normal answer; a FILTER whose
//   authority cannot be read refuses the request, because an empty list would be a false statement.
// - Unfiltered, the programme marks are read for the Films of the page only. With `programme=1` the whole pinned window decides (ADR 0271 decision 3), and it refuses when that window cannot be read.
import {database,many,one,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL} from './film-person-authority.js';
import {canonicalCreditName} from './domain/canonical-person-read-model.js';
import {declaredLanguage} from './localization-resolution.js';
import {openPersonGate,readCanonicalPerson} from './canonical-person-reader.js';
import {PERSON_FILM_ID_SQL,readAllPersonFilms,readPersonFilmsByYear} from './person-filmography-reader.js';
import {displayTitles as canonicalDisplayTitles} from './canonical-read-model.js';
import {personFaultReason,resolvePersonInput} from './person-search-reader.js';
import {personDetailEntry} from './person-detail-route.js';
import {PROGRAMME_MARKS_MAX,filmInJsonSql,programmeState,readFactAuthorities,readPersonalMarks,readProgrammeMarks,readProgrammeSet,readWatchlistMarks,sameFactAuthorities,watchedFilmSql,watchlistFilmSql} from './person-film-facts.js';

export const PERSON_PAGE_DETAIL_CONTRACT='person-detail/1';
export const PERSON_PAGE_FILMOGRAPHY_CONTRACT='person-filmography/1';
export const PERSON_PAGE_DEFAULT_LIMIT=25;
export const PERSON_PAGE_MAX_LIMIT=50;
const STATUS=Object.freeze({found:200,redirected:200,absent:404,invalid:400,unavailable:503});
const reply=(contract,verdict,rest)=>({status:STATUS[verdict],body:{contract,verdict,...rest}});
class Refusal extends Error{constructor(verdict,reason){super(reason);this.name='PersonPageRefusal';this.verdict=verdict;this.reason=reason;}}
const refuse=(verdict,reason)=>new Refusal(verdict,reason);
const CURSOR_FAULT=Object.freeze({person_cursor_invalid:'invalid',person_cursor_stale:'unavailable',person_filmography_noncanonical:'unavailable'});
function refusalOf(contract,error){
 if(error instanceof Refusal)return reply(contract,error.verdict,{reason:error.reason});
 if(Object.hasOwn(CURSOR_FAULT,String(error?.code)))return reply(contract,CURSOR_FAULT[error.code],{reason:error.code});
 return reply(contract,'unavailable',{reason:personFaultReason(error)});
}
const text=value=>typeof value==='string'&&value.trim()?value:null;

// The one Person gate of the shared reader (openPersonGate), then canonical mode. It is awaited BEFORE any content read; `still` runs AFTER the last one, and no content read ever runs beside a fence.
async function opening(rawEnv){
 const gate=await openPersonGate(rawEnv);
 if(gate.authority.mode!=='canonical')throw refuse('unavailable','person_authority_legacy');
 return gate;
}
// The closing fence: one Person authority and one Film/Person marker through the whole answer.
async function still(gate){if(!await gate.unmoved())throw refuse('unavailable','person_authority_moved');}
// Segment -> {personId, requestedId, redirected}. A role id is a record id: it answers `redirected` when another Person id holds that record now.
async function identify(env,segment){
 const parsed=personDetailEntry(segment);
 if(parsed.invalid||parsed.entry.form!=='person_id')throw refuse('invalid','invalid_person_segment');
 const requestedId=parsed.entry.input,found=await resolvePersonInput(env,parsed.entry);
 if(found.verdict==='resolved'||found.verdict==='redirected')return {personId:found.personId,requestedId,redirected:found.personId!==requestedId};
 if(found.verdict==='unknown')throw refuse('absent','person_has_no_record');
 throw refuse(found.verdict==='invalid'?'invalid':'unavailable',found.reason||'person_read_unavailable');
}
// The identity alone, for the HTML document (src/person-document-route.js): {verdict, requestedId?, personId?, reason?}, never throws. No name, credit or fact is read.
// Both outcomes that change an HTTP status, `absent` and `redirected`, are proven under one unmoved Person authority.
export async function personPageIdentity(rawEnv,segment){
 try{
  const gate=await opening(rawEnv),env=gate.env;
  let answer;
  try{const who=await identify(env,segment);answer={verdict:who.redirected?'redirected':'found',requestedId:who.requestedId,personId:who.personId};}
  catch(error){if(!(error instanceof Refusal))throw error;answer={verdict:error.verdict,reason:error.reason};}
  await still(gate);
  return answer;
 }catch(error){return {verdict:'unavailable',reason:error instanceof Refusal?error.reason:personFaultReason(error)};}
}
const head=(person,rest)=>person.redirected?{requestedId:person.requestedId,personId:person.personId,...rest}:{personId:person.personId,...rest};

// ---- detail ----
// One pass over this Person's credits. `films` counts distinct canonical Films in any role; a credit of a retired Film makes both counts unknown (it may name a Film already counted).
const countersSql=watched=>'SELECT COUNT(*) AS films,SUM('+(watched?watchedFilmSql(PERSON_FILM_ID_SQL):'0')+') AS watched,SUM(EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)) AS retired FROM (SELECT DISTINCT film_id AS id FROM film_person_credit_record WHERE person_id=?) f';
async function counters(env,personId){
 const db=database(env),before=await readFactAuthorities(env);
 const count=watched=>one(db,countersSql(watched),[personId]);
 let watched=before.personal.ok,row;
 try{row=await count(watched);}
 catch{watched=false;try{row=await count(false);}catch{return {films:null,watched:null};}}
 if(!row||Number(row.retired)>0)return {films:null,watched:null};
 if(watched)watched=sameFactAuthorities({personal:before.personal},{personal:(await readFactAuthorities(env)).personal});
 return {films:Number(row.films),watched:watched?Number(row.watched??0):null};
}
const UNREAD_PORTRAIT=Object.freeze({status:'unavailable',reference:null,source:null,license:null,attribution:null,licenseUrl:null});
function portraitOf(portrait){
 if(!portrait)return {...UNREAD_PORTRAIT};
 return {status:portrait.status,reference:portrait.reference??null,source:portrait.source??null,license:text(portrait.license),attribution:text(portrait.attribution),licenseUrl:text(portrait.licenseUrl)};
}
export async function personPageDetail(rawEnv,segment){
 const contract=PERSON_PAGE_DETAIL_CONTRACT;
 try{
  const gate=await opening(rawEnv),env=gate.env,who=await identify(env,segment);
  const [person,counts]=await Promise.all([readCanonicalPerson(env,who.personId,{portraitOptional:true}),counters(env,who.personId)]);
  if(!person.found||person.id!==who.personId)throw refuse('unavailable','person_moved');
  await still(gate);
  return reply(contract,who.redirected?'redirected':'found',head(who,{person:{personId:person.id,name:text(person.name.value),originalName:text(person.name.original),roles:person.roles,counters:counts,portrait:portraitOf(person.portrait)}}));
 }catch(error){return refusalOf(contract,error);}
}

// ---- filmography ----
const flag=(params,name)=>{const value=params.get(name);if(value===null||value==='')return false;if(value==='1')return true;throw refuse('invalid','invalid_'+name);};
const choice=(params,name,allowed)=>{const value=params.get(name);if(value===null||value==='')return null;if(allowed.includes(value))return value;throw refuse('invalid','invalid_'+name);};
export function parseFilmographyQuery(params){
 const limitText=params.get('limit')||String(PERSON_PAGE_DEFAULT_LIMIT);
 const limit=/^\d{1,3}$/.test(limitText)?Number(limitText):0;
 if(limit<1||limit>PERSON_PAGE_MAX_LIMIT)throw refuse('invalid','invalid_limit');
 const query={role:choice(params,'role',['actor','director']),status:choice(params,'status',['watched','unmarked']),watchlist:flag(params,'watchlist'),programme:flag(params,'programme'),order:choice(params,'order',['new','old'])||'new',limit,cursor:params.get('cursor')||null};
 // Everything that decides WHICH films a cursor walks and in what order (the role is bound by the cursor itself).
 return {...query,scope:[query.order,query.status||'',query.watchlist?'l':'',query.programme?'p':''].join('.')};
}
// The predicates of the request, or a refusal when the authority of one cannot be read.
async function filtersOf(env,query,authorities,nowMs){
 const filters=[];
 let programme=null;
 if(query.status){
  if(!authorities.personal.ok)throw refuse('unavailable',authorities.personal.reason);
  filters.push({sql:(query.status==='unmarked'?'NOT ':'')+watchedFilmSql(PERSON_FILM_ID_SQL)});
 }
 if(query.watchlist){
  if(!authorities.watchlist.ok)throw refuse('unavailable',authorities.watchlist.reason);
  filters.push({sql:watchlistFilmSql(PERSON_FILM_ID_SQL)});
 }
 if(query.programme){
  programme=await readProgrammeSet(env,{nowMs});
  if(programme.state==='unavailable')throw refuse('unavailable','programme_unavailable');
  filters.push({sql:filmInJsonSql(PERSON_FILM_ID_SQL),params:[JSON.stringify(programme.filmIds)]});
 }
 return {filters,authorities,programme};
}
const FILM_ROWS_SQL='SELECT f.id AS film_id,f.original_title,m.poster,m.genres_json FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))';
const genresOf=value=>{try{const list=JSON.parse(value);return Array.isArray(list)?list:[];}catch{return [];}};
// AIR-1030. The directors of the page Films in ONE statement with one bind: the source order of the canonical credit selection (legacy rows first), one row per holder, at most
// PERSON_PAGE_DIRECTOR_CAP per Film; the name is the shared credit name policy (canonicalCreditName), as on the Film page. A holder without a usable name is left out.
export const PERSON_PAGE_DIRECTOR_CAP=3;
const CREDIT_ORDER="CASE WHEN c.source='legacy' THEN 0 ELSE 1 END,c.source_ordinal,c.record_id,c.source";
const DIRECTORS_SQL=`SELECT u.film_id,NULL AS name,${PERSON_NAME_FACTS_SQL('u.person_id')} AS name_facts,${PERSON_ORIGINAL_SQL('u.person_id')} AS original FROM (SELECT film_id,person_id,ROW_NUMBER() OVER (PARTITION BY film_id ORDER BY sr,source_ordinal,record_id,source) AS ordinal FROM (SELECT c.film_id,r.person_id,CASE WHEN c.source='legacy' THEN 0 ELSE 1 END AS sr,c.source_ordinal,c.record_id,c.source,ROW_NUMBER() OVER (PARTITION BY c.film_id,r.person_id ORDER BY ${CREDIT_ORDER}) AS first FROM film_person_credit_record c INNER JOIN person_record r ON r.record_id=c.record_id WHERE c.role='director' AND c.film_id IN (SELECT value FROM json_each(?))) WHERE first=1) u WHERE u.ordinal<=${PERSON_PAGE_DIRECTOR_CAP} ORDER BY u.film_id,u.ordinal`;
async function directorsOf(env,ids){
 const names=new Map(ids.map(id=>[id,[]]));
 for(const row of await many(database(env),DIRECTORS_SQL,[JSON.stringify(ids)])){const name=text(canonicalCreditName(row,declaredLanguage).name);if(name)names.get(row.film_id).push(name);}
 return names;
}
// The Letterboxd link facts: only trusted, non-conflicting claims, and only when a scheme names exactly one value. Never derived from a title.
const LINK_CLAIMS_SQL="SELECT film_id,scheme,MIN(value) AS value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND scheme IN ('letterboxd','tmdb') GROUP BY film_id,scheme HAVING COUNT(*)=1 AND MIN(trusted)=1 AND MAX(conflicting)=0";
async function linksOf(env,ids){
 const links=new Map();
 for(const claim of await many(database(env),LINK_CLAIMS_SQL,[JSON.stringify(ids)]))links.set(claim.film_id,{...links.get(claim.film_id),[claim.scheme]:claim.value});
 return links;
}
function titleOf(entry){
 if(entry?.tier==='owner_conflict')return {title:null,titleState:'title_conflict'};
 return text(entry?.value)?{title:entry.value,titleState:'resolved'}:{title:null,titleState:'title_missing'};
}
const NO_PREDICTION=Object.freeze({predictedRating:null,probability4Plus:null,confidence:null});
const UNREAD_PREDICTION=Object.freeze({state:'unavailable',...NO_PREDICTION});
const orNull=promise=>promise.catch(()=>null);
// The facts of a page of Films, shared by the filmography and the /films cards: Map-free `of(filmId)` in the order of the public row, and the programme set the marks came from.
// `rows` is the FILM_ROWS_SQL read of the same ids; `directors` is false where no canonical Person read is allowed.
async function factsOf(env,ids,rows,{authorities,programme,nowMs,predictions,directors=true}){
 const [byId,personal,listed,marks,forecast,named,links]=await Promise.all([rows,
  readPersonalMarks(env,ids),readWatchlistMarks(env,ids,authorities),programme||readProgrammeMarks(env,ids,{nowMs}),
  predictions?orNull(rows.then(byId=>predictions(ids.map(filmId=>({filmId,genres:genresOf(byId.get(filmId)?.genres_json)}))))):null,
  directors?orNull(directorsOf(env,ids)):null,orNull(linksOf(env,ids)),
 ]);
 const of=filmId=>({directors:named?.get(filmId)??null,genres:genresOf(byId.get(filmId)?.genres_json).filter(text),letterboxdLid:links?.get(filmId)?.letterboxd??null,tmdbId:links?.get(filmId)?.tmdb??null,
  ...personal.get(filmId),prediction:forecast?.get(filmId)||{...UNREAD_PREDICTION},watchlist:listed.get(filmId),programme:marks.marks.get(filmId)??null});
 return {programme:marks,of};
}
const filmRowsOf=(env,ids)=>many(database(env),FILM_ROWS_SQL,[JSON.stringify(ids)]).then(list=>new Map(list.map(row=>[row.film_id,row])));
async function filmsOf(env,page,options){
 const ids=page.map(film=>film.filmId);
 if(!ids.length)return {films:[],programme:options.programme||{state:'complete'}};
 const filmRows=filmRowsOf(env,ids);
 const [rows,titled,facts]=await Promise.all([filmRows,orNull(canonicalDisplayTitles(env,ids)),factsOf(env,ids,filmRows,options)]);
 return {programme:facts.programme,films:page.map(({filmId,roles,year})=>{
  const row=rows.get(filmId);
  return {filmId,roles,...(titled?titleOf(titled.titles.get(filmId)):{title:null,titleState:'unavailable'}),originalTitle:text(row?.original_title),year,poster:text(row?.poster),...facts.of(filmId)};
 })};
}

// ---- the card facts of /films (AIR-1035) ----
//   GET|HEAD /api/catalog/film-cards?id=<filmId>[&id=…]   `film-cards/1`
// The facts beside the `film-search/1` items of one page: the caller already holds title, original title, year and poster, so none is read or answered here.
// Bounded by FILM_CARDS_MAX ids; every statement is keyed by those ids. Directors need the canonical Person authority and are `null` without it.
export const FILM_CARDS_CONTRACT='film-cards/1';
export const FILM_CARDS_MAX=PROGRAMME_MARKS_MAX;
const FILM_CARD_ID=/^film:[\x21-\x7e]{1,200}$/;
export async function filmCardFacts(rawEnv,params,{predictions=null,nowMs=Date.now()}={}){
 const contract=FILM_CARDS_CONTRACT;
 try{
  const ids=[...new Set(params.getAll('id'))];
  if(!ids.length||ids.length>FILM_CARDS_MAX||!ids.every(id=>FILM_CARD_ID.test(id)))throw refuse('invalid','invalid_id');
  const gate=await orNull(opening(rawEnv)),env=gate?.env??rawEnv,authorities=await readFactAuthorities(env);
  const facts=await factsOf(env,ids,filmRowsOf(env,ids),{authorities,nowMs,predictions,directors:!!gate});
  const [factsNow,moved]=await Promise.all([readFactAuthorities(env),gate?gate.unmoved().then(same=>!same):false]);
  if(!sameFactAuthorities(authorities,factsNow))throw refuse('unavailable','film_facts_moved');
  if(moved)throw refuse('unavailable','person_authority_moved');
  return reply(contract,'found',{films:ids.map(filmId=>({filmId,...facts.of(filmId)})),programme:programmeState(facts.programme)});
 }catch(error){return refusalOf(contract,error);}
}

// `deps.predictions([{filmId,genres}])` -> Map(filmId -> prediction mark) | null; the Worker passes the one prediction reader (filmPredictionMarks below). Without it every mark is `unavailable`.
export async function personPageFilmography(rawEnv,segment,params,{predictions=null,nowMs=Date.now()}={}){
 const contract=PERSON_PAGE_FILMOGRAPHY_CONTRACT;
 try{
  const query=parseFilmographyQuery(params),gate=await opening(rawEnv),env=gate.env;
  // The fact authorities open here, before any fact is read, beside the identity they do not depend on (the read never throws).
  const factsOpen=readFactAuthorities(env);
  let who;
  // A cursor whose Person is gone is stale, not a proven absence of the Person the walk started with.
  try{who=await identify(env,segment);}catch(error){if(query.cursor&&error instanceof Refusal&&error.verdict==='absent')throw refuse('unavailable','person_cursor_stale');throw error;}
  const facts=await filtersOf(env,query,await factsOpen,nowMs);
  const page=await readPersonFilmsByYear(env,{personId:who.personId,role:query.role,order:query.order,limit:query.limit,cursor:query.cursor,scope:query.scope,filters:facts.filters});
  if(!page.found||page.moved||page.id!==who.personId)throw refuse('unavailable','person_moved');
  const {films,programme}=await filmsOf(env,page.films,{...facts,nowMs,predictions});
  // Both closing fences run after the last content read; they do not depend on each other.
  const [factsNow,person]=await Promise.all([readFactAuthorities(env),still(gate).then(()=>null,error=>error)]);
  if(!sameFactAuthorities(facts.authorities,factsNow))throw refuse('unavailable','film_facts_moved');
  if(person)throw person;
  return reply(contract,who.redirected?'redirected':'found',head(who,{order:query.order,films,...(page.nextCursor?{next:page.nextCursor}:{}),programme:programmeState(programme)}));
 }catch(error){return refusalOf(contract,error);}
}

// ---- statistics over the whole filmography (AIR-1020) ----
export const PERSON_PAGE_STATS_CONTRACT='person-stats/1';
export const PERSON_PAGE_TO_WATCH_CONTRACT='person-to-watch/1';
const TO_WATCH_TITLES=3;
// The same gate, identity, fact and membership fences as a filmography page; `build(env,who,authorities,films)` reads the body between them.
async function overFilmography(contract,rawEnv,segment,filtersFor,build){
 try{
  const gate=await opening(rawEnv),env=gate.env,factsOpen=readFactAuthorities(env),who=await identify(env,segment);
  const facts=await filtersFor(env,await factsOpen);
  const all=await readAllPersonFilms(env,{personId:who.personId,filters:facts.filters});
  if(!all.found||all.moved||all.id!==who.personId)throw refuse('unavailable','person_moved');
  if(all.tooLarge)throw refuse('unavailable','person_filmography_too_large');
  const body=await build(env,facts,all.films);
  const [factsNow,person]=await Promise.all([readFactAuthorities(env),still(gate).then(()=>null,error=>error)]);
  if(!sameFactAuthorities(facts.authorities,factsNow))throw refuse('unavailable','film_facts_moved');
  if(person)throw person;
  return reply(contract,who.redirected?'redirected':'found',head(who,body));
 }catch(error){return refusalOf(contract,error);}
}
// Titles of a handful of Films, in the given order.
async function namedFilms(env,filmIds){
 if(!filmIds.length)return [];
 const [rows,titled]=await Promise.all([many(database(env),FILM_ROWS_SQL,[JSON.stringify(filmIds)]).then(list=>new Map(list.map(row=>[row.film_id,row]))),orNull(canonicalDisplayTitles(env,filmIds))]);
 return filmIds.map(filmId=>({filmId,...(titled?titleOf(titled.titles.get(filmId)):{title:null,titleState:'unavailable'}),originalTitle:text(rows.get(filmId)?.original_title)}));
}
const unreadWatched=mark=>mark.watched.mark!=='watched'&&mark.watched.coverage!=='complete';
// `watched.watched` and `ratings` are null when Personal cannot be read. `uncertain`: films without a watched mark whose facts are not complete (not proven unwatched).
// `ratings.unread`: films whose rating is not known and not proven absent. The histogram has ten half-star buckets, 0.5 to 5.
export async function personPageStats(rawEnv,segment){
 return overFilmography(PERSON_PAGE_STATS_CONTRACT,rawEnv,segment,async(env,authorities)=>({authorities,filters:[]}),async(env,{authorities},films)=>{
  const ids=films.map(film=>film.filmId),marks=authorities.personal.ok?await readPersonalMarks(env,ids):null;
  const list=marks?ids.map(id=>marks.get(id)):[];
  // Not one Film could be read: the whole Personal answer is unknown, not a row of zeros.
  if(!marks||ids.length&&list.every(mark=>mark.watched.mark==='unavailable'))return {watched:{films:ids.length,watched:null,uncertain:null},ratings:null};
  const watched={films:ids.length,watched:list.filter(mark=>mark.watched.mark==='watched').length,uncertain:list.filter(unreadWatched).length};
  const rated=ids.map(filmId=>({filmId,mark:marks.get(filmId)})).filter(item=>item.mark.rating.state==='rated').map(item=>({filmId:item.filmId,value:item.mark.rating.value}));
  const unread=list.filter(mark=>mark.rating.state==='unavailable'||mark.rating.state==='none'&&mark.watched.coverage!=='complete').length;
  const histogram=Array(10).fill(0);
  for(const {value} of rated)histogram[Math.min(9,Math.max(0,Math.round(value*2)-1))]++;
  const extreme=pick=>{
   if(!rated.length)return null;
   const value=pick(...rated.map(item=>item.value)),tied=rated.filter(item=>item.value===value);
   return {value,filmId:tied[0].filmId,more:tied.length-1};
  };
  const best=extreme(Math.max),worst=extreme(Math.min);
  const titles=new Map((await namedFilms(env,[...new Set([best,worst].filter(Boolean).map(item=>item.filmId))])).map(film=>[film.filmId,film]));
  const withFilm=item=>item&&{value:item.value,more:item.more,film:titles.get(item.filmId)};
  return {watched,ratings:{count:rated.length,average:rated.length?rated.reduce((sum,item)=>sum+item.value,0)/rated.length:null,unread,histogram,best:withFilm(best),worst:withFilm(worst)}};
 });
}
// Exactly the filmography filters `status=unmarked&programme=1` (filtersOf), counted whole.
export async function personPageToWatch(rawEnv,segment,{nowMs=Date.now()}={}){
 return overFilmography(PERSON_PAGE_TO_WATCH_CONTRACT,rawEnv,segment,(env,authorities)=>filtersOf(env,{status:'unmarked',watchlist:false,programme:true},authorities,nowMs),async(env,{programme},films)=>{
  const ids=films.map(film=>film.filmId),marks=await readPersonalMarks(env,ids);
  return {count:ids.length,uncertain:ids.filter(id=>unreadWatched(marks.get(id))).length,films:await namedFilms(env,ids.slice(0,TO_WATCH_TITLES)),programme:programmeState(programme)};
 });
}

// ---- the prediction mark of canonical Films, over the existing scoped prediction reader (src/prediction-view-reader.js) ----
// `scope` is that reader's selection at the `film_id` route, or null at any other route: then nothing is proven (`null`, every mark `unavailable`) and the legacy index is never substituted.
// `freshnessOf(recovery)` is the one currency rule of the Worker (predictionFreshnessWith). The reader is keyed by storage ids, so a Film is asked under one of its own trusted claims and the answer must name that Film.
const CLAIMS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd') ORDER BY film_id,scheme DESC,value";
const storageKey=claim=>claim.scheme==='tmdb'?(/^[1-9]\d{0,11}$/.test(claim.value)?'tmdb_'+claim.value:null):claim.value;
const finite=value=>Number.isFinite(value)?value:null;
export async function filmPredictionMarks(env,films,{scope,freshnessOf}){
 if(!scope)return null;
 const keys=new Map();
 for(const claim of await many(database(env),CLAIMS_SQL,[JSON.stringify(films.map(film=>film.filmId))])){const key=storageKey(claim);if(key&&!keys.has(claim.film_id))keys.set(claim.film_id,key);}
 const answer=await scope.read([...new Set(keys.values())]),marks=new Map();
 const of=film=>answer.byKey[keys.get(film.filmId)];
 const present=films.filter(film=>of(film)?.state==='present'&&of(film).filmId===film.filmId&&of(film).entry?.prediction&&of(film).fingerprintState!=='unknown');
 const freshness=present.length?await freshnessOf(await scope.recovery()):null;
 for(const film of films){
  const state=of(film);
  if(state?.state==='absent'&&state.filmId===film.filmId)marks.set(film.filmId,{state:'none',...NO_PREDICTION});
  else if(present.includes(film)){
   const {prediction}=state.entry;
   marks.set(film.filmId,{state:freshness.indexed(state.entry,{id:keys.get(film.filmId),genres:film.genres})?'current':'stale',predictedRating:finite(prediction.predictedRating),probability4Plus:finite(prediction.probability4Plus),confidence:text(prediction.confidence)});
  }
  else marks.set(film.filmId,{...UNREAD_PREDICTION});
 }
 await scope.still();
 return marks;
}
