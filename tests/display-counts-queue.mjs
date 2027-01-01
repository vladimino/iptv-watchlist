// ADR 0315, `queue` group, over the real Worker bundle with the route seam at `film_id` and the real migration chain (no Cloudflare, no network).
// One census per hourly tick, stored; status reads answer from the row; unknown is never zero; without the table nothing changes.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as P from './prediction-p17e-bundle-lib.mjs';
import * as S from '../src/film-prediction-selection.js';

const logs=[],realLog=console.log;console.log=(...args)=>{if(typeof args[0]==='string'&&args[0].startsWith('{'))logs.push(args[0]);else realLog(...args);};
const censusRuns=()=>logs.map(line=>JSON.parse(line)).filter(line=>line.event==='prediction_census').map(line=>line.caller);

const file=await P.baseWorld();
P.sqlite(file,`CREATE TABLE fx_admission (film_id TEXT PRIMARY KEY, discovered_ms INTEGER NOT NULL, eligible INTEGER NOT NULL, model_input_ready INTEGER NOT NULL, input_available_ms INTEGER) WITHOUT ROWID;
INSERT INTO film (id,contract_version,updated_at) VALUES ('film:new',1,${P.q(P.AT)});
INSERT INTO fx_admission VALUES ('film:new',1,1,1,1);`);
const providers={admission:{sql:'SELECT film_id,discovered_ms,eligible,model_input_ready,input_available_ms FROM fx_admission'}};
const context={now:Date.now(),profileHash:P.sha256('p17e:profile'),profileVersion:1,fingerprintSchemaVersion:2,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-1'};
const recovery={coverage:'canonical',ready:true,revision:'r1',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'})};
const seam={recovery:async()=>recovery,route:async()=>({route:'film_id',token:'t1'}),context:async()=>context,planner:(env,db)=>S.createSelectionPlanner(db,{providers})};
const bundle=P.loadBundle('seam',{seam});
const {world}=bundle;
const plain=P.plain;
const objects=P.activeProfile(file);
const envFor=path=>{
 const env=P.envOf(path,{objects}).env;
 return env;
};
// The writer is not a read: it gets a database without the write guard of `envOf`.
const {d1Standin}=await import('./d1-standin.mjs');
const writerEnv=path=>({...envFor(path),DB:d1Standin(path)});
const inWorld=name=>vm.runInContext(name,world);

// The computed part of the diagnostic overview over the summary the loader would take (its legacy side reads are not part of this group).
const overviewOf=async env=>{
 const summary=await inWorld('queueSummaryForStatus')(env),computed=inWorld('PredictionComputedDiagnostics').readerFor(env).summaryCounts(summary.view,summary);
 return plain(inWorld('predictionQueueOverview')({...inWorld('predictionDiagnosticRefusedOverview')(null),queueStatus:'computed',computed},Date.now()));
};

// Without the table: nothing is computed by the summary step and the status answers from the census, as before.
{
 const old=P.copyWorld(file);P.sqlite(old,'DROP TABLE display_count_summary');
 logs.length=0;
 assert.equal(await inWorld('refreshQueueCounts')(writerEnv(old),{after:()=>{throw new Error('no wait without the table');}}),null);
 assert.deepEqual(censusRuns(),[]);
 const status=plain(await inWorld('queueStatus')(envFor(old)));
 assert.equal(status.summary,undefined);assert.equal(status.pendingCount,1);
 assert.deepEqual(censusRuns(),['status']);
}

// Table, no row yet: the same census on read. After the step: one census, stored, the reads run none.
logs.length=0;
assert.equal(plain(await inWorld('queueStatus')(envFor(file))).pendingCount,1);
logs.length=0;
let waited=false;const quiet=[];
const inputs=plain(await inWorld('refreshQueueCounts')(writerEnv(file),{after:async()=>{assert.deepEqual(censusRuns(),[]);waited=true;},pause:async ms=>{assert.equal(waited,true);assert.deepEqual(censusRuns(),[]);quiet.push(ms);}}));
assert.deepEqual(quiet,[15000],'AIR-1315: the census leaves the D1 window of the tick head first');
assert.deepEqual(censusRuns(),['summary']);
assert.equal(inputs.pendingCount,1);assert.equal(inputs.slices.eligibleNow,1);
logs.length=0;
const env=envFor(file),status=plain(await inWorld('queueStatus')(env));
assert.equal(status.pendingCount,1);assert.equal(status.provenEligible,1);assert.equal(status.unclassified,0);assert.equal(status.approximate,true);
assert.equal(status.computedAt,new Date(context.now).toISOString());assert.equal(status.summary.stale,false);assert.equal(status.summary.previousProfile,false);
assert.equal(status.fingerprintSchemaVersion,2);
const overview=await overviewOf(env);
assert.equal(overview.pending.total,1);assert.equal(overview.state,'eligible');assert.equal(overview.computedAt,status.computedAt);
const footer=plain(await inWorld('footerStatus')(env,'state'));
assert.equal(footer.predictions.eligibleNow,1);assert.equal(footer.predictions.summary.computedAt,status.computedAt);
assert.deepEqual(censusRuns(),[]);

// Other profile and stale row: every count of a status answer is null beside computedAt, never 0; the overview is not `drained`.
const unknown=['pendingCount','priorityCount','hotRemaining','coldRemaining','provenEligible','unclassified','deferredByRetry','retryExhausted','recoveryWaiting','stagedCount','nextRetryAt','frontier'];
for(const [label,change] of [['profile','profile_version=2'],['stale',"computed_at='2026-01-01T00:00:00.000Z'"]]){
 const path=P.copyWorld(file);P.sqlite(path,`UPDATE display_count_summary SET ${change} WHERE count_group='queue'`);
 const answer=plain(await inWorld('queueStatus')(envFor(path)));
 for(const name of unknown)assert.equal(answer[name],null,label+' '+name);
 assert.ok(answer.computedAt,label);
 const view=await overviewOf(envFor(path));
 assert.equal(view.state,'unknown');assert.equal(view.cause,label==='stale'?'summary_stale':'summary_other_profile');assert.equal(view.pending.total,null);assert.equal(view.pending.deferredByRetry,null);
}
// An unreadable row is unknown, not recomputed.
{
 const bad=P.copyWorld(file);P.sqlite(bad,"UPDATE display_count_summary SET counts_json='{}' WHERE count_group='queue'");
 logs.length=0;
 const answer=plain(await inWorld('queueStatus')(envFor(bad)));
 assert.equal(answer.pendingCount,null);assert.equal(answer.computedAt,null);assert.deepEqual(censusRuns(),[]);
}

// The hourly tick: one census, by the summary step; the Monitor reads none, whether that step produced a result or not (AIR-1223).
for(const fail of [false,true]){
 const tick=P.copyWorld(file);P.sqlite(tick,`DELETE FROM display_count_summary;UPDATE monitor_control SET imported_at=${P.q(P.AT)},import_source='test';`);
 logs.length=0;
 const monitorEnv={...writerEnv(tick),MONITOR:'on'};
 if(fail){
  let failed=false;const db=monitorEnv.DB;
  monitorEnv.DB={...db,prepare:text=>{if(!failed&&text.includes('AS proven_refresh')){failed=true;throw new Error('overloaded');}return db.prepare(text);},batch:list=>db.batch(list)};
 }
 await inWorld('refreshQueueCounts')(monitorEnv,{}).catch(()=>null);
 const facts=await inWorld('Monitor').run(monitorEnv);
 assert.deepEqual(censusRuns(),fail?[]:['summary'],JSON.stringify(facts));
}
// AIR-1223, the production route (`film_id`, the footer reads no queue): eligible work and hours without progress raise nothing while the footer says working;
// past the footer's 48-hour staleness the same row alerts.
{
 const path=P.copyWorld(file);P.sqlite(path,`UPDATE monitor_control SET imported_at=${P.q(P.AT)},import_source='test';`);
 const env={...writerEnv(path),MONITOR:'on'},now=Date.now(),H=3600000,iso=ms=>new Date(ms).toISOString();
 const run={runId:'good',status:'complete',stopReason:'manifest_spent',createdAt:iso(now-H),completedAt:iso(now-H),results:{'film:new':{kind:'created'}},failures:{}};
 P.sqlite(path,`DELETE FROM prediction_run;INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES ('good',1,${P.q(run.completedAt)},${P.q(JSON.stringify(run))});`);
 const stored=async()=>(await env.DB.prepare("SELECT issue_key FROM monitor_incident WHERE issue_key LIKE 'predictions%'").all()).results.map(row=>row.issue_key);
 logs.length=0;
 for(const hours of [2,10,30]){
  assert.equal((await inWorld('Monitor').run(env,{now:now+hours*H})).saved,true);
  assert.equal((await inWorld('footerPredictionSource')(env,now+hours*H,()=>inWorld('Monitor').footerClocks(env))).state,'healthy',String(hours));
  assert.deepEqual(await stored(),[],String(hours));
 }
 await inWorld('Monitor').run(env,{now:now+50*H});
 assert.deepEqual(await stored(),['predictions_stopped']);
 assert.deepEqual(censusRuns(),[],'the Monitor reads no queue census');
}

// An overloaded D1: one more attempt per tick, a census only while it can still start in time, never for another error. The Monitor does not wait for a repeated write.
{
 const RETRY_BY=()=>Date.now()+60000;
 const failing=(match,times,message='D1_ERROR: D1 DB is overloaded. Requests queued for too long.')=>{
  const path=P.copyWorld(file);P.sqlite(path,'DELETE FROM display_count_summary');
  const env=writerEnv(path),db=env.DB,left={n:times};
  env.DB={...db,prepare:text=>{if(left.n>0&&text.includes(match)){left.n--;throw new Error(message);}return db.prepare(text);},batch:list=>db.batch(list)};
  return {path,env};
 };
 const rows=async path=>(await d1Standin(path).prepare("SELECT COUNT(*) AS n FROM display_count_summary WHERE count_group='queue'").all()).results[0].n;
 const attempt=async(world,options={})=>{
  logs.length=0;const pauses=[];
  const inputs=await inWorld('refreshQueueCounts')(world.env,{retryBy:RETRY_BY(),pause:async ms=>{pauses.push(ms);},...options});
  return {inputs:plain(inputs),pauses,lines:logs.map(line=>JSON.parse(line)).filter(line=>line.event==='display_counts').map(line=>[line.written,line.reason??null,!!line.retry])};
 };
 let world=failing('AS proven_refresh',1),out=await attempt(world);
 assert.equal(out.inputs.pendingCount,1);assert.deepEqual(out.pauses,[30000]);assert.deepEqual(out.lines,[[false,'failed',true],[true,null,false]]);assert.equal(await rows(world.path),1);
 world=failing('AS proven_refresh',2);out=await attempt(world);
 assert.equal(out.inputs,null);assert.deepEqual(out.pauses,[30000]);assert.deepEqual(out.lines,[[false,'failed',true],[false,'failed',false]]);assert.equal(await rows(world.path),0);
 for(const [label,options,message] of [['too late',{retryBy:Date.now()+29000}],['no bound',{retryBy:0}],['other error',{},'D1_ERROR: no such table: x']]){
  world=failing('AS proven_refresh',1,message);out=await attempt(world,options);
  assert.equal(out.inputs,null,label);assert.deepEqual(out.pauses,[],label);assert.deepEqual(out.lines,[[false,'failed',false]],label);
 }
 // The overload can hit the route read before the census: it arrives as `route_unreadable`, without its cause, and is repeated the same way.
 world=failing('never-matches',0);
 {
  const read=seam.route;let refusals=1;
  seam.route=async env=>refusals-->0?{problem:'route_unreadable'}:read(env);
  out=await attempt(world);seam.route=read;
 }
 assert.equal(out.inputs.pendingCount,1);assert.deepEqual(out.pauses,[30000]);assert.deepEqual(out.lines,[[false,'failed',true],[true,null,false]]);assert.equal(await rows(world.path),1);
 // The write alone is repeated: no second census, and with `keep` the inputs return before it.
 world=failing('INSERT INTO display_count_summary',1);
 let kept=null,release;const gate=new Promise(resolve=>{release=resolve;});
 out=await attempt(world,{retryBy:0,keep:later=>{kept=later;},pause:()=>gate});
 assert.equal(out.inputs.pendingCount,1);assert.equal(await rows(world.path),0);
 release();await kept;assert.equal(await rows(world.path),1);assert.deepEqual(censusRuns(),['summary']);
 world=failing('INSERT INTO display_count_summary',2);out=await attempt(world);
 assert.equal(out.inputs.pendingCount,1);assert.deepEqual(out.pauses,[30000]);assert.deepEqual(out.lines,[[false,'write_failed',true],[false,'write_failed',false]]);
 // One retry per tick: a repeated census leaves no repeat for its write.
 world=failing('AS proven_refresh',1);const db=world.env.DB;let writes=0;
 world.env.DB={...db,prepare:text=>{if(text.includes('INSERT INTO display_count_summary')){writes++;throw new Error('overloaded');}return db.prepare(text);},batch:list=>db.batch(list)};
 out=await attempt(world);assert.deepEqual(out.pauses,[30000]);assert.equal(writes,1);
}
console.log=realLog;
console.log('display counts, queue group: one census per tick, reads answer from the row, unknown is never zero, inert without the table');
