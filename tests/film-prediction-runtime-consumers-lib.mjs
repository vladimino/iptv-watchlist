// ADR 0245: what the consumers of the legacy queue document answer after the flip, on the built Worker and the real fenced-and-flipped schema. The queue document of the old authority stays behind,
// frozen, and migration 0109 refuses every write of it: nothing may try to write it, fail because of it, or read the film.id runs as no progress. Offline.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import * as PredictionD1 from '../src/prediction-d1.js';
import {sql} from './prediction-d1-flow-lib.mjs';

// One top-level function of a source file, run alone over named stubs.
function lone(path,name,globals){
 const source=fs.readFileSync(new URL('../'+path,import.meta.url),'utf8'),from=source.indexOf('async function '+name+'(');
 assert.ok(from>=0,name);
 return vm.runInNewContext('('+source.slice(from,source.indexOf('\n}\n',from)+2)+')',globals);
}

async function seedFrozenQueue({file,env}){
 const triggers=sql(file,"SELECT name,sql FROM sqlite_master WHERE name LIKE 'prediction_serving_closes_prediction_queue_%'");
 for(const trigger of triggers)sql(file,'DROP TRIGGER '+trigger.name);
 const queue={schemaVersion:8,pending:['frozen'],hotPending:['frozen'],coldPending:[],priority:{},work:{},retries:{},priorityCount:1,coldRemaining:0,hotCount:1,coldCount:0,programmeRunId:'p1',refreshedAt:'2026-12-15T10:00:00.000Z',profileVersion:3,lastBatch:null,lastCheckAt:null,metrics:{}};
 await PredictionD1.writeQueue(env,await PredictionD1.openQueue(env),queue);
 for(const trigger of triggers)sql(file,trigger.sql);
}

// ADR 0245 P12: every touch of the queue document, in the D1 table or as the R2 object, by the Worker while `watch` runs. A statement that only names a `prediction_queue_*` trigger is not a touch.
const QUEUE_TABLE=/\b(?:FROM|INTO|UPDATE|JOIN)\s+prediction_queue\b/i,QUEUE_OBJECT='enrichment/prediction-queue.json';
async function queueTouches(env,watch){
 const touches=[],prepare=env.DB.prepare,bucket={...env.BUCKET};
 env.DB.prepare=text=>{if(QUEUE_TABLE.test(text))touches.push(text);return prepare.call(env.DB,text);};
 for(const op of ['get','head','put','delete'])env.BUCKET[op]=(key,...rest)=>{if([].concat(key).includes(QUEUE_OBJECT))touches.push(op+' '+key);return bucket[op](key,...rest);};
 try{
  // the instrument sees both forms
  env.DB.prepare('SELECT chunk_text FROM prediction_queue');await env.BUCKET.head(QUEUE_OBJECT);
  assert.equal(touches.splice(0).length,2);
  await watch();
 }finally{env.DB.prepare=prepare;Object.assign(env.BUCKET,bucket);}
 return touches;
}

export async function consumersAfterFlip({file,tool,env,worker,jwt,site}){
 const at='2026-12-15T10:00:00.000Z';
 sql(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('p1','published','${at}','x','${at}');INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('p1','programme',0,'{"runId":"p1","films":[],"updatedAt":"${at}"}'),('p1','watchlist',0,'{"films":[]}')`);
 await seedFrozenQueue({file,env});
 const stored=()=>JSON.stringify(sql(file,'SELECT seq,chunk_text,generation FROM prediction_queue ORDER BY seq')),frozen=stored();
 await assert.rejects(async()=>PredictionD1.writeQueue(env,await PredictionD1.openQueue(env),{pending:[]}),error=>/legacy_prediction_writes_closed/.test(String(error.cause?.message??error.message)));

 let runTools;
 const lines=[],real={log:console.log,warn:console.warn,error:console.error};
 console.log=console.warn=console.error=(...args)=>lines.push(args.join(' '));
 let touches;
 try{touches=await queueTouches(env,async()=>{
  const call=async(method,path,body)=>{
   const waiting=[],response=await worker.fetch(new Request(site+path,{method,headers:{'Cf-Access-Jwt-Assertion':jwt,Origin:site,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})}),env,{waitUntil:p=>waiting.push(p)});
   await Promise.allSettled(waiting);
   return {status:response.status,data:await response.json()};
  };
  // the counts are computed, never read from the frozen document
  const queue=await tool('enrichment_queue',{});
  assert.equal(queue.isError,false,queue.text);assert.equal(queue.data.computed,true);assert.notEqual(queue.data.priorityCount,1);
  const status=await tool('enrichment_status',{});
  assert.equal(status.isError,false,status.text);
  assert.equal(status.data.selectedCount,null,'an unknown selection is not zero');
  assert.equal(status.data.lastRun.added+status.data.lastRun.updated,3,'the film.id receipts count as committed work: '+JSON.stringify(status.data.lastRun.counts));
  for(const path of ['/api/enrichment/queue/status','/api/enrichment/footer/status','/api/enrichment/status','/api/admin/health','/api/admin/limbo','/api/monitor/status']){
   const answer=await call('GET',path);assert.equal(answer.status,200,path+' '+JSON.stringify(answer.data));
  }
  const reconcile=await call('POST','/api/enrichment/queue/reconcile',{});
  assert.deepEqual([reconcile.status,reconcile.data.code],[409,'prediction_queue_retired']);
  // the minute tick: no ordering writer of the queue document exists any more (ADR 0245 P12)
  const waiting=[];
  await worker.scheduled({scheduledTime:Date.now(),cron:'* * * * *'},env,{waitUntil:p=>waiting.push(p)});
  await Promise.allSettled(waiting);
  // the run tools: a start, its heartbeat, one item failure and the completion
  sql(file,`INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:7',1,'Film 7','${at}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:7','tmdb','7',1,0);INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:7',1,2022,90,'A late case.','["Drama"]','{}','${at}')`);
  const started=await tool('prediction_batch_start',{taskId:'task45',trigger:'scheduled',manifestSize:3});
  assert.equal(started.isError,false,started.text);
  if(started.data.status==='running'){
   const own={runId:started.data.runId,taskId:'task45'};
   assert.equal((await tool('prediction_heartbeat',own)).isError,false);
   const failed=await tool('prediction_batch_submit',{...own,epoch:started.data.lease.epoch,items:[{filmId:started.data.films[0].filmId,failure:{kind:'parse_error',reason:'json_unparseable'}}]});
   assert.equal(failed.isError,false,failed.text);
   assert.equal((await tool('prediction_complete',{...own,reason:'api_error'})).isError,false);
  }
  runTools=started.data.status;
  for(const path of ['/api/enrichment/view','/api/enrichment/runner','/api/admin/prediction-recovery?film=film--1'])await call('GET',path);
  // the detailed diagnostics of the ops publication
  const ops={...env,MCP_OPS_ACCESS_AUD:env.MCP_ACCESS_AUD,ADMIN_OWNER_EMAIL:'owner@example.test'};
  for(const [name,args] of [['prediction_queue_overview',{}],['prediction_pending',{limit:5}],['prediction_film_diagnostics',{filmId:'film--1',queueMembership:true}]]){
   const response=await worker.fetch(new Request(site+'/mcp/ops',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),ops,{waitUntil(){}});
   const answer=await response.json();
   assert.ok(answer.result&&!answer.result.isError,name+': '+response.status+' '+JSON.stringify(answer));
  }
 });}finally{Object.assign(console,real);}
 assert.deepEqual(touches,[],'no ordinary read or write of the queue document at the film_id route');
 assert.equal(runTools,'running','the run tools were exercised');
 const ordering=lines.filter(line=>line.includes('"prediction_ordering_reconcile"')).map(line=>JSON.parse(line));
 assert.deepEqual(ordering,[]);
 assert.equal(stored(),frozen);

 // Callers that cannot be driven on this world, alone: the rebuild the legacy runner asks for.
 const retired={predictionQueueRetired:async()=>true};
 assert.equal(await lone('src/enrichment.js','refreshPredictionQueue',retired)({},{},'programme_updated'),null);
 console.log('film prediction consumers after the flip: ok');
}
