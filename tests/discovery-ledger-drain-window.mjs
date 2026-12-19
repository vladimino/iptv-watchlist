// AIR-720 S-ledger offline acceptance: the existing oldest-first, create-only ledger drain, run against the Worker's REAL encoder/decoder and a CAS bucket, with the read-only census as the observer.
// Known zero makes no write; a nonzero ledger drains in bounded batches and idempotently; an undecodable entry is never delivered and never erased; an uncertain CAS cleanup is not reported as clean;
// and a late enqueue after a zero census is caught only by a later census (a zero before the close is not exclusion). Offline; no production binding.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {ledgerCensus,LEDGER_KEYS} from '../scripts/discovery-ledger-census.mjs';

const [K1,K2,K3]=LEDGER_KEYS;
const objects=new Map();let etag=0,puts=[],failLedgerCas=0;
const bucket={
 async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>{if(objects.get(key).raw)throw new SyntaxError('not json');return structuredClone(objects.get(key).body);}}:null;},
 async put(key,body,options={}){
  puts.push(key);
  if(failLedgerCas>0){failLedgerCas--;return null;}
  const current=objects.get(key);
  if(options.onlyIf?.etagDoesNotMatch==='*'&&current)return null;
  if(options.onlyIf?.etagMatches&&(!current||String(current.etag)!==String(options.onlyIf.etagMatches)))return null;
  objects.set(key,{etag:++etag,body:JSON.parse(body)});return {etag:String(etag)};
 }
};
const journal=new Map();let journalWrites=0,journalMode='write';
const context=vm.createContext({console:{log(){},warn(){},error(){}},Date,JSON,Map,Set,Math,Number,String,Array,Object,Promise,URL,TextEncoder,TextDecoder,Uint8Array,
 writeDiscoveryEvent:async(env,event)=>{
  if(journalMode==='down')throw new Error('journal down');
  if(journal.has(event.id))return 'exists';
  journalWrites++;journal.set(event.id,event);return 'written';
 }});
vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/export \{[^}]+\};/g,'').replace(/export default/g,'globalThis.worker='),context);
const run=code=>vm.runInContext(code,context);
const env={BUCKET:bucket};
const clientOf=()=>({async get(key){const o=objects.get(key);if(!o)return null;const bytes=new TextEncoder().encode(JSON.stringify(o.body));return {etag:String(o.etag),body:new ReadableStream({start(c){c.enqueue(bytes);c.close();}})};}});
const census=async()=>(await ledgerCensus({client:clientOf()})).summary;
const hour=index=>{const d=new Date(Date.UTC(2026,10,1)+index*3600e3).toISOString();return d.slice(0,4)+d.slice(5,7)+d.slice(8,10)+'T'+d.slice(11,13);};
const tupleOf=(index,status='failed')=>JSON.parse(JSON.stringify(run('(h,s)=>encodeDiscoveryReportFault(discoveryReportFailedEvent({at:h.slice(0,4)+"-"+h.slice(4,6)+"-"+h.slice(6,8)+"T"+h.slice(9,11)+":00:00.000Z",hourKey:h,generation:"g1",reason:"epg_priority",status:s,fault:null}))')(hour(index),status)));
const seed=(key,faults)=>{objects.set(key,{etag:++etag,body:{schemaVersion:2,faults}});};
const reset=()=>{objects.clear();journal.clear();puts=[];journalWrites=0;journalMode='write';failLedgerCas=0;};
const drain=async()=>JSON.parse(JSON.stringify(await run('deliverDiscoveryReportFaults')(env)));
const entries=key=>objects.get(key)?.body.faults.length??0;

// 1. a genuine known zero: no journal write, no ledger write, census zero before and after
reset();
assert.equal((await census()).zero,true);
assert.deepEqual(await drain(),{delivered:0,pending:0,attempted:0});
assert.equal(journalWrites,0);assert.deepEqual(puts,[]);assert.equal((await census()).zero,true);
seed(K2,[]);assert.deepEqual(await drain(),{delivered:0,pending:0,attempted:0});assert.deepEqual(puts,[],'an empty ledger is not rewritten');

// 2. nonzero: 70 entries drain 64 + 6, oldest hour first, create-only; a third run is the zero and writes nothing
reset();
const all=Array.from({length:70},(_,index)=>tupleOf(index));
seed(K2,[...all].reverse());
assert.equal((await census()).keys[K2],'holds');
const first=await drain();
assert.deepEqual(first,{delivered:64,pending:6,attempted:64});
assert.equal(journalWrites,64);
assert.ok([...journal.keys()].every(id=>all.slice(0,64).some(t=>id.endsWith(t[1]))),'the oldest 64 hours were delivered');
const second=await drain();assert.deepEqual(second,{delivered:6,pending:0,attempted:6});
assert.equal((await census()).zero,true);
const before=puts.length;assert.deepEqual(await drain(),{delivered:0,pending:0,attempted:0});assert.equal(puts.length,before,'a drained ledger is not touched again');

// 3. idempotent: a journal that already holds the notices answers `exists`, which settles the entry without a second write
reset();seed(K2,[tupleOf(1),tupleOf(2)]);
await drain();const written=journalWrites;
seed(K2,[tupleOf(1),tupleOf(2)]);
assert.deepEqual(await drain(),{delivered:2,pending:0,attempted:2});assert.equal(journalWrites,written,'exists settled the entries without a new write');

// 4. all three ledgers drain as ONE logical ledger
reset();seed(K1,[]);seed(K2,[tupleOf(5)]);seed(K3,[tupleOf(6,'interrupted')]);
assert.equal((await census()).total,1+1);
assert.deepEqual(await drain(),{delivered:2,pending:0,attempted:2});assert.equal(entries(K2),0);assert.equal(entries(K3),0);

// 5. an undecodable entry is never delivered and never erased by a drain; the census keeps reporting it (stop and preserve evidence)
reset();seed(K2,[tupleOf(1),['junk'],tupleOf(2)]);
assert.equal((await census()).keys[K2],'filtered');
const mixed=await drain();
assert.equal(mixed.delivered,2);assert.equal(journalWrites,2);
assert.deepEqual(objects.get(K2).body.faults,[['junk']],'the undecodable tuple is carried forward by the drain rewrite');
const stuck=await census();assert.equal(stuck.keys[K2],'filtered');assert.equal(stuck.zero,false,'filtered is never zero');
assert.equal((await drain()).delivered,0);assert.deepEqual(objects.get(K2).body.faults,[['junk']]);

// 6. a journal that is down delivers nothing and removes nothing
reset();seed(K2,[tupleOf(1)]);journalMode='down';
const down=await drain();assert.equal(down.delivered,0);assert.equal(entries(K2),1);assert.equal((await census()).zero,false);

// 7. an uncertain CAS cleanup is reported as pending null and not as clean; the next drain settles it as `exists` and removes the entry
reset();seed(K2,[tupleOf(1)]);failLedgerCas=50;
const uncertain=await drain();assert.equal(uncertain.pending,null);assert.equal(entries(K2),1);assert.equal((await census()).zero,false);
failLedgerCas=0;const settled=await drain();assert.equal(settled.pending,0);assert.equal(entries(K2),0);assert.equal(journalWrites,1,'the entry was written once');

// 8. late enqueue: a zero census before the close does not exclude a notice enqueued after it; only a later census sees it
reset();
assert.equal((await census()).zero,true);
journalMode='down';
const late=await run('(e)=>deliverDiscoveryReportFailure(e,discoveryReportFailedEvent({at:"2026-12-18T10:00:00.000Z",hourKey:"20261218T10",generation:"g1",reason:"epg_priority",status:"failed",fault:null}))')(env);
assert.equal(late,'queued');
const after=await census();assert.equal(after.zero,false);assert.equal(after.total,1);
// 9. a ledger body the writer cannot parse (not JSON, or `faults` not an array) is evidence, never overwritten by an enqueue; the notice is `lost` and the census keeps reporting `malformed`
const enqueue='(e)=>deliverDiscoveryReportFailure(e,discoveryReportFailedEvent({at:"2026-12-18T10:00:00.000Z",hourKey:"20261218T10",generation:"g1",reason:"epg_priority",status:"failed",fault:null}))';
const ownKey=JSON.parse(JSON.stringify(run('(()=>{const t=encodeDiscoveryReportFault(discoveryReportFailedEvent({at:"2026-12-18T10:00:00.000Z",hourKey:"20261218T10",generation:"g1",reason:"epg_priority",status:"failed",fault:null}));return discoveryReportFaultKey(t);})()')));
for(const shape of ['notjson','notarray']){
 reset();journalMode='down';
 if(shape==='notjson')objects.set(ownKey,{etag:++etag,body:null,raw:true});else objects.set(ownKey,{etag:++etag,body:{schemaVersion:2,faults:'nope'}});
 const kept=structuredClone(objects.get(ownKey));
 assert.equal(await run(enqueue)(env),'lost',shape);
 assert.deepEqual(objects.get(ownKey),kept,'the unreadable body is untouched: '+shape);
 assert.equal(puts.length,0,'no ledger write: '+shape);
 assert.equal((await census()).keys[ownKey],'malformed');
 assert.equal((await drain()).delivered,0);assert.deepEqual(objects.get(ownKey),kept);
}

console.log('discovery ledger drain window: known zero writes nothing; bounded, idempotent drain; undecodable carried forward; uncertain CAS not clean; late enqueue visible only to a later census');
