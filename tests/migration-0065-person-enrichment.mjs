import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-756 (ADR 0236 card S5): migration 0065, the inert Person Enrichment scope, state and signals. Offline scratch sqlite only: nothing here calls Cloudflare, TMDB, Workers AI or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M63=fs.readFileSync('migrations/0065_person_enrichment.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const result=run(file,text);if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const dump=file=>{const result=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
let copies=0;
const copyOf=file=>{const target=file.replace(/\.sqlite$/,'-c'+(copies++)+'.sqlite');fs.copyFileSync(file,target);return target;};
const fails=(file,text,pattern,label)=>{const result=run(file,text);assert.notEqual(result.status,0,label+' must fail');assert.match(String(result.stderr),pattern,label);};
const AT='2026-12-05T10:00:00.000Z';
const NOW="strftime('%Y-%m-%dT%H:%M:%fZ','now')";

// ---- refusals leave the database unchanged ----
const v64=migrated(64);
assert.equal(version(v64),64);
const refuse=(file,label)=>{const before=dump(file),result=run(file,M63);assert.notEqual(result.status,0,label+' aborts');assert.equal(dump(file),before,label+' leaves the database unchanged');};
refuse(copyOf(migrated(61)),'version 61');
for(const [label,statement] of [
 ['missing contract','DELETE FROM schema_contract;'],
 ['state table name taken','CREATE TABLE person_enrichment_state (x INTEGER);'],
 ['trigger name taken','CREATE TRIGGER person_enrichment_merge BEFORE INSERT ON film FOR EACH ROW BEGIN SELECT 1; END;'],
 ['scratch name taken','CREATE TABLE enrichment_signal_old (x INTEGER);'],
 ['version 64 already','DROP TRIGGER schema_contract_no_downgrade;UPDATE schema_contract SET version=64 WHERE id=1;'],
]){const file=copyOf(v64);exec(file,statement);refuse(file,label);}

// ---- a populated v64 -> v65 step: every row, order and trigger of the rebuilt tables is kept ----
const seeded=copyOf(v64);
exec(seeded,`
INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:1',1,'${AT}'),('film:tmdb:2',1,'${AT}');
INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,bootstrap_cursor,revision,updated_at) VALUES
 ('rated',1,1,'${AT}','done',NULL,2,'${AT}'),('discovery',1,0,NULL,'none',NULL,1,'${AT}'),('c3a',0,0,NULL,'none',NULL,1,'${AT}');
INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');
INSERT INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) VALUES ('film:tmdb:1','rated','${AT}','k1'),('film:tmdb:2','discovery','${AT}','k2');
INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,updated_at) VALUES
 ('film:tmdb:1','film','*',0,'active','check_anchors','live',0,'${AT}','${AT}'),('film:tmdb:2','film','*',0,'active','check_anchors','history',1,'${AT}','${AT}');
INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_digest,cause_ref,armed_at,attempts,last_error,retry_at) VALUES
 ('admitted','tmdb:1','rated','',3,2,'pending',NULL,'film_rated_admission','${AT}',2,'consume_failed','2026-12-05T11:00:00.000Z'),
 ('source_changed','film:tmdb:1','tmdb','core',1,1,'consumed','${'a'.repeat(64)}','language_upgrade','${AT}',0,NULL,NULL),
 ('admitted','tmdb:2','discovery','',1,0,'staged',NULL,'resolver:run','${AT}',0,NULL,NULL);
`);
const rowsOf=(file,table,order)=>sql(file,'SELECT * FROM '+table+' ORDER BY '+order);
const before={scope:rowsOf(seeded,'catalog_enrichment_scope','scope'),signal:rowsOf(seeded,'enrichment_signal','kind,subject,source,part'),control:rowsOf(seeded,'catalog_enrichment_control','id'),member:rowsOf(seeded,'catalog_enrichment_member','film_id,scope'),state:rowsOf(seeded,'catalog_enrichment_state','film_id,part,source,slot')};
exec(seeded,M63);
assert.equal(version(seeded),65);
assert.deepEqual(rowsOf(seeded,'catalog_enrichment_scope','scope'),before.scope,'scope rows are copied as they were');
assert.deepEqual(rowsOf(seeded,'enrichment_signal','kind,subject,source,part'),before.signal,'every inbox row (state, versions, retry, error, digest) is copied as it was');
assert.deepEqual(rowsOf(seeded,'catalog_enrichment_control','id'),before.control,'the copy does not move the control generation or revision');
assert.deepEqual(rowsOf(seeded,'catalog_enrichment_member','film_id,scope'),before.member);
assert.deepEqual(rowsOf(seeded,'catalog_enrichment_state','film_id,part,source,slot'),before.state,'the copy releases or holds no Film row');
assert.equal(sql(seeded,'SELECT COUNT(*) n FROM person_enrichment_state')[0].n,0,'the Person state is created empty');
assert.equal(sql(seeded,"SELECT COUNT(*) n FROM catalog_enrichment_scope WHERE scope='person'")[0].n,0,'no person scope row exists: the scope is not activated');
assert.notEqual(run(seeded,'UPDATE schema_contract SET version=64 WHERE id=1;').status,0,'no downgrade');
refuse(copyOf(seeded),'second apply');

// ---- the rebuilt CHECKs ----
{
 const file=copyOf(seeded);
 exec(file,"INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',0,0,1,'"+AT+"');");
 assert.equal(sql(file,"SELECT activated,enabled FROM catalog_enrichment_scope WHERE scope='person'")[0].activated,0);
 fails(file,"INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('bogus',0,0,1,'"+AT+"');",/CHECK constraint/,'an unknown scope');
 fails(file,"INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('c3b',0,1,1,'"+AT+"');",/CHECK constraint/,'enabled needs activated');
 for(const kind of ['person_admitted','person_changed','admitted','anchor_changed','source_changed','protection_released'])exec(file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('"+kind+"','x:"+kind+"','','',1,'pending','"+AT+"');");
 fails(file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_other','x','','',1,'pending','"+AT+"');",/CHECK constraint/,'an unknown signal kind');
 // the seven scope triggers of 0047 are back: delete refused, activated is permanent, an enable change fences the control generation
 fails(file,"DELETE FROM catalog_enrichment_scope WHERE scope='rated';",/catalog_enrichment_scope_no_delete/,'scope delete');
 fails(file,"UPDATE catalog_enrichment_scope SET activated=0 WHERE scope='rated';",/catalog_enrichment_scope_activated_once/,'activated reset');
 exec(file,"UPDATE catalog_enrichment_scope SET enabled=0,revision=revision+1,updated_at='"+AT+"' WHERE scope='rated';");
 assert.equal(sql(file,'SELECT generation FROM catalog_enrichment_control WHERE id=1')[0].generation,9,'a scope change fences the control generation');
 assert.equal(sql(file,"SELECT held FROM catalog_enrichment_state WHERE film_id='film:tmdb:1' AND part='film'")[0].held,1,'disabling the only enabled scope of a Film holds its rows');
 exec(file,"UPDATE catalog_enrichment_scope SET enabled=1,revision=revision+1,updated_at='"+AT+"' WHERE scope='rated';");
 assert.equal(sql(file,"SELECT held FROM catalog_enrichment_state WHERE film_id='film:tmdb:1' AND part='film'")[0].held,0,'enabling releases them');
 exec(file,"UPDATE catalog_enrichment_state SET held=1 WHERE film_id='film:tmdb:2'; INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:3',1,'"+AT+"');");
 exec(file,"INSERT INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) VALUES ('film:tmdb:2','rated','"+AT+"','k3');");
 assert.equal(sql(file,"SELECT held FROM catalog_enrichment_state WHERE film_id='film:tmdb:2'")[0].held,0,'the membership trigger of 0047 (a trigger of another table that names the scope table) still releases a Film');
 // the Film emitters still write the rebuilt inbox
 exec(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:3','tmdb','333',1,0);");
 assert.equal(sql(file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='anchor_changed' AND subject='film:tmdb:3'")[0].n,1,'the 0047 anchor emitter still writes the inbox');
}

// ---- the Person state: constraints and access paths ----
{
 const file=copyOf(seeded);
 exec(file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/1','tmdb_actor/1',1,'"+AT+"');");
 const row=(part,source,status,extra='')=>"INSERT INTO person_enrichment_state (person_id,part,source,status,cohort,due_since,updated_at"+(extra?','+extra.split('=')[0]:'')+") VALUES ('person:tmdb_actor/1','"+part+"','"+source+"','"+status+"','history','"+AT+"','"+AT+"'"+(extra?','+extra.split('=')[1]:'')+");";
 exec(file,row('person','*','active','reason='+"'check_membership'")+row('name','tmdb','due')+row('name','wikidata','complete')+row('name','ai','due')+row('portrait','tmdb','due'));
 fails(file,row('person','tmdb','active'),/CHECK constraint/,'a Person row has source *');
 fails(file,row('name','*','due'),/CHECK constraint/,'a work part has a real source');
 fails(file,row('name','tmdb','active'),/CHECK constraint/,'a work part is never active');
 fails(file,row('person','*','due'),/CHECK constraint/,'a Person row is active or complete');
 fails(file,"INSERT INTO person_enrichment_state (person_id,part,source,status,cohort,due_since,updated_at) VALUES ('person:tmdb_actor/1','name','letterboxd','due','history','"+AT+"','"+AT+"');",/CHECK constraint/,'an unknown source');
 fails(file,"INSERT INTO person_enrichment_state (person_id,part,source,status,cohort,due_since,updated_at) VALUES ('person:tmdb_actor/1','name','tmdb','due','history','"+AT+"','"+AT+"');",/UNIQUE|PRIMARY KEY/,'one row per (person, part, source)');
 fails(file,"INSERT INTO person_enrichment_state (person_id,part,source,status,cohort,due_since,updated_at) VALUES ('person:nobody','name','wikidata','due','history','"+AT+"','"+AT+"');",/FOREIGN KEY/,'a Person that exists');
 fails(file,"INSERT INTO person_enrichment_state (person_id,part,source,status,cohort,due_since,updated_at) VALUES ('person:tmdb_actor/1','portrait','wikidata','due','bogus','"+AT+"','"+AT+"');",/CHECK constraint/,'cohorts are live, new and history');
 const plan=query=>exec(file,'EXPLAIN QUERY PLAN '+query).replace(/\n/g,' | ');
 const runnable=plan("SELECT person_id,part,source FROM person_enrichment_state WHERE cohort='history' AND part<>'person' AND status IN ('due','deferred_repair') AND COALESCE(retry_at,'')<='2026-12-05T10:00:00.000Z' AND (COALESCE(retry_at,''),due_since,person_id,part,source)>('','','','','') ORDER BY COALESCE(retry_at,''),due_since,person_id,part,source LIMIT 50");
 assert.match(runnable,/person_enrichment_state_runnable/,'the due selection reads its partial index: '+runnable);
 assert.doesNotMatch(runnable,/SCAN person_enrichment_state(?! USING)/,'and never scans the table: '+runnable);
 const membership=plan("SELECT person_id FROM person_enrichment_state WHERE cohort='live' AND part='person' AND status='active' AND reason='check_membership' ORDER BY COALESCE(retry_at,''),due_since,person_id LIMIT 50");
 assert.match(membership,/person_enrichment_state_membership/,'the membership check reads its partial index: '+membership);
 const recheck=plan("SELECT person_id FROM person_enrichment_state WHERE recheck_at IS NOT NULL AND status IN ('complete','complete_with_gaps') AND recheck_at<='2026-12-05T10:00:00.000Z' ORDER BY recheck_at,person_id,part,source LIMIT 50");
 assert.match(recheck,/person_enrichment_state_recheck/,'the recheck is a range over its index: '+recheck);
}

// ---- the gated emitters: nothing while the scope is not activated ----
const people=file=>exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/190','tmdb_actor/190',1,'"+AT+"'),('person:tmdb_director/190','tmdb_director/190',1,'"+AT+"'),('person:actor/ann','actor/ann',1,'"+AT+"');");
const signals=file=>sql(file,"SELECT kind,subject,version,state,cause_ref FROM enrichment_signal WHERE kind IN ('person_admitted','person_changed') ORDER BY kind,subject");
{
 const off=copyOf(seeded);
 const base=sql(off,'SELECT COUNT(*) n FROM enrichment_signal')[0].n;
 people(off);
 exec(off,"INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting) VALUES ('person:tmdb_actor/190','tmdb','190',1,0);INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_director/190','person:tmdb_actor/190','"+AT+"');");
 assert.equal(sql(off,'SELECT COUNT(*) n FROM enrichment_signal')[0].n,base,'with no person scope row no emitter writes a row');
 // a scope row that exists but is not activated is the same
 exec(off,"INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',0,0,1,'"+AT+"');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/bob','actor/bob',1,'"+AT+"');");
 assert.equal(sql(off,'SELECT COUNT(*) n FROM enrichment_signal')[0].n,base,'an inactive person scope row emits nothing either');
 assert.deepEqual(sql(off,'SELECT COUNT(*) n FROM person_enrichment_state'),[{n:0}],'no emitter writes Person state');

 const on=copyOf(seeded);
 exec(on,"INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,0,1,'"+AT+"');");
 people(on);
 assert.deepEqual(signals(on),[
  {kind:'person_admitted',subject:'person:actor/ann',version:1,state:'pending',cause_ref:'person'},
  {kind:'person_admitted',subject:'person:tmdb_actor/190',version:1,state:'pending',cause_ref:'person'},
  {kind:'person_admitted',subject:'person:tmdb_director/190',version:1,state:'pending',cause_ref:'person'},
 ],'a Person created emits person_admitted when the scope is activated');
 exec(on,"UPDATE person SET updated_at='2026-12-06T00:00:00.000Z' WHERE id='person:actor/ann';INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/ann','actor/ann',1,'"+AT+"') ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at;");
 assert.equal(signals(on).find(item=>item.subject==='person:actor/ann').version,1,'an update or an upsert of an existing Person is not an admission');
 exec(on,"INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting) VALUES ('person:actor/ann','letterboxd','ann',0,0),('person:actor/ann','wikidata','Q1',1,1);");
 assert.equal(signals(on).filter(item=>item.kind==='person_changed').length,0,'an untrusted or conflicting id is not a cause');
 exec(on,"INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting) VALUES ('person:tmdb_actor/190','tmdb','190',1,0);");
 assert.deepEqual(signals(on).filter(item=>item.kind==='person_changed'),[{kind:'person_changed',subject:'person:tmdb_actor/190',version:1,state:'pending',cause_ref:'person_external_id'}]);
 exec(on,"INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting) VALUES ('person:tmdb_actor/190','imdb','nm1',1,0);");
 assert.equal(signals(on).find(item=>item.kind==='person_changed').version,2,'a second cause coalesces into the same row and raises its version');
 exec(on,"UPDATE enrichment_signal SET state='consumed',acked_version=version;INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_director/190','person:tmdb_actor/190','"+AT+"');");
 assert.deepEqual(signals(on).filter(item=>item.kind==='person_changed').map(item=>[item.subject,item.state,item.cause_ref]),[['person:tmdb_actor/190','pending','person_redirect'],['person:tmdb_director/190','pending','person_redirect']],'a redirect signals both ends and re-arms a consumed row');
 // merge ledger and membership change (the shadow tables are writable only while the marker is d1/open)
  exec(on,"INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:actor/ann','person:actor/ann','letterboxd','"+AT+"','"+AT+"');UPDATE enrichment_signal SET state='consumed',acked_version=version;");
 exec(on,"UPDATE person_record SET person_id='person:tmdb_actor/190',updated_at='"+AT+"' WHERE record_id='person:actor/ann';");
 assert.deepEqual(signals(on).filter(item=>item.state==='pending').map(item=>[item.subject,item.cause_ref]),[['person:actor/ann','person_membership'],['person:tmdb_actor/190','person_membership']],'a membership change signals the Person a record leaves and the one it joins');
 exec(on,"UPDATE enrichment_signal SET state='consumed',acked_version=version;INSERT INTO person_merge (merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES ('m1','merge','person:tmdb_actor/190','same_key','"+'b'.repeat(64)+"','"+AT+"');");
 assert.deepEqual(signals(on).filter(item=>item.state==='pending').map(item=>[item.subject,item.cause_ref]),[['person:tmdb_actor/190','person_merge']]);
 assert.equal(sql(on,'SELECT COUNT(*) n FROM person_enrichment_state')[0].n,0,'the emitters write the inbox only, never Person state');
}

// ---- the chain: the Person schema does not depend on a held migration, and a later migration moves the version, not these objects ----
const chain=migrated();
assert.ok(version(chain)>=65);
assert.deepEqual(sql(chain,"SELECT name FROM sqlite_master WHERE name IN ('catalog_enrichment_episode_report','catalog_enrichment_episode_note')"),[],'no held episode object exists');
assert.deepEqual(sql(chain,"SELECT name FROM pragma_table_info('person_enrichment_state') WHERE name='film_id'"),[],'no film_id is overloaded');
console.log('migration 0065 person enrichment: ok');
