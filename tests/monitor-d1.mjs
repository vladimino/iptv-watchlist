// AIR-1017 (ADR 0272): the Monitor's D1 control state for the offline tests. Running this file alone tests nothing.
// `monitorD1` is a scratch SQLite copy of the real migration chain (monitor_control and monitor_incident as 0094 makes them) behind the D1 stand-in.
// `attachMonitor` gives a test world that database and lets its assertions read the stored state in one document shape (`bucket.value('monitor/state.json')`):
// the alert entries, the queue and the clocks come from the rows; the stream facts, which are not stored, come from the last evaluation of that tick.
// Writing that key (`bucket.set('monitor/state.json', doc)`) is the reverse: it seeds the rows from a document. The runtime has no such object any more.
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

// The seeded row as the cutover left it (`imported_at` set): the runtime refuses a row without it (ADR 0272 node N5).
const IMPORTED="UPDATE monitor_control SET imported_at='2026-01-01T00:00:00.000Z', import_source='absent'";
export function monitorD1(options={}){
 const file=migratedCopy(path.join(dir,'m'+(databases++)+'.sqlite'),94);
 const db=d1Standin(file,{maxBinds:100,...options});
 const run=text=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
 run(IMPORTED);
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
 const rows=store.incidents();
 // No document before the first committed tick.
 if(!control?.imported_at||(control.heartbeat_at===null&&control.last_test_at===null&&!rows.length))return null;
 const json=text=>text===null?null:JSON.parse(text);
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

const literal=value=>value===null||value===undefined?'NULL':typeof value==='number'?String(value):typeof value==='boolean'?String(+value):"'"+String(value).replaceAll("'","''")+"'";
const insert=(table,row)=>'INSERT INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(literal).join(',')+');';
// Replace the stored state with the one a document describes: open entries, the queue in its order and the clocks.
export function seedState(store,doc){
 const issues=doc.alerts?.issues||{},rows=new Map();let sequence=0,cancelled=doc.cancelledUndelivered||0;
 for(const [key,e] of Object.entries(issues))rows.set(key,{issue_key:key,phase:'open',stream:e.stream||key.split('_')[0],severity:'degraded',critical:e.critical===true,first_seen_at:e.firstSeenAt,seen:e.seen||1,send_count:e.sendCount||0,last_sent_at:e.lastSentAt,
  send_day:e.sendDay||(e.lastSentAt||e.firstSeenAt).slice(0,10),sends_today:e.sendsToday||0,...(e.metrics?{metrics:JSON.stringify(e.metrics),metrics_at:e.metricsAt||e.firstSeenAt}:{})});
 for(const m of doc.outbox||[]){
  const recovery=m.kind==='recovery';
  // As a tick reconciles the queue: a recovery of an open issue is dropped, a queued alert with no open issue is cancelled and counted.
  if(recovery&&issues[m.key])continue;
  if(!recovery&&!issues[m.key]){cancelled++;continue;}
  if(recovery)rows.set(m.key,{issue_key:m.key,phase:'recovering',stream:m.stream||m.key.split('_')[0]});
  Object.assign(rows.get(m.key),{msg_id:m.id,msg_kind:m.kind,msg_queue_seq:++sequence,msg_queued_at:m.queuedAt,msg_critical:(recovery?m.wasCritical:m.critical)===true,msg_text:m.message||null,msg_first_seen_at:m.firstSeenAt||null});
 }
 const progress=doc.predictions?.progressBasis==='evidence'?doc.predictions.progressAt:null;
 const control={id:1,contract_version:1,ratings_superseded:doc.legacy?.ratings?.supersededBy==='letterboxd_sync',cancelled_undelivered:cancelled,queue_sequence:sequence,
  status_overall:doc.overall||null,status_streams:doc.overall?JSON.stringify((doc.streams||[]).map(({stream,state,issues:list})=>({stream,state,issues:list}))):null,
  prediction_progress_at:progress,prediction_progress_basis:progress?'evidence':null,prediction_unknown_since:doc.predictions?.unknownSince||null,discovery_unknown_since:doc.discovery?.unknownSince||null,
  producer_clock:doc.canonicalProducer?JSON.stringify(doc.canonicalProducer):null,hold_until:doc.holdUntil||null,delivery_failure_at:doc.lastDeliveryFailure?.at||null,delivery_failure_reason:doc.lastDeliveryFailure?.reason||null,
  last_test_at:doc.lastTestAt||null,heartbeat_at:doc.heartbeatAt||null};
 store.sql('DELETE FROM monitor_incident; DELETE FROM monitor_control;'+insert('monitor_control',control)+[...rows.values()].map(row=>insert('monitor_incident',row)).join('')+IMPORTED);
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
 const set=bucket.set?.bind(bucket);
 if(set)bucket.set=(key,doc)=>key===KEY?seedState(store,doc):set(key,doc);
 store.document=()=>documentOf(store,evaluation);
 // Back to the empty state of a cut-over database, for a test that starts a new episode.
 store.reset=()=>seedState(store,{});
 return store;
}
