// AIR-720 S-count: the exact, UNFILTERED census of every carrier that can still owe an Event, for the switch window.
// Why not the Monitor facts (`readPublicationMonitorFacts`): those are `pub_mode=2` lower bounds that never count quarantined Prediction rows, the Started witnesses, the Poster outbox, Taste owed, or Discovery.
// This census is read-only and typed: every carrier is `counted` (an exact non-negative integer), `filtered` (a Discovery ledger dropped undecodable tuples: the owed meaning is unknown) or `unknown` (the read failed, returned no row, or returned a malformed aggregate).
// An unknown or filtered carrier is never a zero, `complete` is true only when EVERY carrier is counted, and `zero` is true only when complete and every count is 0. Each statement or object is its own observation:
// a zero here is not a stable zero (`consistency: 'per_statement_observations'`) and is never a drain or exclusion proof.
// It writes nothing and returns typed counts and timestamps only, never payloads, ids or keys. Discovery ledger typing reuses the Worker's own `inspectDiscoveryReportFaults` (no copied decoder).
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readEventAuthority,eventRoute} from './event-authority.js';
import {CHECKPOINT_KEY,parseCheckpoint,undelivered} from './catalog-poster-weekly.js';
import {STORE_PROFILE_SQL,profileOfStoreRows,storeAbsent} from './prediction-profile-store.js';

const D1_CARRIERS=Object.freeze([
 ['letterboxd_slot_event',"SELECT COUNT(*) AS n, MIN(at) AS oldest FROM letterboxd_slot_event WHERE status='pending'"],
 ['canonical_producer_outcome',"SELECT COUNT(*) AS n, MIN(at) AS oldest FROM canonical_producer_outcome WHERE state='pending'"],
 ['prediction_event_outbox_pending',"SELECT COUNT(*) AS n, MIN(since) AS oldest FROM prediction_event_outbox WHERE state='pending'"],
 ['prediction_event_outbox_quarantined',"SELECT COUNT(*) AS n, MIN(since) AS oldest FROM prediction_event_outbox WHERE state='quarantined'"],
 ['started_owed_witness',"SELECT COUNT(*) AS n, MIN(m.started_at) AS oldest FROM started_mark m WHERE m.last_event_json IS NOT NULL AND NOT EXISTS (SELECT 1 FROM event_record r WHERE r.id=json_extract(m.last_event_json,'$.id'))"],
]);
const EXTRA_CARRIERS=Object.freeze(['discovery_outbox','discovery_tick','discovery_residual_legacy','discovery_ledgers','poster_outbox','taste_owed']);
export const OWED_CENSUS_CARRIERS=Object.freeze([...D1_CARRIERS.map(([name])=>name),...EXTRA_CARRIERS]);
export const OWED_CENSUS_SQL=Object.freeze(Object.fromEntries(D1_CARRIERS));
const UNKNOWN=Object.freeze({state:'unknown',count:null,oldestAt:null});
const FILTERED=Object.freeze({state:'filtered',count:null,oldestAt:null});
const validCount=value=>(typeof value==='number'&&Number.isInteger(value)&&value>=0)||(typeof value==='string'&&/^\d+$/.test(value.trim()));
const stamp=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(Date.parse(value)).toISOString():null;
const counted=(count,oldestAt=null)=>({state:'counted',count,oldestAt});
const isDiscoveryEvent=entry=>Boolean(entry)&&typeof entry==='object'&&entry.type==='discovery'&&typeof entry.id==='string';
// Same fail-closed residual as `residualLegacy` in src/discovery-event-visibility-d1.js: a present tick plus every outbox entry that is not a typed Discovery Event.
const residualLegacy=record=>{
 const tick=record?.tick&&typeof record.tick==='object'?1:0;
 const outbox=Array.isArray(record?.outbox)?record.outbox:[];
 return tick+outbox.filter(entry=>!isDiscoveryEvent(entry)).length;
};
// AIR-1108: the same predicate as `tasteProfileUnchanged` in src/taste-profile-event-d1.js: a version that changed no content owes no Event.
const tasteProfileUnchanged=current=>current?.changeImpact?.scope==='identity'&&!(Array.isArray(current.changeImpact.changedFields)&&current.changeImpact.changedFields.length);
const tasteProfileEventId=version=>{const n=Number(version);return Number.isInteger(n)&&n>=1?'taste-profile-'+n:null;};
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const sha256=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const reverse13=ms=>String(9999999999999-ms).padStart(13,'0');
const tasteItemsKey=(id,at)=>'events/items/'+reverse13(Date.parse(at))+'-'+id+'.json';
const tastePubKey=id=>'events/pub/'+id+'.json';
const PROFILE_CURRENT_KEY='enrichment/profile/current.json';
const DISCOVERY_WORKFLOW_KEY='epg/discovery-workflow.json';
const SOURCE=path.join(path.dirname(fileURLToPath(import.meta.url)),'discovery-workflow.js');
let inspector=null;
function loadInspector(){
 if(inspector)return inspector;
 const context=vm.createContext({console:{log(){},error(){},warn(){}},Date,JSON,Map,Set,Math,Number,String,Array,Object,Promise,URL,TextEncoder,TextDecoder,Uint8Array});
 vm.runInContext(fs.readFileSync(SOURCE,'utf8').replace(/export \{[^}]+\};/g,'').replace(/export default/g,'globalThis.worker='),context);
 inspector=vm.runInContext('inspectDiscoveryReportFaults',context);
 return inspector;
}
async function first(env,statement,params=[]){
 const prepared=env.DB.prepare(statement);
 return (params.length?prepared.bind(...params):prepared.bind()).first();
}
async function readJson(bucket,key){
 if(!bucket||typeof bucket.get!=='function')return {state:'unknown'};
 let object;
 try{object=await bucket.get(key);}catch{return {state:'unknown'};}
 if(!object)return {state:'absent'};
 try{
  const body=typeof object.json==='function'?await object.json():JSON.parse(typeof object.text==='function'?await object.text():'');
  return {state:'ok',body,etag:object.etag??null};
 }catch{return {state:'invalid',etag:object.etag??null};}
}
function unknownCarriers(){return Object.fromEntries(OWED_CENSUS_CARRIERS.map(name=>[name,{...UNKNOWN}]));}
function finish(carriers,reason=null){
 const entries=OWED_CENSUS_CARRIERS.map(name=>[name,carriers[name]??UNKNOWN]);
 const complete=entries.every(([,item])=>item.state==='counted');
 return {complete,zero:complete&&entries.every(([,item])=>item.count===0),consistency:'per_statement_observations',...(reason?{reason}:{}),carriers:Object.fromEntries(entries)};
}
async function readD1Carrier(env,name,statement){
 try{
  const row=await first(env,statement);
  return validCount(row?.n)?counted(Number(row.n),stamp(row.oldest)):UNKNOWN;
 }catch{return UNKNOWN;}
}
async function readDiscoveryRecord(env){
 try{
  const authority=await first(env,"SELECT mode, cutover FROM discovery_authority WHERE id=1");
  if(authority?.mode==='d1'&&authority?.cutover==='open'){
   const row=await first(env,'SELECT payload_json FROM discovery_workflow WHERE id=1');
   if(!row||row.payload_json==null||row.payload_json==='')return {state:'unknown'};
   let record;try{record=JSON.parse(row.payload_json);}catch{return {state:'unknown'};}
   if(!record||typeof record!=='object'||Array.isArray(record))return {state:'unknown'};
   return {state:'ok',record};
  }
  // ADR 0162: an installed Discovery domain that is not d1/open is refused, never read as the R2 object. Only a proven uninstalled domain may use the R2 record.
  if(authority)return {state:'unknown'};
 }catch{
  // A missing discovery_authority table is the uninstalled stand-in; any other D1 failure is unknown.
  try{
   const present=await first(env,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='discovery_authority'");
   if(validCount(present?.n)&&Number(present.n)>0)return {state:'unknown'};
  }catch{return {state:'unknown'};}
 }
 const object=await readJson(env.BUCKET,DISCOVERY_WORKFLOW_KEY);
 if(object.state==='absent')return {state:'unknown'};
 if(object.state!=='ok'||!object.body||typeof object.body!=='object'||Array.isArray(object.body))return {state:'unknown'};
 return {state:'ok',record:object.body};
}
function discoveryCounts(record){
 if(!Array.isArray(record.outbox))return {discovery_outbox:UNKNOWN,discovery_tick:UNKNOWN,discovery_residual_legacy:UNKNOWN};
 if(record.tick!=null&&typeof record.tick!=='object')return {discovery_outbox:UNKNOWN,discovery_tick:UNKNOWN,discovery_residual_legacy:UNKNOWN};
 return {
  discovery_outbox:counted(record.outbox.length),
  discovery_tick:counted(record.tick&&typeof record.tick==='object'?1:0),
  discovery_residual_legacy:counted(residualLegacy(record)),
 };
}
async function readDiscoveryLedgers(env){
 if(!env?.BUCKET||typeof env.BUCKET.get!=='function')return UNKNOWN;
 try{
  const census=await loadInspector()({BUCKET:env.BUCKET});
  if(!census||!Array.isArray(census.keys)||census.keys.length!==3)return UNKNOWN;
  if(census.keys.some(item=>item.state==='unknown'||item.state==='malformed'))return UNKNOWN;
  if(census.keys.some(item=>item.state==='filtered'))return FILTERED;
  if(!census.keys.every(item=>item.state==='absent'||item.state==='empty'||item.state==='holds'))return UNKNOWN;
  if(census.total===null||!validCount(census.total))return UNKNOWN;
  return counted(Number(census.total));
 }catch{return UNKNOWN;}
}
async function readPosterOutbox(env){
 const object=await readJson(env.BUCKET,CHECKPOINT_KEY);
 if(object.state==='unknown'||object.state==='invalid')return UNKNOWN;
 if(object.state==='absent')return counted(0);
 const checkpoint=parseCheckpoint(object.body);
 if(!checkpoint)return UNKNOWN;
 return counted(undelivered(checkpoint).length);
}
async function readCurrentProfile(env){
 let mode=null;
 try{
  const row=await first(env,'SELECT mode, writes FROM prediction_domain_authority WHERE id=1');
  if(row){
   if(row.mode==='d1'&&(row.writes==='open'||row.writes==='held'))mode='d1';
   else if(row.mode==='r2')mode='r2';
   else return {state:'unknown'};
  }
 }catch{
  try{
   const present=await first(env,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='prediction_domain_authority'");
   if(validCount(present?.n)&&Number(present.n)>0)return {state:'unknown'};
  }catch{return {state:'unknown'};}
 }
 if(mode==='d1'){
  // AIR-1192: a switched store is the only authority; the legacy row no longer follows publications.
  try{const current=profileOfStoreRows((await env.DB.prepare(STORE_PROFILE_SQL).bind().all()).results||[]);if(current)return {state:'ok',current};}
  catch(error){if(!storeAbsent(error))return {state:'unknown'};}
  let row;
  try{row=await first(env,'SELECT version, profile_hash AS profileHash, r2_key AS r2Key, content_sha256 AS contentSha256 FROM prediction_profile WHERE active=1');}
  catch{return {state:'unknown'};}
  if(!row)return {state:'absent'};
  if(!Number.isInteger(Number(row.version))||Number(row.version)<1||typeof row.r2Key!=='string'||!row.r2Key||typeof row.contentSha256!=='string'||!/^[0-9a-f]{64}$/.test(row.contentSha256))return {state:'unknown'};
  const object=await readJson(env.BUCKET,row.r2Key);
  if(object.state!=='ok'||!object.body||typeof object.body!=='object')return {state:'unknown'};
  if(Number(object.body.version)!==Number(row.version)||object.body.profileHash!==row.profileHash||sha256(object.body)!==row.contentSha256)return {state:'unknown'};
  return {state:'ok',current:object.body};
 }
 const object=await readJson(env.BUCKET,PROFILE_CURRENT_KEY);
 if(object.state==='absent')return {state:'absent'};
 if(object.state!=='ok'||!object.body||typeof object.body!=='object'||Array.isArray(object.body))return {state:'unknown'};
 return {state:'ok',current:object.body};
}
async function tasteEventPresent(env,current){
 const id=tasteProfileEventId(current.version);
 if(!id||typeof current.updatedAt!=='string'||!Number.isFinite(Date.parse(current.updatedAt)))return {state:'unknown'};
 let route;
 try{route=eventRoute(await readEventAuthority(env));}catch{return {state:'unknown'};}
 if(route==='d1'){
  try{
   const row=await first(env,'SELECT COUNT(*) AS n FROM event_record WHERE id=?',[id]);
   if(!validCount(row?.n))return {state:'unknown'};
   return {state:'ok',present:Number(row.n)>0};
  }catch{return {state:'unknown'};}
 }
 if(route!=='legacy')return {state:'unknown'};
 const keys=Number(current.publicationMode)===2?[tastePubKey(id)]:[tasteItemsKey(id,current.updatedAt),tastePubKey(id)];
 let present=false;
 for(const key of keys){
  const object=await readJson(env.BUCKET,key);
  if(object.state==='unknown'||object.state==='invalid')return {state:'unknown'};
  if(object.state==='ok'){
   if(object.body?.id!==id||object.body?.type!=='taste_profile')return {state:'unknown'};
   present=true;
  }
 }
 return {state:'ok',present};
}
async function readTasteOwed(env){
 const profile=await readCurrentProfile(env);
 if(profile.state==='unknown')return UNKNOWN;
 if(profile.state==='absent')return counted(0);
 if(profile.current.tasteProfileEventExpected!==true||tasteProfileUnchanged(profile.current))return counted(0);
 const event=await tasteEventPresent(env,profile.current);
 if(event.state!=='ok')return UNKNOWN;
 return counted(event.present?0:1,stamp(profile.current.updatedAt));
}
export async function readOwedCensus(env){
 if(!env?.DB||typeof env.DB.prepare!=='function')return finish(unknownCarriers(),'owed_census_no_database');
 const carriers=unknownCarriers();
 await Promise.all([
  ...D1_CARRIERS.map(async([name,statement])=>{carriers[name]=await readD1Carrier(env,name,statement);}),
  (async()=>{
   const discovery=await readDiscoveryRecord(env);
   Object.assign(carriers,discovery.state==='ok'?discoveryCounts(discovery.record):{discovery_outbox:UNKNOWN,discovery_tick:UNKNOWN,discovery_residual_legacy:UNKNOWN});
  })(),
  (async()=>{carriers.discovery_ledgers=await readDiscoveryLedgers(env);})(),
  (async()=>{carriers.poster_outbox=await readPosterOutbox(env);})(),
  (async()=>{carriers.taste_owed=await readTasteOwed(env);})(),
 ]);
 return finish(carriers);
}
