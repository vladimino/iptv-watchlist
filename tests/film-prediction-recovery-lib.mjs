// ADR 0245 decision 10: the owner's recovery intent and its read-only assessment on the built Worker at film_id (fenced-and-flipped real schema). Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const prediction={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
const KEY='owner-key-00000001';

export async function recoveryAtFilmId({file,profileHash}){
 const copy=file+'.recovery';fs.copyFileSync(file,copy);
 const db=d1Standin(copy);
 await runtimeEndToEnd({file:copy,db,profileHash,scenario:async({tool,env,worker,jwt,site})=>{
  readyFilms(copy);
  const http=async(path,body,headers={})=>{
   const waiting=[],response=await worker.fetch(new Request(site+path,{method:body?'POST':'GET',headers:{'Cf-Access-Jwt-Assertion':jwt,...(body?{Origin:site,'Content-Type':'application/json','X-IPTV-Admin-Action':'prediction_recovery_intent'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})}),env,{waitUntil:p=>waiting.push(p)});
   const data=await response.json();await Promise.allSettled(waiting);
   return {status:response.status,data};
  };
  const intentApi=(action,body)=>http('/api/admin/prediction-recovery-intent/'+action,body);
  const preview=async(films,mode='prediction_only')=>{const r=await intentApi('preview?films='+films+'&mode='+mode);assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
  const byId=data=>Object.fromEntries(data.films.map(f=>[f.filmId,f]));
  const assess=async id=>{const r=await http('/api/admin/prediction-recovery?film='+id);assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
  const start=async taskId=>{const r=await tool('prediction_batch_start',{taskId,trigger:'scheduled',capacity:{remainingPercent:100}});assert.equal(r.isError,false,r.text);return r.data;};
  const score=async(taskId,run,filmIds)=>{
   const schema=(await tool('enrichment_schema',{})).data;
   const fingerprint={fingerprintSchemaVersion:run.contract.fingerprintSchemaVersion,plotMechanics:['heist','investigation'],execution:Object.fromEntries(Object.entries(schema.fingerprint?.execution??{}).map(([key,value])=>[key,Array.isArray(value)?(value.find(v=>String(v).includes('unknown'))??value[0]):value])),moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle'],risks:['Mixed payoff'],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:[]};
   const items=run.films.filter(f=>filmIds.includes(f.filmId)).map(f=>({filmId:f.filmId,prediction,...(f.plan==='prediction_only'?{}:{fingerprint})}));
   const out=await tool('prediction_batch_submit',{runId:run.runId,epoch:run.lease.epoch,taskId,items});
   assert.equal(out.isError,false,out.text);assert.deepEqual(out.data.results.map(r=>r.status).filter(s=>s!=='created'&&s!=='updated'),[],out.text);
   const done=await tool('prediction_complete',{runId:run.runId,taskId});assert.equal(done.isError,false,done.text);
  };
  const first=await start('task00');
  await score('task00',first,['film--1','film--2','film--9']);

  // Film 2 ran out of attempts (ADR 0152): the intent never resets the budget, and the assessment says so.
  sql(copy,"INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,updated_at) VALUES ('film:2',10,'2026-12-15T10:00:00.000Z','2026-12-15T09:00:00.000Z','parse_error','r','2026-12-15T09:00:00.000Z')");

  const seen=await preview('film--1,film--2,film--404,tmdb_9');
  const rows=byId(seen);
  assert.deepEqual([rows['film--1'].outcome,rows['film--1'].canonicalFilmId,rows['film--1'].plan],['eligible','film:1','prediction_only'],JSON.stringify(seen));
  assert.deepEqual([rows['film--2'].outcome,rows['film--2'].reason,rows['film--2'].retry.attempts],['blocked','retry_exhausted',10]);
  assert.deepEqual([rows['film--404'].outcome,rows['film--404'].reason],['blocked','identity_absent']);
  assert.deepEqual([rows.tmdb_9.outcome,rows.tmdb_9.canonicalFilmId],['eligible','film:9'],'a stored legacy spelling resolves to its Film');
  assert.deepEqual([seen.confirmable,seen.queue.status,seen.authority.prediction.mode],[true,'computed','d1']);
  assert.equal(byId(await preview('film--9,tmdb_9'))['tmdb_9'].reason,'duplicate_film');

  // the read-only assessment answers from the computed facts
  const exhausted=await assess('film--2');
  assert.deepEqual([exhausted.assessment.cause,exhausted.snapshot.queue.status,exhausted.assessment.nextExpected.kind],['retry_exhausted','computed','owner_investigation'],JSON.stringify(exhausted));
  const current=await assess('film--1');
  assert.equal(current.assessment.cause,'prediction_current',JSON.stringify(current));

  const body={films:['film--1','tmdb_9'],mode:'prediction_only',ttlHours:72,idempotencyKey:KEY};
  body.scopeHash=(await preview(body.films.join(','))).scopeHash;
  const confirmed=await intentApi('confirm',body);
  assert.equal(confirmed.status,201,JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.effect,'selected_by_batch_start');
  assert.deepEqual(sql(copy,'SELECT canonical_film_id,film_id,state FROM prediction_recovery_intent ORDER BY canonical_film_id'),[{canonical_film_id:'film:1',film_id:'film--1',state:'active'},{canonical_film_id:'film:9',film_id:'tmdb_9',state:'active'}]);
  assert.equal((await intentApi('confirm',body)).data.status,'replayed');
  assert.equal(byId(await preview('film--1'))['film--1'].reason,'active_intent');
  const cohort=async()=>(await intentApi('cohort?id='+confirmed.data.receipt.cohortId)).data.cohort.films.map(f=>f.status);
  assert.deepEqual(await cohort(),['pending','pending']);
  const denied=await assess('film--1');
  assert.deepEqual([denied.assessment.cause,denied.assessment.status],['queued_ready','wait'],JSON.stringify(denied));

  // the ordinary runner takes exactly the confirmed Films and its commit satisfies the intent
  const second=await start('task15');
  assert.deepEqual(second.films.map(f=>[f.filmId,f.plan]).sort(),[['film--1','prediction_only'],['film--9','prediction_only']],JSON.stringify(second));
  await score('task15',second,['film--1','film--9']);
  assert.deepEqual(await cohort(),['satisfied','satisfied']);
  assert.equal(byId(await preview('film--1'))['film--1'].outcome,'eligible','a satisfied intent is settled by the next confirmation');

  // fingerprint mode, a settle of the satisfied intent in the same batch, and cancel
  const again={films:['film--1'],mode:'fingerprint_and_prediction',ttlHours:72,idempotencyKey:'owner-key-00000002'};
  again.scopeHash=(await preview('film--1',again.mode)).scopeHash;
  const next=await intentApi('confirm',again);assert.equal(next.status,201,JSON.stringify(next.data));
  assert.deepEqual(sql(copy,"SELECT state FROM prediction_recovery_intent WHERE canonical_film_id='film:1' ORDER BY created_at").map(r=>r.state),['settled','active']);
  assert.equal((await intentApi('cancel',{cohortId:next.data.receipt.cohortId})).data.status,'cancelled');
  assert.equal(byId(await preview('film--1'))['film--1'].outcome,'eligible');
 }});
 console.log('film prediction recovery at film_id: ok');
}
