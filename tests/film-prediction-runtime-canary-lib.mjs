// AIR-891: the way back after a film_id canary run that wrote no prediction: --unflip, then the legacy runner starts and completes normally. Offline, on a copy of the flipped world.
// The canary runs through the built Worker (MCP, film_id route); the legacy runner is the `flowWorld` one over the same database.
import assert from 'node:assert/strict';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

// `ending`: the canary is completed by the caller, or abandoned: its lease expires and the run record stays `running`
export async function unflipAfterCanary({file,db,profileHash,ending,unflip,bodies}){
 let canaryId=null;
 const record=()=>JSON.parse(sql(file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+canaryId+"'")[0].d);
 await runtimeEndToEnd({file,db,profileHash,scenario:async({file,tool})=>{
  readyFilms(file);
  const canary=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:1});
  assert.equal(canary.data.status,'running',canary.text);
  canaryId=canary.data.runId;
  if(ending==='completed')assert.equal((await tool('prediction_complete',{runId:canaryId,taskId:'task00'})).isError,false);
  else sql(file,"UPDATE prediction_lease SET expires_at=1, document_json=json_set(document_json,'$.expiresAt',1)");
 }});
 assert.equal(record().status==='running',ending!=='completed');
 assert.equal(sql(file,'SELECT new_commits n FROM prediction_serving WHERE id=1')[0].n,0,'the canary wrote no prediction');
 const back=await unflip();
 assert.equal(back.serving.keyScheme,'legacy',JSON.stringify(back));
 const legacy=await flowWorld({existing:file,films:12});
 for(const [key,text] of bodies)legacy.records.set(key,JSON.parse(text));                    // the R2 bodies of the legacy predictions
 const {start}=await legacy.reconcileAndStart({trigger:'manual'});
 assert.equal(start.data.status,'running',JSON.stringify(start.data).slice(0,300));
 assert.notEqual(start.data.runId,canaryId);
 assert.ok(start.data.films.length>0);
 const done=await legacy.api('complete',{runId:start.data.runId,reason:'external_termination'});
 assert.equal(done.status,200,JSON.stringify(done.data).slice(0,300));
 const latest=JSON.parse(sql(file,'SELECT document_json AS d FROM prediction_run WHERE latest=1')[0].d);
 assert.equal(latest.runId,start.data.runId);
 assert.ok(['complete','partial'].includes(latest.status),latest.status);
 console.log('legacy runner after --unflip ('+ending+' canary): ok');
}
