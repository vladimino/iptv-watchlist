// AIR-790 / ADR 0240 decisions 5 and 13 over ADR 0239: the Discovery Events visibility adapter (src/discovery-event-visibility-d1.js).
// Offline: the REAL migrations on scratch sqlite behind the D1 stand-in, the REAL shared publisher, the REAL Events authority marker and the REAL `Authority.writeWorkflow` (generation fence included).
// INERT: nothing here activates a production path; `src/discovery-workflow.js` and the legacy R2 delivery are not touched.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Authority from '../src/discovery-authority.js';
import * as V from '../src/discovery-event-visibility-d1.js';
import {publishDiscoveryEventD1} from '../src/event-reference-d1.js';

const GEN='a30f67e9',HOUR='20261209T150000Z',AT='2026-12-09T15:00:00.000Z';
const hourId=(hour=HOUR)=>'discovery-hour-'+GEN+'-'+hour;
const hourEvent=(over={})=>({id:hourId(),type:'discovery',kind:'hour',at:AT,from:'2026-12-09T14:00:00.000Z',generation:GEN,status:'running',reason:null,chunks:2,queueEmpty:false,remaining:5,queueUnreadable:false,incomplete:false,error:null,checked:7,added:2,reused:1,screenedOut:3,touched:0,tmdbCalls:4,...over});
const emptyEvent=(over={})=>hourEvent({status:'empty',chunks:0,queueEmpty:true,remaining:0,checked:0,added:0,reused:0,screenedOut:0,touched:0,tmdbCalls:0,...over});
const startEvent=(over={})=>({id:'discovery-work-'+GEN+'-20261209T145500Z',type:'discovery',kind:'resumed',at:'2026-12-09T14:55:00.000Z',generation:GEN,status:'running',remaining:null,...over});
const notice=(over={})=>({id:hourId(),type:'discovery',kind:'report_failed',at:AT,generation:GEN,reason:'write_conflict',status:null,...over});
const legacyTick={id:'legacy-1',settled:{reason:'complete',at:'2026-12-01T00:00:00.000Z'},chunks:1};
const RECORD={schemaVersion:1,programmeRunId:'prog-1',series:0,instanceId:'inst-1',phase:'stopped',reason:'complete',updatedAt:AT,waitingUntil:null,recovery:null,report:{chunks:0,lastClosedHour:null,lastStatus:null,episodeOpen:null}};

// One scratch database per case. The EPG-priority pause table is not part of what this adapter touches; it is removed here so the real workflow write is not refused by the pause (its own case builds the table back).
function world({events='d1',discovery='d1',outbox=[]}={}){
 const file=migrated();
 if(events==='d1')switchEventsToD1(file);
 if(discovery==='d1')sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 sql(file,'DROP TABLE discovery_epg_priority');
 const hooks={before:null,after:null,batches:[]};
 const db=d1Standin(file,{onBatch:async list=>{
  const kind=list.some(item=>/INSERT INTO event_record/i.test(item.text))?(list.some(item=>/UPDATE discovery_workflow/i.test(item.text))?'joint':'event'):list.some(item=>/UPDATE discovery_workflow/i.test(item.text))?'record':'read';
  hooks.batches.push(kind);
  if(kind!=='read'&&hooks.before){const fn=hooks.before;hooks.before=null;await fn(list,kind);}
 }});
 const real=db.batch.bind(db);
 db.batch=async list=>{const out=await real(list);const kind=hooks.batches.at(-1);if(kind!=='read'&&hooks.after){const fn=hooks.after;hooks.after=null;await fn(list,kind);}return out;};
 const env={DB:db};
 return {file,db,env,hooks,
  async seed(entries=outbox){return Authority.writeWorkflow(env,{...RECORD,outbox:entries},null);},
  rows:()=>sql(file,'SELECT id,seq,phase,rev,occurred_at,details FROM event_record ORDER BY seq'),
  record:async()=>(await Authority.readWorkflow(env)).record,
  generation:()=>Number(sql(file,'SELECT generation AS g FROM discovery_authority WHERE id=1')[0].g),
  revision:()=>Number(sql(file,'SELECT revision AS r FROM discovery_workflow WHERE id=1')[0].r)};
}
const outcomes=report=>report.results.map(item=>item.outcome);
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};

// 1. normal close: the Event and the dropped outbox entry are ONE batch, one generation step, nothing else is written.
{
 const w=world();assert.equal((await w.seed([hourEvent()])).saved,true);
 const before={generation:w.generation(),revision:w.revision()};w.hooks.batches.length=0;
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['published']);assert.equal(report.delivered,1);assert.equal(report.pending,0);
 assert.deepEqual(w.hooks.batches.filter(kind=>kind!=='read'),['joint'],'one write batch carries both the Event and the settled record');
 assert.equal(w.generation(),before.generation+1);assert.equal(w.revision(),before.revision+1);
 assert.deepEqual((await w.record()).outbox,[]);
 const [row]=w.rows();assert.equal(row.id,hourId());assert.equal(row.phase,'final');assert.equal(row.occurred_at,AT);
 assert.equal(JSON.parse(row.details).chunks,2);assert.equal(JSON.parse(row.details).kind,'hour');assert.equal(JSON.parse(row.details).id,undefined,'envelope fields are owned by the row');
 // a second delivery has nothing to do and writes nothing
 w.hooks.batches.length=0;const again=await V.deliverDiscoveryOutboxD1(w.env);
 assert.equal(again.delivered,0);assert.equal(again.results.length,0);assert.equal(w.hooks.batches.filter(kind=>kind!=='read').length,0);
}

// 2. an Event refusal inside the batch rolls the record back with it: the entry stays pending, the generation does not move, nothing is visible.
{
 const w=world();await w.seed([hourEvent()]);
 // the same id already exists at ANOTHER occurrence: a real identity conflict of the shared publisher, never a silent success
 const first=await publishDiscoveryEventD1(w.env,hourEvent({at:'2026-12-09T15:00:00.000Z'}));assert.equal(first.result,'written');
 sql(w.file,"UPDATE event_record SET occurred_at=occurred_at WHERE 0");
 const other=hourEvent({id:hourId('20261209T160000Z'),at:'2026-12-09T16:00:00.000Z'});
 await publishDiscoveryEventD1(w.env,other);
 // outbox entry claims the 16:00 id at 15:00: occurred_at differs from the stored row -> conflict
 await Authority.writeWorkflow(w.env,{...(await w.record()),outbox:[hourEvent({id:other.id,at:AT})]},'d1:workflow:'+w.revision());
 const before={generation:w.generation(),revision:w.revision(),rows:w.rows().length};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['refused']);assert.equal(report.results[0].code,'event_identity_conflict');assert.equal(report.pending,1);
 assert.equal(w.generation(),before.generation);assert.equal(w.revision(),before.revision);assert.equal(w.rows().length,before.rows);
 assert.equal((await w.record()).outbox.length,1,'the entry stays pending');
}

// 3. a legacy-key alias that another Event owns aborts the joint batch whole: no row, no settled record (partial/inconsistent parent cannot appear).
{
 const w=world();await w.seed([hourEvent()]);
 const squatter=await publishDiscoveryEventD1(w.env,startEvent());assert.equal(squatter.result,'written');
 // another Event's alias squats the deterministic alias of the hour report (an alias row is immutable once written, so it is inserted for the other Event)
 const wanted='events/items/'+String(9999999999999-Date.parse(AT)).padStart(13,'0')+'-'+hourId()+'.json';
 sql(w.file,`INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES ('${wanted}','${startEvent().id}',NULL,NULL)`);
 const before={generation:w.generation(),revision:w.revision(),rows:w.rows().length};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.equal(report.results[0].outcome,'refused');assert.match(report.results[0].code,/^event_/);
 assert.equal(w.generation(),before.generation);assert.equal(w.revision(),before.revision);assert.equal(w.rows().length,before.rows);
 assert.equal((await w.record()).outbox.length,1);
}

// 4. genuine concurrent settlement: a twin delivers the same entry between this call's read and its write. The loser's swap is refused, its Event rolls back with it, it re-reads and confirms: one row, one seq, one generation step.
{
 const w=world();await w.seed([hourEvent()]);
 let twin=null;
 w.hooks.before=async()=>{twin=await V.deliverDiscoveryOutboxD1(w.env);};
 const generation=w.generation();
 const loser=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(twin),['published']);assert.deepEqual(outcomes(loser),['confirmed']);
 assert.equal(w.rows().length,1);assert.equal(Number(w.rows()[0].seq),1);assert.equal(w.generation(),generation+1,'exactly one settlement');
 assert.deepEqual((await w.record()).outbox,[]);
}

// 5. a concurrent checkpoint (the record moved, the entry is still pending): the swap is refused, the delivery re-reads and the checkpoint's own change survives.
{
 const w=world();await w.seed([hourEvent()]);
 w.hooks.before=async()=>{const state=await Authority.readWorkflow(w.env);assert.equal((await Authority.writeWorkflow(w.env,{...state.record,report:{...state.record.report,chunks:3}},state.etag)).saved,true);};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['published']);
 const record=await w.record();assert.equal(record.report.chunks,3,'the concurrent checkpoint is not overwritten');assert.deepEqual(record.outbox,[]);
 assert.equal(w.rows().length,1);
}

// 6. lost reply: the batch commits and the answer is lost. The retry finds the entry gone and the Event proven: confirmed, nothing written twice.
{
 const w=world();await w.seed([hourEvent()]);
 w.hooks.after=async()=>{throw new Error('D1_ERROR: network connection lost');};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['confirmed']);assert.equal(w.rows().length,1);assert.deepEqual((await w.record()).outbox,[]);
}

// 7. a notice that became visible first is replaced by the hour's final report (decision 4: report_failed -> final), without a new seq; the entry is settled; a replay is a no-op.
{
 const w=world();await w.seed([]);
 const direct=await V.publishDiscoveryNoticeD1(w.env,notice());
 assert.deepEqual([direct.delivery,direct.outcome],['delivered','published']);
 const seq=w.rows()[0].seq;assert.equal(w.rows()[0].phase,'report_failed');
 await Authority.writeWorkflow(w.env,{...(await w.record()),outbox:[hourEvent()]},'d1:workflow:'+w.revision());
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['mutated']);
 const row=w.rows()[0];assert.equal(row.phase,'final');assert.equal(row.seq,seq);assert.equal(Number(row.rev),1);assert.equal(JSON.parse(row.details).chunks,2);
 assert.deepEqual((await w.record()).outbox,[]);
 // the same final reported again by a duplicate entry is a replay
 await Authority.writeWorkflow(w.env,{...(await w.record()),outbox:[hourEvent()]},'d1:workflow:'+w.revision());
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);assert.equal(w.rows().length,1);assert.equal(Number(w.rows()[0].rev),1);
}

// 8. a stale notice over the hour's final report is a settled no-op: the final body stays, nothing new is announced.
{
 const w=world();await w.seed([hourEvent()]);await V.deliverDiscoveryOutboxD1(w.env);
 const before=JSON.stringify(w.rows());
 const stale=await V.publishDiscoveryNoticeD1(w.env,notice());
 assert.deepEqual([stale.delivery,stale.outcome],['delivered','settled']);assert.equal(JSON.stringify(w.rows()),before);
 // exact replay of an already visible notice
 const second=world();await second.seed([]);
 await V.publishDiscoveryNoticeD1(second.env,notice());const replay=await V.publishDiscoveryNoticeD1(second.env,notice());
 assert.deepEqual([replay.delivery,replay.outcome],['delivered','replayed']);assert.equal(second.rows().length,1);
 // another notice body under the same hour (same id) is not a silent success: a different occurrence conflicts
 const conflict=await V.publishDiscoveryNoticeD1(second.env,notice({at:'2026-12-09T15:00:01.000Z'}));
 assert.equal(conflict.delivery,'lost');assert.equal(conflict.code,'event_identity_conflict');
}

// 9. the notice is independent of the close: a refused record write does not suppress it (D1 works), and a true full D1 outage is `lost` without a ledger or a backfill.
{
 const w=world();await w.seed([hourEvent()]);
 // the executor record write is refused (every UPDATE of discovery_workflow fails) while D1 still answers: the close is refused, the notice still becomes visible
 const refuse=world();await refuse.seed([hourEvent()]);
 refuse.hooks.before=async list=>{if(list.some(item=>/UPDATE discovery_workflow/i.test(item.text)))throw new Error('D1_ERROR: record write refused');};
 const deferred=await V.deliverDiscoveryOutboxD1(refuse.env);
 assert.notEqual(deferred.results[0].outcome,'published');assert.equal(refuse.rows().length,0,'a refused close leaves no orphan Event');assert.equal((await refuse.record()).outbox.length,1);
 const independent=await V.publishDiscoveryNoticeD1(refuse.env,notice());
 assert.equal(independent.delivery,'delivered');assert.equal(refuse.rows()[0].phase,'report_failed');
 // true outage: no query reaches D1
 const down={DB:{prepare(){throw new Error('D1_ERROR: unreachable');},async batch(){throw new Error('D1_ERROR: unreachable');}}};
 const lost=await V.publishDiscoveryNoticeD1(down,notice());
 assert.equal(lost.delivery,'lost');assert.ok(lost.code);
 const drained=await V.deliverDiscoveryOutboxD1(down);assert.equal(drained.delivered,0);
}

// 10. outbox settlement: a mixed outbox settles exactly the deliverable entries, in order, and keeps the rest untouched (a legacy tick shape, a refused entry).
{
 const w=world();
 const provisional=hourEvent({id:hourId('20261209T140000Z'),at:'2026-12-09T14:00:00.000Z',provisional:true});
 await w.seed([startEvent(),legacyTick,hourEvent(),provisional]);
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['published','legacy','published','refused']);assert.equal(report.results[3].code,'discovery_provisional_not_admitted');
 assert.equal(report.delivered,2);assert.equal(report.pending,2);
 const left=(await w.record()).outbox;assert.deepEqual(left.map(item=>item.id),['legacy-1',provisional.id]);
 assert.deepEqual(w.rows().map(row=>row.id),[startEvent().id,hourId()]);
 // the start is one identity per episode: a duplicate wake carrying the same start is a replay, not a second row
 await Authority.writeWorkflow(w.env,{...(await w.record()),outbox:[startEvent()]},'d1:workflow:'+w.revision());
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);assert.equal(w.rows().length,2);
}

// 11. historical provisional compatibility only: a stored provisional is replayed and a provisional over a final is settled; nothing new is admitted as provisional.
{
 const w=world();await w.seed([]);
 const old=hourEvent({provisional:true});
 await Authority.writeWorkflow(w.env,{...(await w.record()),outbox:[old]},'d1:workflow:'+w.revision());
 assert.equal((await V.deliverDiscoveryOutboxD1(w.env)).results[0].code,'discovery_provisional_not_admitted');
 await publishDiscoveryEventD1(w.env,hourEvent());
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['settled']);assert.equal(w.rows()[0].phase,'final');assert.deepEqual((await w.record()).outbox,[]);
}

// 12. duplicate empty silence: the same empty report of an hour delivered twice is one row; a quiet hour reaches no outbox and therefore no Event.
{
 const w=world();await w.seed([emptyEvent()]);
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['published']);
 await Authority.writeWorkflow(w.env,{...(await w.record()),outbox:[emptyEvent()]},'d1:workflow:'+w.revision());
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);assert.equal(w.rows().length,1);
 const quiet=world();await quiet.seed([]);const nothing=await quiet.db.sql('SELECT count(*) AS n FROM event_record');
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(quiet.env)),[]);assert.equal(Number(nothing[0].n),0);assert.equal(quiet.rows().length,0);
}

// 13. authority: an R2 executor record is not handled (no write, the legacy delivery stays); a non-`d1` Events marker refuses the entry and the notice without writing.
{
 const r2=world({discovery:'r2'});
 // the marker is not `d1`/`open` (ADR 0162: never read as the R2 objects): the read is refused, nothing is written, nothing is claimed delivered
 const refused0=await V.deliverDiscoveryOutboxD1(r2.env);assert.equal(refused0.delivered,0);assert.equal(refused0.error,'event_visibility_unavailable');assert.equal(r2.rows().length,0);
 const legacy=world({events:'r2'});await legacy.seed([hourEvent()]);
 const refused=await V.deliverDiscoveryOutboxD1(legacy.env);
 assert.equal(refused.results[0].outcome,'refused');assert.equal(refused.results[0].code,'event_authority_legacy');assert.equal(legacy.rows().length,0);assert.equal((await legacy.record()).outbox.length,1);
 const answer=await V.publishDiscoveryNoticeD1(legacy.env,notice());assert.deepEqual([answer.delivery,answer.code],['unavailable','event_authority_legacy']);
}

// 14. a malformed entry and a foreign notice shape are refused, never guessed.
{
 const w=world();await w.seed([{type:'discovery',id:'x',kind:'hour',at:'not-a-time'}]);
 const report=await V.deliverDiscoveryOutboxD1(w.env);assert.equal(report.results[0].outcome,'refused');assert.equal(w.rows().length,0);
 assert.equal((await V.publishDiscoveryNoticeD1(w.env,hourEvent())).delivery,'lost');
}

// 15. the additive seam of `writeWorkflow` is inert without the option and refuses a malformed one.
{
 const w=world();await w.seed([]);
 assert.equal((await Authority.writeWorkflow(w.env,{...RECORD,outbox:[]},'d1:workflow:'+w.revision())).saved,true);
 assert.equal((await Authority.writeWorkflow(w.env,{...RECORD,outbox:[]},'d1:workflow:'+w.revision(),{appendStatements:[null]})).saved,false);
 assert.equal((await Authority.writeWorkflow(w.env,{...RECORD,outbox:[]},'d1:workflow:'+w.revision(),{appendStatements:'no'})).saved,false);
}
void code;
console.log('discovery-event-visibility-d1: ok');
