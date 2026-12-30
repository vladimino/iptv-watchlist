// AIR-586 review: the four large reads of the page (programme, view, Finds, footer) take one shared turn wherever they are called from. The first load, a
// live refresh started by focus or visibility while the first load is still running, and the cold-failure retry must never put two of them in flight at
// once: together they land in one Worker isolate and exceed its memory limit. This runs the real `init()` with the first programme read failing, holds the
// first view read open, fires focus, visibility and the cold retry meanwhile, and checks that at most one large read is ever in flight, that a loader
// already waiting is shared (not queued twice), and that the page recovers.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped as scopedAvailability} from '../scripts/bundle-scope.mjs';

const listeners={document:new Map(),window:new Map()};
const add=(map,type,fn)=>{const list=map.get(type)||[];list.push(fn);map.set(type,list);};
const nodes=new Map();
function el(selector){
 if(!nodes.has(selector))nodes.set(selector,{selector,innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,scrollTop:0,dataset:{},style:{},classList:{toggle(){},add(){},remove(){},contains(){return false;}},setAttribute(){},getAttribute(){return null;},removeAttribute(){},addEventListener(){},removeEventListener(){},focus(){},scrollIntoView(){},closest(){return null;},contains(){return false;},querySelector(sel){return el(selector+' '+sel);},querySelectorAll(){return [];}});
 return nodes.get(selector);
}
const document={hidden:false,addEventListener(type,fn){add(listeners.document,type,fn);},removeEventListener(){},querySelector:el,querySelectorAll(){return [];}};
const window={scrollY:0,scrollTo(){},addEventListener(type,fn){add(listeners.window,type,fn);},removeEventListener(){},location:{href:'https://iptv.example/'},history:{state:null,replaceState(_s,_t,url){window.location.href=new URL(url,window.location.href).href;}}};

const HEAVY=new Set(['/api/programme','/api/enrichment/view','/api/catalog/available','/api/enrichment/footer/status']);
const urls=[],pending=[],calls=[],timers=[],aborted=[];
let castAnswer=null,heavyInFlight=0,maxHeavyInFlight=0,programmeFailures=1;
const programme={updatedAt:'2026-10-18T12:00:00Z',publishedAt:'2026-10-18T12:00:00Z',window:{from:Date.parse('2026-10-15T12:00:00Z'),to:Date.parse('2026-10-19T12:00:00Z')},films:[{id:'film-1',title:'Первый',original:'First',year:2020,runtime:100,genres:['Драма'],shows:[]}],people:{directors:[],actors:[]}};
function payload(path){
 if(path==='/api/programme')return programme;
 if(path==='/api/enrichment/view')return {profile:null,films:{}};
 if(path==='/api/catalog/available')return {programmeRunId:'run',pinned:true,films:[]};
 if(path==='/api/enrichment/footer/status')return {profile:null,coverage:null,predictions:null};
 if(path==='/api/events')return {events:[],cursor:null};
 if(path==='/api/started')return {ids:[]};
 if(path==='/api/ui/filter-presets')return {presets:[]};
 return {};
}
const newPage=()=>{const context=vm.createContext({
 Date,Intl,URL,URLSearchParams,Set,Map,Promise,JSON,console,document,window,AbortController,
 setInterval(){return 1;},clearInterval(){},
 setTimeout(fn,ms){timers.push({fn,ms});return timers.length;},clearTimeout(){},
 fetch(url,init){
  const path=String(url).split('?')[0];
  calls.push(path);urls.push(String(url));
  const heavy=HEAVY.has(path);
  if(heavy){heavyInFlight++;maxHeavyInFlight=Math.max(maxHeavyInFlight,heavyInFlight);}
  // As a browser does: an aborted request rejects and is no longer open.
  return new Promise((resolve,reject)=>{let open=true;const item={path,finish(){
   if(!open)return;open=false;
   if(heavy)heavyInFlight--;
   const fail=path==='/api/programme'&&programmeFailures>0&&programmeFailures--;
   resolve({ok:!fail,status:fail?503:200,headers:{get(){return null;}},json:async()=>fail?{}:String(url).includes('cast=only')?castAnswer:payload(path)});
  }};
  pending.push(item);
  init?.signal?.addEventListener('abort',()=>{if(!open)return;open=false;if(heavy)heavyInFlight--;aborted.push(path);const at=pending.indexOf(item);if(at>=0)pending.splice(at,1);reject(Object.assign(new Error('aborted'),{name:'AbortError'}));},{once:true});
  });
 },
});
vm.runInContext(scopedAvailability('src/domain/film-availability.js','FilmAvailability')+'\n'+scopedAvailability('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),context);
 return context;};
const context=newPage();
const run=code=>vm.runInContext(code,context);
const tickOver=()=>new Promise(resolve=>setImmediate(resolve));
// Answer every open request except the ones `hold` keeps open, then let the page react.
async function step(hold=()=>false){for(const item of pending.splice(0)){if(hold(item.path))pending.push(item);else item.finish();}await tickOver();}

const started=run('init()');
await tickOver();
assert.deepEqual(calls.filter(path=>HEAVY.has(path)),['/api/programme'],'the first load starts with the programme alone');
// The first programme read fails (503): the cold path, which arms the 5 s retry and goes on with the other large reads.
const holdView=path=>path==='/api/enrichment/view';
await step(holdView);
for(let i=0;i<5;i++)await step(holdView);
await started;
assert.equal(el('#result-count').textContent,'Программа временно недоступна');
assert.ok(timers.some(timer=>timer.ms===5000),'a cold failure arms one quick retry');
// Hold the first view read open while the tab gets focus and becomes visible again, and the cold retry fires.
assert.deepEqual(calls.filter(path=>HEAVY.has(path)),['/api/programme','/api/enrichment/view'],'the view is in flight, Finds and the footer wait for their turn');
assert.equal(run('loadCatalog()===loadCatalog()'),true,'a loader already waiting for its turn is shared, not queued twice');
listeners.window.get('focus')[0]();
listeners.document.get('visibilitychange')[0]();
for(const timer of timers.filter(timer=>timer.ms===5000))timer.fn();
for(let i=0;i<5;i++)await step(holdView);
assert.equal(maxHeavyInFlight,1,'the refresh and the retry do not start a large read while the first view read is open');
assert.deepEqual(calls.filter(path=>HEAVY.has(path)),['/api/programme','/api/enrichment/view'],'they wait for the turn');
// Release everything and let both the first load and the refresh settle.
for(let i=0;i<200&&(pending.length||run('heavyActive')>0||run('liveRunning')||run('livePending')||run('liveCoalesced'));i++)await step();
assert.equal(maxHeavyInFlight,1,'never two large reads at once, from the first load to the end of the refresh');
assert.equal(run('programmeReady'),true,'the retry restored the programme');
assert.equal(run('films[0].title'),'Первый');
assert.notEqual(el('#result-count').textContent,'Программа временно недоступна');
const heavy=calls.filter(path=>HEAVY.has(path));
assert.equal(heavy[0],'/api/programme');
assert.ok(heavy.filter(path=>path==='/api/programme').length>=2,'the failed first read and the retry');
assert.ok(heavy.indexOf('/api/catalog/available')>heavy.indexOf('/api/enrichment/view'),'Finds after the view of the first load');
assert.equal(run('heavyActive'),0);
// Neither the retry nor the refresh reads the footer before its pause.
assert.equal(calls.includes('/api/enrichment/footer/status'),false,'the footer waits for its pause under a failed load too');
timers.find(timer=>timer.ms===8000).fn();
for(let i=0;i<200&&(pending.length||run('heavyActive')>0);i++)await step();

// A large read that hangs: after HEAVY_TURN_MAX_MS its turn cancels it (the request is aborted, not abandoned), and the next large read starts only after
// the cancelled one has settled. The page then goes on and recovers on the next refresh.
{
 const before=calls.length;maxHeavyInFlight=0;
 const turnTimers=()=>timers.filter(timer=>timer.ms===60000);
 const armed=turnTimers().length;
 const refresh=run('runLiveRefresh()');
 for(let i=0;i<10;i++)await step(holdView);
 const asked=()=>calls.slice(before).filter(path=>HEAVY.has(path));
 assert.deepEqual(asked(),['/api/programme','/api/enrichment/view'],'the view hangs; Finds and the footer wait');
 assert.ok(turnTimers().length>armed,'each turn arms its bound');
 for(const timer of turnTimers().slice(armed))timer.fn();
 await tickOver();
 assert.deepEqual(aborted,['/api/enrichment/view'],'the hung read is cancelled');
 for(let i=0;i<200&&(pending.length||run('heavyActive')>0||run('liveRunning')||run('livePending'));i++)await step();
 await refresh;
 assert.equal(maxHeavyInFlight,1,'the next large read starts only after the cancelled one settled');
 assert.deepEqual(asked(),['/api/programme','/api/enrichment/view','/api/catalog/available',...Array(2).fill('/api/enrichment/footer/status')],'the footer reads its two refresh parts one after another');
 assert.equal(run('enrichmentUnavailable'),true,'the cancelled view counts as a failed read');
 assert.equal(run('films[0].title'),'Первый','the programme on screen is kept');
 const recovered=run('runLiveRefresh()');
 for(let i=0;i<200&&(pending.length||run('heavyActive')>0||run('liveRunning')||run('livePending'));i++)await step();
 await recovered;
 assert.equal(run('enrichmentUnavailable'),false,'the next refresh recovers the view');
 assert.equal(maxHeavyInFlight,1);
}
// The list is installed before its cast arrives; the cast read takes its own turn, and a later refresh keeps the names on screen.
{
 assert.ok(urls.includes('/api/programme?catalog=none&cast=defer'),'the list is asked without the cast');
 programme.castDeferred=true;programme.updatedAt='2026-10-18T13:00:00Z';programme.personReader={mode:'canonical',generation:1};// as the server: a deferred list carries the fence
 castAnswer={films:[{id:'film-1',directors:[{id:'d1',name:'Режиссёр'}],actors:[{id:'a1',name:'Актёр'}]}],personReader:{mode:'canonical',generation:1}};
 const settle=async hold=>{for(let i=0;i<200&&(pending.length||run('heavyActive')>0||run('liveRunning')||run('livePending'));i++){await step(hold);if(hold&&pending.length&&pending.every(item=>hold(item.path)))break;}};
 const load=run('loadProgramme()');
 await settle(path=>path==='/api/programme'&&urls.at(-1).includes('cast=only'));
 await load;
 assert.equal(run('report.updatedAt'),'2026-10-18T13:00:00Z','the list is installed while the cast read is still open');
 assert.equal(run('films[0].actors?.length||0'),0);
 await settle();
 assert.equal(run('films[0].actors[0].name'),'Актёр');
 assert.equal(run('peopleSources.directors[0].name'),'Режиссёр');
 assert.equal(run('report.personReader.mode'),'canonical');
 assert.ok(urls.includes('/api/programme?cast=only&ids=film-1'));
 assert.equal(maxHeavyInFlight,1,'the cast read shares the one turn');
 programme.updatedAt='2026-10-18T14:00:00Z';
 const again=run('loadProgramme()');
 await settle(path=>path==='/api/programme'&&urls.at(-1).includes('cast=only'));
 await again;
 assert.equal(run('films[0].actors[0].name'),'Актёр','a refresh keeps the names read before');
 await settle();
 run("window.location.href='https://iptv.example/?actor=a1'");
 assert.equal(run('programmeUrl()'),'/api/programme?catalog=none','a person filter reads the whole answer at once');
 // The names of a whole answer are kept: the deferred list that follows it (the filter cleared, a film opened) does not drop them.
 delete programme.castDeferred;programme.updatedAt='2026-10-18T15:00:00Z';programme.personReader={mode:'canonical',generation:1};
 programme.films[0].actors=[{id:'a2',name:'Новый'}];
 const whole=run('loadProgramme()');await settle();await whole;
 run("window.location.href='https://iptv.example/'");
 programme.castDeferred=true;programme.updatedAt='2026-10-18T16:00:00Z';delete programme.films[0].actors;
 const deferred=run('loadProgramme()');
 await settle(path=>path==='/api/programme'&&urls.at(-1).includes('cast=only'));
 await deferred;
 assert.equal(run('films[0].actors[0].name'),'Новый','the list after a whole answer keeps its names');
 // A cast read that finds the person mode moved holds no names and changes nothing.
 castAnswer={films:[{id:'film-1'}]};
 await settle();
 assert.equal(run('films[0].actors[0].name'),'Новый');
}
// AIR-993: a page opened on a film reads the rest of the main page only after it has stayed open, or when it is left for the main page.
const store=new Map();window.localStorage={getItem:key=>store.get(key)??null,setItem:(key,value)=>{store.set(key,value);}};
for(const leave of [false,true]){
 store.clear();
 for(const list of [calls,pending,timers,urls])list.length=0;heavyInFlight=0;programmeFailures=0;nodes.clear();
 window.location.href='https://iptv.example/film/film-1';
 programme.castDeferred=true;programme.personReader={mode:'canonical',generation:1};castAnswer={films:[{id:'film-1',directors:[],actors:[]}],personReader:{mode:'canonical',generation:1}};
 const castReads=()=>urls.filter(url=>url.includes('cast=only')).length;
 const page=newPage(),tick=async()=>{for(let i=0;i<8;i++){for(const item of pending.splice(0))item.finish();await tickOver();}};
 const opening=vm.runInContext('init()',page);await tickOver();await tick();await opening;await tick();
 const background=['/api/enrichment/view','/api/catalog/available','/api/enrichment/footer/status','/api/events'];
 assert.deepEqual(calls.filter(path=>background.includes(path)),[],'a film page does not start the main page reads at once');
 assert.ok(calls.includes('/api/programme'));
 assert.equal(castReads(),0,'the names of the whole programme wait too');
 // A step to a person and back to a film stays off the main page.
 for(const step of ["applyFilmScreen(null);applyPersonScreen({kind:'people'},'open')","applyPersonScreen(null);applyFilmScreen('film-1')"]){vm.runInContext(step,page);await tick();}
 assert.deepEqual(calls.filter(path=>background.includes(path)),[],'moving between a film and a person does not start them');
 if(leave)vm.runInContext('applyFilmScreen(null)',page);else timers.find(timer=>timer.ms===3000).fn();
 await tick();
 for(const path of background.filter(path=>path!=='/api/enrichment/footer/status'))assert.ok(calls.includes(path),path+(leave?' on leaving':' after the dwell'));
 // The footer numbers are asked only after the main blocks have loaded and a pause.
 assert.equal(calls.includes('/api/enrichment/footer/status'),false,'the footer waits for its pause');
 timers.find(timer=>timer.ms===8000).fn();await tick();
 assert.ok(calls.includes('/api/enrichment/footer/status'),'the footer is read after the pause');
 assert.equal(castReads(),1);
 const again=vm.runInContext('loadProgramme({quiet:true})',page);await tickOver();await tick();await again;await tick();
 assert.equal(castReads(),1,'an unchanged list does not read the names again');
 // the next page of the same browser takes the stored read
 urls.length=0;const next=newPage();vm.runInContext('deepPageReleased=true',next);
 const opened=vm.runInContext('init()',next);await tickOver();await tick();await opened;await tick();
 assert.equal(castReads(),0,'another page does not read the names again');
}

// AIR-993: a background tab starts its dwell only once it is seen.
{
 timers.length=0;calls.length=0;pending.length=0;window.location.href='https://iptv.example/film/film-1';document.hidden=true;
 const page=newPage(),tick=async()=>{for(let i=0;i<8;i++){for(const item of pending.splice(0))item.finish();await tickOver();}};
 const opening=vm.runInContext('init()',page);await tickOver();await tick();await opening;
 assert.equal(timers.some(timer=>timer.ms===3000),false,'a hidden tab does not count the dwell');
 document.hidden=false;vm.runInContext('armDeferredLoads()',page);
 assert.equal(timers.filter(timer=>timer.ms===3000).length,1);
}

// AIR-993: pages of one browser share the footer: a fresh stored part is not read again, an old one stands in when the read fails.
{
 const source=(await import('node:fs')).readFileSync('public/app.js','utf8');
 const piece=source.slice(source.indexOf("const FOOTER_STORE="),source.indexOf('function showFooterPart'));
 const kept=new Map(),shared={window:{localStorage:{getItem:key=>kept.get(key)??null,setItem:(key,value)=>{kept.set(key,value);}}},Date};
 vm.createContext(shared);vm.runInContext(piece,shared);
 vm.runInContext("storeFooterPart('state',{part:'state'})",shared);
 assert.equal(vm.runInContext("keptFooterPart('state',FOOTER_SHARE_MS).data.part",shared),'state');
 assert.equal(vm.runInContext("keptFooterPart('index',FOOTER_SHARE_MS)",shared),null);
 kept.set('iptv.footer.2',JSON.stringify({state:{at:Date.now()-120000,data:{part:'state'}}}));
 assert.equal(vm.runInContext("keptFooterPart('state',FOOTER_SHARE_MS)",shared),null,'a two-minute-old answer is read again');
 assert.equal(vm.runInContext("keptFooterPart('state',FOOTER_KEEP_MS).data.part",shared),'state','and stands in if that read fails');
}

// AIR-993: the shared «Особо жду» list is not stored by a read that began before a change, nor reused while a change is being written.
{
 const code=(await import('node:fs')).readFileSync('public/anticipated.js','utf8');
 const kept=new Map(),storage={getItem:key=>kept.get(key)??null,setItem:(key,value)=>{kept.set(key,value);},removeItem:key=>{kept.delete(key);}};
 let release,reads=0;
 const open=()=>{const context=vm.createContext({window:{localStorage:storage},Date,Intl,console,document:{addEventListener(){},querySelectorAll:()=>[],hidden:false},fetch:()=>{reads++;return new Promise(resolve=>{release=()=>resolve({ok:true,json:async()=>({contract:'anticipated/1',items:[]})});});}});vm.runInContext(code,context);return context;};
 const first=open(),reading=vm.runInContext('loadAnticipated()',first);
 kept.set('iptv.anticipated.write',JSON.stringify({n:1,busy:0}));// another tab changed the list meanwhile
 release();await reading;
 assert.equal(kept.has('iptv.anticipated'),false,'an answer older than a change is not stored');
 const again=vm.runInContext('loadAnticipated()',first);release();await again;
 assert.equal(kept.has('iptv.anticipated'),true);
 reads=0;vm.runInContext('startAnticipated()',open());
 assert.equal(reads,0,'the next page takes the stored list');
 kept.set('iptv.anticipated.write',JSON.stringify({n:2,busy:Date.now()}));
 vm.runInContext('startAnticipated()',open());
 assert.equal(reads,1,'not while a change is being written');
}

console.log('Heavy read turns: the first load, a focus/visibility refresh and the cold retry share one turn (never two large reads at once), waiting loaders are shared, a hung read is cancelled before the next one starts, and the page recovers passed');
