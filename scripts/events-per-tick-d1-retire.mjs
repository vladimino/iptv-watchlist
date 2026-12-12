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
import {readTarget,createD1Adapter,renderSql} from './d1-adapter.mjs';
import {captureState,cohortJson,reconcile as reconcileState,retirementBatch} from '../src/events-per-tick-retirement.js';

export const TOOL_VERSION='events-per-tick-d1-retire/1';
const REPO_ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export class RetireRefused extends Error{constructor(code,message,detail=null){super(message);this.name='RetireRefused';this.code=code;this.detail=detail;}}
const refuse=(code,message,detail)=>{throw new RetireRefused(code,message,detail);};
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
export const cohortDigest=cohort=>sha([...cohort].sort((a,b)=>a.key<b.key?-1:1).map(e=>[e.id,e.key,e.etag,e.digest].join('|')).join('\n'));
const outside=(file,code)=>{if(path.resolve(file).startsWith(REPO_ROOT+path.sep))refuse(code,'This file holds exact identities and must live outside the repository');};
const FLAGS=['--cohort-file','--expect-cohort-digest','--expect-count','--expect-database-uuid','--receipt-file','--before-file','--confirm','--max-requests','--max-minutes'];
const DEFAULT_DEPS={captureState,retirementBatch,reconcile:reconcileState};

async function bookmarkOf(env){
 const response=await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.D1_BACKFILL_ACCOUNT_ID}/d1/database/${env.D1_BACKFILL_DATABASE_ID}/time_travel/bookmark`,{headers:{Authorization:'Bearer '+env.D1_BACKFILL_API_TOKEN},redirect:'error',signal:AbortSignal.timeout(60000)});
 const payload=await response.json().catch(()=>null);
 return response.ok&&payload?.success&&typeof payload.result?.bookmark==='string'?payload.result.bookmark:null;
}

export async function run(argv,{env=process.env,adapterFactory=null,deps=DEFAULT_DEPS,bookmark=null,out=t=>process.stdout.write(t+'\n'),now=()=>Date.now()}={}){
 const o={};
 for(let i=0;i<argv.length;i++){const a=argv[i];
  if(a==='--apply')o.apply=true;else if(a==='--reconcile')o.reconcile=true;
  else if(FLAGS.includes(a)&&argv[i+1]!==undefined)o[a.slice(2)]=argv[++i];
  else refuse('usage','Unknown or incomplete argument');}
 for(const f of ['cohort-file','expect-cohort-digest','expect-count','expect-database-uuid','receipt-file'])if(!o[f])refuse('usage','Missing --'+f);
 if(o.apply&&o.reconcile)refuse('usage','--apply and --reconcile are exclusive');
 if((o.apply||o.reconcile)&&!o['before-file'])refuse('usage','--before-file is required');
 if(o.apply&&o.confirm!==o['expect-cohort-digest'])refuse('confirm_mismatch','--apply needs --confirm equal to the pinned cohort digest');
 for(const f of ['cohort-file','receipt-file','before-file'])if(o[f])outside(o[f],f.replace('-','_').replace('-','_')+'_in_repo');
 const cohort=JSON.parse(fs.readFileSync(path.resolve(o['cohort-file']),'utf8'));
 cohortJson(cohort);
 if(cohort.length!==Number(o['expect-count']))refuse('count_mismatch','Cohort size differs from --expect-count');
 const digest=cohortDigest(cohort);
 if(digest!==o['expect-cohort-digest'])refuse('digest_mismatch','Cohort digest differs from --expect-digest');
 const maxRequests=Number(o['max-requests']??400),deadline=now()+Number(o['max-minutes']??15)*60000;
 const adapterEnv={...env,D1_BACKFILL_DATABASE_ID:o['expect-database-uuid']};
 const d1=adapterFactory?adapterFactory(adapterEnv):createD1Adapter({target:readTarget(adapterEnv),databaseId:o['expect-database-uuid'],retries:0,timeoutMs:120000});
 const who=await d1.describe();
 if(who.name!=='iptv'||who.uuid!==o['expect-database-uuid'])refuse('database_pin','The database is not the pinned production database');
 let requests=1;
 const query=async(sql,params=[])=>{
  if(requests>=maxRequests)refuse('budget_exceeded','Request budget exhausted');
  if(now()>deadline)refuse('duration_exceeded','Duration limit reached');
  requests++;return (await d1.readBatch([renderSql(sql,params)]))[0];
 };
 const base={tool:TOOL_VERSION,mode:o.apply?'apply':o.reconcile?'reconcile':'dry-run',cohortDigest:digest,cohortCount:cohort.length,maxRequests};
 const receipt=extra=>fs.writeFileSync(o['receipt-file'],JSON.stringify({...base,requests,...extra}),{mode:0o600});
 const emit=report=>{receipt(report);out(JSON.stringify({...base,requests,...report}));return {...base,requests,...report};};
 const aggregates=state=>({authority:state.authority,schemaVersion:state.schemaVersion,totals:state.totals,cohort:state.cohort,objects:state.objects});
 if(o.reconcile){
  const saved=JSON.parse(fs.readFileSync(path.resolve(o['before-file']),'utf8'));
  const after=await deps.captureState(query,cohort);
  const r=deps.reconcile({before:saved.before,after,cohort});
  return emit({state:r.state,diffs:r.diffs});
 }
 const before=await deps.captureState(query,cohort);
 const batch=deps.retirementBatch({cohort,before});
 const rendered=batch.statements.map(s=>renderSql(s.sql,s.params).trim().replace(/;+$/,'')+';');
 const text=rendered.join('\n'),size={statements:rendered.length,bytes:Buffer.byteLength(text),bodyBytes:Buffer.byteLength(JSON.stringify({sql:text})),maxStatementBytes:Math.max(...rendered.map(s=>Buffer.byteLength(s)))};
 if(!o.apply)return emit({state:'dry_run_ok',before:aggregates(before),batch:size});
 if(fs.existsSync(path.resolve(o['before-file'])))refuse('before_file_exists','The before-image file already exists; refusing to overwrite evidence');
 const mark=await (bookmark?bookmark(adapterEnv):bookmarkOf(adapterEnv));
 if(!mark)refuse('no_bookmark','No Time Travel bookmark could be read; refusing to write');
 fs.writeFileSync(path.resolve(o['before-file']),JSON.stringify({takenAt:new Date(now()).toISOString(),bookmark:mark,before}),{mode:0o600});
 receipt({state:'before_saved',batch:size});
 let sendError=null;
 try{
  await d1.transaction(async()=>{for(const s of batch.statements)await d1.run(s.sql,s.params);});
 }catch(e){sendError=e.kind||e.name||'error';}
 receipt({state:'sent',sendError});
 // Whatever the answer was (success, a statement error or a lost response) the truth is read back; nothing is retried.
 let r;
 try{const after=await deps.captureState(query,cohort);r=deps.reconcile({before,after,cohort});}
 catch(e){return emit({state:'readback_failed',sendError,error:e.code||e.message});}
 const ok=r.state==='applied';
 emit({state:r.state,sendError,diffs:r.diffs,verdict:ok?'applied':r.state==='unchanged'?'unchanged_stop':'uncertain_stop'});
 if(!ok)refuse('not_applied','Apply ended '+r.state+(sendError?' after a '+sendError+' response':''),{state:r.state});
 return {state:r.state};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)run(process.argv.slice(2)).catch(e=>{process.stderr.write((e.code?e.code+': ':'')+e.message+'\n');process.exit(e.exitCode||1);});
