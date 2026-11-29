// AIR-630: live set INSIDE the catalog read of a queue rebuild. The projection hook of `readCatalog` runs once per parsed row, so it is a sampling point in the middle of otherwise synchronous code (every 1500th row).
// Usage: node --expose-gc scripts/prediction-readcatalog-live-set.mjs natural|forced   (13,500 films, D1 prediction and auxiliary authority, `queue/reconcile`). MiB of heapUsed + external; `forced` runs gc() at each point.
// The harness's sqlite stand-in materializes the result rows itself, so the absolute numbers include it; the trend within the loop is the point. Not a workerd measurement.
import {flowWorld} from '../tests/prediction-d1-flow-lib.mjs';
const T=Date.now();
const rich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),shows:Array.from({length:6},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'Film title '+n,programmeId:'prog'+n+'_'+i}))});
const w=await flowWorld({films:13500,extra:rich,aux:'d1'});
const mode=process.argv[2];if(!['natural','forced'].includes(mode)||typeof gc!=='function')throw new Error('run with --expose-gc and natural|forced');const forced=mode==='forced';let k=0;const pts=[];
const orig=w.ctx.queueFilmProjection;
w.ctx.queueFilmProjection=f=>{if(k++%1500===0){if(forced)gc();const m=process.memoryUsage();pts.push([k,Math.round((m.heapUsed+m.external)/1048576)]);}return orig(f);};
const log=console.log;console.log=()=>{};
gc();const base=process.memoryUsage();
await w.api('queue/reconcile',{});
console.log=log;
if(forced)gc();const end=process.memoryUsage();
console.log(process.argv[2],'base',Math.round((base.heapUsed+base.external)/1048576),'points',JSON.stringify(pts),'afterReconcile',Math.round((end.heapUsed+end.external)/1048576));
