// The shared helpers of the owner-run production operators (scripts/production-operator-support.mjs; coverage carried over from the retired AIR-652/AIR-653 tools by AIR-1039): private output paths,
// the read-only transport guard, controlled error texts, the metered transport, the write-state latch and the strict production REST binding. Offline only: stub transports, a scratch sqlite
// database from the real migration chain; no network, no credential value.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,OperatorStop} from '../scripts/published-epg-production.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {privatePath,writePrivate,readOnlyTransport,describeError,controlled,UsageError,ControlledError,meteredFetch,trackWrites,writeStateOf,openProductionBinding} from '../scripts/production-operator-support.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-operator-support-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});

// ---- 1. private path arguments -------------------------------------------------------------------------------------------------------------------------
assert.throws(()=>privatePath('docs/evidence/x.json'),/outside the repository/,'a relative path inside the repository is refused');
assert.throws(()=>privatePath(path.resolve('scripts/x.json')),/outside the repository/);
assert.equal(privatePath(path.join(root,'x.json')),path.join(fs.realpathSync(root),'x.json'));
assert.throws(()=>privatePath(path.join(root,'missing-dir','x.json')),/parent directory/,'the parent must exist');
assert.ok(new UsageError('x') instanceof Error);

// ---- 2. the transport guard --------------------------------------------------------------------------------------------------------------------------
const answered=[];
const echo=async(url,init)=>{answered.push({url,init});return new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_read:3,rows_written:0,changed_db:false}}]}),{status:200});};
const stats={requests:0,rowsRead:0,rowsWritten:0};
const guarded=readOnlyTransport(echo,stats);
const post=sql=>guarded('https://example.invalid/accounts/a/d1/database/d/query',{method:'POST',body:JSON.stringify({sql})});
for(const good of ['SELECT 1;','  select film_id FROM film WHERE id IN (SELECT value FROM json_each(\'["x"]\')) LIMIT 5;',"WITH g AS (SELECT 1 AS a) SELECT a FROM g;","SELECT 'update me; insert into x' AS t;"])await post(good);
assert.equal(answered.length,4,'four reads went out');
assert.equal(stats.rowsRead,12);assert.equal(stats.rowsWritten,0);
const before=answered.length;
for(const bad of ['INSERT INTO film (id) VALUES (1);','UPDATE film SET id=1;','DELETE FROM film;','DROP TABLE film;','PRAGMA writable_schema=1;','SELECT 1; DELETE FROM film;','CREATE INDEX i ON film (id);','REPLACE INTO film (id) VALUES (1);','','BEGIN;'])await assert.rejects(()=>post(bad),/write_or_unknown_statement_refused/,bad);
await assert.rejects(()=>guarded('https://example.invalid/x',{method:'POST',body:JSON.stringify({batch:[{sql:'SELECT 1'}]})}),/write_or_unknown_statement_refused/,'a batch body is refused');
await assert.rejects(()=>guarded('https://example.invalid/x',{method:'DELETE'}),/write_or_unknown_statement_refused/);
await assert.rejects(()=>guarded('https://example.invalid/x',{method:'POST',body:'not json'}),/write_or_unknown_statement_refused/);
assert.equal(answered.length,before,'a refused statement never reaches the network');
const writer=readOnlyTransport(async()=>new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_written:2,changed_db:true}}]}),{status:200}),{requests:0,rowsRead:0,rowsWritten:0});
await assert.rejects(()=>writer('https://example.invalid/x',{method:'POST',body:JSON.stringify({sql:'SELECT 1'})}),/unexpected_write_reported/,'an answer that reports a write stops the run');

// ---- 2b. the private output on real filesystem paths ------------------------------------------------------------------------------------------------
{
 const dir=path.join(root,'fs');fs.mkdirSync(dir);
 // An existing file (even a permissive one) is refused, never truncated or reused.
 const existing=path.join(dir,'old.json');fs.writeFileSync(existing,'OLD',{mode:0o644});
 assert.throws(()=>privatePath(existing),/must not exist yet/);
 assert.throws(()=>writePrivate(existing,'NEW'),error=>error instanceof ControlledError&&error.code==='private_output_unavailable','exclusive creation refuses an existing file');
 assert.equal(fs.readFileSync(existing,'utf8'),'OLD','the existing file is untouched');assert.equal(fs.statSync(existing).mode&0o777,0o644,'its permissions are not changed');
 // A destination that is a symlink (to anything) is refused, and is never followed.
 const target=path.join(dir,'target.txt');fs.writeFileSync(target,'TARGET');
 const link=path.join(dir,'link.json');fs.symlinkSync(target,link);
 assert.throws(()=>privatePath(link),/must not exist yet/);
 assert.throws(()=>writePrivate(link,'LEAK'),error=>error instanceof ControlledError,'no-follow creation refuses a link');
 assert.equal(fs.readFileSync(target,'utf8'),'TARGET','nothing was written through the link');
 const dangling=path.join(dir,'dangling.json');fs.symlinkSync(path.join(dir,'nowhere'),dangling);
 assert.throws(()=>privatePath(dangling),/must not exist yet/,'a dangling link counts as existing');
 assert.throws(()=>writePrivate(dangling,'LEAK'),error=>error instanceof ControlledError);assert.ok(!fs.existsSync(path.join(dir,'nowhere')),'a dangling link is not created through');
 // A directory symlink that points INTO the repository is the repository.
 const alias=path.join(dir,'repo-alias');fs.symlinkSync(path.resolve('docs'),alias);
 assert.throws(()=>privatePath(path.join(alias,'leak.json')),/outside the repository/,'a symlinked parent that resolves into the repository is refused');
 // A fresh path is created exclusively with mode 600, regardless of the umask.
 const previous=process.umask(0);
 try{const fresh=path.join(dir,'fresh.json');assert.equal(privatePath(fresh),fresh);writePrivate(fresh,'{"ok":true}');assert.equal(fs.statSync(fresh).mode&0o777,0o600);assert.equal(fs.readFileSync(fresh,'utf8'),'{"ok":true}');}
 finally{process.umask(previous);}
}

// ---- 2c. errors never leave the process ---------------------------------------------------------------------------------------------------------
{
 const secret='AAA1 tmdb-77 Bearer sk-secret SELECT * FROM film';
 assert.equal(describeError(new Error(secret)),'unexpected_error');
 assert.equal(describeError(new TypeError(secret)),'unexpected_error');
 assert.equal(describeError(new D1Error('request',secret)),'d1_request');
 assert.equal(describeError(new D1Error(secret,secret)),'d1_unclassified','an unexpected kind is not echoed');
 assert.equal(describeError(new OperatorStop('configuration')),'operator_configuration');
 assert.equal(describeError(new ControlledError('target_identity_mismatch')),'target_identity_mismatch');
 assert.equal(describeError(new UsageError('usage: --out is required')),'usage: --out is required');
 assert.equal(controlled(secret),'unclassified');assert.equal(controlled('row_cap:claims'),'row_cap:claims');
}

// ---- 3. the metered transport and the write-state latch ---------------------------------------------------------------------------------------------------
{
 const stats={requests:0,rowsRead:0,rowsWritten:0};
 const fake=meteredFetch(async()=>new Response(JSON.stringify({result:[{meta:{rows_read:7,rows_written:2}},{meta:{rows_read:3}}]}),{status:200}),stats);
 await fake('https://x.invalid/q',{method:'POST',body:'{}'});await fake('https://x.invalid/q',{method:'POST',body:'{}'});
 assert.deepEqual(stats,{requests:2,rowsRead:20,rowsWritten:4});
 const limited=meteredFetch(async()=>new Response('nope',{status:429}),stats);
 await limited('https://x.invalid/q',{});
 assert.deepEqual([stats.halted,stats.rateLimited,stats.requests],[true,1,3],'an HTTP 429 latches');
 assert.equal(writeStateOf({writeState:'committed'}),'committed');assert.equal(writeStateOf({writeState:'committed',everUncertain:true}),'unknown');assert.equal(writeStateOf(null),'none');
 const ctx={writeState:'none'};
 const tracked=await trackWrites({run:async()=>{throw new Error('lost');},executeRendered:async()=>({}),describe:async()=>({})},ctx);
 await assert.rejects(tracked.run('UPDATE x SET y=1',[]));
 assert.equal(writeStateOf(ctx),'unknown','a failed write attempt latches unknown');
}

// ---- 4. the production binding over a stub REST transport: identity first, strict reads ----------------------------------------------------------------
{
 const file=path.join(root,'world.sqlite');
 fs.copyFileSync(migrated(),file);
 const env={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'dummy-not-a-credential'};
 const wire=[];
 const stub=(identity,{malformed=false}={})=>async(url,init={})=>{
  wire.push(init.method||'GET');
  if((init.method||'GET')==='GET')return new Response(JSON.stringify({success:true,result:identity}),{status:200});
  if(malformed)return new Response(JSON.stringify({success:true,result:[{success:true}]}),{status:200});
  const r=sqliteSync(['-json','-bail',file],{input:JSON.parse(init.body).sql,encoding:'utf8',maxBuffer:1<<28});
  assert.equal(r.status,0,String(r.stderr));
  const out=String(r.stdout).trim();
  return new Response(JSON.stringify({success:true,result:[{success:true,results:out?JSON.parse(out):[],meta:{rows_read:1,rows_written:0}}]}),{status:200});
 };
 const identity={uuid:PRODUCTION_DATABASE_ID,name:PRODUCTION_DATABASE_NAME};
 const {binding,ctx}=await openProductionBinding(env,stub(identity));
 assert.equal(wire[0],'GET','the target identity is read first');
 assert.deepEqual(await binding.prepare('SELECT id FROM film LIMIT 1').bind().all().then(r=>r.results),[]);
 assert.equal(ctx.transport.requests,wire.length);assert.equal(writeStateOf(ctx),'none');
 const bad=await openProductionBinding(env,stub(identity,{malformed:true}));
 await assert.rejects(()=>bad.binding.prepare('SELECT id FROM film LIMIT 1').bind().all(),'a malformed answer is an error, never an empty table');
 wire.length=0;
 await assert.rejects(()=>openProductionBinding(env,stub({uuid:'00000000-0000-0000-0000-000000000000',name:'other'})),error=>error instanceof OperatorStop&&error.reason==='target_identity_mismatch');
 assert.deepEqual(wire,['GET'],'only the identity read went out');
}

console.log('production operator support: ok');
