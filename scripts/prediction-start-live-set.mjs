// AIR-630: paired live-set probe of one generation-switch batch_start, in a FRESH process per mode.
// Usage: node --expose-gc scripts/prediction-start-live-set.mjs --mode natural|forced [--films 13500] [--shows 6]
// Same fixture and start as scripts/prediction-queue-benchmark.mjs (13,500 films, D1 prediction + auxiliary authority, programme run replaced before the start, a labelled scheduled start with taskId).
// Every D1 statement and R2 get/put is a sampling point (identical in both modes). `forced` runs gc() at each point (the retained set); `natural` samples without it (what V8 had not yet collected).
// Units are MiB. A sample is tagged with the start stage it falls in by mapping its ordinal onto the stage telemetry's cumulative r2+d1 call counts; the mapping is checked against the totals and is approximate where the
// telemetry does not classify a call. Synchronous code between two sampling points is not sampled, so neither mode is a transient-peak or workerd measurement.
import assert from 'node:assert/strict';
import {flowWorld,labelStarts} from '../tests/prediction-d1-flow-lib.mjs';
const arg=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>=0?process.argv[i+1]:fallback;};
const mode=arg('mode','natural'),films=Number(arg('films',13500)),shows=Number(arg('shows',6));
assert.ok(['natural','forced'].includes(mode)&&typeof globalThis.gc==='function','run with --expose-gc and --mode natural|forced');
const T=Date.now();
const rich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),
 shows:Array.from({length:shows},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'Film title '+n,programmeId:'prog'+n+'_'+i}))});
const w=await flowWorld({films,extra:rich,aux:'d1'});
labelStarts(true);
const reconcile=await w.api('queue/reconcile',{});assert.equal(reconcile.status,200,'reconcile');
w.records.set('programme.json',{runId:'p2',films:[]});
const MiB=1048576,samples=[];
const sample=tag=>{if(mode==='forced')globalThis.gc();const m=process.memoryUsage();samples.push({tag,heap:m.heapUsed/MiB,external:m.external/MiB});};
w.hooks.query=text=>sample('d1:'+text.replace(/\s+/g,' ').slice(0,48));
const get=w.env.BUCKET.get,put=w.env.BUCKET.put;
w.env.BUCKET.get=async(key,...rest)=>{sample('r2get:'+key.replace(/[0-9a-f-]{20,}/g,'*'));return get(key,...rest);};
w.env.BUCKET.put=async(key,...rest)=>{sample('r2put:'+key.replace(/[0-9a-f-]{20,}/g,'*'));return put(key,...rest);};
const log=console.log;console.log=(...a)=>{try{if(JSON.parse(a.join(' ')).event==='discovery_catalog_read')return;}catch{/* not JSON */}log(...a);};
globalThis.gc();const base=process.memoryUsage(),baseMiB={heap:base.heapUsed/MiB,external:base.external/MiB};
const started=Date.now();
const start=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5});
const ms=Date.now()-started;console.log=log;
const line=w.logs.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.step==='batch_start').at(-1);
assert.equal(start.status,200,'start status');assert.equal(start.data.films?.length,5,'five films selected');
assert.ok(start.data.runId&&start.data.lease?.epoch!==undefined,'a run with a lease epoch');
assert.equal(line.notes.refreshRounds,1,'an actual refresh round (generation switch)');
const names=line.stages.map(s=>s.stage);assert.ok(names.includes('queue_refresh')&&names.includes('persist')&&names.includes('manifest_ready'),'the stages ran to manifest_ready: '+names.join());
let at=0;const bounds=line.stages.map(s=>{at+=s.r2+s.d1;return [s.stage,at];});
const stageOf=i=>(bounds.find(([,end])=>i<end)||[names.at(-1)])[0];
const total=bounds.at(-1)[1];
const rows=samples.map((s,i)=>({...s,i,stage:stageOf(i),sum:s.heap+s.external}));
const perStage={};for(const r of rows){const p=perStage[r.stage]||(perStage[r.stage]={n:0,heapMax:0,externalMax:0,sumMax:0});p.n++;p.heapMax=Math.max(p.heapMax,r.heap);p.externalMax=Math.max(p.externalMax,r.external);p.sumMax=Math.max(p.sumMax,r.sum);}
const round=x=>Math.round(x*10)/10;
for(const p of Object.values(perStage))for(const k of ['heapMax','externalMax','sumMax'])p[k]=round(p[k]);
const top=[...rows].sort((a,b)=>b.sum-a.sum).slice(0,5).map(r=>({sum:round(r.sum),heap:round(r.heap),external:round(r.external),stage:r.stage,point:r.tag}));
console.log(JSON.stringify({mode,films,shows,unit:'MiB',baseMiB:{heap:round(baseMiB.heap),external:round(baseMiB.external)},samples:samples.length,telemetryCalls:total,
 start:{status:start.status,films:start.data.films.length,answerBytes:line.notes.answerBytes,manifestBytes:line.notes.manifestBytes,refreshRounds:line.notes.refreshRounds,preflights:line.notes.preflights,r2:line.r2.n,d1:line.d1.n,ms},
 stages:line.stages.map(s=>({stage:s.stage,ms:s.ms,r2:s.r2,d1:s.d1})),perStage,top}));
