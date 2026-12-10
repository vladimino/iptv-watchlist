// AIR-918 (ADR 0245 node P17b): offline proof of the addressed per-Film state adapter (src/film-prediction-film-state.js) and of its dormant seam in `readFilmState` / `readFilmStateCurrent` (src/enrichment.js).
// REAL migration chain (0064 relational tables) through the sqlite D1 stand-in, the REAL P2 repository and the REAL P17a facade for the `film_id` branch. The `legacy` branch is the unchanged old read, observed by a spy.
// No production, no R2, no network, no model.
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
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[1,2,3,4,5,6].map(i=>`('film:${i}',1,'Film ${i}','${T}')`).join(','));
sql(file,"INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'{\"runId\":\"run1\",\"epoch\":1,\"submitGate\":{\"token\":\"tok\"}}')");
sql(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:3','film:1','"+T+"')");
const statements=[];
const inner=d1Standin(file);
const db={
 prepare(text){statements.push(text);return inner.prepare(text);},
 batch(list){return inner.batch(list);},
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
const facade=F.createPredictionReadFacade({repository:repo,legacy:{state:S.legacySentinel.state},readRoute:async()=>{routeReads++;return route;}});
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
 const legacy=(await reader.readLegacyShape('film:1')).value;
 assert.ok(legacy.fingerprint.invalidatedAt,'the legacy consumer sees `invalidatedAt` and judges the fingerprint not current');
}

// 3. bounded addressed read: the cost of one Film is fixed and independent of its lineage and of the catalog; no lineage, retry, reconciliation or whole-table read
{
 const cost=async id=>{const before=statements.length;await reader.state(id);return statements.slice(before);};
 const small=await cost('film:1'),long=await cost('film:6');
 assert.equal(small.length,long.length,'a six-version lineage costs the same statements as a short one');
 assert.ok(small.length<=12,'at most the keyed pointer reads and six keyed row reads: '+small.length);
 for(const text of [...small,...long]){
  assert.doesNotMatch(text,/film_prediction_lineage|film_prediction_retry|film_prediction_reconciliation|(?<![a-z_])prediction_(pointer|queue|profile|fingerprint)\b/,'no lineage, retry, reconciliation, legacy or queue table: '+text);
  assert.match(text,/WHERE\s+(film_id|id|from_id|p\.film_id)|json_each|film_id=\?/i,'keyed by film.id: '+text);
 }
 const lineage=(await repo.readLineage('film:6')).total;assert.ok(lineage>=6);
}

// 4. the legacy route is not served here and nothing is read: the unchanged old read stays the caller's
{
 route={route:'legacy',token:'m1'};
 const before=statements.length;resolved=[];
 assert.deepEqual(await reader.state('film:1'),{handled:false,route:'legacy'});
 assert.deepEqual(await reader.stateByStorageId('tmdb_11'),{handled:false,route:'legacy'});
 assert.deepEqual(await reader.readLegacyShape('tmdb_11'),{handled:false,route:'legacy'});
 assert.equal(statements.length,before,'the relational tables are not read under the legacy route');
 assert.deepEqual(resolved,[],'the identity bridge is not called under the legacy route');
}

// 5. route fences: a route that moves, cannot be read or is invalid is typed unknown and never answered from the other branch
{
 let n=0;
 const moving=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:repo,legacy:{state:S.legacySentinel.state},readRoute:async()=>({route:'film_id',token:'x'+(n++)})})});
 const out=await moving.state('film:1');
 assert.deepEqual([out.state,out.reason],['unknown','route_moved']);
 await assert.rejects(()=>moving.readLegacyShape('film:1'),error=>error instanceof S.FilmStateError&&error.state==='unknown');
 for(const readRoute of [async()=>{throw new Error('down');},async()=>({route:'both',token:'x'}),async()=>({route:'film_id',token:''})]){
  const broken=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:repo,legacy:{state:S.legacySentinel.state},readRoute}),resolveFilmId:async()=>({state:'ok',filmId:'film:1'})});
  assert.equal((await broken.state('film:1')).state,'unknown');
  assert.equal((await broken.stateByStorageId('tmdb_11')).state,'unknown');
  await assert.rejects(()=>broken.readLegacyShape('film:1'),S.FilmStateError);
 }
 route={route:'film_id',token:'m1'};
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
 const none=S.createFilmStateReader({facade});
 assert.equal((await none.stateByStorageId('tmdb_11')).reason,'identity_resolver_unavailable');
 await assert.rejects(()=>reader.stateByStorageId(''),S.FilmStateError);
}

// 7. the exact version binding is verified before an answer is served (adapter level: the repository tables are immutable, so a disagreement is injected into the repository answer)
{
 const real=await repo.readState('film:6');
 const tamper=(mutate)=>{const answer=structuredClone(real);mutate(answer);return S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:{readState:async()=>answer},readRoute:async()=>route})});};
 for(const [name,mutate,detail] of [
  ['payload of another Film',a=>{a.version.payload.filmId='film:2';},'payload_film'],
  ['payload hash differs from the bound generation',a=>{a.version.payload.fingerprintHash='f'.repeat(64);},'fingerprint_hash'],
  ['payload schema differs',a=>{a.version.payload.fingerprintSchemaVersion=9;},'fingerprint_schema'],
  ['pointer names another bound generation',a=>{a.current.boundGenerationId='other';},'bound_generation'],
  ['version row is another version',a=>{a.version.row.version_id='other';},'version_row'],
 ]){
  const out=await tamper(mutate).state('film:6');
  assert.deepEqual([out.state,out.reason,out.detail],['unknown','binding_mismatch',detail],name);
 }
 const badContent=await tamper(a=>{a.currentGeneration.content.features_json='{not json';}).state('film:6');
 assert.equal(badContent.reason,'current_content_unreadable');
 const otherHash=await tamper(a=>{a.currentGeneration.row.fingerprint_hash='e'.repeat(64);}).state('film:6');
 assert.equal(otherHash.reason,'current_content_unreadable');
 // a pointer that names an unreadable version or generation is typed unknown by the repository itself, never a shorter state
 const unreadable=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:{readState:async()=>({filmId:'film:6',current:{state:'unknown',reason:'bound_generation_unreadable'}})},readRoute:async()=>route})});
 assert.equal((await unreadable.state('film:6')).reason,'bound_generation_unreadable');
 const failing=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:{readState:async()=>{throw new Error('d1 down');}},readRoute:async()=>route})});
 assert.equal((await failing.state('film:6')).state,'unknown');
}

// 8. a budget refusal of a counted read is a request-level fact: it propagates, it is never an unknown Film
{
 const budget=Object.assign(new Error('budget'),{code:'budget_exceeded'});
 const counted=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:{readState:async()=>{throw budget;}},readRoute:async()=>route})});
 await assert.rejects(()=>counted.state('film:1'),error=>error.code==='budget_exceeded');
 const resolverBudget=S.createFilmStateReader({facade,resolveFilmId:async()=>{throw budget;}});
 await assert.rejects(()=>resolverBudget.stateByStorageId('tmdb_11'),error=>error.code==='budget_exceeded');
}

// 9. the external contract boundary: the legacy shape, only for what it can express
{
 const present=(await reader.readLegacyShape('film:6')).value;
 assert.equal(present.predictions.current.filmId,'film:6');
 assert.equal(present.predictions.current.label,'v6');
 assert.equal(present.predictions.history,undefined,'the replaced versions are the lineage reads, not this adapter');
 assert.equal(present.predictions.historyOmitted,true,'and the shape says so');
 assert.equal(present.fingerprint.fingerprintHash,present.predictions.current.fingerprintHash);
 assert.equal(present.fingerprint.fingerprintSchemaVersion,1);
 assert.equal(present.fingerprint.invalidatedAt,undefined);
 assert.deepEqual((await reader.readLegacyShape('film:2')).value,{fingerprint:null,predictions:null});
 for(const [id,state] of [['film:5','conflict'],['film:3','redirected'],['film:404','unknown_film']]){
  await assert.rejects(()=>reader.readLegacyShape(id),error=>error instanceof S.FilmStateError&&error.state===state&&error.code==='film_state_'+state,id);
 }
}

// ---- caller level: the real `readFilmState` / `readFilmStateCurrent` of src/enrichment.js and the real per-film diagnostic read, with the seam defined / undefined --------------------------------------------------------------------
const loads=[];
const context=vm.createContext({Date,Map,Set,JSON,Promise,encodeURIComponent,decodeURIComponent,Error,
 loadJSON:async(env,key,options)=>{loads.push([key,options?.currentOnly===true]);return key.endsWith('fingerprint.json')?{legacy:'fingerprint',fingerprintHash:'legacy-hash'}:{current:{legacy:'prediction'},history:[]};}});
for(const name of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context,{filename:name});
const env={};
{
 // no seam (today's Worker bundle): the old key reads, unchanged
 const a=await context.readFilmState(env,'film:1');
 assert.equal(loads.length,2);assert.ok(loads[0][0].endsWith('/fingerprint.json')&&loads[1][0].endsWith('/predictions.json'));
 assert.equal(a.predictions.current.legacy,'prediction');
 loads.length=0;
 // seam defined but the route is legacy: still the old reads, and the identity bridge is not used
 route={route:'legacy',token:'m1'};resolved=[];
 context.PredictionFilmState={readerFor:()=>reader};
 const legacyRead=await context.readFilmStateCurrent(env,'film:1');
 assert.equal(legacyRead.predictions.current.legacy,'prediction');
 assert.deepEqual(loads.map(l=>l[1]),[false,true],'currentOnly is preserved on the old path');
 assert.deepEqual(resolved,[]);
 loads.length=0;
 // film_id route: the addressed adapter answers; the old authority (R2 documents, queue, aliases) is never read
 route={route:'film_id',token:'m2'};
 const state=await context.readFilmState(env,'film:1');
 const currentOnly=await context.readFilmStateCurrent(env,'tmdb_11');
 assert.equal(loads.length,0,'no loadJSON (R2 / whole-document / alias) read under film_id');
 assert.equal(state.predictions.current.filmId,'film:1');assert.equal(currentOnly.predictions.current.filmId,'film:1');
 assert.equal(state.fingerprint.fingerprintHash,regenerated.fingerprintHash);
 // unknown never falls back: the existing callers' "unavailable" path takes it
 await assert.rejects(()=>context.readFilmState(env,'tmdb_12'),S.FilmStateError);
 await assert.rejects(()=>context.readFilmStateCurrent(env,'film:5'),S.FilmStateError);
 assert.equal(loads.length,0,'an unknown Film is not answered from the old authority');
 assert.deepEqual((await context.readFilmState(env,'film:2')),{fingerprint:null,predictions:null});
 // the per-film diagnostic and recovery read side: `recorded` for a served Film, `unavailable` for one that cannot be proven
 const ok=await context.predictionDiagnosticReadRecord(env,'film:6');
 assert.equal(ok.status,'recorded');assert.equal(ok.predictions.current.filmId,'film:6');
 assert.equal((await context.predictionDiagnosticReadRecord(env,'film:5')).status,'unavailable');
 const intent=await context.readFilmStateCurrent(env,'film:6').then(s=>({status:'recorded',prediction:s?.predictions?.current??null,fingerprint:s?.fingerprint??null}),()=>({status:'unavailable'}));
 assert.equal(intent.status,'recorded');
 assert.equal(await context.readFilmStateCurrent(env,'film:3').then(()=>'ok',()=>({status:'unavailable'})).then(x=>x.status),'unavailable');
 // a reader that is not provided (readerFor answers null) is the old path
 context.PredictionFilmState={readerFor:()=>null};
 await context.readFilmState(env,'film:1');
 assert.ok(loads.length>0);
 delete context.PredictionFilmState;
}

// ---- read-only, dormant and inventory ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const source=fs.readFileSync('src/film-prediction-film-state.js','utf8');
 assert.doesNotMatch(source,/^\s*import\b/m,'the adapter imports nothing: the facade, the resolver and the identity bridge are injected');
 assert.doesNotMatch(source,/\b(BUCKET|loadJSON|saveJSON|INSERT|UPDATE|DELETE|prediction_queue|prediction_pointer)\b/i,'no R2, legacy document, write or alias access');
 assert.doesNotMatch(fs.readFileSync('build.mjs','utf8'),/film-prediction-film-state/,'the adapter is not in the Worker bundle (P17e wires it)');
 // the traced callers of the two readers (docs/evidence/prediction/air-918-p17b-readfilmstate-2026-12-10.md): every one still goes through readFilmState / readFilmStateCurrent
 const enrichment=fs.readFileSync('src/enrichment.js','utf8').split('\n');
 const hits=enrichment.flatMap((line,i)=>/\breadFilmState(Current)?\(env,/.test(line)&&!/^async function/.test(line)?[i+1]:[]);
 assert.equal(hits.length,9,'src/enrichment.js callers of readFilmState / readFilmStateCurrent: '+hits.join(','));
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
