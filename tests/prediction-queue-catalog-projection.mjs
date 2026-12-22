import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-630: the queue rebuild reads the catalog projected to the fields it uses; the queue, the manifest, the coverage and the admission-policy exclusion are those of the unprojected read.
// Offline: the real Worker code and the production admission policy over a sqlite D1 stand-in and an in-memory R2. No Cloudflare, model, TMDB, Scheduled Task or production call.
import assert from 'node:assert/strict';
import {flowWorld} from './prediction-d1-flow-lib.mjs';
import * as PredictionD1 from '../src/prediction-d1.js';

const T=Date.now(),FILMS=60;
const kind=n=>n===1?'documentary':n===2?'concert':n===3?'music_feature':null;
const extra=n=>({
 title:n===2?'Band: Live in Concert':'Film '+n,original:n===2?'Band: Live in Concert':'Film '+n,
 overview:n===2?'A recorded live concert performance of the band.':'A story '+n,
 categories:n===2?['Concert']:[],
 genres:kind(n)==='documentary'?['Documentary']:kind(n)==='concert'?['Music']:kind(n)==='music_feature'?['Music','Drama']:['Drama'],
 actors:Array.from({length:12},(_,i)=>'Actor '+n+' '+i),directors:['Director '+n],
 discoveredAt:new Date(T-n*1000).toISOString(),
 shows:Array.from({length:6},(_,i)=>({start:T+(n%7-2)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'t'+n,programmeId:'p'+n+'_'+i}))
});

async function world(projected){
 const w=await flowWorld({films:FILMS,extra,policy:true,aux:'d1'});
 if(!projected)w.ctx.queueFilmProjection=film=>film;
 // A watchlist film sharing the TMDB identity of a catalog film (the catalog one is dropped by the identity dedupe).
 w.records.set('programme.json',{runId:'p1',films:[{id:'wl_9',tmdbId:'9',title:'Film 9',genres:['Drama'],shows:[{start:T,channelId:'ch0'}]}]});
 const reads=[],log=console.log;console.log=(...a)=>{try{const line=JSON.parse(a.join(' '));if(line.event==='discovery_catalog_read'){reads.push(line);return;}}catch{/* not a JSON line */}log(...a);};
 try{
  const r=await w.api('queue/reconcile',{});assert.equal(r.status,200);
  const head=await PredictionD1.openQueue(w.env),queue=structuredClone(head.queue);
  const start=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5});assert.equal(start.status,200);
  return {w,reads,queue,manifest:start.data.films.map(f=>f.filmId)};
 }finally{console.log=log;}
}
const volatile=queue=>{const q=structuredClone(queue);for(const k of ['refreshedAt','priorityAsOf','advancedAt'])delete q[k];
 // `expiresInMs` is relative to the wall clock of each build; the absolute `availableUntil` is compared.
 for(const entry of Object.values(q.priority||{}))delete entry.expiresInMs;return q;};

const full=await world(false),slim=await world(true);
assert.ok(slim.reads.length>=1&&slim.reads.every(l=>l.projected===true),'every catalog read of the rebuild is projected');

// The fixtures really are what they claim, under the production policy and the full record.
const policy=n=>full.w.ctx.policyExcludedPresentedFilm({id:'tmdb_'+n,tmdbId:String(n),...extra(n)});
assert.equal(policy(1),true,'Documentary excluded');assert.equal(policy(2),true,'concert excluded (needs title, overview and categories)');
assert.equal(policy(3),false,'a Music feature is admitted');assert.equal(policy(4),false);

const ids=queue=>[...queue.hotPending,...queue.coldPending];
assert.deepEqual(ids(slim.queue),ids(full.queue),'the ordered queue is the unprojected one');
assert.deepEqual(volatile(slim.queue),volatile(full.queue),'priorities, work, retries and counters are the unprojected ones');
assert.deepEqual(slim.manifest,full.manifest,'the manifest holds the same films in the same order');
for(const n of [1,2])assert.ok(!ids(slim.queue).includes('tmdb_'+n),'tmdb_'+n+' is excluded');
assert.ok(ids(slim.queue).includes('tmdb_3'),'the admitted Music feature is queued');
assert.ok(ids(slim.queue).filter(id=>id==='tmdb_9'||id==='wl_9').length<=1,'the shared identity is queued once');
assert.equal(ids(slim.queue).length,ids(full.queue).length);

// Coverage counts the excluded films exactly as before.
const coverage=async x=>JSON.parse(JSON.stringify((await x.w.ctx.predictionEventSnapshot(x.w.env,x.queue,null,null)).coverage));
const a=await coverage(slim),b=await coverage(full);
assert.ok(b&&b.confirmedFilmsTotal>=FILMS-3,'the control computed a coverage');
assert.deepEqual(a,b,'coverage (the event snapshot read) is the unprojected one and counts the excluded films');

// The shape of the projection.
const out=slim.w.ctx.queueFilmProjection({id:'a',tmdbId:'1',genres:['Drama'],actors:['x'],overview:'y',shows:[{start:5,channel:'c'}],discoveredAt:'t'});
assert.equal(JSON.stringify(out),'{"id":"a","tmdbId":"1","genres":["Drama"],"discoveredAt":"t","shows":[{"start":5}]}');
console.log('prediction-queue-catalog-projection ok');
