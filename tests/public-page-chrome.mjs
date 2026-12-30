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
console.log('public page chrome: ok');
