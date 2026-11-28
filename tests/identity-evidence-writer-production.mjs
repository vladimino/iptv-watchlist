// AIR-622 handoff: the thin production operator of the identity evidence writer control (scripts/identity-evidence-writer-production.mjs). Offline only: a sqlite D1 stand-in over the REAL migration chain
// (0001 to the current schema, including 0052 and 0055), and for the production composition a mocked D1 REST fetch over a sqlite file (the strict adapter, the rendered atomic batch, zero retries, response loss).
// No production database, no network, no credential.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/identity-evidence-writer-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';

const AT='2026-11-28T18:00:00.000Z',NOW=Date.parse(AT);
const GO='https://trello.com/c/cOVFfEYd#comment-owner-go';
const SHA=Op.operatorSha256();
const SCHEMA=Math.max(...fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).map(n=>Number(n.slice(0,4))));
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
const A=(...a)=>['node','x',...a];
const snapshot=file=>JSON.stringify([rows(file,'SELECT * FROM identity_evidence_writer ORDER BY writer'),rows(file,'SELECT * FROM identity_evidence_writer_change ORDER BY seq'),rows(file,'SELECT COUNT(*) AS n FROM film_identity_evidence')]);
const params=(over={})=>({writer:'discovery_decision',expectedGeneration:0,expectedSchema:SCHEMA,deployedVersion:'28fe7d00-ead3-456b-98a1-fb502cc1a274',go:GO,reason:'AIR-622 stage 1 test',operatorSha256:SHA,...over});
const run=(db,command,over={},at=NOW)=>Op.execute(command,{binding:db,now:at,ctx:{track(){}},params:params(over)});
const stopped=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason||error));return error;}assert.fail('expected '+reason);};
assert.ok(SCHEMA>=55,'the chain under test reaches the current schema');

// ===== 1. arguments =====
{
 const full=['--activate','--target','iptv','--writer','discovery_decision','--expected-generation','0','--expected-schema',String(SCHEMA),'--deployed-version','v1','--go',GO,'--reason','stage 1','--confirm','activate','--operator-sha256',SHA];
 const without=(...names)=>{const out=[...full];for(const n of names){const i=out.indexOf(n);out.splice(i,2);}return out;};
 const swap=(a,b)=>full.map(x=>x===a?b:x);
 assert.deepEqual(Op.parseArgs(A()).report,{configured:false,writes:false,writeState:'none'});
 assert.deepEqual(Op.parseArgs(A('--target','iptv')),{command:'status',params:{}});
 assert.throws(()=>Op.parseArgs(A('--activate')),e=>e.reason==='target_required');
 assert.throws(()=>Op.parseArgs(A('--status','--target','other')),e=>e.reason==='target_invalid');
 assert.throws(()=>Op.parseArgs(A('--status','--target','iptv','--writer','discovery_decision')),e=>e.reason==='usage','status takes only the target');
 for(const name of ['--confirm','--writer','--expected-generation','--expected-schema','--deployed-version','--go','--reason','--operator-sha256'])assert.throws(()=>Op.parseArgs(A(...without(name))),e=>e.reason!==undefined&&e.exit===2,name);
 assert.throws(()=>Op.parseArgs(A(...swap('activate','drain-complete'))),e=>e.reason==='confirm','the confirmation word is the command');
 assert.throws(()=>Op.parseArgs(A(...swap('discovery_decision','lid_tmdb_attach'))),e=>e.reason==='writer_not_in_scope');
 assert.throws(()=>Op.parseArgs(A(...swap('discovery_decision','tmdb_retirement_decision'))),e=>e.reason==='writer_not_in_scope');
 for(const bad of ['-1','1.5','01','x',''])assert.throws(()=>Op.parseArgs(A(...swap('0',bad))),e=>e.exit===2,'generation '+bad);
 assert.throws(()=>Op.parseArgs(A(...swap(GO,'http://trello.com/c/x/y/z'))),e=>e.reason==='go_reference_required');
 assert.throws(()=>Op.parseArgs(A(...swap(SHA,'abc'))),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...full,'--go',GO)),e=>e.reason==='usage','no repeated option');
 assert.throws(()=>Op.parseArgs(A(...full,'--raw-sql','x')),e=>e.reason==='usage','no unknown option, no raw SQL');
 assert.throws(()=>Op.parseArgs(A('--status','--activate',...full.slice(1))),e=>e.reason==='usage','one command only');
 assert.throws(()=>Op.parseArgs(A(...full,'--drain-evidence','x')),e=>e.reason==='usage','drain evidence only for drain-complete');
 assert.throws(()=>Op.parseArgs(A(...full,'--break-from','2026-11-28T10:00:00.000Z')),e=>e.reason==='usage','break-from only for break');
 const drain=full.map(x=>x==='--activate'?'--drain-complete':x==='activate'?'drain-complete':x);
 assert.throws(()=>Op.parseArgs(A(...drain)),e=>e.reason==='drain_evidence_required');
 assert.equal(Op.parseArgs(A(...drain,'--drain-evidence','listing at 18:00Z, none older')).params.drainEvidence,'listing at 18:00Z, none older');
 const brk=full.map(x=>x==='--activate'?'--break':x==='activate'?'break':x);
 assert.throws(()=>Op.parseArgs(A(...brk)),e=>e.reason==='break_from_required');
 assert.throws(()=>Op.parseArgs(A(...brk,'--break-from','yesterday')),e=>e.reason==='break_from_required');
 const ok=Op.parseArgs(A(...full));
 assert.deepEqual([ok.command,ok.params.expectedGeneration,ok.params.expectedSchema,ok.params.writer],['activate',0,SCHEMA,'discovery_decision']);
 const r=spawnSync(process.execPath,['scripts/identity-evidence-writer-production.mjs'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(r.status,0);assert.deepEqual(JSON.parse(r.stdout),{configured:false,writes:false,writeState:'none'},'the bare invocation configures and writes nothing');
}

// ===== 2. status is read-only and reports the real state =====
{
 const file=migrated(),db=d1Standin(file),before=snapshot(file);
 const out=await Op.execute('status',{binding:db,now:NOW});
 assert.deepEqual([out.writes,out.writeState,out.schema,out.control],[false,'none',SCHEMA,'ready']);
 for(const w of Op.IN_SCOPE)assert.deepEqual([out.writers[w].control.state,out.writers[w].control.generation,out.writers[w].changes],['off',0,0]);
 assert.equal(out.operatorSha256,SHA);assert.equal(snapshot(file),before,'no row written');
 assert.equal(db.calls.batches,0,'no batch');
}

// ===== 3. the lifecycle through the accepted changeWriter, with every pin and refusal =====
{
 const file=migrated(),db=d1Standin(file);
 // refusals write nothing
 for(const [command,over,problem] of [
  ['activate',{expectedSchema:SCHEMA-1},'schema_pin_mismatch'],['activate',{expectedGeneration:1},'generation_pin_mismatch'],['drain-complete',{expectedGeneration:0,drainEvidence:'x'},'state_not_allowed'],
  ['deactivate',{},'state_not_allowed'],['break',{breakFrom:'2026-11-28T10:00:00.000Z'},'state_not_allowed'],['activate',{writer:'lid_tmdb_attach'},'writer_not_in_scope']]){
  const before=snapshot(file),out=await run(db,command,over);
  assert.deepEqual([out.outcome,out.writes,out.writeState,out.problems.includes(problem)],['refused',false,'none',true],command+' '+problem);
  assert.equal(snapshot(file),before);
 }
 assert.equal((await stopped(run(db,'activate',{operatorSha256:'0'.repeat(64)}),'operator_digest_mismatch')).exit,3);
 // activate off -> pending
 const a=await run(db,'activate',{});
 assert.deepEqual([a.outcome,a.kind,a.from,a.state,a.generation,a.coverageFrom,a.verified],['applied','activate','off','pending',1,null,true]);
 const change=rows(file,'SELECT * FROM identity_evidence_writer_change ORDER BY seq');
 assert.equal(change.length,1);assert.deepEqual([change[0].reason,change[0].deployed_version,change[0].evidence_link],['AIR-622 stage 1 test','28fe7d00-ead3-456b-98a1-fb502cc1a274',GO]);
 assert.equal(rows(file,"SELECT state FROM identity_evidence_writer WHERE writer='claim_alias_bridge'").length,0,'another writer is untouched');
 // a repeated activate is a refusal, never a silent no-op
 const before=snapshot(file);
 const again=await run(db,'activate',{expectedGeneration:1});
 assert.deepEqual([again.outcome,again.problems],['refused',['already_pending']]);
 assert.equal(snapshot(file),before);
 // drain-complete needs the exact generation and the evidence; coverage starts at the flip
 assert.ok((await run(db,'drain-complete',{expectedGeneration:0,drainEvidence:'x'})).problems.includes('generation_pin_mismatch'));
 const on=await run(db,'drain-complete',{expectedGeneration:1,drainEvidence:'listing 18:01Z, no instance older than 2026-11-26T07:46Z'},NOW+60000);
 assert.deepEqual([on.outcome,on.state,on.generation,on.coverageFrom],['applied','on',2,new Date(NOW+60000).toISOString()]);
 assert.equal(rows(file,'SELECT drain_evidence FROM identity_evidence_writer_change WHERE generation=2')[0].drain_evidence,'listing 18:01Z, no instance older than 2026-11-26T07:46Z');
 // activate from `on` is refused; deactivate is the explicit recovery and clears coverage, history stays
 assert.ok((await run(db,'activate',{expectedGeneration:2})).problems.includes('state_not_allowed'));
 const off=await run(db,'deactivate',{expectedGeneration:2},NOW+120000);
 assert.deepEqual([off.state,off.generation,off.coverageFrom],['off',3,null]);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,3,'history stays');
 // a later activation restarts at step 1 from the recorded generation
 const re=await run(db,'activate',{expectedGeneration:3},NOW+180000);
 assert.deepEqual([re.state,re.generation],['pending',4]);
 // break from pending: break_from is the deployment time, never in the future
 await stopped(run(db,'break',{expectedGeneration:4,breakFrom:new Date(NOW+86400000).toISOString()}),'identity_evidence_writer_invalid');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,4,'a refused break wrote nothing');
 const brk=await run(db,'break',{expectedGeneration:4,breakFrom:'2026-11-28T17:30:00Z'},NOW+240000);
 assert.deepEqual([brk.state,brk.generation,brk.kind],['off',5,'break']);
 assert.equal(rows(file,'SELECT break_from FROM identity_evidence_writer_change WHERE generation=5')[0].break_from,'2026-11-28T17:30:00.000Z');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,0,'no evidence row is created by any transition');
}
{
 // the three writers are independent stages (E2b does not wait for E2a/E2c, and each has its own generation)
 const file=migrated(),db=d1Standin(file);
 for(const writer of ['claim_alias_bridge','discovery_owner','discovery_decision']){
  assert.equal((await run(db,'activate',{writer})).state,'pending');
  assert.equal((await run(db,'drain-complete',{writer,expectedGeneration:1,drainEvidence:'e'})).state,'on');
 }
 const status=await Op.execute('status',{binding:db,now:NOW});
 for(const w of Op.IN_SCOPE)assert.deepEqual([status.writers[w].control.state,status.writers[w].control.generation],['on',2]);
}
{
 // a damaged state is never a base for a transition: a change history that does not end at the control generation
 const file=migrated(),db=d1Standin(file);
 await run(db,'activate',{});
 const bad={prepare:text=>text.includes('FROM identity_evidence_writer_change')?{bind:()=>({first:async()=>null,all:async()=>({results:[]})})}:db.prepare(text),batch:b=>db.batch(b)};
 await stopped(Op.execute('activate',{binding:bad,now:NOW,params:params({expectedGeneration:1})}),'history_inconsistent');
 // control tables absent (a schema before 0042): not ready, nothing is written
 const old=migrated(41),oldBefore=rows(old,"SELECT COUNT(*) AS n FROM sqlite_master")[0].n;
 const out=await Op.execute('activate',{binding:d1Standin(old),now:NOW,params:params({expectedSchema:41})});
 assert.deepEqual([out.outcome,out.problems.includes('schema_pin_mismatch')],['refused',false],'at schema 41 the control is absent');
 assert.ok(out.problems.includes('control_not_ready'),'absent control is not ready, nothing written');
 assert.equal(rows(old,"SELECT COUNT(*) AS n FROM sqlite_master")[0].n,oldBefore);
}

// ===== 4. the pure readback judgement =====
{
 const mk=(over={})=>({schema:SCHEMA,control:'ready',writers:Object.fromEntries(Op.IN_SCOPE.map(w=>[w,{control:{writer:w,state:'off',generation:0,coverageFrom:null},changes:0,lastSeq:0}])),...over});
 const before=mk(),after=mk();
 after.writers.discovery_decision={control:{writer:'discovery_decision',state:'pending',generation:1,coverageFrom:null},changes:1,lastSeq:1};
 const row={seq:1,generation:1,kind:'activate',from_state:'off',to_state:'pending',reason:'r',deployed_version:'v',evidence_link:GO,drain_evidence:null,break_from:null,recorded_at:AT};
 const p=params({reason:'r',deployedVersion:'v'});
 assert.deepEqual(Op.readbackProblems('activate',p,before,after,[row],AT),[]);
 assert.ok(Op.readbackProblems('activate',p,before,after,[{...row,reason:'other'}],AT).includes('change_reason'));
 assert.ok(Op.readbackProblems('activate',p,before,after,[{...row,deployed_version:'w'}],AT).includes('change_deployed_version'));
 assert.ok(Op.readbackProblems('activate',p,before,after,[{...row,evidence_link:'https://x'}],AT).includes('change_evidence_link'));
 assert.ok(Op.readbackProblems('activate',p,before,after,[{...row,seq:0}],AT).includes('change_missing'));
 assert.ok(Op.readbackProblems('activate',p,before,after,[],AT).includes('change_missing'));
 assert.ok(Op.readbackProblems('activate',p,before,mk(),[row],AT).includes('control_mismatch'));
 const wrong=structuredClone(after);wrong.writers.discovery_decision.control.state='on';
 assert.ok(Op.readbackProblems('activate',p,before,wrong,[row],AT).includes('control_mismatch'));
 const other=structuredClone(after);other.writers.claim_alias_bridge.control.generation=1;
 assert.ok(Op.readbackProblems('activate',p,before,other,[row],AT).includes('other_writer_changed'));
 const moved=structuredClone(after);moved.schema=SCHEMA+1;
 assert.ok(Op.readbackProblems('activate',p,before,moved,[row],AT).includes('schema_changed'));
 // coverage: a drain-complete must show coverage_from equal to the change time
 const b2=structuredClone(after),a2=structuredClone(after);
 a2.writers.discovery_decision={control:{writer:'discovery_decision',state:'on',generation:2,coverageFrom:null},changes:2,lastSeq:2};
 const d={...row,seq:2,generation:2,kind:'drain_complete',from_state:'pending',to_state:'on',drain_evidence:'e'};
 const pd=params({reason:'r',deployedVersion:'v',expectedGeneration:1,drainEvidence:'e'});
 assert.ok(Op.readbackProblems('drain-complete',pd,b2,a2,[d],AT).includes('coverage_from'));
 a2.writers.discovery_decision.control.coverageFrom=AT;
 assert.deepEqual(Op.readbackProblems('drain-complete',pd,b2,a2,[d],AT),[]);
}

// ===== 5. the REAL production composition: mocked D1 REST over sqlite, strict reads, zero retries, response loss =====
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',NODE_USE_ENV_PROXY:''};
function rest(file,{loseReply=false,failReadsAfterBatch=false,malformed=()=>false,failFirstRead=false,describe={uuid:PRODUCTION_DATABASE_ID,name:'iptv'},status403=false}={}){
 const calls=[];
 const state={batched:false,failed:false};
 const lite=(input,json)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
 const answer=(body,code=200)=>({ok:code>=200&&code<300,status:code,json:async()=>body});
 const fetchImpl=async(url,init)=>{
  calls.push({url:String(url),method:init.method,body:init.body});
  if(status403)return answer({success:false,errors:[{message:'forbidden'}]},403);
  if(String(url).endsWith('/time_travel/bookmark'))return answer({success:true,result:{bookmark:'bookmark-'+calls.length}});
  if(init.method==='GET')return answer({success:true,result:describe});
  const body=JSON.parse(init.body);
  if(body.batch){
   const result=lite('BEGIN;\n'+body.batch.map(item=>item.sql).join('\n')+'\nCOMMIT;');
   if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
   state.batched=true;
   if(loseReply)throw new TypeError('network down');
   return answer({success:true,result:body.batch.map(()=>({success:true,results:[],meta:{rows_written:1}}))});
  }
  const text=String(body.sql);
  if(failFirstRead&&!state.failed&&/FROM schema_contract/.test(text)){state.failed=true;return answer({success:false,errors:[{message:'unavailable'}]},503);}
  if(failReadsAfterBatch&&state.batched)return answer({success:false,errors:[{message:'unavailable'}]},500);
  if(malformed(text))return answer({success:true,result:[{success:true}]});
  const result=lite(text,true);
  if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
  const out=String(result.stdout).trim();
  return answer({success:true,result:[{success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}}]});
 };
 return {fetchImpl,calls};
}
const ARGV=(over={},...extra)=>{const p=params(over);return A('--activate','--target','iptv','--writer',p.writer,'--expected-generation',String(p.expectedGeneration),'--expected-schema',String(p.expectedSchema),'--deployed-version',p.deployedVersion,'--go',p.go,'--reason',p.reason,'--confirm','activate','--operator-sha256',p.operatorSha256,...extra);};
const production=(argv,file,options={},env=ENV)=>{const mock=rest(file,options);return Op.runIdentityEvidenceWriterProduction({argv,env,fetchImpl:mock.fetchImpl,now:()=>NOW}).then(result=>({...result,calls:mock.calls}));};
const batches=calls=>calls.filter(c=>c.body&&JSON.parse(c.body).batch);
{
 // status: strict reads only, no write request, no bookmark, no secret in the output
 const file=migrated();
 const out=await production(A('--status','--target','iptv'),file);
 assert.equal(out.exit,0);assert.equal(out.result.schema,SCHEMA);
 assert.equal(batches(out.calls).length,0);assert.equal(out.calls.some(c=>c.url.endsWith('/time_travel/bookmark')),false);
 assert.equal(JSON.stringify(out).includes('SECRET-TOKEN-VALUE'),false);
}
{
 // a successful activation: exactly ONE atomic batch with ONE statement (the change row), a bookmark before and after, an independent readback
 const file=migrated();
 const out=await production(ARGV(),file);
 assert.equal(out.exit,0,JSON.stringify(out.result));
 assert.deepEqual([out.result.outcome,out.result.state,out.result.generation,out.result.verified,out.result.writeState],['applied','pending',1,true,'committed']);
 const sent=batches(out.calls);assert.equal(sent.length,1,'one batch');
 const statements=JSON.parse(sent[0].body).batch;assert.equal(statements.length,1,'one statement');
 assert.match(statements[0].sql,/^INSERT INTO identity_evidence_writer_change /);
 assert.equal(statements.some(s=>/identity_evidence_writer\s+\(/.test(s.sql)&&!/_change/.test(s.sql)),false,'the control table is never written directly');
 assert.ok(out.result.bookmarkBefore&&out.result.bookmarkAfter);
 assert.equal(rows(file,'SELECT state,generation FROM identity_evidence_writer WHERE writer=\'discovery_decision\'')[0].state,'pending');
 assert.equal(JSON.stringify(out).includes('SECRET-TOKEN-VALUE'),false);
}
{
 // a malformed (no result array) answer to a state read is an error before any write
 const file=migrated(),before=snapshot(file);
 const out=await production(ARGV(),file,{malformed:text=>/FROM identity_evidence_writer\b/.test(text)&&!/_change/.test(text)});
 assert.notEqual(out.exit,0);assert.equal(out.result.writeState,'none');
 assert.equal(batches(out.calls).length,0);assert.equal(snapshot(file),before);
}
{
 // zero retries: one transient failure of a read ends the run before any write and the request is not repeated
 const file=migrated(),before=snapshot(file);
 const out=await production(ARGV(),file,{failFirstRead:true});
 assert.notEqual(out.exit,0);assert.equal(out.result.writeState,'none');
 assert.equal(out.calls.filter(c=>c.body&&/FROM schema_contract/.test(c.body)).length,1,'the failed read was not retried');
 assert.equal(batches(out.calls).length,0);assert.equal(snapshot(file),before);
}
{
 // wrong database identity, a refused credential, a wrong account and a missing credential stop before a write
 const file=migrated(),before=snapshot(file);
 const wrong=await production(ARGV(),file,{describe:{uuid:'00000000-0000-0000-0000-000000000000',name:'iptv'}});
 assert.deepEqual([wrong.exit,wrong.result.reason],[3,'target_identity_mismatch']);
 const denied=await production(ARGV(),file,{status403:true});
 assert.deepEqual([denied.exit,denied.result.reason],[3,'authorization']);
 const account=await production(ARGV(),file,{},{...ENV,D1_BACKFILL_ACCOUNT_ID:'0'.repeat(32)});
 assert.deepEqual([account.exit,account.result.reason],[3,'account_mismatch']);
 const none=await production(ARGV(),file,{},{});
 assert.equal(none.exit,2);
 assert.equal(snapshot(file),before);
}
{
 // a pin refusal over the real composition: exit 3, nothing written, no retry offered
 const file=migrated(),before=snapshot(file);
 const out=await production(ARGV({expectedSchema:SCHEMA-1}),file);
 assert.deepEqual([out.exit,out.result.outcome,out.result.reason,out.result.retry,out.result.writes],[3,'refused','schema_pin_mismatch',false,false]);
 assert.equal(batches(out.calls).length,0);assert.equal(snapshot(file),before);
}
{
 // a lost reply after the batch committed: the row IS there, the operator reports unknown, offers no retry, never repeats the batch, and reads fail afterwards (blind)
 const file=migrated();
 const out=await production(ARGV(),file,{loseReply:true,failReadsAfterBatch:true});
 assert.equal(out.exit,3);assert.equal(out.result.writeState,'unknown');assert.equal(out.result.writes,null);assert.equal(out.result.retry,false);
 assert.equal(batches(out.calls).length,1,'the batch was not repeated');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,1,'the transition committed; reconciliation is a read, not a re-run');
 // the reconciliation: --status shows the real state, and a second activate with the old pin is refused (the generation moved)
 const status=await production(A('--status','--target','iptv'),file);
 assert.deepEqual([status.result.writers.discovery_decision.control.state,status.result.writers.discovery_decision.control.generation],['pending',1]);
 const second=await production(ARGV(),file);
 assert.deepEqual([second.exit,second.result.outcome],[3,'refused']);
 assert.equal(batches(second.calls).length,0);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,1);
}
{
 // a lost reply where the batch did NOT commit leaves nothing and is still never repeated
 const file=migrated();
 const mock=rest(file);
 const fetchImpl=async(url,init)=>{if(init.body&&JSON.parse(init.body).batch)throw new TypeError('network down');return mock.fetchImpl(url,init);};
 const out=await Op.runIdentityEvidenceWriterProduction({argv:ARGV(),env:ENV,fetchImpl,now:()=>NOW});
 assert.equal(out.exit,3);assert.equal(out.result.writeState,'unknown');assert.equal(out.result.retry,false);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,0);
}
console.log('identity-evidence-writer-production: ok');
