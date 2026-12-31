// AIR-752 (ADR 0236 card S1): migration 0058 (inert Canonical Person schema) and the dormant repositories of src/canonical-person-store.js.
// Offline scratch sqlite only: nothing here calls Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';

const M58=fs.readFileSync('migrations/0058_canonical_person.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const result=run(file,text);if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const dump=file=>{const result=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
let copies=0;
const copyOf=file=>{const target=file.replace(/\.sqlite$/,'-c'+(copies++)+'.sqlite');fs.copyFileSync(file,target);return target;};
const AT='2026-12-03T10:00:00.000Z';
const fails=(file,text,pattern,label)=>{const result=run(file,text);assert.notEqual(result.status,0,label+' must fail');assert.match(String(result.stderr),pattern,label);};

// ---- the migration: refusals, inertness, legacy duplicates ----
const v57=migrated(57);
assert.equal(version(v57),57);
const refuse=(file,label)=>{const before=dump(file),result=run(file,M58);assert.notEqual(result.status,0,label+' aborts');assert.equal(dump(file),before,label+' leaves the database unchanged');};
refuse(copyOf(migrated(56)),'version 56');
for(const [label,statement] of [
 ['missing contract','DELETE FROM schema_contract;'],
 ['name taken','CREATE TABLE person_record (x INTEGER);'],
 ['trigger name taken','CREATE TRIGGER person_merge_probe BEFORE INSERT ON film FOR EACH ROW BEGIN SELECT 1; END;'],
 ['version 58 already','UPDATE schema_contract SET version=58 WHERE id=1;'],
]){const file=copyOf(v57);if(label!=='version 58 already')exec(file,statement);else exec(file,'DROP TRIGGER schema_contract_no_downgrade;'+statement);refuse(file,label);}

// Legacy duplicates and the shapes the legacy schema already allows: the same trusted TMDB id on two Person rows, a human under two roles and two sources.
const seeded=copyOf(v57);
exec(seeded,`
INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:1',1,'${AT}'),('film:tmdb:2',1,'${AT}');
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES
 ('person:tmdb_actor/190','tmdb_actor/190',1,'${AT}'),('person:tmdb_director/190','tmdb_director/190',1,'${AT}'),
 ('person:actor/ann','actor/ann',1,'${AT}'),('person:director/ann','director/ann',1,'${AT}'),('person:actor/dup','actor/dup',1,'${AT}');
INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
 ('person:tmdb_actor/190','tmdb','190',1,0,NULL),('person:tmdb_director/190','tmdb','190',1,0,NULL),
 ('person:actor/ann','letterboxd','ann',1,0,NULL),('person:actor/dup','tmdb','190',1,0,NULL);
INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('person:actor/ann','name','Ann',NULL);
INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:1','person:tmdb_actor/190','actor',0);
`);
const legacyBefore=sql(seeded,"SELECT (SELECT COUNT(*) FROM person) p,(SELECT COUNT(*) FROM person_external_id) e,(SELECT COUNT(*) FROM person_alias) a,(SELECT COUNT(*) FROM film_person_credit) c")[0];
const legacyDump=sql(seeded,'SELECT * FROM person_external_id ORDER BY person_id,scheme,value');
exec(seeded,M58);
assert.equal(version(seeded),58,'three legacy persons sharing one trusted key do not make the inert migration inapplicable');
// A real v57 to v58 step: every capability of the held migrations (watchlist handoff/ack, repair outcome, catalog enrichment episode) stays absent, and the Person schema does not depend on any of them.
{
 const held=['watchlist_effect_v58','watchlist_discovery_wake','watchlist_discovery_ack','watchlist_discovery_watermark','canonical_producer_outcome_v60','catalog_enrichment_episode_note','catalog_enrichment_episode_report','catalog_enrichment_attempt_gen','catalog_enrichment_tick_emission_frozen'];
 assert.deepEqual(sql(seeded,"SELECT name FROM sqlite_master WHERE name IN ("+held.map(name=>"'"+name+"'").join(',')+")"),[],'no held capability exists after v57 to v58');
 assert.deepEqual(sql(seeded,"SELECT name FROM pragma_table_info('projection_run') WHERE name IN ('attempt_gen','reporting_baseline_gen','last_closed_gen','boundary_through','boundary_revision')"),[],'no held projection_run column exists');
 assert.deepEqual(sql(seeded,"SELECT name FROM pragma_table_info('canonical_producer_unit_result') WHERE name IN ('resolved_target','repair_outcome_id')"),[],'no held repair column exists');
}
assert.deepEqual(sql(seeded,"SELECT (SELECT COUNT(*) FROM person) p,(SELECT COUNT(*) FROM person_external_id) e,(SELECT COUNT(*) FROM person_alias) a,(SELECT COUNT(*) FROM film_person_credit) c")[0],legacyBefore,'legacy rows are untouched');
assert.deepEqual(sql(seeded,'SELECT * FROM person_external_id ORDER BY person_id,scheme,value'),legacyDump);
for(const table of ['person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member'])assert.equal(sql(seeded,'SELECT COUNT(*) n FROM '+table)[0].n,0,table+' is created empty');
assert.deepEqual(sql(seeded,'SELECT mode,generation FROM canonical_person_authority'),[{mode:'legacy',generation:0}]);
assert.equal(sql(seeded,'SELECT ok FROM canonical_person_cas')[0].ok,1);
assert.notEqual(run(seeded,'UPDATE schema_contract SET version=57 WHERE id=1;').status,0,'no downgrade');
refuse(copyOf(seeded),'second apply');
// The existing schema still has no unique owner of a trusted Person key: nothing new constrains the legacy table.
assert.equal(sql(seeded,"SELECT COUNT(*) n FROM sqlite_master WHERE tbl_name='person_external_id' AND type='index' AND sql LIKE '%UNIQUE%'")[0].n,0);

// ---- the chain up to 0058 (the validation queries pin schema 58; a later migration moves the version, not the Person schema) ----
const chain=migrated(58);
assert.ok(Number(sql(chain,'SELECT version FROM schema_contract WHERE id=1')[0].version)>=58);
const validation=file=>Object.fromEntries(Object.entries(Store.VALIDATION_QUERIES).map(([key,query])=>[key,sql(file,query)[0].value]));
const clean=validation(copyOf(chain));
for(const [key,value] of Object.entries(Store.EXPECTED_VALIDATION))assert.equal(clean[key],value,'validation '+key);

// ---- a fixture database at the marker d1/open ----
const world=()=>{
 const file=copyOf(chain);
 exec(file,`
 UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
 UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
 INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:1',1,'${AT}'),('film:tmdb:2',1,'${AT}'),('film:tmdb:3',1,'${AT}');
 INSERT INTO person (id,role_id,contract_version,updated_at) VALUES
  ('person:tmdb_actor/190','tmdb_actor/190',1,'${AT}'),('person:tmdb_director/190','tmdb_director/190',1,'${AT}'),('person:tmdb_actor/191','tmdb_actor/191',1,'${AT}');
 `);
 return file;
};
const envOf=file=>({DB:d1Standin(file)});
const ev=(scheme,value,extra={})=>({scheme,value,trusted:true,source:'tmdb',obtained:'credit',observedAt:AT,...extra});
const write=(file,input)=>Store.writeRecordEvidence(envOf(file),{at:AT,...input});
const revision=(file,id)=>Number(sql(file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const count=(file,table,where='1=1')=>sql(file,`SELECT COUNT(*) n FROM ${table} WHERE ${where}`)[0].n;

// the inert schema is not writable at the other markers, and the authority has one switch, the mode (ADR 0242)
{
 const file=copyOf(chain);
 exec(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/190','tmdb_actor/190',1,'${AT}');`);
 fails(file,`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/190','person:tmdb_actor/190','tmdb','${AT}','${AT}');`,/canonical_person_marker/,'marker r2');
 assert.equal(count(file,'person_record'),0);
 await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb'}]}),error=>/film_person_(not_open|unavailable|route)|marker|authority/i.test(error.code||error.message)||error.code!==undefined,'a write at marker r2 does not reach the database');
 assert.equal(count(file,'person_record'),0);
}
{
 const file=world();
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 // ADR 0242: there is no claims switch. The claim is a derived shadow, written from the first writer batch while the mode is still `legacy`.
 assert.deepEqual(sql(file,'SELECT scheme,value,person_id FROM person_key_claim'),[{scheme:'tmdb_person',value:'190',person_id:'person:tmdb_actor/190'}],'the shadow claim exists before O3');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM pragma_table_info('canonical_person_authority') WHERE name='claims'")[0].n,0,'no independent claims column');
 fails(file,"UPDATE canonical_person_authority SET claims='enforce',generation=1;",/no such column/,'the claims switch is gone');
 fails(file,"UPDATE canonical_person_authority SET mode='canonical',generation=5;",/canonical_person_authority_transition/,'generation moves by one');
 fails(file,"UPDATE canonical_person_authority SET generation=1;",/canonical_person_authority_transition/,'a generation moves only with a mode change');
 fails(file,'DELETE FROM canonical_person_authority;',/canonical_person_authority_delete/,'marker is never deleted');
}

// ---- 1. a legitimate repeated trusted id of one human keeps its evidence (corroboration, never demoted) ----
{
 const file=world();
 const first=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 assert.deepEqual(first,{id:'person:tmdb_actor/190',revision:1,already:false});
 // The director record of the same human joins the Person (a merge membership change), and carries the same trusted key.
 exec(file,`UPDATE person_record SET person_id='person:tmdb_actor/190' WHERE record_id='person:tmdb_actor/190';
  INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_director/190','person:tmdb_actor/190','tmdb','${AT}','${AT}');`);
 const second=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:1,records:[{recordId:'person:tmdb_director/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 assert.equal(second.revision,2);
 assert.deepEqual(sql(file,"SELECT record_id,trusted,conflicting FROM person_record_external_id ORDER BY record_id"),[{record_id:'person:tmdb_actor/190',trusted:1,conflicting:0},{record_id:'person:tmdb_director/190',trusted:1,conflicting:0}],'both rows of the one human stay trusted');
 // The same call replayed changes nothing and does not bump.
 const replay=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:2,records:[{recordId:'person:tmdb_director/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 assert.deepEqual(replay,{id:'person:tmdb_actor/190',revision:2,already:true});
 assert.equal(revision(file,'person:tmdb_actor/190'),2);
 assert.deepEqual(sql(file,'SELECT scheme,value,person_id FROM person_key_claim'),[{scheme:'tmdb_person',value:'190',person_id:'person:tmdb_actor/190'}],'the shadow claim of the native key belongs to the Person holding its records, whatever the mode');
}

// ---- 2/3. native first (ADR 0242): a native key is the identity of its source record, a bridge row only proposes, a rejection is per row ----
{
 const A='person:tmdb_actor/190',B='person:tmdb_actor/191';
 const file=world();
 const claims=()=>sql(file,'SELECT scheme,value,person_id FROM person_key_claim ORDER BY scheme,value');
 await write(file,{personId:A,expectedRevision:0,records:[{recordId:A,source:'tmdb',externalIds:[ev('tmdb_person','190'),ev('imdb_nm','nm0000246')]}]});
 // The failure class of ADR 0242: a bridge on record B (native 191) wrongly asserts tmdb_person 190, trusted and not yet rejected. Legacy mode admits it (inert: nothing is refused yet).
 await write(file,{personId:B,expectedRevision:0,records:[{recordId:B,source:'tmdb',externalIds:[ev('tmdb_person','191'),ev('tmdb_person','190',{obtained:'bridge'})]}]});
 assert.equal(count(file,'person_record_external_id',"scheme='tmdb_person' AND value='190'"),2,'raw assertions are kept');
 assert.deepEqual(claims(),[{scheme:'imdb_nm',value:'nm0000246',person_id:A},{scheme:'tmdb_person',value:'190',person_id:A},{scheme:'tmdb_person',value:'191',person_id:B}],'native first: direct tmdb_person 190 resolves to A at all times, the bridge on B takes no part');
 // The schema agrees with the writer: B can never take the claim of 190, and A's claim is the only native holder.
 fails(file,"DELETE FROM person_key_claim WHERE value='190'; INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('tmdb_person','190','"+B+"',9);",/person_key_claim_evidence/,'a bridge holder cannot take a native key');
 // A bridge-only key held trusted by two Persons has competing plausible targets: no claim until a merge makes them one, and the schema refuses a direct claim.
 await write(file,{personId:B,expectedRevision:revision(file,B),records:[{recordId:B,source:'tmdb',externalIds:[ev('imdb_nm','nm0000246',{obtained:'bridge'})]}]});
 assert.equal(count(file,'person_key_claim',"scheme='imdb_nm'"),0,'two Persons hold the bridge-only key: no claim');
 fails(file,"INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('imdb_nm','nm0000246','"+A+"',9);",/person_key_claim_evidence/,'two holders of a bridge-only key');
 // The wrong bridge rows are rejected PER ROW: the claim of the other rows and the native claim are untouched, and nothing else about the key changes.
 await write(file,{personId:B,expectedRevision:revision(file,B),records:[{recordId:B,source:'tmdb',externalIds:[ev('tmdb_person','190',{obtained:'bridge',conflicting:true,observedAt:AT}),ev('imdb_nm','nm0000246',{obtained:'bridge',conflicting:true,observedAt:AT})]}]});
 assert.deepEqual(sql(file,"SELECT record_id,trusted,conflicting FROM person_record_external_id WHERE (scheme='tmdb_person' AND value='190') OR scheme='imdb_nm' ORDER BY record_id,scheme"),[{record_id:A,trusted:1,conflicting:0},{record_id:A,trusted:1,conflicting:0},{record_id:B,trusted:0,conflicting:1},{record_id:B,trusted:0,conflicting:1}],'only the two named rows are rejected');
 assert.deepEqual(claims(),[{scheme:'imdb_nm',value:'nm0000246',person_id:A},{scheme:'tmdb_person',value:'190',person_id:A},{scheme:'tmdb_person',value:'191',person_id:B}],'a rejected row removes nothing and the bridge-only key now maps to the one remaining holder');
 // A native row is fixed: the writer refuses to store it untrusted or rejected, and the schema refuses the same for any statement.
 for(const flags of [{trusted:false},{conflicting:true,observedAt:AT}])await assert.rejects(()=>write(file,{personId:A,expectedRevision:revision(file,A),records:[{recordId:A,source:'tmdb',externalIds:[ev('tmdb_person','190',flags)]}]}),error=>error.code==='person_native_key_fixed','a writer cannot distrust or reject a native row');
 fails(file,"UPDATE person_record_external_id SET trusted=0 WHERE record_id='"+A+"' AND scheme='tmdb_person';",/person_native_key_fixed/,'schema: distrust of a native row');
 fails(file,"UPDATE person_record_external_id SET conflicting=1 WHERE record_id='"+A+"' AND scheme='tmdb_person';",/person_native_key_fixed/,'schema: rejection of a native row');
 fails(file,"INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('"+B+"','"+B+"','tmdb_person','191',0,0,'x','credit','"+AT+"');",/person_native_key_fixed|UNIQUE/,'schema: an untrusted native row');
 // Native status comes from the record id alone: the JavaScript function, the claim SQL and the trigger SQL agree on a table of ids.
 for(const [id,key] of [['person:tmdb_actor/190',['tmdb_person','190']],['person:tmdb_director/190',['tmdb_person','190']],['person:actor/ann',['letterboxd_person','ann']],['person:director/ann',['letterboxd_person','ann']],['person:role/ann',null],['person:h/0123456789abcdef01234567',null],['person:tmdb_actor/',null],['person:actors/ann',null]]){
  const derived=Store.nativeKeyOf(id);assert.deepEqual(derived?[derived.scheme,derived.value]:null,key,id);
  for(const [scheme,value] of [['tmdb_person','190'],['letterboxd_person','ann'],['imdb_nm','nm0000246'],['tmdb_person','191']]){
   const viaSql=sql(file,"SELECT CASE WHEN "+Store.nativeSql('x')+" THEN 1 ELSE 0 END n FROM (SELECT '"+id+"' AS record_id,'"+scheme+"' AS scheme,'"+value+"' AS value) x")[0].n===1;
   assert.equal(viaSql,Store.isNativeRow(id,scheme,value),'SQL and JavaScript agree: '+id+' '+scheme+':'+value);
  }
 }
 // The O3-like flip (a test fixture, not a writer): ONE mode change, no claim is created or changed by it.
 const claimsBefore=JSON.stringify(sql(file,'SELECT * FROM person_key_claim ORDER BY scheme,value'));
 exec(file,"UPDATE canonical_person_authority SET mode='canonical',generation=1;");
 assert.equal(JSON.stringify(sql(file,'SELECT * FROM person_key_claim ORDER BY scheme,value')),claimsBefore,'the flip creates no claim');
 // Only now are competing owners refused: a trusted row of a claimed key cannot be admitted to a second Person and nothing of its batch is written.
 const before=revision(file,B),rows=count(file,'person_record_external_id');
 await assert.rejects(()=>write(file,{personId:B,expectedRevision:before,records:[{recordId:B,source:'tmdb',externalIds:[ev('wikidata','Q1'),ev('imdb_nm','nm0000246',{obtained:'bridge'})]}]}),error=>error.code==='person_key_claim_conflict');
 assert.equal(count(file,'person_record_external_id'),rows,'the whole batch rolled back, the Wikidata row of the same call included');
 assert.equal(revision(file,B),before,'no revision bump');
 fails(file,"UPDATE person_key_claim SET person_id='"+B+"' WHERE scheme='tmdb_person' AND value='190';",/person_key_claim_immutable/,'a claim is not re-owned in place');
 // A rejected row of the claimed key stays admissible (it is evidence kept, not ownership).
 await write(file,{personId:B,expectedRevision:before,records:[{recordId:B,source:'tmdb',externalIds:[ev('imdb_nm','nm0000246',{obtained:'bridge',conflicting:true,observedAt:AT})]}]});
 exec(file,"UPDATE canonical_person_authority SET mode='legacy',generation=2;");
}
{
 // Lossless provenance and the per-row rejection of one assertion on a record that belongs to a merged Person.
 const file=world();
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 exec(file,`UPDATE person_record SET person_id='person:tmdb_actor/190' WHERE record_id='person:tmdb_actor/190';
  INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_director/190','person:tmdb_actor/190','tmdb','${AT}','${AT}');`);
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:revision(file,'person:tmdb_actor/190'),records:[{recordId:'person:tmdb_director/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 // The repository has no correction input (ADR 0242: a rejected row is never cleared by a write). It fails closed, with nothing written.
 {
  const stateOf=()=>JSON.stringify(sql(file,"SELECT record_id,scheme,value,trusted,conflicting,provenance_json FROM person_record_external_id ORDER BY record_id,scheme,value"));
  const snapshot=stateOf(),revNow=revision(file,'person:tmdb_actor/190');
  for(const shape of [[],[{scheme:'tmdb_person',value:'190',trusted:true,provenance:{reason:'owner review',source:'owner'}}]])await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:revNow,records:[{recordId:'person:tmdb_director/190',source:'tmdb',corrections:shape}]}),error=>error.code==='film_person_invalid','corrections are not part of the S1 contract');
  assert.equal(stateOf(),snapshot,'a refused write wrote nothing');assert.equal(revision(file,'person:tmdb_actor/190'),revNow);
 }
 // Lossless provenance and retry-stable conflict identity: the first observation (with its provenance), a conflict with distinct provenance, an ordinary refresh and a retry with a NEW execution time
 // all leave the evidence in the row's history, nothing is overwritten and a redelivery is idempotent.
 {
  const rec='person:tmdb_director/190',events=()=>sql(file,"SELECT json_extract(e.value,'$.type') t,e.value v FROM person_record_external_id r,json_each(r.provenance_json,'$.events') e WHERE r.record_id='"+rec+"' AND r.scheme='wikidata' AND r.value='Q190' ORDER BY e.key");
  const rv=()=>revision(file,'person:tmdb_actor/190'),at2='2026-12-09T09:00:00.000Z';
  await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',{provenance:{page:'first-seen'}})]}]});
  const doc=()=>JSON.parse(sql(file,"SELECT provenance_json p FROM person_record_external_id WHERE record_id='"+rec+"' AND scheme='wikidata' AND value='Q190'")[0].p);
  assert.deepEqual(doc().observation.provenance,{page:'first-seen'},'the first observation keeps its provenance');
  const conflict={conflicting:true,source:'letterboxd',observedAt:'2026-12-04T10:00:00.000Z',provenance:{disagrees:'letterboxd page names another person'}};
  assert.equal((await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict)]}]})).already,false);
  assert.deepEqual(events().map(row=>row.t),['conflict']);
  assert.deepEqual(JSON.parse(events()[0].v).provenance,conflict.provenance,'the conflict evidence is stored with its own provenance');
  assert.deepEqual(doc().observation.provenance,{page:'first-seen'},'the original observation is not overwritten by the conflict');
  // Retry/replan with a later execution time `at` and a fresh revision: the same source observation is the same event.
  assert.equal((await write(file,{at:at2,personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict)]}]})).already,true,'a retry with a new execution time is a no-op');
  assert.equal(events().length,1);
  // An ordinary refresh leaves the rejection and the history alone; a conflict without its source observation time is refused.
  assert.equal((await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190')]}]})).already,true);
  await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[{scheme:'wikidata',value:'Q190',trusted:false,conflicting:true,source:'tmdb'}]}]}),error=>error.code==='film_person_invalid','a conflict needs the source observation time');
  // A genuinely new conflict observation (another source or time) is a second event, both kept; the row stays rejected.
  const conflict2={...conflict,source:'tmdb',observedAt:'2026-12-05T10:00:00.000Z',provenance:{disagrees:'second dispute'}};
  await write(file,{at:at2,personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict2)]}]});
  assert.deepEqual(events().map(row=>row.t),['conflict','conflict']);
  assert.deepEqual(sql(file,"SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='"+rec+"' AND scheme='wikidata' AND value='Q190'"),[{trusted:0,conflicting:1}]);
  assert.equal((await write(file,{at:'2026-12-10T09:00:00.000Z',personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict2)]}]})).already,true,'the second conflict replays idempotently');
  assert.equal(events().length,2);
 }
}

// ---- 4. lossless credits, foreign keys, indexes and plans ----
{
 const file=world();
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',credits:[
  {filmId:'film:tmdb:1',role:'actor',source:'tmdb',sourceOrdinal:3,character:'Ann'},
  {filmId:'film:tmdb:1',role:'actor',source:'tmdb',sourceOrdinal:7,character:'Her double'},
  {filmId:'film:tmdb:2',role:'actor',source:'tmdb',sourceOrdinal:0},
  {filmId:'film:tmdb:1',role:'director',source:'tmdb',sourceOrdinal:0},
 ]}]});
 assert.deepEqual(sql(file,"SELECT role,source_ordinal,character FROM film_person_credit_record WHERE film_id='film:tmdb:1' ORDER BY role,source_ordinal"),[{role:'actor',source_ordinal:3,character:'Ann'},{role:'actor',source_ordinal:7,character:'Her double'},{role:'director',source_ordinal:0,character:null}],'two characters of one record in one film and role are two rows, original ordinals kept');
 // The same ordinal in one film and role by ANOTHER record is not a collision: ordinals are never rewritten.
 exec(file,`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_director/190','person:tmdb_actor/190','tmdb','${AT}','${AT}');`);
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:1,records:[{recordId:'person:tmdb_director/190',source:'tmdb',credits:[{filmId:'film:tmdb:1',role:'actor',source:'tmdb',sourceOrdinal:3,character:'Ann (dup)'}]}]});
 assert.equal(count(file,'film_person_credit_record',"film_id='film:tmdb:1' AND role='actor' AND source_ordinal=3"),2);
 // A replay of the same credits is a no-op; a later character fills a NULL, never overwrites.
 const keep=revision(file,'person:tmdb_actor/190');
 const again=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:keep,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',credits:[{filmId:'film:tmdb:1',role:'actor',source:'tmdb',sourceOrdinal:3,character:'Ann'}]}]});
 assert.equal(again.already,true);
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:keep,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',credits:[{filmId:'film:tmdb:2',role:'actor',source:'tmdb',sourceOrdinal:0,character:'Late character'},{filmId:'film:tmdb:1',role:'actor',source:'tmdb',sourceOrdinal:3,character:'Overwrite'}]}]});
 assert.deepEqual(sql(file,"SELECT character FROM film_person_credit_record WHERE record_id='person:tmdb_actor/190' AND source_ordinal IN (0,3) AND role='actor' ORDER BY film_id").map(row=>row.character),['Ann','Late character']);
 // Foreign keys: no credit for a missing Film, a missing record or a missing Person.
 fails(file,`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:missing','person:tmdb_actor/190','person:tmdb_actor/190','actor','tmdb',0,'${AT}');`,/FOREIGN KEY/,'missing Film');
 fails(file,`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:1','person:tmdb_actor/191','person:tmdb_actor/191','actor','tmdb',0,'${AT}');`,/FOREIGN KEY|person_record_membership/,'missing record');
 fails(file,`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:1','person:tmdb_actor/190','person:tmdb_actor/191','actor','tmdb',9,'${AT}');`,/person_record_membership/,'the denormalized person_id must equal the membership');
 fails(file,"UPDATE film_person_credit_record SET source_ordinal=99 WHERE source_ordinal=7;",/film_person_credit_record_immutable/,'ordinals are not rewritten');
 fails(file,"DELETE FROM person_record WHERE record_id='person:tmdb_actor/190';",/person_record_no_delete|FOREIGN KEY/,'a record is permanent');
 fails(file,"UPDATE person_record SET record_id='person:x/1' WHERE record_id='person:tmdb_actor/190';",/person_record_immutable|FOREIGN KEY/,'record_id never changes');
 // Index and plan: the reverse filmography and the film display are indexed, the evidence key lookup too.
 const plan=query=>exec(file,'EXPLAIN QUERY PLAN '+query+';').replace(/\s+/g,' ');
 assert.match(plan("SELECT DISTINCT film_id FROM film_person_credit_record WHERE person_id='person:tmdb_actor/190' AND role='actor' AND film_id>'film:' ORDER BY film_id LIMIT 50"),/USING (COVERING )?INDEX film_person_credit_record_by_person/,'reverse filmography is a keyset read over the person index');
 assert.match(plan("SELECT record_id FROM film_person_credit_record WHERE film_id='film:tmdb:1' AND role='actor' ORDER BY source_ordinal"),/INDEX film_person_credit_record_by_film|INDEX film_person_credit_record_by_rank|INDEX sqlite_autoindex_film_person_credit_record/,'film display');
 assert.match(plan("SELECT person_id FROM person_record_external_id WHERE scheme='tmdb_person' AND value='190'"),/INDEX (person_record_external_id_by_key|sqlite_autoindex)/,'claim recompute lookup');
 assert.doesNotMatch(plan("SELECT person_id FROM person_record_external_id WHERE scheme='tmdb_person' AND value='190'"),/SCAN person_record_external_id\b/,'no table scan');
 assert.match(plan("SELECT record_id FROM person_record WHERE person_id='person:tmdb_actor/190'"),/INDEX person_record_by_person/,'membership lookup');
 assert.match(plan("SELECT from_id FROM person_redirect WHERE to_person_id='person:tmdb_actor/190'"),/INDEX person_redirect_by_target/,'redirect by target');
}

// ---- redirect, ledger, aliases ----
{
 const file=world();
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',aliases:[{value:'Bruce Willis',type:'label',source:'tmdb',language:'en',observedAt:AT},{value:'Брюс Уиллис',type:'alias',source:'wikidata',language:'ru',observedAt:AT}]}]});
 assert.equal(count(file,'person_record_alias'),2);
 fails(file,`INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at) VALUES ('person:tmdb_actor/190','person:tmdb_actor/190','name','X','tmdb','RUS','alias','${AT}');`,/CHECK/,'language is a lowercase two-letter tag');
 exec(file,`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_director/190','person:tmdb_actor/190','${AT}');`);
 fails(file,`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/191','person:tmdb_actor/191','${AT}');`,/CHECK/,'no self redirect');
 const env=envOf(file);
 assert.deepEqual(await Store.resolvePersonId(env,'person:tmdb_director/190'),{id:'person:tmdb_actor/190',cycle:false,redirected:true});
 assert.deepEqual(await Store.resolvePersonId(env,'person:tmdb_actor/191'),{id:'person:tmdb_actor/191',cycle:false,redirected:false});
 exec(file,`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_director/190','person:tmdb_actor/190','tmdb','${AT}','${AT}');`);
 const digest='a'.repeat(64);
 exec(file,`INSERT INTO person_merge (merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES ('m1','merge','person:tmdb_actor/190','same_key','${digest}','${AT}');
  INSERT INTO person_merge_member (merge_id,record_id,from_person_id,to_person_id) VALUES ('m1','person:tmdb_director/190','person:tmdb_director/190','person:tmdb_actor/190');`);
 fails(file,"UPDATE person_merge SET basis='owner' WHERE merge_id='m1';",/person_merge_immutable/,'ledger rows are immutable');
 fails(file,"DELETE FROM person_merge WHERE merge_id='m1';",/person_merge_no_delete/,'ledger is append-only');
 fails(file,"UPDATE person_merge_member SET to_person_id='person:tmdb_actor/191';",/person_merge_member_immutable/,'members are immutable');
 fails(file,`INSERT INTO person_merge (merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES ('m2','split','person:tmdb_actor/190','owner','${digest}','${AT}');`,/CHECK/,'a split has the split basis');
 exec(file,`INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES ('m3','m1','split','person:tmdb_actor/190','split','${digest}','${AT}');
  UPDATE person_merge SET reverted_by='m3' WHERE merge_id='m1';`);
 fails(file,"UPDATE person_merge SET reverted_by='m1' WHERE merge_id='m1';",/person_merge_immutable|CHECK/,'reverted_by is written once');
}

// ---- atomicity, writer race, fence ----
{
 const file=world();
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 // A stale writer (revision read before another writer committed) re-plans: nothing is written.
 const rows=count(file,'person_record_external_id');
 await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('wikidata','Q3')]}]}),error=>error.code==='film_person_revision_conflict');
 assert.equal(count(file,'person_record_external_id'),rows);
 // Two writers read revision 1; one commits, the other fails and leaves no partial rows.
 const [a,b]=await Promise.allSettled([
  write(file,{personId:'person:tmdb_actor/190',expectedRevision:1,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',aliases:[{value:'A',type:'alias',source:'tmdb',observedAt:AT}]}]}),
  write(file,{personId:'person:tmdb_actor/190',expectedRevision:1,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',aliases:[{value:'B',type:'alias',source:'tmdb',observedAt:AT}]}]}),
 ]);
 assert.equal([a,b].filter(item=>item.status==='fulfilled').length,1,'exactly one writer wins the revision');
 assert.equal(count(file,'person_record_alias'),1,'the loser wrote no partial row');
 assert.equal(revision(file,'person:tmdb_actor/190'),2);
 // A record that belongs to another Person (moved by a merge) fails the batch, never overwritten.
 exec(file,`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/191','person:tmdb_actor/191','tmdb','${AT}','${AT}');`);
 await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:2,records:[{recordId:'person:tmdb_actor/191',source:'tmdb',aliases:[{value:'C',type:'alias',source:'tmdb',observedAt:AT}]}]}),error=>error.code==='film_person_precondition');
 assert.equal(count(file,'person_record_alias',"value='C'"),0);
 // A moved authority generation rolls the batch back.
 exec(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
 await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:2,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',aliases:[{value:'D',type:'alias',source:'tmdb',observedAt:AT}]}]}));
 assert.equal(count(file,'person_record_alias',"value='D'"),0);
 // A redirected (retired) Person is never written.
 exec(file,"UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1;");
 exec(file,`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/191','person:tmdb_actor/190','${AT}');`);
 await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/191',expectedRevision:0,records:[{recordId:'person:tmdb_actor/191',source:'tmdb',aliases:[{value:'E',type:'alias',source:'tmdb',observedAt:AT}]}]}),error=>error.code==='film_person_precondition');
 // Input validation happens before the database is touched.
 for(const bad of [{personId:'film:x'},{records:[]},{records:[{recordId:'person:a/1',source:'bogus'}]},{records:[{recordId:'person:a/1',source:'tmdb',externalIds:[{scheme:'imdb',value:'1',source:'x',observedAt:AT}]}]}]){
  await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:2,records:[{recordId:'person:tmdb_actor/190',source:'tmdb'}],...bad}),error=>error.code==='film_person_invalid');
 }
}

// ---- no-op path carries every commit-time proof (stale revision, false guard, moved fence, receipt) ----
{
 const file=world();
 // The receipt protocol needs its activation baseline: taken over an empty canonical_revision, before the first Person revision exists.
 const EMPTY=createHash('sha256').update('[]').digest('hex');
 exec(file,`INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-12-03T09:00:00.000Z'); INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'${EMPTY}','${EMPTY}','2026-12-03T09:00:00.000Z');`);
 const same={personId:'person:tmdb_actor/190',records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]};
 await write(file,{...same,expectedRevision:0});
 // identical content, stale expected revision: refused, never a silent success
 await assert.rejects(()=>write(file,{...same,expectedRevision:0}),error=>error.code==='film_person_revision_conflict');
 // identical content, a caller guard that is false
 await assert.rejects(()=>write(file,{...same,expectedRevision:1,guards:[{sql:'1=0',params:[]}]}),error=>error.code==='film_person_precondition');
 // identical content, the authority mode is not the one the caller read (the one switch of ADR 0242)
 await assert.rejects(()=>write(file,{...same,expectedRevision:1,guards:[{sql:"EXISTS (SELECT 1 FROM canonical_person_authority WHERE mode='canonical')",params:[]}]}),error=>error.code==='film_person_precondition');
 // identical content, the Film/Person marker moves between the read and the commit
 await assert.rejects(()=>Store.writeRecordEvidence({DB:d1Standin(file,{onBatch:async()=>{exec(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");}})},{at:AT,...same,expectedRevision:1}),error=>error.code==='film_person_fence');
 exec(file,"UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1;");
 // identical content, the person authority generation moves between the read and the commit
 await assert.rejects(()=>Store.writeRecordEvidence({DB:d1Standin(file,{onBatch:async()=>{exec(file,"UPDATE canonical_person_authority SET mode='canonical',generation=1;");}})},{at:AT,...same,expectedRevision:1}),error=>error.code==='film_person_precondition');
 exec(file,"UPDATE canonical_person_authority SET mode='legacy',generation=2;");
 assert.equal(revision(file,'person:tmdb_actor/190'),1,'no rejected call moved the revision');
 // a genuine replay writes nothing and bumps nothing
 const before=dump(file);
 assert.deepEqual(await write(file,{...same,expectedRevision:1}),{id:'person:tmdb_actor/190',revision:1,already:true});
 assert.equal(dump(file),before,'a genuine replay changes no row at all');
 assert.equal(revision(file,'person:tmdb_actor/190'),1);
 // a receipt mark with no pending receipt for this attempt fails the whole batch, even for identical content
 const mark={requestId:'person-s1-r1',attempt:1,now:'2026-12-03T10:05:00.000Z',target:{kind:'person',id:'person:tmdb_actor/190'}};
 await assert.rejects(()=>write(file,{...same,expectedRevision:1,receiptMark:mark}),error=>/film_person_(precondition|unavailable|revision_conflict)/.test(error.code));
 assert.equal(revision(file,'person:tmdb_actor/190'),1);
 // with the matching pending receipt the receipt settles in the same batch as the write, under its protocol (planned revision + 1 = revision after)
 exec(file,`INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('person-s1-r1','person_evidence','test','person','person:tmdb_actor/190','${'a'.repeat(64)}',1,4,'pending',1,'2026-12-03T10:06:00.000Z','2026-12-03T10:05:00.000Z','2026-12-03T10:05:00.000Z');`);
 const receipted=await write(file,{...same,expectedRevision:1,receiptMark:mark});
 assert.deepEqual(receipted,{id:'person:tmdb_actor/190',revision:2,already:false});
 assert.deepEqual(sql(file,"SELECT state,applied_revision FROM canonical_write_receipt WHERE request_id='person-s1-r1'"),[{state:'applied',applied_revision:2}]);
 // the same mark again finds no pending row: refused, no second effect
 await assert.rejects(()=>write(file,{...same,expectedRevision:2,receiptMark:mark}));
 assert.equal(revision(file,'person:tmdb_actor/190'),2);
}

// ---- readiness fails closed on a missing safety object; the validation is by exact name ----
{
 const names=sql(chain,"SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND (name LIKE 'canonical_person_%' OR name LIKE 'person_record%' OR name LIKE 'person_key_claim%' OR name LIKE 'person_redirect%' OR name LIKE 'person_merge%' OR name LIKE 'film_person_credit_record%')");
 const bytype=type=>names.filter(row=>row.type===type).map(row=>row.name).sort();
 assert.deepEqual(bytype('table'),[...Store.PERSON_OBJECTS.tables].sort(),'the exported table list is the migration');
 assert.deepEqual(bytype('index'),[...Store.PERSON_OBJECTS.indexes].sort(),'the exported index list is the migration');
 assert.deepEqual(bytype('trigger'),[...Store.PERSON_OBJECTS.triggers].sort(),'the exported trigger list is the migration');
 for(const [label,statement] of [
  ['claim guard trigger','DROP TRIGGER person_key_claim_evidence;'],
  ['native-fixed trigger','DROP TRIGGER person_record_external_id_native_fixed_update;'],
  ['membership trigger','DROP TRIGGER person_record_external_id_membership_insert;'],
  ['marker trigger','DROP TRIGGER person_record_marker_insert;'],
  ['competing owner trigger','DROP TRIGGER person_record_external_id_claimed_insert;'],
  ['reverse filmography index','DROP INDEX film_person_credit_record_by_person;'],
  ['evidence key index','DROP INDEX person_record_external_id_by_key;'],
  ['fence row','DROP TRIGGER canonical_person_cas_no_delete; DELETE FROM canonical_person_cas;'],
 ]){
  const file=world();exec(file,statement);
  assert.deepEqual(await Store.readPersonSchema({DB:d1Standin(file)}),{verdict:'invalid'},label+' missing: not ready');
  await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb'}]}),error=>error.code==='canonical_person_schema',label+' missing: a writer fails closed');
  const counts=Object.fromEntries(Object.entries(Store.VALIDATION_QUERIES).map(([key,query])=>[key,sql(file,query)[0]?.value]));
  assert.notDeepEqual(Object.entries(Store.EXPECTED_VALIDATION).map(([key])=>counts[key]),Object.values(Store.EXPECTED_VALIDATION),label+' missing: the O1 validation differs');
 }
}

// ---- malformed identity inputs are refused before any write ----
{
 const file=world();
 const bad=(label,externalIds)=>assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds}]}),error=>error.code==='film_person_invalid',label);
 await bad('null value',[{scheme:'tmdb_person',value:null,trusted:true,source:'tmdb'}]);
 await bad('undefined value',[{scheme:'tmdb_person',trusted:true,source:'tmdb'}]);
 await bad('object value',[{scheme:'tmdb_person',value:{id:190},trusted:true,source:'tmdb'}]);
 await bad('number value',[{scheme:'tmdb_person',value:190,trusted:true,source:'tmdb'}]);
 await bad('array value',[{scheme:'tmdb_person',value:['190'],trusted:true,source:'tmdb'}]);
 await bad('the string null',[{scheme:'tmdb_person',value:'null',trusted:true,source:'tmdb'}]);
 await bad('the string undefined',[{scheme:'imdb_nm',value:'undefined',trusted:true,source:'tmdb'}]);
 await bad('[object Object]',[{scheme:'wikidata',value:'[object Object]',trusted:true,source:'tmdb'}]);
 await bad('tmdb zero',[{scheme:'tmdb_person',value:'0',trusted:true,source:'tmdb'}]);
 await bad('tmdb leading zero',[{scheme:'tmdb_person',value:'0190',trusted:true,source:'tmdb'}]);
 await bad('imdb without nm',[{scheme:'imdb_nm',value:'0000246',trusted:true,source:'tmdb'}]);
 await bad('wikidata lowercase',[{scheme:'wikidata',value:'q1',trusted:true,source:'tmdb'}]);
 await bad('letterboxd with a slash',[{scheme:'letterboxd_person',value:'a/b',trusted:true,source:'letterboxd'}]);
 await bad('truthy non-boolean trusted',[{scheme:'tmdb_person',value:'190',trusted:1,source:'tmdb'}]);
 await bad('string trusted',[{scheme:'tmdb_person',value:'190',trusted:'yes',source:'tmdb'}]);
 await bad('missing trusted',[{scheme:'tmdb_person',value:'190',source:'tmdb'}]);
 await bad('non-boolean conflicting',[{scheme:'tmdb_person',value:'190',trusted:true,conflicting:'no',source:'tmdb'}]);
 await bad('unknown scheme',[{scheme:'imdb',value:'nm0000246',trusted:true,source:'tmdb'}]);
 assert.equal(count(file,'person_record'),0,'nothing was written');
 for(const [scheme,value] of [['tmdb_person',null],['tmdb_person','x'],['imdb_nm','nm1'],['wikidata','Q0']])await assert.rejects(()=>Store.mintPersonId({scheme,value}),error=>error.code==='film_person_invalid');
 assert.equal(Store.validKey('letterboxd_person','bruce-willis'),true);
 assert.equal(Store.validKey('letterboxd_person',undefined),false);
}

// ---- ids, schema probe, dormancy ----
assert.equal(await Store.mintPersonId({scheme:'tmdb_person',value:'190'}),await Store.mintPersonId({scheme:'tmdb_person',value:'190'}),'a replay mints the same id');
assert.match(await Store.mintPersonId({scheme:'tmdb_person',value:'190'}),/^person:h\/[0-9a-f]{24}$/);
assert.notEqual(await Store.mintPersonId({scheme:'tmdb_person',value:'190'}),await Store.mintPersonId({scheme:'imdb_nm',value:'nm0000190'}));
assert.notEqual(await Store.mintPersonId({recordId:'person:actor/ann'}),await Store.mintPersonId({recordId:'person:director/ann'}));
await assert.rejects(()=>Store.mintPersonId({name:'Ann'}),error=>error.code==='film_person_invalid');
{ // A different object type that reuses the name of a dropped safety trigger is not that trigger.
 const swapped=world();exec(swapped,'DROP TRIGGER person_key_claim_evidence; CREATE TABLE person_key_claim_evidence (x INTEGER);');
 assert.deepEqual(await Store.readPersonSchema({DB:d1Standin(swapped)}),{verdict:'invalid'},'a table posing as the claim guard is not ready');
}
assert.deepEqual(await Store.readPersonSchema({DB:d1Standin(copyOf(v57))}),{verdict:'absent'});
assert.deepEqual(await Store.readPersonSchema({DB:d1Standin(copyOf(chain))}),{verdict:'ready',mode:'legacy',generation:0});
{const partial=copyOf(v57);exec(partial,'CREATE TABLE person_record (x INTEGER);');assert.deepEqual(await Store.readPersonSchema({DB:d1Standin(partial)}),{verdict:'invalid'});}
assert.deepEqual(await Store.readPersonSchema({DB:{prepare(){throw new Error('down');}}}),{verdict:'unreadable'});
// AIR-755 (card S4): the Worker carries the LEAF (src/canonical-person-key.js) and the writer hook (src/canonical-person-shadow.js) so the fenced writers keep the shadow current; the store (S1 repositories, the O1 validation) and the
// membership writers (S2) stay out of it. What is checked is the IMPORT graph, not the words of a comment.
const bundle=fs.readFileSync('build.mjs','utf8');
const importsOf=name=>[...fs.readFileSync('src/'+name,'utf8').matchAll(/^\s*(?:import|export)\s+[^;]*?from\s+'(\.\/[^']+)'/gm)].map(match=>match[1].replace('./',''));
const workerModules=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='canonical-person-store.js'&&name!=='canonical-person-membership.js'&&name!=='canonical-person-owner-registration.js'&&name!=='canonical-person-owner-commands.js'&&name!=='canonical-person-owner-preview.js'&&name!=='canonical-person-owner-merge.js'&&name!=='canonical-person-reader.js');
assert.equal(bundle.includes('src/canonical-person-store.js'),false,'the store is not bundled into the Worker');
// AIR-1013 (ADR 0276): the store still stays out. The same-film name link takes its one shadow-evidence writer from a module of its own and, to join two Persons, `mergePersons` from the membership writers. Both imports are
// pinned: no other ordinary module reaches either writer, and the link writes only in canonical Person mode (tests/canonical-person-name-link.mjs).
const NAME_LINK='canonical-person-name-link.js',EVIDENCE='canonical-person-evidence-writer.js';
const namesImported=(name,target)=>[...fs.readFileSync('src/'+name,'utf8').matchAll(/^\s*(?:import|export)\s*\{([^}]*)\}\s*from\s+'\.\/([^']+)'/gm)].filter(match=>match[2]===target).flatMap(match=>match[1].split(',').map(item=>item.trim()));
assert.equal(bundle.includes('src/'+EVIDENCE)&&bundle.includes('src/'+NAME_LINK),true,'the name link and its evidence writer are bundled');
assert.deepEqual(namesImported(NAME_LINK,EVIDENCE),['writeRecordEvidence']);
assert.deepEqual(namesImported(NAME_LINK,'canonical-person-membership.js'),['mergePersons'],'the name link takes one writer from the membership writers');
assert.deepEqual(workerModules.filter(name=>importsOf(name).includes(EVIDENCE)),[NAME_LINK],'only the name link reaches the evidence writer');
// AIR-1310 (ADR 0296 amendment 4): the merge of obvious duplicate People is the second ordinary module that takes `mergePersons`, and nothing else of the writers.
const SWEEP='person-duplicate-sweep.js';
assert.deepEqual(namesImported(SWEEP,'canonical-person-membership.js'),['mergePersons'],'the duplicate merge takes one writer from the membership writers');
// AIR-756 (review P1.4): the owner path is integrated, so the membership writers, the registration check, the owner commands and the editor are bundled for the Person lane's settlement pass and the existing owner name-review route; the
// STORE stays out (the bundled modules take the leaf names from the leaf), and every write of that path is still behind the owner-review authority, the writer route marker and the receipts' own guards.
for(const name of ['canonical-person-membership','canonical-person-owner-registration','canonical-person-owner-commands','canonical-person-owner-editor'])assert.equal(bundle.includes('src/'+name+'.js'),true,name+' is bundled for the owner path');
assert.equal(bundle.includes('src/canonical-person-reader.js'),true,'the reader is bundled for the Person lane');
assert.equal(bundle.includes('src/canonical-person-key.js')&&bundle.includes('src/canonical-person-shadow.js'),true,'the leaf and the writer hook are bundled (AIR-755)');
for(const name of workerModules)for(const target of importsOf(name)){
 assert.notEqual(target,'canonical-person-store.js',name+' must not import the store');
 if(name!==NAME_LINK&&name!==SWEEP)assert.notEqual(target,'canonical-person-membership.js',name+' must not import the membership writers');
}
assert.deepEqual(workerModules.filter(name=>importsOf(name).includes('canonical-person-shadow.js')),['canonical-mutations.js','canonical-person-mutation-producer.js','canonical-person-state.js'],'only the fenced writers and the Person producer (its identity veto reads the planned holder from the one resolver) import the writer hook');
assert.deepEqual(workerModules.filter(name=>importsOf(name).includes('canonical-person-key.js')).sort(),['admin-live-reader.js','canonical-catalog-reader.js','canonical-person-evidence-writer.js','canonical-person-name-link.js','canonical-person-shadow.js','catalog-enrichment-producer.js','film-tmdb-detail.js','person-duplicate-sweep.js','person-name-link-backlog.js','person-page-route.js','person-path.js','person-same-film-facts.js','person-search-reader.js'],'the leaf is imported by the writer hook and the mode-gated catalog reader and the AIR-982 S4 read-only Person search reader, the AIR-1013 evidence writer, name link and C1 producer (schema and mode probe), the unbundled Admin live reader (AIR-1023, the key holder rule of the Person card), the Film page character read (the same holder rule), the Person page addresses (AIR-1317, the same holder rule), the AIR-1310 duplicate merge and the AIR-1311 backlog run (mode probe) and its read-only facts (native keys) (the store and the domain module re-export it)');
assert.deepEqual(importsOf('canonical-person-key.js'),['schema-fact.js','film-person-authority.js'],'the leaf imports nothing but the authority helpers');
assert.deepEqual(importsOf('canonical-person-shadow.js').sort(),['canonical-person-key.js','domain/canonical-person.js','film-person-authority.js'],'the hook imports the leaf, the authority helpers and the SHARED pure resolver only (it never imports the fenced writers it serves, and has no resolver of its own)');
console.log('migration 0058 canonical person: ok');
