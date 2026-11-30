import assert from 'node:assert/strict';
import {decidePredictionWorkKey} from '../src/prediction-d1.js';

const now=1_700_000_000_000;
const proven={pointer:true,bodyVerified:true};
const unread={pointer:true};

assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',facts:{},coverage:'complete',now}).reason,'authorization_unavailable');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:[],facts:{},coverage:'complete',now}).reason,'authorization_empty');
assert.equal(decidePredictionWorkKey({queueId:'other',authorized:['tmdb_1'],facts:{},coverage:'complete',now}).reason,'not_authorized');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:{tmdb_1:unread},coverage:'complete',now}).reason,'unproven_body');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],coverage:'complete',now}).reason,'facts_unavailable');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:null,coverage:'complete',now}).reason,'facts_unavailable');
assert.equal(decidePredictionWorkKey({queueId:'',authorized:['tmdb_1'],facts:{},coverage:'complete',now}).reason,'queue_unavailable');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:{},now}).reason,'coverage_unavailable');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:{},coverage:'partial',now}).reason,'coverage_partial');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{tmdb_1:proven},coverage:'partial',now}).reason,'coverage_partial');

assert.deepEqual(decidePredictionWorkKey({queueId:'tmdb_6950',authorized:['tmdb_6950','21io'],facts:{'21io':proven},coverage:'absent_seeds',now}),{action:'work',workKey:'21io',reason:'unique_holder'});
assert.deepEqual(decidePredictionWorkKey({queueId:'21io',authorized:['tmdb_6950','21io'],facts:{tmdb_6950:proven},coverage:'complete',now}),{action:'work',workKey:'tmdb_6950',reason:'unique_holder'});
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{tmdb_1:proven,lid:{fingerprint:true}},coverage:'complete',now}).reason,'multi_holder');
assert.deepEqual(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},coverage:'absent_seeds',now}),{action:'work',workKey:'tmdb_1',reason:'d6a_first'});
assert.deepEqual(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:{},coverage:'complete',now}),{action:'work',workKey:'tmdb_1',reason:'no_holder'});
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},coverage:'complete',retries:{lid:{retryAt:now+1}},now}).reason,'retry_pending_other_spelling');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},coverage:'complete',retries:{lid:{attempts:10}},now}).reason,'retry_exhausted_other_spelling');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},coverage:'complete',retries:{lid:{held:true}},now}).reason,'retry_held_other_spelling');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:{tmdb_1:{fingerprint:true}},coverage:'complete',now}).reason,'unique_holder');
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1'],facts:{tmdb_1:{lineage:true}},coverage:'absent_seeds',now}).reason,'unique_holder');

const odd=Object.create(null);
odd.__proto__={pointer:true,bodyVerified:true};
odd.tmdb_1={fingerprint:true};
assert.equal(decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','__proto__'],facts:odd,coverage:'complete',now}).reason,'multi_holder');
const only=Object.create(null);
only.__proto__={fingerprint:true};
assert.deepEqual(decidePredictionWorkKey({queueId:'__proto__',authorized:['__proto__'],facts:only,coverage:'complete',now}),{action:'work',workKey:'__proto__',reason:'unique_holder'});

console.log('prediction-work-key: ok');
