import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-810: pins the CURRENT contract of main that the P0 fixtures and ADR 0245 refer to ("existing" and "amended" rows of the section 15 matrix).
// The oracle adapter of the harness proves fixture consistency only; this file proves that the facts the fixtures assume about main are true today, so a later node
// that changes one of them must change this file in the same PR. Nothing here repairs or claims the old held-drain runner is repaired: it records a measured baseline.
// Local sqlite and in-memory R2 only. No clock, no network, no production read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PublishedEpg from '../src/published-epg.js';
import {flowWorld,sql,auxStage} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';

const now=1_700_000_000_000;
const proven={pointer:true,bodyVerified:true};

// 1. Matrix row 1/2/3: the work key. SCOPE OF THIS FACT: `decidePredictionWorkKey` is a tested but DORMANT export of src/prediction-d1.js; no production path calls it (grep src: its only
// occurrence is the definition). These assertions pin the contract the function states, NOT the behavior of the reachable runner. What the Worker does with the two spellings today is
// held by the reachable-path tests listed in the matrix (prediction-work-key.mjs states the same dormant contract; letterboxd-sync-bundle-open-authority.mjs reaches the runner).
assert.deepEqual(PredictionD1.decidePredictionWorkKey({queueId:'tmdb_6950',authorized:['tmdb_6950','21io'],facts:{'21io':proven},coverage:'complete',now}),{action:'work',workKey:'21io',reason:'unique_holder'});
assert.deepEqual(PredictionD1.decidePredictionWorkKey({queueId:'21io',authorized:['tmdb_6950','21io'],facts:{tmdb_6950:proven},coverage:'complete',now}),{action:'work',workKey:'tmdb_6950',reason:'unique_holder'});
assert.equal(PredictionD1.decidePredictionWorkKey({queueId:'tmdb_6950',authorized:['tmdb_6950','21io'],facts:{tmdb_6950:proven,'21io':{fingerprint:true}},coverage:'complete',now}).reason,'multi_holder','two holders defer today');
assert.equal(PredictionD1.decidePredictionWorkKey({queueId:'tmdb_1',authorized:['tmdb_1','lid'],facts:{},coverage:'complete',retries:{lid:{attempts:P0.RETRY_BUDGET}},now}).reason,'retry_exhausted_other_spelling');

// 2. Matrix row 10/12: the confidence assessor vectors the comparator fixtures are built on.
{
 const sparse=P0.vectorOf(P0.fingerprintFixture({label:'sparse',supported:1,unknown:12}));
 assert.deepEqual([sparse.supported,sparse.applicable],[1,13],'sparse is 1 of 13');
 const rich=P0.vectorOf(P0.fingerprintFixture({label:'rich',supported:10,unknown:1,notApplicable:2}));
 assert.deepEqual([rich.supported,rich.applicable],[10,11],'rich is 10 of 11');
 assert.equal(P0.vectorOf(P0.fingerprintFixture({label:'na',supported:0,unknown:0,notApplicable:13})).applicable,0,'all not_applicable has no denominator');
 assert.equal(P0.vectorOf(P0.legacyFingerprint()).status,'legacy');
}

// 3. Matrix row 15/29/31: the queue functions of main, loaded the way tests/prediction-recovery-slots.mjs loads them.
const w=await flowWorld({films:12});
{
 const slots=vm.runInContext('recoveryBatchSlots',w.ctx);
 for(let n=0;n<=300;n++)assert.equal(slots(n),P0.recoverySlots(n),'recoveryBatchSlots('+n+') equals the ADR formula');
 assert.equal(vm.runInContext('typeof queueLaneIds',w.ctx),'function');
 assert.equal(vm.runInContext('typeof queueBatchIds',w.ctx),'function');
 assert.equal(P0.migrationShare(5),3);
}

// 4. Matrix row 19: the Hot lane order of buildPredictionQueue, driven through the real queue/reconcile.
{
 const H=3600000,at=Date.now();
 const starts={1:-2*H,2:-52*H,3:-69*H,4:20*H,5:-10*H,6:-2*H};
 w.records.set('programme.json',{runId:'p1',films:[],catalogFilms:Object.entries(starts).map(([n,d])=>({tmdbId:String(n),shows:[{channelId:'c',channel:'C',start:at+d,end:at+d+7200000,basis:'discovery'}]}))});
 w.ctx.PublishedEpg={
  currentGeneration:async()=>({authority:'d1',programmeRunId:'p1',phase:'published',fence:'d1:1:p1',generation:1}),
  readDocumentAt:async(e,run,kind)=>w.records.get(kind==='watchlist'?'watchlist.json':'programme.json')??null,
  assignedShowsSignature:async()=>'s0',
 };
 const done=await w.api('queue/reconcile',{});
 assert.equal(done.status,200,JSON.stringify(done.data).slice(0,300));
 const real=(await PredictionD1.openQueue(w.env)).queue.hotPending;
 const hot=(rank,expiresInMs,availableNow,earliestStart)=>({rank,expiresInMs,availableNow,availableToday:availableNow,earliestStart});
 const rows=[
  P0.row('tmdb_1',{cat:'hot',need:'missing',hot:hot(1,null,true,at-2*H)}),
  P0.row('tmdb_2',{cat:'hot',need:'missing',hot:hot(0,20*H,true,at-52*H)}),
  P0.row('tmdb_3',{cat:'hot',need:'missing',hot:hot(0,3*H,true,at-69*H)}),
  P0.row('tmdb_4',{cat:'hot',need:'missing',hot:hot(1,null,false,at+20*H)}),
  P0.row('tmdb_5',{cat:'hot',need:'missing',hot:hot(1,null,true,at-10*H)}),
  P0.row('tmdb_6',{cat:'hot',need:'missing',hot:hot(1,null,true,at-2*H)}),
 ];
 const oracle=[...rows].sort(P0.hotCompare).map(r=>r.filmId);
 assert.deepEqual([...real],oracle,'the oracle Hot order equals the order of the real queue builder');
}

// 5. Matrix row 35: the held-drain baseline of AIR-748 (2 versus 5 held rows): a HISTORICAL MEASUREMENT of the old runner (counted statements, not heap), recorded as it is today. It is not
// production OOM proof and not a target: ADR 0245 allows indexed per-Film work to scale with the held work and forbids a whole-collection or whole-document read per held Film (see the
// held scenarios of the harness, which separate those counters).
{
 const P1='11111111-1111-4111-8111-111111111111';
 const measure=async held=>{
  const world=await flowWorld({films:20,aux:'d1'});
  sql(world.file,"UPDATE published_epg_authority SET mode='d1', cutover='open' WHERE id=1");
  world.ctx.PublishedEpg=PublishedEpg;
  const ids=sql(world.file,'SELECT film_id AS id FROM discovery_admission ORDER BY film_id').map(r=>r.id);
  const t=Date.now();
  const programme={runId:P1,updatedAt:new Date(t).toISOString(),films:ids.map((id,i)=>({id,title:id,shows:[{channelId:'c1',channel:'One',start:t+(i%2?48:0)*3600000,end:t+(i%2?48:0)*3600000+7200000,title:id,programmeId:'prog_'+id}]}))};
  assert.equal((await PublishedEpg.publishGeneration(world.env,{programmeRunId:P1,phase:'published',expectedProgrammeRunId:null,programme,watchlist:{films:ids.slice(0,4).map(id=>({id,title:id}))}})).replay,false);
  const body=taskId=>({scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:12,taskId,capacity:{remainingPercent:100}});
  const first=await world.api('batch/start',body('task00'));
  assert.equal(first.status,200);
  const films=[...new Map(first.data.films.map(f=>[f.filmId,f])).values()].slice(0,held);
  assert.equal(films.length,held);
  const items=films.map(f=>({filmId:f.filmId,...(f.plan==='prediction_only'?{}:{fingerprint:world.fingerprint}),prediction:world.prediction}));
  assert.equal((await world.api('batch/hold',{runId:first.data.runId,epoch:first.data.lease.epoch,items})).status,200);
  assert.equal((await world.api('complete',{runId:first.data.runId,reason:'external_termination',taskId:'task00'})).status,200);
  assert.equal((await auxStage(world)).length,held);
  const meter=new P0.ResourceMeter();let inDrain=false;
  const log=world.ctx.console.log;
  world.ctx.console.log=(...a)=>{log(...a);try{const e=JSON.parse(a.join(' '));if(e.event==='prediction_stage_boundary'&&e.stage==='stage_drain')inDrain=e.edge==='entry';}catch{/* not JSON */}};
  world.hooks.query=text=>{if(!inDrain)return;if(/SELECT chunk_text AS chunk FROM prediction_queue/.test(text))meter.count('queue_reads');if(/FROM published_epg_document/.test(text))meter.count('programme_reads');};
  const second=await world.api('batch/start',body('task15'));
  assert.equal(second.status,200,JSON.stringify(second.data).slice(0,300));
  assert.equal(second.data.drained?.committed,held);
  return {queue:meter.get('queue_reads'),programme:meter.get('programme_reads')};
 };
 const two=await measure(2),five=await measure(5);
 assert.deepEqual(two,five,'the drain does not scale with its held rows: '+JSON.stringify({two,five}));
 assert.equal(five.programme,0,'no published programme read inside the drain of an unchanged generation');
 assert.equal(five.queue,1,'one stored queue read (the settlement)');
}

// 6. Matrix row 36/37: the retirement inventory baseline (structure only; hit counts are recorded in the evidence, not pinned) and the readable historical evidence.
{
 const scan=P0.scanRetirementInventory();
 assert.equal(scan.length,P0.RETIREMENT_INVENTORY.length);
 for(const item of scan)assert.ok(Number.isInteger(item.hits)&&item.hits>=0,item.id);
 const history=P0.historicalEvidence();
 assert.ok(history.files.length>0);assert.deepEqual(history.missing,[],'every AIR-712 evidence file is readable');
}

console.log('prediction-p0-existing-facts: ok');
