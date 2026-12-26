// AIR-1192: the owner switch of the taste profile to its D1 records (migration 0064). Real Worker code on a D1 stand-in and an in-memory R2; offline.
import assert from 'node:assert/strict';
import {flowWorld,sql,onceOnWrite} from './prediction-d1-flow-lib.mjs';
import * as PredictionD1 from '../src/prediction-d1.js';
import {createFilmPredictionRepository} from '../src/film-prediction-repository.js';
import {readOwedCensus} from '../src/events-owed-census.js';
import {tasteProfileStoreOperator} from '../src/taste-profile-store-operator.js';

const PROFILE={ratingScale:'Half stars',positiveSignals:['Good plans'],negativeSignals:['Stupid choices'],characterLogic:'Characters reason clearly',pace:'Prefer momentum',payoffEnding:'Payoff matters',genrePreferences:'Mysteries welcome',comedyPreferences:'Smart humor',horrorPreferences:'Rules matter',scifiAdventurePreferences:'Concept driven',actionPreferences:'Readable action',anchorFilms:[{title:'Example',rating:4.5,reason:'Clever'}],hardSkips:['Gross-out'],calibration:'Be calibrated'};
const world=async()=>{
 const w=await flowWorld({films:3});
 const reads=[],puts=[],get=w.env.BUCKET.get,put=w.env.BUCKET.put;
 w.env.BUCKET.get=async(key,...rest)=>{if(key.startsWith('enrichment/profile/'))reads.push(key);return get(key,...rest);};
 w.env.BUCKET.put=async(key,...rest)=>{if(key.startsWith('enrichment/profile/'))puts.push(key);return put(key,...rest);};
 const call=async(method,body)=>{const r=await w.ctx.worker.fetch(new Request('https://site.example/api/enrichment/profile',{method,headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}),w.env);return {status:r.status,data:await r.json()};};
 const publish=async(version,change)=>{
  const current=(await call('GET')).data;
  const request=changedFields=>({schemaVersion:1,version,profile:{...PROFILE,...change},changeImpact:{impactSchemaVersion:1,from:{version:current.version,profileHash:current.profileHash},scope:'global',changedFields,selectors:[]}});
  const asked=await call('PUT',{...request([]),dryRun:true});
  return call('PUT',request(asked.data.changedFields??[]));
 };
 const operate=async args=>{const out=await tasteProfileStoreOperator(w.env,args);return {status:out.status,data:out.body};};
 const pins=data=>({confirmGo:true,...data.expect});
 return {...w,reads,puts,call,publish,operate,pins};
};
const count=(w,table)=>sql(w.file,'SELECT COUNT(*) AS n FROM '+table)[0].n;

// ---- Before the switch nothing changes: status and dry run write nothing, the legacy store serves. ----
const w=await world();
const published=await w.publish(2,{pace:'Prefer momentum, always'});
assert.equal(published.status,200,JSON.stringify(published.data));
assert.equal((await w.publish(3,{pace:'Momentum first'})).status,200);
const legacy=(await w.call('GET')).data;
assert.equal(legacy.version,3);
const status=await w.operate({mode:'status'});
assert.equal(status.status,200,JSON.stringify(status.data));
assert.equal(status.data.switched,false);
const dry=await w.operate({mode:'dry_run'});
assert.equal(dry.data.outcome,'ready',JSON.stringify(dry.data));
// The fixture's version 1 carries a made-up hash: an older version that cannot be verified is named and left out, never a blocker.
assert.deepEqual([dry.data.toImport,dry.data.historyProblems.map(item=>item.version)],[[2,3],[1]]);
assert.equal(count(w,'prediction_profile_record'),0,'a dry run stores nothing');
assert.equal((await w.operate({mode:'apply',...w.pins(dry.data),confirmGo:false})).status>=400,true);
assert.equal((await w.operate({mode:'apply',...w.pins(dry.data),expectedVersion:1})).status,409);
assert.equal(count(w,'prediction_profile_record'),0);

// ---- Apply, readback: the same profile, from D1 alone. ----
const applied=await w.operate({mode:'apply',...w.pins(dry.data)});
assert.equal(applied.status,200,JSON.stringify(applied.data));
w.reads.length=0;
const after=(await w.call('GET')).data;
assert.deepEqual([after.version,after.profileHash,after.profile,after.lineage],[legacy.version,legacy.profileHash,legacy.profile,legacy.lineage]);
assert.deepEqual(w.reads,[],'no R2 profile read after the switch');
const readback=(await w.operate({mode:'status'})).data;
assert.deepEqual([readback.switched,readback.parity,readback.store.version],[true,true,3],JSON.stringify(readback));
assert.equal(count(w,'prediction_profile_record'),2,'history is imported');

// ---- Rollback while nothing was published on the store returns to the legacy rows; apply again. ----
const back=await w.operate({mode:'rollback',...w.pins((await w.operate({mode:'status'})).data)});
assert.equal(back.status,200,JSON.stringify(back.data));
assert.equal((await w.operate({mode:'status'})).data.switched,false);
assert.equal((await w.call('GET')).data.profileHash,legacy.profileHash);
const again=await w.operate({mode:'apply',...w.pins((await w.operate({mode:'dry_run'})).data)});
assert.equal(again.status,200,JSON.stringify(again.data));
assert.equal(count(w,'prediction_profile_record'),2);

// ---- A publication on the switched store writes D1 only; the runner starts on it; rollback is refused. ----
w.puts.length=0;w.reads.length=0;
const next=await w.publish(4,{pace:'Slow is fine'});
assert.equal(next.status,200,JSON.stringify(next.data));
assert.deepEqual([w.puts,w.reads],[[],[]],'no profile object is written or read');
assert.equal((await w.call('GET')).data.version,4);
assert.equal(sql(w.file,'SELECT version FROM prediction_profile WHERE active=1')[0].version,3,'the legacy row stays as history');
assert.equal((await w.publish(4,{pace:'Other'})).status,409);
const {start}=await w.reconcileAndStart();
assert.equal(start.status,200,JSON.stringify(start.data));
assert.equal(start.data.profile.version,4);
const submit=await w.pair(start.data.runId);
assert.equal(submit.submit.status,200,JSON.stringify(submit.submit.data));
const refused=await w.operate({mode:'rollback',...w.pins((await w.operate({mode:'status'})).data)});
assert.equal(refused.status,409,JSON.stringify(refused.data));
assert.equal((await w.call('GET')).data.version,4);

// ---- A publication whose write fails leaves the previous version active. ----
onceOnWrite(w,/INSERT INTO prediction_profile_record/,()=>{throw new Error('injected');});
await w.publish(5,{pace:'Never lands'}).catch(()=>{});
assert.equal((await w.call('GET')).data.version,4);
assert.equal(sql(w.file,'SELECT COUNT(*) AS n FROM prediction_profile_record WHERE active=1')[0].n,1);

// ---- Two publications validated against one version: the later commit is refused, never overwrites the earlier one. ----
onceOnWrite(w,/INSERT INTO prediction_profile_record/,async()=>{assert.equal((await w.publish(6,{pace:'Won the race'})).status,200);});
const lost=await w.publish(5,{pace:'Lost the race'});
assert.deepEqual([lost.status,lost.data.code],[409,'profile_changed'],JSON.stringify(lost.data));
const winner=(await w.call('GET')).data;
assert.deepEqual([winner.version,winner.profile.pace],[6,'Won the race']);
assert.equal(sql(w.file,'SELECT COUNT(*) AS n FROM prediction_profile_record WHERE version=5')[0].n,0);

// ---- The publication marker stays inside the store: the repository read that feeds the model view does not carry it. ----
assert.match(sql(w.file,'SELECT lineage_json AS l FROM prediction_profile_record WHERE version=6')[0].l,/"publication"/);
const read=await createFilmPredictionRepository(w.db).readProfile(6);
assert.equal(read.state,'present',JSON.stringify(read));
assert.ok(read.lineage.length>1&&read.lineage.every(link=>!('publication' in link)),JSON.stringify(read.lineage));

// ---- The Events census reads the switched store, not the frozen legacy row and its R2 body. ----
w.reads.length=0;
const census=await readOwedCensus(w.env);
assert.notEqual(census.carriers.taste_owed.state,'unknown',JSON.stringify(census.carriers.taste_owed));
assert.deepEqual(w.reads,[],'the census reads no profile object');

console.log('taste profile store switch: ok');
