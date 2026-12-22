import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-901 (ADR 0246 7.1, G2 seed / G3 catch-up and seal, OFFLINE preparation): the dormant owner-only operator scripts/watchlist-listing-evidence-production.mjs and the legacy
// inventory freeze scripts/watchlist-listing-inventory.mjs, on scratch SQLite built from the REAL active migration chain (0001 .. the numbered G1 file) with the REAL Watchlist
// publisher. Nothing here touches production. Proven: read-only status; every refusal before a write (pins, digests, bounds, authority, schema); the seed accounting and its
// readback; replay idempotency; a publication landing between seed batches; lost replies (never retried); catch-up over the contiguous prefix; the seal, the database fence and a
// replayed seal; the write-blind transport that would have turned the accounting into silent zeros; the production binding contract; usage errors; and a bounded scale fixture.
import {spawnSync} from 'node:child_process';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {OperatorStop} from '../scripts/published-epg-production.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Evidence from '../src/watchlist-listing-evidence.js';
import {planPersonalBaseline,sectionDigest} from '../src/personal-baseline.js';
import * as Op from '../scripts/watchlist-listing-evidence-production.mjs';
import * as FreezeModule from '../src/personal-baseline-freeze.js';
import * as Inventory from '../scripts/watchlist-listing-inventory.mjs';
import * as InventoryFormat from '../scripts/watchlist-listing-inventory-format.mjs';
import {G1_TEXT,predecessorSql,postG1CaptureSql} from './personal-g1-numbered.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-listing-operator-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r;};
const rawRun=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const base=path.join(root,'base.sqlite');sqlite(base,predecessorSql());
const NOW=Date.parse('2026-12-10T10:00:00.000Z');
const at=minute=>new Date(NOW+minute*60000).toISOString();
let copies=0;
const filmsOf=lids=>lids.map(lid=>({lid,title:'Film '+lid,year:2001,url:'https://letterboxd.com/film/'+lid+'/'}));
const publishOn=async(db,lids,id,minute)=>{const out=await Watchlist.publishSnapshot(db,filmsOf(lids),{scanId:id,observedAt:at(minute),runId:'run-'+id,slotKey:'20261210-1030'},{now:NOW});assert.equal(out.ok,true,JSON.stringify(out));return out;};
const drain=async db=>{for(;;){const todo=await Watchlist.pendingEffects(db);assert.equal(todo.ok,true);if(!todo.effects.length)return;const e=todo.effects[0];const out=await Watchlist.completeEffect(db,{snapshotId:e.snapshotId,effect:e.effect,receipt:'r:'+e.version+':'+e.effect},{now:NOW});assert.equal(out.ok,true,JSON.stringify(out));}};
const pointer=file=>rows(file,'SELECT version,snapshot_id,revision FROM watchlist_current WHERE id=1')[0];
const capability=file=>rows(file,'SELECT mode,generation,captured_through FROM watchlist_listing_capability WHERE id=1')[0]??null;
const evidenceCount=file=>rows(file,'SELECT COUNT(*) AS n FROM watchlist_listing_evidence')[0].n;
const evidenceOf=(file,key)=>rows(file,"SELECT source_key,witness_kind,witnessed_at,source_ref FROM watchlist_listing_evidence WHERE source_key='"+key+"'")[0]??null;
const esc=value=>"'"+String(value).replace(/'/g,"''")+"'";
// The pre-capture publisher as raw SQL (the restarted old-code writer): same promotion statements, no capture.
function oldPublish(file,lids,scanId,observedAt){
 const before=pointer(file);
 const prev=before.snapshot_id?rows(file,'SELECT lid,ordinal FROM watchlist_member WHERE snapshot_id='+esc(before.snapshot_id)+' ORDER BY ordinal'):[];
 const prevLids=new Set(prev.map(row=>row.lid)),nowLids=new Set(lids);
 const sid='old-'+scanId,digest='b'.repeat(64),version=before.version+1;
 const statements=[
  'BEGIN IMMEDIATE',
  "UPDATE watchlist_current SET version="+version+", snapshot_id="+esc(sid)+", list_sha256="+esc(digest)+", film_count="+lids.length+", last_success_at="+esc(observedAt)+", last_attempt_at="+esc(observedAt)+", last_attempt_outcome='committed', revision=revision+1, updated_at="+esc(observedAt)+" WHERE id=1 AND version="+before.version+" AND revision="+before.revision,
  'INSERT INTO watchlist_staging (snapshot_id, attempt_id, run_id, slot_key, expected_count, expected_sha256, started_at) VALUES ('+esc(sid)+','+esc(sid)+',NULL,NULL,'+lids.length+','+esc(digest)+','+esc(observedAt)+')',
  ...lids.map((lid,i)=>'INSERT INTO watchlist_member (snapshot_id, ordinal, lid, title, year, url) VALUES ('+esc(sid)+','+i+','+esc(lid)+',\'Film '+lid+'\',2001,\'https://letterboxd.com/film/'+lid+'/\')'),
  'INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key, run_id) VALUES ('+esc(sid)+','+version+','+esc(scanId)+','+esc(observedAt)+','+esc(observedAt)+','+lids.length+','+esc(digest)+','+before.version+',NULL,NULL)',
  ...lids.filter(lid=>!prevLids.has(lid)).map(lid=>'INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES ('+esc(sid)+',\'added\','+esc(lid)+','+lids.indexOf(lid)+',NULL)'),
  ...prev.filter(row=>!nowLids.has(row.lid)).map(row=>'INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES ('+esc(sid)+',\'removed\','+esc(row.lid)+',NULL,'+row.ordinal+')'),
  ...['scan_facts','retention','removal_enqueue'].map(effect=>'INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('+esc(sid)+','+esc(effect)+',\'pending\',NULL,0,NULL)'),
  ...lids.filter(lid=>!prevLids.has(lid)).map(lid=>'INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES ('+esc(lid)+','+esc(sid)+','+version+',\'pending\',0,NULL,NULL,NULL,'+esc(observedAt)+') ON CONFLICT(lid) DO NOTHING'),
  'COMMIT',
 ];
 return {...rawRun(file,statements.join(';\n')+';'),snapshotId:sid,version};
}
// The production state: a populated pre-G1 history, then the numbered G1 file and its capture row at the pointer version (the G1 operation), authority d1/open generation 1.
async function g1World({history=[[['lbA','lbB'],'h1',1],[['lbA','lbB','lbC'],'h2',2],[['lbA','lbC','lbU'],'h3',3]],ledger=[],captureAt=null}={}){
 const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 sqlite(file,"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;");
 const db=d1Standin(file);
 for(const [lids,id,minute] of history){await publishOn(db,lids,id,minute);await drain(db);}
 sqlite(file,G1_TEXT);
 const v=pointer(file).version;
 sqlite(file,postG1CaptureSql(captureAt??v));
 for(const lid of ledger){const first=rows(file,'SELECT snapshot_id FROM watchlist_snapshot WHERE version=1')[0].snapshot_id;sqlite(file,"INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,next_retry_at,last_reason,resolved_by,updated_at) VALUES ('"+lid+"','"+first+"',1,'superseded',0,NULL,NULL,NULL,'"+at(0)+"');");}
 return {file,db};
}
const LEGACY=[
 {sourceKey:'lb-lbA',witnessedAt:at(-60),sourceRef:'ratings_view:lb-lbA'},
 {sourceKey:'lb-lbA',witnessedAt:at(-60),sourceRef:'ratings_view:lb-lbA'},
 {sourceKey:'tmdb-12345',witnessedAt:at(-60)},
 {sourceKey:'weird-key',witnessedAt:at(-60)},
 {sourceKey:'tmdb-999',witnessedAt:'not-a-date'},
 {sourceKey:'lb-lbOnlyLegacy',witnessedAt:null},
];
const IDENTITY=await Evidence.legacyInventoryIdentity(LEGACY);
const DIGEST=IDENTITY.digest;
// A complete v2 inventory document (legacy facts, the frozen non-legacy witnesses, bundle provenance, counts), read back through the operator's own reader.
const PLAN_DIGEST='d'.repeat(64);
async function makeInventory(legacy,{witnesses=[],excluded=[],pinnedPointerVersion=0}={}){
 const l=await Evidence.legacyInventoryIdentity(legacy),f=await Evidence.frozenWitnessIdentity(witnesses,excluded);
 assert.equal(f.ok,true);
 const counts=InventoryFormat.inventoryCounts({input:legacy.length,...l},f);
 const document={format:Inventory.INVENTORY_FORMAT,bundle:{manifestId:'fixture',frozenAt:at(0),planDigest:PLAN_DIGEST,manifestDigest:'a'.repeat(64)},legacyDigest:l.digest,counts,legacyFacts:legacy,frozen:{digest:f.digest,pinnedPointerVersion,knownKeys:f.rows.length,witnesses:f.rows,excluded:f.excluded}};
 const text=JSON.stringify(document),read=await InventoryFormat.readInventory(text);
 assert.equal(read.ok,true,read.reason);
 return {document,text,read};
}
const paramsOf=read=>({legacyFacts:read.legacyFacts,legacyDigest:read.legacyDigest,expectedLegacyDigest:read.legacyDigest,frozenWitnesses:read.frozenWitnesses,frozenExcluded:read.frozenExcluded,frozenDigest:read.frozenDigest,inventorySha256:read.inventorySha256,expectedInventorySha256:read.inventorySha256,frozenPointerVersion:read.pinnedPointerVersion,bundle:read.bundle,counts:read.counts});
const INV=await makeInventory(LEGACY);
const MANIFEST=Op.manifestSha256(),OPDIGEST=Op.operatorSha256();
const clockAt=ms=>()=>ms;
const ctxOf=()=>{const ctx={writeState:'none',bookmarks:{},batches:0,track(state){ctx.writeState=state;},readBookmark:async()=>({bookmark:'m'})};return ctx;};
const asStatement=binding=>({...binding,async batch(statements){try{return await binding.batch(statements);}catch(error){throw new D1Error('statement',String(error.message||error));}}});
const authorityOf=file=>rows(file,'SELECT mode,generation,writes FROM watchlist_authority WHERE id=1')[0];
const pins=(made,over={})=>({pointerVersion:pointer(made.file).version,generation:capability(made.file).generation,authorityGeneration:authorityOf(made.file).generation,manifestSha256:MANIFEST,operatorSha256:OPDIGEST,...paramsOf(INV.read),...over});
const run=(command,made,p,{binding=made.db,ctx=ctxOf(),clock=clockAt(NOW)}={})=>Op.execute(command,{binding,ctx,params:p,clock});
const stopped=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,500));return error;}assert.fail('expected '+reason);};
const noWrites=(made,before)=>{assert.equal(evidenceCount(made.file),before.evidence);assert.deepEqual(capability(made.file),before.capability);assert.equal(pointer(made.file).version,before.pointer);};
const snap=made=>({evidence:evidenceCount(made.file),capability:capability(made.file),pointer:pointer(made.file).version});

// ===== 1. the operator is dormant and read-only by default =====
{
 const source=fs.readFileSync('scripts/watchlist-listing-evidence-production.mjs','utf8');
 for(const [file,text] of Object.entries({worker:fs.readFileSync('src/worker.js','utf8'),build:fs.readFileSync('build.mjs','utf8')})){
  assert.ok(!/watchlist-listing-evidence-production|watchlist-listing-inventory/.test(text),file+' must not import the operator');
 }
 assert.ok(!/activateListingCapture/.test(source.replace(/\/\/.*$/gm,'')),'the capture row exists since G1: the operator never activates');
 assert.equal(Op.parseArgs(['node','op']).report.configured,false,'no target: a configuration report, no D1 access');
 const noConfig=await Op.runListingEvidenceOperation({argv:['node','op','--target','iptv','--status'],env:{}});
 assert.equal(noConfig.exit,2);assert.equal(noConfig.result.reason,'configuration');assert.equal(noConfig.result.writes,false);
 for(const bad of [['--seed'],['--target','other','--status'],['--target','iptv','--seed'],['--target','iptv','--seed','--confirm','seal'],['--target','iptv','--seed','--confirm','seed','--pointer-version','1'],['--target','iptv','--seal','--status']])assert.throws(()=>Op.parseArgs(['node','op',...bad]),error=>error instanceof OperatorStop&&error.exit===2,bad.join(' '));
 const hex='a'.repeat(64);
 const full=(command,extra=[])=>['node','op','--target','iptv','--'+command,'--confirm',command,'--inventory','i.json','--legacy-digest',hex,'--inventory-sha256',hex,'--manifest-sha256',hex,'--operator-sha256',hex,'--pointer-version','5','--generation','0','--authority-generation','1',...extra];
 assert.equal(Op.parseArgs(full('seed')).params.pointerVersion,5);assert.equal(Op.parseArgs(full('seed')).params.authorityGeneration,1);
 for(const missing of ['--inventory-sha256','--authority-generation']){const argv=full('seed');const at0=argv.indexOf(missing);argv.splice(at0,2);assert.throws(()=>Op.parseArgs(argv),error=>error.reason==='usage',missing+' is part of the envelope');}
 assert.throws(()=>Op.parseArgs(full('seed',['--captured-through','1'])),error=>error.reason==='usage','seed takes no captured-through');
 assert.throws(()=>Op.parseArgs(full('catch-up')),error=>error.reason==='usage','catch-up needs its starting prefix');
 assert.equal(Op.parseArgs(full('catch-up',['--captured-through','3'])).params.capturedThrough,3);
 assert.throws(()=>Op.parseArgs(full('seal',['--pointer-version','6'])),error=>error.reason==='usage','a repeated option is refused');
}

// ===== 2. status: read-only, counts only, parity over the pinned inventory =====
{
 const made=await g1World({ledger:['lbL']});
 const before=snap(made);
 const status=await run('status',made,{legacyFacts:LEGACY,legacyDigest:DIGEST});
 assert.equal(status.writes,false);assert.equal(status.writeState,'none');
 assert.equal(status.capabilityState,'capture_at_pointer');
 assert.equal(status.capability.generation,0);assert.equal(status.capability.capturedThrough,3);
 assert.deepEqual(status.evidence,{total:0,unknownTime:0,byKind:{}});
 assert.equal(status.retained.ledger,5);
 assert.equal(status.parity.ok,true);assert.ok(status.parity.missing>0,'nothing is seeded yet');
 assert.equal(status.manifestSha256,MANIFEST);assert.ok(status.dependencies.some(line=>line.startsWith('src/watchlist-listing-evidence.js ')),'the delivered tooling is pinned');
 assert.ok(!JSON.stringify(status).includes('lbA'),'status prints counts, never lids');
 noWrites(made,before);
 // The pin digests change with the bytes they bind.
 assert.match(MANIFEST,/^[0-9a-f]{64}$/);assert.match(OPDIGEST,/^[0-9a-f]{64}$/);
}

// ===== 3. every refusal happens before a write =====
{
 const made=await g1World({ledger:['lbL']});
 const before=snap(made);
 const must=async(command,over,reason)=>{const ctx=ctxOf();const error=await stopped(run(command,made,pins(made,over),{ctx}),reason);assert.equal(ctx.writeState,'none');assert.equal(ctx.batches,0,'no batch was sent');noWrites(made,before);return error;};
 await must('seed',{manifestSha256:'0'.repeat(64)},'manifest_sha256_mismatch');
 await must('seed',{operatorSha256:'0'.repeat(64)},'operator_sha256_mismatch');
 await must('seed',{expectedLegacyDigest:undefined},'legacy_digest_required');
 await must('seed',{expectedLegacyDigest:'0'.repeat(64)},'legacy_inventory_mismatch');
 await must('seed',{legacyFacts:undefined},'legacy_inventory_required');
 await must('seed',{pointerVersion:99},'pointer_moved');
 await must('seed',{generation:4},'generation_moved');
 await must('catch-up',{capturedThrough:3},'nothing_to_catch_up');
 await must('catch-up',{capturedThrough:1},'captured_moved');
 // The seal at the pointer with nothing seeded: the tooling's keyed parity refuses inside the preflight, before any batch.
 const refused=await must('seal',{},'refused');
 assert.equal(refused.details.reason,'parity');assert.ok(refused.details.counts.retainedMembers>0);
 // Authority, schema and sealed-state refusals come from the live facts.
 sqlite(made.file,"UPDATE watchlist_authority SET mode='epg' WHERE id=1;");
 await must('seed',{},'authority_not_d1');
 sqlite(made.file,"UPDATE watchlist_authority SET mode='d1' WHERE id=1;");
 // Bounds: a live count above the preflight bound refuses before any write.
 const keep={...Op.BOUNDS};
 Op.BOUNDS.retainedRows=1;
 await must('seed',{},'bounds_exceeded');
 Op.BOUNDS.retainedRows=keep.retainedRows;Op.BOUNDS.legacyDistinctKeys=2;
 await must('seed',{},'bounds_exceeded');
 Op.BOUNDS.legacyDistinctKeys=keep.legacyDistinctKeys;
 // A missing or partial schema is typed, never an empty evidence set.
 sqlite(made.file,'DROP TRIGGER watchlist_listing_seal_fence;');
 await must('seed',{},'schema_absent');
}
{
 const made=await g1World();
 sqlite(made.file,'DROP TABLE watchlist_listing_evidence;');
 const error=await stopped(run('seed',made,pins(made)),'schema_absent');assert.ok(error);
 const sealed=await g1World();
 sqlite(sealed.file,"UPDATE watchlist_listing_capability SET mode='sealed',generation=1 WHERE id=1;");
 await stopped(run('seed',sealed,pins(sealed,{generation:0})),'sealed');
}

// ===== 4. seed: accounting, witness order, readback, replay =====
let seededWorld=null;
{
 const made=await g1World({ledger:['lbL']});
 const before=snap(made);
 const ctx=ctxOf();
 const receipt=await run('seed',made,pins(made),{ctx});
 assert.equal(receipt.writes,true);assert.equal(receipt.writeState,'committed');
 assert.equal(receipt.result.accountingProven,true,'every per-class count is proven, never fabricated');
 assert.equal(receipt.legacyDigest,DIGEST);assert.equal(receipt.result.legacyDigest,DIGEST);
 assert.equal(receipt.result.accounting.inputDistinct,receipt.result.accounting.seeded+receipt.result.accounting.alreadyPresent,'input = seeded + already present');
 assert.equal(receipt.result.accounting.unknownPrehistory,'unobservable_not_counted_as_input');
 assert.equal(receipt.after.evidence.total,receipt.before.evidence.total+receipt.result.accounting.seeded);
 assert.equal(receipt.result.parity.missing,0,'keyed parity is zero');
 assert.equal(receipt.result.legacy.excluded.count,1,'the unresolvable legacy key is excluded with its reason in the accounting');
 assert.equal(receipt.result.legacy.degradedTime.count,1);
 assert.ok(!/lbA|lbOnlyLegacy|weird-key|tmdb-12345/.test(JSON.stringify(receipt)),'the receipt prints counts, never keys');
 assert.deepEqual(capability(made.file),before.capability,'the seed does not move the prefix');
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM film')[0].n,0,'the seed mints no Film');
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbA'),{source_key:'letterboxd:lbA',witness_kind:'legacy_fact',witnessed_at:at(-60),source_ref:'ratings_view:lb-lbA'},'a timed legacy witness comes first');
 assert.equal(evidenceOf(made.file,'letterboxd:lbB').witness_kind,'retained_member');assert.equal(evidenceOf(made.file,'letterboxd:lbB').witnessed_at,at(1));
 assert.equal(evidenceOf(made.file,'letterboxd:lbU').witnessed_at,at(3),'an unresolved current member is seeded without a Film');
 assert.equal(evidenceOf(made.file,'tmdb:999').witnessed_at,null,'a malformed legacy time keeps its key with an unknown time');
 assert.equal(evidenceOf(made.file,'letterboxd:lbOnlyLegacy').witnessed_at,null);
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbL'),{source_key:'letterboxd:lbL',witness_kind:'ledger',witnessed_at:null,source_ref:'watchlist_admission_pending'});
 assert.ok(ctx.batches>=4&&ctx.largest.statement<100*1024&&ctx.largest.statements<=1000&&ctx.largest.bytes<1024*1024,JSON.stringify(ctx.largest));
 const total=evidenceCount(made.file);
 const replay=await run('seed',made,pins(made));
 assert.equal(replay.result.accounting.seeded,0,'a replay inserts nothing');assert.equal(replay.result.accounting.alreadyPresent,total);assert.equal(evidenceCount(made.file),total);
 seededWorld=made;
}

// ===== 5. a publication between seed batches, then catch-up, seal, the database fence and a replayed seal =====
{
 const made=await g1World({ledger:['lbL']});
 let batchNo=0,injected=false;
 const hooked={...made.db,async batch(statements){
  batchNo++;
  if(batchNo===2&&!injected){injected=true;const gap=oldPublish(made.file,['lbA','lbC','lbU','lbG'],'gap',at(4));assert.equal(gap.status,0,gap.stderr);}
  return made.db.batch(statements);
 }};
 const ctx=ctxOf();
 const partial=await stopped(run('seed',made,pins(made),{binding:asStatement(hooked),ctx}),'partial');
 assert.equal(ctx.writeState,'committed');assert.ok(partial.details.evidenceAfter>=0);
 assert.equal(pointer(made.file).version,4,'the old-code publication moved the pointer');
 assert.equal(capability(made.file).captured_through,3,'and left the prefix behind');
 const staleSeed=await stopped(run('seed',made,pins(made,{pointerVersion:3})),'pointer_moved');assert.ok(staleSeed);
 const seed=await run('seed',made,pins(made));
 assert.equal(seed.result.parity.missing,0,'a fresh envelope at the new pin completes the seed (create-only, restartable)');
 assert.equal(evidenceOf(made.file,'letterboxd:lbG').witness_kind,'retained_member');
 await stopped(run('seal',made,pins(made)),'lagged');
 const caught=await run('catch-up',made,pins(made,{capturedThrough:3}));
 assert.equal(caught.after.capability.capturedThrough,4);assert.equal(caught.result.parity.missing,0);
 await stopped(run('catch-up',made,pins(made,{capturedThrough:3})),'captured_moved');
 // The seal: the digest of the SEED receipt, one fenced flip, the database fence armed.
 const sealCtx=ctxOf();
 const sealed=await run('seal',made,pins(made,{expectedLegacyDigest:seed.legacyDigest}),{ctx:sealCtx});
 assert.equal(sealed.after.capability.mode,'sealed');assert.equal(sealed.after.capability.generation,1);assert.equal(sealed.after.capabilityState,'sealed');
 assert.equal(sealCtx.batches,1,'the seal is one batch');
 const fenced=oldPublish(made.file,['lbC','lbOldOnly'],'old-restart',at(9));
 assert.notEqual(fenced.status,0);assert.match(fenced.stderr||'',/watchlist_listing_sealed_uncovered/,'the database refuses a restarted old-code publisher');
 assert.equal(pointer(made.file).version,4);assert.equal(evidenceOf(made.file,'letterboxd:lbOldOnly'),null);
 const again=await run('seal',made,pins(made,{generation:0}));
 assert.equal(again.decision,'already_sealed');assert.equal(again.writes,false,'a replayed seal is a read-only no-op');
 await stopped(run('seed',made,pins(made,{generation:1})),'sealed');
 assert.deepEqual(await Evidence.readListingEvidenceState(made.db,{expectedGeneration:1}),{state:'sealed',generation:1,capturedThrough:4,pointerVersion:4});
}

// ===== 6. lost replies: stop, never retry, reconcile read-only =====
{
 const made=await g1World({ledger:['lbL']});
 let batchNo=0;
 const lose=n=>({...made.db,async batch(statements){batchNo++;const out=await made.db.batch(statements);if(batchNo===n)throw new D1Error('write_uncertain','reply lost');return out;}});
 const ctx=ctxOf();
 const uncertain=await stopped(run('seed',made,pins(made),{binding:lose(2),ctx}),'write_uncertain');
 assert.equal(ctx.batches,2,'nothing after the lost reply was sent and nothing was retried');
 assert.ok(evidenceCount(made.file)>0,'the batch whose reply was lost did commit');
 assert.equal(uncertain.details.reason??uncertain.details.step,uncertain.details.reason?'unavailable':'seed');
 const status=await run('status',made,{legacyFacts:LEGACY,legacyDigest:DIGEST});
 assert.equal(status.writes,false);assert.ok(status.parity.missing>0,'read-only reconciliation sees a partial seed');
 const finish=await run('seed',made,pins(made));
 assert.equal(finish.result.parity.missing,0,'a new envelope completes it idempotently');
 const seal=pins(made,{expectedLegacyDigest:finish.legacyDigest});
 batchNo=0;
 const lostSeal=await stopped(run('seal',made,seal,{binding:lose(1)}),'write_uncertain');assert.ok(lostSeal);
 assert.equal(capability(made.file).mode,'sealed','the sealing batch committed although its reply was lost');
 const reconcile=await run('seal',made,{...seal,generation:0});
 assert.equal(reconcile.decision,'already_sealed','the replay reconciles read-only');
}

// ===== 7. a write-blind transport can never produce a proven receipt =====
{
 const made=await g1World();
 const blind={...made.db,async batch(statements){const out=await made.db.batch(statements);return statements.every(item=>/^\s*select\b/i.test(item.text))?out:undefined;}};
 const direct=await Evidence.seedListingEvidence(blind,{legacyFacts:LEGACY,expectedPointerVersion:pointer(made.file).version,expectedLegacyDigest:DIGEST,now:NOW});
 assert.equal(direct.ok,true);assert.equal(direct.accountingProven,false);
 assert.equal(direct.accounting.seeded,null,'no fabricated zero');assert.equal(direct.classes.retainedMembers.seeded,null);
 const other=await g1World();
 const error=await stopped(run('seed',other,pins(other),{binding:blind}),'write_uncertain');
 assert.ok(error.details.problems.includes('accounting_unproven'),JSON.stringify(error.details.problems));
}

// ===== 8. the production binding contract (strict reads, result-returning write batches, limits) =====
{
 const made=await g1World({ledger:['lbL']});
 const adapter={
  async allStrict(sql,params){return (await made.db.prepare(sql).bind(...params).all()).results;},
  async readBatch(texts){return texts.map(text=>rows(made.file,text.replace(/;\s*$/,'')));},
  async executeRenderedResults(texts){const out=await made.db.batch(texts.map(text=>({text})));return out.map(item=>({success:true,results:item.results||[]}));},
 };
 const binding=Op.strictProductionBinding(adapter);
 assert.throws(()=>binding.prepare('SELECT ?').bind('x'.repeat(200*1024)),error=>error.reason==='batch_too_large');
 assert.throws(()=>binding.prepare('SELECT 1').bind(...Array(101).fill(1)),error=>error.reason==='batch_too_large');
 await assert.rejects(binding.batch(Array(2001).fill({text:'SELECT 1'})),error=>error.reason==='batch_too_large');
 const inventoryText=INV.text;
 const common=['node','op','--target','iptv'];
 const gen=capability(made.file).generation,v=pointer(made.file).version;
 const pinArgsOf=(version,generation)=>['--inventory','inv.json','--legacy-digest',DIGEST,'--inventory-sha256',INV.read.inventorySha256,'--manifest-sha256',MANIFEST,'--operator-sha256',OPDIGEST,'--pointer-version',String(version),'--generation',String(generation),'--authority-generation',String(authorityOf(made.file).generation)];
 const pinArgs=pinArgsOf(v,gen);
 let marks=0;
 const deps={binding,bookmark:async()=>({bookmark:'bk'+(marks++)})};
 const statusRun=await Op.runListingEvidenceOperation({argv:[...common,'--status','--inventory','inv.json'],deps,clock:clockAt(NOW),readFile:()=>inventoryText});
 assert.equal(statusRun.exit,0);assert.equal(statusRun.result.writes,false);assert.equal(marks,0,'status reads no bookmark');
 const seedRun=await Op.runListingEvidenceOperation({argv:[...common,'--seed','--confirm','seed',...pinArgs],deps,clock:clockAt(NOW),readFile:()=>inventoryText});
 assert.equal(seedRun.exit,0,JSON.stringify(seedRun.result).slice(0,600));
 assert.equal(seedRun.result.writeState,'committed');assert.equal(seedRun.result.result.accountingProven,true,'the production binding returns the changes() rows');
 assert.ok(seedRun.result.bookmarkBefore&&seedRun.result.bookmarkAfter,'a recovery bookmark brackets the write');
 const badInventory=await Op.runListingEvidenceOperation({argv:[...common,'--seed','--confirm','seed',...pinArgs],deps,clock:clockAt(NOW),readFile:()=>JSON.stringify({...INV.document,legacyFacts:LEGACY.slice(0,2)})});
 assert.equal(badInventory.exit,3);assert.equal(badInventory.result.reason,'inventory_digest_mismatch');assert.equal(badInventory.result.writeState,'none');
 const wrongPin=await Op.runListingEvidenceOperation({argv:[...common,'--seed','--confirm','seed',...pinArgsOf(99,0)],deps,clock:clockAt(NOW),readFile:()=>inventoryText});
 assert.equal(wrongPin.result.reason,'pointer_moved');assert.equal(wrongPin.result.writeState,'none');
}

// ===== 9. the legacy inventory freeze: one definition, a pinned digest, outside the plan digest =====
{
 const iso='2026-12-10T08:00:00.000Z';
 const documents={links:{},records:[{factKey:'lb-lbA',record:{watchlist:{observedAt:at(-60)}}},{factKey:'lb-lbA2',record:{watchlist:true}},{factKey:'tmdb-77',record:{watchlist:{observedAt:'garbled'}}},{factKey:'lb-lbNo',record:{}}],claims:[],filmsListScan:null,diaryHistory:null,conflicts:null,reassignments:null,watchlist:{pointer:null,snapshots:[],members:[],changes:[],ledger:[]}};
 const pins=[];for(const [key,value] of Object.entries(documents))pins.push({key,sha256:await sectionDigest(value??null)});
 const bundle={manifest:{id:'air-901-fixture',complete:true,frozenAt:iso,documents:pins},documents};
 const plain=await planPersonalBaseline(bundle);
 const withInventory=await planPersonalBaseline(bundle,{legacyInventory:true});
 assert.equal(plain.legacyInventory,undefined);assert.equal(withInventory.digest,plain.digest,'the plan digest and accounting are unchanged');
 const inventory=await Inventory.buildInventory(bundle);
 assert.equal(inventory.format,Inventory.INVENTORY_FORMAT);assert.equal(inventory.legacyFacts.length,3,'only records with a watchlist fact are inventory');
 assert.equal(inventory.counts.degradedTime,1);assert.equal(inventory.bundle.planDigest,plain.digest);
 const text=JSON.stringify(inventory);
 const read=await Inventory.readInventory(text);assert.equal(read.ok,true);assert.equal(read.legacyDigest,inventory.legacyDigest);
 assert.equal((await Inventory.readInventory(JSON.stringify({...inventory,legacyFacts:inventory.legacyFacts.slice(1)}))).reason,'inventory_digest_mismatch');
 assert.equal((await Inventory.readInventory(JSON.stringify({...inventory,format:'x'}))).reason,'inventory_shape');
 assert.equal((await Inventory.readInventory('{')).reason,'inventory_unreadable');
 const file=path.join(root,'bundle.json');fs.writeFileSync(file,JSON.stringify(bundle));
 const cli=spawnSync(process.execPath,['scripts/watchlist-listing-inventory.mjs',file],{encoding:'utf8'});
 assert.equal(cli.status,0,cli.stderr);assert.equal(JSON.parse(cli.stdout).legacyDigest,inventory.legacyDigest);
 assert.ok(JSON.parse(cli.stdout).frozen&&JSON.parse(cli.stdout).inventorySha256===read.inventorySha256,'the CLI prints the whole acceptance set and the pin the operator recomputes');
 assert.equal(spawnSync(process.execPath,['scripts/watchlist-listing-inventory.mjs'],{encoding:'utf8'}).status,2);
}

// ===== 10. bounded execution at scale (offline fixture; production counts are NOT measured here) =====
{
 const SNAPSHOTS=40,MEMBERS=1000,LEDGER=8000,LEGACY_KEYS=20000,FROZEN_KEYS=20000,CAPTURED_AT=35;
 const file=path.join(root,'scale.sqlite');fs.copyFileSync(base,file);
 sqlite(file,"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;");
 const lines=['BEGIN'];
 for(let v=1;v<=SNAPSHOTS;v++){
  const sid='scale-'+v,observed=at(v);
  lines.push("INSERT INTO watchlist_staging (snapshot_id, attempt_id, run_id, slot_key, expected_count, expected_sha256, started_at) VALUES ("+esc(sid)+","+esc(sid)+",NULL,NULL,"+MEMBERS+","+esc('c'.repeat(64))+","+esc(observed)+")");
  // a sliding window of lids: each snapshot adds 25 and drops 25, so there are added and removed change rows
  const first=(v-1)*25;
  lines.push("WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<"+(MEMBERS-1)+") INSERT INTO watchlist_member (snapshot_id, ordinal, lid, title, year, url) SELECT "+esc(sid)+", i, 'sc'||("+first+"+i), 'Film', 2001, 'https://letterboxd.com/film/x/' FROM n");
  lines.push("INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key, run_id) VALUES ("+esc(sid)+","+v+","+esc('scan'+v)+","+esc(observed)+","+esc(observed)+","+MEMBERS+","+esc('c'.repeat(64))+","+(v-1)+",NULL,NULL)");
  lines.push("WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<24) INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) SELECT "+esc(sid)+", 'added', 'sc'||("+first+"+"+(MEMBERS-25)+"+i), "+(MEMBERS-25)+"+i, NULL FROM n");
  lines.push("WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<24) INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) SELECT "+esc(sid)+", 'removed', 'sc'||("+first+"-25+i), NULL, i FROM n"+(v===1?" WHERE 0":""));
  // the pointer moves one version at a time, as the promotion batch does (a jump is refused by the regress trigger)
  lines.push("UPDATE watchlist_current SET version="+v+", snapshot_id="+esc(sid)+", list_sha256="+esc('c'.repeat(64))+", film_count="+MEMBERS+", last_success_at="+esc(observed)+", last_attempt_at="+esc(observed)+", last_attempt_outcome='committed', revision=revision+1, updated_at="+esc(observed)+" WHERE id=1 AND version="+(v-1));
 }
 lines.push("WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<"+(LEDGER-1)+") INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) SELECT 'led'||i, 'scale-1', 1, CASE i%4 WHEN 0 THEN 'pending' WHEN 1 THEN 'resolved' WHEN 2 THEN 'superseded' ELSE 'terminal' END, 0, NULL, NULL, NULL, "+esc(at(0))+" FROM n");
 lines.push('COMMIT');
 sqlite(file,lines.join(';\n')+';');
 sqlite(file,G1_TEXT);sqlite(file,postG1CaptureSql(CAPTURED_AT));
 const db=d1Standin(file);
 const legacy=Array.from({length:LEGACY_KEYS},(_,i)=>({sourceKey:i%2?'lb-sc'+i:'tmdb-'+(100000+i),witnessedAt:i%7===0?null:at(-i%500),sourceRef:'ratings_view:'+i}));
 const frozenRows=Array.from({length:FROZEN_KEYS},(_,i)=>i%3===0?{key:'letterboxd:fz'+i,witnessKind:'ledger',witnessedAt:null,sourceRef:'watchlist_admission_pending'}:{key:'letterboxd:fz'+i,witnessKind:'retained_member',witnessedAt:i%3===1?at(-i%500):null,sourceRef:'frozen-'+(i%40)});
 const scale=await makeInventory(legacy,{witnesses:frozenRows,pinnedPointerVersion:SNAPSHOTS});
 const made={file,db},ctx=ctxOf();
 const started=Date.now();
 const sizes={statements:0,bytes:0};
 const metered={...db,async batch(statements){sizes.statements=Math.max(sizes.statements,statements.length);sizes.bytes=Math.max(sizes.bytes,statements.reduce((sum,item)=>sum+Buffer.byteLength(item.text,'utf8'),0));return db.batch(statements);}};
 const p=pins(made,paramsOf(scale.read));
 const retainedRows=rows(file,'SELECT (SELECT COUNT(*) FROM watchlist_member)+(SELECT COUNT(*) FROM watchlist_change) AS n')[0].n;
 assert.ok(retainedRows<=Op.BOUNDS.retainedRows&&LEDGER<=Op.BOUNDS.ledgerRows&&LEGACY_KEYS<=Op.BOUNDS.legacyDistinctKeys&&FROZEN_KEYS<=Op.BOUNDS.frozenWitnesses,'the fixture exercises sizes inside every bound');
 const receipt=await run('seed',made,p,{binding:metered,ctx});
 const seedMs=Date.now()-started;
 assert.equal(receipt.result.parity.missing,0,'zero missing keys at scale');assert.equal(receipt.result.parity.counts.frozen,0);
 assert.equal(receipt.result.accounting.reconciled,true);assert.equal(receipt.result.accounting.inputDistinct,receipt.result.accounting.seeded+receipt.result.accounting.alreadyPresent);
 assert.equal(receipt.after.evidence.total,receipt.result.accounting.seeded);
 assert.equal(receipt.result.classes.frozen.seeded,FROZEN_KEYS);
 assert.ok(ctx.largest.statement<100*1024,'every statement is far below the 100 KiB D1 limit');
 assert.ok(sizes.statements<=1000&&sizes.bytes<1024*1024,'every batch stays under the transport defaults (1000 statements, 1 MiB): '+JSON.stringify(sizes));
 assert.ok(ctx.batches>=(LEGACY_KEYS+FROZEN_KEYS)/200,'witness rows go in bounded batches of at most 200 rows');
 // The catch-up from the lagging prefix and the seal run the same set-based statements over the same tables (one fenced batch each).
 const catchCtx=ctxOf(),catchStarted=Date.now();
 const caught=await run('catch-up',made,{...p,capturedThrough:CAPTURED_AT},{ctx:catchCtx});
 const catchMs=Date.now()-catchStarted;
 assert.equal(caught.after.capability.capturedThrough,SNAPSHOTS);assert.equal(catchCtx.batches,1,'the catch-up is one batch');assert.equal(caught.result.parity.missing,0);
 const sealStarted=Date.now(),sealCtx=ctxOf();
 const sealed=await run('seal',made,p,{ctx:sealCtx});
 const sealMs=Date.now()-sealStarted;
 assert.equal(sealed.after.capabilityState,'sealed');assert.equal(sealCtx.batches,1,'the seal is one batch');
 console.log('watchlist-listing-operator scale: '+SNAPSHOTS+' snapshots x '+MEMBERS+' members, '+rows(file,'SELECT COUNT(*) AS n FROM watchlist_change')[0].n+' changes, '+LEDGER+' ledger rows, '+LEGACY_KEYS+' legacy facts, '+FROZEN_KEYS+' frozen witnesses -> '+receipt.after.evidence.total+' evidence rows; seed '+seedMs+' ms in '+ctx.batches+' write batches (largest '+ctx.largest.statements+' statements, '+ctx.largest.bytes+' bytes, statement '+ctx.largest.statement+' bytes); catch-up '+catchMs+' ms (1 batch); seal '+sealMs+' ms (parity + 1 batch)');
}
// ===== 11. the approved envelope is asserted by EVERY write batch (authority, pointer, capability), never freshly adopted =====
const isWrite=statements=>statements.some(item=>!/^\s*select\b/i.test(item.text));
// A binding that runs `before(k)` / `after(k)` around the k-th WRITE batch (1-based); a rejected batch is a statement-class rejection, as the transport proves it.
const hook=(made,{before=()=>{},after=()=>{}}={})=>{let n=0;return asStatement({...made.db,async batch(statements){const write=isWrite(statements);const k=write?++n:0;if(write)before(k,statements);const out=await made.db.batch(statements);if(write)after(k,statements);return out;}});};
{
 // the authority generation moves after the final preflight: the FIRST (legacy witness) batch must not commit
 const a=await g1World({ledger:['lbL']});
 const ctxA=ctxOf();
 await stopped(run('seed',a,pins(a),{binding:hook(a,{before:k=>{if(k===1)sqlite(a.file,'UPDATE watchlist_authority SET generation=generation+1 WHERE id=1;');}}),ctx:ctxA}),'refused');
 assert.equal(evidenceCount(a.file),0,'no witness committed outside the approved authority generation');assert.equal(ctxA.writeState,'none');
 // the pointer moves (an old-code publication) after the final preflight: the legacy witnesses of the first batch must not commit either
 const b=await g1World({ledger:['lbL']});
 await stopped(run('seed',b,pins(b),{binding:hook(b,{before:k=>{if(k===1){const gap=oldPublish(b.file,['lbA','lbC','lbU','lbG'],'gap0',at(4));assert.equal(gap.status,0,gap.stderr);}}})}),'refused');
 assert.equal(evidenceCount(b.file),0,'a moved pointer aborts the legacy batch: no witness lands out of envelope');
 // writes held between batches: the next batch aborts, the earlier one is what it was
 const c=await g1World({ledger:['lbL']});
 let afterFirst=null;
 const heldRun=await stopped(run('seed',c,pins(c),{binding:hook(c,{after:k=>{if(k===1){afterFirst=evidenceCount(c.file);sqlite(c.file,"UPDATE watchlist_authority SET writes='held' WHERE id=1;");}}})}),'partial');
 assert.ok(heldRun);assert.equal(evidenceCount(c.file),afterFirst,'nothing landed after the authority was held');
 // a seal landing mid-seed (capability generation and mode move): the next batch aborts
 const d=await g1World({ledger:['lbL']});
 let afterThird=null;
 await stopped(run('seed',d,pins(d),{binding:hook(d,{after:k=>{if(k===3){afterThird=evidenceCount(d.file);sqlite(d.file,"UPDATE watchlist_listing_capability SET mode='sealed',generation=generation+1 WHERE id=1;");}}})}),'partial');
 assert.equal(evidenceCount(d.file),afterThird);
 // every write batch of a seed carries the three guards (a structural check of the sent SQL)
 const e=await g1World({ledger:['lbL']});
 const sent=[];
 await run('seed',e,pins(e),{binding:hook(e,{before:(k,statements)=>sent.push(statements.map(item=>item.text))})});
 assert.ok(sent.length>=4);
 for(const batch of sent){
  const text=batch.join('\n');
  assert.match(text,/watchlist_listing_capability WHERE id=1 AND mode='capture' AND generation=0 AND captured_through=3/);
  assert.match(text,/FROM watchlist_current WHERE id=1 AND version=3/);
  assert.match(text,/FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=1/);
 }
 // the preflight itself refuses a held or moved authority and an incoherent pin
 const f=await g1World();
 sqlite(f.file,"UPDATE watchlist_authority SET writes='held' WHERE id=1;");
 await stopped(run('seed',f,pins(f)),'authority_held');
 sqlite(f.file,"UPDATE watchlist_authority SET writes='open' WHERE id=1;");
 await stopped(run('seed',f,pins(f,{authorityGeneration:7})),'authority_moved');
}

// ===== 12. no false positive accounting or parity acceptance =====
{
 // positional, in-range counts only: every malformed shape reads as UNPROVEN, never as zero and never as a scan of arbitrary rows
 const shapes={
  shortAnswer:(item,index,total)=>index===0?null:item,
  misplaced:(item,index,total,text)=>text===CHANGED_SQL?{results:[]}:{results:[{changed:7}]},
  fractional:(item,index,total,text)=>text===CHANGED_SQL?{results:[{changed:1.5}]}:item,
  negative:(item,index,total,text)=>text===CHANGED_SQL?{results:[{changed:-1}]}:item,
  moreThanAttempted:(item,index,total,text)=>/INSERT INTO watchlist_listing_evidence .* VALUES/.test(text)?item:text===CHANGED_SQL?{results:[{changed:999}]}:item,
 };
 var CHANGED_SQL='SELECT changes() AS changed';
 for(const [name,shape] of Object.entries(shapes)){
  const made=await g1World();
  const warped={...made.db,async batch(statements){const out=await made.db.batch(statements);if(!isWrite(statements))return out;const list=name==='shortAnswer'?out.slice(1):out.map((item,index)=>shape(item,index,out.length,statements[index].text));return list;}};
  const direct=await Evidence.seedListingEvidence(warped,{legacyFacts:LEGACY,expectedPointerVersion:pointer(made.file).version,expectedLegacyDigest:DIGEST,expectedGeneration:0,now:NOW});
  assert.equal(direct.ok,true,name);assert.equal(direct.accountingProven,false,name+' must read as unproven');assert.equal(direct.accounting.seeded,null,name);assert.equal(direct.classes.retainedMembers.seeded,null,name);
 }
 // the count of a conflicting insert is what the database reports, never the number of rows attempted
 const dup=await g1World({ledger:['lbL']});
 const ctxD=ctxOf();
 const seen=hook(dup,{before:k=>{if(k===1)sqlite(dup.file,"INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) VALUES ('letterboxd:lbA','ledger',NULL,'concurrent');");}});
 const duplicate=await stopped(run('seed',dup,pins(dup),{binding:seen,ctx:ctxD}),'write_uncertain');
 assert.ok(duplicate.details.problems.some(item=>item.startsWith('accounting_unreconciled')),JSON.stringify(duplicate.details.problems));
 assert.equal(ctxD.writeState,'unknown','a run that did not reconcile is never a committed PASS');
 const dupDirect=await g1World();
 const concurrent=await Evidence.seedListingEvidence(hook(dupDirect,{before:k=>{if(k===1)sqlite(dupDirect.file,"INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) VALUES ('letterboxd:lbA','ledger',NULL,'concurrent');");}}),{legacyFacts:LEGACY,expectedPointerVersion:pointer(dupDirect.file).version,expectedLegacyDigest:DIGEST,expectedGeneration:0,now:NOW});
 assert.equal(concurrent.accountingProven,true);
 assert.equal(concurrent.legacy.seeded,rows(dupDirect.file,"SELECT COUNT(*) AS n FROM watchlist_listing_evidence WHERE witness_kind='legacy_fact'")[0].n,'legacy.seeded is the database-reported count');
 assert.equal(concurrent.accounting.reconciled,false);
 // a parity read that fails is never an acceptance
 const blindParity=await g1World();
 const noParity={...blindParity.db,prepare(sql){if(/COUNT\(DISTINCT/.test(sql))throw new Error('parity read failed');return blindParity.db.prepare(sql);}};
 const unreadable=await stopped(run('seed',blindParity,pins(blindParity),{binding:noParity}),'write_uncertain');
 assert.ok(unreadable.details.problems.includes('parity_unreadable'),JSON.stringify(unreadable.details.problems));
 // a replayed seal is never accepted on the generation alone: a lagged sealed capability, a missing parity and an unpinned inventory each stop
 const lagged=await g1World({captureAt:2});
 sqlite(lagged.file,"UPDATE watchlist_listing_capability SET mode='sealed',generation=1 WHERE id=1;");
 await stopped(run('seal',lagged,pins(lagged,{generation:0})),'sealed_lagged');
 const emptySealed=await g1World();
 sqlite(emptySealed.file,"UPDATE watchlist_listing_capability SET mode='sealed',generation=1 WHERE id=1;");
 await stopped(run('seal',emptySealed,pins(emptySealed,{generation:0})),'sealed_unverified');
 // the pointer moves after the last batch, before the readback: complete for the pin, stale for the live version, never a PASS
 const late=await g1World({ledger:['lbL']});
 const moved=await stopped(run('seed',late,pins(late),{binding:hook(late,{after:(k,statements)=>{if(statements.some(item=>/'ledger',NULL,'watchlist_admission_pending'.*first_seen_version<=/.test(item.text))){const gap=oldPublish(late.file,['lbA','lbC','lbU','lbG'],'late',at(5));assert.equal(gap.status,0,gap.stderr);}}})}),'partial');
 assert.equal(moved.details.reason,'pointer_moved_after_commit');
 // the same after a catch-up
 const behind=await g1World({captureAt:2});
 const seeded=await run('seed',behind,pins(behind));assert.equal(seeded.result.parity.missing,0);
 const caught=await stopped(run('catch-up',behind,pins(behind,{capturedThrough:2}),{binding:hook(behind,{after:k=>{if(k===1){const gap=oldPublish(behind.file,['lbA','lbC','lbU','lbG'],'late2',at(6));assert.equal(gap.status,0,gap.stderr);}}})}),'partial');
 assert.equal(caught.details.reason,'pointer_moved_after_commit');
}

// ===== 13. frozen witness completeness: freeze -> prune -> seed / seal, with the whole acceptance set bound to the executable input =====
const bundleFrom=async file=>{
 const documents={links:{},records:[],claims:[],filmsListScan:null,diaryHistory:null,conflicts:null,reassignments:null,
  watchlist:{pointer:{snapshotId:pointer(file).snapshot_id,version:pointer(file).version},
   snapshots:rows(file,'SELECT snapshot_id AS snapshotId, version, observed_at AS observedAt FROM watchlist_snapshot ORDER BY version'),
   members:rows(file,'SELECT snapshot_id AS snapshotId, lid FROM watchlist_member ORDER BY snapshot_id, lid'),
   changes:rows(file,'SELECT snapshot_id AS snapshotId, kind, lid FROM watchlist_change ORDER BY snapshot_id, kind, lid'),
   ledger:rows(file,'SELECT lid, state, first_seen_version AS firstSeenVersion FROM watchlist_admission_pending ORDER BY lid')}};
 const sections=[];for(const [key,value] of Object.entries(documents))sections.push({key,sha256:await sectionDigest(value??null)});
 return {manifest:{id:'air-901-freeze',complete:true,frozenAt:at(10),documents:sections},documents};
};
// Retention of the retained tables (members, changes, effects) plus the cleanup of the ledger row of a key that no retained table names any more.
const prune=(file,versions)=>{sqlite(file,"DELETE FROM watchlist_admission_pending WHERE lid='lbX';");for(const v of versions){const sid=rows(file,'SELECT snapshot_id FROM watchlist_snapshot WHERE version='+v)[0].snapshot_id;sqlite(file,"DELETE FROM watchlist_effect WHERE snapshot_id='"+sid+"'; DELETE FROM watchlist_change WHERE snapshot_id='"+sid+"'; DELETE FROM watchlist_member WHERE snapshot_id='"+sid+"';");}};
const FROZEN_HISTORY=[[['lbX','lbA'],'f1',1],[['lbA','lbB'],'f2',2],[['lbA','lbB','lbC'],'f3',3]];
{
 // the freeze from the live state, then retention prunes the two oldest snapshots, then the seed
 const made=await g1World({history:FROZEN_HISTORY,ledger:[]});
 const frozenInventory=await Inventory.buildInventory(await bundleFrom(made.file));
 assert.ok(frozenInventory.frozen.witnesses.some(row=>row.key==='letterboxd:lbX'),'the freeze knows the key that retention is about to prune');
 prune(made.file,[1,2]);
 assert.equal(rows(made.file,"SELECT COUNT(*) AS n FROM watchlist_member WHERE lid='lbX'")[0].n+rows(made.file,"SELECT COUNT(*) AS n FROM watchlist_change WHERE lid='lbX'")[0].n,0,'lbX is gone from every live retained table');
 const read=await InventoryFormat.readInventory(JSON.stringify(frozenInventory));assert.equal(read.ok,true,read.reason);
 const frozenPins=over=>pins(made,{...paramsOf(read),...over});
 // without the frozen witnesses the live parity could never discover it (the gap this contract closes)
 const bare=await g1World({history:FROZEN_HISTORY});prune(bare.file,[1,2]);
 const bareSeed=await run('seed',bare,pins(bare));
 assert.equal(evidenceOf(bare.file,'letterboxd:lbX'),null,'a live-only seed cannot cover a pruned witness');
 assert.equal(bareSeed.result.parity.missing,0,'and its live parity reads complete: exactly why the frozen inventory is part of the acceptance set');
 // with them: covered, with the FROZEN time (never invented)
 const receipt=await run('seed',made,frozenPins());
 assert.equal(receipt.result.accountingProven,true);assert.equal(receipt.result.accounting.reconciled,true);assert.equal(receipt.result.parity.counts.frozen,0);assert.equal(receipt.result.parity.missing,0);
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbX'),{source_key:'letterboxd:lbX',witness_kind:'retained_member',witnessed_at:at(1),source_ref:rows(made.file,'SELECT snapshot_id FROM watchlist_snapshot WHERE version=1')[0].snapshot_id});
 assert.ok(!JSON.stringify(receipt).includes('lbX'),'receipts print counts, never keys');
 assert.equal(receipt.result.frozen.witnesses,frozenInventory.counts.frozenWitnesses);
 // freeze -> prune -> seal: the seal re-asserts the frozen parity; a frozen key that is not covered refuses, nothing is written
 const gap=await g1World({history:FROZEN_HISTORY});prune(gap.file,[1,2]);
 await run('seed',gap,pins(gap));
 const refusedSeal=await stopped(run('seal',gap,{...pins(gap),...paramsOf(read)}),'refused');
 assert.ok(refusedSeal.details.counts.frozen>0,'the sealed capability cannot certify a frozen witness that was never covered');assert.equal(capability(gap.file).mode,'capture');
 const sealed=await run('seal',made,frozenPins({expectedLegacyDigest:receipt.legacyDigest}));
 assert.equal(sealed.after.capabilityState,'sealed');assert.equal(sealed.result.parity.counts.frozen,0);assert.equal(sealed.inventorySha256,read.inventorySha256);
 // the reviewed file is bound whole: any change to its content, counts or provenance refuses before a read or a write
 const tamper=async(mutate,reason)=>{const doc=JSON.parse(JSON.stringify(frozenInventory));mutate(doc);assert.equal((await InventoryFormat.readInventory(JSON.stringify(doc))).reason,reason);};
 await tamper(doc=>{doc.frozen.witnesses=doc.frozen.witnesses.filter(row=>row.key!=='letterboxd:lbX');},'inventory_digest_mismatch');
 await tamper(doc=>{doc.counts.frozenWitnesses+=1;},'inventory_counts_mismatch');
 await tamper(doc=>{doc.bundle.planDigest='nope';},'inventory_shape');
 await tamper(doc=>{delete doc.frozen;},'inventory_shape');
 await tamper(doc=>{doc.bundle.manifestDigest='nope';},'inventory_shape');
 await tamper(doc=>{doc.extra={displayed:'not bound'};},'inventory_shape');
 await tamper(doc=>{doc.frozen.note='not bound';},'inventory_shape');
 await tamper(doc=>{doc.degradedTime=['letterboxd:forged'];},'inventory_shape');
 await tamper(doc=>{doc.frozen.knownKeys+=1;},'inventory_digest_mismatch');
 await tamper(doc=>{doc.inventorySha256='0'.repeat(64);},'inventory_digest_mismatch');
 // shared freeze provenance: the SAME plan with different freeze receipts in the manifest has a different manifest digest, hence a different inventory pin
 const baseBundle=await bundleFrom(made.file);
 const receipted={...baseBundle,manifest:{...baseBundle.manifest,freeze:{operator:'a',at:at(11)}}};
 const otherReceipt={...baseBundle,manifest:{...baseBundle.manifest,freeze:{operator:'b',at:at(12)}}};
 const planA=await planPersonalBaseline(receipted),planB=await planPersonalBaseline(otherReceipt);
 assert.equal(planA.digest,planB.digest,'the plan digest alone does not bind the freeze provenance');
 const invA=await Inventory.buildInventory(receipted),invB=await Inventory.buildInventory(otherReceipt);
 assert.notEqual(invA.bundle.manifestDigest,invB.bundle.manifestDigest);assert.notEqual(invA.inventorySha256,invB.inventorySha256,'the manifest digest is inside the pin');
 // the ONE shared definition of AIR-902 (`manifestDigest(bundle)` of src/personal-baseline-freeze.js, whole-manifest canonical SHA-256) over a manifest carrying a realistic `freeze` provenance
 const realistic=m=>({...baseBundle,manifest:{...baseBundle.manifest,freeze:{version:1,authority:{ratings:{},claims:{},watchlist:{version:3}},inventory:{claims:{trusted:0}},rowSets:{a:'0'.repeat(64)},documents:[],recordDocuments:0,absent:[],claims:0,watchlist:{pointer:null},...m}}});
 const fa=realistic({recordDocuments:1}),fb=realistic({recordDocuments:2});
 const dA=(await Inventory.buildInventory(fa)).bundle.manifestDigest,dB=(await Inventory.buildInventory(fb)).bundle.manifestDigest;
 assert.equal(dA,await FreezeModule.manifestDigest(fa),'the same definition as the AIR-902 freeze export');
 assert.equal(dB,await FreezeModule.manifestDigest(fb));assert.notEqual(dA,dB,'a changed freeze receipt with an unchanged plan changes the pin');
 assert.equal((await planPersonalBaseline(fa)).digest,(await planPersonalBaseline(fb)).digest);
 assert.equal(invA.bundle.manifestDigest,await sectionDigest(receipted.manifest),'the whole-manifest canonical digest');
 const extra={...baseBundle,manifest:{...baseBundle.manifest,note:'extra',freeze:{operator:'a',at:at(11)}}};
 assert.notEqual((await Inventory.buildInventory(extra)).bundle.manifestDigest,invA.bundle.manifestDigest,'the whole manifest is bound, an extra property included');
 await assert.rejects(()=>Inventory.buildInventory(otherReceipt,{expectedManifestDigest:invA.bundle.manifestDigest}),error=>error.code==='manifest_digest_pin_mismatch');
 assert.equal((await Inventory.buildInventory(receipted,{expectedManifestDigest:invA.bundle.manifestDigest})).inventorySha256,invA.inventorySha256);
 const readA=await InventoryFormat.readInventory(JSON.stringify(invA));assert.equal(readA.ok,true);assert.match(readA.fileSha256,/^[0-9a-f]{64}$/);
 const resealed=JSON.parse(JSON.stringify(frozenInventory));resealed.bundle.manifestId='another-freeze';delete resealed.inventorySha256;
 const other=await InventoryFormat.readInventory(JSON.stringify(resealed));assert.equal(other.ok,true);assert.notEqual(other.inventorySha256,read.inventorySha256,'the provenance is inside the pin');
 const fresh=await g1World({history:FROZEN_HISTORY});prune(fresh.file,[1,2]);
 const before=snap(fresh);
 await stopped(run('seed',fresh,{...pins(fresh),...paramsOf(read),expectedInventorySha256:other.inventorySha256}),'inventory_sha256_mismatch');noWrites(fresh,before);
 await stopped(run('seed',fresh,{...pins(fresh),...paramsOf(read),frozenPointerVersion:99}),'inventory_ahead_of_live');noWrites(fresh,before);
 // a frozen inventory with untimed frozen witnesses keeps their time NULL
 const untimed=await makeInventory(LEGACY,{witnesses:[{key:'letterboxd:lbU2',witnessKind:'retained_member',witnessedAt:null,sourceRef:'frozen-untimed'},{key:'letterboxd:lbT2',witnessKind:'ledger',witnessedAt:null,sourceRef:'watchlist_admission_pending'},{key:'letterboxd:lbT3',witnessKind:'retained_member',witnessedAt:at(2),sourceRef:'frozen-timed'}],pinnedPointerVersion:3});
 const world=await g1World();
 const out=await run('seed',world,pins(world,paramsOf(untimed.read)));
 assert.equal(evidenceOf(world.file,'letterboxd:lbU2').witnessed_at,null);assert.equal(evidenceOf(world.file,'letterboxd:lbT2').witness_kind,'ledger');assert.equal(evidenceOf(world.file,'letterboxd:lbT3').witnessed_at,at(2));assert.equal(out.result.classes.frozen.seeded,3);
}

// ===== 14. bounds hold for every write command, and the pre-send freshness holds after the bookmark and the final read =====
{
 const keep={...Op.BOUNDS};
 const seeded=await g1World({ledger:['lbL']});await run('seed',seeded,pins(seeded));
 Op.BOUNDS.retainedRows=1;
 const before=snap(seeded);
 const ctxS=ctxOf();await stopped(run('seal',seeded,pins(seeded),{ctx:ctxS}),'bounds_exceeded');assert.equal(ctxS.batches,0);noWrites(seeded,before);
 Op.BOUNDS.retainedRows=keep.retainedRows;
 const behind=await g1World({captureAt:2});await run('seed',behind,pins(behind));
 Op.BOUNDS.ledgerRows=0;
 const behindBefore=snap(behind);
 await stopped(run('catch-up',behind,pins(behind,{capturedThrough:2})),'bounds_exceeded');noWrites(behind,behindBefore);
 Op.BOUNDS.ledgerRows=keep.ledgerRows;
 const withFrozen=await makeInventory(LEGACY,{witnesses:[{key:'letterboxd:zz1',witnessKind:'ledger',witnessedAt:null,sourceRef:'watchlist_admission_pending'}]});
 Op.BOUNDS.frozenWitnesses=0;
 const world=await g1World();const worldBefore=snap(world);
 await stopped(run('seed',world,pins(world,paramsOf(withFrozen.read))),'bounds_exceeded');noWrites(world,worldBefore);
 Op.BOUNDS.frozenWitnesses=keep.frozenWitnesses;
 assert.deepEqual(Op.BOUNDS,keep);
 // the freshness is checked at the FIRST WRITE SEND, after the module's own inventory reads (class scans, existing-key lookups): a clock that advances DURING those reads stops the
 // send, nothing is written
 const slow=await g1World();
 let late=false;
 const ctxL=ctxOf();
 const slowDb={...slow.db,prepare(sql){if(/SELECT DISTINCT/.test(sql))late=true;return slow.db.prepare(sql);}};
 const slowBefore=snap(slow);
 const staleStop=await stopped(Op.execute('seed',{binding:slowDb,ctx:ctxL,params:pins(slow),clock:()=>NOW+(late?6*60000:0)}),'preflight_stale');
 assert.equal(staleStop.details.reason,'preflight_stale');
 assert.equal(ctxL.batches,0);noWrites(slow,slowBefore);
 // a slow bookmark alone no longer stops a send whose observation is fresh at the first write (the observation is the final reread)
 const bm=await g1World();let slowMark=false;
 const ctxB=ctxOf();ctxB.readBookmark=async()=>{slowMark=true;return {bookmark:'slow'};};
 const ok=await Op.execute('seed',{binding:bm.db,ctx:ctxB,params:pins(bm),clock:()=>NOW+(slowMark?6*60000:0)});
 assert.equal(ok.writes,true);
 // later batches keep the atomic pins and are never stopped by wall-clock: the clock jumps after the first send
 const multi=await g1World();let sent=0;
 const ctxM=ctxOf();
 const counting={...multi.db,async batch(statements){if(isWrite(statements))sent++;return multi.db.batch(statements);}};
 const done=await Op.execute('seed',{binding:counting,ctx:ctxM,params:pins(multi),clock:()=>NOW+(sent>0?30*60000:0)});
 assert.equal(done.writes,true);assert.ok(ctxM.batches>1,'a multi-batch seed is not bounded by a blanket wall clock');
 // an operation budget breach is proven and stops BEFORE the next send
 const budgetCtx={writeState:'none',batches:0,track(state){budgetCtx.writeState=state;}};
 budgetCtx.gate=sentSoFar=>{if(sentSoFar>=2)throw new OperatorStop('budget_exceeded',3,{batches:sentSoFar});};
 const sink=Op.trackBatches({prepare:sql=>({sql}),async batch(){return [];}},budgetCtx);
 const w=[{text:"INSERT INTO t VALUES (1)"}];
 await sink.batch(w);await sink.batch(w);
 await assert.rejects(()=>sink.batch(w),error=>error.reason==='budget_exceeded');
 assert.equal(budgetCtx.batches,2,'the refused batch was never sent');assert.equal(budgetCtx.writeState,'committed');
}

// ===== 16. the sealed readback is ONE coherent observation: joined and separate pointer reads agree, the state is observed again after the parity read =====
{
 const lie=(made,tweak)=>{
  const wrap=(stmt,sql)=>({bind:(...a)=>{const b=stmt.bind(...a);return {text:b.text,async first(){const r=await b.first();return tweak(sql,r?[r]:[])[0]??null;},async all(){const r=await b.all();return {results:tweak(sql,r.results)};}};}});
  return {...made.db,prepare:sql=>{const st=made.db.prepare(sql);const w=wrap(st,sql);return {bind:w.bind,first:()=>w.bind().first(),all:()=>w.bind().all()};}};
 };
 const sealedWorld=async()=>{
  const made=await g1World();
  const seed=await run('seed',made,pins(made));
  await run('seal',made,pins(made,{expectedLegacyDigest:seed.legacyDigest}));
  return made;
 };
 const JOINED=/FROM watchlist_listing_capability c JOIN watchlist_current/;
 const POINTER=/FROM watchlist_current WHERE id = 1/;
 const replayPins=made=>pins(made,{generation:0,pointerVersion:pointer(made.file).version});
 // separate pointer read V, joined read V+1: a mixed state is never a PASS (replay)
 const mixed=await sealedWorld();
 await stopped(run('seal',mixed,replayPins(mixed),{binding:lie(mixed,(sql,rows)=>JOINED.test(sql)?rows.map(r=>({...r,pointer_version:r.pointer_version+1,captured_through:r.captured_through+1})):rows)}),'state_incoherent');
 // the state moves between the state read and the readback after the parity read: natural advancement with sealed coverage is accepted ...
 const advance=await sealedWorld();
 let afterParity=false;
 const advancing=lie(advance,(sql,rows)=>{
  if(/COUNT\(DISTINCT/.test(sql))afterParity=true;
  if(!afterParity)return rows;
  if(JOINED.test(sql))return rows.map(r=>({...r,pointer_version:r.pointer_version+1,captured_through:r.captured_through+1}));
  if(POINTER.test(sql))return rows.map(r=>({...r,version:r.version+1}));
  return rows;
 });
 const accepted=await run('seal',advance,replayPins(advance),{binding:advancing});
 assert.equal(accepted.decision,'already_sealed');assert.equal(accepted.advanced,true);
 // ... but a mixed state after the parity read (joined V+1, separate V) is a typed stop
 const split=await sealedWorld();
 let phase2=false;
 const splitting=lie(split,(sql,rows)=>{
  if(/COUNT\(DISTINCT/.test(sql))phase2=true;
  if(phase2&&JOINED.test(sql))return rows.map(r=>({...r,pointer_version:r.pointer_version+1,captured_through:r.captured_through+1}));
  return rows;
 });
 await stopped(run('seal',split,replayPins(split),{binding:splitting}),'sealed_unverified');
 // a sealed prefix that regressed between the reads is not coverage
 const regress=await sealedWorld();
 let afterP=false;
 await stopped(run('seal',regress,replayPins(regress),{binding:lie(regress,(sql,rows)=>{if(/COUNT\(DISTINCT/.test(sql))afterP=true;return afterP&&JOINED.test(sql)?rows.map(r=>({...r,captured_through:r.captured_through-1})):rows;})}),'sealed_lagged');
 // the fresh seal itself: a joined/separate disagreement at readback is a readback mismatch, never a committed PASS
 // authority held between the readback and the final sealed observation: the returned state must not violate the preflight authority
 const held=await g1World();
 const seedH=await run('seed',held,pins(held));
 let wroteH=false,authReads=0;
 const heldDb={...lie(held,(sql,rows)=>{if(wroteH&&/FROM watchlist_authority/.test(sql)){authReads++;if(authReads>=2)return rows.map(r=>({...r,writes:'held'}));}return rows;}),async batch(statements){const out=await held.db.batch(statements);if(isWrite(statements))wroteH=true;return out;}};
 const heldStop=await stopped(run('seal',held,pins(held,{expectedLegacyDigest:seedH.legacyDigest}),{binding:heldDb}),'write_uncertain');
 assert.ok(heldStop.details.problems.includes('authority_moved_at_final_read'),JSON.stringify(heldStop.details.problems));
 // a replay is a historical read-only observation: it reports the authority it saw and does not claim the authority is open now
 const hist=await sealedWorld();
 const replayed=await run('seal',hist,replayPins(hist));
 assert.equal(replayed.after.authority.mode,'d1');assert.equal(replayed.writes,false);
 const fresh=await g1World();
 const seed=await run('seed',fresh,pins(fresh));
 const ctxS=ctxOf();let sealedWrite=false;
 const mismatch=lie(fresh,(sql,rows)=>sealedWrite&&JOINED.test(sql)?rows.map(r=>({...r,pointer_version:r.pointer_version+1,captured_through:r.captured_through+1})):rows);
 const tracked={...mismatch,async batch(statements){const out=await fresh.db.batch(statements);if(isWrite(statements))sealedWrite=true;return out;}};
 const stop=await stopped(run('seal',fresh,pins(fresh,{expectedLegacyDigest:seed.legacyDigest}),{binding:tracked,ctx:ctxS}),'write_uncertain');
 assert.ok(stop.details.problems.includes('state_incoherent'),JSON.stringify(stop.details.problems));
}

// ===== 15. recovery evidence: a committed operation with a missing bookmark is its own outcome (never exit 0, never a rerun); the closure is the whole executable input =====
{
 const made=await g1World({ledger:['lbL']});
 const adapter={
  async allStrict(sql,params){return (await made.db.prepare(sql).bind(...params).all()).results;},
  async readBatch(texts){return texts.map(text=>rows(made.file,text.replace(/;\s*$/,'')));},
  async executeRenderedResults(texts){const out=await made.db.batch(texts.map(text=>({text})));return out.map(item=>({success:true,results:item.results||[]}));},
 };
 let marks=0;
 const deps={binding:Op.strictProductionBinding(adapter),bookmark:async()=>{marks++;if(marks>=3)throw new Error('bookmark endpoint unavailable');return {bookmark:'bk'+marks};}};
 const argv=['node','op','--target','iptv','--seed','--confirm','seed','--inventory','inv.json','--legacy-digest',DIGEST,'--inventory-sha256',INV.read.inventorySha256,'--manifest-sha256',MANIFEST,'--operator-sha256',OPDIGEST,'--pointer-version',String(pointer(made.file).version),'--generation','0','--authority-generation','1'];
 const reads=new Set();
 const realRead=fs.readFileSync;
 fs.readFileSync=(file,...rest)=>{reads.add(String(file));return realRead(file,...rest);};
 let out;
 try{out=await Op.runListingEvidenceOperation({argv,deps,clock:clockAt(NOW),readFile:()=>INV.text});}finally{fs.readFileSync=realRead;}
 assert.equal(out.exit,4,'committed but recovery evidence incomplete');assert.equal(out.result.reason,'recovery_evidence_incomplete');assert.equal(out.result.writeState,'committed');assert.equal(out.result.writes,true);
 assert.deepEqual(out.result.recoveryEvidence,{before:true,after:false});assert.equal(out.result.retry,false);assert.ok(out.result.bookmarkBefore&&!out.result.bookmarkAfter);
 assert.ok(evidenceCount(made.file)>0,'the operation committed');
 // every file the operator read from the repository while running is in the pinned closure (no unpinned runtime read)
 const closure=new Set(Op.executionClosure().map(line=>path.resolve(line.split(' ')[0])));
 for(const file of reads){const resolved=path.resolve(file);if(resolved.startsWith(path.resolve('.')+path.sep)&&!resolved.includes('node_modules'))assert.ok(closure.has(resolved),'unpinned runtime read: '+file);}
 // and the closure has no dynamic import or require the static scan cannot see
 for(const line of Op.executionClosure()){
  const text=fs.readFileSync(line.split(' ')[0],'utf8').replace(/\/\/.*$/gm,'').replace(/\/\*[\s\S]*?\*\//g,'');
  assert.ok(!/\bimport\s*\(|\brequire\s*\(|createRequire/.test(text),'dynamic loading in the pinned closure: '+line.split(' ')[0]);
 }
}

console.log('watchlist-listing-operator: all assertions passed');
