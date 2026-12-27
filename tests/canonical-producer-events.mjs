// AIR-594 / ADR 0208 (Accepted, option B). Canonical Producer outcome reports: the outcome row is written LAST and asserted in the same D1 batch as the
// transition (pass, stop, in-flight supersede, fenced held), on the real migrations in SQLite and the real Workflow and reconcile; the schema probe (absent,
// active, inconsistent, unreadable); indefinite retention; the bounded, fair, idempotent drain to the R2 Events Log; the Monitor fact; the Events screen.
import {LEDGER_PROBE_SQL,proofGatedRecoverable} from '../src/canonical-producer-fence.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopyOf,migrationNames} from './schema-template.mjs';
import {makeBucket} from './ratings-harness.mjs';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Store from '../src/canonical-producer-store.js';
import * as Events from '../src/canonical-producer-events.js';
import {deliverProducerOutcomes,reconcileProducerChain,runProducerWorkflow} from '../src/canonical-producer-workflow.js';
import {scoped} from '../scripts/bundle-scope.mjs';

const H=3600000,iso=ms=>new Date(ms).toISOString();
const AT='2026-11-25T08:00:00.000Z',T0=Date.parse(AT);
// AIR-642: the real Workflow stamps its terminal batch with the wall clock (`new Date()`), and that time is the outcome's `at` and first `next_attempt_at`;
// the reconciles below drain at fixed instants (T0+H, ...). Run this process on a clock that starts at AT and advances in real time, so a row the Workflow
// writes is due at T0+H on any day and at any hour, exactly as when the test is run at AT. Elapsed time (budgets, timeouts) stays real.
{
 const Real=Date,offset=T0-Real.now();
 globalThis.Date=class extends Real{constructor(...args){super(...(args.length?args:[Real.now()+offset]));}static now(){return Real.now()+offset;}};
}
const P='run-p',SHA='a'.repeat(64);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-producer-outcome-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const tryWrite=(file,text)=>sqliteSync(['-bail',file],{input:text,encoding:'utf8'});
const files=migrationNames();
// The templates below stop at 38 and 37 by number, so a later migration (0039 and on, AIR-600) never changes what this file tests.
assert.ok(files.includes('0038_canonical_producer_outcome.sql'),'0038 is in the chain');
function template(upTo){
 const file=path.join(root,'t-'+upTo+'.sqlite');
 migratedCopyOf(file,files.filter(name=>Number(name.slice(0,4))<=upTo));
 return file;
}
const T38=template(38),T37=template(37);
let n=0;
function database(base=T38){
 const file=path.join(root,'c-'+(n++)+'.sqlite');
 fs.copyFileSync(base,file);
 sqlite(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;");
 publish(file,P,10);
 return file;
}
function publish(file,programmeRunId,generation){
 sqlite(file,"INSERT OR IGNORE INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('"+programmeRunId+"','published','"+AT+"','"+SHA+"','"+AT+"');"+
  "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+programmeRunId+"',generation="+generation+" WHERE id=1;");
}
// The sealed EPG documents of one published run (one Film), and the receipt baseline the Producer needs: the real Workflow then completes a pass.
function seedPass(file,{lid=null}={}){
 const empty='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
 const id=lid||'tmdb_1';
 sqlite(file,"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+AT+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+empty+"','"+empty+"','"+AT+"');"+
  "INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('run-p','programme',0,'{\"films\":[{\"id\":\""+id+"\",\"title\":\"A\"}]}'),('run-p','watchlist',0,'{\"films\":[{\"id\":\""+id+"\",\"title\":\"A\"}]}');"+
  "INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run-p','watchlist',0,'"+id+"'),('run-p','programme',0,'"+id+"')");
}
const outcomes=file=>rows(file,'SELECT * FROM canonical_producer_outcome ORDER BY id');
const chainOf=(file,p=P)=>rows(file,"SELECT * FROM canonical_producer_chain WHERE programme_run_id='"+p+"'")[0];
const setChain=(file,sets,p=P)=>sqlite(file,'UPDATE canonical_producer_chain SET '+sets+",revision=revision+1 WHERE programme_run_id='"+p+"'");
const envOf=(file,bucket=makeBucket(),created=[])=>({DB:d1Standin(file),BUCKET:bucket,PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}});
const step=nonce=>({do:(name,fn)=>name==='nonce'?Promise.resolve(nonce):fn()});
const items=bucket=>[...bucket.records.keys()].filter(key=>key.startsWith('events/items/')).sort();
const itemOf=(bucket,id)=>{const key=items(bucket).find(k=>k.endsWith('-'+id+'.json'));return key?bucket.value(key):null;};
const id=(outcome,k,p=P)=>Events.outcomeId(p,outcome,k);
async function claimed(env,{nonce='bbbbbbbb-0000-0000-0000-000000000000',generation=10,outcomes=true}={}){
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation,at:AT,nowMs:T0});
 const owned=await Chain.claimChain(env,{programmeRunId:P,epoch:launched.chain.owner_epoch,instanceId:launched.chain.owner_instance,nonce,generation,revision:launched.chain.revision,at:AT,nowMs:T0});
 return {kind:'chain',programmeRunId:P,epoch:owned.chain.owner_epoch,nonce,inputGeneration:generation,revision:owned.chain.revision,outcomes};
}

// ---- 1. Schema: shape, indefinite retention, immutable payload, one-way delivery, marker fence -----------------------------
{
 assert.equal(rows(T38,'SELECT version FROM schema_contract WHERE id=1')[0].version,38);
 const file=database();
 const insert=(over='')=>"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at"+over;
 sqlite(file,insert(") VALUES ('canonical_producer-x-e1-stopped','run-p',10,'stopped',1,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"')"));
 assert.notEqual(tryWrite(file,insert(") VALUES ('canonical_producer-x-e2-stopped','run-p',10,'stopped',2,'"+AT+"',0,'delivered',0,'"+AT+"','"+AT+"')")).status,0,'birth shape: pending only');
 assert.match(tryWrite(file,"DELETE FROM canonical_producer_outcome").stderr,/canonical_producer_outcome_delete/,'no row is ever deleted');
 assert.match(tryWrite(file,"UPDATE canonical_producer_outcome SET at='2026-11-25T09:00:00.000Z'").stderr,/canonical_producer_outcome_immutable/,'the frozen payload never changes');
 assert.match(tryWrite(file,"UPDATE canonical_producer_outcome SET input_generation=11").stderr,/canonical_producer_outcome_immutable/);
 sqlite(file,"UPDATE canonical_producer_outcome SET state='delivered',delivered_at='"+AT+"',attempts=1");
 assert.match(tryWrite(file,"UPDATE canonical_producer_outcome SET state='pending',delivered_at=NULL").stderr,/canonical_producer_outcome_delivery/,'delivered stays delivered');
 assert.match(tryWrite(file,"UPDATE canonical_producer_outcome SET attempts=0").stderr,/canonical_producer_outcome_delivery/,'attempts never fall');
 assert.notEqual(tryWrite(file,insert(",stopped_by) VALUES ('canonical_producer-x-e3-stopped','run-p',10,'stopped',3,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"','Bad Code')")).status,0,'codes only');
 assert.notEqual(tryWrite(file,insert(",n_applied) VALUES ('canonical_producer-x-e4-stopped','run-p',10,'stopped',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',3)")).status,0,'no counters without a run');
 sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 assert.match(tryWrite(file,insert(") VALUES ('canonical_producer-x-e5-stopped','run-p',10,'stopped',5,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"')")).stderr,/canonical_producer_not_open/,'writes only at d1/open');
 // A version-37 database refuses nothing but another 0038, and 0038 refuses anything but a complete 37.
 const wrong=path.join(root,'wrong.sqlite');fs.copyFileSync(template(36),wrong);
 const refused=tryWrite(wrong,fs.readFileSync('migrations/0038_canonical_producer_outcome.sql','utf8'));
 assert.notEqual(refused.status,0);assert.equal(rows(wrong,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='canonical_producer_outcome'")[0].n,0,'refused before any table');
 // Indefinite retention in code too: no statement in src deletes an outcome row.
 for(const name of fs.readdirSync('src').filter(f=>f.endsWith('.js')))assert.doesNotMatch(fs.readFileSync('src/'+name,'utf8'),/DELETE\s+FROM\s+canonical_producer_outcome/i,name+' deletes no outcome row');
}

// ---- 2. Probe ----------------------------------------------------------------------------------------------------------------
{
 assert.equal(await Events.readOutcomeSchema({DB:d1Standin(database())}),'active');
 assert.equal(await Events.readOutcomeSchema({DB:d1Standin(database(T37))}),'absent','version 37 without the table is the proven absent schema');
 const odd=database(T37);sqlite(odd,'CREATE TABLE canonical_producer_outcome (id TEXT)');
 await assert.rejects(()=>Events.readOutcomeSchema({DB:d1Standin(odd)}),error=>error.code==='producer_outcome_schema_invalid','a table without its version is inconsistent, never absent');
 await assert.rejects(()=>Events.readOutcomeSchema({DB:{prepare:()=>{throw new Error('d1 down');}}}),error=>error.code==='producer_outcome_schema_unreadable','a failed read is never absent');
 // Review of 076c24d5, P1: a missing schema contract row is NOT an old version (SQLite answers NULL and Number(null) would be 0).
 const noContract=database(T37);sqlite(noContract,'DELETE FROM schema_contract');
 await assert.rejects(()=>Events.readOutcomeSchema({DB:d1Standin(noContract)}),error=>error.code==='producer_outcome_schema_invalid','no contract row is invalid, never absent');
 const noContract38=database();sqlite(noContract38,'DELETE FROM schema_contract');
 await assert.rejects(()=>Events.readOutcomeSchema({DB:d1Standin(noContract38)}),error=>error.code==='producer_outcome_schema_invalid');
 // Pure verdicts: a NULL or text version, a non-integer, an old version with a stray index or trigger.
 for(const row of [null,{version:null,version_type:'null',objects:0},{version:'37',version_type:'text',objects:0},{version:37.5,version_type:'real',objects:0},{version:37,version_type:'integer',objects:1}])
  assert.equal(Events.outcomeSchemaVerdict(row),'invalid',JSON.stringify(row));
 assert.equal(Events.outcomeSchemaVerdict({version:37,version_type:'integer',objects:0}),'absent');
 // A version-38 schema with a malformed outbox (a missing trigger, a missing index, a table without its columns) follows the fault path, never normal work.
 for(const damage of ['DROP TRIGGER canonical_producer_outcome_no_delete','DROP TRIGGER canonical_producer_outcome_immutable','DROP INDEX canonical_producer_outcome_pending']){
  const bad=database();sqlite(bad,damage);
  await assert.rejects(()=>Events.readOutcomeSchema({DB:d1Standin(bad)}),error=>error.code==='producer_outcome_schema_invalid',damage);
 }
 const thin=database(T37);sqlite(thin,"CREATE TABLE canonical_producer_outcome (id TEXT PRIMARY KEY) STRICT;UPDATE schema_contract SET version=38 WHERE id=1");
 await assert.rejects(()=>Events.readOutcomeSchema({DB:d1Standin(thin)}),error=>error.code==='producer_outcome_schema_invalid','a version-38 table without its columns, index and triggers is malformed');
 // Eligibility at the stop includes the epoch cap: a stop in the last epoch can never be restarted (restart answers producer_chain_epoch_cap, never held).
 const caps={attempts:5,windowMs:24*H,epochCap:64};
 assert.equal(Events.stopRecovery({recoveryClass:'transient',attempts:0,at:AT,epoch:63,caps}),'eligible');
 assert.equal(Events.stopRecovery({recoveryClass:'transient',attempts:0,at:AT,epoch:64,caps}),'owner','no epoch left: needs the owner, no promise');
 assert.equal(Events.stopRecovery({recoveryClass:'authority',attempts:0,at:AT,epoch:64,caps}),'owner');
}

// ---- 3. The real Workflow: passed (last in the completion batch) and a stop before any run row ---------------------------------
{
 const file=database();seedPass(file);
 const env=envOf(file);
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 const result=await runProducerWorkflow(env,{programmeRunId:P,epoch:1},step('33333333-3333-3333-3333-333333333333'),{hold:false});
 assert.equal(result.state,'complete');
 const [row]=outcomes(file);
 const run=rows(file,"SELECT * FROM canonical_producer_run WHERE origin='epg'")[0];
 assert.equal(row.id,id('passed',10));assert.equal(row.outcome,'passed');assert.equal(row.state,'delivered','published at the transition, without a reconcile');assert.equal(row.attempts,1);
 assert.equal(row.at,run.completed_at,'the row reads the completion time the run update just wrote');
 assert.equal(row.open_at_completion,run.open_at_completion,'and the open count, written in the same batch before it');
 assert.deepEqual([row.run_recorded,row.unit_count,row.n_applied+row.n_noop+row.n_kept+row.n_failed],[1,run.unit_count,run.n_applied+run.n_noop+run.n_kept+run.n_failed]);
 assert.equal(row.owner_epoch,1);
 assert.ok(Date.parse(row.at)>=T0&&Date.parse(row.at)<T0+H&&row.next_attempt_at===row.at,'the Workflow ran on the test clock: its row is due before the T0+H reconcile');
 // Already delivered at the transition; the hourly ticks write nothing more.
 const bucket=env.BUCKET;
 await reconcileProducerChain(env,{now:T0+H,hold:false});
 const event=itemOf(bucket,row.id);
 assert.ok(event,'delivered to events/items/');assert.equal(event.outcome,'passed');assert.equal(event.remaining,0);assert.equal(event.at,row.at);
 assert.equal(outcomes(file)[0].state,'delivered');
 const before=bucket.writes().length;
 for(const hour of [2,3])await reconcileProducerChain(env,{now:T0+hour*H,hold:false});
 assert.equal(bucket.writes().length,before,'a lasting complete state writes nothing more');
 assert.equal(outcomes(file).length,1,'kept, not deleted');
}
{
 // An unresolved Letterboxd lid stops the chain while the plan is formed: no run row yet, so the counters are NULL, never 0; fail_closed needs the owner.
 const file=database();seedPass(file,{lid:'lidx'});
 const env=envOf(file);
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 const result=await runProducerWorkflow(env,{programmeRunId:P,epoch:1},step('44444444-4444-4444-4444-444444444444'),{hold:false});
 assert.equal(result.state,'stopped');assert.equal(result.code,'producer_identity_unresolved');
 const [row]=outcomes(file);
 assert.equal(row.id,id('stopped',1));assert.equal(row.run_recorded,0);
 assert.deepEqual([row.unit_count,row.n_applied,row.n_failed,row.pass_no],[null,null,null,null]);
 assert.equal(row.stopped_by,'producer_identity_unresolved');assert.equal(row.recovery_class,'fail_closed');assert.equal(row.recovery,'eligible');
 const event=Events.outcomeEvent(row);assert.equal(event.runRecorded,false);assert.equal(event.processed,null);assert.equal(event.remaining,null);
}

// ---- 4. A stop with a run row; eligibility at the stop; a later held at the current revision (once); owner stops get no held ---
{
 const file=database(),env=envOf(file);
 const fence=await claimed(env);
 env.producerFence=fence;
 const opened=await Store.openEpgRun(env,{runKey:'epg:run-p:10',sourceGeneration:'run-p:10',fingerprint:SHA,units:[{kind:'film_facts',id:'film:tmdb:1'},{kind:'film_facts',id:'film:tmdb:2'}],at:AT});
 await Store.commitSlice(env,{run:opened.run,next:{cursor_kind:'film_facts',cursor_id:'film:tmdb:1'},counts:{applied:1},at:AT});
 // The streak started 23 h 55 min before the stop: eligible AT THE STOP, though the 24 h window closes minutes later.
 setChain(file,"streak_started_at='"+iso(T0-(24*60-5)*60000)+"'");
 fence.revision=chainOf(file).revision;
 await Chain.stopChain(env,{fence,revision:fence.revision,at:AT,stoppedBy:'producer_cas_lost'});
 let [row]=outcomes(file);
 assert.equal(row.id,id('stopped',1));assert.equal(row.recovery,'eligible','eligible at the stop, never promised');
 assert.deepEqual([row.run_recorded,row.unit_count,row.n_applied,row.pass_no],[1,2,1,1]);
 const stopEvent=Events.outcomeEvent(row);assert.equal(stopEvent.remaining,1);
 // The reconcile one hour later: the window is over, recoverChain holds it. One held row, fenced at the current revision, written once.
 const out=await reconcileProducerChain(env,{now:T0+H,hold:false});
 assert.equal(out.held,1);assert.equal(chainOf(file).owner_state,'stopped','held, not resumed');
 assert.equal(outcomes(file).find(r=>r.outcome==='held').id,id('held',1));
 for(const hour of [2,3])await reconcileProducerChain(env,{now:T0+hour*H,hold:false});
 assert.equal(outcomes(file).filter(r=>r.outcome==='held').length,1,'stable identity: one held row however many ticks');
 const heldEvent=itemOf(env.BUCKET,id('held',1));assert.ok(heldEvent);assert.equal(heldEvent.recovery,'owner');
 // A held insert guarded by a revision that moved writes nothing (the fence), and its absence is not an error of the batch.
 const file2=database(),env2=envOf(file2);
 const f2=await claimed(env2);
 await Chain.stopChain(env2,{fence:f2,revision:f2.revision,at:AT,stoppedBy:'producer_transport'});
 const stale={...chainOf(file2)};setChain(file2,"updated_at='"+AT+"'");
 await assert.rejects(()=>Chain.recordHeldOutcome(env2,{chain:stale,at:iso(T0+H)}),'a stale revision fails the guarded batch');
 assert.equal(outcomes(file2).filter(r=>r.outcome==='held').length,0);
 // A stop that needed the owner from the start (attempts used up) gets no held report.
 const file3=database(),env3=envOf(file3);
 const f3=await claimed(env3);
 setChain(file3,'recovery_attempts=5');f3.revision=chainOf(file3).revision;
 await Chain.stopChain(env3,{fence:f3,revision:f3.revision,at:AT,stoppedBy:'producer_transport'});
 assert.equal(outcomes(file3)[0].recovery,'owner');
 await reconcileProducerChain(env3,{now:T0+H,hold:false});
 assert.equal(outcomes(file3).filter(r=>r.outcome==='held').length,0,'an owner stop is already the last word');
}

// ---- 5. Supersede: in flight (one row, pre-state kept), complete or stopped (none); atomicity both ways -----------------------
{
 const file=database(),env=envOf(file);
 const fence=await claimed(env);
 env.producerFence=fence;
 const opened=await Store.openEpgRun(env,{runKey:'epg:run-p:10',sourceGeneration:'run-p:10',fingerprint:SHA,units:[{kind:'film_facts',id:'film:tmdb:1'},{kind:'film_facts',id:'film:tmdb:2'},{kind:'film_facts',id:'film:tmdb:3'}],at:AT});
 await Store.commitSlice(env,{run:opened.run,next:{cursor_kind:'film_facts',cursor_id:'film:tmdb:1'},counts:{noop:1},at:AT});
 publish(file,'run-q',11);
 const out=await reconcileProducerChain(env,{now:T0+H,hold:false});
 assert.equal(out.supersede,1);assert.equal(chainOf(file).owner_state,'superseded');
 const [row]=outcomes(file).filter(r=>r.outcome==='superseded');
 assert.equal(row.id,id('superseded',1));assert.equal(row.prior_state,'active');assert.equal(row.at,iso(T0+H));assert.equal(row.recovery,'none');
 const event=itemOf(env.BUCKET,row.id);assert.equal(event.priorState,'active');assert.deepEqual([event.processed,event.remaining],[1,2]);
}
{
 // A complete chain of an older run is superseded without a row (its outcome row already exists, or it ended before activation).
 {
  const file=database(),env=envOf(file);
  await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
  setChain(file,"owner_state='complete'");
  publish(file,'run-q',11);
  await reconcileProducerChain(env,{now:T0+H,hold:false});
  assert.equal(chainOf(file).owner_state,'superseded');
  assert.equal(outcomes(file).length,0,'complete: no superseded row');
 }
}
// AIR-1095: a stopped chain of an older run is never resumed (every tick acts on the published run only), so the reconcile supersedes it, clearing `stopped_by`
// (the CHECK `stopped_by IS NULL OR owner_state='stopped'` refuses the row otherwise) only on the proven immutable `stopped` outcome row of the same (P, epoch, cause).
{
 const realStop=async stoppedBy=>{
  const file=database(),env=envOf(file);
  const fence=await claimed(env);
  await Chain.stopChain(env,{fence,revision:fence.revision,at:AT,stoppedBy});
  return {file,env};
 };
 // Open chains of the older run only (the tick also launches the chain of the newly published run).
 const openChains=file=>rows(file,"SELECT *,"+LEDGER_PROBE_SQL+" AS ledger_schema FROM canonical_producer_chain WHERE programme_run_id='"+P+"'").filter(row=>['pending','active','released'].includes(row.owner_state)||(row.owner_state==='stopped'&&['transient','receipt','authority'].includes(row.recovery_class))||proofGatedRecoverable(row)).length;
 // Every stop class of an older run becomes terminal in one normal tick; the stop cause stays in the outcome row and no further event is added.
 for(const [code,recovery,open] of [['producer_identity_unresolved','fail_closed',1],['producer_transport','transient',1],['producer_budget_infeasible','fail_closed',0]]){
  const {file,env}=await realStop(code);
  assert.deepEqual([chainOf(file).recovery_class,openChains(file)],[recovery,open],code+': before');
  publish(file,'run-q',11);
  const out=await reconcileProducerChain(env,{now:T0+H,hold:false});
  assert.deepEqual([out.supersede,out.skipped],[1,0],code);
  assert.deepEqual([chainOf(file).owner_state,chainOf(file).stopped_by,openChains(file)],['superseded',null,0],code);
  assert.deepEqual(outcomes(file).map(r=>[r.outcome,r.stopped_by]),[['stopped',code]],code+': the stop row is the preserved evidence; no superseded or held row');
  const again=await reconcileProducerChain(env,{now:T0+2*H,hold:false});
  assert.equal(again.supersede,0,code+': terminal');
 }
 // Not touched: the published run's own stop (still legitimately restartable) and any stop whose cause is not proven preserved.
 const cases=[
  ['published run, proof-gated stop','producer_identity_unresolved',()=>{},'stopped'],
  ['published run, proof-gated stop, newer generation (held)','producer_identity_unresolved',file=>publish(file,P,11),'stopped'],
  ['published run, transient stop, newer generation','producer_transport',file=>publish(file,P,11),'pending'],
  ['published run, transient stop','producer_transport',()=>{},'pending'],
 ];
 for(const [name,code,arrange,state] of cases){
  const {file,env}=await realStop(code);
  arrange(file);
  const out=await reconcileProducerChain(env,{now:T0+H,hold:false});
  assert.equal(out.supersede,0,name);assert.equal(chainOf(file).owner_state,state,name);
 }
 for(const [name,evidence] of [['no outcome row',null],['outcome row of another cause','producer_transport'],['outcome row of another epoch','epoch']]){
  const file=database(),env=envOf(file);
  await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
  setChain(file,"owner_state='stopped',stopped_by='producer_identity_unresolved',recovery_class='fail_closed'");
  if(evidence){const epoch=evidence==='epoch'?2:1,cause=evidence==='epoch'?'producer_identity_unresolved':evidence;
   sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,stopped_by,state,attempts,next_attempt_at,created_at) VALUES ('"+id('stopped',epoch)+"','run-p',10,'stopped',"+epoch+",'"+AT+"',0,'"+cause+"','pending',0,'"+AT+"','"+AT+"')");}
  publish(file,'run-q',11);
  const out=await reconcileProducerChain(env,{now:T0+H,hold:false});
  assert.deepEqual([out.supersede,out.skipped],[0,1],name);
  assert.deepEqual([chainOf(file).owner_state,chainOf(file).stopped_by],['stopped','producer_identity_unresolved'],name+': the only durable cause is never erased');
 }
 // The run is published again between the tick's read and its write: the pinned publication rolls the supersede back.
 {
  const {file,env}=await realStop('producer_identity_unresolved');
  publish(file,'run-q',11);
  const real=env.DB.batch.bind(env.DB);
  env.DB.batch=async statements=>{publish(file,P,12);return real(statements);};
  const out=await reconcileProducerChain(env,{now:T0+H,hold:false});
  assert.deepEqual([out.supersede,out.skipped],[0,1]);assert.equal(chainOf(file).owner_state,'stopped');
 }
}
{
 // Unknown commit: the batch commits and the reply is lost. The chain and its row committed together; the next tick delivers it.
 const file=database(),env=envOf(file);
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 publish(file,'run-q',11);
 const real=env.DB.batch.bind(env.DB);let lose=true;
 env.DB.batch=async statements=>{const out=await real(statements);if(lose&&statements.length>=4){lose=false;throw new Error('network: reply lost');}return out;};
 const first=await reconcileProducerChain(env,{now:T0+H,hold:false});
 assert.equal(first.skipped,1,'the reconcile saw a failure');
 assert.equal(chainOf(file).owner_state,'superseded');
 assert.equal(outcomes(file).filter(r=>r.outcome==='superseded').length,1,'the outcome committed with the supersede: no window');
 env.DB.batch=real;
 await reconcileProducerChain(env,{now:T0+2*H,hold:false});
 assert.ok(itemOf(env.BUCKET,id('superseded',1)),'delivered by a later tick');
}
{
 // A conflicting row already under that id: the insert fails and rolls the supersede back; the chain stays as it was.
 const file=database(),env=envOf(file);
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,prior_state,state,attempts,next_attempt_at,created_at) VALUES ('"+id('superseded',1)+"','run-p',10,'superseded',1,'"+AT+"',0,'pending','pending',0,'"+AT+"','"+AT+"')");
 publish(file,'run-q',11);
 await reconcileProducerChain(env,{now:T0+H,hold:false});
 assert.equal(chainOf(file).owner_state,'pending','an invariant failure is never committed silently');
}
{
 // A failed stop batch (the outcome insert refused) rolls the stop back: the chain stays active and follows the existing fenced recovery (lease, takeover).
 const file=database(),env=envOf(file);
 const fence=await claimed(env);
 sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('"+id('stopped',1)+"','run-p',10,'stopped',1,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"')");
 await assert.rejects(()=>Chain.stopChain(env,{fence,revision:fence.revision,at:AT,stoppedBy:'producer_transport'}));
 assert.equal(chainOf(file).owner_state,'active');
}

// ---- 5b. Review of 076c24d5, P2: `passed` takes the passed run's own completion time on both completion paths, and requires a passed run ------------------
{
 const file=database(),env=envOf(file);
 const fence=await claimed(env);
 env.producerFence=fence;
 const opened=await Store.openEpgRun(env,{runKey:'epg:run-p:10',sourceGeneration:'run-p:10',fingerprint:SHA,units:[{kind:'film_facts',id:'film:tmdb:1'}],at:AT});
 await Store.commitSlice(env,{run:opened.run,next:{cursor_kind:'film_facts',cursor_id:'film:tmdb:1'},counts:{applied:1},at:AT});
 // The completion path itself, at a clock T+7 min: the row's `at` is the run's completed_at (the same batch writes both).
 const run=rows(file,"SELECT * FROM canonical_producer_run WHERE run_key='epg:run-p:10'")[0];
 const closeAt=iso(T0+7*60000);
 await Store.commitPassComplete(env,{run,openAtCompletion:0,at:closeAt});
 let [row]=outcomes(file);
 assert.equal(row.at,closeAt);assert.equal(row.at,rows(file,"SELECT completed_at FROM canonical_producer_run")[0].completed_at);
}
{
 // The already_complete path: the run passed earlier (T+5 min, here written by a batch without the chain completion), the chain closes later (T+40 min).
 // The report is dated by the run's completion, never by the chain closure; the closure is only its enqueue time.
 const file=database(),env=envOf(file);
 const fence=await claimed(env);
 env.producerFence={...fence,outcomes:false};
 const opened=await Store.openEpgRun(env,{runKey:'epg:run-p:10',sourceGeneration:'run-p:10',fingerprint:SHA,units:[],at:AT});
 const passedAt=iso(T0+5*60000);
 sqlite(file,"UPDATE canonical_producer_run SET pass_state='passed',applied_generation=source_generation,open_at_completion=0,completed_at='"+passedAt+"',updated_at='"+passedAt+"',revision=revision+1 WHERE run_key='epg:run-p:10'");
 fence.revision=chainOf(file).revision;
 const closeAt=iso(T0+40*60000);
 await Chain.completeChain(env,{fence,revision:fence.revision,at:closeAt});
 const [row]=outcomes(file);
 assert.equal(row.at,passedAt,'dated by the passed run, not by the chain closure');
 assert.equal(row.created_at,closeAt,'enqueued at the closure');
 assert.equal(Events.outcomeEvent(row).durationMs,5*60000,'the duration is the run\'s own');
 void opened;
}
{
 // A completion whose run is NOT passed: the passed insert selects nothing, `changes()=1` fails the batch, and the chain is not completed.
 const file=database(),env=envOf(file);
 const fence=await claimed(env);
 env.producerFence=fence;
 await Store.openEpgRun(env,{runKey:'epg:run-p:10',sourceGeneration:'run-p:10',fingerprint:SHA,units:[],at:AT});
 fence.revision=chainOf(file).revision;
 await assert.rejects(()=>Chain.completeChain(env,{fence,revision:fence.revision,at:iso(T0+H)}));
 assert.equal(chainOf(file).owner_state,'active','a pass is never reported or committed without its passed run');
 assert.equal(outcomes(file).length,0);
}

// ---- 6. Activation boundaries: absent schema (today), inconsistent and unreadable probes -------------------------------------
{
 const file=database(T37);seedPass(file);
 const env=envOf(file);
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 assert.equal((await runProducerWorkflow(env,{programmeRunId:P,epoch:1},step('55555555-5555-5555-5555-555555555555'),{hold:false})).state,'complete','before the apply: the same pass, no outcome');
 publish(file,'run-q',11);
 const out=await reconcileProducerChain(env,{now:T0+H,hold:false});
 assert.equal(out.outcomes,'absent');assert.equal(out.supersede,1);assert.equal(items(env.BUCKET).length,0,'nothing reported before activation');
}
{
 const file=database(T37);sqlite(file,'CREATE TABLE canonical_producer_outcome (id TEXT)');seedPass(file);
 const env=envOf(file);
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 const result=await runProducerWorkflow(env,{programmeRunId:P,epoch:1},step('66666666-6666-6666-6666-666666666666'),{hold:false});
 assert.deepEqual([result.state,result.code],['stopped','producer_outcome_schema_invalid'],'an inconsistent schema stops the chain on the record');
 assert.equal(chainOf(file).recovery_class,'fail_closed');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_run")[0].n,0,'no work ran');
}
{
 // A version-38 database whose outbox lost a trigger: the Workflow stops the chain on the record (fail_closed) before any work; the reconcile supersedes no in-flight
 // chain and drains nothing. (A missing schema contract row is refused even earlier: the Film/Person marker read fails closed before any launch, claim or batch;
 // the probe itself reads it as invalid, section 2.)
 for(const damage of ['DROP TRIGGER canonical_producer_outcome_no_delete','DROP INDEX canonical_producer_outcome_pending']){
  const file=database();seedPass(file);sqlite(file,damage);
  const env=envOf(file);
  await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
  const result=await runProducerWorkflow(env,{programmeRunId:P,epoch:1},step('88888888-8888-8888-8888-888888888888'),{hold:false});
  assert.deepEqual([result.state,result.code],['stopped','producer_outcome_schema_invalid'],damage);
  assert.equal(rows(file,'SELECT COUNT(*) AS n FROM canonical_producer_run')[0].n,0,damage+': no work ran');
  const file2=database();sqlite(file2,damage);
  const env2=envOf(file2);
  await Chain.launchChain(env2,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
  publish(file2,'run-q',11);
  const out=await reconcileProducerChain(env2,{now:T0+H,hold:false});
  assert.equal(out.outcomes,'producer_outcome_schema_invalid',damage);assert.equal(out.supersede,0);assert.equal(chainOf(file2).owner_state,'pending',damage+': not superseded without its outcome');
 } const noContract=database();sqlite(noContract,'DELETE FROM schema_contract');
 await assert.rejects(()=>Chain.launchChain(envOf(noContract),{programmeRunId:P,generation:10,at:AT,nowMs:T0}),error=>error.code==='film_person_unavailable','no contract row: the marker refuses first');
}
{
 const file=database();seedPass(file);
 const env=envOf(file);
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 const prepare=env.DB.prepare.bind(env.DB);
 env.DB.prepare=sql=>{if(/sqlite_master/.test(sql)&&/canonical_producer_outcome/.test(sql))throw new Error('d1 down');return prepare(sql);};
 const before=chainOf(file);
 const result=await runProducerWorkflow(env,{programmeRunId:P,epoch:1},step('77777777-7777-7777-7777-777777777777'),{hold:false});
 assert.deepEqual([result.state,result.code],['error','producer_outcome_schema_unreadable']);
 const after=chainOf(file);
 assert.equal(after.owner_state,'active','claimed, then nothing: the lease lapses and the reconcile takes it over');
 assert.equal(after.revision,before.revision+1,'only the claim was written');
 // The reconcile with an unreadable probe never supersedes an in-flight chain (its outcome could not be written), and drains nothing.
 publish(file,'run-q',11);
 const out=await reconcileProducerChain(env,{now:T0+H,hold:false});
 assert.equal(out.outcomes,'producer_outcome_schema_unreadable');assert.equal(out.supersede,0);assert.equal(chainOf(file).owner_state,'active');
 env.DB.prepare=prepare;
 await reconcileProducerChain(env,{now:T0+2*H,hold:false});
 assert.equal(chainOf(file).owner_state,'superseded','the next readable tick supersedes it with its outcome');
 assert.equal(outcomes(file).filter(r=>r.outcome==='superseded').length,1);
}

// ---- 7. Delivery: journal outage, fairness, lost response, bounded drain -----------------------------------------------------
{
 const file=database(),env=envOf(file),bucket=env.BUCKET;
 const add=(epoch,at)=>sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,stopped_by,recovery_class,recovery,state,attempts,next_attempt_at,created_at) VALUES ('"+id('stopped',epoch)+"','run-p',10,'stopped',"+epoch+",'"+at+"',0,'producer_transport','transient','eligible','pending',0,'"+at+"','"+at+"')");
 for(let e=1;e<=10;e++)add(e,iso(T0+e*60000));
 // The journal refuses epoch 1 only: it moves one hour back, the others are delivered in order, at most 8 per tick.
 bucket.hooks.beforePut=async key=>{if(key.includes(id('stopped',1)))throw new Error('journal down');};
 let stats=await Events.drainOutcomes(env,{nowMs:T0+H});
 assert.deepEqual([stats.taken,stats.delivered,stats.failed],[8,7,1]);
 let row1=outcomes(file).find(r=>r.id===id('stopped',1));
 assert.equal(row1.state,'pending');assert.equal(row1.attempts,1);assert.equal(row1.next_attempt_at,iso(T0+2*H));
 stats=await Events.drainOutcomes(env,{nowMs:T0+H+60000});
 assert.deepEqual([stats.taken,stats.delivered],[2,2],'the failing row is not due again yet, so it cannot starve the rest');
 bucket.hooks.beforePut=null;
 stats=await Events.drainOutcomes(env,{nowMs:T0+2*H});
 assert.equal(stats.delivered,1);
 assert.equal(outcomes(file).every(r=>r.state==='delivered'),true);assert.equal(items(bucket).length,10);
 // A lost response: the journal wrote the object, the caller saw an error. The next try finds the key (create-only) and counts it delivered; one item.
 add(11,iso(T0+3*H));
 const realPut=bucket.put.bind(bucket);let once=true;
 bucket.put=async(k,v,o)=>{const r=await realPut(k,v,o);if(once&&k.startsWith('events/items/')){once=false;throw new Error('reply lost');}return r;};
 stats=await Events.drainOutcomes(env,{nowMs:T0+3*H});
 bucket.put=realPut;
 assert.equal(stats.delivered,1);assert.equal(items(bucket).filter(k=>k.includes(id('stopped',11))).length,1);
 // A replayed drain (the delivered row already moved) writes no second item.
 const before=items(bucket).length;
 await Events.drainOutcomes(env,{nowMs:T0+4*H});
 assert.equal(items(bucket).length,before);
 assert.equal(outcomes(file).length,11,'every row kept');
}

// ---- 7b. AIR-1108: a passed outcome with a recorded run, nothing applied, nothing failed and nothing open is not news: acknowledged without an Event, never owed again ----
{
 const file=database(),env=envOf(file),bucket=env.BUCKET;
 const add=(epoch,applied,failed,recorded)=>sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,n_applied,n_failed,open_at_completion,state,attempts,next_attempt_at,created_at) VALUES ('"+id('passed',epoch)+"','run-p',10,'passed',"+epoch+",'"+AT+"',"+recorded+","+(recorded?applied:'NULL')+","+(recorded?failed:'NULL')+","+(recorded?0:'NULL')+",'pending',0,'"+AT+"','"+AT+"')");
 add(1,0,0,1);add(2,1,0,1);add(3,0,1,1);add(4,0,0,0);
 const stats=await Events.drainOutcomes(env,{nowMs:T0+H});
 assert.deepEqual([stats.taken,stats.suppressed,stats.delivered,stats.failed],[4,1,3,0]);
 const quiet={outcome:'passed',run_recorded:1,n_applied:0,n_failed:0};
 assert.equal(Events.outcomeHasNews({...quiet,open_at_completion:0}),false);
 for(const open_at_completion of [null,undefined,1])assert.equal(Events.outcomeHasNews({...quiet,open_at_completion}),true,'unknown or open is news: '+open_at_completion);
 assert.equal(items(bucket).some(k=>k.includes(id('passed',1))),false);assert.equal(items(bucket).length,3,'a change, a failure and an unrecorded run stay news');
 assert.equal(outcomes(file).every(r=>r.state==='delivered'),true);
 assert.equal((await Events.readOutcomeDelivery({DB:d1Standin(file)})).pending,0,'nothing owed');
 assert.equal((await Events.drainOutcomes(env,{nowMs:T0+2*H})).taken,0,'never retried');assert.equal(items(bucket).length,3);
}

// ---- 7c. Delivery at the transition (ADR 0208, amendment of 2026-12-26) ------------------------------------------------------
{
 // A journal outage at the stop: the Producer result is unchanged, the row is left untouched (no attempt, no backoff), and the next hourly step delivers it though no reconcile runs.
 const file=database();seedPass(file,{lid:'lidx'});
 const env=envOf(file),bucket=env.BUCKET;
 await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 bucket.hooks.beforePut=async key=>{if(key.startsWith('events/items/'))throw new Error('journal down');};
 const result=await runProducerWorkflow(env,{programmeRunId:P,epoch:1},step('55555555-5555-5555-5555-555555555555'),{hold:false});
 assert.equal(result.state,'stopped');
 const [row]=outcomes(file);
 assert.deepEqual([row.state,row.attempts,row.next_attempt_at],['pending',0,row.at]);
 bucket.hooks.beforePut=null;
 await deliverProducerOutcomes(env,{now:T0+H,hold:false});
 assert.equal(itemOf(bucket,row.id).at,row.at,'the Event carries the time of the stop');
 assert.equal(outcomes(file)[0].state,'delivered');
}
{
 // The first pass after a stop is news even when it changed nothing; the next quiet pass is not.
 const file=database(),env=envOf(file),bucket=env.BUCKET;
 const add=(outcome,k,at)=>sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,n_applied,n_failed,open_at_completion,state,attempts,next_attempt_at,created_at) VALUES ('"+id(outcome,k)+"','run-p',10,'"+outcome+"',"+k+",'"+at+"',1,0,0,0,'pending',0,'"+at+"','"+at+"')");
 add('stopped',1,AT);add('passed',2,iso(T0+1000));add('passed',3,iso(T0+2000));
 const stats=await Events.drainOutcomes(env,{nowMs:T0+H});
 assert.deepEqual([stats.delivered,stats.suppressed],[2,1]);
 assert.ok(itemOf(bucket,id('passed',2)));assert.equal(itemOf(bucket,id('passed',3)),null);
 assert.equal(itemOf(bucket,id('passed',2)).resumed,true);assert.equal('resumed' in itemOf(bucket,id('stopped',1)),false);
}
{
 // A pass with changes that ends a stop says so too; a failed stop lookup publishes without the claim.
 for(const lookup of ['read','down']){
  const file=database(),env=envOf(file),bucket=env.BUCKET;
  const add=(outcome,k,at,applied)=>sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,n_applied,n_failed,open_at_completion,state,attempts,next_attempt_at,created_at) VALUES ('"+id(outcome,k)+"','run-p',10,'"+outcome+"',"+k+",'"+at+"',1,"+applied+",0,0,'pending',0,'"+at+"','"+at+"')");
  add('stopped',1,AT,0);add('passed',2,iso(T0+1000),4);
  if(lookup==='down'){const real=env.DB.prepare.bind(env.DB);env.DB.prepare=text=>{if(/FROM canonical_producer_outcome s WHERE/.test(text))throw new Error('down');return real(text);};}
  assert.equal((await Events.drainOutcomes(env,{nowMs:T0+H})).delivered,2);
  const item=itemOf(bucket,id('passed',2));
  assert.equal(item.resumed,lookup==='read'?true:undefined);
 }
}

// ---- 8. The Monitor fact: visibility only ------------------------------------------------------------------------------------
{
 const file=database();
 assert.deepEqual(await Events.readOutcomeDelivery({DB:d1Standin(file)}),{active:true,readable:true,pending:0,oldestPendingAt:null});
 sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('"+id('stopped',1)+"','run-p',10,'stopped',1,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"')");
 assert.deepEqual(await Events.readOutcomeDelivery({DB:d1Standin(file)}),{active:true,readable:true,pending:1,oldestPendingAt:AT});
 assert.deepEqual(await Events.readOutcomeDelivery({DB:d1Standin(database(T37))}),{active:false,readable:true,pending:null,oldestPendingAt:null});
 assert.equal((await Events.readOutcomeDelivery({DB:{prepare:()=>{throw new Error('down');}}})).readable,false);
 const {evaluateCanonicalProducer}=await import('../src/domain/monitor-policy.js');
 const base={held:false,readable:true,label:'run-p:10',coverage:0,repair:{open:false,state:null},run:{passState:'passed',sourceGeneration:'run-p:10',appliedGeneration:'run-p:10'},chain:{ownerState:'complete'}};
 const plain=evaluateCanonicalProducer(base,T0),seen=evaluateCanonicalProducer({...base,outcomeDelivery:{active:true,readable:true,pending:4,oldestPendingAt:AT}},T0);
 assert.equal(seen.state,plain.state);assert.deepEqual(seen.issues,plain.issues,'pending deliveries never change the verdict');
 assert.deepEqual(seen.facts.outcomeDelivery,{active:true,readable:true,pending:4,oldestPendingAt:AT},'shown as a fact');
}

// ---- 9. The Events screen ------------------------------------------------------------------------------------------------------
{
 const app=fs.readFileSync('public/app.js','utf8'),html=fs.readFileSync('public/index.html','utf8');
 const ctx=vm.createContext({URL,URLSearchParams,Set,Map,Date,Intl,document:{querySelector:()=>null,querySelectorAll:()=>[]},window:{location:{href:'https://iptv.example/'}}});
 vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+'\n'+app.replace(/init\(\);\s*$/,''),ctx);
 const status=event=>vm.runInContext('eventPresentationStatus('+JSON.stringify(event)+')',ctx);
 const card=event=>{ctx.ev=event;return vm.runInContext('eventHTML(ev)',ctx);};
 const rowOf=over=>({id:'canonical_producer-x-g10-passed',programme_run_id:'4562e2d8-14f7-4497-a4d7-270e0a975fe9',input_generation:10,outcome:'passed',owner_epoch:3,at:'2026-11-25T08:55:00.000Z',run_recorded:1,pass_no:1,unit_count:10,
  n_applied:5,n_noop:3,n_kept:2,n_failed:0,open_at_completion:0,run_created_at:'2026-11-25T07:10:00.000Z',stopped_by:null,recovery_class:null,recovery:null,prior_state:null,
  handoff_count:2,takeover_count:1,relaunch_count:0,reopen_count:0,rebase_count:0,recovery_attempts:0,...over});
 const base=Events.outcomeEvent(rowOf({}));
 assert.equal(status(base),'success');
 assert.equal(status({...base,failed:1}),'warning');assert.equal(status({...base,openResults:2}),'warning');assert.equal(status({...base,failed:null}),'warning');
 const stop=Events.outcomeEvent(rowOf({outcome:'stopped',run_recorded:0,pass_no:null,unit_count:null,n_applied:null,n_noop:null,n_kept:null,n_failed:null,open_at_completion:null,run_created_at:null,stopped_by:'producer_cas_lost',recovery_class:'transient',recovery:'eligible'}));
 assert.equal(status(stop),'interrupted');assert.equal(status({...stop,recovery:'owner'}),'error');assert.equal(status({...stop,recovery:null}),'warning');
 assert.equal(status({...stop,outcome:'held',recovery:'owner'}),'error');assert.equal(status({...base,outcome:'superseded'}),'interrupted');assert.equal(status({...base,outcome:'mystery'}),null);
 let h=card(base);
 assert.match(h,/Обновлено 5 записей каталога<\/p><p class="event-line">Проверено 10 за 1 ч 45 мин</);assert.match(h,/<dt>Обработано<\/dt><dd>10<\/dd>/);assert.match(h,/<dt>Поколение программы<\/dt><dd>10 · проход 1<\/dd>/);assert.match(h,/<dt>Длительность<\/dt><dd>1 ч 45 мин<\/dd>/);assert.doesNotMatch(h,/фильм/i);
 h=card(stop);
 assert.match(h,/Запуск может продолжиться сам — об итоге придёт отдельное сообщение\. Если раньше выйдет новая программа, он не продолжится и сообщения не будет\./);assert.doesNotMatch(h,/Это не обещание/);
 assert.match(h,/<dt>Обработано<\/dt><dd>неизвестно<\/dd>/);assert.match(h,/<code>producer_cas_lost<\/code>/);
 h=card({...stop,outcome:'held',recovery:'owner'});assert.match(h,/Автоматический повтор обновления каталога не состоялся/);assert.match(h,/event-status-error/);
 for(const variant of [base,{...base,failed:2},{...base,openResults:3},{...base,failed:null,openResults:null},stop,{...stop,recovery:'owner'},{...stop,recovery:null},{...stop,outcome:'held',recovery:'owner'},{...base,outcome:'superseded'},{...base,outcome:'mystery'}]){const text=card(variant);assert.match(text,/<p class="event-title">[^<]*(Обновление каталога|обновления каталога|записей каталога)/,'every outcome title uses the product name');assert.doesNotMatch(text,/[Оо]богащени/,'no «Обогащение» in the Canonical Producer card');}
 h=card({...stop,reason:'<img src=x onerror=1>',recoveryClass:'<script>',chain:{epoch:'<b>'},unitCount:'7'});
 assert.doesNotMatch(h,/<img|<script|<b>|onerror/);assert.match(h,/<dt>Единиц в плане<\/dt><dd>неизвестно<\/dd>/);
 assert.ok(vm.runInContext("eventMatchesFilters({type:'canonical_producer',outcome:'held',recovery:'owner'},'canonical_producer','error')",ctx));
 assert.equal(vm.runInContext("withEventType('/events?result=error','canonical_producer')",ctx),'/events?result=error&type=canonical_producer');
 assert.match(html,/data-event-type="canonical_producer" aria-pressed="false">Каталог</);
 const repaired=Events.outcomeEvent(rowOf({outcome:'repaired',n_recovered_sources:2,n_recovered_films:1,n_remaining_sources:0,n_remaining_child_blocked:0,n_coverage_open:3}));
 assert.equal(repaired.coverageOpen,3);assert.equal(status(repaired),'warning');
 const bare=Events.outcomeEvent(rowOf({outcome:'repaired'}));
 assert.equal(bare.recoveredSources,null,'a pre-migration row has no counter columns and still renders');
 assert.equal(status(Events.outcomeEvent(rowOf({outcome:'repaired',n_coverage_open:0}))),'success');
 const unknown=Events.outcomeEvent(rowOf({outcome:'not_a_known_outcome'}));
 assert.equal(unknown.hold,'unknown_outcome');assert.equal(status(unknown),'warning');
 assert.match(card(unknown),/Неизвестный исход/);assert.match(card(repaired),/Открыто покрытие/);
 assert.equal(Events.outcomeId('run-p','repaired',4),Events.outcomeId('run-p','repaired',4));
 assert.ok(String(Events.outcomeId('run-p','repaired',4)).endsWith('-e4-repaired'));
 assert.throws(()=>Events.outcomeInsert({id:'x',outcome:'repaired',at:'2026-11-25T08:55:00.000Z',programmeRunId:'run-p',epoch:4,state:'complete'}),error=>error.code==='film_person_invalid');
 const {deriveRepairState,evaluateCanonicalProducer}=await import('../src/domain/monitor-policy.js');
 const {CHAIN_EPOCH_CAP}=await import('../src/canonical-producer-fence.js');
 assert.equal(CHAIN_EPOCH_CAP,64,'monitor-policy repeats CHAIN_EPOCH_CAP because the Worker scope cannot import it');
 const old='2026-11-20T00:00:00.000Z',now=Date.parse('2026-11-25T08:55:00.000Z');
 assert.equal(deriveRepairState({open:1,epoch:64,oldestAt:old,now,epochCap:64}).state,'exhausted');
 assert.equal(deriveRepairState({open:1,epoch:3,oldestAt:old,lastSettleAt:null,now,epochCap:64}).state,'stalled');
 assert.equal(deriveRepairState({open:1,epoch:3,oldestAt:old,lastSettleAt:'2026-11-25T08:00:00.000Z',now,epochCap:64}).state,'open');
 const passed={held:false,readable:true,label:'run-p:10',coverage:1,repair:{open:true,state:'open',phaseA:1,phaseB:0},run:{passState:'passed',sourceGeneration:'run-p:10',appliedGeneration:'run-p:10'},chain:{ownerState:'complete'}};
 assert.equal(evaluateCanonicalProducer(passed,now).facts.status,'partial');
 assert.equal(evaluateCanonicalProducer({...passed,coverage:0,repair:{open:false,state:null}},now).facts.status,'current');
 assert.equal(evaluateCanonicalProducer({...passed,repair:{open:true,state:'exhausted',phaseA:1,phaseB:0}},now).facts.status,'repair_exhausted');
 assert.equal(evaluateCanonicalProducer({...passed,coverage:null,repair:{open:null,state:null}},now).facts.status,'coverage_unknown');
 assert.equal(evaluateCanonicalProducer({...passed,coverage:'nope',repair:{open:0,state:null}},now).facts.status,'coverage_unknown');
 const barePass={held:false,readable:true,label:'run-p:10',run:{passState:'passed',sourceGeneration:'run-p:10',appliedGeneration:'run-p:10'},chain:{ownerState:'complete'}};
 assert.equal(evaluateCanonicalProducer(barePass,now).facts.status,'coverage_unknown','an exact pass with neither count is not current');
 assert.equal(evaluateCanonicalProducer({...passed,coverage:0,repair:{open:true,state:'open',phaseA:1,phaseB:0}},now).facts.status,'partial','open repair with a zero coverage count is not current');
 const stalledRun=evaluateCanonicalProducer({...passed,coverage:1,run:{passState:'passing',sourceGeneration:'run-p:10',appliedGeneration:null},sinceAt:'2026-11-20T00:00:00.000Z'},now);
 assert.equal(stalledRun.facts.status,'stalled');
 assert.equal(stalledRun.facts.repair,'open','repair stays visible when the run is not passed');
 const unknownHold=evaluateCanonicalProducer({...passed,coverage:null,repair:{open:null}},now,{key:'canonical_producer_no_progress',metrics:{sinceAt:'2026-11-20T00:00:00.000Z'}});
 assert.equal(unknownHold.facts.status,'coverage_unknown');
 assert.ok(unknownHold.issues.some(item=>item.key==='canonical_producer_no_progress'),'unknown coverage does not clear the open incident');
 const {countOrNull}=await import('../src/canonical-producer-store.js');
 assert.equal(countOrNull(true),null);
 assert.equal(countOrNull(false),null);
 assert.equal(countOrNull(' 0'),null);
 assert.equal(countOrNull('0'),0);
 assert.equal(countOrNull(0),0);
 const stopped=evaluateCanonicalProducer({...passed,coverage:2,repair:{open:true,state:'stalled',phaseA:1,phaseB:1},settlement:{recoveredSources:3,recoveredFilms:null,unannounced:1,unannouncedOlder:2},chain:{ownerState:'stopped',stoppedBy:'producer_identity_unresolved',recoveryClass:'identity'}},now);
 assert.equal(stopped.facts.status,'blocked','a global stop wins over a current or partial reading');
 assert.equal(stopped.facts.repair,'stalled','the repair diagnostic stays visible beside the stop');
 assert.equal(stopped.facts.recoveredFilms,null);
 assert.equal(deriveRepairState({open:null,now,epochCap:64}).open,null);
}
// ---- 10. Stage M drain: repaired and an unknown outcome are each delivered once, create-only --------------------------------
{
 const file=database();
 sqlite(file,"ALTER TABLE canonical_producer_outcome ADD COLUMN n_recovered_sources INTEGER; ALTER TABLE canonical_producer_outcome ADD COLUMN n_recovered_films INTEGER; ALTER TABLE canonical_producer_outcome ADD COLUMN n_remaining_sources INTEGER; ALTER TABLE canonical_producer_outcome ADD COLUMN n_remaining_child_blocked INTEGER; ALTER TABLE canonical_producer_outcome ADD COLUMN n_coverage_open INTEGER;");
 const repaired=id('repaired',1),mystery=id('mystery',1);
 sqlite(file,"PRAGMA ignore_check_constraints=ON; INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,n_recovered_sources,n_recovered_films,n_remaining_sources,n_remaining_child_blocked,n_coverage_open) VALUES ('"+repaired+"','run-p',10,'repaired',4,'"+AT+"',1,'pending',0,'"+AT+"','"+AT+"',2,1,0,0,0),('"+mystery+"','run-p',10,'mystery',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',NULL,NULL,NULL,NULL,NULL)");
 const bucket=makeBucket(),env=envOf(file,bucket);
 const first=await Events.drainOutcomes(env,{nowMs:T0+H});
 assert.equal(first.delivered,2);
 assert.equal(itemOf(bucket,repaired).outcome,'repaired');
 assert.equal(itemOf(bucket,repaired).recoveredSources,2);
 assert.equal(itemOf(bucket,mystery).outcome,'unknown');
 assert.equal(itemOf(bucket,mystery).hold,'unknown_outcome');
 const puts=bucket.log.filter(item=>item.op==='put'&&String(item.key).startsWith('events/items/')).length;
 const second=await Events.drainOutcomes(env,{nowMs:T0+2*H});
 assert.equal(second.taken,0,'a delivered repaired row is not retried');
 assert.equal(bucket.log.filter(item=>item.op==='put'&&String(item.key).startsWith('events/items/')).length,puts,'create-only: the replay writes no second object');
}
console.log('canonical-producer-events: the outcome row commits last and asserted in the batch of its pass, stop, in-flight supersede or fenced held (null counters before a run), an absent schema writes none and an unreadable or inconsistent one fails closed, rows are kept forever and immutable, and the drain delivers each once, fairly and boundedly; the Monitor fact and the Events card follow');
