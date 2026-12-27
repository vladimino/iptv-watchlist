// AIR-892 (ADR 0245 P12) preparation: the standing Task label of ADR 0195 and the runner lease, proven on the film.id route of the built Worker (MCP) before the legacy runner tests are retired.
// The legacy proof is tests/prediction-task-id.mjs. Offline, on copies of the flipped world.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const prediction={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
const items=[{filmId:'film--1',prediction}];

export async function taskOwnership({file,profileHash}){
 let copies=0;
 const scenario=async run=>{
  const copy=file+'.ownership'+(++copies);fs.copyFileSync(file,copy);
  await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async({tool,env,worker,jwt,site})=>{
   readyFilms(copy);
   const lease=()=>{const row=sql(copy,"SELECT expires_at,document_json FROM prediction_lease WHERE name='runner'")[0];return row?{...JSON.parse(row.document_json),expiresAt:Number(row.expires_at)}:null;};
   const expire=()=>sql(copy,"UPDATE prediction_lease SET expires_at=1, document_json=json_set(document_json,'$.expiresAt',1)");
   const runs=()=>sql(copy,'SELECT run_id,document_json FROM prediction_run ORDER BY run_id').map(row=>JSON.parse(row.document_json));
   // everything a run-scoped call of a Film run could write
   const state=tables=>JSON.stringify(tables.map(table=>sql(copy,'SELECT * FROM '+table)));
   const RUN_TABLES=['prediction_lease','prediction_run','prediction_run_manifest','prediction_batch_stage','film_prediction_version','film_prediction_pointer','film_prediction_retry'];
   const snapshot=()=>state([...RUN_TABLES,'prediction_event_outbox']);
   // a turned-away start: the run state only. Whether it leaves a skipped Event is not pinned here (the legacy runner records one).
   const runState=()=>state(RUN_TABLES);
   const start=(taskId,extra={})=>tool('prediction_batch_start',{...(taskId?{taskId}:{}),trigger:taskId?'scheduled':'manual',manifestSize:3,...extra});
   // MCP requires the label on every run call, so a caller without one reaches the runner only over the owner's HTTP API
   const http=async(path,body)=>{const waiting=[],response=await worker.fetch(new Request(site+'/api/enrichment/'+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:site,'Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify(body)}),env,{waitUntil:promise=>waiting.push(promise)});const text=await response.text();await Promise.allSettled(waiting);return {status:response.status,text,data:JSON.parse(text)};};
   const manualStart=()=>http('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'manual',manifestSize:3});
   const unlabelled=run=>{const own={runId:run.runId},fenced={...own,epoch:run.lease.epoch},wire=items.map(item=>({...item}));return [['heartbeat','heartbeat',own],['hold','batch/hold',{...fenced,items:wire}],['submit','batch/submit',{...fenced,items:wire}],['submit useHeld','batch/submit',{...fenced,useHeld:true}],['complete','complete',own]];};
   // every run-scoped tool, called with the given label
   const scoped=(run,taskId)=>{const own={runId:run.runId,taskId},fenced={...own,epoch:run.lease.epoch};return [
    ['manifest','prediction_batch_manifest',{...own,part:'envelope'}],['heartbeat','prediction_heartbeat',own],['hold','prediction_batch_hold',{...fenced,items}],
    ['submit','prediction_batch_submit',{...fenced,items}],['submit useHeld','prediction_batch_submit',{...fenced,useHeld:true}],['complete','prediction_complete',own]];};
   const refusedAsForeign=async(run,taskId,context)=>{
    const before=snapshot();
    for(const [name,toolName,args] of scoped(run,taskId)){
     const out=await tool(toolName,args),at=context+' '+name+': '+out.text;
     assert.equal(out.isError,true,at);assert.match(out.text,/wrong_owner/,at);assert.doesNotMatch(out.text,/film--|manifestHash/,'no payload of the run is disclosed, '+at);
    }
    assert.equal(snapshot(),before,context+': foreign calls wrote nothing');
   };
   const unlabelledRefused=async(run,context)=>{
    const before=snapshot();
    for(const [name,path,body] of unlabelled(run)){const out=await http(path,body),at=context+' '+name+': '+out.text;assert.equal(out.status,409,at);assert.equal(out.data.code,'wrong_owner',at);}
    assert.equal(snapshot(),before,context+': unlabelled calls wrote nothing');
   };
   await run({tool,start,manualStart,http,unlabelledRefused,lease,expire,runs,snapshot,runState,scoped,refusedAsForeign,copy});
  }});
 };

 // another Task, and a caller without a label: turned away at start and refused on every run-scoped call of a labelled run
 await scenario(async({tool,start,manualStart,lease,runs,runState,refusedAsForeign,unlabelledRefused})=>{
  const first=await start('task00');assert.equal(first.data.status,'running',first.text);
  assert.equal(lease().taskId,'task00');
  const before=runState();
  for(const [who,call] of [['task15',()=>start('task15')],['manual without label',manualStart]]){
   const turned=await call();
   assert.match(turned.text,/already_running/);assert.equal(turned.data.runId,first.data.runId,turned.text);assert.equal(turned.data.films,undefined,who+': nothing is assigned');
  }
  assert.equal(runState(),before,'a refused start assigns nothing and changes no run state');
  await refusedAsForeign(first.data,'task15','foreign label');
  await unlabelledRefused(first.data,'no label');
  assert.equal((await tool('prediction_heartbeat',{runId:first.data.runId,taskId:'task00'})).data.status,'running','the owner still holds the run');
  assert.equal(lease().taskId,'task00','a heartbeat keeps the label');assert.equal(runs().length,1);
 });

 // a run without a label cannot be operated or read by a Task, and a labelled start never joins it
 await scenario(async({start,manualStart,http,lease,refusedAsForeign})=>{
  const manual=await manualStart();assert.equal(manual.data.status,'running',manual.text);
  assert.equal(lease().taskId,undefined);
  await refusedAsForeign(manual.data,'task00','label on a label-free run');
  const turned=await start('task00');assert.match(turned.text,/already_running/);assert.equal(turned.data.films,undefined);
  const beat=await http('heartbeat',{runId:manual.data.runId});assert.equal(beat.data.status,'running',beat.text);
 });

 // the lease expires: the same Task gets a NEW run at the next epoch, the dead run is closed by it, and its late calls write nothing
 await scenario(async({tool,start,lease,expire,runs,snapshot,scoped})=>{
  const first=await start('task00');assert.equal(first.data.status,'running',first.text);
  expire();
  const dead=snapshot();
  for(const [name,toolName,args] of scoped(first.data,'task00').filter(([name])=>name!=='manifest'&&name!=='complete')){
   const out=await tool(toolName,args);assert.equal(out.isError,true,'expired '+name+': '+out.text);assert.match(out.text,/lease_lost/,'expired '+name);
  }
  assert.equal(snapshot(),dead,'an expired lease writes nothing');
  const next=await start('task00');
  assert.equal(next.data.status,'running',next.text);assert.notEqual(next.data.runId,first.data.runId);assert.equal(next.data.lease.epoch,first.data.lease.epoch+1);
  const old=runs().find(run=>run.runId===first.data.runId);
  assert.deepEqual([old.status,old.stopReason,old.recoveredByRunId],['partial','lease_lost_recovered',next.data.runId]);
  const after=snapshot();
  const late=await tool('prediction_batch_submit',{runId:first.data.runId,epoch:first.data.lease.epoch,taskId:'task00',items});
  assert.equal(late.isError,true,late.text);
  assert.equal(snapshot(),after,'a late handler of the expired run commits nothing');
  assert.equal(lease().runId,next.data.runId);
 });

 // concurrent starts: one run, whatever the labels
 await scenario(async({start,runs})=>{
  const same=await Promise.all([start('task00'),start('task00')]);
  assert.equal(runs().length,1,same.map(out=>out.text.slice(0,200)).join('\n'));
  assert.deepEqual([...new Set(same.map(out=>out.data.runId))],[runs()[0].runId],'both answers name the one run');
  assert.ok(same.some(out=>out.data.status==='running')&&same.every(out=>['running','start_pending'].includes(out.data.status)),JSON.stringify(same.map(out=>out.data.status)));
 });
 await scenario(async({start,runs})=>{
  const all=await Promise.all(['task00','task15','task30','task45'].map(taskId=>start(taskId)));
  const statuses=all.map(out=>out.data.status??out.text);
  assert.equal(statuses.filter(status=>status==='running').length,1,JSON.stringify(statuses));
  assert.equal(statuses.filter(status=>status==='already_running').length,3,JSON.stringify(statuses));
  assert.equal(runs().length,1);
 });

 // an unknown label is refused before anything is read or taken
 await scenario(async({tool,start,snapshot})=>{
  const before=snapshot();
  for(const taskId of ['task99','TASK00',' task00']){const out=await start(taskId);assert.equal(out.isError,true,taskId+': '+out.text);}
  assert.equal(snapshot(),before,'an unknown label writes nothing');
  const first=await start('task30');assert.equal(first.data.status,'running',first.text);
  const held=snapshot();
  assert.equal((await tool('prediction_heartbeat',{runId:first.data.runId,taskId:'task99'})).isError,true);
  assert.equal(snapshot(),held);
 });
 console.log('film prediction task ownership: ok');
}
