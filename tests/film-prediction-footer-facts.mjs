// AIR-919 (P17c part 2): offline proof of the footer's field-narrow projection (`readFooterFacts`) against the typed view read (`readViewFacts`) on the real migration chain. No production, no network.
import assert from 'node:assert/strict';
import * as R from '../src/film-prediction-repository.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const T='2026-12-10T10:00:00.000Z';
const q=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const file=migrated();
const names=['native','imported','imported_lid','foreign','badbind','conflict','bare','nocurrent','assess','moved_from'];
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[...names,'moved_to'].map(n=>`('film:${n}',1,'${n}','${T}')`).join(','));
sql(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:moved_from','film:moved_to','${T}')`);
function gen(film,label,origin){
 const id=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['heist',label],moodLabels:['calm'],execution:{pace:'slow'}});
 const event=film+':'+label,submit=origin==='submit';
 sql(file,`INSERT OR IGNORE INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q('film:'+film)},${q(id.fingerprintHash)},${q(id.featuresJson)},${q(id.contentSha256)},${q(T)})`);
 sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at${submit?',run_id,input_digest,prompt_version_source':''}) VALUES (${q('film:'+film)},${q(event)},${q(id.fingerprintHash)},2,3,${q(origin)},'generated',${q(T)},NULL,${q(T)}${submit?`,'r1',${q(sha256Hex('in'+film))},'recorded'`:''})`);
 return {hash:id.fingerprintHash,event};
}
function ver(film,g,extra={}){
 const payload={filmId:'film:'+film,runId:null,fingerprintHash:g.hash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',...extra};
 for(const k of Object.keys(payload))if(payload[k]===undefined)delete payload[k];
 const json=canonicalJson(payload),id=sha256Hex(json);
 sql(file,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q('film:'+film)},${q(id)},3.5,0.4,'medium',1,${q(sha256Hex('p'))},1,${q(g.event)},${q(g.hash)},2,${q(json)},${q(sha256Hex(json))},${q(T)})`);
 return id;
}
const ptr=(film,v,e)=>sql(file,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q('film:'+film)},'present',${q(v)},${q(e)},${q(T)})`);
let g=gen('native','a','submit');ptr('native',ver('native',g),g.event);
g=gen('imported','a','legacy_import');ptr('imported',ver('imported',g),g.event);
g=gen('imported_lid','a','legacy_import');ptr('imported_lid',ver('imported_lid',g,{filmId:'lid0001'}),g.event);
g=gen('foreign','a','legacy_import');ptr('foreign',ver('foreign',g,{filmId:'film:other'}),g.event);
g=gen('badbind','a','submit');ptr('badbind',ver('badbind',g,{fingerprintHash:sha256Hex('x')}),g.event);
sql(file,`INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES ('film:conflict','conflict','two_holders','${T}')`);
g=gen('nocurrent','a','legacy_import');ptr('nocurrent',ver('nocurrent',g),null);
g=gen('assess','a','submit');ptr('assess',ver('assess',g,{confidenceAssessment:{assessmentVersion:1,level:'high',status:'evidenced',reasonCodes:[],coverage:{},fingerprintHash:g.hash}}),g.event);

let statements=0;
const db=d1Standin(file,{onQuery:()=>{statements++;},onBatch:async l=>{statements+=l.length;}});
const repo=R.createFilmPredictionRepository(db);
const ids=names.map(n=>'film:'+n).concat(['film:unknown','nope']);
const foot=await repo.readFooterFacts(ids);
assert.equal(statements,3,'one chunk: films, redirects and the footer projection');
const view=await repo.readViewFacts(ids);
const st=n=>foot['film:'+n];
assert.equal(st('native').state,'present');
assert.equal(st('imported').state,'present');
assert.equal(st('imported_lid').state,'unknown');assert.equal(st('imported_lid').reason,'payload_film_spelling_unproved');
assert.equal(st('foreign').reason,'payload_film');
assert.equal(st('badbind').reason,'payload_binding');
assert.equal(st('conflict').state,'conflict');assert.equal(st('bare').state,'absent');
assert.equal(st('moved_from').state,'redirected');assert.equal(st('moved_from').to,'film:moved_to');
assert.equal(foot['film:unknown'].state,'unknown_film');assert.equal(foot.nope.reason,'not_a_film_id');
assert.equal(st('nocurrent').state,'present');assert.equal(st('nocurrent').fingerprintHash,null);assert.equal(st('nocurrent').impactFeatures,null);
assert.equal(st('assess').prediction.confidenceAssessment.level,'high');
assert.equal('confidenceAssessment' in st('native').prediction,false);
// parity with the typed view read where both prove the Film: the outcome, the current hash and the impact facet agree
for(const n of ['native','imported','assess']){
 const f=foot['film:'+n],v=view['film:'+n];
 assert.equal(v.state,'present');
 for(const k of ['predictedRating','probability4Plus','confidence','tasteProfileVersion','tasteProfileHash','predictionPromptVersion','fingerprintHash','fingerprintSchemaVersion'])if(k in v.prediction)assert.deepEqual(f.prediction[k],v.prediction[k],n+' '+k);
 assert.equal(f.fingerprintHash,v.fingerprint.fingerprintHash);
 assert.deepEqual(f.impactFeatures.plotMechanics,v.fingerprint.features.plotMechanics);
 assert.deepEqual(f.impactFeatures.execution,v.fingerprint.features.execution);
}
assert.equal(/(^|[ ,])v\.payload_json( |,)/.test(R.FOOTER_STATEMENT),false,'the payload body is never returned');
assert.equal(/(^|[ ,])f\.features_json( |,)/.test(R.FOOTER_STATEMENT),false,'the features body is never returned');
console.log('film-prediction-footer-facts OK');
