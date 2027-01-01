// AIR-1321: which screen reads the programme, the view and the Finds. The real `init()` and the real navigation functions run against a stubbed page;
// the assertions are on the requests sent: on open, on a focus refresh and across client-side and Back/Forward transitions.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const source=scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,'');
const programme={updatedAt:'2026-10-18T12:00:00Z',publishedAt:'2026-10-18T12:00:00Z',window:{from:Date.parse('2026-10-15T12:00:00Z'),to:Date.parse('2026-10-19T12:00:00Z')},films:[{id:'film-1',title:'Первый',original:'First',year:2020,runtime:100,genres:['Драма'],shows:[]}],people:{directors:[],actors:[]}};
const READS=['/api/programme','/api/enrichment/view','/api/catalog/available'];
const FOOTER='/api/enrichment/footer/status';
function payload(path){
 if(path==='/api/programme')return programme;
 if(path==='/api/enrichment/view')return {profile:null,films:{}};
 if(path==='/api/catalog/available')return {programmeRunId:'run',pinned:true,films:[]};
 if(path===FOOTER)return {profile:null,coverage:null,predictions:null};
 if(path==='/api/events')return {events:[],cursor:null};
 if(path==='/api/started')return {ids:[]};
 return {};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function page(start,{fail=()=>false,retryAfter=null,saved=null}={}){
 const listeners={document:new Map(),window:new Map()},add=(map,type,fn)=>map.set(type,[...map.get(type)||[],fn]);
 const nodes=new Map();
 const el=selector=>{
  if(!nodes.has(selector))nodes.set(selector,{selector,innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,scrollTop:0,dataset:{},style:{setProperty(){}},classList:{toggle(){},add(){},remove(){},contains(){return false;}},setAttribute(){},getAttribute(){return null;},removeAttribute(){},addEventListener(){},removeEventListener(){},focus(){},scrollIntoView(){},closest(){return null;},contains(){return false;},querySelector(sel){return el(selector+' '+sel);},querySelectorAll(){return [];}});
  return nodes.get(selector);
 };
 const document={hidden:false,addEventListener(type,fn){add(listeners.document,type,fn);},removeEventListener(){},querySelector:el,querySelectorAll(){return [];}};
 // A history with entries, so that Back and Forward restore the address and state as a browser does.
 const location={};
 const go=url=>{const next=new URL(url,location.href);Object.assign(location,{href:next.href,pathname:next.pathname,search:next.search,hash:next.hash,origin:next.origin});};
 location.href='https://iptv.example/';go(start);
 const entries=[{url:location.href,state:null}];let at=0;
 const history={get state(){return entries[at].state;},replaceState(state,_t,url){go(url);entries[at]={url:location.href,state};},pushState(state,_t,url){go(url);entries.splice(at+1);entries.push({url:location.href,state});at++;}};
 const window={scrollY:0,scrollTo(){},addEventListener(type,fn){add(listeners.window,type,fn);},removeEventListener(){},location,history};
 const calls=[],timers=[];let pending=[],clock=Date.parse('2026-10-18T12:00:00Z');
 class Clock extends Date{constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}}
 const context=vm.createContext({
  Date:Clock,Intl,URL,URLSearchParams,Set,Map,Promise,JSON,console:{...console,error(){}},document,window,AbortController,
  setInterval(){return 1;},clearInterval(){},setTimeout(fn,ms){timers.push({fn,ms});return timers.length;},clearTimeout(){},
  fetch(url){
   const path=String(url).split('?')[0];calls.push(path);
   return new Promise(resolve=>pending.push(()=>{const failed=fail(path);resolve({ok:!failed,status:failed?503:200,headers:{get(name){return failed&&name==='Retry-After'?retryAfter:null;}},json:async()=>failed?{}:payload(path)});}));
  },
 });
 // The remembered filters of the programme page (AIR-1204), as a browser that has them.
 const store=new Map(saved?[['iptv.filters.main',saved]]:[]);
 context.localStorage={getItem:key=>store.get(key)??null,setItem:(key,value)=>store.set(key,value),removeItem:key=>store.delete(key)};
 vm.runInContext(fs.readFileSync('public/filter-memory.js','utf8')+source,context);
 const run=code=>vm.runInContext(code,context);
 const settle=async()=>{for(let i=0;i<60;i++){for(const finish of pending.splice(0))finish();await tick();}};
 // What was asked since the last look, as the three large reads plus whether the footer was read.
 let seen=0;
 const asked=()=>{const fresh=calls.slice(seen);seen=calls.length;return {reads:fresh.filter(path=>READS.includes(path)),footer:fresh.includes(FOOTER)};};
 return {
  run,el,asked,location,settle,
  saved:()=>store.get('iptv.filters.main')??null,
  async timer(ms){for(const timer of timers.filter(t=>t.ms===ms&&!t.done)){timer.done=true;timer.fn();}await settle();},
  async open(){const done=run('init()');await settle();await done;await settle();},
  // The dwell of a deep page and the pause before the footer.
  async wait(){for(const ms of [3000,8000]){for(const timer of timers.filter(t=>t.ms===ms&&!t.done)){timer.done=true;timer.fn();}await settle();}},
  async focus(){for(const fn of listeners.window.get('focus')||[])fn();await settle();},
  async act(code){run(code);await settle();},
  async back(){at--;go(entries[at].url);await this.act('onHistoryNavigation()');},
  async forward(){at++;go(entries[at].url);await this.act('onHistoryNavigation()');},
  later(ms){clock+=ms;},
  badge:()=>el('#connection-badge').hidden,
 };
}

// On open, then on focus: the request set of every screen.
for(const [name,url,open,focus,hidden] of [
 ['Home','/',READS,READS,false],
 ['Film','/film/abc',READS,[],false],
 ['«Фильмы»','/films',[],[],true],
 ['Person','/person/p1',[],[],true],
 ['«Люди»','/people',[],[],true],
 ['«Программа»','/guide',[],[],true],
 ['Collection','/collections/c1',[],[],true],
 ['«События»','/events',[],[],true],
]){
 const p=page(url);
 await p.open();await p.wait();
 const first=p.asked();
 assert.deepEqual(first.reads,open,`${name}: reads on open`);
 assert.equal(first.footer,true,`${name}: the footer is read as before`);
 await p.focus();
 assert.deepEqual(p.asked().reads,focus,`${name}: reads on focus`);
 assert.equal(p.badge(),hidden,`${name}: the programme badge`);
}

// Home reached client-side loads the three then, with the filters of the return target; Back and Forward keep them without another read.
for(const [name,url,leave] of [
 ['«События»','/events?return=%2F%3Fgenre%3D%25D0%2594','showHome(homeTarget())'],
 ['«Программа»','/guide','returnHome()'],
 ['Person','/person/p1','showHome(homeTarget())'],
 ['«Люди»','/people','showHome(homeTarget())'],
 ['Collection','/collections/c1','showHome(homeTarget())'],
 ['«Фильмы»','/films','showHome(homeTarget())'],
]){
 const target=url.includes('return=')?url:url+'?return=%2F%3Fgenre%3D%25D0%2594';
 const p=page(target);
 await p.open();
 assert.deepEqual(p.asked().reads,[],`${name}: nothing on open`);
 await p.act(leave);
 assert.deepEqual(p.asked().reads,READS,`${name} → Home: the programme, then the view and the Finds`);
 assert.equal(p.badge(),false);
 assert.equal(p.run('[...state.genres].join()'),'Д',`${name} → Home: the filter of the return target`);
 assert.ok(new URL(p.location.href).searchParams.get('genre'),`${name} → Home: and it stays in the address`);
 await p.back();
 assert.equal(p.badge(),true,`${name}: Back hides the badge`);
 await p.forward();
 assert.deepEqual(p.asked().reads,[],`${name}: Back and Forward ask nothing again`);
 assert.equal(p.run('[...state.genres].join()'),'Д');
}

// Back into Home from a page opened elsewhere loads it too.
{
 const p=page('/');
 await p.open();p.asked();
 await p.act("openEventsScreen()");
 await p.focus();
 assert.deepEqual(p.asked().reads,[],'«События» opened from Home does not refresh the programme');
 await p.back();
 assert.deepEqual(p.asked().reads,[],'Home read moments ago is not read again');
 await p.act("openEventsScreen()");
 p.later(10*60*1000);
 await p.back();
 assert.deepEqual(p.asked().reads,READS,'Home left for longer than one refresh interval is read again');
}

// A Film page reached from a screen that skipped the programme loads it once and keeps the filters of its return target.
{
 const p=page('/person/p1?return=%2F%3Fgenre%3D%25D0%2594');
 await p.open();p.asked();
 await p.act("openFilm('abc')");
 await p.wait();
 assert.deepEqual(p.asked().reads,READS,'the Film page reads the three once');
 assert.equal(p.badge(),false);
 assert.equal(new URL(new URL(p.location.href).searchParams.get('return'),p.location.href).searchParams.get('genre'),'Д','the return target keeps its filter');
 await p.focus();
 assert.deepEqual(p.asked().reads,[],'and does not refresh them');
}

// The return address of these screens names no filter: the Film page reached from them takes the remembered ones and does not overwrite them.
for(const url of ['/guide','/person/p1','/people','/collections/c1','/events','/films']){
 const p=page(url,{saved:'genre=%D0%94'});
 await p.open();
 await p.act("openFilm('abc')");
 await p.wait();
 assert.equal(p.run('[...state.genres].join()'),'Д',`${url} → Film: the remembered filter`);
 await p.act('render()');
 assert.equal(p.saved(),'genre=%D0%94',`${url} → Film: and it stays remembered`);
 await p.act("showHome('/')");
 assert.equal(new URL(p.location.href).searchParams.get('genre'),'Д',`${url} → Film → Home`);
 assert.equal(p.saved(),'genre=%D0%94');
}

// A failed first read of a Film page is retried; what was read is not read again.
{
 let broken=true;
 const p=page('/film/abc',{fail:path=>path==='/api/programme'&&broken});
 await p.open();await p.wait();p.asked();
 broken=false;
 await p.focus();
 assert.deepEqual(p.asked().reads,['/api/programme'],'only the failed read repeats');
 await p.focus();
 assert.deepEqual(p.asked().reads,[]);
}
// The programme read is retried once after a 503 that names Retry-After, like the view and the Finds.
{
 let failures=1;
 const p=page('/',{fail:path=>path==='/api/programme'&&failures>0&&failures--,retryAfter:'1'});
 const done=p.run('init()');
 for(let i=0;i<5;i++)await p.settle();
 await p.timer(1000);
 await done;await p.settle();
 assert.deepEqual(p.asked().reads,['/api/programme',...READS],'one retry, then the view and the Finds');
 assert.equal(p.run('[programmeReady,programmeRefreshError].join()'),'true,false');
}
console.log('screen-reads: ok');
