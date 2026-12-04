// AIR-718 (ADR 0230 decision 10): the Monitor's read-only visibility fact for the Events publication index.
// Offline: scratch SQLite through the real migrations, no production read or write. Proves: schema absent is inert, zero, pending by the D1 outbox
// carriers (legacy and delivered rows excluded), unavailable and unknown carriers typed, partial versus unknown, bounded and write-free reads, and that
// the fact reaches the Monitor document without becoming a stream, an issue or an alert.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import * as Publication from '../src/event-publication.js';
import * as Store from '../src/catalog-enrichment-store.js';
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
// Real rows on the real schema (v57 and v58): a mode-2 pending, a legacy pending and a delivered row in EACH carrier, so the counts, the oldest time and the
// exclusions are proven on every carrier. The two Letterboxd and Producer carriers are seeded straight into the real tables (their writers need a vm world and a
// chain; those paths are proven in event-publication-s1 and -s2), under the real constraints and triggers.
const ARM='UPDATE film_person_baseline SET state=\'loading\',reference=\'t\' WHERE id=1;UPDATE film_person_baseline SET state=\'verified\' WHERE id=1;UPDATE film_person_authority SET mode=\'prepared\',generation=1 WHERE id=1;UPDATE film_person_authority SET mode=\'d1\',generation=2 WHERE id=1;';
const pad=n=>'x'.repeat(n);
function slotRows(key,pubMode,status,{at,ratingsAt}){
 const closed=status==='delivered'?"'2026-12-01T10:30:00.000Z'":"'2026-12-01T10:30:00.000Z'";
 return `INSERT INTO letterboxd_slot (slot_key,due_at,series,epoch,status,phase,budget_consecutive,budget_total,closed_at,updated_at,revision,write_id,pub_mode) VALUES ('${key}','2026-12-01T10:00:00.000Z',1,1,'finished','done',0,0,${closed},'2026-12-01T10:30:00.000Z',1,'w',${pubMode});
INSERT INTO letterboxd_slot_event (slot_key,type,event_key,at,payload_json,status,attempts,delivered_at) VALUES
 ('${key}','ratings','k-${key}-r','${ratingsAt}','{}','${status}',0,${status==='delivered'?"'2026-12-01T11:00:00.000Z'":'NULL'}),
 ('${key}','watchlist','k-${key}-w','${at}','{}','${status}',0,${status==='delivered'?"'2026-12-01T11:00:00.000Z'":'NULL'});`;
}
function outcomeRow(id,at,pubMode){
 return `INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,pub_mode) VALUES ('${id}','run-p',1,'stopped',1,'${at}',0,'pending',0,'${at}','${at}',${pubMode});`;
}
function seed(file,{history=0}={}){
 exec(file,ARM+`
INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('ev-a','epg','${T}','2026-12-01T10:05:00.000Z','events/pub/ev-a.json'),('ev-b','epg','${T}','2026-12-01T10:06:00.000Z','events/pub/ev-b.json');
`+slotRows('2026-12-01T1100',2,'pending',{at:'2026-12-01T11:20:00.000Z',ratingsAt:'2026-12-01T11:10:00.000Z'})
 +slotRows('2026-12-01T0900',"NULL",'pending',{at:'2026-12-01T09:20:00.000Z',ratingsAt:'2026-12-01T09:10:00.000Z'})
 +slotRows('2026-12-01T0700',2,'delivered',{at:'2026-12-01T07:20:00.000Z',ratingsAt:'2026-12-01T07:10:00.000Z'})
 +outcomeRow('canonical_producer-new-pending-0000000001','2026-12-01T08:00:00.000Z',2)
 +outcomeRow('canonical_producer-legacy-pending-00000001','2026-12-01T06:00:00.000Z','NULL')
 +outcomeRow('canonical_producer-new-delivered-000000001','2026-12-01T05:00:00.000Z',2)
 +"UPDATE canonical_producer_outcome SET state='delivered',delivered_at='2026-12-01T05:30:00.000Z',attempts=1 WHERE id='canonical_producer-new-delivered-000000001';"
 +`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'${T}','test');
INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivered_at,delivery_attempts,pub_mode) VALUES
 ('t1','2026-12-01T08:00:00.000Z','2026-12-01T08:10:00.000Z','finished','{}',NULL,0,2),
 ('t2','2026-12-01T09:00:00.000Z','2026-12-01T09:10:00.000Z','stopped','{}',NULL,1,2),
 ('t3','2026-12-01T07:00:00.000Z','2026-12-01T07:10:00.000Z','finished','{}',NULL,0,NULL),
 ('t4','2026-12-01T06:00:00.000Z','2026-12-01T06:10:00.000Z','finished','{}','2026-12-01T06:11:00.000Z',1,2),
 ('t5','2026-12-01T09:50:00.000Z',NULL,'started','{}',NULL,0,2);
INSERT INTO prediction_event_outbox (event_key,kind,event_id,at,journal_key,state,attempts,since,settled_at,payload_digest,payload_compacted,event_json) VALUES
 ('pe-new-1','stop','e1','${T}','events/pub/e1.json','pending',0,'2026-12-01T09:30:00.000Z',NULL,'${'a'.repeat(64)}',0,'{}'),
 ('pe-old-1','stop','e2','${T}','events/items/9999999999999-e2.json','pending',0,'2026-12-01T05:00:00.000Z',NULL,'${'b'.repeat(64)}',0,'{}'),
 ('pe-new-2','stop','e3','${T}','events/pub/e3.json','delivered',1,'2026-12-01T04:00:00.000Z','2026-12-01T04:30:00.000Z','${'c'.repeat(64)}',0,'{}'),
 ('pe-new-q','stop','e4','${T}','events/pub/e4.json','quarantined',3,'2026-12-01T03:00:00.000Z',NULL,'${'d'.repeat(64)}',0,'{}');`);
 if(history>0){
  // Retained history: delivered rows that are never deleted. They must not enter any indexed pending range.
  const rows=Array.from({length:history},(_,i)=>i);
  exec(file,'BEGIN;'+rows.map(i=>`INSERT INTO prediction_event_outbox (event_key,kind,event_id,at,journal_key,state,attempts,since,settled_at,payload_digest,payload_compacted,event_json) VALUES ('hist-row-${i}','stop','h${i}','${T}','events/pub/h${i}.json','delivered',1,'2026-11-01T00:00:00.000Z','2026-11-01T01:00:00.000Z','${'e'.repeat(64)}',0,'{}');`).join('\n')+'COMMIT;');
 }
}
const store=async(file,{onQuery=null}={})=>Store.readMonitorFacts({DB:d1Standin(file,{onQuery})},{now:Date.parse('2026-12-01T12:00:00.000Z')});

// 2. Installed and empty: head seq 0, zero pending for the three indexed carriers, the tick carrier UNKNOWN without the catalog pass, still partial.
{
 const queries=[];const db=d1Standin(migrated(57),{onQuery:text=>queries.push(text)});
 const facts=await Publication.readPublicationMonitorFacts({DB:db,EVENTS_PUBLICATION:'on'});
 assert.equal(facts.active,true);assert.equal(facts.readable,true);assert.equal(facts.admission,'on');
 assert.deepEqual(facts.head,{seq:0,publishedAt:null});
 assert.deepEqual(facts.pending,{known:0,oldestAt:null,byCarrier:{letterboxd_slot_event:0,canonical_producer_outcome:0,prediction_event_outbox:0},unknown:['catalog_enrichment_tick']});
 assert.equal(facts.partial,true);assert.deepEqual(facts.uncounted,[...Publication.PUBLICATION_UNCOUNTED_CARRIERS]);
 assert.equal(queries.length,5,'probe, head and three indexed counts: bounded');
 assert.ok(queries.every(text=>/^\s*SELECT/i.test(text)),'read-only');
 assert.ok(!queries.some(text=>/FROM\s+catalog_enrichment_tick/i.test(text)),'the publication reader never queries the tick history');
 assert.ok(!queries.some(text=>/events\/items|list\(/i.test(text)),'no R2 object is counted');
 const empty=await Publication.readPublicationMonitorFacts({DB:d1Standin(migrated(57))},{catalogTicks:{count:0,oldestAt:null}});
 assert.deepEqual(empty.pending,{known:0,oldestAt:null,byCarrier:{letterboxd_slot_event:0,canonical_producer_outcome:0,catalog_enrichment_tick:0,prediction_event_outbox:0},unknown:[]});
}
// 3. Real rows in every carrier, on v57 and on v58 (the migration window ends at 0058): mode-2 pending counted, legacy pending, delivered, started and
// quarantined rows excluded; the tick carrier comes from the catalog read's single pass; totals and the oldest time are asserted.
for(const version of [57,58]){
 const file=migrated(version);seed(file);
 const aggregate=await store(file);
 assert.equal(aggregate.configured,true);
 assert.equal(aggregate.delivery.pending,3,'the existing delivery aggregate is unchanged: every undelivered terminal run, legacy included');
 assert.equal(aggregate.delivery.oldestAt,'2026-12-01T07:10:00.000Z');
 assert.deepEqual(aggregate.delivery.publication,{count:2,oldestAt:'2026-12-01T08:10:00.000Z'},'the new-mode subset of the SAME pass');
 const facts=await Publication.readPublicationMonitorFacts({DB:d1Standin(file)},{catalogTicks:aggregate.delivery.publication});
 assert.deepEqual(facts.head,{seq:2,publishedAt:'2026-12-01T10:06:00.000Z'},version+': head');
 assert.deepEqual(facts.pending.byCarrier,{letterboxd_slot_event:2,canonical_producer_outcome:1,catalog_enrichment_tick:2,prediction_event_outbox:1},version+': per carrier');
 assert.equal(facts.pending.known,6,version+': total');
 assert.equal(facts.pending.oldestAt,'2026-12-01T08:00:00.000Z',version+': oldest across carriers (the Producer outcome)');
 assert.deepEqual(facts.pending.unknown,[]);
 assert.equal(facts.admission,'off','the flag is shown as configured, never changed');
}
// Schema without migration 0057 (v56): the catalog read keeps the unchanged statement, no new-mode subset, no failure.
{
 const file=migrated(56);
 exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'${T}','test');
INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivered_at,delivery_attempts) VALUES ('t1','2026-12-01T08:00:00.000Z','2026-12-01T08:10:00.000Z','finished','{}',NULL,0);`);
 const aggregate=await store(file);
 assert.equal(aggregate.delivery.pending,1);assert.equal(aggregate.delivery.publication,undefined);
}
// One pass, never two: exactly one statement reads the undelivered terminal runs, with and without the column; a failing metadata lookup falls back to the
// unchanged statement and cannot change the catalog read.
for(const version of [56,58]){
 const file=migrated(version);
 exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'${T}','test');`);
 const seen=[];
 await store(file,{onQuery:text=>{if(/delivered_at IS NULL/.test(text)&&/FROM catalog_enrichment_tick/.test(text))seen.push(text);}});
 assert.equal(seen.length,1,version+': one scan statement over the tick history');
}
{
 const file=migrated(58);seed(file);
 const aggregate=await store(file,{onQuery:text=>{if(/pragma_table_info/.test(text))throw new Error('d1 down');}});
 assert.equal(aggregate.configured,true);assert.equal(aggregate.delivery.pending,3);assert.equal(aggregate.delivery.publication,undefined,'no subset when the column check failed');
 const facts=await Publication.readPublicationMonitorFacts({DB:d1Standin(file)},{catalogTicks:aggregate.delivery.publication});
 assert.deepEqual(facts.pending.unknown,['catalog_enrichment_tick']);assert.equal(facts.pending.byCarrier.catalog_enrichment_tick,undefined);
}
// Malformed receipts are never a known zero: Number(null) is 0, so only a present non-negative integer counts.
{
 const file=migrated(58);
 for(const bad of [{count:null},{count:undefined},{count:'x'},{count:-1},{count:1.5},{count:true},{count:' '},{count:''},{count:[]},{count:[3]},{count:{}},{count:'3.5'},{count:'-1'},null,'3']){
  const facts=await Publication.readPublicationMonitorFacts({DB:d1Standin(file)},{catalogTicks:bad});
  assert.deepEqual(facts.pending.unknown,['catalog_enrichment_tick'],JSON.stringify(bad)+' is unknown');
 }
 for(const [table,column] of [['letterboxd_slot_event','n'],['canonical_producer_outcome','n'],['prediction_event_outbox','n']]){
  const real=d1Standin(file);
  const db={prepare(sql){const statement=real.prepare(sql);return {first:async()=>/COUNT\(\*\) AS n/.test(sql)&&sql.includes(table)?{n:null,oldest:null}:statement.first()};}};
  const facts=await Publication.readPublicationMonitorFacts({DB:db},{catalogTicks:{count:0,oldestAt:null}});
  assert.deepEqual(facts.pending.unknown,[table],table+': a NULL count is unknown, not zero');
  assert.equal(facts.pending.byCarrier[table],undefined);
 }
 const nullHead={prepare(sql){const real=d1Standin(file).prepare(sql);return {first:async()=>/ORDER BY seq DESC/.test(sql)?{seq:null,published_at:null}:real.first()};}};
 assert.equal((await Publication.readPublicationMonitorFacts({DB:nullHead},{catalogTicks:{count:0,oldestAt:null}})).reason,'event_publication_head_unreadable','a malformed head is unreadable, never seq 0');
}
{
 const facts=await Publication.readPublicationMonitorFacts({DB:d1Standin(migrated(58))},{catalogTicks:{count:' 3 ',oldestAt:null}});
 assert.equal(facts.pending.byCarrier.catalog_enrichment_tick,3,'a non-blank digit string is a count');
}
// The optional new-mode subset cannot change the existing catalog read: when only the enhanced statement (pub_n) is refused, the original aggregate runs once and the
// existing facts and verdict are unchanged, the publication carrier unknown; when the original statement also fails, its failure is the existing one.
{
 const file=migrated(58);seed(file);
 const now=Date.parse('2026-12-01T12:00:00.000Z');
 const plain1=JSON.parse(JSON.stringify(await store(file)));
 const seen=[];
 const refused=await store(file,{onQuery:text=>{if(/FROM catalog_enrichment_tick WHERE state IN/.test(text))seen.push(/pub_n/.test(text)?'enhanced':'original');if(/pub_n/.test(text))throw new Error('d1 statement refused');}});
 assert.deepEqual(seen,['enhanced','original'],'one fallback to the original aggregate, only after the failure');
 const expected=JSON.parse(JSON.stringify(plain1));delete expected.delivery.publication;
 assert.deepEqual(JSON.parse(JSON.stringify(refused)),expected,'delivery.pending and oldestAt are the original values; only the subset is missing');
 assert.equal(refused.delivery.pending,3);assert.equal(refused.delivery.oldestAt,'2026-12-01T07:10:00.000Z');
 const Policy=await import('../src/domain/monitor-policy.js');
 const verdict=facts=>JSON.parse(JSON.stringify(Policy.evaluateCatalogEnrichment(facts,now)));
 assert.deepEqual(verdict(refused),verdict(expected),'the catalog stream verdict is unchanged');
 assert.notDeepEqual(verdict(refused),verdict({error:true}),'not the unreadable verdict of the existing stream');
 assert.ok(!verdict(refused).issues.some(item=>/unreadable/.test(item.key)),'no unreadable issue');
 assert.deepEqual((await Publication.readPublicationMonitorFacts({DB:d1Standin(file)},{catalogTicks:refused.delivery.publication})).pending.unknown,['catalog_enrichment_tick']);
 // the original statement failing as well keeps the existing failure semantics
 await assert.rejects(()=>store(file,{onQuery:text=>{if(/FROM catalog_enrichment_tick WHERE state IN/.test(text))throw new Error('d1 down');}}));
}
// Boundedness: the plan of each count on the real v58 schema, with retained history (delivered rows are never deleted).
{
 const file=migrated(58);seed(file,{history:1500});
 const plan=sql=>{const r=spawnSync('sqlite3',[file],{input:'EXPLAIN QUERY PLAN '+sql+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
 const SQL=Publication.PUBLICATION_MONITOR_SQL;
 assert.match(plan(SQL.letterboxd_slot_event),/SEARCH e USING INDEX letterboxd_slot_event_pending \(status=\?\)/);
 assert.match(plan(SQL.letterboxd_slot_event),/SEARCH s USING INDEX sqlite_autoindex_letterboxd_slot_1/);
 assert.match(plan(SQL.canonical_producer_outcome),/USING INDEX canonical_producer_outcome_pending/,'the partial pending index holds only pending rows');
 assert.match(plan(SQL.prediction_event_outbox),/SEARCH prediction_event_outbox USING INDEX prediction_event_outbox_pending \(state=\?\)/);
 for(const sql of Object.values(SQL))assert.ok(!/SCAN (e|s|letterboxd_slot_event|prediction_event_outbox|catalog_enrichment_tick)\b(?! USING)/.test(plan(sql)),'no unindexed scan');
 // Retained history does not change the answers: only the pending range is read.
 const facts=await Publication.readPublicationMonitorFacts({DB:d1Standin(file)},{catalogTicks:{count:2,oldestAt:'2026-12-01T08:10:00.000Z'}});
 assert.equal(facts.pending.known,6);
 // The tick table, by contrast, has no pending index: its single existing pass is a SCAN, which is why this fact reuses that pass.
 assert.match(plan("SELECT COUNT(*) AS n,MIN(finished_at) AS oldest FROM catalog_enrichment_tick WHERE state IN ('finished','stopped') AND delivered_at IS NULL"),/SCAN catalog_enrichment_tick/);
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
 assert.deepEqual(one.pending.unknown,['canonical_producer_outcome','catalog_enrichment_tick']);assert.equal(one.pending.known,0);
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
// The Monitor hands the catalog read's single-pass subset to the fact, and a failed catalog read leaves the carrier unknown without touching either verdict.
{
 const T0=Date.parse('2026-11-06T22:00:00Z'),H=3600000;
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+fs.readFileSync('src/monitor.js','utf8'),ctx);
 ctx.fetch=async()=>new Response('',{status:200});
 ctx.RatingsOrchestration={async readModel(){return {mode:'cloudflare',health:'healthy',failure:null};}};
 const env=baseEnv(bucket,{MONITOR:'on',DB:{}});
 const M=g(ctx,'Monitor'),got=[];
 ctx.readPublicationMonitorFacts=async(_env,options)=>{got.push(options);return {active:true,readable:true};};
 ctx.CatalogEnrichmentStore={readMonitorFacts:async()=>({configured:false,reason:'no_control',delivery:{pending:3,oldestAt:null,publication:{count:2,oldestAt:'2026-12-01T08:10:00.000Z'}}})};
 await M.run(env,{now:T0});
 assert.deepEqual(plain(got[0]),{catalogTicks:{count:2,oldestAt:'2026-12-01T08:10:00.000Z'}});
 ctx.CatalogEnrichmentStore={readMonitorFacts:async()=>{throw new Error('d1 down');}};
 await M.run(env,{now:T0+H});
 assert.equal(got[1].catalogTicks,undefined,'a failed catalog read gives the publication fact no tick count');
}
console.log('event publication monitor fact tests passed');
