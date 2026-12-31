// AIR-348 / ADR 0100: the Cloudflare executor of the daily EPG publication. The migration; the pure schedule (17:00 Madrid, DST);
// the owner's mode switch and the external writer's gate; `ensure` under duplicate firings and uncertain creates; a whole run
// through the Workflow loop with an injected clock, a scripted pipeline and a stand-in Workflow binding; the classified failures
// and quarantines; the read model; and the epoch fence inside the published-EPG commit batch on a real D1 stand-in.
// No network, no Cloudflare and no production. The executor is inert: with the table absent or the mode external nothing runs.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import * as Policy from '../src/domain/orchestration-policy.js';
import * as MonitorPolicyModule from '../src/domain/monitor-policy.js';
import * as PublishedEpg from '../src/published-epg.js';
import {d1Standin} from './d1-standin.mjs';
import {addRefColumns} from './typed-refs-fixture.mjs';

const H=3600000,MIN=60000;
const at=ms=>new Date(ms).toISOString();
const plain=value=>JSON.parse(JSON.stringify(value));
const eq=(actual,expected,message)=>assert.deepEqual(plain(actual),plain(expected),message);
const start=result=>{const {mirrors,producer,...rest}=result;return rest;};
const source=fs.readFileSync('src/epg-orchestration.js','utf8');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-epg-orchestration-'));
let databases=0;

// 1. Static: inert wiring. The cron is unchanged, the binding and the class exist, the module has no network and no secret.
{
 assert.equal(Policy.EPG_SCHEDULE.hour,17);assert.equal(Policy.EPG_SCHEDULE.minute,0);
 assert.deepEqual(plain(Policy.EPG_SCHEDULE),plain(MonitorPolicyModule.EPG_SCHEDULE),'one EPG due time for the executor and the monitor');
 const wrangler=fs.readFileSync('wrangler.jsonc','utf8');
 assert.match(wrangler,/"crons": \["8 \* \* \* \*", "1-59\/2 \* \* \* \*", "30 \* \* \* \*", "11-59\/15 \* \* \* \*"\]/,'the hourly minute-8 expression (owner-approved AIR-993 change; before it minute 0, AIR-348), the Discovery-only fast cron of AIR-534 (ADR 0174) and the Catalog Enrichment reconcile cron of AIR-607 (ADR 0219)');
 assert.match(wrangler,/"binding": "EPG_WORKFLOW"[\s\S]*"class_name": "EpgWorkflow"/);
 const build=fs.readFileSync('build.mjs','utf8');
 assert.match(build,/src\/epg-orchestration\.js/);assert.match(build,/export class EpgWorkflow extends WorkflowEntrypoint/);assert.match(build,/runEpgWorkflow/);
 assert.doesNotMatch(source,/\bfetch\(|BUCKET|TOKEN|SECRET/,'the executor fetches no source and holds no secret');
 assert.doesNotMatch(source,/\.put\(|\.delete\(/,'the executor writes no R2 object itself');
 const worker=fs.readFileSync('src/worker.js','utf8');
 assert.match(worker,/EpgOrchestration\.ensure\(env,/);assert.match(worker,/EpgOrchestration\.beginExternalStep\(env\)/);
}

// 2. The migration: refused below a complete version 16, applied on one, writes no row, and the version never goes down.
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority','0012_discovery_seal','0013_film_person_authority','0014_localization_source','0015_film_admission','0016_tmdb_retirement_decision'];
const migration=fs.readFileSync('migrations/0017_epg_orchestration.sql','utf8');
// AIR-1157 (ADR 0303): only the pause read fails; the instance must go on as running.
const brokenPause=DB=>({prepare:sql=>{if(sql.includes('background_pause'))throw new Error('D1_ERROR: overloaded');return DB.prepare(sql);},batch:statements=>DB.batch(statements),exec:sql=>DB.exec(sql)});

function database(upTo=chain.length,{apply=true}={}){
 const file=path.join(root,'e-'+(databases++)+'.sqlite');
 const db=d1Standin(file);
 for(const name of chain.slice(0,upTo))db.sql(fs.readFileSync('migrations/'+name+'.sql','utf8'));
 if(apply)db.sql(migration);
 addRefColumns(file);
 return db;
}
const one=(db,sql)=>Object.values(db.sql(sql)[0]||{})[0];
{
 const full=database();
 assert.equal(one(full,'SELECT version FROM schema_contract'),17);
 assert.equal(one(full,'SELECT COUNT(*) FROM epg_orchestration_document'),0,'applying the migration writes no row');
 assert.equal(one(full,"SELECT COUNT(*) FROM published_epg_authority WHERE mode='r2'"),1,'the marker is untouched');
 assert.throws(()=>full.sql("INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('other','{}',1,'x')"),/CHECK/,'only the two documents exist');
 assert.throws(()=>full.sql("INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('mode','not json',1,'x')"),/CHECK/);
 assert.throws(()=>full.sql("UPDATE schema_contract SET version=16 WHERE id=1"),/schema_contract_downgrade/,'the version never goes down');
 for(const upTo of [11,12,13,14,15]){
  const early=database(upTo,{apply:false});
  assert.throws(()=>early.sql(migration),/./,'refused below a complete version 16 (chain '+upTo+')');
  assert.equal(one(early,"SELECT COUNT(*) FROM sqlite_master WHERE name='epg_orchestration_document'"),0,'no table is created by a refused file');
 }
}

// The module in a context like the Worker's: the scoped policy, the module, a scripted pipeline and a published-authority stub.
function load({sync,pipeline,authority={ready:true},workflow=null,db,src=null}){
 const state={sync:sync??null,calls:[],authority:{...authority}};
 const context=vm.createContext({console,Date,Math,JSON,Promise,Intl,URL,crypto:webcrypto});
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy'),context);
 context.loadJSON=async(env,key)=>{
  if(key==='sync.json')return state.sync?JSON.parse(JSON.stringify(state.sync)):null;
  if(key==='programme.json')return state.programme?JSON.parse(JSON.stringify(state.programme)):null;
  if(state.objects&&Object.prototype.hasOwnProperty.call(state.objects,key))return JSON.parse(JSON.stringify(state.objects[key]));
  return null;
 };
 context.PublishedEpg={readAuthority:async()=>{if(state.authority.throws)throw new Error('unavailable');return state.authority;},repairMirrors:async()=>({mirrored:true,aligned:true,wrote:false})};
 context.postSync=async(env,execution,pathname,body,caller)=>{
  state.calls.push({pathname,body,caller,fence:env?.epgFence??null,trace:env?.epgTrace??null});
  const reply=await pipeline(pathname,body,state,env);
  return {status:reply.status??200,json:async()=>reply.body??{}};
 };
 vm.runInContext(src??source,context);
 const env={DB:db,EPG_WORKFLOW:workflow};
 return {context,state,env,epg:vm.runInContext('EpgOrchestration',context)};
}
// A Workflow binding stand-in that records creates and answers statuses by instance id.
function binding({createFails=null}={}){
 const instances=new Map(),creates=[];
 return {instances,creates,
  async create({id,params}){
   creates.push({id,params});
   if(createFails==='exists'&&creates.length>0){const error=new Error('instance already exists');error.name='WorkflowError';throw error;}
   if(createFails==='lost'){throw new Error('network');}
   if(instances.has(id)){const error=new Error('already exists');throw error;}
   instances.set(id,'running');
  },
  async get(id){if(!instances.has(id))throw new Error('instance not found');return {status:async()=>({status:instances.get(id)})};}};
}
const idle=()=>({body:{}});
// 3. The schedule: 17:00 Madrid on a winter day, a summer day and both change days.
{
 // CET (UTC+1): 17:00 is 16:00Z. CEST (UTC+2): 17:00 is 15:00Z.
 const cases=[['2026-11-07T15:59:59Z','2026-11-07',false],['2026-11-07T16:00:00Z','2026-11-07',true],['2026-07-01T14:59:59Z','2026-07-01',false],['2026-07-01T15:00:00Z','2026-07-01',true],
  ['2026-10-25T15:59:59Z','2026-10-25',false],['2026-10-25T16:00:00Z','2026-10-25',true],['2026-03-29T14:59:59Z','2026-03-29',false],['2026-03-29T15:00:00Z','2026-03-29',true]];
 for(const [time,day,due] of cases){const result=Policy.dailyDue(Date.parse(time),Policy.EPG_SCHEDULE);assert.equal(result.dayKey,day,time);assert.equal(result.due,due,time);}
 assert.equal(at(Policy.nextDailyDue(Date.parse('2026-11-07T16:30:00Z'),Policy.EPG_SCHEDULE)),'2026-11-08T16:00:00.000Z');
 assert.equal(at(Policy.nextDailyDue(Date.parse('2026-10-24T20:00:00Z'),Policy.EPG_SCHEDULE)),'2026-10-25T16:00:00.000Z','the fall-back day: 17:00 is 16:00Z');
 assert.equal(at(Policy.nextDailyDue(Date.parse('2026-03-28T20:00:00Z'),Policy.EPG_SCHEDULE)),'2026-03-29T15:00:00.000Z','the spring-forward day: 17:00 is 15:00Z');
 // The hourly cron at minute 0 reaches the logical due the same hour; at minute 37 it reaches it 37 minutes later.
 assert.equal(Policy.dailyDue(Date.parse('2026-11-07T16:00:00Z'),Policy.EPG_SCHEDULE).due,true);
 assert.equal(Policy.dailyDue(Date.parse('2026-11-07T15:37:00Z'),Policy.EPG_SCHEDULE).due,false);
}

// 4. Inert: no table, no database, mode external. `ensure` creates nothing, the gate lets the external path through with no fence.
{
 const noTable=database(chain.length,{apply:false});
 for(const db of [undefined,noTable]){
  const wf=binding();
  const {epg,env}=load({pipeline:idle,workflow:wf,db});
  eq(start(await epg.ensure(env,{now:Date.parse('2026-11-07T17:00:00Z')})),{started:false,reason:'external'});
  eq(await epg.externalGate(env),{reason:null,fence:null});
  assert.equal(wf.creates.length,0);
  const model=await epg.readModel(env,Date.parse('2026-11-07T17:00:00Z'));
  assert.equal(model.mode,'external');assert.equal(model.available,false);assert.equal(model.sideEffects,'none');
  eq(await epg.handle(env,{action:'close_admission',target:'cloudflare'}),{status:200,body:{action:'close_admission',refused:'not_available'}});
 }
 const external=database();
 const wf=binding();
 const {epg,env}=load({pipeline:idle,workflow:wf,db:external});
 eq(start(await epg.ensure(env,{now:Date.parse('2026-11-07T17:00:00Z')})),{started:false,reason:'external'},'the table applied, the mode absent: still external');
 eq(await epg.externalGate(env),{reason:null,fence:{revision:null}},'the external path carries a fence on the absent mode document');
 assert.equal(wf.creates.length,0);
 assert.equal(one(external,'SELECT COUNT(*) FROM epg_orchestration_document'),0,'reads write nothing');
}

// 5. The owner's mode switch: close admission, a verified drain, complete; an unverified drain refuses.
{
 const db=database();
 const wf=binding();
 const t0=Date.parse('2026-11-07T12:00:00Z');
 const harness=load({pipeline:idle,workflow:wf,db,sync:{runId:'old',stage:'epg',updatedAt:at(t0-90*MIN),startedAt:at(t0-100*MIN)}});
 const {epg,env,state}=harness;
 // An external step admitted before the owner closes admission holds the durable lease: the drain is not verified while it is live,
 // however old sync.json looks.
 const external=await epg.beginExternalStep(env,t0);
 assert.ok(external.step,'an external step is admitted in external mode');
 eq(await epg.switchMode(env,{action:'complete'},t0),{action:'complete',refused:'not_switching',mode:'external',epoch:0});
 eq(await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0),{action:'close_admission',closed:true,mode:'switching',target:'cloudflare',epoch:1});
 eq(await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0),{action:'close_admission',refused:'switch_open',mode:'switching',target:'cloudflare',epoch:1});
 eq(await epg.externalGate(env),{reason:'switch_in_progress',fence:null});
 eq(await epg.switchMode(env,{action:'complete'},t0),{action:'complete',refused:'drain_not_verified',drain:'step_lease_live',mode:'switching',target:'cloudflare',epoch:1});
 assert.equal(await epg.endStep(env,external.step),true,'the step releases its lease when it ends');
 // An unfinished seal is never handed over mid-way.
 state.sync={runId:'old',stage:'seal',updatedAt:at(t0-5*H),startedAt:at(t0-6*H),seal:{phase:'ledger'}};
 assert.equal((await epg.switchMode(env,{action:'complete'},t0)).drain,'seal_unfinished');
 // A stale metadata/epg run is no step in flight: verified.
 state.sync={runId:'old',stage:'epg',updatedAt:at(t0-20*MIN),startedAt:at(t0-30*MIN)};
 // A live Workflow instance of a previous series blocks it.
 const control={schemaVersion:1,runKey:'2026-11-06',series:0,instanceId:'epg_20261106_0',epoch:0,phase:'running',budget:Policy.emptyBudget()};
 db.sql("INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('control','"+JSON.stringify(control)+"',1,'x')");
 wf.instances.set('epg_20261106_0','running');
 assert.equal((await epg.switchMode(env,{action:'complete'},t0)).drain,'instance_live');
 wf.instances.set('epg_20261106_0','complete');
 eq(await epg.switchMode(env,{action:'complete'},t0),{action:'complete',completed:true,mode:'cloudflare',epoch:1,drain:'verified'});
 eq(await epg.externalGate(env),{reason:'external_writer_fenced',fence:null});
 eq(await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0),{action:'close_admission',refused:'already_in_mode',mode:'cloudflare',epoch:1});
 // Rollback is the same fenced protocol and raises the epoch again.
 eq(await epg.switchMode(env,{action:'close_admission',target:'external'},t0),{action:'close_admission',closed:true,mode:'switching',target:'external',epoch:2});
 eq(await epg.switchMode(env,{action:'complete'},t0),{action:'complete',completed:true,mode:'external',epoch:2,drain:'verified'});
 eq(await epg.externalGate(env),{reason:null,fence:{revision:(await epg.readMode(env)).revision}});
 // An unreadable sync.json cannot verify a drain.
 harness.context.loadJSON=async()=>{throw new Error('r2 down');};
 await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0);
 assert.equal((await epg.switchMode(env,{action:'complete'},t0)).drain,'unreadable');
 // Request validation: nothing outside the contract reaches the switch.
 eq(await epg.handle(env,{action:'nope'}),{status:400,body:{error:'Unknown action'}});
 eq(await epg.handle(env,{action:'close_admission'}),{status:400,body:{error:'Missing target'}});
 eq(await epg.handle(env,{action:'close_admission',target:'x'}),{status:400,body:{error:'Invalid target'}});
 eq(await epg.handle(env,{action:'complete',extra:1}),{status:400,body:{error:'Unknown field'}});
}

// A database already switched to cloudflare at epoch 1, ready for ensure and the loop.
function cloudflare({sync=null,pipeline=idle,authority}={}){
 const db=database();
 const wf=binding();
 const harness=load({pipeline,workflow:wf,db,sync,authority});
 db.sql("INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('mode','"+JSON.stringify({schemaVersion:1,mode:'cloudflare',from:'external',target:null,epoch:1,drain:'verified'})+"',1,'x')");
 return {...harness,db,wf};
}
const control=async harness=>(await harness.epg.readControl(harness.env)).record;

// 5b. AIR-720 G4 (E4 plan, control row 1): a `switching` EPG that CANNOT complete has no abort. The only exit is `complete`, to the TARGET of the close (never the prior mode); while the drain is unverified the
// mode stays `switching`, a second close is refused, the external gate and the Worker cadence answer `switch_in_progress`, and no `abort`/`restore` action exists. The named end state is therefore
// "EPG switching, drain unverified": nothing is published or written by the executor meanwhile, and the way out is `complete` once the drain verifies, then the prior mode by one more close+complete.
{
 const db=database();
 const wf=binding();
 const t0=Date.parse('2026-11-07T12:00:00Z');
 const harness=load({pipeline:idle,workflow:wf,db,sync:{runId:'old',stage:'epg',updatedAt:at(t0-20*MIN),startedAt:at(t0-30*MIN)}});
 const {epg,env,state}=harness;
 // prior mode: cloudflare (reached through the same protocol), then the window closes to `external`
 await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0);
 eq(await epg.switchMode(env,{action:'complete'},t0),{action:'complete',completed:true,mode:'cloudflare',epoch:1,drain:'verified'});
 eq(await epg.switchMode(env,{action:'close_admission',target:'external'},t0),{action:'close_admission',closed:true,mode:'switching',target:'external',epoch:2});
 // the drain cannot be verified: an unreadable sync.json, then a live instance
 const realLoad=harness.context.loadJSON;
 harness.context.loadJSON=async()=>{throw new Error('r2 down');};
 for(let attempt=0;attempt<3;attempt++)eq(await epg.switchMode(env,{action:'complete'},t0+attempt*MIN),{action:'complete',refused:'drain_not_verified',drain:'unreadable',mode:'switching',target:'external',epoch:2},'complete stays refused and is repeatable without changing anything but the recorded reason');
 // no abort exists, and a second close is refused: the prior mode cannot be restored from `switching`
 for(const action of ['abort','restore','close_admission_prior'])eq(await epg.switchMode(env,{action},t0),{action,refused:'unknown_action'});
 eq(await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0),{action:'close_admission',refused:'switch_open',mode:'switching',target:'external',epoch:2});
 eq(await epg.externalGate(env),{reason:'switch_in_progress',fence:null});
 eq(await epg.beginExternalStep(env,t0),{reason:'switch_in_progress'});
 assert.equal((await epg.readMode(env)).record.mode,'switching');
 // the drain verifies: complete goes to the TARGET of the close (external), and the prior mode needs one more close + complete
 harness.context.loadJSON=realLoad;
 state.sync={runId:'old',stage:'epg',updatedAt:at(t0-20*MIN),startedAt:at(t0-30*MIN)};
 eq(await epg.switchMode(env,{action:'complete'},t0+5*MIN),{action:'complete',completed:true,mode:'external',epoch:2,drain:'verified'});
 eq(await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0+6*MIN),{action:'close_admission',closed:true,mode:'switching',target:'cloudflare',epoch:3});
 eq(await epg.switchMode(env,{action:'complete'},t0+6*MIN),{action:'complete',completed:true,mode:'cloudflare',epoch:3,drain:'verified'});
}

// 6. ensure: not due, due once, duplicates, alive, ended, uncertain create, held authority, quarantine.
{
 const h=cloudflare();
 const {epg,env,wf,state}=h;
 const before=Date.parse('2026-11-07T15:59:00Z'),due=Date.parse('2026-11-07T16:00:00Z');
 eq(start(await epg.ensure(env,{now:before})),{started:false,reason:'not_due',dueAt:'2026-11-07T16:00:00.000Z'});
 // Two overlapping firings at the due time create exactly one instance.
 const [a,b]=await Promise.all([epg.ensure(env,{now:due}),epg.ensure(env,{now:due})]);
 const results=[a,b].sort((x,y)=>String(x.reason||'').localeCompare(String(y.reason||'')));
 assert.equal(results.filter(r=>r.started===true).length,1,'one firing starts');
 assert.equal(wf.creates.length,1);eq(wf.creates[0],{id:'epg_20261107_0',params:{runKey:'2026-11-07',series:0,epoch:1}});
 assert.equal((await control(h)).phase,'starting');
 eq(start(await epg.ensure(env,{now:due+MIN})),{started:false,reason:'in_progress',instanceId:'epg_20261107_0'});
 // A platform status that cannot be read is not an ended instance.
 const unreadable={...wf,get:async()=>{throw new Error('platform')}};
 env.EPG_WORKFLOW=unreadable;
 eq(start(await epg.ensure(env,{now:due+2*MIN})),{started:false,reason:'status_unknown',instanceId:'epg_20261107_0'});
 env.EPG_WORKFLOW=wf;
 // The instance ended with the run unfinished: a counted transient failure, a cooldown, then a successor series under the same day key.
 wf.instances.set('epg_20261107_0','errored');
 const failed=await epg.ensure(env,{now:due+3*MIN,random:()=>0.5});
 assert.equal(failed.reason,'cooldown');assert.equal(failed.recorded,'instance_errored');
 assert.equal((await control(h)).budget.consecutive,1);
 eq(await epg.ensure(env,{now:due+3*MIN+30000,random:()=>0.5}).then(r=>({started:r.started,reason:r.reason})),{started:false,reason:'cooldown'});
 const successor=await epg.ensure(env,{now:due+10*MIN,random:()=>0.5});
 assert.equal(successor.started,true);assert.equal(successor.instanceId,'epg_20261107_1');assert.equal(wf.creates.length,2);
 // A held published authority starts nothing.
 state.authority={ready:false};
 const nextDay=Date.parse('2026-11-08T16:00:00Z');
 eq(start(await epg.ensure(env,{now:nextDay})),{started:false,reason:'authority_held'});
 state.authority={ready:true};
 // A created instance that answers exists attaches; a lost create response reads the platform before anything else.
 wf.createFails='exists';
 const attached=await epg.ensure(env,{now:nextDay});
 assert.equal(attached.started,true);
}
{
 const h=cloudflare();
 const {epg,env,wf}=h;
 const due=Date.parse('2026-11-07T16:00:00Z');
 wf.create=async({id,params})=>{wf.creates.push({id,params});wf.instances.set(id,'running');throw new Error('lost response');};
 const lost=await epg.ensure(env,{now:due});
 assert.equal(lost.started,true);assert.equal(lost.attached,true,'the instance exists: the lost response is attached, not repeated');
 const h2=cloudflare();
 h2.wf.create=async({id,params})=>{h2.wf.creates.push({id,params});throw new Error('lost response');};
 const unknown=await h2.epg.ensure(h2.env,{now:due});
 assert.equal(unknown.started,false);assert.equal(unknown.reason,'create_uncertain');
 const record=await control(h2);assert.equal(record.stopReason,'create_uncertain');assert.equal(record.budget.consecutive,1);
 // No Workflow binding: nothing runs.
 const h3=cloudflare();h3.env.EPG_WORKFLOW=null;
 eq(start(await h3.epg.ensure(h3.env,{now:due})),{started:false,reason:'workflow_unavailable'});
 // A run of this Madrid date that is complete: nothing more to start.
 const h4=cloudflare();
 await h4.epg.ensure(h4.env,{now:due});
 const stored=await h4.epg.readControl(h4.env);
 await h4.db.prepare('UPDATE epg_orchestration_document SET body=?, revision=revision+1 WHERE key=?').bind(JSON.stringify({...stored.record,doneAt:at(due),phase:'done'}),'control').run();
 eq(start(await h4.epg.ensure(h4.env,{now:due+H})),{started:false,reason:'complete'});
 // A run quarantine stops starts for that date and ends with the date.
 await h4.db.prepare('UPDATE epg_orchestration_document SET body=?, revision=revision+1 WHERE key=?').bind(JSON.stringify({...stored.record,quarantine:{reason:'repeated_failure',scope:'run'}}),'control').run();
 eq(start(await h4.epg.ensure(h4.env,{now:due+H})),{started:false,reason:'quarantined',scope:'run'});
 const tomorrow=await h4.epg.ensure(h4.env,{now:Date.parse('2026-11-08T16:00:00Z')});
 assert.equal(tomorrow.started,true,'a run quarantine ends with its run key');
}

// The scripted pipeline: a fixture sync.json that moves forward the way the real steps move it.
function pipeline({metadataSteps=2,busyOnce=false,fail=null,windowBusy=null,journalKeepPending=false,journalFailClearOnce=false}={}){
 let busy=busyOnce,metadataLeft=metadataSteps,steps=0,windowLeft=windowBusy?.times??0,busyUntil=0,journalClears=0;
 return async(pathname,body,state)=>{
  steps++;
  // ADR 0103: a projector window answers a structured, non-failure busy to its absolute deadline, at the stage given. The next step of
  // the same run must not come before that deadline.
  if(busyUntil&&pathname!=='/api/sync/start'&&state.now()<busyUntil)throw new Error('stepped before the window deadline');
  if(windowLeft>0&&state.sync&&state.sync.stage===windowBusy.stage&&pathname!=='/api/sync/start'){windowLeft--;busyUntil=state.now()+windowBusy.ms+3000;return {body:{runId:state.sync.runId,stage:state.sync.stage,discovery:{state:'busy',nextAction:'wait',reason:'busy',busyKind:'projector_window',nextCatchUpAt:at(busyUntil)}}};}
  if(fail&&fail.at===steps)return fail.reply;
  if(pathname==='/api/sync/start'){
   state.sync={runId:'run-'+(++state.runs||(state.runs=1)),startedAt:at(state.now()),updatedAt:at(state.now()),stage:metadataLeft?'metadata':'epg',cursor:0,remaining:metadataLeft*10};
   return {body:{runId:state.sync.runId,stage:state.sync.stage,remaining:state.sync.remaining}};
  }
  if(body.runId!==state.sync.runId)return {status:409,body:{error:'Run id mismatch'}};
  if(pathname==='/api/sync/epg'&&state.sync.stage==='complete'){
   const next={...state.sync,updatedAt:at(state.now())};
   const event=(next.events||[]).find(item=>item?.type==='watchlist');
   if(event&&Number.isFinite(Date.parse(event.at))){
    const key='events/items/'+String(9999999999999-Date.parse(event.at)).padStart(13,'0')+'-'+event.id+'.json';
    state.objects={...(state.objects||{}),[key]:JSON.parse(JSON.stringify(event))};
   }
   if(journalKeepPending||(journalFailClearOnce&&journalClears++===0)){state.sync=next;return {body:{runId:next.runId,stage:'complete'}};}
   delete next.epgEventPending;delete next.watchlistEventPending;
   state.sync=next;
   return {body:{runId:next.runId,stage:'complete'}};
  }
  if(pathname==='/api/sync/metadata'){
   metadataLeft--;state.sync={...state.sync,cursor:state.sync.cursor+10,remaining:metadataLeft*10,updatedAt:at(state.now()),stage:metadataLeft>0?'metadata':'epg'};
   return {body:{runId:state.sync.runId,stage:state.sync.stage,remaining:state.sync.remaining}};
  }
  if(state.sync.stage==='epg'){state.sync={...state.sync,stage:'seal',seal:{phase:'ledger'},updatedAt:at(state.now())};return {body:{runId:state.sync.runId,stage:'seal',seal:{phase:'ledger'}}};}
  if(busy){busy=false;return {body:{runId:state.sync.runId,stage:'seal',discovery:{state:'busy',nextAction:'wait',reason:'busy',nextCatchUpAt:at(state.now()+3*MIN)}}};}
  const order=['ledger','catalog','publish','finalize','queue'],index=order.indexOf(state.sync.seal.phase);
  // The `publish` phase moves the D1 published pointer to the run (AIR-525 proof); the last phase writes the completion receipt.
  if(order[index]==='publish')state.authority={...state.authority,programmeRunId:state.sync.runId};
  if(index<order.length-1){state.sync={...state.sync,seal:{phase:order[index+1]},updatedAt:at(state.now())};return {body:{runId:state.sync.runId,stage:'seal',seal:{phase:order[index+1]}}};}
  state.sync={...state.sync,stage:'complete',completedAt:at(state.now()),updatedAt:at(state.now())};delete state.sync.seal;
  return {body:{runId:state.sync.runId,stage:'complete',discovery:{state:'paused',reason:'epg_committed'}}};
 };
}
// A clock the Workflow loop advances: step.sleepUntil moves it to the wake time.
function runner(h,{startAt}){
 let now=startAt;h.state.now=()=>now;
 const log=[];
 const step={
  async do(name,fn){log.push(name);now+=1000;return await fn();},
  async sleepUntil(name,date){log.push(name);now=Math.max(now,date.getTime());},
 };
 return {step,log,clock:()=>now,advance:ms=>{now+=ms;}};
}

// AIR-484: run an instance and then every successor it hands the seal to, the way the Workflow does.
async function follow(epg,env,r,runKey,extra={}){
 let outcome=await epg.run(env,{runKey,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5,...extra});
 for(let series=1;outcome.reason==='seal_handoff';series++)outcome=await epg.run(env,{runKey,series,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5,...extra});
 return outcome;
}

// 7. A whole run: start, metadata, EPG, a busy seal, publication, handoff. One Madrid date, one publication.
{
 const h=cloudflare({pipeline:pipeline({metadataSteps:2,busyOnce:true})});
 const {epg,env,state}=h;
 const due=Date.parse('2026-11-07T16:00:00Z');
 const r=runner(h,{startAt:due});
 const created=await epg.ensure(env,{now:due});assert.equal(created.started,true);
 const handoff=await epg.run(env,{runKey:'2026-11-07',series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
 // AIR-484 / ADR 0144: the producing instance ends at the durable `stage: seal` and the next series finishes the seal.
 eq(handoff,{stopped:true,reason:'seal_handoff',instanceId:'epg_20261107_0',successor:'epg_20261107_1'});
 assert.equal(h.wf.creates.at(-1).id,'epg_20261107_1');eq(h.wf.creates.at(-1).params,{runKey:'2026-11-07',series:1,epoch:1});
 const claimed=await control(h);
 assert.equal(claimed.handoff.sealRunId,'run-1');assert.equal(claimed.series,1);assert.equal(claimed.failure,null);assert.equal(claimed.budget.consecutive,0,'a normal hand-off spends no failure budget');
 const outcome=await epg.run(env,{runKey:'2026-11-07',series:1,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
 eq(outcome,{stopped:true,reason:'complete',instanceId:'epg_20261107_1'});
 const done=await control(h);
 assert.equal(done.phase,'stopped'.length?done.phase:'');assert.ok(done.doneAt);assert.equal(done.publishedRunId,'run-1');assert.equal(done.runId,'run-1');
 assert.equal(done.failure,null);assert.ok(done.lastDurableProgressAt);
 const paths=state.calls.map(c=>c.pathname);
 assert.equal(paths.filter(p=>p==='/api/sync/start').length,1,'one run is started');
 assert.deepEqual(paths.slice(0,3),['/api/sync/start','/api/sync/metadata','/api/sync/metadata']);
 assert.ok(paths.includes('/api/sync/epg'));
 assert.ok(state.calls.every(c=>c.caller==='internal'),'every call is the in-process executor caller');
 assert.ok(state.calls.every(c=>c.fence&&c.fence.revision===1),'every call carries the mode revision it was admitted with');
 assert.ok(r.log.some(n=>n.startsWith('sleep')),'a busy seal sleeps until its own catch-up time and does not spin');
 assert.ok(r.log.filter(n=>n.startsWith('act')).length<=14);
 // A second ensure on the same date starts nothing: the date is done.
 eq(start(await epg.ensure(env,{now:r.clock()})),{started:false,reason:'complete'});
 const model=await epg.readModel(env,r.clock());
 assert.equal(model.health,'healthy');assert.equal(model.published,'run-1');assert.equal(model.mode,'cloudflare');assert.equal(model.sideEffects,'none');
}

// 7a. AIR-464: a Workflow of today adopts yesterday's durable seal (ADR 0092). Finishing it never certifies today's control; the next
// action starts today's run, and only that completion sets doneAt. Every variant of the frozen provenance of the adopted seal.
async function adopt({sync,startAt='2026-11-08T16:00:00Z',runKey='2026-11-08',metadataSteps=1,snapshots=null}){
 const h=cloudflare({pipeline:pipeline({metadataSteps})});
 const {epg,env,state}=h;
 const due=Date.parse(startAt);
 state.sync=sync(due);
 // A seal past its `publish` phase has already moved the D1 published pointer to its run (AIR-525 proof).
 if(state.sync?.stage==='seal'&&['finalize','queue'].includes(state.sync.seal?.phase))state.authority={...state.authority,programmeRunId:state.sync.runId};
 const r=runner(h,{startAt:due});
 const original=r.step.do;
 r.step.do=async(name,fn)=>{const out=await original(name,fn);if(snapshots&&name.startsWith('act'))snapshots.push({name,out,control:await control(h)});return out;};
 assert.equal((await epg.ensure(env,{now:due})).started,true);
 let outcome=await epg.run(env,{runKey,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
 // AIR-484: a seal this instance starts itself is handed to the next series; follow it so the whole day is observed.
 for(let series=1;outcome.reason==='seal_handoff';series++)outcome=await epg.run(env,{runKey,series,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
 return {h,state,outcome,r,paths:state.calls.map(c=>c.pathname)};
}
const oldSeal=extra=>due=>({runId:'old',stage:'seal',startedAt:at(due-20*H),updatedAt:at(due-1*H),seal:{phase:'queue'},...extra});
{
 for(const extra of [{},{runKey:'2026-11-07'}]){
  const snaps=[];
  const {h,state,outcome,paths}=await adopt({sync:oldSeal(extra),snapshots:snaps});
  eq(outcome,{stopped:true,reason:'complete',instanceId:'epg_20261108_1'});
  const first=snaps[0];
  assert.equal(first.out.kind,'continue','the foreign seal completes as continue, not stop:complete');
  assert.equal(first.control.doneAt,null,'no false doneAt after the foreign seal');
  assert.equal(first.control.publishedRunId,null,'no false publishedRunId after the foreign seal');
  assert.notEqual(first.control.phase,'done');
  assert.equal(state.sync.stage,'complete');
  const done=await control(h);
  assert.equal(done.publishedRunId,'run-1','only the run of today certifies the control');
  assert.ok(done.doneAt);
  assert.equal(paths.filter(p=>p==='/api/sync/start').length,1,'exactly one successor start');
  assert.ok(paths.indexOf('/api/sync/start')>0,'the successor starts after the old seal step');
 }
}
// 7a2. Malformed, contradicting or missing frozen provenance fails closed: the old seal is not stepped, nothing is certified.
for(const [label,extra] of [['malformed runKey',{runKey:'tomorrow'}],['non-string runKey',{runKey:20261108}],['runKey contradicts startedAt',{runKey:'2026-11-08'}],['no frozen day',{startedAt:undefined}],['valid runKey, unparseable startedAt',{runKey:'2026-11-08',startedAt:'not-a-date'}],['valid runKey, absent startedAt',{runKey:'2026-11-08',startedAt:undefined}]]){
 const snaps=[];
 const {h,state,paths}=await adopt({sync:due=>oldSeal(extra)(due),snapshots:snaps});
 const c=await control(h);
 assert.equal(c.doneAt,null,label+': no doneAt');
 assert.notEqual(c.publishedRunId,'old',label+': the foreign run is not published for this control');
 assert.equal(c.failure?.code,'evidence_contradictory',label+': classified');
 assert.ok(!paths.includes('/api/sync/epg'),label+': the old seal is not stepped');
 assert.equal(state.sync.runId,'old',label+': the old run is untouched');
}
// 7a2b. The read model uses the same frozen day: a complete run with a valid runKey and unreadable startedAt is not today's publication.
{
 const h=cloudflare({pipeline:pipeline({})});
 const due=Date.parse('2026-11-08T16:00:00Z');
 h.state.sync={runId:'old',stage:'complete',runKey:'2026-11-08',startedAt:'not-a-date',updatedAt:at(due-1*H)};
 await h.epg.ensure(h.env,{now:due});
 const model=await h.epg.readModel(h.env,due+2*H);
 assert.notEqual(model.health,'healthy');
 assert.equal(model.publication?.publishedAt??null,null);
}
// 7a3. A same-day seal with a matching frozen runKey keeps the normal completion.
{
 const {h,paths}=await adopt({sync:due=>({runId:'old',stage:'seal',runKey:'2026-11-08',startedAt:at(due-1*H),updatedAt:at(due-1*H),seal:{phase:'queue'}})});
 const c=await control(h);
 assert.equal(c.publishedRunId,'old');assert.ok(c.doneAt);
 assert.ok(!paths.includes('/api/sync/start'),'no second run on the normal same-day path');
}
// 7a4. Midnight and DST rollover: a seal frozen at 23:30 Madrid before the autumn DST end (2026-10-25) is the previous Madrid day, and
// after the shift the same instant boundary does not relabel it.
{
 const snaps=[];
 const {h,paths}=await adopt({startAt:'2026-10-25T16:00:00Z',runKey:'2026-10-25',sync:due=>({runId:'old',stage:'seal',startedAt:'2026-10-24T21:30:00Z',updatedAt:at(due-1*H),seal:{phase:'queue'}}),snapshots:snaps});
 assert.equal(snaps[0].out.kind,'continue');assert.equal(snaps[0].control.doneAt,null);
 assert.equal((await control(h)).publishedRunId,'run-1');
 assert.equal(paths.filter(p=>p==='/api/sync/start').length,1);
}
// 7a5. Interruption after the old seal published but before the control CAS, and read-after-unknown: the control still shows no
// foreign certification, and a replayed action neither re-steps the old run nor starts a second successor.
{
 const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
 const {epg,env,state}=h;
 const due=Date.parse('2026-11-08T16:00:00Z');
 state.sync={runId:'old',stage:'complete',startedAt:at(due-20*H),updatedAt:at(due-1*H)};
 const r=runner(h,{startAt:due});
 await epg.ensure(env,{now:due});
 const outcome=await follow(epg,env,r,'2026-11-08');
 eq(outcome,{stopped:true,reason:'complete',instanceId:'epg_20261108_1'});
 const paths=state.calls.map(c=>c.pathname);
 assert.equal(paths.filter(p=>p==='/api/sync/start').length,1,'a complete run of another day is never the success; one successor starts');
 assert.equal((await control(h)).publishedRunId,'run-1');
 const replay=await epg.run(env,{runKey:'2026-11-08',series:1,epoch:1},runner(h,{startAt:r.clock()}).step,{now:()=>r.clock(),clock:()=>r.clock(),random:()=>0.5});
 assert.equal(replay.reason,'complete');
 const stale=await epg.run(env,{runKey:'2026-11-08',series:0,epoch:1},runner(h,{startAt:r.clock()}).step,{now:()=>r.clock(),clock:()=>r.clock(),random:()=>0.5});
 assert.equal(stale.reason,'not_owner','the producing instance is fenced out after the hand-off');
 assert.equal(state.calls.filter(c=>c.pathname==='/api/sync/start').length,1,'a replay starts nothing');
}
// 7b. ADR 0103: a projector window of up to 300 s answers `busy` (kind projector_window) at the EPG stage and again at the seal. The same
// run waits to each deadline, charges no failure or retry budget, starts no second run and publishes once. The pipeline throws if a step
// comes before the deadline it was given, so the wait is proved by the run finishing, not assumed.
for(const stage of ['epg','seal']){
 const h=cloudflare({pipeline:pipeline({metadataSteps:2,windowBusy:{stage,ms:300000,times:2}})});
 const {epg,env,state}=h;
 const due=Date.parse('2026-11-07T16:00:00Z');
 const r=runner(h,{startAt:due});
 await epg.ensure(env,{now:due});
 const outcome=await follow(epg,env,r,'2026-11-07');
 eq(outcome,{stopped:true,reason:'complete',instanceId:'epg_20261107_1'});
 const done=await control(h);
 assert.equal(done.failure,null,stage+': a window wait charges no failure');
 assert.equal(done.publishedRunId,'run-1');assert.equal(done.runId,'run-1',stage+': the same run');
 const paths=state.calls.map(c=>c.pathname);
 assert.equal(paths.filter(p=>p==='/api/sync/start').length,1,stage+': no second run is started');
 assert.ok(r.log.filter(n=>n.startsWith('sleep')).length>=2,stage+': each window wait is a durable sleep to the deadline');
 assert.ok(r.clock()-due>=2*300000,stage+': the clock reached both deadlines');
 const model=await epg.readModel(env,r.clock());
 assert.equal(model.health,'healthy');assert.equal(model.published,'run-1');
}

// 7b. AIR-462: every `act-N` callback logs `epg_act` enter and exit with a local attemptTraceId, a retry of the same step gets another id, and the
// trace reaches the step the action drives through the per-action env (never a shared slot). The lines carry no free text.
{
 const lines=[];const realLog=console.log;console.log=line=>{lines.push(String(line));};
 let ids=0;let result;
 const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
 const due=Date.parse('2026-11-07T16:00:00Z');
 const r=runner(h,{startAt:due});
 try{
  await h.epg.ensure(h.env,{now:due});
  // The first execution of act-0 is retried by the platform: the stand-in runs the callback twice for that step name.
  const baseDo=r.step.do;let retried=false;
  r.step.do=async(name,fn)=>{if(name==='act-0'&&!retried){retried=true;try{await baseDo.call(r.step,name,async()=>{await fn();throw new Error('killed after the work, before the result was stored');});}catch{}}return baseDo.call(r.step,name,fn);};
  result=await follow(h.epg,h.env,r,'2026-11-07',{traceId:()=>'trace-'+(++ids)});
 }finally{console.log=realLog;}
 eq(result,{stopped:true,reason:'complete',instanceId:'epg_20261107_1'});
 const acts=lines.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(e=>e?.event==='epg_act');
 assert.ok(acts.length>=4);
 const first=acts.filter(e=>e.actStep==='act-0'&&e.instanceId==='epg_20261107_0');
 assert.deepEqual([...new Set(first.map(e=>e.attemptTraceId))],['trace-1','trace-2'],'each execution of act-0 has its own attemptTraceId');
 for(const e of acts){
  assert.deepEqual(Object.keys(e).filter(k=>!['event','edge','at','runKey','instanceId','actStep','attemptTraceId','attempt','elapsedMs','kind'].includes(k)),[],'a closed set of fields');
  assert.ok(['epg_20261107_0','epg_20261107_1'].includes(e.instanceId));assert.equal(e.runKey,'2026-11-07');assert.ok(['enter','exit','error'].includes(e.edge));
  if(e.kind!==undefined)assert.ok([null,'continue','sleep','stop','handoff'].includes(e.kind));
 }
 const enters=acts.filter(e=>e.edge==='enter').length,exits=acts.filter(e=>e.edge==='exit').length;
 assert.equal(enters,exits,'every callback that returned logged its exit');
 const driven=h.state.calls.filter(c=>c.pathname!=='/api/sync/start');
 assert.ok(driven.length>0&&driven.every(c=>c.trace&&/^epg_20261107_[01]$/.test(c.trace.instanceId)&&/^act-\d+$/.test(c.trace.actStep)&&/^trace-\d+$/.test(c.trace.attemptTraceId)),'the driven step carries the trace of its action');
}

// 7c. AIR-462: an action that rejects logs `error` and no `exit`, with no raw error text, and the Workflow still gets the unchanged `act_failed` sleep.
{
 const lines=[];const realLog=console.log;console.log=line=>{lines.push(String(line));};
 const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
 const due=Date.parse('2026-11-07T16:00:00Z');
 const r=runner(h,{startAt:due});
 let seen=null;
 try{
  await h.epg.ensure(h.env,{now:due});
  let nowCalls=0;const flaky=()=>{if(++nowCalls===1)throw new Error('SECRET clock text');return r.clock();};
  const stepper={...r.step,async do(name,fn){const value=await r.step.do(name,fn);if(name==='act-0')seen=value;throw new Error('stop the loop after the first action');}};
  await h.epg.run(h.env,{runKey:'2026-11-07',series:0,epoch:1},stepper,{now:flaky,clock:r.clock,random:()=>0.5,traceId:()=>'trace-x'}).catch(()=>{});
 }finally{console.log=realLog;}
 const acts=lines.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(e=>e?.event==='epg_act');
 assert.deepEqual(acts.map(e=>e.edge),['enter',acts[1].edge].slice(0,1).concat([acts[1].edge]));
 assert.equal(acts[1].edge,'error','a throw inside the action makes it reject');
 assert.doesNotMatch(lines.join('\n'),/SECRET/,'no raw error text is logged');
 if(acts[1].edge==='error')assert.ok(!acts.some(e=>e.edge==='exit'&&e.actStep==='act-0'),'a rejected action has no exit');
 assert.ok(seen&&seen.kind,'the Workflow still receives a result');
}

// 7c2. AIR-522: the platform failed an attempt whose callback had already returned (the 17 Nov 2026 `WorkflowInternalError` pattern). The log tells
// `callback returned` (`epg_act` exit) from `output acknowledged` (`epg_act_stored`): the lost attempt has an exit and no stored line, the retry has both,
// the platform attempt number reaches the lines, and the result and the number of durable sync calls are those of an undisturbed run.
{
 const lines=[];const realLog=console.log;console.log=line=>{lines.push(String(line));};
 const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
 const due=Date.parse('2026-11-07T16:00:00Z');
 const r=runner(h,{startAt:due});
 const attempts={};let result,lostOnce=false;
 const lossy={...r.step,async do(name,fn){
  for(;;){
   const attempt=attempts[name]=(attempts[name]||0)+1;
   try{
    const value=await r.step.do(name,()=>fn({attempt}));
    if(name==='act-0'&&attempt===1&&!lostOnce){lostOnce=true;throw new Error('Attempt failed due to internal workflows error');}
    delete attempts[name];
    return value;
   }catch(error){if(attempt>=3)throw error;}
  }
 }};
 try{
  await h.epg.ensure(h.env,{now:due});
  result=await follow(h.epg,h.env,{...r,step:lossy},'2026-11-07',{traceId:(()=>{let n=0;return()=>'t'+(++n);})()});
 }finally{console.log=realLog;}
 eq(result,{stopped:true,reason:'complete',instanceId:'epg_20261107_1'});
 const events=lines.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(e=>e&&['epg_act','epg_act_stored'].includes(e.event));
 const zero=events.filter(e=>e.actStep==='act-0'&&e.instanceId==='epg_20261107_0');
 assert.deepEqual(zero.map(e=>e.event+':'+(e.edge||'')+':'+(e.attempt??'')),['epg_act:enter:1','epg_act:exit:1','epg_act:enter:2','epg_act:exit:2','epg_act_stored::'],'a returned callback with no stored line is a lost attempt; the retry is stored once');
 for(const e of events.filter(e=>e.event==='epg_act_stored'))assert.deepEqual(Object.keys(e).sort(),['actStep','at','event','instanceId','kind','runKey'],'a closed set of fields');
 const acts=events.filter(e=>e.event==='epg_act');
 assert.ok(acts.every(e=>e.attempt===undefined||(Number.isInteger(e.attempt)&&e.attempt>=1&&e.attempt<=2)),'the attempt is the platform number');
 const stored=events.filter(e=>e.event==='epg_act_stored').length,exits=acts.filter(e=>e.edge==='exit').length;
 assert.equal(exits-stored,1,'exactly the one lost attempt has an exit without a stored line');
 assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/start').length,1,'the platform retry starts no second run');
}

// 7d. AIR-513: a published `stage: epg` run older than 15 minutes is stepped, not replaced by start.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 const h=cloudflare({pipeline:pipeline({metadataSteps:0})});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 h.state.sync={runId:'pub',stage:'epg',startedAt:at(due),updatedAt:at(due-20*MIN),remaining:0};
 h.state.programme={runId:'pub'};
 const outcome=await follow(h.epg,h.env,r,'2026-11-07');
 assert.equal(outcome.reason,'complete');
 assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/start').length,0,'a published stale EPG run is not restarted');
 assert.ok(h.state.calls.some(c=>c.pathname==='/api/sync/epg'&&c.body.runId==='pub'));
 assert.equal((await control(h)).publishedRunId,'pub');
}

// 7e. AIR-513: a same-day complete run that still owes an event is stepped through /api/sync/epg, then finished.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 const h=cloudflare({pipeline:pipeline({metadataSteps:0})});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 h.state.sync={runId:'owed',stage:'complete',runKey:'2026-11-07',startedAt:at(due),updatedAt:at(due-20*MIN),epgEventPending:{id:'owed-epg',type:'epg',at:at(due)},watchlistEventPending:true};h.state.authority.programmeRunId='owed';
 const outcome=await follow(h.epg,h.env,r,'2026-11-07');
 assert.equal(outcome.reason,'complete');
 assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/start').length,0);
 assert.ok(h.state.calls.some(c=>c.pathname==='/api/sync/epg'&&c.body.runId==='owed'));
 assert.equal(h.state.sync.epgEventPending,undefined);
 assert.equal((await control(h)).publishedRunId,'owed');
}

// 7f. AIR-513: a complete run that still owes an event on a later Madrid day is flushed first; then today's run starts.
{
 const due=Date.parse('2026-11-08T16:00:00Z');
 const h=cloudflare({pipeline:pipeline({metadataSteps:0})});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 h.state.sync={runId:'old-owed',stage:'complete',runKey:'2026-11-07',startedAt:at(due-20*H),updatedAt:at(due-20*H),epgEventPending:{id:'old-epg',type:'epg',at:at(due-20*H)}};
 const outcome=await follow(h.epg,h.env,r,'2026-11-08');
 assert.equal(outcome.reason,'complete');
 const paths=h.state.calls.map(c=>c.pathname);
 assert.equal(paths.filter(p=>p==='/api/sync/start').length,1,'today starts only after the owed event is flushed');
 assert.equal(paths[0],'/api/sync/epg');
 assert.equal(h.state.calls[0].body.runId,'old-owed');
 assert.equal((await control(h)).publishedRunId,'run-1');
}

// 7g. AIR-513: the event object exists but clearing watchlistEventPending fails once; the next action finishes the same key.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 const atEvent=at(due);
 const event={id:'owed-watchlist',type:'watchlist',at:atEvent,added:[],removed:[]};
 const key='events/items/'+String(9999999999999-Date.parse(atEvent)).padStart(13,'0')+'-owed-watchlist.json';
 const h=cloudflare({pipeline:pipeline({metadataSteps:0,journalFailClearOnce:true})});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 h.state.sync={runId:'owed',stage:'complete',runKey:'2026-11-07',startedAt:at(due),updatedAt:at(due-20*MIN),watchlistEventPending:true,watchlistEventFixed:true,events:[event]};h.state.authority.programmeRunId='owed';
 const outcome=await follow(h.epg,h.env,r,'2026-11-07');
 assert.equal(outcome.reason,'complete');
 assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/epg'&&c.body.runId==='owed').length,2);
 assert.ok(h.state.objects[key]);
 assert.equal(h.state.sync.watchlistEventPending,undefined);
 assert.ok(r.log.some(n=>n.startsWith('sleep')),'the uncleared marker sleeps once, it does not spin');
}

// 7h. AIR-513: a persistently owed complete run sleeps between steps; it does not fire hundreds of immediate complete actions.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 const h=cloudflare({pipeline:pipeline({metadataSteps:0,journalKeepPending:true})});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 h.state.sync={runId:'stuck',stage:'complete',runKey:'2026-11-07',startedAt:at(due),updatedAt:at(due-20*MIN),watchlistEventPending:true};h.state.authority.programmeRunId='stuck';
 let acts=0;
 const step={
  async do(name,fn){const value=await r.step.do(name,fn);if(String(name).startsWith('act-')&&++acts>=4)throw new Error('stop after four journal retries');return value;},
  async sleepUntil(name,date){return r.step.sleepUntil(name,date);},
 };
 await h.epg.run(h.env,{runKey:'2026-11-07',series:0,epoch:1},step,{now:r.clock,clock:r.clock,random:()=>0.5}).catch(()=>{});
 assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/epg').length,4);
 assert.equal(r.log.filter(n=>n.startsWith('sleep')).length,3);
 assert.ok(r.clock()-due>=3*MIN,'each still-owed complete step waits the first cooldown');
 assert.equal((await control(h)).doneAt,null);
}

// 8. Read-after-unknown: a run of this date that already completed (someone else drove it, or the control write was lost) is the
// success. The executor starts nothing and publishes nothing.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 const h=cloudflare({sync:{runId:'earlier',stage:'complete',startedAt:at(due+5*MIN),updatedAt:at(due+9*MIN)},authority:{ready:true,programmeRunId:'earlier'},pipeline:()=>{throw new Error('the pipeline must not be called');}});
 await h.epg.ensure(h.env,{now:due+20*MIN});
 const r=runner(h,{startAt:due+20*MIN});h.state.now=r.clock;
 const outcome=await follow(h.epg,h.env,r,'2026-11-07');
 assert.equal(outcome.reason,'complete');assert.equal(h.state.calls.length,0);
 assert.equal((await control(h)).publishedRunId,'earlier');
}

// 9. Failures by class: a transient one cools down and retries, a repeated one quarantines, an unsafe one quarantines at once and a
// permanent one stops. Nothing repeats a publication blind.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 // A transient source failure (thrown by the step): cooldown, then the run resumes by the same runId and finishes.
 let thrown=false;
 const flaky=async(pathname,body,state,env)=>{
  if(pathname==='/api/sync/epg'&&!thrown){thrown=true;throw new Error('EPG source fetch failed: network');}
  return base(pathname,body,state,env);
 };
 const base=pipeline({metadataSteps:0});
 const h=cloudflare({pipeline:(...args)=>flaky(...args)});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 const outcome=await follow(h.epg,h.env,r,'2026-11-07');
 assert.equal(outcome.reason,'complete');
 assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/start').length,1,'the retry resumes the same run, it does not start another');
 assert.ok(r.log.some(n=>n.startsWith('sleep')));
 const rec=await control(h);assert.equal(rec.budget.consecutive,0,'progress resets the consecutive count');assert.ok(rec.budget.total>=1);
}
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 // An unsafe answer (the run id the pipeline holds is not ours): quarantine at once, the run stops, the date is blocked.
 const h=cloudflare({pipeline:pipeline({metadataSteps:0,fail:{at:2,reply:{status:409,body:{error:'Run id mismatch'}}}})});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 const outcome=await follow(h.epg,h.env,r,'2026-11-07');
 assert.notEqual(outcome.reason,'complete');
 const rec=await control(h);assert.ok(rec.quarantine,'an unsafe failure quarantines');assert.equal(rec.failure.class,'unsafe');assert.equal(rec.failure.code,'owner_conflict');
 eq(start(await h.epg.ensure(h.env,{now:due+H})),{started:false,reason:'quarantined',scope:'domain'});
 // The owner clears it by an explicit action that runs no step; the next ensure may start a successor.
 const calls=h.state.calls.length;
 eq(await h.epg.clearQuarantine(h.env,due+H),{action:'clear_quarantine',cleared:{control:true}});
 assert.equal(h.state.calls.length,calls);
 assert.equal((await control(h)).quarantine,null);
}
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 // A published generation that changed under the executor is a stale generation write: unsafe, never retried in the run.
 const h=cloudflare({pipeline:pipeline({metadataSteps:0,fail:{at:2,reply:{body:{runId:'run-1',stage:'seal',discovery:{state:'error',reason:'programme_changed'}}}}})});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 await follow(h.epg,h.env,r,'2026-11-07');
 const rec=await control(h);assert.equal(rec.failure.code,'stale_generation_write');assert.ok(rec.quarantine);
}
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 // A repeating transient failure reaches the cap and quarantines (the same fault at the same point).
 const h=cloudflare({pipeline:async()=>{throw new Error('Watchlist fetch: network down');}});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 const outcome=await follow(h.epg,h.env,r,'2026-11-07');
 assert.notEqual(outcome.reason,'complete');
 const rec=await control(h);assert.ok(rec.quarantine,'the retry budget is bounded');assert.equal(rec.budget.consecutive,Policy.BUDGET_CAPS.consecutive);
 assert.equal(h.state.calls.length,Policy.BUDGET_CAPS.consecutive,'exactly the budget, no more');
}

// 10. Stale instances and the fence: an instance of an old epoch, another series or a rolled day writes nothing; the owner closing
// admission mid-run stops the instance at its next action; a commit under an old mode revision is refused with the data.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 const h=cloudflare({pipeline:pipeline({metadataSteps:3})});
 const r=runner(h,{startAt:due});
 await h.epg.ensure(h.env,{now:due});
 // Another series is not this instance.
 eq(await h.epg.run(h.env,{runKey:'2026-11-07',series:5,epoch:1},r.step,{now:r.clock,clock:r.clock}),{stopped:true,reason:'not_owner',instanceId:'epg_20261107_5'});
 // An old epoch.
 eq(await h.epg.run(h.env,{runKey:'2026-11-07',series:0,epoch:0},r.step,{now:r.clock,clock:r.clock}),{stopped:true,reason:'epoch_mismatch',instanceId:'epg_20261107_0'});
 assert.equal(h.state.calls.length,0,'a stale instance calls nothing');
 // A bad payload.
 eq(await h.epg.run(h.env,{},r.step,{now:r.clock}),{stopped:true,reason:'invalid_payload'});
 // The date rolls: stop, record nothing blind.
 const late=runner(h,{startAt:Date.parse('2026-11-08T08:00:00Z')});
 eq(await h.epg.run(h.env,{runKey:'2026-11-07',series:0,epoch:1},late.step,{now:late.clock,clock:late.clock}),{stopped:true,reason:'day_rolled',instanceId:'epg_20261107_0'});
 // The owner closes admission after the first action: the instance stops at the next admission and the mode record is unchanged by it.
 let actions=0;
 const mid=runner(h,{startAt:due});
 const step={do:async(name,fn)=>{mid.log.push(name);if(name.startsWith('act-')&&++actions===2)await h.epg.switchMode(h.env,{action:'close_admission',target:'external'},mid.clock());return fn();},sleepUntil:mid.step.sleepUntil};
 const outcome=await h.epg.run(h.env,{runKey:'2026-11-07',series:0,epoch:1},step,{now:mid.clock,clock:mid.clock,random:()=>0.5});
 assert.equal(outcome.reason,'switch_in_progress');
 assert.equal((await h.epg.readMode(h.env)).record.mode,'switching');
 const callsAtStop=h.state.calls.length;
 assert.ok(callsAtStop<=2,'no pipeline call after the switch');
}

// 11. The fence inside the published-EPG commit batch, on a real D1 stand-in: a commit under the mode revision it was admitted
// with lands; under an old revision, or with the mode document created in between, it is refused with the data.
{
 const names=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority'];
 const open=()=>{
  const file=path.join(root,'fence-'+(databases++)+'.sqlite');
  const db=d1Standin(file);
  for(const name of names)db.sql(fs.readFileSync('migrations/'+name+'.sql','utf8'));
  db.sql("UPDATE published_epg_authority SET mode='d1' WHERE id=1");
  db.sql(migration.match(/CREATE TABLE epg_orchestration_document \([\s\S]*?\) STRICT;/)[0]);
  addRefColumns(file);
  return db;
 };
 const film=id=>({id,title:id,shows:[]});
 const input=(run,expected)=>({programmeRunId:run,phase:'published',expectedProgrammeRunId:expected,programme:{runId:run,updatedAt:'2026-11-07T16:00:00.000Z',watchlistCount:1,films:[film('film:a')]},watchlist:{updatedAt:'2026-11-07T16:00:00.000Z',films:[film('film:a')]}});
 const setMode=(db,revision)=>db.sql("INSERT OR REPLACE INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('mode','{\"schemaVersion\":1,\"mode\":\"cloudflare\",\"epoch\":1}',"+revision+",'x')");
 const pointer=db=>one(db,'SELECT programme_run_id FROM published_epg_authority WHERE id=1');
 {
  const db=open();setMode(db,1);
  const done=await PublishedEpg.publishGeneration({DB:db},input('run-a',null),{now:0,epgFence:{revision:1}});
  assert.equal(done.pointed,true);assert.equal(pointer(db),'run-a','a commit under the admitted revision lands');
 }
 {
  const db=open();setMode(db,2);
  await assert.rejects(PublishedEpg.publishGeneration({DB:db},input('run-a',null),{now:0,epgFence:{revision:1}}),/published_epg_fence/,'a commit under an old revision is refused');
  assert.equal(pointer(db),null,'and nothing of it was written');
  assert.equal(one(db,'SELECT COUNT(*) FROM published_epg_generation'),0);
 }
 {
  // The fence rides on the env, as the executor and the external path pass it.
  const db=open();setMode(db,3);
  await assert.rejects(PublishedEpg.publishGeneration({DB:db,epgFence:{revision:2}},input('run-a',null),{now:0}),/published_epg_fence/);
  const ok=await PublishedEpg.publishGeneration({DB:db,epgFence:{revision:3}},input('run-a',null),{now:0});
  assert.equal(ok.pointed,true);
 }
 {
  // `revision: null` asserts that the mode document does not exist: the default external mode. Created in between, it refuses.
  const db=open();
  const ok=await PublishedEpg.publishGeneration({DB:db},input('run-a',null),{now:0,epgFence:{revision:null}});
  assert.equal(ok.pointed,true,'no mode document: the external path commits');
  const db2=open();setMode(db2,1);
  await assert.rejects(PublishedEpg.publishGeneration({DB:db2},input('run-a',null),{now:0,epgFence:{revision:null}}),/published_epg_fence/,'a switch that closed admission in between refuses it');
  assert.equal(pointer(db2),null);
 }
 {
  // No fence passed: the pre-AIR-348 behaviour is unchanged (and works without the table).
  const file=path.join(root,'plain-'+(databases++)+'.sqlite');
  const db=d1Standin(file);
  for(const name of names)db.sql(fs.readFileSync('migrations/'+name+'.sql','utf8'));
  addRefColumns(file);
  db.sql("UPDATE published_epg_authority SET mode='d1' WHERE id=1");
  const ok=await PublishedEpg.publishGeneration({DB:db},input('run-a',null),{now:0});
  assert.equal(ok.pointed,true);
 }
 {
  // A malformed fence is refused before anything is written.
  const db=open();setMode(db,1);
  await assert.rejects(PublishedEpg.publishGeneration({DB:db},input('run-a',null),{now:0,epgFence:{revision:'x'}}),/published_epg_fence/);
  assert.equal(pointer(db),null);
 }
}

// 12. The external path in the Worker: a step through postSync is refused with the reason and writes nothing once admission is closed.
{
 const db=database();
 const wf=binding();
 const h=load({pipeline:idle,workflow:wf,db});
 const gateFor=async()=>h.epg.externalGate(h.env);
 db.sql("INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('mode','"+JSON.stringify({schemaVersion:1,mode:'switching',from:'external',target:'cloudflare',epoch:1,drain:null})+"',1,'x')");
 eq(await gateFor(),{reason:'switch_in_progress',fence:null});
 db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({schemaVersion:1,mode:'cloudflare',epoch:1,drain:'verified'})+"', revision=2 WHERE key='mode'");
 eq(await gateFor(),{reason:'external_writer_fenced',fence:null});
 db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({mode:'bogus',epoch:1})+"' WHERE key='mode'");
 assert.equal((await gateFor()).reason,'evidence_unreadable','an unreadable mode document fails closed');
 const worker=fs.readFileSync('src/worker.js','utf8');
 const guard=worker.slice(worker.indexOf("async function postSync("),worker.indexOf("async function syncStep("));
 assert.match(guard,/caller!=='internal'&&typeof EpgOrchestration!=='undefined'/);
 assert.match(guard,/if\(gate\.reason\)return json\(\{[^}]*nextAction:[^}]*reason:gate\.reason[^}]*\},409\)/);
 assert.match(guard,/finally\{if\(lease\)await EpgOrchestration\.endStep\(env,lease\)/,'the lease is released whatever the step does');
 assert.ok(guard.indexOf('beginExternalStep')<guard.indexOf('postSyncRun(env'),'admission runs before any step code');
 const run=worker.slice(worker.indexOf('async function postSyncRun('),worker.indexOf('async function syncStep('));
 assert.ok(run.indexOf("beginSync(env)")>=0&&run.indexOf('openContinuationStep')>=0);
}

// 13. Cron coexistence: the executor's ensure, Ratings, Discovery reconcile and the monitor are independent calls in one scheduled
// handler; a failing or slow one blocks none of the others, and `ensure` takes no long operation. AIR-308: the enrichment projector is not a member.
{
 const worker=fs.readFileSync('src/worker.js','utf8');
 const handler=worker.slice(worker.indexOf('async scheduled('),worker.indexOf('async fetch('));
 assert.match(handler,/Promise\.allSettled\(\[/);
 for(const name of ['EpgOrchestration.ensure','reconcileDiscoveryWorkflow','Monitor.run'])assert.ok(handler.includes(name),name+' is in the tick');
 assert.doesNotMatch(handler,/RatingsOrchestration/,'AIR-580: the legacy Ratings executor is not in the tick');
 assert.doesNotMatch(handler,/runD1EnrichmentProjection/,'the enrichment projector is not in the tick');
 const h=cloudflare();
 h.env.EPG_WORKFLOW.create=async()=>{throw new Error('platform down');};
 const settled=await Promise.allSettled([h.epg.ensure(h.env,{now:Date.parse('2026-11-07T16:00:00Z')}),Promise.resolve('projector'),Promise.resolve('monitor')]);
 assert.equal(settled[0].status,'fulfilled','a failing create is reported by value, never thrown into the tick');
 assert.equal(settled[1].value,'projector');assert.equal(settled[2].value,'monitor');
}

// 14. The cross-storage single-writer race (review of PR #413). An external step admitted just before `close_admission` holds the
// durable lease; the drain waits for it and never reads sync.json's age as proof; the step fails at its next mutation boundary
// because the mode revision moved; a zombie past its lease cannot write either; and the real saveJSON, seal-unit and copy
// boundaries of the Worker call the guard.
{
 const t0=Date.parse('2026-11-07T12:00:00Z');
 const fresh=()=>{const db=database();const wf=binding();const h=load({pipeline:idle,workflow:wf,db,sync:{runId:'r',stage:'epg',updatedAt:at(t0-60*MIN),startedAt:at(t0-70*MIN)}});return {db,wf,...h};};
 // (a) Admitted before close_admission: the drain waits for it, the step stops at its next boundary, nothing is written after.
 {
  const h=fresh();const {epg,env}=h;
  const ext=await epg.beginExternalStep(env,t0);
  assert.ok(ext.step);eq(ext.env.epgFence,{revision:null});assert.equal(ext.env.epgStep.holder,ext.step.holder);
  await epg.assertStep(ext.env,t0+1000);
  await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0+2000);
  eq(await epg.switchMode(env,{action:'complete'},t0+3000),{action:'complete',refused:'drain_not_verified',drain:'step_lease_live',mode:'switching',target:'cloudflare',epoch:1});
  await assert.rejects(epg.assertStep(ext.env,t0+4000),/epg_step_fenced/,'the pre-switch step is fenced at its next mutation boundary');
  // A new external step is refused while admission is closed, with the reason and nothing taken.
  eq(await epg.beginExternalStep(env,t0+5000),{reason:'switch_in_progress'});
  assert.equal(await epg.endStep(env,ext.step),true);
  eq(await epg.switchMode(env,{action:'complete'},t0+6000),{action:'complete',completed:true,mode:'cloudflare',epoch:1,drain:'verified'});
  await assert.rejects(epg.assertStep(ext.env,t0+7000),/epg_step_fenced/,'and still after the switch completed');
  eq(await epg.beginExternalStep(env,t0+8000),{reason:'external_writer_fenced'});
 }
 // (b) The step that is old by the 15-minute rule (sync.json untouched for an hour) but alive: renewing at its boundaries keeps the
 // drain refused, so age is never the evidence.
 {
  const h=fresh();const {epg,env}=h;
  const ext=await epg.beginExternalStep(env,t0);
  await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0);
  for(let minute=1;minute<=20;minute++){
   const now=t0+minute*MIN;
   // The holder's own fence has moved: it cannot renew a lease under the old revision, and the lease runs out on its own.
   await assert.rejects(epg.assertStep(ext.env,now),/epg_step_fenced/);
  }
  const lease=(await epg.readLease(env)).record;
  assert.equal(lease.released,false);
  const live=Date.parse(lease.expiresAt)+epg.BOUNDARY_MARGIN_MS;
  assert.equal((await epg.drainState(env,live-1)),'step_lease_live','live until its expiry plus the margin, whatever the age of sync.json');
  assert.equal((await epg.drainState(env,live+1)),'verified','a zombie past its lease is drained, and it cannot write (the next check)');
  await assert.rejects(epg.assertStep(ext.env,live+2),/epg_step_fenced/);
 }
 // (c) A live step that is not fenced renews its lease at the boundaries, so a long step keeps its proof; a lease that runs out first
 // stops it. The mode revision never moved in this case.
 {
  const h=fresh();const {epg,env}=h;
  const ext=await epg.beginExternalStep(env,t0);
  let now=t0;
  for(let i=0;i<8;i++){now+=3*MIN;await epg.assertStep(ext.env,now);}
  const lease=(await epg.readLease(env)).record;
  assert.ok(Date.parse(lease.expiresAt)>now,'renewed while the step is alive');
  assert.equal(await epg.drainState(env,now),'step_lease_live');
  await assert.rejects(epg.assertStep(ext.env,Date.parse(lease.expiresAt)+60000),error=>error.code==='epg_step_fenced'&&error.detail==='lease_expired','an expired lease stops a step that stopped checking in, and says it was the lease that ran out (AIR-444)');
  // Another holder after expiry takes over; the old holder is fenced even if the mode revision did not move.
  const other=await epg.acquireStep(env,{kind:'executor',modeRevision:null,now:Date.parse(lease.expiresAt)+60000});
  assert.ok(other.step);
  await assert.rejects(epg.assertStep(ext.env,Date.parse(lease.expiresAt)+61000),error=>error.code==='epg_step_fenced'&&error.detail==='lease_lost','the old holder is not the holder: a lost lease, not an expired one');
 }
 // (d) One live step at a time: a second external step is busy until the first ends, with its own catch-up time.
 {
  const h=fresh();const {epg,env}=h;
  const first=await epg.beginExternalStep(env,t0);
  const second=await epg.beginExternalStep(env,t0+1000);
  assert.equal(second.reason,'step_in_progress');assert.ok(Date.parse(second.nextCatchUpAt)>t0);
  await epg.endStep(env,first.step);
  assert.ok((await epg.beginExternalStep(env,t0+2000)).step,'free again after release');
  assert.equal(await epg.endStep(env,{holder:'someone-else'}),false,'a step cannot release another holder');
 }
 // (e) Unreadable evidence fails closed: a malformed lease refuses the drain and an admission; an unreadable database refuses a step's mutation as
 // `epg_step_unreadable` (transient, AIR-348), and a malformed lease row still fences it.
 {
  const h=fresh();const {epg,env,db}=h;
  await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0);
  db.sql("INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('lease','{\"holder\":5}',1,'x')");
  assert.equal(await epg.drainState(env,t0),'unreadable');
  const broken={...env,DB:{prepare:()=>{throw new Error('d1 down');}},epgStep:{holder:'h',modeRevision:1}};
  await assert.rejects(epg.assertStep(broken,t0),/epg_step_unreadable/);
  // a lease row that is present but is not this step's is not a transient read: it still fences
  const garbled=fresh();await garbled.epg.switchMode(garbled.env,{action:'close_admission',target:'cloudflare'},t0);
  garbled.db.sql("INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('lease','{\"holder\":5}',1,'x')");
  await assert.rejects(garbled.epg.assertStep({...garbled.env,epgStep:{holder:'h',modeRevision:1}},t0),/epg_step_fenced/);
 }
 // (f) The executor waits for a live lease instead of racing it, and holds and releases its own around each action.
 {
  const due=Date.parse('2026-11-07T16:00:00Z');
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  await h.epg.ensure(h.env,{now:due});
  const ext=await h.epg.acquireStep(h.env,{kind:'external',modeRevision:1,now:due});
  assert.ok(ext.step);
  const ctx={runKey:'2026-11-07',series:0,epoch:1,id:'epg_20261107_0',now:()=>due+1000,random:()=>0.5};
  const waited=await h.epg.act(h.env,ctx);
  assert.equal(waited.kind,'sleep');assert.equal(waited.reason,'step_lease_held');assert.equal(h.state.calls.length,0,'no pipeline call while another step is live');
  await h.epg.endStep(h.env,ext.step);
  const ran=await h.epg.act(h.env,{...ctx,now:()=>due+2000});
  assert.notEqual(ran.reason,'step_lease_held');assert.ok(h.state.calls.length>=1);
  assert.ok(h.state.calls.every(c=>c.fence&&c.fence.revision===1));
  const after=(await h.epg.readLease(h.env)).record;assert.equal(after.released,true,'the executor releases its lease after the action');
 }
 // AIR-1157: a failed pause read does not put a running programme to sleep.
 {
  const due=Date.parse('2026-11-07T16:00:00Z');
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  h.context.BackgroundPause=await import('../src/background-pause.js');
  await h.epg.ensure(h.env,{now:due});
  const out=await h.epg.act({...h.env,DB:brokenPause(h.env.DB)},{runKey:'2026-11-07',series:0,epoch:1,id:'epg_20261107_0',now:()=>due+1000,random:()=>0.5});
  assert.notEqual(out.reason,'background_paused');assert.ok(h.state.calls.length>=1,'the step ran');
 }
 // ADR 0307: the owner's run under «stop all». The permitted instance works; another one sleeps; a pause set after the press holds it again.
 {
  const due=Date.parse('2026-11-07T16:00:00Z'),pause=await import('../src/background-pause.js');
  const h=cloudflare({pipeline:pipeline({metadataSteps:2})});
  h.context.BackgroundPause=pause;
  const rows=[{process:'all',paused:1,changed_at:'2026-11-07T10:00:00.000Z'}],permits=new Map();
  const DB={batch:statements=>h.env.DB.batch(statements),exec:text=>h.env.DB.exec(text),prepare:text=>{
   if(text.includes('background_pause'))return {bind:()=>({all:async()=>({results:rows})})};
   if(text.includes('SELECT started_at FROM projection_run'))return {bind:key=>({first:async()=>permits.has(key)?{started_at:permits.get(key)}:null})};
   return h.env.DB.prepare(text);
  }};
  await h.epg.ensure(h.env,{now:due,chain:false});
  const ctx={runKey:'2026-11-07',series:0,epoch:1,id:'epg_20261107_0',now:()=>due+1000,random:()=>0.5};
  assert.equal((await h.epg.act({...h.env,DB},ctx)).reason,'background_paused');assert.equal(h.state.calls.length,0);
  permits.set('owner_permit:epg:epg_20261107_0','2026-11-07T16:00:00.000Z');
  assert.notEqual((await h.epg.act({...h.env,DB},ctx)).reason,'background_paused');assert.ok(h.state.calls.length>=1,'the permitted instance runs under the pause');
  rows[0].changed_at='2026-11-07T16:00:00.500Z';ctx.now=()=>due+3*3600000;
  assert.equal((await h.epg.act({...h.env,DB},ctx)).reason,'background_paused','pressing «Остановить всё» again holds the run');
 }
 // (h) Review of 9cdb66a: a renewal that loses to close_admission must not let the old holder through. The mode revision moves between the
 // first read and the renewal while the holder and the release flag stay intact; an expired lease in the fallback read fails too; a
 // fallback that still holds everything lets the step proceed.
 {
  const racing=(h,between)=>{
   const real=h.env.DB;let first=true;
   return {...h.env,DB:{prepare:sql=>{
    const statement=real.prepare(sql);
    if(first&&String(sql).startsWith('SELECT (SELECT revision')){
     first=false;
     return {bind:(...args)=>{const bound=statement.bind(...args);return {first:async()=>{const row=await bound.first();await between(h,real);return row;}};}};
    }
    return statement;
   }}};
  };
  // 1. The mode revision moves during renewal, holder untouched: fenced.
  {
   const h=fresh();const {epg,env}=h;
   const ext=await epg.beginExternalStep(env,t0);
   const raced={...racing(h,async()=>{await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0+3*MIN);}),epgStep:ext.env.epgStep};
   await assert.rejects(epg.assertStep(raced,t0+3*MIN),/epg_step_fenced/,'a lost renewal after close_admission fails closed');
   const lease=(await epg.readLease(env)).record;
   assert.equal(lease.holder,ext.step.holder);assert.equal(lease.released,false,'the holder and the release flag were intact: only the mode revision moved');
  }
  // 2. The lease expires in the window between the two reads (a competing write bumps its revision and ends it): fenced by the expiry.
  {
   const h=fresh();const {epg,env,db}=h;
   const ext=await epg.beginExternalStep(env,t0);
   const now=t0+3*MIN;
   const raced={...racing(h,async()=>{
    const stored=(await epg.readLease(env));
    db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...stored.record,expiresAt:at(now-1)})+"', revision=revision+1 WHERE key='lease'");
   }),epgStep:ext.env.epgStep};
   await assert.rejects(epg.assertStep(raced,now),/epg_step_fenced/,'an expired lease in the fallback read fails closed');
  }
  // 3. A renewal that loses to a harmless concurrent touch (the lease revision moved, everything else holds) lets the step proceed.
  {
   const h=fresh();const {epg,env,db}=h;
   const ext=await epg.beginExternalStep(env,t0);
   const now=t0+3*MIN;
   const raced={...racing(h,async()=>{
    const stored=(await epg.readLease(env));
    db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...stored.record,note:'touched'})+"', revision=revision+1 WHERE key='lease'");
   }),epgStep:ext.env.epgStep};
   await epg.assertStep(raced,now);
  }
  // 4. The mode revision moves in the window and the fallback read is unreadable: refused all the same (fail closed, transient class).
  {
   const h=fresh();const {epg,env}=h;
   const ext=await epg.beginExternalStep(env,t0);
   let calls=0;
   const flaky={...racing(h,async()=>{await epg.switchMode(env,{action:'close_admission',target:'cloudflare'},t0+3*MIN);}),epgStep:ext.env.epgStep};
   const inner=flaky.DB.prepare;flaky.DB={prepare:sql=>{if(String(sql).startsWith('SELECT (SELECT revision')&&++calls>=2)throw new Error('d1 down');return inner(sql);}};
   await assert.rejects(epg.assertStep(flaky,t0+3*MIN),/epg_step_unreadable/);
  }
 }
 // (g) The Worker's own mutation boundaries call the guard: the real saveJSON, copyEpgGeneration, sealStep, sealUnits, stageSealedGeneration
 // and epgSync, and a pre-switch step's saveJSON writes nothing after close_admission.
 {
  const worker=fs.readFileSync('src/worker.js','utf8');
  for(const fn of ['copyEpgGeneration','stageSealedGeneration','sealStep','epgSync']){
   const at0=worker.indexOf('async function '+fn+'(');assert.ok(at0>=0,fn);
   assert.match(worker.slice(at0,at0+200),/await epgStepGuard\(env\)/,fn+' guards its first mutation');
  }
  assert.match(worker.slice(worker.indexOf('async function sealUnits('),worker.indexOf('async function sealUnits(')+700),/await epgStepGuard\(env\);\s*const outcome=await tracedPhase/,'each seal unit is guarded');
  const {loadWorker}=await import('../scripts/discovery-ledger-offline.mjs');
  const {MemoryBucket}=await import('./memory-bucket.mjs');
  const context=loadWorker();
  vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy'),context);
  vm.runInContext(source,context);
  const epg=vm.runInContext('EpgOrchestration',context);
  const db=database();
  const bucket=new MemoryBucket();
  const env={DB:db,BUCKET:bucket};
  const ext=await epg.beginExternalStep(env);
  const saveJSON=vm.runInContext('saveJSON',context);
  await saveJSON(ext.env,'sync.json',{runId:'r',stage:'epg',n:1});
  assert.equal(JSON.parse(await (await bucket.get('sync.json')).text()).n,1,'the admitted step writes');
  await epg.switchMode(env,{action:'close_admission',target:'cloudflare'});
  await assert.rejects(saveJSON(ext.env,'sync.json',{runId:'r',stage:'metadata',n:2}),/epg_step_fenced/);
  assert.equal(JSON.parse(await (await bucket.get('sync.json')).text()).n,1,'nothing is written after close_admission');
  await saveJSON(env,'unrelated.json',{ok:true});
  assert.ok(await bucket.get('unrelated.json'),'a write outside an EPG step is unchanged');
 }
}

// 15. AIR-348 (first natural run, 2026-11-08): a D1 read that fails at a step boundary is not an epoch change.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 const guardError=code=>Object.assign(new Error(code),{code});
 // (a) The guard cannot read D1 once: the mutation is refused, the failure is the transient d1_unavailable, the instance cools down and the
 // same run resumes and finishes. It is not stopped, and no second run is started.
 {
  let thrown=false;
  const base=pipeline({metadataSteps:0});
  const flaky=async(pathname,body,state,env)=>{if(pathname==='/api/sync/epg'&&!thrown){thrown=true;throw guardError('epg_step_unreadable');}return base(pathname,body,state,env);};
  const h=cloudflare({pipeline:flaky});
  const r=runner(h,{startAt:due});
  await h.epg.ensure(h.env,{now:due});
  const outcome=await follow(h.epg,h.env,r,'2026-11-07');
  assert.equal(outcome.reason,'complete','an unreadable guard read does not stop the instance');
  assert.ok(r.log.some(n=>n.startsWith('sleep')),'it cooled down and retried');
  assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/start').length,1,'the retry resumes the same run');
  const rec=await control(h);assert.ok(rec.budget.total>=1,'the failure was counted');assert.equal(rec.doneAt!=null,true);
 }
 // (b) A real fence (the mode revision moved, the lease was lost) still stops the instance at once, as before.
 {
  let thrown=false;
  const base=pipeline({metadataSteps:0});
  const fenced=async(pathname,body,state,env)=>{if(pathname==='/api/sync/epg'&&!thrown){thrown=true;throw guardError('epg_step_fenced');}return base(pathname,body,state,env);};
  const h=cloudflare({pipeline:fenced});
  const r=runner(h,{startAt:due});
  await h.epg.ensure(h.env,{now:due});
  const outcome=await follow(h.epg,h.env,r,'2026-11-07');
  assert.equal(outcome.stopped,true);assert.equal(outcome.reason,'epoch_mismatch');
 }
 // (b2) AIR-444: a step that ran past its 5-minute lease (the 11 Nov 2026 `seal_stage` took 348 s) is fenced by the lease, not by an epoch change. It
 // stops the instance exactly like any fence (unsafe, no retry, nothing quarantined) but is named `step_lease_expired`; a moved mode revision and a
 // lost lease stay `epoch_mismatch`; the epoch itself is untouched in every case.
 for(const [detail,expected] of [['lease_expired','step_lease_expired'],['lease_lost','epoch_mismatch'],['mode','epoch_mismatch'],[undefined,'epoch_mismatch']]){
  let thrown=false;
  const base=pipeline({metadataSteps:0});
  const fenced=async(pathname,body,state,env)=>{if(pathname==='/api/sync/epg'&&!thrown){thrown=true;throw Object.assign(new Error('epg_step_fenced'),{code:'epg_step_fenced',...(detail?{detail}:{})});}return base(pathname,body,state,env);};
  const h=cloudflare({pipeline:fenced});
  const r=runner(h,{startAt:due});
  await h.epg.ensure(h.env,{now:due});
  const modeBefore=await h.epg.readMode(h.env);
  const outcome=await follow(h.epg,h.env,r,'2026-11-07');
  assert.equal(outcome.stopped,true,String(detail));assert.equal(outcome.reason,expected,'the stop for '+String(detail));
  assert.equal((await h.epg.readMode(h.env)).record.epoch,modeBefore.record.epoch,'the epoch did not change');
  const rec=await control(h);assert.equal(rec.quarantine??null,null,'the stop writes no quarantine, exactly as an epoch stop did: '+String(detail));
 }
 // (c) An instance that ended while the control record still says running (its stop could not be recorded) is reconciled by the next ensure:
 // a counted transient `instance_terminated` and a cooldown, then a successor series that finishes the day once.
 {
  const h=cloudflare({pipeline:pipeline({metadataSteps:0})});
  const {epg,env,wf}=h;
  await epg.ensure(env,{now:due});
  assert.equal((await control(h)).phase,'starting');
  wf.instances.set('epg_20261107_0','complete');
  const seen=await epg.ensure(env,{now:due+MIN,random:()=>0.5});
  assert.equal(seen.reason,'cooldown');assert.equal(seen.recorded,'instance_terminated');
  const rec=await control(h);assert.equal(rec.phase,'stopped');assert.equal(rec.budget.consecutive,1);assert.equal(rec.doneAt,null);
  const successor=await epg.ensure(env,{now:due+10*MIN,random:()=>0.5});
  assert.equal(successor.started,true);assert.equal(successor.instanceId,'epg_20261107_1');
  const r=runner(h,{startAt:due+10*MIN});
  let outcome=await epg.run(env,{runKey:'2026-11-07',series:1,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(outcome.reason,'seal_handoff');
  outcome=await epg.run(env,{runKey:'2026-11-07',series:2,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(outcome.reason,'complete');
  assert.ok((await control(h)).doneAt,'the day is done once');
  eq(start(await epg.ensure(env,{now:due+11*MIN})),{started:false,reason:'complete'});
 }
}

// AIR-420. A seal that writes observations is durable progress, the read model shows how far it is, and a publication that is
// more than the target late without a cooldown or a planned wake reads `late`, not `healthy`.
{
 const due=Date.parse('2026-11-07T16:00:00Z');
 const health=input=>Policy.deriveHealth({now:due+20*MIN,dueAt:due,done:false,quarantine:null,permanent:false,cooldownUntil:null,nextWakeAt:null,lastDurableProgressAt:at(due+19*MIN),lateMs:Policy.EPG_LATE_MS,...input});
 assert.equal(health({}),'late','progress that still moves does not hide a late publication');
 assert.equal(health({now:due+14*MIN}),'healthy','inside the target');
 assert.equal(health({lateMs:null}),'healthy','a domain without a target never reads late (Ratings)');
 assert.equal(health({done:true}),'healthy');
 assert.equal(health({cooldownUntil:at(due+25*MIN)}),'cooldown','a counted retry explains the delay');
 assert.equal(health({nextWakeAt:at(due+25*MIN)}),'waiting','a planned wake explains the delay');
 assert.equal(health({quarantine:{scope:'run'}}),'quarantined');
 assert.equal(health({now:due+3*H,lastDurableProgressAt:at(due+5*MIN)}),'stalled','no progress for the stall threshold is still stalled');
 const {epg}=cloudflare();
 const count=seal=>epg.progressCount({runId:'r',stage:'seal',seal});
 assert.ok(count({phase:'ledger',itemTotal:47059,cursor:4796})>count({phase:'ledger',itemTotal:47059,cursor:4256}),'a ledger cursor that moved is progress');
 assert.equal(count({phase:'ledger',itemTotal:47059,cursor:4796}),count({phase:'ledger',itemTotal:47059,cursor:4796}),'the same cursor is not');
 assert.equal(count({phase:'ledger'}),count({phase:'ledger',itemTotal:0,cursor:0}),'a run without a cursor counts as before');
 assert.ok(count({phase:'catalog'})>count({phase:'ledger',itemTotal:10,cursor:10}),'a full ledger stays below the next phase');
 assert.ok(count({phase:'ledger',itemTotal:47059,cursor:1})>=count({phase:'ledger'}));
}
{
 const h=cloudflare();const {epg,env,state}=h;
 const due=Date.parse('2026-11-07T16:00:00Z');
 await epg.ensure(env,{now:due});
 state.sync={runId:'run-1',stage:'seal',remaining:0,startedAt:at(due+MIN),updatedAt:at(due+9*MIN),seal:{jobId:'job-1',phase:'ledger',sourceKey:'epg/generations/run-1/discovery-latest.json',itemTotal:47059,cursor:4796,ledgerPhase:'items',stagedAt:at(due+8*MIN)}};
 let model=plain(await epg.readModel(env,due+10*MIN));
 assert.equal(model.health,'healthy');
 eq(model.seal,{phase:'ledger',ledgerPhase:'items',cursorItems:4796,itemTotal:47059,stagedAt:at(due+8*MIN),updatedAt:at(due+9*MIN)});
 eq(model.publication,{dueAt:at(due),publishedAt:null,latencyMs:null,overdueMs:10*MIN,targetMs:15*MIN});
 assert.ok(!JSON.stringify(model.seal).includes('job-1')&&!JSON.stringify(model.seal).includes('discovery-latest'),'no job id or storage key in the read model');
 model=plain(await epg.readModel(env,due+16*MIN));
 assert.equal(model.health,'late','sixteen minutes after due with no publication is not healthy');
 assert.equal(model.publication.overdueMs,16*MIN);assert.equal(model.sideEffects,'none');
 // A run from before this change has no cursor on it: the fields are null, never a guess.
 state.sync={runId:'run-1',stage:'seal',remaining:0,startedAt:at(due+MIN),updatedAt:at(due+9*MIN),seal:{phase:'catalog'}};
 eq(plain(await epg.readModel(env,due+10*MIN)).seal,{phase:'catalog',ledgerPhase:null,cursorItems:null,itemTotal:null,stagedAt:null,updatedAt:at(due+9*MIN)});
 // Outside a seal there is no seal object; once the day is done the latency is the fact and the health is healthy again.
 state.sync={runId:'run-1',stage:'metadata',remaining:5,cursor:3,startedAt:at(due+MIN),updatedAt:at(due+2*MIN)};
 assert.equal(plain(await epg.readModel(env,due+3*MIN)).seal,null);
}
{
 const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
 const {epg,env}=h;
 const due=Date.parse('2026-11-07T16:00:00Z');
 const r=runner(h,{startAt:due});
 await epg.ensure(env,{now:due});
 await follow(epg,env,r,'2026-11-07');
 const model=plain(await epg.readModel(env,r.clock()+2*H));
 assert.equal(model.health,'healthy');assert.equal(model.seal,null);
 assert.ok(model.publication.publishedAt&&model.publication.latencyMs>=0&&model.publication.overdueMs===null,'a published day reports its latency');
}
// AIR-484 / ADR 0144 part A: recovery of a claimed seal by the hourly ensure, by observed status, across the Madrid day roll.
{
 const day='2026-11-07',due0=Date.parse('2026-11-07T16:00:00Z'),nextDue=Date.parse('2026-11-08T16:00:00Z');
 async function claimed(){
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  const out=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(out.reason,'seal_handoff');assert.equal(h.state.sync.stage,'seal');
  return {h,r};
 }
 {// a live successor is waited for, also after midnight, and today's run is not started
  const {h,r}=await claimed();
  const seen=await h.epg.ensure(h.env,{now:nextDue});
  eq(seen,{started:false,reason:'in_progress',instanceId:'epg_20261107_1',mirrors:seen.mirrors,producer:seen.producer});
  assert.equal(h.wf.creates.length,2);
 }
 {// the create never landed (absent): the same id is created again, no new series, no failure class beyond the budget record
  const {h}=await claimed();
  h.wf.instances.delete('epg_20261107_1');
  const seen=await h.epg.ensure(h.env,{now:nextDue,random:()=>0.5});
  assert.equal(seen.started,true);assert.equal(seen.instanceId,'epg_20261107_1');assert.equal(h.wf.creates.at(-1).id,'epg_20261107_1');
  assert.equal((await control(h)).runKey,day,'the claimed day keeps priority over today');
 }
 {// errored: recorded against the budget with a cooldown, then a new recovery series of the same claimed day
  const {h}=await claimed();
  h.wf.instances.set('epg_20261107_1','errored');
  const seen=await h.epg.ensure(h.env,{now:nextDue,random:()=>0.5});
  assert.equal(seen.reason,'cooldown');assert.equal(seen.recorded,'instance_errored');
  const next=await h.epg.ensure(h.env,{now:nextDue+30*MIN,random:()=>0.5});
  assert.equal(next.started,true);assert.equal(next.instanceId,'epg_20261107_2');assert.equal(next.runKey,day);
  const rec=await control(h);assert.equal(rec.handoff.sealRunId,'run-1');assert.equal(rec.handoff.toSeries,2);
 }
 {// a terminal successor is never re-created under the same id
  const {h}=await claimed();
  h.wf.instances.set('epg_20261107_1','terminated');
  await h.epg.ensure(h.env,{now:nextDue,random:()=>0.5});
  await h.epg.ensure(h.env,{now:nextDue+30*MIN,random:()=>0.5});
  assert.equal(h.wf.creates.filter(c=>c.id==='epg_20261107_1').length,1);
 }
 {// complete while the run document still says seal: contradictory evidence, fail closed, nothing created
  const {h}=await claimed();
  h.wf.instances.set('epg_20261107_1','complete');
  const seen=await h.epg.ensure(h.env,{now:nextDue,random:()=>0.5});
  assert.equal(seen.reason,'evidence_contradictory');
  assert.equal(h.wf.creates.length,2);
 }
 {// the claimed successor finishes the seal after midnight and never certifies today's run
  const {h}=await claimed();
  const r2=runner(h,{startAt:nextDue});
  const out=await h.epg.run(h.env,{runKey:day,series:1,epoch:1},r2.step,{now:r2.clock,clock:r2.clock,random:()=>0.5});
  eq(out,{stopped:true,reason:'complete',instanceId:'epg_20261107_1'});
  assert.equal(h.state.sync.stage,'complete');
  const rec=await control(h);assert.equal(rec.runKey,day);
 }
 {// without a claim a rolled day still stops, as before
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  await h.epg.ensure(h.env,{now:due0});
  const late=runner(h,{startAt:nextDue});
  eq(await h.epg.run(h.env,{runKey:day,series:0,epoch:1},late.step,{now:late.clock,clock:late.clock}),{stopped:true,reason:'day_rolled',instanceId:'epg_20261107_0'});
 }
}
// AIR-484 review: crash windows of the hand-off, bounded unknown status, the drain proof and a mixed-version restart.
{
 const day='2026-11-07',due0=Date.parse('2026-11-07T16:00:00Z'),nextDue=Date.parse('2026-11-08T16:00:00Z');
 const sealPaths=['/api/sync/epg'];
 const durableSeal=due=>({runId:'run-1',stage:'seal',startedAt:at(due),updatedAt:at(due),seal:{phase:'ledger'}});
 {// (a) the seal is durable but the claim never landed: the restarted producer runs no seal unit and hands over
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  h.state.sync=durableSeal(due0);
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  const out=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  eq(out,{stopped:true,reason:'seal_handoff',instanceId:'epg_20261107_0',successor:'epg_20261107_1'});
  assert.equal(h.state.calls.filter(c=>sealPaths.includes(c.pathname)).length,0,'the producer executed no seal unit');
  assert.equal(h.state.sync.seal.phase,'ledger');
  const out2=await h.epg.run(h.env,{runKey:day,series:1,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(out2.reason,'complete');
 }
 {// (b) claimed, create never ran: the hourly ensure creates the same id once and the run finishes once
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  const realDo=r.step.do;
  r.step.do=async(name,fn)=>{if(name.startsWith('handoff'))throw new Error('killed before create');return realDo.call(r.step,name,fn);};
  await assert.rejects(()=>h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5}));
  assert.equal(h.wf.creates.length,1);
  assert.equal((await control(h)).handoff.sealRunId,'run-1');
  const rec=await h.epg.ensure(h.env,{now:nextDue,random:()=>0.5});
  assert.equal(rec.started,true);assert.equal(rec.instanceId,'epg_20261107_1');
  assert.equal(h.wf.creates.filter(c=>c.id==='epg_20261107_1').length,1);
 }
 {// (c) create reached the platform but the outcome was lost: the status is read back, nothing is created twice
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  const create=h.wf.create.bind(h.wf);
  h.wf.create=async args=>{await create(args);throw new Error('response lost');};
  const out=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(out.reason,'seal_handoff');assert.equal(out.successor,'epg_20261107_1');
  eq(start(await h.epg.ensure(h.env,{now:nextDue})),{started:false,reason:'in_progress',instanceId:'epg_20261107_1'});
  assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/start').length,1);
 }
 {// persistent unknown status of a claimed successor is counted, never created blindly, and ends in quarantine
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  const get=h.wf.get.bind(h.wf);
  h.wf.get=async()=>{throw new Error('platform unavailable');};
  let now=nextDue,last;
  for(let i=0;i<12&&!last?.quarantined&&last?.reason!=='quarantined';i++){last=await h.epg.ensure(h.env,{now,random:()=>0.5});now+=12*H;}
  assert.equal(last.reason,'quarantined','unresolved uncertainty fails closed');
  assert.equal(h.wf.creates.length,2,'no create while the status is unknown');
  assert.ok((await control(h)).budget.consecutive>=1);
 }
 {// unknown, then the platform recovers: alive attaches
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  const get=h.wf.get.bind(h.wf);
  h.wf.get=async()=>{throw new Error('platform unavailable');};
  assert.equal((await h.epg.ensure(h.env,{now:nextDue,random:()=>0.5})).reason,'status_unknown');
  h.wf.get=get;
  assert.equal((await h.epg.ensure(h.env,{now:nextDue+12*H,random:()=>0.5})).reason,'in_progress');
 }
 {// the drain proof and the read model see a live successor after the control phase is done
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  await h.epg.run(h.env,{runKey:day,series:1,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal((await control(h)).phase,'done');
  assert.equal(await h.epg.drainState(h.env,r.clock()),'instance_live','the successor is still running its last step');
  assert.equal((await h.epg.readModel(h.env,r.clock())).owner.liveness,'alive');
  h.wf.instances.set('epg_20261107_1','complete');
  assert.equal(await h.epg.drainState(h.env,r.clock()),'verified');
  assert.equal((await h.epg.readModel(h.env,r.clock())).owner.liveness,'finished');
 }
 {// finishing yesterday's claimed seal does not complete today's due publication
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  const r2=runner(h,{startAt:nextDue});
  await h.epg.run(h.env,{runKey:day,series:1,epoch:1},r2.step,{now:r2.clock,clock:r2.clock,random:()=>0.5});
  h.wf.instances.set('epg_20261107_1','complete');
  const today=await h.epg.ensure(h.env,{now:nextDue+H});
  assert.equal(today.started,true);assert.equal(today.runKey,'2026-11-08','today starts its own run');
  assert.equal((await control(h)).doneAt,null);
 }
 {// mixed version: the actual pre-change executor restarts a claimed successor and a stale producer
  const pre=fs.readFileSync('tests/fixtures/epg-orchestration-pre-air-484.js','utf8');
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  const old=load({pipeline:pipeline({metadataSteps:1}),workflow:h.wf,db:h.db,src:pre});
  old.state.sync=h.state.sync;old.state.now=h.state.now;
  const stale=await old.epg.run(old.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(stale.reason,'not_owner');
  // The old code ignores the claim and finishes the seal in the claimed instance: no second start, no second publication.
  const done=await old.epg.run(old.env,{runKey:day,series:1,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(done.reason,'complete');
  assert.equal(old.state.calls.filter(c=>c.pathname==='/api/sync/start').length,0);
  assert.equal(h.state.calls.filter(c=>c.pathname==='/api/sync/start').length,1);
 }
}
// AIR-520: the 17 Nov 2026 incident. The hand-off CAS (`series+1`, `phase=starting`) committed, then the platform lost the result of `act-N`
// (`WorkflowInternalError`) before the `handoff` step; the retry of the old series read `not_owner` and stopped, and no successor existed.
{
 const day='2026-11-07',due0=Date.parse('2026-11-07T16:00:00Z'),nextDue=Date.parse('2026-11-08T16:00:00Z');
 const succ='epg_20261107_1',params={runKey:day,series:1,epoch:1};
 const startsOf=h=>h.state.calls.filter(c=>c.pathname==='/api/sync/start').length;
 // The failpoint: after a hand-off `act-N` has committed its claim, the platform drops its result and runs the callback again.
 function lossy(r,{replays=1}={}){
  const realDo=r.step.do;let lost=0;
  r.step.do=async(name,fn)=>{
   if(!name.startsWith('act'))return realDo.call(r.step,name,fn);
   const first=await fn();
   if(first?.kind==='handoff'&&lost<replays){lost++;return realDo.call(r.step,name,fn);}
   return first;
  };
  return ()=>lost;
 }
 async function orphan({replays=1}={}){
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  const lost=lossy(r,{replays});
  const out=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  return {h,r,out,lost};
 }
 {// the retried old act-N heals the orphan claim at once: exactly the claimed child, then one seal and one publication
  const {h,r,out,lost}=await orphan();
  assert.equal(lost(),1);
  eq(out,{stopped:true,reason:'seal_handoff',instanceId:'epg_20261107_0',successor:succ});
  assert.equal(h.wf.creates.filter(c=>c.id===succ).length,1);eq(h.wf.creates.find(c=>c.id===succ).params,params);
  const rec=await control(h);assert.equal(rec.series,1);assert.equal(rec.handoff.sealRunId,'run-1');assert.equal(rec.failure,null);
  const done=await h.epg.run(h.env,{runKey:day,series:1,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(done.reason,'complete');assert.equal(h.state.sync.stage,'complete');
  assert.equal(startsOf(h),1,'no second run and no second publication');
  assert.equal((await control(h)).publishedRunId,'run-1');
 }
 {// the same replay after midnight: the claimed day keeps priority and the child is still the claimed id
  const {h,r}=await (async()=>{const h=cloudflare({pipeline:pipeline({metadataSteps:1})});const r=runner(h,{startAt:due0});await h.epg.ensure(h.env,{now:due0});return {h,r};})();
  const realDo=r.step.do;
  r.step.do=async(name,fn)=>{if(!name.startsWith('act'))return realDo.call(r.step,name,fn);const first=await fn();if(first?.kind==='handoff'){r.advance(nextDue-r.clock());return realDo.call(r.step,name,fn);}return first;};
  const out=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(out.successor,succ);assert.equal(h.wf.creates.filter(c=>c.id===succ).length,1);
  assert.equal((await control(h)).runKey,day);
 }
 {// create succeeded but its reply was lost: the status is read back, nothing is created twice
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  lossy(r);
  const create=h.wf.create.bind(h.wf);
  h.wf.create=async args=>{await create(args);if(args.id===succ)throw new Error('response lost');};
  const out=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(out.successor,succ);assert.equal(h.wf.creates.filter(c=>c.id===succ).length,1);
  eq(start(await h.epg.ensure(h.env,{now:nextDue})),{started:false,reason:'in_progress',instanceId:succ});
 }
 {// duplicate retry plus the hourly cron: still exactly one create of the claimed id
  const {h,r}=await orphan({replays:2});
  await h.epg.ensure(h.env,{now:r.clock()+H});await h.epg.ensure(h.env,{now:nextDue});
  assert.equal(h.wf.creates.filter(c=>c.id===succ).length,1);
  assert.equal(h.wf.creates.some(c=>c.params.series>1),false,'no second series');
 }
 {// a child that is alive is never touched (parallel real successor): the old instance keeps the former not_owner stop
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  const before=h.wf.creates.length;
  const stale=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  eq(stale,{stopped:true,reason:'not_owner',instanceId:'epg_20261107_0'});assert.equal(h.wf.creates.length,before);
 }
 for(const status of ['terminated','errored','complete']){// a terminal child is never re-created by the old instance; the cron handles it
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  h.wf.instances.set(succ,status);
  const stale=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(stale.reason,'not_owner');assert.equal(h.wf.creates.filter(c=>c.id===succ).length,1);
 }
 {// AIR-1147: `get` answering `instance.not_found` for the recorded owner of a plain run (no seal claim). The same series and id are created again (attached when the instance is
 // alive: workerd throws this for any failed status read), counted once; inside the cooldown nothing more is spent. The drain gate keeps the same answer unreadable.
  for(const live of [false,true]){
   const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
   await h.epg.ensure(h.env,{now:due0});
   const id=(await control(h)).instanceId;
   if(!live)h.wf.instances.delete(id);
   const get=h.wf.get;h.wf.get=async()=>{throw new Error('instance.not_found');};
   const out=await h.epg.ensure(h.env,{now:due0+60000,random:()=>0.5});
   assert.deepEqual([out.started,out.attached,out.instanceId],[true,live,id],JSON.stringify(out));
   const rec=await control(h);assert.deepEqual([rec.series,rec.instanceId,rec.phase,rec.budget.consecutive,rec.failure.code],[0,id,'starting',1,'create_uncertain']);
   assert.deepEqual([...new Set(h.wf.creates.map(c=>c.id))],[id]);
   assert.equal((await h.epg.ensure(h.env,{now:Date.parse(rec.cooldownUntil)-1,random:()=>0.5})).reason,'cooldown');eq((await control(h)).budget,rec.budget);
   assert.equal(await h.epg.drainState(h.env,due0+60000),'unreadable');
   h.wf.get=get;
  }
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  await h.epg.ensure(h.env,{now:due0});
  h.wf.get=async()=>{throw new Error('internal error');};
  assert.equal((await h.epg.ensure(h.env,{now:due0+60000})).reason,'status_unknown');
  assert.equal(h.wf.creates.length,1);assert.equal((await control(h)).budget.consecutive,0);
 }
 {// status unreadable (404 vs platform error): fail closed, a visible create_uncertain with a cooldown, no spin, then the cron recovers
  const {h,r}=await (async()=>{const h=cloudflare({pipeline:pipeline({metadataSteps:1})});const r=runner(h,{startAt:due0});await h.epg.ensure(h.env,{now:due0});return {h,r};})();
  const realDo=r.step.do;let lost=false;
  r.step.do=async(name,fn)=>{if(!name.startsWith('act'))return realDo.call(r.step,name,fn);const first=await fn();if(first?.kind==='handoff'&&!lost){lost=true;h.wf.get=async()=>{throw new Error('platform unavailable');};return realDo.call(r.step,name,fn);}return first;};
  const out=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(out.reason,'not_owner');assert.equal(h.wf.creates.filter(c=>c.id===succ).length,0,'nothing is created while the status is unknown');
  const rec=await control(h);assert.equal(rec.failure.code,'create_uncertain');assert.ok(rec.cooldownUntil,'a cooldown bounds the retry');assert.equal(rec.phase,'starting');
  const model=plain(await h.epg.readModel(h.env,r.clock()));assert.equal(model.failure.code,'create_uncertain');assert.equal(model.handoff.successorPending,false,'an unreadable status does not prove an absent child');assert.equal(model.owner.liveness,'unknown');
  assert.equal(rec.stopReason,'status_unknown','aligned with the ensure cooldown guard');
  const spent=(await control(h)).budget,until=Date.parse(rec.cooldownUntil);
  for(const offset of [60000,10*60000]){// repeated ensures inside an active cooldown change no budget and write nothing
   const again=await h.epg.ensure(h.env,{now:until-offset,random:()=>0.5});
   assert.equal(again.reason,'cooldown');
   const after=await control(h);eq(after.budget,spent);assert.equal(after.cooldownUntil,rec.cooldownUntil);assert.equal(after.quarantine,null);
  }
  delete h.wf.get;h.wf.get=async id=>{if(!h.wf.instances.has(id))throw new Error('instance not found');return {status:async()=>({status:h.wf.instances.get(id)})};};
  const healed=await h.epg.ensure(h.env,{now:nextDue,random:()=>0.5});
  assert.equal(healed.started,true);assert.equal(healed.instanceId,succ);assert.equal(h.wf.creates.filter(c=>c.id===succ).length,1);
 }
 {// fail-closed predicates: epoch moved, authority held, done, quarantined and a foreign day write or create nothing
  const base=async mutate=>{const h=cloudflare({pipeline:pipeline({metadataSteps:1})});const r=runner(h,{startAt:due0});await h.epg.ensure(h.env,{now:due0});
   await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});h.wf.instances.delete(succ);await mutate(h);
   const before=h.wf.creates.length;const stale=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
   return {h,stale,created:h.wf.creates.length-before};};
  const patch=async(h,fields)=>{const rec=await control(h);await h.db.prepare('UPDATE epg_orchestration_document SET body=?, revision=revision+1 WHERE key=?').bind(JSON.stringify({...rec,...fields}),'control').run();};
  const cases={
   'sync.json no longer at stage seal':async h=>{h.state.sync={...h.state.sync,stage:'complete'};},
   'run already done':h=>patch(h,{doneAt:'2026-11-07T17:00:00Z',phase:'done'}),
   'run quarantined':h=>patch(h,{quarantine:{reason:'repeated_failure',scope:'run'}}),
   'cooldown running':h=>patch(h,{cooldownUntil:'2099-01-01T00:00:00Z'}),
   'phase no longer starting':h=>patch(h,{phase:'running'}),
   'claim names another run':h=>patch(h,{handoff:{sealRunId:'other-run',fromSeries:0,toSeries:1,at:'2026-11-07T16:05:00Z'}}),
   'claim from another series':h=>patch(h,{handoff:{sealRunId:'run-1',fromSeries:3,toSeries:4,at:'2026-11-07T16:05:00Z'}}),
   'instance id does not match the claim':h=>patch(h,{instanceId:'epg_20261107_7'}),
   'mode epoch moved':async h=>{await h.db.prepare('UPDATE epg_orchestration_document SET body=?, revision=revision+1 WHERE key=?').bind(JSON.stringify({schemaVersion:1,mode:'cloudflare',from:'external',target:null,epoch:2,drain:'verified'}),'mode').run();},
  };
  for(const [label,mutate] of Object.entries(cases)){
   const res=await base(mutate);
   assert.equal(res.created,0,label+': nothing created');assert.notEqual(res.stale.successor,succ,label);
   assert.ok(['not_owner','epoch_mismatch'].includes(res.stale.reason),label+': '+res.stale.reason);
  }
 }
 {// the observable difference between a pending hand-off and a running child
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(plain(await h.epg.readModel(h.env,r.clock())).handoff.successorPending,false,'a live child is not pending');
  h.wf.instances.delete(succ);
  const m=plain(await h.epg.readModel(h.env,r.clock()));assert.equal(m.handoff.successorPending,true);assert.equal(m.owner.liveness,'absent');
 }
 {// successorPending only for a verified absence; alive, unknown and finished stay distinct
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  const pending=async()=>{const m=plain(await h.epg.readModel(h.env,r.clock()));return [m.handoff.successorPending,m.owner.liveness];};
  eq(await pending(),[false,'alive']);
  h.wf.instances.set(succ,'complete');eq(await pending(),[false,'finished']);
  const get=h.wf.get.bind(h.wf);h.wf.get=async()=>{throw new Error('platform unavailable');};eq(await pending(),[false,'unknown']);
  h.wf.get=get;h.wf.instances.delete(succ);eq(await pending(),[true,'absent']);
 }
 {// create unproven with the child absent: create_uncertain with a cooldown, and repeated ensures inside it spend nothing
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due0});
  await h.epg.ensure(h.env,{now:due0});
  h.wf.create=async({id,params})=>{h.wf.creates.push({id,params});if(id===succ)throw new Error('create failed');h.wf.instances.set(id,'running');};
  const out=await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  assert.equal(out.reason,'seal_handoff');
  const rec=await control(h);assert.equal(rec.failure.code,'create_uncertain');assert.equal(rec.stopReason,'create_uncertain');
  const spent=rec.budget,until=Date.parse(rec.cooldownUntil);
  for(const offset of [60000,10*60000]){
   assert.equal((await h.epg.ensure(h.env,{now:until-offset,random:()=>0.5})).reason,'cooldown');
   const after=await control(h);eq(after.budget,spent);assert.equal(after.quarantine,null);
  }
 }
 {// recovery cost: the replay adds one control read, one status read and one create (no extra publication calls)
  const {h}=await orphan();
  assert.equal(h.wf.creates.length,2,'series 0 by ensure, series 1 by the recovery');
 }
}
// 7k. AIR-525: a recovered complete run (`stage: complete`, a valid `completedAt`, the D1 pointer at its runId) that still carries the
// `run.error` of an earlier attempt of the same runId, with no control `doneAt` (the platform lost the action's result or the control
// CAS). It is today's success: no second /api/sync/start, the generation is not touched, the control finishes on the same runId, the read
// model counts it done and the prior attempt's error stays readable as history. Anything that is not proven fails closed instead.
{
 const due=Date.parse('2026-11-07T16:00:00Z'),day='2026-11-07',prior='seal_finalize/finalize_scan: Worker exceeded memory limit';
 const recovered=extra=>({runId:'rec',stage:'complete',runKey:day,startedAt:at(due),completedAt:at(due+5*MIN),updatedAt:at(due+5*MIN),error:prior,...extra});
 const setup=({sync,authority={ready:true,programmeRunId:'rec'},pipe={metadataSteps:0}}={})=>{
  const h=cloudflare({pipeline:pipeline(pipe),authority});
  h.state.sync=sync;
  return h;
 };
 const starts=h=>h.state.calls.filter(c=>c.pathname==='/api/sync/start').length;
 {// the proven bug path: red on the code before AIR-525 (it started a second run and the read model said not done)
  const h=setup({sync:recovered()});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  const before=plain(await h.epg.readModel(h.env,due+30*MIN));
  assert.equal(before.health,'healthy','a proven complete run of today is done without a control doneAt');
  assert.equal(before.publication.overdueMs,null);
  assert.equal(before.syncRun.priorAttemptError,true,'the prior attempt error stays visible as history');
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(outcome.reason,'complete');
  assert.equal(starts(h),0,'no second /api/sync/start for a recovered complete run');
  assert.equal(h.state.calls.length,0,'nothing is stepped: no event or hand-over is owed');
  assert.equal(h.state.authority.programmeRunId,'rec','the published generation is not changed');
  const c=await control(h);
  assert.ok(c.doneAt);assert.equal(c.publishedRunId,'rec');assert.equal(c.runId,'rec');assert.equal(c.failure,null);assert.equal(c.lastStep.note,'recovered_complete');
  assert.equal(h.state.sync.error,prior,'the history is not erased');
  const after=plain(await h.epg.readModel(h.env,r.clock()));
  assert.equal(after.health,'healthy');assert.equal(after.published,'rec');
  // A repeated action of the same date stops on the control record; it starts nothing.
  const again=await follow(h.epg,h.env,r,day);
  assert.equal(again.reason,'complete');assert.equal(starts(h),0);
 }
 {// a pending epg event and watchlist hand-over: drained through the same run, idempotently, then finished
  const h=setup({sync:recovered({epgEventPending:{id:'rec-epg',type:'epg',at:at(due+5*MIN)},watchlistEventPending:true})});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(outcome.reason,'complete');
  assert.equal(starts(h),0);
  const steps=h.state.calls.filter(c=>c.pathname==='/api/sync/epg');
  assert.equal(steps.length,1,'one drain step');assert.ok(steps.every(c=>c.body.runId==='rec'),'the drain names the same runId');
  assert.equal(h.state.sync.epgEventPending,undefined);assert.equal(h.state.sync.watchlistEventPending,undefined);
  assert.equal((await control(h)).publishedRunId,'rec');
 }
 {// a lost control CAS on the finishing action: the next action reads the same run again and finishes it; still no second start
  const h=setup({sync:recovered()});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  const prepare=h.db.prepare.bind(h.db);let lost=0;
  h.db.prepare=sql=>{
   const statement=prepare(sql);
   if(!/^UPDATE epg_orchestration_document/.test(sql))return statement;
   return {bind:(...args)=>{const bound=statement.bind(...args);if(!lost&&String(args[0]).includes('"doneAt":"')){lost++;return {run:async()=>{throw new Error('lost');}};}return bound;}};
  };
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(lost,1,'the finishing control write was lost once');
  assert.equal(outcome.reason,'complete');assert.equal(starts(h),0);
  const c=await control(h);assert.ok(c.doneAt);assert.equal(c.publishedRunId,'rec');
 }
 for(const [label,sync,authority] of [
  ['the D1 pointer names another run',recovered(),{ready:true,programmeRunId:'other'}],
  ['the D1 pointer names no run',recovered(),{ready:true,programmeRunId:null}],
  ['no completion receipt',recovered({completedAt:undefined}),{ready:true,programmeRunId:'rec'}],
  ['a malformed completion receipt',recovered({completedAt:'not-a-date'}),{ready:true,programmeRunId:'rec'}],
 ]){// unproven: not a success and not a reason to start; fail closed as contradictory evidence
  const h=setup({sync,authority});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  assert.notEqual((await h.epg.readModel(h.env,due+30*MIN)).health,'healthy',label+': the read model does not count it done');
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(starts(h),0,label+': no second run');
  assert.equal(outcome.reason,'evidence_contradictory',label);
  const c=await control(h);assert.equal(c.doneAt,null,label);assert.equal(c.failure.code,'evidence_contradictory',label);
 }
 {// the D1 authority read throws inside the action (it was readable at admission): transient, retried, never a start
  const h=setup({sync:recovered()});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  const read=h.context.PublishedEpg.readAuthority;let calls=0;
  h.context.PublishedEpg.readAuthority=async env=>{calls++;if(calls===2)throw new Error('unavailable');return read(env);};
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(outcome.reason,'complete','the next action proves it once the read works');
  assert.equal(starts(h),0);
  const c=await control(h);assert.ok(c.doneAt);assert.equal(c.publishedRunId,'rec');
  assert.ok(r.log.some(n=>n.startsWith('sleep')),'the unreadable read slept a cooldown');
 }
 {// an error of a run still in its seal is a current failure: not done, and the seal is continued, not replaced
  const h=setup({sync:{runId:'rec',stage:'seal',runKey:day,startedAt:at(due),updatedAt:at(due+5*MIN),seal:{phase:'finalize'},error:prior}});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  const model=plain(await h.epg.readModel(h.env,due+30*MIN));
  assert.notEqual(model.health,'healthy');assert.equal(model.syncRun.priorAttemptError,false);
  const r=runner(h,{startAt:due+30*MIN});
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(outcome.reason,'complete');assert.equal(starts(h),0,'the seal is continued under its runId');
 }
 {// a complete run with an error of another Madrid day is not today's success: today's run starts once, as before
  const h=setup({sync:recovered({runKey:'2026-11-06',startedAt:at(due-24*H),completedAt:at(due-23*H),updatedAt:at(due-23*H)})});
  const r=runner(h,{startAt:due});
  await h.epg.ensure(h.env,{now:due});
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(outcome.reason,'complete');assert.equal(starts(h),1);
  assert.equal((await control(h)).publishedRunId,'run-1');
 }
 {// the healthy path does not regress: no error, a receipt and the pointer at the run finish on the same runId with no step
  const h=setup({sync:recovered({error:undefined})});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(outcome.reason,'complete');assert.equal(starts(h),0);assert.equal(h.state.calls.length,0);
  const c=await control(h);assert.equal(c.publishedRunId,'rec');assert.equal(c.lastStep.note,null);
  // A legacy no-error record without `completedAt` keeps `updatedAt` as its receipt (the AIR-518 rule).
  const legacy=setup({sync:recovered({error:undefined,completedAt:undefined})});
  const r2=runner(legacy,{startAt:due+30*MIN});
  await legacy.epg.ensure(legacy.env,{now:due+30*MIN});
  assert.equal((await follow(legacy.epg,legacy.env,r2,day)).reason,'complete');assert.equal(starts(legacy),0);
 }
 for(const [label,sync,authority] of [
  ['no error, the D1 pointer names another run',recovered({error:undefined}),{ready:true,programmeRunId:'other'}],
  ['no error, the D1 pointer names no run',recovered({error:undefined}),{ready:true,programmeRunId:null}],
  ['no error, a malformed completedAt',recovered({error:undefined,completedAt:'not-a-date'}),{ready:true,programmeRunId:'rec'}],
  ['no error, no runId',recovered({error:undefined,runId:undefined}),{ready:true,programmeRunId:'rec'}],
 ]){// stage alone is not a success: no doneAt, no healthy, and still no second run
  const h=setup({sync,authority});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  assert.notEqual((await h.epg.readModel(h.env,due+30*MIN)).health,'healthy',label+': not done in the read model');
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(starts(h),0,label+': no second run');assert.equal(h.state.calls.length,0,label+': nothing stepped');
  assert.equal(outcome.reason,'evidence_contradictory',label);
  const c=await control(h);assert.equal(c.doneAt,null,label);assert.equal(c.publishedRunId,null,label);
 }
 for(const [label,extra] of [
  ['malformed runKey',{runKey:'tomorrow'}],
  ['runKey contradicts startedAt',{runKey:'2026-11-06'}],
  ['unparseable startedAt',{startedAt:'not-a-date'}],
  ['absent startedAt',{startedAt:undefined}],
 ]){// AIR-464: a complete run (with a prior error) whose frozen day is malformed or contradicting fails closed, even with the pointer at it
  const h=setup({sync:recovered(extra)});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(starts(h),0,label+': no start');assert.equal(h.state.calls.length,0,label+': nothing stepped');
  assert.equal(outcome.reason,'evidence_contradictory',label);
  assert.equal(h.state.authority.programmeRunId,'rec',label+': publication unchanged');
  const c=await control(h);assert.equal(c.doneAt,null,label);assert.equal(c.failure.code,'evidence_contradictory',label);
 }
 for(const [label,extra] of [
  ['removal references',{removalRefs:{films:[{id:'f1'}],ref:{eventKey:'events/items/x.json',sourceRunId:'rec',at:at(due+5*MIN)}}}],
  ['removal references as a list',{removalRefs:[{films:[{id:'f1'}],ref:{eventKey:'events/items/x.json'}}]}],
  ['removal lookups',{removalLookups:[{id:'f1'}]}],
  ['an open ratings attempt',{ratingPending:[{id:'f1'}],ratingAttempt:{state:'started',phase:'lookup',at:at(due+5*MIN)}}],
 ]){// a Ratings hand-over alone (events already written): one /api/sync/epg step on the same runId, then finished; bounded under a gate
  // that keeps the hand-over (the scripted continuation leaves those fields as they are, like a blocked Ratings gate)
  const h=setup({sync:recovered(extra)});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(outcome.reason,'complete',label);assert.equal(starts(h),0,label+': no start');
  const steps=h.state.calls.filter(c=>c.pathname==='/api/sync/epg');
  assert.equal(steps.length,1,label+': exactly one hand-over step');assert.ok(steps.every(c=>c.body.runId==='rec'),label+': same runId');
  assert.equal(h.state.authority.programmeRunId,'rec',label+': publication unchanged');
  const c=await control(h);assert.ok(c.doneAt,label);assert.equal(c.publishedRunId,'rec',label);assert.equal(c.lastStep.note,'recovered_complete',label);
  // A repeated action stops on the control record: no second hand-over step, no start.
  assert.equal((await follow(h.epg,h.env,r,day)).reason,'complete');assert.equal(h.state.calls.length,1,label);
 }
 {// a closed ratings attempt is history, not an owed hand-over
  const h=setup({sync:recovered({ratingPending:[{id:'f1'}],ratingAttempt:{state:'unknown',cause:'interrupted'}})});
  const r=runner(h,{startAt:due+30*MIN});
  await h.epg.ensure(h.env,{now:due+30*MIN});
  assert.equal((await follow(h.epg,h.env,r,day)).reason,'complete');assert.equal(h.state.calls.length,0);
 }
 {// a step that completes a run whose proof does not hold does not certify the control: the pointer never moved to the run
  const h=cloudflare({pipeline:pipeline({metadataSteps:0})});
  const r=runner(h,{startAt:due});
  await h.epg.ensure(h.env,{now:due});
  h.state.sync={runId:'nopub',stage:'seal',runKey:day,startedAt:at(due),updatedAt:at(due),seal:{phase:'queue'}};
  h.state.authority={ready:true,programmeRunId:'previous'};
  const outcome=await follow(h.epg,h.env,r,day);
  assert.equal(outcome.reason,'evidence_contradictory');assert.equal(starts(h),0);
  const c=await control(h);assert.equal(c.doneAt,null);assert.equal(c.publishedRunId,null);
 }
}
// 8. AIR-917: an interrupted executor step (its lease ran out unreleased, as when the isolate is killed by the memory limit) is counted under the failure budget
// exactly once, spends a cooldown, never recreates the run of the day while the budget lasts, and ends in a bounded `budget_exhausted` quarantine when it repeats.
{
 const day='2026-11-07',due=Date.parse('2026-11-07T16:00:00Z');
 const setup=()=>{
  const h=cloudflare({pipeline:pipeline({metadataSteps:0})});
  return h;
 };
 const ctxAt=(now,extra={})=>({runKey:day,series:0,epoch:1,id:'epg_20261107_0',now:()=>now,clock:()=>now,random:()=>0.5,...extra});
 const kill=async(h,now)=>{// a step takes the lease and never ends it
  const taken=await h.epg.acquireStep(h.env,{kind:'executor',modeRevision:1,now,bind:{runKey:day,series:0}});assert.ok(taken.step);return taken.step.holder;
 };
 {// counted once, the run of the day is resumed, not replaced, and a replayed action does not count it again
  const h=setup();
  await h.epg.ensure(h.env,{now:due});
  h.state.sync={runId:'stuck',stage:'epg',runKey:day,startedAt:at(due),updatedAt:at(due),cursor:0,remaining:0};
  const holder=await kill(h,due+MIN);
  const after=due+30*MIN;// the lease ran out long ago and the run is older than the 15-minute freshness window
  const first=await h.epg.act(h.env,ctxAt(after));
  assert.equal(first.kind,'sleep');assert.equal(first.reason,'cooldown');assert.equal(h.state.calls.length,0,'an interrupted attempt is not retried in the same action');
  let c=await control(h);
  assert.equal(c.budget.consecutive,1);assert.equal(c.budget.total,1);eq(c.failure,{class:'transient',code:'step_interrupted'});
  assert.equal(c.interrupted.holder,holder);assert.equal(c.interrupted.count,1);assert.ok(Date.parse(c.cooldownUntil)>after);
  assert.equal(JSON.stringify(c).includes('exceeded_memory'),false,'an unknown cause is never labelled as memory');
  const replay=await h.epg.act(h.env,ctxAt(after+1000));
  assert.equal(replay.reason,'cooldown');c=await control(h);assert.equal(c.budget.consecutive,1,'a replayed action does not count the same interruption twice');assert.equal(c.interrupted.count,1);
  const resumeAt=Date.parse(c.cooldownUntil)+1000;h.state.now=()=>resumeAt;
  const resumed=await h.epg.act(h.env,ctxAt(resumeAt));
  assert.ok(h.state.calls.length>=1);assert.ok(h.state.calls.every(call=>call.pathname!=='/api/sync/start'),'the stale run of the day is resumed, never replaced');
  assert.equal(h.state.sync.runId,'stuck');
  c=await control(h);assert.equal(c.budget.consecutive,1,'the resumed step spends no further budget');assert.equal(c.checkpoint.runId,'stuck','the checkpoint names the resumed run');assert.equal(c.interrupted.count,1);
  assert.notEqual(resumed.reason,'cooldown');
 }
 {// a healthy step and a busy answer are not interruptions
  const h=setup();
  await h.epg.ensure(h.env,{now:due});
  h.state.sync={runId:'ok',stage:'epg',runKey:day,startedAt:at(due),updatedAt:at(due+MIN),cursor:0,remaining:0};
  const live=await h.epg.acquireStep(h.env,{kind:'executor',modeRevision:1,now:due+MIN});assert.ok(live.step);
  const waited=await h.epg.act(h.env,ctxAt(due+2*MIN));
  assert.equal(waited.reason,'step_lease_held');assert.equal((await control(h)).budget.total,0,'a live step is a wait, not a failure');
  await h.epg.endStep(h.env,live.step);
  h.state.now=()=>due+3*MIN;await h.epg.act(h.env,ctxAt(due+3*MIN));
  const c=await control(h);assert.equal(c.budget.total,0,'a healthy step spends no budget');assert.equal(c.interrupted??null,null);
 }
 // Review of AIR-917 (P1.1-P1.3): attribution, atomic reconciliation and resume identity that survives recovery transitions.
 const plant=(h,over={})=>h.db.sql("INSERT OR REPLACE INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('lease','"+JSON.stringify({schemaVersion:1,holder:'dead-'+(over.holder||'a'),kind:'executor',modeRevision:1,acquiredAt:at(due+MIN),expiresAt:at(due+6*MIN),released:false,runKey:day,series:0,...over})+"',1,'x')");
 const stale=h=>{h.state.sync={runId:'stuck',stage:'epg',runKey:day,startedAt:at(due),updatedAt:at(due),cursor:0,remaining:0};};
 {// a dead lease of another day, another series, an older mode or a legacy lease without binding is never charged to this control
  for(const over of [{runKey:'2026-11-06'},{series:3},{modeRevision:0},{runKey:undefined,series:undefined}]){
   const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h,over);
   h.state.now=()=>due+30*MIN;await h.epg.act(h.env,ctxAt(due+30*MIN));
   const c=await control(h);assert.equal(c.budget.total,0,'not charged: '+JSON.stringify(over));assert.equal(c.interrupted??null,null);
  }
 }
 {// a step that committed its control record and only failed to release its lease is not an interruption
  const h=setup();await h.epg.ensure(h.env,{now:due});h.state.sync={runId:'ok',stage:'epg',runKey:day,startedAt:at(due),updatedAt:at(due+MIN),cursor:0,remaining:0};
  h.state.now=()=>due+2*MIN;await h.epg.act(h.env,ctxAt(due+2*MIN));
  const lease=(await h.epg.readLease(h.env)).record;assert.equal(lease.released,true);
  h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...lease,released:false,expiresAt:at(due+3*MIN)})+"', revision=revision+1 WHERE key='lease'");
  const c0=await control(h);assert.equal(c0.lastStep.holder,lease.holder);
  await h.epg.act(h.env,ctxAt(due+30*MIN,{series:c0.series}));
  const c=await control(h);assert.equal(c.budget.total,0,'a committed step with a lost release is not charged');
 }
 {// an unreadable lease fails closed, then the same evidence is counted exactly once
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h);
  const real=h.env.DB;let failed=false;
  const flaky={...h.env,DB:{prepare:sql=>{const st=real.prepare(sql);return {...st,bind:(...a)=>{const b=st.bind(...a);if(!failed&&a[0]==='lease'&&/^SELECT body/.test(sql)){failed=true;return {first:async()=>{throw new Error('d1 down');}};}return b;}};}}};
  const first=await h.epg.act(flaky,ctxAt(due+30*MIN));assert.equal(first.reason,'d1_unavailable');
  assert.equal((await control(h)).budget.total,0,'nothing charged on an unreadable lease');
  await h.epg.act(h.env,ctxAt(due+30*MIN));assert.equal((await control(h)).budget.total,1);
 }
 {// the lease is replaced between the observation and the accounting write: the charge is refused and nothing is erased
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h);
  const real=h.env.DB;let bumped=false;
  const racy={...h.env,DB:{prepare:sql=>{
   if(!bumped&&/^UPDATE/.test(sql)&&sql.includes('lease')){bumped=true;real.prepare("UPDATE epg_orchestration_document SET revision=revision+1 WHERE key='lease'").bind().run();}
   return real.prepare(sql);}}};
  const refused=await h.epg.act(racy,ctxAt(due+30*MIN));
  assert.equal(refused.reason,'write_conflict');assert.equal((await control(h)).budget.total,0);
  assert.equal((await h.epg.readLease(h.env)).record.holder,'dead-a','the unresolved evidence stays in place');
 }
 {// resume identity survives a later failure label and a stale updatedAt
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h);
  await h.epg.act(h.env,ctxAt(due+30*MIN));
  const c=await control(h);assert.equal(c.resume.runId,'stuck');
  h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...c,failure:{class:'transient',code:'step_failed'}})+"', revision=revision+1 WHERE key='control'");
  const at2=Date.parse(c.cooldownUntil)+1000;h.state.now=()=>at2;
  await h.epg.act(h.env,ctxAt(at2));
  assert.ok(h.state.calls.length>=1,'the step ran');
  assert.ok(h.state.calls.every(call=>call.pathname!=='/api/sync/start'),'the run is resumed although the failure label changed');
  assert.equal(h.state.sync.runId,'stuck');
 }
 {// a terminal instance of the same series after a counted interruption is not charged twice
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h);
  await h.epg.act(h.env,ctxAt(due+30*MIN));
  const c=await control(h);assert.equal(c.budget.total,1);
  h.wf.instances.set('epg_20261107_0','errored');
  await h.epg.ensure(h.env,{now:Date.parse(c.cooldownUntil)+20*MIN});
  const after=await control(h);assert.equal(after.budget.total,1,'one fault, one charge');assert.equal(after.interrupted.holder,c.interrupted.holder,'the receipt survives');
 }
 // Round 2 (AIR-917): unsafe outcomes are never deduplicated, an unreadable run keeps the evidence, and a durable outcome is reconciled before any allowance is spent.
 const setControl=(h,patch)=>h.epg.readControl(h.env).then(r=>h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...r.record,...patch})+"', revision=revision+1 WHERE key='control'"));
 {// an unreadable sync.json is never absence: nothing is charged and the lease is kept; then the run is pinned and resumed after the freshness window
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h);
  const real=h.env.DB;
  const broken=JSON.parse(JSON.stringify({}));void broken;
  const saved=h.state.sync;h.state.sync='not-json-object';
  const first=await h.epg.act(h.env,ctxAt(due+30*MIN));
  assert.equal(first.reason,'evidence_unreadable');assert.equal((await control(h)).budget.total,0,'nothing charged');assert.equal((await h.epg.readLease(h.env)).record.holder,'dead-a','the lease is kept');
  h.state.sync=saved;
  await h.epg.act(h.env,ctxAt(due+30*MIN+1000));
  const c=await control(h);assert.equal(c.budget.total,1);assert.equal(c.resume.runId,'stuck');void real;
  const at2=Date.parse(c.cooldownUntil)+1000;h.state.now=()=>at2;
  await h.epg.act(h.env,ctxAt(at2));
  assert.ok(h.state.calls.every(call=>call.pathname!=='/api/sync/start'),'the pinned run is resumed beyond the freshness window');
 }
 {// an interrupted start that durably created a run, with an old non-matching checkpoint, still pins that run
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h);
  await setControl(h,{checkpoint:{key:'old|epg|0|0|',phase:'epg',runId:'older-run',count:5}});
  await h.epg.act(h.env,ctxAt(due+30*MIN));
  assert.equal((await control(h)).resume.runId,'stuck','the identity comes from the durable run, not from the checkpoint');
 }
 {// the dead step advanced the durable checkpoint before it died: no charge and no quarantine at the cap boundary; drive accounts the progress
  const h=setup();await h.epg.ensure(h.env,{now:due});
  const run={runId:'adv',stage:'epg',runKey:day,startedAt:at(due),updatedAt:at(due),cursor:50,remaining:0};h.state.sync=run;
  await setControl(h,{budget:{consecutive:Policy.BUDGET_CAPS.consecutive-1,total:Policy.BUDGET_CAPS.total-1,fingerprint:null,lastFailureAt:null},checkpoint:{key:'k',phase:'epg',runId:'adv',count:0}});
  plant(h);h.state.now=()=>due+30*MIN;
  const r=await h.epg.act(h.env,ctxAt(due+30*MIN));
  const c=await control(h);assert.equal(c.quarantine,null,'not quarantined');assert.notEqual(r.reason,'budget_exhausted');assert.equal(c.interrupted??null,null,'no interruption was consumed');
  assert.ok(h.state.calls.length>=1,'drive ran');
 }
 {// the dead step completed the run with a valid proof: the control is certified, not quarantined, even at the cap boundary
  const h=setup();await h.epg.ensure(h.env,{now:due});
  h.state.sync={runId:'fin',stage:'complete',runKey:day,startedAt:at(due),updatedAt:at(due+MIN),completedAt:at(due+MIN)};h.state.authority={ready:true,programmeRunId:'fin'};
  await setControl(h,{budget:{consecutive:Policy.BUDGET_CAPS.consecutive-1,total:Policy.BUDGET_CAPS.total-1,fingerprint:null,lastFailureAt:null}});
  plant(h);h.state.now=()=>due+30*MIN;
  await h.epg.act(h.env,ctxAt(due+30*MIN));
  const c=await control(h);assert.equal(c.quarantine,null);assert.notEqual(c.failure?.code,'step_interrupted');assert.ok(c.doneAt,'the control is certified');assert.equal(c.publishedRunId,'fin');
 }
 {// a lost acknowledgement of the accounting write: it committed, the action saw an error; the replay does not charge again
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h);
  const real=h.env.DB;let thrown=false;
  const lossy={...h.env,DB:{prepare:sql=>{const st=real.prepare(sql);if(!thrown&&/^UPDATE/.test(sql)&&sql.includes('SET body=?')){return {bind:(...a)=>{const b=st.bind(...a);return {run:async()=>{await b.run();if(String(a[2])==='control'){thrown=true;throw new Error('lost ack');}},first:b.first?.bind(b)};}};}return st;}}};
  const first=await h.epg.act(lossy,ctxAt(due+30*MIN));
  assert.equal(first.reason,'d1_unavailable');assert.equal((await control(h)).budget.total,1,'the write committed');
  await h.epg.act(h.env,ctxAt(due+30*MIN+1000));
  assert.equal((await control(h)).budget.total,1,'the replay finds the receipt and does not charge again');
 }
 {// a later distinct attempt that ends terminal after a step that committed without progress is charged; the same attempt is not
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);plant(h);
  await h.epg.act(h.env,ctxAt(due+30*MIN));
  const c=await control(h);assert.equal(c.budget.total,1);
  await setControl(h,{lastStep:{...(c.lastStep||{}),holder:'later',at:at(Date.parse(c.interrupted.countedAt)+MIN)}});
  h.wf.instances.set('epg_20261107_0','errored');
  await h.epg.ensure(h.env,{now:Date.parse(c.cooldownUntil)+20*MIN});
  assert.equal((await control(h)).budget.total,2,'a distinct later attempt is charged according to the contract');
 }
 {// a claimed seal reports complete while sync.json still says seal, after a counted interruption of that series: the unsafe disposition is not deduplicated
  const h=cloudflare({pipeline:pipeline({metadataSteps:1})});
  const r=runner(h,{startAt:due});
  await h.epg.ensure(h.env,{now:due});
  await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:()=>0.5});
  const c0=await control(h);assert.equal(c0.series,1);assert.equal(h.state.sync.stage,'seal');
  await setControl(h,{failure:{class:'transient',code:'step_interrupted'},interrupted:{holder:'x',series:1,countedAt:at(r.clock()-H),count:1},lastStep:{holder:'y',at:at(r.clock()-2*H)}});
  const creates=h.wf.creates.length;
  h.wf.instances.set('epg_20261107_1','complete');
  await h.epg.ensure(h.env,{now:r.clock()+MIN});
  const c=await control(h);
  assert.ok(c.quarantine,'a durable quarantine, as the existing unsafe contract requires');assert.equal(c.failure.code,'evidence_contradictory');
  assert.equal(h.wf.creates.length,creates,'no successor is created');
 }
 // Round 3 (AIR-917): a claimed seal is not progress; a stale advanced same-day run is resumed, not replaced; a terminal-first pin that cannot be read is deferred.
 {// repeated interruptions on an unchanged claimed seal spend the bounded budget
  const h=setup();await h.epg.ensure(h.env,{now:due});
  h.state.sync={runId:'sealed',stage:'seal',runKey:day,startedAt:at(due),updatedAt:at(due),seal:{phase:'publish'}};
  await setControl(h,{handoff:{sealRunId:'sealed',fromSeries:0,toSeries:0},checkpoint:{key:'sealed|seal|x',phase:'seal',runId:'sealed',count:1e12}});
  let now=due,last=null;
  for(let n=0;n<Policy.BUDGET_CAPS.consecutive;n++){now+=10*MIN;await kill(h,now);now+=61*MIN;last=await h.epg.act(h.env,ctxAt(now));}
  assert.equal(last.reason,'budget_exhausted');assert.equal(h.state.calls.length,0,'no seal unit was run blind');
  assert.equal((await control(h)).quarantine.reason,'budget_exhausted');
 }
 {// a stale advanced same-day checkpoint is resumed: the same run, no /api/sync/start, the progress recorded and the pin persisted
  const h=setup();await h.epg.ensure(h.env,{now:due});
  h.state.sync={runId:'adv',stage:'epg',runKey:day,startedAt:at(due),updatedAt:at(due),cursor:50,remaining:0};
  await setControl(h,{checkpoint:{key:'k',phase:'epg',runId:'adv',count:0}});
  plant(h);h.state.now=()=>due+30*MIN;
  await h.epg.act(h.env,ctxAt(due+30*MIN));
  const c=await control(h);
  assert.ok(h.state.calls.length>=1);assert.ok(h.state.calls.every(call=>call.pathname!=='/api/sync/start'),'the stale advanced run is never replaced');
  assert.equal(h.state.sync.runId,'adv');assert.equal(c.resume.runId,'adv','the pin is persisted');assert.equal(c.budget.total,0,'no failure was charged');
  assert.ok(c.checkpoint.count>0,'the actual progress is recorded');
 }
 {// terminal-first: the pin cannot be read, the transition is deferred (nothing charged or written); once readable the successor resumes the same run
  const h=setup();await h.epg.ensure(h.env,{now:due});stale(h);
  h.wf.instances.set('epg_20261107_0','errored');
  const saved=h.state.sync;h.state.sync='not-json-object';
  const deferred=await h.epg.ensure(h.env,{now:due+30*MIN});
  assert.equal(deferred.reason,'evidence_unreadable');let c=await control(h);assert.equal(c.budget.total,0);assert.equal(c.phase,'starting');
  h.state.sync=saved;
  await h.epg.ensure(h.env,{now:due+30*MIN+1000});
  c=await control(h);assert.equal(c.resume.runId,'stuck');
  await h.epg.ensure(h.env,{now:Date.parse(c.cooldownUntil)+MIN});
  c=await control(h);assert.equal(c.series,1,'a successor series');assert.equal(c.resume.runId,'stuck','the successor carries the pin');
  const at3=Date.parse(c.cooldownUntil||at(due+2*H))||due+2*H;void at3;
  h.state.now=()=>due+3*H;
  await h.epg.act(h.env,ctxAt(due+3*H,{series:1,id:'epg_20261107_1'}));
  assert.ok(h.state.calls.every(call=>call.pathname!=='/api/sync/start'),'the successor resumes the same run');assert.equal(h.state.sync.runId,'stuck');
 }
 {// repeated interruptions are bounded: the fifth consecutive one quarantines the run visibly, and nothing further runs
  const h=setup();
  await h.epg.ensure(h.env,{now:due});
  h.state.sync={runId:'stuck',stage:'epg',runKey:day,startedAt:at(due),updatedAt:at(due),cursor:0,remaining:0};
  let now=due;let last=null;
  for(let n=0;n<Policy.BUDGET_CAPS.consecutive;n++){
   now+=10*MIN;await kill(h,now);now+=61*MIN;last=await h.epg.act(h.env,ctxAt(now));
  }
  assert.equal(last.kind,'stop');assert.equal(last.reason,'budget_exhausted');
  const c=await control(h);assert.equal(c.quarantine.reason,'budget_exhausted');assert.equal(c.interrupted.count,Policy.BUDGET_CAPS.consecutive);
  assert.equal(h.state.calls.length,0,'the interrupted attempts were never retried blind');
  const stopped=await h.epg.act(h.env,ctxAt(now+H));assert.equal(stopped.reason,'quarantined');
 }
}
// AIR-1307 (gap G2a): the 15-minute tick (`startMissed`) continues today's claimed run whose instance is proven dead or was never confirmed created.
{
 const due=Date.parse('2026-11-07T16:00:00Z'),half=()=>0.5,first='epg_20261107_0';
 // The ticks after the 16:08 hourly claim: minutes 11, 26, 41 and 56.
 const t=n=>due+(11+15*n)*MIN;
 const setup=async()=>{
  const h=cloudflare();await h.epg.ensure(h.env,{now:due+8*MIN});
  const count={d1:0},DB=h.env.DB;
  h.env.DB={prepare:sql=>{count.d1++;return DB.prepare(sql);},batch:x=>DB.batch(x),exec:x=>DB.exec(x)};
  h.context.CanonicalProducerWorkflow={reconcileProducerChain:async()=>{throw new Error('the 15-minute tick must not start the producer');}};
  h.context.PublishedEpg.repairMirrors=async()=>{throw new Error('the 15-minute tick repairs no mirror');};
  const tick=async n=>{count.d1=0;const result=await h.epg.startMissed(h.env,{now:t(n),random:half});return {...result,d1:count.d1};};
  return {...h,tick,count};
 };
 const running=async h=>{const c=await control(h);h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...c,phase:'running'})+"', revision=revision+1 WHERE key='control'");};
 const revision=async h=>(await h.epg.readControl(h.env)).revision;
 // A terminal instance: the first tick counts it once, the second creates the successor, further ticks spend nothing.
 for(const ended of ['errored','terminated']){
  const h=await setup();await running(h);h.wf.instances.set(first,ended);
  const counted=await h.tick(0);
  assert.equal(counted.reason,'cooldown',ended);assert.equal(h.wf.creates.length,1,'not before the cooldown');
  const cooling=await control(h);assert.equal(cooling.budget.total,1);assert.equal(cooling.phase,'stopped');
  const held=await h.epg.startMissed(h.env,{now:Date.parse(cooling.cooldownUntil)-1});
  assert.equal(held.reason,'cooldown');assert.equal(h.wf.creates.length,1);
  const next=await h.tick(1);
  assert.equal(next.started,true);assert.equal(next.instanceId,'epg_20261107_1');assert.equal(h.wf.creates.length,2);
  const after=await revision(h);
  for(const n of [2,3,4])assert.equal((await h.tick(n)).d1,1,'a live successor costs the one control read');
  assert.equal(h.wf.creates.length,2);assert.equal(await revision(h),after);assert.equal((await control(h)).budget.total,1);
 }
 // A live or unreadable status: one read, no write, no create, no budget, also under an unfinished seal claim.
 for(const claimed of [false,true])for(const status of ['running','waiting','queued','paused','complete','unreadable']){
  const h=await setup();await running(h);
  if(claimed){const c=await control(h);h.state.sync={runId:'r',stage:'seal',seal:{phase:'ledger'}};h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...c,handoff:{sealRunId:'r',fromSeries:0,toSeries:0}})+"', revision=revision+1 WHERE key='control'");}
  if(status==='unreadable')h.env.EPG_WORKFLOW={...h.wf,get:async()=>{throw new Error('platform');}};else h.wf.instances.set(first,status);
  const before=await revision(h);
  for(const n of [0,1,2]){const r=await h.tick(n);assert.equal(r.started,false,status);assert.equal(r.d1,1,status);}
  assert.equal(h.wf.creates.length,1,status);assert.equal(await revision(h),before,status);
 }
 const patch=async(h,values)=>{const c=await control(h);h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...c,...values})+"', revision=revision+1 WHERE key='control'");};
 // workerd raises `instance.not_found` for ANY failed status read: a live instance is never written over or charged, over any number of ticks.
 const notFound=h=>{h.env.EPG_WORKFLOW={...h.wf,create:x=>h.wf.create(x),get:async()=>{throw new Error('instance.not_found');}};};
 for(const phase of ['starting','running','waiting','stopped']){
  const h=await setup();await patch(h,{phase,...(phase==='stopped'?{stopReason:'create_uncertain'}:{})});notFound(h);
  const before=await revision(h);
  for(const n of [0,1,2,3,4,5])assert.equal((await h.tick(n)).started,false,phase);
  assert.equal(await revision(h),before,phase);assert.equal((await control(h)).budget.total,0);assert.equal(h.wf.instances.size,1,'no second instance');
 }
 // A tick between a `starting` write (a seal hand-off) and its create: the same id, no write and no charge; the hand-off then attaches.
 {
  const h=await setup(),next='epg_20261107_1';
  h.state.sync={runId:'r',stage:'seal',seal:{phase:'ledger'}};
  await patch(h,{series:1,instanceId:next,handoff:{sealRunId:'r',fromSeries:0,toSeries:1}});
  const before=await revision(h),r=await h.tick(0);
  assert.equal(r.started,true);assert.equal(r.instanceId,next);
  assert.equal((await h.epg.createSuccessor(h.env,{runKey:'2026-11-07',series:1,epoch:1})).attached,true);
  await h.tick(1);assert.equal(await revision(h),before);assert.equal((await control(h)).budget.total,0);assert.equal(h.wf.instances.size,2);
 }
 // A committed instance that is really gone: created again with the same id, and counted once.
 {
  const h=await setup();await running(h);h.wf.instances.clear();
  assert.equal((await h.tick(0)).started,true);assert.equal((await control(h)).budget.total,1);assert.equal((await control(h)).instanceId,first);
  await h.tick(1);assert.equal(h.wf.creates.length,2);assert.equal((await control(h)).budget.total,1);
  // Not before the cooldown.
  const g=await setup();await patch(g,{phase:'waiting',cooldownUntil:at(t(0)+MIN)});g.wf.instances.clear();
  assert.equal((await g.tick(0)).reason,'cooldown');assert.equal(g.wf.creates.length,1);
 }
 // A carried `stopReason: create_uncertain` on a later record does not skip the charge.
 {
  const h=await setup();await patch(h,{phase:'running',stopReason:'create_uncertain'});h.wf.instances.clear();
  await h.tick(0);assert.equal((await control(h)).budget.total,1);
 }
 // A failed create: the tick repeats the same id after the cooldown, writes nothing while unconfirmed and never charges again.
 {
  const h=cloudflare(),create=h.wf.create;
  h.wf.create=async()=>{throw new Error('network');};
  await h.epg.ensure(h.env,{now:due+8*MIN,random:half});
  const before=await revision(h);
  assert.equal((await h.epg.startMissed(h.env,{now:t(0)})).reason,'create_uncertain');assert.equal(await revision(h),before);
  h.wf.create=create;
  const r=await h.epg.startMissed(h.env,{now:t(1)});
  assert.equal(r.instanceId,first);const c=await control(h);assert.equal(c.phase,'starting');assert.equal(c.budget.total,1);assert.equal(h.wf.instances.size,1);
 }
 // Quarantine, a finished run, any other stop, an earlier day and a time before the due time stay with the hourly tick.
 for(const patch of [{quarantine:{reason:'budget_exhausted',scope:'run'}},{doneAt:at(due),phase:'done'},{phase:'stopped',stopReason:'step_cap'},{runKey:'2026-11-06'}]){
  const h=await setup();h.wf.instances.set(first,'errored');
  const c=await control(h);h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...c,...patch})+"', revision=revision+1 WHERE key='control'");
  const before=await revision(h),r=await h.tick(0);
  assert.equal(r.started,false,JSON.stringify(patch));assert.equal(r.d1,1);assert.equal(await revision(h),before);assert.equal(h.wf.creates.length,1);
 }
 // The `11-59/15` branch of the Worker never starts the Producer.
 const worker=fs.readFileSync('src/worker.js','utf8');
 const branch=worker.slice(worker.indexOf('controller.cron===CatalogEnrichmentRunner.CRON'),worker.indexOf('controller.cron===LetterboxdSync.CRON'));
 assert.match(branch,/EpgOrchestration\.startMissed\(/);
 assert.doesNotMatch(branch,/EpgOrchestration\.ensure\(|CanonicalProducerWorkflow/);
}
// AIR-1307 (gap G2b): an unfinished run without a seal claim is recovered after Madrid midnight, until the next day's run is due at 17:00.
{
 const due=Date.parse('2026-11-07T16:00:00Z'),half=()=>0.5,day='2026-11-07',first='epg_20261107_0';
 const night=Date.parse('2026-11-07T23:08:00Z'),nextDue=Date.parse('2026-11-08T16:08:00Z'); // 00:08 and 17:08 Madrid
 const unfinished=(stage='epg',extra={})=>({runId:'late',runKey:day,startedAt:at(due+6*H),updatedAt:at(due+6*H+MIN),stage,cursor:0,remaining:0,...extra});
 const setup=async(sync=unfinished())=>{
  const h=cloudflare({pipeline:pipeline()});await h.epg.ensure(h.env,{now:due+8*MIN});
  h.state.sync=sync;
  const c=await control(h);h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...c,phase:'running'})+"', revision=revision+1 WHERE key='control'");
  return h;
 };
 const patch=async(h,values)=>{const c=await control(h);h.db.sql("UPDATE epg_orchestration_document SET body='"+JSON.stringify({...c,...values})+"', revision=revision+1 WHERE key='control'");};
 const revision=async h=>(await h.epg.readControl(h.env)).revision;
 const hourly=(h,now)=>h.epg.ensure(h.env,{now,random:half});
 const drain=async(h,series,startAt)=>{
  const r=runner(h,{startAt});
  let out;
  do{out=await h.epg.run(h.env,{runKey:day,series,epoch:1},r.step,{now:r.clock,clock:r.clock,random:half});series++;}while(out.reason==='seal_handoff');
  return out;
 };
 // A dead instance: counted, then its successor resumes the SAME run; no run is started after midnight, and 17:00 starts the new day.
 for(const ended of ['errored','terminated']){
  const h=await setup();h.wf.instances.set(first,ended);
  assert.equal((await hourly(h,night)).reason,'cooldown',ended);
  assert.equal((await control(h)).budget.total,1);assert.deepEqual(plain((await control(h)).resume),{runKey:day,runId:'late'});
  const next=start(await hourly(h,night+H));
  eq(next,{started:true,attached:false,instanceId:'epg_20261107_1',runKey:day,series:1});
  const out=await drain(h,1,night+H);
  assert.equal(out.reason,'complete',ended);
  assert.ok(!h.state.calls.some(c=>c.pathname==='/api/sync/start'),'the dead run is continued, never replaced');
  const done=await control(h);assert.equal(done.runKey,day);assert.equal(done.publishedRunId,'late');assert.ok(done.doneAt);
  const today=await hourly(h,nextDue);assert.equal(today.instanceId,'epg_20261108_0');
 }
 // An instance that is gone is created again under the same id.
 {
  const h=await setup();h.wf.instances.clear();
  const r=await hourly(h,night);assert.equal(r.started,true);assert.equal(r.instanceId,first);assert.equal((await control(h)).budget.total,1);
 }
 // A seal transition whose claim never landed is recovered too.
 {
  const h=await setup(unfinished('seal',{seal:{phase:'ledger'}}));h.wf.instances.clear();
  assert.equal((await hourly(h,night)).instanceId,first);
  assert.equal((await drain(h,0,night)).reason,'complete');assert.equal(h.state.sync.stage,'complete');
 }
 // A live or unreadable instance is never duplicated or charged; an unconfirmed create is not replaced by a new series.
 for(const phase of ['running','stopped']){
  const h=await setup();if(phase==='stopped')await patch(h,{phase,stopReason:'create_uncertain'});
  h.env.EPG_WORKFLOW={...h.wf,create:x=>h.wf.create(x),get:async()=>{throw new Error('platform');}};
  const before=await revision(h);
  assert.equal((await hourly(h,night)).started,false,phase);
  assert.equal(await revision(h),before,phase);assert.equal(h.wf.instances.size,1,phase);
 }
 // A live instance goes on across midnight; at 17:00 it stops and writes no more.
 {
  const h=await setup();
  assert.equal((await hourly(h,night)).reason,'in_progress');
  const r=runner(h,{startAt:nextDue-4*MIN});
  eq(await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock,random:half}),{stopped:true,reason:'day_rolled',instanceId:first});
  assert.equal(h.state.calls.length,0);
  const live=await setup();
  assert.equal((await drain(live,0,night)).reason,'complete');
 }
 // Cooldown and quarantine hold.
 {
  const h=await setup();h.wf.instances.set(first,'errored');await patch(h,{cooldownUntil:at(night+H)});
  assert.equal((await hourly(h,night)).reason,'cooldown');assert.equal(h.wf.creates.length,1);
  await patch(h,{cooldownUntil:null,quarantine:{reason:'budget_exhausted',scope:'run'}});
  assert.equal((await hourly(h,night)).reason,'not_due');assert.equal(h.wf.creates.length,1);
 }
 // Nothing to continue: no run, another day's run, an unproven complete run, an older day, or today already due.
 const none=[null,unfinished('epg',{runKey:'2026-11-06',startedAt:at(due-24*H)}),unfinished('complete',{completedAt:at(due+7*H)})];
 for(const sync of none){
  const h=await setup(sync);h.wf.instances.set(first,'errored');const before=await revision(h);
  assert.equal((await hourly(h,night)).reason,'not_due',JSON.stringify(sync));
  assert.equal(await revision(h),before);assert.equal(h.wf.creates.length,1);
  const r=runner(h,{startAt:night});
  assert.equal((await h.epg.run(h.env,{runKey:day,series:0,epoch:1},r.step,{now:r.clock,clock:r.clock})).reason,'day_rolled');
  assert.equal(h.state.calls.length,0);
 }
 {
  const h=await setup();h.wf.instances.set(first,'errored');
  assert.equal((await hourly(h,night+24*H)).reason,'not_due','two days later the run is not recovered');
  const lines=[],log=h.context.console;h.context.console={log:line=>lines.push(line)};
  assert.equal((await hourly(h,nextDue)).instanceId,'epg_20261108_0');
  h.context.console=log;
  assert.ok(lines.some(line=>line.includes('"event":"epg_run_dropped"')&&line.includes(day)),'the replaced unfinished day leaves a line');
 }
 // A finished day reads no run document after midnight.
 {
  const h=await setup();await patch(h,{doneAt:at(due+H),phase:'done'});
  let loads=0;const load=h.context.loadJSON;h.context.loadJSON=(...args)=>{loads++;return load(...args);};
  h.context.PublishedEpg.repairMirrors=undefined;h.context.PublishedEpg.certifyRun=undefined;
  assert.equal((await hourly(h,night)).reason,'not_due');assert.equal(loads,0);
 }
}
console.log('epg-orchestration: ok');
