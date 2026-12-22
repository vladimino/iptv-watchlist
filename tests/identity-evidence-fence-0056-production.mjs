import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-703: the one-purpose production operator of migration 0056 (scripts/identity-evidence-fence-0056-production.mjs). Offline only: the REAL migration chain to schema 55 on a sqlite D1 stand-in, a mocked D1 REST
// fetch over a sqlite file for the production composition (strict adapter, ONE rendered atomic batch, zero retries, response loss). No production database, no network, no credential.
// The scratch D1 proof applied the whole file through the REST `query` endpoint; THIS test proves the splitter and the transport: the batch carries exactly the 14 statements of the unchanged file.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/identity-evidence-fence-0056-production.mjs';
import {FENCE_DEFINITIONS} from '../src/identity-evidence-fence.js';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';

const AT='2026-11-29T13:00:00.000Z',NOW=Date.parse(AT);
const GO='https://trello.com/c/OhJVWAvh#comment-owner-l3-go';
const SHA=Op.operatorSha256();
const COMMIT='b'.repeat(40);
const checkoutOf=()=>({commit:COMMIT,clean:true});
const FILE=fs.readFileSync(Op.MIGRATION_FILE);
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
const ready=file=>{exec(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1;\nUPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;\nUPDATE film_person_baseline SET state='verified' WHERE id=1;\nUPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;\nUPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");return file;};
const params=(over={})=>({expectedSchema:55,go:GO,operatorSha256:SHA,checkoutCommit:COMMIT,...over});
const run=(db,command,over={},ctx={})=>Op.execute(command,{binding:db,now:NOW,ctx:{track(){},checkout:checkoutOf,...ctx},params:params(over)});
const stopped=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason||error));return error;}assert.fail('expected '+reason);};
const fenceSnapshot=file=>JSON.stringify(rows(file,"SELECT type,name,sql FROM sqlite_master ORDER BY name"));
const controlSnapshot=file=>JSON.stringify([rows(file,'SELECT * FROM identity_evidence_writer'),rows(file,'SELECT * FROM identity_evidence_writer_change'),rows(file,'SELECT * FROM film_person_authority'),rows(file,'SELECT mode,cutover FROM discovery_authority')]);

// ===== 1. the pinned file and the statement split =====
{
 const statements=Op.fenceStatements();
 assert.equal(statements.length,14);
 assert.equal(Op.MIGRATION_SHA256,'2a6cb4919b14981657d238fc8728d84333b7346df2e89a3cd805e78136cc1685');
 assert.equal(Op.gitBlob(FILE),Op.MIGRATION_BLOB);
 // the trigger bodies are whole: the DELETE and the closing END stay inside their trigger, none is a statement of its own, and no statement is a bare DELETE/END
 assert.equal(statements.filter(sql=>/^(DELETE|END)\b/i.test(sql)).length,0);
 for(const name of ['discovery_decision_history_commit_fence','film_external_id_bridge_claim_commit_fence','discovery_transfer_open_commit_fence']){
  const sql=statements.find(item=>item.startsWith('CREATE TRIGGER '+name));
  assert.match(sql,/\nEND$/);assert.match(sql,/DELETE FROM identity_evidence_commit_witness/);
 }
 assert.match(statements[5],/CASE NEW\.writer WHEN 'resolver_chunk' THEN 'discovery_decision' ELSE 'discovery_owner' END/,'a CASE ... END stays inside its trigger');
 // refusals of the pin, the order and the shape
 await stopped(Promise.resolve().then(()=>Op.fenceStatements(Buffer.concat([FILE,Buffer.from('\n-- x\n')]))),'file_not_pinned');
 for(const bad of [statements.slice(0,13),[...statements,'DELETE FROM identity_evidence_commit_witness'],[statements[1],statements[0],...statements.slice(2)],[...statements.slice(0,13),statements[13].replace('version = 55','version = 54')],statements.map((sql,i)=>i===3?sql+' ; PRAGMA foreign_keys=OFF':sql)])
  assert.throws(()=>Op.checkShape(bad),e=>e.reason==='file_refused');
 assert.throws(()=>Op.splitStatements(FILE.toString('utf8')+'\nCREATE TABLE x (a INTEGER)'),e=>e.reason==='file_refused','an unterminated statement is refused');
 // the same split replayed on the real schema 55 gives exactly the pinned definitions
 const file=migrated(55);
 assert.equal(rows(file,'SELECT version FROM schema_contract')[0].version,55);
 exec(file,'BEGIN;\n'+statements.map(sql=>sql+';').join('\n')+'\nCOMMIT;');
 assert.equal(rows(file,'SELECT version FROM schema_contract')[0].version,56);
 const live=new Map(rows(file,'SELECT name,sql FROM sqlite_master').map(row=>[row.name,row.sql]));
 assert.deepEqual(Object.keys(FENCE_DEFINITIONS).filter(name=>live.get(name)!==FENCE_DEFINITIONS[name]),[]);
 assert.equal(Object.keys(FENCE_DEFINITIONS).length,11);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_fence_pin')[0].n,5);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_commit_witness')[0].n+rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_commit_guard')[0].n,0);
 // the whole file as written gives the identical objects: the split changes no definition
 const whole=migrated(56);
 assert.equal(JSON.stringify(rows(whole,"SELECT type,name,sql FROM sqlite_master WHERE name IN ("+Object.keys(FENCE_DEFINITIONS).map(n=>"'"+n+"'").join(',')+") ORDER BY name")),JSON.stringify(rows(file,"SELECT type,name,sql FROM sqlite_master WHERE name IN ("+Object.keys(FENCE_DEFINITIONS).map(n=>"'"+n+"'").join(',')+") ORDER BY name")));
}

// ===== 2. arguments =====
{
 const full=['--apply','--target','iptv','--expected-schema','55','--go',GO,'--confirm','apply-0056','--operator-sha256',SHA,'--checkout-commit',COMMIT];
 const A=(...a)=>['node','x',...a];
 const without=name=>{const out=[...full];const i=out.indexOf(name);out.splice(i,2);return out;};
 assert.deepEqual(Op.parseArgs(A()).report,{configured:false,writes:false,writeState:'none'},'no apply by default');
 assert.deepEqual(Op.parseArgs(A('--target','iptv')),{command:'status',params:{}});
 assert.throws(()=>Op.parseArgs(A('--apply')),e=>e.reason==='target_required');
 assert.throws(()=>Op.parseArgs(A('--status','--target','iptv-air703-scratch')),e=>e.reason==='target_invalid');
 assert.throws(()=>Op.parseArgs(A('--status','--target','iptv','--go',GO)),e=>e.reason==='usage');
 for(const name of ['--expected-schema','--go','--confirm','--operator-sha256','--checkout-commit'])assert.throws(()=>Op.parseArgs(A(...without(name))),e=>e.exit===2,name);
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x==='apply-0056'?'apply':x))),e=>e.reason==='confirm','the confirmation is operation-specific');
 assert.throws(()=>Op.parseArgs(A(...full,'--go',GO)),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...full,'--sql','DROP TABLE x')),e=>e.reason==='usage','no raw SQL option');
 assert.throws(()=>Op.parseArgs(A('--status',...full)),e=>e.reason==='usage','one command only');
 assert.deepEqual(Op.parseArgs(A(...full)).params,{expectedSchema:55,go:GO,operatorSha256:SHA,checkoutCommit:COMMIT});
 const r=spawnSync(process.execPath,['scripts/identity-evidence-fence-0056-production.mjs'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(r.status,0);assert.deepEqual(JSON.parse(r.stdout),{configured:false,writes:false,writeState:'none'});
}

// ===== 3. the operator on the stand-in: status, success, refusals before any write =====
{
 const file=ready(migrated(55));
 const db=d1Standin(file);
 const status=await run(db,'status');
 assert.equal(status.writes,false);assert.equal(status.schema,55);assert.deepEqual(status.fencePresent,[]);assert.deepEqual(status.missingPredecessor,[]);assert.equal(status.migration.statements,14);assert.equal(status.migration.sha256,Op.MIGRATION_SHA256);
 assert.equal(db.calls.batches,0,'status writes nothing');
 const before=fenceSnapshot(file),control=controlSnapshot(file);
 const noWrite=async(promiseOrResult,reason)=>{
  if(reason)await stopped(promiseOrResult,reason);else{const out=await promiseOrResult;assert.equal(out.outcome,'refused');assert.equal(out.writeState,'none');return out;}
  assert.equal(db.calls.batches,0);assert.equal(fenceSnapshot(file),before);
 };
 await noWrite(run(db,'apply',{operatorSha256:'0'.repeat(64)}),'operator_digest_mismatch');
 await noWrite(run(db,'apply',{checkoutCommit:'c'.repeat(40)}),'checkout_mismatch');
 await noWrite(run(db,'apply',{},{checkout:()=>({commit:COMMIT,clean:false})}),'checkout_mismatch');
 assert.deepEqual((await noWrite(run(db,'apply',{expectedSchema:56}))).problems,['schema_pin_mismatch']);
 assert.equal(db.calls.batches,0);
 const applied=await run(db,'apply');
 assert.equal(applied.outcome,'applied');assert.equal(applied.verified,true);assert.equal(applied.schema,56);assert.equal(applied.pinRows,5);assert.equal(applied.guardRows,0);assert.equal(applied.fence.ready,true);assert.equal(applied.fence.witnessRows,0);
 assert.equal(db.calls.batches,1);assert.equal(db.calls.statements,14,'one batch of exactly 14 statements');
 assert.equal(controlSnapshot(file),control,'no control, authority or writer row changed');
 assert.deepEqual(rows(file,"SELECT COUNT(*) AS n FROM identity_evidence_writer WHERE state<>'off'"),[{n:0}]);
 // a second apply is refused before any write
 const again=await run(db,'apply');
 assert.equal(again.outcome,'refused');assert.ok(again.problems.includes('fence_object_present'));assert.ok(again.problems.includes('predecessor_mismatch'));
 assert.equal(db.calls.batches,1);
}
{
 // wrong predecessor, a missing predecessor object, any one of the 11 objects present, an active scoped writer: all refused with nothing written
 const cases=[];
 cases.push(['schema 54',ready(migrated(54)),file=>{},['schema_pin_mismatch','predecessor_mismatch']]);
 const old=ready(migrated(55));cases.push(['missing predecessor object',old,file=>exec(file,'DROP INDEX ratings_view_fact_key'),['predecessor_object_missing']]);
 for(const name of Object.keys(FENCE_DEFINITIONS)){
  const type=/_commit_guard$|_commit_witness$|_fence_pin$/.test(name)?'table':'trigger';
  cases.push(['present '+name,ready(migrated(55)),file=>exec(file,type==='table'?'CREATE TABLE '+name+' (x INTEGER)':'CREATE TRIGGER '+name+' BEFORE INSERT ON schema_contract BEGIN SELECT 1; END'),['fence_object_present']]);
 }
 cases.push(['active writer',ready(migrated(55)),file=>exec(file,"INSERT INTO identity_evidence_writer_change (writer,kind,from_state,to_state,generation,reason,deployed_version,evidence_link,recorded_at) VALUES ('discovery_decision','activate','off','pending',1,'t','v','https://example.invalid/x','2026-11-29T10:00:00.000Z')"),['writer_active']]);
 for(const [label,file,setup,expected] of cases){
  setup(file);
  const db=d1Standin(file);
  const before=fenceSnapshot(file);
  const out=await run(db,'apply');
  assert.equal(out.outcome,'refused',label);assert.equal(out.writeState,'none',label);
  for(const problem of expected)assert.ok(out.problems.includes(problem),label+': '+problem+' in '+out.problems);
  assert.equal(db.calls.batches,0,label);assert.equal(fenceSnapshot(file),before,label);
 }
}

// ===== 4. the production composition: mocked D1 REST over sqlite =====
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',NODE_USE_ENV_PROXY:''};
function rest(file,{loseReply=false,loseBeforeCommit=false,failBatch=false,batchReply=null,describe={uuid:PRODUCTION_DATABASE_ID,name:'iptv'},readsWrite=false,tamper=null}={}){
 const state={batched:false};
 const calls=[];
 const lite=(input,json)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
 const answer=(body,code=200)=>({ok:code>=200&&code<300,status:code,json:async()=>body});
 const fetchImpl=async(url,init)=>{
  calls.push({url:String(url),method:init.method,body:init.body});
  if(String(url).endsWith('/time_travel/bookmark'))return answer({success:true,result:{bookmark:'bookmark-'+calls.length}});
  if(init.method==='GET')return answer({success:true,result:describe});
  const body=JSON.parse(init.body);
  if(body.batch){
   if(loseBeforeCommit)throw new TypeError('network down before commit');
   if(failBatch)return answer({success:false,errors:[{message:'SQLITE_ERROR: statement failed'}]},400);
   if(batchReply&&batchReply.beforeCommit)return batchReply.beforeCommit(answer);
   const result=lite('BEGIN;\n'+body.batch.map(item=>item.sql).join('\n')+'\nCOMMIT;');
   if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
   state.batched=true;
   if(loseReply)throw new TypeError('network down');
   if(batchReply&&batchReply.afterCommit)return batchReply.afterCommit(answer);
   return answer({success:true,result:body.batch.map(()=>({success:true,results:[],meta:{rows_written:1}}))});
  }
  const result=lite(String(body.sql),true);
  if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
  const out=String(result.stdout).trim();
  let list=out?JSON.parse(out):[];
  if(tamper)list=tamper(String(body.sql),list,state)||list;
  return answer({success:true,result:[{success:true,results:list,meta:{rows_written:readsWrite?1:0}}]});
 };
 return {fetchImpl,calls,state};
}
const ARGV=(...extra)=>['node','x','--apply','--target','iptv','--expected-schema','55','--go',GO,'--confirm','apply-0056','--operator-sha256',SHA,'--checkout-commit',COMMIT,...extra];
const production=(argv,file,options={},env=ENV)=>{const mock=rest(file,options);return Op.runIdentityEvidenceFence0056Production({argv,env,fetchImpl:mock.fetchImpl,now:()=>NOW,checkoutOf}).then(result=>({...result,calls:mock.calls}));};
const batches=calls=>calls.filter(c=>c.body&&JSON.parse(c.body).batch);
{
 // status: exact reads only, no write request, no bookmark, no secret in the output
 const file=ready(migrated(55));
 const out=await production(['node','x','--target','iptv'],file);
 assert.equal(out.exit,0);assert.equal(batches(out.calls).length,0);assert.ok(!out.calls.some(c=>c.url.endsWith('/time_travel/bookmark')));
 assert.ok(!JSON.stringify(out).includes('SECRET-TOKEN-VALUE'));
}
{
 // apply: ONE POST with ONE batch of exactly the 14 statements of the unchanged file; nothing else is written
 const file=ready(migrated(55));
 const control=controlSnapshot(file);
 const out=await production(ARGV(),file);
 assert.equal(out.exit,0,JSON.stringify(out.result));
 assert.equal(out.result.outcome,'applied');assert.equal(out.result.verified,true);assert.equal(out.result.writeState,'committed');
 const sent=batches(out.calls);
 assert.equal(sent.length,1,'one batch request, zero retries');
 const body=JSON.parse(sent[0].body);
 assert.deepEqual(Object.keys(body),['batch']);
 const expected=Op.fenceStatements();
 assert.equal(body.batch.length,14);
 assert.deepEqual(body.batch.map(item=>item.sql),expected.map(sql=>sql+';'),'the batch carries the 14 statements unchanged (the adapter only appends the terminating semicolon), trigger bodies and CASE ... END whole');
 assert.ok(body.batch.every(item=>!item.params||item.params.length===0));
 assert.equal(out.calls.filter(c=>c.url.endsWith('/time_travel/bookmark')).length,2,'bookmark before and after (the after bookmark is best-effort and absent from the result when unreadable)');
 assert.equal(controlSnapshot(file),control);
 const live=new Map(rows(file,'SELECT name,sql FROM sqlite_master').map(row=>[row.name,row.sql]));
 assert.deepEqual(Object.keys(FENCE_DEFINITIONS).filter(name=>live.get(name)!==FENCE_DEFINITIONS[name]),[]);
 assert.ok(!JSON.stringify(out).includes('SECRET-TOKEN-VALUE'));
 // second apply through the same composition: refused, no second batch request
 const second=await production(ARGV(),file);
 assert.equal(second.exit,3);assert.equal(second.result.writeState,'none');assert.equal(batches(second.calls).length,0);
}
{
 // refusals before any write: account, target identity, digest, checkout, a read that states a written row
 const file=ready(migrated(55));
 const none=(out)=>{assert.notEqual(out.exit,0);assert.equal(out.result.writeState,'none');assert.equal(batches(out.calls).length,0);};
 none(await production(ARGV(),file,{},{...ENV,D1_BACKFILL_ACCOUNT_ID:'0'.repeat(32)}));
 none(await production(ARGV(),file,{describe:{uuid:PRODUCTION_DATABASE_ID,name:'iptv-air703-scratch'}}));
 none(await production(ARGV(),file,{describe:{uuid:'1d1c7828-5d97-4feb-8f24-d02ceb5da86a',name:'iptv'}}));
 none(await production(ARGV().map(x=>x===SHA?'0'.repeat(64):x),file));
 none(await Op.runIdentityEvidenceFence0056Production({argv:ARGV(),env:ENV,fetchImpl:rest(file).fetchImpl,now:()=>NOW,checkoutOf:()=>({commit:COMMIT,clean:false})}).then(r=>({...r,calls:[]})));
 none(await production(ARGV(),file,{readsWrite:true}));
 assert.equal(rows(file,'SELECT version FROM schema_contract')[0].version,55);
}
{
 // EVERY dispatched failure is unknown, never "not applied", never repeated, with the read-only observation reported beside it: a synthetic 400, a malformed or non-standard HTTP error (408, an error without a
 // JSON body), a success body that does not prove the statements, a reply lost before the commit and a reply lost after it. The adapter's `statement` class is not proof of an atomic SQL rejection.
 const unknownCase=async(label,options,expectSchema)=>{
  const file=ready(migrated(55));
  const out=await production(ARGV(),file,options);
  assert.equal(out.exit,3,label);assert.equal(out.result.writeState,'unknown',label);assert.equal(out.result.retry,false,label);assert.match(out.result.next,/reconcile with --status; do not repeat/,label);
  assert.equal(batches(out.calls).length,1,label+': never retried');
  assert.equal(out.result.details.reconcile.schema,expectSchema,label);
  assert.notEqual(out.result.reason,'statement_failed',label);
  return {file,out};
 };
 await unknownCase('synthetic 400',{failBatch:true},55);
 await unknownCase('408 without a JSON error body',{batchReply:{beforeCommit:answer=>({ok:false,status:408,json:async()=>{throw new SyntaxError('not json');}})}},55);
 await unknownCase('HTTP 400 with a malformed error body',{batchReply:{beforeCommit:answer=>answer('not an envelope',400)}},55);
 await unknownCase('success:false after a ~committed~ request, initial 55 observed',{batchReply:{beforeCommit:answer=>answer({success:false,errors:[]},200)}},55);
 await unknownCase('reply lost before the commit, initial 55',{loseBeforeCommit:true},55);
 await unknownCase('incomplete success body after the commit',{batchReply:{afterCommit:answer=>answer({success:true})}},56);
 await unknownCase('success body with fewer results after the commit',{batchReply:{afterCommit:answer=>answer({success:true,result:[{success:true,results:[],meta:{rows_written:1}}]})}},56);
}
{
 // a lost reply after the batch committed: unknown, never repeated, the read-only reconcile shows the state; --status then proves it
 const file=ready(migrated(55));
 const out=await production(ARGV(),file,{loseReply:true});
 assert.equal(out.exit,3);assert.equal(out.result.writeState,'unknown');assert.equal(out.result.retry,false);assert.match(out.result.next,/reconcile with --status/);
 assert.equal(batches(out.calls).length,1,'zero retries');
 assert.equal(out.result.details.reconcile.schema,56);assert.equal(out.result.details.reconcile.fencePresent.length,11);
 const status=await production(['node','x','--target','iptv'],file);
 assert.equal(status.exit,0);assert.equal(status.result.schema,56);assert.equal(status.result.fence.ready,true);
 const after=await production(ARGV(),file);
 assert.equal(after.exit,3);assert.equal(batches(after.calls).length,0,'a reconciled apply is not repeated');
}
{
 // strict semantic observation: a well-formed REST envelope with a missing, doubled or malformed singleton is not proof; invalid pre-state is refused before the batch, an invalid post-read stops as unknown
 const marker=/FROM discovery_authority/,film=/FROM film_person_authority/,transfer=/FROM discovery_transfer/,change=/FROM identity_evidence_writer_change/,writers=/FROM identity_evidence_writer ORDER/;
 const bad=[
  ['no discovery marker row',(t,l)=>marker.test(t)?[]:null],
  ['two discovery marker rows',(t,l)=>marker.test(t)?[l[0],l[0]]:null],
  ['malformed generation',(t,l)=>marker.test(t)?[{...l[0],generation:'346057'}]:null],
  ['wrong marker id',(t,l)=>film.test(t)?[{...l[0],id:2}]:null],
  ['discovery not open',(t,l)=>marker.test(t)?[{...l[0],cutover:'held'}]:null],
  ['film person not d1',(t,l)=>film.test(t)?[{...l[0],mode:'r2'}]:null],
  ['no transfer row',(t,l)=>transfer.test(t)?[]:null],
  ['unknown transfer state',(t,l)=>transfer.test(t)?[{...l[0],state:'weird'}]:null],
  ['change aggregate empty',(t,l)=>change.test(t)?[]:null],
  ['change aggregate inconsistent',(t,l)=>change.test(t)?[{n:0,max_seq:7}]:null],
  ['writer row malformed',(t,l)=>writers.test(t)?[{writer:'nobody',state:'off',generation:1,coverage_from:null,updated_at:'x'}]:null],
 ];
 for(const [label,tamper] of bad){
  const file=ready(migrated(55));
  const out=await production(ARGV(),file,{tamper});
  assert.equal(out.exit,3,label);assert.equal(out.result.writeState,'none',label);assert.equal(batches(out.calls).length,0,label+': refused before the batch');
  assert.equal(rows(file,'SELECT version FROM schema_contract')[0].version,55,label);
 }
 // post-read: the batch committed, then the observation shows a damaged marker, a moved writer or a changed Film/Person generation: unknown, readback_mismatch, no repeat
 const post=[
  ['marker vanished after',(t,l,state)=>state.batched&&marker.test(t)?[]:null],
  ['writer row appeared',(t,l,state)=>state.batched&&writers.test(t)?[{writer:'discovery_decision',state:'pending',generation:1,coverage_from:null,updated_at:'2026-11-29T13:00:00.000Z'}]:null],
  ['film person generation moved',(t,l,state)=>state.batched&&film.test(t)?[{...l[0],generation:l[0].generation+1}]:null],
  ['discovery cutover changed',(t,l,state)=>state.batched&&marker.test(t)?[{...l[0],cutover:'held'}]:null],
  ['witness not empty',(t,l,state)=>state.batched&&/FROM identity_evidence_commit_witness/.test(t)?[{n:1}]:null],
 ];
 for(const [label,tamper] of post){
  const file=ready(migrated(55));
  const out=await production(ARGV(),file,{tamper});
  assert.equal(out.exit,3,label);assert.equal(out.result.reason,'readback_mismatch',label);assert.equal(out.result.writeState,'unknown',label);assert.equal(out.result.retry,false,label);
  assert.equal(batches(out.calls).length,1,label);
 }
 // the Discovery generation and ordinary producer activity may move: not a mismatch
 const file=ready(migrated(55));
 const ok=await production(ARGV(),file,{tamper:(t,l,state)=>state.batched&&marker.test(t)?[{...l[0],generation:l[0].generation+5}]:null});
 assert.equal(ok.exit,0,JSON.stringify(ok.result));assert.equal(ok.result.verified,true);
 assert.equal(ok.result.go,GO);assert.equal(ok.result.checkoutCommit,COMMIT,'the GO reference and checkout pin are part of the operation evidence');
}
console.log('identity-evidence-fence-0056-production: ok');
