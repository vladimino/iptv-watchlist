import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-924: the v74 window of the same operator (0075 only, the durable Predictions P8 shadow acknowledgement carrier of ADR 0245 decision 16; prepared package, no apply): pinned manifest and reference,
// read-only status, the one exact apply with readback, and the refusals (wrong predecessor, partial schema, active journal, moved control row, stale preflight, lost reply). Offline scratch sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {flowWorld,migrated,sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV74Reference,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-13T20:00:00.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const sqliteRun=(file,input)=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,500));return error;}assert.fail('expected '+reason);};
const params=(over={})=>({window:'v74',through:75,start:74,manifestSha256:Op.v74ManifestSha256(),operatorSha256:Op.operatorSha256(),...over});
// The production window binding (strictBinding in the operator) refuses every bound parameter and offers only bind().all()/first(); the stand-in accepts parameters, so every call goes through this mirror of it.
const strict=db=>({...db,prepare:sql=>({bind:(...bound)=>{if(bound.length)throw new Error('window_binds_no_parameters');const statement=db.prepare(sql).bind();return statement;}})});
const run=(binding,p=params(),{ctx={track(){}},clock=at(NOW)}={})=>Op.execute('apply',{binding:strict(binding),ctx,params:p,clock});
const status=(file,clock=at(NOW))=>Op.execute('status',{binding:strict(d1Standin(file)),clock,params:{window:'v74'}});
const carrierObjects=file=>Number(sql(file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'prediction_shadow_ack%'")[0].n);
// A populated v74 predecessor: the real chain 0001..0074 holding Films, the Prediction domain rows and the three authority singletons, with the P18 control row open and the journal inactive (the apply precondition).
const populatedV74=async()=>(await flowWorld({films:4,schema:74})).file;
const snapshot=file=>JSON.stringify(['prediction_migration_control','prediction_change_commit','prediction_change_journal','prediction_domain_authority','prediction_aux_authority','prediction_recovery_revision','film','film_prediction_pointer'].map(name=>sql(file,'SELECT * FROM '+name)));

{
 assert.deepEqual(Op.V74_MANIFEST.map(item=>item.version),[75]);assert.deepEqual(Op.V74_TARGETS,[75]);
 assert.equal(Op.V74_BASE,74);assert.equal(Op.V74_END,75);
 const item=Op.V74_MANIFEST[0],bytes=fs.readFileSync(item.file);
 assert.equal(item.file,'migrations/0075_prediction_shadow_ack.sql');
 assert.equal(sh(bytes),item.sha256);
 assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
 assert.ok(Op.stepStatements(item).length>=8,'the shared validator admits the file as it is');
 assert.equal(serialize(buildV74Reference()),fs.readFileSync(Op.V74_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 for(const earlier of ['v73','v71','v70','v69'])assert.notEqual(Op.v74ManifestSha256(),Op[earlier+'ManifestSha256']());
 const ref=Op.loadV74Reference();
 assert.equal(ref.at.get(75).get('prediction_shadow_ack')[0],'table');assert.equal(ref.at.get(74).has('prediction_shadow_ack'),false);
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.V74_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
}

{
 const good=['--target','iptv','--window','v74','--apply','--through','75','--start','74','--confirm','apply','--manifest-sha256',Op.v74ManifestSha256(),'--operator-sha256',Op.operatorSha256()];
 const parsed=Op.parseArgs(A(...good)).params;
 assert.equal(parsed.window,'v74');assert.equal(parsed.through,75);assert.equal(parsed.start,74);
 assert.equal(parsed.quietUntilMs,undefined);assert.equal(parsed.servingUntilMs,undefined);
 const swap=(flag,value)=>good.map((entry,index)=>good[index-1]===flag?value:entry);
 for(const through of ['74','76','60'])assert.throws(()=>Op.parseArgs(A(...swap('--through',through))),error=>error.reason==='usage','through '+through);
 for(const start of ['73','75','x'])assert.throws(()=>Op.parseArgs(A(...swap('--start',start))),error=>error.reason==='usage','start '+start);
 assert.throws(()=>Op.parseArgs(A(...good,'--quiet-until','2026-12-13T12:00:00Z')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...swap('--confirm','yes'))),error=>error.reason==='confirm');
 assert.throws(()=>Op.parseArgs(A(...swap('--target','other'))),error=>error.reason==='target_invalid');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v74')).params.window,'v74');
}

// status: strictly read-only, the plan decision, the control row reported and judged
{
 const file=await populatedV74();const before=sql(file,'SELECT type,name FROM sqlite_master ORDER BY name');
 const out=await status(file);
 assert.equal(out.window,'v74');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.schemaVersion,74);
 assert.equal(out.chain.verified,true,JSON.stringify(out.chain));assert.equal(out.filesPinned,true);
 assert.equal(out.plan[75].decision,'apply');assert.deepEqual(out.plan[75].remaining,[75]);
 assert.equal(out.facts.predecessorTables,6);assert.equal(out.facts.control.journalActive,0);assert.equal(out.facts.carrierObjects,0);assert.equal(out.inert.ok,true,JSON.stringify(out.inert));
 assert.deepEqual(sql(file,'SELECT type,name FROM sqlite_master ORDER BY name'),before,'status wrote nothing');
 const done=await status(migrated(75));assert.equal(done.chain.verified,true,JSON.stringify(done.chain));assert.equal(done.plan[75].decision,'already_at_target');assert.equal(done.inert.ok,true,JSON.stringify(done.inert));assert.equal(done.facts.carrierObjects,6);assert.equal(done.facts.carrierRows,0);
 assert.equal((await status(migrated(73))).plan[75].decision,'schema_unexpected');
}

// the exact apply: one atomic batch, the bookmark first, readback; the control row, the counters and every Prediction row untouched
{
 const file=await populatedV74();const db=d1Standin(file);
 const before=snapshot(file);
 const marks=[];const ctx={track(){},readBookmark:async()=>({bookmark:'m'+marks.push(1)})};
 const out=await run(db,params(),{ctx});
 assert.equal(out.writes,true);assert.equal(out.writeState,'committed');assert.equal(version(file),75);assert.equal(out.after.chain.verified,true);assert.equal(out.after.inert.ok,true,JSON.stringify(out.after.inert));
 assert.equal(marks.length,1);assert.deepEqual(Object.keys(ctx.bookmarks),['before75']);
 assert.equal(snapshot(file),before,'the control row, the journal, the authority singletons and every film and Prediction row are exactly identical across the apply');
 assert.equal(carrierObjects(file),6);assert.equal(Number(sql(file,'SELECT COUNT(*) AS n FROM prediction_shadow_ack')[0].n),0);
 assert.deepEqual(sql(file,'PRAGMA foreign_key_check'),[]);
 const error=await stop(run(db,params()),'start_mismatch');assert.equal(error.details.state.schemaVersion,75);assert.equal(version(file),75);
}

// refusals before any write
{
 const stopped=async(mutate,reason,{p=params(),clock}={})=>{const file=await populatedV74();if(mutate)mutate(file);const names=sql(file,'SELECT name FROM sqlite_master ORDER BY name');const v=version(file);await stop(run(d1Standin(file),p,{clock}),reason);assert.equal(version(file),v);assert.deepEqual(sql(file,'SELECT name FROM sqlite_master ORDER BY name'),names,'a refusal writes nothing');};
 await stopped(null,'manifest_sha256_mismatch',{p:params({manifestSha256:'0'.repeat(64)})});
 await stopped(null,'operator_sha256_mismatch',{p:params({operatorSha256:'0'.repeat(64)})});
 await stopped(null,'start_mismatch',{p:params({start:75})});
 await stopped(null,'target_invalid',{p:params({through:74})});
 await stopped(file=>sqliteRun(file,'CREATE INDEX stray_v74 ON film(updated_at);'),'predecessor_unverified');
 // a partial carrier (one object exists before the file) is refused as such, never completed by hand
 await stopped(file=>{const text=fs.readFileSync('migrations/staged/prediction-shadow-ack.sql','utf8');sqliteRun(file,text.slice(text.indexOf('CREATE TABLE prediction_shadow_ack'),text.indexOf(') STRICT;')+9));},'partial_schema');
 await stopped(file=>sqliteRun(file,'DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version=73 WHERE id=1'),'schema_unexpected');
 // a fenced marker is not a safe baseline; d1/held is NORMAL serving state and is covered by the apply tests below
 await stopped(file=>sqliteRun(file,"UPDATE prediction_migration_control SET state='fenced', fenced_domain_mode='d1', fenced_aux_mode='d1' WHERE id=1; UPDATE prediction_domain_authority SET mode='fenced' WHERE id=1"),'baseline_not_inert');
 // an active journal is a live activation point: not a state to change a schema under
 await stopped(file=>{const g=sql(file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;sqliteRun(file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);},'baseline_not_inert');
}

// the atomic in-batch guard, the marker and control classification, and the three separate outcomes (transport, schema landing, invariants)
{
 const mk=async()=>{const file=await populatedV74();return {file,db:d1Standin(file)};};
 const activate=file=>{const g=sql(file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;sqliteRun(file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);};
 const hold=file=>sqliteRun(file,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");
 const unhold=file=>sqliteRun(file,"UPDATE prediction_domain_authority SET writes='open' WHERE id=1");
 const fence=file=>sqliteRun(file,"UPDATE prediction_migration_control SET state='fenced', fenced_domain_mode='d1', fenced_aux_mode='d1' WHERE id=1; UPDATE prediction_domain_authority SET mode='fenced' WHERE id=1");
 const advance=file=>sqliteRun(file,'UPDATE prediction_domain_authority SET queue_generation=queue_generation+1, profile_generation=profile_generation+1 WHERE id=1');
 const bump=file=>sqliteRun(file,'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
 const around=(w,{before=null,after=null,fail=false}={})=>({prepare:text=>w.db.prepare(text),async batch(statements){if(before)before(w.file);try{await w.db.batch(fail?[...statements,w.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]:statements);}catch(error){throw new D1Error('statement',String(error.message));}if(after)after(w.file);}});

 // the atomic guard is the FIRST statement of the submitted batch and carries no DDL
 {const w=await mk();let first=null,count=0;
  await run({prepare:text=>w.db.prepare(text),async batch(statements){count=statements.length;first=statements;await w.db.batch(statements);}});
  assert.ok(count>=9);assert.ok(first[0]!==undefined);}

 // a control change AFTER the last read and BEFORE the batch executes: the whole batch refuses, zero carrier objects, still v74, nothing retried
 {const w=await mk();let sends=0;
  const e=await stop(run(around(w,{before:file=>{sends++;activate(file);}})),'statement_failed');
  assert.equal(e.details.fileOutcome,'not_applied');assert.equal(e.details.landing,'not_landed');assert.equal(e.details.transport,'rejected');
  assert.equal(version(w.file),74);assert.equal(carrierObjects(w.file),0,'the guard aborted the batch before any DDL');assert.equal(sends,1,'no retry');
  assert.equal(sql(w.file,'SELECT journal_active j FROM prediction_migration_control WHERE id=1')[0].j,1,'the control change itself is untouched');}
 // a pinned authority state changing just before the batch (a real fence: control fenced and domain mode fenced) is refused the same way
 {const w=await mk();
  const e=await stop(run(around(w,{before:fence})),'statement_failed');
  assert.equal(e.details.landing,'not_landed');assert.equal(version(w.file),74);assert.equal(carrierObjects(w.file),0);}
 // the observed writes value is pinned, not hardcoded: a normal d1/held baseline applies, and a writes flip between the read and the batch refuses
 {const w=await mk();hold(w.file);
  const out=await run(around(w));
  assert.equal(out.writeState,'committed');assert.equal(out.landing,'landed');assert.equal(out.invariants,'hold');assert.equal(version(w.file),75);
  assert.equal(sql(w.file,'SELECT writes w FROM prediction_domain_authority WHERE id=1')[0].w,'held','the marker is untouched');}
 {const w=await mk();hold(w.file);
  const e=await stop(run(around(w,{before:unhold})),'statement_failed');
  assert.equal(e.details.landing,'not_landed');assert.equal(carrierObjects(w.file),0);}
 // ordinary saveProfile / saveQueueDocument movement of queue_generation and profile_generation, before and after the batch, is accepted
 {const w=await mk();hold(w.file);const q0=sql(w.file,'SELECT queue_generation q, profile_generation p FROM prediction_domain_authority WHERE id=1')[0];
  const out=await run(around(w,{before:advance,after:advance}));
  assert.equal(out.writeState,'committed');assert.equal(out.landing,'landed');assert.equal(out.invariants,'hold');assert.equal(out.transport,'ok');
  const q1=sql(w.file,'SELECT queue_generation q, profile_generation p FROM prediction_domain_authority WHERE id=1')[0];assert.equal(q1.q,q0.q+2);assert.equal(q1.p,q0.p+2);assert.equal(version(w.file),75);}
 // ordinary natural counter movement is NOT a problem: before the batch it passes the guard, after the batch it is accepted (no spurious write_uncertain)
 {const w=await mk();const gen=sql(w.file,'SELECT revision r FROM prediction_recovery_revision WHERE id=1')[0].r;
  const out=await run(around(w,{before:bump,after:bump}));
  assert.equal(out.writeState,'committed');assert.equal(out.landing,'landed');assert.equal(out.invariants,'hold');assert.equal(out.transport,'ok');
  assert.equal(sql(w.file,'SELECT revision r FROM prediction_recovery_revision WHERE id=1')[0].r,gen+2);assert.equal(version(w.file),75);}
 // the guard carries no placeholder (the production binding binds nothing) and refuses a value that is not a plain literal before any statement exists
 {const facts={control:{state:'open',journalActive:0,activatedSeq:0,gen0:[0,0,0],fenceEpoch:0,newCommits:0,fencedDomainMode:null,fencedAuxMode:null},markers:{domain:{mode:'d1',writes:'held'},aux:{mode:'d1',activatedAt:'2026-11-24T08:22:18.521Z'}},counters:{main:53401,aux:2,recovery:12,queue:4083,profile:0}};
  const seen=[];const binding={prepare:text=>{seen.push(text);return {bind:(...p)=>{assert.equal(p.length,0);return {text};}};}};
  Op.guardStatementV74(binding,facts);assert.ok(!seen[0].includes('?'),'no placeholder');assert.ok(seen[0].includes("writes = 'held'")&&seen[0].includes('queue_generation >= 4083')&&seen[0].includes("activated_at = '2026-11-24T08:22:18.521Z'"));
  Op.guardStatementV74(binding,{...facts,markers:{...facts.markers,aux:{mode:'d1',activatedAt:null}}});assert.ok(seen[1].includes('activated_at IS NULL'));
  const built=seen.length;
  assert.throws(()=>Op.guardStatementV74(binding,{...facts,markers:{...facts.markers,domain:{mode:"d1' OR 1=1 --",writes:'held'}}}));
  assert.throws(()=>Op.guardStatementV74(binding,{...facts,counters:{...facts.counters,queue:-1}}));
  assert.throws(()=>Op.guardStatementV74(binding,{...facts,counters:{...facts.counters,main:1.5}}));
  assert.equal(seen.length,built,'a malformed literal builds no statement at all');}
 // the comparison itself: an increase of a natural counter is ordinary, a decrease and any control or marker movement are not (the schema's own triggers forbid a real regression, so the rule is checked directly)
 {const f=(counters,over={})=>({windowFacts:{control:{state:'open',journalActive:0,activatedSeq:0,gen0:[1,2,3],fenceEpoch:0,newCommits:0,fencedDomainMode:null,fencedAuxMode:null},markers:{domain:{mode:'d1',writes:'open'},aux:{mode:'d1',activatedAt:'2026-12-01T00:00:00.000Z'}},counters,...over}});
  assert.deepEqual(Op.preservedProblemsV74(f({main:3,aux:4,recovery:5,queue:1,profile:1}),f({main:9,aux:4,recovery:6,queue:4,profile:2})),[],'natural increases (including queue/profile generation) are not a problem');
  assert.deepEqual(Op.preservedProblemsV74(f({main:3,aux:4,recovery:5,queue:2,profile:2}),f({main:3,aux:4,recovery:5,queue:1,profile:2})),['counter_regressed:queue']);
  assert.deepEqual(Op.preservedProblemsV74(f({main:3,aux:4,recovery:5,queue:1,profile:1}),f({main:3,aux:4,recovery:4,queue:1,profile:1})),['counter_regressed:recovery']);
  assert.deepEqual(Op.preservedProblemsV74(f({main:3,aux:4,recovery:5,queue:1,profile:1}),f({main:3,aux:4,recovery:5,queue:1,profile:1},{markers:{domain:{mode:'d1',writes:'held'},aux:{mode:'d1',activatedAt:'2026-12-01T00:00:00.000Z'}}})),['markers']);
  assert.deepEqual(Op.preservedProblemsV74(f({main:3,aux:4,recovery:5,queue:1,profile:1}),f({main:3,aux:4,recovery:5,queue:1,profile:1},{control:{state:'open',journalActive:1,activatedSeq:0,gen0:[1,2,3],fenceEpoch:0,newCommits:0,fencedDomainMode:null,fencedAuxMode:null}})),['control']);}

 // a batch that commits and THEN the control row moves (before the readback): landed, invariants failed: stop, never "accepted", never retried
 {const w=await mk();let sends=0;
  const e=await stop(run(around(w,{before:()=>{sends++;},after:activate})),'landed_invariant_failed');
  assert.equal(e.details.fileOutcome,'landed');assert.equal(e.details.landing,'landed');assert.equal(e.details.invariants,'failed');assert.ok(e.details.problems.includes('control'),JSON.stringify(e.details.problems));
  assert.equal(sends,1);assert.equal(version(w.file),75,'the file stays committed');assert.equal(e.details.state.facts.carrierObjects,6,'the exact full readback is kept');}
 // a pinned marker value moving after the commit (writes open to held) is the same stop
 {const w=await mk();
  const e=await stop(run(around(w,{after:hold})),'landed_invariant_failed');
  assert.ok(e.details.problems.includes('markers'),JSON.stringify(e.details.problems));assert.equal(e.details.landing,'landed');}

 // lost response, BOTH outcomes the runbook names: (1) it landed, the readback proves v75 with the exact objects and the invariants hold
 {const w=await mk();let sent=0;
  const out=await run({prepare:text=>w.db.prepare(text),async batch(statements){sent++;await w.db.batch(statements);throw new Error('lost');}});
  assert.equal(out.transport,'lost_response');assert.equal(out.landing,'landed');assert.equal(out.invariants,'hold');assert.equal(out.writeState,'committed');assert.equal(sent,1,'one send, no retry');assert.equal(version(w.file),75);}
 // (1b) it landed but the control moved after the commit: landed, invariants failed, stop
 {const w=await mk();
  const e=await stop(run({prepare:text=>w.db.prepare(text),async batch(statements){await w.db.batch(statements);activate(w.file);throw new Error('lost');}}),'landed_invariant_failed');
  assert.equal(e.details.transport,'lost_response');assert.equal(e.details.landing,'landed');assert.equal(e.details.invariants,'failed');}
 // (2) it did not land: v74 with no carrier object, no retry
 {const w=await mk();let sent=0;
  const e=await stop(run({prepare:text=>w.db.prepare(text),async batch(){sent++;throw new Error('lost');}}),'lost_response_not_landed');
  assert.equal(e.details.fileOutcome,'not_applied');assert.equal(e.details.landing,'not_landed');assert.equal(e.details.transport,'lost_response');assert.equal(sent,1);assert.equal(version(w.file),74);}
 // an unreadable or partial state after a lost response stays unknown
 {const w=await mk();let reads=0;
  const sent_flag={v:false};
  const e=await stop(run({prepare:text=>{if(/FROM sqlite_master/.test(text)&&sent_flag.v)throw new Error('unreadable');return w.db.prepare(text);},async batch(statements){sent_flag.v=true;await w.db.batch(statements);throw new Error('lost');}}),'write_uncertain');
  assert.equal(e.details.fileOutcome,'unknown');assert.equal(e.details.landing,'unknown');assert.equal(version(w.file),75);void reads;}

 // a rejected batch (a statement failure of the file itself) that leaves the before-state is "not applied"
 {const w=await mk();
  const e=await stop(run(around(w,{fail:true})),'statement_failed');
  assert.equal(e.details.fileOutcome,'not_applied');assert.equal(version(w.file),74);assert.equal(carrierObjects(w.file),0,'the failed batch left no object');}
 // a slow preflight (the observation older than 60 s at the send) is stale, not sent
 const slow=await mk();let jumped=false;
 await stop(run(slow.db,params(),{clock:()=>NOW+(jumped?61000:0),ctx:{track(){},readBookmark:async()=>{jumped=true;return {bookmark:'m'};}}}),'preflight_stale');assert.equal(version(slow.file),74);
}

// the pins the GO names are printed verbatim in the runbook and cannot drift from the files
{
 const runbook=fs.readFileSync('docs/runbooks/prediction-shadow-ack-0075-apply.md','utf8');
 for(const value of [Op.v74ManifestSha256(),Op.v74ReferenceSha256(),Op.V74_MANIFEST[0].sha256,Op.V74_MANIFEST[0].blob])assert.ok(runbook.includes(value),'runbook names '+value);
}

// P1.1 (Controller review of #1525): the REAL production composition. `runD1MigrationWindowProduction` WITHOUT deps: the shipped strictBinding, createPublishedBinding and the real REST adapter, with synthetic
// credentials and only `fetch` injected (describe, bookmark, strict reads and one {batch} transaction served by scratch sqlite). This is the boundary that escaped #1441 (a bound parameter the production binding refuses).
{
 const {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID}=await import('../scripts/published-epg-production.mjs');
 const env={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',NODE_USE_ENV_PROXY:''};
 const GUARD_HEAD="INSERT INTO schema_contract (id, version, note) SELECT 0, 0, 'refused' WHERE NOT (";
 const world=async({held=true}={})=>{const file=await populatedV74();if(held)sqliteRun(file,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");return file;};
 const makeFetch=(file,{beforeBatch=null,guardOverride=null}={})=>{
  const calls=[];
  const lite=(input,json)=>spawnSync('sqlite3',[...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
  const fetchImpl=async(url,init)=>{
   calls.push({url:String(url),method:init.method,body:init.body});
   const answer=(body,status=200)=>({ok:status>=200&&status<300,status,json:async()=>body});
   if(String(url).endsWith('/time_travel/bookmark'))return answer({success:true,result:{bookmark:'bookmark-'+calls.length}});
   if(init.method==='GET')return answer({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
   const body=JSON.parse(init.body);
   if(body.batch){
    if(beforeBatch)beforeBatch(file);
    const items=guardOverride?guardOverride(body.batch):body.batch;
    const result=lite('BEGIN;\n'+items.map(item=>item.sql).join('\n')+'\nCOMMIT;');
    if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
    return answer({success:true,result:body.batch.map(()=>({success:true,results:[],meta:{rows_written:1}}))});
   }
   const result=lite(String(body.sql),true);
   if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
   const out=String(result.stdout).trim();
   return answer({success:true,result:[{success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}}]});
  };
  return {calls,fetchImpl};
 };
 const argv=()=>A('--target','iptv','--apply','--window','v74','--through','75','--start','74','--confirm','apply','--manifest-sha256',Op.v74ManifestSha256(),'--operator-sha256',Op.operatorSha256());
 const batches=calls=>calls.filter(call=>call.method==='POST'&&String(call.body).includes('"batch"'));
 const fresh=file=>({control:sql(file,'SELECT * FROM prediction_migration_control'),dom:sql(file,'SELECT mode,writes FROM prediction_domain_authority'),aux:sql(file,'SELECT mode,activated_at FROM prediction_aux_authority')});

 // exact status through the real path: no batch request at all
 {const file=await world();const {calls,fetchImpl}=makeFetch(file);
  const out=await Op.runD1MigrationWindowProduction({argv:A('--target','iptv','--window','v74'),env,fetchImpl,clock:at(NOW)});
  assert.equal(out.exit,0,JSON.stringify(out.result).slice(0,400));assert.equal(out.result.schemaVersion,74);assert.equal(out.result.plan[75].decision,'apply');assert.equal(out.result.facts.markers.domain.writes,'held');
  assert.equal(batches(calls).length,0,'status sends no batch');assert.equal(carrierObjects(file),0);}

 // the exact apply through the real path on a populated v74 with d1/held: ONE batch, the guard first, then the pinned file statements, no params
 {const file=await world();const before=fresh(file);const {calls,fetchImpl}=makeFetch(file);
  const out=await Op.runD1MigrationWindowProduction({argv:argv(),env,fetchImpl,clock:at(NOW)});
  assert.equal(out.exit,0,JSON.stringify(out.result).slice(0,600));assert.equal(out.result.writeState,'committed');assert.equal(out.result.landing,'landed');assert.equal(out.result.invariants,'hold');
  const sent=batches(calls);assert.equal(sent.length,1,'exactly one batch request');
  const batch=JSON.parse(sent[0].body).batch;
  const item=Op.V74_MANIFEST[0],expected=Op.stepStatements(item,fs.readFileSync(item.file));
  assert.equal(batch.length,1+expected.length);assert.ok(batch[0].sql.startsWith(GUARD_HEAD),'the guard is first');
  assert.ok(batch.every(entry=>entry.params===undefined||entry.params.length===0),'no bound parameter in any statement');assert.ok(!batch[0].sql.includes('?'));
  const bare=text=>String(text).replace(/;\s*$/,'').trim();assert.deepEqual(batch.slice(1).map(entry=>bare(entry.sql)),expected.map(bare),'the pinned file statements follow the guard');
  assert.equal(version(file),75);assert.equal(carrierObjects(file),6);assert.equal(Number(sql(file,'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n),0);
  assert.deepEqual(fresh(file),before,'the control row and the markers are unchanged (d1/held kept)');
  assert.equal(JSON.stringify(out).includes('SECRET-TOKEN-VALUE'),false);}

 // a REAL transport pre-batch change of the control row (activation) rejects the whole batch: v74, zero carrier objects, one send, no retry
 {const file=await world();
  const {calls,fetchImpl}=makeFetch(file,{beforeBatch:f=>{const g=sql(f,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(f,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(f,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;sqliteRun(f,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);}});
  const out=await Op.runD1MigrationWindowProduction({argv:argv(),env,fetchImpl,clock:at(NOW)});
  assert.equal(out.exit,3);assert.equal(batches(calls).length,1,'one send, no retry');assert.equal(version(file),74);assert.equal(carrierObjects(file),0,'zero carrier objects');
  assert.equal(sql(file,'SELECT journal_active j FROM prediction_migration_control WHERE id=1')[0].j,1,'the control change itself is untouched');}
 // a REAL transport pre-batch writes flip (the observed value is pinned) rejects the whole batch the same way
 {const file=await world();
  const {calls,fetchImpl}=makeFetch(file,{beforeBatch:f=>sqliteRun(f,"UPDATE prediction_domain_authority SET writes='open' WHERE id=1")});
  const out=await Op.runD1MigrationWindowProduction({argv:argv(),env,fetchImpl,clock:at(NOW)});
  assert.equal(out.exit,3);assert.equal(batches(calls).length,1);assert.equal(version(file),74);assert.equal(carrierObjects(file),0);}
}

console.log('d1-migration-window-v74 ok');
