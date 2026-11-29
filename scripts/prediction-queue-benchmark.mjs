// AIR-630: offline, production-shaped measurement of one Prediction rebuild and one batch_start over the real Worker code (sqlite D1 stand-in, in-memory R2, D1 prediction and auxiliary authority).
// Usage: node --expose-gc scripts/prediction-queue-benchmark.mjs [--films 13500] [--shows 6] [--scenario current|generation] [--manifest 5]
// `current`: the queue is rebuilt once, then batch_start reads it (S5). `generation`: the published programme run changes first, so batch_start rebuilds (true generation switch, refreshRounds 1).
// Memory is sampled at every D1 statement and R2 read as heapUsed + external (`peakMB` above the baseline taken after a forced GC just before the step, `peakAbsMB` absolute; compare the absolute peak, because the baseline itself shrinks when less is retained); `rssMB` is the process resident set after the run. The harness (sqlite JSON rows, the in-memory R2)
// is part of every number: it is a relative before/after measure of the Worker code's allocations, not the workerd isolate limit.
import {flowWorld} from '../tests/prediction-d1-flow-lib.mjs';
const arg=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>=0?process.argv[i+1]:fallback;};
const films=Number(arg('films',13500)),shows=Number(arg('shows',6)),scenario=arg('scenario','generation'),manifestSize=Number(arg('manifest',5));
const T=Date.now();
const rich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),
 shows:Array.from({length:shows},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'Film title '+n,programmeId:'prog'+n+'_'+i}))});
const w=await flowWorld({films,extra:rich,aux:'d1'});
let peak=0;const sample=()=>{const m=process.memoryUsage(),v=m.heapUsed+m.external;if(v>peak)peak=v;};
w.hooks.query=sample;
const get=w.env.BUCKET.get;w.env.BUCKET.get=async(...a)=>{sample();return get(...a);};
const log=console.log,reads=[];console.log=(...a)=>{try{const l=JSON.parse(a.join(' '));if(l.event==='discovery_catalog_read'){reads.push(l);return;}}catch{/* not JSON */}log(...a);};
const mb=bytes=>Math.round(bytes/1048576);
const measure=async fn=>{globalThis.gc?.();const base=process.memoryUsage();peak=0;const t=Date.now();const out=await fn();return {out,ms:Date.now()-t,peakMB:mb(Math.max(0,peak-base.heapUsed-base.external)),peakAbsMB:mb(peak),baseMB:mb(base.heapUsed+base.external),rssMB:mb(process.memoryUsage().rss)};};
const rebuild=await measure(()=>w.api('queue/reconcile',{}));
if(scenario==='generation')w.records.set('programme.json',{runId:'p2',films:[]});
const catalogReadsBefore=reads.length;
const start=await measure(()=>w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize}));
console.log=log;
const line=w.logs.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.step==='batch_start').at(-1);
console.log(JSON.stringify({films,shows,scenario,rebuild:{status:rebuild.out.status,ms:rebuild.ms,peakMB:rebuild.peakMB,peakAbsMB:rebuild.peakAbsMB,baseMB:rebuild.baseMB},start:{status:start.out.status,manifestFilms:start.out.data.films?.length,ms:start.ms,peakMB:start.peakMB,peakAbsMB:start.peakAbsMB,baseMB:start.baseMB,rssMB:start.rssMB,
 catalogReads:reads.slice(catalogReadsBefore).map(r=>r.projected?'projected':'whole'),r2:line?.r2?.n,d1:line?.d1?.n,refreshRounds:line?.notes?.refreshRounds,preflights:line?.notes?.preflights,manifestBytes:line?.notes?.manifestBytes}}));
