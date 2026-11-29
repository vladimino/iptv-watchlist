// AIR-630: allocation provenance of one generation-switch batch_start (labelled taskId start), by V8's sampling heap profiler.
// Usage: node --expose-gc scripts/prediction-start-allocation-profile.mjs [--films 13500] [--shows 6] [--interval 4096] [--top 25]
// The profiler samples allocations during the start only, including objects already collected by a GC, so the table is ALLOCATED volume per function (where bytes are created), not the retained set and not the peak.
// Same fixture as scripts/prediction-queue-benchmark.mjs. Harness code (sqlite stand-in, JSON parsing of rows, in-memory R2) is in the table: rows from `evalmachine`/src files are the Worker code, `tests/` and node internals are the harness.
import inspector from 'node:inspector';
import {flowWorld,labelStarts} from '../tests/prediction-d1-flow-lib.mjs';
const arg=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>=0?process.argv[i+1]:fallback;};
const films=Number(arg('films',13500)),shows=Number(arg('shows',6)),interval=Number(arg('interval',4096)),topN=Number(arg('top',25));
const T=Date.now();
const rich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),
 shows:Array.from({length:shows},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'Film title '+n,programmeId:'prog'+n+'_'+i}))});
const w=await flowWorld({films,extra:rich,aux:'d1'});labelStarts(true);
const r=await w.api('queue/reconcile',{});if(r.status!==200)throw new Error('reconcile '+r.status);
w.records.set('programme.json',{runId:'p2',films:[]});
const log=console.log;console.log=(...a)=>{try{if(JSON.parse(a.join(' ')).event==='discovery_catalog_read')return;}catch{/* not JSON */}log(...a);};
const session=new inspector.Session();session.connect();
const post=(m,p)=>new Promise((ok,no)=>session.post(m,p,(e,v)=>e?no(e):ok(v)));
await post('HeapProfiler.enable');
await post('HeapProfiler.startSampling',{samplingInterval:interval,includeObjectsCollectedByMajorGC:true,includeObjectsCollectedByMinorGC:true});
const start=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5});
const {profile}=await post('HeapProfiler.stopSampling');console.log=log;
const line=w.logs.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.step==='batch_start').at(-1);
if(start.status!==200||start.data.films?.length!==5||!start.data.runId||start.data.lease?.epoch===undefined)throw new Error('start '+start.status);
if(line?.notes?.refreshRounds!==1||!line.stages.some(s=>s.stage==='queue_refresh')||!line.stages.some(s=>s.stage==='manifest_ready'))throw new Error('the start did not take the refresh and manifest_ready path');
const self=new Map(),walk=(node)=>{const f=node.callFrame,key=(f.functionName||'(anonymous)')+' '+(f.url.replace(/^file:\/\/.*\/iptv-watchlist\//,'')||'(vm)')+':'+f.lineNumber;self.set(key,(self.get(key)||0)+node.selfSize);for(const c of node.children)walk(c);};
walk(profile.head);
const total=[...self.values()].reduce((a,b)=>a+b,0),MiB=1048576;
const rows=[...self].sort((a,b)=>b[1]-a[1]).slice(0,topN).map(([k,v])=>({MiB:Math.round(v/MiB*10)/10,pct:Math.round(v/total*1000)/10,where:k}));
console.log(JSON.stringify({films,shows,interval,startOk:true,selected:start.data.films.map(f=>f.filmId),refreshRounds:line.notes.refreshRounds,r2:line.r2.n,d1:line.d1.n,manifestBytes:line.notes.manifestBytes,totalAllocatedMiB:Math.round(total/MiB),top:rows},null,1));
