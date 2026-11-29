// AIR-702 / ADR 0227 (Accepted, option A): the commit-time compatibility fence of the three identity evidence writers (E2a discovery_decision, E2c discovery_owner, E2b claim_alias_bridge), on the sqlite3-CLI D1 stand-in with the REAL migration chain (0056 included). SYNTHETIC ids only. No Worker, R2, network or production access.
// Covered: (1) the schema mechanism, red and green, at both boundaries (history insert, bridge claim insert): a missing, mismatching, stale-generation, key-less or replayed witness is refused; a surviving witness fails the batch at COMMIT (deferred FK), so a compatible plan whose guarded statement did not run leaves nothing;
// an `off` writer, ungated history writers and a transfer-style claim are untouched; the witness table and the guard are insert-only and empty; (2) the activation gate (a wrong, missing or altered pinned definition refuses activate and drain_complete, never break or deactivate);
// (3) the real writer paths: the compatible E2a chunk and document paths write under pending/on, an older (witness-less) batch is refused whole, and a document load refused at its data batch is released from `loading` without a manual step;
// (4) the schema/code contract (closed mapping, exempt reasons, bundle scope).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import {changeWriter,readWriter} from '../src/identity-evidence-writer.js';
import {EXEMPT_REASONS,FENCED_WRITERS,FENCE_GATE_TRIGGER,FENCE_SCHEMA,FENCE_TRIGGERS,HISTORY_WRITER_CONTROL,readFenceDefinitions,readFenceStatus} from '../src/identity-evidence-fence.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const FENCE_FILE='0056_identity_evidence_commit_witness_fence.sql';
assert.ok(files.includes(FENCE_FILE));
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-commit-fence-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
let databases=0;
const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const count=(file,text)=>Number(Object.values(sql(file,text)[0]||{n:0})[0]);
const OPERATION={reason:'synthetic activation',deployedVersion:'test-version',evidenceLink:'https://example.invalid/evidence'};
const START=Date.now()+3600000,MIN=60000,RUN='run-fence';
const KEYS=['a|2001','b|2002','c|2003','d|2004'];
const CHECKED='2026-11-20T10:00:00.000Z';
const rejects=(promise,pattern)=>assert.rejects(promise,error=>{assert.match(String(error.code||error.message),pattern,String(error.stack||error));return true;});

async function world(extra=0,role='epg'){
 const file=path.join(root,'w-'+(databases++)+'.sqlite');
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'),encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null};
 const taken=await Authority.acquireLease(env,{programmeRunId:null,role});
 env.discoveryLease=taken.lease;
 await Authority.ingestLedger(env,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){
  for(const [index,key] of [...KEYS,...Array.from({length:extra},(_,n)=>'x'+n+'|2005')].entries())yield {key,title:key.split('|')[0].toUpperCase(),normalizedTitle:key.split('|')[0],year:Number(key.split('|')[1]),durations:[100],duration:100,
   shows:[{channelId:'c'+index,channel:'C'+index,start:START+index*4*3600000,end:START+index*4*3600000+100*MIN}],seenInLatestSnapshot:true,lastAiring:START};
 })()});
 return {file,env,lease:taken.lease};
}
const setWriter=async(env,writer,target)=>{
 const current=await readWriter(env,writer);
 let generation=current.generation;
 for(const kind of {off:{off:[]},pending:{off:['activate'],pending:[]},on:{off:['activate','drain_complete'],pending:['drain_complete'],on:[]}}[target][current.state]){
  await changeWriter(env,{writer,kind,expectedGeneration:generation,...OPERATION,drainEvidence:kind==='drain_complete'?'one deployment at 100%, no older instance running':undefined,now:new Date(Date.now()-10000+generation).toISOString()});
  generation++;
 }
};
const detail=(over={})=>({status:'verified',filmId:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',identitySource:'tmdb_detail',checkedAt:CHECKED,attempts:1,...over});
const delta=(w,key,next,env=w.env)=>Authority.writeDecisionDelta(env,{[key]:{previous:null,next}},{lease:w.lease});
const ledger=file=>sql(file,'SELECT seq,evidence_key FROM film_identity_evidence ORDER BY seq');
const history=file=>count(file,'SELECT COUNT(*) FROM discovery_decision_history');
const witnesses=file=>count(file,'SELECT COUNT(*) FROM identity_evidence_commit_witness');
const batch=async(file,statements)=>{
 const db=d1Standin(file);
 try{await db.batch(statements.map(([text,params=[]])=>db.prepare(text).bind(...params)));return {ok:true};}
 catch(error){return {ok:false,message:String(error?.message||error)};}
};
// An older version sends neither the witness insert nor the consume assertion.
const olderBatch=text=>/^INSERT INTO identity_evidence_commit_witness|NOT EXISTS \(SELECT 1 FROM identity_evidence_commit_witness WHERE effect_kind=/.test(text)?'SELECT '+(Array.from({length:(text.match(/\?/g)||[]).length},()=>'?').join(',')||'1'):text;
const HISTORY_INSERT='INSERT INTO discovery_decision_history (observation_key, revision, generation, written_at, writer, payload_json) VALUES (?,?,?,?,?,?)';
const WITNESS='INSERT INTO identity_evidence_commit_witness (effect_kind,ref1,ref2,ref3,payload,writer,control_generation,mode,exempt_reason,key1,key2) VALUES (?,?,?,?,?,?,?,?,?,?,?)';
const generationOf=async(w,writer)=>(await readWriter(w.env,writer)).generation;
const patch=(base,over)=>base.map((value,index)=>over[index]!==undefined?over[index]:value);
const historyWitness=(over={})=>patch(['history','b|2002','1','resolver_chunk','{"p":1}','discovery_decision',1,'exempt','ineligible',null,null],over);
const historyRow=(over={})=>patch(['b|2002',1,1,CHECKED,'resolver_chunk','{"p":1}'],over);
const MISSING=/identity_evidence_commit_witness_missing/;

// ===== 1. the schema contract: closed mapping, exempt reasons, pinned objects =====
{
 assert.equal(FENCE_SCHEMA,56);
 assert.deepEqual([...FENCED_WRITERS],['discovery_decision','discovery_owner','claim_alias_bridge']);
 assert.deepEqual({...HISTORY_WRITER_CONTROL},{resolver_chunk:'discovery_decision',owner:'discovery_owner',discovery_identity_correct:'discovery_owner',discovery_identity_revoke:'discovery_owner',discovery_reconsider:'discovery_owner',catalog_policy_exclude:null,import:null});
 assert.deepEqual({...EXEMPT_REASONS},{history:'ineligible',claim:'rootless'},'the exempt reasons are closed: duplicate and no_op are not reasons');
 const w=await world();
 const status=await readFenceStatus(w.env);
 assert.ok(status,'the fence status is readable on the full chain');
 const defs=await readFenceDefinitions(w.env);
 assert.equal(defs.ready,true);
 assert.deepEqual(defs.missing,[]);
 assert.deepEqual(defs.altered,[]);
 assert.equal(count(w.file,'SELECT COUNT(*) FROM identity_evidence_fence_pin'),5);
 assert.equal(count(w.file,"SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ("+FENCE_TRIGGERS.map(name=>"'"+name+"'").join(',')+')'),FENCE_TRIGGERS.length);
 assert.equal(count(w.file,"SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='"+FENCE_GATE_TRIGGER+"'"),1);
 assert.equal(count(w.file,'SELECT COUNT(*) FROM identity_evidence_commit_guard'),0,'the guard is always empty');
 assert.equal(count(w.file,'SELECT version FROM schema_contract WHERE id=1')>=56,true);
 assert.equal(count(w.file,"SELECT COUNT(*) FROM identity_evidence_writer WHERE state<>'off'"),0,'the migration activates nothing');
}

// ===== 2. history boundary, red and green (discovery_decision pending) =====
{
 const w=await world();
 await setWriter(w.env,'discovery_decision','pending');
 const gen=await generationOf(w,'discovery_decision');
 // red: no witness.
 let result=await batch(w.file,[[HISTORY_INSERT,historyRow()]]);
 assert.equal(result.ok,false);assert.match(result.message,MISSING);
 assert.equal(history(w.file),0);
 // green: an exempt witness of the exact tuple, consumed by the guarded insert; no witness survives.
 result=await batch(w.file,[[WITNESS,historyWitness({6:gen})],[HISTORY_INSERT,historyRow()]]);
 assert.equal(result.ok,true,result.message);
 assert.equal(history(w.file),1);assert.equal(witnesses(w.file),0,'the witness is consumed');
 // red: a replayed witness cannot authorise a second insert (it was deleted), and each insert needs its own witness.
 result=await batch(w.file,[[HISTORY_INSERT,historyRow({1:2})]]);
 assert.equal(result.ok,false);assert.match(result.message,MISSING);
 // red: any mismatching element of the tuple.
 for(const [label,witnessOver,rowOver] of [
  ['payload',{},{5:'{"p":2}'}],['revision',{2:'9'},{1:2}],['writer',{3:'owner'},{}],['key',{1:'c|2003'},{}],
  ['stale generation',{6:gen+1},{}],['wrong control writer',{5:'discovery_owner'},{}],
 ]){
  const wit=historyWitness({6:gen,...witnessOver});
  const out=await batch(w.file,[[WITNESS,wit],[HISTORY_INSERT,historyRow({1:2,...rowOver})]]);
  assert.equal(out.ok,false,label);
  assert.equal(history(w.file),1,label+': nothing written');assert.equal(witnesses(w.file),0,label+': nothing left behind');
 }
 // green: an evidence witness that names an existing key (a real row of the real writer path).
 await delta(w,'a|2001',detail());
 const key=ledger(w.file)[0].evidence_key;
 assert.equal(history(w.file),2);
 const named=historyWitness({2:'1',1:'c|2003',6:gen,7:'evidence',8:null,9:key});
 result=await batch(w.file,[[WITNESS,named],[HISTORY_INSERT,historyRow({0:'c|2003',1:1})]]);
 assert.equal(result.ok,true,result.message);
 // red: an evidence witness that names a key which does not exist.
 const absent=historyWitness({1:'d|2004',6:gen,7:'evidence',8:null,9:'f'.repeat(64)});
 result=await batch(w.file,[[WITNESS,absent],[HISTORY_INSERT,historyRow({0:'d|2004',1:1})]]);
 assert.equal(result.ok,false);assert.equal(history(w.file),3);
 // orphan: a compatible plan whose guarded statement did not run fails the batch at COMMIT and persists nothing.
 result=await batch(w.file,[[WITNESS,historyWitness({1:'d|2004',6:gen})]]);
 assert.equal(result.ok,false,'a surviving witness fails the batch');
 assert.equal(witnesses(w.file),0);
 // the writer under `on` is fenced the same way; ungated history writers are not.
 await setWriter(w.env,'discovery_decision','on');
 result=await batch(w.file,[[HISTORY_INSERT,historyRow({0:'d|2004',1:1})]]);
 assert.equal(result.ok,false);
 for(const writer of ['import','catalog_policy_exclude']){
  const out=await batch(w.file,[[HISTORY_INSERT,historyRow({0:'d|2004',1:1,4:writer})]]);
  assert.equal(out.ok,true,writer+': '+out.message);
  sql(w.file,"DELETE FROM discovery_decision_history WHERE writer='"+writer+"'");
 }
 // the owner writers are gated by discovery_owner, which is still off.
 result=await batch(w.file,[[HISTORY_INSERT,historyRow({0:'d|2004',1:1,4:'owner'})]]);
 assert.equal(result.ok,true,'a writer whose own control is off is not fenced: '+result.message);
 sql(w.file,"DELETE FROM discovery_decision_history WHERE writer='owner'");
 // the mechanism protects itself.
 assert.equal((await batch(w.file,[[WITNESS,historyWitness({6:gen})],["UPDATE identity_evidence_commit_witness SET payload='x'"]])).ok,false);
 assert.equal((await batch(w.file,[['INSERT INTO identity_evidence_commit_guard (id) VALUES (0)']])).ok,false);
}

// ===== 3. `off` and an absent witness table's interplay: an off writer is unfenced; an orphan witness is refused whatever the state =====
{
 const w=await world();
 let result=await batch(w.file,[[HISTORY_INSERT,historyRow()]]);
 assert.equal(result.ok,true,'writers are off: the history insert needs no witness');
 result=await batch(w.file,[[WITNESS,historyWitness({1:'c|2003',6:1})]]);
 assert.equal(result.ok,false,'a witness without its guarded statement is refused even while off');
}

// ===== 4. the owner control gates the owner history writers =====
{
 const w=await world();
 await setWriter(w.env,'discovery_owner','pending');
 const gen=await generationOf(w,'discovery_owner');
 for(const writer of ['owner','discovery_identity_correct','discovery_identity_revoke','discovery_reconsider']){
  const row=historyRow({4:writer,1:1,0:'c|2003'});
  assert.equal((await batch(w.file,[[HISTORY_INSERT,row]])).ok,false,writer+' needs a witness');
  const wit=historyWitness({1:'c|2003',3:writer,5:'discovery_owner',6:gen});
  const out=await batch(w.file,[[WITNESS,wit],[HISTORY_INSERT,row]]);
  assert.equal(out.ok,true,writer+': '+out.message);
  sql(w.file,"DELETE FROM discovery_decision_history WHERE writer='"+writer+"'");
 }
 assert.equal((await batch(w.file,[[HISTORY_INSERT,historyRow({1:1,0:'c|2003'})]])).ok,true,'resolver_chunk is gated by discovery_decision, which is off');
}

// ===== 5. bridge claim boundary =====
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
{
 const w=await world();
 sql(w.file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+BASELINE+"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;");
 const seeded=await batch(w.file,[["INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:1',2,'tmdb:1','Kept Title','2026-11-01T00:00:00.000Z')"],["INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:1','tmdb','1',1,0,NULL)"]]);
 assert.equal(seeded.ok,true,'the claim boundary setup must not be skipped: '+seeded.message);
 const claim=(over={})=>["INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES (?,?,?,?,?,?)",patch(['film:tmdb:1','letterboxd','AAA1',1,0,JSON.stringify({source:'ratings_alias_bridge',tmdb:'1',adr:'0184'})],over)];
 const claimWitness=(over={})=>[WITNESS,patch(['claim','film:tmdb:1','AAA1','1','','claim_alias_bridge',1,'exempt','rootless',null,null],over)];
 await setWriter(w.env,'claim_alias_bridge','pending');
 const gen=await generationOf(w,'claim_alias_bridge');
 {
  let result=await batch(w.file,[claim()]);
  assert.equal(result.ok,false);assert.match(result.message,MISSING);
  assert.equal(count(w.file,"SELECT COUNT(*) FROM film_external_id WHERE scheme='letterboxd'"),0);
  for(const [label,over] of [['stale generation',{6:gen+1}],['lid',{2:'BBB2'}],['tmdb',{3:'2'}],['film',{1:'film:tmdb:2'}],['rooted without key',{7:'evidence',8:null}]]){
   const out=await batch(w.file,[claimWitness(over),claim()]);
   assert.equal(out.ok,false,label);
   assert.equal(count(w.file,"SELECT COUNT(*) FROM film_external_id WHERE scheme='letterboxd'"),0,label);
  }
  result=await batch(w.file,[claimWitness({6:gen}),claim()]);
  assert.equal(result.ok,true,result.message);
  assert.equal(witnesses(w.file),0);
  // the real upsert shape (ON CONFLICT on an existing key) is the same insert and needs its own witness.
  const upsert=['INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES (?,?,?,?,?,?) ON CONFLICT(film_id,scheme,value) DO UPDATE SET trusted=excluded.trusted, conflicting=excluded.conflicting, provenance_json=excluded.provenance_json',claim()[1]];
  result=await batch(w.file,[upsert]);
  assert.equal(result.ok,false,'an upsert on an existing key without a witness is refused');assert.match(result.message,MISSING);
  result=await batch(w.file,[claimWitness({6:gen}),upsert]);
  assert.equal(result.ok,true,'an upsert with its witness commits: '+result.message);
  // an unrelated write in the same batch rolls back with a refused guarded effect.
  const unrelated=["INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:1','imdb','tt9',0,0,NULL)"];
  result=await batch(w.file,[unrelated,claim({2:'ZZZ9'})]);
  assert.equal(result.ok,false);assert.equal(count(w.file,"SELECT COUNT(*) FROM film_external_id WHERE value='tt9'"),0,'the unrelated write rolled back');
  sql(w.file,"DELETE FROM film_external_id WHERE scheme='letterboxd'");
  // not a bridge claim: a transfer (trusted=0), another source, a conflicting claim and another scheme are not fenced.
  for(const [label,over] of [['transfer',{3:0}],['other source',{5:JSON.stringify({source:'merge',tmdb:'1',adr:'0184'})}],['conflicting',{4:1}],['other scheme',{1:'imdb',2:'tt1'}]]){
   const out=await batch(w.file,[claim(over)]);
   assert.equal(out.ok,true,label+': '+out.message);
   sql(w.file,"DELETE FROM film_external_id WHERE film_id='film:tmdb:1' AND scheme<>'tmdb'");
  }
  result=await batch(w.file,[claimWitness({1:'film:tmdb:1',2:'CCC3'})]);
  assert.equal(result.ok,false,'an orphan claim witness fails at COMMIT');
 }
}

// ===== 6. the activation gate on the writer change =====
{
 const w=await world();
 const writer='discovery_decision';
 const state=async()=>(await readWriter(w.env,writer)).state;
 const trigger=sql(w.file,"SELECT sql FROM sqlite_master WHERE type='trigger' AND name='discovery_decision_history_commit_fence'")[0].sql;
 // an altered pinned trigger refuses activate; a dropped one too.
 sql(w.file,'DROP TRIGGER discovery_decision_history_commit_fence');
 await rejects(setWriter(w.env,writer,'pending'),/identity_evidence_fence_definition|fence/);
 assert.equal(await state(),'off');
 assert.ok((await readFenceDefinitions(w.env)).missing.length>=1);
 sql(w.file,trigger.replace("SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')","SELECT RAISE(IGNORE)"));
 await rejects(setWriter(w.env,writer,'pending'),/identity_evidence_fence_definition|fence/);
 assert.ok((await readFenceDefinitions(w.env)).altered.length>=1);
 sql(w.file,'DROP TRIGGER discovery_decision_history_commit_fence');
 sql(w.file,trigger);
 await setWriter(w.env,writer,'pending');
 assert.equal(await state(),'pending');
 // after activation the definition may still be broken, and the safe direction (break, deactivate) is never refused by the gate.
 sql(w.file,'DROP TRIGGER discovery_decision_history_commit_fence');
 const current=await readWriter(w.env,writer);
 await changeWriter(w.env,{writer,kind:'deactivate',expectedGeneration:current.generation,...OPERATION,now:new Date().toISOString()});
 assert.equal(await state(),'off');
 // a missing pin table row set (below the contract) is refused too.
 const pinned=await world();
 sql(pinned.file,'DROP TRIGGER identity_evidence_fence_pin_no_delete');
 sql(pinned.file,'DELETE FROM identity_evidence_fence_pin');
 await rejects(setWriter(pinned.env,'claim_alias_bridge','pending'),/identity_evidence_fence_definition|fence/);
}

// ===== 7. the real E2a paths under the fence: compatible writes pass, an older batch is refused whole =====
{
 for(const target of ['pending','on']){
  const w=await world();
  await setWriter(w.env,'discovery_decision',target);
  const out=await delta(w,'a|2001',detail());
  assert.deepEqual(out.written,['a|2001'],target);
  assert.equal(ledger(w.file).length,1,target);assert.equal(history(w.file),1);assert.equal(witnesses(w.file),0);
  // an older version (no witness statements) is refused whole: no history row, no decision row, no evidence row, and the chunk is retried by the next compatible run.
  const strip=olderBatch;
  const older={...w.env,DB:d1Standin(w.file,{rewrite:strip})};
  await rejects(delta(w,'b|2002',detail({tmdbId:'604',filmId:'tmdb_604'}),older),/discovery_/);
  assert.equal(history(w.file),1,target+': the refused batch wrote no history row');
  assert.equal(count(w.file,"SELECT COUNT(*) FROM discovery_decision WHERE observation_key='b|2002'"),0,target+': nor a decision');
  assert.equal(ledger(w.file).length,1,target+': nor an evidence row');
  const retry=await delta(w,'b|2002',detail({tmdbId:'604',filmId:'tmdb_604'}));
  assert.deepEqual(retry.written,['b|2002'],target+': the next compatible run writes');
  assert.equal(ledger(w.file).length,2);
 }
 // the activation-flip race: the writer turns pending between plan and commit. The in-statement generation read makes the commit consistent: either a witness and its row, or neither.
 const w=await world();
 let flipped=false;
 const flip={...w.env,DB:d1Standin(w.file,{onBatch:async()=>{if(!flipped){flipped=true;await setWriter(w.env,'discovery_decision','pending');}}})};
 await delta(w,'a|2001',detail(),flip);
 assert.equal(witnesses(w.file),0,'no witness survives a flip');
 assert.equal(history(w.file),1,'the write is atomic with the flip');
}

// ===== 7b. an eligible check the ledger model cannot plan is never an exemption (P1-A) =====
{
 const bad=detail({tmdbId:'604',filmId:'tmdb_604',checkedAt:'yesterday'});
 // writer off: the domain step is unchanged (decision written, no evidence).
 const off=await world();
 await delta(off,'a|2001',bad);
 assert.equal(count(off.file,"SELECT COUNT(*) FROM discovery_decision WHERE observation_key='a|2001'"),1);
 for(const target of ['pending','on']){
  const w=await world();
  await setWriter(w.env,'discovery_decision',target);
  await rejects(delta(w,'a|2001',bad),/discovery_/);
  for(const table of ['discovery_decision','discovery_decision_history','film_identity_evidence'])assert.equal(count(w.file,'SELECT COUNT(*) FROM '+table),0,target+': '+table+' untouched');
  await rejects(Authority.routeWrite(w.env,'epg/discovery-resolution.json',{'a|2001':bad},{lease:w.lease}),/discovery_/);
  assert.equal(count(w.file,'SELECT COUNT(*) FROM discovery_decision'),0,target+': document path refused too');
  assert.equal(sql(w.file,'SELECT state FROM discovery_transfer WHERE id=1')[0].state,'committed',target+': no transfer is left loading');
 }
 // off -> pending between plan and commit: the unplannable eligible write fails at commit, nothing is written.
 const race=await world();
 let flipped=false;
 const flip={...race.env,DB:d1Standin(race.file,{onBatch:async()=>{if(!flipped){flipped=true;await setWriter(race.env,'discovery_decision','pending');}}})};
 await rejects(delta(race,'a|2001',bad,flip),/discovery_/);
 assert.equal(count(race.file,'SELECT COUNT(*) FROM discovery_decision'),0);
 assert.equal(witnesses(race.file),0);
 // an unknown predecessor with no evidence plan is refused while recording.
 const unknown=await world();
 await delta(unknown,'a|2001',detail());
 sql(unknown.file,"UPDATE discovery_decision SET decision_hash='bad' WHERE observation_key='a|2001'");
 await setWriter(unknown.env,'discovery_decision','pending');
 const before=count(unknown.file,'SELECT COUNT(*) FROM discovery_decision_history');
 await rejects(Authority.routeWrite(unknown.env,'epg/discovery-resolution.json',{'a|2001':bad},{lease:unknown.lease}),/discovery_/);
 assert.equal(count(unknown.file,'SELECT COUNT(*) FROM discovery_decision_history'),before);
}

// ===== 8. old-shaped transfer openers (ADR 0227 section 4): prevention at the OPENING, no recovery guess =====
{
 const w=await world();
 await setWriter(w.env,'discovery_decision','pending');
 const document=(env,key,next)=>Authority.routeWrite(env,'epg/discovery-resolution.json',{[key]:next},{lease:w.lease});
 await document(w.env,'a|2001',detail());
 assert.equal(history(w.file),1,'the compatible document write records its history row under pending');
 assert.equal(witnesses(w.file),0);
 const transfer=()=>sql(w.file,'SELECT state,batches FROM discovery_transfer WHERE id=1')[0];
 const settled=transfer();
 // An older invocation (no witness statements, and no catch of the new code: the refusal happens at its OPENING batch) opens nothing.
 const older={...w.env,DB:d1Standin(w.file,{rewrite:olderBatch})};
 const refused=await document(older,'b|2002',detail({tmdbId:'604',filmId:'tmdb_604'})).then(()=>null,error=>error);
 assert.ok(refused,'the older opener is refused');
 assert.deepEqual(transfer(),settled,'the transfer is exactly as before: never loading, no batch counted');
 assert.equal(history(w.file),1);assert.equal(witnesses(w.file),0);
 // The next compatible entry is the natural one: it proceeds with no reset of any kind.
 await document(w.env,'b|2002',detail({tmdbId:'604',filmId:'tmdb_604'}));
 assert.equal(history(w.file),2);
 // The same holds for every other opener shape: the opening update itself is refused without a witness (catalog, scores, seal and segment openers share it).
 for(const text of ["UPDATE discovery_transfer SET state='loading', batches=batches+1 WHERE id=1","UPDATE discovery_transfer SET state='loading', programme_run_id='x', batches=batches+1 WHERE id=1"]){
  const out=await batch(w.file,[[text]]);
  assert.equal(out.ok,false,text);assert.match(out.message,MISSING);
  assert.equal(transfer().state,settled.state);
 }
 // A resumed loading transfer is not an opening (no witness needed, and none is orphaned): loading -> loading passes only after an authorised opening.
}

// ===== 9. activation never goes over an outstanding loading transfer; an old opener that won the race before the flip is not stranded by it =====
{
 const w=await world();
 // The old opener commits `loading` BEFORE activation (writer off: no gate), then a partial data batch commits.
 sql(w.file,"UPDATE discovery_transfer SET state='loading', batches=batches+1 WHERE id=1");
 await rejects(setWriter(w.env,'discovery_decision','pending'),/identity_evidence_fence_transfer_loading|fence/);
 assert.equal((await readWriter(w.env,'discovery_decision')).state,'off','activation is refused over a loading transfer');
 // The gate is atomic with the change row: the other writers are not blocked by it.
 await setWriter(w.env,'claim_alias_bridge','pending');
 // Once the transfer is no longer loading (the old load finished, or the owner recovery ran), activation proceeds.
 sql(w.file,"UPDATE discovery_transfer SET state='committed' WHERE id=1");
 await setWriter(w.env,'discovery_decision','pending');
 assert.equal((await readWriter(w.env,'discovery_decision')).state,'pending');
 // After activation an old opener is refused at its opening update, so activation between open and data cannot create the stranded state.
 const out=await batch(w.file,[["UPDATE discovery_transfer SET state='loading', batches=batches+1 WHERE id=1"]]);
 assert.equal(out.ok,false);assert.match(out.message,MISSING);
 assert.equal(sql(w.file,'SELECT state FROM discovery_transfer WHERE id=1')[0].state,'committed');
 // An orphan open witness fails the batch at COMMIT and a compatible opening consumes its own.
 const gen=await generationOf(w,'discovery_decision');
 const orphan=await batch(w.file,[[WITNESS,['open','transfer','1','open','','discovery_decision',gen,'open',null,null,null]]]);
 assert.equal(orphan.ok,false);assert.equal(witnesses(w.file),0);
}

// ===== 10. liveness: every compatible transfer opener works with E2a active (the actual entrypoints, not bare SQL) =====
const ledgerItem=(key,index)=>({key,title:'T '+key,normalizedTitle:'t '+key,year:2001,durations:[100],duration:100,shows:[{channelId:'c',channel:'C',start:START+index*4*3600000,end:START+index*4*3600000+100*MIN},{channelId:'d',channel:'D',start:START+index*4*3600000+5*MIN,end:START+index*4*3600000+110*MIN}],seenInLatestSnapshot:true,lastAiring:START});
const asEntries=list=>list.map((key,index)=>({item:ledgerItem(key,index),bytes:JSON.stringify(ledgerItem(key,0)).length+1}));
const feed=list=>(async function*(){for(const [index,key] of list.entries())yield ledgerItem(key,index);})();
const transferRow=file=>sql(file,'SELECT state,batches FROM discovery_transfer WHERE id=1')[0];
const scoreItems=n=>({items:Object.fromEntries(Array.from({length:n},(_,i)=>['s'+i,{observationKey:'s'+i,outcome:'resolved',reason:'r',payload:i}]))});
const filmsOf=n=>Object.fromEntries(Array.from({length:n},(_,i)=>['tmdb_'+(500+i),{id:'tmdb_'+(500+i),tmdbId:String(500+i),canonicalIdentity:'tmdb:'+(500+i),title:'F'+i}]));
const segmentItems=Array.from({length:30},(_,i)=>({key:'arch-'+i,title:'A'+i,normalizedTitle:'a'+i,year:2000,durations:[80],shows:[{channelId:'c',start:i}]}));

// The archive segment import is admitted by the EPG priority predicate (a published day, the database clock). A frozen Madrid clock and the published pointer make that predicate deterministic, as in tests/epg-priority-gate.mjs.
const DB_NOW="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const FROZEN=Date.UTC(2026,10,13,11,0,0);
async function segmentFixture(target,extraRewrite=text=>text){
 const w=await world();
 await setWriter(w.env,'discovery_decision',target);
 await Authority.releaseLease(w.env,w.lease);
 sql(w.file,"UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='run-j', madrid_run_key='2026-11-12', finalized_run_id='run-j' WHERE id=1;UPDATE discovery_authority SET published_programme_run_id='run-j' WHERE id=1;UPDATE discovery_epg_priority SET state='clear' WHERE id=1");
 const envOf=rewrite=>({DB:d1Standin(w.file,{rewrite:text=>rewrite(text.split(DB_NOW).join('('+String(FROZEN)+')'))}),BUCKET:new MemoryBucket(),discoveryLease:null});
 return {w,env:envOf(extraRewrite),envOf};
}
const frozenClock=async fn=>{const real=Date.now;Date.now=()=>FROZEN;try{return await fn();}finally{Date.now=real;}};
const takeover=async(w)=>{
 sql(w.file,'UPDATE discovery_lease SET expires_at=1 WHERE id=1');
 const env={...w.env};
 const taken=await Authority.acquireLease(env,{programmeRunId:null,role:'epg'});
 assert.ok(taken.lease,'a new lease is taken over the expired one');
 return {...w,env:{...env,discoveryLease:taken.lease},lease:taken.lease};
};
for(const target of ['pending','on']){
 const w=await world();
 await setWriter(w.env,'discovery_decision',target);
 const list=Array.from({length:6},(_,i)=>'i'+i+'|2006');
 const state=()=>transferRow(w.file).state;
 // the inline EPG seal (handoff) and the resumable seal job
 await Authority.ingestLedger(w.env,{programmeRunId:'run-i',handoff:true,lease:w.lease,items:feed(list)});
 assert.equal(state(),'committed',target+': inline seal');
 assert.equal(count(w.file,"SELECT COUNT(*) FROM discovery_observation WHERE source_key='active' AND residence='active'"),list.length);
 const job=Authority.sealBegin(w.env,{programmeRunId:'run-j',jobId:'job-1',sourceKey:'k',itemTotal:list.length,lease:w.lease});
 const begun=await job;assert.equal(begun.resumed,false,target+': seal job opens');
 assert.equal(state(),'loading');
 const written=await Authority.sealWrite(w.env,{jobId:'job-1',expectedCursor:0,items:asEntries(list.slice(0,3)),lease:w.lease});
 assert.equal(written.cursorItems,3);
 // a killed worker: the next compatible lease resumes the same job (no owner reset, no opener) and finishes it
 const next=await takeover(w);
 const resumed=await Authority.sealBegin(next.env,{programmeRunId:'run-j',jobId:'job-1',sourceKey:'k',itemTotal:list.length,lease:next.lease});
 assert.equal(resumed.resumed,true,target+': resume needs no opening witness');
 await Authority.sealWrite(next.env,{jobId:'job-1',expectedCursor:3,items:asEntries(list.slice(3)),lease:next.lease});
 let done;do{done=await Authority.sealArchive(next.env,{jobId:'job-1',lease:next.lease,limit:4});}while(!done.committed);
 assert.equal(state(),'committed',target+': seal job done');
 assert.equal(witnesses(w.file),0);
 // catalog replace, then with the resolver origin, then multi-batch scores
 await Authority.replaceCatalog(next.env,filmsOf(3),{lease:next.lease});
 assert.equal(state(),'committed',target+': catalog');
 await Authority.replaceCatalog(next.env,filmsOf(4),{lease:next.lease,admission:{origin:'resolver',programmeRunId:'run-j'}});
 assert.equal(state(),'committed',target+': resolver catalog');
 assert.equal(count(w.file,"SELECT COUNT(*) FROM discovery_admission WHERE state='current'"),4);
 const batchesBefore=transferRow(w.file).batches;
 await Authority.routeWrite(next.env,'epg/discovery-score-preview.json',scoreItems(45),{lease:next.lease});
 assert.equal(count(w.file,'SELECT COUNT(*) FROM discovery_score'),45,target+': multi-batch scores');
 assert.ok(transferRow(w.file).batches>batchesBefore+1&&state()==='committed');
 assert.equal(witnesses(w.file),0);
 // an archive segment import (a non-EPG lease holder, as the existing segment fixture)
 const sha=await Authority.segmentContentSha(segmentItems);
 const sw=await segmentFixture(target);
 await frozenClock(()=>Authority.importSegment(sw.env,{sourceKey:'archive:seg-1',programmeRunId:'run-j',contentSha256:sha,items:segmentItems,r2Key:'epg/archive/seg-1.json'}));
 assert.equal(count(sw.w.file,"SELECT COUNT(*) FROM discovery_observation WHERE source_key='archive:seg-1'"),30,target+': segment import');
 assert.equal(transferRow(sw.w.file).state,'committed');assert.equal(witnesses(sw.w.file),0);
}

// ===== 11. an OLD refused opener leaves nothing behind and the next compatible lease works (no owner reset, no planned pause) =====
{
 const snapshot=file=>JSON.stringify([transferRow(file),...['discovery_observation','discovery_observation_show','discovery_score','discovery_admission','discovery_decision','discovery_decision_history','discovery_seal','identity_evidence_commit_witness'].map(t=>count(file,'SELECT COUNT(*) FROM '+t)),sql(file,'SELECT generation FROM discovery_authority WHERE id=1')[0],sql(file,'SELECT state,phase FROM discovery_transfer, discovery_seal')[0]]);
 const openers={
  inline:(env,l)=>Authority.ingestLedger(env,{programmeRunId:'run-o',handoff:true,lease:l,items:feed(['o0|2007','o1|2007'])}),
  sealJob:(env,l)=>Authority.sealBegin(env,{programmeRunId:'run-o',jobId:'job-o',sourceKey:'k',itemTotal:2,lease:l}),
  catalog:(env,l)=>Authority.replaceCatalog(env,filmsOf(3),{lease:l}),
  scores:(env,l)=>Authority.routeWrite(env,'epg/discovery-score-preview.json',scoreItems(45),{lease:l}),
  segment:(env)=>frozenClock(()=>Authority.importSegment(env,{sourceKey:'archive:seg-9',programmeRunId:'run-j',contentSha256:segmentSha,items:segmentItems,r2Key:'epg/archive/seg-9.json'})),
 };
 var segmentSha=await Authority.segmentContentSha(segmentItems);
 for(const target of ['pending','on'])for(const [name,run] of Object.entries(openers)){
  const fixture=name==='segment'?await segmentFixture(target):null;
  const w=fixture?fixture.w:await world();
  if(!fixture)await setWriter(w.env,'discovery_decision',target);
  const before=snapshot(w.file);
  const older=fixture?fixture.envOf(olderBatch):{...w.env,DB:d1Standin(w.file,{rewrite:olderBatch})};
  const refused=await run(older,w.lease).then(()=>null,error=>error);
  assert.ok(refused,target+' '+name+': the old opener is refused');
  assert.match(String(refused.cause?.message||'')+String(refused.message),MISSING,target+' '+name+': refused by the fence, for no other reason');
  assert.equal(snapshot(w.file),before,target+' '+name+': a refused opening leaves no partial change (transfer, ledger, scores, catalog, seal, history)');
  // existing retry/takeover: a new compatible lease over the expired one succeeds
  const next=fixture?{env:fixture.env,lease:null}:await takeover(w);
  await run(next.env,next.lease);
  assert.equal(transferRow(w.file).state,name==='sealJob'?'loading':'committed',target+' '+name+': the compatible retry works');
  assert.equal(witnesses(w.file),0);
 }
}

// ===== 12. a compatible document load: an earlier data batch committed, a later one is DEFINITELY refused; a lost response is never released; a stranger epoch is never released =====
{
 const manyKeys=Array.from({length:12},(_,n)=>'x'+n+'|2005');
 const document=(env,lease,keys)=>Authority.routeWrite(env,'epg/discovery-resolution.json',Object.fromEntries(keys.map((k,i)=>[k,detail({tmdbId:String(700+i),filmId:'tmdb_'+(700+i)})])),{lease});
 const hist=file=>history(file);
 for(const target of ['pending','on']){
  // definite refusal at the 2nd data batch -> released to idle, the committed whole decisions stay consistent, the retry completes
  const w=await world(12);
  await setWriter(w.env,'discovery_decision',target);
  const stripAfter={on:false,seen:0};
  const refusing={...w.env,DB:d1Standin(w.file,{rewrite:text=>stripAfter.on?olderBatch(text):text,onBatch:async b=>{if(b.some(x=>/INSERT INTO discovery_decision_history/.test(x.text))&&++stripAfter.seen===1)stripAfter.on=true;}})};
  await rejects(document(refusing,w.lease,manyKeys),/discovery_/);
  const decided=count(w.file,'SELECT COUNT(*) FROM discovery_decision');
  assert.ok(decided>0&&decided<manyKeys.length,target+': an earlier data batch committed ('+decided+' decisions) and a later one was refused');
  assert.equal(count(w.file,'SELECT COUNT(*) FROM discovery_decision_history'),decided,target+': history and decisions committed together');
  assert.equal(count(w.file,'SELECT COUNT(*) FROM film_identity_evidence'),decided,target+': so did the evidence rows');
  assert.equal(transferRow(w.file).state,'idle',target+': the definite refusal released this load');
  assert.equal(witnesses(w.file),0);
  await document(w.env,w.lease,manyKeys);
  assert.equal(count(w.file,'SELECT COUNT(*) FROM discovery_decision'),manyKeys.length,target+': the retry completes the document');
  assert.equal(transferRow(w.file).state,'committed');
 }
 // a lost response (the outcome of the batch is unknown): never released
 {
  const w=await world(12);
  await setWriter(w.env,'discovery_decision','pending');
  let data=0;
  const base=d1Standin(w.file);
  const lossy={...w.env,DB:{...base,prepare:base.prepare,batch:async statements=>{const out=await base.batch(statements);if(statements.some(x=>/INSERT INTO discovery_decision_history/.test(x.text))&&++data===2)throw new Error('D1_ERROR: network connection lost');return out;}}};
  await rejects(document(lossy,w.lease,manyKeys),/discovery_/);
  assert.equal(transferRow(w.file).state,'loading','an unproven outcome is not released');
 }
 // the release is pinned to its own epoch: another batch counter value (a different load) is never touched
 {
  const w=await world(12);
  await setWriter(w.env,'discovery_decision','pending');
  const state={on:false,seen:0};
  const racing={...w.env,DB:d1Standin(w.file,{rewrite:text=>state.on?olderBatch(text):text,onBatch:async b=>{if(b.some(x=>/INSERT INTO discovery_decision_history/.test(x.text))){state.seen++;if(state.seen===1)state.on=true;if(state.seen===2)sql(w.file,'UPDATE discovery_transfer SET batches=batches+5 WHERE id=1');}}})};
  await rejects(document(racing,w.lease,manyKeys),/discovery_/);
  assert.equal(transferRow(w.file).state,'loading','a transfer with another epoch is not released by this load');
 }
 // observed maximum effects per batch under the cap on a multi-effect document, and an orphan + unrelated write at COMMIT
 {
  const w=await world(12);
  await setWriter(w.env,'discovery_decision','pending');
  const sizes=[];
  const watching={...w.env,DB:d1Standin(w.file,{onBatch:async b=>{if(b.some(x=>/INSERT INTO discovery_decision_history/.test(x.text)))sizes.push([b.length,b.filter(x=>/^INSERT INTO identity_evidence_commit_witness/.test(x.text)).length]);}})};
  await document(watching,w.lease,manyKeys);
  const max=Math.max(...sizes.map(x=>x[0])),effects=Math.max(...sizes.map(x=>x[1]));
  console.log('multi-effect document: batches',sizes.length,'max statements',max,'max effects (witnesses) per batch',effects,'cap',Authority.STATEMENT_CAP);
  assert.ok(max<=Authority.STATEMENT_CAP&&sizes.length>1&&effects>=3);
  // a batch with an unrelated write plus an orphan witness (no guarded statement): the whole batch fails at COMMIT, the unrelated write rolls back too
  const gen=await generationOf(w,'discovery_decision');
  const before=count(w.file,'SELECT COUNT(*) FROM discovery_decision');
  const out=await batch(w.file,[["UPDATE discovery_transfer SET batches=batches+1 WHERE id=1"],[WITNESS,['history','z|1','1','resolver_chunk','{}','discovery_decision',gen,'exempt','ineligible',null,null]]]);
  assert.equal(out.ok,false);assert.doesNotMatch(out.message,MISSING,'a COMMIT-time failure, not the trigger abort');
  assert.equal(witnesses(w.file),0);assert.equal(count(w.file,'SELECT COUNT(*) FROM discovery_decision'),before);
  assert.equal(transferRow(w.file).state,'committed');
 }
}

console.log('identity evidence commit fence ok');
