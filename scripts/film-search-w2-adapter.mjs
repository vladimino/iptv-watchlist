// AIR-878 S5b W2: the thin prepare/bind/first/all/run/batch wiring between the canonical writers and
// the Cloudflare D1 REST query endpoint, for the shadow provider-path experiment only (GO envelope:
// docs/evidence/architecture/air-878-s5b-w2-go-envelope-2026-12-08.md). It is an operator script
// module, never bundled into the Worker and never imported by src/.
//
// Contract, deliberately stricter than the generic operator adapter (scripts/d1-adapter.mjs), whose
// transaction/inspect semantics are for production operators and are NOT reused here:
//  - exactly ONE provider attempt per call at POST .../d1/database/{id}/query (the D1 REST query
//    endpoint accepts a single {sql} or a {batch:[...]} body there): a real writer batch goes out as
//    that one request, never per-statement execution and never split. Nothing is retried or replayed:
//    any failure (network, HTTP, statement refusal, unproven batch, malformed result shape) throws
//    W2AdapterError after that single attempt.
//  - every provider response is recorded raw in `requests` (rendered SQL, bound parameters, bytes,
//    response meta) so the harness can account statements/binds/bytes and prove rows_written from the
//    provider meta itself; missing or non-numeric meta is surfaced, never defaulted to zero.
//  - an instance built with `readOnly: true` (the production export instance) exposes no writable
//    surface at all: `db.prepare` itself throws, and `exportRead` pre-screens every statement through
//    the shared read-only allowlist (`assertReadOnly` from schema-preflight.mjs) before anything is
//    sent — a post-write rows_written check would be too late. Exports additionally require exactly
//    one successful result with a rows array and actual finite, non-negative meta.
//  - batch size guards are the adapter's existing limits (statement count / total bytes) applied
//    BEFORE sending; a batch over them is refused locally, never split.
import {renderSql} from './d1-adapter.mjs';
import {assertReadOnly} from './schema-preflight.mjs';

export class W2AdapterError extends Error{
 constructor(code,message,details={}){
  super(message);this.name='W2AdapterError';this.code=code;this.details=details;
 }
}
const num=value=>typeof value==='number'&&Number.isFinite(value)?value:null;

export function createW2Adapter({target,databaseId,fetchImpl=fetch,timeoutMs=120000,readOnly=false,requests:sharedRequests}={}){
 const accountId=String(target?.accountId||'').trim();
 const apiToken=String(target?.apiToken||'').trim();
 const endpoint=String(target?.endpoint||'https://api.cloudflare.com/client/v4').trim().replace(/\/$/,'');
 const maxBatchStatements=target?.maxBatchStatements??1000;
 const maxBatchBytes=target?.maxBatchBytes??1024*1024;
 if(!/^[0-9a-f]{32}$/.test(accountId))throw new W2AdapterError('configuration','target accountId must be the 32-character account id');
 if(!apiToken)throw new W2AdapterError('configuration','target apiToken is required');
 if(!/^[0-9a-f-]{36}$/.test(String(databaseId||'')))throw new W2AdapterError('configuration','databaseId must be a database uuid');
 const base=endpoint+'/accounts/'+accountId+'/d1/database/'+databaseId;
 const headers={Authorization:'Bearer '+apiToken,'Content-Type':'application/json'};
 const requests=sharedRequests||[];
 async function send(kind,body,{write=false}={}){
  const started=performance.now();
  let response,payload=null;
  try{
   response=await fetchImpl(base+'/query',{method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
  }catch(error){
   requests.push({kind,status:null,elapsedMs:Math.round(performance.now()-started),error:String(error?.message||error)});
   throw new W2AdapterError('provider_network','D1 request failed in transit; not retried',{cause:String(error?.message||error)});
  }
  try{payload=await response.json();}catch{payload=null;}
  const elapsedMs=Math.round(performance.now()-started);
  if(!response.ok||payload?.success===false){
   const message=payload?.errors?.[0]?.message||payload?.errors?.[0]?.code||('HTTP '+response.status);
   requests.push({kind,status:response.status,elapsedMs,error:String(message)});
   throw new W2AdapterError(write?'provider_write_refused':'provider_refused',String(message),{status:response.status});
  }
  return {payload,elapsedMs};
 }
 function record(kind,statements,status,elapsedMs,metas){
  requests.push({kind,status,elapsedMs,
   statements:statements.map(s=>({sql:s.rendered,binds:s.params.length,bytes:Buffer.byteLength(s.rendered,'utf8')})),
   metas});
 }
 const metaOf=item=>({rows_read:num(item?.meta?.rows_read),rows_written:num(item?.meta?.rows_written),duration:num(item?.meta?.duration)});
 async function queryOne(entry,{write=false}={}){
  if(write&&readOnly)throw new W2AdapterError('read_only_instance','this instance is read-only (production exports); writes are refused before sending');
  const {payload,elapsedMs}=await send('query',{sql:entry.rendered},{write});
  const results=Array.isArray(payload?.result)?payload.result:null;
  const item=results&&results.length===1?results[0]:null;
  if(!item||item.success!==true||!Array.isArray(item.results)){
   requests.push({kind:'query',status:200,elapsedMs,error:String(item?.error||'malformed single-statement result shape')});
   throw new W2AdapterError('provider_shape','expected exactly one successful result with a rows array',{reported:results?results.length:null});
  }
  record('query',[entry],200,elapsedMs,[metaOf(item)]);
  return item;
 }
 function bound(sql,params){
  const rendered=renderSql(sql,params);
  return {
   sql,params,rendered,
   async first(){const item=await queryOne({rendered,params});return item.results?.[0]??null;},
   async all(){const item=await queryOne({rendered,params});return {results:item.results||[]};},
   async run(){return queryOne({rendered,params},{write:true});},
  };
 }
 const db=Object.freeze({
  prepare(sql){
   if(readOnly)throw new W2AdapterError('read_only_instance','read-only instance exposes no prepare surface; production reads go only through exportRead');
   return {bind:(...params)=>bound(String(sql),params)};
  },
  async batch(prepared){
   if(readOnly)throw new W2AdapterError('read_only_instance','this instance is read-only (production exports); batches are refused before sending');
   if(!Array.isArray(prepared)||!prepared.length)throw new W2AdapterError('batch_empty','batch requires at least one prepared statement');
   const entries=prepared.map(item=>{
    if(!item||typeof item.sql!=='string')throw new W2AdapterError('batch_shape','batch items must come from prepare().bind()');
    const rendered=item.rendered??renderSql(item.sql,item.params||[]);
    return {sql:item.sql,params:item.params||[],rendered};
   });
   const bytes=entries.reduce((sum,e)=>sum+Buffer.byteLength(e.rendered,'utf8'),0);
   if(entries.length>maxBatchStatements||bytes>maxBatchBytes)throw new W2AdapterError('batch_too_large',`batch of ${entries.length} statements / ${bytes} bytes exceeds the configured limits; refused before sending, never split`,{statements:entries.length,bytes,maxBatchStatements,maxBatchBytes});
   const {payload,elapsedMs}=await send('batch',{batch:entries.map(e=>({sql:e.rendered}))},{write:true});
   const results=Array.isArray(payload?.result)?payload.result:[];
   const failed=results.find(item=>!item||item.success!==true||!Array.isArray(item.results));
   if(failed||results.length!==entries.length){
    requests.push({kind:'batch',status:200,elapsedMs,error:String(failed?.error||'batch response did not prove every statement')});
    throw new W2AdapterError('batch_refused','batch response did not prove every statement; not retried',{reported:results.length,expected:entries.length});
   }
   record('batch',entries,200,elapsedMs,results.map(metaOf));
   return results;
  },
 });
 // Migration files are scripts, not bound statements. A literal '?' stays in the SQL.
 async function rawBatch(statements){
  if(readOnly)throw new W2AdapterError('read_only_instance','this instance is read-only; raw batches are refused before sending');
  if(!Array.isArray(statements)||!statements.length)throw new W2AdapterError('batch_empty','raw batch requires at least one statement');
  const entries=statements.map(sql=>{
   if(typeof sql!=='string'||!sql.trim())throw new W2AdapterError('batch_shape','raw batch statements must be non-empty SQL text');
   return {sql,params:[],rendered:sql};
  });
  const bytes=entries.reduce((sum,entry)=>sum+Buffer.byteLength(entry.rendered,'utf8'),0);
  if(entries.length>maxBatchStatements||bytes>maxBatchBytes)throw new W2AdapterError('batch_too_large',`raw batch of ${entries.length} statements / ${bytes} bytes exceeds the configured limits; refused before sending, never split`,{statements:entries.length,bytes,maxBatchStatements,maxBatchBytes});
  const {payload,elapsedMs}=await send('batch',{batch:entries.map(entry=>({sql:entry.rendered}))},{write:true});
  const results=Array.isArray(payload?.result)?payload.result:[];
  const failed=results.find(item=>!item||item.success!==true||!Array.isArray(item.results));
  if(failed||results.length!==entries.length){
   requests.push({kind:'batch',status:200,elapsedMs,error:String(failed?.error||'batch response did not prove every statement')});
   throw new W2AdapterError('batch_refused','raw batch response did not prove every statement; not retried',{reported:results.length,expected:entries.length});
  }
  record('batch',entries,200,elapsedMs,results.map(metaOf));
  return results;
 }
 async function describe(){
  const response=await fetchImpl(base,{method:'GET',headers,redirect:'error',signal:AbortSignal.timeout(timeoutMs)}).catch(error=>{throw new W2AdapterError('provider_network','identity read failed in transit; not retried',{cause:String(error?.message||error)});});
  let payload=null;try{payload=await response.json();}catch{payload=null;}
  if(!response.ok)throw new W2AdapterError('provider_refused','identity read refused',{status:response.status});
  return {uuid:payload?.result?.uuid??null,name:payload?.result?.name??null};
 }
 // One production export read: exactly one successful statement result with actual numeric meta.
 // Missing/non-numeric meta or rows_written !== 0 is a refusal, never a defaulted zero — the generic
 // adapter's inspect() defaults missing meta to 0 and must not be used for GO-accounted exports.
 async function exportRead(sql){
  const screened=assertReadOnly(sql);
  const entry={rendered:screened,params:[]};
  const item=await queryOne(entry);
  const meta=metaOf(item);
  if(meta.rows_read===null||meta.rows_written===null||meta.duration===null||meta.rows_read<0||meta.rows_written<0||meta.duration<0)throw new W2AdapterError('export_meta_invalid','export response lacks actual numeric rows_read/rows_written/duration meta');
  if(meta.rows_written!==0)throw new W2AdapterError('export_wrote_rows','export response wrote rows: '+meta.rows_written);
  return {rows:item.results||[],meta};
 }
 // A second pool on the same database and the same request log. decorate(init) must return the fetch init.
 function bindFetch(decorate){
  if(typeof decorate!=='function')throw new W2AdapterError('configuration','bindFetch requires a request decorator');
  return createW2Adapter({
   target,databaseId,timeoutMs,readOnly,requests,
   fetchImpl:(url,init)=>fetchImpl(url,decorate({...init})),
  });
 }
 return Object.freeze({db,requests,describe,exportRead,rawBatch,readOnly:!!readOnly,databaseId,bindFetch});
}
