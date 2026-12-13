// AIR-930 (Controller decision B1): exact-item recovery of the one attempt a killed operator left in flight, and the continuation of the SAME cohort under the rebased manifest.
// Real migration chain over the sqlite3-CLI D1 stand-in (exprDepth=100), SYNTHETIC ids only. No Worker, R2, D1 or Cloudflare access.
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import * as H from '../src/historical-inferred-claim.js';
import * as R from '../scripts/historical-inferred-runner.mjs';
import {abandonOrphanReceipt} from '../src/canonical-receipts.js';
import {sqlite,rows,one,envOf,T,world,freezeOf,ENTRY,authorityOf,memProgress,histRows,ext,sha} from './historical-inferred-claim-support.mjs';

const OLD='d'.repeat(40),NEW='e'.repeat(40),LATER='2026-12-12T11:00:00.000Z',N=4,WIT='fresh';
const origin='historical_inferred_claim';
const recStates=file=>Object.fromEntries(rows(file,"SELECT state,COUNT(*) AS n FROM canonical_write_receipt WHERE origin='"+origin+"' GROUP BY state").map(r=>[r.state,Number(r.n)]));
// the killed attempt: the writer's atomic batch never reaches the store (the process died), so the receipt stays `pending` and the in-flight item is checkpointed
const dyingEnv=(file,dieOn=10)=>{let dead=false;const inner=d1Standin(file,{exprDepth:100});return {DB:{prepare:s=>inner.prepare(s),batch:async list=>{if(dead||list.length>dieOn){dead=true;throw Object.assign(new Error('killed'),{code:'killed'});}return inner.batch(list);},exec:(...a)=>inner.exec?.(...a)}};};
const stage=async({die=true}={})=>{
 const file=world(N),fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)));
 const old=(await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,executable:OLD,actualExecutable:OLD,authority:authorityOf(file)})).manifest;
 const nxt=(await R.rebaseManifest(old,{executable:NEW})).manifest;
 const prog=memProgress();
 const run=(env,extra={})=>R.executeManifest(env,{manifest:old,freeze:fp.freeze,pin:fp.pin,expectedDigest:old.digest,confirmGo:true,requestId:'op',executable:OLD,actualExecutable:OLD,now:()=>T,progress:prog,witnesses:WIT,...extra});
 const first=await run(envOf(file),{limit:2});assert.equal(first.state,'partial');assert.equal(first.done,2);
 let killed=null;
 if(die){killed=await run(dyingEnv(file));assert.equal(killed.state,'stopped');}
 const recover=(env,extra={})=>R.recoverInFlight(env,{oldManifest:old,newManifest:nxt,oldProgress:prog,newProgress:extra.np||(extra.npHolder=memProgress()),freeze:fp.freeze,pin:fp.pin,expectedDigest:nxt.digest,confirmGo:true,witnesses:WIT,now:()=>LATER,...extra});
 return {file,fp,old,nxt,prog,run,recover,killed};
};
const items=S=>S.old.items;
const kOf=item=>Number(item.pins.filmId.split(':')[2]);
const prefixClaims=S=>JSON.stringify([ext(S.file,kOf(items(S)[0])),ext(S.file,kOf(items(S)[1]))]);

// (a) the baseline: the killed attempt leaves a pending receipt and an in-flight item; the ordinary execute refuses it (noReplay) and nothing moves
{
 const S=await stage();
 assert.deepEqual(recStates(S.file),{applied:2,pending:1});assert.equal(S.prog.peek().done,2);assert.equal(S.prog.peek().inFlight,items(S)[2].key);assert.equal(histRows(S.file),2);
 const again=await S.run(envOf(S.file));assert.equal(again.state,'stopped');assert.equal(again.stopped.reason,'receipt_prior_attempt');assert.deepEqual(recStates(S.file),{applied:2,pending:1});
}
// (b) the happy path: ONE receipt abandoned, prefix kept, new progress written last, old progress untouched; the ordinary execute then finishes the SAME cohort under the NEW manifest without re-running the prefix
{
 const S=await stage(),oldBefore=JSON.stringify(S.prog.peek()),claimsBefore=prefixClaims(S);
 const np=memProgress();
 const r=await S.recover(envOf(S.file),{np});
 assert.equal(r.state,'recovered',JSON.stringify(r));assert.equal(r.writes,1);assert.equal(r.done,2);assert.deepEqual(r.receipt,{state:'abandoned',already:false});
 assert.deepEqual(recStates(S.file),{applied:2,abandoned:1});
 const cls=rows(S.file,"SELECT error_class,attempts FROM canonical_write_receipt WHERE state='abandoned'")[0];assert.equal(cls.error_class,'operator_orphan_attempt');assert.equal(Number(cls.attempts),1,'attempts are never reset');
 assert.equal(JSON.stringify(S.prog.peek()),oldBefore,'the old progress is never modified');
 const rec=np.peek();assert.equal(rec.manifestDigest,S.nxt.digest);assert.equal(rec.executable,NEW);assert.equal(rec.done,2);assert.equal(rec.inFlight,null);assert.equal(rec.lineage.from,S.old.digest);assert.equal(rec.witnesses,WIT);
 // an idempotent rerun after a lost reply: nothing is written again
 const again=await S.recover(envOf(S.file),{np});assert.equal(again.state,'recovered');assert.equal(again.writes,0);assert.deepEqual(recStates(S.file),{applied:2,abandoned:1});
 // the old manifest can no longer be mixed with the new progress, nor the new manifest with the old progress
 assert.equal((await S.run(envOf(S.file),{manifest:S.nxt,expectedDigest:S.nxt.digest,executable:NEW,actualExecutable:NEW})).reason,'progress_mismatch');
 // the ordinary execute continues the SAME ordered cohort under the NEW manifest: the prefix is not re-run, the recovered item is reserved under the new event
 const fin=await R.executeManifest(envOf(S.file),{manifest:S.nxt,freeze:S.fp.freeze,pin:S.fp.pin,expectedDigest:S.nxt.digest,confirmGo:true,requestId:'op',executable:NEW,actualExecutable:NEW,now:()=>T,progress:np,witnesses:WIT});
 assert.equal(fin.state,'complete',JSON.stringify(fin));assert.equal(fin.done,N);assert.equal(fin.writtenNow,N-2,'only the two unfinished items are written');
 assert.equal(prefixClaims(S),claimsBefore,'the confirmed prefix is untouched');
 assert.equal(histRows(S.file),N);assert.deepEqual(recStates(S.file),{applied:N,abandoned:1});
 const v=await R.verifyManifest(envOf(S.file),{manifest:S.nxt,expectedDigest:S.nxt.digest});assert.equal(v.state,'verified');assert.equal(v.verified,N);
}
// (c) refusals before any read of the store, and STOPs before any write
{
 const S=await stage(),np=memProgress();
 assert.equal((await S.recover(envOf(S.file),{np,confirmGo:false})).reason,'apply_gate_missing');
 assert.equal((await S.recover(envOf(S.file),{np,expectedDigest:sha('x')})).reason,'manifest_pin_mismatch');
 assert.equal((await S.recover(envOf(S.file),{np,newManifest:S.old,expectedDigest:S.old.digest})).reason,'rebase_not_equal');
 const other=(await R.rebaseManifest(S.old,{executable:'f'.repeat(40)})).manifest;
 assert.equal((await S.recover(envOf(S.file),{np,newManifest:other,expectedDigest:other.digest})).state,'recovered','any executable is a valid rebase of the same cohort');
 // a different progress record already at the new path is never replaced
 const taken=memProgress();await taken.save({v:1,manifestDigest:S.nxt.digest,executable:NEW,rule:S.nxt.rule,witnesses:WIT,done:7,inFlight:null});
 const S2=await stage();assert.equal((await S2.recover(envOf(S2.file),{np:taken})).reason,'new_progress_exists');assert.deepEqual(recStates(S2.file),{applied:2,pending:1});
 // the old progress must be the one approved: another digest/witness mode/no in-flight item
 const S3=await stage();const rec=S3.prog.peek();
 assert.equal((await S3.recover(envOf(S3.file),{oldProgress:{load:async()=>({...rec,manifestDigest:sha('o')})}})).reason,'progress_mismatch');
 assert.equal((await S3.recover(envOf(S3.file),{oldProgress:{load:async()=>({...rec,inFlight:null})}})).reason,'no_inflight_item');
 assert.equal((await S3.recover(envOf(S3.file),{witnesses:'pinned'})).reason,'progress_mismatch');
 assert.equal((await S3.recover(envOf(S3.file),{oldProgress:{load:async()=>{throw new Error('io');}}})).reason,'progress_unreadable');
 // an authority that moved since the approval
 const S4=await stage();sqlite(S4.file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1");
 const a4=await S4.recover(envOf(S4.file));assert.equal(a4.reason,'authority_pin_mismatch',JSON.stringify(a4));
}
// (d) STOP without a write: window still open, a foreign or extra receipt, unexact accounting, a prefix that no longer reads back
{
 const S=await stage();
 const open=await S.recover(envOf(S.file),{now:()=>T});assert.equal(open.state,'stopped');assert.equal(open.reason,'attempt_window_open');assert.deepEqual(recStates(S.file),{applied:2,pending:1});
 const E=await stage();
 sqlite(E.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) SELECT 'x'||request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,'pending',1,next_attempt_at,created_at,updated_at FROM canonical_write_receipt WHERE state='pending'");
 const extra=await E.recover(envOf(E.file));assert.equal(extra.state,'stopped');assert.equal(extra.reason,'receipt_not_exact');assert.equal(extra.writes,0);assert.deepEqual(recStates(E.file),{applied:2,pending:2});
 const F=await stage();
 sqlite(F.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) SELECT 'y'||request_id,operation,origin,target_kind,'film:tmdb:4',content_digest,planned_revision,marker_generation,'pending',1,next_attempt_at,created_at,updated_at FROM canonical_write_receipt WHERE state='pending'");
 const acct=await F.recover(envOf(F.file));assert.equal(acct.state,'stopped');assert.equal(acct.reason,'accounting_mismatch');assert.deepEqual(recStates(F.file),{applied:2,pending:2});
 const G=await stage();sqlite(G.file,"DELETE FROM film_external_id WHERE film_id='"+items(G)[1].pins.filmId+"' AND scheme='letterboxd'");
 const prefix=await G.recover(envOf(G.file));assert.equal(prefix.state,'stopped');assert.equal(prefix.reason,'checkpoint_not_confirmed');assert.deepEqual(recStates(G.file),{applied:2,pending:1});
 // a receipt that is not derived from the OLD manifest event of this item is not this attempt (here: the killed attempt belonged to ANOTHER rebase of the cohort)
 const H2=await stage({die:false});
 const alt=(await R.rebaseManifest(H2.old,{executable:'f'.repeat(40)})).manifest,p2=memProgress();
 await p2.save({v:1,manifestDigest:alt.digest,executable:alt.executable,rule:alt.rule,witnesses:WIT,done:2,inFlight:null});
 const k=await R.executeManifest(dyingEnv(H2.file),{manifest:alt,freeze:H2.fp.freeze,pin:H2.fp.pin,expectedDigest:alt.digest,confirmGo:true,requestId:'op',executable:alt.executable,actualExecutable:alt.executable,now:()=>T,progress:p2,witnesses:WIT});
 assert.equal(k.state,'stopped');assert.deepEqual(recStates(H2.file),{applied:2,pending:1});
 await H2.prog.save({...H2.prog.peek(),inFlight:items(H2)[2].key});
 const h2=await H2.recover(envOf(H2.file));assert.equal(h2.state,'stopped');assert.equal(h2.reason,'receipt_not_exact',JSON.stringify(h2));assert.deepEqual(recStates(H2.file),{applied:2,pending:1});
}
// (e) applied with a lost reply: the attempt DID commit (exact evidence), only the checkpoint save failed -> reconcile the checkpoint, abandon nothing
{
 const S=await stage({die:false}),inner=S.prog;let saves=0;
 const flaky={load:inner.load,save:async r=>{saves++;if(saves===2)throw new Error('disk');return inner.save(r);}};
 // saves of this run: 1 inFlight L3, 2 done 3 (fails) -> the claim is committed, the checkpoint is not
 const r1=await S.run(envOf(S.file),{progress:flaky,limit:1});assert.equal(r1.state,'stopped');assert.equal(histRows(S.file),3);assert.equal(inner.peek().done,2);assert.ok(inner.peek().inFlight);
 const np=memProgress(),r=await S.recover(envOf(S.file),{np});
 assert.equal(r.state,'reconciled',JSON.stringify(r));assert.equal(r.done,3);assert.equal(r.writes,0);assert.deepEqual(recStates(S.file),{applied:3});assert.equal(np.peek().done,3);
}
// (f) a LATE commit of the dead attempt just before the abandon CAS: the CAS is lost, the re-read shows the applied receipt, only the checkpoint is reconciled
{
 const S=await stage(),np=memProgress();
 const base=d1Standin(S.file,{exprDepth:100});let fired=false;
 // the abandon batch is the only batch of the recovery that writes `state='abandoned'`: the late commit of the old attempt (same request id, via the ordinary retry path) lands right before it
 const wrapped={DB:{prepare:sql=>base.prepare(sql),batch:async list=>{
  const text=list.map(b=>b.text||'').join(' ');
  if(!fired&&/state='abandoned'/.test(text)){fired=true;const fp=S.fp,it=items(S)[2];
   const late=await H.applyHistoricalInferredClaim(envOf(S.file),{event:'historical-inferred:'+S.old.digest.slice(0,24)+':'+it.key.slice(0,24),pair:{letterboxd:it.lid,tmdb:it.tmdb},freeze:fp.freeze,pin:fp.pin,now:()=>LATER,expect:it.pins,witnesses:WIT});
   assert.equal(late.state,'written',JSON.stringify(late));}
  return base.batch(list);},exec:(...a)=>base.exec?.(...a)}};
 const r=await S.recover(wrapped,{np});
 assert.equal(fired,true,'the late commit was injected');assert.equal(r.state,'reconciled',JSON.stringify(r));assert.equal(r.done,3);assert.deepEqual(recStates(S.file),{applied:3});assert.equal(histRows(S.file),3);assert.equal(np.peek().done,3);
}
// (g) the recovery itself is interrupted after the abandon: the rerun finds the abandoned receipt (already) and writes the new progress; no duplicate receipt, no foreign receipt touched
{
 const S=await stage(),inner=memProgress();let fail=true;
 const flaky={load:inner.load,save:async r=>{if(fail){fail=false;throw new Error('disk');}return inner.save(r);}};
 await assert.rejects(()=>S.recover(envOf(S.file),{np:flaky}),/disk/);
 assert.deepEqual(recStates(S.file),{applied:2,abandoned:1});assert.equal(inner.peek(),null);
 const again=await S.recover(envOf(S.file),{np:flaky});
 assert.equal(again.state,'recovered');assert.equal(again.writes,0);assert.equal(inner.peek().done,2);assert.deepEqual(recStates(S.file),{applied:2,abandoned:1});
}
// (h) the receipt primitive itself: exact, keyed/foreign/absent refused, the window honoured, never a delete, never a replay
{
 const S=await stage();
 const id=rows(S.file,"SELECT request_id FROM canonical_write_receipt WHERE state='pending'")[0].request_id;
 const expect={operation:'film_external_ids',origin,target:{kind:'film',id:items(S)[2].pins.filmId}};
 assert.deepEqual(await abandonOrphanReceipt(envOf(S.file),{requestId:'nope',expect}),{state:'absent'});
 assert.equal((await abandonOrphanReceipt(envOf(S.file),{requestId:id,expect:{...expect,target:{kind:'film',id:'film:tmdb:99'}},now:()=>LATER})).reason,'receipt_not_exact');
 assert.equal((await abandonOrphanReceipt(envOf(S.file),{requestId:id,expect:{...expect,attempts:9},now:()=>LATER})).reason,'receipt_not_exact');
 assert.equal((await abandonOrphanReceipt(envOf(S.file),{requestId:id,expect,now:()=>T})).state,'waiting');
 await assert.rejects(()=>abandonOrphanReceipt(envOf(S.file),{requestId:id,expect:{operation:'x'}}),/film_person_invalid/);
 assert.equal(sqlite(S.file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").status,0);
 await assert.rejects(()=>abandonOrphanReceipt(envOf(S.file),{requestId:id,expect,now:()=>LATER}),/film_person_held/,'a held writer gate refuses the recovery');
 assert.deepEqual(recStates(S.file),{applied:2,pending:1},'no refused call changed anything');
 const T2=await stage();const id2=rows(T2.file,"SELECT request_id FROM canonical_write_receipt WHERE state='pending'")[0].request_id;
 const e2={operation:'film_external_ids',origin,target:{kind:'film',id:items(T2)[2].pins.filmId}};
 const done=await abandonOrphanReceipt(envOf(T2.file),{requestId:id2,expect:e2,now:()=>LATER});assert.equal(done.state,'abandoned');
 assert.equal((await abandonOrphanReceipt(envOf(T2.file),{requestId:id2,expect:e2,now:()=>LATER})).already,true);
 assert.equal(Number(one(T2.file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE origin='"+origin+"'")),3,'the row is kept');
 // after the abandon the dead attempt can never commit: its batch asserts the receipt is still its own pending row
 const retry=await H.applyHistoricalInferredClaim(envOf(T2.file),{event:'historical-inferred:'+T2.old.digest.slice(0,24)+':'+items(T2)[2].key.slice(0,24),pair:{letterboxd:items(T2)[2].lid,tmdb:items(T2)[2].tmdb},freeze:T2.fp.freeze,pin:T2.fp.pin,now:()=>T,expect:items(T2)[2].pins,witnesses:WIT});
 assert.notEqual(retry.state,'written');assert.equal(histRows(T2.file),2);
}
console.log('historical inferred claim recovery: ok');
