// AIR-918 (ADR 0245 node P17b): offline proof of the addressed per-Film state adapter (src/film-prediction-film-state.js) and of its dormant seam in `readFilmState` / `readFilmStateCurrent` (src/enrichment.js).
// REAL migration chain (0064 relational tables) through the sqlite D1 stand-in, the REAL P2 repository and the REAL P17a facade for the `film_id` branch. The `legacy` branch is the unchanged old read, observed by a spy.
// No production, no R2, no network, no model.
import {assertBundleReachability} from './prediction-p17e-reachability.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as R from '../src/film-prediction-repository.js';
import * as F from '../src/film-prediction-read-facade.js';
import * as S from '../src/film-prediction-film-state.js';
import {BASIS_VERSION} from '../src/prediction-model-input.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const H=label=>sha256Hex('p17b:'+label);
const T='2026-12-10T10:00:00.000Z';
const RUN='run1';
let tick=0;
const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();

// ---- a world: the real chain, canonical Films, a live runner lease, a spying D1 binding --------------------------------------------------------------------------------------------------------------------------
const file=migrated();
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[1,2,3,4,5,6,7].map(i=>`('film:${i}',1,'Film ${i}','${T}')`).join(','));
sql(file,"INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'{\"runId\":\"run1\",\"epoch\":1,\"submitGate\":{\"token\":\"tok\"}}')");
sql(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:3','film:1','"+T+"')");
const statements=[];
let batches=0,tamper=null,failBatch=null;
const inner=d1Standin(file);
const db={
 prepare(text){statements.push(text);return inner.prepare(text);},
 async batch(list){batches++;if(failBatch)throw failBatch;const out=await inner.batch(list);return tamper?tamper(out):out;},
};
const repo=R.createFilmPredictionRepository(db,{now:clock});
const fence=()=>({control:{},lease:{runId:RUN,epoch:1,token:'tok'}});
const basis=label=>({basis_version:BASIS_VERSION,year_state:'present',year_digest:H(label+':y'),year_digest_source:'field_row',runtime_state:'present',runtime_digest:H(label+':r'),runtime_digest_source:'field_row',synopsis_state:'present',synopsis_digest:H(label+':s'),synopsis_digest_source:'value',
 genres_state:'missing',genres_digest:null,genres_digest_source:null,original_title_state:'present',original_title:'Original '+label,credits_state:'present',credits_signature:'director:p1',credits_people_version:1});
const FP=(content,schemaVersion=1)=>R.fingerprintIdentityOf({content,kind:'fixture',plotMechanics:['twist:'+content],fingerprintSchemaVersion:schemaVersion});
const gen=({content='c1',discriminator=0,inputDigest='d1',generatedAt=T,schemaVersion=1,promptVersion=1}={})=>({runId:RUN,inputDigest,discriminator,...FP(content,schemaVersion),schemaVersion,promptVersion,produced:'generated',generatedAt});
const payloadFor=(filmId,g,extra={})=>({filmId,predictedRating:3.5,probability4Plus:0.45,confidence:'medium',tasteProfileVersion:1,tasteProfileHash:H('profile'),fingerprintHash:g.fingerprintHash,fingerprintSchemaVersion:g.schemaVersion,fingerprintPromptVersion:1,predictionPromptVersion:1,runId:RUN,generatedAt:T,...extra});
const versionFor=(filmId,g,extra)=>{const payload=payloadFor(filmId,g,extra);return {versionId:R.versionIdOf(payload),payloadJson:canonicalJson(payload),predictedRating:payload.predictedRating,probability4Plus:payload.probability4Plus,confidence:payload.confidence,profileVersion:1,profileHash:H('profile'),predictionPromptVersion:1,runId:RUN,generatedAt:T};};
const current=async filmId=>R.expectedFromOutcome((await repo.readCurrent([filmId]))[filmId]);
async function commit(filmId,{content='c1',expected,extra={}}={}){
 const g=gen({content,inputDigest:'d-'+content+'-'+filmId});
 const result=await repo.commitVersion({filmId,expected:expected??{state:'absent'},version:versionFor(filmId,g,extra),generation:g,basis:basis('v:'+content),generationBasis:basis('g:'+content),fence:fence()});
 assert.equal(result.ok,true,JSON.stringify(result));
 return {g,result};
}

// film:1 present with a regenerated, independent current generation; film:2 absent; film:3 redirected; film:5 conflict; film:6 present with a long lineage
const first=await commit('film:1',{content:'c1'});
const regenerated=gen({content:'c2',inputDigest:'d-c2'});
assert.equal((await repo.recordGeneration({filmId:'film:1',expected:await current('film:1'),generation:regenerated,basis:basis('g:c2'),fence:fence()})).ok,true);
await commit('film:5',{content:'c5'});
assert.equal((await repo.markConflict({filmId:'film:5',expected:await current('film:5'),reason:'material_disagreement',fence:fence()})).ok,true);
await commit('film:6',{content:'k0'});
for(let i=1;i<=6;i++)await commit('film:6',{content:'k'+i,expected:await current('film:6'),extra:{label:'v'+i}});

// ---- the facade: route injected, legacy branch is the sentinel --------------------------------------------------------------------------------------------------------------------------------------------------
let route={route:'film_id',token:'m1'};
let routeReads=0;
const facade=F.createPredictionReadFacade({repository:repo,legacy:S.legacySentinel,readRoute:async()=>{routeReads++;return route;}});
const bridge={'tmdb_11':{state:'ok',filmId:'film:1'},'tmdb_12':{state:'absent'},'tmdb_13':{state:'retired'},'tmdb_14':{state:'conflict'},'LID1':{state:'ok',filmId:'film:2'}};
let resolved=[];
const reader=S.createFilmStateReader({facade,resolveFilmId:async id=>{resolved.push(id);if(id==='tmdb_15')throw Object.assign(new Error('boom'),{code:'canonical_read_unavailable'});return bridge[id];}});

// 1. film_id route: every typed outcome from the real 0064 tables, by canonical film.id
{
 const one=await reader.state('film:1');
 assert.equal(one.state,'present');assert.equal(one.route,'film_id');assert.equal(one.token,'m1');
 assert.equal(one.prediction.payload.filmId,'film:1');
 assert.equal(one.prediction.payload.fingerprintHash,first.g.fingerprintHash,'the prediction stays bound to ITS generation');
 assert.equal(one.bound.fingerprintHash,first.g.fingerprintHash);
 assert.equal(one.fingerprint.fingerprintHash,regenerated.fingerprintHash,'the current usable generation is independent of the bound one');
 assert.notEqual(one.fingerprint.fingerprintHash,one.bound.fingerprintHash);
 assert.equal(one.fingerprint.generationId,one.currentGenerationId);assert.equal(one.fingerprint.invalidatedAt,null);
 assert.deepEqual(one.fingerprint.body.plotMechanics,['twist:c2']);
 assert.equal((await reader.state('film:2')).state,'absent');
 const moved=await reader.state('film:3');assert.deepEqual([moved.state,moved.to],['redirected','film:1']);
 assert.equal((await reader.state('film:404')).state,'unknown_film');
 assert.equal((await reader.state('tmdb_5')).state,'unknown_film','a historical key is never a canonical id');
 const conflict=await reader.state('film:5');
 assert.deepEqual([conflict.state,conflict.reason],['conflict','material_disagreement']);
 assert.ok(conflict.fingerprint,'the independent current generation of a conflicting Film stays visible');
}

// 2. exact generation: invalidating the current generation is visible, the prediction and its bound generation are untouched
{
 const eventId=(await repo.readCurrent(['film:1']))['film:1'].currentGenerationId;
 assert.equal((await repo.invalidateGeneration({filmId:'film:1',eventId,fence:fence()})).ok,true);
 const out=await reader.state('film:1');
 assert.equal(out.state,'present');
 assert.ok(out.fingerprint.invalidatedAt,'the one-way invalidation is carried');
 assert.equal(out.bound.invalidatedAt,null);
 const legacy=S.legacyShapeOf(await reader.state('film:1'));
 assert.ok(legacy.fingerprint.invalidatedAt,'the legacy consumer sees `invalidatedAt` and judges the fingerprint not current');
}

// 3. bounded addressed read: ONE coherent D1 batch of five keyed statements, a cost independent of lineage and catalog; no lineage, retry, reconciliation, assessment, basis or legacy table; content only for the current generation
{
 const cost=async id=>{const before=statements.length,b0=batches;const out=await reader.state(id);return {text:statements.slice(before),batches:batches-b0,out};};
 const small=await cost('film:1'),long=await cost('film:6'),absent=await cost('film:2');
 for(const one of [small,long,absent]){assert.equal(one.text.length,5,'five keyed statements, no more');assert.equal(one.batches,1,'one D1 batch: one coherent observation');}
 for(const text of [...small.text,...long.text]){
  assert.doesNotMatch(text,/film_prediction_lineage|film_prediction_retry|film_prediction_reconciliation|film_prediction_assessment|film_prediction_basis|prediction_profile|(?<![a-z_])prediction_(pointer|queue|fingerprint)\b/,'no lineage, retry, reconciliation, assessment, basis, legacy or queue table: '+text);
  assert.match(text,/json_each\(\?\)|WHERE p\.film_id=\?/,'keyed by film.id: '+text);
 }
 assert.ok(small.text.some(text=>/film_prediction_version/.test(text))&&small.text.some(text=>/film_prediction_fingerprint_generation/.test(text)));
 assert.equal(small.text.filter(text=>/features_json/.test(text)).length,1,'the content body is selected by one statement, and only for the current generation');
 assert.match(small.text.find(text=>/features_json/.test(text)),/CASE WHEN g\.generation_event_id=p\.current_fingerprint_generation_id AND LENGTH\(CAST\(c\.features_json AS BLOB\)\)<=\? THEN c\.features_json END/,'the content body is bounded in the statement and only for the current generation');
 assert.match(small.text.find(text=>/payload_json/.test(text)),/CASE WHEN LENGTH\(CAST\(v\.payload_json AS BLOB\)\)<=\? THEN v\.payload_json END/,'the payload is bounded in the statement');
 assert.equal(small.out.cost.statements,5);assert.equal(small.out.cost.allowance,R.STATE_PAYLOAD_BYTES);
 assert.ok(small.out.cost.observedBodyOctets>0&&small.out.cost.observedBodyOctets<small.out.cost.octets);
 assert.ok(small.out.cost.octets>0&&small.out.cost.octets<8000,'actual materialized octets are reported and small: '+small.out.cost.octets);
 assert.ok(long.out.cost.octets<8000,'a six-version lineage does not grow the answer: '+long.out.cost.octets);
 assert.ok(absent.out.cost.octets<400);
 assert.ok((await repo.readLineage('film:6')).total>=6);
 // coherence: pointer, version and generations come from one batch; the same Film read twice with no write between is identical
 assert.deepEqual((await reader.state('film:6')).prediction,(await reader.state('film:6')).prediction);
}

// 3b. evidence independence and occurrence provenance
{
 // equal content, different occurrences: the same fingerprint hash, two generation rows, each with ITS OWN generatedAt (the recovery fingerprint token names it)
 const eq=gen({content:'c2',inputDigest:'d-c2-again',discriminator:1,generatedAt:'2026-12-11T10:00:00.000Z'});
 assert.equal(eq.fingerprintHash,regenerated.fingerprintHash);
 const before=await reader.state('film:1');
 assert.equal((await repo.recordGeneration({filmId:'film:1',expected:await current('film:1'),generation:eq,basis:basis('g:c2b'),fence:fence()})).ok,true);
 const after=await reader.state('film:1');
 assert.equal(after.fingerprint.fingerprintHash,before.fingerprint.fingerprintHash);
 assert.notEqual(after.fingerprint.generationId,before.fingerprint.generationId,'a different occurrence');
 assert.equal(after.fingerprint.generatedAt,'2026-12-11T10:00:00.000Z','generatedAt comes from the generation row');
 assert.notEqual(after.fingerprint.generatedAt,before.fingerprint.generatedAt);
 const tokens=await Promise.all([before,after].map(async typed=>S.legacyShapeOf(typed).fingerprint));
 assert.notEqual(tokens[0].generatedAt,tokens[1].generatedAt,'the legacy fingerprint distinguishes equal-content occurrences');
 assert.equal(tokens[1].fingerprintHash,tokens[0].fingerprintHash);
 // the bound generation is a different occurrence of different content: reported independently, with its own provenance
 assert.equal(after.sameGeneration,false);assert.equal(after.bound.generatedAt,T);assert.notEqual(after.bound.generationId,after.fingerprint.generationId);
 // a Film whose current generation IS its bound generation reads one generation row and says so
 assert.equal((await reader.state('film:6')).sameGeneration,true);
 // a generation recorded before any version is evidence, not a current generation: the Film has no pointer, so it is absent and no fingerprint is guessed from history
 const lone=gen({content:'lone',inputDigest:'d-lone'});
 assert.equal((await repo.recordGeneration({filmId:'film:2',expected:{state:'absent'},generation:lone,basis:basis('g:lone'),fence:fence()})).ok,true);
 const none=await reader.state('film:2');
 assert.deepEqual([none.state,none.fingerprint],['absent',undefined]);
 assert.deepEqual(S.legacyShapeOf(none),{fingerprint:null,predictions:null});
 // independent failure of the CURRENT generation evidence withdraws the fingerprint alone, never the prediction; the legacy boundary refuses rather than reading it as "no fingerprint"
 tamper=out=>{const rows=out[4].results.map(row=>Number(row.is_current)===1?{...row,features_json:row.features_json.replace('twist','twisT')}:row);return out.map((one,i)=>i===4?{...one,results:rows}:one);};
 const bad=await reader.state('film:1');
 tamper=null;
 assert.equal(bad.state,'present');assert.equal(bad.fingerprint,null);assert.equal(bad.fingerprintProblem,'current_content_unreadable');
 assert.equal(bad.prediction.payload.filmId,'film:1','the prediction is not withdrawn by the fingerprint evidence');
 assert.throws(()=>S.legacyShapeOf(bad),S.FilmStateError);
 // a moved pointer between observations is impossible inside one batch; a batch that disagrees with itself (the version of another pointer) is a typed binding refusal
 tamper=out=>out.map((one,i)=>i===3?{...one,results:one.results.map(row=>({...row,version_id:'moved'}))}:one);
 const moved=await reader.state('film:1');tamper=null;
 assert.deepEqual([moved.state,moved.reason],['unknown','version_identity_mismatch']);
 assert.equal((await reader.state('film:1')).state,'present');
}

// 3c. the payload allowance is measured in UTF-8 octets at the statement boundary, on the real migrated schema: a larger stored body is a typed resource answer, never read into the Worker and never truncated
{
 const big=n=>({label:'Ж'.repeat(n)});                       // two octets per character: the octet count, not the character count, is what is bounded
 // a large body the existing writers accept (below the per-statement write bound) is returned whole, and the cost reports what was really materialized
 await commit('film:4',{content:'big',extra:big(40000)});
 const large=await reader.state('film:4');
 assert.equal(large.state,'present');assert.equal(large.prediction.payload.label.length,40000);
 assert.ok(large.cost.observedBodyOctets>80000&&large.cost.observedBodyOctets<=R.STATE_PAYLOAD_BYTES,'observed body octets: '+large.cost.observedBodyOctets);
 assert.ok(large.cost.octets>=large.cost.observedBodyOctets,'the materialized octets include the body: '+large.cost.octets);
 // the writer itself refuses a body it could not bind in one statement: no writer can create a record above the allowance
 const g7=gen({content:'o',inputDigest:'d-o'});
 const refusedWrite=await repo.commitVersion({filmId:'film:7',expected:{state:'absent'},version:versionFor('film:7',g7,big(60000)),generation:g7,basis:basis('v:o'),generationBasis:basis('g:o'),fence:fence()});
 assert.equal(refusedWrite.ok,false);assert.match(JSON.stringify(refusedWrite),/payload_too_large/,'the writer refuses a body it cannot bind in one statement: '+JSON.stringify(refusedWrite));
 // a historical or imported row can still exceed it (payload_json has no length constraint in 0064): a normal Film is rewritten in place, with the immutability trigger lifted for this fixture only
 await commit('film:7',{content:'o'});
 sql(file,'DROP TRIGGER film_prediction_version_no_update');
 sql(file,`UPDATE film_prediction_version SET payload_json='${JSON.stringify(big(60000))}' WHERE film_id='film:7'`);
 sql(file,"CREATE TRIGGER film_prediction_version_no_update BEFORE UPDATE ON film_prediction_version BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;");
 const before=statements.length;
 const over=await reader.state('film:7');
 assert.deepEqual([over.state,over.reason],['unknown','payload_too_large'],'typed resource refusal, not an absence');
 assert.match(over.detail,/^12\d{4} > 102400$/,'the observed octets and the allowance are reported: '+over.detail);
 assert.ok(over.cost.octets<2000,'the oversized body was not materialized: '+over.cost.octets);assert.ok(over.cost.observedBodyOctets>R.STATE_PAYLOAD_BYTES);
 assert.equal(statements.length-before,5,'still five statements and one batch');
 assert.throws(()=>S.legacyShapeOf(over),S.FilmStateError);
}

// 3d. AIR-918 third review. (a) an imported historical version keeps its ORIGINAL hashed payload (never rewritten, the version id stays the sha256 of that payload) and is bound by row ownership plus the verified
// generation binding, with a bounded trusted identity proof of a historical payload spelling; (b) the current occurrence's own provenance and evidence (produced incl. unknown, producedFields, separate evidence, legacy
// record) are carried from the generation row and overlay the content body.
{
 const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
 const nul=value=>value==null?'NULL':q(value);
 sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[8,9,10,11,12,13,14,15,16,17,18].map(i=>`('film:${i}',1,'Film ${i}','${T}')`).join(','));
 // Direct rows of the shapes the P2 repository defines for an import / a submit occurrence (the importer itself is not on main): no repository write, no payload rewrite.
 function seed(filmId,{origin='legacy_import',payload,body={},produced='generated',producedFields=null,evidence=null,legacy=null,stamp='recorded',generated=T}){
  const fp=R.fingerprintIdentityOf({kind:'fixture',plotMechanics:['t:'+filmId],fingerprintSchemaVersion:1,...body});
  const payloadJson=canonicalJson({...payload,...(payload.fingerprintHash==='@'?{fingerprintHash:fp.fingerprintHash}:{})});
  const versionId=sha256Hex(payloadJson),gid='gen:'+filmId;
  const fixed=JSON.parse(payloadJson);
  const sub=origin==='submit';
  sql(file,'PRAGMA foreign_keys=ON;INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES ('+[q(filmId),q(fp.fingerprintHash),q(fp.featuresJson),q(fp.contentSha256),q(T)].join(',')+')');
  sql(file,'INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,run_id,input_digest,discriminator,produced,produced_fields_json,generated_at,legacy_record_json,evidence_json,created_at) VALUES ('+[q(filmId),q(gid),q(fp.fingerprintHash),1,1,q(stamp),q(origin),sub?q('rs-'+filmId):'NULL',sub?q('ds-'+filmId):'NULL',0,q(produced),nul(producedFields&&JSON.stringify(producedFields)),nul(produced==='unknown'?null:generated),nul(legacy&&JSON.stringify(legacy)),nul(evidence&&JSON.stringify(evidence)),q(T)].join(',')+')');
  sql(file,'INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES ('+[q(filmId),q(versionId),3.5,0.45,q('medium'),1,q(H('profile')),1,'NULL',q(T),q(gid),q(fp.fingerprintHash),1,q(payloadJson),q(sha256Hex(payloadJson)),q(T)].join(',')+')');
  sql(file,'INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES ('+[q(filmId),q('present'),q(versionId),q(gid),q(T)].join(',')+')');
  return {fp,versionId,payload:fixed};
 }
 const base={predictedRating:3.5,probability4Plus:0.45,confidence:'medium',tasteProfileVersion:1,tasteProfileHash:H('profile'),predictionPromptVersion:1,generatedAt:T};
 bridge.tmdb_91={state:'ok',filmId:'film:9'};bridge.tmdb_92={state:'ok',filmId:'film:2'};bridge.tmdb_93={state:'conflict'};bridge.tmdb_94={state:'ok',filmId:'film:12'};
 const reads=()=>statements.length;

 // film:8, an import whose payload names no Film, no hash and no schema: owned by the row, served exactly, produced stays unknown and the legacy record keeps its `previous`.
 const a=seed('film:8',{payload:{...base},produced:'unknown',legacy:{filmId:'tmdb_80',produced:'restored',previous:{fingerprintHash:'9'.repeat(64),generatedAt:T}},body:{evidence:{inline:true},generatedAt:'2020-01-01T00:00:00.000Z',invalidatedAt:'2020-02-02T00:00:00.000Z'}});
 const s8=await reader.state('film:8');
 assert.equal(s8.state,'present',JSON.stringify(s8));
 assert.deepEqual(s8.prediction.payload,a.payload,'the original payload, not rewritten');assert.equal(s8.prediction.versionId,a.versionId);assert.equal(sha256Hex(canonicalJson(s8.prediction.payload)),a.versionId,'the version id is still the digest of the original payload');
 assert.equal(s8.bound.origin,'legacy_import');assert.equal(s8.fingerprint.produced,'unknown');assert.equal(s8.fingerprint.previous.generatedAt,T);assert.equal(s8.fingerprint.legacyRecord.produced,'restored');
 const shape8=S.legacyShapeOf(s8).fingerprint;
 assert.deepEqual([s8.fingerprint.generatedAt,s8.fingerprint.invalidatedAt],[null,null],'absent row timestamps stay absent: a body date is not occurrence provenance');assert.equal(s8.fingerprint.body.generatedAt,undefined);assert.equal(s8.fingerprint.body.invalidatedAt,undefined);
 assert.equal(Object.hasOwn(shape8,'generatedAt'),false);assert.equal(Object.hasOwn(shape8,'invalidatedAt'),false,'nothing leaks at the legacy boundary');
 assert.equal(shape8.produced,'unknown','the authoritative produced overlays the body, a body key never stands for it');assert.deepEqual(shape8.evidence,{inline:true},'verified inline evidence of the imported body');assert.equal(shape8.previous.generatedAt,T);

 // film:9, a historical spelling in the payload: proved by the trusted bridge (resolved twice) under canonical and historical addressing; film:2 owns a foreign spelling; a conflicting, absent or moved identity is unproved.
 const b=seed('film:9',{payload:{filmId:'tmdb_91',...base,fingerprintHash:'@',fingerprintSchemaVersion:1}});
 resolved=[];
 const s9=await reader.state('film:9');
 assert.equal(s9.state,'present');assert.deepEqual(s9.prediction.payload,b.payload);assert.equal(s9.prediction.payload.filmId,'tmdb_91','the historical spelling is kept in the payload');assert.deepEqual(resolved,['tmdb_91','tmdb_91'],'resolved twice, fenced');
 resolved=[];route={route:'film_id',token:'m1'};
 await reader.state('film:9');
 const foreign=seed('film:10',{payload:{filmId:'tmdb_92',...base}});
 assert.deepEqual([(await reader.state('film:10')).reason,(await reader.state('film:10')).detail],['payload_film_unproved','identity_foreign']);
 seed('film:11',{payload:{filmId:'tmdb_93',...base}});
 assert.equal((await reader.state('film:11')).detail,'identity_conflict');
 seed('film:12',{payload:{filmId:'tmdb_94',...base}});
 let flips=0;const saved=bridge.tmdb_94;Object.defineProperty(bridge,'tmdb_94',{configurable:true,get(){return ++flips===1?saved:{state:'ok',filmId:'film:2'};}});
 assert.equal((await reader.state('film:12')).detail,'identity_moved','an identity that moved between the two resolutions is unproved');
 Object.defineProperty(bridge,'tmdb_94',{configurable:true,writable:true,value:saved});
 seed('film:13',{payload:{filmId:'tmdb_15',...base}});
 assert.equal((await reader.state('film:13')).detail,'identity_unreadable');
 // the closing route fence covers the historical proof: a route or token that moves during the first or the second proof read is unknown route_moved (typed, non-throwing), never the earlier state and never the legacy sentinel
 {
  const savedBridge=bridge.tmdb_91;let calls=0,moveAt=0,moveTo=null;
  Object.defineProperty(bridge,'tmdb_91',{configurable:true,get(){calls++;if(calls===moveAt)route=moveTo;return savedBridge;}});
  const attempt=async(at,to)=>{calls=0;moveAt=at;moveTo=to;route={route:'film_id',token:'m1'};const out=await reader.state('film:9');route={route:'film_id',token:'m1'};return out;};
  for(const at of [1,2]){
   for(const to of [{route:'film_id',token:'m2'},{route:'legacy',token:'m1'}]){
    const out=await attempt(at,to);
    assert.deepEqual([out.state,out.reason],['unknown','route_moved'],'route moved during proof read '+at+' to '+JSON.stringify(to)+': '+JSON.stringify(out));
    assert.notEqual(out.handled,false);assert.equal(out.prediction,undefined);
   }
  }
  const stable=await attempt(0,null);assert.equal(stable.state,'present');
  // the actual historical spelling addressed through stateByStorageId and serve (the outer pin), and a move during their proof
  calls=0;moveAt=0;
  const viaSpelling=await reader.stateByStorageId('tmdb_91');
  assert.equal(viaSpelling.state,'present');assert.equal(viaSpelling.filmId,'film:9');assert.equal(viaSpelling.prediction.payload.filmId,'tmdb_91');
  const served=await reader.serve('tmdb_91',async()=>{throw new Error('legacy read must not run under film_id');});
  assert.deepEqual(served.predictions.current,b.payload);
  calls=0;moveAt=3;moveTo={route:'film_id',token:'m2'};
  assert.equal((await reader.stateByStorageId('tmdb_91')).reason,'route_moved');route={route:'film_id',token:'m1'};
  calls=0;moveAt=3;moveTo={route:'film_id',token:'m2'};
  await assert.rejects(reader.serve('tmdb_91',async()=>{throw new Error('no legacy fallback');}),error=>error instanceof S.FilmStateError&&error.code==='route_moved');route={route:'film_id',token:'m1'};
  Object.defineProperty(bridge,'tmdb_91',{configurable:true,writable:true,value:savedBridge});
 }
 const noResolver=S.createFilmStateReader({facade});
 const bare=await noResolver.state('film:9');assert.deepEqual([bare.state,bare.reason,bare.detail],['unknown','payload_film_unproved','identity_resolver_unavailable']);
 // a payload naming ANOTHER canonical Film is never an alias, imported or not; a native payload stays strict
 seed('film:14',{payload:{filmId:'film:2',...base}});
 assert.deepEqual([(await reader.state('film:14')).reason,(await reader.state('film:14')).detail],['binding_mismatch','payload_film']);
 seed('film:15',{origin:'submit',produced:'generated',payload:{filmId:'tmdb_95',...base,fingerprintHash:'@',fingerprintSchemaVersion:1}});
 assert.deepEqual([(await reader.state('film:15')).reason,(await reader.state('film:15')).detail],['binding_mismatch','payload_film'],'a native payload names its canonical Film exactly');
 // an imported payload that carries a hash or schema must still agree with its bound generation
 seed('film:16',{payload:{...base,fingerprintHash:'0'.repeat(64),fingerprintSchemaVersion:1}});
 assert.deepEqual([(await reader.state('film:16')).reason,(await reader.state('film:16')).detail],['binding_mismatch','fingerprint_hash']);

 // (b) a real partial occurrence of a native submit: authoritative produced/producedFields and the SEPARATE evidence overlay a body that names provenance keys itself
 const evidence={execution:{pace:[{basis:'metadata',refs:['synopsis'],confidence:'high'}]}};
 const p17=seed('film:17',{origin:'submit',produced:'partial',producedFields:['execution','plotMechanics'],evidence,payload:{filmId:'film:17',...base,fingerprintHash:'@',fingerprintSchemaVersion:1},body:{produced:'generated',fields:['everything'],previous:{lie:true},evidence:{inline:'body'},generatedAt:'2019-01-01T00:00:00.000Z',invalidatedAt:'2019-02-02T00:00:00.000Z'}});
 const s17=await reader.state('film:17');
 assert.equal(s17.state,'present',JSON.stringify(s17));
 assert.deepEqual([s17.fingerprint.produced,s17.fingerprint.producedFields,s17.fingerprint.promptVersionSource],['partial',['execution','plotMechanics'],'recorded']);
 const shape17=S.legacyShapeOf(s17).fingerprint;
 assert.equal(shape17.produced,'partial');assert.deepEqual(shape17.fields,['execution','plotMechanics']);assert.deepEqual(shape17.evidence,evidence,'the separately stored evidence of the occurrence, not the body key');
 assert.equal(shape17.generatedAt,T,'the row date, not the contradicting body date');assert.equal(Object.hasOwn(shape17,'invalidatedAt'),false,'a row without invalidation reports none');
 assert.equal(shape17.previous,undefined,'a body key never stands for occurrence provenance');
 assert.equal(s17.fingerprint.body.produced,undefined);assert.equal(s17.fingerprint.body.fields,undefined);
 assert.equal(shape17.fingerprintHash,p17.fp.fingerprintHash,'the content identity is exact');assert.deepEqual(s17.prediction.payload,p17.payload);
 const rec17=S.recordOf(s17);assert.equal(rec17.fingerprint.produced,'partial');
 // an oversize evidence body withdraws the current fingerprint alone and is typed, never truncated; the exact version stays
 seed('film:18',{origin:'submit',produced:'generated',evidence:{blob:'я'.repeat(60000)},payload:{filmId:'film:18',...base,fingerprintHash:'@',fingerprintSchemaVersion:1}});
 const s18=await reader.state('film:18');
 assert.equal(s18.state,'present');assert.equal(s18.fingerprint,null);assert.equal(s18.fingerprintProblem,'current_provenance_too_large');assert.equal(s18.prediction.payload.filmId,'film:18');
 assert.ok(s18.cost.octets<R.STATE_PAYLOAD_BYTES*4+4000,'the projected payload is bounded by the same allowance per body: '+s18.cost.octets);
 assert.equal(S.recordOf(s18).partial,true);
 const withEvidence=await reader.state('film:17');
 assert.ok(withEvidence.cost.observedBodyOctets>0&&withEvidence.cost.allowance===R.STATE_PAYLOAD_BYTES,'the projected octets are reported against the allowance');
}

// 4. route pin, both directions and every failure: no wrong-authority read, no mixed or stale result
const legacyCalls=[];
const legacyRead=async()=>{legacyCalls.push('read');return {fingerprint:{legacy:'fingerprint'},predictions:{current:{legacy:'prediction'},history:[]}};};
const refused=(promise,code)=>assert.rejects(promise,error=>error instanceof S.FilmStateError&&error.code===code,code);
{
 // legacy route: the caller's own read runs, nothing relational is read, the bridge is not called
 route={route:'legacy',token:'m1'};
 const before=statements.length;resolved=[];legacyCalls.length=0;
 assert.deepEqual(await reader.serve('tmdb_11',legacyRead),await legacyRead());
 assert.equal(legacyCalls.length,2);
 assert.equal(statements.length,before,'the relational tables are not read under the legacy route');
 assert.deepEqual(resolved,[],'the identity bridge is not called under the legacy route');
 assert.deepEqual(await reader.state('film:1'),{handled:false,route:'legacy'});
 assert.deepEqual(await reader.stateByStorageId('tmdb_11'),{handled:false,route:'legacy'});
 // film_id route: the legacy read is never made
 route={route:'film_id',token:'m1'};legacyCalls.length=0;
 assert.equal((await reader.serve('tmdb_11',legacyRead)).predictions.current.filmId,'film:1');
 assert.deepEqual(legacyCalls,[],'the old authority is not read under film_id');
}
{
 // legacy -> film_id while the ACTUAL legacy read is in flight (route and token change, and a same-mode token change): refused, the stale legacy answer is not returned
 for(const after of [{route:'film_id',token:'m2'},{route:'legacy',token:'m2'}]){
  route={route:'legacy',token:'m1'};legacyCalls.length=0;
  await refused(reader.serve('tmdb_11',async()=>{legacyCalls.push('read');route=after;return {fingerprint:null,predictions:null};}),'route_moved');
  assert.equal(legacyCalls.length,1);
 }
 // film_id -> legacy / other token while the identity bridge and the read run: refused, no mixed answer
 for(const after of [{route:'legacy',token:'m1'},{route:'film_id',token:'m9'}]){
  route={route:'film_id',token:'m1'};legacyCalls.length=0;
  const moving=S.createFilmStateReader({facade,resolveFilmId:async()=>{route=after;return {state:'ok',filmId:'film:1'};}});
  await refused(moving.serve('tmdb_11',legacyRead),'route_moved');
  assert.deepEqual(legacyCalls,[],'a moved route never turns into a legacy read');
  route={route:'film_id',token:'m1'};
  const typed=await moving.stateByStorageId('tmdb_11');route={route:'film_id',token:'m1'};
  assert.deepEqual([typed.state,typed.reason],['unknown','route_moved']);
 }
 // a failed legacy read propagates its own error, unchanged
 route={route:'legacy',token:'m1'};
 await assert.rejects(()=>reader.serve('film:1',async()=>{throw new Error('r2 down');}),/r2 down/);
 // a failed or throwing relational branch under film_id is unknown/throws and the old authority is never read
 route={route:'film_id',token:'m1'};legacyCalls.length=0;
 failBatch=new Error('d1 down');
 assert.equal((await reader.state('film:1')).state,'unknown');
 await refused(reader.serve('film:1',legacyRead),'film_state_unknown');
 failBatch=null;
 assert.deepEqual(legacyCalls,[]);
 // route unreadable / invalid / token-less: refused before anything is read, never a legacy fallback
 for(const readRoute of [async()=>{throw new Error('down');},async()=>({route:'both',token:'x'}),async()=>({route:'film_id',token:''}),async()=>({route:'legacy',token:''})]){
  const broken=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:repo,legacy:S.legacySentinel,readRoute}),resolveFilmId:async()=>({state:'ok',filmId:'film:1'})});
  const before=statements.length;legacyCalls.length=0;
  await refused(broken.serve('film:1',legacyRead),'route_unreadable');
  await refused(broken.serve('tmdb_11',legacyRead),'route_unreadable');
  assert.equal((await broken.stateByStorageId('tmdb_11')).reason,'route_unreadable');
  assert.equal((await broken.state('film:1')).state,'unknown');
  assert.equal(statements.length,before);assert.deepEqual(legacyCalls,[]);
 }
 // the typed state(): a route that moves or fails under an initial legacy route is unknown, not "legacy"
 let n=0;
 const flip=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:repo,legacy:S.legacySentinel,readRoute:async()=>({route:'legacy',token:'x'+(n++)})})});
 const typed=await flip.state('film:1');
 assert.deepEqual([typed.state,typed.reason],['unknown','route_moved']);assert.notEqual(typed.handled,false,'a moved legacy route does not authorize old reads');
 const noBranch=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:repo,readRoute:async()=>({route:'legacy',token:'t'})})});
 assert.equal((await noBranch.state('film:1')).state,'unknown','a legacy route with no sentinel branch is unknown, not served');
 route={route:'film_id',token:'m1'};
}

// 5. a missing installed adapter does not authorize a fallback (see the caller-level block); the identity fence
{
 resolved=[];let calls=0;
 const flaky=S.createFilmStateReader({facade,resolveFilmId:async()=>{calls++;return {state:'ok',filmId:calls===1?'film:1':'film:2'};}});
 await refused(flaky.serve('tmdb_11',legacyRead),'film_state_unknown');
 const out=await S.createFilmStateReader({facade,resolveFilmId:async()=>({state:'ok',filmId:calls++%2===0?'film:1':'film:2'})}).stateByStorageId('tmdb_11');
 assert.deepEqual([out.state,out.reason],['unknown','identity_moved']);
}

// 6. storage spellings: resolved only through the injected canonical bridge, typed when it cannot prove one Film
{
 resolved=[];
 const ok=await reader.stateByStorageId('tmdb_11');
 assert.equal(ok.state,'present');assert.equal(ok.filmId,'film:1');assert.equal(ok.storageId,'tmdb_11');
 assert.equal((await reader.stateByStorageId('LID1')).state,'absent');
 for(const [id,reason] of [['tmdb_12','no_canonical_film'],['tmdb_13','identity_retired'],['tmdb_14','identity_conflict'],['tmdb_15','identity_unreadable'],['tmdb_99','identity_unknown']]){
  const out=await reader.stateByStorageId(id);
  assert.deepEqual([out.state,out.reason],['unknown',reason],id);
 }
 assert.equal((await S.createFilmStateReader({facade}).stateByStorageId('tmdb_11')).reason,'identity_resolver_unavailable');
 await refused(reader.serve('',legacyRead),'storage_id_required');
 await refused(reader.serve('film:1'),'legacy_read_required');
}

// 7. the exact version binding is verified before an answer is served (the tables are immutable, so a disagreement is injected into the batch result)
{
 const rewrite=(index,fn)=>out=>out.map((one,i)=>i===index?{...one,results:fn(one.results)}:one);
 const check=async(name,transform,expected)=>{tamper=transform;const out=await reader.state('film:6');tamper=null;assert.deepEqual([out.state,out.reason,out.detail],expected,name);};
 await check('payload of another Film',rewrite(3,rows=>rows.map(row=>({...row,payload_json:row.payload_json.replace('"filmId":"film:6"','"filmId":"film:2"')}))),['unknown','payload_digest_mismatch',undefined]);
 await check('no bound generation row',rewrite(4,rows=>rows.map(row=>({...row,is_bound:0}))),['unknown','bound_generation_unreadable',undefined]);

 // the CURRENT generation is independent evidence: a missing row (or malformed content) withdraws the current fingerprint ALONE; the exact version and its bound generation stay available, and a missing BOUND row stays a refusal
 {
  tamper=rewrite(4,rows=>rows.map(row=>({...row,is_current:0})));
  const out=await reader.state('film:6');tamper=null;
  assert.equal(out.state,'present');assert.equal(out.fingerprint,null);assert.equal(out.fingerprintProblem,'current_generation_unreadable');
  assert.equal(out.prediction.payload.filmId,'film:6','the exact version stays available');assert.equal(out.bound.generationId,out.prediction.boundGenerationId);
  assert.throws(()=>S.legacyShapeOf(out),S.FilmStateError,'the legacy shape cannot express the distinction and refuses');
  const record=S.recordOf(out);
  assert.deepEqual([record.status,record.partial,record.fingerprintProblem,record.fingerprint,record.predictions.current.filmId],['recorded',true,'current_generation_unreadable',null,'film:6'],'the typed reader keeps the version facts and names the problem');
  // film:1 has two DIFFERENT occurrences: the bound row is sound while the current row is missing
  tamper=rewrite(4,rows=>rows.filter(row=>Number(row.is_current)!==1));
  const split=await reader.state('film:1');tamper=null;
  assert.deepEqual([split.state,split.fingerprintProblem,split.prediction.payload.filmId],['present','current_generation_unreadable','film:1']);
  // malformed current content
  tamper=rewrite(4,rows=>rows.map(row=>Number(row.is_current)===1?{...row,features_json:'{not json'}:row));
  const malformed=await reader.state('film:1');tamper=null;
  assert.deepEqual([malformed.state,malformed.fingerprintProblem],['present','current_content_unreadable']);
 }
 await check('pointer without its version',rewrite(3,()=>[]),['unknown','pointer_names_unreadable_version',undefined]);
 await check('bound generation of another hash',rewrite(4,rows=>rows.map(row=>Number(row.is_bound)===1?{...row,fingerprint_hash:'e'.repeat(64)}:row)),['unknown','binding_mismatch','fingerprint_hash']);
 await check('bound generation of another schema',rewrite(4,rows=>rows.map(row=>Number(row.is_bound)===1?{...row,schema_version:9}:row)),['unknown','binding_mismatch','fingerprint_schema']);
 const failing=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:{readState:async()=>{throw new Error('d1 down');}},readRoute:async()=>route})});
 assert.equal((await failing.state('film:6')).state,'unknown');
}

// 8. a budget refusal of a counted read is a request-level fact: it propagates, it is never an unknown Film
{
 const budget=Object.assign(new Error('budget'),{code:'budget_exceeded'});
 const counted=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:{readState:async()=>{throw budget;}},readRoute:async()=>route})});
 await assert.rejects(()=>counted.state('film:1'),error=>error.code==='budget_exceeded');
 const resolverBudget=S.createFilmStateReader({facade,resolveFilmId:async()=>{throw budget;}});
 await assert.rejects(()=>resolverBudget.serve('tmdb_11',legacyRead),error=>error.code==='budget_exceeded');
}

// 9. the external contract boundary: the legacy shape, only for what it can express
{
 const present=await reader.serve('film:6',legacyRead);
 assert.equal(present.predictions.current.filmId,'film:6');
 assert.equal(present.predictions.current.label,'v6');
 assert.equal(present.predictions.history,undefined,'the replaced versions are the lineage reads, not this adapter');
 assert.equal(present.predictions.historyOmitted,true,'and the shape says so');
 assert.equal(present.fingerprint.fingerprintHash,present.predictions.current.fingerprintHash);
 assert.equal(present.fingerprint.fingerprintSchemaVersion,1);
 assert.equal(present.fingerprint.invalidatedAt,undefined);
 assert.equal(typeof present.fingerprint.generatedAt,'string');
 assert.deepEqual(await reader.serve('film:404x',legacyRead).catch(error=>error.code),'film_state_unknown_film');
 assert.deepEqual(await reader.serve('LID1',legacyRead),{fingerprint:null,predictions:null});
 for(const [id,state] of [['film:5','conflict'],['film:3','redirected'],['film:404','unknown_film']]){
  await assert.rejects(()=>reader.serve(id,legacyRead),error=>error instanceof S.FilmStateError&&error.state===state&&error.code==='film_state_'+state,id);
 }
}

// ---- caller level: the real `readFilmState` / `readFilmStateCurrent` of src/enrichment.js and the real per-film diagnostic read, with the seam defined / undefined --------------------------------------------------------------------
const loads=[];
const context=vm.createContext({Date,Map,Set,JSON,Promise,encodeURIComponent,decodeURIComponent,Error,
 loadJSON:async(env,key,options)=>{loads.push([key,options?.currentOnly===true]);return key.endsWith('fingerprint.json')?{legacy:'fingerprint',fingerprintHash:'legacy-hash'}:{current:{legacy:'prediction'},history:[]};}});
for(const name of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context,{filename:name});
const env={};
{
 // no seam (today's bundle, genuinely unwired): the old key reads, unchanged
 const a=await context.readFilmState(env,'film:1');
 assert.equal(loads.length,2);assert.ok(loads[0][0].endsWith('/fingerprint.json')&&loads[1][0].endsWith('/predictions.json'));
 assert.equal(a.predictions.current.legacy,'prediction');
 loads.length=0;
 // seam defined, route legacy: the old reads happen inside the pin (`currentOnly` kept), no relational statement, no identity bridge
 route={route:'legacy',token:'m1'};resolved=[];
 context.PredictionFilmState={readerFor:()=>reader};
 const before=statements.length;
 const legacyRead=await context.readFilmStateCurrent(env,'film:1');
 assert.equal(legacyRead.predictions.current.legacy,'prediction');
 assert.deepEqual(loads.map(l=>l[1]),[false,true],'currentOnly is preserved on the old path');
 assert.deepEqual(resolved,[]);assert.equal(statements.length,before);
 // legacy -> film_id while the actual loadJSON runs: refused, the stale old answer is not returned
 loads.length=0;route={route:'legacy',token:'m1'};
 const moving=context.loadJSON;
 context.loadJSON=async(...args)=>{const value=await moving(...args);route={route:'film_id',token:'m2'};return value;};
 await assert.rejects(()=>context.readFilmState(env,'film:1'),error=>error.code==='route_moved');
 context.loadJSON=moving;
 // film_id route: the addressed adapter answers; the old authority (R2 documents, queue, aliases) is never read
 loads.length=0;route={route:'film_id',token:'m2'};
 const state=await context.readFilmState(env,'film:1');
 const currentOnly=await context.readFilmStateCurrent(env,'tmdb_11');
 assert.equal(loads.length,0,'no loadJSON (R2 / whole-document / alias) read under film_id');
 assert.equal(state.predictions.current.filmId,'film:1');assert.equal(currentOnly.predictions.current.filmId,'film:1');
 assert.equal(state.fingerprint.fingerprintHash,regenerated.fingerprintHash);
 // unknown never falls back: the existing callers' "unavailable" path takes it
 await assert.rejects(()=>context.readFilmState(env,'tmdb_12'),S.FilmStateError);
 await assert.rejects(()=>context.readFilmStateCurrent(env,'film:5'),S.FilmStateError);
 failBatch=new Error('d1 down');
 await assert.rejects(()=>context.readFilmState(env,'film:1'),S.FilmStateError);
 failBatch=null;
 route={route:'film_id',token:'m2'};
 assert.equal(loads.length,0,'an unknown Film is not answered from the old authority');
 assert.deepEqual((await context.readFilmState(env,'film:2')),{fingerprint:null,predictions:null});
 // the per-film recovery read side expression (src/admin/prediction-recovery-intent.js) and the diagnostic record read
 const intent=await context.readFilmStateCurrent(env,'film:6').then(s=>({status:'recorded',prediction:s?.predictions?.current??null,fingerprint:s?.fingerprint??null}),()=>({status:'unavailable'}));
 assert.equal(intent.status,'recorded');
 assert.equal(await context.readFilmStateCurrent(env,'film:3').then(()=>'ok',()=>({status:'unavailable'})).then(x=>x.status),'unavailable');
 assert.equal((await context.predictionDiagnosticReadRecord(env,'film:6')).status,'recorded');
 assert.equal((await context.predictionDiagnosticReadRecord(env,'film:5')).status,'unavailable');
 // a DEFINED global whose reader is missing is a misconfiguration, not an unwired bundle: it throws and reads nothing (no fallback)
 context.PredictionFilmState={readerFor:()=>null};
 await assert.rejects(()=>context.readFilmState(env,'film:1'),/prediction_film_state_reader_unavailable/);
 assert.equal(loads.length,0);
 delete context.PredictionFilmState;
}

// ---- read-only, dormant and inventory ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const source=fs.readFileSync('src/film-prediction-film-state.js','utf8');
 assert.doesNotMatch(source,/^\s*import\b/m,'the adapter imports nothing: the facade, the resolver and the identity bridge are injected');
 assert.doesNotMatch(source.replace(/\/\/.*$/gm,''),/\b(BUCKET|loadJSON|saveJSON|INSERT|UPDATE|DELETE|prediction_queue|prediction_pointer)\b/i,'no R2, legacy document or write access');
 await assertBundleReachability('src/film-prediction-film-state.js',{allowed:['src/enrichment.js']});
 // the traced callers of the two readers (docs/evidence/prediction/air-918-p17b-readfilmstate-2026-12-10.md): every one still goes through readFilmState / readFilmStateCurrent
 const enrichment=fs.readFileSync('src/enrichment.js','utf8').split('\n');
 const hits=enrichment.flatMap((line,i)=>/\breadFilmState(Current)?\(env,/.test(line)&&!/^async function/.test(line)?[i+1]:[]);
 assert.equal(hits.length,1,'src/enrichment.js single-Film callers of readFilmState / readFilmStateCurrent (a submit item): '+hits.join(','));
 assert.equal(enrichment.filter(line=>/\bwithFilmStates\(env,/.test(line)&&!/^async function (withFilmStates)\b/.test(line)).length,8,'the bulk callers read under one route pin (P11a W5)');
 assert.match(fs.readFileSync('src/prediction-diagnostics.js','utf8'),/readFilmState\(env,id\)/);
 assert.match(fs.readFileSync('src/admin/prediction-recovery-intent.js','utf8'),/readFilmStateCurrent\(readEnv,id\)/);
 // the only consumer of `predictions.history` of a state is the legacy submit writer (P6); it fails closed on the omitted-history marker, and no other caller reads it
 const readers=['src/enrichment.js','src/prediction-diagnostics.js','src/admin/prediction-recovery-intent.js'].flatMap(name=>fs.readFileSync(name,'utf8').split('\n').flatMap((text,i)=>/state\??\.predictions\??\.history(?![A-Za-z])/.test(text)?[name+':'+(i+1)]:[]));
 assert.equal(readers.length,1,readers.join(','));
 const writer=fs.readFileSync('src/enrichment.js','utf8').split('\n');
 const at=Number(readers[0].split(':')[1]);
 assert.match(writer[at-2],/historyOmitted\)throw new Error\('prediction_history_unavailable'\)/,'the guard sits immediately before the history read');
}
console.log('film-prediction-film-state: ok');
