// AIR-789 / ADR 0240 decision 5: the D1 visibility adapter of the run-record Events (src/run-record-event-visibility-d1.js), atomic with the REAL EPG checkpoint (same D1) and external-ack for the Ratings carrier.
// Offline: the REAL migrations on scratch sqlite behind the D1 stand-in, the REAL shared publisher, the REAL Events authority marker, the REAL AIR-791 reference module and the REAL event builders of src/worker.js (epgEvent,
// watchlistEvent). The env has NO R2 bucket: any R2 access would throw. INERT: nothing here activates a production path; the legacy R2 delivery is not touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import * as V from '../src/run-record-event-visibility-d1.js';
import * as Store from '../src/event-record-store.js';
import * as Ref from '../src/event-reference-d1.js';
import * as Checkpoint from '../src/epg-checkpoint-d1.js';
import * as Import from '../src/event-history-import.js';
import * as ImportLib from './event-history-import-lib.mjs';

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
 const file=given||migrated();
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
 assert.equal(await code(V.publishRunRecordJournalD1(w.env,unfixed)),'run_record_witness_unfixed');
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
 assert.equal(await code(V.runRecordEventVisible(broken,epgEvent())),'event_record_unavailable');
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
 assert.equal((await V.flushWatchlistRunEventD1(odd.env,o,{saveWith:saveWith(odd)})).code,'run_record_event_untimed');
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
 const enrich=async()=>({event:rated,probed:2,rated:1,ms:3});
 const out=await V.flushWatchlistRunEventD1(w.env,run,{saveWith:saveWith(w),enrich});
 assert.equal(out.outcome,'acknowledged');
 assert.equal(sql(w.file,"SELECT count(*) AS n FROM event_ref WHERE event_id='run-1-watchlist' AND rating=4.5")[0].n,1);
 const after=await stored(w);assert.equal(after.events[1].removed[0].rating,4.5);assert.deepEqual(after.removalPublication,{probed:2,rated:1,ms:3});
 assert.equal(rows(w.file).find(r=>r.id==='run-1-watchlist').seq>0,true);assert.equal(rows(w.file).filter(r=>r.id==='run-1-watchlist').length,1);
 // a different event is not a successor
 const bad=JSON.parse(JSON.stringify(watchlistEvent()));bad.total=99;
 const w2=world(),r2=await completed(w2);
 assert.equal((await V.flushWatchlistRunEventD1(w2.env,r2,{saveWith:saveWith(w2),enrich:async()=>({event:bad})})).code,'run_record_enrich_not_successor');
 const changed=JSON.parse(JSON.stringify(rated));changed.removed[1]={...changed.removed[1],title:'other'};
 assert.equal(V.fillOnceSuccessor(watchlistEvent(),changed),false);assert.equal(V.fillOnceSuccessor(watchlistEvent(),rated),true);
 const overwrite=JSON.parse(JSON.stringify(rated));overwrite.removed[0].rating=1;assert.equal(V.fillOnceSuccessor(rated,overwrite),false,'a stored rating is never changed');
 assert.equal(await code(V.publishRunRecordJournalD1(w2.env,await stored(w2),{enrich:async()=>({event:bad})})),'run_record_enrich_not_successor');
 // the journal path with a successor mutates in place, no new seq
 const w3=world(),r3=await completed(w3);await V.publishRunRecordEvent(w3.env,watchlistEvent());const s3=rows(w3.file)[0].seq;
 const j=await V.publishRunRecordJournalD1(w3.env,r3,{enrich});assert.deepEqual(j,[{id:'run-1-watchlist',outcome:'mutated'}]);assert.equal(rows(w3.file)[0].seq,s3);assert.equal(r3.events[1],rated);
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

// ---- the historical Ratings run record over the REAL carrier ----------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const ratings=(runId,extra={})=>({id:runId+'-ratings',type:'ratings',at:'2026-12-08T08:00:00.000Z',runId,trigger:'scheduled',state:'finished',cause:null,coverage:null,diary:{pages:1,rows:2,added:1,updated:0,written:1,unchanged:1,skipped:0,conflicts:0},removal:{pending:0,checked:0,rated:0,resolved:0},...extra});
 const now=Date.parse('2026-12-09T12:00:00.000Z');
 const owed=[
  {event:{...ratings('r1'),pub:2},attempts:0,nextAt:0},
  {event:ratings('r2'),attempts:2,nextAt:now+1000},
  {event:{...ratings('r4'),at:undefined},attempts:3,nextAt:0},
  {event:{id:'x-epg',type:'epg',at:COMPLETED},attempts:0,nextAt:0},
 ];
 const out=await V.deliverOwedRatingsEventsD1(w.env,owed,{now});
 assert.deepEqual(out.delivered,['r1-ratings']);
 assert.deepEqual(out.keep.map(i=>[i.event.id,i.attempts,i.nextAt]),[['r2-ratings',2,now+1000],['r4-ratings',4,now+V.ratingsRetryDelay(3)],['x-epg',1,now+V.ratingsRetryDelay(0)]]);
 assert.deepEqual(out.failures.map(i=>i.code),['run_record_event_unfrozen','run_record_event_type']);
 assert.equal(count(w.file,'event_record'),1);
 // a malformed owed list is a typed failure, never a silent skip
 assert.equal(await code(V.deliverOwedRatingsEventsD1(w.env,[null],{now})),'run_record_owed_invalid');
 assert.equal(await code(V.deliverOwedRatingsEventsD1(w.env,'x',{now})),'run_record_owed_invalid');
 assert.equal(V.ratingsRetryDelay(0),15*60000);assert.equal(V.ratingsRetryDelay(99),24*3600000);
 const conflict=await V.deliverOwedRatingsEventsD1(w.env,[{event:ratings('r1',{state:'error'}),attempts:0,nextAt:0}],{now});
 assert.equal(conflict.failures[0].code,'event_identity_conflict');assert.equal(conflict.keep[0].attempts,1);
 const closed=world({events:'r2'});assert.equal((await V.deliverOwedRatingsEventsD1(closed.env,[owed[0]],{now})).failures[0].code,'event_authority_legacy');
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

// ---- inert: no src file imports the adapter; the legacy delivery is unchanged ---------------------------------------------------------------------------------------------------------------------------------------
{
 const importers=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='run-record-event-visibility-d1.js').filter(name=>fs.readFileSync('src/'+name,'utf8').includes('run-record-event-visibility-d1'));
 assert.deepEqual(importers,[]);
 const worker=fs.readFileSync('src/worker.js','utf8');
 for(const name of ['flushEpgEvent','flushWatchlistEvent','persistEvents','stampWatchlistCompletion','watchlistEventOwed'])assert.ok(worker.includes('function '+name),name+' stays as it was');
 assert.ok(!/RunRecordEvent/.test(worker));
}
console.log('run-record-event-visibility-d1: ok');
