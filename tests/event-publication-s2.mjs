// AIR-716 S2: durable admission and delivery for the catalog enrichment tick and the canonical producer outcome.
// Offline: scratch SQLite through the real migrations, an in-memory bucket, no production read or write.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Publication from '../src/event-publication.js';
import * as W from '../src/catalog-enrichment-workflow.js';
import * as S from '../src/catalog-enrichment-store.js';
import * as Chain from '../src/canonical-producer-chain.js';
import * as Store from '../src/canonical-producer-store.js';
import * as Events from '../src/canonical-producer-events.js';
import * as Posters from '../src/catalog-poster-weekly.js';

// The worker bundle puts these in one scope; the modules under test call them as globals.
for(const name of ['admittedPubMode','commitPublishedPayload','indexPublishedEvent','readPublicationSchema','publicationAdmits'])globalThis[name]=Publication[name];

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-pub-s2-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const T='2026-11-26T10:00:00.000Z',HOUR=3600000;
let n=0;
function world(){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 sqlite(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;");
 return file;
}
const objects=new Map();let etag=1,failPuts=0,lostReplies=0;
const bucket={
 async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>structuredClone(objects.get(key).body),text:async()=>JSON.stringify(objects.get(key).body)}:null;},
 async head(key){return objects.has(key)?{etag:String(objects.get(key).etag)}:null;},
 async put(key,body,options={}){
  if(failPuts>0&&String(key).startsWith('events/')){failPuts--;throw new Error('r2 down');}
  const current=objects.get(key);
  if(options.onlyIf?.etagDoesNotMatch==='*'&&current)return null;
  if(options.onlyIf?.etagMatches&&(!current||String(current.etag)!==String(options.onlyIf.etagMatches)))return null;
  objects.set(key,{etag:++etag,body:JSON.parse(typeof body==='string'?body:Buffer.from(body).toString())});
  if(lostReplies>0&&String(key).startsWith('events/')){lostReplies--;throw new Error('lost reply');}
  return {etag:String(etag)};
 },
};
let failInserts=0;
function withFaults(db){
 const real=db.prepare.bind(db);
 db.prepare=sql=>{
  const statement=real(sql);
  const insert=/^\s*INSERT\s+INTO\s+event_publication/i.test(sql);
  const bind=statement.bind.bind(statement);
  statement.bind=function(...args){
   const bound=bind(...args);
   if(insert){const run=bound.run.bind(bound);bound.run=async function(){if(failInserts>0){failInserts--;throw new Error('d1 down');}return run.apply(this,arguments);};}
   return bound;
  };
  return statement;
 };
 return db;
}
const pubRow=(file,id)=>rows(file,"SELECT seq,type,occurred_at,payload_key FROM event_publication WHERE id='"+id+"'")[0];
const pubObject=id=>objects.get('events/pub/'+id+'.json')?.body;
const legacyObject=id=>[...objects.keys()].some(key=>key.startsWith('events/items/')&&key.endsWith('-'+id+'.json'));

// ---- catalog enrichment tick: the real drain admits the mode, deliverTicks owes it until the index row reads back ----
const res=(status,body='')=>({status,ok:status>=200&&status<300,headers:{get:()=>null},text:async()=>body,body:null});
const mockStep=()=>({do:async(name,fn)=>fn(),waitForEvent:async()=>{throw new Error('timeout');},sleep:async()=>{}});
async function tickWorld(flag){
 objects.clear();
 const file=world();
 sqlite(file,`INSERT INTO catalog_enrichment_control VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`);
 const env={DB:withFaults(d1Standin(file)),BUCKET:bucket,CATALOG_ENRICHMENT_WORKFLOW:{create:async()=>{},get:async()=>({sendEvent:async()=>{}})}};
 if(flag)env.EVENTS_PUBLICATION=flag;
 let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
 const out=await W.run(env,{instance:'ce-00000001'},mockStep(),{tools:{},fetchImpl:async()=>res(500),clock});
 return {file,env,out};
}
const tickState=file=>rows(file,'SELECT tick_id,state,pub_mode,delivered_at,delivery_attempts FROM catalog_enrichment_tick ORDER BY tick_id')[0];
const delivery=(env,ms)=>S.deliverTicks(env,{nowMs:Date.parse(T)+ms});
{
 // R2 put failure: the first delivery inside the Workflow fails, the frozen mode stays 2 and nothing is indexed or acknowledged.
 failPuts=1;
 const {file,env,out}=await tickWorld('on');
 assert.equal(out.stop,'idle');
 let tick=tickState(file);
 assert.equal(tick.pub_mode,2,'the mode is frozen on the row when the tick starts');
 assert.equal(tick.delivered_at,null,'a failed put is not acknowledged');
 assert.equal(pubObject('ce-00000001-0'),undefined);assert.equal(pubRow(file,'ce-00000001-0'),undefined,'no index row without the payload');
 // The flag is turned off before the retry: the frozen row still delivers as pub 2.
 env.EVENTS_PUBLICATION='off';
 // D1 insert failure after the payload is stored: the row stays owed, the payload is kept.
 failInserts=1;
 let stats=await delivery(env,3*HOUR);
 assert.deepEqual([stats.delivered,stats.failed],[0,1]);
 tick=tickState(file);
 assert.equal(tick.delivered_at,null,'an insert failure leaves the tick owed');
 assert.equal(pubObject('ce-00000001-0').pub,2);assert.equal(pubRow(file,'ce-00000001-0'),undefined);
 assert.equal(legacyObject('ce-00000001-0'),false,'no legacy twin is written for a frozen row');
 // Lost reply on a repeat put and then the insert succeeds: one row, one seq.
 stats=await delivery(env,6*HOUR);
 assert.equal(stats.delivered,1);
 const first=pubRow(file,'ce-00000001-0');
 assert.equal(first.type,'catalog_enrichment');assert.equal(first.payload_key,'events/pub/ce-00000001-0.json');
 assert.equal(tickState(file).delivered_at!==null,true);
 assert.equal(first.occurred_at,pubObject('ce-00000001-0').at,'the occurrence is the stored event time');
 // Replay of a delivered tick writes nothing and keeps the seq.
 assert.equal((await delivery(env,9*HOUR)).taken,0);
 assert.equal(pubRow(file,'ce-00000001-0').seq,first.seq);
}
{
 // Lost reply: the put stores the object and then throws. The tick stays owed with the object kept and no index row.
 lostReplies=1;
 const {file,env}=await tickWorld('on');
 assert.ok(pubObject('ce-00000001-0'),'the payload landed although the reply was lost');
 assert.equal(tickState(file).delivered_at,null,'a lost reply is not an acknowledgement');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,0,'no index row before the retry reads the object');
 const stats=await delivery(env,3*HOUR);
 assert.equal(stats.delivered,1);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,1,'one index row after the retry');
 assert.equal(tickState(file).delivered_at!==null,true);
}
{
 // Flag off at start: the row is legacy and keeps events/items/ whatever the flag says later.
 const {file,env}=await tickWorld('off');
 assert.equal(tickState(file).pub_mode,null);
 assert.equal(tickState(file).delivered_at!==null,true);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,0);
 assert.equal(legacyObject('ce-00000001-0'),true);assert.equal(pubObject('ce-00000001-0'),undefined);
 env.EVENTS_PUBLICATION='on';
 assert.equal((await delivery(env,9*HOUR)).taken,0,'turning the flag on never re-delivers or re-modes a legacy row');
}
console.log('tick ok');

// ---- canonical producer outcome: completeChain admits the mode in the same batch, drainOutcomes owes it until the index row reads back ----
const AT='2026-11-25T08:00:00.000Z',T0=Date.parse(AT),P='run-p',SHA='a'.repeat(64);
const iso=ms=>new Date(ms).toISOString();
async function producerWorld(flag){
 objects.clear();
 const file=world();
 sqlite(file,"INSERT OR IGNORE INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('"+P+"','published','"+AT+"','"+SHA+"','"+AT+"');UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation=10 WHERE id=1;");
 const env={DB:withFaults(d1Standin(file)),BUCKET:bucket,PRODUCER_WORKFLOW:{create:async()=>{}}};
 if(flag)env.EVENTS_PUBLICATION=flag;
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:10,at:AT,nowMs:T0});
 const nonce='bbbbbbbb-0000-0000-0000-000000000000';
 const owned=await Chain.claimChain(env,{programmeRunId:P,epoch:launched.chain.owner_epoch,instanceId:launched.chain.owner_instance,nonce,generation:10,revision:launched.chain.revision,at:AT,nowMs:T0});
 const fence={kind:'chain',programmeRunId:P,epoch:owned.chain.owner_epoch,nonce,inputGeneration:10,revision:owned.chain.revision,outcomes:true};
 env.producerFence={...fence,outcomes:false};
 await Store.openEpgRun(env,{runKey:'epg:run-p:10',sourceGeneration:'run-p:10',fingerprint:SHA,units:[],at:AT});
 const passedAt=iso(T0+5*60000);
 sqlite(file,"UPDATE canonical_producer_run SET pass_state='passed',applied_generation=source_generation,open_at_completion=0,completed_at='"+passedAt+"',updated_at='"+passedAt+"',revision=revision+1 WHERE run_key='epg:run-p:10'");
 fence.revision=rows(file,"SELECT revision FROM canonical_producer_chain WHERE programme_run_id='"+P+"'")[0].revision;
 await Chain.completeChain(env,{fence,revision:fence.revision,at:iso(T0+40*60000)});
 delete env.producerFence;
 return {file,env};
}
const outcome=file=>rows(file,'SELECT id,state,pub_mode,attempts,next_attempt_at,delivered_at FROM canonical_producer_outcome')[0];
{
 const {file,env}=await producerWorld('on');
 let row=outcome(file);
 assert.equal(row.pub_mode,2,'the pass batch froze the mode on the outcome row');
 assert.equal(row.state,'pending');
 // R2 put failure: the row moves one hour back, nothing is indexed.
 failPuts=1;
 let stats=await Events.drainOutcomes(env,{nowMs:T0+HOUR});
 assert.deepEqual([stats.taken,stats.delivered,stats.failed],[1,0,1]);
 row=outcome(file);assert.equal(row.state,'pending');assert.equal(row.attempts,1);
 assert.equal(pubObject(row.id),undefined);assert.equal(pubRow(file,row.id),undefined);
 // The flag goes off; a D1 insert failure after the payload leaves the row owed with the object kept.
 env.EVENTS_PUBLICATION='off';
 failInserts=1;
 stats=await Events.drainOutcomes(env,{nowMs:T0+2*HOUR+60000});
 assert.deepEqual([stats.delivered,stats.failed],[0,1]);
 row=outcome(file);assert.equal(row.state,'pending');assert.equal(row.attempts,2);
 assert.equal(pubObject(row.id).pub,2);assert.equal(pubRow(file,row.id),undefined);assert.equal(legacyObject(row.id),false);
 // Recovery: the next drain reads the object, inserts one row and acknowledges.
 stats=await Events.drainOutcomes(env,{nowMs:T0+4*HOUR+120000});
 assert.deepEqual([stats.delivered,stats.failed],[1,0]);
 row=outcome(file);assert.equal(row.state,'delivered');
 const indexed=pubRow(file,row.id);
 assert.equal(indexed.type,'canonical_producer');assert.equal(indexed.payload_key,'events/pub/'+row.id+'.json');
 assert.equal(indexed.occurred_at,pubObject(row.id).at,'the occurrence does not move');
 assert.equal((await Events.drainOutcomes(env,{nowMs:T0+8*HOUR})).taken,0,'a delivered outcome is not taken again');
 assert.equal(pubRow(file,row.id).seq,indexed.seq);
}
{
 // Flag off at the pass: the outcome is legacy and stays events/items/ after the flag is turned on.
 const {file,env}=await producerWorld('off');
 const row=outcome(file);
 assert.equal(row.pub_mode,null);
 env.EVENTS_PUBLICATION='on';
 assert.equal((await Events.drainOutcomes(env,{nowMs:T0+HOUR})).delivered,1);
 assert.equal(legacyObject(row.id),true);assert.equal(pubObject(row.id),undefined);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,0);
}
console.log('producer ok');

// ---- weekly poster report: W.run admits pub:2 into the R2 checkpoint outbox entry, deliver owes it until the index row reads back ----
// Only the shared poster core is a stand-in (nothing due); the checkpoint, the outbox, the admission and the delivery are the real module.
globalThis.catalogPosterRun=async()=>({status:200,payload:{done:true}});
const NOW=Date.parse('2026-11-30T10:00:00.000Z');
const POSTER_ID='catalog_posters-2026-11-29-final';
const checkpoint=()=>objects.get(Posters.CHECKPOINT_KEY)?.body;
const outboxEntry=()=>checkpoint()?.outbox?.find(entry=>entry.id===POSTER_ID);
function posterWorld(flag){
 objects.clear();
 const file=world();
 const env={DB:withFaults(d1Standin(file)),BUCKET:bucket};
 if(flag)env.EVENTS_PUBLICATION=flag;
 return {file,env};
}
{
 const {file,env}=posterWorld('on');
 // R2 put failure on the first delivery: the entry is frozen pub 2 and stays owed.
 failPuts=1;
 await Posters.run(env,{now:NOW});
 let entry=outboxEntry();
 assert.equal(entry.pub,2,'the outbox entry is admitted as pub 2 when it is written');
 assert.equal(entry.deliveredAt,null,'a failed put is not acknowledged');
 assert.equal(pubObject(POSTER_ID),undefined);assert.equal(pubRow(file,POSTER_ID),undefined);
 // The flag is turned off: the next firing still delivers the frozen entry as pub 2, and a D1 insert failure leaves it owed with the payload kept.
 env.EVENTS_PUBLICATION='off';
 failInserts=1;
 await Posters.run(env,{now:NOW+HOUR});
 entry=outboxEntry();
 assert.equal(entry.deliveredAt,null,'an insert failure leaves the entry owed');
 assert.equal(pubObject(POSTER_ID).pub,2);assert.equal(pubRow(file,POSTER_ID),undefined);assert.equal(legacyObject(POSTER_ID),false);
 // Recovery: the object is read, one row is inserted and the entry is acknowledged.
 await Posters.run(env,{now:NOW+2*HOUR});
 entry=outboxEntry();
 assert.notEqual(entry.deliveredAt,null);
 const indexed=pubRow(file,POSTER_ID);
 assert.equal(indexed.type,'catalog_posters');assert.equal(indexed.payload_key,'events/pub/'+POSTER_ID+'.json');
 assert.equal(indexed.occurred_at,pubObject(POSTER_ID).at,'the occurrence does not move');
 // Replay of a delivered entry: no second row, same seq.
 await Posters.run(env,{now:NOW+3*HOUR});
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,1);
 assert.equal(pubRow(file,POSTER_ID).seq,indexed.seq);
}
{
 // Lost reply: the put stores the object and throws. The entry stays owed, the next firing indexes it once.
 const {file,env}=posterWorld('on');
 lostReplies=1;
 await Posters.run(env,{now:NOW});
 assert.ok(pubObject(POSTER_ID));assert.equal(outboxEntry().deliveredAt,null);assert.equal(pubRow(file,POSTER_ID),undefined);
 await Posters.run(env,{now:NOW+HOUR});
 assert.notEqual(outboxEntry().deliveredAt,null);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,1);
}
{
 // Flag off when the entry is written: legacy forever, even when the flag is turned on before delivery would retry.
 const {file,env}=posterWorld('off');
 await Posters.run(env,{now:NOW});
 const entry=outboxEntry();
 assert.equal(entry.pub,undefined);assert.notEqual(entry.deliveredAt,null);
 assert.equal(legacyObject(POSTER_ID),true);assert.equal(pubObject(POSTER_ID),undefined);
 env.EVENTS_PUBLICATION='on';
 await Posters.run(env,{now:NOW+HOUR});
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,0);
}
console.log('posters ok');

// ---- taste profile: PUT /api/enrichment/profile writes the version record with the mode frozen, ensureTasteProfileEvent owes the event until the index row reads back ----
const tasteCtx=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
vm.runInContext(['src/domain/film-person.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js'].map(file=>fs.readFileSync(file,'utf8')).join('\n'),tasteCtx);
vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,''),tasteCtx);
for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),tasteCtx);
const profile={ratingScale:'Letterboxd half-star steps',positiveSignals:['Good plans'],negativeSignals:['Stupid choices'],characterLogic:'Characters reason clearly',pace:'Prefer momentum',payoffEnding:'Payoff matters',genrePreferences:'Mysteries welcome',comedyPreferences:'Smart humor',horrorPreferences:'Rules matter',scifiAdventurePreferences:'Concept driven',actionPreferences:'Readable action',anchorFilms:[],hardSkips:['Gross-out'],calibration:'Be calibrated'};
const TASTE_ID='taste-profile-1';
async function putProfile(env,version=1){
 const response=await tasteCtx.worker.fetch(new Request('https://site.example/api/enrichment/profile',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({schemaVersion:1,version,profile})}),env);
 return {status:response.status,data:await response.json()};
}
function tasteWorld(flag){
 objects.clear();
 const file=world();
 const env={DB:withFaults(d1Standin(file)),BUCKET:bucket,TMDB_REQUEST_INTERVAL_MS:0};
 if(flag)env.EVENTS_PUBLICATION=flag;
 return {file,env};
}
const versionRecord=()=>objects.get('enrichment/profile/versions/1.json')?.body;
{
 const {file,env}=tasteWorld('on');
 // R2 put failure on the event: current.json moves, the response says the event is not recorded, nothing is indexed.
 failPuts=1;
 let r=await putProfile(env);
 assert.equal(r.status,200);assert.equal(r.data.publicationEvent?.recorded,false,'the response admits the event is owed');
 assert.equal(versionRecord().publicationMode,2,'the mode is frozen on the committed version record');
 assert.equal(pubObject(TASTE_ID),undefined);assert.equal(pubRow(file,TASTE_ID),undefined);
 // The flag goes off, then a D1 insert failure on the replay: the payload is kept, no row, still owed.
 env.EVENTS_PUBLICATION='off';
 failInserts=1;
 r=await putProfile(env);
 assert.equal(r.status,409);assert.equal(r.data.code,'version_not_increasing');
 assert.equal(pubObject(TASTE_ID).pub,2);assert.equal(pubRow(file,TASTE_ID),undefined);assert.equal(legacyObject(TASTE_ID),false);
 // Recovery: the same publication again indexes it once.
 r=await putProfile(env);
 assert.equal(r.status,409);
 const indexed=pubRow(file,TASTE_ID);
 assert.equal(indexed.type,'taste_profile');assert.equal(indexed.payload_key,'events/pub/'+TASTE_ID+'.json');
 assert.equal(indexed.occurred_at,versionRecord().updatedAt,'the occurrence is the committed version time');
 assert.equal(pubObject(TASTE_ID).at,versionRecord().updatedAt);
 await putProfile(env);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,1);
 assert.equal(pubRow(file,TASTE_ID).seq,indexed.seq,'a replay keeps the seq');
}
{
 // Lost reply: the object is stored and the put throws; the replay indexes it once.
 const {file,env}=tasteWorld('on');
 lostReplies=1;
 const r=await putProfile(env);
 assert.equal(r.data.publicationEvent?.recorded,false);
 assert.ok(pubObject(TASTE_ID));assert.equal(pubRow(file,TASTE_ID),undefined);
 await putProfile(env);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,1);
}
{
 // Flag off at publication: legacy for the life of the version, even when the flag is turned on before the replay.
 const {file,env}=tasteWorld('off');
 const r=await putProfile(env);
 assert.equal(r.status,200);assert.equal(versionRecord().publicationMode,undefined);
 assert.equal(legacyObject(TASTE_ID),true);assert.equal(pubObject(TASTE_ID),undefined);
 env.EVENTS_PUBLICATION='on';
 await putProfile(env);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM event_publication')[0].n,0);
}
console.log('taste ok');
