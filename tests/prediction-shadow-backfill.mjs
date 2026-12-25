// AIR-888 (ADR 0245 node P8, offline preparation): proof of the dormant operator protocol (src/prediction-shadow-backfill.js) on the REAL schema of migrations 0064 and 0068.
// No production, no R2, no network, no model, no clock. The ack carrier is the staged, unnumbered candidate migrations/staged/prediction-shadow-ack.sql (AIR-924), loaded by this test; it is not a migration and nothing is applied.
// 1. readiness and the verified snapshot token  2. the exact operation binding and the owner GO envelopes  3. group validation: marker, identity, digests, pieces, commit head  4. consumption: drain, replay, crash,
// duplicate, binding, stale fence, invalid groups refused BEFORE any ack, bounded work, honest closing status, uncertain ack  5. the module is dormant (nothing imports it).
import {assertBundleReachability} from './prediction-p17e-reachability.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as MC from '../src/prediction-migration-control.js';
import * as SB from '../src/prediction-shadow-backfill.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';

const CARRIER=fs.readFileSync('migrations/staged/prediction-shadow-ack.sql','utf8');
const world=async({active=1}={})=>{
 const w=await flowWorld({films:4});// the full chain includes 0075, so the carrier is already installed
 const g=sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(w.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(w.file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;
 sql(w.file,`UPDATE prediction_migration_control SET journal_active=${active},main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);
 sql(w.file,'CREATE TABLE shadow_scratch (commit_id TEXT PRIMARY KEY, events INTEGER NOT NULL) STRICT');
 return w;
};
const STEP={main:'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1',aux:'UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1',recovery:'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1'};
const COUNTER={main:'prediction_domain_authority WHERE id=1 AND generation=?',aux:'prediction_aux_authority WHERE id=1 AND generation=?',recovery:'prediction_recovery_revision WHERE id=1 AND revision=?'};
let clock=0;
const fpRow=(filmId,generatedAt,features='f')=>({film_id:filmId,fingerprint_hash:'h',schema_version:1,prompt_version:1,generated_at:generatedAt,invalidated_at:null,r2_key:'k/'+filmId,content_sha256:'c'+generatedAt,features_json:features});
const fp=(filmId,generatedAt,features='f')=>({family:'fingerprint',kind:'changed',evidence:{filmId,generatedAt,producedBy:'run1',binding:{filmId},row:fpRow(filmId,generatedAt,features)}});
const piece=(filmId,generatedAt,text,i,n)=>({family:'fingerprint',kind:'changed',evidence:{filmId,generatedAt,producedBy:'run1',binding:{filmId},row:{...fpRow(filmId,generatedAt,text),features_json_piece:i,features_json_pieces:n}}});
const ptr=(filmId,i)=>({family:'pointer',kind:'changed',evidence:{filmId,binding:{v:i},row:{film_id:filmId,r2_key:'p'+i,content_sha256:'s'+i,updated_at:'t'+i,display_json:'{}'}}});
async function commit(w,{stream='main',commitId,events,step=true,extra=[]}){
 const control=await MC.readControl(w.db);
 const generation=control.counters[stream]+(step?1:0);
 const statements=[MC.writerGuardStatement(),MC.commitHeadStatement({commitId,stream,generation,writer:'ref',committedAt:'2026-12-09T00:00:'+String(clock++%60).padStart(2,'0')+'.000Z',events}),
  ['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM '+COUNTER[stream]+') WHERE id=1',[control.counters[stream]]],
  ...(step?[[STEP[stream],[]]]:[]),...extra,...MC.eventStatements({commitId,events})];
 return w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));
}
// the persisted-ack ledger over the real D1 stand-in: the apply statements and the ack travel in ONE batch
const sqlLedger=w=>({
 async read(passId){/* the module always passes the pass id (keyed read); a bare read is the test's own inspection */const r=sql(w.file,"SELECT pass_id p,applied_seq s,last_commit_id c,applied_main am,applied_aux aa,applied_recovery ar,binding_digest b,baseline_receipt r,coverage_json j FROM prediction_shadow_ack"+(passId===undefined?'':" WHERE pass_id='"+String(passId).replace(/'/g,"''")+"'"));return r.length?{passId:r[0].p,appliedSeq:r[0].s,lastCommitId:r[0].c,applied:{main:r[0].am,aux:r[0].aa,recovery:r[0].ar},bindingDigest:r[0].b,baselineReceipt:r[0].r,coverage:r[0].j?JSON.parse(r[0].j):undefined}:null;},
 async commit(statements){await w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));},
});
// the injected idempotent apply: one scratch row per group (INSERT OR IGNORE is the "replay is a no-op" contract the real writer must satisfy)
const scratchApply=(calls=[])=>async(groups,ctx)=>{calls.push({from:ctx.fromSeq,commits:groups.map(g=>g.commitId)});return groups.map(g=>['INSERT OR IGNORE INTO shadow_scratch(commit_id,events) VALUES (?,?)',[g.commitId,g.events.length]]);};
const scratch=w=>sql(w.file,'SELECT commit_id c,events e FROM shadow_scratch ORDER BY c');
const seed=async(w,n=5)=>{for(let i=1;i<=n;i++)await commit(w,{commitId:'a'+i,events:[fp('film:m1','2026-12-0'+i+'T00:00:00.000Z'),ptr('film:m1',i)]});};


const H='a'.repeat(64),SRC={loaderVersion:1,inventoryDigest:'b'.repeat(64)};
const COUNTS={films:3,inventoried:6,recorded:6,unaccounted:0,fenced:0,unavailable:0};
const tokenOf=async(w,source=SRC)=>SB.snapshotToken(await MC.readControl(w.db),{source});
const opOf=async(w,{manifestDigest=H,counts=COUNTS,limits={pageLimit:50,maxPages:100},token=null}={})=>SB.operationBinding({token:token??await tokenOf(w),manifestDigest,counts,limits});
const rc=(op,counts=COUNTS)=>SB.baselineReceiptOf({operation:op,counts});
const run=(w,op,extra={})=>SB.consumeJournal({db:w.db,ledger:sqlLedger(w),apply:scratchApply(),operation:op,baselineReceipt:rc(op),now:()=>'2026-12-09T10:00:00.000Z',...extra});
const fence=async(w)=>{const c=await MC.readControl(w.db);await w.db.batch(MC.fenceStatements(c.fenceEpoch).map(([q,p])=>w.db.prepare(q).bind(...p)));};
const reopen=async(w)=>{const c=await MC.readControl(w.db);await w.db.batch(MC.reopenStatements(c.fenceEpoch).map(([q,p])=>w.db.prepare(q).bind(...p)));};
const unlock=(w,...names)=>{for(const n of names)sql(w.file,'DROP TRIGGER '+n);};

// ---- 1. readiness and the verified token ----------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=await world({active:0});
 const pre=await MC.readControl(w.db);
 assert.deepEqual(SB.enableReadiness(pre),{ready:true,reasons:[]},'a fresh open, inactive journal is ready for ENABLE');
 assert.deepEqual(SB.snapshotReadiness(pre).reasons,['journal_not_enabled'],'a snapshot before ENABLE is refused');
 assert.throws(()=>SB.snapshotToken(pre,{source:SRC}),/snapshot_not_ready: journal_not_enabled/);
 sql(w.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');
 const on=await MC.readControl(w.db);
 assert.deepEqual(SB.enableReadiness(on).reasons,['journal_already_active'],'ENABLE is one-way and is never repeated');
 assert.throws(()=>SB.snapshotToken(on),/source_pin_required/,'the legacy inventory identity must be pinned');
 assert.throws(()=>SB.snapshotToken(on,{source:{loaderVersion:1,inventoryDigest:'x'}}),/source_pin_required/);
 const token=SB.snapshotToken(on,{source:SRC});
 assert.equal(token.passId,MC.passIdOf(on));assert.equal(token.activatedSeq,on.activatedSeq);assert.deepEqual(token.baselines,on.baselines);
 assert.ok(token.identityDigest&&token.source.inventoryDigest===SRC.inventoryDigest,'identity read-set and source inventory are pinned');
 assert.ok(SB.sameToken(token,SB.snapshotToken(on,{source:SRC})),'the token is reproducible');
 assert.ok(!SB.sameToken(token,SB.snapshotToken(on,{source:{...SRC,inventoryDigest:'d'.repeat(64)}})),'another source inventory is another token');
 const withFilms=await MC.readControl(w.db,{films:['film:m1']});
 assert.notEqual(SB.snapshotToken(withFilms,{source:SRC}).digest,token.digest,'the addressed identity read-set is part of the token');
 // a forged token never verifies: a changed body with the old digest, a recomputed-looking digest, a missing digest
 assert.throws(()=>SB.verifyToken({...token,journalHigh:token.journalHigh+9}),/token_invalid/);
 assert.throws(()=>SB.verifyToken({...token,digest:'e'.repeat(64)}),/token_invalid/);
 assert.throws(()=>SB.verifyToken(null),/token_invalid/);
 assert.ok(!SB.sameToken(token,{...token,journalHigh:token.journalHigh+9}),'sameToken verifies each claimed digest against its body');
 await commit(w,{commitId:'t1',events:[ptr('film:m1',1)]});
 const later=await MC.readControl(w.db);
 assert.ok(!SB.sameToken(token,SB.snapshotToken(later,{source:SRC})),'a moved counter or journal high-water is a different token');
 assert.deepEqual(SB.deltaSince(token,later),{main:1,aux:0,recovery:0,journalSeq:2},'the delta owed after the snapshot is counted by stream and journal rows');
 assert.deepEqual(SB.tokenProblems(token,later),[],'growth is not drift');
 await fence(w);
 const fenced=await MC.readControl(w.db);
 assert.ok(SB.snapshotReadiness(fenced).reasons.includes('old_writers_not_open'));
 assert.ok(SB.tokenProblems(token,fenced).includes('fence_epoch_changed'));
 await reopen(w);
 assert.ok(SB.tokenProblems(token,await MC.readControl(w.db)).includes('fence_epoch_changed'),'a fence and reopen leaves the epoch moved: the old token is stale');
}

// ---- 2. the operation binding and the owner envelopes -----------------------------------------------------------------------------------------------------------------------------
{
 const w=await world({active:0});
 const pre=await MC.readControl(w.db);
 const env=SB.enableEnvelope({control:pre,limits:{note:'x'}});
 assert.equal(env.level,'L2');assert.equal(env.preconditions.ready,true);
 for(const f of ['snapshot','backfill','model_call','tmdb_call','flag_change','lease_reset','automatic_retry','marker_flip','fence'])assert.ok(env.forbidden.includes(f),'ENABLE forbids '+f);
 sql(w.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');
 assert.equal(SB.enableEnvelope({control:await MC.readControl(w.db)}).preconditions.ready,false,'an already enabled journal has no ENABLE envelope that is ready');
 const token=await tokenOf(w),limits={pageLimit:50,maxPages:10};
 const ok={token,manifestDigest:H,counts:COUNTS,limits};
 assert.throws(()=>SB.operationBinding({...ok,token:{...token,journalHigh:99}}),/token_invalid/,'a forged token cannot be bound');
 assert.throws(()=>SB.operationBinding({...ok,token:null}),/token_invalid/);
 assert.throws(()=>SB.operationBinding({...ok,manifestDigest:'nope'}),/manifest_digest_required/);
 assert.throws(()=>SB.operationBinding({...ok,counts:null}),/counts_required/,'null counts are not reviewed counts');
 assert.throws(()=>SB.operationBinding({...ok,counts:{...COUNTS,recorded:undefined}}),/counts_required/);
 assert.throws(()=>SB.operationBinding({...ok,counts:{...COUNTS,unaccounted:2}}),/counts_unaccounted/,'an unaccounted dry run is not a write scope');
 assert.throws(()=>SB.operationBinding({...ok,limits:undefined}),/limits_required/);
 assert.throws(()=>SB.operationBinding({...ok,limits:{pageLimit:1,maxPages:3}}),/limits_required/);
 assert.throws(()=>SB.operationBinding({...ok,limits:{pageLimit:10,maxPages:0}}),/limits_required/);
 assert.throws(()=>SB.operationBinding({...ok,limits:{...limits,maxWriteStatements:0}}),/limits_invalid/);
 for(const n of [1,2])assert.throws(()=>SB.operationBinding({...ok,limits:{...limits,maxWriteStatements:n}}),/limits_invalid.*at least 3/,'an allowance below the mandatory ack batch is impossible and refused at binding');
 assert.equal(SB.operationBinding({...ok,limits:{...limits,maxWriteStatements:SB.ACK_BATCH_STATEMENTS}}).limits.maxWriteStatements,3);
 assert.throws(()=>SB.operationBinding({...ok,limits:{...limits,maxStatements:5}}),/limits_invalid.*maxWriteStatements/,'the old name is refused, not silently ignored');
 assert.throws(()=>SB.operationBinding({...ok,limits:{...limits,coverageSteps:0}}),/limits_invalid/);
 assert.throws(()=>SB.operationBinding({...ok,limits:{...limits,surprise:1}}),/limits_invalid.*unknown/);
 assert.equal(SB.operationBinding(ok).limits.coverageSteps,SB.DEFAULT_COVERAGE_STEPS,'the effective coverage step limit is bound into the digest');
 assert.notEqual(SB.operationBinding({...ok,limits:{...limits,coverageSteps:1}}).digest,SB.operationBinding(ok).digest);
 // the accounting equation of P4 is checked, not an asserted zero alone
 assert.throws(()=>SB.operationBinding({...ok,counts:{...COUNTS,inventoried:10,recorded:0}}),/counts_unbalanced/,'inventoried 10 with recorded 0 and unaccounted 0 does not balance');
 assert.throws(()=>SB.operationBinding({...ok,counts:{...COUNTS,fenced:7}}),/counts_unbalanced/,'more fenced than recorded');
 assert.throws(()=>SB.operationBinding({...ok,counts:{...COUNTS,unavailable:4}}),/counts_unbalanced/,'more unavailable Films than Films');
 assert.throws(()=>SB.operationBinding({...ok,counts:{films:0,inventoried:2,recorded:2,unaccounted:0,fenced:0,unavailable:0}}),/counts_unbalanced/,'rows without a Film');
 assert.equal(SB.countsProblem({...COUNTS,fenced:2,unavailable:1}),null,'fenced rows and an unavailable Film with no rows are legitimate');
 const a=SB.operationBinding(ok),b=SB.operationBinding({...ok});
 assert.equal(a.digest,b.digest,'the binding is reproducible');
 for(const alt of [{manifestDigest:'f'.repeat(64)},{counts:{...COUNTS,films:4}},{limits:{...limits,maxPages:11}}])assert.notEqual(SB.operationBinding({...ok,...alt}).digest,a.digest,'manifest, counts and limits are each part of the binding');
 const l3=SB.shadowWriteEnvelope(ok);
 assert.equal(l3.level,'L3');assert.equal(l3.bindingDigest,a.digest);assert.ok(l3.stop.includes('binding_mismatch')&&l3.stop.includes('fence_epoch_changed')&&l3.stop.includes('ledger_behind_checkpoint'));
 for(const f of ['old_authority_write','marker_flip','fence','journal_disable','r2_write','automatic_retry'])assert.ok(l3.forbidden.includes(f),'L3 forbids '+f);
 assert.notEqual(env.kind,l3.kind,'ENABLE and the shadow write are two separate operations');
 assert.ok(!('signature' in l3)&&!('approved' in l3),'no approval-signing mechanism: the owner GO names the binding digest');
}

// ---- 3. group validation ----------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=await world();
 const text='x'.repeat(10)+'y'.repeat(10)+'z'.repeat(5);
 await commit(w,{commitId:'g1',events:[piece('film:m1','2026-12-01T00:00:00.000Z',text.slice(0,10),0,3),piece('film:m1','2026-12-01T00:00:00.000Z',text.slice(10,20),1,3),piece('film:m1','2026-12-01T00:00:00.000Z',text.slice(20),2,3),ptr('film:m1',1)]});
 await commit(w,{commitId:'g2',events:[fp('film:m2','2026-12-02T00:00:00.000Z')]});
 const control=await MC.readControl(w.db);
 const page=await MC.readJournalPage(w.db,{afterSeq:control.activatedSeq,limit:50});
 const {groups,tail,refusal}=SB.groupsOfRows(page.rows);
 assert.equal(tail,null);assert.equal(refusal,null);assert.deepEqual(groups.map(g=>g.commitId),['g1','g2']);
 const g1=groups[0];
 assert.equal(g1.events.length,2,'three pieces and one pointer are two logical events');assert.equal(g1.raw.length,4,'the original event list is kept for the commit head check');
 const joined=g1.events.find(e=>e.family==='fingerprint');
 assert.equal(joined.evidence.row.features_json,text,'the pieces are joined in index order');
 assert.ok(!('features_json_piece' in joined.evidence.row)&&!('features_json_pieces' in joined.evidence.row));
 assert.equal(SB.groupDigestOf(g1.raw),sql(w.file,"SELECT group_digest d FROM prediction_change_commit WHERE commit_id='g1'")[0].d,'the group digest recomputed from the rows equals the producer head');
 const cut=SB.groupsOfRows(page.rows.slice(0,page.rows.length-1));
 assert.deepEqual(cut.groups.map(g=>g.commitId),['g1']);assert.equal(cut.tail.commitId,'g2','an unfinished tail is reported and not returned as a group');
 const first=page.rows.filter(r=>r.commitId==='g1'),pieces=first.filter(r=>r.family==='fingerprint'),rest=first.filter(r=>r.family!=='fingerprint');
 const code=list=>{const r=SB.groupsOfRows([...list,...rest,...page.rows.filter(r=>r.commitId==='g2')]);assert.equal(r.groups.length,0,'nothing after a refused group is returned');return r.refusal.code;};
 assert.equal(code([pieces[0],pieces[2]]),'incomplete_group','a missing piece');
 assert.equal(code([pieces[1],pieces[0],pieces[2]]),'incomplete_group','pieces out of journal order');
 assert.equal(code([pieces[0],pieces[0],pieces[1],pieces[2]]),'incomplete_group','a duplicated piece');
 assert.equal(code([pieces[0],pieces[1]]),'incomplete_group','fewer pieces than declared');
 // a refused group keeps the valid groups BEFORE it
 const twoThenBad=[...page.rows.filter(r=>r.commitId==='g1'),...page.rows.filter(r=>r.commitId==='g2').map(r=>r.family==='fingerprint'?{...r,evidenceJson:r.evidenceJson.replace('"generatedAt":"2026-12-02','"generatedAt":"2026-12-03')}:r)];
 const partial=SB.groupsOfRows(twoThenBad);
 assert.deepEqual(partial.groups.map(g=>g.commitId),['g1']);assert.equal(partial.refusal.commitId,'g2');
 // tampered row content fails its digest; tampered IDENTITY with the row digest unchanged fails the event key; a bad marker digest and a foreign marker are refused
 const bad=(mutate,expected)=>{const r=SB.groupsOfRows(page.rows.map(mutate));assert.equal(r.refusal?.code,expected,JSON.stringify(r.refusal));};
 bad(r=>r.family==='pointer'?{...r,evidenceJson:r.evidenceJson.replace('"s1"','"s9"')}:r,'evidence_digest_mismatch');
 bad(r=>r.family==='pointer'?{...r,evidenceJson:r.evidenceJson.replace('"filmId":"film:m1"','"filmId":"film:m2"')}:r,'event_key_mismatch');
 bad(r=>r.family==='pointer'?{...r,kind:'added'}:r,'event_key_mismatch');
 bad(r=>r.kind==='commit'&&r.commitId==='g1'?{...r,evidenceDigest:'0'.repeat(64)}:r,'commit_marker_digest');
 bad(r=>r.kind==='commit'&&r.commitId==='g1'?{...r,evidenceJson:'{"commitId":"other"}',evidenceDigest:MC.digestOf({commitId:'other'})}:r,'commit_marker_mismatch');
 bad(r=>r.family==='pointer'?{...r,family:'unknown_family'}:r,'event_unknown');
 bad(r=>r.family==='pointer'?{...r,evidenceJson:r.evidenceJson.replace('"filmId":"film:m1",','')}:r,'event_identity_missing');
 bad(r=>r.family==='pointer'?{...r,evidenceJson:r.evidenceJson.replace('{','{"extra":1,')}:r,'evidence_shape');
 const mixed=SB.groupsOfRows([page.rows[0],{...page.rows[1],commitId:'zz'}]);
 assert.equal(mixed.refusal.code,'incomplete_group','interleaved groups are refused');
 // the commit head is the producer's fact: count, digest, stream and verified generation
 const raw=g1.raw,head={stream:'main',generation:1,event_count:raw.length,group_digest:SB.groupDigestOf(raw)},verified={main:1,aux:0,recovery:0};
 assert.equal(SB.headProblem(g1,head,verified),null);
 assert.equal(SB.headProblem(g1,undefined,verified),'commit_head_missing');
 assert.equal(SB.headProblem(g1,{...head,event_count:raw.length+1},verified),'group_incomplete');
 assert.equal(SB.headProblem(g1,{...head,group_digest:'0'.repeat(64)},verified),'group_digest_mismatch');
 assert.equal(SB.headProblem(g1,head,{main:0,aux:0,recovery:0}),'generation_not_verified');
 assert.equal(SB.headProblem(g1,{...head,stream:'zzz'},verified),'stream_unknown');
}

// ---- 4. consumption ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
{ // 4a. a drain applies every group once, acknowledges to the high-water, the closing status is honest, coverage is persisted and reusable
 const w=await world();await seed(w,5);
 const op=await opOf(w,{limits:{pageLimit:4,maxPages:100}});
 const calls=[],ledger=sqlLedger(w);
 const out=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(calls),operation:op,baselineReceipt:rc(op),now:()=>'2026-12-09T10:00:00.000Z'});
 assert.equal(out.status,'acknowledged_to_watermark');assert.equal(out.cutoverReady,false,'never claims cutover readiness');
 assert.equal(out.report.groups,5);assert.deepEqual(scratch(w).map(r=>r.c),['a1','a2','a3','a4','a5']);
 const ack=await ledger.read();
 assert.equal(ack.appliedSeq,out.control.journalHigh,'acknowledged exactly to the journal high-water');assert.equal(ack.lastCommitId,'a5');
 assert.equal(ack.bindingDigest,op.digest,'the ack carries the operation binding');assert.equal(ack.baselineReceipt,rc(op).digest,'and the digest of the typed initial snapshot receipt');
 assert.ok(ack.coverage&&ack.coverage.verified.main===out.control.counters.main,'the stamped coverage checkpoint is persisted with the ack');
 assert.ok(out.report.reads>0&&out.report.applyStatements===5&&out.report.ackStatements>=3,'the report counts reads, apply and ack statements: '+JSON.stringify(out.report));
 const again=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(calls),operation:op});
 assert.equal(again.status,'acknowledged_to_watermark');assert.equal(again.report.groups,0);assert.equal(again.report.resumedFrom,ack.appliedSeq,'a second pass resumes from the ledger and needs no new baseline receipt');
 assert.equal(calls.length,out.report.appliedBatches,'the second pass applied nothing');
}
{ // 4b. crash windows: apply statements that fail roll back WITH the ack; the next pass replays the same groups from the stored ack
 const w=await world();await seed(w,3);
 const ledger=sqlLedger(w),op=await opOf(w);
 const poisoned=async groups=>[...groups.map(g=>['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',[g.commitId,g.events.length]]),['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',[null,0]]];
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:poisoned,operation:op,baselineReceipt:rc(op)}),/NOT NULL|constraint/i);
 assert.equal(scratch(w).length,0,'a failed batch left no apply row behind');
 {const a=await ledger.read();assert.equal(a.appliedSeq,op.token.activatedSeq,'only the initial acknowledgement at the activation point: the ack never runs ahead of the apply');assert.equal(a.lastCommitId,null);}
 const out=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op});
 assert.equal(out.report.groups,3);assert.equal(scratch(w).length,3);
 const w2=await world();await seed(w2,4);
 const l2=sqlLedger(w2),op2=await opOf(w2,{limits:{pageLimit:50,maxPages:1}});
 const first=await SB.consumeJournal({db:w2.db,ledger:l2,apply:scratchApply(),operation:op2,baselineReceipt:rc(op2)});
 assert.equal(first.status,'acknowledged_to_watermark');
 await commit(w2,{commitId:'late',events:[ptr('film:m2',9)]});
 const seen=[];const next=await SB.consumeJournal({db:w2.db,ledger:l2,apply:scratchApply(seen),operation:op2});
 assert.deepEqual(seen.flatMap(c=>c.commits),['late'],'only what the journal holds beyond the stored ack is applied');assert.equal(next.status,'acknowledged_to_watermark');
}
{ // 4c. the previous ack is compared IN FULL; a stale writer and a replayed first ack change nothing; the guard is the exact control row; every transition is validated by the builder AND by the carrier
 const w=await world();await seed(w,2);
 const ledger=sqlLedger(w),op=await opOf(w);
 const passId=op.token.passId,A=op.token.baselines,V=n=>({...A,main:A.main+n});
 const mark=id=>sql(w.file,"SELECT seq FROM prediction_change_journal WHERE commit_id='"+id+"' AND kind='commit'")[0].seq;
 const a0={passId,appliedSeq:op.token.activatedSeq,lastCommitId:null,applied:V(0)},a1={passId,appliedSeq:mark('a1'),lastCommitId:'a1',applied:V(1)},a2={passId,appliedSeq:mark('a2'),lastCommitId:'a2',applied:V(2)};
 const st=(previous,next,extra=[],over={})=>[...extra,...SB.ackStatements({previous:previous&&{baselineReceipt:H,coverage:null,...previous,...over},next,operation:op,baselineReceipt:H,coverage:null,at:'2026-12-09T10:00:00.000Z'})];
 await ledger.commit(st(null,a0));
 await ledger.commit(st(a0,a1,[['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',['winner',1]]]));
 await assert.rejects(()=>ledger.commit(st(a0,a1,[['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',['loser',1]]])),/constraint/i,'a stale previous ack is refused');
 assert.deepEqual(scratch(w).map(r=>r.c),['winner']);
 await assert.rejects(()=>ledger.commit(st({...a1,lastCommitId:'zz'},a2)),/constraint/i,'a previous ack that differs only by its commit id is refused');
 await assert.rejects(()=>ledger.commit(st(null,a0)),/constraint/i,'a replayed first ack is refused');
 const otherBinding={...op,digest:'9'.repeat(64)};
 await assert.rejects(()=>ledger.commit(SB.ackStatements({previous:{...a1,baselineReceipt:H,coverage:undefined},next:a2,operation:otherBinding,baselineReceipt:H,coverage:null,at:'x'})),/constraint/i,'another binding cannot move the ack');
 assert.equal((await ledger.read(passId)).appliedSeq,a1.appliedSeq);
 // the previous baseline receipt and the previous canonical coverage are part of the compare-and-swap: a stale update at the SAME sequence cannot overwrite progress
 const cov1={passId,verified:{main:1,aux:0,recovery:0},stamp:'s1'},cov2={passId,verified:{main:2,aux:0,recovery:0},stamp:'s2'};
 await ledger.commit(SB.ackStatements({previous:{...a1,baselineReceipt:H,coverage:undefined},next:a1,operation:op,baselineReceipt:H,coverage:cov1,at:'x'}));
 assert.deepEqual((await ledger.read(passId)).coverage,cov1);
 await assert.rejects(()=>ledger.commit(SB.ackStatements({previous:{...a1,baselineReceipt:H,coverage:undefined},next:a1,operation:op,baselineReceipt:H,coverage:cov2,at:'x'})),/constraint/i,'a coverage-only update from a stale (older) coverage is refused');
 await assert.rejects(()=>ledger.commit(SB.ackStatements({previous:{...a1,baselineReceipt:'8'.repeat(64),coverage:cov1},next:a1,operation:op,baselineReceipt:H,coverage:cov2,at:'x'})),/constraint/i,'a different previous baseline receipt is refused');
 await ledger.commit(SB.ackStatements({previous:{...a1,baselineReceipt:H,coverage:cov1},next:a1,operation:op,baselineReceipt:H,coverage:cov2,at:'x'}));
 assert.deepEqual((await ledger.read(passId)).coverage,cov2);
 assert.throws(()=>SB.ackStatements({previous:{...a1},next:a1,operation:op,baselineReceipt:H,coverage:null,at:'x'}),/previous_ack_incomplete/);
 // the builder refuses an invalid transition instead of normalizing it
 const mk=(previous,next,o=op)=>()=>SB.ackStatements({previous:previous&&{baselineReceipt:H,coverage:null,...previous},next,operation:o,baselineReceipt:H,coverage:null,at:'x'});
 const T=/ack_transition_invalid/;
 assert.throws(mk(null,a1),T,'the first acknowledgement must be the activation point (not a later position)');
 assert.throws(mk(null,{...a0,applied:V(1)}),T,'the first acknowledgement carries exactly the baselines');
 assert.throws(mk(null,{...a0,lastCommitId:'a1'}),T,'the first acknowledgement names no commit');
 assert.throws(()=>SB.ackStatements({previous:null,next:a0,operation:op,baselineReceipt:H,coverage:cov1,at:'x'}),T,'the first acknowledgement carries no coverage');
 assert.throws(mk(null,{...a0,passId:'other'}),T,'the exact pass identity of the operation is required');
 assert.throws(mk(a1,{...a1,applied:{...a1.applied,main:a1.applied.main+1}}),T,'a same-position update must preserve every counter');
 assert.throws(mk(a1,{...a1,lastCommitId:null}),T,'a same-position update must preserve the marker');
 assert.throws(mk(a1,{...a2,applied:{...a1.applied}}),T,'advancing the position must advance applied progress');
 assert.throws(mk(a1,{...a2,lastCommitId:null}),T,'advancing the position must bind a commit marker');
 assert.throws(mk(a1,{...a2,applied:{...a1.applied,main:a1.applied.main-1}}),T,'a counter never goes down');
 assert.throws(mk({...a1,passId:'other'},a2),T);
 // the carrier refuses the same invalid transitions when the builder is bypassed (real SQL, with the apply statements of the batch rolled back WITH the refused ack)
 const raw=(q,extra=[])=>ledger.commit([...extra,[q,[]]]);
 const ins=['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',['rolled_back',1]];
 for(const [name,q] of [
  ['same-position counter increase','UPDATE prediction_shadow_ack SET applied_main=applied_main+1'],
  ['same-position marker cleared','UPDATE prediction_shadow_ack SET last_commit_id=NULL'],
  ['same-position marker changed','UPDATE prediction_shadow_ack SET last_commit_id=\'a2\''],
  ['position advance with unchanged counters','UPDATE prediction_shadow_ack SET applied_seq='+a2.appliedSeq+',last_commit_id=\'a2\''],
  ['position advance to a non-marker row','UPDATE prediction_shadow_ack SET applied_seq='+(a2.appliedSeq-1)+',last_commit_id=\'a2\',applied_main='+a2.applied.main],
  ['position advance naming another commit','UPDATE prediction_shadow_ack SET applied_seq='+a2.appliedSeq+',last_commit_id=\'a1\',applied_main='+a2.applied.main],
  ['counter ahead of the live stream counter','UPDATE prediction_shadow_ack SET applied_seq='+a2.appliedSeq+',last_commit_id=\'a2\',applied_main='+(a2.applied.main+5)],
  ['counter of a stream that moved without a commit','UPDATE prediction_shadow_ack SET applied_seq='+a2.appliedSeq+',last_commit_id=\'a2\',applied_main='+a2.applied.main+',applied_aux=applied_aux+1'],
  ['position moved with no marker','UPDATE prediction_shadow_ack SET applied_seq='+a2.appliedSeq+',last_commit_id=NULL,applied_main='+a2.applied.main],
 ])await assert.rejects(()=>raw(q,[ins]),/prediction_shadow_ack_transition|constraint/i,name+' is refused by the carrier'),assert.deepEqual(scratch(w).map(r=>r.c),['winner'],name+' rolled the apply statements of the batch back');
 await ledger.commit([['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',['a2',1]],...SB.ackStatements({previous:{...a1,baselineReceipt:H,coverage:cov2},next:a2,operation:op,baselineReceipt:H,coverage:cov2,at:'x'})]);
 assert.equal((await ledger.read(passId)).appliedSeq,a2.appliedSeq,'a valid advance bound to the real marker and the real generation lands');
}
{ // 4c2. the first acknowledgement: atomic with its apply statements, refused when it is not the live activation point
 const w=await world();await seed(w,1);
 const ledger=sqlLedger(w),op=await opOf(w),A=op.token.baselines;
 const ins=['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',['first',1]];
 const first=(next,cov=null)=>SB.ackStatements({previous:null,next,operation:op,baselineReceipt:H,coverage:cov,at:'x'});
 const ok={passId:op.token.passId,appliedSeq:op.token.activatedSeq,lastCommitId:null,applied:{...A}};
 // a carrier-level bypass of the builder: another position, a marker, other counters, coverage; the real control row is the reference
 for(const [name,col,val] of [['a later position','applied_seq',op.token.activatedSeq+1],['a commit marker','last_commit_id',"'a1'"],['non-baseline counter','applied_main',A.main+1],['coverage','coverage_json',"'{}'"]]){
  const st=first(ok);const q=st[2][0].replace('INSERT INTO prediction_shadow_ack(','INSERT INTO prediction_shadow_ack(');
  const cols=q.slice(q.indexOf('(')+1,q.indexOf(')')).split(',');const vals=[...st[2][1]];vals[cols.indexOf(col)]=typeof val==='string'&&val.startsWith("'")?val.slice(1,-1):val;
  if(col==='coverage_json'){vals[cols.indexOf('coverage_stamp')]='s';}
  await assert.rejects(()=>ledger.commit([ins,st[0],st[1],[q,vals]]),/initial_state|constraint/i,name+' is refused as a first row');
  assert.equal(scratch(w).length,0,name+': the apply statements rolled back with the refused first ack');
 }
 await ledger.commit([ins,...first(ok)]);
 assert.deepEqual(scratch(w).map(r=>r.c),['first'],'a valid first acknowledgement lands atomically with its apply statements');
}
{ // 4d. token, binding and baseline: no unpinned pass, no resume of another snapshot or manifest, no first ack without the initial snapshot receipt
 const w=await world();await seed(w,2);
 const op=await opOf(w),ledger=sqlLedger(w);
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:null,baselineReceipt:rc(op)}),/operation_required/,'a missing operation is refused');
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:{...op,token:{...op.token,journalHigh:99}},baselineReceipt:rc(op)}),/token_invalid/,'a forged token is refused');
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:{...op,manifestDigest:'f'.repeat(64)},baselineReceipt:rc(op)}),/operation_invalid/,'a manifest swapped under the same digest is refused');
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op}),/baseline_not_established/,'no first acknowledgement without the baseline receipt');
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:'nope'}),/baseline_not_established/);
 const otherOp=await opOf(w,{manifestDigest:'7'.repeat(64)});
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:rc(otherOp)}),/baseline_receipt_invalid/,'a receipt of another operation is refused');
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:{...rc(op),counts:{...COUNTS,films:9}}}),/baseline_receipt_invalid/,'a receipt whose measured counts differ from the reviewed ones is refused');
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:{...rc(op),digest:'1'.repeat(64)}}),/baseline_receipt_invalid/,'a receipt with a forged digest is refused');
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:H}),/baseline_not_established/,'a bare 64-hex string is not a receipt');
 assert.equal(await ledger.read(),null);assert.equal(scratch(w).length,0);
 await run(w,op);
 // a second snapshot of the same activation (another source inventory, another manifest) can never resume the first one's acknowledgement
 const other=await opOf(w,{token:await tokenOf(w,{loaderVersion:1,inventoryDigest:'d'.repeat(64)})});
 await assert.rejects(()=>run(w,other),/binding_mismatch/);
 const manifest=await opOf(w,{manifestDigest:'e'.repeat(64)});
 await assert.rejects(()=>run(w,manifest),/binding_mismatch/,'the same token with another manifest is another operation');
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger:null,apply:scratchApply(),operation:op}),/interfaces_required/);
 // a foreign ack row of another pass is never resumed from: the keyed read does not return it, and a ledger that ignores the pass id is caught by the pass identity check
 const w2=await world();await seed(w2,1);
 const op2=await opOf(w2),l2=sqlLedger(w2),B=op2.token.baselines;
 sql(w2.file,"INSERT INTO prediction_shadow_ack(pass_id,applied_seq,last_commit_id,applied_main,applied_aux,applied_recovery,binding_digest,baseline_receipt,coverage_stamp,updated_at) VALUES ('foreign',"+op2.token.activatedSeq+",NULL,"+B.main+","+B.aux+","+B.recovery+",'"+op2.digest+"','"+H+"','','x')");
 const bare={read:()=>l2.read(),commit:(...a)=>l2.commit(...a)}; // a misbehaving ledger: ignores the pass id and returns the foreign row
 await assert.rejects(()=>SB.consumeJournal({db:w2.db,ledger:bare,apply:scratchApply(),operation:op2,baselineReceipt:rc(op2)}),/foreign_ack/);
 const keyed=await SB.consumeJournal({db:w2.db,ledger:l2,apply:scratchApply(),operation:op2,baselineReceipt:rc(op2)});
 assert.equal(keyed.status,'acknowledged_to_watermark','the keyed read ignores the foreign activation row and the pass lands its own');
 assert.equal(sql(w2.file,'SELECT COUNT(*) n FROM prediction_shadow_ack')[0].n,2,'two activation rows coexist, one per pass');
 assert.equal((await l2.read('foreign')).bindingDigest,op2.digest,'the foreign row is untouched');
 const w3=await world({active:0});
 await assert.rejects(()=>SB.consumeJournal({db:w3.db,ledger:sqlLedger(w3),apply:scratchApply(),operation:op,baselineReceipt:rc(op)}),/not_ready/,'a journal that is not enabled is refused');
}
{ // 4e. a fence and reopen between the read and the batch moves the epoch: the ack batch refuses and nothing is applied
 const w=await world();await seed(w,2);
 const op=await opOf(w),inner=sqlLedger(w);
 const ledger={read:()=>inner.read(),async commit(statements,ack,previous){await fence(w);await reopen(w);return inner.commit(statements,ack,previous);}};
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:rc(op)}),/constraint|ack_unknown/i);
 assert.equal(scratch(w).length,0,'the apply rows rolled back with the refused ack');assert.equal(await inner.read(),null);
 await assert.rejects(()=>run(w,op),/fence_epoch_changed/,'the token is stale after the epoch moved');
 // a fenced journal: nothing is writable
 const w2=await world();await seed(w2,1);
 const op2=await opOf(w2);await fence(w2);
 await assert.rejects(()=>run(w2,op2),/not_ready: old_writers_not_open/);
}
// 4f. a group that does not validate is refused BEFORE any ack: the valid groups before it ARE applied and acknowledged, nothing of it or after it
const refused=async(label,mutate,code)=>{
 const w=await world();await seed(w,3);
 await mutate(w);
 const op=await opOf(w);
 const out=await run(w,op);
 assert.equal(out.status,'refused',label);assert.equal(out.report.refusal.code,code,label+': '+JSON.stringify(out.report.refusal));assert.equal(out.report.refusal.commitId,label==='missing generation'?'a3':'a2',label);
 const kept=label==='missing generation'?['a1','a2']:['a1'];
 assert.deepEqual(scratch(w).map(r=>r.c),kept,label+': only the valid prefix was applied');
 assert.equal((await sqlLedger(w).read()).lastCommitId,kept.at(-1),label+': the ack stops at the last valid group');
 return w;
};
await refused('tampered identity, row digest unchanged',async w=>{unlock(w,'prediction_change_journal_no_update');sql(w.file,"UPDATE prediction_change_journal SET evidence_json=replace(evidence_json,'\"filmId\":\"film:m1\"','\"filmId\":\"film:m2\"') WHERE commit_id='a2' AND family='pointer'");},'event_key_mismatch');
await refused('valid-looking marker with a missing ordinary row',async w=>{unlock(w,'prediction_change_journal_no_delete');sql(w.file,"DELETE FROM prediction_change_journal WHERE commit_id='a2' AND family='pointer'");},'group_incomplete');
await refused('bad commit digest',async w=>{unlock(w,'prediction_change_commit_no_update');sql(w.file,"UPDATE prediction_change_commit SET group_digest='"+'0'.repeat(64)+"' WHERE commit_id='a2'");},'group_digest_mismatch');
await refused('bad marker digest',async w=>{unlock(w,'prediction_change_journal_no_update');sql(w.file,"UPDATE prediction_change_journal SET evidence_digest='"+'0'.repeat(64)+"' WHERE commit_id='a2' AND kind='commit'");},'commit_marker_digest');
await refused('missing commit head',async w=>{unlock(w,'prediction_change_commit_no_delete');sql(w.file,"DELETE FROM prediction_change_commit WHERE commit_id='a2'");},'commit_head_missing');
{ // a missing generation: a commit whose counter moved twice leaves a gap; the group after the gap is not verified
 const w=await world();
 await commit(w,{commitId:'a1',events:[ptr('film:m1',1)]});
 await commit(w,{commitId:'a2',events:[ptr('film:m1',2)],extra:[[STEP.main,[]]]});
 await commit(w,{commitId:'a3',events:[ptr('film:m1',3)]});
 const out=await run(w,await opOf(w));
 assert.equal(out.status,'refused');assert.equal(out.report.refusal.commitId,'a3');assert.equal(out.report.refusal.code,'generation_not_verified');assert.match(out.report.refusal.detail,/generation_gap/);
 assert.deepEqual(scratch(w).map(r=>r.c),['a1','a2'],'the groups before the gap were applied and acknowledged');
}
{ // 4g. a counter that moved without a commit group is a coverage problem, never silently complete
 const w=await world();await seed(w,2);
 sql(w.file,'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
 const out=await run(w,await opOf(w));
 assert.equal(out.report.groups,2);assert.equal(out.status,'coverage_problem');assert.equal(out.acknowledgedToWatermark,false);
 assert.ok(out.coverage.problems.some(p=>p.stream==='main'&&p.code==='counter_without_commit'),JSON.stringify(out.coverage.problems));
}
{ // 4h. bounded work: many small misaligned groups, more commits than one coverage step, a legal group larger than a page, holdpoint and resume
 const small=await world();
 for(let i=1;i<=30;i++)await commit(small,{commitId:'s'+i,events:[ptr('film:m'+(1+i%3),i)]});
 const out=await run(small,await opOf(small,{limits:{pageLimit:3,maxPages:100}}));
 assert.equal(out.status,'acknowledged_to_watermark');assert.equal(out.report.groups,30);
 assert.ok(out.report.peakRows<=3,'the rows held at a time never exceed one page: '+out.report.peakRows);
 assert.ok(out.report.appliedBatches>=15,'groups of two rows never accumulate to the end of the journal: '+out.report.pages);
 assert.equal(scratch(small).length,30);
 // holdpoint plus resume equals one pass
 const one=await world();await seed(one,6);
 await run(one,await opOf(one));
 const w=await world();await seed(w,6);
 const op=await opOf(w,{limits:{pageLimit:2,maxPages:2}});
 let r=await run(w,op);
 assert.equal(r.status,'holdpoint');assert.equal(r.acknowledgedToWatermark,false);
 const mid=await sqlLedger(w).read();assert.ok(mid.appliedSeq<r.control.journalHigh);
 for(let i=0;i<10&&r.status!=='acknowledged_to_watermark';i++)r=await run(w,op);
 assert.equal(r.status,'acknowledged_to_watermark');
 assert.deepEqual(scratch(w),scratch(one),'holdpoint plus resume equals one pass');
 assert.equal((await sqlLedger(w).read()).appliedSeq,(await sqlLedger(one).read()).appliedSeq);
 // a legal group larger than a page is read across pages and applied and acknowledged as ONE batch
 const big=await world();
 await commit(big,{commitId:'big',events:Array.from({length:7},(_,i)=>ptr('film:m'+(1+i%3),i))});
 const b=await run(big,await opOf(big,{limits:{pageLimit:2,maxPages:5}}));
 assert.equal(b.report.groups,1);assert.equal(scratch(big)[0].e,7);assert.equal(b.status,'acknowledged_to_watermark');assert.ok(b.report.peakRows>=8,'the whole legal group is held once: '+b.report.peakRows);assert.equal(b.report.rowsRead,8+0,'every returned row is counted once for a group read in one run of pages');
 // measured limits REFUSE, never split or cap silently
 const cap=await world();
 await commit(cap,{commitId:'big',events:Array.from({length:7},(_,i)=>ptr('film:m'+(1+i%3),i))});
 const refusedBig=await run(cap,await opOf(cap,{limits:{pageLimit:2,maxPages:5,maxGroupRows:3}}));
 assert.equal(refusedBig.status,'resource_limited');assert.deepEqual(refusedBig.report.limited,{limit:'maxGroupRows',measured:4,atLeast:true},'refused while reading, at the first row beyond the limit');assert.ok(refusedBig.report.peakRows<8,'the oversized group was never materialized: '+refusedBig.report.peakRows);{const r=await sqlLedger(cap).read();assert.equal(r.appliedSeq,0+refusedBig.control.activatedSeq,'only the initial acknowledgement exists');assert.equal(r.lastCommitId,null);}assert.equal(scratch(cap).length,0);
 const st=await world();await seed(st,2);
 const refusedStatements=await run(st,await opOf(st,{limits:{pageLimit:50,maxPages:5,maxWriteStatements:3}}));
 assert.equal(refusedStatements.status,'resource_limited');assert.equal(refusedStatements.report.limited.limit,'maxWriteStatements');assert.equal(scratch(st).length,0,'nothing of a refused batch applied');
}
{ // 4i. a commit that arrives after the last read is not hidden by an empty read: the closing status says the journal moved
 const w=await world();await seed(w,2);
 const op=await opOf(w);
 let armed=true;
 const db={prepare:q=>({bind:(...a)=>{const b=w.db.prepare(q).bind(...a);b.__q=q;return b;}}),async batch(list){const res=await w.db.batch(list);if(armed&&list.length===1&&list[0].__q?.includes('FROM prediction_change_journal WHERE seq>?')&&res[0].results.length===0){armed=false;await commit(w,{commitId:'arrived',events:[ptr('film:m3',1)]});}return res;}};
 const out=await SB.consumeJournal({db,ledger:sqlLedger(w),apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
 assert.equal(out.status,'journal_moved');assert.equal(out.acknowledgedToWatermark,false,'a moved high-water is never reported as caught up');
 const next=await run(w,op);
 assert.equal(next.status,'acknowledged_to_watermark');assert.ok(scratch(w).some(r=>r.c==='arrived'));
}
{ // 4j. an uncertain ack receipt is read back, never blindly retried
 const w=await world();await seed(w,2);
 const op=await opOf(w),inner=sqlLedger(w);
 const landed={read:()=>inner.read(),async commit(s,a,p){await inner.commit(s,a,p);throw new Error('receipt lost');}};
 const ok=await SB.consumeJournal({db:w.db,ledger:landed,apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
 assert.equal(ok.status,'acknowledged_to_watermark','a batch that landed before the error is recognized by the read-back');assert.equal(scratch(w).length,2);
 const w2=await world();await seed(w2,2);
 const op2=await opOf(w2),in2=sqlLedger(w2);
 const notLanded={read:()=>in2.read(),async commit(){throw new Error('network');}};
 await assert.rejects(()=>SB.consumeJournal({db:w2.db,ledger:notLanded,apply:scratchApply(),operation:op2,baselineReceipt:rc(op2)}),/network/);
 assert.equal(scratch(w2).length,0);assert.equal(await in2.read(),null);
 const w3=await world();await seed(w3,2);
 const op3=await opOf(w3),in3=sqlLedger(w3);
 let reads=0;
 const blind={async read(){if(reads++>0)throw new Error('unreadable');return in3.read();},async commit(s,a,p){await in3.commit(s,a,p);throw new Error('receipt lost');}};
 await assert.rejects(()=>SB.consumeJournal({db:w3.db,ledger:blind,apply:scratchApply(),operation:op3,baselineReceipt:rc(op3)}),/ack_unknown/,'an unreadable store after an uncertain commit stops the pass');
}

// ---- 4k. review round 2: baseline receipt, initial acknowledgement, exact coverage-only persistence, applied-stream order, actual resource accounting, closing exactness -----------------------------
const hookDb=(w,{onJournalQuery=null,onEmptyJournal=null,filterJournal=null}={})=>{
 let armed=true;
 return {prepare:q=>({bind:(...a)=>{const b=w.db.prepare(q).bind(...a);b.__q=q;return b;}}),
  async batch(list){
   let res=await w.db.batch(list);
   const isJournal=list.length===1&&list[0].__q?.includes('FROM prediction_change_journal WHERE seq>?');
   if(isJournal){
    if(filterJournal)res=res.map(r=>({...r,results:r.results.filter(filterJournal)}));
    if(onJournalQuery)onJournalQuery(res[0].results);
    if(armed&&onEmptyJournal&&res[0].results.length===0){armed=false;await onEmptyJournal();}
   }
   return res;
  }};
};
{ // the baseline receipt is a typed integration contract; the first acknowledgement is written at the activation point, so a journal with no change after activation is resumable and closes
 const w=await world();
 const op=await opOf(w),ledger=sqlLedger(w);
 const receipt=rc(op);
 assert.equal(receipt.kind,'prediction_p8_baseline_receipt');assert.equal(receipt.operationDigest,op.digest);assert.deepEqual(receipt.counts,COUNTS);
 assert.equal(SB.verifyBaselineReceipt(receipt,op),receipt);assert.equal(SB.expectedReceiptDigest(op),receipt.digest);
 assert.throws(()=>SB.baselineReceiptOf({operation:op,counts:{...COUNTS,recorded:5}}),/baseline_receipt_invalid/,'measured counts that differ from the reviewed ones');
 assert.throws(()=>SB.baselineReceiptOf({operation:op,counts:{...COUNTS,inventoried:7}}),/baseline_receipt_invalid/);
 const first=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:receipt,now:()=>'2026-12-09T10:00:00.000Z'});
 assert.equal(first.status,'acknowledged_to_watermark','an empty journal after activation is not no_ack_yet forever');assert.equal(first.report.groups,0);
 const row=await ledger.read();
 assert.equal(row.appliedSeq,op.token.activatedSeq);assert.equal(row.lastCommitId,null,'the initial acknowledgement sits at the activation point with a null commit id');assert.equal(row.baselineReceipt,receipt.digest);
 const again=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op});
 assert.equal(again.status,'acknowledged_to_watermark','and a second pass resumes from it without a receipt');
 await commit(w,{commitId:'after',events:[ptr('film:m1',1)]});
 const third=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op});
 assert.equal(third.status,'acknowledged_to_watermark');assert.deepEqual(scratch(w).map(r=>r.c),['after']);
 // a stored row whose baseline receipt is not the one of this operation is never resumed, even with a well-formed 64-hex value
 const w2=await world();const op2=await opOf(w2);
 sql(w2.file,"INSERT INTO prediction_shadow_ack(pass_id,applied_seq,last_commit_id,applied_main,applied_aux,applied_recovery,binding_digest,baseline_receipt,coverage_stamp,updated_at) VALUES ('"+op2.token.passId+"',"+op2.token.activatedSeq+",NULL,"+op2.token.baselines.main+","+op2.token.baselines.aux+","+op2.token.baselines.recovery+",'"+op2.digest+"','"+H+"','','x')");
 await assert.rejects(()=>SB.consumeJournal({db:w2.db,ledger:sqlLedger(w2),apply:scratchApply(),operation:op2}),/baseline_receipt_mismatch/);
}
{ // coverage-only persistence: it fails before the write, the receipt is lost after the commit, and a stale same-sequence update. No falsely acknowledged result in any of them.
 const arrive=w=>async()=>{await commit(w,{commitId:'arrived',events:[ptr('film:m3',1)]});};
 const setup=async()=>{const w=await world();await seed(w,2);return {w,op:await opOf(w),inner:sqlLedger(w)};};
 const coverageOnly=(a,p)=>p&&a.appliedSeq===p.appliedSeq;
 { // before the write: the old same-sequence checkpoint is still stored; the pass says so
  const {w,op,inner}=await setup();
  const ledger={read:()=>inner.read(),async commit(s,a,p){if(coverageOnly(a,p))throw new Error('network');return inner.commit(s,a,p);}};
  const out=await SB.consumeJournal({db:hookDb(w,{onEmptyJournal:arrive(w)}),ledger,apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
  assert.equal(out.status,'coverage_unpersisted');assert.equal(out.acknowledgedToWatermark,false);assert.equal(out.report.coveragePersist.landed,false);
  const stored=await inner.read();assert.equal(stored.coverage.verified.main,op.token.counters.main,'the old checkpoint is what is stored');assert.equal(stored.appliedSeq,out.ack.appliedSeq,'the applied prefix stays acknowledged');
  assert.equal(scratch(w).length,2);
 }
 { // the receipt is lost AFTER the commit landed: the read-back of the exact new state recognizes it
  const {w,op,inner}=await setup();
  const ledger={read:()=>inner.read(),async commit(s,a,p){await inner.commit(s,a,p);if(coverageOnly(a,p))throw new Error('receipt lost');}};
  const out=await SB.consumeJournal({db:hookDb(w,{onEmptyJournal:arrive(w)}),ledger,apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
  assert.equal(out.status,'journal_moved');assert.equal(out.report.coveragePersist,null);
  assert.equal((await inner.read()).coverage.verified.main,op.token.counters.main+1,'the new coverage is durable');
 }
 { // a stale same-sequence update: another writer moved the coverage meanwhile; the compare-and-swap refuses and the read-back is neither state
  const {w,op,inner}=await setup();
  const other={passId:op.token.passId,verified:{main:1,aux:0,recovery:0},stamp:'other'};
  const ledger={read:()=>inner.read(),async commit(s,a,p){if(coverageOnly(a,p))sql(w.file,"UPDATE prediction_shadow_ack SET coverage_json='"+JSON.stringify(other)+"',coverage_stamp='"+MC.digestOf(other)+"'");return inner.commit(s,a,p);}};
  await assert.rejects(()=>SB.consumeJournal({db:hookDb(w,{onEmptyJournal:arrive(w)}),ledger,apply:scratchApply(),operation:op,baselineReceipt:rc(op)}),/ack_unknown/);
  assert.deepEqual((await inner.read()).coverage,other,'the other writer progress was not overwritten');
 }
 { // the old unsafe shortcut: ANY defined coverage after a failed coverage write was taken as proof it landed
  const {w,op,inner}=await setup();
  let n=0;
  const ledger={read:()=>inner.read(),async commit(s,a,p){n++;if(coverageOnly(a,p))throw new Error('rejected before write');return inner.commit(s,a,p);}};
  const out=await SB.consumeJournal({db:hookDb(w,{onEmptyJournal:arrive(w)}),ledger,apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
  assert.notEqual(out.status,'acknowledged_to_watermark');assert.ok(out.report.coveragePersist);
 }
}
{ // applied-stream order: coverage is independent evidence, not applied progress
 const w=await world();await seed(w,3);
 const op=await opOf(w);
 const out=await SB.consumeJournal({db:hookDb(w,{filterJournal:r=>r.commitId!=='a1'}),ledger:sqlLedger(w),apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
 assert.equal(out.status,'refused');assert.equal(out.report.refusal.code,'generation_out_of_order','a complete later group with the earlier generation omitted from the consumed prefix');assert.equal(out.report.refusal.commitId,'a2');
 assert.equal(scratch(w).length,0,'nothing of the refused group, nor after it, was applied');
 const row=await sqlLedger(w).read();assert.equal(row.appliedSeq,op.token.activatedSeq,'and the refused group is never certified as applied');
 // the unit check of the head: the group must be exactly applied + 1
 const dg=SB.groupDigestOf([]);
 assert.equal(SB.headProblem({raw:[]},{stream:'main',generation:1,event_count:0,group_digest:dg},{main:3,aux:0,recovery:0},{main:0,aux:0,recovery:0}),null);
 assert.equal(SB.headProblem({raw:[]},{stream:'main',generation:2,event_count:0,group_digest:dg},{main:3,aux:0,recovery:0},{main:0,aux:0,recovery:0}),'generation_out_of_order');
 assert.equal(SB.headProblem({raw:[]},{stream:'main',generation:1,event_count:0,group_digest:dg},{main:3,aux:0,recovery:0},{main:1,aux:0,recovery:0}),'generation_out_of_order','a replayed generation is out of order too');
 // ordinary real producer groups across all three streams, interleaved, resume included
 const m=await world();
 await commit(m,{commitId:'m1',events:[ptr('film:m1',1)]});
 await commit(m,{stream:'aux',commitId:'x1',events:[ptr('film:m2',1)]});
 await commit(m,{stream:'recovery',commitId:'r1',events:[ptr('film:m3',1)]});
 await commit(m,{commitId:'m2',events:[ptr('film:m1',2)]});
 await commit(m,{stream:'aux',commitId:'x2',events:[ptr('film:m2',2)]});
 const mop=await opOf(m,{limits:{pageLimit:50,maxPages:2}});
 let r=await run(m,mop);
 for(let i=0;i<8&&r.status!=='acknowledged_to_watermark';i++)r=await run(m,mop);
 assert.equal(r.status,'acknowledged_to_watermark');assert.deepEqual(scratch(m).map(x=>x.c),['m1','m2','r1','x1','x2']);
 await commit(m,{stream:'recovery',commitId:'r2',events:[ptr('film:m3',2)]});
 assert.equal((await run(m,mop)).status,'acknowledged_to_watermark');assert.equal(scratch(m).length,6,'the next group of a stream resumes from the applied vector derived from the journal');
}
{ // actual resource bounds and accounting
 const tally={pages:0,rows:0,bytes:0};
 const enc=new TextEncoder();
 const small=await world();
 for(let i=1;i<=12;i++)await commit(small,{commitId:'s'+i,events:[ptr('film:m'+(1+i%3),i)]});
 const out=await SB.consumeJournal({db:hookDb(small,{onJournalQuery:rows=>{tally.pages++;tally.rows+=rows.length;tally.bytes+=rows.reduce((n,r)=>n+enc.encode(r.evidenceJson).length,0);}}),ledger:sqlLedger(small),apply:scratchApply(),operation:await opOf(small,{limits:{pageLimit:3,maxPages:100}}),baselineReceipt:rc(await opOf(small,{limits:{pageLimit:3,maxPages:100}}))});
 assert.equal(out.status,'acknowledged_to_watermark');
 assert.equal(out.report.readPages,tally.pages,'physical read pages');assert.equal(out.report.rowsRead,tally.rows,'every returned row, including the discarded misaligned tails');assert.equal(out.report.bytesRead,tally.bytes,'every returned UTF-8 byte');
 assert.ok(out.report.rowsRead>24,'tails that are re-read are counted again: '+out.report.rowsRead);
 assert.ok(out.report.readPages>out.report.appliedBatches,'physical reads and applied batches are separate counts');
 assert.ok(out.report.readsByCategory.journal>0&&out.report.readsByCategory.coverage>0&&out.report.readsByCategory.heads>0&&out.report.readsByCategory.appliedVector===undefined,'the applied vector is read from the acknowledgement row, not derived from the journal: '+JSON.stringify(out.report.readsByCategory));
 // physical reads are bounded by maxPages, not by applied batches
 const cap=await world();await seed(cap,6);
 const cop=await opOf(cap,{limits:{pageLimit:2,maxPages:3}});
 const held=await run(cap,cop);
 assert.equal(held.status,'holdpoint');assert.ok(held.report.readPages<=3,'maxPages counts physical journal reads: '+held.report.readPages);
 // a legal group larger than the page needs a budget that covers it; one that does not is a holdpoint with nothing applied, never a split
 const lg=await world();
 await commit(lg,{commitId:'big',events:Array.from({length:9},(_,i)=>ptr('film:m'+(1+i%3),i))});
 const starved=await run(lg,await opOf(lg,{limits:{pageLimit:2,maxPages:3}}));
 assert.equal(starved.status,'holdpoint');assert.equal(scratch(lg).length,0,'a group is never split across acknowledgements');
 // the byte limit is enforced while reading; the valid prefix before the oversized group stays acknowledged
 const by=await world();
 await commit(by,{commitId:'s1',events:[ptr('film:m1',1)]});
 await commit(by,{commitId:'big',events:Array.from({length:8},(_,i)=>ptr('film:m'+(1+i%3),i))});
 const bop=await opOf(by,{limits:{pageLimit:50,maxPages:5,maxGroupBytes:700}});
 const bo=await run(by,bop);
 assert.equal(bo.status,'resource_limited');assert.equal(bo.report.limited.limit,'maxGroupBytes');assert.equal(bo.report.limited.atLeast,true);assert.ok(bo.report.limited.measured>700);
 assert.deepEqual(scratch(by).map(r=>r.c),['s1']);assert.equal((await sqlLedger(by).read()).lastCommitId,'s1');
 // the coverage step bound is the operation's, not a free override
 const cs=await world();await seed(cs,2);
 const csop=await opOf(cs,{limits:{pageLimit:50,maxPages:5,coverageSteps:1}});
 const co=await SB.consumeJournal({db:hookDb(cs,{onEmptyJournal:async()=>{await commit(cs,{commitId:'arrived',events:[ptr('film:m3',1)]});}}),ledger:sqlLedger(cs),apply:scratchApply(),operation:csop,baselineReceipt:rc(csop)});
 assert.equal(co.report.coverageSteps,co.report.appliedBatches+1,'one coverage step per applied batch and the bounded closing steps');
 assert.equal(co.report.appliedBatches>0,true);
}
{ // the minimum write allowance (3) is enough for the initial acknowledgement and a coverage-only batch; an ordinary apply over the budget is still refused; an impossible one never reaches the ledger
 const w=await world();await seed(w,1);
 const op=await opOf(w,{limits:{pageLimit:50,maxPages:5,maxWriteStatements:3}});
 let commits=0;const inner=sqlLedger(w);
 const counting={read:()=>inner.read(),async commit(s,a,p){commits++;assert.ok(s.length<=3,'every batch fits the allowance');return inner.commit(s,a,p);}};
 const over=await SB.consumeJournal({db:w.db,ledger:counting,apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
 assert.equal(over.status,'resource_limited');assert.equal(over.report.limited.limit,'maxWriteStatements');assert.equal(commits,2,'only the initial acknowledgement and the closing coverage-only batch (3 statements each) were written');assert.equal(scratch(w).length,0);
 const e=await world();const eop=await opOf(e,{limits:{pageLimit:50,maxPages:5,maxWriteStatements:3}});
 const empty=await SB.consumeJournal({db:hookDb(e,{onEmptyJournal:async()=>{await commit(e,{commitId:'arrived',events:[ptr('film:m3',1)]});}}),ledger:{...sqlLedger(e),async commit(st,ak,pv){assert.ok(st.length<=3);return sqlLedger(e).commit(st,ak,pv);}},apply:scratchApply(),operation:eop,baselineReceipt:rc(eop)});
 assert.equal(empty.status,'journal_moved','the initial and the coverage-only batches both fit an allowance of exactly 3');
  assert.throws(()=>SB.operationBinding({token:op.token,manifestDigest:H,counts:COUNTS,limits:{pageLimit:50,maxPages:5,maxWriteStatements:2}}),/limits_invalid/);
}
{ // closing exactness: a fence and reopen, or another writer of the ack, between the last read and the close is not certified; the valid prefix stays
 const w=await world();await seed(w,2);
 const op=await opOf(w);
 const out=await SB.consumeJournal({db:hookDb(w,{onEmptyJournal:async()=>{await fence(w);await reopen(w);}}),ledger:sqlLedger(w),apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
 assert.equal(out.status,'binding_changed');assert.equal(out.acknowledgedToWatermark,false);assert.ok(out.report.bindingProblems.includes('fence_epoch_changed'),'an epoch change is caught even when no new group arrived');
 assert.equal(scratch(w).length,2,'the applied prefix is retained');assert.equal((await sqlLedger(w).read()).appliedSeq,out.ack.appliedSeq);
 const w2=await world();await seed(w2,2);
 const op2=await opOf(w2),inner=sqlLedger(w2);
 const stray={passId:op2.token.passId,verified:{main:0,aux:0,recovery:0},stamp:'stray'};
 const o2=await SB.consumeJournal({db:hookDb(w2,{onEmptyJournal:async()=>{sql(w2.file,"UPDATE prediction_shadow_ack SET coverage_json='"+JSON.stringify(stray)+"',coverage_stamp='"+MC.digestOf(stray)+"'");}}),ledger:inner,apply:scratchApply(),operation:op2,baselineReceipt:rc(op2)});
 assert.equal(o2.status,'binding_changed');assert.ok(o2.report.bindingProblems.includes('ack_changed'),'another writer of the acknowledgement is detected at the close');assert.equal(o2.acknowledgedToWatermark,false);
}

// ---- 6. AIR-924 (G2): the durable acknowledgement carrier, staged and unnumbered. Proven on the real 0064/0068 schema; nothing is applied anywhere ------------------------------------------------------
import {sqliteSync} from './sqlite-session.mjs';
const dump=file=>{ // every object and every row of the predecessor, as one comparable value
 const objs=sql(file,"SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name");
 const rows={};for(const o of objs.filter(o=>o.type==='table'&&!o.name.startsWith('sqlite_')))rows[o.name]=JSON.stringify(sql(file,'SELECT * FROM "'+o.name+'"'));
 return {objs,rows};
};
{ // 6a. populated predecessor: the file adds exactly the carrier (one table, its autoindex and five triggers), touches no existing object or row, inserts no row, and every writer and the control row keep working
 const w=await flowWorld({films:4,schema:74});// the predecessor chain (0074): the carrier is applied on top
 const g=sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(w.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(w.file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;
 sql(w.file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);
 await seed(w,3);
 const before=dump(w.file),ver=sql(w.file,'SELECT * FROM schema_contract');
 sql(w.file,CARRIER);
 const after=dump(w.file);
 const beforeKeys=new Set(before.objs.map(o=>o.type+':'+o.name));
 const added=after.objs.filter(o=>!beforeKeys.has(o.type+':'+o.name)).map(o=>o.type+':'+o.name).sort();
 assert.deepEqual(added,['index:sqlite_autoindex_prediction_shadow_ack_1','table:prediction_shadow_ack','trigger:prediction_shadow_ack_identity_fixed','trigger:prediction_shadow_ack_initial_state','trigger:prediction_shadow_ack_no_delete','trigger:prediction_shadow_ack_no_replace','trigger:prediction_shadow_ack_transition'],'the carrier adds exactly its table and five triggers');
 for(const o of before.objs)assert.deepEqual(after.objs.find(x=>x.type===o.type&&x.name===o.name),o,'existing object untouched: '+o.name);
 for(const [t,rows] of Object.entries(before.rows))assert.equal(after.rows[t],rows,'existing rows untouched: '+t);
 assert.equal(after.rows.prediction_shadow_ack,'[]','the carrier inserts no row');
 assert.deepEqual(sql(w.file,'SELECT * FROM schema_contract'),ver,'no schema version change here: the bump belongs to the numbered delivery');
 assert.equal(sql(w.file,'PRAGMA integrity_check')[0].integrity_check,'ok');assert.deepEqual(sql(w.file,'PRAGMA foreign_key_check'),[]);
 await commit(w,{commitId:'after1',events:[ptr('film:m1',9)]}); // the instrumented old writers and the control row are unaffected
 assert.equal((await MC.readControl(w.db)).journalActive,true);
 sql(w.file,'CREATE TABLE shadow_scratch (commit_id TEXT PRIMARY KEY, events INTEGER NOT NULL) STRICT'); // the injected apply's own scratch target, created after the comparison
 const op=await opOf(w);const out=await run(w,op);assert.equal(out.status,'acknowledged_to_watermark','the dormant consumer runs on a database that carries the staged file');
 assert.equal(SB.ACK_BATCH_STATEMENTS,3,'the shape change added columns, not statements: the structural minimum of the ack batch stays 3');
}
{ // 6b. the carrier refuses a writer that bypasses the module: initial state, identity, delete, replace, typed columns, coverage shape
 const w=await world();
 const c=await MC.readControl(w.db),B=c.baselines??{main:c.main_gen0,aux:c.aux_gen0,recovery:c.recovery_rev0};
 const ctl=sql(w.file,'SELECT activated_seq a,main_gen0 m,aux_gen0 x,recovery_rev0 r FROM prediction_migration_control')[0];
 const ins=(seq,m,x,r,over='')=>`INSERT ${over} INTO prediction_shadow_ack(pass_id,applied_seq,last_commit_id,applied_main,applied_aux,applied_recovery,binding_digest,baseline_receipt,coverage_stamp,updated_at) VALUES ('p',${seq},NULL,${m},${x},${r},'b','r','','t')`;
 const bad=(q,re,why)=>assert.throws(()=>sql(w.file,q),re,why);
 bad(ins(ctl.a+1,ctl.m,ctl.x,ctl.r),/initial_state/,'the first row must be the activation point of the live control row');
 bad(ins(ctl.a,ctl.m+1,ctl.x,ctl.r),/initial_state/,'the first row carries exactly the baselines');
 bad(ins(ctl.a,ctl.m,ctl.x,ctl.r).replace("'p',"+ctl.a+",NULL","'p',"+ctl.a+",'c1'"),/initial_state/,'the first row names no commit');
 sql(w.file,ins(ctl.a,ctl.m,ctl.x,ctl.r));
 bad('DELETE FROM prediction_shadow_ack',/retired_with_the_journal/,'no delete: the row is retired with the journal by a DROP');
 bad(ins(ctl.a,ctl.m,ctl.x,ctl.r,'OR REPLACE'),/one_row_per_activation/,'REPLACE cannot bypass the delete trigger');
 bad("UPDATE prediction_shadow_ack SET binding_digest='x'",/identity_fixed/);bad("UPDATE prediction_shadow_ack SET baseline_receipt='x'",/identity_fixed/);bad("UPDATE prediction_shadow_ack SET pass_id='q'",/identity_fixed/);
 bad('UPDATE prediction_shadow_ack SET applied_seq=applied_seq-1',/transition/,'position cannot go back');
 for(const k of ['applied_main','applied_aux','applied_recovery'])bad(`UPDATE prediction_shadow_ack SET ${k}=${k}+1`,/transition/,k+' cannot move on its own');
 bad("UPDATE prediction_shadow_ack SET coverage_stamp='s'",/constraint/i,'a stamp without coverage json is refused');
 bad("UPDATE prediction_shadow_ack SET coverage_json='not json',coverage_stamp='s'",/constraint/i,'coverage must be valid JSON');
 bad("UPDATE prediction_shadow_ack SET applied_main='x'",/constraint|datatype|cannot store/i,'STRICT typing');
 sql(w.file,"UPDATE prediction_shadow_ack SET coverage_json='{}',coverage_stamp='s1',updated_at='t2'"); // a coverage-only update is the one legal same-position change
 assert.deepEqual(sql(w.file,'SELECT applied_seq s,applied_main m,coverage_stamp c FROM prediction_shadow_ack'),[{s:ctl.a,m:ctl.m,c:'s1'}]);
 const w0=await world({active:0});
 assert.throws(()=>sql(w0.file,ins(0,0,0,0)),/initial_state/,'no acknowledgement while the journal is not active');
}
{ // 6c. cost of the applied vector, measured on the real schema: the persisted counters are one keyed row read; the earlier prefix aggregate is linear in the acknowledged prefix; the keyed per-stream alternative grows with the UNACKNOWLEDGED suffix
 const steps=(file,q)=>{const r=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+q+';\n',encoding:'utf8'});const m=/VM-steps: (\d+)/.exec(r.stdout+r.stderr);assert.ok(m,'sqlite reports VM steps: '+r.stderr);return Number(m[1]);};
 const plan=(file,q)=>sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+q+';\n',encoding:'utf8'}).stdout.replace(/\s+/g,' ');
 const KEYED=stream=>"SELECT c.generation FROM prediction_change_commit c WHERE c.stream='"+stream+"' AND EXISTS (SELECT 1 FROM prediction_change_journal j WHERE j.commit_id=c.commit_id AND j.kind='commit' AND j.seq<=?) ORDER BY c.generation DESC LIMIT 1";
 const PROJECTION="SELECT pass_id,applied_seq,last_commit_id,applied_main,applied_aux,applied_recovery,binding_digest,baseline_receipt,coverage_json,coverage_stamp FROM prediction_shadow_ack WHERE pass_id=?";
 const sizes=[300,1200,4800],audit=[],persisted=[],keyed=[],plans={};
 const cov=JSON.stringify({passId:'p',verified:{main:1600,aux:1600,recovery:1600},stamp:'s'.repeat(64),filler:'x'.repeat(300)}); // a realistically sized stamped coverage checkpoint
 for(const N of sizes){
  const w=await world({active:0});
  unlock(w,'prediction_shadow_ack_transition','prediction_shadow_ack_initial_state'); // the measurement row is inserted directly, as a state the module would have reached
  const g={main:0,aux:0,recovery:0},st=['main','aux','recovery'];let q='BEGIN;';
  for(let i=1;i<=N;i++){const k=st[i%3];g[k]++;
   q+=`INSERT INTO prediction_change_commit VALUES('m${i}','${k}',${g[k]},'d',2,'w','2026-12-09T00:00:00.000Z');INSERT INTO prediction_change_journal(commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES('m${i}','pointer','e${i}','changed','d','{}'),('m${i}','commit','commit','commit','d','{}');`;}
  sql(w.file,q+'COMMIT;');
  const hi=sql(w.file,'SELECT MAX(seq) m FROM prediction_change_journal')[0].m,fixed=2*300; // the ack stays at the 300th commit while the journal (the unacknowledged suffix) grows
  for(const id of ['p','q1','q2'])sql(w.file,`INSERT INTO prediction_shadow_ack(pass_id,applied_seq,last_commit_id,applied_main,applied_aux,applied_recovery,binding_digest,baseline_receipt,coverage_json,coverage_stamp,updated_at) VALUES ('${id}',${fixed},'m300',100,100,100,'b','r','${cov}','${'s'.repeat(64)}','t')`);
  audit.push(steps(w.file,SB.APPLIED_SQL.replace('?',hi)));
  persisted.push(steps(w.file,PROJECTION.replace('?',"'p'")));
  keyed.push(['main','aux','recovery'].reduce((n,k)=>n+steps(w.file,KEYED(k).replace('?',fixed)),0));
  if(N===sizes[0]){plans.audit=plan(w.file,SB.APPLIED_SQL.replace('?',hi));plans.keyed=plan(w.file,KEYED('main').replace('?',fixed));plans.projection=plan(w.file,PROJECTION.replace('?',"'p'"));}
  assert.deepEqual(await SB.appliedVectorAudit(w.db,{baselines:{main:0,aux:0,recovery:0}},hi),g);
 }
 assert.ok(/SEARCH prediction_change_journal USING INTEGER PRIMARY KEY \(rowid<\?\)/.test(plans.audit),'the derivation range-scans every journal row at or below the acknowledged sequence: '+plans.audit);
 assert.ok(/SEARCH prediction_shadow_ack USING (INDEX sqlite_autoindex_prediction_shadow_ack_1|PRIMARY KEY)/.test(plans.projection)||/pass_id=\?/.test(plans.projection),'the ledger projection is a keyed lookup by pass_id: '+plans.projection);
 assert.ok(audit[1]>audit[0]*3&&audit[2]>audit[1]*3,'the derived aggregate (acknowledged at the journal high-water here) grows linearly: '+audit.join(','));
 assert.ok(persisted.every(n=>n===persisted[0]),'the full keyed ledger projection (coverage included, three activation rows present) costs the same at every size: '+persisted.join(','));
 assert.ok(keyed[1]>keyed[0]&&keyed[2]>keyed[1],'the keyed per-stream alternative grows with the unacknowledged suffix even at a fixed acknowledged position: '+keyed.join(','));
 assert.ok(keyed[2]>persisted[2]*10&&audit[2]>persisted[2]*50,'at the largest size both alternatives cost far more than the keyed row read');
 // the changed compare-and-swap: statement count and UTF-8 payload of the real batches (the carrier adds columns to the compared state, not statements)
 const w=await world();await seed(w,2);const op=await opOf(w),A=op.token.baselines,passId=op.token.passId;
 const mark=sql(w.file,"SELECT seq FROM prediction_change_journal WHERE commit_id='a1' AND kind='commit'")[0].seq;
 const a0={passId,appliedSeq:op.token.activatedSeq,lastCommitId:null,applied:{...A}},a1={passId,appliedSeq:mark,lastCommitId:'a1',applied:{...A,main:A.main+1}};
 const bytes=st=>new TextEncoder().encode(JSON.stringify(st)).length;
 const initial=SB.ackStatements({previous:null,next:a0,operation:op,baselineReceipt:rc(op).digest,coverage:null,at:'2026-12-09T10:00:00.000Z'});
 const update=SB.ackStatements({previous:{...a0,baselineReceipt:rc(op).digest,coverage:undefined},next:a1,operation:op,baselineReceipt:rc(op).digest,coverage:JSON.parse(cov),at:'2026-12-09T10:00:00.000Z'});
 assert.equal(initial.length,3);assert.equal(update.length,3);
 console.log('applied vector VM steps (commits '+sizes.join('/')+'): derived at high-water '+audit.join('/')+', keyed per-stream (ack fixed at commit 300) '+keyed.join('/')+', persisted keyed projection with coverage '+persisted.join('/'));
 console.log('ack batch payload UTF-8 bytes (statements+params): initial '+bytes(initial)+', update with a '+new TextEncoder().encode(cov).length+'-byte coverage checkpoint '+bytes(update)+'; plans: '+JSON.stringify(plans));
}
{ // 6d. resume correctness across the three streams: after every interrupted pass the persisted vector equals the vector derived from the journal at the acknowledged sequence, coverage is independent, and the pass finishes with the stream counters
 const w=await world();
 const order=['main','aux','recovery','main','main','recovery','aux','aux','main','recovery'];
 for(let i=0;i<order.length;i++)await commit(w,{stream:order[i],commitId:'t'+i,events:[ptr('film:m'+(1+i%3),i+1)]});
 const op=await opOf(w,{limits:{pageLimit:4,maxPages:2}});
 const rcpt=rc(op),ledger=sqlLedger(w);let passes=0,last=null;
 for(;passes<40;passes++){
  const out=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:rcpt,now:()=>'2026-12-09T10:00:00.000Z'});
  const ack=await ledger.read(op.token.passId);
  assert.deepEqual(ack.applied,await SB.appliedVectorAudit(w.db,op.token,ack.appliedSeq),'persisted vector equals the journal-derived vector at the acknowledged sequence (pass '+passes+')');
  assert.deepEqual(out.ack.applied,ack.applied);
  if(last)for(const k of ['main','aux','recovery'])assert.ok(ack.applied[k]>=last.applied[k],'monotone '+k);
  last=ack;
  if(out.status==='acknowledged_to_watermark')break;
  assert.ok(['holdpoint','journal_moved'].includes(out.status),out.status);
 }
 const c=(await MC.readControl(w.db)).counters;
 assert.deepEqual(last.applied,{main:c.main,aux:c.aux,recovery:c.recovery},'the vector reaches the stream counters');
 assert.ok(passes>=2,'the budget forced several resumes: '+passes);
 assert.deepEqual(scratch(w).map(r=>r.c).sort(),order.map((_,i)=>'t'+i).sort(),'every group applied exactly once across the resumes');
 const again=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),operation:op,baselineReceipt:rcpt});assert.equal(again.report.groups,0);assert.equal(again.report.readsByCategory.appliedVector,undefined,'no journal-derived applied-vector read in the ordinary path');
 assert.ok((again.report.readsByCategory.resumeProof??0)<=1,'resume proof is one keyed commit read at most: '+JSON.stringify(again.report.readsByCategory));
}
{ // 6e. the persisted vector is verified against independent evidence on resume and at the closing certification; tampering is simulated by dropping the carrier's transition trigger (a corrupt or bypassing writer), never by the module
 const drained=async()=>{const w=await world();for(const [i,st] of ['main','aux','main','recovery','aux'].entries())await commit(w,{stream:st,commitId:'v'+i,events:[ptr('film:m'+(1+i%3),i+1)]});
  const op=await opOf(w),out=await run(w,op);assert.equal(out.status,'acknowledged_to_watermark');return {w,op,out};};
 const tamper=(w,set)=>{unlock(w,'prediction_shadow_ack_transition');sql(w.file,'UPDATE prediction_shadow_ack SET '+set);};
 const again=(w,op)=>SB.consumeJournal({db:w.db,ledger:sqlLedger(w),apply:scratchApply(),operation:op,baselineReceipt:rc(op),now:()=>'2026-12-09T10:00:00.000Z'});
 { // a counter above the live stream counter, with no new group to validate: refused on resume
  const {w,op}=await drained();tamper(w,'applied_main=applied_main+1');
  await assert.rejects(()=>again(w,op),/applied_vector_invalid.*ahead of the live/,'a vector ahead of the observed counters is refused');
 }
 { // wrong IN-RANGE vector for the last named commit: refused by the keyed proof
  const {w,op}=await drained();tamper(w,'applied_aux=applied_aux-1');
  await assert.rejects(()=>again(w,op),/applied_vector_invalid.*last commit/,'a vector that does not match the generation of the named last commit is refused');
 }
 { // a wrong in-range counter of ANOTHER stream passes the last-commit proof, but the closing certification requires equality with all three fresh counters
  const {w,op}=await drained();tamper(w,'applied_main=applied_main-1');
  const out=await again(w,op);
  assert.equal(out.status,'applied_vector_mismatch','coverage is complete and the position matches, yet the vector differs from the closing counters');assert.equal(out.acknowledgedToWatermark,false);
 }
 { // corrupted initial state: the activation point must carry no commit and exactly the baselines
  const w=await world();await seed(w,2);const op=await opOf(w),ledger=sqlLedger(w);
  const ctl=sql(w.file,'SELECT activated_seq a FROM prediction_migration_control')[0].a;
  await ledger.commit(SB.ackStatements({previous:null,next:{passId:op.token.passId,appliedSeq:ctl,lastCommitId:null,applied:{...op.token.baselines}},operation:op,baselineReceipt:rc(op).digest,coverage:null,at:'x'}));
  tamper(w,"last_commit_id='a1'");
  await assert.rejects(()=>again(w,op),/applied_vector_invalid.*activation point/,'a marker at the activation point is refused');
  sql(w.file,'UPDATE prediction_shadow_ack SET last_commit_id=NULL,applied_aux=applied_aux+0');
 }
 { // receipt loss and coverage-only updates: the pass identity is part of the compared state; a foreign pass with otherwise equal fields is not recognized as the landed batch
  const w=await world();await seed(w,2);const op=await opOf(w),inner=sqlLedger(w);
  const lost={read:p=>inner.read(p),async commit(s,a,pv){await inner.commit(s,a,pv);throw new Error('receipt lost');}};
  const landed=await SB.consumeJournal({db:w.db,ledger:lost,apply:scratchApply(),operation:op,baselineReceipt:rc(op)});
  assert.equal(landed.report.refusal,null);assert.deepEqual(landed.ack.applied,(await inner.read(op.token.passId)).applied,'a landed batch is recognized from the full persisted state including the vector and the pass');
  const w2=await world();await seed(w2,2);const op2=await opOf(w2),i2=sqlLedger(w2);
  const foreign={read:async()=>{const r=await i2.read(op2.token.passId);return r&&{...r,passId:'foreign'};},async commit(s,a,pv){await i2.commit(s,a,pv);throw new Error('receipt lost');}};
  await assert.rejects(()=>SB.consumeJournal({db:w2.db,ledger:foreign,apply:scratchApply(),operation:op2,baselineReceipt:rc(op2)}),/ack_unknown/,'a foreign pass with otherwise equal fields is not the landed batch');
 }
}

// ---- 5. dormant: nothing imports the module --------------------------------------------------------------------------------------------------------------------------------------------
{
 const root=path.resolve(import.meta.dirname,'..');
 const importers=[];
 const walk=dir=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  if(['node_modules','.git','docs','dist','.wrangler'].includes(e.name))continue;
  const p=path.join(dir,e.name);
  if(e.isDirectory()){walk(p);continue;}
  if(/\.(m?js|ts)$/.test(e.name)&&!p.endsWith('src/prediction-shadow-backfill.js')&&!p.endsWith('tests/prediction-shadow-backfill.mjs')&&!p.endsWith('tests/film-prediction-import.mjs')&&!p.endsWith('tests/film-prediction-import-loader.mjs')&&!p.endsWith('tests/prediction-shadow-operator.mjs')&&!p.endsWith('tests/prediction-shadow-operator-production.mjs')&&!p.endsWith('src/film-prediction-repository.js')&&!p.endsWith('src/prediction-shadow-operator.js')&&!p.endsWith('scripts/prediction-shadow-operator-production.mjs')&&!p.endsWith('scripts/prediction-cutover-production.mjs')&&fs.readFileSync(p,'utf8').includes('prediction-shadow-backfill'))importers.push(path.relative(root,p));
 }};
 walk(root);
 assert.deepEqual(importers.filter(f=>!f.startsWith('scripts/test-classification')&&f!=='tests/prediction-legacy-holder-loader.mjs'&&f!=='scripts/bundle-scope.mjs'),[],'no Worker, runner, route, script or tool imports the dormant P8 module (the only exceptions are the AIR-923 loader test, which checks the source-pin contract against it, the dormant G1 repository module, which reuses the pure operation verification, and its import test, which proves the apply statements compose with the P8 acknowledgement in one batch, and the P11 closure operator, which composes the acknowledgement statements over empty commits)');
 // AIR-921 (P17e): scoped into the bundle only as the repository's dependency (its pure verification); reachable from no reader.
 await assertBundleReachability('src/prediction-shadow-backfill.js',{allowed:['src/film-prediction-repository.js','src/prediction-shadow-operator.js','scripts/prediction-cutover-production.mjs']});
}
console.log('prediction-shadow-backfill: ok');
