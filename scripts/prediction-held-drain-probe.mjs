// AIR-748: paired offline probe of a labelled batch_start that finds a NON-EMPTY held stage (the `stage_drain` stage), against the same start with an EMPTY stage.
// Usage: node --expose-gc scripts/prediction-held-drain-probe.mjs --mode forced|natural|alloc [--held 7] [--films 900] [--programme-films 7100] [--shows 6] [--top 20] [--published]
// Fixture: the AIR-630 fixture (D1 prediction + auxiliary authority, `films` admitted catalog films with `shows` showings each) plus a published programme document of `programme-films`
// films (the AIR-630 harness left `programme.json` empty, so every programme reader was free there). Run A (a labelled start of 7 films) holds `--held` of its manifest items through
// `batch/hold` and is completed; run B is the next labelled start, the one measured. `--published` serves the programme from the D1 published generation (`PublishedEpg`), the production path; without it the programme is an R2 object (a stand-in with no publication fence). `--held 0` is the control: the same history, an empty stage.
// `forced`/`natural`: heapUsed + external (MiB) at every stage boundary line and every D1 statement / R2 get / R2 put of run B, tagged with the innermost stage open at that point
// (`forced` runs gc() first, so it is the retained set; `natural` is what V8 had not yet collected). `alloc`: V8's sampling heap profiler over run B, allocated volume per function.
// Local Node stand-in numbers: not a workerd bound. The sqlite stand-in and the in-memory R2 are part of every figure.
import assert from 'node:assert/strict';
import inspector from 'node:inspector';
import * as PublishedEpg from '../src/published-epg.js';
import {flowWorld,labelStarts,auxStage,sql} from '../tests/prediction-d1-flow-lib.mjs';
const arg=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>=0?process.argv[i+1]:fallback;};
const published=process.argv.includes('--published');
const mode=arg('mode','forced'),held=Number(arg('held',7)),films=Number(arg('films',900)),programmeFilms=Number(arg('programme-films',7100)),shows=Number(arg('shows',6)),topN=Number(arg('top',20));
assert.ok(['forced','natural','alloc'].includes(mode),'--mode forced|natural|alloc');assert.ok(held>=0&&held<=7,'--held 0..7');
if(mode!=='alloc')assert.ok(typeof globalThis.gc==='function','run with --expose-gc');
const T=Date.now(),MiB=1048576,round=x=>Math.round(x*10)/10;
const rich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),
 shows:Array.from({length:shows},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'Film title '+n,programmeId:'prog'+n+'_'+i}))});
const w=await flowWorld({films,extra:rich,aux:'d1'});labelStarts(true);
// The published programme: the first `programmeFilms` catalog films with their showings (what `loadJSON('programme.json')` returns to the Worker).
// Programme ids (`wl_N`) are distinct from the catalog ids (`tmdb_N`), as the watchlist films of production are: an id in both would be queued twice.
const programme={runId:'p1',films:Array.from({length:programmeFilms},(_,i)=>({id:'wl_'+(i+1),title:'wl_'+(i+1),year:2020,...rich(i+1)}))};
if(published){
 // The programme is the D1 published generation (`PublishedEpg`, as production serves it): every programme read is a D1 read through `readDocumentAt`, and a read records the publication fence it was made at.
 sql(w.file,"UPDATE published_epg_authority SET mode='d1', cutover='open' WHERE id=1");
 w.ctx.PublishedEpg=PublishedEpg;
 const P='11111111-1111-4111-8111-111111111111';programme.runId=P;
 const out=await PublishedEpg.publishGeneration(w.env,{programmeRunId:P,phase:'published',expectedProgrammeRunId:null,programme,watchlist:{films:programme.films.slice(0,400).map(f=>({id:f.id,title:f.title}))}});
 if(out.replay!==false)throw new Error('publish '+JSON.stringify(out));
}else{
 // The R2 stand-in: `programme.json` is an R2 object and the published-generation pointer an R2 record. It carries no publication fence, so a stage that wants the current programme reads it again.
 w.records.set('programme.json',programme);
 w.records.set('epg/published-generation.json',{phase:'published',programmeRunId:'p1'});
}
{const r=await w.api('queue/reconcile',{});assert.equal(r.status,200,'reconcile '+r.status);}
const quiet=console.log;console.log=(...a)=>{try{if(JSON.parse(a.join(' ')).event==='discovery_catalog_read')return;}catch{/* not JSON */}quiet(...a);};
const body={scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:7};
// Run A: start, hold `held` of its items, complete (an interrupted run whose results were prepared but not committed).
const first=await w.api('batch/start',body);assert.equal(first.status,200,'run A '+JSON.stringify(first.data).slice(0,200));
const items=first.data.films.slice(0,held).map(f=>({filmId:f.filmId,...(f.plan==='prediction_only'?{}:{fingerprint:w.fingerprint}),prediction:w.prediction}));
if(held){const hold=await w.api('batch/hold',{runId:first.data.runId,epoch:first.data.lease.epoch,items});assert.equal(hold.status,200,'hold '+JSON.stringify(hold.data).slice(0,200));}
assert.equal((await w.api('complete',{runId:first.data.runId,reason:'external_termination',taskId:'task00'})).status,200,'complete A');
assert.equal((await auxStage(w)).length,held,'the stage holds '+held+' rows before run B');
const stageBytes=held?(await auxStage(w)).reduce((n,r)=>n+JSON.stringify(r).length,0):0;
// Run B, measured.
const stack=[],samples=[],calls={d1:new Map(),r2:new Map()};let sampling=false;
const tag=()=>stack.at(-1)||'(outside a stage)';
const sample=what=>{if(!sampling)return;if(mode==='forced')globalThis.gc();const m=process.memoryUsage();samples.push({stage:tag(),what,mib:(m.heapUsed+m.external)/MiB});};
const count=(map,key)=>{const k=tag()+' | '+key;map.set(k,(map.get(k)||0)+1);};
w.hooks.query=text=>{if(!sampling)return;const key=text.replace(/\s+/g,' ').replace(/'[^']*'/g,"'?'").slice(0,70);count(calls.d1,key);sample('d1 '+key);};
const get=w.env.BUCKET.get,put=w.env.BUCKET.put;
w.env.BUCKET.get=async(key,...rest)=>{if(sampling){const k=key.replace(/[0-9a-f-]{20,}/g,'*').replace(/films\/[^/]+\//,'films/<id>/');count(calls.r2,'get '+k);sample('r2get '+k);}return get(key,...rest);};
w.env.BUCKET.put=async(key,...rest)=>{if(sampling){const k=key.replace(/[0-9a-f-]{20,}/g,'*').replace(/films\/[^/]+\//,'films/<id>/');count(calls.r2,'put '+k);sample('r2put '+k);}return put(key,...rest);};
const capture=w.ctx.console,logLine=capture.log;
capture.log=(...a)=>{logLine(...a);if(!sampling)return;try{const e=JSON.parse(a.join(' '));if(e.event==='prediction_stage_boundary'){if(e.edge==='entry'){sample('entry '+e.stage);stack.push(e.stage);}else{sample('exit '+e.stage);const at=stack.lastIndexOf(e.stage);if(at>=0)stack.splice(at,1);}}}catch{/* not JSON */}};
let session=null,post=null;
if(mode==='alloc'){session=new inspector.Session();session.connect();post=(m,p)=>new Promise((ok,no)=>session.post(m,p,(e,v)=>e?no(e):ok(v)));await post('HeapProfiler.enable');await post('HeapProfiler.startSampling',{samplingInterval:4096,includeObjectsCollectedByMajorGC:true,includeObjectsCollectedByMinorGC:true});}
else globalThis.gc();
const base=process.memoryUsage(),baseMiB=(base.heapUsed+base.external)/MiB;
sampling=true;const t0=Date.now();
const second=await w.api('batch/start',body);
const ms=Date.now()-t0;sampling=false;
let profile=null;if(mode==='alloc')({profile}=await post('HeapProfiler.stopSampling'));
console.log=quiet;
assert.equal(second.status,200,'run B '+JSON.stringify(second.data).slice(0,300));
const line=w.logs.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.step==='batch_start'&&l.notes).at(-1);
const out={mode,held,films,programmeFilms,shows,stageBytesBefore:stageBytes,baseMiB:round(baseMiB),runB:{status:second.status,runId:second.data.runId,selected:second.data.films?.map(f=>f.filmId)||second.data.parts?.length,ms,
 drainedCommitted:line?.notes?.drainedCommitted??null,drainedDropped:line?.notes?.drainedDropped??null,refreshRounds:line?.notes?.refreshRounds??null,r2:line?.r2?.n,d1:line?.d1?.n,stageRowsAfter:(await auxStage(w)).length}};
if(mode!=='alloc'){
 const byStage=new Map();for(const s of samples){const e=byStage.get(s.stage)||{stage:s.stage,samples:0,maxMiB:0,firstMiB:s.mib};e.samples++;e.maxMiB=Math.max(e.maxMiB,s.mib);e.lastMiB=s.mib;byStage.set(s.stage,e);}
 out.unit='MiB (heapUsed + external)';out.samples=samples.length;
 out.stages=[...byStage.values()].map(e=>({stage:e.stage,samples:e.samples,first:round(e.firstMiB),last:round(e.lastMiB),max:round(e.maxMiB)}));
 out.boundaries=samples.filter(s=>/^(entry|exit) /.test(s.what)).map(s=>({at:s.what,mib:round(s.mib)}));
 const drain=([...calls.d1,...calls.r2]).filter(([k])=>k.startsWith('stage_drain |')).map(([k,n])=>({call:k.slice(14),n}));
 out.programmeSource=published?'D1 published generation (PublishedEpg)':'R2 stand-in';out.stageDrainCalls=drain;
 out.drainTop=samples.map((s,i)=>({...s,i})).filter(s=>s.stage==='stage_drain').sort((a,b)=>b.mib-a.mib).slice(0,8).map(s=>({mib:round(s.mib),i:s.i,at:s.what.slice(0,90)}));
 out.drainSeries=samples.filter(s=>s.stage==='stage_drain').filter((s,i)=>i%25===0).map(s=>round(s.mib));
}else{
 const self=new Map(),walk=node=>{const f=node.callFrame,key=(f.functionName||'(anonymous)')+' '+(f.url.replace(/^file:\/\/.*\/iptv-watchlist\//,'')||'(vm)')+':'+f.lineNumber;self.set(key,(self.get(key)||0)+node.selfSize);for(const c of node.children)walk(c);};
 walk(profile.head);const total=[...self.values()].reduce((a,b)=>a+b,0);
 out.totalAllocatedMiB=round(total/MiB);out.top=[...self].sort((a,b)=>b[1]-a[1]).slice(0,topN).map(([k,v])=>({MiB:round(v/MiB),where:k}));
}
console.log(JSON.stringify(out,null,1));
