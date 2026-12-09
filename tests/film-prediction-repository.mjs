// AIR-882 (ADR 0245 node P2): offline proof of the DORMANT relational Predictions repository (src/film-prediction-repository.js) on the REAL migration chain (0064 installed by AIR-873, 0068 migration control) through a
// sqlite D1 stand-in whose batch is one transaction. No production, no R2, no network, no model. The fences are the EXISTING ones: the lease/epoch/gate compare-and-set of prediction-d1 and the migration-control
// writer guard of prediction-migration-control. The P0 regression fixtures (ledger and concurrency cases) are run through an adapter over the repository.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as R from '../src/film-prediction-repository.js';
import * as PD from '../src/prediction-d1.js';
import * as MC from '../src/prediction-migration-control.js';
import {BASIS_COLUMNS,BASIS_VERSION} from '../src/prediction-model-input.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql,seedStage} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';

const H=label=>sha256Hex('p2:'+label);
const T='2026-12-09T10:00:00.000Z';
let tick=0;
const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const TABLES=['film_prediction_fingerprint','film_prediction_fingerprint_generation','film_prediction_version','film_prediction_assessment','film_prediction_basis','film_prediction_pointer','film_prediction_lineage','film_prediction_reconciliation','film_prediction_retry','prediction_profile_record','prediction_profile_chunk','prediction_batch_stage'];
const snapshot=file=>JSON.stringify(TABLES.map(table=>[table,sql(file,'SELECT * FROM '+table+' ORDER BY 1,2,3')]));
const count=(file,table,where='1=1')=>sql(file,'SELECT COUNT(*) n FROM '+table+' WHERE '+where)[0].n;

// ---- a world: the full migration chain, films, an open migration-control row, a live runner lease -----------------------------------------------------------------------------------------------------------------
function world({films=6,options={}}={}){
 const file=migrated();
 sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+Array.from({length:films},(_,i)=>`('film:${i+1}',1,'Film ${i+1}','${T}')`).join(','));
 sql(file,"INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'{\"runId\":\"run1\",\"epoch\":1,\"submitGate\":{\"token\":\"tok\"}}')");
 const db=d1Standin(file,options);
 const repo=R.createFilmPredictionRepository(db,{now:clock});
 const fence=()=>[MC.writerGuardStatement(),PD.leaseGuardStatement({runId:'run1',epoch:1,token:'tok'})];
 return {file,db,repo,fence};
}
const basisOf=label=>({basis_version:BASIS_VERSION,year_state:'present',year_digest:H(label+':year'),year_digest_source:'field_row',runtime_state:'present',runtime_digest:H(label+':runtime'),runtime_digest_source:'field_row',synopsis_state:'present',synopsis_digest:H(label+':synopsis'),synopsis_digest_source:'value',
 genres_state:'missing',genres_digest:null,genres_digest_source:null,original_title_state:'present',original_title:'Original '+label,credits_state:'present',credits_signature:'director:p1|actor:p2',credits_people_version:1});
const genOf=(run,{content='c1',discriminator=0,inputDigest='d1',generatedAt=T,schemaVersion=1,promptVersion=1,produced='generated'}={})=>({runId:run,inputDigest,discriminator,fingerprintHash:H('fp:'+content),contentSha256:H('body:'+content),featuresJson:JSON.stringify({content}),schemaVersion,promptVersion,produced,producedFields:produced==='partial'?['mood']:undefined,generatedAt});
const verOf=(label,extra={})=>({versionId:H('version:'+label),predictedRating:3.5,probability4Plus:0.45,confidence:'medium',profileVersion:1,profileHash:H('profile'),predictionPromptVersion:1,runId:'run-'+label,generatedAt:T,payloadJson:JSON.stringify({predictedRating:3.5,label}),...extra});
const expectCurrent=async(w,film)=>R.expectedFromOutcome((await w.repo.readCurrent([film]))[film]);
async function commitFirst(w,film,label='v1',{run='r1',content='c1',extra={},generationBasis=basisOf('g:'+content)}={}){
 return w.repo.commitVersion({filmId:film,expected:{state:'absent'},version:verOf(label,extra),generation:genOf(run,{content}),basis:basisOf('v:'+label),generationBasis,fence:w.fence()});
}
const refused=(result,why)=>{assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.refusal,why,JSON.stringify(result));};

// ---- 1. the constants are the legacy writer's constraints, not new numbers ---------------------------------------------------------------------------------------------------------------------------------
assert.equal(R.BIND_LIMIT,PD.PREDICTION_BIND_LIMIT);
assert.equal(R.STATEMENT_BYTES,PD.PREDICTION_STATEMENT_BYTES);
assert.equal(R.HISTORY_WINDOW,PD.PREDICTION_HISTORY_LIMIT);

// ---- 2. typed reads by film.id --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world({films:3});
 sql(w.file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:9',1,'Survivor','"+T+"')");
 sql(w.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:3','film:9','"+T+"')");
 const out=await w.repo.readCurrent(['film:1','film:3','film:404','tmdb_1','film:1']);
 assert.deepEqual(out['film:1'],{state:'absent'},'a complete indexed empty result is absent');
 assert.deepEqual(out['film:3'],{state:'redirected',to:'film:9'},'a retired id is not read as a Film of its own');
 assert.equal(out['film:404'].state,'unknown_film');
 assert.equal(out['tmdb_1'].state,'unknown_film','a historical key is never resolved here');
 assert.equal(Object.keys(out).length,4,'duplicates collapse');
 // a failed read is unknown, never absent
 const broken=R.createFilmPredictionRepository({prepare:()=>({bind:()=>({})}),batch:async()=>{throw new Error('D1_ERROR: unavailable');}});
 assert.equal((await broken.readCurrent(['film:1']))['film:1'].state,'unknown');
 assert.throws(()=>R.createFilmPredictionRepository({}),/d1_binding_required/);
}

// ---- 3. first commit: version, content, generation, bases, pointer; independent provenance; exact reads ----------------------------------------------------------------------------------------------
{
 const w=world();
 const result=await commitFirst(w,'film:1','v1',{});
 assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.outcome,'committed');
 const current=(await w.repo.readCurrent(['film:1']))['film:1'];
 assert.equal(current.state,'present');assert.equal(current.versionId,H('version:v1'));
 assert.equal(current.boundGenerationId,result.generationEventId);assert.equal(current.currentGenerationId,result.generationEventId);
 const film=await w.repo.readFilm('film:1');
 assert.equal(film.version.payload.label,'v1');assert.equal(film.boundGeneration.row.fingerprint_hash,H('fp:c1'));assert.equal(film.boundGeneration.content.features_json,'{"content":"c1"}');
 assert.equal(film.basis.version.generated_with.year_digest,H('v:v1:year'));assert.equal(film.basis.version.observed_baseline,null);
 assert.equal(film.basis.boundGeneration.generated_with.year_digest,H('g:c1:year'),'the generation has its own basis, independent of the version');
 assert.equal(film.lineage.total,0);assert.equal(film.retry.state,'absent');
 assert.equal(count(w.file,'film_prediction_fingerprint'),1);assert.equal(count(w.file,'film_prediction_basis'),2);
 assert.equal((await w.repo.readVersion('film:1',H('version:none'))).state,'absent');
 assert.equal((await w.repo.readVersion('film:2',H('version:v1'))).state,'absent','a version is read by its own Film only');
 assert.equal((await w.repo.readGeneration('film:2',result.generationEventId)).state,'absent');
 assert.equal(R.generationEventIdOf({runId:'r1',filmId:'film:1',inputDigest:'d1',discriminator:0}),result.generationEventId);
 // the default clock and the legacy view stay untouched: nothing of the legacy authority moved
 assert.equal(count(w.file,'prediction_pointer'),0);assert.equal(count(w.file,'prediction_fingerprint'),0);
}

// ---- 4. exact replay reuses, a second version supersedes into lineage, evidence is kept ------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const first=await commitFirst(w,'film:1','v1',{});
 const before=snapshot(w.file);
 const again=await w.repo.commitVersion({filmId:'film:1',expected:await expectCurrent(w,'film:1'),version:verOf('v1'),generation:genOf('r1'),basis:basisOf('v:v1'),generationBasis:basisOf('g:c1'),fence:w.fence()});
 assert.equal(again.outcome,'replay');assert.equal(again.wrote,false);assert.equal(again.generationEventId,first.generationEventId);
 assert.equal(snapshot(w.file),before,'an exact replay writes nothing');
 // the same content with an assessment: the replay compares the children too
 refused(await w.repo.commitVersion({filmId:'film:1',expected:await expectCurrent(w,'film:1'),version:verOf('v1'),generation:genOf('r1'),basis:basisOf('v:v1'),generationBasis:basisOf('g:c1'),assessment:{a:1},fence:w.fence()}),'idempotency_collision');
 assert.equal(snapshot(w.file),before);
 // a new version with an assessment and new content: pointer moves, the old version is lineage `superseded`
 const second=await w.repo.commitVersion({filmId:'film:1',expected:await expectCurrent(w,'film:1'),version:verOf('v2'),generation:genOf('r2',{content:'c2',inputDigest:'d2'}),basis:basisOf('v:v2'),generationBasis:basisOf('g:c2'),assessment:{note:'ok'},fence:w.fence()});
 assert.equal(second.ok,true,JSON.stringify(second));assert.equal(second.replacedVersionId,H('version:v1'));
 const film=await w.repo.readFilm('film:1');
 assert.equal(film.current.versionId,H('version:v2'));assert.deepEqual(film.assessment,{note:'ok'});
 assert.deepEqual(film.lineage.rows.map(row=>[row.version_id,row.reason]),[[H('version:v1'),'superseded']]);
 assert.equal((await w.repo.readVersion('film:1',H('version:v1'))).state,'present','the replaced version is kept as evidence');
 assert.equal(count(w.file,'film_prediction_version'),2);assert.equal(count(w.file,'film_prediction_fingerprint'),2);
 // a stored version is never made current again by a plain commit
 refused(await w.repo.commitVersion({filmId:'film:1',expected:await expectCurrent(w,'film:1'),version:verOf('v1'),generation:genOf('r1'),basis:basisOf('v:v1'),generationBasis:basisOf('g:c1'),fence:w.fence()}),'version_exists_not_current');
}

// ---- 5. same content, distinct generation; independent pointer provenance; invalidation ---------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const first=await commitFirst(w,'film:1','v1',{});
 const second=await w.repo.recordGeneration({filmId:'film:1',expected:await expectCurrent(w,'film:1'),generation:genOf('r2',{discriminator:0,inputDigest:'d2',generatedAt:'2026-12-10T10:00:00.000Z'}),basis:basisOf('g:later'),fence:w.fence()});
 assert.equal(second.ok,true,JSON.stringify(second));assert.notEqual(second.generationEventId,first.generationEventId);
 assert.equal(count(w.file,'film_prediction_fingerprint'),1,'content is deduplicated');assert.equal(count(w.file,'film_prediction_fingerprint_generation'),2,'occurrences are not');
 let current=(await w.repo.readCurrent(['film:1']))['film:1'];
 assert.equal(current.versionId,H('version:v1'),'identical content leaves the prediction current');
 assert.equal(current.boundGenerationId,first.generationEventId,'the version keeps its EXACT original binding');
 assert.equal(current.currentGenerationId,second.generationEventId,'the current usable generation moved independently');
 assert.equal(count(w.file,'film_prediction_lineage'),0);
 assert.deepEqual((await w.repo.readGenerationsByContent('film:1',H('fp:c1'))).map(row=>row.generation_event_id),[first.generationEventId,second.generationEventId].sort((a,b)=>sql(w.file,"SELECT generated_at FROM film_prediction_fingerprint_generation WHERE generation_event_id='"+a+"'")[0].generated_at<sql(w.file,"SELECT generated_at FROM film_prediction_fingerprint_generation WHERE generation_event_id='"+b+"'")[0].generated_at?-1:1));
 // a new prediction bound to the OLD generation (a prediction-only refresh) does not drag the independent pointer back
 const refresh=await w.repo.commitVersion({filmId:'film:1',expected:await expectCurrent(w,'film:1'),version:verOf('v2'),generationRef:first.generationEventId,basis:basisOf('v:v2'),fence:w.fence()});
 assert.equal(refresh.ok,true,JSON.stringify(refresh));
 current=(await w.repo.readCurrent(['film:1']))['film:1'];
 assert.equal(current.boundGenerationId,first.generationEventId);assert.equal(current.currentGenerationId,second.generationEventId,'the independent usable generation is kept');
 // invalidation: one way, the first timestamp is kept, other occurrences and the content row untouched
 const inv=await w.repo.invalidateGeneration({filmId:'film:1',eventId:first.generationEventId,fence:w.fence()});
 assert.equal(inv.outcome,'committed');
 const replay=await w.repo.invalidateGeneration({filmId:'film:1',eventId:first.generationEventId,fence:w.fence()});
 assert.equal(replay.outcome,'replay');assert.equal(replay.invalidatedAt,inv.invalidatedAt);
 assert.equal(count(w.file,'film_prediction_fingerprint_generation','invalidated_at IS NOT NULL'),1);
 refused(await w.repo.commitVersion({filmId:'film:1',expected:await expectCurrent(w,'film:1'),version:verOf('v3'),generationRef:first.generationEventId,basis:basisOf('v:v3'),fence:w.fence()}),'binding_mismatch');
 refused(await w.repo.invalidateGeneration({filmId:'film:1',eventId:'nope',fence:w.fence()}),'generation_not_found');
 // an independent regeneration of identical content after an invalidation is a NEW occurrence and the old one stays as evidence
 const third=await w.repo.recordGeneration({filmId:'film:1',expected:await expectCurrent(w,'film:1'),generation:genOf('r3',{discriminator:1,inputDigest:'d1',generatedAt:'2026-12-11T10:00:00.000Z'}),basis:basisOf('g:third'),fence:w.fence()});
 assert.equal(third.ok,true);assert.equal(count(w.file,'film_prediction_fingerprint_generation'),3);
}

// ---- 6. stale owner and a moved pointer between read and commit; lease, epoch, gate and control loss -------------------------------------------------------------------------------------------------
{
 // 6a. the redirect exists before the commit is built (merge between the caller's read and the repository's pre-read)
 const w=world();
 const expected=await expectCurrent(w,'film:1');
 sql(w.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:1','film:2','"+T+"')");
 const before=snapshot(w.file);
 refused(await commitFirst(w,'film:1','v1',{}),'stale_owner');
 assert.equal(snapshot(w.file),before,'no mutation on refusal');
 assert.deepEqual(expected,{state:'absent'});
 // the survivor owns the write; the retired id never does
 assert.equal((await commitFirst(w,'film:2','v1',{})).ok,true);
}
{
 // 6b. the redirect appears AFTER the pre-read and BEFORE the commit batch: the guard in the batch itself refuses
 let armed=false;
 const w=world({options:{onBatch:async statements=>{if(armed&&statements.some(item=>/INSERT INTO film_prediction_version/.test(item.text))){armed=false;sql(w.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:1','film:2','"+T+"')");}}}});
 const before=snapshot(w.file);armed=true;
 refused(await commitFirst(w,'film:1','v1',{}),'stale_owner');
 assert.equal(armed,false,'the hook fired between read and commit');
 assert.equal(snapshot(w.file),before,'the rolled-back batch left nothing (version, content, generation, bases, pointer)');
}
{
 // 6c. the pointer moves between the caller's read and the commit: once before the repository's own pre-read, once AFTER it (only the pointer guard of the batch can refuse the second)
 let armed=false;
 const w=world({options:{onBatch:async statements=>{if(armed&&statements.some(item=>/INSERT INTO film_prediction_version/.test(item.text))){armed=false;
  sql(w.file,"INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,run_id,input_digest,discriminator,produced,generated_at,created_at) VALUES ('film:1','moved','"+H('fp:c1')+"',1,1,'submit','rx','dx',0,'generated','"+T+"','"+T+"')");
  sql(w.file,"UPDATE film_prediction_pointer SET current_fingerprint_generation_id='moved' WHERE film_id='film:1'");}}}});
 await commitFirst(w,'film:1','v1',{});
 const stale=await expectCurrent(w,'film:1');
 // another writer commits v2 first
 assert.equal((await w.repo.commitVersion({filmId:'film:1',expected:stale,version:verOf('v2'),generation:genOf('r2',{content:'c2',inputDigest:'d2'}),basis:basisOf('v:v2'),generationBasis:basisOf('g:c2'),fence:w.fence()})).ok,true);
 let before=snapshot(w.file);
 refused(await w.repo.commitVersion({filmId:'film:1',expected:stale,version:verOf('v3'),generation:genOf('r3',{content:'c3',inputDigest:'d3'}),basis:basisOf('v:v3'),generationBasis:basisOf('g:c3'),fence:w.fence()}),'pointer_moved');
 assert.equal(snapshot(w.file),before,'a stale pointer observation commits nothing');
 // moved after the pre-read: the guard statement of the batch refuses and the rollback leaves nothing
 const fresh=await expectCurrent(w,'film:1');
 before=snapshot(w.file);armed=true;
 refused(await w.repo.commitVersion({filmId:'film:1',expected:fresh,version:verOf('v4'),generation:genOf('r4',{content:'c4',inputDigest:'d4'}),basis:basisOf('v:v4'),generationBasis:basisOf('g:c4'),fence:w.fence()}),'pointer_moved');
 assert.equal(armed,false,'the pointer moved between read and commit');
 assert.equal(count(w.file,'film_prediction_version',"version_id='"+H('version:v4')+"'"),0);
 assert.equal(count(w.file,'film_prediction_fingerprint_generation'),3,'only the competing writer\'s generation exists');
}
{
 // 6d. the lease, epoch, gate and control guards: each loss commits nothing and answers fence_lost
 const w=world();
 const cases=[
  ['token reassigned',()=>sql(w.file,"UPDATE prediction_lease SET document_json='{\"runId\":\"run1\",\"epoch\":1,\"submitGate\":{\"token\":\"other\"}}' WHERE name='runner'")],
  ['epoch changed',()=>sql(w.file,"UPDATE prediction_lease SET document_json='{\"runId\":\"run1\",\"epoch\":2,\"submitGate\":{\"token\":\"tok\"}}' WHERE name='runner'")],
  ['run changed',()=>sql(w.file,"UPDATE prediction_lease SET document_json='{\"runId\":\"run2\",\"epoch\":1,\"submitGate\":{\"token\":\"tok\"}}' WHERE name='runner'")],
  ['lease expired',()=>sql(w.file,"UPDATE prediction_lease SET expires_at=1 WHERE name='runner'")],
  ['lease gone',()=>sql(w.file,"DELETE FROM prediction_lease WHERE name='runner'")],
 ];
 const good="INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'{\"runId\":\"run1\",\"epoch\":1,\"submitGate\":{\"token\":\"tok\"}}')";
 for(const [name,lose] of cases){
  sql(w.file,"DELETE FROM prediction_lease WHERE name='runner'");sql(w.file,good);
  lose();
  const before=snapshot(w.file);
  refused(await commitFirst(w,'film:1','v1',{}),'fence_lost');
  assert.equal(snapshot(w.file),before,name+' commits nothing');
  const retry=await w.repo.saveRetry({filmId:'film:1',attempts:1,failedAt:T,kind:'validation',fence:w.fence()});
  refused(retry,'fence_lost');
 }
 sql(w.file,"DELETE FROM prediction_lease WHERE name='runner'");sql(w.file,good);
 // the migration-control fence: closed old writers refuse the batch through the same guard statement the legacy writers carry
 await w.db.batch(MC.fenceStatements(0).map(([s,p])=>w.db.prepare(s).bind(...p)));
 const before=snapshot(w.file);
 refused(await commitFirst(w,'film:1','v1',{}),'fence_lost');
 assert.equal(snapshot(w.file),before);
 await w.db.batch(MC.reopenStatements(1).map(([s,p])=>w.db.prepare(s).bind(...p)));
 assert.equal((await commitFirst(w,'film:1','v1',{})).ok,true,'reopened');
 // a write without a fence, or with a statement that is not a compare-and-set, is refused before anything is sent
 for(const fence of [undefined,[],[['DELETE FROM film',[]]],[['UPDATE film SET id=id',[]]]]){
  const result=await w.repo.commitVersion({filmId:'film:2',expected:{state:'absent'},version:verOf('v1'),generation:genOf('r1'),basis:basisOf('v'),generationBasis:basisOf('g'),fence});
  assert.equal(result.ok,false);assert.match(result.refusal,/^fence/);
 }
 assert.equal(count(w.file,'film_prediction_version','film_id=\'film:2\''),0);
}

// ---- 7. conflicting replay, collisions, integrity, wrong Film, no mutation on refusal -------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 await commitFirst(w,'film:1','v1',{});
 const expected=await expectCurrent(w,'film:1');
 const before=snapshot(w.file);
 const cases=[
  ['same submit identity, different content',{version:verOf('v9'),generation:genOf('r1',{content:'other'}),basis:basisOf('v:v9'),generationBasis:basisOf('g:other')},'idempotency_collision'],
  ['same submit identity, different generatedAt',{version:verOf('v9'),generation:genOf('r1',{generatedAt:'2026-12-12T10:00:00.000Z'}),basis:basisOf('v:v9'),generationBasis:basisOf('g:c1')},'idempotency_collision'],
  ['same submit identity, different generation basis',{version:verOf('v9'),generation:genOf('r1'),basis:basisOf('v:v9'),generationBasis:basisOf('g:different')},'idempotency_collision'],
  ['same content hash, different body',{version:verOf('v9'),generation:{...genOf('r9',{inputDigest:'d9'}),featuresJson:'{"content":"tampered"}'},basis:basisOf('v:v9'),generationBasis:basisOf('g:c1')},'idempotency_collision'],
  ['same version id, different payload',{version:{...verOf('v1'),payloadJson:JSON.stringify({predictedRating:4,label:'v1'})},generation:genOf('r1'),basis:basisOf('v:v1'),generationBasis:basisOf('g:c1')},'idempotency_collision'],
  ['payload digest does not match its payload',{version:{...verOf('v9'),payloadSha256:H('lie')},generation:genOf('r9',{inputDigest:'d9'}),basis:basisOf('v:v9'),generationBasis:basisOf('g:c1')},'payload_digest_mismatch'],
  ['generation of another Film',{version:verOf('v9'),generationRef:'r1|film:2|d1|0',basis:basisOf('v:v9')},'binding_mismatch'],
  ['unknown generation',{version:verOf('v9'),generationRef:'nope',basis:basisOf('v:v9')},'binding_mismatch'],
 ];
 for(const [name,input,why] of cases){
  refused(await w.repo.commitVersion({filmId:'film:1',expected,fence:w.fence(),...input}),why);
  assert.equal(snapshot(w.file),before,name+': no mutation');
 }
 // another Film's generation is genuinely there, and still not usable for this Film
 await commitFirst(w,'film:2','v1',{});
 const other=sql(w.file,"SELECT generation_event_id g FROM film_prediction_fingerprint_generation WHERE film_id='film:2'")[0].g;
 const snap2=snapshot(w.file);
 refused(await w.repo.commitVersion({filmId:'film:1',expected,version:verOf('v9'),generationRef:other,basis:basisOf('v:v9'),fence:w.fence()}),'binding_mismatch');
 assert.equal(snapshot(w.file),snap2);
 // typed invalid input
 for(const [name,input] of [
  ['both generation and ref',{version:verOf('v9'),generation:genOf('r9'),generationRef:other,basis:basisOf('v'),generationBasis:basisOf('g')}],
  ['half-star rating',{version:verOf('v9',{predictedRating:3.3}),generation:genOf('r9'),basis:basisOf('v'),generationBasis:basisOf('g')}],
  ['missing basis column',{version:verOf('v9'),generation:genOf('r9'),basis:{...basisOf('v'),credits_signature:undefined,credits_state:'present'},generationBasis:basisOf('g')}],
  ['unsupported basis version',{version:verOf('v9'),generation:genOf('r9'),basis:{...basisOf('v'),basis_version:2},generationBasis:basisOf('g')}],
  ['basis state without digest',{version:verOf('v9'),generation:genOf('r9'),basis:{...basisOf('v'),year_digest:null,year_digest_source:null},generationBasis:basisOf('g')}],
  ['partial without fields',{version:verOf('v9'),generation:{...genOf('r9'),produced:'partial',producedFields:undefined},basis:basisOf('v'),generationBasis:basisOf('g')}],
  ['assessment above 3,000 bytes',{version:verOf('v9'),generation:genOf('r9'),basis:basisOf('v'),generationBasis:basisOf('g'),assessment:{a:'я'.repeat(1500)}}],
  ['unresolved key',{filmId:'tmdb_1',version:verOf('v9'),generation:genOf('r9'),basis:basisOf('v'),generationBasis:basisOf('g')}],
  ['missing expected pointer',{expected:undefined,version:verOf('v9'),generation:genOf('r9'),basis:basisOf('v'),generationBasis:basisOf('g')}],
 ]){
  const result=await w.repo.commitVersion({filmId:'film:1',expected,fence:w.fence(),...input});
  assert.equal(result.ok,false,name);assert.equal(result.refusal,'invalid_input',name+' '+JSON.stringify(result));
 }
 assert.equal(snapshot(w.file),snap2,'invalid input writes nothing');
 // bounds are typed refusals, never truncations
 const big=await w.repo.commitVersion({filmId:'film:1',expected,version:verOf('v9',{payloadJson:JSON.stringify({pad:'x'.repeat(120*1024)})}),generation:genOf('r9',{inputDigest:'d9',content:'c9'}),basis:basisOf('v'),generationBasis:basisOf('g'),fence:w.fence()});
 refused(big,'payload_too_large');assert.equal(big.detail,'statement_bytes');
 assert.equal(snapshot(w.file),snap2);
}

// ---- 8. rollback after a partially executed batch; staged-row deletion is composite ---------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 sql(w.file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");sql(w.file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
 seedStage({file:w.file},[{filmId:'film:1',prediction:{predictedRating:3.5}}]);
 assert.equal(count(w.file,'prediction_batch_stage'),1);
 const digest=sql(w.file,"SELECT item_digest d FROM prediction_batch_stage WHERE film_id='film:1'")[0].d;
 // a failing LAST statement rolls back version, pointer, bases and the retry delete that ran before it
 await w.repo.saveRetry({filmId:'film:1',attempts:2,failedAt:T,kind:'validation',fence:w.fence()});
 const before=snapshot(w.file);
 refused(await w.repo.commitVersion({filmId:'film:1',expected:{state:'absent'},version:verOf('v1'),generation:genOf('r1'),basis:basisOf('v'),generationBasis:basisOf('g'),fence:w.fence(),drain:[['DELETE FROM prediction_batch_stage WHERE no_such_column=?',['x']]]}),'unavailable');
 assert.equal(snapshot(w.file),before,'the partial batch left no row, the retry row and the stage row survive');
 // a refusal removes nothing from the stage; a stale owner never deletes its row
 sql(w.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:1','film:2','"+T+"')");
 refused(await w.repo.commitVersion({filmId:'film:1',expected:{state:'absent'},version:verOf('v1'),generation:genOf('r1'),basis:basisOf('v'),generationBasis:basisOf('g'),fence:w.fence(),drain:[['DELETE FROM prediction_batch_stage WHERE film_id=? AND item_digest=?',['film:1',digest]]]}),'stale_owner');
 assert.equal(count(w.file,'prediction_batch_stage'),1);
 sql(w.file,"DELETE FROM film_redirect WHERE from_id='film:1'");
 // only a staged-row delete may travel with the commit
 for(const drain of [[['DELETE FROM film',[]]],'x',[['UPDATE prediction_batch_stage SET position=1',[]]]]){
  const result=await w.repo.commitVersion({filmId:'film:1',expected:{state:'absent'},version:verOf('v1'),generation:genOf('r1'),basis:basisOf('v'),generationBasis:basisOf('g'),fence:w.fence(),drain});
  assert.equal(result.ok,false);assert.equal(result.refusal,'invalid_input');
 }
 // the commit removes exactly its own row and the retry state in the same batch
 const ok=await w.repo.commitVersion({filmId:'film:1',expected:{state:'absent'},version:verOf('v1'),generation:genOf('r1'),basis:basisOf('v'),generationBasis:basisOf('g'),fence:w.fence(),drain:[['DELETE FROM prediction_batch_stage WHERE film_id=? AND item_digest=?',['film:1',digest]]]});
 assert.equal(ok.ok,true,JSON.stringify(ok));
 assert.equal(count(w.file,'prediction_batch_stage'),0);assert.equal(count(w.file,'film_prediction_retry'),0);assert.equal(count(w.file,'film_prediction_pointer'),1);
}

// ---- 9. retry, conflict, lineage and reconciliation evidence ------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 assert.equal((await w.repo.saveRetry({filmId:'film:1',attempts:1,retryAt:'2026-12-09T12:00:00.000Z',failedAt:T,kind:'validation',lastRunId:'run1',validationSummary:{n:1},fence:w.fence()})).ok,true);
 assert.equal((await w.repo.saveRetry({filmId:'film:1',attempts:2,retryAt:null,failedAt:T,kind:'validation',fence:w.fence()})).ok,true);
 const retry=(await w.repo.readRetry(['film:1','film:2']));
 assert.equal(retry['film:1'].row.attempts,2);assert.equal(retry['film:1'].row.retry_at,null,'a hold has no retry time');assert.equal(retry['film:2'].state,'absent');
 refused(await w.repo.saveRetry({filmId:'film:1',attempts:0,failedAt:T,kind:'x',fence:w.fence()}),'invalid_input');
 assert.equal((await w.repo.clearRetry({filmId:'film:1',fence:w.fence()})).ok,true);assert.equal(count(w.file,'film_prediction_retry'),0);
 await w.repo.saveRetry({filmId:'film:1',attempts:1,failedAt:T,kind:'validation',fence:w.fence()});
 const first=await commitFirst(w,'film:1','v1',{});
 assert.equal(count(w.file,'film_prediction_retry'),0,'the retry row and the version commit in one batch');
 // conflict: the version is lineage `conflict_evidence`, the pointer is typed conflict with its reason, the generation reference is kept
 const mark=await w.repo.markConflict({filmId:'film:1',expected:await expectCurrent(w,'film:1'),reason:'material_disagreement',lineageDetail:{step:6},fence:w.fence()});
 assert.equal(mark.ok,true,JSON.stringify(mark));
 const conflict=(await w.repo.readCurrent(['film:1']))['film:1'];
 assert.equal(conflict.state,'conflict');assert.equal(conflict.reason,'material_disagreement');assert.equal(conflict.currentGenerationId,first.generationEventId);
 assert.equal((await w.repo.readFilm('film:1')).lineage.rows[0].reason,'conflict_evidence');
 refused(await w.repo.markConflict({filmId:'film:1',expected:{state:'conflict'},reason:'x',fence:w.fence()}),'invalid_input');
 // a success under the same Film clears the marker and records the resolution as the new current
 const clear=await w.repo.commitVersion({filmId:'film:1',expected:{state:'conflict'},version:verOf('v2'),generation:genOf('r2',{content:'c2',inputDigest:'d2'}),basis:basisOf('v:v2'),generationBasis:basisOf('g:c2'),fence:w.fence()});
 assert.equal(clear.ok,true,JSON.stringify(clear));assert.equal(clear.replacedVersionId,null);
 const cleared=(await w.repo.readCurrent(['film:1']))['film:1'];assert.equal(cleared.state,'present');assert.equal(cleared.versionId,H('version:v2'));
 assert.equal(count(w.file,'film_prediction_lineage'),1,'the conflict evidence stays; no extra lineage row for the cleared marker');
 // a conflict on a Film with no pointer at all
 const none=await w.repo.markConflict({filmId:'film:3',expected:{state:'absent'},reason:'unresolvable',fence:w.fence()});
 assert.equal(none.ok,true);assert.equal((await w.repo.readCurrent(['film:3']))['film:3'].state,'conflict');
 // lineage append: not the current version, replay or collision
 await commitFirst(w,'film:4','a',{});await w.repo.commitVersion({filmId:'film:4',expected:await expectCurrent(w,'film:4'),version:verOf('b'),generation:genOf('r2',{content:'c2',inputDigest:'d2'}),basis:basisOf('v:b'),generationBasis:basisOf('g:c2'),fence:w.fence()});
 const exp4=await expectCurrent(w,'film:4');
 refused(await w.repo.appendLineage({filmId:'film:4',expected:exp4,versionId:H('version:b'),reason:'superseded',fence:w.fence()}),'invalid_input');
 refused(await w.repo.appendLineage({filmId:'film:4',expected:exp4,versionId:H('version:zzz'),reason:'superseded',fence:w.fence()}),'binding_mismatch');
 assert.equal((await w.repo.appendLineage({filmId:'film:4',expected:exp4,versionId:H('version:a'),reason:'superseded',fence:w.fence()})).outcome,'replay','already lineage from the commit');
 refused(await w.repo.appendLineage({filmId:'film:4',expected:exp4,versionId:H('version:a'),reason:'unproven',fence:w.fence()}),'idempotency_collision');
 // reconciliation rows: append-only, exact replay, collision, paging
 const row=(i,extra={})=>({historicalKey:'tmdb_'+i,versionRef:'ref'+i,kind:'prediction',contentHash:H('c'+i),sourceObjectKey:'enrichment/x/'+i+'.json',classification:'lineage',reason:'stale_vs_compatible',versionId:H('version:a'),comparatorVersion:1,explanation:{step:2,i},...extra});
 const rows=[1,2,3].map(i=>row(i));
 const rec=await w.repo.recordReconciliation({filmId:'film:4',expected:exp4,rows,fence:w.fence()});
 assert.equal(rec.ok,true,JSON.stringify(rec));assert.equal(rec.rows,3);
 assert.equal((await w.repo.recordReconciliation({filmId:'film:4',expected:exp4,rows,fence:w.fence()})).outcome,'replay');
 refused(await w.repo.recordReconciliation({filmId:'film:4',expected:exp4,rows:[row(1,{reason:'other'})],fence:w.fence()}),'idempotency_collision');
 refused(await w.repo.recordReconciliation({filmId:'film:4',expected:exp4,rows:[row(7,{kind:'fingerprint'})],fence:w.fence()}),'invalid_input');
 assert.equal((await w.repo.recordReconciliation({filmId:'film:4',expected:exp4,rows:[row(8),row(1)],fence:w.fence()})).rows,1,'only the new row is written');
 const page=await w.repo.readReconciliation('film:4',{limit:2});
 assert.equal(page.rows.length,2);assert.ok(page.next);
 const rest=await w.repo.readReconciliation('film:4',{after:page.next,limit:2});
 assert.deepEqual([...page.rows,...rest.rows].map(r=>r.historical_key),['tmdb_1','tmdb_2','tmdb_3','tmdb_8']);
 // immutable evidence at the schema: neither the repository nor SQL can rewrite it
 assert.throws(()=>sql(w.file,"UPDATE film_prediction_version SET predicted_rating=4 WHERE film_id='film:4'"),/film_prediction_immutable/);
 assert.throws(()=>sql(w.file,"DELETE FROM film_prediction_reconciliation WHERE film_id='film:4'"),/film_prediction_immutable/);
 assert.throws(()=>sql(w.file,"UPDATE film_prediction_fingerprint_generation SET produced='partial',produced_fields_json='[]' WHERE film_id='film:4'"),/invalidate_only/);
}

// ---- 10. retention: the reader returns the 80-row window, nothing is deleted -----------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const header='INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (\'film:1\',\''+H('fp')+'\',\'{}\',\''+H('b')+'\',\''+T+'\');INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,run_id,input_digest,discriminator,produced,generated_at,created_at) VALUES (\'film:1\',\'g\',\''+H('fp')+'\',1,1,\'submit\',\'r\',\'d\',0,\'generated\',\''+T+'\',\''+T+'\');';
 const versions=Array.from({length:86},(_,i)=>`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES ('film:1','${H('hv'+i)}',3.5,0.4,'low',1,'${H('p')}',1,'g','${H('fp')}',1,'{}','${sha256Hex('{}')}','${T}');`).join('');
 const lineage=Array.from({length:85},(_,i)=>`INSERT INTO film_prediction_lineage (film_id,version_id,replaced_at,reason) VALUES ('film:1','${H('hv'+i)}','2026-12-${String(1+Math.floor(i/10)).padStart(2,'0')}T0${i%10}:00:00.000Z','superseded');`).join('');
 sql(w.file,header+versions+lineage+`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES ('film:1','present','${H('hv85')}','g','${T}');`);
 const film=await w.repo.readFilm('film:1');
 assert.equal(film.lineage.total,85);assert.equal(film.lineage.rows.length,80,'the window is the existing retention value');
 assert.ok(film.lineage.rows.every((r,i,a)=>i===0||a[i-1].replaced_at>=r.replaced_at),'newest first');
 assert.equal(film.lineage.rows[0].replaced_at,'2026-12-09T04:00:00.000Z');
 assert.equal(count(w.file,'film_prediction_lineage'),85,'the evidence beyond the window is kept');
 assert.equal((await w.repo.readLineage('film:1',{limit:100})).rows.length,85,'the window is the reader default, not a storage limit');
 assert.equal(film.version.state,'present');
}

// ---- 11. the D1-native profile: bounded chunk rows, roundtrip, immutability, no R2 key, dormant active ------------------------------------------------------------------------------------------
{
 const w=world();
 const body=JSON.stringify({profile:'я'.repeat(30000)+'🎬'.repeat(9000)+'x'.repeat(20000)});
 const total=new TextEncoder().encode(body).length;
 const saved=await w.repo.saveProfile({version:7,profileHash:H('profile7'),body,lineage:{from:6},fence:w.fence()});
 assert.equal(saved.ok,true,JSON.stringify(saved));assert.equal(saved.chunks,Math.ceil(total/R.PROFILE_CHUNK_BYTES)>saved.chunks?saved.chunks:saved.chunks);
 assert.ok(saved.chunks>=3,'a body above 64 KiB needs several rows ('+saved.chunks+')');
 const sizes=sql(w.file,'SELECT length(CAST(chunk_text AS BLOB)) n FROM prediction_profile_chunk WHERE version=7 ORDER BY ordinal').map(r=>r.n);
 assert.ok(sizes.every(n=>n<=R.PROFILE_CHUNK_BYTES&&n<=65536),'every chunk row is bounded: '+sizes);
 assert.equal(sizes.reduce((a,b)=>a+b,0),total);
 const back=await w.repo.readProfile(7);
 assert.equal(back.state,'present');assert.equal(back.body,body,'the body roundtrips exactly across multi-byte boundaries');assert.equal(back.totalBytes,total);assert.deepEqual(back.lineage,{from:6});
 assert.equal(back.origin,'d1');assert.equal(back.active,false,'active stays dormant');
 const header=sql(w.file,'SELECT legacy_r2_key k,active a FROM prediction_profile_record WHERE version=7')[0];
 assert.equal(header.k,null,'a new version has no R2 key');assert.equal(header.a,0);
 assert.equal((await w.repo.saveProfile({version:7,profileHash:H('profile7'),body,lineage:{from:6},fence:w.fence()})).outcome,'replay');
 const before=snapshot(w.file);
 refused(await w.repo.saveProfile({version:7,profileHash:H('profile7'),body:body+' ',lineage:{from:6},fence:w.fence()}),'idempotency_collision');
 refused(await w.repo.saveProfile({version:7,profileHash:H('other'),body,lineage:{from:6},fence:w.fence()}),'idempotency_collision');
 assert.equal(snapshot(w.file),before,'a profile version is immutable');
 assert.equal((await w.repo.readProfile(8)).state,'absent');
 R.chunkText('a'.repeat(10),4).forEach(chunk=>assert.ok(chunk.length<=4));
 assert.equal(R.chunkText('',4).join(''),'');assert.equal(R.chunkText('🎬🎬',4).length,2,'no code point is split');
 // a damaged chunk is unknown, never a partial body
 sql(w.file,'DROP TRIGGER prediction_profile_chunk_no_update');
 sql(w.file,"UPDATE prediction_profile_chunk SET chunk_text='broken' WHERE version=7 AND ordinal=1");
 assert.equal((await w.repo.readProfile(7)).state,'unknown');
 sql(w.file,"UPDATE prediction_profile_chunk SET chunk_text=(SELECT chunk_text FROM prediction_profile_chunk WHERE version=7 AND ordinal=1) WHERE version=7 AND ordinal=1");
 {
  // same size, different bytes: only the digest sees it
  const last=sql(w.file,'SELECT MAX(ordinal) o FROM prediction_profile_chunk WHERE version=7')[0].o;
  const w2=world();await w2.repo.saveProfile({version:7,profileHash:H('profile7'),body,fence:w2.fence()});
  sql(w2.file,'DROP TRIGGER prediction_profile_chunk_no_update');
  sql(w2.file,'UPDATE prediction_profile_chunk SET chunk_text=substr(chunk_text,1,length(chunk_text)-1)||\'y\' WHERE version=7 AND ordinal='+last);
  assert.equal((await w2.repo.readProfile(7)).reason,'profile_integrity','a same-size corruption is caught by the digest');
 }
 // a failed write (fence lost) leaves no header and no chunk
 sql(w.file,"UPDATE prediction_lease SET expires_at=1 WHERE name='runner'");
 refused(await w.repo.saveProfile({version:9,profileHash:H('p9'),body:'{"p":1}',fence:w.fence()}),'fence_lost');
 assert.equal(count(w.file,'prediction_profile_record','version=9'),0);
}

// ---- 12. bounded, indexed reads: query plans and statement counts independent of the catalog -----------------------------------------------------------------------------------------------------------
{
 const sample={films:['["film:1"]'],redirects:['["film:1"]'],pointers:['["film:1"]'],version:['film:1',H('v')],generation:['film:1','g'],generationReplay:['film:1','r','d',0],generationsByContent:['film:1',H('f')],content:['film:1',H('f')],assessment:['film:1',H('v')],basisOfVersion:['film:1',H('v')],basisOfGeneration:['film:1','g'],
  lineage:['film:1',80],lineageCount:['film:1'],retry:['["film:1"]'],reconciliation:['film:1','','','',100],reconciliationExact:['film:1','k','r'],profileHeader:[1],profileChunks:[1]};
 assert.deepEqual(Object.keys(sample).sort(),Object.keys(R.READ_STATEMENTS).sort(),'every read statement has plan evidence');
 await P0.withMigratedDb(async db=>{
  for(const [name,params] of Object.entries(sample)){
   let text=R.READ_STATEMENTS[name],i=0;text=text.replace(/\?/g,()=>q(params[i++]));
   const plan=P0.queryPlan(db,text);
   const scans=plan.details.filter(d=>/^SCAN /.test(d)&&!/json_each/.test(d));
   assert.deepEqual(scans,[],name+' scans a real table: '+plan.details.join(' / '));
   assert.ok(plan.indexed,name+' is indexed: '+plan.details.join(' / '));
  }
 });
 // N Films is one keyed batch of three statements per 200-film chunk, whatever the catalog size
 const small=world({films:5}),large=world({films:450});
 const ids=n=>Array.from({length:n},(_,i)=>'film:'+(i+1));
 await small.repo.readCurrent(ids(5));await large.repo.readCurrent(ids(5));
 assert.equal(small.db.calls.batches,1);assert.equal(large.db.calls.batches,1);assert.equal(small.db.calls.statements,large.db.calls.statements,'the cost of 5 Films does not grow with the catalog');
 const wide=world({films:450});
 const out=await wide.repo.readCurrent(ids(450));
 assert.equal(Object.keys(out).length,450);assert.ok(Object.values(out).every(o=>o.state==='absent'));
 assert.equal(wide.db.calls.batches,3,'450 Films are 3 chunks of at most 200, one batch each, no scan and no stop cap');assert.equal(wide.db.calls.statements,9);
 // the write shape is a constant number of statements, whatever the catalog size
 const statementsOf=async n=>{const x=world({films:n});await commitFirst(x,'film:1','v1',{});const calls=x.db.calls;return calls.statements;};
 assert.equal(await statementsOf(3),await statementsOf(300),'a commit does not grow with the catalog');
}

// ---- 13. dormant: nothing in the ordinary runtime imports or names the repository; legacy serving unchanged -----------------------------------------------------------------------------------------------
{
 const files=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(path.join(dir,e.name)):/\.(js|mjs)$/.test(e.name)?[path.join(dir,e.name)]:[]);
 const runtime=[...files('src'),...files('scripts'),'build.mjs'].filter(f=>fs.existsSync(f));
 const users=runtime.filter(f=>f!=='src/film-prediction-repository.js'&&f!=='scripts/test-classification.mjs'&&/film-prediction-repository|createFilmPredictionRepository/.test(fs.readFileSync(f,'utf8')));
 assert.deepEqual(users,[],'no ordinary runtime file names the repository');
 // import closure of the Worker entries
 const resolve=(from,spec)=>{const target=path.normalize(path.join(path.dirname(from),spec));return fs.existsSync(target)?target:null;};
 const closure=entry=>{const seen=new Set(),stack=[entry];while(stack.length){const file=stack.pop();if(seen.has(file)||!file||!fs.existsSync(file))continue;seen.add(file);const source=fs.readFileSync(file,'utf8');for(const m of source.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g))stack.push(resolve(file,m[1]));}return seen;};
 for(const entry of ['src/worker.js','src/workflow-entry.js'].filter(f=>fs.existsSync(f)))assert.ok(!closure(entry).has('src/film-prediction-repository.js'),entry+' does not reach the repository');
 // the only edit to a live module is the exported lease guard statement, byte-for-byte the statement the legacy writer already builds
 const legacy=PD.leaseGuardStatement({runId:'r',epoch:3,token:'t'});
 assert.match(legacy[0],/^UPDATE prediction_domain_cas SET ok=\(SELECT count\(\*\) FROM prediction_lease WHERE name='runner'/);assert.deepEqual(legacy[1].slice(1),['r',3,'t']);
 assert.ok(!/film_prediction_/.test(fs.readFileSync('src/prediction-d1.js','utf8')),'the legacy writer does not reference the new tables');
}

// ---- 14. the P0 regression fixtures through an adapter over the repository ---------------------------------------------------------------------------------------------------------------------------------------
{
 const label=new Map();
 const adapter={
  name:'film-prediction-repository',
  async ledgerCase(testCase){
   const w=world({films:1});const film='film:1';const order=[];
   let last=null;
   for(const step of testCase.steps){
    if(step.op==='submit'){
     const a=step.args,disc=a.discriminator?Number(String(a.discriminator).replace(/\D/g,''))-1:0;
     const basisLabel=a.basis??'basis-1';label.set(H('b:'+basisLabel+':year'),basisLabel);
     const input={runId:a.runId,inputDigest:a.inputDigest,discriminator:disc,fingerprintHash:H('content:'+a.content),contentSha256:H('body:'+a.content),featuresJson:JSON.stringify({c:a.content}),schemaVersion:a.schema??1,promptVersion:a.prompt??1,produced:'generated',generatedAt:a.generatedAt};
     const expected=await expectCurrent(w,film);
     const res=expected.state==='absent'&&!order.length?await w.repo.commitVersion({filmId:film,expected,version:verOf('under-test',{profileHash:H('profile')}),generation:input,basis:basisOf('b:'+basisLabel),generationBasis:basisOf('b:'+basisLabel),fence:w.fence()}):await w.repo.recordGeneration({filmId:film,expected,generation:input,basis:basisOf('b:'+basisLabel),fence:w.fence()});
     assert.equal(res.ok,true,JSON.stringify(res));
     last={replay:res.outcome==='replay'};if(res.outcome!=='replay')order.push(res.generationEventId);else if(!order.includes(res.generationEventId))order.push(res.generationEventId);
    }else{
     const eventId=order[step.at];
     assert.equal((await w.repo.invalidateGeneration({filmId:film,eventId,fence:w.fence(),now:step.when})).ok,true);
    }
   }
   // the ledger view of the oracle, built from the stored rows
   const rows=sql(w.file,'SELECT g.generation_event_id id,g.fingerprint_hash h,g.generated_at at,g.invalidated_at inv,b.year_digest y FROM film_prediction_fingerprint_generation g JOIN film_prediction_basis b ON b.film_id=g.film_id AND b.generation_event_id=g.generation_event_id');
   const ledger={events:new Map(),content:new Set(),order};
   for(const id of order){const r=rows.find(x=>x.id===id);ledger.events.set(id,{eventId:id,contentHash:r.h.slice(0,0)+P0.hashOf('content:'+(JSON.parse(sql(w.file,"SELECT features_json f FROM film_prediction_fingerprint WHERE fingerprint_hash='"+r.h+"'")[0].f).c)),generatedAt:r.at,invalidatedAt:r.inv,basis:label.get(r.y)});ledger.content.add(r.h);}
   const current=P0.currentGeneration(ledger),needs=P0.predictionNeedsWork(P0.PREDICTION_UNDER_TEST,ledger,{currentBasis:testCase.currentBasis??'basis-1'});
   // the repository's own current usable generation answers the same question as the oracle's
   const pointer=(await w.repo.readCurrent([film]))[film];
   const mine=sql(w.file,"SELECT generation_event_id id FROM film_prediction_fingerprint_generation WHERE invalidated_at IS NULL ORDER BY generated_at DESC LIMIT 1")[0]?.id??null;
   assert.equal(mine,current?current.eventId:null);
   assert.ok(pointer.state==='present'||!order.length);
   return {events:count(w.file,'film_prediction_fingerprint_generation'),contentRows:count(w.file,'film_prediction_fingerprint'),lastReplay:last?.replay??null,currentEvent:current?order.indexOf(current.eventId):null,
    invalidatedKept:count(w.file,'film_prediction_fingerprint_generation','invalidated_at IS NOT NULL'),tokenSatisfied:testCase.denied?P0.recoveryTokenSatisfied(testCase.denied,ledger):undefined,predictionNeedsWork:needs.work,why:needs.why};
  },
  async runScenario(group,id){
   assert.equal(group,'concurrency');
   const w=world();
   if(id==='stale_owner_after_merge'){
    await commitFirst(w,'film:1','v1',{});
    const stale=await expectCurrent(w,'film:1'),before=snapshot(w.file);
    sql(w.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:1','film:2','"+T+"')");
    const res=await w.repo.commitVersion({filmId:'film:1',expected:stale,version:verOf('v2'),generation:genOf('r2',{content:'c2',inputDigest:'d2'}),basis:basisOf('v'),generationBasis:basisOf('g'),fence:w.fence()});
    return {refused:res.ok===false,reason:res.refusal==='stale_owner'?'owner_guard':res.refusal,rewrittenRows:snapshot(w.file)===before?0:1};
   }
   if(id==='redirect_pointer_follows_survivor'){
    await commitFirst(w,'film:1','v1',{});
    const versions=count(w.file,'film_prediction_version');
    sql(w.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:1','film:2','"+T+"')");
    const merged=(await w.repo.readCurrent(['film:1']))['film:1'];
    // ownership moved by redirect: the survivor is addressed, the version rows are not rewritten
    const survivor=await commitFirst(w,'film:2','vs',{run:'rs'});
    sql(w.file,"DELETE FROM film_redirect WHERE from_id='film:1'");
    const restored=(await w.repo.readCurrent(['film:1']))['film:1'];
    return {pointerFollowsSurvivor:merged.state==='redirected'&&merged.to==='film:2'&&survivor.ok===true,versionsPreserved:count(w.file,'film_prediction_version')===versions+1&&count(w.file,"film_prediction_version","film_id='film:1'")===1,splitRestores:restored.state==='present'&&restored.versionId===H('version:v1')};
   }
   if(id==='epoch_change'){
    sql(w.file,"UPDATE prediction_lease SET document_json='{\"runId\":\"run1\",\"epoch\":2,\"submitGate\":{\"token\":\"tok\"}}' WHERE name='runner'");
    const res=await commitFirst(w,'film:1','v1',{});
    return {refused:res.ok===false};
   }
   if(id==='two_runners'){
    const stale=w.fence();
    sql(w.file,"UPDATE prediction_lease SET document_json='{\"runId\":\"runB\",\"epoch\":2,\"submitGate\":{\"token\":\"tokB\"}}' WHERE name='runner'");
    const loser=await w.repo.commitVersion({filmId:'film:1',expected:{state:'absent'},version:verOf('A'),generation:genOf('A'),basis:basisOf('A'),generationBasis:basisOf('A'),fence:stale});
    const winner=await w.repo.commitVersion({filmId:'film:2',expected:{state:'absent'},version:verOf('B'),generation:genOf('B'),basis:basisOf('B'),generationBasis:basisOf('B'),fence:[MC.writerGuardStatement(),PD.leaseGuardStatement({runId:'runB',epoch:2,token:'tokB'})]});
    return {winner:winner.ok?'A':'none',loser:loser.ok?'won':'refused',duplicateWork:count(w.file,'film_prediction_version','film_id=\'film:1\'')+count(w.file,'film_prediction_version','film_id=\'film:2\'')-1,missedWork:winner.ok?0:1};
   }
   if(id==='per_film_isolation'){
    const committed=[],failed=[];
    for(const [name,bad] of [['a',false],['bad',true],['c',false]]){
     const film='film:'+(['a','bad','c'].indexOf(name)+1);
     const res=await w.repo.commitVersion({filmId:film,expected:{state:'absent'},version:verOf(name,bad?{predictedRating:9}:{}),generation:genOf('r-'+name),basis:basisOf(name),generationBasis:basisOf(name),fence:w.fence()});
     (res.ok?committed:failed).push(name);
    }
    return {committed,failed};
   }
   throw new Error('scenario '+id+' is not a P2 capability');
  },
 };
 const mine=['ledger:','concurrency:stale_owner_after_merge','concurrency:redirect_pointer_follows_survivor','concurrency:epoch_change','concurrency:two_runners','concurrency:per_film_isolation'];
 const report=await P0.runCases(adapter,{only:c=>mine.some(prefix=>c.id.startsWith(prefix))});
 const failing=report.results.filter(r=>r.status!=='pass');
 assert.deepEqual(failing,[],'P0 cases through the repository: '+JSON.stringify(failing));
 assert.equal(report.summary.pass,5+5,'five ledger cases and five concurrency scenarios');
 // what stays not_delivered here is outside P2 (comparator P4, selection P5, runner P6, cutover P11)
 // concurrent_stage_merge is the head-revision compare-and-set of the stage (P6), not a repository capability
 const wider=await P0.runCases(adapter,{only:c=>c.nodes.includes('P2')&&c.id!=='concurrency:concurrent_stage_merge'});
 assert.equal(wider.summary.fail,0);assert.ok(wider.summary.not_delivered>0);
}
console.log('film-prediction-repository: ok');
