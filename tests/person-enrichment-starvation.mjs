// AIR-1003: Person units are not starved by the bootstrap admission backlog; demoted dictionary-era Persons go first. Real migrated schema, the production drain, injected providers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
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
const run=(w,fetchImpl,over={})=>D.drain(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,tools:{},fetchImpl,...over});
const exec=(w,text)=>{const r=sqlite(w.file,text);assert.equal(r.status,0,r.stderr);};
const one=(w,text)=>rows(w.file,text)[0].n;
const STEP={...D.BUDGET,statements:2500,handoverAt:1500}; // the production Workflow step slice
// `history` Persons with a key, already admitted; `backlog` bootstrap admissions still pending; `demoted` Persons whose admission sits at the BACK of the FIFO with the demotion re-arm behind it
async function starved({history=0,backlog=0,demoted=[],films=[]}={}){
 const w=await world();
 exec(w,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 await run(w,provider(),{budget:STEP});
 for(let i=0;i<history;i++)await addPerson(w,{id:'person:tmdb_actor/'+(100+i),roleId:'tmdb_actor/'+(100+i),tmdb:String(100+i)});
 if(history){
  exec(w,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE state='pending' AND kind IN ('person_admitted','person_changed')");
  const lease='lease-seed';
  exec(w,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${lease}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z';`);
  const generation=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
  for(let pass=0;pass<10;pass++)if(!await Lane.consumeSignals(w.env,{scope:await Lane.scopeOn(w.env),generation,leaseId:lease,now:clock(),canStart:()=>true,limit:200}))break;
  exec(w,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='catalog_enrichment'");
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

// 1. A large pending Person backlog and Film work: EVERY step commits Person units (the floor; with 0092 the first step, which also drains the whole 40-signal Film inbox, has budget for only 3 of the 5), admission does not take the step, the Film is worked and the handover budget holds
{
 const films=[...Array(40)].map((_,i)=>700+i);
 const w=await starved({history:40,backlog:1500,films});
 const fetchImpl=provider();
 const before=one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'");
 let admitted=0;const seen=[];
 for(let step=0;step<4;step++){
  const result=await run(w,fetchImpl,{budget:STEP});
  assert.ok(result.counts.personUnits>=(APPLIED&&step===0?3:D.BUDGET.personFloor),'step '+step+': '+JSON.stringify(result.counts));
  assert.ok(result.counts.films>=1,'step '+step+': Film live work runs in the same step');
  assert.ok(result.counts.committedLive>=1);
  assert.ok(result.counts.personSignals>0&&result.counts.personSignals<=80,'admission continues inside its share: '+result.counts.personSignals);
  assert.ok(result.counts.statements<=STEP.statements,'the step budget holds: '+result.counts.statements);
  admitted+=result.counts.personSignals;seen.push([result.stop,result.counts.personUnits,result.counts.personSignals,result.counts.films,result.counts.statements,result.counts.steps]);
 }
 assert.ok(one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'")<before,'the backlog shrinks'); // Films admit new Persons too
 console.log('AIR-1003 steps [stop, personUnits, personSignals, films, statements, picks]',JSON.stringify(seen),'tmdb names',one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE source='tmdb'"));
 assert.ok(admitted<=320);
 assert.ok(one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE source='tmdb'")>=D.BUDGET.personFloor,'names are written');
}

// 2. Demoted Persons go first: their admission and re-arm leave the back of the FIFO, their lookups precede every other history unit, and the Person row stays history (the AI fallback needs it)
{
 const demoted=[900,901,902];
 const w=await starved({history:40,backlog:300,demoted,films:[801,802]});
 const fetchImpl=provider();
 const result=await run(w,fetchImpl,{budget:STEP});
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
 for(let step=0;step<3&&!one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE person_id='person:tmdb_actor/950' AND source='ai'");step++)await run(w,silent,{budget:STEP,personAi:runner});
 assert.equal(one(w,"SELECT COUNT(*) n FROM person_localization_source WHERE person_id='person:tmdb_actor/950' AND source='ai'"),1);
 assert.equal(asked[0],'person:tmdb_actor/950');
}

// 4. The admission share is work-conserving: with nothing else to do the inbox is drained past it
{
 const w=await starved({backlog:150});
 const result=await run(w,provider(),{budget:{...D.BUDGET,statements:20000,handoverAt:15000,personSignalShare:0.001}});
 assert.equal(one(w,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'"),0,JSON.stringify(result.counts));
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
 const events=logged.map(line=>JSON.parse(line)).filter(item=>item.event==='catalog_enrichment_person_lane_failed');
 assert.ok(events.length>=1);assert.deepEqual(Object.keys(events[0]).sort(),['class','code','event','name','stage']);
 assert.equal(logged.some(line=>/person_enrichment_state|SELECT|no such table/i.test(line)),false);
}
// 7. Watchlist first-core precedes the floor even when it appears mid-run, with demoted work already queued (AIR-815)
{
 const w=await starved({demoted:[960,961,962],films:[128,129]});
 exec(w,'UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1');
 const impl=provider();
 const fetchImpl=async url=>/movie\/128/.test(String(url))?(impl.calls.push(String(url)),{...res({}),status:503,ok:false}):impl(url);
 const handoff=async()=>impl.persons().length?{ok:true,present:true,films:[{filmId:'film:tmdb:128',dueAt:T}],complete:true,unresolved:0}:{ok:true,present:false};
 const warn=console.warn;console.warn=()=>{};
 try{await run(w,fetchImpl,{budget:STEP,handoff});}finally{console.warn=warn;}
 const order=impl.calls.map(url=>/\/3\/person\//.test(url)?'person':/movie\/128/.test(url)?'film':null).filter(Boolean);
 assert.deepEqual(order.slice(0,2),['person','film'],order.join());
 assert.equal(impl.persons().length,1,'no floor unit while the Watchlist Film is owed: '+order.join());
}
// 8. Floor units are charged to no class share
{
 const w=await starved({history:20});
 const result=await run(w,provider(),{budget:{...D.BUDGET,statements:20000,handoverAt:15000}});
 assert.ok(result.counts.personUnits>D.BUDGET.personFloor);
 // no Film ran, so the floor stayed at its one unit ahead of the first Film
 assert.equal(result.counts.committedLive+result.counts.committedBackground,result.counts.personUnits-1);
}
// 9. Floor units do not count against the ordinary one-in-four Person share: after one Film the next pick in the same class is still a Person
{
 const w=await starved({films:[810,811]});
 for(let i=0;i<12;i++)await addPerson(w,{id:'person:tmdb_actor/'+(300+i),roleId:'tmdb_actor/'+(300+i),tmdb:String(300+i)});
 const result=await run(w,provider(),{budget:{...D.BUDGET,statements:20000,handoverAt:15000},maxFilms:2});
 assert.equal(result.counts.films,2,JSON.stringify(result.counts));
 assert.ok(result.counts.units>0&&result.counts.units<D.BUDGET.personFloor*3,'the fixture discriminates: '+result.counts.units);
 assert.ok(result.counts.committedLive>result.counts.units,'an ordinary live-class Person unit ran between the Films: '+JSON.stringify(result.counts));
}
// 10. Ahead of the first Film the floor is one unit (two attempts when units make no progress), and the Film is then worked
{
 const w=await starved({history:30});
 exec(w,"UPDATE person_enrichment_state SET due_since='2026-11-01T00:00:00.000Z' WHERE part='name' AND source='tmdb';UPDATE enrichment_signal SET state='pending',version=version+1,cause_ref='x' WHERE kind='person_admitted' AND subject<>'"+PID+"'");
 addFilms(w,[820]);
 const fetchImpl=provider();
 await run(w,fetchImpl,{budget:{...STEP,personSignalShare:0},maxFilms:1});
 const film=fetchImpl.calls.findIndex(url=>/movie\/820/.test(url));
 assert.ok(film>=0);
 assert.equal(fetchImpl.calls.slice(0,film).filter(url=>/\/3\/person\//.test(url)).length,2);
}
// 11. No floor unit once the upstream request budget is spent
{
 const w=await starved({history:20});
 const fetchImpl=provider();
 const result=await run(w,fetchImpl,{budget:{...STEP,requestsHandoverAt:2}});
 assert.equal(result.stop,'handover');assert.equal(fetchImpl.calls.length,2);
}
// 12. The floor writes nothing ahead of a publication hold
{
 const w=await starved({history:10,films:[830]});
 const fetchImpl=provider();
 const result=await run(w,fetchImpl,{budget:STEP,shouldYield:async()=>({evidence:'epg_stage'})});
 assert.equal(result.stop,'yield');assert.equal(result.counts.personUnits,0,JSON.stringify(result.counts));assert.equal(fetchImpl.persons().length,0);
}
// 13. A failing demoted read is logged once, is not repeated in the run, and the ordinary Person picks go on
{
 const w=await starved({history:10});
 let reads=0;
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(text===PStore.DEMOTED_IDS_SQL){reads++;throw new Error('D1_ERROR: overloaded secret');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const logged=[],warn=console.warn;console.warn=line=>logged.push(String(line));
 let result;try{result=await run({...w,env},provider(),{budget:STEP});}finally{console.warn=warn;}
 assert.equal(reads,1);assert.ok(result.counts.personUnits>D.BUDGET.personFloor-1,JSON.stringify(result.counts));
 assert.ok(logged.some(line=>/"stage":"demoted"/.test(line)&&/d1_overloaded/.test(line)));
 assert.equal(logged.some(line=>/secret/.test(line)),false);
}
// 14. The failed demoted read is not one of the three errors that stop the lane: two unit errors after it leave the lane running
{
 const w=await starved({history:10});
 let failures=2;
 const real=w.env.DB;
 const env={DB:new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(text===PStore.DEMOTED_IDS_SQL)throw new Error('D1_ERROR: overloaded');if(failures&&text.startsWith('UPDATE person_enrichment_state SET status=?')){failures--;throw new Error('D1_ERROR: unit');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}})};
 const warn=console.warn;console.warn=()=>{};
 let result;try{result=await run({...w,env},provider(),{budget:STEP});}finally{console.warn=warn;}
 assert.equal(result.counts.personErrors,3,JSON.stringify(result.counts));assert.ok(result.counts.personUnits>=D.BUDGET.personFloor,JSON.stringify(result.counts));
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
 let down=true,handed={};
 const fetchImpl=async url=>{if(down&&String(url).includes('/3/person/950')){down=false;return {...res({}),status:500,ok:false};}return nameless(url);};
 // as in the Workflow, whatever a step hands over besides its report goes into the next one
 const step=async()=>{const {counts,stop,wakeAt,...rest}=await run(w,fetchImpl,{...handed,budget:STEP,personAi:runner,clock:now});handed=rest;};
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
 for(let step=0;step<3&&!asks();step++)await run(w,nameless,{budget:STEP,personAi:runner,clock:now});
 assert.equal(asks(),1);open=false;
 const retry=rows(w.file,`SELECT status,retry_at FROM person_enrichment_state WHERE person_id='${P950}' AND source='ai'`)[0];
 assert.equal(retry.status,'due');assert.ok(retry.retry_at);
 await run(w,nameless,{budget:STEP,personAi:runner,clock:now});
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
 await run({...w,env},nameless,{budget:STEP,clock:now});
 assert.deepEqual(flags,[0]);
 const mark=runner.asked.length;
 await run(w,nameless,{budget:STEP,personAi:runner,clock:now});
 assert.deepEqual(runner.asked[mark],[P950],'the retry is the first AI call of the step');
 assert.equal(named(w),1);
}
// 17. A throwing AI runner with due demoted retries costs two calls a step and does not stop the lookups
{
 const demoted=[950,951,952],ids=demoted.map(n=>'person:tmdb_actor/'+n);
 const w=await starved({history:150,demoted});
 const now=manual(),open=model(id=>ids.includes(id));
 const due=()=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE source='ai' AND status='due' AND person_id IN ('${ids.join("','")}')`);
 for(let step=0;step<4&&due()<3;step++)await run(w,nameless,{budget:STEP,personAi:open,clock:now});
 assert.equal(due(),3);
 now.add(10*60e3);
 let calls=0;
 const broken=async()=>{calls++;throw new Error('AI down');};
 const warn=console.warn;console.warn=()=>{};
 try{for(let step=0;step<3;step++){
  calls=0;
  const result=await run(w,nameless,{budget:STEP,personAi:broken,clock:now});
  assert.equal(calls,2,'a full outage costs two calls a step');
  assert.equal(result.counts.personErrors,2,JSON.stringify(result.counts));
  assert.ok(result.counts.personUnits>=D.BUDGET.personFloor,'lookups keep running: '+JSON.stringify(result.counts));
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
 for(let step=0;step<6&&count(`source='ai' AND person_id IN (${list})`)<3;step++)await run(w,nameless,{budget:STEP,personAi:mute,clock:now});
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
 let result;try{result=await run({...w,env},nameless,{budget:{...D.BUDGET,statements:20000,handoverAt:15000},personAi:broken,clock:now});}finally{console.warn=warn;}
 assert.equal(calls,2,JSON.stringify(result.counts));
 assert.equal(result.counts.personErrors,4,JSON.stringify(result.counts));
 assert.ok(result.counts.personUnits>0,'the lane went on: '+JSON.stringify(result.counts));
}
// 19. One row whose input always throws does not disable AI for the others: due retries and never-attempted demoted Persons are still named
{
 const w=await starved({history:150,demoted:[950,951,952]});
 const now=manual(),mute=model(()=>true);
 const count=where=>one(w,`SELECT COUNT(*) n FROM person_enrichment_state WHERE source='ai' AND ${where}`);
 for(let step=0;step<6&&count("person_id IN ('person:tmdb_actor/950','person:tmdb_actor/951','person:tmdb_actor/952')")<3;step++)await run(w,nameless,{budget:STEP,personAi:mute,clock:now});
 assert.equal(count("status='due' AND person_id='"+P950+"'"),1);
 // 952 loses its AI row: a demoted Person the model has not been asked about, while the bad retry stays due
 exec(w,"DELETE FROM person_enrichment_state WHERE source='ai' AND person_id<>'"+P950+"' AND person_id<>'person:tmdb_actor/951'");
 now.add(10*60e3);
 let calls=0;
 const answer=model(),runner=async(name,body)=>{if(body.messages[1].content.includes(P950)){calls++;throw new Error('bad input');}return answer(name,body);};
 const warn=console.warn;console.warn=()=>{};
 try{for(let step=0;step<3;step++){
  calls=0;
  const result=await run(w,nameless,{budget:STEP,personAi:runner,clock:now});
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
 exec(w,`UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE subject='person:tmdb_actor/990';UPDATE projection_run SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z' WHERE projection='catalog_enrichment';`);
 await PStore.consumeSignal(w.env,{signal:{kind:'person_admitted',subject:'person:tmdb_actor/990',source:'',part:'',version:1,cause:'bootstrap'},generation:Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g),leaseId:lease,now:clock(),cohort:'history'});
 exec(w,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='catalog_enrichment'");
 exec(w,[...Array(300)].map((_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${6000+i}','tmdb_actor/${6000+i}',1,'${T}');`).join('')+"UPDATE enrichment_signal SET cause_ref='bootstrap',armed_at='2026-12-01T00:00:00.000Z' WHERE state='pending';");
 await addPerson(w,{id:'person:tmdb_actor/991',roleId:'tmdb_actor/991',tmdb:'991',credits:credit(1)});
 exec(w,"UPDATE enrichment_signal SET cause_ref='bootstrap',armed_at='2026-12-02T00:00:00.000Z' WHERE subject='person:tmdb_actor/991'");
 exec(w,`INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:850','${T}')`);
 const fetchImpl=provider();
 for(let step=0;step<3;step++)await run(w,fetchImpl,{budget:STEP});
 for(const n of [990,991])assert.equal(one(w,`SELECT COUNT(*) n FROM person_localization_source WHERE person_id='person:tmdb_actor/${n}' AND source='tmdb'`),1,'named within three steps: '+n+' looked up '+fetchImpl.persons().join(','));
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
  exec(w,`UPDATE projection_run SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z' WHERE projection='catalog_enrichment'`);
  return Lane.consumeDemoted(w.env,{ids,generation,leaseId:lease,now:clock(),canStart:()=>true,limit:1000});}});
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
  const explained=sqlite(w.file,'EXPLAIN QUERY PLAN '+sql.replaceAll('?',"'1'")+';');assert.equal(explained.status,0,explained.stderr);const plan=String(explained.stdout);
  assert.ok(!/SCAN (person_enrichment_state|film_person_credit_record|enrichment_signal|published_epg_member|person_record|c|w|g|k|m)\b/.test(plan),plan);
 }
}
if(!APPLIED){
 const second=spawnSync(process.execPath,[fileURLToPath(import.meta.url)],{env:{...process.env,PERSON_SEARCH_0092:'1'},stdio:'inherit'});
 assert.equal(second.status,0,'the same guarantees with 0092 applied');
}
console.log('person enrichment starvation ok'+(APPLIED?' (0092 applied)':''));
