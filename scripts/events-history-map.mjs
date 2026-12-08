#!/usr/bin/env node
// AIR-793 / ADR 0240 decision 8 (H1, H2): the offline measurement tool of the Events history import (src/event-history-import.js). `map` lists and reads `events/items/` through a READ-ONLY
// source, maps every object with the real per-type mapper and prints AGGREGATES ONLY (counts, sizes, normalizations, exception codes): never a key, an id, an etag or a body. It
// writes nothing anywhere (no D1, no R2, no file) and has no apply, import, switch, flag or Task command: a production run of the manifest passes is the separate owner-approved L3
// plan (AIR-795, driven by scripts/events-history-import-production.mjs), and this tool is pinned to TOOL_VERSION so that plan names exactly the code it runs.
//
//   node scripts/events-history-map.mjs map --dir <directory>     offline rehearsal over a local copy (files named like the legacy keys, directories mirroring `events/items/`)
//   node scripts/events-history-map.mjs map --r2                  the bucket-scoped Object Read credential from the environment (R2_SNAPSHOT_*, never printed), strict listing, no retries
//   node scripts/events-history-map.mjs version                   the pinned tool and mapping versions
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createReadOnlyClient,readCredentials} from './r2-snapshot-export.mjs';
import {KEY_PREFIX,MAPPING_VERSION,TOOL_VERSION,measureCorpus} from '../src/event-history-import.js';

const PAGE=1000;
// A directory tree as a source: keys are the paths below the directory prefixed with `events/items/`, etags are a content digest, pages are `PAGE` keys.
export function dirSource(directory){
 const keys=[];
 const walk=(dir,prefix)=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){
  if(entry.isDirectory())walk(path.join(dir,entry.name),prefix+entry.name+'/');
  else if(entry.isFile())keys.push(prefix+entry.name);
 }};
 walk(directory,KEY_PREFIX);
 keys.sort();
 const read=key=>fs.readFileSync(path.join(directory,key.slice(KEY_PREFIX.length)));
 const etagOf=bytes=>String(bytes.length)+'-'+Buffer.from(bytes).reduce((sum,byte)=>(sum*31+byte)>>>0,7).toString(16);
 return {
  async list({cursor=null}={}){
   const rest=keys.filter(key=>cursor===null||key>cursor).slice(0,PAGE+1);
   const page=rest.slice(0,PAGE);
   return {objects:page.map(key=>{const bytes=read(key);return {key,etag:etagOf(bytes),size:bytes.length,uploaded:null};}),next:rest.length>PAGE?page[page.length-1]:null};
  },
  async get(key,{ifMatch=null}={}){
   if(!keys.includes(key))return {status:404};
   const bytes=new Uint8Array(read(key));
   const etag=etagOf(bytes);
   return ifMatch!==null&&ifMatch!==etag?{status:412}:{status:200,body:bytes,etag};
  },
 };
}
// The read-only R2 client as a source. A listing the client could not prove complete throws (strict listing); 412 is a changed object, 404 a gone one.
export function r2Source(client){
 return {
  async list({cursor=null}={}){
   const page=await client.list(cursor,KEY_PREFIX);
   return {objects:page.objects.map(object=>({key:object.key,etag:object.etag,size:object.size,uploaded:object.lastModified??null})),next:page.truncated?page.nextCursor:null};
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
export async function main(argv=process.argv.slice(2),{out=text=>process.stdout.write(text+'\n'),env=process.env,clientFactory=null}={}){
 const [command,...flags]=argv;
 if(command==='version')return out(JSON.stringify({tool:TOOL_VERSION,mapping:MAPPING_VERSION}));
 if(command!=='map')throw new Error('usage: events-history-map.mjs map --dir <directory> | map --r2 | version');
 let source;
 const dirIndex=flags.indexOf('--dir');
 if(dirIndex>=0){
  const directory=flags[dirIndex+1];
  if(!directory||!fs.existsSync(directory))throw new Error('--dir needs an existing directory');
  source=dirSource(directory);
 }else if(flags.includes('--r2')){
  const client=clientFactory?clientFactory():createReadOnlyClient({credentials:readCredentials(env),strictListing:true,retries:0});
  source=r2Source(client);
 }else throw new Error('map needs --dir <directory> or --r2');
 const report=await measureCorpus(source);
 out(JSON.stringify({tool:TOOL_VERSION,mapping:MAPPING_VERSION,...report},null,1));
 return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(error=>{process.stderr.write(String(error?.message||error)+'\n');process.exit(1);});
}
