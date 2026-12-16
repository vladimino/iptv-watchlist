// AIR-962 (ADR 0244 D8b-pre): the offline full-credits parity census (scripts/catalog-credits-census.mjs). Real migrated schema (sqlite3 CLI), synthetic ids only, a LOCAL replica only.
// Nothing here reads production, calls a provider or writes anything but scratch databases in the OS temp directory.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import * as C from '../scripts/catalog-credits-census.mjs';
import {CHUNK_SIZE,chunkCredits,expectedDigest} from '../src/catalog-enrichment-plan.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-credits-census-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const run=(file,text,json=false)=>{const r=spawnSync('sqlite3',[...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+(json?';':''),encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return json&&o?JSON.parse(o):o;};
const T='2026-12-16T10:00:00.000Z';
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const closed=path.join(root,'closed.sqlite'),template=path.join(root,'template.sqlite');
run(closed,chain);                                    // authority still R2: the census must STOP
fs.copyFileSync(closed,template);
for(const text of ["UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])run(template,text);
assert.deepEqual(run(template,'SELECT mode,cutover FROM film_person_authority',true),[{mode:'d1',cutover:'open'}]);

// ---- a world builder: films, persons, stored credits, plan rows ----
let worlds=0;
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const fid=n=>'film:f'+String(n).padStart(4,'0'),pid=(role,key)=>'person:'+role+'/'+key;
const World=()=>{
 const file=path.join(root,'w'+(worlds++)+'.sqlite');fs.copyFileSync(template,file);
 const sql=[];const persons=new Set(),films=new Set();
 const w={file,sql,
  film(id){if(!films.has(id)){films.add(id);sql.push(`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(T)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(T)});`);}return w;},
  person(id){if(!persons.has(id)){persons.add(id);sql.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(T)});`);}return w;},
  credit(film,person,role,ordinal){w.film(film).person(person);sql.push(`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES (${q(film)},${q(person)},${q(role)},${ordinal});`);return w;},
  filmRow(film,status='active',epoch=3){w.film(film);sql.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at,plan_epoch) VALUES (${q(film)},'film','*',0,${q(status)},${q(T)},${q(T)},${epoch});`);return w;},
  slot(film,{source='letterboxd',slot=0,status='complete',reason=null,version='v1',epoch=1,expected=null,gaps=null}){w.film(film);sql.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at,refresh_epoch,source_version,expected_json,gaps_json) VALUES (${q(film)},'credits',${q(source)},${slot},${q(status)},${q(reason)},${q(T)},${q(T)},${epoch},${q(version)},${q(expected&&JSON.stringify(expected))},${q(gaps&&JSON.stringify(gaps))});`);return w;},
  // the whole expected set as the producer persists it: chunks of CHUNK_SIZE, one digest, one total
  async plan(film,pairs,{source='letterboxd',status='complete',statuses=null,gaps=null,version='v1',skip=[]}={}){
   const items=pairs.map(([personId,role])=>({personId,role}));const chunks=chunkCredits(items),digest=await expectedDigest(items);
   for(const chunk of chunks){if(skip.includes(chunk.slot))continue;w.slot(film,{source,slot:chunk.slot,status:statuses?statuses[chunk.slot]:status,version,expected:{digest,total:chunks.length,items:chunk.items.map(item=>[item.personId,item.role])},gaps});}
   return w;},
  exec(){run(file,sql.join('\n'));sql.length=0;return w;},
  reader(){return C.sqliteReplicaReader(file);}
 };
 return w;
};
const census=(world,options={})=>C.runCensus({read:world.reader(),now:()=>T,...options});
const stops=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.stack).slice(0,300));return error;}assert.fail('expected '+reason);};

// ======== 1. the full supported set, not a UI cap, not "one slot complete" ========
{
 const w=World();
 // F1: exact parity, one person as BOTH director and actor (two distinct pairs), more actors than any display cap
 const a=[];for(let i=0;i<12;i++)a.push([pid('actor','a'+i),'actor']);a.push([pid('director','d1'),'director'],[pid('actor','d1'),'actor']);
 await w.filmRow(fid(1)).plan(fid(1),a);a.forEach(([person,role],index)=>w.credit(fid(1),person,role,index));
 // F2: 120 expected pairs = 3 slots (50,50,20), all stored; one superseded old slot (slot 3) of an earlier plan, excluded and counted
 const big=[];for(let i=0;i<120;i++)big.push([pid('actor','b'+i),'actor']);
 await w.filmRow(fid(2)).plan(fid(2),big);big.forEach(([person,role],index)=>w.credit(fid(2),person,role,index));
 w.slot(fid(2),{slot:3,status:'not_applicable',reason:'superseded_plan'});
 // F3: two expected missing from stored; F4: extra stored pairs (same and other namespace)
 const m=[[pid('actor','m1'),'actor'],[pid('actor','m2'),'actor'],[pid('director','m3'),'director']];
 await w.filmRow(fid(3)).plan(fid(3),m);w.credit(fid(3),pid('actor','m1'),'actor',0);
 await w.filmRow(fid(4)).plan(fid(4),[[pid('actor','e1'),'actor']]);
 w.credit(fid(4),pid('actor','e1'),'actor',0).credit(fid(4),pid('actor','e2'),'actor',1).credit(fid(4),pid('tmdb_actor','e3'),'actor',2);
 w.exec();
 const report=await census(w);
 assert.equal(report.verdict,'consistent',JSON.stringify(report.reasons));
 assert.equal(report.accounting.keysRead,4);assert.equal(report.accounting.classified,4);
 assert.equal(report.classes.plan_current,4);
 const p=report.pairs['plan_current/letterboxd'];
 assert.equal(p.films,4);assert.equal(p.expected,14+120+3+1);assert.equal(p.missing,2);assert.equal(p.extra,2);
 assert.deepEqual(p.missingByRole,{director:1,actor:1});
 assert.equal(p.extraSameNamespace,1);assert.equal(p.extraOtherNamespace,1);
 assert.equal(p.filmsExact,2);assert.equal(p.filmsWithMissing,1);assert.equal(p.filmsWithExtra,1);
 assert.deepEqual(report.planIdentity.totalSlotsHistogram,{1:3,3:1});
 assert.equal(report.planIdentity.supersededSlotsExcluded,1);
 assert.equal(report.planIdentity.digestVerified,4);
 assert.ok(CHUNK_SIZE===50);
}

// ======== 2. no plan, typed absence, gaps, incomplete and stale plans are DISTINCT classes ========
const rawSlot=(w,id,fields)=>{w.film(id);w.sql.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at,expected_json) VALUES (${q(id)},'credits','letterboxd',${fields.slot},'due',${q(T)},${q(T)},${q(fields.expected)});`);};
let sanitized;
{
 const w=World();
 w.credit(fid(1),pid('actor','x'),'actor',0);                                   // stored credits and no plan rows: "no plan yet"
 w.filmRow(fid(2)).slot(fid(2),{source:'tmdb',status:'not_applicable',reason:'other_credit_source'});
 w.filmRow(fid(3)).slot(fid(3),{status:'not_applicable',reason:'credits_namespace_not_applicable'});
 w.filmRow(fid(4)).slot(fid(4),{status:'complete_with_gaps',reason:'credits_other_namespace',gaps:['credits_other_namespace']});
 // typed gaps INSIDE a valid plan: a name-only credit (its NAME must never reach the report) and directors_not_recognized
 await w.filmRow(fid(5)).plan(fid(5),[[pid('actor','g1'),'actor']],{gaps:[{gap:'name_only_credit',name:'Secret Name'},{gap:'directors_not_recognized'}]});w.credit(fid(5),pid('actor','g1'),'actor',0);
 // stale: slot 1 of 2 still due; the stored set is complete, so it is still compared
 const st=[];for(let i=0;i<60;i++)st.push([pid('actor','s'+i),'actor']);
 await w.filmRow(fid(6)).plan(fid(6),st,{statuses:['complete','due']});st.forEach(([person,role],index)=>w.credit(fid(6),person,role,index));
 // incomplete plans: a missing slot, a wrong digest, slots that disagree on total, only superseded slots, an unreadable expected set (two shapes)
 const three=[];for(let i=0;i<120;i++)three.push([pid('actor','t'+i),'actor']);
 await w.filmRow(fid(7)).plan(fid(7),three,{skip:[1]});
 w.filmRow(fid(8)).slot(fid(8),{slot:0,expected:{digest:'0'.repeat(64),total:1,items:[[pid('actor','z1'),'actor']]}});
 const fifty=[];for(let i=0;i<50;i++)fifty.push([pid('actor','u'+i),'actor']);
 w.filmRow(fid(9)).slot(fid(9),{slot:0,expected:{digest:'d',total:2,items:fifty}}).slot(fid(9),{slot:1,expected:{digest:'d',total:3,items:fifty}});
 w.filmRow(fid(10)).slot(fid(10),{status:'not_applicable',reason:'superseded_plan'});
 w.filmRow(fid(11));rawSlot(w,fid(11),{slot:0,expected:'{"digest":"x"}'});
 w.filmRow(fid(12));rawSlot(w,fid(12),{slot:0,expected:'{"items":5}'});
 w.filmRow(fid(13),'identity_disagreement');                                    // a conflict, typed, not compared
 w.exec();
 const report=await census(w);
 assert.equal(report.verdict,'consistent',JSON.stringify(report.reasons));
 const k=report.classes;
 assert.equal(report.accounting.classified,13);
 assert.equal(k.no_plan,1);
 assert.equal(k.no_credit_source,2);assert.equal(k['no_credit_source:other_credit_source'],1);assert.equal(k['no_credit_source:credits_namespace_not_applicable'],1);
 assert.equal(k.typed_gap,1);assert.equal(k['typed_gap:credits_other_namespace'],1);
 assert.equal(k.plan_current,1);assert.equal(k.plan_stale,1);
 assert.equal(k.plan_incomplete,6);
 assert.equal(k['plan_incomplete:slots_not_contiguous'],1);assert.equal(k['plan_incomplete:digest_mismatch'],1);assert.equal(k['plan_incomplete:slots_disagree'],1);
 assert.equal(k['plan_incomplete:only_superseded'],1);assert.equal(k['plan_incomplete:expected_unreadable'],2);
 assert.equal(k.identity_conflict,1);
 assert.equal(k.unknown,undefined);
 assert.deepEqual(report.gaps,{films:2,byName:{credits_other_namespace:1,name_only_credit:1,directors_not_recognized:1},nameOnlyCredits:1});
 assert.equal(report.pairs['plan_stale/letterboxd'].expected,60);assert.equal(report.pairs['plan_stale/letterboxd'].missing,0);
 assert.equal(report.planIdentity.pendingSlotFilms,1);
 // no_plan, typed absence, gaps and incomplete plans are never compared: no pair totals for them
 assert.deepEqual(Object.keys(report.pairs).sort(),['plan_current/letterboxd','plan_stale/letterboxd']);
 sanitized=JSON.stringify(report);
 assert.ok(!/Secret Name|film:|person:|f00\d\d/.test(sanitized),'the report is aggregate-only: no Film id, Person id or name');
}

// ======== 3. redirects: a person redirect resolves on both sides; a chain beyond the hop cap is unknown, never a guess ========
{
 const w=World();
 w.filmRow(fid(1)).film(fid(2));
 await w.plan(fid(1),[[pid('actor','old'),'actor'],[pid('director','dold'),'director']]);
 w.credit(fid(1),pid('actor','new'),'actor',0).credit(fid(1),pid('director','dnew'),'director',1);
 w.person(pid('actor','old')).person(pid('director','dold'));
 w.sql.push(`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES (${q(pid('actor','old'))},${q(pid('actor','new'))},${q(T)});INSERT INTO person_redirect (from_id,to_person_id,at) VALUES (${q(pid('director','dold'))},${q(pid('director','dnew'))},${q(T)});`);
 // F2: a chain of 6 hops, longer than REDIRECT_HOPS
 await w.filmRow(fid(2)).plan(fid(2),[[pid('actor','c0'),'actor']]);
 for(let i=0;i<=6;i++)w.person(pid('actor','c'+i));
 w.credit(fid(2),pid('actor','c6'),'actor',0);
 for(let i=0;i<6;i++)w.sql.push(`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES (${q(pid('actor','c'+i))},${q(pid('actor','c'+(i+1)))},${q(T)});`);
 w.exec();
 const report=await census(w);
 assert.equal(report.classes.plan_current,1,'the redirected Film is an exact match');
 assert.equal(report.pairs['plan_current/letterboxd'].redirected,2,'the two expected ids resolve through a redirect to the stored canonical targets');
 assert.equal(report.pairs['plan_current/letterboxd'].missing,0);assert.equal(report.pairs['plan_current/letterboxd'].extra,0);
 assert.equal(report.classes.unknown,1);assert.equal(report.classes['unknown:redirect_unresolved'],1);
 assert.equal(report.verdict,'unknown');assert.ok(report.reasons.includes('films_unknown'));
}

// ======== 4. Film redirect sources are excluded and counted ========
{
 const w=World();
 await w.filmRow(fid(1)).plan(fid(1),[[pid('actor','a'),'actor']]);w.credit(fid(1),pid('actor','a'),'actor',0);
 w.film(fid(2));w.sql.push(`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(fid(2))},${q(fid(1))},${q(T)});`);
 w.exec();
 const report=await census(w);
 assert.equal(report.accounting.filmRedirectSourcesExcluded,1);assert.equal(report.accounting.keysRead,1);assert.equal(report.accounting.eligibleAtPreRead,1);
}

// ======== 5. authority and read failures: STOP or unknown, explicit ========
{
 const w=World();w.filmRow(fid(1)).exec();
 // authority not open: the closed (R2) database
 const closedCopy=path.join(root,'closed-copy.sqlite');fs.copyFileSync(closed,closedCopy);
 const e=await stops(C.runCensus({read:C.sqliteReplicaReader(closedCopy),now:()=>T}),'authority_not_open');assert.equal(e.details.mode,'r2');
 // a marker row that is missing
 await stops(C.runCensus({read:async sql=>sql===C.READ_STATEMENTS.marker?[]:[],now:()=>T}),'authority_marker_missing');
 // a page statement that fails once is retried and the run stays consistent; one that keeps failing is counted, never reported as "missing"
 const inner=w.reader();let failedOnce=false;
 const once=await C.runCensus({read:(sql,params)=>{if(sql===C.READ_STATEMENTS.state&&!failedOnce){failedOnce=true;throw new Error('transient');}return inner(sql,params);},now:()=>T});
 assert.equal(once.verdict,'consistent');assert.equal(once.accounting.readFailed,0);
 const always=await C.runCensus({read:(sql,params)=>{if(sql===C.READ_STATEMENTS.credits)throw new Error('down');return inner(sql,params);},now:()=>T});
 assert.equal(always.verdict,'unknown');assert.ok(always.reasons.includes('read_failed'));assert.equal(always.accounting.readFailed,1);assert.equal(always.accounting.classified,0);
 assert.equal(always.classes.no_plan,undefined,'an unread Film is never counted as no_plan or missing');
 // a malformed answer and a reader that reports a write
 await stops(C.runCensus({read:async()=>({nope:1}),now:()=>T}),'read_malformed');
 await stops(C.runCensus({read:async(sql,params)=>({results:await inner(sql,params),meta:{rows_read:1,changes:1}}),now:()=>T}),'read_reported_writes');
 // the marker moved during the run: STOP, with the counts it did read
 let markerReads=0;
 const moved=await C.runCensus({read:async(sql,params)=>{const rows=await inner(sql,params);if(sql===C.READ_STATEMENTS.marker&&++markerReads===2)return rows.map(row=>({...row,generation:Number(row.generation)+1}));return rows;},now:()=>T});
 assert.equal(moved.verdict,'stop');assert.ok(moved.reasons.includes('marker_changed'));
 // a replica that does not exist, and a schema that does not have the table: the run stops before any page
 assert.throws(()=>C.sqliteReplicaReader(path.join(root,'nope.sqlite')),error=>error.reason==='replica_missing');
}

// ======== 6. a Film that moves while its page is read: re-read once, within an allowance, otherwise unresolved ========
{
 const build=async()=>{const w=World();for(let i=1;i<=20;i++){await w.filmRow(fid(i)).plan(fid(i),[[pid('actor','p'+i),'actor']]);w.credit(fid(i),pid('actor','p'+i),'actor',0);}return w.exec();};
 // one Film changes once, between its two witness reads: the first read of it is discarded, the re-read is stable
 {
  const w=await build();const inner=w.reader();let done=false;
  const late=()=>run(w.file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(pid('actor','late'))},'actor/late',1,${q(T)});INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES (${q(fid(5))},${q(pid('actor','late'))},'actor',9);`);
  const report=await C.runCensus({read:(sql,params)=>{const rows=inner(sql,params);if(sql===C.READ_STATEMENTS.credits&&!done){done=true;late();}return rows;},now:()=>T,pageSize:20});
  assert.equal(report.accounting.movedFilms,1);assert.equal(report.accounting.movedResolvedByReread,1);assert.equal(report.accounting.movedUnresolved,0);
  assert.equal(report.verdict,'consistent');assert.equal(report.accounting.classified,20);
  assert.equal(report.pairs['plan_current/letterboxd'].extra,1,'the re-read sees the late credit');
 }
 // a Film that keeps moving: counted unresolved, the verdict is unknown, never a mixed read presented as a result
 {
  const w=await build();const inner=w.reader();let n=0;
  const report=await C.runCensus({read:(sql,params)=>{const rows=inner(sql,params);if(sql===C.READ_STATEMENTS.credits){n++;run(w.file,`UPDATE canonical_revision SET revision=revision+1 WHERE kind='film' AND id=${q(fid(7))}`);}return rows;},now:()=>T,pageSize:20});
  assert.equal(report.accounting.movedUnresolved,1);assert.equal(report.verdict,'unknown');assert.ok(report.reasons.includes('moved_unresolved'));
  assert.equal(report.accounting.classified,19);
 }
}

// ======== 7. bounded page continuity and accounting; the pinned high water and drift ========
{
 const w=World();
 for(let i=1;i<=37;i++){await w.filmRow(fid(i)).plan(fid(i),[[pid('actor','q'+i),'actor']]);w.credit(fid(i),pid('actor','q'+i),'actor',0);}
 w.exec();
 const seen=new Set();const sent=[];
 const inner=w.reader();
 const report=await C.runCensus({read:(sql,params)=>{sent.push(sql);return inner(sql,params);},now:()=>T,pageSize:7,hooks:{afterKeys:async({ids})=>{for(const id of ids){assert.ok(!seen.has(id),'a key is never read twice');seen.add(id);}}}});
 assert.equal(seen.size,37);assert.equal(report.accounting.pages,6);assert.equal(report.accounting.keysRead,37);assert.equal(report.accounting.classified,37);assert.equal(report.accounting.populationDrift,0);
 assert.ok(report.cost.statements<=report.cost.statementBudget,'statements within the pinned budget');
 const pinned=new Set(Object.values(C.READ_STATEMENTS));
 assert.ok(sent.every(text=>pinned.has(text)),'every statement sent is one of the pinned texts');
 assert.equal(report.cost.statementsDigest,C.statementsDigest());
 assert.ok(report.cost.byKind.keys===7,'six full-or-partial pages and the closing empty page');
 // a Film admitted ABOVE the pinned high water during the run is not read; the end count shows the drift, within the allowance
 const w2=World();for(let i=1;i<=37;i++){await w2.filmRow(fid(i)).plan(fid(i),[[pid('actor','q'+i),'actor']]);w2.credit(fid(i),pid('actor','q'+i),'actor',0);}w2.exec();
 const grown=await C.runCensus({read:w2.reader(),now:()=>T,pageSize:7,hooks:{afterKeys:async({page})=>{if(page===1)run(w2.file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(fid(9000))},1,${q(T)})`);}}});
 assert.equal(grown.accounting.keysRead,37);assert.equal(grown.accounting.eligibleAtEnd,38);assert.equal(grown.accounting.populationDrift,1);assert.equal(grown.verdict,'consistent');
 // drift beyond the allowance is `unknown`
 const w3=World();for(let i=1;i<=20;i++)w3.filmRow(fid(i));w3.exec();
 const heavy=await C.runCensus({read:w3.reader(),now:()=>T,pageSize:5,hooks:{afterKeys:async({page})=>{if(page===1)for(let i=0;i<5;i++)run(w3.file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(fid(9100+i))},1,${q(T)})`);}}});
 assert.equal(heavy.verdict,'unknown');assert.ok(heavy.reasons.includes('population_drift_exceeded'));
 // an empty catalog is a consistent zero, not an error
 const empty=World();
 const zero=await census(empty);assert.equal(zero.verdict,'consistent');assert.equal(zero.accounting.keysRead,0);
 // page size bounds
 await stops(census(empty,{pageSize:0}),'page_size_out_of_range');await stops(census(empty,{pageSize:C.PAGE_SIZE_CAP+1}),'page_size_out_of_range');
}

// ======== 8. read-only: the gate, the unchanged database, unreachable from runtime, one pinned operator ========
{
 for(const bad of ['INSERT INTO film VALUES (1)','UPDATE film SET id=1','DELETE FROM film','PRAGMA writable_schema=1','SELECT 1; DROP TABLE film','WITH x AS (SELECT 1) DELETE FROM film','ATTACH DATABASE \'x\' AS y','CREATE TABLE t (a)'])assert.throws(()=>C.assertReadOnly(bad),error=>error.reason==='statement_not_read_only',bad);
 for(const good of Object.values(C.READ_STATEMENTS))assert.equal(C.assertReadOnly(good),good);
 const w=World();await w.filmRow(fid(1)).plan(fid(1),[[pid('actor','a'),'actor']]);w.credit(fid(1),pid('actor','a'),'actor',0);w.exec();
 const digest=()=>crypto.createHash('sha256').update(fs.readFileSync(w.file)).digest('hex');
 const before=digest();await census(w);assert.equal(digest(),before,'a census run leaves the database byte-identical');
 // the replica reader opens the file read-only: a write through it fails
 assert.notEqual(spawnSync('sqlite3',['-readonly',w.file,'DELETE FROM film']).status,0,'a read-only sqlite connection refuses a write');
 const source=fs.readFileSync('scripts/catalog-credits-census.mjs','utf8');
 assert.ok(source.includes("['-readonly','-json','-bail',file]"),'the replica reader opens the file read-only');
 assert.deepEqual([...source.matchAll(/from '\.\.\/src\/([^']+)'/g)].map(match=>match[1]),['catalog-enrichment-plan.js'],'the only src import is the pure planner');
 assert.ok(!/\b(fetch|XMLHttpRequest|process\.env|writeFileSync\([^)]*(?!wx))\b/.test(source.replace(/writeFileSync\(args\.reportFile[^)]*\)/,'')),'no network, no environment, no other write');
 const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(path.join(dir,entry.name)):[path.join(dir,entry.name)]);
 for(const file of walk('src').filter(name=>/\.(js|mjs|ts)$/.test(name)))assert.ok(!fs.readFileSync(file,'utf8').includes('catalog-credits-census'),file+' must not import the census');
 for(const file of ['wrangler.jsonc','build.mjs'])assert.ok(!fs.readFileSync(file,'utf8').includes('catalog-credits-census'),file+' does not reference it');
 assert.match(C.operatorSha256(),/^[0-9a-f]{64}$/);
}

// ======== 9. the operator envelope: arguments, --status, --estimate, a local-only report ========
{
 assert.throws(()=>C.parseArgs([]),error=>error.reason==='local_replica_required');
 assert.throws(()=>C.parseArgs(['--sqlite','x','--bogus']),error=>error.reason==='unknown_argument');
 assert.throws(()=>C.parseArgs(['--target','iptv']),error=>error.reason==='unknown_argument','there is no production target argument');
 assert.deepEqual(C.parseArgs(['--status']),{mode:'status',sqlite:null,pageSize:C.PAGE_SIZE,reportFile:null});
 const out=[];assert.equal(await C.main(['--status'],text=>out.push(text)),0);
 const status=JSON.parse(out.join(''));assert.equal(status.operatorSha256,C.operatorSha256());assert.equal(status.statementsDigest,C.statementsDigest());assert.match(status.production,/no production reader/);
 const w=World();await w.filmRow(fid(1)).plan(fid(1),[[pid('actor','a'),'actor']]);w.credit(fid(1),pid('actor','a'),'actor',0);w.exec();
 const est=[];await C.main(['--sqlite',w.file,'--estimate'],text=>est.push(text));
 const estimate=JSON.parse(est.join(''));assert.equal(estimate.eligible,1);assert.deepEqual(Object.keys(estimate.budget).sort(),['maxStatements','pages','perPage','rereadPages']);
 const reportFile=path.join(root,'report.json'),printed=[];
 assert.equal(await C.main(['--sqlite',w.file,'--report-file',reportFile],text=>printed.push(text)),0);
 assert.equal(JSON.parse(fs.readFileSync(reportFile,'utf8')).verdict,'consistent');assert.equal(fs.statSync(reportFile).mode&0o777,0o600);
 await stops(C.main(['--sqlite',w.file,'--report-file',reportFile],()=>{}),'report_file_exists');
 // an inconsistent run exits non-zero: the closed authority is a STOP
 await stops(C.main(['--sqlite',closed],()=>{}),'authority_not_open');
 const budget=C.statementBudget(1000,100);assert.ok(budget.maxStatements>=budget.pages*budget.perPage);
}
console.log('catalog-credits-census OK');
