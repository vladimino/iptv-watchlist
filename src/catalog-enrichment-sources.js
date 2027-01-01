// AIR-605 (card C1; ADR 0211 decision 2 as amended by ADR 0219 decisions 4, 7 and 8). The SOURCE FETCHERS of the Catalog Enrichment Producer: one request round per applicable source (Letterboxd: `boxd.it/<lid>` with at most one
// redirect to the film page; TMDB: `movie/<id>?append_to_response=credits,translations`; Wikidata: one SPARQL query). DORMANT: nothing in the Worker imports it. Each fetcher answers a normalized SourceAnswer and NEVER writes:
//   {status:'ok'|'transport'|'failed'|'disagreement', reason, fields:{year,runtime,synopsis,poster,url,genres}, credits:{status, items:[{role,key,name,nameOnly?}]}, title:{status,value?}, hints:[...], httpStatus?}
// - every request goes through the shared upstream cooldown coordinator (UC1): an active cooldown is a transport outcome that sets no failure and costs no attempt; a 429, a challenge and a 403 are written to the cooldown by the
//   coordinator, a 404 and a 5xx are not;
// - a 404 of an anchored entity is `failed` (repairable: availability, never identity, never a retirement, no fallback); a 403, a challenge, a 429, a 5xx, a timeout and a network error are `transport`;
// - Letterboxd page AGREEMENT (decision 2): the rules of the Diary check applied to the anchor. Any rule failing on a 200 page is `disagreement` (a verified conflict: owner only). A page fetched here only CONFIRMS an existing anchor;
// - the page tools (`parseFilm`, `attr`, `extractYear`) are injected: they live in the Worker's scoped source module and cannot be imported.
import {allowedHop,isFilmPage,isChallenge,pageEvidence} from './letterboxd-identity.js';
import {UpstreamCooldownSkip} from './upstream-cooldown.js';
import {selectRussianTitle,selectSynopsis,selectPoster,mapGenres,mapTvGenres,readYear,readRuntime,readOriginalTitle,isTvAnchor,tvIdOf} from './catalog-enrichment-plan.js';
import {pageTmdbObservation} from './domain/letterboxd-rated-admission.js';
import {tmdbDetailOf} from './film-tmdb-detail.js';

export const TIMEOUT_MS=Object.freeze({tmdb:12000,letterboxd:15000,wikidata:15000,imdb:10000});
export const WIKIDATA_USER_AGENT='WatchlistAirtime/1.0 (personal film programme)';
export const POSTER_BASE='https://image.tmdb.org/t/p/w500';
const LID=/^[A-Za-z0-9]{1,16}$/;
const MAX_BODY=3000000;
const transport=(reason,extra={})=>({status:'transport',reason,...extra});
const failedAnswer=(reason,extra={})=>({status:'failed',reason,...extra});

// One request with a timeout and the cooldown coordinator. -> {response} or {answer} (a transport or failed answer to return as is).
async function send({coordinator,fetchImpl,url,init={},timeoutMs}){
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),timeoutMs);
 try{
  const response=await (coordinator?coordinator.fetch(fetchImpl,url,{...init,signal:controller.signal}):fetchImpl(url,{...init,signal:controller.signal}));
  return {response};
 }catch(error){
  if(error instanceof UpstreamCooldownSkip||error?.code==='upstream_cooldown')return {answer:transport('upstream_cooldown',{cooldownUntil:error.until?new Date(error.until).toISOString():null,kind:'cooldown'})};
  if(error?.name==='AbortError')return {answer:transport('timeout',{kind:'timeout'})};
  return {answer:transport('network_error',{kind:'network'})};
 }finally{clearTimeout(timer);}
}
// The status of a non-ok answer to its class. 404/410: availability (repairable). 403, 429, 5xx: transport. Anything else: repairable.
function failureOf(status){
 if(status===404||status===410)return failedAnswer('not_found',{httpStatus:status});
 if(status===403)return transport('forbidden',{httpStatus:status,kind:'challenge'});
 if(status===429)return transport('rate_limited',{httpStatus:status});
 if(status>=500&&status<=599)return transport('upstream_5xx',{httpStatus:status});
 return failedAnswer('unexpected_status',{httpStatus:status});
}
async function textOf(response){
 const text=await response.text();
 if(text.length>MAX_BODY)throw Object.assign(new Error('oversized'),{code:'oversized'});
 return text;
}

// ---- TMDB ----
// ADR 0279: other Russian-language distribution titles. They are search inputs (`film_alias`), never a display title.
const ALTERNATIVE_COUNTRIES=new Set(['RU','BY','KZ','KG']);
const ALTERNATIVES_MAX=20;
const alternativesOf=values=>[...new Set(values.filter(value=>typeof value==='string').map(value=>value.trim()).filter(Boolean))].slice(0,ALTERNATIVES_MAX);
const tmdbAlternatives=list=>alternativesOf((Array.isArray(list?.titles)?list.titles:[]).filter(item=>ALTERNATIVE_COUNTRIES.has(item?.iso_3166_1)).map(item=>item.title));
// ONE detail request shape for the producer's own fetch and every observer (the Discovery revalidation adds its existing `alternative_titles` to the same call): Russian first, with the tagged translations and image lists in it.
export const TMDB_DETAIL_QUERY='language=ru-RU&append_to_response=credits,translations,images,alternative_titles&include_image_language=ru,en,null';
const isoYear=value=>{const match=/^(\d{4})/.exec(String(value||''));return match?Number(match[1]):null;};
const plainObject=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
// ADR 0321 decision 5: the full TMDB date and status, each nullable. A date is never built from a year or completed from a part of one.
export function releaseOf(json,dateField){
 const date=json?.[dateField],status=typeof json?.status==='string'?json.status.trim():'';
 const full=typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&!Number.isNaN(Date.parse(date))&&new Date(date).toISOString().slice(0,10)===date;
 return {date:full?date:null,status:status&&status.length<=40?status:null};
}
const hasId=item=>plainObject(item)&&(typeof item.id==='number'||(typeof item.id==='string'&&item.id!==''));
// The director job as TMDB names it. A localized request (`ru-RU`) may return the role in Russian; the recognized strings are an explicit, tested set. A response that lists crew but names no recognized director is a readable
// list without a director (ADR 0219, amendment of 2026-12-26): its cast is written, `directorsRecognized` is false and the producer records the gap `directors_not_recognized`. (Recorded `ru-RU` responses and an `en-US`
// reference show the job strings are not localized; tests/fixtures/tmdb-recorded.)
const DIRECTOR_JOBS=new Set(['director','режиссер','режиссёр']);
const isDirector=item=>typeof item?.job==='string'&&DIRECTOR_JOBS.has(item.job.trim().toLowerCase());
// A credits section is READABLE only when every supported-role entry (each cast entry, each director) is a well-formed object with an id: a malformed supported entry makes the whole section unreadable (a repairable failure),
// never a "complete" set with the entry filtered out. A crew entry of another job carries no credit and is not judged.
function readCredits(credits){
 if(!plainObject(credits)||!Array.isArray(credits.cast)||!Array.isArray(credits.crew))return {status:'unreadable',items:[]};
 if(!credits.cast.every(hasId))return {status:'unreadable',items:[]};
 if(!credits.crew.every(plainObject)||!credits.crew.filter(isDirector).every(hasId))return {status:'unreadable',items:[]};
 // AIR-1013: the request is Russian first, so `name` may be a Russian spelling; `original_name` is the one that compares with other sources. Both are kept.
 const credit=(role,item)=>({role,key:String(item.id),name:item.name??null,originalName:item.original_name??null});
 const cast=[...credits.cast].sort((a,b)=>(a.order??1e9)-(b.order??1e9)).map(item=>credit('actor',item));
 const directors=credits.crew.filter(isDirector).map(item=>credit('director',item));
 // A role the list names nobody of removes no stored credit of that role (ADR 0323).
 return {status:'ok',items:[...directors,...cast],...(credits.crew.length>0&&directors.length===0?{directorsRecognized:false}:{})};
}
// The ONE parser of the Russian-first observation (ADR 0224). `observation` is the typed contract (`{value, language, languageBasis, coverage}` per field, see the planner); `fields` are the same values, flat, for the producer's
// writers. A request language changes none of the selection rules: the Russian translation or poster is taken from the tagged lists. A field that cannot be read is `unreadable`, never a verified absence.
// AIR-933 G2: `observation.originalTitle` is the identity-checked TMDB `original_title` (not `title`, not a translation). It is outside the six CORE_FIELDS flat map so a missing or unreadable original never blocks core settlement or clears a stored title.
export function parseTmdb(json,id){
 if(!plainObject(json)||String(json.id)!==String(id))return null;
 const observation={
  year:readYear(json.release_date),runtime:readRuntime(json.runtime),url:{value:'https://www.themoviedb.org/movie/'+id,language:null,languageBasis:null,coverage:'verified'},
  synopsis:selectSynopsis(json.translations),poster:selectPoster(json.images,json.poster_path),genres:mapGenres(json.genres),
  originalTitle:readOriginalTitle(json.original_title),
 };
 const posterUrl=observation.poster.value?POSTER_BASE+observation.poster.value:null;
 return {
  fields:{year:observation.year.value,runtime:observation.runtime.value,synopsis:observation.synopsis.value,poster:posterUrl,url:observation.url.value,genres:observation.genres.value},
  observation:{...observation,poster:{...observation.poster,value:posterUrl}},
  credits:readCredits(json.credits),
  title:selectRussianTitle(json.translations),
  alternatives:tmdbAlternatives(json.alternative_titles),
  detail:tmdbDetailOf(json),
  release:releaseOf(json,'release_date'),
 };
}
// ADR 0328: the TV detail in the observation shape of a movie. TMDB gives no runtime of a series (an episode's is not a Film's), and its credits are evidence of the name link only, never a credit source.
export function parseTmdbTv(json,id){
 if(!plainObject(json)||String(json.id)!==String(id))return null;
 // TV translations carry `name` where a movie carries `title`; the selectors are the movie ones
 const list=json.translations?.translations;
 const translations=Array.isArray(list)?{translations:list.map(entry=>plainObject(entry)&&plainObject(entry.data)?{...entry,data:{...entry.data,title:entry.data.name}}:entry)}:json.translations;
 const observation={
  year:readYear(json.first_air_date),runtime:{value:null,language:null,languageBasis:null,coverage:'absent'},url:{value:'https://www.themoviedb.org/tv/'+id,language:null,languageBasis:null,coverage:'verified'},
  synopsis:selectSynopsis(translations),poster:selectPoster(json.images,json.poster_path),genres:mapTvGenres(json.genres),
  originalTitle:readOriginalTitle(json.original_name),
 };
 const posterUrl=observation.poster.value?POSTER_BASE+observation.poster.value:null;
 const countries=json.production_countries;
 return {
  fields:{year:observation.year.value,runtime:null,synopsis:observation.synopsis.value,poster:posterUrl,url:observation.url.value,genres:observation.genres.value},
  observation:{...observation,poster:{...observation.poster,value:posterUrl}},
  credits:{status:'not_requested',items:[]},
  tvCredits:readTvCredits(json.aggregate_credits),
  title:selectRussianTitle(translations),
  alternatives:alternativesOf((Array.isArray(json.alternative_titles?.results)?json.alternative_titles.results:[]).filter(item=>ALTERNATIVE_COUNTRIES.has(item?.iso_3166_1)).map(item=>item.title)),
  detail:Array.isArray(countries)?{countries:[...new Set(countries.map(item=>item?.iso_3166_1).filter(code=>typeof code==='string'&&/^[A-Z]{2}$/.test(code)))],characters:[]}:null,
  release:releaseOf(json,'first_air_date'),
 };
}
export const TMDB_TV_DETAIL_QUERY='language=ru-RU&append_to_response=aggregate_credits,translations,images,alternative_titles&include_image_language=ru,en,null';
export async function fetchTmdb(env,{id,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 // the anchor token chooses the endpoint: `tv:<id>` is a series, bare digits a movie
 const tv=isTvAnchor(id),number=tv?tvIdOf(id):String(id);
 if(!/^[1-9]\d{0,11}$/.test(number))return failedAnswer('invalid_anchor');
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/'+(tv?'tv/':'movie/')+number+'?'+(tv?TMDB_TV_DETAIL_QUERY:TMDB_DETAIL_QUERY);
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 const parsed=(tv?parseTmdbTv:parseTmdb)(json,number);
 if(!parsed)return failedAnswer('unexpected_document',{httpStatus:response.status});
 return {status:'ok',httpStatus:response.status,...parsed,hints:[]};
}

// Countries and characters only, for the background fill of Films enriched before they were stored. TMDB does not localize character names, so no language is asked.
export async function fetchTmdbDetail(env,{id,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 if(!/^[1-9]\d{0,11}$/.test(String(id)))return failedAnswer('invalid_anchor');
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/movie/'+id+'?append_to_response=credits';
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 if(!plainObject(json)||String(json.id)!==String(id))return failedAnswer('unexpected_document',{httpStatus:response.status});
 return {status:'ok',detail:tmdbDetailOf(json)};
}

// ---- the successor of a dead TMDB movie id (ADR 0305): the IMDb id of the dead record from Wikidata and from its Letterboxd page, and TMDB /find ----
const IMDB=/^tt\d{7,10}$/;
export async function fetchImdbFromWikidata(env,{tmdbId,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.wikidata}){
 if(!/^[1-9]\d{0,11}$/.test(String(tmdbId)))return failedAnswer('invalid_anchor');
 const query='SELECT DISTINCT ?imdb WHERE { ?film wdt:P4947 "'+tmdbId+'"; wdt:P345 ?imdb. } LIMIT 10';
 const url='https://query.wikidata.org/sparql?format=json&query='+encodeURIComponent(query);
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/sparql-results+json','user-agent':WIKIDATA_USER_AGENT}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 const bindings=json?.results?.bindings;
 if(!Array.isArray(bindings))return failedAnswer('unexpected_document',{httpStatus:response.status});
 return {status:'ok',ids:[...new Set(bindings.map(item=>item?.imdb?.value).filter(value=>IMDB.test(String(value))))]};
}
// A merged IMDb title id answers with a redirect to the surviving one. Only that id is read, from `Location`; the page is never followed or parsed. A refusal, a non-redirect or an unreadable target is no evidence.
export async function fetchImdbRedirect(env,{imdbId,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.imdb}){
 if(!IMDB.test(String(imdbId)))return failedAnswer('invalid_anchor');
 const url='https://www.imdb.com/title/'+imdbId+'/';
 const sent=await send({coordinator,fetchImpl,url,init:{redirect:'manual',headers:{accept:'text/html','user-agent':WIKIDATA_USER_AGENT}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!(response.status>=300&&response.status<400))return response.ok?failedAnswer('no_redirect',{httpStatus:response.status}):failureOf(response.status);
 let target=null;
 try{target=new URL(response.headers?.get?.('location')||'',url);}catch{target=null;}
 const id=target&&target.protocol==='https:'&&target.hostname==='www.imdb.com'?/^\/title\/(tt\d{7,10})\/?$/.exec(target.pathname)?.[1]:null;
 return id&&id!==imdbId?{status:'ok',id}:failedAnswer('unexpected_redirect',{httpStatus:response.status});
}
// TMDB's own answer for one IMDb id: how many movies and how many TV records (shows, seasons, episodes) carry it.
export async function findTmdbByImdb(env,{imdbId,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 if(!IMDB.test(String(imdbId)))return failedAnswer('invalid_anchor');
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/find/'+imdbId+'?external_source=imdb_id';
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 const lists=['movie_results','tv_results','tv_season_results','tv_episode_results'].map(name=>json?.[name]);
 if(!Array.isArray(lists[0])||!Array.isArray(lists[1]))return failedAnswer('unexpected_document',{httpStatus:response.status});
 return {status:'ok',movies:lists[0].map(item=>String(item?.id)),tv:lists.slice(1).reduce((sum,list)=>sum+(Array.isArray(list)?list.length:0),0)};
}

// What a successor record says about itself, to check it against the Film before a move (ADR 0305): every title it carries, its year and every director and cast member.
export async function fetchTmdbIdentity(env,{id,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 if(!/^[1-9]\d{0,11}$/.test(String(id)))return failedAnswer('invalid_anchor');
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/movie/'+id+'?language=ru-RU&append_to_response=credits,translations,alternative_titles';
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 if(!plainObject(json)||String(json.id)!==String(id))return failedAnswer('unexpected_document',{httpStatus:response.status});
 const list=value=>Array.isArray(value)?value.filter(plainObject):[];
 const titles=[json.title,json.original_title,...list(json.translations?.translations).map(item=>item.data?.title),...list(json.alternative_titles?.titles).map(item=>item.title)];
 const people=[...list(json.credits?.cast),...list(json.credits?.crew).filter(isDirector)].map(item=>({id:String(item.id),names:[item.name,item.original_name].filter(value=>typeof value==='string')}));
 // what the owner is shown before a manual replacement of the id; the automatic path does not read it
 const summary={title:json.title||json.original_title||'',original:json.original_title||null,year:isoYear(json.release_date),runtime:Number(json.runtime)>0?Number(json.runtime):null,
  directors:list(json.credits?.crew).filter(isDirector).map(item=>item.name).filter(Boolean).slice(0,3),countries:tmdbDetailOf(json)?.countries??[],poster:typeof json.poster_path==='string'&&json.poster_path?'https://image.tmdb.org/t/p/w185'+json.poster_path:null};
 return {status:'ok',titles:titles.filter(value=>typeof value==='string'&&value),year:summary.year,people,summary};
}

// Every title TMDB states for one movie, for the owner's look at a Film card. Nothing of it is stored. A region is kept: TMDB files several titles of one language under it.
export async function fetchTmdbTitles(env,{id,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 if(!/^[1-9]\d{0,11}$/.test(String(id)))return failedAnswer('invalid_anchor');
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/movie/'+id+'?append_to_response=translations,alternative_titles';
 const sent=await send({coordinator:null,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 if(!plainObject(json)||String(json.id)!==String(id)||!Array.isArray(json.translations?.translations)||!Array.isArray(json.alternative_titles?.titles))return failedAnswer('unexpected_document',{httpStatus:response.status});
 const text=value=>typeof value==='string'?value.trim().slice(0,500):'';
 return {status:'ok',original:{language:text(json.original_language),title:text(json.original_title)},
  // an empty translated title means «as the original»
  translations:json.translations.translations.map(item=>({language:text(item?.iso_639_1),region:text(item?.iso_3166_1),title:text(item?.data?.title)})).filter(item=>item.title).slice(0,200),
  alternatives:json.alternative_titles.titles.map(item=>({region:text(item?.iso_3166_1),title:text(item?.title)})).filter(item=>item.title).slice(0,200)};
}

// AIR-1311: the `en-US` names of one movie's cast and directors, for the name link alone (`original_name` without Latin letters). Nothing of it is stored.
export async function fetchTmdbEnglishCredits(env,{id,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 if(!/^[1-9]\d{0,11}$/.test(String(id)))return failedAnswer('invalid_anchor');
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/movie/'+id+'/credits?language=en-US';
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 if(!plainObject(json)||String(json.id)!==String(id))return failedAnswer('unexpected_document',{httpStatus:response.status});
 return {status:'ok',httpStatus:response.status,credits:readCredits(json)};
}

// ---- TMDB TV: evidence of the name link only (ADR 0283) ----
// `aggregate_credits` holds the cast of every regular season, guest and single-episode players included (specials of season 0 are not all there); crew entries carry `jobs`, and a director of ANY episode is a director.
// Nothing here is stored or written as a credit, so a list without a director is simply a list without one.
function readTvCredits(credits){
 const unreadable={status:'unreadable',items:[]};
 if(!plainObject(credits)||!Array.isArray(credits.cast)||!Array.isArray(credits.crew))return unreadable;
 if(!credits.cast.every(hasId)||!credits.crew.every(item=>plainObject(item)&&Array.isArray(item.jobs)&&item.jobs.every(plainObject)))return unreadable;
 const directors=credits.crew.filter(item=>item.jobs.some(job=>job.job==='Director'));
 if(!directors.every(hasId))return unreadable;
 const credit=(role,item)=>({role,key:String(item.id),name:item.name??null,originalName:item.original_name??null});
 return {status:'ok',items:[...directors.map(item=>credit('director',item)),...credits.cast.map(item=>credit('actor',item))]};
}
export async function fetchTmdbTv(env,{id,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 if(!/^[1-9]\d{0,11}$/.test(String(id)))return failedAnswer('invalid_anchor');
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/tv/'+id+'?append_to_response=aggregate_credits';
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 if(!plainObject(json)||String(json.id)!==String(id))return failedAnswer('unexpected_document',{httpStatus:response.status});
 return {status:'ok',httpStatus:response.status,credits:readTvCredits(json.aggregate_credits),release:releaseOf(json,'first_air_date')};
}

// The release facts alone (ADR 0321 decision 5), for the recheck of a Film no other work asks TMDB about.
export async function fetchTmdbRelease(env,{id,tv=false,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 if(!/^[1-9]\d{0,11}$/.test(String(id)))return failedAnswer('invalid_anchor');
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/'+(tv?'tv/':'movie/')+id;
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 if(!plainObject(json)||String(json.id)!==String(id))return failedAnswer('unexpected_document',{httpStatus:response.status});
 return {status:'ok',release:releaseOf(json,tv?'first_air_date':'release_date')};
}

// ADR 0335: one page of the ids TMDB changed on one day. Only a well-formed answer is accepted, an empty one included.
export async function fetchTmdbChanges(env,{day,page,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.tmdb}){
 const token=typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:'';
 const url='https://api.themoviedb.org/3/movie/changes?start_date='+day+'&end_date='+day+'&page='+page;
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 if(!plainObject(json)||!Array.isArray(json.results)||json.page!==page||!Number.isInteger(json.total_pages)||json.total_pages<0)return failedAnswer('unexpected_document',{httpStatus:response.status});
 return {status:'ok',ids:json.results.filter(item=>Number.isInteger(item?.id)).map(item=>String(item.id)),totalPages:json.total_pages};
}

// ---- Wikidata (the Russian film title, keyed by the TMDB id P4947) ----
export async function fetchWikidata(env,{tmdbId,coordinator=null,fetchImpl=fetch,timeoutMs=TIMEOUT_MS.wikidata}){
 // the TMDB TV series id is P4983, the movie id P4947: never the other property for the same number
 const tv=isTvAnchor(tmdbId),number=tv?tvIdOf(tmdbId):String(tmdbId);
 if(!/^[1-9]\d{0,11}$/.test(number))return failedAnswer('invalid_anchor');
 const query='SELECT DISTINCT ?label ?alt WHERE { ?film wdt:'+(tv?'P4983':'P4947')+' "'+number+'". ?film rdfs:label ?label. FILTER(LANG(?label)="ru") OPTIONAL { ?film skos:altLabel ?alt. FILTER(LANG(?alt)="ru") } } LIMIT 50';
 const url='https://query.wikidata.org/sparql?format=json&query='+encodeURIComponent(query);
 // AIR-696: Wikimedia's User-Agent policy requires an identifying User-Agent; a Worker fetch sends none by default. Same client name the other Wikidata readers (src/sources.js) already send.
 const sent=await send({coordinator,fetchImpl,url,init:{headers:{accept:'application/sparql-results+json','user-agent':WIKIDATA_USER_AGENT}},timeoutMs});
 if(sent.answer)return sent.answer;
 const {response}=sent;
 if(!response.ok)return failureOf(response.status);
 let json;
 try{json=JSON.parse(await textOf(response));}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 const bindings=json?.results?.bindings;
 if(!Array.isArray(bindings))return failedAnswer('unexpected_document',{httpStatus:response.status});
 const labels=[...new Set(bindings.map(item=>typeof item?.label?.value==='string'?item.label.value.trim():'').filter(Boolean))];
 const title=labels.length===0?{status:'absent'}:labels.length===1?{status:'value',value:labels[0]}:{status:'ambiguous'};
 return {status:'ok',httpStatus:response.status,fields:{},credits:{status:'ok',items:[]},title,alternatives:alternativesOf(bindings.map(item=>item?.alt?.value)),hints:[]};
}

// ---- Letterboxd: the page agreement contract (decision 2) ----
// 1. request boxd.it/<lid>, at most one redirect to a letterboxd.com/film/<slug>/ page; 2. the page's shortlink code equals the anchor lid, or (no shortlink) the redirect from boxd.it/<lid> is the link;
// 3. the canonical path equals the landing path and the page parses as a film; 4. only when the Film holds a TMDB anchor: exactly one data-tmdb-id, of type movie, equal to that anchor.
// A Letterboxd-only Film's page TMDB id is an identity HINT, never a claim. -> {agreed, reasons:[...]}
export function agreement({lid,evidence,tmdbAnchor,replaced=[],tvPage=null}){
 const reasons=[];
 if(evidence.kind!=='page')return {agreed:false,reasons:[evidence.kind]};
 if(evidence.shortlinkPresent){if(evidence.shortCode!==lid)reasons.push('shortlink_mismatch');}
 if(evidence.canonicalPath&&evidence.canonicalPath!==evidence.path)reasons.push('canonical_mismatch');
 if(isTvAnchor(tmdbAnchor)){
  // ADR 0328: the page proves the same TV id by the page rule of the TV admission (ADR 0262); a movie or another TV id is a disagreement
  // a page still naming a movie id the owner retired from this Film (ADR 0057, `replaced`) shows history, not another work
  if(tvPage?.state!=='page_tv'){if(!(tvPage?.state==='page_movie'&&replaced.includes(tvPage.tmdbId)))reasons.push(tvPage?.state==='page_movie'?'tmdb_not_tv':'tmdb_missing');}
  else if(tvPage.tmdbId!==tvIdOf(tmdbAnchor))reasons.push('tmdb_differs');
 }else if(tmdbAnchor){
  if(evidence.tmdbIds.length!==1)reasons.push(evidence.tmdbIds.length?'tmdb_multiple':'tmdb_missing');
  // ADR 0305: a page still naming an id this Film has left (`tmdb_dead`) is the same work, not a disagreement
  else if(evidence.tmdbIds[0]!==String(tmdbAnchor)&&!replaced.includes(evidence.tmdbIds[0]))reasons.push('tmdb_differs');
  if(evidence.tmdbIds.length&&!(evidence.tmdbTypes.length===1&&evidence.tmdbTypes[0]==='movie'))reasons.push('tmdb_not_movie');
 }
 return {agreed:reasons.length===0,reasons};
}
// The Letterboxd page as the same typed observation: every field of a parsed page is verified coverage (a blank is an explicit absence of what the page shows), and the synopsis carries the owner-approved assumption of English (ADR 0224 P4-B:
// an assumption, not a verified tag, and only for this field of this source). No language is attributed to any other field.
const lbField=(value,coverage,language=null,languageBasis=null)=>({value,language,languageBasis,coverage});
function lbObservation(fields){
 const present=value=>value!==null&&value!==undefined&&value!==''&&!(Array.isArray(value)&&!value.length);
 const synopsis=present(fields.synopsis);
 return {
  year:lbField(fields.year??null,fields.year==null?'absent':'verified'),runtime:lbField(fields.runtime??null,fields.runtime==null?'absent':'verified'),url:lbField(fields.url,'verified'),
  synopsis:synopsis?lbField(fields.synopsis,'verified','en','assumed'):lbField(null,'absent'),poster:present(fields.poster)?lbField(fields.poster,'verified'):lbField(null,'absent'),
  genres:{value:fields.genres||[],ids:[],unmapped:[],coverage:'verified',language:null,languageBasis:null},
 };
}
export async function fetchLetterboxd(env,{lid,tmdbAnchor=null,replaced=[],coordinator=null,fetchImpl=fetch,tools,timeoutMs=TIMEOUT_MS.letterboxd}){
 if(!LID.test(String(lid||''))||!tools||typeof tools.parseFilm!=='function')return failedAnswer('invalid_anchor');
 const start='https://boxd.it/'+lid;
 const first=await send({coordinator,fetchImpl,url:start,init:{redirect:'manual',headers:{accept:'text/html'}},timeoutMs});
 if(first.answer)return first.answer;
 let response=first.response,landing=new URL(start),redirectCode=lid;
 if(response.status>=300&&response.status<400){
  const location=response.headers?.get?.('location');
  let hop=null;
  try{hop=location?new URL(location,start):null;}catch{hop=null;}
  if(!hop||!allowedHop(location,start)||!isFilmPage(hop))return failedAnswer('unexpected_redirect',{httpStatus:response.status});
  const second=await send({coordinator,fetchImpl,url:hop.href,init:{redirect:'manual',headers:{accept:'text/html'}},timeoutMs});
  if(second.answer)return second.answer;
  response=second.response;landing=hop;
 }
 if(!response.ok)return failureOf(response.status);
 let html;
 try{html=await textOf(response);}catch{return failedAnswer('unparsable_response',{httpStatus:response.status});}
 // a challenge page behind a 200 is a blocked answer, never a page
 if(isChallenge(response.status,response.headers,html)){
  if(coordinator)await coordinator.after('letterboxd',{status:response.status,headers:response.headers,html}).catch(()=>{});
  return transport('challenge',{kind:'challenge',httpStatus:response.status});
 }
 if(!isFilmPage(landing))return failedAnswer('not_a_film_page',{httpStatus:response.status});
 const evidence=pageEvidence(html,landing,tools);
 if(evidence.kind==='page')evidence.redirectCode=redirectCode;
 const tvPage=isTvAnchor(tmdbAnchor)&&evidence.kind==='page'?pageTmdbObservation({html},evidence):null;
 // a page whose TMDB part cannot be read (cut off, doubled values) is an unreadable page, repairable, never a disagreement
 if(tvPage?.state==='tmdb_unreadable')return failedAnswer('unparsable_page',{httpStatus:response.status});
 const verdict=agreement({lid,evidence,tmdbAnchor,replaced,tvPage});
 // A page that does not parse as a film is an invalid page: repairable availability, no fallback; a page that parses but breaks a rule is a verified disagreement.
 if(evidence.kind!=='page')return failedAnswer(evidence.kind,{httpStatus:response.status});
 const hints=[];
 if(!tmdbAnchor&&evidence.tmdbIds.length)hints.push({kind:'page_tmdb_id',values:evidence.tmdbIds});
 if(!verdict.agreed)return {status:'disagreement',reason:verdict.reasons.join(','),reasons:verdict.reasons,httpStatus:response.status,hints,fields:{},credits:{status:'ok',items:[]},title:{status:'absent'},agreed:false};
 let film;
 // every correctly identified credit: the shared parser without its legacy display cap (ADR 0219 decision 8)
 try{film=tools.parseFilm(html,{},{actors:Infinity});}catch{return failedAnswer('unparsable_page',{httpStatus:response.status});}
 const name=value=>typeof value?.name==='string'?value.name:null;
 const person=(role,list)=>(list||[]).map(item=>{
  const slug=typeof item?.id==='string'&&item.id.startsWith(role+'/')?item.id.slice(role.length+1):null;
  // parseFilm falls back to the display name when a person has no profile link: that id is NOT a person slug, so it is a name-only credit
  const nameOnly=!slug||slug===item.name||slug===item.original;
  return {role,key:nameOnly?null:slug,name:name(item)||item?.original||null,nameOnly};
 });
 const lbFields={year:Number.isInteger(film.year)?film.year:(evidence.years[0]?Number(evidence.years[0]):null),runtime:Number.isInteger(film.runtime)&&film.runtime>0?film.runtime:null,synopsis:film.synopsis||null,poster:film.poster||null,url:landing.href,genres:Array.isArray(film.genres)?film.genres:[]};
 return {
  status:'ok',httpStatus:response.status,agreed:true,hints,
  fields:lbFields,observation:lbObservation(lbFields),
  // an absent or malformed credits section is unreadable, never a complete empty set (a parser that does not report `creditsComplete: true` is read as incomplete)
  credits:{status:film.creditsComplete!==true?'unreadable':'ok',items:film.creditsComplete!==true?[]:[...person('director',film.directors),...person('actor',film.actors)]},
  // The film page exposes the film's own name and an UNTYPED list of alternative titles: no title carries a language. Absence of a typed Russian title cannot be verified from it, so this is UNSUPPORTED coverage, never a
  // verified absence and never an inference from Cyrillic or an alias (a product choice, if one is wanted, is the owner's, with this evidence).
  title:{status:'unsupported'},
 };
}
