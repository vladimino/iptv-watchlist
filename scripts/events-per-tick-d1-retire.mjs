#!/usr/bin/env node
// AIR-928: operator of the D1 half of the LINKED per-tick cleanup (owner decision 12 Dec 2026, variant B). It retires the 44 already imported archive
// Events (event_record, event_legacy_key, event_import_manifest rows) of a private cohort in ONE fenced D1 batch built by `retirementBatch`
// (src/events-per-tick-retirement.js, delivered in #1464): in-batch premises, guard drop and byte-exact restore, `changes()` asserts, postconditions.
// It never deletes R2 objects (that is the reviewed `events-per-tick-r2-cleanup.mjs`, run AFTER this step reads back `applied`), never imports, never edits schema_contract,
// flags, Tasks or leases, and never retries a write: a failed or uncertain write is classified by a read-only comparison with the before-image and stops.
//
//   node scripts/events-per-tick-d1-retire.mjs --cohort-file <private> --expect-cohort-digest <hex> --expect-count <n> --expect-database-uuid <uuid> --receipt-file <private>
//       DRY-RUN (default): reads the complete state, builds the batch, reports its size; sends nothing.
//   ... --apply --confirm <same cohort digest> --before-file <private, must not exist>   ONE request; the before-image and the Time Travel bookmark are written first.
//   ... --reconcile --before-file <private>                                              READ-ONLY: applied | unchanged | uncertain against the saved before-image.
// Files hold exact identities and must live OUTSIDE the repository (mode 0600). Stdout carries aggregates and the pinned digest only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readTarget,createD1Adapter,renderSql,DEFAULT_ENDPOINT,DEFAULT_MAX_BATCH_BYTES} from './d1-adapter.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,readBookmark} from './published-epg-production.mjs';
import {captureState,cohortJson,reconcile as reconcileState,retirementBatch} from '../src/events-per-tick-retirement.js';

export const TOOL_VERSION='events-per-tick-d1-retire/2';
const REPO_ROOT=fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'));
export class RetireRefused extends Error{constructor(code,message,detail=null){super(message);this.name='RetireRefused';this.code=code;this.detail=detail;}}
const refuse=(code,message,detail)=>{throw new RetireRefused(code,message,detail);};
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
export const cohortDigest=cohort=>sha([...cohort].sort((a,b)=>a.key<b.key?-1:1).map(e=>[e.id,e.key,e.etag,e.digest].join('|')).join('\n'));
const FLAGS=['--cohort-file','--expect-cohort-digest','--expect-count','--expect-database-uuid','--receipt-file','--before-file','--confirm','--max-requests','--max-minutes'];
const DEFAULT_DEPS={captureState,retirementBatch,reconcile:reconcileState};
const MAX_REQUESTS_CAP=1000,MAX_MINUTES_CAP=60,REQUEST_TIMEOUT_MS=120000,BOOKMARK_TIMEOUT_MS=60000;

// A path is resolved through symlinks (the file itself or, when it does not exist yet, its parent) so that an alias cannot hide the repository or another evidence file.
export function resolved(file){
 const full=path.resolve(file);
 try{return fs.realpathSync(full);}catch(e){if(e.code!=='ENOENT')throw e;}
 try{return path.join(fs.realpathSync(path.dirname(full)),path.basename(full));}catch{return refuse('path_unresolvable','The parent directory of an evidence file does not exist');}
}
const finite=(value,fallback,max,name)=>{
 const number=value===undefined?fallback:Number(value);
 if(!Number.isFinite(number)||number<=0||number>max)refuse('usage',`--${name} must be a finite positive number up to ${max}`);
 return number;
};
// One accounted transport for EVERY request of this operator (metadata, bookmark, reads, the write): finite budget, a deadline that clamps each request's own timeout,
// and the real serialized body checked against D1's request limit before dispatch. The write is only sent while the planned read-back still fits.
export function accountedFetch({fetchImpl=fetch,maxRequests,deadlineAt,now=()=>Date.now(),maxBodyBytes=DEFAULT_MAX_BATCH_BYTES}){
 const state={requests:0,reserve:0,reserveMs:0,writeRefused:null};
 const fn=async(url,init={})=>{
  const remainingMs=deadlineAt-now();
  // Only the {sql} form mutates; the adapter's SELECT-only reads are POST /query with a {batch} body and never carry the read-back reservation.
  let isWrite=false;
  if(init.method==='POST'&&String(url).endsWith('/query')){try{const parsed=JSON.parse(init.body);isWrite=typeof parsed?.sql==='string'&&parsed.batch===undefined;}catch{isWrite=true;}}
  // The adapter turns any error of a write fetch into write_uncertain, so a refusal BEFORE dispatch is remembered and re-raised by the caller: nothing was sent.
  const deny=(code,message)=>{const e=new RetireRefused(code,message);if(isWrite)state.writeRefused=e;throw e;};
  if(!(remainingMs>0))deny('duration_exceeded','Duration limit reached before dispatch');
  if(state.requests+1+(isWrite?state.reserve:0)>maxRequests)deny('budget_exceeded',isWrite?'Request budget leaves no room for the read-back after the write':'Request budget exhausted');
  if(isWrite&&remainingMs<REQUEST_TIMEOUT_MS+state.reserveMs)deny('duration_exceeded','The time limit cannot hold the write and its read-back at dispatch');
  if(isWrite){state.reserve=0;state.reserveMs=0;} // reserved once for this write, released for the read-back that follows
  if(typeof init.body==='string'&&Buffer.byteLength(init.body)>maxBodyBytes)deny('request_too_large','The serialized request exceeds the batch byte limit');
  state.requests++;
  const timeoutMs=Math.min(remainingMs,init.timeoutMs??REQUEST_TIMEOUT_MS);
  const {timeoutMs:_ignored,...rest}=init;
  return fetchImpl(url,{...rest,signal:rest.signal?AbortSignal.any([rest.signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs)});
 };
 return {fetch:fn,state};
}
// The exact request the real adapter would send for the planned statements, measured without any network.
async function measure(statements){
 let body=null;
 const fake={endpoint:DEFAULT_ENDPOINT,accountId:PRODUCTION_ACCOUNT_ID,apiToken:'x',maxBatchStatements:1000,maxBatchBytes:DEFAULT_MAX_BATCH_BYTES};
 const probe=createD1Adapter({target:fake,databaseId:PRODUCTION_DATABASE_ID,retries:0,fetchImpl:async(url,init)=>{body=init.body;throw new Error('measure');}});
 try{await probe.transaction(async()=>{for(const s of statements)await probe.run(s.sql,s.params);});}catch(e){if(e.kind==='batch_too_large')throw e;}
 const parsed=JSON.parse(body);
 const maxStatementBytes=Math.max(...statements.map(st=>Buffer.byteLength(renderSql(st.sql,st.params))));
 return {statements:statements.length,bytes:Buffer.byteLength(parsed.sql),bodyBytes:Buffer.byteLength(body),maxStatementBytes};
}

export async function run(argv,{env=process.env,adapterFactory=null,deps=DEFAULT_DEPS,bookmark=null,out=t=>process.stdout.write(t+'\n'),now=()=>Date.now(),fetchImpl=fetch}={}){
 const o={};
 for(let i=0;i<argv.length;i++){const a=argv[i];
  if(a==='--apply')o.apply=true;else if(a==='--reconcile')o.reconcile=true;
  else if(FLAGS.includes(a)&&argv[i+1]!==undefined)o[a.slice(2)]=argv[++i];
  else refuse('usage','Unknown or incomplete argument');}
 for(const f of ['cohort-file','expect-cohort-digest','expect-count','expect-database-uuid','receipt-file'])if(!o[f])refuse('usage','Missing --'+f);
 if(o.apply&&o.reconcile)refuse('usage','--apply and --reconcile are exclusive');
 if((o.apply||o.reconcile)&&!o['before-file'])refuse('usage','--before-file is required');
 if(o.apply&&o.confirm!==o['expect-cohort-digest'])refuse('confirm_mismatch','--apply needs --confirm equal to the pinned cohort digest');
 if(o['expect-database-uuid']!==PRODUCTION_DATABASE_ID)refuse('database_pin','This production-only operator is pinned to the production database');
 const maxRequests=finite(o['max-requests'],400,MAX_REQUESTS_CAP,'max-requests'),maxMinutes=finite(o['max-minutes'],15,MAX_MINUTES_CAP,'max-minutes');
 // Evidence files: distinct resolved paths, outside the repository (symlink aliases included).
 const paths={};
 for(const f of ['cohort-file','receipt-file','before-file'])if(o[f]){
  paths[f]=resolved(o[f]);
  if(paths[f]===REPO_ROOT||paths[f].startsWith(REPO_ROOT+path.sep))refuse(f.replace(/-/g,'_')+'_in_repo','This file holds exact identities and must live outside the repository');
 }
 const list=Object.values(paths);
 if(new Set(list).size!==list.length)refuse('paths_not_distinct','Cohort, before-image and receipt files must be three distinct files');
 // The receipt is a FRESH exclusive private file on its own descriptor: an existing file (even a hardlink to the cohort or before-image) is never opened or truncated.
 let receiptFd;
 try{receiptFd=fs.openSync(paths['receipt-file'],fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);}
 catch{refuse('receipt_file_exists','The receipt file already exists or cannot be created exclusively; use a fresh receipt path');}
 const cohort=JSON.parse(fs.readFileSync(paths['cohort-file'],'utf8'));
 cohortJson(cohort);
 if(cohort.length!==Number(o['expect-count']))refuse('count_mismatch','Cohort size differs from --expect-count');
 const digest=cohortDigest(cohort);
 if(digest!==o['expect-cohort-digest'])refuse('digest_mismatch','Cohort digest differs from --expect-cohort-digest');
 const startedAt=now(),deadlineAt=startedAt+maxMinutes*60000;
 const transport=accountedFetch({fetchImpl,maxRequests,deadlineAt,now});
 const adapterEnv={...env,D1_BACKFILL_DATABASE_ID:PRODUCTION_DATABASE_ID,D1_BACKFILL_DATABASE_NAME:PRODUCTION_DATABASE_NAME};
 let d1,target=null;
 if(adapterFactory)d1=adapterFactory(adapterEnv,transport.fetch);
 else{
  target=readTarget(adapterEnv);
  if(target.endpointOverride||target.endpoint!==DEFAULT_ENDPOINT)refuse('endpoint_pin','The production operator only talks to the official Cloudflare API endpoint');
  if(target.accountId!==PRODUCTION_ACCOUNT_ID)refuse('account_pin','The credentials are not for the production account');
  d1=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,retries:0,fetchImpl:transport.fetch});
 }
 const who=await d1.describe();
 if(who.name!==PRODUCTION_DATABASE_NAME||who.uuid!==PRODUCTION_DATABASE_ID)refuse('database_pin','The database is not the pinned production database');
 const query=async(sql,params=[])=>(await d1.readBatch([renderSql(sql,params)]))[0];
 const base={tool:TOOL_VERSION,mode:o.apply?'apply':o.reconcile?'reconcile':'dry-run',cohortDigest:digest,cohortCount:cohort.length,maxRequests};
 const report=extra=>({...base,requests:transport.state.requests,...extra});
 const receipt=extra=>{fs.ftruncateSync(receiptFd,0);fs.writeSync(receiptFd,JSON.stringify(report(extra)),0);fs.fsyncSync(receiptFd);};
 const emit=extra=>{receipt(extra);const r=report(extra);out(JSON.stringify(r));return r;};
 const aggregates=state=>({authority:state.authority,schemaVersion:state.schemaVersion,totals:state.totals,cohort:state.cohort,objects:state.objects});
 if(o.reconcile){
  const saved=JSON.parse(fs.readFileSync(paths['before-file'],'utf8'));
  if(saved.cohortDigest!==digest||saved.cohortCount!==cohort.length||saved.databaseId!==PRODUCTION_DATABASE_ID||saved.databaseName!==PRODUCTION_DATABASE_NAME)refuse('evidence_mismatch','The saved before-image does not belong to this cohort and database');
  const after=await deps.captureState(query,cohort);
  const r=deps.reconcile({before:saved.before,after,cohort});
  return emit({state:r.state,diffs:r.diffs});
 }
 const t0=now(),r0=transport.state.requests;
 const before=await deps.captureState(query,cohort);
 const captureRequests=transport.state.requests-r0,captureMs=now()-t0;
 const batch=deps.retirementBatch({cohort,before});
 const size=await measure(batch.statements);
 if(!o.apply)return emit({state:'dry_run_ok',before:aggregates(before),batch:size});
 // The planned read-back must fit the remaining budget and time, else nothing is written.
 transport.state.reserve=captureRequests;
 if(transport.state.requests+2+captureRequests>maxRequests)refuse('budget_exceeded','The request budget cannot hold the write and its read-back');
 transport.state.reserveMs=captureMs*2;
 if(deadlineAt-now()<REQUEST_TIMEOUT_MS+transport.state.reserveMs)refuse('duration_exceeded','The time limit cannot hold the write and its read-back');
 const mark=await (bookmark?bookmark(adapterEnv):readBookmark(target??{endpoint:DEFAULT_ENDPOINT,accountId:PRODUCTION_ACCOUNT_ID,apiToken:adapterEnv.D1_BACKFILL_API_TOKEN},transport.fetch));
 if(!mark)refuse('no_bookmark','No Time Travel bookmark could be read; refusing to write');
 // Exclusive, private creation: an existing file (or a symlink planted there) is never overwritten.
 let fd;
 try{fd=fs.openSync(paths['before-file'],fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);}
 catch(e){refuse('before_file_exists','The before-image file already exists or cannot be created exclusively; refusing to overwrite evidence');}
 try{fs.writeSync(fd,JSON.stringify({tool:TOOL_VERSION,takenAt:new Date(now()).toISOString(),cohortDigest:digest,cohortCount:cohort.length,databaseId:PRODUCTION_DATABASE_ID,databaseName:PRODUCTION_DATABASE_NAME,bookmark:mark,before}));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 receipt({state:'before_saved',batch:size});
 let sendError=null;
 try{
  await d1.transaction(async()=>{for(const s of batch.statements)await d1.run(s.sql,s.params);});
 }catch(e){sendError=e.kind||e.code||e.name||'error';}
 if(transport.state.writeRefused){receipt({state:'not_sent',error:transport.state.writeRefused.code});throw transport.state.writeRefused;}
 receipt({state:'sent',sendError});
 // Whatever the answer was (success, a statement error or a lost response) the truth is read back; nothing is retried.
 let r;
 try{const after=await deps.captureState(query,cohort);r=deps.reconcile({before,after,cohort});}
 catch(e){
  emit({state:'uncertain',verdict:'uncertain_stop',sendError,error:e.code||'readback_failed'});
  refuse('readback_failed','The write was sent but its outcome could not be read back; STOP and reconcile read-only (--reconcile)',{state:'uncertain'});
 }
 const ok=r.state==='applied';
 emit({state:r.state,sendError,diffs:r.diffs,verdict:ok?'applied':r.state==='unchanged'?'unchanged_stop':'uncertain_stop'});
 if(!ok)refuse('not_applied','Apply ended '+r.state+(sendError?' after a '+sendError+' response':''),{state:r.state});
 return report({state:r.state});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)run(process.argv.slice(2)).catch(e=>{process.stderr.write((e.code?e.code+': ':'')+e.message+'\n');process.exit(e.exitCode||1);});
