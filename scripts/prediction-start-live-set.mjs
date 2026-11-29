// AIR-630: the live set (heapUsed + external after a forced GC) of one generation-switch batch_start, sampled at every D1 statement and R2 read, with the top samples and the statement at each.
// Usage: node --expose-gc scripts/prediction-start-live-set.mjs. Synchronous code between two I/O points is not sampled, so this bounds what is RETAINED across stages, not the transient peak inside the rebuild.
import {flowWorld} from '../tests/prediction-d1-flow-lib.mjs';
const T=Date.now();
const rich=n=>({genres:['Drama','Crime'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['D'+n],overview:'x'.repeat(600),shows:Array.from({length:6},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'C'+i,channelId:'ch'+i,title:'F'+n,programmeId:'p'+n+i}))});
const w=await flowWorld({films:13500,extra:rich,aux:'d1'});
await w.api('queue/reconcile',{});w.records.set('programme.json',{runId:'p2',films:[]});
const samples=[];const s=(tag)=>{globalThis.gc();const m=process.memoryUsage();samples.push([m.heapUsed+m.external,tag]);};
w.hooks.query=t=>s('d1:'+t.slice(0,70).replace(/\s+/g,' '));
const g=w.env.BUCKET.get;w.env.BUCKET.get=async(k,...a)=>{s('r2get:'+k);return g(k,...a);};
const pu=w.env.BUCKET.put;w.env.BUCKET.put=async(k,...a)=>{s('r2put:'+k);return pu(k,...a);};
globalThis.gc();const base=process.memoryUsage().heapUsed;
await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5});
const top=[...samples].sort((a,b)=>b[0]-a[0]).slice(0,14).map(([v,t])=>[Math.round(v/1e6),t]);
console.log(JSON.stringify(top,null,1));
