import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-946 O4a. The two real live-ledger reads of interrupted Discovery recovery (recoveryLateVeto, interruptedRecoveryFacts), run through the Worker loadJSON on a D1 stand-in, A/B against the same source without the archiveCounts:false opt-out. Offline, statements not billed rows.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const ARCHIVE_SQL=[
 "SELECT COUNT(*) AS n FROM discovery_observation WHERE residence='archive' AND observation_key NOT IN (SELECT observation_key FROM discovery_observation WHERE residence='active')",
 "SELECT COUNT(*) AS n FROM discovery_observation WHERE residence='unreferenced'",
 "SELECT COUNT(*) AS n FROM discovery_segment WHERE residence='archive'",
];
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-ledger-archive-optout-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
const file=path.join(root,'ledger.sqlite');
const applied=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});
if(applied.status!==0)throw new Error(applied.stderr||'migration failed');
const setupDb=d1Standin(file);
setupDb.sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
const setup={DB:setupDb,BUCKET:new MemoryBucket()};
const lease=await Authority.acquireLease(setup,{programmeRunId:null});
const RUN='run-opt';
const hotStart=Date.now()+3600000;
const item={key:'obs-1',title:'Film',normalizedTitle:'film',year:1990,durations:[100],shows:[{channelId:'c',channel:'C',start:hotStart,end:hotStart+1000}],seenInLatestSnapshot:true,lastAiring:hotStart};
await Authority.ingestLedger(setup,{programmeRunId:RUN,handoff:true,lease:lease.lease,items:(async function*(){yield item;})()});
await Authority.releaseLease(setup,lease.lease);
const sqlText=text=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);};
sqlText("INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, payload_json) VALUES ('archive:run-opt:1:obs-1','obs-1','archive','run-opt','film','Film',1990,'',0,1,'{\"title\":\"Film\"}')");
sqlText("INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, payload_json) VALUES ('archive:run-opt:1:old','old','archive','run-opt','old','Old',1991,'',0,1,'{\"title\":\"Old\"}')");
sqlText("INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, payload_json) VALUES ('unreferenced:old','loose','unreferenced','run-opt','loose','Loose',1992,'',0,1,'{\"title\":\"Loose\"}')");
sqlText("INSERT INTO discovery_segment (source_key, programme_run_id, residence, r2_key, content_sha256, item_count) VALUES ('segment-1','run-opt','archive','epg/discovery-archive/v1/segments/000/a.json','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1)");

const SQL_TS=/\d{4}-\d\d-\d\dT[\d:.]+Z/g;
const COUNT_SQL="SELECT COUNT(*) AS n FROM discovery_observation WHERE source_key='active' AND residence='active'";
const log=[];let fail=null,trigger=null,fired=0;
const BUCKET=new MemoryBucket();
const env={DB:d1Standin(file,{onQuery:sql=>{log.push(sql);if(fail&&fail(sql)){fired++;throw new Error('injected');}if(trigger&&sql===COUNT_SQL){const run=trigger;trigger=null;fired++;sqlText(run);}},onBatch:batch=>{log.push(...batch.map(item=>item.text));}}),BUCKET,TMDB_REQUEST_INTERVAL_MS:0};
const src=fs.readFileSync('src/discovery.js','utf8');
assert.equal((src.match(/discovery-latest\.json',\{archiveCounts:false,item:\(\)=>null\}/g)||[]).length,2,'exactly the two recovery callers carry the opt-out');
assert.equal(/descriptor:true/.test(src.slice(src.indexOf('async function recoveryLateVeto'),src.indexOf('function assessInterruptedRecovery'))),false,'recovery callers never use descriptor:true');
const make=transform=>{const w=loadWorker(transform);w.DiscoveryAuthority=Authority;return w;};
const A=make(text=>text.replaceAll("{archiveCounts:false,item:()=>null}","{item:()=>null}")),B=make();
const plain=v=>v===undefined?v:JSON.parse(JSON.stringify(v));
const NOW=Date.parse('2026-12-16T12:00:00.000Z');
const put=(key,value)=>BUCKET.put(key,JSON.stringify(value));
await put('sync.json',{stage:'complete'});await put('programme.json',{runId:RUN});await put('epg/published-generation.json',{phase:'published',programmeRunId:RUN});
const rec={stage:'paused',reason:'interrupted',at:'2026-12-16T11:00:00.000Z',hopId:'hop-1',remainingChunks:3,programmeRunId:RUN,interruptions:1,retryAt:null,nextCatchUpAt:null};
sqlText("UPDATE discovery_status SET programme_run_id='"+RUN+"', payload_json='"+JSON.stringify({hopId:'hop-1',programmeRunId:RUN,checkpoint:'cheap_pass',startedAt:'2026-12-16T10:59:00.000Z'})+"' WHERE id=1");
const archiveOnly=sql=>ARCHIVE_SQL.includes(sql);
const call=async(w,name,record)=>{
 log.length=0;fired=0;
 const fn=vm.runInContext(name==='veto'?'recoveryLateVeto':'interruptedRecoveryFacts',w);
 let out;
 try{out=plain(await (name==='veto'?fn(env,record):fn(env,{now:NOW,current:record,lease:null,published:RUN,programmeRunId:RUN,admission:null})));}catch(error){out={thrown:error.code||error.message};}
 return {out,archive:log.filter(archiveOnly).length,rest:log.filter(sql=>!archiveOnly(sql)).map(sql=>sql.replace(SQL_TS,'<ts>')),fired};
};
// A/B on the same state: every outcome and every non-archive statement (text with its binds, in order) is equal; only the archive statements differ, 3 per ledger read in A and none in B.
const ab=async(name,label,record=rec,expectedArchiveA=3)=>{
 const a=await call(A,name,record),b=await call(B,name,record);
 assert.deepEqual(b.out,a.out,label+' ['+name+']: outcome A==B');
 assert.deepEqual(b.rest,a.rest,label+' ['+name+']: non-archive statements and binds A==B');
 assert.equal(b.archive,0,label+' ['+name+']: B issues no archive statement');
 assert.equal(a.archive,expectedArchiveA,label+' ['+name+']: A issues '+expectedArchiveA+' archive statements');
 return {a,b};
};
const verdictOf=r=>({permit:r.permit,reason:r.reason,cause:r.cause,budget:r.budget,proof:r.proof});
// Positive control: a valid interrupted record with its own hop-marked cheap_pass status is eligible with the expected proof; the late veto is clear.
{
 const {b}=await ab('facts','eligible');
 assert.deepEqual(verdictOf(b.out),{permit:'eligible',reason:'eligible',cause:null,budget:3,proof:'cheap_pass'},JSON.stringify(b.out));
 const v=await ab('veto','eligible');
 assert.equal(v.b.out,null);
}
// Generation mismatch (the ledger names another run): same refusal.
{
 const other={...rec,programmeRunId:'run-x'};
 const f=await ab('facts','mismatch',other);assert.deepEqual(verdictOf(f.b.out),{permit:'refused',reason:'generation_mismatch',cause:'generation_mismatch',budget:null,proof:null});
 const v=await ab('veto','mismatch',other);assert.deepEqual(v.b.out,{cause:'generation_mismatch',transient:false});
}
// Malformed payload: both callers fail closed at their boundary, before any archive statement can matter.
sqlText("UPDATE discovery_observation SET payload_json='{' WHERE source_key='active' AND observation_key='obs-1'");
{
 const f=await ab('facts','malformed',rec,0);assert.equal(f.b.out.reason,'authority_unavailable',JSON.stringify(f.b.out));
 const v=await ab('veto','malformed',rec,0);assert.deepEqual(v.b.out,{cause:'authority_unavailable',transient:true});
}
sqlText("UPDATE discovery_observation SET payload_json='{\"title\":\"Film\"}' WHERE source_key='active' AND observation_key='obs-1'");
// Held marker and transfer loading (before the read) and mid-read drift (generation, programme, transfer epoch): the injected change really fires and the outer outcome is the same in A and B.
sqlText("UPDATE discovery_authority SET cutover='held' WHERE id=1");
{
 const f=await ab('facts','held',rec,0);assert.equal(f.b.out.reason,'authority_unavailable',JSON.stringify(f.b.out));
 const v=await ab('veto','held',rec,0);assert.deepEqual(v.b.out,{cause:'authority_unavailable',transient:true});
}
sqlText("UPDATE discovery_authority SET cutover='open' WHERE id=1");
sqlText("UPDATE discovery_transfer SET state='loading' WHERE id=1");
{
 const f=await ab('facts','loading',rec,0);assert.equal(f.b.out.reason,'authority_loading',JSON.stringify(f.b.out));
 const v=await ab('veto','loading',rec,0);assert.deepEqual(v.b.out,{cause:'authority_unavailable',transient:true});
}
sqlText("UPDATE discovery_transfer SET state='idle' WHERE id=1");
const drifts={generation:["UPDATE discovery_authority SET generation=generation+1 WHERE id=1","UPDATE discovery_authority SET generation=generation-1 WHERE id=1"],programme:["UPDATE discovery_authority SET programme_run_id='run-other' WHERE id=1","UPDATE discovery_authority SET programme_run_id='run-opt' WHERE id=1"],transferEpoch:["UPDATE discovery_transfer SET batches=batches+1 WHERE id=1","UPDATE discovery_transfer SET batches=batches-1 WHERE id=1"]};
for(const [name,[apply,undo]] of Object.entries(drifts)){
 for(const caller of ['facts','veto']){
  const outs=[];
  for(const w of [A,B]){
   trigger=apply;const r=await call(w,caller,rec);trigger=null;sqlText(undo);
   assert.equal(r.fired,1,name+' drift fired during the read ['+caller+']');
   outs.push(r);
  }
  assert.deepEqual(outs[1].out,outs[0].out,name+' drift: same outcome A/B ['+caller+']');
  assert.deepEqual(outs[1].rest,outs[0].rest,name+' drift: same non-archive statements A/B ['+caller+']');
  if(caller==='veto')assert.deepEqual(outs[1].out,{cause:'authority_unavailable',transient:true},name+' drift fails closed at the late-veto boundary');
  else assert.equal(outs[1].out.reason,'authority_unavailable',name+' drift fails closed at the facts boundary: '+JSON.stringify(outs[1].out));
 }
}
// Fault injection. An isolated archive COUNT failure refuses A (the archive answer is consumed by nobody, yet read) and never happens in B; a non-archive failure refuses both.
for(const caller of ['facts','veto']){
 fail=archiveOnly;
 const a=await call(A,caller,rec),b=await call(B,caller,rec);
 fail=null;
 assert.ok(a.fired>=1,'the archive failure fired in A ['+caller+']');
 assert.equal(b.fired,0,'the archive failure never occurs in B ['+caller+']');
 const clean=await call(B,caller,rec);
 assert.deepEqual(b.out,clean.out,'B is unaffected by the armed archive failure ['+caller+']');
 if(caller==='veto'){assert.deepEqual(a.out,{cause:'authority_unavailable',transient:true},'A refuses on the archive failure');assert.equal(b.out,null);}
 else{assert.equal(a.out.reason,'authority_unavailable');assert.equal(b.out.permit,'eligible');}
 fail=sql=>sql===COUNT_SQL;
 const a2=await call(A,caller,rec),b2=await call(B,caller,rec);
 fail=null;
 assert.ok(a2.fired>=1&&b2.fired>=1,'the non-archive failure fired in both ['+caller+']');
 for(const r of [a2,b2])assert.ok(caller==='veto'?r.out?.cause==='authority_unavailable':r.out?.reason==='authority_unavailable','a non-archive failure still refuses ['+caller+']: '+JSON.stringify(r.out));
}
// R2 parity: no D1 binding (stand-in opt-in) reads the R2 document; the facts and the late veto are the same A/B.
{
 const r2={BUCKET:new MemoryBucket(),DISCOVERY_DB_OPTIONAL:'standin',TMDB_REQUEST_INTERVAL_MS:0};
 await r2.BUCKET.put('sync.json',JSON.stringify({stage:'complete'}));await r2.BUCKET.put('programme.json',JSON.stringify({runId:RUN}));await r2.BUCKET.put('epg/published-generation.json',JSON.stringify({phase:'published',programmeRunId:RUN}));
 await r2.BUCKET.put('epg/discovery-latest.json',JSON.stringify({programmeRunId:RUN,items:[{key:'r2-a',title:'A',shows:[]},{key:'r2-b',title:'B',shows:[]}]}));
 await r2.BUCKET.put('epg/discovery-status.json',JSON.stringify({hopId:'hop-1',programmeRunId:RUN,checkpoint:'cheap_pass'}));
 const out=async(w,name)=>plain(await (name==='veto'?vm.runInContext('recoveryLateVeto',w)(r2,rec):vm.runInContext('interruptedRecoveryFacts',w)(r2,{now:NOW,current:rec,lease:null,published:RUN,programmeRunId:RUN,admission:null})));
 for(const name of ['facts','veto']){const a=await out(A,name),b=await out(B,name);assert.deepEqual(b,a,'R2 outcome A==B ['+name+']');}
 assert.equal(r2.DB,undefined);
}
console.log('ok discovery recovery archive opt-out');
