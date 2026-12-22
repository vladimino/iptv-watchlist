import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720: the numbered 0074 admission package (not applied anywhere). Offline scratch sqlite over the REAL chain: the file is the retired staged carrier VERBATIM behind one exact
// predecessor guard and one monotonic contract bump; it refuses a wrong predecessor, a duplicate and a partial apply before it creates an object, and the full chain reaches 74.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {populatedV73,rowsOf} from './events-0074-fixture.mjs';

const FILE='migrations/0074_event_generation_staging.sql';
const TEXT=fs.readFileSync(FILE,'utf8');
const CARRIER_BLOB='fdb8517f3bf2ad8ef2e975bc63af614f384ada72';
const blob=text=>{const bytes=Buffer.from(text,'utf8');return crypto.createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex');};
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});return r.status===0?null:r.stderr.trim().split('\n').pop();};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects=file=>sql(file,"SELECT name FROM sqlite_master WHERE name LIKE 'event_stage%' OR name IN ('event_ref_stage_count','event_source_stage_count','event_record_stage_seal') ORDER BY name").map(row=>row.name);

// 1. the carrier section is the retired staged file byte for byte, and nothing else is rewritten
{
 const start=TEXT.indexOf('-- ==== carrier migrations/staged/event-generation-staging.sql '+CARRIER_BLOB);
 assert.ok(start>0,'the carrier section marker is present');
 const body=TEXT.slice(TEXT.indexOf('\n',start)+1,TEXT.lastIndexOf('\nUPDATE schema_contract'));
 assert.equal(blob(body),CARRIER_BLOB,'the carrier bytes equal the pinned staged blob');
 assert.equal((TEXT.match(/UPDATE schema_contract/g)||[]).length,1,'exactly one contract bump');
 assert.match(TEXT,/version = 74,[\s\S]*WHERE id = 1 AND version = 73;\s*$/,'the one bump is 73 to 74 and the last statement');
 assert.ok(!fs.existsSync('migrations/staged/event-generation-staging.sql'),'the staged carrier is retired');
}

// 2. the chain through 0074 (0075 follows it): the contract is 74, the staging objects exist and are EMPTY
{
 const file=migrated(74);
 assert.equal(version(file),74);
 assert.equal(objects(file).length,9);
 assert.equal(Number(sql(file,'SELECT COUNT(*) AS n FROM event_stage')[0].n),0);
 assert.equal(Number(sql(file,'SELECT COUNT(*) AS n FROM schema_contract')[0].n),1);
}

// 3. a complete 73 accepts it once; the second apply is refused whole; the contract never goes down
{
 const file=migrated(73);
 assert.equal(version(file),73);
 assert.equal(exec(file,TEXT),null);
 assert.equal(version(file),74);
 const again=exec(file,TEXT);
 assert.ok(again&&/schema_contract|CHECK|UNIQUE|constraint/i.test(again),'a duplicate apply is refused: '+again);
 assert.equal(version(file),74);
 assert.equal(objects(file).length,9,'the refused duplicate changed nothing');
}

// 4. wrong predecessors refuse before any object is created
for(const base of [72,71,59]){
 const file=migrated(base);
 const refused=exec(file,TEXT);
 assert.ok(refused,'v'+base+' refuses: no staging may follow an incomplete predecessor');
 assert.equal(objects(file).length,0,'v'+base+' created no object');
 assert.equal(version(file),base);
}

// 5. a partial predecessor (one staging object already present) refuses and leaves the schema exactly as it was
{
 const file=migrated(73);
 assert.equal(exec(file,'CREATE TABLE event_stage (x INTEGER);'),null);
 const refused=exec(file,TEXT);
 assert.ok(refused,'a partial staging refuses');
 assert.deepEqual(objects(file),['event_stage']);
 assert.equal(version(file),73);
}

// 6. populated production-shaped predecessor (Events authority r2/0, imported Events with children, sources and registered legacy keys): every retained row is identical across the apply
{
 const file=await populatedV73();
 const before=rowsOf(file),marker=sql(file,'SELECT * FROM event_authority'),sequence=sql(file,"SELECT * FROM sqlite_sequence WHERE name = 'event_record'");
 assert.deepEqual([before.event_record.length,before.event_ref.length,before.event_source.length,before.event_legacy_key.length],[2,3,3,2],'a representative populated fixture, not an empty table');
 assert.deepEqual(marker.map(row=>[row.mode,row.generation]),[['r2',0]],'the production pre-C2 marker');
 assert.equal(exec(file,TEXT),null);
 assert.deepEqual(rowsOf(file),before,'every retained Event, child, source and legacy key is exactly identical');
 assert.deepEqual(sql(file,'SELECT * FROM event_authority'),marker,'the r2/0 marker is preserved');
 assert.deepEqual(sql(file,"SELECT * FROM sqlite_sequence WHERE name = 'event_record'"),sequence,'the Event counter is untouched');
 assert.equal(version(file),74);
 assert.match(sql(file,'SELECT note FROM schema_contract WHERE id=1')[0].note,/Schema v74/);
}
console.log('events-0074-package: ok');
