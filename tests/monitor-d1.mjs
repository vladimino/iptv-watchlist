// AIR-1017 (ADR 0272): the Monitor's D1 control state for the offline tests. Running this file alone tests nothing.
// `monitorD1` is a scratch SQLite copy of the real migration chain (monitor_control and monitor_incident as 0094 makes them) behind the D1 stand-in.
// `attachMonitor` gives a test world that database and lets its assertions read the stored state in one document shape (`bucket.value('monitor/state.json')`):
// the alert entries, the queue and the clocks come from the rows; the stream facts, which are not stored, come from the last evaluation of that tick.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';

export const KEY='monitor/state.json';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-d1-'));
process.on('exit',()=>fs.rmSync(dir,{recursive:true,force:true}));
let databases=0;

export function monitorD1(options={}){
 const file=migratedCopy(path.join(dir,'m'+(databases++)+'.sqlite'),94);
 const db=d1Standin(file,{maxBinds:100,...options});
 const run=text=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
 return {file,db,sql:run,control:()=>run('SELECT * FROM monitor_control')[0]??null,incidents:()=>run('SELECT * FROM monitor_incident ORDER BY issue_key')};
}

const OWN=/monitor_control|monitor_incident|SELECT published_at FROM published_epg_generation WHERE programme_run_id=\?/;
// The Monitor's statements go to its database; every other statement stays with the binding the world already had.
export function routed(base,monitor){
 const other=()=>{if(!base)throw new Error('no database in this world');return base;};
 return {
  ...(base||{}),
  prepare:sql=>OWN.test(sql)?monitor.prepare(sql):other().prepare(sql),
  batch:statements=>statements.every(item=>OWN.test(item.text||''))?monitor.batch(statements):other().batch(statements),
 };
}

export function documentOf(store,evaluation=null){
 const facts=evaluation?.facts??null;
 const control=store.control();
 if(!control?.imported_at)return null;
 const rows=store.incidents(),json=text=>text===null?null:JSON.parse(text);
 const issues=Object.fromEntries(rows.filter(row=>row.phase==='open').map(row=>[row.issue_key,{severity:row.severity,critical:row.critical===1,firstSeenAt:row.first_seen_at,seen:row.seen,lastSentAt:row.last_sent_at,sendCount:row.send_count,sendDay:row.send_day,sendsToday:row.sends_today,stream:row.stream,...(row.metrics===null?{}:{metrics:json(row.metrics),metricsAt:row.metrics_at})}]));
 const outbox=rows.filter(row=>row.msg_id!==null).sort((a,b)=>a.msg_queue_seq-b.msg_queue_seq).map(row=>({id:row.msg_id,kind:row.msg_kind,key:row.issue_key,stream:row.stream,severity:row.msg_kind==='recovery'?'healthy':'degraded',
  ...(row.msg_kind==='recovery'?(row.msg_critical?{wasCritical:true}:{}):{critical:row.msg_critical===1}),message:row.msg_text,queuedAt:row.msg_queued_at,firstSeenAt:row.msg_first_seen_at,
  ...(row.msg_observed_at?{observedAt:row.msg_observed_at}:{}),...(row.msg_metrics?{metrics:json(row.msg_metrics)}:{}),...(row.msg_metrics_at?{metricsAt:row.msg_metrics_at}:{}),...(row.msg_ended_at?{endedAt:row.msg_ended_at}:{}),
  ...(row.msg_recovery_reason?{recoveryReason:row.msg_recovery_reason}:{}),...(row.msg_recovery_progress_at?{recoveryProgressAt:row.msg_recovery_progress_at}:{})}));
 const streams=(json(control.status_streams)||[]).map(stream=>({...stream,facts:facts?.[stream.stream]??null}));
 return {schemaVersion:1,overall:control.status_overall,heartbeatAt:control.heartbeat_at,streams,alerts:{issues},outbox,
  predictions:{progressAt:control.prediction_progress_at,progressBasis:control.prediction_progress_basis,unknownSince:control.prediction_unknown_since},
  discovery:{unknownSince:control.discovery_unknown_since},canonicalProducer:json(control.producer_clock),
  ...(control.ratings_superseded?{legacy:evaluation?.legacy??{ratings:{authoritative:false,supersededBy:'letterboxd_sync'}}}:{}),
  holdUntil:control.hold_until,lastTestAt:control.last_test_at,cancelledUndelivered:control.cancelled_undelivered,
  lastDeliveryFailure:control.delivery_failure_at?{at:control.delivery_failure_at,reason:control.delivery_failure_reason}:null};
}

export function attachMonitor({ctx,env,bucket,options}){
 const store=monitorD1(options);
 env.monitorStore=store;
 // `store.down` is a D1 outage of the Monitor's own tables; `store.reads` counts its statements.
 store.down=false;store.statements=[];
 const own={prepare:sql=>{if(store.down)throw new Error('D1_ERROR: monitor tables unavailable');store.statements.push(sql);return store.db.prepare(sql);},batch:items=>{if(store.down)throw new Error('D1_ERROR: monitor tables unavailable');return store.db.batch(items);}};
 env.DB=routed(env.DB&&Object.keys(env.DB).length?env.DB:null,own);
 let evaluation=null;
 if(ctx){
  const policy=vm.runInContext('typeof MonitorPolicy==="undefined"?null:MonitorPolicy',ctx);
  if(policy){const evaluate=policy.evaluateAll;policy.evaluateAll=(...args)=>{const out=evaluate(...args);evaluation=JSON.parse(JSON.stringify({facts:Object.fromEntries(out.streams.map(stream=>[stream.stream,stream.facts??null])),legacy:out.legacy??null}));return out;};}
 }
 const value=bucket.value?.bind(bucket);
 if(value)bucket.value=key=>key===KEY?documentOf(store,evaluation):value(key);
 store.document=()=>documentOf(store,evaluation);
 // Back to the seeded, not yet imported state: what deleting the old document meant for a test that starts a new episode.
 store.reset=()=>{bucket.records.delete(KEY);store.sql("DELETE FROM monitor_incident; DELETE FROM monitor_control; INSERT INTO monitor_control (id,contract_version,ratings_superseded,cancelled_undelivered,queue_sequence) VALUES (1,1,0,0,0)");};
 return store;
}
