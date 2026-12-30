// The Cloudflare D1 HTTP adapter and target configuration for the operator scripts, extracted from the retired backfill executor (scripts/d1-backfill.mjs) without semantic changes: the environment names (D1_BACKFILL_*), endpoint/token/target restrictions and the retry, error and strict-response rules are unchanged. A write whose outcome is unknown is never retried; see createD1Adapter.
import {ExportError} from './migration-export.mjs';
export const TARGET_DATABASE_NAME='iptv';
export const DEFAULT_ENDPOINT='https://api.cloudflare.com/client/v4';
// Conservative defaults. A unit above either cap stops the run. A unit is never split across requests.
export const DEFAULT_MAX_BATCH_STATEMENTS=1000;
export const DEFAULT_MAX_BATCH_BYTES=1024*1024;
const TRANSIENT=new Set([429,500,502,503,504]);
const sleepFor=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
// Every failure except a rejected statement is fatal to the run: it says nothing about the data and must not be booked as a conflict.
export class D1Error extends Error{constructor(kind,message,details={}){super(message);this.name='D1Error';this.kind=kind;this.details=details;this.fatal=kind!=='statement';}}
// The target comes from the local environment only. One database. A leftover scratch id in the environment is not read.
export function readTarget(env=process.env){
 const accountId=String(env.D1_BACKFILL_ACCOUNT_ID||'').trim(),apiToken=String(env.D1_BACKFILL_API_TOKEN||'').trim();
 const databaseId=String(env.D1_BACKFILL_DATABASE_ID||'').trim();
 const databaseName=String(env.D1_BACKFILL_DATABASE_NAME||TARGET_DATABASE_NAME).trim();
 if(!/^[0-9a-f]{32}$/.test(accountId))throw new ExportError('configuration','D1_BACKFILL_ACCOUNT_ID must be the 32-character account id');
 if(!apiToken)throw new ExportError('configuration','D1_BACKFILL_API_TOKEN is required in the environment');
 if(!/^[0-9a-f-]{36}$/.test(databaseId))throw new ExportError('configuration','D1_BACKFILL_DATABASE_ID must be the database uuid');
 if(!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(databaseName))throw new ExportError('configuration','D1_BACKFILL_DATABASE_NAME is not a database name');
 const endpoint=endpointFor(env.D1_BACKFILL_ENDPOINT);
 const maxBatchStatements=bounded(env.D1_BACKFILL_MAX_BATCH_STATEMENTS,DEFAULT_MAX_BATCH_STATEMENTS),maxBatchBytes=bounded(env.D1_BACKFILL_MAX_BATCH_BYTES,DEFAULT_MAX_BATCH_BYTES);
 return {accountId,apiToken,databaseId,databaseName,endpoint,endpointOverride:!!String(env.D1_BACKFILL_ENDPOINT||'').trim(),maxBatchStatements,maxBatchBytes};
}
function bounded(value,fallback){if(value==null||value==='')return fallback;const number=Number(value);if(!Number.isInteger(number)||number<1)throw new ExportError('configuration','Batch limits must be positive integers');return number;}
export function endpointFor(override){
 const value=String(override||'').trim();
 if(!value)return DEFAULT_ENDPOINT;
 let url;try{url=new URL(value);}catch{throw new ExportError('configuration','D1_BACKFILL_ENDPOINT is not a URL');}
 const loopback=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
 if(url.protocol!=='https:'&&!(url.protocol==='http:'&&loopback))throw new ExportError('configuration','D1_BACKFILL_ENDPOINT must be https, or http on loopback for a local test server');
 return url.origin+url.pathname.replace(/\/$/,'');
}

// Parameters are rendered as literals, as the SQLite adapter does, because one HTTP batch carries many statements with different values.
export function renderSql(sql,params=[]){let index=0;const text=sql.replace(/\?/g,()=>{if(index>=params.length)throw new Error('Missing SQL parameter');return literal(params[index++]);});if(index!==params.length)throw new Error('Unused SQL parameter');return text;}
function literal(value){if(value==null)return 'NULL';if(typeof value==='number'){if(!Number.isFinite(value))throw new Error('Bad SQL number');return String(value);}if(typeof value==='boolean')return value?'1':'0';return "'"+String(value).replaceAll("'","''")+"'";}
// The D1 HTTP adapter. Reads are single statements. Writes buffered inside transaction() go out as ONE request whose
// body is {sql}: the statements joined by newlines. That is the request the scratch measurement exercised. executeRendered
// stays a separate {batch} body for callers that already send one. A write whose outcome is unknown (the connection
// failed after sending, a transient status, or a success body that does not prove every statement) is never retried:
// the run stops and the next run reconciles through the importer's read-back.
export function createD1Adapter({target,databaseId,fetchImpl=fetch,retries=4,sleep=sleepFor,timeoutMs=120000}){
 const stats={requests:0,reads:0,batches:0,statements:0,largestBatchStatements:0,largestBatchBytes:0,retries:0};
 const state={buffer:null};
 const base=target.endpoint+'/accounts/'+target.accountId+'/d1/database/'+databaseId;
 const headers={Authorization:'Bearer '+target.apiToken,'Content-Type':'application/json'};
 async function request(method,url,body,{write=false}={}){
  for(let attempt=0;;attempt++){
   stats.requests++;
   let response;
   try{response=await fetchImpl(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(timeoutMs)});}
   catch(error){
    if(write)throw new D1Error('write_uncertain','A write request failed in transit; its outcome is unknown and it is not retried');
    if(attempt<retries){stats.retries++;await sleep(100*2**attempt);continue;}
    throw new D1Error('network','D1 request failed after retries');
   }
   let payload=null;try{payload=await response.json();}catch{payload=null;}
   // A transient status on a write says nothing about whether the batch committed: never repeat it, stop and reconcile on the next run.
   if(write&&TRANSIENT.has(response.status))throw new D1Error('write_uncertain','A write request answered HTTP '+response.status+'; its outcome is unknown and it is not retried',{status:response.status});
   if(TRANSIENT.has(response.status)&&attempt<retries){stats.retries++;await sleep(100*2**attempt);continue;}
   if(response.status===401||response.status===403)throw new D1Error('authorization','D1 credential was refused');
   if(!response.ok||payload?.success===false){const message=payload?.errors?.[0]?.message||('D1 request failed with HTTP '+response.status);throw new D1Error(write?'statement':'request',message,{status:response.status});}
   return payload;
  }
 }
 async function query(sql){
  const payload=await request('POST',base+'/query',{sql});
  const results=Array.isArray(payload?.result)?payload.result:[];
  if(results.some(item=>item&&item.success===false))throw new D1Error('statement',results.find(item=>item.success===false)?.error||'A statement failed');
  return results;
 }
 function proveWrite(payload,expected){
  const results=Array.isArray(payload?.result)?payload.result:[];
  const failed=results.find(item=>item&&item.success===false);
  if(failed)throw new D1Error('statement',failed.error||'A statement failed');
  if(results.length!==expected||results.some(item=>item?.success!==true))throw new D1Error('write_uncertain','A write response did not prove every statement; its outcome is unknown and it is not retried',{expected,reported:results.length});
 }
 return {
  stats,
  async describe(){const payload=await request('GET',base,undefined);const result=payload?.result||{};return {uuid:result.uuid??null,name:result.name??null};},
  run(sql,params=[]){
   const statement=renderSql(sql,params)+';';
   if(state.buffer){state.buffer.push(statement);return Promise.resolve();}
   stats.batches++;stats.statements++;
   return request('POST',base+'/query',{sql:statement},{write:true}).then(payload=>{proveWrite(payload,1);});
  },
  async get(sql,params=[]){const rows=await this.all(sql,params);return rows[0]??null;},
  async all(sql,params=[]){
   if(state.buffer)throw new Error('Read inside the import transaction');
   stats.reads++;
   const results=await query(renderSql(sql,params)+';');
   return results[0]?.results||[];
  },
  // A read whose answer MUST carry a result array: a response without one is an error, never an empty table (the window operator's reads; `all` turns it into []).
  // `exact` (the family (b) dry run, AIR-622): the answer must be exactly ONE statement result that states `success: true` and carries the rows array.
  async allStrict(sql,params=[],{exact=false}={}){
   if(state.buffer)throw new Error('Read inside the import transaction');
   stats.reads++;
   const results=await query(renderSql(sql,params)+';');
   if(exact&&(results.length!==1||results[0]?.success!==true))throw new D1Error('statement','A read response was not exactly one successful statement result');
   if(!results[0]||!Array.isArray(results[0].results))throw new D1Error('statement','A read response carried no result rows array');
   return results[0].results;
  },
  // A preflight read. Refuses anything that is not a single SELECT, and refuses a response that wrote rows.
  async inspect(sql,params=[]){
   if(state.buffer)throw new Error('Read inside the import transaction');
   const text=renderSql(sql,params).trim();
   if(!/^select\b/i.test(text))throw new D1Error('statement','inspect accepts a SELECT only');
   stats.reads++;
   const results=await query(text+';');
   const item=results[0]||{};
   const rowsWritten=Number(item.meta?.rows_written??0);
   if(!Number.isFinite(rowsWritten)||rowsWritten!==0)throw new D1Error('statement','A read changed rows');
   return {rows:item.results||[],rowsRead:Number(item.meta?.rows_read??0),rowsWritten,bookmark:typeof item.meta?.bookmark==='string'?item.meta.bookmark:null};
  },
  // A read-only batch: every statement must be a SELECT, sent as one {batch} body, and the response must prove it wrote nothing.
  // Returns one row array per statement, in order. A read follows the read retry policy.
  async readBatch(statements){
   if(state.buffer)throw new Error('Read inside the import transaction');
   const rendered=statements.map(sql=>{const text=String(sql).trim().replace(/;+$/,'');if(!/^select\b/i.test(text)||text.includes(';'))throw new D1Error('statement','readBatch accepts SELECT statements only');return {sql:text+';'};});
   if(!rendered.length)return [];
   stats.reads++;
   const payload=await request('POST',base+'/query',{batch:rendered});
   const results=Array.isArray(payload?.result)?payload.result:[];
   if(results.length!==rendered.length||results.some(item=>!item||item.success!==true))throw new D1Error('statement','A read batch response did not prove every statement');
   if(results.some(item=>Number(item.meta?.rows_written??0)!==0))throw new D1Error('statement','A read changed rows');
   return results.map(item=>Array.isArray(item.results)?item.results:[]);
  },
  async transaction(fn){
   if(state.buffer)return fn();
   state.buffer=[];
   try{
    await fn();
    const statements=state.buffer;
    if(!statements.length)return;
    if(statements.some(statement=>Buffer.byteLength(statement,'utf8')>100*1024))throw new D1Error('batch_too_large','A statement exceeds D1\'s 100 KB statement limit; it is not split');
    const text=statements.join('\n'),bytes=Buffer.byteLength(text,'utf8');
    if(statements.length>target.maxBatchStatements||bytes>target.maxBatchBytes)throw new D1Error('batch_too_large','A unit needs '+statements.length+' statements and '+bytes+' bytes, above the configured batch limits; the unit is not split because atomicity across requests is not available');
    stats.batches++;stats.statements+=statements.length;stats.largestBatchStatements=Math.max(stats.largestBatchStatements,statements.length);stats.largestBatchBytes=Math.max(stats.largestBatchBytes,bytes);
    proveWrite(await request('POST',base+'/query',{sql:text},{write:true}),statements.length);
   }finally{state.buffer=null;}
  },
  // Rendered statements, one HTTP batch. Each statement is its own batch entry so a semicolon inside a
  // string is not a statement boundary. Callers of this path are not the backfill unit. A write is not retried.
  executeRendered(statements){return sendBatch(statements);},
  // AIR-720 (archive bound-parameter transport): ONE atomic {batch} whose entries are either an already rendered statement (a string) or a prepared statement {sql,params} sent in the documented D1 HTTP `params` form.
  // Only the statement that cannot be rendered into one 100,000-byte literal (an archive parent INSERT carrying a large mapped `details`) is bound; every other entry stays rendered. The SQL text of every entry is
  // within 100 KB; a bound text value within the 2,000,000-byte column bound; the whole request within the configured batch bytes (SQL text + serialized params). A write is not retried; the response must prove every statement.
  executeEntries(entries){
   const batch=entries.map(entry=>{
    if(typeof entry==='string')return batchEntry(entry);
    const text=String(entry.sql).trim().replace(/;+$/,'')+';';
    if(Buffer.byteLength(text,'utf8')>100*1024)throw new D1Error('batch_too_large','A bound statement text exceeds D1\'s 100 KB statement limit; it is not split');
    const params=entry.params;
    if(!Array.isArray(params)||params.length>100||params.some(value=>!(value===null||typeof value==='string'||(typeof value==='number'&&Number.isFinite(value)))))throw new D1Error('statement','A bound statement carries an unsupported parameter');
    if(params.some(value=>typeof value==='string'&&Buffer.byteLength(value,'utf8')>2000000))throw new D1Error('batch_too_large','A bound text value exceeds the 2,000,000-byte column bound');
    return {sql:text,params};
   });
   if(!batch.length)return Promise.resolve();
   const bytes=batch.reduce((sum,item)=>sum+Buffer.byteLength(item.sql,'utf8')+(item.params?Buffer.byteLength(JSON.stringify(item.params),'utf8'):0),0);
   if(batch.length>target.maxBatchStatements||bytes>target.maxBatchBytes)throw new D1Error('batch_too_large','A unit needs '+batch.length+' statements and '+bytes+' bytes, above the configured batch limits; the unit is not split because atomicity across requests is not available');
   stats.batches++;stats.statements+=batch.length;stats.largestBatchStatements=Math.max(stats.largestBatchStatements,batch.length);stats.largestBatchBytes=Math.max(stats.largestBatchBytes,bytes);
   return request('POST',base+'/query',{batch},{write:true}).then(payload=>{proveWrite(payload,batch.length);});
  },
  // Like executeRendered, but returns the proven per-statement results (AIR-901): a write batch that carries `SELECT changes()` statements must be able to read those rows back.
  // The same limits, the same single atomic HTTP batch and the same no-retry rule apply; the rows come only from a response that proved every statement.
  executeRenderedResults(statements){return sendBatch(statements,{results:true});},
  // Already rendered statements as one {sql} request, the measured backfill unit. The caller rendered
  // the literals, so this path does not scan the text for placeholders. A write is not retried.
  executeSql(statements){return sendSql(statements);},
 };
 function batchEntry(sql){
  const text=String(sql).trim().replace(/;+$/,'')+';';
  if(Buffer.byteLength(text,'utf8')>100*1024)throw new D1Error('batch_too_large','A statement exceeds D1\'s 100 KB statement limit; it is not split');
  return {sql:text};
 }
 async function sendBatch(statements,{results=false}={}){
  const batch=statements.map(batchEntry);
  const bytes=batch.reduce((sum,item)=>sum+Buffer.byteLength(item.sql,'utf8'),0);
  if(!batch.length)return;
  if(batch.length>target.maxBatchStatements||bytes>target.maxBatchBytes)throw new D1Error('batch_too_large','A unit needs '+batch.length+' statements and '+bytes+' bytes, above the configured batch limits; the unit is not split because atomicity across requests is not available');
  stats.batches++;stats.statements+=batch.length;stats.largestBatchStatements=Math.max(stats.largestBatchStatements,batch.length);stats.largestBatchBytes=Math.max(stats.largestBatchBytes,bytes);
  const payload=await request('POST',base+'/query',{batch},{write:true});
  proveWrite(payload,batch.length);
  if(results)return payload.result.map(item=>({success:true,results:Array.isArray(item.results)?item.results:[],...(item.meta?{meta:item.meta}:{})}));
 }
 async function sendSql(statements){
  const rendered=statements.map(sql=>{
   const text=String(sql).trim().replace(/;+$/,'')+';';
   if(Buffer.byteLength(text,'utf8')>100*1024)throw new D1Error('batch_too_large','A statement exceeds D1\'s 100 KB statement limit; it is not split');
   return text;
  });
  if(!rendered.length)return;
  const text=rendered.join('\n'),bytes=Buffer.byteLength(text,'utf8');
  const maxStatements=target.maxBatchStatements??DEFAULT_MAX_BATCH_STATEMENTS,maxBytes=target.maxBatchBytes??DEFAULT_MAX_BATCH_BYTES;
  if(rendered.length>maxStatements||bytes>maxBytes)throw new D1Error('batch_too_large','A unit needs '+rendered.length+' statements and '+bytes+' bytes, above the configured batch limits; the unit is not split because atomicity across requests is not available');
  stats.batches++;stats.statements+=rendered.length;stats.largestBatchStatements=Math.max(stats.largestBatchStatements,rendered.length);stats.largestBatchBytes=Math.max(stats.largestBatchBytes,bytes);
  proveWrite(await request('POST',base+'/query',{sql:text},{write:true}),rendered.length);
 }
}
