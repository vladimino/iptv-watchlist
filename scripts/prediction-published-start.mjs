// AIR-630: full batch/start on a generation that PublishedEpg.publishGeneration actually committed.
// Local sqlite and an in-memory bucket. Nothing here calls Cloudflare or production.
// Node heap samples are not a workerd bound. `gc()` samples are sample maxima, not a total peak.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as PredictionAux from '../src/prediction-aux-d1.js';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PublishedEpg from '../src/published-epg.js';
import {auxManifest,flowWorld,sql} from '../tests/prediction-d1-flow-lib.mjs';

const FILMS=Number(process.env.FILMS||13500);
const P1='11111111-1111-4111-8111-111111111111';
const P2='22222222-2222-4222-8222-222222222222';
const now=Date.now();
const HOT=24*3600000,COLD=48*3600000;

function mib(force=true){
 if(force&&global.gc)global.gc();
 const m=process.memoryUsage();
 return Math.round((m.heapUsed+m.external)/1048576);
}

function programmeOf(runId,films){
 return {runId,updatedAt:new Date(now).toISOString(),films:films.map((film,index)=>({
  id:film.id,title:film.title,tmdbId:film.tmdbId,
  shows:[{channelId:'c1',channel:'One',start:now+(index%2===0?0:COLD),end:now+(index%2===0?HOT:COLD+HOT),epgTitle:film.title}],
 }))};
}

async function publish(w,runId,expected,films){
 const programme=programmeOf(runId,films);
 const watchlist={films:films.slice(0,400).map(film=>({id:film.id,title:film.title}))};
 const result=await PublishedEpg.publishGeneration(w.env,{programmeRunId:runId,phase:'published',expectedProgrammeRunId:expected,programme,watchlist});
 assert.equal(result.replay,false);
 assert.equal(result.programmeRunId,runId);
 return result;
}

async function start(w,manifestSize,taskId){
 const before=mib();
 const response=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize,taskId,answer:'envelope',capacity:{remainingPercent:100}});
 return {response,before,after:mib()};
}

function logsOf(w){
 return w.logs.map(entry=>{try{return JSON.parse(entry);}catch{return null;}}).filter(Boolean);
}
// A start's timing line records body.runId, which this request does not send, so the created run id is not on that line.
// The line is the one this call appended, and the run id is the answer checked against the stored run in the same step.
function refreshOf(w,from){
 const timing=logsOf({logs:w.logs.slice(from)}).filter(entry=>entry.event==='prediction_step_timing'&&entry.step==='batch_start');
 assert.equal(timing.length,1,'one batch_start timing line for this call');
 assert.ok(timing[0].stages.some(stage=>stage.stage==='manifest_ready'));
 return timing[0].notes.refreshRounds;
}
async function queueFacts(w,programmeRunId){
 const head=await PredictionD1.openQueue(w.env);
 const queue=head.queue;
 const hot=new Set(queue.hotPending),cold=new Set(queue.coldPending);
 assert.equal(hot.size,Math.ceil(FILMS/2));
 assert.equal(cold.size,Math.floor(FILMS/2));
 assert.equal(queue.pending.length,FILMS);
 for(const id of queue.pending)assert.equal(hot.has(id)!==cold.has(id),true,id);
 assert.equal(queue.programmeRunId,programmeRunId);
 const text=sql(w.file,'SELECT chunk_text FROM prediction_queue ORDER BY seq').map(row=>row.chunk_text).join('');
 return {queueGeneration:head.queueGeneration,programmeRunId:queue.programmeRunId,pending:queue.pending,hot:hot.size,cold:cold.size,queueChars:text.length,encoded:text.startsWith('dict1:')};
}
async function readback(w,response,manifestSize,taskId,programmeRunId){
 assert.equal(response.status,200,JSON.stringify(response.data));
 const envelope=response.data;
 assert.equal(envelope.kind,'envelope',JSON.stringify(envelope).slice(0,500));
 assert.equal(envelope.answer,'envelope');
 assert.deepEqual(envelope.parts.map(part=>part.kind),['profile','contract',...Array(manifestSize).fill('film')]);
 const selected=envelope.parts.filter(part=>part.kind==='film').map(part=>part.filmId);
 assert.equal(new Set(selected).size,selected.length);
 const stored=await auxManifest(w,envelope.runId);
 assert.ok(stored);
 assert.equal(envelope.manifestHash,stored.manifestHash);
 assert.equal(envelope.lease.epoch,stored.lease.epoch);
 const source=await PredictionAux.readSource(w.db,envelope.runId);
 assert.ok(source,'the run source is stored');
 const run=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+envelope.runId+"'")[0].d);
 assert.equal(run.sourceRevision,source.revision);
 assert.equal(run.sourceHash,source.hash);
 assert.equal(run.sourceProgrammeRunId,programmeRunId);
 const part=async(name,filmId)=>{
  w.ctx.__a={name:'prediction_batch_manifest',args:{taskId,runId:envelope.runId,part:name,...(filmId?{filmId}:{})}};
  w.ctx.__env=w.env;
  const result=(await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx)).result;
  assert.equal(result.isError,undefined,'part '+name);
  return JSON.parse(result.content[0].text);
 };
 const films=[];
 for(const filmId of selected){
  const film=await part('film',filmId);
  assert.equal(film.manifestHash,envelope.manifestHash);
  films.push(film.film);
 }
 assert.equal(JSON.stringify(films),JSON.stringify(stored.films));
 assert.equal(JSON.stringify((await part('profile')).profile),JSON.stringify(stored.profile));
 assert.equal(JSON.stringify((await part('contract')).contract),JSON.stringify(stored.contract));
 const queue=await queueFacts(w,programmeRunId);
 for(const filmId of selected){assert.ok(queue.pending.includes(filmId));assert.ok(Object.hasOwn(source.value,filmId));}
 return {runId:envelope.runId,epoch:envelope.lease.epoch,manifestHash:envelope.manifestHash,parts:envelope.parts.map(part=>part.kind+(part.filmId?':'+part.filmId:'')),programmeRunId:queue.programmeRunId,queueGeneration:queue.queueGeneration,pending:queue.pending.length,hot:queue.hot,cold:queue.cold,queueChars:queue.queueChars,encoded:queue.encoded,sourceRevision:source.revision,manifestFilms:stored.films.length};
}

const batchPeaks=[];
const w=await flowWorld({films:FILMS,aux:'d1'});
sql(w.file,"UPDATE published_epg_authority SET mode='d1', cutover='open' WHERE id=1");
w.ctx.PublishedEpg=PublishedEpg;
vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);
const batch=w.env.DB.batch.bind(w.env.DB);
w.env.DB.batch=async function(statements){
 const texts=statements.map(item=>String(item?.sql||item?.text||item?.[0]||''));
 const queueWrite=texts.some(text=>/INSERT INTO prediction_queue/.test(text));
 const natural=queueWrite?mib(false):null;
 const before=queueWrite?mib():null;
 const out=await batch(statements);
 if(queueWrite)batchPeaks.push({natural,before,after:mib(),statements:statements.length});
 return out;
};
const films=sql(w.file,'SELECT film_id AS id, tmdb_id AS tmdbId FROM discovery_admission ORDER BY film_id').map(row=>({id:row.id,title:row.id,tmdbId:row.tmdbId}));
assert.equal(films.length,FILMS);

const published=await publish(w,P1,null,films);
const coldAt=w.logs.length;
const cold=await start(w,5,'task00');
const coldRefresh=refreshOf(w,coldAt);
const coldBack=await readback(w,cold.response,5,'task00',P1);
assert.equal(batchPeaks.length,1,'the first start is the first queue write');
assert.equal((await w.api('complete',{runId:coldBack.runId,reason:'external_termination',taskId:'task00'})).status,200);
const warmAt=w.logs.length;
const warm=await start(w,5,'task15');
const warmRefresh=refreshOf(w,warmAt);
const warmBack=await readback(w,warm.response,5,'task15',P1);
assert.equal(batchPeaks.length,1,'a current queue does not write the queue again');
assert.equal((await w.api('complete',{runId:warmBack.runId,reason:'external_termination',taskId:'task15'})).status,200);
const rolled=await publish(w,P2,P1,films);
const rollAt=w.logs.length;
const rollover=await start(w,7,'task30');
const rollRefresh=refreshOf(w,rollAt);
const rollBack=await readback(w,rollover.response,7,'task30',P2);
assert.equal(batchPeaks.length,2,'the rollover is the second queue write');
assert.equal(coldBack.queueGeneration,1);
assert.equal(warmBack.queueGeneration,coldBack.queueGeneration);
assert.equal(rollBack.queueGeneration,2);

assert.equal((await w.api('complete',{runId:rollBack.runId,reason:'external_termination',taskId:'task30'})).status,200);
const joinBody={scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:7,taskId:'task45',answer:'envelope',capacity:{remainingPercent:100}};
const runsBeforeJoin=sql(w.file,'SELECT COUNT(*) AS n FROM prediction_run')[0].n;
let joined=await Promise.all([w.api('batch/start',joinBody),w.api('batch/start',joinBody)]);
for(let attempt=0;attempt<4&&joined.some(item=>item.data?.status==='start_pending');attempt++){
 joined=await Promise.all(joined.map(item=>item.data?.status==='start_pending'?w.api('batch/start',joinBody):item));
}
assert.equal(sql(w.file,'SELECT COUNT(*) AS n FROM prediction_run')[0].n-runsBeforeJoin,1,'the same-key pair creates one run');
assert.equal(batchPeaks.length,2,'the joined start does not write the queue');
const joinBack=await readback(w,joined[0],7,'task45',P2);
const joinOther=await readback(w,joined[1],7,'task45',P2);
assert.equal(joinBack.runId,joinOther.runId);
assert.equal(joinBack.epoch,joinOther.epoch);
assert.equal(joinBack.manifestHash,joinOther.manifestHash);
assert.deepEqual(joinBack.parts,joinOther.parts);
assert.equal(joinBack.queueGeneration,rollBack.queueGeneration);
const report={
 films:FILMS,
 published:{p1:published.generation,p2:rolled.generation},
 cold:{runId:coldBack.runId,epoch:coldBack.epoch,programmeRunId:coldBack.programmeRunId,queueGeneration:coldBack.queueGeneration,pending:coldBack.pending,hot:coldBack.hot,cold:coldBack.cold,queueChars:coldBack.queueChars,encoded:coldBack.encoded,heap:[cold.before,cold.after],refresh:coldRefresh},
 warm:{runId:warmBack.runId,epoch:warmBack.epoch,programmeRunId:warmBack.programmeRunId,queueGeneration:warmBack.queueGeneration,refresh:warmRefresh,heap:[warm.before,warm.after]},
 rollover:{runId:rollBack.runId,epoch:rollBack.epoch,programmeRunId:rollBack.programmeRunId,queueGeneration:rollBack.queueGeneration,manifestFilms:rollBack.manifestFilms,refresh:rollRefresh,heap:[rollover.before,rollover.after]},
 join:{runId:joinBack.runId,epoch:joinBack.epoch,queueGeneration:joinBack.queueGeneration},
 batchPeaks,
 note:'heap samples are heapUsed+external MiB; natural is before gc, before and after are after gc. Sample readings, not a workerd bound.',
};
assert.equal(coldRefresh,1);
assert.equal(warmRefresh,0);
assert.equal(rollRefresh,1);
console.log(JSON.stringify(report,null,2));
