// AIR-697 (ADR 0290): the separate Person executor. Owner selector and switch, write fence, lease, time share of signal admission with slow statements, and the selection rules it took from the drain. Real migrated schema, injected providers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as E from '../src/person-enrichment-executor.js';
import * as D from '../src/catalog-enrichment-drain.js';
import * as Members from '../src/canonical-person-store.js';
import * as Membership from '../src/canonical-person-membership.js';
import * as PStore from '../src/person-enrichment-store.js';
import * as Lane from '../src/person-enrichment-lane.js';
import * as Priority from '../src/person-enrichment-priority.js';
import {readPersonForEnrichment} from '../src/canonical-person-reader.js';
import * as UpstreamCooldown from '../src/upstream-cooldown.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-lane-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
// AIR-982: the file runs twice. `APPLIED` false is production today (0092 numbered, not applied: the chain through 0091); the second run (spawned at the end) applies the whole chain, where every Person name write also
// maintains the derived search index (measured: a TMDB name unit 36 -> 48 statements, a Film slice admitting two Persons about 366 -> 409), so fewer units fit one step.
const APPLIED=process.env.PERSON_SEARCH_0092==='1';
const migrations=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&(APPLIED||Number(name.slice(0,4))<92)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
assert.equal(sqlite(template,migrations).status,0);
assert.equal(rows(template,"SELECT COUNT(*) n FROM sqlite_master WHERE name='person_search_term'")[0].n,APPLIED?1:0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
const T='2026-12-05T10:00:00.000Z',PID='person:tmdb_actor/62';
let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let n=0;
async function world({scope=true}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE,
  `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`])assert.equal(sqlite(file,text).status,0);
 assert.equal(sqlite(file,`INSERT INTO projection_run (projection,finished_at,outcome,summary_json) VALUES ('person_enrichment_executor','${T}','executor','{}')`).status,0);
 if(scope)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}');`).status,0);
 const env={DB:d1Standin(file)};
 assert.equal(sqlite(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${T}');`).status,0);
 await Members.writeRecordEvidence(env,{at:T,personId:PID,expectedRevision:0,records:[{recordId:PID,source:'tmdb',externalIds:[{scheme:'tmdb_person',value:'62',trusted:true,source:'tmdb',obtained:'credit',observedAt:T}],aliases:[{value:'Bruce Willis',source:'tmdb',type:'credit',observedAt:T}],credits:[]}]});
 return {file,env};
}
async function addPerson(w,{id,roleId,tmdb,wikidata=null,credits=[]}){
 assert.equal(sqlite(w.file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${roleId}',1,'${T}');`).status,0);
 const externalIds=[{scheme:'tmdb_person',value:tmdb,trusted:true,source:'tmdb',obtained:'credit',observedAt:T},...(wikidata?[{scheme:'wikidata',value:wikidata,trusted:true,source:'tmdb',obtained:'credit',observedAt:T}]:[])];
 await Members.writeRecordEvidence(w.env,{at:T,personId:id,expectedRevision:0,records:[{recordId:id,source:'tmdb',externalIds,aliases:[{value:'Name '+tmdb,source:'tmdb',type:'credit',observedAt:T}],credits}]});
}
// a Film with Catalog Enrichment work: one `rated` scope, one admission signal (the shape of tests/catalog-enrichment-drain.mjs)
function addFilms(w,ids){
 assert.equal(sqlite(w.file,"INSERT OR IGNORE INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'"+T+"');"+ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join('')).status,0);
}
const movie=id=>({id,release_date:'1999-03-30',runtime:100,overview:'s'+id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:id*1000,name:'A',order:0}],crew:[{id:id*1000+1,name:'D',job:'Director'}]}});
const res=body=>({status:200,ok:true,headers:{get:()=>null},json:async()=>body,text:async()=>JSON.stringify(body),body:null});
const TMDB={id:62,name:'Bruce Willis',translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Вилис'}}]},also_known_as:[],external_ids:{}};

// Providers: TMDB person N answers with a Russian name, TMDB movie N with a complete Film; nothing leaves the process.
const provider=()=>{const calls=[];const impl=async url=>{url=String(url);calls.push(url);
  let m;
  if((m=/api\.themoviedb\.org\/3\/person\/(\d+)/.exec(url)))return res({id:Number(m[1]),name:'Name '+m[1],translations:{translations:[{iso_639_1:'ru',data:{name:'Имя '+m[1]}}]},also_known_as:[],external_ids:{}});
  if((m=/movie\/(\d+)/.exec(url)))return res(movie(Number(m[1])));
  return res({results:{bindings:[]}});};
 impl.calls=calls;impl.persons=()=>calls.map(url=>/\/3\/person\/(\d+)/.exec(url)?.[1]).filter(Boolean);return impl;};
const run=(w,fetchImpl,over={})=>E.drainPerson(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,fetchImpl,budget:STEP,...over});
const exec=(w,text)=>{const r=sqlite(w.file,text);assert.equal(r.status,0,r.stderr);};
const one=(w,text)=>rows(w.file,text)[0].n;
const STEP={statements:2500,sliceMs:1e9}; // the test clock moves per reading: the statement budget bounds a slice
const BIG={statements:20000,sliceMs:1e9};
const UNITS=5;
// `history` Persons with a key, already admitted; `backlog` bootstrap admissions still pending; `demoted` Persons whose admission sits at the BACK of the FIFO with the demotion re-arm behind it
async function starved({history=0,backlog=0,demoted=[],films=[]}={}){
 const w=await world();
 exec(w,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 await run(w,provider());
 for(let i=0;i<history;i++)await addPerson(w,{id:'person:tmdb_actor/'+(100+i),roleId:'tmdb_actor/'+(100+i),tmdb:String(100+i)});
 if(history){
  exec(w,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE state='pending' AND kind IN ('person_admitted','person_changed')");
  const lease='lease-seed';
  exec(w,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${lease}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z';`);
  const generation=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
  for(let pass=0;pass<10;pass++)if(!await Lane.consumeSignals(w.env,{scope:await Lane.scopeOn(w.env),generation,leaseId:lease,now:clock(),canStart:()=>true,limit:200}))break;
  exec(w,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='person_enrichment'");
 }
 if(backlog)exec(w,[...Array(backlog)].map((_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${5000+i}','tmdb_actor/${5000+i}',1,'${T}');`).join('')+"UPDATE enrichment_signal SET cause_ref='bootstrap',armed_at='2026-12-01T00:00:00.000Z' WHERE state='pending';");
 for(const n of demoted){
  await addPerson(w,{id:'person:tmdb_actor/'+n,roleId:'tmdb_actor/'+n,tmdb:String(n)});
  exec(w,`UPDATE enrichment_signal SET cause_ref='bootstrap',armed_at='2026-12-02T00:00:00.000Z' WHERE subject='person:tmdb_actor/${n}';`);
  exec(w,`INSERT INTO enrichment_signal (kind,subject,version,state,cause_ref,armed_at) VALUES ('person_changed','person:tmdb_actor/${n}',1,'pending','dictionary_demotion','2026-12-03T00:00:00.000Z') ON CONFLICT (kind,subject,source,part) DO UPDATE SET version=version+1,state='pending',cause_ref=excluded.cause_ref,armed_at=excluded.armed_at;`);
 }
 if(films.length)addFilms(w,films);
 return w;
}

// 1. A large pending Person backlog: EVERY slice commits Person units and admits signals inside its share and budget. No Film is involved (ADR 0290): the executor never touches the Film queue
{
 const w=await starved({history:40,backlog:1500,films:[700,701]});
 const fetchImpl=provider();
 const before=one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'");
 for(let step=0;step<3;step++){
  const result=await run(w,fetchImpl);
  assert.equal(result.stop,'budget',JSON.stringify(result));
  assert.ok(result.counts.personUnits>=UNITS,'step '+step+': '+JSON.stringify(result.counts));
  assert.ok(result.counts.personSignals>0,'admission continues');
  assert.ok(result.counts.statements<=STEP.statements,'the slice budget holds: '+result.counts.statements);
 }
 assert.ok(one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'")<before,'the backlog shrinks');
 assert.equal(one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='admitted' AND state='pending'"),2,'Film signals are left to the Film drain');
 assert.equal(one(w,"SELECT COUNT(*) n FROM catalog_enrichment_tick WHERE tick_id LIKE 'person:%' AND state='finished'"),4);
}

// 2. Demoted Persons go first: their admission and re-arm leave the back of the FIFO, their lookups precede every other history unit, and the Person row stays history (the AI fallback needs it)
{
 const demoted=[900,901,902];
 const w=await starved({history:40,backlog:300,demoted});
 const fetchImpl=provider();
 const result=await run(w,fetchImpl);
 assert.equal(result.counts.personErrors,0,String(result.counts.lastError));
 assert.deepEqual(fetchImpl.persons().slice(0,3),demoted.map(String),'the demoted names are looked up first');
 for(const n of demoted){
  assert.equal(one(w,`SELECT COUNT(*) n FROM person_localization_source WHERE person_id='person:tmdb_actor/${n}' AND source='tmdb'`),1);
  assert.equal(rows(w.file,`SELECT cohort FROM person_enrichment_state WHERE person_id='person:tmdb_actor/${n}' AND part='person'`)[0].cohort,'history');
 }
 assert.ok(one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'")>200,'the backlog itself is still pending');
}

// 3. A demoted Person the lookups cannot name is answered by the AI step ahead of the other history Persons
{
 const w=await starved({history:30,demoted:[950]});
 const asked=[];
 const runner=async(model,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);asked.push(...ids);return {response:JSON.stringify(ids.map(id=>({id,ru:'Сон Кан Хо',confidence:'high'}))),usage:{prompt_tokens:10,completion_tokens:5}};};
 const silent=async url=>{const m=/\/3\/person\/(\d+)/.exec(String(url));return m?res({id:Number(m[1]),name:'Song',translations:{translations:[]},also_known_as:[],external_ids:{}}):res({results:{bindings:[]}});};
 for(let step=0;step<3&&!one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE person_id='person:tmdb_actor/950' AND source='ai'");step++)await run(w,silent,{personAi:runner});
 assert.equal(one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE person_id='person:tmdb_actor/950' AND source='ai'"),1);
 assert.equal(asked[0],'person:tmdb_actor/950');
}

// 5. The new reads are index searches: no scan of a table, and the inventory read is bounded to the `person_changed` range of the inbox key
{
 const w=await world();
 const plan=async(text,values)=>(await w.env.DB.prepare('EXPLAIN QUERY PLAN '+text).bind(...values).all()).results.map(row=>row.detail);
 const ids=JSON.stringify([PID]);
 const [outcomeSql,outcomeParams]=PStore.outcomeStatement({work:{personId:PID,part:'name',source:'tmdb',planEpoch:0,refreshEpoch:0,revision:1,failures:0,parentEpoch:0},outcome:{status:'complete'},generation:1,leaseId:'l',now:T});
 for(const [name,details] of [['outcome guard',await plan(outcomeSql,outcomeParams)],['ids',await plan(PStore.DEMOTED_IDS_SQL,[PStore.DEMOTED_CAUSE,10])],['signals',await plan(PStore.DEMOTED_SIGNALS_SQL,[ids,T,10])],['work',await plan(PStore.DEMOTED_WORK_SQL,[ids,T,1,10])]]){
  assert.doesNotMatch(details.join(' '),/enrichment_signal_by_state/,name+' must not walk the pending backlog');
  for(const detail of details)assert.ok(!/^SCAN (?!j\b|CONSTANT)/.test(detail),name+': '+details.join(' | '));
 }
 assert.match((await plan(PStore.DEMOTED_IDS_SQL,[PStore.DEMOTED_CAUSE,10])).join(' '),/SEARCH enrichment_signal USING INDEX sqlite_autoindex_enrichment_signal_1 \(kind=\?\)/);
}

// 6. A swallowed lane failure is logged by stage and class, never with its message
{
 const w=await world();exec(w,'DROP TABLE person_enrichment_state;');
 const logged=[],warn=console.warn;console.warn=line=>logged.push(String(line));
 try{await run(w,provider());}finally{console.warn=warn;}
 const events=logged.map(line=>JSON.parse(line)).filter(item=>item.event==='person_enrichment_failed');
 assert.ok(events.length>=1);assert.deepEqual(Object.keys(events[0]).sort(),['class','code','event','name','stage']);
 assert.equal(logged.some(line=>/person_enrichment_state|SELECT|no such table/i.test(line)),false);
}
// 12. Nothing is written under a publication hold, and an executor that is not selected does nothing
{
 const w=await starved({history:10});
 const fetchImpl=provider();
 const result=await run(w,fetchImpl,{shouldYield:async()=>({evidence:'epg_stage'})});
 assert.equal(result.stop,'held');assert.equal(result.counts.personUnits,0);assert.equal(fetchImpl.persons().length,0);
 await Lane.setPersonExecutor(w.env,{on:false,by:'owner',at:T});
 assert.equal((await run(w,fetchImpl)).stop,'not_selected');assert.equal(fetchImpl.persons().length,0);
 await Lane.setPersonExecutor(w.env,{on:true,by:'owner',at:T});
 assert.ok((await run(w,fetchImpl)).counts.personUnits>0);
}
// 13. A failing demoted read is logged once, is not repeated in the run, and the ordinary Person picks go on
{
 const w=await starved({history:10});
 let reads=0;
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(text===PStore.DEMOTED_IDS_SQL){reads++;throw new Error('D1_ERROR: boom secret');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const logged=[],warn=console.warn;console.warn=line=>logged.push(String(line));
 let result;try{result=await run({...w,env},provider());}finally{console.warn=warn;}
 assert.equal(reads,1);assert.ok(result.counts.personUnits>UNITS-1,JSON.stringify(result.counts));
 assert.ok(logged.some(line=>/"stage":"demoted"/.test(line)&&/d1_error/.test(line)));
 assert.equal(logged.some(line=>/secret/.test(line)),false);
}
// 14. The failed demoted read is not one of the three errors that stop the lane: two unit errors after it leave the lane running
{
 const w=await starved({history:10});
 let failures=2;
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(text===PStore.DEMOTED_IDS_SQL)throw new Error('D1_ERROR: boom');if(failures&&text.startsWith('UPDATE person_enrichment_state SET status=?')){failures--;throw new Error('D1_ERROR: unit');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const warn=console.warn;console.warn=()=>{};
 let result;try{result=await run({...w,env},provider());}finally{console.warn=warn;}
 assert.equal(result.counts.personErrors,3,JSON.stringify(result.counts));assert.ok(result.counts.personUnits>=UNITS,JSON.stringify(result.counts));
}

// 14a. ADR 0290: D1 answering `overloaded` stops the slice at once; the workflow then sleeps with a doubling pause, else as long as it worked
{
 const w=await starved({history:10});
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(text===PStore.DEMOTED_IDS_SQL)throw new Error('D1_ERROR: D1 DB is overloaded');return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const pauses=[];let calls=0;
 const step={do:async(name,fn)=>fn(),sleep:async(name,ms)=>{pauses.push(ms);if(++calls===3)throw new Error('stop');}};
 const warn=console.warn;console.warn=()=>{};
 try{await assert.rejects(E.runPersonWorkflow(env,{},step,{instanceId:'person-1',clock,fetchImpl:provider(),budget:STEP}),/stop/);}finally{console.warn=warn;}
 assert.deepEqual(pauses,[60e3,120e3,240e3]);
 const healthy=[],w2=await starved({history:150,backlog:300});
 await assert.rejects(E.runPersonWorkflow(w2.env,{},{do:async(name,fn)=>fn(),sleep:async(name,ms)=>{healthy.push(ms);throw new Error('stop');}},{instanceId:'person-1',clock,fetchImpl:provider(),budget:STEP}),/stop/);
 assert.ok(healthy[0]>=E.MIN_SLEEP_MS,String(healthy));
}
// 14b. ADR 0290: one live lease admits one instance; the reconcile creates none while it lives, and none while not selected
{
 const w=await starved({history:10});
 assert.equal(await E.acquirePersonLease(w.env,{leaseId:'person-a',now:clock()}),true);
 assert.equal((await run(w,provider())).stop,'lease_held');
 const created=[],reconcile=at=>E.reconcilePerson(w.env,{clock:()=>Date.parse(at),create:async id=>{created.push(id);}});
 assert.equal((await reconcile(clock())).result,'running');
 assert.equal((await reconcile('2027-01-06T10:00:00.000Z')).result,'created');
 await Lane.setPersonExecutor(w.env,{on:false,by:'owner',at:T});
 assert.equal((await reconcile('2027-01-06T10:00:00.000Z')).result,'held');
 assert.equal(created.length,1);
}

// AIR-946: the selected executor closes the signals of merged-away Persons; the drain skips its Person lane meanwhile
{
 const w=await starved({history:1});
 exec(w,`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/100','${PID}','${T}');
  INSERT INTO enrichment_signal (kind,subject,version,state,cause_ref,armed_at) VALUES ('person_changed','person:tmdb_actor/100',1,'pending','x','${T}') ON CONFLICT (kind,subject,source,part) DO UPDATE SET state='pending';`);
 await run(w,provider());
 assert.equal(one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE subject='person:tmdb_actor/100' AND state='pending'"),0);
}

// An AI runner over the ids of the request (`leave` says which ids it leaves unanswered) and lookups that find no Russian name, so only the model can name a Person.
const P950='person:tmdb_actor/950';
const model=(leave=()=>false)=>{const asked=[];const impl=async(name,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);asked.push(ids);return {response:JSON.stringify(ids.filter(id=>!leave(id)).map(id=>({id,ru:'Сон Кан Хо',confidence:'high'}))),usage:{prompt_tokens:10,completion_tokens:5}};};impl.asked=asked;return impl;};
const nameless=async url=>{const m=/\/3\/person\/(\d+)/.exec(String(url));return m?res({id:Number(m[1]),name:'Song',translations:{translations:[]},also_known_as:[],external_ids:{}}):res({results:{bindings:[]}});};
// a clock the test moves itself: 1 ms per reading, so a backoff passes only when the test says so
const manual=()=>{let at=Date.parse(clock())+3600e3;const read=()=>new Date(at++).toISOString();read.to=iso=>{at=Date.parse(iso)+1;};read.add=ms=>{at+=ms;};return read;};
const named=w=>one(w,`SELECT COUNT(*) n FROM person_localization_source WHERE person_id='${P950}' AND source='ai'`);

// 15. A transient lookup failure does not cost a demoted Person its priority: after the recovery the AI step still names it ahead of history
{
 const w=await starved({history:150,demoted:[950]});
 const now=manual(),runner=model();
 let down=true;
 const fetchImpl=async url=>{if(down&&String(url).includes('/3/person/950')){down=false;return {...res({}),status:500,ok:false};}return nameless(url);};
 // as in the Workflow, whatever a step hands over besides its report goes into the next one
 const step=async()=>{await run(w,fetchImpl,{personAi:runner,clock:now});};
 await step();
 assert.equal(down,false);assert.equal(named(w),0);
 await step(); // the lookup is backed off: nothing demoted is runnable in this step
 assert.equal(named(w),0);
 now.add(10*60e3);
 for(let i=0;i<4&&!named(w);i++)await step();
 assert.equal(named(w),1);
}

// 16. A demoted Person the model left unanswered is retried ahead of history once its `retry_at` passes, and not before
{
 const w=await starved({history:150,demoted:[950]});
 const now=manual();
 let open=true;
 const runner=model(id=>open&&id===P950),asks=()=>runner.asked.filter(ids=>ids.includes(P950)).length;
 for(let step=0;step<3&&!asks();step++)await run(w,nameless,{personAi:runner,clock:now});
 assert.equal(asks(),1);open=false;
 const retry=rows(w.file,`SELECT status,retry_at FROM person_enrichment_state WHERE person_id='${P950}' AND source='ai'`)[0];
 assert.equal(retry.status,'due');assert.ok(retry.retry_at);
 await run(w,nameless,{personAi:runner,clock:now});
 assert.equal(asks(),1,'backed off: not asked again');assert.equal(named(w),0);
 // the selection itself: the retry is demoted work only when due, only with a runner, and only once the lookups are answered
 const sources=async(at,aiOn)=>(await PStore.demotedWork(w.env,{ids:[P950],now:at,limit:10,aiOn})).map(work=>work.source);
 const later=new Date(Date.parse(retry.retry_at)+1).toISOString();
 assert.deepEqual(await sources(later,true),['ai']);
 assert.deepEqual(await sources(new Date(Date.parse(retry.retry_at)-1).toISOString(),true),[]);
 assert.deepEqual(await sources(later,false),[]);
 exec(w,`UPDATE person_enrichment_state SET status='needs_attention' WHERE person_id='${P950}' AND part='name' AND source='tmdb'`);
 assert.deepEqual(await sources(later,true),[]);
 exec(w,`UPDATE person_enrichment_state SET status='complete_with_gaps' WHERE person_id='${P950}' AND part='name' AND source='tmdb'`);
 now.to(retry.retry_at);
 // with no runner the drain asks for no AI retry rows
 const flags=[];
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{const statement=target.prepare(text);if(text!==PStore.DEMOTED_WORK_SQL)return statement;return {bind:(...values)=>{flags.push(values[2]);return statement.bind(...values);}};};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 await run({...w,env},nameless,{clock:now});
 assert.deepEqual(flags,[0]);
 const mark=runner.asked.length;
 await run(w,nameless,{personAi:runner,clock:now});
 assert.deepEqual(runner.asked[mark],[P950],'the retry is the first AI call of the step');
 assert.equal(named(w),1);
}
// 17. A throwing AI runner with due demoted retries costs two calls a step and does not stop the lookups
{
 const demoted=[950,951,952],ids=demoted.map(n=>'person:tmdb_actor/'+n);
 const w=await starved({history:150,demoted});
 const now=manual(),open=model(id=>ids.includes(id));
 const due=()=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE source='ai' AND status='due' AND person_id IN ('${ids.join("','")}')`);
 for(let step=0;step<4&&due()<3;step++)await run(w,nameless,{personAi:open,clock:now});
 assert.equal(due(),3);
 now.add(10*60e3);
 let calls=0;
 const broken=async()=>{calls++;throw new Error('AI down');};
 const warn=console.warn;console.warn=()=>{};
 try{for(let step=0;step<3;step++){
  calls=0;
  const result=await run(w,nameless,{personAi:broken,clock:now});
  assert.equal(calls,2,'a full outage costs two calls a step');
  assert.equal(result.counts.personErrors,2,JSON.stringify(result.counts));
  assert.ok(result.counts.personUnits>=UNITS,'lookups keep running: '+JSON.stringify(result.counts));
 }}finally{console.warn=warn;}
 // lookups are served ahead of AI rows, whatever the Person id
 exec(w,`UPDATE person_enrichment_state SET status='due',retry_at=NULL WHERE person_id='${ids[2]}' AND part='name' AND source='tmdb'`);
 assert.deepEqual((await PStore.demotedWork(w.env,{ids,now:now(),limit:10,aiOn:true})).map(work=>work.source),['tmdb','ai','ai']);
}
// 18. After the second throw no other AI route runs in that step (ordinary due rows, the AI page), and the AI errors are not among the three that stop the lane
{
 const demoted=[950,951,952],ids=demoted.map(n=>'person:tmdb_actor/'+n),list="'"+ids.join("','")+"'";
 const w=await starved({history:8,demoted});
 const now=manual(),mute=model(()=>true);
 const count=where=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE ${where}`);
 for(let step=0;step<6&&count(`source='ai' AND person_id IN (${list})`)<3;step++)await run(w,nameless,{personAi:mute,clock:now});
 assert.equal(count(`source='ai' AND status='due' AND person_id IN (${list})`),3);
 exec(w,`DELETE FROM person_enrichment_state WHERE source='ai' AND person_id NOT IN (${list})`); // history Persons the AI page has not served yet
 now.add(10*60e3);
 exec(w,`UPDATE person_enrichment_state SET status='due',retry_at=NULL WHERE source='tmdb' AND person_id NOT IN (${list})`);
 let calls=0,failures=2;
 const broken=async()=>{calls++;throw new Error('AI down');};
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(failures&&text.startsWith('UPDATE person_enrichment_state SET status=?')){failures--;throw new Error('D1_ERROR: unit');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const warn=console.warn;console.warn=()=>{};
 let result;try{result=await run({...w,env},nameless,{budget:BIG,personAi:broken,clock:now});}finally{console.warn=warn;}
 assert.equal(calls,2,JSON.stringify(result.counts));
 assert.equal(result.counts.personErrors,4,JSON.stringify(result.counts));
 assert.ok(result.counts.personUnits>0,'the lane went on: '+JSON.stringify(result.counts));
}
// 19. One row whose input always throws does not disable AI for the others: due retries and never-attempted demoted Persons are still named
{
 const w=await starved({history:150,demoted:[950,951,952]});
 const now=manual(),mute=model(()=>true);
 const count=where=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE source='ai' AND ${where}`);
 for(let step=0;step<6&&count("person_id IN ('person:tmdb_actor/950','person:tmdb_actor/951','person:tmdb_actor/952')")<3;step++)await run(w,nameless,{personAi:mute,clock:now});
 assert.equal(count("status='due' AND person_id='"+P950+"'"),1);
 // 952 loses its AI row: a demoted Person the model has not been asked about, while the bad retry stays due
 exec(w,"DELETE FROM person_enrichment_state WHERE source='ai' AND person_id<>'"+P950+"' AND person_id<>'person:tmdb_actor/951'");
 now.add(10*60e3);
 let calls=0;
 const answer=model(),runner=async(name,body)=>{if(body.messages[1].content.includes(P950)){calls++;throw new Error('bad input');}return answer(name,body);};
 const warn=console.warn;console.warn=()=>{};
 try{for(let step=0;step<3;step++){
  calls=0;
  const result=await run(w,nameless,{personAi:runner,clock:now});
  assert.equal(calls,1,'the bad row is asked once a step');assert.equal(result.counts.personErrors,1,JSON.stringify(result.counts));
 }}finally{console.warn=warn;}
 for(const n of [951,952])assert.equal(one(w,`SELECT COUNT(*) n FROM person_localization_source WHERE person_id='person:tmdb_actor/${n}' AND source='ai'`),1,'named: '+n);
}
// 20. ADR 0287: a Person credited on a Watchlist Film is looked up first wherever it stands in the backlog, an unadmitted one included (its pending signal is consumed ahead of the FIFO)
{
 const w=await starved({history:150,films:[850]});
 const credit=n=>[{filmId:'film:tmdb:850',role:'actor',source:'tmdb',sourceOrdinal:n}];
 // 990 is admitted and due behind 150 history Persons; 991 is still a pending signal behind a 300-Person FIFO
 await addPerson(w,{id:'person:tmdb_actor/990',roleId:'tmdb_actor/990',tmdb:'990',credits:credit(0)});
 const lease='lease-seed2';
 exec(w,`UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE subject='person:tmdb_actor/990';UPDATE projection_run SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z' WHERE projection='person_enrichment';`);
 await PStore.consumeSignal(w.env,{signal:{kind:'person_admitted',subject:'person:tmdb_actor/990',source:'',part:'',version:1,cause:'bootstrap'},generation:Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g),leaseId:lease,now:clock(),cohort:'history'});
 exec(w,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='person_enrichment'");
 exec(w,[...Array(300)].map((_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${6000+i}','tmdb_actor/${6000+i}',1,'${T}');`).join('')+"UPDATE enrichment_signal SET cause_ref='bootstrap',armed_at='2026-12-01T00:00:00.000Z' WHERE state='pending';");
 await addPerson(w,{id:'person:tmdb_actor/991',roleId:'tmdb_actor/991',tmdb:'991',credits:credit(1)});
 exec(w,"UPDATE enrichment_signal SET cause_ref='bootstrap',armed_at='2026-12-02T00:00:00.000Z' WHERE subject='person:tmdb_actor/991'");
 exec(w,`INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:850','${T}')`);
 const fetchImpl=provider();
 for(let step=0;step<3;step++)await run(w,fetchImpl);
 for(const n of [990,991])assert.equal(one(w,`SELECT COUNT(*) n FROM person_localization_source WHERE person_id='person:tmdb_actor/${n}' AND source='tmdb'`),1,'named within three steps: '+n+' looked up '+fetchImpl.persons().join(','));
}
// 22. The history share is measured on the NEWEST ticks by time: tick ids carry unpadded slice numbers, so their text order is not their age
{
 const w=await starved({history:10});
 await addPerson(w,{id:'person:tmdb_actor/960',roleId:'tmdb_actor/960',tmdb:'960'});
 const lease='lease-seed3';
 exec(w,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${lease}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z';`);
 await PStore.consumeSignal(w.env,{signal:{kind:'person_admitted',subject:'person:tmdb_actor/960',source:'',part:'',version:1,cause:'x'},generation:Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g),leaseId:lease,now:clock(),cohort:'live'});
 exec(w,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='person_enrichment'");
 const tickRow=(id,at,counts)=>`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('${id}','${at}','${at}','finished','${JSON.stringify(counts)}');`;
 const ago=s=>new Date(Date.parse(T)-s*1000).toISOString();
 // older ticks sort LAST as text ('-9x'), newer ones first ('-10x'); by time the history share is far behind
 exec(w,'DELETE FROM catalog_enrichment_tick;'+[...Array(20)].map((_,i)=>tickRow('person:i-9'+String(i).padStart(2,'0'),ago(3600+i),{committedBackground:100})+tickRow('person:i-10'+String(i).padStart(2,'0'),ago(60+i),{committedLive:100})).join(''));
 const fetchImpl=provider();await run(w,fetchImpl);
 assert.notEqual(fetchImpl.persons()[0],'960','history takes the first pick: '+fetchImpl.persons().join(','));
}
// 23. Priority units that throw do not stop all Person work
{
 const w=await starved({history:10,films:[870]});
 const broken=['981','982','983','984'].map(n=>'person:tmdb_actor/'+n);
 for(const [i,id] of broken.entries())await addPerson(w,{id,roleId:id.slice(7),tmdb:id.slice(-3),credits:[{filmId:'film:tmdb:870',role:'actor',source:'tmdb',sourceOrdinal:i}]});
 exec(w,`INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:870','${T}')`);
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{const statement=target.prepare(text);if(!text.startsWith('UPDATE person_enrichment_state SET status=?'))return statement;
   return new Proxy(statement,{get(s,p){if(p==='bind')return (...args)=>{if(args.some(a=>broken.includes(a)))throw new Error('D1_ERROR: broken');return s.bind(...args);};const v=s[p];return typeof v==='function'?v.bind(s):v;}});};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const warn=console.warn;console.warn=()=>{};
 const fetchImpl=provider();let result;try{result=await run({...w,env},fetchImpl);}finally{console.warn=warn;}
 assert.notEqual(result.stop,'error_backoff',JSON.stringify(result.counts));
 assert.ok(fetchImpl.persons().some(n=>Number(n)>=100&&Number(n)<110),'history still runs: '+fetchImpl.persons().join(','));
}
// 30. ADR 0290 (amendment): exactly one owner does Person work, switched by one row without a deploy
const drainRun=(w,fetchImpl)=>D.drain(w.env,{runId:'drain-'+(tick++),clock,tools:{},fetchImpl});
const signals=w=>one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'");
{
 const w=await starved({history:10,backlog:50});
 // selected: the drain neither admits nor enriches a Person, and pending Person work is no reason for it to run
 let fetchImpl=provider();const pending=signals(w);
 const idle=await drainRun(w,fetchImpl);
 assert.equal(signals(w),pending);assert.equal(fetchImpl.persons().length,0);assert.equal(idle.counts.personSignals,0);assert.equal(idle.counts.personUnits,0);
 assert.equal(await D.hasRunnableWork(w.env,{now:clock()}),false);
 assert.ok((await run(w,fetchImpl)).counts.personUnits>0);
 // switched off: the executor does nothing and the drain lane works as before
 await Lane.setPersonExecutor(w.env,{on:false,by:'owner',at:T});
 fetchImpl=provider();
 assert.equal((await run(w,fetchImpl)).stop,'not_selected');assert.equal(fetchImpl.persons().length,0);
 assert.equal((await E.reconcilePerson(w.env,{create:async()=>assert.fail('no instance')})).reason,'not_selected');
 await addPerson(w,{id:'person:tmdb_actor/400',roleId:'tmdb_actor/400',tmdb:'400'});
 assert.ok((await drainRun(w,fetchImpl)).counts.personSignals>0,'the drain lane admits again');
}
// 31. A switch in the middle of a unit refuses the write of the previous owner: the fence is in the write batch itself
{
 const w=await starved({history:5});
 let switched=false;
 const inner=provider();
 const fetchImpl=async url=>{if(!switched&&String(url).includes('/3/person/')){switched=true;await Lane.setPersonExecutor(w.env,{on:false,by:'owner',at:T});}return inner(url);};
 const before=one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE source='tmdb'");
 const result=await run(w,fetchImpl);
 assert.equal(switched,true);assert.equal(result.stop,'not_selected',JSON.stringify(result));
 assert.equal(one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE source='tmdb'"),before,'nothing written after the switch');
}
// 32. Statements of 60 ms (the placement measured on 24 Dec 2026): signal admission keeps to its TIME share and units take most of the slice; the tick records the rate
{
 const w=await starved({history:150,backlog:1500});
 let at=Date.parse(T)+3600e3;
 const slow=call=>async(...args)=>{at+=60;return call(...args);};
 const wrap=statement=>({bind:(...args)=>wrap(statement.bind(...args)),first:slow((...a)=>statement.first(...a)),all:slow((...a)=>statement.all(...a)),run:slow((...a)=>statement.run(...a)),inner:statement});
 const real=w.env.DB;
 const env={DB:{prepare:text=>wrap(real.prepare(text)),batch:slow(list=>real.batch(list.map(item=>item.inner)))}};
 const result=await E.drainPerson(env,{runId:'slow-1',clock:()=>new Date(at).toISOString(),fetchImpl:provider()});
 const c=result.counts,sliceMs=E.PERSON_BUDGET.sliceMs;
 console.log('slow slice',JSON.stringify({workMs:result.workMs,units:c.personUnits,signals:c.personSignals,signalMs:c.personSignalMs,unitMs:c.personUnitMs,statements:c.statements,msPerStatement:c.msPerStatement}));
 assert.equal(c.personErrors,0,String(c.lastError));
 assert.ok(c.msPerStatement>=60&&c.msPerStatement<70,'the rate is recorded: '+c.msPerStatement); // parallel reads overlap on the simulated clock
 assert.ok(c.personSignals>0,'admission continues');
 assert.ok(c.personSignalMs<=sliceMs*E.PERSON_BUDGET.overheadShare+2000,'the share holds: '+c.personSignalMs);
 // units and their selection take what the share leaves; the unit runs alone already outweigh admission
 assert.ok(result.workMs-c.personSignalMs>result.workMs*0.6&&c.personUnitMs>c.personSignalMs,'units dominate the slice');
 assert.ok(c.personUnits>=20,String(c.personUnits));
 const stored=JSON.parse(rows(w.file,"SELECT counts_json j FROM catalog_enrichment_tick WHERE tick_id='person:slow-1'")[0].j);
 assert.equal(stored.msPerStatement,c.msPerStatement);
}
// 33. The Worker hands the Catalog Enrichment drain its AI runner (the drain lane is the default owner), and the executor gets one too
{
 const source=fs.readFileSync('src/worker.js','utf8');
 const runner=()=>{};
// One Workflow instance may make 10,000 subrequests (production 24 Dec: ~1,100 per slice, the ninth slice hit the limit): it hands over long before that
{
 const names=[],step={do:async(name,fn)=>{names.push(name);return name==='handover'?{}:{stop:'budget',workMs:30000,until:null,calls:1200};},sleep:async()=>{}};
 const out=await E.runPersonWorkflow({},{},step,{instanceId:'person-1'});
 assert.equal(out.stop,'handover');
 assert.equal(out.slices,5,'5 x 1200 = 6000 calls');
 assert.equal(names.at(-1),'handover');
}
 for(const [name,target,method] of [['runCatalogEnrichmentWorkflow','CatalogEnrichmentRunner','run'],['runPersonEnrichmentWorkflow','PersonEnrichmentRunner','runPersonWorkflow']]){
  const line=source.split('\n').find(text=>text.startsWith('async function '+name+'('));
  let deps;
  const call=new Function(target,'PersonEnrichmentAi','UpstreamCooldown','return '+line)({[method]:async(env,payload,step,handed)=>{deps=handed;}},{nativeRunner:()=>runner},{createCoordinator:()=>null});
  await call({},{},{});
  assert.equal(deps.personAi,runner,name+' wires the AI runner');
 }
}
// 34. A slice that stops the instance before its first unit frees the lease the instance took in an earlier slice
for(const [stop,off] of [['not_selected',w=>Lane.setPersonExecutor(w.env,{on:false,by:'owner',at:T})],['paused',w=>exec(w,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1")],['scope_off',w=>exec(w,"UPDATE catalog_enrichment_scope SET enabled=0 WHERE scope='person'")]]){
 const w=await starved({history:10});
 assert.equal(await E.acquirePersonLease(w.env,{leaseId:'person-x',now:clock()}),true);
 await off(w);
 assert.equal((await run(w,provider(),{leaseId:'person-x',release:false})).stop,stop);
 assert.equal(rows(w.file,"SELECT lease_id FROM projection_run WHERE projection='person_enrichment'")[0].lease_id,null,stop+' releases the lease');
}
// 35. The drain's share baseline is its own ticks: the executor's rows, newer and many, do not displace them
{
 const w=await starved({history:10});
 await addPerson(w,{id:'person:tmdb_actor/960',roleId:'tmdb_actor/960',tmdb:'960'});
 const lease='lease-seed4';
 exec(w,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${lease}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z';`);
 await PStore.consumeSignal(w.env,{signal:{kind:'person_admitted',subject:'person:tmdb_actor/960',source:'',part:'',version:1,cause:'x'},generation:Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g),leaseId:lease,now:clock(),cohort:'live'});
 await Lane.setPersonExecutor(w.env,{on:false,by:'owner',at:T});
 const tickRow=(id,at,counts)=>`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('${id}','${at}','${at}','finished','${JSON.stringify(counts)}');`;
 const ago=s=>new Date(Date.parse(T)-s*1000).toISOString();
 // the drain's ticks say history is far behind; the executor's newer rows say the opposite
 exec(w,'DELETE FROM catalog_enrichment_tick;'+[...Array(20)].map((_,i)=>tickRow('run-'+i,ago(3600+i),{committedLive:100})+tickRow('person:i-'+i,ago(60+i),{committedBackground:1000})).join(''));
 const fetchImpl=provider();
 await D.drain(w.env,{runId:'drain-base',clock,tools:{},fetchImpl,budget:{...D.BUDGET,personFloor:0}});
 assert.notEqual(fetchImpl.persons()[0],'960','history takes the first pick: '+fetchImpl.persons().join(','));
}
if(!APPLIED){
 const second=spawnSync(process.execPath,[fileURLToPath(import.meta.url)],{env:{...process.env,PERSON_SEARCH_0092:'1'},stdio:'inherit'});
 assert.equal(second.status,0,'the same guarantees with 0092 applied');
}
console.log('person enrichment starvation ok'+(APPLIED?' (0092 applied)':''));
