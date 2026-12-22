import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 (review of PR 1434, P1.1): the D1 feed keeps the PRESENTATION contract. The REAL Worker `eventPage` serves imported archive Events and new live Events from D1 in the shape the
// existing presentation and client consume (Watchlist `added`/`removed`, Ratings `details.*`, Started/Unstarted `film`), with the current-title presentation of AIR-721 unchanged, a continuation of
// an Event beyond CHILD_PAGE (never a product cap), and the REAL client toast/summary code reading the result. Scratch sqlite and an in-memory R2 stand-in only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as Import from '../src/event-history-import.js';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';
import * as Authority from '../src/event-authority.js';
import * as LegacyShape from '../src/event-legacy-shape.js';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';

const T=minute=>new Date(Date.UTC(2026,10,1,10,minute)).toISOString();
const film=(n,extra={})=>({id:'lb'+n,title:'Фильм '+n,year:2000+(n%20),tmdb:String(1000+n),...extra});

const w=world({source:memorySource({pageSize:50})});
putLegacy(w.source,legacy('started-1','started',T(1),{film:film(1)}));
putLegacy(w.source,legacy('wl-small','watchlist',T(2),{added:[film(2),film(3)],removed:[film(4,{rating:4,ratingObservedAt:T(0)})],outcome:'committed'}));
putLegacy(w.source,legacy('rt-1','ratings',T(3),{details:{added:[film(5,{rating:3.5})],updated:[film(6,{rating:4,from:3})]}}));
const wide=Array.from({length:300},(_,i)=>film(100+i));
putLegacy(w.source,legacy('wl-wide','watchlist',T(4),{added:wide,removed:[],outcome:'committed'}));
await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
assert.equal((await Import.applyPass(w.env,w.source)).exceptions,0);
switchEventsToD1(w.file);
// A NEW live Event of each served family, through the shared publisher (typed references).
const ref=(role,ord,n,extra={})=>({role,ord,sourceKind:'letterboxd',sourceRef:'lb'+n,title:'Новый '+n,year:2010,...extra});
await Store.publishEvent(w.env,{id:'live-started',type:'started',occurredAt:T(20),details:{},refs:[ref('film',0,50)],sources:[]});
await Store.publishEvent(w.env,{id:'live-wl',type:'watchlist',occurredAt:T(21),details:{outcome:'committed'},refs:[ref('added',0,51),ref('removed',0,52,{rating:4,ratingObservedAt:T(19)})],sources:[]});

const context=loadWorker();
Object.assign(context,{EventAuthority:Authority,EventRecordReader:Reader,EventLegacyShape:LegacyShape});
// A stand-in canonical owner: AIR-721's presentation asks for the CURRENT title of a reference by its claim; only `lb2` has one.
context.CanonicalReadModel={displayTitles:async()=>new Map()};
context.CanonicalCatalogReader={eventFilmKey:(scheme,value)=>scheme+':'+value,catalogEventFilmTitles:async(env,queries)=>new Map(queries.filter(q=>q.value==='lb2').map(q=>['letterboxd:lb2','Каноническое название']))};
context.__env=w.env;
const page=async(cursor=null)=>{context.__cursor=cursor;return vm.runInContext('eventPage(__env,__cursor,null)',context);};
const all=[];
let cursor=null;
for(let i=0;i<5;i++){const served=await page(cursor);all.push(...served.events);cursor=served.cursor;if(!cursor)break;}
const byId=new Map(all.map(event=>[event.id,event]));

// ---- 1. imported history is served in the LEGACY shape ----------------------------------------------------------------------------
const started=byId.get('started-1');
assert.equal(started.film.id,'lb1');assert.equal(started.film.title,'Фильм 1');assert.equal(started.refs,undefined,'typed references never reach the renderers');
assert.equal(started.seq,undefined,'an archive row carries no seq');
const small=byId.get('wl-small');
assert.deepEqual([...small.added.map(f=>f.id)],['lb2','lb3']);assert.equal(small.removed[0].id,'lb4');assert.equal(small.removed[0].rating,4,'a removal rating survives the round trip');
assert.equal(small.outcome,'committed');
const rt=byId.get('rt-1');
assert.equal(rt.details.added[0].id,'lb5');assert.equal(rt.details.updated[0].from,3,'previousRating is `from` in a Ratings group');
// ---- 2. one Event beyond CHILD_PAGE is complete, in order, never truncated -----------------------------------------------------
const big=byId.get('wl-wide');
assert.ok(300>Reader.CHILD_PAGE);
assert.equal(big.added.length,300);assert.deepEqual([...big.added.map(f=>f.id)],wide.map(f=>f.id),'the continuation restores every reference in the stored order');
assert.equal(big.refsMore,undefined);
// ---- 3. the current-title presentation reads the restored shape --------------------------------------------------------------
assert.equal(small.added[0].title,'Каноническое название','AIR-721: a proven identity shows the current title');
assert.equal(small.added[1].title,'Фильм 3','anything else keeps the stored text');
// ---- 4. new live Events: same shape, plus seq and occurredAt -----------------------------------------------------------------
const liveStarted=byId.get('live-started'),liveWl=byId.get('live-wl');
assert.equal(liveStarted.film.id,'lb50');assert.equal(typeof liveStarted.seq,'number');assert.equal(liveStarted.occurredAt,T(20));
assert.deepEqual([...liveWl.added.map(f=>f.id)],['lb51']);assert.equal(liveWl.removed[0].rating,4);
// ---- 5. the REAL client code reads the served Events -----------------------------------------------------------------------------
const src=fs.readFileSync('public/app.js','utf8');
const grab=(from,to)=>src.slice(src.indexOf(from),src.indexOf(to,src.indexOf(from)));
const client={};
vm.createContext(client);
vm.runInContext(src.match(/^function watchlistFilms\(event\)\{.*$/m)[0]+'\n'+grab('function eventToastDetail','\nfunction ')+'\nthis.api={watchlistFilms,eventToastDetail};',client);
const toast=event=>client.api.eventToastDetail(JSON.parse(JSON.stringify(event)));
assert.match(toast(started),/Фильм 1/,'an imported Started shows its film in the toast');
assert.match(toast(liveStarted),/Новый 50/,'a new Started shows its film in the toast');
assert.equal(client.api.watchlistFilms(JSON.parse(JSON.stringify(big))).added.length,300,'the full Watchlist view receives all 300 films');
assert.equal(client.api.watchlistFilms(JSON.parse(JSON.stringify(liveWl))).removed.length,1);
// ---- second review P1.1a: a page is complete and of ONE revision, or an explicit degraded answer -----------------------------------------------------------------
{
 const bigEvent=byId.get('wl-wide');
 // the real reader refuses a continuation pinned to another revision
 const moved=await Reader.readEventRefs(w.env,{id:'wl-wide',expectRev:bigEvent.rev+1}).then(()=>null,error=>error.code);
 assert.equal(moved,'event_record_moved');
 const pinned=await Reader.readEventRefs(w.env,{id:'wl-wide',role:'',ord:-1,expectRev:bigEvent.rev});assert.ok(pinned.refs.length>0);
 const serve=async reader=>{context.EventRecordReader=reader;try{return await page(null).then(v=>({ok:v}),e=>({code:e.code}));}finally{context.EventRecordReader=Reader;}};
 // a revision that moves once is re-read and then served COMPLETE
 let moves=0;
 const once={...Reader,readEventRefs:async(env,args)=>{if(moves++===0)throw Object.assign(new Error('event_record_moved'),{code:'event_record_moved'});return Reader.readEventRefs(env,args);}};
 const retried=await serve(once);assert.ok(retried.ok,'one moved revision is retried');
 assert.equal(retried.ok.events.find(e=>e.id==='wl-wide')?.added?.length,300,'the retried page is complete');
 // a revision that keeps moving, a missing continuation and a failing continuation never produce a partial success
 for(const [name,fn] of [['always moved',async()=>{throw Object.assign(new Error('event_record_moved'),{code:'event_record_moved'});}],['missing',async()=>null],['failing',async()=>{throw new Error('boom');}]]){
  const out=await serve({...Reader,readEventRefs:fn});
  assert.equal(out.code,'event_publication_unavailable',name+': explicit degraded answer, no partial event');
 }
}

// ---- AIR-720 P1.1a: ONE inverse mapping. The importer's self-proof inverse is the served-shape restoration itself, never a second implementation. -------------------------------------------------
{
 const sample=[
  {id:'w1',type:'watchlist',occurredAt:'2026-12-09T09:00:00.000Z',details:{note:'x'},refs:[{role:'added',ord:1,sourceKind:'watchlist_entry',sourceRef:'lb2',title:'Два',year:2002},{role:'added',ord:0,sourceKind:'watchlist_entry',sourceRef:'lb1',title:'Один',year:2001,tmdb:'11'},{role:'removed',ord:0,sourceKind:'watchlist_entry',sourceRef:'lb3',title:'Три',year:null}]},
  {id:'r1',type:'ratings',occurredAt:'2026-12-09T09:00:00.000Z',details:{details:{processed:2}},refs:[{role:'updated',ord:0,sourceKind:'ratings_entry',sourceRef:'lb1',title:'Один',year:2001,rating:4,previousRating:3}]},
  {id:'s1',type:'started',occurredAt:'2026-12-09T09:00:00.000Z',details:{},refs:[{role:'film',ord:0,sourceKind:'film',sourceRef:'lb1',title:'Один',year:2001,tmdb:'11'}]},
 ];
 for(const event of sample){
  const served=LegacyShape.legacyShape({...event.details,id:event.id,type:event.type,at:event.occurredAt},event.refs);
  assert.deepEqual(Import.reconstructLegacy(event),served,event.type+': the importer inverse IS the served-shape restoration');
 }
}

console.log('events-d1-presentation: ok');
