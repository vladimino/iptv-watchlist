// AIR-919 (P17c part 2): a small offline composition of the EXISTING pure consumer blocks (freshness, effective confidence, coverage, health dimensions, moods) over the facts of `readFooterFacts`, on real schema fixtures.
// It proves the reader returns the right SHAPE and SEMANTICS for those blocks (no second formula, no second endpoint). Route wiring, the Personal join, the whole-endpoint profile and the rendered UI are AIR-921.
import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
import * as R from '../src/film-prediction-repository.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';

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
console.log('film-prediction-consumer-composition OK');
