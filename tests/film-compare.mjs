import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {sectionsOf} from './support/film-page-sections-fixture.mjs';

const source=scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,'');
const listeners=new Map();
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
 if(!text.includes('/api/catalog/film-id/'))throw new Error('comparison must not fetch');
 const segment=decodeURIComponent((text.split('/film-id/')[1]||'').split('?')[0]);
 const sections=sectionsOf(run(`films.find(item=>item.id===${JSON.stringify(segment)})`),run(`enrichment.films[${JSON.stringify(segment)}]||{}`));
 return Promise.resolve({ok:true,status:200,json:async()=>({sections,contract:'film-detail/1',verdict:'found',filmId:'film:'+segment,requested:{scheme:'letterboxd_lid',value:segment},display:{state:'resolved',title:{value:''}},claims:[{scheme:'letterboxd',value:segment}]}),headers:{get(){return null;}}});
}});
vm.runInContext(source,live);
const run=code=>vm.runInContext(code,live);
const hour=3600000;
const clock=Date.parse('2026-10-24T12:00:00Z');
run(`viewClock=${clock};CUTOFF=${clock};WINDOW_START=${clock-72*hour};WINDOW_END=${clock+24*hour};report={window:{from:${clock-72*hour},to:${clock+24*hour}},updatedAt:'2026-10-24T12:00:00Z'};urlReady=true;filmScreen='heat-1995'`);
run(`films=[
 {id:'heat-1995',title:'Жара',original:'Heat',year:1995,genres:[],directors:[],actors:[],shows:[]},
 {id:'twin-a',title:'Жара',original:'Heat A',year:1995,genres:[],directors:[],actors:[],shows:[]},
 {id:'twin-b',title:'Жара',original:'Heat B',year:2013,genres:[],directors:[],actors:[],shows:[]},
 {id:'other-1',title:'Другой',original:'Other',year:2001,genres:[],directors:[],actors:[],shows:[]}
];enrichment={films:{
 'heat-1995':{fingerprint:{plotMechanics:['heist'],moodIds:['tense'],execution:{pace:'fast'}}},
 'twin-a':{fingerprint:{plotMechanics:['mystery'],moodIds:[],execution:{pace:'fast'}}},
 'twin-b':{fingerprint:{plotMechanics:['mystery'],moodIds:[],execution:{pace:'slow'}}},
 'other-1':{fingerprint:{plotMechanics:['heist'],moodIds:['tense'],execution:{pace:'fast'}}}
}}`);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
run('initFilmCompare()');
run('renderFilmShell()');
await tick();await tick();
const before=run('JSON.stringify({mechanics:[...state.mechanics],moods:[...state.moods],execution:[...state.execution.pace]})');
const reads=fetches.length;
const click=(selector,dataset={})=>run(`onMovieClick({target:{closest(wanted){return wanted===${JSON.stringify(selector)}?{dataset:${JSON.stringify(dataset)}}:null;}},preventDefault(){},stopPropagation(){}})`);
click('[data-compare-launch]');
assert.equal(dialog.open,true,'the link opens the dialog');
assert.equal(focused.at(-1),'#film-compare-input','the focus moves into the dialog');
assert.match(result.innerHTML,/не подбор похожих/);
input.value='жара';
fire(input,'input');
assert.equal(list.hidden,false);
assert.equal(input.getAttribute('aria-expanded'),'true');
assert.match(list.innerHTML,/twin-a/);
assert.match(list.innerHTML,/twin-b/);
assert.equal(list.options.length,2,'the current film is not offered');
fire(input,'keydown',{key:'ArrowDown'});
fire(input,'keydown',{key:'ArrowDown'});
assert.equal(input.getAttribute('aria-activedescendant'),'film-compare-option-1');
assert.equal(JSON.stringify(scrolled.at(-1)),JSON.stringify({id:'film-compare-option-1',arg:{block:'nearest'}}));
assert.equal(options.get('film-compare-option-1').classList.contains('active'),true);
fire(input,'keydown',{key:'Enter'});
assert.equal(run('filmCompareIds.join()'),'twin-b');
assert.equal(input.value,'');
assert.equal(list.hidden,true);
assert.equal(input.getAttribute('aria-activedescendant'),null);
assert.match(chosen.innerHTML,/data-compare-remove="twin-b"/);
assert.match(result.innerHTML,/data-compare-open="twin-b"/);
assert.match(result.innerHTML,/<th scope="row">Темп<\/th><td>быстрый<\/td><td>медленный<\/td>/,'pace is text');
assert.doesNotMatch(result.innerHTML,/лучше|хуже/);
input.value='жара';
fire(input,'input');
assert.equal(list.options.length,1,'a chosen film is not offered again');
fire(list,'click',{target:list.options[0]});
input.value='друг';
fire(input,'input');
fire(list,'click',{target:list.options[0]});
assert.equal(run('filmCompareIds.join()'),'twin-b,twin-a,other-1');
assert.equal(input.disabled,true,'three other films is the limit');
assert.equal((result.innerHTML.match(/<th scope="col">/g)||[]).length,5,'the labels, this film and three others');
click('[data-compare-remove]',{compareRemove:'twin-a'});
assert.equal(run('filmCompareIds.join()'),'twin-b,other-1');
assert.equal(input.disabled,false);
// Escape closes the open list first; the next one is left to the dialog.
input.value='жара';
fire(input,'input');
const first={key:'Escape'};fire(input,'keydown',first);
assert.equal(list.hidden,true);assert.equal(first.prevented,true);
const second={key:'Escape'};fire(input,'keydown',second);
assert.equal(second.prevented,undefined);
fire(input,'keydown',{key:'ArrowDown'});
fire(input,'keydown',{key:'Tab'});
assert.equal(list.hidden,true);
click('[data-compare-close]');
assert.equal(dialog.open,false);
assert.equal(focused.at(-1),'#film-screen-compare-link','the focus returns to the link');
assert.equal(run('JSON.stringify({mechanics:[...state.mechanics],moods:[...state.moods],execution:[...state.execution.pace]})'),before);
assert.equal(window.location.href,'https://iptv.example/film/heat-1995');
assert.deepEqual(pushed,[]);
assert.equal(fetches.length,reads,'choosing and comparing asks nothing');
assert.ok(fetches.every(item=>item.url.includes('/api/catalog/film-id/')),'the compare page asks only the typed detail read');
// Levels are the same three-segment scale as on the page; a forecast is a number, an unknown value is named.
run(`enrichment.films['twin-b'].fingerprint.execution.stakes='medium';enrichment.films['other-1'].prediction={predictedRating:3.5,probability4Plus:0.41}`);
click('[data-compare-launch]');
assert.match(result.innerHTML,/data-level="2"><i class="on"><\/i><i class="on"><\/i><i><\/i><\/span><span class="visually-hidden">средние<\/span>/);
assert.match(result.innerHTML,/film-compare-score">3\.5 · 41%</);
assert.match(result.innerHTML,/нет данных/);
// The view not read yet or failed: said so, never «нет данных»; the alias spelling of a film is merged like on its page.
run(`var kept=enrichment;enrichment={profile:null,films:{}};ratingsLoaded=false;enrichmentUnavailable=false;filmCompareIds=['other-1'];renderFilmCompare()`);
assert.match(result.innerHTML,/Загружаем…/);assert.doesNotMatch(result.innerHTML,/нет данных|<table/);
run(`enrichmentUnavailable=true;renderFilmCompare()`);
assert.match(result.innerHTML,/Сравнение не загрузилось[\s\S]*data-score-retry/);
run(`enrichment=kept;ratingsLoaded=true;enrichmentUnavailable=false`);
run(`var aliasFilm=films.find(item=>item.id==='other-1');aliasFilm.tmdbId='77';aliasFilm.tmdbLink={status:'resolved',link:{type:'movie',id:'77'}};enrichment.films['tmdb_77']={prediction:{predictedRating:2.5}};delete enrichment.films['other-1'].prediction;renderFilmCompare()`);
assert.match(result.innerHTML,/film-compare-score">2\.5</);
// Only a close the owner asked for takes the focus back to the link.
click('[data-compare-launch]');focused.length=0;run('closeFilmCompare()');assert.deepEqual(focused,[],'a navigation close leaves the focus alone');
click('[data-compare-launch]');focused.length=0;run('closeFilmCompare(true)');assert.equal(focused.at(-1),'#film-screen-compare-link');

console.log('Film compare: dialog focus, typed title, arrows, Enter, click, three-film limit, removal, Escape, scales and canonical id passed');
