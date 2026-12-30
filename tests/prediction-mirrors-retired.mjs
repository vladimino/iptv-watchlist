// AIR-893 (ADR 0245 sections 11, 12): the mutable R2 mirrors of Predictions, their R2 fallbacks and the dormant modules are gone. A zero-hit proof per retired path:
// the source holds none of them, and a D1 world's writes leave no mutable Predictions object behind.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const strip=text=>text.replace(/\/\/.*$/gm,'').replace(/\/\*[\s\S]*?\*\//g,'');
const sources=fs.readdirSync('src',{recursive:true}).filter(file=>file.endsWith('.js')).map(file=>[file.replaceAll('\\','/'),strip(fs.readFileSync(path.join('src',file),'utf8'))]);
const absent=(pattern,label,files=sources)=>assert.deepEqual(files.filter(([,text])=>pattern.test(text)).map(([file])=>file),[],label+' is back');

// The mirror writer of the prediction domain: fingerprint, predictions bundle, profile, run, latest run and both lease copies.
const d1=sources.filter(([file])=>file==='prediction-d1.js');
absent(/(?<![A-Za-z0-9_$.])(mirror|mirrorLease)\s*\(/,'the R2 mirror writer',d1);
// The R2 fallbacks of the history sources for predictions and the profile.
const history=sources.filter(([file])=>file==='film-history-sources.js');
absent(/predictions\.json|profile\/current\.json|countBundle|predictionsKey/,'the history R2 fallback',history);
// Dormant modules and exports.
for(const name of ['saveProven','buildPredictionCommitProof','decidePredictionWorkKey','readPredictionCoverage','createPredictionRepository','observePredictionIdentity','readPredictionIdentityObservations'])
 absent(new RegExp('(?<![A-Za-z0-9_$])'+name+'(?![A-Za-z0-9_$])'),name);
for(const file of ['prediction-repository.js','prediction-identity-reader.js','prediction-identity-observation.js'])
 assert.equal(fs.existsSync(path.join('src',file)),false,file+' is back');
console.log('prediction mirrors and dormant modules retired: ok');

// Behaviour: every kind of write of the D1 prediction domain leaves R2 with no mutable Predictions object.
{
 const {flowWorld}=await import('./prediction-d1-flow-lib.mjs');
 const PredictionD1=await import('../src/prediction-d1.js');
 const w=await flowWorld({films:1});
 const hash='fp-mirror-proof';
 const body={fingerprintHash:hash,fingerprintSchemaVersion:2};
 w.records.set(PredictionD1.fingerprintKey('tmdb_1',hash),body);
 const run={runId:'run-proof',status:'completed'};
 for(const [key,value] of [
  ['enrichment/films/tmdb_1/fingerprint.json',{...body,generatedAt:'2026-12-01T00:00:00.000Z',fingerprintPromptVersion:1}],
  ['enrichment/films/tmdb_1/predictions.json',{current:null,history:[]}],
  ['enrichment/runs/run-proof.json',run],
  ['enrichment/latest-run.json',run],
  ['enrichment/runner-lease.json',{runId:'run-proof',expiresAt:1}],
  ['enrichment/writer-lease.json',{id:'w',expiresAt:1}],
 ]){
  assert.equal((await PredictionD1.saveMutable(w.env,key,value)).handled,true,key);
 }
 const mutable=/^enrichment\/(profile\/current|latest-run|runner-lease|writer-lease)\.json$|^enrichment\/runs\/|^enrichment\/films\/[^/]+\/(fingerprint|predictions)\.json$/;
 assert.deepEqual([...w.records.keys()].filter(key=>mutable.test(key)),[],'a D1 write left a mutable R2 object');
 assert.equal((await PredictionD1.routeRead(w.env,'enrichment/latest-run.json')).value.runId,'run-proof','D1 answers');
}
console.log('prediction mirrors: no mutable R2 object after D1 writes: ok');
