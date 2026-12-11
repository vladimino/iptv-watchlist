// AIR-919 (P17c): the scoped view reader against the legacy whole-catalog read as the PARITY ORACLE, on the real migration chain (sqlite D1 stand-in). Local only.
// The same facts are seeded twice, as the legacy rows (`prediction_pointer`, `prediction_fingerprint`, keyed by the storage id) and as the relational rows (`film_prediction_*`, keyed by `film.id`
// and reached through `film_external_id`). The scoped read of some keys must equal what `PredictionD1.derivedIndex` returns for those keys.
import assert from 'node:assert/strict';
import * as R from '../src/film-prediction-repository.js';
import * as PD from '../src/prediction-d1.js';
import {createPredictionReadFacade} from '../src/film-prediction-read-facade.js';
import {resolveStorageKeys,readViewEntries,viewEntryOf,schemeOf} from '../src/prediction-view-reader.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const T='2026-12-10T10:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const file=migrated();
sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
const mood=(fingerprint,prediction)=>({labels:[...(fingerprint?.moodLabels||[]),...(prediction?.moodLabels||[])].sort()});

// key -> {film, scheme}; a Letterboxd key and a tmdb key, plus the negative cases
const cases=[
 {key:'lidA',film:'film:a',ext:['letterboxd','lidA'],prediction:true,fingerprint:true},
 {key:'tmdb_101',film:'film:b',ext:['tmdb','101'],prediction:true,fingerprint:true},
 {key:'lidFp',film:'film:fp',ext:['letterboxd','lidFp'],prediction:false,fingerprint:true,invalidatedAt:'2026-12-06T00:00:00.000Z'},
 {key:'lidBare',film:'film:bare',ext:['letterboxd','lidBare'],prediction:false,fingerprint:false},
 {key:'lidConflict',film:'film:c1',ext:['letterboxd','lidConflict'],prediction:true,fingerprint:true,second:'film:c2'},
 {key:'lidUntrusted',film:'film:u',ext:['letterboxd','lidUntrusted'],prediction:true,fingerprint:true,trusted:0},
];
const others=Array.from({length:30},(_,i)=>({key:'lidX'+i,film:'film:x'+i,ext:['letterboxd','lidX'+i],prediction:true,fingerprint:true}));
const all=[...cases,...others];
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[...all.map(c=>c.film),'film:c2'].filter((v,i,a)=>a.indexOf(v)===i).map(id=>`('${id}',1,'t','${T}')`).join(','));
for(const c of all)sql(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(c.film)},${q(c.ext[0])},${q(c.ext[1])},${c.trusted??1},0)`);
sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:c2','letterboxd','lidConflict',0,0)");

let n=0;
function seed(c){
 const label='f'+(n++);
 const identity=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['heist',label],moodLabels:['calm'],execution:{pace:'slow'}});
 const body=JSON.parse(identity.featuresJson),promptVersion=3,invalidatedAt=c.invalidatedAt??null;
 const payload={filmId:c.film,fingerprintHash:identity.fingerprintHash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',mainRisk:'risk '+label,matchSignals:['a','b'],moodLabels:['tense']};
 const payloadJson=canonicalJson(payload),versionId=sha256Hex(payloadJson),eventId=c.film+':'+label;
 // legacy rows, keyed by the storage id
 if(c.prediction)sql(file,`INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES (${q(c.key)},1,'h','${identity.fingerprintHash}',2,1,3.5,'r2',${q(versionId)},'${T}',${q(payloadJson)})`);
 if(c.fingerprint)sql(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES (${q(c.key)},'${identity.fingerprintHash}',2,${promptVersion},NULL,${q(invalidatedAt)},'r2',${q(identity.contentSha256)},${q(JSON.stringify({...body,fingerprintPromptVersion:promptVersion,invalidatedAt}))})`);
 // relational rows, keyed by film.id
 if(c.fingerprint){
  sql(file,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q(c.film)},'${identity.fingerprintHash}',${q(identity.featuresJson)},${q(identity.contentSha256)},'${T}')`);
  sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES (${q(c.film)},${q(eventId)},'${identity.fingerprintHash}',2,${promptVersion},'legacy_import','generated','${T}',${q(invalidatedAt)},'${T}')`);
 }
 if(c.prediction&&c.fingerprint){
  sql(file,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(c.film)},${q(versionId)},3.5,0.4,'medium',1,${q(sha256Hex('p'))},1,${q(eventId)},'${identity.fingerprintHash}',2,${q(payloadJson)},${q(sha256Hex(payloadJson))},'${T}')`);
  sql(file,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q(c.film)},'present',${q(versionId)},${q(eventId)},'${T}')`);
 }
}
for(const c of all)seed(c);

const db=d1Standin(file);
const repo=R.createFilmPredictionRepository(db);
const route={route:'film_id',token:'t1'};
const facade=createPredictionReadFacade({repository:repo,readRoute:async()=>route});
const oracle=await PD.derivedIndex({DB:d1Standin(file),BUCKET:null},mood);

// parity: a scoped read of a few keys equals the legacy whole-catalog entries of the same keys
const wanted=['lidA','tmdb_101','lidFp','lidX7'];
const before={...db.calls};
const read=await readViewEntries({db,facade,keys:wanted,moodFacet:mood});
for(const key of wanted){
 assert.equal(read.byKey[key].state,key==='lidFp'?'absent':'present',key);
 assert.deepEqual(read.byKey[key].entry,oracle[key],'parity of '+key);
}
assert.equal(read.route,'film_id');
// the cost follows the scope, not the catalog: 2 claim statements (letterboxd and tmdb), one facade batch of 4, whatever the catalog size
assert.equal(db.calls.queries-before.queries,2,'one claim lookup per scheme');
assert.equal(db.calls.batches-before.batches,1+0,'one view batch for the scope');
assert.equal(db.calls.statements-before.statements,4);

// negative: a bare Film has no entry, a conflicting or untrusted claim is typed and never read, an unknown key is unresolved
const neg=await readViewEntries({db,facade,keys:['lidBare','lidConflict','lidUntrusted','lidNobody','','tmdb_9']});
assert.deepEqual([neg.byKey.lidBare.state,neg.byKey.lidBare.entry],['absent',null]);
assert.equal(neg.byKey.lidConflict.state,'conflict');assert.equal(neg.byKey.lidConflict.entry,null);
assert.equal(neg.byKey.lidUntrusted.state,'conflict');
assert.equal(neg.byKey.lidNobody.state,'unresolved');assert.equal(neg.byKey.tmdb_9.state,'unresolved');assert.equal(neg.byKey[''].reason,'not_a_storage_key');
// one Film reached by two keys is read once
const dual=await readViewEntries({db,facade,keys:['lidA','lidA']});assert.equal(Object.keys(dual.byKey).length,1);

// route discipline: a route that moves while the read runs, or is legacy, never serves an entry
const moving=createPredictionReadFacade({repository:{readViewFacts:async()=>{route.token='t2';return {};}},readRoute:async()=>route});
const moved=await readViewEntries({db,facade:moving,keys:['lidA']});
assert.deepEqual([moved.byKey.lidA.state,moved.byKey.lidA.reason,moved.byKey.lidA.entry],['unknown','route_moved',null]);
route.token='t1';route.route='legacy';
const legacy=await readViewEntries({db,facade,keys:['lidA']});
assert.equal(legacy.byKey.lidA.state,'unknown');assert.equal(legacy.byKey.lidA.entry,null,'no fallback to the legacy authority');
route.route='film_id';

// the key bridge: pure parsing, and the claim lookup is addressed by (scheme,value)
assert.deepEqual(schemeOf('tmdb_12'),{scheme:'tmdb',value:'12'});assert.deepEqual(schemeOf('abc'),{scheme:'letterboxd',value:'abc'});assert.equal(schemeOf(''),null);
const plan=sqliteSync(['-bail',file],{input:"EXPLAIN QUERY PLAN SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE (scheme='letterboxd' AND value IN (SELECT value FROM json_each('[\"lidA\"]')));",encoding:'utf8'});
assert.match(String(plan.stdout),/USING (COVERING )?INDEX film_external_id_by_scheme_value|USING INDEX film_external_id_one_trusted/,'the claim lookup is indexed: '+plan.stdout);
// the pure layout: no facts, no entry
assert.equal(viewEntryOf(null),null);assert.equal(viewEntryOf({prediction:null,fingerprint:null}),null);
assert.deepEqual(Object.keys(await resolveStorageKeys(db,[])),[]);

console.log('Prediction view reader: scoped entries equal the legacy whole-catalog oracle for the same keys, cost follows the scope, conflict and unresolved keys are typed and never read, one Film by two keys is read once, a moved or legacy route serves nothing, the claim lookup is indexed');
