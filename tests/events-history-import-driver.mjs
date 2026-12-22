import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-795: the dormant production driver (scripts/events-history-import-production.mjs) over the delivered library, offline. A scratch D1 over the real migrations and the
// in-memory R2 stand-in; every command goes through the driver's own argument gates and wiring. No production read or write, no credential is read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isWriteUncertain,latchWriteUncertain,operatorSha256,parseArgs,runEventsHistoryImportProduction} from '../scripts/events-history-import-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {keyOf,legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';
import {installCarrier} from './support/event-carrier.mjs';

const T=minute=>new Date(Date.UTC(2026,10,1,10,minute)).toISOString();
const SHA=operatorSha256();
const GO='https://example.test/owner-go-air795';
const writeArgs=(command,extra=[])=>['--'+command,'--target','iptv','--confirm',command,'--operator-sha256',SHA,'--go',GO,...extra];
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'air795-driver-'));
const run=async(w,argv,{source=w?.source,binding=w?.env}={})=>{
 let printed='';
 const summary=await runEventsHistoryImportProduction({argv,binding,source,out:text=>{printed+=text+'\n';}});
 return {summary,printed};
};
const count=(w,table,where='1=1')=>Number(w.sql(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const driveSweep=async(w,kind,maxRows)=>{
 const outFile=path.join(tmp,kind+'-carry.json');
 let after=null,carryFile=null,summary=null;
 for(let i=0;i<20;i++){
  const extra=['--max-rows',String(maxRows),'--out-file',outFile];
  if(after)extra.push('--after',after);
  if(carryFile)extra.push('--carry-file',carryFile);
  ({summary}=await run(w,writeArgs(kind,extra)));
  if(summary.verdict!=='continue')return summary;
  after=summary.next;carryFile=outFile;
 }
 assert.fail(kind+' sweep did not terminate');
};

// ---- argument gates: a write command cannot be armed by accident, and there is no final/switch command ----
{
 const reason=argv=>{try{parseArgs(argv);return null;}catch(error){return error.reason;}};
 assert.equal(reason(writeArgs('listing',['--kind','final'])),null,'the final kind passes the same pin/GO gates; it EXECUTES only under a closed, drained admission');
 assert.equal(reason(writeArgs('listing',['--kind','other'])),'listing_kind_not_allowed');
 assert.equal(reason(writeArgs('listing',['--kind','baseline'])),null);
 assert.equal(reason(['--listing','--kind','baseline','--target','iptv','--operator-sha256',SHA,'--go',GO]),'confirm_required');
 assert.equal(reason(['--listing','--kind','baseline','--target','iptv','--confirm','listing','--operator-sha256','0'.repeat(64),'--go',GO]),'operator_sha256_mismatch');
 assert.equal(reason(['--listing','--kind','baseline','--target','iptv','--confirm','listing','--operator-sha256',SHA]),'go_required');
 assert.equal(reason(['--listing','--kind','baseline','--target','iptv','--confirm','listing','--operator-sha256',SHA,'--go','http://example.test/go']),'go_required','the GO link is https');
 assert.equal(reason(['--switch-to-d1','--target','iptv']),'usage','no switch command exists');
 assert.equal(reason(writeArgs('read',['--max-rows','0'])),'max_rows_invalid');
 assert.equal(reason(writeArgs('read',['--max-rows','1001'])),'max_rows_invalid','the per-invocation hard cap refuses larger asks');
 assert.equal(reason(writeArgs('read',['--after','programme.json'])),'after_invalid');
 assert.equal(reason(writeArgs('record-conflict',['--key',keyOf('x',T(1)),'--etag','e1','--decision','canonical','--approval-source','https://example.test/d/1'])),'register_alias_required','alias registration is an explicit owner choice, never defaulted');
 assert.equal(reason(writeArgs('record-conflict',['--key',keyOf('x',T(1)),'--etag','e1','--decision','guess','--register-alias','true','--approval-source','https://example.test/d/1'])),'decision_invalid');
 const read=parseArgs(writeArgs('read'));
 assert.equal(read.maxRows,250);assert.equal(read.pageSize,200);assert.equal(read.after,undefined);
 const pins=parseArgs(['--pins']);
 assert.equal(pins.command,'pins');
}

// ---- a wrong-sha write attempt changes nothing ----
{
 const w=world({source:memorySource({pageSize:2})});
 putLegacy(w.source,legacy('e0','epg',T(0),{films:0}));
 await assert.rejects(()=>run(w,['--listing','--kind','baseline','--target','iptv','--confirm','listing','--operator-sha256','f'.repeat(64),'--go',GO]),error=>error.reason==='operator_sha256_mismatch');
 assert.equal(count(w,'event_import_manifest'),0,'nothing was written before the pin check');
 assert.equal(count(w,'event_import_pass'),0);
}

// ---- the online bulk copy through the driver: partial listing, bounded read, owner decision, late object, verification, parity ----
{
 const w=world({source:memorySource({pageSize:2})});
 for(let i=0;i<4;i++)putLegacy(w.source,legacy('e'+i,'epg',T(i),{films:i}));
 const dupOne=putLegacy(w.source,legacy('dup','enrichment',T(10),{details:{n:1}}));
 const dupTwo=putLegacy(w.source,legacy('dup','enrichment',T(11),{details:{n:2}}));
 const broken=keyOf('broken',T(12));
 w.source.objects.put(broken,'{not json');
 putLegacy(w.source,legacy('rm-1','watchlist',T(13),{outcome:'ok',removed:[{id:'lidA',title:'A',year:2000}]}));

 // Partial baseline, then resume the same pass.
 const partial=await run(w,writeArgs('listing',['--kind','baseline','--max-pages','1']));
 assert.equal(partial.summary.pass.state,'listing');assert.equal(partial.summary.pass.complete,false);assert.equal(partial.summary.pass.listed,2);
 const statusMid=await run(w,['--status']);
 assert.equal(statusMid.summary.importSchema,'present');
 assert.deepEqual(statusMid.summary.authority,{mode:'r2',proof:'explicit_r2',generation:0});
 assert.deepEqual(statusMid.summary.manifest,{listed:2});
 const baseline=await run(w,writeArgs('listing',['--kind','baseline']));
 assert.equal(baseline.summary.pass.passId,partial.summary.pass.passId,'the interrupted pass resumes');
 assert.equal(baseline.summary.pass.complete,true);assert.equal(baseline.summary.pass.listed,8);assert.equal(baseline.summary.pass.new,8);

 // Bounded read sweep across invocations, carry file threaded by the operator.
 const readOut=i=>path.join(tmp,'read-'+i+'.json');
 const r1=await run(w,writeArgs('read',['--max-rows','3','--out-file',readOut(1)]));
 assert.equal(r1.summary.verdict,'continue');assert.ok(r1.summary.next,'a bounded read names its continuation');
 assert.equal(r1.summary.exceptions,1,'the unparsable object (second in key order) is an exception row in the first bounded call, never a guess');
 const r2=await run(w,writeArgs('read',['--max-rows','3','--after',r1.summary.next,'--carry-file',readOut(1),'--out-file',readOut(2)]));
 assert.equal(r2.summary.verdict,'continue');
 const r3=await run(w,writeArgs('read',['--max-rows','3','--after',r2.summary.next,'--carry-file',readOut(2),'--out-file',readOut(3)]));
 assert.equal(r3.summary.verdict,'done');
 assert.equal(r3.summary.openExceptions,1,'the read cycle itself reports the still-open exception for routing');
 assert.equal(count(w,'event_import_manifest',"state='held'"),7);
 assert.equal(count(w,'event_import_exception',"code='invalid_json' AND state='open'"),1);

 // Apply reaches the conflict group and stops for the owner; nothing of the group is imported.
 const applied1=await driveSweep(w,'apply',3);
 assert.equal(applied1.verdict,'owner_decision');
 assert.equal(applied1.waiting.length,1);assert.equal(applied1.waiting[0].eventId,'dup');
 assert.deepEqual([...applied1.waiting[0].keys].sort(),[dupOne,dupTwo].sort());
 assert.equal(count(w,'event_record',"id='dup'"),0,'no canonical key is guessed');
 assert.equal(count(w,'event_record',"origin='archive'"),5,'the unambiguous objects are imported online');
 const decisions=await run(w,['--decisions']);
 assert.equal(decisions.summary.conflicts.length,2);
 assert.deepEqual(decisions.summary.conflicts.map(item=>item.etag).sort(),[w.source.objects.etagOf(dupOne),w.source.objects.etagOf(dupTwo)].sort(),'the decision points name the exact etags');
 assert.ok(decisions.summary.conflicts.every(item=>item.eventId==='dup'&&item.differing?.includes('details')),'the differing field names are reported, never a body');
 assert.deepEqual(decisions.summary.conflicts.map(item=>item.keyMs).sort((a,b)=>a-b),[Date.parse(T(10)),Date.parse(T(11))],'the key timestamps are the actual differing facts for the owner');
 assert.ok(decisions.summary.conflicts.every(item=>item.size>0&&/^[0-9a-f]{64}$/.test(item.readDigest)),'size and read digest are reported per candidate key');
 assert.equal(decisions.summary.exceptions.length,1);assert.equal(decisions.summary.exceptions[0].code,'invalid_json');

 // A legacy writer publishes while the import waits: the write is behind every cursor, the next complete pass must find it.
 putLegacy(w.source,legacy('late','epg',T(59),{films:59}));

 // A disposition for another version never applies; the exact-etag decisions do.
 const etagOne=w.source.objects.etagOf(dupOne),etagTwo=w.source.objects.etagOf(dupTwo);
 await assert.rejects(()=>run(w,writeArgs('record-conflict',['--key',dupOne,'--etag','some-other-version','--decision','canonical','--register-alias','true','--approval-source','https://example.test/decision/wrong'])),error=>error.reason==='disposition_unknown_version');
 await run(w,writeArgs('record-conflict',['--key',dupOne,'--etag',etagOne,'--decision','canonical','--register-alias','true','--approval-source','https://example.test/decision/dup-canonical']));
 await run(w,writeArgs('record-conflict',['--key',dupTwo,'--etag',etagTwo,'--decision','evidence','--register-alias','true','--approval-source','https://example.test/decision/dup-evidence']));
 await run(w,writeArgs('record-exception',['--key',broken,'--etag',w.source.objects.etagOf(broken),'--approval-source','https://example.test/decision/broken-evidence']));
 const closed=await run(w,writeArgs('exceptions-apply'));
 assert.equal(closed.summary.resolved,1);

 const applied2=await driveSweep(w,'apply',3);
 assert.equal(applied2.verdict,'done');

 // Verification pass finds the late object; bounded read/apply import it; a second verification is stable.
 const verify1=await run(w,writeArgs('listing',['--kind','verification']));
 assert.equal(verify1.summary.pass.new,1,'the object written behind the cursor is found by the next complete pass');
 assert.equal(verify1.summary.pass.changed,0);assert.equal(verify1.summary.pass.absent,0);
 assert.equal((await driveSweep(w,'read',3)).verdict,'done');
 assert.equal((await driveSweep(w,'apply',3)).verdict,'done');
 assert.equal(count(w,'event_record',"id='late' AND origin='archive'"),1);
 const verify2=await run(w,writeArgs('listing',['--kind','verification']));
 assert.deepEqual([verify2.summary.pass.new,verify2.summary.pass.changed,verify2.summary.pass.absent],[0,0,0],'a pass that finds nothing is the only stability evidence');

 // Legacy removal-link: a matching candidate blocks, an empty queue settles. No index, no DDL (proven by the library tests).
 const queueFile=path.join(tmp,'queue-match.json'),queueEmpty=path.join(tmp,'queue-empty.json');
 fs.writeFileSync(queueFile,JSON.stringify({schemaVersion:2,films:{lidA:{legacy:true,state:'rated',rating:4,refs:[]},lidZ:{legacy:true,state:'rated',rating:3,refs:[]}}}));
 fs.writeFileSync(queueEmpty,JSON.stringify({schemaVersion:2,films:{}}));
 const linkOut=path.join(tmp,'legacy-link-match.json'),linkEmptyOut=path.join(tmp,'legacy-link-empty.json');
 const linkMatch=await run(w,['--legacy-link','--queue-file',queueFile,'--out-file',linkOut]);
 assert.deepEqual([linkMatch.summary.candidates,linkMatch.summary.match,linkMatch.summary.settled],[2,1,false]);
 const linkEmpty=await run(w,['--legacy-link','--queue-file',queueEmpty,'--out-file',linkEmptyOut]);
 assert.equal(linkEmpty.summary.settled,true);

 // Parity over every manifest object, then readiness: ready is progress evidence; accepted stays false without AIR-720's final pass.
 const parityOut=path.join(tmp,'parity.json');
 const parity=await run(w,['--parity','--out-file',parityOut]);
 assert.equal(parity.summary.ok,true,JSON.stringify(parity.summary));
 assert.equal(parity.summary.checked,9);assert.equal(parity.summary.order.matches,true);
 const blocked=await run(w,['--readiness','--legacy-link-file',linkOut,'--parity-file',parityOut]);
 assert.equal(blocked.summary.ready,false);assert.equal(blocked.summary.blockers.legacyLinkOpen,1);
 const ready=await run(w,['--readiness','--legacy-link-file',linkEmptyOut,'--parity-file',parityOut]);
 assert.equal(ready.summary.ready,true,JSON.stringify(ready.summary));
 assert.equal(ready.summary.accepted,false,'online readiness is not final acceptance: no final pass was run');
 assert.equal(ready.summary.acceptance.finalPassMissing,true);
 const final=await run(w,['--status']);
 assert.deepEqual(final.summary.manifest,{imported:7,alias:1,evidence:1});
 assert.deepEqual(final.summary.openExceptions,{});
 assert.equal(final.summary.latestCompletePass.kind,'verification');
 assert.equal(final.summary.latestAttemptedPass.passId,final.summary.latestCompletePass.passId);
 assert.equal(final.summary.latestAttemptedPass.cursorPresent,false);
 assert.equal(count(w,'event_legacy_key'),8,'seven canonical keys plus the one registered alias');
}

// ---- measure: aggregates only, over the injected source, no D1 required ----
{
 const source=memorySource({pageSize:2});
 putLegacy(source,legacy('secret-measure-1','epg',T(1),{films:1}));
 putLegacy(source,legacy('secret-measure-2','watchlist',T(2),{outcome:'ok',added:[{id:'secret-film',title:'Secret',year:2000}]}));
 source.objects.put(keyOf('secret-broken',T(3)),'{broken');
 const {summary,printed}=await run(null,['--measure'],{source,binding:null});
 assert.equal(summary.objects,3);assert.equal(summary.mapped,2);assert.deepEqual(summary.exceptions,{invalid_json:1});
 for(const secret of ['secret-measure','secret-film','events/items','secret-broken'])assert.ok(!printed.includes(secret),'measure output is aggregates only: '+secret);
}

// ---- exception-only corpus: apply says done, openExceptions routes to the same decisions path ----
{
 const w=world({source:memorySource({pageSize:2})});
 putLegacy(w.source,legacy('only-good','epg',T(1),{films:1}));
 const broken=keyOf('only-broken',T(2));
 w.source.objects.put(broken,'{broken');
 await run(w,writeArgs('listing',['--kind','baseline']));
 assert.equal((await driveSweep(w,'read',2)).verdict,'done');
 const applied=await run(w,writeArgs('apply',['--max-rows','10']));
 assert.equal(applied.summary.verdict,'done','no held row and no conflict waiter remain');
 assert.equal(applied.summary.openExceptions,1,'done does not mean decided: the non-conflict exception is still open');
 assert.equal(applied.summary.imported,1);
 const decisions=await run(w,['--decisions']);
 assert.equal(decisions.summary.conflicts.length,0);
 assert.equal(decisions.summary.exceptions.length,1);assert.equal(decisions.summary.exceptions[0].code,'invalid_json');
 await run(w,writeArgs('record-exception',['--key',broken,'--etag',w.source.objects.etagOf(broken),'--approval-source','https://example.test/decision/only-broken']));
 assert.equal((await run(w,writeArgs('exceptions-apply'))).summary.resolved,1);
 assert.equal((await driveSweep(w,'apply',2)).verdict,'done');
 assert.deepEqual((await run(w,['--status'])).summary.openExceptions,{});
 const parity=await run(w,['--parity']);
 assert.equal(parity.summary.ok,true,JSON.stringify(parity.summary));assert.equal(parity.summary.checked,2);
}

// ---- uncertain write latch (unit): proven statement rejection does not latch, write_uncertain does, and then nothing dispatches ----
{
 assert.equal(isWriteUncertain(Object.assign(new Error('x'),{kind:'write_uncertain'})),true);
 assert.equal(isWriteUncertain(Object.assign(new Error('x'),{kind:'statement'})),false);
 assert.equal(isWriteUncertain(new Error('plain')),false);
 let calls=0;
 const rejected={async executeRendered(){calls++;throw Object.assign(new Error('proven rejection'),{kind:'statement'});},async run(){calls++;},async executeSql(){calls++;},async transaction(fn){calls++;return fn();}};
 const latchedRejected=latchWriteUncertain(rejected);
 await assert.rejects(()=>latchedRejected.executeRendered([]),/proven rejection/);
 assert.equal(latchedRejected.writeUncertainLatched(),false,'a proven statement rejection never latches: its batch is known not to have committed');
 await assert.rejects(()=>latchedRejected.executeRendered([]),/proven rejection/);
 assert.equal(calls,2,'the next write was still dispatched after a proven rejection');
 let uncertainCalls=0;
 const uncertain={async executeRendered(){uncertainCalls++;throw Object.assign(new Error('lost'),{kind:'write_uncertain'});},async run(){uncertainCalls++;},async executeSql(){uncertainCalls++;},async transaction(){uncertainCalls++;}};
 const latchedUncertain=latchWriteUncertain(uncertain);
 await assert.rejects(()=>latchedUncertain.executeRendered([]),error=>error.kind==='write_uncertain');
 assert.equal(latchedUncertain.writeUncertainLatched(),true);
 await assert.rejects(()=>latchedUncertain.executeRendered([]),error=>error.reason==='write_uncertain');
 await assert.rejects(()=>latchedUncertain.run('INSERT INTO t VALUES (1)'),error=>error.reason==='write_uncertain');
 assert.equal(uncertainCalls,1,'zero write dispatches after the uncertain outcome');
}

// ---- production composition over a fake D1 REST transport: a lost listing-page response commits, then stops ----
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
{
 const w=world({source:memorySource({pageSize:2})});
 for(let i=0;i<5;i++)putLegacy(w.source,legacy('u'+i,'epg',T(i),{films:i}));
 const mock=restFetch(w.file,{loseBatchAt:2});
 await assert.rejects(
  ()=>runEventsHistoryImportProduction({argv:writeArgs('listing',['--kind','baseline']),env:REST_ENV,fetchImpl:mock.fetchImpl,source:w.source,binding:null,out:()=>{}}),
  error=>error.reason==='write_uncertain'&&error.details?.writeState==='unknown'&&error.details?.writes===null);
 const writes=writeBatchesOf(mock.calls);
 assert.equal(writes.length,2,'pass insert + first page batch dispatched; the library abandon write and everything after it were latched off');
 assert.ok(!mock.calls.some(call=>String(call.body).includes("state='abandoned'")),'no abandon batch was dispatched');
 assert.equal(count(w,'event_import_manifest',"state='listed'"),2,'the lost-response page had in fact committed');
 // Read-only reconciliation in a fresh invocation identifies the interrupted pass and its committed progress.
 const mock2=restFetch(w.file);
 let printed='';
 const summary=await runEventsHistoryImportProduction({argv:['--status'],env:REST_ENV,fetchImpl:mock2.fetchImpl,source:w.source,binding:null,out:text=>{printed+=text;}});
 assert.equal(summary.latestCompletePass,null);
 assert.equal(summary.latestAttemptedPass.state,'listing');
 assert.equal(summary.latestAttemptedPass.listed,2);
 assert.equal(summary.latestAttemptedPass.cursorPresent,true);
 assert.deepEqual(summary.manifest,{listed:2});
 assert.equal(writeBatchesOf(mock2.calls).length,0,'status dispatched no write');
 assert.ok(!printed.includes('SECRET-TOKEN-VALUE'));
}
{
 // A local --out-file failure after a committed operation keeps the actual writeState.
 const w=world({source:memorySource({pageSize:2})});
 putLegacy(w.source,legacy('o1','epg',T(1),{films:1}));
 const mock=restFetch(w.file);
 await assert.rejects(
  ()=>runEventsHistoryImportProduction({argv:writeArgs('listing',['--kind','baseline','--out-file','/nonexistent-air795-dir/out.json']),env:REST_ENV,fetchImpl:mock.fetchImpl,source:w.source,binding:null,out:()=>{}}),
  error=>error.details?.writeState==='committed'&&error.details?.writes===true);
 assert.equal(count(w,'event_import_pass',"state='complete'"),1,'the listing really committed before the local file failure');
}

// ---- the final fenced pass runs only under a closed, drained admission (H-3) ----
{
 const fs2=fs;
 const CARRIER=fs2.readFileSync(new URL('../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
 const w=world({source:memorySource({pageSize:2})});
 putLegacy(w.source,legacy('f0','epg',T(0),{films:0}));
 const refused=async()=>{try{await run(w,writeArgs('listing',['--kind','final']));return null;}catch(error){return error.reason;}};
 assert.equal(await refused(),'final_pass_requires_drained_admission','carrier absent: refused before any write');
 assert.equal(count(w,'event_import_pass'),0);
 const installed=installCarrier(w.file);assert.equal(installed.status,0,installed.stderr);
 assert.equal(await refused(),'final_pass_requires_drained_admission','admission open: refused');
 w.sql("UPDATE event_write_admission SET closed=1,changed_at='2026-12-12T10:00:00.000Z',reason='c2' WHERE id=1");
 w.sql("INSERT INTO event_write_inflight (token,writer,registered_at) VALUES ('t1','discovery','2026-12-12T09:59:00.000Z')");
 assert.equal(await refused(),'final_pass_requires_drained_admission','closed but an unresolved registration: refused');
 assert.equal(count(w,'event_import_pass'),0,'nothing was written by any refusal');
 w.sql("DELETE FROM event_write_inflight");
 const ok=await run(w,writeArgs('listing',['--kind','final']));
 assert.equal(ok.summary.kind,'final');assert.equal(count(w,'event_import_pass',"kind='final'"),1);
}

// ---- dormancy: the Worker never reaches this driver, and it contains no switch writer ----
{
 const driver=fs.readFileSync('scripts/events-history-import-production.mjs','utf8');
 assert.ok(!driver.includes("UPDATE event_authority"),'the driver never writes the authority marker');
 assert.ok(!driver.includes("kind:'final'")&&!driver.includes('kind:"final"'),'no final-pass spelling is offered to the library');
 for(const file of ['build.mjs','src/worker.js']){
  assert.ok(!fs.readFileSync(file,'utf8').includes('events-history-import-production'),file+' does not bundle the driver');
 }
}
fs.rmSync(tmp,{recursive:true,force:true});
console.log('events history import driver ok');
