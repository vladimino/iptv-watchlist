// AIR-935 (ADR 0243 S7) / AIR-940 (S10): the Main «Весь каталог» surface. Three layers, all offline and over no network:
//  1. the pure contract of public/catalog-search.js (request, location, presentation model, failure mapping, escaping);
//  2. its controller over a fake DOM and a fake search route (debounce, sequential continuation, dedup, typed failures, stale cursor, no request storm);
//  3. app.js with the controller wired in: the surface is ordinary Main search, a missing script still creates nothing, the programme grid, Finds and the people/plot scopes are untouched, a catalog card
//     opens the canonical permalink and the return flow restores the catalog view.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped as scopedAvailability} from '../scripts/bundle-scope.mjs';

const moduleSource=fs.readFileSync('public/catalog-search.js','utf8');
const html=fs.readFileSync('public/index.html','utf8');
const css=fs.readFileSync('public/styles.css','utf8');
const app=fs.readFileSync('public/app.js','utf8');
const build=fs.readFileSync('build.mjs','utf8');
const plain=value=>JSON.parse(JSON.stringify(value));
const tick=()=>new Promise(resolve=>setImmediate(resolve));

// ---- 0. the page is wired for the ordinary catalog surface (AIR-940: no consumer constant) -------------------------------------
assert.doesNotMatch(moduleSource,/\bconst CONSUMER\b/,'the temporary consumer constant is retired');
assert.match(html,/<section class="catalog-search" id="catalog-search" hidden /,'the catalog section is hidden in the markup');
assert.match(html,/<select data-catalog-sort aria-label="[^"]+"><\/select>/,'the catalog order options are built by the module, not by the page markup (the programme page keeps no relevance sort in its markup, AIR-626)');
assert.ok(html.indexOf('/film-search.js')>0&&html.indexOf('/film-search.js')<html.indexOf('/app.js'),'the shared fold loads before app.js');
assert.ok(html.indexOf('/catalog-search.js')>0&&html.indexOf('/catalog-search.js')<html.indexOf('/app.js'),'the module loads before app.js');
assert.match(build,/assets\['\/catalog-search\.js'\]=\{body:fs\.readFileSync\('public\/catalog-search\.js','utf8'\)/,'the build serves the module');
assert.match(build,/assets\['\/film-search\.js'\]=\{body:scoped\('src\/domain\/film-search\.js','FilmSearch'\)/,'the build serves the shared fold');
assert.doesNotMatch(html,/catalog-switch|data-catalog-mode|Моя программа/,'AIR-1035: the home page has no scope switch');
assert.doesNotMatch(css,/catalog-switch/);
assert.match(app,/if\(typeof CatalogSearch==='undefined'\)return;/,'app.js creates nothing when the script is absent');
assert.doesNotMatch(app,/CatalogSearch\.CONSUMER/,'app.js does not gate on a consumer constant');
assert.doesNotMatch(app,/\/api\/catalog\/search/,'app.js never builds a search request itself: the controller is the only caller');
assert.doesNotMatch(moduleSource,/\bfetch\(/,'the module only calls the injected fetch');
assert.doesNotMatch(moduleSource,/XMLHttpRequest|sendBeacon|localStorage|sessionStorage|setInterval/,'no storage, no polling, no second transport');
for(const rule of ['.workspace.is-catalog .results>:not(#catalog-search)','.catalog-search[hidden]{display:none}'])assert.ok(css.includes(rule),rule);

function load(){
 const ctx=vm.createContext({URL,URLSearchParams,AbortController,Promise,Set,Map,JSON,Object,Array,String,Number,Date,Error,setTimeout,clearTimeout});
 vm.runInContext(fs.readFileSync('public/return-home.js','utf8')+moduleSource,ctx);
 return vm.runInContext('CatalogSearch',ctx);
}
const CS=load();
const Tail=new Function(fs.readFileSync('public/scroll-tail.js','utf8')+'\nreturn ScrollTail;')();
assert.equal(typeof CS.create,'function');

// ---- 1. pure contract ----------------------------------------------------------------------------------------------------------
assert.deepEqual(plain(CS.readHref('https://iptv.example/films?csort=alphabetical&q=x')),{on:true,sort:'alphabetical'});
assert.deepEqual(plain(CS.readHref('https://iptv.example/?catalog=1&csort=junk')),{on:false,sort:'relevance'},'the home page never opens the surface, an unknown order is relevance');
assert.equal(CS.locationFor('https://iptv.example/films?q=%D0%BC&return=%2F#top',{sort:'alphabetical'}),'/films?q=%D0%BC&return=%2F&csort=alphabetical#top','parameters it does not own are kept');
assert.equal(CS.locationFor('/films?catalog=1&csort=alphabetical',{sort:'relevance'}),'/films','relevance is the default and is not written, catalog=1 is retired');
// AIR-1035: an old home link to the catalog mode names the /films address of the same search.
{
 const ReturnHomeSource=fs.readFileSync('public/return-home.js','utf8');
 const Search=new Function(ReturnHomeSource+'\n'+fs.readFileSync('public/catalog-search.js','utf8')+'\nreturn CatalogSearch;')();
 assert.equal(Search.legacyFilmsHref('https://iptv.example/?catalog=1'),'/films');
 assert.equal(Search.legacyFilmsHref('https://iptv.example/?catalog=1&q=%D0%BC&csort=alphabetical#top'),'/films?q=%D0%BC&csort=alphabetical#top');
 assert.equal(Search.legacyFilmsHref('https://iptv.example/?viewing=unwatched&catalog=1&q=a'),'/films?q=a&return=%2F%3Fviewing%3Dunwatched','the other programme filters wait in return');
 assert.equal(Search.legacyFilmsHref('https://iptv.example/?catalog=1&return=%2F%3Fperiod%3Dsoon'),'/films?return=%2F%3Fperiod%3Dsoon');
 for(const href of ['/','/?q=a','/?catalog=2','/films?catalog=1','/film/f1?catalog=1','/?screen=events&catalog=1'])assert.equal(Search.legacyFilmsHref('https://iptv.example'+href),null,href);
}

assert.equal(CS.requestPath({query:'  Матрица ',sort:'relevance'}),'/api/catalog/search?q=%D0%9C%D0%B0%D1%82%D1%80%D0%B8%D1%86%D0%B0&limit=25','relevance is the reader default for text and is not sent');
assert.equal(CS.requestPath({query:'matrix',sort:'alphabetical'}),'/api/catalog/search?q=matrix&sort=alphabetical&limit=25');
assert.equal(CS.requestPath({query:'',sort:'relevance'}),'/api/catalog/search?sort=recent&limit=25','relevance has no meaning without text: a browse defaults to the recent-changes order (AIR-1035)');
assert.equal(CS.requestPath({query:'   ',sort:'relevance'}),'/api/catalog/search?sort=recent&limit=25');
assert.equal(CS.requestPath({query:'x',sort:'relevance',cursor:'abc.def'}),'/api/catalog/search?q=x&limit=25&cursor=abc.def');
assert.equal(CS.effectiveSort('',' relevance'),'recent');
assert.equal(CS.effectiveSort('','alphabetical'),'alphabetical');
assert.equal(CS.effectiveSort('a','alphabetical'),'alphabetical');
assert.equal(CS.effectiveSort('a','anything'),'relevance');
for(const url of [CS.requestPath({query:'a b',sort:'relevance'}),CS.requestPath({query:'',sort:'alphabetical'})]){
 const keys=[...new URL(url,'https://x').searchParams.keys()];
 for(const key of keys)assert.ok(['q','sort','limit','cursor'].includes(key),'only parameters the reader defines: '+key);
}

assert.deepEqual(plain(CS.titleView({titleState:'resolved',title:{value:'Матрица',tier:'owner'},originalTitle:'The Matrix'})),{text:'Матрица',note:''});
assert.deepEqual(plain(CS.titleView({titleState:'title_conflict',title:null,originalTitle:'Heat',titleConflict:{candidates:[{value:'Жара'},{value:'Схватка'}]}})),{text:'Название не согласовано',note:'несколько вариантов владельца'},'a conflict never elects a candidate or falls back to the original');
assert.deepEqual(plain(CS.titleView({titleState:'title_missing',title:null,originalTitle:'Heat',titleFallback:{value:'Heat',label:'original_title'}})),{text:'Heat',note:'оригинальное название'});
assert.deepEqual(plain(CS.titleView({titleState:'title_missing',title:null,originalTitle:null})),{text:'Без названия',note:''});
assert.equal(CS.matchNote({matched:{kind:'title',term:'матрица'}}),'');
assert.equal(CS.matchNote({matched:{kind:'original',term:'the matrix'}}),'Совпало с оригинальным названием');
assert.equal(CS.matchNote({matched:{kind:'alias',term:'x'}}),'Совпало с другим названием');
assert.equal(CS.matchNote({matched:{kind:'title',term:'старое имя'},matchedStale:true}),'Прежнее название: «старое имя»','a stale term is shown as a former name, never as a normal match');
assert.equal(CS.matchNote({}),'');

assert.equal(CS.filmLink('film:abc123'),'/film/abc123','the canonical link is film.id as one URL segment, the same shape as the route');
assert.equal(CS.filmLink('tmdb_11'),null,'no legacy spelling is emitted as a catalog link');
assert.equal(CS.filmLink('film:a b'),null);
assert.equal(CS.filmLink(null),null);
assert.equal(CS.posterSrc('https://image.tmdb.org/t/p/w185/a.jpg'),'https://image.tmdb.org/t/p/w185/a.jpg');
for(const bad of ['javascript:alert(1)','http://x/a.jpg','//x/a.jpg','data:image/png;base64,AAAA','https://x/a" onerror="1','https://x/a b.jpg',null,42])assert.equal(CS.posterSrc(bad),null,String(bad));

assert.equal(CS.verdictView({verdict:'absent',requested:{input:'tmdb_9'}}).verdict,'absent');
assert.equal(CS.verdictView({verdict:'nonsense'}).verdict,'unavailable','an unknown verdict is unavailable, never absent');
assert.match(CS.verdictView({verdict:'conflict'}).text,/не выбирает фильм сам/);
assert.match(CS.verdictView({verdict:'unavailable'}).text,/Это не значит, что фильма нет/);

const filmItem=(id,extra={})=>({kind:'film',filmId:id,title:{value:'Фильм '+id,tier:'automatic',source:'tmdb'},titleState:'resolved',originalTitle:'Film '+id,year:2001,poster:null,permalink:null,inWatchlist:false,facets:{},...extra});
const entries=CS.entriesOf({items:[
 {kind:'identity',tier:0,requested:{form:'tmdb',input:'tmdb_603'},verdict:'found',http:200,filmId:'film:a',redirectedFrom:null,film:filmItem('film:a')},
 {kind:'identity',tier:0,requested:{form:'tmdb',input:'tmdb_9'},verdict:'absent',http:404,reason:'not_found'},
 {kind:'identity',tier:0,requested:{form:'letterboxd_slug',input:'heat'},verdict:'unverified',http:409,reason:'untrusted_slug_claim',filmId:'film:b',film:filmItem('film:b')},
 filmItem('film:c'),
]});
assert.deepEqual(plain(entries.map(entry=>[entry.type,entry.key])),[['film','film:a'],['verdict','verdict:tmdb:tmdb_9:absent'],['film','film:b'],['film','film:c']]);
assert.equal(entries[0].how,'Найден по идентификатору tmdb_603');
assert.equal(entries[2].how,'Непроверенная связь Letterboxd','a slug claim is shown as unverified, never as a confirmed id');
assert.deepEqual(plain(CS.entriesOf(null)),[]);
assert.deepEqual(plain(CS.entriesOf({items:'x'})),[]);
const merged=CS.mergeEntries(entries,CS.entriesOf({items:[filmItem('film:c'),filmItem('film:d')]}));
assert.equal(merged.added,1,'a repeated Film (moved across the live keyset) is dropped, a new one is counted');
assert.deepEqual(plain(merged.list.map(entry=>entry.key)),['film:a','verdict:tmdb:tmdb_9:absent','film:b','film:c','film:d']);

assert.equal(CS.failure(409,{error:{code:'stale_cursor'}}).kind,'stale');
assert.equal(CS.failure(400,{error:{code:'cursor_mismatch'}}).kind,'stale');
assert.equal(CS.failure(400,{error:{code:'invalid_request',reason:'query_too_long'}}).kind,'invalid');
assert.match(CS.failure(400,{error:{code:'invalid_request',reason:'query_too_many_tokens'}}).text,/больше 8 слов/);
assert.equal(CS.failure(503,{}).kind,'unavailable');
assert.match(CS.failure(503,{}).text,/Это не значит, что фильмов нет/,'unavailable is never presented as an empty catalog');
assert.equal(CS.failure(500,null).kind,'error');
assert.equal(CS.failure(0,null).kind,'error');
assert.equal(CS.filmWord(1),'фильм');assert.equal(CS.filmWord(3),'фильма');assert.equal(CS.filmWord(5),'фильмов');assert.equal(CS.filmWord(11),'фильмов');assert.equal(CS.filmWord(21),'фильм');
assert.match(CS.statusText({phase:'ready',films:0,verdicts:false,hasNext:true,browse:false}),/поиск не закончен/,'an empty page with a cursor is not an empty result');
assert.match(CS.statusText({phase:'ready',films:0,verdicts:false,hasNext:false,browse:false}),/Ничего не найдено/);
assert.doesNotMatch(CS.statusText({phase:'ready',films:0,verdicts:false,hasNext:false,browse:false}),/нет такого|не существует/i,'a title query never claims that no such Film exists');
assert.equal(CS.statusText({phase:'ready',films:25,verdicts:false,hasNext:true,browse:false}),'Показано: 25 фильмов. Есть ещё.');
assert.equal(CS.statusText({phase:'ready',films:2,verdicts:false,hasNext:false,browse:false}),'Показано: 2 фильма.');
assert.equal(CS.statusText({phase:'loading',films:0}),'Ищу в каталоге…');
assert.equal(CS.statusText({phase:'ready',pending:true,films:5}),'Ищу в каталоге…');
assert.match(CS.statusText({phase:'failed',failure:{kind:'unavailable',text:'Каталог сейчас недоступен.'}}),/недоступен/);

// escaping: titles, originals, notes and posters are data
const hostile='<img src=x onerror=alert(1)>"\'&';
const card=CS.cardHTML({type:'film',key:'film:x',how:hostile,item:filmItem('film:x',{title:{value:hostile},originalTitle:hostile+'o',poster:'https://p/x.jpg',matched:{kind:'alias',term:hostile},matchedStale:true})});
assert.doesNotMatch(card,/<img src=x/,'no raw markup from a title');
assert.doesNotMatch(card,/onerror=alert\(1\)>/);
assert.match(card,/&lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&amp;/);
assert.match(card,/<a class="film-open" href="\/film\/x" data-film-id="film:x">/,'the card is a real link to the canonical permalink');
assert.equal(CS.filmLink('film:20o6'),'/film/20o6','catalog search emits the encoded film: permalink');
assert.notEqual(CS.filmLink('film:20o6'),'/film/tmdb_8292','search never rewrites a film: id to a tmdb_ alias');
assert.match(card,/<article class="movie-card catalog-card" data-film-id="film:x">/);
assert.match(card,/<img class="poster" src="https:\/\/p\/x\.jpg"/);
assert.match(CS.cardHTML({type:'film',key:'film:y',item:filmItem('film:y',{poster:'javascript:alert(1)',year:1999})}),/class="poster no-poster"[^>]*>1999</,'an unsafe poster is not rendered');
assert.match(CS.cardHTML({type:'film',key:'film:w',item:filmItem('film:w',{inWatchlist:true})}),/catalog-tag-watchlist">Watchlist</,'membership is a tag, never the boundary');
assert.doesNotMatch(CS.cardHTML({type:'film',key:'film:w',item:filmItem('film:w')}),/watchlist/);
assert.match(CS.cardHTML({type:'film',key:'film:z',item:filmItem('film:z',{titleState:'title_conflict',title:null})}),/Названия расходятся/);
assert.match(CS.verdictHTML({type:'verdict',key:'k',entry:{verdict:'absent',requested:{input:hostile}}}),/<li class="catalog-verdict" data-verdict="absent"><p><code>&lt;img/);

// ---- 2. controller over a fake DOM and a fake search route ----------------------------------------------------------------------
function node(extra={}){
 const attrs={},listeners={};
 return {hidden:false,innerHTML:'',textContent:'',value:'',dataset:{},attrs,listeners,options:[],
  classList:{toggled:{},toggle(name,on){this.toggled[name]=!!on;}},
  setAttribute(key,value){attrs[key]=String(value);},getAttribute(key){return Object.hasOwn(attrs,key)?attrs[key]:null;},
  addEventListener(type,fn){(listeners[type]||=[]).push(fn);},fire(type,event={}){for(const fn of listeners[type]||[])fn(event);},
  querySelector(){return null;},...extra};
}
function harness({href='https://iptv.example/films',query='',eye}={}){
 const focused=[];
 const list=node();
 Object.defineProperty(list,'children',{get(){const count=(list.innerHTML.match(/<li class="catalog-(?:item|verdict)/g)||[]).length;return Array.from({length:count},(_,index)=>({querySelector(selector){return selector==='a.film-open'?{focus(){focused.push(index);}}:null;}}));}});
 const status=node(),more=node({hidden:true}),retry=node({hidden:true}),sort=node({value:'relevance',options:[{value:'recent',disabled:false},{value:'relevance',disabled:false},{value:'alphabetical',disabled:false}]});
 const root=node({hidden:true,querySelector(selector){return {'[data-catalog-list]':list,'[data-catalog-status]':status,'[data-catalog-more]':more,'[data-catalog-retry]':retry,'[data-catalog-sentinel]':eye?.sentinel,'[data-catalog-loading]':eye?.loading,'[data-catalog-sort]':sort}[selector]||null;}});
 const programmeButton=node({dataset:{catalogMode:'programme'}}),catalogButton=node({dataset:{catalogMode:'catalog'}});
 const input=node(),container=node(),scopes=node();
 const location={href},replaced=[];
 const timers=new Map();let timerId=0;
 const calls=[],queue=[],cardCalls=[],cards={http:503,body:{contract:'film-cards/1',verdict:'unavailable'}};
 const h={focused,list,status,more,retry,sort,root,programmeButton,catalogButton,input,container,scopes,location,replaced,calls,queue,cardCalls,cards,state:{query},
  respond(http,body){return new Promise(resolve=>queue.push({http,body,resolve}));},
  async flush(){await tick();await tick();},
  fire(){const due=[...timers.entries()];timers.clear();for(const [,fn] of due)fn();},
  pendingTimers:()=>timers.size};
 const controller=CS.create({
  ...(eye?{scrollTail:Tail,IntersectionObserver:eye.Observer}:{}),
  root,searchInput:input,container,hideInCatalog:[scopes],modeButtons:[programmeButton,catalogButton],
  fetch:(url,options)=>{
   // The card facts (AIR-1035) are a second, detached read: kept apart from the search requests.
   if(url.startsWith(CS.CARDS_PATH)){cardCalls.push(url);const {http,body}=cards;return Promise.resolve({status:http,json:async()=>body});}
   const call={url,aborted:false,signal:options.signal};calls.push(call);
   options.signal?.addEventListener?.('abort',()=>{call.aborted=true;});
   return new Promise((resolve,reject)=>{
    const next=queue.shift();
    if(!next)return reject(new Error('unexpected request '+url));
    call.resolve=()=>resolve({status:next.http,json:async()=>next.body});
    call.reject=reject;call.release=call.resolve;
    next.release=call.release;
    if(next.immediate!==false)call.resolve();
   });
  },
  href:()=>location.href,replace:url=>{replaced.push(url);location.href=new URL(url,location.href).href;},
  getQuery:()=>h.state.query,
  setTimeout:(fn)=>{const id=++timerId;timers.set(id,fn);return id;},clearTimeout:id=>{timers.delete(id);},
 });
 h.controller=controller;
 return h;
}
const page=(ids,extra={})=>({contract:'film-search/1',total:'unknown',capabilities:{},items:ids.map(id=>filmItem(id)),workBound:false,indexLag:0,...extra});
const queued=(h,http,body)=>{h.queue.push({http,body});};
const searchOf=h=>h.calls.map(call=>new URL(call.url,'https://x').searchParams);

// 2.0 the order options come from the module when the markup has none
{
 const h=harness();h.sort.options.length=0;
 h.controller.bind();
 assert.equal(h.sort.innerHTML,'<option value="recent">Недавно изменялись</option><option value="relevance">По релевантности</option><option value="alphabetical">По названию</option><option value="availability">Сначала доступные</option>');
}

// 2.1 a deep link opens the surface from the URL and asks once; the query comes from the programme's input state
{
 const h=harness({href:'https://iptv.example/films?q=%D0%BC%D0%B0%D1%82%D1%80%D0%B8%D1%86%D0%B0',query:'матрица'});
 queued(h,200,page(['film:a','film:b'],{items:[filmItem('film:a',{matched:{kind:'original',term:'the matrix'}}),filmItem('film:b')]}));
 h.controller.bind();h.controller.start();await h.flush();
 assert.equal(h.calls.length,1);
 assert.equal(searchOf(h)[0].get('q'),'матрица');
 assert.equal(searchOf(h)[0].get('sort'),null);
 assert.equal(h.root.hidden,false);
 assert.equal(h.container.classList.toggled['is-catalog'],true);
 assert.equal(h.status.textContent,'Показано: 2 фильма.');
 assert.equal(h.status.dataset.phase,'ready');
 assert.match(h.list.innerHTML,/data-film-id="film:a"/);
 assert.match(h.list.innerHTML,/Совпало с оригинальным названием/);
 assert.equal(h.more.hidden,true,'no continuation button when the traversal is exhausted (no next)');
 assert.equal(h.input.attrs.placeholder,'Название или id: tmdb_603, film:…, lid:…');
 assert.equal(h.sort.value,'relevance');
 assert.equal(h.replaced.length,0,'opening from the URL does not rewrite the URL');
}

// 2.2 outside /films nothing is requested, and the controller never writes that address
{
 const h=harness({href:'https://iptv.example/',query:'матрица'});
 h.controller.bind();h.controller.start();
 h.state.query='матрица 23';h.controller.sync('матрица 2');h.controller.sync('матрица 23',{write:true});
 assert.equal(h.calls.length,0);assert.equal(h.pendingTimers(),0,'typing in the programme starts no catalog timer');
 assert.equal(h.root.hidden,true);
 assert.equal(h.container.classList.toggled['is-catalog'],false);
 assert.equal(h.replaced.length,0);
 // «Фильмы»: the address turns the surface on, with the query of that address
 queued(h,200,page(['film:a']));
 h.location.href='https://iptv.example/films?q=abc';
 h.controller.syncFromLocation();await h.flush();
 assert.equal(h.calls.length,1);assert.equal(searchOf(h)[0].get('q'),'abc');
 assert.equal(h.scopes.hidden,true,'the programme-only people/plot scopes are hidden while searching the catalog');
 h.location.href='https://iptv.example/';
 h.controller.syncFromLocation();await h.flush();
 assert.equal(h.root.hidden,true);assert.equal(h.scopes.hidden,false);
 assert.equal(h.input.attrs.placeholder,'Найти фильм');
}

// 2.3 typing is debounced, a newer query supersedes an older one, and a late answer of the old query is dropped
{
 const h=harness({href:'https://iptv.example/films',query:''});
 queued(h,200,page(['film:browse1']));
 h.controller.bind();h.controller.start();await h.flush();
 assert.equal(searchOf(h)[0].get('sort'),'recent','an empty query is a browse of the whole catalog, recent changes first');
 assert.equal(searchOf(h)[0].get('q'),null);
 assert.equal(h.sort.options.find(o=>o.value==='relevance').disabled,true,'relevance is not offered without text');
 assert.equal(h.sort.value,'recent');
 h.controller.sync('ма');h.controller.sync('мат');h.controller.sync('матр');
 assert.equal(h.pendingTimers(),1,'one timer for a burst of keystrokes');
 assert.equal(h.calls.length,1,'nothing is requested while the owner is still typing');
 assert.match(h.status.textContent,/Ищу в каталоге/);
 const old={http:200,body:page(['film:old'])};
 h.queue.push({...old,immediate:false});
 h.fire();await h.flush();
 assert.equal(h.calls.length,2);assert.equal(searchOf(h)[1].get('q'),'матр');
 queued(h,200,page(['film:new']));
 h.controller.sync('матрица');h.fire();
 await h.flush();
 assert.equal(h.calls[1].aborted,true,'the superseded request is aborted');
 h.queue.length=0;
 assert.match(h.list.innerHTML,/film:new/);
 // the old answer arrives late and is ignored
 h.calls[1].release?.();await h.flush();
 assert.doesNotMatch(h.list.innerHTML,/film:old/,'a late answer of a superseded query is dropped');
 assert.equal(h.sort.options.find(o=>o.value==='relevance').disabled,false,'relevance is offered once there is text');
 // a query that did not change does nothing
 const before=h.calls.length;h.controller.sync('матрица');assert.equal(h.pendingTimers(),0);assert.equal(h.calls.length,before);
}

// 2.4 a spent work bound: empty pages with a cursor are continued sequentially at most three times, then an explicit button takes over
{
 const h=harness({href:'https://iptv.example/films?q=x',query:'x'});
 for(let i=1;i<=4;i++)queued(h,200,page([],{items:[],next:'cur'+i,workBound:true}));
 h.controller.bind();h.controller.start();await h.flush();
 assert.equal(h.calls.length,1+CS.AUTO_CONTINUE_MAX,'one request plus at most AUTO_CONTINUE_MAX sequential continuations');
 assert.deepEqual(searchOf(h).map(params=>params.get('cursor')),[null,'cur1','cur2','cur3'],'each continuation uses the cursor of the page before it');
 assert.equal(h.more.hidden,false);assert.equal(h.more.textContent,'Продолжить поиск');
 assert.match(h.status.textContent,/Страница пока пустая, поиск не закончен/);
 assert.equal(h.status.textContent.includes('Ничего не найдено'),false,'an empty page with a cursor is never "nothing found"');
 queued(h,200,page(['film:late']));
 h.more.fire('click');await h.flush();
 assert.equal(h.calls.length,5);assert.equal(searchOf(h)[4].get('cursor'),'cur4');
 assert.match(h.list.innerHTML,/film:late/);
 assert.equal(h.more.hidden,true,'no next: the traversal is exhausted');
 assert.deepEqual(h.focused,[0],'focus moves to the first new result after a continuation');
}

// 2.5 paging: more results merge by film.id and a Film that moved across the live cursor is not shown twice
{
 const h=harness({href:'https://iptv.example/films?q=x',query:'x'});
 queued(h,200,page(['film:a','film:b'],{next:'p2'}));
 h.controller.bind();h.controller.start();await h.flush();
 assert.equal(h.more.hidden,false);assert.equal(h.more.textContent,'Показать ещё');
 assert.match(h.status.textContent,/Есть ещё/);
 queued(h,200,page(['film:b','film:c']));
 h.more.fire('click');await h.flush();
 assert.equal((h.list.innerHTML.match(/<article class="movie-card catalog-card" data-film-id="film:b">/g)||[]).length,1);
 assert.equal(h.status.textContent,'Показано: 3 фильма.');
 assert.deepEqual(h.focused,[2],'the first genuinely new result gets focus');
 // a second click while nothing is left is a no-op
 h.more.fire('click');await h.flush();assert.equal(h.calls.length,2);
}

// 2.6 no request storm: a continuation while one is in flight does nothing
{
 const h=harness({href:'https://iptv.example/films?q=x',query:'x'});
 queued(h,200,page(['film:a'],{next:'p2'}));
 h.controller.bind();h.controller.start();await h.flush();
 h.queue.push({http:200,body:page(['film:b']),immediate:false});
 h.more.fire('click');await h.flush();
 h.controller.loadMore();h.controller.loadMore();h.more.fire('click');await h.flush();
 assert.equal(h.calls.length,2,'one request in flight at a time');
 assert.equal(h.root.attrs['aria-busy'],'true');
 h.queue[0]?.release?.();h.calls[1].release();await h.flush();
 assert.equal(h.root.attrs['aria-busy'],'false');
}

// 2.7 exact-id verdicts are their own typed lines and never "not found" for text
{
 const h=harness({href:'https://iptv.example/films?q=tmdb_999',query:'tmdb_999'});
 queued(h,200,page([],{items:[{kind:'identity',tier:0,requested:{form:'tmdb',input:'tmdb_999'},verdict:'absent',http:404,reason:'not_found'}]}));
 h.controller.bind();h.controller.start();await h.flush();
 assert.match(h.list.innerHTML,/data-verdict="absent"/);
 assert.match(h.list.innerHTML,/<code>tmdb_999<\/code>/);
 assert.doesNotMatch(h.status.textContent,/Ничего не найдено/,'the verdict line is the answer, not a text miss');
 const g=harness({href:'https://iptv.example/films?q=603',query:'603'});
 queued(g,200,page(['film:t1'],{items:[{kind:'identity',tier:0,requested:{form:'tmdb_bare',input:'tmdb_603'},verdict:'found',http:200,filmId:'film:m',redirectedFrom:null,film:filmItem('film:m')},filmItem('film:t1')]}));
 g.controller.bind();g.controller.start();await g.flush();
 assert.ok(g.list.innerHTML.indexOf('film:m')<g.list.innerHTML.indexOf('film:t1'),'the identity hit comes first');
 assert.match(g.list.innerHTML,/Найден по идентификатору tmdb_603/);
}

// 2.8 failures: typed, never an empty catalog, never retried by itself
{
 const h=harness({href:'https://iptv.example/films?q=x',query:'x'});
 queued(h,503,{contract:'film-search/1',error:{code:'unavailable',reason:'film_person_held'}});
 h.controller.bind();h.controller.start();await h.flush();
 assert.equal(h.calls.length,1,'no automatic retry');
 assert.equal(h.status.dataset.phase,'failed');
 assert.match(h.status.textContent,/Каталог сейчас недоступен\. Это не значит, что фильмов нет/);
 assert.equal(h.retry.hidden,false);assert.equal(h.list.innerHTML,'');
 queued(h,200,page(['film:a']));
 h.retry.fire('click');await h.flush();
 assert.equal(h.calls.length,2);assert.equal(h.status.dataset.phase,'ready');assert.equal(h.retry.hidden,true);
 // a network fault
 const g=harness({href:'https://iptv.example/films?q=x',query:'x'});
 g.controller.bind();g.controller.start();await g.flush();
 assert.equal(g.status.dataset.phase,'failed');assert.match(g.status.textContent,/Не удалось прочитать каталог/);assert.equal(g.calls.length,1);
 // a malformed body is a failure, not an empty page
 const m=harness({href:'https://iptv.example/films?q=x',query:'x'});
 queued(m,200,{items:[]});
 m.controller.bind();m.controller.start();await m.flush();
 assert.equal(m.status.dataset.phase,'failed','a body that is not film-search/1 is never an empty catalog');
 // an invalid request is the owner's to fix: no retry button
 const q=harness({href:'https://iptv.example/films?q=x',query:'x'});
 queued(q,400,{contract:'film-search/1',error:{code:'invalid_request',reason:'query_too_many_tokens'}});
 q.controller.bind();q.controller.start();await q.flush();
 assert.match(q.status.textContent,/больше 8 слов/);assert.equal(q.retry.hidden,true);
}

// 2.9 a moved authority restarts the list once, loudly; a second 409 is a failure, never a loop
{
 const h=harness({href:'https://iptv.example/films?q=x',query:'x'});
 queued(h,200,page(['film:a'],{next:'p2'}));
 h.controller.bind();h.controller.start();await h.flush();
 queued(h,409,{contract:'film-search/1',error:{code:'stale_cursor',reason:'authority_moved'}});
 queued(h,200,page(['film:z']));
 h.more.fire('click');await h.flush();
 assert.equal(h.calls.length,3);
 assert.equal(searchOf(h)[2].get('cursor'),null,'the restart is from the first page');
 assert.match(h.status.textContent,/Каталог обновился, загружаю список заново\./);
 assert.match(h.list.innerHTML,/film:z/);assert.doesNotMatch(h.list.innerHTML,/film:a/);
 const g=harness({href:'https://iptv.example/films?q=x',query:'x'});
 queued(g,409,{contract:'film-search/1',error:{code:'stale_cursor'}});queued(g,409,{contract:'film-search/1',error:{code:'stale_cursor'}});
 g.controller.bind();g.controller.start();await g.flush();
 assert.equal(g.calls.length,2,'one restart only');assert.equal(g.status.dataset.phase,'failed');
}

// 2.10 the order is the owner's choice and survives the URL
{
 const h=harness({href:'https://iptv.example/films?q=x',query:'x'});
 queued(h,200,page(['film:a']));
 h.controller.bind();h.controller.start();await h.flush();
 queued(h,200,page(['film:a']));
 h.sort.value='alphabetical';h.sort.fire('change',{target:h.sort});await h.flush();
 assert.equal(searchOf(h)[1].get('sort'),'alphabetical');
 assert.ok(h.replaced.at(-1).includes('csort=alphabetical'));
 // back/forward: the URL decides
 h.location.href='https://iptv.example/films?q=x&csort=alphabetical';
 h.controller.syncFromLocation();await h.flush();
 assert.equal(h.calls.length,2,'the same mode and order does not reload');
 h.location.href='https://iptv.example/films?q=x';
 queued(h,200,page(['film:c']));
 h.controller.syncFromLocation();await h.flush();
 assert.equal(h.calls.length,3);assert.equal(searchOf(h)[2].get('sort'),null,'relevance again');
 h.location.href='https://iptv.example/?q=x';
 h.controller.syncFromLocation();await h.flush();
 assert.equal(h.root.hidden,true,'Back to the programme closes the surface');
 queued(h,200,page(['film:d']));
 h.location.href='https://iptv.example/films?q=x';
 h.controller.syncFromLocation();await h.flush();
 assert.equal(h.root.hidden,false);assert.match(h.list.innerHTML,/film:d/,'Forward reopens it');
 assert.equal(h.replaced.some(url=>/[?&]catalog=1/.test(url)&&!url.includes('q=x')),false);
}

// 2.11 (review P1.1) request identity and cursor ownership are immutable across a query change: nothing of the old chain is painted, continued or offered
{
 const empty=cursor=>page([],{next:cursor});
 // an old EMPTY page with a cursor lands inside the debounce window: it is dropped and the old cursor is never sent with the new query
 {
  const h=harness({href:'https://iptv.example/films?q=old',query:'old'});
  h.queue.push({http:200,body:empty('old-cursor'),immediate:false});
  h.controller.bind();h.controller.start();await h.flush();
  assert.equal(h.calls.length,1);
  h.controller.sync('new');                      // the debounce has NOT fired yet
  assert.equal(h.calls[0].aborted,true,'the old chain is aborted the moment the query changes');
  h.calls[0].release();await h.flush();           // the old empty page arrives in the window
  assert.equal(h.calls.length,1,'the old chain does not continue with its cursor');
  assert.doesNotMatch(h.list.innerHTML,/old/);
  assert.equal(h.more.hidden,true,'no More for the old query while the new one is pending');
  queued(h,200,page(['film:new']));
  h.fire();await h.flush();
  assert.equal(h.calls.length,2);
  assert.equal(searchOf(h)[1].get('q'),'new');assert.equal(searchOf(h)[1].get('cursor'),null,'the new query starts from no cursor');
 }
 // an old NON-EMPTY page in the window is not appended
 {
  const h=harness({href:'https://iptv.example/films?q=old',query:'old'});
  h.queue.push({http:200,body:page(['film:old1']),immediate:false});
  h.controller.bind();h.controller.start();await h.flush();
  h.controller.sync('new');h.calls[0].release();await h.flush();
  assert.doesNotMatch(h.list.innerHTML,/film:old1/,'an old answer is never painted after the query changed');
 }
 // More and Retry of the previous query are dead while the new query is pending
 {
  const h=harness({href:'https://iptv.example/films?q=old',query:'old'});
  queued(h,200,page(['film:o1'],{next:'c1'}));
  h.controller.bind();h.controller.start();await h.flush();
  assert.equal(h.more.hidden,false);
  h.controller.sync('new');
  assert.equal(h.more.hidden,true);
  h.more.fire('click');h.retry.fire('click');await h.flush();
  assert.equal(h.calls.length,1,'a click on the old More or Retry sends nothing');
 }
 // More pending, then the query changes: the late old completion (ok, stale and failed) changes nothing
 for(const late of [{http:200,body:page(['film:late'],{next:'x'})},{http:409,body:{contract:'film-search/1',error:{code:'stale_cursor'}}},{http:503,body:{contract:'film-search/1',error:{code:'unavailable'}}}]){
  const h=harness({href:'https://iptv.example/films?q=old',query:'old'});
  queued(h,200,page(['film:o1'],{next:'c1'}));
  h.controller.bind();h.controller.start();await h.flush();
  h.queue.push({...late,immediate:false});
  h.more.fire('click');await h.flush();
  assert.equal(h.calls.length,2);
  h.controller.sync('new');
  h.calls[1].release();await h.flush();
  assert.equal(h.calls.length,2,'a late '+late.http+' of the old query starts nothing (no restart, no failure)');
  assert.notEqual(h.status.dataset.phase,'failed');
  assert.doesNotMatch(h.list.innerHTML,/film:late/,'the late answer is never painted');
 }
 // a sort change is a new request identity too
 {
  const h=harness({href:'https://iptv.example/films?q=old',query:'old'});
  h.queue.push({http:200,body:empty('c'),immediate:false});
  h.controller.bind();h.controller.start();await h.flush();
  queued(h,200,page(['film:s']));
  h.controller.setSort('alphabetical');await h.flush();
  h.calls[0].release();await h.flush();
  assert.equal(h.calls.length,2,'the old order chain is not continued');
  assert.equal(searchOf(h)[1].get('sort'),'alphabetical');assert.equal(searchOf(h)[1].get('cursor'),null);
 }
 // the stale restart is bound per user action: empty-then-stale-then-empty-then-stale ends in a failure, not another restart
 {
  const h=harness({href:'https://iptv.example/films?q=x',query:'x'});
  const stale={contract:'film-search/1',error:{code:'stale_cursor'}};
  queued(h,200,empty('a'));queued(h,409,stale);      // first chain: empty page, then stale on its continuation
  queued(h,200,empty('b'));queued(h,409,stale);      // the one restart: empty page, then stale again
  queued(h,200,page(['film:never']));
  h.controller.bind();h.controller.start();await h.flush();
  assert.equal(h.calls.length,4,'one restart per user action, however many empty pages came before it');
  assert.equal(h.status.dataset.phase,'failed');
  assert.doesNotMatch(h.list.innerHTML,/film:never/);
 }
}

// 2.12 (review P1.2a) the URL and the return target follow the displayed query even when the programme never became ready
{
 const h=harness({href:'https://iptv.example/films?q=old&csort=alphabetical',query:'old'});
 queued(h,200,page(['film:a']));
 h.controller.bind();h.controller.start();await h.flush();
 h.controller.sync('новый запрос',{write:true});
 const url=new URL(h.location.href);
 assert.equal(url.searchParams.get('q'),'новый запрос','q in the URL is the displayed query at once (no programme writer involved)');
 assert.equal(url.pathname,'/films');assert.equal(url.searchParams.get('csort'),'alphabetical','the order is kept');
 assert.deepEqual([...url.searchParams.keys()].sort(),['csort','q'],'only the catalog parameters and q: no programme filter is serialized');
 h.controller.sync('',{write:true});
 assert.equal(new URL(h.location.href).searchParams.has('q'),false,'an emptied query leaves the URL');
}
// the presentation rules apply to the home screen only: the Film and Events screens keep the established live sidebar
for(const rule of css.match(/[^{}]*\.workspace\.is-catalog[^{]*\{/g)||[])assert.match(rule,/html:not\(\.film-screen\):not\(\.events-screen\)/,'catalog presentation is scoped to the home screen: '+rule.trim());

// ---- 3. app.js with the controller wired in -------------------------------------------------------------------------------------
{
 const AVAILABILITY_LIB=scopedAvailability('src/domain/film-availability.js','FilmAvailability')+'\n'+scopedAvailability('src/domain/film-search.js','FilmSearch')+'\n';
 {
  const ctx=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,JSON,Promise,AbortController,window:{location:{href:'https://iptv.example/'},history:{replaceState(){},pushState(){}},addEventListener(){}},document:{documentElement:{classList:{toggle(){},add(){},remove(){}}},querySelector:()=>null,querySelectorAll:()=>[],addEventListener(){}},sessionStorage:{getItem:()=>null,setItem(){}},localStorage:{getItem:()=>null,setItem(){}},setTimeout:()=>0,clearTimeout(){},fetch:()=>Promise.resolve({ok:false,status:500,json:async()=>({}),headers:{get(){return null;}}})});
  vm.runInContext(AVAILABILITY_LIB+fs.readFileSync('public/return-home.js','utf8')+app.replace(/init\(\);\s*$/,''),ctx);
  vm.runInContext('initCatalogSearch()',ctx);
  assert.equal(vm.runInContext('catalogSearch',ctx),null,'a missing CatalogSearch script creates no controller');
 }
 {
  const nodes=new Map(),stack=[];let index=-1;const fetches=[],timers=[];
  const element=selector=>({selector,innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,open:false,dataset:{},style:{},attrs:{},listeners:{},
   classList:{toggle(){},add(){},remove(){},contains(){return false;}},
   setAttribute(key,value){this.attrs[key]=String(value);},getAttribute(key){return Object.hasOwn(this.attrs,key)?this.attrs[key]:null;},removeAttribute(key){delete this.attrs[key];},
   addEventListener(type,fn){(this.listeners[type]||=[]).push(fn);},focus(){},scrollIntoView(){},closest(){return null;},contains(){return false;},querySelector(){return null;},querySelectorAll(){return [];}});
  const query=selector=>{if(!nodes.has(selector))nodes.set(selector,element(selector));return nodes.get(selector);};
  const root=query('#catalog-search');root.hidden=true;
  for(const selector of ['[data-catalog-list]','[data-catalog-status]','[data-catalog-more]','[data-catalog-retry]','[data-catalog-sort]'])query('#catalog-search '+selector);
  const parts={'[data-catalog-list]':query('#catalog-search [data-catalog-list]'),'[data-catalog-status]':query('#catalog-search [data-catalog-status]'),'[data-catalog-more]':query('#catalog-search [data-catalog-more]'),'[data-catalog-retry]':query('#catalog-search [data-catalog-retry]'),'[data-catalog-sort]':query('#catalog-search [data-catalog-sort]')};
  root.querySelector=selector=>parts[selector]||null;
  parts['[data-catalog-sort]'].options=[{value:'relevance'},{value:'alphabetical'}];
  const window={
   scrollY:0,scrollTo(){},addEventListener(){},location:{href:'https://iptv.example/'},
   history:{
    get state(){return index>=0?stack[index].state:null;},
    pushState(state,_title,url){stack.splice(index+1);stack.push({href:new URL(url,window.location.href).href,state});index++;window.location.href=stack[index].href;},
    replaceState(state,_title,url){const href=new URL(url,window.location.href).href;if(index<0){stack.push({href,state});index=0;}else stack[index]={href,state};window.location.href=href;},
    back(){if(index<=0)return;index--;window.location.href=stack[index].href;run('onHistoryNavigation()');},
    forward(){if(index>=stack.length-1)return;index++;window.location.href=stack[index].href;run('onHistoryNavigation()');},
   },
  };
  const document={documentElement:{classList:{toggle(){},add(){},remove(){}}},activeElement:null,
   querySelector:query,querySelectorAll(){return [];},addEventListener(){}};
  const answers=[];
  const ctx=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,JSON,Promise,AbortController,window,document,
   sessionStorage:{getItem:()=>null,setItem(){}},localStorage:{getItem:()=>null,setItem(){}},
   setTimeout:(fn,ms)=>{const entry={fn,ms};timers.push(entry);return timers.length;},clearTimeout:id=>{if(timers[id-1])timers[id-1].fn=null;},
   fetch(url,options){
    const text=String(url);fetches.push(text);
    if(text.startsWith('/api/catalog/search'))return Promise.resolve({status:200,ok:true,json:async()=>answers.shift()||page([])});
    if(text.includes('/api/catalog/film-id/'))return Promise.resolve({status:503,ok:false,json:async()=>({contract:'film-detail/1',verdict:'unavailable'}),headers:{get(){return null;}}});
    return Promise.resolve({ok:false,status:500,json:async()=>({}),headers:{get(){return null;}}});
   }});
  vm.runInContext(AVAILABILITY_LIB+fs.readFileSync('public/return-home.js','utf8')+moduleSource+'\n'+app.replace(/init\(\);\s*$/,''),ctx);
  const run=code=>vm.runInContext(code,ctx);
  const films=`[{id:'lid1',title:'Жара',original:'Heat',year:1995,runtime:170,genres:['Драма'],directors:[],actors:[],shows:[],synopsis:''}]`;
  run(`films=${films};report={people:{directors:[],actors:[]},updatedAt:'2026-10-24T12:00:00Z',window:{from:${Date.parse('2026-10-21T12:00:00Z')},to:${Date.parse('2026-10-25T12:00:00Z')}}};enrichment={films:{}};urlReady=true`);
  run('bindControls();initCatalogSearch()');
  // programme first: a normal render asks nothing of the catalog
  run('state.query="жара";render()');
  assert.equal(fetches.filter(url=>url.startsWith('/api/catalog/search')).length,0,'the programme asks nothing of the catalog');
  assert.match(query('#movies').innerHTML,/Жара/,'the programme grid renders as before');
  // «Фильмы»
  answers.push(page(['film:aaa','film:bbb']));
  run('openFilmsScreen()');
  await tick();await tick();
  assert.equal(new URL(window.location.href).pathname,'/films');
  assert.equal(root.hidden,false);
  assert.match(parts['[data-catalog-list]'].innerHTML,/data-film-id="film:aaa"/);
  // typing feeds the catalog through the same input, debounced
  const typing=query('#search');
  run('bindControls()');
  const searchCallsBefore=fetches.filter(url=>url.startsWith('/api/catalog/search')).length;
  answers.push(page(['film:ccc']));
  for(const fn of (typing.listeners.input||[]))fn({target:{value:'жара 1995'}});
  const debounce=timers.filter(entry=>entry.fn&&entry.ms===300);
  assert.ok(debounce.length>=1,'the search is debounced');
  debounce.at(-1).fn();await tick();await tick();
  assert.equal(fetches.filter(url=>url.startsWith('/api/catalog/search')).length,searchCallsBefore+1);
  assert.match(parts['[data-catalog-list]'].innerHTML,/film:ccc/);
  // a card opens the canonical permalink and the return target restores the catalog view
  const here=window.location.href;
  run(`onMovieClick({target:{closest(selector){return selector==='article.movie-card'?{dataset:{filmId:'film:ccc'}}:null;}},preventDefault(){},stopPropagation(){}})`);
  await tick();await tick();
  const opened=new URL(window.location.href);
  assert.equal(opened.pathname,'/film/ccc','the card opens /film/<film.id>');
  const target=new URL(opened.searchParams.get('return')||'/','https://iptv.example');
  assert.equal(target.pathname,'/','the return target is the programme');
  assert.equal(target.searchParams.has('catalog'),false);
  window.history.back();
  assert.equal(window.location.href,here);
  assert.equal(root.hidden,false,'Back restores the catalog view');
  // ---- review P1.2b: a catalog query update never rewrites a Film route or an incoming history entry ------------------------------------------
  const model=()=>JSON.parse(JSON.stringify(run('({on:catalogSearch.model.on,sort:catalogSearch.model.sort,query:catalogSearch.model.query})')));
  for(const entry of timers)entry.fn=null;   // timers of the earlier cases were fired by hand and are spent
  const fireTimers=()=>{for(const entry of timers){if(entry.fn){const fn=entry.fn;entry.fn=null;fn();}}};
  const searches=()=>fetches.filter(url=>url.startsWith('/api/catalog/search')).length;
  const clickCard=id=>run(`onMovieClick({target:{closest(selector){return selector==='article.movie-card'?{dataset:{filmId:${JSON.stringify(id)}}}:null;}},preventDefault(){},stopPropagation(){}})`);
  // (1) open a Film from a catalog with a nonempty q, then the live sidebar Reset
  assert.equal(model().on,true);assert.equal(model().query,'жара 1995');
  clickCard('film:r1');await tick();await tick();
  const film=()=>new URL(window.location.href);
  assert.equal(film().pathname,'/film/r1');
  const askedBefore=searches();
  run('reset()');await tick();await tick();
  fireTimers();await tick();await tick();
  assert.equal(film().pathname,'/film/r1','the Film route is untouched by the Reset');
  assert.equal(film().searchParams.has('catalog'),false,'no catalog parameter is ever added to a Film route');
  assert.equal(film().searchParams.has('csort'),false);
  assert.equal(film().searchParams.has('q'),false);
  assert.equal(searches(),askedBefore,'no invisible search runs behind the Film screen');
  const nested=new URL(film().searchParams.get('return')||'/','https://iptv.example');
  assert.equal(nested.searchParams.has('catalog'),false);
  assert.equal(nested.searchParams.has('q'),false,'the nested return target follows the Reset');
  // reload of that Film URL starts in the programme, not in a polluted catalog mode
  assert.equal(CS.readHref(film().href).on,false);
  // return: the catalog comes back with the query of the /films entry, in step with the input
  answers.push(page(['film:r2']));
  window.history.back();await tick();await tick();
  fireTimers();await tick();await tick();
  assert.equal(model().on,true);assert.equal(model().query,run('state.query'),'catalog and programme agree on the query after the return');
  // (2) incoming history entries with a different q AND a different mode/order are restored atomically and never written over
  const push=url=>{window.history.pushState({},'',url);};
  const incoming=[['/films?csort=alphabetical&q=%D0%B0','catalog, other q, alphabetical',{on:true,sort:'alphabetical',query:'а'}],['/?q=%D0%B1','programme target with another q',{on:false,query:'б'}],['/films?q=%D0%B2','catalog again, relevance',{on:true,sort:'relevance',query:'в'}]];
  for(const [url] of incoming)push(url);
  for(let i=incoming.length-2;i>=0;i--){
   for(let j=0;j<3;j++)answers.push(page(['film:h'+i+j]));
   const before=window.history.length;
   window.history.back();await tick();await tick();
   fireTimers();await tick();await tick();
   const [url,label,expected]=incoming[i];
   assert.equal(new URL(window.location.href).pathname+new URL(window.location.href).search,url,label+': the incoming entry is not written over');
   const now=model();
   assert.equal(now.on,expected.on,label+': mode');
   if(expected.on){assert.equal(now.sort,expected.sort,label+': order');assert.equal(now.query,expected.query,label+': query');}
  }
  // forward restores the same way
  window.history.forward();await tick();await tick();
  fireTimers();await tick();await tick();
  assert.equal(new URL(window.location.href).search,'?q=%D0%B1','forward keeps the incoming programme target');assert.equal(model().on,false);
  // (3) cold Programme (never ready): Back and forward still restore mode, order and query from the URL alone
  run('urlReady=false');
  window.history.forward();await tick();await tick();
  fireTimers();await tick();await tick();
  assert.equal(new URL(window.location.href).pathname+new URL(window.location.href).search,'/films?q=%D0%B2');
  assert.deepEqual([model().on,model().sort,model().query],[true,'relevance','в'],'cold programme: restored from the URL alone');
  window.history.back();await tick();await tick();
  assert.equal(new URL(window.location.href).search,'?q=%D0%B1','cold programme: Back is not written over');
  assert.equal(model().on,false);
 }
}
// AIR-1035: an old home link to the catalog mode is moved to /films in the same history entry, on load and on Back.
{
 const h=[];
 const window={location:{href:'https://iptv.example/?catalog=1&q=a&csort=alphabetical&period=soon'},history:{state:'s',replaceState(state,_t,url){h.push([state,url]);window.location.href=new URL(url,window.location.href).href;},pushState(){}},addEventListener(){}};
 const ctx=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,JSON,Promise,AbortController,window,document:{documentElement:{classList:{toggle(){},add(){},remove(){}}},querySelector:()=>null,querySelectorAll:()=>[],addEventListener(){}},sessionStorage:{getItem:()=>null,setItem(){}},localStorage:{getItem:()=>null,setItem(){}},setTimeout:()=>0,clearTimeout(){}});
 vm.runInContext(scopedAvailability('src/domain/film-availability.js','FilmAvailability')+'\n'+scopedAvailability('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+moduleSource+'\n'+app.replace(/init\(\);\s*$/,''),ctx);
 vm.runInContext('redirectCatalogLink();redirectCatalogLink()',ctx);
 assert.deepEqual(h,[['s','/films?q=a&csort=alphabetical&return=%2F%3Fperiod%3Dsoon']],'one replace, the entry state kept');
 assert.match(app,/async function init\(\)\{\n redirectCatalogLink\(\);/);
 assert.match(app,/function onHistoryNavigation\(\)\{\n redirectCatalogLink\(\);/);
}
// The next pages load by scrolling (the Events loader): one request at a time, a bounded run, never a retry of a failure, nothing while the surface is closed.
{
 const seen=new Set();let report=null;
 const eye={sentinel:{},loading:{hidden:true},Observer:function(callback){report=callback;return {observe:n=>seen.add(n),unobserve:n=>seen.delete(n),disconnect(){seen.clear();}};}};
 const h=harness({href:'https://iptv.example/films',query:'',eye});
 const end=async()=>{if(seen.size)report([{isIntersecting:true}]);await h.flush();};
 queued(h,200,page(['film:0'],{next:'c0'}));
 h.controller.bind();h.controller.start();await h.flush();
 assert.ok(seen.has(eye.sentinel)&&h.more.hidden,'armed, no button');
 for(let i=1;i<=Tail.AUTO_PAGES;i++){queued(h,200,page(['film:'+i],{next:'c'+i}));await end();}
 assert.equal(h.calls.length,1+Tail.AUTO_PAGES);
 assert.ok(!seen.size&&!h.more.hidden,'after the run the button returns, so the footer can be reached');
 assert.equal(h.focused.length,0,'a scrolled page never takes the focus');
 queued(h,200,page(['film:x'],{next:'cx'}));h.more.fire('click');await h.flush();
 assert.ok(seen.size,'a press starts a new run');
 queued(h,503,{contract:'film-search/1',error:{code:'unavailable'}});await end();
 const calls=h.calls.length;
 assert.ok(!seen.size&&!h.retry.hidden);await end();assert.equal(h.calls.length,calls,'a failure is never repeated by scrolling');
 queued(h,200,page(['film:y'],{next:'cy'}));h.retry.fire('click');await h.flush();
 queued(h,409,{contract:'film-search/1',error:{code:'stale_cursor'}});queued(h,200,page(['film:0'],{next:'c0'}));await end();
 assert.ok(!seen.size&&!h.more.hidden,'a restarted list waits for the button');
 queued(h,200,page(['film:z'],{next:'cz'}));h.more.fire('click');await h.flush();
 h.controller.setMode(false);
 assert.equal(seen.size,0,'a closed surface asks for nothing');
}
// ---- card facts (AIR-1035): the list is shown first, the facts fill the cards, an unread answer says so ----------------------------
{
 const CARD=new Function('PersonCard','ReturnHome',fs.readFileSync('public/person-page.js','utf8')+'\n'+moduleSource+'\nreturn {page:PersonPage,search:CatalogSearch};')({escape:value=>String(value)},{filmPath:id=>'/film/'+id.slice(5)});
 const facts={filmId:'film:a',directors:['Режиссёр'],genres:['Drama'],letterboxdLid:null,tmdbId:null,watched:{mark:'watched',coverage:'complete'},rating:{state:'rated',value:4.5},
  prediction:{state:'current',predictedRating:3.9,probability4Plus:0.46,confidence:'high'},watchlist:true,programme:'archive'};
 const html=CARD.search.cardHTML({type:'film',key:'film:a',how:'',item:filmItem('film:a'),facts});
 for(const part of ['is-watched has-badge','4,5','★★★★½','Реж. Режиссёр · drama','В архиве','>Watchlist<','Прогноз 3,9 · 46% на 4.0+','Film film:a · 2001'])assert.ok(html.includes(part),part);
 const unrated=CARD.search.cardHTML({type:'film',key:'film:a',how:'',item:filmItem('film:a'),facts:{...facts,rating:{state:'none',value:null}}});
 assert.match(unrated,/без оценки/);
 const h=harness();h.cards.http=200;h.cards.body={contract:'film-cards/1',verdict:'found',films:[facts],programme:{state:'incomplete'}};
 queued(h,200,page(['film:a','film:b']));h.controller.setMode(true,{query:''});await h.flush();await h.flush();
 assert.equal(h.calls.length,1);assert.deepEqual(h.cardCalls.map(url=>new URL(url,'https://x').searchParams.getAll('id')),[['film:a','film:b']],'one read per page, keyed by its ids');
 assert.equal((h.list.innerHTML.match(/class="catalog-item"/g)||[]).length,2,'a Film the facts read did not answer stays in the list');
 const down=harness();queued(down,200,page(['film:a']));down.controller.setMode(true,{query:''});await down.flush();await down.flush();
 assert.match(down.list.innerHTML,/data-film-id="film:a"/,'a failed facts read does not break the list');
 assert.equal(down.cardCalls.length,1,'and is not retried by itself');
}
// ---- AIR-1052 (ADR 0285): the «Особо жду» filter of this list ----------------------------------------------------------------------
{
 assert.equal(CS.readHref('https://iptv.example/films?canticipated=1').filters.anticipated,'1');
 assert.equal(CS.locationFor('/films?return=%2F',{sort:'alphabetical',filters:{anticipated:'1'}}),'/films?return=%2F&csort=alphabetical&canticipated=1');
 assert.equal(CS.locationFor('/films?canticipated=1',{sort:'relevance',filters:{}}),'/films');
 assert.equal(CS.requestPath({query:'',filters:{anticipated:'1'}}),'/api/catalog/search?sort=recent&anticipated=true&limit=25');
 // the «Списки» option writes the address, restarts the list and keeps the filter on the continuation
 const h=harness();h.controller.bind();
 queued(h,200,page(['film:a']));h.controller.start();await h.flush();
 queued(h,200,page(['film:b'],{next:'c1'}));h.controller.setFilters({anticipated:'1'});await h.flush();
 assert.equal(h.location.href,'https://iptv.example/films?canticipated=1');
 assert.doesNotMatch(h.list.innerHTML,/film:a"/);
 queued(h,200,page(['film:c']));h.more.fire('click');await h.flush();
 assert.deepEqual(searchOf(h).map(params=>params.get('anticipated')),[null,'true','true']);
 // Back and reload restore the filter from the address
 queued(h,200,page(['film:a']));h.location.href='https://iptv.example/films';h.controller.syncFromLocation();await h.flush();
 assert.equal(searchOf(h).at(-1).get('anticipated'),null);
 const deep=harness({href:'https://iptv.example/films?canticipated=1'});
 queued(deep,200,page([]));deep.controller.start();await deep.flush();
 assert.equal(searchOf(deep)[0].get('anticipated'),'true');
 assert.equal(deep.status.textContent,'Пока ни одного фильма «Особо жду».');assert.equal(deep.replaced.length,0);
 const named=harness({href:'https://iptv.example/films?q=zz&canticipated=1',query:'zz'});
 queued(named,200,page([]));named.controller.start();await named.flush();
 assert.equal(named.status.textContent,'Среди «Особо жду» ничего не найдено.');
 // a refused facet is unavailable, not an empty list, and retry asks again
 const refused=harness({href:'https://iptv.example/films?canticipated=1'});
 queued(refused,200,page([],{unavailable:[{kind:'filter',facet:'anticipated',capability:'unavailable',reason:'anticipation_unavailable'}]}));
 refused.controller.bind();refused.controller.start();await refused.flush();
 assert.equal(refused.status.textContent,'Не удалось прочитать список «Особо жду». Это не значит, что он пуст.');
 assert.equal(refused.status.dataset.phase,'failed');assert.equal(refused.retry.hidden,false);assert.equal(refused.calls.length,1);
 queued(refused,200,page(['film:a']));refused.retry.fire('click');await refused.flush();
 assert.match(refused.list.innerHTML,/film:a/);
}
// a refusal on a continuation page keeps the rows already shown, says so and retries from the same cursor
{
 const h=harness({href:'https://iptv.example/films?canticipated=1'});
 queued(h,200,page(['film:a'],{next:'c1'}));h.controller.bind();h.controller.start();await h.flush();
 queued(h,200,page([],{unavailable:[{kind:'filter',facet:'anticipated',capability:'unavailable'}]}));h.more.fire('click');await h.flush();
 assert.match(h.list.innerHTML,/film:a/);
 assert.equal(h.status.dataset.phase,'failed');assert.equal(h.status.textContent,'Не удалось прочитать список «Особо жду». Это не значит, что он пуст.');
 assert.equal(h.retry.hidden,false);assert.equal(h.more.hidden,true);
 queued(h,200,page(['film:b']));h.retry.fire('click');await h.flush();
 assert.equal(searchOf(h).at(-1).get('cursor'),'c1');assert.match(h.list.innerHTML,/film:a[\s\S]*film:b/);
}
// AIR-1035: Watchlist, genre and year filters are the reader's own parameters, kept in the address and restored from it.
{
 const filters={watchlist:'1',anticipated:'',started:'',archive:'',soon:'',rare:'',genre:'Драма',country:'',yearFrom:'1990',yearTo:'1999',seen:'',rate:''};
 assert.match(CS.requestPath({query:'',sort:'alphabetical',filters:{rate:'3'}}),/rating_min=3&rating_max=3\.5/);
 assert.match(CS.requestPath({query:'',sort:'alphabetical',filters:{rate:'none',seen:'yes'}}),/watched=true&rated=false/);
 assert.equal(CS.readHref('https://iptv.example/films?cseen=no&crate=junk').filters.seen,'no');
 assert.equal(CS.requestPath({query:'',sort:'alphabetical',filters}),'/api/catalog/search?sort=alphabetical&watchlist=1&genre=%D0%94%D1%80%D0%B0%D0%BC%D0%B0&year_min=1990&year_max=1999&limit=25');
 const address=CS.locationFor('/films',{sort:'relevance',filters});
 assert.deepEqual(plain(CS.readHref('https://iptv.example'+address).filters),filters,'Back and reload restore the filters');
 assert.equal(CS.readHref('https://iptv.example/films?cgenre=junk&cyfrom=19').filters,undefined,'a value the panel cannot show is no filter');
 assert.equal(CS.locationFor(address,{sort:'relevance',filters:{}}),'/films');
 assert.match(CS.statusText({phase:'ready',films:0,verdicts:false,hasNext:false,browse:true,filtered:true}),/По этим фильтрам/);
 const h=harness({href:'https://iptv.example/films?cwatch=1',query:''});
 queued(h,200,page(['film:a']));queued(h,200,page(['film:b']));
 h.controller.bind();h.controller.start();await h.flush();
 assert.equal(searchOf(h)[0].get('watchlist'),'1');
 h.controller.setFilters({genre:'Драма'});await h.flush();
 assert.deepEqual([searchOf(h)[1].get('genre'),searchOf(h)[1].get('watchlist'),searchOf(h)[1].get('cursor')],['Драма','1',null],'a changed filter starts the list over');
 assert.ok(h.replaced.at(-1).includes('cwatch=1'));
}
// AIR-1035: «Списки» holds the three owner lists; a year preset fills the two inputs, which stay editable.
{
 assert.equal(CS.requestPath({query:'',filters:{watchlist:'1',anticipated:'1',started:'1'}}),'/api/catalog/search?sort=recent&watchlist=1&anticipated=true&started=true&limit=25');
 assert.equal(CS.locationFor('/films',{sort:'relevance',filters:{started:'1'}}),'/films?cstarted=1');
 assert.equal(CS.readHref('https://iptv.example/films?cstarted=1').filters.started,'1');
 const html=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
 const presets=/data-catalog-year-presets>(.*?)<\/div>/s.exec(html)[1];
 const home=/<div class="year-presets" role="group" aria-label="Быстрый выбор годов">(.*?)<\/div>/s.exec(html)[1];
 const labels=list=>[...list.matchAll(/>([^<]+)<\/button>/g)].map(match=>match[1]);
 assert.deepEqual(labels(presets),labels(home),'the home presets');
 assert.match(presets,/data-from="" data-to="" aria-pressed="true">Любой/,'the broad default is no year filter');
 assert.match(presets,/data-from="1990" data-to="1999"/);
 assert.match(presets,/data-from="2020" data-to="" /,'an open end stays open');
}
// AIR-1035: «Есть в архиве» is its own switch; an incomplete programme is said, a refused one is not an empty archive.
{
 assert.equal(CS.requestPath({query:'',filters:{archive:'1'}}),'/api/catalog/search?sort=recent&archive=true&limit=25');
 assert.equal(CS.readHref('https://iptv.example/films?carchive=1').filters.archive,'1');
 const h=harness({href:'https://iptv.example/films?carchive=1'});
 queued(h,200,page(['film:a'],{programme:{state:'incomplete'}}));h.controller.start();await h.flush();
 assert.match(h.list.innerHTML,/film:a/);assert.equal(h.controller.model.incomplete,true);
 const down=harness({href:'https://iptv.example/films?carchive=1'});
 queued(down,200,page([],{unavailable:[{kind:'filter',facet:'archive',capability:'unavailable'}]}));down.controller.start();await down.flush();
 assert.equal(down.status.textContent,'Не удалось прочитать программу. Это не значит, что в архиве ничего нет.');
}
// AIR-856: «Скоро» and the «Сначала доступные» order; a partial window is said, never «недоступно».
{
 assert.equal(CS.requestPath({query:'',filters:{soon:'1'}}),'/api/catalog/search?sort=recent&soon=true&limit=25');
 assert.equal(CS.requestPath({query:'',sort:'availability'}),'/api/catalog/search?sort=availability&limit=25');
 assert.equal(CS.requestPath({query:'x',sort:'availability'}),'/api/catalog/search?q=x&sort=availability&limit=25');
 assert.equal(CS.locationFor('/films',{sort:'availability',filters:{soon:'1'}}),'/films?csort=availability&csoon=1');
 assert.deepEqual(plain(CS.readHref('https://iptv.example/films?csort=availability&csoon=1')),{on:true,sort:'availability',filters:{watchlist:'',anticipated:'',started:'',archive:'',soon:'1',rare:'',genre:'',country:'',yearFrom:'',yearTo:'',seen:'',rate:''}});
 const unknown={coverage:{status:'incomplete',reasons:['unbound_rows']},state:'unavailable'};
 const film=id=>({filmId:id,title:{value:'Название '+id},titleState:'resolved',availability:unknown});
 const answer=(items,extra={})=>({contract:'film-search/1',items,work:{availability:{status:'partial'}},...extra});
 const h=harness({href:'https://iptv.example/films?csort=availability'});
 queued(h,200,answer([film('film:a')]));h.controller.start();await h.flush();
 assert.equal(searchOf(h)[0].get('sort'),'availability');
 assert.equal(h.controller.model.incomplete,true);
 assert.match(h.list.innerHTML,/Программа: нет данных/);assert.doesNotMatch(h.list.innerHTML,/Недоступно/);
 const empty=harness({href:'https://iptv.example/films?csoon=1'});
 queued(empty,200,answer([]));empty.controller.start();await empty.flush();
 assert.equal(empty.status.textContent,'Ничего не найдено в прочитанной части программы. Данные неполные: это не значит, что таких фильмов нет.');
 const refused=harness({href:'https://iptv.example/films?csoon=1'});
 queued(refused,200,page([],{unavailable:[{kind:'filter',facet:'availability',capability:'unavailable',reason:'window_truncated'}]}));refused.controller.start();await refused.flush();
 assert.match(refused.status.textContent,/^Не удалось прочитать программу\./);
}
console.log('Catalog search UI: request/location/presentation contract, sequential continuation, typed failures, escaping, permalink and return flow passed');
