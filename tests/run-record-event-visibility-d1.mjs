// AIR-789 / ADR 0240 decision 5: the D1 visibility adapter of the run-record Events (src/run-record-event-visibility-d1.js), class (b) with an EXTERNAL witness.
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

function world({events='d1'}={}){
 const file=migrated();
 if(events==='d1')switchEventsToD1(file);
 const hooks={afterBatch:null};
 const real=d1Standin(file);
 const db=new Proxy(real,{get(target,key){
  if(key==='batch')return async list=>{const out=await target.batch(list);if(hooks.afterBatch&&list.some(item=>/INSERT INTO event_record|UPDATE event_record/.test(item.text||''))){const fire=hooks.afterBatch;hooks.afterBatch=null;fire();}return out;};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 return {file,env:{DB:db},hooks};
}
const rows=file=>sql(file,'SELECT seq,id,type,occurred_at,rev,gen,child_count FROM event_record ORDER BY seq');
const saver=()=>{const saved=[];const fn=async run=>{saved.push(JSON.parse(JSON.stringify(run)));};fn.saved=saved;return fn;};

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

// ---- the authority gate: not `d1` refuses before anything is written and acknowledges nothing ---------------------------------------------------------------------------------------------------------------
{
 const w=world({events:'r2'});let acknowledged=0;
 assert.equal(await code(V.publishRunRecordEvent(w.env,epgEvent(),{acknowledge:()=>{acknowledged++;}})),'event_authority_legacy');
 assert.equal(count(w.file,'event_record'),0);assert.equal(acknowledged,0);
 const run=completeRun(),save=saver(),out=await V.flushRunRecordEventsD1(w.env,run,{save});
 assert.equal(out.epg.outcome,'pending');assert.equal(out.epg.code,'event_authority_legacy');
 assert.ok(run.epgEventPending,'a refused publication keeps the mark');
 assert.equal(out.watchlist.outcome,'pending');assert.equal(run.watchlistEventPending,true);
 assert.equal(count(w.file,'event_record'),0);
}

// ---- one publication: first visibility, exact replay, no overwrite of a non-watchlist event ----------------------------------------------------------------------------------------------------------------
{
 const w=world();const seen=[];
 const first=await V.publishRunRecordEvent(w.env,{...epgEvent(),pub:2},{acknowledge:info=>{seen.push(info);}});
 assert.equal(first.outcome,'published');assert.equal(first.acknowledged,true);assert.equal(first.id,'run-1-epg');
 assert.deepEqual(seen,[{id:'run-1-epg',type:'epg',occurredAt:COMPLETED,outcome:'published'}],'the acknowledgement is handed the proven identity');
 const before=rows(w.file);
 const again=await V.publishRunRecordEvent(w.env,epgEvent(),{acknowledge:()=>{}});
 assert.equal(again.outcome,'replayed');assert.equal(again.seq,first.seq,'a replay consumes no seq and makes no new row');
 assert.deepEqual(rows(w.file),before);
 // A different body under the same id is an inventory finding, never an overwrite.
 let acknowledged=0;
 assert.equal(await code(V.publishRunRecordEvent(w.env,{...epgEvent(),films:99},{acknowledge:()=>{acknowledged++;}})),'event_identity_conflict');
 assert.equal(acknowledged,0,'a refused publication is never acknowledged');
 assert.deepEqual(rows(w.file),before);
 assert.equal(await code(V.publishRunRecordEvent(w.env,{...epgEvent(),at:'2026-12-09T10:00:01.000Z'})),'event_identity_conflict','the same id at another time is a conflict, not a new Event');
 // An acknowledgement that fails does not undo the publication and is reported.
 const lost=await V.publishRunRecordEvent(w.env,epgEvent('run-2'),{acknowledge:()=>{throw Object.assign(new Error('x'),{code:'checkpoint_stale'});}});
 assert.equal(lost.outcome,'published');assert.equal(lost.acknowledged,false);assert.equal(lost.acknowledgeError,'checkpoint_stale');
 assert.equal(count(w.file,'event_record','id=\'run-2-epg\''),1);
 // The mapped Event is published once as the legacy builder made it: no truncation.
 const stored=await Store.readEvent(w.env,'run-1-epg');assert.equal(JSON.parse(stored.row.details).films,2);
}

// ---- the EPG mark: confirmed completion, frozen time, wrong witness, external CAS, lost reply, pending replay -----------------------------------------------------------------------------------------------
{
 const w=world();
 // not durably complete: nothing is published and the mark stays
 const running=completeRun({stage:'seal',completedAt:undefined}),save0=saver();
 assert.equal((await V.flushEpgRunEventD1(w.env,running,{save:save0})).outcome,'not_complete');assert.ok(running.epgEventPending);assert.equal(count(w.file,'event_record'),0);assert.equal(save0.saved.length,0);
 // the frozen time is the completion: a mark that carries another time is refused, never re-stamped
 const stale=completeRun({epgEventPending:{...epgEvent(),at:'2026-12-09T09:00:00.000Z'}});
 let out=await V.flushEpgRunEventD1(w.env,stale,{save:save0});assert.equal(out.outcome,'refused');assert.equal(out.code,'run_record_event_unfrozen');assert.equal(stale.epgEventPending.at,'2026-12-09T09:00:00.000Z');
 // wrong witness: a mark whose identity is not this run's own
 const foreign=completeRun({epgEventPending:epgEvent('run-9')});
 out=await V.flushEpgRunEventD1(w.env,foreign,{save:save0});assert.equal(out.outcome,'refused');assert.equal(out.code,'run_record_witness_mismatch');
 assert.equal(count(w.file,'event_record'),0,'nothing was published for a refused mark');
 // external CAS lost: the Event is visible, the mark stays, the next call replays and clears it
 const run=completeRun();
 const lose=async()=>{throw Object.assign(new Error('revision'),{code:'checkpoint_revision'});};
 out=await V.flushEpgRunEventD1(w.env,run,{save:lose});
 assert.equal(out.outcome,'published_unacknowledged');assert.equal(out.published,'published');assert.ok(run.epgEventPending,'the mark is restored when the checked save fails');
 assert.equal(count(w.file,'event_record'),1);
 const save=saver();out=await V.flushEpgRunEventD1(w.env,run,{save});
 assert.equal(out.outcome,'acknowledged');assert.equal(out.published,'replayed','a pending replay is a no-op');assert.equal(run.epgEventPending,undefined);
 assert.equal(save.saved.length,1);assert.equal(save.saved[0].epgEventPending,undefined,'the save carries the cleared mark');
 assert.equal(count(w.file,'event_record'),1);
 assert.equal((await V.flushEpgRunEventD1(w.env,run,{save})).outcome,'none','nothing is owed after the acknowledgement');
 // a lost reply: the batch commits and the reply is lost; the retry finds the row
 const lost=world(),pending=completeRun();
 lost.hooks.afterBatch=()=>{throw Object.assign(new Error('network lost'),{code:'d1_reply_lost'});};
 out=await V.flushEpgRunEventD1(lost.env,pending,{save});
 assert.equal(out.outcome,'pending');assert.ok(pending.epgEventPending,'an unproven publication keeps the mark');
 assert.equal(count(lost.file,'event_record'),1,'the batch had committed');
 out=await V.flushEpgRunEventD1(lost.env,pending,{save});assert.equal(out.outcome,'acknowledged');assert.equal(out.published,'replayed');assert.equal(count(lost.file,'event_record'),1);
 assert.equal(await code(V.flushEpgRunEventD1(w.env,completeRun(),{})),'run_record_save_required');
}

// ---- the watchlist Event: fixed timestamp, failure isolation from the EPG Event, owed is a point lookup ---------------------------------------------------------------------------------------------------
{
 const w=world();
 const unfixed=completeRun({watchlistEventFixed:false});
 assert.equal((await V.flushWatchlistRunEventD1(w.env,unfixed,{save:saver()})).outcome,'none','a watchlist event whose time is not fixed is never published');
 assert.deepEqual(await V.publishRunRecordJournalD1(w.env,unfixed),[],'nor by the journal step');
 assert.equal(await V.watchlistEventOwedD1(w.env,unfixed),false);
 const run=completeRun();
 assert.equal(await V.watchlistEventOwedD1(w.env,run),true,'fixed and not visible: owed, by one point lookup');
 const save=saver(),out=await V.flushRunRecordEventsD1(w.env,run,{save});
 assert.equal(out.epg.outcome,'acknowledged');assert.equal(out.watchlist.outcome,'visible');
 assert.deepEqual(rows(w.file).map(row=>row.id),['run-1-epg','run-1-watchlist']);
 assert.equal(await V.watchlistEventOwedD1(w.env,run),false);
 assert.deepEqual(rows(w.file).find(row=>row.id==='run-1-watchlist').child_count,3);
 // a pending mark is cleared through the checked save after the proof
 const marked=completeRun({epgEventPending:undefined,watchlistEventPending:true}),save2=saver();
 const done=await V.flushWatchlistRunEventD1(w.env,marked,{save:save2});
 assert.equal(done.outcome,'acknowledged');assert.equal(done.published,'replayed');assert.equal(marked.watchlistEventPending,undefined);assert.equal(save2.saved.length,1);
 // a wrong witness is refused
 const foreign=completeRun({events:[epgEvent(),watchlistEvent({runId:'run-9'})]});
 assert.equal((await V.flushWatchlistRunEventD1(w.env,foreign,{save:saver()})).code,'run_record_witness_mismatch');
 // failure isolation: an oversized watchlist never stops the EPG event, and the EPG event never depends on it
 const iso=world(),big=completeRun({events:[epgEvent(),watchlistEvent({added:Array.from({length:1100},(_,i)=>film(100+i)),removed:[]})]});
 const bigOut=await V.flushRunRecordEventsD1(iso.env,big,{save});
 assert.equal(bigOut.epg.outcome,'acknowledged');assert.equal(bigOut.watchlist.outcome,'pending');assert.equal(bigOut.watchlist.code,'event_inline_bound_exceeded');
 assert.equal(big.watchlistEventPending,true,'the uncapped watchlist stays owed');assert.deepEqual(rows(iso.file).map(row=>row.id),['run-1-epg']);
 assert.equal(big.events[1].added.length,1100,'the frozen witness is untouched: nothing is truncated');
}

// ---- partial run: the journal step publishes what is fixed, a restarted step replays it, an interrupted run duplicates nothing -----------------------------------------------------------------------------
{
 const w=world();
 const run=completeRun({stage:'seal',completedAt:undefined,epgEventPending:undefined});
 let out=await V.publishRunRecordJournalD1(w.env,run);
 assert.deepEqual(out,[{id:'run-1-watchlist',outcome:'published'}],'the epg event is the flush\'s, never the journal step\'s');
 assert.deepEqual(rows(w.file).map(row=>row.id),['run-1-watchlist']);
 const seq=rows(w.file)[0].seq;
 out=await V.publishRunRecordJournalD1(w.env,run);assert.deepEqual(out,[{id:'run-1-watchlist',outcome:'replayed'}]);
 assert.equal(rows(w.file)[0].seq,seq);assert.equal(count(w.file,'event_record'),1);
 // the stored-rating pass of the Worker is the caller's: a rated event replaces the frozen one in the run, as today
 const rated=watchlistEvent();rated.removed[0]={...rated.removed[0],rating:4.5,ratingObservedAt:COMPLETED};
 const enrich=async event=>event.type==='watchlist'?{event:rated}:{event};
 out=await V.publishRunRecordJournalD1(w.env,run,{enrich});
 assert.deepEqual(out,[{id:'run-1-watchlist',outcome:'mutated'}],'a rating found at the first display is a fill-once of the stored removed film');
 assert.equal(run.events[1],rated);assert.equal(rows(w.file)[0].seq,seq,'a mutation takes no new seq');
 // an interrupted step throws like persistEvents does, and leaves nothing half published
 const closed=world({events:'r2'});assert.equal(await code(V.publishRunRecordJournalD1(closed.env,completeRun())),'event_authority_legacy');assert.equal(count(closed.file,'event_record'),0);
}

// ---- late rating, replay of the frozen body, no change of a stored rating ----------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const frozen=watchlistEvent();
 await V.publishRunRecordEvent(w.env,frozen);
 // a late rating reaches the removed film by the publisher's rev compare-and-swap: filled once, no new seq or announcement
 const late=JSON.parse(JSON.stringify(frozen));late.removed[1]={...late.removed[1],rating:3.5,ratingObservedAt:'2026-12-09T12:00:00.000Z'};
 const seq=rows(w.file)[0].seq;
 const mutated=await V.publishRunRecordEvent(w.env,late);
 assert.equal(mutated.outcome,'mutated');assert.equal(rows(w.file)[0].seq,seq);assert.equal(rows(w.file)[0].rev,1);
 // the pending replay of the frozen, unrated body is a settled no-op: it never clears the rating
 const replay=await V.publishRunRecordEvent(w.env,frozen);
 assert.equal(replay.outcome,'replayed','a replay of the original is recognised by its admission digest');
 assert.equal(replay.gen,mutated.gen);
 assert.equal(sql(w.file,"SELECT rating FROM event_ref WHERE event_id='run-1-watchlist' AND role='removed' AND ord=1")[0].rating,3.5);
 // the stored value never changes and a changed value is a conflict
 const changed=JSON.parse(JSON.stringify(late));changed.removed[1].rating=1;
 assert.equal(await code(V.publishRunRecordEvent(w.env,changed)),'event_identity_conflict');
 assert.equal(sql(w.file,"SELECT rating FROM event_ref WHERE event_id='run-1-watchlist' AND role='removed' AND ord=1")[0].rating,3.5);
 // any other difference of the frozen body is a conflict, not a fill
 assert.equal(await code(V.publishRunRecordEvent(w.env,{...frozen,total:99})),'event_identity_conflict');
 assert.equal(await code(V.publishRunRecordEvent(w.env,{...frozen,removed:[frozen.removed[0]],total:2})),'event_identity_conflict');
 // an enriched event published first, then the frozen body replayed: settled, no new row
 const w2=world();await V.publishRunRecordEvent(w2.env,late);
 assert.equal((await V.publishRunRecordEvent(w2.env,frozen)).outcome,'settled');assert.equal(count(w2.file,'event_record'),1);
 // a rating only fills a REMOVED film: a rating on an added film is a conflict
 const added=JSON.parse(JSON.stringify(frozen));added.added[0]={...added.added[0],rating:2};
 assert.equal(await code(V.publishRunRecordEvent(w2.env,added)),'event_identity_conflict');
}

// ---- removal references: a reference fixed before the Event exists is pending, then resolved; duplicates and archive replay -------------------------------------------------------------------------------
{
 const w=world();
 const event=watchlistEvent();
 const ref=eventKey=>({ref:{eventKey,sourceRunId:'run-1',at:COMPLETED},films:[{id:'lb2'}]});
 const key=AT_KEY(event);
 const run=completeRun({removalRefs:[ref(key),ref(key),ref('events/pub/'+event.id+'.json'),{ref:{eventKey:'bad key'},films:[{id:'x'}]},{ref:{eventKey:key},films:[]}]});
 let states=await V.removalRefStatesD1(w.env,run);
 assert.deepEqual(states.map(item=>item.status),['pending','pending','pending','invalid'],'a reference to an Event that is not published yet is pending, a malformed one invalid, an empty one is not a reference');
 await V.publishRunRecordEvent(w.env,event);
 states=await V.removalRefStatesD1(w.env,run);
 assert.deepEqual(states.map(item=>item.status),['resolved','resolved','resolved','invalid'],'the first publication registers the deterministic alias');
 assert.equal(count(w.file,'event_legacy_key'),1,'one alias however many references name it');
 assert.deepEqual(await V.removalRefStatesD1(w.env,{}),[]);
 // an archive row of the same Event (the import wrote it first) replays as the same Event
 const arch=world();
 const input=V.runRecordEventInput(event);const gen=await Store.admissionDigest(input);
 const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
 sql(arch.file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count) VALUES ((SELECT coalesce(max(seq),0)+1 FROM event_record),${q(input.id)},${q(input.type)},'archive',0,${q(input.occurredAt)},${q(input.occurredAt)},${q(Store.archiveSortKey(input.id,input.occurredAt))},${q(gen)},0,${q(gen)},NULL,${q(JSON.stringify(input.details))},${input.refs.length},0)`);
 for(const r of input.refs)sql(arch.file,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,title,year,tmdb,rating,previous_rating,rating_observed_at,explained_by) VALUES (${q(input.id)},${q(gen)},${q(r.role)},${r.ord},${q(r.sourceKind)},${q(r.sourceRef)},${q(r.title)},${r.year==null?'NULL':Number(r.year)},NULL,NULL,NULL,NULL,NULL)`);
 sql(arch.file,`INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES (${q(key)},${q(input.id)},'etag','${COMPLETED}')`);
 const replay=await V.publishRunRecordEvent(arch.env,event);
 assert.equal(replay.outcome,'replayed','archive replay: the live adapter finds the imported row and adds nothing');
 assert.equal(count(arch.file,'event_record'),1);assert.equal(sql(arch.file,'SELECT origin FROM event_record')[0].origin,'archive');
 assert.equal(await V.runRecordEventVisible(arch.env,event),true);assert.equal(await V.runRecordEventVisible(world().env,event),false);
 // GAP (inventory, not changed here): the history mapper classifies the refs of an EPG-run watchlist (no `outcome`) as source kind `other`, while the delivered AIR-791 explicit settle and recent-window pass look for
 // `letterboxd` removed refs. Until that is reconciled (AIR-720 pre-activation, a Coordinator question), the late-rating route of THIS adapter is the publisher's fill-once of the same body (above), not `settleRemovalRefD1`.
 assert.deepEqual(input.refs.filter(r=>r.role==='removed').map(r=>r.sourceKind),['other','other']);
 const settled=await Ref.settleRemovalRefD1(arch.env,{eventKey:key,filmId:'lb2',rating:4,observedAt:COMPLETED});
 assert.equal(settled.issue,'film_not_in_event','AIR-791 does not see an EPG-run removed film: surfaced, not hidden');
}

// ---- the historical Ratings run record: due items, failure isolation, back-off, no silent drop -----------------------------------------------------------------------------------------------------------
{
 const w=world();
 const ratings=(runId,extra={})=>({id:runId+'-ratings',type:'ratings',at:'2026-12-08T08:00:00.000Z',runId,trigger:'scheduled',state:'finished',cause:null,coverage:null,diary:{pages:1,rows:2,added:1,updated:0,written:1,unchanged:1,skipped:0,conflicts:0},removal:{pending:0,checked:0,rated:0,resolved:0},...extra});
 const now=Date.parse('2026-12-09T12:00:00.000Z');
 const owed=[
  {event:{...ratings('r1'),pub:2},attempts:0,nextAt:0},
  {event:ratings('r2'),attempts:2,nextAt:now+1000},
  {event:{...ratings('r3'),extra:{}},attempts:1,nextAt:0},
  {event:{...ratings('r4'),at:undefined},attempts:3,nextAt:0},
  {event:{id:'x-epg',type:'epg',at:COMPLETED},attempts:0,nextAt:0},
  {event:{...ratings('r5',{details:{added:[{id:'lid1',title:'T',year:2001,rating:4}]}})},attempts:0,nextAt:0},
 ];
 const out=await V.deliverOwedRatingsEventsD1(w.env,owed,{now});
 assert.deepEqual(out.delivered,['r1-ratings','r3-ratings','r5-ratings']);
 assert.deepEqual(out.keep.map(item=>[item.event.id,item.attempts,item.nextAt]),[
  ['r2-ratings',2,now+1000],
  ['r4-ratings',4,now+V.ratingsRetryDelay(3)],
  ['x-epg',1,now+V.ratingsRetryDelay(0)],
 ],'a not-yet-due item is kept as it is; a failed one keeps its event with attempts+1 and the carrier\'s back-off; none is dropped');
 assert.deepEqual(out.failures.map(item=>item.code),['run_record_event_unfrozen','run_record_event_type']);
 assert.deepEqual(rows(w.file).map(row=>row.id),['r1-ratings','r3-ratings','r5-ratings']);
 assert.equal(sql(w.file,"SELECT count(*) AS n FROM event_ref WHERE event_id='r5-ratings' AND role='added'")[0].n,1,'a ratings film group is mapped to references as the archive maps it');
 // the carrier\'s own checked save is the acknowledgement: a lost CAS only means the next look repeats the idempotent publication
 const again=await V.deliverOwedRatingsEventsD1(w.env,[owed[0],owed[2]],{now});
 assert.deepEqual(again.delivered,['r1-ratings','r3-ratings']);assert.equal(count(w.file,'event_record'),3);
 assert.equal(V.ratingsRetryDelay(0),15*60000);assert.equal(V.ratingsRetryDelay(99),24*60*60000,'the back-off is capped at a day, as the carrier\'s own');assert.equal(V.ratingsRetryDelay(7),V.ratingsRetryDelay(50));
 // a same-id different body is a conflict and stays owed (never an overwrite)
 const conflict=await V.deliverOwedRatingsEventsD1(w.env,[{event:ratings('r1',{state:'error'}),attempts:0,nextAt:0}],{now});
 assert.equal(conflict.delivered.length,0);assert.equal(conflict.failures[0].code,'event_identity_conflict');assert.equal(conflict.keep[0].attempts,1);
 // the authority gate applies to every pending item
 const closed=world({events:'r2'}),gated=await V.deliverOwedRatingsEventsD1(closed.env,[owed[0]],{now});
 assert.equal(gated.failures[0].code,'event_authority_legacy');assert.equal(count(closed.file,'event_record'),0);
}

// ---- the sizing gate: the real builder, the inline boundary, an oversized event is refused whole ----------------------------------------------------------------------------------------------------------
{
 const w=world();
 const atBound=watchlistEvent({added:Array.from({length:Store.INLINE_MAX_REFS},(_,i)=>film(1000+i)),removed:[]});
 const measured=V.measureRunRecordEvent(atBound);
 assert.equal(measured.fits,true);assert.equal(measured.refs,Store.INLINE_MAX_REFS);assert.equal(measured.refStatementsAtLeast,Math.ceil(Store.INLINE_MAX_REFS/Store.REFS_PER_STATEMENT));
 assert.ok(measured.detailsBytes<Store.INLINE_MAX_DETAILS_BYTES);
 // the real statement builder: every statement of the real plan stays inside the transport budget
 const plan=await Store.planEventInsert(w.env,V.runRecordEventInput(atBound));
 assert.ok(plan.statements.length>=measured.refStatementsAtLeast);
 for(const statement of plan.statements)assert.ok(Buffer.byteLength(JSON.stringify(statement.params??[]))<=Store.STATEMENT_BYTES*2,'a statement of the real plan stays inside the budget');
 const published=await V.publishRunRecordEvent(w.env,atBound);
 assert.equal(published.outcome,'published');assert.equal(count(w.file,'event_ref',"event_id='run-1-watchlist'"),Store.INLINE_MAX_REFS,'every reference of an event at the bound is stored');
 // above the bound: refused whole, nothing written, nothing truncated, no cap invented
 const over=watchlistEvent({runId:'run-2',added:Array.from({length:Store.INLINE_MAX_REFS+1},(_,i)=>film(5000+i)),removed:[]});
 const gate=V.measureRunRecordEvent(over);
 assert.equal(gate.fits,false);assert.equal(gate.oversized,true);assert.equal(gate.refusal,'event_inline_bound_exceeded');assert.equal(gate.refs,Store.INLINE_MAX_REFS+1);
 let acknowledged=0;
 assert.equal(await code(V.publishRunRecordEvent(w.env,over,{acknowledge:()=>{acknowledged++;}})),'event_inline_bound_exceeded');
 assert.equal(acknowledged,0);assert.equal(count(w.file,'event_record',"id='run-2-watchlist'"),0);assert.equal(count(w.file,'event_ref',"event_id='run-2-watchlist'"),0);
 assert.equal(over.added.length,Store.INLINE_MAX_REFS+1,'the frozen witness is not shortened');
 // a single field above its bound is the same refusal
 const fat=watchlistEvent({runId:'run-3',added:[film(1,{title:'я'.repeat(50000)})],removed:[]});
 assert.equal(V.measureRunRecordEvent(fat).oversized,true);assert.equal(await code(V.publishRunRecordEvent(w.env,fat)),'event_inline_bound_exceeded');
 // an unmappable shape is reported as such by the gate
 const odd=V.measureRunRecordEvent({...watchlistEvent(),removed:[{id:'a',surprise:1}]});assert.equal(odd.fits,false);assert.equal(odd.refusal,'event_unmappable_shape');
}

// ---- inert: the module is imported by no Worker path, no route and no drainer; the legacy delivery is unchanged ---------------------------------------------------------------------------------------------------
{
 const importers=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='run-record-event-visibility-d1.js').filter(name=>fs.readFileSync('src/'+name,'utf8').includes('run-record-event-visibility-d1'));
 assert.deepEqual(importers,[],'nothing in src imports the adapter');
 const worker=fs.readFileSync('src/worker.js','utf8');
 for(const name of ['flushEpgEvent','flushWatchlistEvent','persistEvents','stampWatchlistCompletion','watchlistEventOwed'])assert.ok(worker.includes('function '+name)||worker.includes('async function '+name),name+' stays as it was');
 assert.ok(!/RunRecordEvent/.test(worker));
}
console.log('run-record-event-visibility-d1: ok');
