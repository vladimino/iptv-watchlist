import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 / ADR 0240 decision 8: the REAL Worker code (loadWorker) routes every legacy journal write and the EPG / watchlist flushes by the ONE Events authority marker (real migrations
// and the real src/event-authority.js on scratch sqlite). The run-record adapter is recorded, not re-proved (tests/run-record-event-visibility-d1.mjs proves it against the real publisher).
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import * as EventAuthority from '../src/event-authority.js';
import * as EventRecordReader from '../src/event-record-reader.js';
import * as EventLegacyShape from '../src/event-legacy-shape.js';
import * as EventRecordStore from '../src/event-record-store.js';
import * as CatalogEnrichmentEpisodeD1 from '../src/catalog-enrichment-episode-d1.js';
import {migratedEpisodeD1} from './catalog-enrichment-episode-lib.mjs';
import {installCarrier} from './support/event-carrier.mjs';

const context=loadWorker();
context.EventAuthority=EventAuthority;
context.EventRecordReader=EventRecordReader;
context.EventLegacyShape=EventLegacyShape;
context.CatalogEnrichmentEpisodeD1=CatalogEnrichmentEpisodeD1;
const calls=[];
context.RunRecordEventVisibilityD1={
 async flushEpgRunEventD1(env,run){calls.push('epg');return {outcome:'acknowledged'};},
 async flushWatchlistRunEventD1(env,run){calls.push('watchlist');return {outcome:'acknowledged'};},
 async publishRunRecordJournalD1(env,run){calls.push('journal');return [];},
};
const call=code=>vm.runInContext(code,context);
context.globalThis_run=null;
const puts=[];
const bucket=()=>({async put(key){puts.push(key);return {etag:'e'};},async get(){return null;},async head(){return null;},async list(){return {objects:[],truncated:false};}});
const world=({d1=false,broken=false}={})=>{
 const file=migrated(Infinity);
 if(d1)switchEventsToD1(file);
 if(broken)sql(file,'DROP TRIGGER event_authority_keep');
 return {DB:d1Standin(file),BUCKET:bucket()};
};
const epgRun=()=>({runId:'r1',stage:'complete',completedAt:'2026-12-09T10:00:00.000Z',epgEventPending:{id:'epg-r1',type:'epg',at:'2026-12-09T10:00:00.000Z'}});
context.__env=null;context.__run=null;
const flushEpg=async(env,run)=>{context.__env=env;context.__run=run;return call('flushEpgEvent(__env,__run)');};
const flushWl=async(env,run)=>{context.__env=env;context.__run=run;return call('flushWatchlistEvent(__env,__run)');};
const guard=async env=>{context.__env=env;try{await call("legacyJournalEffect(__env,'test',async()=>{})");return 'passed';}catch(error){return error.code||error.message;}};

// d1: the adapter is used and no R2 object is written
{
 calls.length=0;puts.length=0;
 const env=world({d1:true});
 await flushEpg(env,epgRun());
 assert.deepEqual(calls,['epg']);assert.equal(puts.length,0);
 const run={runId:'r1',stage:'complete',watchlistEventFixed:true,events:[{type:'watchlist',id:'w1',at:'2026-12-09T10:00:00.000Z'}]};
 assert.equal(await flushWl(env,run),true);assert.deepEqual(calls,['epg','watchlist']);
 assert.equal(await guard(env),'event_authority_d1','a legacy journal write is refused after the switch');
}
// r2: the adapter is never reached; the legacy guard passes
{
 calls.length=0;
 const env=world();
 assert.equal(await guard(env),'passed');
 const run=epgRun();
 await flushEpg(env,run).catch(()=>{});
 assert.deepEqual(calls,[],'r2: the D1 adapter is not reached');
}
// unreadable marker: nothing is delivered, the mark stays, no legacy default
{
 calls.length=0;puts.length=0;
 const env=world({broken:true});
 const run=epgRun();
 await flushEpg(env,run);
 assert.deepEqual(calls,[]);assert.equal(puts.length,0);assert.ok(run.epgEventPending,'the pending mark is kept');
 assert.equal(await guard(env),'event_authority_unavailable');
 const wl={runId:'r1',stage:'complete',watchlistEventFixed:true,events:[{type:'watchlist',id:'w1',at:'2026-12-09T10:00:00.000Z'}]};
 assert.equal(await flushWl(env,wl),false);assert.equal(wl.watchlistEventPending,true);assert.equal(puts.length,0);
}
// reader: d1 serves the D1 feed (live row, one page shape), r2 never serves D1 rows, an unreadable marker is an explicit degraded error and never a legacy page
{
 const page=async(env,cursor=null,after=null)=>{context.__env=env;context.__cursor=cursor;context.__after=after;try{return await call('eventPage(__env,__cursor,__after)');}catch(error){return {error:error.code||error.message};}};
 const env=world({d1:true});
 await EventRecordStore.publishEvent(env,{id:'evt-1',type:'epg',occurredAt:'2026-12-09T10:00:00.000Z',details:{films:1},refs:[],sources:[]});
 const served=await page(env);
 assert.ok(!served.error,String(served.error));
 assert.deepEqual([...served.events.map(e=>e.id)],['evt-1']);
 assert.equal(typeof served.head.seq,'number');
 const after=await page(env,null,'0');
 assert.deepEqual([...after.events.map(e=>e.id)],['evt-1'],'?after is served by the D1 live feed');
 assert.equal((await page(env,'not-a-cursor')).error,'invalid_cursor');
 const legacy=await page(world());
 assert.equal(legacy.error,'event_publication_unavailable','r2: GET is fail-closed, no R2 list');
 assert.equal((await page(world({broken:true}))).error,'event_publication_unavailable');
}
// persistEvents: d1 -> the adapter's journal publication; unreadable marker -> throws, writes nothing
{
 const persist=async env=>{context.__env=env;context.__run={runId:'r1',events:[]};try{await call('persistEvents(__env,__run,{})');return 'ok';}catch(error){return error.code||error.message;}};
 calls.length=0;puts.length=0;
 assert.equal(await persist(world({d1:true})),'ok');assert.deepEqual(calls,['journal']);assert.equal(puts.length,0);
 calls.length=0;
 assert.equal(await persist(world({broken:true})),'event_publication_unavailable');assert.deepEqual(calls,[]);
}
// ---- AIR-720 review 6313670491 P1.3a: the ACTUAL Discovery writer with an injected UNKNOWN publication outcome keeps its in-flight registration (the drain proof never reports zero over it), while the caller still sees 'failed' ----
{
 const fs=await import('node:fs');
 const {sqliteSync}=await import('./sqlite-session.mjs');
 const file=migrated(Infinity);
 const carrier=fs.readFileSync(new URL('../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
 const installed=installCarrier(file);assert.equal(installed.status,0,installed.stderr);
 const env={DB:d1Standin(file),BUCKET:bucket()};
 const saved={commit:context.commitPublishedPayload,mode:context.discoveryNewMode};
 context.discoveryNewMode=()=>true;
 const event={id:'discovery-x',type:'discovery',kind:'hour',at:'2026-12-09T10:00:00.000Z'};
 const write=async()=>{context.__env=env;context.__event=event;return call('writeDiscoveryEvent(__env,__event)');};
 // an exception of the commit (R2 put / index commit of unknown outcome): the caller-facing result is unchanged, the registration stays
 context.commitPublishedPayload=async()=>{throw new Error('r2_put_outcome_unknown');};
 assert.equal(await write(),'failed','the caller-facing failed result is preserved');
 let rows=sql(file,'SELECT writer FROM event_write_inflight');assert.deepEqual(rows.map(row=>row.writer),['discovery'],'the unknown outcome leaves its registration unresolved');
 sql(file,"UPDATE event_write_admission SET closed=1,changed_at='2026-12-09T10:01:00.000Z',reason='c2' WHERE id=1");
 const drained=await EventAuthority.legacyEventWritesDrained(env);
 assert.equal(drained.closed,true);assert.equal(drained.drained,false,'closed, but NOT drained: the unknown outcome is unresolved');
 assert.equal(drained.unresolved.length,1);
 // a KNOWN settled commit releases its own registration only
 sql(file,"UPDATE event_write_admission SET closed=0,changed_at='2026-12-09T10:02:00.000Z',reason='open' WHERE id=1");
 context.commitPublishedPayload=async()=>'written';
 assert.equal(await write(),'written');
 rows=sql(file,'SELECT writer FROM event_write_inflight');assert.equal(rows.length,1,'only the unresolved one remains; the settled write released its own token');
 context.commitPublishedPayload=saved.commit;context.discoveryNewMode=saved.mode;
}
// GET /api/events fills unknown Catalog Enrichment transition counts from the named tick (SELECT-only).
{
 const page=async(env,cursor=null,after=null)=>{context.__env=env;context.__cursor=cursor;context.__after=after;try{return await call('eventPage(__env,__cursor,__after)');}catch(error){return {error:error.code||error.message};}};
 const file=migratedEpisodeD1();
 const env={DB:d1Standin(file),BUCKET:bucket()};
 sql(file,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen) VALUES ('t-g848','2026-12-21T09:25:27.000Z','2026-12-21T09:25:27.000Z','stopped','{\"units\":9,\"steps\":2,\"errors\":1,\"failedStatements\":0,\"stop\":\"error\"}',848)");
 await EventRecordStore.publishEvent(env,{id:'ceep-847-enrichment_error-1',type:'catalog_enrichment',occurredAt:'2026-12-21T09:25:27.000Z',details:{report:'transition',transition:'enrichment_error',episode:{lowerGen:847},counts:{units:null,filmSteps:null,errors:null,failedStatements:null},observation:{errors:1,generation:848}},refs:[],sources:[]});
 const before=sql(file,"SELECT details FROM event_record WHERE id='ceep-847-enrichment_error-1'")[0].details;
 assert.match(before,/"units":null/);
 const served=await page(env);
 assert.ok(!served.error,String(served.error));
 const card=served.events.find(event=>event.id==='ceep-847-enrichment_error-1');
 assert.deepEqual(card.counts,{units:9,filmSteps:2,errors:1,failedStatements:0});
 assert.match(sql(file,"SELECT details FROM event_record WHERE id='ceep-847-enrichment_error-1'")[0].details,/"units":null/,'the stored Event is not rewritten');
}
console.log('worker events route: ok');
