import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-630: a published generation with a derived index and one recovery intent, and a paused start
// that keeps its lease. A thrown storage error is a different path (it releases the lease) and is not this replay.
// Local sqlite only. It does not reproduce the production memory limit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PredictionRecoveryIntent from '../src/prediction-recovery-intent.js';
import * as PublishedEpg from '../src/published-epg.js';
import {auxManifest,flowWorld,onceOnWrite,sql} from './prediction-d1-flow-lib.mjs';

const FILMS=12;
const P1='11111111-1111-4111-8111-111111111111';
const now=Date.now();

async function world(){
 const w=await flowWorld({films:FILMS,aux:'d1'});
 sql(w.file,"UPDATE published_epg_authority SET mode='d1', cutover='open' WHERE id=1");
 w.ctx.PublishedEpg=PublishedEpg;
 w.ctx.PredictionRecoveryIntent=PredictionRecoveryIntent;
 vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);
 const films=sql(w.file,'SELECT film_id AS id FROM discovery_admission ORDER BY film_id');
 const programme={runId:P1,updatedAt:new Date(now).toISOString(),films:films.map((film,index)=>({id:film.id,title:film.id,shows:[{channelId:'c1',channel:'One',start:now+(index%2?48:0)*3600000,end:now+3600000}]}))};
 const watchlist={films:films.slice(0,4).map(film=>({id:film.id,title:film.id}))};
 assert.equal((await PublishedEpg.publishGeneration(w.env,{programmeRunId:P1,phase:'published',expectedProgrammeRunId:null,programme,watchlist})).replay,false);
 return w;
}

const leaseDoc=w=>{const row=sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0];return row?JSON.parse(row.d):null;};
const setLease=(w,doc)=>sql(w.file,"UPDATE prediction_lease SET expires_at="+Number(doc.expiresAt)+", document_json='"+JSON.stringify(doc).replace(/'/g,"''")+"' WHERE name='runner'");
const leaseNamed=(w,name)=>{const row=sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='"+name+"'")[0];return row?JSON.parse(row.d):null;};
const expireLease=(w,name)=>{const doc=leaseNamed(w,name);if(!doc)return;const next={...doc,expiresAt:Date.now()-1};sql(w.file,"UPDATE prediction_lease SET expires_at="+next.expiresAt+", document_json='"+JSON.stringify(next).replace(/'/g,"''")+"' WHERE name='"+name+"'");};
const runs=w=>sql(w.file,'SELECT COUNT(*) AS n FROM prediction_run')[0].n;
const sources=w=>sql(w.file,'SELECT COUNT(*) AS n FROM prediction_run_source_head')[0].n;
const manifestsOf=(w,id)=>sql(w.file,"SELECT COUNT(*) AS n FROM prediction_run_manifest WHERE run_id='"+id+"'")[0].n;
const startBody=taskId=>({scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5,taskId,capacity:{remainingPercent:100}});
const start=(w,taskId='task00')=>w.api('batch/start',startBody(taskId));
const tool=async(w,args)=>{w.ctx.__a={name:'prediction_batch_manifest',args};w.ctx.__env=w.env;return (await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx)).result;};
const mcpBody=result=>JSON.parse(result.content[0].text);
async function livePending(w,lease){
 const repeat=await start(w,lease.taskId);
 assert.equal(repeat.status,200,JSON.stringify(repeat.data).slice(0,300));
 assert.equal(repeat.data.status,'start_pending');
 assert.equal(repeat.data.runId,lease.runId);
 assert.equal(repeat.data.epoch,lease.epoch);
 assert.equal(repeat.data.read.tool,'prediction_batch_manifest');
 assert.equal(repeat.data.read.pendingCode,'manifest_pending');
 const pending=await tool(w,{taskId:lease.taskId,runId:lease.runId});
 assert.equal(pending.isError,undefined,JSON.stringify(pending).slice(0,300));
 const body=mcpBody(pending);
 assert.equal(body.kind,'pending');
 assert.equal(body.code,'manifest_pending');
}
function boundSource(w,runId){
 const source=sql(w.file,"SELECT current_revision AS revision, source_hash AS hash FROM prediction_run_source_head WHERE run_id='"+runId+"'")[0];
 const run=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+runId+"'")[0].d);
 assert.equal(run.sourceRevision,source.revision);
 assert.equal(run.sourceHash,source.hash);
 return run;
}
const waitFor=async(check,label)=>{const until=Date.now()+20000;for(;;){if(check())return;if(Date.now()>until)throw new Error('timeout waiting for '+label);await new Promise(r=>setTimeout(r,25));}};

async function pauseAt(w,pattern){
 let release;const gate=new Promise(r=>{release=r;});let held=false;let settled=null;
 onceOnWrite(w,pattern,async()=>{held=true;await gate;});
 const started=start(w).then(value=>{settled={ok:value};return value;},error=>{settled={error};throw error;});
 return {started,held:()=>held,settled:()=>settled,release:()=>release()};
}

async function selection(w){
 const queue=(await PredictionD1.openQueue(w.env)).queue;
 assert.equal(queue.pending.includes('tmdb_1'),true,'the recovery denial keeps the indexed film outstanding');
 assert.equal(queue.pending.includes('tmdb_3'),false,'the same stored forecast without an intent is not outstanding');
 assert.equal(queue.programmeRunId,P1);
}

{
 const w=await world();
 const cut=await pauseAt(w,/INSERT INTO prediction_run \(run_id/);
 await waitFor(()=>cut.held()||cut.settled(),'the run insert');
 if(!cut.held())throw new Error(JSON.stringify(cut.settled().ok?.data||cut.settled().error?.message).slice(0,400));
 const lease=leaseDoc(w);
 assert.equal(lease.taskId,'task00');
 assert.equal(typeof lease.epoch,'number');
 assert.ok(lease.expiresAt>Date.now());
 assert.equal(runs(w),0);
 assert.equal(sources(w),0);
 assert.equal(manifestsOf(w,lease.runId),0);
 await livePending(w,lease);
 setLease(w,{...lease,expiresAt:Date.now()-1});
 expireLease(w,'writer');
 const next=await start(w,'task15');
 assert.equal(next.status,200,JSON.stringify(next.data).slice(0,300));
 assert.equal(next.data.status,'running');
 assert.notEqual(next.data.runId,lease.runId);
 assert.equal(next.data.lease.epoch,lease.epoch+1);
 assert.equal(leaseDoc(w).taskId,'task15');
 assert.equal(manifestsOf(w,lease.runId),0,'the interrupted start still has no manifest');
 assert.ok(await auxManifest(w,next.data.runId));
 const lost=await tool(w,{taskId:'task00',runId:lease.runId});
 assert.equal(mcpBody(lost).code,'unknown_run');
 const owner=leaseDoc(w);
 cut.release();
 const late=await cut.started;
 assert.notEqual(late.status,200,'the interrupted insert does not finish as a ready start');
 const kept=leaseDoc(w);
 assert.equal(kept.runId,owner.runId);
 assert.equal(kept.taskId,'task15');
 assert.ok(kept.expiresAt>Date.now(),'the late handler does not release the new lease');
 assert.equal(manifestsOf(w,lease.runId),0);
 assert.equal(manifestsOf(w,next.data.runId),1);
 const stale=await w.api('batch/submit',{taskId:'task00',runId:lease.runId,epoch:lease.epoch,items:[{filmId:next.data.films[0].filmId,fingerprint:w.fingerprint,prediction:w.prediction}]});
 assert.notEqual(stale.status,200,'a stale epoch commits nothing');
 const filmId=next.data.films[0].filmId;
 const once=await w.api('batch/submit',{taskId:'task15',runId:next.data.runId,epoch:next.data.lease.epoch,items:[{filmId,fingerprint:w.fingerprint,prediction:w.prediction}]});
 assert.equal(once.status,200,JSON.stringify(once.data).slice(0,300));
 const twice=await w.api('batch/submit',{taskId:'task15',runId:next.data.runId,epoch:next.data.lease.epoch,items:[{filmId,fingerprint:w.fingerprint,prediction:w.prediction}]});
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_pointer WHERE film_id='"+filmId+"'")[0].n,1,'a repeated submit leaves one forecast');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_lineage WHERE film_id='"+filmId+"'")[0].n,0,'and no replaced copy');
 assert.equal(twice.status,200);
}

{
 const w=await world();
 const cut=await pauseAt(w,/INSERT INTO prediction_run_manifest\b/);
 await waitFor(cut.held,'the manifest insert');
 const lease=leaseDoc(w);
 assert.equal(lease.taskId,'task00');
 assert.equal(runs(w),1);
 assert.equal(sources(w),1);
 assert.equal(manifestsOf(w,lease.runId),0);
 await livePending(w,lease);
 setLease(w,{...leaseDoc(w),expiresAt:Date.now()-1});
 expireLease(w,'writer');
 const next=await start(w,'task15');
 assert.equal(next.status,200,JSON.stringify(next.data).slice(0,300));
 assert.equal(next.data.status,'running');
 assert.notEqual(next.data.runId,lease.runId);
 assert.equal(next.data.lease.epoch,lease.epoch+1);
 assert.equal(manifestsOf(w,lease.runId),0,'the interrupted run stays without a manifest');
 assert.equal(manifestsOf(w,next.data.runId),1);
 boundSource(w,next.data.runId);
 const owner=leaseDoc(w);
 cut.release();
 const late=await cut.started;
 assert.notEqual(late.status,200,'the interrupted manifest insert does not finish as a ready start');
 const kept=leaseDoc(w);
 assert.equal(kept.runId,owner.runId);
 assert.equal(kept.taskId,'task15');
 assert.ok(kept.expiresAt>Date.now());
 assert.equal(manifestsOf(w,lease.runId),0,'the late handler does not store the abandoned manifest');
 assert.equal(runs(w),2);
}

{
 const w=await world();
 const first=await start(w);
 assert.equal(first.status,200,JSON.stringify(first.data).slice(0,300));
 const film=first.data.films[0];
 const held=[{filmId:film.filmId,fingerprint:w.fingerprint,prediction:w.prediction}];
 const hold=await w.api('batch/hold',{runId:first.data.runId,epoch:first.data.lease.epoch,items:held});
 assert.equal(hold.status,200,JSON.stringify(hold.data).slice(0,300));
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_batch_stage WHERE film_id='"+film.filmId+"'")[0].n,1);
 const replay=await w.api('batch/hold',{runId:first.data.runId,epoch:first.data.lease.epoch,items:held});
 assert.equal(replay.status,200,JSON.stringify(replay.data).slice(0,200));
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_batch_stage WHERE film_id='"+film.filmId+"'")[0].n,1,'a hold replay does not add a row');
 assert.equal((await w.api('complete',{runId:first.data.runId,reason:'external_termination',taskId:'task00'})).status,200);
 const generation=sql(w.file,'SELECT queue_generation AS q FROM prediction_domain_authority')[0].q;
 const second=await start(w,'task15');
 assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
 const after=sql(w.file,'SELECT queue_generation AS q FROM prediction_domain_authority')[0].q;
 const line=w.logs.map(entry=>{try{return JSON.parse(entry);}catch{return null;}}).filter(entry=>entry?.step==='batch_start'&&entry.notes);
 const notes=line.at(-1)?.notes;
 assert.equal(notes?.refreshRounds,0,'the start drains the held stage without a queue refresh round');
 assert.equal(after,generation+1,'the drain commits the next queue generation and is not a programme rollover');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_batch_stage WHERE film_id='"+film.filmId+"'")[0].n,0,'the next start drains the held row');
 const successor=boundSource(w,second.data.runId);
 assert.equal(successor.results?.[film.filmId],'created','the drained film is the successor run result, once');
 const pointers=sql(w.file,"SELECT film_id,updated_at,r2_key FROM prediction_pointer WHERE film_id='"+film.filmId+"'");
 assert.equal(pointers.length,1,'and leaves one forecast: '+JSON.stringify(pointers));
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_lineage WHERE film_id='"+film.filmId+"'")[0].n,0,'the first forecast has no replaced copy');
}

{
 const w=await world();
 const begun=await w.api('batch/start',{...startBody('task00'),manifestSize:FILMS});
 assert.equal(begun.status,200,JSON.stringify(begun.data).slice(0,300));
 for(const film of begun.data.films){
  const submitted=await w.api('batch/submit',{taskId:'task00',runId:begun.data.runId,epoch:begun.data.lease.epoch,items:[{filmId:film.filmId,fingerprint:w.fingerprint,prediction:w.prediction}]});
  assert.equal(submitted.status,200,JSON.stringify(submitted.data).slice(0,200));
 }
 assert.equal((await w.api('complete',{runId:begun.data.runId,reason:'external_termination',taskId:'task00'})).status,200);
 const index=await PredictionD1.derivedIndex(w.env);
 assert.ok(index.tmdb_1&&index.tmdb_3,'the derived index reads the committed forecasts');
 const token=sql(w.file,"SELECT json_extract(display_json,'$.generatedAt')||'|'||json_extract(display_json,'$.fingerprintHash')||'|'||ifnull(json_extract(display_json,'$.tasteProfileHash'),'') AS token FROM prediction_pointer WHERE film_id='tmdb_1'")[0].token;
 const sha='c'.repeat(64);
 sql(w.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at,cancelled_at) VALUES ('pr_0123456789abcdef01234567','idem-air-630-slice','"+sha+"','"+"b".repeat(64)+"','prediction_only',1,'active','2026-11-01T00:00:00.000Z','2027-11-01T00:00:00.000Z',NULL)");
 sql(w.file,"INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,fingerprint_token,state,created_at,expires_at,closed_at) VALUES ('pr_0123456789abcdef01234567','tmdb_1','film:tmdb:1','1',NULL,'prediction_only','"+token+"',NULL,'active','2026-11-01T00:00:00.000Z','2027-11-01T00:00:00.000Z',NULL)");
 sql(w.file,'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
 assert.equal((await PredictionRecoveryIntent.readOverlay(w.env)).modeOf('tmdb_1'),'prediction_only');
 const again=await start(w,'task15');
 assert.equal(again.status,200,JSON.stringify(again.data).slice(0,300));
 await selection(w);
}

console.log('prediction published interruption passed');
