// AIR-605: the Workflow shell of the Catalog Enrichment drainer (src/catalog-enrichment-workflow.js; ADR 0219 decisions 2 and 6) on the real migrated schema with a mock Workflow binding and a mock step. Covered: dormancy,
// the kick (running, parked, retired, a send that throws), the liveness of a `running` record, the reconcile, the instance body (idle, handover with a successor, a parked wait with its due time, a park cancelled by work that
// arrives after the intent is durable, pause) and the single-owner record.
import {SIGNAL_PENDING_INDEX} from './support/enrichment-signal-index.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as W from '../src/catalog-enrichment-workflow.js';
import * as S from '../src/catalog-enrichment-store.js';
import {BUDGET,registerOccurrenceReader} from '../src/catalog-enrichment-drain.js';
import {CODE_VERSION} from '../src/catalog-enrichment-producer.js';
import * as E from '../src/catalog-enrichment-episode-d1.js';
import {EPISODE_SQL} from './catalog-enrichment-episode-lib.mjs';
import {SWITCH_SQL} from './event-authority-lib.mjs';
import {migratedCopy} from './schema-template.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-wf-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
const templateV67=path.join(root,'template-v67.sqlite');
// Ordinary cases run on the full current chain. Only the staged (unnumbered) episode file is authored against a complete v67 and guards on it, so the episode cases use the explicit v67 base below (AIR-862 put 0068 into the chain).
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
migratedCopy(templateV67,67);
sqlite(templateV67,SIGNAL_PENDING_INDEX);
sqlite(templateV67,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-26T10:11:00.000Z'; // after the census window (minutes 08-11)
let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let n=0;
function world({films=0,active=true,from=template,universal=false}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(from,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 if(active)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`).status,0);
 if(universal)assert.equal(sqlite(file,'UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1').status,0);
 const w={file,created:[],hints:[],events:[],sendFails:false};
 w.addFilms=(ids)=>assert.equal(sqlite(file,ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join('')).status,0);
 w.addFilms(Array.from({length:films},(_,i)=>100+i));
 w.bucket={objects:new Map(),async put(key,body,options){if(options?.onlyIf?.etagDoesNotMatch==='*'&&this.objects.has(key))throw new Error('precondition failed (412)');this.objects.set(key,body);}};
 w.env={DB:d1Standin(file),BUCKET:w.bucket,CATALOG_ENRICHMENT_WORKFLOW:{
  create:async ({id,params,locationHint})=>{if(w.created.includes(id))throw new Error('instance already exists');w.created.push(id);w.hints.push(locationHint);},
  get:async id=>({sendEvent:async event=>{if(w.sendFails)throw new Error('instance not running');w.events.push({id,event});}}),
 }};
 return w;
}
const res=(status,body='')=>({status,ok:status>=200&&status<300,headers:{get:()=>null},text:async()=>body,body:null});
const movie=id=>({id,release_date:'1999-03-30',runtime:100,overview:'s'+id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:id*10,name:'A',order:0}],crew:[]},translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Т',overview:''}}]},images:{posters:[]}});
const upstream=({tmdb='ok'}={})=>{const calls=[];const impl=async url=>{url=String(url);calls.push(url);if(url.startsWith('https://api.themoviedb.org/'))return tmdb==='transport'?res(503):res(200,JSON.stringify(movie(Number(/movie\/(\d+)/.exec(url)[1]))));if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));throw new Error('unexpected '+url);};impl.calls=calls;return impl;};
const record=file=>JSON.parse(rows(file,"SELECT summary_json AS j FROM projection_run WHERE projection='catalog_enrichment_run'")[0]?.j||'null');
const metaCount=file=>rows(file,'SELECT COUNT(*) AS n FROM film_metadata')[0].n;
const mockStep=(over={})=>{const log=[];return {log,do:async(name,fn)=>{log.push(['do',name]);const out=await fn();if(over.after)await over.after(name,out);return out;},waitForEvent:async(name,options)=>{log.push(['wait',name,options]);if(over.wait)return over.wait(name,options);throw new Error('timeout');},sleep:async(name,ms)=>{log.push(['sleep',name,ms]);}};};
const deps=(fetchImpl,extra={})=>({tools:{},fetchImpl,clock,...extra});

// ---- dormant: nothing is created, sent or asked while the control is not active ----
{
 const w=world({active:false});
 assert.deepEqual(await W.kick(w.env,{clock}),{kicked:false,reason:'not_active'});
 assert.deepEqual(await W.reconcile(w.env,{clock}),{reconciled:false,reason:'not_active'});
 assert.equal(w.created.length,0);assert.equal(record(w.file),null,'no run record is written');
 const up=upstream();
 assert.deepEqual(await W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(up)),{stop:'not_active',rounds:0});
 assert.equal(up.calls.length,0);
 assert.equal((await W.run(w.env,{instance:'../x'},null,deps(up))).stop,'invalid_instance','an instance id has a strict shape');
}

// AIR-1157 (ADR 0303): only the pause read fails; the instance must go on as running.
const brokenPause=DB=>({prepare:sql=>{if(sql.includes('background_pause'))throw new Error('D1_ERROR: overloaded');return DB.prepare(sql);},batch:statements=>DB.batch(statements),exec:sql=>DB.exec(sql)});
{
 const w=world({films:1});
 const out=await W.run({...w.env,DB:brokenPause(w.env.DB)},{instance:'ce-00000001'},mockStep(),deps(upstream(),{budget:{...BUDGET,handoverAt:1}}));
 assert.equal(out.stop,'handover','a failed pause read neither pauses nor retires a running instance');
}

// ---- placement: every instance is created next to D1 (AIR-816: an instance placed far from the WEUR primary drains 5-6x slower) ----
{
 const w=world({films:1});
 await W.kick(w.env,{clock});
 assert.deepEqual(w.hints,['weur'],'kick / reconcile creation');
 const h=world({films:3});
 const out=await W.run(h.env,{instance:'ce-00000001'},mockStep(),deps(upstream(),{budget:{...BUDGET,handoverAt:1}}));
 assert.equal(out.stop,'handover');
 assert.deepEqual(h.hints,['weur'],'handover successor');
 const f=world();
 assert.equal(sqlite(f.file,`INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','${JSON.stringify({phase:'running',instance:'ce-00000001',seq:1,wakeAt:null,successor:null,at:T})}')`).status,0);
 f.env.CATALOG_ENRICHMENT_WORKFLOW.get=async()=>({status:async()=>({status:'errored'})});
 assert.equal((await W.reconcileFast(f.env,{clock:()=>Date.parse(T)+3600000})).result,'recovered');
 assert.deepEqual(f.hints,['weur'],'fast recovery');
}

// ---- kick: running, parked, retired, a send that throws, a crashed owner ----
{
 const w=world();
 const first=await W.kick(w.env,{clock});
 assert.deepEqual([first.kicked,first.mode,first.instance],[true,'created','ce-00000001']);
 assert.deepEqual(w.created,['ce-00000001']);
 assert.equal(record(w.file).phase,'running');
 // a live owner (the record just moved) needs no event and no second instance
 const again=await W.kick(w.env,{clock});
 assert.deepEqual([again.kicked,again.mode],[true,'running']);assert.equal(w.created.length,1);
 // a crashed owner: the record is stale and no lease is live, so the next kick creates the next instance
 sqlite(w.file,`UPDATE projection_run SET summary_json=json_set(summary_json,'$.at','2026-11-26T08:00:00.000Z') WHERE projection='catalog_enrichment_run'`);
 const revived=await W.kick(w.env,{clock:()=> '2026-11-26T12:00:00.000Z'});
 assert.deepEqual([revived.mode,revived.instance],['created','ce-00000002'],'a crashed instance never strands the work');
 // parked: the instance gets a kick event
 sqlite(w.file,`UPDATE projection_run SET summary_json=json_set(summary_json,'$.phase','parked') WHERE projection='catalog_enrichment_run'`);
 const parked=await W.kick(w.env,{clock});
 assert.deepEqual([parked.mode,parked.instance],['event','ce-00000002']);assert.equal(w.events.length,1);assert.equal(w.events[0].event.type,'kick');
 // a send that throws means no live owner: a new instance is created
 w.sendFails=true;
 const dead=await W.kick(w.env,{clock});
 assert.deepEqual([dead.mode,dead.instance],['created','ce-00000003']);
 // a handover in progress targets the successor
 sqlite(w.file,`UPDATE projection_run SET summary_json=json_set(summary_json,'$.phase','running','$.successor','ce-00000004') WHERE projection='catalog_enrichment_run'`);
 w.sendFails=false;
 const handed=await W.kick(w.env,{clock});
 assert.deepEqual([handed.mode,handed.instance],['event','ce-00000004'],'a kick during a handover reaches the successor');
 // no workflow binding: a typed refusal, the record is released
 const bare=world();delete bare.env.CATALOG_ENRICHMENT_WORKFLOW;
 const none=await W.kick(bare.env,{clock});
 assert.deepEqual([none.kicked,none.reason],[false,'workflow_unavailable']);assert.equal(record(bare.file).phase,'retired');
}

// ---- reconcile: the safety net, idle when nothing is runnable ----
{
 const w=world();
 assert.deepEqual(await W.reconcile(w.env,{clock}),{reconciled:true,created:false,reason:'nothing_runnable'});assert.equal(w.created.length,0,'an idle catalog creates nothing');
 w.addFilms([100]);
 const out=await W.reconcile(w.env,{clock});
 assert.deepEqual([out.reconciled,out.mode],[true,'created']);assert.equal(w.created.length,1,'a lost kick is recovered');
 assert.equal(W.CRON,'11-59/15 * * * *');
 const wrangler=fs.readFileSync('wrangler.jsonc','utf8');
 assert.equal(wrangler.split(W.CRON).length-1,1,'the reconcile cron (AIR-607) is declared exactly once, beside the four existing triggers, which stay');
}

// ---- AIR-927: the run records per-source counts in its tick DIAGNOSTICS and publishes no per-tick Event; the reconcile delivers nothing for a tick a crashed instance left ----
{
 const e=world({films:2});
 await W.run(e.env,{instance:'ce-00000001'},mockStep(),deps(upstream()));
 assert.equal(e.bucket.objects.size,0,'no per-tick Event object reaches the Events Log');
 const ticks=rows(e.file,"SELECT counts_json,delivered_at FROM catalog_enrichment_tick WHERE state IN ('finished','stopped')");
 assert.ok(ticks.length>=1,'the terminal tick of the run is recorded as diagnostics');
 const parsed=ticks.map(row=>JSON.parse(row.counts_json));
 assert.equal(parsed.reduce((sum,counts)=>sum+(counts.films||0),0),2);
 const bySource=parsed.reduce((acc,counts)=>{for(const [source,entry] of Object.entries(counts.bySource||{}))acc[source]=(acc[source]||0)+entry.requests;return acc;},{});
 assert.deepEqual(bySource,{tmdb:2,wikidata:2},'source-specific request counts: one TMDB and one Wikidata request per Film, nothing for an inapplicable source');
 assert.ok(ticks.every(row=>row.delivered_at===null),'a tick is not marked delivered: it owes nothing, and nothing is simulated');
 // a crashed instance leaves a terminal entry: the reconcile (the safety net) publishes nothing for it, now or later
 const c=world({films:0});
 sqlite(c.file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('ce-00000009-0','${T}','${new Date(Date.parse(T)+60000).toISOString()}','stopped','{"films":1,"stop":"lease_lost","bySource":{}}');`);
 await W.reconcile(c.env,{clock:()=> '2026-11-26T14:00:00.000Z'});
 await W.reconcile(c.env,{clock:()=> '2026-11-26T15:00:00.000Z'});
 assert.equal(c.bucket.objects.size,0,'nothing is published for the crashed tick');
 assert.equal(rows(c.file,"SELECT COUNT(*) AS n FROM catalog_enrichment_tick WHERE tick_id='ce-00000009-0' AND delivered_at IS NULL AND delivery_attempts=0")[0].n,1,'the row is untouched');
}

// ---- a yield and an error backoff are deliberate holds: the instance parks (one wait) and the held work is NOT mistaken for runnable work ----
{
 const h=world({films:2});
 let holds=0;
 const stepH=mockStep();
 const until=Date.parse(T)+600000;
 const out=await W.run(h.env,{instance:'ce-00000001'},stepH,deps(upstream(),{shouldYield:async()=>holds++<2?{until}:null}));
 const waits=stepH.log.filter(entry=>entry[0]==='wait');
 assert.ok(waits.length>=2,'each yield parked the instance once instead of looping: '+waits.length);
 assert.equal(waits[0][2].type,'kick');assert.ok(waits[0][2].timeout>=1000,'the wait runs to the holder\'s lease expiry');
 assert.equal(out.stop,'idle');assert.equal(metaCount(h.file),2,'after the hold the work completes');
 assert.equal(holds>=3,true);
}

// ---- a new code version is reachable by the reconcile even when every retry is in the future ----
{
 const w=world();
 sqlite(w.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:900',2,NULL,'O','${T}');INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failure_class,failures,code_version,retry_at,due_since,updated_at) VALUES ('film:tmdb:900','core','tmdb',0,'deferred_repair','repairable',7,'older','2099-01-01T00:00:00.000Z','${T}','${T}');`);
 const out=await W.reconcile(w.env,{clock});
 assert.deepEqual([out.reconciled,out.mode],[true,'created'],'only future retries of an older code version: the deploy itself starts the drainer that wakes them');
 const current=world();
 sqlite(current.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:900',2,NULL,'O','${T}');INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failure_class,failures,code_version,retry_at,due_since,updated_at) VALUES ('film:tmdb:900','core','tmdb',0,'deferred_repair','repairable',7,'${CODE_VERSION}','2099-01-01T00:00:00.000Z','${T}','${T}');`);
 assert.deepEqual(await W.reconcile(current.env,{clock}),{reconciled:true,created:false,reason:'nothing_runnable'},'the running version has nothing to wake: an attempted repair records the version and is no longer pending');
}

// ---- the instance body: idle after work, handover, parked, a park cancelled by late work, pause ----
{
 const w=world({films:3});
 const up=upstream();
 const out=await W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(up));
 assert.equal(out.stop,'idle');assert.equal(metaCount(w.file),3);
 assert.equal(record(w.file).phase,'retired','the terminal exit makes its intent durable');
 assert.equal(record(w.file).instance,'ce-00000001');
 // handover at the statement budget: a successor is recorded and created, then it finishes the work with no wait
 const h=world({films:6});
 const small={...BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40};
 const hup=upstream();
 const first=await W.run(h.env,{instance:'ce-00000001'},mockStep(),deps(hup,{budget:small}));
 assert.deepEqual([first.stop,first.successor],['handover','ce-00000001'.replace('1','2')]);
 assert.deepEqual(h.created,['ce-00000002'],'created, idempotent by id');
 assert.equal(record(h.file).instance,'ce-00000002');assert.equal(record(h.file).phase,'running');
 let id=first.successor,guard=0,last=first;
 while(last.stop==='handover'&&guard++<20){last=await W.run(h.env,{instance:id},mockStep(),deps(hup,{budget:small}));if(last.successor)id=last.successor;}
 assert.equal(last.stop,'idle');assert.equal(metaCount(h.file),6,'successive instances finish everything');
 // AIR-811 review: the occurrence cursor survives a REAL handover through the run record (readRunRecord / casRunRecord), not a hand-passed value. The registered reader serves a long CLEAN list (nothing addressable), so the drain
 // only passes over it; the successor must start reading AFTER the cursor its predecessor recorded, never from the head again.
 {
  const u=world({films:6,universal:true}); // the chain head (0070) already carries the universal objects, so the ordinary template is the universal template
  const seen=[];
  const PAGES=60;
  registerOccurrenceReader(async page=>{
   const at=page.after&&typeof page.after==='object'?Number(page.after.n):0;
   seen.push(at);
   const limit=Math.max(1,page.limit||50);
   const films=Array.from({length:limit},(_,i)=>({filmId:'film:tmdb:900'+(at+i),dueAt:T}));
   const next=at+limit<limit*PAGES?{n:at+limit,due:T,snapshotId:'s',kind:'added',lid:'l'}:null;
   return {ok:true,present:true,films,complete:false,unresolved:0,materialized:true,next};
  });
  try{
   const tiny={...BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40,window:5};
   const up2=upstream();
   const first=await W.run(u.env,{instance:'ce-00000001'},mockStep(),deps(up2,{budget:tiny}));
   assert.equal(first.stop,'handover');
   const recorded=record(u.file).occAfter;
   assert.ok(recorded&&Number(recorded.n)>0,'the predecessor recorded a forward cursor in the run record: '+JSON.stringify(recorded));
   const before=seen.length;
   const second=await W.run(u.env,{instance:first.successor},mockStep(),deps(up2,{budget:tiny}));
   assert.equal(seen[before],Number(recorded.n),'the successor\'s FIRST read starts at the recorded cursor, not at the head: '+seen.slice(before,before+2).join(','));
   assert.ok(['handover','idle','parked'].includes(second.stop));
  }finally{registerOccurrenceReader(null);}
 }
 // parked: the wait is the due time and the event type is `kick`; a timeout is the due-time wake, never a failure
 const p=world({films:2});
 const realFetch=upstream();
 let recovered=false;
 const flip=async url=>!recovered&&String(url).startsWith('https://api.themoviedb.org/')?res(503):realFetch(url);
 const stepP=mockStep({wait:async()=>{recovered=true;sqlite(p.file,"UPDATE catalog_enrichment_state SET retry_at=NULL");throw new Error('timeout');}});
 const parkedOut=await W.run(p.env,{instance:'ce-00000001'},stepP,deps(flip));
 const waits=stepP.log.filter(entry=>entry[0]==='wait');
 assert.ok(waits.length>=1,'the run parked and waited');
 assert.equal(waits[0][2].type,'kick');assert.ok(waits[0][2].timeout>=1000,'the wait carries the time to the earliest due retry');
 assert.equal(parkedOut.stop,'idle','after the due-time wake the work ran and the queue drained');assert.equal(metaCount(p.file),2);
 // work that arrives AFTER the park intent is durable cancels the park (no lost wakeup)
 const l=world({films:1});
 let injected=false;
 const lateUp=upstream();
 const stepL=mockStep({after:async(name)=>{if(!injected&&name==='drain-0'){injected=true;l.addFilms([777]);}}});
 const late=await W.run(l.env,{instance:'ce-00000001'},stepL,deps(lateUp));
 assert.equal(late.stop,'idle');assert.equal(metaCount(l.file),2,'a Film admitted after the first drain was seen by the re-check after the intent');
 assert.ok(!stepL.log.some(entry=>entry[0]==='wait'),'the idle exit re-checked instead of waiting');
 // pause: the run ends, the record is retired, nothing more is asked
 const q=world({films:4});
 let qcalls=0;
 const realQ=upstream();
 const qup=async url=>{if(String(url).startsWith('https://api.themoviedb.org/')&&++qcalls===2)sqlite(q.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");return realQ(url);};
 const paused=await W.run(q.env,{instance:'ce-00000001'},mockStep(),deps(qup));
 assert.equal(paused.stop,'paused');assert.equal(record(q.file).phase,'retired');
 // a record that already names another instance is never overwritten by a stale one
 const o=world();
 await W.kick(o.env,{clock});
 const out2=await W.run(o.env,{instance:'ce-00000009'},mockStep(),deps(upstream()));
 assert.ok(['idle','not_active','superseded'].includes(out2.stop));
 assert.equal(record(o.file).instance,'ce-00000001','another instance\'s record is not overwritten');
}

// ---- AIR-729 D4: the runtime version witness of the executing instance (CF_VERSION_METADATA) in the existing run record ----
{
 const V1='aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',V2='bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
 const ONE='ce-00000001';
 // the kick (a causal writer's call) creates the run record and the instance id; the instance body then names itself in it
 const seed=async w=>{await W.kick(w.env,{clock});assert.equal(record(w.file).instance,ONE);return w;};
 const withVersion=(w,id)=>({...w.env,CF_VERSION_METADATA:id===undefined?undefined:{id}});
 const runRow=file=>rows(file,"SELECT summary_json AS j FROM projection_run WHERE projection='catalog_enrichment_run'")[0].j;
 const setRecord=(file,json)=>sqlite(file,"UPDATE projection_run SET summary_json='"+json+"' WHERE projection='catalog_enrichment_run'");
 const running=file=>sqlite(file,"UPDATE projection_run SET summary_json=json_set(summary_json,'$.phase','running') WHERE projection='catalog_enrichment_run'");
 // 1. the witness is durable BEFORE the first effect of the writing step: asserted at the first upstream call and at the first write statement of the step, not after the callback
 {
  const w=await seed(world({films:2}));
  const seen=[];
  const up=upstream();
  const spy=async(url,init)=>{if(!seen.length||seen[seen.length-1][0]!=='fetch')seen.push(['fetch',record(w.file).witness?.versionId??null]);return up(url,init);};
  const writes=[];
  const env={...withVersion(w,V1),DB:d1Standin(w.file,{onQuery:text=>{if(/^(INSERT|UPDATE|DELETE)/i.test(String(text).trim())&&!/projection_run/.test(text)&&!writes.length)writes.push(record(w.file).witness?.versionId??null);}})};
  const out=await W.run(env,{instance:ONE},mockStep(),deps(spy));
  assert.equal(out.stop,'idle');
  assert.equal(seen[0][1],V1,'recorded before the first upstream request of the step');
  assert.equal(writes[0],V1,'recorded before the first domain write statement of the step');
  const r=record(w.file);
  assert.deepEqual([r.witness.versionId,r.witness.instance,r.witness.round],[V1,ONE,0]);
  assert.equal(r.phase,'retired');assert.equal(r.instance,ONE);assert.equal(r.seq,1,'phase, instance and seq keep their ordinary values (settle keeps the witness of the same instance)');
  assert.equal(metaCount(w.file),2,'the ordinary work is unaffected');
 }
 // 2. a REAL park and resume: the instance parks twice (the yield hold), resumes on another Worker version, and the witness follows the executing code; an unchanged version adds no write; the other fields of the record survive
 {
  const w=await seed(world({films:2}));
  const env=withVersion(w,V1);
  let holds=0;
  const until=Date.parse(T)+600000;
  const versions=[V1,V2,V2];let waits=0;
  const stepP=mockStep({wait:async()=>{waits++;env.CF_VERSION_METADATA={id:versions[Math.min(waits,versions.length-1)]};return {};}});
  const upP=upstream();
  const sampled=[];
  const spy=async(url,init)=>{sampled.push(record(w.file).witness?.versionId??null);return upP(url,init);};
  const out=await W.run(env,{instance:ONE},stepP,deps(spy,{shouldYield:async()=>holds++<2?{until}:null}));
  assert.equal(out.stop,'idle');assert.equal(metaCount(w.file),2);
  assert.ok(waits>=2,'it really parked and resumed');
  assert.equal(sampled[0],V1,'the first writing step ran under V1');
  assert.equal(sampled[sampled.length-1],V2,'a step after the resume recorded V2 before it wrote');
  assert.equal(record(w.file).witness.versionId,V2);
 }
 // 2b. an unchanged version is not rewritten: a second pass at the same version leaves the stored witness (round and time) exactly as it was
 {
  const w=await seed(world({films:1}));const up=upstream();
  await W.run(withVersion(w,V1),{instance:ONE},mockStep(),deps(up));
  const stored=record(w.file).witness;
  running(w.file);
  await W.run(withVersion(w,V1),{instance:ONE},mockStep(),deps(up));
  assert.deepEqual(record(w.file).witness,stored,'an unchanged version is not rewritten');
 }
 // 3. missing or malformed metadata never keeps the previous version: it becomes an explicit unknown; with no previous witness nothing is written
 {
  for(const bad of [undefined,'','not a version!',123]){
   const w=await seed(world({films:1}));const up=upstream();
   await W.run(withVersion(w,V1),{instance:ONE},mockStep(),deps(up));
   running(w.file);
   const env={...w.env,CF_VERSION_METADATA:bad===undefined?undefined:{id:bad}};
   await W.run(env,{instance:ONE},mockStep(),deps(up));
   assert.equal(record(w.file).witness.versionId,null,'unknown, not the stale '+V1+' for '+JSON.stringify(bad));
  }
  const fresh=await seed(world({films:1}));await W.run(fresh.env,{instance:ONE},mockStep(),deps(upstream()));
  assert.equal(record(fresh.file).witness,undefined,'no metadata and no previous witness: the record is the ordinary one');
  assert.equal(metaCount(fresh.file),1,'a genuinely absent metadata does not stop the ordinary drain');
 }
 // 4. a witness that cannot be CONFIRMED while an older one stands never lets the step write. Persistent contention (every record update is lost) with a valid V1 witness stored and the version now V2, or the metadata now absent. A positive control with the same setup and a healthy database does drain.
 {
  const stored=JSON.stringify({phase:'running',instance:ONE,seq:1,wakeAt:null,successor:null,at:'2026-11-26T09:00:00.000Z',occAfter:null,witness:{versionId:V1,instance:ONE,round:0,at:'2026-11-26T09:00:00.000Z'}});
  for(const now of [V2,undefined]){
   const ok=await seed(world({films:2}));setRecord(ok.file,stored);
   const upOk=upstream();
   await W.run(withVersion(ok,now),{instance:ONE},mockStep(),deps(upOk));
   assert.ok(upOk.calls.length>0&&metaCount(ok.file)===2,'control: with a healthy database the step runs');
   assert.equal(record(ok.file).witness.versionId,now===undefined?null:now,'control: and the witness was replaced first');
   const w=await seed(world({films:2}));setRecord(w.file,stored);
   const up=upstream();
   let blocked=true;
   const lossy={...w.env,CF_VERSION_METADATA:now===undefined?undefined:{id:now},DB:d1Standin(w.file,{rewrite:text=>blocked&&/^UPDATE projection_run SET summary_json=\?/.test(text)?text.replace('WHERE projection=?','WHERE projection=? AND 1=0'):text})};
   const small={...BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40};
   await W.run(lossy,{instance:ONE},mockStep(),deps(up,{budget:small}));
   blocked=false;
   assert.equal(up.calls.length,0,'no upstream request: the writing step did not run while the witness was unconfirmed');
   assert.equal(metaCount(w.file),0,'no film effect either');
   assert.equal(record(w.file).witness.versionId,V1,'the stored witness is untouched, and the step that did not run under '+String(now)+' is not credited with it');
  }
 }
 // 5. a competing owner: the record names another instance. ADR 0259 decision 3: the lease statement itself asserts that the run record names the caller, so the obsolete instance acquires nothing, writes nothing and ends `superseded`; the other instance's record and witness are never overwritten
 {
  const w=await seed(world({films:2}));
  const newer=JSON.stringify({phase:'running',instance:'ce-00000002',seq:2,wakeAt:null,successor:null,at:'2026-11-26T09:00:00.000Z',occAfter:null,witness:{versionId:V1,instance:'ce-00000002',round:0,at:'2026-11-26T09:00:00.000Z'}});
  setRecord(w.file,newer);
  const up2=upstream();
  const stale=await W.run(withVersion(w,V2),{instance:ONE},mockStep(),deps(up2));
  assert.equal(stale.stop,'superseded');assert.ok(up2.calls.length===0&&metaCount(w.file)===0,'the atomic admission refuses a non-owner: no lease, no upstream request, no write');
  const r=record(w.file);
  assert.deepEqual([r.instance,r.witness.instance,r.witness.versionId],['ce-00000002','ce-00000002',V1],'the newer owner record and its witness are untouched by the stale instance');
  // kick and handover create records without a witness
  const k=world({films:1});
  await W.kick(k.env,{clock});
  assert.equal(record(k.file).witness,undefined,'the kick (a caller, not the executing instance) stamps nothing');
  const h=await seed(world({films:6}));const small={...BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40};
  const first=await W.run(withVersion(h,V1),{instance:ONE},mockStep(),deps(upstream(),{budget:small}));
  assert.equal(first.stop,'handover');
  assert.equal(record(h.file).instance,first.successor);assert.equal(record(h.file).witness,undefined,'a handover does not inherit the predecessor witness');
 }
 // 6. the other fields of the record survive the witness path: phase, seq, wakeAt, successor and the occurrence cursor
 {
  const w=await seed(world({films:1}));
  setRecord(w.file,JSON.stringify({phase:'running',instance:ONE,seq:7,wakeAt:null,successor:null,at:'2026-11-26T09:00:00.000Z',occAfter:'cursor-x'}).replace(/'/g,"''"));
  const up=upstream();let seenAtFirstRequest=null;
  const spy=async(url,init)=>{if(seenAtFirstRequest===null)seenAtFirstRequest=record(w.file);return up(url,init);};
  await W.run(withVersion(w,V1),{instance:ONE},mockStep(),deps(spy));
  assert.equal(seenAtFirstRequest.witness.versionId,V1);
  assert.deepEqual([seenAtFirstRequest.phase,seenAtFirstRequest.seq,seenAtFirstRequest.occAfter,seenAtFirstRequest.instance,seenAtFirstRequest.successor],['running',7,'cursor-x',ONE,null],'the witness write keeps the cursor and every other field');
 }
 // 7. a malformed stored witness reads as unknown; an old record without one stays readable and keeps its fields
 {
  const w=world({films:0});
  sqlite(w.file,"INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{\"phase\":\"running\",\"instance\":\"ce-00000003\",\"seq\":3,\"witness\":{\"versionId\":\"bad id\",\"instance\":\"ce-00000003\",\"round\":0,\"at\":\"x\"}}')");
  assert.equal((await W.readRunRecord(w.env)).record.witness,undefined);
  setRecord(w.file,'{"phase":"parked","instance":"ce-00000003","seq":3,"wakeAt":null,"successor":null,"at":"t"}');
  const old=(await W.readRunRecord(w.env)).record;
  assert.deepEqual([old.phase,old.instance,old.seq,old.witness],['parked','ce-00000003',3,undefined]);
 }
 // 8. a cached (replayed) step callback never runs, so it can never assert that a past writer ran on the current version: nothing is recorded and nothing is written
 {
  const w=await seed(world({films:0}));const up=upstream();
  const cached=[];
  const step={do:async(name,fn)=>{if(!name.startsWith('drain-'))return fn();cached.push(name);return {stop:'idle',wakeAt:null,counts:{statements:0},occurrenceAfter:null};},waitForEvent:async()=>{throw new Error('timeout');},sleep:async()=>{}};
  await W.run(withVersion(w,V2),{instance:ONE},step,deps(up));
  assert.deepEqual(cached,['drain-0']);
  assert.equal(record(w.file).witness,undefined,'the callback did not run: no witness for the current body');
  assert.equal(up.calls.length,0);
 }
}

// ---- a step is a bounded slice of the instance budget, not a whole drain ----
{
 const w=world({films:12});
 const log=[];
 const step=mockStep({after:async(name,out)=>{if(!name.startsWith('drain-'))return;log.push([name,out.stop,out.counts.statements]);}});
 const slice={statements:2200,handoverAt:1500};
 const out=await W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{stepBudget:slice}));
 assert.equal(out.stop,'idle');assert.equal(metaCount(w.file),12);
 const drains=log.filter(([name])=>name.startsWith('drain-'));
 assert.ok(drains.length>=3,'one instance ran several steps: '+drains.length);
 assert.ok(drains.every(([,,statements])=>statements<=slice.statements),'no step exceeded its slice: '+JSON.stringify(drains.map(entry=>entry[2])));
 assert.deepEqual(w.created,[],'a step that ends at its slice is not an instance handover: no successor was created');
 assert.equal(record(w.file).instance,'ce-00000001');
}
// ---- a failed step attempt is charged to the instance (pessimistically) and backs off; it does not replay the slice for free ----
{
 const w=world({films:4});
 let attempts=0;
 const failing=()=>{attempts++;throw new Error('callback failed');};
 const step=mockStep({wait:async()=>{throw new Error('timeout');}});
 const out=await W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{coordinator:failing}));
 assert.equal(out.stop,'handover','failed attempts exhaust the instance budget and hand it over');
 assert.ok(attempts>=1&&attempts<=4,'the instance stopped attempting once its accounting was spent: '+attempts);
 assert.deepEqual(w.created.length,1);
}

// ---- ADR 0247 D4: the PROVEN idle verdict, the stopped close reason and the generation fence, through the real W.run / W.reconcile ----
{
 const ep=(w)=>{assert.equal(sqlite(w.file,EPISODE_SQL).status,0);assert.equal(sqlite(w.file,SWITCH_SQL).status,0);return w;};
 const E_NOW=()=>new Date(Date.parse(T)+3600000).toISOString();
 const tickRow=(file,gen)=>sqlite(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen) VALUES ('t-g${gen}','${T}','${T}','finished','${JSON.stringify({units:1,steps:1,errors:0,failedStatements:0,bySource:{},stop:'idle'})}',${gen})`);
 const gen=(file)=>rows(file,"SELECT attempt_gen AS g FROM projection_run WHERE projection='catalog_enrichment'")[0]?.g;
 const closed=(file)=>rows(file,'SELECT lower_gen,closed_through,close_reason FROM catalog_enrichment_episode ORDER BY lower_gen').map(r=>[r.lower_gen,r.closed_through,r.close_reason]);
 const retired=(file)=>sqlite(file,`INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','${JSON.stringify({phase:'retired',instance:null,seq:1,wakeAt:null,successor:null,at:T})}') ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json`);
 const base=(w)=>{ep(w);assert.equal(sqlite(w.file,`INSERT INTO projection_run (projection,started_at,attempt_gen) VALUES ('catalog_enrichment','${T}',1) ON CONFLICT(projection) DO UPDATE SET attempt_gen=1`).status,0);tickRow(w.file,1);retired(w.file);return w;};
 const open=async w=>assert.equal((await E.openAdmission(w.env,{now:E_NOW()})).opened,true);
 // a retry due in the FUTURE is held work, never idle: the reconcile seals nothing, the run record being retired notwithstanding
 {
  const w=world({films:0,from:templateV67});
  const w2=ep(w);
  sqlite(w2.file,`INSERT INTO projection_run (projection,started_at,attempt_gen) VALUES ('catalog_enrichment','${T}',NULL) ON CONFLICT(projection) DO NOTHING`);
  await open(w2);
  sqlite(w2.file,`UPDATE projection_run SET attempt_gen=1 WHERE projection='catalog_enrichment'`);tickRow(w2.file,1);retired(w2.file);
  {const r=sqlite(w2.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:900',2,NULL,'K','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:900','tmdb','900',1,0,NULL);INSERT INTO catalog_enrichment_member VALUES ('film:tmdb:900','rated','${T}','k900');INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,failures,due_since,updated_at) VALUES ('film:tmdb:900','film','*',0,'active','verified',0,'${T}','${T}');INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failure_class,failures,code_version,retry_at,due_since,updated_at) VALUES ('film:tmdb:900','core','tmdb',0,'deferred_repair','repairable',7,'${CODE_VERSION}','2099-01-01T00:00:00.000Z','${T}','${T}');`);assert.equal(r.status,0,r.stderr);assert.equal(sqlite(w2.file,'DELETE FROM enrichment_signal').status,0);}
  assert.equal(await W.hasRunnable(w2.env,{now:E_NOW()}),false,'the fixture is held, not runnable');
  const checks=[];
  w2.env.DB=d1Standin(w2.file,{onQuery:text=>{if(/^SELECT .*catalog_enrichment_state.*code_version/s.test(text))checks.push(text);}});
  const out=await W.reconcile(w2.env,{clock:E_NOW});
  assert.equal(checks.length,1,'scheduling and the generation-bound idle proof share one version check');
  assert.match(checks[0],/LIMIT 1/,'only the existence of an older retry matters');
  assert.deepEqual(closed(w2.file),[[1,null,null]],'work deferred to a future retry is not quiescence: nothing is sealed ('+JSON.stringify(out)+')');
  // the retry is removed: the proven idle verdict seals
  sqlite(w2.file,"DELETE FROM catalog_enrichment_state;DELETE FROM catalog_enrichment_member;DELETE FROM film_external_id;DELETE FROM film;");
  await W.reconcile(w2.env,{clock:E_NOW});
  assert.equal(checks.length,2,'a new reconcile checks again');
  assert.deepEqual(closed(w2.file),[[1,1,'quiescence'],[2,null,null]],'proven idle: sealed as quiescence with a successor');
 }
 // an unknown universal capability is not idle
 {
  const w=world({films:0,from:templateV67});ep(w);
  sqlite(w.file,`INSERT INTO projection_run (projection,started_at,attempt_gen) VALUES ('catalog_enrichment','${T}',NULL) ON CONFLICT(projection) DO NOTHING`);
  await open(w);sqlite(w.file,`UPDATE projection_run SET attempt_gen=1 WHERE projection='catalog_enrichment'`);tickRow(w.file,1);retired(w.file);
  const broken={...w.env,DB:{...w.env.DB,prepare:text=>{if(/catalog_enrichment_catchup|universal_enabled/.test(String(text)))throw new Error('capability unreadable');return w.env.DB.prepare(text);},batch:w.env.DB.batch.bind(w.env.DB)}};
  assert.equal((await (await import('../src/catalog-enrichment-drain.js')).idleProof(broken,{now:E_NOW()})),'unknown');
  assert.equal(await W.recheckVerdict(broken,{clock:E_NOW,requireRetired:false}),'unknown','AIR-814: the orchestration verdict keeps UNKNOWN distinct (never idle, never runnable)');
  await W.reconcile(broken,{clock:E_NOW});
  assert.deepEqual(closed(w.file),[[1,null,null]],'an unreadable capability seals nothing');
 }
 // a persisted BACKED-OFF signal whose future-retry read fails is unknown, not idle: nothing is sealed while the read fails, nothing after recovery (the signal is still owed), and the final only after it is gone
 {
  const w=world({films:0,from:templateV67});ep(w);
  sqlite(w.file,`INSERT INTO projection_run (projection,started_at,attempt_gen) VALUES ('catalog_enrichment','${T}',NULL) ON CONFLICT(projection) DO NOTHING`);
  await open(w);sqlite(w.file,`UPDATE projection_run SET attempt_gen=1 WHERE projection='catalog_enrichment'`);tickRow(w.file,1);retired(w.file);
  {const r=sqlite(w.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:901',2,NULL,'K','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:901','tmdb','901',1,0,NULL);INSERT INTO catalog_enrichment_member VALUES ('film:tmdb:901','rated','${T}','k901');INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,failures,due_since,updated_at) VALUES ('film:tmdb:901','film','*',0,'active','verified',0,'${T}','${T}');DELETE FROM enrichment_signal;INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,armed_at,attempts,retry_at) VALUES ('anchor_changed','film:tmdb:901','','',1,0,'pending','${T}',1,'2099-01-01T00:00:00.000Z');`);assert.equal(r.status,0,r.stderr);}
  assert.equal(await W.hasRunnable(w.env,{now:E_NOW()}),false,'the backed-off signal is not runnable now');
  let failRead=true;
  const flaky={...w.env,DB:{...w.env.DB,prepare:text=>{if(failRead&&String(text).includes('s.retry_at IS NOT NULL AND s.retry_at>?'))throw new Error('retry read failed');return w.env.DB.prepare(text);},batch:w.env.DB.batch.bind(w.env.DB)}};
  await W.reconcile(flaky,{clock:E_NOW});
  assert.deepEqual(closed(w.file),[[1,null,null]],'a failed future-retry read is unknown: no premature seal');
  assert.equal(await W.recheckVerdict(flaky,{clock:E_NOW,requireRetired:false}),'unknown','AIR-814: a failed strict future-retry read is UNKNOWN to the orchestration decision');
  failRead=false;
  assert.equal(await W.recheckVerdict(flaky,{clock:E_NOW,requireRetired:false}),'held','after recovery the owed signal is held, not idle');
  await W.reconcile(flaky,{clock:E_NOW});
  assert.deepEqual(closed(w.file),[[1,null,null]],'after recovery the backed-off signal is still owed: held, not idle');
  sqlite(w.file,'DELETE FROM enrichment_signal;');
  await W.reconcile(flaky,{clock:E_NOW});
  assert.deepEqual(closed(w.file),[[1,1,'quiescence'],[2,null,null]],'only when nothing is deferred is the episode sealed');
 }
 // gate-off compatibility: a NORMAL legacy acquire through the real drain issues no expected failing statement, so the legacy tick reports no artificial SQL failure
 {
  const w=world({films:0,from:templateV67});
  // ADR 0311: production has the view over this schema; without it every due read would run twice.
  rows(w.file,'CREATE TABLE film_removed (film_id TEXT)');
  const legacyUp=upstream();
  const out=await W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(legacyUp));
  assert.equal(out.stop,'idle');
  const ticks=rows(w.file,'SELECT counts_json FROM catalog_enrichment_tick');
  assert.equal(ticks.length>=1,true);
  for(const t of ticks)assert.equal(JSON.parse(t.counts_json).failedStatements,0,'no artificial failed statement on the legacy schema');
 }
 // the generation fence: a successor that takes and releases a lease after the generation was read is never folded into the verdict
 {
  const w=world({films:0,from:templateV67});ep(w);
  sqlite(w.file,`INSERT INTO projection_run (projection,started_at,attempt_gen) VALUES ('catalog_enrichment','${T}',NULL) ON CONFLICT(projection) DO NOTHING`);
  await open(w);sqlite(w.file,`UPDATE projection_run SET attempt_gen=1 WHERE projection='catalog_enrichment'`);tickRow(w.file,1);
  const observed=await E.readAttemptGen(w.env);assert.equal(observed,1);
  sqlite(w.file,`UPDATE projection_run SET attempt_gen=2 WHERE projection='catalog_enrichment'`);tickRow(w.file,2);
  const out=await E.sealEpisode(w.env,{now:E_NOW(),reason:'quiescence',observedGen:observed});
  assert.deepEqual([out.sealed,out.reason],[false,'moved']);
  assert.deepEqual(closed(w.file),[[1,null,null]]);
 }
 // a paused control closes as STOPPED with the successor kept (an ordinary pause is not stopAdmission), and the published final says so
 {
  const w=world({films:0,from:templateV67});ep(w);
  sqlite(w.file,`INSERT INTO projection_run (projection,started_at,attempt_gen) VALUES ('catalog_enrichment','${T}',NULL) ON CONFLICT(projection) DO NOTHING`);
  await open(w);sqlite(w.file,`UPDATE projection_run SET attempt_gen=1 WHERE projection='catalog_enrichment'`);tickRow(w.file,1);
  sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
  await W.reconcile(w.env,{clock:E_NOW});
  assert.deepEqual(closed(w.file),[[1,1,'stopped'],[2,null,null]]);
  const final=rows(w.file,"SELECT details FROM event_record WHERE id='ceep-1-final'");
  assert.equal(JSON.parse(final[0].details).stop,'stopped','the published final carries stop=stopped');
 }
}

console.log('catalog enrichment workflow: ok');
