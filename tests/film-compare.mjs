import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {sectionsOf} from './support/film-page-sections-fixture.mjs';

const source=scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/catalog-search.js','utf8')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,'');
const listeners=new Map();
const failing=new Set();
// The whole catalog: only `heat-1995` is in the loaded programme.
const catalog=[
 {id:'heat-1995',title:'Жара',original:'Heat',year:1995},
 {id:'twin-a',title:'Жара',original:'Heat A',year:1995},
 {id:'twin-b',title:'Жара',original:'Heat B',year:2013},
 {id:'other-1',title:'Другой',original:'Other',year:2001},
 {id:'fourth',title:'Четвёртый',original:'Fourth',year:2002},
];
const facts={
 'heat-1995':{fingerprint:{plotMechanics:['heist'],moodIds:['tense'],execution:{pace:'fast'}}},
 'twin-a':{fingerprint:{plotMechanics:['mystery'],moodIds:[],execution:{pace:'fast'}}},
 'twin-b':{fingerprint:{plotMechanics:['mystery'],moodIds:[],execution:{pace:'slow',stakes:'medium'}}},
 'other-1':{fingerprint:{plotMechanics:['heist'],moodIds:['tense'],execution:{pace:'fast'}},prediction:{predictedRating:3.5,probability4Plus:0.41}},
};
let searchMode='ok',endless=false;
const held=[];
function searchAnswer(query){
 const answer=(status,body)=>({ok:status===200,status,json:async()=>body,headers:{get(){return null;}}});
 if(searchMode==='fail')return Promise.resolve(answer(503,{error:{code:'unavailable'}}));
 if(query==='страницы'){
  const cursor=Number(new URL(fetches.at(-1).url,'https://iptv.example').searchParams.get('cursor')||0);
  // Nothing to offer at first: an empty page, then the page's own film, then a film.
  const pages=[[],[catalog[0]],[catalog[4]]],page=cursor<pages.length?pages[cursor]:[];
  return Promise.resolve(answer(200,{contract:'film-search/1',items:page.map(film=>({filmId:'film:'+film.id,title:{value:film.title},year:film.year})),next:cursor<2||endless?String(cursor+1):null}));
 }
 const items=query==='всё'?catalog:catalog.filter(film=>[film.title,film.original].some(name=>name.toLowerCase().includes(query.toLowerCase())));
 const done=answer(200,{contract:'film-search/1',items:items.map(film=>({filmId:'film:'+film.id,title:{value:film.title},originalTitle:film.original,year:film.year})),next:null});
 if(searchMode==='hold')return new Promise(resolve=>held.push(()=>resolve(done)));
 return Promise.resolve(done);
}
const nodes=new Map();
const options=new Map();
const scrolled=[];
const fetches=[];
const pushed=[];
function listen(node,type,fn){const list=listeners.get(node)||[];list.push({type,fn});listeners.set(node,list);}
function fire(node,type,extra={}){for(const item of listeners.get(node)||[])if(item.type===type)item.fn({...extra,preventDefault(){extra.prevented=true;}});}
function classes(){const set=new Set();return {toggle(name,on){if(on)set.add(name);else set.delete(name);return set.has(name);},contains:name=>set.has(name)};}
function option(id,index,text){
 const node={id,text,role:'option',dataset:{index:String(index)},classList:classes(),scrollIntoView(arg){scrolled.push({id,arg});},closest(selector){return selector==='[data-index]'?node:null;}};
 options.set(id,node);
 return node;
}
function parseOptions(html){
 options.clear();
 const found=[];
 for(const match of html.matchAll(/<li role="option" id="([^"]+)" data-index="(\d+)"[^>]*>([\s\S]*?)<\/li>/g))found.push(option(match[1],Number(match[2]),match[3]));
 return found;
}
function field(selector){
 const attrs={};
 return {selector,value:'',hidden:true,dataset:{},classList:classes(),setAttribute(key,value){attrs[key]=value;},getAttribute(key){return Object.hasOwn(attrs,key)?attrs[key]:null;},removeAttribute(key){delete attrs[key];},focus(){},contains(){return false;},addEventListener(type,fn){listen(this,type,fn);},querySelectorAll(selector){return selector==='[role="option"]'?parseOptions(this.innerHTML||''):[];},get innerHTML(){return this._html||'';},set innerHTML(html){this._html=html;this.options=parseOptions(html);}};
}
const input=field('#film-compare-input');
const list=field('#film-compare-options');
const root=field('#film-compare-combo');
const result=field('#film-compare-result');
const chosen=field('#film-compare-chosen');
const link=field('#film-screen-compare-link');
const closer=field('#film-compare-close');
const dialog=field('#film-compare');
const focused=[];
for(const node of [input,link,closer])node.focus=()=>focused.push(node.selector);
dialog.open=false;
dialog.showModal=()=>{dialog.open=true;};
dialog.close=()=>{dialog.open=false;fire(dialog,'close');};
root.contains=target=>target===input||target===list||target===root;
for(const node of [input,list,root,result,chosen,link,closer,dialog])nodes.set(node.selector,node);
const document={
 documentElement:{classList:{toggle(){},add(){},remove(){}}},
 querySelector(selector){if(nodes.has(selector))return nodes.get(selector);if(selector.startsWith('#'))return options.get(selector.slice(1))||null;return null;},
 querySelectorAll(){return [];},
 addEventListener(type,fn){listen(document,type,fn);},
};
const window={
 scrollY:0,scrollTo(){},
 location:{href:'https://iptv.example/film/heat-1995'},
 history:{pushState(){pushed.push('push');},replaceState(){pushed.push('replace');},back(){},forward(){},state:null},
};
const live=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,JSON,window,document,fetch(url,options){
 const text=String(url);fetches.push({url:text,method:options?.method||'GET'});
 if(text.startsWith('/api/catalog/search?'))return searchAnswer(new URL(text,'https://iptv.example').searchParams.get('q'));
 if(!text.includes('/api/catalog/film-id/'))throw new Error('unexpected read '+text);
 const segment=decodeURIComponent((text.split('/film-id/')[1]||'').split('?')[0]);
 const id=segment.replace(/^film:/,'');
 if(failing.has(segment))return Promise.resolve({ok:false,status:503,json:async()=>({verdict:'unavailable'}),headers:{get(){return null;}}});
 const film=catalog.find(item=>item.id===id)||{title:'',shows:[]};
 const sections={...sectionsOf(film,facts[id]||{}),metadata:{state:'resolved',year:film.year??null,originalTitle:film.original,genres:[]}};
 return Promise.resolve({ok:true,status:200,json:async()=>({sections,contract:'film-detail/1',verdict:'found',filmId:'film:'+id,requested:{scheme:'letterboxd_lid',value:segment},display:{state:'resolved',title:{value:film.title}},claims:[{scheme:'letterboxd',value:segment}]}),headers:{get(){return null;}}});
}});
vm.runInContext(source,live);
const run=code=>vm.runInContext(code,live);
const hour=3600000;
const clock=Date.parse('2026-10-24T12:00:00Z');
run(`viewClock=${clock};CUTOFF=${clock};WINDOW_START=${clock-72*hour};WINDOW_END=${clock+24*hour};report={window:{from:${clock-72*hour},to:${clock+24*hour}},updatedAt:'2026-10-24T12:00:00Z'};urlReady=true;filmScreen='heat-1995'`);
run(`films=[{id:'heat-1995',title:'Жара',original:'Heat',year:1995,genres:[],directors:[],actors:[],shows:[]}];enrichment={films:{'heat-1995':{fingerprint:{plotMechanics:['heist'],moodIds:['tense'],execution:{pace:'fast'}}}}};ratingsLoaded=true`);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
run('initFilmCompare()');
run('renderFilmShell()');
await tick();await tick();
const settle=async()=>{for(let i=0;i<8;i++)await tick();};
const before=run('JSON.stringify({mechanics:[...state.mechanics],moods:[...state.moods],execution:[...state.execution.pace]})');
const click=(selector,dataset={})=>run(`onMovieClick({target:{closest(wanted){return wanted===${JSON.stringify(selector)}?{dataset:${JSON.stringify(dataset)}}:null;}},preventDefault(){},stopPropagation(){}})`);
const type=async query=>{input.value=query;fire(input,'input');await settle();};
const searches=()=>fetches.filter(item=>item.url.startsWith('/api/catalog/search?'));
click('[data-compare-launch]');
assert.equal(dialog.open,true,'the link opens the dialog');
assert.equal(focused.at(-1),'#film-compare-input','the focus moves into the dialog');
assert.match(result.innerHTML,/из каталога[\s\S]*не подбор похожих/);
input.value='жара';
fire(input,'input');
assert.equal(list.hidden,false);
assert.match(list.innerHTML,/Ищу в каталоге…/);
assert.equal(input.getAttribute('aria-expanded'),'true');
await settle();
assert.match(searches().at(-1).url,/q=%D0%B6%D0%B0%D1%80%D0%B0&limit=25$/,'the main page search');
assert.match(list.innerHTML,/Жара · 1995/);
assert.match(list.innerHTML,/Жара · 2013/,'a film outside the programme is offered');
assert.equal(list.options.length,2,'the current film is not offered');
fire(input,'keydown',{key:'ArrowDown'});
fire(input,'keydown',{key:'ArrowDown'});
assert.equal(input.getAttribute('aria-activedescendant'),'film-compare-option-1');
assert.equal(JSON.stringify(scrolled.at(-1)),JSON.stringify({id:'film-compare-option-1',arg:{block:'nearest'}}));
assert.equal(options.get('film-compare-option-1').classList.contains('active'),true);
fire(input,'keydown',{key:'ArrowUp'});
const enter={key:'Enter'};fire(input,'keydown',enter);
assert.equal(enter.prevented,true);assert.equal(list.hidden,true);
assert.match(result.innerHTML,/быстрый<\/td><td class="is-missing">Загружаем…/,'the pick waits for its own read and its cell says so');
await settle();
assert.match(chosen.innerHTML,/data-compare-remove="film:twin-a"/);
assert.match(result.innerHTML,/data-compare-open="film:twin-a"/);
// A chosen film is not offered again; the click chooses too.
await type('жара');
assert.equal(list.options.length,1);
click('[data-compare-launch]');
fire(list,'click',{target:option('film-compare-option-0',0,'')});
await settle();
assert.match(chosen.innerHTML,/film:twin-b/);
await type('другой');fire(input,'keydown',{key:'Enter'});await settle();
assert.equal(input.disabled,true,'three films are the limit');
assert.match(result.innerHTML,/film-compare-score">3\.5 · 41%</);
assert.match(result.innerHTML,/data-level="2"><i class="on"><\/i><i class="on"><\/i><i><\/i><\/span><span class="visually-hidden">средние<\/span>/);
assert.match(result.innerHTML,/нет данных/);
click('[data-compare-remove]',{compareRemove:'film:twin-a'});
assert.doesNotMatch(chosen.innerHTML,/film:twin-a/);assert.equal(input.disabled,false);
click('[data-compare-remove]',{compareRemove:'film:twin-b'});
// No match, a failed search and a repeat after it.
await type('никакой');assert.match(list.innerHTML,/Нет совпадений/);
searchMode='fail';await type('жара');assert.match(list.innerHTML,/Каталог сейчас недоступен/);assert.doesNotMatch(list.innerHTML,/Нет совпадений/);
searchMode='ok';fire(input,'click');await settle();assert.match(list.innerHTML,/Жара · 1995/,'a failed search is asked again');
// An empty or wholly excluded page with `next` is continued, as on the main page, and not without end.
let asked=searches().length;
await type('страницы');
assert.match(list.innerHTML,/Четвёртый · 2002/);assert.equal(searches().length-asked,3);
assert.match(searches().at(-1).url,/cursor=2/);
fire(input,'keydown',{key:'Tab'});
endless=true;const kept=catalog[4];catalog[4]=catalog[0];asked=searches().length;
await type(' страницы ');
assert.equal(searches().length-asked,4,'one request and three continuations');
assert.match(list.innerHTML,/Поиск не закончен\. Уточни название/);
endless=false;catalog[4]=kept;fire(input,'keydown',{key:'Tab'});
// A late answer of an older query is ignored, and a closed list stays closed.
searchMode='hold';await type('четв');await type('жара');
held[1]();await settle();held[0]();await settle();
assert.match(list.innerHTML,/Жара/);assert.doesNotMatch(list.innerHTML,/Четвёртый/);
held.length=0;await type('друг');
const first={key:'Escape'};fire(input,'keydown',first);
assert.equal(list.hidden,true);assert.equal(first.prevented,true);
held[0]();await settle();assert.equal(list.hidden,true,'a late answer does not reopen the list');
const second={key:'Escape'};fire(input,'keydown',second);
assert.equal(second.prevented,undefined);
searchMode='ok';
await type('жара');fire(input,'keydown',{key:'Tab'});
assert.equal(list.hidden,true);
// A pick whose read failed says so and offers a retry.
failing.add('film:fourth');await type('четв');fire(input,'keydown',{key:'Enter'});await settle();
assert.match(result.innerHTML,/не загрузилось[\s\S]*/);assert.match(result.innerHTML,/data-compare-retry="film:fourth">Повторить/);
assert.match(chosen.innerHTML,/Четвёртый · 2002/,'the name the search answered stays');
failing.clear();
const title={focus:()=>focused.push('title')};
nodes.set('#film-compare-result [data-compare-open="film:fourth"]',title);focused.length=0;
click('[data-compare-retry]',{compareRetry:'film:fourth'});await settle();
assert.equal(focused.at(-1),'title','the focus stays on the column after «Повторить»');
assert.doesNotMatch(result.innerHTML,/data-compare-retry|не загрузилось/);
click('[data-compare-close]');
assert.equal(dialog.open,false);
assert.equal(focused.at(-1),'#film-screen-compare-link','the focus returns to the link');
assert.equal(run('JSON.stringify({mechanics:[...state.mechanics],moods:[...state.moods],execution:[...state.execution.pace]})'),before);
assert.equal(window.location.href,'https://iptv.example/film/heat-1995');
// The legacy route id takes the Film's own id in place (ADR 0243 decision 5): one replaceState, the same address.
assert.deepEqual(pushed,['replace']);
assert.ok(fetches.every(item=>item.method==='GET'&&/^\/api\/catalog\/(film-id\/|search\?)/.test(item.url)),'comparing only reads');
assert.equal(run('films.length'),1,'no catalog entry joins the programme list');
// The page's own column while the view is not read or failed: said so, never «нет данных».
run(`var kept=enrichment;enrichment={profile:null,films:{}};ratingsLoaded=false;enrichmentUnavailable=false;var own=films[0];filmCompareIds=['film:other-1']`);
assert.match(run('filmCompare(own)'),/<td class="is-missing">Загружаем…<\/td>/);assert.doesNotMatch(run('filmCompare(own)'),/Прогноз<\/th><td class="is-missing">нет данных/);
run(`enrichmentUnavailable=true`);
assert.match(run('filmCompare(own)'),/не загрузилось[\s\S]*data-score-retry/);
run(`enrichment=kept;ratingsLoaded=true;enrichmentUnavailable=false`);
// Only a close the owner asked for takes the focus back to the link.
click('[data-compare-launch]');focused.length=0;run('closeFilmCompare()');assert.deepEqual(focused,[],'a navigation close leaves the focus alone');
click('[data-compare-launch]');focused.length=0;run('closeFilmCompare(true)');assert.equal(focused.at(-1),'#film-screen-compare-link');
// A pick that is the film of the page is not counted or listed as a choice.
run(`filmCompareIds=['film:heat-1995','film:other-1'];renderFilmCompare()`);
await settle();
assert.doesNotMatch(chosen.innerHTML,/data-compare-remove="film:heat-1995"/);assert.match(chosen.innerHTML,/data-compare-remove="film:other-1"/);

// Only an `absent` verdict says the catalog has no such film.
for(const [state,verdict,words] of [['absent','absent',/нет в каталоге/],['retired','retired',/выведен из каталога/],['conflict','conflict',/неоднозначен/],['conflict','unverified',/не подтверждён/],['conflict','cycle',/зациклены/]]){
 run(`typedFilmReads.set('film:gone',{state:'${state}',body:{verdict:'${verdict}'},at:Date.now()});filmCompareIds=['film:gone']`);
 const table=run('filmCompare(films[0])');
 assert.match(table,words,verdict);
 if(verdict!=='absent')assert.doesNotMatch(table,/нет в каталоге/,verdict);
}

console.log('Film compare: catalog search picker, typed columns, keyboard, late answers, limit, retry and focus passed');
