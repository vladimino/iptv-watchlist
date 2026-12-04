// AIR-752 (ADR 0236 card S1): migration 0062 (inert Canonical Person schema) and the dormant repositories of src/canonical-person-store.js.
// Offline scratch sqlite only: nothing here calls Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';

const M62=fs.readFileSync('migrations/0062_canonical_person.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const result=run(file,text);if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const dump=file=>{const result=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
let copies=0;
const copyOf=file=>{const target=file.replace(/\.sqlite$/,'-c'+(copies++)+'.sqlite');fs.copyFileSync(file,target);return target;};
const AT='2026-12-03T10:00:00.000Z';
const fails=(file,text,pattern,label)=>{const result=run(file,text);assert.notEqual(result.status,0,label+' must fail');assert.match(String(result.stderr),pattern,label);};

// ---- the migration: refusals, inertness, legacy duplicates ----
const v61=migrated(61);
assert.equal(version(v61),61);
const refuse=(file,label)=>{const before=dump(file),result=run(file,M62);assert.notEqual(result.status,0,label+' aborts');assert.equal(dump(file),before,label+' leaves the database unchanged');};
refuse(copyOf(migrated(60)),'version 60');
for(const [label,statement] of [
 ['missing contract','DELETE FROM schema_contract;'],
 ['name taken','CREATE TABLE person_record (x INTEGER);'],
 ['trigger name taken','CREATE TRIGGER person_merge_probe BEFORE INSERT ON film FOR EACH ROW BEGIN SELECT 1; END;'],
 ['version 62 already','UPDATE schema_contract SET version=62 WHERE id=1;'],
]){const file=copyOf(v61);if(label!=='version 62 already')exec(file,statement);else exec(file,'DROP TRIGGER schema_contract_no_downgrade;'+statement);refuse(file,label);}

// Legacy duplicates and the shapes the legacy schema already allows: the same trusted TMDB id on two Person rows, a human under two roles and two sources.
const seeded=copyOf(v61);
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
exec(seeded,M62);
assert.equal(version(seeded),62,'three legacy persons sharing one trusted key do not make the inert migration inapplicable');
assert.deepEqual(sql(seeded,"SELECT (SELECT COUNT(*) FROM person) p,(SELECT COUNT(*) FROM person_external_id) e,(SELECT COUNT(*) FROM person_alias) a,(SELECT COUNT(*) FROM film_person_credit) c")[0],legacyBefore,'legacy rows are untouched');
assert.deepEqual(sql(seeded,'SELECT * FROM person_external_id ORDER BY person_id,scheme,value'),legacyDump);
for(const table of ['person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member'])assert.equal(sql(seeded,'SELECT COUNT(*) n FROM '+table)[0].n,0,table+' is created empty');
assert.deepEqual(sql(seeded,'SELECT mode,claims,generation FROM canonical_person_authority'),[{mode:'legacy',claims:'off',generation:0}]);
assert.equal(sql(seeded,'SELECT ok FROM canonical_person_cas')[0].ok,1);
assert.notEqual(run(seeded,'UPDATE schema_contract SET version=61 WHERE id=1;').status,0,'no downgrade');
refuse(copyOf(seeded),'second apply');
// The existing schema still has no unique owner of a trusted Person key: nothing new constrains the legacy table.
assert.equal(sql(seeded,"SELECT COUNT(*) n FROM sqlite_master WHERE tbl_name='person_external_id' AND type='index' AND sql LIKE '%UNIQUE%'")[0].n,0);

// ---- the whole chain ----
const chain=migrated();
assert.ok(Number(sql(chain,'SELECT version FROM schema_contract WHERE id=1')[0].version)>=62);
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

// the inert schema is not writable at the other markers, and claims are refused while off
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
 fails(file,"INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('tmdb_person','190','person:tmdb_actor/190',1);",/person_key_claim_off/,'claim while claims are off, even with valid evidence');
 fails(file,"UPDATE canonical_person_authority SET claims='enforce',generation=1;",/CHECK|canonical_person_authority/,'enforce needs the canonical mode');
 fails(file,"UPDATE canonical_person_authority SET mode='canonical',claims='enforce',generation=5;",/canonical_person_authority_transition/,'generation moves by one');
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
 assert.equal(count(file,'person_key_claim'),0,'claims are off: nothing is claimed');
}

// ---- 2/3. claim enforcement: one owner, quarantine on a conflict, no silent re-claim ----
{
 const file=world();
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:0,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 await write(file,{personId:'person:tmdb_actor/191',expectedRevision:0,records:[{recordId:'person:tmdb_actor/191',source:'tmdb',externalIds:[ev('tmdb_person','191')]}]});
 // Before enforcement two different Persons MAY carry the same trusted key as evidence (inert: nothing is enforced yet).
 await write(file,{personId:'person:tmdb_actor/191',expectedRevision:1,records:[{recordId:'person:tmdb_actor/191',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 assert.equal(count(file,'person_record_external_id',"scheme='tmdb_person' AND value='190'"),2,'the pre-enforcement duplicate is representable, so a legacy duplicate never blocks the schema');
 // O3-like flip (a test fixture, not a writer): canonical mode with enforced claims.
 exec(file,"UPDATE canonical_person_authority SET mode='canonical',generation=1; UPDATE canonical_person_authority SET claims='enforce',generation=2;");
 // The claim cannot be inserted while two Persons hold trusted evidence of the key.
 fails(file,"INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('tmdb_person','190','person:tmdb_actor/190',1);",/person_key_claim_evidence/,'two owners of the evidence');
 // Drop the duplicate (the writer resolved it by a same_key merge in the real flow); then the claim is the pure function of the evidence.
 exec(file,"DELETE FROM person_record_external_id WHERE record_id='person:tmdb_actor/191' AND value='190';");
 const rev=revision(file,'person:tmdb_actor/190');
 const claimed=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('tmdb_person','190'),ev('imdb_nm','nm0000246')]}]});
 assert.equal(claimed.revision,rev+1);
 assert.deepEqual(sql(file,'SELECT scheme,value,person_id,revision FROM person_key_claim ORDER BY scheme'),[{scheme:'imdb_nm',value:'nm0000246',person_id:'person:tmdb_actor/190',revision:rev+1},{scheme:'tmdb_person',value:'190',person_id:'person:tmdb_actor/190',revision:rev+1}]);
 // Different owners cannot compete after enforcement: a second Person is refused, and nothing of its batch is written.
 const before=revision(file,'person:tmdb_actor/191'),rows=count(file,'person_record_external_id');
 await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/191',expectedRevision:before,records:[{recordId:'person:tmdb_actor/191',source:'tmdb',externalIds:[ev('tmdb_person','190'),ev('wikidata','Q1')]}]}),error=>error.code==='person_key_claim_conflict');
 assert.equal(count(file,'person_record_external_id'),rows,'the whole batch rolled back, the Wikidata row of the same call included');
 assert.equal(revision(file,'person:tmdb_actor/191'),before,'no revision bump');
 assert.equal(count(file,'person_key_claim'),2);
 fails(file,"UPDATE person_key_claim SET person_id='person:tmdb_actor/191' WHERE scheme='tmdb_person';",/person_key_claim_immutable/,'a claim is not re-owned in place');

 // Same-key conflict: the owner says `different` between two records that share the key. The key is marked conflicting on the competing records ONLY, the claim goes away
 // and the corroboration that remains cannot re-claim it.
 exec(file,`UPDATE person_record SET person_id='person:tmdb_actor/190' WHERE record_id='person:tmdb_actor/190';
  INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_director/190','person:tmdb_actor/190','tmdb','${AT}','${AT}');`);
 const rev2=revision(file,'person:tmdb_actor/190');
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev2,records:[{recordId:'person:tmdb_director/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 assert.equal(count(file,'person_key_claim',"scheme='tmdb_person'"),1,'corroboration by a second record keeps one claim');
 const rev3=revision(file,'person:tmdb_actor/190');
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev3,records:[{recordId:'person:tmdb_director/190',source:'tmdb',externalIds:[ev('tmdb_person','190',{conflicting:true})]}]});
 assert.equal(count(file,'person_key_claim',"scheme='tmdb_person' AND value='190'"),0,'the claim is removed on an unresolved conflict');
 assert.deepEqual(sql(file,"SELECT record_id,trusted,conflicting FROM person_record_external_id WHERE scheme='tmdb_person' AND value='190' ORDER BY record_id"),[{record_id:'person:tmdb_actor/190',trusted:1,conflicting:0},{record_id:'person:tmdb_director/190',trusted:0,conflicting:1}],'the conflict is on the competing record only; the other row stays corroborating evidence');
 // The remaining corroborating row cannot silently re-claim the key: not by the recompute, and not by a direct insert.
 const rev4=revision(file,'person:tmdb_actor/190');
 await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev4,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',externalIds:[ev('tmdb_person','190'),ev('wikidata','Q2')]}]});
 assert.equal(count(file,'person_key_claim',"scheme='tmdb_person' AND value='190'"),0,'recompute does not re-claim while the conflict stands');
 fails(file,"INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('tmdb_person','190','person:tmdb_actor/190',9);",/person_key_claim_evidence/,'direct re-claim');
 // The key regains trust only when the evidence is corrected.
 // Ordinary re-observation (a routine re-import of the quarantined record itself) does NOT clear the conflict.
 const rev5=revision(file,'person:tmdb_actor/190');
 const refresh=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev5,records:[{recordId:'person:tmdb_director/190',source:'tmdb',externalIds:[ev('tmdb_person','190')]}]});
 assert.equal(refresh.already,true,'the refresh is a replay of the quarantined state');
 assert.deepEqual(sql(file,"SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='person:tmdb_director/190' AND scheme='tmdb_person'"),[{trusted:0,conflicting:1}],'the quarantine survives ordinary re-observation');
 assert.equal(count(file,'person_key_claim',"scheme='tmdb_person' AND value='190'"),0);
 // A correction needs provenance: a reason and a source.
 for(const bad of [undefined,{},{reason:'owner confirmed'},{source:'owner'},{reason:'',source:'owner'}])await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev5,records:[{recordId:'person:tmdb_director/190',source:'tmdb',corrections:[{scheme:'tmdb_person',value:'190',trusted:true,provenance:bad}]}]}),error=>error.code==='film_person_invalid');
 // A correction of a row that is not conflicting fails the batch (and nothing is written).
 await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev5,records:[{recordId:'person:tmdb_actor/190',source:'tmdb',corrections:[{scheme:'tmdb_person',value:'190',trusted:true,provenance:{reason:'x',source:'owner'}}]}]}),error=>/film_person_precondition|film_person_unavailable/.test(error.code));
 const proof={reason:'owner review: same human, duplicate credit page',source:'owner',ref:'review-1'};
 const corrected=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev5,records:[{recordId:'person:tmdb_director/190',source:'tmdb',corrections:[{scheme:'tmdb_person',value:'190',trusted:true,provenance:proof}]}]});
 assert.deepEqual(corrected,{id:'person:tmdb_actor/190',revision:rev5+1,already:false});
 assert.equal(count(file,'person_key_claim',"scheme='tmdb_person' AND value='190'"),1,'a justified correction claims the key again');
 assert.match(sql(file,"SELECT provenance_json p FROM person_record_external_id WHERE record_id='person:tmdb_director/190' AND scheme='tmdb_person'")[0].p,/owner review: same human/,'the correction is stored on the row');
 const again=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rev5+1,records:[{recordId:'person:tmdb_director/190',source:'tmdb',corrections:[{scheme:'tmdb_person',value:'190',trusted:true,provenance:proof}]}]});
 assert.equal(again.already,true,'the same correction replayed is a no-op');
 // Lossless provenance: the first observation (with its provenance), a conflict with distinct provenance, an ordinary refresh, an explicit correction and a later second conflict and correction all
 // stay in the row's history; nothing is overwritten and every replay is idempotent.
 {
  const rec='person:tmdb_director/190',events=()=>sql(file,"SELECT json_extract(e.value,'$.type') t,e.value v FROM person_record_external_id r,json_each(r.provenance_json,'$.events') e WHERE r.record_id='"+rec+"' AND r.scheme='wikidata' AND r.value='Q190' ORDER BY e.key");
  const rv=()=>revision(file,'person:tmdb_actor/190');
  await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',{provenance:{page:'first-seen'}})]}]});
  const doc=()=>JSON.parse(sql(file,"SELECT provenance_json p FROM person_record_external_id WHERE record_id='"+rec+"' AND scheme='wikidata' AND value='Q190'")[0].p);
  assert.deepEqual(doc().observation.provenance,{page:'first-seen'},'the first observation keeps its provenance');
  const conflict={conflicting:true,source:'letterboxd',observedAt:'2026-12-04T10:00:00.000Z',provenance:{disagrees:'letterboxd page names another person'}};
  const c1=await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict)]}]});
  assert.equal(c1.already,false);
  assert.deepEqual(events().map(row=>row.t),['conflict']);
  assert.deepEqual(JSON.parse(events()[0].v).provenance,conflict.provenance,'the conflict evidence is stored with its own provenance');
  assert.deepEqual(doc().observation.provenance,{page:'first-seen'},'the original observation is not overwritten by the conflict');
  assert.equal((await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict)]}]})).already,true,'the same conflict observation replays idempotently');
  assert.equal((await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190')]}]})).already,true,'an ordinary refresh leaves the quarantine and the history alone');
  const fix1={scheme:'wikidata',value:'Q190',trusted:true,provenance:{reason:'owner: same human',source:'owner',ref:'r-1'}};
  await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',corrections:[fix1]}]});
  assert.deepEqual(events().map(row=>row.t),['conflict','correction']);
  assert.equal(JSON.parse(events()[1].v).reason,'owner: same human');
  assert.deepEqual(JSON.parse(events()[0].v).provenance,conflict.provenance,'the correction does not replace the conflict evidence');
  const conflict2={...conflict,source:'tmdb',observedAt:'2026-12-05T10:00:00.000Z',provenance:{disagrees:'second dispute'}};
  await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict2)]}]});
  assert.deepEqual(sql(file,"SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='"+rec+"' AND scheme='wikidata' AND value='Q190'"),[{trusted:0,conflicting:1}],'a later conflict quarantines the corrected key again');
  const fix2={...fix1,provenance:{reason:'owner: second review',source:'owner',ref:'r-2'}};
  await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',corrections:[fix2]}]});
  assert.deepEqual(events().map(row=>row.t),['conflict','correction','conflict','correction'],'every decision stays in the history');
  assert.equal((await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',corrections:[fix2]}]})).already,true,'the last correction replays idempotently');
  assert.deepEqual(doc().observation.provenance,{page:'first-seen'},'the original observation survives the whole sequence');
  // Out-of-order redelivery with a CURRENT revision (a normal replan): an already consumed event is never applied to a later conflict generation.
  const state=()=>JSON.stringify(sql(file,"SELECT trusted,conflicting,provenance_json FROM person_record_external_id WHERE record_id='"+rec+"' AND scheme='wikidata' AND value='Q190'"));
  const claims=()=>count(file,'person_key_claim',"scheme='wikidata' AND value='Q190'");
  // C1 -> R1 -> replayed C1: a no-op, the resolved conflict is not reopened.
  const before=state(),revBefore=rv();
  assert.equal((await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict)]}]})).already,true,'an old consumed conflict does not reopen the resolved key');
  assert.equal(state(),before);assert.equal(rv(),revBefore);
  // A genuinely new conflict C3 -> the old correction R1 redelivered (stale proof) is refused and does not resolve C3.
  const conflict3={...conflict,source:'letterboxd',observedAt:'2026-12-06T10:00:00.000Z',provenance:{disagrees:'third dispute'}};
  await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict3)]}]});
  const quarantined=state(),claimsBefore=claims();
  await assert.rejects(()=>write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',corrections:[fix1]}]}),error=>/film_person_precondition|film_person_unavailable/.test(error.code),'a consumed correction is refused against a later conflict');
  assert.equal(state(),quarantined,'the stale correction changed nothing');assert.equal(claims(),claimsBefore);
  // The old conflict C2 redelivered while C3 stands is a no-op as well, and a genuinely new correction still resolves C3.
  assert.equal((await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',externalIds:[ev('wikidata','Q190',conflict2)]}]})).already,true);
  assert.equal(state(),quarantined);
  const fix3={...fix1,provenance:{reason:'owner: third review',source:'owner',ref:'r-3'}};
  await write(file,{personId:'person:tmdb_actor/190',expectedRevision:rv(),records:[{recordId:rec,source:'tmdb',corrections:[fix3]}]});
  assert.deepEqual(events().map(row=>row.t),['conflict','correction','conflict','correction','conflict','correction']);
  assert.equal(claims(),1,'only the genuinely new correction restores the claim');
 }
 // A conflicting row never takes a claim and never blocks the schema: a conflicting evidence row of a second Person is admitted (it is quarantined, not owned).
 const rev6=revision(file,'person:tmdb_actor/191');
 await write(file,{personId:'person:tmdb_actor/191',expectedRevision:rev6,records:[{recordId:'person:tmdb_actor/191',source:'tmdb',externalIds:[ev('tmdb_person','190',{conflicting:true})]}]});
 assert.equal(count(file,'person_key_claim',"scheme='tmdb_person' AND value='190'"),0,'a quarantined competing row removes the claim, none is silently held');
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
 assert.match(plan("SELECT record_id FROM film_person_credit_record WHERE film_id='film:tmdb:1' AND role='actor' ORDER BY source_ordinal"),/INDEX film_person_credit_record_by_film|INDEX sqlite_autoindex_film_person_credit_record/,'film display');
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
 // identical content, the claims switch moved after the read
 await assert.rejects(()=>write(file,{...same,expectedRevision:1,guards:[{sql:"EXISTS (SELECT 1 FROM canonical_person_authority WHERE claims='enforce')",params:[]}]}),error=>error.code==='film_person_precondition');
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
  ['claim enforcement trigger','DROP TRIGGER person_key_claim_enforced;'],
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
assert.deepEqual(await Store.readPersonSchema({DB:d1Standin(copyOf(v61))}),{verdict:'absent'});
assert.deepEqual(await Store.readPersonSchema({DB:d1Standin(copyOf(chain))}),{verdict:'ready',mode:'legacy',claims:'off',generation:0});
{const partial=copyOf(v61);exec(partial,'CREATE TABLE person_record (x INTEGER);');assert.deepEqual(await Store.readPersonSchema({DB:d1Standin(partial)}),{verdict:'invalid'});}
assert.deepEqual(await Store.readPersonSchema({DB:{prepare(){throw new Error('down');}}}),{verdict:'unreadable'});
const bundle=fs.readFileSync('build.mjs','utf8'),worker=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='canonical-person-store.js').map(name=>fs.readFileSync('src/'+name,'utf8')).join('\n');
assert.equal(bundle.includes('canonical-person-store'),false,'not bundled into the Worker');
assert.equal(worker.includes('canonical-person-store'),false,'no module imports the dormant store');
console.log('migration 0062 canonical person: ok');
