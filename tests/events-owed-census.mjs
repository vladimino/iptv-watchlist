// AIR-720 S-count (slice 2): src/events-owed-census.js counts the D1 carriers that can still owe an Event, UNFILTERED, and never reads an unknown as zero.
// Real migrations on scratch sqlite for the SQL; injected failures and malformed aggregates for the fail-closed typing.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import * as Census from '../src/events-owed-census.js';
import * as Adapter from '../src/started-events-d1.js';

const D='0'.repeat(64);
const outbox=(key,state,since,journal='events/pub/'+key)=>`INSERT INTO prediction_event_outbox (event_key,kind,event_id,at,journal_key,state,attempts,since,payload_digest,payload_compacted,event_json,settled_at) VALUES ('${key}','stop','id-${key}','2026-12-01T00:00:00.000Z','${journal}','${state}',0,'${since}','${D}',0,'{}',${state==='delivered'||state==='superseded'?"'2026-12-01T00:00:01.000Z'":'NULL'});`;
const world=()=>{const file=migrated();sql(file,"UPDATE started_authority SET mode='d1', generation=1, writes='open' WHERE id=1");switchEventsToD1(file);return {file,env:{DB:d1Standin(file)}};};

// 1. an empty database: every carrier counted 0, complete and zero, with the honest consistency label; the SQL of every carrier is valid against the real schema
{
 const w=world();
 const census=await Census.readOwedCensus(w.env);
 assert.equal(census.complete,true);assert.equal(census.zero,true);assert.equal(census.consistency,'per_statement_observations');
 assert.deepEqual(Object.keys(census.carriers),[...Census.OWED_CENSUS_CARRIERS]);
 for(const item of Object.values(census.carriers))assert.deepEqual(item,{state:'counted',count:0,oldestAt:null});
}

// 2. exact counts: pending and quarantined Prediction rows are separate and unfiltered by journal_key; delivered and superseded are not owed; only a Started witness absent from event_record is owed
{
 const w=world();
 sql(w.file,outbox('key-a1','pending','2026-12-02T00:00:00.000Z')+outbox('key-a2','pending','2026-12-01T00:00:00.000Z','events/other/key-a2')+outbox('key-q1','quarantined','2026-12-03T00:00:00.000Z')+outbox('key-d1','delivered','2026-12-01T00:00:00.000Z')+outbox('key-s1','superseded','2026-12-01T00:00:00.000Z'));
 const ev=(id,n)=>({id,type:'started',at:new Date(Date.parse('2026-12-09T10:00:00.000Z')+n*1000).toISOString(),film:{id:'tmdb_11',title:'Один',year:1999,tmdb:'11'}});
 // one delivered witness (published), one owed witness (mark committed, event never delivered because the writer is closed), one legacy mark without any event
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

// 3. a carrier whose statement fails, or whose aggregate is malformed, is unknown: complete and zero are false, the other carriers stay counted
{
 const w=world();
 const failOn=pattern=>({DB:{prepare:statement=>{const real=w.env.DB.prepare(statement);return pattern.test(statement)?{first:async()=>{throw new Error('boom');}}:real;}}});
 const census=await Census.readOwedCensus(failOn(/canonical_producer_outcome/));
 assert.equal(census.complete,false);assert.equal(census.zero,false);
 assert.deepEqual(census.carriers.canonical_producer_outcome,{state:'unknown',count:null,oldestAt:null});
 assert.equal(census.carriers.letterboxd_slot_event.state,'counted');
 for(const bad of [null,undefined,'',' ',-1,1.5,'1.5','x',[],false]){
  const malformed={DB:{prepare:statement=>/prediction_event_outbox WHERE state='quarantined'/.test(statement)?{first:async()=>({n:bad,oldest:null})}:w.env.DB.prepare(statement)}};
  const result=await Census.readOwedCensus(malformed);
  assert.equal(result.complete,false,JSON.stringify(bad));assert.equal(result.zero,false);assert.equal(result.carriers.prediction_event_outbox_quarantined.state,'unknown');
 }
 const noRow={DB:{prepare:statement=>/started_mark/.test(statement)?{first:async()=>null}:w.env.DB.prepare(statement)}};
 assert.equal((await Census.readOwedCensus(noRow)).carriers.started_owed_witness.state,'unknown','no row is not zero');
}

// 4. no database: everything unknown
for(const env of [undefined,{},{DB:{}}]){
 const census=await Census.readOwedCensus(env);
 assert.equal(census.complete,false);assert.equal(census.zero,false);
 assert.ok(Object.values(census.carriers).every(item=>item.state==='unknown'&&item.count===null));
}
console.log('events owed census: exact unfiltered counts, unknown never zero, no database is unknown');
