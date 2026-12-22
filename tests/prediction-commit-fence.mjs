import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-712 S3. The commit fence over the delivered S2b/S2c proof, on the real migration chain. Synthetic fixtures only; nothing calls Cloudflare or production.
// A structured proof is built from a real readPredictionCoverage result and carried into the real proof-aware writer (PredictionD1.saveProven) with a real commit guard and lease row. Every movement
// between the proof and the commit must roll the whole batch back (prediction_domain_cas) and leave no fact row, no stage change and no generation change; unrelated writes must not.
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
import {LINKS_KEY,RECORD_PREFIX,buildPredictionCommitProof} from '../src/prediction-commit-fence.js';
import {FACT_KEY,LINKS_KEY as AGGREGATE_LINKS_KEY,RECORD_PREFIX as AGGREGATE_RECORD_PREFIX,candidatePair,settledElsewhere} from '../src/film-aggregate.js';
import * as PredictionD1 from '../src/prediction-d1.js';

// The writer carries its own copy of the two document keys and the fact-key grammar (it is bundled without imports); they must be the aggregate's.
assert.equal(LINKS_KEY,AGGREGATE_LINKS_KEY);assert.equal(RECORD_PREFIX,AGGREGATE_RECORD_PREFIX);
const writerSource=fs.readFileSync('src/prediction-d1.js','utf8');
assert.ok(writerSource.includes("const FENCE_LINKS_KEY='"+LINKS_KEY+"'")&&writerSource.includes("const FENCE_RECORD_PREFIX='"+RECORD_PREFIX+"'"),'the writer copies of the document keys equal the aggregate constants');
assert.ok(writerSource.includes('const FENCE_FACT_KEY='+FACT_KEY.toString()),'the writer copy of the fact-key grammar equals the aggregate constant');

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
const CONFIRM=q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}));
function putDocument(file,key,value){
 const text=JSON.stringify(value),etag=sha256(text);
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(etag)},${q(AT)});`);
}
const record=(factKey,links,extra={})=>({schemaVersion:1,factKey,links:{letterboxd:links.letterboxd??null,tmdb:links.tmdb??null},redirectTo:null,migrating:null,...extra});
const putRecord=(file,factKey,links,extra)=>putDocument(file,'letterboxd/facts/films/'+factKey+'.json',record(factKey,links,extra));
function film(file,id,claims,{revision=true}={}){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});`+(revision?`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`:'')
  +claims.map(([scheme,value,trusted=1])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},0);`).join(''));
}
const retire=(file,filmId,movie,tv,lid,request)=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES (${q(request)},${q(filmId)},'retire',${q(lid)},${q(movie)},${q(tv)},'{}',${CONFIRM},'owner_request','{}',${q(AT)})`);
const restore=(file,filmId,movie,tv,lid,request,seq)=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,supersedes_seq,payload_json,recorded_at) VALUES (${q(request)},${q(filmId)},'restore',${q(lid)},${q(movie)},${q(tv)},'{}',${CONFIRM},'owner_request',${seq},'{}',${q(AT)})`);
const sourceEnv=(file,bodies=new Map())=>({DB:d1Standin(file),BUCKET:{async get(key){const text=bodies.get(key);return text==null?null:{text:async()=>text};}}});
async function cover(file,id,bodies){
 const identity=await readPredictionIdentityObservations(sourceEnv(file,bodies),[id]);
 return (await readPredictionCoverage(sourceEnv(file,bodies),identity.results)).results[0];
}
async function proofFor(file,id,key,bodies){
 const item=await cover(file,id,bodies);
 const built=buildPredictionCommitProof(item,key);
 assert.equal(built.ok,true,'the proof builds: '+built.reason+' / '+item.readReason);
 return built.proof;
}
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const sha=value=>sha256(JSON.stringify(canonical(value)));

// ---- the write side: real proof-aware and legacy writes through the real writer, a real guard and a real lease row ----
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
const GUARD={runId:'run-1',epoch:5,token:'gate-1'};
const COMMIT_EXTRA=Symbol.for('iptv.prediction.commitExtra');
const leased=file=>{sqlite(file,`INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','lease-1',${Date.now()+3600000},${q(JSON.stringify({runId:'run-1',epoch:5,submitGate:{token:'gate-1'}}))})`);return file;};
const generation=file=>rows(file,'SELECT generation FROM prediction_domain_authority WHERE id=1')[0].generation;
const facts=file=>rows(file,'SELECT (SELECT COUNT(*) FROM prediction_fingerprint) AS f,(SELECT COUNT(*) FROM prediction_pointer) AS p,(SELECT COUNT(*) FROM prediction_lineage) AS l')[0];
const everything=file=>JSON.stringify([rows(file,'SELECT * FROM prediction_pointer ORDER BY film_id'),rows(file,'SELECT * FROM prediction_fingerprint ORDER BY film_id'),rows(file,'SELECT * FROM prediction_lineage ORDER BY film_id,replaced_at'),rows(file,'SELECT * FROM prediction_batch_stage ORDER BY film_id'),generation(file)]);
const keyOf=(key,kind)=>'enrichment/films/'+encodeURIComponent(key)+'/'+(kind==='fingerprint'?'fingerprint':'predictions')+'.json';
const stageRow=(file,id='lid-a')=>sqlite(file,`INSERT INTO prediction_batch_stage (film_id,position,item_digest,held_by_run_id,held_at,body_bytes,item_json) VALUES (${q(id)},0,'digest-01','run-1',${q(AT)},2,'{}')`);
const stageExtra=(id='lid-a')=>({filmId:id,statements:[['DELETE FROM prediction_batch_stage WHERE film_id=? AND item_digest=?',[id,'digest-01']]]});
const envFor=(file,{guard=GUARD,extra=null}={})=>({DB:d1Standin(file),BUCKET:bucket,...(guard?{[PredictionD1.COMMIT_GUARD]:guard}:{}),...(extra?{[COMMIT_EXTRA]:extra}:{})});
const proven=async(file,key,kind,proof,options)=>PredictionD1.saveProven(envFor(file,options),keyOf(key,kind),kind==='fingerprint'?await fingerprintFor(key):await predictionFor(key),proof);
const legacy=async(file,key,kind,options)=>PredictionD1.saveMutable(envFor(file,{guard:null,...options}),keyOf(key,kind),kind==='fingerprint'?await fingerprintFor(key):await predictionFor(key));
const code=expected=>error=>error?.code===expected;
const casError=code('prediction_domain_cas');
// The proof is built and then the world moves; the write must commit nothing, alter no stage row and leave the generation alone.
async function moved(label,setup,move,{key='lid-a',id='lid-a',kinds=['fingerprint','predictions'],bodies}={}){
 for(const kind of kinds){
  const file=blank();
  setup(file);leased(file);stageRow(file,key);
  const proof=await proofFor(file,id,key,bodies);
  move(file);
  const before=everything(file);
  await assert.rejects(()=>proven(file,key,kind,proof,{extra:stageExtra(key)}),casError,label+' ('+kind+'): the batch is refused by the fence');
  assert.equal(everything(file),before,label+' ('+kind+'): no fact row, stage row or generation changed');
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
const pointerRow=(film_id,r2='enrichment/films/'+film_id+'/predictions.json',hash='x')=>`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES (${q(film_id)},${q(r2)},${q(hash)},${q(AT)},'{}')`;
const fingerprintRow=film_id=>`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,r2_key,content_sha256,features_json) VALUES (${q(film_id)},'h',1,1,${q(AT)},'k','s','{}')`;
const lineageRow=(film_id,at=AT)=>`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES (${q(film_id)},${q(at)},'k','s','{}')`;

// 1. An unmoved proof lets both guarded writes through, on both qualified states (verified complete coverage with a settled candidate, and D6-A with every bound seed absent).
for(const [label,setup,basis] of [['complete',setupFull,'coverage_complete'],['d6a',setupEmpty,'d6a']]){
 for(const kind of ['fingerprint','predictions']){
  const file=blank();setup(file);leased(file);
  const item=await cover(file,'lid-a');
  assert.equal(item.basis,basis);assert.equal(item.write,'first_write');
  const built=buildPredictionCommitProof(item,'lid-a');
  assert.equal(built.ok,true);
  const before=generation(file);
  await proven(file,'lid-a',kind,built.proof);
  assert.equal(generation(file),before+1,label+' '+kind+': committed once');
  assert.equal(facts(file)[kind==='fingerprint'?'f':'p'],1);
 }
}

// 2. Fail closed. The proof-aware writer never falls back to the legacy write or to R2, and the legacy writer never reads a proof.
{
 const file=blank();setupEmpty(file);leased(file);
 const proof=await proofFor(file,'lid-a','lid-a');
 const before=everything(file);
 const invalid=code('prediction_domain_proof_invalid');
 for(const bad of [undefined,null,{},{ok:false,key:'lid-a',statements:[['SELECT 1',[]]]},{...proof,version:2},{...proof,key:'tmdb_7'},{...proof,survivor:'other'},{...proof,write:'maybe'},{...proof,authorized:[]},{...proof,authorized:['lid-zzz']},{...proof,facts:{pointer:[],fingerprint:[]}},{...proof,facts:{...proof.facts,pointer:[['lid-a','k','s','x'],['lid-a','k','s','x']]}},{...proof,facts:{...proof.facts,pointer:[['lid-q','k','s',null]]}},{...proof,films:{...proof.films,ids:[]}},{...proof,claims:{...proof.claims,rows:[]}},{...proof,claims:{...proof.claims,owned:'x'}},{...proof,decisions:{movies:[],rows:[[1,'retire','7']]}},{...proof,ratings:{...proof.ratings,generation:'4'}},{...proof,ratings:{...proof.ratings,linkEtag:''}},{...proof,ratings:{...proof.ratings,records:[['bad key!',null]]}},{...proof,ratings:{...proof.ratings,pairs:[['letterboxd','x']],settlement:null}}]){
  await assert.rejects(()=>proven(file,'lid-a','fingerprint',bad),invalid,'a missing, malformed or refused proof is refused: '+JSON.stringify(bad)?.slice(0,60));
 }
 await assert.rejects(()=>proven(file,'tmdb_7','fingerprint',proof),invalid,'a proof for another key');
 await assert.rejects(()=>PredictionD1.saveProven(envFor(file),'enrichment/prediction-queue.json',{},proof),invalid,'only a fingerprint or a prediction can be proven');
 await assert.rejects(async()=>PredictionD1.saveProven({DB:d1Standin(file),BUCKET:bucket},keyOf('lid-a','predictions'),await predictionFor('lid-a'),proof),code('prediction_domain_guard_required'),'an environment with no guard at all is refused');
 for(const guard of [null,{},{runId:'run-1',epoch:'5',token:'gate-1'},{runId:'run-1',epoch:5,token:''},{runId:'',epoch:5,token:'gate-1'}]){
  await assert.rejects(()=>proven(file,'lid-a','predictions',proof,{guard}),code('prediction_domain_guard_required'),'a missing or malformed guard is refused: '+JSON.stringify(guard));
 }
 assert.equal(everything(file),before,'nothing was written');
 // A guard that names no live lease commits nothing: reassigned gate, advanced epoch, another run, an expired lease and a missing lease.
 const lease=(runId,epoch,token)=>`UPDATE prediction_lease SET document_json=${q(JSON.stringify({runId,epoch,submitGate:{token}}))}`;
 for(const [label,edit] of [['gate reassigned',lease('run-1',5,'other')],['epoch advanced',lease('run-1',6,'gate-1')],['another run',lease('run-2',5,'gate-1')],['lease expired','UPDATE prediction_lease SET expires_at=1'],['lease removed','DELETE FROM prediction_lease']]){
  const target=blank();setupEmpty(target);leased(target);
  const p=await proofFor(target,'lid-a','lid-a');
  sqlite(target,edit);
  const was=everything(target);
  for(const kind of ['fingerprint','predictions'])await assert.rejects(()=>proven(target,'lid-a',kind,p),casError,label+' ('+kind+')');
  assert.equal(everything(target),was,label+': nothing was written');
 }
 // The marker's `writes` column is the import fence of the r2 mode (ADR 0162 decision 1): d1 with writes held is the normal state after activation and is neither required nor refused. The actual holds
 // of Film/Person and ratings still refuse, and a marker that is not d1 never falls back.
 const held=blank();setupEmpty(held);leased(held);const heldProof=await proofFor(held,'lid-a','lid-a');
 sqlite(held,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1");
 await assert.rejects(()=>proven(held,'lid-a','fingerprint',heldProof),casError,'Film/Person authority held');
 sqlite(held,"UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1");
 await proven(held,'lid-a','fingerprint',heldProof);assert.equal(facts(held).f,1,'open again, the same proof commits');
 const notD1=blank();setupEmpty(notD1);leased(notD1);const notD1Proof=await proofFor(notD1,'lid-a','lid-a');
 sqlite(notD1,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1");
 for(const kind of ['fingerprint','predictions'])await assert.rejects(()=>proven(notD1,'lid-a',kind,notD1Proof),code('prediction_domain_unavailable'),'a marker that is not d1 refuses and never falls back ('+kind+')');
 assert.deepEqual(facts(notD1),{f:0,p:0,l:0});
 // The legacy writer never reads a proof: a proof-shaped object beside it changes nothing.
 const old=blank();setupEmpty(old);
 await PredictionD1.saveMutable({...envFor(old,{guard:null}),[Symbol.for('iptv.prediction.commitProof')]:{key:'tmdb_7',statements:[['UPDATE prediction_domain_cas SET ok=0 WHERE id=1',[]]]}},keyOf('lid-a','fingerprint'),await fingerprintFor('lid-a'));
 assert.equal(facts(old).f,1,'legacy saveMutable is unchanged and ignores a proof');
}

// 2b. Production-shaped marker, ADR 0162 decision 1: mode d1 with writes held. The reader qualifies, both guarded saves commit, and every real guard still binds.
{
 const heldBlank=setup=>{const file=blank();setup(file);sqlite(file,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");return leased(file);};
 for(const [label,setup,basis] of [['D6-A',setupEmpty,'d6a'],['complete',setupFull,'coverage_complete']]){
  for(const kind of ['fingerprint','predictions']){
   const file=heldBlank(setup);
   const item=await cover(file,'lid-a');
   assert.equal(item.basis,basis,label+': the reader qualifies on d1/held');
   assert.equal(item.token.identity.writes,'held','the marker value is carried');
   const built=buildPredictionCommitProof(item,'lid-a');assert.equal(built.ok,true,built.reason);
   const g=generation(file);
   await proven(file,'lid-a',kind,built.proof);
   assert.equal(generation(file),g+1,label+' '+kind+' commits on d1/held');
  }
 }
 // A unique holder, with its staged row settled in the same batch, on d1/held.
 {
  const body={ok:true};
  const bodies=new Map([['enrichment/films/lid-a/predictions.json',JSON.stringify(body)]]);
  const file=heldBlank(f=>{setupEmpty(f);sqlite(f,pointerRow('lid-a','enrichment/films/lid-a/predictions.json',sha(body)));});
  stageRow(file);
  const proof=await proofFor(file,'lid-a','lid-a',bodies);
  await proven(file,'lid-a','predictions',proof,{extra:stageExtra()});
  assert.equal(rows(file,'SELECT COUNT(*) AS c FROM prediction_batch_stage')[0].c,0,'the staged row is settled on d1/held');
 }
 // A moved proof is still refused, a real competing save included.
 {
  const file=heldBlank(setupEmpty);
  const proof=await proofFor(file,'lid-a','lid-a');
  await legacy(file,'tmdb_7','fingerprint');
  const was=everything(file);
  for(const kind of ['fingerprint','predictions'])await assert.rejects(()=>proven(file,'lid-a',kind,proof),casError,'a competing write is seen on d1/held ('+kind+')');
  assert.equal(everything(file),was);
 }
 // The import fence is not the lease guard: a missing guard and a stale lease still refuse on d1/held.
 {
  const file=heldBlank(setupEmpty);
  const proof=await proofFor(file,'lid-a','lid-a');
  await assert.rejects(()=>proven(file,'lid-a','fingerprint',proof,{guard:null}),code('prediction_domain_guard_required'),'no guard');
  sqlite(file,`UPDATE prediction_lease SET document_json=${q(JSON.stringify({runId:'run-1',epoch:6,submitGate:{token:'gate-1'}}))}`);
  await assert.rejects(()=>proven(file,'lid-a','fingerprint',proof),casError,'an advanced epoch');
  assert.deepEqual(facts(file),{f:0,p:0,l:0});
 }
 // The actual holds still hold on d1/held: a ratings cutover hold defers the coverage; a Film/Person cutover hold refuses the write.
 {
  const file=heldBlank(setupEmpty);
  sqlite(file,"UPDATE ratings_domain_authority SET cutover='held',generation=generation+1 WHERE id=1");
  const item=await cover(file,'lid-a');
  assert.equal(item.readReason,'ratings_held');
  assert.equal(buildPredictionCommitProof(item,'lid-a').ok,false);
 }
 // A marker that is not d1 defers the reader and refuses the writer, held or open.
 {
  const file=heldBlank(setupEmpty);
  sqlite(file,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1");
  const item=await cover(file,'lid-a');
  assert.equal(item.read,'defer');assert.equal(item.write,'none');
  assert.equal(buildPredictionCommitProof(item,'lid-a').ok,false);
 }
}

// 3. Same-key and other-key facts after the proof (decision 8's negative and holder predicates), with REAL competing writes that advance the generation (T0 proof, T1 competing commit, T2 authority read, T3 commit).
{
 const file=blank();setupEmpty(file);leased(file);
 const proof=await proofFor(file,'lid-a','lid-a');
 await legacy(file,'tmdb_7','fingerprint');
 assert.equal(facts(file).f,1,'the competing alias write committed');
 const was=everything(file);
 await assert.rejects(()=>proven(file,'lid-a','fingerprint',proof),casError,'T0 to T3: the competing alias write is seen although the authority is read after it');
 await assert.rejects(()=>proven(file,'lid-a','predictions',proof),casError);
 assert.equal(everything(file),was);
 // The same real competing save on the SELECTED key.
 const same=blank();setupEmpty(same);leased(same);
 const sameProof=await proofFor(same,'lid-a','lid-a');
 await legacy(same,'lid-a','fingerprint');
 const sameWas=everything(same);
 await assert.rejects(()=>proven(same,'lid-a','fingerprint',sameProof),casError,'a competing fingerprint on the selected key');
 await assert.rejects(()=>proven(same,'lid-a','predictions',sameProof),casError,'a first write over a holder that appeared');
 assert.equal(everything(same),sameWas);
 // An unrelated Film's write advances the generation and does not refuse this one.
 const unrelated=blank();setupEmpty(unrelated);film(unrelated,'film:z',[['letterboxd','lid-z']]);leased(unrelated);
 const unrelatedProof=await proofFor(unrelated,'lid-a','lid-a');
 const g=generation(unrelated);
 await legacy(unrelated,'lid-z','fingerprint');
 assert.equal(generation(unrelated),g+1);
 await proven(unrelated,'lid-a','fingerprint',unrelatedProof);
 assert.equal(facts(unrelated).f,2,'an unrelated generation advance does not refuse the write');
 // A first fingerprint, then the prediction under the old proof: refused, the stale proof is not reused; a fresh proof of the now-unique holder passes.
 const chain=blank();setupEmpty(chain);leased(chain);stageRow(chain);
 const first=await proofFor(chain,'lid-a','lid-a');
 await proven(chain,'lid-a','fingerprint',first,{extra:stageExtra()});
 assert.equal(rows(chain,'SELECT COUNT(*) AS c FROM prediction_batch_stage')[0].c,1,'a fingerprint save never settles the stage');
 const afterFirst=everything(chain);
 await assert.rejects(()=>proven(chain,'lid-a','predictions',first,{extra:stageExtra()}),casError,'the first proof is stale once the fingerprint is stored');
 assert.equal(everything(chain),afterFirst,'the refused prediction leaves the fingerprint, the lineage and the stage row exactly as they were');
 const holder=await cover(chain,'lid-a',new Map());
 assert.notEqual(holder.write,'first_write','the Film now has a holder');
}

// 4. A unique holder: ordinary work on its own key, with its exact rows bound.
{
 const body={ok:true},holderSha=sha(body);
 const bodies=new Map([['enrichment/films/lid-a/predictions.json',JSON.stringify(body)]]);
 const setupHolder=file=>{setupEmpty(file);sqlite(file,pointerRow('lid-a','enrichment/films/lid-a/predictions.json',holderSha));};
 const ok=blank();setupHolder(ok);leased(ok);stageRow(ok);
 const item=await cover(ok,'lid-a',bodies);
 assert.equal(item.write,'unique_holder');
 const built=buildPredictionCommitProof(item,'lid-a');assert.equal(built.ok,true);
 assert.deepEqual(buildPredictionCommitProof(item,'tmdb_7'),{ok:false,reason:'key_not_holder',key:null,proof:null},'a unique holder is not written under another key');
 await proven(ok,'lid-a','predictions',built.proof,{extra:stageExtra()});
 assert.equal(rows(ok,'SELECT COUNT(*) AS c FROM prediction_batch_stage')[0].c,0,'a proven prediction settles its staged row in the same batch');
 const opts={bodies,kinds:['fingerprint','predictions']};
 await moved('a competing holder appears on the other spelling',setupHolder,file=>sqlite(file,fingerprintRow('tmdb_7')),opts);
 await moved('the holder pointer is replaced',setupHolder,file=>sqlite(file,"UPDATE prediction_pointer SET r2_key='enrichment/films/lid-a/predictions/other.json',content_sha256='y' WHERE film_id='lid-a'"),opts);
 await moved('the holder pointer is removed',setupHolder,file=>sqlite(file,"DELETE FROM prediction_pointer WHERE film_id='lid-a'"),opts);
 await moved('the holder pointer is restamped',setupHolder,file=>sqlite(file,"UPDATE prediction_pointer SET updated_at='2026-12-01T00:00:00.000Z' WHERE film_id='lid-a'"),opts);
 await moved('a fingerprint appears beside the holder pointer',setupHolder,file=>sqlite(file,fingerprintRow('lid-a')),opts);
 await moved('a lineage row appears beside the holder pointer',setupHolder,file=>sqlite(file,lineageRow('lid-a')),opts);
 // fingerprint-only and lineage-only holders
 for(const [label,insert,extraBodies] of [['fingerprint-only',fingerprintRow('lid-a'),new Map()],['lineage-only',lineageRow('lid-a'),new Map()]]){
  const setup=file=>{setupEmpty(file);sqlite(file,insert);};
  const file=blank();setup(file);leased(file);
  const holder=await cover(file,'lid-a',extraBodies);
  assert.equal(holder.write,'unique_holder',label);
  await moved(label+' holder is revoked',setup,f=>sqlite(f,"DELETE FROM prediction_fingerprint WHERE film_id='lid-a';DELETE FROM prediction_lineage WHERE film_id='lid-a'"),{bodies:extraBodies});
  await moved(label+' holder gains a second class',setup,f=>sqlite(f,pointerRow('lid-a')),{bodies:extraBodies});
 }
 // A two-row history is bound row by row: one more history row moves the proof.
 const history=file=>{setupEmpty(file);sqlite(file,lineageRow('lid-a','2026-11-01T00:00:00.000Z')+';'+lineageRow('lid-a','2026-11-02T00:00:00.000Z'));};
 await moved('a history row is added',history,f=>sqlite(f,lineageRow('lid-a','2026-11-03T00:00:00.000Z')));
}

// 5. Identity: the key's claim, the Film's claim set, revision (absent is the implicit 0), redirects, TV claims and the retire/restore ledger.
await moved('a pointer on the other spelling',setupEmpty,file=>sqlite(file,pointerRow('tmdb_7')));
await moved('a fingerprint on the other spelling',setupEmpty,file=>sqlite(file,fingerprintRow('tmdb_7')));
await moved('a lineage row on the other spelling',setupEmpty,file=>sqlite(file,lineageRow('tmdb_7')));
await moved('a pointer on the selected key',setupEmpty,file=>sqlite(file,pointerRow('lid-a')));
await moved('the key claim becomes conflicting',setupEmpty,file=>sqlite(file,"UPDATE film_external_id SET conflicting=1 WHERE scheme='letterboxd' AND value='lid-a'"));
await moved('the key claim is revoked',setupEmpty,file=>sqlite(file,"DELETE FROM film_external_id WHERE scheme='letterboxd' AND value='lid-a'"));
await moved('the Film gains a claim the proof never saw',setupEmpty,file=>sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb','9',1,0)"));
await moved('the Film gains a TV claim',setupEmpty,file=>sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb_tv','5',1,0)"));
await moved('a rival claim on the key appears',setupEmpty,file=>{film(file,'film:rival',[['letterboxd','lid-z']]);sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:rival','letterboxd','lid-a',0,0)");});
await moved('the Film revision moves with no alias or fact change',setupEmpty,file=>sqlite(file,"UPDATE canonical_revision SET revision=2 WHERE kind='film' AND id='film:a'"));
// Foreign keys keep a Film row while a claim names it; a corrupted store (foreign keys off) that loses the row is still refused.
await moved('the Film row vanishes from a corrupted store',setupEmpty,file=>sqlite(file,"PRAGMA foreign_keys=OFF;DELETE FROM film WHERE id='film:a'"));
await moved('the Film becomes a redirect source',setupEmpty,file=>{film(file,'film:b',[['letterboxd','lid-b']]);sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:a','film:b','"+AT+"')");});
// A Film with no revision row is at the implicit revision 0: it is a legitimate Film, and the row appearing later moves the proof.
{
 const setup=file=>{film(file,'film:a',[['letterboxd','lid-a'],['tmdb','7']],{revision:false});putDocument(file,'letterboxd/facts/links.json',{});};
 const file=blank();setup(file);leased(file);
 const built=await proofFor(file,'lid-a','lid-a');
 assert.deepEqual(built.films.revisions,[],'an unversioned Film binds the absence of a revision');
 await proven(file,'lid-a','fingerprint',built);assert.equal(facts(file).f,1,'an unversioned Film commits');
 await moved('a first revision row appears',setup,f=>sqlite(f,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:a',1,'"+AT+"')"));
}
// A TV claim is bound and never a work key.
{
 const setup=file=>{film(file,'film:a',[['letterboxd','lid-a'],['tmdb','7'],['tmdb_tv','5']]);putDocument(file,'letterboxd/facts/links.json',{});};
 const file=blank();setup(file);leased(file);
 const built=await proofFor(file,'lid-a','lid-a');
 assert.ok(built.claims.owned.some(row=>row[0]==='tmdb_tv'),'the TV claim is bound');
 assert.deepEqual(built.authorized,['lid-a','tmdb_7'],'a TV claim is not an authorized spelling');
 await moved('the TV claim is untrusted',setup,f=>sqlite(f,"UPDATE film_external_id SET trusted=0 WHERE scheme='tmdb_tv'"));
 await moved('the TV claim is removed',setup,f=>sqlite(f,"DELETE FROM film_external_id WHERE scheme='tmdb_tv'"));
}
// Retired and restored movies. S2b removes a retired movie from the authorized set, so the ledger of the EXCLUDED movie must be bound too.
{
 const setup=file=>{setupEmpty(file);retire(file,'film:a','7','1','lida','r0');};
 const file=blank();setup(file);leased(file);
 const built=await proofFor(file,'lid-a','lid-a');
 assert.deepEqual(built.authorized,['lid-a'],'the retired movie is out of the authorized set');
 assert.ok(built.decisions.movies.includes('7')&&built.decisions.rows.length===1,'the ledger of the excluded movie is bound');
 const seq=rows(file,'SELECT seq FROM tmdb_retirement_decision')[0].seq;
 await moved('a retired alias is restored',setup,f=>restore(f,'film:a','7','1','lida','r1',seq));
 const live=file=>{setupEmpty(file);};
 await moved('an authorized alias is retired',live,f=>retire(f,'film:a','7','1','lida','r3'));
 // Restored to authorized with a holder on the restored spelling: the Film is deferred by S2b, never proven.
 const both=blank();setupEmpty(both);retire(both,'film:a','7','1','lida','r4');
 restore(both,'film:a','7','1','lida','r5',rows(both,'SELECT seq FROM tmdb_retirement_decision')[0].seq);
 sqlite(both,pointerRow('tmdb_7'));
 const restored=await cover(both,'lid-a',new Map([['enrichment/films/tmdb_7/predictions.json','x']]));
 assert.notEqual(restored.write,'first_write','a restored alias with a holder is not a first write');
}
// A request through an old Film that redirects to the survivor: the request claim, the redirect chain and its revisions are bound.
{
 const setup=file=>{
  film(file,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);film(file,'film:old',[['letterboxd','lid-old']]);
  sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:a','"+AT+"')");
  putDocument(file,'letterboxd/facts/links.json',{});
 };
 const file=blank();setup(file);leased(file);
 const item=await cover(file,'lid-old');
 const built=buildPredictionCommitProof(item,'lid-a');
 assert.equal(built.ok,true,built.reason+' '+item.readReason);
 assert.ok(built.proof.films.ids.includes('film:old')&&built.proof.films.redirects.length===1,'the redirect chain is bound');
 await moved('the redirect is repointed',setup,f=>{film(f,'film:b',[['letterboxd','lid-b']]);sqlite(f,"UPDATE film_redirect SET to_film_id='film:b' WHERE from_id='film:old'");},{id:'lid-old'});
 await moved('the redirect is removed',setup,f=>sqlite(f,"DELETE FROM film_redirect WHERE from_id='film:old'"),{id:'lid-old'});
 await moved('the old Film revision moves',setup,f=>sqlite(f,"UPDATE canonical_revision SET revision=3 WHERE id='film:old'"),{id:'lid-old'});
}

// 6. Coverage: marker, link document, fact record and the claimed settlement.
await moved('the ratings marker generation moves',setupEmpty,file=>sqlite(file,'UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1'));
await moved('the ratings marker is held',setupEmpty,file=>sqlite(file,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1"));
await moved('a link appears for an absent seed',setupEmpty,file=>putDocument(file,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-new'}));
await moved('a fact record the proof read changes',setupFull,file=>putRecord(file,'fact-a',{letterboxd:'lid-a',tmdb:'7'},{redirectTo:'fact-z'}));
await moved('a fact record the proof read disappears',setupFull,file=>sqlite(file,"DELETE FROM ratings_document WHERE key='letterboxd/facts/films/fact-a.json'"));
await moved('a rival claim lands on the settled candidate',setupFull,file=>{film(file,'film:third',[['letterboxd','lid-z']]);sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:third','letterboxd','lid-b',0,0)");});
await moved('the settled owner becomes a redirect source',setupFull,file=>{film(file,'film:b',[['letterboxd','lid-b2']]);sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:other','film:b','"+AT+"')");});
await moved('the settled owner loses its trust',setupFull,file=>sqlite(file,"UPDATE film_external_id SET trusted=0 WHERE film_id='film:other'"));
const setupMovie=file=>{
 film(file,'film:a',[['letterboxd','lid-a']]);
 film(file,'film:other',[['letterboxd','lid-b'],['tmdb','8']]);
 putDocument(file,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','tmdb:8':'fact-a'});
 putRecord(file,'fact-a',{letterboxd:'lid-a'});
};
await moved('a settled candidate movie of another Film is retired',setupMovie,file=>retire(file,'film:other','8','2','lidb','r9'));
{
 const file=blank();setupMovie(file);
 const item=await cover(file,'lid-a');
 assert.equal(item.read,'complete','a movie candidate settled on another Film is ordinary coverage');
 assert.ok(item.token.pairs.some(pair=>pair[0]==='tmdb'),'the candidate pair is a movie');
 assert.equal(buildPredictionCommitProof(item,'lid-a').ok,true);
}

// 7. The builder refuses a partial, altered or incomplete token with a typed reason and no proof. A missing list is never an empty one.
{
 const file=blank();setupFull(file);
 const item=await cover(file,'lid-a');
 const d6=blank();setupEmpty(d6);
 const bare=await cover(d6,'lid-a');
 const clone=value=>JSON.parse(JSON.stringify(value));
 const edit=(base,change)=>{const copy=clone(base);change(copy);return copy;};
 const refused=(value,key,reason,label)=>assert.deepEqual(buildPredictionCommitProof(value,key),{ok:false,reason,key:null,proof:null},label||reason);
 refused(null,'lid-a','not_qualified');
 refused({...item,write:'none'},'lid-a','not_qualified','no write');
 refused({...item,commit:true},'lid-a','not_qualified','a commit flag');
 refused({...item,basis:'d6a'},'lid-a','not_qualified','a basis that does not match the read');
 refused({...item,readReason:'seeds_absent'},'lid-a','not_qualified','a reason on a complete read');
 refused({...bare,basis:'coverage_complete'},'lid-a','not_qualified','a D6-A read relabelled complete');
 refused(item,'lid-zzz','key_not_authorized');refused(item,'tmdb_8','key_not_authorized');
 refused({...item,filmId:'film:other'},'lid-a','identity_unproven','survivor mismatch');
 refused({...item,queueId:'bad key'},'lid-a','identity_unproven','a request that is no spelling');
 for(const field of ['claims','owned','revisions','redirects','retirements','films','facts','authorized'])refused(edit(item,c=>{delete c.token.identity[field];}),'lid-a','identity_unproven','missing '+field+' is not empty');
 refused(edit(item,c=>{c.token.identity.owned=[];}),'lid-a','identity_unproven','the authorized set no longer follows from the claim rows');
 refused(edit(item,c=>{c.token.identity.owned=c.token.identity.owned.filter(row=>row.value!=='7');}),'lid-a','identity_unproven','an owned claim missing');
 refused(edit(item,c=>{c.token.identity.facts=c.token.identity.facts.slice(1);}),'lid-a','identity_unproven','a spelling without a fact bag');
 refused(edit(item,c=>{delete c.token.identity.facts[0].lineage;}),'lid-a','identity_unproven','a bag without a class');
 refused(edit(item,c=>{c.token.identity.facts[0].pointer=[{r2Key:'k',contentSha256:'s',stamp:null,attrs:[],bodyVerified:true}];}),'lid-a','holder_present','a first write over a holder row');
 refused(edit(item,c=>{c.token.identity.revisions=[{film:'film:a',revision:'1'}];}),'lid-a','revision_unproven','a revision that is no integer');
 refused(edit(item,c=>{c.token.identity.films=['film:other'];}),'lid-a','identity_unproven','the Film is not present');
 refused(edit(item,c=>{c.token.identity.retirements=[{seq:1,kind:'retire',movie:'7',supersedes:null}];}),'lid-a','identity_unproven','a ledger the authorized set disagrees with');
 for(const field of ['seedPresent','seedAbsent','seedRoots','records','candidates','pairs'])refused(edit(item,c=>{delete c.token[field];}),'lid-a','coverage_unproven','missing '+field);
 refused(edit(item,c=>{c.token.seedPresent=c.token.seedPresent.slice(1);}),'lid-a','coverage_unproven','a seed that is neither present nor absent');
 refused(edit(item,c=>{c.token.seedAbsent=['tmdb:7'];}),'lid-a','coverage_unproven','a complete read with an absent seed');
 refused(edit(bare,c=>{c.token.seedPresent=['letterboxd:lid-a'];c.token.seedAbsent=['tmdb:7'];c.token.seedRoots={'letterboxd:lid-a':'fact-a'};}),'lid-a','coverage_unproven','a D6-A read with a present seed');
 refused(edit(item,c=>{c.token.seedRoots={};}),'lid-a','coverage_unproven','seeds without roots');
 refused(edit(item,c=>{c.token.records=[];}),'lid-a','coverage_unproven','roots without their records');
 refused(edit(item,c=>{c.token.records[0].etag=null;}),'lid-a','coverage_unproven','a root record that is absent');
 refused(edit(item,c=>{c.token.records.push({key:'fact-a',etag:'x'});}),'lid-a','coverage_unproven','a duplicated record');
 refused(edit(item,c=>{c.token.pairs=[];}),'lid-a','coverage_unproven','candidates without their pairs');
 refused(edit(item,c=>{c.token.candidates=[];}),'lid-a','coverage_unproven','pairs without their candidates');
 refused(edit(item,c=>{c.token.settlement=null;}),'lid-a','coverage_unproven','pairs without a settlement');
 refused(edit(item,c=>{c.token.settlement.claims[0].trusted=false;}),'lid-a','coverage_unproven','a candidate that is no longer settled elsewhere');
 refused(edit(item,c=>{c.token.settlement.claims=[];}),'lid-a','coverage_unproven','a settlement without its claim rows');
 refused(edit(item,c=>{c.token.cutover='held';}),'lid-a','coverage_unproven','a held ratings marker');
 refused(edit(item,c=>{c.token.mode='r2';}),'lid-a','coverage_unproven','another mode');
 refused(edit(item,c=>{c.token.generation='4';}),'lid-a','coverage_unproven','a marker generation that is no integer');
 refused(edit(item,c=>{c.token.linkEtag='';}),'lid-a','coverage_unproven','no link etag');
 // The proof of an unmodified result is complete and carries no SQL.
 const built=buildPredictionCommitProof(item,'lid-a');
 assert.equal(built.ok,true);
 assert.deepEqual(Object.keys(built.proof).sort(),['authorized','claims','decisions','facts','films','key','ratings','request','state','survivor','version','write']);
 assert.ok(!JSON.stringify(built.proof).includes('SELECT')&&!JSON.stringify(built.proof).includes('UPDATE'),'a proof carries facts, never SQL');
}

// 8. The writer refuses PARTIAL evidence, not only malformed rows: every relation it depends on is re-derived from the evidence in the proof.
{
 const clone=value=>JSON.parse(JSON.stringify(value));
 const invalid=code('prediction_domain_proof_invalid');
 // 8.1 The reproduction of the review: only `authorized` is shortened, everything else is the real proof, and a real competing save lands under the dropped spelling.
 for(const kind of ['fingerprint','predictions']){
  const file=blank();setupEmpty(file);leased(file);
  const proof=await proofFor(file,'lid-a','lid-a');
  await legacy(file,'tmdb_7','fingerprint');
  const was=everything(file);
  await assert.rejects(()=>proven(file,'lid-a',kind,{...clone(proof),authorized:['lid-a']}),invalid,kind+': a shortened authorized list is refused although every row type is valid');
  await assert.rejects(()=>proven(file,'lid-a',kind,proof),casError,kind+': the real proof sees the competing write');
  assert.equal(everything(file),was,kind+': neither save committed');
 }
 // 8.2 Each piece of coverage evidence, dropped or altered on a real complete proof, is refused by the writer.
 const full=blank();setupFull(full);leased(full);
 const real=await proofFor(full,'lid-a','lid-a');
 const hopFile=blank();
 {film(hopFile,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);film(hopFile,'film:other',[['letterboxd','lid-b']]);
  putDocument(hopFile,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','tmdb:7':'fact-a','letterboxd:lid-b':'fact-b'});
  putRecord(hopFile,'fact-a',{letterboxd:'lid-a',tmdb:'7'},{redirectTo:'fact-b'});putRecord(hopFile,'fact-b',{letterboxd:'lid-b'});leased(hopFile);}
 const hop=await proofFor(hopFile,'lid-a','lid-a');
 assert.equal(hop.ratings.records.length,2,'a hop record is part of the evidence');
 const mutants=[
  ['no candidates',proof=>{proof.ratings.candidates=[];}],
  ['no pairs',proof=>{proof.ratings.pairs=[];}],
  ['no candidates and no pairs and no settlement',proof=>{proof.ratings.candidates=[];proof.ratings.pairs=[];proof.ratings.settlement=null;}],
  ['no settlement',proof=>{proof.ratings.settlement=null;}],
  ['settlement without its claim rows',proof=>{proof.ratings.settlement.claims=[];}],
  ['a candidate that is not settled elsewhere',proof=>{proof.ratings.settlement.claims[0][3]=0;}],
  ['no records',proof=>{proof.ratings.records=[];}],
  ['no seeds',proof=>{proof.ratings.seeds={present:[],absent:[],roots:[]};}],
  ['no roots',proof=>{proof.ratings.seeds.roots=[];}],
  ['a seed dropped from both lists and from the roots (a partial seed set)',proof=>{proof.ratings.seeds.present=proof.ratings.seeds.present.filter(seed=>seed!=='tmdb:7');proof.ratings.seeds.roots=proof.ratings.seeds.roots.filter(row=>row[0]!=='tmdb:7');}],
  ['a seed moved from present to absent',proof=>{proof.ratings.seeds.absent=[proof.ratings.seeds.present.pop()];proof.ratings.seeds.roots.pop();}],
  ['a basis that does not match the seeds',proof=>{proof.ratings.basis='d6a';}],
  ['aliases dropped from a record',proof=>{proof.ratings.records[0][3]=[];}],
  ['an unrelated record added',proof=>{proof.ratings.records.push(['fact-z',sha256('z'),null,[]]);}],
  ['a link etag that is no text',proof=>{proof.ratings.linkEtag=null;}],
  ['no request',proof=>{delete proof.request;}],
  ['a request whose owner does not reach the survivor',proof=>{proof.request='lid-b';}],
  ['no profile generation',proof=>{proof.state={};}],
  ['an owned claim dropped',proof=>{proof.claims.owned=proof.claims.owned.slice(1);}],
  ['an owned claim made untrusted',proof=>{proof.claims.owned[0][2]=0;}],
  ['a claimed movie missing from the ledger list',proof=>{proof.decisions.movies=[];}],
  ['a pair of the Film missing from the compared pairs',proof=>{proof.claims.pairs=proof.claims.pairs.slice(1);}],
 ];
 for(const [label,change] of mutants){
  const proof=clone(real);change(proof);
  for(const kind of ['fingerprint','predictions'])await assert.rejects(()=>proven(full,'lid-a',kind,proof),invalid,label+' ('+kind+')');
 }
 {
  // The hop record is part of the closure: dropped, or its edge cut, the proof is refused.
  for(const [label,change] of [['a hop record dropped',proof=>{proof.ratings.records=proof.ratings.records.filter(row=>row[0]!=='fact-b');}],['a hop edge cut',proof=>{proof.ratings.records.find(row=>row[0]==='fact-a')[2]=null;}]]){
   const proof=clone(hop);change(proof);
   await assert.rejects(()=>proven(hopFile,'lid-a','fingerprint',proof),invalid,label);
  }
  await proven(hopFile,'lid-a','fingerprint',hop);assert.equal(facts(hopFile).f,1,'the real hop proof commits');
 }


 // Two settled candidates: truncating the pairs and their settlement together, with the candidates left intact, must be refused (the pairs are re-derived from the candidates).
 {
  const twoFile=blank();film(twoFile,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);film(twoFile,'film:other',[['letterboxd','lid-b']]);film(twoFile,'film:third',[['letterboxd','lid-c']]);
  putDocument(twoFile,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','tmdb:7':'fact-a','letterboxd:lid-b':'fact-a','letterboxd:lid-c':'fact-a'});putRecord(twoFile,'fact-a',{letterboxd:'lid-a',tmdb:'7'});leased(twoFile);
  const twoProof=await proofFor(twoFile,'lid-a','lid-a');
  assert.equal(twoProof.ratings.pairs.length,2,'two candidates, two pairs');
  for(const [label,change] of [['one pair and its settlement row dropped together',proof=>{proof.ratings.pairs=proof.ratings.pairs.slice(1);proof.ratings.settlement.claims=proof.ratings.settlement.claims.slice(1);}],['one pair dropped, settlement kept',proof=>{proof.ratings.pairs=proof.ratings.pairs.slice(1);}],['one candidate, its pair and its settlement dropped together',proof=>{proof.ratings.candidates=proof.ratings.candidates.slice(1);proof.ratings.pairs=proof.ratings.pairs.slice(1);proof.ratings.settlement.claims=proof.ratings.settlement.claims.slice(1);}]]){
   const proof=clone(twoProof);change(proof);
   for(const kind of ['fingerprint','predictions'])await assert.rejects(()=>proven(twoFile,'lid-a',kind,proof),invalid,label+' ('+kind+')');
  }
  await proven(twoFile,'lid-a','fingerprint',twoProof);assert.equal(facts(twoFile).f,1,'the full two-candidate proof commits');
 }
 // A request through an old Film: the Films and redirects of the chain are part of the evidence, and dropping any of them is refused.
 {
  const oldFile=blank();film(oldFile,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);film(oldFile,'film:old',[['letterboxd','lid-old']]);
  sqlite(oldFile,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:a','"+AT+"')");putDocument(oldFile,'letterboxd/facts/links.json',{});leased(oldFile);
  const chainProof=await proofFor(oldFile,'lid-old','lid-a');
  assert.equal(chainProof.request,'lid-old');
  for(const [label,change] of [['the old Film missing from the compared Films',proof=>{proof.films.ids=proof.films.ids.filter(id=>id!=='film:old');proof.films.present=proof.films.present.filter(id=>id!=='film:old');proof.films.revisions=proof.films.revisions.filter(row=>row[0]!=='film:old');proof.films.redirects=[];}],['the redirect row dropped',proof=>{proof.films.redirects=[];}],['the request claim rows dropped',proof=>{proof.claims.rows=proof.claims.rows.filter(row=>row[0]!=='film:old');}],['the request pair dropped',proof=>{proof.claims.pairs=proof.claims.pairs.filter(pair=>pair[1]!=='lid-old');proof.claims.rows=proof.claims.rows.filter(row=>row[0]!=='film:old');}]]){
   const proof=clone(chainProof);change(proof);
   await assert.rejects(()=>proven(oldFile,'lid-a','fingerprint',proof),invalid,label);
  }
  await proven(oldFile,'lid-a','fingerprint',chainProof);assert.equal(facts(oldFile).f,1,'the real chain proof commits');
 }
 // 8.3 The builder refuses the same truncations on the token (the shared construction path), the coordinated one included.
 const item=await cover(full,'lid-a');
 const hopItem=await cover(blankHop(),'lid-a');
 function blankHop(){const f=blank();film(f,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);film(f,'film:other',[['letterboxd','lid-b']]);putDocument(f,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','tmdb:7':'fact-a','letterboxd:lid-b':'fact-b'});putRecord(f,'fact-a',{letterboxd:'lid-a',tmdb:'7'},{redirectTo:'fact-b'});putRecord(f,'fact-b',{letterboxd:'lid-b'});return f;}
 const refused=(value,key,reason,label)=>assert.deepEqual(buildPredictionCommitProof(value,key),{ok:false,reason,key:null,proof:null},label||reason);
 const edit=(base,change)=>{const copy=clone(base);change(copy);return copy;};
 refused(edit(item,c=>{c.token.candidates=[];c.token.pairs=[];c.token.settlement=null;}),'lid-a','coverage_unproven','candidates, pairs and settlement truncated together');
 refused(edit(hopItem,c=>{c.token.records=c.token.records.filter(record=>record.key!=='fact-b');}),'lid-a','coverage_unproven','a non-root hop record removed');
 refused(edit(hopItem,c=>{c.token.records.find(record=>record.key==='fact-a').hop=null;}),'lid-a','coverage_unproven','a hop edge cut');
 refused(edit(item,c=>{for(const record of c.token.records)record.aliases=[];}),'lid-a','coverage_unproven','the alias witnesses dropped');
 refused(edit(item,c=>{delete c.token.records[0].aliases;}),'lid-a','coverage_unproven','a record without witnesses');
 refused(edit(item,c=>{c.token.identity.profileGeneration=null;}),'lid-a','identity_unproven','no profile generation');
 assert.equal(buildPredictionCommitProof(hopItem,'lid-a').ok,true,'the unmodified hop result builds');
}

// 9. Wrong or unverified holder evidence.
{
 const body={ok:true},holderSha=sha(body);
 const bodies=new Map([['enrichment/films/lid-a/predictions.json',JSON.stringify(body)]]);
 const file=blank();setupEmpty(file);sqlite(file,pointerRow('lid-a','enrichment/films/lid-a/predictions.json',holderSha));leased(file);
 const item=await cover(file,'lid-a',bodies);
 const copy=value=>JSON.parse(JSON.stringify(value));
 const unverified=copy(item);unverified.token.identity.facts.find(bag=>bag.spelling==='lid-a').pointer[0].bodyVerified=false;
 assert.deepEqual(buildPredictionCommitProof(unverified,'lid-a'),{ok:false,reason:'holder_unverified',key:null,proof:null},'a pointer whose body was not verified is not holder evidence');
 const built=buildPredictionCommitProof(item,'lid-a');assert.equal(built.ok,true);
 const bad=copy(built.proof);bad.facts.pointer[0][4]=0;
 await assert.rejects(()=>proven(file,'lid-a','predictions',bad),code('prediction_domain_proof_invalid'),'the writer refuses a pointer that is not marked verified');
 const wrong=copy(built.proof);wrong.facts.pointer[0][0]='tmdb_7';
 await assert.rejects(()=>proven(file,'lid-a','predictions',wrong),code('prediction_domain_proof_invalid'),'a holder on another spelling than the selected key');
 const none=copy(built.proof);none.facts.pointer=[];
 await assert.rejects(()=>proven(file,'lid-a','predictions',none),code('prediction_domain_proof_invalid'),'a unique-holder proof without its holder');
 const first=copy(built.proof);first.write='first_write';
 await assert.rejects(()=>proven(file,'lid-a','predictions',first),code('prediction_domain_proof_invalid'),'a first-write claim over a holder');
}

// 10. Version attributes, not only body identity and stamp: the same body invalidated, re-versioned or re-profiled after the proof refuses the write.
{
 const body={ok:true},holderSha=sha(body);
 const bodies=new Map([['enrichment/films/lid-a/predictions.json',JSON.stringify(body)]]);
 const withPointer=file=>{setupEmpty(file);sqlite(file,`INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('lid-a',1,'ph','print-1',1,1,4,'enrichment/films/lid-a/predictions.json',${q(holderSha)},${q(AT)},'{}')`);};
 const withFingerprint=file=>{setupEmpty(file);sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES ('lid-a','print-1',1,1,${q(AT)},NULL,'k','s','{"produced":"generated"}')`);};
 const withLineage=file=>{setupEmpty(file);sqlite(file,`INSERT INTO prediction_lineage (film_id,replaced_at,predicted_rating,taste_profile_version,fingerprint_hash,r2_key,content_sha256,display_json) VALUES ('lid-a',${q(AT)},3,1,'print-1','k','s','{}')`);};
 const cases=[
  ['the same fingerprint body is invalidated',withFingerprint,"UPDATE prediction_fingerprint SET invalidated_at='2026-12-01T00:00:00.000Z' WHERE film_id='lid-a'",new Map()],
  ['the fingerprint prompt version changes',withFingerprint,"UPDATE prediction_fingerprint SET prompt_version=2 WHERE film_id='lid-a'",new Map()],
  ['the fingerprint schema version changes',withFingerprint,"UPDATE prediction_fingerprint SET schema_version=2 WHERE film_id='lid-a'",new Map()],
  ['the fingerprint hash column changes',withFingerprint,"UPDATE prediction_fingerprint SET fingerprint_hash='print-2' WHERE film_id='lid-a'",new Map()],
  ['the fingerprint provenance projection changes',withFingerprint,"UPDATE prediction_fingerprint SET features_json='{\"produced\":\"recovered\"}' WHERE film_id='lid-a'",new Map()],
  ['the pointer taste profile version changes',withPointer,"UPDATE prediction_pointer SET taste_profile_version=2 WHERE film_id='lid-a'",bodies],
  ['the pointer taste profile hash changes',withPointer,"UPDATE prediction_pointer SET taste_profile_hash='other' WHERE film_id='lid-a'",bodies],
  ['the pointer fingerprint hash changes',withPointer,"UPDATE prediction_pointer SET fingerprint_hash='print-2' WHERE film_id='lid-a'",bodies],
  ['the pointer fingerprint schema version changes',withPointer,"UPDATE prediction_pointer SET fingerprint_schema_version=2 WHERE film_id='lid-a'",bodies],
  ['the pointer prompt version changes',withPointer,"UPDATE prediction_pointer SET prediction_prompt_version=2 WHERE film_id='lid-a'",bodies],
  ['the pointer predicted rating changes',withPointer,"UPDATE prediction_pointer SET predicted_rating=2.5 WHERE film_id='lid-a'",bodies],
  ['the lineage predicted rating changes',withLineage,"UPDATE prediction_lineage SET predicted_rating=1 WHERE film_id='lid-a'",new Map()],
  ['the lineage profile version changes',withLineage,"UPDATE prediction_lineage SET taste_profile_version=2 WHERE film_id='lid-a'",new Map()],
  ['the lineage fingerprint hash changes',withLineage,"UPDATE prediction_lineage SET fingerprint_hash='print-2' WHERE film_id='lid-a'",new Map()],
 ];
 for(const [label,setup,move,map] of cases)await moved(label,setup,file=>sqlite(file,move),{bodies:map,kinds:['predictions']});
 // The display projection of a pointer is derived from the verified body and is deliberately not bound: changing it alone does not refuse.
 const quiet=blank();withPointer(quiet);leased(quiet);
 const quietProof=await proofFor(quiet,'lid-a','lid-a',bodies);
 sqlite(quiet,"UPDATE prediction_pointer SET display_json='{\"x\":1}' WHERE film_id='lid-a'");
 await proven(quiet,'lid-a','predictions',quietProof);
 assert.equal(rows(quiet,'SELECT COUNT(*) AS c FROM prediction_pointer')[0].c,1,'a display-only change is not a version change');
}

// 11. The profile generation the prediction was made under: a prediction is refused after the profile moved, an unrelated generation advance is not, and a fingerprint does not depend on the profile.
{
 const bump=file=>sqlite(file,'UPDATE prediction_domain_authority SET profile_generation=profile_generation+1 WHERE id=1');
 const file=blank();setupEmpty(file);leased(file);
 const proof=await proofFor(file,'lid-a','lid-a');
 bump(file);
 const was=everything(file);
 await assert.rejects(()=>proven(file,'lid-a','predictions',proof),casError,'a prediction under an obsolete profile generation is refused');
 assert.equal(everything(file),was,'nothing was written');
 await proven(file,'lid-a','fingerprint',proof);
 assert.equal(facts(file).f,1,'a fingerprint is not profile-dependent');
 const unrelated=blank();setupEmpty(unrelated);film(unrelated,'film:z',[['letterboxd','lid-z']]);leased(unrelated);
 const unrelatedProof=await proofFor(unrelated,'lid-a','lid-a');
 await legacy(unrelated,'lid-z','fingerprint');
 await proven(unrelated,'lid-a','predictions',unrelatedProof);
 assert.equal(facts(unrelated).p,1,'an unrelated prediction generation advance does not refuse a prediction');
}

// 12. The ordinary two-write path on one Film: a first fingerprint, a stale proof refused with the stage retained, then a FRESH proof of the now-unique holder and a successful prediction.
{
 const file=blank();setupEmpty(file);leased(file);stageRow(file);
 const first=await proofFor(file,'lid-a','lid-a');
 await proven(file,'lid-a','fingerprint',first,{extra:stageExtra()});
 const afterFirst=everything(file);
 await assert.rejects(()=>proven(file,'lid-a','predictions',first,{extra:stageExtra()}),casError,'the stale proof is refused');
 assert.equal(everything(file),afterFirst,'the refusal leaves the fingerprint and the staged row');
 const holder=await cover(file,'lid-a');
 assert.equal(holder.write,'unique_holder','the Film now has exactly one holder');
 const fresh=buildPredictionCommitProof(holder,'lid-a');
 assert.equal(fresh.ok,true,fresh.reason);
 await proven(file,'lid-a','predictions',fresh.proof,{extra:stageExtra()});
 assert.deepEqual(facts(file),{f:1,p:1,l:0},'the fingerprint stays and the pointer is written');
 assert.equal(rows(file,'SELECT COUNT(*) AS c FROM prediction_batch_stage')[0].c,0,'the prediction settled the staged row in its own batch');
}

// 13. The writer's two small copies of G1 rules equal the aggregate's on a matrix.
{
 const aliases=['letterboxd:abc','letterboxd:tmdb_9','letterboxd:','letterboxd:a b','tmdb:7','tmdb:0','tmdb:07','tmdb:123456789012','tmdb:1234567890123','imdb:1','x','','letterboxd:'+'a'.repeat(80),'letterboxd:'+'a'.repeat(81)];
 for(const alias of aliases)assert.deepEqual(PredictionD1.fenceSeedPair(alias),candidatePair(alias),'candidate pair of '+JSON.stringify(alias));
 const row=(over={})=>({film:'film:o',scheme:'letterboxd',value:'x',trusted:true,conflicting:false,redirected:false,present:true,...over});
 const cases=[[[row()],[]],[[row({trusted:false})],[]],[[row({conflicting:true})],[]],[[row({redirected:true})],[]],[[row({present:false})],[]],[[row({film:'film:a'})],[]],[[row(),row({film:'film:p'})],[]],[[],[]],[[row({scheme:'tmdb',value:'7'})],[]],[[row({scheme:'tmdb',value:'7'})],['7']],[[row({scheme:'tmdb',value:'7'})],['8']]];
 for(const [claims,retired] of cases){
  const pair=claims[0]?[claims[0].scheme,claims[0].value]:['letterboxd','x'];
  assert.equal(PredictionD1.fenceSettledElsewhere(pair,claims,retired,'film:a'),settledElsewhere(pair,{claims,retired},'film:a'),'settled elsewhere '+JSON.stringify([claims,retired]));
 }
}

// 14. Statement, bind and payload bounds of the fence on real and on large proofs. Reported, not gated by time; the bounds are the prediction domain's own.
{
 const report=[];
 const measure=(label,proof,filmId)=>{
  const statements=PredictionD1.commitProofStatements(proof,filmId,'predictions');
  const sizes=statements.map(([sql,params])=>new TextEncoder().encode(sql).length+params.reduce((sum,value)=>sum+(typeof value==='string'?new TextEncoder().encode(value).length+2:String(value).length),0));
  const binds=statements.map(([,params])=>params.length);
  assert.ok(Math.max(...binds)<=PredictionD1.PREDICTION_BIND_LIMIT&&Math.max(...sizes)<=PredictionD1.PREDICTION_STATEMENT_BYTES,label+' stays inside the domain bounds');
  report.push(label+': '+statements.length+' statements, max '+Math.max(...binds)+' binds, max '+Math.max(...sizes)+' bytes, total '+sizes.reduce((a,b)=>a+b,0)+' bytes');
 };
 const small=blank();setupEmpty(small);measure('D6-A minimal',await proofFor(small,'lid-a','lid-a'),'lid-a');
 const full=blank();setupFull(full);measure('complete with a settled candidate',await proofFor(full,'lid-a','lid-a'),'lid-a');
 // A large proof: 8 aliases per scheme, a unique holder with the full 80-row history and a 2 KB feature projection, the four-record cap and eight settled candidates.
 const big=JSON.parse(JSON.stringify(await proofFor(full,'lid-a','lid-a')));
 big.write='unique_holder';
 big.authorized=['lid-a',...Array.from({length:7},(_,i)=>'lid-'+i),...Array.from({length:8},(_,i)=>'tmdb_'+(100+i))];
 const spellingPair=spelling=>spelling.startsWith('tmdb_')?['tmdb',spelling.slice(5)]:['letterboxd',spelling];
 big.claims.pairs=big.authorized.map(spellingPair);
 big.claims.rows=big.claims.pairs.map(pair=>['film:a',...pair,1,0]);
 big.claims.owned=big.claims.pairs.map(pair=>[...pair,1,0]);
 big.decisions={movies:big.claims.pairs.filter(pair=>pair[0]==='tmdb').map(pair=>pair[1]),rows:[]};
 big.facts={
  pointer:[['lid-a','enrichment/films/lid-a/predictions/'+'x'.repeat(60)+'.json','s'.repeat(64),AT,1,[1,'h'.repeat(64),'f'.repeat(64),1,1,4.5]]],
  fingerprint:[],
  lineage:Array.from({length:80},(_,i)=>['lid-a','enrichment/films/lid-a/predictions/versions/'+'y'.repeat(64)+i+'.json','s'.repeat(64),'2026-11-'+String(1+(i%28)).padStart(2,'0')+'T'+String(i%24).padStart(2,'0')+':00:00.'+String(100+i)+'Z',[4,1,'f'.repeat(64)]]),
 };
 big.facts.fingerprint=[['lid-a','enrichment/films/lid-a/fingerprints/'+'z'.repeat(60)+'.json','s'.repeat(64),AT,['f'.repeat(64),1,1,null,JSON.stringify({features:'q'.repeat(2000)})]]];
 const seeds=big.authorized.map(spelling=>{const pair=spellingPair(spelling);return pair[0]+':'+pair[1];});
 const keys=['fact-0','fact-1','fact-2','fact-3'];
 const candidates=Array.from({length:8},(_,i)=>'letterboxd:cand-'+i);
 big.ratings={generation:4,linkEtag:sha256('links'),basis:'coverage_complete',
  seeds:{present:seeds,absent:[],roots:seeds.map((seed,i)=>[seed,keys[i%4]])},
  records:keys.map((key,at)=>[key,sha256(key),null,[...seeds.filter((seed,i)=>i%4===at),...candidates.filter((alias,i)=>i%4===at)]]),
  candidates,pairs:candidates.map(alias=>['letterboxd',alias.slice(11)]),
  settlement:{claims:candidates.map((alias,i)=>['film:c'+i,'letterboxd',alias.slice(11),1,0,0,1]),retired:[]}};
 big.films.ids=['film:a',...Array.from({length:8},(_,i)=>'film:c'+i)];big.films.present=[...big.films.ids];
 big.films.revisions=[];big.films.redirects=[];
 measure('large: 16 spellings, 80-row history, 4 records, 8 candidates',big,'lid-a');
 console.log(report.join('\n'));
}

console.log('prediction-commit-fence: ok');
