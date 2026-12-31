// AIR-1043 (ADR 0284 decisions 1, 3, 4 and 6): the two read-only routes of «Программа», GET /api/guide/index and GET /api/guide/cards.
// The index is the window read of src/availability-reader.js joined to the channel snapshot by channelId; the cards are guideFilmCards of src/person-page-route.js.
// It only reads D1: no write, no repair, no R2, no network. Each function answers {status, body}; the Worker serves it (a HEAD drops the body).
import {airingTablesPresent} from './airing-context.js';
import {REMOVABLE_BASES} from './airing-correction.js';
import {rareFilmsOf,rarityFilter} from './airing-rarity-read.js';
import {readGuideEpoch,readGuideWindow} from './availability-reader.js';
import {guideFilmCards} from './person-page-route.js';
import {readFactAuthorities,readWatchedMarks,readWatchlistMarks,sameFactAuthorities} from './person-film-facts.js';
import {readSnapshot} from './epg-channel-d1.js';

export const GUIDE_CHANNEL_CATALOG_UNAVAILABLE='channel_catalog_unavailable';
// A channel id is an XMLTV id as stored on the show row: any non-empty text without control characters, bounded.
const CHANNEL_ID=/^[^\p{Cc}]{1,100}$/u;
const text=(a,b)=>a<b?-1:a>b?1:0;
const invalid=reason=>({status:400,body:{state:'invalid',reason}});

async function channelCatalog(env){
 try{const snapshot=await readSnapshot(env);return snapshot.ok?snapshot:null;}
 catch{return null;}
}

// AIR-1044: the Watchlist and watched marks of every Film of the window, one set statement per fact, fenced by the authorities as the cards are.
// A fact whose authority is closed, unreadable or moved during the read, or whose statement failed, is null on every Film: never 0.
async function windowFacts(env,filmIds){
 const before=await readFactAuthorities(env);
 const [watchlist,watched]=await Promise.all([readWatchlistMarks(env,filmIds,before,{wholeSet:true}),readWatchedMarks(env,filmIds,before)]);
 const after=await readFactAuthorities(env);
 const fact=(name,authority,marks)=>{
  const ok=before[authority].ok&&sameFactAuthorities({[authority]:before[authority]},{[authority]:after[authority]})&&filmIds.every(id=>marks.get(id)!==null);
  return {state:ok?'ok':'unavailable',of:id=>ok?(marks.get(id)?1:0):null};
 };
 return {watchlist:fact('watchlist','watchlist',watchlist),watched:fact('watched','personal',watched)};
}

export async function guideIndex(env,params,{nowMs=Date.now()}={}){
 const asked=params.getAll('channel');
 if(asked.length>1||(asked.length===1&&!CHANNEL_ID.test(asked[0])))return invalid('invalid_channel');
 const read=await readGuideWindow(env,{nowMs});
 if(read.status!=='ok'&&read.status!=='partial')return {status:read.http||503,body:{state:'unavailable',reason:read.reason}};
 const catalog=await channelCatalog(env);
 const reasons=catalog?[...read.reasons]:[...read.reasons,GUIDE_CHANNEL_CATALOG_UNAVAILABLE];

 const runtimes=new Map(read.films.map(film=>[film.filmId,film.runtimeMinutes??null]));
 // ADR 0333 decision 14: while the correction tables exist, the owner can correct a title-matched show and a chosen one.
 const correctable=await airingTablesPresent(env);
 const films=[],positions=new Map(),channels=new Map();
 for(const show of read.shows){
  let position=positions.get(show.filmId);
  if(position===undefined){position=films.push([show.filmId,runtimes.get(show.filmId)??null])-1;positions.set(show.filmId,position);}
  let channel=channels.get(show.channelId);
  if(!channel)channels.set(show.channelId,channel={rowName:null,shows:[]});
  channel.rowName??=show.channel;
  // ADR 0284 Amendment 1: the fourth element carries the `title_duration` match, the one basis the page draws («≈» and its reason), and ADR 0333 `correct: 1` on a show the owner can correct.
  const row=[show.startMs/1000,show.endMs===null?null:show.endMs/1000,position];
  const flags={...(show.basis==='title_duration'?{basis:show.basis,matchReason:show.matchReason}:{}),...(correctable&&REMOVABLE_BASES.includes(show.basis)?{correct:1}:{})};
  if(Object.keys(flags).length)row.push(flags);
  channel.shows.push(row);
 }

 const facts=await windowFacts(env,films.map(([filmId])=>filmId));
 for(const film of films)film.push(facts.watchlist.of(film[0]),facts.watched.of(film[0]));
 // ADR 0322: the fifth element and `facts.rare` exist only while the rarity projection answers.
 const rare=await rareFilmsOf(env,films.map(([filmId])=>filmId),{nowMs});
 if(rare)for(const film of films)film.push(rare.has(film[0])?1:0);

 const used=new Set();
 const listed=[...channels].sort((a,b)=>text(a[0],b[0])).map(([channelId,{rowName,shows}])=>{
  const known=catalog?.channels.get(channelId);
  // The effective category is the owner's, else the provider's; none is «Без категории», which the client lists last.
  const category=known?known.ownerCategoryKey??known.categoryKey??null:null;
  if(category!==null)used.add(category);
  return {channelId,name:known?.name||rowName||channelId,category,shows};
 });
 const categories=catalog?[...catalog.categories.values()].filter(category=>used.has(category.categoryKey))
  .sort((a,b)=>a.position-b.position||text(a.categoryKey,b.categoryKey)).map(category=>({key:category.categoryKey,name:category.name,position:category.position})):[];

 let selected=null;
 if(asked.length){
  const channelId=asked[0],known=catalog?.channels.get(channelId),inIndex=channels.get(channelId);
  // Without the catalog nothing proves a channel unknown.
  selected={channelId,name:known?.name||inIndex?.rowName||null,known:!catalog||!!known||!!inIndex};
 }
 return {status:200,body:{asOf:read.asOf,epoch:read.epoch,state:reasons.length?'partial':'complete',reasons,window:read.window,categories,channels:listed,films,facts:{watchlist:facts.watchlist.state,watched:facts.watched.state,...(rare?{rare:'ok'}:{})},selected}};
}

// The card of the wire: guideFilmCards' sections flattened to the Film card the page draws, each section keeping its state (ADR 0284 decision 3).
function wireCard(card){
 if(card.state==='unavailable')return card;
 const {title,metadata,credits,links,prediction,presentation,personal,watchlist,started}=card;
 const scored=prediction.mark.state==='current'||prediction.mark.state==='stale';
 const {state:markState,...value}=prediction.mark;
 const {state:chipState,...chips}=presentation;
 return {filmId:card.filmId,title:title.value,titleState:title.titleState,
  originalTitle:metadata.originalTitle??null,year:metadata.year??null,runtime:metadata.runtime??null,genres:metadata.genres??[],...(metadata.countries?{countries:metadata.countries}:{}),synopsis:metadata.synopsis??null,poster:metadata.poster??null,
  metadata:{state:metadata.state},
  links:{state:links.state,...(links.letterboxdLid?{letterboxdLid:links.letterboxdLid}:{}),...(links.tmdbId?{tmdbId:links.tmdbId}:{})},
  credits,
  prediction:{state:prediction.state,...(scored?{value:{...value,stale:markState==='stale'}}:{})},
  chips:{state:chipState,moodIds:chips.moodIds??[],moodGroups:chips.moodGroups??[],plotMechanics:chips.plotMechanics??[]},
  personal:{state:personal.state,rating:personal.rating.state==='rated'?personal.rating.value:null,ratingState:personal.rating.state,watched:personal.watched},
  watchlist:{state:watchlist.state,member:watchlist.state==='unavailable'?null:watchlist.state==='present'},
  // `present` means the control applies (`id` is what POST /api/started takes); whether the mark is on is read from GET /api/started.
  started:{state:started.id?'present':started.state,id:started.id},
  ...(card.rarity?{rarity:card.rarity}:{})};
}

// AIR-1087: the channels a caller names by id or catalog name, over the rows of one window read. -> {ids, names (as stored on the rows)} or {unknown}.
function askedChannels(channels,shows,catalog){
 const rowNames=new Map();
 for(const show of shows)if(!rowNames.get(show.channelId))rowNames.set(show.channelId,show.channel);
 const nameOf=id=>catalog?.channels.get(id)?.name||rowNames.get(id)||id;
 const known=new Set([...(catalog?catalog.channels.keys():[]),...rowNames.keys()]),ids=new Set();
 for(const asked of channels){
  const folded=asked.trim().toLocaleLowerCase('ru');
  const hits=known.has(asked)?[asked]:[...known].filter(id=>[nameOf(id),rowNames.get(id)??''].some(name=>name.trim().toLocaleLowerCase('ru')===folded));
  if(!hits.length)return {unknown:asked};
  for(const id of hits)ids.add(id);
 }
 return {ids,names:[...new Set(shows.filter(show=>ids.has(show.channelId)&&show.channel).map(show=>show.channel))]};
}
// The row names of those channels, for a reader that filters by name. A channel without a show in the window keeps its catalog name, which matches nothing.
export async function guideChannelNames(env,channels,{nowMs=Date.now()}={}){
 const read=await readGuideWindow(env,{nowMs});
 if(read.status!=='ok'&&read.status!=='partial')return {ok:false,reason:read.reason};
 const catalog=await channelCatalog(env),found=askedChannels(channels,read.shows,catalog);
 if(found.unknown!==undefined)return {ok:false,reason:'unknown_channel',channel:found.unknown};
 return {ok:true,names:found.names.length?found.names:[...found.ids].map(id=>catalog?.channels.get(id)?.name||id)};
}

// AIR-1125: the display name of each channel id and whether the window has shows on it; an unreadable window leaves `inProgramme` null (unknown).
export async function guideChannelLabels(env,ids,{nowMs=Date.now()}={}){
 const read=await readGuideWindow(env,{nowMs}),readable=read.status==='ok'||read.status==='partial',catalog=await channelCatalog(env),rowNames=new Map();
 if(readable)for(const show of read.shows)if(!rowNames.get(show.channelId))rowNames.set(show.channelId,show.channel);
 return new Map(ids.map(id=>[id,{name:catalog?.channels.get(id)?.name||rowNames.get(id)||null,inProgramme:readable?rowNames.has(id):null}]));
}

// AIR-1087: the server-side programme search over the same window read as the index: shows that START in [fromMs,toMs), filtered, keyset-paged by (start, channel, Film).
// `channels` are channel ids or catalog names; `filmIds` (null = any) is the caller's title match; `watched`/`watchlist` filter by the marks and refuse when the fact is unreadable; `rare` keeps the Films the index marks rare, and refuses with `unavailable` while the projection gives no answer.
export async function guideProgrammeSearch(env,{fromMs,toMs,channels=null,onlyChannelIds=null,filmIds=null,nextPerFilm=false,watched=null,watchlist=null,rare=false,after=null,limit=20}={},{predictions=null,nowMs=Date.now()}={}){
 const read=await readGuideWindow(env,{nowMs});
 if(read.status!=='ok'&&read.status!=='partial')return {ok:false,reason:read.reason};
 const catalog=await channelCatalog(env);
 const reasons=catalog?[...read.reasons]:[...read.reasons,GUIDE_CHANNEL_CATALOG_UNAVAILABLE];
 const rowNames=new Map();
 for(const show of read.shows)if(!rowNames.get(show.channelId))rowNames.set(show.channelId,show.channel);
 const nameOf=id=>catalog?.channels.get(id)?.name||rowNames.get(id)||id;
 let wanted=null;
 if(channels){
  const found=askedChannels(channels,read.shows,catalog);
  if(found.unknown!==undefined)return {ok:false,reason:'unknown_channel',channel:found.unknown};
  wanted=found.ids;
 }
 const films=filmIds?new Set(filmIds):null,only=onlyChannelIds?new Set(onlyChannelIds):null;
 let shows=read.shows.filter(show=>show.startMs>=fromMs&&show.startMs<toMs&&(!wanted||wanted.has(show.channelId))&&(!only||only.has(show.channelId))&&(!films||films.has(show.filmId)));
 const facts=await windowFacts(env,[...new Set(shows.map(show=>show.filmId))]);
 for(const [name,asked] of [['watched',watched],['watchlist',watchlist]]){
  if(asked===null)continue;
  if(facts[name].state!=='ok')return {ok:false,reason:name+'_unavailable'};
  shows=shows.filter(show=>facts[name].of(show.filmId)===(asked?1:0));
 }
 // AIR-1272: the index's own set of rare Films, applied before the page is cut.
 if(rare){
  const films=await rareFilmsOf(env,[...new Set(shows.map(show=>show.filmId))],{nowMs});
  if(!films)return {ok:false,reason:'filter_unavailable',unavailable:[{kind:'filter',facet:'rare',capability:'unavailable',reason:(await rarityFilter(env,{nowMs})).reason||'rarity_read_unavailable'}]};
  shows=shows.filter(show=>films.has(show.filmId));
 }
 if(nextPerFilm){const seen=new Set();shows=shows.filter(show=>!seen.has(show.filmId)&&seen.add(show.filmId));}
 const total=shows.length;
 // The window is ordered by (startMs, channelId, filmId); `after` is the last row of the previous page.
 if(after)shows=shows.filter(show=>(show.startMs-after[0]||text(show.channelId,after[1])||text(show.filmId,after[2]))>0);
 const page=shows.slice(0,limit);
 let cards={};
 if(page.length){
  const answered=await guideFilmCards(env,[...new Set(page.map(show=>show.filmId))],{predictions});
  if(!answered.ok)return {ok:false,reason:answered.reason};
  cards=answered.films;
 }
 const last=page[page.length-1];
 return {ok:true,asOf:read.asOf,state:reasons.length?'partial':'complete',reasons,window:read.window,total,
  shows:page.map(show=>({...show,channel:nameOf(show.channelId),card:wireCard(cards[show.filmId])})),
  next:shows.length>page.length?[last.startMs,last.channelId,last.filmId]:null};
}

// `predictions` is guideFilmCards' dependency. The epoch is read after the cards; when it cannot be read it is null and the cards are still answered.
export async function guideCards(env,params,{predictions=null,nowMs=Date.now()}={}){
 const answered=await guideFilmCards(env,params.getAll('film'),{predictions});
 if(!answered.ok)return invalid(answered.reason);
 const epoch=await readGuideEpoch(env);
 return {status:200,body:{asOf:nowMs,epoch:epoch.status==='ok'?epoch.epoch:null,films:Object.fromEntries(Object.entries(answered.films).map(([id,card])=>[id,wireCard(card)]))}};
}
