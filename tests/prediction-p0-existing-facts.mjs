// AIR-810: pins the CURRENT contract of main that the P0 fixtures and ADR 0245 refer to ("existing" and "amended" rows of the section 15 matrix).
// The oracle adapter of the harness proves fixture consistency only; this file proves that the facts the fixtures assume about main are true today, so a later node
// that changes one of them must change this file in the same PR. Nothing here repairs or claims the old held-drain runner is repaired: it records a measured baseline.
// Local sqlite and in-memory R2 only. No clock, no network, no production read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PublishedEpg from '../src/published-epg.js';
import {flowWorld,sql,auxStage} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';

const now=1_700_000_000_000;
const proven={pointer:true,bodyVerified:true};

// 1. Matrix row 1/2/3: the work key. SCOPE OF THIS FACT: `decidePredictionWorkKey` is a tested but DORMANT export of src/prediction-d1.js; no production path calls it (grep src: its only
// occurrence is the definition). These assertions pin the contract the function states, NOT the behavior of the reachable runner. What the Worker does with the two spellings today is
// held by the reachable-path tests listed in the matrix (prediction-work-key.mjs states the same dormant contract; letterboxd-sync-bundle-open-authority.mjs reaches the runner).
assert.deepEqual(PredictionD1.decidePredictionWorkKey({queueId:'tmdb_6950',authorized:['tmdb_6950','21io'],facts:{'21io':proven},coverage:'complete',now}),{action:'work',workKey:'21io',reason:'unique_holder'});
assert.deepEqual(PredictionD1.decidePredictionWorkKey({queueId:'21io',authorized:['tmdb_6950','21io'],facts:{tmdb_6950:proven},coverage:'complete',now}),{action:'work',workKey:'tmdb_6950',reason:'unique_holder'});
assert.equal(PredictionD1.decidePredictionWorkKey({queueId:'tmdb_6950',authorized:['tmdb_6950','21io'],facts:{tmdb_6950:proven,'21io':{fingerprint:true}},coverage:'complete',now}).reason,'multi_holder','two holders defer today');
assert.equal(PredictionD1.decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},coverage:'complete',retries:{lid:{attempts:P0.RETRY_BUDGET}},now}).reason,'retry_exhausted_other_spelling');

// 2. Matrix row 10/12: the confidence assessor vectors the comparator fixtures are built on.
{
 const sparse=P0.vectorOf(P0.fingerprintFixture({label:'sparse',supported:1,unknown:12}));
 assert.deepEqual([sparse.supported,sparse.applicable],[1,13],'sparse is 1 of 13');
 const rich=P0.vectorOf(P0.fingerprintFixture({label:'rich',supported:10,unknown:1,notApplicable:2}));
 assert.deepEqual([rich.supported,rich.applicable],[10,11],'rich is 10 of 11');
 assert.equal(P0.vectorOf(P0.fingerprintFixture({label:'na',supported:0,unknown:0,notApplicable:13})).applicable,0,'all not_applicable has no denominator');
 assert.equal(P0.vectorOf(P0.legacyFingerprint()).status,'legacy');
}

// 6. Matrix row 36/37: the retirement inventory baseline (structure only; hit counts are recorded in the evidence, not pinned) and the readable historical evidence.
{
 const scan=P0.scanRetirementInventory();
 assert.equal(scan.length,P0.RETIREMENT_INVENTORY.length);
 for(const item of scan)assert.ok(Number.isInteger(item.hits)&&item.hits>=0,item.id);
 const history=P0.historicalEvidence();
 assert.ok(history.files.length>0);assert.deepEqual(history.missing,[],'every AIR-712 evidence file is readable');
}

console.log('prediction-p0-existing-facts: ok');
