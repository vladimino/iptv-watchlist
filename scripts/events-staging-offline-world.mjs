// AIR-720: the OFFLINE world of the Events staging measurement: a fake Cloudflare D1 HTTP endpoint over scratch SQLite (the real migration chain plus the staged carrier), reached through the SAME shim a provider run
// uses (`scripts/events-d1-http-env.mjs`). No network, no credentials. Accounting from it is `offline-sqlite`; it is never a provider measurement. DORMANT: importing it runs nothing.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {migratedD1,switchEventsToD1} from '../tests/event-authority-lib.mjs';
import {d1Standin} from '../tests/d1-standin.mjs';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';
import {createHttpD1Env} from './events-d1-http-env.mjs';

const CARRIER=fs.readFileSync(new URL('../migrations/0074_event_generation_staging.sql',import.meta.url),'utf8');
export function fakeEndpoint(file,{metadata=null,metadataSuccess=true,hangMetadata=false}={}){
 const standin=d1Standin(file,{maxBinds:100,compoundSelect:5});
 const log={requests:0,bodies:[],failWrites:0};
 const fetchImpl=async(url,init)=>{
  if(init.method==='GET'){log.metadataReads=(log.metadataReads||0)+1;log.metadataTimeouts=(log.metadataTimeouts||[]).concat(init.signal?1:0);if(hangMetadata)return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(new Error('aborted'))));return {ok:true,status:200,json:async()=>({success:metadataSuccess,result:metadata})};}
  log.requests++;
  const body=JSON.parse(init.body);log.bodies.push(body);
  const items=body.batch??[{sql:body.sql,params:body.params}];
  if(log.failWrites>0&&items.some(item=>!/^\s*select\b/i.test(item.sql))){log.failWrites--;throw new Error('connection reset');}
  try{
   let results;
   if(items.length===1){
    const statement=standin.prepare(items[0].sql).bind(...items[0].params);
    results=/^\s*select\b/i.test(items[0].sql)?[{success:true,results:(await statement.all()).results,meta:{rows_read:1,rows_written:0}}]:[(await statement.run(),{success:true,results:[],meta:{rows_read:0,rows_written:1}})];
   }else{
    const out=await standin.batch(items.map(item=>standin.prepare(item.sql).bind(...item.params)));
    results=out.map(item=>({success:true,results:item.results??[],meta:{rows_read:1,rows_written:1}}));
   }
   return {ok:true,status:200,json:async()=>({success:true,result:results})};
  }catch(error){return {ok:false,status:400,json:async()=>({success:false,errors:[{message:String(error.message)}]})};}
 };
 return {fetchImpl,log};
}

export async function fakeOfflineWorld({budget={}}={}){
 const file=migratedD1(73);
 assert.equal(sqliteSync(['-bail',file],{input:CARRIER,encoding:'utf8'}).status,0);
 switchEventsToD1(file);
 const fake=fakeEndpoint(file);
 const {env,stats,diagnostics}=createHttpD1Env({endpoint:'https://offline.invalid/client/v4',accountId:'a'.repeat(32),apiToken:'offline',databaseId:'b'.repeat(36),fetchImpl:fake.fetchImpl,budget});
 return {env,stats,diagnostics,file};
}
