// AIR-605: the Catalog Enrichment stream of the Monitor (ADR 0211 decision 5 as amended by ADR 0219): the bounded read-only D1 fact reader (src/catalog-enrichment-store.js `readMonitorFacts`) and the pure judgement
// (src/domain/monitor-policy.js `evaluateCatalogEnrichment`, included by `evaluateAll`). Covered: a dormant or absent producer is neutral and a pause is `delayed`; parked and handover runs are healthy while a run whose record
// AND lease are stale is abandoned; due work that is not progressing; transport streaks, owner-required items and deferred repair as facts only (ADR 0211 Addendum 1); the reader writes nothing.
import assert from 'node:assert/strict';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as P from '../src/domain/monitor-policy.js';
import {dailyDue} from '../src/domain/orchestration-policy.js';
import {readMonitorFacts,totalStopSql,justifiedFilms} from '../src/catalog-enrichment-store.js';
import {drain} from '../src/catalog-enrichment-drain.js';

const MIN=60000,HOUR=3600000;
const NOW=Date.parse('2026-11-26T12:00:00.000Z');
const ago=ms=>new Date(NOW-ms).toISOString();
const sql=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const keys=result=>result.issues.map(item=>item.key).sort();

// ---- the pure judgement ----
const base=(over={})=>({configured:true,control:{state:'active',generation:3},enabledScopes:1,lastTick:{state:'finished',startedAt:ago(5*MIN),finishedAt:ago(4*MIN)},progressAt:ago(5*MIN),run:{phase:'retired',at:ago(4*MIN),wakeAt:null,instance:'ce-00000004'},leaseUntil:null,due:{films:0,oldestDueSince:null},transport:{},attention:[],repair:[],...over});
{
 assert.deepEqual([P.evaluateCatalogEnrichment({configured:false,reason:'schema_missing'},NOW).state,keys(P.evaluateCatalogEnrichment({configured:false},NOW))],['waiting',[]],'no schema: neutral');
 assert.deepEqual([P.evaluateCatalogEnrichment({configured:false,reason:'no_control'},NOW).facts.status],['not_configured']);
 assert.deepEqual([P.evaluateCatalogEnrichment(base({control:{state:'inactive'}}),NOW).state,P.evaluateCatalogEnrichment(base({control:{state:'inactive'}}),NOW).facts.status],['waiting','not_active'],'a dormant producer never alerts');
 const paused=P.evaluateCatalogEnrichment(base({control:{state:'paused'},due:{films:9,oldestDueSince:ago(9*HOUR)},run:{phase:'running',at:ago(9*HOUR)}}),NOW);
 assert.deepEqual([paused.state,keys(paused)],['delayed',[]],'a pause is the owner\'s choice: delayed, never an alert, whatever is due');
 assert.equal(P.evaluateCatalogEnrichment(null,NOW).issues[0].key,'catalog_enrichment_unreadable');
 assert.equal(P.evaluateCatalogEnrichment({error:true},NOW).state,'degraded');
 assert.equal(P.evaluateCatalogEnrichment({readable:false},NOW).state,'degraded');
 // healthy idle, parked and handover
 assert.deepEqual([P.evaluateCatalogEnrichment(base(),NOW).state,keys(P.evaluateCatalogEnrichment(base(),NOW))],['healthy',[]]);
 const parked=P.evaluateCatalogEnrichment(base({run:{phase:'parked',at:ago(HOUR),wakeAt:new Date(NOW+HOUR).toISOString(),instance:'ce-00000005'},due:{films:2,oldestDueSince:ago(30*MIN)}}),NOW);
 assert.deepEqual([parked.state,keys(parked),parked.facts.status],['waiting',[],'parked'],'a parked run waiting for its due time is healthy (no issue, work is not yet overdue)');
 const handover=P.evaluateCatalogEnrichment(base({run:{phase:'running',at:ago(MIN),wakeAt:null,instance:'ce-00000006'},leaseUntil:new Date(NOW+4*MIN).toISOString(),lastTick:{state:'started',startedAt:ago(2*MIN),finishedAt:null}}),NOW);
 assert.deepEqual(keys(handover),[],'a fresh run, and one backed by a live lease, is healthy');
 const longStep=P.evaluateCatalogEnrichment(base({run:{phase:'running',at:ago(40*MIN),wakeAt:null,instance:'ce-00000007'},leaseUntil:new Date(NOW+MIN).toISOString(),lastTick:{state:'started',startedAt:ago(40*MIN),finishedAt:null}}),NOW);
 assert.deepEqual(keys(longStep),[],'a stale record with a LIVE drainer lease is a healthy long step, not an abandoned run');
 // an abandoned run: stale record and no live lease
 const stale=P.evaluateCatalogEnrichment(base({run:{phase:'running',at:ago(25*MIN),wakeAt:null,instance:'ce-00000008'}}),NOW);
 assert.deepEqual(keys(stale),['catalog_enrichment_run_abandoned']);assert.equal(stale.state,'degraded');
 assert.match(stale.issues[0].message,/ce-00000008/);
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({lastTick:{state:'started',startedAt:ago(30*MIN),finishedAt:null}}),NOW)),['catalog_enrichment_run_abandoned'],'an interrupted tick: started, no lease, past the margin');
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({run:{phase:'parked',at:ago(3*HOUR),wakeAt:ago(HOUR),instance:'ce-00000009'}}),NOW)),['catalog_enrichment_run_abandoned'],'a parked run that missed its wake by more than the margin');
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({run:{phase:'parked',at:ago(3*HOUR),wakeAt:ago(2*MIN),instance:'ce-0000000a'}}),NOW)),[],'a wake that is only just due is not abandonment');
 // due work not progressing
 const stuck=P.evaluateCatalogEnrichment(base({due:{films:4,oldestDueSince:ago(5*HOUR)},progressAt:ago(5*HOUR)}),NOW);
 assert.deepEqual(keys(stuck),['catalog_enrichment_no_progress']);assert.equal(stuck.issues[0].metrics.due,4);
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({due:{films:4,oldestDueSince:ago(5*HOUR)},progressAt:ago(10*MIN)}),NOW)),[],'recent progress: draining is working');
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({due:{films:4,oldestDueSince:ago(30*MIN)},progressAt:null}),NOW)),[],'young work is not overdue');
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({due:{films:0,oldestDueSince:null},progressAt:ago(9*HOUR)}),NOW)),[],'nothing due: an idle producer is healthy');
 // AIR-811: work without a Film state is owed work too, and an unknown capability is reported, never healthy
 const sigOnly=P.evaluateCatalogEnrichment(base({due:{films:0,oldestDueSince:null},work:{signals:2,moot:0,catchup:false,oldestAt:ago(5*HOUR)},progressAt:ago(5*HOUR)}),NOW);
 assert.deepEqual(keys(sigOnly),['catalog_enrichment_no_progress'],'runnable signals with no Film state and no progress are not healthy');
 const catchupOnly=P.evaluateCatalogEnrichment(base({due:{films:0,oldestDueSince:null},work:{signals:0,moot:0,catchup:true,oldestAt:ago(5*HOUR)},progressAt:null}),NOW);
 assert.deepEqual(keys(catchupOnly),['catalog_enrichment_no_progress'],'a due catch-up page with no Film state is owed work');
 const mootOnly=P.evaluateCatalogEnrichment(base({due:{films:0,oldestDueSince:null},work:{signals:0,moot:3,catchup:false,oldestAt:null},run:{phase:'parked',at:ago(5*HOUR),wakeAt:new Date(NOW+HOUR).toISOString(),instance:'ce-0000000b'},progressAt:null}),NOW);
 assert.deepEqual(keys(mootOnly),['catalog_enrichment_no_progress'],'merged-away rows are aged by the run record');
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({due:{films:0,oldestDueSince:null},work:{signals:2,moot:0,catchup:false,oldestAt:ago(5*HOUR)},progressAt:ago(10*MIN)}),NOW)),[],'recent progress keeps signal work healthy');
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({control:{state:'paused'},work:{signals:9,moot:0,catchup:true,oldestAt:ago(9*HOUR)}}),NOW)),[],'a pause never claims false work');
 for(const schema of ['malformed','unavailable']){
  const unknown=P.evaluateCatalogEnrichment(base({universal:{schema,enabled:false}}),NOW);
  assert.deepEqual([unknown.state,keys(unknown)],['degraded',['catalog_enrichment_capability_unknown']],schema+' capability is reported');
 }
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({universal:{schema:'absent',enabled:false}}),NOW)),[],'a proven absent schema is the old behaviour and is healthy');
 // ADR 0211 Addendum 1: particular items never raise an issue while the drain goes on; the numbers stay facts of the stream
 const transport={tmdb:{since:ago(26*HOUR),films:3},wikidata:{since:ago(90*HOUR),films:156}};
 const attention=[{status:'identity_disagreement',source:'*',count:2},{status:'needs_attention',source:'tmdb',count:3}],repair=[{source:'tmdb',count:5,oldestAt:ago(30*HOUR)}];
 for(const [label,over] of [['transport streak',{transport}],['owner items',{attention}],['deferred repair',{repair}]]){
  const judged=P.evaluateCatalogEnrichment(base({due:{films:3,oldestDueSince:ago(40*MIN)},progressAt:ago(5*MIN),...over}),NOW);
  assert.deepEqual([keys(judged),judged.state,judged.facts.status],[[],'waiting','current'],label+' raises nothing');
 }
 const facts=P.evaluateCatalogEnrichment(base({attention,repair,transport}),NOW);
 assert.deepEqual([facts.state,keys(facts),facts.facts.owner,facts.facts.repair,facts.facts.transport],['healthy',[],5,repair,transport],'the numbers stay visible');
 // a stopped process still alerts with the same items present
 assert.deepEqual(keys(P.evaluateCatalogEnrichment(base({attention,repair,transport,due:{films:4,oldestDueSince:ago(5*HOUR)},progressAt:ago(5*HOUR)}),NOW)),['catalog_enrichment_no_progress']);
 // entries left open under the retired keys: no reminder, no recovery, retired so queued messages drop too; a real stop entry still recovers once
 const retired=['catalog_enrichment_attention','catalog_enrichment_repair_deferred','catalog_enrichment_transport_wikidata'];
 const entry={severity:'degraded',critical:false,firstSeenAt:ago(72*HOUR),seen:9,lastSentAt:ago(7*HOUR),sendCount:3,sendsToday:0,stream:'catalog_enrichment'};
 const open={issues:Object.fromEntries([...retired,'catalog_enrichment_no_progress'].map(key=>[key,{...entry}]))};
 const judged=P.evaluateAll({epg:null,discovery:null,ratings:null,predictions:null,catalogEnrichment:base({attention,repair,transport})},{alertsOpen:open.issues},NOW,{dailyDue});
 for(const key of retired)assert.ok(judged.retiredKeys.includes(key),key);
 const plan=P.planAlerts(judged.issues.filter(item=>item.stream==='catalog_enrichment'),open,NOW,{retiredKeys:judged.retiredKeys});
 assert.deepEqual(plan.sends.map(item=>[item.kind,item.key]),[['recovery','catalog_enrichment_no_progress']]);
 assert.deepEqual(Object.keys(plan.state.issues),[]);
 // the stream joins evaluateAll only when its facts are supplied, and an alert is planned and confirmed like any other issue
 const all=facts=>P.evaluateAll({epg:null,discovery:null,ratings:null,predictions:null,...facts},null,NOW,{dailyDue});
 void all;
 const streams=P.evaluateAll({epg:{authority:'d1',publishedRunId:'r',publishedAt:ago(HOUR),runError:false,resourceLimit:false,stage:'complete'},discovery:{error:true},ratings:{error:true},predictions:{error:true},catalogEnrichment:stuck.facts&&base({due:{films:4,oldestDueSince:ago(5*HOUR)},progressAt:ago(5*HOUR)})},null,NOW,{dailyDue});
 assert.ok(streams.streams.some(stream=>stream.stream==='catalog_enrichment'&&stream.state==='degraded'));
 const without=P.evaluateAll({epg:{authority:'d1',publishedRunId:'r',publishedAt:ago(HOUR),runError:false,resourceLimit:false,stage:'complete'},discovery:{error:true},ratings:{error:true},predictions:{error:true}},null,NOW,{dailyDue});
 assert.ok(!without.streams.some(stream=>stream.stream==='catalog_enrichment'),'absent facts add no stream');
 const issues=[P.evaluateCatalogEnrichment(base({due:{films:4,oldestDueSince:ago(5*HOUR)},progressAt:ago(5*HOUR)}),NOW).issues[0]];
 const first=P.planAlerts(issues,null,NOW);
 assert.equal(first.sends.length,0,'an ordinary issue is confirmed on the second snapshot');
 const second=P.planAlerts(issues,first.state,NOW+HOUR);
 assert.deepEqual(second.sends.map(item=>[item.kind,item.key,item.stream]),[['alert','catalog_enrichment_no_progress','catalog_enrichment']]);
 const again=P.planAlerts(issues,second.state,NOW+2*HOUR);
 assert.equal(again.sends.length,0,'stable dedup: no second message inside the reminder interval');
 const recovered=P.planAlerts([],again.state,NOW+3*HOUR);
 assert.deepEqual(recovered.sends.map(item=>item.kind),['recovery'],'recovery is sent once');
}

// ---- the reader: bounded, read-only, neutral when absent ----
{
 const bare={DB:d1Standin(migrated(46))};
 assert.deepEqual(await readMonitorFacts(bare,{now:NOW}),{configured:false,reason:'schema_missing'},'an absent schema is neutral, not an error');
 const file=migrated();
 const env={DB:d1Standin(file)};
 assert.deepEqual(await readMonitorFacts(env,{now:NOW}),{configured:false,reason:'no_control'});
 const T0=ago(HOUR),T=ago(HOUR);
 sql(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:a',2,NULL,'A','${T}'),('film:b',2,NULL,'B','${T}'),('film:c',2,NULL,'C','${T}');
  INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${ago(9*HOUR)}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;
  INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${ago(9*HOUR)}');
  INSERT INTO catalog_enrichment_member VALUES ('film:a','rated','${T}','k1'),('film:b','rated','${T}','k2'),('film:c','rated','${T}','k3');
  INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,pending_since,retry_at,updated_at) VALUES
   ('film:a','core','tmdb',0,'due','${ago(3*HOUR)}','${ago(26*HOUR)}',NULL,'${T}'),
   ('film:b','core','tmdb',0,'deferred_repair','${ago(2*HOUR)}',NULL,'${new Date(NOW+HOUR).toISOString()}','${ago(30*HOUR)}'),
   ('film:c','core','letterboxd',0,'needs_attention','${ago(2*HOUR)}',NULL,NULL,'${T}');
  INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at) VALUES ('film:c','film','*',0,'identity_disagreement','${T}','${T}');
  INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('t1','${ago(3*HOUR)}','${ago(3*HOUR-1000)}','finished','{"units":4}'),('t2','${ago(20*MIN)}',NULL,'started','{}');
  INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{"phase":"running","instance":"ce-00000003","at":"${ago(25*MIN)}","wakeAt":null,"successor":null}');`);
 const before=rows(file,"SELECT (SELECT COUNT(*) FROM catalog_enrichment_state)||'/'||(SELECT COUNT(*) FROM catalog_enrichment_tick)||'/'||(SELECT COUNT(*) FROM projection_run) AS n")[0].n;
 const facts=await readMonitorFacts(env,{now:NOW});
 assert.equal(facts.configured,true);assert.deepEqual(facts.control,{state:'active',generation:facts.control.generation});
 assert.equal(facts.enabledScopes,1);
 assert.deepEqual(facts.due,{films:1,oldestDueSince:ago(3*HOUR)},'only RUNNABLE Films are due: film:b waits for its retry, film:c is blocked by its disagreement');
 assert.deepEqual(facts.transport,{tmdb:{since:ago(26*HOUR),films:1}});
 assert.deepEqual(facts.attention.sort((a,b)=>a.status<b.status?-1:1),[{status:'identity_disagreement',source:'*',count:1},{status:'needs_attention',source:'letterboxd',count:1}]);
 assert.deepEqual(facts.repair,[{source:'tmdb',count:1,oldestAt:ago(30*HOUR)}]);
 assert.equal(facts.progressAt,ago(3*HOUR),'progress is the newest run that committed units');
 assert.deepEqual([facts.lastTick.state,facts.run.phase,facts.leaseUntil],['started','running',null]);
 assert.equal(rows(file,"SELECT (SELECT COUNT(*) FROM catalog_enrichment_state)||'/'||(SELECT COUNT(*) FROM catalog_enrichment_tick)||'/'||(SELECT COUNT(*) FROM projection_run) AS n")[0].n,before,'the reader writes nothing');
 // the whole path: real D1 facts judged by the policy
 const judged=P.evaluateCatalogEnrichment(facts,NOW);
 assert.deepEqual(keys(judged),['catalog_enrichment_no_progress','catalog_enrichment_run_abandoned'],'abandoned run and no progress with work due; transport streak, owner items and stuck repair raise nothing, from D1 alone');
 assert.equal(judged.state,'degraded');
 assert.deepEqual([judged.facts.owner,judged.facts.repair.length,Object.keys(judged.facts.transport)],[2,1,['tmdb']]);
 // a live lease turns the same run into a healthy long step
 sql(file,`INSERT INTO projection_run (projection,lease_id,lease_until) VALUES ('catalog_enrichment','L','${new Date(NOW+4*MIN).toISOString()}')`);
 assert.ok(!keys(P.evaluateCatalogEnrichment(await readMonitorFacts(env,{now:NOW}),NOW)).includes('catalog_enrichment_run_abandoned'));
}
// ---- ADR 0211 Addendum 1: a total stop through the REAL drainer. Every retry lies in the future (nothing is due), and it still alerts ----
{
 const T0=Date.parse('2026-11-26T10:00:00.000Z'),EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',T=new Date(T0).toISOString();
 const world=ids=>{
  const file=migrated();
  sql(file,`UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;
   UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
   INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'${T}');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'${EMPTY}','${EMPTY}','${T}');`
   +ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);`).join('')
   +`DELETE FROM enrichment_signal;INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`
   +ids.map(id=>`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join(''));
  return {file,env:{DB:d1Standin(file)}};
 };
 const res=(status,body='')=>({status,ok:status<300,headers:{get:()=>null},text:async()=>body,body:null});
 const answer=(url,failing)=>{
  url=String(url);const tmdb=url.startsWith('https://api.themoviedb.org/');const id=tmdb?Number(/movie\/(\d+)/.exec(url)[1]):null;
  const status=failing(id);if(status)return res(status);
  return res(200,JSON.stringify(tmdb?{id,release_date:'1999-03-30',runtime:100,overview:'s',poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[],crew:[{id:id*10,name:'D',job:'Director'}]},translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'T',overview:''}}]},images:{posters:[]}}:{results:{bindings:[]}}));
 };
 let runs=0;
 const hour=async(w,h,failing)=>{let k=0;const at=T0+h*HOUR;await drain(w.env,{runId:'mon-'+(runs++),clock:()=>new Date(at+(k++)).toISOString(),tools:{},fetchImpl:async url=>answer(url,failing)});};
 const judge=async(w,h)=>P.evaluateCatalogEnrichment(await readMonitorFacts(w.env,{now:T0+h*HOUR+10*MIN}),T0+h*HOUR+10*MIN);
 const films=n=>Array.from({length:n},(_,i)=>100+i);
 for(const status of [503,401]){
  const w=world(films(12));
  for(let h=0;h<=72;h++){
   await hour(w,h,()=>status);
   if(h===2)assert.deepEqual(keys(await judge(w,h)),[],status+': not yet a day');
   if([26,48,72].includes(h)){
    const facts=await readMonitorFacts(w.env,{now:T0+h*HOUR+10*MIN}),judged=await judge(w,h);
    assert.deepEqual([facts.due.films,facts.progressAt,facts.totalStop,keys(judged),judged.state],[0,null,{films:12},['catalog_enrichment_no_progress'],'degraded'],status+' at '+h+' h: nothing is due and it still alerts');
    assert.equal(judged.issues[0].message,'Catalog Enrichment committed nothing in the last 24 h and 12 Film(s) have unfinished failed work','no age is claimed for any failure');
   }
  }
  // Person commits are committed work: the newest tick holds only Person units
  const newest="(SELECT tick_id FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 1)";
  sql(w.file,`UPDATE catalog_enrichment_tick SET counts_json=json_set(counts_json,'$.personUnits',500) WHERE tick_id=${newest}`);
  assert.deepEqual(keys(await judge(w,72)),[],'Person commits: not a total stop');
  sql(w.file,`UPDATE catalog_enrichment_tick SET counts_json=json_set(counts_json,'$.personUnits',0) WHERE tick_id=${newest}`);
  // a pause is silent, and a resume restarts the day
  sql(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
  assert.deepEqual(keys(await judge(w,72)),[],'paused is silent');
  sql(w.file,`UPDATE catalog_enrichment_control SET state='active',generation=generation+1,revision=revision+1,updated_at='${new Date(T0+100*HOUR).toISOString()}'`);
  assert.deepEqual(keys(await judge(w,101)),[],'resumed after a long pause, before any commit: silent');
  assert.deepEqual(keys(await judge(w,104)),['catalog_enrichment_no_progress'],'due work still uncommitted past the producer window after the resume');
  assert.deepEqual(keys(await judge(w,125)),['catalog_enrichment_no_progress'],'a day after the resume with still nothing committed');
  assert.equal((await readMonitorFacts(w.env,{now:T0+125*HOUR+10*MIN})).totalStop.films,12);
 }
 // the Films bound: one stubborn item (or nine) on an idle catalogue is silent, ten are a stop
 for(const [n,expected] of [[1,[]],[9,[]],[10,['catalog_enrichment_no_progress']]]){
  const w=world(films(n));
  for(let h=0;h<=30;h++)await hour(w,h,()=>503);
  assert.deepEqual(keys(await judge(w,30)),expected,n+' failing Film(s)');
 }
 // the failed-work SELECT reads the two partial indexes, never the whole state table
 for(const universal of [false,true]){
  const plan=sqliteSync([migrated()],{input:'EXPLAIN QUERY PLAN '+totalStopSql(' AND '+justifiedFilms(universal))+';',encoding:'utf8'}).stdout;
  assert.match(plan,/(SCAN|SEARCH) s USING (COVERING )?INDEX catalog_enrichment_state_runnable/,plan);
  assert.match(plan,/(SCAN|SEARCH) s USING (COVERING )?INDEX catalog_enrichment_state_anchor/,plan);
 }
}
console.log('catalog enrichment monitor: ok');
