import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 S-ledger: the dormant operator that invokes the EXISTING bounded Discovery ledger drain. Offline; no production read or write.
// Known zero writes nothing; holds drains through the Worker's own drain and journal writer; unknown/malformed/filtered STOP and leave the ledger untouched;
// a sequential zero is not a drain proof; closed admission and a d1 marker refuse before any journal write.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {installCarrier} from './support/event-carrier.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {invokeBoundedDrain,censusStopReason} from '../scripts/discovery-ledger-drain.mjs';
import {drainBucket,operatorSha256,parseArgs,PINNED_FILES,runDiscoveryLedgerDrainProduction} from '../scripts/discovery-ledger-drain-production.mjs';
import {LEDGER_KEYS} from '../scripts/discovery-ledger-census.mjs';

const BOUND=64;
const [K1,K2,K3]=LEDGER_KEYS;
const context=vm.createContext({console:{log(){},warn(){},error(){}},Date,JSON,Map,Set,Math,Number,String,Array,Object,Promise,URL,TextEncoder,TextDecoder,Uint8Array});
vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/export \{[^}]+\};/g,'').replace(/export default/g,'globalThis.worker='),context);
const tupleOf=(hourKey,status='failed')=>JSON.parse(JSON.stringify(vm.runInContext('(h,s)=>encodeDiscoveryReportFault(discoveryReportFailedEvent({at:h.slice(0,4)+"-"+h.slice(4,6)+"-"+h.slice(6,8)+"T"+h.slice(9,11)+":00:00.000Z",hourKey:h,generation:"g1",reason:"epg_priority",status:s,fault:null}))',context)(hourKey,status)));

const memory=()=>{
 const objects=new Map();let etag=0,puts=[];
 return {objects,puts,bucket:{
  async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>{if(objects.get(key).raw)throw new SyntaxError('not json');return structuredClone(objects.get(key).body);},text:async()=>{if(objects.get(key).raw)return 'not json';return JSON.stringify(objects.get(key).body);}}:null;},
  async put(key,body,options={}){
   puts.push(key);
   const current=objects.get(key);
   if(options.onlyIf?.etagDoesNotMatch==='*'&&current)return null;
   if(options.onlyIf?.etagMatches&&(!current||String(current.etag)!==String(options.onlyIf.etagMatches)))return null;
   objects.set(key,{etag:++etag,body:JSON.parse(body)});return {etag:String(etag)};
  }
 }};
};
const seed=(world,key,faults,extra={})=>{world.objects.set(key,{etag:1,body:{schemaVersion:2,faults},...extra});};
const world=()=>{
 const file=migrated();installCarrier(file);
 const store=memory();
 return {file,store,env:{DB:d1Standin(file),BUCKET:store.bucket,EVENTS_PUBLICATION:'off'}};
};
const GO='https://example.test/owner-go-g7b';
const SHA=operatorSha256();

// 1. argument gates and pins
{
 const reason=argv=>{try{parseArgs(argv);return null;}catch(error){return error.reason;}};
 assert.equal(parseArgs(['--pins']).command,'pins');
 assert.equal(reason(['--ledger-drain']),'target_required');
 assert.equal(reason(['--ledger-drain','--target','iptv']),'confirm_required');
 assert.equal(reason(['--ledger-drain','--target','iptv','--confirm','ledger-drain','--operator-sha256','nope','--go',GO,'--events-publication','off']),'operator_sha256_mismatch');
 assert.equal(reason(['--ledger-drain','--target','iptv','--confirm','ledger-drain','--operator-sha256',SHA,'--events-publication','off']),'go_required');
 assert.equal(reason(['--ledger-drain','--target','iptv','--confirm','ledger-drain','--operator-sha256',SHA,'--go',GO]),'events_publication_required');
 assert.equal(reason(['--ledger-drain','--target','iptv','--confirm','ledger-drain','--operator-sha256',SHA,'--go',GO,'--events-publication','bogus']),'events_publication_invalid');
 assert.equal(parseArgs(['--ledger-drain','--target','iptv','--confirm','ledger-drain','--operator-sha256',SHA,'--go',GO,'--events-publication','off:20261129T01-']).command,'ledger-drain');
 for(const file of ['scripts/discovery-ledger-drain.mjs','scripts/discovery-ledger-drain-production.mjs','src/discovery-workflow.js','src/worker.js','src/event-publication.js'])assert.ok(PINNED_FILES.includes(file),file+' is pinned');
}

// 2. known zero writes nothing
{
 const w=world();
 const out=await invokeBoundedDrain({env:w.env,eventsPublication:'off'});
 assert.equal(out.wrote,false);assert.equal(out.drain,null);assert.equal(out.before.zero,true);assert.equal(out.drainProof,false);
 assert.deepEqual(w.store.puts,[]);
}

// 3. holds: one invocation of the existing drain delivers at most 64, oldest first, through the real journal writer
{
 const w=world();
 const all=Array.from({length:70},(_,index)=>tupleOf('202611'+String(1+Math.floor(index/24)).padStart(2,'0')+'T'+String(index%24).padStart(2,'0')));
 seed(w.store,K2,[...all].reverse());
 const out=await invokeBoundedDrain({env:w.env,eventsPublication:'off'});
 assert.equal(out.wrote,true);assert.equal(out.drain.attempted,BOUND);assert.equal(out.drain.delivered,BOUND);assert.equal(out.drain.pending,6);
 assert.equal(out.after.zero,false);assert.equal(out.after.total,6);assert.equal(out.drainProof,false);
 assert.ok(w.store.puts.some(key=>key.startsWith('events/items/')||key.startsWith('events/pub/')),'the existing journal writer stored the notices');
 const second=await invokeBoundedDrain({env:w.env,eventsPublication:'off'});
 assert.equal(second.drain.delivered,6);assert.equal(second.after.zero,true);assert.equal(second.drainProof,false,'a sequential zero is not a drain proof');
}

// 3b. AIR-799: a leftover Discovery hour interval still drains through the items journal, never events/pub
{
 const w=world();
 seed(w.store,K2,[tupleOf('20261218T10')]);
 const out=await invokeBoundedDrain({env:w.env,eventsPublication:'off:20261218T10-'});
 assert.equal(out.wrote,true);assert.equal(out.drain.delivered,1);assert.equal(out.after.zero,true);assert.equal(out.drainProof,false);
 assert.ok(w.store.puts.some(key=>key.startsWith('events/items/')),'leftover intervals drain to the items journal');
 assert.ok(!w.store.puts.some(key=>key.startsWith('events/pub/')),'AIR-799: leftover intervals admit no pub payload');
}

// 4. unknown / malformed / filtered STOP and never clean
{
 const filtered=world();seed(filtered.store,K2,[tupleOf('20261218T10'),['junk']]);
 const before=structuredClone(filtered.store.objects.get(K2));
 await assert.rejects(()=>invokeBoundedDrain({env:filtered.env,eventsPublication:'off'}),error=>error.reason==='ledger_filtered');
 assert.deepEqual(filtered.store.objects.get(K2),before);assert.deepEqual(filtered.store.puts,[]);
 const malformed=world();malformed.store.objects.set(K2,{etag:1,body:null,raw:true});
 await assert.rejects(()=>invokeBoundedDrain({env:malformed.env,eventsPublication:'off'}),error=>error.reason==='ledger_malformed');
 assert.equal(malformed.store.objects.get(K2).raw,true);assert.deepEqual(malformed.store.puts,[]);
 const unknown=world();
 unknown.env.BUCKET={async get(){throw new Error('boom');},async put(){throw new Error('no write');}};
 await assert.rejects(()=>invokeBoundedDrain({env:unknown.env,eventsPublication:'off'}),error=>error.reason==='ledger_unknown'||error.reason==='ledger_census_unknown');
}

// 5. closed admission and d1 marker refuse before a journal write
{
 const closed=world();seed(closed.store,K2,[tupleOf('20261218T10')]);
 sql(closed.file,"UPDATE event_write_admission SET closed=1,changed_at='2026-12-12T10:00:00.000Z',reason='c2' WHERE id=1");
 await assert.rejects(()=>invokeBoundedDrain({env:closed.env,eventsPublication:'off'}),error=>error.reason==='admission_closed');
 assert.deepEqual(closed.store.puts,[]);assert.equal(closed.store.objects.get(K2).body.faults.length,1);
 const switched=world();seed(switched.store,K2,[tupleOf('20261218T10')]);
 switchEventsToD1(switched.file);
 await assert.rejects(()=>invokeBoundedDrain({env:switched.env,eventsPublication:'off'}),error=>error.reason==='events_route_not_legacy');
 assert.deepEqual(switched.store.puts,[]);
}

// 6. the operator surface runs the same gate with injected stand-ins; stdout is the typed result
{
 const w=world();
 let printed='';
 const summary=await runDiscoveryLedgerDrainProduction({
  argv:['--ledger-drain','--target','iptv','--confirm','ledger-drain','--operator-sha256',SHA,'--go',GO,'--events-publication','off'],
  binding:{DB:w.env.DB},bucket:w.store.bucket,out:text=>{printed+=text+'\n';}
 });
 assert.equal(summary.wrote,false);assert.equal(summary.drainProof,false);assert.match(printed,/"drainProof": false/);
 let pins='';
 const pin=await runDiscoveryLedgerDrainProduction({argv:['--pins'],out:text=>{pins+=text+'\n';}});
 assert.equal(pin.operatorSha256,SHA);assert.match(pins,/"operatorSha256"/);
}

// 7. the write bucket refuses keys outside the three ledgers and the two journal prefixes
{
 const store={async get(){return null;},async put(){throw new Error('put');}};
 const bucket=drainBucket(store);
 await assert.rejects(()=>bucket.get('epg/discovery-workflow.json'),error=>error.reason==='drain_key_refused');
 await assert.rejects(()=>bucket.put('events/discovery-report-faults.json.bak','{}',{onlyIf:{etagDoesNotMatch:'*'}}),error=>error.reason==='drain_key_refused');
 assert.equal(censusStopReason({detail:{keys:[{state:'holds'},{state:'empty'},{state:'absent'}]},zero:false}),null);
 assert.equal(censusStopReason({detail:{keys:[{state:'filtered'},{state:'empty'},{state:'absent'}]},zero:false}),'ledger_filtered');
}

console.log('discovery ledger drain operator: known zero writes nothing; existing 64-bound drain; unknown/malformed/filtered STOP; sequential zero is not a drain proof');
