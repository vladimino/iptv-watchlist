// AIR-630: paired live-set probe of one generation-switch batch_start, in a FRESH process per mode.
// Usage: node --expose-gc scripts/prediction-start-live-set.mjs --mode natural|forced [--films 13500] [--shows 6] [--answer full|envelope] [--scenario generation|current]
// Same fixture and start as scripts/prediction-queue-benchmark.mjs (13,500 films, D1 prediction + auxiliary authority, programme run replaced before the start, a labelled scheduled start with taskId).
// Every D1 statement and R2 get/put is a sampling point (identical in both modes). `forced` runs gc() at each point (the retained set); `natural` samples without it (what V8 had not yet collected).
// Units are MiB. Samples carry no stage label: a D1 batch fires the hook once per statement while the stage telemetry counts the batch as one call, so the two cannot be matched. Stage timing and call counts come from the telemetry alone.
// `--answer full` is the labelled (taskId) full-manifest start; `--answer envelope` is the production compact start. Sampling covers the START ONLY (the MCP part readback of `envelope` runs after sampling stops and is excluded). Synchronous code between two sampling points is not sampled, so neither mode is a transient-peak or workerd measurement.
import assert from 'node:assert/strict';
import {flowWorld,labelStarts} from '../tests/prediction-d1-flow-lib.mjs';
import {startBody,checkStart} from './prediction-start-probe-lib.mjs';
const arg=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>=0?process.argv[i+1]:fallback;};
const scenario=arg('scenario','generation'),answer=arg('answer','full'),mode=arg('mode','natural'),films=Number(arg('films',13500)),shows=Number(arg('shows',6));
assert.ok(typeof globalThis.gc==='function','run with --expose-gc');
assert.ok(['natural','forced'].includes(mode),'--mode natural|forced');assert.ok(['full','envelope'].includes(answer),'--answer full|envelope');assert.ok(['generation','current'].includes(scenario),'--scenario generation|current');
const T=Date.now();
const rich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),
 shows:Array.from({length:shows},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'Film title '+n,programmeId:'prog'+n+'_'+i}))});
const w=await flowWorld({films,extra:rich,aux:'d1'});
labelStarts(true);
const reconcile=await w.api('queue/reconcile',{});assert.equal(reconcile.status,200,'reconcile');
if(scenario==='generation')w.records.set('programme.json',{runId:'p2',films:[]});
const MiB=1048576,samples=[];
let sampling=true;
const sample=tag=>{if(!sampling)return;if(mode==='forced')globalThis.gc();const m=process.memoryUsage();samples.push({tag,heap:m.heapUsed/MiB,external:m.external/MiB});};
w.hooks.query=text=>sample('d1:'+text.replace(/\s+/g,' ').slice(0,48));
const get=w.env.BUCKET.get,put=w.env.BUCKET.put;
w.env.BUCKET.get=async(key,...rest)=>{sample('r2get:'+key.replace(/[0-9a-f-]{20,}/g,'*'));return get(key,...rest);};
w.env.BUCKET.put=async(key,...rest)=>{sample('r2put:'+key.replace(/[0-9a-f-]{20,}/g,'*'));return put(key,...rest);};
const log=console.log;console.log=(...a)=>{try{if(JSON.parse(a.join(' ')).event==='discovery_catalog_read')return;}catch{/* not JSON */}log(...a);};
globalThis.gc();const base=process.memoryUsage(),baseMiB={heap:base.heapUsed/MiB,external:base.external/MiB};
const started=Date.now();
const start=await w.api('batch/start',startBody(answer));
const ms=Date.now()-started;console.log=log;
sampling=false;
const check=await checkStart(w,start,answer,scenario==='generation'?1:0);
const rows=samples.map((s,i)=>({...s,i,sum:s.heap+s.external}));
const round=x=>Math.round(x*10)/10;
const top=[...rows].sort((a,b)=>b.sum-a.sum).slice(0,5).map(r=>({sum:round(r.sum),heap:round(r.heap),external:round(r.external),ordinal:r.i,point:r.tag}));
console.log(JSON.stringify({mode,scenario,films,shows,unit:'MiB',baseMiB:{heap:round(baseMiB.heap),external:round(baseMiB.external)},samples:samples.length,
 start:{status:start.status,answer,selected:check.selected,answerBytes:check.answerBytes,manifestBytes:check.manifestBytes,refreshRounds:check.refreshRounds,r2:check.r2,d1:check.d1,ms},
 stages:check.stages,top}));
