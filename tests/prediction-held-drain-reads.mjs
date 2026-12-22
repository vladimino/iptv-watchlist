import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-748: a start that finds a held stage drains it inside the same request that already holds the programme and the queue of its own preflight. The drain must not decode the stored queue or the published
// programme again for each held film (production: nine `Worker exceeded memory limit` kills in one window, eight of them at an unclosed `stage_drain`, with seven small held rows; offline the live set of the drain peaked above every other stage of the start).
// Call counts, not heap or wall-clock. Inside the `stage_drain` window: the stored queue is read once, by the settlement, whatever the number of held rows. The held programme is reused only while the publication fence it was read at
// (the D1 generation: a same-run `patchProgramme` advances it) is still the live one; a moved or unknown fence is read again, before the rows and again before the settlement, so a metadata patch between the preflight and the drain is never
// validated against the old document. The mixed held stage of the incident (a film already committed, others not) settles without a second forecast or lineage row.
// Local sqlite only. It does not reproduce the production memory limit (see docs/evidence/prediction/air-748-held-stage-drain-memory-2026-12-02.md).
import assert from 'node:assert/strict';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PublishedEpg from '../src/published-epg.js';
import {flowWorld,labelStarts,sql,auxStage,onceOnWrite} from './prediction-d1-flow-lib.mjs';

const now=Date.now();
const P1='11111111-1111-4111-8111-111111111111';
// `own` > 0: the programme is `own` watchlist films `wl_N` (distinct from the admitted catalog films, so no film is queued twice) and `films` catalog films; 0: the programme is the admitted films themselves.
async function publishedWorld(films=14,{own=0}={}){
 const w=await flowWorld({films,aux:'d1'});
 sql(w.file,"UPDATE published_epg_authority SET mode='d1', cutover='open' WHERE id=1");
 w.ctx.PublishedEpg=PublishedEpg;
 const ids=own?Array.from({length:own},(_,i)=>'wl_'+(i+1)):sql(w.file,'SELECT film_id AS id FROM discovery_admission ORDER BY film_id').map(row=>row.id);
 const programme={runId:P1,updatedAt:new Date(now).toISOString(),films:ids.map((id,index)=>({id,title:id,shows:[{channelId:'c1',channel:'One',start:now+(index%2?48:0)*3600000,end:now+(index%2?48:0)*3600000+7200000,title:id,programmeId:'prog_'+id}]}))};
 const watchlist={films:ids.slice(0,4).map(id=>({id,title:id}))};
 assert.equal((await PublishedEpg.publishGeneration(w.env,{programmeRunId:P1,phase:'published',expectedProgrammeRunId:null,programme,watchlist})).replay,false);
 w.programme=programme;
 return w;
}
// The same run's programme document patched in place with one film re-titled: the run id stays, the generation advances (what `patchProgramme` does in production).
async function retitle(w,filmId){
 const patched={...w.programme,films:w.programme.films.map(film=>film.id===filmId?{...film,title:film.title+' (re-titled)'}:film)};
 assert.equal(await PublishedEpg.patchProgramme(w.env,P1,patched),true,'the patch is published');
}
const startBody=(taskId,size=5)=>({scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:size,taskId,capacity:{remainingPercent:100}});
// A first labelled start, `held` of its films held with a prediction each (an invalid one at the positions in `bad`), the run completed: what an interrupted Task leaves behind.
// `submit`: positions of held films the first run ALSO submits normally before it is completed (submitted before the hold, so their forecast is durable and their staged row exists: a submit of a held film deletes its row, a hold of a committed film does not).
async function leaveHeld(w,held,{bad=[],size=5,submit=[]}={}){
 const first=await w.api('batch/start',startBody('task00',size));
 assert.equal(first.status,200,JSON.stringify(first.data).slice(0,300));
 // The queue of these small worlds can name a film twice (a programme film that is also an admitted film); a hold takes each film once.
 const films=[...new Map(first.data.films.map(film=>[film.filmId,film])).values()].slice(0,held);
 assert.equal(films.length,held,'enough distinct films to hold');
 const items=films.map((film,at)=>({filmId:film.filmId,...(film.plan==='prediction_only'?{}:{fingerprint:w.fingerprint}),prediction:bad.includes(at)?{...w.prediction,predictedRating:99}:w.prediction}));
 for(const at of submit){const done=await w.api('batch/submit',{taskId:'task00',runId:first.data.runId,epoch:first.data.lease.epoch,items:[items[at]]});assert.equal(done.status,200,JSON.stringify(done.data).slice(0,300));}
 const hold=await w.api('batch/hold',{runId:first.data.runId,epoch:first.data.lease.epoch,items});
 assert.equal(hold.status,200,JSON.stringify(hold.data).slice(0,300));
 assert.equal((await w.api('complete',{runId:first.data.runId,reason:'external_termination',taskId:'task00'})).status,200);
 assert.equal((await auxStage(w)).length,held);
 return films.map(film=>film.filmId);
}
// Counts, inside the `stage_drain` window only: whole-queue reads, published programme document reads, R2 reads of the programme object. `counts.paused` leaves out a test's own writer (the patch reads documents too).
function observeDrain(w){
 const counts={queue:0,programme:0,programmeR2:0};let inDrain=false;
 const capture=w.ctx.console,log=capture.log;
 capture.log=(...a)=>{log(...a);try{const e=JSON.parse(a.join(' '));if(e.event==='prediction_stage_boundary'&&e.stage==='stage_drain')inDrain=e.edge==='entry';}catch{/* not JSON */}};
 w.hooks.query=text=>{if(!inDrain||counts.paused)return;if(/SELECT chunk_text AS chunk FROM prediction_queue/.test(text))counts.queue++;if(/FROM published_epg_document/.test(text))counts.programme++;};
 const get=w.env.BUCKET.get;w.env.BUCKET.get=async(key,...rest)=>{if(inDrain&&!counts.paused&&key==='programme.json')counts.programmeR2++;return get(key,...rest);};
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

// 3. No publication fence (the R2 programme): nothing proves the held programme unchanged, so the drain reads the current programme (before the rows and before the settlement).
{
 labelStarts(true);
 const w=await flowWorld({films:14,aux:'d1'});
 const ids=await leaveHeld(w,2);
 const counts=observeDrain(w);
 const second=await w.api('batch/start',startBody('task15'));
 assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
 assert.equal(second.data.drained.committed,2);
 // The R2 programme carries no publication fence, so nothing proves it unchanged: one read before the rows and one before the settlement (as before AIR-748; the queue and per-row reads are what changed).
 assert.equal(counts.programmeR2,2,'an unfenced programme is read again before the rows and before the settlement: '+JSON.stringify(counts));
 assert.equal(counts.queue,1,JSON.stringify(counts));
 for(const id of ids)assert.ok(!(await PredictionD1.openQueue(w.env)).queue.pending.includes(id));
}
const heldKeys=w=>sql(w.file,'SELECT film_id AS id FROM prediction_pointer').map(row=>row.id);
function boundSource(w,runId){
 const source=sql(w.file,"SELECT current_revision AS revision, source_hash AS hash FROM prediction_run_source_head WHERE run_id='"+runId+"'")[0];
 const run=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+runId+"'")[0].d);
 assert.equal(run.sourceRevision,source.revision);assert.equal(run.sourceHash,source.hash);
 return run;
}

// 4. A same-run metadata patch published between the final preflight and the drain: the held row whose film was re-titled is judged against the CURRENT document (its staged input hash no longer matches, so it is dropped as stale), never
// against the document the preflight read. The other rows are unaffected, and the moved fence costs a read of the programme.
{
 const w=await publishedWorld(2,{own:12});
 const ids=await leaveHeld(w,4);
 const target=ids.find(id=>id.startsWith('wl_')),others=ids.filter(id=>id!==target);
 assert.ok(target,'a held film that is in the programme');
 let patched=false;
 onceOnWrite(w,/INSERT INTO prediction_run \(/,async()=>{await retitle(w,target);patched=true;});
 const counts=observeDrain(w);
 const second=await w.api('batch/start',startBody('task15'));
 assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
 assert.ok(patched,'the patch was published between the preflight and the drain');
 assert.deepEqual(second.data.drained.droppedIds,[target],JSON.stringify(second.data.drained));
 assert.equal(second.data.drained.droppedReasons[0].reason,'stale_input');
 assert.equal(second.data.drained.committed,others.length);
 assert.ok(!heldKeys(w).includes(target),'no forecast is committed for the re-titled film');
 for(const id of others)assert.ok(heldKeys(w).includes(id),'the other rows are committed: '+id);
 assert.ok(counts.programme>=1,'a moved fence is read again: '+JSON.stringify(counts));
 assert.equal((await auxStage(w)).length,0);
}

// 5. A patch published while the drain runs (after its rows were judged, before the settlement): the settlement checks the fence again and reads the new document once; the rows already judged are committed.
{
 const w=await publishedWorld(2,{own:12});
 const ids=await leaveHeld(w,4);
 const target=ids.find(id=>id.startsWith('wl_'));
 let seen=0,moved=false;const prev=w.hooks.write;
 w.hooks.write=async(statements,n)=>{if(statements.some(item=>/UPDATE prediction_batch_stage_head/.test(item.text))&&++seen===ids.length&&!moved){moved=true;counts.paused=true;try{await retitle(w,target);}finally{counts.paused=false;}}if(prev)await prev(statements,n);};
 const counts=observeDrain(w);
 const second=await w.api('batch/start',startBody('task15'));
 assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
 assert.ok(moved,'the patch was published during the drain');
 assert.equal(second.data.drained.committed,ids.length,JSON.stringify(second.data.drained));
 assert.equal(counts.programme,1,'the settlement reads the moved programme once: '+JSON.stringify(counts));
 assert.equal(counts.queue,1,JSON.stringify(counts));
 assert.equal((await auxStage(w)).length,0);
}

// 6. The mixed held stage of the incident (S7): seven held rows, one of whose forecast the first run had also committed. The drain settles it without a second forecast or lineage row for that film, creates the others once,
// leaves the stage empty and binds the run's source revision and hash.
{
 const w=await publishedWorld(2,{own:12});
 const ids=await leaveHeld(w,7,{size:7,submit:[0]});
 const committed=ids[0];
 const pointer=film=>sql(w.file,"SELECT film_id,updated_at,r2_key FROM prediction_pointer WHERE film_id='"+film+"'");
 const before=pointer(committed);
 assert.equal(before.length,1,'the first run committed that forecast');
 const counts=observeDrain(w);
 const second=await w.api('batch/start',startBody('task15',7));
 assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
 const drained=second.data.drained;
 assert.equal(drained.committed+drained.dropped,7,JSON.stringify(drained));
 assert.deepEqual(pointer(committed),before,'the already committed forecast is not rewritten');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_lineage WHERE film_id='"+committed+"'")[0].n,0,'and has no replaced copy');
 for(const id of ids.slice(1))assert.equal(pointer(id).length,1,'one forecast for '+id);
 assert.equal((await auxStage(w)).length,0);
 const run=boundSource(w,second.data.runId);
 for(const id of ids.slice(1))assert.equal(run.results[id],'created');
 assert.equal(counts.queue,1,JSON.stringify(counts));
 assert.equal(counts.programme,0,JSON.stringify(counts));
}

console.log('prediction held drain reads passed');
