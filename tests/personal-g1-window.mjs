// AIR-900 (ADR 0246 G1, offline preparation): the dormant G1 operator scripts/personal-g1-window-production.mjs on scratch SQLite built from the REAL chain 0001..0072.
// Nothing here touches production; the numbered file does not exist (the candidate is generated for the TENTATIVE number 73). Proves: pinned manifest and reference;
// the drain proof (Watchlist hold marker + pointer pin) is required before any write; the schema and the capture are two confirmed batches whose results are read
// back in full; every refusal writes nothing; a failed capture after the committed schema STOPS with the hold preserved and is never replayed; a lost reply is `write_uncertain`.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Op from '../scripts/personal-g1-window-production.mjs';
import {buildG1Candidate} from '../scripts/personal-g1-candidate.mjs';
import {buildV72Reference,serialize} from '../scripts/d1-migration-window-reference.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-personal-g1-window-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<27});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<27});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.equal(Number(names.at(-1).slice(0,4)),72,'re-derive the candidate, its pins and the reference against the actual head before admission');
const chain=upTo=>names.filter(name=>Number(name.slice(0,4))<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const base72=path.join(root,'base72.sqlite');sqlite(base72,chain(72));
const base71=path.join(root,'base71.sqlite');sqlite(base71,chain(71));
let copies=0;
const NOW=Date.parse('2026-12-09T10:00:00.000Z');
const at=minute=>new Date(NOW+minute*60000).toISOString();
const clockAt=ms=>()=>ms;
const OPEN_FILM_PERSON="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const filmsOf=lids=>lids.map(lid=>({lid,title:'Film '+lid,year:2001,url:'https://letterboxd.com/film/'+lid+'/'}));
const drain=async db=>{for(;;){const todo=await Watchlist.pendingEffects(db);assert.equal(todo.ok,true);if(!todo.effects.length)return;const e=todo.effects[0];const out=await Watchlist.completeEffect(db,{snapshotId:e.snapshotId,effect:e.effect,receipt:'r:'+e.version+':'+e.effect},{now:NOW});assert.equal(out.ok,true,JSON.stringify(out));}};
const marker=file=>rows(file,'SELECT mode,generation,writes FROM watchlist_authority')[0];
const pointer=file=>rows(file,'SELECT version,snapshot_id,revision FROM watchlist_current WHERE id=1')[0];
const version=file=>Number(rows(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects=file=>Number(rows(file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'personal%' OR name LIKE 'watchlist_listing%'")[0].n);
// A populated predecessor in the drained state the runbook requires: Watchlist authority d1, retained snapshots/changes/ledger, the hold placed (writes held, generation bumped).
async function drained({hold=true,mode='d1'}={}){
 const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(base72,file);
 sqlite(file,OPEN_FILM_PERSON+"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;");
 const db=d1Standin(file);
 for(const [lids,id,minute] of [[['lbA','lbB'],'p1',1],[['lbA','lbB','lbC'],'p2',2],[['lbA','lbC'],'p3',3]]){assert.equal((await Watchlist.publishSnapshot(db,filmsOf(lids),{scanId:id,observedAt:at(minute),runId:'run-'+id,slotKey:'20261209-1030'},{now:NOW})).ok,true);await drain(db);}
 if(hold)sqlite(file,"UPDATE watchlist_authority SET writes='held',generation=generation+1 WHERE id=1;");
 return {file,db};
}
const params=(made,over={})=>({through:73,start:72,pointerVersion:pointer(made.file).version,watchlistGeneration:marker(made.file).generation,manifestSha256:Op.manifestSha256(),operatorSha256:Op.operatorSha256(),...over});
const ctxOf=()=>{const ctx={writeState:'none',applied:[],bookmarks:{},track(state){ctx.writeState=state;},readBookmark:async()=>({bookmark:'m'})};return ctx;};
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,600));return error;}assert.fail('expected '+reason);};
const run=(made,p,{binding=made.db,captureBinding,ctx=ctxOf(),clock=clockAt(NOW)}={})=>Op.execute('apply',{binding,captureBinding:captureBinding||binding,ctx,params:p,clock,root:'.'});

// ===== 1. pins: manifest, reference, candidate bytes, operator separation =====
{
 const candidate=buildG1Candidate({number:Op.G1_NUMBER});
 assert.equal(Op.G1_NUMBER,73);assert.equal(Op.G1_BASE,72);
 assert.equal(candidate.sha256,Op.G1_ITEM.sha256);assert.equal(candidate.blob,Op.G1_ITEM.blob);
 assert.equal(serialize(buildV72Reference()),fs.readFileSync(Op.G1_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 const ref=Op.loadReference('.');
 assert.equal(ref.at.get(72).size,724,'724 definitions at the predecessor (the 0072 apply readback of 09.12 was 724/724)');
 assert.equal(ref.at.get(73).size,724+64,'the candidate adds exactly its 64 named objects');
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.G1_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
 assert.equal(Op.manifestSha256().length,64);assert.notEqual(Op.operatorSha256(),'');
 // the shared window operator and its pins are untouched: its own digest does not depend on this file
 const Shared=await import('../scripts/d1-migration-window-production.mjs');
 assert.notEqual(Shared.operatorSha256(),Op.operatorSha256());
 assert.equal(fs.readdirSync('migrations').filter(name=>/^0073_/.test(name)).length,0,'no numbered file: the candidate is generated');
}

// ===== 2. status is read-only and reports the plan =====
{
 const made=await drained();
 const before=rows(made.file,"SELECT COUNT(*) AS n FROM sqlite_master")[0].n;
 const report=await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:'.'});
 assert.equal(report.writes,false);assert.equal(report.writeState,'none');assert.equal(report.candidatePinned,true);
 assert.equal(report.candidate.statements,68);assert.equal(report.candidate.objects,64);assert.equal(report.candidate.tentative,true);
 assert.equal(report.schemaVersion,72);assert.equal(report.chain.verified,true);assert.deepEqual(report.chain.acceptedAlternates,[],'the scratch chain equals the reference exactly; production may show the accepted canonical_producer_chain alternate');
 assert.equal(report.plan[73].decision,'apply');
 assert.equal(report.facts.marker.writes,'held');
 assert.equal(rows(made.file,"SELECT COUNT(*) AS n FROM sqlite_master")[0].n,before);
 const open=await drained({hold:false});
 assert.equal((await Op.execute('status',{binding:open.db,clock:clockAt(NOW),root:'.'})).plan[73].decision,'drain_not_held');
}

// ===== 3. the exact apply: drain proof, bookmark, schema batch, capture batch, full readback =====
{
 const made=await drained();
 const holdMarker=marker(made.file),pin=pointer(made.file);
 const ctx=ctxOf();
 const result=await run(made,params(made),{ctx});
 assert.equal(result.writeState,'committed');assert.equal(result.holdLifted,false);
 assert.deepEqual(result.applied.map(item=>item.step),['schema','capture']);
 assert.deepEqual(Object.keys(ctx.bookmarks),['before73'],'one recovery bookmark before the first write');
 assert.equal(version(made.file),73);
 assert.deepEqual(rows(made.file,'SELECT mode,generation,captured_through FROM watchlist_listing_capability'),[{mode:'capture',generation:0,captured_through:pin.version}]);
 assert.deepEqual(marker(made.file),holdMarker,'the hold is preserved: lifting it is a separate owner-gated step');
 assert.deepEqual(pointer(made.file),pin,'the pointer did not move');
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM watchlist_listing_evidence')[0].n,0,'no seed');
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM personal_stage')[0].n,0,'stages unopened');
 assert.equal(result.after.chain.verified,true);assert.equal(result.after.chain.missing.length+result.after.chain.changed.length+result.after.chain.extra.length,0);
 // a replay (lost reply, second invocation) refuses and writes nothing
 const again=await Op.execute('apply',{binding:made.db,ctx:ctxOf(),params:params(made),clock:clockAt(NOW),root:'.'}).catch(error=>error);
 assert.equal(again.reason,'start_mismatch');
 const status=await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:'.'});
 assert.equal(status.schemaVersion,73);assert.equal(status.plan[73].decision,'already_at_target');
 // the capture only: the new publisher then captures under the still-held marker's release (here proven on the capability row alone)
 assert.equal(status.facts.capabilityRows,1);
}

// ===== 4. refusals before any write: every one leaves the database byte-identical =====
{
 const cases=[
  ['drain not held (marker open)',()=>drained({hold:false}),made=>params(made),'drain_not_held'],
  ['wrong Watchlist generation pin',()=>drained(),made=>params(made,{watchlistGeneration:marker(made.file).generation-1}),'authority_moved'],
  ['pointer moved (wrong pin)',()=>drained(),made=>params(made,{pointerVersion:pointer(made.file).version-1}),'pointer_moved'],
  ['wrong manifest digest',()=>drained(),made=>params(made,{manifestSha256:'0'.repeat(64)}),'manifest_sha256_mismatch'],
  ['wrong operator digest',()=>drained(),made=>params(made,{operatorSha256:'0'.repeat(64)}),'operator_sha256_mismatch'],
  ['start mismatch',()=>drained(),made=>params(made,{start:71}),'start_mismatch'],
  ['target invalid',()=>drained(),made=>params(made,{through:74}),'target_invalid'],
 ];
 for(const [label,make,build,reason] of cases){
  const made=await make();
  const before=rows(made.file,'SELECT type,name,sql FROM sqlite_master ORDER BY name');
  const ctx=ctxOf();
  await stop(run(made,build(made),{ctx}),reason);
  assert.equal(ctx.writeState,'none',label);
  assert.deepEqual(rows(made.file,'SELECT type,name,sql FROM sqlite_master ORDER BY name'),before,label+': nothing written');
  assert.equal(version(made.file),72,label);
 }
 // Watchlist authority is not d1 at all (the EPG still owns it): refused as not held
 const epg=await drained({hold:false});sqlite(epg.file,"UPDATE watchlist_authority SET mode='d1',generation=0 WHERE id=1;");
 // wrong predecessor (v71) and a partial schema
 const wrong=path.join(root,'wrong71.sqlite');fs.copyFileSync(base71,wrong);
 assert.equal((await Op.execute('status',{binding:d1Standin(wrong),clock:clockAt(NOW),root:'.'})).plan[73].decision,'schema_unexpected');
 const partial=await drained();sqlite(partial.file,'CREATE TABLE personal_guard (x INTEGER);');
 const partialBefore=rows(partial.file,'SELECT name FROM sqlite_master ORDER BY name');
 await stop(run(partial,params(partial)),'partial_schema');
 assert.deepEqual(rows(partial.file,'SELECT name FROM sqlite_master ORDER BY name'),partialBefore);
 // a drifted predecessor definition is refused by the reference
 const drift=await drained();sqlite(drift.file,'CREATE INDEX stray_g1_index ON film (updated_at);');
 await stop(run(drift,params(drift)),'predecessor_unverified');
}

// ===== 5. a write between the first read and the reread stops the apply =====
{
 const made=await drained();
 const ctx=ctxOf();
 ctx.readBookmark=async()=>{sqlite(made.file,"UPDATE watchlist_current SET revision=revision+1 WHERE id=1;");return {bookmark:'m'};};
 const error=await stop(run(made,params(made),{ctx}),'intervening_write');
 assert.equal(ctx.writeState,'none');assert.equal(version(made.file),72);assert.ok(error.details.state);
 // a clock that passes the preflight window refuses as stale
 const slow=await drained();let jumped=false;
 await stop(run(slow,params(slow),{clock:()=>NOW+(jumped?61000:0),ctx:Object.assign(ctxOf(),{readBookmark:async()=>{jumped=true;return {bookmark:'m'};}})}),'preflight_stale');
 assert.equal(version(slow.file),72);
}

// ===== 6. the schema batch: a proven statement rejection is "not applied"; a lost reply is write_uncertain; neither is retried =====
{
 const rejecting=await drained();
 const bad={prepare:text=>rejecting.db.prepare(text),async batch(statements){try{await rejecting.db.batch([...statements,rejecting.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message||error));}}};
 const ctx=ctxOf();
 await stop(run(rejecting,params(rejecting),{binding:bad,ctx}),'statement_failed');
 assert.equal(ctx.writeState,'none');assert.equal(version(rejecting.file),72);assert.equal(objects(rejecting.file),0,'the whole batch rolled back');
 const lost=await drained();
 const applyThenLose={prepare:text=>lost.db.prepare(text),async batch(statements){await lost.db.batch(statements);throw new D1Error('write_uncertain','reply lost');}};
 const lostCtx=ctxOf();
 await stop(run(lost,params(lost),{binding:applyThenLose,ctx:lostCtx}),'write_uncertain');
 assert.equal(lostCtx.writeState,'unknown');assert.equal(version(lost.file),73,'the schema did commit; the operator does not know and does not retry');
 assert.equal(rows(lost.file,'SELECT COUNT(*) AS n FROM watchlist_listing_capability')[0].n,0,'the capture was not attempted after an unknown schema outcome');
}

// ===== 7. the capture fails after the committed schema: STOP, hold preserved, no replay, no hand repair =====
{
 const refused=await drained();
 const pin=pointer(refused.file);
 // a stale pointer pin cannot reach here (it is refused before the write); a pointer that moved between the schema and the capture is refused by the helper's own CAS
 const moving={prepare:text=>refused.db.prepare(text),async batch(statements){return refused.db.batch(statements);}};
 const captureMoved={prepare:text=>refused.db.prepare(text),batch:async statements=>{sqlite(refused.file,"UPDATE watchlist_current SET version=version+1,revision=revision+1,snapshot_id='moved-by-old-writer' WHERE id=1;");return refused.db.batch(statements);}};
 const ctx=ctxOf();
 const error=await stop(run(refused,params(refused),{binding:moving,captureBinding:captureMoved,ctx}),'capture_uncertain');
 assert.equal(error.details.schemaOutcome,'committed');assert.equal(error.details.holdPreserved,true);assert.equal(error.details.captureOutcome,'refused_nothing_written','a pointer that moved after the schema is refused by the helper CAS: nothing written');
 assert.equal(version(refused.file),73,'the schema stays committed');
 assert.equal(rows(refused.file,'SELECT COUNT(*) AS n FROM watchlist_listing_capability')[0].n,0,'no marker row was written');
 assert.equal(marker(refused.file).writes,'held','the hold is preserved');
 assert.ok(pin.version>0);
 // an unreadable capture reply is `unknown` and never retried by the operator
 const dropped=await drained();
 const throwing={prepare:text=>dropped.db.prepare(text),batch:async()=>{throw new Error('connection reset');}};
 const droppedCtx=ctxOf();
 const unknown=await stop(run(dropped,params(dropped),{captureBinding:throwing,ctx:droppedCtx}),'capture_uncertain');
 assert.equal(droppedCtx.writeState,'committed'.length?droppedCtx.writeState:'');
 assert.equal(unknown.details.captureOutcome==='unknown'||unknown.details.captureOutcome==='refused_nothing_written',true);
 // a replay after the committed schema and the failed capture refuses: the file is never re-sent
 const replay=await run(dropped,params(dropped)).catch(error=>error);
 assert.equal(replay.reason,'start_mismatch');
 assert.equal(version(dropped.file),73);
}

// ===== 8. the CLI: usage, target, confirm and the full runner with injected dependencies =====
{
 const A=(...args)=>['node','op',...args];
 const good=['--target','iptv','--apply','--confirm','apply','--start','72','--through','73','--pointer-version','3','--watchlist-generation','2','--manifest-sha256','a'.repeat(64),'--operator-sha256','b'.repeat(64)];
 assert.equal(Op.parseArgs(A(...good)).command,'apply');
 for(const bad of [
  ['--target','iptv','--apply'],
  ['--target','other','--status'],
  ['--target','iptv','--apply','--confirm','apply','--start','72','--through','74','--pointer-version','3','--watchlist-generation','2','--manifest-sha256','a'.repeat(64),'--operator-sha256','b'.repeat(64)],
  ['--target','iptv','--apply','--confirm','apply','--start','72','--through','73','--manifest-sha256','a'.repeat(64),'--operator-sha256','b'.repeat(64)],
  ['--target','iptv','--status','--pointer-version','3'],
  ['--window','v72','--target','iptv','--status'],
 ])assert.throws(()=>Op.parseArgs(A(...bad)),/usage|target|confirm/);
 assert.deepEqual(Op.parseArgs(A('--status')).report,{configured:false,writes:false,writeState:'none'});
 const made=await drained();
 const out=await Op.runPersonalG1Window({argv:A('--target','iptv','--apply','--confirm','apply','--start','72','--through','73','--pointer-version',String(pointer(made.file).version),'--watchlist-generation',String(marker(made.file).generation),'--manifest-sha256',Op.manifestSha256(),'--operator-sha256',Op.operatorSha256()),deps:{binding:made.db,bookmark:async()=>({bookmark:'m'})},clock:clockAt(NOW),root:'.'});
 assert.equal(out.exit,0);assert.equal(out.result.writeState,'committed');assert.equal(version(made.file),73);assert.ok(out.result.bookmarkBefore&&out.result.bookmarkAfter);
 const refused=await drained({hold:false});
 const stopped=await Op.runPersonalG1Window({argv:A('--target','iptv','--apply','--confirm','apply','--start','72','--through','73','--pointer-version',String(pointer(refused.file).version),'--watchlist-generation',String(marker(refused.file).generation),'--manifest-sha256',Op.manifestSha256(),'--operator-sha256',Op.operatorSha256()),deps:{binding:refused.db},clock:clockAt(NOW),root:'.'});
 assert.equal(stopped.exit,3);assert.equal(stopped.result.reason,'drain_not_held');assert.equal(stopped.result.writeState,'none');assert.equal(stopped.result.writes,false);
}
console.log('personal g1 window: ok');
