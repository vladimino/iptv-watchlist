import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-621: the family (a) import runner, offline. A scratch sqlite database behind a fake D1 REST endpoint, the real runner and the real manifest planner. No network and no production access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {planManifest} from '../src/identity-evidence-import.js';
import {dryRunFamilyA,ADMISSIONS_KEY} from '../src/identity-evidence-family-a.js';
import {parseArgs,readManifest,run,isAllowedWrite,describeFailure} from '../scripts/identity-evidence-family-a-import.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME} from '../scripts/published-epg-production.mjs';
import {ControlledError,UsageError} from '../scripts/letterboxd-claim-cohort-preflight-production.mjs';

const NEW='0056_identity_evidence_commit_witness_fence.sql';
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const chain=files.slice(0,files.indexOf(NEW)+1);
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-family-a-import-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text,json=false)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const ok=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqlite(file,text,true);assert.equal(r.status,0,r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const lit=value=>value===null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const hex=seed=>seed.repeat(64).slice(0,64);
const VERIFIED='2026-10-20T08:00:00.000Z';
const template=path.join(root,'template.sqlite');
ok(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
ok(template,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-20T10:00:00.000Z' WHERE id=1");
const films=[['tmdb_101','101','lidAAA','inferred'],['tmdb_104','104','abc123',null]];
for(const [key,tmdb,code,identity] of films){
 const entry={tmdb,sourceCode:code,archiveSha256:hex('a'),title:'T',year:2000,verifiedAt:VERIFIED};
 ok(template,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:"+tmdb+"',1,'tmdb:"+tmdb+"','"+VERIFIED+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+tmdb+"','tmdb','"+tmdb+"',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ("+['film:tmdb:'+tmdb,tmdb,code,hex('a'),'T',2000,ADMISSIONS_KEY,key,VERIFIED,'req',VERIFIED].map(lit).join(',')+")");
 void entry;void identity;
}
ok(template,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:900',1,'tmdb:900','"+VERIFIED+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:900','tmdb','900',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:900','900','lidNat','"+hex('d')+"','N',2020,'d1','tmdb_900','"+VERIFIED+"','req','"+VERIFIED+"')");
let n=0;
const database=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);return file;};
const object={key:ADMISSIONS_KEY,etag:'etag-1',record:{films:{tmdb_101:{tmdb:'101',sourceCode:'lidAAA',archiveSha256:hex('a'),verifiedAt:VERIFIED,identity:'inferred'},tmdb_104:{tmdb:'104',sourceCode:'abc123',archiveSha256:hex('a'),filmPath:'/film/d/',verifiedAt:VERIFIED}}}};
const sources={object,listing:{complete:true,listedAt:'2026-11-29T09:00:00.000Z',objects:[{key:ADMISSIONS_KEY,etag:'etag-1'}]},admissions:[],acquisition:{coherent:true,reason:null,acquiredAt:'2026-11-29T09:00:01.000Z',generationBefore:2,generationAfter:2,mode:'d1'}};
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'token-not-real'};
function world(file,{failFinalRunRead=false,malformedRedirect=false,logicalKey=false}={}){
 const counts={requests:0,writes:0,heads:0,complete:false,failedRun:false};
 const fetchImpl=async(url,init={})=>{
  if(String(init.method||'GET').toUpperCase()==='HEAD'){counts.heads++;return new Response(null,{status:200,headers:{etag:'"etag-1"', 'content-length':'4'}});}
  const method=String(init.method||'GET').toUpperCase();
  if(method==='GET')return new Response(JSON.stringify({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:PRODUCTION_DATABASE_NAME}}),{status:200});
  counts.requests++;
  const body=JSON.parse(init.body);
  const list=Array.isArray(body.batch)?body.batch.map(item=>item.sql):[body.sql];
  const isWrite=list.some(sql=>/^\s*(INSERT|UPDATE|DELETE)/i.test(sql));
   if(isWrite){
   counts.writes++;
   if(list.some(sql=>/state='complete'/.test(sql)))counts.complete=true;
   const r=sqlite(file,'BEGIN;\n'+list.join('\n')+'\nCOMMIT;\nSELECT total_changes() AS n;',true);
   if(r.status!==0)return new Response(JSON.stringify({success:false,errors:[{message:String(r.stderr).slice(0,200)}]}),{status:400});
   const written=Number(JSON.parse(r.stdout.trim()).pop().n);
   return new Response(JSON.stringify({success:true,result:list.map((_,i)=>({success:true,results:[],meta:{rows_read:0,rows_written:i===0?written:0,changed_db:true}}))}),{status:200});
  }
  if(failFinalRunRead&&counts.complete&&list.some(sql=>/FROM identity_evidence_import_run/.test(sql))){counts.runReadsAfter=(counts.runReadsAfter||0)+1;if(counts.runReadsAfter===2){counts.failedRun=true;return new Response(JSON.stringify({success:false,errors:[{message:'read failed'}]}),{status:500});}}
  const results=list.map(sql=>{const r=sqlite(file,sql.replace(/;\s*$/,'')+';',true);assert.equal(r.status,0,r.stderr);let out=r.stdout.trim()?JSON.parse(r.stdout):[];if(malformedRedirect&&/film_exists/.test(sql))out=out.map(row=>({...row,redirected:null}));if(logicalKey&&/film_exists/.test(sql))out=out.map(row=>row.tmdb==='101'?{...row,receipt_film_key:'tmdb_999'}:row);return {success:true,results:out,meta:{rows_read:out.length,rows_written:0,changed_db:false}};});
  return new Response(JSON.stringify({success:true,result:results}),{status:200});
 };
 return {fetchImpl,counts};
}
const admissions=()=>rows(template,'SELECT film_id,tmdb,source_code,archive_sha256,verified_at,receipt_key,receipt_film_key,1 AS film_exists,0 AS redirected,1 AS tmdb_rows,1 AS own_trusted FROM film_rated_admission');
const artifact=async()=>{
 const planned=await dryRunFamilyA({runId:'run-a',cohortAt:'2026-11-29T10:00:00.000Z',sources:{...sources,admissions:admissions().filter(row=>row.receipt_key===ADMISSIONS_KEY)},acceptR2Residual:true,planManifest,readLedger:async()=>[]});
 assert.ok(planned.manifest);
 const file=path.join(root,'manifest-'+(n++)+'.json');
 fs.writeFileSync(file,JSON.stringify({kind:'family_a_import_manifest',digest:planned.digest,manifest:planned.manifest}));
 return {file,digest:planned.digest};
};

assert.throws(()=>parseArgs(['node','x','check']),UsageError);
assert.equal(isAllowedWrite("UPDATE film SET id='x'"),false);
assert.equal(isAllowedWrite('INSERT INTO film_identity_evidence (evidence_key) VALUES (?)'),true);
await assert.rejects(()=>readManifest('package.json','0'.repeat(64)),UsageError);

{
 const made=await artifact();
 const file=database();
 const gate=world(file);
 const checked=await run({argv:['node','x','check','--manifest',made.file,'--digest',made.digest],env:ENV,fetchImpl:gate.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
 assert.equal(checked.exitCode,0,JSON.stringify(checked.preconditions));
 assert.equal(gate.counts.writes,0,'check writes nothing');
 const moved=await run({argv:['node','x','apply','--manifest',made.file,'--digest',made.digest,'--owner','owner-a'],env:ENV,fetchImpl:gate.fetchImpl,readEtag:async()=>'etag-other',log:()=>{}});
 assert.equal(moved.exitCode,2);assert.equal(moved.refused,'preconditions_failed');assert.equal(gate.counts.writes,0,'a moved ETag sends no write');
 const applied=await run({argv:['node','x','apply','--manifest',made.file,'--digest',made.digest,'--owner','owner-a'],env:ENV,fetchImpl:gate.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
 assert.equal(applied.exitCode,0,JSON.stringify(applied.apply));
 assert.equal(applied.apply.totals.inserted,2);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,2);
 const back=await run({argv:['node','x','readback','--manifest',made.file,'--digest',made.digest],env:ENV,fetchImpl:gate.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
 assert.equal(back.exitCode,0,JSON.stringify(back.readback));
 assert.equal(back.readback.totals.inserted,2);
}
{
 const made=await artifact();
 const file=database();
 ok(file,"UPDATE film_external_id SET trusted=0 WHERE film_id='film:tmdb:101'");
 const gate=world(file);
 const checked=await run({argv:['node','x','check','--manifest',made.file,'--digest',made.digest],env:ENV,fetchImpl:gate.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
 assert.equal(checked.exitCode,1);assert.equal(checked.preconditions.checks.find(item=>item.name==='historical_binding').pass,false);
 assert.equal(gate.counts.writes,0);
}
assert.equal(describeFailure(new ControlledError('manifest_digest_mismatch')),'manifest_digest_mismatch');
{
 const made=await artifact();
 for(const [name,sql,label] of [
  ['a Film that no longer owns the movie id',"UPDATE film_external_id SET trusted=0 WHERE film_id='film:tmdb:101'",'binding_mismatch'],
  ['a missing historical receipt',"DELETE FROM film_rated_admission WHERE tmdb='104'",'historical_missing'],
  ['an extra historical receipt',"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:105',1,'tmdb:105','"+VERIFIED+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:105','tmdb','105',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:105','105','abc','"+hex('a')+"','T',2000,'"+ADMISSIONS_KEY+"','tmdb_105','"+VERIFIED+"','req','"+VERIFIED+"')",'historical_outside_manifest'],
  ['an unknown receipt origin',"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:106',1,'tmdb:106','"+VERIFIED+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:106','tmdb','106',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:106','106','abc','"+hex('a')+"','T',2000,'elsewhere','tmdb_106','"+VERIFIED+"','req','"+VERIFIED+"')",'unknown_receipt_origin'],
 ]){
  const file=database();
  ok(file,sql);
  const gate=world(file);
  const applied=await run({argv:['node','x','apply','--manifest',made.file,'--digest',made.digest,'--owner','owner-a'],env:ENV,fetchImpl:gate.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
  assert.equal(applied.exitCode,2,name);
  assert.equal(applied.preconditions.checks.find(item=>item.name==='historical_binding').detail.includes(label),true,name+' '+JSON.stringify(applied.preconditions));
  assert.equal(gate.counts.writes,0,name+' wrote');
 }
 const shifted=world(database(),{logicalKey:true});
 const key=await run({argv:['node','x','apply','--manifest',made.file,'--digest',made.digest,'--owner','owner-a'],env:ENV,fetchImpl:shifted.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
 assert.equal(key.exitCode,2);assert.equal(key.preconditions.checks.find(item=>item.name==='historical_binding').detail.includes('binding_mismatch'),true);assert.equal(shifted.counts.writes,0);
 const malformed=world(database(),{malformedRedirect:true});
 const bad=await run({argv:['node','x','apply','--manifest',made.file,'--digest',made.digest,'--owner','owner-a'],env:ENV,fetchImpl:malformed.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
 assert.equal(bad.exitCode,2);assert.equal(bad.preconditions.checks.find(item=>item.name==='historical_binding').detail.includes('binding_malformed'),true);assert.equal(malformed.counts.writes,0);
}
{
 const films={};
 for(let i=1;i<=51;i++){
  const tmdb=String(200+i),key='tmdb_'+tmdb;
  films[key]={tmdb,sourceCode:'c'+i,archiveSha256:hex('a'),verifiedAt:VERIFIED,identity:'inferred'};
 }
 const file=database();
 ok(file,"DELETE FROM film_rated_admission WHERE receipt_key!='d1'");
 for(const [key,entry] of Object.entries(films))ok(file,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:"+entry.tmdb+"',1,'tmdb:"+entry.tmdb+"','"+VERIFIED+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+entry.tmdb+"','tmdb','"+entry.tmdb+"',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ("+['film:tmdb:'+entry.tmdb,entry.tmdb,entry.sourceCode,hex('a'),'T',2000,ADMISSIONS_KEY,key,VERIFIED,'req',VERIFIED].map(lit).join(',')+")");
 const listed=rows(file,"SELECT film_id,tmdb,source_code,archive_sha256,verified_at,receipt_key,receipt_film_key,1 AS film_exists,0 AS redirected,1 AS tmdb_rows,1 AS own_trusted FROM film_rated_admission WHERE receipt_key='"+ADMISSIONS_KEY+"'");
 const planned=await dryRunFamilyA({runId:'run-wide',cohortAt:'2026-11-29T10:00:00.000Z',sources:{...sources,object:{...object,record:{films}},admissions:listed},acceptR2Residual:true,planManifest,readLedger:async()=>[]});
 assert.equal(planned.manifest.chunks.length,2);
 const manifestFile=path.join(root,'wide.json');
 fs.writeFileSync(manifestFile,JSON.stringify({kind:'family_a_import_manifest',digest:planned.digest,manifest:planned.manifest}));
 const gate=world(file);
 let calls=0;
 const readEtag=async()=>{calls++;return calls<3?'etag-1':'etag-moved';};
 const stopped=await run({argv:['node','x','apply','--manifest',manifestFile,'--digest',planned.digest,'--owner','owner-a'],env:ENV,fetchImpl:gate.fetchImpl,readEtag,log:()=>{}});
 assert.equal(stopped.exitCode,2);assert.equal(stopped.apply.stopReason,'r2_moved');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_import_receipt')[0].n,1,'the first chunk receipt is kept');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,50,'the second chunk inserted nothing');
 const boundedFile=database();
 ok(boundedFile,"DELETE FROM film_rated_admission WHERE receipt_key!='d1'");
 for(const [key,entry] of Object.entries(films))ok(boundedFile,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:"+entry.tmdb+"',1,'tmdb:"+entry.tmdb+"','"+VERIFIED+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+entry.tmdb+"','tmdb','"+entry.tmdb+"',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ("+['film:tmdb:'+entry.tmdb,entry.tmdb,entry.sourceCode,hex('a'),'T',2000,ADMISSIONS_KEY,key,VERIFIED,'req',VERIFIED].map(lit).join(',')+")");
 const bounded=world(boundedFile);
 const partial=await run({argv:['node','x','apply','--manifest',manifestFile,'--digest',planned.digest,'--owner','owner-a','--max-chunks','1'],env:ENV,fetchImpl:bounded.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
 assert.equal(partial.exitCode,1);assert.equal(partial.apply.state,'running');assert.equal(partial.apply.outcome,null);
 const rest=await run({argv:['node','x','apply','--manifest',manifestFile,'--digest',planned.digest,'--owner','owner-a'],env:ENV,fetchImpl:bounded.fetchImpl,readEtag:async()=>'etag-1',log:()=>{}});
 assert.equal(rest.exitCode,0,JSON.stringify(rest.apply));
 assert.equal(rest.apply.acceptance.totals.stagedKeys,51);
 assert.equal(rest.apply.acceptance.r2Objects.length,1);assert.equal(rest.apply.acceptance.r2Objects[0].records,51);assert.equal(rest.apply.acceptance.equivalentsMatchReceipts,true);
 const unknown=world(database(),{failFinalRunRead:true});
 const small=await artifact();
 const lost=await run({argv:['node','x','apply','--manifest',small.file,'--digest',small.digest,'--owner','owner-a'],env:{...ENV,R2_SNAPSHOT_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,R2_SNAPSHOT_ACCESS_KEY_ID:'k',R2_SNAPSHOT_SECRET_ACCESS_KEY:'s'},fetchImpl:unknown.fetchImpl,log:()=>{}});
 assert.equal(lost.exitCode,2);assert.equal(lost.apply.outcome,'unknown');assert.ok(lost.r2Heads>=1,'the runner issued the real HEAD');assert.equal(unknown.counts.writes>0,true,'the import had already written');
}
console.log('identity evidence family (a) import runner tests passed');
