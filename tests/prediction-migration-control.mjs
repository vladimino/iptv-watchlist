// AIR-834 rework 2 (ADR 0245 decision 16, P18): offline proof of the CONSUMER side of the explicit journal and closure contracts (src/prediction-migration-control.js) against the contract
// fixture on the real schema. The reference writer is built from the module's own statement builders; S2 will integrate exactly those into the real old writers. No production, no migration.
import assert from 'node:assert/strict';
import * as MC from '../src/prediction-migration-control.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';

const world=async({active=1}={})=>{
 const w=await flowWorld({films:4});
 for(const ddl of MC.CONTRACT_DDL)sql(w.file,ddl);
 const g=sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(w.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(w.file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;
 sql(w.file,`INSERT INTO prediction_migration_control(id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES(1,'open',${active},0,${g},${a},${r})`);
 w.ids=['film:m1','film:m2','film:m3'];
 sql(w.file,"INSERT INTO film(id,contract_version,updated_at) VALUES ('film:m1',1,'t'),('film:m2',1,'t'),('film:m3',1,'t')");
 return w;
};
const STEP={main:'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1',aux:'UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1',recovery:'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1'};
const COUNTER={main:'prediction_domain_authority WHERE id=1 AND generation=?',aux:'prediction_aux_authority WHERE id=1 AND generation=?',recovery:'prediction_recovery_revision WHERE id=1 AND revision=?'};
let clock=0;
const fp=(filmId,generatedAt,producedBy='run1')=>({family:'fingerprint',kind:'changed',evidence:{filmId,hash:'h',schema:'s1',prompt:'p1',generatedAt,producedBy,binding:{filmId}}});
// reference instrumented writer: guard, commit head (idempotency BEFORE the mutation), counter CAS, the source mutation, events, one batch
async function commit(w,{stream='main',commitId,events,step=true,generation}){
 const control=await MC.readControl(w.db);
 const gen=generation??control.counters[stream]+(step?1:0);
 const statements=[MC.writerGuardStatement(),MC.commitHeadStatement({commitId,stream,generation:gen,writer:'ref',committedAt:'2026-12-06T00:00:'+String(clock++%60).padStart(2,'0')+'.000Z',events}),
  ['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM '+COUNTER[stream]+') WHERE id=1',[control.counters[stream]]],
  ...(step?[[STEP[stream],[]]]:[]),...MC.eventStatements({commitId,events})];
 return w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));
}
const high=async w=>(await MC.readControl(w.db)).journalHigh;
const ackOf=(cp,seq)=>({passId:cp.passId,appliedSeq:seq});
const fenceAndDrain=async(w,cp0,{films=[]}={})=>{
 await w.db.batch(MC.fenceStatements().map(([s,p])=>w.db.prepare(s).bind(...p)));
 const hi=await high(w);let cp={...cp0,afterSeq:hi,appliedSeq:hi};
 const control=await MC.readControl(w.db);
 const coverage=await MC.verifyCoverage(w.db,control,{});
 return {cp,hi,coverage,done:await MC.completion(w.db,cp,{ack:ackOf(cp,hi),coverage,finalParity:{done:true,digest:'parity-1'},films})};
};

// 1. Committed evidence: identical-content generations stay two distinct occurrences with their provenance; replay is classified BEFORE the mutation; a conflicting replay is refused.
{
 const w=await world();const cp=MC.startPass(await MC.readControl(w.db));
 await commit(w,{commitId:'run1:film:a',events:[fp('film:a','2026-12-06T01:00:00.000Z','run1')]});
 await commit(w,{commitId:'run2:film:a',events:[fp('film:a','2026-12-06T02:00:00.000Z','run2')]});     // same content, a second genuine generation
 await commit(w,{commitId:'run3:lin',events:[{family:'lineage',kind:'added',evidence:{filmId:'film:a',replacedAt:'t',version:'v1',binding:{x:1},rotatedOut:'v0'}}]});
 const page=await MC.readJournalPage(w.db,{afterSeq:cp.afterSeq,limit:50});
 const fps=MC.applyPlan(page,cp.appliedSeq).filter(r=>r.family==='fingerprint');
 assert.equal(fps.length,2);assert.notEqual(fps[0].eventKey,fps[1].eventKey,'identical content, different provenance: two occurrences');
 assert.equal(JSON.parse(fps[1].evidenceJson).generatedAt,'2026-12-06T02:00:00.000Z','the exact evidence is kept immutably, not reconstructed');
 assert.ok(MC.applyPlan(page,0).some(r=>r.family==='lineage'&&JSON.parse(r.evidenceJson).rotatedOut==='v0'),'lineage rotation names the version that left');
 // replay of run2: the batch aborts at the commit head, BEFORE the source write: the counter moved once only
 const before=(await MC.readControl(w.db)).counters.main;
 await assert.rejects(()=>commit(w,{commitId:'run2:film:a',events:[fp('film:a','2026-12-06T02:00:00.000Z','run2')],generation:before+1}));
 assert.equal((await MC.readControl(w.db)).counters.main,before,'the source mutation did not run twice');
 assert.equal((await MC.classifyReplay(w.db,{commitId:'run2:film:a',stream:'main',generation:before-1,events:[fp('film:a','2026-12-06T02:00:00.000Z','run2')]})).kind,'replay_equivalent');
 assert.equal((await MC.classifyReplay(w.db,{commitId:'run2:film:a',stream:'main',generation:before-1,events:[fp('film:a','2026-12-06T09:00:00.000Z','run2')]})).kind,'conflict','a changed payload under the same commit id is refused');
 assert.equal((await MC.classifyReplay(w.db,{commitId:'other',stream:'main',generation:before,events:[fp('film:a','t')]})).kind,'conflict','a different commit claiming an existing generation is refused');
 assert.throws(()=>MC.eventsOf([{family:'fingerprint',kind:'changed',evidence:{filmId:'film:a'}}]),/event_field_missing/);
 assert.throws(()=>MC.eventsOf([{family:'nope',kind:'added',evidence:{}}]),/event_family/);
 // crash after commit before the ledger acknowledged: the page is re-read, the ledger skips what it holds
 const ack={passId:cp.passId,appliedSeq:page.rows[2].seq};
 const resumed=MC.resumePass(cp,await MC.readControl(w.db),ack);
 const again=await MC.readJournalPage(w.db,{afterSeq:resumed.afterSeq,limit:50});
 assert.ok(MC.applyPlan(again,resumed.appliedSeq).every(r=>r.seq>ack.appliedSeq));
}
// 2. Pages carry complete commit groups only, any page size gives the same rows, a group larger than the page is refused.
{
 const w=await world();for(let i=0;i<5;i++)await commit(w,{commitId:'g'+i,events:[fp('film:'+i,'t'+i),{family:'pointer',kind:'changed',evidence:{filmId:'film:'+i,version:'v'+i,generation:i,binding:{}}}]});
 const all=(await MC.readJournalPage(w.db,{afterSeq:0,limit:500})).rows.map(r=>r.seq);assert.equal(all.length,15);
 for(const size of [3,4,5,7,500]){let at=0,got=[];for(;;){const pg=await MC.readJournalPage(w.db,{afterSeq:at,limit:size});if(!pg.rows.length)break;assert.equal(pg.rows.at(-1).kind,'commit','a page ends at a group boundary');got.push(...pg.rows.map(r=>r.seq));at=pg.nextSeq;}assert.deepEqual(got,all,'page size '+size);}
 await assert.rejects(()=>MC.readJournalPage(w.db,{afterSeq:0,limit:2}),/journal_group_exceeds_page/);
 await assert.rejects(()=>MC.readJournalPage(w.db,{afterSeq:0,limit:1}),/journal_limit/);
 const m=new P0.ResourceMeter();await MC.readJournalPage(w.db,{afterSeq:0,limit:6,meter:m});assert.equal(m.get('rows_read'),6,'work bounded by the page');
}
// 3. Acknowledgement is durable and bound: no caller number can make a pass exact.
{
 const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
 for(let i=0;i<3;i++)await commit(w,{commitId:'a'+i,events:[fp('film:'+i,'t'+i)]});
 const page=await MC.readJournalPage(w.db,{afterSeq:0,limit:50});
 assert.throws(()=>MC.advance(cp,page,{passId:'other',appliedSeq:page.nextSeq}),/foreign_ack/);
 assert.throws(()=>MC.advance(cp,page,{passId:cp.passId,appliedSeq:page.nextSeq-1}),/ack_not_page_end/);
 assert.throws(()=>MC.advance({...cp,afterSeq:5},page,{passId:cp.passId,appliedSeq:page.nextSeq}),/page_not_after_cursor/);
 // a forged checkpoint at the high-water with nothing applied is not exact
 const forged={...cp,afterSeq:page.nextSeq};
 await w.db.batch(MC.fenceStatements().map(([s,p])=>w.db.prepare(s).bind(...p)));
 const control=await MC.readControl(w.db),coverage=await MC.verifyCoverage(w.db,control,{});
 const bad=await MC.completion(w.db,forged,{ack:ackOf(cp,page.nextSeq),coverage,finalParity:{done:true,digest:'d'}});
 assert.ok(!bad.exact&&bad.reasons.includes('ledger_not_acknowledged_to_high_water'));
 const noParity=await MC.completion(w.db,{...cp,afterSeq:page.nextSeq,appliedSeq:page.nextSeq},{ack:ackOf(cp,page.nextSeq),coverage});
 assert.ok(noParity.reasons.includes('final_parity_missing'),'a drained journal alone is not final parity');
 assert.throws(()=>MC.resumePass(cp,control,{passId:cp.passId,appliedSeq:control.journalHigh+5}),/ack_ahead_of_journal/);
 assert.throws(()=>MC.resumePass(cp,control,{passId:'x',appliedSeq:0}),/foreign_ack/);
 assert.throws(()=>MC.resumePass({...cp,passId:'x'},control,ackOf(cp,0)),/pass_identity/);
 const good=await MC.completion(w.db,{...cp,afterSeq:page.nextSeq,appliedSeq:page.nextSeq},{ack:ackOf(cp,page.nextSeq),coverage,finalParity:{done:true,digest:'d'}});
 assert.ok(good.exact,good.reasons.join());
}
// 4. Coverage is exact and incremental: gaps, wrong generations and incomplete groups are found; work per call is bounded; streams use their own counters.
{
 const w=await world();
 for(let i=0;i<5;i++)await commit(w,{commitId:'c'+i,events:[fp('film:'+i,'t'+i)]});
 await commit(w,{stream:'aux',commitId:'x1',events:[{family:'manifest',kind:'added',evidence:{runId:'r1',manifestDigest:'m'}}]});
 let control=await MC.readControl(w.db);
 let v={},steps=0;const m=new P0.ResourceMeter();
 for(;;){const r=await MC.verifyCoverage(w.db,control,v,{limit:2,meter:m});assert.ok(r.ok,JSON.stringify(r.problems));v=r.verified;steps++;if(r.complete)break;}
 assert.equal(steps,3,'5 main commits in pages of 2');assert.ok(m.get('rows_read')<=7);
 // baseline 10, live 12, journal 11 and 99: the old DISTINCT count would pass; the interval check does not
 const g=await world();sql(g.file,'UPDATE prediction_migration_control SET main_gen0=main_gen0 WHERE id=1');
 const b=(await MC.readControl(g.db)).counters.main;
 sql(g.file,`INSERT INTO prediction_change_commit VALUES('k1','main',${b+1},'d',0,'w','t'),('k99','main',99,'d',0,'w','t')`);
 sql(g.file,'UPDATE prediction_domain_authority SET generation=generation+2 WHERE id=1');
 let r=await MC.verifyCoverage(g.db,await MC.readControl(g.db),{});
 assert.ok(!r.ok&&r.problems.some(p=>p.code==='group_incomplete'||p.code==='generation_gap'||p.code==='counter_without_commit'),JSON.stringify(r.problems));
 // a counter that moved without any commit group (an uninstrumented counter step)
 const h=await world();sql(h.file,'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');
 r=await MC.verifyCoverage(h.db,await MC.readControl(h.db),{});assert.ok(!r.ok&&r.problems[0].code==='counter_without_commit');
 // a missing marker fails closed
 const bare=await flowWorld({films:2});await assert.rejects(()=>MC.readControl(bare.db),/migration_control_unavailable|control_marker_missing/);
}
// 5. Reversible closure with exact atomic transitions, and the irreversible boundary.
{
 const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
 await commit(w,{commitId:'t1',events:[fp('film:1','t1')]});
 const run=statements=>w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));
 await run(MC.fenceStatements());
 const g0=(await MC.readControl(w.db)).counters.main,j0=await high(w);
 await assert.rejects(()=>commit(w,{commitId:'late',events:[fp('film:2','t2')]}),/prediction_domain_cas|CHECK/i);
 let c=await MC.readControl(w.db);assert.deepEqual([c.counters.main,c.journalHigh],[g0,j0],'a late writer under the fence changes nothing and loses nothing: its commit group is absent, the source write did not run');
 assert.equal(sql(w.file,"SELECT COUNT(*) n FROM prediction_change_commit WHERE commit_id='late'")[0].n,0);
 // a failed final parity: reopen is allowed before any new-authority commit; the epoch moves and journal continuity holds
 const epoch=c.fenceEpoch;await run(MC.reopenStatements());
 c=await MC.readControl(w.db);assert.equal(c.state,'open');assert.equal(c.fenceEpoch,epoch+1);
 await commit(w,{commitId:'after-reopen',events:[fp('film:3','t3')]});
 assert.ok((await high(w))>j0,'the journal continues after a reopen');
 await run(MC.fenceStatements());await run(MC.newAuthorityCommitStatements());     // the irreversible boundary
 await assert.rejects(()=>run(MC.reopenStatements()),/closed_after_new_authority_commit|CHECK|prediction_domain_cas/i);
 assert.throws(()=>sql(w.file,'DELETE FROM prediction_migration_control'),/control_row_is_permanent/);
 assert.throws(()=>sql(w.file,"INSERT INTO prediction_migration_control(id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES(1,'open',0,0,0,0,0)"),/UNIQUE|constraint/i,'no re-insert bypass');
 assert.throws(()=>sql(w.file,"UPDATE prediction_migration_control SET journal_active=0 WHERE id=1"),/closed_after_new_authority_commit/);
 assert.throws(()=>sql(w.file,"UPDATE prediction_migration_control SET activated_seq=9 WHERE id=1"),/activation_is_fixed/);
 // the fence of an earlier epoch is refused once the marker moved
}
// 6. Inert safe deploy: with journal_active=0 writers work and journal nothing; a missing control table fails closed.
{
 const w=await world({active:0});await commit(w,{commitId:'quiet',events:[fp('film:1','t1')]});
 assert.equal(sql(w.file,'SELECT COUNT(*) n FROM prediction_change_journal')[0].n,0);assert.equal((await MC.readControl(w.db)).counters.main,sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g);
 const bare=await flowWorld({films:2});
 await assert.rejects(()=>bare.db.batch([MC.writerGuardStatement()].map(([s,p])=>bare.db.prepare(s).bind(...p))));
}
// 7. The final fence compares EXACT facts: each equal-cardinality mutation, moved marker or moved journal refuses the flip in the same batch.
{
 const make=async()=>{
  const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
  await commit(w,{commitId:'f1',events:[fp('film:1','t1')]});
  sql(w.file,`INSERT INTO prediction_recovery_cohort(cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES('pr_${'a'.repeat(24)}','${'k'.repeat(20)}','${'a'.repeat(64)}','${'b'.repeat(64)}','prediction_only',1,'active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')`);
  sql(w.file,`INSERT INTO prediction_recovery_intent(cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,state,created_at,expires_at) VALUES('pr_${'a'.repeat(24)}','fx','${w.ids[0]}',NULL,NULL,'prediction_only','tok-1','active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')`);
  const d=await fenceAndDrain(w,cp,{films:w.ids});assert.ok(d.done.exact,d.done.reasons.join());
  return {w,token:d.done.completionToken};
 };
 const probe=({w,token})=>w.db.batch([...MC.completionFence(token),['SELECT 1 AS landed',[]]].map(([s,p])=>w.db.prepare(s).bind(...p)));
 {const x=await make();await probe(x);}                                                          // nothing moved: lands
 const moves={
  'journal':w=>{sql(w.file,"INSERT INTO prediction_change_commit VALUES('zz','aux',99,'d',0,'w','t')");sql(w.file,"INSERT INTO prediction_change_journal(commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES('zz','commit','zz#commit','commit','d','{}')");},
  'main counter':w=>sql(w.file,STEP.main),'aux counter':w=>sql(w.file,STEP.aux),'recovery counter':w=>sql(w.file,STEP.recovery),
  'intent replaced by another, same cardinality':w=>{sql(w.file,"UPDATE prediction_recovery_intent SET state='settled', closed_at='2026-12-06T01:00:00.000Z' WHERE film_id='fx'");sql(w.file,`INSERT INTO prediction_recovery_intent(cohort_id,film_id,canonical_film_id,tmdb,lid,mode,prediction_token,state,created_at,expires_at) VALUES('pr_${'a'.repeat(24)}','fy','${w.ids[1]}',NULL,NULL,'prediction_only','tok-9','active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')`);},
  'Film merge (redirect), no prediction generation':w=>sql(w.file,`INSERT INTO film_redirect(from_id,to_film_id,at) VALUES('${w.ids[0]}','${w.ids[1]}','2026-12-06T00:00:00.000Z')`),
  'canonical revision':w=>sql(w.file,`INSERT OR REPLACE INTO canonical_revision(kind,id,revision,updated_at) VALUES('film','${w.ids[0]}',7,'t')`),
  'external-id claim':w=>sql(w.file,`INSERT INTO film_external_id(film_id,scheme,value,trusted,conflicting) VALUES('${w.ids[0]}','tmdb','999',1,0)`),
  'marker epoch (reopen and fence again)':async w=>{for(const s of [MC.reopenStatements(),MC.fenceStatements()])await w.db.batch(s.map(([q,p])=>w.db.prepare(q).bind(...p)));},
 };
 for(const [name,move] of Object.entries(moves)){const x=await make();await move(x.w);await assert.rejects(()=>probe(x),/prediction_domain_cas|CHECK/i,name+': refused in the same batch');}
 // retargeting with the SAME number of rows
 const y=await make();sql(y.w.file,`INSERT INTO film_redirect(from_id,to_film_id,at) VALUES('${y.w.ids[0]}','${y.w.ids[1]}','2026-12-06T00:00:00.000Z')`);
 const t2=(await MC.completion(y.w.db,{...MC.startPass(await MC.readControl(y.w.db)),afterSeq:await high(y.w),appliedSeq:await high(y.w)},{ack:{passId:MC.passIdOf(await MC.readControl(y.w.db)),appliedSeq:await high(y.w)},coverage:await MC.verifyCoverage(y.w.db,await MC.readControl(y.w.db),{}),finalParity:{done:true,digest:'p'},films:y.w.ids})).completionToken;
 assert.ok(t2);sql(y.w.file,`UPDATE film_redirect SET to_film_id='${y.w.ids[2]}' WHERE from_id='${y.w.ids[0]}'`);
 await assert.rejects(()=>probe({w:y.w,token:t2}),/prediction_domain_cas|CHECK/i,'a retarget with equal cardinality is refused');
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
 assert.equal(MC.TASK_SPLIT.at(-1).id,'RETIRE');
}
console.log('prediction-migration-control: ok');
