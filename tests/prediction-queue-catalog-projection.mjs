// AIR-630: the queue rebuild reads the catalog projected to the fields it uses; the queue and the policy exclusion are unchanged by it.
// Offline: the real Worker code over a sqlite D1 stand-in and an in-memory R2. No Cloudflare, model, TMDB, Scheduled Task or production call.
import assert from 'node:assert/strict';
import {flowWorld} from './prediction-d1-flow-lib.mjs';

const heavy=n=>({
 genres:n%10===0?['Documentary']:['Drama'],
 actors:Array.from({length:12},(_,i)=>'Actor '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),
 shows:Array.from({length:6},(_,i)=>({start:Date.now()+i*36e5,end:Date.now()+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'t'+n,programmeId:'p'+n+'_'+i}))
});
const w=await flowWorld({films:200,extra:heavy});
const reads=[],log=console.log;console.log=(...a)=>{try{const line=JSON.parse(a.join(' '));if(line.event==='discovery_catalog_read'){reads.push(line);return;}}catch{/* not a JSON line */}log(...a);};
const r=await w.api('queue/reconcile',{});console.log=log;assert.equal(r.status,200);
assert.ok(reads.length>=1&&reads.every(line=>line.projected===true),'every catalog read of a rebuild is projected');
const start=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5});
assert.equal(start.status,200);assert.equal(start.data.films.length,5,'the projected rebuild still feeds a full manifest');
// A film the admission policy excluded when its row was parsed carries the verdict and never enters the queue.
const kept=w.ctx.allEnrichmentFilms({films:[]},{a:{id:'a',tmdbId:'1'},b:{id:'b',tmdbId:'2',queuePolicyExcluded:true}});
assert.equal(kept.map(f=>f.id).join(),'a');
const projected=w.ctx.queueFilmProjection({id:'a',tmdbId:'1',genres:['Drama'],actors:['x'],overview:'y',shows:[{start:5,channel:'c'}],discoveredAt:'t'});
assert.deepEqual(JSON.parse(JSON.stringify(projected)),{id:'a',tmdbId:'1',genres:['Drama'],discoveredAt:'t',shows:[{start:5}]});
console.log('prediction-queue-catalog-projection ok');
