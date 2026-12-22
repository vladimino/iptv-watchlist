import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-919 (P17c part 2): offline proof that the footer's projection (`readFooterFacts`) keeps the integrity contract of the typed view read (`readViewFacts`): verified facts are projected, every unproved fact stays typed `unknown`
// (never absent, zero or fresh), and the projection carries no payload or content body. The real migration chain on a sqlite D1 stand-in. No production, no network.
import assert from 'node:assert/strict';
import * as R from '../src/film-prediction-repository.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const T='2026-12-10T10:00:00.000Z';
const q=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const file=migrated();
const names=['native','imported','imported_lid','foreign','badbind','tamper','outcome','content_bad','undesignated','invalidated','conflict','bare','payload_big','assess','moved_from','fp_only'];
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[...names,'moved_to'].map(n=>`('film:${n}',1,'${n}','${T}')`).join(','));
sql(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:moved_from','film:moved_to','${T}')`);
function gen(film,label,{origin='legacy_import',tamperContent=false,invalidatedAt=null,bigFeatures=false}={}){
 const id=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['heist',label],moodLabels:['calm'],execution:{pace:'slow'}});
 const event=film+':'+label,submit=origin==='submit';
 const features=bigFeatures?JSON.stringify({...JSON.parse(id.featuresJson),pad:'x'.repeat(R.VIEW_FEATURES_MAX_BYTES+10)}):id.featuresJson;
 sql(file,`INSERT OR IGNORE INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q('film:'+film)},${q(id.fingerprintHash)},${q(features)},${q(tamperContent?sha256Hex('wrong'):id.contentSha256)},${q(T)})`);
 sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at${submit?',run_id,input_digest,prompt_version_source':''}) VALUES (${q('film:'+film)},${q(event)},${q(id.fingerprintHash)},2,3,${q(origin)},'generated',${q(T)},${q(invalidatedAt)},${q(T)}${submit?`,'r1',${q(sha256Hex('in'+film))},'recorded'`:''})`);
 return {hash:id.fingerprintHash,event,features:JSON.parse(id.featuresJson)};
}
// `tamper`: the stored payload text differs from the one the digest and the version id were computed from (valid JSON, unchanged digest column). `column`: the duplicated outcome column disagrees with the (digest-valid) payload.
function ver(film,g,{extra={},tamper=false,column=null,pad=0}={}){
 const payload={filmId:'film:'+film,runId:null,fingerprintHash:g.hash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',mainRisk:'risk '+film,matchSignals:['a','b'],...(pad?{pad:'x'.repeat(pad)}:{}),...extra};
 const json=canonicalJson(payload),id=sha256Hex(json);
 const stored=tamper?canonicalJson({...payload,predictedRating:4.5}):json;
 sql(file,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q('film:'+film)},${q(id)},${column??3.5},0.4,'medium',1,${q(sha256Hex('p'))},1,${q(g.event)},${q(g.hash)},2,${q(stored)},${q(sha256Hex(json))},${q(T)})`);
 return id;
}
const ptr=(film,v,e)=>sql(file,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q('film:'+film)},'present',${q(v)},${q(e)},${q(T)})`);
const add=(film,opts={},verOpts={},designate=true)=>{const g=gen(film,'a',opts);const v=ver(film,g,verOpts);ptr(film,v,designate?g.event:null);return g;};
add('native',{origin:'submit'});
add('imported');
add('imported_lid',{},{extra:{filmId:'lid0001'}});
add('foreign',{},{extra:{filmId:'film:other'}});
add('badbind',{origin:'submit'},{extra:{fingerprintHash:sha256Hex('x')}});
add('tamper',{},{tamper:true});
add('outcome',{},{column:4.5});
add('content_bad',{tamperContent:true});
add('undesignated',{},{},false);
add('invalidated',{invalidatedAt:'2026-12-11T00:00:00.000Z'});
add('payload_big',{},{pad:R.VIEW_PAYLOAD_MAX_BYTES+10});
{const g=gen('assess','a',{origin:'submit'});ptr('assess',ver('assess',g,{extra:{confidenceAssessment:{assessmentVersion:1,level:'high',status:'evidenced',reasonCodes:[],coverage:{},fingerprintHash:g.hash}}}),g.event);}
sql(file,`INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES ('film:conflict','conflict','two_holders','${T}')`);
// a Film that only has a fingerprint occurrence designated by a pointer-less state: no pointer at all
gen('fp_only','a');
// a pointer-less, occurrence-less Film stays `absent`
let statements=0;
const db=d1Standin(file,{onQuery:()=>{statements++;},onBatch:async l=>{statements+=l.length;}});
const repo=R.createFilmPredictionRepository(db);
const ids=names.map(n=>'film:'+n).concat(['film:unknown','nope']);
const foot=await repo.readFooterFacts(ids);
assert.equal(statements,4,'one chunk: films, redirects, prediction rows and the designated fingerprint, the statements of the typed view read');
const view=await repo.readViewFacts(ids);
const f=n=>foot['film:'+n];
// verified native and imported facts are projected; the payload body fields never are
for(const n of ['native','imported','assess']){
 assert.equal(f(n).state,'present',n);
 assert.equal(f(n).fingerprintState,'current',n);
 assert.equal(f(n).prediction.predictedRating,3.5);
 assert.equal('mainRisk' in f(n).prediction,false,'no payload body field is projected');
 assert.equal('matchSignals' in f(n).prediction,false);
 assert.deepEqual(f(n).impactFeatures.plotMechanics,view['film:'+n].fingerprint.features.plotMechanics);
 assert.deepEqual(f(n).impactFeatures.execution,view['film:'+n].fingerprint.features.execution);
 assert.equal(f(n).fingerprintHash,view['film:'+n].fingerprint.fingerprintHash);
 assert.equal('features' in f(n).impactFeatures,false,'the content body is not projected');
}
assert.equal(f('assess').prediction.confidenceAssessment.level,'high');
assert.equal('confidenceAssessment' in f('native').prediction,false);
// every integrity failure is a typed `unknown` with the reason the view read gives: never absent, never present, no prediction or features
const typed=(n,state,reason)=>{assert.equal(f(n).state,state,n+' state');assert.equal(f(n).reason,reason,n+' reason');assert.equal(f(n).prediction,null,n+' no prediction');assert.equal(view['film:'+n].state,state,n+' view parity');assert.equal(view['film:'+n].reason,reason,n+' view reason parity');};
typed('foreign','unknown','payload_film');
typed('badbind','unknown','payload_fingerprint');
typed('tamper','unknown','payload_digest_mismatch');
typed('outcome','unknown','payload_outcome_mismatch');
typed('payload_big','unknown','payload_oversize');
typed('conflict','conflict','pointer_conflict'.replace('pointer_conflict','two_holders'));
assert.equal(f('bare').state,'absent');
assert.equal(f('fp_only').state,'absent');
assert.equal(f('moved_from').state,'redirected');assert.equal(f('moved_from').to,'film:moved_to');
assert.equal(foot['film:unknown'].state,'unknown_film');assert.equal(foot.nope.state,'unknown_film');assert.equal(foot.nope.reason,'not_a_film_id');
// fingerprint failures are independent of the prediction and typed
assert.equal(f('content_bad').state,'present');assert.equal(f('content_bad').fingerprintState,'unknown');assert.equal(f('content_bad').fingerprintReason,'content_integrity');
assert.equal(f('content_bad').fingerprintHash,null);assert.equal(f('content_bad').impactFeatures,null);
// (an oversize content body is structurally unreachable: migration 0064 caps `features_json` at 12,000 characters, the read allowance is 48,000 octets; the bound in the statement below is the defence, asserted by its text)
assert.equal(f('undesignated').state,'present');assert.equal(f('undesignated').fingerprintState,'undesignated');assert.equal(f('undesignated').fingerprintHash,null);assert.equal(f('undesignated').impactFeatures,null);
assert.equal(f('invalidated').impactFeatures.invalidatedAt,'2026-12-11T00:00:00.000Z');
for(const n of ['content_bad','undesignated'])assert.equal(view['film:'+n].fingerprintState,f(n).fingerprintState,n+' fingerprint parity');
// an imported historical spelling is unknown unless the injected shared bridge proves it for THIS Film
assert.equal(f('imported_lid').state,'unknown');assert.equal(f('imported_lid').reason,'payload_film_spelling_unproved');assert.equal(f('imported_lid').prediction,null);
const proven=await repo.readFooterFacts(['film:imported_lid'],{proveSpelling:async(spelling,film)=>spelling==='lid0001'&&film==='film:imported_lid'});
assert.equal(proven['film:imported_lid'].state,'present');assert.equal(proven['film:imported_lid'].prediction.predictedRating,3.5);
for(const verdict of [false,undefined,null,'true',1]){
 const refused=await repo.readFooterFacts(['film:imported_lid'],{proveSpelling:async()=>verdict});
 assert.equal(refused['film:imported_lid'].state,'unknown');assert.equal(refused['film:imported_lid'].reason,'payload_film_spelling_unproved');
}
const wrongFilm=await repo.readFooterFacts(['film:imported_lid'],{proveSpelling:async(spelling,film)=>film==='film:other'});
assert.equal(wrongFilm['film:imported_lid'].state,'unknown');
// byte bounds live in the statements: an oversize body is never materialized, its octets are reported, and the failure is typed (no silent truncation)
for(const [name,statement] of Object.entries(R.VIEW_STATEMENTS))if(name==='prediction')assert.match(statement,/LENGTH\(CAST\(v\.payload_json AS BLOB\)\)<=\?/);else assert.match(statement,/LENGTH\(CAST\(f\.features_json AS BLOB\)\)<=\?/);
// the query plans (real EXPLAIN QUERY PLAN on the migrated schema): every read of the footer, view and mood traversal is addressed by primary key or by the pointer's key range; none scans a prediction table
const plan=text=>sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8'}).stdout.replace(/\s+/g,' ');
const JSON_IDS="'[\"film:native\"]'";
const bind=(statement,first)=>{let n=0;return statement.replace(/\?/g,()=>++n===1&&first!==undefined?String(first):JSON_IDS);};
const plans={prediction:plan(bind(R.VIEW_STATEMENTS.prediction,R.VIEW_PAYLOAD_MAX_BYTES)),fingerprint:plan(bind(R.VIEW_STATEMENTS.fingerprint,R.VIEW_FEATURES_MAX_BYTES)),films:plan(bind(R.READ_STATEMENTS.films)),redirects:plan(bind(R.READ_STATEMENTS.redirects)),pageIds:plan(R.VIEW_PAGE_IDS_STATEMENT.replace('?',"'film:a'").replace('?','200')),pageKeys:plan(bind(R.VIEW_PAGE_KEYS_STATEMENT))};
for(const [name,text] of Object.entries(plans)){
 assert.match(text,/SEARCH/,name+' is addressed: '+text);
 assert.equal(/SCAN film_prediction_\w+/.test(text),false,name+' scans a prediction table: '+text);
}
assert.match(plans.pageIds,/SEARCH film_prediction_pointer USING PRIMARY KEY \(film_id>\?\)/,'the page is a keyset range of the pointer');
console.log('film-prediction-footer-facts OK');
