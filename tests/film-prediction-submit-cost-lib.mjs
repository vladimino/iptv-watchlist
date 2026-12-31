// AIR-1294: the D1 cost of prediction_batch_submit on the film.id route of the built Worker. Each committed Film owns two calls (its pre-read and its guarded commit batch); every other read of the call is shared by the
// group, so it costs no further round trip per Film. Offline, on a copy of the flipped world.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {moreFilms} from './film-prediction-storm-lib.mjs';
import {runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';
import {fingerprintFixture} from './prediction-p0/assessor.mjs';

const PREDICTION={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};

export async function submitCost({file,profileHash}){
 const copy=file+'.submit-cost';fs.copyFileSync(file,copy);
 const db=d1Standin(copy),calls=()=>db.calls.queries+db.calls.batches;
 await runtimeEndToEnd({file:copy,db,profileHash,scenario:async({tool})=>{
  moreFilms(copy);
  const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:10});
  assert.equal(start.data.status,'running',start.text);
  const {runId,lease:{epoch},films,contract}=start.data;
  const item=film=>{
   if(film.plan==='prediction_only')return {filmId:film.filmId,prediction:PREDICTION};
   const {fingerprintHash,sourceBasis,...fingerprint}=fingerprintFixture({label:'cost '+film.filmId,supported:13});
   return {filmId:film.filmId,fingerprint:{...fingerprint,fingerprintSchemaVersion:contract.fingerprintSchemaVersion,moodLabels:['мрачный','напряжённый']},prediction:PREDICTION};
  };
  // one Film that reuses its stored fingerprint in each group: the reuse proof is the longest read chain of one Film
  const reuse=films.filter(f=>f.plan==='prediction_only'),full=films.filter(f=>f.plan!=='prediction_only');
  assert.ok(reuse.length>=2&&full.length>=8,JSON.stringify(films.map(f=>[f.filmId,f.plan])));
  const small=[reuse[0],full[0]],large=[reuse[1],...full.slice(1,8)];
  const cost=async group=>{
   const before=calls(),out=await tool('prediction_batch_submit',{runId,epoch,taskId:'task00',items:group.map(item)});
   assert.deepEqual((out.data.results||[]).map(r=>[r.filmId,r.status]),group.map(f=>[f.filmId,'created']),out.text);
   return calls()-before;
  };
  const two=await cost(small),eight=await cost(large);
  console.log('submit D1 calls: '+small.length+' Films '+two+', '+large.length+' Films '+eight);
  assert.ok(eight-two<=2*(large.length-small.length),'only the two commit calls grow with the group: '+two+' -> '+eight);
 }});
}
