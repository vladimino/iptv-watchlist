// ADR 0271 decision 2: the `/people` screen (public/person-catalog.js) over a small DOM and a scripted `GET /api/catalog/persons`. Offline.
//  1. the pure contract: URL state, request, failure and count texts; 2. the controller: paging, late answers, typed states, Back and Forward.
// Every scripted answer passes the frozen shape, so the screen is tested against the contract and not against an invented body.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fixture,list as frozen} from './support/person-catalog-shapes.mjs';

const source=fs.readFileSync('public/person-catalog.js','utf8'),card=fs.readFileSync('public/return-home.js','utf8')+'\n'+fs.readFileSync('public/person-card.js','utf8');
const filtersUi=fs.readFileSync('public/filters.js','utf8'),index=fs.readFileSync('public/index.html','utf8');
const Screen=new Function(filtersUi+'\n'+card+'\n'+source+'\nreturn PersonCatalog;')();
// The sidebar is the static markup of index.html.
const sidebar=index.slice(index.indexOf('<section class="people-filters"'),index.indexOf('<section class="events-types" id="events-types"'));
const tick=async()=>{for(let i=0;i<4;i++)await new Promise(resolve=>setImmediate(resolve));};
assert.doesNotMatch(source,/sessionStorage|setInterval|XMLHttpRequest/,'no polling');
// «К списку» of a Person page: only the address of the list last shown is stored.
{
 const store=new Map(),owner={localStorage:{getItem:key=>store.get(key)??null,setItem:(key,value)=>store.set(key,value)}};
 assert.equal(Screen.lastHref(owner),'/people');
 store.set('people.last','q=%D0%B0&role=actor&watched=1');
 assert.equal(Screen.lastHref(owner),'/people?q=%D0%B0&role=actor&watched=1');
 assert.equal(Screen.lastHref({get localStorage(){throw new Error('blocked');}}),'/people');
}

// ---- 1. pure contract ----------------------------------------------------------------------------------------------------------
const url=search=>Screen.pageHref(Screen.parse(search));
const request=(search,cursor)=>Screen.requestPath(Screen.parse(search),cursor);
assert.equal(url(''),'/people');
assert.equal(url('?q=%20&role=x&watched=yes&sort=junk&dir=up&return=%2F'),'/people','unknown values are the defaults');
assert.equal(url('?dir=desc&sort=name&programme=1&watchlist=1&watched=1&role=both'),'/people?role=both&watched=1&watchlist=1&programme=1&sort=name&dir=desc');
assert.equal(Screen.parse('').sort,'watched','the default order without a text is the watched count');
assert.equal(url('?sort=watched'),'/people');
assert.equal(url('?sort=name'),'/people?sort=name','an explicit order stays in the address');
assert.equal(url('?sort=relevance'),'/people','relevance has no meaning without text');
assert.equal(url('?q=a&sort=relevance&dir=desc'),'/people?q=a');
assert.equal(url('?q=a&sort=name'),'/people?q=a&sort=name');
assert.equal(url('?sort=films&dir=desc'),'/people?sort=films','a count order is descending by default');
assert.equal(url('?sort=watched&dir=asc'),'/people?sort=watched&dir=asc');
assert.equal(request('?q=%D0%90%20b&role=actor','c/1+'),'/api/catalog/persons?q=%D0%90+b&role=actor&cursor=c%2F1%2B');
assert.equal(request(''),'/api/catalog/persons');
const state=Screen.parse('');
assert.equal(Screen.change(state,{q:'a'}).sort,'relevance','a text brings its default order');
assert.equal(Screen.change(Screen.parse('?sort=films'),{q:'a'}).sort,'films','a chosen order is kept');
assert.equal(Screen.change(Screen.parse('?q=a'),{q:''}).sort,'watched');
assert.equal(Screen.change(state,{q:'a',sort:'name',dir:'desc'}).dir,'desc');

const refusal=(code,reason=null)=>{const body={contract:'person-catalog/1',state:'error',error:{code,reason}};frozen(body);return body;};
const fail=(http,code,reason,search='')=>Screen.failure(http,refusal(code,reason),Screen.parse(search));
for(const code of ['stale_cursor','invalid_cursor','cursor_mismatch'])assert.equal(fail(409,code).kind,'stale');
assert.match(fail(503,'person_search_index_unbuilt').text,/Поиск по имени и список сейчас недоступны/);
assert.match(fail(422,'sort_unavailable','query_too_broad','?q=a&sort=films').text,/числу фильмов доступна для более точного запроса/);
assert.match(fail(422,'sort_unavailable','query_too_broad','?q=a&sort=watched').text,/числу просмотренных/);
assert.deepEqual(fail(503,'unavailable','x','?watched=1&sort=name').actions.map(item=>item[0]),['retry','reset']);
assert.deepEqual(fail(503,'unavailable','x').actions.map(item=>item[0]),['retry','by-name'],'the default order is a count order: the name order stays reachable');
assert.deepEqual(fail(503,'unavailable','x','?sort=films').actions.map(item=>item[0]),['retry','by-name']);
assert.deepEqual(fail(503,'unavailable','x','?role=actor&sort=watched').actions.map(item=>item[0]),['retry','reset','by-name'],'a filter does not hide the way out of an unread count order');
assert.match(fail(503,'unavailable','secret_reason','?sort=name').text,/не значит, что людей в нём нет/);
assert.doesNotMatch(fail(503,'unavailable','secret_reason','?sort=name').text,/secret/);
assert.match(fail(400,'invalid_request','query_too_long','?q=a').text,/длиннее 200/);
assert.equal(Screen.failure(0,null,state).text,'Не удалось загрузить список.');
assert.equal(Screen.failure(502,{error:{code:'stale_cursor'}},state).kind,'error','only the contract names a typed error');

// ---- «Особо жду» (AIR-1136) --------------------------------------------------------------------------------------------------
assert.equal(url('?subscribed=1'),'/people?subscribed=1');
assert.equal(Screen.scenarioQuery(Screen.parse('?subscribed=1&q=a')),'subscribed=1','a scenario keeps the switch');
assert.ok(sidebar.indexOf('data-people-presence="subscribed"')<sidebar.indexOf('data-people-role'),'listed first among the People filters');
assert.match(sidebar,/data-people-subscribed hidden/,'nothing before the subscriptions are read');

// ---- a small DOM ---------------------------------------------------------------------------------------------------------------
const doc={activeElement:null};
const unescape=text=>text.replace(/&(lt|gt|quot|#39|amp);/g,(_,name)=>({lt:'<',gt:'>',quot:'"','#39':"'",amp:'&'}[name]));
class Element{
 constructor(tag,attrs=''){
  this.tag=tag;this.children=[];this.parent=null;this.text='';this.attrs={};this.listeners={};this.dataset={};this.focuses=0;this.scrolled=0;
  for(const [,name,value] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g))this.setAttribute(name,unescape(value??''));
  this.hidden='hidden' in this.attrs;this.value=this.attrs.value??'';
 }
 setAttribute(name,value){this.attrs[name]=String(value);if(name.startsWith('data-'))this.dataset[name.slice(5).replace(/-(\w)/g,(_,c)=>c.toUpperCase())]=String(value);}
 getAttribute(name){return this.attrs[name]??null;}
 set innerHTML(html){for(const child of this.children)child.parent=null;this.children=[];this.text='';this.insertAdjacentHTML('beforeend',html);}
 insertAdjacentHTML(_,html){
  let at=this;
  for(const [,close,tag,attrs,text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g)){
   if(text!==undefined){at.text+=unescape(text);continue;}
   if(close){at=at.parent;continue;}
   const child=new Element(tag,attrs);child.parent=at;at.children.push(child);
   if(!['img','input','br','circle','path'].includes(tag))at=child;
  }
  assert.equal(at,this,'balanced markup');
 }
 set textContent(value){this.children=[];this.text=String(value);}
 get textContent(){return this.text+this.children.map(child=>child.textContent).join('');}
 get lastElementChild(){return this.children.at(-1)??null;}
 get connected(){let at=this;while(at.parent)at=at.parent;return at.root===true;}
 matches(selector){const [,tag,cls,attr]=selector.match(/^([a-z]*)(?:\.([\w-]+))?(?:\[([\w-]+)\])?$/);return (!tag||tag===this.tag)&&(!cls||(this.attrs.class||'').split(' ').includes(cls))&&(!attr||attr in this.attrs);}
 querySelectorAll(selector){return this.children.flatMap(child=>[...(child.matches(selector)?[child]:[]),...child.querySelectorAll(selector)]);}
 querySelector(selector){return this.querySelectorAll(selector)[0]??null;}
 closest(selector){let at=this;while(at&&!at.matches(selector))at=at.parent;return at;}
 addEventListener(type,listener){(this.listeners[type]??=[]).push(listener);}
 fire(type,extra={}){let at=this;const event={type,target:this,...extra};while(at){for(const listener of at.listeners[type]??[])listener(event);if(type!=='click')break;at=at.parent;}}
 focus(){assert.ok(this.connected);doc.activeElement=this;this.focuses++;}
 scrollIntoView(){this.scrolled++;}
}
const portrait=fixture('list-ok').items[1].portrait;
const person=(id,extra={})=>({personId:'person:actor/'+id,name:'Человек '+id,originalName:null,roles:['actor'],counters:{films:2,watched:0},portrait,...extra});
const page=(ids,extra={})=>({contract:'person-catalog/1',state:'ok',items:ids.map(id=>typeof id==='object'?id:person(id)),...extra});

function open(search='',{navigation='push',observer}={}){
 const calls=[],timers=new Map();let timerId=0;
 const window={scrollY:0,listeners:new Set(),addEventListener(_,listener){this.listeners.add(listener);},removeEventListener(_,listener){this.listeners.delete(listener);},scrollTo(_,y){this.scrollY=y;}};
 const root=new Element('section');root.root=true;
 const side=new Element('aside');side.root=true;side.innerHTML=sidebar;
 const panel=side.querySelector('[data-people-filters]'),summary=new Element('span');
 const views=[],ensured=[],scenarios={ensure:()=>{ensured.push(1);return Promise.resolve();},mount:(node,options)=>{const view={node,options,refreshed:0,refresh(){this.refreshed++;}};views.push(view);return view;}};
 const screen=Screen.create({window,scenarios,document:doc,...(observer?{scrollTail:Tail,IntersectionObserver:observer}:{}),setTimeout:(run,ms)=>{assert.equal(ms,Screen.DEBOUNCE_MS);timers.set(++timerId,run);return timerId;},clearTimeout:id=>timers.delete(id),
  fetch:(path,options)=>new Promise((resolve,reject)=>{
   calls.push({path,signal:options.signal,
    answer:async(body,http=200)=>{frozen(body);resolve({status:http,json:async()=>body});await tick();},
    raw:async(http,json)=>{resolve({status:http,json});await tick();},
    drop:async()=>{reject(new Error('offline'));await tick();}});
  })});
 const app={screen,root,window,side,panel,summary,views,ensured,calls,timers,replaced:[],current:'/people'+search,
  show(href,kind){app.current=href;screen.show(root,{navigation:kind,url:new URL(href,'https://iptv.test'),replace(value){app.replaced.push(value);app.current=value;},filters:panel,summary});},
  at:name=>root.querySelector(`[data-people-${name}]`),
  chip:(name,value)=>side.querySelectorAll(`[data-people-${name}]`).find(item=>item.getAttribute('data-people-'+name)===value),
  press:name=>side.querySelector(`[data-people-${name}]`),
  type(value){app.at('query').value=value;app.at('query').fire('input');},
  async wait(){for(const [id,run] of [...timers]){timers.delete(id);run();}await tick();},
  scroll(y){window.scrollY=y;for(const listener of window.listeners)listener();},
  names:()=>app.at('list').querySelectorAll('.person-card-name').map(item=>item.textContent),
  status:()=>app.at('status').textContent,notes:()=>app.at('notes').hidden?'':app.at('notes').textContent,
  actions:()=>app.root.querySelectorAll('[data-people-action]').map(item=>item.getAttribute('data-people-action')),
  async act(id){app.root.querySelectorAll('[data-people-action]').find(item=>item.getAttribute('data-people-action')===id).fire('click');await tick();}};
 app.show('/people'+search,navigation);
 return app;
}

const Tail=new Function(fs.readFileSync('public/scroll-tail.js','utf8')+'\nreturn ScrollTail;')();
// The browser's observer: `end()` reports the sentinel as visible only while it is observed.
function fakeObserver(){
 const seen=new Set();let report=null,alive=true;
 function Observer(callback){report=callback;alive=true;return {observe:node=>seen.add(node),unobserve:node=>seen.delete(node),disconnect(){seen.clear();alive=false;}};}
 return {Observer,armed:()=>seen.size>0,alive:()=>alive,end:async()=>{if(seen.size)report([{isIntersecting:true}]);await tick();}};
}

// ---- 2. the controller ----------------------------------------------------------------------------------------------------------
{ // AIR-1204: a bare address gets the remembered filters; Back and «К списку» take the address of the list that was left
 const memory=new Map([['iptv.filters.people','role=actor']]);
 globalThis.localStorage={getItem:key=>memory.get(key)??null,setItem:(key,value)=>memory.set(key,value),removeItem:key=>memory.delete(key)};
 globalThis.FilterMemory=new Function(fs.readFileSync('public/filter-memory.js','utf8')+'\nreturn FilterMemory;')();
 for(const [navigation,path] of [['push','/api/catalog/persons?role=actor'],['load','/api/catalog/persons?role=actor'],['back','/api/catalog/persons'],['pop','/api/catalog/persons']])assert.equal(open('',{navigation}).calls[0].path,path,navigation);
 delete globalThis.FilterMemory;delete globalThis.localStorage;
}
{ // loading, the first page, «Показать ещё» with a repeated person, the end of the list
 const app=open();
 assert.equal(app.calls[0].path,'/api/catalog/persons');
 assert.equal(app.status(),'Загружаю список…');
 assert.ok(app.at('list').querySelectorAll('.people-skeleton').length>0&&app.root.getAttribute('aria-busy')==='true');
 assert.equal(doc.activeElement,app.at('title'),'an opened screen takes the focus');
 await app.calls[0].answer(page([1,2],{next:'c1',total:1003}));
 assert.deepEqual(app.names(),['Человек 1','Человек 2']);
 assert.equal(app.status().replace(/\s/g,' '),'Найдено: 1 003');
 assert.equal(app.root.getAttribute('aria-busy'),'false');
 const first=app.at('list').children[0];
 app.at('more').focus();app.at('more').fire('click');app.at('more').fire('click');
 assert.equal(app.calls.length,2,'a second press while loading asks nothing');
 assert.equal(app.calls[1].path,'/api/catalog/persons?cursor=c1');
 assert.equal(app.at('more').textContent,'Загружаю…');
 await app.calls[1].answer(page([2,3]));
 assert.deepEqual(app.names(),['Человек 1','Человек 2','Человек 3'],'a repeated person is one card');
 assert.equal(app.at('list').children[0],first,'the shown cards are not rebuilt');
 assert.equal(app.at('more').hidden,true);
 assert.equal(doc.activeElement.getAttribute('href'),'/person/person%3Aactor%2F3','the keyboard continues at the first new card');
}
{ // the frozen fixture, unknown counters and hostile text
 const app=open('?q=%22%3E%3Cimg%20src%3Dx%3E');
 assert.equal(app.at('query').value,'"><img src=x>');
 await app.calls[0].answer(fixture('list-ok'));
 assert.equal(app.names().length,fixture('list-ok').items.length);
 assert.match(app.notes(),/нет данных/);
 assert.ok(app.at('list').textContent.includes('Видел: нет данных'));
 app.at('query').value='b';app.at('query').fire('keydown',{key:'Enter'});
 await app.calls[1].answer(page([person(1,{name:'<b onclick=x>'}),person(2,{name:'<b onclick=x>'})]));
 assert.deepEqual(app.names(),['<b onclick=x>','<b onclick=x>'],'markup is text, and two people of one name are two cards');
 assert.equal(app.notes(),'');
 assert.equal(app.status(),'Найдено: 2','an exhausted text search is a known count');
}
{ // names stand in for the default order: the control says so, the address does not change, and the default can be asked for again
 const app=open();
 await app.calls[0].answer(page([1],{total:1,fallbackSort:'name'}));
 assert.equal(app.at('sort').value,'name:asc');
 assert.match(app.notes(),/по имени/);
 assert.equal(app.current,'/people');
 app.at('sort').value='watched:desc';app.at('sort').fire('change');
 assert.equal(app.calls.length,2);
 await app.calls[1].answer(page([1],{total:1}));
 assert.equal(app.at('sort').value,'watched:desc');
 assert.equal(app.notes().includes('по имени'),false);
}
{ // typing waits, the newest answer wins, filters and the order go to the server and the URL
 const app=open();
 app.type('А');app.type('Ан');
 assert.equal(app.calls.length,1);
 await app.wait();
 assert.equal(app.calls.length,2,'one request after the pause');
 assert.equal(app.current,'/people?q=%D0%90%D0%BD');
 assert.ok(app.calls[0].signal.aborted);
 await app.calls[1].answer(page([7],{next:'n'}));
 await app.calls[0].answer(page([1],{total:1}));
 assert.deepEqual(app.names(),['Человек 7'],'a late answer never replaces a newer one');
 assert.equal(app.status(),'Показано: 1, есть ещё');
 app.type('Ан ');await app.wait();
 assert.equal(app.calls.length,2,'the same text asks nothing');
 app.type('Анна');app.chip('role','actor').fire('click');
 assert.equal(app.timers.size,0);
 assert.equal(app.calls[2].path,'/api/catalog/persons?q=%D0%90%D0%BD%D0%BD%D0%B0&role=actor','a click takes the waiting text with it');
 assert.equal(app.at('list').dataset.old,'true','the previous cards stay until the answer');
 assert.deepEqual(app.names(),['Человек 7']);
 for(const id of ['watched','watchlist'])app.chip('presence',id).fire('click');
 app.chip('shows','archive').fire('click');
 app.at('sort').value='films:desc';app.at('sort').fire('change');
 assert.equal(app.current,'/people?q=%D0%90%D0%BD%D0%BD%D0%B0&role=actor&watched=1&watchlist=1&archive=1&sort=films');
 assert.equal(app.calls.at(-1).path,app.current.replace('/people','/api/catalog/persons'));
 assert.equal(app.chip('presence','watched').getAttribute('aria-checked'),'true');
 assert.equal(app.chip('shows','archive').getAttribute('aria-pressed'),'true');
 assert.equal(app.press('reset').textContent,'Сбросить (4)');
 assert.equal(app.summary.textContent,'выбрано: 4');
 assert.equal(app.chip('role','').getAttribute('aria-pressed'),'false');
 await app.calls.at(-1).answer(page([],{programme:{state:'incomplete'}}));
 assert.equal(app.status(),'Никто не подходит под выбранные фильтры.');
 assert.match(app.notes(),/Программа: данные неполные/,'an incomplete programme is said beside an empty list');
 await app.act('reset');
 assert.equal(app.current,'/people?q=%D0%90%D0%BD%D0%BD%D0%B0&sort=films','a reset keeps the text and the order');
 assert.equal(doc.activeElement,app.at('status'));
 await app.calls.at(-1).answer(refusal('sort_unavailable','query_too_broad'),422);
 assert.deepEqual(app.actions(),['by-name']);
 await app.act('by-name');
 assert.equal(app.current,'/people?q=%D0%90%D0%BD%D0%BD%D0%B0&sort=name');
 assert.equal(app.at('sort').value,'name:asc');
 await app.calls.at(-1).answer(page([]));
 assert.match(app.status(),/Никого не нашли/);
 await app.act('clear');
 assert.equal(app.current,'/people?sort=name');assert.equal(app.at('query').value,'');
}
{ // the sidebar: «Скоро», the old `programme` address, the reset, saved scenarios and leaving the screen
 const app=open('?programme=1&sort=name');
 assert.equal(app.panel.hidden,false);
 assert.equal(app.press('shows-note').hidden,false,'the old address means both and has no segment');
 assert.deepEqual(['','archive','soon'].map(id=>app.chip('shows',id).getAttribute('aria-pressed')),['false','false','false']);
 assert.equal(app.press('reset').textContent,'Сбросить (1)');
 app.chip('shows','soon').fire('click');
 assert.equal(app.current,'/people?soon=1&sort=name');
 assert.equal(app.press('shows-note').hidden,true);
 app.press('reset').fire('click');
 assert.equal(app.current,'/people?sort=name');
 assert.equal(app.press('reset').disabled,true);
 assert.equal(app.summary.textContent,'Все люди');
 assert.equal(app.views.length,1);
 const {options}=app.views[0];
 assert.equal(options.page,'people');
 app.at('query').value='Анна';
 options.apply('page=people&role=director&watched=1&archive=1');
 assert.equal(app.current,'/people?q=%D0%90%D0%BD%D0%BD%D0%B0&role=director&watched=1&archive=1&sort=name','a scenario changes the filters and keeps the text and the order');
 assert.equal(options.getQuery(),'role=director&watched=1&archive=1','no text and no order are saved');
 assert.equal(options.isCurrent('page=people&role=director&watched=1&archive=1'),true);
 assert.equal(options.isCurrent('page=people&role=director'),false);
 app.screen.hide();
 assert.equal(app.panel.hidden,true);assert.equal(app.summary.hidden,true);
 app.show('/people','push');
 assert.equal(app.views.length,1,'the sidebar is bound once');
 assert.equal(app.ensured.length,2,'every show asks for the saved scenarios, without waiting for the deferred reads');
 app.chip('role','actor').fire('click');
 assert.equal(app.calls.at(-1).path,'/api/catalog/persons?role=actor','one request per click');
 assert.equal(app.calls.filter(call=>call.path==='/api/catalog/persons?role=actor').length,1);
}
{ // an empty page that has `next` is continued, then handed to the owner; «никого» only at the end
 const app=open('?q=a');
 for(let i=0;i<=Screen.AUTO_CONTINUE_MAX;i++){assert.equal(app.calls.length,i+1);await app.calls[i].answer(page([],{next:'c'+i}));}
 assert.equal(app.calls.length,Screen.AUTO_CONTINUE_MAX+1);
 assert.match(app.status(),/поиск ещё не закончен/);
 assert.equal(app.at('list').children.length,0);
 assert.equal(app.at('more').hidden,false);assert.equal(app.at('more').textContent,'Продолжить поиск');
 app.at('more').fire('click');
 assert.equal(app.calls.at(-1).path,'/api/catalog/persons?q=a&cursor=c3');
 await app.calls.at(-1).answer(page([5]));
 assert.deepEqual(app.names(),['Человек 5']);
}
{ // failures: the unbuilt index, a lost connection, a failed continuation
 const app=open();
 await app.calls[0].answer(fixture('list-unavailable'),503);
 assert.match(app.status(),/Поиск по имени и список сейчас недоступны/);
 assert.equal(app.at('message').dataset.kind,'failed');assert.equal(app.at('list').children.length,0);assert.equal(app.at('more').hidden,true);
 await app.act('retry');
 await app.calls[1].drop();
 assert.equal(app.status(),'Не удалось загрузить список.');
 await app.act('retry');
 await app.calls[2].raw(200,async()=>{throw new Error('html');});
 assert.equal(app.status(),'Не удалось загрузить список.','a page that is not JSON is a failure');
 await app.act('retry');
 await app.calls[3].answer(page([1],{next:'c',total:2}));
 app.at('more').fire('click');await app.calls[4].drop();
 assert.deepEqual(app.names(),['Человек 1'],'a failed continuation keeps the cards');
 assert.match(app.at('more-status').textContent,/продолжение/);assert.equal(app.at('more').textContent,'Повторить');
 app.at('more').fire('click');
 assert.equal(app.calls[5].path,'/api/catalog/persons?cursor=c');
 await app.calls[5].answer(page([2]));
 assert.deepEqual(app.names(),['Человек 1','Человек 2']);assert.equal(app.at('more-status').textContent,'');
}
{ // a repeat after an empty page that has `next` continues from it; it does not start over
 const app=open('?q=a');
 await app.calls[0].answer(page([],{next:'c1'}));
 assert.equal(app.calls[1].path,'/api/catalog/persons?q=a&cursor=c1');
 await app.calls[1].drop();
 assert.deepEqual(app.actions(),['retry']);
 await app.act('retry');
 assert.equal(app.calls[2].path,'/api/catalog/persons?q=a&cursor=c1');
 await app.calls[2].answer(page([4]));
 assert.deepEqual(app.names(),['Человек 4']);
}
{ // leaving the screen cancels a text that is still waiting: no request and no address change on the next screen
 const app=open();
 await app.calls[0].answer(page([1]));
 app.type('Ан');
 assert.equal(app.timers.size,1);
 app.screen.hide();
 assert.equal(app.timers.size,0);
 await app.wait();
 assert.equal(app.calls.length,1);assert.deepEqual(app.replaced,[]);
}
{ // «Продолжить поиск» that ends without anybody keeps the keyboard at the message
 const app=open('?q=a');
 for(let i=0;i<=Screen.AUTO_CONTINUE_MAX;i++)await app.calls[i].answer(page([],{next:'c'+i}));
 app.at('more').focus();app.at('more').fire('click');
 await app.calls.at(-1).answer(page([]));
 assert.equal(app.at('more').hidden,true);assert.equal(doc.activeElement,app.at('status'));
}
{ // a stale cursor restarts the list once and says so; a second refusal is shown
 const app=open();
 await app.calls[0].answer(page([1],{next:'c'}));
 app.at('more').fire('click');await app.calls[1].answer(refusal('stale_cursor'),409);
 assert.equal(app.calls[2].path,'/api/catalog/persons');
 await app.calls[2].answer(page([9],{next:'d'}));
 assert.deepEqual(app.names(),['Человек 9']);assert.match(app.notes(),/загружен заново/);assert.equal(app.at('message').scrolled,1);
 assert.notEqual(doc.activeElement,app.at('status'),'the focus is moved only from the pressed button');
 app.at('more').focus();app.at('more').fire('click');await app.calls[3].answer(refusal('stale_cursor'),409);
 doc.activeElement=null;await app.calls[4].answer(refusal('stale_cursor'),409);
 assert.equal(doc.activeElement,app.at('status'),'the restart hides the button, so the keyboard continues at the message');
 assert.equal(app.calls.length,5,'no restart loop');
 assert.match(app.status(),/Каталог обновился/);assert.deepEqual(app.actions(),['retry']);
}
{ // Back restores pages, scroll and focus without a request; a reload and an unfinished list read the first page
 const app=open('?role=actor&return=%2F%3Fq%3Dz');
 await app.calls[0].answer(page([1],{next:'c',total:3}));
 app.at('more').fire('click');await app.calls[1].answer(page([2],{next:'d'}));
 app.scroll(640);
 app.at('list').querySelectorAll('a[data-person-link]')[1].focus();
 app.window.scrollY=0; // a browser that has already moved the page
 app.screen.hide();
 assert.equal(app.window.listeners.size,0);
 app.show('/people?role=actor&return=%2F','pop');
 assert.equal(app.calls.length,2,'no request');
 assert.deepEqual(app.names(),['Человек 1','Человек 2']);assert.equal(app.window.scrollY,640);assert.equal(app.status(),'Найдено: 3');
 assert.equal(doc.activeElement.getAttribute('href'),'/person/person%3Aactor%2F2');
 app.at('more').fire('click');
 assert.equal(app.calls[2].path,'/api/catalog/persons?role=actor&cursor=d','the list continues from its own cursor');
 app.screen.hide();
 await app.calls[2].answer(page([3]));
 app.show('/people?role=actor','pop');
 assert.deepEqual(app.names(),['Человек 1','Человек 2'],'an answer after leaving changes nothing');
 app.show('/people?role=actor','load');
 assert.equal(app.calls.at(-1).path,'/api/catalog/persons?role=actor','a reload reads the first page');
 app.show('/people?role=director','pop');
 assert.equal(app.calls.at(-1).path,'/api/catalog/persons?role=director');
 app.show('/people?role=director','pop');
 assert.equal(app.calls.at(-2).path,app.calls.at(-1).path,'an unfinished list is not remembered');
 for(let i=0;i<=Screen.MEMORY_MAX;i++){app.show('/people?q=m'+i,'push');await app.calls.at(-1).answer(page([i]));}
 app.screen.hide();
 const before=app.calls.length;
 app.show('/people?q=m1','pop');assert.equal(app.calls.length,before);
 app.show('/people?q=m0','pop');assert.equal(app.calls.length,before+1,'the memory is bounded');
}
{ // rare orders are shown only when the URL names them
 const options=search=>open(search).at('sort').querySelectorAll('option').map(item=>item.getAttribute('value'));
 assert.deepEqual(options(''),['name:asc','name:desc','films:desc','watched:desc']);
 assert.deepEqual(options('?q=a&sort=films&dir=asc'),['relevance:asc','name:asc','name:desc','films:desc','films:asc','watched:desc']);
}
{ // the next pages load by scrolling: one request at a time, a bounded run, no retry of a failure, nothing after the screen is left
 const eye=fakeObserver(),app=open('',{observer:eye.Observer});
 await app.calls[0].answer(page([0],{next:'c0'}));
 assert.ok(eye.armed()&&app.at('more').hidden,'the sentinel waits, no button');
 await eye.end();await eye.end();
 assert.equal(app.calls.length,2,'one request in flight');
 assert.equal(app.at('loading').hidden,false);
 for(let i=1;i<=Tail.AUTO_PAGES;i++){await app.calls[i].answer(page([i],{next:'c'+i}));if(i<Tail.AUTO_PAGES)await eye.end();}
 assert.ok(!eye.armed()&&!app.at('more').hidden,'after the run the button returns, so the footer can be reached');
 app.at('more').fire('click');await tick();
 await app.calls.at(-1).answer(page([99],{next:'z'}));
 assert.ok(eye.armed(),'a press starts a new run');
 await eye.end();await app.calls.at(-1).drop();
 assert.ok(!eye.armed()&&!app.at('more').hidden&&app.at('more').textContent==='Повторить','a failure is never repeated by scrolling');
 app.screen.hide();
 assert.equal(eye.alive(),false,'a left screen observes nothing');
}
{ // a restart after a stale cursor, and a page that adds nobody, wait for the button
 const eye=fakeObserver(),app=open('',{observer:eye.Observer});
 await app.calls[0].answer(page([1],{next:'c1'}));
 await eye.end();await app.calls[1].answer(refusal('stale_cursor'),409);
 await app.calls[2].answer(page([1],{next:'c1'}));
 assert.ok(!eye.armed()&&!app.at('more').hidden);
 const other=fakeObserver(),empty=open('',{observer:other.Observer});
 for(let i=0;i<=Screen.AUTO_CONTINUE_MAX;i++)await empty.calls[i].answer(page([],{next:'e'+i}));
 assert.ok(!other.armed()&&empty.calls.length===1+Screen.AUTO_CONTINUE_MAX);
}
console.log('Person catalog screen: URL state, paging, late answers, typed states, Back and Forward');

// The second line of a card is an original name in another script, never another Cyrillic transcription.
{
  const Card = new Function(card + ';return PersonCard;')();
  const html = originalName => Card.card({personId: 'person:actor/1', name: 'Хью Джекман', originalName, roles: ['actor']});
  assert.ok(!html('Х’ю Джекмен').includes('person-card-original'), 'a Cyrillic variant is not shown');
  assert.ok(html('Hugh Jackman').includes('Hugh Jackman'), 'a Latin original is shown');
}
