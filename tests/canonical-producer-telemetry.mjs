import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
import crypto from 'node:crypto';
import * as Tel from '../src/canonical-producer-telemetry.js';
import * as RunLayer from '../src/canonical-producer-run.js';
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
 // The correlation key: wide (96 bit of SHA-256, checked against the platform digest), stable, epoch validated (Number(null) is not epoch 0).
 for(const text of ['run-p','','x'.repeat(200),'schrödinger \u{1F600}','a'.repeat(55),'a'.repeat(56),'a'.repeat(64)]){
  if(text==='')continue;
  assert.equal(Tel.correlationKey(text,3),'p'+crypto.createHash('sha256').update(text).digest('hex').slice(0,24)+'e3','sha256 prefix for '+text.length+' chars');
 }
 assert.match(Tel.correlationKey(P,3),/^p[0-9a-f]{24}e3$/);
 assert.notEqual(Tel.correlationKey(P,3),Tel.correlationKey(P,4));
 assert.notEqual(Tel.correlationKey(P,3),Tel.correlationKey('run-q',3));
 for(const bad of [null,undefined,0,-1,1.5,'x','']) assert.equal(Tel.correlationKey(P,bad),null,'epoch '+String(bad)+' gives no key');
 assert.equal(Tel.correlationKey(null,1),null);
 assert.equal(Tel.correlationKey('',1),null);
 assert.equal(Tel.correlationKey(P,'7'),Tel.correlationKey(P,7),'a stored numeric string epoch is the same epoch');
 const stopped={programme_run_id:P,owner_epoch:1,owner_state:'stopped',stopped_by:'producer_timeout',recovery_class:'transient',updated_at:'2026-12-06T10:00:00.000Z',next_attempt_at:'2026-12-06T10:02:00.000Z',recovery_attempts:0,revision:5,ledger_schema:'old'};
 const pending={programme_run_id:P,owner_epoch:2,owner_state:'pending',recovery_class:'transient',recovery_attempts:1,revision:6,updated_at:'2026-12-06T11:00:00.000Z',ledger_schema:'old'};
 const e=Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:pending});
 assert.deepEqual([e.event,e.transition,e.class,e.stoppedBy,e.onsetSource,e.epoch,e.recoveryAttempts,e.v],['canonical_producer_recovery_transition','recover','transient','producer_timeout','stop',2,1,Tel.TELEMETRY_SCHEMA_VERSION]);
 assert.equal(e.eid,Tel.correlationKey(P,2)+':transition','a stable event identity');
 assert.equal(e.onsetAt,'2026-12-06T10:00:00.000Z','onset is the stop, not the attempt');
 assert.equal(e.transitionAt,'2026-12-06T11:00:00.000Z','the durable admission time of the row our CAS wrote');
 assert.equal(e.transitionObserved,false);
 assert.equal(e.notBefore,'2026-12-06T10:02:00.000Z');
 assert.equal(e.dueDelayMs,58*60000,'how long after the stored gate the restart committed');
 assert.equal(e.onsetToTransitionMs,3600000);
 assert.deepEqual([e.platformTimeoutMs,e.platformRetryMs],[600000,10000],'platform constants are reported apart from the latencies');
 assert.deepEqual([e.ledger,e.identityRestarts,e.progressGeneration,e.progressPass,e.progressMark],['old',null,null,null,null],'old schema: no ledger fact, null, not zero');
 assert.ok(!('attemptStartedAt' in e),'the transition event does not pretend to know when the work callback started');
 // Exact expected transition only: the row read back must be OUR CAS (same run, pending at epoch + 1, exactly one revision past the row read).
 assert.equal(Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:{...pending,owner_state:'stopped'}}),null);
 assert.equal(Tel.recoveryTransitionEvent({transition:'bogus',before:stopped,after:pending}),null);
 assert.equal(Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:null}),null);
 assert.equal(Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:{...pending,programme_run_id:'run-q'}}),null,'another programme run is not attributed');
 assert.equal(Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:{...pending,owner_epoch:5}}),null,'a pending row at another epoch is not attributed');
 assert.equal(Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:{...pending,owner_epoch:null}}),null,'a null epoch is not epoch 0');
 const moved=Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:{...pending,revision:9}});
 assert.deepEqual([moved.transitionAt,moved.transitionObserved,moved.dueDelayMs,moved.onsetToTransitionMs],[null,true,null,null],'a row that is not exactly our revision is OBSERVED, with no invented timestamp');
 // unknown facts are null, never invented: no stored gate, a malformed timestamp, no margin, a negative latency
 const u=Tel.recoveryTransitionEvent({transition:'recover',before:{...stopped,next_attempt_at:null,updated_at:'not a time'},after:pending});
 assert.deepEqual([u.notBefore,u.dueDelayMs,u.onsetAt,u.onsetSource,u.onsetToTransitionMs],[null,null,null,null,null]);
 const skew=Tel.recoveryTransitionEvent({transition:'recover',before:{...stopped,updated_at:'2026-12-06T12:00:00.000Z'},after:pending});
 assert.equal(skew.onsetToTransitionMs,null,'a negative latency is unknown, never reported');
 const dead={programme_run_id:P,owner_epoch:1,owner_state:'active',lease_expires_at:'2026-12-06T10:10:00.000Z',recovery_class:null,updated_at:'2026-12-06T10:05:00.000Z',revision:5,ledger_schema:'old'};
 const t=Tel.recoveryTransitionEvent({transition:'takeover',before:dead,after:{...pending,updated_at:'2026-12-06T10:30:00.000Z'},marginMs:30000});
 assert.deepEqual([t.onsetAt,t.onsetSource,t.onsetToTransitionMs,t.stoppedBy],['2026-12-06T10:10:30.000Z','lease_expiry',19*60000+30000,null]);
 assert.equal(Tel.recoveryTransitionEvent({transition:'takeover',before:dead,after:pending}).onsetAt,null,'no margin: the onset is unknown, not the bare expiry');
 const fresh={...pending,ledger_schema:'new',identity_restarts:2,progress_generation:10,progress_pass:3,progress_mark:7};
 const n=Tel.recoveryTransitionEvent({transition:'identity_restart',before:{...stopped,stopped_by:'producer_identity_unresolved',recovery_class:'fail_closed',next_attempt_at:null},after:fresh});
 assert.deepEqual([n.ledger,n.identityRestarts,n.progressGeneration,n.progressPass,n.progressMark,n.notBefore,n.dueDelayMs],['new',2,10,3,7,null,null]);
 for(const bad of ['invalid',undefined,'maybe']){
  const x=Tel.recoveryTransitionEvent({transition:'recover',before:stopped,after:{...fresh,ledger_schema:bad}});
  assert.deepEqual([x.ledger,x.identityRestarts,x.progressMark],['invalid',null,null],'an unproven schema reports no ledger fact');
 }
 // The claim: FRESH only when the claimed row is exactly one revision past a PENDING row; an existing claim is OBSERVED with no claimedAt.
 const claimedRow={...fresh,owner_epoch:2,owner_state:'active',revision:7,updated_at:'2026-12-06T11:00:42.000Z',streak_started_at:null};
 const c=Tel.claimEvent({pending:{...pending,revision:6},claimed:claimedRow});
 assert.deepEqual([c.event,c.admittedAt,c.claimedAt,c.claimObserved,c.claimDelayMs,c.progressMark,c.eid],['canonical_producer_claimed','2026-12-06T11:00:00.000Z','2026-12-06T11:00:42.000Z',false,42000,7,Tel.correlationKey(P,2)+':claimed']);
 const observedClaim=Tel.claimEvent({pending:{...claimedRow,revision:6},claimed:{...claimedRow,revision:11,updated_at:'2026-12-06T11:05:00.000Z'}});
 assert.deepEqual([observedClaim.claimedAt,observedClaim.admittedAt,observedClaim.claimObserved,observedClaim.claimDelayMs],[null,null,true,null],'a replayed claim row is observed: no fresh clock and no pre-read mix-up');
 assert.equal(Tel.claimEvent({pending,claimed:{...fresh,owner_state:'pending'}}),null);
 assert.equal(Tel.claimEvent({pending:{...pending,updated_at:null},claimed:claimedRow}).claimDelayMs,null,'no start: no latency');
 assert.equal(Tel.claimEvent({pending,claimed:{...claimedRow,owner_epoch:null}}),null);
 // Raw streak FACTS only (no onset/recovery assertion: that is Stage 3 state), with a wide pseudonymous streak key.
 const withStreak=Tel.claimEvent({pending:{...pending,revision:6},claimed:{...claimedRow,streak_started_at:'2026-12-06T09:00:00.000Z'}});
 assert.deepEqual([withStreak.streakOpenAtClaim,withStreak.streakStartedAt],[true,'2026-12-06T09:00:00.000Z']);
 assert.match(withStreak.streakKey,/^s[0-9a-f]{24}$/);
 assert.deepEqual([c.streakOpenAtClaim,c.streakStartedAt,c.streakKey],[false,null,null]);
 assert.ok(!('notice' in withStreak),'no onset/recovery notice is asserted by Stage 2');
 // ---- progress observation: U = n_applied + n_noop + n_kept compared only inside ONE (run_key, pass_no) --------------------------------
 const run=(o={})=>({run_key:'epg:run-p:10',pass_no:1,n_applied:0,n_noop:0,n_kept:0,n_failed:0,updated_at:'2026-12-06T11:00:00.000Z',...o});
 const obs=(slices,extra={})=>{const p=Tel.newProgress();p.workObserved=true;p.attemptStartedAt='2026-12-06T11:00:50.000Z';for(const [before,after] of slices)Tel.noteSlice(p,{before:{revision:5,...before},after:{revision:6,...after}});return {...p,...extra};};
 const facts=p=>Tel.progressFacts(p);
 {
  const grew=facts(obs([[run(),run({n_applied:2,updated_at:'2026-12-06T11:01:00.000Z'})],[run({n_applied:2}),run({n_applied:2,n_noop:3,updated_at:'2026-12-06T11:02:00.000Z'})]]));
  assert.deepEqual([grew.usefulProgress,grew.firstDurableProgressAt,grew.usefulStart,grew.usefulEnd,grew.sliceAcks,grew.progressPassNo],[true,'2026-12-06T11:01:00.000Z',0,5,2,1],'the FIRST acknowledged growth gives the timestamp; n_noop counts as useful');
  const kept=facts(obs([[run(),run({n_kept:1,updated_at:'2026-12-06T11:03:00.000Z'})]]));
  assert.deepEqual([kept.usefulProgress,kept.firstDurableProgressAt],[true,'2026-12-06T11:03:00.000Z'],'n_kept is useful');
  const failedOnly=facts(obs([[run(),run({n_failed:2,updated_at:'2026-12-06T11:01:00.000Z'})]]));
  assert.deepEqual([failedOnly.usefulProgress,failedOnly.firstDurableProgressAt,failedOnly.failedOnlySlices],[false,null,1],'a failed-only slice consumes but is never useful progress');
  const passOnly=facts(obs([[run({pass_no:1}),run({pass_no:2,updated_at:'2026-12-06T11:01:00.000Z'})]]));
  assert.deepEqual([passOnly.usefulProgress,passOnly.firstDurableProgressAt,passOnly.usefulEnd],[null,null,null],'a higher pass_no is NOT progress and its U is not compared with another pass');
  const replan=facts(obs([[run(),run({n_applied:1,updated_at:'2026-12-06T11:01:00.000Z'})],[run({run_key:'epg:run-p:11',pass_no:1}),run({run_key:'epg:run-p:11',n_applied:4,updated_at:'2026-12-06T11:02:00.000Z'})]]));
  assert.deepEqual([replan.usefulProgress,replan.firstDurableProgressAt],[null,null],'a rebase/replan inside the epoch is unknown, never a guessed advance');
  const unknownCounters=facts(obs([[run({n_applied:null}),run({n_applied:3})]]));
  assert.deepEqual([unknownCounters.usefulProgress,unknownCounters.firstDurableProgressAt],[null,null],'an unknown baseline is unknown, not zero');
  assert.deepEqual([facts(obs([])).usefulProgress,facts(obs([])).sliceAcks],[false,0],'work observed from its start with no acknowledged slice: observed absence');
  const unobserved=facts({...Tel.newProgress(),slices:2});
  assert.deepEqual([unobserved.progressObserved,unobserved.usefulProgress,unobserved.firstDurableProgressAt,unobserved.sliceAcks],[false,null,null,null],'work that was not observed from its start (a replay) is unknown, not false');
  // A slice whose reply was lost (it may have committed) is UNCERTAIN: unknown progress, never an observed absence; no first time is claimed after an uncertain slice that came before the first known growth.
  {
   const lost=Tel.newProgress();lost.workObserved=true;Tel.noteSlice(lost,{before:run({revision:5}),after:null,uncertain:true});
   const f=facts(lost);
   assert.deepEqual([f.usefulProgress,f.firstDurableProgressAt,f.uncertainSlices,f.sliceAcks],[null,null,1,0],'an uncertain first slice is unknown, not false');
   Tel.noteSlice(lost,{before:run({revision:6}),after:run({revision:7,n_applied:3,updated_at:'2026-12-06T11:05:00.000Z'})});
   const later=facts(lost);
   assert.deepEqual([later.usefulProgress,later.firstDurableProgressAt,later.usefulEnd],[null,null,null],'a later known growth does not turn an earlier uncertain slice into a definitive first time');
   const known=Tel.newProgress();known.workObserved=true;
   Tel.noteSlice(known,{before:run({revision:5}),after:run({revision:6,n_applied:2,updated_at:'2026-12-06T11:01:00.000Z'})});
   Tel.noteSlice(known,{before:run({revision:6,n_applied:2}),after:null,uncertain:true});
   const keep=facts(known);
   assert.deepEqual([keep.usefulProgress,keep.firstDurableProgressAt,keep.usefulEnd],[true,'2026-12-06T11:01:00.000Z',null],'a growth acknowledged BEFORE the uncertain slice stays known');
   const foreign=Tel.newProgress();foreign.workObserved=true;
   Tel.noteSlice(foreign,{before:run({revision:5}),after:run({revision:9,n_applied:4,updated_at:'2026-12-06T11:01:00.000Z'})});
   assert.deepEqual([facts(foreign).usefulProgress,facts(foreign).firstDurableProgressAt,facts(foreign).uncertainSlices],[null,null,1],'a readback that is not exactly one revision past the slice (another writer) is not attributed');
  }
  const other=obs([[run(),run({n_applied:1,updated_at:'2026-12-06T11:01:00.000Z'})]]);other.durableAcks=4;
  assert.deepEqual([facts(other).sliceAcks,facts(other).otherDurableAcks],[1,3],'receipt/sweep/completion acknowledgements are counted apart from slices');
 }
 // ---- epoch end: durable terminal facts only ---------------------------------------------------------------------------------------
 const claimedStreak={...claimedRow,streak_started_at:'2026-12-06T09:00:00.000Z'};
 const progress=obs([[run(),run({n_applied:2,updated_at:'2026-12-06T11:01:00.000Z'})]]);
 const end=Tel.epochEndEvent({claimed:claimedStreak,obs:{claimedAt:'2026-12-06T11:00:42.000Z',progress,end:{result:'handoff',at:'2026-12-06T11:09:00.000Z',observed:false}}});
 assert.deepEqual([end.event,end.transition,end.at,end.endObserved,end.class,end.stoppedBy,end.claimedAt,end.attemptStartedAt,end.workStartDelayMs],
  ['canonical_producer_epoch_end','handoff','2026-12-06T11:09:00.000Z',false,null,null,'2026-12-06T11:00:42.000Z','2026-12-06T11:00:50.000Z',8000]);
 assert.deepEqual([end.usefulProgress,end.firstDurableProgressAt,end.eid],[true,'2026-12-06T11:01:00.000Z',Tel.correlationKey(P,2)+':epoch_end']);
 assert.equal(end.streakOpenAtClaim,true);
 assert.ok(!('notice' in end)&&!('progressAdvanced' in end)&&!('endMark' in end),'no asserted notice, no "upper bound" progress, no end mark taken from a row the workflow never read');
 const stopEnd=Tel.epochEndEvent({claimed:claimedStreak,obs:{progress,end:{result:'stopped',at:'2026-12-06T11:09:00.000Z',class:'transient',stoppedBy:'producer_timeout',observed:true}}});
 assert.deepEqual([stopEnd.class,stopEnd.stoppedBy,stopEnd.endObserved,stopEnd.workStartDelayMs],['transient','producer_timeout',true,null],'the class and cause are those of the certifying row, not the claim');
 for(const result of ['dormant','not_owner','error',undefined]) assert.equal(Tel.epochEndEvent({claimed:claimedStreak,obs:{end:{result}}}),null,'no confirmed durable end, no event');
 assert.equal(Tel.epochEndEvent({claimed:claimedStreak,obs:{end:null}}),null);
 assert.equal(Tel.epochEndEvent({claimed:{...claimedStreak,owner_epoch:null},obs:{end:{result:'handoff'}}}),null);
 assert.equal(Tel.epochEndEvent({claimed:claimedStreak,obs:{end:{result:'handoff_unverified',at:null}}}).at,null,'a hand-off with an unknown durable time has no invented one');
 // bounded and privacy safe, schema and size, and actual redaction of well-formed unknown values
 const hostile=Tel.recoveryTransitionEvent({transition:'recover',before:{...stopped,stopped_by:'secret_customer_value_123',recovery_class:'film:1234'},after:pending});
 assert.equal(hostile.stoppedBy,null,'a regex-valid but unknown cause is dropped (an allowlist, not a pattern)');
 assert.equal(hostile.class,null,'an unknown class is dropped to unknown, never copied');
 const hostileEnd=Tel.epochEndEvent({claimed:claimedStreak,obs:{end:{result:'stopped',class:'weird',stoppedBy:'film_title_the_godfather',at:'2026-12-06T11:09:00.000Z'}}});
 assert.deepEqual([hostileEnd.class,hostileEnd.stoppedBy],[null,null]);
 const known=Tel.recoveryTransitionEvent({transition:'recover',before:{...stopped,stopped_by:'film_person_unavailable'},after:pending});
 assert.equal(known.stoppedBy,'film_person_unavailable','a classified run code is an allowed cause');
 for(const event of [e,t,n,c,end,stopEnd,withStreak]){
  const text=JSON.stringify(event);
  assert.ok(text.length<1100,'bounded: '+text.length);
  assert.ok(!text.includes(P),'no raw programme run id');
  for(const value of Object.values(event))assert.ok(value===null||['string','number','boolean'].includes(typeof value),'typed scalar fields only');
 }
 assert.equal(Tel.emitTelemetry(null),false);
 const lines=[];assert.equal(Tel.emitTelemetry(e,l=>lines.push(l)),true);assert.equal(JSON.parse(lines[0]).event,'canonical_producer_recovery_transition');
 assert.equal(Tel.emitTelemetry(e,()=>{throw new Error('sink down');}),false,'a failing sink is never an exception');
 assert.deepEqual([...Tel.RUN_STOP_CODES],Object.keys(RunLayer.ERROR_CLASSES).sort(),'the embedded run code list equals ERROR_CLASSES (drift guard)');
 // The allowlist is the stop codes the Producer can store: every literal chain stop code in the sources is in it.
 const sources=['workflow','chain','events','fence','run','driver','store'].map(name=>fs.readFileSync('src/canonical-producer-'+name+'.js','utf8')).join('\n');
 for(const literal of new Set(sources.match(/'producer_[a-z_0-9]+'/g))){
  const codeName=literal.slice(1,-1);
  if(codeName.endsWith('_'))continue;
  assert.ok(Tel.CHAIN_STOP_CODES.includes(codeName)||codeName in RunLayer.ERROR_CLASSES,'stop code '+codeName+' is allow-listed');
 }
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
  // old: the stored gate; new (ADR 0238 decision 5): the due function's notBefore (the stored gate is NULL unless a genuine Retry-After)
  const gate=label==='old'?stopped.next_attempt_at:e.notBefore;
  if(label==='new')assert.equal(stopped.next_attempt_at,null,'no stored hour-scale gate under the new schema');
  assert.ok(Number.isFinite(Date.parse(gate)),label+': a gate is reported');
  assert.equal(e.notBefore,gate);
  assert.equal(e.dueDelayMs,tick-Date.parse(gate));
  assert.equal(e.transitionAt,iso(tick));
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
  assert.equal(events[0].onsetToTransitionMs,tick-(expiry+Fence.CHAIN_BOUNDARY_MARGIN_MS));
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
  assert.deepEqual([events[0].transition,events[0].onsetSource,events[0].onsetAt,events[0].transitionAt],['relaunch','release',at(2),iso(tick)]);
 }
 // held: a capped transient chain is held, no transition, no event; an unrecoverable class is not restarted
 {
  const w=world(base);
  const claimed=await launchAndClaim(w);
  await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
  sqlite(w.file,"UPDATE canonical_producer_chain SET recovery_attempts="+Fence.CHAIN_RECOVERY_ATTEMPT_CAP+",revision=revision+1");
  const events=await capture(()=>reconcileProducerChain(w.env,{now:Date.parse(AT)+3*3600000,hold:false}));
  if(label==='old')assert.deepEqual(events,[],label+': a held chain emits no restart event');
  else assert.equal(events.length,1,label+': under the new schema the attempt count never holds a transient chain (ADR 0238 decision 5): '+JSON.stringify(events));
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
 assert.equal(counts[1],counts[0]+7,'the telemetry adds no statement; the new schema adds the ONE addressed run read the due function needs plus the revalidation reads before the first create (ADR 0238 decisions 5 and 7), plus the ONE Events write-admission read of the carrier (migration 0082, ADR 0240 decision 8) that the new chain contains and the old one does not. The extra published-EPG pin in that revalidation is the bound marker+contract pair; Discovery/Film-Person installed pins no longer add a sqlite_master inventory (AIR-903), measured 7 in total');
}

// ---- the REAL Workflow (real slices, hand-offs, replays) ---------------------------------------------------------------------------------
{
 const {producerWorld,driveChain,P:WP,AT:WAT,one:wone,rows:wrows,sqlite:wsqlite}=await import('./canonical-producer-budget-lib.mjs');
 const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
 const TELE=['canonical_producer_claimed','canonical_producer_epoch_end','canonical_producer_recovery_transition'];
 const grab=async fn=>{
  const out=[],log=console.log;
  console.log=line=>{try{const o=JSON.parse(line);if(TELE.includes(o?.event))out.push(o);}catch{}};
  try{await fn();}finally{console.log=log;}
  return out;
 };
 const cachedSteps=()=>{const cache=new Map();return {cache,do:async(name,fn)=>{if(cache.has(name))return cache.get(name);const value=name==='nonce'?crypto.randomUUID():await fn();cache.set(name,value);return value;}};};
 const checkShape=events=>{
  for(const event of events){
   const text=JSON.stringify(event);
   assert.ok(text.length<1100,'bounded '+text.length);
   assert.ok(!text.includes(WP),'no raw programme run id');
   for(const value of Object.values(event))assert.ok(value===null||['string','number','boolean'].includes(typeof value),'typed scalars only');
   assert.equal(event.v,Tel.TELEMETRY_SCHEMA_VERSION);
  }
 };

 // 1. A whole chain over several instances: committed useful slices then hand-offs then the completion. Exact first useful timestamp, durable end times, one claim and one end per epoch, unique eids.
 {
  const world=producerWorld();
  const events=await grab(async()=>{const out=await driveChain(world,{generation:10});assert.equal(out.last.state,'complete');});
  checkShape(events);
  const claims=events.filter(x=>x.event==='canonical_producer_claimed'),ends=events.filter(x=>x.event==='canonical_producer_epoch_end');
  assert.ok(claims.length>1&&claims.length===ends.length,'one claim and one end per epoch: '+claims.length+'/'+ends.length);
  assert.equal(new Set(events.map(x=>x.eid)).size,events.length,'every event identity is unique within the chain');
  assert.deepEqual(ends.map(x=>x.epoch),claims.map(x=>x.epoch));
  assert.deepEqual(ends.slice(0,-1).map(x=>x.transition),ends.slice(0,-1).map(()=>'handoff'));
  assert.equal(ends.at(-1).transition,'complete');
  const first=ends[0];
  assert.equal(first.progressObserved,true);
  assert.equal(first.usefulProgress,true,'the first epoch committed useful slices');
  assert.match(first.firstDurableProgressAt,/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  assert.ok(first.usefulEnd>first.usefulStart&&first.usefulStart===0,'U grew inside one (run, pass_no)');
  assert.equal(first.progressPassNo,1);
  assert.ok(first.sliceAcks>=1);
  assert.ok(Date.parse(first.firstDurableProgressAt)>=Date.parse(first.claimedAt)&&Date.parse(first.firstDurableProgressAt)<=Date.parse(first.at),'first progress lies between the claim and the hand-off');
  assert.ok(first.attemptStartedAt&&first.claimedAt&&first.workStartDelayMs>=0);
  // the durable end of the chain equals the stored completion row
  assert.equal(ends.at(-1).at,wone(world.file,'SELECT updated_at FROM canonical_producer_chain'),'the completion time is the stored one, not the summary clock');
  assert.equal(ends.at(-1).endObserved,false);
  for(const claim of claims)assert.deepEqual([claim.claimObserved,typeof claim.claimedAt],[false,'string'],'a fresh commit of the claim');
  // epoch 1's hand-off time is the stored time of the pending successor row (never the clock at the end)
  assert.equal(claims[1].admittedAt,ends[0].at,'the successor was admitted at the durable hand-off time the previous epoch reported');
  assert.ok(ends.every(x=>x.streakOpenAtClaim===false),'no streak on a clean chain');
  assert.ok(claims.every(x=>x.ledger==='new')&&ends.every(x=>x.ledger==='new'),'the fixture schema is the proven new one');
  assert.ok(ends.slice(1).every(x=>Number.isInteger(x.baselinePass)&&Number.isInteger(x.baselineMark)&&x.baselineGeneration===10),'a later epoch claims with the seeded baseline of 3.1');
  assert.ok(!events.some(x=>'notice' in x));
 }

 // 2. Fresh-memory replay: the instance dies at its hand-off write; the platform replays with the cached nonce and claim and fresh memory. The claim event is BYTE-IDENTICAL on re-emission (cached, no new clock),
 // the replayed work is an observed stop with unknown progress, and no event is built from a transition that was not confirmed.
 {
  const world=producerWorld();
  const {env}=world;
  const launched=await Chain.launchChain(env,{programmeRunId:WP,generation:10,at:WAT,nowMs:Date.parse(WAT)});
  const steps=cachedSteps();
  world.dieOn=list=>list.some(item=>/handoff_count=handoff_count\+1/.test(item?.text||''));
  const firstEvents=await grab(async()=>{const quiet=await runProducerWorkflow(env,{programmeRunId:WP,epoch:launched.epoch},steps,{hold:false});assert.deepEqual(quiet,{state:'dormant',code:'producer_stop_unverified'});});
  assert.deepEqual(firstEvents.map(x=>x.event),['canonical_producer_claimed'],'a dormant instance confirmed no durable end: a claim and nothing else');
  steps.cache.delete('work');world.dead=false;
  const second=await grab(async()=>{assert.deepEqual(await runProducerWorkflow(env,{programmeRunId:WP,epoch:1},steps,{hold:false}),{state:'stopped',code:'producer_work_replayed'});});
  checkShape(second);
  assert.equal(JSON.stringify(second[0]),JSON.stringify(firstEvents[0]),'the replayed claim is re-emitted byte-identical (same eid, same durable timestamps)');
  const end=second.find(x=>x.event==='canonical_producer_epoch_end');
  const stored=wrows(world.file,'SELECT stopped_by,recovery_class,updated_at FROM canonical_producer_chain')[0];
  assert.deepEqual([end.transition,end.stoppedBy,end.class,end.at,end.endObserved],['stopped','producer_work_replayed',stored.recovery_class,stored.updated_at,false],'the stop certified by the stored row: its cause, class and durable time');
  assert.deepEqual([end.progressObserved,end.usefulProgress,end.firstDurableProgressAt,end.sliceAcks],[false,null,null,null],'a replay did not observe the work: progress unknown, never false');
 }

 // 3. Same-memory step retry: the callback runs twice in one execution; ONE claim and ONE epoch end.
 {
  const world=producerWorld();
  const {env}=world;
  const launched=await Chain.launchChain(env,{programmeRunId:WP,generation:10,at:WAT,nowMs:Date.parse(WAT)});
  const steps=cachedSteps();
  world.dieOn=list=>list.some(item=>/handoff_count=handoff_count\+1/.test(item?.text||''));
  let retried=false;
  const retrying={cache:steps.cache,do:async(name,fn)=>{if(name!=='work'||retried)return steps.do(name,fn);retried=true;await fn();world.dead=false;return steps.do(name,fn);}};
  const events=await grab(async()=>{assert.deepEqual(await runProducerWorkflow(env,{programmeRunId:WP,epoch:launched.epoch},retrying,{hold:false}),{state:'stopped',code:'producer_work_replayed'});});
  assert.deepEqual(events.map(x=>x.event),['canonical_producer_claimed','canonical_producer_epoch_end'],'one claim, one end');
  assert.equal(events[1].stoppedBy,'producer_work_replayed');
 }

 // 4. A lost acknowledgement of the STOP: the stop commits and its reply is lost; the readback certifies it and the event is OBSERVED with the stored durable time and class.
 {
  const world=producerWorld();
  const launched=await Chain.launchChain(world.env,{programmeRunId:WP,generation:10,at:WAT,nowMs:Date.parse(WAT)});
  const steps=cachedSteps();
  world.dieOn=list=>list.some(item=>/handoff_count=handoff_count\+1/.test(item?.text||''));
  await runProducerWorkflow(world.env,{programmeRunId:WP,epoch:launched.epoch},steps,{hold:false});
  steps.cache.delete('work');world.dead=false;
  let lose=true;
  const lossy={...world.env,DB:new Proxy(world.env.DB,{get(db,prop){
   if(prop==='batch')return async list=>{const out=await db.batch(list);if(lose&&list.some(item=>/owner_state='stopped'/.test(item?.text||''))){lose=false;throw Object.assign(new Error('Network connection lost.'),{code:'producer_transport'});}return out;};
   const v=Reflect.get(db,prop,db);return typeof v==='function'?v.bind(db):v;}})};
  const events=await grab(async()=>{await runProducerWorkflow(lossy,{programmeRunId:WP,epoch:1},steps,{hold:false});});
  assert.equal(lose,false,'the stop reply was lost after its commit');
  const end=events.find(x=>x.event==='canonical_producer_epoch_end');
  const stored=wrows(world.file,'SELECT stopped_by,recovery_class,updated_at,owner_state FROM canonical_producer_chain')[0];
  assert.equal(stored.owner_state,'stopped');
  assert.deepEqual([end.transition,end.endObserved,end.at,end.class,end.stoppedBy],['stopped',true,stored.updated_at,stored.recovery_class,stored.stopped_by],'a stop certified by readback is observed, with the stored facts');
 }

 // 5. The hand-off whose successor cannot be created: the hand-off CAS is durable, the create fails -> `handoff_unverified`, with the stored durable time; a later replay of the predecessor attaches
 // (the read-only ensure branch) and emits nothing new.
 {
  const world=producerWorld();
  world.env.PRODUCER_WORKFLOW={create:async()=>{throw Object.assign(new Error('workflow unavailable'),{code:'workflow_unavailable'});}};
  const out={};
  const events=await grab(async()=>{out.value=await driveChain(world,{generation:10,maxInstances:1});});
  const end=events.find(x=>x.event==='canonical_producer_epoch_end');
  assert.ok(end,'the durable hand-off is observed even when the create failed');
  assert.equal(end.transition,'handoff_unverified');
  const row=wrows(world.file,'SELECT owner_epoch,owner_state,updated_at FROM canonical_producer_chain')[0];
  assert.deepEqual([row.owner_epoch,row.owner_state],[2,'pending'],'the hand-off committed');
  assert.equal(end.at,row.updated_at,'the stored time of the pending successor, not the clock at the end');
  checkShape(events);
  const replay=await grab(async()=>{await runProducerWorkflow(world.env,{programmeRunId:WP,epoch:1},{do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()},{hold:false});});
  assert.deepEqual(replay,[],'a predecessor replayed after its hand-off only attaches: no claim, no end event');
 }

 // 6. Receipt backlog (transport losses): stops and recoveries across epochs; every stop event carries an allowed cause and class, receipt/sweep acknowledgements are counted apart from slices.
 {
  const world=producerWorld({loseReceiptResponses:3});
  const events=await grab(async()=>{const out=await driveChain(world,{generation:10,recover:true});assert.equal(out.last.state,'complete');});
  checkShape(events);
  const stops=events.filter(x=>x.event==='canonical_producer_epoch_end'&&x.transition==='stopped');
  assert.ok(stops.length>=1,'the transport losses produced durable stops');
  for(const stop of stops){assert.ok(Tel.CHAIN_STOP_CODES.includes(stop.stoppedBy)||stop.stoppedBy in RunLayer.ERROR_CLASSES,'allowed cause '+stop.stoppedBy);assert.ok(['transient','receipt','authority','terminal','fail_closed','exhausted'].includes(stop.class));}
  for(const end of events.filter(x=>x.event==='canonical_producer_epoch_end'&&x.progressObserved))assert.ok(Number.isInteger(end.otherDurableAcks)&&end.otherDurableAcks>=0&&Number.isInteger(end.sliceAcks));
  assert.ok(new Set(events.map(x=>x.eid)).size<=events.length);
 }

 const lossyOn=(world,match,after)=>{
  const state={armed:true};
  const env={...world.env,DB:new Proxy(world.env.DB,{get(db,prop){
   if(prop==='batch')return async list=>{const out=await db.batch(list);if(state.armed&&list.some(item=>match.test(item?.text||''))){state.armed=false;if(after)after();throw Object.assign(new Error('Network connection lost.'),{code:'producer_transport'});}return out;};
   const v=Reflect.get(db,prop,db);return typeof v==='function'?v.bind(db):v;}})};
  return {env,state};
 };

 // 7. The FIRST useful slice commits and its reply is LOST: U advanced durably, the stop is certified, and the event reports UNKNOWN progress (never an observed absence, no first-progress time).
 {
  const world=producerWorld();
  const launched=await Chain.launchChain(world.env,{programmeRunId:WP,generation:10,at:WAT,nowMs:Date.parse(WAT)});
  const {env,state}=lossyOn(world,/SET cursor_kind='/);
  const events=await grab(async()=>{await runProducerWorkflow(env,{programmeRunId:WP,epoch:launched.epoch},{do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()},{hold:false});});
  assert.equal(state.armed,false,'the first slice batch committed and lost its reply');
  const u=Number(wone(world.file,'SELECT n_applied+n_noop+n_kept FROM canonical_producer_run'));
  assert.ok(u>0,'U advanced durably in SQLite ('+u+')');
  const end=events.find(x=>x.event==='canonical_producer_epoch_end');
  assert.ok(end,'the certified stop is observed: '+JSON.stringify(events.map(x=>x.event)));
  assert.equal(end.transition,'stopped');
  assert.deepEqual([end.usefulProgress,end.firstDurableProgressAt,end.sliceAcks,end.usefulStart,end.usefulEnd],[null,null,0,null,null],'unknown, not an observed absence');
  assert.ok(end.uncertainSlices>=1);
 }

 // 8. Same-memory step retry with time advancing: the attempt record stays the ORIGINAL attempt (start no later than its own first progress); the retried callback does not overwrite it.
 {
  const world=producerWorld();
  const {env}=world;
  const launched=await Chain.launchChain(env,{programmeRunId:WP,generation:10,at:WAT,nowMs:Date.parse(WAT)});
  const steps=cachedSteps();
  world.dieOn=list=>list.some(item=>/handoff_count=handoff_count\+1/.test(item?.text||''));
  let retried=false;
  const retrying={cache:steps.cache,do:async(name,fn)=>{if(name!=='work'||retried)return steps.do(name,fn);retried=true;await fn();world.dead=false;await new Promise(resolve=>setTimeout(resolve,25));return steps.do(name,fn);}};
  const events=await grab(async()=>{await runProducerWorkflow(env,{programmeRunId:WP,epoch:launched.epoch},retrying,{hold:false});});
  const end=events.find(x=>x.event==='canonical_producer_epoch_end');
  assert.equal(end.stoppedBy,'producer_work_replayed');
  assert.equal(end.usefulProgress,true,'the first execution acknowledged useful slices; the retried callback keeps those facts');
  assert.ok(end.firstDurableProgressAt&&end.attemptStartedAt&&end.claimedAt);
  assert.ok(Date.parse(end.claimedAt)<=Date.parse(end.attemptStartedAt)&&Date.parse(end.attemptStartedAt)<=Date.parse(end.firstDurableProgressAt),'claim <= ORIGINAL attempt start <= first progress, in that order');
  assert.ok(Date.parse(end.firstDurableProgressAt)<=Date.parse(end.at),'first progress precedes the stored stop');
 }

 // 9. A lost hand-off acknowledgement whose successor is ALREADY CLAIMED when read back: the stored `updated_at` is the successor's claim time, not the hand-off time: the time is null, the end is observed.
 {
  const world=producerWorld();
  const launched=await Chain.launchChain(world.env,{programmeRunId:WP,generation:10,at:WAT,nowMs:Date.parse(WAT)});
  const {env,state}=lossyOn(world,/handoff_count=handoff_count\+1/,()=>wsqlite(world.file,"UPDATE canonical_producer_chain SET owner_state='active',claim_nonce='ffffffff-ffff-ffff-ffff-ffffffffffff',revision=revision+1,updated_at='2026-12-07T09:00:00.000Z'"));
  const events=await grab(async()=>{await runProducerWorkflow(env,{programmeRunId:WP,epoch:launched.epoch},{do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()},{hold:false});});
  assert.equal(state.armed,false,'the hand-off committed and lost its reply');
  const end=events.find(x=>x.event==='canonical_producer_epoch_end');
  assert.ok(end,'a durable hand-off is observed: '+JSON.stringify(events.map(x=>x.event)));
  assert.ok(['handoff','handoff_unverified'].includes(end.transition));
  assert.deepEqual([end.at,end.endObserved],[null,true],'the claimed successor row proves no hand-off time: unknown, observed');
 }

 // 10. A CACHED work result replayed in fresh memory (the instance died after its work step): the end and progress cached with the work result are re-emitted identically (same eid, same durable facts).
 {
  const world=producerWorld();
  const launched=await Chain.launchChain(world.env,{programmeRunId:WP,generation:10,at:WAT,nowMs:Date.parse(WAT)});
  let epoch=launched.epoch,steps,result,first;
  for(let guard=0;guard<50;guard++){
   steps=cachedSteps();
   first=await grab(async()=>{result=await runProducerWorkflow(world.env,{programmeRunId:WP,epoch},steps,{hold:false});});
   if(result.state==='handoff'){epoch=result.epoch;continue;}
   break;
  }
  assert.equal(result.state,'complete');
  const replay=await grab(async()=>{assert.equal((await runProducerWorkflow(world.env,{programmeRunId:WP,epoch},steps,{hold:false})).state,'complete');});
  const pick=list=>JSON.stringify(list.filter(x=>x.event==='canonical_producer_epoch_end'||x.event==='canonical_producer_claimed'));
  assert.equal(pick(replay),pick(first),'a replay of cached claim and work re-emits the identical events');
  const end=replay.find(x=>x.event==='canonical_producer_epoch_end');
  assert.deepEqual([end.transition,end.progressObserved],['complete',true],'the cached work observation survived the replay');
 }
 void wsqlite;
}

console.log('canonical-producer-telemetry: typed bounded events at confirmed transitions only (recover, takeover, claim, epoch end, streak notice), unknown is null, no raw id, no new statement, no event for a replay, a held chain, a lost CAS or a failing sink, old and new schema');
