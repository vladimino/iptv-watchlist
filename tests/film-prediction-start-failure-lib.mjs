// A film_id batch start that fails releases its lease and gate, also when the cleanup itself fails for a while; the failure and a failed cleanup are one payload-free line each.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const overloaded=()=>{throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');};
const START={taskId:'task00',trigger:'scheduled',manifestSize:3};

export async function failedStart({file,profileHash}){
 let copies=0;
 const scenario=async(run,{args=START}={})=>{
  const copy=file+'.failure'+(++copies);fs.copyFileSync(file,copy);
  // `fault(text)` sees every statement of the world before it runs and may throw
  // `lostAnswer(statements)` runs after a batch is committed and may throw: the commit whose answer is lost
  let fault=null,lostAnswer=null;
  const db=d1Standin(copy,{onQuery:text=>fault?.(text),onBatch:statements=>{for(const statement of statements)fault?.(statement.text);}}),commit=db.batch;
  db.batch=async statements=>{const out=await commit(statements);lostAnswer?.(statements);return out;};
  await runtimeEndToEnd({file:copy,db,profileHash,scenario:async({tool})=>{
   readyFilms(copy);
   const lines=[],log=console.log;
   const lease=()=>{const row=sql(copy,"SELECT expires_at,document_json FROM prediction_lease WHERE name='runner'")[0];return row?{...JSON.parse(row.document_json),expiresAt:Number(row.expires_at)}:null;};
   const count=table=>sql(copy,'SELECT COUNT(*) n FROM '+table)[0].n;
   const attempt=async(inject,after=null)=>{fault=inject;lostAnswer=after;console.log=line=>lines.push(String(line));try{return await tool('prediction_batch_start',args);}finally{fault=lostAnswer=null;console.log=log;}};
   const events=name=>lines.filter(line=>line.includes('"event":"'+name+'"')).map(line=>JSON.parse(line));
   await run({attempt,lease,count,events,lines,copy});
  }});
 };
 const manifestWrite=text=>/^\s*INSERT[\s\S]*INTO prediction_run_manifest/i.test(text);
 const leaseWrite=text=>/prediction_lease/.test(text)&&!/^\s*SELECT/i.test(text);
 const releaseWrite=text=>leaseWrite(text)&&/"expiresAt":0/.test(text);
 const released=state=>assert.ok(state.lease().expiresAt<=Date.now(),JSON.stringify(state.lease()));
 const retryStarts=async state=>{const again=await state.attempt(null);assert.equal(again.data.status,'running',again.text);assert.equal(state.count('prediction_run_manifest'),1);};

 // the manifest write fails; the gate clear and the first release write fail too: the retries release, the next start runs
 await scenario(async state=>{
  let failed=false,releases=0;
  const out=await state.attempt(text=>{
   if(manifestWrite(text)){failed=true;overloaded();}
   if(failed&&leaseWrite(text)&&!releaseWrite(text))overloaded();
   if(failed&&releaseWrite(text)&&++releases===1)overloaded();
  });
  assert.equal(out.isError,true,out.text);
  released(state);assert.equal(state.count('prediction_run_manifest'),0);
const [start]=state.events('film_batch_start_failed');
  assert.deepEqual([start.stage,start.class],['runner_start','other']);
  assert.equal(start.code,out.data.code);
  assert.deepEqual(state.events('film_batch_cleanup_failed').map(line=>[line.stage,line.attempts]),[['gate_clear',4]]);
  assert.ok(!state.lines.some(line=>line.includes('queued for too long')),'no error message is logged');
  await retryStarts(state);
 });
 // the profile record step (before the gate) and the gate set
 for(const [stage,match] of [['profile_record',text=>/prediction_profile/i.test(text)&&!/^\s*SELECT/i.test(text)],['gate_set',text=>leaseWrite(text)&&/"submitGate"/.test(text)]]){
  await scenario(async state=>{
   let hit=0;
   const out=await state.attempt(text=>{if(match(text)&&!hit++)overloaded();});
   if(!hit)return assert.equal(stage,'profile_record','the gate set writes the lease');   // an already recorded profile writes nothing
   assert.equal(out.isError,true,out.text);released(state);
   assert.equal(state.events('film_batch_start_failed')[0].stage,stage);
   await retryStarts(state);
  });
 }
 // the claim conversion, with a Task label
 await scenario(async state=>{
  const out=await state.attempt(text=>{if(leaseWrite(text)&&/"phase":"run"/.test(text)&&!/"submitGate"/.test(text)&&!releaseWrite(text))overloaded();});
  assert.equal(out.isError,true,out.text);released(state);
  assert.equal(state.events('film_batch_start_failed')[0].stage,'claim_convert');
  await retryStarts(state);
 });
 // every release write fails: the original failure still answers, and the lost cleanup is logged
 await scenario(async state=>{
  const out=await state.attempt(text=>{if(manifestWrite(text))overloaded();if(releaseWrite(text))throw new Error('D1_ERROR: release refused');});
  assert.equal(out.isError,true,out.text);assert.doesNotMatch(out.text,/release refused/);
  assert.ok(state.events('film_batch_cleanup_failed').some(line=>line.stage==='lease_release'&&line.class==='d1_error'&&line.attempts===4));
  assert.ok(state.lease().expiresAt>Date.now(),'left to the TTL');
 });
 // a gate that cannot be cleared after a committed start does not turn it into an error
 await scenario(async state=>{
  const out=await state.attempt(text=>{if(leaseWrite(text)&&!/"submitGate"/.test(text)&&/"clientAckAt"|"phase":"run"/.test(text)&&state.count('prediction_run_manifest')===1)overloaded();});
  assert.equal(out.data.status,'running',out.text);
  assert.equal(state.events('film_batch_cleanup_failed')[0].stage,'gate_clear');
 });
 // the run record is committed but its answer is lost: a Task keeps the lease and its repeat joins the run; an unlabelled start releases, and the next start closes the run
 for(const args of [START,{trigger:'manual',manifestSize:3}]){
  await scenario(async state=>{
   let lost=0;
   const out=await state.attempt(null,statements=>{if(!lost&&statements.some(statement=>/INTO prediction_run\b(?!_)/.test(statement.text))){lost++;overloaded();}});
   assert.equal(lost,1);assert.equal(state.count('prediction_run'),1);
   assert.notEqual(out.data.status,'running',out.text);
   assert.equal(state.events('film_batch_start_failed')[0].stage,'runner_start');
   const runId=state.lease().runId;
   if(args.taskId){
    assert.ok(state.lease().expiresAt>Date.now());
    const again=await state.attempt(null);assert.equal(again.data.runId,runId,again.text);assert.equal(again.data.status,'running');assert.equal(state.count('prediction_run'),1);
   }else{
    released(state);
    const again=await state.attempt(null);assert.equal(again.data.status,'running',again.text);
    assert.equal(sql(state.copy,"SELECT json_extract(document_json,'$.status') status FROM prediction_run WHERE run_id='"+runId+"'")[0].status,'partial');
   }
  },{args});
 }
 console.log('film prediction failed start: ok');
}
