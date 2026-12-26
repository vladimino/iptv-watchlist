// AIR-797 / AIR-720 P1.1a/P1.5: scrolling an OLD two-stream cursor after the Events authority switch, over the REAL app.js (the actual activity renderer and film links), the REAL Worker route function `eventPage`
// over the real D1 reader, and the existing 400 cursor recovery of loadEvents. A leftover merged `{s,l}` cursor is not a D1 cursor: the route answers 400, the client reloads the first page and scrolls on through the D1
// cursor until exhaustion; every Event appears exactly once, and a failed recovery keeps the loaded history. No new cursor protocol. Scratch sqlite only. The R2 GET list is retired (ADR 0240 decision 10).
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import * as Import from '../src/event-history-import.js';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';
import * as Authority from '../src/event-authority.js';
import * as LegacyShape from '../src/event-legacy-shape.js';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';

const app = scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js', 'utf8').replace(/init\(\);\s*$/, '');
function harness() {
  const requests = [];
  let script = [], responder = null;
  const list = {innerHTML: ''};
  const toasts = {children: [], appendChild(node) {node.parentNode = toasts; toasts.children.push(node); return node;}, removeChild(node) {toasts.children.splice(toasts.children.indexOf(node), 1);}};
  const live = vm.createContext({
    URL, URLSearchParams, Set, Map, Date, Intl, AbortController, setTimeout, clearTimeout,
    document: {
      querySelector(sel) {return sel === '#activity-list' ? list : sel === '#activity-status' ? {textContent: ''} : sel === '.activity-scroll' ? {scrollTop: 0, querySelector() {return null;}, querySelectorAll: () => [], setAttribute() {}, removeAttribute() {}} : null;},
      querySelectorAll: () => [],
      getElementById: () => toasts,
      createElement: () => ({setAttribute() {}, addEventListener() {}, innerHTML: ''}),
      body: {appendChild() {}}
    },
    window: {location: {href: 'http://x/', search: ''}, addEventListener() {}}
  });
  live.fetch = async (url, options = {}) => {
    requests.push(String(url) + (options.signal?.aborted ? ' aborted' : ''));
    if (options.signal?.aborted) return {ok: false, status: 499};
    const next = responder ? await responder(String(url)) : script.shift();
    if (!next || next === 'fail') return {ok: false, status: 500};
    if (next.status) return {ok: false, status: next.status};
    return {ok: true, status: 200, json: async () => next};
  };
  vm.runInContext(app, live);
  return {live, requests, list, toasts, setScript(next) {script = next;}, setResponder(fn) {responder = fn;}};
}

const ids=list=>[...list.innerHTML.matchAll(/data-event-id="([^"]+)"/g)].map(match=>match[1]);
const T=minute=>new Date(Date.UTC(2026,10,1,10,0)+minute*60000).toISOString();
const film=n=>({id:'lb'+n,title:'Фильм '+n,year:2000+(n%20),tmdb:String(1000+n)});

// 45 legacy Events (every fourth one a Watchlist change with films that carry TMDB links), imported, then the switch, then one live Event.
const w=world({source:memorySource({pageSize:50})});
const expected=[];
for(let i=1;i<=45;i++){
 const id='h'+String(i).padStart(2,'0');
 if(i%4===0)putLegacy(w.source,legacy(id,'watchlist',T(i),{added:[film(i)],removed:[],outcome:'committed'}));
 else putLegacy(w.source,legacy(id,'epg',T(i),{films:i}));
 expected.push(id);
}
await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
assert.equal((await Import.applyPass(w.env,w.source)).exceptions,0);
const context=loadWorker();
Object.assign(context,{EventAuthority:Authority,EventRecordReader:Reader,EventLegacyShape:LegacyShape});
context.CanonicalReadModel={displayTitles:async()=>new Map()};
// The read proves each referenced Film: the response carries its `film.id`, which is what the Event links (ADR 0243 decision 5).
context.CanonicalCatalogReader={eventFilmKey:(scheme,value)=>scheme+':'+value,catalogEventFilmTitles:async(env,queries)=>Object.assign(new Map(),{films:new Map(queries.map(q=>[q.scheme+':'+q.value,'film:tmdb:'+(q.tmdb??q.value)]))})};
context.__env={DB:w.env.DB,BUCKET:{async list(){return {objects:[],truncated:false};},async get(){return null;}}};
const route=async url=>{
 const parsed=new URL('https://site.example'+url);
 context.__cursor=parsed.searchParams.get('cursor');
 try{return await vm.runInContext('eventPage(__env,__cursor,null)',context);}
 catch(error){if(error?.code==='invalid_cursor')return {status:400};throw error;}
};

await assert.rejects(vm.runInContext('eventPage(__env,null,null)',context),error=>error.code==='event_publication_unavailable','r2: GET is fail-closed, no R2 list');
switchEventsToD1(w.file);
await Store.publishEvent(w.env,{id:'live-1',type:'epg',occurredAt:T(60),details:{films:1},refs:[],sources:[]});
expected.push('live-1');

const d1First=await route('/api/events');
assert.equal(d1First.events.length>0,true,'the D1 reader answers after the switch');
assert.ok(d1First.cursor,'with a D1 continuation cursor');
// A leftover two-stream `{s,l}` cursor is not a D1 `{k}` cursor.
const twoStream=(()=>{const json=JSON.stringify({s:null,l:'events/items/0000000000000-h01.json'});const bytes=new TextEncoder().encode(json);let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte);return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');})();
const oldCursor=twoStream,legacyIds=[...d1First.events.map(event=>event.id)];
const preSwitchPage={...structuredClone(d1First),cursor:oldCursor};
{
 const {live,list,requests,setResponder}=harness();
 setResponder(url=>url==='/api/events'?structuredClone(preSwitchPage):null);
 assert.equal(await live.loadEvents(false,{quiet:true}),true);
 assert.equal(vm.runInContext('eventCursor',live),oldCursor);
 assert.deepEqual(ids(list),legacyIds);
 assert.match(list.innerHTML,/Фильм 44/,'the compact Watchlist summary of the legacy page is rendered');
 const expanded=html=>html.match(/<li class="activity-event" data-event-id="h44">.*?<\/li><\/ul><\/details>/s)?.[0]??'';
 assert.match(list.innerHTML,/<p class="event-group-title">Добавлено · 1<\/p><ul class="event-films"><li><span><a href="\/film\/tmdb:1044">Фильм 44 \(2004\)<\/a>/,'the expanded content of the Watchlist Event: its added-films group with the film link');

 // --- failure first: the recovery's first-page reload fails; the loaded history and the old cursor are kept ---
 setResponder(url=>url.includes('cursor='+encodeURIComponent(oldCursor))?{status:400}:null);
 requests.length=0;
 assert.equal(await live.loadEvents(true,{quiet:true}),false);
 assert.deepEqual(requests,['/api/events?cursor='+encodeURIComponent(oldCursor),'/api/events'],'the 400 on the real cursor, then the failed first-page recovery');
 assert.equal(vm.runInContext('eventCursor',live),oldCursor,'the old cursor is kept');
 assert.deepEqual([...vm.runInContext('[...loadedEvents.keys()]',live)].sort(),[...legacyIds].sort(),'the loaded history is preserved');
 assert.deepEqual(ids(list),legacyIds,'the rendered list is unchanged');

 // --- the switch happened: the real route serves from D1; the old cursor is a 400, then recovery, then scrolling to exhaustion ---
 setResponder(url=>route(url));
 requests.length=0;
 assert.equal(await live.loadEvents(true,{quiet:true}),true,'the 400 is recovered by reloading the first page');
 assert.equal(requests[0],'/api/events?cursor='+encodeURIComponent(oldCursor));assert.equal(requests[1],'/api/events');
 const seenCursors=new Set();
 for(let guard=0;guard<10;guard++){
  const cursor=vm.runInContext('eventCursor',live);
  if(cursor===null)break;
  assert.ok(!seenCursors.has(cursor),'no cursor repeats');seenCursors.add(cursor);
  assert.equal(await live.loadEvents(true,{quiet:true}),true);
 }
 assert.equal(vm.runInContext('eventCursor',live),null,'the feed is eventually exhausted');
 const shown=ids(list);
 assert.equal(new Set(shown).size,shown.length,'no duplicate Event in the rendered list');
 assert.deepEqual([...shown].sort(),[...expected].sort(),'every Event of the D1 feed appears exactly once: no missing and no duplicate ID');
 assert.equal(shown[0],'live-1','newest first: the live Event leads, then the imported history in legacy order');
 // actual event HTML: a Watchlist change renders its film link to the film page
 assert.match(list.innerHTML,/href="\/film\/tmdb:1004"/,'the film link of an imported Watchlist Event is rendered');
}
console.log('events d1 switch scroll ok');
