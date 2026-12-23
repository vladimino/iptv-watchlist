// AIR-870: offline proof of the proposed D1 head of the Discovery archive (docs/reference/data/discovery-archive-head.md).
// The archive objects are produced by the real current writer (bounded commits), the head lives in a populated local
// SQLite copy of the numbered chain with the proposed columns, and the last part runs the real current writer against
// the retired R2 pointer. Nothing here calls Cloudflare, TMDB or production D1.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {withLedgerMode} from './ledger-mode-fixture.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopyOf} from './schema-template.mjs';
import * as Head from './support/discovery-archive-head.mjs';

function makeStore(){
 const records=new Map(),etags=new Map(),puts=[];let revision=0;
 const store={records,etags,puts,onPut:null,
  async get(key){return records.has(key)?{etag:etags.get(key),json:async()=>structuredClone(records.get(key)),arrayBuffer:async()=>new TextEncoder().encode(JSON.stringify(records.get(key))).buffer}:null;},
  async put(key,value,options={}){
   if(store.onPut)await store.onPut(key);
   const c=options.onlyIf;if(c?.etagDoesNotMatch==='*'&&records.has(key)||c?.etagMatches&&c.etagMatches!==etags.get(key))return null;
   records.set(key,JSON.parse(typeof value==='string'?value:new TextDecoder().decode(value)));etags.set(key,String(++revision));puts.push(key);return {etag:etags.get(key)};
  },
  async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key})),truncated:false};},
  set(key,value){records.set(key,structuredClone(value));etags.set(key,String(++revision));},
  clone(){const copy=makeStore();for(const [key,value] of records)copy.set(key,value);return copy;}
 };
 return store;
}
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,setTimeout,ASSETS:{},
 console:{...console,log:()=>{}},fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);for(const file of ['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/continuation.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
const publish=vm.runInContext('publishGenerationWithLedger',context);

const DAY=86400000,BASE=Date.UTC(2026,9,20,12);
// Title i airs on day d while i is inside the sliding window of that day, so every day some titles leave.
const scan=day=>Array.from({length:60},(_,n)=>{const i=day*7+n,start=BASE+day*DAY+(n%12)*3600000,title='Фильм '+i+' ('+(1960+i%40)+')';
 return {key:null,confirmedTmdbId:null,title,rawTitles:[title],normalizedTitle:null,year:1960+i%40,duration:95,description:'Описание '+i,firstAiring:start,lastAiring:start,airings:1,shows:[{channelId:'ch'+(n%5),channel:'Канал '+(n%5),start,end:start+5400000,epgTitle:title}]};});
const runId=day=>'00000000-0000-4000-8000-'+String(day).padStart(12,'0');
async function commit(store,day){
 const id=runId(day),updatedAt=new Date(BASE+day*DAY).toISOString();
 store.set('sync.json',{runId:id,stage:'epg',updatedAt});
 await publish(withLedgerMode({BUCKET:store},'bounded'),id,scan(day),{programmeRunId:id,updatedAt},{'discovered-films.json':{},'programme.json':{runId:id,films:[],updatedAt}});
}
const archiveKeys=store=>[...store.records.keys()].filter(key=>key.startsWith('epg/discovery-archive/')).sort();
const rejects=(promise,code)=>assert.rejects(promise,error=>error.code===code,code);

const bucket=makeStore();
for(let day=0;day<6;day++)await commit(bucket,day);
const pointerId=bucket.records.get(Head.POINTER).manifestId;
assert.ok(archiveKeys(bucket).filter(key=>key.includes('/manifests/')).length>=4,'the real writer built a manifest chain');

// A populated database: the numbered chain, an open d1 marker, a published generation and ledger rows that must survive.
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-archive-head-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority','0012_discovery_seal'];
const file=path.join(root,'head.sqlite');
migratedCopyOf(file,chain);
const db=d1Standin(file);
db.sql("UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+runId(5)+"', generation=41, published_programme_run_id='"+runId(5)+"' WHERE id=1");
db.sql("UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+runId(5)+"', generation=7 WHERE id=1");
db.sql("INSERT INTO discovery_segment (source_key, programme_run_id, residence, r2_key, content_sha256, item_count) VALUES ('archive:imported','"+runId(0)+"','archive',NULL,'"+'0'.repeat(64)+"',0)");
const markerColumns='mode, cutover, programme_run_id, generation, published_programme_run_id';
const before=db.sql('SELECT '+markerColumns+' FROM discovery_authority');
db.sql(Head.PROPOSED_DDL.trim().replace(/;$/,''));
assert.deepEqual(db.sql('SELECT '+markerColumns+' FROM discovery_authority'),before,'additive columns keep the marker row');
assert.deepEqual(await Head.readHead(db),{state:'r2',manifestId:null,sha256:null,revision:0});
assert.throws(()=>db.sql("UPDATE discovery_authority SET archive_manifest_id='x' WHERE id=1"),/CHECK/,'an id without a digest is refused');
await rejects(Head.readVerifiedArchive(db,bucket),'archive_head_not_owned');

// Baseline refuses a missing or unreadable predecessor and leaves the head on R2.
{
 const broken=bucket.clone();broken.records.delete(Head.manifestKey(pointerId));
 await rejects(Head.cutoverStep(db,broken),'archive_manifest_missing');
 const holed=bucket.clone();holed.records.delete(holed.records.get(Head.manifestKey(pointerId)).segments.find(entry=>entry.object).object);
 await rejects(Head.cutoverStep(db,holed),'archive_segment_missing');
 const flipped=bucket.clone();flipped.set(flipped.records.get(Head.manifestKey(pointerId)).segments.find(entry=>entry.object).object,{items:{}});
 await rejects(Head.cutoverStep(db,flipped),'archive_segment_corrupt');
 const torn=bucket.clone();torn.set(Head.POINTER,{});
 await rejects(Head.cutoverStep(db,torn),'archive_pointer_unreadable');
 assert.equal((await Head.readHead(db)).state,'r2');
}

// Cutover, interrupted after every step. An R2 writer that moves the pointer in the held window releases the baseline.
assert.equal(await Head.cutoverStep(db,bucket),'held');
await commit(bucket,6);
assert.equal(await Head.cutoverStep(db,bucket),'released');
assert.equal((await Head.readHead(db)).state,'r2');
assert.equal(await Head.cutoverStep(db,bucket),'held');
const baseline=bucket.records.get(Head.POINTER).manifestId;
const r2Items=await Head.readSegments(bucket,bucket.records.get(Head.manifestKey(baseline)));
const objectsBefore=archiveKeys(bucket);
assert.equal(await Head.cutoverStep(db,bucket),'tombstoned');
assert.equal((await Head.readHead(db)).state,'held','the tombstone alone does not activate');
assert.equal(await Head.cutoverStep(db,bucket),'activated');
assert.equal(await Head.cutoverStep(db,bucket),'done');
const owned=await Head.readVerifiedArchive(db,bucket);
assert.equal(owned.head.manifestId,baseline);assert.equal(owned.head.revision,1);
assert.deepEqual(owned.items,r2Items,'parity: the D1 head yields the records the R2 pointer yielded');
assert.ok(owned.items.size>0);
assert.deepEqual(archiveKeys(bucket),objectsBefore,'no archive object is created or removed by the cutover');
assert.equal(db.sql('SELECT COUNT(*) AS n FROM discovery_segment')[0].n,1,'imported segment rows are not reused as the head');

// CAS: revision, lease and published generation are all part of the one statement.
db.sql("UPDATE discovery_lease SET lease_id='lease-a', expires_at=9000 WHERE id=1");
const current=owned.manifest,next={...current,manifestId:'next-1',parentManifestId:current.manifestId};
bucket.set(Head.manifestKey('next-1'),next);
const sha=Head.sha256(JSON.stringify(next)),fence={leaseId:'lease-a',publishedGeneration:7,programmeRunId:runId(5)};
const advance=(extra={})=>Head.advanceHead(db,bucket,{expectedRevision:1,manifestId:'next-1',manifestSha:sha,fence,now:1000,...extra});
await rejects(advance({manifestId:'absent'}),'archive_manifest_missing');
await rejects(advance({manifestSha:'f'.repeat(64)}),'archive_manifest_corrupt');
await rejects(advance({expectedRevision:0}),'archive_head_fence');
await rejects(advance({fence:{...fence,leaseId:'lease-b'}}),'archive_head_fence');
await rejects(advance({now:9001}),'archive_head_fence');
await rejects(advance({fence:{...fence,publishedGeneration:6}}),'archive_head_fence');
assert.equal((await Head.readHead(db)).manifestId,baseline,'no refused attempt moved the head');

// Lost response: the row decides. Nothing applied is unknown (never success); applied is recovered.
const lossy=apply=>({prepare:sql=>db.prepare(sql),batch:async statements=>{if(apply)await db.batch(statements);throw new Error('D1_ERROR: network connection lost');}});
await rejects(Head.advanceHead(lossy(false),bucket,{expectedRevision:1,manifestId:'next-1',manifestSha:sha,fence,now:1000}),'archive_head_unknown');
assert.deepEqual(await Head.advanceHead(lossy(true),bucket,{expectedRevision:1,manifestId:'next-1',manifestSha:sha,fence,now:1000}),{advanced:true,recovered:true});
// Replay and race: the same expected revision cannot move the head twice or move it to a competitor.
assert.deepEqual(await advance(),{advanced:true,recovered:true},'replay of the committed advance is idempotent');
bucket.set(Head.manifestKey('rival'),{...next,manifestId:'rival'});
await rejects(advance({manifestId:'rival',manifestSha:Head.sha256(JSON.stringify({...next,manifestId:'rival'}))}),'archive_head_fence');
assert.deepEqual([(await Head.readHead(db)).manifestId,(await Head.readHead(db)).revision],['next-1',2]);
// A held or closed Discovery marker refuses both the advance and nothing falls back to R2.
db.sql("UPDATE discovery_authority SET cutover='held' WHERE id=1");
await rejects(advance({expectedRevision:2}),'archive_head_fence');
db.sql("UPDATE discovery_authority SET cutover='open' WHERE id=1");

// Old-writer exclusion with the real current code: it reads only R2, finds a manifest that does not exist and stops
// before any archive write or publication.
{
 const published=bucket.records.get('epg/published-generation.json'),objects=archiveKeys(bucket);
 await assert.rejects(commit(bucket,7),/Discovery archive manifest missing/);
 assert.deepEqual(archiveKeys(bucket),objects);
 assert.deepEqual(bucket.records.get('epg/published-generation.json'),published);
 for(const route of ['/api/enrichment/discovery/scan','/api/enrichment/discovery/reconcile']){
  const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+route,{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),withLedgerMode({BUCKET:bucket},'full'),{waitUntil(){}});
  assert.equal(response.status,409,route);
 }
}
// An old writer already past its pointer read loses its own compare-and-swap once the tombstone lands.
{
 const racing=makeStore();
 for(let day=0;day<3;day++)await commit(racing,day);
 racing.onPut=async key=>{if(key===Head.POINTER){racing.onPut=null;racing.set(Head.POINTER,{manifestId:Head.TOMBSTONE_MANIFEST});}};
 await assert.rejects(commit(racing,3),/archive pointer changed/);
 assert.equal(racing.records.get(Head.POINTER).manifestId,Head.TOMBSTONE_MANIFEST);
}
fs.rmSync(root,{recursive:true,force:true});
console.log('discovery archive head contract: ok');
