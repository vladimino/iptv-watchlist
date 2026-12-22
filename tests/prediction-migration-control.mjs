import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-834 rework 2 (ADR 0245 decision 16, P18): offline proof of the CONSUMER side of the explicit journal and closure contracts (src/prediction-migration-control.js) against the REAL
// schema of migration 0068 (S1). The reference writer is built from the module's own statement builders; S2 will integrate exactly those into the real old writers. No production, no migration.
import assert from 'node:assert/strict';
import * as MC from '../src/prediction-migration-control.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';

const world=async({active=1}={})=>{
 const w=await flowWorld({films:4});
 const g=sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(w.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(w.file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;
 sql(w.file,`UPDATE prediction_migration_control SET journal_active=${active},main_gen0=${g},aux_gen0=${a},recovery_rev0=${r} WHERE id=1`);   // the control row is created by migration 0068; ENABLE sets the baselines
 w.ids=['film:m1','film:m2','film:m3'];
 sql(w.file,"INSERT INTO film(id,contract_version,updated_at) VALUES ('film:m1',1,'t'),('film:m2',1,'t'),('film:m3',1,'t')");
 return w;
};
const STEP={main:'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1',aux:'UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1',recovery:'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1'};
const COUNTER={main:'prediction_domain_authority WHERE id=1 AND generation=?',aux:'prediction_aux_authority WHERE id=1 AND generation=?',recovery:'prediction_recovery_revision WHERE id=1 AND revision=?'};
let clock=0;
const fpRow=(filmId,generatedAt,features='f')=>({film_id:filmId,fingerprint_hash:'h',schema_version:1,prompt_version:1,generated_at:generatedAt,invalidated_at:null,r2_key:'k/'+filmId,content_sha256:'c'+generatedAt,features_json:features});
const fp=(filmId,generatedAt,producedBy='run1',features='f')=>({family:'fingerprint',kind:'changed',evidence:{filmId,generatedAt,producedBy,binding:{filmId},row:fpRow(filmId,generatedAt,features)}});
const ptr=(filmId,i)=>({family:'pointer',kind:'changed',evidence:{filmId,binding:{v:i},row:{film_id:filmId,r2_key:'p'+i,content_sha256:'s'+i,updated_at:'t'+i,display_json:'{}'}}});
const memoryLedger=()=>({row:null,persist(a){this.row=JSON.stringify(a);},read(){return this.row?JSON.parse(this.row):null;}});   // the persisted-ack fixture of the P8 interface
// reference instrumented writer: guard, commit head (idempotency BEFORE the mutation), counter CAS, the source mutation, events, one batch
async function commit(w,{stream='main',commitId,events,step=true,generation,extra=[]}){
 const control=await MC.readControl(w.db);
 const gen=generation??control.counters[stream]+(step?1:0);
 const statements=[MC.writerGuardStatement(),MC.commitHeadStatement({commitId,stream,generation:gen,writer:'ref',committedAt:'2026-12-06T00:00:'+String(clock++%60).padStart(2,'0')+'.000Z',events}),
  ['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM '+COUNTER[stream]+') WHERE id=1',[control.counters[stream]]],
  ...(step?[[STEP[stream],[]]]:[]),...extra,...MC.eventStatements({commitId,events})];
 return w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));
}
const high=async w=>(await MC.readControl(w.db)).journalHigh;
const ackAt=(w,cp,seq)=>({passId:cp.passId,appliedSeq:seq,lastCommitId:seq?sql(w.file,'SELECT commit_id c FROM prediction_change_journal WHERE seq='+seq)[0].c:null});
const parityOf=async(w,films)=>({done:true,digest:'parity-1',bound:MC.parityBinding(await MC.readControl(w.db,{films}))});
const fenceAndDrain=async(w,cp0,{films=[]}={})=>{
 await w.db.batch(MC.fenceStatements(0).map(([s,p])=>w.db.prepare(s).bind(...p)));
 const hi=await high(w);let cp={...cp0,afterSeq:hi,appliedSeq:hi};
 const control=await MC.readControl(w.db);
 const coverage=await MC.verifyCoverage(w.db,control);
 return {cp,hi,coverage,done:await MC.completion(w.db,cp,{ack:ackAt(w,cp0,hi),coverage,finalParity:await parityOf(w,films),films,identityScope:{total:films.length,covered:films.length}})};
};

// 1. Committed evidence is reconstructible AFTER the source row is overwritten; replay is classified BEFORE the mutation; a conflicting replay is refused.
{
 const w=await world();const cp=MC.startPass(await MC.readControl(w.db));
 const write=(filmId,at,features)=>['INSERT OR REPLACE INTO prediction_fingerprint(film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES(?,?,?,?,?,?,?,?,?)',Object.values(fpRow(filmId,at,features))];
 const withMutation=(commitId,events,mutation)=>commit(w,{commitId,events,extra:[mutation]});
 await withMutation('run1:film:a',[fp('film:a','2026-12-06T01:00:00.000Z','run1','body-1')],write('film:a','2026-12-06T01:00:00.000Z','body-1'));
 await withMutation('run2:film:a',[fp('film:a','2026-12-06T02:00:00.000Z','run2','body-2')],write('film:a','2026-12-06T02:00:00.000Z','body-2'));  // overwrites the row in place, same tuple
 assert.equal(sql(w.file,"SELECT features_json f FROM prediction_fingerprint WHERE film_id='film:a'")[0].f,'body-2','the source row holds only the last write');
 await commit(w,{commitId:'run3:lin',events:[{family:'lineage',kind:'added',evidence:{filmId:'film:a',replacedAt:'t',binding:{x:1},rotatedOut:'v0',row:{film_id:'film:a',replaced_at:'t',r2_key:'old',content_sha256:'o',display_json:'{}'}}}]});
 await commit(w,{commitId:'run4:ref',events:[{family:'manifest',kind:'added',evidence:{runId:'r9',ref:'r2://immutable/manifest-9',contentSha256:'abc123'}}],stream:'aux'});
 const page=await MC.readJournalPage(w.db,{afterSeq:cp.afterSeq,limit:50});
 const fps=MC.applyPlan(page,cp.appliedSeq).filter(r=>r.family==='fingerprint').map(r=>JSON.parse(r.evidenceJson));
 assert.equal(fps.length,2);
 assert.equal(fps[0].row.features_json,'body-1','the FIRST generation is reconstructible after the overwrite: body, r2 key, content hash, generation and invalidation fields');
 assert.deepEqual(Object.keys(fps[0].row).sort(),Object.keys(fpRow('x','t')).sort(),'every committed column is preserved');
 assert.equal(fps[1].row.features_json,'body-2');assert.notEqual(MC.applyPlan(page,0).filter(r=>r.family==='fingerprint')[0].eventKey,MC.applyPlan(page,0).filter(r=>r.family==='fingerprint')[1].eventKey);
 assert.equal(MC.applyPlan(page,0).find(r=>r.family==='manifest').evidenceDigest,'abc123','a retained reference carries the content digest of the committed content');
 assert.equal(MC.applyPlan(page,0).find(r=>r.family==='fingerprint').evidenceDigest,MC.digestOf(fpRow('film:a','2026-12-06T01:00:00.000Z','body-1')),'the digest is of the committed row itself, not of a descriptor');
 // replay of run2: aborts at the commit head, BEFORE the source write
 const before=(await MC.readControl(w.db)).counters.main;
 await assert.rejects(()=>commit(w,{commitId:'run2:film:a',events:[fp('film:a','2026-12-06T02:00:00.000Z','run2','body-2')],generation:before+1,extra:[write('film:a','2026-12-06T09:00:00.000Z','CLOBBER')]}));
 assert.equal(sql(w.file,"SELECT features_json f FROM prediction_fingerprint WHERE film_id='film:a'")[0].f,'body-2','the replayed source write did not run');
 assert.equal((await MC.readControl(w.db)).counters.main,before);
 const ev=fp('film:a','2026-12-06T02:00:00.000Z','run2','body-2');
 assert.equal((await MC.classifyReplay(w.db,{commitId:'run2:film:a',stream:'main',generation:before-1,events:[ev]})).kind,'replay_equivalent');
 assert.equal((await MC.classifyReplay(w.db,{commitId:'run2:film:a',stream:'main',generation:before-1,events:[fp('film:a','2026-12-06T02:00:00.000Z','run2','DIFFERENT')]})).kind,'conflict','a changed payload under the same commit id is refused');
 assert.equal((await MC.classifyReplay(w.db,{commitId:'other',stream:'main',generation:before,events:[fp('film:a','t')]})).kind,'conflict');
 assert.throws(()=>MC.eventsOf([{family:'fingerprint',kind:'changed',evidence:{filmId:'film:a'}}]),/event_field_missing/);
 assert.throws(()=>MC.eventsOf([{family:'nope',kind:'added',evidence:{}}]),/event_family/);
 assert.throws(()=>MC.eventsOf([{family:'fingerprint',kind:'changed',evidence:{filmId:'f',generatedAt:'t',producedBy:'r',binding:{}}}]),/event_content/,'a descriptor without the committed content is refused');
 assert.throws(()=>MC.eventsOf([{family:'manifest',kind:'added',evidence:{runId:'r',ref:'x'}}]),/event_content/,'a reference needs the content digest');
 for(const family of ['run_record','source_revision','outbox_event'])assert.ok(MC.EVENT_TYPES[family],'aux evidence family '+family);
 // the persisted-ack fixture: crash after commit, before the ledger acknowledged
 const ledger=memoryLedger();ledger.persist(ackAt(w,cp,page.rows.find(r=>r.kind==="commit").seq));
 const resumed=await MC.resumePass(w.db,cp,await MC.readControl(w.db),ledger.read());
 const again=await MC.readJournalPage(w.db,{afterSeq:resumed.afterSeq,limit:50});
 assert.ok(MC.applyPlan(again,resumed.appliedSeq).every(r=>r.seq>ledger.read().appliedSeq));
}
// 2. Pages are bounded and may end mid-group (review P1.3); any page size gives the same rows in order; acknowledgement is boundary-only (section 3).
{
 const w=await world();for(let i=0;i<5;i++)await commit(w,{commitId:'g'+i,events:[fp('film:'+i,'t'+i),ptr('film:'+i,i)]});
 const all=(await MC.readJournalPage(w.db,{afterSeq:0,limit:500})).rows.map(r=>r.seq);assert.equal(all.length,15);
 for(const size of [2,3,4,5,7,500]){let at=0,got=[];for(;;){const pg=await MC.readJournalPage(w.db,{afterSeq:at,limit:size});if(!pg.rows.length){assert.equal(pg.boundary,true);break;}got.push(...pg.rows.map(r=>r.seq));at=pg.nextSeq;}assert.deepEqual(got,all,'page size '+size);}
 const first=await MC.readJournalPage(w.db,{afterSeq:0,limit:2});
 assert.equal(first.rows.length,2);assert.equal(first.boundary,false,'a group larger than the page is paged, not refused');
 const rest=await MC.readJournalPage(w.db,{afterSeq:first.nextSeq,limit:2});
 assert.equal(rest.rows[0].kind,'commit','the next page opens with the first group’s marker');assert.equal(rest.boundary,false,'and ends mid-group');
 const rest2=await MC.readJournalPage(w.db,{afterSeq:rest.nextSeq,limit:2});
 assert.equal(rest2.rows.at(-1).kind,'commit');assert.equal(rest2.boundary,true);
 await assert.rejects(()=>MC.readJournalPage(w.db,{afterSeq:0,limit:1}),/journal_limit/);
 const midCursor=await MC.readJournalPage(w.db,{afterSeq:1,limit:50});
 assert.ok(midCursor.rows.length>0,'a mid-group cursor continues the group (acknowledgement stays boundary-only, section 3)');
 const m=new P0.ResourceMeter();await MC.readJournalPage(w.db,{afterSeq:0,limit:6,meter:m});assert.ok(m.get('rows_read')<=7,'work bounded by the page');
}
// 3. The ledger acknowledgement is bound to the cursor, the page and a real group boundary: no page can be skipped, no ack can end inside a group, no caller number makes a pass exact.
{
 const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
 for(let i=0;i<3;i++)await commit(w,{commitId:'a'+i,events:[fp('film:'+i,'t'+i)]});
 const seqs=(await MC.readJournalPage(w.db,{afterSeq:0,limit:50})).rows.map(r=>r.seq);          // 2,4,6 style group ends are the commit markers
 const firstEnd=seqs[1];
 const skipped=await MC.readJournalPage(w.db,{afterSeq:firstEnd,limit:50});                      // a page read after the first group, against a checkpoint still at 0
 assert.throws(()=>MC.advance(cp,skipped,ackAt(w,cp,skipped.nextSeq)),/page_not_at_cursor/,'a valid end ack cannot skip the first group');
 const page=await MC.readJournalPage(w.db,{afterSeq:0,limit:50});
 assert.throws(()=>MC.advance(cp,page,{passId:'other',appliedSeq:page.nextSeq,lastCommitId:'a2'}),/foreign_ack/);
 assert.throws(()=>MC.advance(cp,page,{...ackAt(w,cp,page.nextSeq),lastCommitId:'a0'}),/ack_not_page_end/);
 assert.throws(()=>MC.advance(cp,page,ackAt(w,cp,page.nextSeq-2)),/ack_not_page_end/);
 const control0=await MC.readControl(w.db);
 await assert.rejects(()=>MC.resumePass(w.db,cp,control0,{passId:cp.passId,appliedSeq:firstEnd-1,lastCommitId:'a0'}),/ack_not_on_group_boundary/,'an ack ending inside a group is refused');
 await assert.rejects(()=>MC.resumePass(w.db,cp,control0,{passId:cp.passId,appliedSeq:control0.journalHigh+5,lastCommitId:'x'}),/ack_ahead_of_journal/);
 await assert.rejects(()=>MC.resumePass(w.db,cp,control0,{passId:'x',appliedSeq:0}),/foreign_ack/);
 await assert.rejects(()=>MC.resumePass(w.db,{...cp,passId:'x'},control0,ackAt(w,cp,0)),/pass_identity/);
 // the honest drain: apply each page with its persisted ack, then complete
 const ledger=memoryLedger();let cur=cp;
 for(;;){const pg=await MC.readJournalPage(w.db,{afterSeq:cur.afterSeq,limit:2});if(!pg.rows.length)break;ledger.persist({passId:cp.passId,appliedSeq:pg.nextSeq,lastCommitId:pg.rows.at(-1).commitId});cur=MC.advance(cur,pg,ledger.read());}
 await w.db.batch(MC.fenceStatements(0).map(([s,p])=>w.db.prepare(s).bind(...p)));
 const control=await MC.readControl(w.db),coverage=await MC.verifyCoverage(w.db,control),scope={total:0,covered:0};
 const args={ack:ledger.read(),coverage,finalParity:await parityOf(w,[]),identityScope:scope};
 const forged=await MC.completion(w.db,{...cp,afterSeq:control.journalHigh,appliedSeq:control.journalHigh},{...args,ack:{...ackAt(w,cp,0)}});
 assert.ok(!forged.exact&&forged.reasons.includes('ledger_not_acknowledged_to_high_water'),'a forged checkpoint with nothing applied is not exact');
 assert.ok((await MC.completion(w.db,cur,{...args,finalParity:undefined})).reasons.includes('final_parity_missing'));
 assert.ok((await MC.completion(w.db,cur,{...args,finalParity:{done:true,digest:'d'}})).reasons.includes('final_parity_missing'),'an unbound parity result is refused');
 assert.ok((await MC.completion(w.db,cur,{...args,identityScope:{total:1,covered:0}})).reasons.includes('identity_scope_incomplete'));
 const good=await MC.completion(w.db,cur,args);assert.ok(good.exact,good.reasons.join());
 // the cursor is the single source of truth
 assert.throws(()=>MC.advance(cur,page,ledger.read()),/page_not_at_cursor/);
}
// 4. Coverage is exact, incremental, module-stamped and bound to the closing read.
{
 const w=await world();
 for(let i=0;i<5;i++)await commit(w,{commitId:'c'+i,events:[fp('film:'+i,'t'+i)]});
 await commit(w,{stream:'aux',commitId:'x1',events:[{family:'manifest',kind:'added',evidence:{runId:'r1',ref:'r2://m',contentSha256:'m'}}]});
 let control=await MC.readControl(w.db);
 let ck,steps=0;const m=new P0.ResourceMeter();
 for(;;){const r=await MC.verifyCoverage(w.db,control,ck,{limit:2,meter:m});assert.ok(r.ok,JSON.stringify(r.problems));ck=r.checkpoint;steps++;if(r.complete)break;}
 assert.equal(steps,3,'5 main commits in pages of 2');assert.ok(m.get('rows_read')<=7);
 await assert.rejects(()=>MC.verifyCoverage(w.db,control,{...ck,verified:{main:control.counters.main+3,aux:control.counters.aux,recovery:control.counters.recovery}}),/coverage_checkpoint/,'a caller-supplied verified number cannot jump the checkpoint');
 await assert.rejects(()=>MC.verifyCoverage(w.db,control,{passId:ck.passId,verified:{main:999,aux:0,recovery:0},stamp:'x'}),/coverage_checkpoint/);
 // old coverage after a counter advance is stale at completion
 await w.db.batch(MC.fenceStatements(0).map(([s,p])=>w.db.prepare(s).bind(...p)));
 control=await MC.readControl(w.db);const cov=await MC.verifyCoverage(w.db,control);
 const cp=MC.startPass(control),hi=control.journalHigh,cur={...cp,afterSeq:hi,appliedSeq:hi};
 sql(w.file,STEP.main);                                                                             // a counter step AFTER the coverage was computed
 const stale=await MC.completion(w.db,cur,{ack:ackAt(w,cp,hi),coverage:cov,finalParity:await parityOf(w,[]),identityScope:{total:0,covered:0}});
 assert.ok(stale.reasons.includes('stale_coverage'),'coverage from an earlier counter state is refused: '+stale.reasons.join());
 // baseline 10, live 12, journal 11 and 99 (the old DISTINCT count would pass)
 const g=await world();const b=(await MC.readControl(g.db)).counters.main;
 sql(g.file,`INSERT INTO prediction_change_commit VALUES('k1','main',${b+1},'d',0,'w','t'),('k99','main',99,'d',0,'w','t')`);
 sql(g.file,'UPDATE prediction_domain_authority SET generation=generation+2 WHERE id=1');
 let r=await MC.verifyCoverage(g.db,await MC.readControl(g.db));
 assert.ok(!r.ok&&r.problems.length,JSON.stringify(r.problems));
 const h=await world();sql(h.file,'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
 r=await MC.verifyCoverage(h.db,await MC.readControl(h.db));assert.ok(!r.ok&&r.problems[0].code==='counter_without_commit');
 const bare=await flowWorld({films:2});sql(bare.file,'DROP TABLE prediction_change_journal;DROP TABLE prediction_change_commit;DROP TABLE prediction_migration_control');   // an absent S1 schema (before S1_APPLY)
 await assert.rejects(()=>MC.readControl(bare.db),/migration_control_unavailable|control_marker_missing/);
}
// 5. Reversible closure with exact atomic transitions, the irreversible boundary, and the singleton bypasses (including INSERT OR REPLACE).
{
 const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
 await commit(w,{commitId:'t1',events:[fp('film:1','t1')]});
 const run=statements=>w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));
 await run(MC.fenceStatements(0));
 const g0=(await MC.readControl(w.db)).counters.main,j0=await high(w);
 await assert.rejects(()=>commit(w,{commitId:'late',events:[fp('film:2','t2')]}),/prediction_domain_cas|CHECK/i);
 let c=await MC.readControl(w.db);assert.deepEqual([c.counters.main,c.journalHigh],[g0,j0],'a late writer under the fence changes nothing and loses nothing');
 assert.equal(sql(w.file,"SELECT COUNT(*) n FROM prediction_change_commit WHERE commit_id='late'")[0].n,0);
 assert.equal(c.fenceEpoch,1);
 const delayedReopen=MC.reopenStatements(1);
 await run(MC.reopenStatements(1));
 c=await MC.readControl(w.db);assert.deepEqual([c.state,c.fenceEpoch],['open',2]);
 await commit(w,{commitId:'after-reopen',events:[fp('film:3','t3')]});
 assert.ok((await high(w))>j0,'the journal continues after a reopen');
 await run(MC.fenceStatements(2));
 await assert.rejects(()=>run(delayedReopen),/prediction_domain_cas|CHECK/i,'a delayed reopen of the first fence cannot reopen the later fence');
 assert.deepEqual([(await MC.readControl(w.db)).state,(await MC.readControl(w.db)).fenceEpoch],['fenced',3]);
 await assert.rejects(()=>run(MC.fenceStatements(0)),/prediction_domain_cas|CHECK/i,'a stale fence is refused');
 await assert.rejects(()=>run(MC.newAuthorityCommitStatements(1)),/prediction_domain_cas|CHECK/i,'a new-authority commit names the epoch it was prepared under');
 await run(MC.newAuthorityCommitStatements(3));
 await assert.rejects(()=>run(MC.reopenStatements(3)),/closed_after_new_authority_commit|CHECK|prediction_domain_cas/i);
 const reset="INSERT OR REPLACE INTO prediction_migration_control(id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0,fence_epoch,new_commits) VALUES(1,'open',1,0,0,0,0,0,0)";
 assert.throws(()=>sql(w.file,reset),/control_row_is_permanent/,'INSERT OR REPLACE cannot reset a fenced row');
 assert.throws(()=>sql(w.file,"REPLACE INTO prediction_migration_control(id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES(1,'open',0,0,0,0,0)"),/control_row_is_permanent/);
 assert.throws(()=>sql(w.file,'DELETE FROM prediction_migration_control'),/control_row_is_permanent/);
 assert.throws(()=>sql(w.file,"INSERT INTO prediction_migration_control(id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES(1,'open',0,0,0,0,0)"),/control_row_is_permanent|UNIQUE/i);
 assert.throws(()=>sql(w.file,"UPDATE prediction_migration_control SET journal_active=0 WHERE id=1"),/closed_after_new_authority_commit|activation_is_fixed/);
 {const v=await world();
  assert.throws(()=>sql(v.file,"UPDATE prediction_migration_control SET journal_active=0 WHERE id=1"),/activation_is_fixed/);
  assert.throws(()=>sql(v.file,"UPDATE prediction_migration_control SET main_gen0=main_gen0+5 WHERE id=1"),/activation_is_fixed/);}
 assert.throws(()=>sql(w.file,"UPDATE prediction_migration_control SET activated_seq=9 WHERE id=1"),/activation_is_fixed/);
 assert.throws(()=>sql(w.file,"UPDATE prediction_migration_control SET fence_epoch=0 WHERE id=1"),/control_counters_are_monotone/);
 assert.equal(sql(w.file,'SELECT new_commits n FROM prediction_migration_control')[0].n,1);
}
// 6. Safe deploy: with journal_active=0 writers work and journal nothing; an absent schema fails closed, so S1 must be applied and read back BEFORE S2 deploys.
{
 const w=await world({active:0});await commit(w,{commitId:'quiet',events:[fp('film:1','t1')]});
 assert.equal(sql(w.file,'SELECT COUNT(*) n FROM prediction_change_journal')[0].n,0);
 const bare=await flowWorld({films:2});sql(bare.file,'DROP TABLE prediction_change_journal;DROP TABLE prediction_change_commit;DROP TABLE prediction_migration_control');
 await assert.rejects(()=>bare.db.batch([MC.writerGuardStatement()].map(([s,p])=>bare.db.prepare(s).bind(...p))));
 assert.match(MC.TASK_SPLIT.find(t=>t.id==='S2').gate,/AFTER S1_APPLY is read back/);
}
// Under the real S1 fence the domain marker is `fenced`, so the 0024 recovery triggers refuse every recovery write (no third recovery authority; asserted in tests/migration-0068-prediction-control.mjs).
// The completion fence is defense in depth: these cases model a writer OUTSIDE that gate (the four 0024 triggers dropped on the scratch copy) and prove the flip still compares exact facts.
const ungated=w=>sql(w.file,['prediction_recovery_cohort_insert_open','prediction_recovery_cohort_update_open','prediction_recovery_intent_insert_open','prediction_recovery_intent_update_open'].map(n=>'DROP TRIGGER IF EXISTS '+n).join(';'));
// 7. The final fence compares EXACT facts of the whole identity read-set, cohorts and intents; each mutation refuses the flip in the same batch.
{
 const make=async(extraFilms=[])=>{
  const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
  await commit(w,{commitId:'f1',events:[fp('film:1','t1')]});
  sql(w.file,`INSERT INTO film_external_id(film_id,scheme,value,trusted,conflicting) VALUES('${w.ids[0]}','tmdb','500',1,0)`);
  sql(w.file,`INSERT INTO prediction_recovery_cohort(cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES('pr_${'a'.repeat(24)}','${'k'.repeat(20)}','${'a'.repeat(64)}','${'b'.repeat(64)}','prediction_only',1,'active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')`);
  sql(w.file,`INSERT INTO prediction_recovery_intent(cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,state,created_at,expires_at) VALUES('pr_${'a'.repeat(24)}','fx','${w.ids[0]}',NULL,NULL,'prediction_only','tok-1','active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')`);
  const films=[w.ids[0],w.ids[1]];
  const d=await fenceAndDrain(w,cp,{films});assert.ok(d.done.exact,d.done.reasons.join());
  return {w,token:d.done.completionToken,films};
 };
 const probe=({w,token})=>w.db.batch([...MC.completionFence(token),['SELECT 1 AS landed',[]]].map(([s,p])=>w.db.prepare(s).bind(...p)));
 {const x=await make();await probe(x);}
 const moves={
  'journal':w=>{sql(w.file,"INSERT INTO prediction_change_commit VALUES('zz','aux',99,'d',0,'w','t')");sql(w.file,"INSERT INTO prediction_change_journal(commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES('zz','commit','zz#commit','commit','d','{}')");},
  'main counter':w=>sql(w.file,STEP.main),'aux counter':w=>sql(w.file,STEP.aux),'recovery counter':w=>sql(w.file,STEP.recovery),
  'intent replaced by another, same cardinality':w=>{sql(w.file,"UPDATE prediction_recovery_intent SET state='settled', closed_at='2026-12-06T01:00:00.000Z' WHERE film_id='fx'");sql(w.file,`INSERT INTO prediction_recovery_intent(cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,state,created_at,expires_at) VALUES('pr_${'a'.repeat(24)}','fy','${w.ids[1]}',NULL,NULL,'prediction_only','tok-9','active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')`);},
  'cohort cancelled':w=>sql(w.file,"UPDATE prediction_recovery_cohort SET state='cancelled', cancelled_at='2026-12-06T01:00:00.000Z'"),
  'Film merge (redirect), no prediction generation':w=>sql(w.file,`INSERT INTO film_redirect(from_id,to_film_id,at) VALUES('${w.ids[0]}','${w.ids[1]}','2026-12-06T00:00:00.000Z')`),
  'canonical revision':w=>sql(w.file,`INSERT OR REPLACE INTO canonical_revision(kind,id,revision,updated_at) VALUES('film','${w.ids[0]}',7,'t')`),
  'competing claim on an UNADDRESSED Film for an addressed typed pair':w=>sql(w.file,`INSERT INTO film_external_id(film_id,scheme,value,trusted,conflicting) VALUES('${w.ids[2]}','tmdb','500',0,1)`),
  'retirement of an addressed Film movie id':w=>sql(w.file,`INSERT INTO tmdb_retirement_decision(request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES('r1','${w.ids[0]}','retire','LID1','500','501','{}','{"by":"owner","at":"t","source":"s"}','owner_request','{}','t')`),
  'marker epoch (reopen and fence again)':async w=>{for(const s of [MC.reopenStatements(1),MC.fenceStatements(2)])await w.db.batch(s.map(([q,p])=>w.db.prepare(q).bind(...p)));},
 };
 for(const [name,move] of Object.entries(moves)){const x=await make();try{ungated(x.w);await move(x.w);}catch(e){assert.fail(name+': fixture mutation failed: '+String(e.message).slice(0,200));}await assert.rejects(()=>probe(x),/prediction_domain_cas|CHECK/i,name+': refused in the same batch');}
 // the Film/Person authority marker is part of the read-set (its real transitions need the cutover prerequisites, so a moved marker is modelled by a token that saw another generation)
 {const x=await make();assert.match(x.token.control.identity.facts.marker,/"generation":0/);
  const moved=structuredClone(x.token);moved.control.identity.facts.marker=moved.control.identity.facts.marker.replace('"generation":0','"generation":1');
  await assert.rejects(()=>probe({w:x.w,token:moved}),/prediction_domain_cas|CHECK/i,'a moved Film/Person marker refuses the flip');}
 // more than 200 VALID active intents (RECOVERY_LIMITS allows 300): read in pages, never refused, fenced page by page
 {const x=await make();ungated(x.w);   // retained-state fixtures are added after the drain: a writer outside the gate
  for(let c=0;c<5;c++){const cid='pr_'+String(c).repeat(24);
   sql(x.w.file,`INSERT INTO prediction_recovery_cohort(cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES('${cid}','q${c}${'k'.repeat(20)}','${'a'.repeat(64)}','${'b'.repeat(64)}','prediction_only',50,'active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')`);
   sql(x.w.file,Array.from({length:50},(_,i)=>`INSERT INTO prediction_recovery_intent(cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,state,created_at,expires_at) VALUES('${cid}','b${c}x${i}','film:b${c}x${i}',NULL,NULL,'prediction_only','tok-${c}-${i}','active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')`).join(';\n'));}
  const ctl=await MC.readControl(x.w.db);
  assert.equal(ctl.intents.reduce((n,p)=>n+p.n,0),251,'all active intents are read');assert.ok(ctl.intents.length>=3,'in pages of at most 100');
  const cov=await MC.verifyCoverage(x.w.db,ctl),hi=await high(x.w),cp=MC.startPass(ctl);
  const done=await MC.completion(x.w.db,{...cp,afterSeq:hi,appliedSeq:hi},{ack:ackAt(x.w,cp,hi),coverage:cov,finalParity:await parityOf(x.w,x.films),films:x.films,identityScope:{total:x.films.length,covered:x.films.length}});
  assert.ok(done.exact,done.reasons.join());
  ungated(x.w);sql(x.w.file,"UPDATE prediction_recovery_intent SET state='cancelled', closed_at='2026-12-06T02:00:00.000Z' WHERE film_id='b3x7'");
  await assert.rejects(()=>probe({w:x.w,token:done.completionToken}),/prediction_domain_cas|CHECK/i,'one intent in a later page moved: refused');}
 // exact page multiples (100/200/300 retained rows): the terminal page is empty, and the tail guard must start after the LAST NONEMPTY key, never count every row
 for(const target of [100,200,300])for(const what of ['intents','cohorts']){
  const x=await make();ungated(x.w);const have=(await MC.readControl(x.w.db))[what].reduce((n,p)=>n+p.n,0);
  const stamp="'2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z'";
  if(what==='intents'){
   const need=target-have,cohorts=Math.ceil(need/50);
   for(let c=0;c<cohorts;c++){const cid='pr_'+(0x100000+c).toString(16).padStart(24,'0'),n=Math.min(50,need-c*50);
    sql(x.w.file,`INSERT INTO prediction_recovery_cohort(cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES('${cid}','m${c}${'k'.repeat(20)}','${'a'.repeat(64)}','${'b'.repeat(64)}','prediction_only',${n},'active',${stamp})`);
    sql(x.w.file,Array.from({length:n},(_,i)=>`INSERT INTO prediction_recovery_intent(cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,state,created_at,expires_at) VALUES('${cid}','m${c}x${i}','film:m${c}x${i}',NULL,NULL,'prediction_only','tk-${c}-${i}','active',${stamp})`).join(';\n'));}
  }else{
   for(let c=0;c<target-have;c++){const cid='pr_'+(0x200000+c).toString(16).padStart(24,'0');
    sql(x.w.file,`INSERT INTO prediction_recovery_cohort(cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES('${cid}','n${String(c).padStart(21,'0')}','${'a'.repeat(64)}','${'b'.repeat(64)}','prediction_only',1,'active',${stamp})`);}
  }
  const ctl=await MC.readControl(x.w.db);assert.equal(ctl[what].reduce((n,p)=>n+p.n,0),target,what+' '+target+' rows read');
  assert.equal(ctl[what].at(-1).n,0,what+' '+target+': an exact multiple ends with an empty terminal page');
  const cov=await MC.verifyCoverage(x.w.db,ctl),hi=await high(x.w),cp=MC.startPass(ctl);
  const done=await MC.completion(x.w.db,{...cp,afterSeq:hi,appliedSeq:hi},{ack:ackAt(x.w,cp,hi),coverage:cov,finalParity:await parityOf(x.w,x.films),films:x.films,identityScope:{total:x.films.length,covered:x.films.length}});
  assert.ok(done.exact,what+' '+target+': '+done.reasons.join());
  await probe({w:x.w,token:done.completionToken});
  // unchanged facts fence successfully (above); a row appended after the last key is refused
  const tail=`INSERT INTO prediction_recovery_cohort(cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES('pr_ffffffffffffffffffffffff','nzzzzzzzzzzzzzzzzzzzzz','${'a'.repeat(64)}','${'b'.repeat(64)}','prediction_only',1,'active',${stamp})`;
  ungated(x.w);sql(x.w.file,tail);
  if(what==='intents')sql(x.w.file,`INSERT INTO prediction_recovery_intent(cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,state,created_at,expires_at) VALUES('pr_ffffffffffffffffffffffff','tail','film:tail',NULL,NULL,'prediction_only','tk-tail','active',${stamp})`);
  await assert.rejects(()=>probe({w:x.w,token:done.completionToken}),/prediction_domain_cas|CHECK/i,what+': tail insertion refused at exact multiple '+target);
 }
 // a change between parity and completion is refused, not certified against the new facts
 const y=await make();
 const films=y.films,cp0=MC.startPass(await MC.readControl(y.w.db)),hi=await high(y.w);
 const parity=await parityOf(y.w,films);
 sql(y.w.file,`INSERT INTO film_redirect(from_id,to_film_id,at) VALUES('${y.w.ids[0]}','${y.w.ids[1]}','2026-12-06T00:00:00.000Z')`);
 const ctl=await MC.readControl(y.w.db),cov=await MC.verifyCoverage(y.w.db,ctl);
 const stale=await MC.completion(y.w.db,{...cp0,afterSeq:hi,appliedSeq:hi},{ack:ackAt(y.w,cp0,hi),coverage:cov,finalParity:parity,films,identityScope:{total:films.length,covered:films.length}});
 assert.ok(stale.reasons.includes('stale_parity'),'a Film merge after parity but before completion: '+stale.reasons.join());
 // the whole scope is covered in chunks, never a global cap
 const many=Array.from({length:450},(_,i)=>'film:bulk'+i);
 const chunked=await MC.completion(y.w.db,{...cp0,afterSeq:hi,appliedSeq:hi},{ack:ackAt(y.w,cp0,hi),coverage:cov,finalParity:{done:true,digest:'p',bound:{}},films:many,identityScope:{total:many.length,covered:many.length}});
 assert.ok(chunked.reasons.includes('stale_parity'));assert.equal(chunked.control.identityChunks.length,2,'450 Films are read as 3 chunks of at most 200 (one in the control read, two more)');
 await assert.rejects(()=>MC.readIdentity(y.w.db,many),/addressed_films/);
}
// 8. Bounded two-sided parity: an empty old table against a large ledger tail, page-size invariance, malformed pages, enforced page size.
{
 const ledger=Array.from({length:1000},(_,i)=>({key:'k'+String(i).padStart(4,'0'),digest:'d'}));
 const rangeOf=rows=>async(after,limit)=>rows.filter(r=>r.key>after).slice(0,limit);
 let after='',pages=0,removed=0,maxRead=0;
 for(;;){const r=await MC.boundedParityPage({oldRange:rangeOf([]),ledgerRange:rangeOf(ledger),after,limit:100});pages++;removed+=r.diffs.filter(d=>d.kind==='removed').length;maxRead=Math.max(maxRead,r.readOld+r.readLedger);if(r.done)break;after=r.next;}
 assert.equal(removed,1000);assert.equal(pages,11);assert.ok(maxRead<=200);
 const old=ledger.filter((_,i)=>i%3).map(r=>({...r,digest:r.key.endsWith('7')?'x':'d'}));
 const result=size=>(async()=>{let a='',out=[];for(;;){const r=await MC.boundedParityPage({oldRange:rangeOf(old),ledgerRange:rangeOf(ledger),after:a,limit:size});out.push(...r.diffs);if(r.done)break;a=r.next;}return JSON.stringify(out);})();
 assert.equal(await result(7),await result(500));
 await assert.rejects(()=>MC.boundedParityPage({oldRange:rangeOf([]),ledgerRange:async()=>[{key:'b',digest:'d'},{key:'a',digest:'d'}],after:'',limit:5}),/range_not_ascending/);
 await assert.rejects(()=>MC.boundedParityPage({oldRange:rangeOf([]),ledgerRange:async(a)=>[{key:a,digest:'d'}],after:'m',limit:1}),/range_not_ascending/);
 await assert.rejects(()=>MC.boundedParityPage({oldRange:rangeOf([]),ledgerRange:async()=>ledger.slice(0,20),after:'',limit:5}),/page_exceeds_limit/);
}
// 9. The delivery split: explicit, acyclic, ends in retirement; the enable step is a P8 prerequisite and not a P18 Done prerequisite.
{
 const ids=new Set(MC.TASK_SPLIT.map(t=>t.id));assert.equal(ids.size,MC.TASK_SPLIT.length);
 for(const t of MC.TASK_SPLIT)for(const d of t.dependsOn)assert.ok(ids.has(d),'dependency '+d+' of '+t.id+' exists');
 assert.ok(!MC.TASK_SPLIT.find(t=>t.id==='P18').dependsOn.includes('ENABLE'));
 assert.deepEqual(MC.TASK_SPLIT.find(t=>t.id==='S2').dependsOn,['S1']);assert.ok(MC.TASK_SPLIT.find(t=>t.id==='ENABLE').dependsOn.includes('S1_APPLY'),'the S1 apply is its own owner-gated operation');
 assert.equal(MC.TASK_SPLIT.at(-1).id,'RETIRE');
}
console.log('prediction-migration-control: ok');
