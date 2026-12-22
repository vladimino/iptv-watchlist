import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-762 (ADR 0236 card O2): the owner-only reconciliation operator (scripts/canonical-person-o2-production.mjs).
// Offline only: a LEGACY-shaped scratch sqlite (no shadow rows) driven over the real 0058 schema with the real S2
// writers. Status/preflight are read-only; seed materializes the shadow 1:1 from legacy through the S4 statements;
// run executes the S3 plan through mergePersons/splitPerson with a simulated lost response mid-run, then resumes;
// a causal delta after completion and the owner-`same` blocker stop are proven end to end. Nothing here calls
// Cloudflare or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Op from '../scripts/canonical-person-o2-production.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';

const AT='2026-12-07T10:00:00.000Z';
const sha=Op.operatorSha256();
assert.match(sha,/^[0-9a-f]{64}$/,'the operator pin is the SHA-256 of its exact bytes');
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason));return error;}assert.fail('expected '+reason);};
const tracker=()=>{const states=[];return {states,track:state=>states.push(state)};};
const A=(...args)=>['node','op',...args];
const now=()=>AT;

// ---- arguments ----
assert.deepEqual(Op.parseArgs(A()),{report:{configured:false,writes:false,writeState:'none'}},'default is a read-only no-op report');
assert.deepEqual(Op.parseArgs(A('--target','iptv')),{command:'status',params:{}});
assert.deepEqual(Op.parseArgs(A('--target','iptv','--seed','--confirm','seed','--operator-sha256',sha,'--at',AT)),{command:'seed',params:{operatorSha256:sha,at:AT}});
assert.deepEqual(Op.parseArgs(A('--target','iptv','--validate','--state-dir','/tmp/o2-state')),{command:'validate',params:{stateDir:'/tmp/o2-state'}});
for(const bad of [
 A('--seed'),A('--target','iptv','--seed','--run'),A('--target','other'),A('--target','iptv','--seed'),
 A('--target','iptv','--seed','--confirm','status','--operator-sha256',sha,'--at',AT),
 A('--target','iptv','--seed','--confirm','seed','--operator-sha256','abc','--at',AT),
 A('--target','iptv','--seed','--confirm','seed','--operator-sha256',sha),
 A('--target','iptv','--seed','--confirm','seed','--operator-sha256',sha,'--at','2026-12-07'),
 A('--target','iptv','--status','--confirm','seed'),A('--target','iptv','--preflight','--at',AT),
 A('--target','iptv','--run','--confirm','run','--operator-sha256',sha,'--at',AT,'--max-passes','0'),
 A('--target','iptv','--run','--confirm','run','--operator-sha256',sha,'--at',AT,'--batch-size','9999'),
 A('--bogus'),A('--target','iptv','--target','iptv'),
])assert.throws(()=>Op.parseArgs(bad),error=>error.name==='OperatorStop'&&error.exit===2,JSON.stringify(bad));

// ---- the seed batch shape: fences first, then the S4 statements, then native claims ----
{
 const statements=Op.seedStatements(['person:actor/x','person:tmdb_actor/190'],{at:AT,personGeneration:0,filmGeneration:2});
 assert.equal(statements.length,9,'two fences, admit x2, aliases, redirect, credits, claims x2');
 assert.match(statements[2][0],/INSERT INTO person_record/);
 assert.match(statements[5][0],/INSERT INTO person_redirect/);
 assert.match(statements[6][0],/INSERT INTO film_person_credit_record/);
 assert.deepEqual(statements[0][1],['legacy',0]);
}

// ---- schema absent: status decides schema_not_ready and writes nothing ----
{
 const file=migrated(57);const db=d1Standin(file);
 const out=await Op.execute('status',{binding:db,now});
 assert.equal(out.decision,'schema_not_ready');
 assert.equal(db.calls.batches,0);
}

// ---- a legacy-shaped world: no shadow rows at all ----
const LA=s=>'person:actor/'+s, LD=s=>'person:director/'+s, TA=n=>'person:tmdb_actor/'+n, TD=n=>'person:tmdb_director/'+n, RL=t=>'person:role/'+t;
const ALL=[LA('clint-eastwood'),LD('clint-eastwood'),TA(190),TD(190),TA(500),TD(500),LA('b-actor'),TA(700),LA('c-actor'),TA(710),TA(600),TA(601),RL('alone'),TA(800),TA(801)];
const NAMES={[LA('clint-eastwood')]:'Clint Eastwood',[LD('clint-eastwood')]:'Clint Eastwood',[TA(190)]:'Clint Eastwood',[TD(190)]:'Clint Eastwood',[LA('c-actor')]:'Co Credit',[TA(710)]:'Co Credit',[TA(600)]:'Same Name',[TA(601)]:'Same Name'};
const exec=(file,statements)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+statements,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
function legacyWorld(){
 const file=migrated();
 exec(file,`
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES
    ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,NULL,'${AT}'),('film:tmdb:3',1,'tmdb:3','${AT}');
  INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES
    ('film:tmdb:2','tmdb','2',1,0,NULL),('film:tmdb:3','tmdb','999',1,1,NULL);
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ALL.map(id=>`('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
  INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'person',id,1,'${AT}' FROM person;
  INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
    ('${LA('clint-eastwood')}','wikidata','Q43203',1,0,'{"source":"letterboxd","obtained":"bridge"}'),
    ('${TA(190)}','wikidata','Q43203',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
    ('${LA('b-actor')}','imdb','nm0000999',1,0,'{"source":"letterboxd","obtained":"bridge"}'),
    ('${TA(700)}','imdb','nm0000999',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
    ('${TA(801)}','tmdb','800',1,0,'{"source":"tmdb","obtained":"bridge"}'),
    ('${TA(600)}','imdb_nm','nm0000600',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
    ('${TA(601)}','imdb_nm','nm0000600',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
    ('${TA(500)}','letterboxd-role','some-role-text',1,0,NULL);
  INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ${ALL.map(id=>`('${id}','name','${NAMES[id]??id.split('/')[1]}','{"source":"legacy"}')`).join(',')};
  INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${TA(190)}','localization','Клинт Иствуд','{"source":"legacy"}');
  INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES
    ('film:tmdb:1','${LA('clint-eastwood')}','actor',0),('film:tmdb:1','${TA(190)}','actor',1),
    ('film:tmdb:1','${LA('c-actor')}','actor',2),('film:tmdb:1','${TA(710)}','actor',3),
    ('film:tmdb:1','${TA(600)}','actor',4),('film:tmdb:1','${TA(601)}','actor',5),
    ('film:tmdb:1','${LD('clint-eastwood')}','director',0),('film:tmdb:1','${TD(190)}','director',1),
    ('film:tmdb:2','${TA(500)}','actor',0),('film:tmdb:2','${TD(500)}','director',0);
 `);
 return file;
}
const legacyCounts=file=>sql(file,'SELECT (SELECT COUNT(*) FROM person) p,(SELECT COUNT(*) FROM person_external_id) e,(SELECT COUNT(*) FROM person_alias) a,(SELECT COUNT(*) FROM film_person_credit) c')[0];
const membershipOf=file=>Object.fromEntries(sql(file,'SELECT record_id,person_id FROM person_record ORDER BY record_id').map(row=>[row.record_id,row.person_id]));

const file=legacyWorld();
const db=d1Standin(file);
const legacyBefore=legacyCounts(file);
const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'air762-o2-'));

// status + preflight read-only, over the union (legacy facts, 1:1 assumed membership)
{
 const status=await Op.execute('status',{binding:db,now});
 assert.equal(status.decision,'ready_for_preflight');
 assert.equal(status.missingRecords,ALL.length);
 assert.equal(status.shadowRecords,0);
 assert.equal(status.operatorSha256,sha);
 const batchesBefore=db.calls.batches;
 const pre=await Op.execute('preflight',{binding:db,now});
 assert.equal(pre.writes,false);
 assert.equal(pre.diagnostics.missingRecords,ALL.length);
 assert.ok(pre.diagnostics.typedLegacyKeysUnshadowed>=6,'typed legacy keys counted for the seed: '+JSON.stringify(pre.diagnostics));
 assert.equal(pre.totals.ready,4,'clint, the 500 pair, b-actor and co-credit over the 1:1 baseline');
 assert.equal(pre.complete,false);
 assert.equal(db.calls.batches,batchesBefore,'preflight sent no batch');
 assert.equal(sql(file,'SELECT COUNT(*) n FROM person_record')[0].n,0,'preflight seeded nothing');
 // the verified mirror: film2 verified through its trusted tmdb row alone, film3 not (conflicting trusted row wins)
 const snap=await Op.readSnapshot(db,{now});
 assert.deepEqual(Object.fromEntries(snap.input.films.map(f=>[f.id,f.verified])),{'film:tmdb:1':true,'film:tmdb:2':true,'film:tmdb:3':false});
}

// a wrong pin refuses before any read/write
await stop(Op.execute('seed',{binding:db,params:{operatorSha256:'0'.repeat(64),at:AT},now}),'operator_sha256_mismatch');
assert.equal(sql(file,'SELECT COUNT(*) n FROM person_record')[0].n,0);

// run before seed stops on the gap, sending nothing
await stop(Op.execute('run',{binding:db,params:{operatorSha256:sha,at:AT},now}),'seed_incomplete');

// seed: 1:1 materialization through the S4 statements, then typed evidence
const ctx=tracker();
const seeded=await Op.execute('seed',{binding:db,ctx,params:{operatorSha256:sha,at:AT,batchSize:4},now});
assert.equal(seeded.missingAfter,0);
assert.ok(seeded.seededBatches.length>=4,'keyset batches of 4 over '+ALL.length+' legacy persons');
assert.ok(seeded.evidenceRecordsWritten>=6,'typed legacy keys written for clint/b-actor/801/namesakes: '+seeded.evidenceRecordsWritten);
assert.ok(ctx.states.includes('committed'));
{
 const membership=membershipOf(file);
 assert.equal(membership[LD('clint-eastwood')],membership[LA('clint-eastwood')],'native sibling joins the holder at seed');
 assert.equal(membership[TD(190)],membership[TA(190)]);
 assert.equal(membership[TD(500)],membership[TA(500)]);
 assert.equal(sql(file,"SELECT COUNT(*) n FROM person_record_external_id WHERE scheme='letterboxd-role'")[0].n,0,'unmappable legacy keys stay legacy-only');
 assert.ok(sql(file,"SELECT COUNT(*) n FROM person_record_external_id WHERE record_id='"+TA(190)+"' AND scheme='wikidata' AND value='Q43203'")[0].n===1,'typed legacy wikidata seeded for TA190');
 assert.ok(sql(file,"SELECT COUNT(*) n FROM person_record_alias WHERE record_id='"+TA(190)+"' AND kind='localization'")[0].n===1,'non-name legacy alias seeded losslessly');
 assert.ok(sql(file,"SELECT COUNT(*) n FROM film_person_credit_record WHERE source='legacy'")[0].n>=10,'legacy credits mirrored as legacy source');
 const claims=Object.fromEntries(sql(file,'SELECT scheme,value,person_id FROM person_key_claim').map(row=>[row.scheme+':'+row.value,row.person_id]));
 assert.equal(claims['tmdb_person:190'],TA(190));
 assert.equal(claims['letterboxd_person:clint-eastwood'],LA('clint-eastwood'));
 assert.equal(claims['tmdb_person:800'],TA(800),'native claim wins over the wrong bridge row');
 assert.equal(claims['wikidata:Q43203'],undefined,'a bridge key with two holders has no claim until the merge');
 assert.deepEqual(legacyCounts(file),legacyBefore,'seed never writes the legacy authority');
}
// idempotent rerun: nothing new is written
{
 const counts=file=>Object.fromEntries(['person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim'].map(t=>[t,sql(file,'SELECT COUNT(*) n FROM '+t)[0].n]));
 const before=counts(file);
 const again=await Op.execute('seed',{binding:db,params:{operatorSha256:sha,at:AT,batchSize:4},now});
 assert.equal(again.evidenceRecordsWritten,0,'second seed writes no evidence again');
 assert.deepEqual(counts(file),before,'second seed is a no-op');
 const status=await Op.execute('status',{binding:db,now});
 assert.equal(status.decision,'ready_for_passes');
 assert.equal(status.missingRecords,0);
}
const seededCounts={records:sql(file,'SELECT COUNT(*) n FROM person_record')[0].n,evidence:sql(file,'SELECT COUNT(*) n FROM person_record_external_id')[0].n};

// preflight at the seeded state saves the baseline + facts the run resumes from
{
 const pre=await Op.execute('preflight',{binding:db,now,params:{stateDir}});
 assert.equal(pre.diagnostics.missingRecords,0);
 assert.equal(pre.totals.ready,3,'clint, b-actor and the co-credit pair remain');
 assert.equal(pre.savedFiles.length,2);
 assert.ok(pre.violations.nativeKeyOnTwoPersons===0,'seeded native siblings share one holder');
}

// run, with a lost response on the second writer commit: stops, first unit durable, resume completes
{
 let calls=0;
 const crashing={...db,prepare:db.prepare,batch:async statements=>{calls++;if(calls===2)throw new Error('simulated lost response');return db.batch(statements);}};
 const error=await stop(Op.execute('run',{binding:crashing,params:{operatorSha256:sha,at:AT,stateDir},now}),'writer_refused');
 assert.equal(error.details.code,'film_person_unavailable');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM person_merge WHERE kind='merge'")[0].n,1,'exactly the first unit committed before the loss');
 const out=await Op.execute('run',{binding:db,params:{operatorSha256:sha,at:AT,stateDir},now});
 assert.equal(out.done,true);
 assert.equal(out.complete,true);
 assert.equal(out.validation.ok,true,JSON.stringify(out.validation.checks.filter(check=>!check.ok)));
 assert.ok(out.applied.length>=2,'the resume applied the remaining units');
 assert.ok(out.applied.every(unit=>unit.kind==='merge'));
 const membership=membershipOf(file);
 const clint=new Set([LA('clint-eastwood'),LD('clint-eastwood'),TA(190),TD(190)].map(id=>membership[id]));
 assert.equal(clint.size,1,'four records, one Person');
 assert.equal(membership[LA('b-actor')],membership[TA(700)]);
 assert.equal(membership[LA('c-actor')],membership[TA(710)]);
 assert.notEqual(membership[TA(600)],membership[TA(601)],'namesakes stay apart');
 assert.equal(membership[TA(801)],TA(801),'the wrong bridge joins nothing');
 assert.equal(membership[RL('alone')],RL('alone'));
 assert.equal(sql(file,"SELECT COUNT(*) n FROM person_merge WHERE kind='merge'")[0].n,3,'one ledger row per executed unit, replay-safe');
 assert.equal(sql(file,'SELECT COUNT(*) n FROM person_record')[0].n,seededCounts.records,'merges move membership only');
 assert.equal(sql(file,'SELECT COUNT(*) n FROM person_record_external_id')[0].n,seededCounts.evidence);
 assert.deepEqual(legacyCounts(file),legacyBefore);
 assert.deepEqual(sql(file,'SELECT mode,generation FROM canonical_person_authority WHERE id=1')[0],{mode:'legacy',generation:0},'authority untouched');
 const batchesBeforeValidate=db.calls.batches;
 const check=await Op.execute('validate',{binding:db,params:{stateDir},now});
 assert.equal(check.ok,true);
 assert.equal(check.writes,false,'standalone validation writes nothing');
 assert.equal(db.calls.batches,batchesBeforeValidate,'standalone validation sent no batch');
 assert.equal(check.competingClaims,1,'the one computed conflict (two native TMDB ids asserting nm0000600) stays a candidate, never a claim');
}

// causal delta: a new bridged pair arrives through legacy + seed after completion; the next run catches it by delta
{
 exec(file,`
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LA('new-actor')}','actor/new-actor',1,'${AT}'),('${TA(950)}','tmdb_actor/950',1,'${AT}');
  INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
    ('${LA('new-actor')}','imdb','nm0000950',1,0,'{"source":"letterboxd","obtained":"bridge"}'),
    ('${TA(950)}','imdb','nm0000950',1,0,'{"source":"tmdb","obtained":"external_ids"}');
  INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES
    ('${LA('new-actor')}','name','New Actor','{"source":"legacy"}'),('${TA(950)}','name','New Actor','{"source":"legacy"}');
  INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES
    ('film:tmdb:2','${LA('new-actor')}','actor',1),('film:tmdb:2','${TA(950)}','actor',2);
 `);
 await Op.execute('seed',{binding:db,params:{operatorSha256:sha,at:AT},now});
 const out=await Op.execute('run',{binding:db,params:{operatorSha256:sha,at:AT,stateDir},now});
 assert.equal(out.done,true);
 assert.ok(out.applied.some(unit=>unit.via==='delta'),'the new union was applied from the causal delta: '+JSON.stringify(out.applied));
 const membership=membershipOf(file);
 assert.equal(membership[LA('new-actor')],membership[TA(950)]);
}

// owner `same` is a blocker, never executed and never reported complete (separate world)
{
 const file2=migrated();
 exec(file2,`
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LA('owner-a')}','actor/owner-a',1,'${AT}'),('${TA(900)}','tmdb_actor/900',1,'${AT}');
  INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${LA('owner-a')}','name','Owner A','{"source":"legacy"}'),('${TA(900)}','name','Owner A','{"source":"legacy"}');
  INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES
    ('person','${LA('owner-a')}','{"roleLinks":[{"id":"${TA(900)}","at":"${AT}"}]}',NULL,'verified',1);
 `);
 const db2=d1Standin(file2);
 const stateDir2=fs.mkdtempSync(path.join(os.tmpdir(),'air762-o2-owner-'));
 await Op.execute('preflight',{binding:db2,params:{stateDir:stateDir2},now});
 await stop(Op.execute('run',{binding:db2,params:{operatorSha256:sha,at:AT},now}),'seed_incomplete');
 await Op.execute('seed',{binding:db2,params:{operatorSha256:sha,at:AT},now});
 await stop(Op.execute('run',{binding:db2,params:{operatorSha256:sha,at:AT,stateDir:stateDir2},now}),'baseline_before_seed');
 const out=await Op.execute('run',{binding:db2,params:{operatorSha256:sha,at:AT},now});
 assert.equal(out.done,false);
 assert.equal(out.complete,false,'an unexecuted owner same is never complete');
 assert.equal(out.blockers.totals.pendingOwnerSame,1);
 assert.equal(sql(file2,'SELECT COUNT(*) n FROM person_merge')[0].n,0,'nothing merged on an owner decision the decision-less writer cannot prove');
 fs.rmSync(stateDir2,{recursive:true,force:true});
}

// ---- overload pacing/retry (production finding 07.12.2026: seed stopped at 3000/57803 on D1 overload) ----
{
 const fakeResponse=(status,body)=>({status,ok:status>=200&&status<300,clone(){return {text:async()=>body};},text:async()=>body,json:async()=>JSON.parse(body||'{}')});
 const delays=[];const sleep=async ms=>{delays.push(ms);};
 const selectInit={method:'POST',body:JSON.stringify({sql:'SELECT id FROM person',params:[]})};
 // transient read failures (HTTP 503 overload, then overload at HTTP 200) retry with bounded backoff
 let calls=0;
 const flaky=async()=>{calls++;if(calls===1)return fakeResponse(503,'D1 DB is overloaded. Too many resources consumed within a 10 second window.');if(calls===2)return fakeResponse(200,'{"success":false,"errors":[{"message":"D1 DB is overloaded"}]}');return fakeResponse(200,'{"ok":true}');};
 const fetch=Op.pacedFetch(flaky,{sleep,minIntervalMs:0});
 const res=await fetch('https://example.invalid/query',selectInit);
 assert.equal(res.status,200);
 assert.equal(calls,3);
 assert.deepEqual(delays,[500,1000]);
 // a network throw on a read retries the same way
 delays.length=0;calls=0;
 const throwing=async()=>{calls++;if(calls<3)throw new TypeError('fetch failed');return fakeResponse(200,'{"ok":true}');};
 assert.equal((await Op.pacedFetch(throwing,{sleep,minIntervalMs:0})('https://example.invalid/query',selectInit)).status,200);
 assert.equal(calls,3);
 assert.deepEqual(delays,[500,1000]);
 // bounded exhaustion: a permanently overloaded read stops after the bounded attempts and returns the failure
 delays.length=0;calls=0;
 const exhausted=await Op.pacedFetch(async()=>{calls++;return fakeResponse(503,'overloaded');},{sleep,minIntervalMs:0})('https://example.invalid/query',selectInit);
 assert.equal(exhausted.status,503);
 assert.equal(calls,Op.READ_RETRY_DELAYS.length+1,'read retries are bounded, never infinite');
 // writes are never retried at the transport layer, whatever the failure
 delays.length=0;calls=0;
 const writeRes=await Op.pacedFetch(async()=>{calls++;return fakeResponse(503,'overloaded');},{sleep,minIntervalMs:0})('https://example.invalid/query',{method:'POST',body:JSON.stringify({batch:[{sql:'INSERT INTO t VALUES (1)'}]})});
 assert.equal(writeRes.status,503);
 assert.equal(calls,1,'a write request is sent exactly once');
 assert.deepEqual(delays,[],'no backoff sleeps for a write');
 assert.equal(Op.isOverloadError(Object.assign(new Error('D1 DB is overloaded. Too many resources consumed'),{status:503})),true);
 assert.equal(Op.isOverloadError(new Error('boom')),false);
 // Writers wrap transport failures as failed(code, cause) with the code as the message: the overload underneath
 // must still be recognized (the seed evidence writer rides on that wrap), a different cause must not match.
 const wrapped=new Error('film_person_unavailable');wrapped.cause=Object.assign(new Error('D1 DB is overloaded. Too many resources consumed within a 10 second window.'),{status:503});
 assert.equal(Op.isOverloadError(wrapped),true,'an overload under a writer wrap is still an overload');
 const wrappedOther=new Error('film_person_unavailable');wrappedOther.cause=new Error('boom');
 assert.equal(Op.isOverloadError(wrappedOther),false,'a non-overload cause never matches');
 // The write-path presentation of the same overload: the adapter converts a transient HTTP rejection of a write
 // into D1Error kind=write_uncertain with the HTTP status in details.status and a generic message (no `overloaded`
 // text). For the seed layer (atomic, idempotent batches only) that envelope is the explicit overload rejection too.
 const writeUncertain=new D1Error('write_uncertain','A write request answered HTTP 500; its outcome is unknown and it is not retried',{status:500});
 assert.equal(Op.isOverloadError(writeUncertain),true,'HTTP 500 write_uncertain (status in details) is the write-path overload presentation');
 assert.equal(Op.isOverloadError(new D1Error('statement','statement failed',{status:400})),false,'a 400 statement failure is not overload');
 const wrappedWriteUncertain=new Error('film_person_unavailable',{cause:new D1Error('write_uncertain','A write request answered HTTP 503; its outcome is unknown and it is not retried',{status:503})});
 assert.equal(Op.isOverloadError(wrappedWriteUncertain),true,'a wrapped write_uncertain keeps its details.status readable');
}

// A small legacy world for the seed-retry and writer-no-retry proofs below.
function miniWorld(){
 const file=migrated();
 exec(file,`
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LA('mini-a')}','actor/mini-a',1,'${AT}'),('${TA(42)}','tmdb_actor/42',1,'${AT}');
  INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
    ('${LA('mini-a')}','imdb','nm0000042',1,0,'{"source":"letterboxd","obtained":"bridge"}'),
    ('${TA(42)}','imdb','nm0000042',1,0,'{"source":"tmdb","obtained":"external_ids"}');
  INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES
    ('${LA('mini-a')}','name','Mini A','{"source":"legacy"}'),('${TA(42)}','name','Mini A','{"source":"legacy"}');
  INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES
    ('film:tmdb:1','${LA('mini-a')}','actor',0),('film:tmdb:1','${TA(42)}','actor',1);
 `);
 return file;
}
{
 // Seed batch overload: an atomic idempotent batch rejected as overloaded retries identically and completes;
 // a record admitted before the stop (the 3000/57803 production shape, at fixture scale) is not re-admitted
 // by pass 1 but its missing facts are repaired by pass 2.
 const file=miniWorld();
 exec(file,`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${LA('mini-a')}','${LA('mini-a')}','letterboxd','${AT}','${AT}');`);
 const db=d1Standin(file);
 const delays=[];let batchCalls=0;
 const flaky={...db,prepare:db.prepare,batch:async statements=>{batchCalls++;if(batchCalls===1)throw Object.assign(new Error('D1 DB is overloaded. Too many resources consumed within a 10 second window.'),{status:503});if(batchCalls===2)throw new D1Error('write_uncertain','A write request answered HTTP 500; its outcome is unknown and it is not retried',{status:500});return db.batch(statements);}};
 const out=await Op.execute('seed',{binding:flaky,params:{operatorSha256:sha,at:AT},sleep:async ms=>{delays.push(ms);},now});
 assert.equal(out.missingAfter,0);
 assert.deepEqual(delays,[1000,2000],'the seed batch retried the explicit overload twice with backoff');
 assert.equal(out.seededBatches.length,1,'pass 1 seeded only the record with no person_record');
 assert.equal(out.seededBatches[0].records,1);
 assert.ok(out.repairedBatches.length>=1,'pass 2 repaired the pre-admitted record: '+JSON.stringify(out.repairedBatches));
 assert.equal(out.repairedBatches[0].claim,1,'the probe counted the pre-admitted record missing native claim');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM person_record_alias WHERE record_id='"+LA('mini-a')+"'")[0].n,1,'repair filled the missing alias');
 assert.ok(sql(file,"SELECT COUNT(*) n FROM film_person_credit_record WHERE record_id='"+LA('mini-a')+"' AND source='legacy'")[0].n===1,'repair filled the missing credit');
 // A non-transient batch failure is never retried: exactly one attempt, then the named stop.
 const file2=miniWorld();const db2=d1Standin(file2);
 let boomCalls=0;
 const boom={...db2,prepare:db2.prepare,batch:async()=>{boomCalls++;throw new Error('boom non-transient');}};
 await stop(Op.execute('seed',{binding:boom,params:{operatorSha256:sha,at:AT},sleep:async()=>{},now}),'seed_write_uncertain');
 assert.equal(boomCalls,1,'a non-overload batch failure stops after one attempt');
}
{
 // Merge/split writer commits are never retried automatically: an overload at the writer's commit stops the
 // run after exactly one batch attempt for that unit (the unit may be replayed by a rerun, never silently resent).
 const file=miniWorld();const db=d1Standin(file);
 await Op.execute('seed',{binding:db,params:{operatorSha256:sha,at:AT},sleep:async()=>{},now});
 let mergeAttempts=0;
 const overloaded={...db,prepare:db.prepare,batch:async statements=>{
  if(statements.some(statement=>String(statement.text||'').includes('INSERT INTO person_merge'))){mergeAttempts++;throw Object.assign(new Error('D1 DB is overloaded. Too many resources consumed within a 10 second window.'),{status:503});}
  return db.batch(statements);
 }};
 const error=await stop(Op.execute('run',{binding:overloaded,params:{operatorSha256:sha,at:AT},sleep:async()=>{},now}),'writer_refused');
 assert.equal(error.details.code,'film_person_unavailable');
 assert.equal(mergeAttempts,1,'the merge commit was attempted exactly once');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM person_merge")[0].n,0,'nothing committed');
}

{
 // A spaced Letterboxd slug is not a claimable key (KEY_FORMS): seed creates no claim for it, the plan settles
 // the record alone, and standalone validation against the original facts passes with no writes (the production
 // shape of the 08.12.2026 claims_parity pause, at fixture scale).
 const file=migrated();
 exec(file,`
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LA('Ana de Armas')}','actor/Ana de Armas',1,'${AT}');
  INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${LA('Ana de Armas')}',1,'${AT}');
  INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${LA('Ana de Armas')}','name','Ana de Armas','{"source":"legacy"}');
  INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:1','${LA('Ana de Armas')}','actor',0);
 `);
 const db=d1Standin(file);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'air762-spaced-'));
 await Op.execute('seed',{binding:db,params:{operatorSha256:sha,at:AT},sleep:async()=>{},now});
 assert.equal(sql(file,"SELECT COUNT(*) n FROM person_key_claim WHERE scheme='letterboxd_person'")[0].n,0,'no claim is stored for an invalid-form key');
 const run=await Op.execute('run',{binding:db,params:{operatorSha256:sha,at:AT,stateDir:dir},sleep:async()=>{},now});
 assert.equal(run.done,true);
 assert.equal(run.validation.ok,true);
 const batchesBefore=db.calls.batches;
 const check=await Op.execute('validate',{binding:db,params:{stateDir:dir},now});
 assert.equal(check.ok,true);
 assert.equal(check.factsComparison,'compared','validation compared against the original baseline facts');
 assert.equal(db.calls.batches,batchesBefore,'standalone validation sent no batch');
 fs.rmSync(dir,{recursive:true,force:true});
}

// the production wrapper composition on a stub binding (REST transport itself is proven by the 0058 operator test)
{
 const wrapped=await Op.runCanonicalPersonO2Production({argv:A('--target','iptv','--status'),deps:{binding:db,now}});
 assert.equal(wrapped.exit,0);
 assert.equal(wrapped.result.operation,'status');
 assert.equal(wrapped.result.writes,false);
}

fs.rmSync(stateDir,{recursive:true,force:true});
console.log('canonical-person-o2-production: ok');
