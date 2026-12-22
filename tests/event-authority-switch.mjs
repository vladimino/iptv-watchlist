import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 review P1.3a (H-4): the marker switch is ONE guarded batch. Its commit-time condition binds the switch to a CLOSED write admission, ZERO unresolved legacy registrations, the accepted latest complete `final`
// pass (still the latest, nothing newer), no open exception or unread object, and the manifest and archive counts the parity was computed against; the UPDATE must change exactly one row; a lost reply is read back,
// never re-run. Offline scratch sqlite only: nothing here applies a migration or touches production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Import from '../src/event-history-import.js';
import * as Authority from '../src/event-authority.js';
import {installCarrier} from './support/event-carrier.mjs';

const CARRIER=fs.readFileSync(new URL('../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
const AT='2026-12-12T10:00:00.000Z';
const FENCE={changedAt:AT,reason:'c2'};
const world=({closed=true,pass=true}={})=>{
 // AIR-800: 0087 drops event_publication. C2 seq-continuity fixtures still seed that table, so this protocol suite stays on the v86 predecessor.
 const file=migrated(86);
 const r=installCarrier(file);assert.equal(r.status,0,r.stderr);
 if(closed)sql(file,`UPDATE event_write_admission SET closed=1,changed_at='${AT}',reason='c2' WHERE id=1`);
 if(pass)sql(file,`INSERT INTO event_import_pass (kind,state,tool_version,pages,listed,new_count,changed_count,unchanged_count,absent_count,started_at,completed_at) VALUES ('final','complete','${Import.CLOSURE_STAMP}${AT}',1,0,0,0,0,0,'${AT}','${AT}')`);
 return {file,env:{DB:d1Standin(file)}};
};
const marker=file=>sql(file,'SELECT mode,generation FROM event_authority WHERE id=1')[0];
const accepted=async env=>{const readiness=await Import.switchReadiness(env,{legacyLink:{match:0},parity:{ok:true,pass:1,checked:0,order:{feed:0}}});assert.equal(readiness.accepted,true,JSON.stringify(readiness.blockers)+JSON.stringify(readiness.acceptance));return readiness;};
const refuses=async(promise,code)=>{try{await promise;}catch(error){assert.equal(error.code,code,String(error.code)+' '+String(error.detail));return;}assert.fail('expected '+code);};

// 1. the accepted, drained, closed window switches exactly once; a re-run is refused and changes nothing
{
 const w=world();
 const readiness=await accepted(w.env);
 const out=await Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE});
 assert.deepEqual(out,{switched:true,lostReply:false});
 assert.deepEqual(marker(w.file),{mode:'d1',generation:1});
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE}),'event_switch_marker_not_r2');
}
// 2. refusals before any write: not accepted, admission open, wrong time
{
 const w=world();
 await refuses(Import.switchAuthority(w.env,{readiness:{accepted:false},switchedAt:AT,fence:FENCE}),'event_switch_not_accepted');
 const readiness=await accepted(w.env);
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:'bad'}),'event_switch_invalid_time');
 sql(w.file,`UPDATE event_write_admission SET closed=0,changed_at='${AT}',reason='open' WHERE id=1`);
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE}),'event_switch_admission_open');
 assert.deepEqual(marker(w.file),{mode:'r2',generation:0});
}
// 3. COMMIT-TIME binding: a state that moves AFTER the preconditions were read aborts the whole batch and leaves the marker `r2`
const raced=async(mutate,expectCode='event_switch_refused')=>{
 const w=world();
 const readiness=await accepted(w.env);
 let moved=false;
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{if(!moved){moved=true;mutate(w.file);}return target.batch(list);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(Import.switchAuthority({DB:db},{readiness,switchedAt:AT,fence:FENCE}),expectCode);
 assert.deepEqual(marker(w.file),{mode:'r2',generation:0},'the marker stays r2');
};
await raced(file=>sql(file,"INSERT INTO event_write_inflight (token,writer,registered_at) VALUES ('t1','journal','"+AT+"')"));           // an unresolved legacy write appeared
await raced(file=>sql(file,`UPDATE event_write_admission SET closed=0,changed_at='${AT}',reason='open' WHERE id=1`));                    // admission was reopened
await raced(file=>sql(file,`INSERT INTO event_import_pass (kind,state,tool_version,started_at) VALUES ('final','listing','t','${AT}')`)); // a newer attempt exists
await raced(file=>sql(file,`INSERT INTO event_import_pass (kind,state,tool_version,pages,listed,new_count,changed_count,unchanged_count,absent_count,started_at,completed_at) VALUES ('verification','complete','t',1,0,1,0,0,0,'${AT}','${AT}')`)); // a newer complete pass
// 3b. the baseline is the ACCEPTED state carried by the readiness, never a fresh sample: a change AFTER readiness (an importer, disposition or cleanup operator that ran in between) refuses the switch
for(const [name,mutate] of [
 ['a manifest exception row',file=>{sql(file,`INSERT INTO event_import_manifest (legacy_key,event_id,etag,size,first_pass,last_pass,state) VALUES ('events/items/0000000000001-a.json','a','e',1,1,1,'exception')`);}],
 ['a manifest evidence row',file=>{sql(file,`INSERT INTO event_import_manifest (legacy_key,event_id,etag,size,first_pass,last_pass,state) VALUES ('events/items/0000000000002-b.json','b','e',1,1,1,'evidence')`);}],
]){
 const w=world();
 const readiness=await accepted(w.env);
 mutate(w.file);
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE}),'event_switch_refused');
 assert.deepEqual(marker(w.file),{mode:'r2',generation:0},name+': the marker stays r2');
}
{
 // the accepted counts must be those of the parity itself: a parity computed over other counts is not acceptance
 const w=world();
 const moved=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{ok:true,pass:1,checked:5,order:{feed:0}}});
 assert.equal(moved.accepted,false);assert.equal(moved.acceptance.parityCountsMoved,true);
 const missing=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{ok:true,pass:1}});
 assert.equal(missing.accepted,false);assert.equal(missing.acceptance.parityCountsMissing,true);
 await refuses(Import.switchAuthority(w.env,{readiness:{...missing,accepted:true},switchedAt:AT,fence:FENCE}),'event_switch_not_accepted');
}
// 3c. live seq continuity: the D1 live counter must already be at or above the highest seq the legacy publication index served (an open tab's watermark), else the switch refuses and nothing moves
{
 const w=world();
 const readiness=await accepted(w.env);
 sql(w.file,"INSERT INTO event_publication (seq,id,type,occurred_at,published_at,payload_key) VALUES (60,'p60','epg','2026-12-01T10:00:00.000Z','2026-12-01T10:00:00.000Z','events/pub/p60.json')");
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE}),'event_switch_seq_behind');
 assert.deepEqual(marker(w.file),{mode:'r2',generation:0});
 // the commit-time condition is the authority, not the diagnosis: with the diagnosis bypassed the batch itself still aborts
 assert.match(Import.SWITCH_CONDITION,/event_publication/);
 // counter seeded above the served head (a separate owner-gated step, not part of this batch): the switch proceeds
 sql(w.file,"DELETE FROM sqlite_sequence WHERE name='event_record'");
 sql(w.file,"INSERT INTO sqlite_sequence (name,seq) VALUES ('event_record',60)");
 assert.deepEqual(await Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE}),{switched:true,lostReply:false});
 assert.deepEqual(marker(w.file),{mode:'d1',generation:1});
}
{
 // a publication served AFTER the diagnosis read (a legacy writer still publishing): the batch's own condition aborts it
 const w=world();
 const readiness=await accepted(w.env);
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{sql(w.file,"INSERT INTO event_publication (seq,id,type,occurred_at,published_at,payload_key) VALUES (70,'p70','epg','2026-12-01T10:00:00.000Z','2026-12-01T10:00:00.000Z','events/pub/p70.json')");return target.batch(list);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(Import.switchAuthority({DB:db},{readiness,switchedAt:AT,fence:FENCE}),'event_switch_refused');
 assert.deepEqual(marker(w.file),{mode:'r2',generation:0},'the marker stays r2');
}
// 3d. H-0 report and the minimal monotonic seed: the served high-water is durable (counter or stored max), the seed only raises, only before the switch, only to a sane target, with read-back
{
 const w=world();
 let report=await Import.seqContinuity(w.env);
 assert.deepEqual(report,{served:0,counter:0,behind:false});
 sql(w.file,"INSERT INTO event_publication (seq,id,type,occurred_at,published_at,payload_key) VALUES (60,'p60','epg','2026-12-01T10:00:00.000Z','2026-12-01T10:00:00.000Z','events/pub/p60.json')");
 report=await Import.seqContinuity(w.env);
 assert.deepEqual(report,{served:60,counter:0,behind:true});
 await refuses(Import.seedSeqCounter(w.env,{target:59}),'event_seed_invalid_target');
 await refuses(Import.seedSeqCounter(w.env,{target:60+Import.SEQ_SEED_MAX_ABOVE+1}),'event_seed_invalid_target');
 await refuses(Import.seedSeqCounter(w.env,{target:'61'}),'event_seed_invalid_target');
 assert.deepEqual(await Import.seedSeqCounter(w.env,{target:60}),{seeded:true,lostReply:false,counter:60,served:60});
 assert.equal((await Import.seqContinuity(w.env)).behind,false);
 // monotonic: a repeat or a lower target never lowers the counter
 assert.equal((await Import.seedSeqCounter(w.env,{target:60})).seeded,false);
 assert.equal(Number(sql(w.file,"SELECT seq FROM sqlite_sequence WHERE name='event_record'")[0].seq),60);
 // the first live Event is above the seed
 const readiness=await accepted(w.env);
 await Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE});
 sql(w.file,`UPDATE event_write_admission SET closed=0,changed_at='${AT}',reason='h5' WHERE id=1`); // H-5: admission reopens after the readback
 const published=await (await import('../src/event-record-store.js')).publishEvent(w.env,{id:'seed-live',type:'epg',occurredAt:'2026-12-06T09:00:00.000Z',details:{films:1},refs:[],sources:[]});
 assert.ok(published.seq>60,'first live seq '+published.seq);
 // a durable high-water beyond the stored maximum counts too (the index counter, not only its rows)
 sql(w.file,"DELETE FROM sqlite_sequence WHERE name='event_publication'");sql(w.file,"INSERT INTO sqlite_sequence (name,seq) VALUES ('event_publication',500)");
 assert.equal((await Import.seqContinuity(w.env)).served,500);
}
{
 // a legacy publication between the H-0 report and the drain: the H-0 target is stale, the commit-time fence refuses it, the post-drain target succeeds and the switch then proceeds
 const w=world();
 const pub=seq=>sql(w.file,`INSERT INTO event_publication (seq,id,type,occurred_at,published_at,payload_key) VALUES (${seq},'p${seq}','epg','2026-12-01T10:00:00.000Z','2026-12-01T10:00:00.000Z','events/pub/p${seq}.json')`);
 pub(60);
 const h0=await Import.seqContinuity(w.env);assert.equal(h0.served,60);
 pub(62); // legacy writer still publishing during H-1/H-2
 await refuses(Import.seedSeqCounter(w.env,{target:h0.served}),'event_seed_invalid_target');
 // the same race INSIDE the seed (after its pre-read): the batch's own condition aborts it, the counter is untouched
 let raced=false;
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{if(!raced){raced=true;pub(70);}return target.batch(list);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(Import.seedSeqCounter({DB:db},{target:62}),'event_seed_refused');
 assert.equal((await Import.seqContinuity(w.env)).counter,0,'nothing was seeded');
 // after the drain: a fresh read, the final target, then the switch
 const drained=await Import.seqContinuity(w.env);assert.equal(drained.served,70);
 assert.equal((await Import.seedSeqCounter(w.env,{target:drained.served})).seeded,true);
 const readiness=await accepted(w.env);
 await Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE});
 assert.deepEqual(marker(w.file),{mode:'d1',generation:1});
}
{
 // never after the switch
 const w=world();const readiness=await accepted(w.env);
 await Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE});
 await refuses(Import.seedSeqCounter(w.env,{target:5}),'event_seed_marker_not_r2');
}
// 4. a lost reply is read back: the batch committed, the answer was lost -> reported as switched, never re-run
{
 const w=world();
 const readiness=await accepted(w.env);
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{await target.batch(list);throw new Error('network lost the reply');};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 assert.deepEqual(await Import.switchAuthority({DB:db},{readiness,switchedAt:AT,fence:FENCE}),{switched:true,lostReply:true});
 assert.deepEqual(marker(w.file),{mode:'d1',generation:1});
}
// 5. the unbound statement of the old runbook (an unconditional UPDATE by id) is gone from the plan: the only switch statement of the runbook is the guarded batch
{
 const runbook=fs.readFileSync(new URL('../docs/runbooks/events-c2-switch.md',import.meta.url),'utf8');
 assert.match(runbook,/switchAuthority/);
 assert.doesNotMatch(runbook,/Exactly one statement under the recorded GO: `UPDATE event_authority/);
}
console.log('event-authority-switch: ok');

// 7. the switch is bound to the approved closure revision AND the acceptance is bound to the same revision
{
 const w=world();
 const readiness=await accepted(w.env);
 assert.deepEqual({...readiness.closure},{changedAt:AT,reason:'c2'},'the accepted readiness carries the closure witness it was computed under');
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT}),'event_switch_fence_required');
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:{changedAt:'2026-12-12T09:00:00.000Z',reason:'c2'}}),'event_switch_fence_mismatch');
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:{changedAt:AT,reason:'other'}}),'event_switch_fence_mismatch');
 // reopen then reclose: a NEW closure revision. The OLD readiness with the NEW fence is refused (the acceptance belongs to the old revision)
 sql(w.file,"UPDATE event_write_admission SET closed=0,changed_at='2026-12-12T10:05:00.000Z',reason='reopen' WHERE id=1");
 sql(w.file,"UPDATE event_write_admission SET closed=1,changed_at='2026-12-12T10:06:00.000Z',reason='c2' WHERE id=1");
 const NEW={changedAt:'2026-12-12T10:06:00.000Z',reason:'c2'};
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE}),'event_switch_fence_mismatch');
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:NEW}),'event_switch_fence_mismatch');
 // a FRESH readiness under the new closure still cannot switch: the final pass it rests on was started before the new closure, so it is not a pass of THIS closure
 const fresh=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{ok:true,pass:1,checked:0,order:{feed:0}}});
 assert.equal(fresh.accepted,true,'without requireClosure the library keeps its old behaviour');
 assert.deepEqual({...fresh.closure},NEW);
 await refuses(Import.switchAuthority(w.env,{readiness:fresh,switchedAt:AT,fence:NEW}),'event_switch_refused');
 const strict=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{ok:true,pass:1,checked:0,order:{feed:0}},requireClosure:true});
 assert.equal(strict.accepted,false);assert.equal(strict.acceptance.passClosureMismatch,true,'a stale complete final pass of an earlier closure is not accepted under a later closed and drained state');
 assert.deepEqual(marker(w.file),{mode:'r2',generation:0});
 assert.match(Import.SWITCH_CONDITION,/tool_version=\?\|\|\(SELECT changed_at FROM event_write_admission/);
}
// 7b. a genuine reopen+reclose interleaving BETWEEN the pre-read and the batch (the fence matches at pre-read, the batch condition refuses it)
await raced(file=>{sql(file,"UPDATE event_write_admission SET closed=0,changed_at='2026-12-12T10:05:00.000Z',reason='reopen' WHERE id=1");sql(file,"UPDATE event_write_admission SET closed=1,changed_at='2026-12-12T10:06:00.000Z',reason='c2' WHERE id=1");});
// 7c. late switch vs abort, both directions. (i) the abort lands first: the switch is refused as open and the marker stays r2. (ii) the switch lands first: a later abort is refused and the marker stays d1.
{
 const w=world();const readiness=await accepted(w.env);
 const aborted=await Import.setWriteAdmission(w.env,{action:'abort-open',reason:'abort',changedAt:'2026-12-12T10:10:00.000Z',expectChangedAt:AT,expectReason:'c2'});
 assert.equal(aborted.closed,false);
 await refuses(Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE}),'event_switch_admission_open');
 assert.deepEqual(marker(w.file),{mode:'r2',generation:0});
}
{
 const w=world();const readiness=await accepted(w.env);
 await Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE});
 await refuses(Import.setWriteAdmission(w.env,{action:'abort-open',reason:'abort',changedAt:'2026-12-12T10:10:00.000Z',expectChangedAt:AT,expectReason:'c2'}),'event_admission_marker_mismatch');
 assert.deepEqual(marker(w.file),{mode:'d1',generation:1});
 assert.equal(sql(w.file,'SELECT closed FROM event_write_admission WHERE id=1')[0].closed,1,'after the switch the carrier stays closed (d1/closed)');
}

// 8. attempt identity: a d1/1 marker is THIS attempt's success only when its persisted switched_at is ours and the approved closed revision still holds
{
 // another switch wins the race with a DIFFERENT timestamp: our batch is refused by the guard and the readback must not claim it
 const w=world();const readiness=await accepted(w.env);
 const OTHER='2026-12-12T10:30:00.000Z';
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{sql(w.file,`UPDATE event_authority SET mode='d1',generation=1,switched_at='${OTHER}' WHERE id=1`);return target.batch(list);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 try{await Import.switchAuthority({DB:db},{readiness,switchedAt:AT,fence:FENCE});assert.fail('expected event_switch_other_winner');}
 catch(error){assert.equal(error.code,'event_switch_other_winner');assert.equal(error.detail.switchedAt,OTHER);assert.equal(error.detail.attempted,AT);assert.equal(error.detail.attribution,'unknown');}
 assert.deepEqual(marker(w.file),{mode:'d1',generation:1});
}
{
 // a lost reply of OUR committed switch (same switched_at, closed revision intact) is still recognised as ours
 const w=world();const readiness=await accepted(w.env);
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{await target.batch(list);throw new Error('network lost the reply');};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 assert.deepEqual(await Import.switchAuthority({DB:db},{readiness,switchedAt:AT,fence:FENCE}),{switched:true,lostReply:true});
}
{
 // a delayed batch against a guarded abort, BOTH orders. (i) the abort commits first: the delayed batch is refused by its closure condition, the marker stays r2 and the carrier is open.
 const w=world();const readiness=await accepted(w.env);
 const db=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{await Import.setWriteAdmission(w.env,{action:'abort-open',reason:'abort',changedAt:'2026-12-12T10:10:00.000Z',expectChangedAt:AT,expectReason:'c2'});return target.batch(list);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await refuses(Import.switchAuthority({DB:db},{readiness,switchedAt:AT,fence:FENCE}),'event_switch_refused');
 assert.deepEqual(marker(w.file),{mode:'r2',generation:0});
 assert.equal(sql(w.file,'SELECT closed FROM event_write_admission WHERE id=1')[0].closed,0);
}
{
 // (ii) the switch commits first: the later guarded abort is refused with the actual state and the marker stays d1 with the carrier closed
 const w=world();const readiness=await accepted(w.env);
 await Import.switchAuthority(w.env,{readiness,switchedAt:AT,fence:FENCE});
 try{await Import.setWriteAdmission(w.env,{action:'abort-open',reason:'abort',changedAt:'2026-12-12T10:10:00.000Z',expectChangedAt:AT,expectReason:'c2'});assert.fail('expected a refusal');}
 catch(error){assert.equal(error.code,'event_admission_marker_mismatch');}
 assert.deepEqual(marker(w.file),{mode:'d1',generation:1});
 assert.equal(sql(w.file,'SELECT closed FROM event_write_admission WHERE id=1')[0].closed,1);
}
// 9. executable acceptance fails closed: with requireClosure the readiness is not accepted while the carrier is open
{
 const w=world();
 sql(w.file,`UPDATE event_write_admission SET closed=0,changed_at='2026-12-12T10:05:00.000Z',reason='reopen' WHERE id=1`);
 const r=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{ok:true,pass:1,checked:0,order:{feed:0}},requireClosure:true});
 assert.equal(r.accepted,false);assert.equal(r.acceptance.closureMissing,true);
 sql(w.file,`UPDATE event_write_admission SET closed=1,changed_at='2026-12-12T10:06:00.000Z',reason='c2' WHERE id=1`);
 sql(w.file,"INSERT INTO event_write_inflight (token,writer,registered_at) VALUES ('t1','journal','2026-12-12T10:06:30.000Z')");
 const u=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{ok:true,pass:1,checked:0,order:{feed:0}},requireClosure:true});
 assert.equal(u.accepted,false);assert.equal(u.acceptance.undrained,true);
}
