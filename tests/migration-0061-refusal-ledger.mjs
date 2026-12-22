import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-830 / ADR 0241 slice S3b: migration 0061 (the typed refusal family of the identity evidence ledger, inert). Offline only: the REAL migration chain on a scratch sqlite
// database (the predecessor is the chain up to 0060), never D1, TMDB or production. No test-only schema: every row is written through the real triggers of 0041/0042 and the
// migration file itself is the object under test.
// Covered: (1) refusal of every wrong predecessor before an object is touched; (2) lossless rebuild of a ledger with representative legacy rows (every family, withdrawals,
// supersession, unbound Discovery rows, owner rows with source_order, reconstructed rows, explicit seq with gaps, a sqlite_sequence high-water mark above MAX(seq)): row by row,
// key, seq, index, trigger and dependent parity, and the byte-identical 0056 witness triggers; (3) atomicity: a failure at any step leaves version 60 and every byte as it was,
// a diverging copy aborts the file; (4) behavioural parity of the existing families, old schema against new schema, on one battery of valid and invalid inserts;
// (5) the new family: accepted shapes and every rejected shape, at the trigger and, with the shape trigger removed, at the CHECK backstop; (6) the v56 witness fence, v44 import path
// and query plans; (7) replay and the inert boundary (empty family, no writer/reader change).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M61=fs.readFileSync('migrations/0061_typed_refusal_ledger.sql','utf8');
const M56=fs.readFileSync('migrations/0056_identity_evidence_commit_witness_fence.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const result=run(file,text);if(result.status!==0)throw new Error(result.stderr);};
const tx=text=>'BEGIN;\n'+text+'\nCOMMIT;\n';
const dump=file=>{const result=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const one=(file,text)=>Object.values(sql(file,text)[0]||{})[0];
let copies=0;
const copyOf=file=>{const target=file.replace(/\.sqlite$/,'-c'+(copies++)+'.sqlite');fs.copyFileSync(file,target);return target;};
// An insert on its own: the outcome is `ok`, `ignored` (RAISE(IGNORE): no row) or the error text of the first failing constraint or trigger.
const attempt=(file,text,table='film_identity_evidence')=>{const before=Number(one(file,'SELECT COUNT(*) FROM '+table));const result=run(file,text);
 if(result.status!==0)return String(result.stderr).replace(/^.*?(?:Runtime error|Error)[^:]*: /s,'').trim().replace(/ \(\d+\)$/,'').replace(/\s*\n.*$/s,'');
 return Number(one(file,'SELECT COUNT(*) FROM '+table))===before?'ignored':'ok';};

const NOW='2026-12-05T10:00:00.000Z';
const K=n=>n.toString(16).padStart(2,'0').repeat(32);
const COLUMNS=['evidence_key','film_id','subject_kind','subject_value','relation','object_kind','object_value','polarity','route','method','source_root','source_ref','source_scope','scope_evidence_key','supersedes_key','observed_at','origin','reconstruction_run','reconstructed_from','request_id','recorded_at','source_order','seq'];
const q=value=>value===null||value===undefined?'NULL':typeof value==='number'?String(value):"'"+String(value).replaceAll("'","''")+"'";
const base={film_id:'film:1',subject_kind:'letterboxd_lid',subject_value:'AAAA',relation:'same_work',object_kind:'tmdb_movie',object_value:'603',polarity:'asserts',route:'watchlist_admission',method:'page_check',
 source_root:'a'.repeat(64),source_ref:null,source_scope:'scope:a',scope_evidence_key:null,supersedes_key:null,observed_at:NOW,origin:'live',reconstruction_run:null,reconstructed_from:null,request_id:'req-1',recorded_at:NOW,source_order:null,seq:null};
const insert=(row,verb='INSERT')=>{const r={...base,...row};return verb+' INTO film_identity_evidence ('+COLUMNS.join(',')+') VALUES ('+COLUMNS.map(c=>q(r[c])).join(',')+');';};
const ANSWER={film_id:null,subject_kind:'tmdb_movie',subject_value:'4242',relation:'lookup_answer',object_kind:null,object_value:null,polarity:'restricts',route:'watchlist_admission',method:'upstream_lookup',
 source_root:'b'.repeat(64),source_scope:'epoch:1',observed_at:NOW,answer_class:'refused',rule_version:'refusal-rule-1'};
const insertAnswer=(row={})=>{const r={...base,...ANSWER,...row};const cols=[...COLUMNS,'answer_class','rule_version'];return 'INSERT INTO film_identity_evidence ('+cols.join(',')+') VALUES ('+cols.map(c=>q(r[c])).join(',')+');';};

// ---- 1. The predecessor: a complete version 60, and nothing else --------------------------------------------------------------------------------------------------------
const v60=migrated(60);
assert.equal(version(v60),60);
const refuse=(file,label)=>{const before=dump(file);assert.notEqual(run(file,tx(M61)).status,0,label+' aborts');assert.equal(dump(file),before,label+' leaves the database byte for byte unchanged');};
refuse(copyOf(migrated(59)),'version 59');
for(const [label,statement] of [
 ['no contract row','DELETE FROM schema_contract;'],
 ['missing 0060 table','DROP TABLE film_search_sort;'],
 ['missing ledger trigger','DROP TRIGGER film_identity_evidence_scope_arrival;'],
 ['extra ledger trigger','CREATE TRIGGER film_identity_evidence_extra BEFORE INSERT ON film_identity_evidence BEGIN SELECT 1; END;'],
 ['missing ledger index','DROP INDEX film_identity_evidence_scope_ref;'],
 ['extra ledger index','CREATE INDEX film_identity_evidence_extra ON film_identity_evidence (route);'],
 ['missing fence pin','DROP TRIGGER identity_evidence_fence_pin_no_delete; DELETE FROM identity_evidence_fence_pin WHERE name=\'discovery_transfer_open_commit_fence\';'],
 ['altered fence trigger','DROP TRIGGER discovery_transfer_open_commit_fence; CREATE TRIGGER discovery_transfer_open_commit_fence BEFORE UPDATE ON discovery_transfer BEGIN SELECT 1; END;'],
 ['rebuild table name taken','CREATE TABLE film_identity_evidence_v61 (x INTEGER);'],
 ['lookup trigger name taken','CREATE TRIGGER film_identity_evidence_lookup_open BEFORE INSERT ON film_redirect BEGIN SELECT 1; END;'],
 ['version 61 already','UPDATE schema_contract SET version=61 WHERE id=1;'],
 ['version 62','UPDATE schema_contract SET version=62 WHERE id=1;'],
]){const file=copyOf(v60);try{exec(file,statement);}catch(error){assert.fail(label+': fixture failed: '+error.message);}refuse(file,label);}

// ---- 2. A ledger with representative legacy rows, written through the REAL triggers of 0041/0042 on the v60 schema ----------------------------------------------------------
// The Film/Person marker at d1/open, as the canonical path needs it (the baseline must be verified and sealed first).
const EMPTY=crypto.createHash('sha256').update('[]').digest('hex');
exec(v60,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');");
exec(v60,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:1',2,'2026-12-01T00:00:00.000Z'),('film:2',2,'2026-12-01T00:00:00.000Z')");
const S1=K(1),S2=K(2),S3=K(3),S4=K(4),S5=K(5),S6=K(6),S7=K(7),S8=K(8),S9=K(9),S10=K(10);
const legacy=[
 insert({evidence_key:S1,seq:1}),                                                                                                                      // same_work, asserts
 insert({evidence_key:S2,subject_value:'BBBB',object_value:'604',polarity:'restricts',method:'known_alias',route:'discovery_scan',film_id:'film:2',seq:2}),     // restricts
 insert({evidence_key:S3,polarity:'refutes',method:'owner_statement',route:'owner_action',scope_evidence_key:S1,seq:5,source_order:3}),                    // scoped withdrawal (gap in seq), owner row with source_order
 insert({evidence_key:S4,film_id:'film:2',subject_kind:'film',subject_value:'film:2',relation:'film_has_id',object_kind:'tmdb_movie',object_value:'604',route:'ratings_alias_bridge',method:'alias_bridge',seq:6}),
 insert({evidence_key:S5,subject_kind:'tmdb_movie',subject_value:'700',relation:'exists',object_kind:null,object_value:null,method:'tmdb_detail_check',route:'epg_programme',seq:9}),
 insert({evidence_key:S6,film_id:null,subject_kind:'discovery_observation',subject_value:'obs-1',relation:'candidate_for',object_kind:'tmdb_movie',object_value:'605',route:'discovery_scan',method:'known_alias',polarity:'restricts',seq:10}), // unbound v42
 insert({evidence_key:S7,film_id:null,subject_kind:'discovery_observation',subject_value:'obs-2',relation:'candidate_for',object_kind:'tmdb_movie',object_value:'606',route:'owner_action',method:'owner_statement',polarity:'refutes',scope_evidence_key:S8,source_order:7,seq:11}), // forward withdrawal (target absent)
 insert({evidence_key:S8,film_id:null,subject_kind:'discovery_observation',subject_value:'obs-2',relation:'candidate_for',object_kind:'tmdb_movie',object_value:'606',route:'owner_action',method:'owner_statement',polarity:'asserts',source_order:6,seq:12}), // the target arrives
 insert({evidence_key:S9,subject_value:'CCCC',object_value:'610',origin:'reconstruction',reconstruction_run:'run-1',reconstructed_from:'src:1',route:'unknown',source_root:null,observed_at:null,seq:14}), // reconstructed, unknowns explicit
 insert({evidence_key:S10,subject_value:'CCCC',object_value:'610',route:'watchlist_admission',source_scope:'scope:a',supersedes_key:null,seq:15}),
 insert({evidence_key:K(11),subject_value:'CCCC',object_value:'610',route:'watchlist_admission',source_root:'c'.repeat(64),source_scope:'scope:a',supersedes_key:S10,seq:16}),            // same-scope supersession
];
for(const statement of legacy)exec(v60,statement);
exec(v60,"UPDATE sqlite_sequence SET seq=40 WHERE name='film_identity_evidence'"); // the high-water mark above MAX(seq)=16: numbers once issued must never be reused
// v56 witness fence armed on the claim bridge writer, so the fence is exercised before and after (activation goes through the real gate).
exec(v60,"INSERT INTO identity_evidence_writer_change (writer,kind,from_state,to_state,generation,reason,deployed_version,evidence_link,recorded_at) VALUES ('claim_alias_bridge','activate','off','pending',1,'test','v','https://example.invalid/e','2026-12-05T10:00:01.000Z')");
exec(v60,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:1','tmdb','603',1,0,NULL)");

const ledgerOld=sql(v60,'SELECT * FROM film_identity_evidence ORDER BY seq');
assert.equal(ledgerOld.length,legacy.length);
const objects=file=>sql(file,"SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
const objectsOld=objects(v60);
const sequenceOld=sql(v60,'SELECT name,seq FROM sqlite_sequence ORDER BY name');
const otherDumpOld=dump(v60);

const v61=copyOf(v60);
exec(v61,tx(M61));
assert.equal(version(v61),61);

// Row by row: every old column identical, the two new ones NULL, seq explicit and unchanged, no row added.
const ledgerNew=sql(v61,'SELECT * FROM film_identity_evidence ORDER BY seq');
assert.equal(ledgerNew.length,ledgerOld.length);
for(const [index,oldRow] of ledgerOld.entries()){
 const {answer_class,rule_version,...rest}=ledgerNew[index];
 assert.deepEqual(rest,oldRow,'row '+oldRow.seq+' is identical, column for column');
 assert.equal(answer_class,null);assert.equal(rule_version,null);
}
assert.deepEqual(sql(v61,'SELECT seq FROM film_identity_evidence ORDER BY seq').map(r=>r.seq),[1,2,5,6,9,10,11,12,14,15,16],'explicit seq with gaps kept');
assert.deepEqual(sql(v61,'SELECT evidence_key FROM film_identity_evidence ORDER BY evidence_key'),sql(v60,'SELECT evidence_key FROM film_identity_evidence ORDER BY evidence_key'),'the v1 key set is the same');
assert.deepEqual(sql(v61,'SELECT name,seq FROM sqlite_sequence ORDER BY name'),sequenceOld,'sqlite_sequence is the same, high-water mark 40 included');
// The next insert continues from the high-water mark, not from MAX(seq): a number the old ledger issued is never reused.
exec(v61,insert({evidence_key:K(12),subject_value:'DDDD',object_value:'611'}));
assert.equal(Number(one(v61,"SELECT seq FROM film_identity_evidence WHERE evidence_key='"+K(12)+"'")),41);
assert.equal(Number(one(v61,"SELECT seq FROM sqlite_sequence WHERE name='film_identity_evidence'")),41);
assert.equal(Number(one(v61,"SELECT COUNT(*) FROM sqlite_sequence WHERE name='film_identity_evidence_v61'")),0,'no sequence entry under the temporary name');

// Objects: nothing lost, one new trigger, the ledger table and the widened triggers changed, every other object byte-identical (the two 0056 triggers included).
const objectsNew=objects(v61);
const byName=list=>Object.fromEntries(list.map(o=>[o.type+':'+o.name,o]));
const oldMap=byName(objectsOld),newMap=byName(objectsNew);
assert.deepEqual(Object.keys(oldMap).filter(name=>!(name in newMap)),[],'no object removed');
assert.deepEqual(Object.keys(newMap).filter(name=>!(name in oldMap)),['trigger:film_identity_evidence_lookup_open'],'exactly one object added');
const changed=Object.keys(oldMap).filter(name=>oldMap[name].sql!==newMap[name].sql||oldMap[name].tbl_name!==newMap[name].tbl_name).sort();
assert.deepEqual(changed,['table:film_identity_evidence','trigger:film_identity_evidence_film_bound','trigger:film_identity_evidence_insert_shape','trigger:film_identity_evidence_scope_target','trigger:film_identity_evidence_supersedes_target'],'only the ledger table and the four widened triggers changed');
for(const name of ['discovery_decision_history_commit_fence','film_external_id_bridge_claim_commit_fence','discovery_transfer_open_commit_fence','identity_evidence_commit_witness_no_update','identity_evidence_commit_guard_no_insert',
 'film_identity_evidence_insert_open','film_identity_evidence_insert_conflict','film_identity_evidence_no_update','film_identity_evidence_no_delete','film_identity_evidence_source_order','film_identity_evidence_scope_arrival']){
 assert.equal(newMap['trigger:'+name].sql,oldMap['trigger:'+name].sql,name+' definition is byte-identical');
}
for(const name of ['film_identity_evidence_subject','film_identity_evidence_object','film_identity_evidence_scope','film_identity_evidence_superseded_once','film_identity_evidence_scope_ref'])assert.equal(newMap['index:'+name].sql,oldMap['index:'+name].sql,name+' index is identical');
// The 0056 triggers are exactly the pinned definitions, and the activation gate (which compares them) still accepts an activation.
assert.equal(Number(one(v61,"SELECT COUNT(*) FROM sqlite_master m JOIN identity_evidence_fence_pin p ON p.name=m.name AND p.definition=m.sql WHERE m.type='trigger'")),5);
for(const name of ['discovery_decision_history_commit_fence','film_external_id_bridge_claim_commit_fence']){
 assert.ok(M61.includes(M56.slice(M56.indexOf('CREATE TRIGGER '+name+'\n'),M56.indexOf('\nEND;',M56.indexOf('CREATE TRIGGER '+name+'\n'))+5)),name+' is copied from 0056 verbatim');
}
exec(copyOf(v61),"INSERT INTO identity_evidence_writer_change (writer,kind,from_state,to_state,generation,reason,deployed_version,evidence_link,recorded_at) VALUES ('discovery_owner','activate','off','pending',1,'test','v','https://example.invalid/e','2026-12-05T10:00:02.000Z')");
// Everything outside the ledger is untouched: every other table holds exactly the same rows (the schema parity above covers the objects), apart from the version row.
{const tables=sql(v60,"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('film_identity_evidence','schema_contract') ORDER BY name").map(r=>r.name);
 assert.ok(tables.length>100,'the whole chain is compared');
 const rows=(file,table)=>sql(file,'SELECT * FROM '+table).map(r=>JSON.stringify(r)).sort();
 for(const table of tables)assert.deepEqual(rows(v61,table),rows(v60,table),table+' holds the same rows');
 assert.deepEqual(sql(v61,"SELECT name,seq FROM sqlite_sequence WHERE name<>'film_identity_evidence' ORDER BY name"),sequenceOld.filter(r=>r.name!=='film_identity_evidence'),'no other sequence moved');}

// The v56 witness fence behaves as before: no witness, refused; its witness (and consumed with the claim), accepted. Same answer on the old and the new schema.
const fenceClaim=file=>attempt(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:1','letterboxd','FFFF',1,0,'{\"source\":\"ratings_alias_bridge\",\"tmdb\":\"603\",\"adr\":\"0184\"}');","film_external_id");
const fenceWitnessed=file=>attempt(file,tx("INSERT INTO identity_evidence_commit_witness (effect_kind,ref1,ref2,ref3,payload,writer,control_generation,mode,exempt_reason,key1,key2) VALUES ('claim','film:1','FFFF','603','','claim_alias_bridge',1,'exempt','rootless',NULL,NULL);\nINSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:1','letterboxd','FFFF',1,0,'{\"source\":\"ratings_alias_bridge\",\"tmdb\":\"603\",\"adr\":\"0184\"}');"),"film_external_id");
const oldFence=[fenceClaim(copyOf(v60)),fenceWitnessed(copyOf(v60))],newFence=[fenceClaim(copyOf(v61)),fenceWitnessed(copyOf(v61))];
assert.match(oldFence[0],/identity_evidence_commit_witness_missing/);assert.equal(oldFence[1],'ok');
assert.deepEqual(newFence,oldFence,'the commit witness fence answers the same before and after');

// ---- 3. Atomicity and the copy proof -----------------------------------------------------------------------------------------------------------------------------------
const mutate=(text,marker,injected)=>{assert.equal(text.split(marker).length,2,'one injection point: '+marker);return text.replace(marker,injected+'\n'+marker);};
const failing=[
 ['a failure after the copy','-- 4. ABORT unless the copy','INSERT INTO schema_contract (id,version,note) VALUES (0,0,\'boom\');'],
 ['a failure after the rename','CREATE INDEX film_identity_evidence_subject ON','INSERT INTO schema_contract (id,version,note) VALUES (0,0,\'boom\');'],
 ['a failure when the triggers are back','-- 7. ABORT unless the 0056 pins','INSERT INTO schema_contract (id,version,note) VALUES (0,0,\'boom\');'],
 ['a failure at the last step','CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade','INSERT INTO schema_contract (id,version,note) VALUES (0,0,\'boom\');'],
 ['a diverging copy (a value)','-- 4. ABORT unless the copy',"UPDATE film_identity_evidence_v61 SET request_id='tampered' WHERE seq=5;"],
 ['a diverging copy (a lost row)','-- 4. ABORT unless the copy',"DELETE FROM film_identity_evidence_v61 WHERE seq=16;"],
 ['a diverging copy (a lower sequence)','-- 4. ABORT unless the copy',"UPDATE sqlite_sequence SET seq=16 WHERE name='film_identity_evidence_v61';"],
 ['a copy that gained a new-column value','-- 4. ABORT unless the copy',"UPDATE film_identity_evidence_v61 SET rule_version='x' WHERE seq=1;"],
];
for(const [label,marker,injected] of failing){
 const file=copyOf(v60);const before=dump(file);
 const result=run(file,tx(mutate(M61,marker,injected)));
 assert.notEqual(result.status,0,label+' fails the file');
 assert.equal(dump(file),before,label+': the whole file rolled back (version 60, every byte, every sequence)');
 assert.equal(version(file),60);
}
// An empty ledger with no sequence entry is rebuilt too.
const emptyBefore=copyOf(migrated(60));exec(emptyBefore,tx(M61));assert.equal(version(emptyBefore),61);
assert.equal(Number(one(emptyBefore,'SELECT COUNT(*) FROM film_identity_evidence')),0);
assert.equal(Number(one(emptyBefore,"SELECT COUNT(*) FROM sqlite_sequence WHERE name LIKE 'film_identity_evidence%'")),0,'the empty ledger still has no sequence entry');
// Replay: a second apply (or one after a later version) is refused before anything is touched.
refuse(copyOf(v61),'a second apply');
assert.notEqual(run(v61,"UPDATE schema_contract SET version=60 WHERE id=1;").status,0,'no downgrade');
// Foreign keys on or off (D1 always has them on) give the same file result.
{const off=copyOf(v60);const result=sqliteSync(['-bail',off],{input:'PRAGMA foreign_keys=OFF;\n'+tx(M61),encoding:'utf8'});assert.equal(result.status,0);assert.equal(version(off),61);}

// ---- 4. Behavioural parity of the existing families: one battery on the old and the new schema -------------------------------------------------------------------------------
const world=file=>{const f=copyOf(file);return f;};
const battery=[
 ['valid same_work',insert({evidence_key:K(20),subject_value:'EEEE',object_value:'620'})],
 ['exact replay of a key (ignored)',insert({evidence_key:S1})],
 ['seq already taken',insert({evidence_key:K(21),seq:5})],
 ['second supersession of the same row',insert({evidence_key:K(22),subject_value:'CCCC',object_value:'610',route:'watchlist_admission',source_scope:'scope:a',supersedes_key:S10})],
 ['supersession across scopes',insert({evidence_key:K(23),subject_value:'CCCC',object_value:'610',route:'watchlist_admission',source_scope:'scope:b',supersedes_key:K(11)})],
 ['supersession of an unknown key',insert({evidence_key:K(24),supersedes_key:K(90)})],
 ['scoped refutation of a missing target, Film-bound',insert({evidence_key:K(25),polarity:'refutes',method:'page_check',scope_evidence_key:K(91)})],
 ['scoped refutation of another proposition',insert({evidence_key:K(26),subject_value:'ZZZZ',object_value:'699',polarity:'refutes',method:'page_check',scope_evidence_key:S1})],
 ['forward withdrawal, unbound owner row',insert({evidence_key:K(27),film_id:null,subject_kind:'discovery_observation',subject_value:'obs-9',relation:'candidate_for',object_kind:'tmdb_movie',object_value:'650',route:'owner_action',method:'owner_statement',polarity:'refutes',scope_evidence_key:K(92),source_order:2})],
 ['arrival of a target that mismatches a waiting withdrawal',insert({evidence_key:K(92),film_id:null,subject_kind:'discovery_observation',subject_value:'obs-10',relation:'candidate_for',object_kind:'tmdb_movie',object_value:'651',route:'owner_action',method:'owner_statement',polarity:'asserts',source_order:1})],
 ['unbound row that is not a Discovery candidate',insert({evidence_key:K(28),film_id:null})],
 ['unbound Discovery candidate on a wrong route',insert({evidence_key:K(29),film_id:null,subject_kind:'discovery_observation',subject_value:'obs-11',relation:'candidate_for',object_kind:'tmdb_movie',object_value:'652',route:'watchlist_admission',method:'known_alias',polarity:'restricts'})],
 ['source_order on a non-owner row',insert({evidence_key:K(30),source_order:4})],
 ['unknown relation',insert({evidence_key:K(31),relation:'nonsense'})],
 ['unknown method',insert({evidence_key:K(32),method:'nonsense'})],
 ['unknown route',insert({evidence_key:K(33),route:'nonsense'})],
 ['same_work in the wrong canonical order',insert({evidence_key:K(34),subject_kind:'tmdb_movie',subject_value:'5',object_kind:'letterboxd_lid',object_value:'AAAA'})],
 ['tmdb id with a leading zero',insert({evidence_key:K(35),subject_kind:'tmdb_movie',subject_value:'05',object_kind:'letterboxd_lid',object_value:'AAAA'})],
 ['exists with an object',insert({evidence_key:K(36),relation:'exists'})],
 ['same_work without an object',insert({evidence_key:K(37),object_kind:null,object_value:null})],
 ['title_year_search that asserts',insert({evidence_key:K(38),method:'title_year_search'})],
 ['refutes by a method that cannot refute',insert({evidence_key:K(39),polarity:'refutes',method:'title_year'})],
 ['unknown route on a live row',insert({evidence_key:K(40),route:'unknown'})],
 ['reconstruction without provenance',insert({evidence_key:K(41),origin:'reconstruction',route:'unknown',source_root:null,observed_at:null})],
 ['malformed key',insert({evidence_key:'XYZ'})],
 ['malformed time',insert({evidence_key:K(42),observed_at:'2026-12-05'})],
 ['a scoped refutation of itself',insert({evidence_key:K(43),polarity:'refutes',method:'page_check',scope_evidence_key:K(43)})],
 ['INSERT OR REPLACE over a key',insert({evidence_key:S1,request_id:'other'},'INSERT OR REPLACE')],
 ['update',"UPDATE film_identity_evidence SET request_id='x' WHERE seq=1;"],
 ['delete',"DELETE FROM film_identity_evidence WHERE seq=1;"],
 ['REPLACE INTO a seq',insert({evidence_key:K(44),seq:1},'REPLACE')],
];
const answersOld=[],answersNew=[];
for(const [label,statement] of battery){
 answersOld.push([label,attempt(world(v60),statement)]);
 // The one widened table CHECK names itself in its error: the same constraint, the same refusal.
 answersNew.push([label,attempt(world(v61),statement).replace("(relation IN ('exists', 'lookup_answer')) = (object_kind IS NULL)","(relation = 'exists') = (object_kind IS NULL)")]);
}
assert.deepEqual(answersNew,answersOld,'every insert of an existing family is answered exactly as before');
// Guard against an empty battery: it contains both outcomes, several distinct errors, and the replay.
const kinds=new Set(answersOld.map(([,answer])=>answer));
for(const expected of ['ok','ignored','film_identity_evidence_shape','film_identity_evidence_scope','film_identity_evidence_supersedes','film_identity_evidence_unbound','film_identity_evidence_append_only','film_identity_evidence_seq_taken','film_identity_evidence_superseded_once','film_identity_evidence_source_order'])assert.ok(kinds.has(expected),'the battery covers '+expected+': '+[...kinds].join(' | '));
assert.ok(answersOld.some(([,answer])=>/CHECK constraint failed/.test(answer)),'and the CHECK constraints');
// The marker fence of the Film-bound rows is unchanged (closed marker: refused; unbound Discovery rows are not fenced by it).
{const closed=copyOf(v61);exec(closed,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 const closedOld=copyOf(v60);exec(closedOld,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 for(const statement of [insert({evidence_key:K(50)}),insert({evidence_key:K(51),film_id:null,subject_kind:'discovery_observation',subject_value:'obs-50',relation:'candidate_for',object_kind:'tmdb_movie',object_value:'660',route:'discovery_scan',method:'known_alias',polarity:'restricts'})])
  assert.equal(attempt(copyOf(closed),statement),attempt(copyOf(closedOld),statement),'marker fence parity');}

// ---- 5. The new family -------------------------------------------------------------------------------------------------------------------------------------------------
const fresh=()=>copyOf(v61);
const must=(label,statement,expected,file=fresh())=>{const answer=attempt(file,statement);if(expected instanceof RegExp)assert.match(answer,expected,label+': '+answer);else assert.equal(answer,expected,label+': '+answer);};
must('a refusal of a TMDB movie id',insertAnswer({evidence_key:K(60)}),'ok');
must('a refusal of a Letterboxd id',insertAnswer({evidence_key:K(61),subject_kind:'letterboxd_lid',subject_value:'Ab_9-x',route:'letterboxd_rated_archive'}),'ok');
for(const route of ['epg_programme','discovery_scan','letterboxd_export_import','letterboxd_rated_archive','ratings_diary','watchlist_admission'])must('route '+route,insertAnswer({evidence_key:K(62),route}),'ok');
// Lifecycle: the key replay is keep-first, a same-scope supersession links, another epoch is independent, a scoped withdrawal names an existing row.
{const file=fresh();
 exec(file,insertAnswer({evidence_key:K(60)}));
 const seq=Number(one(file,'SELECT MAX(seq) FROM film_identity_evidence'));
 assert.equal(attempt(file,insertAnswer({evidence_key:K(60),observed_at:'2026-12-06T10:00:00.000Z'})),'ignored','same key: the first observation is kept');
 assert.equal(Number(one(file,'SELECT MAX(seq) FROM film_identity_evidence')),seq,'a replay consumes no seq');
 assert.equal(one(file,"SELECT observed_at FROM film_identity_evidence WHERE evidence_key='"+K(60)+"'"),NOW);
 assert.equal(attempt(file,insertAnswer({evidence_key:K(63),source_scope:'epoch:2'})),'ok','another coverage epoch is an independent observation');
 assert.equal(attempt(file,insertAnswer({evidence_key:K(64),source_root:'c'.repeat(64),supersedes_key:K(60)})),'ok','same-scope supersession');
 assert.equal(attempt(file,insertAnswer({evidence_key:K(65),source_root:'d'.repeat(64),supersedes_key:K(60)})),'film_identity_evidence_superseded_once','a row is superseded once');
 // Rule versions (AIR-830 review P1): another version is an independent answer, never a replacement, and an answer never supersedes a withdrawal.
 assert.equal(attempt(file,insertAnswer({evidence_key:K(110),rule_version:'refusal-rule-2',source_root:'1'.repeat(64)})),'ok','an answer of another rule version, same scope, is accepted as independent evidence (no supersedes)');
 assert.equal(attempt(file,insertAnswer({evidence_key:K(111),rule_version:'refusal-rule-2',source_root:'2'.repeat(64),supersedes_key:K(60)})),'film_identity_evidence_supersedes','a supersession never crosses a rule version');
 assert.equal(attempt(file,insertAnswer({evidence_key:K(112),rule_version:'refusal-rule-1',source_root:'3'.repeat(64),supersedes_key:K(110)})),'film_identity_evidence_supersedes','a supersession never crosses a rule version (the other direction)');
 assert.equal(attempt(file,insertAnswer({evidence_key:K(113),rule_version:'refusal-rule-2',source_root:'4'.repeat(64),supersedes_key:K(110)})),'ok','a same-rule replacement is accepted');
 const wd=(key,scope,over={})=>insertAnswer({evidence_key:key,polarity:'refutes',method:'page_check',answer_class:null,rule_version:null,source_root:'5'.repeat(64),source_scope:'epoch:1',observed_at:NOW,scope_evidence_key:scope,route:'watchlist_admission',...over});
 assert.equal(attempt(file,wd(K(114),K(60))),'ok','a withdrawal carrying the epoch of the answer');
 assert.equal(attempt(file,insertAnswer({evidence_key:K(115),source_root:'6'.repeat(64),supersedes_key:K(114)})),'film_identity_evidence_supersedes','an answer never supersedes a withdrawal (same proposition, route and epoch)');
 assert.equal(attempt(file,wd(K(116),K(114),{source_root:'7'.repeat(64)})),'ok','withdrawal of a withdrawal (restoration) is still accepted');
 assert.equal(attempt(file,wd(K(117),K(116),{source_root:'8'.repeat(64),supersedes_key:K(114)})),'film_identity_evidence_supersedes','a withdrawal row cannot supersede at all');
 assert.equal(attempt(file,insertAnswer({evidence_key:K(66),source_scope:'epoch:9',source_root:'e'.repeat(64),supersedes_key:K(63)})),'film_identity_evidence_supersedes','a supersession never crosses a coverage epoch');
 const withdraw=(key,scope,over={})=>insertAnswer({evidence_key:key,polarity:'refutes',method:'page_check',answer_class:null,rule_version:null,source_root:null,source_scope:null,observed_at:null,scope_evidence_key:scope,route:'watchlist_admission',...over});
 assert.equal(attempt(file,withdraw(K(67),K(63),{observed_at:NOW,source_root:'f'.repeat(64)})),'ok','a verified page check withdraws one refusal');
 assert.equal(attempt(file,withdraw(K(68),K(63),{method:'owner_statement',route:'owner_action',source_root:'f'.repeat(64),observed_at:NOW})),'ok','an owner statement withdraws it');
 assert.equal(attempt(file,withdraw(K(69),K(93),{source_root:'f'.repeat(64),observed_at:NOW,method:'owner_statement',route:'owner_action'})),'film_identity_evidence_scope','no forward withdrawal for the new family');
 assert.equal(attempt(file,withdraw(K(70),K(60),{subject_value:'9999',source_root:'f'.repeat(64),observed_at:NOW})),'film_identity_evidence_scope','a withdrawal names a row of the same proposition');
 assert.equal(attempt(file,"UPDATE film_identity_evidence SET rule_version='x' WHERE evidence_key='"+K(60)+"';"),'film_identity_evidence_append_only');
 assert.equal(attempt(file,"DELETE FROM film_identity_evidence WHERE evidence_key='"+K(60)+"';"),'film_identity_evidence_append_only');
 assert.equal(attempt(file,insertAnswer({evidence_key:K(60),request_id:'other'},'REPLACE')),'ignored','REPLACE cannot overwrite a refusal');
}
// A closed Film/Person marker refuses the family, as it refuses every Film-bound row.
{const file=fresh();exec(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");must('marker held',insertAnswer({evidence_key:K(71)}),'film_identity_evidence_not_open',file);}
// Malformed rows: the shape trigger answers first; with it removed, the CHECK is the backstop and refuses the same rows.
const bad=[
 ['a transient class (timeout)',{answer_class:'timeout'}],['a transient class (rate_limited)',{answer_class:'rate_limited'}],['a generic not_found',{answer_class:'not_found'}],['an unknown class',{answer_class:'absent'}],
 ['no class',{answer_class:null}],['no rule version',{rule_version:null}],['an empty rule version',{rule_version:''}],['a rule version with a space',{rule_version:'rule 1'}],['a long rule version',{rule_version:'r'.repeat(81)}],
 ['no digest',{source_root:null}],['a short digest',{source_root:'b'.repeat(63)}],['an upper-case digest',{source_root:'B'.repeat(64)}],['no observation time',{observed_at:null}],['no coverage epoch',{source_scope:null}],
 ['a Film bound',{film_id:'film:1'}],['an object',{object_kind:'tmdb_movie',object_value:'1'}],['a TV id',{subject_kind:'tmdb_tv'}],['a short code',{subject_kind:'letterboxd_short_code',subject_value:'abc'}],
 ['a Film subject',{subject_kind:'film',subject_value:'film:1'}],['an asserts row',{polarity:'asserts'}],['a refutes row without a target',{polarity:'refutes',method:'page_check',answer_class:null,rule_version:null}],
 ['a method that is not the lookup',{method:'page_check'}],['an owner route for an answer',{route:'owner_action'}],['an alias-bridge route',{route:'ratings_alias_bridge'}],['an unknown route',{route:'unknown'}],
 ['a reconstructed row',{origin:'reconstruction',reconstruction_run:'r',reconstructed_from:'s'}],['a TMDB id with a leading zero',{subject_value:'0123'}],['a non-numeric TMDB id',{subject_value:'12a'}],['a 13 digit TMDB id',{subject_value:'1234567890123'}],
 ['a Letterboxd id with a slash',{subject_kind:'letterboxd_lid',subject_value:'a/b'}],['a Letterboxd id longer than 80',{subject_kind:'letterboxd_lid',subject_value:'a'.repeat(81)}],
 ['a source_order',{source_order:3}],['a supersession pointing at itself',{supersedes_key:K(80),evidence_key:K(80)}],
];
for(const [label,over] of bad){
 const statement=insertAnswer({evidence_key:K(80),...over});
 const answer=attempt(fresh(),statement);
 assert.ok(/^film_identity_evidence_(shape|scope|supersedes|source_order)$|CHECK constraint failed/.test(answer),label+' is refused: '+answer);
 const bare=fresh();exec(bare,'DROP TRIGGER film_identity_evidence_insert_shape; DROP TRIGGER film_identity_evidence_source_order; DROP TRIGGER film_identity_evidence_scope_target; DROP TRIGGER film_identity_evidence_supersedes_target;');
 const backstop=attempt(bare,statement);
 assert.match(backstop,/CHECK constraint failed|film_identity_evidence_unbound|ignored/,label+' is refused by the CHECK backstop too: '+backstop);
 assert.notEqual(backstop,'ok',label+' cannot be written even without the shape trigger');
}
// The new columns exist only on the new relation, and the vocabulary stays closed for the old ones.
must('answer_class on a same_work row',insertAnswer({evidence_key:K(81),film_id:'film:1',subject_kind:'letterboxd_lid',subject_value:'AAAA',relation:'same_work',object_kind:'tmdb_movie',object_value:'603',polarity:'asserts',method:'page_check'}),/CHECK constraint failed/);
must('the upstream_lookup method on another relation',insert({evidence_key:K(82),method:'upstream_lookup'}),'film_identity_evidence_shape');
must('proven_absent is not a value of anything',insertAnswer({evidence_key:K(83),answer_class:'proven_absent'}),/CHECK constraint failed/);
// Inert: the family is empty after the migration and the new relation is the only route to the two new columns.
assert.equal(Number(one(v61,"SELECT COUNT(*) FROM film_identity_evidence WHERE relation='lookup_answer' OR answer_class IS NOT NULL OR rule_version IS NOT NULL OR method='upstream_lookup'")),0,'no refusal row exists after the migration');

// ---- 6. The v44 reconstruction import path and the existing readers/writers are unaffected ------------------------------------------------------------------------------------
// A reconstructed row cannot be a lookup_answer (the import path inserts with its own column list; the new columns stay NULL).
must('a reconstructed refusal',insertAnswer({evidence_key:K(84),origin:'reconstruction',reconstruction_run:'run-9',reconstructed_from:'src:9'}),/CHECK constraint failed/);
assert.ok(M61.includes('(SELECT COUNT(*) FROM identity_evidence_fence_pin) = 5'));
// Table shape: explicit columns, STRICT, AUTOINCREMENT, and the column order of 0041+0042 with the two new columns last.
const cols=sql(v61,"SELECT name FROM pragma_table_info('film_identity_evidence') ORDER BY cid").map(r=>r.name);
assert.deepEqual(cols,['seq','evidence_key','film_id','subject_kind','subject_value','relation','object_kind','object_value','polarity','route','method','source_root','source_ref','source_scope','scope_evidence_key','supersedes_key','observed_at','origin','reconstruction_run','reconstructed_from','request_id','recorded_at','source_order','answer_class','rule_version']);
assert.match(one(v61,"SELECT sql FROM sqlite_master WHERE name='film_identity_evidence'"),/seq INTEGER PRIMARY KEY AUTOINCREMENT/);
assert.equal(Number(one(v61,"SELECT strict FROM pragma_table_list('film_identity_evidence')")),1);
assert.equal(Number(one(v61,"SELECT COUNT(*) FROM pragma_foreign_key_list('film_identity_evidence')")),0);
assert.equal(sql(v61,'PRAGMA integrity_check')[0].integrity_check,'ok');
assert.deepEqual(sql(v61,'PRAGMA foreign_key_check'),[]);

// ---- 7. Query plans for the deterministic proposition (an empty or small table distinguishes access paths, not cost) --------------------------------------------------------------
const plan=(file,text)=>{const result=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout).replace(/^QUERY PLAN\n/,'').replace(/[|`\-]+/g,' ').replace(/\s+/g,' ').trim();};
const planFile=fresh();for(let i=0;i<30;i++)exec(planFile,insertAnswer({evidence_key:K(100+i),subject_value:String(1000+i),source_scope:'epoch:'+i}));
exec(planFile,'ANALYZE;');
assert.match(plan(planFile,"SELECT seq,evidence_key,answer_class,rule_version,source_root,observed_at,source_scope FROM film_identity_evidence WHERE subject_kind='tmdb_movie' AND subject_value='1005' AND relation='lookup_answer' ORDER BY seq"),/SEARCH film_identity_evidence USING INDEX film_identity_evidence_subject \(subject_kind=\? AND subject_value=\?\)/,'the proposition read is an indexed SEARCH by its (kind, id)');
assert.match(plan(planFile,"SELECT 1 FROM film_identity_evidence WHERE scope_evidence_key='"+K(100)+"'"),/USING (COVERING )?INDEX film_identity_evidence_scope_ref/,'withdrawals of a refusal are found by the scope index');
assert.match(plan(planFile,"SELECT 1 FROM film_identity_evidence WHERE supersedes_key='"+K(100)+"'"),/USING (COVERING )?INDEX film_identity_evidence_superseded_once/,'supersession is found by its unique index');
assert.match(plan(planFile,"SELECT 1 FROM film_identity_evidence WHERE evidence_key='"+K(100)+"'"),/USING (COVERING )?INDEX sqlite_autoindex_film_identity_evidence_1/,'the deterministic key is an indexed lookup');
assert.match(plan(planFile,"SELECT 1 FROM film_identity_evidence WHERE source_scope='epoch:3'"),/USING (COVERING )?INDEX film_identity_evidence_scope /,'the coverage epoch is indexed');
for(const statement of ["SELECT 1 FROM film_identity_evidence WHERE subject_kind='tmdb_movie' AND subject_value='1005' AND relation='lookup_answer'"])assert.doesNotMatch(plan(planFile,statement),/SCAN film_identity_evidence(?! USING)/,'never a table scan');
// The existing proposition read of the AIR-624 reduction keeps its plan (the same index family; no new index is needed or added).
assert.equal(Number(one(v61,"SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='film_identity_evidence' AND name NOT LIKE 'sqlite_autoindex%'")),5,'no index was added: the existing five serve the family');
console.log('migration-0061-refusal-ledger: ok');
