import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-788 / ADR 0240 decision 5 and follow-up 3: the D1 visibility adapter of the Catalog Poster Events (src/catalog-poster-events-d1.js, class (b), external witness: the frozen outbox entry of the R2
// checkpoint `epg/catalog-poster-weekly.json`, an idempotent publication by `catalog_posters-<week>-<kind>`, the checkpoint compare-and-swap `deliveredAt` as the acknowledgement). Offline: the REAL migrations on scratch
// sqlite, the REAL shared publisher (src/event-record-store.js), the REAL Events authority (src/event-authority.js), the REAL payload builder (`eventPayload`) and the REAL checkpoint read and compare-and-swap of
// src/catalog-poster-weekly.js over an R2 stand-in with the ETag semantics of the bucket. INERT: nothing in the Worker calls the adapter. The Worker wiring and the natural acceptance are AIR-720.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {memorySource,putLegacy,world as importWorld} from './event-history-import-lib.mjs';
import * as W from '../src/catalog-poster-weekly.js';
import * as A from '../src/catalog-poster-events-d1.js';
import * as Store from '../src/event-record-store.js';
import * as Import from '../src/event-history-import.js';
import {mapLegacyObject} from '../src/event-history-import.js';

const T=s=>Date.parse(s);
const iso=ms=>new Date(ms).toISOString();
const WEEK1='2026-12-06T00:00:00.000Z',WEEK2='2026-12-13T00:00:00.000Z';
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const events=file=>sql(file,'SELECT seq,id,type,origin,occurred_at,child_count,source_count,gen,rev,details FROM event_record ORDER BY seq');
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};

// ---- an R2 stand-in with the ETag compare-and-swap of the bucket, and the hooks a test needs to model a lost reply or a competing writer ----------------------------------------------------------------------
function bucket(){
 const objects=new Map(),etags=new Map(),log=[];let serial=0;
 const api={objects,etags,log,hooks:{beforePut:null,failPut:false},
  async get(key){log.push('get:'+key);if(!objects.has(key))return null;const body=objects.get(key);return {etag:etags.get(key),async json(){return JSON.parse(body);}};},
  async put(key,value,options={}){
   log.push('put:'+key);
   if(api.hooks.beforePut)await api.hooks.beforePut(key);
   if(api.hooks.failPut)throw new Error('r2 down');
   const has=objects.has(key);
   if(options.onlyIf?.etagMatches&&(!has||etags.get(key)!==options.onlyIf.etagMatches))return null;
   if(options.onlyIf?.etagDoesNotMatch==='*'&&has)return null;
   objects.set(key,value);etags.set(key,'e'+(++serial));return {etag:etags.get(key)};
  },
  seed(checkpoint){objects.set(W.CHECKPOINT_KEY,JSON.stringify(checkpoint));etags.set(W.CHECKPOINT_KEY,'e'+(++serial));},
  checkpoint(){return JSON.parse(objects.get(W.CHECKPOINT_KEY));},
  puts(){return log.filter(item=>item.startsWith('put:'));},
 };
 return api;
}
function world({events='d1',hooks={}}={}){
 const file=migrated();
 if(events==='d1')switchEventsToD1(file);
 const store=bucket();
 const db=d1Standin(file,hooks);
 return {file,store,env:{DB:db,BUCKET:store}};
}

// ---- the real frozen entries, as the daily firing builds them ---------------------------------------------------------------------------------------------------------------------------------------------------------
const summary=(over={})=>({scanned:12,due:9,checked:9,hydrated:3,noPoster:2,retryable:1,deferredBusy:0,pending:0,rateLimit:false,durationMs:4200,...over});
function entryOf(week,kind,{at=null,status='completed',summaryOver={},pub=false}={}){
 const checkpoint={runId:'catalog_posters-'+week.slice(0,10),weekStart:week,status,nextRetryAt:kind==='deferred'?iso(T(week)+DAY+13*3600000):null};
 const when=at||iso(T(week)+3*3600000+24*60000+(kind==='final'?5000:0));
 return {id:W.eventId(week,kind),at:when,payload:W.eventPayload(kind,checkpoint,summary(summaryOver),T(when)),deliveredAt:null,...(pub?{pub:2}:{})};
}
const DAY=86400000;
const checkpointOf=(outbox,over={})=>({schemaVersion:1,runId:'catalog_posters-'+WEEK2.slice(0,10),weekStart:WEEK2,status:'completed',lastScheduledAt:'2026-12-13T03:24:00.000Z',lastAttemptAt:'2026-12-13T03:24:00.000Z',lastCompletedAt:'2026-12-13T03:24:00.000Z',cursor:null,nextRetryAt:null,retryAttempts:0,rateLimitStreak:0,deferredReported:false,summary:summary(),outbox,...over});
const NOW=T('2026-12-13T04:00:00.000Z');
const run=(w,options={})=>A.deliverOwedPosterEvents(w.env,{nowMs:NOW,...options});

// ---- inert: nothing of the runtime reaches the adapter, and the legacy delivery is the unchanged one -----------------------------------------------------------------------------------------------------------------
{
 // AIR-720: the Worker bundle scopes the adapter and hands it to the weekly firing; no module imports it.
 for(const file of ['src/worker.js','src/catalog-poster-weekly.js','src/enrichment.js','src/canonical-producer-events.js'])assert.ok(!/from\s+'[^']*catalog-poster-events-d1/.test(fs.readFileSync(file,'utf8')),file+' does not import the adapter');
 assert.ok(fs.readFileSync('build.mjs','utf8').includes('src/catalog-poster-events-d1.js'),'the bundle scopes the adapter');
 assert.ok(fs.readFileSync('src/worker.js','utf8').includes('CatalogPosterEventsD1.deliverOwedPosterEvents'),'the weekly firing is handed the adapter');
 const legacy=fs.readFileSync('src/catalog-poster-weekly.js','utf8');
 assert.ok(legacy.includes("await env.BUCKET.put(eventKey(event),JSON.stringify(event),{httpMetadata:{contentType:'application/json'}});"),'the legacy put of the journal object is unchanged');
 assert.ok(legacy.includes('const after=await deliver(env,next,saved.etag,now,events);'),'the firing still delivers through its own `deliver`');
 assert.ok(!/from '\.\/(?:event-record-store|catalog-poster-events-d1)/.test(legacy),'the weekly module still imports nothing');
}

// ---- the mapping is the history import's own, so an entry replays an archive identity to the same digest -----------------------------------------------------------------------------------------------------------------
{
 const entry=entryOf(WEEK1,'final',{pub:true});
 const mapped=A.posterEventInput(entry);
 assert.equal(mapped.ok,true);
 assert.deepEqual([mapped.input.id,mapped.input.type,mapped.input.occurredAt,mapped.input.phase,mapped.input.refs.length,mapped.input.sources.length],['catalog_posters-2026-12-06-final','catalog_posters',entry.at,null,0,0]);
 assert.deepEqual(mapped.input.details,Object.fromEntries(Object.entries(entry.payload).filter(([name])=>!['type'].includes(name))),'details are the payload without the identity fields');
 assert.ok(!('pub' in mapped.input.details),'the publication transport marker is not Event content');
 const withMarker=A.posterEventInput({...entry,payload:{...entry.payload,pub:2}});
 assert.equal(withMarker.ok,true);assert.ok(!('pub' in withMarker.input.details),'a transport marker inside the payload is dropped too');
 assert.equal(await Store.admissionDigest(withMarker.input),await Store.admissionDigest(mapped.input),'and does not move the digest');
 const direct=mapLegacyObject(Store.legacyKeyOf(entry.id,entry.at),new TextEncoder().encode(JSON.stringify({id:entry.id,at:entry.at,...entry.payload})));
 assert.equal(await Store.admissionDigest(mapped.input),await Store.admissionDigest(direct.event),'the same gen as the import mapping of the legacy object');
 // both kinds, every outcome the builder can produce
 for(const kind of ['deferred','final'])for(const status of ['completed','failed'])assert.equal(A.posterEventInput(entryOf(WEEK1,kind,{status})).ok,true,kind+'/'+status);
 const bad=(over,reason)=>assert.equal(A.posterEventInput({...entry,...over}).reason,reason,JSON.stringify(Object.keys(over)));
 bad({id:'catalog_posters-2026-12-06-other'},'poster_event_invalid_entry');
 bad({id:'taste-2026-12-06'},'poster_event_invalid_entry');
 bad({at:'2026-12-06T03:24:00Z'},'poster_event_invalid_entry');
 bad({at:'not a time'},'poster_event_invalid_entry');
 bad({payload:{...entry.payload,type:'watchlist'}},'poster_event_invalid_payload');
 bad({payload:{...entry.payload,id:'other'}},'poster_event_invalid_payload');
 bad({payload:{...entry.payload,at:'2026-01-01T00:00:00.000Z'}},'poster_event_invalid_payload');
 bad({payload:null},'poster_event_invalid_payload');
 for(const name of ['rev','seq','occurredAt','phase','refs','refsMore','origin'])bad({payload:{...entry.payload,[name]:1}},'poster_event_unmappable');
 bad({payload:{...entry.payload,padding:'x'.repeat(100000)}},'event_inline_bound_exceeded');
 assert.equal(A.posterEventInput(null).reason,'poster_event_invalid_entry');
 assert.equal(A.FINAL_REASONS.has('event_inline_bound_exceeded'),true);assert.equal(A.FINAL_REASONS.has('event_authority_unavailable'),false);
}

// ---- the legacy route is the caller's own delivery: nothing is read, published or written -----------------------------------------------------------------------------------------------------------------------------
{
 const w=world({events:'r2'});
 w.store.seed(checkpointOf([entryOf(WEEK2,'final')]));
 const before=w.store.checkpoint();
 const result=await run(w);
 assert.deepEqual(result,{route:'legacy'});
 assert.equal(count(w.file,'event_record'),0,'no D1 Event while the legacy journal is authoritative');
 assert.deepEqual(w.store.log,[],'no R2 call at all: the legacy deliver runs unchanged in the caller');
 assert.deepEqual(w.store.checkpoint(),before);
 // an Events marker that cannot be read is a refusal, never a legacy answer and never a write
 const refused=await run(world(),{ports:{route:async()=>{throw Object.assign(new Error('event_authority_unavailable'),{code:'event_authority_unavailable'});}}});
 assert.deepEqual([refused.route,refused.ok,refused.reason,refused.retryable],['d1',false,'event_authority_unavailable',true]);
 const inconsistent=await run(world(),{ports:{route:async()=>({route:'weird'})}});
 assert.equal(inconsistent.reason,'event_authority_unavailable');
}

// ---- first success: the Event is visible, then ONE checkpoint compare-and-swap acknowledges it -----------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const entry=entryOf(WEEK2,'final');
 w.store.seed(checkpointOf([entry]));
 const result=await run(w);
 assert.deepEqual([result.route,result.ok,result.published,result.acknowledged,result.failed,result.markLost],['d1',true,1,1,false,false]);
 const stored=events(w.file);
 assert.equal(stored.length,1);assert.deepEqual([stored[0].id,stored[0].type,stored[0].origin,stored[0].occurred_at,stored[0].child_count,stored[0].source_count],[entry.id,'catalog_posters','live',entry.at,0,0]);
 assert.deepEqual(JSON.parse(stored[0].details),Object.fromEntries(Object.entries(entry.payload).filter(([name])=>name!=='type')));
 const cp=w.store.checkpoint();
 assert.equal(cp.outbox[0].deliveredAt,iso(NOW),'acknowledged by the checkpoint');
 assert.deepEqual({...cp,outbox:undefined},{...checkpointOf([]),outbox:undefined},'nothing else of the checkpoint moved');
 assert.deepEqual(w.store.puts(),['put:'+W.CHECKPOINT_KEY],'one checkpoint write and no events/items or events/pub object');
 assert.equal([...w.store.objects.keys()].filter(key=>key.startsWith('events/')).length,0,'the R2 journal is never touched');
 assert.equal(count(w.file,'event_legacy_key'),1,'the deterministic legacy alias is registered with the Event');
 // nothing owed: idle, no write, no D1 statement beyond the marker read
 w.store.log.length=0;
 const idle=await run(w);
 assert.deepEqual([idle.published,idle.acknowledged,idle.failed],[0,0,false]);
 assert.deepEqual(w.store.puts(),[]);assert.equal(count(w.file,'event_record'),1);
 // an absent checkpoint owes nothing
 const none=await run(world());
 assert.deepEqual([none.ok,none.checkpoint,none.published],[true,null,0]);
 // an invalid or unreadable checkpoint publishes nothing
 const corrupt=world();corrupt.store.objects.set(W.CHECKPOINT_KEY,'{"nope":1}');corrupt.store.etags.set(W.CHECKPOINT_KEY,'x');
 assert.equal((await run(corrupt)).reason,'poster_checkpoint_invalid');assert.equal(count(corrupt.file,'event_record'),0);
 const unreadable=world();unreadable.store.get=async()=>{throw new Error('r2 down');};
 assert.equal((await run(unreadable)).reason,'poster_checkpoint_unreadable');
}

// ---- oldest first, stop on failure, the successful prefix is acknowledged, the rest stays owed ---------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const first=entryOf(WEEK1,'deferred'),second=entryOf(WEEK1,'final'),third=entryOf(WEEK2,'final');
 w.store.seed(checkpointOf([first,second,third]));
 const seen=[];
 const publish=async(env,input)=>{seen.push(input.id);if(input.id===second.id)throw Object.assign(new Error('event_record_unavailable'),{code:'event_record_unavailable'});return Store.publishEvent(env,input);};
 const partial=await run(w,{ports:{publish}});
 assert.deepEqual(seen,[first.id,second.id],'the third is never attempted after the second failed');
 assert.deepEqual([partial.published,partial.acknowledged,partial.failed,partial.markLost],[1,1,true,false]);
 assert.deepEqual(partial.failure,{id:second.id,reason:'event_record_unavailable',retryable:true});
 assert.deepEqual(w.store.checkpoint().outbox.map(item=>item.deliveredAt),[iso(NOW),null,null],'a partial successful prefix is acknowledged by one CAS');
 assert.deepEqual(events(w.file).map(item=>item.id),[first.id]);
 // the next call continues in order with no duplicate and no lost acknowledgement
 const rest=await run(w,{nowMs:NOW+3600000});
 assert.deepEqual([rest.published,rest.acknowledged,rest.failed],[2,2,false]);
 assert.deepEqual(events(w.file).map(item=>item.id),[first.id,second.id,third.id],'oldest first, one Event each');
 assert.deepEqual(events(w.file).map(item=>item.seq),[1,2,3].map(n=>events(w.file)[0].seq+n-1),'consecutive sequence numbers: no gap, no repeat');
 assert.deepEqual(w.store.checkpoint().outbox.map(item=>item.deliveredAt),[iso(NOW),iso(NOW+3600000),iso(NOW+3600000)]);
}

// ---- an undelivered entry of the old week is carried over a rotation and goes first ------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const old=entryOf(WEEK1,'final'),fresh=entryOf(WEEK2,'deferred',{status:'pending'});
 const done={...entryOf(WEEK1,'deferred'),deliveredAt:'2026-12-06T04:00:00.000Z'};
 w.store.seed(checkpointOf([done,old,fresh],{status:'pending',nextRetryAt:'2026-12-14T03:24:00.000Z'}));
 const result=await run(w);
 assert.deepEqual([result.published,result.acknowledged],[2,2],'an entry already acknowledged under the legacy path is not published again');
 assert.deepEqual(events(w.file).map(item=>item.id),[old.id,fresh.id],'old week first');
 const cp=w.store.checkpoint();
 assert.equal(cp.outbox[0].deliveredAt,'2026-12-06T04:00:00.000Z','a previous acknowledgement is kept as it was');
 assert.equal(cp.status,'pending');assert.equal(cp.weekStart,WEEK2);
}

// ---- a full outbox of eight is delivered in one call with ONE checkpoint write ------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const full=Array.from({length:W.OUTBOX_MAX},(_,i)=>entryOf(new Date(T(WEEK1)-(W.OUTBOX_MAX-1-i)*7*DAY).toISOString(),'final'));
 w.store.seed(checkpointOf(full));
 const result=await run(w);
 assert.deepEqual([result.published,result.acknowledged],[8,8]);
 assert.equal(count(w.file,'event_record'),8);assert.equal(w.store.puts().length,1,'one compare-and-swap for the whole prefix');
 assert.ok(w.store.checkpoint().outbox.every(item=>item.deliveredAt===iso(NOW)));
}

// ---- CAS conflict: another writer moved the checkpoint; nothing of theirs is overwritten, the Event is visible, the repeat replays and acknowledges -----------------------------------------------------------------
{
 const w=world();
 const entry=entryOf(WEEK2,'final');
 w.store.seed(checkpointOf([entry]));
 // a competing firing rotates the checkpoint between our read and our write (the compare-and-swap is the guard)
 const etagBefore=w.store.etags.get(W.CHECKPOINT_KEY);
 const other=checkpointOf([entry],{status:'pending',nextRetryAt:'2026-12-14T03:24:00.000Z',retryAttempts:1});
 w.store.hooks.beforePut=async()=>{w.store.hooks.beforePut=null;w.store.seed(other);};
 const lost=await run(w);
 assert.deepEqual([lost.published,lost.acknowledged,lost.failed,lost.markLost,lost.markFailure],[1,0,true,true,'cas_conflict']);
 assert.equal(lost.etag,etagBefore,'the result carries the etag it was given, not the competing writer\'s');
 assert.deepEqual(w.store.checkpoint(),other,'the other writer\'s checkpoint is untouched: not overwritten, entry still owed');
 assert.equal(count(w.file,'event_record'),1,'the Event is visible but never presented as acknowledged');
 const seq=events(w.file)[0].seq;
 // the repeat re-reads and replays the same frozen entry: an exact replay, no second Event, no second sequence number
 const outcomes=[];
 const repeat=await run(w,{nowMs:NOW+60000,ports:{publish:async(env,input)=>{const result=await Store.publishEvent(env,input);outcomes.push(result.outcome);return result;}}});
 assert.deepEqual([repeat.published,repeat.acknowledged,repeat.failed],[1,1,false]);
 assert.deepEqual(outcomes,['replayed']);
 assert.equal(count(w.file,'event_record'),1);assert.equal(events(w.file)[0].seq,seq);
 assert.equal(w.store.checkpoint().outbox[0].deliveredAt,iso(NOW+60000));
 assert.equal(w.store.checkpoint().retryAttempts,1,'the competing writer\'s fields survive the acknowledgement');
}

// ---- lost replies: the publish reply, and the checkpoint write -------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 // (a) the publish committed and its reply was lost: the entry stays owed and the repeat replays it
 const w=world();
 const entry=entryOf(WEEK2,'final');
 w.store.seed(checkpointOf([entry]));
 const lostReply=async(env,input)=>{await Store.publishEvent(env,input);throw Object.assign(new Error('event_record_unavailable'),{code:'event_record_unavailable'});};
 const first=await run(w,{ports:{publish:lostReply}});
 assert.deepEqual([first.published,first.acknowledged,first.failure.reason,first.failure.retryable],[0,0,'event_record_unavailable',true]);
 assert.equal(w.store.checkpoint().outbox[0].deliveredAt,null,'no acknowledgement without a verified reply');
 assert.equal(count(w.file,'event_record'),1);
 const second=await run(w,{nowMs:NOW+1000});
 assert.deepEqual([second.published,second.acknowledged],[1,1]);assert.equal(count(w.file,'event_record'),1,'replay, never a second Event');
 // (b) the publisher answers without a verified visible parent: not an acknowledgement
 const v=world();v.store.seed(checkpointOf([entry]));
 const unverified=await run(v,{ports:{publish:async()=>({id:entry.id,outcome:'published',visible:false})}});
 assert.deepEqual([unverified.acknowledged,unverified.failure.reason],[0,'event_record_not_read_back']);
 const wrongId=await run(v,{ports:{publish:async()=>({id:'other',outcome:'published',visible:true})}});
 assert.equal(wrongId.failure.reason,'event_record_not_read_back');
 assert.equal(v.store.checkpoint().outbox[0].deliveredAt,null);
 // (c) the checkpoint write throws after the Event is visible: owed, replayed, acknowledged once
 const c=world();c.store.seed(checkpointOf([entry]));c.store.hooks.failPut=true;
 const failedWrite=await run(c);
 assert.deepEqual([failedWrite.published,failedWrite.acknowledged,failedWrite.markLost,failedWrite.markFailure],[1,0,true,'write_error']);
 assert.equal(c.store.checkpoint().outbox[0].deliveredAt,null);
 c.store.hooks.failPut=false;
 const healed=await run(c,{nowMs:NOW+1000});
 assert.deepEqual([healed.published,healed.acknowledged,healed.failed],[1,1,false]);assert.equal(count(c.file,'event_record'),1);
 // (d) a database that is down refuses everything and leaves the entry owed
 const d=world({hooks:{onBatch:async()=>{throw new Error('D1_ERROR: network connection lost');}}});d.store.seed(checkpointOf([entry]));
 const down=await run(d);
 assert.equal(down.failure.retryable,true);assert.equal(down.acknowledged,0);assert.equal(d.store.checkpoint().outbox[0].deliveredAt,null);assert.deepEqual(d.store.puts(),[]);
}

// ---- a conflicting payload under the same id is a refusal that overwrites nothing and skips nothing ---------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const blocked=entryOf(WEEK1,'final'),later=entryOf(WEEK2,'final');
 // a different body already holds the identity (the real publisher)
 await Store.publishEvent(w.env,{...A.posterEventInput(blocked).input,details:{...A.posterEventInput(blocked).input.details,hydrated:999}});
 const seq=events(w.file)[0].seq,details=events(w.file)[0].details;
 w.store.seed(checkpointOf([blocked,later]));
 const result=await run(w);
 assert.deepEqual([result.published,result.acknowledged,result.failed],[0,0,true]);
 assert.deepEqual([result.failure.id,result.failure.reason,result.failure.retryable],[blocked.id,'event_identity_conflict',false]);
 assert.deepEqual(events(w.file).map(item=>[item.id,item.seq,item.details]),[[blocked.id,seq,details]],'the stored Event is not overwritten, and the later entry is not published past the blocked one');
 assert.deepEqual(w.store.puts(),[],'nothing is acknowledged');
 assert.deepEqual(w.store.checkpoint().outbox.map(item=>item.deliveredAt),[null,null]);
 // an exact replay of the same body is not a conflict
 const same=world();await Store.publishEvent(same.env,A.posterEventInput(blocked).input);
 same.store.seed(checkpointOf([blocked]));
 assert.equal((await run(same)).acknowledged,1);
 // an oversize entry is refused whole, never truncated, and stays owed
 const huge={...later,payload:{...later.payload,padding:'x'.repeat(100000)}};
 const big=world();big.store.seed(checkpointOf([huge]));
 const refused=await run(big);
 assert.deepEqual([refused.failure.reason,refused.failure.retryable,refused.acknowledged],['event_inline_bound_exceeded',false,0]);assert.equal(count(big.file,'event_record'),0);
}

// ---- a partial or inconsistent parent is never acknowledged ---------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const entry=entryOf(WEEK2,'final');
 const input=A.posterEventInput(entry).input;
 const gen=await Store.admissionDigest(input);
 const key=String(9999999999999-Date.parse(input.occurredAt)).padStart(13,'0')+'1'+input.id;
 // a count-incomplete parent (three children promised, none stored)
 exec(w.file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count,source_count) VALUES (50,'${input.id}','catalog_posters','archive',0,'${input.occurredAt}','${input.occurredAt}','${key}','${gen}',0,'${gen}','{}',3,0)`);
 w.store.seed(checkpointOf([entry]));
 const torn=await run(w);
 assert.ok(['event_record_incomplete','event_record_inconsistent'].includes(torn.failure.reason),'refused: '+torn.failure.reason);
 assert.deepEqual([torn.acknowledged,w.store.checkpoint().outbox[0].deliveredAt],[0,null]);
 // a count-complete parent whose stored body does not reproduce its digest
 const x=world();
 exec(x.file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count,source_count) VALUES (60,'${input.id}','catalog_posters','archive',0,'${input.occurredAt}','${input.occurredAt}','${key}','${gen}',0,'${gen}','{"hydrated":1}',0,0)`);
 x.store.seed(checkpointOf([entry]));
 const bad=await run(x);
 assert.equal(bad.failure.reason,'event_record_inconsistent');assert.equal(bad.acknowledged,0);assert.equal(count(x.file,'event_record'),1,'the parent is neither rewritten nor duplicated');
 assert.deepEqual(x.store.puts(),[]);
}

// ---- the archive replay: the legacy object was imported, the acknowledgement was lost, the marker switched -------------------------------------------------------------------------------------------------------------
{
 // The legacy put succeeded, the checkpoint compare-and-swap was lost, the history import (marker r2) imported that exact object as an ARCHIVE Event, then the marker switched to d1.
 const w=importWorld({source:memorySource({pageSize:5})});
 const entry=entryOf(WEEK1,'final');
 putLegacy(w.source,{id:entry.id,at:entry.at,...entry.payload});
 await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
 const applied=await Import.applyPass(w.env,w.source);
 assert.deepEqual([applied.imported,applied.exceptions],[1,0]);
 const imported=sql(w.file,`SELECT origin,seq,sort_key,gen,rev,rev_digest,published_at FROM event_record WHERE id='${entry.id}'`)[0];
 assert.equal(imported.origin,'archive');
 switchEventsToD1(w.file);
 const store=bucket();store.seed(checkpointOf([entry,entryOf(WEEK2,'deferred',{status:'pending'})],{status:'pending',nextRetryAt:'2026-12-14T03:24:00.000Z'}));
 const result=await A.deliverOwedPosterEvents({DB:w.env.DB,BUCKET:store},{nowMs:NOW});
 assert.deepEqual([result.published,result.acknowledged,result.failed],[2,2,false]);
 assert.equal(count(w.file,'event_record'),2,'the archived identity gets no second Event');
 assert.deepEqual(sql(w.file,`SELECT origin,seq,sort_key,gen,rev,rev_digest,published_at FROM event_record WHERE id='${entry.id}'`)[0],imported,'archive origin, sequence, sort key, generation and revision are all retained');
 assert.deepEqual(store.checkpoint().outbox.map(item=>item.deliveredAt),[iso(NOW),iso(NOW)]);
 // an archive object whose body differs from the frozen entry is a conflict, never an acknowledgement
 const v=importWorld({source:memorySource({pageSize:5})});
 putLegacy(v.source,{id:entry.id,at:entry.at,...entry.payload,hydrated:entry.payload.hydrated+1});
 await Import.listingPass(v.env,v.source);await Import.readPass(v.env,v.source);await Import.applyPass(v.env,v.source);
 switchEventsToD1(v.file);
 const s2=bucket();s2.seed(checkpointOf([entry]));
 const conflict=await A.deliverOwedPosterEvents({DB:v.env.DB,BUCKET:s2},{nowMs:NOW});
 assert.deepEqual([conflict.failure.reason,conflict.acknowledged],['event_identity_conflict',0]);assert.deepEqual(s2.puts(),[]);
}

// ---- genuine concurrency: two callers over one checkpoint publish one Event and acknowledge once -------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const entry=entryOf(WEEK2,'final');
 w.store.seed(checkpointOf([entry]));
 const read=await W.readCheckpoint(w.env);
 const [one,two]=await Promise.all([run(w,{read}),run(w,{read})]);
 assert.equal(count(w.file,'event_record'),1,'one Event');
 assert.deepEqual([one,two].map(item=>item.acknowledged).sort(),[0,1],'exactly one compare-and-swap wins');
 assert.deepEqual([one,two].filter(item=>item.markLost).map(item=>item.markFailure),['cas_conflict']);
 assert.equal(w.store.puts().length,2,'both attempted the write; the ETag guard let one through');
 assert.equal(w.store.checkpoint().outbox[0].deliveredAt,iso(NOW));
 // and a third call finds nothing owed
 assert.deepEqual([(await run(w)).published],[0]);
}

// ---- review P1.1: a duplicate identity in a parser-accepted checkpoint is refused before anything is published or written -----------------------------------------------------------------------------------
{
 const base=entryOf(WEEK2,'final');
 const other={...base,at:iso(T(base.at)+1000),payload:{...base.payload,hydrated:base.payload.hydrated+7}};
 // the real checkpoint reader accepts duplicate identities: the invariant is NOT established there
 assert.ok(W.parseCheckpoint(checkpointOf([base,other])),'the persisted checkpoint reader accepts the duplicate');
 // (a) same id, different frozen body, both owed, through the real read
 const a=world();a.store.seed(checkpointOf([base,other]));
 const refusedA=await run(a);
 assert.deepEqual([refusedA.route,refusedA.ok,refusedA.reason,refusedA.retryable],['d1',false,'poster_checkpoint_duplicate_identity',false]);
 assert.equal(count(a.file,'event_record'),0,'nothing is published, not even the first of the two');
 assert.deepEqual(a.store.puts(),[],'no checkpoint write');
 // (b) an already acknowledged copy plus an owed copy: the original mark is never rewritten
 const delivered={...base,deliveredAt:'2026-12-13T03:30:00.000Z'};
 const b=world();b.store.seed(checkpointOf([delivered,other]));const before=b.store.checkpoint();
 const refusedB=await run(b);
 assert.equal(refusedB.reason,'poster_checkpoint_duplicate_identity');
 assert.deepEqual(b.store.checkpoint(),before,'the prior deliveredAt is untouched');assert.equal(count(b.file,'event_record'),0);assert.deepEqual(b.store.puts(),[]);
 // (c) the supplied `read` seam is checked too
 const c=world();c.store.seed(checkpointOf([base,other]));
 const refusedC=await run(c,{read:await W.readCheckpoint(c.env)});
 assert.equal(refusedC.reason,'poster_checkpoint_duplicate_identity');assert.equal(count(c.file,'event_record'),0);
 // (d) the conflicting body already holds the identity in D1 (real publisher): still refused, the stored Event is untouched, nothing acknowledged
 const d=world();await Store.publishEvent(d.env,A.posterEventInput(base).input);d.store.seed(checkpointOf([base,other]));
 const events0=events(d.file);
 assert.equal((await run(d)).reason,'poster_checkpoint_duplicate_identity');
 assert.deepEqual(events(d.file),events0);assert.deepEqual(d.store.puts(),[]);
 // (e) distinct identities in the same checkpoint are unaffected, and an acknowledgement reaches only the verified instances
 const e=world();const second=entryOf(WEEK1,'final');e.store.seed(checkpointOf([second,base]));
 const ok=await run(e);
 assert.deepEqual([ok.published,ok.acknowledged,ok.failed],[2,2,false]);
}

// ---- review (documentation precision): a CAS that committed but whose reply was lost leaves nothing owed ---------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const entry=entryOf(WEEK2,'final');
 w.store.seed(checkpointOf([entry]));
 const rawPut=w.store.put.bind(w.store);
 let armed=true;
 w.store.put=async(key,value,options)=>{const saved=await rawPut(key,value,options);if(armed){armed=false;throw new Error('reply lost after commit');}return saved;};
 const first=await run(w);
 assert.deepEqual([first.published,first.acknowledged,first.markLost,first.markFailure],[1,0,true,'write_error'],'the caller cannot tell: unknown, reported as not acknowledged');
 assert.equal(w.store.checkpoint().outbox[0].deliveredAt,iso(NOW),'but the write DID commit');
 const outcomes=[];
 const next=await run(w,{nowMs:NOW+1000,ports:{publish:async(env,input)=>{outcomes.push(input.id);return Store.publishEvent(env,input);}}});
 assert.deepEqual([next.published,next.acknowledged,next.failed],[0,0,false],'nothing owed, nothing replayed, no second write');
 assert.deepEqual(outcomes,[]);assert.equal(count(w.file,'event_record'),1);
 assert.equal(w.store.checkpoint().outbox[0].deliveredAt,iso(NOW),'the committed mark is not rewritten');
}

// ---- the Events authority is the fence: a marker that is not provably d1 publishes nothing ----------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const entry=entryOf(WEEK2,'final');
 w.store.seed(checkpointOf([entry]));
 // the route read says d1, the publisher's own fresh read says otherwise (a switch landed or the marker is unprovable): refused, owed, nothing written
 const stale=await run(w,{ports:{publish:async()=>{throw Object.assign(new Error('event_authority_stale'),{code:'event_authority_stale'});}}});
 assert.deepEqual([stale.failure.reason,stale.failure.retryable,stale.acknowledged],['event_authority_stale',true,0]);
 const legacy=world({events:'r2'});legacy.store.seed(checkpointOf([entry]));
 const direct=await A.publishPosterEntry(legacy.env,entry);
 assert.deepEqual([direct.ok,direct.reason,direct.retryable],[false,'event_authority_legacy',true],'the shared publisher refuses a non-d1 marker before any write');
 assert.equal(count(legacy.file,'event_record'),0);
}

console.log('catalog poster events d1: inert, import-parity mapping, legacy route untouched, first success, oldest-first stop-on-failure prefix ack, old week and rollover, full outbox, CAS conflict, lost replies, conflicting and oversize payloads, torn parents, archive replay, concurrency, authority fence');
