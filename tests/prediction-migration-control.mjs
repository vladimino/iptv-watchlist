// AIR-834 rework (ADR 0245 decision 16, P18): offline proof of the CONSUMER side of the explicit journal and closure contracts (src/prediction-migration-control.js).
// The contract schema is applied to a throwaway sqlite file only as a fixture (it is NOT a migration); the writers below are the contract's REFERENCE writer built from the module's own statement builders.
import assert from 'node:assert/strict';
import * as MC from '../src/prediction-migration-control.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';

const world=async()=>{
 const w=await flowWorld({films:4});
 for(const ddl of MC.CONTRACT_DDL)sql(w.file,ddl);
 const g=sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,a=sql(w.file,'SELECT generation g FROM prediction_aux_authority WHERE id=1')[0].g,r=sql(w.file,'SELECT revision g FROM prediction_recovery_revision WHERE id=1')[0].g;
 sql(w.file,`INSERT INTO prediction_migration_control(id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES(1,'open',1,0,${g},${a},${r})`);
 return w;
};
let clock=0;
// reference instrumented writer: guard first, the real counter step, journal rows last, one batch
async function commit(w,{stream='main',replayId,entries=[],step=true,writer='ref'}){
 const control=await MC.readControl(w.db);
 const gen=control.counters[stream]+(step?1:0);
 const table={main:["UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1"],aux:["UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1"],recovery:["UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1"]}[stream];
 const statements=[MC.writerGuardStatement(),...(step?[[table[0],[]]]:[]),...MC.journalStatements({stream,generation:gen,writer,committedAt:'2026-12-06T00:00:'+String(clock++%60).padStart(2,'0')+'.000Z',entries,replayId})];
 return w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));
}
const e=(filmId,kind='changed',digest='d')=>({family:'fingerprint',filmId,kind,digest});

// 1. Two genuine same-content commits between observations are carried exactly once each; a replay is not a new occurrence.
{
 const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
 await commit(w,{replayId:'run1:film:a:h',entries:[e('film:a')]});
 await commit(w,{replayId:'run2:film:a:h',entries:[e('film:a')]});                     // same content, second genuine commit
 await commit(w,{replayId:'run2:film:a:h',entries:[e('film:a')],step:false}).catch(()=>{});   // replay of the second request
 const page=await MC.readJournalPage(w.db,{afterSeq:cp.afterSeq,limit:50});
 assert.equal(MC.applyPlan(page,cp.appliedSeq).filter(r=>r.filmId==='film:a').length,2,'two occurrences, exactly once each');
 assert.equal(page.rows.filter(r=>r.replayId.startsWith('run2:film:a:h#0')).length,1,'a replay is ignored by its stable id');
}
// 2. Pages are bounded and progress deterministically; limit is validated; any page size yields the same rows.
{
 const w=await world();for(let i=0;i<7;i++)await commit(w,{replayId:'r'+i,entries:[e('film:'+i)]});
 await assert.rejects(()=>MC.readJournalPage(w.db,{afterSeq:0,limit:0}),/journal_limit/);
 await assert.rejects(()=>MC.readJournalPage(w.db,{afterSeq:0,limit:100000}),/journal_limit/);
 const all=(await MC.readJournalPage(w.db,{afterSeq:0,limit:500})).rows.map(r=>r.seq);
 for(const size of [1,2,3,500]){let at=0,got=[];for(;;){const pg=await MC.readJournalPage(w.db,{afterSeq:at,limit:size});got.push(...pg.rows.map(r=>r.seq));if(!pg.full)break;at=pg.nextSeq;}assert.deepEqual(got,all,'page size '+size);}
 const m=new P0.ResourceMeter();await MC.readJournalPage(w.db,{afterSeq:0,limit:3,meter:m});assert.equal(m.get('rows_read'),3,'work bounded by the page');
}
// 3. Resume, crash between ledger apply and checkpoint, token movement, re-activation.
{
 const w=await world();let control=await MC.readControl(w.db);let cp=MC.startPass(control);
 for(let i=0;i<4;i++)await commit(w,{replayId:'q'+i,entries:[e('film:'+i)]});
 const p1=await MC.readJournalPage(w.db,{afterSeq:cp.afterSeq,limit:3});
 const ledgerApplied=p1.nextSeq;                                      // ledger applied page 1, but the checkpoint was NOT saved (crash)
 control=await MC.readControl(w.db);
 const resumed=MC.resumePass(cp,control,{ledgerAppliedSeq:ledgerApplied});
 assert.equal(resumed.afterSeq,ledgerApplied,'resume continues from the ledger, not from the stale checkpoint');
 const p2=await MC.readJournalPage(w.db,{afterSeq:resumed.afterSeq,limit:50});
 assert.deepEqual(MC.applyPlan(p2,resumed.appliedSeq).map(r=>r.seq).filter(s=>s<=ledgerApplied),[],'rows the ledger already holds are not applied twice');
 // the start token moved (more commits happened) but the pass identity did not: the log continues
 await commit(w,{replayId:'q9',entries:[e('film:9')]});
 assert.doesNotThrow(()=>MC.resumePass(resumed,control,{ledgerAppliedSeq:ledgerApplied}));
 assert.throws(()=>MC.resumePass({...cp,passId:'x'},control,{ledgerAppliedSeq:0}),/pass_identity/);
 assert.throws(()=>MC.resumePass({...cp,appliedSeq:5,afterSeq:5},control,{ledgerAppliedSeq:2}),/ledger_behind_checkpoint/);
 assert.throws(()=>MC.resumePass({...cp,afterSeq:999},control,{ledgerAppliedSeq:0}),/cursor_ahead_of_journal/);
 sql(w.file,'UPDATE prediction_migration_control SET activated_seq=3 WHERE id=1');      // re-activation changes identity
 const reactivated=await MC.readControl(w.db);
 assert.throws(()=>MC.resumePass(cp,reactivated,{ledgerAppliedSeq:0}),/pass_identity/);
}
// 4. Uninstrumented writers fail closed: any stream whose counter moved without a journaled commit is a gap, and completion is refused.
{
 const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
 await commit(w,{replayId:'a1',entries:[e('film:1')]});
 let cov=await MC.coverage(w.db,await MC.readControl(w.db));assert.ok(cov.ok);
 sql(w.file,'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1');   // retry/queue/profile writer without a journal row
 sql(w.file,'UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1');       // aux writer without a journal row
 sql(w.file,'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
 cov=await MC.coverage(w.db,await MC.readControl(w.db));
 assert.deepEqual([cov.ok,cov.streams.main.gap,cov.streams.aux.gap,cov.streams.recovery.gap],[false,1,1,1]);
 const done=await MC.completion(w.db,{...cp,afterSeq:(await MC.readControl(w.db)).journalHigh});
 assert.ok(!done.exact&&done.reasons.includes('uninstrumented_writer')&&done.completionToken===null);
 const missing=await flowWorld({films:2});await assert.rejects(()=>MC.readControl(missing.db),/migration_control_unavailable|control_marker_missing/);
}
// 5. Closure: refusal is inside the writer's own batch, closed_old is terminal, and a late writer writes nothing.
{
 const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
 await commit(w,{replayId:'c1',entries:[e('film:1')]});
 cp=MC.advance(cp,await MC.readJournalPage(w.db,{afterSeq:0,limit:50}));
 let done=await MC.completion(w.db,cp);assert.ok(!done.exact&&done.reasons.includes('old_writers_not_closed'),'open authority is never exact');
 const before=sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g;
 const tok=(await MC.completion(w.db,cp)).completionToken;assert.equal(tok,null,'not exact while open: no token, so no fence can be built');
 sql(w.file,"UPDATE prediction_migration_control SET state='closed_old' WHERE id=1");
 await assert.rejects(()=>commit(w,{replayId:'late',entries:[e('film:2')]}),/prediction_domain_cas|CHECK/i);
 assert.equal(sql(w.file,'SELECT generation g FROM prediction_domain_authority WHERE id=1')[0].g,before,'a late writer under closed_old changes nothing');
 assert.equal(sql(w.file,"SELECT COUNT(*) n FROM prediction_change_journal WHERE replay_id LIKE 'late%'")[0].n,0);
 assert.throws(()=>sql(w.file,"UPDATE prediction_migration_control SET state='open' WHERE id=1"),/closed_old_is_terminal/,'one-way');
 sql(w.file,'UPDATE prediction_migration_control SET new_authority_epoch=new_authority_epoch+1 WHERE id=1'); // the new authority reopens through its own counter only
 assert.equal(sql(w.file,'SELECT state s FROM prediction_migration_control WHERE id=1')[0].s,'closed_old');
 // fresh old code (no instrumentation) fails closed on any mode other than d1: existing behaviour, and aux has a 'closed' mode already
}
// 6. Final fence binds journal high-water, all three counters, Film identity (merge) and the active-intent payload; each moved marker refuses the batch in the same batch.
{
 const w=await world();let cp=MC.startPass(await MC.readControl(w.db));
 await commit(w,{replayId:'f1',entries:[e('film:1')]});
 cp=MC.advance(cp,await MC.readJournalPage(w.db,{afterSeq:0,limit:50}));
 sql(w.file,"UPDATE prediction_migration_control SET state='closed_old' WHERE id=1");
 const ok=await MC.completion(w.db,cp);assert.ok(ok.exact,ok.reasons.join());
 const probe=()=>w.db.batch([...MC.completionFence(ok.completionToken),['SELECT 1 AS landed',[]]].map(([s,p])=>w.db.prepare(s).bind(...p)));
 await probe();                                                                                // nothing moved: lands
 const moves=[
  ['journal',()=>sql(w.file,"INSERT INTO prediction_change_journal(replay_id,stream,generation,family,kind,writer,committed_at) VALUES('z','main',99,'commit','commit','x','t')")],
  ['aux',()=>sql(w.file,'UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1')],
  ['recovery',()=>sql(w.file,'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1')],
  ['epoch',()=>sql(w.file,'UPDATE prediction_migration_control SET new_authority_epoch=new_authority_epoch+1 WHERE id=1')],
 ];
 for(const [name,move] of moves){const fresh=await world();let c=MC.startPass(await MC.readControl(fresh.db));await commit(fresh,{replayId:'f1',entries:[e('film:1')]});c=MC.advance(c,await MC.readJournalPage(fresh.db,{afterSeq:0,limit:50}));sql(fresh.file,"UPDATE prediction_migration_control SET state='closed_old' WHERE id=1");
  const tok=(await MC.completion(fresh.db,c)).completionToken;assert.ok(tok,name);
  // the moves above are applied to the fresh file
  const savedFile=w.file;w.file=fresh.file;moves.find(m=>m[0]===name)[1]();w.file=savedFile;
  await assert.rejects(()=>fresh.db.batch([...MC.completionFence(tok),['SELECT 1 AS landed',[]]].map(([s,p])=>fresh.db.prepare(s).bind(...p))),/prediction_domain_cas|CHECK/i,name+' moved: the batch is refused');}
 // a Film merge between final parity and the flip: identity evidence moves with no prediction generation step
 const m=await world();let c=MC.startPass(await MC.readControl(m.db));await commit(m,{replayId:'m1',entries:[e('film:1')]});c=MC.advance(c,await MC.readJournalPage(m.db,{afterSeq:0,limit:50}));
 sql(m.file,"UPDATE prediction_migration_control SET state='closed_old' WHERE id=1");const tok=(await MC.completion(m.db,c)).completionToken;
 const films=sql(m.file,'SELECT id FROM film LIMIT 2').map(r=>r.id);
 sql(m.file,`INSERT INTO film_redirect(from_id,to_film_id,at) VALUES('film:merged-away','${films[0]}','2026-12-06T00:00:00.000Z')`);
 await assert.rejects(()=>m.db.batch([...MC.completionFence(tok),['SELECT 1 AS landed',[]]].map(([s,p])=>m.db.prepare(s).bind(...p))),/prediction_domain_cas|CHECK/i,'a concurrent Film merge refuses the flip in the same batch');
}
// 7. Bounded two-sided parity: an empty old table against a large ledger tail is consumed `limit` rows at a time; unordered/non-advancing ranges are refused; page size does not change the result.
{
 const ledger=Array.from({length:1000},(_,i)=>({key:'k'+String(i).padStart(4,'0'),digest:'d'}));
 const rangeOf=rows=>async(after,limit)=>rows.filter(r=>r.key>after).slice(0,limit);
 let after='',pages=0,removed=0,maxRead=0;
 for(;;){const r=await MC.boundedParityPage({oldRange:rangeOf([]),ledgerRange:rangeOf(ledger),after,limit:100});pages++;removed+=r.diffs.filter(d=>d.kind==='removed').length;maxRead=Math.max(maxRead,r.readOld+r.readLedger);if(r.done)break;after=r.next;}
 assert.equal(removed,1000);assert.equal(pages,11);assert.ok(maxRead<=200,'one call reads at most 2*limit rows');
 const old=ledger.filter((_,i)=>i%3).map(r=>({...r,digest:r.key.endsWith('7')?'x':'d'}));
 const result=size=>(async()=>{let a='',out=[];for(;;){const r=await MC.boundedParityPage({oldRange:rangeOf(old),ledgerRange:rangeOf(ledger),after:a,limit:size});out.push(...r.diffs);if(r.done)break;a=r.next;}return JSON.stringify(out);})();
 assert.equal(await result(7),await result(500),'page size does not change the diff');
 await assert.rejects(()=>MC.boundedParityPage({oldRange:rangeOf([]),ledgerRange:async()=>[{key:'b',digest:'d'},{key:'a',digest:'d'}],after:'',limit:5}),/range_not_ascending/);
 await assert.rejects(()=>MC.boundedParityPage({oldRange:rangeOf([]),ledgerRange:async(a)=>[{key:a,digest:'d'}],after:'m',limit:1}),/range_not_ascending/);
}
// 8. The task split is explicit, acyclic and ends in retirement.
{
 const ids=new Set(MC.TASK_SPLIT.map(t=>t.id));assert.equal(ids.size,MC.TASK_SPLIT.length);
 for(const t of MC.TASK_SPLIT)for(const d of t.dependsOn)assert.ok(ids.has(d)&&d<t.id,'dependency '+d+' of '+t.id+' exists and precedes it');
 assert.ok(MC.TASK_SPLIT.at(-1).name.startsWith('Retirement'));
}
console.log('prediction-migration-control: ok');
