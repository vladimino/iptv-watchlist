// AIR-748: live set and allocation of the `queue_refresh` stage of a labelled batch_start that finds the queue built for an older programme generation (the start rebuilds the queue), on a fixture of production count shape
// WITH stored predictions. The AIR-630 fixtures stored none, so the derived view index (every fingerprint and every prediction pointer, read and parsed by the rebuild) was empty there.
// Usage: node --expose-gc scripts/prediction-queue-refresh-probe.mjs --mode forced|natural|alloc [--films 13498] [--predicted 5970] [--fp-bytes 750] [--pointer-bytes 900] [--ratings 4533] [--ascii] [--top 20]
// Fixture: D1 prediction and auxiliary authority, `films` admitted catalog films, a PublishedEpg generation P1 (every catalog film with one showing, the first 400 on the watchlist) on which the queue is built, `predicted` films with a stored
// fingerprint and prediction (rows cloned from one real committed prediction, padded to the given sizes), then generation P2 published over P1 (same films): the measured start is the labelled start that finds the stale queue.
// `forced` runs gc() at every stage boundary line and every D1 statement / R2 get / R2 put (the retained set, MiB of heapUsed + external); `natural` does not; `alloc` is V8's sampling heap profiler (allocated volume per function).
// Local Node stand-in numbers, not a workerd bound: the sqlite stand-in and the in-memory R2 are part of every figure, and the ratings overlay of the production view index (RatingsD1) is not in this world.
import assert from 'node:assert/strict';
import inspector from 'node:inspector';
import vm from 'node:vm';
import * as RatingsD1 from '../src/ratings-d1.js';
import * as PublishedEpg from '../src/published-epg.js';
import {flowWorld,labelStarts,sql} from '../tests/prediction-d1-flow-lib.mjs';
const arg=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>=0?process.argv[i+1]:fallback;};
const mode=arg('mode','forced'),films=Number(arg('films',13498)),predicted=Number(arg('predicted',5970)),fpBytes=Number(arg('fp-bytes',750)),pointerBytes=Number(arg('pointer-bytes',900)),topN=Number(arg('top',20)),ratings=Number(arg('ratings',4533)),ascii=process.argv.includes('--ascii');
assert.ok(['forced','natural','alloc'].includes(mode),'--mode forced|natural|alloc');assert.ok(predicted<=films,'--predicted <= --films');
if(mode!=='alloc')assert.ok(typeof globalThis.gc==='function','run with --expose-gc');
const T=Date.now(),MiB=1048576,round=x=>Math.round(x*10)/10,HOT=24*36e5,COLD=48*36e5;
const P1='11111111-1111-4111-8111-111111111111',P2='22222222-2222-4222-8222-222222222222';
// The production catalog is Russian-localized (title and synopsis): V8 holds a string with any non-Latin-1 character as two bytes per character, so a payload that is ASCII in a fixture is half the size it is in the Worker. `--ascii` keeps the old ASCII form.
const rich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],...(ascii?{overview:'x'.repeat(600)}:{title:'Фильм номер '+n,original:'Original title '+n,overview:'Описание фильма. '.repeat(36).slice(0,600)})});
const w=await flowWorld({films,extra:rich,aux:'d1'});labelStarts(true);
sql(w.file,"UPDATE published_epg_authority SET mode='d1', cutover='open' WHERE id=1");
w.ctx.PublishedEpg=PublishedEpg;
const ids=sql(w.file,'SELECT film_id AS id FROM discovery_admission ORDER BY film_id').map(row=>row.id);
// The ratings domain (`ratings_view`: the owner's watched, rated and watchlist marks) is open in production, so the view index the rebuild reads is `PredictionD1.derivedIndex` laid over by `RatingsD1.overlayView`. The shared flow world serves the bare index.
if(ratings>0){
 sql(w.file,"UPDATE ratings_domain_authority SET mode='d1', cutover='held'");sql(w.file,"UPDATE ratings_domain_authority SET cutover='open'");
 const rows=ids.slice(0,ratings).map((id,i)=>"('"+id+"','fact_"+id+"',"+(i%8?1:'NULL')+","+(i%6?((i%10)+1)/2:'NULL')+","+(i%6?'NULL':1)+","+(i%6?1:0)+",'2026-12-01T10:00:00.000Z')");
 sql(w.file,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES "+rows.join(','));
 w.ctx.RatingsD1=RatingsD1;
 vm.runInContext('derivedViewIndex=async function(env,options){const base=await PredictionD1.derivedIndex(env,options?.moodFacet===undefined?canonicalMoodFacet:options.moodFacet);return RatingsD1.overlayView(env,base);}',w.ctx);
}
const programmeOf=runId=>({runId,updatedAt:new Date(T).toISOString(),films:ids.map((id,index)=>({id,title:id,shows:[{channelId:'c1',channel:'One',start:T+(index%2?COLD:0),end:T+(index%2?COLD:0)+HOT,title:id,programmeId:'prog_'+id}]}))});
const watchlist={films:ids.slice(0,400).map(id=>({id,title:id}))};
const publish=async(runId,expected)=>{const r=await PublishedEpg.publishGeneration(w.env,{programmeRunId:runId,phase:'published',expectedProgrammeRunId:expected,programme:programmeOf(runId),watchlist});assert.equal(r.replay,false);};
const quiet=console.log;console.log=(...a)=>{try{if(JSON.parse(a.join(' ')).event==='discovery_catalog_read')return;}catch{/* not JSON */}quiet(...a);};
await publish(P1,null);
// One real prediction through the real commit path, to get the stored row shape.
{const r=await w.api('queue/reconcile',{});assert.equal(r.status,200,'first reconcile '+r.status);}
const run=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:1});
assert.equal(run.status,200,'seed run '+JSON.stringify(run.data).slice(0,200));
const film=run.data.films[0];
const sub=await w.api('batch/submit',{runId:run.data.runId,epoch:run.data.lease.epoch,items:[{filmId:film.filmId,...(film.plan==='prediction_only'?{}:{fingerprint:w.fingerprint}),prediction:w.prediction}]});
assert.equal(sub.status,200,'seed submit '+JSON.stringify(sub.data).slice(0,200));
assert.equal((await w.api('complete',{runId:run.data.runId,reason:'external_termination',taskId:'task00'})).status,200);
const fpRow=sql(w.file,"SELECT * FROM prediction_fingerprint WHERE film_id='"+film.filmId+"'")[0],ptRow=sql(w.file,"SELECT * FROM prediction_pointer WHERE film_id='"+film.filmId+"'")[0];
assert.ok(fpRow&&ptRow,'the real commit stored a fingerprint and a pointer');
// Clone them to `predicted` films, padded to the production average sizes (features_json 4.48 MB / 5,970 and display_json 5.35 MB / 5,970 in production, 28 Nov-2 Dec 2026).
const pad=(obj,key,target)=>{const text=JSON.stringify(obj),extra=Math.max(0,target-text.length);const copy=JSON.parse(text);if(extra){const at=Array.isArray(copy[key])?0:null;if(at===null)copy[key]=String(copy[key]||'')+' '.padEnd(extra,'.');else copy[key][0]=String(copy[key][0])+' '.padEnd(extra,'.');}return JSON.stringify(copy);};
const features=JSON.parse(fpRow.features_json),display=JSON.parse(ptRow.display_json);
const esc=s=>"'"+String(s).replace(/'/g,"''")+"'";
const targets=ids.filter(id=>id!==film.filmId).slice(0,predicted-1);
const insert=[];
for(const id of targets){
 insert.push("INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES ("+[esc(id),esc(fpRow.fingerprint_hash),fpRow.schema_version,fpRow.prompt_version,esc(fpRow.generated_at),'NULL',esc(fpRow.r2_key+'~'+id),esc(fpRow.content_sha256),esc(pad(features,'strengths',fpBytes))].join(',')+")");
 insert.push("INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ("+[esc(id),ptRow.taste_profile_version,esc(ptRow.taste_profile_hash),esc(ptRow.fingerprint_hash),ptRow.fingerprint_schema_version,ptRow.prediction_prompt_version,ptRow.predicted_rating,esc(ptRow.r2_key+'~'+id),esc(ptRow.content_sha256),esc(ptRow.updated_at),esc(pad({...display,filmId:id},'mainRisk',pointerBytes))].join(',')+")");
}
if(insert.length)sql(w.file,"PRAGMA foreign_keys=OFF;\n"+insert.join(';\n'));
insert.length=0;targets.length=0;// the seeding statements are not part of what the Worker holds: release them before anything is measured
const stored=sql(w.file,'SELECT (SELECT COUNT(*) FROM prediction_pointer) AS pointers, (SELECT SUM(length(display_json)) FROM prediction_pointer) AS pointerBytes, (SELECT SUM(length(features_json)) FROM prediction_fingerprint) AS fpBytes')[0];
// The queue is built on P1 with those predictions, then P2 is published over it: the next start finds a queue of an older generation.
{const r=await w.api('queue/reconcile',{});assert.equal(r.status,200,'reconcile '+r.status);}
await publish(P2,P1);
// Measurement
const stack=[],samples=[];let sampling=false;
const tag=()=>stack.at(-1)||'(outside a stage)';
const sample=what=>{if(!sampling)return;if(mode==='forced')globalThis.gc();const m=process.memoryUsage();samples.push({stage:tag(),what,mib:(m.heapUsed+m.external)/MiB});};
const calls=new Map(),count=key=>{const k=tag()+' | '+key;calls.set(k,(calls.get(k)||0)+1);};
w.hooks.query=text=>{if(!sampling)return;const key=text.replace(/\s+/g,' ').replace(/'[^']*'/g,"'?'").slice(0,70);count(key);sample('d1 '+key);};
const get=w.env.BUCKET.get,put=w.env.BUCKET.put;
w.env.BUCKET.get=async(key,...rest)=>{if(sampling){const k=key.replace(/[0-9a-f-]{20,}/g,'*').replace(/films\/[^/]+\//,'films/<id>/');count('r2 get '+k);sample('r2get '+k);}return get(key,...rest);};
w.env.BUCKET.put=async(key,...rest)=>{if(sampling){const k=key.replace(/[0-9a-f-]{20,}/g,'*').replace(/films\/[^/]+\//,'films/<id>/');count('r2 put '+k);sample('r2put '+k);}return put(key,...rest);};
const capture=w.ctx.console,logLine=capture.log;
capture.log=(...a)=>{logLine(...a);if(!sampling)return;try{const e=JSON.parse(a.join(' '));if(e.event==='prediction_stage_boundary'){if(e.edge==='entry'){sample('entry '+e.stage);stack.push(e.stage);}else{sample('exit '+e.stage);const at=stack.lastIndexOf(e.stage);if(at>=0)stack.splice(at,1);}}}catch{/* not JSON */}};
let session=null,post=null;
if(mode==='alloc'){session=new inspector.Session();session.connect();post=(m,p)=>new Promise((ok,no)=>session.post(m,p,(e,v)=>e?no(e):ok(v)));await post('HeapProfiler.enable');await post('HeapProfiler.startSampling',{samplingInterval:4096,includeObjectsCollectedByMajorGC:true,includeObjectsCollectedByMinorGC:true});}
else globalThis.gc();
const base=process.memoryUsage();sampling=true;const t0=Date.now();
const start=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:5});
const ms=Date.now()-t0;sampling=false;
let profile=null;if(mode==='alloc')({profile}=await post('HeapProfiler.stopSampling'));
console.log=quiet;
assert.equal(start.status,200,'measured start '+JSON.stringify(start.data).slice(0,300));
const line=w.logs.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.step==='batch_start'&&l.notes).at(-1);
const out={mode,films,ratings,cyrillic:!ascii,predicted:Number(stored.pointers),storedPointerBytes:stored.pointerBytes,storedFingerprintBytes:stored.fpBytes,baseMiB:round((base.heapUsed+base.external)/MiB),
 runB:{status:start.status,ms,refreshRounds:line?.notes?.refreshRounds??null,r2:line?.r2?.n,d1:line?.d1?.n,stages:(line?.stages||[]).map(s=>s.stage+':'+s.ms+'ms')}};
if(mode!=='alloc'){
 const byStage=new Map();for(const s of samples){const e=byStage.get(s.stage)||{stage:s.stage,samples:0,max:0,first:s.mib};e.samples++;e.max=Math.max(e.max,s.mib);e.last=s.mib;byStage.set(s.stage,e);}
 out.unit='MiB (heapUsed + external)';out.stages=[...byStage.values()].map(e=>({stage:e.stage,samples:e.samples,first:round(e.first),last:round(e.last),max:round(e.max)}));
 out.refreshTop=samples.map((s,i)=>({...s,i})).filter(s=>s.stage==='queue_refresh').sort((a,b)=>b.mib-a.mib).slice(0,6).map(s=>({mib:round(s.mib),i:s.i,at:s.what.slice(0,90)}));
 out.refreshCalls=[...calls].filter(([k])=>k.startsWith('queue_refresh |')).map(([k,n])=>({call:k.slice(16),n})).slice(0,40);
}else{
 const self=new Map(),walk=node=>{const f=node.callFrame,key=(f.functionName||'(anonymous)')+' '+(f.url.replace(/^file:\/\/.*\/iptv-watchlist\//,'')||'(vm)')+':'+f.lineNumber;self.set(key,(self.get(key)||0)+node.selfSize);for(const c of node.children)walk(c);};
 walk(profile.head);const total=[...self.values()].reduce((a,b)=>a+b,0);
 out.totalAllocatedMiB=round(total/MiB);out.top=[...self].sort((a,b)=>b[1]-a[1]).slice(0,topN).map(([k,v])=>({MiB:round(v/MiB),where:k}));
}
console.log(JSON.stringify(out,null,1));
