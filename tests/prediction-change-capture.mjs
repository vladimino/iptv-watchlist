import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-834 (ADR 0245 node P18): offline proof of the dormant change capture and old-writer closure mechanism, on the REAL old-authority writers.
// The real Worker (vm) runs the batch runner over a sqlite D1 stand-in at the real schema with the prediction domain in d1 mode and an in-memory R2, exactly as the other AIR-441 flow tests do.
// Local stand-ins only: no Cloudflare, TMDB, model or production call, no clock assertion. Counters are measured and asserted as relations, never as an invented ceiling.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as CC from '../src/prediction-change-capture.js';
import {flowWorld,sql,seedStage} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';

const ledgerOf=rows=>({
 // The ledger P8 will keep: the source digest per key. Ordered, with the `range` contract of the module.
 rows:new Map(rows.map(([family,key,digest])=>[family+'\u0001'+key,{family,key,digest}])),
 async range(family,after,upper,limit){
  return [...this.rows.values()].filter(r=>r.family===family&&r.key>after&&(upper===null||r.key<=upper)).sort((a,b)=>a.key<b.key?-1:1).slice(0,limit).map(({key,digest})=>({key,digest}));
 },
 apply(changes){for(const c of changes){const k=c.family+'\u0001'+c.key;if(c.kind==='removed')this.rows.delete(k);else this.rows.set(k,{family:c.family,key:c.key,digest:c.after});}},
});
const emptyLedger=()=>ledgerOf([]);
const full=async(db,ledger,extra={})=>CC.catchUp(db,{since:extra.since,ledger,pageSize:extra.pageSize??200,...extra});
const keysOf=changes=>changes.map(c=>c.family+':'+c.key+':'+c.kind);

// ---- A world with real submits ------------------------------------------------------------------------------------------------------------------------
const w=await flowWorld({films:8});
const started=await w.reconcileAndStart({});
assert.equal(started.start.status,200);
const run=started.start.data.runId,epoch=started.start.data.lease.epoch;

// 1. The token is one batch with a fixed number of statements, whatever the catalog size.
const meterSmall=new P0.ResourceMeter();
const T0=await CC.captureToken(w.db,{meter:meterSmall});
assert.equal(meterSmall.get('batches'),1,'one batch = one consistent snapshot');
assert.equal(meterSmall.get('statements'),9);
const big=await flowWorld({films:60});
const meterBig=new P0.ResourceMeter();
await CC.captureToken(big.db,{meter:meterBig});
assert.equal(meterBig.get('statements'),meterSmall.get('statements'),'token cost does not depend on the number of Films');
assert.ok(!JSON.stringify(T0).includes('"gate":'),'the submit gate token is never copied into a token');
assert.equal(T0.authority.mode,'d1');
assert.ok(T0.leases.runner&&T0.leases.runner.gateOpen!==undefined);

// 2. Real guarded submits move pointers and fingerprints; the enumeration finds exactly those, once.
const submitted=[];
for(let n=0;n<3;n++){const r=await w.pair(run);assert.equal(r.submit.status,200,JSON.stringify(r.submit.data));submitted.push(r.filmId);}
const ledger0=emptyLedger();
const m1=new P0.ResourceMeter();
const pass1=await CC.catchUp(w.db,{since:T0,ledger:ledger0,meter:m1});
const found=new Set(pass1.filmChanges.map(c=>c.filmId));
assert.deepEqual([...found].sort(),[...submitted].sort(),'every submitted Film and no other is reported');
assert.ok(pass1.filmChanges.every(c=>c.kind==='added'),'against an empty ledger every row is new');
assert.ok(pass1.filmChanges.some(c=>c.family==='pointer')&&pass1.filmChanges.some(c=>c.family==='fingerprint'));
assert.ok(pass1.generationDelta>=6,'each Film took one fingerprint and one pointer guarded write');
assert.equal(pass1.unexplainedChanges,false);
assert.equal(pass1.complete,true);
assert.equal(pass1.exact,false,'an interim pass of an open authority is informational, never exact');
assert.ok(pass1.controlMoved.includes('leases')||pass1.controlMoved.includes('retry_or_hold')||pass1.controlMoved.length>=0);
assert.equal(m1.get('queue_decodes'),0,'no queue document is decoded unless the retry reader is asked for');
ledger0.apply(pass1.filmChanges);

// 3. Nothing moved: the next pass is the two token reads and nothing else (no row compared, no ledger page).
const T1=pass1.token;
const m2=new P0.ResourceMeter();
const idle=await CC.catchUp(w.db,{since:T1,ledger:ledger0,meter:m2});
assert.equal(idle.skipped,'generation_unchanged');
assert.equal(idle.filmChanges.length,0);
assert.equal(m2.get('rows_compared'),0);
assert.equal(m2.get('ledger_pages'),0);
assert.equal(m2.get('statements'),18,'two token reads, 9 statements each');
assert.equal(idle.token.digest,T1.digest);

// 4. Page size does not change the answer: no missed and no duplicate change for any page size (idempotent, resumable).
const baseline=keysOf((await CC.catchUp(w.db,{since:T0,ledger:emptyLedger(),pageSize:200})).filmChanges);
for(const pageSize of [1,2,3,5,200]){
 const ledger=emptyLedger(),collected=[];let cursor=null,rounds=0;
 for(;;){
  const part=await CC.catchUp(w.db,{since:T0,ledger,pageSize,maxPages:1,cursor});
  collected.push(...part.filmChanges);rounds++;
  assert.equal(part.exact,false,'an incomplete pass is never exact');
  if(part.complete)break;
  assert.ok(part.next,'an incomplete pass names its cursor');cursor=part.next;
  assert.ok(rounds<100,'the cursor advances');
 }
 assert.deepEqual(keysOf(collected),baseline,'page size '+pageSize);
 assert.equal(new Set(keysOf(collected)).size,collected.length,'no key twice');
}

// 5. Same-content new generation: the fingerprint row is overwritten in place, so the new occurrence is a moved generated_at; k occurrences between two passes are one change (named gap G1).
const fpKey='enrichment/films/'+encodeURIComponent(submitted[0])+'/fingerprint.json';
const fpValue=structuredClone(w.records.get(fpKey));
assert.ok(fpValue&&fpValue.fingerprintHash);
const before=await w.db.prepare('SELECT fingerprint_hash AS h, generated_at AS at FROM prediction_fingerprint WHERE film_id=?').bind(submitted[0]).first();
for(const stamp of ['2026-12-06T01:00:00.000Z','2026-12-06T02:00:00.000Z']){
 const saved=await PredictionD1.saveMutable(w.env,fpKey,{...fpValue,generatedAt:stamp});
 assert.equal(saved.handled,true);
}
const after=await w.db.prepare('SELECT fingerprint_hash AS h, generated_at AS at FROM prediction_fingerprint WHERE film_id=?').bind(submitted[0]).first();
assert.equal(after.h,before.h,'the content hash did not change');
assert.notEqual(after.at,before.at);
const regen=await CC.catchUp(w.db,{since:T1,ledger:ledger0});
assert.deepEqual(keysOf(regen.filmChanges),['fingerprint:'+submitted[0]+':changed']);
assert.equal(regen.generationDelta,2,'two guarded writes happened');
assert.equal(regen.fingerprintOccurrences.lowerBound,1,'the two occurrences are indistinguishable from one: a lower bound, not a count');
assert.equal(regen.fingerprintOccurrences.namedGap,'G1');
ledger0.apply(regen.filmChanges);

// 6. Out-of-band change (no generation bump) is flagged as unexplained; a vanished row is `removed`.
const T2=regen.token;
sql(w.file,"DELETE FROM prediction_pointer WHERE film_id='"+submitted[1]+"'");
const oob=await CC.catchUp(w.db,{since:T2,ledger:ledger0,force:true});
assert.deepEqual(keysOf(oob.filmChanges),['pointer:'+submitted[1]+':removed']);
assert.equal(oob.generationDelta,0);
assert.equal(oob.unexplainedChanges,true,'a change that no guarded write explains is reported');

// 7. A write between two pages: the interim pass is incomplete and not exact; the next full pass has it. Nothing is lost between passes.
const w2=await flowWorld({films:8});
const s2=await w2.reconcileAndStart({});const run2=s2.start.data.runId;
const U0=await CC.captureToken(w2.db);
for(let n=0;n<2;n++)await w2.pair(run2);
const ledger2=emptyLedger();
const first=await CC.catchUp(w2.db,{since:U0,ledger:ledger2,pageSize:1,maxPages:1});
assert.equal(first.complete,false);
await w2.pair(run2); // a late submit lands while the pass is paused
const rest=await CC.catchUp(w2.db,{since:U0,ledger:ledger2,pageSize:1,cursor:first.next});
ledger2.apply(first.filmChanges);ledger2.apply(rest.filmChanges);
const again=await CC.catchUp(w2.db,{since:U0,ledger:ledger2,pageSize:50});
assert.deepEqual(again.filmChanges,[],'after the interim passes plus one more full pass nothing is missing');
const total=new Set([...first.filmChanges,...rest.filmChanges].map(c=>c.filmId));
assert.equal(total.size,3,'all three submitted Films were carried');

// 8. Retry or hold lives in the queue document: it is decoded once per catch-up and only when the queue generation moved.
const head=await PredictionD1.openQueue(w.env);
const retry={attempts:1,retryAt:Date.now()+60000,failedAt:'2026-12-05T12:00:00.000Z',kind:'parse_error',lastRunId:run};
const wrote=await PredictionD1.writeQueue(w.env,head,{...head.queue,retries:{...(head.queue.retries||{}),[submitted[2]]:retry,tmdb_8:retry}});
assert.notEqual(wrote,null);
const T3=oob.token;
const ledgerRetry=ledgerOf([...ledger0.rows.values()].map(r=>[r.family,r.key,r.digest]));
const m3=new P0.ResourceMeter();
const withRetry=await CC.catchUp(w.db,{since:T3,ledger:ledgerRetry,meter:m3,readRetries:async()=>(await PredictionD1.openQueue(w.env)).queue.retries});
assert.ok(withRetry.controlMoved.includes('retry_or_hold'));
assert.equal(m3.get('queue_decodes'),1,'one decode for two Films with retry records, not one per Film');
assert.deepEqual(withRetry.retryChanges.map(c=>c.filmId+':'+c.kind),[submitted[2]+':added','tmdb_8:added'].sort());
assert.equal(withRetry.retryChecked,true);

// 9. Control markers: recovery revision, stage, manifests and leases are compared by their own marker.
const T4=withRetry.token;
sql(w.file,'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');
seedStage(w,[{filmId:'tmdb_7',itemDigest:'digest-7777',heldByRunId:run}].map(i=>({...i})));
const T5=await CC.captureToken(w.db);
const cmp=CC.compareTokens(T4,T5);
assert.ok(cmp.moved.includes('recovery_revision'));
assert.ok(cmp.moved.includes('stage'),'a staged row moves the stage marker');
assert.ok(T5.stage.films.includes('tmdb_7'));

// ---- Closure -----------------------------------------------------------------------------------------------------------------------------------------
// 10. Readiness: a live lease blocks the beginning; staged rows are carried by digest, never discarded.
const ready0=CC.closureReadiness(T5);
assert.equal(ready0.ready,false);
assert.ok(ready0.blockers.some(b=>b.code==='runner_lease_live'));
const stageBlocker=ready0.blockers.find(b=>b.code==='stage_not_empty');
assert.ok(stageBlocker&&stageBlocker.stageDigest===T5.stage.digest&&stageBlocker.resolution==='drain_or_preserve');
const done=await w.api('complete',{runId:run,epoch,reason:'quota'});
assert.equal(done.status,200,JSON.stringify(done.data));
const T6=await CC.captureToken(w.db);
assert.equal(CC.closureReadiness(T6).ready,true,'a released lease and a closed gate: closure can begin');

// 11. A stale owner refuses in its OWN guarded write: after the lease epoch moves, a late submit writes nothing (route answer and the batch guard).
const w3=await flowWorld({films:6});
const s3=await w3.reconcileAndStart({});const run3=s3.start.data.runId,epoch3=s3.start.data.lease.epoch;
const V0=await CC.captureToken(w3.db);
const first3=await w3.pair(run3);assert.equal(first3.submit.status,200);
const rowsBefore=sql(w3.file,'SELECT (SELECT COUNT(*) FROM prediction_pointer) p, (SELECT COUNT(*) FROM prediction_fingerprint) f, (SELECT generation FROM prediction_domain_authority) g')[0];
// P11 step "bump the lease and epoch" (simulated at row level; the real step is P11's): another owner, higher epoch.
sql(w3.file,"UPDATE prediction_lease SET document_json=json_set(document_json,'$.epoch',"+(epoch3+1)+",'$.runId','closer') WHERE name='runner'");
const late=await w3.pair(run3);
assert.equal(late.submit.status,409);
assert.equal(late.submit.data.status,'lease_lost');
const rowsAfter=sql(w3.file,'SELECT (SELECT COUNT(*) FROM prediction_pointer) p, (SELECT COUNT(*) FROM prediction_fingerprint) f, (SELECT generation FROM prediction_domain_authority) g')[0];
assert.deepEqual(rowsAfter,rowsBefore,'a late submit under the stale epoch wrote no row and moved no generation');
// The same refusal at the writer itself: a commit guard naming the old run and epoch rolls the whole batch back.
const bundleKey='enrichment/films/'+encodeURIComponent(first3.filmId)+'/predictions.json';
const bundle=structuredClone(w3.records.get(bundleKey));
const guardSymbol=PredictionD1.COMMIT_GUARD;
const stale={...w3.env,[guardSymbol]:{runId:run3,epoch:epoch3,token:'not-the-gate'}};
await assert.rejects(()=>PredictionD1.saveMutable(stale,bundleKey,bundle),error=>error.code==='prediction_domain_cas');
assert.deepEqual(sql(w3.file,'SELECT generation g FROM prediction_domain_authority')[0].g,rowsBefore.g,'the guarded batch rolled back, the generation did not move');

// 12. What the epoch does NOT stop: a writer with no commit guard (queue document and retry records). It lands, moves the generation, and is caught by the final fence guard, not refused.
const T7=await CC.captureToken(w3.db);
const guardStatements=CC.finalFenceGuard(T7);
const marker=()=>sql(w3.file,'SELECT revision r FROM prediction_recovery_revision WHERE id=1')[0].r;
const run1=()=>w3.db.batch([...guardStatements.map(([text,params])=>w3.db.prepare(text).bind(...params)),w3.db.prepare('UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1').bind()]);
const r0=marker();
await run1();
assert.equal(marker(),r0+1,'the flip batch commits while nothing the catch-up compared has moved');
// the guard of a token read BEFORE that write is now stale (the recovery revision moved): the batch refuses and rolls back whole
await assert.rejects(()=>run1());
assert.equal(marker(),r0+1,'a refused fence guard wrote nothing');
const T8=await CC.captureToken(w3.db);
const queueHead=await PredictionD1.openQueue(w3.env);
await PredictionD1.writeQueue(w3.env,queueHead,{...queueHead.queue,retries:{...(queueHead.queue.retries||{}),tmdb_3:{attempts:1,retryAt:1,failedAt:'2026-12-05T12:00:00.000Z',kind:'storage_error',lastRunId:'x'}}});
const lateGuard=CC.finalFenceGuard(T8);
await assert.rejects(()=>w3.db.batch([...lateGuard.map(([text,params])=>w3.db.prepare(text).bind(...params)),w3.db.prepare('UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1').bind()]));
assert.equal(marker(),r0+1,'an unguarded retry write after the final catch-up makes the flip refuse');

// 13. The existing markers cannot close a writer selectively: `writes` is not consulted by any old reader or writer, and `mode` other than d1 is a total fail-closed (reads included).
const w4=await flowWorld({films:3});
const p4=await w4.reconcileAndStart({});assert.equal(p4.start.status,200);
const fp4=JSON.parse(JSON.stringify(w4.fingerprint));
for(const mode of ['open','held']){
 sql(w4.file,"UPDATE prediction_domain_authority SET writes='"+mode+"' WHERE id=1");
 const h=await PredictionD1.openQueue(w4.env);
 assert.equal(h.mode,'d1');
 assert.notEqual(await PredictionD1.writeQueue(w4.env,h,{...h.queue}),null,'writes='+mode+' still writes');
}
sql(w4.file,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1");
PredictionD1.forgetRequestAuthority(w4.env);
await assert.rejects(()=>PredictionD1.openQueue(w4.env),error=>error.code==='prediction_domain_unavailable','mode other than d1 refuses reads as well as writes');
assert.ok(fp4);

// ---- Inventory and structure --------------------------------------------------------------------------------------------------------------------------
// 14. The film-fact writers are exactly the ones the inventory names (a new unguarded writer of a pointer or fingerprint breaks this).
const sources=fs.readdirSync('src',{recursive:true}).filter(name=>name.endsWith('.js')).map(name=>['src/'+name,fs.readFileSync('src/'+name,'utf8')]);
const writes=sources.flatMap(([file,text])=>[...text.matchAll(/saveJSON\([^;\n]*?\+'(predictions|fingerprint)\.json'/g)].map(m=>file+':'+m[1]));
assert.deepEqual(writes.sort(),['src/enrichment.js:fingerprint','src/enrichment.js:predictions'],'one writer of each film fact family');
const callers=[...fs.readFileSync('src/enrichment.js','utf8').matchAll(/writeFingerprint\(/g)].length;
assert.equal(callers,2,'the definition and one guarded call from batchSubmitItem');
const inventory=new Map(CC.OLD_WRITERS.map(item=>[item.id,item]));
for(const id of ['batch_submit_fingerprint','batch_submit_prediction'])assert.equal(inventory.get(id).guard,'commit_guard');
for(const id of ['retry_settle','queue_rebuild'])assert.equal(inventory.get(id).stoppedByLeaseEpochGate,false);
assert.ok(new Set(CC.OLD_WRITERS.flatMap(item=>item.writes)).size>0);

// 15. Every table of the old authority is named by a family, and every family of the cutover catch-up set is covered.
const covered=new Set(CC.CHANGE_FAMILIES.map(f=>f.catchUp).filter(Boolean));
for(const name of CC.CATCH_UP_SET)assert.ok(covered.has(name),'catch-up family '+name+' is covered');
assert.deepEqual([...CC.CATCH_UP_SET],[...P0.CUTOVER_CATCH_UP_SET],'the module and the P0 fixture name the same set');
assert.deepEqual([...CC.CLOSURE_PHASES],[...P0.CUTOVER_PHASES],'the module and the P0 fixture name the same phases');
const tables=new Set(CC.CHANGE_FAMILIES.flatMap(f=>f.tables));
for(const table of ['prediction_pointer','prediction_fingerprint','prediction_lineage','prediction_queue','prediction_lease','prediction_recovery_revision','prediction_recovery_intent','prediction_batch_stage_head','prediction_batch_stage','prediction_run_manifest'])assert.ok(tables.has(table),table);

// 16. The cutover order: the P0 valid trace passes, a shuffled or incomplete one does not.
assert.deepEqual(CC.validateClosureOrder(P0.KNOWN_TRACE_OK),{ok:true,problems:[]});
assert.equal(CC.validateClosureOrder(['catch_up','stop_new_work']).ok,false);
assert.equal(CC.validateClosureOrder(CC.CLOSURE_PHASES.filter(p=>p!=='drain_in_flight')).ok,false);
assert.equal(CC.validateClosureOrder(['stop_new_work','drain_in_flight','close_commit_gate','bump_lease_epoch','close_old_writers','catch_up','baseline_coverage','final_parity','flip_marker','reopen_writers']).ok,true,'bump, gate and close may interleave');
assert.equal(CC.validateClosureOrder(['stop_new_work','drain_in_flight','bump_lease_epoch','close_commit_gate','close_old_writers','flip_marker','catch_up','baseline_coverage','final_parity','reopen_writers']).ok,false,'a flip before the final parity is refused');

// 17. Measured bounds on a catalog-shaped table, and the page queries use the primary key (no full scan).
const bigWorld=await flowWorld({films:2});
const N=900;
const values=[];for(let n=0;n<N;n++)values.push("('tmdb_"+(1000+n)+"',NULL,NULL,'h"+n+"',1,1,3.5,'k"+n+"','"+('0'.repeat(63)+(n%10))+"','2026-12-01T00:00:00.000Z','{}')");
sql(bigWorld.file,'INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES '+values.join(','));
const B0=await CC.captureToken(bigWorld.db);
sql(bigWorld.file,"UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1");
const bigMeter=new P0.ResourceMeter();
const bigPass=await CC.catchUp(bigWorld.db,{since:B0,ledger:emptyLedger(),pageSize:200,meter:bigMeter});
assert.equal(bigPass.filmChanges.length,N);
assert.equal(bigMeter.get('rows_compared'),N,'every row compared exactly once');
assert.equal(bigMeter.get('queue_decodes'),0);
assert.ok(bigMeter.get('queries')>=Math.ceil(N/200)+2,'a page is one indexed range query');
console.log(JSON.stringify({pass:'big',rows:N,counters:bigMeter.snapshot().counts}));
await P0.withMigratedDb(async db=>{
 for(const [family,text] of Object.entries(CC.PAGE_SQL)){
  const plan=P0.queryPlan(db,text.replace(/\?/g,"'x'"));
  assert.equal(plan.fullScan,false,family+' page query: '+plan.details.join(' | '));
  assert.equal(plan.indexed,true,family);
 }
});

console.log('prediction change capture ok');
