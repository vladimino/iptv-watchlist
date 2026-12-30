// ADR 0321 decision 4 (AIR-1259): the Collections read model. Composition from src/collections-store.js, every other fact from its owner by film.id in set reads, nothing copied or stored, nothing written.
// Progress is computed before any filter; filters and sorting apply before paging.
import {database,many} from './film-person-authority.js';
import {CANONICAL_READ_MAX_IDS,displayTitles} from './canonical-read-model.js';
import {readFactAuthorities,readPersonalMarks,readProgrammeSet,readWatchlistMarks} from './person-film-facts.js';
import {COLLECTION_MAX,CollectionsError,getCollection,listCollectionRows,readActiveMembers} from './collections-store.js';
import {COLLECTION_SORTS,MEMBER_FILTERS,MEMBER_SORTS,PROGRESS_FILTERS,hasUnwatchedMatch,progressOf,segmentsOf,sortCollections,sortMembers} from './domain/collections.js';

export const PAGE_DEFAULT=50;
export const PAGE_MAX=200;
const chunks=(list,size)=>Array.from({length:Math.ceil(list.length/size)},(_,at)=>list.slice(at*size,(at+1)*size));
const fail=(code,detail)=>new CollectionsError(code,detail);

export async function titlesOf(env,ids,read=displayTitles){
 const out=new Map();
 for(const part of chunks(ids,CANONICAL_READ_MAX_IDS))for(const [id,entry] of (await read(env,part)).titles)out.set(id,entry);
 return out;
}
// The owners' facts of the given Films. `deps` replaces an owner's reader (tests); `readRelease(env,ids) -> Map(filmId -> state)` is the release facts reader, absent until one exists.
// The overview shows no Film, so it loads no title or year.
async function factsOf(env,ids,deps,{overview=false}={}){
 const db=database(env),json=JSON.stringify(ids);
 const [rows,titles,personal,authorities,programme,release]=await Promise.all([
  overview?ids.map(id=>({id,original_title:null,year:null})):ids.length?many(db,'SELECT f.id,f.original_title,m.year FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))',[json]):[],
  overview?new Map():titlesOf(env,ids,deps.readTitles??displayTitles),
  readPersonalMarks(env,ids),
  readFactAuthorities(env),
  ids.length?(deps.readProgramme??readProgrammeSet)(env,{nowMs:deps.nowMs??Date.now()}):{state:'complete',marks:new Map()},
  deps.readRelease&&ids.length?deps.readRelease(env,ids):null,
 ]);
 const watchlist=await readWatchlistMarks(env,ids,authorities,{wholeSet:true});
 const films=new Map(rows.map(row=>{
  const title=titles.get(row.id)?.value??row.original_title??null,own=personal.get(row.id),readable=own.watched.coverage!=='unavailable';
  return [row.id,{filmId:row.id,title,year:row.year==null?null:Number(row.year),watched:readable?own.watched.mark==='watched':null,rated:readable?own.rating.state==='rated':null,watchlist:watchlist.get(row.id)??null,
   programme:programme.marks.get(row.id)??null,release:release?release.get(row.id)??'unknown':null}];
 }));
 return {films,sources:{watchlist:authorities.watchlist.ok===true,programme:programme.state,release:release?'read':'unavailable'}};
}
const membersOf=(list,films)=>list.filter(member=>films.has(member.filmId)).map(member=>({...films.get(member.filmId),sources:member.sources,manual:member.manual,addedAt:member.addedAt}));

// A filter that cannot be answered is refused; it never answers an empty list.
function requireSources(filters,sources,personalRead){
 if(filters.watchlist!==undefined&&!sources.watchlist)throw fail('collections_filter_unavailable','watchlist');
 if(filters.programme!==undefined&&sources.programme==='unavailable')throw fail('collections_filter_unavailable','programme');
 if(filters.release!==undefined&&sources.release!=='read')throw fail('collections_filter_unavailable','release');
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
const ALIAS_SQL="SELECT scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('letterboxd','tmdb','tmdb_tv')";
export async function selectedFilmIds(env,collectionIds){
 if(collectionIds.length>COLLECTION_MAX)throw fail('collection_invalid','collections');
 const members=await readActiveMembers(env,collectionIds);
 return [...new Set([...members.values()].flat().map(member=>member.filmId))];
}
export async function readSelection(env,{collectionIds=[]}={}){
 const rows=await listCollectionRows(env);
 const films=await selectedFilmIds(env,collectionIds);
 const aliases=films.length?await many(database(env),ALIAS_SQL,[JSON.stringify(films)]):[];
 const collator=new Intl.Collator('ru');
 return {collections:rows.map(({id,name})=>({id,name})).sort((a,b)=>collator.compare(a.name,b.name)||(a.id<b.id?-1:1)),ids:[...films,...aliases.map(row=>ALIAS_PREFIX[row.scheme]+row.value)]};
}

// The overview: every collection with its live progress.
export async function listCollections(env,{filters={},sort='name',direction='asc'}={},deps={}){
 request(filters,[...Object.keys(PROGRESS_FILTERS),...SAME_FILM],sort,COLLECTION_SORTS,direction);
 const rows=await listCollectionRows(env);
 const members=await readActiveMembers(env,rows.map(row=>row.id));
 const facts=await factsOf(env,[...new Set([...members.values()].flat().map(member=>member.filmId))],deps,{overview:true});
 const all=rows.map(row=>{
  const list=membersOf(members.get(row.id),facts.films);
  return {...row,progress:progressOf(list),segments:segmentsOf(list),members:list};
 });
 const unread=all.some(item=>item.progress.state!=='known');
 if(Object.keys(filters).length)requireSources(filters,facts.sources,!unread);
 if(sort!=='name'&&unread)throw fail('collections_filter_unavailable','personal');
 const conditions=Object.fromEntries(Object.entries(filters).filter(([key])=>SAME_FILM.includes(key)));
 const matching=all.filter(item=>Object.entries(filters).every(([key,value])=>SAME_FILM.includes(key)||PROGRESS_FILTERS[key](item.progress,value))
  &&(!Object.keys(conditions).length||hasUnwatchedMatch(item.members,conditions)));
 return {items:sortCollections(matching,sort,direction).map(({members:_,...item})=>item),total:matching.length,sources:facts.sources};
}
// One collection: progress over all active members, and one page of the filtered and sorted ones.
export async function readCollection(env,{id,filters={},sort='title',direction='asc',offset=0,limit=PAGE_DEFAULT}={},deps={}){
 request(filters,Object.keys(MEMBER_FILTERS),sort,MEMBER_SORTS,direction);
 if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>PAGE_MAX)throw fail('collection_invalid','page');
 const collection=await getCollection(env,id);
 const members=(await readActiveMembers(env,[id])).get(id);
 const facts=await factsOf(env,members.map(member=>member.filmId),deps);
 const all=membersOf(members,facts.films);
 const progress=progressOf(all);
 const personal=progress.state==='known'||!['watched','rated'].some(key=>key in filters);
 if(Object.keys(filters).length)requireSources(filters,facts.sources,personal);
 const matching=all.filter(member=>Object.entries(filters).every(([key,value])=>MEMBER_FILTERS[key](member,value)));
 const items=sortMembers(matching,sort,direction).slice(offset,offset+limit);
 return {collection,progress,segments:segmentsOf(all),items,total:matching.length,next:offset+items.length<matching.length?offset+items.length:null,sources:facts.sources};
}
