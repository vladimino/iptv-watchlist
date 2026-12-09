// AIR-900 (ADR 0246 G1, offline preparation): the dormant G1 operator scripts/personal-g1-window-production.mjs on scratch SQLite built from the REAL chain 0001..0072.
// Nothing here touches production. Production consumes ONLY the admitted numbered file: this test places the tentative candidate bytes as `migrations/0073_*.sql` in a SCRATCH tree
// (never in the repository) and proves: the repository without a numbered file refuses `not_admitted` with zero writes; wrong bytes and a changed dependency pin refuse with zero
// writes; schema and capture are ONE atomic batch guarded by the Watchlist authority (d1/open at the pinned generation) and the pointer version; every interleaving immediately
// before the batch aborts it cleanly; every lost-reply, unreadable-readback and mismatch case is `write_uncertain` and never retried; schema-without-capture is reported, never adopted.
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
assert.ok(Number(names.at(-1).slice(0,4))>=72&&names.includes('0072_'+names.find(n=>n.startsWith('0072_')).slice(5)),'the 0072 predecessor is in the chain; later unrelated numbered migrations do not invalidate this fixture (it is built from 0001..0072 only)');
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
// A populated predecessor: Watchlist authority d1/open at generation 1 with retained snapshots/changes/ledger. `held` places a hold from another operation (generation bumped).
async function drained({held=false}={}){
 const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(base72,file);
 sqlite(file,OPEN_FILM_PERSON+"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;");
 const db=d1Standin(file);
 for(const [lids,id,minute] of [[['lbA','lbB'],'p1',1],[['lbA','lbB','lbC'],'p2',2],[['lbA','lbC'],'p3',3]]){assert.equal((await Watchlist.publishSnapshot(db,filmsOf(lids),{scanId:id,observedAt:at(minute),runId:'run-'+id,slotKey:'20261209-1030'},{now:NOW})).ok,true);await drain(db);}
 if(held)sqlite(file,"UPDATE watchlist_authority SET writes='held',generation=generation+1 WHERE id=1;");
 return {file,db};
}
// A SCRATCH tree that has the admitted numbered file (the tentative candidate bytes), the pinned reference and the pinned dependencies. The repository itself has no 0073 file.
const candidate=buildG1Candidate({number:Op.G1_NUMBER});
function admittedTree(name,{mutate=null}={}){
 const dir=path.join(root,name);
 for(const file of ['migrations','scripts','src'])fs.mkdirSync(path.join(dir,file),{recursive:true});
 fs.copyFileSync(Op.G1_REFERENCE_FILE,path.join(dir,Op.G1_REFERENCE_FILE));
 for(const file of Op.DEPENDENCIES)fs.copyFileSync(file,path.join(dir,file));
 fs.writeFileSync(path.join(dir,Op.G1_ITEM.file),mutate?mutate(candidate.bytes):candidate.bytes);
 return dir;
}
const ADM=admittedTree('adm');
const params=(made,over={})=>({through:73,start:72,pointerVersion:pointer(made.file).version,watchlistGeneration:marker(made.file).generation,manifestSha256:Op.manifestSha256(ADM),operatorSha256:Op.operatorSha256(),...over});
const ctxOf=()=>{const ctx={writeState:'none',applied:[],bookmarks:{},track(state){ctx.writeState=state;},readBookmark:async()=>({bookmark:'m'})};return ctx;};
const asStatement=binding=>({...binding,prepare:text=>binding.prepare(text),async batch(statements){try{return await binding.batch(statements);}catch(error){throw new D1Error('statement',String(error.message||error));}}});
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,600));return error;}assert.fail('expected '+reason);};
const run=(made,p,{binding=made.db,ctx=ctxOf(),clock=clockAt(NOW),tree=ADM}={})=>Op.execute('apply',{binding,ctx,params:p,clock,root:tree});
const image=file=>rows(file,'SELECT type,name,sql FROM sqlite_master ORDER BY name');

// ===== 1. pins: manifest, reference, admitted bytes, dependencies, operator separation =====
{
 assert.equal(Op.G1_NUMBER,73);assert.equal(Op.G1_BASE,72);
 assert.equal(candidate.sha256,Op.G1_ITEM.sha256);assert.equal(candidate.blob,Op.G1_ITEM.blob);
 assert.equal(serialize(buildV72Reference()),fs.readFileSync(Op.G1_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 const ref=Op.loadReference('.');
 assert.equal(ref.at.get(72).size,724,'724 definitions at the predecessor (the 0072 apply readback of 09.12 was 724/724)');
 assert.equal(ref.at.get(73).size,724+64,'the candidate adds exactly its 64 named objects');
 assert.equal(Op.g1Objects('.').length,64);
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.G1_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
 assert.equal(Op.manifestSha256('.'),Op.manifestSha256(ADM),'the scratch tree carries the same pinned reference and dependency bytes');
 assert.match(Op.manifestText('.'),/\ndep src\/watchlist-listing-evidence\.js [0-9a-f]{64}\n/);
 assert.deepEqual(Op.DEPENDENCIES,['src/watchlist-listing-evidence.js','src/watchlist-d1.js']);
 const Shared=await import('../scripts/d1-migration-window-production.mjs');
 assert.notEqual(Shared.operatorSha256(),Op.operatorSha256());
 // the production path never uses the generator or the staged carriers
 const source=fs.readFileSync('scripts/personal-g1-window-production.mjs','utf8');
 assert.equal(/personal-g1-candidate|staged\//.test(source.replace(/^\/\/.*$/gm,'')),false,'the operator code reads only the admitted numbered file');
 assert.equal(Op.admittedFile(ADM).sha256,Op.G1_ITEM.sha256);
 // the reference regenerates from the ADMITTED tree after the carriers are retired (the numbered file is the only source)
 const retired=path.join(root,'retired');fs.mkdirSync(path.join(retired,'migrations'),{recursive:true});
 for(const name of names.filter(n=>Number(n.slice(0,4))<=72))fs.copyFileSync('migrations/'+name,path.join(retired,'migrations',name));
 fs.writeFileSync(path.join(retired,Op.G1_ITEM.file),candidate.bytes);
 for(const f of ['scripts','src','docs'])fs.cpSync(f,path.join(retired,f),{recursive:true});
 assert.equal(serialize(buildV72Reference(retired)),fs.readFileSync(Op.G1_REFERENCE_FILE,'utf8'));
}

// ===== 2. status is read-only: before admission (the repository) and with the admitted file =====
{
 const made=await drained();
 const before=image(made.file);
 const bare=await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:'.'});
 assert.equal(bare.writes,false);assert.equal(bare.writeState,'none');assert.equal(bare.admitted,false,'no numbered file in the repository');assert.equal(bare.candidate.tentative,true);
 const report=await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:ADM});
 assert.equal(report.admitted,true);assert.equal(report.candidate.statements,68);assert.equal(report.candidate.objects,64);
 assert.equal(report.schemaVersion,72);assert.equal(report.chain.verified,true);assert.deepEqual(report.chain.acceptedAlternates,[]);
 assert.equal(report.plan[73].decision,'apply');assert.equal(report.facts.marker.writes,'open');
 assert.deepEqual(image(made.file),before);
 const held=await drained({held:true});
 assert.equal((await Op.execute('status',{binding:held.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'authority_held');
}

// ===== 3. the exact apply: ONE atomic batch (guard, 68 admitted statements, capability), full readback, no hold =====
{
 const made=await drained();
 const markerBefore=marker(made.file),pin=pointer(made.file);
 const sent=[];const spy={prepare:text=>made.db.prepare(text),async batch(statements){sent.push(statements.length);return made.db.batch(statements);}};
 const ctx=ctxOf();
 const result=await run(made,params(made),{ctx,binding:spy});
 assert.equal(result.writeState,'committed');
 assert.deepEqual(sent,[70],'exactly one batch: 1 guard + 68 admitted statements + 1 capability');
 assert.deepEqual(result.applied.map(item=>item.step),['schema+capture']);
 assert.deepEqual(Object.keys(ctx.bookmarks),['before73']);
 assert.equal(version(made.file),73);
 assert.deepEqual(rows(made.file,'SELECT id,mode,generation,captured_through FROM watchlist_listing_capability'),[{id:1,mode:'capture',generation:0,captured_through:pin.version}]);
 assert.deepEqual(marker(made.file),markerBefore,'no hold was placed and none was lifted: the marker is untouched');
 assert.deepEqual(pointer(made.file),pin);
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM watchlist_listing_evidence')[0].n,0,'no seed');
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM personal_stage')[0].n,0);
 assert.equal(result.after.chain.verified,true);
 // the capability row equals what the existing fenced helper writes (same columns, mode capture, generation 0, pinned through)
 const twin=await drained();sqlite(twin.file,candidate.text);
 const helper=await (await import('../src/watchlist-listing-evidence.js')).activateListingCapture(twin.db,{expectedPointerVersion:pointer(twin.file).version,now:NOW});
 assert.equal(helper.ok,true);
 assert.deepEqual(rows(twin.file,'SELECT id,mode,generation,captured_through,updated_at FROM watchlist_listing_capability'),rows(made.file,'SELECT id,mode,generation,captured_through,updated_at FROM watchlist_listing_capability'));
 // a replay refuses; status reports completion only because the capability is valid
 const again=await run(made,params(made)).catch(error=>error);
 assert.equal(again.reason,'start_mismatch');
 assert.equal((await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'already_at_target');
 // a natural publisher after the apply: with the capability present it publishes and captures (nothing is held, nothing to release)
 const next=await Watchlist.publishSnapshot(made.db,filmsOf(['lbA','lbB','lbD']),{scanId:'p9',observedAt:at(9),runId:'run-p9',slotKey:'20261209-1100'},{now:NOW+600000});
 assert.equal(next.ok,true,JSON.stringify(next));
 assert.ok(pointer(made.file).version>pin.version);
 assert.equal(rows(made.file,'SELECT captured_through FROM watchlist_listing_capability')[0].captured_through,pointer(made.file).version,'the natural publication advances the capture');
}

// ===== 4. refusals before any write: every one leaves the database byte-identical =====
{
 const mismatchedDep=admittedTree('dep-changed');fs.appendFileSync(path.join(mismatchedDep,'src/watchlist-d1.js'),'\n// changed after approval\n');
 const wrongBytes=admittedTree('wrong-bytes',{mutate:bytes=>Buffer.concat([bytes,Buffer.from('-- extra\n')])});
 const cases=[
  ['not admitted (repository tree: no numbered file)',()=>drained(),made=>params(made,{manifestSha256:Op.manifestSha256('.')}),'not_admitted','.'],
  ['wrong bytes at the admitted path',()=>drained(),made=>params(made,{manifestSha256:Op.manifestSha256(wrongBytes)}),'file_not_pinned',wrongBytes],
  ['changed dependency pin after approval',()=>drained(),made=>params(made),'manifest_sha256_mismatch',mismatchedDep],
  ['authority held by another operation',()=>drained({held:true}),made=>params(made),'authority_held',ADM],
  ['wrong Watchlist generation pin',()=>drained(),made=>params(made,{watchlistGeneration:marker(made.file).generation-1}),'authority_moved',ADM],
  ['pointer moved (wrong pin)',()=>drained(),made=>params(made,{pointerVersion:pointer(made.file).version-1}),'pointer_moved',ADM],
  ['wrong manifest digest',()=>drained(),made=>params(made,{manifestSha256:'0'.repeat(64)}),'manifest_sha256_mismatch',ADM],
  ['wrong operator digest',()=>drained(),made=>params(made,{operatorSha256:'0'.repeat(64)}),'operator_sha256_mismatch',ADM],
  ['start mismatch',()=>drained(),made=>params(made,{start:71}),'start_mismatch',ADM],
  ['target invalid',()=>drained(),made=>params(made,{through:74}),'target_invalid',ADM],
 ];
 for(const [label,make,build,reason,tree] of cases){
  const made=await make();
  const before=image(made.file);
  const ctx=ctxOf();
  await stop(run(made,build(made),{ctx,tree}),reason);
  assert.equal(ctx.writeState,'none',label);
  assert.deepEqual(image(made.file),before,label+': nothing written');
  assert.equal(version(made.file),72,label);
 }
 const notD1=await drained();sqlite(notD1.file,"UPDATE watchlist_authority SET mode='epg',writes='open',generation=0 WHERE id=1;");
 assert.equal((await Op.execute('status',{binding:notD1.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'authority_not_d1');
 const wrong=path.join(root,'wrong71.sqlite');fs.copyFileSync(base71,wrong);
 assert.equal((await Op.execute('status',{binding:d1Standin(wrong),clock:clockAt(NOW),root:ADM})).plan[73].decision,'schema_unexpected');
 const partial=await drained();sqlite(partial.file,'CREATE TABLE personal_guard (x INTEGER);');
 const partialBefore=image(partial.file);
 await stop(run(partial,params(partial)),'partial_schema');
 assert.deepEqual(image(partial.file),partialBefore);
 const drift=await drained();sqlite(drift.file,'CREATE INDEX stray_g1_index ON film (updated_at);');
 await stop(run(drift,params(drift)),'predecessor_unverified');
}

// ===== 5. a write between the first read and the reread stops the apply; a stale clock refuses =====
{
 const made=await drained();
 const ctx=ctxOf();
 ctx.readBookmark=async()=>{sqlite(made.file,"UPDATE watchlist_current SET revision=revision+1 WHERE id=1;");return {bookmark:'m'};};
 const error=await stop(run(made,params(made),{ctx}),'intervening_write');
 assert.equal(ctx.writeState,'none');assert.equal(version(made.file),72);assert.ok(error.details.state);
 const slow=await drained();let jumped=false;
 await stop(run(slow,params(slow),{clock:()=>NOW+(jumped?61000:0),ctx:Object.assign(ctxOf(),{readBookmark:async()=>{jumped=true;return {bookmark:'m'};}})}),'preflight_stale');
 assert.equal(version(slow.file),72);
}

// ===== 6. interleavings IMMEDIATELY BEFORE the batch on the real schema: the guard inside the batch aborts it whole =====
{
 const cases=[
  ['another operation places a hold',file=>"UPDATE watchlist_authority SET writes='held',generation=generation+1 WHERE id=1;"],
  ['the generation is bumped (hold and release by someone else)',file=>"UPDATE watchlist_authority SET generation=generation+1 WHERE id=1;"],
  ['the authority leaves d1',file=>"UPDATE watchlist_authority SET mode='epg',writes='held',generation=generation+1 WHERE id=1;"],
  ['an old-code publication moves the pointer',file=>"UPDATE watchlist_current SET version=version+1,revision=revision+1,snapshot_id='moved-by-old-writer' WHERE id=1;"],
 ];
 for(const [label,change] of cases){
  const made=await drained();
  const wrapped=asStatement({prepare:text=>made.db.prepare(text),async batch(statements){sqlite(made.file,change(made.file));return made.db.batch(statements);}});
  const ctx=ctxOf();
  const error=await stop(run(made,params(made),{binding:wrapped,ctx}),'statement_failed');
  assert.equal(error.details.fileOutcome,'not_applied',label);assert.ok(error.details.drift.length>0,label+': the other actor\'s change is reported as drift');
  assert.equal(version(made.file),72,label);assert.equal(objects(made.file),0,label+': the whole batch rolled back');
 }
}

// ===== 7. uncertainty: lost reply before/after commit, unreadable readback, readback mismatch; schema without capture is reported, never adopted; nothing is retried =====
{
 // lost before commit: nothing reached the database, the operator still cannot know
 const lostBefore=await drained();
 let sends=0;
 const dropBefore={prepare:text=>lostBefore.db.prepare(text),async batch(){sends++;throw new D1Error('write_uncertain','connection reset');}};
 const ctxA=ctxOf();
 const errA=await stop(run(lostBefore,params(lostBefore),{binding:dropBefore,ctx:ctxA}),'write_uncertain');
 assert.equal(errA.details.fileOutcome,'unknown');assert.equal(ctxA.writeState,'unknown');assert.equal(sends,1,'no blind retry');
 assert.equal(version(lostBefore.file),72,'the readback shows the predecessor untouched; recovery is a fresh read and a fresh exact GO, never a replay');
 // lost after commit: the batch landed, the reply was lost
 const lostAfter=await drained();
 let sendsAfter=0;
 const dropAfter={prepare:text=>lostAfter.db.prepare(text),async batch(statements){sendsAfter++;await lostAfter.db.batch(statements);throw new D1Error('write_uncertain','reply lost');}};
 const ctxB=ctxOf();
 await stop(run(lostAfter,params(lostAfter),{binding:dropAfter,ctx:ctxB}),'write_uncertain');
 assert.equal(ctxB.writeState,'unknown');assert.equal(sendsAfter,1);
 assert.equal(version(lostAfter.file),73);
 assert.equal(rows(lostAfter.file,'SELECT mode,captured_through FROM watchlist_listing_capability')[0].mode,'capture','atomic: the capability committed with the schema');
 const afterStatus=await Op.execute('status',{binding:lostAfter.db,clock:clockAt(NOW),root:ADM});
 assert.equal(afterStatus.plan[73].decision,'already_at_target','a read-only reconcile proves completion from the valid capability');
 // unavailable readback after the batch
 const unreadable=await drained();
 let flip=false;
 const blind={prepare:text=>flip?{bind:()=>({all:async()=>{throw new Error('read unavailable');},first:async()=>{throw new Error('read unavailable');}})}:unreadable.db.prepare(text),async batch(statements){await unreadable.db.batch(statements);flip=true;}};
 const ctxC=ctxOf();
 const errC=await stop(run(unreadable,params(unreadable),{binding:blind,ctx:ctxC}),'write_uncertain');
 assert.equal(errC.details.reason,'readback_unreadable');assert.equal(ctxC.writeState,'unknown');
 // readback mismatch (the capability moved by another writer right after the commit)
 const mismatch=await drained();
 const tamper={prepare:text=>mismatch.db.prepare(text),async batch(statements){await mismatch.db.batch(statements);sqlite(mismatch.file,'UPDATE watchlist_listing_capability SET captured_through=captured_through+1 WHERE id=1;');}};
 const errD=await stop(run(mismatch,params(mismatch),{binding:tamper,ctx:ctxOf()}),'write_uncertain');
 assert.equal(errD.details.reason,'readback_mismatch');assert.ok(errD.details.problems.includes('capability:value'));
 // schema without capture (out of protocol; never produced by the atomic batch): reported, refused, no repair path
 const schemaOnly=await drained();sqlite(schemaOnly.file,candidate.text);
 assert.equal((await Op.execute('status',{binding:schemaOnly.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'schema_without_capture');
 const before=image(schemaOnly.file);
 await stop(run(schemaOnly,params(schemaOnly,{start:73})),'schema_without_capture');
 assert.deepEqual(image(schemaOnly.file),before);
}

// ===== 7b. natural activity between the commit and the readback is NOT a failure (nothing is drained) =====
{
 const made=await drained();
 const pin=pointer(made.file);
 const natural={prepare:text=>made.db.prepare(text),async batch(statements){await made.db.batch(statements);
  const next=await Watchlist.publishSnapshot(made.db,filmsOf(['lbA','lbB','lbE']),{scanId:'p10',observedAt:at(10),runId:'run-p10',slotKey:'20261209-1105'},{now:NOW+600000});
  assert.equal(next.ok,true,JSON.stringify(next));}};
 const result=await run(made,params(made),{binding:natural});
 assert.equal(result.writeState,'committed');
 assert.ok(pointer(made.file).version>pin.version);
 assert.ok(rows(made.file,'SELECT COUNT(*) AS n FROM watchlist_listing_evidence')[0].n>0,'the natural new-code publication wrote evidence');
 assert.equal(rows(made.file,'SELECT captured_through FROM watchlist_listing_capability')[0].captured_through,pointer(made.file).version);
 // a hold placed by someone else right after the commit is NOT absorbed: the marker comparison reports it
 const held=await drained();
 const hold={prepare:text=>held.db.prepare(text),async batch(statements){await held.db.batch(statements);sqlite(held.file,"UPDATE watchlist_authority SET writes='held',generation=generation+1 WHERE id=1;");}};
 const err=await stop(run(held,params(held),{binding:hold}),'write_uncertain');
 assert.ok(err.details.problems.includes('marker'));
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
 const argvOf=made=>A('--target','iptv','--apply','--confirm','apply','--start','72','--through','73','--pointer-version',String(pointer(made.file).version),'--watchlist-generation',String(marker(made.file).generation),'--manifest-sha256',Op.manifestSha256(ADM),'--operator-sha256',Op.operatorSha256());
 const made=await drained();
 const out=await Op.runPersonalG1Window({argv:argvOf(made),deps:{binding:made.db,bookmark:async()=>({bookmark:'m'})},clock:clockAt(NOW),root:ADM});
 assert.equal(out.exit,0);assert.equal(out.result.writeState,'committed');assert.equal(version(made.file),73);assert.ok(out.result.bookmarkBefore&&out.result.bookmarkAfter);
 assert.equal('holdPreserved' in out.result,false);
 const bare=await drained();
 const notAdmitted=await Op.runPersonalG1Window({argv:argvOf(bare),deps:{binding:bare.db},clock:clockAt(NOW),root:'.'});
 assert.equal(notAdmitted.exit,3);assert.equal(notAdmitted.result.reason,'not_admitted');
 assert.equal(notAdmitted.result.writeState,'none');assert.equal(version(bare.file),72);
 const held=await drained({held:true});
 const stopped=await Op.runPersonalG1Window({argv:argvOf(held),deps:{binding:held.db},clock:clockAt(NOW),root:ADM});
 assert.equal(stopped.exit,3);assert.equal(stopped.result.reason,'authority_held');assert.equal(stopped.result.writeState,'none');assert.equal(stopped.result.writes,false);
}
console.log('personal g1 window: ok');
