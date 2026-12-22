import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720: the v73 window of the same operator (0074 only, the exceptional sealed-generation Event staging of ADR 0240 decision 7; prepared package, no apply): pinned manifest and reference, read-only
// status, the one exact apply with readback, and the refusals (wrong predecessor, partial schema, moved authority, stale preflight, lost reply). Offline scratch sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import {populatedV73,rowsOf} from './events-0074-fixture.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV73Reference,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-13T08:00:00.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const sqliteRun=(file,input)=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,500));return error;}assert.fail('expected '+reason);};
const params=(over={})=>({window:'v73',through:74,start:73,manifestSha256:Op.v73ManifestSha256(),operatorSha256:Op.operatorSha256(),...over});
const run=(binding,p=params(),{ctx={track(){}},clock=at(NOW)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const status=(file,clock=at(NOW))=>Op.execute('status',{binding:d1Standin(file),clock,params:{window:'v73'}});
const stageObjects=file=>Number(sql(file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'event_stage%' OR name IN ('event_ref_stage_count','event_source_stage_count','event_record_stage_seal')")[0].n);

{
 assert.deepEqual(Op.V73_MANIFEST.map(item=>item.version),[74]);assert.deepEqual(Op.V73_TARGETS,[74]);
 assert.equal(Op.V73_BASE,73);assert.equal(Op.V73_END,74);
 const item=Op.V73_MANIFEST[0],bytes=fs.readFileSync(item.file);
 assert.equal(item.file,'migrations/0074_event_generation_staging.sql');
 assert.equal(sh(bytes),item.sha256);
 assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
 assert.ok(Op.stepStatements(item).length>=10,'the shared validator admits the file as it is');
 assert.equal(serialize(buildV73Reference()),fs.readFileSync(Op.V73_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 for(const earlier of ['v71','v70','v69'])assert.notEqual(Op.v73ManifestSha256(),Op[earlier+'ManifestSha256']());
 const ref=Op.loadV73Reference();
 assert.equal(ref.at.get(74).get('event_stage')[0],'table');assert.equal(ref.at.get(73).has('event_stage'),false);
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.V73_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
 assert.equal(fs.existsSync('migrations/staged/event-generation-staging.sql'),false,'the staged carrier is retired');
}

{
 const good=['--target','iptv','--window','v73','--apply','--through','74','--start','73','--confirm','apply','--manifest-sha256',Op.v73ManifestSha256(),'--operator-sha256',Op.operatorSha256()];
 const parsed=Op.parseArgs(A(...good)).params;
 assert.equal(parsed.window,'v73');assert.equal(parsed.through,74);assert.equal(parsed.start,73);
 assert.equal(parsed.quietUntilMs,undefined);assert.equal(parsed.servingUntilMs,undefined);
 const swap=(flag,value)=>good.map((entry,index)=>good[index-1]===flag?value:entry);
 for(const through of ['73','75','60'])assert.throws(()=>Op.parseArgs(A(...swap('--through',through))),error=>error.reason==='usage','through '+through);
 for(const start of ['72','74','x'])assert.throws(()=>Op.parseArgs(A(...swap('--start',start))),error=>error.reason==='usage','start '+start);
 assert.throws(()=>Op.parseArgs(A(...good,'--quiet-until','2026-12-13T12:00:00Z')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...swap('--confirm','yes'))),error=>error.reason==='confirm');
 assert.throws(()=>Op.parseArgs(A(...swap('--target','other'))),error=>error.reason==='target_invalid');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v73')).params.window,'v73');
}

// status: strictly read-only, the plan decision, the authority marker reported and judged
{
 const file=await populatedV73();const before=sql(file,'SELECT type,name FROM sqlite_master ORDER BY name');
 const out=await status(file);
 assert.equal(out.window,'v73');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.schemaVersion,73);
 assert.equal(out.chain.verified,true,JSON.stringify(out.chain));assert.equal(out.filesPinned,true);
 assert.equal(out.plan[74].decision,'apply');assert.deepEqual(out.plan[74].remaining,[74]);
 assert.deepEqual(out.facts.authority,{mode:'r2',generation:0},'the production pre-C2 marker');assert.equal(out.facts.eventTables,5);assert.equal(out.facts.stageObjects,0);assert.equal(out.inert.ok,true);
 assert.deepEqual(sql(file,'SELECT type,name FROM sqlite_master ORDER BY name'),before,'status wrote nothing');
 const done=await status(migrated(74));assert.equal(done.chain.verified,true,JSON.stringify(done.chain));assert.equal(done.plan[74].decision,'already_at_target');assert.equal(done.inert.ok,true,JSON.stringify(done.inert));assert.equal(done.facts.stageObjects,9);assert.equal(done.facts.stageRows,0);
 assert.equal((await status(migrated(72))).plan[74].decision,'schema_unexpected');
}

// the exact apply: one atomic batch, the bookmark first, readback; the authority marker and every Event row untouched
{
 const file=await populatedV73();const db=d1Standin(file);
 const before={auth:sql(file,'SELECT * FROM event_authority'),rows:rowsOf(file)};
 assert.ok(before.rows.event_record.length>0&&before.rows.event_ref.length>0&&before.rows.event_source.length>0&&before.rows.event_legacy_key.length>0,'a representative populated predecessor');
 const marks=[];const ctx={track(){},readBookmark:async()=>({bookmark:'m'+marks.push(1)})};
 const out=await run(db,params(),{ctx});
 assert.equal(out.writes,true);assert.equal(out.writeState,'committed');assert.equal(version(file),74);assert.equal(out.after.chain.verified,true);assert.equal(out.after.inert.ok,true,JSON.stringify(out.after.inert));
 assert.equal(marks.length,1);assert.deepEqual(Object.keys(ctx.bookmarks),['before74']);
 assert.deepEqual(sql(file,'SELECT * FROM event_authority'),before.auth,'the authority marker is untouched');
 assert.deepEqual(rowsOf(file),before.rows,'every retained Event, child, source and legacy key is exactly identical across the apply');
 assert.deepEqual(out.after.facts.authority,{mode:'r2',generation:0});
 assert.equal(stageObjects(file),9);assert.equal(Number(sql(file,'SELECT COUNT(*) AS n FROM event_stage')[0].n),0);
 assert.deepEqual(sql(file,'PRAGMA foreign_key_check'),[]);
 const error=await stop(run(db,params()),'start_mismatch');assert.equal(error.details.state.schemaVersion,74);assert.equal(version(file),74);
}

// refusals before any write
{
 const stopped=async(mutate,reason,{p=params(),clock,v=73}={})=>{const file=await populatedV73();if(mutate)mutate(file);const names=sql(file,'SELECT name FROM sqlite_master ORDER BY name');await stop(run(d1Standin(file),p,{clock}),reason);assert.equal(version(file),v);assert.deepEqual(sql(file,'SELECT name FROM sqlite_master ORDER BY name'),names,'nothing written');};
 await stopped(null,'manifest_sha256_mismatch',{p:params({manifestSha256:'0'.repeat(64)})});
 await stopped(null,'operator_sha256_mismatch',{p:params({operatorSha256:'0'.repeat(64)})});
 await stopped(null,'start_mismatch',{p:params({start:74})});
 await stopped(null,'target_invalid',{p:params({through:73})});
 await stopped(file=>sqliteRun(file,'CREATE INDEX stray_v73 ON film(updated_at);'),'predecessor_unverified');
 // a partial staging (one object exists before the file) is refused as such, never completed by hand
 {const text=fs.readFileSync('migrations/0074_event_generation_staging.sql','utf8');await stopped(file=>sqliteRun(file,text.slice(text.indexOf('CREATE TABLE event_stage'),text.lastIndexOf('\nUPDATE schema_contract'))),'partial_schema');}
 await stopped(file=>sqliteRun(file,'DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version=72 WHERE id=1'),'schema_unexpected',{v:72});
}

// failures of the one atomic batch: a proven rejection that leaves the before-state is "not applied"; anything else is unknown; nothing is retried or restored
{
 const mk=async()=>{const file=await populatedV73();return {file,db:d1Standin(file)};};
 const w=await mk();
 const atomic={prepare:text=>w.db.prepare(text),async batch(statements){try{await w.db.batch([...statements,w.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message));}}};
 const error=await stop(run(atomic),'statement_failed');
 assert.equal(error.details.fileOutcome,'not_applied');assert.equal(version(w.file),73);assert.equal(stageObjects(w.file),0,'the failed batch left no object');
 const lost=await mk();let sent=0;
 const e2=await stop(run({prepare:text=>lost.db.prepare(text),async batch(statements){sent++;await lost.db.batch(statements);throw new Error('lost');}}),'write_uncertain');
 assert.equal(e2.details.fileOutcome,'unknown');assert.equal(sent,1,'one send, no retry');assert.equal(version(lost.file),74);
 // a batch that commits, after which the REAL authority transition r2/0 -> d1/1 lands before the readback: unknown (authority problem), one dispatch, the file stays committed, nothing retried or restored
 const odd=await mk();let oddSends=0;
 const e3=await stop(run({prepare:text=>odd.db.prepare(text),async batch(statements){oddSends++;await odd.db.batch(statements);sqliteRun(odd.file,"UPDATE event_authority SET mode='d1', generation=1, switched_at='2026-12-13T09:00:00.000Z' WHERE id=1;");}}),'write_uncertain');
 assert.equal(e3.details.fileOutcome,'unknown');assert.equal(e3.details.reason,'readback_mismatch');assert.ok(e3.details.problems.includes('authority'),JSON.stringify(e3.details.problems));
 assert.equal(oddSends,1,'one dispatch, no retry');assert.equal(version(odd.file),74,'the file stays committed');
 assert.deepEqual(sql(odd.file,'SELECT mode, generation FROM event_authority'),[{mode:'d1',generation:1}]);
 // a slow preflight (the observation older than 60 s at the send) is stale, not sent
 const slow=await mk();let jumped=false;
 await stop(run(slow.db,params(),{clock:()=>NOW+(jumped?61000:0),ctx:{track(){},readBookmark:async()=>{jumped=true;return {bookmark:'m'};}}}),'preflight_stale');assert.equal(version(slow.file),73);
}

// the pins the GO names are printed verbatim in the runbook and cannot drift from the files
{
 const runbook=fs.readFileSync('docs/runbooks/events-staging-apply.md','utf8');
 for(const value of [Op.v73ManifestSha256(),Op.v73ReferenceSha256(),Op.V73_MANIFEST[0].sha256,Op.V73_MANIFEST[0].blob])assert.ok(runbook.includes(value),'runbook names '+value);
}
console.log('d1-migration-window-v73 ok');
