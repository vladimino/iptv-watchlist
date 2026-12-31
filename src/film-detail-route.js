// AIR-879 (ADR 0243 decisions 5, 7, 8 and 10, slice S6): the canonical Film detail route contract. The Worker uses it for the
// `/api/catalog/film-id/<segment>` read, for the HTTP status of the `/film/<segment>` document and, since ADR 0243 decision 5, for the 302
// of every non-canonical spelling of a found or redirected Film to its canonical permalink (query preserved).
//
// Reuse, not a second authority: the typed grammar and the identity verdict are the existing typed identity read
// (`parseTypedFilmId` / `resolveFilmIdentity`), and the display title is the existing canonical title responsibility
// (`displayTitles`, the same `resolved()` read the dark search reader uses). This module adds only the route-shaped surface over
// them, and it decides no identity of its own:
//
//  - SEGMENT. One raw path segment of `/film/<segment>`, still percent-encoded as it appears in a URL pathname. It is decoded ONCE
//    (a malformed percent escape is invalid, never partially decoded) and then classified by the existing typed grammar: `tmdb_<n>`
//    and `tmdb_tv:<n>` (colon literal or percent-encoded), a bare Letterboxd id, and `film:<id>` (colon literal or
//    percent-encoded). Every spelling of one Film reaches the same typed input, so every spelling gets the same verdict. A segment
//    with a literal slash is not a route segment at all. Nothing is inferred: a bare word is a Letterboxd id candidate exactly as
//    the existing grammar treats it, a slug is never built or looked up here, and a pending admission or a Discovery observation
//    is not a Film (the identity read answers only from the canonical Film tables, so such a row yields no verdict of `found`).
//  - VERDICT. `found` and `redirected` carry the survivor `filmId`, the redirect `redirectedFrom` chain (empty for `found`), the
//    canonical permalink built from that survivor id, and the typed display state. Every other verdict carries only the resolver's
//    `reason` code: no film id, no permalink, no competing owners, and no display. A `title_conflict` display keeps the conflict
//    candidates and chooses no lower tier; a `title_missing` display invents no title (whether the original title is shown as the
//    explicitly labelled fallback is the display layer's choice, decision 2, not this verdict's). The verdict itself never
//    redirects: the API twin answers every spelling as addressed, and the Worker's HTML document route redirects to the
//    canonical permalink (ADR 0243 decision 5). The query string (the `return` target included) never enters this layer: the caller
//    extracts the segment from the pathname only, so the return flow is preserved byte for byte by construction.
//  - STATUS (decision 5; the API column is the identity read's own table). HTML document: `found`/`redirected` 200, `absent` 404,
//    `retired` 410, `conflict`/`unverified`/`cycle` 409, `invalid` 404 (a malformed id is outside every accepted grammar, as
//    today; the 400 of the API twin is not a document status), `unavailable` 200 (the shell: nothing is proven absent).
//    API twin: the same except `invalid` 400 and `unavailable` 503.
//  - ROUND TRIPS (AIR-649): the identity read, then title, metadata, credits and the closing fence in one batch (`detailBase`); the separate readers below run only when a read
//    is injected or that batch cannot answer the ordinary case (docs/reference/api/catalog.md "Film detail base read").
//  - READ ONLY. The identity read and the title read are SELECTs; this module writes nothing, repairs nothing and calls nothing
//    external. A failing identity read is the typed `unavailable` verdict; a failing title read leaves the identity verdict intact
//    with a typed `unavailable` display, never a fabricated title.
import {parseTypedFilmId,resolveFilmIdentity,createStatementBudget,fenceFilmIdentity,IDENTITY_FENCE_STATEMENTS,identityFenceStatement,filmPagePath} from './film-aggregate-resolver.js';
import {database,many,personNameTablePresent,personNameTableSpecs,readBatch} from './film-person-authority.js';
import {replacedMovieSuccessor} from './film-former-ids.js';
import {displayTitles as canonicalDisplayTitles, readFilms as canonicalReadFilms, filmDetailRead} from './canonical-read-model.js';
import {filmPersonPathSpecs,withPersonPaths} from './person-path.js';
import {catalogFilmCredits,creditRoleState,filmCreditsRead,PERSON_MODE_SPEC} from './film-credits-reader.js';
import {filmPageDetailSpecs,missingSchema,withFilmPageDetail} from './film-tmdb-detail.js';
import {removedFilmIds} from './film-removal.js';

export const FILM_DETAIL_ROUTE_CONTRACT='film-detail/1';
// The raw segment bound: the longest accepted decoded grammar is the `film:` form (205 chars), whose fully percent-encoded
// spelling is three times that; 1024 leaves headroom and still bounds the single decode before the grammar decides.
const MAX_SEGMENT_LENGTH=1024;

// Decision 5 status tables. The API table is the typed identity read's own `http` mapping; the HTML table differs only where the
// ADR says a document differs from its API twin: `invalid` and `unavailable`.
export const FILM_DETAIL_API_STATUS=Object.freeze({found:200,redirected:200,absent:404,retired:410,conflict:409,unverified:409,cycle:409,invalid:400,unavailable:503});
export const FILM_DETAIL_HTML_STATUS=Object.freeze({found:200,redirected:200,absent:404,retired:410,conflict:409,unverified:409,cycle:409,invalid:404,unavailable:200});

// The one raw segment of a `/film/<segment>` pathname, or null. The pathname only: a query string (the `return` target) is not
// part of the route segment and is never read, dropped or rewritten here.
export function filmDetailPathSegment(pathname){
 if(typeof pathname!=='string')return null;
 const match=/^\/film\/([^/]+)$/.exec(pathname);
 return match?match[1]:null;
}

// Pure classification of one raw segment, before any read: decode once, then the existing typed grammar and nothing else.
// -> {input, scheme, value} (the typed id the identity read accepts) or null for every malformed spelling: an empty or over-long
// segment, a literal slash, a bad percent escape, or a decoded string outside the grammar (`tmdb_0`, `tmdb:12`, `film:`,
// a title, a slug-shaped path). A double-encoded spelling decodes once to a literal `%` form, which the grammar then refuses
// unless it is a `film:` value; it is never decoded twice into a different id.
export function parseFilmDetailSegment(segment){
 if(typeof segment!=='string'||!segment||segment.length>MAX_SEGMENT_LENGTH||segment.includes('/'))return null;
 let decoded;
 try{decoded=decodeURIComponent(segment);}catch{return null;}
 try{const {scheme,value}=parseTypedFilmId(decoded);return {input:decoded,scheme,value};}
 catch{return null;}
}

// The canonical permalink of a survivor id (`filmPagePath`). Anything that is not a `film:` typed id has no canonical permalink here.
export function canonicalFilmPermalink(filmId){
 if(typeof filmId!=='string')return null;
 let parsed;
 try{parsed=parseTypedFilmId(filmId);}catch{return null;}
 return parsed.scheme==='film'?filmPagePath(filmId):null;
}

// The typed ids one `/film/<segment>` PAGE address may name, in the order they are asked. The address of a Film is its `film.id` without `film:`,
// so a bare segment is that id first (`10oS` -> `film:10oS`, `tmdb:603` -> `film:tmdb:603`) and only then its older meaning (a Letterboxd id,
// `tmdb_tv:<n>`). `tmdb_<n>` (underscore) stays the external TMDB alias and `film:<id>` stays itself. An empty list is a malformed address.
// The API segment (`parseFilmDetailSegment`) keeps the typed forms unchanged.
export function filmPageInputs(segment){
 if(typeof segment!=='string'||!segment||segment.length>MAX_SEGMENT_LENGTH||segment.includes('/'))return [];
 let decoded;
 try{decoded=decodeURIComponent(segment);}catch{return [];}
 const typed=input=>{try{parseTypedFilmId(input);return true;}catch{return false;}};
 if(decoded.startsWith('film:')||/^tmdb_(?!tv:)/.test(decoded))return typed(decoded)?[decoded]:[];
 const own=decoded.includes('%')?[]:['film:'+decoded];
 return [...own,decoded].filter(typed);
}

// The status verdict of one page address: the first of its inputs that is not `absent` (a canonical id wins over a Letterboxd id of the same
// spelling). Reads stop at the identity, as `statusOnly` does.
export async function filmPageVerdict(env,segment,deps={}){
 let verdict=null;
 for(const input of filmPageInputs(segment)){
  verdict=await filmDetailVerdict(env,encodeURIComponent(input),{...deps,statusOnly:true});
  if(verdict.verdict!=='absent')return verdict;
 }
 return verdict;
}

// The display half of a found verdict, shaped exactly like the search item's title state (decision 2): the current canonical
// title from the shared responsibility, `title_conflict` with its candidates and no chosen tier, or `title_missing` with no
// invented value. A title read that cannot answer is a typed `unavailable` display; the identity verdict above it stands.
async function detailDisplay(env,filmId,deps){
 const reader=deps.displayTitles||(list=>canonicalDisplayTitles(env,list));
 let answer;
 try{answer=await reader([filmId]);}
 catch(error){
  const code=typeof error?.code==='string'&&/^[a-z][a-z0-9_]{1,63}$/.test(error.code)?error.code:null;
  return {state:'unavailable',title:null,reason:code||'title_unavailable'};
 }
 const titles=answer?.titles instanceof Map?answer.titles:new Map(Object.entries(answer?.titles||{}));
 return displayState(titles.get(filmId));
}
function displayState(entry){
 if(entry&&entry.tier==='owner_conflict')return {state:'title_conflict',title:null,conflict:{candidates:(entry.ownerConflict||[]).map(item=>({value:item.value}))}};
 if(entry&&typeof entry.value==='string'&&entry.value)return {state:'resolved',title:{value:entry.value,tier:entry.tier,source:entry.source??null}};
 return {state:'title_missing',title:null};
}

// The credits read today, for every Person authority but `canonical` (ADR 0271 decision 5): the same entries without Person links or
// portraits. A credit without a usable name is counted, never served as a blank.
function storedCredits(item){
 if(!Array.isArray(item.credits))return {state:'unavailable',reason:'credits_absent'};
 const named=credit=>typeof credit.name?.value==='string'&&credit.name.value.trim()!=='';
 const people=item.credits.filter(named).map(credit=>({...credit,roleId:String(credit.personId).replace(/^person:/,'')}));
 const roles=Object.fromEntries(['director','actor'].map(role=>{const own=item.credits.filter(credit=>credit.role===role),count=own.filter(named).length;return [role,creditRoleState(count,own.length-count,false)];}));
 return {state:'resolved',authority:'legacy',people,roles};
}

// Optional metadata and credits for a found survivor. A later read that names another Film, a redirect, a cycle or an
// unreadable row withholds both sections. The Worker does not call the read model for this: the route contract owns it.
// Canonical credits come from the bounded selection (film-credits-reader.js), and then the read model reads no credit row.
async function detailSections(env,filmId,readFilms=canonicalReadFilms){
 const canonical=await catalogFilmCredits(env,filmId);
 const read=await readFilms(env,[filmId],{withCredits:canonical.state==='legacy'});
 const sections=sectionsOf(filmId,read?.items?.get?.(filmId),canonical);
 // Countries and characters are optional facts: a failed read (or a schema without them) leaves the answer as it is without them.
 try{
  const db=database(env);
  if(!db)return sections;
  return withFilmPageDetail(sections,await readBatch(db,filmPageDetailSpecs(filmId,{characters:canonical.authority==='canonical'})));
 }catch(error){
  if(!missingSchema(error))console.warn(JSON.stringify({event:'film_page_detail_unavailable',reason:String(error?.message||'unknown').slice(0,200)}));
  return sections;
 }
}
function sectionsOf(filmId,item,canonical){
 if(!item||item.state==='cycle'||item.state==='too_deep'||item.redirect||item.id!==filmId)return {metadata:{state:'unavailable',reason:'survivor_moved'},credits:{state:'unavailable',reason:'survivor_moved'}};
 const meta=item.metadata;
 // The owner's title variants (AIR-1122) are the only alternative names the Film page shows.
 const otherTitles=(item.aliases||[]).filter(alias=>alias.kind==='owner_title').map(alias=>alias.value);
 return {metadata:meta||item.originalTitle?{state:'resolved',year:meta?.year??null,runtime:meta?.runtime??null,genres:Array.isArray(meta?.genres)?meta.genres:[],url:meta?.url??null,originalTitle:item.originalTitle??null,...(otherTitles.length?{otherTitles}:{}),poster:meta?.poster??null,synopsis:meta?.synopsis??null}:{state:'unavailable',reason:'metadata_absent'},credits:canonical.state==='legacy'?storedCredits(item):canonical};
}

// The base part of a found verdict in ONE round trip: title, metadata, credits and, unless the domain batch carries it, the closing identity fence, all one snapshot.
// null: something is not ordinary (a statement failed, the Film or the Person authority moved, a chain the readers refuse); the caller then runs those readers one by one,
// which keeps each part's own failure to itself.
async function detailBase(env,result,fence,extra=true){
 try{
  const credits=filmCreditsRead(result.filmId,result.seedAnswers?.[0]?.mode,{stored:await personNameTablePresent(database(env),result.seedAnswers[1])});
  const base=filmDetailRead(result.filmId,{withCredits:result.seedAnswers[0].mode==='legacy'});
  const added=extra?filmPageDetailSpecs(result.filmId,{characters:result.seedAnswers[0].mode==='canonical'}):[];
  // AIR-1317: what the addresses of the credited Persons ride in the same batch.
  const addresses=result.seedAnswers[0].mode==='canonical'?filmPersonPathSpecs(result.filmId):[];
  const specs=[...(fence?[[fence.sql,fence.params,'many']]:[]),...credits.specs,...base.specs,...addresses,...added];
  const answers=await readBatch(database(env),specs);
  if(fence){
   const checked=fence.check(answers.shift());
   if(!checked.ok)return {refused:checked.reason};
  }
  const canonical=credits.assemble(answers.slice(0,credits.specs.length));
  const {title,item}=base.assemble(answers.slice(credits.specs.length,credits.specs.length+base.specs.length));
  const at=credits.specs.length+base.specs.length;
  return {display:displayState(title),...(addresses.length?{pathRows:answers.slice(at,at+addresses.length)}:{}),sections:withFilmPageDetail(sectionsOf(result.filmId,item,canonical),answers.slice(at+addresses.length))};
 }catch(error){
  if(extra&&missingSchema(error))return detailBase(env,result,fence,false);// before the countries and characters schema, the batch without them
 console.warn(JSON.stringify({event:'film_base_read_fallback',reason:String(error?.code||error?.message||'unknown').slice(0,200)}));return null;}
}

// The detail verdict of one raw segment. `deps.identity` is the typed identity read (default the existing resolver over `env`);
// an injected read that only wraps the resolver asks for the replaced-id step with `deps.followReplaced`; `deps.displayTitles` is the canonical title read (default the shared responsibility). The parse is pure and runs before any
// read, so a malformed spelling is `invalid` even when no database answers. A verdict outside the ADR table (a broken injected
// read) is refused as `unavailable`, never passed through as a success. `deps.statusOnly` (the HTML document) stops at the identity: no later read can change `htmlStatus`
// of a found Film, because `unavailable` is 200 too.
// AIR-649: with no injected read, a found Film costs three round trips (authority with the key proposal, the identity snapshot, the base batch).
export async function filmDetailVerdict(env,segment,deps={}){
 const parsed=parseFilmDetailSegment(segment);
 const base={contract:FILM_DETAIL_ROUTE_CONTRACT,requested:parsed?{scheme:parsed.scheme,value:parsed.value}:null};
 if(!parsed)return {...base,verdict:'invalid',reason:'not_a_typed_id',apiStatus:FILM_DETAIL_API_STATUS.invalid,htmlStatus:FILM_DETAIL_HTML_STATUS.invalid};
 const budget=deps.budget||createStatementBudget();
 if(!deps.budget&&!budget.reserve(IDENTITY_FENCE_STATEMENTS))
  return {...base,verdict:'unavailable',reason:'budget_exceeded',apiStatus:FILM_DETAIL_API_STATUS.unavailable,htmlStatus:FILM_DETAIL_HTML_STATUS.unavailable};
 const identity=deps.identity||(input=>resolveFilmIdentity(env,input,{budget,seed:{specs:[PERSON_MODE_SPEC,...personNameTableSpecs(database(env))]}}));
 let result;
 try{
  result=await identity(parsed.input);
  // ADR 0305 decision 6 (AIR-1302): a movie id no Film claims may be one a Film replaced; the page of that id opens the Film through its successor. One statement, only on an absent movie id.
  if((!deps.identity||deps.followReplaced)&&result?.verdict==='absent'&&parsed.scheme==='tmdb_movie'){
   if(!budget.take(1))result={verdict:'unavailable',reason:'budget_exceeded'};
   else{const successor=await replacedMovieSuccessor((sql,params)=>many(database(env),sql,params),parsed.value);if(successor)result=await identity('tmdb_'+successor);}
  }
 }
 catch{result={verdict:'unavailable',reason:'canonical_read_unavailable'};}
 const verdict=result?.verdict;
 if(!Object.hasOwn(FILM_DETAIL_API_STATUS,verdict)||(verdict==='found'||verdict==='redirected')&&typeof result.filmId!=='string')
  return {...base,verdict:'unavailable',reason:'canonical_read_unavailable',apiStatus:FILM_DETAIL_API_STATUS.unavailable,htmlStatus:FILM_DETAIL_HTML_STATUS.unavailable};
 if(verdict!=='found'&&verdict!=='redirected')
  return {...base,verdict,reason:result.reason??null,apiStatus:FILM_DETAIL_API_STATUS[verdict],htmlStatus:FILM_DETAIL_HTML_STATUS[verdict]};
 // ADR 0311 (decisions 4 and 7): a removed Film answers like an unknown id. The resolver and the writers are untouched.
 let removed;
 // The identity statement answers it (`result.removed`); only an identity that could not is asked separately.
 try{removed=typeof result.removed==='boolean'?new Set(result.removed?[result.filmId]:[]):await removedFilmIds(env,[result.filmId]);}
 catch{return {...base,verdict:'unavailable',reason:'canonical_read_unavailable',apiStatus:FILM_DETAIL_API_STATUS.unavailable,htmlStatus:FILM_DETAIL_HTML_STATUS.unavailable};}
 if(removed.has(result.filmId))return {...base,verdict:'absent',reason:null,apiStatus:FILM_DETAIL_API_STATUS.absent,htmlStatus:FILM_DETAIL_HTML_STATUS.absent};
 if(deps.statusOnly)return {...base,verdict,filmId:result.filmId,permalink:canonicalFilmPermalink(result.filmId),htmlStatus:FILM_DETAIL_HTML_STATUS[verdict]};
 // AIR-649: the one-batch read, only where no read is injected (an injected reader must be the one that answers).
 const fence=typeof deps.domainSections!=='function'&&result.fence?identityFenceStatement(result):null;
 const batched=result.seedAnswers&&!deps.displayTitles&&!deps.readFilms&&!deps.sections?await detailBase(env,result,fence):null;
 if(batched?.refused)return {...base,verdict:'unavailable',reason:batched.refused,apiStatus:FILM_DETAIL_API_STATUS.unavailable,htmlStatus:FILM_DETAIL_HTML_STATUS.unavailable};
 const display=batched?batched.display:await detailDisplay(env,result.filmId,deps);
 let sections=batched?batched.sections:null;
 if(!batched){
  const readSections=typeof deps.sections==='function'?deps.sections:(env,filmId)=>detailSections(env,filmId,deps.readFilms);
  try{sections=await readSections(env,result.filmId);}
  catch{sections={metadata:{state:'unavailable',reason:'metadata_unavailable'},credits:{state:'unavailable',reason:'credits_unavailable'}};}
 }
 let domains=null;
 // AIR-649: the opt-in domain sections run last. Their one D1 batch carries the same identity fence statement, so it closes this answer too and the separate fence below is not run.
 if(typeof deps.domainSections==='function'){
  domains=await deps.domainSections(env,result,sections);
  if(!domains.ok)return {...base,verdict:'unavailable',reason:domains.reason,apiStatus:FILM_DETAIL_API_STATUS.unavailable,htmlStatus:FILM_DETAIL_HTML_STATUS.unavailable};
 }
 else if(result.fence&&!batched){
  const closing=await fenceFilmIdentity(env,result,budget);
  if(!closing.ok)return {...base,verdict:'unavailable',reason:closing.reason||'identity_moved',apiStatus:FILM_DETAIL_API_STATUS.unavailable,htmlStatus:FILM_DETAIL_HTML_STATUS.unavailable};
 }
 const claims=(Array.isArray(result.claims)?result.claims:[]).filter(item=>item&&item.trusted&&!item.conflicting&&!item.retired&&typeof item.value==='string').map(item=>({scheme:item.scheme,value:item.value}));
 const answer={...base,verdict,reason:null,apiStatus:FILM_DETAIL_API_STATUS[verdict],htmlStatus:FILM_DETAIL_HTML_STATUS[verdict],
  filmId:result.filmId,redirectedFrom:Array.isArray(result.redirectedFrom)?[...result.redirectedFrom]:[],
  permalink:canonicalFilmPermalink(result.filmId),display,claims};
 if(sections)answer.sections=sections;
 if(domains)answer.sections={...sections,...domains.sections};
 // AIR-1317: each linked person of the credits carries its page address.
 const credits=answer.sections?.credits;
 if(credits?.authority==='canonical'&&credits.people?.length){
  const [people]=await withPersonPaths(env,[credits.people],'personId',{read:batched?.pathRows});
  answer.sections={...answer.sections,credits:{...credits,people}};
 }
 return answer;
}
