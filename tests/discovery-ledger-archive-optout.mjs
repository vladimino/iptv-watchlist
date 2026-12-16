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

const seen=[];
let watch=true;
const env={DB:d1Standin(file,{onQuery:sql=>{if(watch&&ARCHIVE_SQL.includes(sql))seen.push(sql);}}),BUCKET:new MemoryBucket(),epgPin:{authority:'d1',programmeRunId:RUN},TMDB_REQUEST_INTERVAL_MS:0};
const worker=loadWorker();
worker.DiscoveryAuthority=Authority;
worker.fetch=async()=>new Response(JSON.stringify({results:[]}),{status:200,headers:{'Content-Type':'application/json'}});
const chunkLease=await Authority.acquireLease(env,{programmeRunId:RUN});
env.discoveryLease=chunkLease.lease;
const result=await worker.resolveDiscoveryChunk(env,{films:[]},1,chunkLease.lease);
assert.equal(seen.length,0,'resolveDiscoveryChunk through Worker loadJSON issues none of the three archive counts');
const resolverArchiveStatements=seen.length;
assert.equal(result.paged,true);
assert.equal(result.programmeRunId,RUN);
assert.equal(result.itemCount,1);
assert.equal(typeof result.selectAfter,'string');
watch=false;
const descriptor=await vm.runInContext('loadJSON',worker)(env,'epg/discovery-latest.json');
const expected={source:'d1',d1:{archiveOnlyRows:1,unreferencedRows:1,segmentRows:1}};
assert.deepEqual(descriptor.archive,expected);
assert.equal(descriptor.itemCount>1||descriptor.paged===true||Array.isArray(descriptor.items),true);
const status=await Authority.streamActiveLedger(env,()=>{});
assert.deepEqual(status.archive,expected);
assert.equal(status.itemCount,1);
assert.equal(status.programmeRunId,RUN);
// AIR-946 O4a follow-up: the opt-out also reaches a whole-document read (at or under READ_CAP) and a ledger above READ_CAP read without a descriptor. Without the option nothing changes.
const loadJSON=vm.runInContext('loadJSON',worker);
const without=(doc)=>{const {archive,...rest}=doc;return rest;};
const dropSeen=()=>{seen.length=0;};
watch=true;dropSeen();
const whole=await loadJSON(env,'epg/discovery-latest.json',{archiveCounts:false});
assert.equal(seen.length,0,'a whole-document read with archiveCounts:false issues none of the three archive counts');
assert.equal(whole.archive,null,'a skipped answer is null, never zero');
assert.equal(Array.isArray(whole.items),true);
assert.equal(whole.items.length,1);
const wholeDefault=await loadJSON(env,'epg/discovery-latest.json');
assert.equal(seen.length,3,'the default whole-document read still issues the three archive counts');
assert.deepEqual(wholeDefault.archive,expected);
assert.deepEqual(without(whole),without(wholeDefault),'rows, run, mode and shape are the same with and without the opt-out');
dropSeen();
const statusAgain=await Authority.streamActiveLedger(env,()=>{});
assert.equal(seen.length,3,'streamActiveLedger keeps the exact counts: the opt-out does not reach the status walk');
assert.deepEqual(statusAgain.archive,expected);
// Malformed payload: the same refusal with and without the opt-out, and no archive statement is read before it.
sqlText("UPDATE discovery_observation SET payload_json='{' WHERE source_key='active' AND observation_key='obs-1'");
const refusal=async options=>{try{await loadJSON(env,'epg/discovery-latest.json',options);return null;}catch(error){return error.code||error.message;}};
dropSeen();
const malformedOptOut=await refusal({archiveCounts:false}),malformedDefault=await refusal(undefined);
assert.equal(malformedOptOut,malformedDefault,'malformed payload fails the same way with the opt-out');
assert.ok(malformedOptOut,'a malformed payload is refused');
sqlText("UPDATE discovery_observation SET payload_json='{\"title\":\"Film\"}' WHERE source_key='active' AND observation_key='obs-1'");
// Above READ_CAP, without a descriptor: paged, no rows, archive null with the opt-out and the exact counts without it.
sqlText("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000) INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, payload_json) SELECT 'active','big-'||i,'active','run-opt','film','Film',1990,'',0,1,'{\"title\":\"Film\"}' FROM n");
dropSeen();
const bigOptOut=await loadJSON(env,'epg/discovery-latest.json',{archiveCounts:false});
assert.equal(seen.length,0,'a ledger above READ_CAP read with archiveCounts:false issues none of the three archive counts');
assert.equal(bigOptOut.paged,true);
assert.equal(bigOptOut.items,null);
assert.equal(bigOptOut.archive,null);
assert.equal(bigOptOut.itemCount,20001);
const bigDefault=await loadJSON(env,'epg/discovery-latest.json');
assert.equal(seen.length,3,'the default read above READ_CAP still issues the three archive counts');
assert.deepEqual(bigDefault.archive,expected);
assert.deepEqual(without(bigOptOut),without(bigDefault));
watch=false;
console.log(JSON.stringify({resolverArchiveStatements,defaultArchive:descriptor.archive,statusArchive:status.archive,itemCount:result.itemCount,selectAfter:result.selectAfter}));
console.log('discovery-ledger-archive-optout: ok');
