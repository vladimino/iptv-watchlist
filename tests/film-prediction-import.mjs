// AIR-922 (ADR 0245 node P8, gap G1): offline proof of the LEASE-FREE historical import writer of the dormant P2 repository (src/film-prediction-repository.js: planHistoricalImport, importHistorical,
// composeImportPlans) on the REAL migration chain (0064 relational Predictions, 0068 migration control) through the sqlite D1 stand-in whose batch is one transaction. The input is what the real P4 comparator
// produces from explicit real-schema holder fixtures (the shapes the future loader G3 supplies). No production, no R2, no network, no model, no clock, no lease, no generated_with basis.
// 1. a decision becomes rows  2. replay, immutability and lineage  3. conflict and pointer transitions  4. fail-closed refusals, each leaving no row  5. atomic rollback, replay, no loss  6. retry or hold and the
// recovery mapping  7. exact fences and guards  8. statement and byte accounting  9. composition with the P8 acknowledgement in one batch  10. dormant.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as R from '../src/film-prediction-repository.js';
import * as Rec from '../src/film-prediction-reconciler.js';
import * as MC from '../src/prediction-migration-control.js';
import * as SB from '../src/prediction-shadow-backfill.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const H=label=>sha256Hex('p8g1:'+label);
const T='2026-12-10T10:00:00.000Z';
let tick=0;
const clock=()=>new Date(Date.parse('2026-12-10T12:00:00.000Z')+(tick++)*1000).toISOString();
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const TABLES=['film_prediction_fingerprint','film_prediction_fingerprint_generation','film_prediction_version','film_prediction_assessment','film_prediction_basis','film_prediction_pointer','film_prediction_lineage','film_prediction_reconciliation','film_prediction_retry'];
const snapshot=file=>JSON.stringify(TABLES.map(table=>[table,sql(file,'SELECT * FROM '+table+' ORDER BY 1,2,3')]));
const count=(file,table,where='1=1')=>sql(file,'SELECT COUNT(*) n FROM '+table+' WHERE '+where)[0].n;
const refused=(result,code,detail)=>{assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.refusal,code,JSON.stringify(result));if(detail!==undefined)assert.match(String(result.detail),detail instanceof RegExp?detail:new RegExp(detail));};

const opOf=(token,seed)=>SB.operationBinding({token,manifestDigest:H('manifest:'+seed),counts:{films:2,inventoried:4,recorded:4,unaccounted:0,fenced:0,unavailable:0},limits:{pageLimit:50,maxPages:100}});
const SOURCE={loaderVersion:1,inventoryDigest:'b'.repeat(64)};
function world({films=4,options={},repoOptions={},schema=Infinity}={}){
 const file=migrated(schema);
 sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+Array.from({length:films},(_,i)=>`('film:${i+1}',1,'Film ${i+1}','${T}')`).join(','));
 sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");sql(file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");sql(file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
 sql(file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1),aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1),recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1`);
 const db=d1Standin(file,options);
 const base=R.createFilmPredictionRepository(db,{now:clock,...repoOptions});
 // the fixture world's default observation is the G3 source pin its token carries (sections 11 override it explicitly); a key given explicitly, even `undefined`, is never defaulted
 const withSource=x=>({sourceObservation:SOURCE,...x,provider:x.provider&&typeof x.provider==='object'&&!('sourcePin' in x.provider)?{...x.provider,sourcePin:SOURCE}:x.provider});
 const repo={...base,planHistoricalImport:x=>base.planHistoricalImport(withSource(x)),importHistorical:x=>base.importHistorical(withSource(x))};
 // the shadow operation as the P8 token pins it, read from the live control row and both markers (the activation is on, as an authorized shadow phase is)
 const pin=(seed='op',tok={})=>{const c=sql(file,'SELECT activated_seq a,main_gen0 m,aux_gen0 x,recovery_rev0 r,fence_epoch e FROM prediction_migration_control WHERE id=1')[0];
  const body={version:SB.SHADOW_BACKFILL_VERSION,passId:'pass-'+seed,activatedSeq:c.a,baselines:{main:c.m,aux:c.x,recovery:c.r},counters:{main:0,aux:0,recovery:0},journalHigh:0,fenceEpoch:c.e,modes:{main:'d1',aux:'d1'},identityDigest:'a'.repeat(64),source:{loaderVersion:1,inventoryDigest:'b'.repeat(64)},...tok};
  return opOf({...body,digest:MC.digestOf(body)},seed);};
 const fence=(extra={},operation=pin())=>({control:{journalActive:true,operation:typeof operation==='string'?pin(operation):operation},...extra});
 const current=async film=>R.expectedFromOutcome((await repo.readCurrent([film]))[film]);
 const op=pin();
 return {file,db,repo,fence,pin,current,op};
}

// ---- real-schema holder fixtures (the typed input of the loader G3) ---------------------------------------------------------------------------------------------------------------------------------------
const FILM_KEYS={tmdb_6950:'film:1','21io':'film:1',ab12:'film:1',m77:'film:1',tmdb_9:'film:2'};
const resolve=key=>key in FILM_KEYS?{filmId:FILM_KEYS[key],fence:null}:{filmId:null,fence:'identity_unproven'};
// a stand-in assessor over the stored evidence map: more supported dimensions is a better, verified-structure quality
const assess=fingerprint=>{const e=fingerprint?.evidence;if(!e)return {status:'legacy'};const supported=Object.values(e).filter(Boolean).length;return {status:'evidenced',level:supported>=2?'high':'low',coverage:{keyApplicable:2,keySupported:supported,mechanicsSupported:supported}};};
const featuresOf=(content,schema=1)=>({content,kind:'fixture',fingerprintSchemaVersion:schema});
// `label` makes distinct holders; `content` the fingerprint content; `supported` the evidence strength; `rating` the outcome
function holder(key,{label=key,content='c-'+label,supported=1,rating=3.5,prob=0.45,confidence='medium',spelling='tmdb_6950',schema=1,prompt=1,eventId='ev-'+label,generatedAt=T,invalidatedAt=null,produced='generated',promptSource='recorded',assessment=undefined,profileHash=H('profile'),legacy=true,identityScheme='legacy_full_body'}={}){
 const features=featuresOf(content,schema);
 const evidence=Object.fromEntries(Array.from({length:Math.max(supported,0)},(_,i)=>['dim'+i,true]));
 // the body exactly as the legacy writeFingerprint stores it: features, the inline evidence and filmId, hashed whole (the same contract as the repository identity)
 const stored={...features,filmId:spelling,evidence},identity=identityScheme==='legacy_full_body'?R.fingerprintIdentityOf(stored):R.fingerprintIdentityOf({...features,filmId:spelling});
 const payload={predictedRating:rating,probability4Plus:prob,confidence,tasteProfileVersion:1,tasteProfileHash:profileHash,fingerprintPromptVersion:prompt,predictionPromptVersion:1,runId:'old-run-'+label,generatedAt:T,filmId:spelling,fingerprintHash:identity.fingerprintHash,fingerprintSchemaVersion:schema};
 const versionId=R.versionIdOf(payload);
 const body=identityScheme==='legacy_full_body'?{...stored,fingerprintHash:identity.fingerprintHash}:{...features,filmId:spelling,fingerprintHash:identity.fingerprintHash};
 // the shape the loader (G3) emits for an observed current occurrence: identity bound by the source format, importable, a typed unknown_legacy basis (never generated_with), the verified source object and the digest of its body
 const generation={eventId,contentHash:identity.fingerprintHash,schema,prompt,promptSource,produced,basis:'unknown_legacy',evidenceKind:'observed_current',identity:identityScheme,importable:true,importBlock:null,producedFields:null,generatedAt:produced==='unknown'?null:generatedAt,invalidatedAt,
  ...(identityScheme==='separated_evidence'?{evidence,evidenceDigest:sha256Hex(canonicalJson(evidence))}:{}),body,
  source:{objectKey:'enrichment/fingerprints/'+key+'.json',contentHash:sha256Hex(canonicalJson(body))},...(legacy?{legacyRecord:{filmId:spelling,fingerprintHash:identity.fingerprintHash,generatedAt:generatedAt,previous:null}}:{})};
 const version={versionId,payload,outcome:{predictedRating:rating,probability4Plus:prob,confidence},boundGeneration:eventId,compatible:true,predictionPromptVersion:1,tasteProfileHash:profileHash,source:{objectKey:'enrichment/predictions/'+key+'.json',contentHash:sha256Hex(canonicalJson(payload))},...(assessment!==undefined?{assessment}:{})};
 return {key,versions:[version],generations:[generation]};
}
const reconcile=(holders,film='film:1')=>Rec.reconcileHolders({film,holders},{resolve,assess});
const targetOfSet=set=>record=>set.recordKeys.has(record.kind+'\u0000'+record.holder+'\u0000'+record.ref)?(record.kind==='prediction'?{versionId:record.ref}:{generationEventId:record.ref}):null;
const spellingsOf=film=>Object.entries(FILM_KEYS).filter(([,id])=>id===film).map(([key])=>key);
// a pointer that was written by ANOTHER writer (the D1-native runner): the Film has a current version but no historical reconciliation observations
const otherWriter=w=>{sql(w.file,'DROP TRIGGER film_prediction_reconciliation_no_delete');sql(w.file,'DELETE FROM film_prediction_reconciliation');};
const providerOf=(result=null)=>({recompute:async({film,holders})=>result??reconcile(holders,film)});
const input=async(w,holders,{film='film:1',expected,out=null,control,identity,provider,fence=w.fence()}={})=>{out??=reconcile(holders,film);return {filmId:film,expected:expected??await w.current(film),holders,reconciled:out,controlRecords:control,identity:identity??{spellings:spellingsOf(film)},provider:provider??providerOf(),fence};};
const run=async(w,holders,opts={})=>w.repo.importHistorical(await input(w,holders,opts));
const basisRows=file=>count(file,'film_prediction_basis');

// ---- 1. a decision becomes rows: one canonical Film, immutable provenance, exact binding, no fabricated basis ------------------------------------------------------------------------------------------------
{
 const w=world();
 const single=holder('tmdb_6950',{supported:2});
 const out=reconcile([single]);
 assert.equal(out.result.outcome,'chosen');
 const set=R.historicalImportSetOf({filmId:'film:1',holders:[single],reconciled:out,identity:{spellings:spellingsOf('film:1')}});
 assert.equal(set.ok,true);assert.equal(set.versions.length,1);assert.equal(set.generations.length,1);assert.deepEqual(set.evidenceOnly,[]);
 const result=await w.repo.importHistorical(await input(w,[single],{out}));
 assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.outcome,'committed');assert.equal(result.wrote,true);
 assert.equal(result.decision.versionId,single.versions[0].versionId);
 const read=await w.repo.readFilm('film:1');
 assert.equal(read.current.state,'present');assert.equal(read.current.versionId,single.versions[0].versionId,'the pointer names the chosen version');
 assert.equal(read.current.boundGenerationId,'ev-tmdb_6950','the generation it was ORIGINALLY bound to');assert.equal(read.current.currentGenerationId,'ev-tmdb_6950');
 assert.equal(read.version.state,'present','payload digest and identity verify on read');assert.deepEqual(read.version.payload,single.versions[0].payload,'the historical payload is stored without rewriting a spelling');
 assert.equal(read.version.row.payload_sha256,read.version.versionId,'canonical text: the digest is the identity');
 // the generation is an IMPORT occurrence: no run, no input digest, the provenance the source proved, the verbatim legacy record and the evidence map
 const g=sql(w.file,"SELECT * FROM film_prediction_fingerprint_generation WHERE film_id='film:1'")[0];
 assert.equal(g.origin,'legacy_import');assert.equal(g.run_id,null);assert.equal(g.input_digest,null);assert.equal(g.discriminator,0);assert.equal(g.produced,'generated');assert.equal(g.generated_at,T);assert.equal(g.prompt_version_source,'recorded');
 assert.deepEqual(JSON.parse(g.legacy_record_json),single.generations[0].legacyRecord);assert.deepEqual(JSON.parse(g.evidence_json),single.generations[0].body.evidence);
 assert.equal(JSON.parse(sql(w.file,"SELECT features_json f FROM film_prediction_fingerprint WHERE film_id='film:1'")[0].f).fingerprintHash,single.generations[0].contentHash,'the content row carries its verified identity');
 // no fabricated basis, lease or run: the observed baseline is P10 and generated_with is never invented
 assert.equal(basisRows(w.file),0,'no generated_with basis is fabricated');assert.equal(count(w.file,'film_prediction_retry'),0);
 // every comparator record is one reconciliation row whose target exists; the rows equal the comparator's own row builder for those targets
 const rows=sql(w.file,'SELECT * FROM film_prediction_reconciliation ORDER BY historical_key,version_ref');
 assert.equal(rows.length,out.records.length,'parity by record: one row per stored entry');
 const mine=R.importReconciliationRowsOf(set,out),theirs=Rec.reconciliationRowsOf(out,{targetOf:targetOfSet(set)});
 assert.deepEqual(theirs.pending,[]);assert.equal(canonicalJson(mine),canonicalJson(theirs.rows),'the writer rows equal the comparator row builder for the same proven targets');
 const pr=rows.find(r=>r.kind==='prediction'),fp=rows.find(r=>r.kind==='fingerprint');
 assert.equal(pr.version_id,single.versions[0].versionId);assert.equal(pr.classification,'chosen_current');assert.equal(pr.source_object_key,'enrichment/predictions/tmdb_6950.json');assert.equal(pr.content_hash,single.versions[0].source.contentHash,'the observed source body hash stays separate from the reference');
 assert.equal(fp.generation_event_id,'ev-tmdb_6950');assert.equal(fp.classification,'chosen_current');assert.equal(fp.historical_key,'tmdb_6950');
 // the stored version is bound exactly and later usable by the ordinary reads
 assert.equal(sql(w.file,"SELECT run_id,generated_at,profile_version,prediction_prompt_version FROM film_prediction_version WHERE film_id='film:1'")[0].run_id,'old-run-tmdb_6950','the historical run id is a fact of the payload, not a lease');
}

// ---- 2. replay, immutability, lineage: duplicate, equivalent and dominated outcomes ------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const sparse=holder('tmdb_6950',{label:'sparse',supported:1,rating:2,prob:0.2,confidence:'low'}),rich=holder('21io',{label:'rich',supported:2,rating:4,prob:0.7,confidence:'high'});
 // a third spelling whose stored body was altered after the fact: its hash no longer names the body, so it is unproven evidence with no relational owner
 const ghost=holder('ab12',{label:'ghost',supported:2,rating:4,prob:0.7,confidence:'high'});ghost.versions[0].payload={...ghost.versions[0].payload,predictedRating:5};ghost.versions[0].outcome={...ghost.versions[0].outcome,predictedRating:5};
 // an exact duplicate of the rich version stored under another key (the same canonical payload and occurrence): one row, never a second one
 const twin=holder('m77',{label:'rich',supported:2,rating:4,prob:0.7,confidence:'high',eventId:'ev-rich'});
 const holders=[sparse,rich,ghost,twin];
 const out=reconcile(holders);
 assert.equal(out.result.outcome,'chosen');assert.equal(out.result.pointer.predictionVersion,rich.versions[0].versionId,'the evidenced version dominates');
 const first=await w.repo.importHistorical(await input(w,holders,{out}));
 assert.equal(first.ok,true,JSON.stringify(first));
 const lin=sql(w.file,'SELECT version_id,reason,detail_json FROM film_prediction_lineage');
 assert.deepEqual(lin.map(l=>[l.version_id,l.reason]),[[sparse.versions[0].versionId,'reconciled_dominated']],'the dominated version is lineage with the comparator reason; the chosen one and its twin are not');
 assert.equal(JSON.parse(lin[0].detail_json).comparatorVersion,1);assert.deepEqual(JSON.parse(lin[0].detail_json).historicalKeys,['tmdb_6950']);
 assert.equal(count(w.file,'film_prediction_version'),2,'two versions: the duplicate and the unproven one are not rows');
 assert.equal(count(w.file,'film_prediction_fingerprint_generation'),3,'three occurrences: a generation is imported even when its version is unproven (its content verifies on its own); the twin shares one');
 const rows=sql(w.file,'SELECT historical_key k,kind,classification c,version_id v,generation_event_id g,reason FROM film_prediction_reconciliation ORDER BY historical_key,kind');
 const ghostRow=rows.find(r=>r.k==='ab12'&&r.kind==='prediction');
 assert.deepEqual([ghostRow.c,ghostRow.v,ghostRow.reason],['unproven',null,'unproven'],'unproven evidence is stored with a null target, no owner is invented');
 assert.equal(rows.filter(r=>r.k==='m77').length,2,'the twin spelling keeps its own evidence rows');
 assert.equal(rows.find(r=>r.k==='m77'&&r.kind==='prediction').v,rich.versions[0].versionId,'and they point at the one stored version');
 const before=snapshot(w.file);
 // replay: nothing is written and the result says so
 const again=await w.repo.importHistorical(await input(w,holders,{out}));
 assert.equal(again.ok,true);assert.equal(again.outcome,'replay');assert.equal(again.wrote,false);assert.deepEqual(again.statements,[]);assert.equal(snapshot(w.file),before,'a replay is a no-op');
 assert.ok(again.accounting.reused.version===2&&again.accounting.reused.reconciliation===out.records.filter(r=>!r.classification.startsWith('fenced:')).length);
 // immutability: a different fact under an existing identity is a collision and leaves everything intact
 sql(w.file,'DROP TRIGGER film_prediction_version_no_update');
 sql(w.file,`UPDATE film_prediction_version SET confidence='low' WHERE film_id='film:1' AND version_id=${q(rich.versions[0].versionId)}`);
 const drifted=await w.repo.importHistorical(await input(w,holders,{out}));
 refused(drifted,'idempotency_collision','version');
 // lineage is immutable: another class for the same dominated version is a collision, never a rewrite
 sql(w.file,`UPDATE film_prediction_version SET confidence='high' WHERE film_id='film:1' AND version_id=${q(rich.versions[0].versionId)}`);
 sql(w.file,'DROP TRIGGER film_prediction_lineage_no_update');
 sql(w.file,"UPDATE film_prediction_lineage SET reason='stale_vs_compatible' WHERE film_id='film:1'");
 refused(await w.repo.importHistorical(await input(w,holders,{out})),'idempotency_collision','lineage');
}

// ---- 3. conflict, pointer transitions and the independent current generation ------------------------------------------------------------------------------------------------------------------------------
{
 // two incomparable maxima with a material disagreement are C3a: every maximum is conflict evidence and the pointer is a typed conflict
 const w=world();
 const a=holder('tmdb_6950',{label:'a',supported:0,rating:2,prob:0.2,confidence:'low'}),b=holder('21io',{label:'b',supported:0,rating:5,prob:0.9,confidence:'high'});
 const out=reconcile([a,b]);
 assert.equal(out.result.outcome,'unresolvable');
 const res=await w.repo.importHistorical(await input(w,[a,b],{out}));
 assert.equal(res.ok,true,JSON.stringify(res));
 const cur=(await w.repo.readCurrent(['film:1']))['film:1'];
 assert.equal(cur.state,'conflict');assert.equal(cur.reason,R.IMPORT_CONFLICT_REASON);assert.equal(cur.currentGenerationId,null,'no usable independent generation is claimed');
 assert.deepEqual(sql(w.file,'SELECT reason FROM film_prediction_lineage ORDER BY version_id').map(r=>r.reason),['conflict_evidence','conflict_evidence']);
 assert.equal(count(w.file,'film_prediction_version'),2,'both maxima are stored as evidence');
 // the same decision again is a replay, another conflict reason is not silently rewritten
 assert.equal((await w.repo.importHistorical(await input(w,[a,b],{out}))).outcome,'replay');
 // a later reconciliation that resolves it (new evidence) moves the conflict pointer to the chosen version
 const better=holder('m77',{label:'c',supported:2,rating:4,prob:0.7,confidence:'high'});
 const out2=reconcile([a,b,better]);
 assert.equal(out2.result.outcome,'chosen');
 // the earlier conflict evidence rows keep their immutable class; the chosen one is new
 const moved=await w.repo.importHistorical(await input(w,[a,b,better],{out:out2}));
 // a and b are now dominated by the evidenced candidate: their lineage class changed (conflict_evidence -> reconciled_dominated), which immutable lineage refuses
 refused(moved,'idempotency_collision','lineage');
 assert.equal((await w.repo.readCurrent(['film:1']))['film:1'].state,'conflict','a refused transition changes nothing');
 // present -> chosen of another version: the replaced version gets a typed superseded lineage row in the same batch
 const w2=world();
 const old=holder('tmdb_6950',{label:'old',supported:1,rating:2,prob:0.2,confidence:'low'});
 assert.equal((await run(w2,[old])).ok,true);
 otherWriter(w2);
 const fresh=holder('21io',{label:'new',supported:2,rating:4,prob:0.7,confidence:'high',content:'c-new'});
 const outNew=reconcile([fresh]);   // the old holder is gone from the source: the new decision knows only the new version
 const step=await w2.repo.importHistorical(await input(w2,[fresh],{out:outNew}));
 assert.equal(step.ok,true,JSON.stringify(step));
 assert.equal((await w2.repo.readCurrent(['film:1']))['film:1'].versionId,fresh.versions[0].versionId);
 const sup=sql(w2.file,'SELECT version_id v,reason,detail_json d FROM film_prediction_lineage');
 assert.deepEqual(sup.map(r=>[r.v,r.reason]),[[old.versions[0].versionId,'superseded']]);assert.equal(JSON.parse(sup[0].d).replacedBy,fresh.versions[0].versionId);
 // a conflict pointer resolves to a chosen version; present -> conflict keeps the replaced version as conflict evidence
 const w3=world();
 const c1=holder('tmdb_6950',{label:'c1',supported:0,rating:2,prob:0.2,confidence:'low'}),c2=holder('21io',{label:'c2',supported:0,rating:5,prob:0.9,confidence:'high'});
 const conflict=reconcile([c1,c2]);
 assert.equal((await w3.repo.importHistorical(await input(w3,[c1,c2],{out:conflict}))).ok,true);
 const sole=holder('m77',{label:'solo',supported:0,rating:3,prob:0.4,confidence:'medium'});
 const w4=world();
 assert.equal((await run(w4,[sole])).ok,true);
 const outConflict=reconcile([sole,c1,c2]);
 assert.equal(outConflict.result.outcome,'unresolvable');
 // G5 stop: when the Film HAS historical observation rows, a later decision that re-classifies a recorded source cannot be durably re-stated; the plan is BLOCKED, never composable, never committed
 const wb=world();
 assert.equal((await run(wb,[sole])).ok,true);
 const blocked=await wb.repo.planHistoricalImport(await input(wb,[sole,c1,c2],{out:outConflict}));
 assert.equal(blocked.ok,false);assert.equal(blocked.refusal,'plan_blocked');assert.equal(blocked.blocked,true);assert.match(blocked.detail,/reconciliation_decision_changed/);assert.ok(blocked.decisionChanged.length>0);
 assert.throws(()=>R.composeImportPlans([blocked],{operation:wb.op}),/plan_blocked/);
 const heldSnapshot=snapshot(wb.file);
 assert.equal((await wb.repo.importHistorical(await input(wb,[sole,c1,c2],{out:outConflict}))).refusal,'plan_blocked');assert.equal(snapshot(wb.file),heldSnapshot,'a blocked plan writes nothing');
 otherWriter(w4);
 const toConflict=await w4.repo.importHistorical(await input(w4,[sole,c1,c2],{out:outConflict}));
 assert.equal(toConflict.ok,true,JSON.stringify(toConflict));
 assert.equal(count(w4.file,'film_prediction_reconciliation',"historical_key='m77' AND classification='lineage'")>0,true,'the observation rows of the new decision are recorded');
 // but another SOURCE under the same historical reference is a collision
 sql(w4.file,'DROP TRIGGER film_prediction_reconciliation_no_update');
 sql(w4.file,"UPDATE film_prediction_reconciliation SET source_object_key='other/key.json' WHERE historical_key='m77' AND kind='prediction'");
 refused(await w4.repo.importHistorical(await input(w4,[sole,c1,c2],{out:outConflict,expected:await w4.current('film:1')})),'idempotency_collision','reconciliation_source');
 const after=(await w4.repo.readCurrent(['film:1']))['film:1'];
 assert.equal(after.state,'conflict');assert.equal(after.currentGenerationId,'ev-solo','the independent current generation is kept by the move to conflict');
 assert.equal(sql(w4.file,`SELECT reason FROM film_prediction_lineage WHERE version_id=${q(sole.versions[0].versionId)}`)[0].reason,'conflict_evidence');
 // an unproven decision stores evidence only and never touches the pointer
 const w5=world();
 const bad=holder('tmdb_6950',{label:'bad'});bad.versions[0].payload={...bad.versions[0].payload,predictedRating:1};bad.versions[0].outcome={...bad.versions[0].outcome,predictedRating:1};
 const outBad=reconcile([bad]);
 assert.equal(outBad.result.outcome,'unproven');
 const evid=await w5.repo.importHistorical(await input(w5,[bad],{out:outBad}));
 assert.equal(evid.ok,true,JSON.stringify(evid));
 assert.equal((await w5.repo.readCurrent(['film:1']))['film:1'].state,'absent');assert.equal(count(w5.file,'film_prediction_version'),0);assert.equal(count(w5.file,'film_prediction_fingerprint_generation'),1,'its generation verifies on its own and is imported without a pointer');
 assert.ok(count(w5.file,'film_prediction_reconciliation')>0);
}

// ---- 4. fail-closed refusals: each one leaves no row ------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const base=holder('tmdb_6950',{supported:2});
 const out=reconcile([base]);
 const empty=snapshot(w.file);
 // the provider echoes the decision it is handed (a provider that trusts the forgery) so each refusal below is the WRITER's own independent verification; the real recompute is exercised in the tamper test after the loop
 const tryImport=async(holders,opts)=>{const result=await w.repo.importHistorical(await input(w,holders,{...opts,provider:opts?.provider??(opts?.out?providerOf(opts.out):undefined)}));assert.equal(snapshot(w.file),empty,'a refusal leaves no row');return result;};
 const clone=value=>JSON.parse(JSON.stringify(value));
 // unavailable: duplicate holder keys are an inconsistent inventory, the comparator answers unavailable and nothing is imported
 const dup=reconcile([base,clone(base)]);
 assert.equal(dup.result.outcome,'unavailable');
 refused(await tryImport([base,clone(base)],{out:dup}),'import_unavailable');
 // fenced source: a holder whose key proves no Film is never adopted or stored; the Film still imports its own records
 const fencedHolder=holder('zzz',{label:'zzz',supported:2});
 const withFenced=reconcile([base,fencedHolder]);
 assert.equal(withFenced.records.filter(r=>r.classification.startsWith('fenced:')).length,2);
 const wf=world();
 const ok=await wf.repo.importHistorical(await input(wf,[base,fencedHolder],{out:withFenced}));
 assert.equal(ok.ok,true,JSON.stringify(ok));assert.equal(ok.fenced.length,2,'the fenced records are reported, not stored');
 assert.equal(count(wf.file,'film_prediction_reconciliation',"historical_key='zzz'"),0);assert.equal(count(wf.file,'film_prediction_version'),1);
 // the facts changed after the decision: a stored body edited, or a record dropped, refuses the whole import
 const edited=clone(base);edited.generations[0].body.content='tampered';
 refused(await tryImport([edited],{out}),'import_facts_changed');
 refused(await tryImport([base],{out:{...out,records:out.records.slice(1)}}),'import_facts_changed','records_do_not_cover_inventory');
 // a forged integrity or class cannot smuggle a fact the importer itself checks: the version identity, the fingerprint identity, the binding and the Film are re-verified from the bodies
 const forge=(mutate,refusalDetail)=>{
  const holders=[clone(base)];mutate(holders[0]);
  const forged=clone(out);
  for(const r of forged.records){const entry=r.kind==='prediction'?holders[0].versions[0]:holders[0].generations[0];r.factDigest=sha256Hex(canonicalJson(entry));
   // a forger who re-derives the digest still has to make the record's claims agree with the entry; the tamper cases below keep them in step so each refusal is the one it names
   if(r.kind==='prediction'){if(r.outcome!==undefined)r.outcome=entry.outcome;r.boundGeneration=entry.boundGeneration;}else for(const f of ['contentHash','schema','prompt','produced','generatedAt','invalidatedAt'])r[f]=entry[f];}
  return [holders,forged,refusalDetail];
 };
 for(const [name,mutate,detail] of [
  ['the payload no longer names the version id',h=>{h.versions[0].payload.predictedRating=3;h.versions[0].outcome.predictedRating=3;},'version_identity_mismatch'],
  ['the fingerprint body no longer names its hash',h=>{h.generations[0].body.content='other';},'fingerprint_identity_mismatch'],
  ['the payload names another fingerprint than the bound occurrence',h=>{h.versions[0].payload.fingerprintHash=H('elsewhere');h.versions[0].versionId=R.versionIdOf(h.versions[0].payload);},'payload_fingerprint'],
  ['a payload spelling of another canonical Film is a mixed identity',h=>{h.versions[0].payload.filmId='film:2';h.versions[0].versionId=R.versionIdOf(h.versions[0].payload);},'mixed_identity'],
  ['a proof-only version has no body to store',h=>{h.versions[0].proof={};delete h.versions[0].payload;},'payload_required'],
  ['the prompt stamp source is not stated',h=>{delete h.generations[0].promptSource;},'prompt_version_source'],
  ['known provenance without its stamp',h=>{h.generations[0].generatedAt=null;},'generation_provenance_incomplete'],
  ['a rating that is not a half step cannot be a column',h=>{h.versions[0].payload.predictedRating=3.3;h.versions[0].outcome.predictedRating=3.3;h.versions[0].versionId=R.versionIdOf(h.versions[0].payload);},'outcome_invalid'],
  ['no body for the bound occurrence',h=>{delete h.generations[0].body;},'generation_body_missing'],
 ]){
  const [holders,forged,d]=forge(mutate,detail);
  // keep every record bound to the version id the forged entry now has
  for(const r of forged.records)if(r.kind==='prediction')r.ref=holders[0].versions[0].versionId;
  forged.result={...forged.result,pointer:{...forged.result.pointer,predictionVersion:holders[0].versions[0].versionId}};
  refused(await tryImport(holders,{out:forged}),'chosen_not_importable',d);
 }
 // the decision must describe THESE facts: a record whose claimed source, binding or outcome is not the stored entry's is refused even though its digest is a real one
 for(const [name,mutate,detail] of [
  ['a record claiming another source',r=>{r.source={objectKey:'enrichment/predictions/elsewhere.json',contentHash:H('x')};},'record_source'],
  ['a generation record claiming another prompt',r=>{if(r.kind==='generation')r.prompt=2;},'record_prompt'],
  ['a version record claiming another bound generation',r=>{if(r.kind==='prediction')r.boundGeneration='ev-other';},'record_boundGeneration'],
 ]){
  const forged=clone(out);for(const r of forged.records)mutate(r);
  refused(await tryImport([base],{out:forged}),'import_facts_changed',detail);
 }
 // the decision is RECOMPUTED by the injected comparator at the trusted seam: a consistently altered classification and pointer (digests, claims and class facts all intact) is not what P4 produces for these holders
 {
  const alt=clone(out);alt.result={...alt.result,outcome:'unproven',pointer:null};for(const r of alt.records)if(r.kind==='prediction')r.classification='unproven';
  refused(await tryImport([base],{out:alt,provider:providerOf()}),'import_decision_mismatch','recomputed');
  refused(await w.repo.importHistorical({...await input(w,[base],{out}),provider:undefined}),'invalid_input','provider_required');
  refused(await w.repo.importHistorical({...await input(w,[base],{out}),identity:undefined}),'invalid_input','identity_spellings_required');
 }
 // the legacy body names its Film: a body of another Film (not a spelling the pinned identity resolved to this one) is refused, never imported
 {const fh=holder('tmdb_6950',{label:'fh',supported:2,spelling:'ab12'});
  refused(await tryImport([fh],{out:reconcile([fh]),identity:{spellings:['tmdb_6950']}}),'chosen_not_importable','generation_foreign_film');}
 // holder membership: a non-fenced record from a historical spelling the resolver did not prove to be this Film is refused; a typed holder source problem is never imported over
 refused(await tryImport([base],{out,identity:{spellings:['some_other_key']}}),'import_source_inconsistent','holder_foreign_film');
 refused(await tryImport([{...base,sourceProblems:[{code:'fingerprint_hash_mismatch'}]}],{out}),'import_source_inconsistent','holder_source_problem');
 // the loader's own typed disposition is authoritative and fail-closed: an evidence-only occurrence is never stored, a fabricated basis, an unbound or tampered source digest, a missing identity scheme are refused
 for(const [name,mutate,detail] of [
  ['importable false',g=>{g.importable=false;g.importBlock='evidence_only_first_record';},'generation_not_importable'],
  ['importable absent',g=>{delete g.importable;},'generation_not_importable'],
  ['generated_with basis',g=>{g.basis='generated_with';},'generation_basis'],
  ['first immutable record kind',g=>{g.evidenceKind='first_immutable_record';},'generation_evidence_kind'],
  ['no identity scheme',g=>{delete g.identity;},'fingerprint_identity_required'],
  ['unknown identity scheme',g=>{g.identity='whatever';},'fingerprint_identity_required'],
  ['source digest of another body',g=>{g.source={...g.source,contentHash:H('other')};},'generation_source_digest'],
  ['source object key missing',g=>{g.source={contentHash:g.source.contentHash};},'generation_source_digest'],
  ['separate evidence beside the legacy body',g=>{g.evidence={...g.body.evidence};},'evidence_unverified'],
  ['different separate evidence beside the legacy body',g=>{g.evidence={other:true};},'evidence_mismatch'],
 ]){
  const tampered=holder('tmdb_6950',{label:'t-'+name.replace(/\W/g,''),supported:2});mutate(tampered.generations[0]);
  const wt=world(),refusedOut=await run(wt,[tampered]);
  assert.equal(count(wt.file,'film_prediction_fingerprint_generation'),0,name+': never stored as an occurrence');assert.equal(count(wt.file,'film_prediction_pointer'),0,name);
  // either the writer refuses the chosen binding with the typed reason, or the comparator itself already leaves the record unproven (evidence only, an observation row, no occurrence, no pointer)
  assert.ok(refusedOut.ok===false?new RegExp(detail).test(JSON.stringify(refusedOut)):refusedOut.decision.outcome==='unproven',name+': '+JSON.stringify(refusedOut).slice(0,160));
 }
 // separated evidence: the map is consumed only with the verified digest of exactly that map
 {const sep=holder('tmdb_6950',{label:'sepok',supported:2,identityScheme:'separated_evidence'});
  const ws=world(),okSep=await run(ws,[sep]);assert.equal(okSep.ok,true,JSON.stringify(okSep));
  const bad=holder('tmdb_6950',{label:'sepbad',supported:2,identityScheme:'separated_evidence'});bad.generations[0].evidenceDigest=H('wrong');
  const wb2=world(),badOut=await run(wb2,[bad]);assert.ok(badOut.ok===false||badOut.decision.outcome==='unproven');assert.equal(count(wb2.file,'film_prediction_pointer'),0);assert.equal(count(wb2.file,'film_prediction_fingerprint_generation'),0);}
 // a decision that does not name the rows it came with
 refused(await tryImport([base],{out:{...clone(out),result:{...out.result,pointer:{...out.result.pointer,predictionVersion:H('other')}}}}),'import_decision_mismatch');
 refused(await tryImport([base],{out:{...clone(out),result:{...out.result,outcome:'unproven',pointer:null}}}),'import_decision_mismatch');
 refused(await tryImport([base],{out:{...clone(out),records:out.records.map(r=>r.kind==='prediction'?{...r,classification:'weird'}:r)}}),'import_classification_invalid');
 refused(await tryImport([base],{out:{...clone(out),records:out.records.map(r=>r.kind==='prediction'?{...r,integrity:'hash_mismatch'}:r)}}),'import_integrity_not_ok');
 // a stale owner and a moved pointer
 sql(w.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:1','film:2','2026-12-10T00:00:00.000Z')");
 refused(await tryImport([base],{out,expected:{state:'absent'}}),'stale_owner');
 refused(await w.repo.importHistorical(await input(w,[base],{film:'film:9',out:reconcile([base],'film:9'),identity:{spellings:['tmdb_6950']},expected:{state:'absent'}})),'stale_owner','unknown_film');
 const w2=world();
 const raced=await input(w2,[base],{out});
 assert.equal((await run(w2,[base],{out})).ok,true);
 refused(await w2.repo.importHistorical({...raced,expected:{state:'absent'}}),'pointer_moved');
 // a legal-looking pointer with another current generation is also stale
 refused(await w2.repo.importHistorical({...raced,expected:{state:'present',versionId:base.versions[0].versionId,currentGenerationId:'ev-nope'}}),'pointer_moved');
 // collisions with stored evidence: the same occurrence id with another body, the same content row with other bytes
 const w3=world();
 assert.equal((await run(w3,[base],{out})).ok,true);
 sql(w3.file,'DROP TRIGGER film_prediction_generation_invalidate_only');
 sql(w3.file,"UPDATE film_prediction_fingerprint_generation SET prompt_version=2,schema_version=1 WHERE film_id='film:1'");
 refused(await w3.repo.importHistorical(await input(w3,[base],{out,expected:await w3.current('film:1')})),'idempotency_collision','generation');
 // G5-A: a version that was lineage MAY become current again (the lineage row is immutable history). Without the decision-history table the changed decision of its source is still the typed block.
 const w4=world();
 const low=holder('tmdb_6950',{label:'low',supported:1,rating:2,prob:0.2,confidence:'low'}),high=holder('21io',{label:'high',supported:2,rating:4,prob:0.7,confidence:'high'});
 assert.equal((await run(w4,[low,high])).ok,true);
 const reversed=reconcile([low]);
 const back=await w4.repo.planHistoricalImport(await input(w4,[low],{out:reversed}));
 refused(back,'plan_blocked',/reconciliation_decision_changed/);
}

// ---- 4b. G5-A: immutable version, current disposition, append-only decisions ------------------------------------------------------------------------------------------------------------------------------------
{
 const staged=fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname),'..','migrations','staged','film-prediction-reconciliation-decision.sql'),'utf8');
 const gworld=()=>{const w=world({repoOptions:{decisionHistory:true}});if(!sql(w.file,"SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_reconciliation_decision'")[0].n)sql(w.file,staged);return w;};
 const low=holder('tmdb_6950',{label:'low',supported:1,rating:2,prob:0.2,confidence:'low'}),high=holder('21io',{label:'high',supported:2,rating:4,prob:0.7,confidence:'high'});
 const versionOf=h=>h.versions[0].versionId;
 const pointer=w=>sql(w.file,"SELECT version_id v FROM film_prediction_pointer WHERE film_id='film:1'")[0]?.v;
 const decisions=w=>sql(w.file,'SELECT historical_key k,decision_seq n,classification c FROM film_prediction_reconciliation_decision ORDER BY historical_key,decision_seq').map(r=>r.k+'#'+r.n+':'+r.c);
 // A -> B -> A: the dominated version wins again under the unchanged comparator, no regeneration, provenance rows untouched
 const w=gworld();
 assert.equal((await run(w,[low,high])).ok,true);                       // B (high) is current, A (low) is lineage
 assert.equal(pointer(w),versionOf(high));
 const versions=count(w.file,'film_prediction_version'),generations=count(w.file,'film_prediction_fingerprint_generation'),obs=sql(w.file,'SELECT * FROM film_prediction_reconciliation ORDER BY 1,2,3');
 const second=await run(w,[low],{out:reconcile([low])});
 assert.equal(second.ok,true,JSON.stringify(second));assert.equal(pointer(w),versionOf(low),'the displaced proven version wins again');
 assert.equal(count(w.file,'film_prediction_version'),versions,'no regeneration');assert.equal(count(w.file,'film_prediction_fingerprint_generation'),generations);
 assert.deepEqual(sql(w.file,'SELECT * FROM film_prediction_reconciliation ORDER BY 1,2,3').filter(r=>r.historical_key==='tmdb_6950'||r.historical_key==='21io').length,obs.length,'first observations are never rewritten');
 assert.ok(decisions(w).length>0,'the later decisions are appended');
 // the non-current history excludes the version the pointer holds (derived, not rewritten)
 const lin=await w.repo.readLineage('film:1');assert.ok(!lin.rows.some(r=>r.version_id===versionOf(low)),'the current version is not reported as non-current');assert.equal(lin.total,count(w.file,'film_prediction_lineage',"version_id<>'"+versionOf(low)+"'"));
 // replay identity: the same decision again composes to guards, writes nothing and appends nothing
 const before=decisions(w),beforeSnap=snapshot(w.file);
 const replay=await run(w,[low],{out:reconcile([low])});
 assert.equal(replay.ok,true);assert.equal(replay.outcome,'replay');assert.deepEqual(decisions(w),before);assert.equal(snapshot(w.file),beforeSnap);
 // ...and back to B again (repeated displacement): the sequence keeps counting, the pointer follows the comparator
 const third=await run(w,[low,high]);
 assert.equal(third.ok,true,JSON.stringify(third));assert.equal(pointer(w),versionOf(high));
 assert.ok(Math.max(...sql(w.file,'SELECT decision_seq n FROM film_prediction_reconciliation_decision').map(r=>r.n))>=2,'a repeated displacement appends again');
 // the decision log is append-only even against a direct writer, and its sequence has no gap
 assert.throws(()=>sql(w.file,"UPDATE film_prediction_reconciliation_decision SET reason='x'"),/film_prediction_immutable/);
 assert.throws(()=>sql(w.file,'DELETE FROM film_prediction_reconciliation_decision'),/film_prediction_immutable/);
 assert.throws(()=>sql(w.file,"INSERT INTO film_prediction_reconciliation_decision SELECT film_id,historical_key,version_ref,99,classification,reason,version_id,generation_event_id,comparator_version,explanation_json,recorded_at FROM film_prediction_reconciliation_decision LIMIT 1"),/film_prediction_decision_sequence/);
 // true conflict stays a conflict (semantics unchanged): two equally strong, different holders are unresolvable and the pointer is the conflict pointer
 const wc=gworld();
 const c1=holder('tmdb_6950',{label:'c1',supported:0,rating:2,prob:0.2,confidence:'low'}),c2=holder('21io',{label:'c2',supported:0,rating:5,prob:0.9,confidence:'high'});
 const sole=holder('m77',{label:'solo',supported:0,rating:3,prob:0.4,confidence:'medium'});
 assert.equal((await run(wc,[sole])).ok,true);
 const conflict=await run(wc,[sole,c1,c2],{out:reconcile([sole,c1,c2])});
 assert.equal(conflict.ok,true,JSON.stringify(conflict));
 assert.equal(sql(wc.file,"SELECT state s FROM film_prediction_pointer WHERE film_id='film:1'")[0].s,'conflict');
}

// ---- 5. atomic rollback, replay, no loss -------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const holders=[holder('tmdb_6950',{label:'sparse',supported:1,rating:2,prob:0.2,confidence:'low'}),holder('21io',{label:'rich',supported:2,rating:4,prob:0.7,confidence:'high'})];
 const out=reconcile(holders);
 // the clean reference
 const clean=world();
 assert.equal((await run(clean,holders,{out})).ok,true);
 const reference=JSON.stringify(TABLES.map(table=>[table,sql(clean.file,'SELECT * FROM '+table+' ORDER BY 1,2,3').map(({created_at,recorded_at,replaced_at,updated_at,...rest})=>rest)]));
 // a concurrent writer inserts the content row between the plan's read and its batch: the whole batch rolls back (typed), then a re-plan completes the rest with no loss
 const collide=world({options:{onBatch:async statements=>{
  if(collide.injected||!statements.some(s=>/INSERT INTO film_prediction_version/.test(s.text)))return;
  collide.injected=true;
  const rich=holders[1];
  const row=sql(clean.file,`SELECT * FROM film_prediction_fingerprint WHERE film_id='film:1' AND fingerprint_hash=${q(rich.generations[0].contentHash)}`)[0];
  sql(collide.file,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES ('film:1',${q(row.fingerprint_hash)},${q(row.features_json)},${q(row.content_sha256)},'${T}')`);
 }}});
 collide.injected=false;
 const lost=await collide.repo.importHistorical(await input(collide,holders,{out}));
 refused(lost,'concurrent_commit');
 assert.equal(count(collide.file,'film_prediction_version'),0,'nothing of the batch survived');assert.equal(count(collide.file,'film_prediction_fingerprint_generation'),0);assert.equal(count(collide.file,'film_prediction_reconciliation'),0);assert.equal(count(collide.file,'film_prediction_pointer'),0);
 assert.equal(count(collide.file,'film_prediction_fingerprint'),1,'only the concurrent writer\'s own row remains');
 // the re-plan reuses the concurrent row (an exact replay) and writes the rest: the end state equals the clean run
 const retried=await collide.repo.importHistorical(await input(collide,holders,{out}));
 assert.equal(retried.ok,true,JSON.stringify(retried));assert.equal(retried.accounting.reused.fingerprint,1);
 const end=JSON.stringify(TABLES.map(table=>[table,sql(collide.file,'SELECT * FROM '+table+' ORDER BY 1,2,3').map(({created_at,recorded_at,replaced_at,updated_at,...rest})=>rest)]));
 assert.equal(end,reference,'no loss and no duplicate after the rollback and the retry');
 // a failure on the LAST statement of a large batch rolls back every earlier statement of it
 let broke=false;
 const failing=world({options:{rewrite:text=>{if(!broke&&/INSERT INTO film_prediction_lineage/.test(text)){broke=true;return 'INSERT INTO film_prediction_lineage_missing_table VALUES (1)';}return text;}}});
 const failed=await failing.repo.importHistorical(await input(failing,holders,{out}));
 assert.equal(failed.ok,false);
 assert.equal(TABLES.reduce((n,table)=>n+count(failing.file,table),0),0,'the failed batch left not one row in any table');
 const redo=await failing.repo.importHistorical(await input(failing,holders,{out}));
 assert.equal(redo.ok,true,JSON.stringify(redo));
 // an exact replay after success is the identity
 const snap=snapshot(failing.file);
 assert.equal((await failing.repo.importHistorical(await input(failing,holders,{out}))).outcome,'replay');assert.equal(snapshot(failing.file),snap);
}

// ---- 6. retry or hold control state, ambiguity and the recovery mapping ---------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const h=holder('tmdb_6950',{supported:2});
 const retryRecord={attempts:3,retryAt:'2026-12-11T00:00:00.000Z',failedAt:T,kind:'submit_failure',lastRunId:'old-run',validationSummary:{reason:'schema'}};
 // the comparator maps records keyed by a historical key to the Film; equal records of several spellings collapse and keep every source key
 const mapped=Rec.mapControlRecords([{key:'tmdb_6950',record:retryRecord},{key:'21io',record:retryRecord}],{resolve});
 assert.equal(mapped.mapped.length,1);assert.deepEqual(mapped.mapped[0].sourceKeys,['21io','tmdb_6950']);
 // a typed recovery mapping of the existing 0024 family: cohort and intent facts, canonical Film, mode, tokens, lifecycle, expiry, plus the revision and a complete coverage flag
 const recoveryRecord={cohort:{cohortId:'pr_'+'a'.repeat(24),idempotencyKey:'idem-key-0123456789',scopeHash:'1'.repeat(64),requestDigest:'2'.repeat(64),mode:'prediction_only',filmCount:1,state:'active',createdAt:T,expiresAt:'2026-12-20T00:00:00.000Z',cancelledAt:null},
  intent:{cohortId:'pr_'+'a'.repeat(24),filmId:'tmdb_6950',canonicalFilmId:'film:1',tmdb:'6950',lid:null,mode:'prediction_only',predictionToken:'tok-abc',fingerprintToken:null,state:'active',createdAt:T,expiresAt:'2026-12-20T00:00:00.000Z',closedAt:null}};
 const control={retry:{filmId:'film:1',record:retryRecord,sourceKeys:mapped.mapped[0].sourceKeys},recovery:{mapped:[{filmId:'film:1',sourceKeys:['tmdb_6950'],record:recoveryRecord}],revision:7,complete:true,sourceScope:'b'.repeat(64),ambiguous:[]}};
 const res=await w.repo.importHistorical(await input(w,[h],{control}));
 assert.equal(res.ok,true,JSON.stringify(res));assert.deepEqual(res.recovery,{status:'row_missing',blocker:'recovery_row_missing',receipt:false,sourceScope:'b'.repeat(64),mapped:1,revision:7,sourceKeys:['tmdb_6950'],records:[{sourceKeys:['tmdb_6950'],record:recoveryRecord}],coverage:{inPlace:false,storedRevision:0,sourceRevision:7,missing:['pr_'+'a'.repeat(24)]}},'the recovery mapping is validated, carried with every fact and proven against the existing 0024 family in place: a family that does not hold it is typed, never covered');
 assert.equal(count(w.file,'prediction_recovery_cohort')+count(w.file,'prediction_recovery_intent'),0,'nothing is ever written into the recovery family by the import');
 // G4-A: the SAME family, seeded as the existing authority holds it, covers the mapping in place (revision forward-only by trigger)

 const seedFamily=w=>{
 for(let i=0;i<7;i++)sql(w.file,'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
 const c=recoveryRecord.cohort,n=recoveryRecord.intent;
 sql(w.file,`INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES (${q(c.cohortId)},${q(c.idempotencyKey)},${q(c.scopeHash)},${q(c.requestDigest)},${q(c.mode)},1,'active',${q(c.createdAt)},${q(c.expiresAt)})`);
 sql(w.file,`INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,fingerprint_token,state,created_at,expires_at) VALUES (${q(n.cohortId)},${q(n.filmId)},${q(n.canonicalFilmId)},${q(n.tmdb)},NULL,${q(n.mode)},${q(n.predictionToken)},NULL,'active',${q(n.createdAt)},${q(n.expiresAt)})`);
 };
 const c=recoveryRecord.cohort,n=recoveryRecord.intent;
 seedFamily(w);
 const covered=await w.repo.planHistoricalImport(await input(w,[h],{control}));
 assert.equal(covered.ok,true,JSON.stringify(covered));assert.deepEqual([covered.recovery.status,covered.recovery.blocker,covered.recovery.receipt,covered.recovery.coverage.inPlace],['covered_in_place',null,false,true]);
 assert.equal(count(w.file,'prediction_recovery_intent'),1,'a plan reads the family, it never replays a write into it');
 // a differing immutable column is a fenced conflict, a source revision ahead of the stored one is unproven, a lifecycle that moved after the pin is `moved_forward`
 const tokenChanged=await w.repo.planHistoricalImport(await input(w,[h],{control:{...control,recovery:{...control.recovery,mapped:[{...control.recovery.mapped[0],record:{...recoveryRecord,intent:{...n,predictionToken:'tok-other'}}}]}}}));
 assert.deepEqual([tokenChanged.recovery.status,tokenChanged.recovery.blocker,tokenChanged.recovery.coverage.mismatch[0].fields],['conflict_fenced','recovery_row_conflict',['intent.predictionToken']]);
 const ahead=await w.repo.planHistoricalImport(await input(w,[h],{control:{...control,recovery:{...control.recovery,revision:9}}}));
 assert.deepEqual([ahead.recovery.status,ahead.recovery.blocker],['revision_unproven','recovery_revision_behind']);
 // a second active intent of the same canonical Film under another historical spelling is fenced, never settled by a timestamp or a winner.
 // After 0086 the unique canonical index refuses that insert, so the fence is proven on the predecessor family.
 const wAlias=world({schema:83});
 assert.equal((await wAlias.repo.importHistorical(await input(wAlias,[h],{control}))).ok,true);
 seedFamily(wAlias);
 sql(wAlias.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_"+'b'.repeat(24)+"','idem-key-other-0123456',"+q('3'.repeat(64))+","+q('4'.repeat(64))+",'prediction_only',1,'active',"+q(T)+",'2026-12-20T00:00:00.000Z')");
 sql(wAlias.file,"INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_"+'b'.repeat(24)+"','alias_two','film:1','prediction_only','tok-two','active',"+q(T)+",'2026-12-20T00:00:00.000Z')");
 const aliased=await wAlias.repo.planHistoricalImport(await input(wAlias,[h],{control:{...control,recovery:{...control.recovery,revision:7}}}));
 assert.deepEqual([aliased.recovery.status,aliased.recovery.blocker],['conflict_fenced','recovery_active_alias_conflict']);
 assert.equal(aliased.recovery.coverage.aliases.length>=1,true);
 assert.equal(R.composeImportPlans([aliased.ok?aliased:aliased],{operation:wAlias.op}).recovery.claimable,false,'a fenced family is never a coverage claim');
 const ws=world();seedFamily(ws);
 sql(ws.file,"UPDATE prediction_recovery_intent SET state='settled',closed_at='2026-12-12T00:00:00.000Z'");
 // a lifecycle move at the SAME revision proves no intervening history: fenced; the stored revision strictly ahead of the pinned one makes the legal active->settled move `moved_forward`
 const sameRev=(await ws.repo.planHistoricalImport(await input(ws,[h],{control}))).recovery;
 assert.deepEqual([sameRev.status,sameRev.blocker],['conflict_fenced','recovery_lifecycle_conflict']);
 assert.equal((await ws.repo.planHistoricalImport(await input(ws,[h],{control:{...control,recovery:{...control.recovery,revision:6}}}))).recovery.status,'moved_forward');
 // a REVERSED lifecycle (the journal says settled, the family says active) and a changed closed_at are never a move
 const closedRecord={...recoveryRecord,intent:{...n,state:'settled',closedAt:'2026-12-12T00:00:00.000Z'}};
 const closedControl={...control,recovery:{...control.recovery,revision:6,mapped:[{...control.recovery.mapped[0],record:closedRecord}]}};
 const wr=world();seedFamily(wr);
 assert.equal((await wr.repo.planHistoricalImport(await input(wr,[h],{control:closedControl}))).recovery.status,'conflict_fenced','a journal-closed intent that the family still holds active is fenced, never moved back');
 const otherClose={...closedControl,recovery:{...closedControl.recovery,mapped:[{...closedControl.recovery.mapped[0],record:{...closedRecord,intent:{...closedRecord.intent,closedAt:'2026-12-13T00:00:00.000Z'}}}]}};
 assert.equal((await ws.repo.planHistoricalImport(await input(ws,[h],{control:otherClose}))).recovery.blocker,'recovery_lifecycle_conflict','a changed closed_at of a closed intent is a conflict');
 sql(ws.file,'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');

 const row=sql(w.file,'SELECT * FROM film_prediction_retry')[0];
 assert.equal(row.attempts,3);assert.equal(row.retry_at,'2026-12-11T00:00:00.000Z');assert.equal(row.kind,'submit_failure');assert.equal(row.last_run_id,'old-run');assert.deepEqual(JSON.parse(row.validation_summary_json),{reason:'schema'});
 // replay, then a changed record under a compare-and-swap, then a removal
 assert.equal((await w.repo.importHistorical(await input(w,[h],{control}))).outcome,'replay');
 const changed={...control,retry:{...control.retry,record:{...retryRecord,attempts:4}}};
 const upd=await w.repo.importHistorical(await input(w,[h],{control:changed}));
 assert.equal(upd.ok,true);assert.equal(upd.accounting.rows.retry,1);assert.equal(sql(w.file,'SELECT attempts a FROM film_prediction_retry')[0].a,4);
 // AIR-1103: the legacy queue record keeps the summary as `validation`; it reaches the typed column
 const legacyShape={...control,retry:{...control.retry,record:{attempts:4,retryAt:'2026-12-11T00:00:00.000Z',failedAt:T,kind:'submit_failure',lastRunId:'old-run',validation:{stage:'worker',issues:[]}}}};
 assert.equal((await w.repo.importHistorical(await input(w,[h],{control:legacyShape}))).ok,true);assert.deepEqual(JSON.parse(sql(w.file,'SELECT validation_summary_json j FROM film_prediction_retry')[0].j),{stage:'worker',issues:[]});
 const gone=await w.repo.importHistorical(await input(w,[h],{control:{retry:null}}));
 assert.equal(gone.ok,true);assert.equal(count(w.file,'film_prediction_retry'),0);
 // undefined leaves the stored row alone
 await w.repo.importHistorical(await input(w,[h],{control}));
 await w.repo.importHistorical(await input(w,[h],{}));
 assert.equal(count(w.file,'film_prediction_retry'),1);
 // ambiguity (differing records of several spellings) holds the WHOLE Film: nothing is written, no timestamp winner
 const amb=Rec.mapControlRecords([{key:'tmdb_6950',record:retryRecord},{key:'21io',record:{...retryRecord,attempts:9}}],{resolve});
 assert.equal(amb.ambiguous.length,1);
 const w2=world();const empty=snapshot(w2.file);
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retryAmbiguous:amb.ambiguous[0]}})),'control_ambiguous','21io,tmdb_6950');
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{recovery:{mapped:[],revision:1,complete:true,ambiguous:amb.ambiguous}}})),'control_ambiguous');
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retry:{filmId:'film:2',record:retryRecord}}})),'mixed_identity');
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{recovery:{mapped:[{filmId:'film:2',sourceKeys:['x'],record:{}}],ambiguous:[]}}})),'mixed_identity');
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retry:{filmId:'film:1',record:{...retryRecord,attempts:0}}}})),'invalid_input','retry_record');
 // recovery needs a revision; a record needs its facts; a journal descriptor is not a retry row
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{recovery:{mapped:[{filmId:'film:1',sourceKeys:['x'],record:recoveryRecord}],ambiguous:[]}}})),'invalid_input','recovery_revision_missing');
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{recovery:{mapped:[{filmId:'film:1',sourceKeys:[],record:recoveryRecord}],revision:1,complete:true,ambiguous:[]}}})),'invalid_input','recovery_record');
 // the real 0024 constraints: a record for another canonical Film, a bad cohort id, an expiry before the creation and a missing token are each refused
 for(const [bad,detail] of [[{...recoveryRecord,intent:{...recoveryRecord.intent,canonicalFilmId:'film:2'}},'recovery_intent'],[{...recoveryRecord,cohort:{...recoveryRecord.cohort,cohortId:'x'}},'recovery_cohort'],
  [{...recoveryRecord,cohort:{...recoveryRecord.cohort,expiresAt:T}},'recovery_cohort'],[{...recoveryRecord,intent:{...recoveryRecord.intent,predictionToken:''}},'recovery_intent'],
  [{...recoveryRecord,cohort:{...recoveryRecord.cohort,idempotencyKey:'short'}},'recovery_cohort'],[{...recoveryRecord,cohort:{...recoveryRecord.cohort,scopeHash:'zz'}},'recovery_cohort'],[{...recoveryRecord,cohort:{...recoveryRecord.cohort,requestDigest:null}},'recovery_cohort'],
  [{...recoveryRecord,cohort:{...recoveryRecord.cohort,filmCount:0}},'recovery_cohort'],[{...recoveryRecord,cohort:{...recoveryRecord.cohort,state:'cancelled'}},'recovery_cohort'],[{...recoveryRecord,cohort:{...recoveryRecord.cohort,cancelledAt:T}},'recovery_cohort'],
  [{...recoveryRecord,cohort:{...recoveryRecord.cohort,createdAt:'2026-12-10'}},'recovery_cohort'],[{...recoveryRecord,intent:{...recoveryRecord.intent,filmId:'bad film'}},'recovery_intent'],[{...recoveryRecord,intent:{...recoveryRecord.intent,tmdb:'12x'}},'recovery_intent'],
  [{...recoveryRecord,intent:{...recoveryRecord.intent,lid:'x'.repeat(41)}},'recovery_intent'],[{...recoveryRecord,intent:{...recoveryRecord.intent,mode:'fingerprint_and_prediction'}},'recovery_intent'],[{...recoveryRecord,intent:{...recoveryRecord.intent,fingerprintToken:'ft'}},'recovery_intent'],
  [{...recoveryRecord,intent:{...recoveryRecord.intent,state:'settled'}},'recovery_intent'],[{...recoveryRecord,intent:{...recoveryRecord.intent,closedAt:T}},'recovery_intent'],[{...recoveryRecord,intent:{...recoveryRecord.intent,expiresAt:'2026-12-21T00:00:00.000Z'}},'recovery_intent']])
  refused(await w2.repo.importHistorical(await input(w2,[h],{control:{recovery:{mapped:[{filmId:'film:1',sourceKeys:['x'],record:bad}],revision:1,complete:true,sourceScope:'b'.repeat(64)}}})),'invalid_input',detail);
 // absence is never "none": an unsupplied source and an incomplete one carry their own blocker, only a supplied, complete, revisioned, empty mapping is none_proven
 const noRecovery=await w2.repo.planHistoricalImport(await input(w2,[h],{}));
 assert.deepEqual([noRecovery.recovery.status,noRecovery.recovery.blocker],['not_supplied','recovery_source_absent']);
 const SCOPE='b'.repeat(64);
 const incomplete=await w2.repo.planHistoricalImport(await input(w2,[h],{control:{recovery:{mapped:[],revision:3,complete:false,sourceScope:SCOPE}}}));
 assert.deepEqual([incomplete.recovery.status,incomplete.recovery.blocker],['incomplete','recovery_coverage_incomplete']);
 const unscoped=await w2.repo.planHistoricalImport(await input(w2,[h],{control:{recovery:{mapped:[],revision:3,complete:true,absenceProven:true}}}));
 assert.deepEqual([unscoped.recovery.status,unscoped.recovery.blocker],['incomplete','recovery_scope_missing'],'no exact source scope: never proven');
 const missing=await w2.repo.planHistoricalImport(await input(w2,[h],{control:{recovery:{mapped:[],revision:3,complete:true,sourceScope:SCOPE}}}));
 assert.deepEqual([missing.recovery.status,missing.recovery.blocker],['missing_mapping','recovery_mapping_missing'],'an empty mapping is a missing mapping, not proven absence');
 const proven=await w2.repo.planHistoricalImport(await input(w2,[h],{control:{recovery:{mapped:[],revision:3,complete:true,absenceProven:true,sourceScope:SCOPE}}}));
 assert.deepEqual([proven.recovery.status,proven.recovery.blocker,proven.recovery.revision,proven.recovery.receipt],['none_proven',null,3,false],'even proven absence is evidence status, never a baseline or closure receipt');
 // two active intents of one storage spelling break the 0024 unique index
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{recovery:{mapped:[{filmId:'film:1',sourceKeys:['a'],record:recoveryRecord},{filmId:'film:1',sourceKeys:['b'],record:{...recoveryRecord,cohort:{...recoveryRecord.cohort,cohortId:'pr_'+'b'.repeat(24),idempotencyKey:'idem-key-9876543210'},intent:{...recoveryRecord.intent,cohortId:'pr_'+'b'.repeat(24)}}}],revision:3,complete:true,sourceScope:SCOPE}}})),'invalid_input','recovery_intent_active_not_unique');
 // the loader's typed retry entry: the parity descriptor beside the exact legacy record; a descriptor that is not the record's own, or a record whose facts are malformed, is refused
 {const inner={attempts:3,retryAt:Date.parse('2026-12-11T00:00:00.000Z'),failedAt:T,kind:'submit_failure',lastRunId:'old-run'};
  const wrap=(desc,rec=inner)=>({filmId:'film:1',record:{...desc,record:rec}});
  const good={state:'retry',reason:'submit_failure',until:inner.retryAt};
  const okAdapter=await w2.repo.planHistoricalImport(await input(w2,[h],{control:{retry:wrap(good)}}));assert.equal(okAdapter.ok,true,JSON.stringify(okAdapter));
  refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retry:wrap({...good,state:'held'})}})),'invalid_input','retry_descriptor_mismatch');
  refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retry:wrap({...good,until:1})}})),'invalid_input','retry_descriptor_mismatch');
  refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retry:wrap({...good,reason:'other'})}})),'invalid_input','retry_descriptor_mismatch');
  refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retry:wrap(good,{...inner,failedAt:'x'})}})),'invalid_input','retry_record');}
 // a non-representable numeric retryAt is a typed refusal, never a thrown RangeError
 for(const bad of [1e20,NaN,-5])refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retry:{filmId:'film:1',record:{...retryRecord,retryAt:bad}}}})),'invalid_input','retry_record');
 refused(await w2.repo.importHistorical(await input(w2,[h],{control:{retry:{filmId:'film:1',record:{state:'hold',reason:'x',until:1}}}})),'invalid_input','retry_descriptor_not_a_row');
 // the legacy retryAt is numeric epoch milliseconds: it becomes the ISO column, never a guess
 const w3=world();
 assert.equal((await w3.repo.importHistorical(await input(w3,[h],{control:{retry:{filmId:'film:1',record:{...retryRecord,retryAt:Date.parse('2026-12-11T00:00:00.000Z')}}}}))).ok,true);
 assert.equal(sql(w3.file,'SELECT retry_at r FROM film_prediction_retry')[0].r,'2026-12-11T00:00:00.000Z');
 // an authoritative source that no longer proves the current pointer is a typed HOLD, not a silent success; the pointer is untouched
 const wh=world();
 assert.equal((await run(wh,[h])).ok,true);
 const gone2=holder('tmdb_6950',{label:'gone',supported:2});gone2.versions[0].payload={...gone2.versions[0].payload,predictedRating:1};gone2.versions[0].outcome={...gone2.versions[0].outcome,predictedRating:1};
 const heldBefore=snapshot(wh.file);
 const unprovenNow=await run(wh,[gone2]);
 // a hold is a BLOCKED plan by contract: it never commits and never composes, so it can never advance an acknowledgement
 assert.equal(unprovenNow.ok,false);assert.equal(unprovenNow.refusal,'plan_blocked');assert.equal(unprovenNow.blocked,true);
 assert.deepEqual(unprovenNow.holds.map(x=>x.code),['pointer_no_longer_proven'],'the held pointer is reported, never certified');
 assert.equal(snapshot(wh.file),heldBefore,'a blocked plan wrote nothing');
 assert.throws(()=>R.composeImportPlans([unprovenNow],{operation:wh.op}),/plan_blocked/);
 assert.equal((await wh.repo.readCurrent(['film:1']))['film:1'].versionId,sql(wh.file,'SELECT version_id v FROM film_prediction_pointer')[0].v);
 // a stored invalidation is relied on, never undone: a later import of the same pointer version with the occurrence now invalidated is NOT given as the current generation, and a concurrent invalidation fails the batch
 const inv=holder('tmdb_6950',{label:'inv',supported:2});
 const wi=world();
 const plan2=await wi.repo.planHistoricalImport(await input(wi,[inv]));
 assert.equal(plan2.ok,true,JSON.stringify(plan2));
 const holdBack=snapshot(wi.file);
 // a concurrent writer invalidates the relied-on occurrence inside the same batch window: the plan's guard on that row (the usable-generation compare-and-swap) fails the batch
 const wrap=[...plan2.statements];
 const genInsert=wrap.findIndex(([text])=>/INSERT INTO film_prediction_fingerprint_generation/.test(text));
 wrap.splice(genInsert+1,0,["UPDATE film_prediction_fingerprint_generation SET invalidated_at='2026-12-09T00:00:00.000Z' WHERE film_id='film:1'",[]]);
 await assert.rejects(()=>wi.db.batch(wrap.map(([text,params])=>wi.db.prepare(text).bind(...params))),/ok = 1|CHECK/,'a concurrent invalidation of the relied-on occurrence fails the pointer batch');
 assert.equal(snapshot(wi.file),holdBack,'nothing landed');
 // a stored invalidation is relied on and never undone: importing the same version again with a live source row does not make the pointer name the invalidated occurrence
 const wk=world();
 assert.equal((await run(wk,[holder('tmdb_6950',{label:'late',supported:2,invalidatedAt:'2026-12-05T00:00:00.000Z'})])).ok,true);
 assert.equal(sql(wk.file,'SELECT current_fingerprint_generation_id g FROM film_prediction_pointer')[0].g,null,'an invalidated bound occurrence is never the current generation');
 assert.equal(snapshot(w2.file),empty,'every refusal left no row');
}

// ---- 6b. G4-A: the staged canonical-owner schema over the existing 0024 family ---------------------------------------------------------------------------------------------------------------------------------
{
 const staged=fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname),'..','migrations','staged','prediction-recovery-canonical-owner.sql'),'utf8');
 const W=()=>{const w=world({schema:83});sql(w.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_"+'a'.repeat(24)+"','idem-key-0123456789',"+q('1'.repeat(64))+","+q('2'.repeat(64))+",'prediction_only',1,'active',"+q(T)+",'2026-12-20T00:00:00.000Z')");
  sql(w.file,"INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,tmdb,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_"+'a'.repeat(24)+"','tmdb_6950','film:1','6950','prediction_only','tok-abc','active',"+q(T)+",'2026-12-20T00:00:00.000Z')");return w;};
 const w=W(),before=sql(w.file,'SELECT * FROM prediction_recovery_intent ORDER BY cohort_id,film_id'),rev=sql(w.file,'SELECT revision r FROM prediction_recovery_revision')[0].r;
 sql(w.file,staged);
 assert.deepEqual(sql(w.file,'SELECT * FROM prediction_recovery_intent ORDER BY cohort_id,film_id'),before,'every existing row keeps its cohort, tokens, lifecycle, expiry and historical spelling');
 assert.equal(sql(w.file,'SELECT revision r FROM prediction_recovery_revision')[0].r,rev,'the revision counter is untouched');
 // a canonical-only Film is written without a manufactured legacy identifier; one active intent per canonical Film; the existing guards survive
 sql(w.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_"+'c'.repeat(24)+"','idem-key-canonical-0001',"+q('5'.repeat(64))+","+q('6'.repeat(64))+",'prediction_only',1,'active',"+q(T)+",'2026-12-20T00:00:00.000Z')");
 sql(w.file,"INSERT INTO prediction_recovery_intent (cohort_id,canonical_film_id,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_"+'c'.repeat(24)+"','film:2','prediction_only','tok-two','active',"+q(T)+",'2026-12-20T00:00:00.000Z')");
 assert.equal(sql(w.file,"SELECT film_id f FROM prediction_recovery_intent WHERE canonical_film_id='film:2'")[0].f,null);
 assert.throws(()=>sql(w.file,"INSERT INTO prediction_recovery_intent (cohort_id,canonical_film_id,film_id,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_"+'c'.repeat(24)+"','film:1','other_spelling','prediction_only','tok-x','active',"+q(T)+",'2026-12-20T00:00:00.000Z')"),/UNIQUE constraint failed/,'a second active alias of the same canonical Film');
 assert.throws(()=>sql(w.file,'DELETE FROM prediction_recovery_intent'),/prediction_recovery_delete/);
 assert.throws(()=>sql(w.file,"UPDATE prediction_recovery_intent SET prediction_token='tok-zzz' WHERE canonical_film_id='film:2'"),/prediction_recovery_intent_immutable/);
 sql(w.file,"UPDATE prediction_recovery_intent SET state='settled',closed_at='2026-12-12T00:00:00.000Z' WHERE canonical_film_id='film:2'");
 // refused before any change when two active aliases already exist (the import fences that conflict; the migration never settles it)
 const wd=W();sql(wd.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_"+'d'.repeat(24)+"','idem-key-alias-00000001',"+q('7'.repeat(64))+","+q('8'.repeat(64))+",'prediction_only',1,'active',"+q(T)+",'2026-12-20T00:00:00.000Z')");
 sql(wd.file,"INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_"+'d'.repeat(24)+"','alias_two','film:1','prediction_only','tok-two','active',"+q(T)+",'2026-12-20T00:00:00.000Z')");
 assert.throws(()=>sql(wd.file,staged),/UNIQUE constraint failed|schema_contract/);
 assert.equal(sql(wd.file,"SELECT COUNT(*) n FROM sqlite_master WHERE name='prediction_recovery_intent_next'")[0].n,0,'nothing was rebuilt');
 // the import proof reads a canonical-only record in place (no legacy spelling)
 const cohort={cohortId:'pr_'+'c'.repeat(24),idempotencyKey:'idem-key-canonical-0001',scopeHash:'5'.repeat(64),requestDigest:'6'.repeat(64),mode:'prediction_only',filmCount:1,state:'active',createdAt:T,expiresAt:'2026-12-20T00:00:00.000Z',cancelledAt:null};
 const intent={cohortId:cohort.cohortId,filmId:null,canonicalFilmId:'film:2',tmdb:null,lid:null,mode:'prediction_only',predictionToken:'tok-two',fingerprintToken:null,state:'settled',createdAt:T,expiresAt:cohort.expiresAt,closedAt:'2026-12-12T00:00:00.000Z'};
 const h2=holder('tmdb_9',{label:'two',supported:1}),out2=reconcile([h2],'film:2');
 const control={recovery:{mapped:[{filmId:'film:2',sourceKeys:['canonical:film:2'],record:{cohort:{...cohort,state:'active'},intent}}],revision:0,complete:true,sourceScope:'b'.repeat(64),ambiguous:[]}};
 const plan=await w.repo.planHistoricalImport(await input(w,[h2],{film:'film:2',out:out2,identity:{spellings:spellingsOf('film:2')},control}));
 assert.equal(plan.ok,true,JSON.stringify(plan));assert.equal(plan.recovery.status,'covered_in_place',JSON.stringify(plan.recovery));
 assert.equal(plan.recovery.records[0].record.intent.filmId,null,'no legacy identifier is manufactured');
}

// ---- 7. exact fences and guards: control only, no lease, the activation bit pinned ------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const h=holder('tmdb_6950',{supported:2});
 const out=reconcile([h]);
 const empty=snapshot(w.file);
 const go=fence=>w.repo.importHistorical({filmId:'film:1',expected:{state:'absent'},holders:[h],reconciled:out,identity:{spellings:spellingsOf('film:1')},provider:providerOf(),fence});
 const op=()=>w.pin();
 refused(await go(undefined),'fence_required');
 refused(await go({}),'fence_required','control');
 refused(await go({control:{}}),'fence_required','journalActive');
 refused(await go({control:{journalActive:false,operation:op()}}),'fence_required','journalActive');
 refused(await go({control:{journalActive:true}}),'fence_required','operation');
 // the operation is the FULL P8 binding, verified by the P8 module's own pure verification: a forged operation (any field changed without recomputing the digests, or a well-formed digest beside another body) is refused
 refused(await go({control:{journalActive:true,operation:{...op(),digest:'f'.repeat(64)}}}),'fence_required','operation_invalid');
 refused(await go({control:{journalActive:true,operation:{...op(),digest:'nothex'}}}),'fence_required','operation_invalid');
 refused(await go({control:{journalActive:true,operation:{...op(),digest:undefined}}}),'fence_required','operation_invalid');
 refused(await go({control:{journalActive:true,operation:{...op(),token:{...op().token,fenceEpoch:op().token.fenceEpoch+1}}}}),'fence_required','operation_invalid');
 refused(await go({control:{journalActive:true,operation:{...op(),manifestDigest:'e'.repeat(64)}}}),'fence_required','operation_invalid');
 refused(await go({control:{journalActive:true,operation:{pin:'x'}}}),'fence_required','operation_invalid');
 // a VALID operation whose token pins modes other than d1/d1 is not a shadow-phase operation
 refused(await go({control:{journalActive:true,operation:w.pin('m1',{modes:{main:'r2',aux:'d1'}})}}),'fence_required','operation_modes');
 refused(await go({control:{journalActive:true,operation:w.pin('m2',{modes:{main:'d1',aux:'closed'}})}}),'fence_required','operation_modes');
 refused(await go({...w.fence(),lease:{runId:'run1',epoch:1,token:'tok'}}),'invalid_input','fence_lease_forbidden');
 refused(await go({control:{journalActive:'no',operation:op()}}),'invalid_input');
 refused(await go({...w.fence(),authority:{generation:'x'}}),'invalid_input','fence_authority');
 // every component of the exact operation pin is checked by the batch itself: another activation, baseline, epoch or mode is a lost fence
 for(const bad of [{activatedSeq:op().token.activatedSeq+1},{fenceEpoch:op().token.fenceEpoch+1},{baselines:{...op().token.baselines,main:op().token.baselines.main+1}},{baselines:{...op().token.baselines,aux:op().token.baselines.aux+1}},
  {baselines:{...op().token.baselines,recovery:op().token.baselines.recovery+1}},])
  refused(await go({control:{journalActive:true,operation:w.pin('lost',bad)}}),'fence_lost');
 // a new-authority commit already exists: no shadow import may land
 {const wn=world();sql(wn.file,'DROP TRIGGER prediction_migration_control_commit_fenced');sql(wn.file,'UPDATE prediction_migration_control SET new_commits=1 WHERE id=1');
  refused(await wn.repo.importHistorical({filmId:'film:1',expected:{state:'absent'},holders:[h],reconciled:out,identity:{spellings:spellingsOf('film:1')},provider:providerOf(),fence:wn.fence()}),'fence_lost');}
 // the activation bit is off in the row: a plan pinned to an active one is lost
 {const wj=world();sql(wj.file,'DROP TRIGGER prediction_migration_control_activation_fixed');sql(wj.file,'UPDATE prediction_migration_control SET journal_active=0 WHERE id=1');
  refused(await wj.repo.importHistorical({filmId:'film:1',expected:{state:'absent'},holders:[h],reconciled:out,identity:{spellings:spellingsOf('film:1')},provider:providerOf(),fence:wj.fence()}),'fence_lost');}
 // an authority generation that is not the observed one
 const gen=sql(w.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g;
 refused(await go({...w.fence(),authority:{generation:gen+7}}),'fence_lost');
 // the migration-control row is fenced: every import is refused in its own batch, and a plan taken BEFORE the fence and reopen is stale for the moved epoch
 const stale=w.fence();
 const control=await MC.readControl(w.db);
 await w.db.batch(MC.fenceStatements(control.fenceEpoch).map(([text,params])=>w.db.prepare(text).bind(...params)));
 refused(await go(stale),'fence_lost');
 assert.equal(snapshot(w.file),empty,'no refused import left a row');
 const reopened=await MC.readControl(w.db);
 await w.db.batch(MC.reopenStatements(reopened.fenceEpoch).map(([text,params])=>w.db.prepare(text).bind(...params)));
 refused(await go(stale),'fence_lost');
 assert.equal(snapshot(w.file),empty,'the stale plan after a fence and reopen wrote nothing');
 assert.equal((await go(w.fence())).ok,true,'the same import lands with the re-pinned operation');
 // the plan itself writes nothing, whatever the fence
 const w2=world();
 const plan=await w2.repo.planHistoricalImport({filmId:'film:1',expected:{state:'absent'},holders:[h],reconciled:out,identity:{spellings:spellingsOf('film:1')},provider:providerOf(),fence:w2.fence()});
 assert.equal(plan.ok,true);assert.equal(plan.outcome,'planned');assert.equal(plan.wrote,false);assert.equal(snapshot(w2.file),empty,'planning writes nothing');
 assert.ok(plan.statements.length>0);
 assert.ok(plan.statements.every(([text])=>!/prediction_lease/.test(text)),'no runner lease statement exists in an import');
 assert.ok(plan.statements.every(([text,params])=>params.length<=R.BIND_LIMIT),'every statement respects the bind limit');
 assert.equal(plan.statements.filter(([text])=>/INSERT INTO film_prediction_basis/.test(text)).length,0,'no basis statement is planned');
}

// ---- 8. statement and byte accounting, bounds ---------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const holders=[holder('tmdb_6950',{label:'sparse',supported:1,rating:2,prob:0.2,confidence:'low',assessment:{sources:[]}}),holder('21io',{label:'rich',supported:2,rating:4,prob:0.7,confidence:'high'})];
 const out=reconcile(holders);
 const plan=await w.repo.planHistoricalImport(await input(w,holders,{out}));
 const bytes=plan.statements.reduce((sum,[text,params=[]])=>sum+new TextEncoder().encode(text).length+params.reduce((s,v)=>s+(v==null?4:typeof v==='number'||typeof v==='boolean'?String(v).length:2+new TextEncoder().encode(String(v)).length+(String(v).split("'").length-1)),0),0);
 assert.equal(plan.accounting.statements,plan.statements.length);assert.equal(plan.accounting.bytes,bytes,'the byte account is the measured statement size');assert.equal(plan.accounting.reads,10,'one keyed batch of ten reads per Film, whatever the history');
 assert.deepEqual(plan.accounting.rows,{fingerprint:2,generation:2,invalidation:0,version:2,assessment:1,lineage:1,pointer:1,retry:0,reconciliation:4,decision:0});
 assert.deepEqual(plan.accounting.reused,{fingerprint:0,generation:0,version:0,assessment:0,lineage:0,retry:0,reconciliation:0});
 // the shape is a fixed list of statements per row, not a function of the catalog: fence + owner + pointer guard + rows
 assert.equal(plan.statements.length,4+1+1+2+2+2+1+1+1+4,'five guards (control fence, exact operation pin, owner, pointer, retry state), the relied-on generation guard, two fingerprints, two generations, two versions, one assessment, the pointer, one lineage row and four reconciliation rows');
 const small=world({films:3}),big=world({films:400});
 const a=await small.repo.planHistoricalImport(await input(small,holders,{out})),b=await big.repo.planHistoricalImport(await input(big,holders,{out}));
 assert.equal(a.statements.length,b.statements.length,'the plan does not grow with the catalog');assert.equal(small.db.calls.statements,big.db.calls.statements,'neither do the reads');
 // a payload that does not fit one statement is a typed refusal, never a truncation
 const huge=holder('tmdb_6950',{label:'huge',supported:2});huge.versions[0].payload.padding='x'.repeat(R.STATEMENT_BYTES);huge.versions[0].versionId=R.versionIdOf(huge.versions[0].payload);huge.versions[0].source.contentHash=sha256Hex(canonicalJson(huge.versions[0].payload));
 const hugeOut=reconcile([huge]);
 assert.equal(hugeOut.result.outcome,'chosen');
 const wh=world();
 refused(await wh.repo.importHistorical(await input(wh,[huge],{out:hugeOut})),'payload_too_large');
 assert.equal(TABLES.reduce((n,table)=>n+count(wh.file,table),0),0);
 // a generation known to be invalidated is imported as such and the pointer never claims it usable; a later invalidation is forward-only
 const wi=world();
 const inv=holder('tmdb_6950',{label:'inv',supported:2,invalidatedAt:'2026-12-01T00:00:00.000Z'});
 assert.equal((await run(wi,[inv])).ok,true);
 assert.equal(sql(wi.file,'SELECT invalidated_at i FROM film_prediction_fingerprint_generation')[0].i,'2026-12-01T00:00:00.000Z');
 assert.equal((await wi.repo.readCurrent(['film:1']))['film:1'].currentGenerationId,null,'an invalidated occurrence is never the current usable generation');
 assert.equal((await wi.repo.readCurrent(['film:1']))['film:1'].boundGenerationId,'ev-inv','the immutable binding is the historical fact');
 const wl=world();
 const later=holder('tmdb_6950',{label:'later',supported:2});
 assert.equal((await run(wl,[later])).ok,true);
 const flipped=holder('tmdb_6950',{label:'later',supported:2,invalidatedAt:'2026-12-05T00:00:00.000Z'});
 const upd=await run(wl,[flipped]);
 assert.equal(upd.ok,true,JSON.stringify(upd));assert.equal(upd.accounting.rows.invalidation,1);
 assert.equal(sql(wl.file,'SELECT invalidated_at i FROM film_prediction_fingerprint_generation')[0].i,'2026-12-05T00:00:00.000Z');
 // a stored invalidation is never undone and keeps its first timestamp
 assert.equal(sql(wl.file,'SELECT current_fingerprint_generation_id g FROM film_prediction_pointer')[0].g,null,'the in-batch invalidation clears the pointer current in the SAME batch: no successful state names an invalidated generation');
 for(const again of [later,flipped]){const r=await run(wl,[again]);assert.equal(r.outcome,'replay',JSON.stringify(r));}
 assert.equal(sql(wl.file,'SELECT invalidated_at i FROM film_prediction_fingerprint_generation')[0].i,'2026-12-05T00:00:00.000Z');
 // repair of an already-invalidated current (another writer invalidated it): the exact observed-state guard lets the plan clear the pointer current, and a replay then holds nothing
 {
  const wr=world(),hr=holder('tmdb_6950',{label:'rep',supported:2});
  assert.equal((await run(wr,[hr])).ok,true);
  sql(wr.file,"UPDATE film_prediction_fingerprint_generation SET invalidated_at='2026-12-06T00:00:00.000Z' WHERE film_id='film:1'");
  const fix=await wr.repo.planHistoricalImport(await input(wr,[hr]));
  assert.equal(fix.ok,true,JSON.stringify(fix));assert.equal(fix.outcome,'planned');
  assert.ok(fix.guards.some(g=>/invalidated_at IS \?/.test(g[0])&&g[1][2]==='2026-12-06T00:00:00.000Z'),'the guard carries the exact observed invalidation state');
  await wr.db.batch(fix.statements.map(([text,params])=>wr.db.prepare(text).bind(...params)));
  assert.equal(sql(wr.file,'SELECT current_fingerprint_generation_id g FROM film_prediction_pointer')[0].g,null);
  assert.equal((await run(wr,[hr])).outcome,'replay');
  // a concurrent change of the observed state between plan and apply refuses the batch
  const wd=world();assert.equal((await run(wd,[holder('tmdb_6950',{label:'cd',supported:2})])).ok,true);
  const plan=await wd.repo.planHistoricalImport(await input(wd,[holder('tmdb_6950',{label:'cd',supported:2,invalidatedAt:'2026-12-07T00:00:00.000Z'})]));
  assert.equal(plan.ok,true);
  sql(wd.file,"UPDATE film_prediction_fingerprint_generation SET invalidated_at='2026-12-06T00:00:00.000Z' WHERE film_id='film:1'");
  await assert.rejects(()=>wd.db.batch(plan.statements.map(([text,params])=>wd.db.prepare(text).bind(...params))),/ok = 1|CHECK/,'the observed state moved: the batch refuses');
  // an explicit current occurrence the plan does not know is refused
  const wu2=world();
  refused(await wu2.repo.planHistoricalImport({...(await input(wu2,[holder('tmdb_6950',{label:'u2',supported:2})])),currentOccurrence:'ev-nope'}),'invalid_input','current_occurrence_unknown');
 }
 // an occurrence of unknown provenance (no stamp) is stored with exactly that, not a guess
 const wu=world();
 assert.equal((await run(wu,[holder('tmdb_6950',{label:'unk',supported:2,produced:'unknown',promptSource:'defaulted_absent'})])).ok,true);
 const unk=sql(wu.file,'SELECT produced,generated_at,prompt_version,prompt_version_source FROM film_prediction_fingerprint_generation')[0];
 assert.deepEqual([unk.produced,unk.generated_at,unk.prompt_version,unk.prompt_version_source],['unknown',null,1,'defaulted_absent']);
}

// ---- 8b. bounded reads: a large multibyte history, the measured envelope and the query plans ------------------------------------------------------------------------------------------------------------------
{
 const wm=world();
 const big=holder('tmdb_6950',{label:'mb',supported:2,content:'é'.repeat(3000)});
 big.versions[0].payload.padding='日本語'.repeat(8000);   // ~72 KB of three-byte characters inside one statement
 big.versions[0].versionId=R.versionIdOf(big.versions[0].payload);big.versions[0].source.contentHash=sha256Hex(canonicalJson(big.versions[0].payload));
 const first=await run(wm,[big]);assert.equal(first.ok,true,JSON.stringify(first).slice(0,200));
 const stored=sql(wm.file,'SELECT length(CAST(payload_json AS BLOB)) n FROM film_prediction_version')[0].n;
 assert.ok(stored>70000,'the stored payload is a real multibyte history of '+stored+' bytes');
 const again=await wm.repo.planHistoricalImport(await input(wm,[big]));
 assert.equal(again.outcome,'replay');
 // the replay READS headers, not the payload: the returned bytes do not grow with it, and the measure covers every projection (owner, redirect, pointer included)
 assert.ok(again.accounting.readBytes<stored/5,'returned '+again.accounting.readBytes+' bytes for a '+stored+' byte payload');
 assert.ok(again.accounting.readRows>=6&&again.accounting.readBytes>0,JSON.stringify(again.accounting));
 // the envelope is enforced on the returned bytes, not only on the request statement: a smaller allowance is a typed stop, never a truncated read
 const tight=R.createFilmPredictionRepository(wm.db,{now:clock,importReadBytes:200});
 const tightInput=await input(wm,[big]);
 refused(await tight.planHistoricalImport({...tightInput,sourceObservation:SOURCE,provider:{...tightInput.provider,sourcePin:SOURCE}}),'payload_too_large','film_read_bytes');
 assert.equal(R.IMPORT_READ_BYTES,40*R.STATEMENT_BYTES);
 // every keyed read of the import is a primary-key SEARCH, never a scan of a catalog-sized table
 for(const name of ['versionsByIds','assessmentsByIds','generationsByIds','contentsByHashes','lineageByIds','reconciliationByKeys','retry']){
  const plan=sqliteSync([wm.file],{input:'EXPLAIN QUERY PLAN '+R.READ_STATEMENTS[name].replace(/\?/g,"'[\"film:1\"]'")+';',encoding:'utf8'}).stdout.split('\n').filter(Boolean).join(' | ');
  assert.ok(!/SCAN (film_prediction_[a-z_]+)(?! USING)/.test(plan.replace(/SCAN json_each/g,'')),name+' does not scan: '+plan);
  assert.match(plan,/SEARCH|PRIMARY KEY|USING (COVERING )?INDEX/,name+': '+plan);
 }
}

// ---- 8c. the independent current is a VERIFIED source fact; conflict pointers do not keep an invalidated current; recovery scope belongs to this operation ------------------------------------------------------------
{
 // a holder whose chosen version is bound to a journal-proven OLDER occurrence while its live (observed) current row is another, newer occurrence: the loader's real shape
 const twoGenerations=(key,label)=>{
  const h=holder(key,{label});
  h.generations[0].evidenceKind='journal_proven';
  const cur=holder(key,{label:label+'-cur',content:'c-'+label+'-cur',eventId:'ev-'+label+'-cur'}).generations[0];   // the live row of the same holder: observed_current
  h.generations.push(cur);
  return h;
 };
 {
  const w=world(),h=twoGenerations('tmdb_6950','j');
  const out=reconcile([h]);
  assert.equal(out.result.outcome,'chosen');
  // the caller confirms nothing: the VERIFIED observed current (not the bound occurrence) becomes the pointer's current, and the version keeps its immutable bound occurrence
  const res=await w.repo.importHistorical(await input(w,[h],{out}));
  assert.equal(res.ok,true,JSON.stringify(res));
  const read=await w.repo.readFilm('film:1');
  assert.equal(read.current.boundGenerationId,'ev-j','the version stays bound to its journal-proven occurrence');
  assert.equal(read.current.currentGenerationId,'ev-j-cur','the independently proven observed current');
  // the explicit confirmation of exactly that fact replays; any other nomination is refused
  const again=await w.repo.importHistorical(await input(w,[h],{out,expected:await w.current('film:1')}));
  assert.equal(again.ok,true,JSON.stringify(again));assert.equal(again.wrote,false,'replay');
 }
 {
  const w=world(),h=twoGenerations('tmdb_6950','k'),out=reconcile([h]);
  // a historical-only occurrence nominated as current is refused: it is not the observed current
  refused(await w.repo.planHistoricalImport({...(await input(w,[h],{out})),currentOccurrence:'ev-k'}),'invalid_input','current_occurrence_unproven');
  // proven absence is refused while the source proves a current; unknown ids stay unknown
  refused(await w.repo.planHistoricalImport({...(await input(w,[h],{out})),currentOccurrence:null}),'invalid_input','current_occurrence_unproven');
  refused(await w.repo.planHistoricalImport({...(await input(w,[h],{out})),currentOccurrence:'ev-nope'}),'invalid_input','current_occurrence_unknown');
  assert.equal((await w.repo.planHistoricalImport({...(await input(w,[h],{out})),currentOccurrence:'ev-k-cur'})).ok,true,'the verified observed current may be confirmed explicitly');
 }
 {
  // only journal-proven history: no observed current exists, so unspecified is NOT the bound event and an explicit nomination of it is refused; proven absence is accepted
  const w=world(),h=holder('tmdb_6950',{label:'jp'});h.generations[0].evidenceKind='journal_proven';
  const out=reconcile([h]);
  refused(await w.repo.planHistoricalImport({...(await input(w,[h],{out})),currentOccurrence:'ev-jp'}),'invalid_input','current_occurrence_unproven');
  const res=await w.repo.importHistorical({...(await input(w,[h],{out})),currentOccurrence:null});
  assert.equal(res.ok,true,JSON.stringify(res));
  const read=await w.repo.readFilm('film:1');
  assert.equal(read.current.boundGenerationId,'ev-jp');assert.equal(read.current.currentGenerationId,null,'no verified current: the bound event is not adopted');
 }
 {
  // two holders of the SAME chosen version that each carry their own live (observed) current is ambiguous, never a silent pick
  const w=world(),a=holder('21io',{label:'amb',supported:2}),b=holder('m77',{label:'amb',supported:2});
  assert.equal(a.versions[0].versionId,b.versions[0].versionId,'both holders carry the identical chosen version');
  for(const [h,k] of [[a,'a'],[b,'b']]){h.generations[0].evidenceKind='journal_proven';h.generations.push(holder(h.key,{label:'amb-'+k,content:'c-amb-'+k,eventId:'ev-amb-'+k}).generations[0]);}
  const out=reconcile([a,b]);
  assert.equal(out.result.outcome,'chosen');
  refused(await w.repo.planHistoricalImport(await input(w,[a,b],{out})),'invalid_input','current_occurrence_ambiguous');
 }
 // a conflict pointer that retains a current, then THAT occurrence is invalidated: the same guarded batch clears it (both decisions), and the replay is a no-op
 for(const mode of ['unresolvable','unproven']){
  const w=world();
  const mk=(inv)=>{const a=holder('tmdb_6950',{label:'a',supported:0,rating:2,prob:0.2,confidence:'low',invalidatedAt:inv}),b=holder('21io',{label:'b',supported:0,rating:5,prob:0.9,confidence:'high'});return [a,b];};
  const first=mk(null),out1=reconcile(first);
  assert.equal(out1.result.outcome,'unresolvable');
  assert.equal((await w.repo.importHistorical(await input(w,first,{out:out1}))).ok,true);
  // stage the pointer as a conflict that RETAINS the occurrence 'ev-a' as its current
  sql(w.file,"UPDATE film_prediction_pointer SET current_fingerprint_generation_id='ev-a' WHERE film_id='film:1' AND state='conflict'");
  assert.equal(sql(w.file,"SELECT current_fingerprint_generation_id c FROM film_prediction_pointer WHERE film_id='film:1'")[0].c,'ev-a');
  let holders=mk('2026-12-02T00:00:00.000Z'),out=reconcile(holders);
  if(mode==='unproven'){
   // another writer's pointer (no reconciliation observations) and a later decision that proves nothing, while the occurrence is invalidated in the same batch
   otherWriter(w);
   holders=mk('2026-12-02T00:00:00.000Z');holders[0].versions[0].payload={...holders[0].versions[0].payload,predictedRating:5};holders[0].versions[0].outcome={...holders[0].versions[0].outcome,predictedRating:5};holders[1].versions[0].payload={...holders[1].versions[0].payload,predictedRating:1};holders[1].versions[0].outcome={...holders[1].versions[0].outcome,predictedRating:1};
   out=reconcile(holders);assert.equal(out.result.outcome,'unproven',out.result.outcome);
  }
  const res=await w.repo.importHistorical(await input(w,holders,{out}));
  assert.equal(res.ok,true,mode+' '+JSON.stringify(res));
  const row=sql(w.file,"SELECT state,current_fingerprint_generation_id c FROM film_prediction_pointer WHERE film_id='film:1'")[0];
  assert.equal(row.state,'conflict');assert.equal(row.c,null,'no successful state names an invalidated occurrence ('+mode+')');
  assert.ok(sql(w.file,"SELECT invalidated_at i FROM film_prediction_fingerprint_generation WHERE generation_event_id='ev-a'")[0].i!==null,'the invalidation is in the same batch');
  const replay=await w.repo.importHistorical(await input(w,holders,{out}));
  assert.equal(replay.ok,true,JSON.stringify(replay));assert.equal(replay.wrote,false,'replay is a no-op ('+mode+')');
 }
 // the recovery source scope must be THIS operation's pinned inventory observation: a different valid digest, or a mapping withdrawn by a failed closing observation, is typed unavailable and carries no mapping
 {
  const w=world(),h=holder('tmdb_6950',{label:'rs'});
  const plan=async recovery=>w.repo.planHistoricalImport(await input(w,[h],{control:{recovery}}));
  const good=await plan({mapped:[],revision:3,complete:true,absenceProven:true,sourceScope:'b'.repeat(64)});
  assert.equal(good.recovery.status,'none_proven');assert.equal(good.recovery.sourceScope,'b'.repeat(64));
  const other=await plan({mapped:[],revision:3,complete:true,absenceProven:true,sourceScope:'c'.repeat(64)});
  assert.equal(other.ok,true,JSON.stringify(other));assert.equal(other.recovery.status,'unavailable');assert.equal(other.recovery.blocker,'recovery_scope_mismatch');assert.equal(other.recovery.sourceScope,null);assert.equal(other.recovery.mapped,0);
  const withdrawn=await plan({mapped:[],revision:3,complete:false,withdrawn:'mapping_moved',sourceScope:'b'.repeat(64)});
  assert.equal(withdrawn.recovery.status,'unavailable');assert.equal(withdrawn.recovery.blocker,'recovery_withdrawn');assert.equal(withdrawn.recovery.receipt,false);
 }
}

// ---- 8d. the input observation is the one the verified operation pinned --------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world(),h=holder('tmdb_6950',{label:'so'}),out=reconcile([h]);
 const base=await input(w,[h],{out});
 const planRaw=extra=>w.repo.planHistoricalImport({...base,...extra});
 refused(await planRaw({sourceObservation:undefined}),'fence_required','source_observation_required');
 refused(await planRaw({sourceObservation:{loaderVersion:1}}),'fence_required','source_observation_mismatch');
 refused(await planRaw({sourceObservation:{...SOURCE,inventoryDigest:'c'.repeat(64)}}),'fence_required','source_observation_mismatch');
 refused(await planRaw({sourceObservation:{...SOURCE,loaderVersion:2}}),'fence_required','source_observation_mismatch');
 refused(await planRaw({provider:{...base.provider,sourcePin:{...SOURCE,inventoryDigest:'d'.repeat(64)}}}),'fence_required','provider_source_mismatch');
 refused(await planRaw({provider:{recompute:base.provider.recompute,sourcePin:undefined}}),'fence_required','provider_source_mismatch');
 // a perfectly valid operation B (another inventory pin) with the valid holders, spellings and decision of observation A, recovery omitted: refused, nothing planned, nothing written
 const before=snapshot(w.file);
 const opB=w.pin('opB',{source:{loaderVersion:1,inventoryDigest:'e'.repeat(64)}});
 refused(await planRaw({fence:w.fence({},opB)}),'fence_required','source_observation_mismatch');
 refused(await w.repo.importHistorical({...base,fence:w.fence({},opB)}),'fence_required','source_observation_mismatch');
 assert.equal(snapshot(w.file),before,'nothing was written');
 // the same operation B with the observation of B on the input but the provider of A is refused too, and the recompute is told the pin it must answer under
 refused(await planRaw({fence:w.fence({},opB),sourceObservation:{loaderVersion:1,inventoryDigest:'e'.repeat(64)}}),'fence_required','provider_source_mismatch');
 let told=null;
 const seen=await planRaw({provider:{recompute:async args=>{told=args.source;return base.provider.recompute(args);},sourcePin:SOURCE}});
 assert.equal(seen.ok,true,JSON.stringify(seen));assert.deepEqual(told,SOURCE);
}

// ---- 9. composition with the P8 acknowledgement in ONE batch ----------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 // both authority markers in D1 mode, exactly as the P8 snapshot readiness requires (the same statements the flow library issues)
 const g=sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(w.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(w.file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;
 // the full chain includes the 0075 carrier
 const SRC={loaderVersion:1,inventoryDigest:'b'.repeat(64)};
 const token=SB.snapshotToken(await MC.readControl(w.db),{source:SRC});
 const counts={films:2,inventoried:4,recorded:4,unaccounted:0,fenced:0,unavailable:0};
 const operation=SB.operationBinding({token,manifestDigest:H('manifest'),counts,limits:{pageLimit:50,maxPages:100}});
 const receipt=SB.baselineReceiptOf({operation,counts});
 const f1=holder('tmdb_6950',{label:'one',supported:2}),f2=holder('tmdb_9',{label:'two',supported:2,spelling:'tmdb_9'});
 const plans=[];
 for(const [film,hs] of [['film:1',[f1]],['film:2',[f2]]]){
  const out=reconcile(hs,film);
  plans.push(await w.repo.planHistoricalImport({filmId:film,expected:{state:'absent'},holders:hs,reconciled:out,identity:{spellings:spellingsOf(film)},provider:providerOf(),fence:w.fence({},operation)}));
  assert.equal(plans[plans.length-1].ok,true,JSON.stringify(plans[plans.length-1]));
 }
 const composed=R.composeImportPlans(plans,{operation});
 assert.deepEqual(composed.films,['film:1','film:2']);
 assert.equal(composed.operationDigest,operation.digest,'the composed batch is pinned to the exact P8 operation');
 {const tightOp=SB.operationBinding({token:operation.token,manifestDigest:operation.manifestDigest,counts:operation.counts,limits:{...operation.limits,maxWriteStatements:composed.statements.length+SB.ACK_BATCH_STATEMENTS-1}});
  const tightPlans=[];for(const [film,hs] of [['film:1',[f1]],['film:2',[f2]]])tightPlans.push(await w.repo.planHistoricalImport({filmId:film,expected:{state:'absent'},holders:hs,reconciled:reconcile(hs,film),identity:{spellings:spellingsOf(film)},provider:providerOf(),fence:w.fence({},tightOp)}));
  assert.throws(()=>R.composeImportPlans(tightPlans,{operation:tightOp}),/composed_statements/,'apply plus the mandatory acknowledgement must fit the operation write allowance');
  const exactOp=SB.operationBinding({token:operation.token,manifestDigest:operation.manifestDigest,counts:operation.counts,limits:{...operation.limits,maxWriteStatements:composed.statements.length+SB.ACK_BATCH_STATEMENTS}});
  const exactPlans=[];for(const [film,hs] of [['film:1',[f1]],['film:2',[f2]]])exactPlans.push(await w.repo.planHistoricalImport({filmId:film,expected:{state:'absent'},holders:hs,reconciled:reconcile(hs,film),identity:{spellings:spellingsOf(film)},provider:providerOf(),fence:w.fence({},exactOp)}));
  assert.equal(R.composeImportPlans(exactPlans,{operation:exactOp}).statements.length+SB.ACK_BATCH_STATEMENTS,exactOp.limits.maxWriteStatements,'an exact fit composes');}
 assert.deepEqual([composed.recovery.claimable,composed.recovery.owner],[false,'G4'],'a deferred recovery status is not a coverage or closure receipt: no acknowledgement can claim it from this batch');
 {const other=await w.repo.planHistoricalImport({filmId:'film:2',expected:{state:'absent'},holders:[f2],reconciled:reconcile([f2],'film:2'),identity:{spellings:spellingsOf('film:2')},provider:providerOf(),fence:w.fence({},'other')});
  assert.throws(()=>R.composeImportPlans([plans[0],other],{operation}),/operation_mismatch/);}
 assert.equal(composed.statements.length,plans[0].fence.length+plans[0].body.length+plans[1].body.length,'the shared fence appears once');
 assert.equal(composed.accounting.statements,composed.statements.length);
 // a stale acknowledgement (the previous state does not match) refuses the whole batch: the Films roll back WITH it
 const ack0={passId:operation.token.passId,appliedSeq:operation.token.activatedSeq,lastCommitId:null,applied:{...operation.token.baselines}};
 const first=SB.ackStatements({previous:null,next:ack0,operation,baselineReceipt:receipt.digest,coverage:null,at:T});
 const cov1={passId:operation.token.passId,verified:{main:1,aux:0,recovery:0},stamp:'s1'},cov2={passId:operation.token.passId,verified:{main:2,aux:0,recovery:0},stamp:'s2'};
 const stale=SB.ackStatements({previous:{...ack0,bindingDigest:operation.digest,baselineReceipt:receipt.digest,coverage:cov1},next:ack0,operation,baselineReceipt:receipt.digest,coverage:cov2,at:T});
 const empty=snapshot(w.file);
 await assert.rejects(()=>w.db.batch([...composed.statements,...stale].map(([text,params])=>w.db.prepare(text).bind(...params))),/ok = 1|CHECK/);
 assert.equal(snapshot(w.file),empty,'the Films did not land without their acknowledgement');assert.equal(count(w.file,'prediction_shadow_ack'),0);
 // the matching acknowledgement lands atomically with both Films
 await w.db.batch([...composed.statements,...first].map(([text,params])=>w.db.prepare(text).bind(...params)));
 assert.equal(count(w.file,'film_prediction_pointer'),2);assert.equal(count(w.file,'prediction_shadow_ack'),1);
 assert.equal(composed.statements.length+first.length,composed.accounting.statements+3,'the acknowledgement adds the structural three statements');
 // replaying the composition: plans are now empty and compose to nothing; the acknowledgement alone advances
 const replans=[];
 for(const [film,hs] of [['film:1',[f1]],['film:2',[f2]]])replans.push(await w.repo.planHistoricalImport({filmId:film,expected:await w.current(film),holders:hs,reconciled:reconcile(hs,film),identity:{spellings:spellingsOf(film)},provider:providerOf(),fence:w.fence({},operation)}));
 assert.ok(replans.every(p=>p.outcome==='replay'));
 // a replay is not silently dropped: it composes to its guards (owner, pointer, retry state) behind the one shared fence, so a pointer, owner or retry change before the ack refuses the whole batch
 const replayed=R.composeImportPlans(replans,{operation});
 assert.equal(replayed.statements.length,replans[0].fence.length+4+4,'one shared fence, four guards per replayed Film');
 // plans with different fences cannot be composed; a refused plan cannot be composed
 const odd=await w.repo.planHistoricalImport({filmId:'film:2',expected:await w.current('film:2'),holders:[f2],reconciled:reconcile([f2],'film:2'),identity:{spellings:spellingsOf('film:2')},provider:providerOf(),fence:w.fence({authority:{generation:g}})});
 assert.equal(odd.outcome,'replay');
 const w2=world();
 const p1=await w2.repo.planHistoricalImport({filmId:'film:1',expected:{state:'absent'},holders:[f1],reconciled:reconcile([f1]),identity:{spellings:spellingsOf('film:1')},provider:providerOf(),fence:w2.fence()});
 const p2=await w2.repo.planHistoricalImport({filmId:'film:2',expected:{state:'absent'},holders:[f2],reconciled:reconcile([f2],'film:2'),identity:{spellings:spellingsOf('film:2')},provider:providerOf(),fence:w2.fence({authority:{generation:g}})});
 assert.throws(()=>R.composeImportPlans([p1,p2],{operation:w2.op}),/fence_mismatch/);
 assert.throws(()=>R.composeImportPlans([p1,{ok:false}],{operation:w2.op}),/invalid_input/);
 assert.throws(()=>R.composeImportPlans([p1,p1],{operation:w2.op}),/duplicate_film/);
 // replay-only composition: the guards fail the batch when the owner, the pointer or the retry state moved between the pre-read and the batch (a replay is not evidence for an ack then), and hold when nothing moved
 const batchOf=statements=>w.db.batch(statements.map(([text,params])=>w.db.prepare(text).bind(...params)));
 const guardedReplay=R.composeImportPlans(replans,{operation});
 await batchOf(guardedReplay.statements);
 sql(w.file,"INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) VALUES ('film:1',1,NULL,'"+T+"','submit_failure',NULL,NULL,'"+T+"')");
 await assert.rejects(()=>batchOf(guardedReplay.statements),/ok = 1|CHECK/,'a retry row that appeared after the replay was planned refuses the batch');
 sql(w.file,"DELETE FROM film_prediction_retry WHERE film_id='film:1'");
 const frozen=snapshot(w.file);
 sql(w.file,"UPDATE film_prediction_pointer SET current_fingerprint_generation_id=NULL WHERE film_id='film:2'");
 const moved=snapshot(w.file);
 await assert.rejects(()=>batchOf(guardedReplay.statements),/ok = 1|CHECK/,'a moved pointer refuses a replay-only batch');
 assert.equal(snapshot(w.file),moved,'the refused batch changed nothing');
 assert.notEqual(frozen,moved);
 // the oversized statement is refused on the exposed plan and composition path, not only inside commit()
 const big=holder('tmdb_6950',{label:'big2',supported:2});big.versions[0].payload.padding='x'.repeat(R.STATEMENT_BYTES);big.versions[0].versionId=R.versionIdOf(big.versions[0].payload);big.versions[0].source.contentHash=sha256Hex(canonicalJson(big.versions[0].payload));
 const w3=world();
 const bigPlan=await w3.repo.planHistoricalImport({filmId:'film:1',expected:{state:'absent'},holders:[big],reconciled:reconcile([big]),identity:{spellings:spellingsOf('film:1')},provider:providerOf(),fence:w3.fence()});
 assert.equal(bigPlan.ok,false);assert.equal(bigPlan.refusal,'payload_too_large');
 assert.throws(()=>R.composeImportPlans([{...p1,body:[...p1.body,['SELECT ?',['x'.repeat(R.STATEMENT_BYTES)]]]}],{operation:w2.op}),/payload_too_large/);
}

// ---- 10. dormant: the writer has no caller, no lease, no model and no clock of its own -------------------------------------------------------------------------------------------------------------------------
{
 const source=fs.readFileSync('src/film-prediction-repository.js','utf8');
 const importers=[...source.matchAll(/^import .* from '(.*)';/gm)].map(m=>m[1]).sort();
 assert.deepEqual(importers,['./catalog-enrichment-plan.js','./film-prediction-reconciler.js','./film-removal-sql.js','./prediction-aux-d1.js','./prediction-d1.js','./prediction-migration-control.js','./prediction-model-input.js','./prediction-profile-store.js','./prediction-shadow-backfill.js','./sha256-sync.js'],'only the  P4/P8 imports of the repository are the shared pure identity helpers and the pure operation verification (no consumer, no ledger, no ack writer, no comparison)');
 const files=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(path.join(dir,e.name)):/\.(js|mjs)$/.test(e.name)?[path.join(dir,e.name)]:[]);
 const runtime=[...files('src'),...files('scripts'),'build.mjs'].filter(f=>fs.existsSync(f));
 const callers=runtime.filter(f=>f!=='src/film-prediction-repository.js'&&f!=='src/prediction-shadow-operator.js'&&f!=='scripts/test-classification.mjs'&&/planHistoricalImport|importHistorical|composeImportPlans|historicalImportSetOf/.test(fs.readFileSync(f,'utf8')));
 assert.deepEqual(callers,[],'no Worker, route, script, runner or tool calls the import writer (the dormant AIR-925 operator is the offline cycle that plans and commits it)');
 const body=source.slice(source.indexOf('async function planHistoricalImport'),source.indexOf('function ownerRefusal'));
 assert.doesNotMatch(body,/leaseGuardStatement|prediction_lease|Date\.now|new Date\(|Math\.random|fetch\(|R2|generated_with/,'the import path has no lease, no clock, no randomness and no basis of its own');
 const code=source.replace(/\/\/.*$/gm,'');
 assert.ok(!/reconcileHolders|reconcileCorpus|mapControlRecords/.test(code),'the writer runs no comparison itself: the decision is recomputed only through the injected provider');
}
console.log('film-prediction-import: ok');
