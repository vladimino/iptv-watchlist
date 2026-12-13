// AIR-720 P4: the guarded write-admission commands of the switch operator (close, abort-open, resume-open), offline, over the real admission carrier and the real library through the operator's own composition.
// Raw UPDATEs of the admission row are not the way a window runs; every transition here goes through the pinned, gated, read-back command. No credential is real, no production request is made.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as Import from '../src/event-history-import.js';
import {operatorSha256,parseArgs,runEventsAuthoritySwitchProduction,PINNED_FILES} from '../scripts/events-authority-switch-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {world} from './event-history-import-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';

const GO='https://example.test/owner-go-air720-admission';
const SHA=operatorSha256();
const CARRIER=fs.readFileSync(new URL('../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
const T1='2026-12-13T10:00:00.000Z',T2='2026-12-13T10:05:00.000Z',T3='2026-12-13T10:10:00.000Z';
const install=w=>{const r=sqliteSync(['-bail',w.file],{input:CARRIER,encoding:'utf8',maxBuffer:1<<24});assert.equal(r.status,0,r.stderr);};
const admission=w=>w.sql('SELECT closed,changed_at,reason FROM event_write_admission WHERE id=1')[0];
const marker=w=>w.sql('SELECT mode,generation FROM event_authority WHERE id=1')[0];
const args=(action,extra=[])=>['--admission-'+action,'--target','iptv','--confirm','admission-'+action,'--operator-sha256',SHA,'--go',GO,'--reason','c2-window',...extra];
const run=(w,action,at,db=w.env)=>runEventsAuthoritySwitchProduction({argv:args(action),binding:db,now:()=>at,out:()=>{}});
const refuses=async(promise,code)=>{await assert.rejects(()=>promise,error=>{assert.equal(error.reason??error.code,code);return true;});};
const reason=argv=>{try{parseArgs(argv);return null;}catch(error){return error.reason;}};

// ---- argument gates: the same pin, confirm, GO and target gates as every write; a reason is required; a read takes none of them ----
assert.equal(reason(['--admission-close','--target','iptv','--confirm','admission-close','--operator-sha256',SHA,'--go',GO]),'reason_required');
assert.equal(reason(['--admission-close','--target','iptv','--confirm','switch','--operator-sha256',SHA,'--go',GO,'--reason','x']),'confirm_required');
assert.equal(reason(['--admission-close','--target','iptv','--confirm','admission-close','--operator-sha256','0'.repeat(64),'--go',GO,'--reason','x']),'operator_sha256_mismatch');
assert.equal(reason(['--admission-close','--target','iptv','--confirm','admission-close','--operator-sha256',SHA,'--go','http://x/y','--reason','x']),'go_required');
assert.equal(reason(['--status','--reason','x']),'usage','a reason belongs to the admission commands only');
assert.equal(reason(args('close')),null);
assert.ok(PINNED_FILES.every(file=>fs.existsSync(new URL('../'+file,import.meta.url))),'every pinned file exists on this checkout, so --pins stays executable');

// ---- no carrier: refused, nothing written ----
{
 const w=world();
 await refuses(run(w,'close',T1),'event_admission_not_installed');
}

// ---- close -> read-back (state, changed_at, reason, unresolved count) ; a second close is a stale state, never silently accepted ----
{
 const w=world();install(w);
 const closed=await run(w,'close',T1);
 assert.deepEqual({applied:closed.applied,lostReply:closed.lostReply,closed:closed.closed,changedAt:closed.changedAt,reason:closed.reason,unresolved:closed.unresolved,drained:closed.drained},{applied:true,lostReply:false,closed:true,changedAt:T1,reason:'c2-window',unresolved:0,drained:true});
 assert.deepEqual(admission(w),{closed:1,changed_at:T1,reason:'c2-window'});
 await refuses(run(w,'close',T2),'event_admission_state_mismatch');
 assert.deepEqual(admission(w),{closed:1,changed_at:T1,reason:'c2-window'},'a stale close writes nothing');
 // an unresolved legacy registration is reported by the read-back and keeps the drain open
 w.sql("INSERT INTO event_write_inflight (token,writer,registered_at) VALUES ('t1','journal','2026-12-13T09:59:00.000Z')");
 await refuses(run(w,'close',T2),'event_admission_state_mismatch');
 const reopened=await run(w,'abort-open',T2);
 assert.equal(reopened.closed,false);assert.equal(reopened.unresolved,1,'the unresolved registration count is part of the read-back');assert.equal(reopened.drained,false);
 assert.deepEqual(marker(w),{mode:'r2',generation:0},'abort-open before the switch leaves the marker alone');
}

// ---- marker binding: resume-open is refused before the switch, abort-open and close are refused after it ----
{
 const w=world();install(w);
 await run(w,'close',T1);
 await refuses(run(w,'resume-open',T2),'event_admission_marker_mismatch');
 assert.equal(admission(w).closed,1,'resume-open before the switch changed nothing');
 switchEventsToD1(w.file);
 await refuses(run(w,'abort-open',T2),'event_admission_marker_mismatch');
 await refuses(run(w,'close',T2),'event_admission_marker_mismatch');
 assert.equal(admission(w).closed,1,'a pre-switch action after the switch changed nothing');
 const resumed=await run(w,'resume-open',T3);
 assert.deepEqual({closed:resumed.closed,changedAt:resumed.changedAt,applied:resumed.applied},{closed:false,changedAt:T3,applied:true});
 assert.deepEqual(marker(w),{mode:'d1',generation:1});
 await refuses(run(w,'resume-open',T3),'event_admission_state_mismatch');
}

// ---- the atomic fence: the marker moves between the pre-read and the batch (a switch lands first) -> the batch refuses and writes nothing ----
{
 const w=world();install(w);
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{switchEventsToD1(w.file);return target.batch(list);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(Import.setWriteAdmission({DB:db},{action:'close',reason:'c2-window',changedAt:T1}),'event_admission_refused');
 assert.equal(admission(w).closed,0,'a refused batch writes nothing');
}

// ---- a lost reply is recognised by the read-back and reported, never re-run; an unrelated failure is unavailable ----
{
 const w=world();install(w);
 const lose=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{await target.batch(list);throw new TypeError('network down');};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 const lost=await Import.setWriteAdmission({DB:lose},{action:'close',reason:'c2-window',changedAt:T1});
 assert.deepEqual({applied:lost.applied,lostReply:lost.lostReply,closed:lost.closed,changedAt:lost.changedAt},{applied:true,lostReply:true,closed:true,changedAt:T1});
 // the batch did not commit and the reply is lost as well: unavailable, state unchanged
 const w2=world();install(w2);
 const down=new Proxy(w2.env.DB,{get(target,key){
  if(key==='batch')return async()=>{throw new TypeError('network down');};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(Import.setWriteAdmission({DB:down},{action:'close',reason:'c2-window',changedAt:T1}),'event_admission_unavailable');
 assert.equal(admission(w2).closed,0);
}

// ---- input validation of the library ----
{
 const w=world();install(w);
 await refuses(Import.setWriteAdmission(w.env,{action:'toggle',reason:'x',changedAt:T1}),'event_admission_invalid_action');
 await refuses(Import.setWriteAdmission(w.env,{action:'close',reason:'',changedAt:T1}),'event_admission_invalid_reason');
 await refuses(Import.setWriteAdmission(w.env,{action:'close',reason:'x'.repeat(65),changedAt:T1}),'event_admission_invalid_reason');
 await refuses(Import.setWriteAdmission(w.env,{action:'close',reason:'ok',changedAt:'2026-12-13'}),'event_admission_invalid_time');
}
console.log('events admission operator ok');
