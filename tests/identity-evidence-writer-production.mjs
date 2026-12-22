import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
const COMMIT='a'.repeat(40);
const checkoutOf=()=>({commit:COMMIT,clean:true});
const params=(over={})=>({writer:'discovery_decision',expectedGeneration:0,expectedSchema:SCHEMA,deployedVersion:'28fe7d00-ead3-456b-98a1-fb502cc1a274',go:GO,reason:'AIR-622 stage 1 test',operatorSha256:SHA,checkoutCommit:COMMIT,...over});
const run=(db,command,over={},at=NOW)=>Op.execute(command,{binding:db,now:at,ctx:{track(){},checkout:checkoutOf},params:params(over)});
const stopped=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason||error));return error;}assert.fail('expected '+reason);};
assert.ok(SCHEMA>=55,'the chain under test reaches the current schema');

// ===== 1. arguments =====
{
 const full=['--activate','--target','iptv','--writer','discovery_decision','--expected-generation','0','--expected-schema',String(SCHEMA),'--deployed-version','v1','--go',GO,'--reason','stage 1','--confirm','activate','--operator-sha256',SHA,'--checkout-commit',COMMIT];
 const without=(...names)=>{const out=[...full];for(const n of names){const i=out.indexOf(n);out.splice(i,2);}return out;};
 const swap=(a,b)=>full.map(x=>x===a?b:x);
 assert.deepEqual(Op.parseArgs(A()).report,{configured:false,writes:false,writeState:'none'});
 assert.deepEqual(Op.parseArgs(A('--target','iptv')),{command:'status',params:{}});
 assert.throws(()=>Op.parseArgs(A('--activate')),e=>e.reason==='target_required');
 assert.throws(()=>Op.parseArgs(A('--status','--target','other')),e=>e.reason==='target_invalid');
 assert.throws(()=>Op.parseArgs(A('--status','--target','iptv','--writer','discovery_decision')),e=>e.reason==='usage','status takes only the target');
 for(const name of ['--confirm','--writer','--expected-generation','--expected-schema','--deployed-version','--go','--reason','--operator-sha256','--checkout-commit'])assert.throws(()=>Op.parseArgs(A(...without(name))),e=>e.reason!==undefined&&e.exit===2,name);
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
 const out=await Op.execute('status',{binding:db,now:NOW,ctx:{checkout:checkoutOf}});
 assert.deepEqual([out.writes,out.writeState,out.schema,out.control],[false,'none',SCHEMA,'ready']);
 for(const w of Op.IN_SCOPE)assert.deepEqual([out.writers[w].control.state,out.writers[w].control.generation,out.writers[w].changes.length],['off',0,0]);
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
 const status=await Op.execute('status',{binding:db,now:NOW,ctx:{checkout:checkoutOf}});
 for(const w of Op.IN_SCOPE)assert.deepEqual([status.writers[w].control.state,status.writers[w].control.generation],['on',2]);
}
{
 // a damaged state is never a base for a transition: a change history that does not end at the control generation
 const file=migrated(),db=d1Standin(file);
 await run(db,'activate',{});
 const bad={prepare:text=>text.includes('FROM identity_evidence_writer_change')?{bind:()=>({first:async()=>null,all:async()=>({results:[]})})}:db.prepare(text),batch:b=>db.batch(b)};
 await stopped(Op.execute('activate',{binding:bad,now:NOW,ctx:{checkout:checkoutOf},params:params({expectedGeneration:1})}),'history_inconsistent');
 // control tables absent (a schema before 0042): not ready, nothing is written
 const old=migrated(41),oldBefore=rows(old,"SELECT COUNT(*) AS n FROM sqlite_master")[0].n;
 const out=await Op.execute('activate',{binding:d1Standin(old),now:NOW,ctx:{checkout:checkoutOf},params:params({expectedSchema:41})});
 assert.deepEqual([out.outcome,out.problems.includes('schema_pin_mismatch')],['refused',false],'at schema 41 the control is absent');
 assert.ok(out.problems.includes('control_not_ready'),'absent control is not ready, nothing written');
 assert.equal(rows(old,"SELECT COUNT(*) AS n FROM sqlite_master")[0].n,oldBefore);
}
{
 // ADR 0227: the operator refuses activation and drain_complete before the fence, with an altered or dropped enforcement object (the gate included, by definition and not by name), a non-empty witness table or a
 // pin mismatch; break and deactivate stay available when the protection is damaged.
 const before55=migrated(55);
 const old=await Op.execute('activate',{binding:d1Standin(before55),now:NOW,ctx:{checkout:checkoutOf},params:params({expectedSchema:55})});
 assert.ok(old.problems.includes('fence_schema_absent'),'no activation on a pre-fence schema');
 const sameName=migrated();
 rows(sameName,'DROP TRIGGER identity_evidence_writer_change_fence_gate');
 rows(sameName,"CREATE TRIGGER identity_evidence_writer_change_fence_gate BEFORE INSERT ON identity_evidence_writer_change BEGIN SELECT 1; END");
 const altered=await Op.execute('activate',{binding:d1Standin(sameName),now:NOW,ctx:{checkout:checkoutOf},params:params()});
 assert.deepEqual([altered.outcome,altered.problems.includes('fence_definition')],['refused',true],'an altered same-name gate is not accepted');
 const status=await Op.execute('status',{binding:d1Standin(sameName),now:NOW,ctx:{checkout:checkoutOf}});
 assert.deepEqual(status.fence.altered,['identity_evidence_writer_change_fence_gate']);
 const missing=migrated();
 rows(missing,'DROP TRIGGER film_external_id_bridge_claim_commit_fence');
 assert.ok((await Op.execute('activate',{binding:d1Standin(missing),now:NOW,ctx:{checkout:checkoutOf},params:params()})).problems.includes('fence_definition'));
 assert.ok((await Op.execute('status',{binding:d1Standin(missing),now:NOW,ctx:{checkout:checkoutOf}})).fence.missing.includes('film_external_id_bridge_claim_commit_fence'));
 const stale=migrated();
 rows(stale,"INSERT INTO identity_evidence_commit_witness (effect_kind,ref1,ref2,ref3,payload,writer,control_generation,mode,exempt_reason) VALUES ('claim','f','l','1','','claim_alias_bridge',1,'exempt','rootless')");
 for(const [label,statement] of [['witness table','DROP TABLE identity_evidence_commit_witness'],['guard table','DROP TABLE identity_evidence_commit_guard'],['pin table','DROP TRIGGER identity_evidence_fence_pin_no_delete;DROP TABLE identity_evidence_fence_pin']]){
  const damaged=migrated();
  rows(damaged,statement);
  const view=await Op.execute('status',{binding:d1Standin(damaged),now:NOW,ctx:{checkout:checkoutOf}});
  assert.equal(view.fence.ready,false,label+': reported not ready, status still answers');
  assert.ok(view.fence.missing.length>=1,label);
  const refusal=await Op.execute('activate',{binding:d1Standin(damaged),now:NOW,ctx:{checkout:checkoutOf},params:params()});
  assert.ok(refusal.problems.includes('fence_definition'),label+': activation refused');
 }
 {
  // a pin row whose content differs from the expected definition is not accepted (a count is not enough)
  const forged=migrated();
  rows(forged,'DROP TRIGGER identity_evidence_fence_pin_no_update');
  rows(forged,"UPDATE identity_evidence_fence_pin SET definition=definition||' ' WHERE name='discovery_transfer_open_commit_fence'");
  const view=await Op.execute('status',{binding:d1Standin(forged),now:NOW,ctx:{checkout:checkoutOf}});
  assert.deepEqual([view.fence.ready,view.fence.pinsOk],[false,false]);
  // a damaged fence never blocks a safe transition: activate on a healthy copy, damage, then deactivate.
  const safe=migrated();
  await run(d1Standin(safe),'activate',{});
  rows(safe,'DROP TABLE identity_evidence_commit_witness');
  const out=await Op.execute('deactivate',{binding:d1Standin(safe),now:NOW,ctx:{checkout:checkoutOf},params:params({expectedGeneration:1})});
  assert.equal(out.outcome,'applied');assert.equal(out.fence.ready,false);assert.equal(out.state,'off');
 }
 const dirty=await Op.execute('activate',{binding:d1Standin(stale),now:NOW,ctx:{checkout:checkoutOf},params:params()});
 assert.ok(dirty.problems.includes('fence_definition'),'a surviving witness row blocks activation');
 // the safe direction is never blocked by a damaged fence: pinProblems for deactivate/break carries no fence problem.
 for(const view of [{...status}])assert.equal(Op.pinProblems('deactivate',params(),{schema:status.schema,control:'ready',fence:status.fence,writers:status.writers}).some(item=>item.startsWith('fence_')),false);
}

// ===== 4. the strict validation of the RAW rows and the pure readback judgement =====
const C=(over={})=>({writer:'discovery_decision',state:'pending',generation:1,coverage_from:null,updated_at:AT,...over});
const H=(over={})=>({seq:1,writer:'discovery_decision',kind:'activate',from_state:'off',to_state:'pending',generation:1,reason:'r',deployed_version:'v',evidence_link:GO,drain_evidence:null,break_from:null,recorded_at:AT,...over});
const W='discovery_decision';
{
 const ok=Op.validateWriter(W,[C()],[H()]);
 assert.deepEqual([ok.control.state,ok.control.generation,ok.control.updatedAt,ok.lastSeq],['pending',1,AT,1]);
 assert.equal(Op.validateWriter(W,[],[]).control.present,false);
 const bad=(rowsC,rowsH,reason)=>assert.throws(()=>Op.validateWriter(W,rowsC,rowsH),e=>e.reason===reason,reason+' '+JSON.stringify([rowsC,rowsH]));
 bad([C(),C()],[H()],'not_singleton');                                   // a duplicate singleton
 bad([C({generation:'1'})],[H()],'history_inconsistent');                // a string generation is not coerced
 bad([C({generation:1.5})],[H()],'history_inconsistent');
 bad([C({state:'maybe'})],[H()],'history_inconsistent');
 bad([C({updated_at:'yesterday'})],[H()],'history_inconsistent');
 bad([C({coverage_from:AT})],[H()],'history_inconsistent');              // coverage on a pending control
 bad([C()],[H({generation:'1'})],'history_inconsistent');
 bad([C()],[H({generation:2})],'history_inconsistent');                  // a generation that is not its position
 bad([C()],[H({kind:'rewrite'})],'history_inconsistent');
 bad([C()],[H({from_state:'on'})],'history_inconsistent');               // a broken state chain
 bad([C()],[H({recorded_at:'x'})],'history_inconsistent');
 bad([C()],[],'history_inconsistent');                                   // a control row with no history
 bad([],[H()],'history_inconsistent');                                   // a history with no control row
 bad([C({updated_at:'2026-11-28T18:00:01.000Z'})],[H()],'history_inconsistent');  // latest and control disagree on the time
 bad([C({state:'on',coverage_from:AT})],[H()],'history_inconsistent');   // latest and control disagree on the state
 bad([C({generation:2})],[H()],'history_inconsistent');
 bad([C()],[H({writer:'discovery_owner'})],'history_inconsistent');
 bad([C()],[{...H(),seq:undefined}],'history_inconsistent');
 bad([C({generation:2,state:'on',coverage_from:AT})],[H(),H({seq:1,generation:2,kind:'drain_complete',from_state:'pending',to_state:'on'})],'history_inconsistent'); // seq not increasing
 bad([C({generation:3,state:'on',coverage_from:AT})],[H(),H({seq:2,generation:3,kind:'drain_complete',from_state:'pending',to_state:'on'})],'history_inconsistent'); // a generation that is not its position, with a consistent latest
 const on=Op.validateWriter(W,[C({generation:2,state:'on',coverage_from:'2026-11-28T18:05:00.000Z',updated_at:'2026-11-28T18:05:00.000Z'})],[H(),H({seq:2,generation:2,kind:'drain_complete',from_state:'pending',to_state:'on',drain_evidence:'e',recorded_at:'2026-11-28T18:05:00.000Z'})]);
 assert.equal(on.control.coverageFrom,'2026-11-28T18:05:00.000Z');
}
{
 const HEALTHY={schema:true,ready:true,missing:[],altered:[],witnessRows:0,pinsOk:true,gate:true,error:null};
 const mk=()=>({schema:SCHEMA,control:'ready',fence:HEALTHY,writers:Object.fromEntries(Op.IN_SCOPE.map(w=>[w,Op.validateWriter(w,[],[])]))});
 const before=mk(),after=mk();
 after.writers[W]=Op.validateWriter(W,[C()],[H({reason:'r',deployed_version:'v'})]);
 const p=params({reason:'r',deployedVersion:'v'});
 assert.deepEqual(Op.readbackProblems('activate',p,before,after,AT),[]);
 const bad=(mutate,expected,action='activate',pp=p,b=before)=>{const a=structuredClone(after);mutate(a);const got=Op.readbackProblems(action,pp,b,a,AT);assert.ok(got.includes(expected),expected+' in '+JSON.stringify(got));};
 bad(a=>{a.writers[W].changes[0].recorded_at='2026-11-28T18:00:00.001Z';a.writers[W].latest=a.writers[W].changes[0];},'change_recorded_at');   // a wrong recorded_at
 bad(a=>{a.writers[W].control.updatedAt='2026-11-28T18:00:00.001Z';},'control_mismatch');                                                          // a wrong updatedAt
 bad(a=>{a.writers[W].control.coverageFrom=AT;},'coverage_from');                                                                                   // coverage on an activate
 bad(a=>{a.writers[W].changes[0].reason='other';a.writers[W].latest=a.writers[W].changes[0];},'change_reason');
 bad(a=>{a.writers[W].changes[0].deployed_version='w';a.writers[W].latest=a.writers[W].changes[0];},'change_deployed_version');
 bad(a=>{a.writers[W].changes[0].evidence_link='https://x.invalid/aaaaaaaa';a.writers[W].latest=a.writers[W].changes[0];},'change_evidence_link');
 bad(a=>{a.writers[W].changes[0].writer='discovery_owner';a.writers[W].latest=a.writers[W].changes[0];},'change_writer');
 bad(a=>{a.writers[W].changes=[];a.writers[W].latest=null;},'history_changed');
 bad(a=>{a.writers[W].changes[0].seq=0;a.writers[W].latest=a.writers[W].changes[0];},'change_missing');
 bad(a=>{a.writers[W].control.state='on';},'control_mismatch');
 bad(a=>{a.writers.claim_alias_bridge=Op.validateWriter('claim_alias_bridge',[C({writer:'claim_alias_bridge'})],[H({writer:'claim_alias_bridge'})]);},'other_writer_changed');
 bad(a=>{a.schema=SCHEMA+1;},'schema_changed');
 bad(a=>{a.fence={...HEALTHY,ready:false,witnessRows:1};},'fence_not_ready_after');
 bad(a=>{a.fence={...HEALTHY,ready:false,altered:['identity_evidence_writer_change_fence_gate']};},'fence_not_ready_after');
 // history that already existed must be unchanged, byte for byte
 const priorBefore=structuredClone(after);
 const next=Op.validateWriter(W,[C({generation:2,state:'on',coverage_from:'2026-11-28T18:05:00.000Z',updated_at:'2026-11-28T18:05:00.000Z'})],[H({reason:'r',deployed_version:'v'}),H({seq:2,generation:2,kind:'drain_complete',from_state:'pending',to_state:'on',reason:'r',deployed_version:'v',drain_evidence:'e',recorded_at:'2026-11-28T18:05:00.000Z'})]);
 const afterOn=structuredClone(after);afterOn.writers[W]=next;
 const pd=params({reason:'r',deployedVersion:'v',expectedGeneration:1,drainEvidence:'e'});
 assert.deepEqual(Op.readbackProblems('drain-complete',pd,priorBefore,afterOn,'2026-11-28T18:05:00.000Z'),[]);
 const rewritten=structuredClone(afterOn);rewritten.writers[W].changes[0].reason='tampered';
 assert.ok(Op.readbackProblems('drain-complete',pd,priorBefore,rewritten,'2026-11-28T18:05:00.000Z').includes('history_changed'));
 const noCoverage=structuredClone(afterOn);noCoverage.writers[W].control.coverageFrom=null;
 assert.ok(Op.readbackProblems('drain-complete',pd,priorBefore,noCoverage,'2026-11-28T18:05:00.000Z').includes('coverage_from'));
}

 {
 // exactBinding: first() is a singleton read, all() is exact one-result reads (the adapter is asked with exact:true)
 const seen=[];
 const adapter={allStrict:async(sql,params,options)=>{seen.push(options);return adapter.rows;},rows:[{a:1},{a:2}]};
 const binding=Op.exactBinding({prepare:()=>({bind:()=>({})}),batch:async()=>{}},adapter);
 await assert.rejects(()=>binding.prepare('SELECT 1').bind().first(),e=>e.reason==='not_singleton');
 adapter.rows=[{a:1}];assert.deepEqual(await binding.prepare('SELECT 1').bind().first(),{a:1});
 adapter.rows=[];assert.equal(await binding.prepare('SELECT 1').bind().first(),null);
 assert.deepEqual((await binding.prepare('SELECT 1').bind().all()).results,[]);
 assert.ok(seen.length===4&&seen.every(o=>o&&o.exact===true));
}

// ===== 5. the REAL production composition: mocked D1 REST over sqlite, exact reads, zero retries, response loss =====
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',NODE_USE_ENV_PROXY:''};
// `tamper(text, rows, state)` returns other rows for a read; `envelope(text, state)` returns another raw payload; `readsWrite` makes every read state `rows_written: 1`.
function rest(file,{loseReply=false,failReadsAfterBatch=false,failFirstRead=false,describe={uuid:PRODUCTION_DATABASE_ID,name:'iptv'},status403=false,tamper=null,envelope=null,readsWrite=false}={}){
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
  const raw=envelope&&envelope(text,state);
  if(raw)return answer(raw);
  const result=lite(text,true);
  if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
  const out=String(result.stdout).trim();
  let list=out?JSON.parse(out):[];
  if(tamper)list=tamper(text,list,state)||list;
  return answer({success:true,result:[{success:true,results:list,meta:{rows_written:readsWrite?1:0}}]});
 };
 return {fetchImpl,calls,state};
}
const ARGV=(over={},...extra)=>{const p=params(over);return A('--activate','--target','iptv','--writer',p.writer,'--expected-generation',String(p.expectedGeneration),'--expected-schema',String(p.expectedSchema),'--deployed-version',p.deployedVersion,'--go',p.go,'--reason',p.reason,'--confirm','activate','--operator-sha256',p.operatorSha256,'--checkout-commit',p.checkoutCommit,...extra);};
const production=(argv,file,options={},env=ENV)=>{const mock=rest(file,options);return Op.runIdentityEvidenceWriterProduction({argv,env,fetchImpl:mock.fetchImpl,now:()=>NOW,checkoutOf}).then(result=>({...result,calls:mock.calls}));};
const batches=calls=>calls.filter(c=>c.body&&JSON.parse(c.body).batch);
const noWrite=(out,file,before)=>{assert.notEqual(out.exit,0);assert.equal(out.result.writeState,'none');assert.equal(batches(out.calls).length,0,'no write request');assert.equal(snapshot(file),before);};
{
 // status: exact reads only, no write request, no bookmark, the whole history and the checkout, no secret in the output
 const file=migrated();
 const out=await production(A('--status','--target','iptv'),file);
 assert.equal(out.exit,0);assert.equal(out.result.schema,SCHEMA);
 assert.deepEqual(out.result.checkout,{commit:COMMIT,clean:true});
 assert.ok(Array.isArray(out.result.writers.discovery_decision.changes));
 assert.equal(batches(out.calls).length,0);assert.equal(out.calls.some(c=>c.url.endsWith('/time_travel/bookmark')),false);
 assert.equal(JSON.stringify(out).includes('SECRET-TOKEN-VALUE'),false);
 assert.deepEqual(out.result.files.map(f=>f.file),[...Op.PINNED_FILES],'the digest covers the actual transport');
 for(const f of ['scripts/d1-adapter.mjs','scripts/published-epg-production.mjs','src/film-person-authority.js','src/identity-evidence-writer.js'])assert.ok(Op.PINNED_FILES.includes(f),f);
}
{
 // a successful activation: ONE atomic batch with ONE statement (the change row), bookmarks before and after, a coherent readback, and the bounds of the call
 const file=migrated();
 const out=await production(ARGV(),file);
 assert.equal(out.exit,0,JSON.stringify(out.result));
 assert.deepEqual([out.result.outcome,out.result.state,out.result.generation,out.result.verified,out.result.writeState,out.result.coverageFrom],['applied','pending',1,true,'committed',null]);
 const sent=batches(out.calls);assert.equal(sent.length,1,'one batch');
 const statements=JSON.parse(sent[0].body).batch;assert.equal(statements.length,1,'one statement');
 assert.match(statements[0].sql,/^INSERT INTO identity_evidence_writer_change /);
 assert.ok(out.result.bookmarkBefore&&out.result.bookmarkAfter);
 const {transitionAt,calledAt,readbackAt}=out.result.bounds;
 assert.equal(transitionAt,AT);assert.ok(calledAt>=transitionAt&&readbackAt>=calledAt);
 assert.equal(rows(file,'SELECT recorded_at FROM identity_evidence_writer_change')[0].recorded_at,transitionAt,'recorded_at is the fresh transition clock');
 assert.equal(JSON.stringify(out).includes('SECRET-TOKEN-VALUE'),false);
}
{
 // P1-A: exact one-statement reads. Malformed, duplicate or extra results are an error BEFORE any write request.
 const cases=[
  ['two statement results',{envelope:text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:true,results:[{version:SCHEMA}],meta:{rows_written:0}},{success:true,results:[],meta:{rows_written:0}}]}:null}],
  ['a result without success',{envelope:text=>/FROM schema_contract/.test(text)?{success:true,result:[{results:[{version:SCHEMA}],meta:{rows_written:0}}]}:null}],
  ['no result array',{envelope:text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:true}]}:null}],
  ['a read that wrote a row',{readsWrite:true}],
  ['a duplicate schema singleton',{tamper:(text,list)=>/FROM schema_contract/.test(text)?[...list,...list]:null}],
  ['a string schema version',{tamper:(text,list)=>/FROM schema_contract/.test(text)?[{version:String(SCHEMA)}]:null}],
 ];
 for(const [name,options] of cases){
  const file=migrated(),before=snapshot(file);
  const out=await production(ARGV(),file,options);
  noWrite(out,file,before);
 }
 // the control and history rows of a writer: duplicates, strings, a broken chain, a disagreeing latest change
 const seeded=()=>{const file=migrated();return file;};
 const tampers=[
  ['duplicate control row',(text,list)=>/FROM identity_evidence_writer WHERE/.test(text)&&list.length?[...list,...list]:null],
  ['string control generation',(text,list)=>/FROM identity_evidence_writer WHERE/.test(text)&&list.length?[{...list[0],generation:String(list[0].generation)}]:null],
  ['history with a skipped generation',(text,list)=>/FROM identity_evidence_writer_change/.test(text)&&list.length?list.map(r=>({...r,generation:r.generation+1})):null],
  ['history with a string seq',(text,list)=>/FROM identity_evidence_writer_change/.test(text)&&list.length?list.map(r=>({...r,seq:String(r.seq)})):null],
  ['history that disagrees with the control',(text,list)=>/FROM identity_evidence_writer_change/.test(text)&&list.length?list.map(r=>({...r,to_state:'on'})):null],
  ['history missing while the control exists',(text,list)=>/FROM identity_evidence_writer_change/.test(text)?[]:null],
 ];
 for(const [name,tamper] of tampers){
  const file=seeded();
  await production(ARGV(),file); // one real activation, so a control row and a change row exist for discovery_decision
  const before=snapshot(file);
  const out=await production(ARGV({expectedGeneration:1}),file,{tamper});
  noWrite(out,file,before);
  assert.ok(['history_inconsistent','not_singleton'].includes(out.result.reason),name+' '+out.result.reason);
 }
}
{
 // zero retries: one transient failure of a read ends the run before any write and the request is not repeated
 const file=migrated(),before=snapshot(file);
 const out=await production(ARGV(),file,{failFirstRead:true});
 noWrite(out,file,before);
 assert.equal(out.calls.filter(c=>c.body&&/FROM schema_contract/.test(c.body)).length,1,'the failed read was not retried');
}
{
 // wrong database identity, a refused credential, a wrong account, a missing credential and a different or dirty checkout stop before a write
 const file=migrated(),before=snapshot(file);
 const wrong=await production(ARGV(),file,{describe:{uuid:'00000000-0000-0000-0000-000000000000',name:'iptv'}});
 assert.deepEqual([wrong.exit,wrong.result.reason],[3,'target_identity_mismatch']);
 const denied=await production(ARGV(),file,{status403:true});
 assert.deepEqual([denied.exit,denied.result.reason],[3,'authorization']);
 const account=await production(ARGV(),file,{},{...ENV,D1_BACKFILL_ACCOUNT_ID:'0'.repeat(32)});
 assert.deepEqual([account.exit,account.result.reason],[3,'account_mismatch']);
 assert.equal((await production(ARGV(),file,{},{})).exit,2);
 for(const probe of [()=>({commit:'b'.repeat(40),clean:true}),()=>({commit:COMMIT,clean:false})]){
  const mock=rest(file);
  const out=await Op.runIdentityEvidenceWriterProduction({argv:ARGV(),env:ENV,fetchImpl:mock.fetchImpl,now:()=>NOW,checkoutOf:probe});
  assert.deepEqual([out.exit,out.result.reason,out.result.writeState],[3,'checkout_mismatch','none']);
  assert.equal(batches(mock.calls).length,0);
 }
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
 // P1-B: a readback that disagrees with the requested transition is a STOP with an unknown write state, never retried (the row IS committed in the database)
 const mismatches=[
  ['a wrong recorded_at',(text,list)=>/FROM identity_evidence_writer_change/.test(text)&&list.length?list.map(r=>({...r,recorded_at:'2026-11-28T18:00:00.500Z'})):null],
  ['a wrong reason',(text,list)=>/FROM identity_evidence_writer_change/.test(text)&&list.length?list.map(r=>({...r,reason:'another actor'})):null],
  ['a wrong deployed version',(text,list)=>/FROM identity_evidence_writer_change/.test(text)&&list.length?list.map(r=>({...r,deployed_version:'other'})):null],
  ['coverage on the control of an activate',(text,list)=>/FROM identity_evidence_writer WHERE/.test(text)&&list.length?list.map(r=>({...r,coverage_from:AT})):null],
 ];
 for(const [name,tamper] of mismatches){
  const file=migrated();
  const mock=rest(file,{tamper:(text,list,state)=>state.batched?tamper(text,list):null});
  const out=await Op.runIdentityEvidenceWriterProduction({argv:ARGV(),env:ENV,fetchImpl:mock.fetchImpl,now:()=>NOW,checkoutOf});
  assert.equal(out.exit,3,name);assert.equal(out.result.writeState,'unknown',name);assert.equal(out.result.retry,false,name);
  assert.ok(['readback_mismatch','history_inconsistent'].includes(out.result.reason),name+' '+out.result.reason);
  assert.equal(batches(mock.calls).length,1,name+': the batch was not repeated');
  assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,1,'the committed row is still there');
 }
 // the transition clock is taken immediately before the call: a clock that moves during the preflight reads is the one recorded
 const file=migrated();
 let ticks=0;const clock=()=>NOW+(ticks++)*1000;
 const mock=rest(file);
 const out=await Op.runIdentityEvidenceWriterProduction({argv:ARGV(),env:ENV,fetchImpl:mock.fetchImpl,now:clock,checkoutOf});
 assert.equal(out.exit,0,JSON.stringify(out.result));
 assert.ok(out.result.bounds.transitionAt>new Date(NOW).toISOString(),'a fresh clock, not the one of the preflight');
 assert.equal(rows(file,'SELECT recorded_at FROM identity_evidence_writer_change')[0].recorded_at,out.result.bounds.transitionAt);
}
{
 // a lost reply after the batch committed: the row IS there, the operator reports unknown, offers no retry, never repeats the batch, and the reads after it fail (blind)
 const file=migrated();
 const out=await production(ARGV(),file,{loseReply:true,failReadsAfterBatch:true});
 assert.equal(out.exit,3);assert.equal(out.result.writeState,'unknown');assert.equal(out.result.writes,null);assert.equal(out.result.retry,false);
 assert.equal(out.result.details.transitionAt,AT,'the timestamp of the attempted transition is reported');
 assert.equal(batches(out.calls).length,1,'the batch was not repeated');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,1,'the transition committed; reconciliation is a read, not a re-run');
 // reconciliation: --status returns the actual latest change with every field, so a reader can tell THIS GO's transition from another actor's
 const status=await production(A('--status','--target','iptv'),file);
 const w=status.result.writers.discovery_decision;
 assert.deepEqual([w.control.state,w.control.generation],['pending',1]);
 const mine=w.latest;
 assert.deepEqual([mine.kind,mine.reason,mine.deployed_version,mine.evidence_link,mine.recorded_at],['activate','AIR-622 stage 1 test','28fe7d00-ead3-456b-98a1-fb502cc1a274',GO,out.result.details.transitionAt],'it matches this GO');
 assert.equal(w.control.updatedAt,mine.recorded_at);
 const second=await production(ARGV(),file);
 assert.deepEqual([second.exit,second.result.outcome],[3,'refused']);
 assert.equal(batches(second.calls).length,0);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,1);
 // another actor's transition at the same generation is distinguishable by the same fields
 const other=migrated();
 await production(ARGV({reason:'another actor',deployedVersion:'other-version'}),other);
 const foreign=(await production(A('--status','--target','iptv'),other)).result.writers.discovery_decision.latest;
 assert.notDeepEqual([foreign.reason,foreign.deployed_version],[mine.reason,mine.deployed_version]);
}
{
 // a lost reply where the batch did NOT commit leaves nothing; one read is not proof of no commit, and the write is never repeated
 const file=migrated();
 const mock=rest(file);
 const fetchImpl=async(url,init)=>{if(init.body&&JSON.parse(init.body).batch)throw new TypeError('network down');return mock.fetchImpl(url,init);};
 const out=await Op.runIdentityEvidenceWriterProduction({argv:ARGV(),env:ENV,fetchImpl,now:()=>NOW,checkoutOf});
 assert.equal(out.exit,3);assert.equal(out.result.writeState,'unknown');assert.equal(out.result.retry,false);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_writer_change')[0].n,0);
}
console.log('identity-evidence-writer-production: ok');
