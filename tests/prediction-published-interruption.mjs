// AIR-630: a published generation, a nonempty derived index and one recovery intent, then the three start boundaries.
// Local sqlite only. The production task45 OOM is evidence, not something this file reproduces as a memory limit.
import assert from 'node:assert/strict';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PredictionRecoveryIntent from '../src/prediction-recovery-intent.js';
import * as PublishedEpg from '../src/published-epg.js';
import {flowWorld,onceOnWrite,seedStage,sql} from './prediction-d1-flow-lib.mjs';

const FILMS=12;
const P1='11111111-1111-4111-8111-111111111111';
const now=Date.now();

async function world(){
 const w=await flowWorld({films:FILMS,aux:'d1'});
 sql(w.file,"UPDATE published_epg_authority SET mode='d1', cutover='open' WHERE id=1");
 w.ctx.PublishedEpg=PublishedEpg;
 w.ctx.PredictionRecoveryIntent=PredictionRecoveryIntent;
 const films=sql(w.file,'SELECT film_id AS id FROM discovery_admission ORDER BY film_id');
 const programme={runId:P1,updatedAt:new Date(now).toISOString(),films:films.map((film,index)=>({id:film.id,title:film.id,shows:[{channelId:'c1',channel:'One',start:now+(index%2?48:0)*3600000,end:now+3600000}]}))};
 const watchlist={films:films.slice(0,4).map(film=>({id:film.id,title:film.id}))};
 const published=await PublishedEpg.publishGeneration(w.env,{programmeRunId:P1,phase:'published',expectedProgrammeRunId:null,programme,watchlist});
 assert.equal(published.replay,false);
 const hash='h1',sha='a'.repeat(64);
 const display=JSON.stringify({predictedRating:4,probability4Plus:.5,confidence:'medium',fingerprintHash:hash}).replaceAll("'","''");
 const features=JSON.stringify({fingerprintHash:hash,fingerprintSchemaVersion:1,plotMechanics:['investigation'],execution:{}}).replaceAll("'","''");
 sql(w.file,"INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_1',1,'p','"+hash+"',1,1,4,'pv/tmdb_1','"+sha+"','2026-11-01T00:00:00.000Z','"+display+"')");
 sql(w.file,"INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES ('tmdb_1','"+hash+"',1,1,'2026-11-01T00:00:00.000Z',NULL,'fp/tmdb_1','"+sha+"','"+features+"')");
 sql(w.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at,cancelled_at) VALUES ('pr_0123456789abcdef01234567','idem-air-630-slice','"+sha+"','"+"b".repeat(64)+"','prediction_only',1,'active','2026-11-01T00:00:00.000Z','2027-11-01T00:00:00.000Z',NULL)");
 sql(w.file,"INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,fingerprint_token,state,created_at,expires_at,closed_at) VALUES ('pr_0123456789abcdef01234567','tmdb_2','film:tmdb:2','2',NULL,'prediction_only','2026-11-01T00:00:00.000Z|h1|p',NULL,'active','2026-11-01T00:00:00.000Z','2027-11-01T00:00:00.000Z',NULL)");
 const index=await PredictionD1.derivedIndex(w.env);
 assert.ok(index.tmdb_1,'the derived index contains the seeded film');
 const overlay=await PredictionRecoveryIntent.readOverlay(w.env);
 assert.equal(overlay.size,1);
 assert.equal(overlay.modeOf('tmdb_2'),'prediction_only');
 return w;
}
const runs=w=>sql(w.file,'SELECT COUNT(*) AS n FROM prediction_run')[0].n;
const manifests=w=>sql(w.file,'SELECT COUNT(*) AS n FROM prediction_run_manifest')[0].n;
const start=w=>w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5,taskId:'task00',answer:'envelope',capacity:{remainingPercent:100}});

{
 const w=await world();
 const hit=onceOnWrite(w,/INSERT INTO prediction_run \(run_id/,()=>{throw new Error('lease_before_run');});
 const failed=await start(w);
 assert.ok(hit(),'the run insert was the fault point');
 assert.equal(failed.status,502,JSON.stringify(failed.data));
 assert.equal(failed.data.code,'start_storage_error');
 assert.equal(runs(w),0,'the run row did not commit');
 assert.equal(manifests(w),0);
 const again=await start(w);
 assert.equal(again.status,200,JSON.stringify(again.data));
 assert.equal(again.data.kind,'envelope');
 assert.equal(runs(w),1,'the same owner retries into one run');
 assert.equal(manifests(w),1);
}

{
 const w=await world();
 const hit=onceOnWrite(w,/INSERT INTO prediction_run_manifest\b/,()=>{throw new Error('before_ready');});
 const failed=await start(w);
 assert.ok(hit());
 assert.equal(failed.status,502);
 assert.equal(failed.data.code,'start_storage_error');
 assert.equal(manifests(w),0,'no manifest committed');
 assert.equal(runs(w),1,'the run row is already durable');
 const orphan=failed.data.runId;
 const again=await start(w);
 assert.equal(again.status,200,JSON.stringify(again.data));
 assert.equal(again.data.kind,'envelope');
 assert.notEqual(again.data.runId,orphan,'the released start does not reuse the run that never became ready');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_run_manifest WHERE run_id='"+orphan+"'")[0].n,0,'the orphan run gains no manifest on the retry');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM prediction_run_manifest WHERE run_id='"+again.data.runId+"'")[0].n,1);
}

{
 const w=await world();
 const first=await start(w);
 assert.equal(first.status,200,JSON.stringify(first.data));
 const generation=sql(w.file,'SELECT queue_generation AS q FROM prediction_domain_authority')[0].q;
 assert.equal((await w.api('complete',{runId:first.data.runId,reason:'external_termination',taskId:'task00'})).status,200);
 const second=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5,taskId:'task15',answer:'envelope',capacity:{remainingPercent:100}});
 assert.equal(second.status,200,JSON.stringify(second.data));
 assert.equal(sql(w.file,'SELECT queue_generation AS q FROM prediction_domain_authority')[0].q,generation,'a same-generation start does not write another queue generation');
 const line=w.logs.map(entry=>{try{return JSON.parse(entry);}catch{return null;}}).filter(entry=>entry?.step==='batch_start'&&entry.notes);
 assert.equal(line.at(-1).notes.refreshRounds,0);
}

{
 const w=await world();
 seedStage(w,[{filmId:'tmdb_3'}]);
 const revision=sql(w.file,'SELECT revision AS n FROM prediction_batch_stage_head')[0].n;
 const response=await start(w);
 assert.equal(response.status,200,JSON.stringify(response.data));
 const source=sql(w.file,"SELECT current_revision AS n FROM prediction_run_source_head WHERE run_id='"+response.data.runId+"'")[0];
 assert.equal(source.n,1,'the run source is revision 1');
 const left=sql(w.file,"SELECT COUNT(*) AS n FROM prediction_batch_stage WHERE film_id='tmdb_3'")[0].n;
 assert.ok(left<=1,'the held stage row is not duplicated');
 assert.ok(sql(w.file,'SELECT revision AS n FROM prediction_batch_stage_head')[0].n>=revision);
}

console.log('prediction published interruption passed');
