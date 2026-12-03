// AIR-718 (ADR 0230 decision 10): the Monitor's read-only visibility fact for the Events publication index.
// Offline: scratch SQLite through the real migrations, no production read or write. Proves: schema absent is inert, zero, pending by the D1 outbox
// carriers (legacy and delivered rows excluded), unavailable and unknown carriers typed, partial versus unknown, bounded and write-free reads, and that
// the fact reaches the Monitor document without becoming a stream, an issue or an alert.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import * as Publication from '../src/event-publication.js';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,plain,g} from './ratings-harness.mjs';

const exec=(file,sql)=>{const r=spawnSync('sqlite3',[file],{input:'PRAGMA foreign_keys=ON;\n'+sql,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
const T='2026-12-01T10:00:00.000Z';

// 1. Absent: version 56, nothing installed. Inert, one probe, no further read.
{
 const queries=[];const db=d1Standin(migrated(56),{onQuery:text=>queries.push(text)});
 const facts=await Publication.readPublicationMonitorFacts({DB:db});
 assert.deepEqual(facts,{active:false,readable:true,admission:'off',head:null,pending:null,partial:false,uncounted:[]});
 assert.equal(queries.length,1,'only the schema probe');
}
// 2. Installed and empty: head seq 0, zero pending, still partial (uncounted carriers are named, not counted).
{
 const queries=[];const db=d1Standin(migrated(57),{onQuery:text=>queries.push(text)});
 const facts=await Publication.readPublicationMonitorFacts({DB:db,EVENTS_PUBLICATION:'on'});
 assert.equal(facts.active,true);assert.equal(facts.readable,true);assert.equal(facts.admission,'on');
 assert.deepEqual(facts.head,{seq:0,publishedAt:null});
 assert.deepEqual(facts.pending,{known:0,oldestAt:null,byCarrier:{letterboxd_slot_event:0,canonical_producer_outcome:0,catalog_enrichment_tick:0,prediction_event_outbox:0},unknown:[]});
 assert.equal(facts.partial,true);assert.deepEqual(facts.uncounted,[...Publication.PUBLICATION_UNCOUNTED_CARRIERS]);
 assert.equal(queries.length,6,'probe, head and four counts: bounded');
 assert.ok(queries.every(text=>/^\s*SELECT/i.test(text)),'read-only');
 assert.ok(!queries.some(text=>/events\/items|list\(/i.test(text)),'no R2 object is counted');
}
// 3. Head and pending from real rows: new-mode pending counted, legacy (NULL) and delivered excluded, oldest by carrier.
{
 const file=migrated(57);const db=d1Standin(file);
 exec(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('ev-a','epg','${T}','2026-12-01T10:05:00.000Z','events/pub/ev-a.json'),('ev-b','epg','${T}','2026-12-01T10:06:00.000Z','events/pub/ev-b.json');
INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivered_at,delivery_attempts,pub_mode) VALUES
 ('t1','2026-12-01T08:00:00.000Z','2026-12-01T08:10:00.000Z','finished','{}',NULL,0,2),
 ('t2','2026-12-01T09:00:00.000Z','2026-12-01T09:10:00.000Z','stopped','{}',NULL,1,2),
 ('t3','2026-12-01T07:00:00.000Z','2026-12-01T07:10:00.000Z','finished','{}',NULL,0,NULL),
 ('t4','2026-12-01T06:00:00.000Z','2026-12-01T06:10:00.000Z','finished','{}','2026-12-01T06:11:00.000Z',1,2),
 ('t5','2026-12-01T09:50:00.000Z',NULL,'started','{}',NULL,0,2);
INSERT INTO prediction_event_outbox (event_key,kind,event_id,at,journal_key,state,attempts,since,settled_at,payload_digest,payload_compacted,event_json) VALUES
 ('pe-new-1','stop','e1','${T}','events/pub/e1.json','pending',0,'2026-12-01T09:30:00.000Z',NULL,'${'a'.repeat(64)}',0,'{}'),
 ('pe-old-1','stop','e2','${T}','events/items/9999999999999-e2.json','pending',0,'2026-12-01T05:00:00.000Z',NULL,'${'b'.repeat(64)}',0,'{}'),
 ('pe-new-2','stop','e3','${T}','events/pub/e3.json','delivered',1,'2026-12-01T04:00:00.000Z','2026-12-01T04:30:00.000Z','${'c'.repeat(64)}',0,'{}');`);
 const facts=await Publication.readPublicationMonitorFacts({DB:db});
 assert.deepEqual(facts.head,{seq:2,publishedAt:'2026-12-01T10:06:00.000Z'});
 assert.deepEqual(facts.pending.byCarrier,{letterboxd_slot_event:0,canonical_producer_outcome:0,catalog_enrichment_tick:2,prediction_event_outbox:1});
 assert.equal(facts.pending.known,3);assert.equal(facts.pending.oldestAt,'2026-12-01T08:10:00.000Z');
 assert.deepEqual(facts.pending.unknown,[]);
 assert.equal(facts.admission,'off','the flag is shown as configured, never changed');
}
// 4. Unavailable: D1 failing the probe, the head, or one carrier. Typed, never a guess; a failed carrier is unknown, the rest stay known.
{
 const broken={prepare(){return {first:async()=>{throw new Error('d1 down');}};}};
 assert.deepEqual(await Publication.readPublicationMonitorFacts({DB:broken}),{active:null,readable:false,reason:'event_publication_schema_unreadable',admission:'off'});
 assert.equal((await Publication.readPublicationMonitorFacts({})).reason,'event_publication_no_database');
 const file=migrated(57);
 const head=await Publication.readPublicationMonitorFacts({DB:d1Standin(file,{onQuery:text=>{if(/ORDER BY seq DESC LIMIT 1/.test(text)&&!/MAX/.test(text))throw new Error('d1 down');}})});
 assert.deepEqual(head,{active:true,readable:false,reason:'event_publication_head_unreadable',admission:'off'});
 const one=await Publication.readPublicationMonitorFacts({DB:d1Standin(file,{onQuery:text=>{if(/FROM canonical_producer_outcome/.test(text))throw new Error('d1 down');}}),EVENTS_PUBLICATION:'bogus'});
 assert.equal(one.readable,true);assert.equal(one.admission,'invalid');
 assert.equal(one.pending.byCarrier.canonical_producer_outcome,undefined,'no number is invented for an unread carrier');
 assert.deepEqual(one.pending.unknown,['canonical_producer_outcome']);assert.equal(one.pending.known,0);
 // a mis-shaped schema is a fault, never absent
 const bad=migrated(57);exec(bad,'DROP TRIGGER event_publication_no_update;');
 assert.equal((await Publication.readPublicationMonitorFacts({DB:d1Standin(bad)})).reason,'event_publication_schema_invalid');
}
// 5. The Monitor stores and shows the fact beside the streams, and raises nothing from it.
{
 const H=3600000,T0=Date.parse('2026-11-06T22:00:00Z');
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+fs.readFileSync('src/monitor.js','utf8'),ctx);
 const calls=[];
 ctx.fetch=async(url,options={})=>{calls.push({url:String(url),method:options.method||'GET'});return new Response('',{status:200});};
 ctx.RatingsOrchestration={async readModel(){return {mode:'cloudflare',health:'healthy',failure:null};}};
 const published=new Date(T0-3*H).toISOString();
 bucket.set('sync.json',{runId:'run-a',stage:'complete',updatedAt:published,failures:[]});
 bucket.set('epg/published-generation.json',{programmeRunId:'run-a',phase:'published'});
 bucket.set('epg/resolver-continuation.json',{stage:'complete',reason:null,at:published,hopId:'hop-a',remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:'run-a'});
 bucket.set('epg/discovery-status.json',{stage:'complete',programmeRunId:'run-a',hopId:'hop-a',finishedAt:published,remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0,error:null});
 bucket.set('enrichment/prediction-queue.json',{pending:[],refreshedAt:published,lastBatch:null});
 const env=baseEnv(bucket,{MONITOR:'on',MONITOR_WEBHOOK_URL:'https://hooks.example/alert'});
 const M=g(ctx,'Monitor');
 const without=plain(await M.run(env,{now:T0}));
 assert.equal(plain(await M.status(env,T0)).eventPublication,undefined,'a Worker without the module stores no fact');
 const fact={active:true,readable:true,admission:'on',head:{seq:7,publishedAt:'2026-11-06T21:00:00.000Z'},pending:{known:3,oldestAt:'2026-11-06T20:00:00.000Z',byCarrier:{},unknown:[]},partial:true,uncounted:['run_record_events']};
 ctx.readPublicationMonitorFacts=async()=>fact;
 const withFact=plain(await M.run(env,{now:T0+H}));
 const status=plain(await M.status(env,T0+H));
 assert.deepEqual(status.eventPublication,fact);
 assert.ok(!status.streams.some(stream=>/publication/.test(stream.stream)),'never a stream');
 assert.equal(status.overall,'healthy','the verdict is not read from it');
 assert.equal(without.ran,true);assert.equal(withFact.ran,true);
 ctx.readPublicationMonitorFacts=async()=>{throw new Error('boom');};
 await M.run(env,{now:T0+2*H});
 assert.deepEqual(plain(await M.status(env,T0+2*H)).eventPublication,{active:null,readable:false,reason:'event_publication_unreadable'},'a failing read is typed, the tick still completes');
 assert.equal(calls.filter(item=>item.method==='POST'&&/hooks\.example/.test(item.url)).length,0,'no alert, no Telegram message from the fact');
}
console.log('event publication monitor fact tests passed');
