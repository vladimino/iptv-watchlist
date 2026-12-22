import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-785 / ADR 0240 decision 5, class (b): the Canonical Producer outcome Events are published to D1 by the EXISTING hourly drain, through the shared publisher, with the
// `canonical_producer_outcome` marker flip in the SAME batch. Offline: the REAL migrations on scratch sqlite, the REAL publisher (src/event-record-store.js), the REAL authority
// marker and the REAL `drainOutcomes`. INERT: the route is `d1` only after the Events marker switch (an owner L3 operation); with the marker on `r2` the legacy R2 delivery is
// asserted unchanged first. No production binding is read or written.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import * as Events from '../src/canonical-producer-events.js';
import * as Store from '../src/event-record-store.js';
import * as Import from '../src/event-history-import.js';
import {memorySource,putLegacy,world as importWorld} from './event-history-import-lib.mjs';

const H=3600000,iso=ms=>new Date(ms).toISOString();
const AT='2026-12-09T08:00:00.000Z',T0=Date.parse(AT),NOW=T0+H;
const P='run-p';
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const row=(file,id)=>sql(file,`SELECT * FROM canonical_producer_outcome WHERE id='${id}'`)[0];
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};

function bucket(){
 const objects=new Map(),puts=[];
 return {objects,puts,async put(key,value,options={}){if(options.onlyIf?.etagDoesNotMatch==='*'&&objects.has(key))throw new Error('412 precondition');puts.push(key);objects.set(key,JSON.parse(value));return {};}};
}
// A scratch database with the real migrations, the Film/Person marker open (the producer tables write only then) and, when asked, the Events marker switched to d1.
function world({d1=true,withBucket=false,upTo=Infinity}={}){
 const file=migrated(upTo);
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 if(d1)switchEventsToD1(file);
 const store=bucket();
 const env={DB:d1Standin(file),...(withBucket?{BUCKET:store}:{})};
 return {file,env,store};
}
let serial=0;
// An outcome row as the terminal batch writes it: born pending, never attempted, due at `due`.
function seed(file,{outcome='passed',n=null,at=AT,due=AT,extra='',pubMode=null}={}){
 const epoch=n??(++serial);
 const id=Events.outcomeId(P+serial,outcome,epoch);
 const stop=outcome==='stopped'||outcome==='held';
 const columns=['id','programme_run_id','input_generation','outcome','owner_epoch','at','run_recorded','state','attempts','next_attempt_at','created_at'];
 const values=[`'${id}'`,`'${P+serial}'`,'10',`'${outcome}'`,String(epoch),`'${at}'`,'0',"'pending'",'0',`'${due}'`,`'${at}'`];
 if(pubMode){columns.push('pub_mode');values.push(String(pubMode));}
 if(outcome==='superseded'){columns.push('prior_state');values.push("'active'");}
 if(stop){columns.push('stopped_by','recovery_class','recovery');values.push("'receipt_stale'","'receipt'","'eligible'");}
 sql(file,`INSERT INTO canonical_producer_outcome (${columns.join(',')}) VALUES (${values.join(',')})`+extra);
 return id;
}
const events=file=>sql(file,'SELECT id,type,origin,occurred_at,child_count,source_count,seq,details FROM event_record ORDER BY id');

// ---- keep: owed work is the pending marker, not absence of event_record (ADR 0240 decision 2) --------------------------------------
{
 const source=fs.readFileSync('src/canonical-producer-events.js','utf8');
 const drain=source.split('export async function drainOutcomes')[1].split('export async function readOutcomeDelivery')[0];
 const monitor=source.split('export async function readOutcomeDelivery')[1];
 assert.ok(drain.includes("SELECT * FROM canonical_producer_outcome WHERE state='pending' AND next_attempt_at<=?"),'the drain reads the pending index');
 assert.ok(!/FROM\s+event_record/i.test(drain),'the drain never anti-joins event_record');
 assert.ok(drain.includes("UPDATE canonical_producer_outcome SET attempts=attempts+1,next_attempt_at=?"),'a failed row still backs off on attempts and next_attempt_at');
 assert.ok(monitor.includes("SELECT COUNT(*) AS pending,MIN(at) AS oldest FROM canonical_producer_outcome WHERE state='pending'"),'the Monitor counts pending rows, not missing Events');
}
{
 const {file,env}=world();
 const delivered=seed(file,{due:AT});
 sql(file,`UPDATE canonical_producer_outcome SET state='delivered',delivered_at='${iso(NOW)}',attempts=1 WHERE id='${delivered}'`);
 const later=seed(file,{due:iso(NOW+H)});
 assert.equal(count(file,'event_record'),0,'neither row has an Event');
 assert.deepEqual(await Events.drainOutcomes(env,{nowMs:NOW}),{taken:0,delivered:0,failed:0,conflicts:0},'a delivered row with no Event is not owed; a pending row not yet due is not owed');
 assert.equal(count(file,'event_record'),0);
 assert.deepEqual(await Events.readOutcomeDelivery(env),{active:true,readable:true,pending:1,oldestPendingAt:row(file,later).at},'the Monitor counts the pending row, not the Event gap');
}

// ---- the legacy route (marker r2) is unchanged: one R2 object, no D1 Event --------------------------------------------------------
{
 const {file,env,store}=world({d1:false,withBucket:true});
 const id=seed(file);
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:1,delivered:1,failed:0,conflicts:0},'legacy: the same stats shape as before');
 assert.equal(store.puts.length,1,'legacy: one create-only R2 put');
 assert.ok(store.puts[0].startsWith('events/items/')&&store.puts[0].endsWith(id+'.json'),'legacy: the events/items key');
 assert.equal(count(file,'event_record'),0,'legacy: no D1 Event');
 const marker=row(file,id);
 assert.deepEqual([marker.state,marker.attempts,marker.delivered_at],['delivered',1,iso(NOW)],'legacy: the marker flip by compare-and-swap');
 // no bucket on the legacy route: nothing is delivered and the row stays owed
 const second=world({d1:false});seed(second.file);
 assert.deepEqual(await Events.drainOutcomes(second.env,{nowMs:NOW}),{taken:0,delivered:0,failed:0,conflicts:0,skipped:'bucket_unavailable'});
 assert.equal(count(second.file,'canonical_producer_outcome',"state='pending'"),1);
}

// ---- legacy race: the switch lands while a legacy pass is running -> the pass stops before the next R2 write ------------------------
{
 const {file,env,store}=world({d1:false,withBucket:true});
 const a=seed(file,{due:AT}),b=seed(file,{due:iso(T0+1000)});
 const put=store.put.bind(store);
 store.put=async(...args)=>{const result=await put(...args);switchEventsToD1(file);return result;};
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual([stats.taken,stats.delivered,stats.failed,stats.skipped],[2,1,1,'authority_d1'],'the second legacy write is refused once the marker reads d1');
 assert.equal(store.puts.length,1,'no R2 object after the switch');
 assert.equal(row(file,a).state,'delivered');
 assert.deepEqual([row(file,b).state,row(file,b).attempts],['pending',0],'the refused row is untouched and still owed');
}

// ---- an unprovable marker never guesses a route -----------------------------------------------------------------------------------
{
 const {file,env}=world({d1:false,withBucket:true});
 const id=seed(file);
 sql(file,'DROP TRIGGER event_authority_one_way');
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:0,delivered:0,failed:0,conflicts:0,skipped:'authority_unavailable'});
 assert.equal(count(file,'event_record'),0);assert.equal(row(file,id).state,'pending');
 const noBucket=world({d1:false});sql(noBucket.file,'DROP TRIGGER event_authority_one_way');
 assert.equal((await Events.drainOutcomes(noBucket.env,{nowMs:NOW})).skipped,'bucket_unavailable','without R2 the legacy answer is kept');
}

// ---- the d1 route: Event + marker flip in ONE batch, no R2 -------------------------------------------------------------------------
{
 const {file,env}=world();
 const id=seed(file,{outcome:'stopped'});
 const batches=[];
 const real=env.DB.batch.bind(env.DB);
 env.DB.batch=async statements=>{batches.push(statements.map(item=>item.text));return real(statements);};
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:1,delivered:1,failed:0,conflicts:0});
 const writers=batches.filter(statements=>statements.some(item=>/^\s*(INSERT|UPDATE)/i.test(item)));
 assert.equal(writers.length,1,'exactly ONE write batch: the Event and the marker flip (the snapshot and readback batches are SELECT-only)');
 assert.ok(batches.filter(statements=>!writers.includes(statements)).every(statements=>statements.every(item=>/^\s*SELECT/i.test(item))),'every other batch is a read');
 const text=writers[0];
 const insert=text.findIndex(item=>/INSERT INTO event_record /.test(item)),flip=text.findIndex(item=>/UPDATE canonical_producer_outcome SET state='delivered'/.test(item));
 assert.ok(insert>=0&&flip>insert,'the marker flip follows the Event insert in the same batch');
 assert.ok(text.some(item=>/event_authority/.test(item)),'the d1 fence is in the batch');
 const stored=events(file);
 assert.deepEqual(stored.map(r=>[r.id,r.type,r.origin,r.occurred_at,r.child_count,r.source_count]),[[id,'canonical_producer','live',AT,0,0]]);
 const details=JSON.parse(stored[0].details);
 for(const key of ['id','type','at','pub'])assert.ok(!(key in details),key+' is a column or the retired marker, not details');
 assert.deepEqual([details.outcome,details.reason,details.recoveryClass,details.recovery,details.runRecorded],['stopped','receipt_stale','receipt','eligible',false]);
 const marker=row(file,id);
 assert.deepEqual([marker.state,marker.attempts,marker.delivered_at],['delivered',1,iso(NOW)]);
 assert.deepEqual(await Events.drainOutcomes(env,{nowMs:NOW+H}),{taken:0,delivered:0,failed:0,conflicts:0},'a delivered row is never taken again');
 assert.equal(count(file,'event_record'),1);
 assert.deepEqual(await Events.readOutcomeDelivery(env),{active:true,readable:true,pending:0,oldestPendingAt:null},'the Monitor fact reads the marker, not R2');
 // the legacy alias is registered with the Event, so an old events/items reference resolves to it
 assert.equal(count(file,'event_legacy_key',`event_id='${id}'`),1);
}

// ---- every terminal disposition becomes its Event, and only its own marker moves -------------------------------------------------
{
 const {file,env}=world();
 const ids={passed:seed(file,{outcome:'passed'}),stopped:seed(file,{outcome:'stopped'}),superseded:seed(file,{outcome:'superseded'}),held:seed(file,{outcome:'held'})};
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:4,delivered:4,failed:0,conflicts:0});
 for(const [outcome,id] of Object.entries(ids)){
  const stored=await Store.readEvent(env,id);
  assert.equal(JSON.parse(stored.row.details).outcome,outcome);
  assert.equal(row(file,id).state,'delivered');
 }
 assert.equal(JSON.parse((await Store.readEvent(env,ids.superseded)).row.details).reason,'newer_publication');
 assert.equal(JSON.parse((await Store.readEvent(env,ids.superseded)).row.details).priorState,'active');
 assert.equal(JSON.parse((await Store.readEvent(env,ids.passed)).row.details).openResults,null,'an unrecorded run reports no counters, never zeros');
}

// ---- zero-row flip (the marker moved under the batch): nothing becomes visible, no unchecked success -------------------------------
{
 const {file,env}=world();
 const id=seed(file);
 const real=env.DB.batch.bind(env.DB);
 let moved=false;
 env.DB.batch=async statements=>{
  // another tick backed the row off between the read and the write batch: attempts moved once, the row is still pending
  if(!moved&&statements.some(item=>/^\s*(INSERT|UPDATE)/i.test(item.text))){moved=true;sql(file,`UPDATE canonical_producer_outcome SET attempts=attempts+1,next_attempt_at='${iso(NOW+H)}' WHERE id='${id}'`);}
  return real(statements);
 };
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:1,delivered:0,failed:1,conflicts:1},'a flip that changes no row over a moved pending marker is a failure and a lost compare-and-swap');
 assert.equal(count(file,'event_record'),0,'the Event rolled back with the failed witness');
 assert.equal(count(file,'event_legacy_key'),0);
 const marker=row(file,id);
 assert.deepEqual([marker.state,marker.attempts,marker.next_attempt_at],['pending',1,iso(NOW+H)],'the other writer\'s state is kept');
}

// ---- concurrent replay: two ticks on the same row publish ONE Event and ONE flip ---------------------------------------------------
{
 const {file,env}=world();
 const id=seed(file);
 const [a,b]=await Promise.all([Events.drainOutcomes(env,{nowMs:NOW}),Events.drainOutcomes(env,{nowMs:NOW})]);
 assert.equal(count(file,'event_record'),1,'one Event');
 assert.equal(Number(sql(file,'SELECT COUNT(*) AS n FROM event_record WHERE seq IS NOT NULL')[0].n),1,'one sequence number consumed');
 const marker=row(file,id);
 assert.deepEqual([marker.state,marker.attempts,marker.delivered_at],['delivered',1,iso(NOW)],'one flip: attempts moved once');
 assert.equal(a.delivered+b.delivered>=1,true);
 assert.equal(a.failed+b.failed,0,'a replay is delivered, never a failure');
}

// ---- a peer already delivered it (settled): the zero-row flip is accepted ONLY because the marker proves it -----------------------
{
 const {file,env}=world();
 const id=seed(file);
 const peer=iso(NOW-60000);
 // the peer published the same Event and flipped the marker; this tick had read the row as pending
 const rows=(await env.DB.prepare("SELECT * FROM canonical_producer_outcome WHERE state='pending'").all()).results;
 await Store.publishEvent(env,Events.producerEventInput(Events.outcomeEvent(rows[0])));
 sql(file,`UPDATE canonical_producer_outcome SET state='delivered',delivered_at='${peer}',attempts=attempts+1 WHERE id='${id}'`);
 const real=env.DB.prepare.bind(env.DB);
 let served=false;
 env.DB.prepare=text=>{
  if(!served&&/FROM canonical_producer_outcome WHERE state='pending'/.test(text)){served=true;return {bind:()=>({all:async()=>({results:rows})})};}
  return real(text);
 };
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats.failed,0);assert.equal(stats.delivered,1);
 assert.equal(count(file,'event_record'),1,'still one Event: the replay inserted nothing');
 const marker=row(file,id);
 assert.deepEqual([marker.state,marker.delivered_at,marker.attempts],['delivered',peer,1],'the peer\'s delivery time is untouched');
}

// ---- ambiguous commit: the batch committed and only its reply was lost -------------------------------------------------------------
{
 const {file,env}=world();
 const id=seed(file);
 const real=env.DB.batch.bind(env.DB);
 let lost=true;
 env.DB.batch=async statements=>{const result=await real(statements);if(lost&&statements.some(item=>/^\s*(INSERT|UPDATE)/i.test(item.text))){lost=false;throw new Error('D1_ERROR: network connection lost');}return result;};
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:1,delivered:1,failed:0,conflicts:0},'the durable marker is the truth: delivered, not retried');
 assert.equal(count(file,'event_record'),1);
 assert.deepEqual([row(file,id).state,row(file,id).attempts],['delivered',1],'no second flip, no backoff');
 assert.deepEqual(await Events.drainOutcomes(env,{nowMs:NOW+H}),{taken:0,delivered:0,failed:0,conflicts:0});
}

// ---- a batch that never ran: the row backs off one hour, no Event, nothing lost ----------------------------------------------------
{
 const {file,env}=world();
 const id=seed(file);
 const real=env.DB.batch.bind(env.DB);
 let down=true;
 env.DB.batch=async statements=>{if(down)throw new Error('D1_ERROR: unavailable');return real(statements);};
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:1,delivered:0,failed:1,conflicts:0});
 assert.equal(count(file,'event_record'),0);
 let marker=row(file,id);
 assert.deepEqual([marker.state,marker.attempts,marker.next_attempt_at],['pending',1,iso(NOW+H)]);
 down=false;
 assert.equal((await Events.drainOutcomes(env,{nowMs:NOW+30*60000})).taken,0,'not due before the hour');
 assert.deepEqual(await Events.drainOutcomes(env,{nowMs:NOW+H}),{taken:1,delivered:1,failed:0,conflicts:0},'delivered when due again');
 marker=row(file,id);
 assert.deepEqual([marker.state,marker.attempts],['delivered',2]);
}

// ---- a foreign Event holding the id is a refusal, never an overwrite; fairness: it cannot starve the others -----------------------
{
 const {file,env}=world();
 const ids=[];
 for(let i=0;i<9;i++)ids.push(seed(file,{outcome:'passed',due:iso(T0+i*1000)}));
 // the oldest row's identity is already held by a different body
 await Store.publishEvent(env,{id:ids[0],type:'canonical_producer',occurredAt:AT,details:{outcome:'passed',foreign:true},refs:[],sources:[]});
 const before=events(file).find(r=>r.id===ids[0]).details;
 let stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:8,delivered:7,failed:1,conflicts:0},'the bound is 8 a tick; the refused row fails alone');
 assert.equal(events(file).find(r=>r.id===ids[0]).details,before,'the foreign Event is untouched');
 assert.deepEqual([row(file,ids[0]).state,row(file,ids[0]).attempts,row(file,ids[0]).next_attempt_at],['pending',1,iso(NOW+H)],'the refused row moved one hour back');
 stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:1,delivered:1,failed:0,conflicts:0},'the next tick reaches the row behind it');
 stats=await Events.drainOutcomes(env,{nowMs:NOW+H});
 assert.deepEqual([stats.taken,stats.failed],[1,1],'the refused row is retried only when due, and stays refused and visible');
 assert.equal(count(file,'canonical_producer_outcome',"state='pending'"),1);
}

// ---- review P1.1: a bare marker is never success; only the publisher's own verification delivers ---------------------------------
{
 // (a) a peer set the marker but NO Event is visible and the batch cannot run: not delivered
 const {file,env}=world();
 const id=seed(file);
 const rows=(await env.DB.prepare("SELECT * FROM canonical_producer_outcome WHERE state='pending'").all()).results;
 sql(file,`UPDATE canonical_producer_outcome SET state='delivered',delivered_at='${iso(NOW-60000)}',attempts=attempts+1 WHERE id='${id}'`);
 const real=env.DB.prepare.bind(env.DB);
 let served=false;
 env.DB.prepare=text=>{
  if(!served&&/FROM canonical_producer_outcome WHERE state='pending'/.test(text)){served=true;return {bind:()=>({all:async()=>({results:rows})})};}
  return real(text);
 };
 env.DB.batch=async()=>{throw new Error('D1_ERROR: unavailable');};
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual([stats.delivered,stats.failed],[0,1],'a peer marker over a missing Event is not delivery');
 assert.equal(count(file,'event_record'),0);
 assert.equal(row(file,id).delivered_at,iso(NOW-60000),'the peer\'s marker is untouched');
}
{
 // (b) a peer set the marker and a FOREIGN body holds the Event id: the conflict is never swallowed as success
 const {file,env}=world();
 const id=seed(file);
 const rows=(await env.DB.prepare("SELECT * FROM canonical_producer_outcome WHERE state='pending'").all()).results;
 await Store.publishEvent(env,{id,type:'canonical_producer',occurredAt:AT,details:{outcome:'passed',foreign:true},refs:[],sources:[]});
 const before=events(file)[0].details;
 sql(file,`UPDATE canonical_producer_outcome SET state='delivered',delivered_at='${iso(NOW-60000)}',attempts=attempts+1 WHERE id='${id}'`);
 const real=env.DB.prepare.bind(env.DB);
 let served=false;
 env.DB.prepare=text=>{
  if(!served&&/FROM canonical_producer_outcome WHERE state='pending'/.test(text)){served=true;return {bind:()=>({all:async()=>({results:rows})})};}
  return real(text);
 };
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual([stats.delivered,stats.failed],[0,1]);
 assert.equal(events(file)[0].details,before,'the foreign body is untouched');
}
{
 // (c) the exact Event is visible and the marker is still pending (the acknowledgement was lost): delivered, one flip, no second sequence
 const {file,env}=world();
 const id=seed(file);
 const rows=(await env.DB.prepare("SELECT * FROM canonical_producer_outcome WHERE state='pending'").all()).results;
 await Store.publishEvent(env,Events.producerEventInput(Events.outcomeEvent(rows[0])));
 const seq=events(file)[0].seq;
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual([stats.delivered,stats.failed],[1,0]);
 assert.deepEqual([count(file,'event_record'),events(file)[0].seq],[1,seq],'no second Event, no new sequence number');
 assert.deepEqual([row(file,id).state,row(file,id).attempts,row(file,id).delivered_at],['delivered',1,iso(NOW)]);
}
{
 // (d) an inconsistent stored Event (its content no longer reproduces its admission digest) is a failure, even with a delivered marker
 const {file,env}=world();
 const id=seed(file);
 const rows=(await env.DB.prepare("SELECT * FROM canonical_producer_outcome WHERE state='pending'").all()).results;
 await Store.publishEvent(env,Events.producerEventInput(Events.outcomeEvent(rows[0])));
 // Corrupt the stored body the way a faulty writer would, then put the EXACT trigger definitions back: the schema is intact again, so the publisher must reach the digest refusal itself.
 const triggers=sql(file,"SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='event_record' ORDER BY name");
 assert.ok(triggers.length>0);
 for(const trigger of triggers)sql(file,'DROP TRIGGER '+trigger.name);
 sql(file,`UPDATE event_record SET details='{"tampered":true}' WHERE id='${id}'`);
 for(const trigger of triggers)sql(file,trigger.sql);
 assert.deepEqual(sql(file,"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='event_record' ORDER BY name").map(r=>r.name),triggers.map(r=>r.name),'every trigger is back');
 assert.equal(await code(Store.readEvent(env,id)),'event_record_inconsistent','the publisher itself refuses the stored body on its digest (not the schema)');
 assert.equal(await code(Store.publishEvent(env,Events.producerEventInput(Events.outcomeEvent(rows[0])))),'event_record_inconsistent','and refuses a replay of it');
 sql(file,`UPDATE canonical_producer_outcome SET state='delivered',delivered_at='${iso(NOW-60000)}',attempts=attempts+1 WHERE id='${id}'`);
 const real=env.DB.prepare.bind(env.DB);
 let served=false;
 env.DB.prepare=text=>{
  if(!served&&/FROM canonical_producer_outcome WHERE state='pending'/.test(text)){served=true;return {bind:()=>({all:async()=>({results:rows})})};}
  return real(text);
 };
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual([stats.delivered,stats.failed],[0,1],'a stored Event that fails verification is never delivered');
}

// ---- review: archive replay across the cutover (the real lost-legacy-ack window) ---------------------------------------------------
{
 // The legacy put succeeded and the marker flip was lost; the history import (marker r2) imported that exact object as an ARCHIVE Event; then the marker switched to d1.
 const w=importWorld({source:memorySource({pageSize:5})});
 sql(w.file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 const id=seed(w.file);
 const frozen=Events.outcomeEvent(row(w.file,id));
 putLegacy(w.source,frozen);
 await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
 const applied=await Import.applyPass(w.env,w.source);
 assert.deepEqual([applied.imported,applied.exceptions],[1,0]);
 const imported=sql(w.file,`SELECT origin,seq,sort_key,gen,rev,rev_digest,published_at FROM event_record WHERE id='${id}'`)[0];
 assert.equal(imported.origin,'archive');
 assert.equal(row(w.file,id).state,'pending','the marker is still owed (the legacy acknowledgement was lost)');
 switchEventsToD1(w.file);
 const stats=await Events.drainOutcomes(w.env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:1,delivered:1,failed:0,conflicts:0});
 assert.equal(count(w.file,'event_record'),1,'no new Event');
 assert.deepEqual(sql(w.file,`SELECT origin,seq,sort_key,gen,rev,rev_digest,published_at FROM event_record WHERE id='${id}'`)[0],imported,'archive origin, sequence, sort key, generation and revision are all retained');
 const marker=row(w.file,id);
 assert.deepEqual([marker.state,marker.attempts,marker.delivered_at],['delivered',1,iso(NOW)],'one marker flip');
}

// ---- review: the retained pub:2 payload path (pub_mode is in the applied schema, 0057; the old route is dormant by its dated off/empty admission evidence) ----
{
 const spy=[];
 globalThis.commitPublishedPayload=async(environment,event)=>{spy.push(event.id);};
 try{
  // marker still r2: the guard passes and the retained commit runs once
  const open=world({d1:false,withBucket:true,upTo:86});
  const id=seed(open.file,{pubMode:2});
  assert.deepEqual(await Events.drainOutcomes(open.env,{nowMs:NOW}),{taken:1,delivered:1,failed:0,conflicts:0});
  assert.deepEqual(spy,[id],'the retained pub:2 commit ran once under an r2 marker');
  assert.equal(open.store.puts.length,0,'no R2 put on the pub:2 path');
  // the switch lands between the due read and the effect: refusal BEFORE the pub:2 commit, row untouched
  spy.length=0;
  const {file,env}=world({d1:false,withBucket:true,upTo:86});
  const held=seed(file,{pubMode:2});
  const real=env.DB.prepare.bind(env.DB);
  env.DB.prepare=text=>{
   const statement=real(text);
   if(!/FROM canonical_producer_outcome WHERE state='pending'/.test(text))return statement;
   return {bind:(...args)=>{const bound=statement.bind(...args);return {all:async()=>{const result=await bound.all();switchEventsToD1(file);return result;}};}};
  };
  const stats=await Events.drainOutcomes(env,{nowMs:NOW});
  assert.deepEqual([stats.taken,stats.delivered,stats.failed,stats.skipped],[1,0,1,'authority_d1']);
  assert.deepEqual(spy,[],'the pub:2 commit is never invoked once the switch is observable');
  assert.deepEqual([row(file,held).state,row(file,held).attempts],['pending',0]);
 }finally{delete globalThis.commitPublishedPayload;}
}

// ---- review P1.2: the legacy guard runs before EVERY effect attempt ----------------------------------------------------------------
{
 const {file,env,store}=world({d1:false,withBucket:true});
 const a=seed(file,{due:AT}),b=seed(file,{due:iso(T0+1000)});
 let tries=0;
 store.put=async()=>{tries++;switchEventsToD1(file);throw new Error('R2 down');};
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.equal(tries,1,'the second R2 try is not made once the switch is observable');
 assert.deepEqual([stats.taken,stats.delivered,stats.failed,stats.skipped],[1,0,1,'authority_d1']);
 for(const id of [a,b])assert.deepEqual([row(file,id).state,row(file,id).attempts],['pending',0],'a refused pass leaves every row untouched');
 assert.equal(store.puts.length,0);
}

// ---- review P1.3: a refusal while preparing one row's witness is that row's failure, never the end of the drain -------------------
{
 const {file,env}=world();
 const first=seed(file,{due:AT}),second=seed(file,{due:iso(T0+1000)});
 const real=env.DB.prepare.bind(env.DB);
 env.DB.prepare=text=>{
  const statement=real(text);
  if(!/UPDATE canonical_producer_outcome SET state='delivered'/.test(text))return statement;
  return {bind:(...args)=>{if(args[1]===first)throw new Error('D1_ERROR: too many SQL variables');return statement.bind(...args);}};
 };
 const stats=await Events.drainOutcomes(env,{nowMs:NOW});
 assert.deepEqual(stats,{taken:2,delivered:1,failed:1,conflicts:0});
 assert.deepEqual([row(file,first).state,row(file,first).attempts,row(file,first).next_attempt_at],['pending',1,iso(NOW+H)]);
 assert.equal(row(file,second).state,'delivered');
}

// ---- the Producer paths are not touched --------------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const id=seed(file);
 // The terminal-batch contract is unchanged: the row is born pending, never attempted, not delivered. The D1 route adds no table, column, index or trigger of its own: the schema (every object, whatever
 // staged variants a later migration adds) is byte-identical before and after a delivery.
 const born=row(file,id);
 assert.deepEqual([born.state,born.attempts,born.delivered_at],['pending',0,null]);
 const schema=()=>JSON.stringify(sql(file,"SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"));
 const before=schema();
 assert.equal((await Events.drainOutcomes(env,{nowMs:NOW})).delivered,1);
 assert.equal(schema(),before,'no schema object is created or changed by a delivery');
}
assert.equal(await code(Promise.resolve(Events.producerEventInput({id:'x',type:'canonical_producer',at:AT}))),null);

console.log('canonical-producer-outcome-d1-events: the outcome Event and its delivered marker are one D1 batch on the d1 route (terminal dispositions, zero-row flip, concurrent replay, peer-settled, lost reply, retry, foreign identity, fairness), the r2 route is unchanged, an unprovable marker never guesses, and owed work stays the pending marker not an event_record anti-join');
