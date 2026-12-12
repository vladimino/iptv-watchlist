// AIR-928 (owner decision 12 Dec 2026, simplified variant B): offline proof of the PROTOTYPE of the one atomic D1 maintenance batch that physically retires the already-imported per-tick cohort
// (src/events-per-tick-retirement.js), over the REAL migrations, with the state a real earlier import leaves: the archive rows, alias keys and manifest rows are written by the PRE-AIR-928 importer
// (the current importer with exactly its new fail-closed guard cut out by an anchored patch, so the test fails loudly if the anchor moves). Scratch sqlite only: no R2, no production database.
// Proven here: the happy path leaves guards byte-identical, retained rows identical, sequence/watermark intact, and the importer able to continue; every false premise, a late failure and a mid-batch SQL error
// roll back to the exact before-image; a lost response is classified by reconcile; the statement set touches nothing but the proven cohort. NOT proven here: D1's own transport atomicity and transactional DDL.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Import from '../src/event-history-import.js';
import {historicalTick} from './events-per-tick-historical-fixtures.mjs';
import {CLASS,classifyObject} from '../src/events-per-tick-cohort.js';
import {MAX_COHORT,RETIREMENT_GUARDS,RetirementRefused,cohortJson,interpretState,reconcile,retirementBatch,stateStatements} from '../src/events-per-tick-retirement.js';
import {keyOf,legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';

const T=(minute,second=0)=>new Date(Date.UTC(2026,10,1,10,minute,second)).toISOString();
const exec=(file,text)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const failure=fn=>{try{fn();return null;}catch(error){return String(error.message);}};
const tamper=(w,trigger,statement)=>{const text=w.sql("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='"+trigger+"'")[0].sql;exec(w.file,'DROP TRIGGER '+trigger+';'+statement+';'+text+';');};

// ---- the pre-AIR-928 importer: the same module with its fail-closed guard cut out ---------------------------------------------------------------
const closure=(entry,seen=new Map())=>{
 const file=path.resolve(entry);
 if(seen.has(file))return seen;
 const text=fs.readFileSync(file,'utf8');seen.set(file,text);
 for(const match of text.matchAll(/from '(\.\/[^']+\.js)'/g))closure(path.join(path.dirname(file),match[1]),seen);
 return seen;
};
const oldDir=fs.mkdtempSync(path.join(os.tmpdir(),'per-tick-old-importer-'));
const sources=closure(new URL('../src/event-history-import.js',import.meta.url).pathname);
const GUARD=/\n if\(body\.type===COHORT_EVENT_TYPE\)\{[\s\S]*?\n \}\n/;
for(const [file,text] of sources){
 let next=text;
 if(file.endsWith('/event-history-import.js')){assert.ok(GUARD.test(text),'the fail-closed guard anchor exists');next=text.replace(GUARD,'\n');assert.notEqual(next,text);}
 fs.writeFileSync(path.join(oldDir,path.basename(file)),next);
}
const Old=await import(pathToFileURL(path.join(oldDir,'event-history-import.js')).href);

// ---- the fixture: ordinary Events and per-tick Events, imported by the old importer ----------------------------------------------------------------
const bytesOf=value=>new TextEncoder().encode(JSON.stringify(value));
const TICKS=[2,5,8,11].map((minute,index)=>historicalTick(index===3?'stopped':'compact',{id:'cet-'+(index+1),at:T(minute,30),startedAt:T(minute),films:index}));
function seedSource(source){
 putLegacy(source,legacy('w-1','watchlist',T(1),{outcome:'ok',added:[{id:'lid-a',title:'A',year:2000}],removed:[{id:'lid-b',title:'B',year:1999}]}));
 putLegacy(source,legacy('e-1','epg',T(3),{films:3}));
 putLegacy(source,legacy('n-1','enrichment',T(6),{details:{x:[1,2]},stage:'complete'}));
 putLegacy(source,legacy('r-1','ratings',T(9),{details:{added:[{id:'lid-c',title:'C',year:2001,rating:3}]}}));
 putLegacy(source,legacy('d-1','discovery',T(12),{kind:'hour',status:'idle'}));
 for(const tick of TICKS)putLegacy(source,tick);
}
async function build(){
 const w=world({source:memorySource({pageSize:4})});
 seedSource(w.source);
 await Old.listingPass(w.env,w.source);await Old.readPass(w.env,w.source);const apply=await Old.applyPass(w.env,w.source);
 assert.equal(apply.imported,9);assert.equal(apply.exceptions,0);
 // the cohort: the keys the classifier proves per-tick in R2, with the manifest facts of exactly those keys
 const cohort=[];
 for(const key of w.source.objects.keys()){
  const got=await w.source.get(key);
  if(classifyObject(key,got.body).class!==CLASS.PER_TICK)continue;
  const manifest=w.sql("SELECT event_id, etag, read_digest FROM event_import_manifest WHERE legacy_key='"+key+"'")[0];
  cohort.push({id:manifest.event_id,key,etag:manifest.etag,digest:manifest.read_digest});
 }
 assert.equal(cohort.length,4,'the four per-tick Events of the fixture are in the cohort, no ordinary Event is');
 return {w,cohort};
}
const read=async(w,cohort)=>{const statements=stateStatements(cohort);const results=await w.env.DB.batch(statements.map(item=>w.env.DB.prepare(item.sql).bind(...item.params)));return interpretState(results.map(item=>item.results));};
const send=async(db,batch)=>db.batch(batch.statements.map(item=>db.prepare(item.sql).bind(...item.params)));
const TABLES=['event_record','event_ref','event_source','event_legacy_key','event_import_manifest','event_import_pass','event_import_exception','event_import_disposition','event_authority','schema_contract'];
const snapshot=w=>({master:w.sql("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"),sequence:w.sql("SELECT name,seq FROM sqlite_sequence ORDER BY name"),
 tables:Object.fromEntries(TABLES.map(table=>[table,w.sql('SELECT * FROM '+table+' ORDER BY 1,2')]))});
const without=(rows,column,values)=>rows.filter(row=>!values.includes(row[column]));

// ---- 1. the happy path ----------------------------------------------------------------------------------------------------------------------------
{
 const {w,cohort}=await build();
 const ids=cohort.map(entry=>entry.id),keys=cohort.map(entry=>entry.key);
 const before=await read(w,cohort);
 assert.deepEqual(before.authority,{mode:'r2',generation:0});assert.equal(before.cohort.records,4);assert.equal(before.cohort.bound,4);assert.equal(before.otherCatalogEnrichment,0);
 assert.deepEqual(Object.keys(before.guards).sort(),[...RETIREMENT_GUARDS].sort());
 // before the cleanup the new importer's parity names every already-imported cohort object: an explained absence is only possible AFTER the retirement, never by masking
 {const early=await Import.verifyParity(w.env,w.source);assert.equal(early.ok,false,'parity does not wave the cohort through');assert.ok(JSON.stringify(early).includes('unmappable_now'),'the cohort is reported as unmappable now: '+JSON.stringify(early).slice(0,300));}
 const retained=snapshot(w);
 const batch=retirementBatch({cohort,before});
 assert.equal(batch.expected.removed,4);
 // the statement set touches nothing but the proven cohort and the three guards
 const deletes=batch.statements.filter(item=>/^DELETE/.test(item.sql));
 assert.deepEqual(deletes.map(item=>item.sql.match(/^DELETE FROM (\w+)/)[1]),['event_legacy_key','event_import_manifest','event_record']);
 for(const item of deletes)assert.ok(/IN \(SELECT json_extract\(value,'\$\.(id|key)'\) FROM json_each\(\?\)\)/.test(item.sql)&&!/DELETE FROM \w+ WHERE 1/.test(item.sql),'a delete is bound to the cohort list');
 assert.deepEqual(batch.statements.filter(item=>/^DROP/.test(item.sql)).map(item=>item.sql),RETIREMENT_GUARDS.map(name=>'DROP TRIGGER '+name));
 assert.deepEqual(batch.statements.filter(item=>/^CREATE TRIGGER/.test(item.sql)).map(item=>item.sql),RETIREMENT_GUARDS.map(name=>before.guards[name]),'the guards come back with the text read before');
 assert.ok(batch.statements.every(item=>item.params.length<=100),'within the D1 bound-value limit per statement');
 assert.ok(batch.statements.every(item=>!/\b(ALTER|CREATE (TABLE|INDEX)|DROP TABLE|PRAGMA|UPDATE)\b/i.test(item.sql)),'no schema edit, no pragma, no update');
 const batchBytes=batch.statements.reduce((sum,item)=>sum+item.sql.length+item.params.reduce((a,p)=>a+String(p).length,0),0);
 assert.ok(batchBytes<1048576,'one batch within the D1 request size');
 let batchDb=0;const standin=d1Standin(w.file,{maxBinds:100,onBatch:async()=>{batchDb++;}});
 await send(standin,batch);
 assert.equal(batchDb,1,'ONE batch carries the whole operation');
 const after=snapshot(w);
 assert.deepEqual(after.master,retained.master,'every guard, index and table definition is byte-identical');
 assert.deepEqual(after.sequence,retained.sequence,'the sequence counter is untouched');
 assert.deepEqual(after.tables.event_record,without(retained.tables.event_record,'id',ids),'retained Events are identical');
 assert.deepEqual(after.tables.event_legacy_key,without(retained.tables.event_legacy_key,'legacy_key',keys));
 assert.deepEqual(after.tables.event_import_manifest,without(retained.tables.event_import_manifest,'legacy_key',keys));
 for(const table of ['event_ref','event_source','event_import_pass','event_import_exception','event_import_disposition','event_authority','schema_contract'])assert.deepEqual(after.tables[table],retained.tables[table],table+' is untouched');
 assert.ok(after.tables.event_ref.length>0&&after.tables.event_ref.length===retained.tables.event_ref.length,'the children of the retained Events are all still there');
 assert.deepEqual(w.sql('PRAGMA foreign_key_check'),[]);assert.equal(w.sql('PRAGMA integrity_check')[0].integrity_check,'ok');
 assert.equal(reconcile({before,after:await read(w,cohort),cohort}).state,'applied');
 // the guards are back and effective
 for(const trigger of ['event_record_no_delete','event_legacy_key_no_delete','event_import_manifest_no_delete']){
  const table=trigger.replace('_no_delete','');
  const keyColumn=table==='event_record'?'id':'legacy_key';
  const message=failure(()=>exec(w.file,`DELETE FROM ${table} WHERE ${keyColumn} IN (SELECT ${keyColumn} FROM ${table} LIMIT 1);`));
  assert.ok(message&&message.includes(trigger),trigger+' refuses a delete again: '+message);
 }
 // sequence and watermark: the max seq is unchanged and the next admission is above it
 const maxBefore=Number(w.sql('SELECT max(seq) AS m FROM event_record')[0].m);
 putLegacy(w.source,legacy('late-1','epg',T(20),{films:9}));
 // the real importer continues over the same manifest once the cohort objects are gone from R2 (no pass runs in between in a real run)
 for(const key of keys)w.source.objects.remove(key);
 await Import.listingPass(w.env,w.source,{kind:'verification'});await Import.readPass(w.env,w.source);const next=await Import.applyPass(w.env,w.source);
 assert.equal(next.imported,1);assert.equal(next.exceptions,0);
 assert.ok(Number(w.sql('SELECT max(seq) AS m FROM event_record')[0].m)>maxBefore,'a new admission lands above the old watermark');
 const parity=await Import.verifyParity(w.env,w.source);
 assert.equal(parity.ok,true,'parity has no unexplained absence: '+JSON.stringify(parity.mismatches??parity));
}

// ---- 2. the new importer fails closed on a per-tick object that is still in R2 (the order of the cleanup matters, and the guard is why) -----------
{
 const w=world({source:memorySource({pageSize:4})});
 seedSource(w.source);
 await Import.listingPass(w.env,w.source);const readReport=await Import.readPass(w.env,w.source);
 assert.equal(readReport.exceptions,4,'every per-tick object is refused before admission');
 const apply=await Import.applyPass(w.env,w.source);
 assert.equal(apply.imported,5,'only the ordinary Events are admitted');
 assert.equal(Number(w.sql("SELECT count(*) AS n FROM event_record WHERE type='catalog_enrichment'")[0].n),0);
 const open=w.sql("SELECT code, json_extract(evidence,'$.reason') AS reason FROM event_import_exception WHERE state='open'");
 assert.equal(open.length,4);assert.ok(open.every(row=>row.code==='unmappable_shape'&&row.reason==='retired_per_tick_cohort'));
 const readiness=await Import.switchReadiness(w.env,{legacyLink:{settled:true},parity:{ok:true}});
 assert.equal(readiness.ready,false,'an open exception blocks readiness: nothing routes around it');
}

// ---- 3. a false premise aborts the whole batch and leaves the exact before-image -------------------------------------------------------------------
// Each drift is applied AFTER the plan was built from a clean read. `premise` is the abort code the database must answer with: a premise (`event_witness_unmatched`) or the fence stops the batch BEFORE any
// guard is dropped; a postcondition (`event_incomplete`) would only stop it after the deletes, and is not accepted here as the answer to a drift the premises exist to catch.
const WITNESS=/event_witness_unmatched/;
const drift={
 'authority moved to d1':[w=>exec(w.file,"UPDATE event_authority SET mode='d1', generation=1, switched_at='2026-12-12T10:00:00.000Z' WHERE id=1;"),/event_authority_fence/],
 'a cohort manifest digest moved':[w=>tamper(w,'event_import_manifest_guard',"UPDATE event_import_manifest SET read_digest='"+'ab'.repeat(32)+"' WHERE state='imported' AND event_id='cet-1'"),WITNESS],
 'a retention guard was replaced':[w=>exec(w.file,"DROP TRIGGER event_record_no_delete; CREATE TRIGGER event_record_no_delete BEFORE DELETE ON event_record BEGIN SELECT 1; END;"),WITNESS],
 // the total of every table is unchanged, so only the premise about catalog_enrichment rows outside the cohort can see it
 'a retained Event turned into an unproven catalog_enrichment row':[w=>tamper(w,'event_record_update_guard',"UPDATE event_record SET type='catalog_enrichment' WHERE id='e-1'"),WITNESS],
 'a retained Event was admitted meanwhile':[async w=>{putLegacy(w.source,legacy('late-2','epg',T(31),{films:1}));await Old.listingPass(w.env,w.source,{kind:'verification'});await Old.readPass(w.env,w.source);await Old.applyPass(w.env,w.source);},WITNESS],
 'a cohort admission generation no longer matches its manifest':[w=>exec(w.file,"UPDATE event_import_manifest SET applied_gen='"+'cd'.repeat(32)+"' WHERE event_id='cet-1';"),WITNESS],
 'the schema version moved':[w=>exec(w.file,"UPDATE schema_contract SET version = version + 1 WHERE id = 1;"),WITNESS],
 'an object was added to the schema':[w=>exec(w.file,"CREATE INDEX per_tick_probe ON event_import_pass (state);"),WITNESS],
 'a cohort Event gained a child row':[w=>tamper(w,'event_ref_insert_guard',"INSERT INTO event_ref (event_id, gen, role, ord, source_kind, source_ref) SELECT id, gen, 'film', 0, 'other', 'x' FROM event_record WHERE id='cet-2'"),/event_incomplete/],
};
for(const [name,[mutate,expected]] of Object.entries(drift)){
 const {w,cohort}=await build();
 const before=await read(w,cohort);
 const batch=retirementBatch({cohort,before});
 await mutate(w);
 const pre=snapshot(w);
 const message=await send(d1Standin(w.file,{maxBinds:100}),batch).then(()=>null,error=>String(error.message));
 assert.ok(message&&expected.test(message),'the batch refuses with '+expected+' when: '+name+' ('+message+')');
 assert.deepEqual(snapshot(w),pre,'nothing changed after an abort when: '+name);
}

// ---- 4. a late failure and a mid-batch SQL error roll everything back, guards included ---------------------------------------------------------------
for(const [name,rewrite,expected] of [
 ['a postcondition fails after every delete and every restore',sql=>sql.startsWith('INSERT INTO event_assert')&&sql.includes('+ (SELECT count(*) FROM event_legacy_key')?sql.replace(/ = 0\)/,' = 1)'):sql,/event_incomplete/],
 ['a guard comes back one byte different from the one read before',sql=>sql.startsWith('CREATE TRIGGER event_record_no_delete')?sql.replace('BEGIN','BEGIN '):sql,/event_witness_unmatched/],
 ['the restore of the last guard is not valid SQL',sql=>sql.startsWith('CREATE TRIGGER event_import_manifest_no_delete')?'CREATE TRIGGER broken broken':sql,/syntax|error/i],
 ['a delete is refused because a guard was not dropped',sql=>sql==='DROP TRIGGER event_record_no_delete'?'SELECT 1':sql,/event_record_no_delete/],
]){
 const {w,cohort}=await build();
 const before=await read(w,cohort);
 const pre=snapshot(w);
 const batch=retirementBatch({cohort,before});
 const message=await send(d1Standin(w.file,{maxBinds:100,rewrite}),batch).then(()=>null,error=>String(error.message));
 assert.ok(message&&expected.test(message),name+': '+message);
 assert.deepEqual(snapshot(w),pre,name+': the database is exactly the before-image, every guard present');
 assert.equal(reconcile({before,after:await read(w,cohort),cohort}).state,'unchanged',name);
}

// ---- 5. a lost response: reconcile reads the state and answers with the whole before-image, the whole after-image or a fault ---------------------------
{
 const {w,cohort}=await build();
 const before=await read(w,cohort);
 assert.equal(reconcile({before,after:await read(w,cohort),cohort}).state,'unchanged');
 await send(d1Standin(w.file,{maxBinds:100}),retirementBatch({cohort,before}));   // the response is "lost": only the readback decides
 const after=await read(w,cohort);
 assert.equal(reconcile({before,after,cohort}).state,'applied');
 // sending the same batch again is refused: the preflight cannot build it, and the old batch fails its premises in the database
 assert.throws(()=>retirementBatch({cohort,before:after}),error=>error instanceof RetirementRefused&&error.code==='cohort_not_exact');
 const stale=retirementBatch({cohort,before});
 const pre=snapshot(w);
 assert.ok(await send(d1Standin(w.file,{maxBinds:100}),stale).then(()=>null,error=>String(error.message)),'a replay of the stale batch aborts');
 assert.deepEqual(snapshot(w),pre,'and changes nothing');
 // a state that is neither image is a fault
 exec(w.file,'DROP TRIGGER event_record_no_delete;');
 const fault=reconcile({before,after:await read(w,cohort),cohort});
 assert.equal(fault.state,'uncertain');assert.ok(fault.diffs.includes('guards')&&fault.diffs.includes('objects'));
}

// ---- 5b. the attribution proves the WHOLE image, not the totals: any drift in what must not change, or a partial cohort, is 'uncertain' (no retry) ---------------------------
{
 const {w,cohort}=await build();
 const before=await read(w,cohort);
 assert.ok(before.retained.records.length>0&&before.retained.keys.length>0&&before.retained.manifest.length>0&&before.children&&before.children.refs>0,'the before-image carries the full retained image and the child totals');
 await send(d1Standin(w.file,{maxBinds:100}),retirementBatch({cohort,before}));
 const applied=await read(w,cohort);
 assert.equal(reconcile({before,after:applied,cohort}).state,'applied');
 const clone=value=>JSON.parse(JSON.stringify(value));
 const uncertain=(name,mutate,from=applied)=>{const after=clone(from);mutate(after);const result=reconcile({before,after,cohort});assert.equal(result.state,'uncertain',name+': '+JSON.stringify(result));return result;};
 // the totals are the same everywhere; only one field of one retained row differs
 assert.ok(uncertain('a retained Event differs in one field',after=>{after.retained.records[0].published_at='2000-01-01T00:00:00.000Z';}).diffs.includes('retained_image'));
 assert.ok(uncertain('a retained Event was swapped for another with the same count',after=>{after.retained.records[0].id='other-id';}).diffs.includes('retained_image'));
 assert.ok(uncertain('a retained manifest row differs',after=>{after.retained.manifest[0].applied_gen='f'.repeat(64);}).diffs.includes('retained_image'));
 assert.ok(uncertain('a retained key points elsewhere',after=>{after.retained.keys[0].event_id='other-id';}).diffs.includes('retained_image'));
 assert.ok(uncertain('a child table changed',after=>{after.children.refs+=1;}).diffs.includes('children_totals'));
 assert.ok(uncertain('a child row of the cohort is left behind',after=>{after.cohort.refs=1;}).diffs.includes('cohort_partial'));
 assert.ok(uncertain('the cohort is partly gone',after=>{after.cohort.records=2;}).diffs.includes('cohort_partial'));
 assert.ok(uncertain('a part of the image could not be read',after=>{after.retained=null;}).diffs.includes('retained_image'));
 assert.ok(uncertain('an empty readback is not a match',after=>{after.totals=null;}).diffs.includes('totals'));
 assert.ok(uncertain('the sequence counter moved',after=>{after.totals.counter+=1;}).diffs.includes('totals_after_image'));
 // the same holds for the 'unchanged' answer
 const fresh=await build();const beforeFresh=await read(fresh.w,fresh.cohort);
 assert.equal(reconcile({before:beforeFresh,after:clone(beforeFresh),cohort:fresh.cohort}).state,'unchanged');
 const drifted=clone(beforeFresh);drifted.retained.manifest[0].etag='changed';
 assert.equal(reconcile({before:beforeFresh,after:drifted,cohort:fresh.cohort}).state,'uncertain','an image that is not the before-image is never reported as unchanged');
}

// ---- 6. refusals before any statement is built ---------------------------------------------------------------------------------------------------
{
 const {w,cohort}=await build();
 const before=await read(w,cohort);
 const code=fn=>{try{fn();return null;}catch(error){return error instanceof RetirementRefused?error.code:'unexpected:'+error.message;}};
 assert.equal(code(()=>cohortJson([])),'cohort_empty');
 assert.equal(code(()=>cohortJson(Array.from({length:MAX_COHORT+1},(_,i)=>({id:'a'+i,key:keyOf('a'+i,T(1)),etag:'e',digest:'a'.repeat(64)})))),'cohort_too_large');
 assert.equal(code(()=>cohortJson([{...cohort[0],extra:1}])),'cohort_entry_shape');
 assert.equal(code(()=>cohortJson([{...cohort[0],digest:'xyz'}])),'cohort_entry_value');
 assert.equal(code(()=>cohortJson([{...cohort[0],id:'other-id'}])),'cohort_key_id_mismatch');
 assert.equal(code(()=>cohortJson([cohort[0],cohort[0]])),'cohort_duplicate');
 assert.equal(code(()=>retirementBatch({cohort,before:{...before,authority:{mode:'d1',generation:1}}})),'authority_not_r2_gen0');
 assert.equal(code(()=>retirementBatch({cohort,before:{...before,guards:{...before.guards,event_record_no_delete:'CREATE TRIGGER other BEFORE DELETE ON x BEGIN SELECT 1; END'}}})),'guard_text_missing');
 assert.equal(code(()=>retirementBatch({cohort,before:{...before,totals:{...before.totals,counter:null}}})),'state_incomplete');
 assert.equal(code(()=>retirementBatch({cohort,before:{...before,cohort:{...before.cohort,records:3}}})),'cohort_not_exact');
 assert.equal(code(()=>retirementBatch({cohort,before:{...before,cohort:{...before.cohort,refs:1}}})),'incomplete');
 assert.equal(code(()=>retirementBatch({cohort,before:{...before,otherCatalogEnrichment:1}})),'unproven_catalog_enrichment_rows','a catalog_enrichment row outside the proven cohort is never retired around');
 assert.equal(code(()=>retirementBatch({cohort:cohort.slice(0,3),before})),'cohort_not_exact','a cohort smaller than what the database holds for it is refused, never partially retired');
}
fs.rmSync(oldDir,{recursive:true,force:true});
console.log('events-per-tick-retirement: ok');
