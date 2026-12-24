// AIR-787 review of PR 1409 (P1.1, P1.2): the taste_profile D1 visibility adapter against the ACTUAL committed producer output and the actual archive replay.
// Offline: the real `PUT /api/enrichment/profile` publisher (src/enrichment.js in a vm, R2 pointer mode and the deployed D1 pointer mode), the REAL migrations on scratch sqlite, the REAL shared publisher,
// reader and history import. The Worker is not wired and its publication behaviour is not changed: the adapter only READS the pointer the producer wrote.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import {webcrypto} from 'node:crypto';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {memorySource,putLegacy,world as importWorld} from './event-history-import-lib.mjs';
import * as Import from '../src/event-history-import.js';
import * as Store from '../src/event-record-store.js';
import * as Publication from '../src/event-publication.js';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PredictionAux from '../src/prediction-aux-d1.js';
import * as T from '../src/taste-profile-event-d1.js';
import {readOwedCensus} from '../src/events-owed-census.js';

for(const name of ['admittedPubMode','commitPublishedPayload','indexPublishedEvent','readPublicationSchema','publicationAdmits'])globalThis[name]=Publication[name];
const count=(file,where='1=1')=>Number(sql(file,`SELECT count(*) AS n FROM event_record WHERE ${where}`)[0].n);
const events=file=>sql(file,'SELECT seq,id,origin,sort_key,gen,rev,rev_digest,occurred_at,details,child_count FROM event_record ORDER BY seq');

// ---- the producer: the real PUT in a vm, an in-memory bucket, optionally the D1 pointer ------------------------------------------------------------------------------------------------------------------------
const objects=new Map();let etag=1;
const bucket={
 async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>structuredClone(objects.get(key).body),text:async()=>JSON.stringify(objects.get(key).body)}:null;},
 async head(key){return objects.has(key)?{etag:String(objects.get(key).etag)}:null;},
 async put(key,body,options={}){
  const current=objects.get(key);
  if(options.onlyIf?.etagDoesNotMatch==='*'&&current)return null;
  if(options.onlyIf?.etagMatches&&(!current||String(current.etag)!==String(options.onlyIf.etagMatches)))return null;
  objects.set(key,{etag:++etag,body:JSON.parse(typeof body==='string'?body:Buffer.from(body).toString())});
  return {etag:String(etag)};
 },
};
function makeCtx(withD1){
 const ctx=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console,...(withD1?{PredictionD1,PredictionAux}:{})});
 vm.runInContext(['src/domain/film-person.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js'].map(file=>fs.readFileSync(file,'utf8')).join('\n'),ctx);
 vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,''),ctx);
 for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),ctx);
 return ctx;
}
const ctxs={r2:makeCtx(false),d1:makeCtx(true)};
const profile={ratingScale:'Letterboxd half-star steps',positiveSignals:['Good plans'],negativeSignals:['Stupid choices'],characterLogic:'Characters reason clearly',pace:'Prefer momentum',payoffEnding:'Payoff matters',genrePreferences:'Mysteries welcome',comedyPreferences:'Smart humor',horrorPreferences:'Atmosphere',scifiAdventurePreferences:'Ideas',actionPreferences:'Clear geography',anchorFilms:[{title:'Heat',rating:4.5,reason:'Craft'}],hardSkips:['Torture'],calibration:'Use the full scale'};
async function put(env,mode,body){
 const response=await ctxs[mode].worker.fetch(new Request('https://site.example/api/enrichment/profile',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({schemaVersion:1,profile,...body})}),env);
 return {status:response.status,data:await response.json()};
}
// A scratch world: the Events marker is still `r2` while the legacy producer publishes (its own journal put), then the marker is flipped for the adapter, exactly the order of the later switch.
function producerWorld(mode){
 objects.clear();
 const file=migrated();
 if(mode==='d1')sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 return {file,env:{DB:d1Standin(file),BUCKET:bucket,TMDB_REQUEST_INTERVAL_MS:0}};
}
// The live reader of each pointer mode: what the pointer serves now.
const liveReader=mode=>mode==='r2'?async env=>{const object=await env.BUCKET.get('enrichment/profile/current.json');return object?await object.json():null;}:async env=>(await PredictionD1.openProfile(env)).value;

for(const mode of ['r2','d1']){
 const {file,env}=producerWorld(mode);
 const readLive=liveReader(mode);
 const first=await put(env,mode,{version:1});assert.equal(first.status,200,mode+' v1 '+JSON.stringify(first.data));
 const second=await put(env,mode,{version:2,profile:{...profile,calibration:'Changed calibration'},changeImpact:{impactSchemaVersion:1,from:{version:1,profileHash:first.data.profileHash},scope:'global',changedFields:['calibration'],selectors:[]}});assert.equal(second.status,200,mode+' v2 '+JSON.stringify(second.data));
 const live=await readLive(env);
 assert.equal(live.version,2,mode+': the pointer serves the committed v2');
 assert.equal(live.tasteProfileEventExpected,true,mode+': the producer wrote the marker on the version it committed');
 assert.ok(Array.isArray(live.lineage),mode+': the pointer carries the lineage');
 switchEventsToD1(file);

 // ACTUAL producer output -> the adapter: the Event is the legacy derivation of the live record, byte for byte
 const out=await T.publishTasteProfileEvent(env,live,{readLive});
 assert.equal(out.recorded,true,mode+' '+JSON.stringify(out));assert.equal(out.outcome,'published');
 const stored=events(file);
 assert.equal(stored.length,1);assert.equal(stored[0].id,'taste-profile-2');assert.equal(stored[0].occurred_at,live.updatedAt);
 const legacy=T.legacyEventOf(live);
 assert.deepEqual(JSON.parse(stored[0].details),{changedFields:['calibration'],fromVersion:1,scope:'global',toVersion:2});
 assert.equal(legacy.fromVersion,1);assert.equal(legacy.scope,'global');
 assert.ok(!/profileHash|SECRET|Letterboxd half-star/.test(stored[0].details),'no profile content');

 // a stale or forged snapshot (same version and hash, different Event-bearing fields) cannot change the Event: the live record wins
 const {file:f2,env:e2}=producerWorld(mode);
 await put(e2,mode,{version:1});await put(e2,mode,{version:2,profile:{...profile,calibration:'Changed calibration'},changeImpact:{impactSchemaVersion:1,from:{version:1,profileHash:first.data.profileHash},scope:'global',changedFields:['calibration'],selectors:[]}});
 switchEventsToD1(f2);
 const liveHere=await liveReader(mode)(e2);
 const forged={...liveHere,updatedAt:'2020-01-01T00:00:00.000Z',changeImpact:{scope:'global',changedFields:['pace']},lineage:[{version:7},{version:2}]};
 const forgedOut=await T.publishTasteProfileEvent(e2,forged,{readLive:liveReader(mode)});
 assert.equal(forgedOut.recorded,true);assert.equal(forgedOut.snapshotDiffered,true,mode+': the difference is reported');
 const forgedRow=events(f2)[0];
 assert.deepEqual([forgedRow.occurred_at,JSON.parse(forgedRow.details)],[liveHere.updatedAt,{changedFields:['calibration'],fromVersion:1,scope:'global',toVersion:2}],mode+': only the live body made the Event');
 assert.equal(count(f2),1);

 // same version and hash, but the LIVE version is historical (no marker): the supplied snapshot's marker cannot make it owed
 const {file:f3,env:e3}=producerWorld(mode);
 await put(e3,mode,{version:1});
 switchEventsToD1(f3);
 const real=await liveReader(mode)(e3);
 const historical={...real};delete historical.tasteProfileEventExpected;
 if(mode==='r2')objects.set('enrichment/profile/current.json',{etag:++etag,body:historical});
 const stale=mode==='r2'?real:{...real};
 const liveHistorical=mode==='r2'?liveReader('r2'):async()=>historical;   // the D1 body of a historical version is an R2 record without the marker
 const notOwed=await T.publishTasteProfileEvent(e3,stale,{readLive:liveHistorical});
 assert.deepEqual([notOwed.recorded,notOwed.outcome,notOwed.reason],[false,'not_owed','taste_event_not_expected'],mode);
 assert.equal(count(f3),0,mode+': no Event for a version the live record does not owe');
}

// ---- AIR-1108: a version that changed no content owes no Event: the legacy producer, the D1 adapter and the owed census agree --------------------------------------------------------------------
for(const mode of ['r2','d1']){
 const {file,env}=producerWorld(mode);
 const first=await put(env,mode,{version:1});
 const before=[...objects.keys()].filter(key=>key.startsWith('events/')).length;
 const request={version:2,changeImpact:{impactSchemaVersion:1,from:{version:1,profileHash:first.data.profileHash},scope:'identity',changedFields:[],selectors:[]}};
 const second=await put(env,mode,request);assert.equal(second.status,200);assert.ok(!('publicationEvent' in second.data),'not reported as a failed write');
 await put(env,mode,request);
 assert.equal([...objects.keys()].filter(key=>key.startsWith('events/')).length,before,mode+': no journal Event, the replay included');
 assert.equal((await readOwedCensus(env)).carriers.taste_owed.count,0,mode+': nothing is owed before the switch');
 switchEventsToD1(file);
 const out=await T.publishTasteProfileEvent(env,await liveReader(mode)(env),{readLive:liveReader(mode)});
 assert.deepEqual([out.recorded,out.outcome,out.reason],[false,'not_owed','taste_event_no_change'],mode);
 assert.equal((await readOwedCensus(env)).carriers.taste_owed.count,0,mode+': nothing is owed after the switch');
}

// ---- live pointer states: legitimate absence, replacement, unreadable and inconsistent are distinct -------------------------------------------------------------------------------------------------------------
{
 const {file,env}=producerWorld('r2');
 await put(env,'r2',{version:1});switchEventsToD1(file);
 const live=await liveReader('r2')(env);
 const run=reader=>T.publishTasteProfileEvent(env,live,{readLive:reader});
 assert.equal((await run(async()=>null)).outcome,'superseded');
 assert.equal((await run(async()=>({...live,version:2}))).reason,'taste_event_not_current');
 assert.equal((await run(async()=>{throw new Error('r2 down');})).reason,'taste_event_pointer_unreadable');
 for(const junk of ['text',[],{},{version:'1',profileHash:'x'},{version:0,profileHash:'x'},{version:1}])assert.equal((await run(async()=>junk)).reason,'taste_event_pointer_inconsistent',JSON.stringify(junk));
 assert.equal(count(file),0);
 // never throws, whatever the snapshot
 for(const bad of [null,undefined,'x',{},{version:1}])assert.equal((await T.publishTasteProfileEvent(env,bad,{readLive:liveReader('r2')})).recorded,false);
 // exact-body-only success: a publisher that answers visible while a DIFFERENT body is stored is not an acknowledgement
 const forged=await T.publishTasteProfileEvent(env,live,{readLive:liveReader('r2'),ports:{publish:async()=>({visible:true,id:'taste-profile-1',outcome:'replayed'}),read:async()=>({row:{gen:'other',rev_digest:'other'}})}});
 assert.deepEqual([forged.recorded,forged.reason],[false,'event_identity_conflict']);
 assert.equal(count(file),0);
}

// ---- the sizing evidence uses the real validated impact builder: the bound on changedFields is the profile's own field set, the first version has none -----------------------------------------------------------------
{
 const ctx=ctxs.r2;
 const fields=vm.runInContext('Object.keys(PROFILE_FIELD_RULES)',ctx);
 assert.ok(fields.length>=10&&fields.length<=20,'the validated impact builder allows only the profile\'s own fields: '+fields.length);
 const {env}=producerWorld('r2');
 await put(env,'r2',{version:1});
 assert.equal(T.legacyEventOf(await liveReader('r2')(env)).changedFields.length,0,'the first version has no changedFields');
 const real=T.measureTasteProfileEvent({version:3,updatedAt:'2026-12-09T10:00:00.000Z',tasteProfileEventExpected:true,changeImpact:{scope:'global',changedFields:fields},lineage:[{version:2},{version:3}]});
 assert.equal(real.fits,true);assert.equal(real.fields,fields.length);assert.ok(real.detailsBytes<2000,'every allowed field name together is far below the inline bound: '+real.detailsBytes);
 const over=T.measureTasteProfileEvent({version:3,updatedAt:'2026-12-09T10:00:00.000Z',tasteProfileEventExpected:true,changeImpact:{scope:'global',changedFields:Array.from({length:3000},(_,i)=>'x'.repeat(40)+i)},lineage:[]});
 assert.deepEqual([over.fits,over.code,over.detailsBytes],[false,'event_inline_bound_exceeded',undefined],'an oversize input returns the refusal code, not its measured bytes');
}

// ---- P1.2: the actual archive replay: a frozen legacy taste_profile payload imported at r2, the marker flipped, the adapter run for that still-current version ---------------------------------------------------------
{
 const iw=importWorld({source:memorySource({pageSize:5})});
 const current={version:3,schemaVersion:1,updatedAt:'2026-12-01T09:00:00.456Z',profileHash:'h3',tasteProfileEventExpected:true,changeImpact:{scope:'selective',changedFields:['horrorPreferences']},lineage:[{version:2},{version:3}]};
 const frozen=T.legacyEventOf(current);
 putLegacy(iw.source,frozen);
 assert.equal((await Import.listingPass(iw.env,iw.source)).state,'complete');
 await Import.readPass(iw.env,iw.source);
 assert.equal((await Import.applyPass(iw.env,iw.source)).imported,1);
 const before=events(iw.file);
 assert.equal(before.length,1);assert.equal(before[0].origin,'archive');
 switchEventsToD1(iw.file);                      // only the scratch marker flips
 const env={DB:iw.env.DB};
 const out=await T.publishTasteProfileEvent(env,current,{readLive:async()=>current});
 assert.deepEqual([out.recorded,out.outcome],[true,'already_visible'],JSON.stringify(out));
 assert.deepEqual(events(iw.file),before,'one retained archive Event: same seq, sort_key, gen and rev, no new announcement');
 // a second run is the same proven no-op
 assert.equal((await T.publishTasteProfileEvent(env,current,{readLive:async()=>current})).outcome,'already_visible');
 assert.deepEqual(events(iw.file),before);
}

// ---- P1.2: a corrupt or partial stored parent is refused and never rewritten ---------------------------------------------------------------------------------------------------------------------------------------------
{
 const current={version:4,schemaVersion:1,updatedAt:'2026-12-02T09:00:00.000Z',profileHash:'h4',tasteProfileEventExpected:true,changeImpact:{scope:'global',changedFields:['pace']},lineage:[{version:3},{version:4}]};
 const input=T.tasteProfileEventInput(current).input;
 const gen=await Store.admissionDigest(input);
 const at=input.occurredAt,key=String(9999999999999-Date.parse(at)).padStart(13,'0')+'1'+input.id;
 const seed=(file,details,children,rev=0)=>{
  const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count,source_count) VALUES (70,'${input.id}','taste_profile','archive',0,'${at}','${at}','${key}','${gen}',${rev},'${gen}','${details}',${children},0)`,encoding:'utf8',maxBuffer:1<<26});
  if(r.status!==0)throw new Error(r.stderr);
 };
 for(const [label,details,children] of [['count-complete, digest-inconsistent body','{"scope":"selective"}',0],['partial parent (children missing, schema intact)',JSON.stringify(input.details),3]]){
  const file=migrated();switchEventsToD1(file);
  seed(file,details,children);
  const before=events(file);
  const out=await T.publishTasteProfileEvent({DB:d1Standin(file)},current,{readLive:async()=>current});
  assert.equal(out.recorded,false,label+': '+JSON.stringify(out));
  assert.ok(['event_record_inconsistent','event_record_incomplete'].includes(out.reason),label+': '+out.reason);
  assert.equal(out.retryable,false,label+': needs an operator, not a retry');
  assert.deepEqual(events(file),before,label+': the parent is neither rewritten nor duplicated');
 }
}
console.log('taste-profile-event-d1-producer: ok');
