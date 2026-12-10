// AIR-886 (ADR 0245 node P6): offline proof of the DORMANT runner and submit contract (src/film-prediction-runner.js) on the REAL migration chain through a sqlite D1 stand-in whose batch is one transaction.
// The relational repository (P2), the lease, control-row and marker guards, the held stage, the persisted manifest and the Event outbox are the REAL existing modules; the selection planner (P5) and the canonical material-input
// reader (P3) are injected exactly as the runner receives them in production (their own tests prove them). No production, no R2, no network, no model, no clock but the injected one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Run from '../src/film-prediction-runner.js';
import * as Repo from '../src/film-prediction-repository.js';
import * as Sel from '../src/film-prediction-selection.js';
import * as Aux from '../src/prediction-aux-d1.js';
import {BASIS_VERSION} from '../src/prediction-model-input.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const H=label=>sha256Hex('p6:'+label);
const NOW=Date.parse('2026-12-10T10:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const PROFILE={hash:H('profile'),version:3};
const CONTEXT={now:NOW,profileHash:PROFILE.hash,profileVersion:PROFILE.version,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1};
const basisOf=label=>({basis_version:BASIS_VERSION,year_state:'present',year_digest:H(label+':year'),year_digest_source:'field_row',runtime_state:'present',runtime_digest:H(label+':runtime'),runtime_digest_source:'field_row',
 synopsis_state:'present',synopsis_digest:H(label+':synopsis'),synopsis_digest_source:'field_row',genres_state:'missing',genres_digest:null,genres_digest_source:null,original_title_state:'present',original_title:'Original '+label,
 credits_state:'present',credits_signature:'director:p1|actor:p2',credits_people_version:1});
const recordOf=(filmId,label=filmId)=>({filmId,state:'ready',stable:true,inputCoherent:true,modelInputDigest:H('input:'+label),basis:basisOf(label),modelMetadata:{id:filmId,title:'Title '+label}});

// ---- the template database: the migration chain runs once; every case copies it ---------------------------------------------------------------------------------------------------------------------------
const template=migrated();
sql(template,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
sql(template,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
sql(template,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
const oldTemplate=migrated();                                                                                                   // the default marker state: aux r2, domain r2
let copies=0;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p6-'));
const LEASE={runId:'run1',epoch:1,token:'tok'};
const leaseRow=(file,{runId='run1',epoch=1,token='tok',expires=99999999999999}={})=>sql(file,"DELETE FROM prediction_lease WHERE name='runner';INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',"+expires+",'"+JSON.stringify({runId,epoch,submitGate:{token}})+"')");
const TABLES=['film_prediction_fingerprint','film_prediction_fingerprint_generation','film_prediction_version','film_prediction_assessment','film_prediction_basis','film_prediction_pointer','film_prediction_lineage','film_prediction_retry','prediction_run','prediction_batch_stage','prediction_batch_stage_head','prediction_run_manifest','prediction_event_outbox'];
const snapshot=file=>JSON.stringify(TABLES.map(table=>[table,sql(file,'SELECT * FROM '+table+' ORDER BY 1,2,3')]));
const count=(file,table,where='1=1')=>sql(file,'SELECT COUNT(*) n FROM '+table+' WHERE '+where)[0].n;

function world({films=6,dbOptions={},planner=null,fingerprintModeOf,clock=null}={}){
 const file=path.join(dir,'w'+(copies++)+'.sqlite');
 fs.copyFileSync(template,file);
 sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+Array.from({length:films},(_,i)=>`('film:${i+1}',1,'Film ${i+1}','${iso(NOW)}')`).join(','));
 leaseRow(file);
 const db=d1Standin(file,dbOptions);
 let tick=0;
 const stamp=()=>iso(NOW+(tick++));
 const repository=Repo.createFilmPredictionRepository(db,{now:stamp});
 const inputs=new Map(Array.from({length:films},(_,i)=>[`film:${i+1}`,recordOf(`film:${i+1}`)]));
 const w={file,db,repository,inputs,time:NOW,selected:[],outcome:'filled',reads:0};
 w.readInputs=async ids=>{w.reads++;return new Map(ids.map(id=>[id,inputs.get(id)??{filmId:id,state:'unknown',reason:'read_failed'}]));};
 w.planner=planner||{select:async({size})=>({ids:w.selected.slice(0,size),outcome:w.outcome})};
 w.runner=Run.createFilmPredictionRunner({db,repository,planner:w.planner,readInputs:w.readInputs,now:()=>clock?clock():w.time,fingerprintModeOf});
 return w;
}
const fingerprintOf=(label,schema=1)=>({kind:'fixture',content:label,fingerprintSchemaVersion:schema});
const predictionOf=(rating=3.5)=>({predictedRating:rating,probability4Plus:0.45,confidence:'medium',matchSignals:['a'],mainRisk:'r',moodLabels:['m']});
const submitOf=(w,manifest,filmId,{rating=3.5,label=filmId,digest}={})=>({filmId,inputDigest:digest??manifest.films.find(f=>f.filmId===filmId)?.inputDigest??H('input:'+filmId),prediction:predictionOf(rating),fingerprint:fingerprintOf(label),assessment:{note:'ok'}});
async function started(w,{ids=['film:1','film:2'],runId='run1',size=10,lease=LEASE,previousRunId=null}={}){
 w.selected=ids;
 const out=await w.runner.start({runId,size,context:CONTEXT,profile:PROFILE,lease:{...lease,runId},previousRunId});
 assert.equal(out.ok,true,JSON.stringify(out));
 return out;
}
const refused=(out,why,detail)=>{assert.equal(out.ok,false,JSON.stringify(out));assert.equal(out.refusal,why,JSON.stringify(out));if(detail)assert.equal(out.detail,detail);};

// ---- 1. constants are the existing contracts, not new numbers ---------------------------------------------------------------------------------------------------------------------------------------------
assert.equal(Run.RETRY_BUDGET,Sel.RETRY_BUDGET,'ADR 0152 budget equals the planner');
assert.equal(Run.retryAtOf({failedAtMs:1000,attempts:1}),1000+3600000);
assert.equal(Run.retryAtOf({failedAtMs:1000,attempts:2}),1000+7200000);
assert.equal(Run.retryAtOf({failedAtMs:1000,attempts:9}),1000+6*3600000,'capped at six hours');
assert.equal(Run.retryAtOf({failedAtMs:1000,attempts:1,previousRetryAtMs:99999999}),99999999,'never earlier than the stored retry time');
assert.throws(()=>Run.createFilmPredictionRunner({db:{}}),/d1_binding_required/);

// ---- 2. start: dry run writes nothing; the manifest is pinned and deterministic ------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 w.selected=['film:1','film:2','film:3','film:4','film:5'];
 w.inputs.set('film:3',{filmId:'film:3',state:'unknown',reason:'read_failed'});
 sql(w.file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:9',1,'Survivor','"+iso(NOW)+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:4','film:9','"+iso(NOW)+"')");
 const before=snapshot(w.file);
 const out=await w.runner.start({runId:'run1',size:10,context:CONTEXT,dryRun:true});
 assert.equal(out.status,'dry_run');assert.equal(out.wrote,false);
 assert.equal(snapshot(w.file),before,'a dry run writes nothing');
 assert.deepEqual(out.manifest.selectedIds,['film:1','film:2','film:5']);
 assert.deepEqual(out.manifest.skipped.map(s=>[s.filmId,s.reason]),[['film:3','input_unavailable'],['film:4','stale_owner']],'not ready or retired: skipped without a retry attempt or a failure');
 const again=await w.runner.start({runId:'run1',size:10,context:CONTEXT,dryRun:true});
 assert.equal(again.manifest.manifestHash,out.manifest.manifestHash,'the pinned manifest hash is deterministic');
 for(const f of out.manifest.films){assert.equal(f.inputDigest,H('input:'+f.filmId));assert.deepEqual(f.expected,{state:'absent'});assert.equal(f.fingerprintMode,'generate');}
 // an unknown selection ending selects nothing and writes nothing
 w.outcome='unknown';
 const blocked=await w.runner.start({runId:'run1',size:10,context:CONTEXT,dryRun:true});
 refused(blocked,'selection_unknown');assert.equal(blocked.status,'blocked');
 assert.equal(snapshot(w.file),before);
 // an empty exhausted selection is idle, never a run
 w.outcome='exhausted';w.selected=[];
 const idle=await w.runner.start({runId:'run1',size:10,context:CONTEXT,profile:PROFILE,lease:LEASE});
 assert.equal(idle.status,'idle');assert.equal(idle.wrote,false);assert.equal(snapshot(w.file),before);
 // bad input
 refused(await w.runner.start({runId:'bad id',size:10,context:CONTEXT}),'invalid_input');
 refused(await w.runner.start({runId:'run1',size:0,context:CONTEXT}),'invalid_input');
 refused(await w.runner.start({runId:'run1',size:3,context:CONTEXT,lease:LEASE}),'invalid_input','profile');
}

// ---- 3. start writes the run and the pinned manifest once; a replay is the same manifest ---------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const out=await started(w);
 assert.equal(out.status,'started');assert.equal(out.replay,false);
 assert.equal(count(w.file,'prediction_run'),1);assert.equal(count(w.file,'prediction_run_manifest'),1);
 const stored=await Aux.readManifest(w.db,'run1');
 assert.equal(stored.manifestHash,out.manifest.manifestHash);
 assert.equal(stored.films.length,2);
 const run=await w.runner.readRun('run1');
 assert.equal(run.protocol,'batch_v2');assert.equal(run.keyScheme,'film_id');assert.equal(run.status,'running');assert.equal(run.manifestHash,out.manifest.manifestHash);
 const snap=snapshot(w.file);
 const replay=await started(w);
 assert.equal(replay.replay,true);assert.equal(replay.manifest.manifestHash,out.manifest.manifestHash);
 assert.equal(snapshot(w.file),snap,'a replayed start writes nothing');
 // a start that lost its lease writes nothing
 const lost=world();lost.selected=['film:1'];
 leaseRow(lost.file,{epoch:2});
 const before=snapshot(lost.file);
 refused(await lost.runner.start({runId:'run1',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE}),'lease_lost','epoch');
 assert.equal(snapshot(lost.file),before);
}

// ---- 4. submit: guarded atomic commits by film.id, exact generation binding, idempotent replay ------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1'),submitOf(w,manifest,'film:2',{rating:4})]});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(Object.values(out.results).map(r=>r.status),['created','created']);
 for(const id of ['film:1','film:2']){
  const current=(await w.repository.readCurrent([id]))[id];
  assert.equal(current.state,'present');
  assert.equal(current.versionId,out.results[id].versionId);
  const film=await w.repository.readFilm(id);
  assert.equal(film.version.payload.filmId,id);assert.equal(film.version.payload.runId,'run1');assert.equal(film.version.payload.tasteProfileHash,PROFILE.hash);
  assert.equal(film.version.payload.fingerprintHash,film.boundGeneration.row.fingerprint_hash,'the version names exactly the generation it was made from');
  assert.equal(film.currentGeneration.eventId,film.boundGeneration.eventId);
  assert.equal(film.basis.version.generated_with.basis_version,BASIS_VERSION);assert.equal(film.basis.version.generated_with.year_digest,H(id+':year'),'the pinned material basis is recorded as generated_with');
  assert.equal(film.assessment.note,'ok');
 }
 const run=await w.runner.readRun('run1');
 assert.deepEqual(Object.keys(run.results).sort(),['film:1','film:2']);assert.equal(run.retryHeal,undefined);
 // an exact repeat of the request is a run-level replay: nothing is written
 const snap=snapshot(w.file);
 const again=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1')]});
 assert.equal(again.ok,true);assert.equal(again.results['film:1'].status,'already_current');assert.equal(again.results['film:1'].replay,true);
 assert.equal(snapshot(w.file),snap);
 // a conflicting digest for a film the run already committed is refused, nothing written
 const conflict=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1',{digest:H('other')})]});
 assert.equal(conflict.results['film:1'].refusal,'idempotency_collision');assert.equal(conflict.results['film:1'].detail,'conflicting_digest');
 assert.equal(snapshot(w.file),snap);
 // a film outside the pinned manifest and a digest that differs from the pin are caller errors, never writes
 const stray=await w.runner.submit({runId:'run1',lease:LEASE,items:[{...submitOf(w,manifest,'film:1'),filmId:'film:5'},{...submitOf(w,manifest,'film:2'),inputDigest:H('moved')}]});
 assert.equal(stray.results['film:5'].refusal,'not_in_manifest');assert.equal(stray.results['film:2'].refusal,'idempotency_collision');
 assert.equal(snapshot(w.file),snap);
}

// ---- 5. lost response: the batch committed, the run record did not; the retry observes an exact replay ---------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const first=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1')]});
 const versionId=first.results['film:1'].versionId;
 // the crash window: the film commit is durable, the run record never saw the result
 const run=await w.runner.readRun('run1');delete run.results['film:1'];
 sql(w.file,"UPDATE prediction_run SET document_json='"+JSON.stringify(run).replace(/'/g,"''")+"' WHERE run_id='run1'");
 const snap=snapshot(w.file).replace(/"updated_at":"[^"]*"/g,'');
 const replay=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1')]});
 assert.equal(replay.ok,true,JSON.stringify(replay));
 assert.equal(replay.results['film:1'].status,'already_current');assert.equal(replay.results['film:1'].versionId,versionId);
 assert.equal(count(w.file,'film_prediction_version'),1,'no second version');assert.equal(count(w.file,'film_prediction_fingerprint_generation'),1,'no second generation occurrence');
 assert.equal(count(w.file,'film_prediction_lineage'),0);
 assert.deepEqual(Object.keys((await w.runner.readRun('run1')).results),['film:1'],'the result is recorded again');
}

// ---- 6. commit-time re-pin: a material change before the commit is stale_input, an unavailable input is deferred, neither writes nor consumes a retry attempt ---------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2','film:3']});
 w.inputs.set('film:1',{...recordOf('film:1'),modelInputDigest:H('input:changed')});                         // the batch input moved
 w.inputs.set('film:2',{...recordOf('film:2'),basis:basisOf('film:2:edited')});                               // same digest, the material basis moved
 w.inputs.set('film:3',{filmId:'film:3',state:'unknown',reason:'revision_moved'});                            // the canonical read is not stable
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:['film:1','film:2','film:3'].map(id=>submitOf(w,manifest,id))});
 assert.equal(out.ok,true);
 assert.deepEqual(['film:1','film:2','film:3'].map(id=>out.results[id].status),['stale_input','stale_input','input_unavailable']);
 assert.equal(count(w.file,'film_prediction_pointer'),0);assert.equal(count(w.file,'film_prediction_retry'),0,'a stale or unavailable input is not a failure and consumes no attempt');
 // the change AFTER the pin check but before the next cycle: the version records the PINNED basis, so the film is a refresh candidate by the indexed basis comparison
 const w2=world();
 const {manifest:m2}=await started(w2,{ids:['film:1']});
 const ok=await w2.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w2,m2,'film:1')]});
 assert.equal(ok.results['film:1'].status,'created');
 const film=await w2.repository.readFilm('film:1');
 assert.equal(film.basis.version.generated_with.year_digest,H('film:1:year'),'the basis is what the model saw, not what the Film became afterwards');
}

// ---- 7. isolation and the commit-time owner and pointer compare-and-set --------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2','film:3']});
 // a concurrent writer moves the pointer of film:1 and merges film:2 away after the pin
 const other=Repo.createFilmPredictionRepository(w.db,{now:()=>iso(NOW+5000)});
 const fp=Repo.fingerprintIdentityOf({kind:'fixture',content:'rival',fingerprintSchemaVersion:1});
 const payload={filmId:'film:1',predictedRating:2,probability4Plus:0.1,confidence:'low',tasteProfileVersion:3,tasteProfileHash:PROFILE.hash,fingerprintHash:fp.fingerprintHash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,runId:'run1',trigger:'manual',generatedAt:iso(NOW+1)};
 const rival=await other.commitVersion({filmId:'film:1',expected:{state:'absent'},version:{versionId:Repo.versionIdOf(payload),payloadJson:JSON.stringify(payload),predictedRating:2,probability4Plus:0.1,confidence:'low',profileVersion:3,profileHash:PROFILE.hash,predictionPromptVersion:1,runId:'run1',generatedAt:iso(NOW+1)},
  generation:{runId:'run1',inputDigest:'rival',discriminator:0,...fp,schemaVersion:1,promptVersion:1,produced:'generated',generatedAt:iso(NOW+1)},basis:basisOf('rival'),generationBasis:basisOf('rival'),fence:{control:{},lease:LEASE}});
 assert.equal(rival.ok,true,JSON.stringify(rival));
 sql(w.file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:9',1,'Survivor','"+iso(NOW)+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:2','film:9','"+iso(NOW)+"')");
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:['film:1','film:2','film:3'].map(id=>submitOf(w,manifest,id))});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.equal(out.results['film:1'].status,'pointer_moved','the pointer moved after the pin');
 assert.equal(out.results['film:2'].status,'stale_owner','the owner was redirected after the pin');
 assert.equal(out.results['film:3'].status,'created','a neighbour is unaffected (per-film isolation)');
 assert.equal((await w.repository.readCurrent(['film:1']))['film:1'].versionId,Repo.versionIdOf(payload),'the rival version stays current');
 assert.equal(count(w.file,'film_prediction_version','film_id=\'film:2\''),0);
}

// ---- 8. late submit: a lost lease, epoch, gate or run writes NOTHING ---------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const items=[submitOf(w,manifest,'film:1')];
 const snap=snapshot(w.file);
 leaseRow(w.file,{expires:1});refused(await w.runner.submit({runId:'run1',lease:LEASE,items}),'lease_lost','expired');
 leaseRow(w.file,{epoch:2});refused(await w.runner.submit({runId:'run1',lease:LEASE,items}),'lease_lost','epoch');
 leaseRow(w.file,{runId:'run2'});refused(await w.runner.submit({runId:'run1',lease:LEASE,items}),'lease_lost','other_run');
 leaseRow(w.file,{token:'moved'});refused(await w.runner.submit({runId:'run1',lease:LEASE,items}),'gate_lost');
 sql(w.file,"DELETE FROM prediction_lease WHERE name='runner'");refused(await w.runner.submit({runId:'run1',lease:LEASE,items}),'lease_lost','no_lease');
 assert.equal(snapshot(w.file),snap,'zero writes for every late submit');
 // the same for hold and complete
 refused(await w.runner.hold({runId:'run1',lease:LEASE,items}),'lease_lost');refused(await w.runner.complete({runId:'run1',lease:LEASE}),'lease_lost');
 assert.equal(snapshot(w.file),snap);
 // the lease is lost INSIDE the request (after the read check, before the commit batch): the in-batch compare-and-set refuses the commit
 const w2=world();
 const {manifest:m2}=await started(w2,{ids:['film:1','film:2']});
 const reader=w2.readInputs;
 w2.runner=Run.createFilmPredictionRunner({db:w2.db,repository:w2.repository,planner:w2.planner,now:()=>w2.time,readInputs:async ids=>{const out=await reader(ids);leaseRow(w2.file,{epoch:7});return out;}});
 const before=snapshot(w2.file);
 const out=await w2.runner.submit({runId:'run1',lease:LEASE,items:['film:1','film:2'].map(id=>submitOf(w2,m2,id))});
 refused(out,'lease_lost','lost_during_submit');
 assert.deepEqual(Object.values(out.results).map(r=>r.status===('refused')?r.refusal:r.status),['lease_lost','not_attempted']);
 assert.equal(count(w2.file,'film_prediction_version'),0);assert.equal(count(w2.file,'film_prediction_pointer'),0);
 assert.equal(JSON.stringify(sql(w2.file,'SELECT * FROM prediction_run')),JSON.stringify(JSON.parse(before).find(t=>t[0]==='prediction_run')[1]),'the run record is untouched');
 // a terminal run and a recovered run refuse a late submit
 const w3=world();
 const {manifest:m3}=await started(w3,{ids:['film:1']});
 assert.equal((await w3.runner.complete({runId:'run1',lease:LEASE,reason:'queue_empty'})).ok,true);
 const closed=snapshot(w3.file);
 refused(await w3.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w3,m3,'film:1')]}),'run_finished');
 assert.equal(snapshot(w3.file),closed);
}

// ---- 9. validation failure: durable on the run BEFORE the retry; the retry grows by the legacy rule; healing is idempotent ----------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const bad={...submitOf(w,manifest,'film:1'),prediction:{...predictionOf(),predictedRating:9}};
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:[bad,submitOf(w,manifest,'film:2')]});
 assert.equal(out.ok,true);assert.equal(out.results['film:1'].status,'validation_failure');assert.deepEqual(out.results['film:1'].reasons,['predictedRating']);
 assert.equal(out.results['film:2'].status,'created','a failing film does not stop its neighbour');
 const retry=sql(w.file,"SELECT * FROM film_prediction_retry WHERE film_id='film:1'")[0];
 assert.equal(retry.attempts,1);assert.equal(retry.kind,'validation_failure');assert.equal(retry.last_run_id,'run1');
 assert.equal(Date.parse(retry.retry_at)-Date.parse(retry.failed_at),3600000);
 const run=await w.runner.readRun('run1');
 assert.equal(run.retryHeal,undefined,'the mark is cleared once the retry is confirmed');assert.equal(run.failures['film:1'].kind,'validation_failure');
 assert.equal(count(w.file,'film_prediction_pointer'),1);
 // an unchanged repeat does not grow the budget (the run's record is written once)
 const again=await w.runner.submit({runId:'run1',lease:LEASE,items:[bad]});
 assert.equal(again.results['film:1'].status,'validation_failure');
 assert.equal(sql(w.file,"SELECT attempts FROM film_prediction_retry WHERE film_id='film:1'")[0].attempts,1,'last_run_id equals the run: written once');
 // a later run grows it: attempts 2, never earlier than the stored time
 leaseRow(w.file,{runId:'run2',token:'tok2'});
 w.time=NOW+7200000;
 w.selected=['film:1'];
 const next=await w.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:{runId:'run2',epoch:1,token:'tok2'},previousRunId:'run1'});
 assert.equal(next.ok,true,JSON.stringify(next));
 const bad2={...submitOf(w,next.manifest,'film:1'),prediction:{...predictionOf(),confidence:'certain'}};
 const second2=await w.runner.submit({runId:'run2',lease:{runId:'run2',epoch:1,token:'tok2'},items:[bad2]});
 assert.equal(second2.results['film:1'].status,'validation_failure');
 const grown=sql(w.file,"SELECT * FROM film_prediction_retry WHERE film_id='film:1'")[0];
 assert.equal(grown.attempts,2);assert.equal(grown.last_run_id,'run2');
 assert.equal(Date.parse(grown.retry_at)-Date.parse(grown.failed_at),7200000);
}

// ---- 10. retryHeal: a failed retry write keeps the run failure durable; complete refuses; the next start heals it first or starts nothing ---------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const failing=Repo.createFilmPredictionRepository(w.db,{now:()=>iso(NOW)});
 failing.saveRetry=async()=>({ok:false,refusal:'unavailable',detail:'injected'});
 w.runner=Run.createFilmPredictionRunner({db:w.db,repository:failing,planner:w.planner,readInputs:w.readInputs,now:()=>w.time});
 const bad={...submitOf(w,manifest,'film:1'),prediction:{...predictionOf(),predictedRating:0}};
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:[bad]});
 assert.equal(out.ok,true);assert.equal(out.retryHeal,'pending');
 const run=await w.runner.readRun('run1');
 assert.equal(run.retryHeal,'pending');assert.equal(run.failures['film:1'].kind,'validation_failure','the failure is durable on the run before the retry exists');
 assert.equal(count(w.file,'film_prediction_retry'),0);
 refused(await w.runner.complete({runId:'run1',lease:LEASE}),'retry_heal_pending');
 assert.equal(count(w.file,'prediction_event_outbox'),0,'no terminal Event while the retries are unconfirmed');
 // the next start (a working repository): the stranded retry is written first, the previous run is closed once
 leaseRow(w.file,{runId:'run2',token:'tok2'});
 w.runner=Run.createFilmPredictionRunner({db:w.db,repository:w.repository,planner:w.planner,readInputs:w.readInputs,now:()=>w.time});
 // a repository that still fails blocks the start: nothing selected, no run, no Event
 w.runner=Run.createFilmPredictionRunner({db:w.db,repository:failing,planner:w.planner,readInputs:w.readInputs,now:()=>w.time});
 w.selected=['film:2'];
 const snap=snapshot(w.file);
 const blocked=await w.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:{runId:'run2',epoch:1,token:'tok2'},previousRunId:'run1'});
 refused(blocked,'retry_heal_pending');assert.equal(blocked.pendingRunId,'run1');assert.equal(blocked.status,'blocked');
 assert.equal(snapshot(w.file),snap,'a blocked start writes nothing');
 w.runner=Run.createFilmPredictionRunner({db:w.db,repository:w.repository,planner:w.planner,readInputs:w.readInputs,now:()=>w.time});
 const next=await w.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:{runId:'run2',epoch:1,token:'tok2'},previousRunId:'run1'});
 assert.equal(next.ok,true,JSON.stringify(next));
 const retry=sql(w.file,"SELECT * FROM film_prediction_retry WHERE film_id='film:1'")[0];
 assert.equal(retry.attempts,1);assert.equal(retry.last_run_id,'run1');
 const prev=await w.runner.readRun('run1');
 assert.equal(prev.retryHeal,undefined);assert.equal(prev.status,'partial');assert.equal(prev.stopReason,'lease_lost_recovered');assert.equal(prev.recoveredByRunId,'run2');
 assert.equal(count(w.file,'prediction_event_outbox',"kind='stop' AND run_id='run1'"),1,'one terminal Event for the recovered run');
 // the original run's own late complete is refused (a successor recovered it)
 leaseRow(w.file);
 refused(await w.runner.complete({runId:'run1',lease:LEASE}),'run_recovered');
 // recovering again heals nothing twice
 const again=await w.runner.recoverPrevious({previousRunId:'run1',fence:{control:{},lease:{runId:'run2',epoch:1,token:'tok2'}},control:{},authority:await Aux.requireAuxD1(w.db,{DB:w.db}),lease:{runId:'run2',epoch:1,token:'tok2'}});
 assert.equal(again.ok,true);assert.equal(again.recovered,null);
 assert.equal(sql(w.file,"SELECT attempts FROM film_prediction_retry WHERE film_id='film:1'")[0].attempts,1);
}

// ---- 11. the held stage: digest-fenced, transferable, atomic with the commit ---------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2']});
 const held=await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1'),submitOf(w,manifest,'film:2'),{...submitOf(w,manifest,'film:3'),filmId:'film:3'}]});
 assert.equal(held.ok,true,JSON.stringify(held));
 assert.deepEqual(held.results.map(r=>r.status==='refused'?r.refusal:r.status),['held','held','not_in_manifest']);
 assert.equal(count(w.file,'prediction_batch_stage'),2);
 assert.equal(sql(w.file,'SELECT item_count n FROM prediction_batch_stage_head')[0].n,2);
 // a held validation failure is reported and never staged
 const invalid=await w.runner.hold({runId:'run1',lease:LEASE,items:[{...submitOf(w,manifest,'film:1'),prediction:{}}]});
 assert.equal(invalid.results[0].status,'validation_failure');assert.equal(count(w.file,'prediction_batch_stage'),2);
 // useHeld commits the staged rows and drains exactly those rows in the same batches
 const out=await w.runner.submit({runId:'run1',lease:LEASE,useHeld:true});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(['film:1','film:2'].map(id=>out.results[id].status),['created','created']);
 assert.equal(count(w.file,'prediction_batch_stage'),0);assert.equal(sql(w.file,'SELECT item_count n FROM prediction_batch_stage_head')[0].n,0,'the stage head is exact');
 // the held body replays: the same digest is the same version
 assert.equal(count(w.file,'film_prediction_version'),2);
}
{
 // the stage is atomic with the commit: a fault inside the commit batch leaves the staged row, the pointer and the retry state untouched
 const w=world({dbOptions:{rewrite:sql=>sql}});
 const {manifest}=await started(w,{ids:['film:1']});
 assert.equal((await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1')]})).ok,true);
 sql(w.file,"INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) VALUES ('film:1',2,NULL,'"+iso(NOW)+"','validation_failure','old',NULL,'"+iso(NOW)+"')");
 const before=snapshot(w.file);
 const faulty=d1Standin(w.file,{rewrite:text=>/^INSERT INTO film_prediction_basis/.test(text.trim())?text.replace('film_prediction_basis','no_such_table'):text});
 const repo=Repo.createFilmPredictionRepository(faulty,{now:()=>iso(NOW)});
 const runner=Run.createFilmPredictionRunner({db:faulty,repository:repo,planner:w.planner,readInputs:w.readInputs,now:()=>NOW});
 const out=await runner.submit({runId:'run1',lease:LEASE,useHeld:true});
 assert.equal(out.ok,true);assert.equal(out.results['film:1'].refusal,'unavailable');
 const after=JSON.parse(snapshot(w.file)),prior=JSON.parse(before);
 for(const table of ['film_prediction_version','film_prediction_pointer','film_prediction_fingerprint','film_prediction_fingerprint_generation','film_prediction_retry','prediction_batch_stage','prediction_batch_stage_head','film_prediction_basis'])
  assert.deepEqual(after.find(t=>t[0]===table),prior.find(t=>t[0]===table),table+' unchanged: the version, pointer, lineage, retry and stage settle in ONE batch or not at all');
}
{
 // transferable stage: a row held by a dead run is re-pinned at the next start; a valid one is kept, a stale one is dropped by its exact triple
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2']});
 assert.equal((await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1'),submitOf(w,manifest,'film:2')]})).ok,true);
 w.inputs.set('film:2',{...recordOf('film:2'),modelInputDigest:H('input:film:2:later')});                  // film:2's canonical input moved
 const lease2={runId:'run2',epoch:2,token:'tok2'};leaseRow(w.file,{runId:'run2',epoch:2,token:'tok2'});
 w.selected=['film:3'];
 const next=await w.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:lease2,previousRunId:'run1'});
 assert.equal(next.ok,true,JSON.stringify(next));
 assert.deepEqual(next.manifest.transferable,['film:1']);assert.deepEqual(next.manifest.droppedStage,[{filmId:'film:2',reason:'stale_input'}]);
 assert.deepEqual(sql(w.file,'SELECT film_id,held_by_run_id FROM prediction_batch_stage'),[{film_id:'film:1',held_by_run_id:'run1'}]);
 // run2 drains the transferable row: the version is issued by run2 (the leased run), under the pin that is still valid
 const out=await w.runner.submit({runId:'run2',lease:lease2,useHeld:true});
 assert.equal(out.ok,true,JSON.stringify(out));assert.equal(out.results['film:1'].status,'created');
 const film=await w.repository.readFilm('film:1');
 assert.equal(film.version.payload.runId,'run2');assert.equal(film.boundGeneration.row.run_id,'run2');
 assert.equal(count(w.file,'prediction_batch_stage'),0);
 // a drain whose pointer moved is dropped by its triple and never committed
}
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 assert.equal((await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1')]})).ok,true);
 w.inputs.set('film:1',{...recordOf('film:1'),modelInputDigest:H('input:moved-after-hold')});
 const out=await w.runner.submit({runId:'run1',lease:LEASE,useHeld:true});
 assert.equal(out.results['film:1'].status,'stale_input');assert.equal(count(w.file,'prediction_batch_stage'),0,'a stale held row is dropped by its exact triple');assert.equal(count(w.file,'film_prediction_version'),0);
 // a full stage is a typed refusal, nothing is truncated
 const big=world({films:12});
 const {manifest:bm}=await started(big,{ids:Array.from({length:12},(_,i)=>`film:${i+1}`),size:12});
 const items=Array.from({length:12},(_,i)=>submitOf(big,bm,`film:${i+1}`));
 const full=await big.runner.hold({runId:'run1',lease:LEASE,items});
 refused(full,'stage_full');assert.equal(count(big.file,'prediction_batch_stage'),0);
}

// ---- 12. reuse of an existing generation: the version binds to exactly that occurrence; an invalidated one refuses the commit ---------------------------------------------------------------------------------
{
 const w=world();
 const first=await started(w,{ids:['film:1']});
 const created=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w,first.manifest,'film:1')]});
 assert.equal(created.ok,true);
 const film=await w.repository.readFilm('film:1');
 const reuse={eventId:film.boundGeneration.eventId,hash:film.boundGeneration.row.fingerprint_hash,schema:film.boundGeneration.row.schema_version};
 leaseRow(w.file,{runId:'run2',token:'tok2'});
 const lease2={runId:'run2',epoch:1,token:'tok2'};
 const reusing=Run.createFilmPredictionRunner({db:w.db,repository:w.repository,planner:w.planner,readInputs:w.readInputs,now:()=>w.time,fingerprintModeOf:()=>({reuse})});
 w.selected=['film:1'];
 const start=await reusing.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:lease2,previousRunId:'run1'});
 assert.equal(start.manifest.films[0].fingerprintMode,'reuse');assert.deepEqual(start.manifest.films[0].expected.versionId,film.current.versionId);
 const item={filmId:'film:1',inputDigest:start.manifest.films[0].inputDigest,prediction:predictionOf(4.5)};
 const done=await reusing.submit({runId:'run2',lease:lease2,items:[item]});
 assert.equal(done.ok,true,JSON.stringify(done));assert.equal(done.results['film:1'].status,'created');
 const after=await w.repository.readFilm('film:1');
 assert.equal(after.boundGeneration.eventId,reuse.eventId,'bound to exactly the existing occurrence');assert.equal(count(w.file,'film_prediction_fingerprint_generation'),1,'no new occurrence is invented');
 assert.equal(after.lineage.rows.length,1,'the replaced version is lineage');
}

// ---- 13. complete: one terminal transition and one Event; a repeat writes nothing -----------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(w,manifest,'film:1'),submitOf(w,manifest,'film:2')]});
 const out=await w.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(out.ok,true,JSON.stringify(out));assert.equal(out.status,'complete');assert.equal(out.stopReason,'batch_complete');
 const rows=sql(w.file,"SELECT event_key,kind,state,event_json FROM prediction_event_outbox WHERE run_id='run1'");
 assert.equal(rows.length,1);assert.equal(rows[0].kind,'stop');assert.equal(rows[0].state,'pending');
 const event=JSON.parse(rows[0].event_json);
 assert.equal(event.added,2);assert.equal(event.failed,0);assert.equal(event.keyScheme,'film_id');assert.equal(event.stage,'complete');
 const snap=snapshot(w.file);
 const repeat=await w.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(repeat.ok,true);assert.equal(repeat.replay,true);assert.equal(repeat.wrote,false);assert.equal(snapshot(w.file),snap,'no second Event, no rewrite');
 // an incomplete selection ends partial with its reason
 const w2=world();
 await started(w2);
 const partial=await w2.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(partial.status,'partial');assert.equal(partial.stopReason,'selected_not_settled');
 refused(await w2.runner.complete({runId:'nope',lease:{...LEASE,runId:'nope'}}),'run_not_found');
}

// ---- 14. bounded work: the statements of a submit follow the request, never the catalog; the reads are batched ---------------------------------------------------------------------------------------------------
{
 const measure=async(films,catalog)=>{
  const w=world({films:catalog});
  const ids=Array.from({length:films},(_,i)=>`film:${i+1}`);
  const {manifest}=await started(w,{ids});
  const items=ids.map(id=>submitOf(w,manifest,id));
  const before=w.db.calls.queries+w.db.calls.batches;
  const reads=w.reads;
  const out=await w.runner.submit({runId:'run1',lease:LEASE,items});
  assert.equal(out.ok,true,JSON.stringify(out));
  assert.equal(w.reads-reads,1,'the canonical inputs of the whole request are one batched read');
  return w.db.calls.queries+w.db.calls.batches-before;
 };
 const a=await measure(2,10),b=await measure(6,10),c=await measure(6,300);
 assert.equal(c,b,'the cost of a submit does not grow with the catalog');
 const perFilm=(b-a)/4;
 assert.ok(Number.isInteger(perFilm)&&perFilm>0&&perFilm<=6,'a fixed number of round trips per film, measured '+perFilm);
}

// ---- 14b. no caller is reachable while the marker is old: the auxiliary state is not d1, so every entry refuses typed and writes nothing ------------------------------------------------------------------------------
{
 const old=path.join(dir,'old-marker.sqlite');
 fs.copyFileSync(oldTemplate,old);
 sql(old,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:1',1,'Film 1','"+iso(NOW)+"')");
 leaseRow(old);
 const db=d1Standin(old);
 const repository=Repo.createFilmPredictionRepository(db,{now:()=>iso(NOW)});
 const runner=Run.createFilmPredictionRunner({db,repository,planner:{select:async()=>({ids:['film:1'],outcome:'filled'})},readInputs:async ids=>new Map(ids.map(id=>[id,recordOf(id)])),now:()=>NOW});
 const before=snapshot(old);
 refused(await runner.start({runId:'run1',size:3,context:CONTEXT,profile:PROFILE,lease:LEASE}),'unavailable');
 refused(await runner.submit({runId:'run1',lease:LEASE,items:[]}),'run_not_found');
 refused(await runner.hold({runId:'run1',lease:LEASE,items:[{filmId:'film:1'}]}),'run_not_found');
 refused(await runner.complete({runId:'run1',lease:LEASE}),'run_not_found');
 assert.equal(snapshot(old),before,'nothing is written under an old marker');
}

// ---- 15. dormant: nothing imports it, it names no table of the new schema and no R2 or network -----------------------------------------------------------------------------------------------------------------
{
 const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):/\.(js|mjs)$/.test(e.name)?[path.join(d,e.name)]:[]);
 const importers=[...walk('src'),...walk('scripts')].filter(f=>f!==path.join('src','film-prediction-runner.js')&&fs.readFileSync(f,'utf8').includes('film-prediction-runner'));
 assert.deepEqual(importers.filter(f=>!/test-classification/.test(f)),[],'no Worker file, route, script or reader imports the runner');
 const source=fs.readFileSync('src/film-prediction-runner.js','utf8').replace(/\/\/.*$/gm,'');
 assert.equal(/film_prediction_|prediction_profile_chunk|prediction_profile_record/.test(source),false,'the runner reaches the new tables only through the repository');
 assert.equal(/\bfetch\(|\bR2\b|BUCKET|\.put\(/.test(source),false,'no R2 and no network');
 assert.equal(/film-prediction-selection|film-prediction-reconciler/.test(source),false,'the planner is injected, never imported');
 const wrangler=fs.existsSync('wrangler.toml')?fs.readFileSync('wrangler.toml','utf8'):'';
 assert.equal(/film-prediction-runner/.test(wrangler),false);
}
console.log('film-prediction-runner: ok');
