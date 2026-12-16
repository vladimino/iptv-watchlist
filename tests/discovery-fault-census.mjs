// AIR-410 (ADR 0111): every scheduled hourly firing of the Discovery reconcile writes exactly one immutable `discovery` Events Log report for its UTC hour,
// with the deltas since the previous report, whatever the Workflow is doing. Chunk counters are attributed by commit time and counted once (replay-safe),
// delivery goes through a capped durable outbox with a create-only put, an unknown reading is `null` and never a 0, and a read writes nothing.
// No production binding is read or written.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';

const records=new Map(),etags=new Map();let revision=0,puts=[];
const bucket={
 async get(key){return records.has(key)?{etag:etags.get(key),json:async()=>structuredClone(records.get(key))}:null;},
 async put(key,value,options={}){
  const c=options.onlyIf;if(c?.etagDoesNotMatch==='*'&&records.has(key)||c?.etagMatches&&c.etagMatches!==etags.get(key))return null;
  records.set(key,JSON.parse(value));etags.set(key,String(++revision));puts.push(key);return {etag:etags.get(key)};
 },
 async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key})),truncated:false};}
};
const set=(key,value)=>{records.set(key,structuredClone(value));etags.set(key,String(++revision));};
const creates=[];
const binding={
 async create(request){creates.push(request);const prior=creates.filter(item=>item.id===request.id).length;if(prior>1){const error=new Error('Instance already exists');throw error;}return {id:request.id};},
 async get(){return {status:'running'};}
};
const env={BUCKET:bucket,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0,LETTERBOXD_USERNAME:'tester',DISCOVERY_WORKFLOW:binding};
const warnings=[];
// ADR 0239: the clock of an episode start is one steerable function; a scheduled firing of the harness (`cron(n)`) moves it to that hour, so a chunk or an
// admission after the firing is stamped in the same simulated hour, as in production. Leases and gates keep real time.
let clockOverride=null;
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,setTimeout,console:{log(){},error(){},warn(line){try{warnings.push(JSON.parse(line));}catch{warnings.push({unparsed:true});}}},ASSETS:{},fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/continuation.js','src/discovery-workflow.js','src/worker.js']){
 vm.runInContext(fs.readFileSync(file,'utf8').replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
}
const worker=context.worker,call=code=>vm.runInContext(code,context),realAdvance=context.advanceDiscovery;
// ---- AIR-720 S-count: inspectDiscoveryReportFaults never reports an unreadable ledger as zero, and never types an unknown total as 0 ----
const inspect=(environment=env)=>call('inspectDiscoveryReportFaults')(environment);
const K1='events/discovery-report-faults.json',K2='events/discovery-report-faults-v2.json',K3='events/discovery-report-faults-v3.json';
const states=r=>JSON.stringify(r.keys.map(item=>item.state));
const clear=()=>{for(const key of [K1,K2,K3]){records.delete(key);etags.delete(key);}};
// real tuples through the delivery code's own encoder, so the fixtures cannot drift from the decoder
const tuple=(generation,hourKey,reason,status,fault=null)=>call('encodeDiscoveryReportFault')(call('discoveryReportFailedEvent')({at:'2026-12-16T10:00:00.000Z',hourKey,generation,reason,status,fault}));
const T1=tuple('gen000000001','20261216T10','no_record','failed');
const T1b=tuple('gen000000001','20261216T11','outbox_full','waiting');
const T2=tuple('gen000000001','20261216T12','epg_priority','blocked','queue_unreadable');
const T3=tuple('gen000000001','20261216T13','no_record','interrupted');
assert.equal(T1.length,4);assert.equal(T2.length,5);assert.equal(T3.length,6,'the three versions are exercised with the real encoder');
clear();
{const r=await inspect();assert.equal(states(r),JSON.stringify(['absent','absent','absent']));assert.equal(r.zero,true);assert.equal(r.total,0);assert.equal(r.decodableLowerBound,0);assert.equal(r.consistency,'per_object_observations');}
set(K1,{schemaVersion:2,faults:[]});
{const r=await inspect();assert.equal(r.keys[0].state,'empty');assert.equal(r.zero,true);assert.ok(r.keys[0].etag,'the observed ETag is carried');}
// valid holdings across all three versions
set(K1,{schemaVersion:2,faults:[T1,T1b]});set(K2,{schemaVersion:2,faults:[T2]});set(K3,{schemaVersion:2,faults:[T3]});
{const r=await inspect();assert.equal(states(r),JSON.stringify(['holds','holds','holds']));assert.equal(r.zero,false);assert.equal(r.total,4);assert.equal(r.decodableLowerBound,4);assert.equal(r.knownDropped,0);assert.equal(JSON.stringify(r.keys.map(item=>item.entries)),JSON.stringify([2,1,1]));}
// mixed valid + undecodable + a tuple that belongs to another key (a 5-tuple in the 4-tuple ledger)
set(K1,{schemaVersion:2,faults:[T1,['bad','tuple'],T2]});
{const r=await inspect();assert.equal(r.keys[0].state,'filtered');assert.equal(r.keys[0].entries,1);assert.equal(r.keys[0].dropped,2,'undecodable and foreign tuples are counted as dropped, not as zero');assert.equal(r.zero,false);assert.equal(r.knownDropped,2);assert.equal(r.total,5,'raw tuple count: 1+2 in K1, 1 in K2, 1 in K3');}
// malformed beside valid holdings: the total is unknown (null), the lower bound is what was read
set(K1,{schemaVersion:2,faults:[T1]});set(K2,{schemaVersion:2,faults:'x'});
{const r=await inspect();assert.equal(r.keys[1].state,'malformed');assert.equal(r.total,null,'an unreadable ledger makes the total unknown, never 0');assert.equal(r.zero,false);assert.equal(r.decodableLowerBound,2);}
// not JSON at all
{const broken={async get(key){if(key===K3)return {etag:'9',json:async()=>{throw new SyntaxError('bad');}};return bucket.get(key);}};
 const r=await inspect({BUCKET:broken});assert.equal(r.keys[2].state,'malformed');assert.equal(r.total,null);}
// unreadable store: unknown everywhere, total null, lower bound 0, zero false
{const r=await inspect({BUCKET:{async get(){throw new Error('r2_down');}}});assert.equal(states(r),JSON.stringify(['unknown','unknown','unknown']));assert.equal(r.zero,false);assert.equal(r.total,null);assert.equal(r.decodableLowerBound,0);}
// unknown beside valid holdings
{const mixed={async get(key){if(key===K2)throw new Error('r2_down');return bucket.get(key);}};const r=await inspect({BUCKET:mixed});assert.equal(r.keys[1].state,'unknown');assert.equal(r.total,null);assert.ok(r.decodableLowerBound>=1);assert.equal(r.zero,false);}
assert.equal(puts.length,0,'the census writes nothing');
console.log('discovery fault census: typed per-key states, nullable total, lower bound and drops, per-object observations only');
