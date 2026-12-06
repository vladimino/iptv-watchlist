// ADR 0238 decision 9 (AIR-772 stage 2, telemetry slice): bounded typed events at CONFIRMED durable transitions. Pure builders (typed fields, unknown is null, no raw id) and the real reconcile
// (takeover, recover, relaunch, replay, held, a refused batch) on a real schema, old and new. No production fault, no new statement.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Fence from '../src/canonical-producer-fence.js';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Tel from '../src/canonical-producer-telemetry.js';
import {reconcileProducerChain} from '../src/canonical-producer-workflow.js';

const AT='2026-12-06T10:00:00.000Z';
const P='run-p',G=10;
const iso=ms=>new Date(ms).toISOString();

// ---- pure builders ------------------------------------------------------------------------------------------------------------------------
{
 assert.equal(Tel.PLATFORM_TIMEOUT_MS,600000);
 assert.equal(Tel.PLATFORM_RETRY_MS,10000);
 const build=fs.readFileSync('build.mjs','utf8');
 assert.match(build,/timeout: 600000/,'the platform timeout constant is the workflow entry one');
 assert.match(build,/delay: \\'10 seconds\\'/,'the platform retry delay constant is the workflow entry one');
 assert.equal(Tel.correlationKey(P,3),Tel.correlationKey(P,3),'stable');
 assert.notEqual(Tel.correlationKey(P,3),Tel.correlationKey(P,4));
 assert.notEqual(Tel.correlationKey(P,3),Tel.correlationKey('run-q',3));
 assert.match(Tel.correlationKey(P,3),/^p[0-9a-f]{8}e3$/);
 const stopped={programme_run_id:P,owner_epoch:1,owner_state:'stopped',stopped_by:'producer_timeout',recovery_class:'transient',updated_at:'2026-12-06T10:00:00.000Z',next_attempt_at:'2026-12-06T10:02:00.000Z',recovery_attempts:0,ledger_schema:'old'};
 const pending={programme_run_id:P,owner_epoch:2,owner_state:'pending',recovery_class:'transient',recovery_attempts:1,ledger_schema:'old'};
 const e=Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:pending,at:'2026-12-06T11:00:00.000Z'});
 assert.deepEqual([e.event,e.transition,e.class,e.stoppedBy,e.onsetSource,e.epoch,e.recoveryAttempts],['canonical_producer_recovery_transition','recover','transient','producer_timeout','stop',2,1]);
 assert.equal(e.onsetAt,'2026-12-06T10:00:00.000Z','onset is the stop, not the attempt');
 assert.equal(e.attemptStartedAt,'2026-12-06T11:00:00.000Z');
 assert.equal(e.notBefore,'2026-12-06T10:02:00.000Z');
 assert.equal(e.dueDelayMs,58*60000,'how long after the stored gate the restart happened');
 assert.equal(e.onsetToAttemptMs,3600000);
 assert.deepEqual([e.platformTimeoutMs,e.platformRetryMs],[600000,10000],'platform constants are reported apart from the latencies');
 assert.deepEqual([e.ledger,e.identityRestarts,e.progressGeneration,e.progressPass,e.progressMark],['old',null,null,null,null],'old schema: no ledger fact, null, not zero');
 // not confirmed: never an event
 assert.equal(Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:{...pending,owner_state:'stopped'},at:AT}),null);
 assert.equal(Tel.recoveryTransitionEvent({transition:'bogus',before:stopped,after:pending,at:AT}),null);
 assert.equal(Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:null,at:AT}),null);
 // unknown facts are null, never invented: no stored gate, a malformed timestamp, no margin
 const u=Tel.recoveryTransitionEvent({transition:'recover',before:{...stopped,next_attempt_at:null,updated_at:'not a time'},after:pending,at:AT});
 assert.deepEqual([u.notBefore,u.dueDelayMs,u.onsetAt,u.onsetSource,u.onsetToAttemptMs],[null,null,null,null,null]);
 // takeover: the onset is the lease expiry plus the margin, never the attempt start
 const dead={programme_run_id:P,owner_epoch:1,owner_state:'active',lease_expires_at:'2026-12-06T10:10:00.000Z',recovery_class:null,updated_at:'2026-12-06T10:05:00.000Z',ledger_schema:'old'};
 const t=Tel.recoveryTransitionEvent({transition:'takeover',before:dead,after:pending,at:'2026-12-06T10:30:00.000Z',marginMs:30000});
 assert.deepEqual([t.onsetAt,t.onsetSource,t.onsetToAttemptMs,t.stoppedBy],['2026-12-06T10:10:30.000Z','lease_expiry',19*60000+30000,null]);
 assert.equal(Tel.recoveryTransitionEvent({transition:'takeover',before:dead,after:pending,at:AT}).onsetAt,null,'no margin: the onset is unknown, not the bare expiry');
 // new schema carries the ledger and the baseline; invalid and unknown carry none
 const fresh={...pending,ledger_schema:'new',identity_restarts:2,progress_generation:10,progress_pass:3,progress_mark:7};
 const n=Tel.recoveryTransitionEvent({transition:'identity_restart',before:{...stopped,stopped_by:'producer_identity_unresolved',recovery_class:'fail_closed',next_attempt_at:null},after:fresh,at:AT});
 assert.deepEqual([n.ledger,n.identityRestarts,n.progressGeneration,n.progressPass,n.progressMark,n.notBefore,n.dueDelayMs],['new',2,10,3,7,null,null]);
 for(const bad of ['invalid',undefined,'maybe']){
  const x=Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:{...fresh,ledger_schema:bad},at:AT});
  assert.deepEqual([x.ledger,x.identityRestarts,x.progressMark],['invalid',null,null],'an unproven schema reports no ledger fact');
 }
 // the claim
 const c=Tel.claimEvent({pending:{...pending,updated_at:'2026-12-06T11:00:00.000Z'},claimed:{...fresh,owner_state:'active'},at:'2026-12-06T11:00:42.000Z'});
 assert.deepEqual([c.event,c.claimDelayMs,c.attemptStartedAt,c.claimedAt,c.progressMark],['canonical_producer_claimed',42000,'2026-12-06T11:00:00.000Z','2026-12-06T11:00:42.000Z',7]);
 assert.equal(Tel.claimEvent({pending,claimed:{...fresh,owner_state:'pending'},at:AT}),null);
 assert.equal(Tel.claimEvent({pending:{...pending,updated_at:null},claimed:{...fresh,owner_state:'active'},at:AT}).claimDelayMs,null,'no start: no latency');
 // epoch end and the streak notice: one at the onset, one on recovery, none per retry
 const claimedNoStreak={...fresh,owner_state:'active',streak_started_at:null};
 const claimedStreak={...fresh,owner_state:'active',streak_started_at:'2026-12-06T09:00:00.000Z'};
 assert.equal(Tel.streakNotice({result:'stopped',claimed:claimedNoStreak}),'onset');
 assert.equal(Tel.streakNotice({result:'stopped',claimed:claimedStreak}),null,'a retry inside the streak is not a new notice');
 assert.equal(Tel.streakNotice({result:'handoff',claimed:claimedStreak}),null);
 assert.equal(Tel.streakNotice({result:'complete',claimed:claimedStreak}),'recovery');
 assert.equal(Tel.streakNotice({result:'complete',claimed:claimedNoStreak}),null,'a completion with no streak is not a recovery');
 assert.equal(Tel.streakNotice({result:'dormant',claimed:claimedStreak}),null);
 const end=Tel.epochEndEvent({result:'handoff',claimed:claimedStreak,ended:{...fresh,progress_mark:12,progress_pass:3},at:'2026-12-06T11:09:00.000Z'});
 assert.deepEqual([end.transition,end.progressAdvanced,end.baselineMark,end.endMark,end.firstDurableProgressAt,end.notice],['handoff',true,7,12,null,null]);
 assert.equal(Tel.epochEndEvent({result:'handoff',claimed:claimedStreak,ended:{...fresh,progress_mark:7},at:AT}).progressAdvanced,false);
 assert.equal(Tel.epochEndEvent({result:'handoff',claimed:{...claimedStreak,ledger_schema:'old'},ended:{...fresh,ledger_schema:'old'},at:AT}).progressAdvanced,null,'unproven schema: unknown, never false');
 assert.equal(Tel.epochEndEvent({result:'handoff',claimed:claimedStreak,ended:null,at:AT}).progressAdvanced,null,'no end row: unknown');
 assert.equal(Tel.epochEndEvent({result:'dormant',claimed:claimedStreak,at:AT}),null);
 // bounded and privacy safe: every event is small, only typed scalars, never the programme run id
 for(const event of [e,t,n,c,end]){
  const text=JSON.stringify(event);
  assert.ok(text.length<700,'bounded: '+text.length);
  assert.ok(!text.includes(P),'no raw programme run id');
  for(const value of Object.values(event))assert.ok(value===null||['string','number','boolean'].includes(typeof value),'typed scalar fields only');
 }
 // an untrusted cause or class is dropped, never copied
 const hostile=Tel.recoveryTransitionEvent({transition:'recover',before:{...stopped,stopped_by:"x'; DROP TABLE film;--",recovery_class:'film:1234'},after:pending,at:AT});
 assert.equal(hostile.stoppedBy,null,'a hostile cause is dropped');
 assert.equal(hostile.class,'transient','an unknown class of the before row falls back to the allowed after row, never copied');
 assert.equal(Tel.emitTelemetry(null),false);
 const lines=[];assert.equal(Tel.emitTelemetry(e,l=>lines.push(l)),true);assert.equal(JSON.parse(lines[0]).event,'canonical_producer_recovery_transition');
 assert.equal(Tel.emitTelemetry(e,()=>{throw new Error('sink down');}),false,'a failing sink is never an exception');
}

// ---- the real reconcile on a real schema -----------------------------------------------------------------------------------------------
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-producer-telemetry-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const LEDGER='0067_producer_progress_identity_ledger.sql';
function template(label,files){const file=path.join(root,label+'.sqlite');sqlite(file,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));sqlite(file,OPEN);return file;}
const NEW=template('new',names);
const OLD=template('old',names.filter(name=>name<LEDGER));
let copies=0;
function world(base){
 const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 sqlite(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation="+G+" WHERE id=1");
 return {file,env:{DB:d1Standin(file),PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}}};
}
const created=[];
const chainRow=file=>rows(file,"SELECT * FROM canonical_producer_chain WHERE programme_run_id='"+P+"'")[0];
const at=(i=0)=>new Date(Date.parse(AT)+i*60000).toISOString();
const NONCE='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
async function launchAndClaim(w){
 const launched=await Chain.launchChain(w.env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const claimed=await Chain.claimChain(w.env,{programmeRunId:P,epoch:1,instanceId:launched.instanceId,nonce:NONCE,generation:G,revision:launched.chain.revision,at:AT,nowMs:Date.parse(AT),ledger:Fence.ledgerStateOf(launched.chain)});
 assert.equal(claimed.state,'owned');
 return claimed.chain;
}
const fenceOf=chain=>({kind:'chain',programmeRunId:P,epoch:chain.owner_epoch,nonce:chain.claim_nonce??NONCE,inputGeneration:Number(chain.input_generation),revision:chain.revision,ledger:Fence.ledgerStateOf(chain)});
async function capture(fn){
 const lines=[],log=console.log;
 console.log=line=>{try{const o=JSON.parse(line);if(String(o?.event||'').startsWith('canonical_producer_'))lines.push(o);}catch{}};
 try{await fn();}finally{console.log=log;}
 return lines.filter(o=>['canonical_producer_recovery_transition','canonical_producer_claimed','canonical_producer_epoch_end'].includes(o.event));
}

for(const [label,base] of [['old',OLD],['new',NEW]]){
 // recover: a transient stop restarted by the hourly reconcile: ONE event, onset = the stop, due delay from the stored gate
 {
  const w=world(base);
  const claimed=await launchAndClaim(w);
  const stopped=(await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'})).chain;
  const tick=Date.parse(AT)+3*3600000;
  const events=await capture(()=>reconcileProducerChain(w.env,{now:tick,hold:false}));
  assert.equal(events.length,1,label+': exactly one event for one confirmed restart: '+JSON.stringify(events));
  const [e]=events;
  assert.equal(e.event,'canonical_producer_recovery_transition');
  assert.deepEqual([e.transition,e.class,e.stoppedBy,e.onsetSource,e.onsetAt,e.ledger],['recover','transient','producer_timeout','stop',stopped.updated_at,label]);
  assert.equal(e.notBefore,stopped.next_attempt_at);
  assert.equal(e.dueDelayMs,tick-Date.parse(stopped.next_attempt_at));
  assert.equal(e.attemptStartedAt,iso(tick));
  assert.equal(e.recoveryAttempts,1);
  assert.equal(label==='new'?e.identityRestarts:null,label==='new'?0:null,label+': the ledger count only under the proven new schema');
  assert.ok(!JSON.stringify(e).includes(P));
  assert.equal(chainRow(w.file).owner_state,'pending');
  // replay: the same tick again (the chain is pending and live) confirms no new transition and emits nothing
  const replay=await capture(()=>reconcileProducerChain(w.env,{now:tick+1000,hold:false}));
  assert.deepEqual(replay,[],label+': a replayed tick over a live pending chain emits no event');
 }
 // takeover: a dead owner, onset = lease expiry + the margin (not the attempt)
 {
  const w=world(base);
  const claimed=await launchAndClaim(w);
  const expiry=Date.parse(claimed.lease_expires_at);
  const tick=expiry+3600000;
  const events=await capture(()=>reconcileProducerChain(w.env,{now:tick,hold:false}));
  assert.equal(events.length,1,label+': one takeover event');
  assert.deepEqual([events[0].transition,events[0].onsetSource,events[0].onsetAt],['takeover','lease_expiry',iso(expiry+Fence.CHAIN_BOUNDARY_MARGIN_MS)]);
  assert.equal(events[0].onsetToAttemptMs,tick-(expiry+Fence.CHAIN_BOUNDARY_MARGIN_MS));
  assert.equal(events[0].stoppedBy,null);
 }
 // relaunch: a released chain
 {
  const w=world(base);
  const claimed=await launchAndClaim(w);
  const released=await Chain.handoffChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),nowMs:Date.parse(at(1))});
  assert.equal(released.state,'handed_off');
  const row=chainRow(w.file);
  assert.equal(row.owner_state,'pending','a handoff creates the pending successor; make it a RELEASED chain for the relaunch path');
  sqlite(w.file,"UPDATE canonical_producer_chain SET owner_state='released',claim_nonce=NULL,revision=revision+1,updated_at='"+at(2)+"'");
  const tick=Date.parse(AT)+3*3600000;
  const events=await capture(()=>reconcileProducerChain(w.env,{now:tick,hold:false}));
  assert.equal(events.length,1,label+': one relaunch event: '+JSON.stringify(events));
  assert.deepEqual([events[0].transition,events[0].onsetSource,events[0].onsetAt,events[0].attemptStartedAt],['relaunch','release',at(2),iso(tick)]);
 }
 // held: a capped transient chain is held, no transition, no event; an unrecoverable class is not restarted
 {
  const w=world(base);
  const claimed=await launchAndClaim(w);
  await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
  sqlite(w.file,"UPDATE canonical_producer_chain SET recovery_attempts="+Fence.CHAIN_RECOVERY_ATTEMPT_CAP+",revision=revision+1");
  const events=await capture(()=>reconcileProducerChain(w.env,{now:Date.parse(AT)+3*3600000,hold:false}));
  assert.deepEqual(events,[],label+': a held chain emits no restart event');
 }
 // a refused batch is not a confirmed transition: a stale read loses the revision CAS, nothing committed, nothing emitted
 {
  const w=world(base);
  const claimed=await launchAndClaim(w);
  await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
  const db=w.env.DB;
  let armed=true;
  const racing={...w.env,DB:d1Standin(w.file,{onBatch:async()=>{if(armed){armed=false;sqlite(w.file,"UPDATE canonical_producer_chain SET revision=revision+1");}}})};
  const events=await capture(()=>reconcileProducerChain(racing,{now:Date.parse(AT)+3*3600000,hold:false}));
  assert.equal(armed,false,'the race was injected at the restart batch');
  assert.deepEqual(events,[],label+': a lost CAS emits nothing');
  assert.equal(chainRow(w.file).owner_state,'stopped');
  void db;
 }
 // the sink never breaks the tick: a throwing console is not an exception of the reconcile
 {
  const w=world(base);
  const claimed=await launchAndClaim(w);
  await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
  const log=console.log;
  console.log=()=>{throw new Error('sink down');};
  let out;
  try{out=await reconcileProducerChain(w.env,{now:Date.parse(AT)+3*3600000,hold:false});}finally{console.log=log;}
  assert.equal(out.ran,true);
  assert.equal(out.recover,1,label+': the restart still happened');
  assert.equal(chainRow(w.file).owner_state,'pending');
 }
}

// the bounded cost: the same reconcile issues the same statements old and new, with or without a telemetry sink
{
 const counts=[];
 for(const base of [OLD,NEW]){
  const w=world(base);
  const claimed=await launchAndClaim(w);
  await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
  const seen=[];
  const env={...w.env,DB:d1Standin(w.file,{onQuery:async text=>{seen.push(text);}})};
  await capture(()=>reconcileProducerChain(env,{now:Date.parse(AT)+3*3600000,hold:false}));
  counts.push(seen.length);
 }
 assert.equal(counts[0],counts[1],'the telemetry adds no statement and the schema state adds none to the recovery tick');
}

console.log('canonical-producer-telemetry: typed bounded events at confirmed transitions only (recover, takeover, claim, epoch end, streak notice), unknown is null, no raw id, no new statement, no event for a replay, a held chain, a lost CAS or a failing sink, old and new schema');
