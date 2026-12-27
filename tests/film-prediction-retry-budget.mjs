// AIR-892 (ADR 0245 P12) preparation: the retry budget of ADR 0152, per-film item failures and the completion of a run with a deferred Film, proven on the film.id route of the built Worker (MCP)
// before the legacy runner tests are retired. The legacy proofs are tests/prediction-retry-exhausted.mjs, tests/item-failures.mjs and tests/deferred-completion-status.mjs. Offline: its own small
// flipped world (the real schema, fence and serving marker), an in-memory R2 and a local Access key.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as MC from '../src/prediction-migration-control.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const prediction={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
const claim={kind:'parse_error',reason:'insufficient_evidence'};
// film:8 of `readyFilms` (unknown content policy) is made a documentary here: an unclassified Film would leave the eligible count unknown
const FILMS=['film--1','film--2','film--3','film--4','film--5','film--6','film--9'];

async function flippedWorld(){
 const file=migrated(),db=d1Standin(file),batch=statements=>db.batch(statements.map(([text,binds])=>db.prepare(text).bind(...binds)));
 sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 sql(file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
 sql(file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
 // the flip over an empty legacy authority: fence, move the serving marker (its trigger requires the fence), reopen
 await batch(MC.fenceStatements(0));
 sql(file,"UPDATE prediction_serving SET key_scheme='film_id', generation=1 WHERE id=1");
 await batch(MC.reopenStatements(1));
 for(let n=1;n<=6;n++)sql(file,`INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:${n}',1,'Film ${n}','2026-12-15T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${n}','tmdb','${n}',1,0)`);
 return file;
}

const base=await flippedWorld(),profileHash='a'.repeat(64);
let copies=0;
async function scenario(run){
 const file=base+'.retry'+(++copies);fs.copyFileSync(base,file);
 await runtimeEndToEnd({file,db:d1Standin(file),profileHash,scenario:async({tool,env,worker,jwt,site})=>{
  readyFilms(file);
  for(let n=3;n<=6;n++)sql(file,`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:${n}',1,2020,100,'A heist goes wrong.','["Drama"]','{}','2026-12-15T10:00:00.000Z')`);
  sql(file,`UPDATE film_metadata SET genres_json='["Documentary"]' WHERE film_id='film:8'`);
  const contract=(await tool('enrichment_schema',{})).data;
  const fingerprint={fingerprintSchemaVersion:contract.fingerprint?.fingerprintSchemaVersion??1,plotMechanics:['heist','investigation'],execution:Object.fromEntries(Object.entries(contract.fingerprint?.execution??{}).map(([key,value])=>[key,Array.isArray(value)?(value.find(v=>String(v).includes('unknown'))??value[0]):value])),moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle'],risks:['Mixed payoff'],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:[]};
  const good=filmId=>({filmId,fingerprint,prediction});
  const ok=out=>{assert.equal(out.isError,false,out.text);return out.data;};
  const start=async(extra={})=>ok(await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:20,...extra}));
  const running=async()=>{const out=await start();assert.equal(out.status,'running',JSON.stringify(out).slice(0,300));return out;};
  const ids=m=>m.films.map(f=>f.filmId).sort();
  const call=(name,m,extra={})=>tool(name,{runId:m.runId,taskId:'task00',...extra});
  const submit=async(m,items)=>ok(await call('prediction_batch_submit',m,{epoch:m.lease.epoch,items}));
  const complete=async(m,extra={})=>ok(await call('prediction_complete',m,extra));
  const retries=()=>Object.fromEntries(sql(file,'SELECT * FROM film_prediction_retry').map(row=>[row.film_id.replace(':','--'),row]));
  const predicted=()=>sql(file,'SELECT film_id FROM film_prediction_pointer ORDER BY film_id').map(row=>row.film_id.replace(':','--'));
  const due=()=>sql(file,"UPDATE film_prediction_retry SET retry_at='2026-01-01T00:00:00.000Z'");
  const runOf=runId=>JSON.parse(sql(file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+runId+"'")[0].d);
  const eventOf=runId=>JSON.parse(sql(file,"SELECT event_json FROM prediction_event_outbox WHERE event_id='enrichment-"+runId+"'")[0].event_json);
  const queue=async()=>ok(await tool('enrichment_queue',{}));
  // at film_id the footer serves the census the hourly tick stores
  const tick=async()=>{const waiting=[];await worker.scheduled({scheduledTime:Date.now(),cron:'0 * * * *'},env,{waitUntil:p=>waiting.push(p)});await Promise.allSettled(waiting);};
  const footer=async()=>{await tick();const waiting=[],response=await worker.fetch(new Request(site+'/api/enrichment/footer/status',{headers:{'Cf-Access-Jwt-Assertion':jwt}}),env,{waitUntil:p=>waiting.push(p)});const data=await response.json();await Promise.allSettled(waiting);assert.equal(response.status,200,JSON.stringify(data).slice(0,300));return data;};
  await run({file,tool,start,running,ids,call,submit,complete,good,retries,predicted,due,runOf,eventOf,queue,footer});
 }});
}

// ten saved attempts exhaust automatic selection; nine stay selectable; the neighbours stay eligible
await scenario(async({start,running,ids,call,submit,complete,good,retries,due,queue,footer,file})=>{
 const target='film--3',others=FILMS.filter(id=>id!==target);
 for(let n=1;n<=10;n++){
  due();
  const m=await running();
  assert.ok(ids(m).includes(target),'attempt '+n+': the film is still selected after '+(n-1)+' attempts');
  const out=await submit(m,[{filmId:target,failure:claim}]);
  assert.equal(out.results[0].status,'validation_failure',JSON.stringify(out.results));
  await complete(m,{reason:'external_termination'});
  const rows=retries(),record=rows[target];
  assert.equal(record.attempts,n,'attempt '+n+' is stored once');assert.equal(record.kind,'parse_error');assert.equal(record.last_run_id,m.runId);
  assert.equal(Date.parse(record.retry_at)-Date.parse(record.failed_at),Math.min(6,2**(n-1))*3600000,'backoff of attempt '+n);
  assert.deepEqual(Object.keys(rows),[target],'a systemic stop consumes no attempt of the films the run did not settle');
  if(n===1){
   const next=await running();
   assert.deepEqual(ids(next),others,'a film in backoff is not selected, its neighbours are');
   await complete(next,{reason:'external_termination'});
  }
 }
 due();
 const next=await running();
 assert.deepEqual(ids(next),others,'the start does not select an exhausted film, however old its backoff');
 for(const item of others)assert.equal((await submit(next,[good(item)])).results[0].status,'created');
 assert.equal((await complete(next)).status,'complete');
 assert.equal((await start()).status,'idle','nothing else is left, and the exhausted film is never an eleventh model call');
 assert.equal(retries()[target].attempts,10,'the exhausted record is kept');
 const counts=await queue();
 assert.deepEqual([counts.retryExhausted,counts.deferredByRetry,counts.nextRetryAt],[1,0,null],JSON.stringify(counts).slice(0,400));
 // the eligible count of predicted Films is not pinned here: this fixture stores no metadata field digests, so the census reports it unknown, not zero
 const painted=(await footer()).predictions;
 assert.deepEqual([painted.retryExhausted,painted.deferredByRetry,painted.nextRetryAt],[1,0,null],JSON.stringify(painted));
 // the record alone holds the film: a record of nine attempts is selectable again
 sql(file,'UPDATE film_prediction_retry SET attempts=9');
 const again=await running();assert.deepEqual(ids(again),[target]);
 await call('prediction_complete',again,{reason:'external_termination'});
});

// one bad film never ends the run: retry records with backoff, idempotent replay, normal completion, retry after the backoff
await scenario(async({tool,running,ids,call,submit,complete,good,retries,predicted,due,runOf,eventOf})=>{
 const m=await running();assert.deepEqual(ids(m),FILMS);
 const [first,invalidId,third,reportedId]=FILMS;
 const invalid={...good(invalidId),prediction:{...prediction,predictedRating:4.2}};
 const reported={filmId:reportedId,failure:{kind:'parse_error',reason:'json_unparseable'}};
 const mixed=await submit(m,[good(first),invalid,good(third),reported]);
 const by=Object.fromEntries(mixed.results.map(r=>[r.filmId,r]));
 assert.deepEqual([by[first].status,by[third].status,by[invalidId].status,by[reportedId].status],['created','created','validation_failure','validation_failure']);
 assert.equal(by[invalidId].validation.stage,'prediction_schema');assert.equal(by[invalidId].validation.reportedBy,'worker');
 assert.ok(by[invalidId].validation.issues.some(issue=>issue.path==='prediction.predictedRating'),'the issue names the field');
 assert.equal(by[reportedId].validation.stage,'caller_reported');
 assert.equal(mixed.status,'running');assert.equal(mixed.mustComplete,false);
 assert.deepEqual(predicted(),[first,third],'only the healthy films are written');
 for(const id of [invalidId,reportedId]){const row=retries()[id];assert.equal(row.attempts,1,id);assert.ok(Date.parse(row.retry_at)>Date.now(),'with a backoff');}
 assert.deepEqual(Object.keys(retries()).sort(),[invalidId,reportedId]);
 const replay=await submit(m,[invalid,reported]);
 assert.ok(replay.results.every(r=>r.status==='validation_failure'&&r.replay===true),JSON.stringify(replay.results));
 assert.deepEqual(Object.values(retries()).map(row=>row.attempts),[1,1],'an identical replay raises no attempt');
 const turned=await tool('prediction_batch_start',{taskId:'task15',trigger:'scheduled'});
 assert.match(turned.text,/already_running/);
 assert.equal((await call('prediction_heartbeat',m)).data.status,'running');
 const rest=FILMS.filter(id=>![first,invalidId,third,reportedId].includes(id));
 for(const item of rest)assert.equal((await submit(m,[good(item)])).results[0].status,'created');
 const done=await complete(m,{reason:'manifest_spent'});
 assert.equal(done.status,'complete',JSON.stringify(done));assert.deepEqual(done.counts,{created:5,recalculated:0,failed:2,pending:0});
 assert.deepEqual(Object.keys(runOf(m.runId).failures).sort(),['film:2','film:4']);
 const event=eventOf(m.runId);assert.deepEqual(event.delta,{added:5,updated:0,failed:2});assert.equal(event.stage,'complete');
 due();
 const again=await running();assert.deepEqual(ids(again),[invalidId,reportedId],'only the failed films are offered again');
 for(const item of ids(again))assert.equal((await submit(again,[good(item)])).results[0].status,'created');
 assert.equal((await complete(again)).status,'complete');
 assert.deepEqual(predicted(),FILMS,'every film is predicted once');
 assert.deepEqual(retries(),{},'a success removes the retry record');
});

// a run that ends with one film deferred by retry completes normally; the queue is not drained and says so
await scenario(async({start,running,ids,submit,complete,good,retries,due,eventOf,queue,footer})=>{
 const m=await running(),deferred=FILMS[2];
 for(const item of FILMS)assert.equal((await submit(m,[item===deferred?{filmId:item,failure:claim}:good(item)])).results[0].status,item===deferred?'validation_failure':'created');
 const done=await complete(m,{reason:'queue_empty'});
 assert.equal(done.status,'complete','a deferred film is a normal completion, not an error');
 assert.notEqual(done.stopReason,'queue_empty','the caller claim of an empty queue is not stored');
 const event=eventOf(m.runId);assert.deepEqual(event.delta,{added:6,updated:0,failed:1});assert.equal(event.stopReason,done.stopReason);
 assert.deepEqual(event.details.failure.map(row=>row.filmId),['film:3']);
 const retryAt=retries()[deferred].retry_at,counts=await queue();
 assert.deepEqual([counts.deferredByRetry,counts.retryExhausted,counts.nextRetryAt],[1,0,retryAt],JSON.stringify(counts).slice(0,400));
 const painted=(await footer()).predictions;
 assert.deepEqual([painted.deferredByRetry,painted.retryExhausted,painted.nextRetryAt],[1,0,retryAt],JSON.stringify(painted));
 assert.notEqual(painted.nextRetryAt,painted.nextScheduledRun);
 assert.equal((await start()).status,'idle');
 due();
 const again=await running();assert.deepEqual(ids(again),[deferred]);
 await submit(again,[good(deferred)]);assert.equal((await complete(again)).status,'complete');
 const drained=(await footer()).predictions;
 assert.deepEqual([drained.deferredByRetry,drained.retryExhausted,drained.nextRetryAt],[0,0,null],JSON.stringify(drained));
});

console.log('film prediction retry budget: ok');
