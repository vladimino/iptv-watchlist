// AIR-935 (ADR 0243 decisions 4, 5, 7 and 10, slice S7): the Main «Весь каталог» surface, since AIR-1035 only on `/films`. It is the consumer of the read contract that AIR-934 registered
// (`GET /api/catalog/search`, `film-search/1`) and of the compatible permalink route (`/film/<id without film:>`, `film-detail/1`). It adds no endpoint, no query shape,
// no ranking, no cap and no storage of its own: every Film, its order, its typed title state and its match provenance come from the reader, and this file only
// asks for pages and presents them. AIR-940 (S10) retired the temporary consumer constant: the surface is ordinary Main search.
//
// What the surface promises (each line is the Accepted ADR, not an invention):
//  - one result per Film: pages are merged by `film.id`; the live keyset can repeat a moved Film and the client drops the repeat (ADR decision 4, pagination semantics);
//  - no total, no «нет такого фильма» for a title query: `total` is unknown, an exhausted empty traversal says only that nothing matched;
//  - the page's `next` is the only continuation. A page without items that still has `next` (a spent work bound) is continued at most `AUTO_CONTINUE_MAX` times in a
//    row, sequentially, then an explicit button takes over: the client never fans out requests and never retries a failure by itself;
//  - an exact-id verdict is its own typed line (`absent`, `retired`, `conflict`, `unverified`, `cycle`, `unavailable`) and is never shown as «не найдено» for text;
//  - `title_conflict` is shown as a conflict, `title_missing` as the labelled original, never a guessed title; a stale matched term is shown as a former name;
//  - a 503 or a network fault is «недоступно», never an empty catalog; a moved authority (409) restarts the list once, loudly;
//  - only the filters the reader answers are offered (Watchlist, genre, year, «Скоро», the programme order; AIR-1035, AIR-856), so nothing can broaden silently.
const CatalogSearch=(()=>{
 const PATH='/api/catalog/search',COUNTRIES_PATH='/api/catalog/countries',COUNTRY_MAX=50,CARDS_PATH='/api/catalog/film-cards',CARDS_MAX=50,LIMIT=25,DEBOUNCE_MS=300,AUTO_CONTINUE_MAX=3,QUERY_MAX_CHARS=200;
 const SORTS=['recent','relevance','alphabetical','availability'];
 // The order options are built here, not in the page markup: the programme page keeps no `relevance` sort in its markup (AIR-626), this is the catalog's own order.
 const SORT_LABELS={recent:'Недавно изменялись',relevance:'По релевантности',alphabetical:'По названию',availability:'Сначала доступные'};
 const FILM_ID=/^film:[\x21-\x7e]{1,200}$/;
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const text=value=>typeof value==='string'?value:'';

 // ---- filters (AIR-1035): the reader's own parameters; an empty value is no filter ------------------------------------------------
 const GENRES=['Боевик','Вестерн','Военный','Детектив','Документальный','Драма','Исторический','Комедия','Криминал','Мелодрама','Музыкальный','Мультфильм','Приключения','Семейный','Телефильм','Триллер','Ужасы','Фантастика','Фэнтези'];
 const NO_FILTERS=Object.freeze({watchlist:'',anticipated:'',started:'',archive:'',soon:'',rare:'',genre:'',country:'',yearFrom:'',yearTo:'',seen:'',rate:''});
 // Countries are one comma list of ISO codes (OR), sorted, so one selection has one address.
 const countryList=value=>[...new Set(String(value??'').split(',').filter(code=>/^[A-Z]{2}$/.test(code)))].sort().slice(0,COUNTRY_MAX);
 const SEEN_PARAMS={yes:{watched:'true'},no:{watched:'false'}};
 const RATE_PARAMS={'4':{rating_min:'4'},'3':{rating_min:'3',rating_max:'3.5'},low:{rating_max:'2.5'},none:{watched:'true',rated:'false'}};
 const TOGGLES=['watchlist','anticipated','started','archive','soon','rare'];
 // AIR-1106: the lists are switches; «Показы» is one segmented control over `archive` and `soon`.
 const SWITCHES=['watchlist','anticipated','started','rare'];
 // «Особо жду» keeps the address key it had as a separate control (ADR 0285): an old link still opens the same list.
 const FILTER_KEYS={watchlist:'cwatch',anticipated:'canticipated',started:'cstarted',archive:'carchive',soon:'csoon',rare:'crare',genre:'cgenre',country:'ccountry',yearFrom:'cyfrom',yearTo:'cyto',seen:'cseen',rate:'crate'};
 const FILTER_PARAMS={watchlist:'watchlist',anticipated:'anticipated',started:'started',archive:'archive',soon:'soon',rare:'rare',genre:'genre',country:'country',yearFrom:'year_min',yearTo:'year_max'};
 const year=value=>/^(19|20)\d\d$/.test(String(value??''))?String(value):'';
 // A value the panel cannot show is no filter.
 function filtersOf(read){
  const genre=String(read('genre')??'');
  const on=Object.fromEntries(TOGGLES.map(name=>[name,read(name)==='1'?'1':'']));
  // A Film cannot be both in the archive and «Скоро» (ADR 0114): an address that names both keeps «Есть в архиве».
  if(on.archive)on.soon='';
  return {...on,genre:GENRES.includes(genre)?genre:'',country:countryList(read('country')).join(','),yearFrom:year(read('yearFrom')),yearTo:year(read('yearTo')),seen:Object.hasOwn(SEEN_PARAMS,read('seen'))?read('seen'):'',rate:Object.hasOwn(RATE_PARAMS,read('rate'))?read('rate'):''};
 }
 // The filters a stored scenario names; every other one is off.
 const scenarioFilters=query=>{const params=new URLSearchParams(String(query||''));return filtersOf(name=>params.get(FILTER_KEYS[name]));};
 const activeCount=filters=>Object.values(filters||{}).filter(Boolean).length;
 // The number the owner sees: the two ends of the years are one filter (AIR-1106).
 const selectedCount=filters=>activeCount(filters)-(filters?.yearFrom&&filters?.yearTo?1:0);

 // ---- location (the catalog's own address is `/films`; the programme's `urlForState` keeps every parameter it does not own) --------------
 const isFilms=url=>url.pathname.replace(/\/+$/,'')==='/films';
 const chosenSort=sort=>sort==='alphabetical'||sort==='availability'?sort:'relevance';
 const sortOf=params=>chosenSort(params.get('csort'));
 function readHref(href){const url=new URL(href,'https://iptv.local');const filters=filtersOf(name=>url.searchParams.get(FILTER_KEYS[name]));return {on:isFilms(url),sort:sortOf(url.searchParams),...(activeCount(filters)?{filters}:{})};}
 // While the surface is open it also owns `q` (the shared search text), so the URL and the `return` target of an opened Film are right even when the
 // programme has not finished loading and its own URL writer (`syncUrl`) is still refusing to run. Only `q` is written, never a programme filter.
 // `catalog=1` belongs to the retired home mode and is never written.
 function locationFor(href,{sort,query,filters}){
  const url=new URL(href,'https://iptv.local');
  url.searchParams.delete('catalog');url.searchParams.delete('csort');
  if(chosenSort(sort)!=='relevance')url.searchParams.set('csort',sort);
  for(const [name,key] of Object.entries(FILTER_KEYS)){url.searchParams.delete(key);if(filters?.[name])url.searchParams.set(key,filters[name]);}
  if(typeof query==='string'){url.searchParams.delete('q');if(query)url.searchParams.set('q',query);}
  return url.pathname+url.search+url.hash;
 }
 // AIR-1035: an old home link to the catalog mode (`/?catalog=1&q=…&csort=…`) names the /films address of the same search. The query and the order move
 // over; the other programme parameters wait in `return`, as when «Фильмы» is opened from the programme. Any other address answers null.
 function legacyFilmsHref(href){
  const url=new URL(href,'https://iptv.local'),params=url.searchParams;
  if(url.pathname!=='/'||params.get('catalog')!=='1'||params.has('screen'))return null;
  const films=new URL('/films',url),home=new URL(url);
  for(const key of ['q','csort'])if(params.has(key))films.searchParams.set(key,params.get(key));
  for(const key of ['catalog','csort','q','return'])home.searchParams.delete(key);
  const target=home.search?home.pathname+home.search:ReturnHome.fromSearch(url.search);
  return ReturnHome.withReturn(films.pathname+films.search+url.hash,target);
 }

 // AIR-1204: a `/films` address that names no filter, order or search gets the remembered filters and order; a value the page cannot show is dropped.
 function recalledHref(href){
  const url=new URL(href,'https://iptv.local');
  const saved=typeof FilterMemory==='undefined'||!isFilms(url)?'':FilterMemory.recall('films',url.search);
  if(!saved)return href;
  const read=readHref('/films?'+saved);
  return locationFor(href,{sort:read.sort,filters:read.filters});
 }

 // ---- request --------------------------------------------------------------------------------------------------------------------
 // Relevance needs text and «Недавно изменялись» needs a browse (the reader answers 400 otherwise): the default order is one or the other (AIR-1035).
 const trimmed=query=>String(query??'').trim();
 const effectiveSort=(query,sort)=>chosenSort(sort)!=='relevance'?sort:trimmed(query)?'relevance':'recent';
 // Whether the answer can be short because the programme window was read only in part.
 const programmeAsked=({sort,filters})=>sort==='availability'||!!filters?.soon||!!filters?.archive||!!filters?.rare;
 function requestPath({query,sort,filters,cursor}={}){
   const params=new URLSearchParams();
  const q=trimmed(query);
  if(q)params.set('q',q);
  const order=effectiveSort(q,sort);
  if(order!=='relevance')params.set('sort',order);
  for(const [name,param] of Object.entries(FILTER_PARAMS))if(filters?.[name])params.set(param,name==='watchlist'?filters[name]:TOGGLES.includes(name)?'true':filters[name]);
  for(const [param,value] of Object.entries({...SEEN_PARAMS[filters?.seen],...RATE_PARAMS[filters?.rate]}))params.set(param,value);
  // «Редкие гости» selects the Films that carry the tag here: rare and with a current or upcoming show.
  if(filters?.rare)params.set('showing','true');
  params.set('limit',String(LIMIT));
  if(cursor)params.set('cursor',cursor);
  return PATH+'?'+params.toString();
 }

 // ---- presentation model (pure) --------------------------------------------------------------------------------------------------
 function titleView(item){
  const state=item?.titleState,original=text(item?.originalTitle);
  if(state==='title_conflict')return {text:'Название не согласовано',note:'несколько вариантов владельца'};
  if(state==='title_missing'){const fallback=text(item?.titleFallback?.value)||original;return fallback?{text:fallback,note:'оригинальное название'}:{text:'Без названия',note:''};}
  const value=text(item?.title?.value)||text(item?.title);
  return {text:value||original||'Фильм',note:''};
 }
 function matchNote(item){
  const matched=item?.matched;
  if(!matched)return '';
  if(item.matchedStale)return `Прежнее название: «${text(matched.term)}»`;
  if(matched.kind==='original')return 'Совпало с оригинальным названием';
  if(matched.kind==='alias')return 'Совпало с другим названием';
  return '';
 }
 // The permalink is `film.id`, always: the reader's `permalink` seam is null by design, so the link is built from the id by the one page address builder (`ReturnHome.filmPath`).
 function filmLink(filmId){return typeof filmId==='string'&&FILM_ID.test(filmId)?ReturnHome.filmPath(filmId):null;}
 function posterSrc(value){return typeof value==='string'&&/^https:\/\/[^\s"'<>]+$/.test(value)?value:null;}
 const VERDICT_TEXT={
  absent:'Фильма с таким идентификатором в каталоге нет.',
  retired:'Этот идентификатор выведен из каталога.',
  conflict:'Идентификатор неоднозначен: каталог не выбирает фильм сам.',
  unverified:'Идентификатор не подтверждён: связь с фильмом не проверена.',
  cycle:'Цепочка перенаправлений идентификатора зациклена.',
  unavailable:'Не удалось проверить идентификатор. Это не значит, что фильма нет.',
 };
 function verdictView(entry){
  const verdict=Object.hasOwn(VERDICT_TEXT,entry?.verdict)?entry.verdict:'unavailable';
  const requested=text(entry?.requested?.input);
  return {verdict,requested,text:VERDICT_TEXT[verdict]};
 }
 // The reader answers every typed id as its own line; a found or redirected id carries the hydrated Film, which is a normal card with a note about how it was found.
 function entriesOf(body){
  const out=[];
  for(const item of Array.isArray(body?.items)?body.items:[]){
   if(item?.kind==='identity'){
    const film=item.film&&typeof item.film.filmId==='string'?item.film:null;
    if(film){
     const how=item.verdict==='unverified'?'Непроверенная связь Letterboxd':item.redirectedFrom?'Старый идентификатор ведёт сюда':item.requested?.input?`Найден по идентификатору ${text(item.requested.input)}`:'';
     out.push({type:'film',key:film.filmId,item:film,how});
    }else out.push({type:'verdict',key:'verdict:'+text(item.requested?.form)+':'+text(item.requested?.input)+':'+text(item.verdict),entry:item});
   }else if(item&&typeof item.filmId==='string')out.push({type:'film',key:item.filmId,item,how:''});
  }
  return out;
 }
 // Pages merge by film.id; a repeat (a Film that moved across the live cursor) is dropped, never shown twice. Verdict lines are kept once per key.
 function mergeEntries(list,incoming){
  const seen=new Set(list.map(entry=>entry.key)),merged=[...list];
  let added=0;
  for(const entry of incoming){if(seen.has(entry.key))continue;seen.add(entry.key);merged.push(entry);if(entry.type==='film')added++;}
  return {list:merged,added};
 }
 const INVALID_TEXT={query_too_long:`Запрос длиннее ${QUERY_MAX_CHARS} символов.`,query_too_many_tokens:'В запросе больше 8 слов. Сократи его.'};
 const REFUSED_TEXT={rare:'Фильтр «Редкие гости» сейчас недоступен. Это не значит, что таких фильмов нет.',country:'Не удалось прочитать страны. Это не значит, что фильмов нет.',watched:'Не удалось прочитать просмотры и оценки. Это не значит, что фильмов нет.',anticipated:'Не удалось прочитать список «Особо жду». Это не значит, что он пуст.',archive:'Не удалось прочитать программу. Это не значит, что в архиве ничего нет.',started:'Не удалось прочитать отметки «Начал просмотр». Это не значит, что их нет.',availability:'Не удалось прочитать программу. Это не значит, что фильмов в ней нет. Без «Скоро», «Редких гостей» и порядка «Сначала доступные» каталог ищет как обычно.'};
 // A refused facet (200 with `unavailable`) is not an empty result (ADR 0243 decision 4, ADR 0285 decision 6).
 function refusal(body){
  const refused=Array.isArray(body?.unavailable)?body.unavailable[0]:null;
  return refused?{kind:'refused',text:REFUSED_TEXT[refused.facet]||'Этот фильтр или порядок сейчас недоступен. Это не значит, что фильмов нет.'}:null;
 }
 function failure(http,body){
  const code=body?.error?.code||null,reason=body?.error?.reason||null;
  if(http===409||code==='stale_cursor'||code==='invalid_cursor'||code==='cursor_mismatch')return {kind:'stale',text:'Каталог обновился, загружаю список заново.'};
  if(http===400)return {kind:'invalid',text:INVALID_TEXT[reason]||'Запрос не принят. Измени его.'};
  if(http===503)return {kind:'unavailable',text:'Каталог сейчас недоступен. Это не значит, что фильмов нет.'};
  return {kind:'error',text:'Не удалось прочитать каталог. Попробуй ещё раз.'};
 }
 const PARTIAL_MARKS='Программа: данные неполные. Отсутствие отметки «В архиве» или «Скоро» не значит, что фильма нет в программе.';
 const PARTIAL_ASKED='Программа: данные неполные. В списках «Скоро» и «Есть в архиве» могут быть не все фильмы, а в порядке «Сначала доступные» фильмы с неполными данными идут после остальных. Отсутствие отметки не значит, что фильма нет в программе.';
 function filmWord(n){const m=n%100,d=n%10;return m>=11&&m<=14?'фильмов':d===1?'фильм':d>=2&&d<=4?'фильма':'фильмов';}
 function statusText(model){
  const lead=model.notice?model.notice+' ':'';
  if(model.pending||model.phase==='loading'&&!model.films)return lead+'Ищу в каталоге…';
  if(model.phase==='failed')return model.failure?.text||'';
  const films=model.films;
  if(!films&&!model.verdicts&&!model.hasNext&&model.partial)return lead+'Ничего не найдено в прочитанной части программы. Данные неполные: это не значит, что таких фильмов нет.';
  if(!films&&!model.verdicts)return lead+(model.hasNext?'Страница пока пустая, поиск не закончен.':model.filtered?'По этим фильтрам ничего не найдено.':model.anticipated?(model.browse?'Пока ни одного фильма «Особо жду».':'Среди «Особо жду» ничего не найдено.'):model.browse?'Каталог пуст.':'Ничего не найдено. Попробуй другое написание или идентификатор.');
  const shown=films?`Показано: ${films} ${filmWord(films)}`:'';
  return lead+shown+(model.hasNext?(shown?'. ':'')+'Есть ещё.':shown?'.':'');
 }

 // ---- card facts (AIR-1035) --------------------------------------------------------------------------------------------------------
 // `film-cards/1`, read after a search page is painted, keyed by its film ids. An unread answer is shown as «нет данных», never as a zero or an absence.
 const UNREAD_FACTS=Object.freeze({directors:null,directorIds:null,directorPaths:null,genres:[],letterboxdLid:null,tmdbId:null,watched:{mark:'unavailable',coverage:'unavailable'},rating:{state:'unavailable',value:null},prediction:null,watchlist:null,programme:null});
 const cardsPath=ids=>CARDS_PATH+'?'+new URLSearchParams(ids.map(id=>['id',id])).toString();

 // ---- markup ---------------------------------------------------------------------------------------------------------------------
 // The wording of every fact is the Person page's (public/person-page.js); without it (or before the facts arrive) the card holds what the search answered.
 function cardHTML(entry){
  const item=entry.item,facts=entry.facts,view=titleView(item),href=filmLink(item.filmId),poster=posterSrc(item.poster),original=text(item.originalTitle);
  const person=typeof PersonPage==='undefined'?null:PersonPage;
  const label=`<span>${esc(view.text)}</span>${view.note?`<span class="title-note">${esc(view.note)}</span>`:''}`;
  const title=href?`<a class="film-open" href="${esc(href)}" data-film-id="${esc(item.filmId)}">${label}</a>`:label;
  const art=poster?`<img class="poster" src="${esc(poster)}" alt="Постер ${esc(original||view.text)}" width="90" height="135" loading="lazy" referrerpolicy="no-referrer">`:`<div class="poster no-poster" aria-label="Постер недоступен">${esc(Number.isInteger(item.year)?item.year:'Кино')}</div>`;
  const watched=facts?.watched?.mark==='watched';
  const listed=facts?.watchlist??item.inWatchlist;
  const tags=[],programme={archive:'В архиве',soon:'Скоро'}[facts?.programme];
  if(programme)tags.push(`<span class="catalog-tag person-film-now is-${facts.programme}" title="В текущей программе">${programme}</span>`);
  // A partial programme window proves no absence: a Film without a known show is unknown, never «недоступно».
  if(!programme&&item.availability?.coverage?.status==='incomplete'&&item.availability.state==='unavailable')tags.push('<span class="catalog-tag catalog-tag-warn">Программа: нет данных</span>');
  const rare=facts&&person?person.rareHTML(facts):'';
  if(rare)tags.push(rare);
  if(listed)tags.push('<span class="catalog-tag catalog-tag-watchlist">Watchlist</span>');
  if(item.titleState==='title_conflict')tags.push('<span class="catalog-tag catalog-tag-warn">Названия расходятся</span>');
  const note=facts&&person?person.noteText(facts.watched,facts.rating):'';
  if(note)tags.push(`<span class="person-film-note">${esc(note)}</span>`);
  const meta=[original&&original!==view.text?original:'',Number.isInteger(item.year)?String(item.year):'',Number(facts?.runtime)>0?`${Math.round(facts.runtime)} мин`:''].filter(Boolean).join(' · ');
  const countries=typeof Countries==='undefined'?'':Countries.short(facts?.countries);
  const credits=facts&&person?person.creditsHTML(facts):'';
  const badge=facts&&person?person.badgeHTML(facts.rating,facts.watched):'';
  const prediction=facts&&person?person.predictionText(facts.prediction):'';
  const letterboxd=facts&&person?person.letterboxdHTML(facts):'';
  const match=matchNote(item),how=entry.how;
  const notes=[how,match].filter(Boolean).map(line=>`<p class="catalog-note${item.matchedStale&&line===match?' catalog-note-stale':''}">${esc(line)}</p>`).join('');
  return `<li class="catalog-item"><article class="movie-card catalog-card${watched?' is-watched':''}${badge?' has-badge':''}" data-film-id="${esc(item.filmId)}">${art}<div class="film-info"><h3>${title}${letterboxd}</h3>${watched?'<span class="person-film-seen">Просмотрен</span>':''}${meta?`<p class="original">${esc(meta)}</p>`:''}${countries?`<p class="original film-countries">${esc(countries)}</p>`:''}${credits?`<p class="catalog-credits">${credits}</p>`:''}${tags.length?`<div class="film-tags">${tags.join('')}</div>`:''}${prediction?`<p class="catalog-prediction">${esc(prediction)}</p>`:''}${notes}</div>${badge?`<div class="catalog-card-mine">${badge}</div>`:''}</article></li>`;
 }
 function verdictHTML(entry){
  const view=verdictView(entry.entry);
  return `<li class="catalog-verdict" data-verdict="${esc(view.verdict)}"><p>${view.requested?`<code>${esc(view.requested)}</code> — `:''}${esc(view.text)}</p></li>`;
 }
 const listHTML=list=>list.map(entry=>entry.type==='film'?cardHTML(entry):verdictHTML(entry)).join('');

 // ---- lookup (the Film page's comparison picker) ----------------------------------------------------------------------------------
 // The first films of the same text search, one row per Film; a refusal or a failed read is a line, never an empty result. As on the main
 // page, a page that brings nothing to show but has `next` is continued, at most `AUTO_CONTINUE_MAX` times; `exclude` names Films not offered. `cursor` reads
 // the page a former answer named as `next`; `verdicts` are the lines of typed ids that found no Film.
 async function lookup(query,{fetch:fetcher,signal,exclude=[],cursor:from=null}={}){
  const skip=new Set(exclude),verdicts=[];
  let cursor=from,auto=0,restarts=0;
  for(;;){
   let http=0,body=null;
   try{const response=await fetcher(requestPath({query,cursor}),{headers:{Accept:'application/json'},signal});http=response.status;body=await response.json();}catch{}
   if(signal?.aborted)return {failure:failure(0,null).text};
   const refused=refusal(body);
   if(http!==200||body?.contract!=='film-search/1'||body.error||refused){
    const failed=refused||failure(http,body);
    if(failed.kind==='stale'&&restarts<1){restarts++;cursor=null;continue;}
    return {failure:failed.kind==='stale'?failure(0,null).text:failed.text};
   }
   const entries=mergeEntries([],entriesOf(body)).list;
   for(const entry of entries)if(entry.type==='verdict')verdicts.push(verdictView(entry.entry).text);
   const films=entries.flatMap(entry=>{
    if(entry.type!=='film'||!filmLink(entry.item.filmId)||skip.has(entry.item.filmId))return [];
    const item=entry.item,view=titleView(item);
    return [{id:item.filmId,title:view.text,note:view.note,year:Number.isInteger(item.year)?item.year:null,original:text(item.originalTitle),poster:posterSrc(item.poster)}];
   });
   const next=typeof body.next==='string'&&body.next?body.next:null;
   if(!films.length&&next&&auto<AUTO_CONTINUE_MAX){auto++;cursor=next;continue;}
   return {films,more:!!next,next,verdicts};
  }
 }

 // ---- controller -----------------------------------------------------------------------------------------------------------------
 // deps: root (the section), sortSelect, searchInput, container (toggles `is-catalog`), href()/replace(url) for the location, fetch, timers, getQuery().
 function create(deps){
  const fetcher=deps.fetch,setTimer=deps.setTimeout||setTimeout,clearTimer=deps.clearTimeout||clearTimeout;
  const root=deps.root,node=selector=>root?.querySelector?.(selector);
  const view={list:node('[data-catalog-list]'),status:node('[data-catalog-status]'),more:node('[data-catalog-more]'),retry:node('[data-catalog-retry]'),sentinel:node('[data-catalog-sentinel]'),loading:node('[data-catalog-loading]'),programme:node('[data-catalog-programme]'),sort:deps.sortSelect||node('[data-catalog-sort]')};
  const panel=deps.panel,field=name=>panel?.querySelector?.(`[data-catalog-filter="${name}"]`);
  const model={on:false,sort:'relevance',filters:{...NO_FILTERS},query:'',list:[],next:null,phase:'idle',failure:null,notice:'',pending:false,loading:false,seq:0,controller:null,timer:null,bound:false,filmCount:0,autoPages:0,hold:false,auto:false,incomplete:false,rareOffered:false};
  const browse=()=>!trimmed(model.query);
  // AIR-1106: this page's scenarios hold its filters only; applying one leaves the search text and the order as they are.
  let scenarios=null;
  // The next page loads by scrolling (the Events loader). `hold` stops it until the owner presses the button: after a restart or a search that found nothing yet.
  const scrollTail=deps.scrollTail??(typeof ScrollTail==='undefined'?null:ScrollTail);
  const tail=scrollTail?.create({Observer:deps.IntersectionObserver??globalThis.IntersectionObserver,margin:400,onVisible:()=>{if(waiting())load({reset:false,auto:true});}})??null;
  function waiting(){return !!tail&&model.on&&model.phase==='ready'&&!!model.next&&!model.loading&&!model.pending&&!model.hold&&model.autoPages<scrollTail.AUTO_PAGES;}
  function statusModel(){
   const verdicts=model.list.some(entry=>entry.type==='verdict');
   return {phase:model.phase,failure:model.failure,notice:model.notice,pending:model.pending,films:model.filmCount,partial:model.incomplete&&programmeAsked(model),verdicts,hasNext:!!model.next,browse:browse(),anticipated:!!model.filters.anticipated,filtered:activeCount({...model.filters,anticipated:''})>0};
  }
  function paint(){
   if(!root)return;
   root.hidden=!model.on;
   deps.container?.classList?.toggle?.('is-catalog',model.on);
   for(const element of deps.hideInCatalog||[])element.hidden=model.on;
   if(deps.searchInput){deps.searchInput.setAttribute('placeholder',model.on?'Название или id: tmdb_603, film:…, lid:…':'Найти фильм');}
   if(view.sort){
    view.sort.value=effectiveSort(model.query,model.sort);
    const relevance=[...(view.sort.options||[])].find(option=>option.value==='relevance');
    if(relevance)relevance.disabled=browse();
    const recent=[...(view.sort.options||[])].find(option=>option.value==='recent');
    if(recent)recent.disabled=!browse();
   }
   paintFilters();
   if(view.list)paintList();
   if(view.programme){
    view.programme.hidden=!(model.on&&model.incomplete);
    view.programme.textContent=programmeAsked(model)?PARTIAL_ASKED:PARTIAL_MARKS;
   }
   if(view.status)view.status.textContent=model.on?statusText(statusModel()):'';
   if(view.status)view.status.dataset.phase=model.phase;
   const exhaustedAfterWork=model.phase==='ready'&&model.next&&!model.pending;
   if(view.more){view.more.hidden=!(exhaustedAfterWork&&!model.loading)||waiting();view.more.textContent=model.filmCount?'Показать ещё':'Продолжить поиск';}
   if(view.retry)view.retry.hidden=model.phase!=='failed'||model.failure?.kind==='invalid'||model.pending;
   if(root)root.setAttribute('aria-busy',String(model.loading));
   if(view.loading)view.loading.hidden=!(model.loading&&model.auto);
   tail?.arm(view.sentinel,waiting());
  }
  // The list of countries is read once, when the owner first opens that group; a failed read is asked again on the next opening.
  const countries={state:'idle',codes:[]};
  async function loadCountries(){
   if(countries.state==='loading'||countries.state==='ready')return;
   countries.state='loading';
   let body=null;
   try{const response=await fetcher(COUNTRIES_PATH,{headers:{Accept:'application/json'}});const answered=await response.json();if(response.status===200&&answered?.contract==='film-countries/1'&&Array.isArray(answered.countries))body=answered;}catch{}
   countries.state=body?'ready':'failed';countries.codes=body?body.countries:[];
   deps.onFilters?.();
  }
  function paintFilters(){
   scenarios?.refresh();
   deps.onFilters?.();
   if(deps.filterSummary){const count=selectedCount(model.filters);deps.filterSummary.hidden=!model.on;deps.filterSummary.textContent=count?'выбрано: '+count:'Все фильмы';}
   if(!panel)return;
   panel.hidden=!model.on;
   for(const name of Object.keys(NO_FILTERS)){
    const control=field(name);
    if(!control)continue;
    if(name==='country')continue;
    // Offered only while the answers carry rarity; a filter already on (an address, a scenario) stays reachable.
    if(name==='rare')control.hidden=!model.rareOffered&&!model.filters.rare;
    if(name==='seen'||name==='rate'){for(const button of control.querySelectorAll?.('button')||[])button.setAttribute('aria-pressed',String(button.dataset.value===model.filters[name]));}
    else if(SWITCHES.includes(name))control.setAttribute('aria-checked',String(!!model.filters[name]));
    else if(TOGGLES.includes(name))continue;
    // A year still being typed is left alone.
    else if(name==='genre'||control!==globalThis.document?.activeElement)control.value=model.filters[name];
   }
   const shows=model.filters.archive?'archive':model.filters.soon?'soon':'';
   for(const button of field('shows')?.querySelectorAll?.('button')||[])button.setAttribute('aria-pressed',String(button.dataset.value===shows));
   if(typeof FilterUI!=='undefined')FilterUI.paintReset(panel.querySelector?.('[data-catalog-filter-reset]'),selectedCount(model.filters));
   for(const button of panel.querySelector?.('[data-catalog-year-presets]')?.querySelectorAll?.('button')||[])button.setAttribute('aria-pressed',String((button.dataset.from||'')===model.filters.yearFrom&&(button.dataset.to||'')===model.filters.yearTo));
  }
  // A changed filter starts the list over, like a changed order.
  function setFilters(next){
   const filters=filtersOf(name=>({...model.filters,...next})[name]);
   if(Object.keys(NO_FILTERS).every(name=>filters[name]===model.filters[name]))return false;
   model.filters=filters;return true;
  }
  // The list is rewritten whole: a focused card link keeps the focus when the facts of its page arrive.
  function paintList(){
   const active=globalThis.document?.activeElement,id=view.list.contains?.(active)&&active.matches?.('a.film-open')?active.getAttribute('data-film-id'):'';
   view.list.innerHTML=listHTML(model.list);
   if(id)[...view.list.querySelectorAll('a.film-open')].find(link=>link.getAttribute('data-film-id')===id)?.focus({preventScroll:true});
  }
  // Never awaited by the list: the cards are shown first and a failed read leaves them in place. Each entry is asked once.
  async function readFacts(){
   const wanted=model.list.filter(entry=>entry.type==='film'&&!entry.asked&&filmLink(entry.item.filmId));
   for(const entry of wanted)entry.asked=true;
   for(let at=0;at<wanted.length;at+=CARDS_MAX){
    const batch=wanted.slice(at,at+CARDS_MAX);
    let body=null;
    try{
     const response=await fetcher(cardsPath(batch.map(entry=>entry.item.filmId)),{headers:{Accept:'application/json'}});
     const answered=await response.json();
     if(response.status===200&&answered?.contract==='film-cards/1'&&answered.verdict==='found')body=answered;
    }catch{}
    const facts=new Map((body?.films||[]).map(film=>[film.filmId,film]));
    if(body?.films?.some(film=>film.rarity))model.rareOffered=true;
    for(const entry of batch)entry.facts=facts.get(entry.item.filmId)||UNREAD_FACTS;
    if(body?.programme?.state==='incomplete')model.incomplete=true;
    if(batch.some(entry=>model.list.includes(entry)))paint();
   }
  }
  function writeLocation(){
   if(!deps.href||!deps.replace)return;
   // Only /films is ever rewritten: a programme, Film or Events URL never receives catalog parameters.
   if(!isFilms(new URL(deps.href(),'https://iptv.local')))return;
   const target=locationFor(deps.href(),{sort:model.sort,query:model.query,filters:model.filters});
   const here=(()=>{const url=new URL(deps.href(),'https://iptv.local');return url.pathname+url.search+url.hash;})();
   if(target!==here)deps.replace(target);
  }
  // The request identity (query, order, cursor) is captured when a chain starts and never re-read from the mutable model.
  async function fetchPage(identity,cursor,signal){
   const response=await fetcher(requestPath({query:identity.query,sort:identity.sort,filters:identity.filters,cursor}),{headers:{Accept:'application/json'},signal});
   let body=null;try{body=await response.json();}catch{}
   return {http:response.status,body};
  }
  // One user action = one sequential chain of at most 1+AUTO_CONTINUE_MAX requests; never parallel, never an automatic retry of a failure.
  // `restarts` belongs to one user action: a stale cursor may restart the chain once, however many empty pages came before it.
  async function load({reset,keepNotice=false,restarts=0,auto:scrolled=false}){
   if(!model.on)return;
   if(reset){model.controller?.abort?.();model.list=[];model.next=null;model.filmCount=0;model.failure=null;model.autoPages=0;model.hold=restarts>0;model.incomplete=false;}
   else if(model.loading||model.pending||!model.next)return;
   if(!keepNotice)model.notice='';
   clearTimer(model.timer);model.timer=null;model.pending=false;
   const token=++model.seq,controller=typeof AbortController==='function'?new AbortController():null,identity={query:model.query,sort:model.sort,filters:model.filters};
   if(scrolled)model.autoPages++;else if(!reset){model.autoPages=0;model.hold=false;}
   model.auto=scrolled;model.controller=controller;model.loading=true;model.phase='loading';paint();
   let cursor=reset?null:model.next,auto=0,firstNew=null;
   try{
    for(;;){
     const page=await fetchPage(identity,cursor,controller?.signal);
     if(token!==model.seq)return;
     if(page.http!==200||!page.body||page.body.contract!=='film-search/1'||page.body.error){
      const failed=failure(page.http,page.body);
      if(failed.kind==='stale'&&restarts<1){model.loading=false;model.notice=failed.text;return load({reset:true,keepNotice:true,restarts:restarts+1});}
      model.failure=failed;model.phase='failed';model.loading=false;paint();return;
     }
     const refused=refusal(page.body);
     if(refused){model.failure=refused;model.phase='failed';model.loading=false;paint();return;}
     const merged=mergeEntries(model.list,entriesOf(page.body));
     if(firstNew===null&&merged.added>0)firstNew=model.list.length;
     if(page.body.programme?.state==='incomplete'||page.body.work?.availability?.status==='partial')model.incomplete=true;
     model.list=merged.list;model.filmCount+=merged.added;model.next=typeof page.body.next==='string'&&page.body.next?page.body.next:null;
     model.phase='ready';model.failure=null;
     if(model.next&&merged.added===0&&auto<AUTO_CONTINUE_MAX){auto++;cursor=model.next;paint();continue;}
     break;
    }
   }catch(error){
    if(token!==model.seq||error?.name==='AbortError')return;
    model.failure=failure(0,null);model.phase='failed';
   }
   // Nothing new although more is announced: scrolling must not walk the whole catalog by itself.
   if(model.next&&firstNew===null)model.hold=true;
   model.loading=false;paint();
   readFacts();
   if(!reset&&!scrolled&&firstNew!==null)view.list?.children?.[firstNew]?.querySelector?.('a.film-open')?.focus?.();
  }
  function schedule(){
   clearTimer(model.timer);model.timer=null;
   if(!model.on)return;
   model.pending=true;
   model.timer=setTimer(()=>{model.timer=null;load({reset:true});},DEBOUNCE_MS);
  }
  // A changed query ends the old chain at once: its answer can no longer be painted or continued, and no More/Retry of the old query is offered.
  function invalidate(){
   model.seq++;model.controller?.abort?.();model.controller=null;
   model.loading=false;model.next=null;model.failure=null;model.phase='idle';
  }
  return {
   model,loadCountries,
   countries:()=>countryList(model.filters.country),
   countryOptions:()=>countries.codes,
   countryState:()=>countries.state,
   // The programme's search box is the one input. `app.js` calls this after every render; only a changed query starts a request.
   // `write` is true only for the owner's own typing. Renders, URL restoration and the Film sidebar call it without `write`, so they
   // can never overwrite an incoming location (mode, order and query are restored from it by `syncFromLocation`).
   sync(query,{write=false}={}){
    const next=String(query??'');
    if(next!==model.query){
     model.query=next;
     if(model.on){invalidate();paint();schedule();}
    }
    if(write&&model.on)writeLocation();
   },
   // The mode follows the address (`/films`): nothing here writes the URL.
   setMode(on,{query}={}){
    const flag=!!on;
    if(flag===model.on)return;
    model.on=flag;model.query=typeof query==='string'?query:String(deps.getQuery?.()??model.query);
    if(flag){model.phase='idle';paint();load({reset:true});}
    else{clearTimer(model.timer);model.timer=null;model.pending=false;model.controller?.abort?.();model.seq++;model.loading=false;paint();}
   },
   remember(){if(typeof FilterMemory!=='undefined')FilterMemory.save('films',new URL(locationFor('/films',{sort:model.sort,filters:model.filters}),'https://iptv.local').search);},
   setSort(sort){
    // «Недавно изменялись» is the default state, not a second URL value.
    const next=chosenSort(sort);
    if(next===model.sort)return;
    model.sort=next;this.remember();writeLocation();if(model.on){invalidate();clearTimer(model.timer);model.timer=null;}paint();if(model.on)load({reset:true});
   },
   setFilters(next){
    if(!setFilters(next))return;
    this.remember();writeLocation();if(model.on){invalidate();clearTimer(model.timer);model.timer=null;}paint();if(model.on)load({reset:true});
   },
   // Back, forward and a reload restore the mode from the URL; the list itself is kept while the same query, order and filter are still shown.
   // Mode, order, filter and query are restored together from the incoming URL and never written back over it.
   syncFromLocation(){
    const search=new URL(deps.href(),'https://iptv.local').search;
    const read=readHref(deps.href()),query=new URLSearchParams(search.replace(/^\?/,'')).get('q')||'';
    const filtered=setFilters(read.filters||NO_FILTERS);
    const changed=filtered||read.sort!==model.sort;
    model.sort=read.sort;
    if(read.on!==model.on){this.setMode(read.on,{query:read.on?query:undefined});return;}
    if(model.on&&(changed||query!==model.query)){model.query=query;invalidate();load({reset:true});}
   },
   loadMore(){return load({reset:false});},
   retry(){if(model.pending||model.loading)return;return load({reset:!(model.list.length&&model.next)});},
   bind(){
    if(model.bound)return;model.bound=true;
    if(typeof Scenarios!=='undefined')scenarios=Scenarios.mount(panel?.querySelector?.('[data-scenarios]'),{page:'films',
     getQuery:()=>new URLSearchParams(Object.entries(FILTER_KEYS).filter(([name])=>model.filters[name]).map(([name,key])=>[key,model.filters[name]])).toString(),
     apply:query=>{this.setFilters(scenarioFilters(query));},
     isCurrent:query=>{const wanted=scenarioFilters(query);return Object.keys(NO_FILTERS).every(name=>wanted[name]===model.filters[name]);}});
    if(view.sort&&!(view.sort.options?.length))view.sort.innerHTML=SORTS.map(id=>`<option value="${id}">${SORT_LABELS[id]}</option>`).join('');
    view.sort?.addEventListener?.('change',event=>this.setSort(event.target.value));
    const genre=field('genre');
    if(genre&&!(genre.options?.length>1))genre.innerHTML='<option value="">Все жанры</option>'+GENRES.map(name=>`<option value="${name}">${name}</option>`).join('');
    for(const name of SWITCHES)field(name)?.addEventListener?.('click',()=>this.setFilters({[name]:model.filters[name]?'':'1'}));
    field('shows')?.addEventListener?.('click',event=>{
     const value=event.target?.closest?.('button')?.dataset.value;
     if(value!==undefined)this.setFilters({archive:value==='archive'?'1':'',soon:value==='soon'?'1':''});
    });
    // A year preset fills the two inputs, which stay editable. Both empty («Любой») is no year filter.
    panel?.querySelector?.('[data-catalog-year-presets]')?.addEventListener?.('click',event=>{
     const button=event.target?.closest?.('button');
     if(button)this.setFilters({yearFrom:button.dataset.from||'',yearTo:button.dataset.to||''});
    });
    genre?.addEventListener?.('change',event=>this.setFilters({genre:event.target.value}));
    // «Просмотрено: нет» and a rating exclude each other: choosing one drops the other.
    for(const name of ['seen','rate'])field(name)?.addEventListener?.('click',event=>{
     const value=event.target?.closest?.('button')?.dataset.value;
     if(value===undefined)return;
     this.setFilters({[name]:value,...(name==='seen'&&value==='no'?{rate:''}:{}),...(name==='rate'&&value&&model.filters.seen==='no'?{seen:''}:{})});
    });
    // A year applies when it is complete or emptied.
    for(const name of ['yearFrom','yearTo'])field(name)?.addEventListener?.('input',event=>{const value=event.target.value;if(!value||year(value))this.setFilters({[name]:value});});
    panel?.querySelector?.('[data-catalog-filter-reset]')?.addEventListener?.('click',()=>{this.setFilters(NO_FILTERS);this.remember();});
    view.more?.addEventListener?.('click',()=>this.loadMore());
    view.retry?.addEventListener?.('click',()=>this.retry());
   },
   // Initial state: the URL decides, so a bookmark or a return target opens the same view.
   start(){
    const read=readHref(deps.href());
    model.sort=read.sort;model.filters={...NO_FILTERS,...read.filters};model.query=String(deps.getQuery?.()??'');
    if(read.on)this.setMode(true);else paint();
   },
  };
 }

 return {recalledHref,GENRES,REFUSED_TEXT,PATH,CARDS_PATH,CARDS_MAX,cardsPath,LIMIT,DEBOUNCE_MS,AUTO_CONTINUE_MAX,readHref,locationFor,legacyFilmsHref,requestPath,effectiveSort,titleView,matchNote,filmLink,posterSrc,verdictView,entriesOf,mergeEntries,lookup,failure,statusText,filmWord,cardHTML,verdictHTML,listHTML,create};
})();
