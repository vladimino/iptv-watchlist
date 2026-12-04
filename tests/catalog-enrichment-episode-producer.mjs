// AIR-737 (ADR 0233): the producer and durable outbox of a Catalog Enrichment logical episode, inert until the owner's gate. Offline only: scratch SQLite through the real migrations (v61 applied, or v60 for proven absence), an
// in-memory bucket, injected faults, the real drain and Workflow body. Covered: absent and present-but-off schema, the gate-aware acquire (one generation per taken lease, a reused lease id and a lost reply allocate none), the
// frozen `member` emission and its suppression, the best-effort note, the single warning and error of an episode (delivered while later generations still run), the 4+25+28+11+26+10 series, errors-only, partial, every note missing,
// lost acquire/close/put/index replies, a replayed runId, stale and untaken notes, two boundaries before a reconcile, a wake before a reconcile, a hold that does not close, a pause with queued work, an empty interval,
// legacy in-flight ticks, dual publication modes with their frozen eligibility and a compatible rollback. Synthetic ids only; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Episode from '../src/catalog-enrichment-episode.js';
import * as Publication from '../src/event-publication.js';
import * as D from '../src/catalog-enrichment-drain.js';
import * as S from '../src/catalog-enrichment-store.js';
import * as W from '../src/catalog-enrichment-workflow.js';

// The Worker bundle puts these in one scope; the modules under test call them as globals behind `typeof` guards.
const PUBLICATION=['admittedPubMode','commitPublishedPayload','indexPublishedEvent','readPublicationSchema','publicationAdmits'];
const install=()=>{for(const name of PUBLICATION)globalThis[name]=Publication[name];for(const name of Object.keys(Episode))globalThis[name]=Episode[name];};
const uninstall=()=>{for(const name of [...PUBLICATION,...Object.keys(Episode)])delete globalThis[name];};
install();

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-episode-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const migrations=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'t61.sqlite'),template60=path.join(root,'t60.sqlite');
sqlite(template,migrations.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const template56=path.join(root,'t56.sqlite'),template57=path.join(root,'t57.sqlite');
sqlite(template56,migrations.filter(name=>name<'0057').map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template57,migrations.filter(name=>name<'0058').map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template60,migrations.filter(name=>!name.startsWith('0061_')).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-30T10:00:00.000Z';
let tick=0;
const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let n=0;

// ---- the in-memory bucket with the two R2 faults ----
const faults={putFail:0,putLost:0,indexFail:0};
function bucketFor(){
 const objects=new Map();
 return {objects,
  async get(key){return objects.has(key)?{etag:'e',json:async()=>structuredClone(objects.get(key)),text:async()=>JSON.stringify(objects.get(key))}:null;},
  async put(key,body,options={}){
   if(faults.putFail>0&&key.startsWith('events/')){faults.putFail--;throw new Error('r2 down');}
   if(options.onlyIf?.etagDoesNotMatch==='*'&&objects.has(key))throw new Error('precondition failed (412)');
   objects.set(key,JSON.parse(typeof body==='string'?body:Buffer.from(body).toString()));
   if(faults.putLost>0&&key.startsWith('events/')){faults.putLost--;throw new Error('lost reply');}
   return {etag:'e'};
  }};
}
// D1 faults on the episode statements: a statement whose text matches commits and then throws (a lost reply), or throws before it runs.
const dbFaults={lost:null,fail:null};
function faulty(db){
 const batch=db.batch.bind(db),prepare=db.prepare.bind(db);
 return Object.assign(Object.create(db),{
  prepare(sql){
   const statement=prepare(sql);
   if(/INSERT INTO event_publication/.test(sql)&&faults.indexFail>0){return {bind(...args){const bound=statement.bind(...args);return {...bound,text:bound.text,run:async()=>{faults.indexFail--;throw new Error('d1 down');},first:bound.first,all:bound.all};}};}
   return statement;
  },
  async batch(list){
   const text=list.map(item=>item.text).join('\n');
   if(dbFaults.fail&&dbFaults.fail.test(text)){dbFaults.fail=null;throw new Error('d1 down');}
   const out=await batch(list);
   if(dbFaults.lost&&dbFaults.lost.test(text)){dbFaults.lost=null;throw new Error('d1 lost reply');}
   return out;
  },
 });
}

// A world: a migrated scratch database; `gate` seeds the lease row with the baseline (the owner's activation, not code); `films` seeds admitted signals.
function world({films=0,active=true,gate=true,publication=null,from=template}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(from,file);
 sqlite(file,VERIFY);sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");sqlite(file,BASELINE);
 if(active)sqlite(file,`INSERT INTO catalog_enrichment_control VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`);
 if(gate)sqlite(file,"INSERT INTO projection_run (projection,reporting_baseline_gen,last_closed_gen) VALUES ('catalog_enrichment',0,0) ON CONFLICT(projection) DO UPDATE SET reporting_baseline_gen=0,last_closed_gen=0");
 // the run record exists whenever a Workflow instance ran: the witness is stored on it
 if(gate)sqlite(file,`INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{"phase":"retired","instance":"wfi-a","seq":0,"wakeAt":null,"successor":null,"at":null}') ON CONFLICT(projection) DO NOTHING`);
 const w={file,created:[],bucket:bucketFor()};
 w.addFilms=ids=>sqlite(file,ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join(''));
 w.addFilms(Array.from({length:films},(_,i)=>100+i));
 w.raw=d1Standin(file);
 w.env={DB:faulty(w.raw),BUCKET:w.bucket,...(publication?{EVENTS_PUBLICATION:publication}:{}),CATALOG_ENRICHMENT_WORKFLOW:{create:async({id})=>{w.created.push(id);},get:async()=>({sendEvent:async()=>{}})}};
 return w;
}
const res=(status,body='')=>({status,ok:status>=200&&status<300,headers:{get:()=>null},text:async()=>body,body:null});
const movie=id=>({id,release_date:'1999-03-30',runtime:100,overview:'s'+id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:id*10,name:'A',order:0}],crew:[]},translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Т',overview:''}}]},images:{posters:[]}});
const upstream=()=>{const calls=[];const impl=async url=>{url=String(url);calls.push(url);if(url.startsWith('https://api.themoviedb.org/'))return res(200,JSON.stringify(movie(Number(/movie\/(\d+)/.exec(url)[1]))));if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));throw new Error('unexpected '+url);};impl.calls=calls;return impl;};
const lease=file=>rows(file,"SELECT lease_id,lease_until,attempt_gen,reporting_baseline_gen AS baseline,last_closed_gen AS closed FROM projection_run WHERE projection='catalog_enrichment'")[0];
const run0=file=>rows(file,"SELECT boundary_through AS through,boundary_revision AS revision FROM projection_run WHERE projection='catalog_enrichment_run'")[0];
const reports=file=>rows(file,'SELECT id,lower_gen,closed_through,kind,transition,pub_mode,counts_json FROM catalog_enrichment_episode_report ORDER BY occurred_at,id');
const notes=file=>rows(file,'SELECT * FROM catalog_enrichment_episode_note ORDER BY attempt_gen');
const ticks=file=>rows(file,'SELECT tick_id,state,emission,delivered_at,pub_mode FROM catalog_enrichment_tick ORDER BY started_at');
const tickUnits=file=>rows(file,"SELECT COALESCE(SUM(json_extract(counts_json,'$.units')),0) AS n FROM catalog_enrichment_tick")[0].n;
const release=file=>sqlite(file,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='catalog_enrichment'");
const events=w=>[...w.bucket.objects.entries()].filter(([key])=>key.startsWith('events/')).map(([key,body])=>({key,...body}));
// One attempt of the producer without a Film: acquire (releasing afterwards) and write the note this generation owes.
async function attempt(w,{counts=null,partial=false,pubMode=null,note=true}={}){
 const got=await Episode.acquireEpisodeLease(w.env,{leaseId:'lease-t-'+(n++),now:clock()});
 assert.equal(got.acquired,true);
 if(note&&counts&&got.gen!==null)await Episode.writeEpisodeNote(w.env,{gen:got.gen,counts,partial,now:clock(),pubMode});
 release(w.file);
 return got.gen;
}
const counts=(units,over={})=>({units,films:units,errors:0,failedStatements:0,bySource:{tmdb:{requests:units,transport:0,failed:0,cooldownSkips:0}},...over});
const recText=w=>rows(w.file,"SELECT summary_json AS t FROM projection_run WHERE projection='catalog_enrichment_run'")[0].t;
const boundary=(w,gen,pubMode=null,over={})=>Episode.episodeBoundary(w.env,{gen,now:clock(),pubMode,instance:'wfi-a',phase:'retired',recordText:recText(w),...over});
const free=w=>sqlite(w.file,"UPDATE projection_run SET summary_json='{\"phase\":\"retired\",\"instance\":null,\"seq\":0,\"wakeAt\":null,\"successor\":null,\"at\":null}' WHERE projection='catalog_enrichment_run'");
const final=w=>reports(w.file).filter(row=>row.kind==='final');

// ======== 1. proven absence and a present-but-off schema: the legacy per-tick path, nothing episode-shaped ========
{
 // schema absent (version 60): no episode object, no probe failure, and the drain delivers per tick exactly as before
 const w=world({films:3,gate:false,from:template60});
 assert.equal((await Episode.readEpisodeSchema(w.env)).verdict,'absent');
 const result=await D.drain(w.env,{runId:'run-absent',clock,tools:{},fetchImpl:upstream()});
 assert.equal(result.stop,'idle');assert.equal(result.gen,undefined,'no generation without the gate');
 assert.equal((await S.deliverTicks(w.env,{nowMs:Date.parse(T)+3600000*3})).delivered,1,'the terminal tick is delivered');
 assert.equal(events(w).length,1);
 // present schema, gate off (no baseline): the same legacy path, `emission` stays NULL and the lease row has no generation
 const off=world({films:3,gate:false});
 assert.deepEqual(await Episode.readEpisodeSchema(off.env),{verdict:'ready',gateActive:false});
 const second=await D.drain(off.env,{runId:'run-off',clock,tools:{},fetchImpl:upstream()});
 assert.equal(second.stop,'idle');assert.equal(second.gen,undefined);
 assert.equal(lease(off.file).attempt_gen,null,'a gate that is off allocates no generation');
 assert.equal(ticks(off.file)[0].emission,null);
 assert.equal((await S.deliverTicks(off.env,{nowMs:Date.parse(T)+3600000*3})).delivered,1);
 assert.equal(notes(off.file).length,0);assert.equal(reports(off.file).length,0);
 // a workflow instance on the off schema stores no witness and closes nothing
 assert.equal(run0(off.file),undefined);
 // a binding that throws on the probe is the legacy path as well
 assert.equal((await Episode.readEpisodeSchema({DB:{prepare:()=>{throw new Error('boom');}}})).gateActive,false);
}

// ======== 2. the gate-aware acquire: one generation per taken lease ========
{
 const w=world();
 const first=await Episode.acquireEpisodeLease(w.env,{leaseId:'lease-a',now:clock()});
 assert.deepEqual([first.acquired,first.gen],[true,1]);
 assert.equal(lease(w.file).attempt_gen,1);
 // the same lease id found again while live is the same incarnation: no new generation, and it does not fill a gap
 const again=await Episode.acquireEpisodeLease(w.env,{leaseId:'lease-a',now:clock()});
 assert.deepEqual([again.acquired,again.gen],[true,null]);assert.equal(lease(w.file).attempt_gen,1);
 // another holder finds a live lease
 assert.equal((await Episode.acquireEpisodeLease(w.env,{leaseId:'lease-b',now:clock()})).acquired,false);assert.equal(lease(w.file).attempt_gen,1);
 // released and taken again: the next generation, by one
 release(w.file);
 assert.equal((await Episode.acquireEpisodeLease(w.env,{leaseId:'lease-a',now:clock()})).gen,2,'a reused lease id after release is a new acquisition');
 // an expired lease is free as well
 sqlite(w.file,"UPDATE projection_run SET lease_until='2000-01-01T00:00:00.000Z' WHERE projection='catalog_enrichment'");
 assert.equal((await Episode.acquireEpisodeLease(w.env,{leaseId:'lease-c',now:clock()})).gen,3);
 // a lost reply: the statement committed, the reply did not arrive. The lease is ours, the generation moved, and no generation is guessed.
 release(w.file);
 dbFaults.lost=/attempt_gen=CASE/;
 const lost=await Episode.acquireEpisodeLease(w.env,{leaseId:'lease-d',now:clock()});
 assert.deepEqual([lost.acquired,lost.gen],[true,null]);assert.equal(lease(w.file).attempt_gen,4,'the generation moved');
 release(w.file);
 // the note of a generation nobody observed is never written; the interval's final is owed with unknown totals
 await Episode.writeEpisodeNote(w.env,{gen:1,counts:counts(5),partial:false,now:clock(),pubMode:null});
 const closed=await boundary(w,4);
 assert.equal(closed.closed.closed,true);
 const [report]=final(w);
 assert.deepEqual([report.id,report.lower_gen,report.closed_through],['ceep-1-final',1,4]);
 const body=JSON.parse(report.counts_json);
 assert.equal(body.units,null,'generations 2, 3 and 4 have no note: the totals are unknown, not zero');
}

// ======== 3. the real drain: member emission, the note, the lease, suppression of the tick event ========
{
 const w=world({films:6});
 const up=upstream();
 const result=await D.drain(w.env,{runId:'run-gate',clock,tools:{},fetchImpl:up});
 assert.equal(result.stop,'idle');assert.equal(result.gen,1);
 assert.equal(lease(w.file).attempt_gen,1);assert.equal(lease(w.file).lease_id,null);
 const [tickRow]=ticks(w.file);
 assert.equal(tickRow.emission,'member');
 const [note]=notes(w.file);
 assert.equal(note.attempt_gen,1);assert.equal(note.partial,0);
 assert.equal(note.units,result.counts.units);assert.equal(note.film_steps,result.counts.films);assert.equal(note.errors,0);
 assert.equal(JSON.parse(note.by_source_json).tmdb.requests>0,true);
 // a member tick is never a user event
 const stats=await S.deliverTicks(w.env,{nowMs:Date.parse(T)+3600000*3});
 assert.deepEqual([stats.taken,stats.delivered],[0,0]);assert.equal(events(w).length,0);
 // a tick of code that does not know episodes (NULL emission) stays owed and is delivered
 sqlite(w.file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('legacy-1','${T}','${T}','finished','{"stop":"idle","films":1,"units":1,"errors":0,"failedStatements":0}')`);
 assert.equal((await S.deliverTicks(w.env,{nowMs:Date.parse(T)+3600000*3})).delivered,1);
 assert.deepEqual(events(w).map(event=>event.id),['legacy-1']);
 // the Monitor does not count a member tick as an undelivered terminal run
 const facts=await S.readMonitorFacts(w.env,{now:T});
 assert.equal(facts.delivery.pending,0);
}

// ======== 4. the observed series: 4 + 25 + 28 + 11 + 26 + 10, a warning once while the episode runs, one final ========
{
 const w=world();
 const series=[4,25,28,11,26,10];
 let warned=null;
 for(const [index,units] of series.entries()){
  await attempt(w,{counts:counts(units,index===0?{failedStatements:352}:{})});
  if(index===0){
   // the warning is delivered while later generations are still running
   const delivered=await Episode.deliverEpisodeReports(w.env);
   assert.equal(delivered.delivered,1);warned=events(w);
   assert.deepEqual(warned.map(event=>event.id),['ceep-1-sql_warning-1']);
   assert.equal(warned[0].report,'transition');assert.equal(warned[0].transition,'sql_warning');assert.equal(warned[0].observation.failedStatements,352);
  }
 }
 assert.equal(notes(w.file).length,6);
 assert.equal(reports(w.file).filter(row=>row.kind==='transition').length,1,'one warning per episode, no per-tick flood');
 const out=await boundary(w,6);
 assert.equal(out.closed.closed,true);
 assert.deepEqual(lease(w.file),{...lease(w.file),closed:6});
 const [done]=final(w);
 const body=JSON.parse(done.counts_json);
 assert.deepEqual([body.units,body.filmSteps,body.errors,body.failedStatements],[104,104,0,352],'104 is the proven sum of six complete notes');
 assert.equal(body.boundary,'quiescence');
 const published=events(w);
 assert.deepEqual(published.map(event=>event.id).sort(),['ceep-1-final','ceep-1-sql_warning-1'],'the journal carries the warning and the final, not six ticks');
 const event=published.find(item=>item.id==='ceep-1-final');
 assert.deepEqual(event.counts,{units:104,filmSteps:104,errors:0,failedStatements:352});
 assert.equal(event.report,'final');assert.equal(event.type,'catalog_enrichment');
 assert.equal(event.bySource.tmdb.requests,104);
 // a second close, a second delivery and a second warning insert nothing
 assert.equal((await boundary(w,6)).closed.reason,'zero_length');
 await Episode.insertOwedTransitions(w.env,{pubMode:null,now:clock()});
 assert.equal(reports(w.file).length,2);assert.equal((await Episode.deliverEpisodeReports(w.env)).delivered,0);assert.equal(events(w).length,2);
 // the next episode starts above the close
 await attempt(w,{counts:counts(3,{errors:0})});
 assert.equal(notes(w.file).at(-1).attempt_gen,7);
 await boundary(w,7);
 assert.equal(final(w).at(-1).id,'ceep-7-final');
}

// ======== 5. errors only, a partial note, a positive observation, every note missing ========
{
 const w=world();
 await attempt(w,{counts:counts(2,{errors:2})});
 assert.deepEqual(reports(w.file).map(row=>row.id),['ceep-1-enrichment_error-1'],'errors alone owe the error transition');
 await attempt(w,{counts:counts(1,{errors:3})});
 assert.equal(reports(w.file).length,1,'one error per class and episode');
 const first=JSON.parse(reports(w.file)[0].counts_json);assert.equal(first.observation.errors,2,'frozen from the first owed identity');
 await boundary(w,2);
 const body=JSON.parse(final(w)[0].counts_json);
 assert.deepEqual([body.units,body.errors],[3,5],'every note is complete: the totals are the sums');
}
{
 // a partial note (the attempt cannot claim its counters include every committed effect): the totals are unknown and the observation is named
 const w=world();
 await attempt(w,{counts:counts(7,{errors:1}),partial:true});
 assert.deepEqual(notes(w.file).map(note=>[note.partial,note.units,note.errors]),[[1,null,1]]);
 assert.deepEqual(reports(w.file).map(row=>row.id),['ceep-1-enrichment_error-1'],'a positive observation on a partial note still owes its transition');
 await boundary(w,1);
 const body=JSON.parse(final(w)[0].counts_json);
 assert.deepEqual([body.units,body.errors,body.failedStatements],[null,null,null]);assert.deepEqual(body.observation,{errors:1,failedStatements:0});
 const published=events(w).find(event=>event.id==='ceep-1-final');
 assert.deepEqual(published.counts,{units:null,filmSteps:null,errors:null,failedStatements:null});assert.deepEqual(published.observation,{errors:1,failedStatements:0});
}
{
 // every note insert fails, the boundary is confirmed: the final is still owed, with unknown totals
 const w=world();
 for(let i=0;i<3;i++)await attempt(w,{counts:counts(4),note:false});
 assert.equal(notes(w.file).length,0);
 await boundary(w,3);
 const [done]=final(w);assert.equal(done.id,'ceep-1-final');
 assert.equal(JSON.parse(done.counts_json).units,null);
 assert.equal(events(w).length,1);
 // a note whose D1 batch is refused leaves the generation a missing note, never a failed drain
 const v=world();
 dbFaults.fail=/INSERT INTO catalog_enrichment_episode_note/;
 await attempt(v,{counts:counts(4)});
 assert.equal(notes(v.file).length,0);
}

// ======== 6. stale and untaken notes, the write-once note, the frozen transition ========
{
 const w=world();
 await attempt(w,{counts:counts(1)});await attempt(w,{counts:counts(2)});await attempt(w,{counts:counts(3)});
 await boundary(w,3);
 assert.equal(lease(w.file).closed,3);
 // a late note for a closed generation changes nothing; a note for a generation not taken is ignored; the stored note is never replaced
 assert.equal(await Episode.writeEpisodeNote(w.env,{gen:2,counts:counts(99,{failedStatements:5}),partial:false,now:clock(),pubMode:null}),true);
 assert.equal(notes(w.file).find(note=>note.attempt_gen===2).units,2);
 assert.equal(await Episode.writeEpisodeNote(w.env,{gen:50,counts:counts(1),partial:false,now:clock(),pubMode:null}),true);
 assert.equal(notes(w.file).some(note=>note.attempt_gen===50),false);
 assert.equal(reports(w.file).filter(row=>row.kind==='transition').length,0,'a stale note mints no transition');
 assert.equal(JSON.parse(final(w)[0].counts_json).units,6,'a note after the close does not change the final');
}

// ======== 7. close: a lost reply, a replayed boundary, a cutoff that a new acquire does not fold ========
{
 const w=world();
 await attempt(w,{counts:counts(5)});await attempt(w,{counts:counts(6)});
 dbFaults.lost=/UPDATE projection_run SET last_closed_gen/;
 const out=await boundary(w,2);
 assert.equal(out.closed.closed,true,'the lost reply is settled by reading last_closed_gen');
 assert.equal(final(w).length,1);
 assert.equal((await boundary(w,2)).closed.reason,'zero_length');assert.equal(final(w).length,1,'a second final is never created');
 // the boundary is confirmed at generation 4, generation 5 is acquired before the reconcile: the close still ends at 4
 const v=world();
 for(const units of [1,2,3,4])await attempt(v,{counts:counts(units)});
 const witness=await Episode.storeEpisodeBoundary(v.env,{gen:4,instance:'wfi-a',phase:'retired',recordText:recText(v)});
 assert.deepEqual([witness.through,witness.revision],[4,1]);
 dbFaults.fail=/UPDATE projection_run SET last_closed_gen/;
 assert.equal((await Episode.closeEpisode(v.env,{kind:'quiescence',now:clock(),pubMode:null})).closed,false,'the close failed');
 await attempt(v,{counts:counts(50)}); // generation 5: the wake before the reconcile
 const reconciled=await W.reconcile(v.env,{clock});
 assert.equal(reconciled.reconciled,true);
 assert.equal(lease(v.file).closed,4,'the cutoff of the stored witness stands');
 assert.deepEqual([final(v)[0].id,final(v)[0].closed_through,JSON.parse(final(v)[0].counts_json).units],['ceep-1-final',4,10]);
 // generation 5 is the next episode
 await boundary(v,5);
 assert.equal(final(v)[1].id,'ceep-5-final');assert.equal(JSON.parse(final(v)[1].counts_json).units,50);
}
{
 // two CONFIRMED witnesses before a reconcile never coalesce: the pending cutoff is sealed first, the second witness is stored only after it, and each interval keeps its own final and its own transition identities
 const w=world();
 const store=gen=>Episode.storeEpisodeBoundary(w.env,{gen,instance:'wfi-a',phase:'retired',recordText:recText(w)});
 for(const units of [1,2])await attempt(w,{counts:counts(units)});
 assert.deepEqual([(await store(2)).through],[2]);
 await attempt(w,{counts:counts(3,{errors:1})}); // generation 3 belongs to the NEXT episode, with its own error transition
 assert.equal(await store(3),null,'a pending cutoff is never overwritten by a newer witness');
 assert.deepEqual(reports(w.file).filter(r=>r.kind==='transition').map(r=>r.id),['ceep-3-enrichment_error-1'],'the transition is assigned to the interval of its generation, not to the pending one');
 const first=await boundary(w,3);
 assert.equal(first.closed.closed,true);
 assert.deepEqual(final(w).map(r=>[r.id,r.closed_through]),[['ceep-1-final',2],['ceep-3-final',3]]);
 assert.equal(JSON.parse(final(w)[0].counts_json).units,3);assert.equal(JSON.parse(final(w)[0].counts_json).errors,0);
 assert.equal(JSON.parse(final(w)[1].counts_json).errors,1);
 // a stale owner never seals a newer run: the record names another instance
 const z=world();
 await attempt(z,{counts:counts(1)});
 assert.equal(await Episode.storeEpisodeBoundary(z.env,{gen:1,instance:'wfi-other',phase:'retired',recordText:recText(z)}),null,'the record names wfi-a');
 assert.equal(await Episode.storeEpisodeBoundary(z.env,{gen:1,instance:'wfi-a',phase:'parked',recordText:recText(z)}),null,'the record is retired, not parked');
 assert.equal(run0(z.file).through,null);
 // a witness that cannot be stored leaves the generations in the open interval; they coalesce into the next close
 const v=world();
 await attempt(v,{counts:counts(1)});
 assert.equal(await Episode.storeEpisodeBoundary(v.env,{gen:9,instance:'wfi-a',phase:'retired',recordText:recText(v)}),null,'a generation that was not taken is not a witness');
 assert.equal(lease(v.file).closed,0);
 await attempt(v,{counts:counts(2)});
 await boundary(v,2);
 assert.equal(JSON.parse(final(v)[0].counts_json).units,3);
}

// ======== 8. a publication that fails stays owed: lost put, lost index reply, a replay, one object ========
{
 const w=world({publication:'on'});
 const pubMode=await Publication.admittedPubMode(w.env);assert.equal(pubMode,2);
 await attempt(w,{counts:counts(4),pubMode});
 // the payload is put but the reply is lost: nothing is published until the index read-back (the boundary's own delivery fails)
 faults.putLost=1;
 let out=(await boundary(w,1,pubMode)).delivery;
 assert.equal(final(w)[0].pub_mode,2,'pub_mode is frozen on the row');
 assert.deepEqual([out.taken,out.failed],[1,1]);
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,0,'an object at the key is not publication');
 // the index insert fails after the payload is stored: still owed
 faults.indexFail=1;
 out=await Episode.deliverEpisodeReports(w.env);assert.equal(out.failed,1);
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,0);
 // a retry publishes the same id once
 out=await Episode.deliverEpisodeReports(w.env);assert.deepEqual([out.delivered,out.failed],[1,0]);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM event_publication WHERE id='ceep-1-final' AND type='catalog_enrichment'")[0].n,1);
 assert.equal((await Episode.deliverEpisodeReports(w.env)).taken,0,'a published row is not owed');
 assert.equal(events(w).length,1);
 assert.equal(events(w)[0].pub,2);
 // a failed put never blocks another row, and nothing is duplicated
 await attempt(w,{counts:counts(1,{failedStatements:2}),pubMode});
 await attempt(w,{counts:counts(2),pubMode});
 faults.putFail=1;
 out=(await boundary(w,3,pubMode)).delivery;assert.equal(out.delivered,1);assert.equal(out.failed,1);
 out=await Episode.deliverEpisodeReports(w.env);assert.equal(out.delivered,1);
 assert.deepEqual(events(w).map(event=>event.id).sort(),['ceep-1-final','ceep-2-final','ceep-2-sql_warning-1']);
}
{
 // legacy mode: the key uses the occurrence time frozen on the row; a lost reply and a retry produce one object; an existing key is delivery
 const w=world();
 await attempt(w,{counts:counts(4)});
 faults.putLost=1;
 assert.equal((await boundary(w,1)).delivery.failed,0,'the put committed and the precondition counts as delivery on the retry inside the pass');
 assert.equal(final(w)[0].pub_mode,null);
 assert.equal(events(w).length,1);
 const [key]=[...w.bucket.objects.keys()];assert.match(key,/^events\/items\/\d{13}-ceep-1-final\.json$/);
 const stored=w.bucket.objects.get(key);assert.equal(stored.at,rows(w.file,'SELECT occurred_at AS at FROM catalog_enrichment_episode_report')[0].at,'a retry never reads the clock again');
 assert.equal((await Episode.deliverEpisodeReports(w.env)).taken,0);
}

// ======== 9. dual modes: legacy in-flight, frozen eligibility, a mode change does not move an owed identity ========
{
 // an owed legacy transition stays legacy after the publication is switched on; a later one is new mode
 const w=world();
 await attempt(w,{counts:counts(2,{failedStatements:1}),pubMode:null});
 assert.equal(reports(w.file)[0].pub_mode,null);
 w.env.EVENTS_PUBLICATION='on';
 await attempt(w,{counts:counts(2,{errors:1}),pubMode:await Publication.admittedPubMode(w.env)});
 assert.deepEqual(reports(w.file).map(row=>[row.id,row.pub_mode]).sort((a,b)=>a[0]<b[0]?-1:1),[['ceep-1-enrichment_error-1',2],['ceep-1-sql_warning-1',null]],'each identity keeps the mode of its first insert');
 await Episode.deliverEpisodeReports(w.env);
 assert.equal(events(w).length,2);
 assert.deepEqual(events(w).map(event=>Boolean(event.pub)).sort(),[false,true]);
 // switching the publication off does not re-mode an owed row: the final was frozen new-mode, its first delivery fails, and the retry still goes through the shared writer as new mode
 faults.putFail=1;
 assert.equal((await boundary(w,2,2)).delivery.failed,1);
 delete w.env.EVENTS_PUBLICATION;
 assert.equal(final(w)[0].pub_mode,2);
 assert.equal((await Episode.deliverEpisodeReports(w.env)).delivered,1);
 assert.equal(events(w).find(event=>event.id==='ceep-1-final').pub,2);
 assert.equal(events(w).filter(event=>event.id==='ceep-1-final').length,1);
}

// ======== 10. a hold does not close; a pause closes, with queued work; a live lease does not ========
{
 const w=world({films:4});
 const up=upstream();
 let yielded=0;
 const step={do:async(name,fn)=>fn(),waitForEvent:async()=>{throw new Error('timeout');},sleep:async()=>{}};
 free(w);const out=await W.run(w.env,{instance:'ce-00000001'},step,{tools:{},fetchImpl:up,clock,shouldYield:async()=>(yielded++<2?{until:Date.parse(clock())+1000,evidence:'epg_stage'}:null)});
 assert.equal(out.stop,'idle');
 assert.equal(yielded>=2,true,'the run held at least twice');
 // the hold took generations but stored no witness; the one confirmed quiescence at the end did
 assert.equal(run0(w.file).through,lease(w.file).attempt_gen);
 assert.equal(lease(w.file).closed,lease(w.file).attempt_gen);
 const done=final(w);assert.equal(done.length,1);
 const body=JSON.parse(done[0].counts_json);
 assert.equal(body.units>0,true);assert.equal(body.units,tickUnits(w.file),'the final counts the units that were committed across the held generations');
 // the same run without a quiescence: yield only, nothing closes
 const v=world({films:2});
 const holdStep={do:async(name,fn)=>fn(),waitForEvent:async()=>{throw new Error('timeout');},sleep:async()=>{}};
 let forever=0;
 free(v);const held=await W.run(v.env,{instance:'ce-00000001'},holdStep,{tools:{},fetchImpl:upstream(),clock,shouldYield:async()=>(forever++<1000?{until:Date.parse(clock())+1000,evidence:'epg_stage'}:null)});
 assert.notEqual(held.stop,'idle','the instance only held');
 assert.equal(lease(v.file).closed,0,'a hold is not quiescence');assert.equal(run0(v.file)?.through??null,null);
}
{
 // a pause with queued work: the interval closes at the control stop, and the final says stopped
 const w=world({films:3});
 await attempt(w,{counts:counts(2)});await attempt(w,{counts:counts(3)});
 sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
 // a live lease: no close
 sqlite(w.file,`UPDATE projection_run SET lease_id='lease-live',lease_until='2099-01-01T00:00:00.000Z' WHERE projection='catalog_enrichment'`);
 assert.equal((await Episode.closeEpisode(w.env,{kind:'stopped',now:clock(),pubMode:null})).closed,false);
 release(w.file);
 free(w);const out=await W.run(w.env,{instance:'ce-00000001'},{do:async(name,fn)=>fn()},{tools:{},fetchImpl:upstream(),clock});
 assert.equal(out.stop,'paused');
 assert.equal(lease(w.file).closed,2);
 const [done]=final(w);
 assert.equal(JSON.parse(done.counts_json).boundary,'stopped');assert.equal(JSON.parse(done.counts_json).units,5);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE state='pending'")[0].n>0,true,'the queued work remains for a later interval');
 assert.equal(events(w).find(event=>event.id==='ceep-1-final').boundary,'stopped');
 // inactive and paused with nothing taken: a zero-length interval writes nothing
 assert.equal((await Episode.closeEpisode(w.env,{kind:'stopped',now:clock(),pubMode:null})).reason,'zero_length');
}

// ======== 11. an empty interval publishes nothing ========
{
 const w=world();
 await attempt(w,{counts:counts(0)});await attempt(w,{counts:counts(0)});
 const out=await boundary(w,2);
 assert.deepEqual([out.closed.closed,out.closed.empty],[true,true]);
 assert.equal(lease(w.file).closed,2);assert.equal(reports(w.file).length,0);assert.equal(events(w).length,0);
 // an empty interval whose note is missing is NOT proven empty: it owes an unknown final
 const v=world();
 await attempt(v,{counts:counts(0)});await attempt(v,{counts:counts(0),note:false});
 await boundary(v,2);
 assert.equal(final(v).length,1);assert.equal(JSON.parse(final(v)[0].counts_json).units,null);
}

// ======== 12. the Workflow: a confirmed boundary closes before the instance retires; a replayed runId; throughput unchanged ========
{
 const w=world({films:6});
 free(w);const out=await W.run(w.env,{instance:'ce-00000001'},{do:async(name,fn)=>fn(),waitForEvent:async()=>{throw new Error('timeout');}},{tools:{},fetchImpl:upstream(),clock});
 assert.equal(out.stop,'idle');
 assert.equal(lease(w.file).closed,lease(w.file).attempt_gen);
 assert.equal(final(w).length,1);
 assert.deepEqual(events(w).map(event=>event.id),['ceep-1-final'],'one journal event for the whole busy episode, not one per tick');
 assert.equal(JSON.parse(final(w)[0].counts_json).units,tickUnits(w.file));
 // handover rounds and a successor: generations accumulate, one episode
 const v=world({films:6});
 const small={...D.BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40};
 const up=upstream();
 let instance=1;
 for(let guard=0;guard<10;guard++){
  free(v);const done=await W.run(v.env,{instance:'ce-'+String(instance++).padStart(8,'0')},{do:async(name,fn)=>fn(),waitForEvent:async()=>{throw new Error('timeout');}},{tools:{},fetchImpl:up,clock,budget:small});
  if(done.stop==='idle')break;
 }
 assert.equal(lease(v.file).attempt_gen>1,true,'several attempts ran');
 assert.equal(final(v).length,1,'a handover does not close an interval');
 assert.equal(rows(v.file,'SELECT COUNT(*) AS n FROM film_metadata')[0].n,6);
 // a replayed runId: the lease is free again, so the replay is a new acquisition with a new generation, and the first note is never rewritten
 const first=await D.drain(v.env,{runId:'run-replay',clock,tools:{},fetchImpl:up});
 const second=await D.drain(v.env,{runId:'run-replay',clock,tools:{},fetchImpl:up});
 assert.equal(second.gen,first.gen+1);
 assert.equal(notes(v.file).filter(note=>note.attempt_gen===first.gen).length,1);
 // throughput is the same with the gate on and off: the same units and signals; a small constant overhead of statements
 const off=world({films:6,gate:false}),on=world({films:6});
 const a=await D.drain(off.env,{runId:'run-t-off',clock,tools:{},fetchImpl:upstream()});
 const b=await D.drain(on.env,{runId:'run-t-on',clock,tools:{},fetchImpl:upstream()});
 assert.deepEqual([b.counts.units,b.counts.signals,b.counts.films,b.stop],[a.counts.units,a.counts.signals,a.counts.films,a.stop]);
 assert.equal(b.counts.statements-a.counts.statements<=12,true,'the episode machinery costs a few statements per run: '+(b.counts.statements-a.counts.statements));
}

// ======== 13. a compatible rollback: the gate is on in D1 but this binary does not know episodes ========
{
 const w=world({films:3});
 await D.drain(w.env,{runId:'run-pre',clock,tools:{},fetchImpl:upstream()});
 assert.equal(ticks(w.file)[0].emission,'member');
 uninstall();
 try{
  const v=world({films:3});
  const result=await D.drain(v.env,{runId:'run-rollback',clock,tools:{},fetchImpl:upstream()});
  assert.equal(result.stop,'idle');
  assert.equal(ticks(v.file)[0].emission,null,'a binary that does not know episodes keeps the per-tick path and its frozen identity stays owed');
  assert.equal(lease(v.file).attempt_gen,null);
 }finally{install();}
 // supported rollback: the binary knows episodes, the owed report is still delivered and a member tick is still never a user event
 const stats=await S.deliverTicks(w.env,{nowMs:Date.parse(T)+3600000*3});assert.equal(stats.delivered,0);
 sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
 await Episode.episodeMaintenance(w.env,{now:clock(),pubMode:null,controlState:'paused'});
 assert.equal(lease(w.file).closed,1,'a control stop closes the open interval');
 assert.equal(final(w).length,1);assert.equal((await Episode.deliverEpisodeReports(w.env)).taken,0);
}


// ======== 14. delivery reachability, unknown by-source, an uncertain probe ========
{
 // NEW MODE: an old owed row stays reachable behind more than 24 newer, already published reports (anti-join on the publication index, not a newest-24 window)
 const w=world();w.env.EVENTS_PUBLICATION='on';
 const insert=(i,mode)=>"INSERT INTO catalog_enrichment_episode_report (id,lower_gen,closed_through,kind,transition,pub_mode,occurred_at,counts_json) VALUES ('ceep-"+i+"-final',"+i+","+i+",'final',NULL,"+(mode===2?2:'NULL')+",'2026-11-"+String(10+Math.floor(i/24)).padStart(2,'0')+"T"+String(i%24).padStart(2,'0')+":00:00.000Z','{\"units\":1,\"filmSteps\":1,\"errors\":0,\"failedStatements\":0,\"bySource\":null,\"boundary\":\"quiescence\"}');";
 sqlite(w.file,Array.from({length:30},(_,i)=>insert(i+1,2)).join('\n'));
 faults.putFail=1; // the OLDEST attempted row fails
 let guard=0,stats;
 do{stats=await Episode.deliverEpisodeReports(w.env);guard++;}while(stats.taken>0&&guard<12);
 assert.equal(events(w).length,30,'every owed row is eventually delivered through the bounded passes, the old one included');
 assert.equal(new Set(events(w).map(e=>e.id)).size,30);
 // the unknown by-source stays null, never an empty object
 const body=Episode.episodeReportEvent({id:'ceep-1-final',lower_gen:1,closed_through:1,kind:'final',pub_mode:null,occurred_at:'2026-11-10T00:00:00.000Z',counts_json:'{"units":null,"filmSteps":null,"errors":null,"failedStatements":null,"bySource":null,"boundary":"quiescence"}'});
 assert.equal(body.bySource,null);assert.equal(body.counts.units,null);
}
{
 // an UNCERTAIN probe on an active schema: effects continue, the tick is a frozen member, no per-tick event is emitted, and recovery is clean
 const w=world({films:2});
 const up=upstream();
 let broken=true;
 const base=w.env.DB;
 const env={...w.env,DB:Object.assign(Object.create(base),{prepare(sql){if(broken&&/schema_contract/.test(sql)&&/AS reserved/.test(sql))throw new Error('probe down');return base.prepare(sql);}})};
 const out=await D.drain(env,{runId:'run-u-1',clock,tools:{},fetchImpl:up});
 assert.equal(out.counts.units>0,true,'canonical effects continue');
 assert.equal(ticks(w.file).every(t=>t.emission==='member'),true,'an uncertain probe still freezes member emission');
 let delivered=0;try{delivered=(await S.deliverTicks(env,{nowMs:Date.parse(T)+3600000*3})).delivered;}catch{/* publication fails closed while the probe is down */}
 assert.equal(delivered,0,'a member tick is never emitted as a user event');
 assert.equal(events(w).length,0);
 broken=false;
 assert.equal((await S.deliverTicks(w.env,{nowMs:Date.parse(T)+3600000*3})).delivered,0,'after recovery the member ticks are still not user events');
 assert.equal(events(w).length,0);
}


// ======== 15. a warning is delivered on the active path, before any close ========
{
 // the real drain observes a failed statement: the owed transition reaches the Events Log in the same step, while the episode is still open
 const w=world({films:2});
 dbFaults.fail=/INSERT INTO film_metadata/;
 const up=upstream();
 const out=await D.drain(w.env,{runId:'run-warn-1',clock,tools:{},fetchImpl:up});
 dbFaults.fail=null;
 const owed=reports(w.file).filter(row=>row.kind==='transition');
 assert.equal(out.counts.errors>0&&out.counts.failedStatements>0,true,'the fault produced a real error and failed statements');
 assert.deepEqual(owed.map(row=>row.id).sort(),['ceep-1-enrichment_error-1','ceep-1-sql_warning-1']);
 assert.equal(events(w).filter(event=>event.report==='transition').length,2,'delivered on the active path');
 assert.equal(final(w).length,0,'the episode is still open: nothing waited for the close');
 assert.equal(lease(w.file).closed,0);
}


// ======== 16. the real production chain (v56, v57), transient probe and insert errors, no guess ========
const downProbe=(w,{probe=true,acquire=false,leaseRead=false,memberInsert=false}={})=>{
 const base=w.env.DB;
 return {...w.env,DB:Object.assign(Object.create(base),{
  prepare(sql){
   if(probe&&/schema_contract/.test(sql)&&/AS reserved/.test(sql))throw new Error('probe down');
   if(leaseRead&&/lease_id,lease_until,attempt_gen,reporting_baseline_gen/.test(sql))throw new Error('lease read down');
   if(memberInsert&&/INSERT INTO catalog_enrichment_tick/.test(sql)&&/emission/.test(sql))throw new Error('member insert down');
   return base.prepare(sql);
  },
  async batch(list){if(acquire&&list.some(item=>/attempt_gen=CASE/.test(item.text||'')))throw new Error('acquire down');return base.batch(list);},
 })};
};
for(const [name,from] of [['v56',template56],['v57',template57]]){
 // the episode is proven absent without any held capability (no wake, ack, watermark or outcome table): the legacy path, delivery and the Monitor never see an `emission` predicate
 const w=world({films:2,gate:false,from});
 assert.equal((await Episode.readEpisodeSchema(w.env)).verdict,'absent',name+' is proven absent');
 assert.equal(await Episode.episodeAdmission(w.env),'legacy');
 const out=await D.drain(w.env,{runId:'run-'+name,clock,tools:{},fetchImpl:upstream()});
 assert.equal(out.counts.units>0,true,name+': effects run');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM pragma_table_info('projection_run') WHERE name='attempt_gen'")[0].n,0,name+': no episode column exists, none is written');
 const facts=await S.readMonitorFacts(w.env,{now:Date.parse(T)+60000});
 assert.equal(facts.configured,true,name+': the Monitor domain stream is intact');
 const stats=await S.deliverTicks(w.env,{nowMs:Date.parse(T)+3600000*3});
 assert.equal(stats.delivered>=1,true,name+': the terminal tick is delivered per tick');
}
{
 // a complete schema with the gate OFF and a transient probe error: atomic evidence (a NULL baseline) proves it off; the tick keeps the legacy identity and its per-tick event survives
 const w=world({films:2,gate:false});
 sqlite(w.file,"INSERT INTO projection_run (projection,reporting_baseline_gen,last_closed_gen) VALUES ('catalog_enrichment',NULL,NULL) ON CONFLICT(projection) DO NOTHING");
 const out=await D.drain(downProbe(w),{runId:'run-off-down',clock,tools:{},fetchImpl:upstream()});
 assert.equal(out.counts.units>0,true);
 assert.equal(ticks(w.file)[0].emission,null,'a proven-off gate keeps the legacy identity');
 assert.equal((await S.deliverTicks(w.env,{nowMs:Date.parse(T)+3600000*3})).delivered,1,'the per-tick event is not silently lost');
}
{
 // an ACTIVE gate with a probe error AND a member insert error: effects continue, nothing is frozen on a guess, no NULL-emission tick is created
 const w=world({films:2});
 const out=await D.drain(downProbe(w,{memberInsert:true}),{runId:'run-active-ins',clock,tools:{},fetchImpl:upstream()});
 assert.equal(out.counts.units>0,true,'canonical effects continue');
 assert.equal(ticks(w.file).length,0,'a failed member insert never falls back to a NULL emission');
 assert.equal(lease(w.file).attempt_gen,1,'the generation was still observed');
 assert.equal((await S.deliverTicks(w.env,{nowMs:Date.parse(T)+3600000*3})).delivered,0);
}
{
 // every read fails (probe, acquire batch, lease read) on an ACTIVE schema: no effect starts untracked. The drain takes the existing error backoff, the generation does not move, and the next run (recovery) is counted in the final
 const w=world({films:2});
 const out=await D.drain(downProbe(w,{acquire:true,leaseRead:true}),{runId:'run-unresolved',clock,tools:{},fetchImpl:upstream()});
 assert.equal(out.stop,'error_backoff');assert.equal(out.admission,'unresolved');
 assert.equal(out.counts.units,0,'no effect started');
 assert.equal(lease(w.file).attempt_gen,null,'the generation did not move');
 assert.equal(ticks(w.file).length,0);assert.equal(events(w).length,0);
 const rec=await D.drain(w.env,{runId:'run-recovered',clock,tools:{},fetchImpl:upstream()});
 assert.equal(rec.counts.units>0,true);assert.equal(lease(w.file).attempt_gen,1,'recovery is the first counted incarnation');
 release(w.file);
 await boundary(w,1);
 assert.equal(JSON.parse(final(w)[0].counts_json).units,rec.counts.units,'the final counts exactly the tracked effects');
}
{
 // a PRESENT schema with the baseline OFF takes the gate-aware acquire: the lease is taken, no generation is allocated, the per-tick path stays; the owner's baseline later makes the very next acquire a counted one
 const w=world({films:1,gate:false});
 sqlite(w.file,"INSERT INTO projection_run (projection,reporting_baseline_gen,last_closed_gen) VALUES ('catalog_enrichment',NULL,NULL) ON CONFLICT(projection) DO NOTHING");
 const off=await Episode.resolveEpisodeAdmission(w.env,{leaseId:'lease-off-1',now:clock()});
 assert.deepEqual([off.mode,off.acquired,off.gen],['off',true,null]);
 release(w.file);
 sqlite(w.file,"UPDATE projection_run SET reporting_baseline_gen=0,last_closed_gen=0 WHERE projection='catalog_enrichment'");
 const on=await Episode.resolveEpisodeAdmission(w.env,{leaseId:'lease-on-1',now:clock()});
 assert.deepEqual([on.mode,on.acquired,on.gen],['gate',true,1]);
}
{
 // a failed member-metadata lookup: the Monitor keeps its domain verdict and the publication subset is UNKNOWN (never a known count that includes member rows); delivery fails closed
 const w=world({films:2});
 await D.drain(w.env,{runId:'run-meta',clock,tools:{},fetchImpl:upstream()});
 const base=w.env.DB;
 const env={...w.env,DB:Object.assign(Object.create(base),{prepare(sql){if(/pragma_table_info\('catalog_enrichment_tick'\) WHERE name='emission'/.test(sql))throw new Error('metadata down');return base.prepare(sql);}})};
 const facts=await S.readMonitorFacts(env,{now:Date.parse(T)+60000});
 assert.equal(facts.configured,true,'the domain verdict is preserved');
 assert.equal(facts.delivery?.publication??null,null,'the publication subset is unknown, not a known count');
 let threw=false;try{await S.deliverTicks(env,{nowMs:Date.parse(T)+3600000*3});}catch{threw=true;}
 assert.equal(threw,true,'delivery fails closed');assert.equal(events(w).length,0);
}

// ======== 17. interleavings: the SQL itself refuses a close or a transition across a witness; the witness is bound to the record text ========
{
 // a witness commits between the read and the stopped seal: the seal statement itself refuses (no JS pre-read)
 const w=world();
 for(const units of [1,2,3])await attempt(w,{counts:counts(units)});
 sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
 const stale=await Episode.readEpisodeState(w.env);
 assert.equal((await Episode.storeEpisodeBoundary(w.env,{gen:2,instance:'wfi-a',phase:'retired',recordText:recText(w)})).through,2);
 await w.env.DB.prepare(Episode.EPISODE_SEAL_STOPPED).bind(stale.lastClosed,3,clock()).run();
 assert.equal(lease(w.file).closed,0,'a stopped seal never closes across a stored witness');
 // a transition computed for the open interval before the witness landed is refused when the witness cuts it
 const x=world();
 for(const units of [1,2])await attempt(x,{counts:counts(units)});
 const staleView=Episode.owedTransitionStatements({pubMode:null,now:clock(),intervals:[{lower:1,upper:9007199254740991}]}); // computed before the witness landed
 assert.equal((await Episode.storeEpisodeBoundary(x.env,{gen:2,instance:'wfi-a',phase:'retired',recordText:recText(x)})).through,2);
 await Episode.acquireEpisodeLease(x.env,{leaseId:'lease-x-3',now:clock()}); // generation 3, after the witness
 await x.env.DB.prepare(Episode.EPISODE_NOTE_INSERT).bind(3,0,3,3,1,0,null,clock()).run();
 await x.env.DB.batch(staleView.map(([sql,params])=>x.env.DB.prepare(sql).bind(...params)));
 assert.equal(reports(x.file).length,0,'a transition of generation 3 is not minted into the interval that ends at 2');
 await Episode.insertOwedTransitions(x.env,{pubMode:null,now:clock()});
 assert.deepEqual(reports(x.file).map(r=>r.id),['ceep-3-enrichment_error-1'],'it is minted into its own interval');
}
{
 // ABA: the record moved (parked, running, parked) after the confirmation: the stale text seals nothing
 const w=world();
 await attempt(w,{counts:counts(1)});
 const before=recText(w);
 sqlite(w.file,`UPDATE projection_run SET summary_json='{"phase":"running","instance":"wfi-a","seq":0,"wakeAt":null,"successor":null,"at":"2026-12-04T00:00:00.000Z"}' WHERE projection='catalog_enrichment_run'`);
 sqlite(w.file,`UPDATE projection_run SET summary_json='{"phase":"retired","instance":"wfi-a","seq":0,"wakeAt":null,"successor":null,"at":"2026-12-04T00:00:01.000Z"}' WHERE projection='catalog_enrichment_run'`);
 assert.equal(await Episode.storeEpisodeBoundary(w.env,{gen:1,instance:'wfi-a',phase:'retired',recordText:before}),null,'same instance and phase, different record');
 assert.equal((await Episode.storeEpisodeBoundary(w.env,{gen:1,instance:'wfi-a',phase:'retired',recordText:recText(w)})).through,1);
}
{
 // a note that stored but whose transition batch never ran: the close mints the transition in its own batch, before the final
 const w=world();
 await Episode.acquireEpisodeLease(w.env,{leaseId:'lease-n-1',now:clock()});release(w.file); // generation 1 was taken
 await w.env.DB.prepare(Episode.EPISODE_NOTE_INSERT).bind(1,0,3,3,2,5,JSON.stringify({tmdb:{requests:3,transport:0,failed:0,cooldownSkips:0}}),clock()).run();
 assert.equal(reports(w.file).length,0);
 await boundary(w,1);
 assert.deepEqual(reports(w.file).map(r=>r.id).sort(),['ceep-1-enrichment_error-1','ceep-1-final','ceep-1-sql_warning-1']);
}

console.log('catalog enrichment episode producer: ok');
