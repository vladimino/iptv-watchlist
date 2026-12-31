// AIR-1087 (ADR 0293): programme_search, watchlist_get, finds_search and events_search on /mcp/site. Read-only. Every list is read through the shared service of the
// matching page (window read, Film search, Finds route, Event reader), filtered and paged on the server; nothing here is a second read model and nothing writes.
const ZONE='Europe/Madrid';
const PAGE_DEFAULT=20,PROGRAMME_MAX=24,WATCHLIST_MAX=24,FINDS_MAX=20,EVENTS_MAX=20,EVENT_FILMS=20,EVENT_DETAILS_CHARS=2000;
const MATCH_CALLS=10,MATCH_PAGE=50;

const reply=payload=>({result:{content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload}});
const refuse=(reason,extra={})=>({result:{content:[{type:'text',text:JSON.stringify({error:reason,...extra})}],structuredContent:{error:reason,...extra},isError:true}});
class Invalid extends Error{}
const need=(ok,message)=>{if(!ok)throw new Invalid(message);};
const guarded=handler=>async(args,context)=>{try{return await handler(args,context);}catch(error){if(error instanceof Invalid)return refuse('invalid_arguments',{message:error.message});throw error;}};
const optional=(args,name,check,message)=>{if(args[name]===undefined)return null;need(check(args[name]),name+' '+message);return args[name];};
const textArg=(args,name,max=200)=>{const value=optional(args,name,v=>typeof v==='string'&&v.trim().length>0&&v.length<=max,'must be a non-empty string');return value===null?null:value.trim();};
const boolArg=(args,name)=>optional(args,name,v=>typeof v==='boolean','must be a boolean');
const intArg=(args,name,low,high)=>optional(args,name,v=>Number.isInteger(v)&&v>=low&&v<=high,'must be an integer from '+low+' to '+high);
const listArg=(args,name,max=20)=>optional(args,name,v=>Array.isArray(v)&&v.length>0&&v.length<=max&&v.every(item=>typeof item==='string'&&item.trim()&&item.length<=100),'must be 1 to '+max+' strings');
const encodeCursor=value=>btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value)))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
// A cursor carries a digest of its filters, not the filters, so it stays short whatever they are; every returned cursor is accepted back.
const digest=text=>{let h=0xcbf29ce484222325n;for(const byte of new TextEncoder().encode(text))h=((h^BigInt(byte))*0x100000001b3n)&0xffffffffffffffffn;return h.toString(16).padStart(16,'0');};
const CURSOR_MAX=4000;
const decodeCursor=value=>{try{const binary=atob(value.replace(/-/g,'+').replace(/_/g,'/'));return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary,c=>c.charCodeAt(0))));}catch{throw new Invalid('cursor is not valid');}};

// ---- Europe/Madrid wall time ----
const wallFormat=new Intl.DateTimeFormat('en-CA',{timeZone:ZONE,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
const wallOf=ms=>{const part={};for(const {type,value} of wallFormat.formatToParts(new Date(ms)))part[type]=value;return part;};
const offsetAt=ms=>{const p=wallOf(ms);return Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second)-Math.floor(ms/1000)*1000;};
const madridText=ms=>{if(ms===null||ms===undefined)return null;const p=wallOf(ms),offset=offsetAt(ms)/3600000;return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute+'+0'+offset+':00';};
// The instant of a Madrid wall time. A time the spring change skips moves forward by the hour; a time the autumn change repeats is its first occurrence, or its second with `later`.
function madridInstant(date,minutes,later=false){
 const [y,m,d]=date.split('-').map(Number),wall=Date.UTC(y,m-1,d,0,minutes);
 const found=[...new Set([offsetAt(wall-12*3600000),offsetAt(wall+12*3600000)])].map(offset=>wall-offset).filter(at=>at+offsetAt(at)===wall).sort((a,b)=>a-b);
 return found.length?found[later?found.length-1:0]:wall-offsetAt(wall-12*3600000);
}
const nextDate=date=>{const [y,m,d]=date.split('-').map(Number);return new Date(Date.UTC(y,m-1,d+1)).toISOString().slice(0,10);};
const DATE=/^\d{4}-\d{2}-\d{2}$/,CLOCK=/^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf=clock=>Number(clock.slice(0,2))*60+Number(clock.slice(3));
// [from, to): `after` and `before` are Madrid clock times of `date` (default today). Without `before` the range ends at 06:00 of the next day; `before` at or before `after` is the next day.
// Without `after`, today starts now and another date starts at 00:00.
function timeRange(args,nowMs){
 const today=(p=>p.year+'-'+p.month+'-'+p.day)(wallOf(nowMs));
 const date=optional(args,'date',v=>typeof v==='string'&&DATE.test(v)&&new Date(v+'T00:00:00Z').toISOString().startsWith(v),'must be YYYY-MM-DD')??today;
 const after=optional(args,'after',v=>typeof v==='string'&&CLOCK.test(v),'must be HH:MM'),before=optional(args,'before',v=>typeof v==='string'&&CLOCK.test(v),'must be HH:MM');
 const fromMs=after!==null?madridInstant(date,minutesOf(after)):date===today?nowMs:madridInstant(date,0);
 const toMs=before===null?madridInstant(nextDate(date),360,true):madridInstant(after!==null&&minutesOf(before)<=minutesOf(after)||after===null&&minutesOf(before)===0?nextDate(date):date,minutesOf(before),true);
 need(toMs>fromMs,'the time range is empty');
 return {date,fromMs,toMs};
}

// The canonical Films whose canonical, original or alternative title matches, through the Film search reader. A text that matches more than the bound is refused, never cut.
async function titleMatches(env,q){
 const ids=new Set();let cursor=null;
 for(let call=0;call<MATCH_CALLS;call++){
  const answered=await FilmSearchReader.filmSearchResponse(env,{q,limit:MATCH_PAGE,...(cursor?{cursor}:{})},{});
  if(answered.http!==200)return {error:answered.body.error?.reason||answered.body.error?.code||'film_search_unavailable'};
  for(const item of answered.body.items)if(item.filmId)ids.add(item.filmId);
  cursor=answered.body.next??null;
  if(!cursor)return {ids:[...ids]};
 }
 return {error:'query_too_broad'};
}
const cardDependencies=env=>({predictions:films=>guideCardPredictions(env,films)});
// The facts of one card an assistant needs; the synopsis, credits and artwork stay on the Film pages.
const film=card=>card?.state==='unavailable'?{state:'unavailable',reason:card.reason}
 :{filmId:card.filmId,title:card.title,originalTitle:card.originalTitle,year:card.year,runtime:card.runtime,genres:card.genres,prediction:card.prediction,personal:card.personal,watchlist:card.watchlist,...(card.rarity?{rarity:card.rarity}:{})};

async function programmeSearch(args,{env}){
 const nowMs=Date.now(),range=timeRange(args,nowMs);
 const q=textArg(args,'q'),channels=listArg(args,'channels'),nextPerFilm=boolArg(args,'nextPerFilm')===true,watched=boolArg(args,'watched'),watchlist=boolArg(args,'watchlist'),favouritesOnly=boolArg(args,'favouritesOnly')===true,rare=boolArg(args,'rare')===true;
 const limit=intArg(args,'limit',1,PROGRAMME_MAX)??PAGE_DEFAULT,cursor=textArg(args,'cursor',CURSOR_MAX);
 // An unreadable favourites list is unknown, never an empty search (ADR 0294).
 let favourites=null;
 if(favouritesOnly)try{favourites=(await ChannelFavourites.listChannelFavourites(env)).map(item=>item.channelId);}catch{return refuse('channel_favourites_unavailable');}
 // The cursor belongs to one set of filters; `after` moving with the clock (no `after` today) is not part of it.
 const key=digest(JSON.stringify([range.date,args.after??null,args.before??null,q,channels,nextPerFilm,watched,watchlist,favourites,...(rare?['rare']:[])]));
 let after=null,fromMs=range.fromMs;
 if(cursor!==null){
  const held=decodeCursor(cursor);
  need(Array.isArray(held)&&held.length===3&&held[0]===key&&Number.isFinite(held[1])&&Array.isArray(held[2]),'cursor belongs to another query');
  fromMs=held[1];after=held[2];
 }
 let filmIds=null;
 if(q!==null){const matched=await titleMatches(env,q);if(matched.error)return refuse(matched.error);filmIds=matched.ids;}
 const found=await GuideRoute.guideProgrammeSearch(env,{fromMs,toMs:range.toMs,channels,onlyChannelIds:favourites,filmIds,nextPerFilm,watched,watchlist,rare,after,limit},{...cardDependencies(env),nowMs});
 if(!found.ok)return refuse(found.reason,found.channel?{channel:found.channel}:found.unavailable?{unavailable:found.unavailable}:{});
 return reply({timeZone:ZONE,from:madridText(fromMs),to:madridText(range.toMs),window:{from:madridText(found.window.fromMs),to:madridText(found.window.toMs)},state:found.state,reasons:found.reasons,total:found.total,
  shows:found.shows.map(show=>({channelId:show.channelId,channel:show.channel,start:madridText(show.startMs),end:madridText(show.endMs),film:film(show.card)})),
  nextCursor:found.next?encodeCursor([key,fromMs,found.next]):null});
}

async function watchlistGet(args,{env}){
 const input={watchlist:true,limit:intArg(args,'limit',1,WATCHLIST_MAX)??PAGE_DEFAULT};
 const set=(name,value)=>{if(value!==null)input[name]=value;};
 set('q',textArg(args,'q'));set('genre',textArg(args,'genre',80));set('year_min',intArg(args,'yearMin',0,9999));set('year_max',intArg(args,'yearMax',0,9999));set('runtime_max',intArg(args,'runtimeMax',0,99999));
 for(const name of ['watched','rated','available'])set(name,boolArg(args,name));
 if(boolArg(args,'rare')===true)input.rare=true;
 set('sort',optional(args,'sort',v=>['relevance','alphabetical','recent','availability'].includes(v),'is not supported'));
 set('cursor',textArg(args,'cursor',CURSOR_MAX));
 // A query that names a Film by id is answered by the identity read, which applies no other filter.
 const typed=input.q?FilmSearchReader.translateFilmSearchInput(input.q):null;
 need(!typed||!(typed.ids.length||typed.slug)||Object.keys(input).every(name=>['watchlist','limit','q','sort','cursor'].includes(name)),'q that names a Film by id takes no other filter');
 const answered=await FilmSearchReader.filmSearchResponse(env,input,{started:filmSearchStartedIds,programme:(searchEnv,options)=>PersonFilmFacts.readProgrammeSet(searchEnv,options),availability:(searchEnv,options)=>AvailabilityReader.openAvailabilityWindow(searchEnv,options),rarity:AiringRarityRead.rarityFilter});
 const body=answered.body;
 if(answered.http!==200)return refuse(body.error?.reason||body.error?.code||'watchlist_unavailable');
 if(body.unavailable)return refuse('filter_unavailable',{unavailable:body.unavailable});
 const failed=body.items.find(item=>item.kind==='identity'&&item.http===503);
 if(failed)return refuse(failed.reason||'identity_unavailable');
 // An identity hit carries its Film nested.
 const rows=body.items.map(item=>item.kind==='identity'?item.film:item).filter(item=>item?.inWatchlist);
 let cards={};
 if(rows.length){
  const found=await PersonPageRoute.guideFilmCards(env,rows.map(item=>item.filmId),cardDependencies(env));
  if(!found.ok)return refuse(found.reason);
  cards=found.films;
 }
 return reply({films:rows.map(item=>{const card=cards[item.filmId];return {filmId:item.filmId,title:item.title,originalTitle:item.originalTitle,year:item.year,...(item.availability?{availability:item.availability}:{}),
   ...(card&&card.state!=='unavailable'?{runtime:card.runtime,genres:card.genres,prediction:card.prediction,personal:{state:card.personal.state,rating:card.personal.rating.state==='rated'?card.personal.rating.value:null,watched:card.personal.watched},...(card.rarity?{rarity:card.rarity}:{})}:{facts:'unavailable'})};}),
  nextCursor:body.next??null,...(body.workBound?{partialPage:true}:{})});
}

async function findsSearch(args,{env}){
 const params=new URLSearchParams();
 const set=(name,value)=>{if(value!==null)params.append(name,String(value));};
 set('q',textArg(args,'q'));
 const channels=listArg(args,'channels');
 for(const [name,param] of [['genres','genre'],['countries','country'],['actorIds','actor'],['directorIds','director']])for(const value of listArg(args,name)??[]){
   // AIR-1236: the route drops a value that is not an ISO code, which would answer unfiltered; refuse it here.
   need(param!=='country'||/^[A-Z]{2}$/.test(value),'countries are ISO 3166-1 alpha-2 codes such as US');
   params.append(param,value);
  }
 set('period',optional(args,'period',v=>['all','archive','soon'].includes(v),'must be all, archive or soon'));
 set('prediction',optional(args,'minPrediction',v=>[3.5,4,4.5].includes(v),'must be 3.5, 4 or 4.5'));
 set('chance',optional(args,'minProbability',v=>[0.5,0.7,0.85].includes(v),'must be 0.5, 0.7 or 0.85'));
 set('from',intArg(args,'yearFrom',1900,9999));set('to',intArg(args,'yearTo',1900,9999));set('runtime',intArg(args,'runtimeMax',1,99999));
 for(const [name,param] of [['lastChance','lastChance'],['anticipated','anticipated'],['started','started'],['rare','rare']])if(boolArg(args,name)===true)params.set(param,'1');
 const limit=intArg(args,'limit',1,FINDS_MAX)??PAGE_DEFAULT,cursor=textArg(args,'cursor',CURSOR_MAX),key=digest(JSON.stringify([channels,params.toString()]));
 let offset=0,run=null;
 if(cursor!==null){
  const held=decodeCursor(cursor);
  need(Array.isArray(held)&&held.length===3&&held[0]===key&&Number.isInteger(held[2])&&held[2]>0,'cursor belongs to another query');
  run=held[1];offset=held[2];
 }
 // The route filters by the channel name on the show row; ids and catalog names are translated to it.
 if(channels){const found=await GuideRoute.guideChannelNames(env,channels);if(!found.ok)return refuse(found.reason,found.channel?{channel:found.channel}:{});for(const name of found.names)params.append('channel',name);}
 const observe={capped:false};
 const response=await catalogAvailableRoute(env,new Request('https://mcp.invalid/api/catalog/available?'+params),{pageLimit:80,observe});
 const body=await response.json();
 if(response.status!==200)return refuse(body.reason||body.code||body.error||'finds_unavailable');
 if(run!==null&&run!==body.programmeRunId)return refuse('stale_cursor');
 const films=body.films.slice(offset,offset+limit);
 return reply({generatedAt:body.generatedAt,total:body.total,
  // The Finds page is cut in SQL before its title and filter rules; `truncated` says more shows may exist than this answer can reach: narrow the filters.
  truncated:observe.capped,
  films:films.map(entry=>({...(entry.rarity?{rarity:entry.rarity}:{}),id:entry.id,tmdbId:entry.tmdbId,title:entry.title,originalTitle:entry.original,year:entry.year,runtime:entry.runtime,genres:entry.genres,
   prediction:{predictedRating:entry.prediction.predictedRating,probability4Plus:entry.prediction.probability4Plus,confidence:entry.prediction.confidence},
   availability:entry.availability??null,showsTotal:(entry.shows||[]).length,shows:(entry.shows||[]).slice(0,5).map(show=>({channelId:show.channelId,channel:show.channel,start:madridText(Number(show.start))}))})),
  nextCursor:offset+films.length<body.films.length?encodeCursor([key,body.programmeRunId,offset+films.length]):null});
}

async function eventsSearch(args,{env}){
 const type=optional(args,'type',v=>typeof v==='string'&&/^[a-z][a-z0-9_]{0,39}$/.test(v),'must be an Event type');
 const q=textArg(args,'q'),limit=intArg(args,'limit',1,EVENTS_MAX)??PAGE_DEFAULT,cursor=textArg(args,'cursor',CURSOR_MAX);
 let filmIds=null;
 if(q!==null){const matched=await titleMatches(env,q);if(matched.error)return refuse(matched.error);filmIds=matched.ids;}
 let page;
 try{page=await EventRecordReader.readEventFeed(env,{cursor,type,limit,filmIds});}
 catch(error){if(error?.code==='invalid_cursor')throw new Invalid('cursor is not valid');return refuse('events_unavailable',{code:error?.code??null});}
 const wanted=filmIds===null?null:new Set(filmIds);
 const chosen=page.events.map(event=>{const refs=event.refs||[],ordered=wanted?[...refs.filter(ref=>wanted.has(ref.filmId)),...refs.filter(ref=>!wanted.has(ref.filmId))]:refs;return {event,shown:ordered.slice(0,EVENT_FILMS),total:refs.length};});
 const ids=[...new Set(chosen.flatMap(({shown})=>shown.map(ref=>ref.filmId).filter(Boolean)))];
 let titles=new Map();
 if(ids.length){try{titles=(await CanonicalReadModel.displayTitles(env,ids)).titles;}catch{titles=new Map();}}
 return reply({events:chosen.map(({event,shown,total})=>{
   const {id,type:kind,at,rev,seq,occurredAt,phase,origin,refs,refsMore,...details}=event,size=JSON.stringify(details).length;
   return {id,type:kind,at:madridText(Date.parse(at)),...(size<=EVENT_DETAILS_CHARS?{details}:{detailsOmitted:true}),
    films:shown.map(ref=>({role:ref.role,filmId:ref.filmId??null,title:titles.get(ref.filmId)?.value??ref.title??null,year:ref.year??null,...(ref.rating!=null?{rating:ref.rating}:{})})),
    filmsTotal:total,...(total>shown.length||refsMore?{filmsTruncated:true}:{})};}),
  nextCursor:page.cursor??null});
}

const STRING={type:'string'},BOOL={type:'boolean'},INTEGER={type:'integer'},STRINGS={type:'array',items:STRING};
const tool=(name,title,description,properties,handler)=>({definition:{name,title,description,inputSchema:{type:'object',properties,additionalProperties:false},annotations:MCP_READ},handler:guarded(handler)});
mcpPublish('/mcp/site',{
 instructions:'programme_search answers what airs (Europe/Madrid times), watchlist_get the Watchlist, finds_search the Finds, events_search the history. They are paged: follow nextCursor before saying a list is complete.',
 tools:[
  tool('programme_search','Programme search','Shows of the current programme window by Europe/Madrid time, with prediction, watched and Watchlist facts per Film. date defaults to today; after/before are HH:MM; without before the range ends at 06:00 next day. q matches Film titles, channels are ids or names, nextPerFilm keeps only the next show of each Film, favouritesOnly keeps the favourite channels, rare=true keeps «rare guests» (at most 5 known airing days in 60; refused while unavailable). At most '+PROGRAMME_MAX+' shows a page.',
   {date:STRING,after:STRING,before:STRING,q:STRING,channels:STRINGS,nextPerFilm:BOOL,watched:BOOL,watchlist:BOOL,favouritesOnly:BOOL,rare:BOOL,limit:INTEGER,cursor:STRING},programmeSearch),
  tool('watchlist_get','Watchlist','The Films of the Watchlist, filtered and paged, with prediction and watched facts. available=true keeps Films watchable now, rare=true keeps «rare guests» (at most 5 known airing days in 60; refused while unavailable). At most '+WATCHLIST_MAX+' Films a page.',
   {q:STRING,genre:STRING,yearMin:INTEGER,yearMax:INTEGER,runtimeMax:INTEGER,watched:BOOL,rated:BOOL,available:BOOL,rare:BOOL,sort:STRING,limit:INTEGER,cursor:STRING},watchlistGet),
  tool('finds_search','Finds search','The Finds (unwatched discoveries predicted highly that are on TV), with the filters of the Finds page: every listed genre must match (AND), channels are any of them, countries (ISO 3166-1 codes) are any of them. rare=true keeps «rare guests» (at most 5 known airing days in 60; refused while unavailable). truncated=true means narrower filters are needed to see everything. At most '+FINDS_MAX+' Films a page.',
   {q:STRING,channels:STRINGS,genres:STRINGS,countries:STRINGS,actorIds:STRINGS,directorIds:STRINGS,period:STRING,minPrediction:{type:'number'},minProbability:{type:'number'},yearFrom:INTEGER,yearTo:INTEGER,runtimeMax:INTEGER,lastChance:BOOL,anticipated:BOOL,started:BOOL,rare:BOOL,limit:INTEGER,cursor:STRING},findsSearch),
  tool('events_search','Events search','History Events, newest first, optionally of one type and/or referencing a Film whose title matches q. At most '+EVENTS_MAX+' Events a page, '+EVENT_FILMS+' Films per Event.',
   {type:STRING,q:STRING,limit:INTEGER,cursor:STRING},eventsSearch),
 ]});
