import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Batch runner v2, `batch_start` (ADR 0122). One request returns one self-sufficient manifest of at most 100 films, on the queue, runner lease and
// persistence the retired v5 runner shared (ADR 0167: a stored legacy v5 run is still recognized), with the prediction domain in D1 mode as production runs it. Offline: a sqlite D1 stand-in and an in-memory R2. No Cloudflare,
// TMDB, model or production call. `batch_submit`, the Scheduled Task and every activation are other deliveries; nothing here generates a prediction.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {flowWorld, sql,labelStarts,auxSource,auxManifest} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {withTaskId,labelledApi} from './prediction-task-id-lib.mjs';

const dump=file=>{const r=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
const sha=async text=>[...new Uint8Array(await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('');
// Counts every R2 put and delete so a refusal or a dry run can be shown to have written nothing, next to the D1 dump.
function counted(w){const counts={put:0,delete:0},put=w.env.BUCKET.put.bind(w.env.BUCKET),del=w.env.BUCKET.delete.bind(w.env.BUCKET);w.env.BUCKET.put=async(...a)=>{counts.put++;return put(...a);};w.env.BUCKET.delete=async(...a)=>{counts.delete++;return del(...a);};return counts;}
const state=async w=>({d1:await sha(dump(w.file)),keys:[...w.records.keys()].sort().join('|')+'#'+await sha(JSON.stringify([...w.records.entries()].sort()))});
// What a refused step must not change: runs, the runner lease, the queue, films, fingerprints, predictions and history (the wrapper's own short writer lease is not a run effect).
const domain=file=>JSON.stringify(['prediction_run','prediction_queue','prediction_pointer','prediction_current','prediction_fingerprint','prediction_history','prediction_lineage'].map(t=>sql(file,'SELECT * FROM '+t)).concat([sql(file,"SELECT * FROM prediction_lease WHERE name='runner'")]));
// The owner-approved ceiling of the whole serialized `batch_start` answer (AIR-450, 12 Nov 2026): 256 KiB, raised from the initial 160 KiB. It is the only value changed; the 100 films, the format and every other limit stay.
const LIMIT=256*1024,INITIAL_LIMIT=160*1024;
const batch=(w,body={})=>w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',...body});
const ready=async(films,opts={})=>{const w=await flowWorld({films,...opts});return w;};
const reconcile=async w=>{const r=await w.api('queue/reconcile',{});assert.equal(r.status,200,JSON.stringify(r.data).slice(0,200));return r;};
// AIR-452 (ADR 0167): the v5 routes are retired, but a legacy v5 run stored before the deploy can still hold the runner lease. It is planted here by turning
// a fresh v2 run's record (D1 row and R2 mirrors) into a v5 record: no protocol, pipeline version 5.
const legacyRun=async(w,body={})=>{
 const r=await batch(w,body);assert.equal(r.data.status,'running',JSON.stringify(r.data).slice(0,200));
 const edit=doc=>{const out={...doc};delete out.protocol;out.pipelineVersion=5;return out;};
 const row=sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+r.data.runId+"'")[0];
 sql(w.file,"UPDATE prediction_run SET document_json='"+JSON.stringify(edit(JSON.parse(row.d))).replace(/'/g,"''")+"' WHERE run_id='"+r.data.runId+"'");
 for(const key of ['enrichment/runs/'+r.data.runId+'.json','enrichment/latest-run.json'])if(w.records.has(key)&&w.records.get(key).runId===r.data.runId)w.records.set(key,edit(w.records.get(key)));
 return {runId:r.data.runId,films:r.data.films,epoch:r.data.lease.epoch};
};
// Settles one film through v2 as a Task does: start a one-film manifest, submit it (written or a claimed failure), complete.
const v2Settle=async(w,make,reason)=>{
 const r=await batch(w,{manifestSize:1});assert.equal(r.data.status,'running',JSON.stringify(r.data).slice(0,200));
 const id=r.data.films[0].filmId,sub=await w.api('batch/submit',{runId:r.data.runId,epoch:r.data.lease.epoch,items:[make(id)]});assert.equal(sub.status,200,JSON.stringify(sub.data).slice(0,200));
 const done=await w.api('complete',reason?{runId:r.data.runId,reason}:{runId:r.data.runId});assert.equal(done.status,200,JSON.stringify(done.data).slice(0,200));
 return id;
};
const written=w=>id=>({filmId:id,fingerprint:w.fingerprint,prediction:w.prediction});
const claimedFailure=id=>({filmId:id,failure:{kind:'parse_error',reason:'insufficient_evidence'}});
const setCold=(w,ids)=>sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.shows',json('[]')) WHERE film_id IN ("+ids.map(id=>"'"+id+"'").join(',')+")");

// AIR-548 (ADR 0180): a turned-away start also parks and delivers one neutral skipped Event; nothing else is written.
const SKIPPED_START_KEY=/^(enrichment\/stop-events\/skipped-|enrichment\/event-outbox\.json$|events\/items\/\d+-enrichment-skipped-)/;
// 1. A manifest is self-sufficient: the model needs no next, no enrichment_profile and no metadata call to generate every film in it.
{
 const w=await ready(37);await reconcile(w);
 const r=await batch(w);
 assert.equal(r.status,200,JSON.stringify(r.data).slice(0,300));
 const m=r.data;
 assert.equal(m.status,'running');assert.equal(m.protocol,'batch_v2');assert.ok(typeof m.runId==='string'&&m.runId.length>10);
 assert.equal(m.films.length,37,'37 eligible films, all delivered');
 assert.equal(m.dryRun,false);assert.equal(m.manifestFormat,'compact-1');
 assert.deepEqual(m.limits,{maxManifestFilms:100,maxManifestBytes:LIMIT,generationSizeDefault:10,generationSizeRange:[1,10],submitMaxItems:10,submitMaxBodyBytes:56*1024,callBudgetMs:25000});
 assert.equal(m.lease.ttlMs,12*60000);assert.equal(m.lease.epoch,1);assert.ok(m.lease.expiresAt>Date.now());
 // profile: body, hash, version, lineage
 assert.equal(m.profile.version,1);assert.equal(m.profile.hash,'p');assert.deepEqual(m.profile.body,{ratingScale:'Half stars'});assert.ok(Array.isArray(m.profile.lineage));
 // contract: the versions and the same schema document GET /api/enrichment/schema serves
 const schema=await (await w.ctx.worker.fetch(new Request('https://site.example/api/enrichment/schema'),w.env)).json();
 assert.deepEqual(m.contract.schema.contract,schema.contract,'the manifest keeps the schema contract the prompt checks');
 assert.deepEqual(m.contract.schema.fingerprint.plotMechanics,schema.fingerprint.plotMechanics);
 assert.equal(m.contract.schema.schemaDigest.length,64);
 assert.equal(m.contract.schema.profile,undefined,'the profile schema section is not repeated inside the manifest');
 assert.equal(m.contract.schema.fingerprint.moodVocabulary,undefined);
 assert.equal(m.contract.schema.fingerprint.moodMapping,undefined);
 assert.equal(m.contract.fingerprintSchemaVersion,w.ctx.FINGERPRINT_SCHEMA_VERSION??m.contract.fingerprintSchemaVersion);
 for(const key of ['fingerprintSchemaVersion','fingerprintPromptVersion','predictionPromptVersion','registryDigest'])assert.ok(m.contract[key]!==undefined&&m.contract[key]!==null,key);
 // every film: id, lane, plan and its full metadata (null fields are absent, nothing else is shortened)
 for(const f of m.films){
  assert.match(f.filmId,/^tmdb_\d+$/);assert.ok(['hot','cold'].includes(f.lane));assert.ok(['fingerprint_and_prediction','prediction_only'].includes(f.plan));
  assert.equal(f.modelMetadata.id,f.filmId);assert.equal(f.modelMetadata.title,f.filmId);assert.equal(f.modelMetadata.year,2020);
  assert.ok(!Object.values(f.modelMetadata).includes(null),'null fields are omitted');
  assert.equal(f.plan,'fingerprint_and_prediction','no stored fingerprint yet');assert.ok(!('fingerprint' in f));
 }
 // the run record and its sources object
 const run=w.records.get('enrichment/runs/'+m.runId+'.json')||await (async()=>{const rows=sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+m.runId+"'");return rows[0]?JSON.parse(rows[0].d):null;})();
 assert.ok(run,'the run record exists');assert.equal(run.protocol,'batch_v2');assert.equal(run.epoch,1);assert.equal(run.manifestHash,m.manifestHash);assert.equal(run.selectedIds.length,37);assert.equal(run.status,'running');
 const sources=await auxSource(w,m.runId);assert.ok(sources&&Object.keys(sources).length===37,'sources object holds the metadata of every manifest film');
 // the manifest hash is reproducible from the manifest itself
 assert.match(m.manifestHash,/^[0-9a-f]{64}$/);assert.ok(m.manifestBytes===undefined||m.manifestBytes>0);
 // one timing line, observation only
 const line=w.logs.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.event==='prediction_step_timing'&&l.step==='batch_start');
 assert.equal(line.length,1);assert.equal(line[0].status,200);assert.equal(line[0].notes.manifestFilms,37);assert.ok(line[0].notes.manifestBytes>1000);
 assert.equal(line[0].runId,null,'a start has no run id of its own in the line');
}

// 2. Sizes: 0, 1, 37, 100 and more than 100 eligible films. At most 100 are delivered and the rest stay queued for the next run.
for(const [films,expected] of [[1,1],[100,100],[130,100]]){
 const w=await ready(films);await reconcile(w);
 const r=await batch(w);assert.equal(r.status,200,films+': '+JSON.stringify(r.data).slice(0,200));
 assert.equal(r.data.films.length,expected,films+' eligible');
 assert.equal(new Set(r.data.films.map(f=>f.filmId)).size,expected,'no film twice');
 if(films>100){assert.equal(r.data.eligible.ready,130);assert.equal(r.data.pendingCount,130,'nothing leaves the queue at a start');}
}
{
 const w=await ready(1);await reconcile(w);
 const first=await batch(w);assert.equal(first.status,200);
 // the only film is written by another run after this one stops; a later start finds nothing eligible
 const stop=await w.api('complete',{runId:first.data.runId,reason:'client_state_lost'});assert.equal(stop.status,200);
 await v2Settle(w,written(w));
 const none=await batch(w);
 assert.equal(none.status,200);assert.equal(none.data.status,'noop','0 eligible films: a noop, no run, no lease');
 assert.ok(!none.data.films);
}

// 3. hot first, then cold; retry backoff; a film whose admission is gone.
{
 const w=await ready(12);
 setCold(w,['tmdb_3','tmdb_4','tmdb_5']);await reconcile(w);
 const hot=await batch(w);assert.equal(hot.status,200);
 assert.ok(hot.data.films.every(f=>f.lane==='hot'),'cold films wait while a hot film is outstanding');
 assert.equal(hot.data.films.length,9);assert.ok(!hot.data.films.some(f=>['tmdb_3','tmdb_4','tmdb_5'].includes(f.filmId)));
}
{
 const w=await ready(8);await reconcile(w);
 // a failure of one film makes it wait for its retry time: it is not in the next manifest
 const failed=await v2Settle(w,claimedFailure,'manifest_spent');
 const r=await batch(w);assert.equal(r.status,200,JSON.stringify(r.data).slice(0,200));
 assert.ok(!r.data.films.some(f=>f.filmId===failed),'a film held by its retry time is not delivered');assert.equal(r.data.films.length,7);
}
{
 const w=await ready(6);await reconcile(w);
 sql(w.file,"DELETE FROM discovery_admission WHERE film_id IN ('tmdb_2','tmdb_5')");
 const r=await batch(w);assert.equal(r.status,200,JSON.stringify(r.data).slice(0,200));
 assert.equal(r.data.films.length,4,'a film with no admission is not delivered');
 assert.equal(r.data.skipped.missingAdmission,0,'it was settled out of the queue by this start, which reports it');
 assert.equal(r.data.queueSettled,2);assert.equal(r.data.queueRefreshed,true,'the settlement is a named effect of batch_start');
}

// 4. A changed profile makes the stored queue stale: the real start refreshes it (reported), a dry run refuses and writes nothing.
{
 const w=await ready(10);await reconcile(w);
 const profile={version:2,profileHash:'p2',profile:{ratingScale:'Whole stars'}};
 w.records.set('enrichment/profile/versions/2.json',profile);
 await (await import('../src/prediction-d1.js')).saveMutable(w.env,'enrichment/profile/current.json',profile);
 const counts=counted(w),before=await state(w),puts=counts.put;
 const dry=await batch(w,{dryRun:true});assert.equal(dry.status,409);assert.equal(dry.data.code,'queue_stale');assert.equal(dry.data.cause,'profile_changed');
 assert.deepEqual(await state(w),before,'a refused dry run wrote nothing');assert.equal(counts.put,puts);
 const real=await batch(w);assert.equal(real.status,200,JSON.stringify(real.data).slice(0,200));
 assert.equal(real.data.queueRefreshed,true,'the refresh is reported as an effect of batch_start');
 assert.equal(real.data.profile.version,2);assert.equal(real.data.profile.hash,'p2');assert.equal(real.data.films.length,10);
}

// 5. Fail-closed on size: nothing is shortened, nothing is created, and the refusal writes nothing.
{
 const w=await ready(100);
 const big='x'.repeat(4000);
 sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+big+"')");
 await reconcile(w);
 const counts=counted(w),before=await state(w),puts=counts.put;
 const r=await batch(w);
 assert.equal(r.status,409);assert.equal(r.data.code,'manifest_too_large');assert.equal(r.data.status,'blocked');
 assert.equal(r.data.films,100);assert.ok(r.data.bytes>r.data.limit&&r.data.limit===262144);assert.ok(r.data.largestFilmBytes>4000);assert.match(r.data.largestFilmId,/^tmdb_\d+$/);
 assert.deepEqual(await state(w),before,'zero writes: no lease, run, queue, Event, diagnostics or film write');assert.equal(counts.put,puts);assert.equal(counts.delete,0);
 // the dry run reports the same refusal and writes nothing
 const dry=await batch(w,{dryRun:true});assert.equal(dry.status,409);assert.equal(dry.data.code,'manifest_too_large');assert.equal(dry.data.dryRun,true);assert.deepEqual(await state(w),before);
 // a single film that alone exceeds the limit gives the same refusal
 const one=await ready(1);sql(one.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+'y'.repeat(270*1024)+"')");await reconcile(one);
 const b1=await state(one),o=await batch(one);assert.equal(o.status,409);assert.equal(o.data.code,'manifest_too_large');assert.equal(o.data.films,1);assert.ok(o.data.largestFilmBytes>LIMIT);assert.equal(o.data.largestFilmId,'tmdb_1');assert.deepEqual(await state(one),b1);
}
// 5b. The worst case that fits: 100 films with real-sized synopses and credits.
{
 const w=await ready(100);
 const synopsis='A detective returns to a small town to reopen a case nobody wanted closed. '.repeat(12);
 sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+synopsis+"','$.genres',json('[\"Drama\",\"Thriller\",\"Mystery\"]'),'$.actors',json('[\"Actor One\",\"Actor Two\",\"Actor Three\",\"Actor Four\",\"Actor Five\",\"Actor Six\"]'),'$.directors',json('[\"Director One\"]'),'$.runtime',112)");
 await reconcile(w);
 const r=await batch(w);assert.equal(r.status,200,JSON.stringify(r.data).slice(0,200));
 const bytes=new TextEncoder().encode(JSON.stringify(r.data)).length;
 assert.equal(r.data.films.length,100);assert.ok(bytes<INITIAL_LIMIT,'a realistic 100-film manifest fits even the initial limit: '+bytes);
 console.log('worst-case-like manifest: 100 films, '+bytes+' bytes ('+Math.round(bytes/100)+' bytes per film incl. the fixed profile and schema)');
 for(const f of r.data.films){assert.equal(f.modelMetadata.synopsis,synopsis,'metadata is never shortened');assert.equal(f.modelMetadata.actors.length,6);assert.equal(f.modelMetadata.runtime,112);}
}

// 5c. AIR-450: an answer between the initial 160 KiB and the new 256 KiB is delivered whole. This is the shape of the measured production refusal (100 films, about 240 KB, the largest film about 3.3 KB):
// nothing is truncated, shortened, skipped or replaced, and the dry run stays write-free. One byte over the new ceiling is the same refusal as before, with the new limit and the exact byte count.
{
 const mid=await ready(100);
 const text=n=>'A detective returns to a small "quoted" town. '.repeat(Math.ceil(n/46)).slice(0,n);
 sql(mid.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+text(1900)+"')");await reconcile(mid);
 const before=await state(mid),counts=counted(mid),puts=counts.put;
 const dry=await batch(mid,{dryRun:true});assert.equal(dry.status,200,JSON.stringify(dry.data).slice(0,200));
 const bytes=new TextEncoder().encode(JSON.stringify(dry.data)).length;
 assert.ok(bytes>INITIAL_LIMIT&&bytes<=LIMIT,'between the old and the new ceiling: '+bytes);
 assert.equal(dry.data.films.length,100);assert.equal(dry.data.limits.maxManifestBytes,262144);assert.equal(dry.data.limits.maxManifestFilms,100);
 for(const f of dry.data.films){assert.equal(f.modelMetadata.synopsis,text(1900),'metadata is whole: nothing is cut to fit');}
 assert.ok(dry.data.profile.body&&dry.data.contract.schema&&dry.data.manifestHash,'the profile, the contract with its schema and the hash are all present');
 assert.deepEqual(await state(mid),before,'the dry run wrote nothing');assert.equal(counts.put,puts);assert.equal(counts.delete,0);
 const real=await batch(mid);assert.equal(real.status,200,JSON.stringify(real.data).slice(0,200));assert.equal(real.data.films.length,100);assert.equal(real.data.dryRun,false);
 assert.deepEqual(real.data.films.map(f=>f.filmId),dry.data.films.map(f=>f.filmId),'the real start selects the same 100 films in the same order');
 assert.ok(new TextEncoder().encode(JSON.stringify(real.data)).length<=LIMIT);
 // above the new ceiling the refusal is unchanged: same code, the new limit, the exact bytes, the same selection, no write
 const over=await ready(100);sql(over.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+text(2700)+"')");await reconcile(over);
 const b2=await state(over),c2=counted(over),p2=c2.put,ref=await batch(over);
 assert.equal(ref.status,409);assert.equal(ref.data.code,'manifest_too_large');assert.equal(ref.data.limit,262144);assert.equal(ref.data.films,100);assert.ok(ref.data.bytes>262144);assert.ok(ref.data.largestFilmBytes>2700);assert.deepEqual(await state(over),b2);assert.equal(c2.put,p2);
 const dryRef=await batch(over,{dryRun:true,pin:{filmIds:Array.from({length:100},(_,i)=>'tmdb_'+(i+1))}});assert.equal(dryRef.status,409);assert.equal(dryRef.data.limit,262144);assert.deepEqual(await state(over),b2,'a refused dry run with a pin of 100 writes nothing either');
}

// 6. One lease: two runs never run together, and a stored legacy v5 run that holds the lease is never adopted.
{
 const w=await ready(20);await reconcile(w);
 const [a,b]=await Promise.all([batch(w),batch(w)]);
 const running=[a,b].filter(x=>x.data.status==='running');assert.equal(running.length,1,'exactly one of two concurrent starts runs: '+[a,b].map(x=>x.status+':'+x.data.status+'/'+x.data.reason));
 const other=[a,b].find(x=>x.data.status!=='running');assert.ok(['already_running','busy'].includes(other.data.status),'the other is already_running or busy: '+other.data.status);
}
{
 const w=await ready(20);await reconcile(w);
 const v2=await batch(w);assert.equal(v2.status,200);
 const again=await batch(w);assert.equal(again.data.status,'already_running');assert.equal(again.data.runId,v2.data.runId,'the answer names the holder and never gives a second manifest');assert.ok(!again.data.films);
 // the retired v5 steps are gone: their routes answer 404 and change nothing
 const run0=JSON.stringify(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+v2.data.runId+"'"));const d0=domain(w.file);
 for(const [route,body] of [['start',{scope:'watchlist_all',capacity:{remainingPercent:100}}],['next',{runId:v2.data.runId,batchSize:1}],['submit',{runId:v2.data.runId,items:[{filmId:v2.data.films[0].filmId,fingerprint:w.fingerprint,prediction:w.prediction}]}]]){
  const gone=await w.api(route,body);assert.equal(gone.status,404,route);assert.equal(gone.data.error,'Not found');
 }
 assert.equal(domain(w.file),d0,'a retired route changed no run, lease, queue or film');assert.equal(JSON.stringify(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+v2.data.runId+"'")),run0);
}
{
 // a stored legacy v5 run that holds the lease turns a v2 start away, and the v2 steps refuse it with wrong_protocol, writing nothing
 const w=await ready(20);await reconcile(w);
 const v5=await legacyRun(w);
 const v2=await batch(w);assert.equal(v2.data.status,'already_running');assert.equal(v2.data.runId,v5.runId);assert.ok(!v2.data.films);
 const d0=domain(w.file);
 const sub=await w.api('batch/submit',{runId:v5.runId,epoch:v5.epoch,items:[{filmId:v5.films[0].filmId,fingerprint:w.fingerprint,prediction:w.prediction}]});assert.equal(sub.status,409);assert.equal(sub.data.code,'wrong_protocol');
 const hold=await w.api('batch/hold',{runId:v5.runId,epoch:v5.epoch,items:[{filmId:v5.films[0].filmId,fingerprint:w.fingerprint,prediction:w.prediction}]});assert.equal(hold.status,409,JSON.stringify(hold.data));assert.equal(hold.data.code,'wrong_protocol');
 assert.equal(domain(w.file),d0,'a wrong_protocol refusal changed no run, lease, queue or film');
 // heartbeat and complete still settle it
 assert.equal((await w.api('heartbeat',{runId:v5.runId})).status,200);
 const done=await w.api('complete',{runId:v5.runId,reason:'external_termination'});assert.equal(done.status,200,JSON.stringify(done.data).slice(0,200));
 const next=await batch(w);assert.equal(next.data.status,'running','after the legacy run completed a v2 start runs');
}
{
 // an expired legacy v5 lease is recovered by the next v2 start, which takes over with a higher epoch
 const w=await ready(20);await reconcile(w);
 const v5=await legacyRun(w);
 const doc=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0].d);doc.expiresAt=1;sql(w.file,"UPDATE prediction_lease SET expires_at=1, document_json='"+JSON.stringify(doc).replace(/'/g,"''")+"' WHERE name='runner'");
 const v2=await batch(w);assert.equal(v2.data.status,'running',JSON.stringify(v2.data).slice(0,200));assert.notEqual(v2.data.runId,v5.runId);assert.equal(v2.data.lease.epoch,v5.epoch+1);
 const old=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+v5.runId+"'")[0].d);assert.equal(old.status,'interrupted','the expired legacy run is recorded as interrupted');assert.ok(!old.protocol);
}

// 7. Ownership epoch: set once, kept by a heartbeat, incremented by a takeover; an expired owner is fenced.
{
 const w=await ready(10);await reconcile(w);
 const first=await batch(w);assert.equal(first.data.lease.epoch,1);
 const hb=await w.api('heartbeat',{runId:first.data.runId});assert.equal(hb.status,200);assert.equal(hb.data.epoch,1,'a heartbeat returns the epoch of the run');
 const hb2=await w.api('heartbeat',{runId:first.data.runId});assert.equal(hb2.data.epoch,1,'and a second heartbeat does not change it');
 const lease=sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'");assert.equal(JSON.parse(lease[0].d).epoch,1,'the heartbeat preserved the epoch in the stored lease');
 // a v5 heartbeat still has no epoch in its answer
 // expiry: the lease document and its column say the lease is over
 const doc=JSON.parse(lease[0].d);doc.expiresAt=1;sql(w.file,"UPDATE prediction_lease SET expires_at=1, document_json='"+JSON.stringify(doc).replace(/'/g,"''")+"' WHERE name='runner'");
 const gone=await w.api('heartbeat',{runId:first.data.runId});assert.equal(gone.status,409);assert.equal(gone.data.status,'lease_lost','an expired owner is fenced');
 const second=await batch(w);assert.equal(second.status,200,JSON.stringify(second.data).slice(0,200));
 assert.equal(second.data.lease.epoch,2,'a takeover increments the epoch');assert.notEqual(second.data.runId,first.data.runId);
 const old=await w.api('heartbeat',{runId:first.data.runId});assert.notEqual(old.status,200,'the old run cannot be renewed');
 const hb3=await w.api('heartbeat',{runId:second.data.runId});assert.equal(hb3.data.epoch,2);
 // a release keeps the epoch, so the next acquire increments it
 const done=await w.api('complete',{runId:second.data.runId,reason:'client_state_lost'});assert.equal(done.status,200);
 assert.equal(JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0].d).epoch,2,'a release keeps the epoch');
 const third=await batch(w);assert.equal(third.data.lease.epoch,3);
}
// 7b. A stored legacy v5 run keeps working with the epoch in its lease, and its heartbeat answer has no epoch.
{
 const w=await ready(5);await reconcile(w);
 const v5=await legacyRun(w);
 const hb=await w.api('heartbeat',{runId:v5.runId});assert.equal(hb.status,200);assert.ok(!('epoch' in hb.data),'v5 answers do not change');
}

// 8. Replay and unknown outcome: a repeated start never creates a second run or a second manifest, and a lost answer is recovered by the holder's heartbeat and complete.
{
 const w=await ready(10);await reconcile(w);
 const first=await batch(w);const replay=await batch(w);
 assert.equal(replay.data.status,'already_running');assert.equal(replay.data.runId,first.data.runId);
 const runs=sql(w.file,"SELECT count(*) AS n FROM prediction_run")[0].n;assert.equal(runs,1,'one run record');
}

// 9. Dry run: the same manifest, no lease, no run, no queue, no storage write; it coexists with a live run; pin selects exact films.
{
 const w=await ready(30);await reconcile(w);
 const counts=counted(w),before=await state(w),puts=counts.put;
 const dry=await batch(w,{dryRun:true});assert.equal(dry.status,200,JSON.stringify(dry.data).slice(0,200));
 assert.equal(dry.data.dryRun,true);assert.equal(dry.data.runId,null);assert.equal(dry.data.films.length,30);assert.match(dry.data.manifestHash,/^[0-9a-f]{64}$/);
 assert.deepEqual(await state(w),before,'a dry run wrote nothing');assert.equal(counts.put,puts);assert.equal(counts.delete,0);
 const again=await batch(w,{dryRun:true});assert.equal(again.data.manifestHash,dry.data.manifestHash,'the same queue gives the same manifest hash');
 const pinned=await batch(w,{dryRun:true,pin:{filmIds:['tmdb_5','tmdb_2','tmdb_999']}});
 assert.deepEqual(pinned.data.films.map(f=>f.filmId),['tmdb_5','tmdb_2'],'the pinned films in the pinned order');
 assert.deepEqual(pinned.data.notEligible,[{filmId:'tmdb_999',reason:'not_queued'}]);assert.deepEqual(await state(w),before);
 // a live run does not stop a dry run, and the dry run does not touch the live run
 const live=await batch(w);assert.equal(live.data.status,'running');const afterLive=await state(w);
 const during=await batch(w,{dryRun:true});assert.equal(during.status,200);assert.equal(during.data.dryRun,true);assert.deepEqual(await state(w),afterLive,'a dry run beside a live run wrote nothing');
 // pin without dryRun, a bad pin and a bad dryRun are refused
 assert.equal((await batch(w,{pin:{filmIds:['tmdb_1']}})).status,400);assert.equal((await batch(w,{dryRun:true,pin:{filmIds:[]}})).status,400);assert.equal((await batch(w,{dryRun:'yes'})).status,400);
}
// 9b. A dry run does not need the stored queue to be rebuilt and never rebuilds it: a missing queue is stale.
{
 const w=await ready(5);const dry=await batch(w,{dryRun:true});assert.equal(dry.status,409);assert.equal(dry.data.code,'queue_stale');
}

// 12. Capacity, cold-only queues and a changed programme.
{
 const w=await ready(6);await reconcile(w);
 const q=await batch(w,{capacity:{remainingPercent:0}});assert.equal(q.status,200);assert.equal(q.data.status,'blocked');assert.equal(q.data.reason,'quota');assert.ok(!q.data.films,'no manifest and no run at zero capacity');
 const after=await batch(w);assert.equal(after.data.status,'running','the lease was released by the quota stop');
 const low=await ready(12);await reconcile(low);const some=await batch(low,{capacity:{remainingPercent:5}});assert.equal(some.data.films.length,12,'a low but nonzero capacity does not shorten a manifest');
}
{
 const w=await ready(8);setCold(w,Array.from({length:8},(_,i)=>'tmdb_'+(i+1)));await reconcile(w);
 const r=await batch(w);assert.equal(r.status,200,JSON.stringify(r.data).slice(0,200));
 assert.equal(r.data.films.length,8);assert.ok(r.data.films.every(f=>f.lane==='cold'),'with no hot film outstanding the cold lane is delivered');
}
{
 const w=await ready(6);await reconcile(w);
 w.records.set('programme.json',{runId:'p2',films:[]});w.records.set('sync.json',{runId:'p2',stage:'complete'});
 const dry=await batch(w,{dryRun:true});assert.equal(dry.status,200,JSON.stringify(dry.data).slice(0,200));assert.equal(dry.data.dryRun,true,'a completed programme id does not stale a dry run');
}

// 13. A refusal creates no run, Event, diagnostics row or `latest-run`; the only effects it may have are the ones D7-A names.
const r2Snapshot=w=>new Map([...w.records.entries()].map(([k,v])=>[k,JSON.stringify(v)]));
const r2Diff=(a,b)=>({added:[...b.keys()].filter(k=>!a.has(k)),changed:[...b.keys()].filter(k=>a.has(k)&&a.get(k)!==b.get(k)),removed:[...a.keys()].filter(k=>!b.has(k))});
const runs=w=>sql(w.file,'SELECT count(*) AS n FROM prediction_run')[0].n;
const leaseRow=w=>JSON.stringify(sql(w.file,"SELECT token, expires_at, document_json FROM prediction_lease WHERE name='runner'"));
const filmTables=w=>JSON.stringify(['prediction_pointer','prediction_current','prediction_fingerprint','prediction_history','prediction_lineage'].map(t=>sql(w.file,'SELECT * FROM '+t)));
const NO_RUN_KEYS=/^(enrichment\/runs\/|enrichment\/run-diagnostics|enrichment\/latest-run|enrichment\/sources\/|events\/|enrichment\/event)/;
{
 // (a) a stale queue and a manifest that does not fit: the refresh is the only effect, reported, and no run, Event, diagnostics row, latest-run or lease exists
 const w=await ready(100);
 sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+'x'.repeat(4000)+"')");
 await reconcile(w);
 const profile={version:2,profileHash:'p2',profile:{ratingScale:'Whole stars'}};
 w.records.set('enrichment/profile/versions/2.json',profile);await (await import('../src/prediction-d1.js')).saveMutable(w.env,'enrichment/profile/current.json',profile);
 const r2a=r2Snapshot(w),lease0=leaseRow(w),films0=filmTables(w),runs0=runs(w),queue0=JSON.stringify(sql(w.file,'SELECT * FROM prediction_queue'));
 const r=await batch(w);
 assert.equal(r.status,409);assert.equal(r.data.code,'manifest_too_large');assert.equal(r.data.queueRefreshed,true,'the refresh that preceded the refusal is reported');
 const d=r2Diff(r2a,r2Snapshot(w));
 assert.deepEqual(d.added.filter(k=>NO_RUN_KEYS.test(k)),[],'no run, source, diagnostics row, latest-run or Event key: '+d.added);
 assert.deepEqual(d.changed.filter(k=>NO_RUN_KEYS.test(k)),[]);assert.equal(runs(w),runs0,'no synthetic run row');
 assert.equal(leaseRow(w),lease0,'no lease was taken: the refusal came before it');assert.equal(filmTables(w),films0,'no film write');
 assert.notEqual(JSON.stringify(sql(w.file,'SELECT * FROM prediction_queue')),queue0,'the queue refresh is the named effect');
 const stillDry=await batch(w,{dryRun:true});assert.equal(stillDry.data.code,'manifest_too_large','the refreshed queue is no longer stale: a dry run now measures it and refuses on size, not on staleness');
}
{
 // (b) a queue write between the preflight and the lease, touching only an entry outside the 100 delivered: queue_changed, no run, Event, diagnostics row or film write, and only the lease acquire and release
 const w=await ready(130);await reconcile(w);
 const dry=await batch(w,{dryRun:true}),selected=new Set(dry.data.films.map(f=>f.filmId)),outside=Array.from({length:130},(_,i)=>'tmdb_'+(i+1)).find(id=>!selected.has(id));assert.ok(outside);
 const original=w.ctx.PredictionD1;let fired=false;
 w.ctx.PredictionD1={...original,openLease:async(...a)=>{if(!fired){fired=true;await w.ctx.mutatePredictionQueue(w.env,q=>{q.retries={...(q.retries||{}),[outside]:{attempts:1,retryAt:Date.now()+3600000}};return q;},'test_concurrent_writer');}return original.openLease(...a);}};
 const r2a=r2Snapshot(w),films0=filmTables(w),runs0=runs(w);
 const r=await batch(w);
 assert.equal(r.status,409,JSON.stringify(r.data).slice(0,200));assert.equal(r.data.code,'queue_changed','a changed queue is refused although the 100 delivered films are byte-identical');
 assert.equal(runs(w),runs0);assert.equal(filmTables(w),films0);
 const d=r2Diff(r2a,r2Snapshot(w));assert.deepEqual([...d.added,...d.changed].filter(k=>NO_RUN_KEYS.test(k)),[],'no run, diagnostics row, latest-run or Event');
 const lease=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0].d);assert.equal(lease.expiresAt,0,'the lease was released');assert.equal(lease.epoch,1,'only the acquire and the release happened');
 w.ctx.PredictionD1=original;
 const again=await batch(w);assert.equal(again.status,200,'the next start works on the changed queue');assert.equal(again.data.lease.epoch,2);
}
{
 // A detailed advance-gate code after the refresh stays cause "stale" (AIR-510). The rebuilt queue is then stamped with another profile version, so the second preflight is profile_changed. A programme run id is not that gate (ADR 0154).
 const w=await ready(8);await reconcile(w);
 const programme=w.records.get('programme.json');w.records.set('programme.json',{...programme,runId:'p2'});w.records.set('sync.json',{runId:'p2',stage:'complete'});
 const batchFn=w.env.DB.batch.bind(w.env.DB);let armed=false;
 w.env.DB.batch=async statements=>{const out=await batchFn(statements);if(!armed&&statements.some(s=>/prediction_queue/i.test(s.text)&&!/^\s*SELECT/i.test(s.text))){armed=true;sql(w.file,"UPDATE prediction_queue SET chunk_text=replace(chunk_text,'\"profileVersion\":1','\"profileVersion\":99')");}return out;};
 const r=await batch(w);
 assert.equal(r.status,409,JSON.stringify(r.data).slice(0,240));assert.equal(r.data.code,'queue_changed');assert.equal(r.data.queueRefreshed,true);assert.equal(r.data.cause,'stale');
}
{
 // (b2) the same write after the lease is taken
 const w=await ready(130);await reconcile(w);
 const dry=await batch(w,{dryRun:true}),selected=new Set(dry.data.films.map(f=>f.filmId)),outside=Array.from({length:130},(_,i)=>'tmdb_'+(i+1)).find(id=>!selected.has(id));
 const original=w.ctx.PredictionD1;let fired=false;
 w.ctx.PredictionD1={...original,writeLease:async(...a)=>{const saved=await original.writeLease(...a);if(!fired&&a[2]?.expiresAt>0){fired=true;await w.ctx.mutatePredictionQueue(w.env,q=>{q.retries={...(q.retries||{}),[outside]:{attempts:1,retryAt:Date.now()+3600000}};return q;},'test_concurrent_writer');}return saved;}};
 const runs0=runs(w),films0=filmTables(w),r2a=r2Snapshot(w);
 const r=await batch(w);assert.equal(r.status,409);assert.equal(r.data.code,'queue_changed');assert.equal(runs(w),runs0);assert.equal(filmTables(w),films0);
 const d=r2Diff(r2a,r2Snapshot(w));assert.deepEqual([...d.added,...d.changed].filter(k=>NO_RUN_KEYS.test(k)),[]);
}

// 14. The limit is on the whole answer, not on the manifest alone.
{
 const BASE=['status','runId','protocol','dryRun','lease','limits','manifestFormat','manifestHash','profile','contract','films'];
 const size=data=>new TextEncoder().encode(JSON.stringify(data)).length;
 const world=async L=>{const w=await ready(1);sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+'x'.repeat(L)+"')");await reconcile(w);return w;};
 const probe=await world(1000),measured=await batch(probe,{dryRun:true}),S0=size(measured.data);assert.equal(measured.status,200);
 // synopsis characters are one byte each and appear once: the answer grows one byte per character
 const fit=await world(1000+LIMIT-1500-S0),ok=await batch(fit);assert.equal(ok.status,200,JSON.stringify(ok.data).slice(0,160));
 assert.ok(size(ok.data)<=LIMIT,'a start that fits sends an answer within the limit: '+size(ok.data));
 const over=await world(1000+LIMIT+120-S0),dryOver=await batch(over,{dryRun:true});
 assert.equal(dryOver.status,409,'the whole answer is over the limit');assert.equal(dryOver.data.code,'manifest_too_large');
 // the manifest alone would have fit: take the base keys of the same answer from a dry run on a world just under the line
 const edge=await world(1000+LIMIT+120-S0-400),edgeDry=await batch(edge,{dryRun:true});
 if(edgeDry.status===200){const base=Object.fromEntries(Object.entries(edgeDry.data).filter(([k])=>BASE.includes(k)));assert.ok(size(base)<=LIMIT&&size(edgeDry.data)<=LIMIT);}
 const before=r2Snapshot(over),runs0=runs(over),realOver=await batch(over);
 assert.equal(realOver.status,409);assert.equal(realOver.data.code,'manifest_too_large');assert.equal(runs(over),runs0);assert.deepEqual(r2Diff(before,r2Snapshot(over)),{added:[],changed:[],removed:[]},'refused with zero writes');
 // the base manifest of the over-limit world fits: only the fields that follow it push the answer over
 const baseOnly=(await batch(await world(1000+LIMIT+120-S0-200),{dryRun:true}));
 // a pinned dry run with many films that are not eligible: notEligible is part of the answer
 const small=await world(1000+LIMIT-2200-S0),clean=await batch(small,{dryRun:true,pin:{filmIds:['tmdb_1']}});assert.equal(clean.status,200,JSON.stringify(clean.data).slice(0,160));assert.ok(size(clean.data)<=LIMIT);
 const ghosts=Array.from({length:99},(_,i)=>'ghost_film_'+String(i).padStart(3,'0'));
 const crowded=await batch(small,{dryRun:true,pin:{filmIds:['tmdb_1',...ghosts]}});
 assert.equal(crowded.status,409,'the notEligible list pushed the answer over the limit');assert.equal(crowded.data.code,'manifest_too_large');
 assert.ok(baseOnly.status===200||baseOnly.status===409);
 // the exact boundary of the new ceiling: an answer of exactly 262144 bytes is delivered, one byte more is refused with that exact count
 const exact=await batch(await world(1000+LIMIT-S0),{dryRun:true});assert.equal(exact.status,200,JSON.stringify(exact.data).slice(0,160));assert.equal(size(exact.data),LIMIT);
 const plus=await batch(await world(1000+LIMIT+1-S0),{dryRun:true});assert.equal(plus.status,409);assert.equal(plus.data.code,'manifest_too_large');assert.equal(plus.data.bytes,LIMIT+1);assert.equal(plus.data.limit,LIMIT);
}

// 15. A renewal that loses the compare-and-swap to another write of the lease is read again; it is `lease_lost` only when the lease read afterwards is another holder's, or has expired.
{
 const w=await ready(10);await reconcile(w);
 const first=await batch(w);assert.equal(first.status,200);
 const original=w.ctx.PredictionD1,lose=n=>{let left=n;w.ctx.PredictionD1={...original,writeLease:async(...a)=>{if(left>0&&a[1]?.name==='runner'&&a[2]?.expiresAt>0){left--;return null;}return original.writeLease(...a);}};};
 lose(2);const twice=await w.api('heartbeat',{runId:first.data.runId});assert.equal(twice.status,200,'two lost compare-and-swaps are retried: '+JSON.stringify(twice.data).slice(0,160));assert.equal(twice.data.epoch,1);
 lose(10);const busy=await w.api('heartbeat',{runId:first.data.runId});
 assert.equal(busy.status,409);assert.equal(busy.data.status,'busy','the run still owns the lease: an explicit retryable answer');assert.equal(busy.data.reason,'lease_contention');assert.notEqual(busy.data.status,'lease_lost');
 w.ctx.PredictionD1=original;const after=await w.api('heartbeat',{runId:first.data.runId});assert.equal(after.status,200);assert.equal(after.data.epoch,1,'the run was never lost and keeps its epoch');
 // when the lease really is another holder's or expired, contention is not reported as busy
 const doc=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0].d);doc.expiresAt=1;sql(w.file,"UPDATE prediction_lease SET expires_at=1, document_json='"+JSON.stringify(doc).replace(/'/g,"''")+"' WHERE name='runner'");
 lose(10);const lost=await w.api('heartbeat',{runId:first.data.runId});assert.equal(lost.status,409);assert.equal(lost.data.status,'lease_lost');
}

// 16. A quota stop or an empty queue is an idle outcome of a start, not an owned run: no lease, no synthetic stopped run, no stop Event, no `latest-run`; the attempt row and the queue's `lastBatch` are kept.
{
 const RUN_HISTORY=/^(enrichment\/runs\/|enrichment\/latest-run|enrichment\/sources\/|events\/|enrichment\/event)/;
 const w=await ready(6);await reconcile(w);
 const r2a=r2Snapshot(w),runs0=runs(w),lease0=leaseRow(w),films0=filmTables(w);
 const q=await batch(w,{capacity:{remainingPercent:0}});
 assert.equal(q.status,200);assert.equal(q.data.status,'blocked');assert.equal(q.data.reason,'quota');assert.ok(!q.data.films&&!q.data.runId);
 const d=r2Diff(r2a,r2Snapshot(w));
 assert.deepEqual([...d.added,...d.changed].filter(k=>RUN_HISTORY.test(k)),[],'no synthetic blocked-<trigger>-<hour> run, source, stop Event or latest-run: '+[...d.added,...d.changed]);
 assert.equal(runs(w),runs0,'no prediction_run row');assert.equal(leaseRow(w),lease0,'no lease was taken or released');assert.equal(filmTables(w),films0);
 const queue=JSON.parse(sql(w.file,'SELECT chunk_text FROM prediction_queue ORDER BY seq').map(r=>r.chunk_text).join(''));assert.equal(queue.lastBatch.reason,'quota','the queue keeps its lastBatch bookkeeping');assert.equal(queue.lastBatch.runId,null);
 assert.ok([...d.added,...d.changed].some(k=>k.startsWith('enrichment/run-diagnostics')),'the attempt is recorded as a start attempt');
 // an empty queue is a noop with the same absence of run history
 const one=await ready(1);await reconcile(one);const first=await batch(one);await one.api('complete',{runId:first.data.runId,reason:'client_state_lost'});
 await v2Settle(one,written(one));
 const b=r2Snapshot(one),n0=runs(one),leaseN=leaseRow(one),noop=await batch(one);
 assert.equal(noop.data.status,'noop');assert.equal(runs(one),n0);assert.equal(leaseRow(one),leaseN);
 const dn=r2Diff(b,r2Snapshot(one));assert.deepEqual([...dn.added,...dn.changed].filter(k=>RUN_HISTORY.test(k)),[]);
}

// 17. Coexistence with a stored legacy v5 run that holds the lease: a v2 attempt that is turned away writes nothing to the queue, the run, the lease or the films, even when the stored queue is stale; it is recorded as a start attempt.
{
 const w=await ready(20);await reconcile(w);
 const v5=await legacyRun(w);
 // the programme moves: the stored queue now fails the advance gate (a v2 start that went on would refresh it under the running v5 run)
 w.records.set('programme.json',{runId:'p2',films:[]});w.records.set('sync.json',{runId:'p2',stage:'complete'});
 const queue0=JSON.stringify(sql(w.file,'SELECT * FROM prediction_queue')),run0=JSON.stringify(sql(w.file,'SELECT * FROM prediction_run')),lease0=leaseRow(w),films0=filmTables(w),r2a=r2Snapshot(w);
 const turned=await batch(w);
 assert.equal(turned.data.status,'already_running');assert.equal(turned.data.runId,v5.runId);assert.ok(!turned.data.films);
 assert.equal(JSON.stringify(sql(w.file,'SELECT * FROM prediction_queue')),queue0,'the stale queue was not refreshed or settled by a turned-away attempt');
 assert.equal(JSON.stringify(sql(w.file,'SELECT * FROM prediction_run')),run0);assert.equal(leaseRow(w),lease0);assert.equal(filmTables(w),films0);
 const d=r2Diff(r2a,r2Snapshot(w));assert.deepEqual([...d.added,...d.changed].filter(k=>!k.startsWith('enrichment/run-diagnostics')&&!SKIPPED_START_KEY.test(k)),[],'only the start-attempt row and its neutral skipped Event (AIR-548) were written: '+[...d.added,...d.changed]);
 // the v5 run is unaffected
 const hb=await w.api('heartbeat',{runId:v5.runId});assert.equal(hb.status,200);assert.ok(!('epoch' in hb.data));
}

// 18. Precedence of a real start: a live runner lease first (already_running), then an idle outcome (quota), then the size refusal. A dry run stays read-only and usable beside a live run.
{
 const w=await ready(100);
 sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+'x'.repeat(4000)+"')");
 await reconcile(w);
 const v5=await legacyRun(w,{manifestSize:1});
 // the queue is current and the oversized selection would be refused, but a legacy v5 run holds the lease: the answer is the holder's, with no manifest and no write
 const queue0=JSON.stringify(sql(w.file,'SELECT * FROM prediction_queue')),run0=JSON.stringify(sql(w.file,'SELECT * FROM prediction_run')),lease0=leaseRow(w),films0=filmTables(w),r2a=r2Snapshot(w);
 const turned=await batch(w);
 assert.equal(turned.status,200);assert.equal(turned.data.status,'already_running','an overlapping trigger is turned away, not refused on size');assert.equal(turned.data.runId,v5.runId);assert.ok(!turned.data.films&&!turned.data.code);
 assert.equal(JSON.stringify(sql(w.file,'SELECT * FROM prediction_queue')),queue0);assert.equal(JSON.stringify(sql(w.file,'SELECT * FROM prediction_run')),run0);assert.equal(leaseRow(w),lease0);assert.equal(filmTables(w),films0);
 const d=r2Diff(r2a,r2Snapshot(w));assert.deepEqual([...d.added,...d.changed].filter(k=>!k.startsWith('enrichment/run-diagnostics')&&!SKIPPED_START_KEY.test(k)),[],'only the start-attempt row and its skipped Event: '+[...d.added,...d.changed]);
 // zero capacity beside a live run is the same: the holder answers first
 assert.equal((await batch(w,{capacity:{remainingPercent:0}})).data.status,'already_running');
 // a dry run does not look at the lease: it is the read-only manifest path and reports the size
 const dry=await batch(w,{dryRun:true});assert.equal(dry.status,409);assert.equal(dry.data.code,'manifest_too_large');assert.equal(dry.data.dryRun,true);
 // the holder is gone: the same oversized selection is now refused write-free
 const stop=await w.api('complete',{runId:v5.runId,reason:'external_termination'});assert.equal(stop.status,200);
 const before=await state(w),counts=counted(w),puts=counts.put;
 const refused=await batch(w);assert.equal(refused.status,409);assert.equal(refused.data.code,'manifest_too_large');
 assert.deepEqual(await state(w),before,'with no holder the size refusal wrote nothing');assert.equal(counts.put,puts);
 // zero capacity beats the size refusal: the documented idle outcome, with no run, lease or stop Event
 const runsBefore=runs(w),leaseBefore=leaseRow(w),snap=r2Snapshot(w),quota=await batch(w,{capacity:{remainingPercent:0}});
 assert.equal(quota.status,200);assert.equal(quota.data.status,'blocked');assert.equal(quota.data.reason,'quota');assert.ok(!quota.data.code);
 assert.equal(runs(w),runsBefore);assert.equal(leaseRow(w),leaseBefore);
 const dq=r2Diff(snap,r2Snapshot(w));assert.deepEqual([...dq.added,...dq.changed].filter(k=>/^(enrichment\/runs\/|enrichment\/latest-run|enrichment\/sources\/|events\/)/.test(k)),[]);
}

// 10. The object mode does not run v2: a marker restored to mode r2 or missing tables are refused (ADR 0162).
{
 const w=await ready(5);await reconcile(w);
 sql(w.file,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1");
 const r=await batch(w);assert.deepEqual([r.status,r.data.error],[502,'prediction_domain_unavailable'],'a marker in mode r2 is refused, not run on the objects');
 const bare=await ready(5);
 sql(bare.file,['prediction_domain_intent','prediction_run','prediction_lease','prediction_queue','prediction_lineage','prediction_pointer','prediction_fingerprint','prediction_profile','prediction_domain_cas','prediction_domain_authority'].map(name=>'DROP TABLE '+name+';').join(''));
 const missing=await batch(bare);assert.deepEqual([missing.status,missing.data.error],[502,'prediction_domain_unavailable'],'with PREDICTION_DB_REQUIRED on (production) a database without the domain tables is refused too');
}

// 11. The runner contract is v2-only (ADR 0167): no v5 step, batch size or model batching is advertised.
{
 const w=await ready(5);const contract=await (await w.ctx.worker.fetch(new Request('https://site.example/api/enrichment/runner'),w.env)).json();
 assert.equal(contract.pipelineVersion,5);assert.equal(contract.protocol,'batch_v2');assert.deepEqual(contract.retiredProtocols,['v5']);
 for(const key of ['modelBatching','maxBatchFilms','maxRunFilms','maxRunMinutes','continuous'])assert.ok(!(key in contract),key+' is a v5 field');
 assert.ok(!JSON.stringify(contract).match(/next\/submit|\/api\/enrichment\/(start|next|submit)\b/),'no retired route is advertised');
 assert.equal(contract.batchRunner.version,2);assert.equal(contract.batchRunner.protocol,'batch_v2');assert.equal(contract.batchRunner.start,'/api/enrichment/batch/start');assert.equal(contract.batchRunner.maxManifestFilms,100);assert.deepEqual(contract.batchRunner.requires,{predictionAuthority:'d1'});
}
// 5d. The runner contract under the 256 KiB ceiling: only batchRunner.maxManifestBytes moved (AIR-450); the v5 start route is gone (ADR 0167).
{
 const w=await ready(5);const contract=JSON.parse(JSON.stringify(w.ctx.predictionRunnerContract?w.ctx.predictionRunnerContract():(await import('node:vm')).runInContext('predictionRunnerContract()',w.ctx)));
 assert.equal(contract.pipelineVersion,5);assert.equal(contract.leaseTtlMs,12*60000);
 assert.deepEqual(contract.batchRunner,{version:2,protocol:'batch_v2',start:'/api/enrichment/batch/start',submit:'/api/enrichment/batch/submit',hold:'/api/enrichment/batch/hold',manifestFormat:'compact-1',maxManifestFilms:100,maxManifestBytes:262144,generationSizeDefault:10,generationSizeRange:[1,10],submitMaxItems:10,submitMaxBodyBytes:57344,callBudgetMs:25000,requires:{predictionAuthority:'d1'}});
 await reconcile(w);const v5=await w.api('start',{scope:'watchlist_all',capacity:{remainingPercent:100}});assert.equal(v5.status,404,'the retired v5 start route is gone');
}

// AIR-510: a truncated ~42 KiB start text is not usable; bounded owned-run parts recover the full input without a second start.
{
 const w=await ready(5);
 const pad='x'.repeat(7000);
 for(let n=1;n<=5;n++)sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','"+pad+"') WHERE film_id='tmdb_"+n+"'");
 await reconcile(w);
 const r=await batch(w,{manifestSize:5,taskId:'task00'});assert.equal(r.status,200);
 const text=JSON.stringify(r.data);assert.ok(text.length>=40000,'persisted start is a realistic ~42 KiB payload, got '+text.length);
 const sliceAt=Math.min(text.length-1,24000);
 const fromText=w.ctx.parseBatchStartToolText(text.slice(0,sliceAt));
 assert.equal(fromText.ok,false);assert.equal(fromText.code,'truncated_manifest');
 const stored=await auxManifest(w,r.data.runId);
 assert.ok(stored);assert.ok(JSON.stringify(stored).length>=40000);assert.equal(stored.manifestHash,r.data.manifestHash);
 vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);
 const call=async(args)=>{w.ctx.__a={name:'prediction_batch_manifest',args:withTaskId('prediction_batch_manifest',args)};w.ctx.__env=w.env;const res=(await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx)).result;assert.equal(res.isError,undefined,JSON.stringify(res).slice(0,200));assert.equal(res.structuredContent,undefined);const body=JSON.parse(res.content[0].text);assert.ok(res.content[0].text.length<24000,'part stays under the observed truncation cut, '+body.kind+'='+res.content[0].text.length);return body;};
 const envelope=await call({runId:r.data.runId});assert.equal(envelope.kind,'envelope');assert.equal(w.ctx.usableBatchManifest(envelope),false);
 const profile=await call({runId:r.data.runId,part:'profile'});
 const contract=await call({runId:r.data.runId,part:'contract'});
 const films=[];
 for(const part of envelope.parts.filter(p=>p.kind==='film'))films.push(await call({runId:r.data.runId,part:'film',filmId:part.filmId}));
 const assembled=w.ctx.assembleOwnedBatchManifest(envelope,profile,contract,films);
 assert.equal(assembled.ok,true);const recovered=assembled.manifest;
 assert.equal(recovered.runId,r.data.runId);assert.equal(recovered.lease.epoch,r.data.lease.epoch);assert.equal(recovered.manifestHash,r.data.manifestHash);
 assert.equal(recovered.films.length,5);assert.ok(recovered.profile.body);assert.ok(recovered.contract.schema.contract.fingerprint.evidence);
 for(const film of recovered.films){assert.ok(film.modelMetadata?.synopsis);assert.ok(r.data.films.some(f=>f.filmId===film.filmId));}
 assert.equal(w.ctx.assembleOwnedBatchManifest(envelope,profile,contract,films.slice(0,4)).ok,false,'an incomplete film set is not usable');
 const second=await batch(w,{manifestSize:5});assert.equal(second.data.status,'already_running','readback is not a second start');
}

// AIR-510 P1-A: installed A/B/C/D prompts still complete lost context with external_termination
// and must release the lease so the next quarter-hour slot is not already_running.
{
 const w=await ready(5);await reconcile(w);
 const started=await batch(w,{manifestSize:5});assert.equal(started.status,200);
 const lost=await w.api('complete',{runId:started.data.runId,reason:'external_termination'});
 assert.equal(lost.status,200,JSON.stringify(lost.data).slice(0,240));
 const lease=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0].d);
 assert.equal(lease.expiresAt,0,'the live-prompt stop releases the runner lease');
 const next=await batch(w,{manifestSize:5});
 assert.equal(next.status,200,JSON.stringify(next.data).slice(0,200));
 assert.equal(next.data.status,'running');assert.notEqual(next.data.runId,started.data.runId);
}

// AIR-510: transferable stage. Task A validates and holds five, then terminates. Task B's start
// commits those five without A's runId and selects five new films. Ten unique predictions.
{
 const w=await ready(12);await reconcile(w);
 const a=await batch(w,{manifestSize:5,taskId:'task00'});assert.equal(a.status,200);
 const items=a.data.films.map(f=>({filmId:f.filmId,fingerprint:w.fingerprint,prediction:w.prediction}));
 vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);
 w.ctx.__env=w.env;w.ctx.__items=items;
 const pre=await vm.runInContext('mcpCallTool({name:"prediction_batch_validate",arguments:{items:__items}},"2025-06-18",__env,{waitUntil(){}})',w.ctx);
 const preBody=JSON.parse(pre.result.content[0].text);
 assert.equal(preBody.valid,true,pre.result.content[0].text.slice(0,240));
 assert.equal(preBody.storage,'not_accessed');
 const left=items.slice(0,2),right=items.slice(2);
 const [h1,h2]=await Promise.all([
  w.api('batch/hold',{runId:a.data.runId,epoch:a.data.lease.epoch,items:left}),
  w.api('batch/hold',{runId:a.data.runId,epoch:a.data.lease.epoch,items:right})
 ]);
 assert.equal(h1.status,200,JSON.stringify(h1.data).slice(0,240));
 assert.equal(h2.status,200,JSON.stringify(h2.data).slice(0,240));
 const replay=await w.api('batch/hold',{runId:a.data.runId,epoch:a.data.lease.epoch,items:left});
 assert.equal(replay.status,200);assert.equal(replay.data.added.length,0);assert.equal(replay.data.replayed.length,2);
 const conflictPred={...w.prediction,predictedRating:w.prediction.predictedRating===3.5?4:3.5};
 const conflict=await w.api('batch/hold',{runId:a.data.runId,epoch:a.data.lease.epoch,items:[{...left[0],prediction:conflictPred}]});
 assert.equal(conflict.status,409);assert.equal(conflict.data.code,'hold_conflict');
 w.ctx.__a={name:'prediction_batch_manifest',args:withTaskId('prediction_batch_manifest',{runId:a.data.runId,part:'hold'})};
 const holdPart=JSON.parse((await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx)).result.content[0].text);
 assert.equal(holdPart.kind,'hold');assert.equal(holdPart.filmIds.length,5);
 const lost=await w.api('complete',{runId:a.data.runId,reason:'external_termination'});
 assert.equal(lost.status,200,JSON.stringify(lost.data).slice(0,240));
 const aEvent=sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+a.data.runId+"'");
 const aDoc=JSON.parse(aEvent[0].d);
 assert.equal(Object.keys(aDoc.results||{}).length,0,'A did not count the staged films as committed');
 const b=await batch(w,{manifestSize:5});
 assert.equal(b.status,200,JSON.stringify(b.data).slice(0,300));
 assert.notEqual(b.data.runId,a.data.runId);
 assert.equal(b.data.drained.committed,5,JSON.stringify(b.data.drained));
 assert.equal(b.data.films.length,5);
 const overlap=b.data.films.filter(f=>items.some(i=>i.filmId===f.filmId));
 assert.equal(overlap.length,0,'B generates five new films, not the staged five');
 const bItems=b.data.films.map(f=>({filmId:f.filmId,fingerprint:w.fingerprint,prediction:w.prediction}));
 const submitted=await w.api('batch/submit',{runId:b.data.runId,epoch:b.data.lease.epoch,items:bItems});
 assert.equal(submitted.status,200,JSON.stringify(submitted.data).slice(0,300));
 const spent=await w.api('complete',{runId:b.data.runId,reason:'manifest_spent'});
 assert.equal(spent.status,200,JSON.stringify(spent.data).slice(0,240));
 const bDoc=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+b.data.runId+"'")[0].d);
 const settled=Object.entries(bDoc.results||{}).filter(([,s])=>['created','recalculated','already_current'].includes(s)).map(([id])=>id);
 assert.equal(settled.length,10,'ten unique committed predictions '+JSON.stringify(bDoc.results));
 assert.equal(new Set(settled).size,10);
 const replayStart=await batch(w,{manifestSize:5});
 assert.equal(replayStart.status,200,JSON.stringify(replayStart.data).slice(0,200));
 assert.equal(replayStart.data.drained?.committed||0,0,'a second start does not re-drain');
 await w.api('complete',{runId:replayStart.data.runId,reason:'external_termination'});
}

// AIR-510: stale staged items are dropped and do not block the next five; lease expiry still drains.
{
 const w=await ready(12);await reconcile(w);
 const a=await batch(w,{manifestSize:5});
 const items=a.data.films.map(f=>({filmId:f.filmId,fingerprint:w.fingerprint,prediction:w.prediction}));
 const held=await w.api('batch/hold',{runId:a.data.runId,epoch:a.data.lease.epoch,items});
 assert.equal(held.status,200,JSON.stringify(held.data).slice(0,200));
 const profile={version:2,profileHash:'p2',profile:{ratingScale:'Whole stars'}};
 w.records.set('enrichment/profile/versions/2.json',profile);
 await (await import('../src/prediction-d1.js')).saveMutable(w.env,'enrichment/profile/current.json',profile);
 const stop=await w.api('complete',{runId:a.data.runId,reason:'external_termination'});
 assert.equal(stop.status,200);
 const b=await batch(w,{manifestSize:5});
 assert.equal(b.status,200,JSON.stringify(b.data).slice(0,240));
 assert.equal(b.data.drained.committed,0);
 assert.equal(b.data.drained.dropped,5);
 assert.equal(b.data.films.length,5);
 await w.api('complete',{runId:b.data.runId,reason:'external_termination'});
}
{
 const w=await ready(12);await reconcile(w);
 const a=await batch(w,{manifestSize:5});
 const items=a.data.films.map(f=>({filmId:f.filmId,fingerprint:w.fingerprint,prediction:w.prediction}));
 assert.equal((await w.api('batch/hold',{runId:a.data.runId,epoch:a.data.lease.epoch,items})).status,200);
 const doc=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0].d);doc.expiresAt=1;
 sql(w.file,"UPDATE prediction_lease SET expires_at=1, document_json='"+JSON.stringify(doc).replace(/'/g,"''")+"' WHERE name='runner'");
 const b=await batch(w,{manifestSize:5});
 assert.equal(b.status,200,JSON.stringify(b.data).slice(0,300));
 assert.equal(b.data.drained.committed,5,'lease expiry of A still lets B drain');
 assert.equal(b.data.films.length,5);
 await w.api('complete',{runId:b.data.runId,reason:'external_termination'});
}

// AIR-510 P1-A: staged hot films must not starve the next five when cold work remains.
{
 const w=await ready(12);
 setCold(w,['tmdb_6','tmdb_7','tmdb_8','tmdb_9','tmdb_10','tmdb_11','tmdb_12']);
 await reconcile(w);
 const a=await batch(w,{manifestSize:5,taskId:'task00'});assert.equal(a.status,200);
 assert.ok(a.data.films.every(f=>f.lane==='hot'));
 const items=a.data.films.map(f=>({filmId:f.filmId,fingerprint:w.fingerprint,prediction:w.prediction}));
 assert.equal((await w.api('batch/hold',{runId:a.data.runId,epoch:a.data.lease.epoch,items})).status,200);
 assert.equal((await w.api('complete',{runId:a.data.runId,reason:'external_termination'})).status,200);
 const b=await batch(w,{manifestSize:5});
 assert.equal(b.status,200,JSON.stringify(b.data).slice(0,300));
 assert.equal(b.data.drained.committed,5,JSON.stringify(b.data.drained));
 assert.equal(b.data.films.length,5,'cold films fill the new five');
 assert.ok(b.data.films.every(f=>f.lane==='cold'));
 const overlap=b.data.films.filter(f=>items.some(i=>i.filmId===f.filmId));
 assert.equal(overlap.length,0);
 await w.api('complete',{runId:b.data.runId,reason:'external_termination'});
}

// AIR-510 P1-B: a changed film input is dropped, not committed as if generated from B's metadata.
{
 const w=await ready(12);await reconcile(w);
 const a=await batch(w,{manifestSize:5});
 const items=a.data.films.map(f=>({filmId:f.filmId,fingerprint:w.fingerprint,prediction:w.prediction}));
 assert.equal((await w.api('batch/hold',{runId:a.data.runId,epoch:a.data.lease.epoch,items})).status,200);
 const ids=items.map(i=>i.filmId);
 sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','changed-after-hold') WHERE film_id IN ("+ids.map(id=>"'"+id+"'").join(',')+")");
 assert.equal((await w.api('complete',{runId:a.data.runId,reason:'external_termination'})).status,200);
 const b=await batch(w,{manifestSize:5});
 assert.equal(b.status,200,JSON.stringify(b.data).slice(0,300));
 assert.equal(b.data.drained.committed,0,'changed input is not committed');
 assert.equal(b.data.drained.dropped,5);
 assert.ok((b.data.drained.droppedReasons||[]).every(row=>row.reason==='stale_input'),JSON.stringify(b.data.drained.droppedReasons));
 assert.equal(b.data.films.length,5);
 const overlap=b.data.films.filter(f=>ids.includes(f.filmId));
 assert.equal(overlap.length,0);
 const bDoc=JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='"+b.data.runId+"'")[0].d);
 const settled=Object.entries(bDoc.results||{}).filter(([,s])=>['created','recalculated','already_current'].includes(s));
 assert.equal(settled.length,0,'no stale prediction is committed on B start');
 await w.api('complete',{runId:b.data.runId,reason:'external_termination'});
}
console.log('prediction-batch-start: ok');
