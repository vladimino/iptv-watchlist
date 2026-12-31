// AIR-997 / ADR 0271 decisions 3, 5 and 7: the public read API of ONE Person. Exact answers: docs/reference/api/catalog.md, "Frozen response shapes".
//
//   GET|HEAD /api/catalog/person/<segment>                `person-detail/1`       header, roles, counters, portrait
//   GET|HEAD /api/catalog/person/<segment>/filmography    `person-filmography/1`  ?role ?status ?watchlist ?programme ?anticipated ?started ?genre ?min_prediction ?order ?limit ?cursor
//   GET|HEAD /api/catalog/person/<segment>/stats          `person-stats/1`        watched progress and my ratings over the WHOLE filmography (AIR-1020)
//   GET|HEAD /api/catalog/person/<segment>/to-watch       `person-to-watch/1`     unmarked films of the current programme; separate because the window read is slow
//
// It only reads D1: no write, no repair, no R2, no provider, and it never touches the derived Person search index (an unnamed Person opens here too).
// - `<segment>` is a canonical Person id or a role id, percent-encoded once. A source key (`tmdb_person:…`) is an Admin input and is `invalid` here, so the frozen shape needs no `ambiguous`.
// - Only `canonical_person_authority.mode='canonical'` is served; anything else is `unavailable`, never another store.
// - The Person, its films and their order come from the S7 reader; the facts from src/person-film-facts.js. A mark that cannot be read is its typed `unavailable`/null on a normal answer; a FILTER whose
//   authority cannot be read refuses the request, because an empty list would be a false statement.
// - Unfiltered, the programme marks are read for the Films of the page only. With `programme=1` the whole pinned window decides (ADR 0271 decision 3), and it refuses when that window cannot be read.
import {notRemoved,removalAware} from './film-removal-sql.js';
import {database,many,one,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,fillCreditNames,personNameTablePresent,storedCreditSelection} from './film-person-authority.js';
import {canonicalCreditName} from './domain/canonical-person-read-model.js';
import {declaredLanguage} from './localization-resolution.js';
import {openPersonGate,readCanonicalPerson} from './canonical-person-reader.js';
import {PERSON_FILM_ID_SQL,readAllPersonFilms,readPersonFilmsByYear} from './person-filmography-reader.js';
import {listAnticipated} from './film-anticipation.js';
import {rarityByFilm} from './airing-rarity-read.js';
import {readCountriesByFilm,readPersonCharacters} from './film-tmdb-detail.js';
import {compareFilmSearchText,genreKey,genresOf as genreNamesOf,startedFilmsStatement} from './film-search-reader.js';
import {normalizeFilmSearchText} from './domain/film-search.js';
import {displayTitles as canonicalDisplayTitles,resolveRedirects,canonicalReaderMode} from './canonical-read-model.js';
import {personFaultReason,resolvePersonInput} from './person-search-reader.js';
import {personDetailEntry} from './person-detail-route.js';
import {holderSql} from './canonical-person-key.js';
import {latinNameOf,nameSlug,personAddresses,personPaths,withPersonPaths} from './person-path.js';
export {latinNameOf};
import {listStartedIds,readAuthority as readStartedAuthority} from './started-d1.js';
import {PROGRAMME_MARKS_MAX,UNREAD_PERSONAL,filmInJsonSql,programmeState,readFactAuthorities,readPersonalMarks,readProgrammeMarks,readProgrammeSet,readWatchlistMarks,sameFactAuthorities,watchedFilmSql,watchlistFilmSql} from './person-film-facts.js';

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
// ---- addresses (AIR-1317) ----
// Canonical: `/person/<tmdb number>-<name>` (the number decides, the name is decoration), `/person/<tmdb number>` without a Latin name, and the Letterboxd slug for a Person with no TMDB number.
// Also accepted: `tmdb:<number>`, a slug, and the former encoded Person or role id.
const NUMBER_SEGMENT=/^(?:tmdb:)?([1-9]\d{0,11})(?:-[a-z0-9-]*)?$/,SLUG_SEGMENT=/^[a-z0-9_-]+$/,SLUG_RECORD=/^person:(?:actor|director)\/([a-z0-9_-]+)$/;
const tmdbEntry=value=>({form:'tmdb_person',input:'tmdb_person:'+value,scheme:'tmdb_person',value});
// The Person holding a TMDB number, by the one holder rule (ADR 0242), in one statement; null when nobody or several do.
const HOLDER_SQL='SELECT '+holderSql('k')+" AS person_id FROM (SELECT 'tmdb_person' AS scheme,? AS value) k";
// The address without a name: `/person/<number>`, else the slug of a record, else the encoded id (src/person-path.js, shared with every link of the site).
const addressOf=async(env,personId)=>(await personAddresses(env,[personId],{names:false})).get(personId);
async function identifyAlias(env,segment){
 let decoded;try{decoded=decodeURIComponent(segment);}catch{return null;}
 const number=NUMBER_SEGMENT.exec(decoded)?.[1];
 if(number){const holder=(await one(database(env),HOLDER_SQL,[number]))?.person_id;return {entry:holder?{form:'person_id',input:holder}:tmdbEntry(number)};}
 if(!SLUG_SEGMENT.test(decoded))return null;
 const rows=await many(database(env),'SELECT DISTINCT person_id FROM person_record WHERE record_id IN (?,?) LIMIT 2',['person:actor/'+decoded,'person:director/'+decoded]);
 if(!rows.length)throw refuse('absent','person_has_no_record');
 if(rows.length>1)throw refuse('invalid','ambiguous_person_segment');
 return {entry:{form:'person_id',input:rows[0].person_id}};
}
// Segment -> {personId, requestedId, redirected}. A role id is a record id: it answers `redirected` when another Person id holds that record now.
async function identify(env,segment){
 const alias=typeof segment==='string'&&segment.length<=1024?await identifyAlias(env,segment):null,parsed=alias??personDetailEntry(segment);
 if(parsed.invalid||(!alias&&parsed.entry.form!=='person_id'))throw refuse('invalid','invalid_person_segment');
 const found=await resolvePersonInput(env,parsed.entry);
 // A number or a slug is an address, not an id: it answers `found`, never `redirected`.
 const requestedId=parsed.entry.form==='person_id'?parsed.entry.input:found.personId;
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
  try{
   const who=await identify(env,segment),{number,path}=await addressOf(env,who.personId);
   // The name part is not read here: an address with the right number (or the right slug) is already this Person's, and the page rewrites it.
   const canonical=number?NUMBER_SEGMENT.exec(segment)?.[1]===number&&!segment.startsWith('tmdb'):path==='/person/'+segment;
   answer={verdict:who.redirected?'redirected':'found',requestedId:who.requestedId,personId:who.personId,path,canonical};
  }
  catch(error){if(!(error instanceof Refusal))throw error;answer={verdict:error.verdict,reason:error.reason};}
  await still(gate);
  return answer;
 }catch(error){return {verdict:'unavailable',reason:error instanceof Refusal?error.reason:personFaultReason(error)};}
}
const head=(person,rest)=>person.redirected?{requestedId:person.requestedId,personId:person.personId,...rest}:{personId:person.personId,...rest};

// ---- detail ----
// One pass over this Person's credits. `films` counts distinct canonical Films in any role; a credit of a retired Film makes both counts unknown (it may name a Film already counted).
const countersSql=watched=>'SELECT COUNT(*) AS films,SUM('+(watched?watchedFilmSql(PERSON_FILM_ID_SQL):'0')+') AS watched,SUM(EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)) AS retired FROM (SELECT DISTINCT film_id AS id FROM film_person_credit_record c WHERE c.person_id=? AND '+notRemoved('c.film_id')+') f';
export async function readPersonCounters(env,personId){
 const db=database(env),before=await readFactAuthorities(env);
 const count=watched=>removalAware(sql=>one(db,sql(countersSql(watched)),[personId]));
 let watched=before.personal.ok,row;
 try{row=await count(watched);}
 catch{watched=false;try{row=await count(false);}catch{return {films:null,watched:null};}}
 if(!row||Number(row.retired)>0)return {films:null,watched:null};
 if(watched)watched=sameFactAuthorities({personal:before.personal},{personal:(await readFactAuthorities(env)).personal});
 return {films:Number(row.films),watched:watched?Number(row.watched??0):null};
}
// The same film count for a page of People (AIR-1310, the Admin search rows): one indexed statement over their credits. -> Map(personId -> films); a count a retired Film makes unknown, or unread, is absent.
export async function readPersonFilmCounts(env,ids){
 if(!ids.length)return new Map();
 const db=database(env),sql='SELECT j.value AS id,COUNT(DISTINCT c.film_id) AS films,SUM(EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=c.film_id)) AS retired FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.person_id=j.value WHERE '+notRemoved('c.film_id')+' GROUP BY j.value';
 const rows=await removalAware(text=>many(db,text(sql),[JSON.stringify(ids)]));
 return new Map(rows.filter(row=>!Number(row.retired)).map(row=>[row.id,Number(row.films)]));
}
const UNREAD_PORTRAIT=Object.freeze({status:'unavailable',reference:null,source:null,license:null,attribution:null,licenseUrl:null});
function portraitOf(portrait){
 if(!portrait)return {...UNREAD_PORTRAIT};
 return {status:portrait.status,reference:portrait.reference??null,source:portrait.source??null,license:text(portrait.license),attribution:text(portrait.attribution),licenseUrl:text(portrait.licenseUrl)};
}
// The Latin spelling of the header, the Admin card rule: some Persons keep a Russian spelling as the original, then a stored Latin name is taken (not an aka if there is another).
export async function personPageDetail(rawEnv,segment){
 const contract=PERSON_PAGE_DETAIL_CONTRACT;
 try{
  const gate=await opening(rawEnv),env=gate.env,who=await identify(env,segment);
  const [person,counts,address]=await Promise.all([readCanonicalPerson(env,who.personId,{portraitOptional:true}),readPersonCounters(env,who.personId),addressOf(env,who.personId)]);
  if(!person.found||person.id!==who.personId)throw refuse('unavailable','person_moved');
  const latinName=latinNameOf(person.name.original,person.aliases),slug=address.number?nameSlug(latinName):'';
  await still(gate);
  return reply(contract,who.redirected?'redirected':'found',head(who,{person:{personId:person.id,path:slug?address.path+'-'+slug:address.path,name:text(person.name.value),originalName:text(person.name.original),latinName,roles:person.roles,...(person.gender?{gender:person.gender}:{}),counters:counts,portrait:portraitOf(person.portrait)}}));
 }catch(error){return refusalOf(contract,error);}
}

// ---- filmography ----
const flag=(params,name)=>{const value=params.get(name);if(value===null||value==='')return false;if(value==='1')return true;throw refuse('invalid','invalid_'+name);};
const choice=(params,name,allowed)=>{const value=params.get(name);if(value===null||value==='')return null;if(allowed.includes(value))return value;throw refuse('invalid','invalid_'+name);};
// The forecast presets of the home page («Прогноз»).
const PREDICTION_PRESETS=['3.5','4','4.5'];
function genreParam(params){
 const value=params.get('genre');
 if(value===null||value==='')return null;
 const genre=normalizeFilmSearchText(value);
 if(!genre||value.length>60)throw refuse('invalid','invalid_genre');
 return genre;
}
export function parseFilmographyQuery(params){
 const limitText=params.get('limit')||String(PERSON_PAGE_DEFAULT_LIMIT);
 const limit=/^\d{1,3}$/.test(limitText)?Number(limitText):0;
 if(limit<1||limit>PERSON_PAGE_MAX_LIMIT)throw refuse('invalid','invalid_limit');
 const query={role:choice(params,'role',['actor','director']),status:choice(params,'status',['watched','unmarked']),watchlist:flag(params,'watchlist'),programme:flag(params,'programme'),anticipated:flag(params,'anticipated'),started:flag(params,'started'),genre:genreParam(params),minPrediction:Number(choice(params,'min_prediction',PREDICTION_PRESETS))||null,order:choice(params,'order',['new','old','rating','title'])||'new',limit,cursor:params.get('cursor')||null};
 // Everything that decides WHICH films a cursor walks and in what order (the role is bound by the cursor itself).
 const extra=[query.anticipated?'a':'',query.started?'s':'',query.genre??'',query.minPrediction??''];
 return {...query,scope:[query.order,query.status||'',query.watchlist?'l':'',query.programme?'p':'',...(extra.some(Boolean)?extra:[])].join('.')};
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
 // «Особо жду»: the active subscriptions, by the one predicate of film-anticipation.js, as on /films.
 if(query.anticipated){
  let items;
  try{items=await listAnticipated(env);}catch{throw refuse('unavailable','anticipation_unavailable');}
  filters.push({sql:filmInJsonSql(PERSON_FILM_ID_SQL),params:[JSON.stringify(items.map(item=>item.filmId))]});
 }
 // «Начатые»: the Films with a «Начал просмотр» mark, matched by the statement of /films; only the d1 mark store answers.
 if(query.started){
  const read=await orNull(readStartedAuthority(env).then(state=>state.state==='d1'?listStartedIds(env):null));
  if(!read?.ok)throw refuse('unavailable','started_unavailable');
  const statement=startedFilmsStatement(read.ids);
  filters.push({sql:PERSON_FILM_ID_SQL+' IN ('+statement.sql+')',params:statement.params});
 }
 return {filters,authorities,programme};
}
const FILM_ROWS_SQL='SELECT f.id AS film_id,f.original_title,m.poster,m.genres_json,m.runtime,'+notRemoved('f.id')+' AS live FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))';
const genresOf=value=>{try{const list=JSON.parse(value);return Array.isArray(list)?list:[];}catch{return [];}};
// AIR-1030. The directors of the page Films in ONE statement with one bind: the source order of the canonical credit selection (legacy rows first), one row per holder, at most
// PERSON_PAGE_DIRECTOR_CAP per Film; the name is the shared credit name policy (canonicalCreditName), as on the Film page. A holder without a usable name is left out.
export const PERSON_PAGE_DIRECTOR_CAP=3;
const CREDIT_ORDER="CASE WHEN c.source='legacy' THEN 0 ELSE 1 END,c.source_ordinal,c.record_id,c.source";
const creditsSql=(role,cap)=>`SELECT u.film_id,u.person_id,NULL AS name,${PERSON_NAME_FACTS_SQL('u.person_id')} AS name_facts,${PERSON_ORIGINAL_SQL('u.person_id')} AS original FROM (SELECT film_id,person_id,ROW_NUMBER() OVER (PARTITION BY film_id ORDER BY sr,source_ordinal,record_id,source) AS ordinal FROM (SELECT c.film_id,r.person_id,CASE WHEN c.source='legacy' THEN 0 ELSE 1 END AS sr,c.source_ordinal,c.record_id,c.source,ROW_NUMBER() OVER (PARTITION BY c.film_id,r.person_id ORDER BY ${CREDIT_ORDER}) AS first FROM film_person_credit_record c INNER JOIN person_record r ON r.record_id=c.record_id WHERE c.role='${role}' AND c.film_id IN (SELECT value FROM json_each(?))) WHERE first=1) u WHERE u.ordinal<=${cap} ORDER BY u.film_id,u.ordinal`;
// ADR 0334: the same holders with their stored names; a second read derives only the holders without a row.
const storedCreditsSql=(role,cap)=>storedCreditSelection(`SELECT u.film_id,u.person_id,u.ordinal,NULL AS name,NULL AS name_facts,NULL AS original FROM (SELECT film_id,person_id,ROW_NUMBER() OVER (PARTITION BY film_id ORDER BY sr,source_ordinal,record_id,source) AS ordinal FROM (SELECT c.film_id,r.person_id,CASE WHEN c.source='legacy' THEN 0 ELSE 1 END AS sr,c.source_ordinal,c.record_id,c.source,ROW_NUMBER() OVER (PARTITION BY c.film_id,r.person_id ORDER BY ${CREDIT_ORDER}) AS first FROM film_person_credit_record c INNER JOIN person_record r ON r.record_id=c.record_id WHERE c.role='${role}' AND c.film_id IN (SELECT value FROM json_each(?))) WHERE first=1) u WHERE u.ordinal<=${cap}`)+' ORDER BY c.film_id,c.ordinal';
const roleCredits=(role,cap)=>({sql:creditsSql(role,cap),stored:storedCreditsSql(role,cap)});
const DIRECTORS=roleCredits('director',PERSON_PAGE_DIRECTOR_CAP);
// Map(filmId -> {credited, people:[{holder,name,originalName}]}): `credited` counts holders with and without a usable name, `people` only the named ones.
async function creditRows(db,ids,{sql,stored}){
 const list=JSON.stringify(ids);
 if(!await personNameTablePresent(db))return many(db,sql,[list]);
 // The canonical credit table is the only representation this page reads.
 const complete=await fillCreditNames((text,params)=>many(db,text,params),(await many(db,stored,[list])).map(row=>({...row,canon:1})));
 if(complete.moved)throw new Error('person_names_moved');
 return complete.rows;
}
async function creditsOf(env,ids,credits){
 const found=new Map(ids.map(id=>[id,{credited:0,people:[]}]));
 for(const row of await creditRows(database(env),ids,credits)){const entry=found.get(row.film_id),credit=canonicalCreditName(row,declaredLanguage),name=text(credit.name);entry.credited++;if(name)entry.people.push({holder:row.person_id,name,originalName:text(row.stored_status!=null?row.stored_original:row.original)});}
 return found;
}
const directorsOf=async(env,ids)=>new Map([...await creditsOf(env,ids,DIRECTORS)].map(([id,entry])=>[id,entry.people]));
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
 const directed=directors?orNull(directorsOf(env,ids)):null;
 const [byId,personal,listed,marks,forecast,named,links,countries,paths]=await Promise.all([rows,
  readPersonalMarks(env,ids),readWatchlistMarks(env,ids,authorities),programme||readProgrammeMarks(env,ids,{nowMs}),
  predictions?orNull(rows.then(byId=>predictions(ids.map(filmId=>({filmId,genres:genresOf(byId.get(filmId)?.genres_json)}))))):null,
  directed,orNull(linksOf(env,ids)),orNull(readCountriesByFilm(env,ids)),
  // The addresses of those directors, read beside the other facts.
  Promise.resolve(directed).then(found=>personPaths(env,[...found?.values()??[]].flatMap(list=>list.map(person=>person.holder)))),
 ]);
 // `directorIds[i]` is the canonical Person of `directors[i]` (the holder of the credit record): a name is never matched to an identity. `directorPaths[i]` is its address.
 const of=filmId=>({directors:named?.get(filmId)?.map(person=>person.name)??null,directorIds:named?.get(filmId)?.map(person=>person.holder)??null,directorPaths:named?.get(filmId)?.map(person=>paths.get(person.holder)??null)??null,genres:genresOf(byId.get(filmId)?.genres_json).filter(text),letterboxdLid:links?.get(filmId)?.letterboxd??null,tmdbId:links?.get(filmId)?.tmdb??null,
  ...personal.get(filmId),prediction:forecast?.get(filmId)||{...UNREAD_PREDICTION},watchlist:listed.get(filmId),programme:marks.marks.get(filmId)??null,...(countries?.has(filmId)?{countries:countries.get(filmId)}:{}),...(byId.get(filmId)?.runtime>0?{runtime:byId.get(filmId).runtime}:{})});
 return {programme:marks,of,linksRead:!!links};
}
const filmRowsOf=(env,ids)=>removalAware(sql=>many(database(env),sql(FILM_ROWS_SQL),[JSON.stringify(ids)])).then(list=>new Map(list.map(row=>[row.film_id,row])));
// ADR 0322: `films[].rarity`, one keyed read for the page; no key while the projection gives no answer.
const withRarity=(films,rarity)=>rarity?films.map(film=>({...film,rarity:rarity.get(film.filmId)})):films;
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
  const filmRows=filmRowsOf(env,ids);
  const [facts,rarity]=await Promise.all([factsOf(env,ids,filmRows,{authorities,nowMs,predictions,directors:!!gate}),rarityByFilm(env,ids)]);
  // ADR 0311: a removed Film gets no card facts.
  const gone=new Set([...(await filmRows).values()].filter(row=>row.live!==undefined&&Number(row.live)===0).map(row=>row.film_id));
  const [factsNow,moved]=await Promise.all([readFactAuthorities(env),gate?gate.unmoved().then(same=>!same):false]);
  if(!sameFactAuthorities(authorities,factsNow))throw refuse('unavailable','film_facts_moved');
  if(moved)throw refuse('unavailable','person_authority_moved');
  const films=ids.filter(filmId=>!gone.has(filmId)).map(filmId=>({filmId,...facts.of(filmId)}));
  return reply(contract,'found',{films:withRarity(films,rarity),programme:programmeState(facts.programme)});
 }catch(error){return refusalOf(contract,error);}
}

// ---- genre, forecast and the sorted orders ----
// Both filters and both orders work over the WHOLE filtered filmography before the page is cut, with set reads keyed by its ids; an authority that cannot be read refuses, never empties the list.
const nullsLast=(a,b,by)=>a===null?b===null?0:1:b===null?-1:by(a,b);
// Tuples are [primary, year, filmId]. `rating`: my rating high to low, unrated or unknown last (never zero). `title`: the canonical display title, a Film without one last. Ties: year (new first), then id.
function sortComparator(order){
 const primary=order==='rating'?(a,b)=>nullsLast(a,b,(x,y)=>y-x):order==='title'?(a,b)=>nullsLast(a,b,compareFilmSearchText):()=>0;
 const year=order==='title'?()=>0:(a,b)=>nullsLast(a,b,(x,y)=>order==='old'?x-y:y-x);
 return (a,b)=>primary(a[0],b[0])||year(a[1],b[1])||compareFilmSearchText(a[2],b[2]);
}
const TITLE_BATCH=200,TITLE_KEY_MAX=160;
// The key of /films «По названию»: the folded display title, else the folded original title.
async function titleKeys(env,ids){
 const keys=new Map();
 try{
  const rows=await filmRowsOf(env,ids);
  for(let at=0;at<ids.length;at+=TITLE_BATCH){
   const {titles}=await canonicalDisplayTitles(env,ids.slice(at,at+TITLE_BATCH));
   for(const [filmId,entry] of titles){const {title}=titleOf(entry);keys.set(filmId,(normalizeFilmSearchText(title??'')||normalizeFilmSearchText(rows.get(filmId)?.original_title??'')).slice(0,TITLE_KEY_MAX)||null);}
  }
 }catch{throw refuse('unavailable','title_unavailable');}
 return keys;
}
function arrangement(env,query,{authorities,predictionRatings},outcome){
 const sorted=query.order==='rating'||query.order==='title';
 if(!sorted&&!query.genre&&!query.minPrediction)return null;
 if(query.order==='rating'&&!authorities.personal.ok)throw refuse('unavailable',authorities.personal.reason);
 return async all=>{
  let films=all;
  if(query.genre&&films.length){
   const wanted=genreKey(query.genre);
   const rows=await filmRowsOf(env,films.map(film=>film.filmId));
   films=films.filter(film=>genreNamesOf(rows.get(film.filmId)?.genres_json).map(genreKey).includes(wanted));
  }
  if(query.minPrediction&&films.length){
   const read=predictionRatings?await orNull(predictionRatings(films.map(film=>film.filmId))):null;
   // Nothing proven at all is a failed read, not an empty result.
   if(!read||read.unknown.size===films.length)throw refuse('unavailable','prediction_unavailable');
   if(films.some(film=>read.unknown.has(film.filmId)))outcome.predictions='incomplete';
   films=films.filter(film=>read.ratings.get(film.filmId)>=query.minPrediction);
  }
  let primary=()=>null;
  if(query.order==='title'){const keys=await titleKeys(env,films.map(film=>film.filmId));primary=filmId=>keys.get(filmId)??null;}
  if(query.order==='rating'&&films.length){
   const marks=await readPersonalMarks(env,films.map(film=>film.filmId));
   if(films.every(film=>marks.get(film.filmId).rating.state==='unavailable'))throw refuse('unavailable','personal_unavailable');
   primary=filmId=>{const {rating}=marks.get(filmId);return rating.state==='rated'?rating.value:null;};
  }
  const compare=sortComparator(query.order);
  return {compare,films:films.map(film=>({...film,sort:[primary(film.filmId),film.year,film.filmId]})).sort((a,b)=>compare(a.sort,b.sort))};
 };
}

// The predicted rating of canonical Films for the «Прогноз» filter, as the cards show it (a stale number counts, as on the home page). The scoped view reader, keyed by film.id in set reads.
// null at the `legacy` route; `unknown` holds the Films whose prediction is not proven either way.
export async function filmPredictionRatings(filmIds,{scope}){
 if(!scope)return null;
 const facts=await scope.readFilms(filmIds),ratings=new Map(),unknown=new Set();
 for(const filmId of filmIds){
  const fact=facts[filmId];
  if(fact?.state==='present'&&fact.fingerprintState!=='unknown'&&Number.isFinite(fact.prediction?.predictedRating))ratings.set(filmId,fact.prediction.predictedRating);
  else if(fact?.state!=='absent')unknown.add(filmId);
 }
 await scope.still();
 return {ratings,unknown};
}

// `deps.predictionRatings(filmIds)` -> filmPredictionRatings, passed by the Worker; without it the «Прогноз» filter is refused.
// `deps.predictions([{filmId,genres}])` -> Map(filmId -> prediction mark) | null; the Worker passes the one prediction reader (filmPredictionMarks below). Without it every mark is `unavailable`.
export async function personPageFilmography(rawEnv,segment,params,{predictions=null,predictionRatings=null,nowMs=Date.now()}={}){
 const contract=PERSON_PAGE_FILMOGRAPHY_CONTRACT;
 try{
  const query=parseFilmographyQuery(params),gate=await opening(rawEnv),env=gate.env;
  // The fact authorities open here, before any fact is read, beside the identity they do not depend on (the read never throws).
  const factsOpen=readFactAuthorities(env);
  let who;
  // A cursor whose Person is gone is stale, not a proven absence of the Person the walk started with.
  try{who=await identify(env,segment);}catch(error){if(query.cursor&&error instanceof Refusal&&error.verdict==='absent')throw refuse('unavailable','person_cursor_stale');throw error;}
  const facts=await filtersOf(env,query,await factsOpen,nowMs);
  const outcome={};
  const arrange=arrangement(env,query,{authorities:facts.authorities,predictionRatings},outcome);
  const page=await readPersonFilmsByYear(env,{personId:who.personId,role:query.role,order:query.order,limit:query.limit,cursor:query.cursor,scope:query.scope,filters:facts.filters,arrange});
  if(!page.found||page.moved||page.id!==who.personId)throw refuse('unavailable','person_moved');
  if(page.tooLarge)throw refuse('unavailable','person_filmography_too_large');
  const [{films,programme},characters,rarity]=await Promise.all([filmsOf(env,page.films,{...facts,nowMs,predictions}),
   readPersonCharacters(env,who.personId,page.films.filter(film=>film.roles.includes('actor')).map(film=>film.filmId)),
   rarityByFilm(env,page.films.map(film=>film.filmId))]);
  // Both closing fences run after the last content read; they do not depend on each other.
  const [factsNow,person]=await Promise.all([readFactAuthorities(env),still(gate).then(()=>null,error=>error)]);
  if(!sameFactAuthorities(facts.authorities,factsNow))throw refuse('unavailable','film_facts_moved');
  if(person)throw person;
  return reply(contract,who.redirected?'redirected':'found',head(who,{order:query.order,films:withRarity(films,rarity).map(film=>characters.has(film.filmId)?{...film,characters:characters.get(film.filmId)}:film),...(page.nextCursor?{next:page.nextCursor}:{}),programme:programmeState(programme),...outcome}));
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
 const [rows,titled]=await Promise.all([filmRowsOf(env,filmIds),orNull(canonicalDisplayTitles(env,filmIds))]);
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
function chipsOf(state,filmId,{moodGroups}){
 if(!state||state.filmId!==filmId||state.state!=='present'&&state.state!=='absent')return {state:'unavailable'};
 if(state.fingerprintState==='none')return {state:'absent'};
 const entry=state.entry;
 if(state.fingerprintState!=='current'||!entry?.fingerprint||!entry.moodFacet)return {state:'unavailable'};
 return {state:'present',moodIds:entry.moodFacet.moodIds,moodGroups:moodGroups(entry.moodFacet.mapping),plotMechanics:entry.fingerprint.plotMechanics||[]};
}
// `presentation` (the guide cards only) is `{moodFacet,moodGroups}`, the Worker's canonicalMoodFacet and moodPresentationGroups: then each mark also carries `presentation`, the chip inputs of the stored
// fingerprint of that Film: {state:'present',moodIds,moodGroups,plotMechanics} | {state:'absent'|'unavailable'}. Without it the answer is unchanged.
export async function filmPredictionMarks(env,films,{scope,freshnessOf,presentation=null}){
 if(!scope)return null;
 const keys=new Map();
 for(const claim of await many(database(env),CLAIMS_SQL,[JSON.stringify(films.map(film=>film.filmId))])){const key=storageKey(claim);if(key&&!keys.has(claim.film_id))keys.set(claim.film_id,key);}
 const wanted=[...new Set(keys.values())],answer=await (presentation?scope.read(wanted,presentation.moodFacet):scope.read(wanted)),marks=new Map();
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
  if(presentation)marks.set(film.filmId,{...marks.get(film.filmId),presentation:chipsOf(state,film.filmId,presentation)});
 }
 await scope.still();
 return marks;
}

// ---- the card composition of «Программа» (AIR-1042, ADR 0284 decision 3) ----
// Facts of up to GUIDE_CARDS_MAX Films by film.id and of the owner's relation to them. No show data, no programme mark, no epoch: the caller holds those. It only reads D1.
// It composes the readers above (factsOf); GET /api/guide/cards (src/guide-route.js) serves it.
//
//   guideFilmCards(env,filmIds,{predictions?}) -> {ok:false,reason:'invalid_film'}            an empty, malformed or over-bound list (the caller's 400)
//                                               | {ok:true,films:{<requested id>:card|{state:'unavailable',reason}}}
//   A Film/Person marker that is not d1/open, or that moved during the read, makes every card 'film_read_unavailable'.
//   reason: 'film_absent' | 'redirect_cycle' | 'redirect_too_deep' | 'film_read_unavailable'.
//   card = {filmId (the survivor),
//     title:     {state,value,titleState},                       titleState: resolved | title_missing | title_conflict | unavailable
//     metadata:  {state,originalTitle,year,runtime,genres,synopsis,poster},   a null field is unknown, never "no"
//     credits:   {state,directors:[{holder,name,originalName}],actors:[…],roles:{directors,actors}},   a role is `unavailable` when credited but unnamed; capped at PERSON_PAGE_DIRECTOR_CAP and GUIDE_CARD_ACTOR_CAP
//     links:     {state,letterboxdLid,tmdbId},                   `absent`: no usable (trusted, unambiguous) claim
//     prediction:{state,mark:{state:'current'|'stale'|'none'|'unavailable',predictedRating,probability4Plus,confidence}},
//     presentation:{state,moodIds?,moodGroups?,plotMechanics?},  present only when `predictions` answers it (filmPredictionMarks, `presentation`)
//     personal:  {state,watched:{mark,coverage},rating:{state,value}},         `absent` only on complete coverage
//     watchlist: {state},                                        present: a member; absent: proven not a member
//     started:   {state,id}}                                     present: started; `id` is the storage id the existing control takes, or null
//   Every section `state` is 'present' | 'absent' | 'unavailable'. `unavailable` proves nothing.
// `predictions` is the dependency of the other card reads: ([{filmId,genres}]) -> Map(filmId -> mark) | null.
export const GUIDE_CARDS_MAX=24;
export const GUIDE_CARD_ACTOR_CAP=10;
const ACTORS=roleCredits('actor',GUIDE_CARD_ACTOR_CAP);
const CARD_ROWS_SQL='SELECT f.id AS film_id,f.original_title,m.poster,m.genres_json,m.year,m.runtime,m.synopsis,m.film_id AS metadata_id FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?)) AND '+notRemoved('f.id');
const UNREAD=Object.freeze({state:'unavailable'});
function cardTitle(titled,filmId){
 if(!titled)return {state:'unavailable',value:null,titleState:'unavailable'};
 const {title,titleState}=titleOf(titled.titles.get(filmId));
 return {state:titleState==='resolved'?'present':titleState==='title_missing'?'absent':'unavailable',value:title,titleState};
}
// Per role: `unavailable` when credits exist but none has a usable name, so an empty list is never "no director". The section is `present` with any named role.
function cardCredits(directors,actors,filmId){
 if(!directors||!actors)return {state:'unavailable',directors:[],actors:[],roles:{directors:'unavailable',actors:'unavailable'}};
 const of=found=>({people:found.get(filmId).people,state:found.get(filmId).people.length?'present':found.get(filmId).credited?'unavailable':'absent'});
 const directed=of(directors),acted=of(actors),states=[directed.state,acted.state];
 return {state:states.includes('present')?'present':states.includes('unavailable')?'unavailable':'absent',directors:directed.people,actors:acted.people,roles:{directors:directed.state,actors:acted.state}};
}
function cardPersonal({watched,rating}){
 const state=watched.mark==='watched'||rating.state==='rated'?'present':watched.coverage==='complete'&&rating.state==='none'?'absent':'unavailable';
 return {state,watched,rating};
}
const DOUBTED_CLAIMS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND (trusted=0 OR conflicting=1) AND scheme IN ('tmdb','letterboxd')";
// The started marks name storage ids; a Film is started when a mark names one of its trusted claims. Without a claim or a readable D1 mark store nothing is proven.
async function startedOf(env,ids){
 if((await readStartedAuthority(env)).state!=='d1')return null;
 const [read,claims,doubted]=await Promise.all([listStartedIds(env),many(database(env),CLAIMS_SQL,[JSON.stringify(ids)]),many(database(env),DOUBTED_CLAIMS_SQL,[JSON.stringify(ids)])]);
 if(!read.ok)return null;
 const marked=new Set(read.ids),keys=new Map(ids.map(id=>[id,[]]));
 for(const claim of claims){const key=storageKey(claim);if(key)keys.get(claim.film_id).push({key,scheme:claim.scheme});}
 // A mark under an untrusted or conflicting claim of this Film may or may not be this Film's: the control would refuse it (409), so it is not "not started".
 const unsure=new Set(doubted.filter(claim=>marked.has(storageKey(claim))).map(claim=>claim.film_id));
 return new Map(ids.map(id=>{
  if(unsure.has(id))return [id,{state:'unavailable',id:null}];
  const own=keys.get(id),hit=own.find(item=>marked.has(item.key));
  if(hit)return [id,{state:'present',id:hit.key}];
  return [id,own.length?{state:'absent',id:(own.find(item=>item.scheme==='letterboxd')||own[0]).key}:{state:'unavailable',id:null}];
 }));
}
export async function guideFilmCards(rawEnv,filmIds,{predictions=null}={}){
 const requested=Array.isArray(filmIds)?[...new Set(filmIds)]:[];
 if(!requested.length||requested.length>GUIDE_CARDS_MAX||!requested.every(id=>typeof id==='string'&&FILM_CARD_ID.test(id)))return {ok:false,reason:'invalid_film'};
 const unavailable=reason=>({state:'unavailable',reason});
 const failed=()=>({ok:true,films:Object.fromEntries(requested.map(id=>[id,unavailable('film_read_unavailable')]))});
 // The Film/Person marker must be d1/open before the first read and unmoved after the last (ADR 0162): otherwise no card says anything.
 const marker=await orNull(canonicalReaderMode(rawEnv));
 if(marker?.mode!=='d1')return failed();
 const gate=await orNull(opening(rawEnv)),env=gate?.env??rawEnv;
 let redirects,rows,ids;
 try{
  redirects=await resolveRedirects(env,requested);
  ids=[...new Set([...redirects.values()].filter(item=>item.state==='direct'||item.state==='redirected').map(item=>item.id))];
  rows=ids.length?new Map((await removalAware(sql=>many(database(env),sql(CARD_ROWS_SQL),[JSON.stringify(ids)]))).map(row=>[row.film_id,row])):new Map();
 }catch{return failed();}
 const found=ids.filter(id=>rows.has(id));
 let cards=new Map();
 if(found.length){
  const authorities=await readFactAuthorities(env);
  const [facts,titled,directors,actors,started]=await Promise.all([
   factsOf(env,found,Promise.resolve(rows),{authorities,programme:{state:'complete',marks:new Map()},predictions,directors:false}),
   orNull(canonicalDisplayTitles(env,found)),
   gate?orNull(creditsOf(env,found,DIRECTORS)):null,gate?orNull(creditsOf(env,found,ACTORS)):null,
   orNull(startedOf(env,found)),
  ]);
  // Closing fences: a moved authority makes its own sections unavailable, never the whole answer.
  const [factsNow,same]=await Promise.all([readFactAuthorities(env),gate?orNull(gate.unmoved()):false]);
  const steady=name=>sameFactAuthorities({[name]:authorities[name]},{[name]:factsNow[name]});
  const personalSteady=steady('personal'),watchlistSteady=steady('watchlist');
  // One path read for the people of the whole page of cards.
  const flat=await withPersonPaths(env,[directors,actors].flatMap(map=>map?[...map.values()].map(entry=>entry.people):[]));
  let next=0;
  for(const map of [directors,actors])for(const entry of map?.values()??[])entry.people=flat[next++];
  cards=new Map(found.map(filmId=>{
   const row=rows.get(filmId),{prediction:answered,watched,rating,watchlist,letterboxdLid,tmdbId,genres,countries}=facts.of(filmId),{presentation,...mark}=answered;
   const stored=row.metadata_id!==null||text(row.original_title)!==null;
   return [filmId,{filmId,title:cardTitle(titled,filmId),
    metadata:{state:stored?'present':'absent',originalTitle:text(row.original_title),year:row.year??null,runtime:row.runtime??null,genres,synopsis:text(row.synopsis),poster:text(row.poster),...(countries?{countries}:{})},
    credits:cardCredits(same?directors:null,same?actors:null,filmId),
    links:{state:!facts.linksRead?'unavailable':letterboxdLid||tmdbId?'present':'absent',letterboxdLid,tmdbId},
    prediction:{state:mark.state==='unavailable'?'unavailable':mark.state==='none'?'absent':'present',mark},
    presentation:presentation??{...UNREAD},
    personal:cardPersonal(personalSteady?{watched,rating}:UNREAD_PERSONAL),
    watchlist:{state:watchlist===null||!watchlistSteady?'unavailable':watchlist?'present':'absent'},
    started:started?.get(filmId)??{state:'unavailable',id:null}}];
  }));
 }
 const after=await orNull(canonicalReaderMode(env));
 if(after?.mode!=='d1'||after.generation!==marker.generation)return failed();
 // AIR-1272: one keyed read for the page of cards; a card carries `rarity` only while the projection answers.
 const rarity=await rarityByFilm(env,[...cards.keys()]);
 if(rarity)for(const [filmId,card] of cards)cards.set(filmId,{...card,rarity:rarity.get(filmId)});
 return {ok:true,films:Object.fromEntries(requested.map(id=>{
  const redirect=redirects.get(id);
  if(redirect.state==='cycle')return [id,unavailable('redirect_cycle')];
  if(redirect.state==='too_deep')return [id,unavailable('redirect_too_deep')];
  return [id,cards.get(redirect.id)??unavailable('film_absent')];
 }))};
}
