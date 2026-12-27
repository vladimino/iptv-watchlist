// The legacy stop after five consecutive format failures holds at film_id: worker contract failures count, caller claims with a reason do not,
// an issued prediction resets the streak; after the fifth nothing more of the run is taken and the run closes `partial` / `format_error_storm`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const EXTRA=[20,21,22,23,24,25,26];
export function moreFilms(file){
 readyFilms(file);
 for(const n of EXTRA)sql(file,`INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:${n}',1,'Film ${n}','2026-12-15T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${n}','tmdb','${n}',1,0);INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:${n}',1,2021,95,'Case ${n}.','["Drama"]','{}','2026-12-15T10:00:00.000Z')`);
}
const PREDICTION={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
const bad=filmId=>({filmId,prediction:{}});
const claim=filmId=>({filmId,failure:{kind:'parse_error',reason:'insufficient_evidence'}});

export async function formatStorm({file,profileHash}){
 const copy=file+'.storm';fs.copyFileSync(file,copy);
 await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async({tool})=>{
  moreFilms(copy);
  const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:10});
  assert.equal(start.data.status,'running',start.text);
  const own={runId:start.data.runId,taskId:'task00'},epoch=start.data.lease.epoch;
  // the Films that have no stored fingerprint: a prediction without one is a worker contract failure
  const fresh=start.data.films.map(film=>film.filmId).filter(id=>!['film--1','film--2'].includes(id));
  assert.ok(fresh.length>=8,start.text);
  const run=()=>JSON.parse(sql(copy,"SELECT document_json d FROM prediction_run WHERE run_id='"+own.runId+"'")[0].d);
  const submit=items=>tool('prediction_batch_submit',{...own,epoch,items});
  // caller claims with a reason are neutral
  const claims=await submit(fresh.slice(0,2).map(claim));
  assert.equal(claims.data.mustComplete,false,claims.text);assert.equal(run().formatFailureStreak||0,0);
  const four=await submit(fresh.slice(2,6).map(bad));
  assert.equal(four.data.mustComplete,false,four.text);assert.equal(run().formatFailureStreak,4);
  // the fifth stops the run: the rest of the same call is not taken
  const fifth=await submit([bad(fresh[6]),{filmId:'film--1',prediction:PREDICTION}]);
  assert.equal(fifth.data.mustComplete,true,fifth.text);assert.equal(fifth.data.stopReason,'format_error_storm');
  assert.deepEqual(fifth.data.results.find(r=>r.filmId==='film--1'),{filmId:'film--1',status:'blocked',reason:'format_error_storm'});
  assert.equal(run().systemicStopReason,'format_error_storm');
  const later=await submit([bad(fresh[7])]);
  assert.equal(later.data.results[0].status,'blocked',later.text);assert.equal(later.data.mustComplete,true);
  assert.equal(sql(copy,"SELECT COUNT(*) n FROM film_prediction_version WHERE run_id='"+own.runId+"'")[0].n,0);
  assert.equal(Object.keys(run().failures).length,7);
  const done=await tool('prediction_complete',own);
  assert.deepEqual([done.data.status,done.data.stopReason],['partial','format_error_storm'],done.text);
 }});
 // an issued prediction between failures resets the streak, in one call too
 const reset=file+'.storm-reset';fs.copyFileSync(file,reset);
 await runtimeEndToEnd({file:reset,db:d1Standin(reset),profileHash,scenario:async({tool})=>{
  moreFilms(reset);
  const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:10});
  const own={runId:start.data.runId,taskId:'task00'},fresh=start.data.films.map(film=>film.filmId).filter(id=>!['film--1','film--2'].includes(id));
  const out=await tool('prediction_batch_submit',{...own,epoch:start.data.lease.epoch,items:[...fresh.slice(0,4).map(bad),{filmId:'film--1',prediction:PREDICTION},...fresh.slice(4,7).map(bad)]});
  assert.equal(out.data.mustComplete,false,out.text);assert.equal(out.data.results.filter(r=>r.status==='validation_failure').length,7,out.text);
  assert.equal(JSON.parse(sql(reset,"SELECT document_json d FROM prediction_run WHERE run_id='"+own.runId+"'")[0].d).formatFailureStreak,3);
 }});
 // replayed failures of an earlier call are not counted again, whether the new Film is good or bad
 for(const [name,item,streak] of [['replay-good',()=>({filmId:'film--1',prediction:PREDICTION}),0],['replay-bad',fresh=>bad(fresh[3]),4]]){
  const copy=file+'.storm-'+name;fs.copyFileSync(file,copy);
  await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async({tool})=>{
   moreFilms(copy);
   const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:10});
   const own={runId:start.data.runId,taskId:'task00'},fresh=start.data.films.map(film=>film.filmId).filter(id=>!['film--1','film--2'].includes(id));
   const submit=items=>tool('prediction_batch_submit',{...own,epoch:start.data.lease.epoch,items});
   await submit(fresh.slice(0,3).map(bad));
   const out=await submit([...fresh.slice(0,3).map(bad),item(fresh)]);
   assert.equal(out.data.mustComplete,false,name+': '+out.text);
   const run=JSON.parse(sql(copy,"SELECT document_json d FROM prediction_run WHERE run_id='"+own.runId+"'")[0].d);
   assert.deepEqual([run.formatFailureStreak,run.systemicStopReason??null],[streak,null],name);
  }});
 }
 console.log('film prediction format storm: ok');
}
