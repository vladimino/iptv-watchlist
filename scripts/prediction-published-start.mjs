// AIR-630: full batch/start on a generation that PublishedEpg.publishGeneration actually committed.
// Local sqlite and an in-memory bucket. Nothing here calls Cloudflare or production.
// Node heap samples are not a workerd bound. `gc()` samples are sample maxima, not a total peak.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as PublishedEpg from '../src/published-epg.js';
import {auxManifest,auxSource,flowWorld,sql} from '../tests/prediction-d1-flow-lib.mjs';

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

async function readback(w,response,manifestSize,taskId){
 assert.equal(response.status,200,JSON.stringify(response.data));
 const envelope=response.data;
 assert.equal(envelope.kind,'envelope',JSON.stringify(envelope).slice(0,500));
 assert.equal(envelope.answer,'envelope');
 assert.deepEqual(envelope.parts.map(part=>part.kind),['profile','contract',...Array(manifestSize).fill('film')]);
 const stored=await auxManifest(w,envelope.runId);
 assert.ok(stored);
 assert.equal(envelope.manifestHash,stored.manifestHash);
 const source=await auxSource(w,envelope.runId);
 assert.ok(source,'the run source is stored');
 const part=async(name,filmId)=>{
  w.ctx.__a={name:'prediction_batch_manifest',args:{taskId,runId:envelope.runId,part:name,...(filmId?{filmId}:{})}};
  w.ctx.__env=w.env;
  const result=(await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx)).result;
  assert.equal(result.isError,undefined,'part '+name);
  return JSON.parse(result.content[0].text);
 };
 const films=[];
 for(const piece of envelope.parts.filter(piece=>piece.kind==='film')){
  const film=await part('film',piece.filmId);
  assert.equal(film.manifestHash,envelope.manifestHash);
  films.push(film.film);
 }
 assert.equal(JSON.stringify(films),JSON.stringify(stored.films));
 assert.equal(JSON.stringify((await part('profile')).profile),JSON.stringify(stored.profile));
 assert.equal(JSON.stringify((await part('contract')).contract),JSON.stringify(stored.contract));
 const queue=sql(w.file,'SELECT chunk_text FROM prediction_queue ORDER BY seq').map(row=>row.chunk_text).join('');
 const doc=JSON.parse(queue.startsWith('dict1:')?queue.slice('dict1:'.length):queue);
 const run=sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+envelope.runId+"'")[0];
 assert.ok(run);
 const authority=sql(w.file,'SELECT programme_run_id AS run, generation FROM published_epg_authority')[0];
 return {runId:envelope.runId,epoch:envelope.lease.epoch,programme:authority.run,generation:authority.generation,pending:doc.pending.length,hot:doc.hotPending.length,cold:doc.coldPending.length,queueChars:queue.length,encoded:queue.startsWith('dict1:'),sourceKeys:Object.keys(source).slice(0,12),manifestFilms:stored.films.length};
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
const cold=await start(w,5,'task00');
const coldBack=await readback(w,cold.response,5,'task00');
assert.equal((await w.api('complete',{runId:coldBack.runId,reason:'external_termination',taskId:'task00'})).status,200);
const warm=await start(w,5,'task15');
const warmBack=await readback(w,warm.response,5,'task15');
assert.equal((await w.api('complete',{runId:warmBack.runId,reason:'external_termination',taskId:'task15'})).status,200);
const rolled=await publish(w,P2,P1,films);
const rollover=await start(w,7,'task30');
const rollBack=await readback(w,rollover.response,7,'task30');

assert.equal((await w.api('complete',{runId:rollBack.runId,reason:'external_termination',taskId:'task30'})).status,200);
const readyBeforeJoin=w.logs.map(entry=>{try{return JSON.parse(entry);}catch{return null;}}).filter(entry=>entry?.step==='batch_start'&&entry.stages?.some(stage=>stage.stage==='manifest_ready'));
const runsBeforeJoin=sql(w.file,'SELECT COUNT(*) AS n FROM prediction_run')[0].n;
const joined=await Promise.all([
 w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:7,taskId:'task45',answer:'envelope',capacity:{remainingPercent:100}}),
 w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:7,taskId:'task45',answer:'envelope',capacity:{remainingPercent:100}}),
]);
const runs=sql(w.file,'SELECT COUNT(*) AS n FROM prediction_run')[0].n;
const queueGenerations=sql(w.file,'SELECT queue_generation AS q FROM prediction_domain_authority')[0].q;

const ready=readyBeforeJoin;
const report={
 films:FILMS,
 published:{p1:published.generation,p2:rolled.generation},
 cold:{...coldBack,heap:[cold.before,cold.after],refresh:ready[0]?.notes?.refreshRounds},
 warm:{...warmBack,heap:[warm.before,warm.after],refresh:ready[1]?.notes?.refreshRounds,sameRun:warmBack.runId!==coldBack.runId},
 rollover:{...rollBack,heap:[rollover.before,rollover.after],refresh:ready[2]?.notes?.refreshRounds,programme:rollBack.programme},
 batchPeaks,
 concurrent:joined.map(item=>({status:item.status,runId:item.data?.runId??null,kind:item.data?.status??item.data?.kind??null})),
 runs,queueGenerations,
 note:'heapUsed+external MiB after gc(); sample maxima, not a workerd bound',
};
assert.equal(coldBack.programme,P1);
assert.equal(warmBack.programme,P1);
assert.equal(rollBack.programme,P2);
assert.equal(report.cold.refresh,1);
assert.equal(report.warm.refresh,0);
assert.equal(report.rollover.refresh,1);
assert.ok(coldBack.pending>0&&coldBack.hot>0&&coldBack.cold>0);
assert.equal(runs-runsBeforeJoin,1,'the same-key pair creates one run');
assert.ok(joined.every(item=>item.data?.runId===joined[0].data?.runId&&item.data.runId));
assert.ok(joined.every(item=>item.status===200||item.data?.status==='start_pending'));
console.log(JSON.stringify(report,null,2));
