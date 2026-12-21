// AIR-720 S-ledger: invoke the EXISTING bounded Discovery report-fault drain. This module adds no drain algorithm:
// it loads the Worker's own `deliverDiscoveryReportFaults` and `writeDiscoveryEvent` (no copied codec, no second
// journal writer) and refuses to call them unless the read-only census is a typed `holds` or a known zero.
// Unknown, malformed or filtered is a STOP and is never cleaned. A sequential zero after the drain is not a drain proof.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import * as EventAuthority from '../src/event-authority.js';
import {commitPublishedPayload,discoveryNewMode,publicationConfig} from '../src/event-publication.js';
import {LEDGER_KEYS,ledgerCensus} from './discovery-ledger-census.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export const DRAIN_BOUND=64;
const STOP_STATES=new Set(['unknown','malformed','filtered']);
const ZERO_STATES=new Set(['absent','empty']);

export class DrainStop extends Error{
 constructor(reason,exit=3,details={}){super(reason);this.name='DrainStop';this.reason=reason;this.exit=exit;this.details=details;}
}

export function censusStopReason(census){
 const keys=census?.detail?.keys??census?.keys;
 if(!Array.isArray(keys)||keys.length!==LEDGER_KEYS.length)return 'ledger_census_unknown';
 for(const item of keys){
  if(!item||typeof item.state!=='string')return 'ledger_census_unknown';
  if(STOP_STATES.has(item.state))return 'ledger_'+item.state;
 }
 if(census.zero===true||census.summary?.zero===true)return null;
 if(keys.every(item=>item.state==='holds'||ZERO_STATES.has(item.state)))return null;
 return 'ledger_census_unknown';
}

export function censusClientFromBucket(bucket){
 return {async get(key){
  if(!LEDGER_KEYS.includes(key))throw new Error('ledger_census_read_only');
  const object=await bucket.get(key);
  if(!object)return null;
  const text=typeof object.text==='function'?await object.text():JSON.stringify(await object.json());
  const bytes=new TextEncoder().encode(text);
  return {etag:object.etag??null,body:new ReadableStream({start(controller){controller.enqueue(bytes);controller.close();}})};
 }};
}

let runtime=null;
function loadRuntime(){
 if(runtime)return runtime;
 const context=vm.createContext({
  console:{log(){},error(){},warn(){}},Date,JSON,Map,Set,Math,Number,String,Array,Object,Promise,URL,
  TextEncoder,TextDecoder,Uint8Array,Response,Request,Headers,AbortSignal,crypto:globalThis.crypto,
  EventAuthority,commitPublishedPayload,discoveryNewMode
 });
 for(const file of ['src/discovery-workflow.js','src/worker.js']){
  vm.runInContext(fs.readFileSync(path.join(ROOT,file),'utf8').replace(/export \{[^}]+\};/g,'').replace(/export default/g,'globalThis.worker='),context);
 }
 runtime={
  drain:vm.runInContext('deliverDiscoveryReportFaults',context),
  inspect:vm.runInContext('inspectDiscoveryReportFaults',context),
  write:vm.runInContext('writeDiscoveryEvent',context)
 };
 if(typeof runtime.drain!=='function'||typeof runtime.inspect!=='function'||typeof runtime.write!=='function')throw new DrainStop('drain_runtime_unavailable',3);
 return runtime;
}

export function requirePublicationFlag(value){
 if(value===undefined||value===null||String(value)==='')throw new DrainStop('events_publication_required',2);
 try{publicationConfig({EVENTS_PUBLICATION:String(value)});}
 catch{throw new DrainStop('events_publication_invalid',2);}
 return String(value);
}

async function readCensus(bucket){
 return ledgerCensus({client:censusClientFromBucket(bucket)});
}

// One invocation of the existing drain: census, fail-closed gate, at most 64 oldest entries, census again.
// Does not loop. Does not treat a sequential zero as exclusion of a late enqueue.
export async function invokeBoundedDrain({env,eventsPublication}={}){
 if(!env?.BUCKET||typeof env.BUCKET.get!=='function'||typeof env.BUCKET.put!=='function')throw new DrainStop('bucket_required',3);
 if(!env?.DB)throw new DrainStop('binding_required',3);
 const publication=requirePublicationFlag(eventsPublication);
 const workerEnv={...env,EVENTS_PUBLICATION:publication};
 const before=await readCensus(env.BUCKET);
 const blocked=censusStopReason(before);
 if(blocked)throw new DrainStop(blocked,3,{census:before.summary,writes:false});
 let authority;
 try{authority=await EventAuthority.readEventAuthority(workerEnv);}
 catch{throw new DrainStop('event_authority_unavailable',3,{census:before.summary,writes:false});}
 let route;
 try{route=EventAuthority.eventRoute(authority);}
 catch{throw new DrainStop('event_authority_unavailable',3,{census:before.summary,writes:false});}
 if(route!=='legacy')throw new DrainStop('events_route_not_legacy',3,{census:before.summary,writes:false,route});
 if(authority.admission?.closed===true)throw new DrainStop('admission_closed',3,{census:before.summary,writes:false});
 if(before.summary.zero===true){
  return {command:'ledger-drain',wrote:false,bound:DRAIN_BOUND,drain:null,before:before.summary,after:before.summary,drainProof:false,consistency:'per_object_observations'};
 }
 const drain=await loadRuntime().drain(workerEnv);
 if(drain?.skipped)throw new DrainStop('drain_skipped',3,{census:before.summary,drain,writes:null});
 if(drain?.pending===null)throw new DrainStop('drain_uncertain',3,{census:before.summary,drain,writes:null,reconciliationRequired:true});
 const after=await readCensus(env.BUCKET);
 const afterBlocked=censusStopReason(after);
 if(afterBlocked)throw new DrainStop(afterBlocked,3,{census:after.summary,drain,writes:true});
 return {
  command:'ledger-drain',wrote:true,bound:DRAIN_BOUND,drain,before:before.summary,after:after.summary,
  drainProof:false,consistency:'per_object_observations'
 };
}
