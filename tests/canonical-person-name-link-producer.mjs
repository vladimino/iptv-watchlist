// AIR-1013 (ADR 0274): the name link inside the C1 credits step, on the real migrated schema and the real producer. Injected responses and synthetic ids only; no network, nothing applied anywhere.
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
  `DELETE FROM enrichment_signal;INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${tmdb}','rated','',1,'pending','${T}');`);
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


// ---- the C1 credits step on a Film with both anchors, canonical person mode ----
const canonical=w=>sqlite(w.file,"UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1");
const castOf=names=>names.map(name=>({name,url:'/actor/'+name.toLowerCase().replace(/ /g,'-')+'/'}));
const tmdbOf=names=>tmdbMovie(names.map((name,i)=>({id:100+i,name:'Актёр '+i,original_name:name,order:i})),[{id:12,name:'Лана',original_name:'Lana',job:'Director'}]);
const holder=(file,record)=>rows(file,`SELECT person_id FROM person_record WHERE record_id='${record}'`)[0]?.person_id;
const asked=impl=>impl.calls.filter(url=>url.includes('themoviedb')).length;
const quiet=async fn=>{const log=console.log,lines=[];console.log=line=>lines.push(String(line));try{return [await fn(),lines];}finally{console.log=log;}};
const liveRow=file=>rows(file,"SELECT status,retry_at,reason,failures FROM catalog_enrichment_state WHERE part='credits' AND source='letterboxd' ORDER BY slot");
async function prepared(){const w=await world();canonical(w);await step(w,upstream({}),at(10));return w;}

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

// ---- a step cut before the link leaves the row due; a resumed row fetches both sources again ----
{
 const w=await prepared();
 const lb=lbPage({actors:castOf(['Neo'])});
 let n=0;const probe=upstream({lb,tm:tmdbOf(['Neo'])});
 // every write boundary of the Film is open except the last one, the link's
 const [cut]=await quiet(()=>step(w,probe,at(11),{budget:{canStart:()=>++n<=4}}));
 assert.equal(cut.state,'partial',JSON.stringify(cut));
 assert.equal(cut.report.nameLink,undefined);
 assert.ok(liveRow(w.file).some(row=>row.status==='due'),JSON.stringify(liveRow(w.file)));
 const resumed=upstream({lb,tm:tmdbOf(['Neo'])});
 const [done]=await quiet(()=>step(w,resumed,at(12)));
 assert.ok(asked(resumed)>0&&resumed.calls.some(url=>url.includes('letterboxd')),'both lists are fetched');
 assert.equal(done.report.nameLink?.claimed,2,JSON.stringify(done.report));
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'));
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
