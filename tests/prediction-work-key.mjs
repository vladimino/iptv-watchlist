import assert from 'node:assert/strict';
import {decidePredictionWorkKey,workKeyProofStatements,WORK_KEY_PROOF} from '../src/prediction-d1.js';

const now=1_700_000_000_000;
const pointer={pointer:true};
const bare={pointer:true,bodyVerified:false};

assert.deepEqual(decidePredictionWorkKey({queueId:'tmdb_6950',authorized:['tmdb_6950','21io'],facts:{'21io':pointer},now}),{action:'work',workKey:'21io',reason:'unique_holder'});
assert.deepEqual(decidePredictionWorkKey({queueId:'21io',authorized:['tmdb_6950','21io'],facts:{tmdb_6950:pointer},now}),{action:'work',workKey:'tmdb_6950',reason:'unique_holder'});
assert.deepEqual(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{tmdb_1:pointer,lid:{fingerprint:true}},now}).action,'defer');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:{tmdb_1:bare},now}).reason,'unproven_body');
assert.deepEqual(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},coverage:'absent_seeds',now}),{action:'work',workKey:'tmdb_1',reason:'d6a_first'});
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},coverage:'partial',now}).action,'defer');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{tmdb_1:pointer},coverage:'absent_seeds',now}).reason,'unique_holder');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},retries:{lid:{retryAt:now+1}},now}).reason,'retry_pending_other_spelling');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:{},now}).reason,'no_holder');

const proofEnv={[WORK_KEY_PROOF]:{filmId:'tmdb_6950',workKey:'tmdb_6950',authorized:['tmdb_6950','21io'],coverage:{generation:4,key:'letterboxd/facts/links.json',etag:'abc'}}};
const [sql,params]=workKeyProofStatements(proofEnv,'tmdb_6950')[0];
assert.match(sql,/prediction_pointer/);
assert.match(sql,/prediction_fingerprint/);
assert.match(sql,/prediction_lineage/);
assert.match(sql,/film_external_id/);
 assert.match(sql,/ratings_domain_authority/);
 assert.match(sql,/json_each/);
assert.deepEqual(params.slice(0,2),['tmdb_6950','tmdb_6950']);
assert.equal(workKeyProofStatements({},'tmdb_6950').length,0);

console.log('prediction-work-key: ok');
