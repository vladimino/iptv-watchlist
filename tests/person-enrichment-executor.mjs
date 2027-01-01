// AIR-697 (ADR 0290): the separate Person executor. Sole ownership of Person work, write fence, lease, time share of signal admission with slow statements, and the selection rules it took from the drain. Real migrated schema, injected providers.
import {SIGNAL_PENDING_INDEX} from './support/enrichment-signal-index.mjs';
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
import {ownerMerge,ownerUndo} from './support/person-merge-fixture.mjs';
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
if(!APPLIED)assert.equal(sqlite(template,SIGNAL_PENDING_INDEX).status,0);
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
// the ticking clock runs through the census window of the publication hold (minutes 08-12), which this file does not test: no hold unless a case injects one
const noHold=async()=>null;
const run=(w,fetchImpl,over={})=>E.drainPerson(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,fetchImpl,shouldYield:noHold,budget:STEP,...over});
const exec=(w,text)=>{const r=sqlite(w.file,text);assert.equal(r.status,0,r.stderr);};
const one=(w,text)=>rows(w.file,text)[0].n;
const STEP={statements:2500,sliceMs:1e9}; // the test clock moves per reading: the statement budget bounds a slice
// AIR-1157 (ADR 0303): only the pause read fails; the instance must go on as running.
const brokenPause=DB=>({prepare:sql=>{if(sql.includes('background_pause'))throw new Error('D1_ERROR: overloaded');return DB.prepare(sql);},batch:statements=>DB.batch(statements),exec:sql=>DB.exec(sql)});
{
 const w=await world();
 const out=await run({env:{...w.env,DB:brokenPause(w.env.DB)}},provider());
 assert.notEqual(out.stop,'paused','a failed pause read does not stop a running people slice');
}
const BIG={statements:20000,sliceMs:1e9};
const UNITS=5;
// `history` Persons with a key, already admitted; `backlog` bootstrap admissions still pending
async function starved({history=0,backlog=0,films=[]}={}){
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

// 5. The outcome guard and the signal read of given Persons are index searches: no scan of a table
{
 const w=await world();
 const plan=async(text,values)=>(await w.env.DB.prepare('EXPLAIN QUERY PLAN '+text).bind(...values).all()).results.map(row=>row.detail);
 const ids=JSON.stringify([PID]);
 const [outcomeSql,outcomeParams]=PStore.outcomeStatement({work:{personId:PID,part:'name',source:'tmdb',planEpoch:0,refreshEpoch:0,revision:1,failures:0,parentEpoch:0},outcome:{status:'complete'},generation:1,leaseId:'l',now:T});
 for(const [name,details] of [['outcome guard',await plan(outcomeSql,outcomeParams)],['signals',await plan(PStore.PERSON_SIGNALS_SQL,[ids,T,10])]]){
  assert.doesNotMatch(details.join(' '),/enrichment_signal_by_state/,name+' must not walk the pending backlog');
  for(const detail of details)assert.ok(!/^SCAN (?!j\b|CONSTANT)/.test(detail),name+': '+details.join(' | '));
 }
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
// 12. Nothing is written under a publication hold
{
 const w=await starved({history:10});
 const fetchImpl=provider();
 const result=await run(w,fetchImpl,{shouldYield:async()=>({evidence:'epg_stage'})});
 assert.equal(result.stop,'held');assert.equal(result.counts.personUnits,0);assert.equal(fetchImpl.persons().length,0);
 assert.ok((await run(w,fetchImpl)).counts.personUnits>0);
}
// 12a. The census window holds the Person executor through the real hold (no injected one): no request and no unit until it ends
{
 const w=await starved({history:10});
 const fetchImpl=provider();
 const inWindow='2027-01-06T10:11:59.000Z';
 const result=await run(w,fetchImpl,{shouldYield:null,clock:()=>inWindow});
 assert.equal(result.stop,'held');assert.equal(result.until,Date.parse('2027-01-06T10:12:00.000Z'));assert.equal(result.counts.personUnits,0);assert.equal(fetchImpl.persons().length,0);
 assert.ok((await run(w,fetchImpl,{shouldYield:null,clock:()=>'2027-01-06T10:12:00.000Z'})).counts.personUnits>0);
}
// 13. A failing priority read is logged once, is not repeated in the run, and the ordinary Person picks go on
{
 const w=await starved({history:10});
 let reads=0;
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(text===Priority.HEAD_SQL){reads++;throw new Error('D1_ERROR: boom secret');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const logged=[],warn=console.warn;console.warn=line=>logged.push(String(line));
 let result;try{result=await run({...w,env},provider());}finally{console.warn=warn;}
 assert.equal(reads,1);assert.ok(result.counts.personUnits>UNITS-1,JSON.stringify(result.counts));
 assert.ok(logged.some(line=>/"stage":"priority"/.test(line)&&/d1_error/.test(line)));
 assert.equal(logged.some(line=>/secret/.test(line)),false);
}
// 14. The failed priority read is not one of the three errors that stop the lane: two unit errors after it leave the lane running
{
 const w=await starved({history:10});
 let failures=2;
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(text===Priority.HEAD_SQL)throw new Error('D1_ERROR: boom');if(failures&&text.startsWith('UPDATE person_enrichment_state SET status=?')){failures--;throw new Error('D1_ERROR: unit');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const warn=console.warn;console.warn=()=>{};
 let result;try{result=await run({...w,env},provider());}finally{console.warn=warn;}
 assert.equal(result.counts.personErrors,3,JSON.stringify(result.counts));assert.ok(result.counts.personUnits>=UNITS,JSON.stringify(result.counts));
 // a thrown unit rolled its outcome back: the attempt is still recorded on its row, deferred, with no failure consumed
 assert.equal(one(w,"SELECT COUNT(*) n FROM person_enrichment_state WHERE status='due' AND transport_streak=1 AND failures=0 AND retry_at IS NOT NULL"),2);
}

// 14a. ADR 0290: D1 answering `overloaded` stops the slice at once; the workflow then sleeps with a doubling pause, else as long as it worked
{
 const w=await starved({history:10});
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(text===Priority.HEAD_SQL)throw new Error('D1_ERROR: D1 DB is overloaded');return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const pauses=[];let calls=0;
 const step={do:async(name,fn)=>fn(),sleep:async(name,ms)=>{pauses.push(ms);if(++calls===3)throw new Error('stop');}};
 const warn=console.warn;console.warn=()=>{};
 try{await assert.rejects(E.runPersonWorkflow(env,{},step,{instanceId:'person-1',clock,fetchImpl:provider(),budget:STEP,paceSleep:async()=>{}}),/stop/);}finally{console.warn=warn;}
 assert.deepEqual(pauses,[60e3,120e3,240e3]);
 const healthy=[],w2=await starved({history:150,backlog:300});
 await assert.rejects(E.runPersonWorkflow(w2.env,{},{do:async(name,fn)=>fn(),sleep:async(name,ms)=>{healthy.push(ms);throw new Error('stop');}},{instanceId:'person-1',clock,fetchImpl:provider(),budget:STEP,paceSleep:async()=>{}}),/stop/);
 assert.ok(healthy[0]>=E.MIN_SLEEP_MS,String(healthy));
}
// 14a2. D1 pacing (src/d1-pacing.js): a carried delay is waited before the first unit, the slice still does work, and the delay never passes the cap (the fake clock makes every round trip slow)
{
 const w=await starved({history:10});
 const waits=[];const warn=console.warn;console.warn=()=>{};
 let out;try{out=await E.drainPerson(w.env,{runId:'paced',clock,fetchImpl:provider(),budget:STEP,paceMs:8000,paceSleep:async ms=>{waits.push(ms);}});}finally{console.warn=warn;}
 assert.equal(waits[0],8000);assert.ok(waits.every(ms=>ms<=30000),String(waits));assert.ok(out.counts.steps>0,'paced, not paused');assert.ok(out.paceMs>0);
}
// 14b. ADR 0290: one live lease admits one instance; the reconcile creates none while it lives, and none while enrichment is paused
{
 const w=await starved({history:10});
 assert.equal(await E.acquirePersonLease(w.env,{leaseId:'person-a',now:clock()}),true);
 assert.equal((await run(w,provider())).stop,'lease_held');
 const created=[],reconcile=at=>E.reconcilePerson(w.env,{clock:()=>Date.parse(at),create:async id=>{created.push(id);}});
 assert.equal((await reconcile(clock())).result,'running');
 // ADR 0307: the owner's press looks up the live holder, which permits it under a pause; the schedule does not.
 {
  const seen=[],env={...w.env,PERSON_ENRICHMENT_WORKFLOW:{create:async()=>assert.fail('no second instance'),get:async id=>{seen.push(id);return {id};}}};
  const press=at=>E.reconcilePerson(env,{clock:()=>Date.parse(clock()),ownerAt:at});
  assert.equal((await press(null)).result,'running');assert.deepEqual(seen,[]);
  assert.equal((await press(clock())).result,'running');assert.deepEqual(seen,['person-a']);
 }
 assert.equal((await reconcile('2027-01-06T10:00:00.000Z')).result,'created');
 exec(w,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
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
const model=(leave=()=>false)=>{const asked=[];const impl=async(name,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);asked.push(ids);return {response:JSON.stringify(ids.filter(id=>!leave(id)).map(id=>({id,ru:'Сон Кан Хо',confidence:'high'}))),usage:{prompt_tokens:10,completion_tokens:5}};};impl.asked=asked;return impl;};
const nameless=async url=>{const m=/\/3\/person\/(\d+)/.exec(String(url));return m?res({id:Number(m[1]),name:'Song',translations:{translations:[]},also_known_as:[],external_ids:{}}):res({results:{bindings:[]}});};
// a clock the test moves itself: 1 ms per reading, so a backoff passes only when the test says so
const manual=()=>{let at=Date.parse(clock())+3600e3;const read=()=>new Date(at++).toISOString();read.to=iso=>{at=Date.parse(iso)+1;};read.add=ms=>{at+=ms;};return read;};

// the AI step leaves everybody unanswered until the three Persons hold a due `ai` retry row
const P=n=>'person:tmdb_actor/'+n,THREE=[P(100),P(101),P(102)],LIST="'"+THREE.join("','")+"'";
async function unanswered(){
 const w=await starved({history:8});
 const now=manual(),mute=model(()=>true);
 const count=where=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE ${where}`);
 for(let step=0;step<8&&count(`source='ai' AND status='due' AND person_id IN (${LIST})`)<3;step++){await run(w,nameless,{personAi:mute,clock:now});now.add(PStore.AI_REST_MS);}
 assert.equal(count(`source='ai' AND status='due' AND person_id IN (${LIST})`),3);
 return {w,now,count};
}
// 18. After the second throw no other AI route runs in that step (ordinary due rows, the AI page), and the AI errors are not among the three that stop the lane
{
 const {w,now}=await unanswered();
 exec(w,`DELETE FROM person_enrichment_state WHERE source='ai' AND person_id NOT IN (${LIST})`); // history Persons the AI page has not served yet
 now.add(10*60e3);
 exec(w,`UPDATE person_enrichment_state SET status='due',retry_at=NULL WHERE source='tmdb' AND person_id NOT IN (${LIST})`);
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
// AIR-946: a completed pass rests also when it asked the model or its last page ran beside due history units; no page is read again within the hour
{
 const w=await starved({history:8}),now=manual(),answer=model();
 let pages=0;const prepare=w.env.DB.prepare.bind(w.env.DB);
 w.env.DB.prepare=text=>{if(text.includes('ORDER BY p.person_id LIMIT ?')&&!text.includes('json_each'))pages++;return prepare(text);};
 const walk=()=>JSON.parse(rows(w.file,"SELECT summary_json FROM projection_run WHERE projection='person_enrichment_ai_cursor'")[0].summary_json).ordinary;
 await run(w,nameless,{personAi:answer,clock:now});
 assert.equal(pages,1,'the pass is one page, taken once');assert.equal(walk().after,null);assert.ok(walk().restUntil>now());
 pages=0;await run(w,nameless,{personAi:answer,clock:now});
 assert.equal(pages,0,'resting');
 now.add(PStore.AI_REST_MS);await run(w,nameless,{personAi:answer,clock:now});
 assert.ok(pages>=1,'the next pass after the rest');assert.ok(walk().restUntil>now(),'and it rests again');
}
// AIR-946: the page taken beside due history units rests the walk too when it reaches the end of the list
{
 const w=await starved({history:3}),now=manual();
 await run(w,provider(),{personAi:model(),clock:now,budget:{statements:2500,sliceMs:1e9}});
 const cursor=JSON.parse(rows(w.file,"SELECT summary_json FROM projection_run WHERE projection='person_enrichment_ai_cursor'")[0].summary_json).ordinary;
 assert.equal(cursor.after,null);assert.ok(cursor.restUntil!==null);
}
// 19. One row whose input always throws does not disable AI for the others: due retries and never-attempted Persons are still named
{
 const {w,now}=await unanswered();
 exec(w,`DELETE FROM person_enrichment_state WHERE source='ai' AND person_id NOT IN ('${P(100)}','${P(101)}')`);
 now.add(PStore.AI_REST_MS);
 let calls=0;
 const answer=model(),runner=async(name,body)=>{if(body.messages[1].content.includes(`"${P(100)}"`)){calls++;throw new Error('bad input');}return answer(name,body);};
 const warn=console.warn;console.warn=()=>{};
 try{for(let step=0;step<3;step++){
  calls=0;
  const result=await run(w,nameless,{personAi:runner,clock:now});
  assert.equal(calls,1,'the bad row is asked once a step');assert.equal(result.counts.personErrors,1,JSON.stringify(result.counts));
 }}finally{console.warn=warn;}
 for(const n of [101,102])assert.equal(one(w,`SELECT COUNT(*) n FROM person_localization_source WHERE person_id='${P(n)}' AND source='ai'`),1,'named: '+n);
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
// 30. ADR 0290 (amendment 2026-12-26): the executor owns Person work unconditionally. The dormant selector row of the retired switch changes nothing, whatever it says; the Film drain does no Person work
const signals=w=>one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'");
for(const outcome of [null,'executor','drain']){
 const w=await starved({history:10,backlog:50});
 if(outcome)exec(w,`INSERT INTO projection_run (projection,finished_at,outcome,summary_json) VALUES ('person_enrichment_executor','${T}','${outcome}','{}')`);
 const fetchImpl=provider();const pending=signals(w);
 await D.drain(w.env,{runId:'drain-'+(tick++),clock,tools:{},fetchImpl});
 assert.equal(signals(w),pending);assert.equal(fetchImpl.persons().length,0);
 assert.equal(await D.hasRunnableWork(w.env,{now:clock()}),false,'pending Person work is no reason for the Film drain to run');
 assert.ok((await run(w,fetchImpl)).counts.personUnits>0,String(outcome));
}
// 31. A lease lost in the middle of a unit refuses the write; the Film drain's lease never admits a Person write. The fence is in the write batch itself
{
 const w=await starved({history:5});
 let lost=false;
 const inner=provider();
 const fetchImpl=async url=>{if(!lost&&String(url).includes('/3/person/')){lost=true;
   exec(w,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) SELECT 'catalog_enrichment',lease_id,lease_until,started_at FROM projection_run WHERE projection='person_enrichment' ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until;UPDATE projection_run SET lease_id='other' WHERE projection='person_enrichment';`);}return inner(url);};
 const before=one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE source='tmdb'");
 await run(w,fetchImpl,{budget:{...STEP,guardMs:1e9}});
 assert.equal(lost,true);
 assert.equal(one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE source='tmdb'"),before,'nothing written after the lease was lost');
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
// 33. The Worker hands the executor its AI runner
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
 for(const [name,target,method] of [['runPersonEnrichmentWorkflow','PersonEnrichmentRunner','runPersonWorkflow']]){
  const line=source.split('\n').find(text=>text.startsWith('async function '+name+'('));
  let deps;
  const call=new Function(target,'PersonEnrichmentAi','UpstreamCooldown','return '+line)({[method]:async(env,payload,step,handed)=>{deps=handed;}},{nativeRunner:()=>runner},{createCoordinator:()=>null});
  await call({},{},{});
  assert.equal(deps.personAi,runner,name+' wires the AI runner');
 }
}
// 34. A slice that stops the instance before its first unit frees the lease the instance took in an earlier slice
for(const [stop,off] of [['paused',w=>exec(w,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1")],['scope_off',w=>exec(w,"UPDATE catalog_enrichment_scope SET enabled=0 WHERE scope='person'")]]){
 const w=await starved({history:10});
 assert.equal(await E.acquirePersonLease(w.env,{leaseId:'person-x',now:clock()}),true);
 await off(w);
 assert.equal((await run(w,provider(),{leaseId:'person-x',release:false})).stop,stop);
 assert.equal(rows(w.file,"SELECT lease_id FROM projection_run WHERE projection='person_enrichment'")[0].lease_id,null,stop+' releases the lease');
}
// 21. ADR 0287 order: the most watched Persons first, whether or not a Watchlist Film credits them; then the other Watchlist Persons; the rest of history is not priority work. TMDB units (portrait, then name) precede Wikidata ones
{
 const w=await starved({history:40,films:[860,861,862,863]});
 const credit=(n,ordinal=0)=>({filmId:'film:tmdb:'+n,role:'actor',source:'tmdb',sourceOrdinal:ordinal});
 // 971 is watched three times, 972 twice; 970 is on the Watchlist only; 973 is watched once, outside the first set of 500
 await addPerson(w,{id:'person:tmdb_actor/970',roleId:'tmdb_actor/970',tmdb:'970',credits:[credit(860,0)]});
 await addPerson(w,{id:'person:tmdb_actor/971',roleId:'tmdb_actor/971',tmdb:'971',credits:[credit(861),credit(862),credit(863)]});
 await addPerson(w,{id:'person:tmdb_actor/972',roleId:'tmdb_actor/972',tmdb:'972',credits:[credit(860,1),credit(861,1),credit(862,1)]});
 // 499 more Persons with two watched Films: with 971 and 972 that is 501, the last tied with the 500th, and 973 falls outside
 exec(w,[...Array(499)].map((_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${7000+i}','tmdb_actor/${7000+i}',1,'${T}');`).join(''));
 for(let i=0;i<499;i++)await Members.writeRecordEvidence(w.env,{at:T,personId:'person:tmdb_actor/'+(7000+i),expectedRevision:0,records:[{recordId:'person:tmdb_actor/'+(7000+i),source:'tmdb',externalIds:[],aliases:[],credits:[credit(861,2+i),credit(862,2+i)]}]});
 await addPerson(w,{id:'person:tmdb_actor/973',roleId:'tmdb_actor/973',tmdb:'973',credits:[credit(861,200)]});
 exec(w,`INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:860','2026-11-01T00:00:00.000Z');`);
 exec(w,['861','862','863'].map(n=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('film:tmdb:${n}','watched',1,'${T}','owner','k','${n.padStart(64,'0')}',1,'${T}');`).join(''));
 const generation=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
 const select=()=>Priority.priorityWork(w.env,{now:clock(),skip:new Set(),key:Lane.unitKey,consume:async ids=>{
  const lease='lease-p';
  exec(w,`UPDATE projection_run SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z' WHERE projection='person_enrichment'`);
  return Lane.consumeSignalsOf(w.env,{ids,generation,leaseId:lease,now:clock(),canStart:()=>true,limit:1000});}});
 const done=ids=>exec(w,`UPDATE person_enrichment_state SET status='complete' WHERE person_id IN (${ids.map(id=>`'person:tmdb_actor/${id}'`).join(',')}) AND part<>'person'`);
 // a ranking cached by the previous set size is recomputed at once after deployment, not after `RANK_MS`
 exec(w,`INSERT INTO projection_run (projection,summary_json) VALUES ('person_enrichment_priority_cursor','${JSON.stringify({band:0,rankedAt:clock(),aiTop:'',aiAfter:'',top:['person:tmdb_actor/973'],tier1:[],others:[]})}') ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json`);
 const first=(await select()).queue;
 assert.equal(first[0].personId,'person:tmdb_actor/971','the most watched first, on the Watchlist or not');
 assert.deepEqual(first.slice(0,3).map(u=>u.personId.slice(-3)+':'+u.part+':'+u.source),['971:portrait:tmdb','971:name:tmdb','000:portrait:tmdb']);
 assert.ok(!first.some(u=>/97[03]$/.test(u.personId)),'the others wait');
 done([971,972,...Array.from({length:499},(_,i)=>7000+i)]);
 assert.equal((await select()).queue[0].personId,'person:tmdb_actor/970','then the Watchlist Persons');
 done([970]);
 let rest=[];for(let i=0;i<8&&!rest.length;i++)rest=(await select()).queue;
 assert.deepEqual(rest,[],'a Person outside the first set with no Watchlist or programme Film is history');
 // a merge retires a ranked Person: the cached ranking follows the redirect at once
 await addPerson(w,{id:'person:tmdb_actor/974',roleId:'tmdb_actor/974',tmdb:'974'});
 await select(); // admits 974
 exec(w,"UPDATE person_enrichment_state SET status='due',retry_at=NULL WHERE person_id='person:tmdb_actor/971' AND part<>'person'");
 exec(w,`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/971','person:tmdb_actor/974','${T}')`);
 assert.equal((await select()).queue[0]?.personId,'person:tmdb_actor/974','the survivor takes the rank of the retired Person');
 // bounded access: every Person, credit and signal table is reached by an index, never scanned
 for(const sql of [Priority.WORK_SQL,Priority.personsSql(true),Priority.PROGRAMME_PAGE_SQL,Priority.WATCHLIST_PAGE_SQL]){
  // ADR 0311: this schema has no removal view; the reader runs the statement with the condition made true.
  const explained=sqlite(w.file,'EXPLAIN QUERY PLAN '+sql.replace(/NOT EXISTS \(SELECT 1 FROM film_removed rm WHERE rm\.film_id=[A-Za-z_.]+\)/g,'1').replaceAll('?',"'1'")+';');assert.equal(explained.status,0,explained.stderr);const plan=String(explained.stdout);
  assert.ok(!/SCAN (person_enrichment_state|film_person_credit_record|enrichment_signal|published_epg_member|person_record|c|w|g|k|m)\b/.test(plan),plan);
 }
}
// The AI page walk advances while history units are due: a name closed before the stronger model existed (owner decision 2026-12-25) is asked again, one page per slice, and history units still run
{
 const {w,now,count}=await (async()=>{const w=await starved({history:40});return {w,now:manual(),count:where=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE ${where}`)};})();
 const CLOSED='person:tmdb_actor/107';
 exec(w,`UPDATE person_enrichment_state SET status='complete_with_gaps' WHERE person_id='${CLOSED}' AND part='name';
  INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,gaps_json,due_since,updated_at) VALUES ('${CLOSED}','name','ai','complete_with_gaps','model_null','history','["model_null","attempts:1"]','${T}','${T}');`);
 let pages=0;const prepare=w.env.DB.prepare.bind(w.env.DB);
 w.env.DB.prepare=text=>{if(text.includes('ORDER BY p.person_id LIMIT ?'))pages++;return prepare(text);};
 const runner=model();
 const due=count("status='due' AND source='tmdb'");
 const result=await run(w,nameless,{personAi:runner,clock:now});
 assert.equal(result.stop,'budget');
 assert.ok(runner.asked.flat().includes(CLOSED),'the closed name is asked again: '+JSON.stringify(result.counts));
 assert.equal(count("status='due' AND source='tmdb'")<due,true,'the history units went on');
 assert.equal(pages,1,'one AI page per slice while history units are due');
}
// The page beside due history units is small, so it does not take the whole slice
{
 const w=await starved({history:40}),now=manual(),runner=model();
 for(let n=101;n<=112;n++)exec(w,`UPDATE person_enrichment_state SET status='complete_with_gaps' WHERE person_id='person:tmdb_actor/${n}' AND part='name';`);
 await run(w,nameless,{personAi:runner,clock:now});
 assert.ok(runner.asked.length&&runner.asked[0].length<=5,'small page: '+JSON.stringify(runner.asked.map(ids=>ids.length)));
}
// AIR-1325: due work of merged-away Persons fills the head of the history queue. It never commits, so it must neither hide the units behind it nor stay queued; the owner undo of the merge brings it back
{
 const w=await starved({history:4}),ids=[100,101,102],old=n=>'person:actor/p'+n;
 // one Film per pair: the older (Letterboxd) record and the TMDB record share a name and a credit
 addFilms(w,ids.map(n=>900+n));
 exec(w,"DELETE FROM enrichment_signal WHERE kind='admitted';");
 for(const n of ids){
  exec(w,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${old(n)}','actor/p${n}',1,'${T}');`);
  for(const [id,source,scheme,value] of [[old(n),'letterboxd','letterboxd_person','p'+n],['person:tmdb_actor/'+n,'tmdb','tmdb_person',String(n)]])
   await Members.writeRecordEvidence(w.env,{at:T,personId:id,expectedRevision:Number(rows(w.file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r),records:[{recordId:id,source,externalIds:[{scheme,value,trusted:true,source,obtained:'credit',observedAt:T}],aliases:[{value:'Pair '+n,source,type:'credit',observedAt:T}],credits:[{filmId:'film:tmdb:'+(900+n),role:'actor',source,sourceOrdinal:0,observedAt:T}]}]});
 }
 const lease='lease-merge';
 exec(w,`UPDATE projection_run SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z' WHERE projection='person_enrichment';`);
 const generation=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
 const consume=async()=>{for(let pass=0;pass<10;pass++)if(!await Lane.consumeSignals(w.env,{scope:await Lane.scopeOn(w.env),generation,leaseId:lease,now:clock(),canStart:()=>true,limit:200}))break;};
 exec(w,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE state='pending'");
 await consume();
 const rev=id=>Number(rows(w.file,`SELECT revision r FROM canonical_revision WHERE kind='person' AND id='${id}'`)[0].r);
 const RETIRED=`person_id IN (${ids.map(n=>"'"+old(n)+"'")})`;
 // the retired rows are the oldest due ones: the head of the history queue
 exec(w,`UPDATE person_enrichment_state SET due_since='2026-01-01T00:00:00.000Z' WHERE ${RETIRED} AND part<>'person';`);
 // pair 100 is merged by the owner, whose merge has an exact undo
 exec(w,"UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;");
 const owned=await ownerMerge(w.file,['person:tmdb_actor/100',old(100)],{at:T});
 for(const n of ids.slice(1)){const pair=['person:tmdb_actor/'+n,old(n)];
  await Membership.mergePersons(w.env,{mergeId:'m'+n,personIds:pair,expectedRevisions:Object.fromEntries(pair.map(id=>[id,rev(id)])),basis:'co_credit',at:T});}
 assert.equal(one(w,`SELECT COUNT(*) n FROM person_redirect WHERE from_id LIKE 'person:actor/p%'`),3);
 const open=()=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE ${RETIRED} AND part<>'person' AND status IN ('due','deferred_repair')`);
 assert.equal(open(),12,'more than one head page of the due selection');
 // the merge's signals: the survivors' are consumed (their rows move to `new`), the retired ids' are never runnable
 await consume();
 const head=async()=>(await PStore.dueWork(w.env,{now:clock(),cohort:'history',limit:10})).map(work=>work.personId);
 assert.ok((await head()).includes('person:tmdb_actor/103'),'the selection looks past them: '+(await head()).join(','));
 assert.ok((await head()).every(id=>!id.startsWith('person:actor/p')));
 exec(w,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='person_enrichment'");
 const fetchImpl=provider(),result=await run(w,fetchImpl);
 assert.ok(fetchImpl.persons().includes('103'),'the history unit behind them is worked: '+JSON.stringify(result.counts));
 assert.equal(result.counts.personWorkClosed,12);
 assert.equal(open(),0,'closed, not left in the queue');
 assert.equal(one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE ${RETIRED} AND status='not_applicable' AND reason='person_gone'`),12);
 const work=(id,status)=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE person_id='${id}' AND part<>'person' AND status='${status}'`);
 const lock=()=>exec(w,`UPDATE projection_run SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z' WHERE projection='person_enrichment';`);
 const unlock=()=>exec(w,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='person_enrichment'");
 // neither the AI page nor a recheck takes a merged-away Person; 104 is a history Person without a name, ready for the model
 await addPerson(w,{id:'person:tmdb_actor/104',roleId:'tmdb_actor/104',tmdb:'104'});
 exec(w,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE subject='person:tmdb_actor/104' AND state='pending'");
 lock();await consume();unlock();
 exec(w,`UPDATE person_enrichment_state SET status='complete_with_gaps' WHERE person_id='person:tmdb_actor/104' AND part='name';`);
 const page=await Lane.aiPage(w.env,{now:clock(),ids:[old(100),'person:tmdb_actor/104'],limit:1});
 assert.deepEqual(page.persons.map(person=>person.personId),['person:tmdb_actor/104'],'a retired Person takes no place of the page');
 exec(w,`UPDATE person_enrichment_state SET status='complete',recheck_at='2026-01-01T00:00:00.000Z' WHERE person_id='${old(101)}' AND part='name';`);
 lock();
 await PStore.rearmRechecks(w.env,{generation,leaseId:lease,now:clock()});
 assert.equal(work(old(101),'complete'),2,'a retired Person is not reopened by a recheck');
 // the owner undo restores the retired id: the membership trigger's signal reopens its closed work
 await ownerUndo(w.file,{personId:'person:tmdb_actor/100',mergeId:owned.mergeId,at:T});
 assert.equal(one(w,`SELECT COUNT(*) n FROM person_redirect WHERE from_id='${old(100)}'`),0);
 await consume();
 assert.equal(work(old(100),'due'),4,'work of the restored Person is due again');
 // merged again, it is closed again
 unlock();
 await ownerMerge(w.file,['person:tmdb_actor/100',old(100)],{at:clock()});
 lock();await consume();unlock();
 assert.equal((await run(w,provider())).counts.personWorkClosed,4);
 assert.equal(work(old(100),'not_applicable'),4);
 // a free split mints a new id with its own work; the retired id stays redirected and closed
 const rev101=rev('person:tmdb_actor/101');
 const split=await Membership.splitPerson(w.env,{splitId:'s101',personId:'person:tmdb_actor/101',expectedRevision:rev101,separate:[old(101)],reverts:'m101',basis:'split',at:clock()});
 const fresh=split.created[0].personId;
 assert.notEqual(fresh,old(101));
 lock();await consume();
 assert.equal(work(fresh,'due'),4,'work of the new Person '+fresh);
 assert.equal(work(old(101),'due'),0);
 assert.equal(one(w,`SELECT COUNT(*) n FROM person_redirect WHERE from_id='${old(101)}'`),1);
}
if(!APPLIED){
 const second=spawnSync(process.execPath,[fileURLToPath(import.meta.url)],{env:{...process.env,PERSON_SEARCH_0092:'1'},stdio:'inherit'});
 assert.equal(second.status,0,'the same guarantees with 0092 applied');
}
console.log('person enrichment executor ok'+(APPLIED?' (0092 applied)':''));
