import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// The discovery schema operator (ADR 0085, ADR 0162): status, the schema apply, and the refusal of the retired cutover commands. Counts below are fixtures. Nothing here calls Cloudflare.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp} from 'node:fs/promises';
import {applyDecision, DISCOVERY_TABLES, discoveryStatements, migrationStatements, PREREQUISITE, PRODUCTION_ACCOUNT_ID, PRODUCTION_DATABASE_ID, runDiscoveryProduction} from '../scripts/discovery-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const TOKEN='test-token-value';
const SECRET='test-secret-value';
const script=path.resolve('scripts/discovery-production.mjs');
const statements=discoveryStatements();
assert.equal(statements.length,29);
assert.deepEqual(statements,migrationStatements(fs.readFileSync('migrations/0011_discovery_authority.sql','utf8')));
assert.equal(statements.some(sql=>/\bINTO\s+film\b|\bINTO\s+candidate\b|\bINTO\s+ratings_|\bINTO\s+prediction_|\bINTO\s+owner_review_|\bINTO\s+published_epg_|\bwatchlist_film\b|\bCOMMIT\b/i.test(sql)),false);
assert.equal(PREREQUISITE.length,26);
assert.equal(DISCOVERY_TABLES.length,16);
for(const name of PREREQUISITE)assert.match(statements[0],new RegExp(name));
const absent=Object.fromEntries(DISCOVERY_TABLES.map(name=>[name,false]));
assert.equal(applyDecision({schemaVersion:10,discovery:absent,prerequisite:true,authorities:true}),'apply');
assert.equal(applyDecision({schemaVersion:9,discovery:absent,prerequisite:true,authorities:true}),'schema_unexpected');
assert.equal(applyDecision({schemaVersion:11,discovery:absent,prerequisite:true,authorities:true}),'schema_unexpected');
assert.equal(applyDecision({schemaVersion:10,discovery:absent,prerequisite:false,authorities:true}),'prerequisite_incomplete');
assert.equal(applyDecision({schemaVersion:10,discovery:absent,prerequisite:true,authorities:false}),'prerequisite_incomplete');
assert.equal(applyDecision({schemaVersion:10,discovery:{...absent,discovery_authority:true},prerequisite:true,authorities:true}),'partial_schema');
assert.equal(applyDecision({schemaVersion:11,discovery:Object.fromEntries(DISCOVERY_TABLES.map(name=>[name,true])),prerequisite:true,authorities:true,marker:{mode:'r2',cutover:'open',generation:0,programmeRunId:null}}),'already_applied');
assert.equal(applyDecision({schemaVersion:11,discovery:Object.fromEntries(DISCOVERY_TABLES.map(name=>[name,true])),prerequisite:true,authorities:true,marker:{mode:'d1',cutover:'open',generation:0,programmeRunId:null}}),'partial_schema');
assert.equal(applyDecision({schemaVersion:11,discovery:Object.fromEntries(DISCOVERY_TABLES.map(name=>[name,true])),prerequisite:true,authorities:true,marker:{mode:'r2',cutover:'open',generation:1,programmeRunId:'run-old'}}),'loaded');
const bare=spawnSync(process.execPath,[script],{encoding:'utf8'});
assert.equal(bare.status,0,bare.stderr);
assert.deepEqual(JSON.parse(bare.stdout),{configured:false,writes:false,writeState:'none'});
// ADR 0162: the cutover commands are retired and refused before any request, whatever their other arguments, by the script and by the runner; the offline status keeps refusing writes.
for(const flag of ['--load','--reset-load','--import','--reset-import','--hold','--activate','--revert']){
 for(const extra of [[],['--confirm','x','--producers-drained']]){
  const retired=spawnSync(process.execPath,[script,flag,...extra,'--target','iptv'],{encoding:'utf8'});
  assert.equal(retired.status,2,flag);
  assert.match(retired.stdout,/retired/,flag);
 }
}
const offlineHold=spawnSync(process.execPath,['scripts/discovery-authority.mjs','--database','/tmp/iptv/discovery.sqlite','--hold'],{encoding:'utf8'});
assert.equal(offlineHold.status,2);
const offlineResetImport=spawnSync(process.execPath,['scripts/discovery-authority.mjs','--database','/tmp/iptv/discovery.sqlite','--reset-import'],{encoding:'utf8'});
assert.equal(offlineResetImport.status,2);
const missingConfirm=spawnSync(process.execPath,[script,'--apply','--target','iptv'],{encoding:'utf8'});
assert.equal(missingConfirm.status,2);
assert.match(missingConfirm.stdout,/confirm_required/);
const badTarget=spawnSync(process.execPath,[script,'--apply','--confirm','apply','--target','other'],{encoding:'utf8'});
assert.equal(badTarget.status,2);
assert.match(badTarget.stdout,/target_refused/);
const offline=spawnSync(process.execPath,['scripts/discovery-authority.mjs','--database','/tmp/iptv/discovery.sqlite','--apply'],{encoding:'utf8'});
assert.equal(offline.status,2);
const offlineReset=spawnSync(process.execPath,['scripts/discovery-authority.mjs','--database','/tmp/iptv/discovery.sqlite','--reset-load'],{encoding:'utf8'});
assert.equal(offlineReset.status,2);

const NAMES=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority'];
function sql(file, input, {json=false}={}){
 const result=sqliteSync([...(json?['-json']:[]),'-bail',file],{input,encoding:'utf8',maxBuffer:1<<26});
 if(result.status!==0)throw new Error(result.stderr||'sqlite failed');
 if(!json)return result.stdout;
 const text=result.stdout.trim();
 return text?JSON.parse(text):[];
}
function applyMigrations(file, count){
 for(const name of NAMES.slice(0,count)){
  const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+fs.readFileSync('migrations/'+name+'.sql','utf8'),encoding:'utf8'});
  if(result.status!==0)throw new Error(name+'\n'+result.stderr);
 }
}
function responseJson(payload, status=200){
 return new Response(JSON.stringify(payload),{status,headers:{'content-type':'application/json'}});
}
function env(){
 return {
  D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,
  D1_BACKFILL_API_TOKEN:TOKEN,
  D1_BACKFILL_DATABASE_ID:PRODUCTION_DATABASE_ID,
  R2_SNAPSHOT_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,
  R2_SNAPSHOT_ACCESS_KEY_ID:'test-access',
  R2_SNAPSHOT_SECRET_ACCESS_KEY:SECRET,
  R2_SNAPSHOT_BUCKET:'iptv',
 };
}
async function install(count){
 const root=await mkdtemp(path.join(os.tmpdir(),'air320-'));
 const productionFile=path.join(root,'production.sqlite');
 sql(productionFile,'PRAGMA user_version=0;');
 applyMigrations(productionFile, count);
 const objects=new Map();
 const calls={batches:[],gets:[]};
 const control={failAt:null,flipOnGet:null};
 function putObject(key, value, options={}){
  const text=typeof value==='string'?value:JSON.stringify(value);
  objects.set(key,{text, etag:options.etag??('etag-'+key+'-'+text.length), size:options.size??Buffer.byteLength(text)});
 }
 function runRead(statement){
  const result=sqliteSync(['-json','-bail',productionFile],{input:'PRAGMA foreign_keys=ON;\n'+statement,encoding:'utf8',maxBuffer:1<<26});
  if(result.status!==0)return responseJson({success:true,result:[{success:false,error:result.stderr.trim()||'statement failed'}]});
  const text=result.stdout.trim();
  return responseJson({success:true,result:[{success:true,results:text?JSON.parse(text):[],meta:{rows_read:1,rows_written:0,bookmark:'sql-bookmark-value'}}]});
 }
 function runBatch(batch){
  const result=sqliteSync(['-bail',productionFile],{input:'PRAGMA foreign_keys=ON;\nBEGIN;\n'+batch.join('\n')+'\nCOMMIT;\n',encoding:'utf8',maxBuffer:1<<26});
  if(result.status!==0)return responseJson({success:true,result:[{success:false,error:result.stderr.trim()||'statement failed'}]});
  return responseJson({success:true,result:batch.map(()=>({success:true,results:[],meta:{rows_written:1}}))});
 }
 async function fetchImpl(url, init={}){
  const target=new URL(url);
  assert.equal(target.pathname.includes('time_travel/restore'),false);
  const database=target.pathname.match(/\/d1\/database\/([^/]+)(?:\/(.*))?$/);
  if(database){
   const id=database[1], rest=database[2]||'';
   assert.equal(id,PRODUCTION_DATABASE_ID);
   if((init.method||'GET')==='GET'&&rest==='')return responseJson({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
   if((init.method||'GET')==='GET'&&rest==='time_travel/bookmark')return responseJson({success:true,result:{bookmark:'bookmark-before-image'}});
   if((init.method||'GET')!=='POST'||rest!=='query')return responseJson({success:false},404);
   const body=JSON.parse(init.body);
   if(body.batch){
    calls.batches.push(body.batch.map(item=>item.sql));
    if(control.beforeBatch)control.beforeBatch(calls.batches.at(-1));
    if(control.failAt===calls.batches.length)return responseJson({success:false},500);
    const response=runBatch(body.batch.map(item=>item.sql));
    if(control.afterBatch)control.afterBatch(calls.batches.length);
    return response;
   }
   if(typeof body.sql==='string')return runRead(body.sql);
   return responseJson({success:false},400);
  }
  if(!target.pathname.startsWith('/iptv/'))return new Response('no',{status:404});
  const key=decodeURIComponent(target.pathname.slice('/iptv/'.length));
  const object=objects.get(key);
  if(!object)return new Response(null,{status:404});
  const headers={'etag':'"'+object.etag+'"','content-length':String(object.size),'content-type':'application/json'};
  if((init.method||'GET')==='HEAD')return new Response(null,{status:200,headers});
  if((init.method||'GET')==='GET'){
   calls.gets.push(key);
   if(control.flipOnGet===key)object.etag='flipped-etag-value';
   return new Response(object.text,{status:200,headers});
  }
  return new Response('no',{status:403});
 }
 return {productionFile, putObject, fetchImpl, calls, objects, control};
}
function argv(args){return ['node','discovery-production.mjs',...args];}
function run(args, installed, clock=Date.parse('2026-11-04T12:00:00.000Z')){
 return runDiscoveryProduction({argv:argv(args), env:env(), fetchImpl:installed.fetchImpl, now:()=>clock});
}
function seed(installed){
 installed.putObject('sync.json',{stage:'complete',updatedAt:'2026-11-04T11:00:00.000Z'});
 installed.putObject('epg/resolver-lease.json',{id:'lease-1',expiresAt:0});
 installed.putObject('epg/discovery-latest.json',{programmeRunId:'run-old',items:[{key:'hidden'}]});
 installed.putObject('epg/generations/run-old/discovery-latest.json',{programmeRunId:'run-old',items:[{key:'hidden'}]});
 sql(installed.productionFile,"UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='run-old', generation=2, watchlist_generation=2 WHERE id=1;");
}

{
 const installed=await install(9);
 seed(installed);
 const refused=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(refused.exit,3,JSON.stringify(refused.result));
 assert.equal(refused.result.reason,'schema_unexpected');
 assert.equal(installed.calls.batches.length,0);
 assert.equal(sql(installed.productionFile,'SELECT version FROM schema_contract;',{json:true})[0].version,9);
}

{
 const installed=await install(10);
 sql(installed.productionFile,'CREATE TABLE discovery_cas (id INTEGER);');
 seed(installed);
 sql(installed.productionFile,"UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=12 WHERE id=1;");
 const refused=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(refused.exit,3,JSON.stringify(refused.result));
 assert.equal(refused.result.reason,'partial_schema');
 assert.equal(installed.calls.batches.length,0);
}

{
 const installed=await install(10);
 seed(installed);
 sql(installed.productionFile,"UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=12 WHERE id=1;");
 installed.putObject('sync.json',{stage:'epg',updatedAt:'2026-11-04T11:50:00.000Z'});
 const refused=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(refused.exit,3,JSON.stringify(refused.result));
 assert.equal(refused.result.reason,'writer_active');
 assert.equal(installed.calls.batches.length,0);
 const status=await run(['--target','iptv'], installed);
 assert.equal(status.exit,0,JSON.stringify(status.result));
 assert.equal(status.result.writers.sync,'active');
 assert.equal(status.result.writes,false);
}

{
 const installed=await install(10);
 seed(installed);
 sql(installed.productionFile,"UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=12 WHERE id=1;");
 const status=await run(['--target','iptv'], installed);
 assert.equal(status.exit,0,JSON.stringify(status.result));
 assert.equal(status.result.writes,false);
 assert.equal(status.result.writeState,'none');
 assert.equal(status.result.schemaVersion,10);
 assert.equal(status.result.decision,'apply');
 assert.equal(status.result.discoveryTables,0);
 assert.equal(status.result.prerequisiteTables,26);
 assert.equal(status.result.authorityRows,4);
 assert.equal(status.result.rowsWritten,0);
 assert.equal(status.result.bookmarkPrefix,'bookmark-bef');
 assert.equal(JSON.stringify(status.result).includes('bookmark-before-image'),false);
 assert.equal(JSON.stringify(status.result).includes(TOKEN),false);
 assert.equal(JSON.stringify(status.result).includes(PRODUCTION_DATABASE_ID),false);
 assert.equal(status.result.markers.ratings.generation,12);
 assert.equal(status.result.markers.publishedEpg.programmeRunId,'run-old');
 assert.equal(status.result.source.shared.present,true);
 assert.equal(status.result.source.generation.present,true);
 assert.equal(status.result.source.shared.etagPrefix.length,12);
 assert.equal(installed.calls.gets.includes('epg/discovery-latest.json'),false);
 assert.equal(installed.calls.gets.includes('epg/generations/run-old/discovery-latest.json'),false);
 assert.equal(installed.calls.batches.length,0);
 const applied=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(applied.exit,0,JSON.stringify(applied.result));
 assert.equal(applied.result.operation,'apply');
 assert.equal(applied.result.writes,true);
 assert.equal(applied.result.mode,'r2');
 assert.equal(applied.result.generation,0);
 assert.equal(applied.result.observations,0);
 assert.equal(applied.result.schemaVersion,11);
 assert.equal(installed.calls.batches.length,1);
 assert.equal(installed.calls.batches[0].length,29);
 assert.equal(sql(installed.productionFile,"SELECT mode, cutover, generation FROM discovery_authority WHERE id=1;",{json:true})[0].mode,'r2');
 assert.equal(sql(installed.productionFile,"SELECT mode, generation FROM ratings_domain_authority WHERE id=1;",{json:true})[0].generation,12);
 const again=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(again.exit,3,JSON.stringify(again.result));
 assert.equal(again.result.reason,'already_applied');
 assert.equal(again.result.writes,false);
 assert.equal(installed.calls.batches.length,1);
}
// The runner itself refuses a retired command before any request to Cloudflare.
{
 const installed=await install(10);
 seed(installed);
 for(const flag of ['--load','--reset-load','--import','--reset-import','--hold','--activate','--revert']){
  let refused;
  try{refused=await run([flag,'--confirm','x','--producers-drained','--target','iptv'], installed);}catch(error){refused={exit:error.exitCode,result:{reason:error.reason}};}
  assert.equal(refused.exit,2,flag);
  assert.equal(refused.result.reason,'retired',flag);
 }
 assert.equal(installed.calls.batches.length,0);
 assert.equal(installed.calls.gets.length,0);
}

console.log('discovery production entry: status and the schema apply fail closed, and the cutover commands are retired');
