// AIR-748: a start that finds a held stage drains it inside the same request that already holds the programme and the queue of its own preflight. The drain must not decode the stored queue or the published
// programme again for each held film (production: nine `Worker exceeded memory limit` kills at `stage_drain` with seven small held rows; the live set of the drain peaked above every other stage of the start).
// This test counts reads inside the `stage_drain` window (call counts, not heap or wall-clock): the stored queue is read once, by the settlement at the end, whatever the number of held rows; an unchanged
// published generation costs no programme read; a pointer that cannot vouch for the held programme falls back to ONE read of the current programme. The drain's results are unchanged.
// Local sqlite only. It does not reproduce the production memory limit (see docs/evidence/prediction/air-748-held-stage-drain-memory-2026-12-02.md).
import assert from 'node:assert/strict';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PublishedEpg from '../src/published-epg.js';
import {flowWorld,labelStarts,sql,auxStage} from './prediction-d1-flow-lib.mjs';

const now=Date.now();
const P1='11111111-1111-4111-8111-111111111111';
async function publishedWorld(films=14){
 const w=await flowWorld({films,aux:'d1'});
 sql(w.file,"UPDATE published_epg_authority SET mode='d1', cutover='open' WHERE id=1");
 w.ctx.PublishedEpg=PublishedEpg;
 const rows=sql(w.file,'SELECT film_id AS id FROM discovery_admission ORDER BY film_id');
 const programme={runId:P1,updatedAt:new Date(now).toISOString(),films:rows.map((film,index)=>({id:film.id,title:film.id,shows:[{channelId:'c1',channel:'One',start:now+(index%2?48:0)*3600000,end:now+(index%2?48:0)*3600000+7200000,title:film.id,programmeId:'prog_'+film.id}]}))};
 const watchlist={films:rows.slice(0,4).map(film=>({id:film.id,title:film.id}))};
 assert.equal((await PublishedEpg.publishGeneration(w.env,{programmeRunId:P1,phase:'published',expectedProgrammeRunId:null,programme,watchlist})).replay,false);
 return w;
}
const startBody=taskId=>({scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5,taskId,capacity:{remainingPercent:100}});
// A first labelled start, `held` of its films held with a prediction each (an invalid one at the positions in `bad`), the run completed: what an interrupted Task leaves behind.
async function leaveHeld(w,held,{bad=[]}={}){
 const first=await w.api('batch/start',startBody('task00'));
 assert.equal(first.status,200,JSON.stringify(first.data).slice(0,300));
 // The queue of these small worlds can name a film twice (a programme film that is also an admitted film); a hold takes each film once.
 const films=[...new Map(first.data.films.map(film=>[film.filmId,film])).values()].slice(0,held);
 assert.equal(films.length,held,'enough distinct films to hold');
 const items=films.map((film,at)=>({filmId:film.filmId,...(film.plan==='prediction_only'?{}:{fingerprint:w.fingerprint}),prediction:bad.includes(at)?{...w.prediction,predictedRating:99}:w.prediction}));
 const hold=await w.api('batch/hold',{runId:first.data.runId,epoch:first.data.lease.epoch,items});
 assert.equal(hold.status,200,JSON.stringify(hold.data).slice(0,300));
 assert.equal((await w.api('complete',{runId:first.data.runId,reason:'external_termination',taskId:'task00'})).status,200);
 assert.equal((await auxStage(w)).length,held);
 return films.map(film=>film.filmId);
}
// Counts, inside the `stage_drain` window only: whole-queue reads, published programme document reads, R2 reads of the programme object.
function observeDrain(w){
 const counts={queue:0,programme:0,programmeR2:0};let inDrain=false;
 const capture=w.ctx.console,log=capture.log;
 capture.log=(...a)=>{log(...a);try{const e=JSON.parse(a.join(' '));if(e.event==='prediction_stage_boundary'&&e.stage==='stage_drain')inDrain=e.edge==='entry';}catch{/* not JSON */}};
 w.hooks.query=text=>{if(!inDrain)return;if(/SELECT chunk_text AS chunk FROM prediction_queue/.test(text))counts.queue++;if(/FROM published_epg_document/.test(text))counts.programme++;};
 const get=w.env.BUCKET.get;w.env.BUCKET.get=async(key,...rest)=>{if(inDrain&&key==='programme.json')counts.programmeR2++;return get(key,...rest);};
 return counts;
}
const diagnosticsOf=(w,runId)=>[...w.records].filter(([key])=>key.startsWith('enrichment/run-diagnostics/')&&key.includes(runId)).map(([,value])=>value);

// 1. An unchanged published generation, and a drain that does not scale with its rows: one queue read (the settlement), no programme read.
for(const held of [2,3]){
 const w=await publishedWorld();
 const ids=await leaveHeld(w,held);
 const before=(await PredictionD1.openQueue(w.env)).queue;
 const counts=observeDrain(w);
 const second=await w.api('batch/start',startBody('task15'));
 assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
 assert.equal(second.data.drained?.committed,held,'every held row is drained: '+JSON.stringify(second.data.drained));
 assert.deepEqual([...second.data.drained.committedIds].sort(),[...ids].sort());
 assert.equal((await auxStage(w)).length,0,'the stage is empty afterwards');
 assert.equal(counts.queue,1,held+' held rows: the stored queue is read once inside the drain (the settlement), not per row: '+JSON.stringify(counts));
 assert.equal(counts.programme,0,held+' held rows: no published programme read inside the drain: '+JSON.stringify(counts));
 const run=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+second.data.runId+"'")[0].d);
 for(const id of ids)assert.equal(run.results[id],'created','the drained film is this run\'s result');
 // The diagnostics row still carries the queue counters (taken from the queue the start already holds, which the drain does not change before its last save).
 const rows=diagnosticsOf(w,second.data.runId);
 assert.ok(rows.length>0,'the run has a diagnostics row');
 for(const row of rows){assert.equal(row.hotRemaining,before.priorityCount,'hotRemaining');assert.equal(row.coldRemaining,before.coldRemaining,'coldRemaining');}
 const after=(await PredictionD1.openQueue(w.env)).queue;
 for(const id of ids)assert.ok(!after.pending.includes(id),'a drained film leaves the queue: '+id);
}

// 2. A held row the run cannot settle (a bad prediction) records its retry on the queue; the saves after it read the changed queue again, so the diagnostics never report counters from before the retry.
{
 const w=await publishedWorld();
 const ids=await leaveHeld(w,3,{bad:[0]}),badId=ids[0];
 const counts=observeDrain(w);
 const second=await w.api('batch/start',startBody('task15'));
 assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
 assert.equal(second.data.drained.committed,2);
 assert.deepEqual(second.data.drained.droppedIds,[badId],JSON.stringify(second.data.drained));
 assert.ok(counts.queue>=2,'a retry record changes the queue, so a later save reads it again: '+JSON.stringify(counts));
 assert.equal((await auxStage(w)).length,0,'the stage is empty afterwards');
 const queue=(await PredictionD1.openQueue(w.env)).queue;
 assert.equal(queue.retries?.[badId]?.attempts,1,'the retry record of the bad film is on the queue');
}

// 3. No published-generation pointer (the R2 programme): nothing vouches that the held programme is the current one, so the drain reads the current programme ONCE, and the final settlement reuses it.
{
 labelStarts(true);
 const w=await flowWorld({films:14,aux:'d1'});
 const ids=await leaveHeld(w,2);
 const counts=observeDrain(w);
 const second=await w.api('batch/start',startBody('task15'));
 assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
 assert.equal(second.data.drained.committed,2);
 assert.equal(counts.programmeR2,1,'one read of the current programme object inside the drain: '+JSON.stringify(counts));
 assert.equal(counts.queue,1,JSON.stringify(counts));
 for(const id of ids)assert.ok(!(await PredictionD1.openQueue(w.env)).queue.pending.includes(id));
}
console.log('prediction held drain reads passed');
