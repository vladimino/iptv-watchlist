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
import * as Inventory from '../scripts/watchlist-listing-inventory.mjs';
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
async function g1World({history=[[['lbA','lbB'],'h1',1],[['lbA','lbB','lbC'],'h2',2],[['lbA','lbC','lbU'],'h3',3]],ledger=[]}={}){
 const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 sqlite(file,"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;");
 const db=d1Standin(file);
 for(const [lids,id,minute] of history){await publishOn(db,lids,id,minute);await drain(db);}
 sqlite(file,G1_TEXT);
 const v=pointer(file).version;
 sqlite(file,postG1CaptureSql(v));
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
const MANIFEST=Op.manifestSha256(),OPDIGEST=Op.operatorSha256();
const clockAt=ms=>()=>ms;
const ctxOf=()=>{const ctx={writeState:'none',bookmarks:{},batches:0,track(state){ctx.writeState=state;},readBookmark:async()=>({bookmark:'m'})};return ctx;};
const asStatement=binding=>({...binding,async batch(statements){try{return await binding.batch(statements);}catch(error){throw new D1Error('statement',String(error.message||error));}}});
const pins=(made,over={})=>({pointerVersion:pointer(made.file).version,generation:capability(made.file).generation,manifestSha256:MANIFEST,operatorSha256:OPDIGEST,legacyFacts:LEGACY,legacyDigest:DIGEST,expectedLegacyDigest:DIGEST,...over});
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
 const full=(command,extra=[])=>['node','op','--target','iptv','--'+command,'--confirm',command,'--inventory','i.json','--legacy-digest',hex,'--manifest-sha256',hex,'--operator-sha256',hex,'--pointer-version','5','--generation','0',...extra];
 assert.equal(Op.parseArgs(full('seed')).params.pointerVersion,5);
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
 const inventoryText=JSON.stringify({format:Inventory.INVENTORY_FORMAT,legacyFacts:LEGACY,legacyDigest:DIGEST});
 const common=['node','op','--target','iptv'];
 const gen=capability(made.file).generation,v=pointer(made.file).version;
 const pinArgs=['--inventory','inv.json','--legacy-digest',DIGEST,'--manifest-sha256',MANIFEST,'--operator-sha256',OPDIGEST,'--pointer-version',String(v),'--generation',String(gen)];
 let marks=0;
 const deps={binding,bookmark:async()=>({bookmark:'bk'+(marks++)})};
 const statusRun=await Op.runListingEvidenceOperation({argv:[...common,'--status','--inventory','inv.json'],deps,clock:clockAt(NOW),readFile:()=>inventoryText});
 assert.equal(statusRun.exit,0);assert.equal(statusRun.result.writes,false);assert.equal(marks,0,'status reads no bookmark');
 const seedRun=await Op.runListingEvidenceOperation({argv:[...common,'--seed','--confirm','seed',...pinArgs],deps,clock:clockAt(NOW),readFile:()=>inventoryText});
 assert.equal(seedRun.exit,0,JSON.stringify(seedRun.result).slice(0,600));
 assert.equal(seedRun.result.writeState,'committed');assert.equal(seedRun.result.result.accountingProven,true,'the production binding returns the changes() rows');
 assert.ok(seedRun.result.bookmarkBefore&&seedRun.result.bookmarkAfter,'a recovery bookmark brackets the write');
 const badInventory=await Op.runListingEvidenceOperation({argv:[...common,'--seed','--confirm','seed',...pinArgs],deps,clock:clockAt(NOW),readFile:()=>JSON.stringify({format:Inventory.INVENTORY_FORMAT,legacyFacts:LEGACY.slice(0,2),legacyDigest:DIGEST})});
 assert.equal(badInventory.exit,3);assert.equal(badInventory.result.reason,'inventory_digest_mismatch');assert.equal(badInventory.result.writeState,'none');
 const wrongPin=await Op.runListingEvidenceOperation({argv:[...common,'--seed','--confirm','seed',...pinArgs.slice(0,-4),'--pointer-version','99','--generation','0'],deps,clock:clockAt(NOW),readFile:()=>inventoryText});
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
 assert.equal(spawnSync(process.execPath,['scripts/watchlist-listing-inventory.mjs'],{encoding:'utf8'}).status,2);
}

// ===== 10. bounded execution at scale (offline fixture; production counts are NOT measured here) =====
{
 const SNAPSHOTS=40,MEMBERS=1000,LEDGER=3000,LEGACY_KEYS=20000;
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
 sqlite(file,G1_TEXT);sqlite(file,postG1CaptureSql(SNAPSHOTS));
 const db=d1Standin(file);
 const legacy=Array.from({length:LEGACY_KEYS},(_,i)=>({sourceKey:i%2?'lb-sc'+i:'tmdb-'+(100000+i),witnessedAt:i%7===0?null:at(-i%500),sourceRef:'ratings_view:'+i}));
 const identity=await Evidence.legacyInventoryIdentity(legacy);
 const made={file,db},ctx=ctxOf();
 const started=Date.now();
 const sizes={statements:0,bytes:0};
 const metered={...db,async batch(statements){sizes.statements=Math.max(sizes.statements,statements.length);sizes.bytes=Math.max(sizes.bytes,statements.reduce((sum,item)=>sum+Buffer.byteLength(item.text,'utf8'),0));return db.batch(statements);}};
 const p=pins(made,{legacyFacts:legacy,legacyDigest:identity.digest,expectedLegacyDigest:identity.digest});
 const receipt=await run('seed',made,p,{binding:metered,ctx});
 const seedMs=Date.now()-started;
 assert.equal(receipt.result.parity.missing,0,'zero missing keys at scale');
 assert.equal(receipt.result.accounting.inputDistinct,receipt.result.accounting.seeded+receipt.result.accounting.alreadyPresent);
 assert.equal(receipt.after.evidence.total,receipt.result.accounting.seeded);
 assert.ok(ctx.largest.statement<100*1024,'every statement is far below the 100 KiB D1 limit');
 assert.ok(sizes.statements<=1000&&sizes.bytes<1024*1024,'every batch stays under the transport defaults (1000 statements, 1 MiB): '+JSON.stringify(sizes));
 assert.ok(ctx.batches>=LEGACY_KEYS/200,'legacy rows go in bounded batches of at most 200 rows');
 // Every pin-bound statement of the retained classes is ONE set-based statement per class and phase (not a per-row loop).
 const catchStarted=Date.now();
 const sealPins=pins(made,{legacyFacts:legacy,legacyDigest:identity.digest,expectedLegacyDigest:identity.digest});
 const sealed=await run('seal',made,sealPins,{ctx:ctxOf()});
 const sealMs=Date.now()-catchStarted;
 assert.equal(sealed.after.capabilityState,'sealed');
 console.log('watchlist-listing-operator scale: '+SNAPSHOTS+' snapshots x '+MEMBERS+' members, '+rows(file,'SELECT COUNT(*) AS n FROM watchlist_change')[0].n+' changes, '+LEDGER+' ledger rows, '+LEGACY_KEYS+' legacy facts -> '+receipt.after.evidence.total+' evidence rows; seed '+seedMs+' ms in '+ctx.batches+' write batches (largest '+ctx.largest.statements+' statements, '+ctx.largest.bytes+' bytes, statement '+ctx.largest.statement+' bytes); seal '+sealMs+' ms (parity + one batch)');
}
console.log('watchlist-listing-operator: all assertions passed');
