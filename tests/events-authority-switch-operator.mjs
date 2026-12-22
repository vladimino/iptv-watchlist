import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 H-4: the dormant switch operator (scripts/events-authority-switch-production.mjs) over the REAL import driver's readiness result, the real admission carrier and the real library, through the production
// composition (strict D1 REST binding over a scratch sqlite stand-in). No credential is real, no production request is made.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runEventsHistoryImportProduction,operatorSha256 as importSha} from '../scripts/events-history-import-production.mjs';
import {operatorSha256,parseArgs,runEventsAuthoritySwitchProduction,pinReport} from '../scripts/events-authority-switch-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {legacy,memorySource,putLegacy,world as importWorld} from './event-history-import-lib.mjs';
// AIR-800: 0087 drops event_publication. This C2 operator still seeds that table for H-0 seq continuity.
const world=(opts={})=>importWorld({schema:86,...opts});
import {installCarrier} from './support/event-carrier.mjs';

const T=minute=>new Date(Date.UTC(2026,10,1,10,minute)).toISOString();
const GO='https://example.test/owner-go-air720-switch';
const CARRIER=fs.readFileSync(new URL('../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'air720-switch-'));
const SHA=operatorSha256();
const switchArgs=(file,at='2026-12-12T10:30:00.000Z')=>['--switch','--target','iptv','--confirm','switch','--operator-sha256',SHA,'--go',GO,'--readiness-file',file,'--expect-changed-at',at,'--expect-reason','c2'];
const importWrite=(command,extra=[])=>['--'+command,'--target','iptv','--confirm',command,'--operator-sha256',importSha(),'--go',GO,...extra];
const REST_ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE'};
function restFetch(file,{loseBatchAt=null}={}){
 const calls=[];let writeBatches=0;
 const lite=(input,json)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
 const answer=(body,code=200)=>({ok:code>=200&&code<300,status:code,json:async()=>body});
 const fetchImpl=async(url,init)=>{
  calls.push({url:String(url),method:init.method,body:init.body});
  if(init.method==='GET')return answer({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
  const body=JSON.parse(init.body);
  if(body.batch){
   const allSelect=body.batch.every(item=>/^\s*select\b/i.test(item.sql));
   if(allSelect){
    const results=[];
    for(const item of body.batch){
     const result=lite(item.sql,true);
     if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
     const out=String(result.stdout).trim();
     results.push({success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}});
    }
    return answer({success:true,result:results});
   }
   writeBatches++;
   const result=lite('BEGIN;\n'+body.batch.map(item=>item.sql).join('\n')+'\nCOMMIT;');
   if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
   if(writeBatches===loseBatchAt)throw new TypeError('network down');
   return answer({success:true,result:body.batch.map(()=>({success:true,results:[],meta:{rows_written:1}}))});
  }
  const result=lite(String(body.sql),true);
  if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
  const out=String(result.stdout).trim();
  return answer({success:true,result:[{success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}}]});
 };
 return {fetchImpl,calls};
}
const writeBatchesOf=calls=>calls.filter(call=>call.body&&JSON.parse(call.body).batch&&!JSON.parse(call.body).batch.every(item=>/^\s*select\b/i.test(item.sql)));

const marker=w=>w.sql('SELECT mode,generation FROM event_authority WHERE id=1')[0];
const reason=argv=>{try{parseArgs(argv);return null;}catch(error){return error.reason;}};
// ---- argument gates ----
assert.equal(reason(['--switch','--target','iptv']),'confirm_required');
assert.equal(reason(['--switch','--target','iptv','--confirm','switch','--operator-sha256','0'.repeat(64),'--go',GO,'--readiness-file','x']),'operator_sha256_mismatch');
assert.equal(reason(['--switch','--target','iptv','--confirm','switch','--operator-sha256',SHA,'--go','http://x/y','--readiness-file','x']),'go_required');
assert.equal(reason(['--switch','--target','iptv','--confirm','switch','--operator-sha256',SHA,'--go',GO]),'readiness_file_required');
assert.equal(reason(['--switch','--target','iptv','--confirm','switch','--operator-sha256',SHA,'--go',GO,'--readiness-file','x']),'expected_fence_revision_required');
assert.equal(reason(['--status','--go',GO]),'usage','a read command takes no write gate');
assert.equal(reason(['--pins']),null);
assert.ok(pinReport().files.some(item=>item.file==='scripts/events-authority-switch-production.mjs'));

// ---- the complete operator path: driver passes -> parity -> readiness file -> the ONE switch ----
const w=world({source:memorySource({pageSize:2})});
for(let i=0;i<3;i++)putLegacy(w.source,legacy('e'+i,'epg',T(i),{films:i}));
const drive=async(argv,extra={})=>{let printed='';const summary=await runEventsHistoryImportProduction({argv,binding:w.env,source:w.source,out:text=>{printed+=text;},...extra});return summary;};
for(const kind of ['baseline','verification'])await drive(importWrite('listing',['--kind',kind]));
const carry=path.join(tmp,'carry.json');
for(const command of ['read','apply'])await drive(importWrite(command,['--max-rows','100','--out-file',carry]));
// H-0: the carrier is installed; H-2: admission CLOSED and drained; H-3: the real, pinned, gated final pass through the import driver (never a direct-library shortcut), then its sweeps.
const installed=installCarrier(w.file);assert.equal(installed.status,0,installed.stderr);
await assert.rejects(()=>drive(importWrite('listing',['--kind','final'])),error=>error.reason==='final_pass_requires_drained_admission','admission still open: the final pass is refused');
w.sql("UPDATE event_write_admission SET closed=1,changed_at='2026-12-12T10:30:00.000Z',reason='c2' WHERE id=1");
await drive(importWrite('listing',['--kind','final']));
for(const command of ['read','apply'])await drive(importWrite(command,['--max-rows','100','--out-file',carry]));
const paritySummary=await drive(['--parity','--out-file',path.join(tmp,'parity.json')]);
assert.equal(paritySummary.ok,true,JSON.stringify(paritySummary));
fs.writeFileSync(path.join(tmp,'link.json'),JSON.stringify({detail:{match:0}}));
await drive(['--readiness','--legacy-link-file',path.join(tmp,'link.json'),'--parity-file',path.join(tmp,'parity.json'),'--out-file',path.join(tmp,'readiness.json')]);
const readinessFile=path.join(tmp,'readiness.json');
const accepted=JSON.parse(fs.readFileSync(readinessFile,'utf8')).detail;
assert.equal(accepted.accepted,true,JSON.stringify(accepted.blockers)+JSON.stringify(accepted.acceptance));
assert.ok(accepted.acceptedCounts);

// admission reopened after the final pass: the operator refuses and nothing moves
w.sql("UPDATE event_write_admission SET closed=0,changed_at='2026-12-12T10:40:00.000Z',reason='open' WHERE id=1");
const mock=restFetch(w.file);
const sw=()=>runEventsAuthoritySwitchProduction({argv:switchArgs(readinessFile),env:REST_ENV,fetchImpl:mock.fetchImpl,now:()=>'2026-12-12T11:00:00.000Z',out:()=>{}});
await assert.rejects(sw,error=>error.reason==='event_switch_admission_open');
assert.deepEqual(marker(w),{mode:'r2',generation:0});
assert.equal(writeBatchesOf(mock.calls).length,0,'a refusal before the batch dispatched no write');
// a not-accepted readiness file is refused before any request
const bad=path.join(tmp,'bad.json');fs.writeFileSync(bad,JSON.stringify({detail:{...accepted,accepted:false}}));
await assert.rejects(()=>runEventsAuthoritySwitchProduction({argv:switchArgs(bad),env:REST_ENV,fetchImpl:mock.fetchImpl,out:()=>{}}),error=>error.reason==='event_switch_not_accepted');
// close admission, then the ONE switch through the production transport
// a reclose is a NEW closure revision: the readiness taken under the 10:30 closure cannot switch under it, even with the new revision supplied
w.sql("UPDATE event_write_admission SET closed=1,changed_at='2026-12-12T10:50:00.000Z',reason='c2' WHERE id=1");
await assert.rejects(sw,error=>error.reason==='event_switch_fence_mismatch'&&error.details?.attempt?.action==='switch'&&error.details.attempt.switchedAt==='2026-12-12T11:00:00.000Z'&&error.details.attempt.fence.changedAt==='2026-12-12T10:30:00.000Z','the acceptance belongs to the old closure revision, and the attempted switch identity travels with the stop');
assert.deepEqual(marker(w),{mode:'r2',generation:0});
assert.equal(writeBatchesOf(mock.calls).length,0);
// a genuinely NEW final pass, parity and readiness are taken under the new closure (the carrier's own revision is never restored: setWriteAdmission only advances it)
await drive(importWrite('listing',['--kind','final']));
for(const command of ['read','apply'])await drive(importWrite(command,['--max-rows','100','--out-file',carry]));
const parity2=await drive(['--parity','--out-file',path.join(tmp,'parity2.json')]);
assert.equal(parity2.ok,true,JSON.stringify(parity2));
await drive(['--readiness','--legacy-link-file',path.join(tmp,'link.json'),'--parity-file',path.join(tmp,'parity2.json'),'--out-file',path.join(tmp,'readiness2.json')]);
const readinessFile2=path.join(tmp,'readiness2.json');
const accepted2=JSON.parse(fs.readFileSync(readinessFile2,'utf8')).detail;
assert.equal(accepted2.accepted,true,JSON.stringify(accepted2.blockers)+JSON.stringify(accepted2.acceptance));
assert.equal(accepted2.closure.changedAt,'2026-12-12T10:50:00.000Z');assert.equal(accepted2.closure.reason,'c2');
const sw2=()=>runEventsAuthoritySwitchProduction({argv:switchArgs(readinessFile2,'2026-12-12T10:50:00.000Z'),env:REST_ENV,fetchImpl:mock.fetchImpl,now:()=>'2026-12-12T11:00:00.000Z',out:()=>{}});
const status=await runEventsAuthoritySwitchProduction({argv:['--status'],env:REST_ENV,fetchImpl:mock.fetchImpl,out:()=>{}});
assert.equal(status.mode,'r2');assert.equal(status.admission.closed,true);
const briefQueries=mock.calls.filter(c=>c.body&&/query$/.test(String(c.url))).length;
const brief=await runEventsAuthoritySwitchProduction({argv:['--status-brief'],env:REST_ENV,fetchImpl:mock.fetchImpl,out:()=>{}});
assert.equal(brief.command,'status-brief');assert.equal(brief.admissionState.mode,'r2');assert.equal(brief.admissionState.closed,true);assert.equal(brief.admissionState.switchedAt,null);
assert.equal(mock.calls.filter(c=>c.body&&/query$/.test(String(c.url))).length-briefQueries,1,'the transition readback is ONE D1 query, not the full --status');
assert.equal(reason(['--status-brief','--go',GO]),'usage','a read command takes no write gate');
// ---- the Started window on the PRODUCTION REST composition (review of a7a84afa): the operator binding exposes only prepare(sql).bind(...), so every reader must bind before first()
w.sql("UPDATE started_authority SET mode='d1',generation=1,writes='open' WHERE id=1");
const queriesOf=list=>list.filter(c=>c.body&&(/query$/.test(String(c.url)))).length;
const q0=mock.calls.length;
let active=0,depth=0;
const depthFetch=async(url,init)=>{if(active===0)depth++;active++;try{return await mock.fetchImpl(url,init);}finally{active--;}};
const full=await runEventsAuthoritySwitchProduction({argv:['--status'],env:REST_ENV,fetchImpl:depthFetch,out:()=>{}});
assert.equal(depth,10,'the sequential depth of a full --status stays 10: the owed-census D1 reads run in parallel with the five original statements');
const statusRequests=mock.calls.length-q0;
assert.equal(full.started.state,'read','Started authority is readable through the operator binding (a missing .bind() made it unknown)');
assert.equal(full.started.writes,'open');
assert.equal(statusRequests,16,'a full --status is 16 D1 REST requests without R2 credentials (the previous 14 plus discovery_authority and prediction_domain_authority); R2 carriers stay unknown, never zero');
assert.equal(full.owed.complete,false);assert.equal(full.owed.zero,false);
assert.equal(full.owed.carriers.poster_outbox.state,'unknown');assert.equal(full.owed.carriers.poster_outbox.count,null);
assert.equal(full.owed.carriers.taste_owed.state,'unknown');assert.equal(full.owed.carriers.discovery_ledgers.state,'unknown');
assert.equal(full.owed.carriers.discovery_outbox.state,'unknown','installed Discovery that is not d1/open is unknown, never the R2 fallback');
w.sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
w.sql("UPDATE discovery_workflow SET payload_json='{\"outbox\":[]}' WHERE id=1");
// Production-like Taste path: prediction d1, a current profile that expects an Event, Events still r2. An empty bucket with no profile never reads Taste.
const tasteHash='0'.repeat(64);
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const profileBody={version:3,updatedAt:'2026-12-10T12:00:00.000Z',profileHash:tasteHash,tasteProfileEventExpected:true,publicationMode:2};
const profileSha=createHash('sha256').update(JSON.stringify(canonical(profileBody))).digest('hex');
w.sql("UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
w.sql(`INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256) VALUES (3,'${tasteHash}',1,'2026-12-10T12:00:00.000Z','enrichment/profile/versions/3.json','${profileSha}')`);
const tasteKeys=[];
const tasteGet=async key=>{tasteKeys.push(key);if(key!=='enrichment/profile/versions/3.json')return null;return {etag:'e',json:async()=>structuredClone(profileBody),text:async()=>JSON.stringify(profileBody)};};
const combined=()=>{
 let d1Active=0,d1Depth=0,active=0,depth=0;
 const wrap=(fn,d1)=>async(...args)=>{if(d1&&d1Active===0)d1Depth++;if(d1)d1Active++;if(active===0)depth++;active++;try{return await fn(...args);}finally{if(d1)d1Active--;active--;}};
 return {fetch:fn=>wrap(fn,true),get:fn=>wrap(fn,false),get d1Depth(){return d1Depth;},get depth(){return depth;}};
};
const completeDepth=combined();
const tasteBucket={get:completeDepth.get(tasteGet)};
const qComplete=mock.calls.length;
const completeStatus=await runEventsAuthoritySwitchProduction({argv:['--status'],env:REST_ENV,fetchImpl:completeDepth.fetch(mock.fetchImpl),bucket:tasteBucket,out:()=>{}});
assert.equal(completeStatus.owed.complete,true,JSON.stringify(completeStatus.owed.carriers));assert.equal(completeStatus.owed.zero,false);
assert.equal(completeStatus.owed.carriers.taste_owed.state,'counted');assert.equal(completeStatus.owed.carriers.taste_owed.count,1);
assert.equal(mock.calls.length-qComplete,23,'a complete --status that reads Taste is 23 D1 REST requests (identity, marker, seq, admission, Started, owed-census D1, prediction profile and the second Events authority read)');
assert.equal(completeDepth.d1Depth,16,'the Taste Event lookup reads Events authority after the profile, so a complete --status has D1 sequential depth 16');
assert.equal(completeDepth.depth,20,'combined D1+R2 sequential depth of a complete --status is 20: ledger v2, ledger v3, the taste version body and the taste Event key are R2-only waves');
assert.equal(tasteKeys.length,6,'the complete census GETs the three Discovery ledgers, the Poster checkpoint, the taste version body and the taste Event key');
assert.ok(tasteKeys.includes('events/pub/taste-profile-3.json'),'publicationMode 2 looks up the taste Event at events/pub/taste-profile-<version>.json');
const h0=mock.calls.length;const holdDepth=combined();
const held=await runEventsAuthoritySwitchProduction({argv:['--started-hold','--expect-generation','1','--target','iptv','--confirm','started-hold','--operator-sha256',SHA,'--go',GO],env:REST_ENV,fetchImpl:holdDepth.fetch(mock.fetchImpl),bucket:{get:holdDepth.get(tasteGet)},out:()=>{}});
assert.equal(mock.calls.length-h0,18,'--started-hold that reads Taste is 18 D1 REST requests');
assert.equal(holdDepth.d1Depth,11,'--started-hold that reads Taste has D1 sequential depth 11');
assert.equal(holdDepth.depth,15,'--started-hold that reads Taste has combined D1+R2 sequential depth 15');
assert.equal(held.owed.carriers.taste_owed.state,'counted');assert.equal(held.owed.carriers.taste_owed.count,1);
assert.equal(held.applied,true);assert.equal(w.sql('SELECT writes FROM started_authority WHERE id=1')[0].writes,'held');
const r0=mock.calls.length;
const released=await runEventsAuthoritySwitchProduction({argv:['--started-release','--expect-generation','1','--target','iptv','--confirm','started-release','--operator-sha256',SHA,'--go',GO],env:REST_ENV,fetchImpl:mock.fetchImpl,bucket:{get:tasteGet},out:()=>{}});
assert.equal(released.applied,true);assert.equal(w.sql('SELECT writes FROM started_authority WHERE id=1')[0].writes,'open');
const batchesBefore=writeBatchesOf(mock.calls).length;
const done=await sw2();
assert.deepEqual({switched:done.switched,lostReply:done.lostReply},{switched:true,lostReply:false});
assert.deepEqual(marker(w),{mode:'d1',generation:1});
assert.equal(writeBatchesOf(mock.calls).length-batchesBefore,1,'exactly one write batch');
const qAfter=mock.calls.length;tasteKeys.length=0;const afterDepth=combined();
const afterSwitch=await runEventsAuthoritySwitchProduction({argv:['--status'],env:REST_ENV,fetchImpl:afterDepth.fetch(mock.fetchImpl),bucket:{get:afterDepth.get(tasteGet)},out:()=>{}});
assert.equal(afterSwitch.route,'d1');assert.equal(afterSwitch.owed.carriers.taste_owed.state,'counted');
assert.equal(mock.calls.length-qAfter,24,'after the switch the Taste Event lookup is a D1 event_record read, so --status is 24 D1 REST requests');
assert.equal(afterDepth.d1Depth,17,'after the switch the Taste Event lookup adds one D1 read, so --status has D1 sequential depth 17');
assert.equal(afterDepth.depth,20,'after the switch combined D1+R2 sequential depth stays 20: the Taste Event wave is D1 instead of R2');
assert.equal(tasteKeys.length,5,'after the switch the taste Event is read from D1, so the census GETs five R2 objects');
{
 const v=world();installCarrier(v.file);
 v.sql("UPDATE started_authority SET mode='d1',generation=1,writes='open' WHERE id=1");
 v.sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 v.sql("UPDATE discovery_workflow SET payload_json='{\"outbox\":[]}' WHERE id=1");
 v.sql("UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 const pub1={...profileBody,publicationMode:1};
 const pub1Sha=createHash('sha256').update(JSON.stringify(canonical(pub1))).digest('hex');
 v.sql(`INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256) VALUES (3,'${tasteHash}',1,'2026-12-10T12:00:00.000Z','enrichment/profile/versions/3.json','${pub1Sha}')`);
 const m=restFetch(v.file);const pub1Depth=combined();const pub1Keys=[];
 const pub1Get=async key=>{pub1Keys.push(key);if(key!=='enrichment/profile/versions/3.json')return null;return {etag:'e',json:async()=>structuredClone(pub1),text:async()=>JSON.stringify(pub1)};};
 const pub1Status=await runEventsAuthoritySwitchProduction({argv:['--status'],env:REST_ENV,fetchImpl:pub1Depth.fetch(m.fetchImpl),bucket:{get:pub1Depth.get(pub1Get)},out:()=>{}});
 assert.equal(pub1Status.owed.carriers.taste_owed.state,'counted');
 assert.equal(m.calls.length,23,'publicationMode other than 2 keeps the same 23 D1 REST requests');
 assert.equal(pub1Depth.depth,21,'publicationMode other than 2 adds one sequential Event GET, so combined depth is 21');
 assert.equal(pub1Keys.length,7,'publicationMode other than 2 GETs both the items key and the pub key');
}
await assert.rejects(sw2,error=>error.reason==='event_switch_marker_not_r2','a re-run is refused');
assert.equal(writeBatchesOf(mock.calls).length-batchesBefore,1);

// ---- a lost reply is read back, never re-run ----
{
 const v=world({source:memorySource({pageSize:2})});
 putLegacy(v.source,legacy('x0','epg',T(0),{films:0}));
 const driveV=argv=>runEventsHistoryImportProduction({argv,binding:v.env,source:v.source,out:()=>{}});
 for(const kind of ['baseline','verification'])await driveV(importWrite('listing',['--kind',kind]));
 await driveV(importWrite('read',['--max-rows','100']));await driveV(importWrite('apply',['--max-rows','100']));
 sqliteSync(['-bail',v.file],{input:CARRIER,encoding:'utf8',maxBuffer:1<<24});
 v.sql("UPDATE event_write_admission SET closed=1,changed_at='2026-12-12T10:30:00.000Z',reason='c2' WHERE id=1");
 await driveV(importWrite('listing',['--kind','final']));await driveV(importWrite('read',['--max-rows','100']));await driveV(importWrite('apply',['--max-rows','100']));
 await runEventsHistoryImportProduction({argv:['--parity','--out-file',path.join(tmp,'vp.json')],binding:v.env,source:v.source,out:()=>{}});
 await runEventsHistoryImportProduction({argv:['--readiness','--legacy-link-file',path.join(tmp,'link.json'),'--parity-file',path.join(tmp,'vp.json'),'--out-file',path.join(tmp,'vr.json')],binding:v.env,out:()=>{}});
 const lost=restFetch(v.file,{loseBatchAt:1});
 const out=await runEventsAuthoritySwitchProduction({argv:switchArgs(path.join(tmp,'vr.json'),'2026-12-12T10:30:00.000Z'),env:REST_ENV,fetchImpl:lost.fetchImpl,now:()=>'2026-12-12T11:00:00.000Z',out:()=>{}}).catch(error=>error);
 assert.deepEqual(marker(v),{mode:'d1',generation:1},'the switch committed before the reply was lost');
 assert.equal(writeBatchesOf(lost.calls).length,1,'no write retry after the lost reply');
 assert.ok(out&&(out.lostReply===true||out.reason),'the operator reports the lost reply or stops with a reason');
}

// ---- H-0 report and the optional seed through the operator ----
{
 const v=world({source:memorySource({pageSize:2})});
 const m=restFetch(v.file);
 sqliteSync(['-bail',v.file],{input:CARRIER,encoding:'utf8',maxBuffer:1<<24});
 v.sql("INSERT INTO event_publication (seq,id,type,occurred_at,published_at,payload_key) VALUES (60,'p60','epg','2026-12-01T10:00:00.000Z','2026-12-01T10:00:00.000Z','events/pub/p60.json')");
 const status=await runEventsAuthoritySwitchProduction({argv:['--status'],env:REST_ENV,fetchImpl:m.fetchImpl,out:()=>{}});
 assert.deepEqual(status.seq,{served:60,counter:0,behind:true},'H-0 reports the served high-water and the counter');
 const seedArgs=target=>['--seed-seq','--seq-target',String(target),'--target','iptv','--confirm','seed-seq','--operator-sha256',SHA,'--go',GO];
 assert.equal(reason(['--seed-seq','--target','iptv','--confirm','seed-seq','--operator-sha256',SHA,'--go',GO]),'seq_target_invalid');
 await assert.rejects(()=>runEventsAuthoritySwitchProduction({argv:seedArgs(59),env:REST_ENV,fetchImpl:m.fetchImpl,out:()=>{}}),error=>error.reason==='event_seed_invalid_target');
 assert.equal(writeBatchesOf(m.calls).length,0,'a refused target dispatched no write');
 const seeded=await runEventsAuthoritySwitchProduction({argv:seedArgs(60),env:REST_ENV,fetchImpl:m.fetchImpl,out:()=>{}});
 assert.equal(seeded.seeded,true);assert.equal(writeBatchesOf(m.calls).length,1,'one guarded batch');
 const after=await runEventsAuthoritySwitchProduction({argv:['--status'],env:REST_ENV,fetchImpl:m.fetchImpl,out:()=>{}});
 assert.equal(after.seq.behind,false);
}
// ---- dormancy ----
{
 const text=fs.readFileSync('scripts/events-authority-switch-production.mjs','utf8');
 assert.ok(!text.includes('UPDATE event_authority'),'the SQL of the switch lives only in the library');
 for(const file of ['build.mjs','src/worker.js'])assert.ok(!fs.readFileSync(file,'utf8').includes('events-authority-switch-production'),file+' does not bundle the operator');
}
fs.rmSync(tmp,{recursive:true,force:true});
console.log('events authority switch operator ok');
