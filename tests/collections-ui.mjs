// AIR-1263: public/film-lists.js (autosave, «Сохранено» only after success, restore and retry, the filter selection) with a fake server, and the main page's
// address and scenario keys of the collections filter. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../public/film-lists.js',import.meta.url),'utf8');
const dialog={open:false,innerHTML:'',showModal(){this.open=true;},close(){this.open=false;},contains:()=>false};
const handlers={};
const document={hidden:false,activeElement:null,querySelector:selector=>selector==='#film-lists-dialog'?dialog:null,addEventListener:(type,fn)=>{handlers[type]=fn;}};
// The server: one Film, two lists. `fail` refuses the next write; `lost` writes and then loses the reply.
const server={a:'not_member',b:'excluded_local',global:false,provenance:{a:false,b:true},fail:false,lost:false,down:false},posts=[];
const answer=(status,body)=>({ok:status===200,status,json:async()=>body});
const fetch=async(url,init)=>{
 if(server.down)return answer(503,{});
 if(init?.method==='POST'){
  const body=JSON.parse(init.body);posts.push(body);
  assert.equal(init.headers['X-IPTV-Admin-Action'],'collections');
  if(server.fail){server.fail=false;return answer(503,{});}
  const key=body.collectionId?.split(':')[1];
  if(body.action==='add'){server.provenance[key]=true;server[key]=server[key]==='excluded_local'?'excluded_local':'active';}
  if(body.action==='restore')server[key]=server.provenance[key]?'active':'not_member';
  if(body.action==='exclude')server[key]='excluded_local';
  if(body.action==='exclude_global')server.global=true;
  if(body.action==='restore_global')server.global=false;
  if(server.lost){server.lost=false;throw new Error('lost');}
  return answer(200,{changed:true,visibility:server[key]});
 }
 if(url.startsWith('/api/collections/film?'))return answer(200,{filmId:'film:x',globallyExcluded:server.global,removed:false,collections:[{id:'collection:a',name:'A <b>',state:server.a},{id:'collection:b',name:'B',state:server.b}]});
 const chosen=new URL(url,'https://iptv.local').searchParams.getAll('collection');
 return answer(200,{collections:[{id:'collection:a',name:'A <b>'},{id:'collection:b',name:'B'}],ids:chosen.includes('collection:a')?['tmdb_1','film:x']:[]});
};
let journalReads=0;
const context={loadEvents:()=>journalReads++,fetch,document,URL,URLSearchParams,console,setTimeout:()=>0,clearTimeout(){}};
vm.createContext(context);
vm.runInContext(source+';globalThis.FilmLists=FilmLists;',context);
const lists=context.FilmLists,settle=async()=>{for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};
let changes=0;lists.onChange(()=>changes++);
lists.start();await settle();

// ---- the filter selection ----
const chosen=new Set(['collection:a']);
assert.equal(lists.status(new Set()),null,'no selection, no restriction');
assert.equal(lists.matches(new Set(),['anything']),true);
assert.equal(lists.status(chosen),'loading');
assert.equal(lists.matches(chosen,['tmdb_1']),false,'nothing matches before the answer');
await settle();
assert.equal(lists.status(chosen),null);
assert.deepEqual([lists.matches(chosen,['film:x']),lists.matches(chosen,['tmdb_1']),lists.matches(chosen,['tmdb_2'])],[true,true,false]);
assert.deepEqual(Array.from(lists.options(new Set(['collection:gone'])),item=>item.label),['A <b>','B','Удалённый список'],'a deleted chosen list stays uncheckable');
server.down=true;
assert.equal(lists.status(new Set(['collection:b'])),'loading');await settle();
assert.equal(lists.status(new Set(['collection:b'])),'unavailable');
server.down=false;

// ---- the Film page ----
lists.ensure('film:x');await settle();
assert.equal(lists.line('film:x'),'','no active list: no line');
lists.open();await settle();
assert.equal(dialog.open,true);
const toast=()=>/film-lists-toast" role="status">Сохранено</.test(dialog.innerHTML),checked=id=>new RegExp(`data-collection="collection:${id}" checked`).test(dialog.innerHTML);
assert.equal(toast(),false);
await lists.save('collection:a',true);await settle();
assert.deepEqual(posts.map(post=>post.action),['add'],'an addition records the owner\'s own provenance');
assert.ok(toast()&&checked('a'));
assert.equal(journalReads,1,'a saved change reads the Events journal');
assert.match(lists.line('film:x'),/В списках:<\/span> <ul class="film-lists"><li><a href="\/collections\/collection%3Aa">A &lt;b&gt;</,'the header line follows a saved change');
assert.match(dialog.innerHTML,/Управление списками[\s\S]*Входит в списки: 1 из 2/);
assert.doesNotMatch(dialog.innerHTML,/сохраняются автоматически/);
// The search is by part of the name, whatever the case, and survives a repaint.
lists.search('a <');await lists.save('collection:a',true);await settle();
assert.match(dialog.innerHTML,/<li data-name="B" hidden>/);assert.match(dialog.innerHTML,/<li data-name="A &lt;b&gt;"><label>/);assert.match(dialog.innerHTML,/value="a &lt;"/);
lists.search('zzz');await lists.save('collection:a',true);await settle();assert.match(dialog.innerHTML,/<p class="film-lists-none">Ничего не найдено/);
lists.search('');posts.length=1;
// Unchecking is a local exclusion; checking a recommended one again only restores it.
posts.length=0;
await lists.save('collection:a',false);await settle();
await lists.save('collection:b',true);await settle();
assert.deepEqual(posts.map(post=>post.action),['exclude','restore']);
// A refused write: no «Сохранено», the box returns to the stored state, «Повторить» saves.
server.fail=true;posts.length=0;
await lists.save('collection:a',true);await settle();
assert.equal(toast(),false);assert.equal(checked('a'),false);assert.equal(journalReads,5,'a refused write reads no journal');
assert.match(dialog.innerHTML,/Не удалось сохранить\. <button[^>]*data-film-lists="retry" data-collection="collection:a"/);
handlers.click({target:{closest:()=>({dataset:{filmLists:'retry',collection:'collection:a'}})}});await settle();
assert.ok(toast()&&checked('a'));assert.doesNotMatch(dialog.innerHTML,/Не удалось сохранить/);
// A lost reply is not a success; the box shows what is stored.
server.lost=true;
await lists.save('collection:a',false);await settle();
assert.equal(toast(),false);assert.equal(checked('a'),false);assert.match(dialog.innerHTML,/Не удалось сохранить/);
// A global exclusion: boxes are locked until it is lifted.
await lists.save('global',true);await settle();
assert.match(dialog.innerHTML,/Фильм исключён из всех списков[\s\S]*data-film-lists="restore-global"/);
assert.match(dialog.innerHTML,/type="checkbox" data-collection="collection:b" disabled/);
assert.equal(lists.line('film:x'),'','excluded everywhere: no line');
assert.match(dialog.innerHTML,/Входит в списки: 0 из 2/);
await lists.save('global',false);await settle();
assert.match(dialog.innerHTML,/type="checkbox" data-collection="collection:b" checked>/);
// Another Film closes the popup; an unknown list is an error, never an empty one.
server.down=true;
lists.ensure('film:y');await settle();
assert.equal(dialog.open,false);
assert.match(lists.line('film:y'),/В списках:[\s\S]*не удалось прочитать[\s\S]*Повторить/,'an unread membership is never shown as none');
assert.equal(lists.line(''),'');
assert.match(lists.button(''),/ disabled>/);
assert.ok(changes>0);

// ---- the popup never shows a state it did not confirm: held, failed, superseded and out-of-order reads and writes ----
{
 const tick=async()=>{for(let i=0;i<10;i++)await new Promise(resolve=>setImmediate(resolve));};
 async function world(){
  const stored={a:false,b:false,global:false},reads=[],writes=[];
  const node={open:false,innerHTML:'',showModal(){this.open=true;},close(){this.open=false;},contains:()=>false};
  const held=(url,init)=>new Promise(resolve=>{
   if(init?.method==='POST'){
    const body=JSON.parse(init.body),key=body.collectionId?.split(':')[1];
    writes.push(ok=>{
     if(ok){if(!key)stored.global=body.action==='exclude_global';else stored[key]=body.action!=='exclude';}
     resolve(answer(ok?200:503,{visibility:stored[key]?'active':'excluded_local'}));
    });
   }else if(url.startsWith('/api/collections/film?')){
    const data={globallyExcluded:stored.global,removed:false,collections:['a','b'].map(key=>({id:'collection:'+key,name:key,state:stored[key]?'active':'not_member'}))};
    reads.push(ok=>resolve(answer(ok?200:503,data)));
   }else resolve(answer(200,{collections:[],ids:[]}));
  });
  const context={fetch:held,document:{querySelector:()=>node,activeElement:null,addEventListener(){}},console,setTimeout:()=>0,clearTimeout(){}};
  vm.createContext(context);vm.runInContext(source+';globalThis.FilmLists=FilmLists;',context);
  const api=context.FilmLists;
  api.ensure('film:x');reads.shift()(true);await tick();api.open();reads.shift()(true);await tick();
  const run=async(queue,index,ok=true)=>{queue.splice(index,1)[0](ok);await tick();};
  return {api,node,stored,reads,writes,
   write:(index=0,ok=true)=>run(writes,index,ok),read:(index=0,ok=true)=>run(reads,index,ok),
   box:key=>new RegExp(`data-collection="collection:${key}"( checked)?`).exec(node.innerHTML)?.[1]?true:node.innerHTML.includes(`data-collection="collection:${key}"`)?false:'unknown',
   toast:()=>node.innerHTML.includes('>Сохранено<'),unread:()=>node.innerHTML.includes('Не удалось прочитать списки'),failed:()=>node.innerHTML.includes('Не удалось сохранить')};
 }
 const table=[
  ['the read back fails',async w=>{w.api.save('collection:a',true);await w.write();await w.read(0,false);},{a:'unknown',toast:false,unread:true}],
  ['two boxes, the first read back superseded, the second fails',async w=>{w.api.save('collection:a',true);w.api.save('collection:b',true);await w.write();await w.write();await w.read(0);assert.equal(w.toast(),false,'a superseded read confirms nothing');await w.read(0,false);},{a:'unknown',b:'unknown',toast:false,unread:true}],
  ['reads answer out of order',async w=>{w.api.save('collection:a',true);w.api.save('collection:b',true);await w.write();await w.write();await w.read(1);await w.read(0);},{a:true,b:true,toast:true}],
  ['writes answer out of order',async w=>{w.api.save('collection:a',true);w.api.save('collection:b',true);await w.write(1);await w.read(0);await w.write(0);await w.read(0);},{a:true,b:true,toast:true}],
  ['one write fails, the other saves',async w=>{w.api.save('collection:a',true);w.api.save('collection:b',true);await w.write(0,false);await w.write(0);await w.read(0);await w.read(0);},{a:false,b:true,failed:true}],
  ['write and read both fail, then a retry of the read',async w=>{w.api.save('collection:a',true);await w.write(0,false);await w.read(0,false);assert.ok(w.unread());w.api.open();await w.read(0);},{a:false,toast:false,failed:true}],
  ['the popup is closed before the failure arrives',async w=>{w.api.save('collection:a',true);w.api.close();await w.write(0,false);await w.read(0);w.api.open();await w.read(0);},{a:false,failed:true}],
  ['another Film and back while the write is pending: the fresh read came before the write',async w=>{w.api.save('collection:a',true);w.api.ensure('film:y');await w.read(0);w.api.ensure('film:x');await w.read(0);w.api.open();await w.read(0);assert.equal(w.box('a'),false);await w.write();await w.read(0);},{a:true,toast:false}],
  ['global exclusion, read back fails',async w=>{w.api.save('global',true);await w.write();await w.read(0,false);},{a:'unknown',toast:false,unread:true}],
  ['global restore, read back fails',async w=>{w.api.save('global',true);await w.write();await w.read();w.api.save('global',false);await w.write();await w.read(0,false);},{a:'unknown',toast:false,unread:true}],
 ];
 for(const [name,steps,want] of table){
  const w=await world();await steps(w);
  for(const [key,value] of Object.entries(want))assert.equal(key==='a'||key==='b'?w.box(key):w[key](),value,name+': '+key);
 }
}
// ---- the main page: the address, the saved scenario and the reset know the choice ----
const app=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
assert.match(app,/const APP_QUERY_KEYS = \[[^\]]*'collection'/);
assert.match(fs.readFileSync(new URL('../public/filter-memory.js',import.meta.url),'utf8'),/main:\{keys:\[[^\]]*'collection'/);
assert.match(fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8'),/film-lists\.js"><\/script>\s*[\s\S]*app\.js/);
assert.match(app,/finally\{findsLoading=false;if\(findsListsStale\)loadCatalog\(\);\}/,'a Finds read overtaken by a membership change is repeated');
assert.doesNotMatch(fs.readFileSync(new URL('../public/guide-page.js',import.meta.url),'utf8'),/FilmLists|'collection'/,'«Программа» has no collection filter');
// ---- the facet: counts of unique Films of the Home selection, zero hidden, unknown never zero ----
{
 const block=app.slice(app.indexOf('let listsFinds='),app.indexOf('// The sidebar pickers (`ccountries`'));
 const names=[{value:'a',label:'А'},{value:'b',label:'Б'},{value:'none',label:'Пусто'},{value:'z',label:'Я'}];
 const answers={capped:false},asked=[];
 const context={URL,state:{lists:new Set(),anticipatedOnly:false},openFacets:new Set(['lists']),report:{runId:'run'},renderFacet(){},
  FilmLists:{options:()=>names,facet:()=>({status:'ready',version:context.version||1,members:new Map([['a',['f1','f2']],['b',['f2','f3']],['none',['f9']],['z',['f1','f2','f3']]]),aliases:new Map([['lid1','f1'],['lid2','f2'],['tmdb_2','f2'],['tmdb_3','f3']])})},
  findsContext:()=>({valid:true}),anticipatedState:()=>'ready',rarityGap:()=>false,catalogAvailableUrl:()=>'/api/catalog/available?genre=x&collection=a',
  fetchUserRead:async url=>{context.asked=url;asked.push(url);const second=url.includes('facetOffset=80');return {ok:true,json:async()=>({capped:answers.capped&&!second,next:80,programmeRunId:'run',films:[{id:second?'tmdb_3':'tmdb_2'},...(answers.capped?[]:[{id:'tmdb_3'}])]})};},
  heavyTurn:(key,load)=>load(),nowMs:()=>0,findsScope:()=>null,watchlistIdentities:()=>({}),findsEligible:()=>true,findsMatchesContext:()=>true,
  filmsMatching:except=>{assert.equal(except,'lists');return [{id:'lid1'},{id:'lid2'},{id:'other'}];},inSelectedScope:()=>true,anticipationIds:film=>[film.id]};
 vm.createContext(context);vm.runInContext(block,context);
 const items=()=>Array.from(context.listFacetItems(),item=>[item.value,item.count]);
 assert.deepEqual(items(),[['a',undefined],['b',undefined],['none',undefined],['z',undefined]],'while the Finds are read: no numbers, nothing hidden');
 await settle();
 assert.equal(context.asked,'/api/catalog/available?genre=x&facet=collections','the own choice is left out');
 assert.deepEqual(items(),[['z',3],['a',2],['b',2]],'unique Films of cards and Finds; zero is hidden');
 context.state.lists=new Set(['none']);
 assert.deepEqual(items().at(-1),['none',0],'a chosen list stays');
 // A membership change reads the Finds again; a capped read goes on page by page, so nothing is cut.
 context.state.lists=new Set();asked.length=0;context.version=2;answers.capped=true;
 context.listFacetItems();await settle();
 assert.deepEqual(asked,['/api/catalog/available?genre=x&facet=collections','/api/catalog/available?genre=x&facet=collections&facetOffset=80']);
 assert.deepEqual(items(),[['z',3],['a',2],['b',2]]);
 context.fetchUserRead=async()=>({ok:false});context.version=3;context.listFacetItems();await settle();
 assert.deepEqual(items().map(item=>item[1]),[undefined,undefined,undefined,undefined],'an unread page counts nothing');
}
assert.match(app,/facetChip\(item,selected\.has\(item\.value\),dimension,kind!=='lists'\)/,'no check mark on a list chip');
console.log('collections-ui: ok');

// ---- the Film page header (AIR-1263): no row of the header may keep a browser margin or take a gap while empty ----
{
 const read=name=>fs.readFileSync(new URL('../public/'+name,import.meta.url),'utf8');
 const html=read('index.html'),css=read('styles.css').replace(/\/\*[\s\S]*?\*\//g,'');
 const hero=html.slice(html.indexOf('<div class="film-hero-copy">'),html.indexOf('<div class="film-columns">'));
 const rules=[...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([,selectors,body])=>({selectors:selectors.split(',').map(s=>s.trim()),body}));
 const has=(selector,declaration)=>rules.some(rule=>rule.selectors.includes(selector)&&rule.body.split(';').includes(declaration));
 for(const parent of ['.film-hero-copy','.film-facts-line']){
  assert.ok(has(parent+'>*','margin-block:0'),parent+': every child loses its vertical margins');
  assert.ok(has(parent+'>:empty','display:none'),parent+': an empty child takes no place');
 }
 // No later id rule may give a header row its own vertical margin back.
 const ids=[...hero.matchAll(/id="(film-[\w-]+)"/g)].map(match=>match[1]);
 assert.ok(ids.includes('film-screen-other')&&ids.includes('film-screen-lists'));
 for(const rule of rules)if(rule.selectors.some(selector=>ids.some(id=>new RegExp('^#'+id+'(:[\\w-]+)?$').test(selector))))assert.doesNotMatch(rule.body,/(^|;)margin(-top|-bottom|-block)?:/,rule.selectors.join(','));
}
