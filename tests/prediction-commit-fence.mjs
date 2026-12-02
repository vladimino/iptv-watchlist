// AIR-712 S3. The commit fence over the delivered S2b/S2c proof, on the real migration chain. Synthetic fixtures only; nothing calls Cloudflare or production.
// A proof is built from a real readPredictionCoverage result, carried into the real saveMutable (fingerprint and prediction writes) through env[COMMIT_PROOF], and every movement
// between the proof and the commit must roll the whole batch back (prediction_domain_cas) and leave no row and no generation change.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {readPredictionIdentityObservations} from '../src/prediction-identity-reader.js';
import {readPredictionCoverage} from '../src/prediction-coverage-reader.js';
import {COMMIT_PROOF,buildPredictionCommitProof} from '../src/prediction-commit-fence.js';
import * as PredictionD1 from '../src/prediction-d1.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-commit-fence-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const out=(r.stdout||'').trim();return out?JSON.parse(out):[];};
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE prediction_domain_authority SET mode='d1', generation=3 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=4 WHERE id=1");
let n=0;
const blank=()=>{const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const AT='2026-11-30T00:00:00.000Z';
const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
function putDocument(file,key,value){
 const text=JSON.stringify(value),etag=sha256(text);
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(etag)},${q(AT)});`);
}
const record=(factKey,links,extra={})=>({schemaVersion:1,factKey,links:{letterboxd:links.letterboxd??null,tmdb:links.tmdb??null},redirectTo:null,migrating:null,...extra});
const putRecord=(file,factKey,links,extra)=>putDocument(file,'letterboxd/facts/films/'+factKey+'.json',record(factKey,links,extra));
function film(file,id,claims){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value,trusted=1])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},0);`).join(''));
}
const sourceEnv=(file,bodies=new Map())=>({DB:d1Standin(file),BUCKET:{async get(key){const text=bodies.get(key);return text==null?null:{text:async()=>text};}}});
async function cover(file,id,bodies){
 const identity=await readPredictionIdentityObservations(sourceEnv(file,bodies),[id]);
 return (await readPredictionCoverage(sourceEnv(file,bodies),identity.results)).results[0];
}
async function proofFor(file,id,key,bodies){
 const item=await cover(file,id,bodies);
 const built=buildPredictionCommitProof(item,key);
 assert.equal(built.ok,true,'the proof builds: '+built.reason+' / '+item.readReason);
 return built;
}
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const CONFIRM=q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}));
const sha=value=>sha256(JSON.stringify(canonical(value)));

// ---- the write side: a real fingerprint and a real prediction write through saveMutable ----
const bucket=new MemoryBucket();
const fingerprintFor=async key=>{
 const body={filmId:key,fingerprintHash:'print-1',plotMechanics:['heist']};
 await bucket.put('enrichment/films/'+encodeURIComponent(key)+'/fingerprints/print-1.json',JSON.stringify(body));
 return {...body,generatedAt:AT,invalidatedAt:null,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,produced:'generated',previous:null};
};
const predictionFor=async key=>{
 const body={filmId:key,predictedRating:4,tasteProfileVersion:1,tasteProfileHash:'ph',fingerprintHash:'print-1',fingerprintSchemaVersion:1,predictionPromptVersion:1,generatedAt:AT};
 const digest=sha(body),r2Key='enrichment/films/'+encodeURIComponent(key)+'/predictions/versions/'+digest+'.json';
 await bucket.put(r2Key,JSON.stringify(body));
 return {current:{...body,r2Key,contentSha256:digest},history:[]};
};
const generation=file=>rows(file,'SELECT generation FROM prediction_domain_authority WHERE id=1')[0].generation;
const facts=file=>rows(file,'SELECT (SELECT COUNT(*) FROM prediction_fingerprint) AS f,(SELECT COUNT(*) FROM prediction_pointer) AS p,(SELECT COUNT(*) FROM prediction_lineage) AS l')[0];
const writeEnv=(file,proof)=>({DB:d1Standin(file),BUCKET:bucket,...(proof?{[COMMIT_PROOF]:proof}:{})});
const saveFingerprint=async(file,key,proof)=>PredictionD1.saveMutable(writeEnv(file,proof),'enrichment/films/'+encodeURIComponent(key)+'/fingerprint.json',await fingerprintFor(key));
const savePredictions=async(file,key,proof)=>PredictionD1.saveMutable(writeEnv(file,proof),'enrichment/films/'+encodeURIComponent(key)+'/predictions.json',await predictionFor(key));
const casError=error=>error?.code==='prediction_domain_cas';
// The proof is built and then the world moves; the write must commit nothing.
async function moved(label,setup,move,{key='lid-a',via=['fingerprint','predictions'],bodies}={}){
 for(const kind of via){
  const file=blank();
  setup(file);
  const built=await proofFor(file,'lid-a',key,bodies);
  move(file);
  const before={generation:generation(file),facts:facts(file)};
  await assert.rejects(()=>kind==='fingerprint'?saveFingerprint(file,key,built):savePredictions(file,key,built),casError,label+' ('+kind+'): the batch is refused by the fence');
  assert.equal(generation(file),before.generation,label+' ('+kind+'): the authority generation did not move');
  assert.deepEqual(facts(file),before.facts,label+' ('+kind+'): no row was written');
 }
}

const setupFull=file=>{
 film(file,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
 film(file,'film:other',[['letterboxd','lid-b']]);
 putDocument(file,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','tmdb:7':'fact-a','letterboxd:lid-b':'fact-a'});
 putRecord(file,'fact-a',{letterboxd:'lid-a',tmdb:'7'});
};
const setupEmpty=file=>{
 film(file,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
 putDocument(file,'letterboxd/facts/links.json',{});
};

// 1. An unmoved proof lets both writes through, on both qualified states (verified complete coverage with a settled candidate, and D6-A with every bound seed absent).
for(const [label,setup,basis] of [['complete',setupFull,'coverage_complete'],['d6a',setupEmpty,'d6a']]){
 for(const kind of ['fingerprint','predictions']){
  const file=blank();setup(file);
  const item=await cover(file,'lid-a');
  assert.equal(item.basis,basis);assert.equal(item.write,'first_write');
  const built=buildPredictionCommitProof(item,'lid-a');
  assert.equal(built.ok,true);assert.ok(built.statements.length>=(basis==='d6a'?6:9),'positive, negative and coverage predicates are statements');
  const before=generation(file);
  await (kind==='fingerprint'?saveFingerprint(file,'lid-a',built):savePredictions(file,'lid-a',built));
  assert.equal(generation(file),before+1,label+' '+kind+': committed once');
  assert.equal(facts(file)[kind==='fingerprint'?'f':'p'],1);
 }
}

// 2. Without a proof the writes are exactly what they were (the fence is inert until S4 supplies one); a proof for another key, or an empty one, writes nothing.
{
 const file=blank();setupEmpty(file);
 await saveFingerprint(file,'lid-a',null);assert.equal(facts(file).f,1,'no proof, no change in behavior');
 const other=blank();setupEmpty(other);
 const built=await proofFor(other,'lid-a','lid-a');
 await assert.rejects(()=>saveFingerprint(other,'tmdb_7',built),casError,'a proof for another key');
 await assert.rejects(()=>saveFingerprint(other,'lid-a',{key:'lid-a',statements:[]}),casError,'a proof without a statement');
 await assert.rejects(()=>savePredictions(other,'tmdb_7',built),casError);
 assert.deepEqual(facts(other),{f:0,p:0,l:0});assert.equal(generation(other),generation(blank()),'nothing moved');
}

// 3. Negative: another authorized spelling gets a holder after the proof, the competing alias write of decision 8.
await moved('a pointer on the other spelling',setupEmpty,file=>sqlite(file,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_7','enrichment/films/tmdb_7/predictions.json','x',${q(AT)},'{}')`));
await moved('a fingerprint on the other spelling',setupEmpty,file=>sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,r2_key,content_sha256,features_json) VALUES ('tmdb_7','h',1,1,${q(AT)},'k','s','{}')`));
await moved('a lineage row on the other spelling',setupEmpty,file=>sqlite(file,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('tmdb_7',${q(AT)},'k','s','{}')`));

// 4. Positive: the key's claim, the Film's claim set, revision, redirects and retirements.
await moved('the key claim becomes conflicting',setupEmpty,file=>sqlite(file,"UPDATE film_external_id SET conflicting=1 WHERE scheme='letterboxd' AND value='lid-a'"));
await moved('the key claim is revoked',setupEmpty,file=>sqlite(file,"DELETE FROM film_external_id WHERE scheme='letterboxd' AND value='lid-a'"));
await moved('the Film gains a claim the proof never saw',setupEmpty,file=>sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb','9',1,0)"));
await moved('a rival claim on the key appears',setupEmpty,file=>{film(file,'film:rival',[['letterboxd','lid-z']]);sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:rival','letterboxd','lid-a',0,0)");});
await moved('the Film revision moves with no alias or fact change',setupEmpty,file=>sqlite(file,"UPDATE canonical_revision SET revision=2 WHERE kind='film' AND id='film:a'"));
await moved('the Film becomes a redirect source',setupEmpty,file=>{film(file,'film:b',[['letterboxd','lid-b']]);sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:a','film:b','2026-11-30T00:00:00.000Z')");});
await moved('the TMDB movie is retired',setupEmpty,file=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:a','retire','lida','7','1','{}',${CONFIRM},'owner_request','{}',${q(AT)})`),{key:'lid-a'});

// 5. Coverage: marker, link document, fact record and the claimed settlement.
await moved('the ratings marker generation moves',setupEmpty,file=>sqlite(file,'UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1'));
await moved('the ratings marker is held',setupEmpty,file=>sqlite(file,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1"));
await moved('a link appears for an absent seed',setupEmpty,file=>putDocument(file,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-new'}));
await moved('a fact record the proof read changes',setupFull,file=>putRecord(file,'fact-a',{letterboxd:'lid-a',tmdb:'7'},{redirectTo:'fact-z'}));
await moved('a fact record the proof read disappears',setupFull,file=>sqlite(file,"DELETE FROM ratings_document WHERE key='letterboxd/facts/films/fact-a.json'"));
await moved('a rival claim lands on the settled candidate',setupFull,file=>{film(file,'film:third',[['letterboxd','lid-z']]);sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:third','letterboxd','lid-b',0,0)");});
await moved('the settled owner becomes a redirect source',setupFull,file=>{film(file,'film:b',[['letterboxd','lid-b2']]);sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:other','film:b',"+q(AT)+")");});
const setupMovie=file=>{
 film(file,'film:a',[['letterboxd','lid-a']]);
 film(file,'film:other',[['letterboxd','lid-b'],['tmdb','8']]);
 putDocument(file,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','tmdb:8':'fact-a'});
 putRecord(file,'fact-a',{letterboxd:'lid-a'});
};
await moved('a settled candidate movie of another Film is retired',setupMovie,file=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r2','film:other','retire','lidb','8','2','{}',${CONFIRM},'owner_request','{}',${q(AT)})`));
{
 const file=blank();setupMovie(file);
 const item=await cover(file,'lid-a');
 assert.equal(item.read,'complete','a movie candidate settled on another Film is ordinary coverage');
 assert.ok(item.token.pairs.some(pair=>pair[0]==='tmdb'),'the candidate pair is a movie');
 assert.equal(buildPredictionCommitProof(item,'lid-a').ok,true);
}
await moved('the settled owner loses its Film row claim trust',setupFull,file=>sqlite(file,"UPDATE film_external_id SET trusted=0 WHERE film_id='film:other'"));

// 6. A unique holder is ordinary work on its own key; a competing holder on the other spelling, or a revoked holder row, is refused.
{
 const body={ok:true},holderSha=sha(body);
 const bodies=new Map([['enrichment/films/lid-a/predictions.json',JSON.stringify(body)]]);
 const setupHolder=file=>{setupEmpty(file);sqlite(file,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('lid-a','enrichment/films/lid-a/predictions.json',${q(holderSha)},${q(AT)},'{}')`);};
 const ok=blank();setupHolder(ok);
 const item=await cover(ok,'lid-a',bodies);
 assert.equal(item.write,'unique_holder');
 const built=buildPredictionCommitProof(item,'lid-a');assert.equal(built.ok,true);
 await saveFingerprint(ok,'lid-a',built);assert.equal(facts(ok).f,1,'ordinary work on the holder commits');
 assert.deepEqual(buildPredictionCommitProof(item,'tmdb_7'),{ok:false,reason:'key_not_holder',key:null,statements:[]},'a unique holder is not written under another key');
 await moved('a competing holder appears on the other spelling',setupHolder,file=>sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,r2_key,content_sha256,features_json) VALUES ('tmdb_7','h',1,1,${q(AT)},'k','s','{}')`),{via:['fingerprint'],bodies});
}

// 7. Typed refusals of the builder: nothing is returned that could be mistaken for a permit.
{
 const file=blank();setupEmpty(file);
 const item=await cover(file,'lid-a');
 const refused=(value,key,reason)=>assert.deepEqual(buildPredictionCommitProof(value,key),{ok:false,reason,key:null,statements:[]},reason);
 refused(null,'lid-a','not_qualified');
 refused({...item,write:'none'},'lid-a','not_qualified');
 refused({...item,commit:true},'lid-a','not_qualified');
 refused(item,'lid-zzz','key_not_authorized');
 refused(item,'tmdb_8','key_not_authorized');
 refused({...item,filmId:'film:other'},'lid-a','identity_unproven');
 refused({...item,token:{...item.token,identity:{...item.token.identity,facts:null}}},'lid-a','identity_unproven');
 refused({...item,token:{...item.token,identity:{...item.token.identity,owned:null}}},'lid-a','claim_unproven');
 refused({...item,token:{...item.token,identity:{...item.token.identity,revisions:[]}}},'lid-a','revision_unproven');
 refused({...item,token:{...item.token,linkEtag:null}},'lid-a','coverage_unproven');
 refused({...item,token:{...item.token,mode:'held'}},'lid-a','coverage_unproven');
 refused({...item,token:{...item.token,records:[{key:'',etag:null}]}},'lid-a','coverage_unproven');
 const withHolder=await cover(file,'lid-a');
 refused({...withHolder,token:{...withHolder.token,identity:{...withHolder.token.identity,facts:[{spelling:'lid-a',pointer:[{r2Key:'k'}],fingerprint:[],lineage:[]}]}}},'lid-a','holder_present');
 const settled=blank();setupFull(settled);
 const complete=await cover(settled,'lid-a');
 refused({...complete,token:{...complete.token,settlement:null}},'lid-a','coverage_unproven');
 assert.ok(complete.token.pairs.length>0,'the complete fixture reaches a candidate');
}

console.log('prediction-commit-fence: ok');
