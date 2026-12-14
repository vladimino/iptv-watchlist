// AIR-720: the parity-only read guard of the Events history import operator, offline. Fault injection is separate for the R2 and the D1 transport, through the REAL production wiring
// (runEventsHistoryImportProduction over a fake fetch): a scratch D1 over the real migrations answers the D1 REST requests and an in-memory R2 answers the S3 GETs. No provider, no credential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PARITY_POLICY,createParityGuard,isSingleSelect,operatorSha256,runEventsHistoryImportProduction} from '../scripts/events-history-import-production.mjs';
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

// ---- the read-only proof of a request ----
{
 assert.equal(isSingleSelect('SELECT 1'),true);
 assert.equal(isSingleSelect("SELECT 1 WHERE a='x;y';"),true,'a ; inside quoted text is data');
 assert.equal(isSingleSelect("SELECT 'it''s;' AS a"),true);
 assert.equal(isSingleSelect('SELECT 1; DELETE FROM t'),false);
 assert.equal(isSingleSelect('DELETE FROM t'),false);
 assert.equal(isSingleSelect("SELECT 'open"),false,'an unterminated literal is refused');
 assert.equal(isSingleSelect('INSERT INTO t SELECT 1'),false);
 const guard=createParityGuard();
 let dispatched=0;
 const fetchImpl=guard.wrapFetch(async()=>{dispatched++;return {ok:true,status:200,json:async()=>({})};});
 const d1=`https://api.cloudflare.com/client/v4/accounts/${PRODUCTION_ACCOUNT_ID}/d1/database/${PRODUCTION_DATABASE_ID}/query`;
 const post=body=>fetchImpl(d1,{method:'POST',body:JSON.stringify(body)});
 for(const bad of [{sql:'INSERT INTO t VALUES (1)'},{sql:'SELECT 1; DELETE FROM t'},{batch:[{sql:'SELECT 1'},{sql:'UPDATE t SET a=1'}]},{batch:[]},{notsql:1}])
  await assert.rejects(()=>post(bad),error=>error instanceof OperatorStop&&error.reason==='parity_not_read_only',JSON.stringify(bad));
 await assert.rejects(()=>fetchImpl(`https://${PRODUCTION_ACCOUNT_ID}.r2.cloudflarestorage.com/iptv/events/items/x`,{method:'PUT'}),error=>error.reason==='parity_not_read_only');
 await assert.rejects(()=>fetchImpl('https://example.test/anything',{method:'GET'}),error=>error.reason==='parity_request_not_allowed');
 assert.equal(dispatched,0,'no refused request reached the transport');
 await post({sql:'SELECT 1;'});await post({batch:[{sql:'SELECT 1'},{sql:'SELECT 2'}]});
 assert.equal(dispatched,2);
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
 const log={d1:[],r2:[],writes:0};
 const answer=(body,code=200)=>({ok:code>=200&&code<300,status:code,json:async()=>body});
 const lite=(input,json)=>sqliteSync([...(json?['-json']:[]),'-bail',w.file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
 const select=sql=>{const result=lite(sql,true);if(result.status!==0)return null;const out=String(result.stdout).trim();return {success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}};};
 const fetchImpl=async(url,init={})=>{
  const target=new URL(String(url));
  if(target.hostname.endsWith('.r2.cloudflarestorage.com')){
   log.r2.push(target.pathname);
   const fault=r2Fault?r2Fault(log.r2.length,target.pathname):null;
   if(fault==='throw')throw new TypeError('network down');
   if(fault==='timeout'){const e=new Error('timed out');e.name='TimeoutError';throw e;}
   if(typeof fault==='number')return new Response('',{status:fault});
   const key=decodeURIComponent(target.pathname.replace(/^\/iptv\//,''));
   const found=w.source.objects.has(key)?await w.source.get(key,{ifMatch:null}):null;
   if(!found||found.status!==200)return new Response('',{status:404});
   const ifMatch=init.headers?.['If-Match']??init.headers?.['if-match'];
   if(ifMatch&&String(ifMatch).replace(/"/g,'')!==found.etag)return new Response('',{status:412});
   const headers={etag:'"'+found.etag+'"','content-length':String(found.body.length)};
   if(fault==='body'){return new Response(new ReadableStream({start(controller){controller.error(new TypeError('terminated'));}}),{status:200,headers});}
   return new Response(found.body,{status:200,headers});
  }
  log.d1.push(init.method+' '+(init.body?'body':'noBody'));
  const fault=d1Fault?d1Fault(log.d1.length):null;
  if(fault==='throw')throw new TypeError('network down');
  if(typeof fault==='number')return answer({success:false,errors:[{message:'unavailable'}]},fault);
  if(init.method==='GET')return answer({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
  const body=JSON.parse(init.body);
  if(body.batch){
   if(!body.batch.every(item=>/^\s*select\b/i.test(item.sql)))log.writes++;
   const results=body.batch.map(item=>select(item.sql));
   if(results.some(r=>!r))return answer({success:false,errors:[{message:'bad sql'}]},400);
   return answer({success:true,result:results});
  }
  if(!/^\s*select\b/i.test(body.sql))log.writes++;
  const result=select(String(body.sql));
  if(!result)return answer({success:false,errors:[{message:'bad sql'}]},400);
  return answer({success:true,result:[result]});
 };
 return {fetchImpl,log};
}
const parity=async(w,{policy=PARITY_POLICY,now,d1Fault,r2Fault,argv=['--parity'],env=ENV}={})=>{
 const net=endpoints(w,{d1Fault,r2Fault});
 let printed='';
 const outcome=await runEventsHistoryImportProduction({argv,env,fetchImpl:net.fetchImpl,out:text=>{printed+=text;},parityPolicy:policy,parityNow:now,paritySleep:NOSLEEP}).then(summary=>({summary}),error=>({error}));
 return {...outcome,net,printed:printed?JSON.parse(printed):null};
};

{
 const w=world4();
 await importAll(w);
 assert.equal(Number(w.sql('SELECT count(*) AS n FROM event_record')[0].n),4,'the corpus is imported');

 // clean run: ok, diagnostics accompany the printed summary only, never the --out-file detail that --readiness consumes
 const outFile=path.join(tmp,'parity.json');
 const clean=await parity(w,{argv:['--parity','--out-file',outFile]});
 assert.equal(clean.summary.ok,true,JSON.stringify(clean.summary));assert.equal(clean.summary.checked,4);
 assert.equal(clean.printed.diagnostics.transport.r2_get.ok,4);assert.equal(clean.printed.diagnostics.retryBudget.used,0);assert.equal(clean.printed.diagnostics.stoppedBy,null);
 assert.equal(clean.printed.diagnostics.objectsCompleted,4);
 assert.ok(!('diagnostics' in JSON.parse(fs.readFileSync(outFile,'utf8')).detail)&&!('diagnostics' in JSON.parse(fs.readFileSync(outFile,'utf8')).summary),'the parity result file is unchanged');
 assert.equal(clean.net.log.writes,0,'no write was dispatched');
 assert.ok(!JSON.stringify(clean.printed).includes('SECRET'),'no secret in the output');
 assert.ok(!JSON.stringify(clean.printed.diagnostics).includes('events/items'),'no key in the diagnostics');

 // R2: a transient throw, a timeout, an HTTP 503 and a body-stream failure each recover with the same request and give the same result
 for(const [label,fault,kind] of [['throw','throw','network'],['timeout','timeout','timeout'],['503',503,'http_5xx'],['body','body','body_stream'],['429',429,'http_429']]){
  const hit=2;
  const r=await parity(w,{r2Fault:(n)=>n===hit?fault:null});
  assert.equal(r.summary?.ok,true,label+': '+(r.error?.reason??JSON.stringify(r.summary)));assert.equal(r.summary.checked,4,label);
  assert.equal(r.printed.diagnostics.failureKinds[kind],1,label+': the failure is counted by kind');
  assert.equal(r.printed.diagnostics.retryBudget.used,1,label);assert.equal(r.net.log.writes,0,label+': no write');
 }
 // D1: a transient throw and a 503 on a read each recover
 for(const [label,fault] of [['d1 throw','throw'],['d1 503',503]]){
  const r=await parity(w,{d1Fault:n=>n===3?fault:null});
  assert.equal(r.summary?.ok,true,label+': '+(r.error?.reason??JSON.stringify(r.summary)));assert.equal(r.summary.checked,4,label);
  assert.equal(r.printed.diagnostics.retryBudget.used,1,label);assert.ok(r.printed.diagnostics.transport.d1_read.failed+r.printed.diagnostics.transport.d1_describe.failed===1,label);assert.equal(r.net.log.writes,0,label);
 }
 // exhaustion: the request is retried a finite number of times, the run stops typed with sanitized diagnostics and no result file
 {
  const failOut=path.join(tmp,'exhaust.json');
  const r=await parity(w,{r2Fault:()=>'throw',argv:['--parity','--out-file',failOut]});
  assert.equal(r.error.reason,'network');assert.equal(r.error.details.diagnostics.transport.r2_get.attempted,PARITY_POLICY.retries+1,'one request: the first attempt plus the bounded retries');
  assert.equal(r.error.details.diagnostics.phase,'corpus_read');assert.equal(r.error.details.diagnostics.objectsCompleted,0);assert.ok(!fs.existsSync(failOut),'no result file');assert.equal(r.net.log.writes,0);
  const e=await parity(w,{d1Fault:()=>'throw'});
  assert.equal(e.error.reason,'network');assert.equal(e.error.details.diagnostics.phase,'before_first_object_read','a D1 failure before the first object read is named as such');
  assert.equal(e.error.details.diagnostics.transport.d1_describe.attempted+e.error.details.diagnostics.transport.d1_read.attempted,PARITY_POLICY.retries+1);
 }
 // permanent errors are never retried and never masked: authorization is one attempt; a changed object is a reported mismatch, not a retry
 {
  const r=await parity(w,{r2Fault:()=>403});
  assert.equal(r.error.reason,'authorization');assert.equal(r.error.details.diagnostics.transport.r2_get.attempted,1);assert.equal(r.error.details.diagnostics.retryBudget.used,0);
  const d=await parity(w,{d1Fault:()=>403});
  assert.equal(d.error.reason,'authorization');assert.equal(d.error.details.diagnostics.retryBudget.used,0);
  const key=w.source.objects.keys()[0];const original=w.source.objects.etagOf(key);
  w.source.objects.put(key,JSON.stringify(legacy('p0','epg',T(0),{films:99})));
  const changed=await parity(w);
  assert.equal(changed.summary.ok,false);assert.equal(changed.summary.mismatchesByKind.changed_since_import,1,'the moved object is a mismatch');assert.equal(changed.printed.diagnostics.retryBudget.used,0,'a 412 is not a transport failure');
  assert.notEqual(original,w.source.objects.etagOf(key));
  const gone=w.source.objects.keys()[1];w.source.objects.remove(gone);
  const missing=await parity(w);
  assert.equal(missing.summary.ok,false);assert.equal(missing.summary.mismatchesByKind.gone,1,'a missing object is a mismatch, never retried');
 }
}

// ---- the retry budget and the deadline stop the run, typed, with the stop named ----
{
 const w=world4();await importAll(w);
 const budget=await parity(w,{policy:{...PARITY_POLICY,maxFailures:2},r2Fault:n=>n%2===1?'throw':null});
 assert.equal(budget.error.reason,'network');assert.equal(budget.error.details.diagnostics.stoppedBy,'retry_budget');assert.ok(budget.error.details.diagnostics.retryBudget.used>=2);
 let clock=0;
 const late=await parity(w,{policy:{...PARITY_POLICY,deadlineMs:1000},now:()=>{clock+=600;return clock;}});
 assert.equal(late.error.reason,'network');assert.equal(late.error.details.diagnostics.stoppedBy,'deadline');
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
console.log('events history import parity retry ok');
