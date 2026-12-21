// AIR-720 S-ledger (Controller direction on #1647, review 6425417512): a READ-ONLY census of the three Discovery report-fault ledgers for the import operator's R2-read transport.
// It reuses the Worker's own `inspectDiscoveryReportFaults` (decoder, key mapping, typed states absent/empty/holds/filtered/malformed/unknown) by evaluating src/discovery-workflow.js
// in a bare vm context: no copy of the codec. The bucket handed to that code is a GET-only shim over the read-only R2 client, restricted to the three exact ledger keys; any
// other key, `put`, `list` or `delete` throws, so this module cannot write and cannot read another object. A zero is reported only when every key is absent or empty; an unreadable, malformed or
// partly undecodable ledger is never zero (the existing typed states carry through). Per-object observations are NOT a snapshot: a late enqueue between the reads is excluded only by the window's
// exclusion proof, never by this census.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
const SOURCE=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','src','discovery-workflow.js');
export const LEDGER_KEYS=Object.freeze(['events/discovery-report-faults.json','events/discovery-report-faults-v2.json','events/discovery-report-faults-v3.json']);
const MAX_LEDGER_BYTES=4*1024*1024;
async function readText(body){
 const reader=body.getReader(),chunks=[];let size=0;
 for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_LEDGER_BYTES){await reader.cancel();throw new Error('ledger_too_large');}chunks.push(value);}
 return Buffer.concat(chunks).toString('utf8');
}
export function readOnlyLedgerBucket(client){
 const refuse=()=>{throw new Error('ledger_census_read_only');};
 return {
  async get(key){
   if(!LEDGER_KEYS.includes(key))refuse();
   const object=await client.get(key);
   if(!object)return null;
   const text=await readText(object.body);
   return {etag:object.etag??null,json:async()=>JSON.parse(text)};
  },
  put:refuse,list:refuse,delete:refuse,head:refuse
 };
}
let inspector=null;
function loadInspector(){
 if(inspector)return inspector;
 const context=vm.createContext({console:{log(){},error(){},warn(){}},Date,JSON,Map,Set,Math,Number,String,Array,Object,Promise,URL,TextEncoder,TextDecoder,Uint8Array});
 vm.runInContext(fs.readFileSync(SOURCE,'utf8').replace(/export \{[^}]+\};/g,'').replace(/export default/g,'globalThis.worker='),context);
 inspector=vm.runInContext('inspectDiscoveryReportFaults',context);
 return inspector;
}
export async function ledgerCensus({client}){
 const census=await loadInspector()({BUCKET:readOnlyLedgerBucket(client)});
 // plain data out of the vm realm
 const keys=census.keys.map(item=>({key:String(item.key),state:String(item.state),etag:item.etag===null?null:String(item.etag),entries:item.entries===null?null:Number(item.entries),dropped:item.dropped===null?null:Number(item.dropped)}));
 const summary={command:'ledger-census',zero:census.zero===true,total:census.total===null?null:Number(census.total),decodableLowerBound:Number(census.decodableLowerBound),knownDropped:Number(census.knownDropped),consistency:String(census.consistency),keys:Object.fromEntries(keys.map(item=>[item.key,item.state]))};
 return {summary,detail:{...summary,keys}};
}
