// AIR-1261 follow-up: every public document has the «События» feed under its sidebar filters and the status footer. Served assets and pure page
// code only; no browser, network or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import vm from 'node:vm';

execFileSync('node',['build.mjs'],{stdio:'ignore'});
const worker=(await import('../dist/server/index.js')).default;
const get=async path=>{const response=await worker.fetch(new Request('https://iptv.test'+path),{},{waitUntil(){}});assert.equal(response.status,200,path);return response.text();};

// Every document with the shared navigation that is not an admin page. A new one must be added here.
const documents=fs.readdirSync('public').filter(name=>name.endsWith('.html')&&!name.startsWith('admin')).sort();
assert.deepEqual(documents,['collections.html','index.html','notifications.html'],'list every public document in PATHS below');
const PATHS=['/','/guide','/films','/people','/events','/collections','/collections/collection%3Ax','/film/film%3Ax','/notifications'];
for(const path of PATHS){
 const html=await get(path);
 const aside=html.match(/<aside class="filters[\s\S]*?<\/aside>/)?.[0]||'';
 for(const id of ['activity-list','activity-status','activity-more','activity-sentinel','activity-expand'])assert.ok(aside.includes(`id="${id}"`),`${path}: #${id} under the sidebar filters`);
 assert.equal(html.match(/id="activity-list"/g).length,1,path);
 assert.doesNotMatch(html,/<!--activity-feed-->/,path);
 const scripts=[...html.matchAll(/<script src="([^"]+)"/g)].map(match=>match[1]);
 if(scripts.includes('/app.js'))assert.match(html,/<footer class="status-footer"/,path);
 else{
  assert.ok(scripts.includes('/events-feed.js')&&scripts.includes('/scroll-tail.js'),`${path}: the feed is filled`);
  assert.ok(scripts.includes('/status-footer.js'),`${path}: the footer script`);
  assert.match(html,/<main[^>]*(class="admin-shell"|data-status-footer)/,`${path}: the footer has a place to mount`);
 }
}

// status-footer.js really mounts on each of those documents and reads with GET only.
for(const path of ['/collections','/notifications']){
 const html=await get(path),main=html.match(/<main[^>]*>/)[0],calls=[];let mounted=false;
 const node=()=>({textContent:'',hidden:false,open:false,dataset:{},classList:{add(){},remove(){}},addEventListener(){}});
 const shell={insertAdjacentHTML(){mounted=true;}};
 const document={visibilityState:'visible',body:{classList:{contains:()=>false}},addEventListener(){},querySelector(selector){
  if(selector==='main.admin-shell')return main.includes('admin-shell')?shell:null;
  if(selector==='main[data-status-footer]')return main.includes('data-status-footer')?shell:null;
  if(selector==='.status-footer')return mounted?node():null;
  return selector.startsWith('#')?node():null;}};
 vm.runInContext(await get('/status-footer.js'),vm.createContext({Date,Intl,document,setInterval(){},fetch:async(url,options)=>{calls.push([String(url),options?.method||'GET']);return {ok:false,status:503};}}));
 for(let i=0;i<40;i++)await new Promise(resolve=>setImmediate(resolve));
 assert.ok(mounted,`${path}: the footer is mounted`);
 assert.ok(calls.length&&calls.every(([url,method])=>method==='GET'&&url.startsWith('/api/enrichment/footer/status')),`${path}: footer reads only`);
}

// The one feed node follows the screen of app.js, including the collection screen, whose root is rewritten on every show.
const app=fs.readFileSync('public/app.js','utf8');
const slice=(from,to)=>app.slice(app.indexOf(from),app.indexOf(to));
const host=()=>({appendChild(node){node.parentNode=this;}});
const filters=host(),side=host(),activity={parentNode:filters};
const context=vm.createContext({$:selector=>selector==='#filters'?filters:selector==='#collection-screen .guide-side'?side:selector==='#collection-screen'?{hidden:true}:null,
 document:{querySelector:()=>activity},window:{scrollY:0},activity,
 CollectionPage:{show(){assert.equal(activity.parentNode,filters,'the feed is outside the root while it is rewritten');},hide(){}}});
vm.runInContext("let collectionScreen=null,eventsScreen=false,guideScreen=false,movieScrollY=0;const guideCard=0,onGuideClick=0,currentPathname=()=>'',URL=class{};window.location={};\n"
 +slice('function applyCollectionScreen(','// Opens the guide on a channel')+slice('function placeActivity(','// Each filter button wears'),context);
for(const [id,expected] of [['collection:a',side],['collection:b',side],[null,filters]]){
 vm.runInContext(`applyCollectionScreen(${JSON.stringify(id)})`,context);
 assert.equal(activity.parentNode,expected,String(id));
}
// A new Event that appears while a document is open raises a toast, on the programme's cadence; the first read is the baseline and a failed refresh is quiet.
{
 const script=await get('/events-feed.js'),context=['return-home','countries','scroll-tail'].map(name=>fs.readFileSync(`public/${name}.js`,'utf8')).join('\n');
 const settle=async()=>{for(let i=0;i<40;i++)await new Promise(resolve=>setImmediate(resolve));};
 const event=(id,age,extra={})=>({id,type:'epg',at:new Date(Date.now()-age).toISOString(),films:5,...extra});
 for(const trigger of ['interval','focus','visibilitychange']){
  const nodes=new Map(),node=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:false,scrollTop:200,href:'',addEventListener(){},querySelectorAll:()=>[]});return nodes.get(id);};
  const toasts=[],region={scrollHeight:0,clientHeight:0,appendChild(child){child.parentNode=region;toasts.push(child);},removeChild(){}},handlers={},methods=[];
  let events=[event('old',60000)],down=false,tick=null,every=null;
  const sandbox=vm.createContext({URL,URLSearchParams,Intl,Date,console,encodeURIComponent,decodeURIComponent,setTimeout:()=>1,clearTimeout(){},
   setInterval(fn,ms){tick=fn;every=ms;},window:{location:{search:'',pathname:'/collections'},addEventListener(type,fn){handlers[type]=fn;}},
   document:{hidden:false,body:{},getElementById:id=>id==='toast-region'?region:node(id),querySelector:()=>node('scroll'),addEventListener(type,fn){handlers[type]=fn;},
    createElement:()=>({handlers:{},setAttribute(){},addEventListener(type,fn){this.handlers[type]=fn;}})},
   fetch:async(url,options)=>{methods.push(options?.method||'GET');return down?{ok:false,status:503}:{ok:true,json:async()=>({events,cursor:null})};}});
  vm.runInContext(context+script,sandbox);await settle();
  const fire=async()=>{(trigger==='interval'?tick:handlers[trigger])();await settle();};
  assert.equal(toasts.length,0,'the first read is the baseline');
  assert.equal(every,60000);
  down=true;const shown=node('activity-status').textContent;await fire();
  assert.equal(node('activity-status').textContent,shown,'a failed background refresh changes nothing');
  down=false;events=[event('new',0),...events];await fire();
  assert.equal(toasts.length,1,`${trigger}: the new Event toasts`);assert.match(toasts[0].innerHTML,/Обновлён EPG/);
  await fire();assert.equal(toasts.length,1,'once');
  assert.ok(methods.every(method=>method==='GET'));
  // A toast that names a Film opens its page with the way back.
  let opened='';sandbox.window.location.assign=href=>{opened=href;};
  events=[event('bell',0,{type:'started',film:{filmId:'film:tmdb:5',title:'Фильм'}}),...events];await fire();
  sandbox.window.location.search='?return=%2Fguide';toasts[1].handlers.click();
  assert.equal(opened,'/film/tmdb:5?return=%2Fguide');
 }
}
// A refresh while the feed is scrolled down keeps the card being read in place, though newer events arrive above it.
{
 const script=await get('/events-feed.js'),context=['return-home','countries','scroll-tail'].map(name=>fs.readFileSync(`public/${name}.js`,'utf8')).join('\n');
 const settle=async()=>{for(let i=0;i<40;i++)await new Promise(resolve=>setImmediate(resolve));};
 const list={innerHTML:'',querySelectorAll:()=>[]};
 const cards=()=>[...list.innerHTML.matchAll(/<li class="activity-event[^>]*data-event-id="([^"]+)"/g)].map((match,index)=>({dataset:{eventId:match[1]},offsetTop:index*100,offsetHeight:100}));
 const scroll={scrollTop:0,addEventListener(){},querySelectorAll:()=>cards(),querySelector:selector=>cards().find(card=>selector===`[data-event-id="${card.dataset.eventId}"]`)||null};
 const other=()=>({textContent:'',hidden:false,href:'',addEventListener(){}});
 let events=Array.from({length:8},(_,n)=>({id:'e'+n,type:'epg',at:new Date(Date.now()-(n+1)*60000).toISOString()})),focus=null;
 const sandbox=vm.createContext({URL,URLSearchParams,Intl,Date,console,encodeURIComponent,decodeURIComponent,setTimeout:()=>1,clearTimeout(){},setInterval(){},
  window:{location:{search:'',pathname:'/collections'},addEventListener(type,fn){if(type==='focus')focus=fn;}},
  document:{hidden:false,body:null,getElementById:id=>id==='activity-list'?list:other(),querySelector:()=>scroll,addEventListener(){}},
  fetch:async()=>({ok:true,json:async()=>({events,cursor:null})})});
 vm.runInContext(context+script,sandbox);await settle();
 const reading=()=>{const card=cards().find(item=>item.offsetTop+item.offsetHeight>scroll.scrollTop);return [card.dataset.eventId,scroll.scrollTop-card.offsetTop];};
 scroll.scrollTop=330;const before=reading();
 events=[...[0,1,2].map(n=>({id:'new'+n,type:'epg',at:new Date(Date.now()+n).toISOString()})),...events];
 focus();await settle();
 assert.equal(cards().length,11);assert.deepEqual(reading(),before,'the card being read stays where it was');
}
console.log('public page chrome: ok');
