// AIR-1013: the re-arm operator, on the real migrated schema, the real inbox, drain and producer. Injected responses and synthetic ids only; no network, nothing applied anywhere.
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
import * as D from '../src/catalog-enrichment-drain.js';
import * as Op from '../scripts/canonical-person-name-link-rearm-production.mjs';
import {mutatePerson} from '../src/canonical-mutations.js';
import {readCanonicalPerson} from '../src/canonical-person-reader.js';
import {catalogFilmCredits} from '../src/film-credits-reader.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-name-link-rearm-'));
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


const AT=at(100);
const argv=(...args)=>['node','op','--target','iptv',...args];
const applyArgs=['--apply','--confirm','apply','--at',AT,'--operator-sha256',Op.operatorSha256(),'--limit','10'];
const run=(w,args)=>Op.runRearmProduction({argv:argv(...args),deps:{binding:d1Standin(w.file)}});
const stateOf=w=>JSON.stringify(['enrichment_signal','catalog_enrichment_state','film_person_credit','person'].map(table=>rows(w.file,'SELECT * FROM '+table+' ORDER BY 1,2,3')));
let tick=0;
const drain=(w,fetchImpl,now)=>D.drain(w.env,{runId:'run-rearm-'+(tick++)+'-abcdef',clock:()=>now,tools,fetchImpl});
const letterboxdPages=impl=>impl.calls.filter(url=>url.startsWith('https://letterboxd.com/film/')).length;
const signals=w=>rows(w.file,"SELECT state,cause_ref FROM enrichment_signal WHERE kind='source_changed'");
const lb=lbPage({actors:castOf(['Keanu Reeves','Trinity'])}),tm=tmdbOf(['Keanu Reeves','Trinity']);

// a Film enriched BEFORE the link existed (legacy Person authority at the time): complete, unlinked
async function enriched(){
 const w=await world();
 await S.releaseLease(w.env,{leaseId:w.leaseId,now:at(2)});
 await quiet(()=>drain(w,upstream({lb,tm}),at(10)));
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'),JSON.stringify(liveRow(w.file)));
 canonical(w);
 await mutatePerson(w.env,{id:'person:tmdb_actor/100',expectedRevision:0,at:T,person:{roleId:'tmdb_actor/100',contractVersion:1,aliases:[{kind:'name',value:'Киану Ривз'}]}});
 return w;
}

// ---- arguments ----
for(const bad of [['--apply'],['--dry-run','--apply'],['--dry-run','--films','film:1','--after','film:0'],applyArgs.slice(0,-2),[...applyArgs.slice(0,-1),'2001'],['--withdraw','--confirm','apply']])assert.throws(()=>Op.parseArgs(argv(...bad)),error=>error.exit===2,JSON.stringify(bad));

// ---- dry run writes nothing; apply arms once; the real drain refetches the page, links the pair and keeps the credits ----
{
 const w=await enriched();
 const complete=creditRows(w.file),shown=credits(w.file);
 assert.ok(complete.every(row=>row.status==='complete'&&row.expected_json),'the persisted chunk rows that must not be resumed');
 // without the operator the Film is finished: the drain asks nothing
 const idle=upstream({lb,tm});
 await quiet(()=>drain(w,idle,at(20)));
 assert.equal(letterboxdPages(idle),0);
 const before=stateOf(w);
 const dry=await run(w,['--dry-run']);
 assert.equal(dry.exit,0,JSON.stringify(dry.result));
 assert.deepEqual(dry.result.films.map(item=>item.filmId),[FILM]);
 assert.equal(stateOf(w),before,'dry run writes nothing');
 assert.equal((await run(w,applyArgs.map(value=>value===Op.operatorSha256()?'a'.repeat(64):value))).result.reason,'operator_sha256_mismatch');
 const applied=await run(w,applyArgs);
 assert.equal(applied.result.totals.armed,1,JSON.stringify(applied.result));
 assert.equal(applied.result.films[0].readback,'pending');
 assert.deepEqual(credits(w.file),shown,'arming leaves the displayed credits');
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'),'rows are reopened by the drain, not by the operator');
 assert.equal((await run(w,applyArgs)).result.skipped.already_armed,1);
 const probe=upstream({lb,tm});
 await quiet(()=>drain(w,probe,at(200)));
 assert.equal(letterboxdPages(probe),1,JSON.stringify(probe.calls));
 assert.equal(holder(w.file,'person:tmdb_actor/100'),'person:actor/keanu-reeves','the pair is one Person');
 assert.deepEqual(credits(w.file).map(row=>row.role),shown.map(row=>row.role),'no credit lost');
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'),JSON.stringify(liveRow(w.file)));
 assert.deepEqual(signals(w),[{state:'consumed',cause_ref:Op.CAUSE}]);
 const after=await run(w,applyArgs);
 assert.equal(after.result.totals.armed,0);
 assert.equal(after.result.outstandingBefore,0);
}

// ---- withdraw removes only what the drain has not consumed; arming again works; a Film without a trusted TMDB id is not armed ----
{
 const w=await enriched();
 assert.equal((await run(w,[...applyArgs,'--films',FILM+',film:absent'])).result.totals.armed,1);
 const back=await run(w,['--withdraw','--confirm','withdraw','--operator-sha256',Op.operatorSha256()]);
 assert.deepEqual([back.exit,back.result.withdrawn],[0,[FILM]],JSON.stringify(back.result));
 assert.deepEqual(signals(w),[]);
 sqlite(w.file,"UPDATE film_external_id SET trusted=0 WHERE scheme='tmdb'");
 assert.equal((await run(w,applyArgs)).result.skipped.no_trusted_tmdb,1);
}

// ---- no backlog bound: many unfinished armed Films do not stop further arming ----
{
 const w=await enriched();
 for(let i=0;i<30;i++)sqlite(w.file,`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,cause_ref,armed_at) VALUES ('source_changed','film:x${i}','letterboxd','credits',1,'pending','${Op.CAUSE}','${T}')`);
 assert.equal((await run(w,applyArgs.map(v=>v==='10'?'2000':v))).result.totals.armed,1);
}

// ---- a Film whose rows are already due is only marked; it gets the front, its rows are not touched; the list empties when they settle; withdraw lifts it ----
{
 const w=await enriched();
 sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',expected_json=NULL WHERE part='credits' AND source='letterboxd'");
 const rowsNow=()=>rows(w.file,'SELECT * FROM catalog_enrichment_state ORDER BY film_id,part,source,slot');
 const before=rowsNow();
 assert.deepEqual(await D.frontFilms(w.env,{now:at(150)}),[]);
 const applied=await run(w,applyArgs);
 assert.deepEqual([applied.result.totals.marked,applied.result.totals.armed,applied.result.films[0].readback],[1,0,'consumed'],JSON.stringify(applied.result));
 assert.deepEqual(rowsNow(),before,'marking leaves the state rows');
 assert.equal((await run(w,applyArgs)).result.skipped.already_armed,1);
 assert.deepEqual(await D.frontFilms(w.env,{now:at(150)}),[FILM]);
 for(const [set,why] of [["retry_at='2027-01-01T00:00:00.000Z'",'backed off'],["held=1",'held'],["reason='owner_blocked'",'owner blocked'],["status='needs_attention'",'needs attention']]){
  const saved=w.file+'.saved';fs.copyFileSync(w.file,saved);
  sqlite(w.file,`UPDATE catalog_enrichment_state SET ${set} WHERE part='credits' AND source='letterboxd'`);
  assert.deepEqual(await D.frontFilms(w.env,{now:at(150)}),[],why);
  fs.copyFileSync(saved,w.file);
 }
 const probe=upstream({lb,tm});
 const [out]=await quiet(()=>drain(w,probe,at(200)));
 assert.equal(out.counts.front,1,JSON.stringify(out.counts));
 assert.equal(letterboxdPages(probe),1);
 assert.ok(liveRow(w.file).every(row=>row.status==='complete'),JSON.stringify(liveRow(w.file)));
 assert.deepEqual(await D.frontFilms(w.env,{now:at(300)}),[],'self-retired');
 const back=await run(w,['--withdraw','--confirm','withdraw','--operator-sha256',Op.operatorSha256()]);
 assert.deepEqual([back.exit,back.result.withdrawn],[0,[]],JSON.stringify(back.result));
 assert.deepEqual(signals(w),[{state:'consumed',cause_ref:Op.WITHDRAWN}]);
}
// ---- ADR 0308: a marked Film whose letterboxd rows settled stays at the front while the tmdb credits rows the link needs are runnable ----
{
 const tmdbPending=async()=>{
  const w=await enriched();
  sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',expected_json=NULL WHERE part='credits' AND source='letterboxd'");
  assert.equal((await run(w,applyArgs)).result.totals.marked,1);
  // the production shape: the letterboxd rows are typed as the other source, nothing says Letterboxd is kept, the tmdb list is still to fetch
  sqlite(w.file,"UPDATE catalog_enrichment_state SET status='not_applicable',reason='other_credit_source',film_json=NULL WHERE part='credits' AND source='letterboxd'");
  sqlite(w.file,`DELETE FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb';INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at) VALUES ('${FILM}','credits','tmdb',0,'due','${T}','${T}')`);
  return w;
 };
 const tmdbRows=w=>rows(w.file,"SELECT status,reason,retry_at FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb' AND status<>'not_applicable'");
 const w=await tmdbPending();
 assert.deepEqual(await D.frontFilms(w.env,{now:at(150)}),[FILM],'slot 0 not fetched');
 sqlite(w.file,"UPDATE catalog_enrichment_state SET reason='name_link_pending' WHERE part='credits' AND source='tmdb'");
 assert.deepEqual(await D.frontFilms(w.env,{now:at(150)}),[FILM],'name link pending');
 assert.equal((await run(w,applyArgs)).result.outstandingBefore,1);
 for(const [set,why] of [["retry_at='2027-01-01T00:00:00.000Z'",'backed off'],["held=1",'held'],["reason='owner_blocked'",'owner blocked'],["status='needs_attention'",'needs attention'],["status='complete'",'settled']]){
  const saved=w.file+'.saved';fs.copyFileSync(w.file,saved);
  sqlite(w.file,`UPDATE catalog_enrichment_state SET ${set} WHERE part='credits' AND source='tmdb'`);
  assert.deepEqual(await D.frontFilms(w.env,{now:at(150)}),[],why);
  fs.copyFileSync(saved,w.file);
 }
 // without stored Letterboxd credits and without a pending link nothing is linked on a tmdb pass, so no priority
 {
  const saved=w.file+'.saved';fs.copyFileSync(w.file,saved);
  sqlite(w.file,`DELETE FROM film_person_credit WHERE film_id='${FILM}'`);
  assert.deepEqual(await D.frontFilms(w.env,{now:at(150)}),[],'nothing to link');
  sqlite(w.file,"UPDATE catalog_enrichment_state SET film_json=json_set(COALESCE(film_json,'{}'),'$.nameLink',json('{\"key\":\"x\"}')) WHERE part='film'");
  assert.deepEqual(await D.frontFilms(w.env,{now:at(150)}),[FILM],'a pending link');
  fs.copyFileSync(saved,w.file);
 }
 const probe=upstream({lb,tm});
 const [out]=await quiet(()=>drain(w,probe,at(200)));
 assert.equal(out.counts.front,1,JSON.stringify(out.counts));
 assert.equal(letterboxdPages(probe),1,JSON.stringify(probe.calls));
 assert.ok(tmdbRows(w).every(row=>row.status==='complete'),JSON.stringify(tmdbRows(w)));
 assert.equal(holder(w.file,'person:tmdb_actor/100'),'person:actor/keanu-reeves','the pair is one Person');
 assert.deepEqual(await D.frontFilms(w.env,{now:at(300)}),[],'self-retired');
 // a Letterboxd transport outcome on the tmdb pass ends the priority: the row backs off and leaves the front
 const down=await tmdbPending();
 const base=upstream({lb,tm}),failing=async(url,init)=>String(url).startsWith('https://letterboxd.com/')?new Response('no',{status:503}):base(url,init);
 const [stopped]=await quiet(()=>drain(down,failing,at(200)));
 assert.equal(stopped.counts.front,1,JSON.stringify(stopped.counts));
 assert.ok(stopped.counts.bySource.letterboxd.transport>0,JSON.stringify(stopped.counts));
 assert.ok(tmdbRows(down).some(row=>row.status==='due'&&row.retry_at>at(200)),JSON.stringify(tmdbRows(down)));
 assert.deepEqual(await D.frontFilms(down.env,{now:at(201)}),[]);
 const back=await run(down,['--withdraw','--confirm','withdraw','--operator-sha256',Op.operatorSha256()]);
 assert.equal(back.exit,0,JSON.stringify(back.result));
 assert.deepEqual(signals(down),[{state:'consumed',cause_ref:Op.WITHDRAWN}]);
}
console.log('canonical person name link re-arm (AIR-1013): ok');
