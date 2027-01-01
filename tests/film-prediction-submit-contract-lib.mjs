// AIR-892 (ADR 0245 P12) preparation: the submit contract on the film.id route of the built Worker (MCP), proven before the legacy runner tests are retired: the caller failure claim
// (legacy proof: tests/prediction-caller-failure-claim.mjs), per-item validation with the closed issue vocabulary (tests/submit-validation.mjs, tests/prediction-closed-contract.mjs),
// the call-level bounds (tests/prediction-batch-submit.mjs) and the step-timing line (tests/prediction-step-timing.mjs). Offline, on a copy of the flipped world.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {moreFilms} from './film-prediction-storm-lib.mjs';
import {runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const PREDICTION={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
const CLAIM={kind:'parse_error',reason:'insufficient_evidence',preflight:{issues:[{path:'fingerprint.evidence',code:'too_few'}]}};

export async function submitContract({file,profileHash}){
 const copy=file+'.submit-contract';fs.copyFileSync(file,copy);
 await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async({tool})=>{
  moreFilms(copy);
  const lines=[],log=console.log;console.log=(...args)=>lines.push(args.map(String).join(' '));
  try{
   const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:10});
   assert.equal(start.data.status,'running',start.text);
   const {runId,lease:{epoch},films}=start.data,pick=films.filter(f=>f.plan==='prediction_only').map(f=>f.filmId),full=films.filter(f=>f.plan!=='prediction_only').map(f=>f.filmId);
   assert.ok(pick.length>=2&&full.length>=4,JSON.stringify(films.map(f=>[f.filmId,f.plan])));
   const submit=(items,extra={})=>tool('prediction_batch_submit',{runId,epoch,taskId:'task00',items,...extra});
   const state=()=>JSON.stringify(['prediction_run','film_prediction_version','film_prediction_pointer','film_prediction_retry','prediction_batch_stage'].map(t=>sql(copy,'SELECT * FROM '+t)));
   const by=out=>Object.fromEntries((out.data.results||[]).map(r=>[r.filmId,r]));

   // a malformed caller claim is refused, nothing written, nothing echoed
   const before=state();
   for(const items of [
    [{filmId:full[0],failure:{kind:'parse_error'}}],
    [{filmId:full[0],failure:{kind:'parse_error',reason:'because secret-text'}}],
    [{filmId:full[0],failure:{kind:'parse_error',reason:'insufficient_evidence',preflight:{issues:[{path:'secret.thing',code:'too_few'}]}}}],
   ]){
    const out=await submit(items);
    assert.deepEqual((out.data.results||[]).map(r=>[r.status,r.detail]),[['refused','caller_failure_schema']],out.text);assert.ok(!/secret/.test(out.text),out.text);
    assert.equal(state(),before,'a refused call writes nothing: '+out.text);
   }
   // the size bound, with distinct ids so the duplicate check cannot be what refuses
   const eleven=await submit(Array.from({length:11},(_,i)=>({filmId:'film-bound-'+i,prediction:PREDICTION})));
   assert.equal(eleven.isError,true,eleven.text);assert.match(eleven.text,/item_count/);
   assert.equal(state(),before,'an oversized group writes nothing');
   const stale=await submit([{filmId:pick[0],prediction:PREDICTION}],{epoch:epoch+1});
   assert.equal(stale.isError,true,stale.text);
   assert.match(stale.text,/409/,stale.text);assert.match(stale.text,/lease_lost/,stale.text);assert.match(stale.text,/"reason":\s*"epoch"/,stale.text);
   assert.equal(state(),before,'a stale epoch writes nothing');

   // per item: a claim, an invalid prediction, an invalid assessment and a missing fingerprint fail alone; the valid neighbour is committed
   const mixed=await submit([
    {filmId:full[0],failure:CLAIM},
    {filmId:full[1],prediction:{...PREDICTION,predictedRating:99}},
    {filmId:full[2],prediction:PREDICTION},
    {filmId:pick[0],prediction:PREDICTION,assessment:{assessmentVersion:1}},
    {filmId:pick[1],prediction:PREDICTION},
   ]);
   assert.equal(mixed.isError,false,mixed.text);
   const r=by(mixed);
   assert.equal(r[pick[1]].status,'created',mixed.text);
   for(const id of [full[0],full[1],full[2],pick[0]])assert.equal(r[id].status,'validation_failure',id+': '+mixed.text);
   assert.equal(r[full[0]].validation.stage,'caller_reported');assert.equal(r[full[0]].validation.reportedBy,'caller');
   assert.deepEqual(r[full[0]].validation.claimed,{reason:'insufficient_evidence',preflightIssues:[{path:'fingerprint.evidence',code:'too_few'}]},'the claim is stored apart from the Worker issues');
   assert.deepEqual(r[full[0]].validation.issues,[]);
   assert.equal(r[full[1]].validation.reportedBy,'worker');
   assert.ok(r[full[2]].validation.issues.some(i=>i.path==='fingerprint'&&i.code==='required'),mixed.text);
   assert.equal(r[pick[0]].validation.stage,'assessment_schema',mixed.text);
   assert.equal(sql(copy,"SELECT COUNT(*) n FROM film_prediction_version WHERE run_id='"+runId+"'")[0].n,1);
   const retries=sql(copy,'SELECT film_id,attempts FROM film_prediction_retry ORDER BY film_id');
   assert.equal(retries.length,4,JSON.stringify(retries));assert.ok(retries.every(row=>row.attempts===1));

   // replay identity covers the claim
   assert.equal(by(await submit([{filmId:full[0],failure:CLAIM}]))[full[0]].replay,true,'the same claim replays');
   const other=by(await submit([{filmId:full[0],failure:{kind:'parse_error',reason:'json_unparseable'}}]))[full[0]];
   assert.deepEqual([other.status,other.refusal],['refused','idempotency_collision'],'another reason does not replay: '+JSON.stringify(other));
   assert.deepEqual(sql(copy,'SELECT film_id,attempts FROM film_prediction_retry ORDER BY film_id'),retries,'a replay takes no attempt');
  }finally{console.log=log;}
  // ADR 0122 decision 12: one payload-free step-timing line per batch step
  const steps=lines.filter(line=>line.includes('prediction_step_timing')).map(line=>JSON.parse(line));
  assert.ok(steps.some(s=>s.step==='batch_start')&&steps.some(s=>s.step==='batch_submit'),JSON.stringify(steps.map(s=>s.step)));
  assert.ok(!JSON.stringify(steps).includes('Mixed payoff'));
 }});
 console.log('film prediction submit contract: ok');
}
