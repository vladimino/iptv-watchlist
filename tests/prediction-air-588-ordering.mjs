// AIR-588 (A2, ADR 0204): ordering drift of the same completed generation leaves the synchronous batch_start. The hourly writer that rebuilt it is retired (ADR 0245 P12). Offline: the real Worker over a sqlite D1 stand-in and an in-memory R2, with a stand-in for the published-EPG signature read. No production call.
import assert from 'node:assert/strict';
import * as PredictionD1 from '../src/prediction-d1.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
const signed=(record,signature)=>{if(!record)return record;record={...record};if(typeof signature==='string')Object.defineProperty(record,'assignedShowsSignature',{value:signature,enumerable:false,configurable:true});return record;};

const now=Date.now();
const make=async({films=12}={})=>{
 const w=await flowWorld({films,extra:()=>({shows:[{start:now-10*86400000}]})});
 const state={signature:'s0',down:false,reads:0,onRead:null};
 w.ctx.PublishedEpg={
  currentGeneration:async()=>({authority:'d1',programmeRunId:'p1',phase:'published',fence:'d1:1:p1',generation:1}),
  readDocumentAt:async(env,run,kind)=>{const record=w.records.get(kind==='watchlist'?'watchlist.json':'programme.json')??null;if(kind==='watchlist')return record;state.reads++;if(state.onRead)await state.onRead(state.reads);return signed(record,state.down?null:state.signature);},
  assignedShowsSignature:async()=>{state.reads++;if(state.down)throw new Error('d1 down');const value=state.signature;if(state.onRead)await state.onRead(state.reads);return value;},
 };
 // Discovery assigned shows (now airing) to the first `n` films of the fixed generation p1.
 const assign=(n,signature)=>{w.records.set('programme.json',{runId:'p1',films:[],catalogFilms:Array.from({length:n},(_,i)=>({tmdbId:String(i+1),shows:[{channelId:'c',channel:'C',start:now-600000,end:now+7200000,basis:'discovery'}]}))});state.signature=signature;};
 w.records.set('sync.json',{runId:'p1',stage:'complete'});assign(0,'s0');
 assert.equal((await w.api('queue/reconcile',{})).status,200);
 const queue=async()=>(await PredictionD1.openQueue(w.env)).queue;
 const leaseRow=()=>sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0];
 const release=()=>{if(leaseRow())sql(w.file,"UPDATE prediction_lease SET expires_at=1, document_json=json_set(document_json,'$.expiresAt',1)");};
 const body={scope:'watchlist_all',mode:'queued',trigger:'scheduled',taskId:'task00',manifestSize:3,capacity:{remainingPercent:100}};
 const start=async(extra={})=>{release();w.logs.length=0;return w.api('batch/start',{...body,...extra});};
 const line=()=>w.logs.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.event==='prediction_step_timing'&&l.step==='batch_start').at(-1);
 const ageQueue=async ms=>{const head=await PredictionD1.openQueue(w.env);head.queue.refreshedAt=new Date(Date.parse(head.queue.refreshedAt)-ms).toISOString();assert.ok(await PredictionD1.writeQueue(w.env,head,head.queue));};
 return {w,state,assign,queue,release,start,line,ageQueue};
};
const lanes=r=>r.data.films.map(f=>f.filmId+':'+f.lane);

// 1. A Task start on a queue owing an ordering re-rank of its own generation: no rebuild, no queue_refresh stage, the stored order is delivered; the dry run still reports the cause.
{
 const t=await make();const before=await t.queue();
 t.assign(5,'s1');
 const dry=await t.w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:3,capacity:{remainingPercent:100},dryRun:true});
 assert.equal(dry.data.priorityCause,'shows_signature_changed','the dry run still names the pending re-rank');
 const r=await t.start();
 assert.equal(r.status,200,JSON.stringify(r.data).slice(0,300));assert.equal(r.data.status,'running');
 assert.ok(lanes(r).every(x=>x.endsWith(':cold')),'the stored (cold) order is delivered, the accepted lag: '+lanes(r));
 const after=await t.queue();assert.equal(after.refreshedAt,before.refreshedAt,'no rebuild');assert.equal(after.showsSignature,'s0');
 const l=t.line();assert.equal(l.notes.orderingDeferred,1);assert.equal(l.notes.refreshRounds,0);assert.ok(!l.stages.some(s=>s.stage==='queue_refresh'),'no queue_refresh stage');
 assert.equal(l.notes.priorityLagAccepted,1,'the post-lease preflight still sees the drift and accepts the lag');
}

// 2. What the start still refreshes itself.
{
 // an unreadable signature: the start keeps today's behaviour (no silent cold pick)
 const t=await make();t.assign(4,'s1');t.state.down=true;
assert.equal((await t.queue()).showsSignature,'s0');
 const r=await t.start();assert.notEqual(r.data.status,'running','an unreadable signature is never deferred: '+JSON.stringify(r.data).slice(0,200));
 t.state.down=false;
}
{
 // a queue that fails the advance gate (a new taste profile) is the start's to rebuild
 const t=await make();t.assign(4,'s1');
 const profile={version:2,profileHash:'p2',profile:{ratingScale:'Scale 2'}};t.w.records.set('enrichment/profile/versions/2.json',profile);await PredictionD1.saveMutable(t.w.env,'enrichment/profile/current.json',profile);
 const r=await t.start();assert.equal(r.data.status,'running');assert.ok(t.line().notes.refreshRounds>=1,'the start refreshed the stale queue itself');assert.ok(!t.line().notes.orderingDeferred);
}
{
 // a queue older than the 90-minute lag bound: the start rebuilds itself even for ordering drift
 const t=await make();t.assign(4,'s1');await t.ageQueue(91*60000);
 const r=await t.start();assert.equal(r.data.status,'running');assert.ok(!t.line().notes.orderingDeferred,'past the lag bound nothing is deferred');assert.equal(t.line().notes.refreshRounds,1);
 assert.equal((await t.queue()).showsSignature,'s1');assert.ok(lanes(r).every(x=>x.endsWith(':hot')));
}
{
 // a queue ranked while the signature was unreadable stores none: not a proven drift, the start rebuilds it
 const t=await make();const head=await PredictionD1.openQueue(t.w.env);head.queue.showsSignature=null;assert.ok(await PredictionD1.writeQueue(t.w.env,head,head.queue));
 t.state.signature='s1';
 const r=await t.start();assert.equal(r.data.status,'running');assert.ok(!t.line().notes.orderingDeferred);assert.equal((await t.queue()).showsSignature,'s1');
}
{
 // an idle stored queue: nothing to deliver now, so the start reconciles before it can answer noop (AIR-529), as before
 const t=await make({films:2});
 const head=await PredictionD1.openQueue(t.w.env);const q=head.queue;q.pending=[];q.hotPending=[];q.coldPending=[];q.priorityCount=0;q.hotCount=0;q.coldCount=0;assert.ok(await PredictionD1.writeQueue(t.w.env,head,q));
 t.assign(2,'s1');
 const r=await t.start();assert.ok(!t.line().notes.orderingDeferred,'an idle queue is never deferred: '+JSON.stringify(t.line().notes));assert.equal(r.data.status,'running','the start reconciled instead of answering noop');assert.equal((await t.queue()).showsSignature,'s1');
}

console.log('AIR-588 A2: ordering drift deferred by the start; unreadable, stale, overdue, unverified and idle queues unchanged');
