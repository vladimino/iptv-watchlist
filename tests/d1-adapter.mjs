import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {D1Error,createD1Adapter,readTarget,renderSql} from '../scripts/d1-adapter.mjs';
import {sqliteSync} from './sqlite-session.mjs';

// AIR-875: the D1 HTTP adapter tests, formerly the adapter half of tests/d1-backfill.mjs. The frozen backfill executor is retired; the adapter, its
// environment-only target configuration and its strict response semantics live in scripts/d1-adapter.mjs.
// The adapter never touches R2, a Worker binding or the deploy configuration, and the Worker bundle does not include it.
const source=fs.readFileSync('scripts/d1-adapter.mjs','utf8');
assert.doesNotMatch(source,/\bBUCKET\b|wrangler|d1_databases|env\.DB\b/);
assert.doesNotMatch(source,/probeAtomicity|scratchDatabaseId|D1_BACKFILL_SCRATCH_DATABASE_ID/);
assert.equal(fs.existsSync('scripts/d1-scratch-g4.mjs'),false);
assert.equal(fs.existsSync('tests/d1-scratch-g4.mjs'),false);
assert.equal(fs.existsSync('scripts/d1-backfill.mjs'),false,'the frozen backfill executor is retired (AIR-875)');
assert.doesNotMatch(fs.readFileSync('build.mjs','utf8'),/d1-backfill/);
assert.doesNotMatch(fs.readFileSync('build.mjs','utf8'),/d1-adapter/);
// AIR-275 phase 1: the Worker is bound to D1 as DB, and only the read-only catalog views reach it.
assert.match(fs.readFileSync('wrangler.jsonc','utf8'),/"d1_databases"[\s\S]*"binding": "DB"[\s\S]*"database_name": "iptv"/);
for(const file of ['src/worker.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/sources.js','src/mcp.js','src/letterboxd-facts.js'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/env\.DB\b/,file);

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-d1-adapter-'));
const ACCOUNT='0123456789abcdef0123456789abcdef',TOKEN='test-d1-token';
const TARGET='11111111-1111-4111-8111-111111111111';
function sqlite(file,input,{json=false}={}){return sqliteSync([...(json?['-json']:[]),'-bail',file],{input,encoding:'utf8'});}
function freshFile(name){const file=path.join(root,name+'.sqlite');fs.rmSync(file,{force:true});assert.equal(sqlite(file,'SELECT 1;').status,0);return file;}
function count(file,sql){const result=sqlite(file,sql,{json:true});assert.equal(result.status,0,result.stderr);const rows=result.stdout.trim()?JSON.parse(result.stdout):[];return rows[0]?.n??0;}

// A fake Cloudflare D1 HTTP API over local SQLite files. A multi-statement {sql} write runs as one script: a failing statement leaves no row of that request. A {batch} body is the executeRendered shape, one result per entry.
function fakeD1(databases){
 const calls=[],hooks=[];
 const server=http.createServer((request,response)=>{
  const chunks=[];request.on('data',chunk=>chunks.push(chunk));request.on('end',async()=>{
   const url=new URL(request.url,'http://127.0.0.1');
   const match=url.pathname.match(/^\/client\/v4\/accounts\/([0-9a-f]{32})\/d1\/database\/([0-9a-f-]{36})(\/query)?$/);
   const send=(status,body)=>{response.writeHead(status,{'Content-Type':'application/json'});response.end(JSON.stringify(body));};
   if(request.headers.authorization!=='Bearer '+TOKEN)return send(403,{success:false,errors:[{code:10000,message:'Authentication error'}]});
   if(!match||match[1]!==ACCOUNT||!databases[match[2]])return send(404,{success:false,errors:[{code:7404,message:'Database not found'}]});
   const database=databases[match[2]];
   if(request.method==='GET'&&!match[3])return send(200,{success:true,errors:[],messages:[],result:{uuid:database.uuid??match[2],name:database.name,version:'production'}});
   if(request.method!=='POST'||!match[3])return send(405,{success:false,errors:[{message:'Method not allowed'}]});
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
   const pieces=Array.isArray(body.batch)?body.batch.map(item=>String(item?.sql||'')):(typeof body.sql==='string'?body.sql.split(';').map(part=>part.trim()).filter(Boolean):null);
   if(!pieces)return send(400,{success:false,errors:[{message:'Missing SQL'}]});
   const sql=Array.isArray(body.batch)?pieces.join('\n'):body.sql;
   const call={database:match[2],sql,batch:Array.isArray(body.batch),write:pieces.some(text=>!/^\s*(SELECT|PRAGMA)\b/i.test(text))};calls.push(call);
   for(const hook of hooks){const result=await hook({...call,phase:'before'});if(typeof result==='number')return send(result,{success:false,errors:[{message:'Injected'}]});}
   const input='PRAGMA foreign_keys=ON;\n'+(call.write?'BEGIN;\n'+sql+'\nCOMMIT;\n':sql+'\n');
   const result=sqlite(database.file,input,{json:true});
   for(const hook of hooks){const after=await hook({...call,phase:'after',ok:result.status===0});if(after==='drop'){request.socket.destroy();return;}if(after==='partial')return send(200,{success:true,errors:[],messages:[],result:[]});if(after==='blank')return send(200,{success:true,errors:[],messages:[],result:pieces.map(()=>({}))});if(after==='nulls')return send(200,{success:true,errors:[],messages:[],result:pieces.map(()=>null)});if(after==='failed-item')return send(200,{success:true,errors:[],messages:[],result:[{success:false,error:'boom'}]});if(typeof after==='number')return send(after,{success:false,errors:[{message:'Injected after commit'}]});}
   if(result.status!==0)return send(400,{success:false,errors:[{code:7500,message:(result.stderr||'SQL error').trim().slice(0,300)}],result:[]});
   const text=result.stdout.trim();
   const rows=text?JSON.parse(text.split('\n').filter(Boolean).length&&text.startsWith('[')?text.replace(/]\s*\[/g,','):'[]'):[];
   const reported=pieces.map((item,index)=>({results:index===0?rows:[],success:true,meta:{changes:0}}));
   send(200,{success:true,errors:[],messages:[],result:reported});
  });
 });
 return {calls,hooks,server,async start(){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return 'http://127.0.0.1:'+server.address().port+'/client/v4';},async stop(){await new Promise(resolve=>server.close(resolve));}};
}
const envFor=(endpoint,extra={})=>({D1_BACKFILL_ACCOUNT_ID:ACCOUNT,D1_BACKFILL_API_TOKEN:TOKEN,D1_BACKFILL_DATABASE_ID:TARGET,D1_BACKFILL_ENDPOINT:endpoint,...extra});
const noSleep=async()=>{};

try{
 // Configuration comes from the environment only and refuses ambiguous targets.
 assert.throws(()=>readTarget({}),/D1_BACKFILL_ACCOUNT_ID/);
 const leftover=readTarget(envFor('https://api.example',{D1_BACKFILL_SCRATCH_DATABASE_ID:TARGET}));
 assert.equal(leftover.databaseId,TARGET);
 assert.equal(leftover.scratchDatabaseId,undefined);
 assert.equal(readTarget(envFor('https://api.example')).scratchDatabaseId,undefined);
 assert.throws(()=>readTarget(envFor('http://d1.example.net')),/loopback/);
 assert.throws(()=>readTarget(envFor('https://api.example',{D1_BACKFILL_MAX_BATCH_STATEMENTS:'0'})),/positive integers/);
 assert.equal(readTarget({...envFor(''),D1_BACKFILL_ENDPOINT:''}).endpoint,'https://api.cloudflare.com/client/v4');
 assert.equal(readTarget(envFor('https://api.example')).databaseName,'iptv');
 assert.equal(renderSql('INSERT INTO t VALUES (?,?,?,?)',["it's",3,null,true]),"INSERT INTO t VALUES ('it''s',3,NULL,1)");

 // A failing last statement rolls its batch back; the unit is one {sql} request; an unconfirmed response is write_uncertain and is never resent.
 {
  const rollFile=freshFile('rollback');
  const rollFake=fakeD1({[TARGET]:{file:rollFile,name:'iptv'}});
  const rollEndpoint=await rollFake.start();
  const adapter=createD1Adapter({target:readTarget(envFor(rollEndpoint)),databaseId:TARGET,sleep:noSleep});
  await adapter.transaction(async()=>{
   await adapter.run('CREATE TABLE batch_ok (id INTEGER PRIMARY KEY)');
   await adapter.run('INSERT INTO batch_ok (id) VALUES (1)');
   await adapter.run('INSERT INTO batch_ok (id) VALUES (2)');
  });
  assert.equal(count(rollFile,'SELECT COUNT(*) AS n FROM batch_ok'),2);
  await assert.rejects(adapter.transaction(async()=>{
   await adapter.run('INSERT INTO batch_ok (id) VALUES (3)');
   await adapter.run('INSERT INTO batch_ok (id) VALUES (4)');
   await adapter.run('INSERT INTO batch_missing (id) VALUES (1)');
  }),error=>error instanceof D1Error&&error.kind==='statement');
  assert.equal(count(rollFile,'SELECT COUNT(*) AS n FROM batch_ok'),2,'a failed last statement rolls the batch back');
  assert.equal(rollFake.calls.filter(call=>call.write).every(call=>call.batch===false),true,'the unit is one {sql} request');
  const joined=rollFake.calls.filter(call=>/INSERT INTO batch_ok \(id\) VALUES \(3\)/.test(call.sql));
  assert.equal(joined.length,1);
  assert.equal(joined[0].batch,false);
  assert.match(joined[0].sql,/INSERT INTO batch_ok \(id\) VALUES \(3\)[\s\S]*INSERT INTO batch_missing/);
  // A 200 body with one entry per statement but no success:true is not confirmation, and it is not sent again.
  const blank=fakeD1({[TARGET]:{file:freshFile('blank'),name:'iptv'}});
  const blankEndpoint=await blank.start();
  const blankAdapter=createD1Adapter({target:readTarget(envFor(blankEndpoint)),databaseId:TARGET,sleep:noSleep});
  blank.hooks.push(({write,phase})=>{if(phase==='after'&&write)return 'blank';});
  await assert.rejects(blankAdapter.transaction(async()=>{
   await blankAdapter.run('CREATE TABLE blank_ok (id INTEGER PRIMARY KEY)');
   await blankAdapter.run('INSERT INTO blank_ok (id) VALUES (1)');
  }),error=>error instanceof D1Error&&error.kind==='write_uncertain'&&error.details.expected===2&&error.details.reported===2);
  assert.equal(blank.calls.filter(call=>call.write).length,1);
  assert.equal(blank.calls.filter(call=>call.write)[0].batch,false);
  blank.hooks.length=0;
  blank.hooks.push(({write,phase})=>{if(phase==='after'&&write)return 'nulls';});
  await assert.rejects(blankAdapter.executeRendered(['CREATE TABLE blank_batch (id INTEGER PRIMARY KEY);','INSERT INTO blank_batch (id) VALUES (1);']),error=>error instanceof D1Error&&error.kind==='write_uncertain'&&error.details.expected===2&&error.details.reported===2);
  assert.equal(blank.calls.filter(call=>call.batch).length,1,'the unconfirmed batch was sent once');
  blank.hooks.length=0;
  blank.hooks.push(({write,phase})=>{if(phase==='after'&&write)return 'failed-item';});
  await assert.rejects(blankAdapter.executeRendered(['INSERT INTO blank_batch (id) VALUES (2);']),error=>error instanceof D1Error&&error.kind==='statement'&&/boom/.test(error.message));
  await blank.stop();
  await rollFake.stop();
 }

 // Uncertain write outcomes are never retried; transient reads are retried within a bound; a refused credential is not retried; an oversized unit is never sent.
 {
  const file=freshFile('uncertain');
  const fake=fakeD1({[TARGET]:{file,name:'iptv'}});
  const endpoint=await fake.start();
  const target=readTarget(envFor(endpoint));
  const adapter=createD1Adapter({target,databaseId:TARGET,sleep:noSleep});
  await adapter.run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  let armed=true;
  fake.hooks.push(({database,write,sql,phase})=>{if(armed&&phase==='after'&&database===TARGET&&write&&/INSERT INTO t/.test(sql)){armed=false;return 'drop';}});
  await assert.rejects(adapter.transaction(async()=>{await adapter.run('INSERT INTO t (id,v) VALUES (?,?)',[1,'a']);}),error=>error instanceof D1Error&&error.kind==='write_uncertain');
  assert.equal(count(file,'SELECT COUNT(*) AS n FROM t'),1,'the lost-response write did land');
  assert.equal(fake.calls.filter(call=>call.database===TARGET&&call.write&&/INSERT INTO t/.test(call.sql)).length,1,'the uncertain write was sent exactly once');
  fake.hooks.length=0;
  let fiveArmed=true;
  fake.hooks.push(({database,write,sql,phase,ok})=>{if(fiveArmed&&phase==='after'&&ok&&database===TARGET&&write&&/INSERT INTO t/.test(sql)){fiveArmed=false;return 500;}});
  await assert.rejects(adapter.transaction(async()=>{await adapter.run('INSERT INTO t (id,v) VALUES (?,?)',[2,'b']);}),error=>error instanceof D1Error&&error.kind==='write_uncertain'&&error.details.status===500);
  assert.equal(count(file,'SELECT COUNT(*) AS n FROM t'),2,'the 500-answered write did commit');
  assert.equal(fake.calls.filter(call=>call.database===TARGET&&call.write&&/VALUES \(2,'b'\)/.test(call.sql)).length,1,'the 500-answered write was sent exactly once');
  fake.hooks.length=0;
  const small=createD1Adapter({target:{...target,maxBatchStatements:1,maxBatchBytes:1<<20},databaseId:TARGET,sleep:noSleep});
  const callsBefore=fake.calls.length;
  await assert.rejects(small.transaction(async()=>{await small.run('INSERT INTO t (id,v) VALUES (?,?)',[3,'c']);await small.run('INSERT INTO t (id,v) VALUES (?,?)',[4,'d']);}),error=>error instanceof D1Error&&error.kind==='batch_too_large');
  assert.equal(fake.calls.length,callsBefore,'an oversized unit is never sent');
  let flaky=2;
  fake.hooks.push(({database,write,phase})=>{if(flaky>0&&phase==='before'&&database===TARGET&&!write){flaky--;return 503;}});
  const got=await adapter.all('SELECT id FROM t ORDER BY id');
  assert.equal(got.length,2,'the transient read failures are retried within a bound');
  assert.ok(adapter.stats.retries>=2,'the retries are counted, '+adapter.stats.retries);
  fake.hooks.length=0;
  const denied=createD1Adapter({target:{...target,apiToken:'wrong'},databaseId:TARGET,sleep:noSleep});
  await assert.rejects(denied.all('SELECT id FROM t'),error=>error instanceof D1Error&&error.kind==='authorization');
  await fake.stop();
 }
}finally{fs.rmSync(root,{recursive:true,force:true});}
console.log('D1 adapter: environment-only target with no scratch database, failing-statement rollback, one-{sql}-request units, short batch response as write_uncertain sent once, lost-response and HTTP 500 writes sent exactly once, oversized units never sent, bounded transient read retries, refused credential not retried passed');
