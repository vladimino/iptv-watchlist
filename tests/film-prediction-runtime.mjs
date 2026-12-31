// ADR 0245: the built Worker on a fenced and flipped film.id world, on the real schema. This file is the host of the runtime suite: it builds the world, checks the serving marker of
// migration 0109 and its consumers, and runs every `film-prediction-*-lib.mjs` entry point. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as MC from '../src/prediction-migration-control.js';
import {createServingCutover,readServing} from '../src/film-prediction-serving.js';
import {MARKER_SEAM,createPredictionWiring} from '../src/film-prediction-wiring.js';
import {requireAuxD1} from '../src/prediction-aux-d1.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {fingerprintFixture} from './prediction-p0/assessor.mjs';
import {contractFence,readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';
import {consumersAfterFlip} from './film-prediction-runtime-consumers-lib.mjs';
import {tasteProfilePreviewCounts} from './taste-profile-preview-lib.mjs';
import {setwiseStart} from './film-prediction-start-setwise-lib.mjs';
import {failedStart} from './film-prediction-start-failure-lib.mjs';
import {turnedAway} from './film-prediction-turned-away-lib.mjs';
import {formatStorm} from './film-prediction-storm-lib.mjs';
import {pendingDelivery} from './film-prediction-delivery-lib.mjs';
import {executorCase} from './film-prediction-executor-lib.mjs';
import {heldRecovery} from './film-prediction-held-recovery-lib.mjs';
import {taskOwnership} from './film-prediction-task-ownership-lib.mjs';
import {recoveryAtFilmId} from './film-prediction-recovery-lib.mjs';
import {submitContract} from './film-prediction-submit-contract-lib.mjs';
import {submitCost} from './film-prediction-submit-cost-lib.mjs';

const T='2026-12-15T10:00:00.000Z';
const PROFILE='a'.repeat(64);
// the profile the seeded predictions were made with: not the active one of the scenarios, so both Films need a new prediction and keep their fingerprint
const SEED_PROFILE='b'.repeat(64);
const TAKEN=['film_prediction_fingerprint','film_prediction_fingerprint_generation','film_prediction_version','film_prediction_basis','film_prediction_pointer'];

const copyOf=(file,name)=>{const to=file+'.'+name;fs.copyFileSync(file,to);return to;};
const run=(db,statements)=>db.batch(statements.map(([text,binds])=>db.prepare(text).bind(...binds)));

// ---- the marker of migration 0109: legacy, then fenced and flipped, over one row in each legacy table. ---------------------------------------------------------------------------------------
const file=migrated(),db=d1Standin(file);
sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
sql(file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
sql(file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
for(const n of [1,2])sql(file,`INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:${n}',1,'Film ${n}','${T}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${n}','tmdb','${n}',1,0)`);
sql(file,"INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_1',3,'"+PROFILE+"','f',1,2,3.5,'k','h','"+T+"','{}')");
sql(file,"INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES ('tmdb_1','f',1,1,'"+T+"',NULL,'k','h','{}')");
sql(file,"UPDATE prediction_migration_control SET journal_active=1, main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1), aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1), recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1");
assert.deepEqual(await readServing(db),{installed:true,keyScheme:'legacy',generation:0,newCommits:0});
assert.throws(()=>sql(file,"UPDATE prediction_serving SET key_scheme='film_id', generation=1"),/flip_requires_fence/);
await run(db,MC.fenceStatements(0));
sql(file,"UPDATE prediction_serving SET key_scheme='film_id', generation=1 WHERE id=1");
await run(db,MC.reopenStatements(1));
assert.deepEqual(await readServing(db),{installed:true,keyScheme:'film_id',generation:1,newCommits:0});
// new writers are admitted, every legacy queue / pointer / lineage / fingerprint write is refused
await db.batch([db.prepare(MC.writerGuardStatement(true)[0]).bind()]);
await requireAuxD1(db,{DB:db,PREDICTION_DB_REQUIRED:'on'});
for(const text of ['UPDATE prediction_pointer SET updated_at=updated_at','DELETE FROM prediction_pointer','DELETE FROM prediction_fingerprint',
 "INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (999,'x',1)","INSERT INTO prediction_lineage (film_id) VALUES ('x')"])
 assert.throws(()=>sql(file,text),/legacy_prediction_writes_closed/,text);
assert.equal((await readServing(db)).newCommits,0,'a refused legacy write is not a new commit');
const cutover=createServingCutover(db);
assert.deepEqual(await cutover.read(),{state:'open',keyScheme:'film_id',generation:1});
const guard=async generation=>{const g=cutover.guard(generation);return Object.values(await db.prepare(g.condition).bind(...g.binds).first())[0];};
assert.deepEqual([await guard(1),await guard(0)],[1,0]);
assert.deepEqual(await createPredictionWiring(MARKER_SEAM).route({DB:db}),{route:'film_id',token:'serving:1'});
// the way back is open while nothing was committed under film_id
{
 const back=copyOf(file,'reversible'),legacy=d1Standin(back);
 sql(back,"UPDATE prediction_serving SET key_scheme='legacy', generation=2 WHERE id=1");
 sql(back,'UPDATE prediction_pointer SET updated_at=updated_at');
 assert.deepEqual(await createServingCutover(legacy).read(),{state:'closed',keyScheme:'legacy',generation:2});
}

// ---- the current predictions of Films 1 and 2, written by the runner itself on a copy and carried into the world (the run records stay behind). ------------------------------------------------
const seed=copyOf(file,'seed');
await runtimeEndToEnd({file:seed,db:d1Standin(seed),profileHash:SEED_PROFILE,scenario:async({tool})=>{
 readyFilms(seed);
 const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',capacity:{remainingPercent:100}});
 assert.equal(start.data.status,'running',start.text);
 const {fingerprintHash:_hash,sourceBasis:_basis,...fingerprint}={...fingerprintFixture({label:'seed',supported:13}),fingerprintSchemaVersion:start.data.contract.fingerprintSchemaVersion,moodLabels:['мрачный','напряжённый']};
 const prediction={predictedRating:3.5,probability4Plus:.4,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
 const submitted=await tool('prediction_batch_submit',{runId:start.data.runId,epoch:start.data.lease.epoch,taskId:'task00',items:['film--1','film--2'].map(filmId=>({filmId,fingerprint,prediction}))});
 assert.equal(submitted.isError,false,submitted.text);
}});
for(const table of TAKEN)sql(file,`ATTACH '${seed}' AS seed;INSERT INTO ${table} SELECT * FROM seed.${table}`);
assert.equal(sql(file,"SELECT COUNT(*) n FROM film_prediction_pointer WHERE state='present'")[0].n,2);
// after the first new commit there is no way back
sql(file,'UPDATE film_prediction_pointer SET updated_at=updated_at');
assert.equal((await readServing(db)).newCommits,1);
assert.throws(()=>sql(file,"UPDATE prediction_serving SET key_scheme='legacy', generation=2"),/closed_after_new_commit/);
assert.equal((await readServing(db)).keyScheme,'film_id');

// ---- the runtime suite: every entry works on copies of the world; the end-to-end run and its consumers use the world itself, last. -----------------------------------------------------------
for(const entry of [setwiseStart,failedStart,turnedAway,formatStorm,pendingDelivery,executorCase,heldRecovery,taskOwnership,recoveryAtFilmId,contractFence,submitContract,submitCost]){
 await entry({file,profileHash:PROFILE});
 console.log('runtime entry done: '+entry.name);
}
const after=[];
await runtimeEndToEnd({file,db,profileHash:PROFILE,after:async context=>{
 for(const entry of [tasteProfilePreviewCounts,consumersAfterFlip]){await entry(context);after.push(entry.name);console.log('runtime entry done: '+entry.name);}
}});
assert.deepEqual(after,['tasteProfilePreviewCounts','consumersAfterFlip']);
console.log('film prediction runtime suite: ok');
