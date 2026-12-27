// A terminal Event whose first delivery failed stays `pending` in the outbox; the next film_id start delivers it, as the legacy start does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

export async function pendingDelivery({file,profileHash}){
 for(const route of ['r2','d1'])await deliveryAt({file,profileHash,route});
 console.log('film prediction pending Event delivery: ok');
}
async function deliveryAt({file,profileHash,route}){
 const copy=file+'.delivery-'+route;fs.copyFileSync(file,copy);
 let broken=false;
 const fail=text=>{if(broken&&/UPDATE prediction_event_outbox SET state\b/.test(text))throw new Error('D1_ERROR: injected delivery failure');};
 const db=d1Standin(copy,{onQuery:fail,onBatch:statements=>{for(const statement of statements)fail(statement.text);}});
 if(route==='d1')sql(copy,"UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-08T11:00:00.000Z' WHERE id=1");
 assert.equal(sql(copy,'SELECT mode FROM event_authority WHERE id=1')[0]?.mode==='d1',route==='d1',route+' route');
 await runtimeEndToEnd({file:copy,db,profileHash,scenario:async({tool,env})=>{
  readyFilms(copy);
  const rows=()=>sql(copy,"SELECT event_key,state,attempts FROM prediction_event_outbox WHERE kind='stop' ORDER BY rowid");
  const first=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:3});
  assert.equal(first.data.status,'running',first.text);
  const own={runId:first.data.runId,taskId:'task00'};
  broken=true;
  const done=await tool('prediction_complete',{...own,reason:'api_error'});
  assert.equal(done.isError,false,done.text);
  assert.deepEqual(rows().map(row=>[row.event_key,row.state]),[['stop:'+own.runId,'pending']]);
  broken=false;
  const next=await tool('prediction_batch_start',{taskId:'task15',trigger:'scheduled',manifestSize:3});
  assert.equal(next.isError,false,next.text);
  assert.deepEqual(rows().map(row=>[row.event_key,row.state]),[['stop:'+own.runId,'delivered']]);
  const run=JSON.parse(sql(copy,"SELECT document_json d FROM prediction_run WHERE run_id='"+own.runId+"'")[0].d);
  assert.equal(run.status,'partial','the delivery leaves the run record as it was closed');
  // the close of a dead run is delivered by the start that recovers it
  sql(copy,"UPDATE prediction_lease SET expires_at=0,document_json=json_set(document_json,'$.expiresAt',0) WHERE name='runner'");
  const third=await tool('prediction_batch_start',{taskId:'task30',trigger:'scheduled',manifestSize:3});
  assert.equal(third.isError,false,third.text);
  assert.deepEqual(rows().map(row=>row.state),['delivered','delivered'],route+': '+JSON.stringify(rows()));
  // both closes are readable Events, the recovered run's included
  for(const {event_key} of rows()){
   const id='enrichment-'+event_key.slice('stop:'.length);
   const seen=route==='d1'?sql(copy,"SELECT COUNT(*) n FROM event_record WHERE id='"+id+"'")[0].n:[...env.BUCKET.records.keys()].filter(key=>key.startsWith('events/items/')&&key.endsWith(id+'.json')).length;
   assert.equal(seen,1,route+': '+id);
  }
 }});
}
