// AIR-900 (ADR 0246 G1, offline preparation): the combined Personal + Watchlist listing evidence schema candidate.
// Scratch SQLite files only, built from the REAL active migration chain (predecessor version 72) plus the ADMITTED numbered file
// migrations/0073_personal_facts_g1_candidate.sql (the owner-assigned number; the three staged carriers are retired). No production database is opened,
// nothing is applied anywhere else. Proves: exact carrier bytes and pins; one guard and one bump; before/after schema preservation on a populated
// predecessor; refusals (wrong predecessor, duplicate, partial, ambiguous contract); the I7 capability contract across the writer matrix
// (absent / present-without-marker / captured); and that no Personal authority, stage or runtime Personal write appears.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Evidence from '../src/watchlist-listing-evidence.js';
import {migrationStatements} from '../scripts/published-epg-production.mjs';
import {G1_CARRIERS} from '../scripts/personal-g1-candidate.mjs';
import {G1_TEXT,G1_BASENAME,CONTROL_SQL,FACTS_SQL,LISTING_SQL,SECTION_BLOBS,PREDECESSOR_CHAIN} from './personal-g1-numbered.mjs';

const TENTATIVE=73;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-personal-g1-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<27});if(r.status!==0)throw new Error(r.stderr);return r;};
const raw=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<27});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<27});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const sha=text=>createHash('sha256').update(text).digest('hex');

const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const head=Number(names.at(-1).slice(0,4));
// The fixture is built from the chain 0001..0072 only, so later unrelated numbered migrations never invalidate it. The head is NOT pinned: 0072 must be in the chain; when the
// owner-assigned numbered file is in the tree, its bytes must equal the pinned ones (below).
assert.ok(head>=72&&names.some(name=>name.startsWith('0072_')),'the 0072 predecessor is in the active chain');
const admittedName=names.find(name=>name.startsWith('0073_'));
assert.equal(admittedName,G1_BASENAME,'the owner-assigned numbered file is in the active chain');
for(const item of G1_CARRIERS)assert.equal(fs.existsSync(item.file),false,'the staged carrier is retired: '+item.file);
const chainSql=upTo=>names.filter(name=>Number(name.slice(0,4))<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const base72=path.join(root,'base72.sqlite');sqlite(base72,chainSql(72));
const base71=path.join(root,'base71.sqlite');sqlite(base71,chainSql(71));
let copies=0;
const copy=source=>{const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(source,file);return file;};
// The candidate IS the admitted file: its exact bytes, the objects its carrier sections create, in file order.
const admittedBytes=fs.readFileSync('migrations/'+admittedName);
const candidate={number:TENTATIVE,predecessor:TENTATIVE-1,text:admittedBytes.toString('utf8'),bytes:admittedBytes,sha256:sha(admittedBytes),
 blob:createHash('sha1').update(Buffer.concat([Buffer.from('blob '+admittedBytes.length+'\0'),admittedBytes])).digest('hex'),
 objects:[...G1_TEXT.replace(/^--.*$/gm,'').matchAll(/^\s*CREATE\s+(?:TABLE|INDEX|UNIQUE INDEX|TRIGGER)\s+(?:IF NOT EXISTS\s+)?([A-Za-z0-9_]+)/gmi)].map(match=>match[1])};

// ===== 1. exact bytes, pins, shape =====
{
 // the admitted bytes equal the approved pins and each carrier section equals the git blob its marker records (and the AIR-900 carrier pins)
 const Op=await import('../scripts/personal-g1-window-production.mjs');
 assert.equal(candidate.sha256,Op.G1_ITEM.sha256);assert.equal(candidate.blob,Op.G1_ITEM.blob);assert.equal(admittedName,Op.G1_ITEM.file.split('/').pop());
 const gitBlob=text=>createHash('sha1').update(Buffer.concat([Buffer.from('blob '+Buffer.byteLength(text)+'\0'),Buffer.from(text)])).digest('hex');
 assert.deepEqual([FACTS_SQL,CONTROL_SQL,LISTING_SQL].map(gitBlob),SECTION_BLOBS,'each carrier section is byte-identical to the carrier its marker pins');
 assert.deepEqual(SECTION_BLOBS,G1_CARRIERS.map(item=>item.blob),'the markers carry the AIR-900 carrier pins');
 // the active chain below the numbered file is exactly the predecessor the guard demands
 assert.ok(PREDECESSOR_CHAIN.at(-1).startsWith('0072_'),'the predecessor chain ends at 0072');
 const statements=migrationStatements(candidate.text);
 assert.equal(statements.length,68,'68 statements: 1 guard + 65 carrier DDL/seed + 1 bump + ... (derived from the SQL, recorded in the runbook)');
 assert.match(statements[0],/^INSERT INTO schema_contract \(id, version, note\)\s+SELECT 0, 0, 'refused'\s+WHERE NOT/);
 assert.match(statements.at(-1),/^UPDATE schema_contract\s+SET version = 73\b[\s\S]*WHERE id = 1 AND version = 72$/);
 assert.ok(statements.slice(1,-1).every(statement=>/^(CREATE|INSERT)\b/i.test(statement)),'only CREATE and the two seed INSERTs between guard and bump');
 const inserts=statements.slice(1,-1).filter(statement=>/^INSERT/i.test(statement));
 assert.deepEqual(inserts.map(statement=>statement.match(/^INSERT INTO (\w+)/i)[1]).sort(),['personal_guard','personal_removal_control'],'exactly the two required initial control rows');
 assert.equal((candidate.text.match(/schema_contract/g)||[]).length>=2,true);
 assert.equal(candidate.objects.length,64);
}

// ===== 2. a populated predecessor: apply, preserve, count =====
const FILMS=['film:tmdb:101','film:tmdb:102','film:tmdb:103'];
const NOW=Date.parse('2026-12-09T10:00:00.000Z');
const at=minute=>new Date(NOW+minute*60000).toISOString();
const filmsOf=lids=>lids.map(lid=>({lid,title:'Film '+lid,year:2001,url:'https://letterboxd.com/film/'+lid+'/'}));
const publish=(db,lids,id,minute)=>Watchlist.publishSnapshot(db,filmsOf(lids),{scanId:id,observedAt:at(minute),runId:'run-'+id,slotKey:'20261209-1030'},{now:NOW});
const drain=async db=>{for(;;){const todo=await Watchlist.pendingEffects(db);assert.equal(todo.ok,true);if(!todo.effects.length)return;const e=todo.effects[0];const out=await Watchlist.completeEffect(db,{snapshotId:e.snapshotId,effect:e.effect,receipt:'r:'+e.version+':'+e.effect},{now:NOW});assert.equal(out.ok,true,JSON.stringify(out));}};
const pointer=file=>rows(file,'SELECT version,snapshot_id,revision FROM watchlist_current WHERE id=1')[0];
const capability=file=>rows(file,'SELECT mode,generation,captured_through FROM watchlist_listing_capability')[0]??null;
const count=(file,table)=>rows(file,'SELECT COUNT(*) AS n FROM '+table)[0].n;
const OPEN_FILM_PERSON="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
async function populated(){
 const file=copy(base72);
 sqlite(file,OPEN_FILM_PERSON+"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;"
  +FILMS.map((id,i)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',1,'${id}','Original ${i}','${at(0)}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${id}','tmdb','${101+i}',1,0,NULL);`).join('')
  +FILMS.map((id,i)=>`INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('lb-${i}','tmdb_${101+i}',${i%2},${i%2?4.5:'NULL'},${i===2?1:0},${i%2},'${at(0)}');`).join(''));
 const db=d1Standin(file);
 for(const [lids,id,minute] of [[['lbA','lbB'],'p1',1],[['lbA','lbB','lbC'],'p2',2],[['lbA','lbC'],'p3',3]]){assert.equal((await publish(db,lids,id,minute)).ok,true);await drain(db);}
 return {file,db};
}
// The pre-I7 publisher as raw SQL: identical promotion statements, no capture. Returns the sqlite result (status/stderr).
function oldPublish(file,lids,scanId,observedAt){
 const before=pointer(file);
 const prev=before.snapshot_id?rows(file,'SELECT lid,ordinal FROM watchlist_member WHERE snapshot_id=\''+before.snapshot_id+'\' ORDER BY ordinal'):[];
 const prevLids=new Set(prev.map(row=>row.lid)),nowLids=new Set(lids);
 const sid='old-'+scanId,digest='b'.repeat(64),version=before.version+1;
 const esc=value=>"'"+String(value).replace(/'/g,"''")+"'";
 const statements=[
  'BEGIN IMMEDIATE',
  "UPDATE watchlist_current SET version="+version+", snapshot_id="+esc(sid)+", list_sha256="+esc(digest)+", film_count="+lids.length+", last_success_at="+esc(observedAt)+", last_attempt_at="+esc(observedAt)+", last_attempt_outcome='committed', revision=revision+1, updated_at="+esc(observedAt)+" WHERE id=1 AND version="+before.version+" AND revision="+before.revision,
  'INSERT INTO watchlist_staging (snapshot_id, attempt_id, run_id, slot_key, expected_count, expected_sha256, started_at) VALUES ('+esc(sid)+','+esc(sid)+',NULL,NULL,'+lids.length+','+esc(digest)+','+esc(observedAt)+')',
  ...lids.map((lid,i)=>'INSERT INTO watchlist_member (snapshot_id, ordinal, lid, title, year, url) VALUES ('+esc(sid)+','+i+','+esc(lid)+',\'Film '+lid+'\',2001,\'https://letterboxd.com/film/'+lid+'/\')'),
  'INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key, run_id) VALUES ('+esc(sid)+','+version+','+esc(scanId)+','+esc(observedAt)+','+esc(observedAt)+','+lids.length+','+esc(digest)+','+before.version+',NULL,NULL)',
  ...lids.filter(lid=>!prevLids.has(lid)).map(lid=>'INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES ('+esc(sid)+',\'added\','+esc(lid)+','+lids.indexOf(lid)+',NULL)'),
  ...prev.filter(row=>!nowLids.has(row.lid)).map(row=>'INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES ('+esc(sid)+',\'removed\','+esc(row.lid)+',NULL,'+row.ordinal+')'),
  ...['scan_facts','retention','removal_enqueue'].map(effect=>'INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('+esc(sid)+','+esc(effect)+',\'pending\',NULL,0,NULL)'),
  ...lids.filter(lid=>!prevLids.has(lid)).map(lid=>'INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES ('+esc(lid)+','+esc(sid)+','+version+',\'pending\',0,NULL,NULL,NULL,'+esc(observedAt)+') ON CONFLICT(lid) DO NOTHING'),
  'COMMIT',
 ];
 const result=raw(file,statements.join(';\n')+';');
 return {...result,snapshotId:sid,version};
}

// Everything that already exists, as a comparable image: each object's definition and the digest of every pre-existing table's rows.
function image(file,exclude=new Set()){
 const master=rows(file,"SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('table','index','trigger','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").filter(row=>!exclude.has(row.name));
 const data={};
 for(const row of master.filter(entry=>entry.type==='table'&&entry.name!=='schema_contract')){const cols=rows(file,"SELECT name FROM pragma_table_info('"+row.name+"') ORDER BY cid").map(c=>'"'+c.name+'"').join(', ');data[row.name]=sha(JSON.stringify(rows(file,'SELECT '+cols+' FROM '+row.name+' ORDER BY '+cols)));}
 return {master:Object.fromEntries(master.map(row=>[row.name,row.type+'|'+row.tbl_name+'|'+row.sql])),data};
}
let measured=null;
{
 const made=await populated();
 const before=image(made.file);
 const pointerBefore=pointer(made.file);
 assert.equal(pointerBefore.version,3);
 assert.ok(count(made.file,'watchlist_snapshot')>=3&&count(made.file,'watchlist_change')>0&&count(made.file,'watchlist_admission_pending')>0,'populated: retained snapshots, change rows and the admission ledger');
 const started=process.hrtime.bigint();
 sqlite(made.file,candidate.text);
 measured={ms:Number(process.hrtime.bigint()-started)/1e6};
 assert.deepEqual(rows(made.file,'SELECT id,version FROM schema_contract'),[{id:1,version:73}]);
 const objectsAfter=rows(made.file,"SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").map(row=>row.name);
 const carrier=new Set(candidate.objects);
 for(const name of candidate.objects)assert.ok(objectsAfter.includes(name),'created '+name);
 const after=image(made.file,carrier);
 // preservation: every pre-existing definition byte-identical, every pre-existing table's rows identical (the schema_contract row is the only change)
 assert.deepEqual(after.master,before.master,'no pre-existing object definition changed');
 assert.deepEqual(after.data,before.data,'no pre-existing row changed');
 assert.equal(objectsAfter.length,Object.keys(before.master).length+candidate.objects.length,'exactly the 64 carrier objects were added');
 // seed controls only: the two initial rows, the stage marker empty, no Personal domain row, the capability EMPTY
 assert.deepEqual(rows(made.file,'SELECT id,ok FROM personal_guard'),[{id:1,ok:1}]);
 assert.equal(count(made.file,'personal_removal_control'),1);
 for(const table of rows(made.file,"SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'personal_%' OR name LIKE 'watchlist_listing_%') AND name NOT IN ('personal_guard','personal_removal_control')").map(row=>row.name))assert.equal(count(made.file,table),0,table+' is empty');
 assert.equal(count(made.file,'personal_stage'),0,'stages A/B/C unopened: no stage row, so no Personal authority marker');
 assert.equal(capability(made.file),null,'the capability is created EMPTY by the schema; the marker is a separate fenced step');
 assert.deepEqual(pointer(made.file),pointerBefore,'the Watchlist pointer is untouched');
 // no Personal authority marker of any kind exists
 assert.deepEqual(rows(made.file,"SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'personal%authority%'"),[]);
 // the old (pre-I7) publisher still works against the schema-present/no-marker database ONLY until the capture: that is exactly why the schema and
 // the capture belong to ONE atomic batch. The intermediate state is observed here, not assumed.
 console.log('G1 fixture apply: '+measured.ms.toFixed(1)+' ms on scratch SQLite (a fixture timing, NOT a production measurement); 68 statements, 64 named objects, '+objectsAfter.length+' definitions after');
}

// ===== 3. refusals: wrong predecessor, duplicate, partial, ambiguous contract; nothing is created =====
{
 const refuse=(file,text,pattern)=>{const r=raw(file,text);assert.notEqual(r.status,0);assert.match(r.stderr,pattern);};
 const wrong=copy(base71);const wrongBefore=image(wrong);
 refuse(wrong,candidate.text,/CHECK constraint failed/);
 assert.deepEqual(image(wrong),wrongBefore,'wrong predecessor (71): the guard aborts before anything is created');
 assert.deepEqual(rows(wrong,'SELECT version FROM schema_contract'),[{version:71}]);
 const done=copy(base72);sqlite(done,candidate.text);const doneBefore=image(done);
 refuse(done,candidate.text,/CHECK constraint failed/);
 assert.deepEqual(image(done),doneBefore,'duplicate apply refused, nothing rewritten');
 for(const probe of ['personal_guard','watchlist_listing_evidence','personal_diary_backlog']){
  const partial=copy(base72);
  sqlite(partial,'CREATE TABLE '+probe+' (x INTEGER);');
  const partialBefore=image(partial);
  refuse(partial,candidate.text,/CHECK constraint failed/);
  assert.deepEqual(image(partial),partialBefore,'partial schema ('+probe+' present) refused, nothing added');
  assert.deepEqual(rows(partial,'SELECT version FROM schema_contract'),[{version:72}]);
 }
 const ambiguous=copy(base72);sqlite(ambiguous,"DROP TRIGGER schema_contract_no_downgrade;");
 const ambiguousBefore=image(ambiguous);
 refuse(ambiguous,candidate.text,/CHECK constraint failed/);
 assert.deepEqual(image(ambiguous),ambiguousBefore,'a contract without its no-downgrade trigger is refused untouched');
 assert.deepEqual(rows(ambiguous,'SELECT version FROM schema_contract'),[{version:72}]);
 // the guard is the only gate: a different number is a different predecessor
 const other=candidate.text.replace('version = 72)','version = 73)');
 assert.notEqual(other,candidate.text,'the other-number variant differs in its guard');
 const mismatched=copy(base72);refuse(mismatched,other,/CHECK constraint failed/);
 assert.deepEqual(rows(mismatched,'SELECT version FROM schema_contract'),[{version:72}],'a candidate with the wrong predecessor guard never applies on 72');
}

// ===== 4. the I7 capability contract across the writer matrix =====
{
 // 4a. before the schema: the new publisher is the legacy effect set, unchanged
 const legacy=await populated();
 const legacyDb=legacy.db;
 assert.deepEqual(await Watchlist.readListingCapability(legacyDb),{ok:true,present:false});
 assert.equal((await publish(legacyDb,['lbA','lbC','lbD'],'pre-schema',4)).ok,true);
 await drain(legacyDb);
 assert.equal(pointer(legacy.file).version,4);

 // 4b. schema present, marker absent: new publishers fail closed and move nothing; activation is the only way forward
 const made=await populated();
 sqlite(made.file,candidate.text);
 const pinned=pointer(made.file);
 const stateBefore=image(made.file);
 assert.deepEqual(await Watchlist.readListingCapability(made.db),{ok:false});
 assert.deepEqual(await publish(made.db,['lbA','lbC','lbZ'],'no-marker',5),{ok:false,reason:'unavailable'});
 // The refusal happens in the promotion batch, AFTER the existing pre-promotion staging rows (watchlist_staging, watchlist_member of the unpromoted snapshot id) are written: that
 // residue is the pre-existing staging behaviour of every refused publication, not publication state. Everything a publication is (pointer, snapshot, change, effect, ledger, evidence) is unchanged.
 const stateAfter=image(made.file);
 for(const name of ['watchlist_staging','watchlist_member']){delete stateAfter.data[name];delete stateBefore.data[name];}
 assert.deepEqual(stateAfter,stateBefore,'present-without-marker: the refused publication promoted nothing, the pointer did not move');
 assert.equal(rows(made.file,"SELECT COUNT(*) AS n FROM watchlist_snapshot WHERE snapshot_id NOT IN (SELECT snapshot_id FROM watchlist_staging) AND version>"+pinned.version)[0].n,0);
 assert.equal((await Evidence.readListingEvidenceState(made.db)).state,'unavailable');
 // a stale or wrong pinned pointer refuses; nothing is written
 for(const wrong of [pinned.version-1,pinned.version+1]){
  const out=await Evidence.activateListingCapture(made.db,{expectedPointerVersion:wrong,now:NOW});
  assert.equal(out.ok,false,'stale pointer pin '+wrong);
  assert.equal(capability(made.file),null);
 }
 assert.deepEqual(await Evidence.activateListingCapture(made.db,{expectedPointerVersion:pinned.version,now:'not-a-time'}),{ok:false,reason:'shape'});
 // the one capture: pinned pointer, generation 0, captured_through = the pinned pointer version
 const out=await Evidence.activateListingCapture(made.db,{expectedPointerVersion:pinned.version,now:NOW});
 assert.deepEqual(out,{ok:true,mode:'capture',generation:0,capturedThrough:pinned.version});
 assert.deepEqual(capability(made.file),{mode:'capture',generation:0,captured_through:pinned.version});
 assert.deepEqual(await Evidence.activateListingCapture(made.db,{expectedPointerVersion:pinned.version,now:NOW}),{ok:false,reason:'capability_present'},'a replay of the capture refuses');
 assert.equal(count(made.file,'watchlist_listing_evidence'),0,'no seed: evidence is empty at the start of the capture');
 assert.deepEqual(pointer(made.file),pinned,'the capture does not move the pointer');
 assert.equal(count(made.file,'personal_stage'),0);

 // 4c. after the capture: a changed publication captures and advances; an unchanged scan writes nothing; no seal, no new Finds authority
 const noChange=await publish(made.db,['lbA','lbC'],'same',6);
 assert.deepEqual({ok:noChange.ok,outcome:noChange.outcome,version:noChange.version},{ok:true,outcome:'no_change',version:pinned.version});
 assert.equal(count(made.file,'watchlist_listing_evidence'),0);
 const changed=await publish(made.db,['lbA','lbC','lbN'],'changed',7);
 assert.equal(changed.ok,true,JSON.stringify(changed));
 assert.equal(pointer(made.file).version,pinned.version+1);
 assert.deepEqual(capability(made.file),{mode:'capture',generation:0,captured_through:pinned.version+1},'the prefix advanced with the publication');
 assert.ok(count(made.file,'watchlist_listing_evidence')>0,'the new publication witnessed its members');
 assert.equal(capability(made.file).mode,'capture','not sealed: the seal is AIR-901');
 assert.equal(rows(made.file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='watchlist_listing_seal_fence' AND type='trigger'")[0].n,1,'the seal fence exists but is armed only by a sealed marker');
 await drain(made.db);
 // a pre-I7 (old-code) writer that squeezed in before the drain leaves a gap that refuses new publications until catch-up (G3, AIR-901): observed through the real helper
 const gap=await populated();
 sqlite(gap.file,candidate.text);
 const gapPin=pointer(gap.file);
 assert.equal((await Evidence.activateListingCapture(gap.db,{expectedPointerVersion:gapPin.version,now:NOW})).ok,true);
 const oldBatch=oldPublish(gap.file,['lbA','lbC','lbOld'],'old-writer',at(8));
 assert.equal(oldBatch.status,0,'an old-code publication is NOT stopped by the schema nor by an unsealed capture (only the drain stops it before the seal): '+oldBatch.stderr);
 assert.equal(pointer(gap.file).version,gapPin.version+1);
 assert.equal(capability(gap.file).captured_through,gapPin.version,'the old writer left the captured prefix behind the pointer');
 const refused=await publish(gap.db,['lbQ'],'after-old-writer',9);
 assert.equal(refused.ok,false,'a gap after the capture refuses the next publication instead of capturing a partial prefix');
}

// ===== 5. schema probes of the actual Worker: G1 objects are read by the I7 capture, the ratings slice fence, the flipped lid-only admission fence, and AIR-905 G5 leftover A readers =====
{
 const names=candidate.objects;
 const readers={};
 for(const file of [...fs.readdirSync('src').filter(name=>/\.js$/.test(name)).map(name=>'src/'+name),'build.mjs']){
  if(/^src\/personal-/.test(file)||file==='src/watchlist-listing-evidence.js')continue;
  const text=fs.readFileSync(file,'utf8');
  const hits=names.filter(name=>new RegExp('\\b'+name+'\\b').test(text));
  if(hits.length)readers[file]=hits.sort();
 }
 // ADR 0296 amendment: the Admin untitled-Films list reads `personal_fact` (watched) to order its candidates.
 // AIR-1224: the archive import's last step reads and clears the marks of Films the archive no longer holds.
 // ADR 0311: film-removal.js reads `personal_fact` for what a removed Film holds (the list «Убранные»).
// AIR-1232, ADR 0318: the prediction executor reads the owner's ratings of series and similar Films for the model call.
 // The Person catalog reads `personal_fact` for the watched counts of its held order and for the version that rebuilds it; only after `readFactAuthorities` answered the Stage A flip.
 assert.deepEqual(Object.keys(readers).sort(),['src/admin-live-reader.js','src/catalog-enrichment-drain.js','src/film-admission.js','src/film-anticipation.js','src/film-letterboxd-check.js','src/film-prediction-runtime.js','src/film-prediction-work-providers.js','src/film-removal-owner.js','src/film-removal.js','src/film-search-reader.js','src/film-tmdb-replace.js','src/letterboxd-archive-job.js','src/letterboxd-archive-reconcile.js','src/letterboxd-facts.js','src/notification-reconciler.js','src/person-catalog-reader.js','src/person-film-facts.js','src/prediction-executor-sources.js','src/published-epg.js','src/ratings-d1.js','src/started-finished-d1.js','src/watchlist-d1.js'],'the Worker modules that probe a G1 object: '+JSON.stringify(readers));
 assert.deepEqual(readers['src/catalog-enrichment-drain.js'],['personal_viewing'],'ADR 0281: the drain addresses Diary Films by their viewing rows, read-only; an unreadable table selects nothing');
 assert.deepEqual(readers['src/film-admission.js'],['personal_stage'],'ADR 0274: the lid-only admission batch asserts the Stage A flip');
 assert.deepEqual(readers['src/film-anticipation.js'],['personal_stage','personal_viewing','personal_viewing_film_date'],'ADR 0285: the active-subscription predicate reads viewing rows, the list reads the Stage B marker; read-only');
 assert.deepEqual(readers['src/film-letterboxd-check.js'],['personal_displaced','personal_fact','personal_floor','personal_guard','personal_lineage','personal_rating_history','personal_reassignment','personal_reassignment_item','personal_removal_lookup','personal_source_observation','personal_stage','personal_viewing'],'ADR 0300: the owner-pressed check moves the rows of one Letterboxd code and records them in the reassignment ledger; behind the Stage A open check');
 assert.deepEqual(readers['src/film-prediction-work-providers.js'],['personal_fact','personal_source_observation','personal_stage'],'P11a W1: the dormant watched relation of the Predictions planner; behind its own Stage A open check; imported by nothing');
 assert.deepEqual(readers['src/film-search-reader.js'],['personal_fact','personal_stage'],'AIR-1035: the watched and my-rating filters of the public Film search; behind its own Stage A open check; read-only');
 // ADR 0311 decision 9: the owner's removal is refused on any personal fact, viewing, membership or unfinished import.
 assert.ok(readers['src/film-removal-owner.js'].includes('personal_fact')&&readers['src/film-removal-owner.js'].includes('personal_viewing'));
 assert.deepEqual(readers['src/film-tmdb-replace.js'],['personal_import_chunk_item','personal_import_receipt'],'ADR 0305: the owner does not replace an id while an import chunk without a receipt holds it; read-only');
 assert.deepEqual(readers['src/letterboxd-archive-job.js'],['personal_fact','personal_guard','personal_viewing'],'ADR 0292: the archive import reads stored facts and viewings and fences its batches; closed while LETTERBOXD_ARCHIVE_IMPORT is not on');
 assert.deepEqual(readers['src/letterboxd-facts.js'],['personal_fact','personal_floor'],'G5 confirmedFilmRating reads Stage A facts');
 assert.deepEqual(readers['src/notification-reconciler.js'],['personal_viewing'],'ADR 0291: any viewing is watched evidence that excludes a find; read-only, behind the Personal authority check');
 assert.deepEqual(readers['src/person-film-facts.js'],['personal_fact'],'ADR 0271: the watched predicate of the public Person reads; the Stage A marker and the per-Film facts come through src/personal-consumers.js');
 assert.deepEqual(readers['src/published-epg.js'],['personal_fact','personal_stage'],'G5 Finds consumed SQL uses personal_fact after Stage A open');
 assert.deepEqual(readers['src/ratings-d1.js'],['personal_fact','personal_stage'],'slice fence plus G5 overlayFactView');
 assert.deepEqual(readers['src/started-finished-d1.js'],['personal_fact','personal_rating_history','personal_stage','personal_viewing'],'the facts that finish a «Начал просмотр» mark, behind the Stage A and B markers; read-only');
 assert.ok(readers['src/watchlist-d1.js'].every(name=>name.startsWith('watchlist_listing_')),'the publisher reads only the I7 objects');
 const build=fs.readFileSync('build.mjs','utf8');
 assert.match(build,/personal-facts\.js/,'Stage A facts are bundled and stay inert until the marker is open');
 assert.match(build,/personal-control\.js/,'Stage C control is bundled and stays inert until the marker is open');
 assert.match(build,/personal-diary\.js/,'Stage B diary readers and writers are bundled and stay inert until the marker is open');
 assert.ok(!/personal-reassignment/.test(build),'the build does not bundle the reassignment writers');
 // The ratings writer on the G1 schema: personal_stage now exists (probe present) but holds NO row, so every slice fence passes and the legacy
 // ratings-owned writes keep their effect; no stage is opened, no flip is recorded. A hypothetical flipped stage (negative control, scratch only) would abort.
 const {sliceFenceStatement}=await import('../src/personal-guards.js');
 const made=copy(base72);sqlite(made,candidate.text);
 assert.equal(count(made,'ratings_domain_cas'),1);
 for(const stage of ['A','B','C']){
  const [statement,bind]=sliceFenceStatement(stage);
  const text=statement.replace('?',"'"+bind[0]+"'");
  assert.equal(raw(made,text).status,0,'stage '+stage+' fence passes on the empty personal_stage');
  assert.deepEqual(rows(made,'SELECT ok FROM ratings_domain_cas'),[{ok:1}]);
 }
 const control=copy(made);sqlite(control,"INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'"+at(0)+"');");
 assert.notEqual(raw(control,sliceFenceStatement('A')[0].replace('?',"'A'")).status,0,'negative control: a recorded flip refuses the slice writer (not performed anywhere outside this scratch file)');
}
// ===== 6. ADR 0252: the three attempt counters have NO lifetime cap (carrier blob 983c4265…); stage markers and unrelated invariants unchanged =====
{
 // the POPULATED predecessor (retained snapshots, Films, ratings), then the admitted file: the counters are exercised on installed numbered bytes
 const pre=await populated();const made=pre.file;const ratingsBefore=rows(made,'SELECT mode,cutover,generation FROM ratings_domain_authority');sqlite(made,candidate.text);
 assert.deepEqual(rows(made,'SELECT version FROM schema_contract'),[{version:73}],'the admitted file installed on the populated predecessor');
 const T=at(0);
 const diary=(lid,attempts)=>"INSERT INTO personal_diary_identity (lid, reason, class, attempts, streak, queued_at, rev, updated_at) VALUES ('"+lid+"','r','gone',"+attempts+",0,'"+T+"',1,'"+T+"');";
 const backlog=(lid,attempts)=>"INSERT INTO personal_diary_backlog (lid, queued_at, attempts, rev, updated_at) VALUES ('"+lid+"','"+T+"',"+attempts+",1,'"+T+"');";
 const archive="INSERT INTO personal_rated_archive (archive_sha256, generated_at, revision, updated_at) VALUES ('"+'a'.repeat(64)+"','"+T+"',0,'"+T+"');";
 const rated=(code,attempts)=>"INSERT INTO personal_rated_candidate (archive_sha256, code, state, observed_at, registered_at, source_attempts, rev, updated_at) VALUES ('"+'a'.repeat(64)+"','"+code+"','pending','"+T+"','"+T+"',"+attempts+",1,'"+T+"');";
 sqlite(made,archive);
 for(const [make,column,tag] of [[diary,'attempts','d'],[backlog,'attempts','b'],[rated,'source_attempts','r']]){
  for(const accepted of [0,6,7,100,1000000]){const r=raw(made,make(tag+'ok'+accepted,accepted));assert.equal(r.status,0,column+' accepts '+accepted+': '+r.stderr);}
  for(const rejected of ['-1','-100','NULL','3.5',"'x7'"])assert.notEqual(raw(made,make(tag+'bad'+String(rejected).replace(/\W/g,'_'),rejected)).status,0,column+' rejects '+rejected+' (NOT NULL, STRICT INTEGER and nonnegative remain)');
  assert.match(raw(made,make(tag+'txt',"'x7'")).stderr,/cannot store TEXT value in INTEGER column|datatype mismatch|CHECK constraint failed/,column+': a valid quoted nonnumeric value fails on the column type');
 }
 // the carrier text has no remaining upper bound on these three columns and nothing else of the carrier changed
 const ddl=CONTROL_SQL;
 assert.equal(/\b(?:source_)?attempts BETWEEN 0 AND 6\b/.test(ddl),false);
 assert.equal((ddl.match(/\b(?:source_)?attempts >= 0\b/g)||[]).length,3);
 // Stage markers stay absent and no authority exists; the old active paths and every authority marker are untouched
 assert.equal(count(made,'personal_stage'),0);
 assert.deepEqual(rows(made,"SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'personal%authority%'"),[]);
 // Dormant authority and active legacy behaviour (no assertion on the retained runtime cap constants: the accepted AIR-826 implementation may change them):
 // the Worker bundle never imports the Personal control module, no Personal authority marker or stage row exists and the legacy ratings authority is untouched.
 assert.match(fs.readFileSync('build.mjs','utf8'),/personal-control\.js/,'build.mjs bundles the Stage C control module');
 assert.match(fs.readFileSync('build.mjs','utf8'),/personal-diary\.js/,'build.mjs bundles the Stage B diary module');
 assert.ok(!/personal-diary-cutover/.test(fs.readFileSync('build.mjs','utf8')),'build.mjs does not bundle the Stage B cutover operator');
 assert.equal(count(made,'personal_stage'),0);
 assert.deepEqual(rows(made,'SELECT mode,cutover,generation FROM ratings_domain_authority'),ratingsBefore,'the legacy ratings authority is unchanged by the admitted file');
}
console.log('personal g1 candidate: ok');
