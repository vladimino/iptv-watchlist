// ADR 0180 at film_id: a start turned away by a live runner lease answers `already_running` with HTTP 200 and leaves the skipped Event of the blocking run, once; a dry run writes nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const OTHER={taskId:'task15',trigger:'scheduled',manifestSize:3};

export async function turnedAway({file,profileHash}){
 const copy=file+'.turned';fs.copyFileSync(file,copy);
 let race=null;
 const db=d1Standin(copy,{onQuery:text=>race?.(text),onBatch:statements=>{for(const statement of statements)race?.(statement.text);}});
 await runtimeEndToEnd({file:copy,db,profileHash,scenario:async({tool,env})=>{
  readyFilms(copy);
  const count=table=>sql(copy,'SELECT COUNT(*) n FROM '+table)[0].n;
  const skipped=()=>sql(copy,"SELECT event_key,state,event_json FROM prediction_event_outbox WHERE kind='skipped' ORDER BY rowid");
  const start=args=>tool('prediction_batch_start',args);
  const refused=(out,runId)=>{assert.equal(out.isError,false,out.text);assert.equal(out.data.httpStatus,200,out.text);assert.equal(out.data.status,'already_running',out.text);assert.equal(out.data.runId,runId);assert.equal(out.data.heartbeatAt,undefined);};

  const owner=await start({taskId:'task00',trigger:'scheduled',manifestSize:3});
  assert.equal(owner.data.status,'running',owner.text);
  const runId=owner.data.runId,before=[count('prediction_run'),count('prediction_run_manifest'),env.BUCKET.records.size];
  const dry=await start({...OTHER,dryRun:true});
  assert.equal(dry.data.status,'dry_run',dry.text);assert.equal(skipped().length,0,'a dry run writes nothing');

  refused(await start(OTHER),runId);
  const [row]=skipped(),event=JSON.parse(row.event_json);
  assert.equal(row.event_key,'skipped:running-'+runId);assert.equal(row.state,'delivered');
  assert.deepEqual([event.presentation,event.reason,event.holderRunId,event.trigger],['batch_v2_skipped','already_running',runId,'scheduled']);
  assert.ok(event.holderAgeMs>=0);assert.ok(event.requestId);
  // repeats of the same blocking run add nothing; a live lease answers before the quota outcome
  refused(await start({trigger:'manual',manifestSize:3}),runId);
  refused(await start({...OTHER,capacity:{remainingPercent:0}}),runId);
  assert.equal(skipped().length,1);
  assert.deepEqual([count('prediction_run'),count('prediction_run_manifest')],before.slice(0,2));
  assert.equal([...env.BUCKET.records.keys()].filter(key=>key.includes('run-diagnostics')).length,0,'no R2 run diagnostic');

  // the lease is won between the early check and the acquire: the same answer and Event
  const rival='rival-run';
  sql(copy,"UPDATE prediction_lease SET expires_at=0,document_json=json_set(document_json,'$.expiresAt',0) WHERE name='runner'");
  let reads=0;
  // the lease reads of a labelled start: rejoin, early check, acquire
  race=text=>{if(!/^SELECT token.*FROM prediction_lease/.test(text)||++reads<3)return;race=null;const expiresAt=Date.now()+600000;sql(copy,`UPDATE prediction_lease SET expires_at=${expiresAt},token='rival',document_json=json_set(document_json,'$.runId','${rival}','$.owner','${rival}','$.expiresAt',${expiresAt}) WHERE name='runner'`);};
  refused(await start(OTHER),rival);
  assert.deepEqual(skipped().map(item=>item.event_key),['skipped:running-'+runId,'skipped:running-'+rival]);
 }});
 // The first refusal of a run writes (and moves the aux generation) under whatever its holder is doing: a real one fired just before the holder's own batch must not fail the holder.
 const prediction={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
 for(const [point,match] of [['manifest',/INSERT INTO prediction_run_manifest\b/],['version commit',/INSERT INTO film_prediction_version\b/],['terminal',/INSERT INTO prediction_event_outbox\b/]]){
  const under=file+'.under-'+point.replace(' ','-');fs.copyFileSync(file,under);
  let armed=null;
  const world=d1Standin(under,{onBatch:async statements=>{if(armed&&statements.some(statement=>match.test(statement.text))){const fire=armed;armed=null;await fire();}}});
  await runtimeEndToEnd({file:under,db:world,profileHash,scenario:async({tool})=>{
   readyFilms(under);
   let turned=null;const racer=async()=>{turned=await tool('prediction_batch_start',OTHER);};
   if(point==='manifest')armed=racer;
   const owner=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:3});
   assert.equal(owner.data.status,'running',point+': '+owner.text);
   const own={runId:owner.data.runId,taskId:'task00'};
   if(point==='version commit')armed=racer;
   const submitted=await tool('prediction_batch_submit',{...own,epoch:owner.data.lease.epoch,items:[{filmId:'film--1',prediction}]});
   assert.equal(submitted.isError,false,point+': '+submitted.text);
   assert.equal(sql(under,"SELECT COUNT(*) n FROM film_prediction_version WHERE run_id='"+own.runId+"'")[0].n,1,point+': '+submitted.text);
   if(point==='terminal')armed=racer;
   const completed=await tool('prediction_complete',own);
   assert.equal(completed.isError,false,point+': '+completed.text);
   assert.equal(armed,null,point+': the racer fired');assert.equal(turned.data.status,'already_running',point+': '+turned.text);
   const rows=sql(under,'SELECT event_key,state FROM prediction_event_outbox ORDER BY event_key');
   assert.deepEqual(rows.map(row=>[row.event_key,row.state]),[['skipped:running-'+own.runId,'delivered'],['stop:'+own.runId,'delivered']],point);
  }});
 }
 console.log('film prediction turned-away start: ok');
}
