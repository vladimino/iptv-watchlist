// AIR-716 S3: Discovery hour identities (ADR 0230 decision 5, interval list) and the batch_v2 prediction auxiliary outbox.
// Offline: scratch SQLite through the real migrations, an in-memory bucket, no production read or write, the flag is a test value.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import {madridInstant} from '../src/domain/orchestration-policy.js';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {flowWorld,sql,labelStarts,outboxRows} from './prediction-d1-flow-lib.mjs';
labelStarts();

const realNow=Date.now;
const objects=new Map();let etag=1,failEventPuts=0,lostEventReplies=0;
const eventKey=key=>String(key).startsWith('events/pub/')||String(key).startsWith('events/items/');
const bucket={
 async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>structuredClone(objects.get(key).body),text:async()=>JSON.stringify(objects.get(key).body)}:null;},
 async head(key){return objects.has(key)?{etag:String(objects.get(key).etag)}:null;},
 async put(key,body,options={}){
  if(failEventPuts>0&&eventKey(key)){failEventPuts--;throw new Error('r2 down');}
  if(failLedgerPuts>0&&String(key).startsWith('events/discovery-report-faults')){failLedgerPuts--;return null;}
  const current=objects.get(key);
  if(options.onlyIf?.etagDoesNotMatch==='*'&&current)return null;
  if(options.onlyIf?.etagMatches&&(!current||String(current.etag)!==String(options.onlyIf.etagMatches)))return null;
  objects.set(key,{etag:++etag,body:JSON.parse(typeof body==='string'?body:Buffer.from(body).toString())});
  if(lostEventReplies>0&&eventKey(key)){lostEventReplies--;throw new Error('lost reply');}
  return {etag:String(etag)};
 },
 async list({prefix=''}={}){return {objects:[...objects.keys()].filter(key=>key.startsWith(prefix)).sort().map(key=>({key})),truncated:false};},
};
let failInserts=0,lostInserts=0,failReadbacks=0,armReadback=false;
function withFaults(db){
 const real=db.prepare.bind(db);
 db.prepare=sql=>{
  const statement=real(sql);
  const insert=/^\s*INSERT\s+INTO\s+event_publication/i.test(sql);
  const readback=/FROM\s+event_publication/i.test(sql);
  const bind=statement.bind.bind(statement);
  statement.bind=function(...args){
   const bound=bind(...args);
   if(insert){const run=bound.run.bind(bound);bound.run=async function(){
    if(failInserts>0){failInserts--;throw new Error('d1 down');}
    const result=await run.apply(this,arguments);
    if(lostInserts>0){lostInserts--;throw new Error('d1 lost reply');}
    if(failReadbacks>0){failReadbacks--;armReadback=true;}
    return result;};}
   if(readback){const first=bound.first.bind(bound);bound.first=async function(){if(armReadback){armReadback=false;throw new Error('d1 readback down');}return first.apply(this,arguments);};}
   return bound;
  };
  return statement;
 };
 return db;
}
const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console:{log(){},warn(){},error(){}},Math,Object,Array,Number,String,Error,Promise,parseInt,isNaN,structuredClone,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json'});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,''),ctx);
for(const file of ['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/continuation.js','src/discovery-workflow.js','src/worker.js'])
 vm.runInContext(fs.readFileSync(file,'utf8').replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),ctx);

const GEN='abcd1234ef56',STATE='epg/discovery-workflow.json';
const hourKey=n=>'20261201T'+String(n).padStart(2,'0');
const hourIso=n=>'2026-12-01T'+String(n).padStart(2,'0')+':00:00.000Z';
const idOf=n=>'discovery-hour-'+GEN+'-'+hourKey(n);
const pubKey=n=>'events/pub/'+idOf(n)+'.json';
const legacyKey=n=>'events/items/'+String(9999999999999-Date.parse(hourIso(n))).padStart(13,'0')+'-'+idOf(n)+'.json';
const has=key=>objects.has(key);
// Intervals of ADR 0230: H1 activates, rollback decided at H3 closes at H5, reactivation decided at H6 starts at H8.
const OPEN='off:'+hourKey(1)+'-',CLOSED='off:'+hourKey(1)+'-'+hourKey(5),REACTIVATED=CLOSED+','+hourKey(8)+'-';
let file,db,env,failWorkflowWrites=0,skipWorkflowWrites=0,failLedgerPuts=0;
// The pause predicate reads the database clock inside the statement; the stand-in replaces it with the frozen test clock, as tests/epg-priority-gate.mjs does.
const DB_NOW="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const FROZEN=madridInstant('2026-12-01',12,0);
// Acknowledgement of a D1 executor record: the compare-and-swap batch of `writeWorkflow` can be refused after the index row is confirmed.
function reset(config,{d1=false}={}){
 objects.clear();failEventPuts=0;lostEventReplies=0;failInserts=0;lostInserts=0;failReadbacks=0;armReadback=false;failWorkflowWrites=0;skipWorkflowWrites=0;failLedgerPuts=0;
 delete ctx.DiscoveryAuthority;
 file=migrated(57);
 db=withFaults(d1Standin(file,{rewrite:sql=>sql.split(DB_NOW).join('('+String(FROZEN)+')'),onBatch:async statements=>{if(failWorkflowWrites>0&&statements.some(item=>/UPDATE discovery_workflow SET/.test(item.text))){if(skipWorkflowWrites>0)skipWorkflowWrites--;else{failWorkflowWrites--;throw new Error('d1 acknowledgement down');}}}}));
 if(d1){
  // Yesterday's EPG is published and certified for GEN (no priority pause is owed before the afternoon arm time) and Discovery is the D1 owner of GEN. The clock is frozen at Madrid noon so the pause predicate is deterministic.
  db.sql("UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+GEN+"', madrid_run_key='2026-11-30', finalized_run_id='"+GEN+"' WHERE id=1");
  db.sql("UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+GEN+"', published_programme_run_id='"+GEN+"' WHERE id=1");
  Date.now=()=>FROZEN;
  ctx.DiscoveryAuthority=Authority;
 }
 env={DB:db,BUCKET:bucket,EVENTS_PUBLICATION:config};
}
const withConfig=config=>({...env,EVENTS_PUBLICATION:config});
const rowOf=n=>db.sql("SELECT seq,type,occurred_at,published_at,payload_key FROM event_publication WHERE id='"+idOf(n)+"'")[0];
const rowCount=()=>db.sql('SELECT COUNT(*) AS n FROM event_publication')[0].n;
const seedRecord=(lastClosed=null)=>{
 const report=ctx.newDiscoveryReport(hourIso(0));report.lastClosedHour=lastClosed;
 objects.set(STATE,{etag:++etag,body:{programmeRunId:GEN,report,outbox:[]}});
};
const record=()=>objects.get(STATE)?.body;
const outcome={reason:'stopped',programmeRunId:GEN};
const close=(target,n)=>ctx.closeHourlyDiscoveryReport(target,outcome,{scheduled:true,now:Date.parse(hourIso(n))+5*60000});
const noticeOf=(n,extra={})=>ctx.discoveryReportFailedEvent({at:hourIso(n),hourKey:hourKey(n),generation:GEN,reason:'no_record',status:null,...extra});


// ---- 1. Boundary: the real hourly close derives the family of each hour from the interval list ----
{
 reset(REACTIVATED);seedRecord(null);
 const newMode=new Set([1,2,3,4,8,9]);
 for(let n=0;n<=9;n++){
  const result=await close(env,n);
  assert.equal(result.closed,true,'hour '+n+' closes');
  assert.equal(has(pubKey(n)),newMode.has(n),'hour '+n+' pub key');
  assert.equal(has(legacyKey(n)),!newMode.has(n),'hour '+n+' legacy key');
  assert.equal(!!rowOf(n),newMode.has(n),'hour '+n+' index row');
  if(newMode.has(n))assert.equal(objects.get(pubKey(n)).body.pub,2);
 }
 assert.equal(rowCount(),6);
 assert.deepEqual(record().outbox,[],'every delivered report left the outbox');
}
console.log('boundary ok');

// ---- 2. Normal report: the executor record outbox owes the frozen report until the index row is read back ----
for(const fault of ['r2_put_failure','lost_put_reply','insert_failure','lost_insert_reply','readback_failure']){
 reset(OPEN);seedRecord(hourKey(1));
 if(fault==='r2_put_failure')failEventPuts=1;
 if(fault==='lost_put_reply')lostEventReplies=1;
 if(fault==='insert_failure')failInserts=1;
 if(fault==='lost_insert_reply')lostInserts=1;
 if(fault==='readback_failure')failReadbacks=1;
 const result=await close(env,2);
 assert.equal(result.closed,true,fault+': the record is written, delivery is deferred');
 assert.equal(record().outbox.length,1,fault+': the outbox keeps the frozen report');
 assert.equal(record().outbox[0].id,idOf(2));
 const committed=rowOf(2);
 if(fault==='r2_put_failure'||fault==='insert_failure'||fault==='lost_put_reply')assert.equal(committed,undefined,fault+': no index row yet');
 else assert.ok(committed,fault+': the row exists although delivery was not confirmed');
 if(fault==='lost_put_reply'||fault==='insert_failure')assert.equal(has(pubKey(2)),true,fault+': the payload landed');
 if(fault==='r2_put_failure')assert.equal(has(pubKey(2)),false,fault+': nothing landed');
 // The flag is rolled back (interval closed at H5): H2 is inside the first interval and stays new-mode.
 const rolledBack=withConfig(CLOSED);
 const delivery=await ctx.deliverDiscoveryOutbox(rolledBack);
 assert.equal(delivery.delivered,1,fault);
 assert.deepEqual(record().outbox,[],fault+': the entry leaves only after the confirmed index row');
 assert.equal(has(legacyKey(2)),false,fault+': no legacy twin');
 assert.equal(objects.get(pubKey(2)).body.pub,2);
 if(committed)assert.deepEqual(rowOf(2),committed,fault+': seq, occurred_at and published_at are the original ones');
 assert.equal(rowCount(),1);
}
console.log('outbox ok');

// ---- 3. AIR-798: runtime never enqueues; leftover ledger objects still drain into the interval family ----
{
 reset(OPEN);seedRecord(null);
 failEventPuts=1000;
 objects.delete(STATE);
 assert.equal((await close(env,2)).notice,'lost');
 assert.equal(await ctx.deliverDiscoveryReportFailure(env,noticeOf(3,{reason:'epg_priority',status:'blocked'})),'lost');
 assert.equal(await ctx.deliverDiscoveryReportFailure(env,noticeOf(4,{reason:'projector_window',status:'interrupted'})),'lost');
 assert.equal(await ctx.deliverDiscoveryReportFailure(withConfig(CLOSED),noticeOf(6)),'lost');
 assert.equal(await ctx.deliverDiscoveryReportFailure(withConfig(REACTIVATED),noticeOf(9,{reason:'epg_priority',status:'blocked'})),'lost');
 const ledger=key=>objects.get(key)?.body.faults.length||0;
 assert.deepEqual([ledger('events/discovery-report-faults.json'),ledger('events/discovery-report-faults-v2.json'),ledger('events/discovery-report-faults-v3.json')],[0,0,0],'runtime never writes the retired ledgers');
 const putLedger=(key,faults)=>objects.set(key,{etag:++etag,body:{schemaVersion:2,faults}});
 putLedger('events/discovery-report-faults.json',[ctx.encodeDiscoveryReportFault(noticeOf(2)),ctx.encodeDiscoveryReportFault(noticeOf(6))]);
 putLedger('events/discovery-report-faults-v2.json',[ctx.encodeDiscoveryReportFault(noticeOf(3,{reason:'epg_priority',status:'blocked'})),ctx.encodeDiscoveryReportFault(noticeOf(9,{reason:'epg_priority',status:'blocked'}))]);
 putLedger('events/discovery-report-faults-v3.json',[ctx.encodeDiscoveryReportFault(noticeOf(4,{reason:'projector_window',status:'interrupted'}))]);
 assert.deepEqual([ledger('events/discovery-report-faults.json'),ledger('events/discovery-report-faults-v2.json'),ledger('events/discovery-report-faults-v3.json')],[2,2,1],'one leftover tuple shape per ledger object');
 assert.equal(rowCount(),0);
 // The journal is still down: nothing is delivered, nothing is evicted.
 const held=await ctx.deliverDiscoveryReportFaults(withConfig(REACTIVATED));
 assert.equal(held.delivered,0);
 failEventPuts=0;
 // The index insert reply is lost for the first row: that tuple stays, the row is committed.
 lostInserts=1;
 const first=await ctx.deliverDiscoveryReportFaults(withConfig(REACTIVATED));
 assert.ok(first.pending>=1);
 const committed=db.sql("SELECT id,seq,occurred_at,published_at FROM event_publication ORDER BY seq")[0];
 assert.ok(committed,'the committed row of the lost reply');
 const drained=await ctx.deliverDiscoveryReportFaults(withConfig(REACTIVATED));
 assert.equal(drained.pending,0,'all three ledgers are empty after the retry');
 assert.deepEqual([ledger('events/discovery-report-faults.json'),ledger('events/discovery-report-faults-v2.json'),ledger('events/discovery-report-faults-v3.json')],[0,0,0]);
 for(const n of [2,3,4,9]){assert.equal(has(pubKey(n)),true,'hour '+n+' is new-mode');assert.ok(rowOf(n),'hour '+n+' is indexed');assert.equal(has(legacyKey(n)),false);}
 assert.equal(has(legacyKey(6)),true,'H6 decided after the rollback boundary is legacy');assert.equal(has(pubKey(6)),false);assert.equal(rowOf(6),undefined);
 assert.deepEqual(db.sql("SELECT seq,occurred_at,published_at FROM event_publication WHERE id='"+committed.id+"'")[0],{seq:committed.seq,occurred_at:committed.occurred_at,published_at:committed.published_at},'the row of the lost reply keeps its seq and times');
 assert.equal(rowCount(),4);
}
console.log('ledgers ok');

// ---- 4. Replacement of a notice or a provisional report by the report of the same hour ----
{
 // Notice delivered new-mode, then the report of the same hour replaces its payload and never touches the row.
 reset(OPEN);objects.delete(STATE);
 assert.equal((await close(env,3)).notice,'delivered');
 const notice=rowOf(3);
 assert.equal(objects.get(pubKey(3)).body.kind,'report_failed');
 seedRecord(hourKey(2));
 assert.equal((await close(env,3)).closed,true);
 assert.equal(objects.get(pubKey(3)).body.kind,'hour','the report replaced the notice payload');
 assert.deepEqual(rowOf(3),notice,'the notice time and seq are kept');
 assert.equal(rowCount(),1);
}
{
 // The replacement arrives after the notice payload and before its index row: the report commits the missing row, the tuple is then found delivered.
 reset(OPEN);objects.delete(STATE);
 failInserts=1;
 assert.equal((await close(env,3)).notice,'lost','the notice payload landed, its index insert failed: AIR-798 does not queue a ledger tuple');
 assert.equal(objects.get(pubKey(3)).body.kind,'report_failed');assert.equal(rowOf(3),undefined);
 seedRecord(hourKey(2));
 assert.equal((await close(env,3)).closed,true);
 assert.equal(objects.get(pubKey(3)).body.kind,'hour');
 const indexed=rowOf(3);
 assert.ok(indexed,'the report commits the missing row');
 const drained=await ctx.deliverDiscoveryReportFaults(env);
 assert.equal(drained.pending,0,'the tuple left the ledger after a confirmed put');
 assert.deepEqual(rowOf(3),indexed);assert.equal(rowCount(),1);
 assert.equal(objects.get(pubKey(3)).body.kind,'hour','the drained tuple never overwrites the report');
}
{
 // A replacement that reaches R2 but not D1 is owed until the row is read back (the report stays in the outbox).
 reset(OPEN);objects.delete(STATE);
 assert.equal((await close(env,3)).notice,'delivered');
 const notice=rowOf(3);
 seedRecord(hourKey(2));
 failInserts=0;lostInserts=0;
 db.sql('SELECT 1');
 const realPrepare=db.prepare.bind(db);
 db.prepare=sql=>{const statement=realPrepare(sql);if(/^\s*INSERT\s+INTO\s+event_publication/i.test(sql))return {bind(){return {async run(){throw new Error('d1 down');}};}};return statement;};
 assert.equal((await close(env,3)).closed,true);
 db.prepare=realPrepare;
 assert.equal(record().outbox.length,1,'the report is owed');
 assert.deepEqual(rowOf(3),notice);
 assert.equal((await ctx.deliverDiscoveryOutbox(env)).delivered,1);
 assert.deepEqual(record().outbox,[]);assert.equal(objects.get(pubKey(3)).body.kind,'hour');assert.deepEqual(rowOf(3),notice);
}
{
 // Provisional report: replaced by the report of the hour, never by another provisional or a notice; the first row and time stay.
 reset(OPEN);seedRecord(hourKey(2));
 const provisional={...ctx.discoveryHourEvent({at:hourIso(3),hourKey:hourKey(3),generation:GEN,status:'empty',reason:'queue_empty',report:ctx.newDiscoveryReport(hourIso(2)),queue:{remaining:0,empty:true,incomplete:false}}),provisional:true};
 assert.equal(await ctx.putDiscoveryEvent(env,provisional),'written');
 const first=rowOf(3);
 assert.ok(first);
 assert.equal(await ctx.putDiscoveryEvent(env,{...provisional,remaining:99}),'exists','a provisional never replaces another provisional');
 assert.notEqual(objects.get(pubKey(3)).body.remaining,99);
 assert.equal(await ctx.putDiscoveryEvent(env,noticeOf(3)),'exists','a notice never replaces anything');
 assert.equal(objects.get(pubKey(3)).body.provisional,true);
 assert.equal((await close(env,3)).closed,true);
 assert.equal(objects.get(pubKey(3)).body.provisional,undefined,'the report replaced the provisional payload');
 assert.deepEqual(rowOf(3),first);
 assert.equal(await ctx.putDiscoveryEvent(env,provisional),'exists','a provisional never replaces the report');
 assert.equal(objects.get(pubKey(3)).body.provisional,undefined);
 assert.equal(rowCount(),1);
}
{
 // Any hour event, a provisional report included, may replace the notice of its hour (the accepted D5 replacement rule); the row and its time are kept.
 reset(OPEN);objects.delete(STATE);
 assert.equal((await close(env,3)).notice,'delivered');
 const notice=rowOf(3);
 const provisional={...ctx.discoveryHourEvent({at:hourIso(3),hourKey:hourKey(3),generation:GEN,status:'empty',reason:'queue_empty',report:ctx.newDiscoveryReport(hourIso(2)),queue:{remaining:0,empty:true,incomplete:false}}),provisional:true};
 assert.equal(await ctx.putDiscoveryEvent(env,provisional),'written','a provisional report replaces the notice of its hour');
 assert.equal(objects.get(pubKey(3)).body.provisional,true);assert.deepEqual(rowOf(3),notice);assert.equal(rowCount(),1);
}
console.log('replacement ok');

// ---- 4b. The deployed D1 carrier of the executor record (DiscoveryAuthority d1/open): no R2 executor fallback ----
const d1Record=async()=>(await Authority.readWorkflow(env)).record;
const seedD1Record=async(lastClosed=null)=>{
 const report=ctx.newDiscoveryReport(hourIso(0));report.lastClosedHour=lastClosed;
 const written=await Authority.writeWorkflow(env,{programmeRunId:GEN,report,outbox:[]},null);
 assert.equal(written.saved,true,'the D1 workflow record is seeded through the real authority');
};
for(const fault of ['insert_failure','acknowledgement_failure']){
 // The close writes the record with the frozen report (first D1 write) and delivers it; the acknowledgement is the second D1 write.
 reset(OPEN,{d1:true});await seedD1Record(hourKey(1));
 if(fault==='insert_failure')failInserts=50;
 if(fault==='acknowledgement_failure'){skipWorkflowWrites=1;failWorkflowWrites=1;}
 const result=await close(env,2);
 assert.equal(result.closed,true,fault);
 assert.equal(objects.has(STATE),false,fault+': the executor record never falls back to R2');
 const owed=await d1Record();
 assert.equal(owed.outbox.length,1,fault+': the frozen report is in the D1 record outbox');
 assert.equal(owed.outbox[0].id,idOf(2));
 if(fault==='insert_failure'){assert.equal(rowOf(2),undefined,'no index row yet');assert.equal(has(pubKey(2)),true,'the payload landed, the index insert failed');}
 else assert.ok(rowOf(2),'the index row is confirmed before the acknowledgement is lost');
 failInserts=0;
 const committed=rowOf(2);
 // The interval is closed (rollback decided at H3, until H5): H2 stays new-mode. The reloaded drain clears the D1 outbox.
 const rolledBack=withConfig(CLOSED);
 const drained=await ctx.deliverDiscoveryOutbox(rolledBack);
 assert.equal(drained.pending,0,fault);
 assert.deepEqual((await d1Record()).outbox,[],fault+': the reloaded drain clears the D1 outbox');
 const confirmed=rowOf(2);
 assert.ok(confirmed);
 if(committed)assert.deepEqual(confirmed,committed,fault+': seq, occurred_at and published_at are unchanged');
 assert.equal(has(legacyKey(2)),false);assert.equal(objects.get(pubKey(2)).body.pub,2);
 assert.equal(objects.has(STATE),false,fault+': still no R2 executor record');
 assert.equal(rowCount(),1);
}
Date.now=realNow;delete ctx.DiscoveryAuthority;
{
 // Ledger cleanup compare-and-swap failure after the index row is confirmed: pending is unknown (null), the leftover tuple stays, the next drain clears the same row.
 reset(OPEN);objects.delete(STATE);
 failEventPuts=1000;
 assert.equal((await close(env,2)).notice,'lost');
 failEventPuts=0;
 objects.set('events/discovery-report-faults.json',{etag:++etag,body:{schemaVersion:2,faults:[ctx.encodeDiscoveryReportFault(noticeOf(2))]}});
 failLedgerPuts=50;
 const uncertain=await ctx.deliverDiscoveryReportFaults(env);
 assert.equal(uncertain.pending,null,'a cleanup that cannot be confirmed answers pending null');
 failLedgerPuts=0;
 const confirmed=rowOf(2);
 assert.ok(confirmed,'the row is confirmed');
 assert.equal(objects.get('events/discovery-report-faults.json').body.faults.length,1,'the leftover tuple is still present');
 const next=await ctx.deliverDiscoveryReportFaults(env);
 assert.equal(next.pending,0);
 assert.equal(objects.get('events/discovery-report-faults.json').body.faults.length,0,'the next drain clears the same tuple');
 assert.deepEqual(rowOf(2),confirmed);assert.equal(rowCount(),1);
}
console.log('d1 carrier ok');

// ---- 4c. Pre-FROM hour H0 and replacements across activation, rollback and reactivation ----
{
 // A leftover tuple owed for H0 before activation: the identity is legacy for ever; after activation the dormant drain writes the legacy key with no pub twin.
 reset(undefined);objects.delete(STATE);
 failEventPuts=1000;
 assert.equal((await close(env,0)).notice,'lost');
 failEventPuts=0;
 objects.set('events/discovery-report-faults.json',{etag:++etag,body:{schemaVersion:2,faults:[ctx.encodeDiscoveryReportFault(noticeOf(0))]}});
 assert.equal(objects.get('events/discovery-report-faults.json').body.faults.length,1);
 const drained=await ctx.deliverDiscoveryReportFaults(withConfig(REACTIVATED));
 assert.equal(drained.pending,0);
 assert.equal(has(legacyKey(0)),true);assert.equal(has(pubKey(0)),false);assert.equal(rowOf(0),undefined);assert.equal(rowCount(),0);
}
{
 // A legacy notice of H0 is replaced by the report of H0 after activation: the replacement stays at the legacy key, there is no pub twin and no row.
 reset(undefined);objects.delete(STATE);
 assert.equal((await close(env,0)).notice,'delivered');
 assert.equal(objects.get(legacyKey(0)).body.kind,'report_failed');
 seedRecord(null);
 assert.equal((await close(withConfig(OPEN),0)).closed,true);
 assert.equal(objects.get(legacyKey(0)).body.kind,'hour','the legacy payload was replaced in place');
 assert.equal(has(pubKey(0)),false);assert.equal(rowOf(0),undefined);assert.equal(rowCount(),0);
}
for(const [name,config] of [['rollback',CLOSED],['reactivation',REACTIVATED]]){
 // An in-interval notice (H3) is replaced after the interval is closed or reopened: the payload at the stable key is replaced, the row and its times are kept.
 reset(OPEN);objects.delete(STATE);
 assert.equal((await close(env,3)).notice,'delivered');
 const notice=rowOf(3);
 seedRecord(hourKey(2));
 assert.equal((await close(withConfig(config),3)).closed,true,name);
 assert.equal(objects.get(pubKey(3)).body.kind,'hour',name+': the report replaced the notice payload');
 assert.deepEqual(rowOf(3),notice,name+': the row is untouched');
 assert.equal(has(legacyKey(3)),false,name+': no legacy twin');assert.equal(rowCount(),1);
}
{
 // The report of H6 (decided after the rollback boundary) replaces its legacy notice at the legacy key even though the flag is on again.
 reset(REACTIVATED);objects.delete(STATE);
 assert.equal((await close(env,6)).notice,'delivered');
 assert.equal(objects.get(legacyKey(6)).body.kind,'report_failed');
 seedRecord(hourKey(5));
 assert.equal((await close(env,6)).closed,true);
 assert.equal(objects.get(legacyKey(6)).body.kind,'hour');assert.equal(has(pubKey(6)),false);assert.equal(rowCount(),0);
}
console.log('across intervals ok');

// ---- 4d. Provisional report from the real held projector window ----
function armWindowStub(busy){
 ctx.DiscoveryAuthority={
  ownsKey:()=>false,readAuthority:async()=>({ready:false}),readWorkflow:async()=>({handled:false}),
  writeWorkflow:busy?async()=>{const error=new Error('window');error.code='discovery_window';error.window={expiresAt:Date.now()+1000,state:'held'};throw error;}:async()=>({handled:false,saved:false}),
  routeRead:async()=>({handled:false}),routeWrite:async()=>({handled:false}),readContinuation:async()=>({handled:false}),writeContinuation:async()=>({handled:false}),
  readLease:async()=>({handled:false}),acquireLease:async()=>({lease:null}),renewLease:async()=>({ok:true}),releaseLease:async()=>({handled:false}),
 };
}
const settle=(lastClosed)=>{
 const nowIso=new Date().toISOString();
 const report=ctx.newDiscoveryReport(hourIso(0));report.lastClosedHour=lastClosed;
 objects.set(STATE,{etag:++etag,body:{schemaVersion:1,programmeRunId:GEN,series:0,instanceId:'discovery_'+GEN+'_0',phase:'stopped',reason:'complete',updatedAt:nowIso,waitingUntil:null,recovery:null,report,outbox:[]}});
 objects.set('epg/discovery-status.json',{etag:++etag,body:{schemaVersion:2,stage:'complete',programmeRunId:GEN,hopId:'hop-c',remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0,checked:0,error:null,at:nowIso}});
 objects.set('epg/resolver-continuation.json',{etag:++etag,body:{stage:'complete',reason:null,at:nowIso,hopId:'hop-c',remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:GEN}});
};
const heldOutcome={started:false,reason:'stopped',programmeRunId:GEN};
const closeHeld=(target,n)=>ctx.closeHourlyDiscoveryReport(target,heldOutcome,{scheduled:true,now:Date.parse(hourIso(n))+5*60000,wait:async()=>{}});
{
 // ADR 0239: the window outlasts every try. There is no provisional report: the reportable hour is the truthful notice at the stable key with its row, and nothing else is claimed.
 reset(OPEN);settle(hourKey(2));armWindowStub(true);
 const result=await closeHeld(env,3);
 assert.equal(result.provisional,undefined);assert.equal(result.closed,false);assert.equal(result.notice,'delivered');
 assert.equal(objects.get(pubKey(3)).body.kind,'report_failed');assert.equal(objects.get(pubKey(3)).body.reason,'projector_window');assert.equal(objects.get(pubKey(3)).body.pub,2);
 const first=rowOf(3);assert.ok(first,'the notice is indexed');
 // The interval is closed (rollback); a repeated firing of the same hour finds the same event.
 await closeHeld(withConfig(CLOSED),3);
 assert.deepEqual(rowOf(3),first);assert.equal(rowCount(),1);assert.equal(has(legacyKey(3)),false);
 // The window passes: the report of the same hour replaces the notice payload and keeps the row.
 armWindowStub(false);delete ctx.DiscoveryAuthority;
 assert.equal((await close(withConfig(CLOSED),3)).closed,true);
 assert.equal(objects.get(pubKey(3)).body.kind,'hour','the report replaced the notice payload after the interval closed');assert.equal(objects.get(pubKey(3)).body.provisional,undefined);
 assert.deepEqual(rowOf(3),first);assert.equal(rowCount(),1);
}
{
 // A quiet proven-empty hour (the empty state already published) refused by the held window is the typed notice like any refused close, in either mode (the report of the hour replaces it later).
 reset(OPEN);settle(hourKey(2));
 assert.equal((await close(env,3)).closed,true);
 armWindowStub(true);
 const quiet=await closeHeld(env,4);
 assert.equal(quiet.closed,false);assert.equal(quiet.notice,'delivered');assert.equal(objects.get(pubKey(4)).body.kind,'report_failed');assert.equal(objects.get(pubKey(4)).body.reason,'projector_window');
 delete ctx.DiscoveryAuthority;
}
{
 // The journal refuses the provisional report: it falls to the notice path, nothing is claimed; the recovery delivers under the same stable key, then the report replaces it.
 reset(OPEN);settle(hourKey(2));armWindowStub(true);
 failEventPuts=1000;
 const refused=await closeHeld(env,3);
 assert.equal(refused.provisional,undefined);assert.equal(refused.notice,'lost');
 failEventPuts=0;
 objects.set('events/discovery-report-faults.json',{etag:++etag,body:{schemaVersion:2,faults:[ctx.encodeDiscoveryReportFault(noticeOf(3,{reason:'projector_window',status:null}))]}});
 assert.equal(rowCount(),0);assert.equal(has(pubKey(3)),false);
 delete ctx.DiscoveryAuthority;
 assert.equal((await ctx.deliverDiscoveryReportFaults(withConfig(CLOSED))).pending,0);
 assert.equal(objects.get(pubKey(3)).body.kind,'report_failed');
 const notice=rowOf(3);assert.ok(notice);
 settle(hourKey(2));
 assert.equal((await close(withConfig(CLOSED),3)).closed,true);
 assert.equal(objects.get(pubKey(3)).body.kind,'hour');assert.deepEqual(rowOf(3),notice);assert.equal(rowCount(),1);
}
delete ctx.DiscoveryAuthority;
console.log('window refusal ok');

// ---- 5. batch_v2 prediction: the D1 auxiliary outbox row freezes the mode and the journal key at admission; the delivery is owed until the index row is read back ----
const resetFaults=()=>{failEventPuts=0;lostEventReplies=0;failInserts=0;lostInserts=0;failReadbacks=0;armReadback=false;};
async function predictionWorld(flag){
 resetFaults();
 const w=await flowWorld({films:6,aux:'d1'});
 vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,''),w.ctx);
 w.env.EVENTS_PUBLICATION=flag;
 withFaults(w.env.DB);
 const realPut=w.env.BUCKET.put.bind(w.env.BUCKET);
 w.env.BUCKET.put=async(key,body,options)=>{
  if(failEventPuts>0&&eventKey(key)){failEventPuts--;throw new Error('r2 down');}
  const saved=await realPut(key,body,options);
  if(lostEventReplies>0&&eventKey(key)&&saved!==null){lostEventReplies--;throw new Error('lost reply');}
  return saved;
 };
 const started=await w.reconcileAndStart({manifestSize:2});
 assert.equal(started.start.status,200);
 return {w,runId:started.start.data.runId};
}
const predRow=w=>outboxRows(w)[0];
const predIndex=(w,runId)=>sql(w.file,"SELECT seq,occurred_at,published_at,payload_key FROM event_publication WHERE id='enrichment-"+runId+"'")[0];
const predCount=w=>Number(sql(w.file,'SELECT COUNT(*) AS n FROM event_publication')[0].n);
const predPub=(w,runId)=>w.records.has('events/pub/enrichment-'+runId+'.json');
const predItems=w=>[...w.records.keys()].filter(key=>key.startsWith('events/items/'));
const retry=w=>w.reconcileAndStart({manifestSize:2});
const faults5=['r2_put_failure','insert_failure','lost_put_reply_then_insert_failure','lost_insert_reply','readback_failure','acknowledgement_failure'];
for(const fault of faults5){
 const {w,runId}=await predictionWorld('on');
 let failSettle=false;
 if(fault==='r2_put_failure')failEventPuts=20;
 if(fault==='insert_failure')failInserts=50;
 if(fault==='lost_put_reply_then_insert_failure'){lostEventReplies=1;failInserts=50;}
 if(fault==='lost_insert_reply')lostInserts=1;
 if(fault==='readback_failure')failReadbacks=1;
 if(fault==='acknowledgement_failure'){failSettle=true;w.hooks.write=statements=>{if(failSettle&&statements.some(item=>/UPDATE prediction_event_outbox SET state=/.test(item.text)))throw new Error('D1 unavailable for the acknowledgement');};}
 const done=await w.api('complete',{runId,reason:'external_termination'});
 assert.equal(done.status,200,fault);
 const admitted=predRow(w);
 assert.equal(admitted.event.pub,2,fault+': the outbox row froze pub 2 at admission');
 assert.equal(sql(w.file,"SELECT journal_key AS k FROM prediction_event_outbox WHERE event_key='stop:"+runId+"'")[0].k,'events/pub/enrichment-'+runId+'.json');
 const healedInCall=fault==='lost_insert_reply'||fault==='readback_failure';
 if(healedInCall){assert.equal(admitted.state,'delivered',fault+': the in-call retry finds the object and the row');assert.equal(done.data.eventPending,false);}
 else{assert.equal(admitted.state,'pending',fault+': the durable outbox row stays owed');assert.equal(done.data.eventPending,true);}
 const before=predIndex(w,runId);
 if(fault==='r2_put_failure'){assert.equal(predPub(w,runId),false);assert.equal(before,undefined);}
 if(fault==='insert_failure'||fault==='lost_put_reply_then_insert_failure'){assert.equal(predPub(w,runId),true,fault+': the payload landed');assert.equal(before,undefined);}
 if(fault==='acknowledgement_failure'){assert.ok(before,fault+': the index row is confirmed before the acknowledgement is lost');}
 // The flag is rolled back before the retry: the frozen row still delivers as pub 2.
 w.env.EVENTS_PUBLICATION='off';
 resetFaults();failSettle=false;w.hooks.write=null;
 await retry(w);
 assert.equal(predRow(w).state,'delivered',fault);
 assert.equal(predCount(w),1,fault);
 assert.equal(predItems(w).length,0,fault+': no legacy twin');
 const after=predIndex(w,runId);
 assert.equal(after.payload_key,'events/pub/enrichment-'+runId+'.json');
 if(before)assert.deepEqual(after,before,fault+': seq, occurred_at and published_at are the original ones');
 await retry(w);
 assert.deepEqual(predIndex(w,runId),after,fault+': a further retry changes nothing');
}
{
 // Flag off at admission, with a real delivery failure: the legacy row is owed, then the flag goes on and the retry is still legacy.
 const {w,runId}=await predictionWorld('off');
 failEventPuts=20;
 const done=await w.api('complete',{runId,reason:'external_termination'});
 resetFaults();
 assert.equal(done.data.eventPending,true);
 assert.equal(predRow(w).state,'pending');assert.equal(predRow(w).event.pub,undefined);
 assert.equal(predItems(w).length,0);
 w.env.EVENTS_PUBLICATION='on';
 await retry(w);
 assert.equal(predRow(w).state,'delivered');
 assert.equal(predItems(w).length,1,'delivered legacy');assert.equal(predPub(w,runId),false);assert.equal(predCount(w),0);
}
console.log('batch_v2 ok');
