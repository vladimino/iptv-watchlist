#!/usr/bin/env node
// AIR-928: exact, fenced R2 cleanup of the UNLINKED technical Catalog Enrichment per-tick objects (owner decision 12 Dec 2026, variant B).
// It deletes ONLY the object keys named by a private manifest (a local operator artifact OUTSIDE the repository, mode 0600) whose count and digest the
// operator pins on the command line. It never deletes by prefix, never touches D1, flags, Tasks or leases, never prints a key, id, ETag or digest of an
// object (aggregates and the pinned manifest digest only) and has no retry: a DELETE whose outcome is unknown stops the run.
//
//   node scripts/events-per-tick-r2-cleanup.mjs --manifest <file> --expect-digest <hex> --expect-count <n> --expect-retained <n> [--report-file <path>]
//       DRY-RUN (default): Object Read credentials (R2_SNAPSHOT_*), listing + preconditions only, no request that can change the bucket.
//   ... --apply --confirm <same digest>       needs the R2 install writer credentials (R2_INSTALL_*, the pair of R2_RW_*), never printed.
//
// Per key, strictly sequential: HEAD (ETag and size must equal the manifest) -> DELETE (S3 DeleteObject carries no If-Match, so the race window between the HEAD
// and the DELETE is the residual risk: a writer replacing this exact key inside it; per-tick keys are immutable and the retired writer is gone, see the runbook)
// -> HEAD (must be absent). Any mismatch, unknown outcome or extra object STOPs the run with the keys deleted so far unchanged and reconcilable by re-running the dry-run.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readCredentials} from './r2-snapshot-export.mjs';
import {createS3Store,readInstallCredentials} from './r2-s3-store.mjs';

export const TOOL_VERSION='events-per-tick-r2-cleanup/1';
export const ITEMS='events/items/',PUB='events/pub/';
const KEY=/^events\/items\/\d{13}-[A-Za-z0-9_.-]+\.json$/;
const REPO_ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export class CleanupRefused extends Error{constructor(code,message){super(message);this.name='CleanupRefused';this.code=code;}}
const refuse=(code,message)=>{throw new CleanupRefused(code,message);};
export const manifestDigest=rows=>crypto.createHash('sha256').update(rows.map(r=>[r.key,r.etag,r.size,r.sha256].join('|')).join('\n')).digest('hex');

export function loadManifest(file,{expectDigest,expectCount}){
 const abs=path.resolve(file);
 if(abs.startsWith(REPO_ROOT+path.sep))refuse('manifest_in_repo','The manifest holds exact identities and must live outside the repository');
 const parsed=JSON.parse(fs.readFileSync(abs,'utf8')),rows=parsed.rows;
 if(!Array.isArray(rows))refuse('manifest_shape','Manifest has no rows');
 const sorted=[...rows].sort((a,b)=>a.key<b.key?-1:1);
 if(sorted.some((r,i)=>i&&r.key===sorted[i-1].key))refuse('manifest_duplicate','Manifest repeats a key');
 for(const r of sorted)if(!KEY.test(r.key)||!r.etag||!Number.isInteger(r.size)||!r.sha256)refuse('manifest_row','Manifest row outside the per-tick key shape');
 if(sorted.length!==Number(expectCount))refuse('count_mismatch','Manifest row count differs from --expect-count');
 const digest=manifestDigest(sorted);
 if(digest!==expectDigest||digest!==parsed.digest)refuse('digest_mismatch','Manifest digest differs from --expect-digest');
 return {rows:sorted,digest};
}

const sameIdentity=(a,b)=>a&&b&&a.etag===b.etag&&Number(a.size)===Number(b.size);

// Preflight: every manifest key present with the exact ETag and size; retained set = everything else under both prefixes.
export async function preflight(store,manifest,{expectRetained}){
 const items=(await store.list({prefix:ITEMS})).objects,pub=(await store.list({prefix:PUB})).objects;
 if(pub.length)refuse('pub_not_empty','events/pub/ is not empty');
 const byKey=new Map(items.map(o=>[o.key,o])),inManifest=new Set(manifest.rows.map(r=>r.key));
 let missing=0,changed=0;
 for(const r of manifest.rows){const o=byKey.get(r.key);if(!o)missing++;else if(!sameIdentity(o,r))changed++;}
 if(missing||changed)refuse('manifest_drift','Manifest objects missing='+missing+' changed='+changed);
 const retained=items.filter(o=>!inManifest.has(o.key));
 if(retained.length!==Number(expectRetained))refuse('retained_mismatch','Retained object count '+retained.length+' differs from --expect-retained');
 return {listed:items.length,retained};
}

export async function apply(store,manifest,pre){
 let deleted=0;
 for(const r of manifest.rows){
  const head=await store.head(r.key);
  if(!head)refuse('vanished_before_delete','Object gone before its delete (deleted so far '+deleted+'); re-run the dry-run');
  if(!sameIdentity(head,r))refuse('changed_before_delete','Object changed before its delete (deleted so far '+deleted+')');
  await store.delete(r.key);
  if(await store.head(r.key))refuse('still_present','Object still present after its delete (deleted so far '+deleted+')');
  deleted++;
 }
 const items=(await store.list({prefix:ITEMS})).objects,pub=(await store.list({prefix:PUB})).objects;
 const gone=new Set(manifest.rows.map(r=>r.key)),after=new Map(items.map(o=>[o.key,o]));
 const retainedOk=items.length===pre.retained.length&&pre.retained.every(o=>sameIdentity(after.get(o.key),o));
 const removedOk=!manifest.rows.some(r=>after.has(r.key));
 if(!retainedOk||!removedOk||pub.length)refuse('readback_failed','Readback: removed='+removedOk+' retainedUnchanged='+retainedOk+' pub='+pub.length);
 return {deleted,remaining:items.length};
}

export async function run(argv,{env=process.env,storeFactory=null,out=t=>process.stdout.write(t+'\n')}={}){
 const o={};
 for(let i=0;i<argv.length;i++){const a=argv[i];
  if(a==='--apply')o.apply=true;
  else if(['--manifest','--expect-digest','--expect-count','--expect-retained','--confirm','--report-file'].includes(a))o[a.slice(2)]=argv[++i];
  else refuse('usage','Unknown argument');}
 for(const f of ['manifest','expect-digest','expect-count','expect-retained'])if(!o[f])refuse('usage','Missing --'+f);
 if(o.apply&&o.confirm!==o['expect-digest'])refuse('confirm_mismatch','--apply needs --confirm equal to the pinned manifest digest');
 if(o['report-file']&&path.resolve(o['report-file']).startsWith(REPO_ROOT+path.sep))refuse('report_in_repo','Report file must be outside the repository');
 const manifest=loadManifest(o.manifest,{expectDigest:o['expect-digest'],expectCount:o['expect-count']});
 const store=storeFactory?storeFactory(Boolean(o.apply),manifest):createS3Store({credentials:o.apply?readInstallCredentials(env):readCredentials(env),allowedDeletes:o.apply?new Set(manifest.rows.map(r=>r.key)):null,retries:o.apply?2:2});
 const pre=await preflight(store,manifest,{expectRetained:o['expect-retained']});
 const report={tool:TOOL_VERSION,mode:o.apply?'apply':'dry-run',manifestDigest:manifest.digest,manifestCount:manifest.rows.length,listed:pre.listed,retained:pre.retained.length,preflight:'ok'};
 if(o.apply)Object.assign(report,await apply(store,manifest,pre));
 if(o['report-file'])fs.writeFileSync(o['report-file'],JSON.stringify(report),{mode:0o600});
 out(JSON.stringify(report));
 return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)run(process.argv.slice(2)).catch(e=>{process.stderr.write((e.code?e.code+': ':'')+e.message+'\n');process.exit(e.exitCode||1);});
