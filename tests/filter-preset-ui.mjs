import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

// AIR-1106: the shared «Сценарии» block (public/scenarios.js) on the main page, «Фильмы» and «Программа».
const moduleSource=fs.readFileSync('public/scenarios.js','utf8');
// A block root: every selector answers one node that keeps its listeners and counts focus.
const focused=[];
function blockRoot(){
 const found=new Map();
 const root={innerHTML:'',setAttribute(){},querySelector(selector){
  if(!found.has(selector)){const listeners={};found.set(selector,{innerHTML:'',textContent:'',hidden:false,value:'',listeners,addEventListener(type,run){listeners[type]=run;},focus(){focused.push(selector);},querySelectorAll:()=>[]});}
  return found.get(selector);
 }};
 root.$=selector=>root.querySelector(selector);
 root.press=(selector,dataset={})=>root.$(selector).listeners.click({target:{}});
 root.list=(wanted,id)=>root.$('.preset-list').listeners.click({target:{closest(asked){
  if(asked==='[data-preset-apply]')return wanted==='apply'?{dataset:{presetApply:id}}:null;
  if(asked==='.preset-row')return {querySelector:()=>({dataset:{presetApply:id}})};
  return asked===wanted?{}:null;
 }}});
 root.submit=name=>{root.$('.preset-name').value=name;return root.$('.preset-editor').listeners.submit({preventDefault(){}});};
 root.status=()=>root.$('.preset-status').textContent;
 return root;
}
// A preset server over the route's contract: one document, one ETag, one limit.
function presetServer(items=[]){
 const server={items,version:1,calls:[],fail:false};
 const answer=(status,body)=>new Response(JSON.stringify(body),{status,headers:{ETag:'"'+server.version+'"'}});
 server.fetch=async(url,options={})=>{
  const method=options.method||'GET',body=options.body?JSON.parse(options.body):null,id=String(url).split('/')[4];
  server.calls.push({url:String(url),method,headers:options.headers||{},body});
  if(server.fail)return answer(503,{error:'no'});
  if(method==='GET')return answer(200,{schemaVersion:1,presets:server.items});
  if(options.headers['If-Match']!=='"'+server.version+'"')return answer(412,{error:'Filter presets changed'});
  if(method==='POST'){if(server.items.length>=30)return answer(400,{error:'Too many filter presets'});server.items=[...server.items,{id:'n'+server.items.length,...body}];}
  else if(method==='PATCH')server.items=server.items.map(item=>item.id===id?{...item,...body}:item);
  else server.items=server.items.filter(item=>item.id!==id);
  server.version++;
  return answer(method==='POST'?201:200,{schemaVersion:1,presets:server.items});
 };
 return server;
}
const load=(fetch,extra='',names='Scenarios',globals={})=>new Function('fetch',...Object.keys(globals),moduleSource+extra+'\nreturn '+names+';')(fetch,...Object.values(globals));
const flush=async()=>{for(let i=0;i<10;i++)await new Promise(resolve=>setImmediate(resolve));};

// Each view lists only its page; the editor, the confirmations, the conflict and the shared limit.
{
 const server=presetServer([{id:'m',name:'Главный <b>',query:'started=1'},{id:'g',name:'Эфир',query:'page=guide&channel=one'},{id:'f',name:'Каталог',query:'page=films&crate=4'}]);
 const Scenarios=load(server.fetch),applied=[];
 let query='viewing=rewatch';
 const main=blockRoot(),films=blockRoot();
 const view=Scenarios.mount(main,{page:'main',getQuery:()=>query,apply:value=>{applied.push(value);},isCurrent:value=>value===query});
 const other=Scenarios.mount(films,{page:'films',getQuery:()=>'crate=3',apply:()=>'сообщение',isCurrent:()=>false});
 assert.equal(main.$('.preset-editor').hidden,true,'the editor is closed by default');
 await Scenarios.load();
 assert.deepEqual(view.items().map(item=>item.id),['m']);
 assert.deepEqual(other.items().map(item=>item.id),['f']);
 assert.match(main.$('.preset-list').innerHTML,/title="Главный &lt;b&gt;"/);
 assert.doesNotMatch(main.$('.preset-list').innerHTML,/<b>|Эфир|Каталог/);
 main.press('[data-preset-save]');
 assert.equal(main.$('.preset-editor').hidden,false);
 assert.equal(main.$('[data-preset-save]').hidden,true,'the editor owns the only save button while it is open');
 server.calls.length=0;
 await main.submit('   ');
 assert.equal(server.calls.length,0,'an empty name is not sent');
 assert.equal(main.status(),'Введи название сценария.');
 assert.equal(focused.at(-1),'.preset-name');
 main.$('.preset-editor').listeners.keydown({key:'Escape',preventDefault(){}});
 assert.equal(main.$('.preset-editor').hidden,true);
 assert.equal(main.status(),'');
 assert.equal(focused.at(-1),'[data-preset-save]');
 main.press('[data-preset-save]');
 await main.submit('  Вечер  ');
 assert.deepEqual(server.calls.at(-1).body,{name:'Вечер',query:'viewing=rewatch'});
 assert.equal(server.calls.at(-1).headers['If-Match'],'"1"');
 assert.match(main.$('.preset-list').innerHTML,/class="preset-row is-current"[^\n]*aria-current="true">Вечер/);
 films.press('[data-preset-save]');
 await films.submit('Оценка');
 assert.deepEqual(server.calls.at(-1).body,{name:'Оценка',query:'page=films&crate=3'},'a page scenario carries its page; the ETag of the other view\'s write is used');
 assert.equal(server.calls.at(-1).headers['If-Match'],'"2"');
 await main.list('apply','m');
 assert.deepEqual(applied,['started=1']);
 await films.list('apply','f');
 assert.equal(films.status(),'сообщение','a page may say something after applying');
 main.list('[data-preset-delete]','m');
 assert.match(main.$('.preset-list').innerHTML,/Удалить этот сценарий\?/);
 main.list('[data-preset-update]','m');
 assert.match(main.$('.preset-list').innerHTML,/Заменить сохранённые условия текущими\?/);
 await main.list('[data-preset-confirm="update"]','m');
 assert.equal(server.items.find(item=>item.id==='m').query,'viewing=rewatch');
 main.list('[data-preset-rename]','m');
 assert.equal(main.$('.preset-name').value,'Главный <b>');
 await main.submit('Другое');
 assert.deepEqual(server.calls.at(-1).body,{name:'Другое'});
 await main.list('[data-preset-confirm="delete"]','m');
 assert.equal(server.items.some(item=>item.id==='m'),false);
 // A write elsewhere: the list is read again and nothing is replayed.
 server.version=50;server.calls.length=0;
 assert.equal(await view.create('Позже'),false);
 assert.deepEqual(server.calls.map(call=>call.method),['POST','GET']);
 assert.match(main.status(),/другом устройстве/);
 // The limit is shared: it is reached while this page shows fewer.
 while(server.items.length<30)server.items.push({id:'x'+server.items.length,name:'x',query:'page=guide'});
 await Scenarios.load();
 assert.equal(await other.create('Ещё'),false);
 assert.equal(films.status(),'Лимит — 30 сценариев на все страницы вместе, он уже достигнут (здесь: 2). Удали ненужный здесь или на другой странице.');
 server.fail=true;
 const fresh=load(server.fetch),root=blockRoot();
 fresh.mount(root,{page:'guide',getQuery:()=>null,apply(){},isCurrent:()=>false});
 await fresh.load();
 assert.equal(root.status(),'Не удалось загрузить сценарии.');
 server.calls.length=0;
 root.press('[data-preset-save]');
 await root.submit('Рано');
 assert.equal(server.calls.length,0,'filters that cannot be read yet are not saved');
}

// AIR-1203: one floating menu; a click outside or Escape closes it, and a closed menu forgets its question.
{
 const listeners={},document={addEventListener(type,run){listeners[type]=run;}};
 const Scenarios=load(presetServer([{id:'a',name:'A',query:''}]).fetch,'','Scenarios',{document});
 const root=blockRoot();
 Scenarios.mount(root,{page:'main',getQuery:()=>'',apply(){},isCurrent:()=>false});
 await Scenarios.load();
 const menu=()=>{const summary={focused:0,focus(){this.focused++;}},inside={};return {open:true,summary,inside,contains:node=>node===inside,querySelector:selector=>selector==='summary'?summary:null};};
 const toggle=details=>root.$('.preset-list').listeners.toggle({target:details});
 const first=menu(),second=menu();
 toggle(first);
 listeners.pointerdown({target:first.inside});
 assert.equal(first.open,true,'a click inside keeps it');
 toggle(second);
 assert.equal(first.open,false,'one menu at a time');
 listeners.pointerdown({target:{}});
 assert.equal(second.open,false);
 const third=menu();
 toggle(third);
 let stopped=false;
 listeners.keydown({key:'Escape',preventDefault(){},stopPropagation(){stopped=true;}});
 assert.deepEqual([third.open,third.summary.focused,stopped],[false,1,true]);
 root.list('[data-preset-delete]','a');
 const asked=menu();
 toggle(asked);
 listeners.pointerdown({target:{}});
 root.$('.preset-list').innerHTML='';
 await Scenarios.load();
 assert.doesNotMatch(root.$('.preset-list').innerHTML,/Удалить этот сценарий/);
}

// A read answered late never restores an older list or ETag, and a conflict never joins a read asked before it.
{
 const server=presetServer([{id:'a',name:'A',query:''}]),gates=[];
 let holding=false;
 const Scenarios=load(async(url,options)=>{
  // The answer is what the server held when it was asked, however late it arrives.
  const answer=await server.fetch(url,options);
  if(holding&&!options?.method)await new Promise(resolve=>gates.push(resolve));
  return answer;
 });
 const root=blockRoot(),view=Scenarios.mount(root,{page:'main',getQuery:()=>'started=1',apply(){},isCurrent:()=>false});
 await Scenarios.load();
 holding=true;
 const stale=Scenarios.load();
 await flush();
 assert.equal(await view.create('B'),true);
 gates.shift()();await stale;
 assert.deepEqual(view.items().map(item=>item.name),['A','B'],'the list read before the write is dropped');
 assert.equal(await view.create('C'),true,'and so is its ETag');
 const before=Scenarios.load();
 await flush();
 server.version=40;server.items=[{id:'z',name:'Z',query:''}];server.calls.length=0;
 holding=false;
 assert.equal(await view.create('D'),false);
 assert.deepEqual(server.calls.map(call=>call.method),['POST','GET'],'a new read after the conflict');
 gates.shift()();await before;
 assert.deepEqual(view.items().map(item=>item.name),['Z']);
 assert.equal(await view.create('E'),true);
}

// «Фильмы»: filters only; applying keeps the search text and the order.
{
 const server=presetServer([{id:'f',name:'90-е',query:'page=films&cyfrom=1990&cyto=1999&cseen=yes'}]);
 const window={location:{href:'https://iptv.example/films?q=heat&csort=alphabetical&cwatch=1'}};
 const [Scenarios,CatalogSearch]=load(server.fetch,fs.readFileSync('public/catalog-search.js','utf8'),'[Scenarios,CatalogSearch]');
 const root=blockRoot(),controls=new Map();
 const panel={querySelector:selector=>selector==='[data-scenarios]'?root:controls.get(selector)||null};
 const search=CatalogSearch.create({panel,fetch:async()=>new Response('{}',{status:503}),href:()=>window.location.href,replace:url=>{window.location.href=new URL(url,window.location.href).href;},getQuery:()=>'heat',setTimeout:()=>0,clearTimeout(){}});
 search.bind();search.start();
 await Scenarios.load();
 root.press('[data-preset-save]');
 await root.submit('Только список');
 assert.equal(server.calls.at(-1).body.query,'page=films&cwatch=1','no search text and no order');
 await root.list('apply','f');
 const url=new URL(window.location.href);
 assert.deepEqual([url.searchParams.get('q'),url.searchParams.get('csort'),url.searchParams.get('cyfrom'),url.searchParams.get('cyto'),url.searchParams.get('cseen'),url.searchParams.get('cwatch')],['heat','alphabetical','1990','1999','yes',null]);
 assert.equal(search.model.sort,'alphabetical');
 assert.equal(search.model.query,'heat');
}

// «Программа»: the channel is part of the scenario; applying moves controls, address, storage and history together; a gone channel is kept out.
{
 const NOW=Date.now(),show=[[NOW/1000,NOW/1000+5400,0]];
 const index={state:'complete',epoch:'e',window:{fromMs:NOW-72*3600000,toMs:NOW+168*3600000},facts:{watchlist:'ok',watched:'ok'},categories:[],films:[['f',90,1,0]],
  channels:[{channelId:'a',name:'Alpha',category:null,shows:show},{channelId:'b',name:'Beta',category:null,shows:show}]};
 const server=presetServer([{id:'g',name:'Бета',query:'page=guide&watchlist=yes&channel=b'},{id:'z',name:'Пропал',query:'page=guide&watched=no&channel=gone'}]);
 const store=new Map();
 const window={scrollY:0,innerHeight:800,location:{pathname:'/guide',href:'https://x.test/guide?channel=a'},addEventListener(){},scrollTo(){},scrollBy(){},
  history:{state:null,replaceState(state,_title,url){this.state=state;window.location.href=new URL(url,window.location.href).href;}}};
 const node=()=>{const children=new Map(),listeners={};return {dataset:{},style:{},children:[],firstElementChild:null,textContent:'',listeners,
  querySelector(selector){if(!children.has(selector))children.set(selector,node());return children.get(selector);},querySelectorAll:()=>[],setAttribute(){},removeAttribute(){},addEventListener(type,run){listeners[type]=run;},insertBefore(){},contains:()=>false,focus(){}};};
 // Named channels and the first index can be held back.
 const held=new Map();
 const fetch=async(url,options)=>{
  if(url.startsWith('/api/ui/'))return server.fetch(url,options);
  for(const [part,gate] of held)if(url.includes(part))await gate;
  if(url.startsWith('/api/guide/index'))return new Response(JSON.stringify({...index,selected:url.endsWith('=gone')?{channelId:'gone',name:null,known:false}:null}));
  return new Response(JSON.stringify(url.startsWith('/api/guide/cards')?{epoch:'e',films:{}}:{contract:'channel-favourites/1',items:[]}));
 };
 const document={hidden:false,activeElement:null,addEventListener(){},createElement:()=>({content:{firstElementChild:node()}})};
 const source=fs.readFileSync('public/filters.js','utf8')+fs.readFileSync('public/guide-page.js','utf8');
 const [Scenarios,GuidePage]=load(fetch,source,'[Scenarios,GuidePage]',{window,document,setTimeout:()=>0,clearTimeout(){},localStorage:{getItem:key=>store.get(key)??null,setItem:(key,value)=>{store.set(key,value);}},CSS:{escape:value=>value}});
 const element=node(),find=element.querySelector,root=blockRoot();
 element.querySelector=selector=>selector==='.guide-feed'&&!element.innerHTML?null:selector==='[data-guide-scenarios]'?root:find(selector);
 GuidePage.show(element,{navigation:'push',url:new URL(window.location.href),hooks:{card:()=>'',select(){}}});
 await flush();
 assert.match(root.innerHTML,/Сохраняет фильтры и выбранный канал/);
 root.press('[data-preset-save]');
 await root.submit('Альфа');
 assert.equal(server.calls.at(-1).body.query,'page=guide&channel=a');
 await root.list('apply','g');
 await flush();
 assert.equal(new URL(window.location.href).searchParams.get('channel'),'b');
 assert.equal(store.get('guide.channel'),'b');
 assert.deepEqual(JSON.parse(store.get('guide.filters')),{watchlist:'yes',watched:'all'});
 assert.deepEqual(window.history.state.guide.filters,{watchlist:'yes',watched:'all'});
 assert.equal(element.querySelector('.guide-channel-name').textContent,'Beta');
 assert.equal(root.status(),'');
 await root.list('apply','z');
 await flush();
 assert.equal(new URL(window.location.href).searchParams.get('channel'),'b','the current channel stays');
 assert.equal(store.get('guide.channel'),'b');
 assert.deepEqual(JSON.parse(store.get('guide.filters')),{watchlist:'all',watched:'no'});
 assert.match(root.status(),/Канала из этого сценария больше нет/);

 // A later action of the owner wins over a scenario still waiting for the server.
 const press=(selector,target)=>element.listeners.click({button:0,preventDefault(){},target:{closest:asked=>asked===selector?target:null}});
 const reopen=()=>GuidePage.show(element,{navigation:'pop',url:new URL(window.location.href),hooks:{card:()=>'',select(){}}});
 for(const later of [
  ()=>press('[data-guide-filter] button',{value:'yes',closest:()=>({dataset:{guideFilter:'watched'}})}),
  ()=>press('[data-guide-channel]',{dataset:{guideChannel:'a'}}),
  reopen,
 ]){
  let release;
  held.set('=gone',new Promise(resolve=>{release=resolve;}));
  const pending=root.list('apply','z');
  await flush();
  later();
  await flush();
  const before=[window.location.href,store.get('guide.filters'),store.get('guide.channel')];
  release();await pending;await flush();
  assert.deepEqual([window.location.href,store.get('guide.filters'),store.get('guide.channel')],before);
  held.clear();
 }

 // Before the index is read a gone channel is still recognised.
 {
  const [Fresh,Page]=load(fetch,source,'[Scenarios,GuidePage]',{window,document,setTimeout:()=>0,clearTimeout(){},localStorage:{getItem:key=>store.get(key)??null,setItem:(key,value)=>{store.set(key,value);}},CSS:{escape:value=>value}});
  const screen=node(),lookup=screen.querySelector,block=blockRoot();
  screen.querySelector=selector=>selector==='.guide-feed'&&!screen.innerHTML?null:selector==='[data-guide-scenarios]'?block:lookup(selector);
  window.location.href='https://x.test/guide?channel=a';window.history.state=null;store.set('guide.channel','a');
  let release;
  held.set('/api/guide/index?channel=a',new Promise(resolve=>{release=resolve;}));
  Page.show(screen,{navigation:'push',url:new URL(window.location.href),hooks:{card:()=>'',select(){}}});
  await Fresh.load();
  const pending=block.list('apply','z');
  await flush();
  assert.equal(new URL(window.location.href).searchParams.get('channel'),'a','nothing is applied before the index');
  release();held.clear();await pending;await flush();
  assert.equal(new URL(window.location.href).searchParams.get('channel'),'a');
  assert.equal(store.get('guide.channel'),'a');
  assert.match(block.status(),/Канала из этого сценария больше нет/);
 }
}


const nodes=new Map();
function el(selector){
 if(!nodes.has(selector))nodes.set(selector,{selector,innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,dataset:{},style:{},classList:{toggle(){},add(){},remove(){},contains(){return false;}},setAttribute(){},getAttribute(){return null;},removeAttribute(){},addEventListener(){},focus(){},scrollIntoView(){},closest(){return null;},contains(){return false;},querySelector(){return null;},querySelectorAll(){return [];}});
 return nodes.get(selector);
}
const calls=[];
const document={
 hidden:false,addEventListener(){},removeEventListener(){},
 querySelector:selector=>el(selector),
 querySelectorAll:()=>[],
};
const window={
 scrollY:0,scrollTo(){},addEventListener(){},removeEventListener(){},
 location:{href:'https://iptv.example/?genre=%D0%94%D1%80%D0%B0%D0%BC%D0%B0&ref=keep'},
 history:{state:null,replaceState(_state,_title,url){window.location.href=new URL(url,window.location.href).href;}},
 matchMedia(){return {matches:false};},innerWidth:1200,innerHeight:800,
};
let etag='"none"';
const context=vm.createContext({Date,Intl,URL,URLSearchParams,Set,Map,document,window,console,fetch(url,options){
 calls.push({url:String(url),method:options?.method||'GET',headers:options?.headers||{},body:options?.body||''});
 if(String(url)==='/api/ui/filter-presets'&&(!options?.method||options.method==='GET'))return new Response(JSON.stringify({schemaVersion:1,presets:[{id:'11111111-1111-4111-8111-111111111111',name:'С сервера',query:'started=1'},{id:'33333333-3333-4333-8333-333333333333',name:'Эфир',query:'page=guide&channel=one'},{id:'44444444-4444-4444-8444-444444444444',name:'Каталог',query:'page=films&crate=4'}]}),{status:200,headers:{ETag:etag}});
 const saved=JSON.parse(options.body);
 return new Response(JSON.stringify({schemaVersion:1,presets:[{id:'22222222-2222-4222-8222-222222222222',name:saved.name,query:saved.query}]}),{status:201,headers:{ETag:'"1"'}});
}});
vm.runInContext(moduleSource+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),context);
const run=code=>vm.runInContext(code,context);
run('urlReady=true;state.viewing="rewatch";state.minPrediction=4;state.execution.pace.add("fast");state.execution.decision_logic.add("unknown")');
assert.equal(run('presetQuery()'),'execution=pace%3Afast&viewing=rewatch&prediction=4');
run('applyPresetQuery("started=1&execution=pace:unknown&execution=pace:fast&token=secret")');
assert.equal(run('state.startedOnly'),true);
assert.equal(run('state.viewing'),'any');
assert.equal(run('state.minPrediction'),null);
assert.equal(run('state.genres.size'),0);
assert.equal(run('state.execution.pace.has("fast")'),true);
assert.equal(run('state.execution.pace.has("unknown")'),false);
assert.match(window.location.href,/ref=keep/);
assert.match(window.location.href,/started=1/);
assert.doesNotMatch(window.location.href,/genre=/);
assert.doesNotMatch(window.location.href,/unknown/);
assert.doesNotMatch(window.location.href,/token=/);
// The main page's own block: its query is the canonical address state.
context.blockRoot=blockRoot();
run('const query=document.querySelector;document.querySelector=selector=>selector==="#presets"?blockRoot:query(selector);mountPresets();state.viewing="rewatch";state.startedOnly=false;state.minPrediction=4;state.execution.pace.clear();state.execution.pace.add("fast")');
await run('loadPresets()');
assert.deepEqual(run('presetView.items().map(item=>item.name)').join(),'С сервера','AIR-1106: presets of other pages are not listed on the main page');
calls.length=0;
await run('presetView.create("Пересмотр 4.0+")');
assert.deepEqual(JSON.parse(calls[0].body),{name:'Пересмотр 4.0+',query:'execution=pace%3Afast&viewing=rewatch&prediction=4'});
console.log('Filter preset UI: shared block, page scopes, limit, conflict, escaped names and applying on the three pages passed');
