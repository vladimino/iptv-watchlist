#!/usr/bin/env node
// AIR-928: READ-ONLY inventory of the technical Catalog Enrichment per-tick Events in R2 (owner decision 11 Dec 2026). It lists `events/items/` and `events/pub/` with a strict listing, reads every listed object with a conditional GET
// (`If-Match` the listed ETag, zero retries), classifies it with the pure `classifyObject` (src/events-per-tick-cohort.js), re-lists and compares. It prints AGGREGATES ONLY on stdout (counts, sizes, time range, classes, reasons).
// The exact key / id / etag / body digest / size of every object goes ONLY to `--out-file`, a local operator artifact that must be OUTSIDE the repository (the tool refuses a path inside it): it is the input of the later,
// separately authorised, exact delete manifest. This tool has no delete, put, apply or import command, never touches D1, flags, Tasks or leases, and never publishes a payload.
//
//   node scripts/events-per-tick-inventory.mjs --dir <directory> [--out-file <path>]   offline rehearsal over a local mirror (<directory>/events/items/..., <directory>/events/pub/...)
//   node scripts/events-per-tick-inventory.mjs --r2 [--out-file <path>]                bucket-scoped Object Read credential from the environment (R2_SNAPSHOT_*, never printed)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createReadOnlyClient,readCredentials,eachWithConcurrency} from './r2-snapshot-export.mjs';
import {CLASS,classifyObject} from '../src/events-per-tick-cohort.js';

export const TOOL_VERSION='events-per-tick-inventory/1';
export const PREFIXES=Object.freeze(['events/items/','events/pub/']);
const REPO_ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const CONCURRENCY=8;
const sha256=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');

export function dirSource(directory){
 const walk=(dir,prefix,keys)=>{
  if(!fs.existsSync(dir))return;
  for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){
   if(entry.isDirectory())walk(path.join(dir,entry.name),prefix+entry.name+'/',keys);
   else if(entry.isFile())keys.push(prefix+entry.name);
  }
 };
 const etagOf=bytes=>crypto.createHash('md5').update(bytes).digest('hex');
 return {
  async list(prefix){
   const keys=[];
   walk(path.join(directory,prefix),prefix,keys);
   return keys.sort().map(key=>{const bytes=fs.readFileSync(path.join(directory,key));return {key,etag:etagOf(bytes),size:bytes.length};});
  },
  async get(key,{ifMatch=null}={}){
   const file=path.join(directory,key);
   if(!fs.existsSync(file))return {status:404};
   const bytes=new Uint8Array(fs.readFileSync(file));
   return ifMatch!==null&&ifMatch!==etagOf(bytes)?{status:412}:{status:200,body:bytes,etag:etagOf(bytes)};
  },
 };
}
export function r2Source(client){
 return {
  // Strict listing: a page the client cannot prove complete throws instead of returning a partial list.
  async list(prefix){
   const out=[];
   let cursor=null;
   for(;;){
    const page=await client.list(cursor,prefix);
    for(const object of page.objects)out.push({key:object.key,etag:object.etag,size:object.size});
    if(!page.truncated)return out.sort((a,b)=>a.key<b.key?-1:1);
    cursor=page.nextCursor;
   }
  },
  async get(key,{ifMatch=null}={}){
   let object;
   try{object=await client.get(key,{ifMatch});}
   catch(error){if(error?.kind==='source_changed')return {status:412};throw error;}
   if(!object)return {status:404};
   return {status:200,body:new Uint8Array(await new Response(object.body).arrayBuffer()),etag:object.etag};
  },
 };
}
async function listAll(source){
 const listed=[];
 for(const prefix of PREFIXES)listed.push(...await source.list(prefix));
 return listed;
}
// before/after: [{key,etag}] -> counts of keys new, absent and changed between two complete listings.
export function listingDelta(before,after){
 const was=new Map(before.map(o=>[o.key,o.etag])),now=new Map(after.map(o=>[o.key,o.etag]));
 let added=0,absent=0,changed=0;
 for(const [key,etag] of now){if(!was.has(key))added++;else if(was.get(key)!==etag)changed++;}
 for(const key of was.keys())if(!now.has(key))absent++;
 return {new:added,absent,changed,unchanged:was.size-absent-changed};
}
export async function inventory(source,{concurrency=CONCURRENCY}={}){
 const first=await listAll(source);
 const rows=new Array(first.length);
 const gone=[],moved=[];
 await eachWithConcurrency(first.map((object,index)=>({object,index})),concurrency,async({object,index})=>{
  const got=await source.get(object.key,{ifMatch:object.etag});
  if(got.status===404){gone.push(object.key);return;}
  if(got.status===412){moved.push(object.key);return;}
  const verdict=classifyObject(object.key,got.body);
  rows[index]={key:object.key,etag:object.etag,size:got.body.length,sha256:sha256(got.body),...verdict};
 });
 const closing=await listAll(source);
 return {rows:rows.filter(Boolean),gone,moved,listed:first.length,delta:listingDelta(first,closing)};
}
// Aggregates only: nothing here names a key, an id, an etag or a digest.
export function aggregate(result){
 const by=(pick)=>{const out={};for(const row of result.rows){const k=pick(row);out[k]=(out[k]||0)+1;}return Object.fromEntries(Object.entries(out).sort());};
 const ticks=result.rows.filter(row=>row.class===CLASS.PER_TICK);
 const times=ticks.map(row=>row.atMs).sort((a,b)=>a-b);
 const idPrefix=new Map();
 for(const row of result.rows)if(row.id!==null)idPrefix.set(row.id,(idPrefix.get(row.id)||new Set()).add(row.layout));
 return {
  tool:TOOL_VERSION,listed:result.listed,read:result.rows.length,gone:result.gone.length,changedSinceListing:result.moved.length,closingListing:result.delta,
  bytes:result.rows.reduce((sum,row)=>sum+row.size,0),
  byClass:by(row=>row.class),byClassAndLayout:by(row=>row.class+'@'+(row.layout??'none')),
  ambiguousReasons:by(row=>row.class===CLASS.AMBIGUOUS||row.class===CLASS.UNREADABLE?row.reason:'-'),
  perTick:{count:ticks.length,bytes:ticks.reduce((sum,row)=>sum+row.size,0),
   firstAt:times.length?new Date(times[0]).toISOString():null,lastAt:times.length?new Date(times[times.length-1]).toISOString():null},
  idsUnderMoreThanOneLayout:[...idPrefix.values()].filter(set=>set.size>1).length,
 };
}
export async function main(argv=process.argv.slice(2),{out=text=>process.stdout.write(text+'\n'),env=process.env,clientFactory=null}={}){
 const flag=name=>{const i=argv.indexOf(name);return i>=0?argv[i+1]:null;};
 // Only these flags exist. Anything else (an apply, delete, put or import flag) is refused before any source is opened: the tool has no write path to select.
 for(const token of argv)if(token.startsWith('--')&&!['--dir','--r2','--out-file'].includes(token))throw new Error('usage: unknown flag '+token+'; this tool is read-only');
 const outFile=flag('--out-file');
 if(outFile){
  const resolved=path.resolve(outFile);
  if(resolved===REPO_ROOT||resolved.startsWith(REPO_ROOT+path.sep))throw new Error('--out-file must be outside the repository: it carries exact keys, etags and digests');
 }
 let source;
 if(argv.includes('--dir')){
  const directory=flag('--dir');
  if(!directory||!fs.existsSync(directory))throw new Error('--dir needs an existing directory');
  source=dirSource(directory);
 }else if(argv.includes('--r2')){
  source=r2Source(clientFactory?clientFactory():createReadOnlyClient({credentials:readCredentials(env),strictListing:true,retries:0}));
 }else throw new Error('usage: events-per-tick-inventory.mjs --dir <directory> | --r2 [--out-file <path outside the repo>]');
 const result=await inventory(source);
 const report=aggregate(result);
 if(outFile){
  fs.writeFileSync(outFile,JSON.stringify({tool:TOOL_VERSION,rows:result.rows,gone:result.gone,moved:result.moved},null,1),{mode:0o600});
  report.outFile='written (local, outside the repository)';
 }
 out(JSON.stringify(report,null,1));
 return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(error=>{process.stderr.write(String(error?.message||error)+'\n');process.exit(1);});
}
