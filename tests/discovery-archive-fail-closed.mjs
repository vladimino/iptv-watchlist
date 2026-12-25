// AIR-1056: the Discovery archive is read fail-closed. The archive is built by the real bounded writer into a bucket that keeps the exact stored bytes; then each
// kind of damage must stop the next commit with a typed reason before any archive write or publication. The D1 head (stood in here) is the only
// pointer: a head that is not `d1`, or that names less than the published ledger does, is never an empty archive.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';
import {withLedgerMode} from './ledger-mode-fixture.mjs';
import {installArchiveHeadStandin} from '../scripts/discovery-archive-head-standin.mjs';

const POINTER='epg/discovery-archive/v1/current.json';
const manifestKey=id=>'epg/discovery-archive/v1/manifests/'+id+'.json';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
function makeStore(){
 const records=new Map(),puts=[];let revision=0;
 const store={records,puts,
  async get(key){const r=records.get(key);return r?{etag:r.etag,json:async()=>JSON.parse(r.bytes.toString('utf8')),arrayBuffer:async()=>new Uint8Array(r.bytes).buffer}:null;},
  async put(key,value,options={}){
   const c=options.onlyIf,r=records.get(key);if(c?.etagDoesNotMatch==='*'&&r||c?.etagMatches&&c.etagMatches!==r?.etag)return null;
   const etag=String(++revision);records.set(key,{bytes:Buffer.from(value),etag});puts.push(key);return {etag};
  },
  async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key})),truncated:false};},
  set(key,value){records.set(key,{bytes:Buffer.from(typeof value==='string'?value:JSON.stringify(value)),etag:String(++revision)});},
  json(key){return JSON.parse(records.get(key).bytes.toString('utf8'));},
  clone(){const copy=makeStore();for(const [key,r] of records)copy.records.set(key,{...r});revision+=1000;heads.copy(store,copy);return copy;}
 };
 return store;
}
const logged=[];
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,setTimeout,ASSETS:{},
 console:{...console,log:line=>logged.push(String(line)),error:line=>logged.push(String(line))},fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);for(const file of ['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/continuation.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
const heads=installArchiveHeadStandin(context);
const publish=vm.runInContext('publishGenerationWithLedger',context);

const DAY=86400000,BASE=Date.UTC(2026,9,20,12);
// A sliding window of titles, so every day some depart. The descriptions carry the text most likely to differ between an encoder and a store.
const scan=(days)=>days.flatMap(day=>Array.from({length:200},(_,n)=>{const i=day*40+n,start=BASE+day*DAY+(n%12)*3600000,title='Фильм '+i+' ('+(1960+i%40)+')';
 return {key:null,confirmedTmdbId:null,title,rawTitles:[title],normalizedTitle:null,year:1960+i%40,duration:95,description:'Ёж «'+i+'» 🎬 \u2028 \ud800 é e\u0301',firstAiring:start,lastAiring:start,airings:1,shows:[{channelId:'ch'+(n%5),channel:'Канал '+(n%5),start,end:start+5400000,epgTitle:title}]};}));
const runId=day=>'00000000-0000-4000-8000-'+String(day).padStart(12,'0');
async function commit(store,day,latest=scan([day])){
 const id=runId(day),updatedAt=new Date(BASE+day*DAY).toISOString();
 store.set('sync.json',{runId:id,stage:'epg',updatedAt});
 await publish(withLedgerMode({BUCKET:store},'bounded'),id,latest,{programmeRunId:id,updatedAt},{'discovered-films.json':{},'programme.json':{runId:id,films:[],updatedAt}});
}

const bucket=makeStore();
for(let day=0;day<6;day++)await commit(bucket,day);
const headManifestId=async store=>(await heads.head(store)).manifestId;
const headId=await headManifestId(bucket),head=bucket.json(manifestKey(headId));

// Compatibility: every digest any manifest records is the sha256 of the bytes stored under the key it names.
let digests=0;
for(const key of [...bucket.records.keys()].filter(k=>k.includes('/manifests/')))for(const entry of bucket.json(key).segments){
 if(!entry.object){assert.equal(entry.items,0);continue;}
 const {bytes}=bucket.records.get(entry.object);assert.equal(sha256(bytes),entry.sha256);assert.equal(bytes.length,entry.bytes);
 // Before AIR-917 the writer put the JSON string and hashed its UTF-8 encoding: the same bytes, so the same digest.
 const text=JSON.stringify(JSON.parse(bytes.toString('utf8')));assert.equal(sha256(new TextEncoder().encode(text)),entry.sha256);digests++;
}
assert.ok(digests>50,'the real writer recorded digests');

// The next day departs day 5 (rewrites segments that hold older records) and one day-0 title returns (re-entry read).
const nextScan=()=>scan([6,0]).slice(0,201);
{const healthy=bucket.clone();await commit(healthy,6,nextScan());assert.notEqual(await headManifestId(healthy),headId,'the undamaged archive verifies and advances');}

// Rewrites the head manifest and records its new digest, so the identity and shape checks are reached.
async function rewriteManifest(store,text){
 store.set(manifestKey(headId),text);heads.set(store,{...await heads.head(store),sha256:sha256(Buffer.from(text))});
}
async function refused(label,damage,reason,message){
 const store=bucket.clone();await damage(store);
 store.puts.length=0;logged.length=0;
 const published=store.records.get('epg/published-generation.json').bytes.toString();
 await assert.rejects(commit(store,6,nextScan()),error=>error.code==='discovery_archive_integrity'&&error.reason===reason&&message.test(error.message),label);
 assert.deepEqual(store.puts.filter(key=>key.startsWith('epg/discovery-archive/')),[],label+': no archive write');
 assert.equal(store.records.get('epg/published-generation.json').bytes.toString(),published,label+': nothing published');
 assert.ok(logged.some(line=>line.includes('"event":"discovery_archive_integrity"')&&line.includes('"reason":"'+reason+'"')),label+': the reason is logged');
}
// Every named segment in turn: whether the commit reaches it by re-entry or only by rewriting it, it stops before the first write.
const rewritten=(()=>{const healthy=bucket.clone();return commit(healthy,6,nextScan()).then(async()=>{const next=healthy.json(manifestKey(await headManifestId(healthy)));return head.segments.filter(entry=>entry.object&&next.segments[entry.segment].object!==entry.object);});})();
const touched=await rewritten;
assert.ok(touched.length>10);
for(const entry of [touched[0],touched.at(-1)]){
 await refused('missing segment',store=>store.records.delete(entry.object),'segment_missing',/segment missing/);
 await refused('altered segment',store=>store.set(entry.object,{...store.json(entry.object),items:{}}),'segment_corrupt',/differs from its recorded sha256/);
 await refused('truncated segment',store=>{const r=store.records.get(entry.object);store.records.set(entry.object,{...r,bytes:r.bytes.subarray(0,10)});},'segment_corrupt',/sha256/);
}
await refused('missing manifest',store=>store.records.delete(manifestKey(headId)),'manifest_missing',/Discovery archive manifest missing/);
for(const [label,change] of [['no segments',m=>delete m.segments],['short segments',m=>m.segments.pop()],['entry without digest',m=>{m.segments[touched[0].segment].sha256=null;}],['entry that lost its object',m=>{m.segments[touched[0].segment].object=null;}],['other manifest',m=>{m.manifestId='other';}]])
 await refused(label,async store=>{const manifest=store.json(manifestKey(headId));change(manifest);await rewriteManifest(store,JSON.stringify(manifest));},'manifest_invalid',/manifest is invalid/);
await refused('unparsable manifest',store=>rewriteManifest(store,'{"segments":'),'manifest_invalid',/invalid/);
await refused('manifest differs from the recorded digest',store=>store.set(manifestKey(headId),{...store.json(manifestKey(headId)),extra:1}),'manifest_corrupt',/differs from the sha256/);
// Any head state other than `d1` refuses, whatever `current.json` holds.
for(const state of ['r2','held'])
 await refused('head '+state,async store=>{store.set(POINTER,{manifestId:headId});heads.set(store,{...await heads.head(store),state});},'head_not_d1',/not owned by D1/);
// An empty head behind a manifest the published ledger names is not an empty archive.
await refused('empty head behind',store=>heads.set(store,{}),'head_behind',/behind/);
assert.equal(bucket.records.has(POINTER),false,'the writer never creates current.json');
console.log('discovery archive fail closed: ok');
