import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720: the parity-only read guard of the Events history import operator, offline. Fault injection is separate for the R2 and the D1 transport, through the REAL production wiring
// (runEventsHistoryImportProduction over a fake fetch): a scratch D1 over the real migrations answers the D1 REST requests and an in-memory R2 answers the S3 GETs. No provider, no credential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PARITY_CONCURRENCY_DEFAULT,PARITY_CONCURRENCY_MAX,PARITY_POLICY,createParityGuard,isSingleSelect,operatorSha256,runEventsHistoryImportProduction,stopReport} from '../scripts/events-history-import-production.mjs';
import * as Import from '../src/event-history-import.js';
import {OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {keyOf,legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';

const T=minute=>new Date(Date.UTC(2026,10,1,10,minute)).toISOString();
const SHA=operatorSha256();
const GO='https://example.test/owner-go-air720-parity';
const writeArgs=(command,extra=[])=>['--'+command,'--target','iptv','--confirm',command,'--operator-sha256',SHA,'--go',GO,...extra];
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'air720-parity-'));
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',R2_SNAPSHOT_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,R2_SNAPSHOT_ACCESS_KEY_ID:'AKID',R2_SNAPSHOT_SECRET_ACCESS_KEY:'SECRET-R2-VALUE'};
const NOSLEEP=async()=>{};
// AbortSignal.timeout timers are unref'd (a real socket keeps the process alive); the fake endpoints hold nothing, so keep the loop alive for the genuine-timeout cases.
const keepAlive=setInterval(()=>{},1000);

// ---- the read-only proof of a request: FAIL-CLOSED ----
{
 for(const good of ['SELECT 1',"SELECT 1 WHERE a='x;y';","SELECT 'it''s;' AS a","SELECT 'a -- b','c /* d */' FROM t;","SELECT 'x' FROM t WHERE k=''"])assert.equal(isSingleSelect(good),true,good);
 for(const bad of ['SELECT 1; DELETE FROM t','DELETE FROM t',"SELECT 'open",'INSERT INTO t SELECT 1',
  "SELECT 1 -- '\n; DELETE FROM t -- '",'SELECT 1 -- x','SELECT 1 /* x */','SELECT 1 /* \' */; DELETE FROM t','SELECT "a" FROM t','SELECT `a` FROM t','SELECT [a] FROM t','SELECT 1;\n;','SELECT 1\0',' ;SELECT 1',"SELECT 1 /* ' */ ; DELETE FROM t /* ' */"])assert.equal(isSingleSelect(bad),false,JSON.stringify(bad));
}
const R2URL=`https://${PRODUCTION_ACCOUNT_ID}.r2.cloudflarestorage.com/iptv/events/items/x`;
const D1URL=`https://api.cloudflare.com/client/v4/accounts/${PRODUCTION_ACCOUNT_ID}/d1/database/${PRODUCTION_DATABASE_ID}/query`;
const D1DESCRIBE=`https://api.cloudflare.com/client/v4/accounts/${PRODUCTION_ACCOUNT_ID}/d1/database/${PRODUCTION_DATABASE_ID}`;
const okR2=()=>new Response('x',{status:200});
const okD1=()=>new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_written:0}}]}),{status:200});
const streamFail=()=>new Response(new ReadableStream({start(controller){controller.error(new TypeError('terminated'));}}),{status:200});
function scripted(script,{policy=PARITY_POLICY,now=()=>0}={}){
 const sleeps=[];let dispatched=0;
 const guard=createParityGuard({policy,now,sleep:async ms=>{sleeps.push(ms);}});
 const fetchImpl=guard.wrapFetch(async(url,init)=>{const step=script[dispatched++];if(step===undefined)throw new Error('unscripted dispatch');if(typeof step==='function')return step();if(step instanceof Error)throw step;return step;});
 return {guard,fetchImpl,sleeps,dispatches:()=>dispatched};
}
const netErr=()=>new TypeError('fetch failed');
{
 // refusals never reach the transport
 const t=scripted([]);
 const post=(body,url=D1URL)=>t.fetchImpl(url,{method:'POST',body:typeof body==='string'?body:JSON.stringify(body)});
 for(const bad of [{sql:'INSERT INTO t VALUES (1)'},{sql:'SELECT 1; DELETE FROM t'},{sql:"SELECT 1 -- '\n; DELETE FROM t -- '"},{batch:[]},{batch:[{sql:'SELECT 1'},{sql:'DELETE FROM t'}]},{batch:[{sql:'SELECT 1',extra:1}]},{batch:[5]},{batch:'x'},{batch:[{sql:'SELECT 1'}],sql:'SELECT 1'},{notsql:1},{sql:'SELECT 1',batch:[{sql:'DELETE FROM t'}]},{sql:'SELECT 1',extra:1},{sql:5},'not json','[]'])
  await assert.rejects(()=>post(bad),error=>error instanceof OperatorStop&&error.reason==='parity_not_read_only',JSON.stringify(bad));
 await assert.rejects(()=>post({sql:'SELECT 1'},D1URL.replace(PRODUCTION_DATABASE_ID,'11111111-2222-3333-4444-555555555555')),error=>error.reason==='parity_request_not_allowed','another database is not the exact read target');
 await assert.rejects(()=>post({sql:'SELECT 1'},D1URL.replace(PRODUCTION_ACCOUNT_ID,'0'.repeat(32))),error=>error.reason==='parity_request_not_allowed','another account is not the exact read target');
 await assert.rejects(()=>t.fetchImpl(D1DESCRIBE,{method:'POST',body:'{"sql":"SELECT 1"}'}),error=>error.reason==='parity_not_read_only');
 await assert.rejects(()=>t.fetchImpl(R2URL,{method:'PUT'}),error=>error.reason==='parity_not_read_only');
 await assert.rejects(()=>t.fetchImpl('https://example.test/anything',{method:'GET'}),error=>error.reason==='parity_request_not_allowed');
 assert.equal(t.dispatches(),0,'no refused request reached the transport');
}
{
 // ONE attempt counter per logical request: header faults and a body fault share it (no 4 x 4 nesting), the identical request is repeated and the backoff is the documented one
 const t=scripted([netErr(),netErr(),netErr(),streamFail,okR2,okR2]);
 await assert.rejects(()=>t.fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='network');
 // three header faults and then a body fault: the fourth attempt is the last
 assert.equal(t.dispatches(),4,'one logical GET dispatches at most retries+1 requests');
 const r=t.guard.report();
 assert.equal(r.transport.r2_get.attempts,4);assert.equal(r.transport.r2_get.retries,3);assert.equal(r.transport.r2_get.completed,0);assert.equal(r.objectsFullyRead,0);
 assert.deepEqual(r.stoppedBy,{by:'request_attempts',scope:'request'});assert.equal(r.failureKinds.network,3);assert.equal(r.failureKinds.body_stream,1);assert.equal(r.lastFailure.phase,'body');
 assert.deepEqual(t.sleeps,[100*8,200*8,400*8],'bounded exponential backoff, scaled by the unit');
}
{
 // a recovered body fault: two requests dispatched, ONE object fully read
 const t=scripted([streamFail,okR2]);
 const response=await t.fetchImpl(R2URL,{method:'GET',headers:{'If-Match':'"e"'}});
 assert.equal(await response.text(),'x');
 const r=t.guard.report();assert.equal(r.transport.r2_get.attempts,2);assert.equal(r.transport.r2_get.logical,1);assert.equal(r.transport.r2_get.completed,1);assert.equal(r.objectsFullyRead,1);assert.equal(r.retryBudget.used,1);assert.equal(r.failureKinds.body_stream,1);
}
{
 // status outcomes: only 429/500/502/503/504 are retried; 404, 412, 401, 403, 501, 505 are final, counted as outcomes and never as completed objects
 for(const status of [429,500,502,503,504]){const t=scripted([new Response('',{status}),okR2]);await t.fetchImpl(R2URL,{method:'GET'});assert.equal(t.dispatches(),2,String(status));assert.equal(t.guard.report().failureKinds['http_'+status],1);}
 for(const status of [404,412,401,403,501,505,400]){
  const t=scripted([new Response('',{status}),okR2]);
  const response=await t.fetchImpl(R2URL,{method:'GET'});
  assert.equal(response.status,status);assert.equal(t.dispatches(),1,status+' is final');
  const r=t.guard.report();assert.equal(r.transport.r2_get.completed,0);assert.equal(r.objectsFullyRead,0);assert.equal(r.transport.r2_get.statusOutcomes[status],1);assert.equal(r.retryBudget.used,0);
 }
}
{
 // the retry budget is exact: with 2 retries allowed, the third needed retry stops with NO further dispatch
 const t=scripted([new Response('',{status:503}),okR2,new Response('',{status:503}),okR2,new Response('',{status:503}),okR2],{policy:{...PARITY_POLICY,maxRetries:2}});
 await t.fetchImpl(R2URL,{method:'GET'});await t.fetchImpl(R2URL,{method:'GET'});
 assert.equal(t.guard.report().retryBudget.used,2);
 await assert.rejects(()=>t.fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='network');
 assert.equal(t.dispatches(),5,'the failing dispatch is the last one: 2 retries were allowed, the third is refused before dispatch');
 const r=t.guard.report();assert.deepEqual(r.stoppedBy,{by:'retry_budget',scope:'global'});assert.equal(r.retryBudget.used,2);
 await assert.rejects(()=>t.fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='network');assert.equal(t.dispatches(),5,'a stopped guard dispatches nothing');
 // exactly the allowed number of retries still succeeds
 const ok=scripted([new Response('',{status:503}),okR2,new Response('',{status:503}),okR2],{policy:{...PARITY_POLICY,maxRetries:2}});
 await ok.fetchImpl(R2URL,{method:'GET'});await ok.fetchImpl(R2URL,{method:'GET'});assert.equal(ok.guard.report().stoppedBy,null);
}
{
 // an attempt that returns after the deadline is not accepted, and a stopped guard dispatches nothing more; the final acceptance check enforces it too
 let clock=0;const t=scripted([okR2,okR2],{policy:{...PARITY_POLICY,deadlineMs:1000},now:()=>clock});
 await t.fetchImpl(R2URL,{method:'GET'});
 clock=1001;
 await assert.rejects(()=>t.fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='network');assert.equal(t.dispatches(),1,'no dispatch after the deadline');
 assert.deepEqual(t.guard.report().stoppedBy,{by:'deadline',scope:'global'});
 clock=0;const u=scripted([()=>{clock=1500;return okR2();}],{policy:{...PARITY_POLICY,deadlineMs:1000},now:()=>clock});
 await assert.rejects(()=>u.fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='network','a request in flight when the deadline expired is not accepted');
 clock=0;const v=scripted([okR2],{policy:{...PARITY_POLICY,deadlineMs:1000},now:()=>clock});
 await v.fetchImpl(R2URL,{method:'GET'});v.guard.assertWithinDeadline();clock=2000;assert.throws(()=>v.guard.assertWithinDeadline(),error=>error.reason==='network');
}
{
 // observed written rows take precedence over the deadline
 let clock=0;const t=scripted([()=>{clock=5000;return new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_written:1}}]}),{status:200});}],{policy:{...PARITY_POLICY,deadlineMs:1000},now:()=>clock});
 await assert.rejects(()=>t.fetchImpl(D1URL,{method:'POST',body:'{"sql":"SELECT 1"}'}),error=>error.reason==='unexpected_write');
 assert.deepEqual(t.guard.report().stoppedBy,{by:'unexpected_rows_written',scope:'terminal'});
}
{
 // an untyped programming error is never retried as a transport fault
 const t=scripted([new RangeError('bug'),okR2]);
 await assert.rejects(()=>t.fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='guard_untyped_error');
 assert.equal(t.dispatches(),1);assert.deepEqual(t.guard.report().stoppedBy,{by:'untyped_error',scope:'terminal'});
 const u=scripted([{status:200,body:null,headers:new Headers()},okR2]);
 await assert.rejects(()=>u.fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='guard_untyped_error','a response without a readable body is not a transport fault');
}
{
 // D1 read accounting is terminal and never retried; a D1 body fault is retried within the same budget
 const answer=result=>new Response(JSON.stringify({success:true,result}),{status:200});
 for(const [label,res,reason,by] of [
  ['no meta',answer([{success:true,results:[]}]),'read_accounting','invalid_accounting'],
  ['no result array',new Response(JSON.stringify({success:true}),{status:200}),'read_accounting','invalid_accounting'],
  ['junk payload',new Response('not json',{status:200}),'read_accounting','invalid_accounting'],
  ['statement not successful',answer([{success:false,meta:{rows_written:0}}]),'read_accounting','invalid_accounting'],
  ['fractional rows_written',answer([{success:true,results:[],meta:{rows_written:0.5}}]),'unexpected_write','unexpected_rows_written'],
  ['contradictory success:false with rows written',new Response(JSON.stringify({success:false,result:[{success:true,results:[],meta:{rows_written:1}}]}),{status:200}),'unexpected_write','unexpected_rows_written'],
  ['written rows inside a 400 answer',new Response(JSON.stringify({success:false,result:[{success:true,meta:{rows_written:1}}]}),{status:400}),'unexpected_write','unexpected_rows_written'],
  ['rows written',answer([{success:true,results:[],meta:{rows_written:2}}]),'unexpected_write','unexpected_rows_written'],
  ['second statement wrote',answer([{success:true,results:[],meta:{rows_written:0}},{success:true,results:[],meta:{rows_written:1}}]),'unexpected_write','unexpected_rows_written'],
 ]){
  const t=scripted([res,okD1()]);
  await assert.rejects(()=>t.fetchImpl(D1URL,{method:'POST',body:'{"sql":"SELECT 1"}'}),error=>error.reason===reason,label);
  assert.equal(t.dispatches(),1,label+': not retried');const r=t.guard.report();assert.deepEqual(r.stoppedBy,{by,scope:'terminal'},label);assert.equal(r.retryBudget.used,0,label);assert.equal(r.transport.d1_read.completed,0,label);
 }
 const t=scripted([streamFail,okD1()]);
 const response=await t.fetchImpl(D1URL,{method:'POST',body:'{"sql":"SELECT 1"}'});
 assert.equal((await response.json()).success,true);assert.equal(t.guard.report().failureKinds.body_stream,1);assert.equal(t.guard.report().transport.d1_read.completed,1);
 const d=scripted([okD1()]);await d.fetchImpl(D1DESCRIBE,{method:'GET'});assert.equal(d.guard.report().transport.d1_describe.completed,1);
}

// ---- the production wiring over a fake D1 REST endpoint and a fake R2 S3 endpoint with injectable faults ----
function world4(){
 const w=world({source:memorySource({pageSize:2})});
 for(let i=0;i<4;i++)putLegacy(w.source,legacy('p'+i,'epg',T(i),{films:i}));
 return w;
}
const bind=w=>({binding:w.env,source:w.source});
async function importAll(w){
 const run=argv=>runEventsHistoryImportProduction({argv,...bind(w),out:()=>{}});
 await run(writeArgs('listing',['--kind','baseline']));
 for(const kind of ['read','apply']){
  let after=null,carry=null;
  for(let i=0;i<10;i++){
   const out=path.join(tmp,kind+'-carry.json');
   const extra=['--max-rows','250','--out-file',out,...(after?['--after',after]:[]),...(carry?['--carry-file',carry]:[])];
   const summary=await run(writeArgs(kind,extra));
   if(summary.verdict!=='continue')break;after=summary.next;carry=out;
  }
 }
}
function endpoints(w,{d1Fault=null,r2Fault=null}={}){
 const log={d1:[],r2:[],writes:0,r2Signals:[],d1Signals:[],r2Live:[],d1Live:[]};
 const hang=signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
 const hangBody=(signal,headers={})=>new Response(new ReadableStream({start(controller){signal.addEventListener('abort',()=>controller.error(signal.reason));}}),{status:200,headers});
 const json=(body,code=200)=>new Response(JSON.stringify(body),{status:code});
 const lite=(input,js)=>sqliteSync([...(js?['-json']:[]),'-bail',w.file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
 const select=sql=>{const result=lite(sql,true);if(result.status!==0)return null;const out=String(result.stdout).trim();return {success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}};};
 const stream=()=>new Response(new ReadableStream({start(controller){controller.error(new TypeError('terminated'));}}),{status:200});
 const fetchImpl=async(url,init={})=>{
  const target=new URL(String(url));
  if(target.hostname.endsWith('.r2.cloudflarestorage.com')){
   log.r2.push(target.pathname);log.r2Signals.push(init.signal);log.r2Live.push(!init.signal.aborted);
   const fault=r2Fault?r2Fault(log.r2.length,target.pathname):null;
   if(fault==='hang')return hang(init.signal);
   if(fault==='hangbody')return hangBody(init.signal);
   if(fault==='throw')throw new TypeError('network down');
   if(fault==='timeout'){const e=new Error('timed out');e.name='TimeoutError';throw e;}
   if(typeof fault==='number')return new Response('',{status:fault});
   const key=decodeURIComponent(target.pathname.replace(/^\/iptv\//,''));
   const found=w.source.objects.has(key)?await w.source.get(key,{ifMatch:null}):null;
   if(!found||found.status!==200)return new Response('',{status:404});
   const ifMatch=init.headers?.['If-Match']??init.headers?.['if-match'];
   if(ifMatch&&String(ifMatch).replace(/"/g,'')!==found.etag)return new Response('',{status:412});
   const headers={etag:'"'+found.etag+'"','content-length':String(found.body.length)};
   if(fault==='body')return new Response(new ReadableStream({start(controller){controller.error(new TypeError('terminated'));}}),{status:200,headers});
   return new Response(found.body,{status:200,headers});
  }
  log.d1.push(init.method+' '+(init.body?'body':'noBody'));
  log.d1Signals.push(init.signal);log.d1Live.push(!init.signal.aborted);
  const fault=d1Fault?d1Fault(log.d1.length):null;
  if(fault==='hang')return hang(init.signal);
  if(fault==='hangbody')return hangBody(init.signal);
  if(fault==='throw')throw new TypeError('network down');
  if(fault==='body')return stream();
  if(fault==='w503'||fault==='w429')return json({success:false,result:[{success:true,meta:{rows_written:1}}]},fault==='w503'?503:429);
  if(fault==='f403body')return new Response(new ReadableStream({start(controller){controller.error(new TypeError('terminated'));}}),{status:403});
  if(fault==='f503body')return new Response(new ReadableStream({start(controller){controller.error(new TypeError('terminated'));}}),{status:503});
  if(fault==='h503')return new Response('<html>busy</html>',{status:503});
  if(typeof fault==='number')return json({success:false,errors:[{message:'unavailable'}]},fault);
  if(init.method==='GET')return json({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
  const body=JSON.parse(init.body);
  if(body.batch){
   if(!body.batch.every(item=>/^\s*select\b/i.test(item.sql)))log.writes++;
   const results=body.batch.map(item=>select(item.sql));
   if(results.some(r=>!r))return json({success:false,errors:[{message:'bad sql'}]},400);
   if(fault==='contradictory')return json({success:false,result:[{...results[0],meta:{rows_written:2}}]});
   if(fault==='no_accounting')delete results[0].meta;
   if(fault==='written')results[results.length-1].meta.rows_written=3;
   if(fault==='junk')return new Response('<html>',{status:200});
   return json({success:true,result:results});
  }
  if(!/^\s*select\b/i.test(body.sql))log.writes++;
  const result=select(String(body.sql));
  if(!result)return json({success:false,errors:[{message:'bad sql'}]},400);
  if(fault==='contradictory')return json({success:false,result:[{...result,meta:{rows_written:2}}]});
  if(fault==='no_accounting')delete result.meta;
  if(fault==='written')result.meta.rows_written=3;
  if(fault==='junk')return new Response('<html>',{status:200});
  return json({success:true,result:[result]});
 };
 return {fetchImpl,log};
}
const sequential=argv=>argv.includes('--parity-concurrency')?argv:[...argv,'--parity-concurrency','1'];
const parity=async(w,{policy=PARITY_POLICY,now,d1Fault,r2Fault,argv=['--parity'],env=ENV}={})=>{
 const net=endpoints(w,{d1Fault,r2Fault});
 let printed='';
 const sleeps=[];
 const outcome=await runEventsHistoryImportProduction({argv:sequential(argv),env,fetchImpl:net.fetchImpl,out:text=>{printed+=text;},parityPolicy:policy,parityNow:now,paritySleep:async ms=>{sleeps.push(ms);}}).then(summary=>({summary}),error=>({error}));
 return {...outcome,net,sleeps,printed:printed?JSON.parse(printed):null};
};

{
 const w=world4();
 await importAll(w);
 assert.equal(Number(w.sql('SELECT count(*) AS n FROM event_record')[0].n),4,'the corpus is imported');
 const diag=r=>r.printed?.diagnostics??r.error?.details?.diagnostics;

 // clean run: ok, exact counters, diagnostics accompany the printed summary only, never the --out-file detail that --readiness consumes
 const outFile=path.join(tmp,'parity.json');
 const clean=await parity(w,{argv:['--parity','--out-file',outFile]});
 assert.equal(clean.summary.ok,true,JSON.stringify(clean.summary));assert.equal(clean.summary.checked,4);
 const d=diag(clean);
 assert.equal(d.transport.r2_get.logical,4);assert.equal(d.transport.r2_get.attempts,4);assert.equal(d.transport.r2_get.completed,4);assert.equal(d.transport.r2_get.retries,0);assert.equal(d.objectsFullyRead,4);
 assert.equal(d.retryBudget.used,0);assert.equal(d.stoppedBy,null);assert.equal(d.transport.d1_read.completed,d.transport.d1_read.attempts);
 assert.ok(!('diagnostics' in JSON.parse(fs.readFileSync(outFile,'utf8')).detail)&&!('diagnostics' in JSON.parse(fs.readFileSync(outFile,'utf8')).summary),'the parity result file is unchanged');
 assert.equal(clean.net.log.writes,0,'no write was dispatched');
 assert.ok(!JSON.stringify(clean.printed).includes('SECRET'),'no secret in the output');
 assert.ok(!JSON.stringify(d).includes('events/items'),'no key in the diagnostics');

 // R2: each transient fault recovers with the same request; the counters are exact (a recovered body fault is two requests and ONE fully read object)
 for(const [label,fault,kind] of [['throw','throw','network'],['timeout','timeout','timeout'],['503',503,'http_503'],['body','body','body_stream'],['429',429,'http_429']]){
  const r=await parity(w,{r2Fault:n=>n===2?fault:null});
  assert.equal(r.summary?.ok,true,label+': '+(r.error?.reason??JSON.stringify(r.summary)));assert.equal(r.summary.checked,4,label);
  const x=diag(r);
  assert.equal(x.failureKinds[kind],1,label);assert.equal(x.retryBudget.used,1,label);assert.equal(x.transport.r2_get.logical,4,label);assert.equal(x.transport.r2_get.attempts,5,label);assert.equal(x.transport.r2_get.retries,1,label);
  assert.equal(x.transport.r2_get.completed,4,label+': four objects fully read, never five');assert.equal(x.objectsFullyRead,4,label);assert.equal(r.net.log.writes,0,label);
  assert.deepEqual(r.sleeps,[100*8],label+': one bounded backoff');
 }
 // D1: a transient throw, a 503 and a response-body failure on a read each recover
 for(const [label,fault,kind] of [['d1 throw','throw','network'],['d1 503',503,'http_503'],['d1 body','body','body_stream']]){
  const r=await parity(w,{d1Fault:n=>n===3?fault:null});
  assert.equal(r.summary?.ok,true,label+': '+(r.error?.reason??JSON.stringify(r.summary)));assert.equal(r.summary.checked,4,label);
  const x=diag(r);assert.equal(x.failureKinds[kind],1,label);assert.equal(x.retryBudget.used,1,label);assert.equal(x.transport.d1_read.failed+x.transport.d1_describe.failed,1,label);assert.equal(r.net.log.writes,0,label);
 }
 // D1 read accounting: missing, malformed or a written row is TERMINAL on the first request: typed reason, one attempt, no retry, no rows used
 for(const [label,fault,reason,by] of [['no accounting','no_accounting','read_accounting','invalid_accounting'],['junk payload','junk','read_accounting','invalid_accounting'],['written row','written','unexpected_write','unexpected_rows_written']]){
  const r=await parity(w,{d1Fault:n=>n===3?fault:null});
  assert.equal(r.error?.reason,reason,label);const x=diag(r);
  assert.deepEqual(x.stoppedBy,{by,scope:'terminal'},label);assert.equal(x.retryBudget.used,0,label);assert.equal(x.transport.d1_read.failed,0,label);assert.equal(r.net.log.d1.length,3,label+': nothing was dispatched after the terminal answer');assert.equal(x.stopPhase,'command',label);
  assert.equal(r.error.details.writeState,'unknown',label);assert.equal(r.error.details.writes,null,label);assert.equal(r.error.details.reconciliationRequired,true,label);
  const serialized=stopReport(r.error);assert.equal(serialized.writeState,'unknown',label+': the serialized CLI STOP never claims none');assert.equal(serialized.writes,null,label);assert.equal(serialized.reconciliationRequired,true,label);assert.equal(serialized.reason,reason,label);
  assert.equal(x.observedAccounting,fault==='written'?'nonzero':'missing_or_invalid',label);assert.equal(x.dispatchIntent,'read_only',label);
 }
  // a contradictory answer (top-level success:false that still states a written row) is terminal unknown, never an ordinary statement failure
 {
  const r=await parity(w,{d1Fault:n=>n===3?'contradictory':null});
  assert.equal(r.error?.reason,'unexpected_write');assert.equal(stopReport(r.error).writeState,'unknown');assert.equal(stopReport(r.error).writes,null);assert.equal(r.net.log.d1.length,3);
 }
  // precedence: observed written rows beat a retryable status; a permanent status is never made retryable by an unreadable body; ordinary transient answers still recover
 for(const [label,fault] of [['503 with written rows','w503'],['429 with written rows','w429']]){
  const r=await parity(w,{d1Fault:n=>n===3?fault:null});
  assert.equal(r.error?.reason,'unexpected_write',label);const sr=stopReport(r.error);
  assert.equal(sr.writeState,'unknown',label);assert.equal(sr.writes,null,label);assert.equal(sr.reconciliationRequired,true,label);
  assert.equal(r.net.log.d1.length,3,label+': one attempt, the next (valid) answer never masks it');assert.equal(diag(r).retryBudget.used,0,label);assert.equal(diag(r).observedAccounting,'nonzero',label);
 }
 {
  const r=await parity(w,{d1Fault:n=>n===3?'f403body':null});
  assert.equal(r.error?.reason,'read_accounting');const sr=stopReport(r.error);
  assert.equal(sr.writeState,'unknown');assert.equal(sr.writes,null);assert.equal(sr.reconciliationRequired,true);
  assert.equal(r.net.log.d1.length,3,'a permanent 403 with an unreadable body is one attempt');assert.equal(diag(r).retryBudget.used,0);assert.equal(diag(r).lastFailure.status,403);assert.deepEqual(diag(r).stoppedBy,{by:'unreadable_permanent_body',scope:'terminal'});
 }
 for(const [label,fault] of [['503 with an unreadable body','f503body'],['503 with an html body','h503']]){
  const r=await parity(w,{d1Fault:n=>n===3?fault:null});
  assert.equal(r.summary?.ok,true,label+': an ordinary transient 503 still recovers');assert.equal(diag(r).retryBudget.used,1,label);assert.equal(diag(r).failureKinds.http_503,1,label);
 }
 // exhaustion: the logical request is dispatched exactly retries+1 times; per-request stop, sanitized diagnostics, no result file
 {
  const failOut=path.join(tmp,'exhaust.json');
  const r=await parity(w,{r2Fault:()=>'throw',argv:['--parity','--out-file',failOut]});
  const x=diag(r);assert.equal(r.error.reason,'network');
  assert.equal(x.transport.r2_get.attempts,PARITY_POLICY.retries+1);assert.equal(x.transport.r2_get.retries,PARITY_POLICY.retries);assert.equal(x.transport.r2_get.completed,0);assert.equal(x.objectsFullyRead,0);
  assert.deepEqual(x.stoppedBy,{by:'request_attempts',scope:'request'});assert.equal(x.phase,'corpus_read');assert.equal(x.stopPhase,'command');assert.ok(!fs.existsSync(failOut),'no result file');assert.equal(r.net.log.writes,0);
  assert.equal(r.net.log.r2.length,PARITY_POLICY.retries+1,'no dispatch after the stop');
  const e=await parity(w,{d1Fault:()=>'throw'});
  const y=diag(e);assert.equal(e.error.reason,'network');assert.equal(y.phase,'before_first_object_read');assert.equal(y.stopPhase,'binding_open');
  assert.equal(y.transport.d1_describe.attempts+y.transport.d1_read.attempts,PARITY_POLICY.retries+1);
 }
 // GENUINE timeouts through the real adapters: attempt 1's signal really aborts (the adapters made it with AbortSignal.timeout), attempt 2 must carry a DISTINCT, live signal and succeed
 {
  const fast={...PARITY_POLICY,attemptTimeoutMs:40};
  for(const [label,fault] of [['r2 header timeout','hang'],['r2 body timeout','hangbody']]){
   const r=await parity(w,{policy:fast,r2Fault:n=>n===2?fault:null});
   assert.equal(r.summary?.ok,true,label+': '+(r.error?.reason??JSON.stringify(r.summary)));
   const [first,second]=[r.net.log.r2Signals[1],r.net.log.r2Signals[2]];
   assert.ok(first.aborted,label+': attempt 1 signal genuinely fired');assert.notEqual(first,second);assert.equal(r.net.log.r2Live[2],true,label+': attempt 2 carried a live (not yet aborted) signal when it was used');
   assert.equal(diag(r).failureKinds.timeout,1,label);assert.equal(diag(r).transport.r2_get.completed,4,label);assert.equal(diag(r).retryBudget.used,1,label);
  }
  for(const [label,fault] of [['d1 header timeout','hang'],['d1 body timeout','hangbody']]){
   const r=await parity(w,{policy:fast,d1Fault:n=>n===3?fault:null});
   assert.equal(r.summary?.ok,true,label+': '+(r.error?.reason??JSON.stringify(r.summary)));
   const [first,second]=[r.net.log.d1Signals[2],r.net.log.d1Signals[3]];
   assert.ok(first.aborted,label);assert.notEqual(first,second);assert.equal(r.net.log.d1Live[3],true,label+': attempt 2 carried a live signal when it was used');assert.equal(diag(r).failureKinds.timeout,1,label);
  }
  // the per-attempt bound is the policy's, and a permanently dead endpoint still stops after retries+1 attempts, each with its own signal
  const dead=await parity(w,{policy:fast,r2Fault:()=>'hang'});
  assert.equal(dead.error.reason,'network');assert.equal(new Set(dead.net.log.r2Signals).size,PARITY_POLICY.retries+1);assert.equal(diag(dead).transport.r2_get.attempts,PARITY_POLICY.retries+1);
 }
 // local output failure after a successful read is named and carries the diagnostics
 {
  const r=await parity(w,{argv:['--parity','--out-file',path.join(tmp,'missing-directory','parity.json')]});
  assert.ok(r.error,'the evidence file could not be written');assert.equal(diag(r).stopPhase,'local_output');assert.equal(diag(r).objectsFullyRead,4);
 }
 // permanent statuses are never retried and never masked; a changed or missing object is a reported mismatch and NOT a fully read object
 {
  const r=await parity(w,{r2Fault:()=>403});
  assert.equal(r.error.reason,'authorization');assert.equal(diag(r).transport.r2_get.attempts,1);assert.equal(diag(r).retryBudget.used,0);assert.equal(diag(r).transport.r2_get.statusOutcomes[403],1);
  const dd=await parity(w,{d1Fault:()=>403});
  assert.equal(dd.error.reason,'authorization');assert.equal(diag(dd).retryBudget.used,0);
  const key=w.source.objects.keys()[0];const original=w.source.objects.etagOf(key);
  w.source.objects.put(key,JSON.stringify(legacy('p0','epg',T(0),{films:99})));
  const changed=await parity(w);
  assert.equal(changed.summary.ok,false);assert.equal(changed.summary.mismatchesByKind.changed_since_import,1,'the moved object is a mismatch');
  const c=diag(changed);assert.equal(c.retryBudget.used,0,'a 412 is not a transport failure');assert.equal(c.transport.r2_get.statusOutcomes[412],1);assert.equal(c.transport.r2_get.completed,3);assert.equal(c.objectsFullyRead,3);assert.equal(c.transport.r2_get.attempts,4);
  assert.notEqual(original,w.source.objects.etagOf(key));
  const gone=w.source.objects.keys()[1];w.source.objects.remove(gone);
  const missing=await parity(w);
  assert.equal(missing.summary.ok,false);assert.equal(missing.summary.mismatchesByKind.gone,1,'a missing object is a mismatch, never retried');
  assert.equal(diag(missing).transport.r2_get.statusOutcomes[404],1);assert.equal(diag(missing).retryBudget.used,0);
 }
}

// ---- the retry budget and the deadline stop the run through the real wiring, typed, with the stop named ----
{
 const w=world4();await importAll(w);
 const diag=r=>r.printed?.diagnostics??r.error?.details?.diagnostics;
 // every request fails once and then recovers: with 2 retries allowed the third failure stops the run (global scope), exactly
 let seen=new Set();
 const budget=await parity(w,{policy:{...PARITY_POLICY,maxRetries:2},r2Fault:(n,p)=>{if(seen.has(p))return null;seen.add(p);return 'throw';}});
 assert.equal(budget.error.reason,'network');assert.deepEqual(diag(budget).stoppedBy,{by:'retry_budget',scope:'global'});assert.equal(diag(budget).retryBudget.used,2);
 assert.equal(budget.net.log.r2.length,5,'three first attempts and two retries: no dispatch after the budget stop');
 seen=new Set();
 const exact=await parity(w,{policy:{...PARITY_POLICY,maxRetries:4},r2Fault:(n,p)=>{if(seen.has(p))return null;seen.add(p);return 'throw';}});
 assert.equal(exact.summary?.ok,true,'exactly the allowed number of retries still passes');assert.equal(diag(exact).retryBudget.used,4);
 let clock=0;
 const late=await parity(w,{policy:{...PARITY_POLICY,deadlineMs:1000},now:()=>{clock+=600;return clock;}});
 assert.equal(late.error.reason,'network');assert.deepEqual(diag(late).stoppedBy,{by:'deadline',scope:'global'});assert.equal(late.summary,undefined,'no result is accepted after the deadline');
}

// ---- G1: the lower-only `--parity-deadline-ms` flag; hard budget including the last attempt and its backoff ----
{
 const {parseArgs}=await import('../scripts/events-history-import-production.mjs');
 assert.equal(parseArgs(['--parity','--parity-deadline-ms','1200000']).parityDeadlineMs,1200000);
 assert.equal(parseArgs(['--parity']).parityDeadlineMs,undefined,'default unchanged');
 for(const bad of ['0','-1','abc','1.5',String(PARITY_POLICY.deadlineMs+1)])assert.throws(()=>parseArgs(['--parity','--parity-deadline-ms',bad]),error=>error.reason==='parity_deadline_ms_invalid',bad);
 assert.equal(parseArgs(['--parity','--parity-deadline-ms',String(PARITY_POLICY.deadlineMs)]).parityDeadlineMs,PARITY_POLICY.deadlineMs,'the ceiling itself is allowed');
 assert.throws(()=>parseArgs(['--status','--parity-deadline-ms','1000']),error=>error.reason==='usage','only --parity accepts it');
 assert.throws(()=>parseArgs(['--parity','--parity-deadline-ms','1000','--parity-deadline-ms','2000']),error=>error.reason==='usage','once only');
 // the backoff crossing the deadline is a deadline stop with no sleep and no further dispatch
 let clock=0;const t=scripted([netErr(),okR2],{policy:{...PARITY_POLICY,deadlineMs:700,backoffUnitMs:8},now:()=>clock});
 await assert.rejects(()=>t.fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='network');
 assert.deepEqual(t.sleeps,[],'a backoff longer than the remaining budget is never slept');assert.equal(t.dispatches(),1);
 assert.deepEqual(t.guard.report().stoppedBy,{by:'deadline',scope:'global'});
 // a backoff within the budget still retries
 clock=0;const u=scripted([netErr(),okR2],{policy:{...PARITY_POLICY,deadlineMs:5000,backoffUnitMs:8},now:()=>clock});
 assert.equal((await u.fetchImpl(R2URL,{method:'GET'})).status,200);assert.deepEqual(u.sleeps,[800]);
 // the attempt timeout is clamped to the remaining budget: with 10 ms left the guard asks for a 10 ms signal (observed by spying AbortSignal.timeout, no wall clock), and its backoff then crosses the deadline
 const realTimeout=AbortSignal.timeout;const asked=[];
 AbortSignal.timeout=ms=>{asked.push(ms);return realTimeout.call(AbortSignal,ms);};
 try{
  clock=0;const g=createParityGuard({policy:{...PARITY_POLICY,deadlineMs:2000},now:()=>clock,sleep:async()=>{throw new Error('must not sleep');}});clock=1990;
  const hang=g.wrapFetch((url,init)=>new Promise((resolve,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason))));
  await assert.rejects(()=>hang(R2URL,{method:'GET'}),error=>error.reason==='network');
  assert.deepEqual(asked,[10],'the attempt signal is the remaining budget, not the 30 s default');
  assert.deepEqual(g.report().stoppedBy,{by:'deadline',scope:'global'});
 }finally{AbortSignal.timeout=realTimeout;}
 clock=0;
 // the real wiring: the flag lowers the deadline and a late result is refused, with the diagnostics stating the lowered deadline
 const w=world4();await importAll(w);let c2=0;
 const late=await parity(w,{argv:['--parity','--parity-deadline-ms','1000'],now:()=>{c2+=600;return c2;}});
 assert.equal(late.error.reason,'network');assert.equal(late.error.details?.diagnostics?.deadlineMs??late.printed?.diagnostics?.deadlineMs,1000);
}

// ---- every other command is unchanged: zero retries, no guard, no diagnostics ----
{
 const w=world4();await importAll(w);
 const net=endpoints(w,{d1Fault:n=>n===1?'throw':null});
 let printed='';
 await assert.rejects(()=>runEventsHistoryImportProduction({argv:['--status'],env:ENV,fetchImpl:net.fetchImpl,out:t=>{printed+=t;}}),error=>error.reason==='network'&&!error.details?.diagnostics);
 assert.equal(net.log.d1.length,1,'--status makes one attempt and is not retried');
 const net2=endpoints(w);
 await runEventsHistoryImportProduction({argv:['--status'],env:ENV,fetchImpl:net2.fetchImpl,out:t=>{printed=t;}});
 assert.ok(!printed.includes('diagnostics'),'status output carries no diagnostics');
}
// ---- bounded concurrent --parity: same If-Match comparisons, key-order assembly, default 8 ----
{
 const {parseArgs}=await import('../scripts/events-history-import-production.mjs');
 assert.equal(parseArgs(['--parity']).parityConcurrency,PARITY_CONCURRENCY_DEFAULT,'default concurrency is 8');
 assert.equal(parseArgs(['--parity','--parity-concurrency','1']).parityConcurrency,1);
 assert.equal(parseArgs(['--parity','--parity-concurrency',String(PARITY_CONCURRENCY_MAX)]).parityConcurrency,PARITY_CONCURRENCY_MAX);
 for(const bad of ['0','-1','abc','1.5',String(PARITY_CONCURRENCY_MAX+1)])assert.throws(()=>parseArgs(['--parity','--parity-concurrency',bad]),error=>error.reason==='parity_concurrency_invalid',bad);
 assert.throws(()=>parseArgs(['--status','--parity-concurrency','8']),error=>error.reason==='usage','only --parity accepts it');
 assert.throws(()=>parseArgs(['--parity','--parity-concurrency','4','--parity-concurrency','8']),error=>error.reason==='usage','once only');
 const w=world4();await importAll(w);
 const sequentialResult=await Import.verifyParity(w.env,w.source,{concurrency:1});
 const concurrentResult=await Import.verifyParity(w.env,w.source,{concurrency:8});
 assert.equal(sequentialResult.ok,true);assert.deepEqual({ok:concurrentResult.ok,pass:concurrentResult.pass,checked:concurrentResult.checked,mismatches:concurrentResult.mismatches,order:concurrentResult.order},{ok:sequentialResult.ok,pass:sequentialResult.pass,checked:sequentialResult.checked,mismatches:sequentialResult.mismatches,order:sequentialResult.order});
 const key=w.source.objects.keys()[0];
 w.source.objects.put(key,JSON.stringify(legacy('p0','epg',T(0),{films:99})));
 const movedSeq=await Import.verifyParity(w.env,w.source,{concurrency:1});
 const movedPar=await Import.verifyParity(w.env,w.source,{concurrency:4});
 assert.equal(movedSeq.ok,false);assert.deepEqual(movedPar.mismatches,movedSeq.mismatches,'concurrent mismatches stay in manifest key order');
 const clean=await parity(w,{argv:['--parity','--parity-concurrency','8']});
 assert.equal(clean.summary?.ok,false,'the moved object remains a mismatch under the default concurrent operator path');
 const restored=world4();await importAll(restored);
 const concurrentClean=await runEventsHistoryImportProduction({argv:['--parity'],...{binding:restored.env,source:restored.source},env:ENV,fetchImpl:endpoints(restored).fetchImpl,out:()=>{}});
 assert.equal(concurrentClean.ok,true);assert.equal(concurrentClean.checked,4);
}

// ---- the parity guard with overlapping in-flight reads: shared retry budget, terminal stop, deadline ----
{
 const R2Y=R2URL.replace(/\/x$/,'/y');
 const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 // overlapping success
 {
  const guard=createParityGuard({sleep:async()=>{}});
  const fetchImpl=guard.wrapFetch(async()=>{await delay(15);return okR2();});
  const [a,b]=await Promise.all([fetchImpl(R2URL,{method:'GET'}),fetchImpl(R2Y,{method:'GET'})]);
  assert.equal(a.status,200);assert.equal(b.status,200);
  const report=guard.report();assert.equal(report.transport.r2_get.logical,2);assert.equal(report.transport.r2_get.completed,2);assert.equal(report.stoppedBy,null);
 }
 // shared retry budget: two overlapping failures consume one global retry, the second retry is not dispatched
 {
  const guard=createParityGuard({policy:{...PARITY_POLICY,maxRetries:1},sleep:async()=>{}});
  let dispatched=0;
  const fetchImpl=guard.wrapFetch(async()=>{dispatched++;await delay(15);throw netErr();});
  const settled=await Promise.allSettled([fetchImpl(R2URL,{method:'GET'}),fetchImpl(R2Y,{method:'GET'})]);
  assert.ok(settled.every(item=>item.status==='rejected'&&item.reason.reason==='network'));
  assert.equal(guard.report().retryBudget.used,1);assert.deepEqual(guard.report().stoppedBy,{by:'retry_budget',scope:'global'});
  const after=dispatched;
  await assert.rejects(()=>fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='network');
  assert.equal(dispatched,after,'no dispatch after the shared budget stop');
 }
 // terminal stop: an overlapping success is not accepted, and no further request is dispatched
 {
  let release;
  const held=new Promise(resolve=>{release=resolve;});
  let dispatched=0;
  const guard=createParityGuard({sleep:async()=>{}});
  const fetchImpl=guard.wrapFetch(async(url)=>{
   dispatched++;
   if(String(url).includes('.r2.cloudflarestorage.com')){await held;return okR2();}
   return new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_written:3}}]}),{status:200});
  });
  const inflight=fetchImpl(R2URL,{method:'GET'});
  await delay(5);
  await assert.rejects(()=>fetchImpl(D1URL,{method:'POST',body:'{"sql":"SELECT 1"}'}),error=>error.reason==='unexpected_write');
  release();
  await assert.rejects(()=>inflight,error=>error.reason==='unexpected_write','an in-flight success after a terminal stop is not accepted');
  const after=dispatched;
  await assert.rejects(()=>fetchImpl(R2Y,{method:'GET'}),error=>error.reason==='unexpected_write');
  assert.equal(dispatched,after,'terminal stop refuses a new dispatch');
  assert.equal(guard.writeUnknown(),true);
 }
 // deadline with overlapping in-flight reads: neither late success is accepted
 {
  let clock=0,release;
  const held=new Promise(resolve=>{release=resolve;});
  const guard=createParityGuard({policy:{...PARITY_POLICY,deadlineMs:1000},now:()=>clock,sleep:async()=>{}});
  const fetchImpl=guard.wrapFetch(async()=>{await held;return okR2();});
  const first=fetchImpl(R2URL,{method:'GET'});
  const second=fetchImpl(R2Y,{method:'GET'});
  clock=1001;release();
  await assert.rejects(()=>first,error=>error.reason==='network');
  await assert.rejects(()=>second,error=>error.reason==='network');
  assert.deepEqual(guard.report().stoppedBy,{by:'deadline',scope:'global'});
  await assert.rejects(()=>fetchImpl(R2URL,{method:'GET'}),error=>error.reason==='network');
 }
}
clearInterval(keepAlive);
console.log('events history import parity retry ok');
