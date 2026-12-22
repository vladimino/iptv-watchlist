import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 archive bound-parameter transport: the narrowly scoped oversized archive parent INSERT travels as a prepared statement with bound parameters, inside the SAME atomic batch as its children, legacy key and witness,
// through the real production composition (driver -> exactBinding -> createPublishedBinding -> adapter.executeEntries -> {batch:[{sql,params}]}) over a scratch sqlite stand-in of the D1 HTTP API. No credential is real.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {runEventsHistoryImportProduction,operatorSha256,BOUND_STATEMENTS} from '../scripts/events-history-import-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,createPublishedBinding,OperatorStop} from '../scripts/published-epg-production.mjs';
import {renderSql} from '../scripts/d1-adapter.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';

const GO='https://example.test/owner-go-bound';
const SHA=operatorSha256();
const args=(command,extra=[])=>['--'+command,'--target','iptv','--confirm',command,'--operator-sha256',SHA,'--go',GO,...extra];
const REST_ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE'};
function restFetch(file,{loseBatchAt=null}={}){
 const calls=[];let writeBatches=0;
 const lite=(input,json)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
 const answer=(body,code=200)=>({ok:code>=200&&code<300,status:code,json:async()=>body});
 const fetchImpl=async(url,init)=>{
  calls.push({url:String(url),method:init.method,body:init.body});
  if(init.method==='GET')return answer({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
  const body=JSON.parse(init.body);
  if(body.batch){
   const allSelect=body.batch.every(item=>/^\s*select\b/i.test(item.sql));
   if(allSelect){
    const results=[];
    for(const item of body.batch){
     const result=lite(item.sql,true);
     if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
     const out=String(result.stdout).trim();
     results.push({success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}});
    }
    return answer({success:true,result:results});
   }
   writeBatches++;
   const result=lite('BEGIN;\n'+body.batch.map(item=>item.params?renderSql(item.sql.replace(/;+$/,''),item.params)+';':item.sql).join('\n')+'\nCOMMIT;');
   if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
   if(writeBatches===loseBatchAt)throw new TypeError('network down');
   return answer({success:true,result:body.batch.map(()=>({success:true,results:[],meta:{rows_written:1}}))});
  }
  const result=lite(String(body.sql),true);
  if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
  const out=String(result.stdout).trim();
  return answer({success:true,result:[{success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}}]});
 };
 return {fetchImpl,calls};
}
const writeBatchesOf=calls=>calls.filter(call=>call.body&&JSON.parse(call.body).batch&&!JSON.parse(call.body).batch.every(item=>/^\s*select\b/i.test(item.sql)));

const entriesOf=call=>JSON.parse(call.body).batch;
const boundCalls=calls=>writeBatchesOf(calls).filter(call=>entriesOf(call).some(entry=>entry.params));
const seed=()=>{
 const w=world({source:memorySource({pageSize:5})});
 // legal historical shape: Cyrillic and apostrophes, rendered literal > 100,000 bytes, details > 90,000 bytes
 const pad="ж'".repeat(30000);
 putLegacy(w.source,{id:'wide-1',type:'watchlist',at:'2026-12-09T09:30:00.000Z',pad,note:"O'Brien — «тест»"});
 putLegacy(w.source,legacy('small-1','epg','2026-12-09T09:31:00.000Z',{films:1}));
 return {w,pad};
};
const drive=(w,argv,mock,extra={})=>runEventsHistoryImportProduction({argv,env:REST_ENV,fetchImpl:mock.fetchImpl,source:w.source,out:()=>{},...extra});

// 0. the binding bounds: only the allow-listed statement may bind; everything else is still refused above the literal bound
{
 const adapter={};const b=createPublishedBinding(adapter,{boundStatements:BOUND_STATEMENTS});
 const big='x'.repeat(120000);
 assert.throws(()=>b.prepare('INSERT INTO t (a) VALUES (?)').bind(big),error=>error instanceof OperatorStop&&error.reason==='batch_too_large');
 assert.equal(b.prepare('INSERT INTO t (a) VALUES (?)').bind('ok').text,"INSERT INTO t (a) VALUES ('ok')");
 const plain=createPublishedBinding(adapter);
 assert.throws(()=>plain.prepare([...BOUND_STATEMENTS][0]).bind(...Array(11).fill(big)),error=>error.reason==='batch_too_large');
}

// 1. the full path: read, apply (the wide object imports whole through one bound batch), replay is a no-op, bytes identical
{
 const {w,pad}=seed();
 const mock=restFetch(w.file);
 await drive(w,args('listing',['--kind','baseline']),mock);
 await drive(w,args('read',['--max-rows','10']),mock);
 const before=boundCalls(mock.calls).length;
 const summary=await drive(w,args('apply',['--max-rows','10']),mock);
 assert.equal(summary.imported,2,JSON.stringify(summary));
 const bound=boundCalls(mock.calls);
 assert.equal(bound.length-before,1,'exactly one batch carried a bound statement');
 const entries=entriesOf(bound[bound.length-1]);
 const boundEntries=entries.filter(entry=>entry.params);
 assert.equal(boundEntries.length,1,'only the parent INSERT is bound');
 assert.ok(boundEntries[0].sql.startsWith('INSERT INTO event_record'));
 assert.ok(Buffer.byteLength(boundEntries[0].sql,'utf8')<=100*1024,'statement text within the 100 KB bound');
 assert.ok(entries.length>1,'children/legacy key/witness/fence travel in the same batch');
 assert.ok(entries.filter(entry=>!entry.params).every(entry=>Buffer.byteLength(entry.sql,'utf8')<=100*1024),'every other entry is a rendered statement within the bound');
 const row=w.sql("SELECT origin,details FROM event_record WHERE id='wide-1'")[0];
 assert.equal(row.origin,'archive');
 const stored=JSON.parse(row.details);
 assert.equal(stored.pad,pad,'Unicode and apostrophes byte for byte');assert.equal(stored.note,"O'Brien — «тест»");
 assert.equal(Number(w.sql("SELECT count(*) AS n FROM event_legacy_key WHERE event_id='wide-1'")[0].n),1,'the legacy key committed with the parent');
 // replay: a second apply changes nothing
 const again=await drive(w,args('apply',['--max-rows','10']),mock);
 assert.equal(again.imported,0);
 assert.equal(Number(w.sql("SELECT count(*) AS n FROM event_record WHERE origin='archive'")[0].n),2);
 const digest=createHash('sha256').update(w.sql("SELECT details FROM event_record WHERE id='wide-1'")[0].details).digest('hex');
 assert.equal(digest,createHash('sha256').update(row.details).digest('hex'));
}

// 2. atomic failure: a statement of the bound batch fails -> nothing of that Event is stored (parent, children, key, witness)
{
 const {w}=seed();
 const mock=restFetch(w.file);
 await drive(w,args('listing',['--kind','baseline']),mock);
 await drive(w,args('read',['--max-rows','10']),mock);
 const failing=async(url,init)=>{
  const body=init.body&&JSON.parse(init.body);
  if(body?.batch?.some(entry=>entry.params)){
   // poison the legacy key of the same batch so the batch must roll back as a whole
   w.sql("INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) SELECT legacy_key,'zz-poison',etag,'2026-12-09T09:30:00.000Z' FROM event_import_manifest WHERE event_id='wide-1'");
  }
  return mock.fetchImpl(url,init);
 };
 await drive(w,args('apply',['--max-rows','10']),{fetchImpl:failing}).catch(()=>{});
 assert.equal(Number(w.sql("SELECT count(*) AS n FROM event_record WHERE id='wide-1'")[0].n),0,'no parent without the rest of its batch');
 assert.equal(Number(w.sql("SELECT count(*) AS n FROM event_legacy_key WHERE event_id='wide-1'")[0].n),0);
}

// 3. an unknown outcome (lost reply) latches: no write retry, the batch is reconciled by the next sweep
{
 const {w}=seed();
 const clean=restFetch(w.file);
 await drive(w,args('listing',['--kind','baseline']),clean);
 await drive(w,args('read',['--max-rows','10']),clean);
 const lost=restFetch(w.file,{loseBatchAt:1});
 await assert.rejects(()=>drive(w,args('apply',['--max-rows','10']),lost),error=>error.details?.writeState==='unknown'||error.reason==='write_uncertain'||error.details?.writeState==='committed');
 assert.equal(writeBatchesOf(lost.calls).length,1,'zero write retries after the lost reply');
 const next=await drive(w,args('apply',['--max-rows','10']),clean);
 assert.equal(Number(w.sql("SELECT count(*) AS n FROM event_record WHERE origin='archive'")[0].n),2,'the next sweep reconciles: both Events are present exactly once '+JSON.stringify(next));
}
console.log('events history import bound transport ok');
