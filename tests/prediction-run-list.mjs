// AIR-892: `recentRuns` of the status read and `GET /api/enrichment/runs` list the D1 run records.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

const NOW=Date.parse('2026-11-16T13:10:00Z');
class Clock extends Date{constructor(...args){super(...(args.length?args:[NOW]));}static now(){return NOW;}}
const records=new Map(),writes=[];
const env={BUCKET:{
 async get(key){return records.has(key)?{etag:'test',json:async()=>structuredClone(records.get(key))}:null;},
 async put(key){writes.push(key);return {etag:'test'};},
 async list(){return {objects:[],truncated:false};}
}};
const context=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date:Clock,Intl,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
// The sources without the D1 modules, so `PredictionD1` is the test's own.
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);

const run=(runId,status,extra={})=>({runId,status,createdAt:'2026-11-16T12:00:00Z',leaseAcquiredAt:'2026-11-16T12:00:00Z',selectedIds:['a','b'],results:{a:'created'},failures:{},...extra});
let history=[];
context.PredictionD1={routeRead:async()=>({handled:false}),recentRuns:async(_env,limit)=>({handled:true,value:history.slice(0,limit)})};
const present=(row,lease)=>context.presentRun(row,lease,NOW);

const live={runId:'r',expiresAt:NOW+1000};
assert.equal(present(run('r','running'),live).state,'running');
assert.equal(present(run('r','running'),live).stopReason,null);
for(const lease of [null,{runId:'r',expiresAt:NOW},{runId:'other',expiresAt:NOW+1000}]){
 const row=present(run('r','running'),lease);
 assert.deepEqual([row.state,row.stopReason,row.finishedAt],['interrupted','lease_expired',null]);
}
assert.equal(present(run('r','running',{leaseAcquiredAt:undefined}),null).stopReason,'runner_aborted');
assert.equal(present(run('r','running',{stopReason:'quota'}),null).stopReason,'quota');
assert.equal(present(run('r','complete',{completedAt:'2026-11-16T12:05:00Z'}),null).finishedAt,'2026-11-16T12:05:00Z');
assert.equal(present(run('r','partial',{selectedIds:undefined}),null).selectedCount,null);

const list=async limit=>{const response=await context.worker.fetch(new Request('https://site.example/api/enrichment/runs?limit='+limit),env);const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body.runs;};
const status=async()=>(await context.enrichmentStatus(env)).recentRuns;

records.set('enrichment/runner-lease.json',{runId:'live',expiresAt:NOW+60000});
history=[run('live','running'),run('dead','running'),...Array.from({length:14},(_,i)=>run('done-'+i,'complete'))];
assert.deepEqual((await list(3)).map(row=>[row.runId,row.state]),[['live','running'],['dead','interrupted'],['done-0','complete']]);
const recent=await status();
assert.equal(recent.length,10,'capped');
assert.equal(recent[0].runId,'dead','the live run is left out and the interrupted one kept');
assert.ok(recent.every(row=>row.state!=='running'));

// Outside D1 authority there is no run history.
context.PredictionD1={routeRead:async()=>({handled:false}),recentRuns:async()=>({handled:false})};
assert.equal((await list(5)).length,0);
assert.equal((await status()).length,0);
assert.deepEqual(writes,[]);
console.log('prediction run list: ok');
