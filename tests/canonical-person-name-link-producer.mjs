// AIR-1013 (ADR 0276): the name link inside the C1 credits step, on the real migrated schema and the real producer. Injected responses and synthetic ids only; no network, nothing applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {tools,movie,upstream,lbPage} from './catalog-enrichment-fixtures.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import * as S2 from '../src/catalog-enrichment-sources.js';
import {BUDGET,countingEnv} from '../src/catalog-enrichment-drain.js';
import {STEP_BUDGET} from '../src/catalog-enrichment-workflow.js';
import {mutatePerson} from '../src/canonical-mutations.js';
import {readCanonicalPerson} from '../src/canonical-person-reader.js';
import {catalogFilmCredits} from '../src/film-credits-reader.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-name-link-c1-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||text);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');";
const FILM='film:tmdb:603';
let n=0;
const copy=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);return file;};

// ---- the Catalog Enrichment producer world (AIR-605 harness, reduced) ----
async function world({lid='abc',tmdb='603'}={}){
 const file=copy();
 sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');`+(tmdb?`INSERT INTO film_external_id VALUES ('${FILM}','tmdb','${tmdb}',1,0,NULL);`:'')+(lid?`INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','${lid}',1,0,NULL);`:'')+
  `DELETE FROM enrichment_signal;INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('present','${FILM}','','',1,'pending','${T}') ON CONFLICT DO NOTHING;`);
 // The link runs under Letterboxd credits, which a movie with a TMDB id keeps only where Letterboxd already holds them (ADR 0269 amendment 2026-12-24): the seeded row stands for that.
 if(lid)sqlite(file,`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES ('${FILM}','credits','letterboxd',0,'due','name_link_pending','${T}','${T}')`);
 const env={DB:d1Standin(file)};
 const generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 const lease=await S.acquireLease(env,{leaseId:'lease-'+n+'-aaaaaaaa',now:T});
 const [signal]=await S.runnableSignals(env,{now:at(1)});
 assert.equal((await S.consumeSignal(env,{signal,generation,leaseId:lease.leaseId,now:at(1)})).consumed,true);
 return {file,env,generation,leaseId:lease.leaseId};
}
const step=(w,fetchImpl,now,over={})=>PR.processFilm(w.env,{filmId:FILM,leaseId:w.leaseId,generation:w.generation,now,tools,fetchImpl,env:w.env,...over});
// A credits re-arm by the source (the real signal path): every persisted plan is dropped and the source is fetched again.
async function rearm(w,source,digest,now){
 sqlite(w.file,`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,cause_digest,armed_at) VALUES ('source_changed','${FILM}','${source}','credits',1,'pending','${digest.repeat(64)}','${now}') ON CONFLICT(kind,subject,source,part) DO UPDATE SET version=enrichment_signal.version+1,state='pending',cause_digest=excluded.cause_digest,armed_at=excluded.armed_at`);
 const [signal]=(await S.runnableSignals(w.env,{now})).filter(item=>item.kind==='source_changed');
 assert.equal((await S.consumeSignal(w.env,{signal,generation:w.generation,leaseId:w.leaseId,now})).consumed,true);
}
const aliases=(file,id)=>rows(file,`SELECT kind,value FROM person_record_alias WHERE record_id='${id}' ORDER BY kind,value`);
const legacyAliases=(file,id)=>rows(file,`SELECT kind,value FROM person_alias WHERE person_id='${id}' ORDER BY kind,value`);
const named=(name,original)=>[{kind:'name',value:name},...(original?[{kind:'original_name',value:original}]:[])];
const persons=file=>rows(file,'SELECT id FROM person ORDER BY id').map(row=>row.id);
const credits=file=>rows(file,`SELECT person_id,role FROM film_person_credit WHERE film_id='${FILM}' ORDER BY person_id`);
const receiptCount=file=>rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='person_mutation'")[0].n;
const creditRows=file=>rows(file,"SELECT status,expected_json FROM catalog_enrichment_state WHERE part='credits' AND status<>'not_applicable' ORDER BY source,slot");
// The displayed cast, through the Film page reader in canonical person mode.
async function cast(w){
 sqlite(w.file,"UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1 AND mode<>'canonical'");
 const read=await catalogFilmCredits(w.env,FILM);
 assert.equal(read.state,'resolved',JSON.stringify(read));
 return {names:Object.fromEntries(read.people.map(person=>[person.personId,person.name.value])),unnamed:read.roles.actor.unnamed+read.roles.director.unnamed};
}
const tmdbMovie=(cast_,crew=[{id:12,name:'Лана Вачовски',original_name:'Lana Wachowski',job:'Director'}])=>movie({credits:{cast:cast_,crew}});
const tmdbUnreadable=movie({credits:{cast:[{name:'no id'}],crew:[]}});
const KEANU={id:11,name:'Киану Ривз',original_name:'Keanu Reeves',order:0};


// ---- the C1 credits step on a Film with both anchors, canonical person mode ----
const canonical=w=>sqlite(w.file,"UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1");
const castOf=names=>names.map(name=>({name,url:'/actor/'+name.toLowerCase().replace(/ /g,'-')+'/'}));
const tmdbOf=names=>tmdbMovie(names.map((name,i)=>({id:100+i,name:'Актёр '+i,original_name:name,order:i})),[{id:12,name:'Лана',original_name:'Lana',job:'Director'}]);
const holder=(file,record)=>rows(file,`SELECT person_id FROM person_record WHERE record_id='${record}'`)[0]?.person_id;
const asked=impl=>impl.calls.filter(url=>url.includes('themoviedb')).length;
const quiet=async fn=>{const log=console.log,lines=[];console.log=line=>lines.push(String(line));try{return [await fn(),lines];}finally{console.log=log;}};
const liveRow=file=>rows(file,"SELECT status,retry_at,reason,failures FROM catalog_enrichment_state WHERE part='credits' AND source='letterboxd' ORDER BY slot");
async function prepared(){const w=await world();canonical(w);await step(w,upstream({}),at(10));return w;}

// ---- ADR 0269 amendment 2026-12-24: stored Letterboxd credits, TMDB chosen: the link still runs, one card per human ----
for(const page of ['ok','down']){
 const w=await prepared();
 const lb=lbPage({actors:castOf(['Neo','Trinity'])}),tm=tmdbOf(['Neo','Trinity']);
 await quiet(()=>step(w,upstream({lb,tm:'transport'}),at(11)));
 // Trinity is already credited on the Film under TMDB as well
 await mutatePerson(w.env,{id:'person:tmdb_actor/101',expectedRevision:0,at:T,person:{roleId:'tmdb_actor/101',contractVersion:1,aliases:[{kind:'name',value:'Trinity'}]}});
 sqlite(w.file,`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${FILM}','person:tmdb_actor/101','actor',50);`+
  `UPDATE catalog_enrichment_state SET film_json=json_remove(film_json,'$.nameLink') WHERE part='film';DELETE FROM catalog_enrichment_state WHERE part='credits';`+
  `INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES ('${FILM}','credits','letterboxd',0,'due',NULL,'${T}','${T}'),('${FILM}','credits','tmdb',0,'not_applicable','other_credit_source','${T}','${T}');`+
  `UPDATE catalog_enrichment_state SET retry_at=NULL,failures=0 WHERE part<>'film';`);
 const tmRows=()=>rows(w.file,"SELECT status,reason,retry_at FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb'");
 let now=1000;
 const lease=async()=>{w.leaseId=(await S.acquireLease(w.env,{leaseId:'lease-l'+now+'-aaaaaaaa',now:at(now)})).leaseId;};
 await lease();
 if(page==='down'){
  await quiet(()=>step(w,upstream({lb:'transport',tm}),at(now)));
  assert.ok(credits(w.file).some(row=>row.person_id==='person:tmdb_actor/100'),'a failing page holds back no TMDB write');
  assert.ok(tmRows().some(row=>row.status==='due'&&row.reason==='name_link_pending'&&row.retry_at),JSON.stringify(tmRows()));
  now=200000;await lease();
 }
 const [done]=await quiet(()=>step(w,upstream({lb,tm}),at(now)));
 assert.equal(done.report.nameLink?.state,'done',page+' '+JSON.stringify([done.report,tmRows()]));
 const shown=(await cast(w)).names;
 assert.equal(Object.keys(shown).length,3,page+' one card per human: '+JSON.stringify(shown));
 assert.equal(holder(w.file,'person:tmdb_actor/101'),holder(w.file,'person:actor/trinity'),'both already credited on the Film are merged');
 assert.ok(tmRows().every(row=>row.status.startsWith('complete')),JSON.stringify(tmRows()));
}

// ---- TMDB chosen: a stored Letterboxd credit saved without a name takes it from the page this step reads, linked or not ----
{
 const w=await prepared();
 for(const slug of ['neo','morpheus']){
  await mutatePerson(w.env,{id:'person:actor/'+slug,expectedRevision:0,at:T,person:{roleId:'actor/'+slug,contractVersion:1}});
  sqlite(w.file,`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${FILM}','person:actor/${slug}','actor',${slug==='neo'?0:1})`);
 }
 sqlite(w.file,`DELETE FROM catalog_enrichment_state WHERE part='credits';INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES ('${FILM}','credits','letterboxd',0,'not_applicable','other_credit_source','${T}','${T}'),('${FILM}','credits','tmdb',0,'due',NULL,'${T}','${T}')`);
 // Morpheus is not in the TMDB cast, so no link can ever name them
 await quiet(()=>step(w,upstream({lb:lbPage({actors:castOf(['Neo','Morpheus'])}),tm:tmdbOf(['Neo'])}),at(11)));
 assert.deepEqual(aliases(w.file,'person:actor/morpheus'),named('Morpheus'));
 assert.deepEqual(legacyAliases(w.file,'person:actor/morpheus'),named('Morpheus'));
 assert.ok(aliases(w.file,'person:actor/neo').some(row=>row.kind==='name'&&row.value==='Neo'),JSON.stringify(aliases(w.file,'person:actor/neo')));
}

// ---- the guarded writes of the link never wake the producer: their assertions only NAME anchor tables ----
{
 const w=await prepared();
 let asked=0;globalThis.CatalogEnrichmentRunner={hasRunnable:async()=>{asked++;return false;},kick:async()=>{}};
 try{
  const [done]=await quiet(()=>step(w,upstream({lb:lbPage({actors:castOf(['Neo'])}),tm:tmdbOf(['Neo'])}),at(11),{parts:['credits']}));
  assert.equal(done.report.nameLink.claimed,2,JSON.stringify(done.report));
  assert.equal(asked,0,'neither the credit units nor the link wake for a guard');
 }finally{delete globalThis.CatalogEnrichmentRunner;}
}

// ---- one step: an existing TMDB Person is joined, the others are claimed; the joined Person shows the Russian TMDB spelling ----
{
 const w=await prepared();
 await mutatePerson(w.env,{id:'person:tmdb_actor/100',expectedRevision:0,at:T,person:{roleId:'tmdb_actor/100',contractVersion:1,aliases:[{kind:'name',value:'Киану Ривз'}]}});
 const lb=lbPage({actors:castOf(['Keanu Reeves','Trinity'])});
 const [done,lines]=await quiet(()=>step(w,upstream({lb,tm:tmdbOf(['Keanu Reeves','Trinity'])}),at(11)));
 assert.equal(done.report.creditsComplete,true,JSON.stringify(done.report));
 assert.deepEqual(done.report.nameLink,{state:'done',linked:1,claimed:2,already:0,ambiguous:0,conflicts:0,failed:0,deferred:0});
 assert.equal(lines.filter(line=>line.includes('c1_name_link')).length,1);
 assert.equal(holder(w.file,'person:tmdb_actor/100'),'person:actor/keanu-reeves');
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'),JSON.stringify(liveRow(w.file)));
 const person=await readCanonicalPerson(w.env,'person:actor/keanu-reeves');
 assert.equal(person.name.value,null);
 assert.equal(person.name.original,'Киану Ривз','the Russian TMDB spelling stays the fallback after the join');
 assert.equal((await cast(w)).names['person:actor/keanu-reeves'],'Киану Ривз');
 // replay: nothing is linked twice
 await rearm(w,'letterboxd','a',at(20));
 const [again]=await quiet(()=>step(w,upstream({lb,tm:tmdbOf(['Keanu Reeves','Trinity'])}),at(21)));
 assert.equal(again.report.nameLink?.linked??0,0,JSON.stringify(again.report));
}

// ---- TMDB is a required input of the link, never of the credits: a transport failure keeps the row due with a retry, and the next step links ----
{
 const w=await prepared();
 const lb=lbPage({actors:castOf(['Neo'])});
 const [first]=await quiet(()=>step(w,upstream({lb,tm:'transport'}),at(11)));
 assert.equal(credits(w.file).length,2,'the Letterboxd credits are written');
 assert.ok(liveRow(w.file).some(row=>row.status==='due'&&row.retry_at&&row.reason==='name_link_pending'),JSON.stringify([first.report,liveRow(w.file)]));
 w.leaseId=(await S.acquireLease(w.env,{leaseId:'lease-later-aaaaaaaa',now:at(950)})).leaseId;
 const [done]=await quiet(()=>step(w,upstream({lb,tm:tmdbOf(['Neo'])}),at(1000)));
 assert.equal(done.report.nameLink?.claimed,2,JSON.stringify(done.report));
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'),JSON.stringify(liveRow(w.file)));
}

// ---- a step cut at the link leaves the row due, and the next step fetches both lists ----
const budgetOf=max=>{const gate={n:0,canStart:()=>++gate.n<=max};return gate;};
{
 const lb=lbPage({actors:castOf(['Neo'])}),tm=tmdbOf(['Neo']);
 // the write boundaries of an uncut step; the last three are the link's: the step itself and one per pair
 const whole=budgetOf(Infinity);await quiet(async()=>step(await prepared(),upstream({lb,tm}),at(11),{budget:whole}));
 const w=await prepared();
 const [cut]=await quiet(()=>step(w,upstream({lb,tm}),at(11),{budget:budgetOf(whole.n-3)}));
 assert.equal(cut.state,'partial',JSON.stringify(cut));
 assert.equal(cut.report.nameLink,undefined);
 assert.deepEqual(liveRow(w.file).map(row=>[row.status,row.reason]),[['due','name_link_pending']]);
 assert.equal(credits(w.file).length,2);
 const resumed=upstream({lb,tm});
 const [done]=await quiet(()=>step(w,resumed,at(12)));
 assert.ok(asked(resumed)>0&&resumed.calls.some(url=>url.includes('letterboxd')),'both lists are fetched');
 assert.equal(done.report.nameLink?.claimed,2,JSON.stringify(done.report));
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'));
}

// ---- unwritten credits are completed from D1 while Letterboxd is down; the link follows when it answers ----
{
 const w=await prepared();
 const lb=lbPage({actors:castOf(['Neo','Trinity'])}),tm=tmdbOf(['Neo','Trinity']);
 const whole=budgetOf(Infinity);await quiet(async()=>step(await prepared(),upstream({lb,tm}),at(11),{budget:whole}));
 // cut before the credits unit (the last three boundaries of the link and one per pair follow it)
 const [cut]=await quiet(()=>step(w,upstream({lb,tm}),at(11),{budget:budgetOf(whole.n-6)}));
 assert.equal(cut.state,'partial',JSON.stringify(cut));
 assert.equal(credits(w.file).length,0,'no credit yet');
 const down=upstream({lb:'transport',tm});
 await quiet(()=>step(w,down,at(12)));
 assert.equal(down.calls.length,0,'resumed from D1 alone');
 assert.equal(credits(w.file).length,3);
 assert.deepEqual(liveRow(w.file).map(row=>[row.status,row.reason]),[['due','name_link_pending']]);
 const [done]=await quiet(()=>step(w,upstream({lb,tm}),at(13)));
 assert.equal(done.report.nameLink?.claimed,3,JSON.stringify(done.report));
}

// ---- a LOCAL stop between any two link writes is not a failure of the link (ADR 0219): the step is partial, nothing is counted, and the next run finishes ----
{
 const lb=lbPage({actors:castOf(['Neo','Trinity'])}),tm=tmdbOf(['Neo','Trinity']);
 const whole=budgetOf(Infinity);await quiet(async()=>step(await prepared(),upstream({lb,tm}),at(11),{budget:whole}));
 const first=whole.n-2; // the linker's first question: the last three are one per pair
 const holdAt=(k,onStop)=>{let asks=0;return {canStart:()=>true,writesHeld:async()=>++asks>=k&&(onStop?onStop():true)};};
 const STOPS={budget:()=>({budget:budgetOf(first-1)}),held:()=>({budget:holdAt(first)}),
  lease:w=>({budget:holdAt(first,()=>{sqlite(w.file,"UPDATE projection_run SET lease_id='lease-taken-aaaaaaaa' WHERE projection='catalog_enrichment'");return false;})}),
  control:w=>({budget:holdAt(first,()=>{sqlite(w.file,'UPDATE catalog_enrichment_control SET generation=generation+1,revision=revision+1');return false;})})};
 const counters=w=>rows(w.file,"SELECT json_extract(film_json,'$.nameLink.failures') AS f,json_extract(film_json,'$.nameLink.transportStreak') AS t FROM catalog_enrichment_state WHERE part='film'")[0];
 for(const [reason,over] of Object.entries(STOPS)){
  const w=await prepared();
  const [cut]=await quiet(()=>step(w,upstream({lb,tm}),at(11),over(w)));
  assert.equal(cut.state,'partial',reason+' '+JSON.stringify(cut));
  assert.equal(cut.report.partial,reason);
  assert.equal(cut.report.nameLink.deferred,3,reason);
  assert.equal(cut.report.nameLink.claimed,0,reason);
  assert.deepEqual(liveRow(w.file).map(row=>[row.status,row.reason,row.failures,row.retry_at]),[['due','name_link_pending',0,null]],reason);
  assert.deepEqual(counters(w),{f:0,t:0},reason);
 }
 // between the two writes of one pair (an existing TMDB Person): the evidence is kept, the merge waits for the next run
 const existing=async()=>{const w=await prepared();await mutatePerson(w.env,{id:'person:tmdb_actor/100',expectedRevision:0,at:T,person:{roleId:'tmdb_actor/100',contractVersion:1,aliases:[{kind:'name',value:'Neo'}]}});return w;};
 const w=await existing(),one=lbPage({actors:castOf(['Neo'])}),oneTm=tmdbOf(['Neo']);
 const uncut=budgetOf(Infinity);await quiet(async()=>step(await existing(),upstream({lb:one,tm:oneTm}),at(11),{budget:uncut}));
 // the pair asks twice: find the question before its merge by the order of the pairs
 let cut=null,target=null;
 for(let k=uncut.n;k>0&&!target;k--){
  const probe=await existing();
  const [result]=await quiet(()=>step(probe,upstream({lb:one,tm:oneTm}),at(11),{budget:budgetOf(k-1)}));
  if(result.state==='partial'&&rows(probe.file,"SELECT 1 AS x FROM person_record_external_id WHERE record_id='person:actor/neo' AND scheme='tmdb_person'").length&&holder(probe.file,'person:tmdb_actor/100')!=='person:actor/neo'){target=probe;cut=result;}
 }
 assert.ok(target,'a stop between the evidence and the merge was reached');
 assert.equal(cut.report.partial,'budget');
 assert.deepEqual(liveRow(target.file).map(row=>[row.status,row.failures,row.retry_at]),[['due',0,null]]);
 const [done]=await quiet(()=>step(target,upstream({lb:one,tm:oneTm}),at(12)));
 assert.equal(done.report.nameLink.linked,1,JSON.stringify(done.report));
 assert.equal(holder(target.file,'person:tmdb_actor/100'),'person:actor/neo');
}

// ---- a TMDB list without a director links its cast and finishes the step (ADR 0219, amendment of 2026-12-26) ----
{
 const w=await prepared();
 const bare=tmdbMovie([KEANU],[{id:12,name:'Лана',original_name:'Lana',job:'Writer'}]);
 const [done]=await quiet(()=>step(w,upstream({lb:lbPage({actors:castOf(['Neo'])}),tm:bare}),at(11)));
 assert.equal(done.report.nameLink.failed,0,JSON.stringify(done.report));
 assert.deepEqual(liveRow(w.file).map(row=>[row.status,row.failures,row.retry_at]),[['complete',0,null]]);
}

// ---- a signal that reopens the Film's credits drops the link's counters ----
{
 const w=await prepared();
 const lb=lbPage({actors:castOf(['Neo'])});
 await quiet(()=>step(w,upstream({lb,tm:tmdbUnreadable}),at(11)));
 const link=()=>rows(w.file,"SELECT json_extract(film_json,'$.nameLink') AS link FROM catalog_enrichment_state WHERE part='film'")[0].link;
 assert.ok(link());
 await rearm(w,'letterboxd','b',at(20));
 assert.equal(link(),null);
}

// ---- repeated failures back off and escalate (ADR 0219): the source's successful answers do not reset the link's counters ----
const later=async(w,fetchImpl,seconds,over={})=>{const lease=await S.acquireLease(w.env,{leaseId:'lease-t'+seconds+'-aaaaaaaa',now:at(seconds-1)});if(lease.acquired)w.leaseId=lease.leaseId;return (await quiet(()=>step(w,fetchImpl,at(seconds),over)))[0];};
const DAY=86400;
for(const [label,tm,reason] of [['unreadable credits',tmdbUnreadable,'name_link_no_tmdb_credits'],['persistent transport','transport','name_link_pending']]){
 const w=await prepared();
 const lb=lbPage({actors:castOf(['Neo'])});
 const seen=[];
 for(let i=0;i<8;i++){
  await later(w,upstream({lb,tm}),11+i*2*DAY);
  const [row]=rows(w.file,"SELECT status,reason,failures,transport_streak,retry_at FROM catalog_enrichment_state WHERE part='credits' AND source='letterboxd'");
  assert.equal(row.reason,reason,label);
  seen.push({status:row.status,count:reason==='name_link_pending'?row.transport_streak:row.failures,delay:Date.parse(row.retry_at)-Date.parse(at(11+i*2*DAY))});
 }
 assert.deepEqual(seen.map(item=>item.count),[1,2,3,4,5,6,7,8],label+' '+JSON.stringify(seen));
 assert.ok(seen[7].delay>seen[0].delay,label+' '+JSON.stringify(seen));
 if(reason!=='name_link_pending')assert.equal(seen[7].status,'deferred_repair',label);
 assert.equal(credits(w.file).length,2,label+': the credits are written');
}

// ---- the class: every source outcome against every link state ends in a finished link or in a backoff that grows; no pass leaves the row immediately runnable twice ----
{
 const names=Array.from({length:8},(_,i)=>'Actor Number '+i);
 const lb=lbPage({actors:castOf(names)}),tm=tmdbOf(names);
 const unreadable={tools:{...tools,parseFilm:html=>({...tools.parseFilm(html),creditsComplete:false})}};
 const OUTCOMES={ok:[{lb,tm}],unreadable:[{lb,tm},unreadable],'404':[{lb:'404',tm}],transport:[{lb:'transport',tm}],'tmdb failure':[{lb,tm:tmdbUnreadable}]};
 // the state each Film starts from: the link done, waiting for its first attempt, or failed once
 const STATES={done:async w=>{let i=0,done;do{done=(await later(w,upstream({lb,tm}),11+i++*60)).report.nameLink;}while(done.deferred);},
  pending:async w=>{await quiet(()=>step(w,upstream({lb,tm}),at(11),{budget:budgetOf(pendingAt)}));},
  failed:async w=>{await quiet(()=>step(w,upstream({lb,tm:tmdbUnreadable}),at(11)));}};
 const whole=budgetOf(Infinity);await quiet(async()=>step(await prepared(),upstream({lb,tm}),at(11),{budget:whole}));
 var pendingAt=whole.n-1-Math.min(PR.NAME_LINK_LIMIT,names.length+1);
 const read=w=>rows(w.file,"SELECT status,reason,failures,failure_class,transport_streak,retry_at FROM catalog_enrichment_state WHERE part='credits' AND source='letterboxd'")[0];
 const linkState=w=>rows(w.file,"SELECT json_extract(film_json,'$.nameLink') AS link FROM catalog_enrichment_state WHERE part='film'")[0].link;
 for(const [state,arrange] of Object.entries(STATES))for(const [outcome,[pages,over]] of Object.entries(OUTCOMES)){
  const label=state+' x '+outcome,w=await prepared();
  await arrange(w);
  assert.equal(read(w).status,state==='done'?'complete':'due',label+' '+JSON.stringify(read(w)));
  assert.equal(!!linkState(w),state!=='done',label);
  const seen=[];
  for(let i=1;i<=10;i++){
   const seconds=i*2*DAY;
   await later(w,upstream(pages),seconds,over);
   const row=read(w);
   seen.push({...row,delay:row.retry_at?Date.parse(row.retry_at)-Date.parse(at(seconds)):null});
  }
  const last=seen.at(-1),text=label+' '+JSON.stringify(seen);
  if(state==='done'||outcome==='ok'){
   assert.deepEqual([last.status,last.reason,last.failures,last.failure_class,last.transport_streak,last.retry_at],['complete',null,0,null,0,null],text);
   assert.equal(linkState(w),null,text);
   continue;
  }
  assert.ok(seen.every(item=>item.delay>0),'never immediately runnable: '+text);
  assert.ok(last.delay>seen[0].delay,'the backoff grows: '+text);
  if(outcome!=='transport')assert.equal(last.status,'deferred_repair',text);
  assert.equal(credits(w.file).length,9,label+': the credits stay');
 }
}

// ---- permanently failing pairs neither starve the later pairs nor retry for ever without backoff ----
{
 const w=await prepared();
 const names=Array.from({length:8},(_,i)=>'Actor Number '+i);
 const lb=lbPage({actors:castOf(names)}),tm=tmdbOf(names);
 // the first five pairs in the linker's order (the director's slug sorts after them) can never be written
 sqlite(w.file,"CREATE TRIGGER refuse_pairs BEFORE INSERT ON person_record_external_id WHEN NEW.scheme='tmdb_person' AND NEW.value IN ('100','101','102','103','104') BEGIN SELECT RAISE(ABORT,'refused'); END;");
 const [first]=await quiet(()=>step(w,upstream({lb,tm}),at(11)));
 assert.deepEqual([first.report.nameLink.failed,first.report.nameLink.claimed,first.report.nameLink.deferred],[5,4,0],JSON.stringify(first.report.nameLink));
 let row;
 for(let i=1;i<8;i++){
  await later(w,upstream({lb,tm}),11+i*2*DAY);
  [row]=rows(w.file,"SELECT status,reason,failures FROM catalog_enrichment_state WHERE part='credits' AND source='letterboxd'");
 }
 assert.deepEqual([row.status,row.reason,row.failures],['deferred_repair','name_link_failed',8]);
}

// ---- the per-step limit: the rest is deferred, the Film stays due and the next step finishes; an uncapped cast is linked whole ----
{
 const w=await prepared();
 const names=Array.from({length:60},(_,i)=>'Actor Number '+i);
 const lb=lbPage({actors:castOf(names)}),tm=tmdbOf(names);
 let linked=0,steps=0;
 while(steps<20){
  const [done]=await quiet(()=>step(w,upstream({lb,tm}),at(11+steps++)));
  if(!done.report?.nameLink)break;
  assert.ok(done.report.nameLink.claimed<=PR.NAME_LINK_LIMIT);
  linked+=done.report.nameLink.claimed;
  if(!done.report.nameLink.deferred)break;
  assert.ok(liveRow(w.file).some(row=>row.status==='due'&&!row.retry_at));
 }
 assert.equal(linked,61,'sixty actors and the director');
 assert.equal(steps,Math.ceil(61/PR.NAME_LINK_LIMIT));
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'),JSON.stringify(liveRow(w.file)));
}

// ---- a large cast under the drain's real step budget: the statement budget ends a step before the limit, the written pairs stay, nothing counts as a failure and the Film finishes ----
{
 const w=await prepared();
 const names=Array.from({length:40},(_,i)=>'Actor Number '+i);
 for(let i=0;i<names.length;i++)await mutatePerson(w.env,{id:'person:tmdb_actor/'+(100+i),expectedRevision:0,at:T,person:{roleId:'tmdb_actor/'+(100+i),contractVersion:1,aliases:[{kind:'name',value:names[i]}]}});
 const lb=lbPage({actors:castOf(names)}),tm=tmdbOf(names);
 const {statements,handoverAt}=STEP_BUDGET,{reserve,unitEstimate}=BUDGET;
 const passes=[];
 for(let i=0;i<20;i++){
  const counted=countingEnv(w.env),{counter}=counted;
  const budget={canStart:()=>counter.statements+unitEstimate+reserve<=statements&&counter.statements<handoverAt};
  const [done]=await quiet(()=>PR.processFilm(counted.env,{filmId:FILM,leaseId:w.leaseId,generation:w.generation,now:at(11+i),tools,fetchImpl:upstream({lb,tm}),budget}));
  const link=done.report?.nameLink;
  assert.ok(counter.statements<statements-reserve/2,'the step keeps the finalize reserve: '+counter.statements);
  assert.ok(liveRow(w.file).every(row=>!row.failures&&!row.retry_at),JSON.stringify(liveRow(w.file)));
  passes.push({state:done.state,written:link?link.linked+link.claimed:0});
  if(done.state==='done'&&link&&!link.deferred)break;
 }
 assert.equal(passes.reduce((sum,pass)=>sum+pass.written,0),41,JSON.stringify(passes));
 assert.ok(passes.some(pass=>pass.state==='partial'&&pass.written>5),JSON.stringify(passes));
 assert.ok(passes.length<=6,JSON.stringify(passes));
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'),JSON.stringify(liveRow(w.file)));
}

// ---- before the canonical switch nothing is fetched for linking and nothing changes ----
{
 const w=await world();
 await step(w,upstream({}),at(10));
 const probe=upstream({lb:lbPage({actors:castOf(['Neo'])}),tm:tmdbOf(['Neo'])});
 const done=await step(w,probe,at(11));
 assert.equal(done.report.nameLink,undefined);
 assert.ok(creditRows(w.file).every(row=>row.status==='complete'));
}
console.log('canonical person name link in the C1 credits step (AIR-1013): ok');

// ---- AIR-1311: a non-Latin `original_name` is compared by the `en-US` name, only when switched on and only for a Film that needs it ----
for(const flag of [undefined,'preview','on']){
 const w=await prepared();
 w.env.PERSON_NAME_LINK_ENGLISH=flag;
 let english=0;
 const sources={fetchLetterboxd:S2.fetchLetterboxd,fetchTmdb:S2.fetchTmdb,fetchTmdbTv:S2.fetchTmdbTv,fetchWikidata:S2.fetchWikidata,
  fetchTmdbEnglishCredits:async()=>{english++;return {status:'ok',credits:{status:'ok',items:[{role:'actor',key:'100',name:'Jet Li',originalName:'李连杰'}]}};}};
 const lb=lbPage({actors:castOf(['Jet Li'])}),tm=tmdbMovie([{id:100,name:'Джет Ли',original_name:'李连杰',order:0}],[{id:12,name:'Лана',original_name:'Lana',job:'Director'}]);
 const [done]=await quiet(()=>step(w,upstream({lb,tm}),at(11),{sources}));
 assert.equal(english,flag==='on'?1:0,String(flag)+' '+JSON.stringify(done.report));
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM person_record_external_id WHERE record_id='person:actor/jet-li' AND scheme='tmdb_person'")[0].n,flag==='on'?1:0,String(flag));
}
{
 const w=await prepared();
 w.env.PERSON_NAME_LINK_ENGLISH='on';
 const sources={fetchLetterboxd:S2.fetchLetterboxd,fetchTmdb:S2.fetchTmdb,fetchTmdbTv:S2.fetchTmdbTv,fetchWikidata:S2.fetchWikidata,fetchTmdbEnglishCredits:async()=>{throw new Error('not asked when every name already matches');}};
 const [done]=await quiet(()=>step(w,upstream({lb:lbPage({actors:castOf(['Neo'])}),tm:tmdbMovie([{id:100,name:'Нео',original_name:'Neo',order:0},{id:101,name:'Ли',original_name:'李连杰',order:1}],[])}),at(11),{sources}));
 assert.equal(done.report.nameLink.state,'done',JSON.stringify(done.report));
}
// AIR-1311: a failed or unreadable `en-US` request does not hold back the links of the original names, and the link is tried again
for(const failure of [{status:'transport',reason:'network_error'},{status:'failed',reason:'not_found'},{status:'ok',credits:{status:'unreadable',items:[]}}]){
 const w=await prepared();
 w.env.PERSON_NAME_LINK_ENGLISH='on';
 const sources={fetchLetterboxd:S2.fetchLetterboxd,fetchTmdb:S2.fetchTmdb,fetchTmdbTv:S2.fetchTmdbTv,fetchWikidata:S2.fetchWikidata,fetchTmdbEnglishCredits:async()=>failure};
 const [done]=await quiet(()=>step(w,upstream({lb:lbPage({actors:castOf(['Neo','Jet Li'])}),tm:tmdbMovie([{id:100,name:'Нео',original_name:'Neo',order:0},{id:101,name:'Джет Ли',original_name:'李连杰',order:1}],[])}),at(11),{sources}));
 assert.equal(done.report.nameLink.claimed,1,JSON.stringify(done.report));
 assert.ok(liveRow(w.file).some(row=>row.status==='due'&&row.retry_at),JSON.stringify(liveRow(w.file)));
}
