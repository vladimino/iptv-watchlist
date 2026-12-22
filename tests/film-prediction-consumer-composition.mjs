import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-919 (P17c part 2): a small offline composition of the EXISTING pure consumer blocks (freshness, effective confidence, coverage, health dimensions, moods) over the facts of `readFooterFacts`, on real schema fixtures.
// It proves the reader returns the right SHAPE and SEMANTICS for those blocks (no second formula, no second endpoint). Route wiring, the Personal join, the whole-endpoint profile and the rendered UI are AIR-921.
import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
import * as R from '../src/film-prediction-repository.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import {canonicalRecoveryAdapter,ownerRecordOf} from '../src/prediction-view-reader.js';

const T='2026-12-10T10:00:00.000Z',PROFILE_HASH=sha256Hex('profile');
const q=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const file=migrated();
const cases=['fresh','stale','tamper','undesignated','assess_ok','assess_other','conflict'];
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+cases.map(n=>`('film:${n}',1,'${n}','${T}')`).join(','));
// the code's current versions (src/enrichment.js): fingerprint schema 1, prompt 1, prediction prompt 1
function gen(film,{designate=true}={}){
 const id=R.fingerprintIdentityOf({fingerprintSchemaVersion:1,plotMechanics:['heist'],moodLabels:['мрачный'],execution:{pace:'slow'}});
 const event=film+':g';
 sql(file,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q('film:'+film)},${q(id.fingerprintHash)},${q(id.featuresJson)},${q(id.contentSha256)},${q(T)})`);
 sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES (${q('film:'+film)},${q(event)},${q(id.fingerprintHash)},1,1,'legacy_import','generated',${q(T)},NULL,${q(T)})`);
 return {hash:id.fingerprintHash,event,designate};
}
function ver(film,g,{profileVersion=1,extra={},tamper=false}={}){
 const payload={filmId:'film:'+film,runId:null,fingerprintHash:g.hash,fingerprintSchemaVersion:1,predictedRating:4.5,probability4Plus:0.9,confidence:'high',tasteProfileVersion:profileVersion,tasteProfileHash:PROFILE_HASH,predictionPromptVersion:1,generatedAt:T,...extra};
 const json=canonicalJson(payload),id=sha256Hex(json),stored=tamper?canonicalJson({...payload,predictedRating:2}):json;
 sql(file,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q('film:'+film)},${q(id)},4.5,0.9,'high',${profileVersion},${q(PROFILE_HASH)},1,NULL,${q(T)},${q(g.event)},${q(g.hash)},1,${q(stored)},${q(sha256Hex(json))},${q(T)})`);
 return id;
}
const ptr=(film,v,g)=>sql(file,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q('film:'+film)},'present',${q(v)},${q(g.designate?g.event:null)},${q(T)})`);
const put=(film,opts={},vopts={})=>{const g=gen(film,opts);ptr(film,ver(film,g,vopts),g);return g;};
put('fresh');
put('stale',{},{profileVersion:2});
put('tamper',{},{tamper:true});
put('undesignated',{designate:false});
{const g=gen('assess_ok');ptr('assess_ok',ver('assess_ok',g,{extra:{confidenceAssessment:{assessmentVersion:1,level:'medium',status:'evidenced',reasonCodes:[],coverage:{mechanicsAsserted:0,mechanicsSupported:0,keyApplicable:0,keyConcrete:0,keySupported:0,keyUnknown:0,keyNotApplicable:0,genrePresent:0,genreSupported:0},fingerprintHash:g.hash}}}),g);}
{const g=gen('assess_other');ptr('assess_other',ver('assess_other',g,{extra:{confidenceAssessment:{assessmentVersion:1,level:'high',status:'evidenced',reasonCodes:[],coverage:{mechanicsAsserted:0,mechanicsSupported:0,keyApplicable:0,keyConcrete:0,keySupported:0,keyUnknown:0,keyNotApplicable:0,genrePresent:0,genreSupported:0},fingerprintHash:sha256Hex('other')}}}),g);}
sql(file,`INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES ('film:conflict','conflict','two_holders','${T}')`);

const repo=R.createFilmPredictionRepository(d1Standin(file));
const facts=await repo.readFooterFacts(cases.map(n=>'film:'+n));

const ctx=vm.createContext({Response,Request,URL,Date,Intl,Map,Set,JSON,TextEncoder,crypto:webcrypto,console});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
for(const f of ['src/domain/prediction-versions.js','src/domain/film-history.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/letterboxd-facts.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/filter-presets.js','src/admin/health.js','src/worker.js'])vm.runInContext(fs.readFileSync(f,'utf8').replace('export default','globalThis.worker='),ctx);
installViewIndexFixture(ctx);
// the index the existing blocks read: ONLY verified, proved facts; an unproved fact is withheld and listed (never absent-as-zero, never fresh)
const index={},unproved=[];
cases.forEach((name,n)=>{
 const fact=facts['film:'+name],key='tmdb_'+(n+1);
 if(fact.state==='unknown'||fact.state==='conflict'||fact.fingerprintState==='unknown'||fact.fingerprintState==='undesignated'){unproved.push(name);}
 if(fact.prediction||fact.fingerprintHash)index[key]={...(fact.prediction?{prediction:fact.prediction}:{}),...(fact.fingerprintHash?{fingerprintHash:fact.fingerprintHash,impactFeatures:fact.impactFeatures}:{})};
});
assert.deepEqual(unproved.sort(),['conflict','tamper','undesignated']);
const catalog={},report={films:[]};
cases.forEach((name,n)=>{catalog['tmdb_'+(n+1)]={id:'tmdb_'+(n+1),tmdbId:n+1,canonicalIdentity:'tmdb:'+(n+1),genres:[]};});
Object.assign(ctx,{index,report,catalog,PROFILE:{version:1,profileHash:PROFILE_HASH,updatedAt:T}});
const run=code=>JSON.parse(vm.runInContext('JSON.stringify('+code+')',ctx));
const freshness='await predictionFreshness({},PROFILE,{recovery:"excluded"})';
const out=JSON.parse(await vm.runInContext(`(async()=>{const freshness=${freshness};
 const verdicts=Object.fromEntries(Object.entries(index).map(([k,item])=>[k,freshness.indexed(item,catalog[k])]));
 const coverage=canonicalCoverageSummary(report,catalog,index,PROFILE,Date.now(),freshness,false);
 const dims=Object.fromEntries(Object.keys(index).map(k=>[k,adminHealthDimensions(k,catalog[k],index,freshness)]));
 const confidence=Object.fromEntries(Object.entries(index).filter(([,i])=>i.prediction).map(([k,i])=>[k,effectivePredictionConfidence(i.prediction)]));
 return JSON.stringify({verdicts,coverage,dims,confidence});})()`,ctx));
const key=name=>'tmdb_'+(cases.indexOf(name)+1);
// freshness: exactly the verified fresh film and the verified assessed films are current; stale, withheld and unbound ones are not
assert.equal(out.verdicts[key('fresh')],true);
assert.equal(out.verdicts[key('stale')],false,'an older profile version is stale');
assert.equal(index[key('tamper')].prediction,undefined,'a tampered payload is withheld from the index');assert.equal(out.verdicts[key('tamper')],false,'and is never judged fresh');
assert.equal(out.verdicts[key('undesignated')],false,'a prediction with no designated current fingerprint is never current');
// effective confidence follows the verified assessment and its bound hash (the existing rule, unchanged)
assert.equal(out.confidence[key('assess_ok')],'medium');
assert.equal(out.confidence[key('assess_other')],'low','an assessment bound to another hash is low');
assert.equal(out.confidence[key('fresh')],'high','a snapshot without the key keeps the model field');
// coverage over the same blocks: one group per tmdb id; the current ones are the verified fresh films (fresh, assess_ok, assess_other are all current under the compatibility rule)
assert.equal(out.coverage.confirmedFilmsTotal,7);
assert.equal(out.coverage.currentPredictionsTotal,3,'only verified, current predictions count');
assert.equal(out.coverage.cacheOffWindowTotal,7);assert.equal(out.coverage.pendingOffWindowTotal,4);
// health dimensions from the same facts: current, stale, and `missing` only where nothing proved exists; the withheld ones are the `unproved` list the wiring must report as unknown
assert.equal(out.dims[key('fresh')].prediction.status,'current');assert.equal(out.dims[key('fresh')].fingerprint.status,'current');
assert.equal(out.dims[key('stale')].prediction.status,'stale');
assert.equal(out.dims[key('undesignated')].fingerprint.status,'missing');
// moods from the same verified facts, through the one fold
const moodItems=cases.map(n=>facts['film:'+n]).filter(f=>f.fingerprintHash).map(f=>({fingerprint:{moodLabels:['мрачный']},prediction:null}));
ctx.moodItems=moodItems;
const moods=run('moodDiagnostics(moodItems)');
assert.equal(moods.films,moodItems.length);assert.equal(moods.canonicalCounts.dark,moodItems.length);
console.log('film-prediction-consumer-composition (compatibility, recovery excluded) OK');

// ---- CANONICAL currency through the EXISTING adapter (P1.5). The footer facts carry the exact verified ids; `ownerRecordOf` + `canonicalRecoveryAdapter` (the very code `createPredictionViewRead` uses) map a public key to them, and the
// freshness rule runs unchanged over that overlay. Same-content/different-occurrence: two generation occurrences of ONE fingerprint hash; the version is bound to g1, the pointer designates g2. The provider is a fake that denies exact tuples only.
{
 const f2=migrated(),film='film:occ';
 sql(f2,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(film)},1,'o','${T}'),('film:plain',1,'p','${T}'),('film:bad',1,'b','${T}')`);
 const id=R.fingerprintIdentityOf({fingerprintSchemaVersion:1,plotMechanics:['heist'],moodLabels:['мрачный'],execution:{pace:'slow'}});
 const genRow=(f,e)=>sql(f2,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES (${q(f)},${q(e)},${q(id.fingerprintHash)},1,1,'legacy_import','generated',${q(T)},NULL,${q(T)})`);
 const verRow=(f,e,extra={},tamper=false)=>{
  const payload={filmId:f,runId:null,fingerprintHash:id.fingerprintHash,fingerprintSchemaVersion:1,predictedRating:4.5,probability4Plus:0.9,confidence:'high',tasteProfileVersion:1,tasteProfileHash:PROFILE_HASH,predictionPromptVersion:1,...extra};
  const json=canonicalJson(payload),v=sha256Hex(json);
  sql(f2,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(f)},${q(v)},4.5,0.9,'high',1,${q(PROFILE_HASH)},1,${q(e)},${q(id.fingerprintHash)},1,${q(tamper?canonicalJson({...payload,predictedRating:2}):json)},${q(sha256Hex(json))},${q(T)})`);
  return v;
 };
 for(const f of ['film:occ','film:plain','film:bad'])sql(f2,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q(f)},${q(id.fingerprintHash)},${q(id.featuresJson)},${q(id.contentSha256)},${q(T)})`);
 genRow(film,'occ:g1');genRow(film,'occ:g2');genRow('film:plain','plain:g1');
 const vOcc=verRow(film,'occ:g1'),vPlain=verRow('film:plain','plain:g1');
 sql(f2,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q(film)},'present',${q(vOcc)},'occ:g2',${q(T)}),('film:plain','present',${q(vPlain)},'plain:g1',${q(T)})`);
 // an unproved Film (a tampered payload): no ids are projected, so no owner can be proved for it
 const gb=genRow('film:bad','bad:g1');void gb;
 const vBad=verRow('film:bad','bad:g1',{},true);
 sql(f2,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES ('film:bad','present',${q(vBad)},'bad:g1',${q(T)})`);
 const repo2=R.createFilmPredictionRepository(d1Standin(f2));
 const foot=await repo2.readFooterFacts(['film:occ','film:plain','film:bad']);
 // the footer carries the EXACT occurrence ids, each its own fact: the version is bound to g1 while the pointer designates g2 (same content hash)
 assert.equal(foot[film].versionId,vOcc);assert.equal(foot[film].boundGenerationId,'occ:g1');assert.equal(foot[film].currentGenerationId,'occ:g2');assert.equal(foot[film].fingerprintHash,id.fingerprintHash);
 assert.equal(foot['film:plain'].boundGenerationId,'plain:g1');assert.equal(foot['film:plain'].currentGenerationId,'plain:g1');
 // typed withholding: an unproved prediction projects no ids at all (and no body)
 assert.equal(foot['film:bad'].state,'unknown');assert.equal(foot['film:bad'].versionId,null);assert.equal(foot['film:bad'].boundGenerationId,null);assert.equal(foot['film:bad'].prediction,null);
 for(const f of Object.values(foot))for(const k of Object.keys(f))assert.ok(!['payload','payloadJson','featuresJson','features'].includes(k),'no body field: '+k);
 const owners=new Map([['tmdb_1',ownerRecordOf(film,foot[film])],['tmdb_2',ownerRecordOf('film:plain',foot['film:plain'])],['tmdb_3',ownerRecordOf('film:bad',foot['film:bad'])]]);
 const refused=[];const refuse=(code,detail)=>{const e=new Error(code+(detail?': '+detail:''));e.code=code;refused.push(code);return e;};
 // a fake canonical provider that denies only EXACT tuples; it records every call so the tuples the adapter sent are asserted
 const calls=[];const deny={prediction:new Set(),fingerprint:new Set(),stale:new Set()};
 const tuple=o=>JSON.stringify([o.filmId,o.versionId??null,o.generationId??null,o.fingerprintHash??null]);
 const provider={coverage:'canonical',ready:true,revision:'r1',size:3,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'}),
  deniesPrediction:o=>{calls.push(['p',o]);return deny.prediction.has(tuple(o));},deniesFingerprint:o=>{calls.push(['f',o]);return deny.fingerprint.has(tuple(o));},materiallyStale:o=>{calls.push(['s',o]);return deny.stale.has(tuple(o));}};
 const adapter=canonicalRecoveryAdapter(provider,owners,refuse);
 const ctx2=vm.createContext({Response,Request,URL,Date,Intl,Map,Set,JSON,TextEncoder,crypto:webcrypto,console});
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx2);
 for(const f of ['src/domain/prediction-versions.js','src/domain/film-history.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/letterboxd-facts.js','src/domain/prediction-confidence.js','src/enrichment.js'])vm.runInContext(fs.readFileSync(f,'utf8'),ctx2);
 installViewIndexFixture(ctx2);
 Object.assign(ctx2,{adapter,PROFILE:{version:1,profileHash:PROFILE_HASH,updatedAt:T},item1:{prediction:foot[film].prediction,fingerprintHash:foot[film].fingerprintHash,impactFeatures:foot[film].impactFeatures},item2:{prediction:foot['film:plain'].prediction,fingerprintHash:foot['film:plain'].fingerprintHash,impactFeatures:foot['film:plain'].impactFeatures},fp:{...foot[film].impactFeatures}});
 const fresh=async code=>vm.runInContext(`(async()=>{const fr=await predictionFreshnessWith(adapter,PROFILE);return JSON.stringify(${code});})()`,ctx2).then(JSON.parse);
 // 1. nothing denied: both verified Films are current under the canonical overlay
 assert.deepEqual(await fresh("[fr.indexed(item1,{id:'tmdb_1'}),fr.indexed(item2,{id:'tmdb_2'})]"),[true,true]);
 assert.deepEqual(calls.find(c=>c[0]==='p')[1],{filmId:film,versionId:vOcc,generationId:'occ:g1'},'the exact version and its BOUND generation reach the provider');
 // 2. exact version denial; the same version under the other occurrence is a different tuple and is not denied
 deny.prediction.add(tuple({filmId:film,versionId:vOcc,generationId:'occ:g2'}));
 assert.equal((await fresh("fr.indexed(item1,{id:'tmdb_1'})")),true,'a denial of the DESIGNATED occurrence does not deny the version bound to the other occurrence');
 deny.prediction.clear();deny.prediction.add(tuple({filmId:film,versionId:vOcc,generationId:'occ:g1'}));
 assert.equal((await fresh("fr.indexed(item1,{id:'tmdb_1'})")),false,'the exact bound occurrence denies');
 assert.equal((await fresh("fr.indexed(item2,{id:'tmdb_2'})")),true,'another Film is untouched');
 deny.prediction.clear();deny.prediction.add(tuple({filmId:film,versionId:'v:other',generationId:'occ:g1'}));
 assert.equal((await fresh("fr.indexed(item1,{id:'tmdb_1'})")),true,'another version of the same occurrence is not this version');deny.prediction.clear();
 // 3. exact generation denial of the fingerprint: the DESIGNATED occurrence (g2) and hash, never the bound one
 deny.fingerprint.add(tuple({filmId:film,generationId:'occ:g1',fingerprintHash:id.fingerprintHash}));
 assert.equal(await fresh("fr.fingerprintUsable(fp,[],'tmdb_1')"),true,'denying g1 (bound) does not deny the designated g2 of the same content');
 deny.fingerprint.clear();deny.fingerprint.add(tuple({filmId:film,generationId:'occ:g2',fingerprintHash:id.fingerprintHash}));
 assert.equal(await fresh("fr.fingerprintUsable(fp,[],'tmdb_1')"),false,'the designated occurrence denies');
 assert.equal(await fresh("fr.fingerprintUsable(fp,[],'tmdb_2')"),true);deny.fingerprint.clear();
 // 4. material input currency is exact too
 deny.stale.add(tuple({filmId:film,versionId:vOcc,generationId:'occ:g1'}));
 assert.equal(await fresh("fr.indexed(item1,{id:'tmdb_1'})"),false,'a materially stale exact version is not current');deny.stale.clear();
 // 5. owner-key composition contract: the adapter answers ONLY for a key with a proved owner. `adminHealthDimensions` calls `fingerprintUsable(record,genres)` WITHOUT a Film key, so over this overlay it fails closed:
 // the P17e wiring must pass the public key (a health dimension for a key with no proved owner is reported unknown, never computed from nothing). The legacy overlay is unchanged and is not touched here.
 const thrown=async code=>vm.runInContext(`(async()=>{const fr=await predictionFreshnessWith(adapter,PROFILE);try{${code};return 'no throw';}catch(e){return e.code||e.message;}})()`,ctx2);
 assert.equal(await thrown("fr.fingerprintUsable(fp,[])"),'prediction_view_recovery_unproven');
 assert.equal(await thrown("fr.fingerprintUsable(fp,[],'tmdb_unknown')"),'prediction_view_recovery_unproven');
 assert.equal(await thrown("fr.indexed({prediction:{fingerprintHash:'x'}},{id:'tmdb_3'})"),'prediction_view_recovery_unproven','an unproved Film (no version fact) is refused, never judged');
 assert.equal(await thrown("fr.indexed(item1,{})"),'prediction_view_recovery_unproven','no key, no proved owner');
 // a non-boolean verdict from the provider is unproved
 provider.deniesPrediction=()=>'no';assert.equal(await thrown("fr.indexed(item1,{id:'tmdb_1'})"),'prediction_view_recovery_unproven');
 assert.ok(refused.length>=5);
 console.log('film-prediction-consumer-composition (canonical adapter, exact version and generation) OK');
}
