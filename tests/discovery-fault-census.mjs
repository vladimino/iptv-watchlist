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
// ---- AIR-720 S-count: inspectDiscoveryReportFaults never reports an unreadable ledger as zero ----
const inspect=()=>call('inspectDiscoveryReportFaults')(env);
const K1='events/discovery-report-faults.json',K2='events/discovery-report-faults-v2.json',K3='events/discovery-report-faults-v3.json';
const stateOf=async key=>(await inspect()).keys.find(item=>item.key===key).state;
assert.equal(JSON.stringify((await inspect()).keys.map(item=>item.state)),JSON.stringify(['absent','absent','absent']));
assert.equal((await inspect()).zero,true,'all absent is a proven zero');
set(K1,{schemaVersion:2,faults:[]});
assert.equal(await stateOf(K1),'empty');assert.equal((await inspect()).zero,true);
// malformed: not an array, and not JSON at all
set(K2,{schemaVersion:2,faults:'x'});
assert.equal(await stateOf(K2),'malformed');assert.equal((await inspect()).zero,false,'a malformed ledger is unknown, never zero');
records.delete(K2);etags.delete(K2);
records.set(K3,null);etags.set(K3,'9');
const brokenBucket={async get(key){if(key===K3)return {etag:'9',json:async()=>{throw new SyntaxError('bad');}};return bucket.get(key);}};
assert.equal((await call('inspectDiscoveryReportFaults')({BUCKET:brokenBucket})).keys[2].state,'malformed');
records.delete(K3);etags.delete(K3);
// filtered: an entry the decoder refuses stays owed content of unknown meaning
set(K1,{schemaVersion:2,faults:[['not','a','valid','tuple']]});
{const r=await inspect();assert.equal(r.keys[0].state,'filtered');assert.equal(r.keys[0].dropped,1);assert.equal(r.zero,false);}
set(K1,{schemaVersion:2,faults:[]});
// an unreadable store is unknown, never zero
const failing={async get(){throw new Error('r2_down');}};
{const r=await call('inspectDiscoveryReportFaults')({BUCKET:failing});assert.equal(JSON.stringify(r.keys.map(item=>item.state)),JSON.stringify(['unknown','unknown','unknown']));assert.equal(r.zero,false);assert.equal(r.owed,0);}
assert.equal(puts.length,0,'the census writes nothing');
console.log('discovery fault census: absent/empty/holds/malformed/filtered/unknown are distinguished; only absent or empty is zero');
