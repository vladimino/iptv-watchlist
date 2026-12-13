// AIR-930 (Controller decision B1): exact-item recovery of the one attempt a killed operator left in flight, and the continuation of the SAME cohort under the rebased manifest.
// Real migration chain over the sqlite3-CLI D1 stand-in (exprDepth=100), SYNTHETIC ids only. No Worker, R2, D1 or Cloudflare access.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import * as H from '../src/historical-inferred-claim.js';
import * as R from '../scripts/historical-inferred-runner.mjs';
import {abandonOrphanReceipt} from '../src/canonical-receipts.js';
import {root,sqlite,rows,one,envOf,T,world,freezeOf,ENTRY,authorityOf,memProgress,histRows,ext,sha} from './historical-inferred-claim-support.mjs';

const OLD='d'.repeat(40),NEW='e'.repeat(40),LATER='2026-12-12T11:00:00.000Z',N=4,WIT='fresh';
const origin='historical_inferred_claim';
const recStates=file=>Object.fromEntries(rows(file,"SELECT state,COUNT(*) AS n FROM canonical_write_receipt WHERE origin='"+origin+"' GROUP BY state").map(r=>[r.state,Number(r.n)]));
// the killed attempt: after `allow` batches of the writer's atomic size the process dies; from then on NO batch reaches the store, so the receipt stays `pending` and the in-flight item is checkpointed
const dyingEnv=(file,{allow=0,dieOn=10}={})=>{let dead=false,big=0;const inner=d1Standin(file,{exprDepth:100});return {DB:{prepare:s=>inner.prepare(s),batch:async list=>{if(!dead&&list.length>dieOn&&big++>=allow)dead=true;if(dead)throw Object.assign(new Error('killed'),{code:'killed'});return inner.batch(list);},exec:(...a)=>inner.exec?.(...a)}};};
const stage=async({die=true}={})=>{
 const file=world(N),fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)));
 const old=(await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,executable:OLD,actualExecutable:OLD,authority:authorityOf(file)})).manifest;
 const nxt=(await R.rebaseManifest(old,{executable:NEW})).manifest;
 const prog=memProgress();
 const run=(env,extra={})=>R.executeManifest(env,{manifest:old,freeze:fp.freeze,pin:fp.pin,expectedDigest:old.digest,confirmGo:true,requestId:'op',executable:OLD,actualExecutable:OLD,now:()=>T,progress:prog,witnesses:WIT,...extra});
 const first=await run(envOf(file),{limit:2});assert.equal(first.state,'partial');assert.equal(first.done,2);
 let killed=null;
 if(die){killed=await run(dyingEnv(file));assert.equal(killed.state,'stopped');}
 // `approved` undefined: the read-only PROOF runs first and its exact receipt identity is what the owner envelope pins (the helper plays the envelope)
 const recover=async(env,extra={})=>{
  const base={oldManifest:old,newManifest:nxt,oldProgress:prog,newProgress:extra.np||memProgress(),freeze:fp.freeze,pin:fp.pin,expectedDigest:nxt.digest,executable:NEW,actualExecutable:NEW,witnesses:WIT,now:()=>LATER,...extra};
  if(base.confirmGo===false||base.approvedReceipt!==undefined)return R.recoverInFlight(env,{confirmGo:true,...base});
  const probe=await R.recoverInFlight(env,{...base,confirmGo:false,approvedReceipt:null});
  if(probe.state!=='proved')return probe;
  return R.recoverInFlight(env,{...base,confirmGo:true,approvedReceipt:{requestId:probe.receipt.requestId,markerGeneration:probe.receipt.markerGeneration}});
 };
 return {file,fp,old,nxt,prog,run,recover,killed};
};
const items=S=>S.old.items;
const kOf=item=>Number(item.pins.filmId.split(':')[2]);
const prefixClaims=S=>JSON.stringify([ext(S.file,kOf(items(S)[0])),ext(S.file,kOf(items(S)[1]))]);
const exec=(S,manifest,progress,extra={})=>R.executeManifest(extra.env||envOf(S.file),{manifest,freeze:S.fp.freeze,pin:S.fp.pin,expectedDigest:manifest.digest,confirmGo:true,requestId:'op',executable:manifest.executable,actualExecutable:manifest.executable,now:()=>T,progress,witnesses:WIT,...extra});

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
 const probe=await S.recover(envOf(S.file),{np,confirmGo:false});
 assert.equal(probe.state,'proved',JSON.stringify(probe));assert.equal(probe.branch,'orphan');assert.equal(probe.writes,0);assert.equal(probe.receipt.state,'pending');assert.deepEqual(recStates(S.file),{applied:2,pending:1});assert.equal(np.peek(),null,'the proof writes nothing');
 const r=await S.recover(envOf(S.file),{np});
 assert.equal(r.state,'recovered',JSON.stringify(r));assert.equal(r.writes,1);assert.equal(r.done,2);assert.equal(r.receipt.state,'abandoned');assert.equal(r.receipt.already,false);assert.equal(r.receipt.requestId,probe.receipt.requestId);
 assert.deepEqual(recStates(S.file),{applied:2,abandoned:1});
 const cls=rows(S.file,"SELECT error_class,attempts FROM canonical_write_receipt WHERE state='abandoned'")[0];assert.equal(cls.error_class,'operator_orphan_attempt');assert.equal(Number(cls.attempts),1,'attempts are never reset');
 assert.equal(JSON.stringify(S.prog.peek()),oldBefore,'the old progress is never modified');
 const rec=np.peek();assert.equal(rec.manifestDigest,S.nxt.digest);assert.equal(rec.executable,NEW);assert.equal(rec.done,2);assert.equal(rec.inFlight,null);assert.equal(rec.lineage.from,S.old.digest);assert.deepEqual(rec.lineage.settled,[probe.receipt.requestId]);assert.equal(rec.witnesses,WIT);
 // an idempotent rerun after a lost reply: nothing is written again
 const again=await S.recover(envOf(S.file),{np});assert.equal(again.state,'recovered');assert.equal(again.writes,0);assert.deepEqual(recStates(S.file),{applied:2,abandoned:1});
 // the old manifest can no longer be mixed with the new progress, nor the new manifest with the old progress
 assert.equal((await S.run(envOf(S.file),{manifest:S.nxt,expectedDigest:S.nxt.digest,executable:NEW,actualExecutable:NEW})).reason,'progress_mismatch');
 // the ordinary execute continues the SAME ordered cohort under the NEW manifest: the prefix is not re-run, the recovered item is reserved under the new event, and the proven lineage survives every checkpoint
 const fin=await exec(S,S.nxt,np);
 assert.equal(fin.state,'complete',JSON.stringify(fin));assert.equal(fin.done,N);assert.equal(fin.writtenNow,N-2,'only the two unfinished items are written');
 assert.deepEqual(np.peek().lineage.settled,[probe.receipt.requestId],'lineage is preserved by the checkpoint writer');
 assert.equal(prefixClaims(S),claimsBefore,'the confirmed prefix is untouched');
 assert.equal(histRows(S.file),N);assert.deepEqual(recStates(S.file),{applied:N,abandoned:1});
 const v=await R.verifyManifest(envOf(S.file),{manifest:S.nxt,expectedDigest:S.nxt.digest});assert.equal(v.state,'verified');assert.equal(v.verified,N);
}
// (c) admission and pins: every refusal happens before any store write, and the approved executable and receipt identity are exact
{
 const S=await stage(),np=memProgress();
 const wrote=()=>assert.deepEqual(recStates(S.file),{applied:2,pending:1})||assert.equal(np.peek(),null);
 assert.equal((await S.recover(envOf(S.file),{np,expectedDigest:sha('x')})).reason,'manifest_pin_mismatch');
 assert.equal((await S.recover(envOf(S.file),{np,newManifest:S.old,expectedDigest:S.old.digest})).reason,'rebase_not_equal');
 assert.equal((await S.recover(envOf(S.file),{np,actualExecutable:'f'.repeat(40)})).reason,'executable_mismatch','a different binary than the approved one never recovers');
 assert.equal((await S.recover(envOf(S.file),{np,executable:'f'.repeat(40)})).reason,'executable_mismatch');
 assert.equal((await S.recover(envOf(S.file),{np,confirmGo:true,approvedReceipt:null})).reason,'approved_receipt_required');
 const probe=await S.recover(envOf(S.file),{np,confirmGo:false});
 assert.equal((await S.recover(envOf(S.file),{np,approvedReceipt:{requestId:sha('other'),markerGeneration:probe.receipt.markerGeneration}})).reason,'receipt_pin_mismatch');
 assert.equal((await S.recover(envOf(S.file),{np,approvedReceipt:{requestId:probe.receipt.requestId,markerGeneration:probe.receipt.markerGeneration+1}})).reason,'receipt_pin_mismatch');
 wrote();
 // a rebase to another executable is valid only when the binary actually running IS that executable
 const other=(await R.rebaseManifest(S.old,{executable:'f'.repeat(40)})).manifest;
 const ok=await S.recover(envOf(S.file),{np,newManifest:other,expectedDigest:other.digest,executable:other.executable,actualExecutable:other.executable});assert.equal(ok.state,'recovered');
 // the real CLI refuses a wrong running executable before it opens any binding (git HEAD of this checkout is not the approved executable)
 const dir=path.join(root,'cli-'+Math.random().toString(16).slice(2));fs.mkdirSync(dir);
 fs.writeFileSync(path.join(dir,'old.json'),JSON.stringify(S.old));fs.writeFileSync(path.join(dir,'new.json'),JSON.stringify(S.nxt));
 const cli=spawnSync(process.execPath,['scripts/historical-inferred-runner.mjs','--mode','recover','--binding','production','--manifest',path.join(dir,'old.json'),'--manifest-new',path.join(dir,'new.json'),'--expected-manifest-digest',S.nxt.digest,'--executable',NEW,'--witnesses',WIT],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(cli.status,2,cli.stderr);assert.equal(JSON.parse(cli.stdout).reason,'executable_mismatch');
 // the old progress must be the one approved
 const S3=await stage();const rec=S3.prog.peek();
 assert.equal((await S3.recover(envOf(S3.file),{oldProgress:{load:async()=>({...rec,manifestDigest:sha('o')})}})).reason,'progress_mismatch');
 assert.equal((await S3.recover(envOf(S3.file),{oldProgress:{load:async()=>({...rec,inFlight:null})}})).reason,'no_inflight_item');
 assert.equal((await S3.recover(envOf(S3.file),{witnesses:'pinned'})).reason,'progress_mismatch');
 assert.equal((await S3.recover(envOf(S3.file),{oldProgress:{load:async()=>{throw new Error('io');}}})).reason,'progress_unreadable');
 assert.equal((await S3.recover(envOf(S3.file),{oldProgress:{load:async()=>({...rec,lineage:{settled:'x'}})}})).reason,'progress_corrupt');
 // an authority that moved since the approval
 const S4=await stage();sqlite(S4.file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1");
 const a4=await S4.recover(envOf(S4.file));assert.equal(a4.reason,'authority_pin_mismatch',JSON.stringify(a4));
}
// (d) STOP without a write: window still open, a foreign or extra receipt, unexact accounting, a prefix that no longer reads back, a receipt of another attempt
{
 const S=await stage();
 const open=await S.recover(envOf(S.file),{now:()=>T});assert.equal(open.state,'stopped');assert.equal(open.reason,'attempt_window_open');assert.deepEqual(recStates(S.file),{applied:2,pending:1});
 const E=await stage();
 sqlite(E.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) SELECT 'x'||request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,'pending',1,next_attempt_at,created_at,updated_at FROM canonical_write_receipt WHERE state='pending'");
 const extra=await E.recover(envOf(E.file));assert.equal(extra.state,'stopped');assert.equal(extra.reason,'receipt_not_exact');assert.equal(extra.writes,0);assert.deepEqual(recStates(E.file),{applied:2,pending:2});
 const F=await stage();
 sqlite(F.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) SELECT 'y'||request_id,operation,origin,target_kind,'film:tmdb:4',content_digest,planned_revision,marker_generation,'pending',1,next_attempt_at,created_at,updated_at FROM canonical_write_receipt WHERE state='pending'");
 const acct=await F.recover(envOf(F.file));assert.equal(acct.state,'stopped');assert.equal(acct.reason,'accounting_mismatch');assert.deepEqual(recStates(F.file),{applied:2,pending:2});
 // an UNRELATED abandoned row is never ignored: it is not in the proven lineage
 sqlite(F.file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='unrelated',settled_at=updated_at WHERE request_id LIKE 'y%'");
 assert.equal((await F.recover(envOf(F.file))).reason,'accounting_mismatch');
 const G=await stage();sqlite(G.file,"DELETE FROM film_external_id WHERE film_id='"+items(G)[1].pins.filmId+"' AND scheme='letterboxd'");
 const prefix=await G.recover(envOf(G.file));assert.equal(prefix.state,'stopped');assert.equal(prefix.reason,'checkpoint_not_confirmed');assert.deepEqual(recStates(G.file),{applied:2,pending:1});
 // a receipt that is not derived from the OLD manifest event of this item is not this attempt (here: the killed attempt belonged to ANOTHER rebase of the cohort)
 const H2=await stage({die:false});
 const alt=(await R.rebaseManifest(H2.old,{executable:'f'.repeat(40)})).manifest,p2=memProgress();
 await p2.save({v:1,manifestDigest:alt.digest,executable:alt.executable,rule:alt.rule,witnesses:WIT,done:2,inFlight:null});
 const k=await exec(H2,alt,p2,{env:dyingEnv(H2.file)});
 assert.equal(k.state,'stopped');assert.deepEqual(recStates(H2.file),{applied:2,pending:1});
 await H2.prog.save({...H2.prog.peek(),inFlight:items(H2)[2].key});
 const h2=await H2.recover(envOf(H2.file));assert.equal(h2.state,'stopped');assert.equal(h2.reason,'receipt_not_exact',JSON.stringify(h2));assert.deepEqual(recStates(H2.file),{applied:2,pending:1});
 // a FOREIGN applied receipt: the exact effect exists, but another manifest's attempt owns it; the checkpoint is never reconciled from it
 const K=await stage({die:false});
 const alt2=(await R.rebaseManifest(K.old,{executable:'f'.repeat(40)})).manifest,p3=memProgress();
 await p3.save({v:1,manifestDigest:alt2.digest,executable:alt2.executable,rule:alt2.rule,witnesses:WIT,done:2,inFlight:null});
 const kk=await exec(K,alt2,p3,{limit:1});assert.equal(kk.state,'partial');assert.deepEqual(recStates(K.file),{applied:3});
 await K.prog.save({...K.prog.peek(),inFlight:items(K)[2].key});
 const np=memProgress(),fo=await K.recover(envOf(K.file),{np});assert.equal(fo.state,'stopped');assert.equal(fo.reason,'receipt_not_exact');assert.equal(np.peek(),null);
}
// (e) applied with a lost reply: the attempt DID commit (exact evidence), only the checkpoint save failed -> reconcile the checkpoint, abandon nothing
{
 const S=await stage({die:false}),inner=S.prog;let saves=0;
 const flaky={load:inner.load,save:async r=>{saves++;if(saves===2)throw new Error('disk');return inner.save(r);}};
 // saves of this run: 1 inFlight L3, 2 done 3 (fails) -> the claim is committed, the checkpoint is not
 const r1=await S.run(envOf(S.file),{progress:flaky,limit:1});assert.equal(r1.state,'stopped');assert.equal(histRows(S.file),3);assert.equal(inner.peek().done,2);assert.ok(inner.peek().inFlight);
 const np=memProgress(),r=await S.recover(envOf(S.file),{np});
 assert.equal(r.state,'reconciled',JSON.stringify(r));assert.equal(r.done,3);assert.equal(r.writes,0);assert.deepEqual(recStates(S.file),{applied:3});assert.equal(np.peek().done,3);assert.deepEqual(np.peek().lineage.settled,[]);
 // a checkpoint of the OTHER branch already at the new path (done = the in-flight index, no effect assumed) contradicts the observed effect: refused before anything is written
 const wrong=memProgress();await wrong.save({v:1,manifestDigest:S.nxt.digest,executable:NEW,rule:S.nxt.rule,witnesses:WIT,done:2,inFlight:null,lineage:{from:S.old.digest,doneAtRecovery:2,settled:[]}});
 assert.equal((await S.recover(envOf(S.file),{np:wrong})).reason,'new_progress_contradicts');assert.equal(wrong.peek().done,2);
}
// (e2) the converse: NO effect, but the new path already holds the applied-branch checkpoint (done = in-flight index + 1): the unprocessed item would be skipped by the ordinary execute, so it is refused before the abandon
{
 const S=await stage(),wrong=memProgress();
 await wrong.save({v:1,manifestDigest:S.nxt.digest,executable:NEW,rule:S.nxt.rule,witnesses:WIT,done:3,inFlight:null,lineage:{from:S.old.digest,doneAtRecovery:2,settled:[]}});
 assert.equal((await S.recover(envOf(S.file),{np:wrong})).reason,'new_progress_contradicts');assert.deepEqual(recStates(S.file),{applied:2,pending:1});assert.equal(wrong.peek().done,3);
 const other=memProgress();await other.save({v:1,manifestDigest:S.nxt.digest,executable:NEW,rule:S.nxt.rule,witnesses:WIT,done:2,inFlight:null});
 assert.equal((await S.recover(envOf(S.file),{np:other})).reason,'new_progress_contradicts','a record without the proven lineage is not the exact record');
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
 assert.equal(fired,true,'the late commit was injected');assert.equal(r.state,'reconciled',JSON.stringify(r));assert.equal(r.done,3);assert.deepEqual(recStates(S.file),{applied:3});assert.equal(histRows(S.file),3);assert.equal(np.peek().done,3);assert.deepEqual(np.peek().lineage.settled,[]);
}
// (g) the recovery itself is interrupted after the abandon: the rerun finds the abandoned receipt (already) and writes the new progress; no duplicate receipt, no foreign receipt touched
{
 const S=await stage(),inner=memProgress();let fail=true;
 const flaky={load:inner.load,save:async r=>{if(fail){fail=false;throw new Error('disk');}return inner.save(r);}};
 await assert.rejects(()=>S.recover(envOf(S.file),{np:flaky}),/disk/);
 assert.deepEqual(recStates(S.file),{applied:2,abandoned:1});assert.equal(inner.peek(),null);
 const again=await S.recover(envOf(S.file),{np:flaky});
 assert.equal(again.state,'recovered');assert.equal(again.writes,0);assert.equal(inner.peek().done,2);assert.equal(inner.peek().lineage.settled.length,1);assert.deepEqual(recStates(S.file),{applied:2,abandoned:1});
}
// (h) REPEATABLE: recover, resume, die again reserving the SAME item, recover (same executable, a strictly newer attempt identity), resume, die on a LATER item, recover again, finish the original cohort
{
 const S=await stage(),np1=memProgress();
 assert.equal((await S.recover(envOf(S.file),{np:np1})).state,'recovered');
 // the resumed operator dies again on the same item (index 2): a NEW orphan under the new manifest's event
 const d1=await exec(S,S.nxt,np1,{env:dyingEnv(S.file)});assert.equal(d1.state,'stopped');assert.equal(np1.peek().inFlight,items(S)[2].key);assert.deepEqual(recStates(S.file),{applied:2,abandoned:1,pending:1});
 assert.equal((await exec(S,S.nxt,np1)).stopped.reason,'receipt_prior_attempt');
 // the SAME executable cannot be rebased without a new attempt identity, and the identity must be strictly newer
 assert.equal((await R.rebaseManifest(S.nxt,{executable:NEW})).refused,'executable_unchanged');
 assert.equal((await R.rebaseManifest(S.nxt,{executable:NEW,attempt:0})).refused,'attempt_invalid');
 const m2=(await R.rebaseManifest(S.nxt,{executable:NEW,attempt:1})).manifest;assert.notEqual(m2.digest,S.nxt.digest);assert.equal(m2.rebasedFrom,S.nxt.digest);assert.equal((await R.rebaseManifest(m2,{executable:NEW,attempt:1})).refused,'attempt_not_newer');
 const np2=memProgress();
 const rec2=await S.recover(envOf(S.file),{np:np2,oldManifest:S.nxt,oldProgress:np1,newManifest:m2,expectedDigest:m2.digest});
 assert.equal(rec2.state,'recovered',JSON.stringify(rec2));assert.deepEqual(recStates(S.file),{applied:2,abandoned:2});assert.equal(np2.peek().lineage.settled.length,2,'both proven orphans are in the lineage');assert.equal(np2.peek().done,2);
 // the resumed operator writes ONE item and dies on the NEXT one (a later item)
 const d2=await exec(S,m2,np2,{env:dyingEnv(S.file,{allow:1})});assert.equal(d2.state,'stopped');assert.equal(np2.peek().done,3);assert.equal(np2.peek().inFlight,items(S)[3].key);assert.equal(np2.peek().lineage.settled.length,2,'the lineage survives the checkpoint');assert.deepEqual(recStates(S.file),{applied:3,abandoned:2,pending:1});
 const m3=(await R.rebaseManifest(m2,{executable:NEW,attempt:2})).manifest,np3=memProgress();
 const rec3=await S.recover(envOf(S.file),{np:np3,oldManifest:m2,oldProgress:np2,newManifest:m3,expectedDigest:m3.digest});
 assert.equal(rec3.state,'recovered',JSON.stringify(rec3));assert.equal(np3.peek().done,3);assert.equal(np3.peek().lineage.settled.length,3);
 const fin=await exec(S,m3,np3);assert.equal(fin.state,'complete',JSON.stringify(fin));assert.equal(fin.done,N);
 // no duplicate applied effect; every receipt of the origin is accounted for: N applied + 3 proven orphans abandoned
 assert.equal(histRows(S.file),N);assert.deepEqual(recStates(S.file),{applied:N,abandoned:3});assert.equal(np3.peek().lineage.settled.length,3);
 const v=await R.verifyManifest(envOf(S.file),{manifest:m3,expectedDigest:m3.digest});assert.equal(v.state,'verified');assert.equal(v.verified,N);
}
// (i) the receipt primitive itself: exact, keyed/foreign/absent refused, the window honoured, never a delete, never a replay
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
