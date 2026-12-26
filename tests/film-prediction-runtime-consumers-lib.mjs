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

export async function consumersAfterFlip({file,tool,env,worker,jwt,site}){
 const at='2026-12-15T10:00:00.000Z';
 sql(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('p1','published','${at}','x','${at}');INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('p1','programme',0,'{"runId":"p1","films":[],"updatedAt":"${at}"}'),('p1','watchlist',0,'{"films":[]}')`);
 await seedFrozenQueue({file,env});
 const stored=()=>JSON.stringify(sql(file,'SELECT seq,chunk_text,generation FROM prediction_queue ORDER BY seq')),frozen=stored();
 await assert.rejects(async()=>PredictionD1.writeQueue(env,await PredictionD1.openQueue(env),{pending:[]}),error=>/legacy_prediction_writes_closed/.test(String(error.cause?.message??error.message)));

 const lines=[],real={log:console.log,warn:console.warn,error:console.error};
 console.log=console.warn=console.error=(...args)=>lines.push(args.join(' '));
 try{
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
  // the minute tick: the ordering writer of the queue document stands down
  const waiting=[];
  await worker.scheduled({scheduledTime:Date.now(),cron:'* * * * *'},env,{waitUntil:p=>waiting.push(p)});
  await Promise.allSettled(waiting);
 }finally{Object.assign(console,real);}
 const ordering=lines.filter(line=>line.includes('"prediction_ordering_reconcile"')).map(line=>JSON.parse(line));
 assert.deepEqual(ordering.map(line=>[line.outcome,line.reason]),[['skipped','queue_retired']]);
 assert.equal(stored(),frozen);

 // Callers that cannot be driven on this world, alone: the rebuild an EPG publication asks for, and the queue clean-up of the owner's policy exclusion.
 const retired={predictionQueueRetired:async()=>true};
 assert.equal(await lone('src/enrichment.js','refreshPredictionQueue',retired)({},{},'programme_updated'),null);
 assert.deepEqual({...await lone('src/admin/discovery-recovery.js','peReconcileQueue',retired)({},'frozen')},{outcome:'absent'});
 console.log('film prediction consumers after the flip: ok');
}
