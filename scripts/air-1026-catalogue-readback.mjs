// AIR-1026 (ADR 0273 section 7): the all-catalogue routes of the built bundle over the production facts, READ-ONLY: every statement that is not a SELECT or a WITH…SELECT is refused before it is sent and no R2 object
// is read. It prints counts only (no ids, names, titles or cursors): statements, the provider's `rows_read`, numbers of rows. Two parts:
//   1. a fixed sample of requests (the overview and a few queue pages at fixed places of the key space);
//   2. the readback of the counts: every Film of the catalogue is read once through the queue reader (batches of 500, at most 100 of them) and counted by the queue predicates.
//   node build.mjs && NODE_USE_ENV_PROXY=1 D1_DATABASE_ID=… node scripts/air-1026-catalogue-readback.mjs
// Credentials: D1_BACKFILL_ACCOUNT_ID and D1_BACKFILL_API_TOKEN (see the iptv-credentials skill). Time over the HTTP API is not Worker time and is not printed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {readOnly} from './admin-live-conflict-count.mjs';

const http=createHttpD1Env({endpoint:'https://api.cloudflare.com/client/v4',accountId:process.env.D1_BACKFILL_ACCOUNT_ID,apiToken:process.env.D1_BACKFILL_API_TOKEN,databaseId:process.env.D1_DATABASE_ID,retries:2,
 budget:{requests:5000,statements:6000,seconds:900}});
const context=vm.createContext({console,crypto:webcrypto,TextEncoder,TextDecoder,URL,URLSearchParams,Response,Request,Headers,ReadableStream,fetch:async()=>{throw new Error('no network');},setTimeout,clearTimeout,AbortController,AbortSignal,atob,btoa,structuredClone});
const built=fs.readFileSync('dist/server/index.js','utf8').replace(/^export default /m,'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm,'').replace(/^export\s+/gm,'');
vm.runInContext(built+'\nglobalThis.__m={route:adminReadRoute,cursor:adminLiveEncodeCursor,reader:AdminLiveReader,query:AdminQuery};',context);
const {route,cursor,reader,query}=context.__m;
const env={...readOnly(http.env),BUCKET:{get:async()=>null,head:async()=>null}};
const spent=()=>({statements:http.stats.statements,rows:http.stats.providerRowsRead});
const call=async(name,path)=>{
 const before=spent(),url=new URL('https://admin.test'+path);
 const response=await route(new context.Request(url),env,url),body=await response.json(),after=spent();
 console.log(JSON.stringify({name,status:response.status,statements:after.statements-before.statements,rows_read:after.rows-before.rows,
  ...(body.items?{items:body.items.length,examined:body.examined}:{}),...(body.unavailable?{unavailable:body.unavailable.reason}:{}),...(body.error?{error:body.error}:{}),
  ...(body.counts?{counts:body.counts,queues:body.queues.map(item=>[item.kind,item.code,item.count??(item.uncounted?'uncounted':item.unavailable),...(item.evaluated===undefined?[]:[item.evaluated])])}:{})}));
 return body;
};
const at=(kind,queue,after)=>cursor({v:kind==='films'?'admin-live-films/1':'admin-live-people/1',route:kind,population:'all',queue,query:null,limit:25,after});
const overview=await call('overview','/api/admin/overview?population=all');
for(const queue of ['localization-missing','localization-provisional','identity-unresolved'])await call('films '+queue,'/api/admin/films?population=all&queue='+queue);
const places=[null,'person:actor/g','person:actor/s','person:director/j','person:tmdb_actor/5','person:tmdb_director/1'];
for(const queue of ['localization-missing','external-id-conflict'])for(const [n,after] of places.entries())await call('people '+queue+' place '+n,'/api/admin/people?population=all&queue='+queue+(after?'&cursor='+at('people',queue,after):''));
await call('films search','/api/admin/films?population=all&queue=localization-provisional&q=the');
await call('people search','/api/admin/people?population=all&queue=localization-missing&q=anna');

const before=spent(),records=[];
let after=null,batches=0;
do{
 assert.ok(++batches<=100,'the catalogue is larger than the readback expects');
 const members=await reader.readAdminLivePopulation(env,{kind:'film',population:'all',after});
 records.push(...(await reader.readAdminLiveFilms(env,members.items)).items);
 after=members.next;
}while(after!==null);
const walked=query.filmQueueCounts(records),differ=[];
for(const item of overview.queues.filter(queue=>queue.kind==='film'&&typeof queue.count==='number'))if(item.count!==walked[item.code])differ.push([item.code,item.count,walked[item.code]]);
console.log(JSON.stringify({readback:{films:records.length,overviewFilms:overview.counts.films,batches,statements:spent().statements-before.statements,rows_read:spent().rows-before.rows,walked,differ}}));
console.log(JSON.stringify({total:{statements:http.stats.statements,rows_read:http.stats.providerRowsRead,rows_written:http.stats.providerRowsWritten}}));
