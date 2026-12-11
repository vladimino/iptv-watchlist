// AIR-919 (P17c): offline proof of the field-narrow view read of the relational Predictions repository (`readViewFacts`) and its facade method (`viewFacts`).
// The real migration chain on a sqlite D1 stand-in. No production, no R2, no network, no model.
import assert from 'node:assert/strict';
import * as R from '../src/film-prediction-repository.js';
import {createPredictionReadFacade} from '../src/film-prediction-read-facade.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const T='2026-12-10T10:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const file=migrated();
const films=['pred','fp_only','both_newer','conflict','bare','moved_from','pointer_bad_digest','content_bad'];
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[...films,'moved_to'].map(name=>`('film:${name}',1,'${name}','${T}')`).join(','));
sql(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:moved_from','film:moved_to','${T}')`);

const hex=label=>sha256Hex('view:'+label);
function fingerprint(film,label,{generatedAt=T,event=null,invalidatedAt=null,tamper=false}={}){
 const identity=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['heist'],moodLabels:['calm',label],execution:{pace:'slow'}});
 const hash=identity.fingerprintHash,json=identity.featuresJson,features=JSON.parse(json);
 sql(file,`INSERT OR IGNORE INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q('film:'+film)},${q(hash)},${q(json)},${q(tamper?hex('wrong'):identity.contentSha256)},${q(T)})`);
 const eventId=event||film+':'+label;
 sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES (${q('film:'+film)},${q(eventId)},${q(hash)},2,3,'legacy_import','generated',${q(generatedAt)},${q(invalidatedAt)},${q(T)})`);
 return {hash,eventId,features};
}
function version(film,label,gen,{tamper=false}={}){
 const payload={filmId:'film:'+film,fingerprintHash:gen.hash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',mainRisk:'risk '+label,matchSignals:['a','b']};
 const json=canonicalJson(payload),id=sha256Hex(json);
 sql(file,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q('film:'+film)},${q(id)},3.5,0.4,'medium',1,${q(hex('profile'))},1,${q(gen.eventId)},${q(gen.hash)},2,${q(json)},${q(tamper?hex('wrong'):sha256Hex(json))},${q(T)})`);
 return {id,payload};
}
const pointer=(film,versionId,eventId)=>sql(file,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q('film:'+film)},'present',${q(versionId)},${q(eventId)},${q(T)})`);

const pred=fingerprint('pred','a'),predVersion=version('pred','a',pred);pointer('pred',predVersion.id,pred.eventId);
fingerprint('fp_only','old',{generatedAt:'2026-12-01T00:00:00.000Z'});const fpOnlyNew=fingerprint('fp_only','new',{generatedAt:'2026-12-05T00:00:00.000Z',invalidatedAt:'2026-12-06T00:00:00.000Z'});
const bothOld=fingerprint('both_newer','old',{generatedAt:'2026-12-01T00:00:00.000Z'}),bothVersion=version('both_newer','old',bothOld);
fingerprint('both_newer','new',{generatedAt:'2026-12-08T00:00:00.000Z'});pointer('both_newer',bothVersion.id,bothOld.eventId);
sql(file,`INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES ('film:conflict','conflict','two_holders','${T}')`);
const badPointer=fingerprint('pointer_bad_digest','a'),badVersion=version('pointer_bad_digest','a',badPointer,{tamper:true});pointer('pointer_bad_digest',badVersion.id,badPointer.eventId);
fingerprint('content_bad','a',{tamper:true});

const stats={queries:0,batches:0,statements:0};
const db=d1Standin(file);
const repo=R.createFilmPredictionRepository(db);
const all=films.map(name=>'film:'+name).concat(['film:unknown','not_a_film']);
const before={...db.calls};
const out=await repo.readViewFacts(all);
const cost={batches:db.calls.batches-before.batches,statements:db.calls.statements-before.statements};

// typed states and the narrow facts
assert.equal(out['film:pred'].state,'present');
assert.deepEqual(out['film:pred'].prediction,predVersion.payload);
assert.equal(out['film:pred'].fingerprint.fingerprintHash,pred.hash);
assert.equal(out['film:pred'].fingerprint.promptVersion,3);
assert.deepEqual(out['film:pred'].fingerprint.features,pred.features);
assert.equal(out['film:fp_only'].state,'absent','a Film with a fingerprint and no pointer has no prediction');
assert.equal(out['film:fp_only'].prediction,null);
assert.equal(out['film:fp_only'].fingerprint.generationEventId,fpOnlyNew.eventId,'without a pointer the latest generation occurrence is the current one');
assert.equal(out['film:fp_only'].fingerprint.invalidatedAt,'2026-12-06T00:00:00.000Z','an invalidation is reported, never hidden');
assert.equal(out['film:both_newer'].fingerprint.generationEventId,bothOld.eventId,'with a pointer its current usable generation wins over a newer occurrence');
assert.equal(out['film:conflict'].state,'conflict');assert.equal(out['film:conflict'].reason,'two_holders');
assert.equal(out['film:bare'].state,'absent');assert.equal(out['film:bare'].fingerprint,null);assert.equal(out['film:bare'].prediction,null);
assert.deepEqual([out['film:moved_from'].state,out['film:moved_from'].to],['redirected','film:moved_to']);
assert.equal(out['film:moved_to'],undefined,'only the requested ids are answered');
assert.equal(out['film:unknown'].state,'unknown_film');assert.equal(out['not_a_film'].reason,'not_a_film_id');
assert.equal(out['film:pointer_bad_digest'].state,'unknown');assert.equal(out['film:pointer_bad_digest'].reason,'payload_digest_mismatch');assert.equal(out['film:pointer_bad_digest'].prediction,null);
assert.equal(out['film:content_bad'].state,'unknown');assert.equal(out['film:content_bad'].reason,'content_integrity');
// one batch of four statements for the chunk, nothing else; nothing is written
assert.deepEqual(cost,{batches:1,statements:4});
assert.equal(db.calls.queries,0);

// a large request is chunked, never one statement over the bind budget
const many=Array.from({length:R.READ_CHUNK*2+1},(_,i)=>'film:x'+i);
const b0=db.calls.batches;await repo.readViewFacts(many);
assert.equal(db.calls.batches-b0,3);

// actual query plans: both view statements are addressed by the film id keys, no full table scan of the prediction tables
const plan=statement=>{
 const result=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+statement.replace(/\?/g,"'[\"film:pred\"]'")+';',encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 return String(result.stdout).split('\n').map(line=>line.replace(/^[\s|`\-]+/,'').trim()).filter(line=>line&&line!=='QUERY PLAN');
};
for(const [name,statement] of Object.entries(R.VIEW_STATEMENTS)){
 const details=plan(statement);
 for(const detail of details)assert.ok(!/^SCAN film_prediction_(pointer|version|fingerprint|fingerprint_generation)\b(?! USING)/.test(detail),name+' scans a prediction table: '+detail);
}
console.log(JSON.stringify({plans:Object.fromEntries(Object.entries(R.VIEW_STATEMENTS).map(([name,statement])=>[name,plan(statement)]))}));

// the facade: the film_id route only, the route read before and after, a moved route is unknown for every Film
let route={route:'film_id',token:'t1'};
const facade=createPredictionReadFacade({repository:repo,readRoute:async()=>route});
const served=await facade.viewFacts(['film:pred']);
assert.equal(served.route,'film_id');assert.equal(served.films['film:pred'].state,'present');
route={route:'legacy',token:'t1'};
const legacy=await facade.viewFacts(['film:pred']);
assert.equal(legacy.films['film:pred'].state,'unknown');assert.equal(legacy.films['film:pred'].reason,'legacy_branch_unavailable','no fallback to the old authority');
const flipping=createPredictionReadFacade({repository:{readViewFacts:async()=>{route={route:'film_id',token:'t2'};return {};}},readRoute:async()=>route});
route={route:'film_id',token:'t1'};
assert.equal((await flipping.viewFacts(['film:pred'])).films['film:pred'].reason,'route_moved');
assert.deepEqual((await facade.viewFacts([])).films,{});

console.log('Film prediction view facts: typed states, narrow payload and fingerprint facts, pointer-named versus latest generation, digest and content integrity, one batch per chunk, query plans, facade route discipline passed');
