// AIR-888 (ADR 0245 node P8, offline preparation): proof of the dormant operator protocol (src/prediction-shadow-backfill.js) on the REAL schema of migrations 0064 and 0068.
// No production, no R2, no network, no model, no clock. The ack ledger table is created BY THIS TEST from the proposed minimum shape; it is not a migration and nothing is applied.
// 1. readiness and the pinned snapshot token  2. the two owner GO envelopes  3. complete groups, digest check, piece reassembly  4. consumption: drain, replay, crash, duplicate, stale pass,
// missing group, holdpoint and resume, mid-group pages  5. the module is dormant (nothing imports it).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as MC from '../src/prediction-migration-control.js';
import * as SB from '../src/prediction-shadow-backfill.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';

const world=async({active=1}={})=>{
 const w=await flowWorld({films:4});
 const g=sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(w.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(w.file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;
 sql(w.file,`UPDATE prediction_migration_control SET journal_active=${active},main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);
 sql(w.file,SB.PROPOSED_ACK_DDL);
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
 async read(){const r=sql(w.file,'SELECT pass_id p,applied_seq s,last_commit_id c FROM prediction_shadow_ack');return r.length?{passId:r[0].p,appliedSeq:r[0].s,lastCommitId:r[0].c}:null;},
 async commit(statements){await w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));},
});
// the injected idempotent apply: one scratch row per group (INSERT OR IGNORE is the "replay is a no-op" contract the real writer must satisfy)
const scratchApply=(calls=[])=>async(groups,ctx)=>{calls.push({from:ctx.fromSeq,commits:groups.map(g=>g.commitId)});return groups.map(g=>['INSERT OR IGNORE INTO shadow_scratch(commit_id,events) VALUES (?,?)',[g.commitId,g.events.length]]);};
const scratch=w=>sql(w.file,'SELECT commit_id c,events e FROM shadow_scratch ORDER BY c');
const seed=async(w,n=5)=>{for(let i=1;i<=n;i++)await commit(w,{commitId:'a'+i,events:[fp('film:m1','2026-12-0'+i+'T00:00:00.000Z'),ptr('film:m1',i)]});};

// ---- 1. readiness and the pinned token -------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=await world({active:0});
 const pre=await MC.readControl(w.db);
 assert.deepEqual(SB.enableReadiness(pre),{ready:true,reasons:[]},'a fresh open, inactive journal is ready for ENABLE');
 assert.deepEqual(SB.snapshotReadiness(pre).reasons,['journal_not_enabled'],'a snapshot before ENABLE is refused');
 assert.throws(()=>SB.snapshotToken(pre),/snapshot_not_ready: journal_not_enabled/);
 sql(w.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');
 const on=await MC.readControl(w.db);
 assert.deepEqual(SB.enableReadiness(on).reasons,['journal_already_active'],'ENABLE is one-way and is never repeated');
 const token=SB.snapshotToken(on);
 assert.equal(token.passId,MC.passIdOf(on));assert.equal(token.activatedSeq,on.activatedSeq);assert.deepEqual(token.baselines,on.baselines);
 assert.ok(SB.sameToken(token,SB.snapshotToken(on)),'the token is reproducible');
 await commit(w,{commitId:'t1',events:[ptr('film:m1',1)]});
 const later=await MC.readControl(w.db);
 assert.ok(!SB.sameToken(token,SB.snapshotToken(later)),'a moved counter or journal high-water is a different token');
 assert.deepEqual(SB.deltaSince(token,later),{main:1,aux:0,recovery:0,journalSeq:2},'the delta owed after the snapshot is counted by stream and journal rows');
 // a fenced or new-authority journal is never snapshotted
 await w.db.batch(MC.fenceStatements(later.fenceEpoch).map(([q,p])=>w.db.prepare(q).bind(...p)));
 assert.ok(SB.snapshotReadiness(await MC.readControl(w.db)).reasons.includes('old_writers_not_open'));
}

// ---- 2. the owner GO envelopes ----------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=await world({active:0});
 const pre=await MC.readControl(w.db);
 const env=SB.enableEnvelope({control:pre,limits:{note:'x'}});
 assert.equal(env.level,'L2');assert.equal(env.preconditions.ready,true);
 for(const f of ['snapshot','backfill','model_call','tmdb_call','flag_change','lease_reset','automatic_retry','marker_flip','fence'])assert.ok(env.forbidden.includes(f),'ENABLE forbids '+f);
 sql(w.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');
 const on=await MC.readControl(w.db);
 assert.equal(SB.enableEnvelope({control:on}).preconditions.ready,false,'an already enabled journal has no ENABLE envelope that is ready');
 const token=SB.snapshotToken(on);
 assert.throws(()=>SB.shadowWriteEnvelope({token,manifestDigest:'nope'}),/manifest_digest_required/);
 assert.throws(()=>SB.shadowWriteEnvelope({manifestDigest:'a'.repeat(64)}),/token_required/);
 const l3=SB.shadowWriteEnvelope({token,manifestDigest:'a'.repeat(64),counts:{films:1}});
 assert.equal(l3.level,'L3');assert.equal(l3.token.digest,token.digest);assert.ok(l3.stop.includes('pass_identity_changed')&&l3.stop.includes('ledger_behind_checkpoint'));
 for(const f of ['old_authority_write','marker_flip','fence','journal_disable','r2_write','automatic_retry'])assert.ok(l3.forbidden.includes(f),'L3 forbids '+f);
 assert.notEqual(env.kind,l3.kind,'ENABLE and the shadow write are two separate operations');
}

// ---- 3. groups: complete only, digest-verified, pieces reassembled ------------------------------------------------------------------------------------------------------------------
{
 const w=await world();
 const text='x'.repeat(10)+'y'.repeat(10)+'z'.repeat(5);
 await commit(w,{commitId:'g1',events:[piece('film:m1','2026-12-01T00:00:00.000Z',text.slice(0,10),0,3),piece('film:m1','2026-12-01T00:00:00.000Z',text.slice(10,20),1,3),piece('film:m1','2026-12-01T00:00:00.000Z',text.slice(20),2,3),ptr('film:m1',1)]});
 await commit(w,{commitId:'g2',events:[fp('film:m2','2026-12-02T00:00:00.000Z')]});
 const control=await MC.readControl(w.db);
 const page=await MC.readJournalPage(w.db,{afterSeq:control.activatedSeq,limit:50});
 const {groups,tail}=SB.groupsOfRows(page.rows);
 assert.equal(tail,null);assert.deepEqual(groups.map(g=>g.commitId),['g1','g2']);
 const g1=groups[0];
 assert.equal(g1.events.length,2,'three pieces and one pointer are two logical events');
 const joined=g1.events.find(e=>e.family==='fingerprint');
 assert.equal(joined.evidence.row.features_json,text,'the pieces are joined in index order');
 assert.ok(!('features_json_piece' in joined.evidence.row)&&!('features_json_pieces' in joined.evidence.row),'no piece bookkeeping leaks into the row');
 assert.equal(joined.pieces,3);
 // an unfinished tail is reported and never returned as a group
 const cut=SB.groupsOfRows(page.rows.slice(0,page.rows.length-1));
 assert.deepEqual(cut.groups.map(g=>g.commitId),['g1']);assert.equal(cut.tail.commitId,'g2');
 // a missing, duplicated, reordered or disagreeing piece is an incomplete group
 const first=page.rows.filter(r=>r.commitId==='g1'),pieces=first.filter(r=>r.family==='fingerprint'),rest=first.filter(r=>r.family!=='fingerprint');
 const mk=list=>SB.groupsOfRows([...list,...rest]);
 assert.throws(()=>mk([pieces[0],pieces[2]]),/incomplete_group/,'a missing piece');
 assert.throws(()=>mk([pieces[1],pieces[0],pieces[2]]),/incomplete_group/,'pieces out of journal order');
 assert.throws(()=>mk([pieces[0],pieces[0],pieces[1],pieces[2]]),/incomplete_group/,'a duplicated piece');
 assert.throws(()=>mk([pieces[0],pieces[1]]),/incomplete_group/,'fewer pieces than declared');
 const lying={...pieces[2],evidenceJson:pieces[2].evidenceJson.replace('"features_json_pieces":3','"features_json_pieces":4')};
 assert.throws(()=>mk([pieces[0],pieces[1],lying]),/evidence_digest_mismatch|incomplete_group/,'a piece disagreeing on the declared count');
 // a tampered evidence row fails its digest; a foreign commit marker is refused
 const bad=page.rows.map(r=>r.family==='pointer'?{...r,evidenceJson:r.evidenceJson.replace('"s1"','"s9"')}:r);
 assert.throws(()=>SB.groupsOfRows(bad),/evidence_digest_mismatch/);
 const marker=page.rows.map(r=>r.kind==='commit'&&r.commitId==='g1'?{...r,evidenceJson:'{"commitId":"other"}',evidenceDigest:MC.digestOf({commitId:'other'})}:r);
 assert.throws(()=>SB.groupsOfRows(marker),/commit_marker_mismatch/);
 const mixed=[page.rows[0],{...page.rows[1],commitId:'zz'}];
 assert.throws(()=>SB.groupsOfRows(mixed),/incomplete_group/,'interleaved groups are refused');
}

// ---- 4. consumption ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{ // 4a. a drain applies every group once, acknowledges to the high-water, coverage is complete, a second pass has nothing to do
 const w=await world();await seed(w,5);
 const token=SB.snapshotToken(await MC.readControl(w.db));
 const calls=[],ledger=sqlLedger(w);
 const out=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(calls),token,pageLimit:4,now:()=>'2026-12-09T10:00:00.000Z'});
 assert.equal(out.report.caughtUp,true);assert.equal(out.report.groups,5);
 assert.deepEqual(scratch(w).map(r=>r.c),['a1','a2','a3','a4','a5']);
 const ack=await ledger.read();
 assert.equal(ack.appliedSeq,out.control.journalHigh,'acknowledged exactly to the journal high-water');assert.equal(ack.lastCommitId,'a5');
 assert.ok(out.coverage.ok&&out.coverage.complete,'coverage is exact and complete');
 const again=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(calls),token});
 assert.equal(again.report.groups,0);assert.equal(again.report.resumedFrom,ack.appliedSeq,'a second pass resumes from the ledger');
 assert.equal(calls.length,out.report.pages,'the second pass applied nothing');
}
{ // 4b. crash windows: apply statements that fail roll back WITH the ack; the next pass replays the same groups from the stored ack
 const w=await world();await seed(w,3);
 const ledger=sqlLedger(w);
 const poisoned=async groups=>[...groups.map(g=>['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',[g.commitId,g.events.length]]),['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',[null,0]]];
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:poisoned}),/NOT NULL|constraint/i);
 assert.equal(scratch(w).length,0,'a failed batch left no apply row behind');
 assert.equal(await ledger.read(),null,'and no acknowledgement: the ack never runs ahead of the apply');
 const calls=[];const out=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(calls)});
 assert.equal(out.report.groups,3);assert.equal(scratch(w).length,3);
 // crash AFTER the batch but before the in-memory checkpoint moved: the stored ack is the truth, apply is not repeated for acknowledged groups
 const w2=await world();await seed(w2,4);
 const l2=sqlLedger(w2);
 await SB.consumeJournal({db:w2.db,ledger:l2,apply:scratchApply(),maxPages:1,pageLimit:50});
 const stored=await l2.read();assert.ok(stored.appliedSeq>0);
 await commit(w2,{commitId:'late',events:[ptr('film:m2',9)]});
 const seen=[];await SB.consumeJournal({db:w2.db,ledger:l2,apply:scratchApply(seen)});
 assert.deepEqual(seen.flatMap(c=>c.commits),['late'],'only what the journal holds beyond the stored ack is applied');
}
{ // 4c. duplicate pass: two operators with the same previous ack; the loser's batch changes nothing
 const w=await world();await seed(w,2);
 const ledger=sqlLedger(w);
 const control=await MC.readControl(w.db);
 const passId=MC.passIdOf(control);
 const a1={passId,appliedSeq:2,lastCommitId:'a1'},a2={passId,appliedSeq:4,lastCommitId:'a2'};
 await ledger.commit([...SB.ackStatements({previous:null,next:a1,tokenDigest:'t',at:'2026-12-09T10:00:00.000Z'})]);
 const winner=[['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',['winner',1]],...SB.ackStatements({previous:a1,next:a2,tokenDigest:'t',at:'2026-12-09T10:00:01.000Z'})];
 const loser=[['INSERT INTO shadow_scratch(commit_id,events) VALUES (?,?)',['loser',1]],...SB.ackStatements({previous:a1,next:a2,tokenDigest:'t',at:'2026-12-09T10:00:02.000Z'})];
 await ledger.commit(winner);
 await assert.rejects(()=>ledger.commit(loser),/CHECK constraint failed|constraint/i,'the second writer with a stale previous ack is refused');
 assert.deepEqual(scratch(w).map(r=>r.c),['winner'],'the loser wrote no apply row');
 assert.deepEqual(await ledger.read(),a2);
 // a replayed FIRST ack is refused too
 await assert.rejects(()=>ledger.commit(SB.ackStatements({previous:null,next:a1,tokenDigest:'t',at:'x'})),/constraint/i);
 // the ack stops being writable once the old writers are fenced
 await w.db.batch(MC.fenceStatements((await MC.readControl(w.db)).fenceEpoch).map(([q,p])=>w.db.prepare(q).bind(...p)));
 await assert.rejects(()=>ledger.commit(SB.ackStatements({previous:a2,next:{passId,appliedSeq:6,lastCommitId:'a3'},tokenDigest:'t',at:'x'})),/constraint|fenced/i,'no shadow ack under a fenced journal');
}
{ // 4d. a stale pass and a foreign ack are refused before anything is read or applied
 const w=await world();await seed(w,2);
 const control=await MC.readControl(w.db);
 const token=SB.snapshotToken(control);
 const ledger=sqlLedger(w);
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),token:{...token,passId:'other'}}),/pass_identity_changed/);
 await ledger.commit(SB.ackStatements({previous:null,next:{passId:'foreign',appliedSeq:0,lastCommitId:null},tokenDigest:'t',at:'x'}));
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger,apply:scratchApply()}),/foreign_ack/,'an ack of another pass is never resumed from');
 assert.equal(scratch(w).length,0);
 const w2=await world({active:0});
 await assert.rejects(()=>SB.consumeJournal({db:w2.db,ledger:sqlLedger(w2),apply:scratchApply()}),/not_ready: journal_not_enabled/);
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger:null,apply:scratchApply()}),/interfaces_required/);
 await assert.rejects(()=>SB.consumeJournal({db:w.db,ledger:sqlLedger(w),apply:scratchApply(),pageLimit:1}),/page_limit/);
}
{ // 4e. a counter that moved without a commit group is a coverage problem, never silently complete
 const w=await world();await seed(w,2);
 sql(w.file,'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
 const out=await SB.consumeJournal({db:w.db,ledger:sqlLedger(w),apply:scratchApply()});
 assert.equal(out.report.groups,2);
 assert.ok(!out.coverage.ok,'coverage fails');
 assert.ok(out.coverage.problems.some(p=>p.stream==='main'&&p.code==='counter_without_commit'),JSON.stringify(out.coverage.problems));
}
{ // 4f. holdpoint and resume reach the same end state as a single pass; a group larger than a page is paged through
 const one=await world();await seed(one,6);
 await SB.consumeJournal({db:one.db,ledger:sqlLedger(one),apply:scratchApply(),pageLimit:50});
 const w=await world();await seed(w,6);
 const ledger=sqlLedger(w);
 let out=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),pageLimit:2,maxPages:2});
 assert.equal(out.report.stopped,'page_budget');assert.equal(out.report.caughtUp,false);
 const mid=await ledger.read();assert.ok(mid.appliedSeq<out.control.journalHigh);
 out=await SB.consumeJournal({db:w.db,ledger,apply:scratchApply(),pageLimit:2});
 assert.equal(out.report.caughtUp,true);assert.equal(out.report.resumedFrom,mid.appliedSeq);
 assert.deepEqual(scratch(w),scratch(one),'holdpoint plus resume equals one pass');
 assert.equal((await ledger.read()).appliedSeq,(await sqlLedger(one).read()).appliedSeq);
 // a 7-event group with a page of 2 rows is read across pages and applied as one group
 const big=await world();
 await commit(big,{commitId:'big',events:Array.from({length:7},(_,i)=>ptr('film:m'+(1+i%3),i))});
 const calls=[];
 const r=await SB.consumeJournal({db:big.db,ledger:sqlLedger(big),apply:scratchApply(calls),pageLimit:2});
 assert.equal(r.report.groups,1);assert.equal(scratch(big)[0].e,7);assert.ok(r.report.rowsRead>=8);
}

// ---- 5. dormant: nothing imports the module --------------------------------------------------------------------------------------------------------------------------------------------
{
 const root=path.resolve(import.meta.dirname,'..');
 const importers=[];
 const walk=dir=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  if(['node_modules','.git','docs','dist','.wrangler'].includes(e.name))continue;
  const p=path.join(dir,e.name);
  if(e.isDirectory()){walk(p);continue;}
  if(/\.(m?js|ts)$/.test(e.name)&&!p.endsWith('src/prediction-shadow-backfill.js')&&!p.endsWith('tests/prediction-shadow-backfill.mjs')&&fs.readFileSync(p,'utf8').includes('prediction-shadow-backfill'))importers.push(path.relative(root,p));
 }};
 walk(root);
 assert.deepEqual(importers.filter(f=>!f.startsWith('scripts/test-classification')),[],'no Worker, runner, route, script or tool imports the dormant P8 module');
}
console.log('prediction-shadow-backfill: ok');
