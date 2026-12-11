// AIR-886 (ADR 0245 node P6): offline proof of the DORMANT runner and submit contract (src/film-prediction-runner.js) on the REAL migration chain through a sqlite D1 stand-in whose batch is one transaction.
// The relational repository (P2), the run family writer with its lease/gate/commit guards, the held stage, the persisted manifest and the Event outbox are the REAL existing modules. The validation contracts are the
// LEGACY submit's own pure functions loaded from src/enrichment.js the way tests/fingerprint-evidence.mjs loads them, so parity is parity with the live validators. The planner (P5), the material-input reader (P3),
// the compatibility verdict and the film_id cutover marker (P11) are injected, as the runner receives them. No production, no R2, no network, no model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Run from '../src/film-prediction-runner.js';
import * as Repo from '../src/film-prediction-repository.js';
import * as Sel from '../src/film-prediction-selection.js';
import {BASIS_VERSION} from '../src/prediction-model-input.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

// ---- the legacy validation contracts, loaded as the legacy tests load them ----------------------------------------------------------------------------------------------------------------------------
const vmContext=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
for(const file of ['src/domain/film-person.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js'])
 vm.runInContext(fs.readFileSync(file,'utf8'),vmContext,{filename:file});
const plain=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
const legacy=name=>vm.runInContext(name,vmContext);
const contracts=Object.fromEntries(['fingerprintIssues','predictionIssues','assessmentIssues','pickPrediction','deriveFingerprintSource','callerFailureIssues','callerFailureClaim','assessPredictionConfidence'].map(name=>[name,(...args)=>plain(legacy(name)(...args))]));
const BATCH_RUNNER=plain(legacy('BATCH_RUNNER'));
const EXECUTION=plain(legacy('EXECUTION'));
const execution=Object.fromEntries(Object.entries(EXECUTION).map(([key,values])=>[key,values.includes('unknown')?'unknown':values[0]]));

const H=label=>sha256Hex('p6:'+label);
const NOW=Date.parse('2026-12-10T10:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const PROFILE={hash:H('profile'),version:3};
const CONTEXT={now:NOW,profileHash:PROFILE.hash,profileVersion:PROFILE.version,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1};
const basisOf=label=>({basis_version:BASIS_VERSION,year_state:'present',year_digest:H(label+':year'),year_digest_source:'field_row',runtime_state:'present',runtime_digest:H(label+':runtime'),runtime_digest_source:'field_row',
 synopsis_state:'present',synopsis_digest:H(label+':synopsis'),synopsis_digest_source:'field_row',genres_state:'missing',genres_digest:null,genres_digest_source:null,original_title_state:'present',original_title:'Original '+label,
 credits_state:'present',credits_signature:'director:p1|actor:p2',credits_people_version:1});
const recordOf=(filmId,label=filmId)=>({filmId,state:'ready',stable:true,inputCoherent:true,modelInputDigest:H('input:'+label),basis:basisOf(label),modelMetadata:{id:filmId,title:'Title '+label}});

const template=migrated();
sql(template,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
sql(template,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
sql(template,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
const oldTemplate=migrated();
let copies=0;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p6-'));
const LEASE={runId:'run1',epoch:1,token:'tok'};
const LEASE2={runId:'run2',epoch:2,token:'tok2'};
const leaseRow=(file,{runId='run1',epoch=1,token='tok',expires=99999999999999}={})=>sql(file,"DELETE FROM prediction_lease WHERE name='runner';INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',"+expires+",'"+JSON.stringify({runId,epoch,submitGate:{token}})+"')");
const TABLES=['film_prediction_fingerprint','film_prediction_fingerprint_generation','film_prediction_version','film_prediction_assessment','film_prediction_basis','film_prediction_pointer','film_prediction_lineage','film_prediction_retry','prediction_run','prediction_batch_stage','prediction_batch_stage_head','prediction_run_manifest','prediction_event_outbox'];
const snapshot=file=>JSON.stringify(TABLES.map(table=>[table,sql(file,'SELECT * FROM '+table+' ORDER BY 1,2,3')]));
const count=(file,table,where='1=1')=>sql(file,'SELECT COUNT(*) n FROM '+table+' WHERE '+where)[0].n;

function world({films=6,planner=null}={}){
 const file=path.join(dir,'w'+(copies++)+'.sqlite');
 fs.copyFileSync(template,file);
 sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+Array.from({length:films},(_,i)=>`('film:${i+1}',1,'Film ${i+1}','${iso(NOW)}')`).join(','));
 leaseRow(file);
 const db=d1Standin(file);
 let tick=0;
 const repository=Repo.createFilmPredictionRepository(db,{now:()=>iso(NOW+(tick++))});
 const inputs=new Map(Array.from({length:films},(_,i)=>[`film:${i+1}`,recordOf(`film:${i+1}`)]));
 const w={file,db,repository,inputs,time:NOW,selected:[],outcome:'filled',reads:0,ineligible:new Set(),cut:{state:'open',keyScheme:'film_id',generation:1},verdicts:new Map()};
 w.readInputs=async ids=>{w.reads++;return new Map(ids.map(id=>[id,inputs.get(id)??{filmId:id,state:'unknown',reason:'read_failed'}]));};
 w.planner=planner||{select:async({size})=>{const ids=w.selected.slice(0,size);return {ids,outcome:w.outcome,recovery:[],ordinary:ids,unfilled:Math.max(0,size-ids.length),unclassifiedTail:false};},
  inspect:async ids=>ids.map(filmId=>({filmId,eligible:!w.ineligible.has(filmId),modelInputReady:!w.ineligible.has(filmId),work:true}))};
 w.compat=async({filmId})=>w.verdicts.has(filmId)?w.verdicts.get(filmId):{verdict:'generate'};
 w.gateOpen=true;
 w.cutover={read:async()=>({...w.cut}),guard:generation=>({condition:'SELECT CASE WHEN ?=1 THEN 1 ELSE 0 END',binds:[w.gateOpen?1:0]})};
 w.build=(o={})=>Run.createFilmPredictionRunner({db:o.db??db,repository:o.repository??repository,planner:o.planner??w.planner,readInputs:o.readInputs??w.readInputs,contracts,compat:o.compat??w.compat,cutover:o.cutover??w.cutover,now:()=>w.time});
 w.runner=w.build();
 return w;
}
const fingerprintOf=label=>({fingerprintSchemaVersion:1,plotMechanics:['heist','investigation'],execution,moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle '+label],risks:['Mixed payoff'],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:['model_knowledge']});
const predictionOf=(rating=3.5)=>({predictedRating:rating,probability4Plus:0.45,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']});
const assessmentOf=basis=>({assessmentVersion:1,ratingBasis:'Rating basis '+basis,probability4PlusBasis:'Probability basis '+basis,tasteSignals:[],risks:[],uncertainties:[],research:{status:'not_attempted'},sources:[],conflicts:[],model:{status:'unavailable'}});
const submitOf=(manifest,filmId,{rating=3.5,label=filmId,assessment='ok'}={})=>({filmId,inputDigest:manifest.films.find(f=>f.filmId===filmId).inputDigest,prediction:predictionOf(rating),fingerprint:fingerprintOf(label),assessment:assessmentOf(assessment)});
async function started(w,{ids=['film:1','film:2'],runId='run1',size=10,lease=LEASE}={}){
 w.selected=ids;
 const out=await w.runner.start({runId,size,context:CONTEXT,profile:PROFILE,lease:{...lease,runId}});
 assert.equal(out.ok,true,JSON.stringify(out));
 return out;
}
const refused=(out,why)=>{assert.equal(out.ok,false,JSON.stringify(out));assert.equal(out.refusal,why,JSON.stringify(out));};
const runOf=async(w,id='run1')=>w.runner.readRun(id);
// the crash window of the settlement protocol: the Film commit is durable, the receipt had not yet replaced the intent
const loseReceipt=async(w,id='film:1')=>{
 const run=await runOf(w),r=run.results[id];
 run.pending={...(run.pending||{}),[id]:{itemDigest:r.itemDigest,inputDigest:r.inputDigest,versionId:r.versionId,kind:r.kind,generatedAt:r.generatedAt,replay:false}};
 delete run.results[id];
 sql(w.file,"UPDATE prediction_run SET document_json='"+JSON.stringify(run).replace(/'/g,"''")+"' WHERE run_id='run1'");
};

// ---- 1. constants are the existing contracts -------------------------------------------------------------------------------------------------------------------------------------------------------------
assert.equal(Run.RETRY_BUDGET,Sel.RETRY_BUDGET);
assert.equal(Run.SUBMIT_MAX_ITEMS,BATCH_RUNNER.submitMaxItems);
assert.equal(Run.SUBMIT_MAX_BYTES,BATCH_RUNNER.submitMaxBodyBytes);
assert.equal(Run.retryAtOf({failedAtMs:1000,attempts:1}),1000+3600000);
assert.equal(Run.retryAtOf({failedAtMs:1000,attempts:9}),1000+6*3600000);

// ---- 2. start: dry run writes nothing; the manifest pins the planner result -----------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 w.selected=['film:1','film:2','film:3'];
 w.inputs.set('film:3',{filmId:'film:3',state:'unknown',reason:'read_failed'});
 const before=snapshot(w.file);
 const out=await w.runner.start({runId:'run1',size:10,context:CONTEXT,profile:PROFILE,dryRun:true});
 assert.equal(out.ok,true,JSON.stringify(out));assert.equal(out.wrote,false);
 assert.equal(snapshot(w.file),before);
 assert.deepEqual(out.manifest.selectedIds,['film:1','film:2']);
 assert.equal(out.manifest.skipped[0].filmId,'film:3');
 const again=await w.runner.start({runId:'run1',size:10,context:CONTEXT,profile:PROFILE,dryRun:true});
 assert.equal(again.manifest.manifestHash,out.manifest.manifestHash,'deterministic');
 w.outcome='unknown';
 refused(await w.runner.start({runId:'run1',size:10,context:CONTEXT,profile:PROFILE,dryRun:true}),'selection_unknown');
 refused(await w.runner.start({runId:'bad id',size:10,context:CONTEXT,profile:PROFILE}),'invalid_input');
 refused(await w.runner.start({runId:'run1',size:3,context:CONTEXT,profile:{hash:H('x'),version:3},lease:LEASE}),'invalid_input');
}

// ---- 3. start writes the manifest and run once; the authority is required at the seam ------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const out=await started(w);
 assert.equal(count(w.file,'prediction_run'),1);assert.equal(count(w.file,'prediction_run_manifest'),1);
 const run=await runOf(w);
 assert.equal(run.status,'running');assert.equal(run.manifestHash,out.manifest.manifestHash);
 const snap=snapshot(w.file);
 const replay=await started(w);
 assert.equal(replay.replay,true);assert.equal(snapshot(w.file),snap,'a replayed start writes nothing');
 const g=world();g.selected=['film:1'];
 const frozen=snapshot(g.file);
 g.cut={state:'closed',keyScheme:'film_id',generation:1};
 refused(await g.runner.start({runId:'run1',size:3,context:CONTEXT,profile:PROFILE,lease:LEASE}),'authority_closed');
 g.cut={state:'open',keyScheme:'r2_key',generation:1};
 refused(await g.runner.start({runId:'run1',size:3,context:CONTEXT,profile:PROFILE,lease:LEASE}),'authority_closed');
 assert.equal(snapshot(g.file),frozen);
 g.cut={state:'open',keyScheme:'film_id',generation:1};
 const {manifest}=await started(g,{ids:['film:1']});
 const items=[submitOf(manifest,'film:1')];
 g.cut={state:'open',keyScheme:'film_id',generation:2};
 const pinned=snapshot(g.file);
 refused(await g.runner.submit({runId:'run1',lease:LEASE,items}),'authority_moved');
 refused(await g.runner.complete({runId:'run1',lease:LEASE}),'authority_moved');
 assert.equal(snapshot(g.file),pinned);
}

// ---- 4. submit: atomic commit by film.id; exact replay by the content digest; a changed body is a conflict ---------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1'),submitOf(manifest,'film:2',{rating:4})]});
 assert.equal(out.ok,true,JSON.stringify(out));
 for(const id of ['film:1','film:2']){
  assert.equal(out.results[id].status,'created');
  const cur=(await w.repository.readCurrent([id]))[id];
  assert.equal(cur.state,'present');assert.equal(cur.versionId,out.results[id].versionId);
 }
 const snap=snapshot(w.file);
 const again=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(again.results['film:1'].status,'already_current');assert.equal(again.wrote,false);assert.equal(snapshot(w.file),snap);
 for(const variant of [submitOf(manifest,'film:1',{rating:2}),submitOf(manifest,'film:1',{assessment:'changed'}),submitOf(manifest,'film:1',{label:'other'})]){
  const conflict=await w.runner.submit({runId:'run1',lease:LEASE,items:[variant]});
  assert.equal(conflict.results['film:1'].refusal,'idempotency_collision');
 }
 assert.equal(snapshot(w.file),snap);
 const stray=await w.runner.submit({runId:'run1',lease:LEASE,items:[{...submitOf(manifest,'film:1'),filmId:'film:5'}]});
 assert.equal(stray.results['film:5'].refusal,'not_in_manifest');
 const w2=world();const {manifest:m2}=await started(w2);
 const dup=await w2.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(m2,'film:1'),submitOf(m2,'film:1')]});
 assert.equal(dup.results['film:1'].refusal,'duplicate_in_request');assert.equal(count(w2.file,'film_prediction_version'),0);
}

// ---- 5. crash window: the film commit is durable, the receipt is not; the retry replays exactly ------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const first=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 await loseReceipt(w);
 w.time=NOW+5000;
 const replay=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(replay.results['film:1'].status,'already_current',JSON.stringify(replay));
 assert.equal(replay.results['film:1'].versionId,first.results['film:1'].versionId);
 assert.equal(count(w.file,'film_prediction_version'),1);
 await loseReceipt(w);
 const other=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1',{rating:2})]});
 assert.equal(other.results['film:1'].refusal,'idempotency_collision');
 assert.equal(count(w.file,'film_prediction_version'),1);
}

// ---- 6. commit-time re-pin: material change is stale_input, unavailable is deferred, not eligible is refused; none consume an attempt -------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2','film:3','film:4']});
 w.inputs.set('film:1',{...recordOf('film:1'),modelInputDigest:H('moved')});
 w.inputs.set('film:2',{...recordOf('film:2'),basis:basisOf('film:2:edited')});
 w.inputs.set('film:3',{filmId:'film:3',state:'unknown',reason:'revision_moved'});
 w.ineligible.add('film:4');
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:['film:1','film:2','film:3','film:4'].map(id=>submitOf(manifest,id))});
 const st=id=>out.results[id].status==='refused'?out.results[id].refusal:out.results[id].status;
 assert.deepEqual(['film:1','film:2','film:3','film:4'].map(st),['stale_input','stale_input','input_unavailable','not_eligible']);
 assert.equal(count(w.file,'film_prediction_pointer'),0);assert.equal(count(w.file,'film_prediction_retry'),0);
}

// ---- 7. late submit: lease/gate loss writes nothing, also inside the request; a closed run refuses the commit in the batch -------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const items=[submitOf(manifest,'film:1')];
 const snap=snapshot(w.file);
 leaseRow(w.file,{expires:1});refused(await w.runner.submit({runId:'run1',lease:LEASE,items}),'lease_lost');
 leaseRow(w.file,{epoch:2});refused(await w.runner.submit({runId:'run1',lease:LEASE,items}),'lease_lost');
 leaseRow(w.file,{token:'moved'});refused(await w.runner.submit({runId:'run1',lease:LEASE,items}),'gate_lost');
 assert.equal(snapshot(w.file),snap);
 leaseRow(w.file);
 const w2=world();
 const {manifest:m2}=await started(w2,{ids:['film:1','film:2']});
 const reader=w2.readInputs;
 w2.runner=w2.build({readInputs:async ids=>{const out=await reader(ids);leaseRow(w2.file,{epoch:7});return out;}});
 const out=await w2.runner.submit({runId:'run1',lease:LEASE,items:['film:1','film:2'].map(id=>submitOf(m2,id))});
 assert.equal(out.ok,false);assert.ok(['lease_lost','gate_lost'].includes(out.refusal));assert.equal(out.wrote,false);
 assert.equal(count(w2.file,'film_prediction_version'),0);
 // a complete that raced the submit: the run is no longer running at the commit batch
 const w3=world();
 const {manifest:m3}=await started(w3,{ids:['film:1']});
 const r3=w3.readInputs;
 w3.runner=w3.build({readInputs:async ids=>{const out=await r3(ids);const run=await runOf(w3);sql(w3.file,"UPDATE prediction_run SET document_json='"+JSON.stringify({...run,status:'complete'}).replace(/'/g,"''")+"' WHERE run_id='run1'");return out;}});
 const raced=await w3.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(m3,'film:1')]});
 assert.equal(raced.ok,false);assert.equal(raced.refusal,'run_finished');
 assert.equal(count(w3.file,'film_prediction_version'),0);assert.equal(count(w3.file,'film_prediction_pointer'),0);
}

// ---- 8. validation failure: legacy vocabulary, retry written, exact replay, changed failure is a conflict -----------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const bad={...submitOf(manifest,'film:1'),prediction:{...predictionOf(),predictedRating:9}};
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:[bad,submitOf(manifest,'film:2')]});
 assert.equal(out.results['film:1'].status,'validation_failure');
 assert.deepEqual(out.results['film:1'].validation.issues,contracts.predictionIssues(bad.prediction));
 assert.equal(out.results['film:2'].status,'created');
 const retry=sql(w.file,"SELECT * FROM film_prediction_retry WHERE film_id='film:1'")[0];
 assert.equal(retry.attempts,1);assert.equal(retry.kind,'parse_error');
 const run=await runOf(w);
 assert.equal(run.retryHeal,undefined);assert.equal(run.failures['film:1'].healed,true);
 const snap=snapshot(w.file);
 const again=await w.runner.submit({runId:'run1',lease:LEASE,items:[bad]});
 assert.equal(again.results['film:1'].status,'validation_failure');assert.equal(snapshot(w.file),snap,'exact replay writes nothing');
 const changed=await w.runner.submit({runId:'run1',lease:LEASE,items:[{...bad,prediction:{...predictionOf(),confidence:'certain'}}]});
 assert.equal(changed.results['film:1'].refusal,'idempotency_collision');
 const retrySuccess=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(retrySuccess.results['film:1'].refusal,'idempotency_collision');
 assert.equal(snapshot(w.file),snap);
}

// ---- 9. retryHeal: A pending, B success keeps the mark; complete heals all; next start recovers the predecessor under its own lease -----------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2']});
 const only=id=>({...w.repository,saveRetry:async a=>a.filmId===id?w.repository.saveRetry(a):{ok:false,refusal:'unavailable',detail:'injected'}});
 w.runner=w.build({repository:only('film:2')});
 const badOf=id=>({...submitOf(manifest,id),prediction:{...predictionOf(),predictedRating:9}});
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:[badOf('film:1'),badOf('film:2')]});
 assert.equal(out.retryHeal,'pending');
 const run=await runOf(w);
 assert.equal(run.retryHeal,'pending');assert.equal(run.failures['film:1'].healed,false);assert.equal(run.failures['film:2'].healed,true);
 refused(await w.runner.complete({runId:'run1',lease:LEASE}),'retry_heal_pending');
 assert.equal(count(w.file,'prediction_event_outbox'),0);
 w.runner=w.build();
 const done=await w.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(done.ok,true,JSON.stringify(done));
 assert.deepEqual(sql(w.file,'SELECT film_id,attempts FROM film_prediction_retry ORDER BY film_id'),[{film_id:'film:1',attempts:1},{film_id:'film:2',attempts:1}]);
}
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 w.runner=w.build({repository:{...w.repository,saveRetry:async()=>({ok:false,refusal:'unavailable',detail:'injected'})}});
 await w.runner.submit({runId:'run1',lease:LEASE,items:[{...submitOf(manifest,'film:1'),prediction:{...predictionOf(),predictedRating:9}}]});
 leaseRow(w.file,{runId:'run2',epoch:2,token:'tok2'});
 w.selected=['film:2'];
 const blocked=await w.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE2});
 refused(blocked,'retry_heal_pending');
 assert.equal(count(w.file,'prediction_run',"run_id='run2'"),0);
 w.runner=w.build();
 const next=await w.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE2});
 assert.equal(next.ok,true,JSON.stringify(next));
 const prev=await runOf(w,'run1');
 assert.equal(prev.status,'partial');assert.equal(prev.recoveredByRunId,'run2');assert.equal(prev.retryHeal,undefined);
 assert.equal(count(w.file,'prediction_event_outbox',"run_id='run1'"),1);
 assert.equal(sql(w.file,"SELECT run_id FROM prediction_run WHERE latest=1")[0].run_id,'run2');
 // a lease that moves before the recovery close closes nothing
 const f=world();
 const {manifest:fm}=await started(f,{ids:['film:1']});void fm;
 leaseRow(f.file,{runId:'run2',epoch:2,token:'other'});
 f.selected=['film:2'];
 const lost=await f.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE2});
 assert.equal(lost.ok,false);assert.equal((await runOf(f,'run1')).recoveredByRunId,undefined);assert.equal(count(f.file,'prediction_run',"run_id='run2'"),0);
}

// ---- 10. the held stage: digest-fenced; atomic with the commit; transfer only when pinned -----------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 const held=await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1'),submitOf(manifest,'film:2')]});
 assert.equal(held.ok,true,JSON.stringify(held));
 assert.equal(count(w.file,'prediction_batch_stage'),2);
 const rival=await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1',{rating:2})]});
 assert.equal(rival.results[0].refusal,'idempotency_collision');
 assert.equal(JSON.parse(sql(w.file,"SELECT item_json j FROM prediction_batch_stage WHERE film_id='film:1'")[0].j).body.prediction.predictedRating,3.5);
 const out=await w.runner.submit({runId:'run1',lease:LEASE,useHeld:true});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.equal(out.results['film:1'].status,'created');assert.equal(count(w.file,'prediction_batch_stage'),0);
}
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2']});
 await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1'),submitOf(manifest,'film:2')]});
 w.inputs.set('film:2',{...recordOf('film:2'),modelInputDigest:H('input:film:2:later')});
 leaseRow(w.file,{runId:'run2',epoch:2,token:'tok2'});
 w.selected=['film:1','film:3'];
 const next=await w.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE2});
 assert.equal(next.ok,true,JSON.stringify(next));
 assert.deepEqual(next.manifest.transferable,['film:1']);
 const changed={...CONTEXT,profileHash:H('profile2'),profileVersion:4};
 void changed;
 const out=await w.runner.submit({runId:'run2',lease:LEASE2,useHeld:true});
 assert.equal(out.ok,true,JSON.stringify(out));assert.equal(out.results['film:1'].status,'created');
}

// ---- 11. reuse: proven against the stored generation; unknown/invalid never regenerates ---------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const first=await started(w,{ids:['film:1']});
 await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(first.manifest,'film:1')]});
 await w.runner.complete({runId:'run1',lease:LEASE});
 const film=await w.repository.readFilm('film:1');
 const reuse={verdict:'reuse',eventId:film.boundGeneration.eventId,hash:film.boundGeneration.row.fingerprint_hash,schema:film.boundGeneration.row.schema_version};
 leaseRow(w.file,{runId:'run2',epoch:2,token:'tok2'});
 w.selected=['film:1'];
 const reasons={};
 for(const [label,verdict] of [['unknown',{verdict:'unknown'}],['none',undefined],['wrong_hash',{...reuse,hash:H('x')}],['malformed',{verdict:'reuse'}],['generate',{verdict:'generate'}],['good',reuse]]){
  w.verdicts.set('film:1',verdict);
  const dry=await w.runner.start({runId:'dry',size:5,context:CONTEXT,profile:PROFILE,dryRun:true});
  reasons[label]=dry.manifest.skipped.map(s=>s.reason).join()||dry.manifest.films[0].fingerprintMode;
 }
 assert.deepEqual(reasons,{unknown:'compat_unknown',none:'compat_unknown',wrong_hash:'reuse_invalid',malformed:'reuse_invalid',generate:'generate',good:'reuse'});
 w.verdicts.set('film:1',reuse);
 const start=await w.runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE2});
 assert.equal(start.ok,true,JSON.stringify(start));
 const item={filmId:'film:1',inputDigest:start.manifest.films[0].inputDigest,prediction:predictionOf(4.5)};
 const done=await w.runner.submit({runId:'run2',lease:LEASE2,items:[item]});
 assert.equal(done.results['film:1'].status,'created',JSON.stringify(done));
 const after=await w.repository.readFilm('film:1');
 assert.equal(after.boundGeneration.eventId,reuse.eventId);assert.equal(count(w.file,'film_prediction_fingerprint_generation'),1);
}

// ---- 12. complete: one terminal transition and one Event; a repeat writes nothing; Event counters come from receipts ---------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w);
 await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1'),submitOf(manifest,'film:2')]});
 const out=await w.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(out.ok,true,JSON.stringify(out));assert.equal(out.status,'complete');
 const rows=sql(w.file,"SELECT event_json FROM prediction_event_outbox WHERE run_id='run1'");
 assert.equal(rows.length,1);
 const event=JSON.parse(rows[0].event_json);
 assert.equal(event.added,2);assert.equal(event.updated,0);assert.equal(event.failed,0);
 const snap=snapshot(w.file);
 const repeat=await w.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(repeat.ok,true);assert.equal(repeat.wrote,false);assert.equal(snapshot(w.file),snap);
 const w3=world();await started(w3);
 sql(w3.file,"UPDATE prediction_run SET document_json=json_set(document_json,'$.recoveredByRunId','run9') WHERE run_id='run1'");
 refused(await w3.runner.complete({runId:'run1',lease:LEASE}),'run_recovered');
}

// ---- 13. the REAL P5 planner composes ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w0=world({films:12});
 const providers={admission:{sql:"SELECT id AS film_id, 0 AS discovered_ms, 1 AS eligible, 1 AS model_input_ready, 0 AS input_available_ms FROM film",binds:[]}};
 const real=Sel.createSelectionPlanner(w0.db,{providers,verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'stale',migration:false}])),now:()=>NOW});
 const w=world({films:12,planner:real});
 const out=await w.runner.start({runId:'run1',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.equal(out.manifest.selectedIds.length,5);
}

// ---- 12b. review round 2: the Film commit / receipt / terminal window, reconcile, count guard, hold and marker guards -------------------------------------------------------------------------------------------
{
 // a lost receipt is rebuilt from the durable version before the terminal Event, with the pinned settlement kind
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2']});
 await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 await loseReceipt(w);
 const done=await w.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(done.ok,true,JSON.stringify(done));
 const run=await runOf(w);
 assert.equal(run.results['film:1'].kind,'created');assert.equal(run.results['film:1'].reconciled,true);
 const event=JSON.parse(sql(w.file,"SELECT event_json FROM prediction_event_outbox WHERE run_id='run1'")[0].event_json);
 assert.equal(event.added,1,'the terminal Event counts the committed Film even though its receipt was lost');
 // the lost-receipt replay settles with the durable kind, never an understated already_current
 const w2=world();
 const {manifest:m2}=await started(w2,{ids:['film:1']});
 await w2.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(m2,'film:1')]});
 await loseReceipt(w2);
 await w2.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(m2,'film:1')]});
 assert.equal((await runOf(w2)).results['film:1'].kind,'created');
 // real interleaving 1: a complete lands between the durable intent and the Film commit: the intent has no version and is dropped, the close succeeds, the late commit is refused by the run-open guard
 const w3=world();
 const {manifest:m3}=await started(w3,{ids:['film:1','film:2']});
 await w3.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(m3,'film:1')]});
 let closedMid=null;
 const pausing=w3.build({repository:{...w3.repository,commitVersion:async args=>{closedMid=await w3.build().complete({runId:'run1',lease:LEASE});return w3.repository.commitVersion(args);}}});
 const late=await pausing.submit({runId:'run1',lease:LEASE,items:[submitOf(m3,'film:2')]});
 assert.equal(closedMid.ok,true,JSON.stringify(closedMid));
 assert.equal(count(w3.file,'film_prediction_version',"film_id='film:2'"),0,'a commit after the close is refused in its own batch');
 assert.equal(late.results['film:2'].refusal,'run_finished');
 const ev3=JSON.parse(sql(w3.file,"SELECT event_json FROM prediction_event_outbox WHERE run_id='run1'")[0].event_json);
 assert.equal(ev3.added,1);assert.equal(count(w3.file,'prediction_event_outbox',"run_id='run1'"),1);
 // real interleaving 2: the Film commit is durable and a complete lands BEFORE the receipt: the intent is verified against the manifest and the version row, promoted to its exact receipt and counted once
 const w4=world();
 const {manifest:m4}=await started(w4,{ids:['film:1','film:2']});
 await w4.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(m4,'film:1')]});
 let closedAfter=null;
 const crashy=w4.build({repository:{...w4.repository,commitVersion:async args=>{const out=await w4.repository.commitVersion(args);closedAfter=await w4.build().complete({runId:'run1',lease:LEASE});return out;}}});
 const raced=await crashy.submit({runId:'run1',lease:LEASE,items:[submitOf(m4,'film:2')]});
 assert.equal(closedAfter.ok,true,JSON.stringify(closedAfter));
 assert.equal(raced.results['film:2'].status,'created');
 const ev4=JSON.parse(sql(w4.file,"SELECT event_json FROM prediction_event_outbox WHERE run_id='run1'")[0].event_json);
 assert.equal(ev4.added,2,'both committed Films are in the single terminal Event');
 const stored4=(await runOf(w4)).results['film:2'];
 assert.equal(stored4.reconciled,true);assert.ok(/^[0-9a-f]{64}$/.test(stored4.itemDigest),'the exact submitted identity is recovered from the durable intent');
 // an exact terminal replay of the submitted item is accepted read-only; changed content is refused
 const snap4=snapshot(w4.file);
 const replay4=await w4.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(m4,'film:2')]});
 assert.equal(replay4.ok,true,JSON.stringify(replay4));assert.equal(replay4.results['film:2'].status,'already_current');assert.equal(replay4.wrote,false);assert.equal(snapshot(w4.file),snap4);
 const changed4=await w4.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(m4,'film:2',{rating:2})]});
 assert.equal(changed4.results['film:2'].refusal,'idempotency_collision');
 // a version that merely carries the run id, with no recorded intent, is never accepted by reconcile
 const w5=world();
 const {manifest:m5}=await started(w5,{ids:['film:1']});
 const fp=Repo.fingerprintIdentityOf({kind:'fixture',content:'synthetic',fingerprintSchemaVersion:1});
 const payload={filmId:'film:1',predictedRating:3,probability4Plus:0.3,confidence:'low',tasteProfileVersion:3,tasteProfileHash:PROFILE.hash,fingerprintHash:fp.fingerprintHash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,runId:'run1',trigger:'manual',generatedAt:iso(NOW+3)};
 const synthetic=await w5.repository.commitVersion({filmId:'film:1',expected:{state:'absent'},version:{versionId:Repo.versionIdOf(payload),payloadJson:JSON.stringify(payload),predictedRating:3,probability4Plus:0.3,confidence:'low',profileVersion:3,profileHash:PROFILE.hash,predictionPromptVersion:1,runId:'run1',generatedAt:iso(NOW+3)},
  generation:{runId:'run1',inputDigest:'late',discriminator:0,...fp,schemaVersion:1,promptVersion:1,produced:'generated',generatedAt:iso(NOW+3)},basis:basisOf('late'),generationBasis:basisOf('late'),fence:{control:{},lease:LEASE}});
 assert.equal(synthetic.ok,true,JSON.stringify(synthetic));
 const doneSynthetic=await w5.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(doneSynthetic.ok,true,JSON.stringify(doneSynthetic));
 assert.equal((await runOf(w5)).results['film:1'],undefined,'no receipt is invented from the run id alone');
}
{
 // a complete that races a hold leaves no new stage work on the terminal run (the stage batch carries the run-open guard)
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 let closedOnce=false;
 const closing={...contracts,assessPredictionConfidence:(...args)=>{
  if(!closedOnce){closedOnce=true;const run=JSON.parse(sql(w.file,"SELECT document_json d FROM prediction_run WHERE run_id='run1'")[0].d);sql(w.file,"UPDATE prediction_run SET document_json='"+JSON.stringify({...run,status:'complete'}).replace(/'/g,"''")+"' WHERE run_id='run1'");}
  return contracts.assessPredictionConfidence(...args);}};
 const runner=Run.createFilmPredictionRunner({db:w.db,repository:w.repository,planner:w.planner,readInputs:w.readInputs,contracts:closing,compat:w.compat,cutover:w.cutover,now:()=>w.time});
 const out=await runner.hold({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(out.ok,false,JSON.stringify(out));
 assert.equal(count(w.file,'prediction_batch_stage'),0,'no stage work is left on a terminal run');
}
{
 // the mandatory marker seam: a guard that says closed refuses every write in its own batch, nothing is written
 const w=world();
 w.selected=['film:1'];
 w.gateOpen=false;
 const before=snapshot(w.file);
 const startClosed=await w.runner.start({runId:'run1',size:3,context:CONTEXT,profile:PROFILE,lease:LEASE});
 assert.equal(startClosed.ok,false);assert.equal(snapshot(w.file),before,'the manifest and the run are guarded');
 w.gateOpen=true;
 const {manifest}=await started(w,{ids:['film:1']});
 w.gateOpen=false;
 const frozen=snapshot(w.file);
 const submitted=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(count(w.file,'film_prediction_version'),0,'the Film commit is guarded');
 const held=await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(held.ok,false);
 assert.equal(snapshot(w.file),frozen);void submitted;
 w.gateOpen=true;
}
{
 // the adopted or replayed manifest is accepted only for the same invocation
 const w=world();
 await started(w,{ids:['film:1']});
 sql(w.file,"DELETE FROM prediction_run WHERE run_id='run1'");
 w.selected=['film:1'];
 const changed={...CONTEXT,profileHash:H('profile2'),profileVersion:4};
 refused(await w.runner.start({runId:'run1',size:10,context:changed,profile:{hash:H('profile2'),version:4},lease:LEASE}),'manifest_conflict');
 assert.equal(count(w.file,'prediction_run'),0,'a different invocation never creates a run from the adopted manifest');
 refused(await w.runner.start({runId:'run1',size:10,context:{...CONTEXT,predictionPromptVersion:2},profile:PROFILE,lease:LEASE}),'manifest_conflict');
 refused(await w.runner.start({runId:'run1',size:10,context:CONTEXT,profile:PROFILE,lease:{...LEASE,epoch:2}}),'lease_lost');
 const ok=await w.runner.start({runId:'run1',size:10,context:CONTEXT,profile:PROFILE,lease:LEASE});
 assert.equal(ok.ok,true,JSON.stringify(ok));assert.equal(ok.replay,true);
}

// ---- 12c. review round 2: exact settlement identity of failures, the held stage and retry concurrency -------------------------------------------------------------------------------------------------------
{
 const w=world();
 const {manifest}=await started(w,{ids:['film:1','film:2']});
 // hold -> failure -> useHeld: a film the run recorded as failed is never committed from the stage
 await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 const bad={...submitOf(manifest,'film:1'),prediction:{...predictionOf(),predictedRating:9}};
 assert.equal((await w.runner.submit({runId:'run1',lease:LEASE,items:[bad]})).results['film:1'].status,'validation_failure');
 const drained=await w.runner.submit({runId:'run1',lease:LEASE,useHeld:true});
 assert.equal(drained.results['film:1'].refusal,'idempotency_collision');assert.equal(count(w.file,'film_prediction_version'),0);
 // two different invalid bodies with the same validation issues are not the same submission
 const other=await w.runner.submit({runId:'run1',lease:LEASE,items:[{...bad,prediction:{...predictionOf(),predictedRating:10}}]});
 assert.equal(other.results['film:1'].refusal,'idempotency_collision');
 // a malformed caller failure is a request error: refused, nothing recorded, no attempt consumed
 const claim=await w.runner.submit({runId:'run1',lease:LEASE,items:[{filmId:'film:2',inputDigest:manifest.films[1].inputDigest,failure:{kind:'not_a_kind'}}]});
 assert.equal(claim.results['film:2'].refusal,'invalid_input');assert.equal(sql(w.file,"SELECT COUNT(*) n FROM film_prediction_retry WHERE film_id='film:2'")[0].n,0);
 assert.equal((await runOf(w)).failures['film:2'],undefined);
 // a valid failure for a film whose input moved is reported stale and consumes no attempt
 w.inputs.set('film:2',{...recordOf('film:2'),modelInputDigest:H('moved-before-failure')});
 const stale=await w.runner.submit({runId:'run1',lease:LEASE,items:[{...submitOf(manifest,'film:2'),prediction:{predictedRating:9}}]});
 assert.equal(stale.results['film:2'].status,'stale_input');assert.equal((await runOf(w)).failures['film:2'],undefined);
}
{
 // racing retry writers: a rival retry transition between the heal's read and its write is never overwritten
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 let raced=false;
 w.runner=w.build({repository:{...w.repository,readRetry:async ids=>{
  const out=await w.repository.readRetry(ids);
  if(!raced){raced=true;sql(w.file,"INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) VALUES ('film:1',5,NULL,'"+iso(NOW)+"','parse_error','rival',NULL,'"+iso(NOW)+"')");}
  return out;}}});
 const out=await w.runner.submit({runId:'run1',lease:LEASE,items:[{...submitOf(manifest,'film:1'),prediction:{...predictionOf(),predictedRating:9}}]});
 assert.equal(out.retryHeal,'pending');
 assert.equal(sql(w.file,"SELECT attempts,last_run_id FROM film_prediction_retry WHERE film_id='film:1'")[0].attempts,5,'the newer retry transition is kept');
 w.runner=w.build();
 const healed=await w.runner.complete({runId:'run1',lease:LEASE});
 assert.equal(healed.ok,true,JSON.stringify(healed));
 assert.equal(sql(w.file,"SELECT attempts FROM film_prediction_retry WHERE film_id='film:1'")[0].attempts,6,'the next heal observes the rival row and grows forward');
}
{
 // the Worker-derived confidence assessment is stored on the version, from the exact bound fingerprint
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 const film=await w.repository.readFilm('film:1');
 const derived=contracts.deriveFingerprintSource(fingerprintOf('film:1'),{id:'film:1',title:'Title film:1'});
 assert.deepEqual(film.version.payload.confidenceAssessment,contracts.assessPredictionConfidence({...derived,fingerprintHash:film.boundGeneration.row.fingerprint_hash}));
}
{
 // reuse: only the film's authorized occurrence (current or bound) can be reused; another stored occurrence is refused; a transferable stage row is bound to its exact triple
 const w=world();
 const first=await started(w,{ids:['film:1']});
 await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(first.manifest,'film:1',{label:'one'})]});
 await w.runner.complete({runId:'run1',lease:LEASE});
 const g1=(await w.repository.readFilm('film:1')).boundGeneration;
 leaseRow(w.file,{runId:'run2',epoch:2,token:'tok2'});
 w.inputs.set('film:1',{...recordOf('film:1'),modelInputDigest:H('input:film:1:v2'),basis:basisOf('film:1:v2')});w.selected=['film:1'];
 const second=await w.runner.start({runId:'run2',size:3,context:CONTEXT,profile:PROFILE,lease:LEASE2});
 await w.runner.submit({runId:'run2',lease:LEASE2,items:[submitOf(second.manifest,'film:1',{label:'two'})]});
 await w.runner.complete({runId:'run2',lease:LEASE2});
 const g2=(await w.repository.readFilm('film:1')).boundGeneration;
 assert.notEqual(g1.eventId,g2.eventId);
 leaseRow(w.file,{runId:'run3',epoch:3,token:'tok3'});
 w.inputs.set('film:1',{...recordOf('film:1'),modelInputDigest:H('input:film:1:v3'),basis:basisOf('film:1:v3')});
 w.verdicts.set('film:1',{verdict:'reuse',eventId:g1.eventId,hash:g1.row.fingerprint_hash,schema:g1.row.schema_version});
 const stale=await w.runner.start({runId:'dry3',size:3,context:CONTEXT,dryRun:true});
 assert.equal(stale.manifest.skipped[0].reason,'reuse_invalid','a stored but not authorized occurrence cannot be reused');
 w.verdicts.set('film:1',{verdict:'reuse',eventId:g2.eventId,hash:g2.row.fingerprint_hash,schema:g2.row.schema_version});
 const good=await w.runner.start({runId:'run3',size:3,context:CONTEXT,profile:PROFILE,lease:{runId:'run3',epoch:3,token:'tok3'}});
 assert.equal(good.manifest.films[0].reuse.promptVersion,g2.row.prompt_version);
 assert.ok(good.manifest.films[0].reuse.confidenceAssessment);
}
{
 // a transferable stage row is authorized by its exact (film, digest, holder) triple: a replaced row under the same film id is never drained
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 await w.runner.hold({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 leaseRow(w.file,{runId:'run2',epoch:2,token:'tok2'});w.selected=['film:1'];
 const next=await w.runner.start({runId:'run2',size:3,context:CONTEXT,profile:PROFILE,lease:LEASE2});
 assert.equal(next.manifest.transferableStage.length,1);
 sql(w.file,"UPDATE prediction_batch_stage SET item_digest='"+H('replaced')+"' WHERE film_id='film:1'");
 const drained=await w.runner.submit({runId:'run2',lease:LEASE2,useHeld:true});
 assert.equal(drained.ok,true,JSON.stringify(drained));
 assert.ok(drained.results['film:1']===undefined||drained.results['film:1'].refusal==='stage_changed','a replaced row is never committed: it is outside the pinned triple or refused by the stage settlement');
 assert.equal(count(w.file,'film_prediction_version'),0);
}

// ---- 14. old marker: nothing is reachable --------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const old=path.join(dir,'old-marker.sqlite');
 fs.copyFileSync(oldTemplate,old);
 sql(old,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:1',1,'Film 1','"+iso(NOW)+"')");
 leaseRow(old);
 const db=d1Standin(old);
 const repository=Repo.createFilmPredictionRepository(db,{now:()=>iso(NOW)});
 const runner=Run.createFilmPredictionRunner({db,repository,planner:{select:async()=>({ids:['film:1'],outcome:'filled'}),inspect:async()=>[]},readInputs:async ids=>new Map(ids.map(id=>[id,recordOf(id)])),contracts,compat:async()=>({verdict:'generate'}),cutover:{read:async()=>({state:'open',keyScheme:'film_id',generation:1}),guard:()=>({condition:'SELECT 1',binds:[]})},now:()=>NOW});
 const before=snapshot(old);
 const out=await runner.start({runId:'run1',size:3,context:CONTEXT,profile:PROFILE,lease:LEASE});
 assert.equal(out.ok,false);
 assert.equal(snapshot(old),before);
}

// ---- 15. dormant -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):/\.(js|mjs)$/.test(e.name)?[path.join(d,e.name)]:[]);
 const importers=[...walk('src'),...walk('scripts')].filter(f=>f!==path.join('src','film-prediction-runner.js')&&fs.readFileSync(f,'utf8').includes('film-prediction-runner'));
 assert.deepEqual(importers.filter(f=>!/test-classification/.test(f)),[]);
 const source=fs.readFileSync('src/film-prediction-runner.js','utf8').replace(/\/\/.*$/gm,'');
 assert.equal(/film_prediction_/.test(source),false);
 assert.equal(/\bfetch\(|\bR2\b|BUCKET/.test(source),false);
}

// ---- 16. review round 4: an issued intent is never overwritten; an unknown commit outcome keeps its intent ------------------------------------------------------------------------------------------------------
{
 // identical submissions at distinct clock times, interleaved at the intent/commit boundary
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 let inner=null;
 const pausing=w.build({repository:{...w.repository,commitVersion:async args=>{
  w.time=NOW+9000;
  inner=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
  return w.repository.commitVersion(args);}}});
 const outer=await pausing.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(inner.results['film:1'].refusal,'settlement_in_flight',JSON.stringify(inner));
 assert.equal(outer.results['film:1'].status,'created',JSON.stringify(outer));
 assert.equal(count(w.file,'film_prediction_version'),1);
 assert.equal((await runOf(w)).results['film:1'].versionId,outer.results['film:1'].versionId);
 const done=await w.runner.complete({runId:'run1',lease:LEASE});assert.equal(done.ok,true,JSON.stringify(done));
 assert.equal(JSON.parse(sql(w.file,"SELECT event_json FROM prediction_event_outbox WHERE run_id='run1'")[0].event_json).added,1);
}
{
 // a commit whose response is lost after it landed: the intent stays, complete reconciles it, the exact replay is read-only
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 const lossy=w.build({repository:{...w.repository,commitVersion:async args=>{await w.repository.commitVersion(args);throw new Error('response lost');}}});
 const lost=await lossy.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(lost.results['film:1'].outcome,'unknown',JSON.stringify(lost));
 assert.equal(count(w.file,'film_prediction_version'),1);
 const before=await runOf(w);
 assert.ok(before.pending?.['film:1'],'the intent is retained on an unknown outcome');
 assert.equal(before.failures?.['film:1'],undefined,'no failure and no retry is recorded');
 assert.equal(count(w.file,'film_prediction_retry'),0);
 // the exact retry finds the committed version and settles it from the ORIGINAL intent
 w.time=NOW+7000;
 const replay=await w.runner.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.equal(replay.results['film:1'].status,'already_current',JSON.stringify(replay));
 assert.equal(replay.results['film:1'].versionId,before.pending['film:1'].versionId);
 assert.equal(count(w.file,'film_prediction_version'),1);
 const done=await w.runner.complete({runId:'run1',lease:LEASE});assert.equal(done.ok,true,JSON.stringify(done));
 assert.equal(JSON.parse(sql(w.file,"SELECT event_json FROM prediction_event_outbox WHERE run_id='run1'")[0].event_json).added,1);
}
{
 // an intent that is dropped (or never existed) cannot be committed late: the commit batch fences the exact intent
 const w=world();
 const {manifest}=await started(w,{ids:['film:1']});
 const racing=w.build({repository:{...w.repository,commitVersion:async args=>{
  const run=await runOf(w);const next={...run};delete next.pending;
  sql(w.file,"UPDATE prediction_run SET document_json=json_remove(document_json,'$.pending') WHERE run_id='run1'");void next;
  return w.repository.commitVersion(args);}}});
 const out=await racing.submit({runId:'run1',lease:LEASE,items:[submitOf(manifest,'film:1')]});
 assert.notEqual(out.results['film:1'].status,'created',JSON.stringify(out));
 assert.equal(count(w.file,'film_prediction_version'),0,'a Film write without its authorized intent is refused in its own batch');
}
console.log('film-prediction-runner: ok');
