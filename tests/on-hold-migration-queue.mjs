import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-770: the active migration chain and the on-hold queue. Offline scratch sqlite only.
// The Watchlist handoff, acknowledgement and canonical repair-outcome files (formerly 0058-0060) and the Catalog Enrichment episode file (formerly 0061) are not applied anywhere and are not part of the active chain. They live in
// migrations/on-hold byte-for-byte, reserve no number, and no runtime probe takes a higher schema_contract.version as proof that any of their objects exists.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Ack from '../src/watchlist-discovery-ack.js';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';
import {migrationHead} from './migration-head.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const blob=bytes=>createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex');

// the active chain: unique, contiguous numbers; nothing of the on-hold queue in it
const active=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.deepEqual(active.map(name=>Number(name.slice(0,4))),active.map((_,i)=>i+1),'the active chain is contiguous from 0001 with one file per number');
assert.equal(active[56],'0057_event_publication.sql','the active chain reaches 0057; a later legitimate migration (Person S1 takes 0058) may extend it');
assert.ok(active.length>=57);
assert.equal(active.find(name=>/catalog_enrichment_episode/.test(name)),'0088_catalog_enrichment_episode.sql','the revised episode schema is numbered 0088 in the active chain; on-hold 0061 stays history');

// 0057 is byte-identical to the file applied and pinned by the window manifest
const pin57=Op.V56_MANIFEST.find(item=>item.version===57);
const bytes57=fs.readFileSync('migrations/0057_event_publication.sql');
assert.equal(sha256(bytes57),pin57.sha256);assert.equal(blob(bytes57),pin57.blob);

// the on-hold queue: exactly these files, with the bytes, blobs and hashes they had as 0058-0061
const HOLD={
 '0058_watchlist_discovery_handoff.sql':{blob:'6fc1e3d178af68f1e48c839dc491a448517998de',sha256:'e2168bd4c5a06b1986dd56d009177edfeb275f5dd5a0bebcc4a6cb8713d73203'},
 '0059_watchlist_discovery_ack.sql':{blob:'e2d1960d41e831f9920d6cc4b9cbdbf7446d130b',sha256:'eb15776841527fa3eea06537da7e26c48e207a54a5ef5257cfc24c6caa0bcd41'},
 '0060_canonical_producer_repair_outcome.sql':{blob:'9d7bf4e6528b728177d5db020f01e4c80a7193ab',sha256:'3d71c59084251cedf00afea0221c26ea222a002c05d77f7b55585c55200c3592'},
 '0061_catalog_enrichment_episode.sql':{blob:'c17389d4b6f057d770d81bf8b5596f43443cee86',sha256:'b7940b30d01b26dced48898cb6eed657ef2ef17d2d3034b23c4a81e51a02e12a'},
};
const held=fs.readdirSync('migrations/on-hold').filter(name=>name.endsWith('.sql')).sort();
assert.deepEqual(held,Object.keys(HOLD).sort());
const readme=fs.readFileSync('migrations/on-hold/README.md','utf8');
for(const [name,pin] of Object.entries(HOLD)){
 const bytes=fs.readFileSync('migrations/on-hold/'+name);
 assert.equal(sha256(bytes),pin.sha256,name+' sha256');assert.equal(blob(bytes),pin.blob,name+' git blob');
 assert.ok(readme.includes(name)&&readme.includes(pin.sha256)&&readme.includes(pin.blob),name+' is recorded in the on-hold README with its original provenance');
}
for(const word of ['AIR-770','AIR-743','AIR-710','AIR-738','reserves no number','next free number'])assert.ok(readme.includes(word),'README names '+word);

// no active path reads, applies or discovers the on-hold directory
for(const file of ['scripts/d1-migration-window-production.mjs','scripts/d1-migration-window-reference.mjs','tests/prediction-d1-flow-lib.mjs','tests/migration-head.mjs']){
 assert.ok(!fs.readFileSync(file,'utf8').includes('on-hold'),file+' does not discover the on-hold queue');
}
assert.ok(Op.V56_MANIFEST.every(item=>!item.file.includes('on-hold')));
assert.deepEqual(Op.V56_MANIFEST.map(item=>item.version),[57]);
assert.equal(Op.V56_END,57);assert.deepEqual(Op.V56_TARGETS,[57]);

// The held files are still outside the chain. Their Watchlist objects are absent on the predecessor (v75) and present only because the
// owner-assigned 0076 admission rebuilt them; a higher version on a database that does not have the objects is still the inert state.
const predecessor=migrated(75);
assert.deepEqual(sql(predecessor,"SELECT name FROM sqlite_master WHERE name LIKE 'watchlist_discovery_%'"),[]);
const admitted=migrated();
assert.equal(Number(sql(admitted,'SELECT version FROM schema_contract WHERE id=1')[0].version),migrationHead());
assert.equal(sql(admitted,"SELECT mode FROM watchlist_discovery_wake WHERE id=1")[0].mode,'off');
assert.equal(sql(admitted,"SELECT COUNT(*) n FROM pragma_table_info('canonical_producer_unit_result') WHERE name IN ('resolved_target','repair_outcome_id')")[0].n,0);
assert.equal(sql(admitted,"SELECT COUNT(*) n FROM pragma_table_info('canonical_producer_outcome') WHERE name='n_recovered_sources'")[0].n,0);

// The Watchlist promotion proves the wake capability by its objects. A higher schema_contract.version proves nothing; a partial install fails closed.
const T='2026-12-04T10:00:00.000Z',NOW=Date.parse(T);
const films=n=>Array.from({length:n},(_,i)=>({id:'lb'+i,title:'Film '+i,year:2001+i,url:'https://letterboxd.com/film/film-'+i+'/'}));
const publishOn=async(file,n)=>{
 sql(file,"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1");
 if(sql(file,"SELECT COUNT(*) n FROM sqlite_master WHERE name='watchlist_listing_capability'")[0].n===1&&sql(file,'SELECT COUNT(*) n FROM watchlist_listing_capability')[0].n===0)sql(file,POST_G1_CAPTURE_SQL); // production after G1: the batch also inserts the capture row
 return Watchlist.publishSnapshot(d1Standin(file),films(n),{scanId:'scan-'+n,observedAt:T,runId:'run-'+n,slotKey:'20261204-1000'},{now:NOW});
};
{
 const file=migrated(75);
 const out=await publishOn(file,3);
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.equal(sql(file,"SELECT COUNT(*) n FROM watchlist_effect WHERE effect='discovery_handoff'")[0].n,0);
}
{
 const file=migrated(75);
 sql(file,'UPDATE schema_contract SET version=99 WHERE id=1');
 const out=await publishOn(file,2);
 assert.equal(out.ok,true,'a higher version without the wake objects is the proven inert state: '+JSON.stringify(out));
 assert.equal(sql(file,"SELECT COUNT(*) n FROM watchlist_effect WHERE effect='discovery_handoff'")[0].n,0,'no capture, no handoff effect');
}
for(const statements of [
 ['CREATE TABLE watchlist_discovery_wake (id INTEGER PRIMARY KEY, mode TEXT, generation INTEGER)'],
 ['CREATE TABLE watchlist_discovery_wake (id INTEGER PRIMARY KEY, mode TEXT, generation INTEGER)',"INSERT INTO watchlist_discovery_wake VALUES (1,'capture',1)"],
 ['CREATE VIEW watchlist_discovery_wake_forward AS SELECT 1 AS x'],
 // Same names, wrong kinds: a table plus two same-name views is not the wake capability.
 ['CREATE TABLE watchlist_discovery_wake (id INTEGER PRIMARY KEY, mode TEXT, generation INTEGER)',"INSERT INTO watchlist_discovery_wake VALUES (1,'capture',1)",'CREATE VIEW watchlist_discovery_wake_forward AS SELECT 1 AS x','CREATE VIEW watchlist_discovery_wake_no_delete AS SELECT 1 AS x'],
 // Right kinds, wrong attached table.
 ['CREATE TABLE watchlist_discovery_wake (id INTEGER PRIMARY KEY, mode TEXT, generation INTEGER)',"INSERT INTO watchlist_discovery_wake VALUES (1,'capture',1)",'CREATE TABLE other_t (id INTEGER)','CREATE TRIGGER watchlist_discovery_wake_forward BEFORE UPDATE ON other_t BEGIN SELECT 1; END','CREATE TRIGGER watchlist_discovery_wake_no_delete BEFORE DELETE ON other_t BEGIN SELECT 1; END'],
]){
 const file=migrated(75);
 sql(file,'UPDATE schema_contract SET version=99 WHERE id=1');
 for(const statement of statements)sql(file,statement);
 const before=sql(file,'SELECT version FROM watchlist_current')[0].version;
 const out=await publishOn(file,2);
 assert.deepEqual(out,{ok:false,reason:'unavailable'},'a partial wake install fails closed');
 assert.equal(sql(file,'SELECT version FROM watchlist_current')[0].version,before,'nothing was promoted');
}
{
 // A complete, correctly shaped wake is read as present.
 const file=migrated(75);
 sql(file,'UPDATE schema_contract SET version=99 WHERE id=1');
 for(const statement of ['CREATE TABLE watchlist_discovery_wake (id INTEGER PRIMARY KEY, mode TEXT, generation INTEGER)',"INSERT INTO watchlist_discovery_wake VALUES (1,'off',0)",'CREATE TRIGGER watchlist_discovery_wake_forward BEFORE UPDATE ON watchlist_discovery_wake BEGIN SELECT 1; END','CREATE TRIGGER watchlist_discovery_wake_no_delete BEFORE DELETE ON watchlist_discovery_wake BEGIN SELECT 1; END'])sql(file,statement);
 assert.equal(Watchlist.wakeObjectsExact(sql(file,"SELECT type,name,tbl_name FROM sqlite_master WHERE name LIKE 'watchlist_discovery_wake%'")),true);
}
{
 // Wake catalogue answered without a results array: publish fails closed, nothing promoted.
 const file=migrated(75);
 sql(file,"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1");
 sql(file,POST_G1_CAPTURE_SQL); // production after G1: the batch also inserts the capture row
 const real=d1Standin(file);
 const wrapped=new Proxy(real,{get:(target,key)=>key==='prepare'?text=>/FROM sqlite_master WHERE name IN \('watchlist_discovery_wake'/.test(text)?{all:async()=>({}),bind(){return this;},first:async()=>null}:target.prepare(text):target[key]});
 const before=sql(file,'SELECT version FROM watchlist_current')[0].version;
 const out=await Watchlist.publishSnapshot(wrapped,films(2),{scanId:'scan-m',observedAt:T,runId:'run-m',slotKey:'20261204-1000'},{now:NOW});
 assert.deepEqual(out,{ok:false,reason:'unavailable'});
 assert.equal(sql(file,'SELECT version FROM watchlist_current')[0].version,before);
}
// A catalogue read without an actual results array is neither presence nor absence.
for(const answer of [{},{results:null},undefined]){
 const db={prepare:()=>({bind(){return this;},first:async()=>null,all:async()=>answer})};
 assert.equal((await Ack.readAckSchema(db)).ok,false,'ack: malformed catalogue result fails closed');
}
// The acknowledgement capability is object-based too: a higher version with every object absent is inert (no refusal), the held writers do nothing and add nothing.
{
 const file=migrated(75);
 sql(file,'UPDATE schema_contract SET version=99 WHERE id=1');
 assert.deepEqual(await Ack.readAckSchema(d1Standin(file)),{ok:true,present:false},'v99 with no acknowledgement object is the proven inert state');
 const out=await Ack.acknowledgeChange(d1Standin(file),{snapshotId:'s',kind:'added',lid:'l',version:1,state:'pending',dueAt:T,programmeGeneration:'g'},{});
 assert.deepEqual(out,{ok:false,reason:'absent'});
 assert.deepEqual(sql(file,"SELECT name FROM sqlite_master WHERE name LIKE 'watchlist_discovery_%'"),[],'no held object is created');
 // partial or wrong-shape objects fail closed
 for(const statements of [
  ['CREATE TABLE watchlist_discovery_ack (id INTEGER PRIMARY KEY)'],
  ['CREATE TABLE watchlist_discovery_ack (id INTEGER PRIMARY KEY)','CREATE TABLE watchlist_discovery_watermark (id INTEGER PRIMARY KEY)'],
  ['CREATE VIEW watchlist_discovery_ack AS SELECT 1 AS x'],
 ]){
  const partial=migrated(75);
  sql(partial,'UPDATE schema_contract SET version=99 WHERE id=1');
  for(const statement of statements)sql(partial,statement);
  assert.deepEqual(await Ack.readAckSchema(d1Standin(partial)),{ok:false,reason:'malformed'});
 }
}
console.log('on-hold migration queue: active chain, held bytes, object-based wake probe');
