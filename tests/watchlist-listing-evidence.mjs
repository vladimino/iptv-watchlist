import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-844 (ADR 0246 node I7, ADR 0186 amendment 7.1): Watchlist listing evidence — schema, publisher capture, seed, catch-up, seal
// fence and the fail-closed reader. Offline only: scratch SQLite files built from the REAL active migration chain plus the STAGED
// schema (migrations/staged/watchlist-listing-evidence.sql), which nothing applies anywhere else. No production database is opened.
// "Old publisher" fixtures execute the pre-I7 promotion statement set as raw SQL (the same statements publishSnapshot built before
// this card: pointer update, snapshot/change/effect/ledger inserts, no capture statements) — that is the restarted/rolled-back
// old-code writer ADR 0246 7.1 requires the database itself to refuse after the seal.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Evidence from '../src/watchlist-listing-evidence.js';
import {LISTING_SQL,predecessorSql} from './personal-g1-numbered.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-listing-evidence-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
// The predecessor chain (every active file below the numbered G1 file) and the I7 carrier section of that file, verbatim (tests/personal-g1-numbered.mjs).
const chain=predecessorSql();
const STAGED=LISTING_SQL;
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r;};
const rawRun=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const refuses=(file,text,pattern)=>{const r=rawRun(file,text);assert.notEqual(r.status,0,'must be refused: '+text.slice(0,70));if(pattern)assert.match(r.stderr+String(r.stdout),pattern);};
const base=path.join(root,'base.sqlite');sqlite(base,chain);
const NOW=Date.parse('2026-12-07T10:00:00.000Z');
const at=minute=>new Date(NOW+minute*60000).toISOString();
let copies=0;
const open=(staged=true)=>{const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);sqlite(file,"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;");if(staged)sqlite(file,STAGED);return {file,db:d1Standin(file)};};
const filmsOf=lids=>lids.map(lid=>({lid,title:'Film '+lid,year:2001,url:'https://letterboxd.com/film/'+lid+'/'}));
const scans=(id,minute)=>({scanId:id,observedAt:at(minute),runId:'run-'+id,slotKey:'20261207-1030'});
const ctx=extra=>({now:NOW,...extra});
const publish=async(made,lids,id,minute,extra={})=>Watchlist.publishSnapshot(made.db,filmsOf(lids),scans(id,minute),ctx(extra));
const mustPublish=async(made,lids,id,minute,extra={})=>{const out=await publish(made,lids,id,minute,extra);assert.equal(out.ok,true,JSON.stringify(out));return out;};
const drain=async(made,{retentionReceipt=null}={})=>{for(;;){const todo=await Watchlist.pendingEffects(made.db);assert.equal(todo.ok,true);if(!todo.effects.length)return;const e=todo.effects[0];const receipt=e.effect==='retention'&&retentionReceipt?retentionReceipt:'r:'+e.version+':'+e.effect;const out=await Watchlist.completeEffect(made.db,{snapshotId:e.snapshotId,effect:e.effect,receipt},ctx());assert.equal(out.ok,true,JSON.stringify(out));}};
const pointer=file=>rows(file,'SELECT version,snapshot_id,revision FROM watchlist_current WHERE id=1')[0];
const capability=file=>rows(file,'SELECT mode,generation,captured_through FROM watchlist_listing_capability WHERE id=1')[0]??null;
const evidenceOf=(file,key)=>rows(file,"SELECT source_key,witness_kind,witnessed_at,source_ref FROM watchlist_listing_evidence WHERE source_key='"+key+"'")[0]??null;
const evidenceCount=file=>rows(file,'SELECT COUNT(*) AS n FROM watchlist_listing_evidence')[0].n;
// The pre-I7 publisher as raw SQL: identical promotion statements, no capture. Returns the sqlite result (status/stderr).
function oldPublish(file,lids,scanId,observedAt){
 const before=pointer(file);
 const prev=before.snapshot_id?rows(file,'SELECT lid,ordinal FROM watchlist_member WHERE snapshot_id=\''+before.snapshot_id+'\' ORDER BY ordinal'):[];
 const prevLids=new Set(prev.map(row=>row.lid)),nowLids=new Set(lids);
 const sid='old-'+scanId,digest='b'.repeat(64),version=before.version+1;
 const esc=value=>"'"+String(value).replace(/'/g,"''")+"'";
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
 const result=rawRun(file,statements.join(';\n')+';');
 return {...result,snapshotId:sid,version};
}
let seedWorld=null,sealedWorld=null;
const LEGACY=[
 {sourceKey:'lb-lbA',witnessedAt:at(0),sourceRef:'ratings_view:lb-lbA'},
 {sourceKey:'lb-lbA',witnessedAt:at(0),sourceRef:'ratings_view:lb-lbA'},
 {sourceKey:'tmdb-12345',witnessedAt:at(0)},
 {sourceKey:'weird-key',witnessedAt:at(0)},
 {sourceKey:'tmdb-999',witnessedAt:'not-a-date'},
 {sourceKey:'lb-lbB',witnessedAt:null},
 {sourceKey:'lb-lbT',witnessedAt:null},
 {sourceKey:'lb-lbT',witnessedAt:at(0),sourceRef:'ratings_view:lb-lbT'},
];
let seedDigest=null;

// ===== 1. staged schema: objects, set-once evidence, marker transitions =====
{
 const made=open();
 const objects=rows(made.file,"SELECT type,name,tbl_name FROM sqlite_master WHERE name LIKE 'watchlist_listing%' OR name='watchlist_listing_seal_fence' ORDER BY name");
 assert.deepEqual(objects.map(o=>o.name).sort(),[...Watchlist.LISTING_OBJECTS].sort());
 assert.ok(Watchlist.listingObjectsExact(objects));
 sqlite(made.file,"INSERT INTO watchlist_listing_capability (id,mode,generation,captured_through,updated_at) VALUES (1,'capture',0,5,'"+at(0)+"');");
 sqlite(made.file,"INSERT INTO watchlist_listing_evidence (source_key,witness_kind,witnessed_at,source_ref) VALUES ('letterboxd:lbX','ledger',NULL,'watchlist_admission_pending'),('tmdb:42','legacy_fact','"+at(0)+"','legacy_fact:tmdb-42');");
 refuses(made.file,"UPDATE watchlist_listing_evidence SET witness_kind='publication'",/watchlist_listing_evidence_immutable/);
 refuses(made.file,"DELETE FROM watchlist_listing_evidence WHERE source_key='tmdb:42'",/watchlist_listing_evidence_no_delete/);
 sqlite(made.file,"INSERT OR IGNORE INTO watchlist_listing_evidence (source_key,witness_kind,witnessed_at,source_ref) VALUES ('letterboxd:lbX','publication','"+at(9)+"','scan-late');");
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbX'),{source_key:'letterboxd:lbX',witness_kind:'ledger',witnessed_at:null,source_ref:'watchlist_admission_pending'},'first recorded witness wins');
 refuses(made.file,"INSERT INTO watchlist_listing_evidence (source_key,witness_kind,witnessed_at,source_ref) VALUES ('foo:1','ledger',NULL,'x')",/CHECK/);
 refuses(made.file,'UPDATE watchlist_listing_capability SET captured_through=4',/watchlist_listing_capability_regress/);
 refuses(made.file,'UPDATE watchlist_listing_capability SET generation=1',/watchlist_listing_capability_regress/);
 refuses(made.file,'DELETE FROM watchlist_listing_capability',/watchlist_listing_capability_no_delete/);
 // Rowless capability with the objects present: every consumer fails closed, never an empty evidence set.
 const rowless=open();
 sqlite(rowless.file,"INSERT INTO watchlist_listing_evidence (source_key,witness_kind,witnessed_at,source_ref) VALUES ('letterboxd:lbX','ledger',NULL,'r');");
 assert.deepEqual(await Watchlist.readListingCapability(rowless.db),{ok:false});
 assert.deepEqual(await publish(rowless,['lbA'],'rowless',1),{ok:false,reason:'unavailable'});
 assert.equal((await Evidence.readListingEvidenceState(rowless.db)).state,'unavailable');
 assert.equal((await Evidence.everListed(rowless.db,['letterboxd:lbX'])).state,'unavailable');
}

// ===== 2. inert legacy: no staged objects, the publisher is unchanged =====
{
 const made=open(false);
 assert.deepEqual(await Watchlist.readListingCapability(made.db),{ok:true,present:false});
 assert.deepEqual(await Evidence.listingParity(made.db,{legacyFacts:[]}),{ok:false,reason:'schema_absent'});
 assert.deepEqual(await Evidence.listingParity(made.db),{ok:false,reason:'legacy_inventory_required'});
 assert.deepEqual(await Evidence.seedListingEvidence(made.db,{expectedPointerVersion:0,now:NOW}),{ok:false,reason:'legacy_inventory_required'});
 assert.deepEqual(await Evidence.readListingEvidenceState(made.db),{state:'unavailable',reason:'schema_absent'});
 assert.deepEqual(await Evidence.activateListingCapture(made.db,{expectedPointerVersion:0,now:NOW}),{ok:false,reason:'unavailable'});
 await mustPublish(made,['lbA','lbB'],'legacy-1',1);
 await drain(made);
 const unchanged=await publish(made,['lbA','lbB'],'legacy-2',2);
 assert.deepEqual({ok:unchanged.ok,outcome:unchanged.outcome,version:unchanged.version},{ok:true,outcome:'no_change',version:1});
 await mustPublish(made,['lbA','lbC'],'legacy-3',3);
 assert.equal(pointer(made.file).version,2);
}

// ===== 2b. the longest legal lid still captures (key length 11 + 100) =====
{
 const made=open(false);
 sqlite(made.file,STAGED);
 assert.equal((await Evidence.activateListingCapture(made.db,{expectedPointerVersion:0,now:NOW})).ok,true);
 const longLid='x'.repeat(100);
 await mustPublish(made,[longLid],'long',1);
 const row=evidenceOf(made.file,'letterboxd:'+longLid);
 assert.ok(row&&row.witness_kind==='publication','100-char lid captured, not silently ignored: '+JSON.stringify(row));
 assert.equal(capability(made.file).captured_through,1);
}

// ===== 3. activation, pre-seal capture, no-change, stale capability, lost response =====
{
 const made=open(false);
 await mustPublish(made,['lbA','lbB'],'s1',1);
 await drain(made);
 sqlite(made.file,STAGED);
 assert.deepEqual(await Evidence.activateListingCapture(made.db,{expectedPointerVersion:1,now:NOW}),{ok:true,mode:'capture',generation:0,capturedThrough:1});
 assert.deepEqual(await Evidence.activateListingCapture(made.db,{expectedPointerVersion:1,now:NOW}),{ok:false,reason:'capability_present'});
 const seeded=await Evidence.seedListingEvidence(made.db,{legacyFacts:[],expectedPointerVersion:1,now:NOW});
 assert.equal(seeded.ok,true,JSON.stringify(seeded));
 assert.equal(evidenceOf(made.file,'letterboxd:lbA').witness_kind,'retained_member');
 assert.equal(evidenceOf(made.file,'letterboxd:lbA').witnessed_at,at(1));
 assert.equal(capability(made.file).captured_through,1);
 // Pre-seal capture of a new publication; the already-seeded witness is not rewritten.
 const out=await mustPublish(made,['lbA','lbB','lbC'],'s2',2);
 assert.equal(out.version,2);
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbC'),{source_key:'letterboxd:lbC',witness_kind:'publication',witnessed_at:at(2),source_ref:'s2'});
 assert.equal(evidenceOf(made.file,'letterboxd:lbA').witness_kind,'retained_member');
 assert.equal(evidenceOf(made.file,'letterboxd:lbA').witnessed_at,at(1));
 assert.equal(capability(made.file).captured_through,2);
 await drain(made);
 // No-change scan writes nothing: no evidence, no prefix movement.
 const before=evidenceCount(made.file);
 const noop=await publish(made,['lbA','lbB','lbC'],'s3',3);
 assert.equal(noop.outcome,'no_change');
 assert.equal(evidenceCount(made.file),before);
 assert.equal(capability(made.file).captured_through,2);
 // A capability generation move landing inside the batch (here injected as a caller guard executing before the listing guard)
 // aborts the whole promotion: no snapshot, no evidence, prefix unmoved.
 const stale=await publish(made,['lbA','lbD'],'s4',4,{guards:[["UPDATE watchlist_listing_capability SET mode='sealed', generation=generation+1 WHERE id=1",[]]]});
 assert.deepEqual({ok:stale.ok,reason:stale.reason},{ok:false,reason:'conflict'});
 assert.equal(pointer(made.file).version,2);
 assert.equal(capability(made.file).captured_through,2);
 assert.equal(evidenceOf(made.file,'letterboxd:lbD'),null);
 // Lost response on the promotion batch: the outcome is classified by snapshot id, never re-executed.
 const wrappedDb={prepare:made.db.prepare,bind:made.db.bind,batch:async statements=>{const result=await made.db.batch(statements);if(statements.some(item=>item.text.includes('INSERT INTO watchlist_snapshot')))throw new Error('response lost');return result;}};
 const lost=await Watchlist.publishSnapshot(wrappedDb,filmsOf(['lbA','lbB','lbD']),scans('s5',5),ctx());
 assert.equal(lost.ok,true,JSON.stringify(lost));
 assert.equal(lost.outcome,'committed');
 assert.equal(evidenceOf(made.file,'letterboxd:lbD')?.witness_kind,'publication');
 assert.equal(capability(made.file).captured_through,3);
 assert.equal((await Watchlist.classifyPublish(made.db,{snapshotId:lost.snapshotId,expectedVersion:2})),'applied');
}

// ===== 4. seed classes, keyed parity, accounting =====
{
 const made=open(false);
 await mustPublish(made,['lbA','lbB'],'v1',1);
 await drain(made);
 await mustPublish(made,['lbA','lbC','lbU'],'v2',2);
 await drain(made);
 sqlite(made.file,STAGED);
 const v1=rows(made.file,'SELECT snapshot_id FROM watchlist_snapshot WHERE version=1')[0].snapshot_id;
 const v2=rows(made.file,'SELECT snapshot_id FROM watchlist_snapshot WHERE version=2')[0].snapshot_id;
 sqlite(made.file,"INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,next_retry_at,last_reason,resolved_by,updated_at) VALUES ('lbL','"+v1+"',1,'superseded',0,NULL,NULL,NULL,'"+at(1)+"');");
 sqlite(made.file,"INSERT INTO watchlist_change (snapshot_id,kind,lid,ordinal,prev_ordinal) VALUES ('"+v2+"','removed','lbD',NULL,9);");
 await Evidence.activateListingCapture(made.db,{expectedPointerVersion:2,now:NOW});
 const before=await Evidence.listingParity(made.db,{legacyFacts:LEGACY});
 assert.deepEqual(before,{ok:true,counts:{ledger:5,retainedMembers:4,retainedChanges:5,pointerMembers:3,legacy:5},missing:22},JSON.stringify(before));
 assert.deepEqual(await Evidence.seedListingEvidence(made.db,{expectedPointerVersion:2,now:NOW}),{ok:false,reason:'legacy_inventory_required'});
 assert.deepEqual(await Evidence.seedListingEvidence(made.db,{legacyFacts:LEGACY,expectedPointerVersion:2,expectedLegacyDigest:'0'.repeat(64),now:NOW}),{ok:false,reason:'legacy_inventory_mismatch'});
 assert.equal(evidenceCount(made.file),0,'mismatched pin writes nothing');
 const seeded=await Evidence.seedListingEvidence(made.db,{legacyFacts:LEGACY,expectedPointerVersion:2,now:NOW});
 assert.equal(seeded.ok,true,JSON.stringify(seeded));
 assert.deepEqual(seeded.legacy,{input:8,seeded:4,alreadyPresent:0,duplicateWithinInput:2,coveredByOtherWitness:1,degradedTime:['tmdb:999'],excluded:[{key:'weird-key',reason:'unresolvable_key'}]});
 assert.equal(seeded.legacy.seeded+seeded.legacy.alreadyPresent+seeded.legacy.duplicateWithinInput+seeded.legacy.coveredByOtherWitness+seeded.legacy.excluded.length,seeded.legacy.input,'legacy disposition is exhaustive');
 assert.equal(seeded.accounting.inputDistinct,seeded.accounting.seeded+seeded.accounting.alreadyPresent,'union identity holds numerically');
 assert.match(seeded.legacyDigest,/^[0-9a-f]{64}$/);
 seedDigest=seeded.legacyDigest;
 assert.deepEqual(seeded.classes,{retainedMembers:{seeded:3},retainedChanges:{seeded:1},pointerMembers:{seeded:0},ledger:{seeded:1}});
 assert.deepEqual(seeded.accounting,{inputDistinct:9,seeded:9,alreadyPresent:0,excluded:1,unknownPrehistory:'unobservable_not_counted_as_input'});
 assert.equal(seeded.parity.missing,0);
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbA'),{source_key:'letterboxd:lbA',witness_kind:'legacy_fact',witnessed_at:at(0),source_ref:'ratings_view:lb-lbA'});
 assert.equal(evidenceOf(made.file,'letterboxd:lbB').witness_kind,'retained_member');
 assert.equal(evidenceOf(made.file,'letterboxd:lbB').witnessed_at,at(1));
 assert.equal(evidenceOf(made.file,'letterboxd:lbC').witnessed_at,at(2));
 assert.equal(evidenceOf(made.file,'letterboxd:lbU').witnessed_at,at(2),'unresolved current member is seeded without a Film');
 assert.equal(rows(made.file,"SELECT COUNT(*) AS n FROM film")[0].n,0,'seed mints no Film');
 assert.equal(evidenceOf(made.file,'letterboxd:lbD').witnessed_at,at(2),'retained change row proves listing');
 assert.equal(evidenceOf(made.file,'letterboxd:lbD').witness_kind,'retained_member');
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbL'),{source_key:'letterboxd:lbL',witness_kind:'ledger',witnessed_at:null,source_ref:'watchlist_admission_pending'});
 assert.deepEqual(evidenceOf(made.file,'tmdb:12345'),{source_key:'tmdb:12345',witness_kind:'legacy_fact',witnessed_at:at(0),source_ref:'legacy_fact:tmdb-12345'});
 assert.deepEqual(evidenceOf(made.file,'tmdb:999'),{source_key:'tmdb:999',witness_kind:'legacy_fact',witnessed_at:null,source_ref:'legacy_fact:tmdb-999'},'malformed time preserves the known key with unknown time');
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbT'),{source_key:'letterboxd:lbT',witness_kind:'legacy_fact',witnessed_at:at(0),source_ref:'ratings_view:lb-lbT'},'timed duplicate wins over earlier unknown occurrence');
 const again=await Evidence.seedListingEvidence(made.db,{legacyFacts:LEGACY,expectedPointerVersion:2,now:NOW});
 assert.equal(again.legacy.seeded,0);
 assert.equal(again.legacy.alreadyPresent,5);
 assert.equal(again.legacy.coveredByOtherWitness,0);
 assert.equal(again.legacy.seeded+again.legacy.alreadyPresent+again.legacy.duplicateWithinInput+again.legacy.coveredByOtherWitness+again.legacy.excluded.length,again.legacy.input,'rerun identity holds numerically');
 assert.deepEqual(again.classes,{retainedMembers:{seeded:0},retainedChanges:{seeded:0},pointerMembers:{seeded:0},ledger:{seeded:0}});
 assert.equal(evidenceCount(made.file),9);
 seedWorld=made;
}

// ===== 5+6. gap refusal, catch-up, seal, post-seal fence, reader, prune =====
{
 const made=seedWorld;
 // Old-code publication between activation and seal: succeeds pre-seal, leaves the prefix behind.
 const gap=oldPublish(made.file,['lbA','lbC','lbU','lbG'],'gap',at(3));
 assert.equal(gap.status,0,gap.stderr);
 assert.equal(pointer(made.file).version,3);
 assert.equal(capability(made.file).captured_through,2);
 assert.equal(evidenceOf(made.file,'letterboxd:lbG'),null);
 await drain(made);
 const refused=await publish(made,['lbA','lbC','lbU','lbG','lbH'],'after-gap',4);
 assert.deepEqual({ok:refused.ok,reason:refused.reason},{ok:false,reason:'conflict'});
 assert.equal(pointer(made.file).version,3,'gap refusal writes no snapshot');
 assert.equal(evidenceOf(made.file,'letterboxd:lbH'),null);
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:0,expectedPointerVersion:3,legacyFacts:LEGACY,expectedLegacyDigest:seedDigest,now:NOW}),{ok:false,reason:'lagged',capturedThrough:2});
 assert.deepEqual(await Evidence.catchUpListingEvidence(made.db,{expectedCapturedThrough:2,expectedPointerVersion:3,expectedGeneration:0,legacyFacts:LEGACY,now:NOW}),{ok:false,reason:'legacy_digest_required'});
 const caught=await Evidence.catchUpListingEvidence(made.db,{expectedCapturedThrough:2,expectedPointerVersion:3,expectedGeneration:0,legacyFacts:LEGACY,expectedLegacyDigest:seedDigest,now:NOW});
 assert.equal(caught.ok,true,JSON.stringify(caught));
 assert.equal(caught.capturedThrough,3);
 assert.equal(caught.parity.missing,0);
 assert.deepEqual(caught.classes,{retainedMembers:{seeded:1},retainedChanges:{seeded:0},pointerMembers:{seeded:0},ledger:{seeded:0}});
 assert.equal(evidenceOf(made.file,'letterboxd:lbG').witness_kind,'retained_member');
 assert.equal(evidenceOf(made.file,'letterboxd:lbG').witnessed_at,at(3));
 await mustPublish(made,['lbA','lbC','lbU','lbG','lbH'],'v4',4);
 assert.equal(capability(made.file).captured_through,4);
 await drain(made);
 // Seal: one fenced flip at generation+1; a second seal and any mode regression are refused.
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:99,expectedPointerVersion:4,legacyFacts:LEGACY,expectedLegacyDigest:seedDigest,now:NOW}),{ok:false,reason:'generation_moved'});
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:0,expectedPointerVersion:4,legacyFacts:LEGACY,expectedLegacyDigest:seedDigest,now:NOW}),{ok:true,mode:'sealed',generation:1,legacyDigest:seedDigest});
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:1,expectedPointerVersion:4,legacyFacts:LEGACY,expectedLegacyDigest:seedDigest,now:NOW}),{ok:false,reason:'sealed'});
 refuses(made.file,"UPDATE watchlist_listing_capability SET mode='capture'",/watchlist_listing_capability_regress/);
 assert.deepEqual(await Evidence.readListingEvidenceState(made.db,{expectedGeneration:1}),{state:'sealed',generation:1,capturedThrough:4,pointerVersion:4});
 assert.equal((await Evidence.readListingEvidenceState(made.db,{expectedGeneration:7})).reason,'generation_mismatch');
 // Post-seal publication captures and advances; the departed lbA keeps its evidence.
 await mustPublish(made,['lbC','lbU','lbG','lbH','lbN'],'v5',5);
 assert.equal(capability(made.file).captured_through,5);
 assert.equal(evidenceOf(made.file,'letterboxd:lbN').witness_kind,'publication');
 assert.ok(evidenceOf(made.file,'letterboxd:lbA'),'removed id retains evidence');
 assert.equal(evidenceOf(made.file,'letterboxd:lbC').witness_kind,'retained_member','first witness is not rewritten by later captures');
 await drain(made,{retentionReceipt:'writer_closed'});
 assert.ok(evidenceOf(made.file,'letterboxd:lbA'),'writer_closed retention cannot lose evidence');
 // Restarted/rolled-back old publisher against a fresh authority generation: the database fence refuses the snapshot insert.
 const snapshotsBefore=rows(made.file,'SELECT COUNT(*) AS n FROM watchlist_snapshot')[0].n;
 const fenced=oldPublish(made.file,['lbC','lbOldOnly'],'old-restart',at(6));
 assert.notEqual(fenced.status,0,'seal fence must abort the old-code promotion');
 assert.match(fenced.stderr||'',/watchlist_listing_sealed_uncovered/);
 assert.equal(pointer(made.file).version,5);
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM watchlist_snapshot')[0].n,snapshotsBefore);
 assert.equal(evidenceOf(made.file,'letterboxd:lbOldOnly'),null);
 // The reader predicate is one indexed primary-key lookup and stays available after prune churn.
 const plan=rawRun(made.file,"EXPLAIN QUERY PLAN SELECT source_key FROM watchlist_listing_evidence WHERE source_key='letterboxd:lbB';");
 assert.match(String(plan.stdout),/SEARCH watchlist_listing_evidence USING PRIMARY KEY/,String(plan.stdout));
 for(let i=6;i<=13;i++){
  await mustPublish(made,['lbC','lbU','lbG','lbH','lbN','lbX'+i],'v'+i,i);
  await drain(made);
 }
 const pruned=await Watchlist.pruneSnapshots(made.db,ctx());
 assert.equal(pruned.ok,true,JSON.stringify(pruned));
 assert.ok(pruned.removed+pruned.trimmed>0,'old snapshots pruned or trimmed: '+JSON.stringify(pruned));
 assert.equal(rows(made.file,"SELECT COUNT(*) AS n FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id WHERE s.version=1")[0].n,0,'v1 members pruned or trimmed away');
 assert.ok(evidenceOf(made.file,'letterboxd:lbB'),'evidence survives snapshot prune');
 assert.deepEqual(await Evidence.everListed(made.db,['letterboxd:lbB']),{state:'unavailable',reason:'generation_required'},'omitted Stage A pin refuses');
 assert.deepEqual(await Evidence.everListed(made.db,['letterboxd:lbB','letterboxd:lbN','tmdb:12345','letterboxd:never-seen'],{expectedGeneration:1}),{state:'available',generation:1,listed:['letterboxd:lbB','letterboxd:lbN','tmdb:12345']});
 assert.equal((await Evidence.everListed(made.db,['letterboxd:lbB'],{expectedGeneration:2})).state,'unavailable');
 assert.equal((await Evidence.everListed(made.db,[],{expectedGeneration:1})).reason,'shape');
 sealedWorld=made;
}

// ===== 7. catalogue damage fails closed; lagged sealed read is unavailable =====
{
 const made=sealedWorld;
 const triggerSql=rows(made.file,"SELECT sql FROM sqlite_master WHERE name='watchlist_listing_seal_fence'")[0].sql;
 sqlite(made.file,'DROP TRIGGER watchlist_listing_seal_fence;');
 assert.deepEqual(await publish(made,['lbC','lbDamage'],'damage',20),{ok:false,reason:'unavailable'});
 assert.equal((await Evidence.readListingEvidenceState(made.db)).state,'sealed','GET pins capability⋈pointer and does not re-catalogue listing objects');
 // Rebuild the fence, open a gap while it is down, rebuild it: the lagged sealed read is typed unavailable, never partial truth.
 sqlite(made.file,triggerSql+';');
 sqlite(made.file,'DROP TRIGGER watchlist_listing_seal_fence;');
 const gap=oldPublish(made.file,['lbC','lbGap'],'gap2',at(21));
 assert.equal(gap.status,0,gap.stderr);
 sqlite(made.file,triggerSql+';');
 const lagged=await Evidence.readListingEvidenceState(made.db);
 assert.equal(lagged.state,'unavailable');
 assert.equal(lagged.reason,'lagged');
 assert.equal((await Evidence.everListed(made.db,['letterboxd:lbC'])).state,'unavailable');
 const refused=await publish(made,['lbC','lbGap','lbDamage2'],'after-lag',22);
 assert.deepEqual({ok:refused.ok,reason:refused.reason},{ok:false,reason:'conflict'});
}

// ===== 8. keyed parity refuses the seal where a naive two-set parity would pass =====
{
 const made=open(false);
 await mustPublish(made,['lbA'],'only',1);
 await drain(made);
 sqlite(made.file,STAGED);
 const v1=rows(made.file,'SELECT snapshot_id FROM watchlist_snapshot WHERE version=1')[0].snapshot_id;
 sqlite(made.file,"INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,next_retry_at,last_reason,resolved_by,updated_at) VALUES ('lbL','"+v1+"',1,'superseded',0,NULL,NULL,NULL,'"+at(1)+"');");
 await Evidence.activateListingCapture(made.db,{expectedPointerVersion:1,now:NOW});
 // Evidence covers the current member lbA (hand-seeded) but not the departed ledger-only lbL: current-members==evidence would
 // report a false zero; the keyed parity includes the ledger class and refuses.
 sqlite(made.file,"INSERT INTO watchlist_listing_evidence (source_key,witness_kind,witnessed_at,source_ref) VALUES ('letterboxd:lbA','retained_member','"+at(1)+"','"+v1+"');");
 const emptyDigest=(await Evidence.legacyInventoryIdentity([])).digest;
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:0,expectedPointerVersion:1,now:NOW}),{ok:false,reason:'legacy_inventory_required'},'omitted inventory cannot seal');
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:0,expectedPointerVersion:1,legacyFacts:[],now:NOW}),{ok:false,reason:'legacy_digest_required'});
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:0,expectedPointerVersion:1,legacyFacts:[],expectedLegacyDigest:'0'.repeat(64),now:NOW}),{ok:false,reason:'legacy_inventory_mismatch'});
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:0,expectedPointerVersion:1,legacyFacts:[],expectedLegacyDigest:emptyDigest,now:NOW}),{ok:false,reason:'parity',counts:{ledger:1,retainedMembers:0,retainedChanges:0,pointerMembers:0,legacy:0}});
 assert.equal(capability(made.file).mode,'capture','refused seal writes nothing');
 const seeded=await Evidence.seedListingEvidence(made.db,{legacyFacts:[],expectedPointerVersion:1,expectedLegacyDigest:emptyDigest,now:NOW});
 assert.equal(seeded.ok,true,JSON.stringify(seeded));
 assert.equal(seeded.legacyDigest,emptyDigest);
 assert.equal(evidenceOf(made.file,'letterboxd:lbL').witness_kind,'ledger');
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:0,expectedPointerVersion:1,legacyFacts:[],expectedLegacyDigest:emptyDigest,now:NOW}),{ok:true,mode:'sealed',generation:1,legacyDigest:emptyDigest});
}

// ===== 9. P1.3: a failed evidence insert cannot commit a snapshot; duplicates still work =====
{
 const made=open(false);
 sqlite(made.file,STAGED);
 assert.equal((await Evidence.activateListingCapture(made.db,{expectedPointerVersion:0,now:NOW})).ok,true);
 const longObserved=' '.repeat(201)+'2026-12-07 10:00:00Z';
 assert.ok(Number.isFinite(Date.parse(longObserved)),'fixture timestamp must be Date.parse-able');
 const refused=await Watchlist.publishSnapshot(made.db,filmsOf(['lbBad']),{scanId:'bad-time',observedAt:longObserved,runId:'run-bad',slotKey:'20261207-1030'},ctx());
 assert.equal(refused.ok,false,JSON.stringify(refused));
 assert.equal(pointer(made.file).version,0,'pointer not advanced');
 assert.equal(capability(made.file).captured_through,0,'prefix not advanced');
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM watchlist_snapshot')[0].n,0,'no snapshot committed');
 assert.equal(evidenceOf(made.file,'letterboxd:lbBad'),null);
 await mustPublish(made,['lbBad','lbOk'],'good',1);
 const first=evidenceOf(made.file,'letterboxd:lbBad');
 assert.deepEqual(first,{source_key:'letterboxd:lbBad',witness_kind:'publication',witnessed_at:at(1),source_ref:'good'});
 await mustPublish(made,['lbOk','lbBad','lbNew'],'good2',2);
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbBad'),first,'duplicate capture keeps the first witness');
 assert.equal(evidenceOf(made.file,'letterboxd:lbNew').witness_kind,'publication');
}

// ===== 10. seed retains a key whose retained snapshot time is outside the evidence shape =====
{
 const made=open(false);
 const gap=oldPublish(made.file,['lbLong','lbCross'],'longobs','0'.repeat(221));
 assert.equal(gap.status,0,gap.stderr);
 const gap2=oldPublish(made.file,['lbLong','lbOther'],'longobs2',at(5));
 assert.equal(gap2.status,0,gap2.stderr);
 sqlite(made.file,"INSERT INTO watchlist_change (snapshot_id,kind,lid,ordinal,prev_ordinal) VALUES ('"+gap.snapshotId+"','removed','lbOnlyBad',NULL,5);");
 sqlite(made.file,STAGED);
 assert.equal((await Evidence.activateListingCapture(made.db,{expectedPointerVersion:2,now:NOW})).ok,true);
 const seeded=await Evidence.seedListingEvidence(made.db,{legacyFacts:[],expectedPointerVersion:2,now:NOW});
 assert.equal(seeded.ok,true,JSON.stringify(seeded));
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbLong'),{source_key:'letterboxd:lbLong',witness_kind:'retained_member',witnessed_at:at(5),source_ref:gap2.snapshotId},'timed v2 retained witness beats untimed v1 witness for the same key');
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbOnlyBad'),{source_key:'letterboxd:lbOnlyBad',witness_kind:'retained_member',witnessed_at:null,source_ref:gap.snapshotId},'unknown-only key remains NULL');
 assert.deepEqual(evidenceOf(made.file,'letterboxd:lbCross'),{source_key:'letterboxd:lbCross',witness_kind:'retained_member',witnessed_at:at(5),source_ref:gap2.snapshotId},'timed retained change beats untimed retained member');
 assert.deepEqual(seeded.classes,{retainedMembers:{seeded:2},retainedChanges:{seeded:2},pointerMembers:{seeded:0},ledger:{seeded:0}});
 assert.equal(seeded.accounting.inputDistinct,seeded.accounting.seeded+seeded.accounting.alreadyPresent);
 assert.equal(seeded.parity.missing,0);
 assert.deepEqual(await Evidence.sealListingEvidence(made.db,{expectedGeneration:0,expectedPointerVersion:2,legacyFacts:[],expectedLegacyDigest:seeded.legacyDigest,now:NOW}),{ok:true,mode:'sealed',generation:1,legacyDigest:seeded.legacyDigest});
}

console.log('watchlist-listing-evidence: all assertions passed');
