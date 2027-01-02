// ADR 0321 decision 4 (AIR-1259): the Collections read model. Composition from src/collections-store.js, every other fact from its owner by film.id in set reads, nothing copied or stored, nothing written.
// Progress is computed before any filter; filters and sorting apply before paging.
import {database,many} from './film-person-authority.js';
import {CANONICAL_READ_MAX_IDS,displayTitles} from './canonical-read-model.js';
import {listAnticipated} from './film-anticipation.js';
import {genreKey,genresOf,startedFilmsStatement} from './film-search-reader.js';
import {normalizeFilmSearchText} from './domain/film-search.js';
import {readCountriesByFilm} from './film-tmdb-detail.js';
import {listStartedIds,readAuthority as readStartedAuthority} from './started-d1.js';
import {readFactAuthorities,readPersonalMarks,readProgrammeSet,readWatchlistMarks} from './person-film-facts.js';
import {readCompletedAt} from './collection-events.js';
import {readFilmReleaseStates,releaseReady} from './film-release.js';
import {rarityByFilm,rarityFilter} from './airing-rarity-read.js';
import {COLLECTION_MAX,CollectionsError,getCollection,listCollectionRows,readActiveMembers} from './collections-store.js';
import {COLLECTION_SORTS,MEMBER_FILTERS,MEMBER_SORTS,PROGRESS_FILTERS,countUnwatchedMatches,hasUnwatchedMatch,progressOf,segmentsOf,sortCollections,sortMembers,unwatchedCounts} from './domain/collections.js';

export const PAGE_DEFAULT=50;
export const PAGE_MAX=200;
// «Последний шанс» of the main page: the archive ends within this.
export const LAST_CHANCE_MS=8*3600000;
const chunks=(list,size)=>Array.from({length:Math.ceil(list.length/size)},(_,at)=>list.slice(at*size,(at+1)*size));
const fail=(code,detail)=>new CollectionsError(code,detail);

export async function titlesOf(env,ids,read=displayTitles){
 const out=new Map();
 for(const part of chunks(ids,CANONICAL_READ_MAX_IDS))for(const [id,entry] of (await read(env,part)).titles)out.set(id,entry);
 return out;
}
// The release facts of Catalog Enrichment (ADR 0321 decision 5), computed at read time. -> Map(filmId -> 'released'|'unreleased'|'unknown'), or null where the store does not exist: then release filters are refused.
export async function readReleaseMarks(env,filmIds,{nowMs}={}){
 if(!await releaseReady(env))return null;
 const states=await readFilmReleaseStates(env,filmIds,nowMs===undefined?{}:{now:new Date(nowMs).toISOString()});
 return new Map([...states].map(([id,facts])=>[id,facts.state]));
}
// «Начатые»: a mark in the D1 mark store, matched by the statement of /films. null when that store does not answer.
async function startedSet(env,ids){
 try{
  if((await readStartedAuthority(env)).state!=='d1')return null;
  const marks=await listStartedIds(env);
  if(!marks.ok)return null;
  if(!marks.ids.length||!ids.length)return new Set();
  const statement=startedFilmsStatement(marks.ids);
  return new Set((await many(database(env),'SELECT j.value AS film_id FROM json_each(?) j WHERE j.value IN ('+statement.sql+')',[JSON.stringify(ids),...statement.params])).map(row=>row.film_id));
 }catch{return null;}
}
// «Особо жду»: the active subscriptions. null when the list cannot be read.
const anticipatedSet=async env=>{try{return new Set((await listAnticipated(env)).map(item=>item.filmId));}catch{return null;}};
// -> {ratings:Map,unknown:Set} of `deps.predictionRatings(env,ids)`, the reader of the Person page's «Прогноз» filter; null without it or at the legacy route.
const forecastOf=async(env,ids,read)=>{if(!read)return null;try{return await read(env,ids);}catch{return null;}};

// true | false | null (not known): a Film of a partly read programme is not proven to be outside its last hours.
function lastChanceOf(programme,filmId,nowMs){
 const until=programme.deadlines?.get(filmId);
 if(until!==undefined)return until>nowMs&&until-nowMs<LAST_CHANCE_MS;
 return programme.state==='complete'?false:null;
}
// The owners' facts of the given Films. `deps` replaces an owner's reader (tests). The overview shows no Film, so it loads no title or year.
// `wanted` names the facts only a filter needs (`started`, `anticipated`, `prediction`, `rare`): they are read only then.
async function factsOf(env,ids,deps,{overview=false,wanted={}}={}){
 const db=database(env),json=JSON.stringify(ids),nowMs=deps.nowMs??Date.now();
 const [rows,titles,personal,authorities,programme,release,countries,started,anticipated,forecast,rarity]=await Promise.all([
  overview?ids.map(id=>({id,original_title:null,year:null})):ids.length?many(db,'SELECT f.id,f.original_title,m.year,m.genres_json FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))',[json]):[],
  overview?new Map():titlesOf(env,ids,deps.readTitles??displayTitles),
  readPersonalMarks(env,ids),
  readFactAuthorities(env),
  ids.length?(deps.readProgramme??readProgrammeSet)(env,{nowMs}):{state:'complete',marks:new Map()},
  (deps.readRelease??readReleaseMarks)(env,ids,{nowMs:deps.nowMs}),
  overview?new Map():readCountriesByFilm(env,ids),
  wanted.started?startedSet(env,ids):null,
  wanted.anticipated?anticipatedSet(env):null,
  wanted.prediction?forecastOf(env,ids,deps.predictionRatings):null,
  wanted.rare&&ids.length?(deps.readRarity??rarityByFilm)(env,ids,{nowMs}):null,
 ]);
 const watchlist=await readWatchlistMarks(env,ids,authorities,{wholeSet:true});
 const films=new Map(rows.map(row=>{
  const title=titles.get(row.id)?.value??row.original_title??null,own=personal.get(row.id),readable=own.watched.coverage!=='unavailable';
  return [row.id,{filmId:row.id,title,year:row.year==null?null:Number(row.year),watched:readable?own.watched.mark==='watched':null,rated:readable?own.rating.state==='rated':null,rating:readable&&own.rating.state==='rated'?own.rating.value:null,watchlist:watchlist.get(row.id)??null,
   programme:programme.marks.get(row.id)??null,release:release?release.get(row.id)??'unknown':null,genres:genresOf(row.genres_json).map(genreKey),countries:countries.get(row.id)??[],
   started:started?started.has(row.id):null,anticipated:anticipated?anticipated.has(row.id):null,prediction:forecast?.ratings.get(row.id)??null,
   noForecast:!!forecast&&!forecast.ratings.has(row.id)&&!forecast.unknown.has(row.id),lastChance:lastChanceOf(programme,row.id,nowMs),rare:RARE[rarity?.get(row.id)?.status]??null}];
 }));
 const prediction=forecast?(forecast.unknown.size?'incomplete':'read'):'unavailable';
 return {films,sources:{watchlist:authorities.watchlist.ok===true&&[...watchlist.values()].every(mark=>mark!==null),programme:programme.state,release:release?'read':'unavailable',...(wanted.prediction?{prediction}:{}),...(wanted.started?{started:started?'read':'unavailable'}:{}),...(wanted.anticipated?{anticipated:anticipated?'read':'unavailable'}:{}),...(wanted.rare?{rare:rarity||!ids.length?'read':'unavailable'}:{})}};
}
const RARE={rare:true,not_rare:false};
const membersOf=(list,films)=>list.filter(member=>films.has(member.filmId)).map(member=>({...films.get(member.filmId),sources:member.sources,manual:member.manual,addedAt:member.addedAt}));

// A filter that cannot be answered is refused; it never answers an empty list.
function requireSources(filters,sources,personalRead){
 if(filters.watchlist!==undefined&&!sources.watchlist)throw fail('collections_filter_unavailable','watchlist');
 if((filters.programme!==undefined||filters.lastChance!==undefined)&&sources.programme==='unavailable')throw fail('collections_filter_unavailable','programme');
 if(filters.release!==undefined&&sources.release!=='read')throw fail('collections_filter_unavailable','release');
 for(const key of ['prediction','started','anticipated','rare'])if(filters[key]!==undefined&&sources[key]==='unavailable')throw fail('collections_filter_unavailable',key);
 if(!personalRead)throw fail('collections_filter_unavailable','personal');
}
function request(filters,allowed,sort,sorts,direction){
 for(const [key,value] of Object.entries(filters))if(!allowed.includes(key)||value===undefined)throw fail('collection_invalid','filter '+key);
 if(!Object.hasOwn(sorts,sort))throw fail('collection_invalid','sort');
 if(!['asc','desc'].includes(direction))throw fail('collection_invalid','direction');
}
const SAME_FILM=['programme','watchlist','release'];

// AIR-1263: the names of all collections and the active members of the chosen ones (OR), as canonical film.id and as the typed ids a programme card carries
// (Letterboxd id, `tmdb_<n>`, `tmdb_tv:<n>`). An unknown collection id has no members. Reads only.
const ALIAS_PREFIX={letterboxd:'',tmdb:'tmdb_',tmdb_tv:'tmdb_tv:'};
const ALIAS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('letterboxd','tmdb','tmdb_tv')";
export async function selectedFilmIds(env,collectionIds){
 if(collectionIds.length>COLLECTION_MAX)throw fail('collection_invalid','collections');
 const members=await readActiveMembers(env,collectionIds);
 return [...new Set([...members.values()].flat().map(member=>member.filmId))];
}
export const readCollectionIds=async env=>(await listCollectionRows(env)).map(row=>row.id);
// With `facet` the members of every list are read by the same one statement: `facet.members` (collection -> film.id) and `facet.aliases` (typed id or film.id -> film.id).
export async function readSelection(env,{collectionIds=[],facet=false}={}){
 const rows=await listCollectionRows(env);
 let all=null,films;
 if(facet){
  if(collectionIds.length>COLLECTION_MAX)throw fail('collection_invalid','collections');
  all=await readActiveMembers(env,rows.map(row=>row.id));
  films=[...new Set(collectionIds.flatMap(id=>(all.get(id)||[]).map(member=>member.filmId)))];
 }else films=await selectedFilmIds(env,collectionIds);
 const wanted=all?[...new Set([...all.values()].flat().map(member=>member.filmId))]:films;
 const aliases=wanted.length?await many(database(env),ALIAS_SQL,[JSON.stringify(wanted)]):[];
 const chosen=new Set(films),collator=new Intl.Collator('ru');
 return {collections:rows.map(({id,name})=>({id,name})).sort((a,b)=>collator.compare(a.name,b.name)||(a.id<b.id?-1:1)),ids:[...films,...aliases.filter(row=>chosen.has(row.film_id)).map(row=>ALIAS_PREFIX[row.scheme]+row.value)],
  ...(all?{facet:{members:Object.fromEntries([...all].map(([id,members])=>[id,members.map(member=>member.filmId)])),aliases:Object.fromEntries([...wanted.map(id=>[id,id]),...aliases.map(row=>[ALIAS_PREFIX[row.scheme]+row.value,row.film_id])])}}:{})};
}

// The overview: every collection with its live progress and the counts of its unwatched Films, all from the one set of facts read for the request.
// `matching` is the number of unwatched Films that hold every same-Film condition asked for; it is absent without such a condition.
export async function listCollections(env,{filters={},sort='name',direction='asc'}={},deps={}){
 request(filters,[...Object.keys(PROGRESS_FILTERS),...SAME_FILM],sort,COLLECTION_SORTS,direction);
 const rows=await listCollectionRows(env);
 const members=await readActiveMembers(env,rows.map(row=>row.id));
 const facts=await factsOf(env,[...new Set([...members.values()].flat().map(member=>member.filmId))],deps,{overview:true});
 const all=rows.map(row=>{
  const list=membersOf(members.get(row.id),facts.films);
  return {...row,progress:progressOf(list),segments:segmentsOf(list),sourceCount:new Set(list.flatMap(member=>member.sources)).size,members:list};
 });
 const unread=all.some(item=>item.progress.state!=='known');
 if(Object.keys(filters).length)requireSources(filters,facts.sources,!unread);
 if(sort!=='name'&&unread)throw fail('collections_filter_unavailable','personal');
 const conditions=Object.fromEntries(Object.entries(filters).filter(([key])=>SAME_FILM.includes(key)));
 const matching=all.filter(item=>Object.entries(filters).every(([key,value])=>SAME_FILM.includes(key)||PROGRESS_FILTERS[key](item.progress,value))
  &&(!Object.keys(conditions).length||hasUnwatchedMatch(item.members,conditions)));
 const done=await readCompletedAt(database(env),matching.filter(item=>item.progress.complete).map(item=>item.id));
 const narrowed=Object.keys(conditions).length>0,programmeRead=facts.sources.programme!=='unavailable';
 return {items:sortCollections(matching,sort,direction).map(({members:list,...item})=>({...item,unwatched:unwatchedCounts(list,{programmeRead}),...(narrowed?{matching:countUnwatchedMatches(list,conditions)}:{}),completedAt:done.get(item.id)??null})),total:matching.length,sources:facts.sources};
}
// One collection: progress over all active members, and one page of the filtered and sorted ones.
export async function readCollection(env,{id,filters={},sort='title',direction='asc',offset=0,limit=PAGE_DEFAULT}={},deps={}){
 request(filters,Object.keys(MEMBER_FILTERS),sort,MEMBER_SORTS,direction);
 if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>PAGE_MAX)throw fail('collection_invalid','page');
 const collection=await getCollection(env,id);
 const members=(await readActiveMembers(env,[id])).get(id);
 const facts=await factsOf(env,members.map(member=>member.filmId),deps,{wanted:Object.fromEntries(['started','anticipated','prediction','rare'].map(key=>[key,filters[key]!==undefined]))});
 const all=membersOf(members,facts.films);
 // The choices of the sidebar come from every active member, so a filter never removes its own options.
 const facets={years:[...new Set(all.map(m=>m.year).filter(Number.isInteger))].sort((a,b)=>b-a),genres:[...new Set(all.flatMap(m=>m.genres))].sort(),countries:[...new Set(all.flatMap(m=>m.countries))].sort()};
 const progress=progressOf(all);
 const personal=progress.state==='known'||!['watched','rated','rating'].some(key=>key in filters);
 if(Object.keys(filters).length)requireSources(filters,facts.sources,personal);
 // The order by the owner's rating needs the Personal facts: an unread mark is not «no rating».
 if(sort==='rating'&&all.some(member=>member.rated===null))throw fail('collections_filter_unavailable','personal');
 const matched={...filters,...(filters.genre!==undefined?{genre:[].concat(filters.genre).map(name=>genreKey(normalizeFilmSearchText(name)))}:{})};
 const holds=(member,except)=>Object.entries(matched).every(([key,value])=>key===except||MEMBER_FILTERS[key](member,value));
 const matching=all.filter(member=>holds(member));
 // The counts of the main page's pickers: genres (AND) within the selection, countries (OR) with the country choice left out.
 const count=(list,key)=>{const out={};for(const member of list)for(const value of new Set(member[key]))out[value]=(out[value]||0)+1;return out;};
 const facetCounts={genres:count(matching,'genres'),countries:count(all.filter(member=>holds(member,'country')),'countries')};
 const items=sortMembers(matching,sort,direction).slice(offset,offset+limit).map(({noForecast,lastChance,rare,...item})=>item);
 const rarityAvailable=(await rarityFilter(env,{nowMs:deps.nowMs??Date.now()})).available;
 const completedAt=progress.complete?(await readCompletedAt(database(env),[id])).get(id)??null:null;
 return {collection,progress,completedAt,segments:segmentsOf(all),items,total:matching.length,members:all.length,facets,facetCounts,rarityAvailable,next:offset+items.length<matching.length?offset+items.length:null,sources:facts.sources};
}
