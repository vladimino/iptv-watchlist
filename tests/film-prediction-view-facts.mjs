import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
const films=['pred','fp_only','both_newer','conflict','bare','moved_from','pointer_bad_digest','content_bad','null_current','bad_designated','growth','oversize'];
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[...films,'moved_to'].map(name=>`('film:${name}',1,'${name}','${T}')`).join(','));
sql(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:moved_from','film:moved_to','${T}')`);

const hex=label=>sha256Hex('view:'+label);
function fingerprint(film,label,{generatedAt=T,event=null,invalidatedAt=null,tamper=false,origin='legacy_import'}={}){
 const identity=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['heist'],moodLabels:['calm',label],execution:{pace:'slow'}});
 const hash=identity.fingerprintHash,json=identity.featuresJson,features=JSON.parse(json);
 sql(file,`INSERT OR IGNORE INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q('film:'+film)},${q(hash)},${q(json)},${q(tamper?hex('wrong'):identity.contentSha256)},${q(T)})`);
 const eventId=event||film+':'+label;
 const submit=origin==='submit';
 sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at${submit?',run_id,input_digest,prompt_version_source':''}) VALUES (${q('film:'+film)},${q(eventId)},${q(hash)},2,3,${q(origin)},'generated',${q(generatedAt)},${q(invalidatedAt)},${q(T)}${submit?",'run1',"+q(hex('in:'+eventId))+",'recorded'":''})`);
 return {hash,eventId,features};
}
function version(film,label,gen,{tamper=false,pad=0}={}){
 const payload={filmId:'film:'+film,runId:null,fingerprintHash:gen.hash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',mainRisk:'risk '+label,matchSignals:['a','b'],...(pad?{pad:'x'.repeat(pad)}:{})};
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
// AIR-919 review P1.2: a pointer whose current designation is explicitly NULL, with an old occurrence and a newest INVALIDATED one: no current is inferred, the prediction stays independent
const ncOld=fingerprint('null_current','old',{generatedAt:'2026-12-01T00:00:00.000Z'}),ncVersion=version('null_current','old',ncOld);
fingerprint('null_current','new',{generatedAt:'2026-12-09T00:00:00.000Z',invalidatedAt:'2026-12-10T00:00:00.000Z'});pointer('null_current',ncVersion.id,null);
// a DESIGNATED current whose content row is corrupt: the fingerprint is unknown, the prediction is still served
const badDesignated=fingerprint('bad_designated','a',{tamper:true}),badDesignatedVersion=version('bad_designated','a',badDesignated);pointer('bad_designated',badDesignatedVersion.id,badDesignated.eventId);
// per-Film history growth: the designated current plus many newer historical occurrences (and the work stays the same)
const growthCurrent=fingerprint('growth','cur',{generatedAt:'2026-12-01T00:00:00.000Z'}),growthVersion=version('growth','cur',growthCurrent);
for(let i=0;i<40;i++)fingerprint('growth','h'+i,{generatedAt:'2026-12-02T00:00:'+String(i%60).padStart(2,'0')+'.000Z'});
pointer('growth',growthVersion.id,growthCurrent.eventId);
const bigGen=fingerprint('oversize','a'),bigVersion=version('oversize','a',bigGen,{pad:R.VIEW_PAYLOAD_MAX_BYTES+10});pointer('oversize',bigVersion.id,bigGen.eventId);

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
assert.equal(out['film:fp_only'].fingerprint,null,'without a pointer no current generation is designated: none is invented by timestamp');
assert.equal(out['film:fp_only'].fingerprintState,'undesignated','occurrences exist but no current is proved: withheld, not absent');
assert.equal(out['film:pred'].fingerprintState,'current');
assert.equal(out['film:null_current'].state,'present');assert.equal(out['film:null_current'].fingerprint,null);assert.equal(out['film:null_current'].fingerprintState,'undesignated','an explicit NULL designation is not replaced by the newest or an invalidated occurrence');
assert.equal(out['film:bare'].fingerprintState,'none','no occurrence at all is a proven absence');
assert.equal(out['film:growth'].fingerprint.generationEventId,growthCurrent.eventId,'a newer historical occurrence never replaces the designated current');
assert.equal(out['film:bad_designated'].state,'present','a corrupt fingerprint content does not discard the independent prediction');assert.deepEqual(out['film:bad_designated'].prediction,badDesignatedVersion.payload);
assert.equal(out['film:bad_designated'].fingerprintState,'unknown');assert.equal(out['film:bad_designated'].fingerprintReason,'content_integrity');assert.equal(out['film:bad_designated'].fingerprint,null);
assert.equal(out['film:both_newer'].fingerprint.generationEventId,bothOld.eventId,'the pointer designates the current generation, a newer occurrence is only evidence');
assert.equal(out['film:conflict'].state,'conflict');assert.equal(out['film:conflict'].reason,'two_holders');
assert.equal(out['film:bare'].state,'absent');assert.equal(out['film:bare'].fingerprint,null);assert.equal(out['film:bare'].prediction,null);
assert.deepEqual([out['film:moved_from'].state,out['film:moved_from'].to],['redirected','film:moved_to']);
assert.equal(out['film:moved_to'],undefined,'only the requested ids are answered');
assert.equal(out['film:unknown'].state,'unknown_film');assert.equal(out['not_a_film'].reason,'not_a_film_id');
assert.equal(out['film:pointer_bad_digest'].state,'unknown');assert.equal(out['film:pointer_bad_digest'].reason,'payload_digest_mismatch');assert.equal(out['film:pointer_bad_digest'].prediction,null);
assert.equal(out['film:content_bad'].fingerprintState,'undesignated','a corrupt content row that no pointer designates is not read at all');
assert.equal(out['film:oversize'].state,'unknown');assert.equal(out['film:oversize'].reason,'payload_oversize','an over-allowance payload is not materialized and is never served');assert.equal(out['film:oversize'].prediction,null);
// one batch of four statements for the chunk, nothing else; nothing is written
assert.deepEqual(cost,{batches:1,statements:4});
assert.equal(db.calls.queries,0);

// bounded work: the rows a Film costs do not grow with its history (40 newer historical occurrences cost nothing), nor does a payload cost its bytes beyond the allowance
{
 const stats={read:0,written:0};const sized=R.createFilmPredictionRepository(d1Standin(file,{rowStats:stats}));
 await sized.readViewFacts(['film:pred']);const one=stats.read;stats.read=0;
 await sized.readViewFacts(['film:growth']);const grown=stats.read;
 assert.equal(grown,one,'rows returned for a Film with 41 occurrences equal those of a Film with one');
}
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

// AIR-919 second review P1.2a: a self-consistent payload is not proof of ownership or binding. Same contract as P17b `readState`: native payloads name this Film, hash and schema exactly; an IMPORTED version
// (bound generation origin `legacy_import`) keeps its original body, is owned by the row, and a historical spelling is returned for the identity bridge to prove (`payloadFilmSpelling`), never guessed here.
{
 const names=['own_native','imp_spelling','imp_no_film','imp_film_id','native_spelling','foreign','bad_fp','bad_schema','bad_outcome','imp_bad_fp'];
 sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+names.map(name=>`('film:${name}',1,'${name}','${T}')`).join(','));
 const make=(film,payloadFilmId,{origin='submit',fingerprintHash=null,schema=2,rating=3.5}={})=>{
  const gen=fingerprint(film,'a',{origin});
  const payload={...(payloadFilmId===undefined?{}:{filmId:payloadFilmId}),runId:null,fingerprintHash:fingerprintHash||gen.hash,fingerprintSchemaVersion:schema,predictedRating:rating,probability4Plus:0.4,confidence:'medium',mainRisk:'r',matchSignals:['a']};
  const json=canonicalJson(payload),id=sha256Hex(json);
  sql(file,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q('film:'+film)},${q(id)},3.5,0.4,'medium',1,${q(hex('profile'))},1,${q(gen.eventId)},${q(gen.hash)},2,${q(json)},${q(sha256Hex(json))},${q(T)})`);
  pointer(film,id,gen.eventId);return payload;
 };
 make('own_native','film:own_native');
 make('imp_spelling','tmdb_123',{origin:'legacy_import'});
 make('imp_no_film',undefined,{origin:'legacy_import'});
 make('imp_film_id','film:somebody_else',{origin:'legacy_import'});
 make('native_spelling','tmdb_124');
 make('foreign','film:somebody_else');
 make('bad_fp','film:bad_fp',{fingerprintHash:hex('other')});
 make('bad_schema','film:bad_schema',{schema:3});
 make('bad_outcome','film:bad_outcome',{rating:4});
 make('imp_bad_fp','tmdb_125',{origin:'legacy_import',fingerprintHash:hex('other2')});
 const checked=await repo.readViewFacts(names.map(name=>'film:'+name));
 assert.equal(checked['film:own_native'].state,'present');assert.equal(checked['film:own_native'].attribution,'native');assert.equal(checked['film:own_native'].payloadFilmSpelling,undefined);
 assert.equal(checked['film:imp_spelling'].state,'present');assert.equal(checked['film:imp_spelling'].attribution,'imported');assert.equal(checked['film:imp_spelling'].payloadFilmSpelling,'tmdb_123','a historical spelling is handed to the identity bridge, not proved here');
 assert.equal(checked['film:imp_no_film'].state,'present','an imported body that names no Film is owned by its row');assert.equal(checked['film:imp_no_film'].payloadFilmSpelling,undefined);
 assert.equal(checked['film:own_native'].versionId.length,64);assert.equal(typeof checked['film:own_native'].boundGenerationId,'string');
 for(const [name,reason] of [['imp_film_id','payload_film'],['native_spelling','payload_film'],['foreign','payload_film'],['bad_fp','payload_fingerprint'],['bad_schema','payload_fingerprint_schema'],['bad_outcome','payload_outcome_mismatch'],['imp_bad_fp','payload_fingerprint']]){
  assert.equal(checked['film:'+name].state,'unknown',name);assert.equal(checked['film:'+name].reason,reason,name);assert.equal(checked['film:'+name].prediction,null,name);
 }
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
