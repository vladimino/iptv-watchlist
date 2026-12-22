import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 G3: the fixed-key, SELECT-only removal-queue fetch of the Events history import operator, offline. The REAL production D1 wiring (createD1Adapter + the published binding behind
// runEventsHistoryImportProduction) runs against a fake D1 REST endpoint answering from a scratch database that carries every real migration. No provider, no credential, no R2.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {REMOVAL_QUEUE_KEY,parseArgs,runEventsHistoryImportProduction,PINNED_FILES} from '../scripts/events-history-import-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {world} from './event-history-import-lib.mjs';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'air720-rq-'));
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE'};
const sha=text=>createHash('sha256').update(text).digest('hex');
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const U='2026-12-16T09:00:00.000Z';
const doc={schemaVersion:2,films:{a1:{url:'https://letterboxd.com/film/a/',state:'rated',rating:4,legacy:true,refs:[]},b2:{state:'pending',legacy:true},c3:{state:'rated',rating:3.5,legacy:true,legacyLink:{done:true,matched:0}},d4:{state:'rated',rating:5,refs:[{eventKey:'k'}]}}};
function fresh({authority='d1/open',document=doc,partSize=null}={}){
 const w=world();
 const [mode,cutover]=authority.split('/');
 w.sql("UPDATE ratings_domain_authority SET mode="+q(mode)+",cutover="+q(cutover)+",generation=1 WHERE id=1");
 if(document!==null)putDoc(w,document,partSize);
 return w;
}
function putDoc(w,value,partSize=null,key=REMOVAL_QUEUE_KEY){
 const text=typeof value==='string'?value:JSON.stringify(value),etag=sha(text);
 const parts=[];if(partSize){for(let i=0;i<text.length;i+=partSize)parts.push(text.slice(i,i+partSize));}else parts.push(text);
 w.sql("DELETE FROM ratings_document WHERE key="+q(key)+";"+parts.map((body,part)=>"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ("+q(key)+","+part+","+q(body)+","+q(etag)+","+q(U)+");").join(''));
 return etag;
}
// the fake D1 REST endpoint: the exact transport the operator uses; every statement is classified, a write is counted; `hook(n,sql)` runs before the n-th SELECT (a race between reads)
function endpoints(w,{hook=null,rewrite=null}={}){
 const log={selects:[],writes:0};
 const json=(body,code=200)=>new Response(JSON.stringify(body),{status:code});
 const run=sql=>{const r=sqliteSync(['-json','-bail',w.file],{input:'PRAGMA foreign_keys=ON;\n'+sql,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)return null;const out=String(r.stdout).trim();return {success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}};};
 const fetchImpl=async(url,init={})=>{
  const target=new URL(String(url));
  assert.ok(target.hostname==='api.cloudflare.com','no R2 and no other host: '+target.hostname);
  if(init.method==='GET')return json({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
  const body=JSON.parse(init.body);
  const sqls=body.batch?body.batch.map(item=>item.sql):[body.sql];
  for(const sql of sqls){if(!/^\s*select\b/i.test(sql))log.writes++;log.selects.push(sql);if(hook)hook(log.selects.length,sql);}
  const results=sqls.map(run).map((r,i)=>r&&rewrite?rewrite(sqls[i],r):r);
  if(results.some(r=>!r))return json({success:false,errors:[{message:'bad sql'}]},400);
  return json({success:true,result:results});
 };
 return {fetchImpl,log};
}
const fetchQueue=async(w,{outName='queue.json',hook=null,rewrite=null,argv=null}={})=>{
 const net=endpoints(w,{hook,rewrite});
 const file=path.join(tmp,outName);let printed='';
 const outcome=await runEventsHistoryImportProduction({argv:argv??['--fetch-removal-queue','--out-file',file],env:ENV,fetchImpl:net.fetchImpl,out:t=>{printed+=t;}}).then(summary=>({summary}),error=>({error}));
 return {...outcome,net,file,printed};
};
const refused=(result,reason)=>{assert.equal(result.error?.reason,reason,reason+' got '+(result.error?.reason??JSON.stringify(result.summary)));assert.equal(result.net.log.writes,0,'never a write');};
let n=0;const fileOf=()=>'q'+(++n)+'.json';

// the good path over the real transport: D1-owned, d1/open pinned before and after, the document digest is the stored etag, SELECT-only, no R2
{
 const w=fresh();const r=await fetchQueue(w,{outName:fileOf()});
 assert.ok(r.summary,JSON.stringify(r.error?.reason));
 assert.equal(r.summary.source,'d1_ratings_document');assert.equal(r.summary.documentSha256,sha(JSON.stringify(doc)));
 assert.deepEqual([r.summary.authority.mode,r.summary.authority.cutover,r.summary.authority.stageBFlipped],['d1','open',false]);
 assert.equal(r.summary.films,4);assert.equal(r.summary.legacyLinkCandidates,1);assert.equal(r.summary.parts,1);assert.equal(r.summary.identityVerifiedAfterRead,true);
 assert.equal(r.net.log.writes,0);assert.ok(r.net.log.selects.length>=6);
 assert.equal(fs.statSync(r.file).mode&0o777,0o600);
 const written=JSON.parse(fs.readFileSync(r.file,'utf8'));assert.deepEqual(written.detail,doc);assert.equal(written.summary.documentSha256,r.summary.documentSha256);
 assert.ok(!r.printed.includes('"a1"')&&!r.printed.includes('letterboxd.com'),'stdout is aggregates and identity only');
 // multi-part documents are reassembled and digest-verified
 const big={schemaVersion:2,films:Object.fromEntries(Array.from({length:60},(_,i)=>['f'+i,{state:'pending',legacy:true,url:'https://letterboxd.com/film/'+i+'/'}]))};
 const m=fresh({document:big,partSize:600});const mr=await fetchQueue(m,{outName:fileOf()});
 assert.ok(mr.summary.parts>1);assert.equal(mr.summary.films,60);
 // an existing out-file is never overwritten
 const again=await fetchQueue(w,{outName:path.basename(r.file)});assert.ok(again.error,'refused');assert.deepEqual(JSON.parse(fs.readFileSync(r.file,'utf8')).detail,doc);
}
// authority: not d1/open is NEVER an R2 fallback: held, mode r2 (the migration default), no marker row; a Personal stage B flip stops
{
 refused(await fetchQueue(fresh({authority:'d1/held'}),{outName:fileOf()}),'removal_queue_authority_not_open');
 refused(await fetchQueue(fresh({authority:'r2/open'}),{outName:fileOf()}),'removal_queue_authority_unreadable');
 const flipped=fresh();flipped.sql("INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','open',1,1,"+q(U)+")");
 refused(await fetchQueue(flipped,{outName:fileOf()}),'removal_queue_authority_moved');
 const stageA=fresh();stageA.sql("INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,"+q(U)+")");
 assert.ok((await fetchQueue(stageA,{outName:fileOf()})).summary,'only slice B retires this document');
}
// absent document, oversized, corrupted: refused, never partial
{
 refused(await fetchQueue(fresh({document:null}),{outName:fileOf()}),'removal_queue_absent');
 const w=fresh();w.sql("UPDATE ratings_document SET etag='deadbeef' WHERE key="+q(REMOVAL_QUEUE_KEY));
 refused(await fetchQueue(w,{outName:fileOf()}),'removal_queue_authority_unreadable');
 const parts=fresh({document:doc,partSize:40});parts.sql("DELETE FROM ratings_document WHERE key="+q(REMOVAL_QUEUE_KEY)+" AND part=1");
 refused(await fetchQueue(parts,{outName:fileOf()}),'removal_queue_authority_unreadable');
 const huge=fresh({document:null});huge.sql("INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ("+q(REMOVAL_QUEUE_KEY)+",0,"+q('x'.repeat(100))+","+q(sha('x'))+","+q(U)+")");
 huge.sql("UPDATE ratings_document SET body=printf('%.*c',17000000,'x') WHERE key="+q(REMOVAL_QUEUE_KEY));
 refused(await fetchQueue(huge,{outName:fileOf()}),'removal_queue_too_large');
}
// changes DURING the read refuse: a marker held, a document rewritten, a stage B flip between the reads
{
 const held=fresh();
 refused(await fetchQueue(held,{outName:fileOf(),hook:(count,sql)=>{if(/FROM ratings_document WHERE key=\? ORDER|part, body, etag/i.test(sql)||/SELECT part, body, etag/.test(sql))held.sql("UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");}}),'removal_queue_authority_not_open');
 const rewritten=fresh();
 refused(await fetchQueue(rewritten,{outName:fileOf(),hook:(count,sql)=>{if(/SELECT part, body, etag/.test(sql))putDoc(rewritten,{...doc,films:{...doc.films,z9:{state:'pending',legacy:true}}});}}),'removal_queue_changed');
 const flip=fresh();
 refused(await fetchQueue(flip,{outName:fileOf(),hook:(count,sql)=>{if(/SELECT part, body, etag/.test(sql))flip.sql("INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','open',1,1,"+q(U)+")");}}),'removal_queue_authority_moved');
}
// P1.1a: the pinned authority and document are compared exactly across before / observed / after, and the intermediate read is bounded
{
 const isRead=sql=>/SELECT part, body, etag/.test(sql),isAggregate=sql=>/count\(\*\) AS parts/.test(sql);
 // a d1/open generation change alone (mode and cutover unchanged, document untouched) is a change
 const gen=fresh();
 refused(await fetchQueue(gen,{outName:fileOf(),hook:(count,sql)=>{if(isRead(sql))gen.sql("UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1");}}),'removal_queue_changed');
 // a same-byte-length rewrite BEFORE the read (different etag) and AFTER it (the read was of the old text) both refuse
 const text=JSON.stringify(doc);
 const before=fresh();
 refused(await fetchQueue(before,{outName:fileOf(),hook:(count,sql)=>{if(isRead(sql))putDoc(before,text.replace('a1','a9'));}}),'removal_queue_changed');
 assert.equal(text.replace('a1','a9').length,text.length,'same byte length');
 const afterw=fresh();let aggregates=0;
 refused(await fetchQueue(afterw,{outName:fileOf(),hook:(count,sql)=>{if(isAggregate(sql)&&++aggregates===2)putDoc(afterw,text.replace('a1','a9'));}}),'removal_queue_changed');
 // the document grew past the ceiling between the pre-check and the read: the bounded SELECT returns nothing, nothing is transferred
 const grown=fresh();let transferred=0;
 refused(await fetchQueue(grown,{outName:fileOf(),hook:(count,sql)=>{if(isRead(sql))grown.sql("UPDATE ratings_document SET body=printf('%.*c',17000000,'x') WHERE key="+q(REMOVAL_QUEUE_KEY));},rewrite:(sql,result)=>{if(isRead(sql))transferred=result.results.length;return result;}}),'removal_queue_changed');
 assert.equal(transferred,0,'an oversize intermediate document is not transferred');
 // one aggregate row, safe non-negative integer accounting, a sha-256 etag
 for(const mutate of [
  row=>({...row,parts:'1'}),row=>({...row,parts:null}),row=>({...row,parts:-1}),row=>({...row,bytes:1.5}),row=>({...row,bytes:Number.MAX_SAFE_INTEGER+2}),
  row=>({...row,lo:'',hi:''}),row=>({...row,lo:'zz',hi:'zz'}),row=>({...row,hi:'0'.repeat(64)}),row=>({...row,lo:null}),
 ]){
  const w=fresh();
  refused(await fetchQueue(w,{outName:fileOf(),rewrite:(sql,result)=>isAggregate(sql)?{...result,results:[mutate(result.results[0])]}:result}),'removal_queue_authority_unreadable');
 }
 for(const results of [[],null,[{parts:1,bytes:1,lo:'a',hi:'a'},{parts:1,bytes:1,lo:'a',hi:'a'}]]){
  const w=fresh();
  refused(await fetchQueue(w,{outName:fileOf(),rewrite:(sql,result)=>isAggregate(sql)?{...result,results}:result}),'removal_queue_authority_unreadable');
 }
 // an unknown state token is not a candidate that can hide: the writer's state set only
 for(const state of ['pending','rated','expired','gave_up','not_rated','conflict','not_found']){
  const w=fresh({document:{schemaVersion:2,films:{a:{state,legacy:true,rating:4}}}});assert.ok((await fetchQueue(w,{outName:fileOf()})).summary,state);
 }
 for(const state of ['ratd','Rated','done','']){
  const w=fresh({document:{schemaVersion:2,films:{a:{state,legacy:true,rating:4}}}});refused(await fetchQueue(w,{outName:fileOf()}),'removal_queue_invalid');
 }
}
// strict shape: a malformed candidate-critical field stops, nothing is silently filtered
{
 const bad=[
  '{',' ','[]','null','{"schemaVersion":2}','{"schemaVersion":2,"films":[]}','{"schemaVersion":1,"films":{}}','{"films":{}}',
  {schemaVersion:2,films:{'a b':{state:'pending'}}},{schemaVersion:2,films:{a:null}},{schemaVersion:2,films:{a:[]}},{schemaVersion:2,films:{a:{}}},{schemaVersion:2,films:{a:{state:7}}},
  {schemaVersion:2,films:{a:{state:'rated',legacy:'yes',rating:4}}},{schemaVersion:2,films:{a:{state:'rated',legacy:true}}},{schemaVersion:2,films:{a:{state:'rated',legacy:true,rating:'4'}}},
  {schemaVersion:2,films:{a:{state:'rated',legacy:true,rating:4.2}}},{schemaVersion:2,films:{a:{state:'rated',legacy:true,rating:6}}},{schemaVersion:2,films:{a:{state:'rated',legacy:true,rating:4,legacyLink:{}}}},
  {schemaVersion:2,films:{a:{state:'pending',refs:'x'}}},{schemaVersion:2,films:{},legacyLink:{ids:'x'}},
 ];
 for(const document of bad){
  const w=fresh({document:null});putDoc(w,document);
  const r=await fetchQueue(w,{outName:fileOf()});
  assert.ok(r.error&&['removal_queue_invalid','removal_queue_authority_unreadable'].includes(r.error.reason),JSON.stringify(document)+' -> '+(r.error?.reason??'accepted'));
  assert.equal(r.net.log.writes,0);
 }
 const okq=fresh({document:{schemaVersion:2,films:{},legacyLink:{ids:[]}}});assert.equal((await fetchQueue(okq,{outName:fileOf()})).summary.films,0);
}
// CLI gates and pins
{
 assert.throws(()=>parseArgs(['--fetch-removal-queue']),error=>error.reason==='out_file_required');
 assert.throws(()=>parseArgs(['--fetch-removal-queue','--out-file','x','--key','events/items/y.json']),error=>error.reason==='usage','the key is never an argument');
 assert.equal(parseArgs(['--fetch-removal-queue','--out-file','x']).command,'fetch-removal-queue');
 assert.ok(PINNED_FILES.includes('src/ratings-d1.js'),'the library reader this command reuses is pinned');
}
fs.rmSync(tmp,{recursive:true,force:true});
console.log('events history removal queue fetch ok');
