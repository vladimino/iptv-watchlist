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
 // A profile publication as well: a second version becomes the live record without a `current.json` write.
 w.records.set('enrichment/profile/versions/2.json',{version:2,profileHash:'p2',profile:{ratingScale:'Half stars'}});
 assert.equal((await PredictionD1.saveMutable(w.env,'enrichment/profile/current.json',{version:2,profileHash:'p2',profile:{ratingScale:'Half stars'}})).handled,true);
 const mutable=/^enrichment\/(profile\/current|latest-run|runner-lease|writer-lease)\.json$|^enrichment\/runs\/|^enrichment\/films\/[^/]+\/(fingerprint|predictions)\.json$/;
 assert.deepEqual([...w.records.keys()].filter(key=>mutable.test(key)),[],'a D1 write left a mutable R2 object');
 assert.equal((await PredictionD1.routeRead(w.env,'enrichment/latest-run.json')).value.runId,'run-proof','D1 answers');
}
console.log('prediction mirrors: no mutable R2 object after D1 writes: ok');

// The diagnostics export serves no retired copy: stale mutable objects left in R2 are neither listed nor read, and runs answer from D1.
{
 const {flowWorld}=await import('./prediction-d1-flow-lib.mjs');
 const PredictionD1=await import('../src/prediction-d1.js');
 const w=await flowWorld({films:1});
 for(let n=1;n<=26;n++)await PredictionD1.saveMutable(w.env,'enrichment/runs/run-'+n+'.json',{runId:'run-'+n,status:'completed'});
 const immutable=['enrichment/films/tmdb_1/fingerprints/h.json','enrichment/films/tmdb_1/predictions/v1.json'];
 const stale=['enrichment/films/tmdb_1/fingerprint.json','enrichment/films/tmdb_1/predictions.json','enrichment/runs/stale.json'];
 for(const key of [...immutable,...stale])w.records.set(key,{key});
 const read=[],get=w.env.BUCKET.get;
 w.env.BUCKET.get=async key=>{read.push(key);return get(key);};
 w.env.BUCKET.list=async({prefix})=>({objects:[...w.records.keys()].filter(key=>key.startsWith(prefix)).sort().map(key=>({key})),truncated:false});
 const ask=async query=>{const response=await w.ctx.worker.fetch(new Request('https://site.example/api/enrichment/diagnostics/export?'+query),w.env);return {status:response.status,body:await response.json()};};
 const films=await ask('group=films');
 assert.equal(films.status,200);
 assert.deepEqual(films.body.records.map(record=>record.key),immutable);
 const first=await ask('group=runs'),second=await ask('group=runs&cursor='+first.body.nextCursor);
 assert.equal(first.body.records.length,24);
 assert.equal(second.body.nextCursor,null);
 assert.deepEqual([...first.body.records,...second.body.records].map(record=>record.value.runId),Array.from({length:26},(_,i)=>'run-'+(26-i)));
 assert.equal((await ask('group=runs&cursor=abc')).status,400);
 assert.deepEqual(read.filter(key=>stale.includes(key)||key.startsWith('enrichment/runs/')),[],'the export read a retired copy');
}
console.log('prediction mirrors: the diagnostics export serves no retired copy: ok');

// The diagnostics export pages the current relational film predictions from D1 (ADR 0245): film_id order, bounded pages, conflicts listed, nothing written.
{
 const {flowWorld,sql}=await import('./prediction-d1-flow-lib.mjs');
 const w=await flowWorld({films:1});
 const hex=char=>char.repeat(64),at='2026-12-31T00:00:00.000Z';
 const ids=Array.from({length:26},(_,i)=>'film:exp-'+String(i+1).padStart(2,'0'));
 const film=sql(w.file,"SELECT name,type FROM pragma_table_info('film') WHERE \"notnull\"=1 AND dflt_value IS NULL AND name<>'id'");
 sql(w.file,ids.map(id=>"INSERT INTO film (id"+film.map(c=>','+c.name).join('')+") VALUES ('"+id+"'"+film.map(c=>c.type==='INTEGER'?',1':",'"+at+"'").join('')+")").join(';'));
 sql(w.file,ids.map((id,i)=>i===25
  ?"INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES ('"+id+"','conflict','two candidates','"+at+"')"
  :["INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES ('"+id+"','"+hex('a')+"','{\"k\":1}','"+hex('b')+"','"+at+"')",
    "INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,run_id,input_digest,produced,generated_at,created_at) VALUES ('"+id+"','g1','"+hex('a')+"',2,1,'submit','r1','d','generated','"+at+"','"+at+"')",
    "INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES ('"+id+"','"+hex('c')+"',3.5,0.4,'medium',1,'"+hex('d')+"',1,'r1','"+at+"','g1','"+hex('a')+"',2,'{\"mainRisk\":\"x\"}','"+hex('e')+"','"+at+"')",
    "INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES ('"+id+"','present','"+hex('c')+"','g1','"+at+"')"].join(';')).join(';'));
 const ask=async query=>{const response=await w.ctx.worker.fetch(new Request('https://site.example/api/enrichment/diagnostics/export?'+query),w.env);return {status:response.status,body:await response.json()};};
 const state=()=>JSON.stringify([sql(w.file,'SELECT * FROM film_prediction_pointer ORDER BY film_id'),[...w.records.keys()]]),before=state();
 const first=await ask('group=predictions');
 assert.equal(first.status,200);
 assert.equal(first.body.records.length,24);
 const second=await ask('group=predictions&cursor='+first.body.nextCursor);
 assert.equal(second.body.nextCursor,null);
 assert.deepEqual([...first.body.records,...second.body.records].map(record=>record.filmId),ids);
 const one=first.body.records[0].value;
 assert.equal(one.version.predictedRating,3.5);
 assert.deepEqual(one.version.payload,{mainRisk:'x'});
 assert.deepEqual(one.currentFingerprint.features,{k:1});
 assert.equal(second.body.records[1].value.state,'conflict');
 assert.equal(second.body.records[1].value.version,null);
 assert.equal((await ask('group=predictions&cursor=a%20b')).status,400);
 assert.equal(state(),before,'the export wrote something');
}
console.log('prediction export: relational film predictions are paged from D1, read only: ok');

// AIR-893: the readiness list no longer names the retired queue table, so the Worker serves the domain before and after a later migration drops it.
{
 const {flowWorld,sql}=await import('./prediction-d1-flow-lib.mjs');
 const PredictionD1=await import('../src/prediction-d1.js');
 const w=await flowWorld({films:1});
 sql(w.file,'DROP TABLE IF EXISTS prediction_queue;DROP TABLE IF EXISTS prediction_current;DROP TABLE IF EXISTS prediction_history');
 assert.equal((await PredictionD1.readPredictionAuthority(w.env.DB,w.env)).mode,'d1');
}
console.log('prediction readiness: serves without the retired v1 and queue tables: ok');
