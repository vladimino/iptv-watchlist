// AIR-946 O4a. The resolver descriptor does not count archive rows. The default descriptor and the status walk still do. Offline, no production access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-ledger-archive-optout-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
const file=path.join(root,'ledger.sqlite');
const applied=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});
if(applied.status!==0)throw new Error(applied.stderr||'migration failed');
const ARCHIVE=/residence='archive'|residence='unreferenced'|discovery_segment/;
function open(onQuery){
 const db=d1Standin(file,{onQuery});
 db.sql("UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='run-opt', published_programme_run_id='run-opt', generation=1 WHERE id=1");
 db.sql("UPDATE discovery_transfer SET state='committed', programme_run_id='run-opt', batches=1 WHERE id=1");
 db.sql("INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) VALUES ('active','obs-1','active','run-opt','t','T',1990,'',0,1,NULL,NULL,'{\"title\":\"T\"}')");
 db.sql("INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) VALUES ('archive:run-opt:1:old','old','archive','run-opt','o','O',1991,'',0,1,NULL,NULL,'{\"title\":\"O\"}')");
 return db;
}
const seen=[];
const db=open(sql=>{if(ARCHIVE.test(sql))seen.push(sql);});
const env={DB:db};
const skipped=await Authority.routeRead(env,'epg/discovery-latest.json',{descriptor:true,archiveCounts:false});
assert.equal(skipped.value.paged,true);
assert.equal(skipped.value.programmeRunId,'run-opt');
assert.equal(skipped.value.itemCount,1);
assert.equal(skipped.value.items,null);
assert.equal(skipped.value.archive,null);
assert.equal(seen.length,0,'the resolver descriptor issues no archive count');
const full=await Authority.routeRead(env,'epg/discovery-latest.json',{descriptor:true});
assert.deepEqual(full.value.archive,{source:'d1',d1:{archiveOnlyRows:1,unreferencedRows:0,segmentRows:0}});
assert.equal(seen.length,3);
const walked=await Authority.streamActiveLedger(env,()=>{});
assert.equal(walked.archive.d1.archiveOnlyRows,1);
assert.match(fs.readFileSync('src/discovery.js','utf8'),/descriptor:true,archiveCounts:false/);
console.log('discovery-ledger-archive-optout: ok');
