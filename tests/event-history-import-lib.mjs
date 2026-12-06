// AIR-793: test support for the history import. An in-memory stand-in for the read-only R2 listing and conditional read, and a scratch D1 with every real migration (the Events
// authority marker stays `r2`, the state the import runs in). Offline only: nothing here touches R2 or a production database.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

export const reverse13=ms=>String(9999999999999-ms).padStart(13,'0');
export const keyOf=(id,at)=>'events/items/'+reverse13(Date.parse(at))+'-'+id+'.json';
export const md5=bytes=>createHash('md5').update(bytes).digest('hex');
const encode=value=>typeof value==='string'?new TextEncoder().encode(value):value instanceof Uint8Array?value:new TextEncoder().encode(JSON.stringify(value));

// The R2 stand-in. `hooks.onList(pageNo, api)` runs before a page is computed (a write on either side of the listing cursor); `hooks.onGet(key, api)` runs before a read (an etag race).
// `list` pages in ascending key order with the last key as the cursor and `next: null` only at the true end; a `truncated` answer is the adapter's `throw`.
export function memorySource({pageSize=3,hooks={}}={}){
 const objects=new Map();
 const stats={lists:0,gets:0,listed:[],read:[]};
 let version=0;
 const api={
  put(key,value,{etag=null,uploaded='2026-12-01T00:00:00.000Z'}={}){const bytes=encode(value);objects.set(key,{bytes,etag:etag??md5(bytes),uploaded,version:++version});return objects.get(key).etag;},
  remove(key){objects.delete(key);},
  has:key=>objects.has(key),
  etagOf:key=>objects.get(key)?.etag,
  keys:()=>[...objects.keys()].sort(),
  stats,
 };
 const source={
  async list({cursor=null}={}){
   stats.lists++;
   if(hooks.onList)await hooks.onList(stats.lists,api);
   const keys=[...objects.keys()].sort().filter(key=>cursor===null||key>cursor);
   const page=keys.slice(0,pageSize);
   for(const key of page)stats.listed.push(key);
   return {objects:page.map(key=>({key,etag:objects.get(key).etag,size:objects.get(key).bytes.length,uploaded:objects.get(key).uploaded})),next:keys.length>pageSize?page[page.length-1]:null};
  },
  async get(key,{ifMatch=null}={}){
   stats.gets++;
   stats.read.push(key);
   if(hooks.onGet)await hooks.onGet(key,api);
   const found=objects.get(key);
   if(!found)return {status:404};
   if(ifMatch!==null&&found.etag!==ifMatch)return {status:412};
   return {status:200,body:new Uint8Array(found.bytes),etag:found.etag};
  },
 };
 return Object.assign(source,{objects:api});
}

// The import manifest is staged and unnumbered (migrations/staged/event-history-import.sql): it is applied here on top of the real chain, as the owner's schema apply would.
const STAGED=fs.readFileSync('migrations/staged/event-history-import.sql','utf8');
// A scratch database with every real migration plus the staged manifest, and a binding that behaves like D1 (statements, batches, bind bound).
export function world({source=memorySource(),standin={}}={}){
 const file=migrated();
 const applied=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+STAGED,encoding:'utf8',maxBuffer:1<<28});
 if(applied.status!==0)throw new Error(applied.stderr||'staged import schema failed');
 // `calls` is the D1 transport the importer actually used: round trips, statements per batch and the largest statement text (bound values expanded, so it measures bytes sent).
 const calls={batches:0,statements:0,batchSizes:[],maxStatementBytes:0,queries:0};
 const db=d1Standin(file,{maxBinds:100,onQuery:async text=>{calls.queries++;calls.maxStatementBytes=Math.max(calls.maxStatementBytes,new TextEncoder().encode(text).length);},
  onBatch:async statements=>{calls.batches++;calls.statements+=statements.length;calls.batchSizes.push(statements.length);for(const statement of statements)calls.maxStatementBytes=Math.max(calls.maxStatementBytes,new TextEncoder().encode(statement.text||'').length);},...standin});
 return {file,env:{DB:db},source,calls,sql:text=>sql(file,text)};
}
// A legacy object body for a given Event, exactly as the legacy writers stored it (`id`, `type`, `at` and the rest).
export const legacy=(id,type,at,rest={})=>({id,type,at,...rest});
export const putLegacy=(source,body,options)=>{const key=keyOf(body.id,body.at);source.objects.put(key,JSON.stringify(body),options);return key;};
