import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-793: what an OPEN TAB sees across the Events authority switch, over the REAL client code (`loadEvents` and the toast plan extracted from public/app.js, as
// tests/events-toast.mjs does) and the REAL D1 reader serving the IMPORTED history. A scripted legacy feed serves the tab before the switch; the importer fills D1 behind the
// `r2` marker; the marker switches; the same tab then refreshes against the D1 reader. Offline scratch sqlite only.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import * as Import from '../src/event-history-import.js';
import * as Reader from '../src/event-record-reader.js';
import * as Store from '../src/event-record-store.js';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';

const src=fs.readFileSync('public/app.js','utf8');
const grab=(from,to)=>src.slice(src.indexOf(from),src.indexOf(to,src.indexOf(from)));
const production=grab('const EVENT_STATUS_BADGES','function eventResultFrom')+grab('const PRESENTATION_ERROR_CODES','function eventMatchesResult')+src.match(/^const NORMAL_RUN_REASONS=.*$/m)[0];
const block=src.slice(src.indexOf('// AIR-707'),src.indexOf('function initFilmCompare('));

const T=minute=>new Date(Date.UTC(2026,10,1,10,minute)).toISOString();
// One tab: a recording DOM, fake timers and a `/api/events` that is whatever `serve` says (the legacy feed before the switch, the D1 reader after it).
function tab(){
 const timers=new Map();let tid=0,now=0;
 const region={children:[],appendChild(n){n.parentNode=region;region.children.push(n);return n;},removeChild(n){region.children.splice(region.children.indexOf(n),1);n.parentNode=null;},setAttribute(){}};
 const state={serve:async()=>null,requests:[]};
 const ctx={
  document:{getElementById:()=>region,body:{},createElement:()=>({attrs:{},setAttribute(k,v){this.attrs[k]=v;},addEventListener(t,f){this[t]=f;}})},
  setTimeout:(f,ms)=>{timers.set(++tid,{f,at:now+ms});return tid;},clearTimeout:id=>timers.delete(id),
  fetch:async url=>{state.requests.push(url);const data=await state.serve(url);return data?{ok:true,json:async()=>data}:{ok:false};},
  escapeHTML:v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
  KNOWN_EVENT_TYPES:new Set(['epg','watchlist','started','unstarted','enrichment','ratings','catalog_enrichment','canonical_producer','discovery']),
  eventLoading:false,eventLoadingMore:false,eventCursor:null,eventsReady:false,activityNote:'',eventsScreen:false,loadedEvents:new Map(),
  eventPaging:{error:null,stuck:false,seen:new Set()},eventSearch:{controller:null,state:'idle'},
  syncActivityTail(){},resetEventPrefetch(){},cancelEventSearch(){},renderActivity(){},eventFilterActive:()=>false,startEventSearch(){},$:()=>null,
 };
 vm.createContext(ctx);
 vm.runInContext(production+'\n'+block+'\nthis.api={loadEvents,toastSeqReady:()=>toastSeqReady,toastSeq:()=>toastSeq};',ctx);
 const labels=()=>region.children.map(n=>n.attrs['aria-label']);
 return {ctx,state,labels,toasts:()=>region.children.length,refresh:()=>ctx.api.loadEvents(false,{quiet:true}),requests:()=>state.requests};
}
// The legacy feed as the Worker serves it before the switch: newest first, each object as stored, no `seq`, no head.
const legacyFeed=source=>async url=>{
 if(String(url).includes('after='))return {events:[],head:{seq:0},more:false};
 const objects=await Promise.all(source.objects.keys().map(async key=>JSON.parse(new TextDecoder().decode((await source.get(key)).body))));
 return {events:objects.sort((a,b)=>a.at<b.at?1:a.at>b.at?-1:a.id<b.id?1:-1),cursor:null};
};
// After the switch: whatever the real D1 reader answers for the same two routes the client calls.
const d1Feed=env=>async url=>{
 const parsed=new URL('https://site.example'+url);
 if(parsed.searchParams.has('after'))return Reader.readEventsAfter(env,{after:Number(parsed.searchParams.get('after'))});
 return Reader.readEventFeed(env,{cursor:parsed.searchParams.get('cursor')});
};
const importAll=async w=>{await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);const apply=await Import.applyPass(w.env,w.source);assert.equal(apply.exceptions,0);return apply;};

// ---- 1. a tab open BEFORE the import: the import and the switch announce nothing --------------------------------------------------
{
 const w=world({source:memorySource({pageSize:4})});
 for(let i=1;i<=5;i++)putLegacy(w.source,legacy('h'+i,'epg',T(i),{films:i}));
 const t=tab();
 t.state.serve=legacyFeed(w.source);
 assert.equal(await t.refresh(),true);assert.equal(t.toasts(),0,'the first read is the silent baseline');
 await importAll(w);
 assert.equal(await Reader.readEventFeed(w.env).catch(error=>error.code),'event_authority_legacy','while the marker is r2 the imported rows are invisible to the D1 reader');
 t.state.serve=legacyFeed(w.source);
 await t.refresh();assert.equal(t.toasts(),0,'the import itself changed nothing a tab can see');
 switchEventsToD1(w.file);
 t.state.serve=d1Feed(w.env);
 assert.equal(await t.refresh(),true);
 assert.equal(t.toasts(),0,'the same history served by D1 (no seq, the legacy shape) is not new to a tab that has seen it');
 const page=await Reader.readEventFeed(w.env);
 assert.equal(page.events.length,5);assert.ok(page.events.every(event=>event.seq===undefined&&event.occurredAt===undefined),'archive rows carry no seq and no occurredAt');
 assert.equal(page.head.seq,0,'the head is over live rows only: importing moved no watermark');
 await t.refresh();assert.equal(t.toasts(),0,'and a later refresh stays silent');
}

// ---- 2. an unseen pre-switch Event is still announced, once -------------------------------------------------------------------------
{
 const w=world({source:memorySource({pageSize:4})});
 for(let i=1;i<=3;i++)putLegacy(w.source,legacy('p'+i,'epg',T(i),{films:i}));
 const t=tab();
 t.state.serve=legacyFeed(w.source);
 await t.refresh();assert.equal(t.toasts(),0);
 // The tab has not refreshed since: an Event is written before the switch, which the tab has never seen.
 putLegacy(w.source,legacy('unseen','epg',T(30),{films:30}));
 await importAll(w);
 switchEventsToD1(w.file);
 t.state.serve=d1Feed(w.env);
 await t.refresh();
 assert.equal(t.toasts(),1,'the Event the tab never saw is announced');
 assert.match(t.labels()[0],/epg|Обновл|Каталог|EPG/i);
 await t.refresh();assert.equal(t.toasts(),1,'exactly once');
 const imported=await Reader.readEventFeed(w.env);
 assert.ok(imported.events.find(event=>event.id==='unseen'&&event.seq===undefined),'it is an archive row: it is announced by its id and time, never by a fabricated seq');
}

// ---- 3. the first live Event after the switch is announced exactly once -------------------------------------------------------------
{
 const w=world({source:memorySource({pageSize:4})});
 for(let i=1;i<=3;i++)putLegacy(w.source,legacy('q'+i,'epg',T(i),{films:i}));
 const t=tab();
 t.state.serve=legacyFeed(w.source);
 await t.refresh();
 await importAll(w);
 switchEventsToD1(w.file);
 t.state.serve=d1Feed(w.env);
 await t.refresh();assert.equal(t.toasts(),0,'the imported history is silent');
 assert.equal(t.ctx.api.toastSeqReady(),true);assert.equal(t.ctx.api.toastSeq(),0,'the watermark is the live head: 0 until the first live Event');
 const published=await Store.publishEvent(w.env,{id:'live-first',type:'epg',occurredAt:'2026-12-06T09:00:00.000Z',details:{films:9},refs:[],sources:[]});
 assert.equal(published.outcome,'published');assert.equal(published.seq>3,true,'the live seq is above every archive seq: the archive numbers only leave gaps');
 await t.refresh();
 assert.equal(t.toasts(),1,'the first live Event is announced');
 assert.equal(t.ctx.api.toastSeq(),published.seq);
 await t.refresh();await t.refresh();assert.equal(t.toasts(),1,'exactly once, however often the tab refreshes');
 // A tab opened after the switch baselines silently and announces nothing from the imported history, the live Event included.
 const late=tab();late.state.serve=d1Feed(w.env);
 await late.refresh();assert.equal(late.toasts(),0);
 const archive=Number(w.sql("SELECT count(*) AS n FROM event_record WHERE origin='archive'")[0].n);
 assert.equal(archive,3);assert.equal(Number(w.sql("SELECT count(*) AS n FROM event_record WHERE origin='live'")[0].n),1);
}
// ---- 4. live seq continuity: a tab holding the legacy publication head as its watermark (AIR-720 P1.5) ---------------------------------------------------------------------
// The legacy merged reader serves `head.seq` from event_publication. A tab that refreshed just before the switch holds that value; the first live Event after the switch must have a seq ABOVE it, or the tab
// never announces it (catch-up asks for rows above its watermark). The guarded switch refuses while the D1 counter is below that head (tests/event-authority-switch.mjs); here the effect on a real tab.
const servedHead=(source,seq)=>async url=>{
 if(String(url).includes('after='))return {events:[],head:{seq},more:false};
 const feed=await legacyFeed(source)(url);
 return {...feed,head:{seq}};
};
for(const seeded of [false,true]){
 const w=world({source:memorySource({pageSize:4})});
 for(let i=1;i<=3;i++)putLegacy(w.source,legacy('c'+i,'epg',T(i),{films:i}));
 const t=tab();
 t.state.serve=servedHead(w.source,60);
 await t.refresh();assert.equal(t.ctx.api.toastSeq(),60,'the tab holds the legacy served head');
 await importAll(w);
 if(seeded){w.sql("DELETE FROM sqlite_sequence WHERE name='event_record'");w.sql("INSERT INTO sqlite_sequence (name,seq) VALUES ('event_record',60)");}
 switchEventsToD1(w.file);
 const published=await Store.publishEvent(w.env,{id:'live-c',type:'epg',occurredAt:'2026-12-06T09:00:00.000Z',details:{films:9},refs:[],sources:[]});
 t.state.serve=d1Feed(w.env);
 await t.refresh();await t.refresh();
 if(seeded){assert.equal(published.seq>60,true);assert.equal(t.toasts(),1,'seeded above the served head: announced exactly once');}
 else{assert.equal(published.seq<=60,true);assert.equal(t.toasts(),0,'COUNTEREXAMPLE the switch guard exists for: a live seq at or below the tab watermark is never announced');}
}
console.log('event history import client ok');
