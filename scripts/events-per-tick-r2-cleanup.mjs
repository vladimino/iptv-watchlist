#!/usr/bin/env node
// AIR-928: exact, fenced R2 cleanup of the UNLINKED technical Catalog Enrichment per-tick objects (owner decision 12 Dec 2026, variant B).
// It deletes ONLY the object keys named by a private manifest (a local operator artifact OUTSIDE the repository, mode 0600) whose count and digest the
// operator pins on the command line, together with the PINNED RETAINED SET (every other object of the cohort prefixes: key, ETag, size). It never deletes by
// prefix, never touches D1, flags, Tasks or leases, never prints a key, id or ETag (aggregates and the pinned digests only) and never retries ANY request:
// a failed read refuses the run, a DELETE whose outcome is unknown stops it.
//
//   node scripts/events-per-tick-r2-cleanup.mjs --manifest <file> --expect-digest <hex> --expect-count <n> --expect-retained <n> --expect-retained-digest <hex>
//        --expect-account-sha256 <hex> [--max-requests <n>] [--max-minutes <n>] --report-file <path>
//       DRY-RUN (default): Object Read credentials (R2_SNAPSHOT_*), strict listings + preconditions only; changes nothing.
//   ... --apply --confirm <same manifest digest>   needs the R2 install writer credentials (R2_INSTALL_*), never printed.
//   ... --reconcile                                READ-ONLY, after a STOP: classifies every manifest key absent / present-exact / changed and the retained set
//                                                  exact / missing / changed, against the same pins. Never deletes, never resumes.
//
// Envelope: the production account (its SHA-256 is pinned) and the bucket `iptv` only, no endpoint override; strict bounded listings of `events/items/` and
// `events/pub/`; per key, strictly sequential: HEAD (ETag and size equal the manifest) -> DELETE -> HEAD (absent). S3 DeleteObject carries no If-Match
// (Cloudflare lists no conditional DeleteObject), so the residual window is a writer replacing that exact key between its HEAD and its DELETE; per-tick keys
// are immutable and the writer is retired. A request budget and a duration limit bound the run; a private receipt is written every 100 deletions and on
// every STOP (counts and manifest INDEXES only), so an uncertain outcome is reconcilable. Legitimate concurrent additions are counted, never deleted, and
// must stay unchanged across the run.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readCredentials} from './r2-snapshot-export.mjs';
import {createS3Store,readInstallCredentials} from './r2-s3-store.mjs';

export const TOOL_VERSION='events-per-tick-r2-cleanup/2';
export const ITEMS='events/items/',PUB='events/pub/',BUCKET='iptv',RECEIPT_EVERY=100;
const KEY=/^events\/items\/\d{13}-[A-Za-z0-9_.-]+\.json$/;
const REPO_ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export class CleanupRefused extends Error{constructor(code,message,progress=null){super(message);this.name='CleanupRefused';this.code=code;this.progress=progress;}}
const refuse=(code,message,progress)=>{throw new CleanupRefused(code,message,progress);};
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
export const manifestDigest=rows=>sha(rows.map(r=>[r.key,r.etag,r.size,r.sha256].join('|')).join('\n'));
export const retainedDigest=rows=>sha(rows.map(r=>[r.key,r.etag,r.size].join('|')).join('\n'));
const byKey=(a,b)=>a.key<b.key?-1:1;
const outsideRepo=(file,code)=>{if(path.resolve(file).startsWith(REPO_ROOT+path.sep))refuse(code,'This file holds exact identities and must live outside the repository');};

export function loadManifest(file,{expectDigest,expectCount,expectRetained,expectRetainedDigest}){
 outsideRepo(file,'manifest_in_repo');
 const parsed=JSON.parse(fs.readFileSync(path.resolve(file),'utf8'));
 if(!Array.isArray(parsed.rows)||!Array.isArray(parsed.retained))refuse('manifest_shape','Manifest needs rows and retained');
 const rows=[...parsed.rows].sort(byKey),retained=[...parsed.retained].sort(byKey);
 for(const list of [rows,retained])if(list.some((r,i)=>i&&r.key===list[i-1].key))refuse('manifest_duplicate','Manifest repeats a key');
 for(const r of rows)if(!KEY.test(r.key)||!r.etag||!Number.isInteger(r.size)||!r.sha256)refuse('manifest_row','Manifest row outside the per-tick key shape');
 for(const r of retained)if(!r.key.startsWith(ITEMS)||!r.etag||!Number.isInteger(r.size))refuse('manifest_row','Retained row has no identity');
 const doomed=new Set(rows.map(r=>r.key));
 if(retained.some(r=>doomed.has(r.key)))refuse('manifest_overlap','A retained object is also in the deletion set');
 if(rows.length!==Number(expectCount))refuse('count_mismatch','Manifest row count differs from --expect-count');
 if(retained.length!==Number(expectRetained))refuse('retained_count_mismatch','Retained count differs from --expect-retained');
 const digest=manifestDigest(rows),rDigest=retainedDigest(retained);
 if(digest!==expectDigest||digest!==parsed.digest)refuse('digest_mismatch','Manifest digest differs from --expect-digest');
 if(rDigest!==expectRetainedDigest||rDigest!==parsed.retainedDigest)refuse('retained_digest_mismatch','Retained digest differs from --expect-retained-digest');
 return {rows,retained,digest,retainedDigest:rDigest};
}

const same=(a,b)=>a&&b&&a.etag===b.etag&&Number(a.size)===Number(b.size);

// Strict listing of both prefixes, metered. `pub` must list as empty.
async function listBoth(store,meter){
 const items=await store.listStrict({prefix:ITEMS});meter.add(items.pages);
 const pub=await store.listStrict({prefix:PUB});meter.add(pub.pages);
 if(meter.over())refuse('budget_exceeded','Request budget exceeded');
 return {items:items.objects,pub:pub.objects};
}
function classify(listing,manifest){
 const live=new Map(listing.items.map(o=>[o.key,o])),doomed=new Set(manifest.rows.map(r=>r.key)),pinned=new Set(manifest.retained.map(r=>r.key));
 const c={deletionExact:0,deletionAbsent:0,deletionChanged:0,retainedExact:0,retainedMissing:0,retainedChanged:0,additions:listing.items.filter(o=>!doomed.has(o.key)&&!pinned.has(o.key)),pub:listing.pub.length};
 for(const r of manifest.rows){const o=live.get(r.key);if(!o)c.deletionAbsent++;else if(same(o,r))c.deletionExact++;else c.deletionChanged++;}
 for(const r of manifest.retained){const o=live.get(r.key);if(!o)c.retainedMissing++;else if(same(o,r))c.retainedExact++;else c.retainedChanged++;}
 return c;
}
const summary=c=>({deletionExact:c.deletionExact,deletionAbsent:c.deletionAbsent,deletionChanged:c.deletionChanged,retainedExact:c.retainedExact,retainedMissing:c.retainedMissing,retainedChanged:c.retainedChanged,additions:c.additions.length,pubObjects:c.pub});

// Preflight: every deletion row present with the exact ETag and size, the WHOLE pinned retained set present and identical, pub empty.
export async function preflight(store,manifest,meter){
 const listing=await listBoth(store,meter),c=classify(listing,manifest);
 if(c.pub)refuse('pub_not_empty','events/pub/ is not empty');
 if(c.deletionAbsent||c.deletionChanged)refuse('manifest_drift','Deletion objects absent='+c.deletionAbsent+' changed='+c.deletionChanged+' (use --reconcile after a partial run)');
 if(c.retainedMissing||c.retainedChanged)refuse('retained_drift','Retained objects missing='+c.retainedMissing+' changed='+c.retainedChanged);
 return {listed:listing.items.length,retained:manifest.retained.length,additions:c.additions,summary:summary(c)};
}

// Read-only classification after a STOP. Never deletes or resumes.
export async function reconcile(store,manifest,meter){
 const listing=await listBoth(store,meter),c=classify(listing,manifest);
 const clean=!c.deletionChanged&&!c.retainedMissing&&!c.retainedChanged&&!c.pub;
 return {...summary(c),verdict:clean?(c.deletionAbsent===manifest.rows.length?'complete':c.deletionAbsent===0?'untouched':'partial'):'drift'};
}

export async function apply(store,manifest,pre,{meter,deadline,now,onProgress}){
 let deleted=0;
 const stop=(code,message,index,state)=>{const progress={state,index,deleted};onProgress(progress);refuse(code,message+' (manifest index '+index+', deleted so far '+deleted+'); run --reconcile',progress);};
 for(let i=0;i<manifest.rows.length;i++){
  const r=manifest.rows[i];
  if(meter.over(3))stop('budget_exceeded','Request budget reached',i,'stopped_between_keys');
  if(now()>deadline)stop('duration_exceeded','Duration limit reached',i,'stopped_between_keys');
  let head;
  try{head=await store.head(r.key);meter.add(1);}catch{stop('read_failed','HEAD failed',i,'stopped_before_delete');}
  if(!head)stop('vanished_before_delete','Object gone before its delete',i,'stopped_before_delete');
  if(!same(head,r))stop('changed_before_delete','Object changed before its delete',i,'stopped_before_delete');
  try{await store.delete(r.key);meter.add(1);}catch{stop('delete_outcome_unknown','DELETE failed; its outcome is unknown, no retry',i,'delete_outcome_unknown');}
  let after;
  try{after=await store.head(r.key);meter.add(1);}catch{stop('read_failed','Verifying HEAD failed after DELETE',i,'delete_unverified');}
  if(after)stop('still_present','Object still present after its delete',i,'delete_unverified');
  deleted++;
  if(deleted%RECEIPT_EVERY===0)onProgress({state:'running',index:i,deleted});
 }
 let listing;
 try{listing=await listBoth(store,meter);}catch{stop('readback_failed','Final readback listing failed',manifest.rows.length,'readback_failed');}
 const c=classify(listing,manifest);
 const still=new Map(listing.items.map(o=>[o.key,o]));
 const additionsKept=pre.additions.every(o=>same(still.get(o.key),o));
 if(c.deletionAbsent!==manifest.rows.length||c.deletionExact||c.deletionChanged||c.retainedMissing||c.retainedChanged||c.pub||!additionsKept)
  stop('readback_failed','Readback: removed='+c.deletionAbsent+' retainedMissing='+c.retainedMissing+' retainedChanged='+c.retainedChanged+' additionsKept='+additionsKept+' pub='+c.pub,manifest.rows.length,'readback_failed');
 return {deleted,remaining:listing.items.length,readback:summary(c)};
}

function checkCredentials(credentials,expectAccountSha256){
 if(credentials.bucket!==BUCKET)refuse('bucket_pin','Bucket is not the production bucket');
 if(credentials.endpointOverride||credentials.endpoint!=='https://'+credentials.accountId+'.r2.cloudflarestorage.com')refuse('endpoint_pin','Endpoint override is not allowed');
 if(sha(credentials.accountId)!==expectAccountSha256)refuse('account_pin','Account differs from --expect-account-sha256');
}
const writeReceipt=(file,value)=>{if(file)fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});};
const FLAGS=['--manifest','--expect-digest','--expect-count','--expect-retained','--expect-retained-digest','--expect-account-sha256','--confirm','--report-file','--max-requests','--max-minutes'];

export async function run(argv,{env=process.env,storeFactory=null,out=t=>process.stdout.write(t+'\n'),now=()=>Date.now()}={}){
 const o={};
 for(let i=0;i<argv.length;i++){const a=argv[i];
  if(a==='--apply')o.apply=true;
  else if(a==='--reconcile')o.reconcile=true;
  else if(FLAGS.includes(a)&&argv[i+1]!==undefined)o[a.slice(2)]=argv[++i];
  else refuse('usage','Unknown or incomplete argument');}
 for(const f of ['manifest','expect-digest','expect-count','expect-retained','expect-retained-digest','expect-account-sha256','report-file'])if(!o[f])refuse('usage','Missing --'+f);
 if(o.apply&&o.reconcile)refuse('usage','--apply and --reconcile are exclusive');
 if(o.apply&&o.confirm!==o['expect-digest'])refuse('confirm_mismatch','--apply needs --confirm equal to the pinned manifest digest');
 outsideRepo(o['report-file'],'report_in_repo');
 const manifest=loadManifest(o.manifest,{expectDigest:o['expect-digest'],expectCount:o['expect-count'],expectRetained:o['expect-retained'],expectRetainedDigest:o['expect-retained-digest']});
 const maxRequests=Number(o['max-requests']??3*manifest.rows.length+200),maxMinutes=Number(o['max-minutes']??30);
 if(!(maxRequests>0)||!(maxMinutes>0))refuse('usage','Bounds must be positive');
 const meter={used:0,add(n){this.used+=n;},over(extra=0){return this.used+extra>maxRequests;}};
 let store;
 if(storeFactory)store=storeFactory(Boolean(o.apply),manifest);
 else{
  const credentials=o.apply?readInstallCredentials(env):readCredentials(env);
  checkCredentials(credentials,o['expect-account-sha256']);
  store=createS3Store({credentials,allowedDeletes:o.apply?new Set(manifest.rows.map(r=>r.key)):null,retries:0});
 }
 const base={tool:TOOL_VERSION,mode:o.apply?'apply':o.reconcile?'reconcile':'dry-run',manifestDigest:manifest.digest,retainedDigest:manifest.retainedDigest,manifestCount:manifest.rows.length,retained:manifest.retained.length,maxRequests,maxMinutes};
 const receipt=extra=>writeReceipt(o['report-file'],{...base,requestsUsed:meter.used,...extra});
 try{
  if(o.reconcile){const r=await reconcile(store,manifest,meter);const report={...base,requestsUsed:meter.used,...r};writeReceipt(o['report-file'],report);out(JSON.stringify(report));return report;}
  const pre=await preflight(store,manifest,meter);
  const report={...base,listed:pre.listed,preflight:'ok',additions:pre.additions.length};
  if(o.apply){
   receipt({state:'preflight_ok',deleted:0});
   Object.assign(report,await apply(store,manifest,pre,{meter,deadline:now()+maxMinutes*60000,now,onProgress:p=>receipt(p)}));
   report.state='complete';
  }
  report.requestsUsed=meter.used;
  if(!report.state)report.state='dry_run_ok';
  writeReceipt(o['report-file'],report);
  out(JSON.stringify(report));
  return report;
 }catch(e){
  if(e instanceof CleanupRefused&&o.apply&&!e.progress)receipt({state:'refused_'+e.code,deleted:0});
  throw e;
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)run(process.argv.slice(2)).catch(e=>{process.stderr.write((e.code?e.code+': ':'')+e.message+'\n');process.exit(e.exitCode||1);});
