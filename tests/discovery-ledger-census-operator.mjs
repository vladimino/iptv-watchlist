// AIR-720 S-ledger: the read-only ledger census of the import operator. Offline; no production read or write. The tuples are built by the Worker's REAL encoder (vm-evaluated source).
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {ledgerCensus,readOnlyLedgerBucket,LEDGER_KEYS} from '../scripts/discovery-ledger-census.mjs';
import {operatorSha256,parseArgs,PINNED_FILES,READ_COMMANDS} from '../scripts/events-history-import-production.mjs';

const context=vm.createContext({console,Date,JSON,Map,Set,Math,Number,String,Array,Object,Promise,URL,TextEncoder,TextDecoder,Uint8Array});
vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/export \{[^}]+\};/g,'').replace(/export default/g,'globalThis.worker='),context);
const encode=reason=>vm.runInContext('(r)=>({event:discoveryReportFailedEvent({at:"2026-12-18T10:00:00.000Z",hourKey:"20261218T10",generation:"g1",reason:r,status:"failed",fault:null})})',context)(reason);
const tuple=(hourKey,status)=>vm.runInContext('(h,s)=>encodeDiscoveryReportFault(discoveryReportFailedEvent({at:h.slice(0,4)+"-"+h.slice(4,6)+"-"+h.slice(6,8)+"T"+h.slice(9,11)+":00:00.000Z",hourKey:h,generation:"g1",reason:"epg_priority",status:s,fault:null}))',context)(hourKey,status);
assert.ok(encode('epg_priority'));
const v1=JSON.parse(JSON.stringify(tuple('20261218T10','failed'))),v3=JSON.parse(JSON.stringify(tuple('20261218T11','interrupted')));
assert.equal(v1.length,5,'epg_priority is carried by the v2 five-element tuple');assert.equal(v3.length,6,'the interrupted carrier is the v3 six-element tuple');

// a client over a map of key -> JSON text, counting every call
const makeClient=(files,{failKey=null}={})=>{
 const calls=[];
 return {calls,async get(key){
  calls.push(key);
  if(key===failKey)throw new Error('boom');
  if(!(key in files))return null;
  const bytes=new TextEncoder().encode(files[key]);
  return {etag:'etag-'+key.slice(-8),body:new ReadableStream({start(controller){controller.enqueue(bytes);controller.close();}})};
 }};
};
const doc=faults=>JSON.stringify({schemaVersion:2,faults});
const [K1,K2,K3]=LEDGER_KEYS;

// 1. known zero: three absent keys, and empty arrays, are zero; exactly three GETs and nothing else
for(const files of [{},{[K1]:doc([]),[K2]:doc([]),[K3]:doc([])}]){
 const client=makeClient(files);const out=await ledgerCensus({client});
 assert.equal(out.summary.zero,true);assert.equal(out.summary.total,0);assert.deepEqual(client.calls,LEDGER_KEYS);
}
// 2. holds: real tuples of all three ledgers are decoded by the Worker's own decoder
{
 const client=makeClient({[K2]:doc([v1]),[K3]:doc([v3])});const out=await ledgerCensus({client});
 assert.equal(out.summary.zero,false);assert.equal(out.summary.total,2);assert.equal(out.summary.decodableLowerBound,2);
 assert.deepEqual(out.summary.keys,{[K1]:'absent',[K2]:'holds',[K3]:'holds'});
 assert.ok(out.detail.keys.every(item=>item.state==='absent'||item.etag!==null),'every observed object carries its ETag');
}
// 3. filtered / malformed / unknown are typed and never zero
{
 const filtered=await ledgerCensus({client:makeClient({[K2]:doc([v1,['junk']])})});
 assert.equal(filtered.summary.zero,false);assert.equal(filtered.summary.keys[K2],'filtered');assert.equal(filtered.summary.knownDropped,1);
 const malformed=await ledgerCensus({client:makeClient({[K2]:'not json'})});
 assert.equal(malformed.summary.zero,false);assert.equal(malformed.summary.total,null);assert.equal(malformed.summary.keys[K2],'malformed');
 const unknown=await ledgerCensus({client:makeClient({},{failKey:K3})});
 assert.equal(unknown.summary.zero,false);assert.equal(unknown.summary.total,null);assert.equal(unknown.summary.keys[K3],'unknown');
 const oversize=await ledgerCensus({client:makeClient({[K1]:'['+'0,'.repeat(3*1024*1024)+'0]'})});
 assert.equal(oversize.summary.keys[K1],'unknown');assert.equal(oversize.summary.zero,false);
}
// 4. the bucket is GET-only over exactly the three keys
{
 const client=makeClient({});const bucket=readOnlyLedgerBucket(client);
 for(const method of ['put','list','delete','head'])await assert.rejects(async()=>bucket[method]('events/discovery-report-faults.json','x'),/read_only/);
 await assert.rejects(()=>bucket.get('events/items/x.json'),/read_only/);
 assert.deepEqual(client.calls,[]);
}
// 5. the command is wired as a read command, pinned, and its forms are accepted
assert.ok(READ_COMMANDS.includes('ledger-census'));
for(const file of ['scripts/discovery-ledger-census.mjs','src/discovery-workflow.js'])assert.ok(PINNED_FILES.includes(file),file+' is pinned');
{
 const argv=['--ledger-census','--target','iptv','--confirm','ledger-census','--operator-sha256',operatorSha256(),'--go','https://example.test/go'];
 assert.equal(parseArgs(argv).command,'ledger-census');
 assert.throws(()=>parseArgs([...argv,'--deadline-ms','1000']),error=>error.reason==='usage');
}
console.log('discovery ledger census operator: zero/holds/filtered/malformed/unknown typed, GET-only over three keys, pinned read command');
