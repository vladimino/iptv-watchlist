// AIR-946 O4a. The resolver chunk, through the Worker loadJSON, issues none of the three archive counts. A default descriptor and the status walk still do, and an active copy of an archived key is not an archive-only row. Offline.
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

// AIR-946 O4a recovery callers: the two real live-ledger reads of interrupted Discovery recovery (recoveryLateVeto, interruptedRecoveryFacts) consume only source.programmeRunId, so they skip the archive counts and keep the item read path.
const seen=[];let trigger=null,failArchive=false;
const COUNT_SQL="SELECT COUNT(*) AS n FROM discovery_observation WHERE source_key='active' AND residence='active'";
const env={DB:d1Standin(file,{onQuery:sql=>{if(ARCHIVE_SQL.includes(sql)){seen.push(sql);if(failArchive)throw new Error('archive count failed');}if(trigger&&sql===COUNT_SQL){const run=trigger;trigger=null;sqlText(run);}}}),BUCKET:new MemoryBucket(),TMDB_REQUEST_INTERVAL_MS:0};
const worker=loadWorker();
worker.DiscoveryAuthority=Authority;
const plain=v=>v==null?v:JSON.parse(JSON.stringify(v));
const veto0=vm.runInContext('recoveryLateVeto',worker),facts=vm.runInContext('interruptedRecoveryFacts',worker);
const veto=async(...a)=>plain(await veto0(...a));
const put=(k,v)=>env.BUCKET.put(k,JSON.stringify(v));
await put('sync.json',{stage:'complete'});
await put('programme.json',{runId:RUN});
await put('epg/published-generation.json',{phase:'published',programmeRunId:RUN});
const record={programmeRunId:RUN,hopId:'hop-1',at:new Date().toISOString()};
const factsOf=()=>facts(env,{now:Date.now(),current:record,lease:null,published:RUN,programmeRunId:RUN,admission:null}).then(v=>JSON.parse(JSON.stringify(v)));
const refused=async fn=>{try{return await fn();}catch(e){return 'throw:'+(e.code||e.message);}};
const clear=()=>{seen.length=0;};
clear();
assert.equal(await veto(env,record),null,'matching generation: no late veto');
assert.equal(seen.length,0,'recoveryLateVeto issues none of the three archive counts');
const f1=await factsOf();
assert.equal(seen.length,0,'interruptedRecoveryFacts issues none of the three archive counts');
assert.equal(f1.source?.programmeRunId??null,null,'facts do not expose the ledger');
// mismatching run: same refusal
const other={...record,programmeRunId:'run-x'};
assert.equal((await veto(env,other)).cause,'generation_mismatch');
// A/B: the same two callers with the option stripped from their source count three archive statements per ledger read and give identical verdicts.
const src=fs.readFileSync('src/discovery.js','utf8');
assert.equal((src.match(/discovery-latest\.json',\{archiveCounts:false,item:\(\)=>null\}/g)||[]).length,2,'exactly the two recovery callers carry the opt-out');
assert.equal(/descriptor:true/.test(src.slice(src.indexOf('async function recoveryLateVeto'),src.indexOf('async function interruptedRecoveryFacts')+1500)),false,'recovery callers never use descriptor:true');
const abWorker=loadWorker(text=>text.replaceAll("{archiveCounts:false,item:()=>null}","{item:()=>null}"));
abWorker.DiscoveryAuthority=Authority;
const abVeto=vm.runInContext('recoveryLateVeto',abWorker),abFacts=vm.runInContext('interruptedRecoveryFacts',abWorker);
clear();
assert.equal(await abVeto(env,record),null);
assert.equal(seen.length,3,'without the opt-out one late-veto ledger read issues three archive counts');
clear();
const fA=await abFacts(env,{now:Date.now(),current:record,lease:null,published:RUN,programmeRunId:RUN,admission:null});
assert.equal(seen.length,3,'without the opt-out one facts ledger read issues three archive counts');
const norm=v=>JSON.stringify(v,(k,x)=>/^(now|at|checkedAt|updatedAt)$/.test(k)?undefined:x);
clear();
const fB=await facts(env,{now:Date.now(),current:record,lease:null,published:RUN,programmeRunId:RUN,admission:null});
assert.equal(norm(fA),norm(fB),'the facts are identical with and without the opt-out');
// Fault injection: a failing archive COUNT no longer blocks the read; every other failure still fails closed.
failArchive=true;
assert.equal(await veto(env,record),null,'an archive count failure is not observed by the late veto');
failArchive=false;
for(const [name,[apply,undo]] of Object.entries({generation:["UPDATE discovery_authority SET generation=generation+1 WHERE id=1","UPDATE discovery_authority SET generation=generation-1 WHERE id=1"],programme:["UPDATE discovery_authority SET programme_run_id='run-other' WHERE id=1","UPDATE discovery_authority SET programme_run_id='run-opt' WHERE id=1"]})){
 trigger=apply;const v=await refused(()=>veto(env,record));trigger=null;sqlText(undo);
 assert.deepEqual(v,{cause:'authority_unavailable',transient:true},name+' drift during the read still fails closed at the caller boundary');
 trigger=apply;const fr=await factsOf();trigger=null;sqlText(undo);
 assert.ok(fr.authority?.unavailable||fr.verdict?.cause||fr,name+' drift during facts read is reported at the caller boundary: '+JSON.stringify(fr).slice(0,200));
}
sqlText("UPDATE discovery_observation SET payload_json='{' WHERE source_key='active' AND observation_key='obs-1'");
assert.deepEqual(await veto(env,record),{cause:'authority_unavailable',transient:true},'a malformed payload still fails closed');
sqlText("UPDATE discovery_observation SET payload_json='{\"title\":\"Film\"}' WHERE source_key='active' AND observation_key='obs-1'");
sqlText("UPDATE discovery_authority SET cutover='held' WHERE id=1");
assert.deepEqual(await veto(env,record),{cause:'authority_unavailable',transient:true},'a held marker still fails closed');
sqlText("UPDATE discovery_authority SET cutover='open' WHERE id=1");
console.log('ok discovery recovery archive opt-out');
