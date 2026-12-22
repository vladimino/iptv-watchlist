import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// The published EPG operator (ADR 0079, ADR 0162): status, the schema apply, and the refusal of the retired cutover commands. Counts below are fixtures. Nothing here calls Cloudflare.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {mkdtemp} from 'node:fs/promises';
import {d1Standin} from './d1-standin.mjs';
import {currentGeneration, repairMirrors, writeMirrors} from '../src/published-epg.js';
import {applyDecision, migrationStatements, PREDICTION_TABLES, PRODUCTION_ACCOUNT_ID, PRODUCTION_DATABASE_ID, publishedEpgStatements, runPublishedEpgProduction} from '../scripts/published-epg-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const TOKEN='test-token-value';
const SECRET='test-secret-value';
const script=path.resolve('scripts/published-epg-production.mjs');
assert.equal(fs.existsSync('scripts/published-epg-authority.mjs'),false,'the offline import, activate and revert script is retired (ADR 0162)');
const statements=publishedEpgStatements();
assert.deepEqual(statements,migrationStatements(fs.readFileSync('migrations/0008_published_epg_authority.sql','utf8')));
assert.ok(statements.length>3);
assert.equal(statements.some(sql=>/\bINTO\s+film\b|\bINTO\s+candidate\b|\bINTO\s+prediction_|\bCREATE\s+TABLE\s+prediction_|\bwatchlist_film\b|\bCOMMIT\b/i.test(sql)),false);
assert.equal(statements.some(sql=>/\bBEGIN\b/i.test(sql)&&!/^CREATE TRIGGER\b/i.test(sql.trim())),false);
assert.match(statements.join('\n'),/prediction_domain_authority/);
for(const name of PREDICTION_TABLES)assert.match(statements.join('\n'),new RegExp(name));
const absentTables=Object.fromEntries(['published_epg_authority','published_epg_cas','published_epg_generation','published_epg_document','published_epg_member','published_epg_show','published_epg_stage','published_epg_stage_chunk','published_epg_stage_row'].map(name=>[name,false]));
const readyPrediction=Object.fromEntries(PREDICTION_TABLES.map(name=>[name,true]));
assert.equal(applyDecision({schemaVersion:6,tables:absentTables,prediction:readyPrediction}),'schema_unexpected');
assert.equal(applyDecision({schemaVersion:7,tables:{published_epg_authority:false}}),'prediction_prerequisite');
assert.equal(applyDecision({schemaVersion:7,tables:absentTables,prediction:readyPrediction}),'apply');
assert.equal(applyDecision({schemaVersion:5,tables:{published_epg_authority:false}}),'schema_unexpected');
assert.equal(applyDecision({schemaVersion:8,tables:{published_epg_authority:false}}),'partial_schema');
assert.equal(applyDecision({schemaVersion:6,tables:{published_epg_authority:true}}),'partial_schema');
assert.equal(applyDecision({schemaVersion:8,tables:Object.fromEntries(['published_epg_authority','published_epg_cas','published_epg_generation','published_epg_document','published_epg_member','published_epg_show','published_epg_stage','published_epg_stage_chunk','published_epg_stage_row'].map(name=>[name,true]))}),'already_applied');

const bare=spawnSync(process.execPath,[script],{encoding:'utf8'});
assert.equal(bare.status,0,bare.stderr);
assert.deepEqual(JSON.parse(bare.stdout),{configured:false,writes:false,writeState:'none'});
// ADR 0162: the cutover commands are retired and refused before any request, whatever their other arguments.
for(const command of ['--load','--activate','--revert','--release-hold','--seal-hold']){
 for(const extra of [[],['--confirm','x','--producers-drained']]){
  const retired=spawnSync(process.execPath,[script,command,...extra,'--target','iptv'],{encoding:'utf8'});
  assert.equal(retired.status,2,command);
  assert.match(retired.stderr,/retired/,command);
 }
}
const missingConfirm=spawnSync(process.execPath,[script,'--apply','--target','iptv'],{encoding:'utf8'});
assert.equal(missingConfirm.status,2);
assert.match(missingConfirm.stderr,/confirm/);
const badTarget=spawnSync(process.execPath,[script,'--apply','--confirm','apply','--target','other'],{encoding:'utf8'});
assert.equal(badTarget.status,2);
assert.match(badTarget.stderr,/target_invalid/);

const NAMES=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache'];
function sql(file, input, {json=false}={}){
 const result=sqliteSync([...(json?['-json']:[]),'-bail',file],{input,encoding:'utf8',maxBuffer:1<<26});
 if(result.status!==0)throw new Error(result.stderr||'sqlite failed');
 if(!json)return result.stdout;
 const text=result.stdout.trim();
 return text?JSON.parse(text):[];
}
function predict(file){
 sql(file,'UPDATE schema_contract SET version=7 WHERE id=1;\n'+PREDICTION_TABLES.map(name=>'CREATE TABLE '+name+' (id INTEGER);').join('\n'));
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
function baseEnv(overrides={}){
 return {
  D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,
  D1_BACKFILL_API_TOKEN:TOKEN,
  R2_SNAPSHOT_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,
  R2_SNAPSHOT_ACCESS_KEY_ID:'test-access',
  R2_SNAPSHOT_SECRET_ACCESS_KEY:SECRET,
  R2_SNAPSHOT_BUCKET:'iptv',
  R2_SNAPSHOT_ENDPOINT:'http://127.0.0.1',
  ...overrides,
 };
}
function canonicalEnv(overrides={}){
 const env=baseEnv();
 delete env.R2_SNAPSHOT_ENDPOINT;
 return {...env,...overrides};
}
async function install(schema){
 const root=await mkdtemp(path.join(os.tmpdir(),'air319-'));
 const productionFile=path.join(root,'production.sqlite');
 sql(productionFile,'PRAGMA user_version=0;');
 applyMigrations(productionFile, schema);
 sql(productionFile,'CREATE TABLE IF NOT EXISTS discovery_authority (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL); INSERT OR IGNORE INTO discovery_authority VALUES (1,0);');
 const objects=new Map();
 const calls={urls:[], batches:[]};
 function putObject(key, value){
  const text=typeof value==='string'?value:JSON.stringify(value);
  objects.set(key,{text, etag:'etag-'+key+'-'+text.length});
 }
 function runRead(file, statement){
  const result=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+statement,encoding:'utf8',maxBuffer:1<<26});
  if(result.status!==0)return responseJson({success:true,result:[{success:false,error:result.stderr.trim()||'statement failed'}]});
  const text=result.stdout.trim();
  return responseJson({success:true,result:[{success:true,results:text?JSON.parse(text):[]}]});
 }
 function runBatch(file, batch){
  const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\nBEGIN;\n'+batch.join('\n')+'\nCOMMIT;\n',encoding:'utf8',maxBuffer:1<<26});
  if(result.status!==0)return responseJson({success:true,result:[{success:false,error:result.stderr.trim()||'statement failed'}]});
  return responseJson({success:true,result:batch.map(()=>({success:true,results:[]}))});
 }
 async function fetchImpl(url, init={}){
  const target=new URL(url);
  calls.urls.push(target.pathname);
  assert.equal(target.pathname.includes('time_travel/restore'),false);
  const database=target.pathname.match(/\/d1\/database\/([^/]+)(?:\/(.*))?$/);
  if(database){
   const id=database[1], rest=database[2]||'';
   assert.equal(id,PRODUCTION_DATABASE_ID);
   if((init.method||'GET')==='GET'&&rest==='')return responseJson({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
   if((init.method||'GET')==='GET'&&rest==='time_travel/bookmark')return responseJson({success:true,result:{bookmark:'bookmark-before-image'}});
   if((init.method||'GET')!=='POST'||rest!=='query')return responseJson({success:false},404);
   const body=JSON.parse(init.body);
   if(body.batch){calls.batches.push(body.batch.map(item=>item.sql));return runBatch(productionFile, body.batch.map(item=>item.sql));}
   if(typeof body.sql==='string')return runRead(productionFile, body.sql);
   return responseJson({success:false},400);
  }
  if(!target.pathname.startsWith('/iptv/'))return new Response('no',{status:404});
  const key=decodeURIComponent(target.pathname.slice('/iptv/'.length));
  const object=objects.get(key);
  if((init.method||'GET')==='PUT'){
   const header=new Headers(init.headers||{});
   const match=header.get('if-match');
   if(object&&match&&match.replace(/^"|"$/g,'')!==object.etag)return new Response(null,{status:412});
   if(!object&&header.get('if-none-match')!=='*')return new Response(null,{status:412});
   const text=String(init.body??'');
   const etag='etag-'+key+'-'+Buffer.byteLength(text);
   objects.set(key,{text,etag});
   return new Response(null,{status:200,headers:{etag:'"'+etag+'"','content-length':'0'}});
  }
  if(!object)return new Response(null,{status:404});
  const headers={'etag':'"'+object.etag+'"','content-length':String(Buffer.byteLength(object.text)),'content-type':'application/json'};
  if((init.method||'GET')==='HEAD')return new Response(null,{status:200,headers});
  if((init.method||'GET')==='GET')return new Response(object.text,{status:200,headers});
  return new Response('no',{status:403});
 }
 return {productionFile, putObject, fetchImpl, calls, objects};
}
function argv(args){return ['node','published-epg-production.mjs',...args];}
function run(args, installed, env){
 return runPublishedEpgProduction({argv:argv(args), env:env||baseEnv(), fetchImpl:installed.fetchImpl, now:()=>Date.parse('2026-11-01T12:00:00.000Z')});
}

{
 const installed=await install(6);
 const quiet=baseEnv({R2_SNAPSHOT_ACCOUNT_ID:'',R2_SNAPSHOT_ACCESS_KEY_ID:'',R2_SNAPSHOT_SECRET_ACCESS_KEY:'',R2_SNAPSHOT_BUCKET:''});
 const status=await run(['--target','iptv'], installed, quiet);
 assert.equal(status.exit,0,JSON.stringify(status.result));
 assert.equal(status.result.writes,false);
 assert.equal(status.result.schemaVersion,6);
 assert.equal(status.result.marker,null);
 assert.equal(status.result.r2,'not_configured');
 assert.equal(installed.calls.batches.length,0);
 assert.equal(JSON.stringify(status.result).includes(TOKEN),false);
}

{
 const installed=await install(5);
 const refused=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(refused.exit,3);
 assert.equal(refused.result.reason,'schema_unexpected');
 assert.equal(installed.calls.batches.length,0);
 assert.equal(sql(installed.productionFile,'SELECT version FROM schema_contract;',{json:true})[0].version,5);
}

{
 const installed=await install(6);
 predict(installed.productionFile);
 const applied=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(applied.exit,0,JSON.stringify(applied.result));
 assert.equal(applied.result.operation,'apply');
 assert.equal(applied.result.mode,'r2');
 assert.equal(applied.result.generation,0);
 assert.equal(applied.result.programmeRunId,null);
 assert.equal(applied.result.schemaVersion,8);
 assert.equal(installed.calls.batches.length,1);
 assert.equal(installed.calls.batches[0].some(sql=>/INTO film|INTO candidate|INTO prediction_|CREATE TABLE prediction_|watchlist_film/i.test(sql)),false);
 const again=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(again.exit,3);
 assert.equal(again.result.reason,'already_applied');
 assert.equal(installed.calls.batches.length,1);
}

{
 const installed=await install(6);
 const applied=await run(['--apply','--confirm','apply','--target','iptv'], installed);
 assert.equal(applied.exit,3);
 assert.equal(applied.result.reason,'schema_unexpected');
 assert.equal(installed.calls.batches.length,0);
 assert.equal(sql(installed.productionFile,'SELECT version FROM schema_contract;',{json:true})[0].version,6);
 assert.equal(sql(installed.productionFile,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'published_epg%';",{json:true})[0].n,0);
 const bareSeven=await install(6);
 sql(bareSeven.productionFile,'UPDATE schema_contract SET version=7 WHERE id=1;');
 const held=await run(['--apply','--confirm','apply','--target','iptv'], bareSeven);
 assert.equal(held.exit,3);
 assert.equal(held.result.reason,'prediction_prerequisite');
 assert.equal(bareSeven.calls.batches.length,0);
 assert.equal(sql(bareSeven.productionFile,'SELECT version FROM schema_contract;',{json:true})[0].version,7);
 assert.equal(sql(bareSeven.productionFile,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'published_epg%';",{json:true})[0].n,0);
}

// A retired command is also refused by the runner itself, with no request to Cloudflare.
{
 const installed=await install(6);
 for(const command of ['--load','--activate','--revert','--release-hold','--seal-hold']){
  const refused=await run([command,'--confirm','x','--target','iptv'], installed);
  assert.equal(refused.exit,2,command);
  assert.equal(refused.result.reason,'retired',command);
  assert.equal(refused.result.writes,false);
 }
 assert.equal(installed.calls.batches.length,0);
}

console.log('published EPG production entry: status and the schema apply fail closed, and the cutover commands are retired');
