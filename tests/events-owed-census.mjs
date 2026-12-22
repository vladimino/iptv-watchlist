import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 S-count: src/events-owed-census.js counts every carrier that can still owe an Event, UNFILTERED, and never reads an unknown or filtered carrier as zero.
// Real migrations on scratch sqlite for the SQL; an in-memory bucket for the R2 carriers; injected failures and malformed aggregates for the fail-closed typing.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import * as Census from '../src/events-owed-census.js';
import * as Adapter from '../src/started-events-d1.js';
import {CHECKPOINT_KEY} from '../src/catalog-poster-weekly.js';

const D='0'.repeat(64);
const outbox=(key,state,since,journal='events/pub/'+key)=>`INSERT INTO prediction_event_outbox (event_key,kind,event_id,at,journal_key,state,attempts,since,payload_digest,payload_compacted,event_json,settled_at) VALUES ('${key}','stop','id-${key}','2026-12-01T00:00:00.000Z','${journal}','${state}',0,'${since}','${D}',0,'{}',${state==='delivered'||state==='superseded'?"'2026-12-01T00:00:01.000Z'":'NULL'});`;
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const sha256=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const memoryBucket=(records={})=>{
 const store=new Map(Object.entries(records));
 return {
  store,
  async get(key){
   if(!store.has(key))return null;
   const body=store.get(key);
   return {etag:'e-'+key,json:async()=>structuredClone(body),text:async()=>JSON.stringify(body)};
  }
 };
};
const emptyWorkflow={outbox:[]};
const posterCheckpoint=(outbox=[])=>({schemaVersion:1,runId:'run-1',weekStart:'2026-12-13T00:00:00.000Z',status:'completed',lastCompletedAt:'2026-12-14T03:24:00.000Z',retryAttempts:0,outbox});
const posterEntry=(id,deliveredAt=null)=>({id,at:'2026-12-14T03:24:00.000Z',payload:{id,type:'catalog_posters'},deliveredAt});
const seedDiscovery=(file,record=emptyWorkflow)=>{
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 sql(file,`UPDATE discovery_workflow SET payload_json='${JSON.stringify(record).replace(/'/g,"''")}' WHERE id=1`);
};
const world=({bucket=memoryBucket(),discovery=emptyWorkflow,eventsD1=true}={})=>{
 const file=migrated();
 sql(file,"UPDATE started_authority SET mode='d1', generation=1, writes='open' WHERE id=1");
 if(discovery)seedDiscovery(file,discovery);
 if(eventsD1)switchEventsToD1(file);
 return {file,env:{DB:d1Standin(file),...(bucket?{BUCKET:bucket}:{})},bucket};
};

// 1. an empty readable world: every carrier counted 0, complete and zero, with the honest consistency label
{
 const w=world();
 const census=await Census.readOwedCensus(w.env);
 assert.equal(census.complete,true,JSON.stringify(census.carriers));assert.equal(census.zero,true);assert.equal(census.consistency,'per_statement_observations');
 assert.deepEqual(Object.keys(census.carriers),[...Census.OWED_CENSUS_CARRIERS]);
 for(const item of Object.values(census.carriers))assert.deepEqual(item,{state:'counted',count:0,oldestAt:null});
}

// 2. exact counts: pending and quarantined Prediction rows are separate and unfiltered by journal_key; delivered and superseded are not owed; only a Started witness absent from event_record is owed
{
 const w=world();
 sql(w.file,outbox('key-a1','pending','2026-12-02T00:00:00.000Z')+outbox('key-a2','pending','2026-12-01T00:00:00.000Z','events/other/key-a2')+outbox('key-q1','quarantined','2026-12-03T00:00:00.000Z')+outbox('key-d1','delivered','2026-12-01T00:00:00.000Z')+outbox('key-s1','superseded','2026-12-01T00:00:00.000Z'));
 const ev=(id,n)=>({id,type:'started',at:new Date(Date.parse('2026-12-09T10:00:00.000Z')+n*1000).toISOString(),film:{id:'tmdb_11',title:'Один',year:1999,tmdb:'11'}});
 const first=ev('00000000-0000-4000-8000-000000000001',1);
 assert.equal((await Adapter.commitMarkVisible(w.env,{previous:null,mark:{id:'tmdb_11',started:true,startedAt:first.at,lastEvent:first}})).ok,true);
 sql(w.file,`INSERT INTO started_mark (id,started,started_at,last_event_json,rev) VALUES ('tmdb_12',1,'2026-12-09T11:00:00.000Z','${JSON.stringify(ev('00000000-0000-4000-8000-000000000002',2))}',1);`);
 sql(w.file,"INSERT INTO started_mark (id,started,started_at,last_event_json,rev) VALUES ('tmdb_13',0,NULL,NULL,1);");
 const census=await Census.readOwedCensus(w.env);
 assert.equal(census.complete,true);assert.equal(census.zero,false);
 assert.equal(census.carriers.prediction_event_outbox_pending.count,2,'both pending rows, including the one a pub_mode/journal filter would hide');
 assert.equal(census.carriers.prediction_event_outbox_pending.oldestAt,'2026-12-01T00:00:00.000Z');
 assert.equal(census.carriers.prediction_event_outbox_quarantined.count,1);
 assert.equal(census.carriers.started_owed_witness.count,1,'only the undelivered witness; the delivered one and the event-less legacy mark are not owed');
 assert.equal(census.carriers.letterboxd_slot_event.count,0);assert.equal(census.carriers.canonical_producer_outcome.count,0);
}

// 3. Discovery outbox, tick and residualLegacy are exact; a missing outbox is unknown, never zero
{
 const w=world({discovery:{outbox:[{type:'discovery',id:'discovery-hour-abcd-20261214T03'},{type:'legacy',id:'x'}],tick:{chain:'open'}}});
 const census=await Census.readOwedCensus(w.env);
 assert.equal(census.carriers.discovery_outbox.count,2);
 assert.equal(census.carriers.discovery_tick.count,1);
 assert.equal(census.carriers.discovery_residual_legacy.count,2,'tick plus the non-discovery outbox entry');
 sql(w.file,"UPDATE discovery_workflow SET payload_json='{}' WHERE id=1");
 const missing=await Census.readOwedCensus(w.env);
 assert.equal(missing.complete,false);assert.equal(missing.zero,false);
 assert.equal(missing.carriers.discovery_outbox.state,'unknown');assert.equal(missing.carriers.discovery_outbox.count,null);
}

// 4. Discovery ledgers: holds are counted, filtered is never zero, a missing bucket is unknown
{
 const held=world({bucket:memoryBucket({'events/discovery-report-faults.json':{schemaVersion:2,faults:[['abcd1234','20261214T03',0,1]]}})});
 const census=await Census.readOwedCensus(held.env);
 assert.equal(census.carriers.discovery_ledgers.state,'counted');assert.equal(census.carriers.discovery_ledgers.count,1);
 const filtered=world({bucket:memoryBucket({'events/discovery-report-faults.json':{schemaVersion:2,faults:[['not-a-tuple']]}})});
 const filteredCensus=await Census.readOwedCensus(filtered.env);
 assert.equal(filteredCensus.complete,false);assert.equal(filteredCensus.zero,false);
 assert.deepEqual(filteredCensus.carriers.discovery_ledgers,{state:'filtered',count:null,oldestAt:null});
 const noBucket=world({bucket:null});
 const unknown=await Census.readOwedCensus(noBucket.env);
 assert.equal(unknown.complete,false);assert.equal(unknown.zero,false);
 assert.equal(unknown.carriers.discovery_ledgers.state,'unknown');assert.equal(unknown.carriers.discovery_ledgers.count,null);
 assert.equal(unknown.carriers.poster_outbox.state,'unknown');assert.equal(unknown.carriers.taste_owed.state,'unknown');
}

// 5. Poster outbox counts undelivered entries; a malformed checkpoint is unknown; an absent checkpoint is zero
{
 const owed=world({bucket:memoryBucket({[CHECKPOINT_KEY]:posterCheckpoint([posterEntry('catalog_posters-2026-12-13-ready'),posterEntry('catalog_posters-2026-12-13-done','2026-12-14T04:00:00.000Z')])})});
 assert.equal((await Census.readOwedCensus(owed.env)).carriers.poster_outbox.count,1);
 const bad=world({bucket:memoryBucket({[CHECKPOINT_KEY]:{schemaVersion:1,outbox:[]}})});
 const badCensus=await Census.readOwedCensus(bad.env);
 assert.equal(badCensus.carriers.poster_outbox.state,'unknown');assert.equal(badCensus.carriers.poster_outbox.count,null);
}

// 6. Taste owed is the current expected version with no Event; a delivered Event is not owed; a historical current without the marker is not owed
{
 const current={version:3,updatedAt:'2026-12-10T12:00:00.000Z',profileHash:D,tasteProfileEventExpected:true,publicationMode:2};
 const owed=world({bucket:memoryBucket({'enrichment/profile/current.json':current})});
 const owedCensus=await Census.readOwedCensus(owed.env);
 assert.equal(owedCensus.carriers.taste_owed.count,1);assert.equal(owedCensus.carriers.taste_owed.oldestAt,'2026-12-10T12:00:00.000Z');
 const at='2026-12-10T12:00:00.000Z',sort=String(9999999999999-Date.parse(at)).padStart(13,'0')+'1taste-profile-3';
 sql(owed.file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count,source_count) VALUES (70,'taste-profile-3','taste_profile','archive',0,'${at}','${at}','${sort}','${D}',0,'${D}','{}',0,0)`);
 assert.equal((await Census.readOwedCensus(owed.env)).carriers.taste_owed.count,0);
 const historical=world({bucket:memoryBucket({'enrichment/profile/current.json':{version:2,updatedAt:'2026-12-01T00:00:00.000Z'}})});
 assert.equal((await Census.readOwedCensus(historical.env)).carriers.taste_owed.count,0);
}

// 7. prediction d1 reads the version body; a hash mismatch is unknown, never zero
{
 const body={version:4,updatedAt:'2026-12-11T00:00:00.000Z',profileHash:D,tasteProfileEventExpected:true};
 const w=world({bucket:memoryBucket({'enrichment/profile/versions/4.json':body})});
 sql(w.file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 sql(w.file,`INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256) VALUES (4,'${D}',1,'2026-12-11T00:00:00.000Z','enrichment/profile/versions/4.json','${sha256(body)}')`);
 assert.equal((await Census.readOwedCensus(w.env)).carriers.taste_owed.count,1);
 sql(w.file,`UPDATE prediction_profile SET content_sha256='${'1'.repeat(64)}' WHERE version=4`);
 const mismatch=await Census.readOwedCensus(w.env);
 assert.equal(mismatch.carriers.taste_owed.state,'unknown');assert.equal(mismatch.carriers.taste_owed.count,null);
}

// 8. installed Discovery that is not d1/open is unknown, never the R2 fallback and never zero
{
 const w=world({discovery:null,bucket:memoryBucket({'epg/discovery-workflow.json':{outbox:[]}})});
 const census=await Census.readOwedCensus(w.env);
 assert.equal(census.carriers.discovery_outbox.state,'unknown');assert.equal(census.carriers.discovery_tick.state,'unknown');
}

// 9. a carrier whose statement fails, or whose aggregate is malformed, is unknown: complete and zero are false, the other carriers stay counted
{
 const w=world();
 const failOn=pattern=>({DB:{prepare:statement=>{const real=w.env.DB.prepare(statement);return pattern.test(statement)?{bind:()=>({first:async()=>{throw new Error('boom');}}),first:async()=>{throw new Error('boom');}}:real;}},BUCKET:w.env.BUCKET});
 const census=await Census.readOwedCensus(failOn(/canonical_producer_outcome/));
 assert.equal(census.complete,false);assert.equal(census.zero,false);
 assert.deepEqual(census.carriers.canonical_producer_outcome,{state:'unknown',count:null,oldestAt:null});
 assert.equal(census.carriers.letterboxd_slot_event.state,'counted');
 for(const bad of [null,undefined,'',' ',-1,1.5,'1.5','x',[],false]){
  const malformed={DB:{prepare:statement=>/prediction_event_outbox WHERE state='quarantined'/.test(statement)?{bind:()=>({first:async()=>({n:bad,oldest:null})}),first:async()=>({n:bad,oldest:null})}:w.env.DB.prepare(statement)},BUCKET:w.env.BUCKET};
  const result=await Census.readOwedCensus(malformed);
  assert.equal(result.complete,false,JSON.stringify(bad));assert.equal(result.zero,false);assert.equal(result.carriers.prediction_event_outbox_quarantined.state,'unknown');
 }
 const noRow={DB:{prepare:statement=>/started_mark/.test(statement)?{bind:()=>({first:async()=>null}),first:async()=>null}:w.env.DB.prepare(statement)},BUCKET:w.env.BUCKET};
 assert.equal((await Census.readOwedCensus(noRow)).carriers.started_owed_witness.state,'unknown','no row is not zero');
}

// 10. no database: everything unknown
for(const env of [undefined,{},{DB:{}}]){
 const census=await Census.readOwedCensus(env);
 assert.equal(census.complete,false);assert.equal(census.zero,false);
 assert.ok(Object.values(census.carriers).every(item=>item.state==='unknown'&&item.count===null));
}
console.log('events owed census: exact unfiltered counts, unknown or filtered never zero, no database is unknown');
