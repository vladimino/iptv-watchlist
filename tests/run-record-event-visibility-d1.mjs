import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-789 / ADR 0240 decision 5: the D1 visibility adapter of the run-record Events (src/run-record-event-visibility-d1.js), atomic with the REAL EPG checkpoint (same D1) and external-ack for the Ratings carrier.
// Offline: the REAL migrations on scratch sqlite behind the D1 stand-in, the REAL shared publisher, the REAL Events authority marker, the REAL AIR-791 reference module and the REAL event builders of src/worker.js (epgEvent,
// watchlistEvent). The env has NO R2 bucket: any R2 access would throw. INERT: nothing here activates a production path; the legacy R2 delivery is not touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import * as V from '../src/run-record-event-visibility-d1.js';
import * as Store from '../src/event-record-store.js';
import * as Ref from '../src/event-reference-d1.js';
import * as Checkpoint from '../src/epg-checkpoint-d1.js';
import * as Import from '../src/event-history-import.js';
import * as ImportLib from './event-history-import-lib.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,diaryPages,migrated as ratingsMigrated,RUN,SEPARATE,DAY,plain,g} from './ratings-harness.mjs';

const context=loadWorker();
const build=(name,...args)=>{context.__args=args;return JSON.parse(JSON.stringify(vm.runInContext(`${name}(...__args)`,context)));};
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const COMPLETED='2026-12-09T10:00:00.000Z';
const report=(updatedAt=COMPLETED)=>({updatedAt,films:[{id:'f1',shows:[{start:Date.parse(updatedAt)-3600000}]},{id:'f2',shows:[{start:Date.parse(updatedAt)+3600000}]}],stats:{uniqueFilms:2,scanned:10}});
const film=(i,extra={})=>({id:'lb'+i,title:'Фильм '+i,year:1990+(i%30),...extra});
const epgEvent=(runId='run-1',at=COMPLETED)=>({...build('epgEvent',report(at),runId+'-epg'),at});
const watchlistEvent=({added=[film(1)],removed=[film(2),film(3)],runId='run-1',at=COMPLETED}={})=>build('watchlistEvent',{films:[...removed,film(9)]},{updatedAt:at,films:[...added,film(9)]},{films:[]},{films:[]},runId+'-watchlist');
const completeRun=(over={})=>({runId:'run-1',stage:'complete',completedAt:COMPLETED,updatedAt:COMPLETED,epgEventPending:{...epgEvent(),pub:2},events:[epgEvent(),watchlistEvent()],watchlistEventFixed:true,...over});
const AT_KEY=event=>Store.legacyKeyOf(event.id,event.at);

const T0='2026-11-20T10:00:00.000Z',NOW=Date.parse(T0);
const LEASE="INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('mode','{\"schemaVersion\":1,\"mode\":\"cloudflare\",\"target\":null,\"epoch\":1,\"drain\":null}',1,'"+T0+"');INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('lease','{\"holder\":\"h1\",\"kind\":\"executor\",\"modeRevision\":1,\"released\":false,\"expiresAt\":\"2026-11-20T10:05:00.000Z\"}',1,'"+T0+"');";
const ctx=(extra={})=>({step:{holder:'h1',modeRevision:1},fence:{revision:1},leaseBound:new Date(NOW+15000).toISOString(),now:NOW,...extra});
// A scratch D1 with the REAL migrations, the Events authority at d1 (or r2) and the EPG checkpoint authority at d1 with a live step lease.
function world({events='d1',file:given=null}={}){
 const file=given||migrated(73);
 if(events==='d1')switchEventsToD1(file);
 sql(file,"UPDATE epg_checkpoint_authority SET mode='d1',generation=1 WHERE id=1");
 for(const statement of LEASE.split(';').filter(Boolean))sql(file,statement);
 const hooks={afterBatch:null,beforeBatch:null};
 const real=d1Standin(file);
 const db=new Proxy(real,{get(target,key){
  if(key==='batch')return async list=>{
   if(hooks.beforeBatch&&list.some(item=>/UPDATE epg_checkpoint_run/.test(item.text||''))){const fire=hooks.beforeBatch;hooks.beforeBatch=null;fire();}
   const out=await target.batch(list);
   if(hooks.afterBatch&&list.some(item=>/UPDATE epg_checkpoint_run/.test(item.text||''))){const fire=hooks.afterBatch;hooks.afterBatch=null;fire();}
   return out;};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 return {file,env:{DB:db},hooks};
}
const rows=file=>sql(file,'SELECT seq,id,type,occurred_at,rev,gen,child_count FROM event_record ORDER BY seq');
// A REAL completed checkpoint run (createRun, completeRun, loadRun) carrying the frozen witness.
async function completed(w,{runId='run-1',marks=true,events=null,extra={}}={}){
 const made={runId,startedAt:T0,runKey:'2026-11-20',updatedAt:T0,stage:'metadata',watchlist:[{id:'f0',title:'F',peopleVersion:1,metadata:{}}],pending:[],cursor:0,remaining:0,pages:1,failures:[]};
 let out=await Checkpoint.createRun(w.env.DB,made,{...ctx(),attempt:{id:'a1',startedAt:T0}});assert.equal(out.ok,true,JSON.stringify(out));
 const loaded=(await Checkpoint.loadRun(w.env.DB)).run;
 delete loaded.watchlist;
 Object.assign(loaded,{stage:'complete',completedAt:COMPLETED,events:events||[epgEvent(runId),watchlistEvent({runId})],watchlistEventFixed:true,...(marks?{epgEventPending:{...epgEvent(runId),pub:2},watchlistEventPending:true}:{}),...extra});
 out=await Checkpoint.completeRun(w.env.DB,loaded,{...ctx(),queueAttempted:true});assert.equal(out.ok,true,JSON.stringify(out));
 return (await Checkpoint.loadRun(w.env.DB)).run;
}
const saveWith=w=>(run,compose)=>Checkpoint.saveRun(w.env.DB,run,{...ctx({now:NOW+1000}),compose});
const stored=async w=>(await Checkpoint.loadRun(w.env.DB)).run;
const revisionOf=file=>Number(sql(file,'SELECT revision FROM epg_checkpoint_run')[0].revision);

// ---- the mapping: the real builders, the archive shape, the pub marker, the refusals ------------------------------------------------------------------------------------------------------------------------------
{
 const epg=V.runRecordEventInput({...epgEvent(),pub:2});
 assert.equal(epg.type,'epg');assert.equal(epg.occurredAt,COMPLETED);assert.ok(!('pub' in epg.details),'the R2 publication marker is transport, not Event content');
 assert.deepEqual(epg.refs,[]);assert.equal(epg.details.films,2);
 const wl=V.runRecordEventInput(watchlistEvent());
 assert.deepEqual(wl.refs.map(ref=>[ref.role,ref.ord,ref.sourceRef]),[['added',0,'lb1'],['removed',0,'lb2'],['removed',1,'lb3']]);
 assert.equal(wl.details.total,2);assert.equal(wl.details.baseline,false);
 // The live mapping is the import's mapping of the same object, byte for byte.
 const key=Store.legacyKeyOf('run-1-watchlist',COMPLETED);
 const imported=(await import('../src/event-history-import.js')).mapLegacyObject(key,new TextEncoder().encode(JSON.stringify(watchlistEvent())));
 assert.deepEqual(wl,imported.event,'a live and an archive Event of one type share one shape');
 assert.equal(await Store.admissionDigest(wl),await Store.admissionDigest(imported.event));
 for(const [event,expected] of [
  [{...epgEvent(),at:undefined},'run_record_event_unfrozen'],
  [{...epgEvent(),at:'not a date'},'run_record_event_unfrozen'],
  [{id:'x',type:'discovery',at:COMPLETED},'run_record_event_type'],
  [{...epgEvent(),rev:3},'event_unmappable_shape'],
  [{...watchlistEvent(),removed:[{id:'a',title:'t',year:2000,surprise:1}]},'event_unmappable_shape'],
  [null,'event_unmappable_shape'],
  [{...epgEvent(),id:7},'event_unmappable_shape'],
 ])assert.equal(await code(Promise.resolve().then(()=>V.runRecordEventInput(event))),expected,expected);
}


// ---- the authority gate: Events not `d1` refuses before anything is written; the mark and the run record stay exactly as they were -------------------------------------------------------------------------------
{
 const w=world({events:'r2'});
 assert.equal(await code(V.publishRunRecordEvent(w.env,epgEvent())),'event_authority_legacy');
 const run=await completed(w),before=revisionOf(w.file);
 const out=await V.flushRunRecordEventsD1(w.env,run,{saveWith:saveWith(w)});
 assert.equal(out.epg.outcome,'pending');assert.equal(out.epg.code,'event_authority_legacy');assert.equal(out.watchlist.outcome,'pending');
 assert.equal(count(w.file,'event_record'),0);assert.equal(revisionOf(w.file),before,'no save, no revision');
 assert.ok((await stored(w)).epgEventPending,'the stored mark stays');
}

// ---- ATOMIC acknowledgement over the REAL checkpoint: Event + cleared mark are one batch -------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const run=await completed(w);
 const before=revisionOf(w.file);
 const out=await V.flushEpgRunEventD1(w.env,run,{saveWith:saveWith(w)});
 assert.deepEqual(out,{outcome:'acknowledged',published:'published'});
 assert.equal(revisionOf(w.file),before+1);assert.deepEqual(rows(w.file).map(r=>r.id),['run-1-epg']);
 const reread=await stored(w);assert.equal(reread.epgEventPending,undefined,'the durable run record carries the cleared mark');assert.equal(reread.watchlistEventPending,true,'the other mark is untouched');
 assert.equal(await V.runRecordEventVisible(w.env,epgEvent()),true);
 // nothing owed afterwards
 assert.equal((await V.flushEpgRunEventD1(w.env,reread,{saveWith:saveWith(w)})).outcome,'none');
 // the watchlist Event, then its own mark, in its own atomic save; the first Event is not touched
 const wl=await V.flushWatchlistRunEventD1(w.env,reread,{saveWith:saveWith(w)});
 assert.equal(wl.outcome,'acknowledged');assert.deepEqual(rows(w.file).map(r=>r.id),['run-1-epg','run-1-watchlist']);
 assert.equal((await stored(w)).watchlistEventPending,undefined);
 assert.equal(await V.watchlistEventOwedD1(w.env,await stored(w)),false);
}

// ---- stale revision: the save loses, so NOTHING is published and the mark stays (no Event without its ack) ---------------------------------------------------------------------------------------------------
{
 const w=world();
 const run=await completed(w);
 w.hooks.beforeBatch=()=>sql(w.file,'DROP TRIGGER IF EXISTS epg_checkpoint_run_order;UPDATE epg_checkpoint_run SET revision=revision+1 WHERE id=1');
 const out=await V.flushEpgRunEventD1(w.env,run,{saveWith:saveWith(w)});
 assert.equal(out.outcome,'pending');assert.match(out.code,/^checkpoint_/);
 assert.equal(count(w.file,'event_record'),0,'the rollback took the Event rows with it');
 assert.ok(run.epgEventPending,'the mark is restored on the in-memory run');
 assert.ok((await stored(w)).epgEventPending,'and on the durable one');
 // a competing ack of the same Event (another executor published it first): the loser asserts the visible row, no duplicate
 const w2=world();const a=await completed(w2),b=(await stored(w2));
 assert.equal((await V.flushEpgRunEventD1(w2.env,a,{saveWith:saveWith(w2)})).outcome,'acknowledged');
 const late=await V.flushEpgRunEventD1(w2.env,b,{saveWith:saveWith(w2)});
 assert.equal(late.outcome,'pending','the stale holder loses the revision');assert.equal(count(w2.file,'event_record'),1,'one Event, never two');
}

// ---- lost reply: the batch committed, the reply is lost; the replay asserts the visible Event and clears the mark ----------------------------------------------------------------------------------------------
{
 const w=world();
 const run=await completed(w);
 w.hooks.afterBatch=()=>{throw Object.assign(new Error('network lost'),{code:'d1_reply_lost'});};
 const out=await V.flushEpgRunEventD1(w.env,run,{saveWith:saveWith(w)});
 // the write receipt proves the batch applied (the same save, Event rows included)
 assert.equal(out.outcome,'acknowledged');assert.equal(count(w.file,'event_record'),1);
 assert.equal((await stored(w)).epgEventPending,undefined);
 // the Event is visible but the mark survives (a restored older run record): the next flush asserts the row and clears the mark, no new row, no new seq
 const w2=world();const run2=await completed(w2);
 await V.publishRunRecordEvent(w2.env,run2.epgEventPending);
 const seq=rows(w2.file)[0].seq;
 const out2=await V.flushEpgRunEventD1(w2.env,run2,{saveWith:saveWith(w2)});
 assert.deepEqual(out2,{outcome:'acknowledged',published:'replayed'});assert.equal(rows(w2.file)[0].seq,seq);assert.equal(count(w2.file,'event_record'),1);
}

// ---- exact witness: unconfirmed, unfrozen, foreign, conflicting, corrupt, unreadable --------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const running=await completed(w);running.stage='seal';running.completedAt=undefined;
 assert.equal((await V.flushEpgRunEventD1(w.env,running,{saveWith:saveWith(w)})).outcome,'not_complete');
 const stale=await stored(w);stale.epgEventPending={...epgEvent(),at:'2026-12-09T09:00:00.000Z'};
 let out=await V.flushEpgRunEventD1(w.env,stale,{saveWith:saveWith(w)});assert.equal(out.code,'run_record_event_unfrozen');
 stale.epgEventPending=epgEvent('run-9');out=await V.flushEpgRunEventD1(w.env,stale,{saveWith:saveWith(w)});assert.equal(out.code,'run_record_witness_mismatch');
 assert.equal(count(w.file,'event_record'),0);
 // an unfixed watchlist witness with a pending mark is a typed refusal, never a silent `none`
 const unfixed=await stored(w);unfixed.watchlistEventFixed=false;
 out=await V.flushWatchlistRunEventD1(w.env,unfixed,{saveWith:saveWith(w)});assert.equal(out.code,'run_record_witness_unfixed');
 assert.equal(await code(V.publishRunRecordJournalD1(w.env,unfixed,{saveWith:saveWith(w)})),'run_record_witness_unfixed');
 unfixed.watchlistEventPending=undefined;assert.deepEqual(await V.publishRunRecordJournalD1(w.env,unfixed),[],'nothing fixed, nothing owed: none');
 // the watchlist witness missing / foreign / unconfirmed
 const miss=await stored(w);miss.events=[epgEvent()];assert.equal((await V.flushWatchlistRunEventD1(w.env,miss,{saveWith:saveWith(w)})).code,'run_record_witness_missing');
 const foreign=await stored(w);foreign.events=[epgEvent(),watchlistEvent({runId:'run-9'})];assert.equal((await V.flushWatchlistRunEventD1(w.env,foreign,{saveWith:saveWith(w)})).code,'run_record_witness_mismatch');
 assert.equal(await code(V.publishRunRecordJournalD1(w.env,foreign)),'run_record_witness_mismatch');
 const open=await stored(w);open.stage='seal';assert.equal(await code(V.publishRunRecordJournalD1(w.env,open)),'run_record_witness_unconfirmed');
 // a conflicting stored Event under the same identity is a typed finding, never "not visible" and never an overwrite
 await V.publishRunRecordEvent(w.env,{...epgEvent(),films:99});
 const conflict=await stored(w);
 out=await V.flushEpgRunEventD1(w.env,conflict,{saveWith:saveWith(w)});assert.equal(out.outcome,'pending');assert.equal(out.code,'event_identity_conflict');
 assert.equal(await code(V.runRecordEventVisible(w.env,epgEvent())),'event_identity_conflict');
 assert.equal(JSON.parse(sql(w.file,"SELECT details FROM event_record WHERE id='run-1-epg'")[0].details).films,99,'the stored Event is not overwritten');
 assert.ok((await stored(w)).epgEventPending,'the mark stays');
 // a corrupt child set (a reference that does not reproduce its digest) is a typed finding
 const c=world();await V.publishRunRecordEvent(c.env,watchlistEvent());
 const tampered={DB:new Proxy(c.env.DB,{get(target,key){
  if(key==='batch')return async list=>{const out=await target.batch(list);if(out?.[2]?.results?.length)out[2].results[0]={...out[2].results[0],title:'tampered'};return out;};
  const value=target[key];return typeof value==='function'?value.bind(target):value;}})};
 assert.equal(await code(V.runRecordEventVisible(tampered,watchlistEvent())),'event_record_inconsistent','a child set that does not reproduce its digest is a typed finding, never visible');
 // an unreadable store is typed, not "missing"
 const broken={DB:{prepare:()=>{throw Object.assign(new Error('x'),{code:'event_record_unavailable'});},batch:async()=>{throw new Error('down');}}};
 assert.equal(await code(V.runRecordEventVisible(broken,epgEvent())),'event_authority_unavailable','an unreadable marker is the typed authority refusal, before any visibility proof');
}

// ---- the watchlist Event: fixed time, owed by exact visibility, uncapped refusal isolated from the EPG Event ------------------------------------------------------------------------------------------------
{
 const w=world();
 const run=await completed(w);
 assert.equal(await V.watchlistEventOwedD1(w.env,run),true);
 const out=await V.flushRunRecordEventsD1(w.env,run,{saveWith:saveWith(w)});
 assert.equal(out.epg.outcome,'acknowledged');assert.equal(out.watchlist.outcome,'acknowledged');
 assert.deepEqual(rows(w.file).map(r=>r.id),['run-1-epg','run-1-watchlist']);assert.equal(rows(w.file)[1].child_count,3);
 // an event whose time is neither the completion nor anchored nor visible is untimed, never stamped
 const odd=world(),o=await completed(odd,{events:[epgEvent(),watchlistEvent({at:'2026-12-09T09:30:00.000Z'})]});
 assert.equal((await V.flushWatchlistRunEventD1(odd.env,o,{saveWith:saveWith(odd)})).code,'run_record_witness_unconfirmed','a stamp that is neither the confirmed completion nor an anchored historical occurrence is not a witness');
 // an oversized watchlist never stops the EPG Event; nothing is truncated; the mark stays and is saved with the run
 const iso=world(),big=await completed(iso,{events:[epgEvent(),watchlistEvent({added:Array.from({length:1100},(_,i)=>film(100+i)),removed:[]})]});
 const bigOut=await V.flushRunRecordEventsD1(iso.env,big,{saveWith:saveWith(iso)});
 assert.equal(bigOut.epg.outcome,'acknowledged');assert.equal(bigOut.watchlist.outcome,'pending');assert.equal(bigOut.watchlist.code,'event_inline_bound_exceeded');
 assert.equal(big.events[1].added.length,1100);assert.deepEqual(rows(iso.file).map(r=>r.id),['run-1-epg']);
}

// ---- enrich: a fill-once successor is accepted, anything else is refused; the accounting is kept; a mutation takes no new seq ----------------------------------------------------------------------------
{
 const w=world();
 const run=await completed(w);
 await V.publishRunRecordEvent(w.env,watchlistEvent());const seq=rows(w.file)[0].seq;
 const rated=watchlistEvent();rated.removed[0]={...rated.removed[0],rating:4.5,ratingObservedAt:COMPLETED};
 // deterministic clock: the injected enrich advances a frozen clock by exactly 7 ms, so the adapter's measured elapsed is exact; the real clock is always restored
 const realNow=Date.now;let clock=realNow.call(Date);const ELAPSED_MS=7;
 const enrich=async()=>{clock+=ELAPSED_MS;return {event:rated,probed:2,rated:1};};
 Date.now=()=>clock;let out;try{out=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w),enrich});}finally{Date.now=realNow;}
 assert.equal(Date.now,realNow,'the clock is restored');
 assert.equal(out.outcome,'acknowledged');
 assert.equal(sql(w.file,"SELECT count(*) AS n FROM event_ref WHERE event_id='run-1-watchlist' AND rating=4.5")[0].n,1);
 const after=await stored(w);assert.equal(after.events[1].removed[0].rating,4.5);assert.equal(after.removalPublication.probed,2);assert.equal(after.removalPublication.rated,1);assert.equal(after.removalPublication.ms,ELAPSED_MS,'the elapsed time is measured by the adapter as the Worker caller measures it; the pass returns none');
 assert.equal(rows(w.file).find(r=>r.id==='run-1-watchlist').seq>0,true);assert.equal(rows(w.file).filter(r=>r.id==='run-1-watchlist').length,1);
 // a different event is not a successor
 const bad=JSON.parse(JSON.stringify(watchlistEvent()));bad.total=99;
 const w2=world(),r2=await completed(w2);
 assert.equal((await V.flushWatchlistRunEventD1(w2.env,r2,{saveWith:saveWith(w2),enrich:async()=>({event:bad})})).code,'run_record_enrich_not_successor');
 const changed=JSON.parse(JSON.stringify(rated));changed.removed[1]={...changed.removed[1],title:'other'};
 assert.equal(V.fillOnceSuccessor(watchlistEvent(),changed),false);assert.equal(V.fillOnceSuccessor(watchlistEvent(),rated),true);
 const overwrite=JSON.parse(JSON.stringify(rated));overwrite.removed[0].rating=1;assert.equal(V.fillOnceSuccessor(rated,overwrite),false,'a stored rating is never changed');
 assert.equal(await code(V.publishRunRecordJournalD1(w2.env,await stored(w2),{saveWith:saveWith(w2),enrich:async()=>({event:bad})})),'run_record_enrich_not_successor');
 // the journal path with a successor mutates in place, no new seq
 const w3=world(),r3=await completed(w3);await V.publishRunRecordEvent(w3.env,watchlistEvent());const s3=rows(w3.file)[0].seq;
 const j=await V.publishRunRecordJournalD1(w3.env,r3,{saveWith:saveWith(w3),enrich});assert.deepEqual(j,[{id:'run-1-watchlist',outcome:'mutated'}]);assert.equal(rows(w3.file)[0].seq,s3);assert.equal(r3.events[1],rated);
}

// ---- REAL import, then live replay; removal references and the AIR-791 `sourceRunId` seam ---------------------------------------------------------------------------------------------------------------------
{
 const event=watchlistEvent(),key=AT_KEY(event);
 const source=ImportLib.memorySource({pageSize:4});
 ImportLib.putLegacy(source,{...event});
 const epg=epgEvent();ImportLib.putLegacy(source,{...epg});
 const imported=ImportLib.world({source});
 await Import.listingPass(imported.env,source);await Import.readPass(imported.env,source);
 const applied=await Import.applyPass(imported.env,source);assert.equal(applied.exceptions,0);
 assert.equal(sql(imported.file,"SELECT count(*) AS n FROM event_record WHERE origin='archive'")[0].n,2,'the REAL import wrote the archive rows');
 const seqs=rows(imported.file).map(r=>r.seq);
 const w=world({file:imported.file});
 // live replay of both frozen Events: exactly visible, no row, no seq
 assert.equal(await V.runRecordEventVisible(w.env,event),true);
 assert.equal((await V.publishRunRecordEvent(w.env,event)).outcome,'replayed');
 assert.deepEqual(rows(w.file).map(r=>r.seq),seqs);assert.equal(sql(w.file,"SELECT count(*) AS n FROM event_record WHERE origin='archive'")[0].n,2);
 // the atomic ack over an IMPORTED Event: only an assertion of the exact row is composed
 const run=await completed(w);
 const out=await V.flushRunRecordEventsD1(w.env,run,{saveWith:saveWith(w)});
 assert.equal(out.epg.published,'replayed');assert.equal(out.watchlist.published,'replayed');assert.deepEqual(rows(w.file).map(r=>r.seq),seqs);
 assert.equal((await stored(w)).epgEventPending,undefined);
 // removal references: a key fixed before the Event exists is pending, resolved afterwards; duplicates and an archive key resolve to the same Event
 const ref=eventKey=>({ref:{eventKey,sourceRunId:'run-1',at:COMPLETED},films:[{id:'lb2'}]});
 const refs=await V.removalRefStatesD1(w.env,{removalRefs:[ref(key),ref(key),ref('events/pub/'+event.id+'.json'),{ref:{eventKey:'bad key'},films:[{id:'x'}]},{ref:{eventKey:key},films:[]}]});
 assert.deepEqual(refs.map(r=>r.status),['resolved','resolved','resolved','invalid']);
 const fresh=world();
 assert.deepEqual((await V.removalRefStatesD1(fresh.env,{removalRefs:[ref(key)]})).map(r=>r.status),['pending']);
 // THE SEAM. Without a run identity AIR-791 does not see the `other` removed refs (the archive classification is preserved); with the typed handover's sourceRunId it settles exactly that run's own Event.
 const input=V.runRecordEventInput(event);assert.deepEqual(input.refs.filter(r=>r.role==='removed').map(r=>r.sourceKind),['other','other']);
 assert.equal((await Ref.settleRemovalRefD1(w.env,{eventKey:key,filmId:'lb2',rating:4,observedAt:COMPLETED})).issue,'film_not_in_event');
 assert.equal((await Ref.settleRemovalRefD1(w.env,{eventKey:key,filmId:'lb2',rating:4,observedAt:COMPLETED,sourceRunId:'run-9'})).issue,'film_not_in_event','a foreign run is refused');
 const seqBefore=rows(w.file).map(r=>r.seq);
 const settled=await Ref.settleRemovalRefD1(w.env,{eventKey:key,filmId:'lb2',rating:4,observedAt:COMPLETED,sourceRunId:'run-1'});
 assert.equal(settled.issue,null);assert.equal(settled.outcome,'mutated');
 assert.deepEqual(rows(w.file).map(r=>r.seq),seqBefore,'a fill takes no new seq');
 const row=sql(w.file,"SELECT source_kind,rating FROM event_ref WHERE event_id='run-1-watchlist' AND role='removed' AND ord=0")[0];
 assert.deepEqual([row.source_kind,row.rating],['other',4],'the archived source kind is preserved; the rating is filled once');
 assert.equal((await Ref.settleRemovalRefD1(w.env,{eventKey:key,filmId:'lb2',rating:2,observedAt:COMPLETED,sourceRunId:'run-1'})).issue,null,'idempotent: a stored rating is kept');
 assert.equal(sql(w.file,"SELECT rating FROM event_ref WHERE event_id='run-1-watchlist' AND role='removed' AND ord=0")[0].rating,4);
 // the pending replay of the frozen, unrated body is settled and never clears the rating
 assert.equal((await V.publishRunRecordEvent(w.env,event)).outcome,'replayed');
}

// ---- the historical Ratings run record over the REAL carrier (src/letterboxd-ratings.js) ---------------------------------------------------------------------------------------------------------------------
// The carrier owns due/back-off, the own-event retry, `ratingsEventAt`, the bounded carry-forward and the checked R2 put. Its one delivery seam is the Worker's `writeRatingsEvent`; here it is the adapter's D1 form.
{
 const MIN=60000,T=Date.parse('2026-11-05T15:37:00.000Z');
 function carrier({events='d1',lose=null}={}){
  const {clock,FakeDate,crypto}=makeClock(T),net=makeNetwork(),bucket=makeBucket(),ctx=loadContext({net,clock,FakeDate,crypto});
  ratingsMigrated(bucket);diaryPages(net,{pages:1,perPage:50});
  const d=world({events});
  // a lost committed reply: the Event batch commits, the reply never arrives
  const db=new Proxy(d.env.DB,{get(target,key){
   if(key==='batch')return async list=>{const out=await target.batch(list);if(lose?.armed&&list.some(item=>/INSERT INTO event_record/.test(item.text||''))){lose.armed=false;throw Object.assign(new Error('reply lost'),{code:'d1_reply_lost'});}return out;};
   const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  const d1env={DB:db};
  ctx.__d1=V.writeRatingsEventD1;ctx.__d1env=d1env;
  vm.runInContext('writeRatingsEvent=function(_env,event){return __d1(__d1env,event);}',ctx);
  return {clock,net,bucket,ctx,env:baseEnv(bucket,{...SEPARATE}),R:g(ctx,'LetterboxdRatings'),d,d1env,lose};
 }
 async function natural(c){
  const started=plain(await c.R.start(c.env,{trigger:'scheduled'}));assert.equal(started.created,true,JSON.stringify(started));
  let reply;for(let i=0;i<20;i++){reply=plain(await c.R.step(c.env,{runId:started.runId}));c.clock.now+=1000;if(reply.nextAction!=='continue')break;}
  return {runId:started.runId,reply};
 }
 const ratingsRows=c=>sql(c.d.file,"SELECT id FROM event_record WHERE type='ratings' ORDER BY seq").map(r=>r.id);
 // A natural terminal run: the real carrier built the event (ratingsEventOf) and, through the D1 seam, published it and marked the run only after exact visibility.
 {
  const c=carrier(),{runId}=await natural(c);
  assert.deepEqual(ratingsRows(c),[runId+'-ratings']);assert.ok(c.bucket.value(RUN).ratingsEventAt,'the carrier marked its own event delivered');
  assert.equal(c.bucket.snapshot()['events/items/'+'x'],undefined);assert.equal([...c.bucket.records.keys()].filter(k=>k.startsWith('events/')).length,0,'no R2 journal object: the D1 seam replaced it');
 }
 // Own-event retry is independent of the pending back-off: the authority is not `d1` (refused, owed), then `d1`: the very next look publishes and marks.
 {
  const c=carrier({events:'r2'}),{runId}=await natural(c);
  assert.deepEqual(ratingsRows(c),[]);assert.equal(c.bucket.value(RUN).ratingsEventAt,undefined,'a refused publication is not marked delivered');
  sql(c.d.file,"UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-05T20:00:00.000Z' WHERE id=1");
  assert.deepEqual(plain(await c.R.reconcileEvent(c.env,c.clock.now)),{written:1});
  assert.deepEqual(ratingsRows(c),[runId+'-ratings']);assert.ok(c.bucket.value(RUN).ratingsEventAt);
  assert.deepEqual(plain(await c.R.reconcileEvent(c.env,c.clock.now)),{written:0},'delivered once; no repeat');
 }
 // Lost committed reply: the batch committed but the seam answers failed; the next look repeats the idempotent publication (a replay) and marks.
 {
  const lose={armed:true},c=carrier({lose}),{runId}=await natural(c);
  assert.deepEqual(ratingsRows(c),[runId+'-ratings'],'the batch had committed');assert.equal(c.bucket.value(RUN).ratingsEventAt,undefined,'unproven reply: not marked');
  const seq=sql(c.d.file,"SELECT seq FROM event_record WHERE type='ratings'")[0].seq;
  assert.deepEqual(plain(await c.R.reconcileEvent(c.env,c.clock.now)),{written:1});
  assert.ok(c.bucket.value(RUN).ratingsEventAt);assert.equal(sql(c.d.file,"SELECT seq FROM event_record WHERE type='ratings'")[0].seq,seq,'a replay: no new row, no new seq');
 }
 // Failed/null checked put: a concurrent change of the run record makes the carrier's compare-and-swap lose; the Event is visible, the run is unmarked, the next look replays and marks.
 {
  const c=carrier();
  const started=plain(await c.R.start(c.env,{trigger:'scheduled'}));
  let reply;for(let i=0;i<20;i++){reply=plain(await c.R.step(c.env,{runId:started.runId}));c.clock.now+=1000;if(reply.nextAction!=='continue')break;}
  const run=c.bucket.value(RUN);delete run.ratingsEventAt;c.bucket.set(RUN,run);
  c.bucket.hooks.beforePut=async key=>{if(key===RUN){c.bucket.hooks.beforePut=null;c.bucket.set(RUN,{...c.bucket.value(RUN),touched:true});}};
  await c.R.reconcileEvent(c.env,c.clock.now);
  assert.deepEqual(ratingsRows(c),[started.runId+'-ratings']);assert.equal(c.bucket.value(RUN).ratingsEventAt,undefined,'the lost compare-and-swap left the run unmarked');
  await c.R.reconcileEvent(c.env,c.clock.now);
  assert.ok(c.bucket.value(RUN).ratingsEventAt);assert.equal(ratingsRows(c).length,1);
 }
 // Slot-owned suppression: a Letterboxd Sync slot reports through its own outbox; the carrier owes no event and nothing is published.
 {
  const c=carrier({events:'r2'}),{runId}=await natural(c);
  sql(c.d.file,"UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-05T20:00:00.000Z' WHERE id=1");
  const run=c.bucket.value(RUN);delete run.ratingsEventAt;c.bucket.set(RUN,{...run,slotKey:'slot-1'});
  assert.equal(c.R.ratingsEventOf(plain({...run,slotKey:'slot-1'})),null);
  assert.deepEqual(plain(await c.R.reconcileEvent(c.env,c.clock.now)),{written:0});
  assert.deepEqual(ratingsRows(c),[],'a slot-owned run publishes no Event through this pipeline');void runId;
 }
 // Frozen historical pending replay, retained malformed obligations and the carrier's own back-off and bound.
 {
  const c=carrier({events:'r2'}),{runId}=await natural(c);
  sql(c.d.file,"UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-05T20:00:00.000Z' WHERE id=1");
  const run=c.bucket.value(RUN);
  const frozen=plain(c.R.ratingsEventOf({...run,runId:'old-run',finishedAt:'2026-10-01T08:00:00.000Z'}));
  const bad={...frozen,id:'bad-ratings',runId:'bad',at:undefined};delete bad.at;
  run.pendingEvents=[{event:frozen,attempts:2,nextAt:0},{event:bad,attempts:1,nextAt:0},{event:{...frozen,id:'later-ratings',runId:'later'},attempts:0,nextAt:c.clock.now+DAY}];
  delete run.ratingsEventAt;c.bucket.set(RUN,run);
  await c.R.reconcileEvent(c.env,c.clock.now);
  assert.deepEqual(ratingsRows(c).sort(),['old-run-ratings',runId+'-ratings'].sort(),'the frozen historical event and the run own event are published; the malformed one is not');
  const after=c.bucket.value(RUN);
  assert.deepEqual(after.pendingEvents.map(item=>[item.event.id,item.attempts]),[['bad-ratings',2],['later-ratings',0]],'the malformed obligation is retained with the carrier back-off, the not-yet-due one untouched, the delivered one gone');
  assert.ok(after.pendingEvents[0].nextAt>c.clock.now,'back-off applied by the carrier');
  assert.equal(sql(c.d.file,"SELECT occurred_at FROM event_record WHERE id='old-run-ratings'")[0].occurred_at,frozen.at,'the frozen time is the event\'s own');
 }
 // The adapter seam itself: only `ratings`, typed failures answer 'failed'.
 {
  const w=world();
  assert.equal(await V.writeRatingsEventD1(w.env,{id:'x-ratings',type:'ratings',at:'2026-12-08T08:00:00.000Z',runId:'x',trigger:'scheduled',state:'finished',cause:null,coverage:null,diary:null,removal:null}),'written');
  assert.equal(await V.writeRatingsEventD1(w.env,epgEvent()),'failed');
  assert.equal(await V.writeRatingsEventD1(world({events:'r2'}).env,{id:'y-ratings',type:'ratings',at:'2026-12-08T08:00:00.000Z',runId:'y',trigger:'scheduled',state:'finished',cause:null,coverage:null,diary:null,removal:null}),'failed');
  assert.equal(await V.writeRatingsEventD1(w.env,{id:'x-ratings',type:'ratings',at:'2026-12-08T08:00:00.000Z',runId:'x',trigger:'scheduled',state:'error',cause:'failed',coverage:null,diary:null,removal:null}),'failed','a conflicting body is never an overwrite');
 }
}

// ---- P1.1a: a permitted MUTATION of an existing row is one batch with the pending ack ------------------------------------------------------------------------------------------------------------------------
{
 const ratedOf=()=>{const rated=watchlistEvent();rated.removed[0]={...rated.removed[0],rating:4.5,ratingObservedAt:COMPLETED};return rated;};
 const enrich=async()=>({event:ratedOf(),probed:1,rated:1});
 const snap=file=>({row:sql(file,"SELECT rev,rev_digest,seq FROM event_record WHERE id='run-1-watchlist'")[0],rating:sql(file,"SELECT rating FROM event_ref WHERE event_id='run-1-watchlist' AND role='removed' AND ord=0")[0].rating});
 const setup=async()=>{const w=world();await V.publishRunRecordEvent(w.env,watchlistEvent());const run=await completed(w,{marks:true});run.epgEventPending=undefined;await Checkpoint.saveRun(w.env.DB,run,{...ctx({now:NOW+500})});return {w,run:await stored(w)};};
 // stale revision: the rating, rev and digest are untouched and the mark stays
 {
  const {w,run}=await setup();const before=snap(w.file);
  w.hooks.beforeBatch=()=>sql(w.file,'DROP TRIGGER IF EXISTS epg_checkpoint_run_order;UPDATE epg_checkpoint_run SET revision=revision+1 WHERE id=1');
  const out=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w),enrich});
  assert.equal(out.outcome,'pending');assert.deepEqual(snap(w.file),before,'rev, digest, seq and rating are exactly as before');assert.equal(before.rating,null);
  assert.equal((await stored(w)).watchlistEventPending,true,'the durable mark stays');
 }
 // a failing statement in the same batch rolls the mutation back
 {
  const {w,run}=await setup();const before=snap(w.file);
  const failing=(r,compose)=>Checkpoint.saveRun(w.env.DB,r,{...ctx({now:NOW+1000}),compose:[...compose,w.env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT 0,'forced'")]});
  const out=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:failing,enrich});
  assert.equal(out.outcome,'pending');assert.deepEqual(snap(w.file),before);assert.equal((await stored(w)).watchlistEventPending,true);
 }
 // a competing fill between plan and commit: the loser's batch asserts the revision it planned from and rolls back; the retry settles without a new revision
 {
  const {w,run}=await setup();
  w.hooks.beforeBatch=()=>{sql(w.file,"UPDATE event_ref SET rating=3, rating_observed_at='2026-12-09T11:00:00.000Z' WHERE event_id='run-1-watchlist' AND role='removed' AND ord=0;UPDATE event_record SET rev=rev+1, rev_digest='"+'c'.repeat(64)+"' WHERE id='run-1-watchlist'");};
  const out=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w),enrich});
  assert.equal(out.outcome,'pending');assert.equal(snap(w.file).rating,3,'the competing writer\'s value stays');
 }
 // success: one batch, one new revision, the rating filled once, no new seq, the mark cleared durably
 {
  const {w,run}=await setup();const before=snap(w.file);
  const out=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w),enrich});
  assert.deepEqual(out,{outcome:'acknowledged',published:'mutated'});
  const after=snap(w.file);assert.equal(after.rating,4.5);assert.equal(Number(after.row.rev),Number(before.row.rev)+1);assert.equal(after.row.seq,before.row.seq);assert.notEqual(after.row.rev_digest,before.row.rev_digest);
  assert.equal((await stored(w)).watchlistEventPending,undefined);
  // a lost committed reply: the retry finds the successor and asserts it (no further revision)
  const w2=await setup();w2.w.hooks.afterBatch=()=>{throw Object.assign(new Error('lost'),{code:'d1_reply_lost'});};
  const lost=await V.flushWatchlistRunEventD1(w2.w.env,w2.run,{saveWith:saveWith(w2.w),enrich});
  assert.equal(lost.outcome,'acknowledged','the write receipt proves the one batch applied');assert.equal(snap(w2.w.file).rating,4.5);assert.equal((await stored(w2.w)).watchlistEventPending,undefined);
 }
}

// ---- P1.2a: the authority gate precedes any visibility proof; the witness is the COMMITTED one -------------------------------------------------------------------------------------------------------------
{
 // a hidden archive row under a non-`d1` marker is never taken as visible
 const source=ImportLib.memorySource({pageSize:4});const event=watchlistEvent();ImportLib.putLegacy(source,{...event});
 const imported=ImportLib.world({source});
 await Import.listingPass(imported.env,source);await Import.readPass(imported.env,source);await Import.applyPass(imported.env,source);
 const hidden={DB:imported.env.DB};
 assert.equal(await code(V.runRecordEventVisible(hidden,event)),'event_authority_legacy');
 assert.equal(await code(V.runRecordEventState(hidden,event)),'event_authority_legacy');
 const run={runId:'run-1',stage:'seal',watchlistEventFixed:true,events:[event],removalRefs:{ref:{eventKey:AT_KEY(event),sourceRunId:'run-1',at:event.at},films:[{id:'lb2'}]}};
 assert.equal(await code(V.watchlistEventOwedD1(hidden,run)),'event_authority_legacy','under r2 the hidden row neither makes the event "not owed" nor "untimed"');
 // fabricated complete object versus the committed checkpoint record
 const w=world();const fabricated=completeRun({watchlistEventFixed:true});
 assert.equal(await code(V.publishRunRecordJournalD1(w.env,fabricated,{saveWith:saveWith(w)})),'run_record_witness_unconfirmed','a complete-looking object the checkpoint never committed is not a witness');
 assert.equal(count(w.file,'event_record'),0);
 const real=await completed(w);
 assert.deepEqual((await V.publishRunRecordJournalD1(w.env,real,{saveWith:saveWith(w)})).map(i=>i.outcome),['published'],'the committed complete record is');
 // P1.2b: a REAL running checkpoint record whose frozen watchlist Event is an older occurrence anchored by its own persisted removal reference
 const old=watchlistEvent({at:'2026-12-01T08:00:00.000Z'});
 const refOf=(over={})=>({ref:{eventKey:Store.legacyKeyOf(old.id,old.at),sourceRunId:'run-1',at:old.at,...over},films:[{id:'lb2'}]});
 const running=async(w,{ref=refOf(),events=[epgEvent(),old]}={})=>{
  const made={runId:'run-1',startedAt:T0,runKey:'2026-11-20',updatedAt:T0,stage:'metadata',watchlist:[{id:'f0',title:'F',peopleVersion:1,metadata:{}}],pending:[],cursor:0,remaining:0,pages:1,failures:[]};
  assert.equal((await Checkpoint.createRun(w.env.DB,made,{...ctx(),attempt:{id:'a1',startedAt:T0}})).ok,true);
  const loaded=(await Checkpoint.loadRun(w.env.DB)).run;
  Object.assign(loaded,{events,watchlistEventFixed:true,...(ref?{removalRefs:ref}:{})});
  assert.equal((await Checkpoint.saveRun(w.env.DB,loaded,ctx({now:NOW+500}))).ok,true);
  return stored(w);
 };
 // a fabricated same-run anchor on an object the checkpoint never saw, and a persisted foreign / nullable / wrong-time anchor, are refused; nothing is published
 const w2=world();const run2=await running(w2);
 const fab={runId:'run-1',stage:'metadata',watchlistEventFixed:true,events:[old],removalRefs:refOf()};
 assert.equal(await code(V.publishRunRecordJournalD1(w2.env,fab,{saveWith:saveWith(w2)})),'run_record_witness_unconfirmed','an invented in-memory anchor is not a witness');
 // a supplied reference the checkpoint did not persist cannot anchor a changed body
 const changed=await stored(w2);changed.events[1]={...old,removed:[...old.removed,{id:'zz',title:'Z'}]};
 assert.equal(await code(V.publishRunRecordJournalD1(w2.env,changed,{saveWith:saveWith(w2)})),'run_record_witness_unconfirmed','a body changed after the checkpoint is refused');
 assert.equal(count(w2.file,'event_record'),0);
 for(const [name,ref] of [['foreign run',refOf({sourceRunId:'run-9'})],['nullable run',refOf({sourceRunId:null})],['nullable time',refOf({at:null})],['wrong time',refOf({at:'2026-12-02T08:00:00.000Z'})]]){
  const wn=world();const rn=await running(wn,{ref});
  assert.equal(await code(V.publishRunRecordJournalD1(wn.env,rn,{saveWith:saveWith(wn)})),'run_record_witness_unconfirmed',name+' is not an anchor');assert.equal(count(wn.file,'event_record'),0);
 }
 // a stale or superseded checkpoint: the record moved on after it was loaded
 const w3=world();const run3=await running(w3);
 const other=await stored(w3);assert.equal((await Checkpoint.saveRun(w3.env.DB,other,ctx({now:NOW+700}))).ok,true);
 assert.equal(await code(V.publishRunRecordJournalD1(w3.env,run3,{saveWith:saveWith(w3)})),'run_record_witness_stale','a record that is no longer the checkpoint head is not a witness');
 assert.equal(count(w3.file,'event_record'),0);
 // the genuine committed historical anchor publishes ONCE, at its own older time, through the checked save; the replay is a no-op with no new seq and no write
 const head=await stored(w3);
 assert.deepEqual((await V.publishRunRecordJournalD1(w3.env,head,{saveWith:saveWith(w3)})).map(i=>i.outcome),['published']);
 assert.equal(sql(w3.file,"SELECT occurred_at FROM event_record WHERE id='run-1-watchlist'")[0].occurred_at,old.at,'never retimed');
 const seq=rows(w3.file)[0].seq,rev=revisionOf(w3.file);
 const again=await stored(w3);
 assert.deepEqual((await V.publishRunRecordJournalD1(w3.env,again)).map(i=>i.outcome),['replayed'],'an already visible historical occurrence needs no save');
 assert.equal(rows(w3.file)[0].seq,seq);assert.equal(revisionOf(w3.file),rev,'a historical replay writes nothing');
 // without the checked save a journal that must publish refuses and writes nothing
 const w4=world();const run4=await running(w4);
 assert.equal(await code(V.publishRunRecordJournalD1(w4.env,run4)),'run_record_save_required');assert.equal(count(w4.file,'event_record'),0);
 // an actual journal rollback: the checkpoint batch loses (competing writer) and the Event rows roll back with it
 const w5=world();const run5=await running(w5);
 w5.hooks.beforeBatch=()=>sql(w5.file,'UPDATE epg_checkpoint_run SET revision=revision+1');
 assert.equal(await code(V.publishRunRecordJournalD1(w5.env,run5,{saveWith:saveWith(w5)})),'checkpoint_indeterminate','a lost checkpoint save is a typed throw');
 assert.equal(count(w5.file,'event_record'),0,'the Event rows rolled back with the failed save');
 // a completed record with an OLDER anchored occurrence: the flush keeps the historical time (no retiming)
 const w6=world();
 const doneOld=await completed(w6,{events:[epgEvent(),old],marks:false,extra:{removalRefs:refOf()}});
 doneOld.watchlistEventPending=true;
 const flushed=await V.flushWatchlistRunEventD1(w6.env,doneOld,{saveWith:saveWith(w6)});
 assert.equal(flushed.outcome,'acknowledged');assert.equal(sql(w6.file,"SELECT occurred_at FROM event_record WHERE id='run-1-watchlist'")[0].occurred_at,old.at);
 // authority first on the journal path (a hidden archive row or a non-d1 marker), and no write on a refusal
 const r2=world({events:'r2'});const run7=await running(r2);
 assert.equal(await code(V.publishRunRecordJournalD1(r2.env,run7,{saveWith:saveWith(r2)})),'event_authority_legacy');assert.equal(count(r2.file,'event_record'),0);
}

// ---- P1.2b (fourth review): an older occurrence already visible after the removal handover consumed the references -------------------------------------------------------------------------------------------------
{
 const old=watchlistEvent({at:'2026-12-01T08:00:00.000Z'});
 const seqOf=file=>sql(file,"SELECT seq,occurred_at,rev FROM event_record WHERE id='run-1-watchlist'")[0];
 // a real completed record, the old frozen occurrence, NO removalRefs (the handover consumed them); the exact Event is already visible
 const w=world();await V.publishRunRecordEvent(w.env,old);
 const run=await completed(w,{events:[epgEvent(),old],marks:false});
 assert.equal(run.removalRefs,undefined);
 const before=seqOf(w.file),revision=revisionOf(w.file);
 assert.equal(await V.watchlistEventOwedD1(w.env,run),false,'read-only owed check: exactly visible, nothing owed');
 assert.deepEqual((await V.publishRunRecordJournalD1(w.env,run)).map(i=>i.outcome),['replayed'],'journal replay needs no save');
 assert.deepEqual(await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w)}),{outcome:'visible'});
 assert.deepEqual(seqOf(w.file),before);assert.equal(revisionOf(w.file),revision,'a replay writes nothing');
 // a late rating plus the removal accounting: one composed batch, the occurrence and seq unchanged
 const rated=JSON.parse(JSON.stringify(old));rated.removed[0]={...rated.removed[0],rating:4.5,ratingObservedAt:old.at};
 assert.equal(await V.watchlistEventOwedD1(w.env,run),false);
 const out=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w),enrich:async()=>({event:rated,probed:1,rated:1})});
 assert.deepEqual(out,{outcome:'acknowledged',published:'mutated'});
 const after=seqOf(w.file);assert.equal(after.seq,before.seq);assert.equal(after.occurred_at,old.at,'never retimed');assert.equal(Number(after.rev),Number(before.rev)+1);
 assert.equal((await stored(w)).removalPublication.rated,1);
 // negatives: an absent Event is not inserted on an unanchored historical stamp; a different body under the id is a conflict; a foreign identity and a non-d1 marker are refused
 const wa=world();const absent=await completed(wa,{events:[epgEvent(),old],marks:false});
 assert.equal(await code(V.publishRunRecordJournalD1(wa.env,absent,{saveWith:saveWith(wa)})),'run_record_witness_unconfirmed');
 assert.equal((await V.flushWatchlistRunEventD1(wa.env,absent,{saveWith:saveWith(wa)})).code,'run_record_witness_unconfirmed');
 assert.equal(count(wa.file,'event_record'),0,'nothing is inserted without an anchor or a visible Event');
 const wc=world();await V.publishRunRecordEvent(wc.env,watchlistEvent({at:old.at,added:[film(7)]}));
 const conflicting=await completed(wc,{events:[epgEvent(),old],marks:false});
 assert.equal(await code(V.publishRunRecordJournalD1(wc.env,conflicting,{saveWith:saveWith(wc)})),'event_identity_conflict');
 const wf=world();const foreign=await completed(wf,{events:[epgEvent(),watchlistEvent({runId:'run-9',at:old.at})],marks:false});
 assert.equal(await code(V.publishRunRecordJournalD1(wf.env,foreign,{saveWith:saveWith(wf)})),'run_record_witness_mismatch');
 const wr=world({events:'r2'});const legacy=await completed(wr,{events:[epgEvent(),old],marks:false});
 assert.equal(await code(V.publishRunRecordJournalD1(wr.env,legacy,{saveWith:saveWith(wr)})),'event_authority_legacy');assert.equal(count(wr.file,'event_record'),0);
 // an anchor authorizing a FIRST publication names ACTUAL removed films of the Event
 const wm=world();
 const mk=async films=>{const made={runId:'run-1',startedAt:T0,runKey:'2026-11-20',updatedAt:T0,stage:'metadata',watchlist:[{id:'f0',title:'F',peopleVersion:1,metadata:{}}],pending:[],cursor:0,remaining:0,pages:1,failures:[]};
  assert.equal((await Checkpoint.createRun(wm.env.DB,made,{...ctx(),attempt:{id:'a1',startedAt:T0}})).ok,true);
  const loaded=(await Checkpoint.loadRun(wm.env.DB)).run;Object.assign(loaded,{events:[epgEvent(),old],watchlistEventFixed:true,removalRefs:{ref:{eventKey:Store.legacyKeyOf(old.id,old.at),sourceRunId:'run-1',at:old.at},films}});
  assert.equal((await Checkpoint.saveRun(wm.env.DB,loaded,ctx({now:NOW+500}))).ok,true);return stored(wm);};
 const bad=await mk([{id:'not-removed'}]);
 assert.equal(await code(V.publishRunRecordJournalD1(wm.env,bad,{saveWith:saveWith(wm)})),'run_record_witness_unconfirmed','a non-empty membership of films the Event did not remove is not an anchor');
 assert.equal(count(wm.file,'event_record'),0);
}

// ---- P1.3a: recent-window and explicit handover share ONE typed EPG-occurrence eligibility --------------------------------------------------------------------------------------------------------------------
{
 const row=(id,details,type='watchlist')=>({row:{id,type,details:JSON.stringify(details)}});
 assert.equal(Ref.epgOccurrenceOf(row('run-1-watchlist',{total:2,baseline:false})),'run-1');
 assert.equal(Ref.epgOccurrenceOf(row('baseline-watchlist',{total:2,baseline:true})),'baseline');
 for(const bad of [row('run-1-watchlist',{total:2,outcome:'rated'}),row('run-1-watchlist',{baseline:false}),row('removal-x',{total:1}),row('run-1-watchlist',{total:1},'discovery'),{row:{id:'run-1-watchlist',type:'watchlist',details:'{not json'}},{}])assert.equal(Ref.epgOccurrenceOf(bad),null);
 const make=async()=>{
  const source=ImportLib.memorySource({pageSize:4});
  const dup=watchlistEvent({removed:[film(2),film(3),film(2)]});ImportLib.putLegacy(source,{...dup});
  const imported=ImportLib.world({source});await Import.listingPass(imported.env,source);await Import.readPass(imported.env,source);await Import.applyPass(imported.env,source);
  return world({file:imported.file,events:'d1'});
 };
 const rowsOf=w=>sql(w.file,"SELECT ord,source_kind,rating,rating_observed_at FROM event_ref WHERE event_id='run-1-watchlist' AND role='removed' ORDER BY ord");
 // recent window: every proven EPG copy (duplicates included) is filled, the archived kind and seq preserved, a confirmed rating kept
 const w=await make();const seqs=rows(w.file).map(r=>r.seq);
 const summary=await Ref.enrichRecentRemovalRatingsD1(w.env,{lb2:4,lb3:3.5},COMPLETED);
 assert.equal(summary.enriched,1);assert.deepEqual(rowsOf(w).map(r=>[r.source_kind,r.rating]),[['other',4],['other',3.5],['other',4]]);
 assert.deepEqual(rows(w.file).map(r=>r.seq),seqs);
 const again=await Ref.enrichRecentRemovalRatingsD1(w.env,{lb2:1,lb3:1},COMPLETED);assert.equal(again.kept,1);assert.deepEqual(rowsOf(w).map(r=>r.rating),[4,3.5,4],'a confirmed rating is never changed');
 // explicit handover parity: the same Event, the same copies, by the run it names
 const h=await make();const key=AT_KEY(watchlistEvent());
 for(const filmId of ['lb2','lb3'])await Ref.settleRemovalRefD1(h.env,{eventKey:key,filmId,rating:filmId==='lb2'?4:3.5,observedAt:COMPLETED,sourceRunId:'run-1'});
 assert.deepEqual(rowsOf(h).map(r=>[r.source_kind,r.rating]),rowsOf(w).map(r=>[r.source_kind,r.rating]),'handover and recent window agree');
 // a foreign run and an unknown identity change nothing
 const f=await make();
 assert.equal((await Ref.settleRemovalRefD1(f.env,{eventKey:key,filmId:'lb2',rating:4,observedAt:COMPLETED,sourceRunId:'run-9'})).issue,'film_not_in_event');
 assert.equal((await Ref.settleRemovalRefD1(f.env,{eventKey:key,filmId:'lb9',rating:4,observedAt:COMPLETED,sourceRunId:'run-1'})).issue,'film_not_in_event');
 assert.deepEqual(rowsOf(f).map(r=>r.rating),[null,null,null]);
}

// ---- the sizing gate over the REAL plan bytes -------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const atBound=watchlistEvent({added:Array.from({length:Store.INLINE_MAX_REFS},(_,i)=>film(1000+i)),removed:[]});
 const measured=V.measureRunRecordEvent(atBound);
 assert.equal(measured.fits,true);assert.equal(measured.refs,Store.INLINE_MAX_REFS);
 const plan=await Store.planEventInsert(w.env,V.runRecordEventInput(atBound));
 const bytes=plan.statements.map(st=>Buffer.byteLength(JSON.stringify(st.params??[])));
 assert.ok(Math.max(...bytes)<=Store.STATEMENT_BYTES,'every statement of the REAL plan stays inside the budget (max '+Math.max(...bytes)+' bytes, '+plan.statements.length+' statements)');
 assert.equal((await V.publishRunRecordEvent(w.env,atBound)).outcome,'published');assert.equal(count(w.file,'event_ref',"event_id='run-1-watchlist'"),Store.INLINE_MAX_REFS);
 const over=watchlistEvent({runId:'run-2',added:Array.from({length:Store.INLINE_MAX_REFS+1},(_,i)=>film(5000+i)),removed:[]});
 const gate=V.measureRunRecordEvent(over);assert.equal(gate.fits,false);assert.equal(gate.refusal,'event_inline_bound_exceeded');
 assert.equal(await code(V.publishRunRecordEvent(w.env,over)),'event_inline_bound_exceeded');assert.equal(count(w.file,'event_record',"id='run-2-watchlist'"),0);
 const fat=watchlistEvent({runId:'run-3',added:[film(1,{title:'я'.repeat(50000)})],removed:[]});assert.equal(await code(V.publishRunRecordEvent(w.env,fat)),'event_inline_bound_exceeded');
}

// ---- P1.3b: the REAL Worker stored-rating pass (`storedRemovalRatings`) over seeded confirmed facts, through the adapter's enrich seam, with the adapter's own measured `ms` ---------------------------------------------------
{
 const T=Date.parse('2026-12-09T09:00:00.000Z'),at=ms=>new Date(ms).toISOString();
 const {clock,FakeDate,crypto}=makeClock(T),net=makeNetwork(),bucket=makeBucket(),rctx=loadContext({net,clock,FakeDate,crypto});
 const r2env=baseEnv(bucket,{...SEPARATE}),Facts=g(rctx,'LetterboxdFacts');
 const rate=(id,rating)=>Facts.recordFilmFacts(r2env,id,{watched:true,rating},{observedAt:at(T-3600000),source:'letterboxd_diary',sourceRef:'diary:viewing:'+id});
 await rate('lb2',4.5);await rate('lb3',null);
 const factsBefore=JSON.stringify(bucket.snapshot());
 const realEnrich=event=>rctx.storedRemovalRatings(r2env,event);
 const ratingOf=(rowsList,id)=>rowsList.find(r=>r.source_ref===id)?.rating??null;
 const refRows=file=>sql(file,"SELECT source_ref, rating FROM event_ref WHERE event_id='run-1-watchlist' AND role='removed' ORDER BY ord");
 // 1. an EXISTING visible event: the real pass fills lb2 (a confirmed fact) once; lb3 has no rating fact and stays unrated; one revision, the same seq
 {
  const w=world();await V.publishRunRecordEvent(w.env,watchlistEvent());
  const run=await completed(w,{marks:true});run.epgEventPending=undefined;await Checkpoint.saveRun(w.env.DB,run,{...ctx({now:NOW+500}),});
  const live=await stored(w);live.watchlistEventPending=true;
  const seq=rows(w.file)[0].seq;
  const out=await V.flushWatchlistRunEventD1(w.env,live,{saveWith:saveWith(w),enrich:realEnrich});
  assert.deepEqual(out,{outcome:'acknowledged',published:'mutated'});
  assert.equal(ratingOf(refRows(w.file),'lb2'),4.5);assert.equal(ratingOf(refRows(w.file),'lb3'),null);assert.equal(rows(w.file)[0].seq,seq);
  const kept=await stored(w);assert.equal(kept.removalPublication.probed,2);assert.equal(kept.removalPublication.rated,1);
  assert.ok(Number.isInteger(kept.removalPublication.ms)&&kept.removalPublication.ms>=0,'ms is measured by the adapter around the real pass');
  assert.equal(kept.watchlistEventPending,undefined);
  assert.equal(JSON.stringify(bucket.snapshot()),factsBefore,'the confirmed facts are only read, never written');
 }
 // 2. before the first publication: the first visibility already carries the stored rating (one insert, no later mutation)
 {
  const w=world();const run=await completed(w,{marks:true});run.epgEventPending=undefined;await Checkpoint.saveRun(w.env.DB,run,{...ctx({now:NOW+500})});
  const live=await stored(w);live.watchlistEventPending=true;
  const out=await V.flushWatchlistRunEventD1(w.env,live,{saveWith:saveWith(w),enrich:realEnrich});
  assert.deepEqual(out,{outcome:'acknowledged',published:'published'});
  assert.equal(ratingOf(refRows(w.file),'lb2'),4.5);assert.equal(count(w.file,'event_record'),1);
  assert.equal(JSON.stringify(bucket.snapshot()),factsBefore);
 }
 // 3. an existing rating on the event is retained (never probed, never replaced by the stored fact)
 {
  const w=world();const held=watchlistEvent();held.removed[0]={...held.removed[0],rating:3,ratingObservedAt:COMPLETED};
  const run=await completed(w,{marks:true,events:[epgEvent(),held]});run.epgEventPending=undefined;await Checkpoint.saveRun(w.env.DB,run,{...ctx({now:NOW+500})});
  const live=await stored(w);live.watchlistEventPending=true;
  const out=await V.flushWatchlistRunEventD1(w.env,live,{saveWith:saveWith(w),enrich:realEnrich});
  assert.equal(out.outcome,'acknowledged');assert.equal(ratingOf(refRows(w.file),'lb2'),3,'the rating the event already carries is retained');
  assert.equal((await stored(w)).removalPublication.probed,1,'only the unrated removed film was probed');
 }
}

// ---- P1.4b: the REAL carrier over its bound, a lost committed R2 put reply, and the items the carrier filters ------------------------------------------------------------------------------------------------------------
{
 const T=Date.parse('2026-11-05T15:37:00.000Z');
 function carrier(events){
  const {clock,FakeDate,crypto}=makeClock(T),net=makeNetwork(),bucket=makeBucket(),ctx2=loadContext({net,clock,FakeDate,crypto});
  ratingsMigrated(bucket);diaryPages(net,{pages:1,perPage:50});
  const d=world({events});
  ctx2.__d1=V.writeRatingsEventD1;ctx2.__d1env=d.env;
  vm.runInContext('writeRatingsEvent=function(_env,event){return __d1(__d1env,event);}',ctx2);
  return {clock,net,bucket,ctx:ctx2,env:baseEnv(bucket,{...SEPARATE}),R:g(ctx2,'LetterboxdRatings'),d};
 }
 const finish=async c=>{const started=plain(await c.R.start(c.env,{trigger:'scheduled'}));for(let i=0;i<20;i++){const reply=plain(await c.R.step(c.env,{runId:started.runId}));c.clock.now+=1000;if(reply.nextAction!=='continue')break;}return started.runId;};
 const open=c=>sql(c.d.file,"UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-05T20:00:00.000Z' WHERE id=1");
 // 1. replacing a terminal run that owes MORE than the bound: the carrier keeps the newest 60, counts the dropped in `eventsDropped`, de-duplicates its own event, and keeps its own event
 {
  const c=carrier('r2'),runId=await finish(c);
  const run=c.bucket.value(RUN);delete run.ratingsEventAt;
  const own=plain(c.R.ratingsEventOf(run));
  const later=c.clock.now+DAY;
  run.pendingEvents=[...Array.from({length:64},(_,i)=>({event:{...own,id:'p'+String(i).padStart(2,'0')+'-ratings',runId:'p'+i},attempts:1,nextAt:later})),{event:own,attempts:0,nextAt:later}];
  c.bucket.set(RUN,run);
  c.clock.now+=60000;
  const next=plain(await c.R.start(c.env,{trigger:'scheduled'}));assert.equal(next.created,true);
  const after=c.bucket.value(RUN);
  assert.equal(after.pendingEvents.length,60,'bounded at the carrier\'s own maximum');
  assert.equal(after.eventsDropped,5,'65 distinct obligations (64 + own, the duplicate own entry counted once) minus 60 are counted as dropped');
  assert.equal(after.pendingEvents[0].event.id,'p05-ratings','the oldest are the ones discarded');
  assert.equal(after.pendingEvents.at(-1).event.id,runId+'-ratings','the run own event is retained');
  assert.equal(new Set(after.pendingEvents.map(item=>item.event.id)).size,60,'no duplicate obligation');
  assert.equal(count(c.d.file,'event_record'),0,'authority not d1: nothing was published, everything is still owed');
 }
 // 2. a COMMITTED checked R2 put whose reply is lost: the Event is visible, the run record already carries the mark; the next look finds it and publishes nothing again
 {
  const c=carrier('r2'),runId=await finish(c);open(c);
  const realPut=c.bucket.put.bind(c.bucket);let armed=true;
  c.bucket.put=async(key,value,options)=>{const out=await realPut(key,value,options);if(armed&&key===RUN){armed=false;throw new Error('reply lost after commit');}return out;};
  c.clock.now+=60000;
  await c.R.reconcileEvent(c.env,c.clock.now);
  assert.equal(armed,false,'the checked put was attempted and committed');
  assert.deepEqual(sql(c.d.file,"SELECT id FROM event_record WHERE type='ratings'").map(r=>r.id),[runId+'-ratings']);
  assert.ok(c.bucket.value(RUN).ratingsEventAt,'the committed put marked the run although its reply never arrived');
  const seq=sql(c.d.file,"SELECT seq FROM event_record WHERE type='ratings'")[0].seq;
  assert.deepEqual(plain(await c.R.reconcileEvent(c.env,c.clock.now)),{written:0},'the reread finds the committed mark: nothing is owed');
  assert.equal(count(c.d.file,'event_record',"type='ratings'"),1);assert.equal(sql(c.d.file,"SELECT seq FROM event_record WHERE type='ratings'")[0].seq,seq,'no duplicate Event, no new seq');
 }
 // 3. ACTUAL behaviour for an obligation without an id: the carrier filters it (it cannot be retried or published). It is neither retained nor counted as dropped.
 {
  const c=carrier('r2'),runId=await finish(c);
  const run=c.bucket.value(RUN);const own=plain(c.R.ratingsEventOf(run));
  run.pendingEvents=[{event:{...own,id:undefined},attempts:0,nextAt:0},{event:{...own,id:'ok-ratings',runId:'ok'},attempts:0,nextAt:c.clock.now+DAY}];
  c.bucket.set(RUN,run);c.clock.now+=60000;
  await c.R.start(c.env,{trigger:'scheduled'});
  const after=c.bucket.value(RUN);
  assert.deepEqual(after.pendingEvents.map(item=>item.event.id).sort(),['ok-ratings',runId+'-ratings'].sort(),'an item without an id is not carried');
  assert.equal(after.eventsDropped??0,0,'the carrier does not count it as dropped: this is an inventory gap of the historical carrier, documented, not a new policy here');
 }
}

// ---- AIR-720 P1.4a: the WIDE watchlist through the staged contract, composed with the REAL checkpoint save -------------------------------------------------------------------------------------------------
// ADR 0240 decision 7 over the real carrier: the uncapped diff is staged under the caller's FINITE grant, and its finalization joins the checkpoint batch (so the pending mark clears or rolls back WITH the Event).
{
 const CARRIER=fs.readFileSync('migrations/0074_event_generation_staging.sql','utf8');
 const wide=(n=1100)=>[epgEvent(),watchlistEvent({added:Array.from({length:n},(_,i)=>film(100+i)),removed:[]})];
 const staged=async(n=1100)=>{
  const w=world();
  const done=sqliteSync(['-bail',w.file],{input:CARRIER,encoding:'utf8',maxBuffer:1<<28});assert.equal(done.status,0,done.stderr);
  return {w,run:await completed(w,{events:wide(n)})};
 };
 const stageRows=file=>count(file,'event_stage');
 // 1. a grant that cannot cover the Event leaves it OWED: typed defer, the mark and the run record untouched, nothing visible
 {
  const {w,run}=await staged();const before=revisionOf(w.file);
  const out=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w),stageBudget:6});
  assert.equal(out.outcome,'pending');assert.equal(out.code,'event_stage_in_progress');
  assert.equal(revisionOf(w.file),before,'no save');assert.ok(run.watchlistEventPending,'the mark stays');
  assert.equal(count(w.file,'event_record','id=\'run-1-watchlist\''),0);
 }
 // 2. the default grant covers it: ONE atomic checkpoint batch, the mark cleared in the same save, the set sealed and drained into the parent
 {
  const {w,run}=await staged();
  const out=await V.flushRunRecordEventsD1(w.env,run,{saveWith:saveWith(w)});
  assert.equal(out.epg.outcome,'acknowledged');assert.equal(out.watchlist.outcome,'acknowledged',JSON.stringify(out.watchlist));
  const rec=rows(w.file).find(r=>r.id==='run-1-watchlist');assert.equal(rec.child_count,1100);
  assert.ok(!(await stored(w)).watchlistEventPending,'cleared in the same batch');
  // 3. replay: nothing owed, nothing rewritten
  const again=await V.flushWatchlistRunEventD1(w.env,await stored(w),{saveWith:saveWith(w)});
  assert.ok(["none","visible"].includes(again.outcome),JSON.stringify(again));
  assert.equal(count(w.file,'event_record','id=\'run-1-watchlist\''),1);
 }
 // 4. a stale checkpoint (a competing save wins first) rolls the WHOLE batch back: no Event row, the mark stays; the staged set is retained for the retry, and the retry then publishes
 {
  const {w,run}=await staged();
  w.hooks.beforeBatch=()=>sql(w.file,"UPDATE epg_checkpoint_run SET revision=revision+1");
  const lost=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w)});
  assert.equal(lost.outcome,'pending');assert.ok(lost.code,'a typed reason');
  assert.equal(count(w.file,'event_record','id=\'run-1-watchlist\''),0,'nothing visible');assert.ok(run.watchlistEventPending,'the mark is restored');
  const fresh=await stored(w);
  const retry=await V.flushWatchlistRunEventD1(w.env,fresh,{saveWith:(r,c)=>Checkpoint.saveRun(w.env.DB,r,{...ctx({now:NOW+2000}),compose:c})});
  assert.equal(retry.outcome,'acknowledged',JSON.stringify(retry));
  assert.equal(count(w.file,'event_record','id=\'run-1-watchlist\''),1);
 }
 // 5. a LOST REPLY after the commit: the retry finds the mark already cleared, never a second Event
 {
  const {w,run}=await staged();
  w.hooks.afterBatch=()=>{throw Object.assign(new Error('network lost'),{code:'d1_reply_lost'});};
  await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w)}).catch(()=>{});
  const reread=await stored(w);
  const again=await V.flushWatchlistRunEventD1(w.env,reread,{saveWith:saveWith(w)});
  assert.ok(['none','visible','acknowledged'].includes(again.outcome),again.outcome);
  assert.equal(count(w.file,'event_record','id=\'run-1-watchlist\''),1,'exactly one Event');
 }
}


// ---- no src file imports the adapter (the Worker bundle scopes it); the legacy delivery is unchanged on the r2 route ---------------------------------------------------------------------------------------------------------------------------------------
{
 const importers=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='run-record-event-visibility-d1.js').filter(name=>fs.readFileSync('src/'+name,'utf8').includes('run-record-event-visibility-d1'));
 assert.deepEqual(importers,[]);
 const worker=fs.readFileSync('src/worker.js','utf8');
 for(const name of ['flushEpgEvent','flushWatchlistEvent','persistEvents','stampWatchlistCompletion','watchlistEventOwed'])assert.ok(worker.includes('function '+name),name+' stays as it was');
 // AIR-720: the Worker reaches the adapter ONLY behind the marker route (`eventsRoute`), never unconditionally.
 for(const name of ['flushEpgRunEventD1','flushWatchlistRunEventD1']){
  const at=worker.indexOf('RunRecordEventVisibilityD1.'+name);
  assert.ok(at>0,name+' is wired');
  assert.ok(worker.lastIndexOf("route==='d1'",at)>worker.lastIndexOf('async function ',at),name+' only on the d1 route');
 }
}
console.log('run-record-event-visibility-d1: ok');
