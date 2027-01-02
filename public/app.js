'use strict';
let CUTOFF = Date.now();
let WINDOW_START=null,WINDOW_END=null;
let MAX_YEAR = Number(new Intl.DateTimeFormat('en',{timeZone:'Europe/Madrid',year:'numeric'}).format(new Date()));
let report = null;
let enrichment={profile:null,films:{}};
let ratingsLoaded=false,enrichmentUnavailable=false;
const MECHANIC_LABELS={heist:'Ограбление',scam:'Афера',investigation:'Расследование',mystery:'Загадка',puzzle:'Головоломка',chase_escape:'Погоня / побег',rescue:'Спасение',escort_protection:'Защита / сопровождение',survival:'Выживание',siege:'Осада',ticking_clock:'Гонка со временем',expedition_discovery:'Экспедиция / исследование',plan_counterplan:'План / контрплан',multi_party_conflict:'Несколько сторон',world_discovery:'Открытие мира',causal_mosaic:'Причинная мозаика',hidden_design:'Скрытый замысел'};
const normalizeMood=value=>typeof value==='string'?value.normalize('NFKC').toLocaleLowerCase('ru').replace(/\s+/g,' ').trim():'';
const MOOD_LABELS={tense:'Напряжённый',dark:'Мрачный',light:'Лёгкий',adventurous:'Приключенческий',dynamic:'Динамичный',epic:'Масштабный',violent:'Жёсткий',funny:'Комедийный',black_humor:'Чёрный юмор',satirical:'Сатирический',absurd:'Абсурдный',romantic:'Романтический',warm:'Тёплый',touching:'Трогательный',inspiring:'Вдохновляющий',melancholic:'Меланхоличный',tragic:'Трагический',contemplative:'Созерцательный',surreal:'Сюрреалистический',eerie:'Мистический / пугающий',paranoid:'Параноидальный',noir:'Нуарный',military:'Военная тема',historical:'Историческая тема',family:'Семья и отношения',friendship:'Дружба и команда',political:'Политика и общество',revenge:'Месть и возмездие'};
const MOOD_GROUPS={tone:['tense','dark','light','adventurous','dynamic','epic','funny','black_humor','satirical','romantic','warm','touching','inspiring','melancholic','tragic','contemplative','paranoid','eerie'],theme:['military','historical','political','family','friendship','revenge'],style:['noir','surreal','absurd'],property:['violent']};
const MOOD_GROUP_ORDER=['tone','theme','style','property'];
const MOOD_GROUP_LABELS={tone:'Настроение',theme:'Темы',style:'Стиль',property:'Особенности'};
const GENERIC_THEME_IDS=new Set(['family','military','political','historical','revenge']);
const moodLabel=id=>MOOD_LABELS[id]||id;
function moodBucket(id){for(const bucket of MOOD_GROUP_ORDER)if(MOOD_GROUPS[bucket].includes(id))return bucket;return '';}
const EXECUTION_FILTERS=[
 {id:'plot_engine',label:'Сюжетный двигатель',values:[['weak','слабый'],['medium','средний'],['strong','сильный']]},
 {id:'pace',label:'Темп',values:[['slow','медленный'],['medium','средний'],['fast','быстрый'],['variable','переменный']]},
 {id:'stakes',label:'Ставки',values:[['low','низкие'],['medium','средние'],['high','высокие']]},
 {id:'decision_logic',label:'Логика решений',values:[['weak','слабая'],['mixed','смешанная'],['strong','сильная']]},
 {id:'protagonist_competence',label:'Компетентность героя',values:[['low','низкая'],['mixed','смешанная'],['high','высокая']]},
 {id:'opposition_competence',label:'Компетентность противника',values:[['low','низкая'],['mixed','смешанная'],['high','высокая']]},
 {id:'problem_solving',label:'Решение задач',values:[['weak','слабое'],['medium','среднее'],['strong','сильное']]},
 {id:'plan_counterplan_strength',label:'План и контрплан',values:[['none','нет'],['weak','слабый'],['medium','средний'],['strong','сильный']]},
 {id:'multi_party_goals',label:'Цели сторон',values:[['none','нет'],['weak','слабые'],['medium','средние'],['strong','сильные']]},
 {id:'chemistry',label:'Химия',values:[['weak','слабая'],['medium','средняя'],['strong','сильная']]},
 {id:'payoff',label:'Отдача',values:[['weak','слабая'],['mixed','смешанная'],['strong','сильная']]},
 {id:'ending_quality',label:'Финал',values:[['weak','слабый'],['mixed','смешанный'],['strong','сильный']]},
 {id:'technical_plausibility',label:'Правдоподобие',values:[['weak','слабое'],['mixed','смешанное'],['strong','сильное']]},
];
const EXECUTION_VALUES=Object.fromEntries(EXECUTION_FILTERS.map(dimension=>[dimension.id,Object.fromEntries(dimension.values)]));
const EXECUTION_RANK={plot_engine:['weak','medium','strong'],decision_logic:['weak','mixed','strong'],protagonist_competence:['low','mixed','high'],problem_solving:['weak','medium','strong'],chemistry:['weak','medium','strong'],payoff:['weak','mixed','strong'],ending_quality:['weak','mixed','strong'],technical_plausibility:['weak','mixed','strong']};
function emptyExecution(){return Object.fromEntries(EXECUTION_FILTERS.map(dimension=>[dimension.id,new Set()]));}
function executionActive(){return EXECUTION_FILTERS.some(dimension=>state.execution[dimension.id]?.size);}
function moodIdsFromUrl(value){const key=normalizeMood(value).replace(/ё/g,"е").replace(/[^\p{L}\p{N}]+/gu," ").trim();if(Object.hasOwn(MOOD_LABELS,value))return [value];const direct=Object.entries(MOOD_LABELS).filter(([,label])=>normalizeMood(label).replace(/ё/g,"е").replace(/[^\p{L}\p{N}]+/gu," ").trim()===key).map(([id])=>id);return direct.length?direct:enrichment.moodVocabulary?.aliases?.[key]||[];}
let mechanics=[],moods=[];
function defaultSearchScopes(){return {titles:true,people:false,plot:false};}
const SEARCH_SCOPE_IDS=['titles','people','plot'];
const state = { shortlistMode:'available', period: 'all', sort: 'personal', sortExplicit:false, viewing: 'any', minPrediction: null, minProbability: null, myRating: null, startedOnly: false, lastChanceOnly: false, anticipatedOnly: false, rareOnly: false, lists:new Set(), includeUnscheduled: false, directors: '', actors: '', query: '', searchScopes:defaultSearchScopes(), countries:new Set(), genres: new Set(), mechanics:new Set(), moods:new Set(), channels:new Set(), execution:emptyExecution(), from: 1900, to: MAX_YEAR, maxRuntime: null };
const APP_QUERY_KEYS = ['shortlist','view','period','q','searchIn','sort','genre','country','mechanic','mood','channel','execution','from','to','runtime','viewing','started','lastChance','anticipated','rare','collection','director','actor','prediction','chance','rating'];
let urlReady=false,urlRestoring=false,viewClock=null,programmeRefreshError=false;
function nowMs(){return viewClock??Date.now();}
function finiteTime(value){const n=typeof value==='number'?value:Date.parse(value);return Number.isFinite(n)?n:null;}
function effectiveWindow(snapshot,now){
 const clock=finiteTime(now);
 if(clock===null)return {basis:'unavailable',now:null,envelope:null,archive:null,future:null,black:true,epgEnd:null};
 const from=finiteTime(snapshot?.window?.from),to=finiteTime(snapshot?.window?.to);
 let envelope=null,basis='snapshot';
 if(from!==null&&to!==null&&from<to)envelope={from,to};
 else{const cutoff=finiteTime(snapshot?.cutoff)??finiteTime(snapshot?.updatedAt);if(cutoff===null)return {basis:'unavailable',now:clock,envelope:null,archive:null,future:null,black:true,epgEnd:finiteTime(snapshot?.stats?.epgEnd)};envelope={from:cutoff-72*3600000,to:cutoff+24*3600000};basis='estimate';}
 // The retained window (up to 168 h ahead) is storage and coverage metadata. What the reader sees stays the rolling [now - 72 h, now + 24 h]:
 // a show further ahead is kept but hidden until the clock reaches 24 h before it, with or without a fresh EPG sync.
 const retained=envelope;envelope={from:retained.from,to:Math.min(retained.to,clock+24*3600000)};
 const archiveFrom=Math.max(envelope.from,clock-72*3600000),archiveTo=Math.min(envelope.to,clock);
 const archive=archiveFrom<archiveTo?{from:archiveFrom,to:archiveTo,fromExclusive:archiveFrom===clock-72*3600000}:null;
 const futureFrom=Math.max(envelope.from,clock);
 const future=futureFrom<envelope.to?{from:futureFrom,to:envelope.to}:null;
 return {basis,now:clock,envelope,retained,archive,future,black:!archive&&!future,epgEnd:finiteTime(snapshot?.stats?.epgEnd)};
}
function viewingClock(){if(viewClock!=null)return viewClock;if(!report&&WINDOW_START!=null&&Number.isFinite(CUTOFF))return CUTOFF;return Date.now();}
function snapshotForClock(now){if(report)return report;if(WINDOW_START!=null&&WINDOW_END!=null)return {window:{from:WINDOW_START,to:WINDOW_END},cutoff:CUTOFF};return {updatedAt:now};}
function viewingWindow(now=viewingClock()){return effectiveWindow(snapshotForClock(now),now);}
function showStart(show){const start=finiteTime(show?.start);if(start!==null)return start;return Number.isFinite(CUTOFF)&&Number.isFinite(Number(show?.offset))?CUTOFF+Number(show.offset)*3600000:null;}
function inEnvelope(model,start){return !!model?.envelope&&start!==null&&start>=model.envelope.from&&start<model.envelope.to;}
function onAir(model,show){const start=showStart(show),end=finiteTime(show?.end);return inEnvelope(model,start)&&start<=model.now&&end!==null&&end>model.now;}
function inArchive(model,show){const start=showStart(show);if(!model?.now||!inEnvelope(model,start)||start>model.now)return false;if(onAir(model,show))return true;return start>model.now-72*3600000&&start+72*3600000>model.now;}
function inFuture(model,show){const start=showStart(show);return !!model?.now&&inEnvelope(model,start)&&start>model.now;}
function blackZone(){const model=viewingWindow();return !!model?.envelope&&model.black;}
// AIR-434: the period filter «Все показы / Архив / Скоро» and the shortlist «Доступно / Скоро» are film-level states of the one lifecycle (ADR 0114).
// Old links and saved presets used `period=future` (the former «Следующие сутки») and `shortlist=today`/`now`: they are normalised, never rejected.
function normalizePeriod(value){return value==='all'||value==='archive'?value:value==='soon'||value==='future'?'soon':null;}
function normalizeShortlistMode(value){return value==='soon'||value==='today'?'soon':'available';}
// A film with no show in the window is listed only under «Все показы» and only when «включить без показа» is on; it is never an archive or a soon film. The black zone keeps
// listing the watchlist under every tab (its counters stay 0, see `countedScope`).
function inSelectedScope(film,period=state.period){if(periodShows(film,period).length>0)return true;if(periodShows(film,'all').length>0)return false;if(blackZone()&&!state.lastChanceOnly)return true;return (normalizePeriod(period)||'all')==='all'&&!!state.includeUnscheduled;}
function countedScope(film,period){if(blackZone()&&period!=='all')return periodShows(film,period).length>0;return inSelectedScope(film,period);}
function parseSearchScopes(value){
 if(value==null||!String(value).trim())return defaultSearchScopes();
 const tokens=new Set(String(value).split(',').map(item=>item.trim()).filter(id=>SEARCH_SCOPE_IDS.includes(id)));
 if(!tokens.size)return defaultSearchScopes();
 return {titles:tokens.has('titles'),people:tokens.has('people'),plot:tokens.has('plot')};
}
function activeSearchScopes(scopes){
 const source=scopes&&typeof scopes==='object'?scopes:defaultSearchScopes();
 const next={titles:!!source.titles,people:!!source.people,plot:!!source.plot};
 return SEARCH_SCOPE_IDS.some(id=>next[id])?next:defaultSearchScopes();
}
function searchScopeParam(scopes=activeSearchScopes(state.searchScopes)){
 const ids=SEARCH_SCOPE_IDS.filter(id=>scopes[id]);
 return ids.length===1&&ids[0]==='titles'?'':ids.join(',');
}
function setSearchScope(id,enabled){
 if(!SEARCH_SCOPE_IDS.includes(id))return false;
 const next={...activeSearchScopes(state.searchScopes),[id]:!!enabled};
 if(!SEARCH_SCOPE_IDS.some(key=>next[key]))return false;
 state.searchScopes=next;
 return true;
}
function syncSearchControls(){
 const input=$('#search');
 if(input&&input.value!==state.query){
  const start=input.selectionStart,end=input.selectionEnd,focused=document.activeElement===input;
  input.value=state.query;
  if(focused&&start!=null&&typeof input.setSelectionRange==='function')input.setSelectionRange(Math.min(start,input.value.length),Math.min(end??start,input.value.length));
 }
 const scopes=activeSearchScopes(state.searchScopes),enabled=SEARCH_SCOPE_IDS.filter(id=>scopes[id]);
 document.querySelectorAll('[data-search-scope]').forEach(button=>{
  const on=!!scopes[button.dataset.searchScope];
  button.setAttribute('aria-pressed',String(on));
  if(on&&enabled.length===1)button.setAttribute('aria-disabled','true');
  else button.removeAttribute('aria-disabled');
 });
}
function readUrlState(url){
 const p=url.searchParams,defaults={shortlistMode:'available',period:'all',sort:'personal',sortExplicit:false,viewing:'any',minPrediction:null,minProbability:null,myRating:null,startedOnly:false,lastChanceOnly:false,anticipatedOnly:false,rareOnly:false,lists:new Set(),includeUnscheduled:false,directors:'',actors:'',query:'',searchScopes:parseSearchScopes(p.get('searchIn')),genres:new Set(),countries:new Set(),mechanics:new Set(),moods:new Set(),channels:new Set(),execution:emptyExecution(),from:1900,to:MAX_YEAR,maxRuntime:null};
 defaults.shortlistMode=normalizeShortlistMode(p.get('shortlist'));
 if(p.get('view')==='watchlist')defaults.includeUnscheduled=true;
 defaults.period=normalizePeriod(p.get('period'))||'all';
 // AIR-382, AIR-626: «Для меня» is the default, with or without a search query. The retired `time` and `relevance` sorts (old links,
 // history entries and return targets) and any unknown value fall back to it; the parameter is dropped at the next URL normalization.
 if(['title','personal','expiring'].includes(p.get('sort'))){defaults.sort=p.get('sort');defaults.sortExplicit=true;}
 if(['any','new','rewatch'].includes(p.get('viewing')))defaults.viewing=p.get('viewing');
 defaults.query=p.get('q')||'';
 defaults.genres=new Set(p.getAll('genre').map(genre=>genre.trim()).filter(Boolean));
 defaults.mechanics=new Set(p.getAll('mechanic').filter(m=>Object.hasOwn(MECHANIC_LABELS,m)));
 defaults.moods=new Set(p.getAll('mood').flatMap(moodIdsFromUrl).filter(m=>Object.hasOwn(MOOD_LABELS,m)));
 defaults.countries=new Set(p.getAll('country').filter(code=>/^[A-Z]{2}$/.test(code)));
 defaults.channels=new Set(p.getAll('channel').map(channel=>channel.trim()).filter(Boolean));
 for(const item of p.getAll('execution')){const separator=item.indexOf(':');if(separator<1)continue;const dimension=item.slice(0,separator),value=item.slice(separator+1);if(!Object.hasOwn(EXECUTION_VALUES,dimension)||!Object.hasOwn(EXECUTION_VALUES[dimension],value))continue;defaults.execution[dimension].add(value);}
 const year=key=>/^\d{4}$/.test(p.get(key)||'')?Number(p.get(key)):null;
 const from=year('from'),to=year('to');
 if(from!==null&&from>=1900&&from<=MAX_YEAR)defaults.from=from;
 if(to!==null&&to>=1900&&to<=MAX_YEAR)defaults.to=to;
 if(defaults.from>defaults.to){defaults.from=1900;defaults.to=MAX_YEAR;}
 const runtime=p.get('runtime');if(/^[1-9]\d*$/.test(runtime||'')&&Number.isSafeInteger(Number(runtime)))defaults.maxRuntime=Number(runtime);
 if(p.get('started')==='1')defaults.startedOnly=true;
 if(p.get('lastChance')==='1')defaults.lastChanceOnly=true;
 if(p.get('anticipated')==='1')defaults.anticipatedOnly=true;
 if(p.get('rare')==='1')defaults.rareOnly=true;
 defaults.lists=new Set(p.getAll('collection').filter(id=>/^collection:[^\p{Cc}]{1,190}$/u.test(id)));
 for(const [key,param] of [['directors','director'],['actors','actor']]){const id=p.get(param);if(id&&id.length<=200&&!/[\s#&?]/.test(id))defaults[key]=id;}
 const prediction=Number(p.get('prediction')),chance=Number(p.get('chance'));
 if([3.5,4,4.5].includes(prediction))defaults.minPrediction=prediction;
 if([0.5,0.7,0.85].includes(chance))defaults.minProbability=chance;
 defaults.myRating=myRatingOf(p.get('rating'));
 return defaults;
}
function urlForState(current){
 const url=new URL(current);for(const key of APP_QUERY_KEYS)url.searchParams.delete(key);
 const add=(key,value)=>url.searchParams.append(key,String(value));
 if(state.shortlistMode==='soon')add('shortlist','soon');
 if(state.includeUnscheduled)add('view','watchlist');
 if(state.period!=='all')add('period',state.period);
 if(state.query)add('q',state.query);
 const searchIn=searchScopeParam();if(searchIn)add('searchIn',searchIn);
 if(state.sort!=='personal')add('sort',state.sort);
 else if(state.sortExplicit)add('sort','personal');
 for(const genre of [...state.genres].sort((a,b)=>a.localeCompare(b,'ru')))add('genre',genre);
 for(const country of [...state.countries].sort())add('country',country);
 for(const mechanic of [...state.mechanics].sort())add('mechanic',mechanic);
 for(const mood of [...state.moods].sort((a,b)=>a.localeCompare(b,'ru')))add('mood',mood);
 for(const channel of [...state.channels].sort((a,b)=>a.localeCompare(b,'ru')))add('channel',channel);
 for(const dimension of EXECUTION_FILTERS){const selected=state.execution[dimension.id];if(!selected)continue;for(const [value] of dimension.values)if(selected.has(value))add('execution',`${dimension.id}:${value}`);}
 if(state.from!==1900)add('from',state.from);
 if(state.to!==MAX_YEAR)add('to',state.to);
 if(state.maxRuntime!==null)add('runtime',state.maxRuntime);
 if(state.viewing!=='any')add('viewing',state.viewing);
 if(state.startedOnly)add('started',1);
 if(state.lastChanceOnly)add('lastChance',1);
 if(state.anticipatedOnly)add('anticipated',1);
 if(state.rareOnly)add('rare',1);
 for(const id of [...(state.lists||[])].sort())add('collection',id);
 if(state.directors)add('director',state.directors);
 if(state.actors)add('actor',state.actors);
 if(state.minPrediction!==null)add('prediction',state.minPrediction);
 if(state.minProbability!==null)add('chance',state.minProbability);
 if(state.myRating!==null)add('rating',state.myRating);
 return url;
}
function filterStateKey(snapshot=state){
 const execution={};
 for(const dimension of EXECUTION_FILTERS)execution[dimension.id]=[...(snapshot.execution?.[dimension.id]||[])].sort();
 const scopes=activeSearchScopes(snapshot.searchScopes);
 return JSON.stringify({shortlistMode:snapshot.shortlistMode,period:snapshot.period,sort:snapshot.sort,viewing:snapshot.viewing,minPrediction:snapshot.minPrediction,minProbability:snapshot.minProbability,myRating:snapshot.myRating??null,startedOnly:!!snapshot.startedOnly,lastChanceOnly:!!snapshot.lastChanceOnly,anticipatedOnly:!!snapshot.anticipatedOnly,rareOnly:!!snapshot.rareOnly,lists:[...(snapshot.lists||[])].sort(),includeUnscheduled:!!snapshot.includeUnscheduled,directors:snapshot.directors||'',actors:snapshot.actors||'',query:snapshot.query||'',searchScopes:{titles:scopes.titles,people:scopes.people,plot:scopes.plot},genres:[...(snapshot.genres||[])].sort(),countries:[...(snapshot.countries||[])].sort(),mechanics:[...(snapshot.mechanics||[])].sort(),moods:[...(snapshot.moods||[])].sort(),channels:[...(snapshot.channels||[])].sort(),execution,from:snapshot.from,to:snapshot.to,maxRuntime:snapshot.maxRuntime});
}
function eventsRequested(href=window.location.href){const url=new URL(href);if(url.searchParams.get('screen')==='events')return true;const path=url.pathname.replace(/\/+$/,'')||'/';return path==='/events';}
const FILM_ID=/^[A-Za-z0-9_-]{1,80}$/;
const FILM_CONTROL='a,button,summary,input,select,label,textarea';
// A route id this page can read a Film by: `tmdb_<n>`, `tmdb_tv:<n>`, `film:<id>` or a Letterboxd id.
function filmRouteId(id){if(/^tmdb_[1-9]\d{0,11}$/.test(id)||/^tmdb_tv:[1-9]\d{0,11}$/.test(id)||/^film:[\x21-\x7e]{1,200}$/.test(id))return id;return FILM_ID.test(id)&&!id.startsWith('tmdb_')?id:null;}
// The address `/film/<segment>` is the `film.id` without `film:` (ADR 0243 decision 5), so a bare segment names that Film; `tmdb_<n>` stays the TMDB alias.
// An older spelling is redirected by the server before this page sees it.
function filmIdFromLocation(href=window.location.href){const path=new URL(href,'https://iptv.local').pathname.replace(/\/+$/,'')||'/';const match=path.match(/^\/film\/([^/]+)$/);if(!match)return null;let id;try{id=decodeURIComponent(match[1]);}catch{return null;}if(id.startsWith('tmdb_')&&!id.startsWith('tmdb_tv:')||id.startsWith('film:'))return filmRouteId(id);return !id.includes('%')&&/^[\x21-\x7e]{1,200}$/.test(id)?'film:'+id:null;}
function filmSearchFrom(href){const url=new URL(href);url.searchParams.delete('screen');return url.search;}
// AIR-380: the way back to the programme is the home target carried in the URL of the screen (`return`, see return-home.js), never remembered in
// storage: a bookmark or a deep link goes to the canonical home, and a reload keeps the target. The filters a bare home shows are AIR-1204 (below).
function currentPathname(){return new URL(window.location.href).pathname.replace(/\/+$/,'')||'/';}
function onHomeScreen(){return currentPathname()==='/'&&!eventsRequested()&&!filmIdFromLocation();}
function homeTarget(){const here=new URL(window.location.href);return onHomeScreen()?ReturnHome.ofHomeLocation(here):ReturnHome.fromSearch(here.search);}
function refreshReturnLinks(){ReturnHome.decorate(document,homeTarget());}
// A Person page has its own one way back, «К списку»; the navigation keeps the home and the programme.
function syncReturnLink(){const link=$('#return-home');if(link)link.hidden=!(filmScreen||eventsScreen||personScreen&&personScreen.kind!=='person');refreshReturnLinks();markNav();}
// ADR 0284: the «Программа» screen (/guide) is its own module, GuidePage (guide-page.js); this file routes to it and draws one of its cards.
let guideScreen=false;
function guideRequested(){return currentPathname()==='/guide';}
function guideTarget(){const here=new URL(window.location.href);return ReturnHome.parseTarget(here.pathname+here.search+here.hash)||'/guide';}
// The return target of a screen opened from the current one: the guide with its channel, or the home target.
function originTarget(){return guideScreen&&guideRequested()?guideTarget():homeTarget();}
function fromStartScreen(){return onHomeScreen()||guideScreen&&guideRequested();}
function saveGuide(){if(guideScreen&&typeof GuidePage!=='undefined')GuidePage.save();}
function applyGuideScreen(on,navigation){
 // Every navigation passes here, so the collection screen closes with it (AIR-1262).
 if(typeof applyCollectionScreen==='function')applyCollectionScreen(null);
 if(!on&&!guideScreen)return;
 if(on&&!guideScreen&&!filmScreen&&!eventsScreen&&!personScreen)movieScrollY=window.scrollY||0;
 guideScreen=!!on;
 document.documentElement?.classList?.toggle('guide-screen',guideScreen);
 const root=$('#guide-screen');if(root)root.hidden=!guideScreen;
 if(typeof runDeferredLoadsOnLeaving==='function')runDeferredLoadsOnLeaving();
 syncReturnLink();
 if(!guideScreen){if(typeof GuidePage!=='undefined')GuidePage.hide();placeActivity();window.scrollTo?.(0,movieScrollY||0);return;}
 if(typeof GuidePage!=='undefined'&&root)GuidePage.show(root,{navigation,url:new URL(window.location.href),hooks:GUIDE_HOOKS});
 // After show: the guide sidebar exists only once GuidePage has mounted it.
 placeActivity();
}
// AIR-1262: `/collections/<collectionId>` is its own module, CollectionPage (collection-page.js).
let collectionScreen=null;
function collectionRouteFromLocation(){
 const match=currentPathname().match(/^\/collections\/([^/]+)$/);
 if(!match)return null;
 try{return decodeURIComponent(match[1]);}catch{return match[1];}
}
function applyCollectionScreen(id,navigation){
 if(!id&&!collectionScreen)return;
 if(collectionScreen&&typeof CollectionPage!=='undefined')CollectionPage.hide();
 else movieScrollY=window.scrollY||0;
 // CollectionPage.show rewrites its root: the feed leaves it first and comes back under the new filters.
 collectionScreen=null;placeActivity();
 collectionScreen=id||null;
 document.documentElement?.classList?.toggle('collection-screen',!!collectionScreen);
 const root=$('#collection-screen');if(root)root.hidden=!collectionScreen;
 if(typeof runDeferredLoadsOnLeaving==='function')runDeferredLoadsOnLeaving();
 if(typeof markNav==='function')markNav();
 if(!collectionScreen)return;
 if(typeof CollectionPage!=='undefined'&&root)CollectionPage.show(root,{navigation,id:collectionScreen,url:new URL(window.location.href),hooks:{card:guideCard,click:onGuideClick,...(typeof COLLECTION_HOOKS==='undefined'?{}:COLLECTION_HOOKS)},
  canonical(number){if(number&&currentPathname()!=='/collections/'+number)window.history.replaceState(window.history.state,'','/collections/'+number+window.location.search);},
  replace(search){window.history.replaceState(window.history.state,'',currentPathname()+(search?'?'+search:''));}});
 placeActivity();
}
// Opens the guide on a channel (null: the last chosen one) as a new history entry that keeps the home target.
function openGuide(channel){
 const fromHome=onHomeScreen(),target=ReturnHome.homeOf(homeTarget());
 saveGuide();
 if(filmScreen)filmScrollById.set(String(filmScreen),window.scrollY||0);
 // A channel chosen on the guide keeps its «Особо жду» filter; a link from another screen starts without it.
 const only=guideScreen&&guideRequested()&&new URL(window.location.href).searchParams.get('anticipated')==='1';
 const query=[channel?'channel='+encodeURIComponent(channel):'',only?'anticipated=1':''].filter(Boolean).join('&');
 window.history.pushState({iptvGuide:true,iptvHome:fromHome?target:null},'',ReturnHome.withReturn('/guide'+(query?'?'+query:''),target));
 if(filmScreen)applyFilmScreen(null);
 if(eventsScreen)applyEventsScreen(false);
 applyPersonScreen(null);
 applyGuideScreen(true,'push');
}
let personScreen=null,eventsScreen=false,filmScreen=null,filmReturnId=null,filmFiltersAtOpen=null,filmCompareIds=[],filmCompareFilm=null,filmCompareById=new Map(),filmScrollById=new Map(),movieScrollY=0,eventsTrigger=null;
// The feed is a single node: in the sidebar (compact) on the programme, guide (under the channel list), collection (under its filters) and film pages, in the main column on the events screen.
function placeActivity(){
 const activity=document.querySelector('.activity'),host=eventsScreen?$('#events-screen'):typeof collectionScreen!=='undefined'&&collectionScreen?$('#collection-screen .guide-side'):guideScreen?$('#guide-screen .guide-side'):$('#filters');
 if(activity&&host&&typeof host.appendChild==='function'&&activity.parentNode!==host)host.appendChild(activity);
}
// Each filter button wears the icon and colour of what it filters, from the same tables as the cards and the result badges. «Все события» / «Все» stay neutral.
function decorateEventFilters(){
 for(const button of document.querySelectorAll('#events-types [data-event-type]')){
  const type=button.dataset.eventType,kind=type!=='all'&&EVENT_KINDS[type];
  if(!kind)continue;
  const [,icon,color]=kind;
  button.classList.add('event-chip');button.style.setProperty('--c',color);
  button.insertAdjacentHTML('afterbegin',`<svg aria-hidden="true" viewBox="0 0 24 24">${EVENT_ICONS[icon]}</svg>`);
 }
 for(const button of document.querySelectorAll('#events-results [data-event-result]')){
  const result=button.dataset.eventResult,badge=EVENT_STATUS_BADGES[result];
  if(!badge)continue;
  button.classList.add('event-chip',`event-status-${result}`);button.style.setProperty('--c','var(--st)');
  button.insertAdjacentHTML('afterbegin',`<span class="event-status-icon" aria-hidden="true">${badge.icon}</span>`);
 }
}
function syncEventTypeButtons(){
 for(const button of document.querySelectorAll('#events-types [data-event-type]'))button.setAttribute('aria-pressed',String(button.dataset.eventType===eventTypeFilterId));
}
function syncEventResultButtons(){
 for(const button of document.querySelectorAll('#events-results [data-event-result]'))button.setAttribute('aria-pressed',String(button.dataset.eventResult===eventResultFilterId));
}
function syncEventTypeFromUrl(){const search=new URL(window.location.href).search;eventTypeFilterId=eventTypeFrom(search);eventResultFilterId=eventResultFrom(search);syncEventTypeButtons();syncEventResultButtons();startEventSearch();}
function selectEventResult(id){
 if(!EVENT_RESULT_FILTERS.some(item=>item.id===id))return;
 resetEventPrefetch();
 eventResultFilterId=id;syncEventResultButtons();
 if(eventsRequested()&&currentPathname()==='/events'){const here=new URL(window.location.href);window.history.replaceState(window.history.state,'',withEventResult(here.pathname+here.search+here.hash,id));}
 startEventSearch();
}
function selectEventType(id){
 if(!EVENT_TYPE_FILTERS.some(item=>item.id===id))return;
 resetEventPrefetch();
 eventTypeFilterId=id;syncEventTypeButtons();
 // The choice lives in the URL of this history entry (no new entry), next to the return target.
 if(eventsRequested()&&currentPathname()==='/events'){const here=new URL(window.location.href);window.history.replaceState(window.history.state,'',withEventType(here.pathname+here.search+here.hash,id));}
 startEventSearch();
}
function applyEventsScreen(on){
 if(on&&!eventsScreen)movieScrollY=window.scrollY||0;
 eventsScreen=!!on;
 if(eventsScreen&&typeof runDeferredLoads==='function')runDeferredLoads();
 document.documentElement?.classList?.toggle('events-screen',eventsScreen);
 const expand=$('#activity-expand');
 if(expand)expand.hidden=eventsScreen;
 const types=$('#events-types'),results=$('#events-results'),main=$('#events-screen');
 if(types)types.hidden=!eventsScreen;
 if(results)results.hidden=!eventsScreen;
 if(main)main.hidden=!eventsScreen;
 placeActivity();
 resetEventPrefetch();
 if(eventsScreen)syncEventTypeFromUrl();else{cancelEventSearch();renderActivity();}
 syncReturnLink();
 if(typeof window.scrollTo==='function')window.scrollTo(0,eventsScreen?0:movieScrollY||0);
}
function openEventsScreen(trigger){
 eventsTrigger=trigger||$('#activity-expand');
 saveGuide();
 if(filmScreen)filmScrollById.set(String(filmScreen),window.scrollY||0);
 if(!eventsRequested()){const fromHome=fromStartScreen(),target=originTarget();window.history.pushState({iptvEvents:true,iptvHome:fromHome?target:null},'',ReturnHome.withReturn('/events',target));}
 else if(new URL(window.location.href).searchParams.get('screen')==='events'){window.history.replaceState(window.history.state,'',ReturnHome.withReturn('/events','/'+filmSearchFrom(window.location.href)));}
 // After the push, as in openFilm: Back finds the scroll of the Film or Person screen. The film screen hides the workspace with !important, so events over it would stay invisible.
 if(filmScreen)applyFilmScreen(null);
 applyPersonScreen(null);
 applyGuideScreen(false);
 applyEventsScreen(true);
 $('#activity-title')?.focus?.({preventScroll:true});
}
// ADR 0271: the route hook of the Person screens. The screens are the separate modules PersonCatalog and PersonPage; a page without them keeps the static «недоступно» text.
function personRouteFromLocation(href=window.location.href){
 const path=new URL(href,'https://iptv.local').pathname.replace(/\/+$/,'')||'/';
 if(path==='/people')return {kind:'people',segment:null,personId:null};
 const match=path.match(/^\/person\/([^/]+)$/);
 if(!match)return null;
 let personId=null;try{personId=decodeURIComponent(match[1]);}catch{}
 return {kind:'person',segment:match[1],personId};
}
function personScreenModule(route){
 if(route.kind==='people')return typeof PersonCatalog==='undefined'?null:PersonCatalog;
 return typeof PersonPage==='undefined'?null:PersonPage;
}
function applyPersonScreen(route,navigation){
 const previous=personScreen;
 if(!route&&!previous)return;
 if(previous)personScreenModule(previous)?.hide?.();
 else movieScrollY=window.scrollY||0;
 personScreen=route||null;
 // The phone drawer opened on «Люди» starts closed on a Person page.
 if(personScreen?.kind==='person'){const toggle=$('#filter-toggle'),filters=$('#filters');toggle?.setAttribute?.('aria-expanded','false');if(filters?.dataset)filters.dataset.open='false';}
 if(typeof runDeferredLoadsOnLeaving==='function')runDeferredLoadsOnLeaving();
 for(const [kind,name] of [['people','people-screen'],['person','person-screen']]){
  document.documentElement?.classList?.toggle(name,personScreen?.kind===kind);
  const root=$('#'+name);if(root)root.hidden=personScreen?.kind!==kind;
 }
 syncReturnLink();
 markNav();
 if(typeof window.scrollTo==='function')window.scrollTo(0,personScreen?0:movieScrollY||0);
 if(!personScreen)return;
 // Replaces the previous screen's title at once; PersonPage then writes the name it paints.
 PageTitle.set(PageTitle.section(personScreen.kind));
 personScreenModule(personScreen)?.show?.($(personScreen.kind==='people'?'#people-screen':'#person-screen'),{
  navigation,url:new URL(window.location.href),segment:personScreen.segment,personId:personScreen.personId,
  replace(href){window.history.replaceState(window.history.state,'',ReturnHome.keep(href,new URL(window.location.href).search));refreshReturnLinks();},
  filters:$(personScreen.kind==='people'?'[data-people-filters]':'[data-person-filters]'),summary:$(personScreen.kind==='people'?'[data-people-filter-summary]':'[data-person-filter-summary]'),
  open:openPersonRoute,openFilm
 });
}
// The main navigation: «page» on the section's own address, «true» on a Person page inside «Люди», nothing on a Film page.
function markNav(){
 const path=new URL(window.location.href).pathname.replace(/\/+$/,'')||'/';
 const current=typeof collectionScreen!=='undefined'&&collectionScreen?['lists','true']:personScreen?['people',personScreen.kind==='people'?'page':'true']:filmScreen?null:eventsScreen?['events','page']:path==='/guide'?['guide','page']:path==='/films'?['films','page']:path==='/'?['home','page']:null;
 for(const name of ['home','films','people','lists','events','guide']){
  const link=$('#nav-'+name);if(!link)continue;
  if(current?.[0]===name)link.setAttribute?.('aria-current',current[1]);else link.removeAttribute?.('aria-current');
 }
 document.documentElement?.classList?.toggle('films-screen',path==='/films'&&!personScreen&&!filmScreen&&!eventsScreen);
 syncPageTitle(path);
 // AIR-1321: the programme badge belongs to the screens that show the programme's facts: Home and a Film page.
 // A navigation can pass through several screens in one step, so the reads of the new one are decided when the step is done.
 if(typeof pageReads!=='function')return;
 const badge=$('#connection-badge');if(badge)badge.hidden=!filmScreen&&pageReads()!=='live';
 if(typeof pageStarted!=='undefined'&&pageStarted)Promise.resolve().then(syncScreenReads);
}
// AIR-1321: what the shown screen needs of the programme, the view and the Finds. `live`: Home, read and kept fresh. `once`: a Film page, read and not
// refreshed. `none`: «Фильмы», Person, «Люди», «Программа», a collection and «События» show nothing of them.
function pageReads(){
 if(filmScreen)return 'once';
 if(personScreen||eventsScreen||guideScreen||typeof collectionScreen!=='undefined'&&collectionScreen)return 'none';
 return currentPathname()==='/films'?'none':'live';
}
// AIR-1021: the title of a screen that names no object. The Film screen (renderFilmShell) and the Person screens write their own.
function syncPageTitle(path){
 if(filmScreen||personScreen||typeof collectionScreen!=='undefined'&&collectionScreen)return;
 PageTitle.set(PageTitle.section(eventsScreen?'events':PageTitle.sectionAt(path)));
}
// «Фильмы»: the full-catalog browse on its own address. The programme filters stay in the `return` target.
function openFilmsScreen(){
 const fromHome=fromStartScreen(),target=originTarget();
 saveGuide();
 if(filmScreen)filmScrollById.set(String(filmScreen),window.scrollY||0);
 window.history.pushState({iptvFilms:true,iptvHome:fromHome?target:null},'',ReturnHome.withReturn(typeof recalledFilms==='function'?recalledFilms('/films'):'/films',target));
 if(filmScreen)applyFilmScreen(null);
 if(eventsScreen)applyEventsScreen(false);
 applyPersonScreen(null);
 applyGuideScreen(false);
 applySearchInput('');const input=$('#search');if(input)input.value='';
 render();
 catalogSearch?.syncFromLocation();
 syncReturnLink();
 window.scrollTo?.(0,0);
 $('#search')?.focus?.({preventScroll:true});
}
// AIR-1035: catalog search lives only on /films, so an old home link to the catalog mode moves there in the same history entry.
function redirectCatalogLink(){
 const next=typeof CatalogSearch==='undefined'?null:CatalogSearch.legacyFilmsHref(window.location.href);
 if(next)window.history.replaceState(window.history.state,'',next);
}
function openPersonRoute(href,navigation='push'){
 const route=personRouteFromLocation(href);
 if(!route)return;
 const fromHome=fromStartScreen(),target=originTarget();
 saveGuide();
 if(filmScreen)filmScrollById.set(String(filmScreen),window.scrollY||0);
 // The entry is pushed first, as in openFilm: closing the Film or Events screen moves the page, and Back finds the scroll the entry was left with.
 window.history.pushState({iptvPerson:true,iptvHome:fromHome?target:null},'',ReturnHome.withReturn(href,target));
 if(filmScreen)applyFilmScreen(null);
 if(eventsScreen)applyEventsScreen(false);
 applyGuideScreen(false);
 applyPersonScreen(route,navigation);
}
function filmHref(id){return ReturnHome.filmPath(id);}
// ADR 0243 decision 5: every internal Film link is `/film/<film.id without "film:">`, built from the `film.id` the server proved (`filmId`, or an `id` that is
// already canonical). A Film with no proven id is plain text: no Letterboxd or TMDB spelling is linked, and nothing is concatenated or guessed.
function filmPermalinkId(film){return canonicalFilmId(film?.filmId)||canonicalFilmId(film?.id)||'';}
function filmPath(film){const id=filmPermalinkId(film);return id?filmHref(id):null;}
function filmLinkHTML(film,label){const id=filmPermalinkId(film);return id?`<a class="film-open" href="${filmHref(id)}" data-film-id="${escapeHTML(id)}">${label}</a>`:label;}
// A Finds row as a film page object: the instant paint before the typed read answers.
const catalogPageCache=new WeakMap();
function catalogPageFilm(entry){
 let page=catalogPageCache.get(entry);
 if(!page){page={...entry,catalogOnly:true,catalogRoute:true,genres:Array.isArray(entry.genres)?entry.genres:[],directors:entry.directors||[],actors:entry.actors||[],shows:Array.isArray(entry.shows)?entry.shows:[]};catalogPageCache.set(entry,page);}
 return page;
}
const typedFilmReads=new Map();
// A usable name of a credit: the shown name, else the original one. A blank name is no name, and a credit without a name is never drawn.
function creditName(person){
 for(const value of [person?.name?.value??person?.name,person?.originalName,person?.original])if(typeof value==='string'&&value.trim())return value.trim();
 return '';
}
const namedCredits=people=>(Array.isArray(people)?people:[]).filter(person=>creditName(person));
// ADR 0271 decision 5: the People block reads `sections.credits` of the detail answer. `id` is the role id of the programme filter; `holder` is the canonical
// Person id and exists only in canonical Person authority, so nothing else becomes a link. A missing role summary is unknown, not empty.
function typedCredits(body,refreshing=false){
 const section=body?.sections?.credits;
 if(section?.state!=='resolved'||!Array.isArray(section.people))return {state:refreshing?'loading':'unavailable'};
 const canonical=section.authority==='canonical';
 const role=name=>{
  const own=section.people.filter(person=>person?.role===name),summary=section.roles?.[name];
  const people=namedCredits(own).map(person=>({id:String(person.roleId||''),name:creditName(person),...(canonical&&person.personId?{holder:person.personId,...(person.path?{path:person.path}:{})}:{}),portrait:person.portrait||null,...(Array.isArray(person.characters)&&person.characters.length?{characters:person.characters}:{})}));
  const unnamed=(Number.isInteger(summary?.unnamed)?summary.unnamed:0)+own.length-people.length,truncated=summary?.truncated===true;
  return {state:unnamed||truncated?'partial':people.length?'ready':summary?'empty':'unavailable',people,unnamed,truncated};
 };
 return {state:'resolved',canonical,directors:role('director'),actors:role('actor')};
}
function pageFromTyped(body,refreshing=false){
 const display=body?.display||{},meta=body?.sections?.metadata;
 const resolved=display.state==='resolved'&&display.title?.value?display.title.value:'';
 const detailCredits=typedCredits(body,refreshing);
 const personReader=body?.personReader&&typeof body.personReader==='object'?body.personReader:{state:'unavailable'};
 // `id` is the key the stored facts of this page lie under (history, the started mark, ratings): the Film's one trusted movie id or Letterboxd id.
 // `filmId` is the Film itself and the only thing a link is built from.
 const movie=claimedMovie(body).tmdbId,stored=movie?'tmdb_'+movie:claimedLetterboxd(body).letterboxdLid;
 return {id:stored||body?.filmId||body?.requested?.value||'',filmId:body?.filmId||'',title:resolved,original:meta?.state==='resolved'&&meta.originalTitle?meta.originalTitle:'',titleState:display.state&&display.state!=='resolved'?display.state:null,year:meta?.state==='resolved'?meta.year??null:null,runtime:meta?.state==='resolved'?meta.runtime??null:null,genres:meta?.state==='resolved'&&Array.isArray(meta.genres)?meta.genres:[],countries:Array.isArray(meta?.countries)?meta.countries:[],poster:meta?.state==='resolved'?meta.poster??null:null,synopsis:meta?.state==='resolved'?meta.synopsis??null:null,url:meta?.state==='resolved'?meta.url??null:null,directors:detailCredits.directors?.people||[],actors:detailCredits.actors?.people||[],detailCredits,personReader,shows:[],...claimedMovie(body),...claimedLetterboxd(body),catalogOnly:true,catalogRoute:true,typedDetail:true,verdict:body?.verdict||null,display,sections:body?.sections||null,otherTitles:meta?.otherTitles||[]};
}
const TMDB_ROUTE_ID=/^[1-9]\d{0,11}$/;
// The one trusted movie id of the verdict, so the page can link Letterboxd through TMDB and tell similar films apart from this one.
function claimedLetterboxd(body){const lids=[...verifiedClaimValues(body,'letterboxd')];return lids.length===1?{letterboxdLid:lids[0]}:{};}
function claimedMovie(body){const movies=[...verifiedClaimValues(body,'tmdb')];return movies.length===1&&TMDB_ROUTE_ID.test(movies[0])?{tmdbId:movies[0],canonicalIdentity:'tmdb:'+movies[0]}:{};}
// AIR-649: the facts of the four domain sections of one typed answer, laid over the film object of the page. Only what a section proves is carried; anything else is unknown, never a negative.
// A section the answer does not hold reads as unavailable.
function sectionFields(body){
 const section=name=>body?.sections?.[name]||{state:'unavailable'};
 const watchlist=section('watchlist'),availability=section('availability'),personal=section('personal'),predictions=section('predictions'),rarity=section('rarity');
 // An incomplete read with no known showing proves nothing, so it reads as unknown, as on the Admin card.
 const shows=(availability.state==='present'||availability.state==='partial'&&availability.shows?.length)&&Array.isArray(availability.shows)?availability.shows:null;
 const rating=personal.rating?.state,watched=personal.watched?.state;
 const stored=predictions.prediction||null,fresh=predictions.freshness?.state;
 const prediction=stored?{...stored,...(fresh==='stale'?{stale:true}:fresh==='compatible'?{compatibility:'compatible'}:fresh==='current'?{}:{freshnessUnknown:true})}:null;
 return {
  shows:shows||[],showsUnknown:!shows,
  rarity:rarity.state==='present'?rarity:undefined,
  actualRating:rating==='present'?personal.rating.value:null,ratingUnknown:rating!=='present'&&rating!=='absent',
  watched:watched==='present'?personal.watched.value===true:watched==='absent'?false:null,watchedUnknown:watched!=='present'&&watched!=='absent',
  rating:null,coverage:null,
  prediction,predictionUnknown:!prediction&&predictions.state!=='present'&&predictions.state!=='absent',
  fingerprint:predictions.fingerprint||null,
  otherTitles:body?.sections?.metadata?.otherTitles||[],
  read:{watchlist:{state:watchlist.state,member:watchlist.member},availability:{state:availability.state,reason:availability.reason||null,records:availability.records||[]},personal:{state:personal.state,complete:personal.coverage?.state==='complete'&&(personal.state==='present'||personal.state==='unknown')},predictions:{state:predictions.state,reason:predictions.reason||null,candidates:Array.isArray(predictions.candidates)}}
 };
}
function acceptsTypedDetail(id){
 if(/^tmdb_[1-9]\d{0,11}$/.test(id)||/^tmdb_tv:[1-9]\d{0,11}$/.test(id))return true;
 if(id.startsWith('tmdb_')||id.startsWith('tmdb_tv:'))return false;
 if(id.startsWith('film:'))return /^film:[\x21-\x7e]{1,200}$/.test(id);
 return /^[A-Za-z0-9_-]{1,80}$/.test(id);
}
function typedGeneration(typed){const run=typedRun();return !typed?.run||!run||typed.run===run;}
const FILM_CARD_RETRY_MS=[1500,4000];
async function ensureTypedFilm(segment,{refresh=false}={}){
 const known=typedFilmReads.get(segment);
 if(known?.state==='loading'||known?.refreshing)return;
 const stale=known&&!typedGeneration(known);
 if(!refresh&&known&&!stale&&known.state!=='unavailable'&&known.state!=='error')return;
 if(!refresh&&known&&!stale&&(known.state==='unavailable'||known.state==='error')&&Date.now()-(known.at||0)<15000)return;
 const token=Symbol('typed-film');
 const askedRun=typedRun();
 if(known&&known.state!=='loading')typedFilmReads.set(segment,{...known,token,refreshing:true,askedRun});
 else typedFilmReads.set(segment,{state:'loading',token,askedRun});
 let next;
 try{
  const url='/api/catalog/film-id/'+encodeURIComponent(segment)+'?sections=watchlist,availability,personal,predictions,rarity';
  let response=await fetch(url,{headers:{Accept:'application/json'}});
  // AIR-993: a busy database refuses for a moment; the card stays «loading» and asks twice more before it says it could not be read.
  for(const ms of FILM_CARD_RETRY_MS){
   if(response.status!==503||typeof response.headers?.get!=='function'||response.headers.get('Retry-After')==null)break;
   await new Promise(resolve=>setTimeout(resolve,ms));
   if(typedFilmReads.get(segment)?.token!==token)return;
   response=await fetch(url,{headers:{Accept:'application/json'}});
  }
  let body=null;try{body=await response.json();}catch{}
  // A bare address is read as `film:<segment>` first; when no such Film exists it may be an older Letterboxd or `tmdb_tv:` address, whose own verdict is the answer.
  const older=body?.verdict==='absent'&&/^film:(tmdb_tv:[1-9]\d{0,11}|[A-Za-z0-9_-]{1,80})$/.exec(segment);
  if(older){
   response=await fetch('/api/catalog/film-id/'+encodeURIComponent(older[1])+'?sections=watchlist,availability,personal,predictions,rarity',{headers:{Accept:'application/json'}});
   body=null;try{body=await response.json();}catch{}
  }
  if(body?.contract==='film-detail/1'&&(body.verdict==='found'||body.verdict==='redirected'))next={state:'found',body};
  else if(body?.verdict==='absent')next={state:'absent',body};
  else if(body?.verdict==='retired')next={state:'retired',body};
  else if(body?.verdict==='conflict'||body?.verdict==='unverified'||body?.verdict==='cycle')next={state:'conflict',body};
  else if(response.status===503||body?.verdict==='unavailable')next={state:'unavailable',body};
  else next={state:'error',body};
 }catch{next={state:'error'};}
 if(typedFilmReads.get(segment)?.token!==token)return;
 if(askedRun!==typedRun()){
  if(known&&known.state!=='loading')typedFilmReads.set(segment,{...known,token:null,refreshing:false});
  else typedFilmReads.delete(segment);
  if(filmScreen===segment||filmCompareIds.includes(segment)&&$('#film-compare')?.open)ensureTypedFilm(segment);
  return;
 }
 // A failed repeat over the same programme run keeps the film already shown.
 if((next.state==='unavailable'||next.state==='error')&&known?.state==='found'&&typedGeneration(known))typedFilmReads.set(segment,{...known,token:null,refreshing:false});
 else typedFilmReads.set(segment,{...next,token:null,at:Date.now(),run:askedRun,refreshing:false});
 if(filmScreen===segment)renderFilmShell();
 else if(filmCompareIds.includes(segment)&&$('#film-compare')?.open)renderFilmCompare();
}
function typedRun(){return typeof report!=='undefined'&&report?.runId?report.runId:null;}
function typedCurrent(id){const typed=typedFilmReads.get(id);if(!typed||typed.state==='loading')return typed||null;if(!typedGeneration(typed)&&!typed.refreshing)return null;return typed;}
function verifiedClaimValues(body,scheme){
 return new Set((body?.claims||[]).filter(item=>item&&item.scheme===scheme&&item.value!=null).map(item=>String(item.value)));
}
function sameCanonicalFilm(film,body){
 if(!film||!body||(body.verdict!=='found'&&body.verdict!=='redirected')||typeof body.filmId!=='string')return false;
 if(String(film.id)===body.filmId||film.filmId===body.filmId)return true;
 const lids=verifiedClaimValues(body,'letterboxd');
 const movies=verifiedClaimValues(body,'tmdb');
 const link=film.tmdbLink;
 const movie=link?.status==='resolved'&&link.link?.type==='movie'?String(link.link.id):null;
 if(movie&&!movies.has(movie))return false;
 if(lids.has(String(film.id)))return true;
 if(movie&&movies.has(movie))return true;
 return !!(film.canonicalIdentity&&film.tmdbId&&movies.has(String(film.tmdbId))&&film.canonicalIdentity==='tmdb:'+film.tmdbId);
}
// The loaded row a route already proves before the typed read answers: a programme film (by its own id or TMDB permalink) or a Finds entry of the same programme run.
function loadedRow(id){
 const own=(films||[]).find(item=>String(item.id)===id);
 if(own)return {film:own,source:'programme'};
 const linked=(films||[]).filter(item=>item.filmId===id);
 if(linked.length)return linked.length===1?{film:linked[0],source:'programme'}:null;
 const held=findsFresh()?(findsSource.films||[]).find(item=>String(item.id)===id||item.filmId===id||item.canonicalIdentity==='tmdb:'+item.tmdbId&&'tmdb_'+item.tmdbId===id):null;
 return held?{film:catalogPageFilm(held),source:'catalog'}:null;
}
// The row keeps what only it knows (its identity, its programme actions, its credit filters); a proved section of the typed read replaces the row's facts.
function overlayTyped(row,body,refreshing){
 const typed=pageFromTyped(body,refreshing);
 const meta={};
 for(const key of ['year','runtime','poster','synopsis'])if(typed[key]!=null&&typed[key]!=='')meta[key]=typed[key];
 if(typed.genres.length)meta.genres=typed.genres;
 if(typed.countries?.length)meta.countries=typed.countries;
 // The People block follows the detail answer. The row keeps its own `directors` and `actors`: Similar films compares them under the row's fence.
 return {...row,...meta,detailCredits:typed.detailCredits,title:typed.title||row.title,titleState:typed.titleState??null,original:typed.original||row.original,...sectionFields(body)};
}
// What a film route shows. The permanent page is one keyed typed read; while it is running a loaded row is painted at once. A failed read paints nothing: there is no saved copy.
// `status` is never "missing" while a source is still loading.
function resolveFilm(routeId){
 const id=String(routeId??'');
 const settled=programmeReady||programmeRefreshError||(films||[]).length>0;
 if(!id)return {film:null,source:null,status:settled?'missing':'loading'};
 // Before any programme was read, a failed load is not a missing film.
 if(!acceptsTypedDetail(id)){const local=(films||[]).find(item=>String(item.id)===id);return local?{film:local,source:'programme',status:'ready'}:{film:null,source:null,status:programmeReady?'missing':programmeRefreshError?'unavailable':'loading'};}
 ensureTypedFilm(id);
 const typed=typedCurrent(id);
 if(!typed||typed.state==='loading'){const row=loadedRow(id);return row?{film:{...row.film,detailCredits:{state:'loading'}},source:row.source,status:'ready'}:{film:null,source:null,status:'loading'};}
 if(typed.state!=='found'){
  if(typed.state!=='absent')return {film:null,source:null,status:typed.state};
  return {film:null,source:null,status:settled?'missing':'loading'};
 }
 const body=typed.body,refreshing=!!typed.refreshing;
 const matches=(films||[]).filter(item=>sameCanonicalFilm(item,body));
 if(matches.length===1)return {film:overlayTyped(matches[0],body,refreshing),source:'programme',status:'ready',alias:String(matches[0].id)!==id};
 const held=!matches.length&&findsFresh()?(findsSource.films||[]).find(item=>sameCanonicalFilm(item,body)):null;
 if(held)return {film:overlayTyped(catalogPageFilm(held),body,refreshing),source:'catalog',status:'ready'};
 return {film:{...pageFromTyped(body,refreshing),...sectionFields(body)},source:'catalog',status:'ready'};
}
function currentFilm(){return filmScreen?resolveFilm(filmScreen).film:null;}
// A film opened by any other spelling (a Letterboxd id, `tmdb_<n>`, `tmdb_tv:<n>` or a merged `film:` id) is moved in place to the Film's own
// `film.id` route once the typed read proved it: same entry, same `return`, no new history.
function canonicalizeFilmUrl(){
 const from=String(filmScreen||'');
 if(!from)return;
 const carried=typedFilmReads.get(from);
 const completed=carried&&carried.state==='found'&&!carried.refreshing&&!carried.token&&typedGeneration(carried);
 if(!completed)return;
 const target=canonicalFilmId(carried.body?.filmId);
 const shown=filmIdFromLocation();
 if(!target||target===from||shown!==from&&shown!=='film:'+from)return;
 const known=typedFilmReads.get(target);
 if(known?.state==='loading'||known?.refreshing)return;
 // The loaded row stays on screen under the new address: the read that proved the Film proved the row too.
 const held=loadedRow(from);
 if(held?.source==='programme'&&!held.film.filmId&&sameCanonicalFilm(held.film,carried.body))held.film.filmId=target;
 try{window.history.replaceState(window.history.state,'',ReturnHome.keep(filmHref(target),new URL(window.location.href).search));filmScreen=target;}catch{return;}
 typedFilmReads.set(target,carried);
}
function filmOpener(id){
 if(!id||typeof document.querySelector!=='function')return null;
 return document.querySelector(`a.film-open[data-film-id="${String(id).replace(/"/g,'')}"]`);
}
function focusFilmReturn(id){
 const opener=filmOpener(id||filmReturnId);
 if(opener?.focus){opener.focus({preventScroll:true});return;}
 $('#search')?.focus?.({preventScroll:true});
}
function filmFiltersChanged(){return filmFiltersAtOpen!=null&&filmFiltersAtOpen!==filterStateKey(state);}
function showHome(target){
 // A real navigation to the target: Back returns to the screen that was left.
 const wanted=ReturnHome.parseTarget(target)||ReturnHome.HOME,next=typeof recalledHome==='function'?recalledHome(wanted):wanted;
 const leavingFilm=!!filmScreen,returnId=filmReturnId,filtersChanged=filmFiltersChanged();
 saveGuide();
 window.history.pushState({iptvHome:true},'',next);
 redirectCatalogLink();
 if(guideRequested()){applyPersonScreen(null);applyEventsScreen(false);if(filmScreen)applyFilmScreen(null);applyGuideScreen(true,'load');return;}
 applyGuideScreen(false);
 applyPersonScreen(null);
 applyEventsScreen(false);
 if(filmScreen)applyFilmScreen(null);
 const incoming=readUrlState(new URL(window.location.href));
 const sameList=filterStateKey(incoming)===filterStateKey(state);
 if(leavingFilm&&filtersChanged)render();
 else if(!sameList)restoreUrl();
 catalogSearch?.syncFromLocation();
 markNav();
 if(leavingFilm)focusFilmReturn(returnId);
 else if(sameList)(eventsTrigger||$('#activity-expand'))?.focus?.({preventScroll:true});
}
const FILM_STATUS_TEXT={
 loading:['Фильм','Загружаем фильм…'],
 missing:['Фильм не найден','В загруженной программе нет фильма с этим идентификатором.'],
 absent:['Фильм не найден','В каталоге нет проверенного фильма с этим идентификатором TMDB.'],
 retired:['Запись каталога снята','Эта запись каталога заменена и больше не действует.'],
 conflict:['Идентичность фильма не подтверждена','Для этого идентификатора в данных есть конфликт, поэтому фильм не показан.'],
 unavailable:['Не удалось загрузить фильм','Попробуй ещё раз. Это не значит, что фильма нет.'],
 error:['Не удалось загрузить фильм','Попробуй ещё раз.']
};
// The line under the title. After the typed read it says what the Watchlist section proves; an unknown membership is never "not in the list".
function filmListNote(film){
 const list=film.read?.watchlist;
 if(!list)return film.catalogOnly?'Только в каталоге':'';
 if(list.member===true)return '';
 if(list.member===false)return film.catalogOnly?'Только в каталоге':'Не в watchlist';
 return 'Watchlist сейчас прочитать не удалось';
}
function renderFilmShell(){
 const id=filmScreen,screen=$('#film-screen');
 const resolved=id?resolveFilm(id):{film:null,source:null,status:'missing'},film=resolved.film;
 if(film)canonicalizeFilmUrl();
 if(screen)screen.dataset.filmId=filmScreen||'';
 const title=$('#film-screen-title'),identity=$('#film-screen-identity'),status=$('#film-screen-status');
 const text=FILM_STATUS_TEXT[resolved.status]||FILM_STATUS_TEXT.missing;
 if(title)title.textContent=film?filmTitleView(film).text:id?text[0]:'Фильм не найден';
 // A conflicting or unread title is a status on the page, not a name; the original name is shown under it.
 const name=film&&(['title_conflict','unavailable'].includes(film.titleState)||film.titleState==='title_missing'&&!film.original?film.original||'Фильм':filmTitleView(film).text);
 PageTitle.set(film?PageTitle.film(name,film.year):PageTitle.of(id?text[0]:'Фильм не найден'));
 if(identity)identity.textContent=filmScreen||'';
 if(status)status.textContent=film?filmListNote(film):id?text[1]:'';
 // Only a proven membership is marked; «Не в watchlist» and an unread one stay in the status line.
 const listed=$('#film-screen-watchlist');if(listed)listed.hidden=film?.read?.watchlist?.member!==true;
 if(!film&&id&&resolved.status!=='loading'&&(filmCompareIds.length||filmCompareById.has(String(id)))){filmCompareIds=[];filmCompareById.delete(String(id));filmCompareFilm=null;closeFilmCompare();const input=$('#film-compare-input');if(input)input.value='';}
 const retry=$('#film-screen-retry');
 if(retry)retry.hidden=!(!film&&id&&(resolved.status==='unavailable'||resolved.status==='error'));
 fillFilmPage(film);
 armSoonTick();
}
function applyFilmScreen(id){
 const next=id||null;
 const previous=filmScreen;
 if(previous&&String(previous)!==String(next||'')){filmActionHint('','');closeFilmCompare();if(typeof FilmLists!=='undefined')FilmLists.close();if(filmCompareIds.length)filmCompareById.set(String(previous),[...filmCompareIds]);else filmCompareById.delete(String(previous));}
 if(next&&String(next)!==String(filmCompareFilm||'')){filmCompareFilm=next;filmCompareIds=[...(filmCompareById.get(String(next))||[])];const input=$('#film-compare-input');if(input)input.value='';}
 if(next&&!filmScreen){movieScrollY=window.scrollY||0;filmFiltersAtOpen=filterStateKey(state);}
 if(!next)filmFiltersAtOpen=null;
 filmScreen=next;
 if(typeof runDeferredLoadsOnLeaving==='function')runDeferredLoadsOnLeaving();
 document.documentElement?.classList?.toggle('film-screen',!!filmScreen);
 const screen=$('#film-screen');
 if(screen)screen.hidden=!filmScreen;
 if(filmScreen)renderFilmShell();
 const remembered=next&&filmScrollById.has(String(next))?filmScrollById.get(String(next)):0;
 if(next)filmScrollById.delete(String(next));
 if(typeof window.scrollTo==='function')window.scrollTo(0,filmScreen?remembered:movieScrollY||0);
 syncReturnLink();
 if(filmScreen)$('#film-screen-title')?.focus?.({preventScroll:true});
}
function openComparedFilm(id){
 const filmId=filmRouteId(String(id??''));
 if(!filmId||!filmScreen||filmId===String(filmScreen))return;
 filmScrollById.set(String(filmScreen),window.scrollY||0);
 if(filmCompareIds.length)filmCompareById.set(String(filmScreen),[...filmCompareIds]);
 openFilm(filmId);
}
function openFilm(id){
 const filmId=filmRouteId(String(id??''));
 if(!filmId)return;
 filmReturnId=filmId;
 if(filmIdFromLocation()===filmId){applyFilmScreen(filmId);return;}
 const fromHome=fromStartScreen(),target=originTarget(),fromFilms=new URL(window.location.href).pathname==='/films';
 saveGuide();
 // The entry is pushed first: the browser stores the scroll of the entry it leaves, and closing the Person screen resets it.
 window.history.pushState({iptvFilm:filmId,iptvHome:fromHome?target:null,...(fromFilms?{iptvFromFilms:true}:{})},'',ReturnHome.withReturn(filmHref(filmId),target));
 applyPersonScreen(null);
 applyGuideScreen(false);
 if(eventsScreen)applyEventsScreen(false);
 applyFilmScreen(filmId);
}
function plainFilmActivation(event){
 if(!event||event.defaultPrevented||event.button!=null&&event.button!==0)return false;
 return !(event.metaKey||event.ctrlKey||event.shiftKey||event.altKey);
}
// «На главную» on the film and events screens. A screen opened straight from this programme page by this page sits right after exactly that page
// in the history, so Back is the exact way home (scroll included, no new entry). In every other case (deep link, reload, nested navigation, a changed
// target) the link is a plain navigation to the target carried in the URL, or to the canonical home without one.
function returnHome(){
 const target=homeTarget(),state=window.history.state;
 if(state&&(state.iptvFilm||state.iptvEvents||state.iptvPerson||state.iptvFilms||state.iptvGuide)&&state.iptvHome===target){window.history.back();return;}
 showHome(target);
}
// On /films the search text belongs to the address: a Reset made on a Film screen must not leave the input and the list naming different queries.
function restoreFilmsQuery(){
 if(currentPathname()!=='/films')return;
 const query=new URL(window.location.href).searchParams.get('q')||'';
 if(query===state.query)return;
 applySearchInput(query);const input=$('#search');if(input)input.value=state.query;
 render();
}
function onHistoryNavigation(){
 redirectCatalogLink();
 if(guideRequested()){const leftEvents=eventsScreen;applyPersonScreen(null);if(eventsScreen)applyEventsScreen(false);if(filmScreen)applyFilmScreen(null);applyGuideScreen(true,'pop');if(leftEvents)(eventsTrigger||$('#activity-expand'))?.focus?.({preventScroll:true});return;}
 applyGuideScreen(false);
 const collection=typeof collectionRouteFromLocation==='function'?collectionRouteFromLocation():null;
 if(collection){if(eventsScreen)applyEventsScreen(false);if(filmScreen)applyFilmScreen(null);applyPersonScreen(null);applyCollectionScreen(collection,'pop');syncReturnLink();return;}
 const person=personRouteFromLocation();
 if(person){if(eventsScreen)applyEventsScreen(false);if(filmScreen)applyFilmScreen(null);applyPersonScreen(person,'pop');return;}
 applyPersonScreen(null);
 const filmId=filmIdFromLocation();
 markNav();
 const leavingFilm=!!filmScreen&&!filmId,returnId=filmReturnId,filtersChanged=leavingFilm&&filmFiltersChanged();
 if(filmId){if(eventsScreen)applyEventsScreen(false);applyFilmScreen(filmId);return;}
 if(filmScreen)applyFilmScreen(null);
 const onEvents=eventsRequested();
 if(!onEvents){const next=readUrlState(new URL(window.location.href));if(leavingFilm&&filtersChanged)render();else if(filterStateKey(next)!==filterStateKey(state))restoreUrl();restoreFilmsQuery();catalogSearch?.syncFromLocation();}
 if(onEvents!==eventsScreen)applyEventsScreen(onEvents);else if(onEvents)syncEventTypeFromUrl();
 if(eventsScreen)$('#activity-title')?.focus?.({preventScroll:true});
 else if(leavingFilm)focusFilmReturn(returnId);
 else (eventsTrigger||$('#activity-expand'))?.focus?.({preventScroll:true});
}
// On a film page the sidebar filters are live. Whatever changes them is reflected in the programme state the page will return to.
function syncFilmReturn(){
 // A Film opened from /films: the state on screen is the catalog's, so it replaces the programme target only after the owner changes a filter here.
 if(window.history.state?.iptvFromFilms&&!filmFiltersChanged())return;
 const here=new URL(window.location.href),current=ReturnHome.fromSearch(here.search);
 // A Film opened from the guide returns there: the programme filters do not apply to it.
 if(ReturnHome.homeOf(current)!==current)return;
 const home=urlForState('https://iptv.local'+current),target=home.pathname+home.search+home.hash;
 const path=here.pathname+here.search+here.hash,next=ReturnHome.withReturn(path,target);
 if(next!==path)window.history.replaceState(window.history.state,'',next);
 refreshReturnLinks();
}
function syncUrl(){
 if(!urlReady||urlRestoring||!Number.isInteger(state.from)||!Number.isInteger(state.to)||state.from<1900||state.to>MAX_YEAR||state.from>state.to||state.maxRuntime!==null&&(!Number.isInteger(state.maxRuntime)||state.maxRuntime<1))return;
 if(filmIdFromLocation()){syncFilmReturn();return;}
 // /films keeps its own address: the programme filters wait in its `return` target.
 if(eventsRequested()||personRouteFromLocation()||currentPathname()==='/films'||guideRequested()||(typeof collectionRouteFromLocation==='function'&&collectionRouteFromLocation()))return;
 const next=urlForState(window.location.href);
 const target=next.pathname+next.search+next.hash,current=window.location.pathname+window.location.search+window.location.hash;
 if(target!==current)window.history.replaceState(window.history.state,'',target);
 refreshReturnLinks();
 markCurrentPreset();
}
// AIR-1204: the programme filters are remembered between visits (filter-memory.js). `rememberedMain` is what the address brought; only a later change is
// the owner's own and is saved, so a link is shown without replacing the memory.
let rememberedMain=null;
const mainFilters=()=>FilterMemory.pick('main',urlForState('https://iptv.local/').search);
function rememberMain(always=false){
 if(typeof FilterMemory==='undefined'||!urlReady||urlRestoring)return;
 const current=mainFilters();
 if(always||rememberedMain!==null&&current!==rememberedMain)FilterMemory.save('main',current);
 rememberedMain=current;
}
// A home address that names no filter gets the remembered ones.
function recalledHome(href){
 if(typeof FilterMemory==='undefined')return href;
 const url=new URL(href,window.location.href);
 if(url.pathname!=='/')return href;
 const saved=FilterMemory.recall('main',url.search);
 if(!saved)return href;
 for(const [key,value] of new URLSearchParams(saved))url.searchParams.append(key,value);
 return url.pathname+url.search+url.hash;
}
function recalledFilms(href){return typeof CatalogSearch==='undefined'?href:CatalogSearch.recalledHref(href);}
function recallOnLoad(){
 const here=new URL(window.location.href),current=here.pathname+here.search+here.hash;
 const next=onHomeScreen()?recalledHome(current):currentPathname()==='/films'?recalledFilms(current):current;
 if(next!==current)window.history.replaceState(window.history.state,'',next);
}
function restoreUrl(href=window.location.href){
 urlRestoring=true;
 Object.assign(state,readUrlState(new URL(href,window.location.href)));
 $('#sort').value=state.sort;
 
 $('#year-from').value=state.from;$('#year-to').value=state.to;$('#runtime-max').value=state.maxRuntime??'';
 refreshGenreOptions();
 updateFacetOptions();
 for(const key of ['directors','actors']){const input=$('#'+key+'-input');const known=report?.people?.[key]?.find(person=>person.id===state[key]);input.value=known?.name||state[key]||'';input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');$('#'+key+'-options').hidden=true;}
 render();urlRestoring=false;
 if(typeof FilterMemory!=='undefined')rememberedMain=mainFilters();
}
let films = [];
let eventCursor=null,eventLoading=false,eventLoadingMore=false,activityShownCount=0;const loadedEvents=new Map();
// AIR-530: older pages load by scrolling. `error` is null, 'first' (the first page or a refresh failed) or 'more' (an older page failed); `stuck` is a cursor that repeats or does not advance; `seen` holds the cursors already requested by the scroll.
const eventPaging={error:null,stuck:false,seen:new Set(),run:0,paused:false};
// AIR-530: pages that the sentinel asks for with no user scroll in between (a list too short to fill its container) are bounded; then an explicit button takes over.
const EVENT_PREFETCH_LIMIT=3;let activityProgrammaticTop=null;
// AIR-381: the events screen filters the loaded events by the type of event. Pure mapping: «Все события» shows every loaded event, known or not,
// and the other buttons name the stored `type` values they stand for. A chosen type also searches older pages by itself (see startEventSearch).
// AIR-584: the list names kinds of event only. A skipped prediction start (`batch_v2_skipped`) is a presentation of `enrichment`, shown under «Прогнозы» and
// «Все события» with its `warning` result; it has no type button of its own, and the former `?type=skipped` falls back to «Все события» like any unknown id.
const EVENT_TYPE_FILTERS=[
 {id:'all',label:'Все события',types:null},
 {id:'watchlist',label:'Watchlist',types:['watchlist']},
 {id:'started',label:'Просмотр',types:['started','unstarted']},
 {id:'anticipated',label:'Подписка',types:['anticipated','unanticipated']},
 {id:'epg',label:'Программа',types:['epg']},
 {id:'discovery',label:'Находки',types:['discovery']},
 {id:'ratings',label:'Оценки',types:['ratings']},
 {id:'enrichment',label:'Прогнозы',types:['enrichment']},
 {id:'collection',label:'Списки',types:['collection']},
 {id:'taste_profile',label:'Модель вкуса',types:['taste_profile']},
 {id:'canonical_producer',label:'Каталог',types:['canonical_producer']},
 {id:'catalog_enrichment',label:'Метаданные',types:['catalog_enrichment']},
];
const KNOWN_EVENT_TYPES=new Set(['epg','watchlist','started','unstarted','anticipated','unanticipated','taste_profile','ratings','discovery','enrichment','catalog_posters','canonical_producer','catalog_enrichment','collection']);
function eventTypeFrom(search){
 let params;try{params=new URLSearchParams(String(search||''));}catch{return 'all';}
 for(const value of params.getAll('type')){const found=EVENT_TYPE_FILTERS.find(item=>item.id===value);if(found)return found.id;}
 return 'all';
}
function eventMatchesType(event,id){
 const filter=EVENT_TYPE_FILTERS.find(item=>item.id===id);
 if(!filter||!filter.types)return true;
 return filter.types.includes(event&&event.type);
}
// Replaces only the `type` parameter of an href: every other parameter (the encoded `return` target included) and the fragment stay byte for byte.
function withEventParam(href,name,id,allowed){
 const text=String(href),hashAt=text.indexOf('#'),hash=hashAt>=0?text.slice(hashAt):'',noHash=hashAt>=0?text.slice(0,hashAt):text;
 const queryAt=noHash.indexOf('?'),path=queryAt>=0?noHash.slice(0,queryAt):noHash,query=queryAt>=0?noHash.slice(queryAt+1):'';
 const keyOf=pair=>{const key=pair.split('=')[0];try{return decodeURIComponent(key.replace(/\+/g,' '));}catch{return key;}};
 const kept=query?query.split('&').filter(pair=>pair!==''&&keyOf(pair)!==name):[];
 if(id!=='all'&&allowed.some(item=>item.id===id))kept.push(name+'='+encodeURIComponent(id));
 return path+(kept.length?'?'+kept.join('&'):'')+hash;
}
function withEventType(href,id){return withEventParam(href,'type',id,EVENT_TYPE_FILTERS);}
function withEventResult(href,id){return withEventParam(href,'result',id,EVENT_RESULT_FILTERS);}
// AIR-557: the result axis of the events screen. `presentationStatus` is derived on the client from the structured fields of the stored event (never from
// a title or a translation) by the one function below; an event with no confirmed result has none and shows no badge.
const EVENT_RESULT_FILTERS=[
 {id:'all',label:'Все'},
 {id:'success',label:'Успех'},
 {id:'warning',label:'Предупреждение'},
 {id:'interrupted',label:'Прервано'},
 {id:'error',label:'Ошибка'},
];
const EVENT_STATUS_BADGES={success:{label:'Успех',icon:'✓'},warning:{label:'Предупреждение',icon:'!'},interrupted:{label:'Прервано',icon:'■'},error:{label:'Ошибка',icon:'✕'}};
function eventResultFrom(search){
 let params;try{params=new URLSearchParams(String(search||''));}catch{return 'all';}
 for(const value of params.getAll('result')){const found=EVENT_RESULT_FILTERS.find(item=>item.id===value);if(found)return found.id;}
 return 'all';
}
// Priority when several signals meet: a systemic error code beats an interruption code, which beats a soft «attention» code; a confirmed hard status
// (`failed`/`stalled`) beats a soft one (`waiting`/`blocked`), which beats an incomplete or unreadable report. Anything not listed has no status.
const PRESENTATION_ERROR_CODES=['api_error','storage_error','model_error','model_unavailable','format_error_storm'];
const PRESENTATION_INTERRUPTED_CODES=['priority_changed','profile_changed','runner_aborted','external_termination'];
const PRESENTATION_WARNING_CODES=['lease_lost_recovered','selected_not_settled','quota','time_budget','parse_error','lease_lost','lease_expired'];
// AIR-1108 (ADR 0297): the Diary items of a Ratings run that are unmatched and new; an event without `unresolvedNew` states only the unmatched count.
function ratingsUnmatched(event){
 const d=event?.diary,count=d?.unresolvedNew??d?.unresolved;
 return Number.isInteger(count)&&count>0?count:0;
}
// The stored slot result of a Ratings event when it is not a success (the outcome word, else a warning or error status), or null. The AIR-361 contract can say `finished`
// for a run whose slot step failed: a later phase finished the same pipeline run.
function ratingsStoredFailure(event){
 const outcome=event?.outcome;
 if(typeof outcome==='string'&&outcome!=='finished'&&outcome!=='noop')return outcome;
 return event?.status==='warning'||event?.status==='error'?event.status:null;
}
// A stored failure that is an interruption: the card, its details and the toast word it the same way.
function ratingsInterrupted(event){return event?.outcome==='interrupted'||['lease_lost','unknown','run_mismatch','not_running'].includes(event?.reason);}
function eventPresentationStatus(event){
 if(!event||typeof event!=='object')return null;
 const int=v=>Number.isInteger(v)&&v>=0;
 switch(event.type){
  // A recorded user or publication action: the event exists only because the write committed. `success` is the success of that action, not a claim
  // about changed data: a taste profile of `scope=identity` is still a successful commit. A watchlist card is a success only when the stored
  // outcome says so, or when the legacy payload has no outcome and no status (it was written only after a commit).
  case 'epg':{
   // A published generation is a successful publication, except when its structured warning says the Channel policy did not do its job: a degraded generation did not apply the
   // blacklist, a failed registration left the declared channels unregistered (ADR 0191). Only these two codes; ordinary unknown or unclassified channels are never a warning.
   const code=event.warning&&typeof event.warning==='object'?event.warning.code:null;
   return code==='channel_policy_degraded'||code==='channel_registration_failed'?'warning':'success';
  }
  case 'started':case 'unstarted':case 'anticipated':case 'unanticipated':case 'taste_profile':case 'collection':return 'success';
  // AIR-741: a Letterboxd Sync watchlist event carries `outcome` and `status`. A confirmed error, interruption or warning is never a success
  // because the type is watchlist. The slot writer stores `interrupted` as status `error`; that pair is an interruption, not a conflict.
  // Any other disagreement takes the worse class and never success. A payload with neither field is the legacy commit.
  case 'watchlist':{
   const outcomes=Object.assign(Object.create(null),{committed:'success',no_change:'success',incomplete:'warning',rate_limited:'warning',skipped_missed:'warning',disabled:'warning',interrupted:'interrupted',error:'error',unavailable:'error'});
   const statuses=Object.assign(Object.create(null),{success:'success',noop:'success',warning:'warning',error:'error'});
   const own=key=>Object.prototype.hasOwnProperty.call(event,key);
   const read=(map,key)=>{if(!own(key))return {there:false,klass:null};const value=event[key];return {there:true,klass:typeof value==='string'&&Object.prototype.hasOwnProperty.call(map,value)?map[value]:null};};
   const fromOutcome=read(outcomes,'outcome'),fromStatus=read(statuses,'status');
   if(!fromOutcome.there&&!fromStatus.there)return 'success';
   if(fromOutcome.klass==='interrupted'&&fromStatus.klass==='error')return 'interrupted';
   if(fromOutcome.klass&&fromStatus.klass&&fromOutcome.klass===fromStatus.klass)return fromOutcome.klass;
   if(fromOutcome.there&&fromStatus.there){
    const rank={error:3,interrupted:2,warning:1,success:0},worse=Math.max(fromOutcome.klass?rank[fromOutcome.klass]:-1,fromStatus.klass?rank[fromStatus.klass]:-1);
    if(worse<=0)return null;
    return worse===3?'error':worse===2?'interrupted':'warning';
   }
   const only=fromOutcome.there?fromOutcome:fromStatus;
   return only.klass;
  }
  case 'enrichment':{
   if(event.presentation==='batch_v2_skipped')return 'warning';
   const terminal=event.presentation==='batch_v2_terminal',stage=event.stage;
   // Starts, resumes, running progress and records without a known end stage are intermediate or inconsistent: no confirmed outcome, whatever their reason
   // says. The guard covers the v2 terminal packet and the historical v3-v6 runs (no `presentation`) alike.
   if(!['complete','completed','partial','blocked','interrupted'].includes(stage))return null;
   if(!terminal&&event.presentation)return null;
   const stop=event.stopReason||event.reason,delta=event.delta&&typeof event.delta==='object'?event.delta:{},failed=int(delta.failed)?delta.failed:(int(event.failed)?event.failed:0);
   if(stage==='complete'||stage==='completed')return failed>0?'warning':'success';
   if(PRESENTATION_ERROR_CODES.includes(stop))return 'error';
   if(PRESENTATION_INTERRUPTED_CODES.includes(stop)||stage==='interrupted')return 'interrupted';
   if(stage==='blocked')return 'warning';
   if(NORMAL_RUN_REASONS.includes(stop))return failed>0?'warning':'success';
   return 'warning';
  }
  case 'discovery':{
   const status=event.status;
   if(event.kind==='hour'){
    if(status==='failed'||status==='stalled')return 'error';
    if(status==='interrupted')return 'interrupted';
    if(status==='waiting'||status==='blocked')return 'warning';
    if(event.incomplete===true||!int(event.checked)||!int(event.added)||event.queueUnreadable===true)return 'warning';
    // AIR-695: a `running` hour with 0 new films AND 0 observations processed (and no empty queue) is the card titled «полезного прогресса за час нет»: a warning, never a success.
    // The same predicate as that title; processed observations without new films stay a success.
    if(status==='running'&&event.queueEmpty!==true&&event.added===0&&event.checked===0)return 'warning';
    // The badge is the result of THIS hourly report (it was formed and published, counters read, nothing incomplete or unreadable), not of the Workflow, which
    // may still be running (`running`). Processed observations without new films, or an empty queue, are not a warning. A missing or unrecognised status is confirmed by nothing else: no result.
    return status==='idle'||status==='empty'||status==='running'?'success':null;
   }
   if(event.kind==='report_failed')return status==='failed'||status==='stalled'?'error':status==='interrupted'?'interrupted':'warning';
   // ADR 0239: a valid start event (`resumed` with status `running`) is the success of registering the start or resumption of work, not the completion of Discovery. Any other payload has no status.
   if(event.kind==='resumed')return status==='running'?'success':null;
   // Legacy per-chain card (`kind=run`, written before ADR 0111): `finished` is a confirmed end, `stopped` (a refusal) and `kind=empty` (no stored result) have no outcome.
   if(status==='failed'||status==='stalled')return 'error';
   if(status==='superseded')return 'interrupted';
   if(status==='finished')return 'success';
   return null;
  }
  case 'ratings':{
   const cause=event.cause;
   // AIR-694: an event stored without the AIR-361 contract (state/cause absent) carries only the slot's `outcome` and `reason`; they are structured fields too. A lost lease or an unrecognised run is an interruption.
   if(event.state===undefined&&cause===undefined){
    if(event.outcome==='finished')return 'success';
    if(event.outcome==='blocked'||event.outcome==='rate_limited')return 'warning';
    if(event.outcome==='interrupted'||(event.outcome==='error'&&['lease_lost','unknown','run_mismatch','not_running'].includes(event.reason)))return 'interrupted';
    if(event.outcome==='error')return 'error';
    return null;
   }
   if(event.state==='finished'){
    const failure=ratingsStoredFailure(event);
    // A confirmed Diary read makes a failed step a warning; without one the failure keeps its own class.
    if(failure&&!(event.diary?.pages>0))return ratingsInterrupted(event)?'interrupted':failure==='error'?'error':'warning';
    return failure||ratingsUnmatched(event)?'warning':'success';
   }
   if(cause==='blocked'||cause==='rate_limited')return 'warning';
   if(cause==='interrupted'||cause==='abandoned'||event.state==='unknown')return 'interrupted';
   if(event.state==='error')return 'error';
   return null;
  }
  // AIR-594 / ADR 0208: one logical Producer pass (P:g), one recorded stop, one in-flight pass cut by a newer publication, or one held automatic recovery.
  // `passed` is a success only with zero failed units AND zero unclosed results; a stop eligible for the automatic retry is an interruption (eligibility, not a
  // promise), a stop or a held recovery that needs the owner an error, a superseded pass an interruption.
  case 'canonical_producer':
   if(event.outcome==='passed')return event.failed===0&&event.openResults===0?'success':'warning';
   if(event.outcome==='stopped')return event.recovery==='eligible'?'interrupted':event.recovery==='owner'?'error':'warning';
   if(event.outcome==='held')return 'error';
   if(event.outcome==='superseded')return 'interrupted';
   if(event.outcome==='repaired')return event.coverageOpen===0?'success':'warning';
   if(event.outcome==='unknown'||event.hold==='unknown_outcome')return 'warning';
   return null;
  // AIR-700: one Catalog Enrichment run. `finished` is a normal end (handover, idle, parked), `stopped` carries its reason. `failedStatements` are SQL failures, never failed films;
  // only the enrichment `errors` counter says a unit failed. Anything else (unknown stop, no counts) confirms nothing.
  // AIR-736 / ADR 0233: a payload with `report` is one episode transition or one final. The badge follows that report; a legacy payload (no `report`) stays on the run rules above.
  case 'catalog_enrichment':{
   const counts=event.counts&&typeof event.counts==='object'&&!Array.isArray(event.counts)?event.counts:null,int=v=>Number.isInteger(v)&&v>=0;
   if(event.report==='transition')return event.transition==='sql_warning'?'warning':event.transition==='enrichment_error'?'error':null;
   if(event.report==='final'||event.report==='progress'){
    if(!counts)return null;
    // A failed operation is retried by a later run: an error only when the period wrote nothing, a warning only for items still not written after several retries.
    if(enrichmentNothingDone(event))return 'error';
    if(enrichmentStuck(event)>0)return 'warning';
    return ['units','filmSteps','errors','failedStatements'].every(key=>int(counts[key]))?'success':null;
   }
   if(event.report!=null)return null;
   if(!counts)return null;
   if(event.outcome==='finished'){
    if(!['handover','idle','parked'].includes(event.stop))return null;
    // A known positive counter always warns; success needs BOTH counters present as valid zeros.
    if((int(counts.errors)&&counts.errors>0)||(int(counts.failedStatements)&&counts.failedStatements>0))return 'warning';
    return int(counts.errors)&&int(counts.failedStatements)?'success':null;
   }
   if(event.outcome==='stopped'){
    if(['yield','generation_moved','lease_lost','lease_held'].includes(event.stop))return 'interrupted';
    if(event.stop==='error'||event.stop==='error_backoff')return 'error';
    if(event.stop==='paused'||event.stop==='not_active')return 'warning';
    return null;
   }
   return null;
  }
  case 'catalog_posters':
   if(event.outcome==='completed')return 'success';
   if(event.outcome==='failed')return 'error';
   if(event.outcome==='deferred'||(event.outcome===undefined&&event.final===false))return 'warning';
   return null;
  default:return null;
 }
}
// AIR-741: phrases for reasons the Watchlist Sync writer actually stores. Anything else, including markup, stays a fixed sentence.
const WATCHLIST_REASON_TEXT=Object.assign(Object.create(null),{effect_failed:'Не завершена обработка предыдущего обновления',effects_pending:'Не завершена обработка предыдущего обновления',page_limit:'Список прочитан не до конца: слишком много страниц',total_missing:'Список прочитан не до конца: нет полного числа',total_changed:'Список изменился во время чтения',empty_page:'Список прочитан не до конца: пустая страница',duplicate:'Список прочитан не до конца: повтор фильма',pagination_url:'Список прочитан не до конца: ссылка на следующую страницу не принята',count_mismatch:'Список прочитан не до конца: число фильмов не сошлось',page1_changed:'Список изменился во время чтения',incomplete:'Список прочитан не до конца',upstream_cooldown:'Letterboxd ограничил частоту запросов',http_429:'Letterboxd ограничил частоту запросов',http_403:'Letterboxd отклонил запрос',http_5xx:'Letterboxd временно недоступен',network_error:'Связь с Letterboxd не удалась',watchlist_repository_absent:'Хранилище watchlist недоступно',draining:'Идёт завершение предыдущего обновления',port_absent:'Обновление watchlist не настроено',commit_failed:'Не удалось сохранить список',window_elapsed:'Закончилось окно запуска',step_cap:'Исчерпан лимит шагов',budget_exhausted:'Исчерпан лимит повторов',instance_errored:'Запуск завершился сбоем',instance_terminated:'Запуск был остановлен',create_uncertain:'Не удалось подтвердить запуск'});
function watchlistReasonText(event){const reason=event&&typeof event.reason==='string'?event.reason:'';return reason&&Object.prototype.hasOwnProperty.call(WATCHLIST_REASON_TEXT,reason)?WATCHLIST_REASON_TEXT[reason]:(reason?'Причина не из известного списка.':'');}
function watchlistFilms(event){return {added:Array.isArray(event.added)?event.added:null,removed:Array.isArray(event.removed)?event.removed:null};}
// The groups of the card, its headline and the toast count the same three parts in one order. A removed film with a stored rating is «watched»; a removed
// film without one (older events included) is only known to be removed. The stored lists are capped, so the totals come from `addedCount` / `removedCount`
// (the list length for events written without them).
function watchlistParts(event){
 const diff=watchlistFilms(event),added=diff.added||[],removed=diff.removed||[],rating=f=>eventRating(Number(f.rating));
 const total=(count,list)=>Number.isInteger(count)&&count>list.length?count:list.length;
 const addedTotal=total(event.addedCount,added),removedTotal=total(event.removedCount,removed);
 return {watched:removed.filter(rating),added,gone:removed.filter(f=>!rating(f)),addedTotal,removedTotal,addedCut:addedTotal>added.length,removedCut:removedTotal>removed.length};
}
// When the removed list is cut, how many of all removed films were watched is unknown: only their one total is named.
const watchlistCounts=({watched,gone,addedTotal,removedTotal,removedCut})=>[['просмотрено',removedCut?0:watched.length],['добавлено',addedTotal],['удалено',removedCut?0:gone.length],['убрано из списка',removedCut?removedTotal:0]].filter(([,n])=>n).map(([word,n])=>`${word} ${n}`).join(', ');
function watchlistPartialLines({watched,added,gone,addedTotal,removedTotal,addedCut,removedCut}){
 return [addedCut?`Список неполный: из добавленных показано ${added.length} из ${addedTotal}.`:null,removedCut?`Список неполный: из убранных показано ${watched.length+gone.length} из ${removedTotal}; сколько из остальных просмотрено, неизвестно.`:null];
}
function watchlistLegacy(event){return !Object.prototype.hasOwnProperty.call(event,'outcome')&&!Object.prototype.hasOwnProperty.call(event,'status');}
// «Состав без изменений» needs a confirmed no_change, or a success commit whose two diff arrays are both present and empty. A missing array is not an empty one.
function watchlistQuiet(event){
 if(eventPresentationStatus(event)!=='success')return false;
 const {addedTotal,removedTotal}=watchlistParts(event);
 if(addedTotal||removedTotal)return false;
 if(event.outcome==='no_change')return true;
 const diff=watchlistFilms(event);
 return (event.outcome==='committed'||watchlistLegacy(event))&&diff.added!==null&&diff.removed!==null&&diff.added.length===0&&diff.removed.length===0;
}
function watchlistEventTitle(event){
 const status=eventPresentationStatus(event);
 if(status==='error')return 'Не удалось обновить watchlist';
 if(status==='interrupted')return 'Обновление watchlist прервано';
 if(status==='warning')return event.outcome==='incomplete'?'Watchlist прочитан не полностью':event.outcome==='rate_limited'?'Обновление watchlist ограничено по частоте':event.outcome==='skipped_missed'?'Обновление watchlist пропущено':event.outcome==='disabled'?'Обновление watchlist недоступно':'Обновление watchlist требует внимания';
 return status==='success'?'Обновлён watchlist':'Отчёт обновления watchlist';
}
function eventMatchesResult(event,id){
 if(!EVENT_RESULT_FILTERS.some(item=>item.id===id)||id==='all')return true;
 return eventPresentationStatus(event)===id;
}
function eventMatchesFilters(event,typeId,resultId){return KNOWN_EVENT_TYPES.has(event&&event.type)&&eventMatchesType(event,typeId)&&eventMatchesResult(event,resultId);}
function eventStatusBadgeHTML(event){
 const status=eventPresentationStatus(event),badge=status&&EVENT_STATUS_BADGES[status];
 return badge?`<span class="event-status event-status-${status}" title="${badge.label}"><span class="event-status-icon" aria-hidden="true">${badge.icon}</span><span class="event-status-label">${badge.label}</span></span>`:'';
}
const EVENT_SEARCH_TARGET=10;
// AIR-595: the one sentence of the EPG-priority pause, for the hourly report and for the notice of an hour whose close the pause refused.
const DISCOVERY_EPG_PAUSE_TITLE='Discovery приостановлен на время обновления программы';
let eventTypeFilterId='all',eventResultFilterId='all',activityNote='Загружаем события…',eventsReady=false;
const eventSearch={token:0,state:'idle',controller:null};
function eventMatchCount(id,result=eventResultFilterId){let count=0;for(const event of loadedEvents.values())if(eventMatchesFilters(event,id,result))count++;return count;}
function eventFilterActive(){return eventTypeFilterId!=='all'||eventResultFilterId!=='all';}
const eventPause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function resetEventPrefetch(){eventPaging.run=0;eventPaging.paused=false;}
function cancelEventSearch(){
 eventSearch.token++;
 if(eventSearch.controller){try{eventSearch.controller.abort();}catch{}eventSearch.controller=null;}
 eventSearch.state='idle';
}
// A chosen type looks for its events in the older pages by itself, one request at a time and in cursor order, until 10 events of that type are
// loaded or the cursor is exhausted; a page with no match does not stop it and needs no click. What is already loaded is reused. It stops at once on
// a change of type or screen (the request is aborted), on an API error (shown, with an explicit retry; never retried by itself) and on a cursor that
// repeats or does not advance. «Все события» never scans: it keeps the first page and the manual «Более давние события».
async function startEventSearch(){
 const id=eventTypeFilterId;
 cancelEventSearch();
 if(!eventsScreen||!eventFilterActive()||!eventsReady){renderActivity();return;}
 const token=eventSearch.token,controller=typeof AbortController==='function'?new AbortController():null,seen=new Set();
 eventSearch.controller=controller;
 if(eventCursor&&eventMatchCount(id)<EVENT_SEARCH_TARGET)eventSearch.state='searching';
 renderActivity();
 while(token===eventSearch.token&&eventCursor&&eventMatchCount(id)<EVENT_SEARCH_TARGET){
  while(eventLoading&&token===eventSearch.token)await eventPause(25);
  if(token!==eventSearch.token)return;
  const cursor=eventCursor;
  if(seen.has(cursor)){eventSearch.state='stuck';break;}
  seen.add(cursor);
  const result=await loadEvents(true,{quiet:true,auto:true,signal:controller?controller.signal:undefined});
  if(token!==eventSearch.token)return;
  if(result!==true){eventSearch.state='error';break;}
  renderActivity();
  await eventPause(0);
 }
 if(token!==eventSearch.token)return;
 eventSearch.controller=null;
 if(eventSearch.state==='searching')eventSearch.state=eventCursor?'idle':'exhausted';
 else if(eventSearch.state==='idle'&&!eventCursor)eventSearch.state='exhausted';
 renderActivity();
}
function activityStatusText(filter,ordered,shown){
 if(filter==='all'&&eventResultFilterId==='all')return activityNote;
 const state=eventSearch.state,found='Найдено среди загруженных: '+eventMatchCount(filter)+'.';
 // The state of the search is told first: an empty first page followed by a failure, a repeated cursor or the end of the archive must show.
 if(state==='searching')return 'Ищем более давние события… '+found;
 if(state==='error')return 'Не удалось загрузить события. '+found;
 if(state==='stuck')return 'Архив событий не продвигается дальше. '+found;
 if(!shown.length&&state==='exhausted')return (eventResultFilterId==='all'?'Во всём доступном архиве событий этого типа нет.':'Во всём доступном архиве событий с такими фильтрами нет.');
 if(!shown.length&&ordered.length)return (eventResultFilterId==='all'?'Среди загруженных событий этого типа пока нет.':'Среди загруженных событий с такими фильтрами пока нет.');
 return activityNote;
}
// The tail of the list is one of: none (nothing to say), idle (older events exist and the sentinel waits for the scroll), loading (a request is in
// flight), error (a failed page or a cursor that does not advance, with an explicit retry) or end. «end» is told only when the server returned no next
// cursor and something is shown: never for an error, an unfinished search, an empty filter result or the target of ten matches.
function activityTailState(){
 const filtered=eventsScreen&&eventFilterActive();
 if(eventPaging.error||eventPaging.stuck||(filtered&&(eventSearch.state==='error'||eventSearch.state==='stuck')))return 'error';
 if(!eventsReady)return 'none';
 if(eventLoadingMore||(filtered&&eventSearch.state==='searching'))return 'loading';
 if(eventCursor)return eventPaging.paused?'paused':'idle';
 return activityShownCount>0?'end':'none';
}
let activityObserver=null,activityObserverRoot=null;
function armActivitySentinel(tail){
 const scroll=document.querySelector('.activity-scroll'),sentinel=$('#activity-sentinel');
 if(!scroll||!sentinel||typeof IntersectionObserver!=='function')return;
 if(!activityObserver||activityObserverRoot!==scroll){
  if(activityObserver)activityObserver.disconnect();
  activityObserverRoot=scroll;
  activityObserver=ScrollTail.create({Observer:IntersectionObserver,root:scroll,onVisible:()=>loadOlderEvents()});
 }
 activityObserver.arm(sentinel,tail==='idle');
}
function syncActivityTail(){
 const tail=activityTailState(),scroll=document.querySelector('.activity-scroll'),button=$('#activity-more'),loading=$('#activity-loading'),end=$('#activity-end');
 if(scroll){if(tail==='loading')scroll.setAttribute('aria-busy','true');else scroll.removeAttribute('aria-busy');}
 if(loading)loading.hidden=tail!=='loading';
 if(end)end.hidden=tail!=='end';
 if(button){
  const noObserver=typeof IntersectionObserver!=='function';
  button.hidden=!(tail==='error'||tail==='paused'||(tail==='idle'&&noObserver));
  button.disabled=false;
  button.textContent=tail==='error'?'Повторить':'Более давние события';
 }
 armActivitySentinel(tail);
}
// The scroll (or the retry) asks for the next older page. One request at a time, never the same cursor twice, nothing while an error waits for the
// retry, and nothing while the type search of AIR-381 is still walking the pages by itself.
function loadOlderEvents(){
 if(!eventsReady||!eventCursor||eventLoading||eventPaging.error||eventPaging.stuck)return false;
 if(eventsScreen&&eventFilterActive()&&(eventSearch.controller||eventSearch.state==='error'||eventSearch.state==='stuck'))return false;
 if(eventPaging.seen.has(eventCursor)){eventPaging.stuck=true;activityNote='Архив событий не продвигается дальше.';renderActivity();return false;}
 // No user scroll since the last pages and the sentinel is still in view: the list cannot scroll. After a few pages stop and offer the button.
 if(eventPaging.run>=EVENT_PREFETCH_LIMIT){eventPaging.paused=true;syncActivityTail();return false;}
 eventPaging.run++;
 loadEvents(true);
 return true;
}
// A real scroll, wheel, touch or key on the list is user demand: it renews the prefetch allowance and resumes a paused list. Scrolls caused by restoring the anchor are ignored.
function onActivityDemand(event){
 const scroll=document.querySelector('.activity-scroll');
 if(event&&event.type==='scroll'&&scroll&&scroll.scrollTop===activityProgrammaticTop)return;
 eventPaging.run=0;
 if(eventPaging.paused){eventPaging.paused=false;syncActivityTail();}
}
function bindActivityDemand(){
 const scroll=document.querySelector('.activity-scroll');
 if(!scroll||typeof scroll.addEventListener!=='function')return;
 for(const name of ['scroll','wheel','touchmove','keydown'])scroll.addEventListener(name,onActivityDemand,{passive:true});
}
function retryEvents(){
 const filtered=eventsScreen&&eventFilterActive();
 if(filtered&&(eventSearch.state==='error'||eventSearch.state==='stuck')){startEventSearch();return;}
 const kind=eventPaging.error;
 eventPaging.error=null;eventPaging.stuck=false;eventPaging.paused=false;eventPaging.run=0;
 if(kind==='first'||!eventsReady||!eventCursor)loadEvents(false);else loadEvents(true);
}
let startedIds=new Set(),startedReady=false,startedLoading=false;const savingStarted=new Set();
const peopleSources={directors:[],actors:[]};
const $ = selector => document.querySelector(selector);
const escapeHTML = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let genres = ['Боевик','Триллер','Криминал','Фантастика','Ужасы','Приключения','Комедия'];
function isArchive(show){return inArchive(viewingWindow(),show);}
function isFuture(show){return inFuture(viewingWindow(),show);}
function normalizeSearch(value){return FilmSearch.normalizeFilmSearchText(value);}
const normalizeTitle=normalizeSearch;
function searchTokens(query){const normalized=normalizeSearch(query);return {normalized,tokens:normalized?normalized.split(' '):[]};}
function searchTexts(values){const out=[];for(const value of values){if(typeof value!=='string'||!value)continue;const folded=normalizeSearch(value);if(folded)out.push(folded);}return out;}
function searchEntry(film){
 const facets=filmFacets(film),people=[];
 for(const key of ['directors','actors'])for(const person of film[key]||[])people.push(...searchTexts([person?.name,person?.original,...(person?.aliases||[])]));
 return {names:searchTexts([filmSortName(film),film.original,...(film.aliases||[])]),people,facets:[...facets.mechanics].flatMap(id=>searchTexts([id,MECHANIC_LABELS[id]])).concat([...facets.moods].flatMap(id=>searchTexts([id,moodLabel(id)]))).concat(searchTexts(film.genres||[])),synopsis:normalizeSearch(film.synopsis||'')};
}
let searchCache=null;
function searchEntries(){if(!searchCache||searchCache.films!==films||searchCache.enrichment!==enrichment){const entries=new Map();for(const film of films)entries.set(String(film.id),searchEntry(film));searchCache={films,enrichment,entries};}return searchCache.entries;}
function searchRank(film,normalized,tokens,scopes=activeSearchScopes(state.searchScopes)){
 if(!tokens.length)return 0;
 return rankSearchEntry(searchEntries().get(String(film.id))||searchEntry(film),normalized,tokens,scopes);
}
function rankSearchEntry(entry,normalized,tokens,scopes){
 const titles=!!scopes.titles,people=!!scopes.people,plot=!!scopes.plot;
 if(titles&&entry.names.some(name=>name===normalized))return 0;
 if(titles&&normalized&&entry.names.some(name=>name.startsWith(normalized)))return 1;
 const ranks=tokens.map(token=>{
  if(titles&&entry.names.some(name=>name.includes(token)))return 2;
  if(people&&entry.people.some(name=>name.includes(token)))return 3;
  if(plot&&entry.facets.some(name=>name.includes(token)))return 4;
  if(plot&&entry.synopsis.includes(token))return 5;
  return null;
 });
 if(ranks.some(rank=>rank===null))return null;
 return Math.max(...ranks);
}
// AIR-626: typing, changing or clearing the query never changes the chosen sort.
function applySearchInput(value){state.query=value;}
function availabilityTime(film,now=viewingClock()){const model=viewingWindow(now);const starts=(film?.shows||[]).map(show=>inArchive(model,show)||inFuture(model,show)?showStart(show):null).filter(start=>start!==null);return starts.length?Math.max(...starts)+72*3600000:null;}
function isLastChance(film,now=viewingClock()){const until=archiveDeadline(film,now);return until!==null&&until>now&&until-now<8*3600000;}
function filmTmdbViewKey(film){const tmdb=String(film?.tmdbId??'');return /^[1-9]\d{0,11}$/.test(tmdb)?'tmdb_'+tmdb:null;}
// Watchlist cards key films by Letterboxd lid; ratings_view also projects the verified tmdb_<n> of the same record. Titles are not compared.
function filmEnrichmentItem(film){
 const films=enrichment.films||{},id=String(film?.id??''),primary=films[id],alias=filmTmdbViewKey(film),secondary=alias&&alias!==id?films[alias]:null;
 // AIR-837 (I2 review P1.2): once a typed entry is present on either spelling, `actualRating`/`watched` are that
 // authority's derived shadows only — never recovered from the other spelling's legacy entry. A malformed typed entry
 // deletes both shadows (fail closed: threshold and badges see no rating). Absent typed entry: the legacy merge below
 // runs exactly as before.
 const withTypedShadows=(item,typed)=>{
  if(!typed)return item;
  const out={...item};
  if(typed==='malformed'){delete out.actualRating;delete out.watched;}
  else{out.actualRating=typed.rating.state==='known'?typed.rating.value:null;out.watched=typed.watched==='unknown'?null:typed.watched;}
  return out;
 };
 const typedOf=item=>item&&typeof item==='object'?typedPersonalOf(item):null;
 if(!secondary||typeof secondary!=='object')return withTypedShadows(primary&&typeof primary==='object'?primary:{},typedOf(primary));
 if(!primary||typeof primary!=='object')return withTypedShadows(secondary,typedOf(secondary));
 const item={...secondary,...primary};
 const primaryRating=Object.hasOwn(primary,'actualRating')?primary.actualRating:undefined,secondaryRating=Object.hasOwn(secondary,'actualRating')?secondary.actualRating:undefined;
 const primaryKnown=primaryRating!==undefined&&primaryRating!==null,secondaryKnown=secondaryRating!==undefined&&secondaryRating!==null;
 // Two ratings that disagree are a conflict, not «no rating».
 if(primaryKnown&&secondaryKnown&&Number(primaryRating)!==Number(secondaryRating)){delete item.actualRating;item.ratingConflict=true;}
 else if(!primaryKnown&&secondaryKnown)item.actualRating=secondaryRating;
 if(!(primary.watched===true||primary.watched===false)&&(secondary.watched===true||secondary.watched===false))item.watched=secondary.watched;
 return withTypedShadows(item,typedOf(primary)||typedOf(secondary));
}
// «Моя оценка» (AIR-585, AIR-1106): the stored Letterboxd rating of the film, read through the same identity resolution as «Просмотрено?»
// (filmEnrichmentItem) and validated like the «МОЯ ОЦЕНКА» badge (ratingValue: 0.5..5 in half steps). «Любая» (null) is no constraint. The
// values are the ranges of «Фильмы»: '4' is 4 and above, '3' is 3 to 3.5, 'low' is up to 2.5, 'none' is a known watched Film known to have
// no rating. '3.5' and '4.5' are the thresholds of old links and scenarios and keep their «or above» rule. An unknown fact matches none of
// them. A prediction never stands in for the rating, and «просмотрен» is not «оценён».
const MY_RATINGS={'4':rating=>rating>=4,'3':rating=>rating>=3&&rating<=3.5,low:rating=>rating<=2.5,none:null,'3.5':rating=>rating>=3.5,'4.5':rating=>rating>=4.5};
const MY_RATING_CHOICES=['4','3','low','none'];
function myRatingOf(raw){const value=raw==='low'||raw==='none'?raw:String(Number(raw));return Object.hasOwn(MY_RATINGS,value)?value:null;}
function meetsActualRating(film){
 if(state.myRating===null)return true;
 if(!ratingsLoaded)return false;
 const item=filmEnrichmentItem(film);
 if(state.myRating==='none'){
  const typed=typedPersonalOf(item);
  if(typed)return typed!=='malformed'&&typed.coverage.state==='complete'&&typed.watched===true&&typed.rating.state==='none';
  return !item.ratingConflict&&item.watched===true&&(item.actualRating===null||item.actualRating===undefined);
 }
 const rating=ratingValue(item);
 return rating!==null&&MY_RATINGS[state.myRating](rating);
}
function hasActualRating(film){const rating=filmEnrichmentItem(film).actualRating;return rating!==null&&rating!==undefined;}
// AIR-837 (ADR 0246 I2): the typed Personal entry of the enrichment item, when the serving authority attached one (the `personal` field emitted by the enrichment view after the Stage A flip). Absent field is the legacy payload and every predicate below keeps its exact legacy behaviour; present but malformed fails closed — the film is in neither bucket and never falls back to the legacy fields, which belong to the other authority (no dual-read).
function typedPersonalOf(item){
 if(!item||typeof item!=='object'||!Object.hasOwn(item,'personal'))return null;
 const p=item.personal;
 if(!p||typeof p!=='object'||Array.isArray(p))return 'malformed';
 const watchedOk=p.watched===true||p.watched===false||p.watched==='unknown';
 const ratingOk=!!p.rating&&typeof p.rating==='object'&&!Array.isArray(p.rating)&&(p.rating.state==='unknown'||p.rating.state==='none'||p.rating.state==='known'&&Number.isFinite(p.rating.value));
 const coverageOk=!!p.coverage&&typeof p.coverage==='object'&&['complete','partial','conflict','unavailable'].includes(p.coverage.state);
 return watchedOk&&ratingOk&&coverageOk?p:'malformed';
}
// The decision-5 bucket, re-derived from the typed facts (never a payload flag): coverage not complete is neither «Новые» nor «Пересмотр», even when a fact row is already known.
function typedPersonalBucket(p){
 if(p==='malformed'||!p||p.coverage.state!=='complete')return 'none';
 return p.watched===true||p.rating.state==='known'?'rewatch':'new';
}
function viewingMatches(film){
 const typed=typedPersonalOf(filmEnrichmentItem(film));
 if(typed)return typedPersonalBucket(typed)===(state.viewing==='rewatch'?'rewatch':'new');
 return ratingsLoaded&&(state.viewing==='rewatch')===hasActualRating(film);
}
function filmFacets(film,item=filmEnrichmentItem(film)){const fingerprint=item.fingerprint||{},mechanics=(fingerprint.plotMechanics||[]).filter(m=>Object.hasOwn(MECHANIC_LABELS,m)),moods=(item.moodIds||fingerprint.moodIds||item.prediction?.moodIds||[]).filter(id=>Object.hasOwn(MOOD_LABELS,id));return {mechanics:new Set(mechanics),moods:new Set(moods)};}
// The mechanics and moods the programme carries (plus the selected ones): what a model-tool call may name.
function updateFacetOptions(){
 const counts={mechanics:new Map(),moods:new Map()};
 for(const film of films){const facets=filmFacets(film);for(const key of ['mechanics','moods'])for(const value of facets[key])counts[key].set(value,(counts[key].get(value)||0)+1);}
 const listed=(key,known)=>[...new Set([...counts[key].keys(),...state[key]])].filter(known);
 mechanics=listed('mechanics',value=>Object.hasOwn(MECHANIC_LABELS,value)).sort((a,b)=>MECHANIC_LABELS[a].localeCompare(MECHANIC_LABELS[b],'ru'));
 moods=listed('moods',value=>Object.hasOwn(MOOD_LABELS,value)).sort((a,b)=>(counts.moods.get(b)||0)-(counts.moods.get(a)||0)||a.localeCompare(b,'ru'));
}
function storedExecution(film){const value=filmEnrichmentItem(film).fingerprint?.execution;return value&&typeof value==='object'?value:null;}
function matchesExecution(film){const stored=storedExecution(film);for(const dimension of EXECUTION_FILTERS){const selected=state.execution[dimension.id];if(!selected?.size)continue;if(!selected.has(stored?.[dimension.id]))return false;}return true;}
// The channels a film can be picked by in the current period: those whose OWN shows give the film that period's state (a channel that carries only a repeat of an
// archive film belongs to «Скоро», not to «Архив»). Used for the channel options and their counts; it never constrains the counters.
function scopedChannels(film){
 const p=normalizePeriod(state.period)||'all',names=new Set(),now=viewingClock();
 for(const show of findsWindowShows(film,now,null)){
  const name=typeof show.channel==='string'?show.channel.trim():'';if(!name||names.has(name))continue;
  const kind=filmLifecycle(film,now,new Set([name])).avail?.state;
  if(kind==='available'&&p!=='soon'||kind==='soon'&&p!=='archive')names.add(name);
 }
 return names;
}
// The channel constraint does not depend on the selected period: a film passes when it has a show on a selected channel in the window (the lifecycle over those shows is not
// «Недоступно»). The period then picks the archive or the soon part of that same set, so the three counters are fixed by the filters and never by the tab.
function matchesChannels(film){if(!state.channels?.size)return true;return periodShows(film,'all').length>0;}
// Countries are OR: a film passes when it has any selected one; a film without stored countries matches none.
function hasAnyCountry(codes,selected){return !selected.size||(codes||[]).some(code=>selected.has(code));}
const countryName=code=>typeof Countries==='undefined'?code:Countries.name(code);
// The films of the current selection; `except` drops one OR facet (channels, countries or one execution dimension) from it.
function filmsMatching(except){
 const backup={channels:state.channels,execution:state.execution,countries:state.countries,lists:state.lists};
 if(except==='channels')state.channels=new Set();
 else if(except==='countries')state.countries=new Set();
 else if(except==='lists')state.lists=new Set();
 else if(except?.startsWith('execution:'))state.execution={...backup.execution,[except.slice(10)]:new Set()};
 try{return films.filter(film=>eligible(film)&&inSelectedScope(film));}
 finally{state.channels=backup.channels;state.execution=backup.execution;state.countries=backup.countries;state.lists=backup.lists;}
}
// A count is the number of films that stay (for genres, mechanics and moods: after the value is added to the selection, AND). A value with none is left out unless selected.
function countedOptions(matching,valuesOf,selected,known){
 const counts=new Map();
 for(const film of matching)for(const value of valuesOf(film))if(known(value))counts.set(value,(counts.get(value)||0)+1);
 return [...new Set([...counts.keys(),...selected])].filter(value=>known(value)&&(counts.get(value)||selected.has(value))).map(value=>({value,count:counts.get(value)||0}));
}
// Genres are one option per canonical genre (the Letterboxd and TMDB spellings are the same genre); the label is the selected one, else the commonest.
function countedGenres(matching){
 const byKey=new Map();
 for(const film of matching){
  const seen=new Set();
  for(const name of film.genres||[]){
   const key=findsGenreKey(name);if(!key)continue;
   const entry=byKey.get(key)||{count:0,names:new Map()};byKey.set(key,entry);
   entry.names.set(name,(entry.names.get(name)||0)+1);
   if(!seen.has(key)){seen.add(key);entry.count++;}
  }
 }
 const chosen=new Set();
 const items=[...state.genres].map(value=>{const key=findsGenreKey(value);chosen.add(key);return {value,count:byKey.get(key)?.count||0};});
 for(const [key,entry] of byKey)if(!chosen.has(key))items.push({value:[...entry.names].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],'ru'))[0][0],count:entry.count});
 return items;
}
function buildFacetCatalog(){
 const label=(kind,value)=>kind==='mechanics'?MECHANIC_LABELS[value]:kind==='moods'?moodLabel(value):kind==='countries'?countryName(value):value;
 const flat=(kind,items)=>items.map(item=>({...item,label:label(kind,item.value)})).sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label,'ru'));
 const matching=filmsMatching();
 const executionCounts=dimension=>{const counts=new Map();for(const film of filmsMatching('execution:'+dimension.id)){const value=storedExecution(film)?.[dimension.id];if(EXECUTION_VALUES[dimension.id]?.[value])counts.set(value,(counts.get(value)||0)+1);}return counts;};
 return {
  genres:flat('genres',countedGenres(matching)),
  countries:flat('countries',countedOptions(filmsMatching('countries'),film=>film.countries||[],state.countries,value=>/^[A-Z]{2}$/.test(value))),
  mechanics:flat('mechanics',countedOptions(matching,film=>filmFacets(film).mechanics,state.mechanics,value=>Object.hasOwn(MECHANIC_LABELS,value))),
  moods:flat('moods',countedOptions(matching,film=>filmFacets(film).moods,state.moods,value=>Object.hasOwn(MOOD_LABELS,value))),
  channels:flat('channels',countedOptions(filmsMatching('channels'),scopedChannels,state.channels,value=>typeof value==='string'&&value.length>0)),
  execution:EXECUTION_FILTERS.map(dimension=>{const counts=executionCounts(dimension);return {id:dimension.id,label:dimension.label,options:dimension.values.map(([value,text])=>({value,label:text,count:counts.get(value)||0})).filter(item=>item.count>0||state.execution[dimension.id].has(item.value))};}).filter(group=>group.options.length),
 };
}
// AIR-1263: the count beside a list is the number of Films of the current Home selection in it (the programme cards and every eligible Find, the group's own
// choice left out as for countries). The Finds are read apart, before the card limit (`facet=collections`). While any part is unknown or cut, no number is shown
// and no list is hidden; a chosen list always stays.
let listsFinds={key:'',status:'idle',films:[]};
const LISTS_FINDS_PAGES=10;
function listNames(){return typeof FilmLists!=='undefined'?FilmLists.options(state.lists):[];}
function listFacetItems(){
 const names=listNames(),counts=names.length&&(openFacets.has('lists')||state.lists?.size)?listCounts():null;
 if(!counts)return names;
 return names.map(item=>({...item,count:counts.get(item.value)||0})).filter(item=>item.count||state.lists.has(item.value)).sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label,'ru'));
}
function listsFindsUrl(){const url=new URL(catalogAvailableUrl(),'https://iptv.local');url.searchParams.delete('collection');url.searchParams.set('facet','collections');return url.pathname+url.search;}
function wantListsFinds(){
 // The Finds are cut to the members of the lists, so a membership change reads them again.
 const key=listsFindsUrl()+'\n'+(report?.runId||'')+'\n'+FilmLists.facet().version;
 if(listsFinds.key===key)return;
 listsFinds={key,status:'loading',films:[]};
 heavyTurn('lists-facet',async signal=>{
  const wanted=listsFinds.key;
  let next={key:wanted,status:'unavailable',films:[]};
  try{
   // Page by page until the last one, so no count is cut; past LISTS_FINDS_PAGES, or on a page of another programme run, nothing is counted.
   const url=wanted.split('\n')[0],films=[];
   let offset=0;
   for(let page=0;page<LISTS_FINDS_PAGES&&listsFinds.key===wanted;page++){
    const response=await fetchUserRead(offset?url+'&facetOffset='+offset:url,{signal});
    const data=response.ok?await response.json():null;
    if(!Array.isArray(data?.films)||data.programmeRunId!==report?.runId)break;
    films.push(...data.films);
    if(data.capped===false){next={key:wanted,status:'ready',films};break;}
    if(data.capped!==true||!(data.next>offset))break;
    offset=data.next;
   }
  }catch{}
  if(listsFinds.key!==wanted)return;
  listsFinds=next;renderFacet('lists');
 });
}
function listCounts(){
 if(typeof FilmLists==='undefined'||!report)return null;
 const facet=FilmLists.facet(),context=findsContext();
 if(facet.status!=='ready'||!context.valid||state.anticipatedOnly&&anticipatedState()!=='ready'||rarityGap())return null;
 wantListsFinds();
 if(listsFinds.status!=='ready')return null;
 const present=new Set(),add=film=>{for(const id of [film.filmId,...anticipationIds(film)]){const filmId=facet.aliases.get(String(id))||id;if(filmId)present.add(String(filmId));}};
 filmsMatching('lists').forEach(add);
 // The people filters of the Finds were already applied by the server.
 const now=nowMs(),scope=findsScope(),known=watchlistIdentities(),open={...context,lists:new Set(),person:false};
 for(const film of listsFinds.films)if(findsEligible(film,now,known,scope)&&findsMatchesContext(film,open,now,scope))add(film);
 return new Map([...facet.members].map(([id,films])=>[id,films.filter(film=>present.has(film)).length]));
}
// The sidebar pickers (`ccountries` is the one of «Фильмы», drawn in that page's own sidebar): a collapsed group shows its selected chips, an open one every option (a long list first shows FACET_LIMIT of them).
const FACET_KINDS=['genres','countries','mechanics','moods','channels','execution','ccountries','lists'];
const FACET_LIMIT=8,FACET_SEARCH_MIN=12;
let facetCatalog={genres:[],countries:[],mechanics:[],moods:[],channels:[],execution:[]};
// «Фильмы» keeps its selection and options in catalog-search.js; its options carry no counts, as its other filters.
// The pickers of a collection page are the same component; its module owns their choice and counts.
const LIST_FACETS={lgenres:'genre',lcountries:'country'};
const COLLECTION_HOOKS={
 facets:{mount(){for(const kind of Object.keys(LIST_FACETS)){openFacets.delete(kind);fullFacets.delete(kind);}bindFacetPickers(Object.keys(LIST_FACETS));},paint:syncFacetPicker},
 // The year fieldset of the main page under its own ids and preset attributes, so neither page paints the other's.
 years:{html:()=>($('.year-filter')?.innerHTML||'').replaceAll('id="year-','id="collection-year-').replaceAll('data-year-','data-coll-year-'),max:()=>MAX_YEAR},
};
function facetItems(kind){
 if(LIST_FACETS[kind])return CollectionPage.facetItems(LIST_FACETS[kind]);
 if(kind==='lists')return listFacetItems();
 if(kind!=='ccountries')return facetCatalog[kind]||[];
 const listed=catalogSearch?.countryOptions()||[],selected=[...facetSelected(kind)];
 return [...selected.filter(code=>!listed.includes(code)),...listed].map(value=>({value,label:countryName(value)}));
}
function facetSelected(kind){return LIST_FACETS[kind]?new Set(CollectionPage.facetSelected(LIST_FACETS[kind])):kind==='ccountries'?new Set(catalogSearch?.countries()||[]):state[kind];}
const openFacets=new Set(),fullFacets=new Set();
function facetSelectedCount(kind){return kind==='execution'?Object.values(state.execution).reduce((n,set)=>n+set.size,0):facetSelected(kind).size;}
function facetChip(item,selected,dimension,mark=true){return `<button type="button" class="f-chip facet-chip" data-chip-value="${escapeHTML(item.value)}"${dimension?` data-chip-dimension="${escapeHTML(dimension)}"`:''} aria-pressed="${selected}">${escapeHTML(item.label)}${selected&&mark?' <span aria-hidden="true">✓</span>':''}${item.count===undefined?'':` <span class="facet-count">${item.count}</span>`}</button>`;}
function facetChips(list){return `<div class="facet-chips">${list}</div>`;}
function facetBodyHtml(kind,open,query){
 const found=label=>!query||normalizeTitle(label).includes(query);
 let hidden=0;
 // The chips of one list: closed shows the selected ones only; open and without a search, the first `limit` and every selected one.
 const list=(items,selected,limit,dimension)=>{
  const shown=items.filter((item,index)=>{const on=selected.has(item.value);if(!open)return on;if(query)return true;if(on||fullFacets.has(kind)||index<limit)return true;hidden++;return false;});
  return shown.length?facetChips(shown.map(item=>facetChip(item,selected.has(item.value),dimension,kind!=='lists')).join('')):'';
 };
 let html;
 if(kind==='execution')html=facetCatalog.execution.map(group=>{const items=list(group.options.filter(item=>found(item.label)||found(group.label)),state.execution[group.id],Infinity,group.id);return items?`<section class="execution-facet"><h3 class="execution-name">${escapeHTML(group.label)}</h3>${items}</section>`:'';}).join('');
 else if(kind==='moods')html=MOOD_GROUP_ORDER.map(bucket=>{const heading=MOOD_GROUP_LABELS[bucket],ids=new Set(MOOD_GROUPS[bucket]),items=list((facetCatalog.moods||[]).filter(item=>ids.has(item.value)&&(found(item.label)||found(heading))),state.moods,FACET_LIMIT);return items?`<section class="mood-facet-group" aria-labelledby="mood-group-${bucket}"><h3 class="mood-group-name" id="mood-group-${bucket}">${escapeHTML(heading)}</h3>${items}</section>`:'';}).join('');
 else html=list(facetItems(kind).filter(item=>found(item.label)),facetSelected(kind),FACET_LIMIT);
 if(open&&!query&&(hidden||fullFacets.has(kind)&&kind!=='execution'))html+=`<button type="button" class="facet-more" data-facet-more="${kind}">${hidden?`ещё ${hidden}…`:'свернуть'}</button>`;
 if(open&&kind==='ccountries'&&catalogSearch?.countryState()!=='ready')html+=`<p class="facet-none">${catalogSearch?.countryState()==='failed'?'Список стран сейчас недоступен':'Загружаем список стран…'}</p>`;
 else if(open&&!html)html='<p class="facet-none">Нет вариантов</p>';
 return html;
}
function facetOptionTotal(kind){return kind==='execution'?facetCatalog.execution.reduce((n,group)=>n+group.options.length,0):facetItems(kind).length;}
function facetKey(node){return node.dataset.facetMore?'more':`${node.dataset.chipDimension||''}:${node.dataset.chipValue}`;}
function renderFacet(kind){
 const body=$('#facet-body-'+kind);if(!body)return;
 const open=openFacets.has(kind),search=$('#facet-search-'+kind),panel=$('#facet-panel-'+kind);
 if(panel)panel.dataset.open=String(open);
 if(search)search.hidden=!open||!(facetOptionTotal(kind)>FACET_SEARCH_MIN||search.value);
 const html=facetBodyHtml(kind,open,open?normalizeTitle(search?.value||''):'');
 if(body.facetHtml===html)return;
 const active=document.activeElement,buttons=()=>typeof body.querySelectorAll==='function'?[...body.querySelectorAll('button')]:[];
 const focused=active&&typeof body.contains==='function'&&body.contains(active)?active:null;
 const key=focused?facetKey(focused):'',index=focused?buttons().indexOf(focused):-1;
 body.innerHTML=html;body.facetHtml=html;
 if(!focused)return;
 const after=buttons();
 (after.find(node=>facetKey(node)===key)||after[Math.max(0,Math.min(index,after.length-1))]||$('#facet-trigger-'+kind))?.focus();
}
function syncFacetPicker(kind){if(kind==='lists'){const group=$('#facet-group-lists');if(group)group.hidden=!listNames().length;}const node=$('#summary-'+kind),count=facetSelectedCount(kind);if(node)node.textContent=count?String(count):'';renderFacet(kind);}
function syncFacetPickers(){
 facetCatalog=buildFacetCatalog();
 for(const kind of FACET_KINDS)syncFacetPicker(kind);
}
function setFacetOpen(kind,open){
 if(open)openFacets.add(kind);else{openFacets.delete(kind);fullFacets.delete(kind);const search=$('#facet-search-'+kind);if(search)search.value='';}
 $('#facet-trigger-'+kind)?.setAttribute('aria-expanded',String(open));
 if(open&&kind==='ccountries')catalogSearch?.loadCountries();
 // A failed counting read is tried again when the group is opened anew.
 if(!open&&kind==='lists'&&listsFinds.status==='unavailable')listsFinds={key:'',status:'idle',films:[]};
 if(open&&kind==='lists'&&typeof FilmLists!=='undefined'&&FilmLists.facet().status==='unavailable')FilmLists.refreshFacet();
 if(open&&!LIST_FACETS[kind])syncFacetPickers();else renderFacet(kind);
}
function toggleFacetValue(kind,value,dimension){
 const selected=kind==='execution'?state.execution[dimension]:facetSelected(kind);if(!selected)return;
 if(selected.has(value))selected.delete(value);else selected.add(value);
 // The set of «Фильмы» is a copy of the page's filter: hand the change to its owner.
 if(kind==='ccountries')catalogSearch?.setFilters({country:[...selected].join(',')});
 if(LIST_FACETS[kind])CollectionPage.setFacet(LIST_FACETS[kind],selected);
}
function bindFacetPickers(kinds=FACET_KINDS){
 for(const kind of kinds){
  $('#facet-trigger-'+kind)?.addEventListener('click',()=>setFacetOpen(kind,!openFacets.has(kind)));
  $('#facet-search-'+kind)?.addEventListener('input',()=>renderFacet(kind));
  $('#facet-body-'+kind)?.addEventListener('click',event=>{
   const chip=event.target.closest?.('button');if(!chip)return;
   if(chip.dataset.facetMore){if(fullFacets.has(kind))fullFacets.delete(kind);else fullFacets.add(kind);renderFacet(kind);return;}
   toggleFacetValue(kind,chip.dataset.chipValue,chip.dataset.chipDimension);if(kind!=='ccountries'&&!LIST_FACETS[kind])render();
  });
  $('#facet-group-'+kind)?.addEventListener('keydown',event=>{if(event.key!=='Escape'||!openFacets.has(kind))return;event.preventDefault();setFacetOpen(kind,false);$('#facet-trigger-'+kind)?.focus();});
 }
}
// AIR-1051 (ADR 0285 decision 6): «Особо жду» only narrows what the page already shows. A card carries programme ids (Letterboxd id or `tmdb_<n>`), never `film.id`,
// so the match goes through the typed ids of the list. While the list is loading or unavailable nothing matches, and the page says why instead of showing all films or «не найдено».
function isAnticipated(film){return typeof matchAnticipated==='function'&&!!matchAnticipated(anticipationIds(film));}
// The list changed (first read, a bell, a return to the tab): repaint only when the filter is on; the Finds page is cut by the list on the server, so it is read again.
function onAnticipatedList(){if(!state.anticipatedOnly||!report)return;renderPreservingScroll();if(catalogFilterKey!==null)loadCatalog();}
function anticipatedState(){return typeof anticipatedStatus==='function'?anticipatedStatus():'unavailable';}
// AIR-1263: the collections filter (OR) of the main page. A card carries programme ids, so the match goes through the typed ids of the selection (public/film-lists.js).
// While the selection is loading or unavailable nothing matches and the page says why.
function inSelectedLists(film,selected){return !selected?.size||typeof FilmLists!=='undefined'&&FilmLists.matches(selected,anticipationIds(film));}
function listsGapState(){return state.lists?.size?typeof FilmLists!=='undefined'?FilmLists.status(state.lists):'unavailable':null;}
// Memberships changed (first read, a checkbox, a return to the tab): the grid follows, and the Finds page, cut on the server, is read again.
function onFilmListsChange(){
 if(filmScreen)paintFilmLists();
 if(!report)return;
 renderPreservingScroll();
 // A Finds read already in flight was cut with the old memberships: it is read once more when it ends.
 if(state.lists?.size&&catalogFilterKey!==null){findsListsStale=true;loadCatalog();}
}
// The «В списках:» line and the header button of the open Film page.
function paintFilmLists(){const film=currentFilm();if(!film||typeof FilmLists==='undefined')return;setFilmHtml('film-screen-actions',filmActions(film));setFilmHtml('film-screen-lists',FilmLists.line(filmPermalinkId(film)));}
// AIR-1273 (ADR 0322): «Редкий гость». The server decides; a card without `rarity` (the projection gives no answer) or with `unknown` is neither rare nor «not rare» and gets no mark.
function isRare(film){return film?.rarity?.status==='rare';}
function rarityAvailable(){return (films||[]).some(film=>!!film.rarity)||(findsSource.films||[]).some(film=>!!film.rarity);}
// With the filter on and no answer at all the page says so; it never reads that as «no rare films».
// The grid is cut from the programme films alone: rarity in the Finds answer says nothing about them.
function rarityGap(){return state.rareOnly&&!!report&&!(films||[]).some(film=>!!film.rarity);}
// The one comet of every surface. It is not the sign of an exceptional find.
function rareMark(film){return isRare(film)?rareTag():'';}
// Genres, mechanics and moods are AND: the film has every selected value (ADR 0065 amendment).
function hasAll(have,wanted){for(const value of wanted)if(!have.has(value))return false;return true;}
function eligible(film) { const parsed=searchTokens(state.query); const matched=searchRank(film,parsed.normalized,parsed.tokens)!==null; const prediction=enrichment.films[String(film.id)]?.prediction,facets=filmFacets(film); return matched && (state.viewing==='any'||viewingMatches(film)) && (state.minPrediction===null||Number.isFinite(prediction?.predictedRating)&&prediction.predictedRating>=state.minPrediction) && (state.minProbability===null||Number.isFinite(prediction?.probability4Plus)&&prediction.probability4Plus>=state.minProbability) && meetsActualRating(film) && (!state.startedOnly||startedIds.has(String(film.id))) && (!state.lastChanceOnly||isLastChance(film)) && (!state.anticipatedOnly||isAnticipated(film)) && (!state.rareOnly||isRare(film)) && inSelectedLists(film,state.lists) && ['directors','actors'].every(key=>!state[key]||(film[key]||[]).some(p=>p.id===state[key])) && ((film.year >= state.from && film.year <= state.to)||(!film.year&&state.from===1900&&state.to===MAX_YEAR)) && (state.maxRuntime===null||(Number(film.runtime)>0&&Number(film.runtime)<=state.maxRuntime)) && (!state.genres.size||hasAll(findsGenreKeys(film.genres),findsGenreKeys(state.genres))) && hasAnyCountry(film.countries,state.countries) && hasAll(facets.mechanics,state.mechanics) && hasAll(facets.moods,state.moods) && matchesChannels(film) && matchesExecution(film); }
// The lifecycle of a film at the viewing clock over its shows inside the product windows and the loaded programme (`findsWindowShows` and the envelope: none in the black zone),
// restricted to the SELECTED channels when there are any (as the Finds do): a recording on another channel is not an archive for a viewer who chose this channel, and a
// repeat on the chosen channel is the only show there. `archive` holds the ready recordings, `ahead` the show on air and the shows that start inside the next 24 hours; the
// film state comes only from `filmAvail`. `channels` overrides the selection (an empty or absent set means every channel).
function filmLifecycle(film,now=viewingClock(),channels=state.channels){
 const lib=availabilityLib();if(!lib||!film)return {avail:null,archive:[],ahead:[]};
 const model=viewingWindow(now),shows=findsWindowShows(film,now,channels?.size?{channels}:null).filter(show=>inEnvelope(model,show.start)),avail=filmAvail(film,now,shows),archive=[],ahead=[];
 for(const show of shows){const info=lib.showPhase({start:show.start,end:show.end},now,{runtimeMinutes:film.runtime}),phase=info.phase;if(phase==='archive')archive.push(show);else if(phase==='on_air'||phase==='future')ahead.push({...show,effectiveEnd:info.end});}
 return {avail,archive,ahead};
}
// «Архив» is film-level `available`, «Скоро» is film-level `soon`, «Все показы» is their union: the sets never overlap. A film with a ready archive keeps
// its repeat in the «Все показы» list, but a repeat never moves it into «Скоро».
function periodShows(film,period=state.period){
 const life=filmLifecycle(film),kind=life.avail?.state,p=normalizePeriod(period)||'all';
 if(kind==='available')return p==='soon'?[]:p==='archive'?life.archive:[...life.archive,...life.ahead];
 if(kind==='soon')return p==='archive'?[]:life.ahead;
 return [];
}
// The deadline of a ready archive (start + 72 h of the latest ready show); null for a film that is only «Скоро» or has nothing: «последний шанс» is an archive notion.
function archiveDeadline(film,now=viewingClock()){const avail=filmLifecycle(film,now).avail;return avail?.state==='available'?avail.archiveUntil:null;}
function filmWord(n){return n%10===1&&n%100!==11?'фильм':n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?'фильма':'фильмов';}
function showWord(n){return n%10===1&&n%100!==11?'показ':n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?'показа':'показов';}
function programmeWindow(snapshot){
 const start=Number(snapshot.window?.from),end=Number(snapshot.window?.to);
 if(Number.isFinite(start)&&Number.isFinite(end)&&end-start>=24*3600000){const hot=Number(snapshot.window?.hotTo),saved=Number(snapshot.cutoff);return {start,cutoff:Number.isFinite(hot)?hot-24*3600000:Number.isFinite(saved)?saved:end-24*3600000,end};}
 const cutoff=Date.parse(snapshot.updatedAt);
 return {start:cutoff-72*3600000,cutoff,end:cutoff+24*3600000};
}
function madridStamp(ms,options={day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}){return new Intl.DateTimeFormat('ru',{timeZone:'Europe/Madrid',...options}).format(new Date(ms));}
function madridDay(ms){return new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ms));}
function matchHintText(reason){return {ambiguous_short_title_without_year:'Короткое название без года: возможна другая версия.',ambiguous_collision:'Несколько фильмов подходят под это название.',ambiguous_margin:'Совпадение недостаточно уверенное.',contradicted_year:'Год не сходится с известным фильмом.',contradicted_runtime:'Длительность сильно отличается.',no_confident_score:'Нет уверенного совпадения.',no_exact_title:'Название совпало неточно.',no_confident_match:'Нет уверенного совпадения.'}[reason]||'Совпадение неуверенное: возможна другая версия фильма.';}
// AIR-382. A Letterboxd link needs a proven URL. Watchlist films carry it as `url`; a catalog find carries a TMDB `url`, so only the separate read-only `letterboxdUrl` can prove it there.
// AIR-384. One pure resolver for the Letterboxd icon target, in this order:
// 1. a validated canonical Letterboxd film URL (`letterboxdUrl`; for a watchlist/local film also its `url`): always wins;
// 2. only for a catalog-only film (`catalog:true`) with a verified TMDB movie identity (`canonicalIdentity` exactly `tmdb:<n>`, agreeing with `tmdbId`, n a
//    positive integer): Letterboxd's own documented redirect `https://letterboxd.com/tmdb/<n>`. It is a navigation aid, not a Letterboxd id, slug or
//    provenance: it is never stored, never sent to the API, and nothing is fetched to check it. TV, unknown, mismatched or malformed identities get none;
// 3. for a film page built from the typed Film read alone (no loaded row), the Film's one trusted Letterboxd id: its short link `https://boxd.it/<lid>` (AIR-649);
//    it comes before the TMDB redirect. 4. otherwise no link. A slug is never built from a title.
const LETTERBOXD_FILM_URL=/^https:\/\/letterboxd\.com\/film\/[a-z0-9-]+\/$/,TMDB_MOVIE_ID=/^[1-9]\d{0,11}$/,LETTERBOXD_LID=/^[A-Za-z0-9]{1,80}$/;
function letterboxdTarget(film,{catalog=false}={}){
 const valid=value=>typeof value==='string'&&LETTERBOXD_FILM_URL.test(value)?value:'';
 // A catalog film's `url` is its TMDB page, never Letterboxd provenance: for a catalog-only film only `letterboxdUrl` can be canonical.
 const canonical=valid(film?.letterboxdUrl)||(catalog?'':valid(film?.url));
 if(canonical)return {href:canonical,kind:'canonical'};
 if(typeof film?.letterboxdLid==='string'&&LETTERBOXD_LID.test(film.letterboxdLid))return {href:'https://boxd.it/'+film.letterboxdLid,kind:'lid'};
 if(!catalog||!film)return null;
 const raw=film.tmdbId,id=typeof raw==='string'||Number.isSafeInteger(raw)?String(raw):'';
 if(!TMDB_MOVIE_ID.test(id)||film.canonicalIdentity!=='tmdb:'+id)return null;
 return {href:'https://letterboxd.com/tmdb/'+id,kind:'tmdb-redirect'};
}
function letterboxdHref(film,options){return letterboxdTarget(film,options)?.href||'';}
function letterboxdLink(film,options){const target=letterboxdTarget(film,options);if(!target)return '';const label=target.kind==='tmdb-redirect'?'Открыть в Letterboxd по TMDB id':'Открыть в Letterboxd';return `<a class="letterboxd-link" href="${escapeHTML(target.href)}" target="_blank" rel="noopener noreferrer" title="${label}" aria-label="${label}"><svg class="letterboxd-mark" width="32" height="15" viewBox="0 0 32 15" aria-hidden="true"><g style="isolation:isolate"><circle cx="7.5" cy="7.5" r="6.6" fill="#ff8000" style="mix-blend-mode:screen"/><circle cx="16" cy="7.5" r="6.6" fill="#00e054" style="mix-blend-mode:screen"/><circle cx="24.5" cy="7.5" r="6.6" fill="#40bcf4" style="mix-blend-mode:screen"/></g></svg></a>`;}
function channelControl(show){const hint=show.basis==='title_duration'?`<span class="match-hint" title="${escapeHTML(matchHintText(show.matchReason))}" aria-label="${escapeHTML(matchHintText(show.matchReason))}"> ≈</span>`:'';const name=typeof show.channel==='string'?show.channel:'';if(!name.trim())return `<span class="channel">${hint}</span>`;return `<span class="channel"><button type="button" class="channel-filter" data-channel="${escapeHTML(name)}" title="Добавить канал «${escapeHTML(name)}» в фильтр" aria-label="Добавить канал «${escapeHTML(name)}» в фильтр">${escapeHTML(name)}</button>${hint}</span>`;}
// ADR 0284 (AIR-1045): on the film page a channel leads to the guide filtered by `channel_id`, never by name; a show without an id stays plain text.
// A plain click is handled in `onMovieClick`; a modified click follows the href.
function filmChannelLink(show){
 const hint=show.basis==='title_duration'?`<span class="match-hint" title="${escapeHTML(matchHintText(show.matchReason))}" aria-label="${escapeHTML(matchHintText(show.matchReason))}"> ≈</span>`:'';
 const name=typeof show.channel==='string'?show.channel:'',id=show.channelId==null?'':String(show.channelId);
 if(!name.trim())return `<span class="channel">${hint}</span>`;
 if(!id)return `<span class="channel">${escapeHTML(name)}${hint}</span>`;
 const href=ReturnHome.withReturn('/guide?channel='+encodeURIComponent(id),ReturnHome.homeOf(ReturnHome.fromSearch(new URL(String(window.location?.href||''),'https://iptv.local').search)));
 return `<span class="channel"><a class="channel-filter" href="${escapeHTML(href)}" data-film-channel="${escapeHTML(id)}" title="Открыть программу канала «${escapeHTML(name)}»">${escapeHTML(name)}</a>${hint}</span>`;
}
function row(show){const start=showStart(show),date=new Date(start),time=new Intl.DateTimeFormat('ru',{timeZone:'Europe/Madrid',hour:'2-digit',minute:'2-digit'}).format(date);return `<div class="show-row">${channelControl(show)}<time class="show-time" datetime="${date.toISOString()}">${madridStamp(start,{day:'numeric',month:'short'})}<b>${time}</b></time></div>`;}
function compareShows(type){return (a,b)=>{const rank=(state.channels.has(a.channel)?0:1)-(state.channels.has(b.channel)?0:1);if(rank)return rank;return type==='archive'?showStart(b)-showStart(a):showStart(a)-showStart(b);};}
function group(film,type){const life=filmLifecycle(film);const shows=[...(type==='archive'?life.archive:life.ahead)].sort(compareShows(type));if(!shows.length)return '';return `<section class="show-group ${type}"><div class="group-title"><span>${type==='archive'?'АРХИВ':'ДАЛЬШЕ'}</span><span class="show-count">${shows.length} ${showWord(shows.length)}</span></div>${row(shows[0])}${shows.length>1?`<details class="more"><summary>Ещё ${shows.length-1} ${showWord(shows.length-1)}</summary>${shows.slice(1).map(row).join('')}</details>`:''}</section>`;}
// «Начал просмотр» is offered for every Film, as the bell is: the server keeps one mark per canonical Film.
function filmSupportsStarted(film){return !!film&&String(film.id??'')!=='';}
function startedButton(film,extra=''){
 const id=String(film.id),on=startedIds.has(id),busy=savingStarted.has(id);
 // The Film page icon has no text beside it: why it is off goes into its tooltip and name, and pressing it reads again.
 const icon=extra==='icon-action',reason=icon&&!startedReady?(startedLoading?'Отметки просмотра загружаются':'Отметки просмотра недоступны'):'';
 return `<div class="started-action"><button type="button" class="started-button${extra?' '+extra:''}" data-started-id="${escapeHTML(id)}" aria-pressed="${on}" aria-busy="${busy}" aria-label="${reason||(on?'Снять отметку «Начал смотреть»':'Начал смотреть')}: ${escapeHTML(filmTitleView(film).text)}" title="${reason||(on?'Снять отметку «Начал смотреть»':'Отметить начатый просмотр')}" ${reason||icon&&busy?'aria-disabled="true"':!startedReady||busy?'disabled':''}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button></div>`;
}
// AIR-1050 (ADR 0285): the «Особо жду» bell, from public/anticipated.js. A page without that script draws none.
const anticipationIds=(film,routeId)=>[routeId||filmPermalinkId(film),...anticipatedFilmIds(film)];
function bellHTML(film,options={},routeId){return typeof anticipatedButton==='function'?anticipatedButton(anticipationIds(film,routeId),{title:filmTitleView(film).text,...options}):'';}
function progressError(message){const text=$('#progress-error-text'),box=$('#progress-error');if(text)text.textContent=message;if(box)box.hidden=!message;}
async function loadStarted(options={}){if(startedLoading||savingStarted.size)return 'busy';startedLoading=true;try{const r=await fetch('/api/started');if(!r.ok)throw new Error();const data=await r.json();if(!Array.isArray(data.ids))throw new Error();const next=new Set([...data.ids,...(Array.isArray(data.aliases)?data.aliases:[])].map(String)),wasReady=startedReady,same=next.size===startedIds.size&&[...next].every(id=>startedIds.has(id));startedIds=next;startedReady=true;$('#started-only').disabled=false;progressError('');if(!same||!wasReady){renderPreservingScroll();if(typeof collectionScreen!=='undefined'&&collectionScreen&&typeof CollectionPage!=='undefined')CollectionPage.paint();if(guideScreen&&typeof GuidePage!=='undefined')GuidePage.paint();}return true;}catch{if(!options.quiet)progressError('Не удалось загрузить отметки просмотра. Повтори попытку.');return false;}finally{startedLoading=false;paintFilmActions();}}
function filmActions(film){return `${letterboxdLink(film,{catalog:!!(film.catalogRoute||film.catalogOnly)})}${filmSupportsStarted(film)?startedButton(film,'icon-action'):''}${bellHTML(film,{filmPage:true},filmScreen)}${typeof FilmLists!=='undefined'?FilmLists.button(filmPermalinkId(film)):''}`;}
function refreshFilmStarted(id){if(typeof collectionScreen!=='undefined'&&collectionScreen&&typeof CollectionPage!=='undefined')CollectionPage.paint();if(guideScreen&&typeof GuidePage!=='undefined')GuidePage.paint();const film=currentFilm(),actions=$('#film-screen-actions');if(!filmScreen||!film||!actions||!filmSupportsStarted(film)||String(film.id)!==String(id))return;setFilmHtml('film-screen-actions',filmActions(film));const button=document.querySelector(`#film-screen [data-started-id="${String(id).replace(/"/g,'')}"]`);button?.focus?.({preventScroll:true});}
// A failed press on a Film page icon: a floating hint beside that icon, read out politely, gone by itself. It moves nothing.
const ACTION_HINT_MS=5000;
let actionHintTimer=null;
function filmActionHint(selector,message){
 const hint=$('#film-action-hint');if(!hint)return;
 if(actionHintTimer&&typeof clearTimeout==='function'){clearTimeout(actionHintTimer);actionHintTimer=null;}hint.textContent=message;
 if(!message)return;
 const button=document.querySelector('#film-screen-actions '+selector),row=hint.parentNode;
 if(button?.getBoundingClientRect&&row?.getBoundingClientRect){const at=button.getBoundingClientRect(),box=row.getBoundingClientRect();hint.style.top=`${at.bottom-box.top+6}px`;hint.style.right=`${Math.max(0,box.right-at.right)}px`;}
 if(typeof setTimeout==='function')actionHintTimer=setTimeout(()=>{hint.textContent='';},ACTION_HINT_MS);
}
function onAnticipatedPressFailed(message,ids){const film=currentFilm();if(film&&anticipationIds(film,filmScreen).some(id=>ids.includes(id)))filmActionHint('.anticipated-button',message);}
function paintFilmActions(){const film=filmScreen?currentFilm():null;if(film&&filmSupportsStarted(film))setFilmHtml('film-screen-actions',filmActions(film));}
async function toggleStarted(id){if(!startedReady&&filmScreen){
 // A touch screen has no tooltip: a press on the dimmed eye says why, and reads again.
 const why=()=>filmActionHint('.started-button',startedReady?'':startedLoading?'Отметки просмотра загружаются':'Отметки просмотра недоступны');
 if(startedLoading){why();return;}const read=loadStarted();why();await read;why();return;}if(!startedReady||startedLoading||savingStarted.has(id))return;const next=!startedIds.has(id);savingStarted.add(id);progressError('');render();refreshFilmStarted(id);let reload=false;try{const r=await fetch('/api/started',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,started:next})});if(!r.ok)throw new Error();const data=await r.json();if(data.id!==id||data.started!==next)throw new Error();next?startedIds.add(id):startedIds.delete(id);loadEvents();reload=true;}catch{const message='Не удалось сохранить отметку. Нажми на глаз ещё раз, чтобы повторить.';progressError(message);if(String(currentFilm()?.id)===String(id))filmActionHint('.started-button',message);}finally{savingStarted.delete(id);render();refreshFilmStarted(id);}
 // The same Film may be drawn under another id (programme card, Film page): read every spelling again.
 if(reload)await loadStarted({quiet:true});}
function confidenceText(value){return {low:'низкая',medium:'средняя',high:'высокая'}[value]||'';}
// Optional evidence assessment. Absent on every live DTO today, so the forecast line stays the model
// field. A present object is rendered from this allowlist only; the page does not compute or fetch it.
const EVIDENCE_CONFIDENCE_LEVEL={low:'низкое',medium:'среднее',high:'высокое'};
const EVIDENCE_CONFIDENCE_REASONS={
 legacy_no_evidence:'У отпечатка нет карты доказательств.',
 evidence_unusable:'Карта доказательств не читается.',
 unsupported_schema:'Версия отпечатка не входит в эту таблицу.',
 evidence_shape:'Карта не совпала с заявлением, поэтому качество доказательств не выставлено.',
 metadata_only_execution:'Описания сюжета недостаточно для качества исполнения.',
 metadata_mechanic:'Механика опирается на описание фильма.',
 declared_source_not_verified:'Источник заявлен моделью или ссылкой и отдельно не проверялся.',
 low_item_confidence:'Часть доказательств помечена как слабая.',
 duplicate_ref:'Повторяющиеся ссылки делают карту недостаточной.',
 unknown_gap:'Неизвестное измерение — пробел в доказательствах, а не низкое качество известного исполнения.',
 no_asserted_mechanics:'Заявленных механик нет.',
 partial_mechanic_coverage:'Подтверждены не все заявленные механики.',
 partial_execution_coverage:'Подтверждены не все ключевые измерения.',
 key_coverage_complete:'Ключевые измерения с конкретным значением подтверждены.',
 not_applicable_excluded:'Неприменимые измерения не снижают оценку.',
 genre_optional:'Жанровые измерения учитываются только там, где они есть.'
};
function evidenceConfidenceHtml(value,fingerprintHash){
 if(!value||typeof value!=='object'||Array.isArray(value)||value.assessmentVersion!==1)return '';
 if(typeof value.level!=='string'||!Object.hasOwn(EVIDENCE_CONFIDENCE_LEVEL,value.level))return '';
 if(typeof value.status!=='string'||!['evidenced','legacy','insufficient'].includes(value.status))return '';
 const level=EVIDENCE_CONFIDENCE_LEVEL[value.level];
 if(value.status!=='evidenced'&&value.level!=='low')return '';
 if(!Array.isArray(value.reasonCodes)||!value.coverage||typeof value.coverage!=='object'||Array.isArray(value.coverage))return '';
 for(const key of ['mechanicsAsserted','mechanicsSupported','keyApplicable','keyConcrete','keySupported','keyUnknown','keyNotApplicable','genrePresent','genreSupported']){
  const number=value.coverage[key];
  if(typeof number!=='number'||!Number.isInteger(number)||number<0||number>99)return '';
 }
 const bound=typeof fingerprintHash==='string'&&/^[a-f0-9]{64}$/.test(fingerprintHash)?fingerprintHash:null;
 const assessed=typeof value.fingerprintHash==='string'&&/^[a-f0-9]{64}$/.test(value.fingerprintHash)?value.fingerprintHash:null;
 if(bound&&assessed!==bound)return '';
 const notes=Object.keys(EVIDENCE_CONFIDENCE_REASONS).filter(code=>value.reasonCodes.includes(code)).map(code=>EVIDENCE_CONFIDENCE_REASONS[code]);
 // The reasons stay in the tooltip only: the owner does not want them taking space under every forecast.
 const title=notes.join(' ');
 return `<div class="evidence-confidence" data-level="${value.level}" data-status="${value.status}"${title?` title="${escapeHTML(title)}"`:''}><p class="evidence-confidence-level">Качество доказательств: <strong>${level}</strong></p></div>`;
}
const filmWhyItem=(kind,label,text)=>`<p class="film-why-item is-${kind}"><span class="film-why-mark" aria-hidden="true">${kind==='plus'?'+':'−'}</span><span><span class="visually-hidden">${label}: </span>${escapeHTML(text)}</span></p>`;
function filmWhy(prediction){if(!prediction||!Number.isFinite(prediction.predictedRating))return '';const signals=(Array.isArray(prediction.matchSignals)?prediction.matchSignals:[]).filter(item=>typeof item==='string'&&item.trim()).slice(0,3).map(item=>item.trim());const risk=typeof prediction.mainRisk==='string'?prediction.mainRisk.trim():'';if(!signals.length&&!risk)return '';const signalText=signals.length<2?escapeHTML(signals[0]||''):signals.length===2?`${escapeHTML(signals[0])} и ${escapeHTML(signals[1])}`:`${signals.slice(0,-1).map(item=>escapeHTML(item)).join(', ')} и ${escapeHTML(signals.at(-1))}`;const note=(kind,mark,label,text)=>`<p class="film-why-item is-${kind}"><span class="film-why-mark" role="img" aria-label="${label}">${mark}</span><span>${text}</span></p>`;return `<div class="film-why">${signals.length?note('plus','+','Почему может понравиться',signalText):''}${risk?note('minus','−','Основной риск',escapeHTML(risk)):''}</div>`;}
// A three-segment scale; the word beside it carries the meaning, the bars are decoration.
function scaleHtml(level){return `<span class="film-scale" aria-hidden="true" data-level="${level}">${[1,2,3].map(step=>`<i${step<=level?' class="on"':''}></i>`).join('')}</span>`;}
const CONFIDENCE_LEVEL={low:1,medium:2,high:3};
const filmMarkup=new WeakMap();
// A repaint of the same Film with the same markup touches nothing; a changed one keeps the focused control and, within one Film, the open folds.
function setFilmHtml(id,html){
 const node=$('#'+id),last=node&&filmMarkup.get(node),sameFilm=last?.film===filmScreen;if(!node||sameFilm&&last.html===html)return;
 const active=document.activeElement,held=active&&active!==node&&node.contains?.(active)?filmFocusKey(active):null;
 const at=held?[...node.querySelectorAll(held)].indexOf(active):-1,folds=sameFilm?[...(node.querySelectorAll?.('details')||[])].map(item=>item.open):[];
 filmMarkup.set(node,{html,film:filmScreen});node.innerHTML=html;
 [...(node.querySelectorAll?.('details')||[])].forEach((item,i)=>{if(folds[i])item.open=true;});
 if(held){const same=node.querySelectorAll(held);(same[at]||same[0])?.focus?.({preventScroll:true});}
}
function filmFocusKey(element){
 const marks=[...(element.attributes||[])].filter(item=>item.name==='id'||item.name.startsWith('data-')).map(item=>`[${item.name}="${String(item.value).replace(/["\\]/g,'\\$&')}"]`).join('');
 return String(element.tagName||'').toLowerCase()+marks;
}
function availableShows(film,now=viewingClock()){const model=viewingWindow(now);return (film?.shows||[]).map(show=>({...show,start:showStart(show)})).filter(show=>show.start!==null&&(inArchive(model,show)||inFuture(model,show))).sort((a,b)=>a.start-b.start||String(a.channel||'').localeCompare(String(b.channel||''),'ru'));}
// AIR-649: a section that is not present or absent did not prove a negative. The page must not say the fact is missing.
function aggregateUnproved(film,section,field){
 if(section==='predictions'&&film?.predictionUnknown)return true;
 if(section==='availability'&&film?.showsUnknown)return true;
 if(section==='personal'&&field==='rating'&&film?.ratingUnknown)return true;
 if(section==='personal'&&field==='watched'&&film?.watchedUnknown)return true;
 return false;
}
// A typed or Finds film page carries its own forecast, fingerprint and owner facts (from the typed read's sections once it answered); a loaded programme film before that reads the view index.
function filmItem(film){return film?.catalogRoute||film?.read?{prediction:film.prediction||undefined,fingerprint:film.fingerprint||undefined,moodIds:film.fingerprint?.moodIds,actualRating:film.actualRating??undefined,...(film.watched===true||film.watched===false?{watched:film.watched}:{})}:filmEnrichmentItem(film);}
// «Для тебя»: the owner's rating first; «ещё не ставил» only when the read proves there is none, never for an unread or incomplete fact.
// Whether anything has answered for this film's facts: the typed read, its own catalog row or the enrichment view. Before that nothing is absent.
// The view is page-bounded: a film it does not carry is not answered by it while that film's own typed read is pending or after it failed.
function filmTypedPending(){return !!filmScreen&&typedFilmReads.get(filmScreen)?.state==='loading';}
function filmTypedFailed(){return !!filmScreen&&['unavailable','error'].includes(typedFilmReads.get(filmScreen)?.state);}
function filmAnswered(film){return !!(film?.read||film?.catalogRoute||Object.keys(filmItem(film)||{}).length||ratingsLoaded&&!filmTypedPending()&&!filmTypedFailed());}
function filmWaiting(film){return film?.detailCredits?.state==='loading'||filmTypedPending()||!filmTypedFailed()&&!enrichmentUnavailable;}
function filmScore(film){
 if(!filmAnswered(film)){
  const waiting=filmWaiting(film),line=text=>`<p class="film-missing"${waiting?' role="status"':''}>${waiting?'Загружаем…':text}</p>`,retry=waiting?'':'<button type="button" class="history-action" data-score-retry>Повторить</button>';
  return `<section class="film-section film-score" aria-label="Оценка и прогноз"><h2>Для тебя</h2><div class="film-score-card"><div class="film-mine is-empty"><span class="film-mine-label">Моя оценка</span>${line('Оценка не загрузилась')}${retry}</div><div class="film-forecast is-empty"><p class="film-forecast-head">прогноз</p>${line('Прогноз не загрузился')}</div></div></section>`;
 }
 const personalState=film?.read?.personal.state,forecastState=film?.read?.predictions;
 const item=filmItem(film),actual=item.actualRating,prediction=item.prediction;
 const typedFilm=film?.catalogRoute&&film.rating&&typeof film.rating==='object'?typedPersonalOf({personal:{watched:film.watched,rating:film.rating,coverage:film.coverage}}):typedPersonalOf(item),ratingUnproved=typedFilm==='malformed'||!!typedFilm&&(typedFilm.rating.state==='unknown'||typedFilm.coverage.state!=='complete');
 const rated=actual!==null&&actual!==undefined&&Number.isFinite(Number(actual));
 const unread=!!film.catalogRoute&&!film.read&&item.watched!==true&&!typedFilm&&!aggregateUnproved(film,'personal','rating');
 // One short line: a value that is not known is never «ещё не ставил», and only a failed read offers a retry. No explanation of incomplete records.
 const retry='<button type="button" class="history-action" data-score-retry>Повторить</button>';
 const note=rated?'':personalState==='unavailable'?'Оценка не загрузилась':unread||!film?.read?.personal.complete&&(ratingUnproved||aggregateUnproved(film,'personal','rating'))?'Оценка неизвестна':'ещё не ставил';
 const seen=item.watched===true?'<p><span>Просмотрен</span></p>':'',noteLine=note?`<p class="film-missing">${note}</p>${personalState==='unavailable'?retry:''}`:'';
 const rating=`<div class="film-mine${rated?'':' is-empty'}"><span class="film-mine-label">Моя оценка</span>${rated?`<strong>${Number(actual).toFixed(1)}</strong>`:''}${rated?seen+noteLine:noteLine+seen}</div>`;
 let forecast;
 if(prediction&&Number.isFinite(prediction.predictedRating)){
  const chance=Number.isFinite(prediction.probability4Plus)?Math.max(0,Math.min(100,Math.round(prediction.probability4Plus*100))):null,confidence=confidenceText(prediction.confidence),assessed=evidenceConfidenceHtml(prediction.confidenceAssessment,prediction.fingerprintHash);
  const state=prediction.freshnessUnknown?'актуальность неизвестна':prediction.stale?'ожидает пересчёта':prediction.compatibility==='compatible'&&Number.isInteger(prediction.tasteProfileVersion)?`по профилю v${prediction.tasteProfileVersion}`:'';
  const meters=(chance===null?'':`<span>шанс 4.0+</span><span class="film-chance" role="img" aria-label="Шанс 4.0 и выше: ${chance}%"><i style="width:${chance}%"></i></span><b>${chance}%</b>`)+(confidence?`<span>${assessed?'уверенность модели':'уверенность'}</span>${scaleHtml(CONFIDENCE_LEVEL[prediction.confidence]||0)}<b>${escapeHTML(confidence)}</b>`:'');
  const side=(meters?`<div class="film-meters">${meters}</div>`:'')+assessed;
  forecast=`<div class="film-forecast"><p class="film-forecast-head">прогноз</p><strong>${Number(prediction.predictedRating).toFixed(1)}</strong>${state?`<p class="film-missing">${state}</p>`:''}</div>${side?`<div class="film-evidence">${side}</div>`:''}`;
 }else forecast=`<div class="film-forecast is-empty"><p class="film-forecast-head">прогноз</p><p class="film-missing">${forecastState?.state==='unavailable'?'Прогноз не загрузился':'Прогноза пока нет'}</p>${forecastState?.state==='unavailable'?retry:''}</div>`;
 return `<section class="film-section film-score" aria-label="Оценка и прогноз"><h2>Для тебя</h2><div class="film-score-card">${rating}${forecast}</div>${filmWhy(prediction)}</section>`;
}
function filmSynopsis(film){const text=String(film.synopsis||'').trim();return text?`<p class="film-page-synopsis">${escapeHTML(text)}</p>`:'<p class="film-missing">Синопсис не сохранён</p>';}
const PEOPLE_BLOCKS=[{key:'directors',label:'Режиссёр',plural:'Режиссёры',empty:'Режиссёр пока неизвестен'},{key:'actors',label:'В ролях',plural:'В ролях',empty:'Актёры пока неизвестны'}];
const CAST_VISIBLE=10;
// The production countries, named by the one helper of public/countries.js.
const cardCountries=film=>typeof Countries==='undefined'?'':Countries.short(film?.countries);
// The countries on their own line under the year line of a card; nothing without data.
const countriesLine=film=>{const names=cardCountries(film);return names?`<span class="film-countries">${escapeHTML(names)}</span>`:'';};
function fillFilmCountries(film){
 const node=$('#film-screen-countries'),names=typeof Countries==='undefined'?'':Countries.all(film?.countries);
 if(node)setFilmHtml('film-screen-countries',names?`<span class="film-countries-label">Производство:</span> ${escapeHTML(names)}`:'');
}
let castOpenFor=null;
function toggleFilmCast(){const film=currentFilm();if(!film)return;castOpenFor=castOpenFor===String(film.id)?null:String(film.id);renderFilmPeople(film);$('#film-screen-credits [data-cast-toggle]')?.focus?.({preventScroll:true});}
// Without the section the names of the loaded row stay as plain text: the row does not confirm who they are.
function filmPeopleBlock(film,block){
 const detail=film.detailCredits,role=detail?.state==='resolved'?detail[block.key]:null,people=role?role.people:namedCredits(film[block.key]).map(person=>({...person,holder:null}));
 const blockState=role?role.state:people.length?'partial':detail?.state==='loading'?'loading':'unavailable',notes=[];
 if(blockState==='loading')notes.push('Загружаю сведения о людях…');
 else if(blockState==='unavailable')notes.push('Сведения о людях недоступны');
 else{
  if(!people.length)notes.push(block.empty);
  if(!role)notes.push('Список может быть неполным');
  if(role?.truncated)notes.push('Показаны не все участники');
 }
 const tiles=!!role&&detail.canonical&&typeof PersonCard!=='undefined';
 const folds=block.key==='actors'&&people.length>CAST_VISIBLE,open=folds&&castOpenFor===String(film.id),shown=folds&&!open?people.slice(0,CAST_VISIBLE):people;
 // The folded cards are not in the page at all, so their portraits are not asked for; unfolding draws from the answer already held.
 const list=!people.length?'':(tiles?`<ul class="film-people-tiles">${shown.map(person=>`<li>${PersonCard.card({personId:person.holder,path:person.path,name:person.name,portrait:person.portrait,note:PersonCard.characterLine(person)},creditFilter(person,block.key))}</li>`).join('')}</ul>`:`<p class="film-people-names">${creditLinks(shown,block.key)}</p>`)+(folds?`<button type="button" class="film-link" data-cast-toggle aria-expanded="${open}">${open?'Свернуть':`Показать ещё ${people.length-CAST_VISIBLE}`}</button>`:'');
 return {state:blockState,html:`<div class="film-people" data-people-role="${block.key}" data-people-state="${blockState}"><h3>${people.length>1?block.plural:block.label}</h3>${list}${notes.map(note=>`<p class="film-missing">${note}</p>`).join('')}</div>`};
}
// Both blocks unread is one fact, so it is said once. The repeat asks the same detail read again; a page without that read has nothing to repeat.
function filmCredits(film){
 const blocks=PEOPLE_BLOCKS.map(block=>filmPeopleBlock(film,block)),shared=blocks.every(block=>block.state===blocks[0].state)?blocks[0].state:null;
 const body=shared==='loading'||shared==='unavailable'?`<p class="film-missing" data-people-state="${shared}">${shared==='loading'?'Загружаю сведения о людях…':'Сведения о людях недоступны'}</p>`:blocks.map(block=>block.html).join('');
 const retry=film.detailCredits?.state==='unavailable'?'<button type="button" class="history-action" data-people-retry>Повторить</button>':'';
 return `<section class="film-section" aria-labelledby="film-people-title"><h2 id="film-people-title" tabindex="-1">Люди</h2>${body}${retry}</section>`;
}
// Written only when it changed, so a repaint of the page neither reloads the portraits nor drops the focus.
const filmPeopleMarkup=new WeakMap();
function renderFilmPeople(film){
 const node=$('#film-screen-credits'),html=film?filmCredits(film):'';
 if(!node||filmPeopleMarkup.get(node)===html)return;
 const heading=document.activeElement?.id==='film-people-title';
 filmPeopleMarkup.set(node,html);node.innerHTML=html;
 if(heading)$('#film-people-title')?.focus?.({preventScroll:true});
}
function retryFilmRead(){const id=filmScreen||'';if(!ratingsLoaded)loadEnrichment();if(id&&acceptsTypedDetail(id))ensureTypedFilm(id,{refresh:true});else loadProgramme({quiet:true});}
function retryFilmPeople(){
 const id=String(filmScreen||'');
 if(!acceptsTypedDetail(id))return;
 ensureTypedFilm(id,{refresh:true});renderFilmShell();
 // The pressed button is gone while the read runs.
 $('#film-people-title')?.focus?.({preventScroll:true});
}
function knownFacetIds(values,labels){const seen=new Set(),out=[];for(const value of values||[]){if(typeof value!=='string'||!Object.hasOwn(labels,value)||seen.has(value))continue;seen.add(value);out.push(value);}return out;}
function filmFacetChip(kind,value,label,dimension){return `<button type="button" class="film-chip" data-facet-kind="${kind}" data-facet-value="${escapeHTML(value)}"${dimension?` data-facet-dimension="${escapeHTML(dimension)}"`:''}>${escapeHTML(label)}</button>`;}
function filmFingerprintFacts(film){const item=filmItem(film),fingerprint=item.fingerprint&&typeof item.fingerprint==='object'?item.fingerprint:null,mechanics=knownFacetIds(fingerprint?.plotMechanics,MECHANIC_LABELS),moods=knownFacetIds(fingerprint?.moodIds||item.moodIds,MOOD_LABELS),stored=fingerprint?.execution&&typeof fingerprint.execution==='object'?fingerprint.execution:{},execution=EXECUTION_FILTERS.flatMap(dimension=>{const value=stored[dimension.id];if(value==='unknown'||value==='not_applicable')return [];const label=EXECUTION_VALUES[dimension.id]?.[value];return label?[{id:dimension.id,name:dimension.label,value,label}]:[];});return {mechanics,moods,execution};}
function filmChips(film){const {mechanics,moods}=filmFingerprintFacts(film);return mechanics.map(id=>filmFacetChip('mechanics',id,MECHANIC_LABELS[id])).join('')+moods.map(id=>filmFacetChip('moods',id,moodLabel(id))).join('');}
// The level comes from the stored fingerprint value, never from the shown word. Pace has no order and stays text.
const EXECUTION_LEVELS={none:0,weak:1,low:1,medium:2,mixed:2,strong:3,high:3};
function executionScale(dimension,value){return dimension!=='pace'&&Object.hasOwn(EXECUTION_LEVELS,value)?scaleHtml(EXECUTION_LEVELS[value]):'';}
function filmFingerprint(film){const {mechanics,moods,execution}=filmFingerprintFacts(film),ordered=[...execution.filter(item=>item.id!=='pace'),...execution.filter(item=>item.id==='pace')];const body=ordered.length?`<div class="film-execution">${ordered.map(item=>`<button type="button" class="film-trait is-${item.id==='pace'?'text':'scale'}" data-facet-kind="execution" data-facet-value="${escapeHTML(item.value)}" data-facet-dimension="${escapeHTML(item.id)}"><span class="film-trait-name">${escapeHTML(item.name)}</span>${executionScale(item.id,item.value)}<span class="film-trait-value">${escapeHTML(item.label)}</span></button>`).join('')}</div>`:`<div class="film-empty-card"><p class="film-missing">${mechanics.length||moods.length?'Уровни характеристик не сохранены':fingerprintMissing(film)}</p></div>`;return `<section class="film-section film-fingerprint" aria-label="Характер фильма"><h2>Характер фильма</h2>${body}</section>`;}
function fingerprintMissing(film){if(!filmAnswered(film))return filmWaiting(film)?'Загружаем…':'Характеристики не загрузились';const read=film?.read?.predictions;if(!read||read.state==='present'||read.state==='absent')return 'Характеристики не сохранены';return read.state==='unavailable'?'Характеристики сейчас прочитать не удалось':'Характеристики неизвестны';}
function selectFacet(kind,value,dimension){if(kind==='mechanics'){if(!Object.hasOwn(MECHANIC_LABELS,value))return;state.mechanics.add(value);}else if(kind==='moods'){if(!Object.hasOwn(MOOD_LABELS,value))return;state.moods.add(value);}else if(kind==='execution'){if(!dimension||!Object.hasOwn(EXECUTION_VALUES,dimension)||!Object.hasOwn(EXECUTION_VALUES[dimension],value))return;state.execution[dimension].add(value);}else return;render();}
function showFacetValue(text){const value=String(text||'');return value?value.charAt(0).toLocaleUpperCase('ru')+value.slice(1):'';}
// The picks are Films of the whole catalog (`film:<id>`, found by the main page's search). Each column comes from that Film's own typed read,
// shared with its page; `filmComparePicks` keeps what the search answered, so a pick has its name before and without that read.
const filmComparePicks=new Map();
// Only the `absent` verdict proves that the catalog has no such Film.
const FILM_COMPARE_UNREAD={absent:'нет в каталоге',retired:'идентификатор выведен из каталога',conflict:'идентификатор неоднозначен',unverified:'идентификатор не подтверждён',cycle:'перенаправления зациклены'};
function filmCompareChosen(film){
 const current=typedFilmReads.get(filmScreen)?.body?.filmId;
 return filmCompareIds.filter(id=>id!==String(film.id)&&id!==String(filmScreen)&&id!==current&&!sameCanonicalFilm(film,typedFilmReads.get(id)?.body)).map(id=>{
  const known=typedFilmReads.get(id),pick=filmComparePicks.get(id)||{},found=known?.state==='found',pending=!known||known.state==='loading';
  const page=found?{...pageFromTyped(known.body,!!known.refreshing),...sectionFields(known.body)}:null;
  const title=page?.title||page?.original||pick.title||(pending?'Загружаем…':'Фильм без названия');
  return {id,page,title,year:page?.year??pick.year??null,original:page?.original||pick.original||'',gap:page?filmCompareGap(page):pending?'Загружаем…':FILM_COMPARE_UNREAD[known.state==='conflict'?known.body?.verdict:known.state]||'не загрузилось',failed:!pending&&['unavailable','error'].includes(known.state)};
 });
}
// Why a fact of a column is not there, when that is not proven absence: an unread or failed domain is never «нет данных».
function filmCompareGap(film){
 if(!film.read){
  if(film.catalogRoute)return filmTypedFailed()?'не загрузилось':'Загружаем…';
  return ratingsLoaded||Object.keys(enrichment.films||{}).length?null:enrichmentUnavailable?'не загрузилось':'Загружаем…';
 }
 const state=film.read.predictions.state;
 return state==='present'||state==='absent'?null:state==='unavailable'?'прочитать не удалось':'неизвестно';
}
// Two columns with one name and year are told apart by the original title.
function filmCompareHeadings(columns){
 const plain=column=>`${column.title}${column.year?` · ${column.year}`:''}`;
 return columns.map(column=>{const text=plain(column),twin=columns.some(other=>other!==column&&normalizeTitle(plain(other))===normalizeTitle(text));return twin&&column.original?`${text} · ${column.original}`:text;});
}
function filmCompare(film){
 const others=filmCompareChosen(film);
 if(!others.length)return '<p class="film-missing">Выбери до трёх фильмов из каталога. Это сравнение сохранённых характеристик, не подбор похожих.</p>';
 const own={entry:film,id:String(film.id),title:filmTitleView(film).text,year:film.year??null,original:film.original||'',item:filmItem(film),gap:filmCompareGap(film)};
 const columns=[own,...others.map(other=>({...other,item:other.page?filmItem(other.page):{}}))].map(column=>{const stored=column.item.fingerprint?.execution&&typeof column.item.fingerprint.execution==='object'?column.item.fingerprint.execution:{},prediction=column.item.prediction;return {...column,stored,forecast:prediction&&Number.isFinite(prediction.predictedRating)?`${Number(prediction.predictedRating).toFixed(1)}${Number.isFinite(prediction.probability4Plus)?` · ${Math.round(prediction.probability4Plus*100)}%`:''}${prediction.stale?' · ожидает пересчёта':''}`:''};});
 const missing=column=>`<td class="is-missing">${column.gap||'нет данных'}</td>`,gaps=columns.some(column=>column.gap);
 const rows=[...EXECUTION_FILTERS.filter(dimension=>dimension.id==='pace'),...EXECUTION_FILTERS.filter(dimension=>dimension.id!=='pace')].flatMap(dimension=>{const values=columns.map(column=>{const value=column.stored[dimension.id];return value!=='unknown'&&value!=='not_applicable'&&EXECUTION_VALUES[dimension.id][value]?value:null;});if(values.every(value=>value===null))return [];const cells=values.map((value,index)=>{if(value===null)return missing(columns[index]);const word=escapeHTML(EXECUTION_VALUES[dimension.id][value]),scale=executionScale(dimension.id,value);return `<td>${scale?`${scale}<span class="visually-hidden">${word}</span>`:word}</td>`;});return [`<tr><th scope="row">${escapeHTML(dimension.label)}</th>${cells.join('')}</tr>`];});
 const forecast=gaps||columns.some(column=>column.forecast)?`<tr><th scope="row">Прогноз</th>${columns.map(column=>column.forecast?`<td><strong class="film-compare-score">${escapeHTML(column.forecast)}</strong></td>`:missing(column)).join('')}</tr>`:'';
 if(!forecast&&!rows.length)return '<p class="film-missing">Сравнить нельзя: у этих фильмов нет сохранённых характеристик и прогнозов.</p>';
 const names=filmCompareHeadings(columns);
 const head=columns.map((column,index)=>`<th scope="col">${index?`<button type="button" class="film-compare-open" data-compare-open="${escapeHTML(column.id)}">${escapeHTML(names[index])}</button>${column.failed?`<button type="button" class="history-action" data-compare-retry="${escapeHTML(column.id)}">Повторить</button>`:''}`:escapeHTML(names[index])}</th>`).join('');
 const viewRetry=!film.read&&!film.catalogRoute&&own.gap&&enrichmentUnavailable?'<button type="button" class="history-action" data-score-retry>Повторить</button>':'';
 return `<div class="film-compare-scroll"><table class="film-compare-matrix"><thead><tr><th scope="col"><span class="visually-hidden">Характеристика</span></th>${head}</tr></thead><tbody>${forecast}${rows.join('')}</tbody></table></div>${viewRetry}`;
}
const FILM_COMPARE_MAX=3;
function renderFilmCompare(){
 const film=currentFilm();if(!film)return;
 for(const id of filmCompareIds)ensureTypedFilm(id);
 const chosen=filmCompareChosen(film),full=chosen.length>=FILM_COMPARE_MAX,input=$('#film-compare-input'),names=filmCompareHeadings(chosen);
 setFilmHtml('film-compare-chosen',chosen.map((item,index)=>`<li><button type="button" class="film-chip" data-compare-remove="${escapeHTML(item.id)}" aria-label="Убрать из сравнения: ${escapeHTML(names[index])}">${escapeHTML(names[index])} ×</button></li>`).join(''));
 if(input){input.disabled=full;input.placeholder=full?'Выбрано три фильма':'Название другого фильма';}
 setFilmHtml('film-compare-result',filmCompare(film));
 // The dialog is as wide as its table needs: CSS derives both from the number of film columns.
 $('#film-compare')?.style?.setProperty?.('--films',String(chosen.length+1));
}
// The pressed button goes away once the read succeeds: focus moves to the column's title button, which a repaint keeps.
function retryComparedFilm(id){
 ensureTypedFilm(id,{refresh:true});renderFilmCompare();
 const input=$('#film-compare-input'),target=$(`#film-compare-result [data-compare-open="${String(id).replace(/["\\]/g,'\\$&')}"]`)||(input&&!input.disabled?input:$('#film-compare-close'));
 target?.focus?.({preventScroll:true});
}
function openFilmCompare(){const dialog=$('#film-compare'),film=currentFilm();if(!dialog||!film)return;
 // A film page holds the view back for a moment; comparing needs it now.
 if(!ratingsLoaded){if(deferredLoads)runDeferredLoads();else loadEnrichment();}
 renderFilmCompare();if(!dialog.open){filmCompareReturns=true;dialog.showModal?.();}const input=$('#film-compare-input');if(input&&!input.disabled)input.focus?.();else $('#film-compare-close')?.focus?.();}
let filmCompareReturns=false;
// `user` is a close the owner asked for; a close by navigation leaves the focus where the new page put it.
function closeFilmCompare(user=false){const dialog=$('#film-compare');if(dialog?.open){filmCompareReturns=user===true;dialog.close?.();}}
function removeComparedFilm(id){filmCompareIds=filmCompareIds.filter(item=>item!==String(id));renderFilmCompare();const input=$('#film-compare-input');input?.focus?.();}

// AIR-436: the film page «Показы» block. State and per-show phases come only from the shared lifecycle (ADR 0114): `filmAvail` for the film and
// `FilmAvailability.showPhase` for each show, both with the film runtime. The block lists the shows the programme window still holds (`availableShows`), one row
// each: on air first, then what is ahead, then the archive. It claims no archive from `start <= now` alone, and the «до» of an archive is the 72 h counted from
// the show START; an expected archive time is a schedule-based calculation, never a provider check.
const FILM_SHOW_CAP=5;
const FILM_SHOW_ORDER={on_air:0,unknown:1,future:2,archive:3};
function filmShowInfo(film,show,now){const lib=availabilityLib();return lib?lib.showPhase({start:show.start,end:show.end},now,{runtimeMinutes:film?.runtime}):null;}
function filmShowDay(time,now){const day=value=>madridStamp(value,{year:'numeric',month:'2-digit',day:'2-digit'});if(day(time)===day(now))return 'сегодня';if(day(time)===day(now+24*3600000))return 'завтра';return madridStamp(time,{day:'numeric',month:'short'});}
function filmShowRow(show,info,now,avail){
 const phase=info?.phase||'',hm={hour:'2-digit',minute:'2-digit'};
 let note='';
 if(phase==='on_air')note=`в эфире${info.end!==null?` до ${madridStamp(info.end,hm)}`:''}`;
 else if(phase==='unknown')note='окончание неизвестно';
 else if(phase==='future')note=avail?.state==='available'?'повтор':'впереди';
 else if(phase==='archive'){const until=show.start+72*3600000,day=filmShowDay(until,now);note=day==='сегодня'?`архив, сегодня до ${madridStamp(until,hm)}`:`архив до ${madridStamp(until)}`;if(until===avail?.archiveUntil&&until>now&&until-now<8*3600000)note+=' '+lastChanceMark(until);}
 return `<div class="show-row${phase?` is-${phase.replace('_','-')}`:''}"${phase?` data-phase="${phase}"`:''}><span class="show-day">${phase==='on_air'?'сейчас':filmShowDay(show.start,now)}</span><time class="show-time" datetime="${new Date(show.start).toISOString()}">${madridStamp(show.start,hm)}</time>${filmChannelLink(show)}<span class="show-phase">${note}</span></div>`;
}
// «Не тот фильм» opens the Лимб with the records that put these showings here; a showing matched by its title alone has none, and then there is no button.
function filmWrongMatch(film){
 const records=film?.read?.availability?.records||[];
 if(!records.length)return '';
 const query=new URLSearchParams([['film',String(film.filmId||film.id)],['from',location.pathname],...records.map(key=>['record',key])]);
 return `<a class="film-wrong" href="/admin/limb?${escapeHTML(query.toString())}">Не тот фильм</a>`;
}
// AIR-1273: why the Film is a «rare guest», from the stored facts only. Counts are of KNOWN airing days, never a claim that it was not broadcast; a cut count is «не меньше».
function rarityDay(day){const at=Date.parse(`${day}T12:00:00Z`);return Number.isFinite(at)?new Intl.DateTimeFormat('ru',{timeZone:'UTC',day:'numeric',month:'long',year:'numeric'}).format(new Date(at)).replace(/\s*г\.$/,''):String(day);}
// «Редкий гость» on the Film page: the tag sits beside the «Показы» heading, the figures below it.
function filmRarityNote(film){
 if(!isRare(film))return '';
 const {window:span,lastAiringDay,episode}=film.rarity,facts=[];
 // The year is named only when it differs from that of the latest known day.
 const day=value=>{const text=rarityDay(value),year=String(value).slice(0,4);return lastAiringDay&&lastAiringDay.startsWith(year)?text.replace(` ${year}`,''):text;};
 if(span){
  const count=span.airingDays;
  facts.push([`За ${span.days} дней`,`${span.airingDaysExact?'':'не меньше '}${count} <small>${pluralRu(count,'день','дня','дней')} показа</small>`]);
 }
 if(episode?.firstKnown)facts.push(['Прошлый раз','<small>не было: первое известное появление</small>']);
 else if(episode?.previousAiringDay)facts.push(['Прошлый раз',escapeHTML(day(episode.previousAiringDay))]);
 return facts.length?`<dl class="film-rarity-facts">${facts.map(([name,value])=>`<div><dt>${name}</dt><dd>${value}</dd></div>`).join('')}</dl>`:'';
}
function filmAvailability(film){
 const read=film?.read?.availability,section=body=>`<section class="film-section film-availability" aria-label="Показы"><div class="film-shows-head"><div class="film-shows-title"><h2>Показы</h2>${rareMark(film)}</div>${filmWrongMatch(film)}</div>${filmRarityNote(film)}${body}</section>`;
 if(film?.showsUnknown)return section(`<p class="film-missing">${read?.state==='unavailable'?'Показы сейчас прочитать не удалось':'Показы неизвестны: неполное расписание не значит, что показов нет'}</p>`);
 const cut=read?.state==='partial'?`<p class="film-hint">${read.reason==='shows_limit'?'Показана только часть показов':'Список показов может быть неполным'}</p>`:'';
 const now=viewingClock(),shows=availableShows(film,now),avail=filmAvail(film,now,shows);
 // A cut list with nothing in it proves nothing.
 if(!shows.length)return section(cut||'<p class="film-missing">Показов в программе нет.</p>');
 const items=shows.map(show=>({show,info:filmShowInfo(film,show,now)}));
 items.sort((a,b)=>(FILM_SHOW_ORDER[a.info?.phase]??4)-(FILM_SHOW_ORDER[b.info?.phase]??4)||a.show.start-b.show.start);
 const rows=items.map(item=>filmShowRow(item.show,item.info,now,avail)),rest=rows.slice(FILM_SHOW_CAP);
 const soon=avail?.state==='soon'?`<p class="film-hint">${escapeHTML(showFacetValue(soonTail(avail)))}. Расчёт по расписанию: наличие записи у провайдера не проверяется.</p>`:'';
 return section(`${cut}<div class="film-show-list"${avail?` data-availability="${avail.state}"`:''}>${rows.slice(0,FILM_SHOW_CAP).join('')}${rest.length?`<details class="more"><summary>Ещё ${rest.length} ${showWord(rest.length)}</summary>${rest.join('')}</details>`:''}</div>${soon}`);
}
function refreshFilmAvailability(){const node=$('#film-screen-availability'),film=typeof currentFilm==='function'?currentFilm():null;if(node&&film)setFilmHtml('film-screen-availability',filmAvailability(film));}
// Film timeline: predictions, rating observations and Diary viewings of one film, read on demand from the read-only
// GET /api/enrichment/history (contract: docs/reference/api/film-history.md). The rest of the page renders without it,
// and a failure stays inside this section. Shown newest first; nothing is filled or invented here, and only a proven pair shares a line.
const FILM_HISTORY_PAGE=100,FILM_HISTORY_MAX_PAGES=20,FILM_HISTORY_RESTARTS=2,FILM_HISTORY_VISIBLE=8;
let filmHistory={filmId:null,status:'idle',events:[],data:null,error:null,truncated:false,token:0};
const HISTORY_SOURCES={owner:'вручную',letterboxd_export:'экспорт Letterboxd',letterboxd_films_list:'список фильмов Letterboxd',letterboxd_film_page:'страница фильма Letterboxd',letterboxd_member_film:'страница фильма Letterboxd',letterboxd_public_films:'список фильмов Letterboxd',letterboxd_diary:'Diary Letterboxd'};
function viewingWord(n){return n%10===1&&n%100!==11?'просмотр':n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?'просмотра':'просмотров';}
const historyRating=value=>Number.isFinite(value)?Number(value).toFixed(1):'без оценки';
// An instant in Madrid time; a Diary calendar day as written, never shifted by a time zone.
function historyInstant(value){const ms=Date.parse(value);return Number.isFinite(ms)?`<time datetime="${escapeHTML(new Date(ms).toISOString())}">${escapeHTML(madridStamp(ms,{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))}</time>`:'';}
function historyDay(value){const day=typeof value==='string'&&/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);if(!day)return '';return `<time datetime="${escapeHTML(value)}">${escapeHTML(new Intl.DateTimeFormat('ru',{timeZone:'UTC',day:'numeric',month:'short',year:'numeric'}).format(new Date(Date.UTC(+day[1],day[2]-1,+day[3]))))}</time>`;}
// A Diary rating observation is dated at the entry's watched date (midnight UTC): shown as that day, not as a time.
const historyObserved=(value,source)=>source==='letterboxd_diary'&&typeof value==='string'?historyDay(value.slice(0,10)):historyInstant(value);
const historySource=value=>value==null?'источник неизвестен':escapeHTML(HISTORY_SOURCES[value]||value);
const historyNumber=value=>`<strong class="history-number">${historyRating(value)}</strong>`;
// Stored labels that differ only by case, ё/е or the word form are one mood; the first spelling is shown.
function distinctMoods(labels){const seen=new Map();for(const label of labels){const key=String(label).toLowerCase().replaceAll('ё','е').split(/\s+/).map(word=>{const stem=word.replace(/(?:ость|ый|ий|ой|ая|яя|ое|ее|ые|ие)$/,'').replace(/нн$/,'н');return stem.length<3?word:stem;}).join(' ');if(!seen.has(key))seen.set(key,label);}return [...seen.values()];}
// Of the lineage only the taste model version is shown. The rationale is folded: a line per event, the reasons on demand.
function historyPredictionEvent(event){
 const chance=Number.isFinite(event.probability4Plus)?`шанс 4.0+ ${Math.round(event.probability4Plus*100)}%`:'',confidence=confidenceText(event.confidence);
 const signals=(Array.isArray(event.matchSignals)?event.matchSignals:[]).filter(item=>typeof item==='string'&&item.trim());
 const risk=typeof event.mainRisk==='string'?event.mainRisk.trim():'';
 const moods=distinctMoods((Array.isArray(event.moodLabels)?event.moodLabels:[]).map(item=>MOOD_LABELS[item]||item));
 const facts=[chance,confidence?`уверенность ${escapeHTML(confidence)}`:'',event.tasteProfileVersion!=null?`модель v${escapeHTML(String(event.tasteProfileVersion))}`:''].filter(Boolean);
 const why=signals.map(item=>filmWhyItem('plus','Совпадает со вкусом',item.trim())).join('')+(risk?filmWhyItem('minus','Основной риск',risk):'')+(moods.length?`<p class="history-meta">Настроение: ${moods.map(escapeHTML).join(', ')}</p>`:'');
 return `<p class="history-headline">Прогноз <strong class="history-number">${Number.isFinite(event.predictedRating)?Number(event.predictedRating).toFixed(1):'—'}</strong>${facts.map(fact=>` <span class="history-fact">· ${fact}</span>`).join('')}</p>`
  +(why?`<details class="history-why"><summary>Почему так</summary><div class="film-why">${why}</div></details>`:'');
}
const historyRatingMeta=event=>`<p class="history-meta">${historySource(event.source)}${event.observedAt?` · ${event.source==='letterboxd_diary'?'дата просмотра':'замечена'} ${historyObserved(event.observedAt,event.source)}`:''}</p>`;
const historyWas=event=>event.kind==='changed'&&event.previous?` <span class="history-fact">было ${historyRating(event.previous.value)}</span>`:event.kind==='first_observed'?' <span class="history-fact">впервые замечена</span>':'';
function historyRatingEvent(event){
 if(event.kind==='rolled_back')return `<p class="history-headline">Наблюдение оценки отменено${event.restored?` <span class="history-fact">· восстановлена ${historyRating(event.restored.value)} (${historySource(event.restored.source)})</span>`:''}</p>`;
 return `<p class="history-headline">Оценка ${historyNumber(event.value)}${historyWas(event)}</p>${historyRatingMeta(event)}`;
}
// A legacy log entry is what one check saw before and after, not proof of a change: an arrow only for two different values,
// and a missing value is "not found at that check", never "removed" or "not watched".
function historyLegacyEvent(event){
 const before=Number.isFinite(event.before)?event.before:null,after=Number.isFinite(event.after)?event.after:null;
 const head=before===null&&after===null?'При проверке оценка не зафиксирована'
  :before===null?`Зафиксирована оценка ${historyRating(after)} (ранее данных не было)`
  :after===null?`При проверке оценка не обнаружена (ранее ${historyRating(before)})`
  :before===after?`Повторно зафиксирована оценка ${historyRating(after)}`
  :`Оценка ${historyRating(before)} → ${historyRating(after)}`;
 return `<p class="history-headline">${head}</p><p class="history-meta">старый журнал наблюдений · ${historySource(event.source)}</p>`;
}
// `rating` is the observation this very entry produced (historyRows): then the viewing and the rating are one line.
function historyDiaryEvent(event,rating){
 const count=Number.isInteger(event.viewings)?event.viewings:null,lower=event.viewingsCertain!==true;
 const title=count>1?`${count}${lower?'+':''} ${viewingWord(count)} за день`:event.rewatch===true?'Пересмотр':'Просмотр';
 const several=count>1&&Array.isArray(event.ratingsAtEntry);
 const ratings=several?` <span class="history-fact">· оценки в записях: ${event.ratingsAtEntry.map(historyRating).join(', ')}</span>`:rating?` <span class="history-fact">· моя оценка</span> ${historyNumber(rating.value)}${historyWas(rating)}`:` <span class="history-fact">· оценка в записи</span> ${historyNumber(event.ratingAtEntry)}`;
 const rewatch=count>1&&Number.isInteger(event.rewatchRows)?`пересмотров ${event.rewatchRows}${event.rewatchUnknownRows?`, без отметки ${event.rewatchUnknownRows}`:''}`:event.rewatch==='unknown'?'пересмотр: неизвестно':event.rewatch===false?'не пересмотр':'';
 const changes=(Array.isArray(event.changes)?event.changes:[]).filter(change=>change.field==='ratingAtEntry'||change.field==='rewatch'||change.field==='viewings');
 const changeValue=(field,value)=>field==='ratingAtEntry'?historyRating(value):field==='rewatch'?(value===true?'да':value===false?'нет':'неизвестно'):escapeHTML(String(value));
 const changeText=changes.map(change=>`${change.field==='ratingAtEntry'?'оценка':change.field==='rewatch'?'пересмотр':'просмотры'}: ${changeValue(change.field,change.from)} → ${changeValue(change.field,change.to)}${change.observedAt?` (${historyInstant(change.observedAt)})`:''}`);
 return `<p class="history-headline">${title}${lower&&count===1?' <span class="history-warn">· возможно, больше</span>':''}${ratings}</p>`
  +`<p class="history-meta">Diary Letterboxd${rewatch?` · ${escapeHTML(rewatch)}`:''}</p>`
  +(changeText.length?`<p class="history-meta">Изменения записи: ${changeText.join('; ')}</p>`:'');
}
// Colour, shape and an accessible name tell the types apart.
const HISTORY_TYPES={prediction:['Прогноз','◎'],rating:['Оценка','★'],legacy_rating:['Оценка','☆'],diary_viewing:['Просмотр из Diary','▶']};
// A date column: day and month, the year under it. The time of an instant is its title.
function historyWhen(event){
 const day=event.atPrecision==='day',ms=day?Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(event.at)?event.at+'T12:00:00Z':''):Date.parse(event.at);
 if(!Number.isFinite(ms))return `<span class="history-unknown">${day?'дата неизвестна':'время неизвестно'}</span>`;
 const full=day?'':madridStamp(ms,{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
 return `<time datetime="${escapeHTML(day?event.at:new Date(ms).toISOString())}"${full?` title="${escapeHTML(full)}"`:''}>${escapeHTML(madridStamp(ms,{day:'numeric',month:'short'}))} <small>${escapeHTML(madridStamp(ms,{year:'numeric'}).replace(/[^\d]/g,''))}</small></time>`;
}
function historyEventHTML({event,rating},marks){
 const mark=marks.get(event.identity)||(rating&&marks.get(rating.identity));
 // The mark sits under the date, so it never breaks the event's own text.
 const flag=mark?` <span class="${mark.current?'history-current':'history-flag'}">${mark.text}</span>`:'';
 const body=event.type==='prediction'?historyPredictionEvent(event):event.type==='rating'?historyRatingEvent(event):event.type==='legacy_rating'?historyLegacyEvent(event):event.type==='diary_viewing'?historyDiaryEvent(event,rating):'';
 if(!body)return '';
 const [name,sign]=HISTORY_TYPES[event.type];
 return `<li class="history-event history-${escapeHTML(event.type)}${mark?.current?' is-current':''}"><div class="history-when">${historyWhen(event)}${flag}</div><div class="history-rail"><span class="history-icon" role="img" aria-label="${name}" title="${name}">${sign}</span></div><div class="history-body">${body}</div></li>`;
}
// A viewing and a rating observation are one line only when the stored data proves it: the observation names this Diary entry
// (`diary:<entry key>`) and carries its one rating on its watched day. Anything else stays two lines.
function historyRows(events){
 const merged=new Map();
 for(const viewing of events){
  if(viewing.type!=='diary_viewing'||viewing.viewings>1||typeof viewing.sourceKey!=='string'||!viewing.watchedDate)continue;
  const own=events.filter(event=>event.type==='rating'&&event.kind!=='rolled_back'&&event.source==='letterboxd_diary'&&event.sourceRef==='diary:'+viewing.sourceKey&&event.value!==null&&event.value===viewing.ratingAtEntry&&String(event.observedAt).slice(0,10)===viewing.watchedDate);
  if(own.length===1)merged.set(viewing,own[0]);
 }
 const taken=new Set(merged.values());
 return events.filter(event=>!taken.has(event)).map(event=>({event,rating:merged.get(event)||null}));
}
// Which events are the current ones. Two current values that differ are both marked and neither wins.
function historyTyped(field){return !!field&&typeof field.status==='string'&&Array.isArray(field.values);}
const historyDistinct=field=>new Set(field.values.map(item=>JSON.stringify(item.value))).size;
function historyCurrentMarks(events,current){
 const marks=new Map(),notes=[];
 const read={prediction:item=>{const rating=item.value?.predictedRating,chance=item.value?.probability4Plus,confidence=confidenceText(item.value?.confidence);return [Number.isFinite(rating)?Number(rating).toFixed(1):'',Number.isFinite(chance)?`шанс ${Math.round(chance*100)}%`:'',confidence?`уверенность ${confidence}`:''].filter(Boolean).join(' ');},rating:item=>historyRating(item.value)};
 const mark=(field,kind,found,plural)=>{
  const distinct=historyDistinct(field),conflict=field.status==='conflict';
  const text=conflict?(distinct===2?'два действующих':`действующих: ${distinct}`):field.status==='present'&&distinct===1?'сейчас':field.status==='partial'?'не полностью подтверждён':'';
  if(!text)return;
  for(const [event] of found)marks.set(event.identity,{text,current:field.status!=='partial'});
  // A value with no event of its own would otherwise be lost, so the values are listed.
  if(conflict&&new Set(found.map(([,key])=>key)).size<field.values.length)notes.push(`${plural} расходятся: ${field.values.map(read[kind]).filter(Boolean).map(escapeHTML).join(' · ')}`);
 };
 const prediction=current?.prediction;
 if(historyTyped(prediction)){
  const holders=prediction.values.map(item=>item.storageId);
  mark(prediction,'prediction',events.filter(event=>event.type==='prediction'&&event.position==='current'&&holders.includes(event.storageId)).map(event=>[event,event.storageId]),'Действующие прогнозы');
 }else{const found=events.find(event=>event.type==='prediction'&&event.position==='current');if(found)marks.set(found.identity,{text:'сейчас',current:true});}
 const rating=current?.rating,applied=id=>events.filter(event=>event.type==='rating'&&event.kind!=='rolled_back'&&event.observationId===id).at(-1);
 if(historyTyped(rating)){
  const observations=rating.values.map(item=>item.provenance?.observationId);
  mark(rating,'rating',observations.flatMap(id=>id&&applied(id)?[[applied(id),id]]:[]),'Действующие оценки');
 }else if(rating?.observationId){const found=applied(rating.observationId);if(found)marks.set(found.identity,{text:'сейчас',current:true});}
 return {marks,notes};
}
// The open marker returns {contract,identity,history}. A section without events and a page is a typed refusal, not an empty chronology.
// Before open the route still returns the legacy page. Both become the fields this section renders.
function historyPayload(page){
 if(!page||typeof page!=='object')return null;
 if(page.history&&typeof page.history==='object'){
  const history=page.history,diary=(history.sources?.diaryHistory||[])[0]||null;
  const snapshot={sources:{diary:{status:diary,link:null}}},parts={personal:history.personal||null,predictions:history.predictions||null};
  if(!Array.isArray(history.events)||!history.page)return {events:[],page:null,current:history.current||{},notes:Array.isArray(history.notes)?history.notes:[],partial:true,degraded:true,reason:history.reason||history.status||'unavailable',snapshot,...parts,identity:page.identity||null};
  return {events:history.events,page:history.page,current:history.current||{},notes:Array.isArray(history.notes)?history.notes:[],partial:history.status!=='present'||!!history.partial,degraded:false,reason:history.reason||null,snapshot,...parts,identity:page.identity||null};
 }
 if(Array.isArray(page.events)&&page.page)return {...page,reason:null,degraded:false};
 return null;
}
// The Personal part (ratings, legacy log, Diary) and the Predictions part are read independently; a part the route withdrew carries a status other than `read` and its reason.
const historyWithdrawn=part=>!!part&&typeof part==='object'&&part.status!=='read';
const HISTORY_FAILURES=new Set(['source_unreadable','history_source_unavailable','history_source_over_cap','over_cap','history_too_large','budget_exceeded','generation_moved']);
// A part that was not read is a load failure worth another try. A film with no authorized lid has nothing to retry: a line says it is unknown.
function historyFailedText(data){
 const failed=part=>historyWithdrawn(part)&&part.reason!=='no_authorized_alias';
 const personal=failed(data.personal),predictions=failed(data.predictions);
 if(personal||predictions)return personal&&predictions?'Не удалось загрузить историю.':personal?'Не удалось загрузить оценки и просмотры.':'Не удалось загрузить прогнозы.';
 if(['unreadable','invalid'].includes(data.snapshot?.sources?.diary?.status))return 'Не удалось загрузить просмотры.';
 return HISTORY_FAILURES.has(data.reason)?'Часть истории не загрузилась.':'';
}
// What the chronology alone cannot say: a part that cannot be read for this film, or why no Diary viewing is in it.
function historyGapNotes(data,events){
 const notes=[];
 if(historyWithdrawn(data.predictions)&&data.predictions.reason==='no_authorized_alias')notes.push('Прогнозы неизвестны');
 if(historyWithdrawn(data.personal)){if(data.personal.reason==='no_authorized_alias')notes.push('Оценки и просмотры неизвестны');return notes;}
 const source=data.snapshot?.sources?.diary;
 if(data.current?.diary||events.some(event=>event.type==='diary_viewing'))return notes;
 if(source?.status==='missing')notes.push('История Diary не сохранена');
 else if(source?.link?.status==='ambiguous')notes.push('Просмотры из Diary не показаны: идентификаторы расходятся');
 else if(source?.link?.status==='unlinked')notes.push('Diary не привязан к фильму');
 return notes;
}
// A current rating older than the rating history has no event of its own. It is still shown, last and without a date:
// `observedAt` is the last time the value was seen, not the day it was set.
// When the newest rated viewing carries the current value, that viewing is marked as current instead of the undated row.
function historyUndatedRatings(data,events,marks){
 if(!data.notes?.includes('rating_history_starts_after_current_value')||events.some(event=>event.type==='rating'))return [];
 const rating=data.current?.rating;
 if(!rating)return [];
 const typed=historyTyped(rating),values=[...new Set((typed?rating.values:[rating]).map(item=>item.value).filter(value=>value!==null&&value!==undefined&&!events.some(event=>event.type==='legacy_rating'&&event.after===value)))];
 const text=!typed||rating.status==='present'&&values.length===1?'сейчас':rating.status==='conflict'?(values.length===2?'два действующих':`действующих: ${values.length}`):rating.status==='partial'?'не полностью подтверждён':'';
 // Every rated entry of the newest rated day has to carry the value: the order within one day is unknown.
 const rated=events.filter(event=>event.type==='diary_viewing'&&event.at&&[event.ratingAtEntry,...(event.ratingsAtEntry||[])].some(Number.isFinite));
 const day=rated.map(event=>String(event.at).slice(0,10)).sort().at(-1),newest=rated.filter(event=>String(event.at).slice(0,10)===day);
 const moved=text==='сейчас'&&newest.length>0&&newest.every(event=>event.ratingAtEntry===values[0]);
 if(moved)marks.set(newest.at(-1).identity,{text,current:true});
 const current=rating.status!=='partial',flag=text&&!moved?` <span class="${current?'history-current':'history-flag'}">${text}</span>`:'';
 return values.map(value=>`<li class="history-event history-rating${flag&&current?' is-current':''}"><div class="history-when">${historyWhen({at:null,atPrecision:'day'})}${flag}</div><div class="history-rail"><span class="history-icon" role="img" aria-label="Оценка" title="Оценка">★</span></div><div class="history-body"><p>Оценка <b class="history-number">${escapeHTML(historyRating(value))}</b></p><p class="history-meta">поставлена до начала истории оценок</p></div></li>`);
}
// Newest first; the older events are folded under the list.
function filmHistoryBody(){
 const {events,data}=filmHistory,{marks,notes}=historyCurrentMarks(events,data.current||{});
 // Newest first; events without a time are not the newest, so they stay at the end.
 const rows=historyRows(events),ordered=[...rows.filter(row=>row.event.at).reverse(),...rows.filter(row=>!row.event.at)];
 // Built before the dated rows: it may move the current mark to one of them.
 const undated=historyUndatedRatings(data,events,marks);
 const items=[...ordered.map(row=>historyEventHTML(row,marks)).filter(Boolean),...undated],hidden=Math.max(0,items.length-FILM_HISTORY_VISIBLE);
 const failed=historyFailedText(data),gaps=[...notes,...historyGapNotes(data,events)];
 const list=!items.length?(data.partial?(failed||gaps.length?'':'<p class="film-missing">Сведения об истории неизвестны</p>'):'<p class="film-missing">Событий в истории нет</p>')
  :`<ol class="history-list">${items.slice(0,FILM_HISTORY_VISIBLE).join('')}</ol>${hidden?`<details class="history-earlier"><summary>Ранние события · ${hidden}</summary><ol class="history-list">${items.slice(FILM_HISTORY_VISIBLE).join('')}</ol></details>`:''}`;
 return (failed?`<p class="history-warn" role="alert">${failed}</p><button type="button" class="history-action" data-history-action="open">Повторить</button>`:'')
  +(filmHistory.truncated||items.length&&data.reason==='coverage_incomplete'?'<p class="history-warn" role="status">Показаны не все записи</p>':'')
  +gaps.map(note=>`<p class="film-missing">${note}</p>`).join('')
  +list;
}
function historyFilmIdValid(id){
 const value=String(id??'');
 if(/^film:[\x21-\x7e]{1,200}$/.test(value))return true;
 return /^[a-zA-Z0-9_-]{1,80}$/.test(value);
}
function filmHistorySection(film){
 const id=String(film.id),valid=historyFilmIdValid(id),mine=filmHistory.filmId===id;
 const head='<h2 tabindex="-1">История</h2>';
 if(!valid)return `<section class="film-section film-history" aria-label="История">${head}<p class="film-missing">История недоступна для этого идентификатора</p></section>`;
 if(!mine||filmHistory.status==='idle')return '<button type="button" class="film-link" data-history-action="open">История прогноза и просмотров</button>';
 if(filmHistory.status==='loading')return `<section class="film-section film-history" aria-label="История" aria-busy="true">${head}<p class="film-missing" role="status">Загружаем историю…</p></section>`;
 if(filmHistory.status==='error')return `<section class="film-section film-history" aria-label="История">${head}<p class="film-missing" role="alert">${filmHistory.error===400||filmHistory.error===404?'История для этого фильма недоступна.':'Не удалось загрузить историю.'}</p><button type="button" class="history-action" data-history-action="open">Повторить</button></section>`;
 return `<section class="film-section film-history" aria-label="История">${head}${filmHistoryBody()}<button type="button" class="history-action" data-history-action="close">Скрыть историю</button></section>`;
}
function renderFilmHistory(){const film=currentFilm();if(film)setFilmHtml('film-screen-history',filmHistorySection(film));}
// Reads every page of one consistent version: a 409 (the history changed between pages) restarts from the first page
// and never mixes two versions. Events are kept once per identity. A newer request or another film discards this one.
async function loadFilmHistory(filmId){
 const token=++filmHistory.token;
 filmHistory={...filmHistory,filmId,status:'loading',events:[],data:null,error:null,truncated:false};renderFilmHistory();
 try{
  for(let restarts=0;;restarts++){
   const seen=new Map();let cursor=null,data=null,pages=0,changed=false;
   do{
    const response=await fetch('/api/enrichment/history?filmId='+encodeURIComponent(filmId)+'&limit='+FILM_HISTORY_PAGE+(cursor?'&cursor='+encodeURIComponent(cursor):''));
    if(token!==filmHistory.token)return;
    const raw=response.ok||response.status===400||response.status===409?await response.json().catch(()=>null):null;
    // Only a cursor that no longer matches restarts the session. A 503 identity or section fence, and any other 409, stop.
    if(response.status===409&&cursor&&raw?.error==='history_changed'){changed=true;break;}
    if(response.status===400&&cursor&&raw?.error==='invalid_request'){changed=true;break;}
    if(!response.ok)throw {status:response.status,error:raw?.error||null};
    const page=historyPayload(raw);
    if(token!==filmHistory.token)return;
    if(!page)throw {status:null};
    if(page.degraded)throw {status:'degraded',reason:page.reason};
    data=data?{...data,notes:page.notes,personal:page.personal||data.personal,predictions:page.predictions||data.predictions,partial:data.partial||page.partial,reason:page.reason||data.reason}:page;
    for(const event of page.events)if(event&&typeof event.identity==='string'&&!seen.has(event.identity))seen.set(event.identity,event);
    cursor=page.page.nextCursor||null;pages++;
   }while(cursor&&pages<FILM_HISTORY_MAX_PAGES);
   if(changed){if(restarts>=FILM_HISTORY_RESTARTS)throw {status:'history_changed'};continue;}
   filmHistory={...filmHistory,status:'ready',events:[...seen.values()],data,truncated:!!cursor};
   break;
  }
 }catch(error){if(token!==filmHistory.token)return;const code=error?.status==='history_changed'?'history_changed':error?.status==='degraded'?'degraded':error?.status??null;filmHistory={...filmHistory,status:'error',events:[],data:null,error:code};}
 renderFilmHistory();
 // The pressed button is gone: keep keyboard focus in the section, on its heading.
 if(String(currentFilm()?.id??'')===String(filmId))$('#film-screen-history h2')?.focus?.({preventScroll:true});
}
function filmHistoryAction(action){
 if(!filmScreen)return;
 if(action==='open'){const film=currentFilm();return film?loadFilmHistory(String(film.id)):undefined;}
 if(action==='close'){filmHistory={...filmHistory,token:filmHistory.token+1,status:'idle',events:[],data:null};renderFilmHistory();$('#film-screen-history [data-history-action]')?.focus?.({preventScroll:true});}
}
// The film page poster with the shared «Скоро» badge over all of the film's shows; also refreshed on its own when the clock moves a film out of `soon`.
function filmPosterHTML(film){return (film.poster?`<img class="film-page-poster" src="${escapeHTML(film.poster)}" alt="Постер ${escapeHTML(film.original||film.title||'')}" width="220" height="330" referrerpolicy="no-referrer">`:`<div class="film-page-poster no-poster" aria-label="Постер недоступен">${escapeHTML(film.year||'Кино')}</div>`)+soonBadge(film);}
function refreshFilmPoster(){const poster=$('#film-poster'),film=typeof currentFilm==='function'?currentFilm():null;if(poster&&film)setFilmHtml('film-poster',filmPosterHTML(film));}
function fillFilmPage(film){
 const poster=$('#film-poster'),original=$('#film-screen-original'),meta=$('#film-screen-meta'),genres=$('#film-screen-genres'),actions=$('#film-screen-actions'),links=$('#film-screen-compare-link');
 if(!film){
  for(const id of ['film-poster','film-screen-original','film-screen-meta','film-screen-genres','film-screen-chips','film-screen-actions','film-screen-score','film-screen-history','film-screen-synopsis','film-screen-fingerprint','film-compare-chosen','film-compare-result','film-screen-availability','film-similar-cards','film-screen-lists'])setFilmHtml(id,'');
  renderFilmPeople(null);const similar=$('#film-similar');if(similar)similar.hidden=true;similarMarkup='';if(links)links.hidden=true;closeFilmCompare();
  const none=$('#film-screen-other');if(none)none.textContent='';
  if(original)original.textContent='';if(meta)meta.textContent='';if(genres)genres.textContent='';fillFilmCountries(null);return;
 }
 setFilmHtml('film-poster',filmPosterHTML(film));
 if(original)original.textContent=film.original&&film.original!==filmTitleView(film).text?film.original:'';
 const other=$('#film-screen-other'),variants=(film.otherTitles||[]).filter(value=>value!==filmTitleView(film).text&&value!==film.original);
 if(other)other.textContent=variants.length?`Другие названия: ${variants.join(' · ')}`:'';
 const bits=[];if(film.year)bits.push(String(film.year));if(Number(film.runtime)>0)bits.push(`${Math.round(Number(film.runtime))} мин`);if(meta)meta.textContent=bits.join(' · ');
 if(genres)genres.textContent=(film.genres||[]).filter(Boolean).join(' · ');
 fillFilmCountries(film);
 const catalogRoute=!!film.catalogRoute;if(links)links.hidden=false;
 setFilmHtml('film-screen-actions',filmActions(film));
 if(typeof FilmLists!=='undefined'){FilmLists.ensure(filmPermalinkId(film),{title:filmTitleView(film).text,original:film.original,year:film.year});setFilmHtml('film-screen-lists',FilmLists.line(filmPermalinkId(film)));}
 setFilmHtml('film-screen-chips',filmChips(film));setFilmHtml('film-screen-score',filmScore(film));setFilmHtml('film-screen-history',filmHistorySection(film));setFilmHtml('film-screen-synopsis',catalogRoute&&!film.typedDetail&&!film.read?'':filmSynopsis(film));renderFilmPeople(film);setFilmHtml('film-screen-fingerprint',filmFingerprint(film));
 if($('#film-compare')?.open)renderFilmCompare();
 setFilmHtml('film-screen-availability',filmAvailability(film));renderSimilar();
}
// The programme filter knows only the people of the loaded programme: for anyone else the control would do nothing, so it is not drawn.
const creditFilterIds=new WeakMap();
function creditFilterable(key,id){
 const list=report?.people?.[key];
 if(!id||!Array.isArray(list))return false;
 if(!creditFilterIds.has(list))creditFilterIds.set(list,new Set(list.map(person=>person.id)));
 return creditFilterIds.get(list).has(id);
}
const CREDIT_FILTER_ICON='<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="M2 3h12L9.5 8.5V13l-3-1.5v-3z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
function creditFilter(person,key){if(!creditFilterable(key,person.id))return '';const label=escapeHTML('Показать фильмы программы с '+creditName(person));return `<button type="button" class="credit-filter" data-credit-kind="${key}" data-credit-id="${escapeHTML(person.id)}" aria-label="${label}" title="${label}">${CREDIT_FILTER_ICON}</button>`;}
// ADR 0271 decision 1: a name with a canonical Person id opens the Person; without one it is plain text. Filtering is the control beside it; the two wrap as one item.
function creditLinks(people,key,filterable=true,continued=false){
 return namedCredits(people).map((person,index,all)=>{
  const name=escapeHTML(creditName(person)),href=person.holder&&typeof PersonCard!=='undefined'?PersonCard.href(person.holder,person.path):null,filter=filterable?creditFilter(person,key):'';
  return '<span class="credit-item">'+(href?`<a class="credit-link" data-person-link href="${escapeHTML(href)}">${name}</a>`:`<span class="credit-name">${name}</span>`)+filter+(continued||index<all.length-1?',':'')+'</span>';
 }).join(' ');
}
function credits(film,filterable=true){
 const row=(label,people,key)=>people.length?`<p><span class="credit-label">${label}</span> ${creditLinks(people,key,filterable)}</p>`:'';
 const directors=namedCredits(film.directors),actors=namedCredits(film.actors);
 const rest=actors.slice(CAST_VISIBLE),open=castOpenCards.has(String(film.id));
 const cast=!rest.length?row('В ролях',actors,'actors'):`<p><span class="credit-label">В ролях</span> ${creditLinks(actors.slice(0,CAST_VISIBLE),'actors',filterable,open)} <span class="credit-rest"${open?'':' hidden'}>${creditLinks(rest,'actors',filterable)}</span> <button type="button" class="film-link" data-card-cast="${escapeHTML(String(film.id))}" data-rest="${rest.length}" aria-expanded="${open}">${open?'Свернуть':`Показать ещё ${rest.length}`}</button></p>`;
 return `<div class="film-credits">${row(directors.length>1?'Режиссёры':'Режиссёр',directors,'directors')}${cast}</div>`;
}
// The cards of a list the reader has unfolded: a redraw of the list keeps them open. The toggle changes its own card only, without a redraw.
const castOpenCards=new Set();
function toggleCardCast(button){
 const id=button.dataset.cardCast,open=!castOpenCards.has(id),rest=button.previousElementSibling,last=rest.previousElementSibling;
 if(open)castOpenCards.add(id);else castOpenCards.delete(id);
 rest.hidden=!open;
 if(last){if(open)last.append(',');else if(last.lastChild?.textContent===',')last.lastChild.remove();}
 button.textContent=open?'Свернуть':`Показать ещё ${button.dataset.rest}`;
 button.setAttribute('aria-expanded',String(open));
}
function selectPerson(key,id){const p=report.people?.[key]?.find(person=>person.id===id);if(!p)return;const onFilm=filmIdFromLocation();state[key]=id;const input=$('#'+key+'-input');if(input){input.value=p.name;input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');}const options=$('#'+key+'-options');if(options)options.hidden=true;render();if(onFilm)input?.focus?.({preventScroll:true});}
function synopsis(film){
 const text=String(film.synopsis||'').trim();if(!text)return '';
 const max=280;if(text.length<=max)return `<p class="film-synopsis">${escapeHTML(text)}</p>`;
 const cut=text.slice(0,max).lastIndexOf(' '),short=text.slice(0,cut>180?cut:max).trimEnd();
 return `<details class="film-synopsis"><summary><span>${escapeHTML(short)}…</span><strong>Читать полностью</strong></summary><p>${escapeHTML(text)}</p></details>`;
}
function personal(film){const item=filmEnrichmentItem(film),actual=Number.isFinite(item.actualRating),prediction=item.prediction;return {rating:actual?item.actualRating:Number.isFinite(prediction?.predictedRating)?prediction.predictedRating:null,actual,probability:Number.isFinite(prediction?.probability4Plus)?prediction.probability4Plus:0};}
// P(4.0+) as a whole percent, only for a current forecast with a finite probability in [0, 1]; otherwise null.
function chance4Plus(prediction){const value=prediction?.probability4Plus;return Number.isFinite(prediction?.predictedRating)&&Number.isFinite(value)&&value>=0&&value<=1?Math.round(value*100):null;}
function recommendation(film,item=filmEnrichmentItem(film)){
 const p=item.prediction,actual=item.actualRating;
 if(actual===null||actual===undefined){if(!p)return '';}
 const actualBadge=actual===null||actual===undefined?'':`<div class="score-badge score-actual" aria-label="Моя оценка ${Number(actual).toFixed(1)} из 5"><span>МОЯ ОЦЕНКА</span><strong>${Number(actual).toFixed(1)}</strong></div>`;
 const chance=p&&!p.stale?chance4Plus(p):null;
 const predictedBadge=p?`<div class="score-badge score-predicted${p.stale?' is-stale':''}" aria-label="Прогноз ${Number(p.predictedRating).toFixed(1)} из 5${p.stale?', ожидает пересчёта':chance===null?'':`, шанс оценки 4 и выше ${chance}%`}"><span>ПРОГНОЗ</span><strong>${Number(p.predictedRating).toFixed(1)}</strong>${p.stale?'<small>ожидает пересчёта</small>':chance===null?'':`<small>${chance}% на 4.0+</small>`}</div>`:'';
 return `<div class="film-score-badges">${actualBadge}${predictedBadge}</div>`;
}
function presentationGroups(film,item=filmEnrichmentItem(film)){if(Array.isArray(item.moodGroups))return item.moodGroups.filter(group=>Array.isArray(group)).map(group=>group.filter(id=>Object.hasOwn(MOOD_LABELS,id)));return [...filmFacets(film,item).moods].map(id=>[id]);}
function presentationChips(film,item=filmEnrichmentItem(film)){
 const lists={tone:[],theme:[],style:[],property:[]},seen={tone:new Set(),theme:new Set(),style:new Set(),property:new Set()};
 for(const ids of presentationGroups(film,item)){const same=new Set(ids),list=same.has('funny')&&same.has('black_humor')?ids.filter(id=>id!=='funny'):ids;for(const id of list){const bucket=moodBucket(id);if(!bucket||seen[bucket].has(id))continue;seen[bucket].add(id);lists[bucket].push(id);}}
 const genres=new Set(film.genres||[]);
 let themes=lists.theme;
 if(lists.tone.length)themes=themes.filter(id=>id!=='family');
 if(genres.has('Военный'))themes=themes.filter(id=>id!=='military');
 if(genres.has('Исторический'))themes=themes.filter(id=>id!=='historical');
 const chips=[];
 if(genres.has('Телефильм'))chips.push({bucket:'format',label:'Телефильм'});
 const mechanic=(item.fingerprint?.plotMechanics||[]).find(id=>Object.hasOwn(MECHANIC_LABELS,id));
 if(mechanic)chips.push({bucket:'mechanic',id:mechanic,label:MECHANIC_LABELS[mechanic]});
 if(themes[0])chips.push({bucket:'theme',id:themes[0],label:moodLabel(themes[0])});
 if(lists.style[0])chips.push({bucket:'style',id:lists.style[0],label:moodLabel(lists.style[0])});
 if(lists.property[0])chips.push({bucket:'property',id:lists.property[0],label:moodLabel(lists.property[0])});
 if(lists.tone[0])chips.push({bucket:'tone',id:lists.tone[0],label:moodLabel(lists.tone[0])});
 if(chips.length===1&&chips[0].bucket==='theme'&&GENERIC_THEME_IDS.has(chips[0].id))return [];
 return chips.slice(0,3);
}
function moodTags(film,item=filmEnrichmentItem(film)){const chips=presentationChips(film,item);return chips.length?`<div class="film-moods">${chips.map(chip=>`<span data-chip-bucket="${escapeHTML(chip.bucket)}"${chip.id?` data-chip-id="${escapeHTML(chip.id)}"`:''}>${escapeHTML(chip.label)}</span>`).join('')}</div>`:'';}
function lastChanceMark(until){
 const label=new Intl.DateTimeFormat('ru',{timeZone:'Europe/Madrid',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}).format(new Date(until));
 return `<span class="last-chance-badge" title="До ${escapeHTML(label)}" aria-label="Последний шанс: до ${escapeHTML(label)}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>Последний шанс</span>`;
}
function lastChanceBadge(film){
 if(!isLastChance(film))return '';
 return lastChanceMark(archiveDeadline(film));
}
function catalogIsDiscoveryNew(film){
 const item=filmEnrichmentItem(film),typed=typedPersonalOf(item);
 if(typed)return typedPersonalBucket(typed)==='new';
 if(film?.watchedUnknown||film?.ratingUnknown||aggregateUnproved(film,'personal','watched')||aggregateUnproved(film,'personal','rating'))return false;
 if(film?.watched===true||film?.actualRating!=null)return false;
 return item.watched!==true&&item.actualRating==null;
}
function catalogBadge(film){
 if(!film?.catalogOnly||!catalogIsDiscoveryNew(film))return '';
 return '<span class="finds-badge" title="Фильм вне твоего watchlist, не новинка проката" aria-label="Вне watchlist">NEW</span>';
}
// AIR-937. The link stays on the film id. A conflict or a failed read is a status, not a blank title and not a chosen candidate.
// A missing canonical title shows the original with a label. Sort and search use the original for those states, never the status phrase.
function filmTitleView(film){
 const state=film?.titleState;
 if(state==='title_conflict')return {text:'Название не согласовано',note:'несколько вариантов владельца'};
 if(state==='unavailable')return {text:'Название недоступно',note:'не удалось прочитать'};
 if(state==='title_missing')return film?.original?{text:film.original,note:'оригинальное название'}:{text:'Без названия',note:''};
 const text=typeof film?.title==='string'&&film.title?film.title:(film?.original||'Фильм');
 return {text,note:''};
}
function filmSortName(film){
 const state=film?.titleState;
 if(state==='title_conflict'||state==='title_missing'||state==='unavailable')return film?.original||'';
 return film?.title||film?.original||'';
}
function filmTitleHTML(film){const view=filmTitleView(film);return escapeHTML(view.text)+(view.note?`<span class="title-note">${escapeHTML(view.note)}</span>`:'');}
// The one Film Card composition of the programme page. The guide draws its own compact card (ADR 0288). Every argument is ready markup except `film` and `item`.
function cardShell(film,{item=filmEnrichmentItem(film),classes='',badges='',titleLink,flags='',filterableCredits=true,tail=''}){
 const poster=film.poster?`<img class="poster" src="${escapeHTML(film.poster)}" alt="Постер ${escapeHTML(film.original||filmTitleView(film).text)}" width="78" height="117" loading="lazy" referrerpolicy="no-referrer">`:`<div class="poster no-poster" aria-label="Постер недоступен">${film.year||"Кино"}</div>`;
 const view=filmTitleView(film),originalLine=film.original&&film.original!==view.text?film.original:'';
 const route=filmPermalinkId(film);
 return `<article class="movie-card${classes}" data-film-id="${escapeHTML(film.id)}"${route?` data-film-route="${escapeHTML(route)}"`:''}>${recommendation(film,item)}<div class="film-head">${posterFrame(poster,badges)}<div class="film-info"><h3>${titleLink}${letterboxdLink(film,{catalog:!!film.catalogOnly})}</h3>${originalLine?`<p class="original">${escapeHTML(originalLine)}</p>`:''}<span class="film-year">${escapeHTML([film.year,film.runtime?Math.round(film.runtime)+' мин':''].filter(Boolean).join(' · '))}</span>${countriesLine(film)}<div class="film-tags">${(film.genres||[]).map(escapeHTML).join(' · ')}</div>${flags}</div></div>${moodTags(film,item)}${synopsis(film)}${credits(film,filterableCredits)}${tail}</article>`;
}
function card(film){
 const item=filmEnrichmentItem(film),hasScore=item.actualRating!==null&&item.actualRating!==undefined||!!item.prediction;
 return cardShell(film,{item,
  classes:`${film.catalogOnly?' is-catalog':''}${startedIds.has(String(film.id))?' is-started':''}${hasScore?' has-score':''}`,
  badges:catalogBadge(film)+soonBadge(film),
  titleLink:filmLinkHTML(film,filmTitleHTML(film)),
  flags:rareMark(film)+lastChanceBadge(film),
  tail:`<div class="screenings">${state.period!=='soon'?group(film,'archive'):''}${state.period!=='archive'?group(film,'future'):''}</div>${!periodShows(film,'all').length?'<p class="archive-only">Нет показов в текущем окне программы</p>':''}${filmSupportsStarted(film)?startedButton(film):''}${bellHTML(film)}`});
}
// One show of the guide: the time column. A status is said only for the show on air (ADR 0288); an estimated end is marked «≈».
function guideTimeColumn(show,runtime,now){
 const lib=availabilityLib(),info=lib?lib.showPhase({start:show.start,end:show.end},now,{runtimeMinutes:runtime}):{phase:'unknown',end:null};
 const time=madridStamp(show.start,{hour:'2-digit',minute:'2-digit'}),live=info.phase==='on_air'&&info.end!==null;
 const hint=show.basis==='title_duration'?`<span class="match-hint" title="${escapeHTML(matchHintText(show.matchReason))}" aria-label="${escapeHTML(matchHintText(show.matchReason))}"> ≈</span>`:'';
 const status=live?`<p class="guide-status">В эфире · запись ≈ ${madridStamp(info.end,{hour:'2-digit',minute:'2-digit'})}</p><div class="guide-progress" data-guide-progress data-start="${show.start}" data-end="${info.end}"><i></i></div>`:'';
 // A started show is in the archive (bright); one that has not started is dimmed. Until it ends, on air included, it carries the hourglass of «Скоро».
 const future=show.start>now,soon=future?'Скоро: показ ещё не начался':live?'Скоро: показ ещё идёт':'';
 return {kind:live?'is-live':future?'is-future':'is-past',soon:soon?soonMark(soon):'',html:`<time class="guide-time" datetime="${new Date(show.start).toISOString()}">${time}</time>${hint}${status}`};
}
// The compact card of one show from the card facts of GET /api/guide/cards (ADR 0288). `card` is null while it is read; an unread section is named,
// never drawn as none, except the forecast, which the card only shows when it exists.
// AIR-1262: the collection page draws its own layout over the same facts, with no show. `options` there: {filmId, title, watched, programme ('archive'|'soon'|null),
// watchlist, rating, sources (ready markup), remove (ready markup)}. The marks the list itself reads win over the card's, which may be older.
// The description and the credits of both are public/card-about.js.
const watchlistTag=listed=>listed?'<span class="catalog-tag catalog-tag-watchlist">Watchlist</span>':'';
const PROGRAMME_TAGS={archive:'В архиве',soon:'Скоро'};
// The bottom row of a collection card: where the Film came from, then its actions.
function collectionFoot(options,film,started){
 const mark=started?startedButton({id:started,title:film.title,original:film.original,titleState:film.titleState}):'';
 return `<div class="coll-foot">${options.sources}<div class="coll-actions">${mark}${bellHTML(film,{},film.id)}${options.remove}</div></div>`;
}
function guideCard(data,show,now,options=null){
 const column=options?null:guideTimeColumn(show,data?.runtime??show.runtime,now);
 const article=(classes,id,body,action='')=>`<article class="movie-card guide-card ${column.kind}${classes}"${id?` data-film-id="${escapeHTML(id)}"`:''}>${column.soon}<div class="guide-when">${column.html}${action?`<div class="guide-actions">${action}</div>`:''}</div>${body}</article>`;
 const collection=(classes,id,poster,body,film,started)=>`<article class="movie-card guide-card coll-card${options.watched?' is-watched':''}${classes}"${id?` data-film-id="${escapeHTML(id)}"`:''}><div class="coll-poster">${id?`<a class="film-open" href="${escapeHTML(filmHref(id))}" data-film-id="${escapeHTML(id)}" tabindex="-1" aria-hidden="true">${poster}</a>`:poster}</div>${body}${collectionFoot(options,film,started)}</article>`;
 // Without the card facts the collection still says what it knows and keeps the row of actions.
 const bare=(classes,note)=>collection(classes,'','<div class="poster no-poster" aria-label="Постер недоступен">Кино</div>',`<div class="coll-head"><div class="guide-title"><h3>${escapeHTML(options.title||'Без названия')}</h3></div></div><div class="coll-about">${note}</div>`,{id:options.filmId,title:options.title||''},'');
 if(!data)return options?bare(' guide-skeleton',''):article(' guide-skeleton','','<div class="guide-body"></div>');
 if(data.state==='unavailable'||!data.filmId){const note='<p class="guide-missing">Данные о фильме сейчас недоступны</p>';return options?bare('',note):article('','',`<div class="guide-body">${note}</div>`);}
 const prediction=data.prediction?.state==='present'?data.prediction.value:null,actual=options?options.rating:data.personal?.state==='present'?data.personal.rating??null:null;
 const links=data.links||{},tmdb=links.tmdbId==null?'':String(links.tmdbId),credit=data.credits||{};
 const film={id:data.filmId,title:data.title||'',original:data.originalTitle||'',titleState:data.titleState||null,year:data.year??null,runtime:data.runtime??show?.runtime,genres:data.genres||[],countries:data.countries||[],synopsis:data.synopsis||'',poster:data.poster||null,directors:credit.directors||[],actors:credit.actors||[],
  catalogOnly:data.watchlist?.state==='absent'||data.watchlist?.member===false,rarity:data.rarity,url:links.url,letterboxdUrl:links.letterboxdUrl,letterboxdLid:links.letterboxdLid,tmdbId:tmdb||undefined,canonicalIdentity:tmdb?'tmdb:'+tmdb:undefined};
 const item={prediction,actualRating:actual,moodGroups:data.chips?.moodGroups||[],fingerprint:{plotMechanics:data.chips?.plotMechanics||[]}};
 const started=data.started?.state==='present'&&data.started.id?String(data.started.id):'';
 const unread=[[data.metadata,'Сведения о фильме'],[data.watchlist,'Watchlist'],[credit,'Участники'],[data.started,'Отметка о просмотре']].filter(([section])=>section?.state==='unavailable').map(([,label])=>label);
 // A role that is credited but could not be named is not an empty role.
 const roles=credit.state==='unavailable'?[]:[[credit.roles?.directors,'Режиссёр'],[credit.roles?.actors,'В ролях']].filter(([state])=>state==='unavailable').map(([,label])=>`${label}: сейчас недоступно`);
 const notes=[...roles,...(unread.length?[`Сейчас недоступны: ${unread.join(', ').toLocaleLowerCase('ru')}`]:[]),...(data.personal?.state==='unavailable'?['Моя оценка сейчас недоступна']:[])];
 // One badge in the corner: my rating (the badge of the Person and catalog cards), else the forecast with its confidence, drawn as an outline so the two are not confused.
 const value=prediction&&Number.isFinite(prediction.predictedRating)?Number(prediction.predictedRating).toFixed(1).replace('.',','):'';
 const sure=value&&!prediction.stale?confidenceText(prediction.confidence):'';
 const note=!value?'':prediction.stale?'ждёт пересчёта':sure?`уверенность ${sure}`:'';
 const corner=actual!==null?PersonPage.badgeHTML({state:'rated',value:Number(actual)})
  :value?`<div class="guide-forecast${prediction.stale?' is-stale':''}" role="img" aria-label="Прогноз ${value} из 5${note?`, ${note}`:''}"><span>прогноз</span><b>${value}</b>${note?`<span>${escapeHTML(note).replace('уверенность ','уверенность<br>')}</span>`:''}</div>`:'';
 // The collection card gives the genres their own line.
 const facts=[film.year,film.runtime?`${Math.round(film.runtime)} мин`:null,options?(typeof Countries==='undefined'?'':Countries.all(film.countries)):cardCountries(film),options?null:film.genres.join(', ')].filter(Boolean).join(' · ');
 const genres=options&&film.genres.length?`<p class="coll-genres">${escapeHTML(film.genres.join(', '))}</p>`:'';
 const view=filmTitleView(film),page=filmHref(film.id),href=options?page:ReturnHome.withReturn(page,guideTarget());
 // The original title sits right under the shown one, unless it is the same or missing.
 const original=options&&film.original&&film.original!==view.text?`<p class="coll-original">${escapeHTML(film.original)}</p>`:'';
 const poster=film.poster?`<img class="poster" src="${escapeHTML(film.poster)}" alt="Постер ${escapeHTML(film.original||view.text)}" width="64" height="96" loading="lazy" referrerpolicy="no-referrer">`:`<div class="poster no-poster" aria-label="Постер недоступен">${film.year||'Кино'}</div>`;
 const people=[[namedCredits(film.directors),'directors','Режиссёр','Режиссёры'],[namedCredits(film.actors),'actors','В ролях','В ролях']].filter(([list])=>list.length)
  .map(([list,key,one,many])=>[list.length>1?many:one,creditLinks(list,key,false)]);
 const heading=`<h3><a class="film-open" href="${escapeHTML(href)}" data-film-id="${escapeHTML(film.id)}">${view.note==='оригинальное название'?escapeHTML(view.text):filmTitleHTML(film)}</a></h3>${letterboxdLink(film,{catalog:!!film.catalogOnly})}`;
 const about=CardAbout.html(film.synopsis,people)+notes.map(note=>`<p class="guide-missing">${escapeHTML(note)}</p>`).join('');
 const status=(options?watchlistTag(options.watchlist)+(PROGRAMME_TAGS[options.programme]?`<span class="collection-tag is-${options.programme}">${PROGRAMME_TAGS[options.programme]}</span>`:'')+rareMark(film)
  :rareMark(film)+watchlistTag(data.watchlist?.state==='present'||data.watchlist?.member===true));
 const mine=corner?`<div class="guide-mine">${corner}</div>`:'';
 const startedClass=started&&startedIds.has(started)?' is-started':'';
 if(options)return collection(startedClass,film.id,poster,`<div class="coll-head">${mine}<div class="guide-title">${heading}</div>${original}<p class="guide-facts">${escapeHTML(facts)}</p>${genres}${status?`<div class="coll-status">${status}</div>`:''}${moodTags(film,item)}</div><div class="coll-about">${about}</div>`,film,started);
 const body=`<div class="guide-body">${mine}<div class="guide-title">${heading}${status?`<span class="guide-rare">${status}</span>`:''}<span class="guide-facts">${escapeHTML(facts)}</span>${moodTags(film,item)}</div>${about}${show?.correct?'<button type="button" class="guide-wrong" data-guide-wrong>Не тот фильм</button>':''}</div>`;
 return article(startedClass,film.id,poster+body,started?startedButton({id:started,title:film.title,original:film.original,titleState:film.titleState}):'');
}
function onGuideClick(event){
 const personLink=event.target.closest?.('a[data-person-link]');
 if(personLink){if(!plainFilmActivation(event))return;event.preventDefault?.();openPersonRoute(personLink.getAttribute('href'));return;}
 const mark=event.target.closest?.('[data-started-id]');
 if(mark)return toggleStarted(mark.dataset.startedId);
 const opener=event.target.closest?.('a.film-open');
 if(opener){if(!plainFilmActivation(event))return;event.preventDefault?.();openFilm(opener.dataset.filmId);return;}
 if(event.target.closest?.(FILM_CONTROL))return;
 const node=event.target.closest?.('article.movie-card');
 if(node?.dataset?.filmId)openFilm(node.dataset.filmId);
}
const GUIDE_HOOKS={card:guideCard,click:onGuideClick,select:openGuide,addressed:refreshReturnLinks,warning:()=>$('#progress-error')?.hidden===false?$('#progress-error-text')?.textContent||'':''};
function visibleFilms(){const now=nowMs();return films.filter(eligible).filter(f=>inSelectedScope(f)).sort((a,b)=>{const title=filmSortName(a).localeCompare(filmSortName(b),'ru',{sensitivity:'base'})||String(a.id).localeCompare(String(b.id));if(state.sort==='title')return title;if(state.sort==='personal'){const x=personal(a),y=personal(b);if(x.rating===null)return y.rating===null?title:1;if(y.rating===null)return -1;return y.rating-x.rating||Number(y.actual)-Number(x.actual)||y.probability-x.probability||title;}if(state.sort==='expiring'){const deadline=f=>{const time=archiveDeadline(f);return time!==null&&time>now?time:Infinity;};return deadline(a)-deadline(b)||title;}return title;});}

// AIR-434 (ADR 0114): the shortlist is two disjoint sets of FILMS, «Доступно» (film-level `available`: a ready archive) and «Скоро» (film-level `soon`: no ready
// archive, a show on air or starting inside the next 24 hours). A film is in exactly one or in none; no archive film ever fills «Скоро», however few candidates there are.
// The state and the wording come from the shared module (`filmLifecycle`, `soonTail`); the shortlist has no poster, so it shows no badge.
function shortlistAvailability(film,mode='available',now=viewingClock()){
 const life=filmLifecycle(film,now),avail=life.avail;
 if(!avail||avail.state!==mode)return null;
 if(mode==='available'){
  const ready=life.archive.filter(show=>show.start===avail.archiveShow?.start).sort(compareShows('archive'))[0]||[...life.archive].sort(compareShows('archive'))[0]||null;
  return ready?{state:'available',kind:'archive',show:ready,avail,archiveUntil:avail.archiveUntil,until:avail.archiveUntil}:null;
 }
 // The shown show is the one whose effective end IS the film's `appearsAt` (the earliest end), so the channel and the hour in the text belong together; ties prefer a selected channel.
 const known=avail.appearsAt!==null&&avail.appearsAtKnown?life.ahead.filter(show=>show.effectiveEnd===avail.appearsAt):[];
 const next=[...(known.length?known:life.ahead)].sort(compareShows('future'))[0]||null;
 return next?{state:'soon',kind:next.start<=now?'live':'next',show:next,avail,archiveUntil:null,until:null}:null;
}
function shortlistCompare(a,b){const x=personal(a),y=personal(b);return (y.rating??-Infinity)-(x.rating??-Infinity)||Number(y.actual)-Number(x.actual)||(!x.actual&&!y.actual?y.probability-x.probability:0)||filmSortName(a).localeCompare(filmSortName(b),'ru',{sensitivity:'base'})||String(a.id).localeCompare(String(b.id));}
function buildShortlist(input=visibleFilms(),mode=normalizeShortlistMode(state.shortlistMode),now=nowMs()){
 const candidates=input.filter(eligible).filter(f=>inSelectedScope(f)).map(f=>({film:f,availability:shortlistAvailability(f,mode,now)})).filter(x=>x.availability&&personal(x.film).rating!==null).sort((a,b)=>shortlistCompare(a.film,b.film));
 const seen=new Set(),unique=candidates.filter(x=>{const id=String(x.film.tmdbId||x.film.id);if(seen.has(id))return false;seen.add(id);return true;});if(!unique.length)return [];
 const best=personal(unique[0].film).rating,strong=Math.max(3.5,best-.5),runtimes=unique.map(x=>Number(x.film.runtime)).filter(n=>Number.isFinite(n)&&n>0).sort((a,b)=>a-b),shortLimit=runtimes.length?runtimes[Math.floor((runtimes.length-1)*.25)]:0;
 const roles=[
  {id:'best',accept:()=>true,reason:x=>personal(x.film).actual?'сильный пересмотр':'лучший прогноз'},
  {id:'last_chance',accept:x=>x.availability.state==='available'&&x.availability.archiveUntil>now&&x.availability.archiveUntil-now<8*3600000&&personal(x.film).rating>=3.5,reason:()=> 'последний шанс'},
  {id:'started',accept:x=>startedIds.has(String(x.film.id)),reason:()=> 'продолжить'},
  {id:'short',accept:x=>Number(x.film.runtime)>0&&Number(x.film.runtime)<=shortLimit&&personal(x.film).rating>=strong,reason:()=> 'короткий вариант'},
  {id:'rewatch',accept:x=>personal(x.film).actual&&personal(x.film).rating>=3.5,reason:()=> 'сильный пересмотр'}
 ];
 const output=[],picked=new Map();for(const role of roles){const matches=unique.filter(role.accept);if(!matches.length)continue;const winner=matches[0],identity=x=>String(x.film.tmdbId||x.film.id),existing=picked.get(identity(winner));if(existing){const reason=role.reason(winner);if(existing.reasons.length<2&&!existing.reasons.includes(reason))existing.reasons.push(reason);}
  const next=matches.find(x=>!picked.has(identity(x)));if(next&&output.length<5){const item={...next,score:personal(next.film),role:role.id,reasons:[role.reason(next)]};output.push(item);picked.set(identity(next),item);}}
 return output;
}
function shortlistAvailabilityText(item){
 const a=item.availability,channel=a.show.channel||'Канал не указан';
 if(a.state==='available')return `Архив · ${channel} · до ${madridStamp(a.archiveUntil)}`;
 return `${a.kind==='live'?'Сейчас в эфире':madridStamp(a.show.start)} · ${channel} · ${soonTail(a.avail)}`;
}
const SHORTLIST_EMPTY={available:'Нет подходящих вариантов с готовым архивом, оценкой или прогнозом. Измени фильтры или выбери «Скоро». Границы фильтров сохранены.',soon:'Сейчас нет подходящих вариантов «Скоро»: фильмов без готового архива, которые идут в эфире или начнутся в ближайшие 24 часа, с оценкой или прогнозом. Измени фильтры или выбери «Доступно». Границы фильтров сохранены.'};
// A period that holds only the other group leaves this one empty by construction: say so instead of a generic empty state.
const SHORTLIST_CONFLICT={'available:soon':'Период «Скоро» оставил только фильмы без готового архива. Выбери период «Все показы» или «Архив», чтобы увидеть «Доступно».','soon:archive':'Период «Архив» оставил только фильмы с готовым архивом. Выбери период «Все показы» или «Скоро», чтобы увидеть «Скоро».'};
function renderShortlist(visible,valid=true){const node=$('#shortlist');if(!node)return;const mode=normalizeShortlistMode(state.shortlistMode),list=valid?buildShortlist(visible,mode):[];$('#shortlist-cards').innerHTML=list.map(item=>{const f=item.film;return `<article class="shortlist-card" data-shortlist-state="${item.availability.state}"><h3><button type="button" data-shortlist-film="${escapeHTML(f.id)}">${escapeHTML(filmTitleView(f).text)}</button>${letterboxdLink(f)}</h3><p class="shortlist-meta">${escapeHTML(f.year||'Год не указан')} · ${Number(f.runtime)>0?Math.round(f.runtime)+' мин':'Длительность неизвестна'}${countriesLine(f)}</p><p class="shortlist-score">${item.score.actual?'Твоя оценка':'Прогноз'} <strong>${item.score.rating.toFixed(1)} ★</strong></p><p class="shortlist-availability">${escapeHTML(shortlistAvailabilityText(item))}</p><div class="shortlist-reasons">${rareMark(f)}${item.reasons.map(reason=>`<span>${escapeHTML(reason)}</span>`).join('')}</div></article>`;}).join('');$('#shortlist-empty').hidden=list.length>0;$('#shortlist-empty').textContent=!valid?'Проверь значения фильтров.':rarityGap()?'Фильтр «Редкие гости» сейчас недоступен. Это не пустой список.':!ratingsLoaded?'Загружаем оценки и прогнозы…':SHORTLIST_CONFLICT[mode+':'+normalizePeriod(state.period)]||SHORTLIST_EMPTY[mode];$('#shortlist-caption').textContent='Из твоей выборки · только актуальное окно показов';document.querySelectorAll('[data-shortlist-mode]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.shortlistMode===mode)));}

// Finds: strong catalog films outside the watchlist, read from GET /api/catalog/available. The route decides eligibility, applies the page filter query, sorts by rating and pages; this block re-checks the returned page against the loaded watchlist and clock.
// With a channel filter the section becomes channel-scoped: only shows on a selected channel (OR across channels) inside the selected period of the
// effective viewing window count, so a film airing only on another channel, outside the period or in the black zone is not a find.
const FINDS_MIN_RATING=4,FINDS_MIN_PROBABILITY=.7,FINDS_LIMIT=5,FINDS_PERSON_CACHE=8,SIMILAR_LIMIT=8,SIMILAR_WATCHLIST_CAP=4;
// The owner's floor and card count of this block (set on «Настройки»), named by the catalog answer when changed. «Похожие» keeps the built-in floor.
function findsRules(){return findsSource.finds||{minRating:FINDS_MIN_RATING,minProbability:FINDS_MIN_PROBABILITY,cards:FINDS_LIMIT};}
let findsSource={films:[],programmeRunId:null,generatedAt:null,ready:false,error:false},findsLoading=false,findsListsStale=false;
// One identity GET per selected actor or director. The cache keeps a few answers for this programme generation.
// A generation change drops them. An in-flight answer for another generation or another selection is not shown.
let findsPeople={generation:undefined,reader:undefined,cache:new Map(),inflight:new Set()};
function findsPersonRoute(field,id){
 const role=field==='directors'?'director':'actor';
 if(typeof id!=='string'||!id||id.length>200||/[\s#&?]/.test(id))return null;
 const reader=findsSource.personReader;
 if(reader?.mode==='canonical'&&Number.isInteger(reader.generation)){
  const key=id.startsWith('person:')?id.slice(7):id;
  if(!key||key.startsWith('person:')||key.length>200)return null;
  if(!/^(?:(?:tmdb_)?(?:actor|director)\/[^/]+|h\/[0-9a-f]{24}|[^/]+)$/.test(key))return null;
  return {field,role,id,path:'/api/d1/persons/'+key.split('/').map(encodeURIComponent).join('/')+'/identity'};
 }
 const match=/^(tmdb_)?(actor|director)\/([^/]+)$/.exec(id);
 if(!match||match[2]!==role)return null;
 return {field,role,id,path:'/api/d1/persons/'+(match[1]||'')+match[2]+'/'+encodeURIComponent(match[3])+'/identity'};
}
function findsRecordId(id){return id.startsWith('person:')?id:'person:'+id;}
function findsPersonLabel(field,id){
 const people=report?.people?.[field];
 const found=Array.isArray(people)?people.find(person=>person&&person.id===id):null;
 const name=typeof found?.name==='string'?found.name.trim():'';
 return name||(field==='directors'?'режиссёр':'актёр');
}
// Canonical mode uses the holder filmography as typed tmdb keys. It does not require co_credit. A body from the other mode matches nothing.
function findsTypedRole(surface){
 if(!surface||surface.state!=='trusted'||!Array.isArray(surface.catalog))return null;
 const ids=[];
 for(const id of surface.catalog){if(typeof id!=='string'||!/^tmdb:[1-9]\d{0,11}$/.test(id))return null;ids.push(id);}
 return ids;
}
function findsCanonicalAccepted(body,route){
 if(!body||body.source!=='d1'||body.mode!=='canonical'||!Number.isInteger(body.generation)||body.bounded!==false||body.recordId!==findsRecordId(route.id))return null;
 const limitations=body.limitations;
 if(!Array.isArray(limitations)||['neighborhood_bounded','films_withheld','membership_truncated','namesakes_truncated'].some(name=>limitations.includes(name)))return null;
 const actor=findsTypedRole(body.films?.actor),director=findsTypedRole(body.films?.director);
 if(!actor||!director)return null;
 return {actor,director};
}
// A confirmed cross-source answer is unbounded, trusted and verified, and carries co_credit for this role.
// Owner decisions and role links are not in D1; a body that does not say so is not applied. Anything else matches no catalog film.
function findsLegacyRole(body,role){
 const reference=body.reference;
 if(!reference||reference.state!=='trusted'||reference.crossSource!=='verified'||!Array.isArray(reference.links))return null;
 const evidence=reference.links.filter(link=>link&&link.basis==='co_credit'&&Array.isArray(link.roles)&&link.roles.includes(role));
 if(!evidence.length)return null;
 const surface=body.films?.[role];
 if(!surface||surface.state!=='trusted'||surface.crossSource!=='verified'||!Array.isArray(surface.catalog))return null;
 const ids=[];
 for(const id of surface.catalog)if(typeof id==='string'&&/^film:tmdb:\d+$/.test(id))ids.push(id);
 return ids;
}
function findsPersonAccepted(body,route){
 const reader=findsSource.personReader;
 if(reader?.state==='unavailable')return null;
 if(reader&&(reader.mode!=='legacy'&&reader.mode!=='canonical'||!Number.isInteger(reader.generation)))return null;
 if(reader?.mode==='canonical'||body?.mode==='canonical'){
  if(reader?.mode!=='canonical'||body?.mode!=='canonical'||body.generation!==reader.generation)return null;
  return findsCanonicalAccepted(body,route);
 }
 if(reader?.mode==='legacy'&&(body?.mode!=='legacy'||body?.generation!==reader.generation))return null;
 if(body?.mode==='legacy'&&!reader)return null;
 if(!body||typeof body!=='object'||Array.isArray(body))return null;
 if(body.source!=='d1'||body.authoritative!==false||body.bounded!==false)return null;
 if(body.recordId!==findsRecordId(route.id))return null;
 const limitations=body.limitations;
 if(!Array.isArray(limitations)||limitations.includes('neighborhood_bounded')||limitations.includes('namesakes_truncated'))return null;
 if(!limitations.includes('owner_decisions_not_stored')||!limitations.includes('role_links_not_stored'))return null;
 const actor=findsLegacyRole(body,'actor'),director=findsLegacyRole(body,'director');
 if(route.role==='actor'&&!actor||route.role==='director'&&!director)return null;
 return {actor:actor||[],director:director||[]};
}
function findsTypedMovie(film){
 const id=typeof film?.id==='string'?film.id:'';
 const match=/^tmdb_(\d+)$/.exec(id);
 if(!match)return null;
 const typed='tmdb:'+match[1];
 return film.canonicalIdentity===typed?typed:null;
}
function findsBindPerson(d1Ids,films){
 const wanted=new Set();
 for(const id of d1Ids||[]){const match=/^(?:film:)?tmdb:([1-9]\d*)$/.exec(id);if(match)wanted.add('tmdb:'+match[1]);}
 const hits=new Map();
 for(const film of films||[]){
  const typed=findsTypedMovie(film);
  if(!typed||!wanted.has(typed))continue;
  const list=hits.get(typed)||[];list.push(String(film.id));hits.set(typed,list);
 }
 const out=new Set();
 for(const list of hits.values())if(list.length===1)out.add(list[0]);
 return out;
}
function findsPersonView(){
 const selected=[];
 for(const field of ['directors','actors']){const id=state[field];if(id)selected.push({field,id,route:findsPersonRoute(field,id)});}
 if(!selected.length)return {active:false,ready:true,pending:false,closed:false,reason:null,people:[],ids:new Set()};
 const generation=report?.runId??null;
 let pending=false,refused=false,failed=false;
 const people=[];
 for(const item of selected){
  if(!item.route){refused=true;continue;}
  const cached=findsPeople.cache.get(findsReaderKey()+'\n'+generation+'\n'+item.route.path);
  if(!cached||cached.status==='loading'){pending=true;continue;}
  if(cached.status==='error'){failed=true;continue;}
  if(cached.status!=='ready'||!cached.roles||!Array.isArray(cached.roles[item.route.role])){refused=true;continue;}
  people.push({label:findsPersonLabel(item.field,item.id),catalogIds:findsBindPerson(cached.roles[item.route.role],findsSource.films)});
 }
 if(failed)return {active:true,ready:false,pending:false,closed:true,reason:'error',people:[],ids:new Set()};
 if(refused)return {active:true,ready:false,pending:false,closed:true,reason:'refused',people:[],ids:new Set()};
 if(pending||people.length!==selected.length)return {active:true,ready:false,pending:true,closed:false,reason:'checking',people:[],ids:new Set()};
 let ids=null;
 for(const item of people){const next=item.catalogIds;ids=ids?new Set([...ids].filter(id=>next.has(id))):new Set(next);}
 return {active:true,ready:true,pending:false,closed:false,reason:'ready',people,ids};
}
function findsReaderKey(){
 const mark=findsSource.personReader;
 if(!mark)return 'standin';
 if(mark.state==='unavailable'||(mark.mode!=='legacy'&&mark.mode!=='canonical')||!Number.isInteger(mark.generation))return 'unavailable';
 return mark.mode+'/'+mark.generation;
}
function syncFindsPeople(){
 const generation=report?.runId??null;
 const readerKey=findsReaderKey();
 if(findsPeople.generation!==generation||findsPeople.reader!==readerKey){findsPeople.generation=generation;findsPeople.reader=readerKey;findsPeople.cache.clear();}
 const routes=[];
 for(const field of ['directors','actors']){const route=state[field]?findsPersonRoute(field,state[field]):null;if(route)routes.push(route);}
 for(const route of routes){
  const cacheKey=readerKey+'\n'+generation+'\n'+route.path;
  if(findsPeople.cache.has(cacheKey)||findsPeople.inflight.has(cacheKey))continue;
  while(findsPeople.cache.size>=FINDS_PERSON_CACHE)findsPeople.cache.delete(findsPeople.cache.keys().next().value);
  findsPeople.cache.set(cacheKey,{status:'loading'});
  findsPeople.inflight.add(cacheKey);
  loadFindsPerson(route,cacheKey,generation,readerKey);
 }
}
async function loadFindsPerson(route,cacheKey,generation,readerKey){
 let entry={status:'error'};
 try{
  const response=await fetch(route.path);
  if(response.ok){
   const roles=findsPersonAccepted(await response.json(),route);
   entry=roles?{status:'ready',roles}:{status:'refused'};
  }
 }catch{entry={status:'error'};}
 findsPeople.inflight.delete(cacheKey);
 if(findsPeople.generation!==generation||findsPeople.reader!==readerKey)return;
 findsPeople.cache.set(cacheKey,entry);
 renderFinds();
}
// AIR-435 (ADR 0114): the client reads the film availability lifecycle through the same module the Worker embeds (`/film-availability.js`, loaded before this
// file), so a card, the Finds section and the catalog API never disagree. `filmAvail` is the one reading: the shows given (all of the film's by default),
// the film runtime as the fallback for a show without a valid end, and the clock of the caller. It is computed at render time, so the state changes with the
// clock and needs no new request. Without the module (an isolated test context) it answers `null` and every consumer keeps its previous behavior.
function availabilityLib(){return typeof FilmAvailability==='undefined'?null:FilmAvailability;}
function filmAvail(film,now=viewingClock(),shows=film?.shows){
 const lib=availabilityLib();if(!lib||!film)return null;
 const list=(shows||[]).map(show=>({start:showStart(show),end:show?.end})).filter(show=>show.start!==null);
 return lib.filmAvailability(list,now,{runtimeMinutes:film.runtime});
}
function soonTail(avail){
 if(avail.appearsAt!==null&&avail.appearsAtKnown)return avail.appearsAtEstimated?`архив ожидается около ${madridStamp(avail.appearsAt)} (по длительности фильма)`:`архив появится после ${madridStamp(avail.appearsAt)}`;
 return 'время появления архива неизвестно';
}
// The one «Скоро» indicator: a small hourglass in the corner of a poster. Every poster surface calls `soonBadge` (never its own markup) and wraps the
// poster with `posterFrame`; it answers '' unless the film is `soon`, so a film with a ready archive never shows it, and it disappears when the archive appears.
// Selector contract: `.soon-badge` (role img, aria-label and title carry the text) inside a `position:relative` poster container (`.poster-frame`,
// `.finds-poster`, `.film-similar-poster`, `#film-poster`).
let soonTickAt=null,soonTimer=null,soonArmedAt=null;
function noteSoonTick(at){if(Number.isFinite(at)&&(soonTickAt===null||at<soonTickAt))soonTickAt=at;}
// The hourglass of «Скоро»: not in the archive yet.
function soonMark(label){
 return `<span class="soon-badge" role="img" aria-label="${escapeHTML(label)}" title="${escapeHTML(label)}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12M6 21h12M7 3c0 5 3 6 5 9-2 3-5 4-5 9M17 3c0 5-3 6-5 9 2 3 5 4 5 9"/></svg></span>`;
}
function soonBadge(film,{now=viewingClock(),shows=film?.shows}={}){
 const avail=filmAvail(film,now,shows);if(!avail||avail.state!=='soon')return '';
 noteSoonTick(avail.appearsAt);
 const label=`Скоро: ${soonTail(avail)}`;
 return soonMark(label);
}
function posterFrame(poster,badge){return badge?`<div class="poster-frame">${badge}${poster}</div>`:poster;}
// A live page re-renders at the next moment a hourglass should disappear, with no request; a fixed view clock never changes state, so it arms nothing.
function armSoonTick(){
 const at=soonTickAt;soonTickAt=null;
 if(typeof setTimeout!=='function'||typeof clearTimeout!=='function'||at===null||viewClock!=null||!report)return;
 if(soonTimer&&soonArmedAt!==null&&soonArmedAt<=at)return; // an earlier or equal moment is already pending
 if(soonTimer)clearTimeout(soonTimer);
 soonArmedAt=at;
 const delay=Math.min(Math.max(at-Date.now()+1000,1000),3600000);
 soonTimer=setTimeout(()=>{soonTimer=null;soonArmedAt=null;render();refreshFilmPoster();refreshFilmAvailability();},delay);soonTimer?.unref?.();
}
function findsScope(){return state.channels?.size||state.period!=='all'?{channels:state.channels?.size?new Set(state.channels):null,period:state.period}:null;}
function findsOnChannel(show,channels){const name=typeof show?.channel==='string'?show.channel:'';return !!name&&(channels.has(name)||channels.has(name.trim()));}
function findsInPeriod(model,show,period){const p=normalizePeriod(period);return p==='archive'?inArchive(model,show):p==='soon'?inFuture(model,show):inArchive(model,show)||inFuture(model,show);}
function findsShows(film,now,scope=findsScope()){
 const from=now-72*3600000,to=now+24*3600000;
 let shows=(film?.shows||[]).map(show=>({...show,start:showStart(show)})).filter(show=>show.start!==null&&show.start>from&&show.start<to);
 if(scope){const model=viewingWindow(now);shows=shows.filter(show=>(!scope.channels||findsOnChannel(show,scope.channels))&&findsInPeriod(model,show,scope.period));}
 return shows.sort((a,b)=>a.start-b.start);
}
// The shows of a film inside the product windows on the selected channels (none in the black zone, where the programme does not cover the clock). The period filter is not applied here: it constrains the lifecycle STATE (below).
function findsWindowShows(film,now,scope=findsScope()){
 if(blackZone())return [];
 const from=now-72*3600000,to=now+24*3600000;
 const shows=(film?.shows||[]).map(show=>({...show,start:showStart(show)})).filter(show=>show.start!==null&&show.start>from&&show.start<to);
 return (scope?.channels?shows.filter(show=>findsOnChannel(show,scope.channels)):shows).sort((a,b)=>a.start-b.start);
}
// The lifecycle of a find over the shows of the selected channels. `null` only when the shared module is absent (an isolated context).
function findsAvail(film,now,scope=findsScope()){return filmAvail(film,now,findsWindowShows(film,now,scope));}
// Archive-first period filter: «Архив» keeps films with a ready archive, «Скоро» (period `future`) keeps films with no ready archive that are on air or ahead.
function findsPeriodAllows(state,period){const p=normalizePeriod(period);return p==='archive'?state==='available':p==='soon'?state==='soon':state==='available'||state==='soon';}
function findsUntil(film,now,scope=findsScope()){
 const avail=findsAvail(film,now,scope);
 if(avail)return avail.state==='available'?avail.archiveUntil:null;
 const shows=findsShows(film,now,scope);return shows.length?Math.max(...shows.map(show=>show.start))+72*3600000:null;
}
function findsIdentity(film){return String(film.canonicalIdentity||(film.tmdbId?'tmdb:'+film.tmdbId:'')||film.id);}
function watchlistIdentities(){const ids=new Set(),tmdb=new Set();for(const film of films||[]){if(film.catalogOnly)continue;ids.add(String(film.id));if(film.tmdbId)tmdb.add(String(film.tmdbId));}return {ids,tmdb};}
function effectiveConfidence(prediction){
 if(!prediction||typeof prediction!=='object'||Array.isArray(prediction))return '';
 const model=typeof prediction.confidence==='string'?prediction.confidence:'';
 if(!Object.hasOwn(prediction,'confidenceAssessment'))return model;
 const value=prediction.confidenceAssessment;
 if(!value||typeof value!=='object'||Array.isArray(value)||value.assessmentVersion!==1)return 'low';
 if(typeof value.level!=='string'||!Object.hasOwn(EVIDENCE_CONFIDENCE_LEVEL,value.level))return 'low';
 if(typeof value.status!=='string'||!['evidenced','legacy','insufficient'].includes(value.status))return 'low';
 if(value.status!=='evidenced'&&value.level!=='low')return 'low';
 if(!Array.isArray(value.reasonCodes)||!value.coverage||typeof value.coverage!=='object'||Array.isArray(value.coverage))return 'low';
 for(const key of ['mechanicsAsserted','mechanicsSupported','keyApplicable','keyConcrete','keySupported','keyUnknown','keyNotApplicable','genrePresent','genreSupported']){
  const number=value.coverage[key];
  if(typeof number!=='number'||!Number.isInteger(number)||number<0||number>99)return 'low';
 }
 const bound=typeof prediction.fingerprintHash==='string'&&/^[a-f0-9]{64}$/.test(prediction.fingerprintHash)?prediction.fingerprintHash:null;
 const assessed=typeof value.fingerprintHash==='string'&&/^[a-f0-9]{64}$/.test(value.fingerprintHash)?value.fingerprintHash:null;
 if(!bound||assessed!==bound)return 'low';
 return value.level;
}
function findsStrong(prediction){const confidence=effectiveConfidence(prediction);return !!prediction&&!prediction.stale&&Number.isFinite(prediction.predictedRating)&&prediction.predictedRating>=FINDS_MIN_RATING&&Number.isFinite(prediction.probability4Plus)&&prediction.probability4Plus>=FINDS_MIN_PROBABILITY&&confidence!==''&&confidence!=='low';}
// The GET already applied `availableStrong` on the model's `confidence` (SQL `prediction_pointer.display_json.confidence`, then the in-process page). A D1 overlay copies `confidenceAssessment` even when it is null or `legacy`/`low`. `findsStrong` then treats that key as the Finds level and would hide every admitted film. «Находки» therefore uses the same model-confidence floor as the route. Similar films still call `findsStrong`.
function catalogPageStrong(prediction){
 const rules=findsRules();
 return !!prediction&&!prediction.stale&&Number.isFinite(prediction.predictedRating)&&prediction.predictedRating>=rules.minRating&&Number.isFinite(prediction.probability4Plus)&&prediction.probability4Plus>=rules.minProbability&&typeof prediction.confidence==='string'&&prediction.confidence!==''&&prediction.confidence!=='low';
}
// Contextual finds: every filter a catalog record can answer from its own fields (title search, genres, years, runtime, mechanics,
// moods, execution, prediction thresholds, last chance, channel and period) is a hard constraint, with the same AND/OR rules as the
// watchlist grid. Mechanics, moods and execution come only from the record's current fingerprint and prediction. The people search
// scope is not evaluated on a catalog record. A selected director or actor is a hard constraint too, but only through the identity
// GET: no confirmed cross-source catalog ids means no find. «Начатые» and «Смотрел» stay watchlist-only and still leave no
// find; so does a «Моя оценка» threshold, since no find is rated. The record carries no synopsis or aliases, so the plot scope reads only genres and facets. The watchlist grid keeps matching
// the stored role id and does not read this answer.
function findsContext(){
 const validYear=Number.isInteger(state.from)&&Number.isInteger(state.to)&&state.from>=1900&&state.to<=MAX_YEAR&&state.from<=state.to,validRuntime=state.maxRuntime===null||(Number.isInteger(state.maxRuntime)&&state.maxRuntime>0);
 const person=!!(state.directors||state.actors);
 return {valid:validYear&&validRuntime,query:searchTokens(state.query),scopes:activeSearchScopes(state.searchScopes),genres:new Set(state.genres),genreKeys:findsGenreKeys(state.genres),countries:new Set(state.countries),mechanics:new Set(state.mechanics),moods:new Set(state.moods),execution:Object.fromEntries(EXECUTION_FILTERS.map(dimension=>[dimension.id,new Set(state.execution[dimension.id]||[])])),from:state.from,to:state.to,maxRuntime:state.maxRuntime,minPrediction:state.minPrediction,minProbability:state.minProbability,myRating:state.myRating,viewing:state.viewing,startedOnly:state.startedOnly,anticipatedOnly:state.anticipatedOnly,rareOnly:state.rareOnly,lists:new Set(state.lists),lastChanceOnly:state.lastChanceOnly,person,people:person?findsPersonView():null};
}
function findsContextActive(context){return !!context&&(context.query.tokens.length>0||context.genres.size>0||context.countries.size>0||context.mechanics.size>0||context.moods.size>0||Object.values(context.execution).some(selected=>selected.size)||context.from!==1900||context.to!==MAX_YEAR||context.maxRuntime!==null||context.minPrediction!==null||context.minProbability!==null||context.myRating!=null||context.lastChanceOnly||context.anticipatedOnly||context.rareOnly||context.lists?.size>0||context.viewing!=='any'||context.startedOnly||context.person);}
// Genres are matched by canonical key, not by label: the watchlist carries the Letterboxd labels mapped by GENRE_MAP («Криминал»,
// «Фантастика», «Исторический»), the catalog carries the TMDB ru-RU names («криминал», «фантастика», «история»). FINDS_GENRE_KEYS is a
// copy of PROFILE_GENRE_ALIASES in src/domain/prediction-compatibility.js (a test keeps them equal); a name outside it matches only the
// same name, case-folded, never a different one. Labels and URL parameters stay as they are; only the comparison is canonical.
const FINDS_GENRE_KEYS={
 'боевик':'action','приключения':'adventure','мультфильм':'animation','комедия':'comedy','криминал':'crime','документальный':'documentary','драма':'drama',
 'семейный':'family','фэнтези':'fantasy','история':'history','исторический':'history','ужасы':'horror','музыка':'music','музыкальный':'music','детектив':'mystery',
 'мелодрама':'romance','фантастика':'science_fiction','триллер':'thriller','телевизионный фильм':'tv_movie','телефильм':'tv_movie','военный':'war','вестерн':'western',
 'action':'action','adventure':'adventure','animation':'animation','comedy':'comedy','crime':'crime','documentary':'documentary','drama':'drama','family':'family',
 'fantasy':'fantasy','history':'history','horror':'horror','music':'music','mystery':'mystery','romance':'romance','science fiction':'science_fiction',
 'thriller':'thriller','tv movie':'tv_movie','war':'war','western':'western'
};
function findsGenreKey(name){if(typeof name!=='string')return null;const folded=name.trim().toLocaleLowerCase('ru').replace(/\s+/g,' ');if(!folded)return null;return FINDS_GENRE_KEYS[folded]||'raw:'+folded;}
function findsGenreKeys(names){return new Set(Array.from(names||[],findsGenreKey).filter(Boolean));}
function findsFacets(film){
 const mechanics=(film.fingerprint?.plotMechanics||[]).filter(id=>Object.hasOwn(MECHANIC_LABELS,id));
 const moods=[...(film.fingerprint?.moodIds||[]),...(film.prediction?.moodIds||[])].filter(id=>Object.hasOwn(MOOD_LABELS,id));
 return {mechanics:new Set(mechanics),moods:new Set(moods)};
}
function findsSearchRank(film,context){
 const {normalized,tokens}=context.query;if(!tokens.length)return 0;
 const facets=findsFacets(film);
 const entry={names:searchTexts([filmSortName(film),film.original,...(film.aliases||[])]),people:[],facets:[...facets.mechanics].flatMap(id=>searchTexts([id,MECHANIC_LABELS[id]])).concat([...facets.moods].flatMap(id=>searchTexts([id,moodLabel(id)]))).concat(searchTexts(film.genres||[])),synopsis:''};
 return rankSearchEntry(entry,normalized,tokens,{titles:!!context.scopes.titles,people:false,plot:!!context.scopes.plot});
}
function findsPersonHit(film,context){return !!context?.people?.ready&&context.people.ids.has(String(film.id));}
function findsMatchesContext(film,context,now,scope){
 if(!context)return true;
 if(!context.valid||context.viewing==='rewatch'||context.myRating!=null)return false;
 if(context.startedOnly&&!startedIds.has(String(film.id)))return false;
 if(context.person&&!findsPersonHit(film,context))return false;
 if(context.anticipatedOnly&&!isAnticipated(film))return false;
 if(context.rareOnly&&!isRare(film))return false;
 if(!inSelectedLists(film,context.lists))return false;
 const p=film.prediction,facets=findsFacets(film),year=Number(film.year),runtime=Number(film.runtime);
 if(context.minPrediction!==null&&!(p.predictedRating>=context.minPrediction))return false;
 if(context.minProbability!==null&&!(p.probability4Plus>=context.minProbability))return false;
 if((context.from!==1900||context.to!==MAX_YEAR)&&!(Number.isFinite(year)&&film.year&&year>=context.from&&year<=context.to))return false;
 if(context.maxRuntime!==null&&!(runtime>0&&runtime<=context.maxRuntime))return false;
 if(context.genres.size&&!hasAll(findsGenreKeys(film.genres),context.genreKeys))return false;
 if(!hasAnyCountry(film.countries,context.countries))return false;
 if(!hasAll(facets.mechanics,context.mechanics)||!hasAll(facets.moods,context.moods))return false;
 for(const [dimension,selected] of Object.entries(context.execution))if(selected.size&&!selected.has(film.fingerprint?.execution?.[dimension]))return false;
 if(context.lastChanceOnly){const until=findsUntil(film,now,scope);if(!(until>now&&until-now<8*3600000))return false;}
 return findsSearchRank(film,context)!==null;
}
// What a find matched among the selected genres, mechanics and moods (the card names it), and which selected people it has.
function findsMatched(film,context){
 if(!context)return {people:[],mechanics:[],moods:[],genres:[]};
 const facets=findsFacets(film),keys=findsGenreKeys(film.genres),seen=new Set();
 // The matched genres are the selected labels (as the owner picked them), one per canonical genre the film carries.
 const genres=[...context.genres].filter(genre=>{const key=findsGenreKey(genre);if(!key||!keys.has(key)||seen.has(key))return false;seen.add(key);return true;});
 const people=context.people?.ready?context.people.people.filter(item=>item.catalogIds.has(String(film.id))).map(item=>item.label):[];
 return {people,mechanics:[...context.mechanics].filter(id=>facets.mechanics.has(id)),moods:[...context.moods].filter(id=>facets.moods.has(id)),genres};
}
function findsEligible(film,now=nowMs(),known=watchlistIdentities(),scope=findsScope()){
 if(!film||film.id===undefined||film.id===null)return false;
 if(known.ids.has(String(film.id))||(film.tmdbId&&known.tmdb.has(String(film.tmdbId))))return false;
 const local=enrichment.films?.[String(film.id)];
 const typed=typedPersonalOf(filmEnrichmentItem(film));
 if(typed){if(typedPersonalBucket(typed)!=='new')return false;}
 else if(local&&local.actualRating!==null&&local.actualRating!==undefined)return false;
 if(!catalogPageStrong(film.prediction))return false;
 const avail=findsAvail(film,now,scope);
 if(avail)return findsPeriodAllows(avail.state,scope?.period);
 return findsShows(film,now,scope).length>0;
}
function franchiseKey(film){const base=String(film.original||film.title||'').normalize('NFKC').toLocaleLowerCase('ru').replace(/[:\-–—]/g,' ');return base.replace(/(?:^|\s)(?:part|часть|глава|chapter|episode|эпизод|vol\.?|том)\s*[\divxlc]+(?=\s|$)/gu,' ').replace(/\s(?:\d|[ivxlc]{1,5})\s*$/,' ').replace(/[^\p{L}\p{N}]+/gu,' ').trim();}
function findsSignal(film){return `${film.prediction.predictedRating.toFixed(1)}|${film.prediction.probability4Plus.toFixed(2)}`;}
function findsRank(film,now,scope){const avail=findsAvail(film,now,scope);return avail?.state==='available'?0:1;}
function findsCompare(a,b,now,scope=findsScope(),context=null){
 if(context){const ma=findsMatched(a,context),mb=findsMatched(b,context);const person=mb.people.length-ma.people.length;if(person)return person;}
 return b.prediction.predictedRating-a.prediction.predictedRating||b.prediction.probability4Plus-a.prediction.probability4Plus||findsRank(a,now,scope)-findsRank(b,now,scope)||(findsUntil(a,now,scope)??Infinity)-(findsUntil(b,now,scope)??Infinity)||String(a.title||'').localeCompare(String(b.title||''),'ru',{sensitivity:'base'})||String(a.id).localeCompare(String(b.id));}
function buildFinds(input=findsSource.films,now=nowMs(),scope=findsScope(),context=findsContext()){
 const known=watchlistIdentities();
 const candidates=(input||[]).filter(film=>findsEligible(film,now,known,scope)&&findsMatchesContext(film,context,now,scope)).sort((a,b)=>findsCompare(a,b,now,scope,context));
 const picked=[],identities=new Set(),franchises=new Map();
 for(const film of candidates){
  if(picked.length>=findsRules().cards)break;
  const identity=findsIdentity(film);if(identities.has(identity))continue;
  const key=franchiseKey(film),signal=findsSignal(film);
  if(key&&franchises.get(key)===signal)continue;
  identities.add(identity);if(key&&!franchises.has(key))franchises.set(key,signal);
  picked.push(film);
 }
 return reserveRare(picked,candidates,findsRules().cards);
}
// AIR-1274: at least one card of the block is the best eligible «rare guest». Already picked: nothing changes. Otherwise it takes a free slot, else the last (weakest) one, under the same
// identity and franchise rules; the block keeps its order.
function reserveRare(picked,candidates,limit){
 if(picked.some(isRare))return picked;
 const kept=picked.length<limit?picked:picked.slice(0,-1);
 const identities=new Set(kept.map(findsIdentity)),franchises=new Set(kept.map(film=>{const key=franchiseKey(film);return key?key+'|'+findsSignal(film):'';}));
 const rare=candidates.find(film=>isRare(film)&&!identities.has(findsIdentity(film))&&!(franchiseKey(film)&&franchises.has(franchiseKey(film)+'|'+findsSignal(film))));
 return rare?[...kept,rare]:picked;
}
function findsChannel(show){return typeof show?.channel==='string'&&show.channel.trim()?show.channel.trim():'Канал не указан';}
function findsAiring(film,now=nowMs(),scope=findsScope()){
 const avail=findsAvail(film,now,scope);
 if(avail)return findsAiringFromLifecycle(film,now,scope,avail);
 const shows=findsShows(film,now,scope);
 const live=shows.find(show=>show.start<=now&&finiteTime(show.end)!==null&&finiteTime(show.end)>now);
 if(live)return {kind:'live',text:`Сейчас в эфире · ${findsChannel(live)}`,show:live};
 const next=shows.find(show=>show.start>now);
 if(next)return {kind:'next',text:`${madridStamp(next.start)} · ${findsChannel(next)}`,show:next};
 const last=shows.filter(show=>show.start<=now).pop();
 if(!last)return {kind:'none',text:'Нет показов в текущем окне',show:null};
 return {kind:'catchup',text:`Архив · ${findsChannel(last)} · до ${madridStamp(findsUntil(film,now,scope))}`,show:last};
}
// A ready archive is always named first, even when a repeat is nearer (`catchup`); with none, a show on air (`live`) or the nearest start inside 24 hours
// (`next`) is named with when the archive is expected, and with no usable end the text says the time is unknown instead of guessing.
function findsAiringFromLifecycle(film,now,scope,avail){
 const shows=findsWindowShows(film,now,scope),lib=availabilityLib(),phase=show=>lib.showPhase({start:show.start,end:show.end},now,{runtimeMinutes:film.runtime}).phase;
 if(avail.state==='available'){
  const ready=shows.filter(show=>phase(show)==='archive'),last=ready.find(show=>show.start===avail.archiveShow.start)||ready.pop();
  return {kind:'catchup',text:`Архив · ${findsChannel(last)} · до ${madridStamp(avail.archiveUntil)}`,show:last,availability:avail};
 }
 if(avail.state==='soon'){
  // With overlapping shows the named show is the one whose effective end is `appearsAt` (the earliest), so the channel and the time always belong together;
  // with no promised hour (an unknown end) the show on air, else the nearest start, is named.
  const options={runtimeMinutes:film.runtime},candidates=shows.filter(show=>['on_air','future'].includes(phase(show)));
  const endOf=show=>lib.showPhase({start:show.start,end:show.end},now,options).end;
  const promised=avail.appearsAtKnown&&avail.appearsAt!==null?candidates.find(show=>endOf(show)===avail.appearsAt):null;
  const live=promised&&phase(promised)==='on_air'?promised:promised?null:shows.find(show=>phase(show)==='on_air'),next=promised&&phase(promised)==='future'?promised:promised?null:shows.find(show=>phase(show)==='future');
  // The line stays short: the hourglass already says «Скоро» and its label carries the expected archive time (`soonTail`), so the line never repeats it.
  if(live)return {kind:'live',text:`Сейчас в эфире · ${findsChannel(live)}`,show:live,availability:avail};
  if(next)return {kind:'next',text:`${madridStamp(next.start)} · ${findsChannel(next)}`,show:next,availability:avail};
 }
 return {kind:'none',text:'Нет показов в текущем окне',show:null,availability:avail};
}
// Similar films on the open film's page. Two sources already in memory: the loaded watchlist (`films`) and the cached
// catalog answer (`findsSource`). No second reader and no request. List filters, the Finds person check and channel
// scope do not apply. Legacy, and a pair with no person fence, matches a credit only when the id string is the same.
// Canonical matches the holder in the same role, and only when both answers are canonical at the same generation.
// A Letterboxd id and a TMDB id are not joined, and a shared name is not a match.
// A mixed, unavailable, stale or partial cast drops only the credit reason. Unknown and not_applicable execution values are not a match.
// A catalog candidate is eligible only when its own prediction passes findsStrong, before ranking or diversity.
// A shared mechanic, credit or execution value does not waive that floor, and a short catalog tail is not padded.
// A watchlist film is not held to that floor. A rewatch is watched true or an actual rating. started is not watched.
// watched null, absent or any other value is unknown and stays «В watchlist». A stored rating still wins over watched false.
function similarVerifiedIdentity(film){const tmdb=film?.tmdbId==null?'':String(film.tmdbId);return /^\d+$/.test(tmdb)&&film.canonicalIdentity==='tmdb:'+tmdb?'tmdb:'+tmdb:null;}
function similarCreditIds(people){const ids=[];for(const person of people||[]){const id=typeof person?.id==='string'?person.id:'';if(id&&!ids.includes(id))ids.push(id);}return ids;}
function similarFenceValue(value){if(value==null)return null;return typeof value==='object'?value:{state:'unavailable'};}
function similarFence(film,sourceName){
 const own=similarFenceValue(film?.personReader);
 if(own)return own;
 if(film?.typedDetail)return {state:'unavailable'};
 if(film?.catalogRoute||sourceName==='catalog'){if(findsSource?.castOverlap==='unavailable')return {state:'unavailable'};return similarFenceValue(findsSource?.personReader);}
 if(report?.castOverlap==='unavailable')return {state:'unavailable'};
 return similarFenceValue(report?.personReader);
}
function similarCreditMode(leftFilm,leftSource,rightFilm,rightSource){
 const klass=fence=>{if(!fence)return 'absent';if((fence.mode==='legacy'||fence.mode==='canonical')&&Number.isInteger(fence.generation))return fence.mode;return 'unavailable';};
 const leftFence=similarFence(leftFilm,leftSource),rightFence=similarFence(rightFilm,rightSource);
 const left=klass(leftFence),right=klass(rightFence);
 if(left==='unavailable'||right==='unavailable')return 'suppress';
 if(left==='absent'&&right==='absent')return 'legacy';
 if(left!==right||leftFence.generation!==rightFence.generation)return 'suppress';
 return left;
}
function similarRoleIds(people,mode){
 if(mode==='suppress')return null;
 if(mode==='legacy')return similarCreditIds(people);
 const ids=[];
 for(const person of people||[]){const holder=person?.holder;if(typeof holder!=='string'||!holder)return null;if(!ids.includes(holder))ids.push(holder);}
 return ids;
}
function similarCast(film,mode){
 if(mode==='canonical'&&(film?.creditsUnavailable||film?.creditsPartial||film?.creditsUnnamed))return {directors:[],actors:[]};
 const directors=similarRoleIds(film?.directors,mode),actors=similarRoleIds(film?.actors,mode);
 return directors&&actors?{directors,actors}:{directors:[],actors:[]};
}
function similarKnownExecution(execution){const out=[];if(!execution||typeof execution!=='object')return out;for(const dimension of EXECUTION_FILTERS){const value=execution[dimension.id];if(!value||value==='unknown'||value==='not_applicable'||!EXECUTION_VALUES[dimension.id]?.[value])continue;out.push(dimension.id+':'+value);}return out;}
function similarFacetBundle(fingerprint,prediction){const fresh=prediction&&!prediction.stale?prediction:null;return {mechanics:knownFacetIds(fingerprint?.plotMechanics,MECHANIC_LABELS),moods:knownFacetIds([...(fingerprint?.moodIds||[]),...(fresh?.moodIds||[])],MOOD_LABELS),execution:similarKnownExecution(fingerprint?.execution)};}
function similarNumbers(prediction){if(!prediction||prediction.stale||!Number.isFinite(prediction.predictedRating))return null;const numbers={rating:prediction.predictedRating,probability:Number.isFinite(prediction.probability4Plus)?prediction.probability4Plus:null,confidence:prediction.confidence};if(Object.hasOwn(prediction,'confidenceAssessment'))numbers.confidenceAssessment=prediction.confidenceAssessment;if(typeof prediction.fingerprintHash==='string')numbers.fingerprintHash=prediction.fingerprintHash;return numbers;}
function similarViewItem(id){const item=enrichment.films?.[String(id)];return item&&typeof item==='object'?item:null;}
function similarHasRating(item){return !!item&&item.actualRating!==null&&item.actualRating!==undefined;}
function similarRewatch(item){
 const typed=typedPersonalOf(item);
 if(typed)return typedPersonalBucket(typed)==='rewatch';
 return !!item&&(item.watched===true||similarHasRating(item));
}
function similarWatchlistView(film){const item=similarViewItem(film.id)||{},fingerprint=item.fingerprint&&typeof item.fingerprint==='object'?item.fingerprint:null;return {bundle:similarFacetBundle(fingerprint,item.prediction),prediction:similarNumbers(item.prediction),rewatch:similarRewatch(item)};}
function similarCatalogView(film){return {bundle:similarFacetBundle(film.fingerprint,film.prediction),prediction:similarNumbers(film.prediction)};}
function similarOverlap(left,right,leftPeople,rightPeople){return {mechanics:left.mechanics.filter(id=>right.mechanics.includes(id)),moods:left.moods.filter(id=>right.moods.includes(id)),execution:left.execution.filter(id=>right.execution.includes(id)),directors:leftPeople.directors.filter(id=>rightPeople.directors.includes(id)),actors:leftPeople.actors.filter(id=>rightPeople.actors.includes(id))};}
function similarTheme(overlap){return [overlap.mechanics.length,overlap.mechanics.length&&overlap.moods.length?overlap.moods.length:0,overlap.directors.length?1:0,overlap.actors.length,overlap.execution.length];}
function similarSubstantive(overlap){return overlap.mechanics.length>0||overlap.directors.length>0||overlap.actors.length>0||overlap.execution.length>0;}
function similarExecutionLabel(token){const id=String(token||'').split(':')[0],names={pace:'Похожий темп',plot_engine:'Похожий сюжетный двигатель',stakes:'Похожие ставки',payoff:'Похожая отдача',ending_quality:'Похожий финал'};if(names[id])return names[id];const dimension=EXECUTION_FILTERS.find(item=>item.id===id);return dimension?`Похоже: ${dimension.label}`:'Похожее исполнение';}
// Every option is a real overlap, strongest first. A later label is used only when every stronger tier is unavailable.
function similarOptions(overlap,fallback){
 const options=[];
 if(overlap.mechanics.length){
  const mechanics=overlap.mechanics.slice(0,2),mood=overlap.moods.length?overlap.moods[0]:null,names=mechanics.map(id=>MECHANIC_LABELS[id]).join(' и ');
  options.push(mood
   ?{kind:'mechanic_mood',signature:'mechanic_mood:'+mechanics.join('+')+':'+mood,mechanics,label:`${names} · ${MOOD_LABELS[mood]}`}
   :{kind:'mechanic',signature:'mechanic:'+mechanics.join('+'),mechanics,label:names});
 }
 if(overlap.directors.length)options.push({kind:'director',signature:'director',mechanics:[],label:'Общий режиссёр'});
 if(overlap.actors.length)options.push({kind:'actors',signature:'actors',mechanics:[],label:overlap.actors.length>1?'Общие актёры':'Общий актёр'});
 for(const token of overlap.execution)options.push({kind:'execution',signature:'execution:'+token,mechanics:[],label:similarExecutionLabel(token)});
 if(fallback)options.push({kind:'prediction',signature:'prediction',mechanics:[],label:'Подходит по прогнозу'});
 return options;
}
// Mechanic and mood first, then a person, then a plot engine. Any other execution value, and the prediction
// label, are weaker: they never replace a stronger reason and they are not a second franchise entry.
function similarReasonTier(option){
 if(option.kind==='mechanic'||option.kind==='mechanic_mood')return 0;
 if(option.kind==='director'||option.kind==='actors')return 1;
 if(option.kind==='execution')return String(option.signature).startsWith('execution:plot_engine:')?2:3;
 return 4;
}
function similarFranchiseAllows(kept,option){
 if(!kept.length)return true;
 if(similarReasonTier(option)>=3)return false;
 if(option.mechanics.some(id=>kept.some(item=>item.mechanics.includes(id))))return false;
 return !kept.some(item=>item.signature===option.signature);
}
// Diversity stays inside the strongest tier this film still has. A second mechanic label is kept before a
// director, actors or a plot engine. A generic execution value does not replace any of those, and it does not
// rescue a film whose stronger reason is already capped. The same signature stops at two.
function similarChoose(options,state,kept){
 const franchised=options.filter(option=>similarFranchiseAllows(kept,option));
 if(!franchised.length)return null;
 const grounded=franchised.some(option=>similarReasonTier(option)<=2)?franchised.filter(option=>similarReasonTier(option)<=2):franchised;
 const usable=grounded.filter(option=>(state.signatures.get(option.signature)||0)<2);
 if(!usable.length)return null;
 const best=Math.min(...usable.map(similarReasonTier));
 const tier=usable.filter(option=>similarReasonTier(option)===best);
 const unused=tier.filter(option=>!(state.signatures.get(option.signature)||0));
 return (unused.length?unused:tier)[0];
}
function similarSameFilm(source,candidate){if(String(source.id)===String(candidate.id))return true;const left=similarVerifiedIdentity(source),right=similarVerifiedIdentity(candidate);if(left&&right&&left===right)return true;const sourceTmdb=/^\d+$/.test(String(source.tmdbId||''))?String(source.tmdbId):'',candidateTmdb=/^\d+$/.test(String(candidate.tmdbId||''))?String(candidate.tmdbId):'';if(sourceTmdb&&right==='tmdb:'+sourceTmdb)return true;if(candidateTmdb&&left==='tmdb:'+candidateTmdb)return true;return false;}
function similarCompare(a,b){for(let i=0;i<a.theme.length;i++){const delta=b.theme[i]-a.theme[i];if(delta)return delta;}const rating=(b.prediction?.rating??-1)-(a.prediction?.rating??-1);if(rating)return rating;const probability=(b.prediction?.probability??-1)-(a.prediction?.probability??-1);if(probability)return probability;const until=(a.until??Infinity)-(b.until??Infinity);if(until)return until;return a.key.localeCompare(b.key,'en');}
function similarTake(sorted,limit,state){
 const picked=[];
 for(const row of sorted){
  if(picked.length>=limit)break;
  if(state.seen.has(row.key))continue;
  const franchise=franchiseKey(row.film),group=franchise?state.franchises.get(franchise)||[]:[];
  const chosen=similarChoose(row.options,state,group);
  if(!chosen)continue;
  state.seen.add(row.key);
  state.signatures.set(chosen.signature,(state.signatures.get(chosen.signature)||0)+1);
  for(const id of chosen.mechanics)state.mechanics.set(id,(state.mechanics.get(id)||0)+1);
  const next={...row,reasonKind:chosen.kind,label:chosen.label,signature:chosen.signature,mechanics:chosen.mechanics};
  picked.push(next);
  if(franchise)state.franchises.set(franchise,[...group,next]);
 }
 return picked;
}
function buildSimilar(source,now=nowMs()){
 if(!source)return [];
// A catalog page ranks from its own prediction and fingerprint, a watchlist film from the view index.
 const origin=source.catalogRoute||source.read?similarCatalogView(source):similarWatchlistView(source);
 const watchlist=[],catalog=[];
 const consider=(film,view,sourceName)=>{
  if(!film||similarSameFilm(source,film))return;
  if(!findsShows(film,now,null).length)return;
  if(sourceName==='catalog'&&!findsStrong(film.prediction))return;
  const castMode=similarCreditMode(source,source.catalogRoute?'catalog':'watchlist',film,sourceName),sourceCast=similarCast(source,castMode),candidateCast=similarCast(film,castMode);
  const overlap=similarOverlap(origin.bundle,view.bundle,sourceCast,candidateCast);
  const fallbackPrediction={predictedRating:view.prediction?.rating,probability4Plus:view.prediction?.probability,confidence:view.prediction?.confidence,stale:false};if(view.prediction&&Object.hasOwn(view.prediction,'confidenceAssessment'))fallbackPrediction.confidenceAssessment=view.prediction.confidenceAssessment;if(typeof view.prediction?.fingerprintHash==='string')fallbackPrediction.fingerprintHash=view.prediction.fingerprintHash;const substantive=similarSubstantive(overlap),fallback=!substantive&&!view.rewatch&&findsStrong(fallbackPrediction);
  if(view.rewatch&&!substantive)return;
  const options=similarOptions(overlap,fallback);if(!options.length)return;
  const verified=similarVerifiedIdentity(film);
  (sourceName==='catalog'?catalog:watchlist).push({film,source:sourceName,theme:similarTheme(overlap),prediction:view.prediction,until:findsUntil(film,now,null),key:verified||'id:'+film.id,options,badge:sourceName==='catalog'?'new':view.rewatch?'rewatch':'watchlist'});
 };
 const {consumed,unproved}=similarTmdbSets();
 for(const film of films||[])if(film.catalogOnly!==true)consider(film,similarWatchlistView(film),'watchlist');
 if(findsFresh())for(const film of findsSource.films||[]){if(similarOnWatchlist(film))continue;if(similarCatalogBlocked(film,consumed,unproved))continue;consider(film,similarCatalogView(film),'catalog');}
 watchlist.sort(similarCompare);
 catalog.sort(similarCompare);
 const state={seen:new Set(),signatures:new Map(),mechanics:new Map(),franchises:new Map()},both=watchlist.length>0&&catalog.length>0;
 const watchPicked=similarTake(watchlist,both?SIMILAR_WATCHLIST_CAP:SIMILAR_LIMIT,state);
 const catalogPicked=similarTake(catalog,both?SIMILAR_LIMIT-watchPicked.length:watchlist.length?0:SIMILAR_LIMIT,state);
 return [...watchPicked,...catalogPicked];
}
function similarOnWatchlist(film){const known=watchlistIdentities();return known.ids.has(String(film.id))||!!(film.tmdbId&&known.tmdb.has(String(film.tmdbId)));}
// A catalog row is also dropped when the enrichment view already loaded says that film, or a trusted alias of it, is watched or rated.
// The alias is the view key `tmdb_<n>`, or a Letterboxd id whose loaded programme rows and verified catalog rows agree on one TMDB id.
// Two stored TMDB ids for that Letterboxd id, or none, do not bridge it. A shared title is not an alias. This does not replace the catalog route.
function similarLidBridge(){
 const byLid=new Map(),conflicted=new Set();
 const add=(id,tmdbId)=>{
  if(id==null||tmdbId==null)return;const lid=String(id),tmdb=String(tmdbId);
  if(/^tmdb_[1-9]\d*$/.test(lid)||!/^[1-9]\d*$/.test(tmdb)||conflicted.has(lid))return;
  if(!byLid.has(lid))byLid.set(lid,tmdb);else if(byLid.get(lid)!==tmdb){byLid.delete(lid);conflicted.add(lid);}
 };
 for(const film of films||[])add(film?.id,film?.tmdbId);
 if(findsFresh())for(const film of findsSource.films||[])if(film?.tmdbId&&film.canonicalIdentity==='tmdb:'+String(film.tmdbId))add(film.id,film.tmdbId);
 return {byLid,conflicted};
}
function similarTmdbSets(){
 const bridge=similarLidBridge(),consumed=new Set(),unproved=new Set();
 for(const [id,item] of Object.entries(enrichment.films||{})){
  const typed=typedPersonalOf(item),bucket=typed?typedPersonalBucket(typed):null;
  const target=bucket==='none'?unproved:bucket==='rewatch'||!typed&&similarRewatch(item)?consumed:null;
  if(!target)continue;
  const own=/^tmdb_([1-9]\d*)$/.exec(id);
  if(own){target.add(own[1]);continue;}
  if(!bridge.conflicted.has(id)){const linked=bridge.byLid.get(id);if(linked)target.add(linked);}
 }
 return {consumed,unproved};
}
function similarConsumedTmdb(){return similarTmdbSets().consumed;}
function similarCatalogBlocked(film,consumed,unproved){
 const typed=typedPersonalOf(filmEnrichmentItem(film));
 if(typed)return typedPersonalBucket(typed)!=='new';
 if(similarRewatch(similarViewItem(film.id)))return true;
 const verified=similarVerifiedIdentity(film);
 if(!verified)return false;
 const tmdb=verified.slice(5);
 return consumed.has(tmdb)||!!unproved?.has(tmdb);
}
function similarBadge(kind){if(kind==='new')return '<span class="film-similar-badge is-new" title="Фильм вне watchlist, не новинка проката">NEW</span>';if(kind==='rewatch')return '<span class="film-similar-badge is-rewatch">Пересмотр</span>';return '<span class="film-similar-badge">В watchlist</span>';}
// A title opens the internal film page: a loaded film by its permalink (its own id when no TMDB movie is proven), a catalog-only film by `tmdb_<n>`
// when its identity is verified. Anything else stays plain text. Never a jump to TMDB.
function similarTitle(film){const title=film.title||film.original||'Фильм',loaded=(films||[]).find(item=>String(item.id)===String(film.id)),target=filmPermalinkId(loaded)||filmPermalinkId(film);if(target)return `<button type="button" class="film-similar-open" data-similar-open="${escapeHTML(target)}">${escapeHTML(title)}</button>`;return escapeHTML(title);}
function similarPoster(film){const name=film.original||film.title||'';if(typeof film.poster==='string'&&film.poster)return `<img class="poster" src="${escapeHTML(film.poster)}" alt="Постер ${escapeHTML(name)}" width="78" height="117" loading="lazy" referrerpolicy="no-referrer">`;return `<div class="poster no-poster" aria-label="Постер недоступен">${escapeHTML(String(film.year||'Кино'))}</div>`;}
// Compact badges for Finds and Similar: «МОЯ ОЦЕНКА» (actualRating) then «ПРОГНОЗ» (stored prediction). They are independent facts and each renders only when it exists:
// one fact is one badge, two facts are two, none is no `film-score-badges` at all. There is no placeholder, no dash and no reserved space; a missing value is never 0.0 and never the other number.
// The own rating of a card. Only a half-star value 0.5..5.0 counts (0, null, text or out-of-range legacy values are "no rating"). The view entry is found under the card's own id and, when the
// loaded data verifies it (`similarLidBridge`: programme rows and verified catalog rows agree on one TMDB id for a Letterboxd id), under the other spelling of the same Film. A conflicted or
// ambiguous mapping bridges nothing, two spellings that disagree on the value show nothing, and a title, year or slug is never matched. No request is made.
function ratingValue(item){const raw=item?.actualRating;if(raw===null||raw===undefined||raw===''||typeof raw==='boolean')return null;const value=Number(raw);return Number.isFinite(value)&&value>=0.5&&value<=5&&Number.isInteger(value*2)?value:null;}
let ratingBridgeCache={films:null,finds:null,fresh:null,bridge:null,lidsByTmdb:null};
function ratingBridge(){
 const finds=findsSource?.films||null,fresh=findsFresh();
 if(ratingBridgeCache.films===films&&ratingBridgeCache.finds===finds&&ratingBridgeCache.fresh===fresh&&ratingBridgeCache.bridge)return ratingBridgeCache;
 const bridge=similarLidBridge(),lidsByTmdb=new Map();
 for(const [lid,tmdb] of bridge.byLid){if(!lidsByTmdb.has(tmdb))lidsByTmdb.set(tmdb,[]);lidsByTmdb.get(tmdb).push(lid);}
 ratingBridgeCache={films,finds,fresh,bridge,lidsByTmdb};return ratingBridgeCache;
}
function ownRatingOf(film){
 if(film?.id==null)return null;
 const id=String(film.id),others=[],{bridge,lidsByTmdb}=ratingBridge(),own=/^tmdb_([1-9]\d*)$/.exec(id);
 if(own){const lids=lidsByTmdb.get(own[1])||[];if(lids.length===1&&!bridge.conflicted.has(lids[0]))others.push(lids[0]);else if(lids.length>1){const typed=typedPersonalOf(similarViewItem(id));if(typed==='malformed')return null;if(typed)return typed.rating.state==='known'?typed.rating.value:null;return ratingValue(similarViewItem(id));}}
 else if(!bridge.conflicted.has(id)&&bridge.byLid.has(id))others.push('tmdb_'+bridge.byLid.get(id));
 const keys=[id,...others],typedValues=[];
 // AIR-837 (I2 review P1.2 residual): a typed entry anywhere in the verified address set makes the typed authority
 // the only rating source — known values must agree, none/unknown/malformed yield no rating, and no legacy value is
 // recovered from another spelling. With no typed entry present the legacy agreement rule runs exactly as before.
 for(const key of keys){
  const typed=typedPersonalOf(similarViewItem(key));
  if(typed==='malformed')return null;
  if(typed)typedValues.push(typed.rating.state==='known'?typed.rating.value:null);
 }
 if(typedValues.length)return typedValues.every(value=>value===typedValues[0])?typedValues[0]:null;
 const values=keys.map(key=>ratingValue(similarViewItem(key))).filter(value=>value!==null);
 return values.length&&values.every(value=>value===values[0])?values[0]:null;
}
function scoreBadgesHTML(actual,rating,chance){
 const own=actual===null?'':`<div class="score-badge score-actual" aria-label="Моя оценка ${actual.toFixed(1)} из 5"><span>МОЯ ОЦЕНКА</span><strong>${actual.toFixed(1)}</strong></div>`;
 const forecast=Number.isFinite(rating)?`<div class="score-badge score-predicted" aria-label="Прогноз ${rating.toFixed(1)} из 5${chance===null?'':`, шанс оценки 4 и выше ${chance}%`}"><span>ПРОГНОЗ</span><strong>${rating.toFixed(1)}</strong>${chance===null?'':`<small>${chance}% на 4.0+</small>`}</div>`:'';
 return own||forecast?`<div class="film-score-badges">${own}${forecast}</div>`:'';
}
function similarScoreBadges(row){
 const prediction=row.prediction,chance=prediction&&Number.isFinite(prediction.probability)?Math.round(prediction.probability*100):null;
 return scoreBadgesHTML(ownRatingOf(row.film),prediction?prediction.rating:null,chance);
}
// ADR 0322: the tag of `/films` and the filmography (`PersonPage.rareHTML`): `rare` with a current or upcoming show, read from the lifecycle this card already shows.
function similarRare(film,airing){const state=airing.availability?.state,programme=state==='available'?'archive':state;return typeof PersonPage==='undefined'?'':PersonPage.rareHTML({rarity:film.rarity,programme});}
function similarCard(row,now){
 const film=row.film,catalog=row.source==='catalog',scores=similarScoreBadges(row),airing=findsAiring(film,now,null);
 const year=film.year?String(film.year):'Год не указан',runtime=Number(film.runtime)>0?` · ${Math.round(Number(film.runtime))} мин`:'';
 const original=film.original&&film.original!==film.title?`<p class="original">${escapeHTML(film.original)}</p>`:'';
 const genres=(film.genres||[]).filter(Boolean);
 const both=scores.includes('score-actual')&&scores.includes('score-predicted');
 return `<article class="film-similar-card ${catalog?'is-catalog':'is-watchlist'}${scores?both?' has-both-scores':' has-score':''}" data-similar-source="${row.source}" data-similar-id="${escapeHTML(String(film.id))}">${scores}<div class="film-head"><div class="film-similar-poster">${catalog&&catalogIsDiscoveryNew(film)?similarBadge('new'):''}${soonBadge(film,{now,shows:findsWindowShows(film,now,null)})}${similarPoster(film)}</div><div class="film-info"><h3>${similarTitle(film)}${letterboxdLink(film,{catalog})}</h3>${original}<span class="film-year">${escapeHTML(year)}${runtime}</span>${countriesLine(film)}${genres.length?`<div class="film-tags">${genres.map(escapeHTML).join(' · ')}</div>`:''}${similarRare(film,airing)}${catalog?'':similarBadge(row.badge)}</div></div><p class="film-similar-airing">${escapeHTML(airing.text)}</p><p class="film-similar-reason">${escapeHTML(row.label)}</p></article>`;
}
// The last markup written into #film-similar-cards. An identical refresh keeps that DOM, so a focused title stays focused.
let similarMarkup='';
function similarFocusTarget(node){const card=node?.closest?.('.film-similar-card');if(!card)return null;if(node.dataset?.similarOpen)return {kind:'open',id:node.dataset.similarOpen};return null;}
function similarRestoreFocus(cards,target){if(!target||typeof cards.querySelectorAll!=='function')return;const next=target.kind==='open'?[...cards.querySelectorAll('[data-similar-open]')].find(node=>node.dataset.similarOpen===target.id):null;next?.focus?.();}
function renderSimilar(now=nowMs()){const section=$('#film-similar');if(!section)return [];const film=currentFilm(),picks=film?buildSimilar(film,now):[];section.hidden=picks.length===0;const cards=$('#film-similar-cards');if(cards){const html=picks.map(row=>similarCard(row,now)).join('');if(similarMarkup!==html){const active=document.activeElement,target=active&&cards.contains?.(active)?similarFocusTarget(active):null;cards.innerHTML=html;similarMarkup=html;if(target)similarRestoreFocus(cards,target);}}return picks;}
function findsLabels(film){
 const mechanics=(film.fingerprint?.plotMechanics||[]).filter(id=>MECHANIC_LABELS[id]).map(id=>MECHANIC_LABELS[id]);
 const moods=[...new Set([...(film.prediction?.moodIds||[]),...(film.fingerprint?.moodIds||[])])].filter(id=>MOOD_LABELS[id]).map(moodLabel);
 const out=[];if(mechanics[0])out.push(mechanics[0]);if(moods[0])out.push(moods[0]);if(out.length<2&&mechanics[1])out.push(mechanics[1]);if(out.length<2&&moods[1])out.push(moods[1]);
 return out.slice(0,2);
}
function findsMatchText(film,context){const matched=findsMatched(film,context);const facets=[...matched.mechanics.map(id=>MECHANIC_LABELS[id]),...matched.moods.map(moodLabel),...matched.genres].slice(0,3);return [...matched.people,...facets].join(' · ');}
function findsCard(film,now=nowMs(),scope=findsScope(),context=null){
 const p=film.prediction,scores=scoreBadgesHTML(ownRatingOf(film),p?.predictedRating,chance4Plus(p)),airing=findsAiring(film,now,scope),labels=findsLabels(film),match=findsMatchText(film,context),chance=chance4Plus(p),view=filmTitleView(film),original=film.original&&film.original!==view.text?film.original:'';
 const poster=film.poster?`<img class="poster" src="${escapeHTML(film.poster)}" alt="Постер ${escapeHTML(film.original||film.title||'')}" width="78" height="117" loading="lazy" referrerpolicy="no-referrer">`:`<div class="poster no-poster" aria-label="Постер недоступен">${escapeHTML(String(film.year||'Кино'))}</div>`;
 const title=filmLinkHTML(film,filmTitleHTML(film));
 return `<article class="finds-card${scores.includes('score-actual')&&scores.includes('score-predicted')?' has-both-scores':''}" data-finds-film="${escapeHTML(film.id)}">${scores}<div class="film-head"><div class="finds-poster">${catalogIsDiscoveryNew(film)?'<span class="finds-badge" title="Находка вне твоего watchlist" aria-label="Находка вне watchlist">NEW</span>':''}${airing.availability?.state==='soon'?soonBadge(film,{now,shows:findsWindowShows(film,now,scope)}):''}${poster}</div><div class="film-info"><h3>${title}${letterboxdLink(film,{catalog:true})}</h3>${original?`<p class="original">${escapeHTML(original)}</p>`:''}<span class="film-year">${escapeHTML(String(film.year||'Год не указан'))}${Number(film.runtime)>0?` · ${Math.round(Number(film.runtime))} мин`:''}</span>${countriesLine(film)}<div class="film-tags">${(film.genres||[]).map(escapeHTML).join(' · ')}</div>${rareMark(film)}</div></div>${labels.length?`<div class="film-moods finds-labels">${labels.map(label=>`<span>${escapeHTML(label)}</span>`).join('')}</div>`:''}${match?`<p class="finds-match">Совпадает с фильтрами: ${escapeHTML(match)}</p>`:''}<p class="finds-airing" data-airing="${airing.kind}">${escapeHTML(airing.text)}</p>${findsActions(film)}</article>`;
}
function findsActions(film){return `<div class="finds-actions">${startedButton(film)+bellHTML(film)}</div>`;}
function onFindsClick(event){
 const opener=event.target.closest?.('a.film-open');
 if(opener){if(!plainFilmActivation(event))return;event.preventDefault?.();openFilm(opener.dataset?.filmId||filmIdFromLocation(opener.href||''));return;}
 const started=event.target.closest('[data-started-id]');if(started){toggleStarted(started.dataset.startedId);return;}
}
// The cached catalog answer is usable only for the generation the loaded programme is on. A generation change with no catalog
// answer for it yet (or a 409 while the new generation is still copying) hides the section instead of showing the old shows.
function findsFresh(){const run=report?.runId??null;return !!findsSource.ready&&!!findsSource.programmeRunId&&!!run&&findsSource.programmeRunId===run;}
const FINDS_PERIOD_LABELS={archive:'архив',soon:'скоро'};
function findsTitle(scope){return !scope?.channels?'Находки':scope.channels.size>1?'Находки на выбранных каналах':'Находки на выбранном канале';}
function findsCaption(count,scope,contextual=false){
 if(!count)return '';
 const filters=contextual?' по выбранным фильтрам':'';
 if(!scope)return contextual?`${count} ${filmWord(count)} вне watchlist по выбранным фильтрам: сильный прогноз и реальный показ`:`${count} ${filmWord(count)} вне watchlist: сильный прогноз и реальный показ`;
 const period=FINDS_PERIOD_LABELS[normalizePeriod(scope.period)];
 if(!scope.channels)return `${count} ${filmWord(count)} вне watchlist${filters}${period?` · ${period}`:''}`;
 const channels=[...scope.channels].sort((a,b)=>a.localeCompare(b,'ru')).join(', ');
 return `${count} ${filmWord(count)} вне watchlist${filters} с показом на ${scope.channels.size>1?'каналах':'канале'} ${channels}${period?` · ${period}`:''}`;
}
// With a channel, period or other filter the finds follow, the watchlist grid and the finds are two sections of one query: the grid
// gets its own heading, an empty section is not shown, and the shared empty state appears only when both sections are empty.
let resultsView={visible:0,valid:true};
function syncResultSections(findsCount,findsExplained){
 const scoped=!!findsScope()||findsContextActive(findsContext());
 const heading=$('#watchlist-title');if(heading){
  const catalogVisible=(typeof visibleFilms==='function'?visibleFilms():[]).some(film=>film.catalogOnly);
  heading.textContent=catalogVisible?'Из программы':'Из watchlist';
  heading.hidden=!(scoped&&resultsView.valid&&resultsView.visible>0);
 }
 const empty=$('#empty');if(empty)empty.hidden=resultsView.visible>0||!resultsView.valid||scoped&&findsCount>0||!!findsExplained;
}
function renderFinds(now=nowMs()){
 const node=$('#finds');if(!node){syncResultSections(0);return [];}
 syncFindsPeople();
 const scope=findsScope(),context=findsContext();
 const list=findsFresh()?buildFinds(findsSource.films,now,scope,context):[];
 const person=context.people,blocked=!context.valid||context.viewing==='rewatch'||context.startedOnly&&!startedIds.size;
 const shown=!!(person?.active&&findsFresh()&&!blocked);
 const pending=shown&&person.pending;
 // AIR-1051: with «Особо жду» on and its list unread, the Finds route refuses too; the page already says why, so no second «каталог недоступен» hides that message.
 const catalogUnavailable=findsSource.error&&!findsSource.ready&&!(context.anticipatedOnly&&anticipatedState()!=='ready')&&!rarityGap();
 // AIR-1051: a refused or failed «Особо жду» read leaves the earlier page, which may be uncut and so only client-narrowed: it is never shown as the complete filtered result.
 const anticipatedPartial=context.anticipatedOnly&&anticipatedState()==='ready'&&findsSource.error&&findsSource.ready;
 // The same for «Редкие гости» (ADR 0322 §4): a failed rare=1 read is never an empty or a complete list.
 const rarePartial=context.rareOnly&&findsSource.error&&findsSource.ready;
 const listsPartial=context.lists?.size>0&&findsSource.error&&findsSource.ready;
 const status=catalogUnavailable?'<p class="finds-person-status" role="alert">Каталог сейчас недоступен. Это не пустой список.</p>':anticipatedPartial?'<p class="finds-person-status" role="alert">Не удалось обновить «Находки» по фильтру «Особо жду». Список может быть неполным.</p>':rarePartial?'<p class="finds-person-status" role="alert">Не удалось обновить «Находки» по фильтру «Редкие гости». Список может быть неполным.</p>':listsPartial?'<p class="finds-person-status" role="alert">Не удалось обновить «Находки» по спискам. Список может быть неполным.</p>':!shown?'':person.reason==='checking'?'<p class="finds-person-status" role="status">Проверяем фильмы этого человека…</p>':person.reason==='error'?'<p class="finds-person-status" role="alert">Не удалось проверить фильмы этого человека. Список watchlist не изменён.</p>':person.reason==='refused'?'<p class="finds-person-status" role="status">Связь этого человека с каталогом не подтверждена. Список watchlist не изменён.</p>':person.ready&&list.length===0?'<p class="finds-person-status" role="status">В «Находках» нет подходящих фильмов этого человека. Список watchlist не изменён.</p>':'';
 if(typeof node.setAttribute==='function')node.setAttribute('aria-busy',pending?'true':'false');
 node.hidden=list.length===0&&!status;
 const title=$('#finds-title');if(title)title.textContent=findsTitle(scope);
 const cards=$('#finds-cards');if(cards)cards.innerHTML=status+list.map(film=>findsCard(film,now,scope,context)).join('');
 const caption=$('#finds-caption');if(caption)caption.textContent=findsCaption(list.length,scope,findsContextActive(context));
 syncResultSections(list.length,!!status);
 renderSimilar(now);
 return list;
}
// AIR-586: `signal` (the large read's turn) cancels the request, the Retry-After wait and the retry alike.
async function fetchUserRead(url,{signal}={}){
 const init=signal?{signal}:undefined;
 let response=await fetch(url,init);
 const retry=response.status===503&&typeof response.headers?.get==='function'?response.headers.get('Retry-After'):null;
 if(retry==null)return response;
 const parsed=Number(retry),ms=Math.min(2000,Math.max(0,Number.isFinite(parsed)?parsed*1000:400));
 await new Promise((resolve,reject)=>{
  const timer=setTimeout(resolve,ms);
  if(signal&&typeof signal.addEventListener==='function')signal.addEventListener('abort',()=>{clearTimeout(timer);reject(new Error('aborted'));},{once:true});
 });
 return fetch(url,init);
}
function catalogAvailableUrl(){
 const params=urlForState('https://iptv.local/').searchParams.toString();
 return params?'/api/catalog/available?'+params:'/api/catalog/available';
}
function enrichmentViewUrl(){
 const params=urlForState('https://iptv.local/').searchParams.toString();
 return params?'/api/enrichment/view?'+params:'/api/enrichment/view';
}
let catalogFilterKey=null,enrichmentFilterKey=null;
function loadCatalog(){return heavyTurn('catalog',signal=>loadCatalogNow(signal));}
async function loadCatalogNow(signal){
 if(findsLoading)return 'busy';
 findsLoading=true;findsListsStale=false;
 const wanted=filterStateKey(state);
 try{
  const response=await fetchUserRead(catalogAvailableUrl(),{signal});
  if(!response.ok)throw new Error();
  const data=await response.json();
  if(!data||!Array.isArray(data.films))throw new Error();
  const personFence=data.personReader;
  findsSource={films:data.films,finds:data.finds||null,programmeRunId:data.programmeRunId??null,generatedAt:data.generatedAt??null,ready:true,error:false,personReader:personFence==null?null:(typeof personFence==='object'?personFence:{state:'unavailable'}),castOverlap:data.castOverlap==='unavailable'?'unavailable':null};
  catalogFilterKey=wanted;
  renderFinds();
  return true;
 }catch{
  // A failed refresh keeps the previous answer only while the programme stays on that answer's generation (findsFresh); eligibility is never invented on the client.
  findsSource={...findsSource,error:true};
  catalogFilterKey=wanted;
  renderFinds();
  return false;
 }finally{findsLoading=false;if(findsListsStale)loadCatalog();}
}

function render(){
  // AIR-1321: a page that skipped the programme shows Home as a first load does until it arrives, not as an empty result.
  if(programmeSkipped&&!report&&!programmeRefreshError&&!filmScreen)return;
  const validYear = Number.isInteger(state.from)&&Number.isInteger(state.to)&&state.from>=1900&&state.to<=MAX_YEAR&&state.from<=state.to;
  const validRuntime = state.maxRuntime===null||(Number.isInteger(state.maxRuntime)&&state.maxRuntime>0);
  const valid=validYear&&validRuntime;
  $('#year-error').hidden=validYear;$('#runtime-error').hidden=validRuntime;
  document.querySelectorAll('[data-year-from]').forEach(b=>b.setAttribute('aria-pressed',String(validYear&&state.from===Number(b.dataset.yearFrom)&&state.to===(b.dataset.yearTo==='current'?MAX_YEAR:Number(b.dataset.yearTo)))));
  document.querySelectorAll('[data-runtime-max]').forEach(b=>b.setAttribute('aria-pressed',String(validRuntime&&state.maxRuntime===(b.dataset.runtimeMax==='any'?null:Number(b.dataset.runtimeMax)))));
  document.querySelectorAll('[data-viewing]').forEach(b=>{b.setAttribute('aria-pressed',String(b.dataset.viewing===state.viewing));b.disabled=b.dataset.viewing!=='any'&&!ratingsLoaded;});
  document.querySelectorAll('[data-min-prediction]').forEach(b=>{b.setAttribute('aria-pressed',String(state.minPrediction===(b.dataset.minPrediction==='any'?null:Number(b.dataset.minPrediction))));b.disabled=b.dataset.minPrediction!=='any'&&!ratingsLoaded;});
  document.querySelectorAll('[data-min-probability]').forEach(b=>{b.setAttribute('aria-pressed',String(state.minProbability===(b.dataset.minProbability==='any'?null:Number(b.dataset.minProbability))));b.disabled=b.dataset.minProbability!=='any'&&!ratingsLoaded;});
  // A rating of an old link or scenario has its own segment, shown only while it is the chosen one.
  document.querySelectorAll('[data-my-rating]').forEach(b=>{const value=b.dataset.myRating==='any'?null:b.dataset.myRating,selected=state.myRating===value;b.setAttribute('aria-pressed',String(selected));b.hidden=value!==null&&!MY_RATING_CHOICES.includes(value)&&!selected;b.disabled=value!==null&&!ratingsLoaded;});
  for(const [selector,on] of [['#include-unscheduled',state.includeUnscheduled],['#started-only',state.startedOnly],['#last-chance-only',state.lastChanceOnly],['#anticipated-only',state.anticipatedOnly],['#rare-only',state.rareOnly]])$(selector).setAttribute('aria-checked',String(!!on));
  // AIR-1273: offered only while the answers carry rarity; a filter already on (an address, a preset) stays reachable so it can be turned off.
  const rareSwitch=$('#rare-only');if(rareSwitch)rareSwitch.hidden=!state.rareOnly&&!rarityAvailable();
  const selectedFilters=[state.includeUnscheduled,state.startedOnly,state.lastChanceOnly,state.anticipatedOnly,state.rareOnly,state.lists?.size,state.viewing!=='any',state.minPrediction!==null,state.minProbability!==null,state.myRating!==null,state.directors,state.actors,state.genres.size,state.countries.size,state.mechanics.size,state.moods.size,state.channels.size,executionActive(),state.from!==1900||state.to!==MAX_YEAR,state.maxRuntime!==null].filter(Boolean).length;
  $('#filter-summary').textContent = selectedFilters ? `выбрано: ${selectedFilters}` : 'Все фильмы';
  // «Сбросить» also clears the search, the period and the order, so it stays usable while the address still carries any of them.
  if(typeof FilterUI!=='undefined')FilterUI.paintReset($('#reset'),selectedFilters,!selectedFilters&&!APP_QUERY_KEYS.some(key=>urlForState(window.location.href).searchParams.has(key)));
 if(typeof syncFacetPickers==='function')syncFacetPickers();
  ['#year-from','#year-to'].forEach(s=>$(s).setAttribute('aria-invalid',String(!validYear)));
  $('#runtime-max').setAttribute('aria-invalid',String(!validRuntime));
  const filtered=valid?films.filter(eligible):[];
  // AIR-1051: with «Особо жду» on and the list not read, the counters and the result are unknown, not zero.
  const anticipatedGap=state.anticipatedOnly&&anticipatedState()!=='ready'?anticipatedState():null;
  const rareGap=rarityGap();
  const listsGap=listsGapState();
  for(const p of ['all','archive','soon'])$(`#count-${p}`).textContent=anticipatedGap||rareGap||listsGap?'—':filtered.filter(f=>countedScope(f,p)).length;
  document.querySelectorAll('[data-period]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.period===state.period)));
  const visible=valid?visibleFilms():[];
  $('#movies').innerHTML=visible.map(card).join('');
  renderShortlist(visible,valid);
  resultsView={visible:visible.length,valid};
  const filterKey=filterStateKey(state);
  // AIR-1321: a screen that shows nothing of them does not read them again for a restored filter; Home does when it is painted.
  if(typeof pageReads!=='function'||pageReads()!=='none'){
   if(catalogFilterKey!==null&&catalogFilterKey!==filterKey)loadCatalog();
   if(enrichmentFilterKey!==null&&enrichmentFilterKey!==filterKey)loadEnrichment();
  }
  renderFinds();
  armSoonTick();
  // A rating-based filter restored before the ratings arrive is not an empty result: say they are loading (AIR-585).
  const ratingsPending=!ratingsLoaded&&!enrichmentUnavailable&&(state.myRating!==null||state.viewing!=='any'||state.minPrediction!==null||state.minProbability!==null);
  // AIR-586: before a first programme was read, a failed read is not an empty programme: the count and the empty state say it did not load.
  const programmeMissing=!programmeReady&&programmeRefreshError;
  const emptyTitle=$('#empty h2');if(emptyTitle)emptyTitle.textContent=programmeMissing?'Программа не загрузилась':anticipatedGap?(anticipatedGap==='loading'?'Загружаем список «Особо жду»…':'Не удалось прочитать список «Особо жду»'):rareGap?'Фильтр «Редкие гости» сейчас недоступен':listsGap?(listsGap==='loading'?'Загружаем списки…':'Не удалось прочитать списки'):ratingsPending?'Загружаем оценки и прогнозы…':'Таких фильмов не найдено';
  const emptyCopy=$('#empty p');if(emptyCopy)emptyCopy.textContent=programmeMissing?'Повторим автоматически. Это не пустая программа.':anticipatedGap?(anticipatedGap==='loading'?'Фильтр применится, как только список загрузится.':'Фильтр не применён к программе. Это не пустой список: обнови страницу или выключи фильтр.'):rareGap?'Это не пустой список: выключи фильтр, чтобы увидеть программу.':listsGap?(listsGap==='loading'?'Фильтр применится, как только списки загрузятся.':'Фильтр по спискам не применён. Это не пустой список: обнови страницу или сними выбор списков.'):ratingsPending?'Фильтр по оценкам применится, как только они загрузятся.':enrichmentUnavailable&&!ratingsLoaded?'Прогнозы сейчас недоступны. Это не пустая коллекция.':blackZone()&&state.lastChanceOnly?'Последний шанс сейчас не к чему применить: доступных показов нет.':state.anticipatedOnly?'«Особо жду» отбирает только фильмы, которые уже есть на главной странице. Остальные отмеченные фильмы открываются на своей странице.':'Измени название, выбери другой жанр или расширь диапазон лет.';
  updateProgrammeStatus();
  const shows=visible.reduce((n,f)=>n+periodShows(f).length,0);
  $('#result-count').textContent=programmeMissing?'Программа временно недоступна':anticipatedGap?(anticipatedGap==='loading'?'Загружаем «Особо жду»…':'Список «Особо жду» недоступен'):rareGap?'Фильтр «Редкие гости» недоступен':listsGap?(listsGap==='loading'?'Загружаем списки…':'Фильтр по спискам недоступен'):valid?`${visible.length} ${filmWord(visible.length)} · ${shows} ${showWord(shows)}`:!validYear?'Проверь диапазон лет':'Проверь длительность';
  const sortBox=$('#sort');if(sortBox)sortBox.value=state.sort;
 syncSearchControls();
  syncUrl();
  rememberMain();
  // AIR-935: the programme's search box is the catalog's input too; before the first URL restore `state.query` is not yet the URL's, so only the input event feeds it then.
  if(urlReady&&!filmScreen&&!eventsScreen)catalogSearch?.sync(state.query);
  if(filmScreen)renderFilmShell();
  noteTimeView(valid?visible:[]);
  return {period:state.period,query:state.query,genres:[...state.genres],countries:[...state.countries],mechanics:[...state.mechanics],moods:[...state.moods],years:[state.from,state.to],maxRuntime:state.maxRuntime,minPrediction:state.minPrediction,minProbability:state.minProbability,myRating:state.myRating,films:visible.map(f=>({id:f.id,title:f.title,year:f.year,shows:periodShows(f)}))};
}
function reset(){state.shortlistMode='available';state.viewing='any';state.minPrediction=null;state.minProbability=null;state.myRating=null;state.includeUnscheduled=false;state.startedOnly=false;state.lastChanceOnly=false;state.rareOnly=false;state.lists.clear();for(const key of ['directors','actors']){state[key]='';$('#'+key+'-input').value='';$('#'+key+'-options').hidden=true;$('#'+key+'-input').setAttribute('aria-expanded','false');}state.period='all';state.sort='personal';state.sortExplicit=false;state.anticipatedOnly=false;state.query='';state.searchScopes=defaultSearchScopes();state.genres.clear();state.countries.clear();state.mechanics.clear();state.moods.clear();state.channels.clear();for(const selected of Object.values(state.execution))selected.clear();for(const kind of [...openFacets])setFacetOpen(kind,false);state.from=1900;state.to=MAX_YEAR;state.maxRuntime=null;$('#year-from').value=1900;$('#year-to').value=MAX_YEAR;$('#runtime-max').value='';render();rememberMain(true);}
function applyFilters(input){
 if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Expected a filters object');
 if(input.includeUnscheduled!==undefined&&typeof input.includeUnscheduled!=='boolean')throw new Error('Invalid watchlist scope');
 if(input.lastChanceOnly!==undefined&&typeof input.lastChanceOnly!=='boolean')throw new Error('Invalid last-chance filter');
 if(input.viewing!==undefined&&!['any','new','rewatch'].includes(input.viewing))throw new Error('Invalid viewing filter');
 if(input.minPrediction!==undefined&&![null,3.5,4,4.5].includes(input.minPrediction))throw new Error('Invalid prediction threshold');
 if(input.minProbability!==undefined&&![null,0.5,0.7,0.85].includes(input.minProbability))throw new Error('Invalid probability threshold');
 if(input.myRating!==undefined&&![null,...MY_RATING_CHOICES].includes(input.myRating))throw new Error('Invalid own rating filter');
 if(input.query!==undefined&&typeof input.query!=='string')throw new Error('Invalid search query');
 if(input.period!==undefined&&!normalizePeriod(input.period))throw new Error('Invalid period');
 if(input.genres!==undefined&&(!Array.isArray(input.genres)||input.genres.some(g=>!genres.includes(g))))throw new Error('Invalid genre');
 if(input.countries!==undefined&&(!Array.isArray(input.countries)||input.countries.some(code=>!/^[A-Z]{2}$/.test(code))))throw new Error('Invalid country');
 if(input.mechanics!==undefined&&(!Array.isArray(input.mechanics)||input.mechanics.some(m=>!mechanics.includes(m))))throw new Error('Invalid mechanic');
 if(input.moods!==undefined&&(!Array.isArray(input.moods)||input.moods.some(m=>!moods.includes(m))))throw new Error('Invalid mood');
 const from=input.from??state.from,to=input.to??state.to,maxRuntime=input.maxRuntime===undefined?state.maxRuntime:input.maxRuntime;
 if(!Number.isInteger(from)||!Number.isInteger(to)||from<1900||to>MAX_YEAR||from>to)throw new Error('Invalid year range');
 if(maxRuntime!==null&&(!Number.isInteger(maxRuntime)||maxRuntime<1))throw new Error('Invalid maximum runtime');
 state.includeUnscheduled=input.includeUnscheduled??state.includeUnscheduled;
 state.lastChanceOnly=input.lastChanceOnly??state.lastChanceOnly;
 state.viewing=input.viewing??state.viewing;
 state.minPrediction=input.minPrediction===undefined?state.minPrediction:input.minPrediction;
 state.minProbability=input.minProbability===undefined?state.minProbability:input.minProbability;
 state.myRating=input.myRating===undefined?state.myRating:input.myRating;
 // «Просмотрено: нет» and a rating exclude each other, as on «Фильмы»: the one the call names clears the other.
 if(input.viewing==='new'&&input.myRating===undefined)state.myRating=null;
 if(input.myRating&&input.viewing===undefined&&state.viewing==='new')state.viewing='any';
 state.query=input.query??state.query;
 state.period=input.period===undefined?state.period:normalizePeriod(input.period);state.genres=new Set(input.genres??state.genres);state.countries=new Set(input.countries??state.countries);state.mechanics=new Set(input.mechanics??state.mechanics);state.moods=new Set(input.moods??state.moods);
 state.from=from;state.to=to;state.maxRuntime=maxRuntime;
 $('#year-from').value=from;$('#year-to').value=to;$('#runtime-max').value=maxRuntime??'';
 return render();
}
const LIVE_REFRESH_MS=60000;
let programmeKey='',programmeSeen=false,programmeReady=false,programmeLoading=false;
let enrichmentKey='',enrichmentLoading=false,footerReady=false,footerLoading=false,footerReadAt=0;
let liveTimer=null,liveHandlers=null,liveRunning=false,livePending=false,liveCoalesced=false,controlsReady=false;
function setYearBounds(followValue){
 const yearTo=$('#year-to'),yearFrom=$('#year-from'),yearError=$('#year-error');
 if(yearTo){yearTo.max=MAX_YEAR;if(followValue)yearTo.value=state.to;}
 if(yearFrom)yearFrom.max=MAX_YEAR;
 if(yearError)yearError.textContent=`Укажи годы от 1900 до ${MAX_YEAR}; «от» не должно быть больше «до».`;
}
function syncPeopleSources(){
 for(const key of ['directors','actors']) peopleSources[key]=(report.people?.[key]||[]).slice().sort((a,b)=>String(a.name||'').localeCompare(String(b.name||''),'ru',{sensitivity:'base'}));
}
function refreshGenreOptions(){
 const names=new Set();
 for(const film of films) for(const genre of film.genres||[]) names.add(genre);
 genres=[...new Set([...[...names].sort((a,b)=>a.localeCompare(b,'ru')),...state.genres])];
}
let gridTimeKey='',shortTimeKey='',statusTimeKey='';
function showBucket(show){return isFuture(show)?'f':isArchive(show)?'a':'x';}
function gridTimeKeyOf(visible){const model=viewingWindow();const counts=['archive','soon'].map(period=>films.filter(film=>eligible(film)&&countedScope(film,period)).length).join(',');return visible.map(film=>`${film.id}:${filmLifecycle(film).avail?.state||'-'}:${isLastChance(film)?1:0}:${(film.shows||[]).map(show=>`${showStart(show)}:${showBucket(show)}`).join(',')}`).join('|')+`|${model.black?1:0}|${counts}`;}
function shortTimeKeyOf(visible){return ['available','soon'].map(mode=>buildShortlist(visible,mode).map(item=>`${item.film.id}:${item.availability.state}:${item.availability.kind}:${item.availability.show?.start??''}:${item.availability.show?.end??''}:${item.availability.avail?.appearsAt??''}`).join(',')).join(';');}
function noteTimeView(visible=visibleFilms()){gridTimeKey=gridTimeKeyOf(visible);shortTimeKey=shortTimeKeyOf(visible);statusTimeKey=JSON.stringify(programmeStatus());}
function refreshTimeSensitiveView(){
 if(!report)return;
 const visible=visibleFilms(),grid=gridTimeKeyOf(visible),short=shortTimeKeyOf(visible),status=JSON.stringify(programmeStatus());
 if(grid!==gridTimeKey){renderPreservingScroll();return;}
 if(short!==shortTimeKey){shortTimeKey=short;renderShortlist(visible);}
 if(status!==statusTimeKey){statusTimeKey=status;updateProgrammeStatus();}
}
function installProgramme(data){
 const key=JSON.stringify(data);
 if(programmeSeen&&key===programmeKey)return false;
 const previousMax=MAX_YEAR,followYear=!programmeSeen||state.to===previousMax;
 programmeSeen=true;programmeKey=key;report=data;
 ({start:WINDOW_START,cutoff:CUTOFF,end:WINDOW_END}=programmeWindow(report));
 const shape=(f,catalog)=>({...f,genres:f.genres?.length?f.genres:['Жанр не указан'],shows:(f.shows||[]).map(s=>({...s,offset:(s.start-CUTOFF)/3600000})),catalogOnly:!!catalog,onWatchlist:catalog?false:f.onWatchlist!==false});
 const members=(report.films||[]).map(f=>shape(f,false));
 films=members;
 MAX_YEAR=Math.max(previousMax,...films.map(f=>Number(f.year)||0));
 if(followYear)state.to=MAX_YEAR;
 setYearBounds(followYear);
 genres=[...new Set(films.flatMap(f=>f.genres))].sort((a,b)=>a.localeCompare(b,'ru'));
 syncPeopleSources();
 return true;
}
function renderPreservingScroll(){
 const y=window.scrollY||0;
 const activity=document.querySelector('.activity-scroll');
 const top=activity?activity.scrollTop:0;
 const open=typeof document.querySelectorAll==='function'?[...document.querySelectorAll('#movies details[open]')].map(node=>({id:node.closest?.('article')?.dataset?.filmId,kind:String(node.className||'').includes('film-synopsis')?'film-synopsis':'more'})):[];
 render();
 if(activity)activity.scrollTop=top;
 if(typeof window.scrollTo==='function')window.scrollTo(0,y);
 for(const item of open){if(!item.id)continue;const card=document.querySelector(`#movies article[data-film-id="${String(item.id).replace(/"/g,'')}"]`);const node=card?.querySelector?.(`details.${item.kind}`);if(node)node.open=true;}
}
function showProgrammeUnavailable(error){
 programmeRefreshError=true;renderRefreshNote();
 if(filmScreen)renderFilmShell();
 $('#result-count').textContent='Программа временно недоступна';
 const message=error?.message===PROGRAMME_NOT_READY||error?.message===PROGRAMME_TIMED_OUT?error.message:PROGRAMME_FAILED;
 const updated=$('#snapshot-updated');if(updated)updated.textContent=message;else if($('#snapshot'))$('#snapshot').textContent=message;
 const badge=$('#connection-badge');if(badge){badge.textContent='Ошибка обновления';badge.title='Программу не удалось загрузить. Это не статус сохранённого окна.';badge.classList?.remove('is-ok','is-warning','is-critical');badge.classList?.add('is-error');}
}
async function registerModelTool(){
 if(document.modelContext?.registerTool){try{await document.modelContext.registerTool({name:'filter_watchlist_programme',title:'Фильтровать кинопрограмму',description:'Apply title search, genre, plot mechanics, mood, year, runtime, prediction, probability, own Letterboxd rating, last-chance and broadcast period filters. Selected genres, mechanics and moods must all be on a film; filter groups combine with AND. Returns the visible films and broadcasts.',inputSchema:{type:'object',properties:{includeUnscheduled:{type:'boolean',description:'Include watchlist films with no broadcasts in the saved EPG window'},lastChanceOnly:{type:'boolean',description:'Only films with less than eight hours before their last known showing leaves the 72-hour archive window'},viewing:{type:'string',enum:['any','new','rewatch'],description:'Filter by absence or presence of a personal Letterboxd rating'},minPrediction:{type:['number','null'],enum:[null,3.5,4,4.5],description:'Minimum saved predicted rating; null removes the filter'},minProbability:{type:['number','null'],enum:[null,0.5,0.7,0.85],description:'Minimum saved probability of a 4.0+ rating; null removes the filter'},myRating:{type:['string','null'],enum:[null,'4','3','low','none'],description:'Own Letterboxd rating: 4 is 4 and above, 3 is 3 to 3.5, low is up to 2.5, none is watched without a rating; unknown facts match none of them; null removes the filter'},query:{type:'string',description:'Text matched only against the search scopes currently selected on the page. Titles are the default.'},period:{type:'string',enum:['all','archive','soon','future'],description:'all: archive and soon together; archive: films with a ready recording; soon: films with no ready recording that are on air or start in the next 24 hours; future is the old name of soon'},genres:{type:'array',items:{type:'string',enum:genres}},countries:{type:'array',items:{type:'string'},description:'ISO 3166-1 codes, any of them.'},mechanics:{type:'array',items:{type:'string',enum:Object.keys(MECHANIC_LABELS)}},moods:{type:'array',items:{type:'string'},description:'Canonical mood IDs currently offered by the page'},from:{type:'integer',minimum:1900,maximum:MAX_YEAR},to:{type:'integer',minimum:1900,maximum:MAX_YEAR},maxRuntime:{type:['integer','null'],minimum:1,description:'Maximum film runtime in minutes; null removes the runtime filter'}},additionalProperties:false},annotations:{readOnlyHint:false,untrustedContentHint:false},execute:applyFilters});}catch(e){console.info('Browser tools unavailable',e.message);}}
}
let presetView=null;
function presetQuery(){return urlForState('https://iptv.example/').searchParams.toString();}
function applyPresetQuery(query){
 const url=new URL(window.location.href);
 for(const key of APP_QUERY_KEYS)url.searchParams.delete(key);
 for(const [key,value] of new URLSearchParams(String(query||'')))if(APP_QUERY_KEYS.includes(key))url.searchParams.append(key,value);
 window.history.replaceState(window.history.state,'',url.pathname+url.search+url.hash);
 restoreUrl();
 syncUrl();
 rememberMain(true);
}
// A saved scenario is "current" only when its canonical app parameters equal the filters on screen. A manual change drops the mark.
// The key is canonical: the old values of a preset saved before AIR-434 (`period=future`, `shortlist=today|now`) read as the same state as `period=soon` / `shortlist=soon`, and a default is absent.
// A sort the page no longer offers (`relevance`, AIR-626) loads as the implicit default and is absent from the key too.
function presetKey(query){const keys=new Set(APP_QUERY_KEYS);return [...new URLSearchParams(String(query||''))].filter(([key])=>keys.has(key)).map(([key,value])=>key==='period'?[key,normalizePeriod(value)||'all']:key==='shortlist'?[key,normalizeShortlistMode(value)]:[key,value]).filter(([key,value])=>!(key==='period'&&value==='all')&&!(key==='shortlist'&&value==='available')&&!(key==='sort'&&!['title','personal','expiring'].includes(value))).map(([key,value])=>key+'='+value).sort().join('&');}
function presetIsCurrent(preset,key){return !!preset&&key!==null&&presetKey(preset.query)===key;}
function currentPresetKey(){try{return presetKey(presetQuery());}catch{return null;}}
function markCurrentPreset(){presetView?.refresh();}
// AIR-1106: the block itself is the shared one (public/scenarios.js); this page says what its scenarios hold and how one is applied.
function mountPresets(){
 if(typeof Scenarios==='undefined')return;
 presetView=Scenarios.mount($('#presets'),{page:'main',getQuery:presetQuery,apply:applyPresetQuery,isCurrent:query=>presetIsCurrent({query},currentPresetKey())});
}
function loadPresets(){return typeof Scenarios==='undefined'?undefined:Scenarios.load();}
function addChannelFilter(name){
 const channel=typeof name==='string'?name:'';
 if(!channel.trim()||state.channels.has(channel))return;
 state.channels.add(channel);
 if(urlReady&&window.history?.pushState&&!filmIdFromLocation()){
  const next=urlForState(window.location.href);
  const target=next.pathname+next.search+next.hash;
  const current=new URL(window.location.href);
  if(target!==current.pathname+current.search+current.hash)window.history.pushState(window.history.state,'',target);
 }
 render();
 const scope=filmIdFromLocation()?'#film-screen [data-channel]':'[data-channel]';
 const button=[...document.querySelectorAll(scope)].find(node=>node.dataset?.channel===channel)||[...document.querySelectorAll('[data-channel]')].find(node=>node.dataset?.channel===channel);
 button?.focus?.({preventScroll:true});
}
function onMovieClick(event){
 const personLink=event.target.closest?.('a[data-person-link]');
 if(personLink){if(!plainFilmActivation(event))return;event.preventDefault?.();openPersonRoute(personLink.getAttribute('href'),personLink.hasAttribute?.('data-person-back')?'back':'push');return;}
 const filmChannel=event.target.closest?.('a[data-film-channel]');
 if(filmChannel){if(!plainFilmActivation(event))return;event.preventDefault?.();openGuide(filmChannel.dataset.filmChannel);return;}
 const channel=event.target.closest?.('[data-channel]');
 if(channel){event.preventDefault?.();event.stopPropagation?.();addChannelFilter(channel.dataset.channel);return;}
 const mark=event.target.closest?.('[data-started-id]');
 if(mark)return toggleStarted(mark.dataset.startedId);
 const credit=event.target.closest?.('[data-credit-id]');
 if(credit){selectPerson(credit.dataset.creditKind,credit.dataset.creditId);return;}
 if(event.target.closest?.('[data-people-retry]')){retryFilmPeople();return;}
 if(event.target.closest?.('[data-score-retry]')){retryFilmRead();return;}
 if(event.target.closest?.('[data-cast-toggle]')){toggleFilmCast();return;}
 const cardCast=event.target.closest?.('[data-card-cast]');
 if(cardCast){toggleCardCast(cardCast);return;}
 if(event.target.closest?.('[data-compare-launch]')){openFilmCompare();return;}
 if(event.target.closest?.('[data-compare-close]')){closeFilmCompare(true);return;}
 const reread=event.target.closest?.('[data-compare-retry]');
 if(reread){retryComparedFilm(reread.dataset.compareRetry);return;}
 const dropped=event.target.closest?.('[data-compare-remove]');
 if(dropped){removeComparedFilm(dropped.dataset.compareRemove);return;}
 const facet=event.target.closest?.('[data-facet-kind]');
 if(facet){selectFacet(facet.dataset.facetKind,facet.dataset.facetValue,facet.dataset.facetDimension);return;}
 const historyAction=event.target.closest?.('[data-history-action]');
 if(historyAction){filmHistoryAction(historyAction.dataset.historyAction);return;}
 const similarOpen=event.target.closest?.('[data-similar-open]');
 if(similarOpen){event.preventDefault?.();openFilm(similarOpen.dataset.similarOpen);return;}
 const compared=event.target.closest?.('[data-compare-open]');
 if(compared){event.preventDefault?.();openComparedFilm(compared.dataset.compareOpen);return;}
 const opener=event.target.closest?.('a.film-open');
 if(opener){if(!plainFilmActivation(event))return;event.preventDefault?.();openFilm(opener.dataset?.filmId||filmIdFromLocation(opener.href||''));return;}
 if(event.target.closest?.(FILM_CONTROL))return;
 const card=event.target.closest?.('article.movie-card');
 // A catalog card («Фильмы») carries the canonical id as `data-film-id`; a programme card carries it as `data-film-route`.
 const route=card?.dataset?.filmRoute||canonicalFilmId(card?.dataset?.filmId);
 if(route)openFilm(route);
}
function bindControls(){
 if(controlsReady)return;
 controlsReady=true;
 window.addEventListener('popstate',onHistoryNavigation);
 $('#include-unscheduled').addEventListener('click',()=>{state.includeUnscheduled=!state.includeUnscheduled;render();});
 $('#started-only').addEventListener('click',()=>{state.startedOnly=!state.startedOnly;render();});
 $('#last-chance-only').addEventListener('click',()=>{state.lastChanceOnly=!state.lastChanceOnly;render();});
 $('#anticipated-only').addEventListener('click',()=>{state.anticipatedOnly=!state.anticipatedOnly;render();});
$('#rare-only')?.addEventListener('click',()=>{state.rareOnly=!state.rareOnly;render();});
 document.querySelectorAll('[data-viewing]').forEach(b=>b.addEventListener('click',()=>{if(!b.disabled){state.viewing=b.dataset.viewing;if(state.viewing==='new')state.myRating=null;render();}}));
 document.querySelectorAll('[data-min-prediction]').forEach(b=>b.addEventListener('click',()=>{if(!b.disabled){state.minPrediction=b.dataset.minPrediction==='any'?null:Number(b.dataset.minPrediction);render();}}));
  document.querySelectorAll('[data-min-probability]').forEach(b=>b.addEventListener('click',()=>{if(!b.disabled){state.minProbability=b.dataset.minProbability==='any'?null:Number(b.dataset.minProbability);render();}}));
 document.querySelectorAll('[data-my-rating]').forEach(b=>b.addEventListener('click',()=>{if(!b.disabled){state.myRating=b.dataset.myRating==='any'?null:b.dataset.myRating;if(state.myRating&&state.viewing==='new')state.viewing='any';render();}}));
 $('#progress-retry').addEventListener('click',()=>loadStarted());
 $('#refresh-retry')?.addEventListener('click',()=>retryProgramme());
 // AIR-541: the neutral film shell's retry asks for the same film again; it never turns "cannot read" into "absent".
 $('#film-screen-retry')?.addEventListener('click',retryFilmRead);
 // A film card is a real link: before a new-tab open or a copy it takes the programme's current state as its return target.
 const refreshFilmLink=event=>{const link=event.target.closest?.('a.film-open');if(!link||!onHomeScreen()&&currentPathname()!=='/films')return;const id=link.dataset?.filmId;if(id)link.setAttribute('href',ReturnHome.withReturn(filmHref(id),homeTarget()));};
 for(const type of ['pointerdown','focusin','contextmenu'])$('#movies').addEventListener(type,refreshFilmLink);
 $('#movies').addEventListener('click',onMovieClick);
 for(const type of ['pointerdown','focusin','contextmenu'])$('#catalog-search')?.addEventListener(type,refreshFilmLink);
 $('#catalog-search')?.addEventListener('click',onMovieClick);
 for(const type of ['pointerdown','focusin','contextmenu'])$('#finds')?.addEventListener(type,refreshFilmLink);
 $('#finds')?.addEventListener('click',onFindsClick);
 $('#film-screen')?.addEventListener('click',onMovieClick);
 $('#people-screen')?.addEventListener('click',onMovieClick);
 $('#person-screen')?.addEventListener('click',onMovieClick);
 document.querySelectorAll('[data-shortlist-mode]').forEach(button=>button.addEventListener('click',()=>{state.shortlistMode=normalizeShortlistMode(button.dataset.shortlistMode);render();}));
 $('#shortlist').addEventListener('click',event=>{const button=event.target.closest('[data-shortlist-film]');if(!button)return;const target=[...document.querySelectorAll('.movie-card')].find(card=>card.dataset.filmId===button.dataset.shortlistFilm);if(target){target.scrollIntoView({behavior:'smooth',block:'start'});target.setAttribute('tabindex','-1');target.focus({preventScroll:true});}});
 $('#sort').addEventListener('change',e=>{state.sort=e.target.value;state.sortExplicit=true;render();});
 $('#search').addEventListener('input',e=>{applySearchInput(e.target.value);render();catalogSearch?.sync(e.target.value,{write:true});});
 document.querySelectorAll('[data-search-scope]').forEach(button=>{
  button.addEventListener('mousedown',event=>event.preventDefault());
  button.addEventListener('click',()=>{
   if(button.getAttribute('aria-disabled')==='true')return;
   if(!setSearchScope(button.dataset.searchScope,!activeSearchScopes(state.searchScopes)[button.dataset.searchScope])){syncSearchControls();return;}
   render();
  });
 });
 bindFacetPickers();
 document.querySelectorAll('[data-period]').forEach(b=>b.addEventListener('click',()=>{state.period=b.dataset.period;render();}));
 for(const [selector,key] of [['#year-from','from'],['#year-to','to']])$(selector).addEventListener('input',e=>{state[key]=e.target.value===''?NaN:Number(e.target.value);render();});
 document.querySelectorAll('[data-year-from]').forEach(b=>b.addEventListener('click',()=>applyFilters({from:Number(b.dataset.yearFrom),to:b.dataset.yearTo==='current'?MAX_YEAR:Number(b.dataset.yearTo)})));
 $('#runtime-max').addEventListener('input',e=>{state.maxRuntime=e.target.value===''?null:Number(e.target.value);render();});
 document.querySelectorAll('[data-runtime-max]').forEach(b=>b.addEventListener('click',()=>applyFilters({maxRuntime:b.dataset.runtimeMax==='any'?null:Number(b.dataset.runtimeMax)})));
 $('#filter-toggle').addEventListener('click',()=>{const b=$('#filter-toggle');const open=b.getAttribute('aria-expanded')!=='true';b.setAttribute('aria-expanded',String(open));$('#filters').dataset.open=String(open);});
 const statusDetails=$('#status-details');statusDetails.addEventListener('toggle',()=>{$('#status-details-label').textContent=statusDetails.open?'Скрыть детали':'Показать детали';heavyTurn('footer-details',()=>loadFooterDetails());});
 const typeGroup=$('#events-types');if(typeGroup)typeGroup.addEventListener('click',event=>{const button=event.target.closest?.('[data-event-type]');if(button)selectEventType(button.dataset.eventType);});const resultGroup=$('#events-results');if(resultGroup)resultGroup.addEventListener('click',event=>{const button=event.target.closest?.('[data-event-result]');if(button)selectEventResult(button.dataset.eventResult);});
 const activityExpand=$('#activity-expand');if(activityExpand)activityExpand.addEventListener('click',()=>openEventsScreen(activityExpand));
 const peopleLink=$('#nav-people');if(peopleLink){
  // Filters change the home URL without touching this link: it takes the current target before a new-tab open or a copy.
  for(const type of ['pointerdown','focusin','contextmenu'])peopleLink.addEventListener(type,refreshReturnLinks);
  peopleLink.addEventListener('click',event=>{if(!plainFilmActivation(event))return;event.preventDefault();if(personScreen?.kind!=='people')openPersonRoute('/people');});
 }
 // The other entries of the main navigation: a plain click stays in the page, a modified one is the browser's.
 const navEntry=(name,open)=>{const link=$('#nav-'+name);if(!link)return;for(const type of ['pointerdown','focusin','contextmenu'])link.addEventListener(type,refreshReturnLinks);link.addEventListener('click',event=>{if(!plainFilmActivation(event))return;event.preventDefault();open(link);});};
 navEntry('home',()=>{if(onHomeScreen())return;const target=homeTarget(),home=ReturnHome.homeOf(target);if(home!==target)showHome(home);else returnHome();});
 navEntry('guide',()=>{if(!guideScreen)openGuide(null);});
 navEntry('films',()=>{if(filmScreen||eventsScreen||personScreen||currentPathname()!=='/films')openFilmsScreen();});
 navEntry('events',link=>openEventsScreen(link));
 const returnLink=$('#return-home');if(returnLink)returnLink.addEventListener('click',event=>{if(!plainFilmActivation(event))return;event.preventDefault();returnHome();});
 $('#reset').addEventListener('click',reset);$('#empty-reset').addEventListener('click',reset);$('#activity-more').addEventListener('click',retryEvents);bindActivityDemand();
 mountPresets();
}
async function finishProgrammeUi(){
 if(programmeReady)return;
 updateSourceInfo();
 initPeopleFilters();
 initFilmCompare();
 refreshGenreOptions();
 const openingFilm=filmIdFromLocation();
 // AIR-1321: a Film page reached from a screen that skipped the programme takes the filters of its return target, which its sidebar writes back,
 // and is repainted in place: opening it again would move its scroll and focus.
 if(openingFilm&&programmeSkipped&&filmScreen){
  restoreUrl(recalledHome(ReturnHome.homeOf(ReturnHome.fromSearch(new URL(window.location.href).search))));
  filmFiltersAtOpen=filterStateKey(state);renderFilmShell();
 }
 else if(openingFilm)applyFilmScreen(openingFilm);
 // AIR-1204: the address of «Программа» is the guide's own (its `channel` and `anticipated` are also programme keys), so the programme filters come from
 // the home it returns to.
 else if(guideRequested())restoreUrl(recalledHome(ReturnHome.homeOf(ReturnHome.fromSearch(new URL(window.location.href).search))));
 else if(!personRouteFromLocation()&&!(typeof collectionRouteFromLocation==='function'&&collectionRouteFromLocation()))restoreUrl();
 urlReady=true;
 programmeReady=true;
 await registerModelTool();
}
// AIR-586: only the route's own «first update still running» answer means there is no programme yet. Any other failed read (a 503 of an exceeded Worker,
// a 409 fence, a 502) is a failed load of a programme that may well exist, and the page says so instead of «not ready».
const PROGRAMME_NOT_READY='Программа ещё не готова. Попробуй открыть страницу немного позже.';
const PROGRAMME_FAILED='Не удалось загрузить программу. Повторим автоматически.';
async function programmeFailureMessage(response){
 let body=null;try{body=typeof response.json==='function'?await response.json():null;}catch{body=null;}
 if(response.status===503&&body&&body.error==='Первое обновление ещё выполняется')return PROGRAMME_NOT_READY;
 return PROGRAMME_FAILED;
}
function loadProgramme(options={}){programmeAsked=true;return heavyTurn('programme',signal=>loadProgrammeNow({...options,signal}));}
const PROGRAMME_TIMED_OUT='Программа не загрузилась вовремя. Повторим автоматически.';
async function loadProgrammeNow({quiet,signal}={}){
 if(programmeLoading)return 'busy';
 programmeLoading=true;
 try{
  const response=await fetchUserRead(programmeUrl(),{signal});
  if(!response.ok)throw new Error(await programmeFailureMessage(response));
  const data=await response.json();
  if(!data||!Array.isArray(data.films))throw new Error(PROGRAMME_NOT_READY);
  programmeRefreshError=false;
  const castDeferred=data.castDeferred===true;
  if(!castDeferred)keepCast(data);
  const changed=installProgramme(castDeferred?withCast(data):data);
  if(!programmeReady)await finishProgrammeUi();
  else if(changed){refreshGenreOptions();updateFacetOptions();updateSourceInfo();renderPreservingScroll();if(filmScreen)renderFilmShell();}
  else updateSourceInfo();
  renderFinds();
  if(castDeferred){if(typeof deferCast==='function'&&deferCast())castWaiting=true;else loadProgrammeCast();}
  return true;
 }catch(error){
  if(signal?.aborted)error=new Error(PROGRAMME_TIMED_OUT);
  programmeRefreshError=true;
  // A failed refresh keeps what is on screen; the note says so and offers a retry. Writes stay as they are: the server checks its own authority.
  if(programmeReady)updateProgrammeStatus();else renderRefreshNote();
  if(!programmeReady&&!quiet){showProgrammeUnavailable(error);throw error;}
  return false;
 }finally{programmeLoading=false;}
}
// The page asks without the catalog list, which it does not read. The list is shown first and the cast follows in a second read. A link that filters by a person, and a person page, need the names at once and read the whole answer.
function programmeUrl(){
 const params=new URL(window.location.href).searchParams;
 return params.get('director')||params.get('actor')||personRouteFromLocation()?'/api/programme?catalog=none':'/api/programme?catalog=none&cast=defer';
}
const CAST_FIELDS=['directors','actors','creditsPartial','creditsUnnamed','creditsUnavailable'];
// The last names read, by Film id, with the person fence they were read under: a refresh of the list keeps showing them until the new ones arrive. Names of
// another fence are never put under a newer list.
let programmeCast=new Map(),programmeCastFence='';
const castFence=data=>JSON.stringify(data?.personReader??null);
// A whole answer carries its own names: they are the last ones read.
function keepCast(data){
 programmeCast=new Map((data.films||[]).map(film=>[String(film.id),Object.fromEntries(CAST_FIELDS.filter(field=>field in film).map(field=>[field,film[field]]))]));
 programmeCastFence=castFence(data);
}
function withCast(data){
 const films=(data.films||[]).map(film=>{const cast=castFence(data)===programmeCastFence?programmeCast.get(String(film.id)):null;return cast?{...film,...cast}:film;});
 const collect=key=>[...new Map(films.flatMap(film=>film[key]||[]).map(person=>[person.id,person])).values()];
 return {...data,films,people:{directors:collect('directors'),actors:collect('actors')}};
}
// It takes its own turn after the list and is not awaited by it. A failed read keeps what is shown; the next refresh asks again.
// AIR-993: the names of an unchanged list are not read again for CAST_FRESH_MS: a read costs one database statement for every film of the programme.
const CAST_FRESH_MS=15*60*1000;
let castRead={key:'',at:0},castWaiting=false;
const castKey=()=>JSON.stringify([report?.publishedAt??null,report?.personReader??null,(report?.films||[]).map(film=>String(film.id))]);
const CAST_STORE='iptv.programmeCast';
function storedCast(key){
 try{const kept=JSON.parse(window.localStorage?.getItem(CAST_STORE)||'null');return kept?.key===key&&Date.now()-kept.at<CAST_FRESH_MS?kept:null;}catch{return null;}
}
function storeCast(value){try{window.localStorage?.setItem(CAST_STORE,JSON.stringify(value));}catch{/* a full or blocked store only costs the next page a read */}}
function loadProgrammeCast(){
 return heavyTurn('cast',async signal=>{
  try{
   if(castRead.key===castKey()&&Date.now()-castRead.at<CAST_FRESH_MS)return true;
   const ids=(report?.films||[]).map(film=>String(film.id));
   // Every page of this browser shares the last read, so opening the next film page does not read the whole programme's names again.
   const stored=storedCast(castKey());
   let next=new Map(stored?.films||[]),personReader=stored?.personReader??null,readAt=stored?.at??null;
   if(!stored)for(let at=0;at<ids.length;at+=CAST_IDS_PER_READ){
    const response=await fetch('/api/programme?cast=only&ids='+encodeURIComponent(ids.slice(at,at+CAST_IDS_PER_READ).join(',')),signal?{signal}:undefined);
    if(!response.ok)return false;
    const body=await response.json();
    // The person mode moved after the list was read: the answer holds no names, so the shown ones stay and the next refresh reads the whole answer.
    if(body.personReader?.mode!=='canonical')return false;
    for(const {id,...cast} of body.films)next.set(String(id),cast);
    personReader=body.personReader;
   }
   programmeCast=next;programmeCastFence=JSON.stringify(personReader);
   const films=report.films.map(film=>{const bare={...film};for(const field of CAST_FIELDS)delete bare[field];return bare;});
   if(installProgramme(withCast({...report,films,...(personReader?{personReader}:{})}))&&programmeReady){updateFacetOptions();renderPreservingScroll();if(filmScreen)renderFilmShell();}
   castRead={key:castKey(),at:readAt??Date.now()};
   if(!stored)storeCast({key:castRead.key,at:castRead.at,personReader,films:[...next]});
   return true;
  }catch{return false;}
 });
}
const CAST_IDS_PER_READ=800;
function armLiveTimer(){
 if(liveTimer)clearInterval(liveTimer);
 liveTimer=setInterval(()=>{if(!document.hidden)runLiveRefresh();},LIVE_REFRESH_MS);
}
function pauseLiveTimer(){
 if(liveTimer)clearInterval(liveTimer);
 liveTimer=null;
}
function requestLiveRefresh(){
 if(document.hidden)return;
 if(liveCoalesced)return;
 liveCoalesced=true;
 Promise.resolve().then(()=>{
  liveCoalesced=false;
  if(document.hidden)return;
  armLiveTimer();
  return runLiveRefresh();
 });
}
// AIR-586: the four reads that each hold a large part of the catalog in the Worker (programme, view, Finds, footer) go one after the other, never together:
// sent at once they land in one Worker isolate and their memory adds up past its limit, which fails all of them with 503. Every call of the four loaders,
// wherever it comes from (the first load, a live refresh, the cold retry, a Finds mark, a retry button), takes one shared turn (`heavyTurn`), so at most one
// of them is in flight at any time. A loader already waiting for its turn is shared, not queued twice (refreshes still coalesce). A read still open after
// HEAVY_TURN_MAX_MS is cancelled through the turn's AbortController (request, Retry-After wait, retry and body), and the next turn starts only after the
// loader has settled, so one hung read cannot stop the page and the page never has two large requests open. The footer reader has its own 45 s abort
// (FOOTER_READ_TIMEOUT_MS) and settles before this bound. A cancelled request ends the browser's side only: it does not prove the Worker stopped working on it.
const HEAVY_TURN_MAX_MS=60000;
let heavyChain=Promise.resolve(),heavyActive=0;
const heavyWaiting=new Map();
function heavyTurn(key,load){
 const waiting=heavyWaiting.get(key);if(waiting)return waiting;
 let release;const turn=new Promise(resolve=>{release=resolve;});
 const previous=heavyChain;heavyChain=turn;heavyActive++;
 const run=previous.then(()=>{
  heavyWaiting.delete(key);
  const controller=typeof AbortController==='function'?new AbortController():null;
  const timer=controller&&typeof setTimeout==='function'?setTimeout(()=>controller.abort(),HEAVY_TURN_MAX_MS):null;
  const started=Promise.resolve().then(()=>load(controller?controller.signal:undefined));
  const done=()=>{if(timer!==null&&typeof clearTimeout==='function')clearTimeout(timer);heavyActive--;release();};
  started.then(done,done);
  return started;
 });
 heavyWaiting.set(key,run);
 return run;
}
// The footer reader itself stays byte-identical to the admin pages' (public/status-footer.js); on this page it is called through its turn.
function loadFooterTurn(options={}){return heavyTurn('footer',()=>loadPredictionQueue(options));}
// The programme comes first, so the page shows it first; the small reads (events, started) still run beside them. Each loader keeps its own failure handling and answers true, false or 'busy'.
// AIR-1321: only Home is kept fresh. A screen that reads once repeats here only a read that failed and left it without its facts.
async function loadHeavyReads({quiet=true}={}){
 const done=[],reads=pageReads(),live=reads==='live',once=reads==='once';
 if(live)heavyReadAt=Date.now();
 if(live||once&&!programmeReady&&programmeRefreshError)done.push(await loadProgramme({quiet}));
 if(live||once&&!ratingsLoaded&&enrichmentUnavailable)done.push(await loadEnrichment({quiet}));
 if(live||once&&!findsSource.ready&&findsSource.error)done.push(await loadCatalog());
 done.push(footerDue?await loadFooterTurn({quiet}):true);
 return done;
}
async function runLiveRefresh(followUp=false){
 if(document.hidden)return;
 if(liveRunning){livePending=true;return;}
 liveRunning=true;
 try{
  const [events,started,heavy]=await Promise.all([
   loadEvents(false,{quiet:true}),
   loadStarted({quiet:true}),
   loadHeavyReads({quiet:true})
  ]);
  const done=[events,started,...heavy];
  if(!followUp&&done.some(ok=>ok==='busy'))livePending=true;
  refreshTimeSensitiveView();
 }finally{
  liveRunning=false;
  if(livePending){livePending=false;if(!document.hidden)await runLiveRefresh(true);}
 }
}
function startLiveRefresh(){
 stopLiveRefresh();
 const onFocus=()=>requestLiveRefresh();
 const onVisibility=()=>{if(document.hidden)pauseLiveTimer();else requestLiveRefresh();};
 window.addEventListener('focus',onFocus);
 document.addEventListener('visibilitychange',onVisibility);
 liveHandlers={onFocus,onVisibility};
 if(!document.hidden)armLiveTimer();
}
function stopLiveRefresh(){
 pauseLiveTimer();
 livePending=false;
 liveCoalesced=false;
 if(!liveHandlers)return;
 window.removeEventListener('focus',liveHandlers.onFocus);
 document.removeEventListener('visibilitychange',liveHandlers.onVisibility);
 liveHandlers=null;
}
// AIR-935 (ADR 0243 S7): the Main catalog search, on /films only (AIR-1035).
// A script that is not loaded (older test harnesses, the admin pages) creates nothing and leaves the programme page unchanged.
let catalogSearch=null;
function initCatalogSearch(){
 if(typeof CatalogSearch==='undefined')return;
 const root=$('#catalog-search'),scopes=document.querySelector('.search-scopes');
 if(!root)return;
 catalogSearch=CatalogSearch.create({
  panel:document.querySelector('[data-catalog-filters]'),filterSummary:document.querySelector('[data-catalog-filter-summary]'),
  root,searchInput:$('#search'),container:document.querySelector('.workspace'),hideInCatalog:scopes?[scopes]:[],
  fetch:(url,options)=>fetch(url,options),href:()=>window.location.href,replace:url=>window.history.replaceState(window.history.state,'',url),
  getQuery:()=>state.query,onFilters:()=>syncFacetPicker('ccountries'),
 });
 // A deep link `/films?q=…` opens before the programme is read: the query is taken from the URL now, the programme's own restore later finds the same value.
 if(CatalogSearch.readHref(window.location.href).on){applySearchInput(new URL(window.location.href).searchParams.get('q')||'');const input=$('#search');if(input)input.value=state.query;}
 catalogSearch.bind();
 catalogSearch.start();
}
async function init(){
 redirectCatalogLink();
 recallOnLoad();
 decorateEventFilters();
 bindControls();
 initCatalogSearch();
 if(typeof startAnticipated==='function'){onAnticipatedChange(onAnticipatedList);onAnticipatedFailure(onAnticipatedPressFailed);startAnticipated();}
 if(typeof FilmLists!=='undefined'){FilmLists.onChange(onFilmListsChange);FilmLists.onFacet(()=>renderFacet('lists'));FilmLists.start();}
 // A direct link or a reload marks its section before anything is read.
 syncReturnLink();
 if(guideRequested())applyGuideScreen(true,'load');
 else if(eventsRequested()){const here=new URL(window.location.href);if((here.pathname.replace(/\/+$/,'')||'/')!=='/events'){window.history.replaceState(window.history.state,'',ReturnHome.withReturn('/events','/'+filmSearchFrom(here.href)));}applyEventsScreen(true);}
 else{const openingFilm=filmIdFromLocation(),person=personRouteFromLocation(),collection=typeof collectionRouteFromLocation==='function'?collectionRouteFromLocation():null;if(openingFilm)applyFilmScreen(openingFilm);else if(person)applyPersonScreen(person,'load');else if(collection)applyCollectionScreen(collection,'load');}
 setYearBounds(true);
 // AIR-1321: a screen that shows nothing of the programme does not read it; Home or a Film page reached later does (syncScreenReads).
 if(pageReads()==='none'){programmeSkipped=true;loadStarted();}
 else{await openProgramme();loadStarted();}
 // AIR-993: a page opened on a film or a person reads the rest of the main page only once it has stayed open for a moment (or is left for the main page or
 // Events), so passing through several pages does not start all the large reads for each of them.
 if(filmScreen||personScreen||guideScreen||typeof collectionScreen!=='undefined'&&collectionScreen){deferredLoads=loadPageBackground;armDeferredLoads();}
 else loadPageBackground();
 startLiveRefresh();
 shownReads=pageReads();pageStarted=true;
}
// The first read of the programme in a page. A failed one is retried once soon instead of waiting for the next poll; a later success restores the normal view.
async function openProgramme(){
 try{await loadProgramme();}
 catch(error){
  showProgrammeUnavailable(error);console.error(error);
  if(typeof setTimeout==='function')setTimeout(()=>{if(!programmeReady)requestLiveRefresh();},COLD_PROGRAMME_RETRY_MS);
 }
}
// AIR-1321: after a navigation, the shown screen gets what it needs and the page has not asked for yet. Home entered from another screen is read
// again when its facts are older than one refresh interval, because nothing kept them fresh meanwhile.
let pageStarted=false,programmeSkipped=false,programmeAsked=false,viewAsked=false,shownReads='live',heavyReadAt=0;
function syncScreenReads(){
 const reads=pageReads(),was=shownReads;shownReads=reads;
 if(reads==='none')return;
 if(!programmeAsked)openProgramme();
 // A Film page still inside its dwell: the view and the Finds follow it.
 if(deferredLoads)return;
 if(!viewAsked){loadViewAndFinds();return;}
 if(reads==='live'&&was!=='live'&&Date.now()-heavyReadAt>=LIVE_REFRESH_MS)requestLiveRefresh();
}
// AIR-586: the remaining large reads take their turns after the programme (see heavyTurn), in this order.
function loadViewAndFinds(){viewAsked=true;heavyReadAt=Date.now();return Promise.allSettled([loadEnrichment(),loadCatalog()]);}
const COLD_PROGRAMME_RETRY_MS=5000;
const DEEP_PAGE_DWELL_MS=3000;
let deferredLoads=null,deferredTimer=null;
// A film or person page that has not stayed open yet also leaves the programme's names for later.
let deepPageReleased=false;
function deferCast(){return !deepPageReleased&&!!(filmScreen||personScreen||guideScreen||typeof collectionScreen!=='undefined'&&collectionScreen);}
function loadPageBackground(){
 deepPageReleased=true;
 if(castWaiting){castWaiting=false;loadProgrammeCast();}
 loadPresets();
 loadEvents();
 footerDue=false;
 if(pageReads()==='none'){loadFooterLater();return;}
 if(!programmeAsked)openProgramme();
 loadViewAndFinds().then(loadFooterLater);
}
// The footer numbers are not urgent and sit below the fold: the first read waits until the main blocks have loaded and the database has had a pause, or until the footer is scrolled near. «загрузка…» stays meanwhile.
const FOOTER_FIRST_DELAY_MS=8000;
// Meanwhile a live refresh or a retry does not read the footer either.
let footerDue=true;
function loadFooterLater(){
 let started=false,observer=null,timer=null;
 const start=()=>{if(started)return;started=true;footerDue=true;if(timer!==null)clearTimeout(timer);observer?.disconnect();loadFooterTurn();};
 timer=setTimeout(start,FOOTER_FIRST_DELAY_MS);
 // without a programme the page is short and the footer is in view at once: only the timer then
 const footer=(programmeReady||pageReads()==='none')&&typeof IntersectionObserver==='function'?document.querySelector?.('.status-footer'):null;
 if(footer){observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting))start();},{rootMargin:'200px'});observer.observe(footer);}
}
// A step from a film to a person (or back) closes one screen before it opens the other, so the check waits until the whole step is done.
function runDeferredLoadsOnLeaving(){Promise.resolve().then(()=>{if(!filmScreen&&!personScreen&&!guideScreen&&!(typeof collectionScreen!=='undefined'&&collectionScreen))runDeferredLoads();});}
// The dwell counts only while the tab can be seen: pages opened into background tabs read nothing more until they are looked at.
function armDeferredLoads(){
 if(!deferredLoads||deferredTimer!==null)return;
 if(document.hidden){document.addEventListener('visibilitychange',armDeferredLoads,{once:true});return;}
 if(typeof setTimeout!=='function'){runDeferredLoads();return;}
 deferredTimer=setTimeout(runDeferredLoads,DEEP_PAGE_DWELL_MS);
}
function runDeferredLoads(){
 const load=deferredLoads;if(!load)return;deferredLoads=null;
 if(deferredTimer!==null&&typeof clearTimeout==='function')clearTimeout(deferredTimer);deferredTimer=null;
 load();
}

function loadEnrichment(options={}){return heavyTurn('enrichment',signal=>loadEnrichmentNow({...options,signal}));}
async function loadEnrichmentNow(options={}){if(enrichmentLoading)return 'busy';enrichmentLoading=true;const wanted=filterStateKey(state);try{const response=await fetchUserRead(enrichmentViewUrl(),{signal:options.signal});if(!response.ok)throw new Error();const data=await response.json();if(!data||typeof data.films!=='object')throw new Error();const key=JSON.stringify(data);enrichmentFilterKey=wanted;if(key===enrichmentKey){if(enrichmentUnavailable){enrichmentUnavailable=false;renderPreservingScroll();}return true;}enrichmentKey=key;enrichment=data;ratingsLoaded=true;enrichmentUnavailable=false;updateFacetOptions();renderPreservingScroll();return true;}catch{enrichmentUnavailable=true;enrichmentFilterKey=wanted;if(!ratingsLoaded&&!options.quiet)render();return false;}finally{enrichmentLoading=false;}}
 // Run outcome wording of the Events screen (the footer does not use it).
function formatCoveragePercent(value){const number=Number(value);return Number.isFinite(number)?`${number.toLocaleString('ru',{maximumFractionDigits:1})}%`:'';}
const NORMAL_RUN_REASONS=['queue_empty','eligible_queue_empty','manifest_spent','retry_backoff'];
function retryStamp(ms,referenceMs){return madridStamp(ms,madridDay(ms)===madridDay(referenceMs)?{hour:'2-digit',minute:'2-digit'}:{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});}
// Queue outcome from stored slices only: a drained queue, films deferred by a retry timestamp, films ready for the next
// run, or a neutral remainder when the record has no slices. Never derived from the stop reason alone. "Drained" needs an
// explicit `outstanding: 0` from the slices and a coverage that does not contradict it; legacy counters, even zeros, are
// not evidence of a drained queue.
function queueOutcomeText(queue,referenceMs=Date.now(),coverage=null){
 const int=value=>Number.isInteger(value)?value:null,hot=int(queue?.hotPending),cold=int(queue?.coldPending),sliced=int(queue?.outstanding),outstanding=sliced??(hot!==null&&cold!==null?hot+cold:null);
 if(outstanding===null)return null;
 const one=n=>n%10===1&&n%100!==11,few=n=>n%10>=2&&n%10<=4&&(n%100<12||n%100>14),count=n=>`${n.toLocaleString('ru')} ${filmWord(n)}`,remained=n=>one(n)?'Остался':few(n)?'Остались':'Осталось',waits=n=>one(n)?'ожидает':'ожидают',ready=n=>one(n)?'готов':'готовы';
 const eligible=int(queue?.eligibleNow),deferred=int(queue?.deferredByRetry),unknown={state:'unknown',short:outstanding>0?`${count(outstanding)} без актуального прогноза`:'данные об очереди неполные',long:outstanding>0?'Остались фильмы без прогноза.':'Остаток очереди в этой записи не сохранён.'};
 if(sliced===null||eligible===null||deferred===null)return unknown;
 const current=int(coverage?.currentPredictionsTotal),total=int(coverage?.confirmedFilmsTotal),coverageIncomplete=current!==null&&total!==null&&current<total;
 if(outstanding===0)return coverageIncomplete?{state:'inconsistent',short:'остались фильмы без прогноза',long:'Остались фильмы без прогноза.'}:{state:'drained',short:'все фильмы с актуальными прогнозами',long:'Все фильмы с актуальными прогнозами.'};
 const retryAt=Date.parse(queue.nextRetryAt),when=Number.isFinite(retryAt)?` не раньше ${retryStamp(retryAt,referenceMs)}`:'',head=`${remained(outstanding)} ${count(outstanding)} без актуального прогноза.`;
 if(deferred>0&&eligible===0){const others=outstanding-deferred;return {state:'deferred',short:`${count(deferred)} ${waits(deferred)} повторной попытки${when}`,long:`${head} ${deferred===outstanding?(one(deferred)?'Ожидает':'Ожидают'):`${count(deferred)} ${waits(deferred)}`} повторной попытки${when}.${others>0?` Ещё ${count(others)} ${one(others)?'ждёт':'ждут'} своей очереди вне окна.`:''}`};}
 if(eligible>0)return {state:'ready',short:`${count(eligible)} ${ready(eligible)} к следующему запуску`,long:`${head} ${count(eligible)} ${ready(eligible)} к следующему запуску${deferred>0?`, ${count(deferred)} ${waits(deferred)} повторной попытки${when}`:''}.`};
 return {state:'waiting',short:`${count(outstanding)} без актуального прогноза`,long:head};
}
const FOOTER_STATE_TEXT={healthy:'работает',degraded:'требует внимания',failed:'сбой',stale:'давний успех',unknown:'нет данных',off:'выключено',running:'выполняется',waiting:'ожидает'};
// The problem of a source in the owner's words. A code without a phrase reads as its state; no raw code, phase or identifier reaches the page.
const FOOTER_PROBLEM={prediction_spend_limit:'достигнут месячный лимит расходов',stale:'последний успех давно',ratings_blocked:'список оценок временно недоступен',ratings_challenge:'Letterboxd ответил проверкой',ratings_cooldown:'запрос пропущен: общий cooldown',ratings_incomplete:'список оценок прочитан не полностью',ratings_rate_limit:'слишком много запросов',ratings_failed:'оценки прочитать не удалось',ratings_unreadable:'хранилище оценок не ответило',ratings_held:'хранилище оценок удержано',ratings_pending:'чтение оценок не завершилось',watchlist_rate_limited:'watchlist ограничен, причина не подтверждена',watchlist_cooldown:'запрос watchlist пропущен: общий cooldown',watchlist_http_429:'watchlist ответил 429',watchlist_challenge:'watchlist ответил проверкой',watchlist_unavailable:'watchlist недоступен',watchlist_held:'запись watchlist удержана',watchlist_incomplete:'watchlist прочитан не полностью',watchlist_failed:'watchlist прочитать не удалось',watchlist_stuck:'синхронизация не завершилась',epg_http:'загрузка программы не удалась',epg_window:'программа не покрывает текущее окно',epg_parse:'разбор программы не удался',epg_failed:'обновление программы не завершилось',epg_unproven:'публикация программы не подтверждена',resolver_backoff:'слишком много запросов, подождёт',resolver_unconfigured:'распознавание не настроено',resolver_failed:'распознавание остановилось',resolver_no_recent_progress:'нет подтверждённого выполнения',resolver_unconfirmed:'состояние очереди не подтверждено',prediction_interrupted:'запуск прерван',prediction_blocked:'прогнозы приостановлены',prediction_no_recent_progress:'нет прогресса больше часа',producer_repair_exhausted:'восстановление идентификации исчерпано',producer_repair_stalled:'восстановление идентификации без прогресса',producer_coverage_unknown:'покрытие каталога не прочитано',producer_stalled:'нет прогресса больше 2 ч',producer_failed:'остановлено, будет повтор',producer_blocked:'остановлено, нужно твоё решение',producer_held:'приостановлено при поставке',producer_unconfirmed:'движение не подтверждено',enrichment_attention:'дозаполнение фильмов требует внимания',enrichment_off:'фильмы: приостановлено',person_paused:'персоны: приостановлено',person_disabled:'персоны: выключено',person_not_activated:'персоны: не включены',person_stale:'нет прогресса по людям больше 2 ч',person_stuck:'нет прогресса по людям больше 6 ч',person_failing:'по людям остались только повторы после ошибок',person_progress_unread:'прогресс по людям не подтверждён',person_unreadable:'статус людей не прочитан',background_paused:'на паузе',background_pause_unreadable:'пауза не прочитана'};
// The seven automations of the footer: the sources each one reads, its icon and colour (the Events feed's) and what it does.
const FOOTER_AUTOMATIONS=[
 {key:'predictions',name:'Прогнозы',ids:['predictions'],color:'#f0a9c8',icon:'<path d="M12 3l2 6.5 6.5 2.5-6.5 2.5L12 21l-2-6.5L3.5 12 10 9.5z"/>',text:'прогнозные оценки фильмов'},
 {key:'watchlist',name:'Watchlist',ids:['letterboxd_watchlist'],color:'#abc7e0',icon:'<path d="M6 4h12v16l-6-4-6 4z"/>',text:'список из Letterboxd'},
 {key:'ratings',name:'Оценки',ids:['letterboxd_ratings'],color:'#f2d06b',icon:'<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 17l-5.2 2.7 1-5.9-4.3-4.1 5.9-.8z"/>',text:'оценки и просмотры из Letterboxd'},
 {key:'epg',name:'Программа',ids:['epg'],color:'#c3b4ee',icon:'<path d="M4 7h16v12H4zM8 3l4 4 4-4"/>',text:'телепрограмма'},
 {key:'resolver',name:'Находки',ids:['resolver'],color:'#8fd8c4',icon:'<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/>',text:'распознаёт передачи, не привязанные к фильмам'},
 {key:'producer',name:'Каталог',ids:['canonical_producer'],color:'#b9c7a8',icon:'<path d="M12 4l9 5-9 5-9-5zM3 14l9 5 9-5"/>',text:'переносит программу в карточки фильмов и людей'},
 {key:'metadata',name:'Метаданные',ids:['catalog_enrichment','person_enrichment'],color:'#a9cfd6',icon:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',text:'дозаполняет фильмы, локализация и портреты'}];
const FOOTER_BADGE={ok:['✓','Работает'],warn:['!','Внимание'],fail:['✕','Сбой'],off:['–','Выключено']};
const FOOTER_RANK={ok:0,off:1,warn:2,fail:3};
// The drain measures the Person backlog about hourly; an older measurement is not shown.
const FOOTER_MEASURE_MAX_AGE_MS=3*3600000;
function footerInt(value){return Number.isInteger(value)&&value>=0?value:null;}
function footerCount(value){return footerInt(value)===null?'нет данных':value.toLocaleString('ru');}
function footerPercent(current,total){return footerInt(current)===null||footerInt(total)===null||!total?'нет данных':`${(Math.floor(current/total*1000)/10).toLocaleString('ru',{maximumFractionDigits:1})}%`;}
// A moment in Madrid: the time today, «вчера»/«завтра» with the time, otherwise the date. Anything unreadable is null, so its row is not drawn.
// Spaces inside a date or time are non-breaking.
function footerNowrap(text){return text.replace(/ /g,'\u00a0');}
function footerWhen(value,now){const ms=Date.parse(value);if(!Number.isFinite(ms))return null;const time=madridStamp(ms,{hour:'2-digit',minute:'2-digit'}),day=madridDay(ms);if(day===madridDay(now))return time;if(day===madridDay(now-86400000))return footerNowrap(`вчера ${time}`);if(day===madridDay(now+86400000))return footerNowrap(`завтра ${time}`);return footerNowrap(madridStamp(ms,{day:'numeric',month:'short'}).replace(/\./g,''));}
// Paused and off are their own states: neither is «Работает». `warn` and `fail` mean the automation has stopped and will not progress by itself.
function footerSourceLevel(source){
 if(source.state==='failed')return 'fail';
 if(['degraded','stale','unknown'].includes(source.state))return 'warn';
 if(source.paused)return 'off';
 return source.state==='off'||source.code==='person_paused'?'off':'ok';
}
function footerPauseText(source){return source.id==='person_enrichment'?'персоны: на паузе':source.id==='catalog_enrichment'?'фильмы: на паузе':'на паузе';}
function footerProblem(source){if(source.code==='background_paused')return footerPauseText(source);return FOOTER_PROBLEM[source.code]||FOOTER_STATE_TEXT[source.state]||'нет данных';}
// A held source behind a worse one of the same card is still named.
function footerCardProblem(own,worst){const held=own.find(source=>source.paused);return footerProblem(worst)+(held&&worst.code!=='background_paused'?` · ${footerPauseText(held)}`:'');}
// A Russian count with its word: 1 название, 2 названия, 5 названий.
function footerPlural(n,[one,few,many]){const ten=n%10,hundred=n%100;return `${n.toLocaleString('ru')} ${ten===1&&hundred!==11?one:ten>=2&&ten<=4&&(hundred<12||hundred>14)?few:many}`;}
// Open Person work rows (tasks, not people), as {queue,note}. The footer's own bounded read is exact below its cap; above it the drain's last hourly measurement is shown with its time, and without a fresh one «больше N».
function footerPersonTasks(facts,sources,level,now){
 const answer=(queue,note='',queueLabel='задач по людям в очереди')=>({queue,note,queueLabel});
 // ADR 0309: once the stored counts are ready the queue is named in people.
 const queued=footerInt(facts.recognition?.people?.queued);
 // A count kept from an earlier read is dated, and a kept zero does not call the queue empty.
 const keptAt=facts.recognition?.keptAt?.people;
 if(queued!==null)return queued?answer(queued.toLocaleString('ru'),keptAt?`замер ${footerWhen(new Date(keptAt).toISOString(),now)}`:'','людей в очереди'):answer(level==='ok'&&!keptAt?'по людям пуста':'','','очередь');
 const s=sources.person_enrichment,names=footerInt(s?.names?.backlog),portraits=footerInt(s?.portraits?.backlog);
 if(names===null||portraits===null)return answer('');
 if(!s.lowerBound)return names+portraits?answer((names+portraits).toLocaleString('ru')):answer(level==='ok'?'по людям пуста':'','','очередь');
 const measured=facts.recognition?.personBacklog,count=footerInt(measured?.count),age=now-Date.parse(measured?.at);
 if(count!==null&&count>=names+portraits&&age<FOOTER_MEASURE_MAX_AGE_MS)return answer(count.toLocaleString('ru'),`замер ${footerWhen(measured.at,now)}`);
 return answer(`больше ${(names+portraits-1).toLocaleString('ru')}`);
}
// What one automation still has to do, only from numbers that were read: `queue` follows «очередь:», `extra` is its other counts. «пуста» only for one that works.
function footerRemainder(key,facts,sources,level,now,last){
 const count=footerInt,n=value=>value.toLocaleString('ru'),empty=level==='ok'?'пуста':'',left=(queue,extra='')=>({queue,extra,note:''});
 const waiting=value=>value===null?'':value?n(value):empty;
 if(key==='predictions'){const c=facts.index?.coverage||{},total=count(c.confirmedFilmsTotal),current=count(c.currentPredictionsTotal);return left(total===null||current===null||current>total?'':waiting(total-current));}
 // A kept Finds count is dated like a kept people count, and a kept zero does not call the queue empty.
 if(key==='resolver'){const ready=count(facts.recognition?.epgTmdb?.finds?.ready),kept=facts.recognition?.keptAt?.finds;
  return {...left(ready===null?'':ready?footerPlural(ready,['название','названия','названий']):kept?'':empty),note:ready&&kept?`замер ${footerWhen(new Date(kept).toISOString(),now)}`:''};}
 if(key==='producer'){const s=sources.canonical_producer,total=count(s?.unitCount),done=count(s?.processed),open=count(s?.coverage);
  if(open>0)return left('',`не закрыто: ${n(open)}`);
  return left(total===null||done===null||done>total?'':waiting(total-done));}
 if(key==='metadata')return footerPersonTasks(facts,sources,level,now);
 return left('');
}
// Everything the footer shows, from the parts read so far. Pure: the DOM is painted from this answer alone.
function footerView(facts,now=Date.now()){
 const state=facts.state||null,index=facts.index||null,collection=index?.collection,coverage=index?.coverage||{},profile=state?.profile||index?.profile,known=collection?.state==='ok';
 const missing=footerInt(coverage.confirmedFilmsTotal)===null||footerInt(coverage.currentPredictionsTotal)===null?null:coverage.confirmedFilmsTotal-coverage.currentPredictionsTotal;
 // A share that is unknown has no bar and no «N из M» line: an empty bar would read as 0%.
 const counted=(current,total)=>footerInt(current)!==null&&footerInt(total)!==null&&total>0;
 const share=(current,total)=>counted(current,total)?`${current.toLocaleString('ru')} из ${total.toLocaleString('ru')}`:'';
 const fill=(current,total)=>counted(current,total)?Math.min(100,current/total*100):null;
 const view={
  total:footerCount(known?collection.total:null),watched:footerCount(known?collection.watched:null),rated:footerCount(known?collection.rated:null),watchlist:footerCount(known?collection.watchlist:null),
  missing:footerCount(missing),local:footerPercent(coverage.currentPredictionsTotal,coverage.confirmedFilmsTotal),localNote:share(coverage.currentPredictionsTotal,coverage.confirmedFilmsTotal),localMeter:fill(coverage.currentPredictionsTotal,coverage.confirmedFilmsTotal),
  window:footerPercent(coverage.windowCurrentPredictions,coverage.windowFilmsTotal),windowNote:share(coverage.windowCurrentPredictions,coverage.windowFilmsTotal),windowMeter:fill(coverage.windowCurrentPredictions,coverage.windowFilmsTotal),
  taste:profile?`Модель вкуса v${profile.version}${footerWhen(profile.updatedAt,now)?` · обновлена ${footerNowrap(madridStamp(Date.parse(profile.updatedAt),{day:'numeric',month:'short'}).replace(/\./g,''))}`:''}`:'Модель вкуса: нет данных',
  cards:[],line:null,finds:[],people:[]};
 const sources=Object.fromEntries((state?.integrations?.sources||[]).map(source=>[source.id,source])),schedule=state?.schedule||{};
 for(const item of FOOTER_AUTOMATIONS){
  const own=item.ids.map(id=>sources[id]).filter(Boolean);if(!own.length)continue;
  const worst=own.reduce((a,b)=>FOOTER_RANK[footerSourceLevel(b)]>FOOTER_RANK[footerSourceLevel(a)]?b:a),level=footerSourceLevel(worst);
  const last=own.map(s=>Date.parse(s.lastSuccessAt)).filter(Number.isFinite);
  view.cards.push({...item,level,problem:level==='ok'?'':footerCardProblem(own,worst),paused:level==='off'&&worst.code==='background_paused',last:last.length?footerWhen(new Date(Math.max(...last)).toISOString(),now):null,nextAt:schedule[item.key]||null,next:footerWhen(schedule[item.key],now),...footerRemainder(item.key,facts,sources,level,now,last.length?Math.max(...last):NaN)});
 }
 if(view.cards.length){
  const broken=view.cards.filter(card=>card.level!=='ok'),level=broken.reduce((worst,card)=>FOOTER_RANK[card.level]>FOOTER_RANK[worst]?card.level:worst,'ok');
  // AIR-1157: «stop all» is said by the line itself; what has failed is still named beside it.
  if(state?.integrations?.stoppedAll){const named=(title,at)=>{const names=broken.filter(card=>card.level===at).map(card=>card.name);return names.length?`${title}: ${names.join(', ')}`:'';};
   view.line={level,text:'Всё фоновое остановлено',extra:[named('сбой','fail'),named('требуют внимания','warn')].filter(Boolean).join(' · ')};
  }else if(!broken.length){
   const upcoming=view.cards.filter(card=>Date.parse(card.nextAt)>now).sort((a,b)=>Date.parse(a.nextAt)-Date.parse(b.nextAt)),first=upcoming.filter(card=>card.nextAt===upcoming[0].nextAt);
   view.line={level,text:'Всё работает',extra:first.length?`следующее: ${first.map(card=>card.name).join(' и ')} · ${first[0].next}`:''};
  }else view.line={level,text:broken.length===1?`${broken[0].name}: ${broken[0].problem}`:[['Требуют внимания',broken.filter(card=>FOOTER_RANK[card.level]>=FOOTER_RANK.warn)],['На паузе',broken.filter(card=>card.paused)],['Не всё идёт',broken.filter(card=>FOOTER_RANK[card.level]<FOOTER_RANK.warn&&!card.paused)]].filter(([,cards])=>cards.length).map(([title,cards])=>`${title}: ${cards.map(card=>card.name).join(', ')}`).join(' · '),extra:view.cards.length>broken.length?`остальное работает · ${view.cards.length-broken.length} из ${view.cards.length}`:''};
 }
 const add=(list,label,value,tone='')=>{if(footerInt(value)!==null)list.push({label,value:value.toLocaleString('ru'),tone:tone==='warn'&&!value?'':tone});};
 // ADR 0309: the stored Person counts; absent until they are ready, so the block says so instead of showing zeros.
 const people=facts.recognition?.people||{},peopleRead=footerWhen(facts.recognition?.keptAt?.people&&new Date(facts.recognition.keptAt.people).toISOString(),now);view.peopleAt=peopleRead?footerNowrap(`на ${peopleRead}`):'';
 add(view.people,'всего людей',people.total);add(view.people,'с русским именем',people.ruName);add(view.people,'с портретом',people.portrait);add(view.people,'имя в очереди',people.nameQueue);add(view.people,'портрет в очереди',people.portraitQueue);
 add(view.people,'отложены после ошибки',people.deferred);add(view.people,'нет в источниках',people.noSource,'muted');if(people.attention>0)add(view.people,'требуют твоего решения',people.attention,'muted');
 const finds=facts.recognition?.epgTmdb?.finds||{};
 add(view.finds,'Названий в работе',finds.active);add(view.finds,'распознано кандидатов',finds.recognized);add(view.finds,'ждут попытки',footerInt(finds.ready)!==null&&footerInt(finds.retry)!==null?finds.ready+finds.retry:null);
 add(view.finds,'неоднозначные',finds.ambiguous,'muted');add(view.finds,'не найдены после 5 попыток',finds.notFound,'muted');
 const read=footerWhen(facts.recognition?.keptAt?.finds?new Date(facts.recognition.keptAt.finds).toISOString():facts.recognition?.generatedAt,now);view.findsAt=read?footerNowrap(`на ${read}`):'';
 // ADR 0315: stored counts carry their time; without `summary` the numbers were computed on read and nothing is said.
 const summary=index?.summary,summed=footerWhen(summary?.computedAt,now);view.asOfStale=!!summed&&summary.stale===true;
 view.asOf=summed?[footerNowrap(`Цифры на ${summed}`),view.asOfStale?'устарели':'',summary.previousProfile===true?'прогнозы по прошлой версии модели вкуса':''].filter(Boolean).join(' · '):'';
 return view;
}
function footerEscape(value){return String(value).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function footerBadge(level){const [glyph,label]=FOOTER_BADGE[level];return `<span class="footer-badge is-${level}" role="img" aria-label="${label}">${glyph}</span>`;}
function footerCard(card){
 const e=footerEscape,times=(card.last?`<span>последнее <b>${e(card.last)}</b></span>`:'')+(card.next?`<span class="footer-next">следующее <b>${e(card.next)}</b></span>`:'');
 const body=[`<span>${e(card.text)}</span>`,card.problem?`<span class="footer-problem">${e(card.problem)}</span>`:'',card.extra?`<span>${e(card.extra)}</span>`:'',card.queue?`<span>${e(card.queueLabel||'очередь')}: <b class="footer-nowrap">${e(card.queue)}</b></span>`:'',card.queue&&card.note?`<span class="footer-note">${e(card.note)}</span>`:''].join('');
 return `<li class="footer-card is-${card.level}" data-automation="${card.key}" style="--c:${card.color}"><div class="footer-card-head"><span class="footer-tile"><svg aria-hidden="true" viewBox="0 0 24 24">${card.icon}</svg></span><span class="footer-card-name">${e(card.name)}</span>${footerBadge(card.level)}</div>${body}${times?`<span class="footer-times">${times}</span>`:''}</li>`;
}
function footerQueueBlock(title,help,rows){return rows.length?`<section class="footer-box"><h3>${title}</h3><p>${help}</p><dl>${rows.map(row=>`<div${row.tone?` class="is-${row.tone}"`:''}><dt>${footerEscape(row.label)}</dt><dd>${footerEscape(row.value)}</dd></div>`).join('')}</dl></section>`:'';}
// The «Люди» and «Находки» blocks never disappear: without numbers they say whether these are still being read or could not be read, never a zero.
let footerFindsFailed=false;
function paintFooterQueues(view){
 const queues=$('#footer-queues'),heading=$('#footer-queues-title');if(heading)heading.hidden=false;
 const block=(title,help,rows)=>footerQueueBlock(title,help,rows)||`<section class="footer-box"><h3>${title}</h3><p>${footerFacts.recognition||footerFindsFailed?'не прочитано':'читаю…'}</p></section>`;
 if(queues)queues.innerHTML=block('Люди',['имена и портреты',view.peopleAt].filter(Boolean).join(' · '),view.people)+block('Фильмы из «Находок»',['названия из программы → фильмы',view.findsAt].filter(Boolean).join(' · '),view.finds);
}
const FOOTER_VALUES=['total','watched','rated','watchlist','missing','local','localNote','window','windowNote','taste'];
// AIR-993: the footer is read in parts, one after another. `state` and `index` are read on every refresh; `recognition` (the Discovery ledger) only while the details are open.
const FOOTER_READ_PARTS=['state','index'];
const FOOTER_PART_VALUES={state:['taste'],index:FOOTER_VALUES,recognition:[]};
const footerFacts={};
// The parts that have been on screen at least once: a later failure of such a part is a stale reading, not a missing one.
const footerShown=new Set();
// The pages of one browser share the last good answer of each part: one under 30 seconds old is shown without a read, an older one stands in (dated) when the read fails.
const FOOTER_STORE='iptv.footer.2',FOOTER_SHARE_MS=30000,FOOTER_KEEP_MS=86400000;
function storedFooter(){try{const kept=JSON.parse(window.localStorage?.getItem(FOOTER_STORE)||'null');return kept&&typeof kept==='object'?kept:{};}catch{return {};}}
function keptFooterPart(part,maxAge){const kept=storedFooter()[part],age=Date.now()-kept?.at;return kept?.data&&age>=0&&age<maxAge?{...kept,data:dropExpiredFooter(kept.data)}:null;}
// A block kept from an earlier read ages from that read, not from the copy that carries it.
function dropExpiredFooter(data,now=Date.now()){const expired=Object.entries(data.keptAt||{}).filter(([,at])=>!(now-at<FOOTER_KEEP_MS));if(!expired.length)return data;const fresh={...data,keptAt:{...data.keptAt}};for(const [key] of expired){if(key==='finds')fresh.epgTmdb={...fresh.epgTmdb,finds:null};else fresh[key]=null;delete fresh.keptAt[key];}return fresh;}
function footerDataAt(data,at){return Math.min(at,...Object.values(data?.keptAt||{}));}
function storeFooterPart(part,data){try{window.localStorage?.setItem(FOOTER_STORE,JSON.stringify({...storedFooter(),[part]:{at:Date.now(),data}}));}catch{/* a full or blocked store only costs the next page a read */}}
// AIR-993: a block the server could not read this time keeps the last read one (under a day old) with the time it was read; it never overwrites a number with «нет данных».
function footerKeepKnown(data,now=Date.now()){
 if(data?.part==='state')return footerKeepState(data,now);
 const known={index:{collection:block=>block?.state==='ok'&&['total','watched','rated','watchlist'].every(field=>footerInt(block[field])!==null),coverage:block=>footerInt(block?.confirmedFilmsTotal)!==null&&footerInt(block?.currentPredictionsTotal)!==null},recognition:{people:block=>footerInt(block?.total)!==null}}[data?.part];
 if(!known)return data;
 const kept=keptFooterPart(data.part,FOOTER_KEEP_MS),previous=kept?.data,merged={...data},times=[];
 for(const [key,read] of Object.entries(known)){
  const at=previous?.keptAt?.[key]??kept?.at;
  if(read(data[key])||!read(previous?.[key])||!(now-at<FOOTER_KEEP_MS))continue;
  merged[key]=previous[key];merged.keptAt={...merged.keptAt,[key]:at};times.push(at);
 }
 // The «Находки» counts sit one level down (`epgTmdb.finds`) and are kept the same way.
 if(data.part==='recognition'&&footerInt(data.epgTmdb?.finds?.active)===null){
  const last=previous?.epgTmdb?.finds,at=previous?.keptAt?.finds??kept?.at;
  if(footerInt(last?.active)!==null&&now-at<FOOTER_KEEP_MS){merged.epgTmdb={...merged.epgTmdb,finds:last};merged.keptAt={...merged.keptAt,finds:at};times.push(at);}
 }
 // An unread stored row has no time of its own: kept numbers keep theirs.
 if(times.length&&merged.summary&&!merged.summary.computedAt&&previous.summary)merged.summary=previous.summary;
 return times.length?merged:data;
}
// The `state` part keeps only facts, for under an hour: the taste model when its read failed, and the last success time of a source that now reads as unknown.
// Its state, code and problem are always the current answer's, so health is never taken from an earlier read.
function footerKeepState(data,now){
 const kept=keptFooterPart('state',FOOTER_KEEP_MS),previous=kept?.data,fresh=at=>now-at<3600000;
 if(!previous)return data;
 let merged=data;
 const profileAt=previous.keptAt?.profile??kept.at;
 if(!data.profile&&data.degraded?.includes('profile')&&previous.profile&&fresh(profileAt))merged={...merged,profile:previous.profile,keptAt:{...merged.keptAt,profile:profileAt}};
 let changed=false;
 const sources=data.integrations?.sources?.map(source=>{
  const last=previous.integrations?.sources?.find(item=>item.id===source.id),at=last?.keptAt??kept.at;
  if(source.state!=='unknown'||source.lastSuccessAt||!last?.lastSuccessAt||!fresh(at))return source;
  changed=true;return {...source,lastSuccessAt:last.lastSuccessAt,keptAt:at};
 });
 return changed?{...merged,integrations:{...merged.integrations,sources}}:merged;
}
function noteFooterKept(data){const times=Object.values(data?.keptAt||{}),stale=$('#status-stale-note');if(times.length&&stale){stale.hidden=false;stale.textContent=`Часть цифр не прочитана. Показаны данные от ${madridStamp(Math.min(...times))}.`;}}
function showFooterPart(part,data){renderFooterStatus(data);footerShown.add(part);}
function paintFooterLine(level,text,extra=''){
 const line=$('#footer-line'),badge=$('#footer-badge'),more=$('#footer-line-extra');
 if(line)line.textContent=text;if(more)more.textContent=extra;
 if(badge)badge.innerHTML=level?footerBadge(level):'';
}
function renderFooterStatus(data){
 const parts=data.part?[data.part]:['state','index','recognition'];
 for(const part of parts)footerFacts[part]=data;
 const view=footerView(footerFacts);
 for(const key of FOOTER_VALUES){if(!parts.some(part=>FOOTER_PART_VALUES[part].includes(key)))continue;const node=$('#footer-'+key);if(!node)continue;
  if(key==='taste')node.innerHTML=footerEscape(view.taste).replace(/ (v\d+)/,' <strong>$1</strong>');else node.textContent=view[key];}
 if(parts.includes('index')){const asOf=$('#footer-asof');if(asOf){asOf.textContent=view.asOf;asOf.hidden=!view.asOf;asOf.className=view.asOfStale?'footer-asof is-stale':'footer-asof';}}
 if(parts.includes('index'))for(const key of ['localMeter','windowMeter']){const meter=$('#footer-'+key);if(meter){meter.hidden=view[key]===null;meter.style?.setProperty?.('--fill',`${view[key]??0}%`);}}
 // The health line and the cards belong to `state`: another part may add a queue number but never restores health after a failed read.
 if(footerFacts.state&&!footerHealthLost){
  if(view.line)paintFooterLine(view.line.level,view.line.text,view.line.extra);else paintFooterLine('warn','статус недоступен');
  const cards=$('#footer-cards');if(cards)cards.innerHTML=view.cards.map(footerCard).join('');
 }
 paintFooterQueues(view);
 if(parts.includes('state')){const stale=$('#status-stale-note');if(stale){stale.hidden=true;stale.textContent='';}}
 // The note stands for as long as kept numbers are on screen, whichever part was painted last.
 noteFooterKept({keptAt:{...footerFacts.state?.keptAt,...footerFacts.index?.keptAt}});
}
// A failed refresh keeps the last confirmed counts on screen as a stale snapshot, says how old it is, and shows health as unavailable:
// an old «Всё работает» is never presented as the current state.
let footerHealthLost=false;
function markFooterStale(){const stale=$('#status-stale-note'),at=oldestFooterAt(footerReadAt,footerFacts.index);if(stale){stale.hidden=false;stale.textContent=at?`Не удалось обновить. Показаны данные от ${madridStamp(at)}.`:'Не удалось обновить.';}}
// The oldest of what is on screen: the last full read and any block kept from before it; 0 when neither is known.
function oldestFooterAt(readAt,index){const times=Object.values(index?.keptAt||{});if(readAt)times.push(readAt);return times.length?Math.min(...times):0;}
function markFooterUnreadable(){footerHealthLost=true;markFooterStale();paintFooterLine('warn','статус недоступен');const cards=$('#footer-cards');if(cards)cards.innerHTML='';}
function markFooterUnavailable(parts=FOOTER_READ_PARTS){for(const key of new Set(parts.flatMap(part=>FOOTER_PART_VALUES[part]))){const node=$('#footer-'+key);if(node)node.textContent=key.endsWith('Note')?'':'статус недоступен';}if(parts.includes('state'))paintFooterLine('warn','статус недоступен');}
// AIR-519. The kind of the last failed read stays on the stale note as `data-failure` (http_<status>, timeout, network, bad_json, render) and is removed
// by the next good read; nothing new is shown. A read that has not answered in FOOTER_READ_TIMEOUT_MS is aborted, so one hung request cannot stop the polling.
const FOOTER_READ_TIMEOUT_MS=45000;
function footerFailure(kind){const note=$('#status-stale-note');if(!note||!note.dataset)return;if(kind)note.dataset.failure=kind;else delete note.dataset.failure;}
// One part: a shared answer under 30 seconds old, otherwise a read. Answers null on success, else the kind of the failure.
async function readFooterPart(part,signal){
 let failure='network';
 const shared=keptFooterPart(part,FOOTER_SHARE_MS);
 if(shared){try{if(part==='state')footerHealthLost=false;showFooterPart(part,shared.data);return {at:footerDataAt(shared.data,shared.at)};}catch{/* an unreadable stored answer is read again */}}
 try{const response=await fetch('/api/enrichment/footer/status?part='+part+(part==='recognition'&&footerFacts.state?.integrations?.sources?.some(source=>source.id==='person_enrichment'&&source.lowerBound)?'&backlog=capped':''),signal?{signal}:undefined);if(!response.ok){failure='http_'+(Number.isInteger(response.status)?response.status:'error');throw new Error(failure);}failure='bad_json';const data=footerKeepKnown(await response.json());failure='render';if(part==='state')footerHealthLost=false;renderFooterStatus(data);footerShown.add(part);storeFooterPart(part,data);return {at:footerDataAt(data,Date.now())};}
 catch{return {failure:signal?.aborted?'timeout':failure};}
}
// The queue numbers behind «Показать детали», read when the details are opened and never by the 60-second refresh.
let footerDetailsLoading=false;
async function loadFooterDetails(){
 if(footerDetailsLoading||!$('#status-details')?.open)return;footerDetailsLoading=true;
 const controller=typeof AbortController==='function'?new AbortController():null,timer=controller&&typeof setTimeout==='function'?setTimeout(()=>controller.abort(),FOOTER_READ_TIMEOUT_MS):null;
 const note=$('#footer-details-note');
 try{
  if(note)note.hidden=true;
  footerFindsFailed=false;paintFooterQueues(footerView(footerFacts));
  const result=await readFooterPart('recognition',controller?.signal);
  if(result.failure){footerFindsFailed=true;paintFooterQueues(footerView(footerFacts));}
  // The note is only for a failure that leaves earlier numbers on screen; without numbers the block itself says it.
  if(note){const stale=!!result.failure&&footerShown.has('recognition');note.hidden=!stale;note.textContent=stale?'Очередь «Находок» не прочитана.':'';}
 }finally{if(timer!==null&&typeof clearTimeout==='function')clearTimeout(timer);footerDetailsLoading=false;}
}
async function loadPredictionQueue(options={}){
 if(footerLoading)return 'busy';footerLoading=true;
 const controller=typeof AbortController==='function'?new AbortController():null,timer=controller&&typeof setTimeout==='function'?setTimeout(()=>controller.abort(),FOOTER_READ_TIMEOUT_MS):null;
 const failed=[];let kind=null,oldest=Date.now();
 try{
  for(const part of FOOTER_READ_PARTS){
   const result=await readFooterPart(part,controller?.signal);
   if(!result.failure){oldest=Math.min(oldest,result.at);continue;}
   failed.push(part);kind=result.failure;
   // A stored answer replaces an empty line, under the date it was read.
   const kept=keptFooterPart(part,FOOTER_KEEP_MS);
   if(kept&&!footerShown.has(part)){try{showFooterPart(part,kept.data);const at=footerDataAt(kept.data,kept.at);footerReadAt=footerReadAt?Math.min(footerReadAt,at):at;}catch{}}
   // Health already on screen stops being current at once, not after the slower parts.
   if(part==='state'&&footerShown.has(part))markFooterUnreadable();
  }
  if(!failed.length){footerReady=true;footerReadAt=oldest;footerFailure(null);}
  else{
   footerFailure(kind);
   if(failed.includes('state')&&footerShown.has('state'))markFooterUnreadable();else if(footerShown.size)markFooterStale();
   const missing=failed.filter(part=>!footerShown.has(part));
   if(!options.quiet&&missing.length)markFooterUnavailable(missing);
  }
  // Open details are read again with every refresh, so their numbers do not stay at the first opening. The line is settled first.
  await loadFooterDetails();
  return !failed.length;
 }finally{if(timer!==null&&typeof clearTimeout==='function')clearTimeout(timer);footerLoading=false;}
}
function endedPhrase(at,now){const hours=Math.max(0,Math.floor((now-at)/3600000));let previous=now;const today=madridDay(now);do{previous-=3600000;}while(madridDay(previous)===today);if(madridDay(at)===madridDay(previous))return 'вчера';if(hours<1)return 'только что';return `${hours} ч назад`;}
function programmeStatus(model=viewingWindow()){
 const title='Границы сохранённого снимка. Это не гарантия, что у каждого канала есть передача до конца окна.';
 if(!model?.envelope||model.black)return {level:'critical',badge:'Нет актуального окна',coverage:'Программа и архив недоступны; ждём обновления',title:model?.basis==='estimate'?'У снимка не было окна. Оценка по времени снимка тоже закончилась.':'Сохранённое окно закончилось или его не удалось прочитать.'};
 if(model.basis==='estimate')return {level:'warning',badge:'Окно оценено по снимку',coverage:`Оценка по времени снимка · программа до ${madridStamp(model.retained.to)}`,title};
 if(!model.future){const span=model.archive.to-model.archive.from;const ended=`Программа закончилась ${endedPhrase(model.retained.to,model.now)}`;const archive=`Архив с ${madridStamp(model.archive.from)}`;if(span<=3600000)return {level:'warning',badge:'Архив заканчивается',coverage:`${ended} · ${archive} · осталось меньше часа`,title};return {level:'warning',badge:'Будущее закончилось',coverage:`${ended} · ${archive}`,title};}
 const archive=model.archive?`Архив с ${madridStamp(model.archive.from)} · `:'';
 // The retained future runs to the last show the feed really had (never past the saved window); a skipped refresh keeps it until
 // those shows start, with the data age said out loud so an old programme is never passed off as a fresh one.
 const savedAt=finiteTime(report?.publishedAt),age=savedAt===null?null:Math.max(0,model.now-savedAt);
 const ageText=age===null?'':`Обновлено ${ageWords(age)} назад · `,stale=age!==null&&age>PROGRAMME_STALE_MS;
 // Known future programming comes from the feed's real last show, never from the saved window's edge. When that show has already
 // started the schedule ahead is unknown, whatever the window still allows; nothing is extended to the retention edge.
 const feedEnd=model.epgEnd;
 if(Number.isFinite(feedEnd)&&feedEnd<=model.now)return {level:'warning',badge:'Будущей программы нет',coverage:`${archive}${ageText}Лента закончилась ${endedPhrase(feedEnd,model.now)} · расписание дальше неизвестно`,title:'Последний показ в сохранённой ленте уже начался. Показов впереди нет, и расписание не додумывается: ждём нового обновления.'};
 const knownEnd=Number.isFinite(feedEnd)?Math.min(model.retained.to,feedEnd):model.retained.to;
 const left=`осталось ${ageWords(Math.max(0,knownEnd-model.now))}`;
 if(stale)return {level:'warning',badge:'Данные устарели',coverage:`${archive}Обновлено ${ageWords(age)} назад · известные показы до ${madridStamp(knownEnd)} (${left})`,title:'Обновление программы пропущено. Показано расписание последней целостной публикации: изменения и отмены эфира после неё не учтены.'};
 return {level:'ok',badge:'Программа актуальна',coverage:`${archive}Программа до ${madridStamp(knownEnd)}${age===null?'':' · обновлено '+ageWords(age)+' назад'}`,title};
}
const PROGRAMME_STALE_MS=36*3600000;
function ageWords(ms){const hours=Math.floor(ms/3600000);if(hours<1)return 'меньше часа';if(hours<48)return `${hours} ч`;return `${Math.floor(hours/24)} дн`;}
// A failed load or background refresh of the programme: a plain message and a retry. No reason codes, and nothing on screen is relabelled or locked.
function renderRefreshNote(){
 const note=$('#refresh-note'),text=$('#refresh-note-text');if(!note)return;
 note.hidden=!programmeRefreshError;
 if(text)text.textContent=programmeRefreshError?(programmeReady?'Не удалось обновить.':'Не удалось загрузить программу.'):'';
}
async function retryProgramme(){
 const button=$('#refresh-retry');if(button)button.disabled=true;
 try{await loadProgramme({quiet:true});}
 finally{if(button)button.disabled=false;renderRefreshNote();}
}
function updateProgrammeStatus(){
 renderRefreshNote();
 const badge=$('#connection-badge'),coverage=$('#snapshot-coverage'),updated=$('#snapshot-updated'),note=$('#window-note');
 if(!report){if(badge&&programmeRefreshError){badge.textContent='Ошибка обновления';badge.classList?.remove('is-ok','is-warning','is-critical');badge.classList?.add('is-error');}return;}
 const status=programmeStatus();
 if(updated){const published=Date.parse(report.publishedAt);updated.textContent=Number.isFinite(published)?`Обновлено ${madridStamp(published)}`:'Обновлено — нет данных';}
 if(coverage){coverage.textContent=status.coverage;coverage.title=status.title;}
 if(badge){badge.classList?.remove('is-ok','is-warning','is-critical','is-error');if(programmeRefreshError){badge.textContent='Ошибка обновления';badge.title='Последний снимок сохранён. Ошибка обновления не заменяет состояние окна.';badge.classList?.add('is-error');}else{badge.textContent=status.badge;badge.title=status.title;badge.classList?.add(status.level==='ok'?'is-ok':status.level==='warning'?'is-warning':'is-critical');}}
 if(note){note.hidden=!blackZone();note.textContent=state.lastChanceOnly?'Последний шанс сейчас не к чему применить: доступных показов нет. Фильтры не изменены.':'Окно программы закончилось. Показаны фильмы из watchlist без расписания. Архив и «Скоро» пусты, пока не придёт новый снимок.';}
}
function updateSourceInfo(){updateProgrammeStatus();}
// AIR-393: the films a Ratings run changed, as expandable groups like the watchlist event. Only groups that have films are drawn. A film is a local
// link only when the event carries a TMDB id. A current owner conflict (response-only titleState, not a stored field)
// reads «Названия расходятся». A film without a stored title and without that conflict reads «Название недоступно», never its technical id.
// A response-only titleLabel original_title says the title is the original one, shown because the Film has no other yet.
// AIR-1108: one card for every event type. A renderer returns `{title, lines, body, rows, notes, extra}`: the headline and at most a couple of lines up front,
// then the visible film lists (`body`), and everything technical (`rows`, `notes`, `extra`) folded under «Подробности». `title`, `body`, `notes` and `extra` are HTML.
const eventInt=v=>Number.isInteger(v)&&v>=0;
const eventCount=(v,unknown='неизвестно')=>eventInt(v)?String(v):unknown;
function pluralRu(n,one,few,many){return n%10===1&&n%100!==11?one:n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?few:many;}
const countRu=(n,one,few,many)=>`${n} ${pluralRu(n,one,few,many)}`;
const eventRating=value=>typeof value==='number'&&Number.isFinite(value)&&value>=.5&&value<=5&&value*2%1===0?String(value).replace('.',','):null;
// Prediction events mark the zone of a rating: below 3, 3–3.5, 4 and up. Drawn at render time, so stored events get it too.
const ratingZone=value=>value<3?'low':value<4?'mid':'high';
const eventStars=(value,what='оценка',zone='')=>{const r=eventRating(value);return r?`<span class="event-stars${zone&&` is-${zone}`}" aria-label="${what} ${r} из 5">${r} ★</span>`:'';};
function eventFilmList(title,items){return items.length?`${title?`<p class="event-group-title">${title}</p>`:''}<ul class="event-films">${items.map(([label,mark])=>`<li><span>${label}</span>${mark||''}</li>`).join('')}</ul>`:'';}
function eventStamp(value,options={day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}){const t=Date.parse(value);return Number.isFinite(t)?madridStamp(t,options):null;}
function eventRestLine(n){return eventInt(n)&&n>0?`<p class="event-line">ещё ${n} без детализации</p>`:'';}
const ratingsFilms=(details,key)=>Array.isArray(details?.[key])?details[key].filter(f=>f&&typeof f==='object'):[];
function ratingsFilmLabel(f){const conflict=f?.titleState==='title_conflict',named=typeof f.title==='string'&&f.title.trim()?escapeHTML(f.title):'',text=conflict?`Названия расходятся${Number.isInteger(f.year)?` (${f.year})`:''}`:named?`${named}${Number.isInteger(f.year)?` (${f.year})`:''}${f.titleLabel==='original_title'?', исходное название':''}`:'Название недоступно',id=f.removed?null:canonicalFilmId(f.filmId)||canonicalFilmId(f.id);return id?`<a href="${escapeHTML(filmHref(id))}">${text}</a>`:text;}
// New and changed ratings are one visible list. «3 → 4,5 ★» only when the earlier value was stored as a number.
function ratingsSummary(details){
 const list=[],unrated=[];let added=0,changed=0;
 const add=f=>{if(eventRating(f.rating)){added++;list.push([ratingsFilmLabel(f),eventStars(f.rating)]);}};
 for(const f of ratingsFilms(details,'added'))eventRating(f.rating)?add(f):unrated.push([ratingsFilmLabel(f),'']);
 for(const f of ratingsFilms(details,'updated')){
  const to=eventRating(f.rating),from=eventRating(f.from);
  if(to&&from){changed++;list.push([ratingsFilmLabel(f),`<span class="event-stars" aria-label="оценка изменена с ${from} на ${to}">${from} → ${to} ★</span>`]);}
  else if(to)add(f);
 }
 for(const f of ratingsFilms(details,'rated'))eventRating(f.rating)?add(f):list.push([ratingsFilmLabel(f),'']);
 const more=details?.more&&typeof details.more==='object'?details.more:{},rest=['added','updated','rated','resolved'].reduce((sum,key)=>sum+(eventInt(more[key])?more[key]:0),0);
 return {list,unrated,added,changed,rest};
}
function ratingsDetailsHTML(details){
 if(!details||typeof details!=='object')return '';
 const {list,rest}=ratingsSummary(details),gap=details.incomplete===true?'<p class="event-line">Часть изменений не удалось назвать: список неполный.</p>':'';
 return gap+eventFilmList('',list)+eventRestLine(rest);
}
function ratingsTitle(added,changed){
 const marks=n=>countRu(n,'оценка','оценки','оценок'),verb=(n,one,few,many)=>pluralRu(n,one,few,many);
 if(added&&changed)return `${verb(added,'Добавлена','Добавлено','Добавлено')} ${marks(added)}, ${verb(changed,'изменена','изменены','изменено')} ${changed}`;
 if(added)return `${verb(added,'Добавлена','Добавлено','Добавлено')} ${marks(added)}`;
 return `${verb(changed,'Изменена','Изменены','Изменено')} ${marks(changed)}`;
}
// Why a slot step of a Ratings run failed, from stored codes only. An event without `failure` did not record the step: nothing is inferred.
const RATINGS_STEP_TEXT=Object.assign(Object.create(null),{run_read:'чтение состояния запуска',run_start:'создание запуска',run_step:'обработка запуска'}),RATINGS_PHASE_TEXT=Object.assign(Object.create(null),{diary:'чтение Diary',removal:'проверка удалений'});
const RATINGS_CLASS_TEXT=Object.assign(Object.create(null),{d1_overloaded:'база данных перегружена',d1_unavailable:'база данных недоступна',d1_error:'ошибка базы данных',epoch_mismatch:'режим синхронизации сменился во время запуска',schema_absent:'нужная таблица базы данных отсутствует',slot_closed:'запуск по расписанию уже закрыт',write_contention:'одновременная запись в базу данных',authority_held:'данные оценок закрыты для записи',program_error:'ошибка в программе',other:'неклассифицированная ошибка'});
const RATINGS_REASON_TEXT=Object.assign(Object.create(null),{d1_unavailable:'база данных недоступна',epoch_mismatch:'режим синхронизации сменился во время запуска',schema_absent:'нужная таблица базы данных отсутствует',slot_closed:'запуск по расписанию уже закрыт',diary_failed:'Diary не удалось прочитать',diary_unconfirmed:'чтение Diary не подтверждено',network_error:'связь с Letterboxd не удалась',config_invalid:'неверная настройка хранилища',storage_unsupported:'хранилище оценок не поддерживается',evidence_contradictory:'обработка оценок остановлена после повторных прерываний',owner_unknown:'не удалось подтвердить создание запуска',port_absent:'обновление оценок не настроено',lease_lost:'потеряна аренда шага',window_elapsed:'закончилось окно запуска',step_cap:'исчерпан лимит шагов',background_paused:'фоновая работа приостановлена',challenge:'Letterboxd потребовал проверку браузера',http_403:'Letterboxd отклонил запрос',upstream_blocked:'Letterboxd заблокировал запрос',http_429:'Letterboxd ограничил частоту запросов',upstream_cooldown:'действует пауза после ограничения Letterboxd',unknown:'выполнение прервано',interrupted:'выполнение прервано',abandoned:'выполнение прервано',run_mismatch:'запуск не совпал с ожидаемым',not_running:'запуск уже не выполнялся',budget_exhausted:'исчерпан лимит повторов',authority_held:'данные оценок закрыты для записи'});
// An outcome that says why by itself, for an event without a reason.
const RATINGS_OUTCOME_TEXT=Object.assign(Object.create(null),{blocked:'Letterboxd заблокировал запрос',rate_limited:'Letterboxd ограничил частоту запросов',interrupted:'выполнение прервано',skipped_missed:'запуск по расписанию пропущен'});
function ratingsFailureNotes(event){
 const failure=event.failure&&typeof event.failure==='object'?event.failure:null,cls=RATINGS_CLASS_TEXT[failure?.class],interrupted=ratingsInterrupted(event),done=interrupted?'прерван':'не выполнен';
 if(cls){
  const step=RATINGS_STEP_TEXT[failure.step],phase=RATINGS_PHASE_TEXT[failure.runPhase];
  return [step?`${interrupted?'Прерван':'Не выполнен'} шаг: ${step}${phase?` (этап: ${phase})`:''}.`:`Какой именно шаг ${done}, не записано.`,`Причина: ${cls}.`];
 }
 const reason=RATINGS_REASON_TEXT[event.reason]||RATINGS_OUTCOME_TEXT[event.outcome],named=typeof event.reason==='string'&&event.reason!==''&&event.reason!=='step_failed';
 // A missed run had no step to name.
 if(event.outcome==='skipped_missed')return [`Причина: ${reason}.`];
 if(reason)return [`Причина: ${reason}.`,`Какой именно шаг ${done}, не записано.`];
 return named?['Причина не из известного списка.',`Какой именно шаг ${done}, не записано.`]:[`Какой именно шаг ${done} и почему, не записано.`];
}
function ratingsCard(event){
 const d=event.diary&&typeof event.diary==='object'?event.diary:null,r=event.removal&&typeof event.removal==='object'?event.removal:null,details=event.details&&typeof event.details==='object'?event.details:null;
 const causes={blocked:'Letterboxd заблокировал запрос',rate_limited:'Letterboxd ограничил частоту запросов',failed:'Diary не удалось прочитать',interrupted:'Выполнение прервано',abandoned:'Выполнение прервано'},legacyWhy={lease_lost:'Выполнение прервано: потеряна аренда шага',unknown:'Выполнение прервано',run_mismatch:'Выполнение прервано',not_running:'Выполнение прервано',window_elapsed:'Выполнение прервано: закончилось окно запуска',step_cap:'Выполнение прервано: исчерпан лимит шагов'};
 const unmatched=ratingsUnmatched(event),unmatchedText=unmatched?`не сопоставлено: ${countRu(unmatched,'новая запись','новые записи','новых записей')}`:'',finished=event.state==='finished'||(event.state===undefined&&event.outcome==='finished');
 const status=eventPresentationStatus(event),cause=status==='interrupted'?(legacyWhy[event.reason]||causes[event.cause]):causes[event.cause],phase={diary:'Diary',removal:'проверка удалений'}[event.interruptedPhase];
 const rows=[];
 if(d){rows.push(['Diary: записей проверено',eventCount(d.rows)],['Новых фактов',eventCount(d.written)],['Без изменений',eventInt(d.unchanged)&&eventInt(d.skipped)?String(d.unchanged+d.skipped):eventCount(d.unchanged)]);if(eventInt(d.conflicts)&&d.conflicts>0)rows.push(['Конфликтов',String(d.conflicts)]);}
 if(r){if(eventInt(r.rated)&&r.rated>0)rows.push(['Оценок удалённых фильмов найдено',String(r.rated)]);rows.push(['Удалений обработано',eventCount(r.resolved)]);}
 const summary=ratingsSummary(details),extra=eventFilmList('Просмотры без оценки',summary.unrated)+eventFilmList('Оценка записана в событие об удалении',ratingsFilms(details,'resolved').map(f=>[ratingsFilmLabel(f),eventStars(f.rating)]));
 const lines=[];let title;
 if(!finished){
  title=status==='interrupted'?'Проверка оценок прервана':'Оценки не обновились';
  if(cause)lines.push(`${cause}${phase?` (этап: ${phase})`:''}`);
 }else if(details?.incomplete===true)title='Оценки обновлены';
 else if(!summary.rest&&(summary.added||summary.changed))title=ratingsTitle(summary.added,summary.changed);
 else if(!summary.rest&&summary.unrated.length)title=`${pluralRu(summary.unrated.length,'Добавлен','Добавлено','Добавлено')} ${countRu(summary.unrated.length,'просмотр','просмотра','просмотров')} без оценки`;
 else if(!details&&d&&d.written===0)title=unmatched?'':'Новых оценок нет';
 else title='Оценки обновлены';
 if(unmatched)title=title?`${title} · ${unmatchedText}`:unmatchedText[0].toUpperCase()+unmatchedText.slice(1);
 if(finished&&!details&&d&&eventInt(d.written)&&d.written>0)lines.push(`Новых записей: ${d.written}`);
 const failure=event.state==='finished'?ratingsStoredFailure(event):null;
 if(failure&&d?.pages>0)lines.unshift(`Diary прочитан, но один из шагов запуска ${ratingsInterrupted(event)?'был прерван':'не выполнен'}.`);
 else if(failure){title=status==='interrupted'?'Проверка оценок прервана':'Оценки не обновились';lines.unshift(`Один из шагов запуска ${ratingsInterrupted(event)?'был прерван':'не выполнен'}.`);}
 return {title,lines,body:ratingsDetailsHTML(details),rows,notes:event.failure||ratingsStoredFailure(event)?ratingsFailureNotes(event):[],extra};
}
function predictionSuccess(details){return Array.isArray(details?.success)?details.success.filter(f=>f&&typeof f==='object'):[];}
function predictionFailure(details){return Array.isArray(details?.failure)?details.failure.filter(f=>f&&typeof f==='object'):[];}
function predictionDetailsHTML(details){return eventFilmList('',predictionSuccess(details).map(f=>[predictionEventFilmLabel(f),eventStars(f.rating,'прогноз',ratingZone(f.rating))]));}
// Sources and recorded failures of the run: kept, folded.
function predictionTechnicalHTML(details){
 const success=predictionSuccess(details),failure=predictionFailure(details);
 const sources=eventFilmList('Источники прогнозов',success.map(f=>[`${predictionEventFilmLabel(f)} · ${predictionEventSourceLine(f.source)}`,'']));
 const failed=eventFilmList(`Не удалось получить прогноз · ${failure.length}`,failure.map(f=>[`${predictionEventFilmLabel(f)} · ${escapeHTML(predictionEventFailureReason(f))} · неудачных попыток: ${Number.isInteger(f.attempts)&&f.attempts>=1?f.attempts:'нет данных'}`,'']));
 return sources+failed;
}
// AIR-548 (ADR 0180). A start attempt that a live runner lease turned away: a neutral card, never an error and never a run. It states the attempt, not a count of processed films, and does not claim a separate
// Scheduled Task tick (the correlation is a request id). Every stored value is read through a strict check and escaped; the trigger and the reason are fixed sentences.
function skippedStartCard(event){
 const safe=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v)?v:null,ageMs=Number.isFinite(event.holderAgeMs)&&event.holderAgeMs>=0?event.holderAgeMs:null;
 const trigger=event.trigger==='scheduled'?'по расписанию':event.trigger==='manual'?'вручную':null,holder=safe(event.holderRunId),request=safe(event.requestId),attempt=`Попытка запуска${trigger?` (${trigger})`:''} отклонена`;
 // AIR-575 (ADR 0190): a start refused because the catalog was held by an EPG publication. Fixed sentences chosen by two known codes; nothing else from the stored event is printed.
 if(event.reason==='catalog_held'){
  const cause=event.cause==='discovery_fence'||event.cause==='discovery_incomplete'?event.cause:null;
  const why=cause==='discovery_fence'?'каталог временно закрыт для чтения':cause==='discovery_incomplete'?'каталог ещё загружается':'каталог временно недоступен';
  return {title:'Запуск прогнозов пропущен',lines:['Каталог временно недоступен'],notes:[`${attempt}: ${why}. Фильмы не обрабатывались.`,...(request?[`Запрос: <code>${escapeHTML(request)}</code>. Код: <code>prediction_catalog_held</code>${cause?` · причина: <code>${cause}</code>`:''}.`]:[])]};
 }
 const notes=[`${attempt}: уже работает другой пакет. Фильмы не обрабатывались, очередь не менялась.`];
 if(holder)notes.push(`Выполняется пакет <code>${escapeHTML(holder.slice(0,8))}</code>${ageMs!==null?` · работает ${Math.max(0,Math.round(ageMs/60000))} мин`:''}.`);
 if(request)notes.push(`Запрос: <code>${escapeHTML(request)}</code>. Код: <code>already_running</code>.`);
 return {title:'Запуск прогнозов пропущен',lines:['Предыдущий ещё выполняется'],notes};
}
// AIR-508. The system codes a batch v2 terminal Event may show beside its sentence. Only a stored `stopReason`/`reason` that is in this list is printed; anything else reads «код не указан».
const BATCH_V2_STOP_CODES=['quota','time_budget','parse_error','storage_error','model_error','model_unavailable','api_error','lease_lost','lease_expired','runner_aborted','priority_changed','profile_changed','format_error_storm','external_termination','lease_lost_recovered','selected_not_settled'];
const predictedTitle=n=>`${pluralRu(n,'Спрогнозирован','Спрогнозировано','Спрогнозировано')} ${countRu(n,'фильм','фильма','фильмов')}`;
const windowWaitLine=hot=>eventInt(hot)&&hot>0?`В окне просмотра ждут ещё ${hot}`:null;
function coverageNotes(coverage){
 const out=[];
 if(eventInt(coverage?.currentPredictionsTotal)&&eventInt(coverage?.confirmedFilmsTotal))out.push(`Локальная база: ${coverage.currentPredictionsTotal} из ${coverage.confirmedFilmsTotal} · ${formatCoveragePercent(coverage.localPercent)}.`);
 if(eventInt(coverage?.windowCurrentPredictions)&&eventInt(coverage?.windowFilmsTotal))out.push(`Окно просмотра: ${coverage.windowCurrentPredictions} из ${coverage.windowFilmsTotal} · ${formatCoveragePercent(coverage.windowPercent)}.`);
 return out;
}
function batchV2TerminalCard(event,delta,outcome,reason,hot,cold){
 const failed=Number.isInteger(delta.failed)?delta.failed:(Number.isInteger(event.failed)?event.failed:0),added=delta.added??event.added??0,updated=delta.updated??event.updated??0,selected=Number.isInteger(event.selectedCount)?event.selectedCount:null;
 const ok=event.stage==='complete'&&failed===0,withErrors=event.stage==='complete'&&failed>0,details=event.details&&typeof event.details==='object'?event.details:null;
 const done=details?predictionSuccess(details).length:(eventInt(added)&&eventInt(updated)?added+updated:0);
 const title=(ok||withErrors)&&done?predictedTitle(done):ok?'Пакет прогнозов обработан':withErrors?'Пакет прогнозов обработан с ошибками':'Пакет прогнозов прерван';
 const stopCode=event.stopReason||event.reason,code=ok||withErrors||NORMAL_RUN_REASONS.includes(stopCode)?null:BATCH_V2_STOP_CODES.includes(stopCode)?`Код: <code>${stopCode}</code>.`:'Код не указан.';
 const explain=ok?(details?null:outcome?.long):withErrors?null:reason,hotLeft=event.hotRemaining??(Number.isInteger(hot)?hot:null),coldLeft=event.coldRemaining??(Number.isInteger(cold)?cold:null);
 const lines=[];
 if(withErrors)lines.push(`Не удалось получить прогноз: ${countRu(failed,'фильм','фильма','фильмов')}, ${pluralRu(failed,'он остаётся','они остаются','они остаются')} для повторной попытки`);
 else if(!ok&&explain)lines.push(explain);
 const wait=windowWaitLine(hotLeft);if(wait)lines.push(wait);
 const rows=[];
 if(details)rows.push(['Обработано',eventCount(details.processed,'нет данных')]);
 else{if(selected!==null)rows.push(['В пакете',String(selected)]);rows.push(['Новых прогнозов',eventCount(added,'нет данных')],['Пересчитано',eventCount(updated,'нет данных')],['Не удалось',String(failed)]);}
 // A film_id run states no queue remainder at all (it is a census of the whole catalog), so the row is not drawn as unknown.
 if(event.keyScheme!=='film_id')rows.push(['Осталось в очереди',`hot ${eventCount(hotLeft,'нет данных')} · cold ${eventCount(coldLeft,'нет данных')}`]);
 const notes=[...(details?[]:coverageNotes(event.snapshot?.coverage)),...(ok&&explain?[explain]:[]),...(code?[code]:[])];
 return {title,lines,body:details?predictionDetailsHTML(details):'',rows,notes,extra:details?predictionTechnicalHTML(details):''};
}
const PREDICTION_STOP_TEXT={lease_lost_recovered:'Запуск потерял право записи; следующий запуск закрыл его. Сохранённые прогнозы на месте.',selected_not_settled:'Запуск завершён раньше, чем обработаны все фильмы пакета.',quota:'Достигнут доступный лимит. Сохранённый прогресс продолжится в следующем запуске.',time_budget:'Закончилось время прохода. Прогресс сохранён.',parse_error:'Некоторые ответы не удалось разобрать; фильмы остаются для повторной попытки.',storage_error:'Часть результатов не удалось сохранить. Следующий запуск повторит попытку.',model_error:'Модель не завершила часть прогнозов. Следующий запуск продолжит очередь.',model_unavailable:'Модель временно недоступна. Сохранённый прогресс не потерян.',api_error:'Сервис временно недоступен. Сохранённый прогресс не потерян.',lease_lost:'Запуск потерял право записи и безопасно остановлен.',lease_expired:'Предыдущий запуск оборвался. Сохранённые прогнозы переиспользуются.',runner_aborted:'Запуск оборвался до завершения. Сохранённый прогресс не потерян.',priority_changed:'Очередь изменилась; следующий запуск продолжит с актуального приоритета.',profile_changed:'Модель вкуса изменилась между запусками.',format_error_storm:'Несколько фильмов подряд получили ответы неверного формата. Проход остановлен, результаты сохранены.',external_termination:'Запуск остановлен извне. Сохранённый прогресс не потерян.'};
function predictionCard(event,olderEnrichment){
 if(event.presentation==='batch_v2_skipped')return skippedStartCard(event);
 const version=event.queueSchemaVersion;
 if(version>=6){
  const delta=event.delta||{added:event.added??0,updated:event.updated??0,failed:event.failed??0},snapshot=event.snapshot||{},coverage=snapshot.coverage||{},queue=snapshot.queue||{},stop=event.stopReason||event.reason,outcome=queueOutcomeText({...queue,hotPending:queue.hotPending??event.hotRemaining,coldPending:queue.coldPending??event.coldRemaining},Date.parse(event.at),coverage),reason=NORMAL_RUN_REASONS.includes(stop)?outcome?.long:PREDICTION_STOP_TEXT[stop],hot=queue.hotPending??event.hotRemaining,cold=queue.coldPending??event.coldRemaining;
  if(event.presentation==='batch_v2_terminal')return batchV2TerminalCard(event,delta,outcome,reason,hot??'нет данных',cold??'нет данных');
  const queueRow=['Осталось в очереди',`${eventCount(hot,'нет данных')} в окне · ${eventCount(cold,'нет данных')} вне окна`];
  if(['started','resumed'].includes(event.stage)){
   const size=snapshot.currentBatchSize||event.currentBatchSize,rows=[queueRow];
   if(eventInt(queue.deferredByRetry)&&queue.deferredByRetry>0)rows.push(['Отложены до повтора',String(queue.deferredByRetry)]);
   if(eventInt(size)&&size>0)rows.push(['Текущий пакет',String(size)]);
   return {title:event.runState==='recovered'?'Прогнозы восстановлены':event.stage==='resumed'?'Прогнозы продолжены':'Прогнозы запущены',lines:[windowWaitLine(hot)],rows,notes:coverageNotes(coverage)};
  }
  const title=event.stage==='running'?'Прогнозы считаются · промежуточный итог':event.stage==='partial'||event.stage==='blocked'?'Прогнозы приостановлены':'Прогнозы обновлены';
  const rows=[['Добавлено с начала запуска',eventCount(delta.added??0)],['Пересчитано',eventCount(delta.updated??0)],['Не удалось',eventCount(delta.failed??0)],queueRow];
  if(Number.isInteger(delta.predictionGain)&&delta.predictionGain!==0)rows.push(['Актуальных прогнозов',`${delta.predictionGain>0?'+':''}${delta.predictionGain}`]);
  if(eventInt(event.batchesProcessed)&&event.batchesProcessed>1)rows.push(['Пакетов обработано',String(event.batchesProcessed)]);
  return {title,lines:[reason,windowWaitLine(hot)],rows,notes:[...coverageNotes(coverage),...(stop?[`Причина: ${escapeHTML(stop)}.`]:[])]};
 }
 if(['started','resumed'].includes(event.stage)){
  const rows=[['Вне окна ждут прогноза',eventCount(event.coldRemaining,'нет данных')],['В окне ждут прогноза',eventCount(event.hotRemaining,'нет данных')]];
  if(eventInt(event.currentBatchSize)&&event.currentBatchSize>0)rows.push(['Текущий пакет',String(event.currentBatchSize)]);
  return {title:event.stage==='resumed'?'Прогнозы продолжены':'Прогнозы запущены',lines:[windowWaitLine(event.hotRemaining)],rows};
 }
 const added=event.added??event.created??0,updated=event.updated??event.recalculated??0,changed=added+updated;
 if(version>=3){
  const reason={quota:'Достигнут лимит использования. Сохранённый прогресс продолжится в следующем запуске.',time_budget:'Закончилось время прохода. Прогресс сохранён.',parse_error:'Не удалось разобрать часть ответов. Эти фильмы остаются в очереди.',storage_error:'Часть результатов не удалось сохранить. Следующий запуск повторит попытку.',model_error:'Часть прогнозов не рассчитана. Следующий запуск продолжит очередь.',lease_expired:'Предыдущий запуск оборвался. Сохранённые прогнозы переиспользуются.',profile_changed:'Модель вкуса изменилась между запусками.',format_error_storm:'Несколько фильмов подряд получили ответы неверного формата. Проход остановлен, результаты сохранены.'}[event.reason];
  const missing=version>=5?'нет данных':0,hot=event.hotRemaining??missing,rows=[['Добавлено',eventCount(added)],['Пересчитано',eventCount(updated)],['Не удалось',eventCount(event.failed??0)],['В окне ждут прогноза',String(eventInt(hot)?hot:'нет данных')]];
  if(version>=4){const cold=event.coldRemaining??missing;rows.push(['Вне окна ждут прогноза',String(eventInt(cold)?cold:'нет данных')]);}
  return {title:event.stage==='running'?'Прогнозы считаются · промежуточный итог':event.stage==='blocked'?'Прогнозы ждут следующего запуска':event.stage==='partial'?(version>=5?'Прогнозы приостановлены':'Прогнозы сохранены, проход прерван'):'Прогнозы обновлены',lines:[reason,windowWaitLine(hot)],rows,notes:[...(version>=5&&event.reason?[`Причина: ${escapeHTML(event.reason)}`]:[]),...(event.stopReason==='eligible_queue_empty'&&event.failed?['Фильмы с ошибками сохранены для повторной попытки.']:[])]};
 }
 const remaining=Number.isInteger(event.remaining)?event.remaining:null,previous=Number.isInteger(olderEnrichment?.remaining)&&(!version||version===olderEnrichment.queueSchemaVersion)?olderEnrichment.remaining:null,arrived=previous===null||remaining===null?null:remaining-previous+changed;
 const rows=[['Новых за проход',eventCount(added)],['Пересчитано',eventCount(updated)],['Не удалось',eventCount(event.failed??0)]];
 if(remaining!==null)rows.push(['После прохода ждут прогноза',`${remaining}${Number.isInteger(event.hotRemaining)?` (в окне просмотра: ${event.hotRemaining})`:''}`]);
 return {title:event.stage==='partial'||event.failed||event.pending?'Пакет прогнозов прерван':eventInt(changed)&&changed>0?predictedTitle(changed):'Очередь проверена',lines:[windowWaitLine(event.hotRemaining)],rows,notes:[...(arrived>0?[`Очередь: ${previous} + ${arrived} поступило − ${changed} готово = ${remaining}.`]:[]),...(event.reason?[`Причина: ${escapeHTML(event.reason)}`]:[])]};
}
function predictionEventFilmLabel(f){
 const text=typeof f.title==='string'&&f.title.trim()?`${escapeHTML(f.title)}${Number.isInteger(f.year)?` (${f.year})`:''}`:'Название недоступно';
 const id=f.removed?null:canonicalFilmId(f.filmId);
 return id?`<a href="${escapeHTML(filmHref(id))}">${text}</a>`:text;
}
function predictionEventSourceLine(source){
 if(!source||typeof source!=='object')return 'Источник: не указан';
 const kinds=Array.isArray(source.kinds)?source.kinds.filter(k=>k==='metadata'||k==='model_knowledge'||k==='web_research'):[];
 if(!kinds.length)return 'Источник: не указан';
 const names={metadata:'метаданные',model_knowledge:'знания модели',web_research:'веб-исследование'};
 let text=kinds.map(k=>names[k]).join(', ');
 const accesses=Array.isArray(source.accesses)?source.accesses.filter(a=>a==='full_text'||a==='partial_text'||a==='search_snippet'):[];
 if(kinds.includes('web_research')&&accesses.length===1){
  const pub={full_text:'полный текст',partial_text:'часть текста',search_snippet:'фрагмент поиска'}[accesses[0]];
  if(pub)text+=` (${pub})`;
 }
 const authors=Array.isArray(source.authors)?source.authors.filter(a=>typeof a==='string'&&a.trim()).slice(0,3).map(a=>escapeHTML(a.trim())):[];
 if(authors.length)text+=` · ${authors.join(', ')}`;
 return `Источник: ${text}`;
}
function predictionEventFailureReason(f){
 if(f.exhausted===true)return 'Достигнут лимит повторных попыток';
 const claimed={preflight_validation_failed:'Прогноз не прошёл предварительную проверку',insufficient_evidence:'Недостаточно подтверждений для прогноза',json_unparseable:'Ответ модели не удалось разобрать',request_too_large:'Ответ модели слишком большой'}[f.claimed];
 if(claimed)return claimed;
 return {parse_error:'Не удалось разобрать ответ модели',validation_error:'Прогноз не прошёл проверку',validation_failure:'Прогноз не прошёл проверку',storage_error:'Не удалось сохранить прогноз'}[f.kind]||'Не удалось получить прогноз';
}
// AIR-513, ADR 0243 decision 5. A watchlist or viewing-mark film links to its local Film page only by its canonical `film.id` (`filmId`, proven by the server at read).
// Without one it is plain text: no title, year, TMDB number or Letterboxd id is turned into a link.
function canonicalFilmId(value){return typeof value==='string'&&/^film:[\x21-\x7e]{1,200}$/.test(value)?value:null;}
// AIR-1075: a bell Event carries the canonical `film.id` in `filmId` and passes it here. A merged Film redirects on the Film page itself.
function eventFilmHTML(f,canonicalId){
 const raw=typeof f?.title==='string'?f.title.trim():'';
 const status=f?.titleState==='title_conflict'?'Названия расходятся':raw?'':'Название недоступно';
 const title=status||(f?.titleLabel==='original_title'?`${raw}, исходное название`:raw);
 const text=`${escapeHTML(title)}${f?.year?` (${escapeHTML(f.year)})`:''}`;
 const id=f?.removed?null:canonicalFilmId(canonicalId)||canonicalFilmId(f?.filmId)||canonicalFilmId(f?.id);
 return id?`<a href="${escapeHTML(filmHref(id))}">${text}</a>`:text;
}
// AIR-564: the Channel policy block of an `epg` event. Events written before it carry no `channels` and render exactly as before (legacy); a stored event is never recomputed.
// A degraded event says in words that the blacklist was NOT applied; a filtered one shows the counters and the applied revision.
function epgPolicyDetails(event){
 const channels=event.channels,programmes=event.programmes;
 if(!channels||typeof channels!=='object')return '';
 const n=value=>Number.isInteger(value)&&value>=0?value:'неизвестно';
 const row=(label,value)=>`<div><dt>${label}</dt><dd>${n(value)}</dd></div>`;
 const policy=event.policy&&typeof event.policy==='object'?event.policy:{};
 const degraded=policy.mode==='degraded';
 // The target is event data written by the Worker; only a same-origin path is rendered as a link.
 const href=typeof policy.href==='string'&&/^\/[A-Za-z0-9_\/-]{1,80}$/.test(policy.href)?policy.href:null;
 const link=href?`: <a href="${escapeHTML(href)}">Admin Channels</a>`:'';
 const warning=event.warning&&typeof event.warning==='object'?(event.warning.code==='channel_policy_degraded'?`<p class="event-note">Внимание: политика каналов не применена (режим degraded${event.warning.reason?`, причина: ${escapeHTML(event.warning.reason)}`:''}); чёрный список не действовал, все каналы обработаны как known_only.</p>`:event.warning.code==='channel_registration_failed'?`<p class="event-note">Внимание: регистрация новых каналов не удалась${event.warning.reason?` (${escapeHTML(event.warning.reason)})`:''}; повтор при следующем обновлении.</p>`:''):'';
 const heading=degraded?'Политика каналов: не применена':`Политика каналов${Number.isInteger(policy.revision)?` (ревизия ${policy.revision})`:''}`;
 const classified=degraded?'':row('discover',channels.discover)+row('deny_all',channels.denyAll)+row('Новых каналов (найдено)',channels.new)+row('Новых каналов (зарегистрировано)',channels.registered)+row('Без категории',channels.unclassified);
 return `${warning}<p class="event-note">${heading}${link}</p><dl>${row('Каналов в эфире',channels.total)}${classified}${row('known_only',channels.knownOnly)}${programmes?(degraded?'':row('Показов отфильтровано (deny_all)',programmes.filteredDenyAll))+row('Показов пропущено (known_only)',programmes.skippedKnownOnly)+(degraded?'':row('Показов для Discovery',programmes.discoveryEligible)+row('Показов на каналах без категории',programmes.unclassified)):''}</dl>`;
}
const PRODUCER_RECOVERY_CLASSES=['transient','receipt','authority','terminal','fail_closed','exhausted'];
// AIR-736: one episode report (ADR 0233). `filmSteps` is the sum of per-tick film steps, not distinct Films. A null counter is «неизвестно», never 0.
// A transition's `counts` are the first-positive tick, not the episode freeze. `observation` names that tick when a counter is still unknown. No recovery is drawn from a counter.
function personProgress(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const keys=['attempted','committed','namesWritten','portraitsWritten','failed','deferred'];
 return keys.every(key=>Number.isInteger(value[key])&&value[key]>=0)?value:null;
}
const ENRICHMENT_STOP_LINES={sql:n=>`${countRu(n,'операция записи не прошла','операции записи не прошли','операций записи не прошли')}`,errors:n=>countRu(n,'ошибка обогащения','ошибки обогащения','ошибок обогащения')};
const unitsTitle=n=>`${pluralRu(n,'Обработана','Обработано','Обработано')} ${countRu(n,'единица','единицы','единиц')}`;
function enrichmentProblemLines(counts){return [eventInt(counts.failedStatements)&&counts.failedStatements>0?ENRICHMENT_STOP_LINES.sql(counts.failedStatements):null,eventInt(counts.errors)&&counts.errors>0?ENRICHMENT_STOP_LINES.errors(counts.errors):null];}
// Items the producer counted as not written after 3 consecutive failures; 0 for an Event stored without the field.
function enrichmentStuck(event){return eventInt(event.stuck)?event.stuck:0;}
// Which items are stuck (the payload's bounded `stuckItems`); an Event without the list draws nothing here.
const STUCK_PART_TEXT={core:'сведения о фильме',credits:'актёры и режиссёры',localization:'перевод названия',film:'проверка идентификаторов',name:'имя',portrait:'портрет'};
function enrichmentStuckList(event,total){
 if(!total||!Array.isArray(event.stuckItems))return '';
 const items=event.stuckItems.filter(item=>(item?.kind==='film'||item?.kind==='person')&&typeof item.id==='string'&&item.id);
 if(!items.length)return '';
 const lines=items.map(item=>{
  const film=item.kind==='film',named=typeof item.name==='string'?item.name.trim():'';
  const text=film&&item.titleState==='title_conflict'?'Названия расходятся':!named?(film?'Название недоступно':'Имя неизвестно'):item.titleLabel==='original_title'?`${named}, исходное название`:named;
  const parts=(Array.isArray(item.parts)?item.parts:[]).map(part=>Object.hasOwn(STUCK_PART_TEXT,part)?STUCK_PART_TEXT[part]:null).filter(Boolean).join(', ');
  const href=film?(canonicalFilmId(item.id)&&!item.removed?filmHref(item.id):null):ReturnHome.personPath(item.id,item.path);
  return `<li>${href?`<a href="${escapeHTML(href)}">${escapeHTML(text)}</a>`:escapeHTML(text)}${parts?` — ${parts}`:''}${eventInt(item.attempts)?` · попыток: ${item.attempts}`:''}</li>`;
 }).join('');
 return `<p class="event-group-title">Что не записано</p><ul class="event-stuck">${lines}</ul>${total>items.length?`<p class="event-note">и ещё ${(total-items.length).toLocaleString('ru')}</p>`:''}`;
}
// Errors, failed SQL operations or stuck items in a period that committed no Film unit and no Person record.
function enrichmentNothingDone(event){
 const counts=event.counts&&typeof event.counts==='object'?event.counts:{};
 const failed=(eventInt(counts.errors)&&counts.errors>0)||(eventInt(counts.failedStatements)&&counts.failedStatements>0)||enrichmentStuck(event)>0;
 return !!failed&&counts.units===0&&!(event.person?.committed>0);
}
function enrichmentSourceNotes(event,num){
 const bySource=event.bySource&&typeof event.bySource==='object'&&!Array.isArray(event.bySource)?event.bySource:{};
 const sources=Object.keys(bySource).filter(key=>/^[a-z]+$/.test(key)&&bySource[key]&&typeof bySource[key]==='object').map(key=>{const e=bySource[key];return `${key}: запросов ${num(e.requests)}, транспорт ${num(e.transport)}, отказов ${num(e.failed)}, пропусков по паузе ${num(e.cooldownSkips)}`;});
 return sources.length?[`По источникам — ${sources.join('; ')}.`]:[];
}
function catalogEnrichmentEpisodeCard(event){
 const counts=event.counts&&typeof event.counts==='object'&&!Array.isArray(event.counts)?event.counts:{},num=v=>eventInt(v)?v.toLocaleString('ru'):'неизвестно';
 const observation=event.observation&&typeof event.observation==='object'&&!Array.isArray(event.observation)?event.observation:null;
 const observed=key=>observation&&eventInt(observation[key])&&observation[key]>0?observation[key]:null;
 const transition=event.transition==='sql_warning'||event.transition==='enrichment_error'?event.transition:null;
 const stop=typeof event.stop==='string'&&/^[a-z][a-z_0-9]{0,39}$/.test(event.stop)?event.stop:null;
 const known=['units','filmSteps','errors','failedStatements'].every(key=>eventInt(counts[key]));
 const stops={quiescence:'подтверждённое окончание без ожидающей работы',stopped:'остановлено управлением',paused:'приостановлено управлением',not_active:'управление неактивно или переключилось'};
 // ADR 0268 addendum: the Person section exists only on a progress body with every counter proven; «записано», never «обновлено» (a committed write is not proven to differ from the stored row).
 const person=event.report==='progress'?personProgress(event.person):null;
 const wrote=person&&(person.namesWritten||person.portraitsWritten)?`Записано ${[person.namesWritten?countRu(person.namesWritten,'имя','имени','имён'):'',person.portraitsWritten?countRu(person.portraitsWritten,'портрет','портрета','портретов'):''].filter(Boolean).join(' и ')}`:null;
 const title=event.report==='transition'
  ?(transition==='sql_warning'?'Неудачные SQL-операции':transition==='enrichment_error'?'Ошибка обогащения':'Отчёт запуска')
  :event.report!=='progress'&&(stop==='stopped'||stop==='paused'||stop==='not_active')?'Обогащение остановлено'
  :!known?(event.report==='progress'?'Прогресс за час не подтверждён':'Итог не подтверждён')
  :wrote||unitsTitle(counts.units);
 const rows=[['Обработано единиц',num(counts.units)],['Обработок фильма',num(counts.filmSteps)],['Ошибки',num(counts.errors)],['Неудачных SQL-операций',num(counts.failedStatements)]];
 // A Person-only hour (Film work proven zero) omits the Film rows; any non-zero or unknown Film counter keeps them.
 if(person&&counts.units===0&&counts.filmSteps===0&&counts.errors===0&&counts.failedStatements===0)rows.length=0;
 if(person){rows.push(['Персоны: обработано записей',num(person.committed)],['Персоны: записано имён',num(person.namesWritten)],['Персоны: записано портретов',num(person.portraitsWritten)]);if(person.failed>0)rows.push(['Персоны: ошибок',num(person.failed)]);if(person.deferred>0)rows.push(['Персоны: отложено',num(person.deferred)]);}
 if(!eventInt(counts.failedStatements)&&observed('failedStatements')!=null)rows.push(['Наблюдались неудачные SQL-операции (неполный шаг)',num(observed('failedStatements'))]);
 if(counts.errors==null&&observed('errors')!=null)rows.push(['Наблюдались ошибки обогащения (неполный шаг)',num(observed('errors'))]);
 const notes=event.report==='progress'?[]:[`Причина остановки: ${stop?`<code>${stop}</code>${stops[stop]?` — ${stops[stop]}`:''}`:'не указана'}.`,...enrichmentSourceNotes(event,num)];
 if(event.report==='progress')notes.push(...enrichmentSourceNotes(event,num));
 if(rows.some(([label])=>label==='Обработок фильма'))notes.push(event.report==='progress'?'«Обработок фильма» — сумма шагов за завершённый час UTC, не число разных фильмов и не итог эпизода.':event.report==='transition'?'«Обработок фильма» — шаги тика первого наблюдения, не число разных фильмов и не итог эпизода.':'«Обработок фильма» — сумма шагов за эпизод, не число разных фильмов.');
 if(eventInt(counts.failedStatements)&&counts.failedStatements>0||observed('failedStatements')!=null)notes.push('Неудачные SQL-операции — это не число фильмов с ошибкой.');
 if(event.report==='progress')notes.push('Счётчики — дельта завершённого часа UTC, а не накопленный итог эпизода.');
 if(event.report==='transition')notes.push('Это первое наблюдение проблемы в эпизоде, а не итог эпизода.');
 if(person)notes.push('Персоны: это подтверждённые записи за час, не число изменённых Персон — запись могла совпасть с прежним значением.');
 const problems=event.report==='transition'||enrichmentNothingDone(event);
 const stuck=event.report==='transition'?0:enrichmentStuck(event);
 if(stuck)rows.push(['Не записано после 3 попыток',num(stuck)]);
 return {title,lines:[enrichmentScopeLine(event),...(problems?enrichmentProblemLines(counts):[]),...(stuck?[`${countRu(stuck,'объект не записан','объекта не записаны','объектов не записаны')} после нескольких попыток`]:[])],rows,notes,extra:enrichmentStuckList(event,stuck)};
}
// What the card covers, visible up front: a completed hour, the whole work, or the first observation of a problem.
function enrichmentScopeLine(event){
 if(event.report==='final')return 'Итог работы';
 if(event.report==='transition')return 'Первое наблюдение';
 const key=/^(\d{4})(\d{2})(\d{2})t(\d{2})$/.exec(typeof event.hour==='string'?event.hour:'');
 const from=Number.isFinite(Date.parse(event.from))?Date.parse(event.from):key?Date.UTC(+key[1],key[2]-1,+key[3],+key[4]):NaN;
 if(!Number.isFinite(from))return 'За час';
 const until=Number.isFinite(Date.parse(event.until))?Date.parse(event.until):from+3600000,time=ms=>madridStamp(ms,{hour:'2-digit',minute:'2-digit'});
 return `За час, ${time(from)}–${time(until)}`;
}
function catalogEnrichmentCard(event){
 if(event.report==='transition'||event.report==='final'||event.report==='progress')return catalogEnrichmentEpisodeCard(event);
 const counts=event.counts&&typeof event.counts==='object'?event.counts:{},num=v=>eventInt(v)?v.toLocaleString('ru'):'неизвестно';
 const stops={error:'запуск прервался исключением',not_active:'управление неактивно или переключилось',handover:'пакет обработан, работа продолжится следующим запуском',idle:'работы нет',parked:'остальное отложено до срока повтора',yield:'уступил публикации программы',paused:'приостановлено управлением',generation_moved:'вышла новая программа',lease_lost:'потеряна аренда запуска',lease_held:'запуск уже выполняется',error_backoff:'остановлен после повторных ошибок'};
 const stop=typeof event.stop==='string'&&/^[a-z][a-z_0-9]{0,39}$/.test(event.stop)?event.stop:null;
 const title=event.outcome==='finished'?(stop==='idle'?'Работы нет':stop==='parked'?'Остальное отложено':eventInt(counts.units)?unitsTitle(counts.units):'Отчёт запуска')
  :event.outcome==='stopped'?(stop==='error_backoff'?'Остановлено из-за ошибок':stop==='yield'?'Уступило публикации программы':stop==='error'?'Запуск завершился ошибкой':stop==='paused'?'Обогащение приостановлено':stop==='not_active'?'Управление неактивно':'Запуск остановлен')
  :'Отчёт запуска';
 const rows=[['Обработано единиц',num(counts.units)],['Обработок фильма в запуске',num(counts.films)],['Ошибки',num(counts.errors)],['Отложено',num(counts.deferred)],['Неудачных SQL-операций',num(counts.failedStatements)]];
 if(eventInt(event.durationMs)){const seconds=Math.round(event.durationMs/1000);rows.push(['Длительность',seconds>=60?`${Math.floor(seconds/60)} мин ${seconds%60} с`:`${seconds} с`]);}
 const prov=event.provenance&&typeof event.provenance==='object'?event.provenance:null;
 const notes=[`Причина остановки: ${stop?`<code>${stop}</code>${stops[stop]?` — ${stops[stop]}`:''}`:'не указана'}.`,`Операций SQL: ${num(counts.statements)} · шагов: ${num(counts.steps)} · записано сразу: ${num(counts.committedLive)} · фоном: ${num(counts.committedBackground)} · уступок: ${num(counts.yields)} · расхождений: ${num(counts.disagreements)}.`,...enrichmentSourceNotes(event,num)];
 notes.push('«Единицы» — записанные единицы работы; «обработки фильма» — шаги этого запуска, не обязательно разные фильмы, и они не складываются в итог цепочки.');
 if(eventInt(counts.failedStatements)&&counts.failedStatements>0)notes.push('Неудачные SQL-операции — это не число фильмов с ошибкой.');
 if(stop==='handover')notes.push('Передача следующему запуску не означает, что вся очередь обработана.');
 if(prov)notes.push(`Происхождение полей: предложено ${num(prov.offered)}, заполнено ${num(prov.fills)}, принято ${num(prov.adoptions)}, заменено ${num(prov.replacements)}, согласовано ${num(prov.agreed)}.`);
 return {title,lines:enrichmentProblemLines(counts),rows,notes};
}
function eventDuration(ms){if(!eventInt(ms))return null;const minutes=Math.round(ms/60000),hours=Math.floor(minutes/60);return `${hours?`${hours} ч `:''}${minutes%60} мин`;}
// AIR-594: the Canonical Producer («Каталог») card. Fixed sentences chosen by `outcome`, `recovery` and the counts; every number goes through a strict integer
// check («неизвестно» otherwise, never 0); the units are plan units, not films; codes are printed only when they are lowercase codes.
function canonicalProducerCard(event){
 const num=v=>eventCount(v),code=v=>typeof v==='string'&&/^[a-z][a-z_0-9]{0,79}$/.test(v)?v:null;
 const outcome=event.outcome,failed=eventInt(event.failed)?event.failed:null,open=eventInt(event.openResults)?event.openResults:null,duration=eventDuration(event.durationMs);
 const lines=[];let title;
 if(outcome==='passed'){
  const applied=event.applied;
  const resumed=event.resumed===true;
  title=!eventInt(applied)?'Обновление каталога завершено, число изменений неизвестно':applied===0?(resumed?'Обновление каталога продолжилось и завершено, изменений нет':'Изменений в каталоге нет'):`${pluralRu(applied,'Обновлена','Обновлено','Обновлено')} ${countRu(applied,'запись','записи','записей')} каталога`;
  if(resumed&&applied!==0)lines.push('Запуск останавливался и затем завершился');
  lines.push(`Проверено ${num(event.processed)}${duration?` за ${duration}`:''}`);
  if(failed>0)lines.push(countRu(failed,'ошибка','ошибки','ошибок'));
  else if(open>0)lines.push('Остались незакрытые результаты');
  else if(failed===null||open===null)lines.push('Итог не подтверждён');
 }else if(outcome==='stopped'){title='Обновление каталога остановлено';lines.push(event.recovery==='eligible'?'Запуск может продолжиться сам — об итоге придёт отдельное сообщение. Если раньше выйдет новая программа, он не продолжится и сообщения не будет.':event.recovery==='owner'?'Нужно решение владельца':null);}
 else if(outcome==='held'){title='Автоматический повтор обновления каталога не состоялся';lines.push('Нужно решение владельца');}
 else if(outcome==='superseded'){title='Обновление каталога прервано';lines.push('Вышла новая программа');}
 else if(outcome==='repaired')title=event.coverageOpen===0?'Обновление каталога: идентификация восстановлена':'Обновление каталога: восстановлена часть, покрытие открыто';
 else if(outcome==='unknown'||event.hold==='unknown_outcome'){title='Неизвестный исход обновления каталога';lines.push('Нужна проверка');}
 else title='Отчёт обновления каталога';
 const rows=[['Единиц в плане',num(event.unitCount)],['Обработано',num(event.processed)],['Применено',num(event.applied)],['Без изменений',num(event.noop)],['Оставлено как есть',num(event.kept)],['Ошибки',num(event.failed)],['Осталось',num(event.remaining)]];
 if(outcome==='passed')rows.push(['Незакрытых результатов',num(event.openResults)]);
 if(outcome==='repaired')rows.push(['Восстановлено источников',num(event.recoveredSources)],['Разных фильмов',num(event.recoveredFilms)],['Осталось в этом поколении',num(event.remainingSources)],['Из них ждут связанную запись',num(event.remainingChildBlocked)],['Открыто покрытие',num(event.coverageOpen)]);
 if(eventInt(event.inputGeneration))rows.push(['Поколение программы',`${event.inputGeneration}${eventInt(event.passNo)?` · проход ${event.passNo}`:''}`]);
 if(duration)rows.push(['Длительность',duration]);
 const reason=code(event.reason),klass=PRODUCER_RECOVERY_CLASSES.includes(event.recoveryClass)?event.recoveryClass:null,chain=event.chain&&typeof event.chain==='object'?event.chain:{};
 const notes=[];
 if(event.runRecorded===false)notes.push('Проход остановился до записи прогона: числа неизвестны.');
 if(outcome==='stopped'){
  notes.push(`Код остановки: ${reason?`<code>${reason}</code>`:'не указан'}${klass?` · класс: <code>${klass}</code>`:''}.`);
  if(event.recovery!=='eligible')notes.push(event.recovery==='owner'?'Автоматически не продолжится.':'Возможность восстановления не определена.');
 }
 if(outcome==='held')notes.push(`Остановка ${reason?`<code>${reason}</code> `:''}больше не повторяется автоматически: лимит попыток или окно повторов исчерпаны.${klass?` Класс: <code>${klass}</code>.`:''}`);
 if(eventInt(event.passNo)&&event.passNo>1)notes.push('Счётчики включают более ранние проходы этого поколения.');
 if(outcome==='superseded')notes.push('Цепочка этой программы закрыта; работу продолжит цепочка новой программы.');
 if(outcome==='repaired')notes.push('Один отчёт за завершённый проход восстановления. Ноль оставшихся источников этого поколения не означает, что весь каталог актуален: это видно только по «Открыто покрытие».');
 notes.push(`Эпоха: ${num(chain.epoch)} · передачи: ${num(chain.handoffs)} · перехваты: ${num(chain.takeovers)} · перезапуски: ${num(chain.relaunches)} · переоткрытия: ${num(chain.reopens)} · попытки восстановления: ${num(chain.recoveryAttempts)}.`);
 return {title,lines,rows,notes};
}
// The stored horizon of the published programme. Events written without the two fields get no line.
function epgHorizonLine(event){
 const from=Date.parse(event.programmeFrom),to=Date.parse(event.programmeTo);
 if(!Number.isFinite(from)||!Number.isFinite(to)||from>to)return null;
 const day=ms=>madridStamp(ms,{day:'numeric',month:'long'});
 if(madridDay(from)===madridDay(to))return `Программа на ${day(to)}`;
 return `Программа с ${madridDay(from).slice(0,7)===madridDay(to).slice(0,7)?madridStamp(from,{day:'numeric'}):day(from)} по ${day(to)}`;
}
function epgCard(event){
 const films=eventInt(event.films)?`${countRu(event.films,'фильм','фильма','фильмов')} из watchlist в программе`:'Число фильмов в программе неизвестно';
 const warning=event.warning&&typeof event.warning==='object'?event.warning.code:null;
 const title=warning==='channel_policy_degraded'?'Программа обновлена без фильтра каналов':warning==='channel_registration_failed'?'Новые каналы не зарегистрированы':films;
 return {title,lines:[title===films?null:films,epgHorizonLine(event),`${eventCount(event.archive)} в архиве · ${eventCount(event.future)} в ближайшие сутки`],rows:[['Всего показов',eventCount(event.broadcasts)]],extra:epgPolicyDetails(event)};
}
function watchlistCard(event){
 const status=eventPresentationStatus(event),parts=watchlistParts(event),{watched,added,gone}=parts;
 const removedHeading=(word,list)=>`${word} · ${parts.removedCut?'показано ':''}${list.length}`;
 const total=eventInt(event.total)?`Всего в списке ${event.total}`:'Всего в списке: неизвестно';
 const counts=watchlistCounts(parts),change=counts&&counts[0].toUpperCase()+counts.slice(1);
 const title=status!=='success'?watchlistEventTitle(event):watchlistQuiet(event)?(event.baseline?'Исходный сохранённый список':'Состав без изменений'):change||'Обновлён watchlist';
 const body=eventFilmList(removedHeading('Просмотрено',watched),watched.length?watched.map(f=>[eventFilmHTML(f),eventStars(Number(f.rating))]):[])+eventFilmList(`Добавлено · ${parts.addedTotal}`,added.map(f=>[eventFilmHTML(f),'']))+eventFilmList(removedHeading('Удалено',gone),gone.map(f=>[eventFilmHTML(f),'']));
 return {title,lines:[status==='success'?total:watchlistReasonText(event),...watchlistPartialLines(parts)],body};
}
// AIR-410 (ADR 0111): the hourly Discovery report (`kind:'hour'`), the start of work, a failed report and the older per-chain card. Every number is read through a
// strict integer check and every sentence is fixed text chosen by kind and status, so nothing from the stored event reaches the page as markup. A part the report
// could not read is `null` and is shown as «неизвестно», never as 0. No film, id or error text is shown.
const foundTitle=n=>`${pluralRu(n,'Найден','Найдено','Найдено')} ${n} ${pluralRu(n,'новый фильм','новых фильма','новых фильмов')}`;
const checkedText=n=>`${pluralRu(n,'Разобрано','Разобрано','Разобрано')} ${countRu(n,'наблюдение','наблюдения','наблюдений')}`;
function discoveryCard(event){
 if(event.kind==='hour'){
  const num=v=>eventCount(v),incomplete=event.incomplete===true||!eventInt(event.checked)||!eventInt(event.added);
  const empty=event.queueEmpty===true&&!incomplete,queue=empty?'пуста':eventInt(event.remaining)?String(event.remaining):event.queueUnreadable===true?'не удалось прочитать':'неизвестно';
  const status=event.status,added=incomplete?null:event.added,checked=incomplete?null:event.checked;
  const state=incomplete?'Отчёт за час неполный'
   :status==='failed'?'Discovery остановлен после повторных ошибок'
   :status==='stalled'?'Discovery остановлен: восстановление просрочено, очередь не разобрана'
   :status==='waiting'?'Discovery ждёт повтора'
   :status==='blocked'&&event.reason==='epg_priority'?DISCOVERY_EPG_PAUSE_TITLE
   :status==='blocked'?'Discovery не запустился: временный отказ'
   :status==='interrupted'?'Discovery прерван и сам не продолжится'
   :status==='empty'||empty?'Очередь Discovery пуста'
   :status==='idle'?'Discovery не работает: запуска не требовалось'
   :checked>0?'Новых фильмов не найдено'
   :status==='running'?'Discovery запущен, полезного прогресса за час нет'
   :'Новых результатов за час нет';
  const line=incomplete?'Данные за этот период не удалось прочитать. Найденное войдёт в следующий отчёт.':`${checkedText(checked)}, ${empty?'очередь пуста':eventInt(event.remaining)?`в очереди ${event.remaining}`:'остаток очереди неизвестен'}`;
  const from=incomplete?null:eventStamp(event.from);
  const rows=[['Новых фильмов',num(added)],['Разобрано наблюдений',num(checked)],['Осталось в очереди',queue]];
  if(!incomplete)rows.push(['Повторно использовано',num(event.reused)],['Отсеяно',num(event.screenedOut)],['Запросов к TMDB',num(event.tmdbCalls)]);
  if(from)rows.push(['Период с',from]);
  // Films found are the news; a problem state of the same hour moves to the second line. «Новых фильмов не найдено» is never said beside a find.
  const found=added>0,title=found?foundTitle(added):state,problem=found&&['failed','stalled','waiting','blocked','interrupted'].includes(status)?state:null;
  return {title,lines:[problem,line],rows,notes:!incomplete&&event.queueUnreadable===true&&!empty?['Остаток очереди сейчас прочитать не удалось; найденное за период посчитано.']:[]};
 }
 if(event.kind==='resumed'){
  // ADR 0239: the start of a work episode. The remaining count is shown only when it is a strict non-negative integer. A start record without `status=running` confirms no start.
  const left=eventInt(event.remaining)?event.remaining.toLocaleString('ru'):null;
  return event.status==='running'
   ?{title:'Discovery начал поиск новых фильмов',lines:['Появились новые задачи для обработки.'],rows:left!==null?[['Осталось в очереди',left]]:[]}
   :{title:'Событие Discovery',lines:['Начало работы не подтверждено.']};
 }
 if(event.kind==='report_failed'){
  // ADR 0118: the REPORT of an hour could not be completed. No counters and no queue facts are drawn (none were read).
  const state=event.status==='failed'?'Discovery остановлен после повторных ошибок':event.status==='stalled'?'Discovery остановлен: восстановление просрочено':event.status==='interrupted'?'Discovery прерван и сам не продолжится':event.status==='waiting'?'Discovery ждёт повтора':event.status==='blocked'?'Discovery не запустился: временный отказ':null;
  // AIR-595: the close was refused by the EPG-priority pause (ADR 0135), the planned wait for the programme update, not a fault of the report.
  const fault=event.fault==='queue_unreadable'?'Кроме того, состояние очереди Discovery в этот час прочитать не удалось.':null;
  const paused=event.reason==='epg_priority';
  return {title:paused?DISCOVERY_EPG_PAUSE_TITLE:'Отчёт за час не удалось сформировать',lines:[state?`${state}.`:null,paused?fault:null],notes:[paused?'Пауза снимается, когда обновление программы опубликовано и подтверждено как завершённое. Если за этот период что-то было найдено, оно войдёт в следующий отчёт.':'Если за этот период что-то было найдено, оно войдёт в следующий успешный отчёт.']};
 }
 const known=eventInt(event.remaining),empty=event.queueEmpty===true,added=eventInt(event.added)?event.added:null,checked=eventInt(event.checked)?event.checked:null;
 const state=event.kind==='empty'?'Очередь Discovery пуста'
  :event.status==='superseded'?'Прогон Discovery прерван: вышла новая программа'
  :event.status==='failed'?'Прогон Discovery остановлен после повторных ошибок'
  :event.status==='stopped'?'Прогон Discovery остановлен'
  :checked>0?'Новых фильмов не найдено'
  :empty?'Очередь Discovery пуста':'Новых изменений нет';
 const rows=[['Новых фильмов',eventCount(added)],['Разобрано наблюдений',eventCount(checked)],['Осталось в очереди',empty?'пуста':known?String(event.remaining):'неизвестен']];
 if(event.kind!=='empty')rows.push(['Повторно использовано',eventCount(event.reused)],['Отсеяно',eventCount(event.screenedOut)],['Запросов к TMDB',eventCount(event.tmdbCalls)]);
 const found=added>0,title=found?foundTitle(added):state,problem=found&&['superseded','failed','stopped'].includes(event.status)?state:null;
 return {title,lines:[problem,event.kind==='empty'&&!found?'Новых изменений нет.':checked!==null?`${checkedText(checked)}, ${empty?'очередь пуста':known?`в очереди ${event.remaining}`:'остаток очереди неизвестен'}`:null],rows};
}
// AIR-543 (ADR 0179): the weekly catalog poster report. Fixed text chosen by `outcome`: a deferred report is never shown as a final success.
function postersCard(event){
 const failed=event.outcome==='failed',deferred=event.outcome==='deferred'||(event.outcome!=='completed'&&!failed&&event.final===false),hydrated=event.hydrated;
 const retry=eventStamp(event.nextRetryAt),num=v=>eventCount(v);
 const title=failed?'Проверка постеров каталога не удалась':deferred?'Проверка постеров отложена':event.outcome!=='completed'?'Отчёт о постерах каталога':eventInt(hydrated)&&hydrated>0?`${pluralRu(hydrated,'Добавлен','Добавлено','Добавлено')} ${countRu(hydrated,'постер','постера','постеров')}`:'Постеры каталога проверены';
 return {title,lines:[deferred?`Проверка не закончена, это не итог недели.${retry?` Следующая попытка не раньше ${retry}.`:''}`:failed?'Автоматические попытки исчерпаны, нужно внимание владельца.':`Проверено ${num(event.checked)}`],rows:[['Проверено',num(event.checked)],['Постеров добавлено',num(hydrated)],['Нет постера на TMDB',num(event.noPoster)],['Повторить позже',num(event.retryable)],['Отложено (занято)',num(event.deferredBusy)],['Ещё в очереди',num(event.pending)]]};
}
function tasteCard(event){
 const labels={ratingScale:'Изменена шкала оценок',positiveSignals:'Изменены положительные сигналы',negativeSignals:'Изменены отрицательные сигналы',characterLogic:'Изменена логика персонажей',pace:'Изменён темп',payoffEnding:'Изменены развязка и финал',genrePreferences:'Изменены жанровые предпочтения',comedyPreferences:'Изменены предпочтения для комедий',horrorPreferences:'Изменены предпочтения для хорроров',scifiAdventurePreferences:'Изменены предпочтения для фантастики и приключений',actionPreferences:'Изменены предпочтения для боевиков',anchorFilms:'Изменены опорные фильмы',hardSkips:'Изменены жёсткие исключения',calibration:'Изменена калибровка'};
 const known=Array.isArray(event.changedFields)?event.changedFields.filter(field=>Object.hasOwn(labels,field)):[],phrase=event.scope==='identity'&&!known.length?'Содержание модели не изменилось':known.length===1?labels[known[0]]:known.length>1?'Изменены несколько разделов модели вкуса':'';
 const from=Number.isInteger(event.fromVersion)?event.fromVersion:null,to=Number.isInteger(event.toVersion)?event.toVersion:null,version=from!==null&&to!==null?`Версия ${from} → ${to}`:to!==null?`Версия ${to}`:'';
 return {title:phrase||'Модель вкуса обновлена',lines:[version],notes:event.scope==='selective'?['Влияние: выборочное']:event.scope==='global'?['Влияние: глобальное']:[]};
}
function markCard(event){
 if(event.type==='anticipated'||event.type==='unanticipated')return {title:`${event.type==='anticipated'?'Буду ждать':'Больше не жду'} ${eventFilmHTML(event.film,event.filmId)}`};
 return {title:`${event.type==='started'?'Начал смотреть':'Снял отметку «Начал»:'} ${eventFilmHTML(event.film,event.film?.filmId)}`};
}
// ADR 0321 (AIR-1265): the one card of the «Списки» category. The film link is plain HTML; `eventFilmText` words it for a toast.
// The list is a link only where this answer confirmed that it still exists (`collectionLive`); the card asks for one, a toast does not.
function collectionHeadline(event,film,linked=false){
 const name=escapeHTML(typeof event.name==='string'?event.name:''),quoted=name?`«${name}»`:'',list=linked&&quoted&&event.collectionLive===true&&event.collectionId?`<a href="/collections/${escapeHTML(encodeURIComponent(event.collectionNumber||event.collectionId))}">${quoted}</a>`:quoted,percent=event.total?` · ${event.watched} из ${event.total}`:'';
 const byList=event.cause==='composition'?'изменён состав':'просмотр';
 switch(event.kind){
  case 'created':return {title:`Создан список ${list}`};
  case 'renamed':return {title:`Список переименован в ${list}`,lines:[event.previousName?`Раньше: «${escapeHTML(event.previousName)}»`:'']};
  case 'deleted':return {title:`Удалён список ${list}`};
  // AIR-1324: one Event for a change to a list of Films.
  case 'batch':{const films=eventInt(event.count)?countRu(event.count,'фильм','фильма','фильмов'):'фильмы';
   // `count` is the Films the change was news for, not new or returned members: an addition also marks Films already held, a lifted exclusion may return none.
   return {title:{add:`Ручное добавление в ${list}: ${films}`,remove:`Убрано из ${list}: ${films}`,restore:`Снято исключение в ${list}: ${films}`,exclude_global:`Исключено из всех списков: ${films}`,restore_global:`Снято исключение из всех списков: ${films}`}[event.change]||`Список ${list}`};}
  case 'added':return {title:`Добавлен в ${list}: ${film}`};
  case 'excluded':return {title:`Убран из ${list}: ${film}`,lines:[event.fromGlobal?'Был исключён из всех списков, теперь только из этого':'']};
  case 'restored':return {title:`Возвращён в ${list}: ${film}`};
  case 'excluded_global':return {title:`Исключён из всех списков: ${film}`};
  case 'restored_global':return {title:`Возвращён во все списки: ${film}`};
  case 'imported':{const c=event.counts||{};
   // `added` counts new members, `sourceAdded` members that got this source's recommendation: never one sum. Zero and absent counts are not drawn.
   // Each count is shown once: results and what still needs attention up front, only the other outcomes under «Подробности».
   const shown=keys=>keys.filter(([,key])=>eventInt(c[key])&&c[key]>0);
   const line=shown([['Добавлено','added'],['Обновлено','sourceAdded'],['Не распознано','unresolved'],['Отклонено','refused'],['Не обработано','pending']]).map(([label,key])=>`${label}: ${c[key]}`).join(' · ');
   const rows=shown([['Исключено','excluded'],['Скрыто','hidden']]).map(([label,key])=>[label,String(c[key])]);
   return {title:`Импорт в ${list}`,lines:[typeof event.source==='string'&&event.source?`Источник: ${escapeHTML(event.source)}`:'',line],rows};}
  case 'progress_half':return {title:`${list}: просмотрена половина`,lines:[`Просмотр${percent}`]};
  case 'progress_three_quarters':return {title:`${list}: просмотрено 75%`,lines:[`Просмотр${percent}`]};
  case 'completed':return {title:`Список ${list} пройден`,lines:[`Причина: ${byList}${percent}`]};
  case 'reopened':return {title:`Список ${list} снова открыт`,lines:[`Причина: ${byList}${percent}`]};
  default:return {title:`Список ${list}`};
 }
}
function collectionCard(event){return collectionHeadline(event,event.filmId||event.film?eventFilmHTML(event.film,event.filmId):'',true);}
const EVENT_ICONS={
 list:'<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
 play:'<path d="M7 5l12 7-12 7z"/>',bell:'<path d="M6 16V11a6 6 0 0112 0v5l2 2H4zM10 21h4"/>',bookmark:'<path d="M6 4h12v16l-6-4-6 4z"/>',tv:'<path d="M4 7h16v12H4zM8 3l4 4 4-4"/>',search:'<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/>',spark:'<path d="M12 3l2 6.5 6.5 2.5-6.5 2.5L12 21l-2-6.5L3.5 12 10 9.5z"/>',sliders:'<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',star:'<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 17l-5.2 2.7 1-5.9-4.3-4.1 5.9-.8z"/>',layers:'<path d="M12 3l9 5-9 5-9-5zM3 12.5l9 5 9-5M3 17l9 5 9-5"/>',info:'<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8v.01"/>',image:'<path d="M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4"/>'};
const EVENT_KINDS={
 started:['Просмотр','play','#dcf68c',markCard],unstarted:['Просмотр','play','#dcf68c',markCard],
 anticipated:['Подписка','bell','#f2c879',markCard],unanticipated:['Подписка','bell','#f2c879',markCard],
 watchlist:['Watchlist','bookmark','#abc7e0',watchlistCard],epg:['Программа','tv','#c3b4ee',epgCard],
 discovery:['Находки','search','#8fd8c4',discoveryCard],ratings:['Оценки','star','#f2d06b',ratingsCard],
 enrichment:['Прогнозы','spark','#f0a9c8',predictionCard],taste_profile:['Модель вкуса','sliders','#d9b99b',tasteCard],
 catalog_posters:['Постеры','image','#e8a98c',postersCard],canonical_producer:['Каталог','layers','#b9c7a8',canonicalProducerCard],
 catalog_enrichment:['Метаданные','info','#a9cfd6',catalogEnrichmentCard],collection:['Списки','list','#9fb6f0',collectionCard]};
function eventDetailsHTML({rows=[],notes=[],extra=''}){
 const table=rows.length?`<dl>${rows.map(([label,value])=>`<div><dt>${label}</dt><dd>${value}</dd></div>`).join('')}</dl>`:'',text=notes.filter(Boolean).map(note=>`<p class="event-note">${note}</p>`).join('');
 return table||text||extra?`<details class="event-details"><summary>Подробности</summary>${table}${text}${extra}</details>`:'';
}
function eventHTML(event,olderEnrichment=null){
 const [kind,icon,color,build]=EVENT_KINDS[event.type]||['Событие','info','#a2ada2',()=>({title:'Событие'})];
 const card=build(event,olderEnrichment),at=Date.parse(event.at),year=madridDay(at).slice(0,4)===madridDay(Date.now()).slice(0,4)?{}:{year:'numeric'};
 const date=`${madridStamp(at,{day:'numeric',month:'short',...year}).replace(/\./g,'').replace(/ г$/,'')} · ${madridStamp(at,{hour:'2-digit',minute:'2-digit'})}`;
 const status=eventPresentationStatus(event),lines=(card.lines||[]).filter(Boolean).map(line=>`<p class="event-line">${line}</p>`).join('');
 return `<li class="activity-event${status&&status!=='success'?` event-card-${status}`:''}" data-event-id="${escapeHTML(event.id)}"><span class="event-icon" style="--c:${color}"><svg aria-hidden="true" viewBox="0 0 24 24">${EVENT_ICONS[icon]}</svg></span><div class="event-main"><div class="event-head"><span class="event-kind" style="color:${color}">${kind}</span><time datetime="${escapeHTML(event.at)}">${date}</time>${eventStatusBadgeHTML(event)}</div><p class="event-title">${card.title}</p>${lines}${card.body||''}${eventDetailsHTML(card)}</div></li>`;}
function rememberActivityAnchor(scroll){
 if(!scroll||scroll.scrollTop<=0||typeof scroll.querySelectorAll!=='function')return null;
 const item=[...scroll.querySelectorAll('[data-event-id]')].find(node=>node.offsetTop+node.offsetHeight>scroll.scrollTop);
 if(!item?.dataset?.eventId)return null;
 return {id:item.dataset.eventId,offset:scroll.scrollTop-item.offsetTop};
}
function restoreActivityAnchor(scroll,anchor,fallback){
 if(!scroll)return;
 if(!anchor){scroll.scrollTop=fallback;return;}
 const node=scroll.querySelector?.(`[data-event-id="${String(anchor.id).replace(/"/g,'')}"]`);
 scroll.scrollTop=node?node.offsetTop+anchor.offset:fallback;
}
// One feed, one list, one fetch. The compact feed of the programme and film pages shows every loaded event; on the events screen the same list is
// filtered by the selected type. Only the view changes: loadedEvents and the cursor are never touched here.
// Event groups are <details>: their open/closed state survives a re-render, keyed by event id and position.
function rememberEventGroups(){
 const states=new Map();
 if(typeof document.querySelectorAll!=='function')return states;
 for(const item of document.querySelectorAll('#activity-list [data-event-id]'))[...(item.querySelectorAll?.('details')||[])].forEach((node,index)=>states.set(item.dataset.eventId+'#'+index,!!node.open));
 return states;
}
function restoreEventGroups(states){
 if(!states.size||typeof document.querySelectorAll!=='function')return;
 for(const item of document.querySelectorAll('#activity-list [data-event-id]'))[...(item.querySelectorAll?.('details')||[])].forEach((node,index)=>{const key=item.dataset.eventId+'#'+index;if(states.has(key))node.open=states.get(key);});
}
function renderActivity(){
 const scroll=document.querySelector('.activity-scroll'),anchor=rememberActivityAnchor(scroll),position=scroll?scroll.scrollTop:0,groups=rememberEventGroups();
 const ordered=[...loadedEvents.values()].filter(event=>KNOWN_EVENT_TYPES.has(event&&event.type)).sort((a,b)=>{const time=Date.parse(b.at)-Date.parse(a.at);if(time)return time;const aNew=Number.isInteger(a.seq),bNew=Number.isInteger(b.seq);if(aNew!==bNew)return aNew?-1:1;if(aNew)return b.seq-a.seq;return String(a.id).localeCompare(String(b.id));}),olderById=new Map();
 let older=null;
 for(const event of [...ordered].reverse())if(event.type==='enrichment'&&event.presentation!=='batch_v2_skipped'){olderById.set(event.id,older);older=event;}
 const filter=eventsScreen?eventTypeFilterId:'all',shown=ordered.filter(event=>eventMatchesFilters(event,filter,eventsScreen?eventResultFilterId:'all'));
 $('#activity-list').innerHTML=shown.map(event=>eventHTML(event,olderById.get(event.id))).join('');
 activityShownCount=shown.length;
 restoreEventGroups(groups);
 restoreActivityAnchor(scroll,anchor,position);
 activityProgrammaticTop=scroll?scroll.scrollTop:null;
 const status=$('#activity-status');
 if(status)status.textContent=activityStatusText(filter,ordered,shown);
 syncActivityTail();
}
// AIR-707: in-app toasts for events that appear after the first successful read. They ride on loadEvents (no extra request in an ordinary refresh); `toastSeen` outlives loadedEvents resets.
const EVENT_TOAST_TITLES={collection:'Списки',epg:'Обновлён EPG',watchlist:'Обновлён watchlist',started:'Начал смотреть',unstarted:'Снята отметка «Начал»',anticipated:'Подписался на уведомления про',unanticipated:'Отменил подписку на уведомления про',taste_profile:'Обновлена модель вкуса',ratings:'Оценки Letterboxd',discovery:'Находки',enrichment:'Прогнозы',catalog_posters:'Постеры',canonical_producer:'Обновление каталога',catalog_enrichment:'Обогащение метаданных'};
const TOAST_LIFETIME_MS=10000,TOAST_MAX_VISIBLE=4,TOAST_GAP_MAX_PAGES=5;
const toastSeen=new Set(),toastSeenGen=new Map(),toastQueue=[],toastActive=new Map();let toastBaselined=false,toastGen=0;
// One short line from fields the journal already shows; never a counter that the record does not carry.
function eventToastDetail(event){
 const int=v=>Number.isInteger(v)&&v>=0,text=v=>typeof v==='string'&&v.trim()?v.trim().slice(0,80):'';
 switch(event.type){
  case 'collection':{const word={created:'создан',renamed:'переименован',deleted:'удалён',added:'фильм добавлен',excluded:'фильм убран',restored:'фильм возвращён',excluded_global:'фильм исключён из всех списков',restored_global:'фильм возвращён во все списки',imported:'импорт',progress_half:'просмотрена половина',progress_three_quarters:'просмотрено 75%',completed:'пройден',reopened:'снова открыт'}[event.kind]||(event.kind==='batch'?{add:'ручное добавление фильмов',remove:'убраны фильмы',restore:'исключение фильмов снято',exclude_global:'фильмы исключены из всех списков',restore_global:'исключение фильмов из всех списков снято'}[event.change]||'':'');return [typeof event.name==='string'&&event.name?`«${event.name}»`:'',word].filter(Boolean).join(' ');}
  case 'started':case 'unstarted':case 'anticipated':case 'unanticipated':{const f=event.film&&typeof event.film==='object'?event.film:{},status=f.titleState==='title_conflict'?'Названия расходятся':'',t=text(f.title),named=f.titleLabel==='original_title'&&t?t+', исходное название':'',label=status||named||t||'Название недоступно';return label+(f.year?` (${f.year})`:'');}
  case 'watchlist':{
   const status=eventPresentationStatus(event);
   if(status!=='success')return watchlistReasonText(event);
   const counts=watchlistCounts(watchlistParts(event));
   if(counts)return counts;
   return watchlistQuiet(event)?(event.baseline?'исходный список':'состав без изменений'):'';
  }
  case 'epg':return int(event.films)?`фильмов с показами: ${event.films}`:'';
  case 'enrichment':{
   if(event.presentation==='batch_v2_skipped')return event.reason==='already_running'?'запуск пропущен: уже выполняется':'запуск пропущен';
   if(['started','resumed'].includes(event.stage))return event.stage==='resumed'?'продолжены':'запущены';
   const d=event.delta&&typeof event.delta==='object'?event.delta:event,added=d.added??d.created,updated=d.updated??d.recalculated,failed=d.failed,counted=[added,updated,failed].some(int);
   const parts=[int(added)&&added?`новых ${added}`:'',int(updated)&&updated?`пересчитано ${updated}`:'',int(failed)&&failed?`не удалось ${failed}`:''].filter(Boolean);
   return parts.length?parts.join(', '):(counted&&['complete','completed'].includes(event.stage)?'очередь проверена':'');
  }
  case 'discovery':{
   const num=v=>v.toLocaleString('ru'),state={failed:'Discovery остановлен после повторных ошибок',stalled:'Discovery остановлен: восстановление просрочено',interrupted:'Discovery прерван и сам не продолжится',waiting:'Discovery ждёт повтора',blocked:'Discovery не запустился: временный отказ'}[event.status],pause=event.reason==='epg_priority'?'приостановлен на время обновления программы':'';
   if(event.kind==='report_failed')return [pause||'отчёт за час не удалось сформировать',state||'',event.fault==='queue_unreadable'?'очередь не прочитана':''].filter(Boolean).join(' · ');
   if(event.kind==='resumed')return event.status==='running'?['Появились новые задачи для обработки',int(event.remaining)?`в очереди ${num(event.remaining)}`:''].filter(Boolean).join(' · '):'начало работы не подтверждено';
   if(event.kind!=='hour')return '';
   if(event.incomplete===true||!int(event.checked)||!int(event.added))return 'отчёт за час неполный';
   const empty=event.queueEmpty===true,work=event.checked>0||event.added>0,left=int(event.remaining)&&event.remaining>0?event.remaining:0;
   const head=event.status==='blocked'&&pause?pause:state||(work?'':empty?'Очередь пуста':event.status==='idle'?'запуска не требовалось':event.status==='running'?'полезного прогресса за час нет':'');
   const counters=work?`Проверено ${num(event.checked)}, ${event.added>0?`найдено ${num(event.added)}`:'новых нет'}`:'';
   const queue=empty?'':left?`в очереди ${num(left)}`:event.queueUnreadable===true?'остаток очереди не прочитан':event.status==='interrupted'&&!int(event.remaining)?'остаток неизвестен':'';
   return [head,counters,queue].filter(Boolean).join(' · ');
  }
  case 'ratings':{const d=event.diary&&typeof event.diary==='object'?event.diary:null,n=ratingsUnmatched(event);return [event.state==='finished'&&ratingsStoredFailure(event)?`шаг запуска ${ratingsInterrupted(event)?'прерван':'не выполнен'}`:'',d&&int(d.written)?`новых фактов: ${d.written}`:'',n?`не сопоставлено: ${n}`:''].filter(Boolean).join(', ');}
  case 'catalog_enrichment':{
   const counts=event.counts&&typeof event.counts==='object'&&!Array.isArray(event.counts)?event.counts:{};
   if(event.report==='transition'||event.report==='final'||event.report==='progress'){
    const observation=event.observation&&typeof event.observation==='object'&&!Array.isArray(event.observation)?event.observation:{};
    const sql=int(counts.failedStatements)?`SQL: ${counts.failedStatements}`:int(observation.failedStatements)&&observation.failedStatements>0?`наблюдение SQL: ${observation.failedStatements}, сумма неизвестна`:'SQL: неизвестно';
    const err=int(counts.errors)&&counts.errors>0?`ошибок: ${counts.errors}`:!int(counts.errors)&&int(observation.errors)&&observation.errors>0?`наблюдение ошибок: ${observation.errors}, сумма неизвестна`:'';
    if(event.report==='transition'){
     const head=event.transition==='sql_warning'?'неудачные SQL-операции':event.transition==='enrichment_error'?'ошибка обогащения':'';
     return [head,sql,err].filter(Boolean).join(', ');
    }
    const stuckText=enrichmentStuck(event)?`не записано после повторов: ${enrichmentStuck(event)}`:'';
    if(event.report==='progress'){
     const known=['units','filmSteps','errors','failedStatements'].every(key=>int(counts[key]));
     const head=!known?'прогресс за час не подтверждён':'прогресс за час';
     const person=personProgress(event.person);
     const personText=person?`Персоны: обработано ${person.committed} (имён ${person.namesWritten}, портретов ${person.portraitsWritten})${person.failed>0?`, ошибок Персон: ${person.failed}`:''}${person.deferred>0?`, отложено: ${person.deferred}`:''}`:'';
     return [head,int(counts.units)?`единиц: ${counts.units}`:'',sql,err,personText,stuckText].filter(Boolean).join(', ');
    }
    const known=['units','filmSteps','errors','failedStatements'].every(key=>int(counts[key]));
    const head=event.stop==='stopped'||event.stop==='paused'||event.stop==='not_active'?'остановлено':!known?'итог не подтверждён':'итог работы';
    return [head,int(counts.units)?`единиц: ${counts.units}`:'',sql,err,stuckText].filter(Boolean).join(', ');
   }
   const stops={handover:'обработан пакет',idle:'работы нет',parked:'остальное отложено',yield:'уступило публикации программы',paused:'приостановлено',error_backoff:'остановлено из-за ошибок',error:'запуск завершился ошибкой',not_active:'управление неактивно'};
   return [stops[event.stop]||'',int(counts.units)?`единиц: ${counts.units}`:'',int(counts.errors)&&counts.errors>0?`ошибок: ${counts.errors}`:''].filter(Boolean).join(', ');
  }
  case 'canonical_producer':{
   const failed=int(event.failed)?event.failed:null,open=int(event.openResults)?event.openResults:null,head={passed:failed>0?'завершено с ошибками':failed===0&&open===0?'завершено':'завершено, итог не подтверждён',stopped:'остановлено',held:'нужно решение владельца',superseded:'вышла новая программа',repaired:event.coverageOpen===0?'идентификация восстановлена':'восстановлена часть, покрытие открыто',unknown:'неизвестный исход'}[event.outcome]||(event.hold==='unknown_outcome'?'неизвестный исход':'');
   const resumed=event.outcome==='passed'&&event.resumed===true;
   return [resumed?`продолжилось и ${head}${event.applied===0?', изменений нет':''}`:head,int(event.processed)&&event.runRecorded!==false?`обработано: ${event.processed}`:'',failed?`ошибок: ${failed}`:''].filter(Boolean).join(', ');
  }
  default:return '';
 }
}
function toastRegion(){let region=document.getElementById('toast-region');if(!region&&document.body){region=document.createElement('div');region.id='toast-region';region.className='toast-region';region.setAttribute('role','status');region.setAttribute('aria-live','polite');document.body.appendChild(region);}return region;}
function toastReducedMotion(){try{return !!(typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion: reduce)').matches);}catch{return false;}}
function closeToast(id){
 const entry=toastActive.get(id);if(!entry)return;
 clearTimeout(entry.timer);toastActive.delete(id);
 const parent=entry.node&&entry.node.parentNode;
 if(parent){
  const siblings=toastReducedMotion()||!parent.children?[]:[...parent.children].filter(n=>n!==entry.node&&n.getBoundingClientRect),before=siblings.map(n=>n.getBoundingClientRect().top);
  parent.removeChild(entry.node);
  siblings.forEach((n,i)=>{const dy=before[i]-n.getBoundingClientRect().top;if(dy&&n.animate)n.animate([{transform:`translateY(${dy}px)`},{transform:'none'}],{duration:180,easing:'ease-out'});});
 }
 pumpToasts();
}
function pumpToasts(){
 while(toastQueue.length&&toastActive.size<TOAST_MAX_VISIBLE){
  const event=toastQueue.shift(),region=toastRegion();if(!region)return;
  const status=eventPresentationStatus(event),badge=status&&EVENT_STATUS_BADGES[status],title=event.type==='watchlist'?watchlistEventTitle(event):(EVENT_TOAST_TITLES[event.type]||'Событие'),detail=eventToastDetail(event),node=document.createElement('button');
  node.type='button';node.className='toast'+(status?' toast-'+status:' toast-neutral');
  node.innerHTML=`<span class="toast-icon" aria-hidden="true">${badge?badge.icon:'•'}</span><span class="toast-text"><strong>${escapeHTML(title)}</strong>${detail?`<span class="toast-detail">${escapeHTML(detail)}</span>`:''}${badge?`<small>${badge.label}</small>`:''}</span>`;
  // AIR-1075: a bell toast also opens its Film, by the canonical id. Escape only closes it.
  const linked=event.type==='anticipated'||event.type==='unanticipated'?event.filmId:event.type==='started'||event.type==='unstarted'?event.film?.filmId:null,film=linked&&!event.film?.removed&&canonicalFilmId(linked);
  node.setAttribute('aria-label',`${title}${detail?': '+detail:''}${badge?', '+badge.label:''}. ${film?'Открыть фильм':'Закрыть'}`);
  node.addEventListener('click',()=>{closeToast(event.id);if(film)openFilm(film);});
  node.addEventListener('keydown',e=>{if(e.key==='Escape')closeToast(event.id);});
  region.appendChild(node);
  // Never show a toast the region would clip: it waits at the head of the queue (nothing is dropped) until room is freed. One toast is always shown.
  if(toastActive.size>0&&region.scrollHeight>region.clientHeight+1){region.removeChild(node);toastQueue.unshift(event);return;}
  toastActive.set(event.id,{node,timer:setTimeout(()=>closeToast(event.id),TOAST_LIFETIME_MS)});
 }
}
function validToastEvent(event){return !!event&&typeof event==='object'&&typeof event.id==='string'&&event.id!==''&&typeof event.type==='string';}
// Everything below `toastPlan` only READS; loadEvents commits journal state first and toast state last, so a failed read changes nothing.
// A first page that shares no seen id means more events arrived than one page holds. The older pages are then read through the same cursor, in order, and a scan stops at the
// first seen id: that record and everything after it is archive, never new. One refresh reads at most TOAST_GAP_MAX_PAGES pages in total; a scan that ends before its boundary
// leaves its cursor in `toastPending` (newest gap first), and the next refresh, ordinary or not, continues them in that order, so a long gap, or several, are delivered over
// several refreshes instead of being dropped. Journal paging and type search only observe the archive: they never mark a record as seen, so they cannot hide a pending gap.
let toastPending=[],toastGapGen=new Map(),toastHeadStart=null;
// `toastHeadStart` is the first-page cursor whose newest-gap scan left a continuation in `toastPending`: while that continuation is outstanding an unchanged cursor is not read again ahead of it
// (the same prefix). After the D1 Events feed an all-indexed first page is not a legacy gap: imported archive below it is history, and new live rows are announced only by seq catch-up. A first page that still carries unseen no-seq rows keeps the legacy scan. The five-request total is shared: the legacy streams (that scan, then each pending cursor) split what is left, half of it is kept for the seq catch-up
// when the head is ahead of the watermark, and what a stream does not use flows to the next one, so neither side can starve the other on an unchanged feed.
// An owed gap remembers its floor: the refresh generation that preceded it. Only a record seen at or before that floor is the gap's boundary; a record announced since (the newer
// prefix) is skipped, so a rejected cursor can be rebased onto the merged feed without losing the unseen middle or announcing the archive.
let toastSeq=0,toastSeqReady=false;
function publicationHead(data){
 if(!data||typeof data.head!=='object'||data.head===null||!Object.hasOwn(data.head,'seq'))return null;
 const seq=data.head.seq;
 if(seq==null)return 0;
 const n=typeof seq==='number'?seq:Number(seq);
 return Number.isInteger(n)&&n>=0?n:null;
}
function eventSeq(event){
 if(!event||typeof event!=='object')return null;
 const n=typeof event.seq==='number'?event.seq:typeof event.seq==='string'&&event.seq!==''?Number(event.seq):NaN;
 return Number.isInteger(n)&&n>=0?n:null;
}
async function toastScan(events,cursor,budget,signal,skipIndexed,floor=Infinity){
 const found=[];
 for(;;){
  for(const event of events){
   if(skipIndexed&&eventSeq(event)!==null)continue;
   if(validToastEvent(event)&&toastSeen.has(event.id)){
    const stopGen=toastSeenGen.get(event.id)||0;
    if(stopGen<=floor)return {events:found,pending:null,stopGen};
    continue;
   }
   found.push(event);
  }
  if(!cursor)return {events:found,pending:null};
  if(budget.left<=0)return {events:found,pending:cursor};
  budget.left--;
  const response=await fetch('/api/events?cursor='+encodeURIComponent(cursor),signal?{signal}:undefined);
  if(response.status===400)return {events:found,pending:null,rejected:true};
  if(!response.ok)throw new Error();
  const next=await response.json();
  if(!next||!Array.isArray(next.events))throw new Error();
  events=next.events.filter(validEventRecord);cursor=next.cursor;
 }
}
async function toastCatchUp(head,budget,signal){
 const found=[];
 let after=toastSeq;
 if(!toastSeqReady||!(head>after))return {events:found,seq:toastSeq};
 while(head>after){
  if(budget.left<=0)return {events:found,seq:after};
  budget.left--;
  const response=await fetch('/api/events?after='+after,signal?{signal}:undefined);
  if(!response.ok)throw new Error();
  const next=await response.json();
  if(!next||!Array.isArray(next.events))throw new Error();
  let advanced=after,readable=0;
  for(const event of next.events){
   if(!validToastEvent(event))continue;
   const seq=eventSeq(event);if(seq!==null)advanced=seq;
   readable++;
   found.push(event);
  }
  if(next.incomplete||!readable)return {events:found,seq:advanced};
  after=advanced;
  if(next.events.length<20)return {events:found,seq:after};
 }
 return {events:found,seq:after};
}
async function toastPlan(data,more,signal){
 const head=publicationHead(data);
 if(more||!toastBaselined)return {events:more?[]:data.events,pending:toastPending,gens:toastGapGen,headStart:toastHeadStart,seqReady:head!==null,seq:head===null?toastSeq:head,archiveThrough:more?null:head};
 let budget={left:TOAST_GAP_MAX_PAGES-1};const events=[],pending=[],gens=new Map(),followed=new Set(),newFloor=toastGen;
 const indexActive=head!==null||toastSeqReady;
 const legacy=indexActive?data.events.filter(event=>eventSeq(event)===null):data.events;
 // After D1, new publications are live rows with seq. An all-indexed first page is not a legacy gap: walking its cursor would replay imported archive. Unseen no-seq rows still on the first page keep the id-boundary scan.
 const seenAt=event=>validToastEvent(event)&&toastSeen.has(event.id)?(toastSeenGen.get(event.id)||0):null;
 const pageSeen=legacy.some(event=>seenAt(event)!==null);
 const owe=(cursor,floor)=>{pending.push(cursor);gens.set(cursor,Math.min(gens.get(cursor)??Infinity,floor));};
 let firstStop=null;
 const settle=async(scan,floor)=>{
  events.push(...scan.events);
  if(scan.pending){owe(scan.pending,floor);return;}
  if(!scan.rejected||!data.cursor||(firstStop!==null&&firstStop<=floor)||legacy.some(event=>{const gen=seenAt(event);return gen!==null&&gen<=floor;}))return;
  // The old cursor is gone: walk the merged feed from its first page instead, down to this gap's own boundary, within the same budget.
  const again=await toastScan([],data.cursor,budget,signal,indexActive,floor);
  events.push(...again.events);
  if(again.pending)owe(again.pending,floor);
 };
 const catchNeeded=head!==null&&toastSeqReady&&head>toastSeq,reserve=catchNeeded?Math.floor(budget.left/2):0;
 const runHead=!!data.cursor&&!pageSeen&&data.cursor!==toastHeadStart&&legacy.length>0;
 const todo=toastPending.filter(cursor=>!(runHead&&cursor===data.cursor));
 let streams=(runHead?1:0)+todo.length,headStart=toastHeadStart;
 const share=()=>Math.max(0,Math.ceil((budget.left-reserve)/Math.max(1,streams--)));
 const within=async fn=>{const take=share(),outer=budget,sub={left:take};budget=sub;try{return await fn();}finally{budget=outer;outer.left-=take-sub.left;}};
 if(runHead){
  followed.add(data.cursor);
  await within(async()=>{const first=await toastScan(legacy,data.cursor,budget,signal,indexActive);if(first.stopGen!==undefined)firstStop=first.stopGen;if(!first.rejected)headStart=data.cursor;await settle(first,newFloor);});
 }else{events.push(...legacy);if(!data.cursor||pageSeen||!legacy.length)headStart=null;}
 for(const cursor of todo){
  if(followed.has(cursor))continue;
  const floor=toastGapGen.get(cursor)??Infinity;
  await within(async()=>settle(await toastScan([],cursor,budget,signal,indexActive,floor),floor));
 }
 if(!pending.length)headStart=null;
 if(head!==null&&!toastSeqReady)return {events:[...events,...data.events.filter(event=>eventSeq(event)!==null)],pending,gens,headStart,seqReady:true,seq:head,archiveThrough:head};
 if(head!==null&&toastSeqReady){
  const caught=await toastCatchUp(head,budget,signal);
  events.push(...caught.events,...data.events.filter(event=>{const seq=eventSeq(event);return seq!==null&&seq<=toastSeq;}));
  return {events,pending,gens,headStart,seqReady:true,seq:caught.seq,archiveThrough:toastSeq};
 }
 return {events,pending,gens,headStart,seqReady:false,seq:toastSeq,archiveThrough:null};
}
function validEventRecord(e){return !!e&&typeof e==='object'&&typeof e.id==='string'&&typeof e.at==='string'&&Number.isFinite(Date.parse(e.at));}
function noteEventsForToasts(events,archiveThrough=null){
 const fresh=[],gen=++toastGen;
 for(const event of events){
  if(!validToastEvent(event)||toastSeen.has(event.id))continue;
  toastSeen.add(event.id);toastSeenGen.set(event.id,gen);
  const seq=eventSeq(event),archive=archiveThrough!==null&&seq!==null&&seq<=archiveThrough;
  if(toastBaselined&&KNOWN_EVENT_TYPES.has(event.type)&&!archive)fresh.push(event);
 }
 toastBaselined=true;
 fresh.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)||(Number.isInteger(a.seq)&&Number.isInteger(b.seq)?a.seq-b.seq:0)||String(a.id).localeCompare(String(b.id)));
 toastQueue.push(...fresh);
 if(fresh.length)pumpToasts();
}
// The one commit of a `toastPlan`: loadEvents here, and public/events-feed.js on the documents that do not load this file.
function commitToasts(plan){if(plan.seqReady){toastSeqReady=true;toastSeq=plan.seq;}noteEventsForToasts(plan.events,plan.archiveThrough);toastPending=plan.pending;toastGapGen=plan.gens;toastHeadStart=plan.headStart;}
let eventResetting=false;
function snapshotEvents(){return {cursor:eventCursor,events:[...loadedEvents.values()],pending:[...toastPending],gens:new Map(toastGapGen),headStart:toastHeadStart,seen:new Set(eventPaging.seen),stuck:eventPaging.stuck,error:eventPaging.error};}
function restoreEvents(saved){
 eventCursor=saved.cursor;loadedEvents.clear();
 for(const event of saved.events)loadedEvents.set(event.id,event);
 toastPending=saved.pending;toastGapGen=saved.gens;toastHeadStart=saved.headStart;eventPaging.seen=saved.seen;eventPaging.stuck=saved.stuck;eventPaging.error=saved.error;
}
async function loadEvents(more=false,options={}){
 if((eventLoading||eventResetting)&&!options.duringReset)return 'busy';
 eventLoading=true;
 const cursor=more&&eventCursor?eventCursor:null;
 if(more){eventLoadingMore=true;eventPaging.error=null;}
 else if(eventPaging.error==='first'&&!options.quiet){eventPaging.error=null;activityNote='Загружаем события…';}
 syncActivityTail();
 try{
  const response=await fetch('/api/events'+(cursor?'?cursor='+encodeURIComponent(cursor):''),options.signal?{signal:options.signal}:undefined);
  if(response.status===400&&cursor&&!options.cursorReset){
   const saved=snapshotEvents();
   eventResetting=true;eventLoading=false;
   let recovered=false;
   try{recovered=await loadEvents(false,{quiet:true,auto:true,cursorReset:true,replaceCursor:true,duringReset:true})===true;}finally{eventResetting=false;}
   if(!recovered){restoreEvents(saved);renderActivity();return false;}
   if(eventsScreen&&eventFilterActive()){cancelEventSearch();await startEventSearch();}
   return true;
  }
  if(!response.ok)throw new Error();
  const data=await response.json();
  if(!data||!Array.isArray(data.events))throw new Error();
  data.events=data.events.filter(validEventRecord);
  const plan=await toastPlan(data,more,options.signal);
  // AIR-538: a background refresh of the first page that shares no event with what is already loaded means more events arrived than one page holds (a sleeping
  // tab, a busy hour). Merging it would leave the events between the new page and the old list in no page the cursor will ever visit, so the list restarts from
  // the fresh page and the cursor, with a fresh prefetch budget and a fresh type search (an `exhausted` one described the old cursor); older events come back by scrolling, each exactly once.
  if(!more&&loadedEvents.size>0&&data.cursor&&!data.events.some(event=>loadedEvents.has(event.id))){loadedEvents.clear();eventPaging.seen.clear();eventPaging.stuck=false;resetEventPrefetch();cancelEventSearch();}
  const keepCursor=!options.replaceCursor&&!more&&loadedEvents.size>0&&(eventPaging.seen.size>0||loadedEvents.size>20);
  if(options.replaceCursor){loadedEvents.clear();for(const event of data.events)loadedEvents.set(event.id,event);eventPaging.seen.clear();eventPaging.stuck=false;resetEventPrefetch();}
  else if(more){for(const event of data.events)loadedEvents.set(event.id,event);}
  else{
   const seenIds=new Set(data.events.map(event=>event.id)),older=[...loadedEvents.values()].filter(event=>!seenIds.has(event.id));
   loadedEvents.clear();
   for(const event of data.events)loadedEvents.set(event.id,event);
   for(const event of older)loadedEvents.set(event.id,event);
  }
  if(!keepCursor){eventCursor=data.cursor;if(!more)eventPaging.seen.clear();}
  if(!more)try{commitToasts(plan);}catch{}
  if(more&&cursor){
   // A cursor that was already requested, or that comes back unchanged, is not progress: the scroll stops and offers the retry. The type search keeps its own check.
   eventPaging.seen.add(cursor);
   if(!options.auto&&data.cursor&&eventPaging.seen.has(data.cursor))eventPaging.stuck=true;
  }
  eventsReady=true;
  // Only an older page that succeeded (or the explicit retry of a first-page failure) clears an error: a background refresh keeps an older-page error until «Повторить».
  if(more||eventPaging.error==='first')eventPaging.error=null;
  activityNote=eventPaging.error?'Не удалось загрузить события.':eventPaging.stuck?'Архив событий не продвигается дальше.':(!more&&!data.events.length&&!data.cursor?'Здесь появятся события списка.':'');
  eventLoadingMore=false;
  renderActivity();
  if(!options.auto&&eventsScreen&&eventFilterActive()&&!eventSearch.controller&&eventSearch.state==='idle')startEventSearch();
  return true;
 }catch{
  if(options.signal&&options.signal.aborted)return 'aborted';
  if(!options.quiet){eventPaging.error=more?'more':(eventPaging.error||'first');activityNote='Не удалось загрузить события.';const status=$('#activity-status');if(status)status.textContent=activityNote;}
  return false;
 }finally{
  eventLoading=false;eventLoadingMore=false;
  syncActivityTail();
 }
}
// The picker asks the main page's catalog search (`CatalogSearch.lookup`, one result per Film, read only). A changed query ends the old one at once.
const FILM_COMPARE_OPTIONS=12;
function initFilmCompare(){
 const input=$('#film-compare-input'),list=$('#film-compare-options'),dialog=$('#film-compare'),root=$('#film-compare-combo');
 if(!input||!list||!dialog||!root||typeof input.addEventListener!=='function')return;
 let matches=[],active=-1,seq=0,timer=null,controller=null,asked='',answer=null;
 const cancel=()=>{seq++;if(typeof clearTimeout==='function')clearTimeout(timer);controller?.abort?.();controller=null;};
 const close=()=>{cancel();asked='';answer=null;matches=[];list.hidden=true;input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');active=-1;};
 const show=(options,note='')=>{
  matches=options;active=-1;input.removeAttribute('aria-activedescendant');
  const names=filmCompareHeadings(options);
  list.innerHTML=options.map((option,i)=>`<li role="option" id="film-compare-option-${i}" data-index="${i}" aria-selected="false">${escapeHTML(names[i])}</li>`).join('')+(note?`<li class="no-options" role="presentation">${escapeHTML(note)}</li>`:'');
  list.hidden=false;input.setAttribute('aria-expanded','true');
 };
 // The page's own Film and the chosen ones are not offered.
 const excluded=()=>[String(currentFilm()?.id??''),String(filmScreen),typedFilmReads.get(filmScreen)?.body?.filmId,...filmCompareIds];
 const offer=()=>{
  if(!currentFilm()||!answer)return;
  const skip=excluded(),pool=answer.films.filter(item=>!skip.includes(item.id));
  show(pool.slice(0,FILM_COMPARE_OPTIONS),pool.length>FILM_COMPARE_OPTIONS||answer.more&&pool.length?'Уточни название':pool.length?'':answer.more?'Поиск не закончен. Уточни название':'Нет совпадений');
 };
 const search=async(query,token)=>{
  controller=typeof AbortController==='function'?new AbortController():null;
  const result=await CatalogSearch.lookup(query,{fetch,signal:controller?.signal,exclude:excluded()});
  if(token!==seq)return;
  if(result.failure){asked='';show([],result.failure);return;}
  answer=result;
  offer();
 };
 const open=()=>{
  const query=String(input.value||'').trim();
  if(!query){close();return;}
  if(query===asked){if(answer)offer();else list.hidden=false;return;}
  cancel();asked=query;answer=null;
  show([],'Ищу в каталоге…');
  const token=seq;
  if(typeof setTimeout==='function')timer=setTimeout(()=>search(query,token),CatalogSearch.DEBOUNCE_MS);else search(query,token);
 };
 const choose=i=>{const film=matches[i];if(!film||filmCompareChosen(currentFilm()).length>=FILM_COMPARE_MAX)return;filmComparePicks.set(film.id,film);filmCompareIds=[...filmCompareIds,film.id];input.value='';close();renderFilmCompare();if(input.disabled)$('#film-compare-close')?.focus?.();};
 input.addEventListener('click',open);
 input.addEventListener('input',open);
 // Escape closes the open list first; the next one is the dialog's own.
 input.addEventListener('keydown',e=>{if(e.key==='Escape'){if(!list.hidden){e.preventDefault();close();}return;}if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();if(list.hidden)open();if(!matches.length)return;active=(active+(e.key==='ArrowDown'?1:-1)+matches.length)%matches.length;list.querySelectorAll('[role="option"]').forEach((el,i)=>el.classList.toggle('active',i===active));const el=$('#film-compare-option-'+active);input.setAttribute('aria-activedescendant',el.id);el.scrollIntoView({block:'nearest'});}else if(e.key==='Enter'&&!list.hidden){e.preventDefault();choose(active>=0?active:0);}else if(e.key==='Tab')close();});
 list.addEventListener('mousedown',e=>e.preventDefault());
 list.addEventListener('click',e=>{const el=e.target.closest?.('[data-index]');if(el)choose(Number(el.dataset.index));});
 dialog.addEventListener('close',()=>{close();input.value='';if(filmCompareReturns)$('#film-screen-compare-link')?.focus?.({preventScroll:true});});
 // A press on the backdrop lands on the dialog itself.
 dialog.addEventListener('click',e=>{if(e.target===dialog)closeFilmCompare(true);});
 document.addEventListener('click',e=>{if(!root.contains?.(e.target))close();});
}
function initPeopleFilters(){
 for(const key of ['directors','actors']){
  const root=document.querySelector(`[data-person="${key}"]`),input=$('#'+key+'-input'),list=$('#'+key+'-options');
  let matches=[],active=-1;
  const close=()=>{list.hidden=true;input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');active=-1;};
  const open=()=>{const people=peopleSources[key];const q=normalizeTitle(input.value);matches=people.filter(p=>!q||[p.name,p.original,...(p.aliases||[])].some(n=>normalizeTitle(n).includes(q)));active=-1;list.innerHTML=matches.length?matches.map((p,i)=>`<li role="option" id="${key}-option-${i}" data-index="${i}" aria-selected="${p.id===state[key]}">${escapeHTML(p.name)}${p.name!==p.original?`<small>${escapeHTML(p.original)}</small>`:''}</li>`).join(''):'<li class="no-options" role="presentation">Нет совпадений</li>';list.hidden=false;input.setAttribute('aria-expanded','true');input.removeAttribute('aria-activedescendant');};
  const choose=i=>{if(!matches[i])return;close();selectPerson(key,matches[i].id);};
  input.addEventListener('focus',open);
  input.addEventListener('input',()=>{state[key]='';render();open();});
  input.addEventListener('keydown',e=>{if(e.key==='Escape'){close();return;}if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();if(list.hidden)open();if(!matches.length)return;active=(active+(e.key==='ArrowDown'?1:-1)+matches.length)%matches.length;list.querySelectorAll('[role="option"]').forEach((el,i)=>el.classList.toggle('active',i===active));const el=$('#'+key+'-option-'+active);input.setAttribute('aria-activedescendant',el.id);el.scrollIntoView({block:'nearest'});}else if(e.key==='Enter'&&!list.hidden){e.preventDefault();choose(active>=0?active:0);}else if(e.key==='Tab')close();});
  list.addEventListener('mousedown',e=>e.preventDefault());list.addEventListener('click',e=>{const el=e.target.closest('[data-index]');if(el)choose(Number(el.dataset.index));});
  root.querySelector('.person-clear').addEventListener('click',()=>{state[key]='';input.value='';render();input.focus();open();});
  root.querySelector('.person-toggle').addEventListener('click',()=>{if(list.hidden){input.focus();open();}else close();});
  document.addEventListener('click',e=>{if(!root.contains(e.target))close();});
 }
}
init();
