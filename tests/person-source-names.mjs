// AIR-1013: the writers keep the SOURCE NAMES of a Person. On the real migrated schema, through the production paths: the Catalog Enrichment producer (both sources, its resume from persisted chunk rows, Persons already stored
// without a name) and the EPG producer Workflow. TMDB's `original_name` is its own alias kind and the Russian `name` stays the display fallback. Injected responses and synthetic ids only; no network, nothing applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {tools,movie,upstream} from './catalog-enrichment-fixtures.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import * as Chain from '../src/canonical-producer-chain.js';
import {runProducerWorkflow} from '../src/canonical-producer-workflow.js';
import {mutatePerson} from '../src/canonical-mutations.js';
import {readCanonicalPerson} from '../src/canonical-person-reader.js';
import {catalogFilmCredits} from '../src/film-credits-reader.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-names-'));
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
 // Letterboxd credits under test: a movie with a TMDB id keeps them only where Letterboxd already holds them (ADR 0269 amendment 2026-12-24); the seeded row stands for that.
 if(lid&&tmdb)sqlite(file,`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES ('${FILM}','credits','letterboxd',0,'due','name_link_pending','${T}','${T}')`);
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
const KEANU={id:11,name:'Киану Ривз',original_name:'Keanu Reeves',order:0};

// ---- Letterboxd: a new Film's Persons carry the source name, in the legacy table and on their record ----
{
 const w=await world();
 await step(w,upstream({}),at(10));
 assert.equal((await step(w,upstream({}),at(11))).state,'done');
 for(const [id,name] of [['person:actor/neo','Neo'],['person:actor/trinity','Trinity'],['person:director/lana','Lana']]){
  assert.deepEqual(aliases(w.file,id),named(name),id);
  assert.deepEqual(legacyAliases(w.file,id),named(name),id);
 }
 assert.deepEqual(await cast(w),{names:{'person:actor/neo':'Neo','person:actor/trinity':'Trinity','person:director/lana':'Lana'},unnamed:0});
 assert.ok(creditRows(w.file).every(row=>row.status==='complete'&&JSON.parse(row.expected_json).items.every(item=>item.length===4)),'the persisted plan carries the names');
}

// ---- TMDB: the Russian `name` is the display fallback; `original_name` is stored under its own kind and is one indexed read per record ----
{
 const w=await world({lid:null});
 const tm=tmdbMovie([KEANU,{id:13,name:'Tom',original_name:'Tom',order:1},{id:14,name:'  ',original_name:'Only Original',order:2}]);
 await step(w,upstream({tm}),at(10));
 assert.equal((await step(w,upstream({tm}),at(11))).state,'done');
 assert.deepEqual(aliases(w.file,'person:tmdb_actor/11'),named('Киану Ривз','Keanu Reeves'));
 assert.deepEqual(aliases(w.file,'person:tmdb_director/12'),named('Лана Вачовски','Lana Wachowski'));
 assert.deepEqual(aliases(w.file,'person:tmdb_actor/13'),named('Tom','Tom'),'an original name equal to the name is stored as well');
 assert.deepEqual(aliases(w.file,'person:tmdb_actor/14'),named('Only Original','Only Original'),'a blank name falls back to the original name');
 // the two reads the linking unit (PR2) uses: by record, and by the Person that holds the records
 assert.deepEqual(rows(w.file,"SELECT value FROM person_record_alias WHERE record_id='person:tmdb_actor/11' AND kind='original_name'"),[{value:'Keanu Reeves'}]);
 assert.deepEqual(rows(w.file,"SELECT record_id,value FROM person_record_alias WHERE person_id='person:tmdb_actor/11' AND kind='original_name'"),[{record_id:'person:tmdb_actor/11',value:'Keanu Reeves'}]);
 const person=await readCanonicalPerson(w.env,'person:tmdb_actor/11');
 assert.equal(person.name.original,'Киану Ривз','the fallback name stays the Russian one');
 assert.equal(person.name.value,null,'no accepted localized name is claimed');
 assert.deepEqual(person.aliases.map(item=>item.value).sort(),['Keanu Reeves','Киану Ривз'],'both names are listed');
 const shown=await cast(w);
 assert.equal(shown.names['person:tmdb_actor/11'],'Киану Ривз');
 assert.equal(shown.names['person:tmdb_director/12'],'Лана Вачовски');
 assert.equal(shown.unnamed,0);
}

// ---- resume: the names are persisted with the chunk rows, so an interrupted Film names its Persons without a new request; a plan persisted without names is fetched again ----
for(const legacyPlan of [false,true]){
 const w=await world({lid:null});
 await step(w,upstream({}),at(10));
 const tm=tmdbMovie(Array.from({length:60},(_,i)=>({id:5000+i,name:'Имя '+i,original_name:'Name '+i,order:i})));
 let asked=0;
 assert.equal((await step(w,upstream({tm}),at(11),{budget:{canStart:()=>++asked<=4}})).state,'partial');
 const before=persons(w.file).filter(id=>id.startsWith('person:tmdb_actor/50')).length;
 assert.ok(before<60,'the Film was interrupted before every Person');
 assert.equal(creditRows(w.file).length,2,'the whole plan is persisted');
 if(legacyPlan)sqlite(w.file,"UPDATE catalog_enrichment_state SET expected_json=json_set(expected_json,'$.items',json((SELECT json_group_array(json_array(json_extract(value,'$[0]'),json_extract(value,'$[1]'))) FROM json_each(expected_json,'$.items')))) WHERE part='credits' AND expected_json IS NOT NULL");
 const resumed=upstream({tm});
 const done=await step(w,resumed,at(12));
 assert.equal(done.report.creditsComplete,true,JSON.stringify(done.report));
 assert.equal(resumed.calls.filter(url=>url.includes('themoviedb')).length>0,legacyPlan,legacyPlan?'a plan without names is not resumed':'a plan with names resumes from D1 alone');
 for(const i of [0,31,59])assert.deepEqual(aliases(w.file,'person:tmdb_actor/'+(5000+i)),named('Имя '+i,'Name '+i),(legacyPlan?'legacy ':'')+i);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM person p WHERE NOT EXISTS (SELECT 1 FROM person_record_alias a WHERE a.record_id=p.id AND a.kind='name')")[0].n,0,'no Person is left nameless');
}

// ---- Persons already stored without a name: a fresh answer names them although no credit is missing; replay and a changed spelling add nothing ----
{
 const w=await world({lid:null});
 await step(w,upstream({}),at(10));
 // the defect: the writers kept no name, so the credits exist and their Persons are nameless (and hidden from the cast)
 const nameless=movie({credits:{cast:[{id:11,order:0}],crew:[{id:12,job:'Director'}]}});
 assert.equal((await step(w,upstream({tm:nameless}),at(11))).state,'done');
 assert.equal(credits(w.file).length,2);
 assert.deepEqual(aliases(w.file,'person:tmdb_actor/11'),[]);
 assert.deepEqual(await cast(w),{names:{},unnamed:2});
 const stored=persons(w.file);
 await rearm(w,'tmdb','a',at(20));
 const fixed=await step(w,upstream({tm:tmdbMovie([KEANU])}),at(21));
 assert.equal(fixed.report.creditsComplete,true,JSON.stringify(fixed.report));
 assert.deepEqual(fixed.report.units.filter(unit=>unit.part==='person').map(unit=>unit.state),['applied','applied']);
 assert.equal(fixed.report.units.filter(unit=>unit.part==='credits').length,0,'no credit is missing');
 assert.deepEqual(aliases(w.file,'person:tmdb_actor/11'),named('Киану Ривз','Keanu Reeves'));
 assert.deepEqual(persons(w.file),stored,'no Person is created');
 assert.ok(creditRows(w.file).every(row=>row.status==='complete'));
 assert.equal((await cast(w)).names['person:tmdb_actor/11'],'Киану Ривз','a hidden cast member appears');
 const count=receiptCount(w.file),revisions=rows(w.file,"SELECT id,revision FROM canonical_revision WHERE kind='person' ORDER BY id");
 await rearm(w,'tmdb','b',at(30));
 const replay=await step(w,upstream({tm:tmdbMovie([{...KEANU,name:'Киану Чарльз Ривз',original_name:'Keanu Charles Reeves'}])}),at(31));
 assert.equal(replay.report.creditsComplete,true);
 assert.equal(replay.report.units.filter(unit=>unit.part==='person').length,0,'a Person that holds a name of each kind gets no unit');
 assert.deepEqual(aliases(w.file,'person:tmdb_actor/11'),named('Киану Ривз','Keanu Reeves'),'no second spelling');
 assert.equal(receiptCount(w.file),count);
 assert.deepEqual(rows(w.file,"SELECT id,revision FROM canonical_revision WHERE kind='person' ORDER BY id"),revisions);
}

// ---- an older Letterboxd Person with a record and no alias (the writer before AIR-1013) is named by the producer ----
{
 const w=await world();
 await mutatePerson(w.env,{id:'person:actor/neo',expectedRevision:0,at:T,person:{roleId:'actor/neo',contractVersion:1}});
 assert.deepEqual(aliases(w.file,'person:actor/neo'),[]);
 await step(w,upstream({}),at(10));
 assert.equal((await step(w,upstream({}),at(11))).state,'done');
 assert.deepEqual(aliases(w.file,'person:actor/neo'),named('Neo'));
 assert.equal(rows(w.file,"SELECT contract_version FROM person WHERE id='person:actor/neo'")[0].contract_version,1,'the stored contract version is kept');
}

// ---- a TMDB record already held by another Person (a joined pair): its original name is added to ITS record, and the membership stays ----
{
 const w=await world({lid:null});
 const key={scheme:'wikidata',value:'Q43416',trusted:true};
 await mutatePerson(w.env,{id:'person:actor/keanu',expectedRevision:0,at:T,person:{roleId:'actor/keanu',contractVersion:1,externalIds:[key],aliases:[{value:'Keanu Reeves'}]}});
 await mutatePerson(w.env,{id:'person:tmdb_actor/11',expectedRevision:0,at:T,person:{roleId:'tmdb_actor/11',contractVersion:1,externalIds:[key],aliases:[{value:'Киану Ривз'}]}});
 const holder=()=>rows(w.file,"SELECT person_id FROM person_record WHERE record_id='person:tmdb_actor/11'")[0].person_id;
 assert.equal(holder(),'person:actor/keanu','fixture: the two records are one Person');
 const tm=tmdbMovie([KEANU]);
 await step(w,upstream({}),at(10));
 const done=await step(w,upstream({tm}),at(11));
 assert.equal(done.report.creditsComplete,true,JSON.stringify(done.report));
 assert.deepEqual(aliases(w.file,'person:tmdb_actor/11'),named('Киану Ривз','Keanu Reeves'));
 assert.equal(holder(),'person:actor/keanu');
 assert.deepEqual(rows(w.file,"SELECT record_id,value FROM person_record_alias WHERE person_id='person:actor/keanu' AND kind='original_name'"),[{record_id:'person:tmdb_actor/11',value:'Keanu Reeves'}]);
 assert.ok(creditRows(w.file).every(row=>row.status==='complete'));
}

// ---- the EPG producer Workflow: the source's own name (`original` before a localized `name`), for new and nameless Persons, once ----
{
 const file=copy();
 const env={DB:d1Standin(file),PRODUCER_WORKFLOW:{create:async()=>{}}};
 const P='run-p';
 sqlite(file,"UPDATE watchlist_membership_authority SET mode='sync',generation=1 WHERE id=1;INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:70',1,'T','"+T+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:70','letterboxd','healthy',1,0)");
 await mutatePerson(env,{id:'person:actor/nameless',expectedRevision:0,at:T,person:{roleId:'actor/nameless',contractVersion:1}});
 const publish=(generation,films)=>{
  const sha=String(generation%10).repeat(64),run=P+generation;
  sqlite(file,"INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('"+run+"','published','"+T+"','"+sha+"','"+T+"');"+
   "INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('"+run+"','programme',0,'{\"films\":[]}'),('"+run+"','watchlist',0,'"+JSON.stringify({films}).replace(/'/g,"''")+"');"+
   "INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('"+run+"','watchlist',0,'healthy');"+
   "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+run+"',generation="+generation+" WHERE id=1");
  return run;
 };
 const film=(directors,actors)=>[{id:'healthy',title:'Healthy',directors,actors}];
 const run=async(programmeRunId,generation)=>{
  const launched=await Chain.launchChain(env,{programmeRunId,generation,at:T,nowMs:Date.parse(T)});
  const log=console.log;console.log=()=>{};// the Workflow's telemetry lines
  let out;
  try{out=await runProducerWorkflow(env,{programmeRunId,epoch:launched.epoch||1},{do:(name,fn)=>name==='nonce'?Promise.resolve(crypto.randomUUID()):fn()},{hold:false});}
  finally{console.log=log;}
  assert.equal(out.state,'complete',JSON.stringify(out));
 };
 await run(publish(10,film([{id:'director/lana-w',name:'Lana W',original:'Lana W'}],[{id:'actor/dict',name:'Словарь',original:'Latin Name'},{id:'tmdb_actor/77',name:'Киану',original:'Keanu'},{id:'actor/nameless',name:'Old One',original:'Old One'}])),10);
 assert.deepEqual(aliases(file,'person:director/lana-w'),named('Lana W'));
 assert.deepEqual(aliases(file,'person:actor/dict'),named('Latin Name'),'the source name, not the localized one');
 assert.deepEqual(aliases(file,'person:tmdb_actor/77'),named('Киану'),'a TMDB id takes the Russian `name`, and no original_name is invented');
 assert.deepEqual(aliases(file,'person:actor/nameless'),named('Old One'));
 assert.deepEqual(legacyAliases(file,'person:actor/nameless'),named('Old One'));
 const revisions=rows(file,"SELECT id,revision FROM canonical_revision WHERE kind='person' ORDER BY id");
 await run(publish(11,film([{id:'director/lana-w',name:'Lana Other',original:'Lana Other'}],[{id:'actor/dict',name:'Другое',original:'Other Name'}])),11);
 assert.deepEqual(aliases(file,'person:director/lana-w'),named('Lana W'),'a later snapshot adds no second name');
 assert.deepEqual(aliases(file,'person:actor/dict'),named('Latin Name'));
 assert.deepEqual(rows(file,"SELECT id,revision FROM canonical_revision WHERE kind='person' ORDER BY id"),revisions,'nothing is written again');
}

console.log('person-source-names: ok');
