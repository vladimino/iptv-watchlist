import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 P4: the guarded write-admission commands of the switch operator (close, abort-open, resume-open), offline, over the real admission carrier and the real library through the operator's own composition.
// Raw UPDATEs of the admission row are not the way a window runs; every transition here goes through the pinned, gated, read-back command. No credential is real, no production request is made.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as Import from '../src/event-history-import.js';
import {operatorSha256,parseArgs,runEventsAuthoritySwitchProduction,stopReport,PINNED_FILES} from '../scripts/events-authority-switch-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {world as importWorld} from './event-history-import-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {installCarrier} from './support/event-carrier.mjs';
// AIR-800: 0087 drops event_publication. This C2 operator still names that table in H-0 seq continuity; SQLite prepare fails after the DROP. Sibling C2 tests stay on the v86 predecessor.
const world=(opts={})=>importWorld({schema:86,...opts});

const GO='https://example.test/owner-go-air720-admission';
const SHA=operatorSha256();
const CARRIER=fs.readFileSync(new URL('../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
const T1='2026-12-13T10:00:00.000Z',T2='2026-12-13T10:05:00.000Z',T3='2026-12-13T10:10:00.000Z';
const install=w=>{const r=installCarrier(w.file);assert.equal(r.status,0,r.stderr);};
const admission=w=>w.sql('SELECT closed,changed_at,reason FROM event_write_admission WHERE id=1')[0];
const marker=w=>w.sql('SELECT mode,generation FROM event_authority WHERE id=1')[0];
// every command carries the PRECEDING revision of the admission row (changed_at and reason, `none` for a null reason) the caller was approved against; by default it is the row's current revision
const revision=w=>{const row=admission(w);return ['--expect-changed-at',row.changed_at,'--expect-reason',row.reason===null?'none':row.reason];};
const args=(action,expected,extra=[])=>['--admission-'+action,'--target','iptv','--confirm','admission-'+action,'--operator-sha256',SHA,'--go',GO,'--reason','c2-window',...expected,...extra];
const run=(w,action,at,{db=w.env,expected=revision(w)}={})=>runEventsAuthoritySwitchProduction({argv:args(action,expected),binding:db,now:()=>at,out:()=>{}});
const EXP0={expectChangedAt:'1970-01-01T00:00:00.000Z',expectReason:'initial'};
const REV0=['--expect-changed-at','1970-01-01T00:00:00.000Z','--expect-reason','initial'];
const refuses=async(promise,code)=>{await assert.rejects(()=>promise,error=>{assert.equal(error.reason??error.code,code);return true;});};
const reason=argv=>{try{parseArgs(argv);return null;}catch(error){return error.reason;}};

// ---- argument gates: the same pin, confirm, GO and target gates as every write; a reason is required; a read takes none of them ----
assert.equal(reason(['--admission-close','--target','iptv','--confirm','admission-close','--operator-sha256',SHA,'--go',GO,...REV0]),'reason_required');
assert.equal(reason(['--admission-close','--target','iptv','--confirm','switch','--operator-sha256',SHA,'--go',GO,'--reason','x',...REV0]),'confirm_required');
assert.equal(reason(['--admission-close','--target','iptv','--confirm','admission-close','--operator-sha256','0'.repeat(64),'--go',GO,'--reason','x',...REV0]),'operator_sha256_mismatch');
assert.equal(reason(['--admission-close','--target','iptv','--confirm','admission-close','--operator-sha256',SHA,'--go','http://x/y','--reason','x',...REV0]),'go_required');
assert.equal(reason(['--status','--reason','x']),'usage','a reason belongs to the admission commands only');
assert.equal(reason(args('close',REV0)),null);
assert.equal(reason(args('close',[])),'expected_admission_revision_required','the preceding revision is required');
assert.equal(reason(args('close',['--expect-changed-at','x','--expect-reason','initial'])),'expected_admission_revision_required');
assert.equal(reason(['--status',...REV0]),'usage','the expected revision belongs to the admission commands only');
assert.ok(PINNED_FILES.includes('migrations/0082_event_write_admission.sql')&&!PINNED_FILES.includes('migrations/staged/event-write-admission.sql'),'the operator pins the numbered carrier, whose statements are the staged carrier byte for byte (tests/d1-migration-window-v81.mjs)');
assert.ok(PINNED_FILES.every(file=>fs.existsSync(new URL('../'+file,import.meta.url))),'every pinned file exists on this checkout, so --pins stays executable');

// ---- no carrier: refused, nothing written ----
{
 const w=world({schema:81});
 await refuses(run(w,'close',T1,{expected:REV0}),'event_admission_not_installed');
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
 await refuses(run(w,'resume-open','2026-12-13T10:15:00.000Z'),'event_admission_state_mismatch');
}

// ---- the atomic fence: the marker moves between the pre-read and the batch (a switch lands first) -> the batch refuses and writes nothing ----
{
 const w=world();install(w);
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{switchEventsToD1(w.file);return target.batch(list);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(Import.setWriteAdmission({DB:db},{action:'close',reason:'c2-window',changedAt:T1,...EXP0}),'event_admission_refused');
 assert.equal(admission(w).closed,0,'a refused batch writes nothing');
}

// ---- a lost reply is recognised by the read-back and reported, never re-run; an unrelated failure is unavailable ----
{
 const w=world();install(w);
 const lose=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{await target.batch(list);throw new TypeError('network down');};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 const lost=await Import.setWriteAdmission({DB:lose},{action:'close',reason:'c2-window',changedAt:T1,...EXP0});
 assert.deepEqual({applied:lost.applied,lostReply:lost.lostReply,closed:lost.closed,changedAt:lost.changedAt},{applied:true,lostReply:true,closed:true,changedAt:T1});
 // the batch did not commit and the reply is lost as well: unavailable, state unchanged
 const w2=world();install(w2);
 const down=new Proxy(w2.env.DB,{get(target,key){
  if(key==='batch')return async()=>{throw new TypeError('network down');};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(Import.setWriteAdmission({DB:down},{action:'close',reason:'c2-window',changedAt:T1,...EXP0}),'event_admission_unavailable');
 assert.equal(admission(w2).closed,0);
}

// ---- input validation of the library ----
{
 const w=world();install(w);
 await refuses(Import.setWriteAdmission(w.env,{action:'toggle',reason:'x',changedAt:T1,...EXP0}),'event_admission_invalid_action');
 await refuses(Import.setWriteAdmission(w.env,{action:'close',reason:'',changedAt:T1,...EXP0}),'event_admission_invalid_reason');
 await refuses(Import.setWriteAdmission(w.env,{action:'close',reason:'x'.repeat(65),changedAt:T1,...EXP0}),'event_admission_invalid_reason');
 await refuses(Import.setWriteAdmission(w.env,{action:'close',reason:'ok',changedAt:'2026-12-13',...EXP0}),'event_admission_invalid_time');
}

// ---- P1.2: the operation is fenced to the exact PRECEDING revision, not only the boolean ----
{
 const w=world();install(w);
 await run(w,'close',T1);                    // window A closes
 const revA=revision(w);                     // the revision window A's approval named (closed, T1, c2-window)
 await run(w,'abort-open',T2);               // window A aborts
 await run(w,'close',T3);                    // another window closes with a LATER revision; same boolean as revA
 assert.equal(admission(w).changed_at,T3);
 // a delayed abort carrying window A's revision must not release the later closure
 await refuses(run(w,'abort-open','2026-12-13T10:20:00.000Z',{expected:revA}),'event_admission_state_mismatch');
 assert.deepEqual(admission(w),{closed:1,changed_at:T3,reason:'c2-window'},'a stale caller writes nothing');
 // ABA between the pre-read and the batch: the other window cycles open -> close with the same mode, generation and boolean
 const cycle=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{
   w.sql("UPDATE event_write_admission SET closed=0,changed_at='2026-12-13T10:21:00.000Z',reason='other-window' WHERE id=1");
   w.sql("UPDATE event_write_admission SET closed=1,changed_at='2026-12-13T10:22:00.000Z',reason='other-window' WHERE id=1");
   return target.batch(list);
  };
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(run(w,'abort-open','2026-12-13T10:30:00.000Z',{db:{DB:cycle}}),'event_admission_refused');
 assert.deepEqual(admission(w),{closed:1,changed_at:'2026-12-13T10:22:00.000Z',reason:'other-window'},'the ABA cycle is not released by the stale operation');
 // a legitimate abort/resume with the current revision succeeds
 const ok=await run(w,'abort-open','2026-12-13T10:40:00.000Z');
 assert.deepEqual({closed:ok.closed,changedAt:ok.changedAt,applied:ok.applied},{closed:false,changedAt:'2026-12-13T10:40:00.000Z',applied:true});
 // the new timestamp must advance past the preceding one
 await refuses(run(w,'close','2026-12-13T10:40:00.000Z'),'event_admission_invalid_time');
 await refuses(run(w,'close','2026-12-13T09:00:00.000Z'),'event_admission_invalid_time');
 // a null preceding reason is addressed as `none`, a wrong expectation is stale
 w.sql("UPDATE event_write_admission SET reason=NULL WHERE id=1");
 await refuses(run(w,'close','2026-12-13T10:50:00.000Z',{expected:['--expect-changed-at','2026-12-13T10:40:00.000Z','--expect-reason','c2-window']}),'event_admission_state_mismatch');
 const nulled=await run(w,'close','2026-12-13T10:50:00.000Z',{expected:['--expect-changed-at','2026-12-13T10:40:00.000Z','--expect-reason','none']});
 assert.equal(nulled.closed,true);
 // `none` is the null token and cannot be a real reason
 await refuses(Import.setWriteAdmission(w.env,{action:'abort-open',reason:'none',changedAt:'2026-12-13T11:00:00.000Z',expectChangedAt:'2026-12-13T10:50:00.000Z',expectReason:'c2-window'}),'event_admission_invalid_reason');
}

// ---- P1.1: recovery and status prove the admission state from ONE strict snapshot ----
{
 const status=async(w,db=w.env)=>{let out=null;await runEventsAuthoritySwitchProduction({argv:['--status'],binding:db,now:()=>T1,out:text=>{out=text;}});return out;};
 // absent carrier: status keeps the legitimate not-installed answer
 const bare=world();
 const absent=await runEventsAuthoritySwitchProduction({argv:['--status'],binding:bare.env,now:()=>T1,out:()=>{}}).catch(error=>error);
 assert.ok(absent);
 const w=world();install(w);
 const lines=[];
 await runEventsAuthoritySwitchProduction({argv:['--status'],binding:w.env,now:()=>T1,out:text=>lines.push(text)});
 const shown=JSON.stringify(lines);
 assert.match(shown,/admissionState/);assert.match(shown,/1970-01-01T00:00:00.000Z/);assert.match(shown,/initial/);
 const snap=await Import.readAdmissionState(w.env);
 assert.deepEqual(snap,{mode:'r2',generation:0,switchedAt:null,closed:false,changedAt:'1970-01-01T00:00:00.000Z',reason:'initial',unresolved:0,drained:false});
 // the snapshot is ONE statement: marker, row and count are read together
 const seen=[];
 const spy=new Proxy(w.env.DB,{get(target,key){
  if(key==='prepare')return sql=>{seen.push(sql);return target.prepare(sql);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await Import.readAdmissionState({DB:spy});
 assert.equal(seen.length,1,'one SELECT, no mixed observations');
 // malformed / missing values are typed refusals, never open or zero
 w.sql("UPDATE event_write_admission SET changed_at='not-a-time' WHERE id=1");
 await refuses(Import.readAdmissionState(w.env),'event_admission_readback_invalid');
 w.sql("UPDATE event_write_admission SET changed_at='1970-01-01T00:00:00.000Z' WHERE id=1");
 w.sql("DROP TRIGGER event_write_admission_keep");w.sql("DELETE FROM event_write_admission");
 await refuses(Import.readAdmissionState(w.env),'event_admission_readback_invalid');
}

// ---- lost reply + unavailable readback is typed unconfirmed and reconciled later; a moved marker is not "applied" ----
{
 const w=world();install(w);
 let broken=false;
 const blind=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{await target.batch(list);broken=true;throw new TypeError('network down');};
  if(key==='prepare')return sql=>{if(broken&&/event_write_inflight/.test(sql))throw new TypeError('readback down');return target.prepare(sql);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(run(w,'close',T1,{db:{DB:blind}}),'event_admission_unavailable');
 assert.equal(admission(w).closed,1,'the write committed; the caller is told it is unconfirmed, nothing is replayed');
 broken=false;
 const later=await Import.readAdmissionState(w.env);
 assert.deepEqual({closed:later.closed,changedAt:later.changedAt,reason:later.reason},{closed:true,changedAt:T1,reason:'c2-window'},'a later status reconciles the unconfirmed outcome');
 // the marker moved after the write: the transition evidence no longer matches, so it is not reported as applied
 const w2=world();install(w2);
 const moved=new Proxy(w2.env.DB,{get(target,key){
  if(key==='batch')return async list=>{await target.batch(list);switchEventsToD1(w2.file);throw new TypeError('network down');};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(run(w2,'close',T1,{db:{DB:moved}}),'event_admission_unavailable');
}
// ---- P1.1a: an uncertain CLI result carries the exact attempted transition, so a later --status can be compared with it ----
{
 const w=world();install(w);
 let broken=false;
 const blind=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{await target.batch(list);broken=true;throw new TypeError('network down');};
  if(key==='prepare')return sql=>{if(broken&&/event_write_inflight/.test(sql))throw new TypeError('readback down');return target.prepare(sql);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 // the timestamp is produced by the invocation's own clock, NOT injected by the test
 const stop=await runEventsAuthoritySwitchProduction({argv:args('close',revision(w)),binding:{DB:blind},out:()=>{}}).then(()=>null,error=>error);
 assert.ok(stop,'the uncertain outcome stops the invocation');
 const report=stopReport(stop);
 assert.equal(report.reason,'event_admission_unavailable');
 assert.deepEqual(Object.keys(report.attempt).sort(),['action','changedAt','expectChangedAt','expectReason','reason']);
 assert.equal(report.attempt.action,'close');assert.equal(report.attempt.reason,'c2-window');
 assert.equal(report.attempt.expectChangedAt,'1970-01-01T00:00:00.000Z');assert.equal(report.attempt.expectReason,'initial');
 assert.ok(!JSON.stringify(report).match(/token|secret|SELECT|INSERT|UPDATE/i),'sanitized: no credential and no SQL');
 // later status: the strict snapshot equals the attempt exactly, so this invocation committed
 broken=false;
 const lines=[];
 await runEventsAuthoritySwitchProduction({argv:['--status'],binding:w.env,out:text=>lines.push(text)});
 const shown=JSON.parse(lines.join('')).admissionState;
 assert.equal(shown.changedAt,report.attempt.changedAt);assert.equal(shown.reason,report.attempt.reason);assert.equal(shown.closed,true);
 // a NEWER unrelated closure is never equated with the attempt
 w.sql("UPDATE event_write_admission SET closed=1,changed_at='2999-01-01T00:00:00.000Z',reason='other-window' WHERE id=1");
 const lines2=[];
 await runEventsAuthoritySwitchProduction({argv:['--status'],binding:w.env,out:text=>lines2.push(text)});
 const later=JSON.parse(lines2.join('')).admissionState;
 assert.notEqual(later.changedAt,report.attempt.changedAt);assert.notEqual(later.reason,report.attempt.reason);
 // a stale refusal before dispatch also reports the attempt and writes nothing
 const w2=world();install(w2);
 const stale=await runEventsAuthoritySwitchProduction({argv:args('abort-open',revision(w2)),binding:w2.env,out:()=>{}}).then(()=>null,error=>error);
 assert.equal(stopReport(stale).reason,'event_admission_state_mismatch');assert.equal(stopReport(stale).attempt.action,'abort-open');
 assert.deepEqual(admission(w2),{closed:0,changed_at:'1970-01-01T00:00:00.000Z',reason:'initial'});
}
// ---- the stop formatter keeps `writes` three-valued: unknown stays null, committed is true, no write is false ----
{
 const {OperatorStop}=await import('../scripts/published-epg-production.mjs');
 const ImportCli=await import('../scripts/events-history-import-production.mjs');
 for(const report of [stopReport,ImportCli.stopReport]){
  const unknown=report(new OperatorStop('event_admission_unavailable',3,{writeState:'unknown',writes:null}));
  assert.equal(unknown.writeState,'unknown');assert.strictEqual(unknown.writes,null,'an unknown outcome is never reported as writes:false');
  const committed=report(new OperatorStop('x',3,{writeState:'committed',writes:true}));
  assert.equal(committed.writeState,'committed');assert.strictEqual(committed.writes,true);
  const none=report(new OperatorStop('x',3));
  assert.equal(none.writeState,'none');assert.strictEqual(none.writes,false);
 }
 // the composition that produces those details: an unknown tracked write reaches the formatter as null
 const w=world();install(w);
 const lose=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async()=>{throw new TypeError('network down');};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 const stop=await runEventsAuthoritySwitchProduction({argv:args('close',revision(w)),binding:{DB:lose},out:()=>{}}).then(()=>null,error=>error);
 assert.equal(stopReport(stop).writes,false,'an injected binding bypasses the production write tracker: no write was recorded');
}
console.log('events admission operator ok');
