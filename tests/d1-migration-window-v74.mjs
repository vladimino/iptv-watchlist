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
const run=(binding,p=params(),{ctx={track(){}},clock=at(NOW)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const status=(file,clock=at(NOW))=>Op.execute('status',{binding:d1Standin(file),clock,params:{window:'v74'}});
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
 // an active journal is a live activation point: not a state to change a schema under
 await stopped(file=>{const g=sql(file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;sqliteRun(file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);},'baseline_not_inert');
}

// failures of the one atomic batch: a proven rejection that leaves the before-state is "not applied"; anything else is unknown; nothing is retried or restored
{
 const mk=async()=>{const file=await populatedV74();return {file,db:d1Standin(file)};};
 const w=await mk();
 const atomic={prepare:text=>w.db.prepare(text),async batch(statements){try{await w.db.batch([...statements,w.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message));}}};
 const error=await stop(run(atomic),'statement_failed');
 assert.equal(error.details.fileOutcome,'not_applied');assert.equal(version(w.file),74);assert.equal(carrierObjects(w.file),0,'the failed batch left no object');
 const lost=await mk();let sent=0;
 const e2=await stop(run({prepare:text=>lost.db.prepare(text),async batch(statements){sent++;await lost.db.batch(statements);throw new Error('lost');}}),'write_uncertain');
 assert.equal(e2.details.fileOutcome,'unknown');assert.equal(sent,1,'one send, no retry');assert.equal(version(lost.file),75);
 // a batch that commits, after which the journal is activated before the readback: unknown (control problem), one dispatch, the file stays committed, nothing retried or restored
 const odd=await mk();let oddSends=0;
 const e3=await stop(run({prepare:text=>odd.db.prepare(text),async batch(statements){oddSends++;await odd.db.batch(statements);const g=sql(odd.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(odd.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(odd.file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;sqliteRun(odd.file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);}}),'write_uncertain');
 assert.equal(e3.details.fileOutcome,'unknown');assert.equal(e3.details.reason,'readback_mismatch');assert.ok(e3.details.problems.includes('control'),JSON.stringify(e3.details.problems));
 assert.equal(oddSends,1,'one dispatch, no retry');assert.equal(version(odd.file),75,'the file stays committed');
 // a slow preflight (the observation older than 60 s at the send) is stale, not sent
 const slow=await mk();let jumped=false;
 await stop(run(slow.db,params(),{clock:()=>NOW+(jumped?61000:0),ctx:{track(){},readBookmark:async()=>{jumped=true;return {bookmark:'m'};}}}),'preflight_stale');assert.equal(version(slow.file),74);
}

// the pins the GO names are printed verbatim in the runbook and cannot drift from the files
{
 const runbook=fs.readFileSync('docs/runbooks/prediction-shadow-ack-0075-apply.md','utf8');
 for(const value of [Op.v74ManifestSha256(),Op.v74ReferenceSha256(),Op.V74_MANIFEST[0].sha256,Op.V74_MANIFEST[0].blob])assert.ok(runbook.includes(value),'runbook names '+value);
}
console.log('d1-migration-window-v74 ok');
