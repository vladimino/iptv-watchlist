import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-790 / ADR 0240 decisions 5 and 13 over ADR 0239: the Discovery Events visibility adapter (src/discovery-event-visibility-d1.js).
// Offline: the REAL migrations on scratch sqlite behind the D1 stand-in, the REAL shared publisher (`publishEvent` with the record write as its witness), the REAL Events authority marker, the REAL
// `Authority.planWorkflowWitness` (revision, generation, projector window and EPG pause guards) and the REAL runtime `discoveryTickEvent` (evaluated from src/discovery-workflow.js).
// The producer seam (the real hourly close, the quiet-hour fence and the episode start) stays covered by tests/discovery-events-d1.mjs on the unchanged runtime path; this adapter is not wired, and the real `legacyEvent` mapping is evaluated here from src/discovery-workflow.js.
// INERT: nothing here activates a production path; `src/discovery-workflow.js` and the legacy R2 delivery are not touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {memorySource,putLegacy,world as importWorld} from './event-history-import-lib.mjs';
import * as Import from '../src/event-history-import.js';
import * as Authority from '../src/discovery-authority.js';
import * as V from '../src/discovery-event-visibility-d1.js';
import {publishDiscoveryEventD1} from '../src/event-reference-d1.js';

const GEN='a30f67e9',HOUR='20261209T150000Z',AT='2026-12-09T15:00:00.000Z';
const hourId=(hour=HOUR)=>'discovery-hour-'+GEN+'-'+hour;
const hourEvent=(over={})=>({id:hourId(),type:'discovery',kind:'hour',at:AT,from:'2026-12-09T14:00:00.000Z',generation:GEN,status:'running',reason:null,chunks:2,queueEmpty:false,remaining:5,queueUnreadable:false,incomplete:false,error:null,checked:7,added:2,reused:1,screenedOut:3,touched:0,tmdbCalls:4,...over});
const emptyEvent=(over={})=>hourEvent({status:'empty',chunks:0,queueEmpty:true,remaining:0,checked:0,added:0,reused:0,screenedOut:0,touched:0,tmdbCalls:0,...over});
const startEvent=(over={})=>({id:'discovery-work-'+GEN+'-20261209T145500Z',type:'discovery',kind:'resumed',at:'2026-12-09T14:55:00.000Z',generation:GEN,status:'running',remaining:null,...over});
const notice=(over={})=>({id:hourId(),type:'discovery',kind:'report_failed',at:AT,generation:GEN,reason:'write_conflict',status:null,...over});
const RECORD={schemaVersion:1,programmeRunId:'prog-1',series:0,instanceId:'inst-1',phase:'stopped',reason:'complete',updatedAt:AT,waitingUntil:null,recovery:null,report:{chunks:0,lastClosedHour:null,lastStatus:null,episodeOpen:null}};

// The REAL runtime converter of the retired per-chain tick, evaluated from the source (the file is a plain script of declarations).
const runtime=vm.createContext({});
vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/^export /gm,''),runtime);
const tickEvent=vm.runInContext('discoveryTickEvent',runtime);
const legacyEvent=entry=>JSON.parse(JSON.stringify(tickEvent(entry)));
const tick=(id='t1',over={})=>({id,startedAt:'2026-12-01T00:00:00.000Z',settled:{reason:'complete',at:'2026-12-01T00:30:00.000Z'},chunks:2,remaining:0,cheapRemaining:0,error:null,waitingRetry:0,checked:5,added:1,reused:0,screenedOut:0,touched:0,tmdbCalls:2,...over});

// One scratch database per case. By default the EPG-priority pause table is removed so an ordinary record write is not refused by the pause; the cases that prove the real gates keep the table or hold the window.
function world({events='d1',discovery='d1',pause=false}={}){
 const file=migrated();
 if(events==='d1')switchEventsToD1(file);
 if(discovery==='d1')sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 if(!pause)sql(file,'DROP TABLE discovery_epg_priority');
 return wrap(file);
}
function wrap(file){
 const hooks={before:null,after:null,batches:[],reads:0,atRead:null};
 const db=d1Standin(file,{onQuery:async text=>{
  // the n-th read of the executor record after `hooks.reads` was reset: the entry list is read once, the settlement re-reads it (the race window)
  if(/FROM discovery_workflow WHERE id=1/.test(text)&&hooks.atRead&&++hooks.reads===hooks.atRead.n){const fn=hooks.atRead.fn;hooks.atRead=null;await fn();}
 },onBatch:async list=>{
  const joint=list.some(item=>/UPDATE discovery_workflow/i.test(item.text))&&list.some(item=>/event_assert|event_record|event_authority_assert/i.test(item.text));
  const kind=joint?'joint':list.some(item=>/INSERT INTO event_record|UPDATE event_record/i.test(item.text))?'event':list.some(item=>/UPDATE discovery_workflow/i.test(item.text))?'record':'read';
  hooks.batches.push(kind);
  // a batch issued BY a hook (the racing writer) is not itself hooked
  if(kind!=='read'&&hooks.before&&!hooks.busy){const fn=hooks.before;hooks.before=null;hooks.busy=true;try{await fn(list,kind);}finally{hooks.busy=false;}}
 }});
 const batch=db.batch.bind(db);
 db.batch=async list=>{const out=await batch(list);const kind=hooks.batches.at(-1);if(kind!=='read'&&hooks.after){const fn=hooks.after;hooks.after=null;await fn(list,kind);}return out;};
 const env={DB:db};
 return {file,db,env,hooks,
  async seed(entries=[],extra={}){return Authority.writeWorkflow(env,{...RECORD,outbox:entries,...extra},null);},
  async patch(change){const state=await Authority.readWorkflow(env);return Authority.writeWorkflow(env,change(state.record),state.etag);},
  rows:()=>sql(file,'SELECT id,seq,origin,phase,rev,occurred_at,sort_key,gen,rev_digest,details FROM event_record ORDER BY seq'),
  record:async()=>(await Authority.readWorkflow(env)).record,
  generation:()=>Number(sql(file,'SELECT generation AS g FROM discovery_authority WHERE id=1')[0].g),
  revision:()=>Number(sql(file,'SELECT revision AS r FROM discovery_workflow WHERE id=1')[0].r)};
}
const outcomes=report=>report.results.map(item=>item.outcome);
const writes=w=>w.hooks.batches.filter(kind=>kind!=='read');

// 1. normal close: the Event and the dropped outbox entry are ONE batch built by the shared publisher, one generation step, nothing else written.
{
 const w=world();assert.equal((await w.seed([hourEvent()])).saved,true);
 const before={generation:w.generation(),revision:w.revision()};w.hooks.batches.length=0;
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['published']);assert.equal(report.delivered,1);assert.equal(report.pending,0);
 assert.deepEqual(writes(w),['joint'],'one write batch carries both the Event and the settled record');
 assert.equal(w.generation(),before.generation+1);assert.equal(w.revision(),before.revision+1);
 assert.deepEqual((await w.record()).outbox,[]);
 const [row]=w.rows();assert.equal(row.id,hourId());assert.equal(row.phase,'final');assert.equal(row.occurred_at,AT);
 assert.equal(JSON.parse(row.details).chunks,2);assert.equal(JSON.parse(row.details).kind,'hour');assert.equal(JSON.parse(row.details).id,undefined,'envelope fields are owned by the row');
 w.hooks.batches.length=0;const again=await V.deliverDiscoveryOutboxD1(w.env);
 assert.equal(again.delivered,0);assert.equal(again.results.length,0);assert.equal(writes(w).length,0,'nothing pending, nothing written');
}

// 2. an Event refusal inside the batch rolls the record back with it: the entry stays pending, the generation does not move, nothing new is visible (identity conflict of the shared publisher).
{
 const w=world();const other=hourEvent({id:hourId('20261209T160000Z'),at:'2026-12-09T16:00:00.000Z'});
 await w.seed([]);assert.equal((await publishDiscoveryEventD1(w.env,other)).result,'written');
 await w.patch(record=>({...record,outbox:[hourEvent({id:other.id,at:AT})]}));
 const before={generation:w.generation(),revision:w.revision(),rows:w.rows().length};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['refused']);assert.equal(report.results[0].code,'event_identity_conflict');assert.equal(report.pending,1);
 assert.equal(w.generation(),before.generation);assert.equal(w.revision(),before.revision);assert.equal(w.rows().length,before.rows);
 assert.equal((await w.record()).outbox.length,1,'the entry stays pending');
}

// 3. a legacy-key alias that another Event owns aborts the whole batch: no row, no settled record (an inconsistent parent cannot appear).
{
 const w=world();await w.seed([hourEvent()]);
 assert.equal((await publishDiscoveryEventD1(w.env,startEvent())).result,'written');
 const wanted='events/items/'+String(9999999999999-Date.parse(AT)).padStart(13,'0')+'-'+hourId()+'.json';
 sql(w.file,`INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES ('${wanted}','${startEvent().id}',NULL,NULL)`);
 const before={generation:w.generation(),revision:w.revision(),rows:w.rows().length};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.equal(report.results[0].outcome,'refused');assert.match(report.results[0].code,/^event_/);
 assert.equal(w.generation(),before.generation);assert.equal(w.revision(),before.revision);assert.equal(w.rows().length,before.rows);
 assert.equal((await w.record()).outbox.length,1);
}

// 4. genuine concurrent settlement: a twin delivers the same entry between this call's read and its write. The loser's batch is refused whole (its Event rolls back with it), it re-reads, finds the entry gone and the
// frozen Event PROVEN, and confirms: one row, one seq, one generation step.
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
 w.hooks.before=async()=>{assert.equal((await w.patch(record=>({...record,report:{...record.report,chunks:3}}))).saved,true);};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['published']);
 const record=await w.record();assert.equal(record.report.chunks,3,'the concurrent checkpoint is not overwritten');assert.deepEqual(record.outbox,[]);
 assert.equal(w.rows().length,1);
}

// 6. lost reply after the commit: the retry finds the entry gone and the Event proven: confirmed, nothing written twice.
{
 const w=world();await w.seed([hourEvent()]);
 w.hooks.after=async()=>{throw new Error('D1_ERROR: network connection lost');};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['confirmed']);assert.equal(w.rows().length,1);assert.deepEqual((await w.record()).outbox,[]);
}

// 7. P1.1: a witness that disappears is NOT a delivery. The entry is removed by a concurrent writer while the Event is absent, foreign, predecessor-only or parent-inconsistent: nothing is confirmed and nothing is
// written to manufacture a proof; a changed entry under the same id is never dropped.
{
 const gone=async prepare=>{
  const w=world();await w.seed([hourEvent()]);await prepare(w);
  const before=JSON.stringify(w.rows());
  w.hooks.reads=0;w.hooks.atRead={n:2,fn:async()=>{assert.equal((await w.patch(record=>({...record,outbox:[]}))).saved,true);}};
  const report=await V.deliverDiscoveryOutboxD1(w.env);
  return {w,report,unchanged:JSON.stringify(w.rows())===before};
 };
 let r=await gone(async()=>{});
 assert.deepEqual([r.report.results[0].outcome,r.report.results[0].code],['unavailable','entry_gone_unproven']);assert.equal(r.w.rows().length,0,'no insert manufactures the proof');
 r=await gone(async w=>{assert.equal((await publishDiscoveryEventD1(w.env,hourEvent({at:'2026-12-09T15:00:01.000Z'}))).result,'written');});
 assert.equal(r.report.results[0].outcome,'unavailable');assert.equal(r.unchanged,true,'a foreign occurrence proves nothing');
 r=await gone(async w=>{assert.equal((await publishDiscoveryEventD1(w.env,notice())).result,'written');});
 assert.equal(r.report.results[0].outcome,'unavailable');assert.equal(r.unchanged,true);assert.equal(r.w.rows()[0].phase,'report_failed','the predecessor alone is not the final and is not mutated to manufacture proof');
 r=await gone(async w=>{assert.equal((await publishDiscoveryEventD1(w.env,{id:hourId(),type:'discovery',kind:'resumed',at:AT,generation:GEN,status:'running',remaining:null})).result,'written');});
 assert.equal(r.report.results[0].outcome,'unavailable');assert.equal(r.unchanged,true,'a non-hour Event under the id proves nothing');
 r=await gone(async w=>{
  assert.equal((await publishDiscoveryEventD1(w.env,hourEvent())).result,'written');
  for(const name of sql(w.file,"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='event_record'").map(row=>row.name))sql(w.file,`DROP TRIGGER ${name}`);
  sql(w.file,"UPDATE event_record SET rev_digest='0000000000000000000000000000000000000000000000000000000000000000', gen='0000000000000000000000000000000000000000000000000000000000000000' WHERE id='"+hourId()+"'");
 });
 assert.equal(r.report.results[0].outcome,'unavailable');assert.equal(r.unchanged,true,'a count-complete parent whose digest is inconsistent proves nothing');
 // an accepted already-settled outcome (a stale notice entry under the stored final) IS a proof
 const settled=world();await settled.seed([notice()]);assert.equal((await publishDiscoveryEventD1(settled.env,hourEvent())).result,'written');
 settled.hooks.reads=0;settled.hooks.atRead={n:2,fn:async()=>{assert.equal((await settled.patch(record=>({...record,outbox:[]}))).saved,true);}};
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(settled.env)),['confirmed']);
 // a CHANGED entry under the same id is never dropped
 const changed=world();await changed.seed([hourEvent()]);
 changed.hooks.reads=0;changed.hooks.atRead={n:2,fn:async()=>{assert.equal((await changed.patch(record=>({...record,outbox:[hourEvent({chunks:99})]}))).saved,true);}};
 const answer=await V.deliverDiscoveryOutboxD1(changed.env);
 assert.deepEqual([answer.results[0].outcome,answer.results[0].code],['refused','entry_changed']);assert.equal((await changed.record()).outbox[0].chunks,99);assert.equal(changed.rows().length,0);
}

// 8. P1.2: the existing-row lifecycle step and the acknowledgement are the SAME checked transaction. notice -> final: one joint batch, no new seq; a lost swap or a held gate leaves the final INVISIBLE.
{
 const w=world();await w.seed([]);
 const direct=await V.publishDiscoveryNoticeD1(w.env,notice());
 assert.deepEqual([direct.delivery,direct.outcome],['delivered','published']);
 const seq=w.rows()[0].seq;assert.equal(w.rows()[0].phase,'report_failed');
 await w.patch(record=>({...record,outbox:[hourEvent()]}));
 // a concurrent writer moves the record between the read and the batch: the final is NOT visible after the refused batch, then the retry commits it with its acknowledgement
 let phaseAtRetry=null;
 w.hooks.before=async()=>{
  assert.equal((await w.patch(record=>({...record,report:{...record.report,chunks:1}}))).saved,true);
  // the NEXT write batch is the retry: what is visible then is what the refused first attempt left behind
  w.hooks.before=async()=>{phaseAtRetry=w.rows()[0].phase;};
 };
 w.hooks.batches.length=0;
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['mutated']);
 const row=w.rows()[0];assert.equal(row.phase,'final');assert.equal(row.seq,seq);assert.equal(Number(row.rev),1);assert.equal(JSON.parse(row.details).chunks,2);
 assert.equal(phaseAtRetry,'report_failed','the refused first attempt left the final INVISIBLE (rolled back with its record write)');
 assert.equal(writes(w).filter(kind=>kind==='joint').length,2,'two joint attempts: the first refused whole, the second committed the mutation and its acknowledgement together');assert.deepEqual((await w.record()).outbox,[]);assert.equal((await w.record()).report.chunks,1,'the concurrent writer survives');
 // exact replay of the same final by a duplicate entry: a replay, nothing new visible
 await w.patch(record=>({...record,outbox:[hourEvent()]}));
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);assert.equal(w.rows().length,1);assert.equal(Number(w.rows()[0].rev),1);
 // the notice entry that started this row is a replay of the ORIGINAL (recognised by `gen`, also after the revision), settled together with its acknowledgement
 await w.patch(record=>({...record,outbox:[notice()]}));
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);assert.equal(w.rows()[0].phase,'final');assert.deepEqual((await w.record()).outbox,[]);
}
{
 // a held projector window refuses the record write inside the SAME batch: the final stays invisible (the notice stays), the entry stays pending, the typed deferral is reported; released, it commits
 const w=world();await w.seed([]);await V.publishDiscoveryNoticeD1(w.env,notice());await w.patch(record=>({...record,outbox:[hourEvent()]}));
 sql(w.file,"INSERT OR REPLACE INTO projector_window (id,state,owner,requested_at,expires_at) VALUES (1,'held','test',"+Date.now()+","+(Date.now()+60000)+")");
 const before={generation:w.generation(),revision:w.revision()};
 const held=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual([held.results[0].outcome,held.results[0].code],['deferred','discovery_window']);
 assert.equal(w.rows()[0].phase,'report_failed','no half-commit: the final is not visible while the record write is refused');assert.equal((await w.record()).outbox.length,1);
 assert.equal(w.generation(),before.generation);assert.equal(w.revision(),before.revision);
 sql(w.file,"UPDATE projector_window SET state='idle',owner=NULL,requested_at=NULL,expires_at=0 WHERE id=1");
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['mutated']);assert.equal(w.rows()[0].phase,'final');
}
{
 // the real EPG-priority pause (the table kept, no published day): a lease-free record write is refused inside its statement; the entry stays pending and nothing becomes visible; the notice is independent of it
 const w=world({pause:true});
 sql(w.file,`UPDATE discovery_workflow SET instance_id='inst-1', programme_run_id='prog-1', series=0, payload_json='${JSON.stringify({...RECORD,outbox:[hourEvent()]})}', revision=revision+1 WHERE id=1`);
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual([report.results[0].outcome,report.results[0].code],['deferred','discovery_epg_priority']);assert.equal(w.rows().length,0);
 const independent=await V.publishDiscoveryNoticeD1(w.env,notice());
 assert.equal(independent.delivery,'delivered');assert.equal(w.rows()[0].phase,'report_failed');
}
{
 // an ARCHIVE row (a frozen historical provisional hour imported at r2) is advanced to the final by the owed entry after the marker flips: original sort key, seq, origin and gen preserved, one joint batch
 const iw=importWorld({source:memorySource({pageSize:5})});
 putLegacy(iw.source,hourEvent({provisional:true,chunks:1}));
 const pass=await Import.listingPass(iw.env,iw.source);assert.equal(pass.state,'complete');
 await Import.readPass(iw.env,iw.source);assert.equal((await Import.applyPass(iw.env,iw.source)).imported,1);
 const before=sql(iw.file,`SELECT seq,id,origin,phase,sort_key,gen,rev,published_at FROM event_record WHERE id='${hourId()}'`)[0];
 assert.deepEqual([before.origin,before.phase],['archive','provisional']);
 sql(iw.file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");sql(iw.file,'DROP TABLE discovery_epg_priority');
 switchEventsToD1(iw.file);
 const w=wrap(iw.file);await w.seed([hourEvent()]);
 w.hooks.batches.length=0;
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['mutated']);assert.deepEqual(writes(w),['joint']);
 const after=sql(iw.file,`SELECT seq,id,origin,phase,sort_key,gen,rev,published_at FROM event_record WHERE id='${hourId()}'`)[0];
 assert.equal(after.phase,'final');assert.equal(Number(after.rev),1);
 for(const key of ['seq','origin','sort_key','gen','published_at'])assert.equal(after[key],before[key],'the archive '+key+' is preserved');
 assert.equal(Number(sql(iw.file,'SELECT count(*) AS n FROM event_record')[0].n),1,'no new Event');
 await w.patch(record=>({...record,outbox:[hourEvent()]}));assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);
}

// 9. P1.3: the independent notice. Transient failure before commit, ambiguous committed reply, true full outage, definitive refusal and a persistent failure while D1 answers are all told apart.
{
 const transient=world();await transient.seed([]);
 transient.hooks.before=async()=>{throw new Error('D1_ERROR: temporary failure');};
 const retried=await V.publishDiscoveryNoticeD1(transient.env,notice());
 assert.deepEqual([retried.delivery,retried.attempts],['delivered',2]);assert.equal(transient.rows().length,1);
 const ambiguous=world();await ambiguous.seed([]);
 ambiguous.hooks.after=async()=>{throw new Error('D1_ERROR: network connection lost');};
 const confirmed=await V.publishDiscoveryNoticeD1(ambiguous.env,notice());
 assert.deepEqual([confirmed.delivery,confirmed.outcome],['delivered','confirmed']);assert.equal(ambiguous.rows().length,1,'the committed notice is read back, never written twice');
 const down={DB:{prepare(){throw new Error('D1_ERROR: unreachable');},async batch(){throw new Error('D1_ERROR: unreachable');}}};
 const lost=await V.publishDiscoveryNoticeD1(down,notice());
 assert.equal(lost.delivery,'lost');assert.ok(lost.code);
 assert.equal((await V.deliverDiscoveryOutboxD1(down)).delivered,0);
 // D1 answers (reads work) but the publication never lands: a typed `unresolved`, not `lost`
 const flaky=world();await flaky.seed([]);
 const real=flaky.db.batch.bind(flaky.db);
 flaky.db.batch=async list=>{if(list.some(item=>/INSERT INTO event_record/i.test(item.text)))throw new Error('D1_ERROR: persistent write failure');return real(list);};
 const unresolved=await V.publishDiscoveryNoticeD1(flaky.env,notice());
 assert.deepEqual([unresolved.delivery,unresolved.attempts],['unresolved',V.NOTICE_ATTEMPTS]);assert.equal(flaky.rows().length,0);
 // a definitive refusal is never retried and never called lost
 const w=world();await w.seed([]);assert.equal((await V.publishDiscoveryNoticeD1(w.env,notice())).delivery,'delivered');
 const conflict=await V.publishDiscoveryNoticeD1(w.env,notice({at:'2026-12-09T15:00:01.000Z'}));
 assert.deepEqual([conflict.delivery,conflict.code,conflict.attempts],['refused','event_identity_conflict',1]);
 assert.equal((await V.publishDiscoveryNoticeD1(w.env,notice())).outcome,'replayed');
 const finalWorld=world();await finalWorld.seed([hourEvent()]);await V.deliverDiscoveryOutboxD1(finalWorld.env);
 const before=JSON.stringify(finalWorld.rows());
 const stale=await V.publishDiscoveryNoticeD1(finalWorld.env,notice());
 assert.deepEqual([stale.delivery,stale.outcome],['delivered','settled']);assert.equal(JSON.stringify(finalWorld.rows()),before);
 assert.equal((await V.publishDiscoveryNoticeD1(w.env,hourEvent())).delivery,'refused');
 assert.equal((await V.publishDiscoveryNoticeD1(w.env,notice({at:'not-a-time'}))).delivery,'refused');
}
{
 // a refused CLOSE (the record write is refused by the real projector window) does not suppress the independent notice while D1 works
 const w=world();await w.seed([hourEvent()]);
 sql(w.file,"INSERT OR REPLACE INTO projector_window (id,state,owner,requested_at,expires_at) VALUES (1,'held','test',"+Date.now()+","+(Date.now()+60000)+")");
 const refused=await Authority.writeWorkflow(w.env,{...(await w.record()),report:{...RECORD.report,chunks:1}},'d1:workflow:'+w.revision()).then(()=>'saved',error=>error.code);
 assert.equal(refused,'discovery_window','the real close gate refuses');
 const independent=await V.publishDiscoveryNoticeD1(w.env,notice({reason:'projector_window'}));
 assert.equal(independent.delivery,'delivered');assert.equal(w.rows().length,1);assert.equal(w.rows()[0].phase,'report_failed');
}

// 10. outbox settlement: a mixed outbox settles exactly the deliverable entries, in order, and keeps the rest untouched.
{
 const w=world();
 const provisional=hourEvent({id:hourId('20261209T140000Z'),at:'2026-12-09T14:00:00.000Z',provisional:true});
 await w.seed([startEvent(),hourEvent(),provisional]);
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(report),['published','published','refused']);assert.equal(report.results[2].code,'discovery_provisional_not_admitted');
 assert.equal(report.delivered,2);assert.equal(report.pending,1);
 assert.deepEqual((await w.record()).outbox.map(item=>item.id),[provisional.id]);
 assert.deepEqual(w.rows().map(row=>row.id),[startEvent().id,hourId()]);
 await w.patch(record=>({...record,outbox:[startEvent()]}));
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);assert.equal(w.rows().length,2,'a duplicate wake carrying the same start is a replay, not a second row');
}

// 11. historical provisional compatibility only: a stored provisional is replayed and a provisional over a final is settled; nothing new is admitted as provisional.
{
 const w=world();await w.seed([hourEvent({provisional:true})]);
 assert.equal((await V.deliverDiscoveryOutboxD1(w.env)).results[0].code,'discovery_provisional_not_admitted');
 await publishDiscoveryEventD1(w.env,hourEvent());
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['settled']);assert.equal(w.rows()[0].phase,'final');assert.deepEqual((await w.record()).outbox,[]);
}

// 12. duplicate empty: the same empty report of an hour delivered twice is one row (the quiet-hour close at the producer seam publishes no Event: tests/discovery-events-d1.mjs).
{
 const w=world();await w.seed([emptyEvent()]);
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['published']);
 await w.patch(record=>({...record,outbox:[emptyEvent()]}));
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);assert.equal(w.rows().length,1);
}

// 13. authority boundary: an installed marker that is not `d1`/`open` is a REFUSED read (ADR 0162), nothing is written or claimed; a non-`d1` Events marker refuses the entry and the notice without writing.
{
 const r2=world({discovery:'r2'});
 const refused0=await V.deliverDiscoveryOutboxD1(r2.env);assert.equal(refused0.delivered,0);assert.equal(refused0.error,'event_visibility_unavailable');assert.equal(r2.rows().length,0);
 const legacy=world({events:'r2'});await legacy.seed([hourEvent()]);
 const refused=await V.deliverDiscoveryOutboxD1(legacy.env);
 assert.equal(refused.results[0].outcome,'refused');assert.equal(refused.results[0].code,'event_authority_legacy');assert.equal(legacy.rows().length,0);assert.equal((await legacy.record()).outbox.length,1);
 const answer=await V.publishDiscoveryNoticeD1(legacy.env,notice());assert.deepEqual([answer.delivery,answer.code],['unavailable','event_authority_legacy']);
}

// 14. a malformed entry is refused, never guessed.
{
 const w=world();await w.seed([{type:'discovery',id:'x',kind:'hour',at:'not-a-time'}]);
 const report=await V.deliverDiscoveryOutboxD1(w.env);assert.equal(report.results[0].outcome,'refused');assert.equal(w.rows().length,0);
}

// 15. P1.4: legacy obligations. The runtime still converts a settled tick and a settled legacy entry with `discoveryTickEvent`; the adapter takes that converter, never drops an obligation it cannot convert, and a switch gate
// sees the residual. An open (never settled) tick is dropped by the record write alone, as the legacy delivery drops it.
{
 const w=world();
 await w.seed([startEvent(),tick('legacy-entry'),hourEvent()],{tick:tick('legacy-tick')});
 assert.equal(V.residualLegacy(await w.record()),2,'a settled tick and a legacy entry are residual obligations');
 const blocked=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual(outcomes(blocked),['legacy_unconverted','published','legacy_unconverted','published']);assert.equal(blocked.residual,2);
 const left=await w.record();assert.equal(left.tick.id,'legacy-tick');assert.deepEqual(left.outbox.map(item=>item.id),['legacy-entry']);assert.equal(V.residualLegacy(left),2,'nothing legacy was dropped');
 w.hooks.batches.length=0;
 const done=await V.deliverDiscoveryOutboxD1(w.env,{legacyEvent});
 assert.deepEqual(outcomes(done),['published','published']);assert.equal(done.residual,0);assert.deepEqual(writes(w),['joint','joint']);
 const final=await w.record();assert.equal(final.tick,undefined);assert.deepEqual(final.outbox,[]);assert.equal(V.residualLegacy(final),0);
 const ids=w.rows().map(row=>row.id);assert.ok(ids.includes('discovery-legacy-tick')&&ids.includes('discovery-legacy-entry'));
 const legacyRow=w.rows().find(row=>row.id==='discovery-legacy-tick');assert.equal(JSON.parse(legacyRow.details).kind,'run');assert.equal(legacyRow.phase,null);
 const open=world();await open.seed([],{tick:{id:'open',startedAt:AT,chunks:1}});
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(open.env)),['dropped']);assert.equal((await open.record()).tick,undefined);assert.equal(open.rows().length,0);
 const bad=world();await bad.seed([tick('legacy-entry')]);
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(bad.env,{legacyEvent:()=>{throw new Error('boom');}})),['legacy_unconverted']);
 assert.equal((await bad.record()).outbox.length,1);
}

// 16. the witness plan is read-only and fail closed: no etag or a malformed etag plans nothing, and planning writes nothing.
{
 const w=world();await w.seed([]);
 assert.equal((await Authority.planWorkflowWitness(w.env,RECORD,null)).planned,undefined);
 assert.equal((await Authority.planWorkflowWitness(w.env,RECORD,'bogus')).planned,undefined);
 const plan=await Authority.planWorkflowWitness(w.env,{...RECORD,outbox:[]},'d1:workflow:'+w.revision());
 assert.equal(plan.planned,true);assert.equal(plan.witness.length,2);assert.equal(w.revision(),1,'planning writes nothing');
}
// 17. P1.1a: readback is proof of visibility ONLY under a proven `d1` Events authority (`readEvent` itself does not enforce it: the archive import reads the same rows), for every adapter path.
{
 // r2: an ACTUAL imported matching archive row exists and the witness disappears; nothing is confirmed, nothing written, no R2 fallback
 const iw=importWorld({source:memorySource({pageSize:5})});
 putLegacy(iw.source,hourEvent());
 assert.equal((await Import.listingPass(iw.env,iw.source)).state,'complete');await Import.readPass(iw.env,iw.source);assert.equal((await Import.applyPass(iw.env,iw.source)).imported,1);
 sql(iw.file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");sql(iw.file,'DROP TABLE discovery_epg_priority');
 const w=wrap(iw.file);await w.seed([hourEvent()]);
 const rowsBefore=JSON.stringify(w.rows());
 w.hooks.reads=0;w.hooks.atRead={n:2,fn:async()=>{assert.equal((await w.patch(record=>({...record,outbox:[]}))).saved,true);}};
 const report=await V.deliverDiscoveryOutboxD1(w.env);
 assert.notEqual(report.results[0].outcome,'confirmed');assert.deepEqual([report.results[0].outcome,report.results[0].code],['refused','event_authority_legacy']);assert.equal(JSON.stringify(w.rows()),rowsBefore);
 const archiveNotice=await V.publishDiscoveryNoticeD1(w.env,notice());assert.deepEqual([archiveNotice.delivery,archiveNotice.code],['unavailable','event_authority_legacy']);
 // the same archive row after the switch: the genuine replay on d1 is preserved
 switchEventsToD1(iw.file);
 assert.equal((await V.publishDiscoveryNoticeD1(w.env,notice())).delivery,'delivered');
 await w.patch(record=>({...record,outbox:[hourEvent()]}));assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['replayed']);
}
{
 // a damaged marker with an INTACT matching Event and notice: not a delivery, typed, nothing written
 const w=world();await w.seed([hourEvent()]);assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(w.env)),['published']);
 const other=world();await other.seed([]);assert.equal((await V.publishDiscoveryNoticeD1(other.env,notice())).delivery,'delivered');
 for(const x of [w,other])sql(x.file,'DROP TRIGGER event_authority_keep');
 await w.patch(record=>({...record,outbox:[hourEvent()]}));
 const rows=JSON.stringify(w.rows()),rec=JSON.stringify(await w.record());
 const damaged=await V.deliverDiscoveryOutboxD1(w.env);
 assert.deepEqual([damaged.results[0].outcome,damaged.results[0].code],['unavailable','event_authority_unavailable']);assert.equal(JSON.stringify(w.rows()),rows);assert.equal(JSON.stringify(await w.record()),rec);
 const damagedNotice=await V.publishDiscoveryNoticeD1(other.env,notice());
 assert.deepEqual([damagedNotice.delivery,damagedNotice.code,damagedNotice.attempts],['unavailable','event_authority_unavailable',1]);assert.equal(other.rows().length,1);
}
{
 // a non-d1 Events marker leaves an OPEN legacy tick (disposed of by the record write alone) and a settled one unchanged
 const w=world({events:'r2'});await w.seed([],{tick:{id:'t-open',startedAt:AT,settled:null}});
 const rec=JSON.stringify(await w.record()),rev=w.revision();
 const report=await V.deliverDiscoveryOutboxD1(w.env,{legacyEvent});
 assert.deepEqual([report.results[0].outcome,report.results[0].code],['refused','event_authority_legacy']);assert.equal(JSON.stringify(await w.record()),rec);assert.equal(w.revision(),rev);assert.equal(w.rows().length,0);
 // on d1 the same open tick IS disposed of by the record write
 const d=world();await d.seed([],{tick:{id:'t-open',startedAt:AT,settled:null}});
 assert.deepEqual(outcomes(await V.deliverDiscoveryOutboxD1(d.env,{legacyEvent})),['dropped']);assert.equal((await d.record()).tick,undefined);
}

// 18. P1.3a: a schema, marker or row fault on a RESPONDING database is typed and never a full outage (`lost`); only a database that does not answer at all is `lost`.
{
 // partial/invalid Event schema: a dropped index
 const bad=world();await bad.seed([hourEvent()]);
 const index=sql(bad.file,"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='event_record' AND name LIKE 'event_record%' AND sql IS NOT NULL")[0].name;
 sql(bad.file,'DROP INDEX '+index);
 const invalid=await V.publishDiscoveryNoticeD1(bad.env,notice());
 assert.deepEqual([invalid.delivery,invalid.code,invalid.attempts],['refused','event_record_schema_invalid',1]);
 const entry=await V.deliverDiscoveryOutboxD1(bad.env);assert.equal(entry.results[0].outcome,'refused');assert.equal(entry.results[0].code,'event_record_schema_invalid');assert.equal((await bad.record()).outbox.length,1);
 // inconsistent stored row: typed, not lost, not delivered, not retried
 const row=world();await row.seed([]);assert.equal((await V.publishDiscoveryNoticeD1(row.env,notice())).delivery,'delivered');
 // tamper under dropped immutability triggers, then restore them: the schema is intact and only the stored row is inconsistent
 const triggers=sql(row.file,"SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='event_record'");
 for(const trigger of triggers)sql(row.file,`DROP TRIGGER ${trigger.name}`);
 sql(row.file,"UPDATE event_record SET rev_digest='"+'0'.repeat(64)+"', gen='"+'0'.repeat(64)+"' WHERE id='"+hourId()+"'");
 for(const trigger of triggers)sql(row.file,trigger.sql);
 const inconsistent=await V.publishDiscoveryNoticeD1(row.env,notice());
 assert.equal(inconsistent.delivery,'refused');assert.equal(inconsistent.code,'event_record_inconsistent');assert.equal(inconsistent.attempts,1);
 // a damaged marker on a responding database: retries are not spent on an unchanged definitive fault (see 17) and it is never `lost`
 // the probe distinguishes the genuine full outage from a transient unreadable read: a read that fails twice and then works is retried and delivered
 const flaky=world();await flaky.seed([]);let fail=2;const first=flaky.db.prepare.bind(flaky.db);
 flaky.hooks.before=async()=>{if(fail-->0)throw new Error('D1_ERROR: temporary failure');};
 const recovered=await V.publishDiscoveryNoticeD1(flaky.env,notice());assert.equal(recovered.delivery,'delivered');void first;
 // genuine full outage: not even the bounded constant read answers
 const down={DB:{prepare(){throw new Error('D1_ERROR: unreachable');},async batch(){throw new Error('D1_ERROR: unreachable');}}};
 assert.equal((await V.publishDiscoveryNoticeD1(down,notice())).delivery,'lost');
 // a database whose reads answer but whose Event schema probe fails is NOT an outage: unresolved, typed
 const partial=world();await partial.seed([]);const realPrepare=partial.db.prepare.bind(partial.db);
 partial.db.prepare=sqlText=>/FROM sqlite_master/.test(sqlText)&&/event_record/.test(sqlText)?{bind(){throw new Error('D1_ERROR: probe failed');},first(){throw new Error('D1_ERROR: probe failed');},all(){throw new Error('D1_ERROR: probe failed');}}:realPrepare(sqlText);
 const answered=await V.publishDiscoveryNoticeD1(partial.env,notice());
 assert.deepEqual([answered.delivery,answered.code],['unresolved','event_record_unavailable'],'a responding database with an unreadable schema probe is typed, never an outage and never delivered');
}
// AIR-952 (ADR 0261 decision 3a): the REAL event batch (`planWorkflowWitness` -> `publishEvent`) advances the authority generation, so a recovery write pinned on the snapshot taken BEFORE it conflicts.
{
 const w=world();assert.equal((await w.seed([hourEvent()])).saved,true);
 const state=await Authority.readWorkflow(w.env);
 const pins={generation:w.generation(),pointer:{programmeRunId:'run-air952',generation:1},noLiveLease:true,workflowRevision:w.revision()};
 const report=await V.deliverDiscoveryOutboxD1(w.env);assert.deepEqual(outcomes(report),['published']);
 assert.equal(w.generation(),pins.generation+1,'the event batch stepped the generation');
 const late=await Authority.writeWorkflow(w.env,{...state.record,outbox:[]},state.etag,{recoveryPins:pins});
 assert.equal(late.pinConflict,true,'a recovery write pinned before the event batch is refused');assert.notEqual(late.saved,true);
 assert.equal(w.rows().length,1,'the refused recovery write changed nothing');
}
console.log('discovery-event-visibility-d1: ok');
