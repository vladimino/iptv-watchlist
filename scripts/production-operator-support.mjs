// Shared helpers of the owner-run production operators (moved out of the retired AIR-652/AIR-653 Letterboxd claim cohort tools by AIR-1039): controlled error texts, private output files,
// the read-only transport guard and the strict, write-tracked production D1 REST binding. Nothing here runs on import.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {D1Error} from './d1-adapter.mjs';
import {OperatorStop} from './published-epg-production.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));

// Every message that can reach a log is one of OURS: a usage message or a controlled code. Anything else (a SQL or transport message, a JSON body, an id) never leaves the process.
export class UsageError extends Error{constructor(message){super(message);this.name='UsageError';}}
export class ControlledError extends Error{constructor(code){super(code);this.name='ControlledError';this.code=code;}}
const CONTROLLED=/^[a-z0-9_:.-]{1,80}$/;
export const controlled=value=>typeof value==='string'&&CONTROLLED.test(value)?value:'unclassified';
export function describeError(error){
 if(error instanceof UsageError)return error.message;
 if(error instanceof ControlledError)return error.code;
 if(error instanceof D1Error)return 'd1_'+controlled(error.kind);
 if(error instanceof OperatorStop)return 'operator_'+controlled(error.reason);
 return 'unexpected_error';
}

// The private file must not live in the repository (or any of its subdirectories): the allowlist is never committed.
// The REAL parent directory is resolved (a symlinked parent that points into the repository is the repository), the destination must not exist yet (an existing file would keep
// its permissions and a link would be followed), and the file is created exclusively below. A fresh path in a private directory is all the operator needs; there is no new store.
export function privatePath(file,root=ROOT){
 const resolved=path.resolve(file);
 let realParent,realRoot;
 try{realParent=fs.realpathSync(path.dirname(resolved));realRoot=fs.realpathSync(root);}catch{throw new UsageError('usage: the parent directory of --out must exist');}
 if(realParent===realRoot||realParent.startsWith(realRoot+path.sep))throw new UsageError('usage: --out must be outside the repository');
 const destination=path.join(realParent,path.basename(resolved));
 let present=true;
 try{fs.lstatSync(destination);}catch(error){if(error?.code==='ENOENT')present=false;else throw new UsageError('usage: --out is not usable');}
 if(present)throw new UsageError('usage: --out must not exist yet (a fresh private path is required)');
 return destination;
}
// Exclusive, no-follow creation with mode 600 (and fchmod, so a restrictive umask can never be the only guard). Never truncates, never follows a link.
export function writePrivate(destination,text){
 const flags=fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|(fs.constants.O_NOFOLLOW||0);
 let fd;
 try{fd=fs.openSync(destination,flags,0o600);}catch{throw new ControlledError('private_output_unavailable');}
 try{fs.fchmodSync(fd,0o600);const bytes=Buffer.from(text,'utf8');let offset=0;while(offset<bytes.length){const written=fs.writeSync(fd,bytes,offset,bytes.length-offset);if(!(written>0))throw new Error('short write');offset+=written;}}
 catch{try{fs.closeSync(fd);fd=null;fs.unlinkSync(destination);}catch{/* the exclusively created, incomplete file could not be removed */}throw new ControlledError('private_output_unavailable');}
 finally{if(fd!==null)fs.closeSync(fd);}
}

// Defense in depth below the AIR-647 counted database (which already refuses anything but a single SELECT): the TRANSPORT refuses any request body that is not one SELECT
// or WITH ... SELECT, and stops on any answer that reports a write. `stats` counts what actually went over the wire.
const FORBIDDEN=/\b(insert|update|delete|replace|create|drop|alter|attach|detach|vacuum|reindex|pragma|begin|commit|rollback|savepoint|release)\b/i;
export function readOnlyTransport(fetchImpl,stats={requests:0,rowsRead:0,rowsWritten:0}){
 return async(url,init={})=>{
  const method=String(init.method||'GET').toUpperCase();
  if(method==='POST'){
   let body=null;try{body=JSON.parse(init.body);}catch{body=null;}
   const text=String(body?.sql??'').replace(/'(?:[^']|'')*'/g,"''").replace(/;\s*$/,'');
   if(!body||body.batch!==undefined||!/^\s*(?:with\b[\s\S]*?\)\s*)?select\b/i.test(text)||/;/.test(text)||FORBIDDEN.test(text))throw new ControlledError('write_or_unknown_statement_refused');
  }else if(method!=='GET')throw new ControlledError('write_or_unknown_statement_refused');
  stats.requests++;
  const response=await fetchImpl(url,init);
  if(method==='POST'){
   // Read the answer without consuming the caller's copy, and refuse any sign of a write.
   const payload=await response.clone().json().catch(()=>null);
   for(const item of Array.isArray(payload?.result)?payload.result:[]){
    stats.rowsRead+=Number(item?.meta?.rows_read||0);stats.rowsWritten+=Number(item?.meta?.rows_written||0);
    if(item?.meta?.changed_db===true||Number(item?.meta?.rows_written||0)>0)throw new ControlledError('unexpected_write_reported');
   }
  }
  return response;
 };
}

// STRICT reads: a REST answer without its result array is an error (D1Error), never an empty result. Writes and batches go through the published binding unchanged (one tracked REST request per statement
// or batch, `retries: 0`). Exported for the tests of the real REST fault paths.
export async function strictBinding(adapter){
 const {createPublishedBinding}=await import('./published-epg-production.mjs');
 const base=createPublishedBinding(adapter);
 return {
  batch:statements=>base.batch(statements),
  prepare(sql){
   const prepared=base.prepare(sql);
   return {bind(...params){
    const bound=prepared.bind(...params);
    return {text:bound.text,
     async first(){return (await adapter.allStrict(sql,params))[0]??null;},
     async all(){return {results:await adapter.allStrict(sql,params)};},
     run:()=>bound.run()};
   }};
  },
 };
}
// The tracked write state LATCHES uncertainty: `trackProductionWrites` records the last attempt only, so a later successful write (a receipt settlement) would hide an earlier unknown one.
export async function trackWrites(adapter,ctx){
 const {trackProductionWrites}=await import('./published-epg-production.mjs');
 const tracked=trackProductionWrites(adapter,ctx);
 const guarded=run=>async(...args)=>{try{return await run(...args);}catch(error){ctx.everUncertain=true;throw error;}};
 // AIR-930: the published binding of main may offer `executeEntries` (bound statements, AIR-720). This operator sends rendered statements only, and that path would bypass the uncertainty latch: it is never exposed here.
 const {executeEntries:_bound,...rest}=tracked;
 return {...rest,run:guarded(tracked.run),executeRendered:guarded(tracked.executeRendered)};
}
export const writeStateOf=ctx=>ctx?.everUncertain?'unknown':(ctx?.writeState??'none');

// The REAL transport ledger, separate from the binding's: every request that leaves the process and the rows D1 reports it read and wrote (`meta.rows_read`, `meta.rows_written`).
export function meteredFetch(fetchImpl,stats={requests:0,rowsRead:0,rowsWritten:0}){
 return async(url,init={})=>{
  stats.requests++;
  const response=await fetchImpl(url,init);
  // An HTTP 429 LATCHES at this boundary, whatever a caller later does with the error: `halted` is never cleared inside a run.
  if(response?.status===429){stats.halted=true;stats.rateLimited=(stats.rateLimited||0)+1;}
  try{
   const payload=await response.clone().json();
   for(const item of Array.isArray(payload?.result)?payload.result:[]){stats.rowsRead+=Number(item?.meta?.rows_read||0);stats.rowsWritten+=Number(item?.meta?.rows_written||0);}
  }catch{/* an unreadable body is counted as a request only */}
  return response;
 };
}
export async function openProductionBinding(env,fetchImpl){
 const {createD1Adapter}=await import('./d1-adapter.mjs');
 const {productionTarget,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,OperatorStop}=await import('./published-epg-production.mjs');
 const ctx={writeState:'none',transport:{requests:0,rowsRead:0,rowsWritten:0}};
 const adapter=await trackWrites(createD1Adapter({target:productionTarget(env),databaseId:PRODUCTION_DATABASE_ID,fetchImpl:meteredFetch(fetchImpl,ctx.transport),retries:0}),ctx);
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
 return {binding:await strictBinding(adapter),ctx};
}
