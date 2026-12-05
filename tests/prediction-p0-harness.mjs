// AIR-810 (P0 of ADR 0245): tests OF the offline Predictions fixtures and regression harness in tests/prediction-p0/.
// They prove the harness itself: the fixtures are deterministic, the matrix covers every row of ADR 0245 section 15 and no case is orphaned, the oracles agree with every hand-stated
// verdict, an undelivered target behavior can never report `pass`, and a wrong implementation is caught. They test no runtime code. The existing contract of main is pinned separately
// in tests/prediction-p0-existing-facts.mjs. No Worker, D1, R2, TMDB or production access: pure and local.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import * as P0 from './prediction-p0/index.mjs';

const {MATRIX,STATUS,buildCases,runCases,oracleAdapter}=P0;
const adrFile=fs.readdirSync('docs/adr').find(name=>name.startsWith('0245-'));
const adr=fs.readFileSync('docs/adr/'+adrFile,'utf8');
const section=(from,to)=>adr.slice(adr.indexOf(from),adr.indexOf(to));
const tableRows=text=>text.split('\n').filter(line=>line.startsWith('|')).slice(2).map(line=>line.split('|').slice(1,-1).map(cell=>cell.trim()));

// 1. Determinism: the same digest in this process, in a second process, and no clock or randomness in any harness source.
{
 const digest=P0.fixtureDigest();
 assert.equal(P0.fixtureDigest(),digest,'two builds in one process agree');
 const other=execFileSync(process.execPath,['-e',"import('./tests/prediction-p0/index.mjs').then(m=>process.stdout.write(m.fixtureDigest()))"],{encoding:'utf8'});
 assert.equal(other,digest,'a second process builds byte-identical fixtures');
 for(const file of fs.readdirSync('tests/prediction-p0').filter(name=>name.endsWith('.mjs'))){
  const text=fs.readFileSync(path.join('tests/prediction-p0',file),'utf8');
  assert.doesNotMatch(text.replace(/\/\/.*$/gm,''),/Date\.now\(|Math\.random\(|new Date\(\)|performance\.now\(|process\.env/,file+' reads no clock, randomness or environment');
 }
}

// 2. The matrix is exactly the section 15 table of ADR 0245, in order, and every case and every named test is real.
{
 const rows=tableRows(section('### 15. Acceptance matrix','### 16.'));
 assert.equal(rows.length,MATRIX.length,'one matrix entry per ADR row');
 rows.forEach((cells,at)=>{
  assert.equal(MATRIX[at].n,at+1);
  assert.ok(cells[0].startsWith(MATRIX[at].starts),'row '+(at+1)+' starts with "'+MATRIX[at].starts+'" but the ADR says "'+cells[0].slice(0,60)+'"');
 });
 const nodes=new Set(tableRows(section('### 16. Atomic delivery graph','**Cutover protocol.**')).map(cells=>cells[0]));
 const ids=buildCases().map(c=>c.id),used=new Set();
 assert.equal(new Set(ids).size,ids.length,'case ids are unique');
 for(const entry of MATRIX){
  assert.ok(['target','amended','existing'].includes(entry.delivery),'delivery of row '+entry.n);
  assert.ok(entry.cases.length>0,'row '+entry.n+' has cases');
  for(const node of entry.nodes)assert.ok(nodes.has(node),'row '+entry.n+' names the unknown node '+node);
  for(const ref of entry.cases){
   const hit=ref.endsWith('*')?ids.filter(id=>id.startsWith(ref.slice(0,-1))):ids.filter(id=>id===ref);
   assert.ok(hit.length>0,'row '+entry.n+' names the unknown case '+ref);
   hit.forEach(id=>used.add(id));
  }
  for(const file of entry.existing)assert.ok(fs.existsSync('tests/'+file),'row '+entry.n+' names the missing test '+file);
  if(entry.delivery==='amended'||entry.delivery==='existing')assert.ok(entry.existingFact.length>20,'row '+entry.n+' records what main does today');
 }
 assert.deepEqual(ids.filter(id=>!used.has(id)),[],'no orphan case: every case belongs to a section 15 row');
 // Every case names delivery nodes that exist in the graph.
 for(const c of buildCases())for(const node of c.nodes)assert.ok(nodes.has(node),c.id+' names the unknown node '+node);
}

// 3. The oracle adapter passes every case it can run and fails none: the fixtures, the hand-stated verdicts and the oracles agree. It cannot run the declarative cases.
{
 const report=await runCases(oracleAdapter);
 assert.equal(report.summary.fail,0,JSON.stringify(report.results.filter(r=>r.status===STATUS.FAIL)));
 assert.ok(report.summary.pass>=100,'the oracle adapter runs at least 100 cases: '+report.summary.pass);
 const missing=new Set(report.results.filter(r=>r.status===STATUS.NOT_DELIVERED).flatMap(r=>r.missing));
 assert.deepEqual([...missing].sort(),['historicalEvidence','queryPlans','retirementHits','runScenario'],'only the capabilities no oracle can supply are missing');
 for(const r of report.results.filter(item=>item.status===STATUS.NOT_DELIVERED))assert.ok(r.group==='held'||r.group==='late'||r.group==='concurrency'||r.group==='cutover'||r.group==='meta',r.id);
}

// 4. An undelivered target behavior can never report pass: with no capability every case is not_delivered, and a throwing capability is a failure.
{
 const none=await runCases({});
 assert.equal(none.summary.pass,0);assert.equal(none.summary.fail,0);assert.equal(none.summary.not_delivered,none.summary.total);
 assert.ok(none.results.every(r=>Array.isArray(r.missing)&&r.missing.length>0&&r.nodes.length>0));
 const boom=await runCases({reconcile(){throw new Error('boom');}},{only:c=>c.id==='comparator:sole_candidate'});
 assert.equal(boom.summary.fail,1);assert.match(boom.results[0].problems[0],/threw: boom/);
}

// 5. A wrong implementation is caught, and by the right case. Each mutant is the oracle with one rule broken.
{
 const failures=async(adapter,id)=>(await runCases({...oracleAdapter,...adapter},{only:c=>c.group===id.split(':')[0]})).results.filter(r=>r.status===STATUS.FAIL).map(r=>r.id);
 const mutants=[
  ['reconcile that takes the first candidate in input order',{reconcile:cs=>{const base=P0.reconcile(cs);const first=cs.find(c=>c.integrity==='ok')||cs[0];return {...base,chosen:first.id,outcome:'chosen',pointerState:'present',pointer:{predictionVersion:first.versionId,fingerprintGeneration:first.generationId}};}},'comparator:','comparator:permutation_invariance'],
  ['reconcile that lets a stale candidate win on quality',{reconcile:cs=>P0.reconcile(cs.map(c=>({...c,compatible:true})))},'comparator:','comparator:compatible_over_stale'],
  ['reconcile that picks a winner for incomparable classes',{reconcile:cs=>P0.reconcile(cs.map(c=>({...c,klass:{...c.klass,predictionPromptVersion:1,tasteProfileHash:'profile-a'}})))},'comparator:','comparator:incomparable_classes_disagree'],
  ['reconcile that counts raw text length as evidence',{reconcile:cs=>{const base=P0.reconcile(cs);const longest=[...cs].sort((a,b)=>b.text.length-a.text.length)[0];return cs.some(c=>c.text.length>1000)?{...base,chosen:longest.id,pointer:{predictionVersion:longest.versionId,fingerprintGeneration:longest.generationId},tieRule:'declared'}:base;}},'comparator:','comparator:non_evidence_never_decides'],
  ['compose that keeps the hot lane only (the document-era behavior)',{compose:(rows,size,ctx)=>{const hot=rows.filter(r=>P0.categoryOf(r)==='hot'&&!P0.exhausted(r,ctx)&&P0.needsWork(r,ctx)!==null);return P0.compose(hot.length?hot:rows,size,ctx);}},'selection:','selection:compose:blocked_hot_backoff_cold_ready'],
  ['compose that stops after a scan ceiling of 300 rows',{compose:(rows,size,ctx)=>P0.compose(rows.slice(0,300),size,ctx)},'selection:','selection:rejected_prefix'],
  ['compose that lets recovery rows into the ordinary fill',{compose:(rows,size,ctx)=>{const out=P0.compose(rows.map(r=>r.recovery?{...r,recovery:{...r.recovery,expired:true}}:r),size,ctx);return out;}},'selection:','selection:compose:recovery_denial_of_fresh_version'],
  ['compose that widens the recovery share on a failed read',{compose:(rows,size,ctx)=>P0.compose(rows,size,{...ctx,traversal:null})},'selection:','selection:compose:only_recovery_unknown'],
  ['ledger that deduplicates generation occurrences by content',{ledgerCase:t=>{const out=P0.runLedgerCase(t);return {...out,events:out.contentRows};}},'ledger:','ledger:regeneration_after_invalidation_identical_content'],
  ['classify that reports a Film with an invalidated fingerprint as clean',{classify:(r,ctx)=>{const out=oracleAdapter.classify(r,ctx);return r.fingerprint&&r.fingerprint.invalidated?{...out,possibly:false,work:null}:out;}},'selection:','selection:eligibility:invalidated_fingerprint_refresh'],
  ['watchedState that reads a complete empty read as false',{watchedState:read=>read&&read.kind==='empty'?'false':P0.watchedState(read)},'selection:','selection:watched:complete_empty_read'],
  ['evaluateEdit that treats a localized title as material',{evaluateEdit:({before,edit})=>{const out=oracleAdapter.evaluateEdit({before,edit});return edit.fields&&edit.fields.localizedTitle?{...out,createsWork:true,basisChanged:true}:out;}},'input:','input:edit:localized_title'],
  ['baselineDecision that lets the baseline hide a proven change',{baselineDecision:input=>input.verdict==='stale'?{status:'observed_unproven_interval',selected:false,baseline:{written:true}}:oracleAdapter.baselineDecision(input)}, 'input:','input:baseline:known_incompatibility'],
  ['baselineDecision that overwrites a generated_with basis',{baselineDecision:input=>input.version.role==='generated_with'?{status:'observed_unproven_interval',selected:false,baseline:{written:true,role:'observed_baseline'}}:oracleAdapter.baselineDecision(input)},'input:','input:baseline:generated_with_untouched'],
  ['cutover trace that flips the marker before the exact final parity',{cutoverTrace:()=>['stop_new_work','drain_in_flight','bump_lease_epoch','close_commit_gate','close_old_writers','catch_up','baseline_coverage','flip_marker','final_parity','reopen_writers']},'cutover:','cutover:order'],
 ];
 for(const [name,adapter,group,expectedFailure] of mutants){
  const failed=await failures(adapter,group);
  assert.ok(failed.includes(expectedFailure),'mutant "'+name+'" must fail '+expectedFailure+'; failed: '+failed.join(', '));
 }
}

// 6. The hand-stated facts of the fixtures: ADR numbers, inventories, vectors, stages.
{
 assert.deepEqual([1,2,3,4,5,10,15,100].map(P0.recoverySlots),[0,1,1,1,2,4,6,40],'R = N >= 2 ? max(1, floor(0.4 N)) : 0');
 assert.deepEqual([1,2,3,4,5,8].map(P0.migrationShare),[1,1,2,2,3,4],'ceil(0.5 S)');
 for(const s of P0.identityScenarios){
  const inv=P0.inventoryOf(s);
  assert.equal(inv.predictionVersions.length,s.expected.predictionVersions,s.id+' prediction versions');
  assert.equal(inv.fingerprintGenerations.length,s.expected.fingerprintGenerations,s.id+' generation occurrences');
  if(s.expected.contentRows!==undefined)assert.equal(inv.contentRows,s.expected.contentRows,s.id+' content rows');
  const parity=P0.parityOf(s,P0.recordsOf(s).records);
  assert.equal(parity.accounted,true,s.id+' every version and occurrence is accounted exactly once');
  assert.equal(parity.generationEvents,s.expected.fingerprintGenerations);
 }
 const multi=P0.identityScenarios.find(s=>s.id==='multiple_generation_occurrences');
 assert.equal(P0.inventoryOf(multi).fingerprintGenerations.length,3);assert.equal(P0.inventoryOf(multi).contentRows,2,'occurrences and content rows are counted separately');
 assert.equal(P0.OUTBREAK.filmId,'film:tmdb:6950');
 assert.deepEqual(P0.OUTBREAK.spellings,['tmdb_6950','21io']);
 assert.equal(P0.resolveKey('tmdb_6950').filmId,P0.resolveKey('21io').filmId,'inverse alias: reads by either key resolve to one film.id');
 const vectors=Object.fromEntries(P0.comparatorScenarios.flatMap(s=>s.candidates.map(c=>[s.id+'/'+c.id,P0.vectorOf(c.fingerprint)])));
 for(const s of P0.comparatorScenarios)for(const [id,want] of Object.entries(s.expected.vectors||{}))for(const [k,v] of Object.entries(want))assert.equal(vectors[s.id+'/'+id][k],v,s.id+' '+id+' '+k);
 assert.equal(P0.KEY_EXECUTION.length,13,'13 key dimensions, as the ADR example states');
 const stage=P0.stageFixture();assert.equal(stage.items.length,7);assert.equal(stage.bytes,38020);assert.equal(stage.bytes,P0.AIR748_STAGE.bytes);
 const edge=P0.stageBoundaries();
 assert.deepEqual([edge.atCap.items.length,edge.atCap.bytes],[10,57344]);assert.ok(edge.overItems.items.length>P0.STAGE_CAP.items);assert.ok(edge.overBytes.bytes>P0.STAGE_CAP.bytes);
 assert.throws(()=>P0.stageFixture({rows:7,bytes:100}),/below/);
 assert.throws(()=>P0.classifyField('mystery'),/unclassified/,'a new field must be classified before it reaches the model input');
}

// 7. The production-shaped catalog: representative scale and shape, reproducible, no production sample.
{
 const rows=P0.productionCatalog(),again=P0.productionCatalog();
 assert.equal(rows.length,P0.CENSUS_SHAPE.films);assert.deepEqual(rows,again);
 assert.equal(new Set(rows.map(r=>r.filmId)).size,rows.length,'unique film ids');
 const share=pred=>rows.filter(pred).length/rows.length;
 assert.ok(Math.abs(share(r=>!r.pointer)-P0.CENSUS_SHAPE.pendingShare)<.03,'about the census share of Films without a current prediction');
 assert.ok(rows.filter(r=>r.membership==='watchlist').length>=300,'Watchlist members at census scale');
 for(const kind of ['documentary','concert'])assert.ok(rows.some(r=>r.policyExclusion===kind),kind);
 assert.ok(rows.some(r=>r.lidOnly)&&rows.some(r=>r.modelInput==='unavailable')&&rows.some(r=>r.retry)&&rows.some(r=>r.recovery)&&rows.some(r=>r.hot&&r.hot.rank===0)&&rows.some(r=>r.migration));
 assert.ok(rows.some(r=>r.retry&&r.retry.attempts>=P0.RETRY_BUDGET),'exhausted rows exist');
 assert.ok(rows.some(r=>r.watched==='false'),'proven-false rows exist');
 assert.ok(rows.every(r=>!('lane' in r)&&!('queue' in r)&&!('pending' in r)),'no stored lane, queue or pending list is a selection input');
 assert.equal(JSON.stringify(P0.productionCatalog({films:50,seed:1})),JSON.stringify(P0.productionCatalog({films:50,seed:1})));
 assert.notEqual(JSON.stringify(P0.productionCatalog({films:50,seed:1})),JSON.stringify(P0.productionCatalog({films:50,seed:2})),'the seed is the only input');
 // The naive oracle's cost is a measurement, not a ceiling: the meter reports it.
 const meter=new P0.ResourceMeter(),manifest=P0.compose(rows,100,P0.CTX,meter);
 assert.equal(meter.get('rows_evaluated'),rows.length);assert.equal(manifest.ids.length,100);assert.equal(manifest.outcome,'filled');
 const waiting=P0.waitingByCategory(rows);
 assert.ok(P0.CATEGORY_ORDER.every(c=>waiting[c].waiting>0&&waiting[c].oldestAgeMs>0),'waiting work and its derived age are reported per category');
}

// 8. Properties of the comparator oracle: order invariance, transitivity of dominance, maxima are the non-dominated set, no first winner.
{
 const random=P0.rng(810);
 for(let round=0;round<60;round++){
  const set=P0.randomCandidates(random,2+random.int(6)),base=P0.reconcile(set);
  assert.deepEqual(P0.reconcile(random.shuffle(set)),base,'order invariance, round '+round);
  const proven=set.filter(c=>c.integrity==='ok'),compat=proven.filter(c=>c.compatible),working=compat.length?compat:proven;
  const vectors=new Map(working.map(c=>[c.id,P0.vectorOf(c.fingerprint)]));
  for(const a of working)for(const b of working)for(const c of working)if(P0.dominates(a,b,vectors)&&P0.dominates(b,c,vectors))assert.ok(P0.dominates(a,c,vectors),'dominance is transitive');
  for(const a of working)for(const b of working)assert.ok(!(P0.dominates(a,b,vectors)&&P0.dominates(b,a,vectors)),'dominance is antisymmetric');
  const nonDominated=working.filter(c=>!working.some(o=>o!==c&&P0.dominates(o,c,vectors))).map(c=>c.id).sort();
  assert.deepEqual(base.maxima,nonDominated,'M is the set of non-dominated candidates');
 }
 for(const s of P0.comparatorScenarios.filter(item=>item.permutationInvariant)){
  const base=JSON.stringify(P0.reconcile(s.candidates));
  for(const order of P0.permutations(s.candidates))assert.equal(JSON.stringify(P0.reconcile(order)),base,s.id);
 }
}

// 9. Selection oracle rules from the ADR text.
{
 const {row,CTX,compose,ready,needsWork,possiblyNeedsWork,recoveryDenied}=P0;
 // Q1: readiness before ordering.
 const rows=[row('hot_backoff',{cat:'hot',retry:{attempts:1,retryAt:P0.T0+1}}),row('cold',{cat:'watched'})];
 assert.deepEqual(compose(rows,3,CTX).ids,['cold']);
 // A dry run is the exact preview and writes nothing: the oracle is pure.
 const snapshot=JSON.stringify(rows);compose(rows,3,CTX);assert.equal(JSON.stringify(rows),snapshot,'compose does not change its input');
 // No Film appears twice and no ready Film is lost across a long run of calls that take Films out.
 const catalog=P0.productionCatalog({films:600,seed:3}),seen=new Set();let left=catalog;
 for(let round=0;round<400&&left.length;round++){
  const out=compose(left,25,CTX);if(!out.ids.length)break;
  for(const id of out.ids){assert.ok(!seen.has(id),'duplicate '+id);seen.add(id);}
  left=left.filter(r=>!out.ids.includes(r.filmId));
 }
 const stillReady=left.filter(r=>ready(r,CTX)&&(needsWork(r,CTX)!==null||recoveryDenied(r)));
 assert.equal(stillReady.length,0,'every ready Film was taken exactly once: nothing lost, nothing duplicated');
 // A false negative is impossible: whatever needs work satisfies the necessary condition.
 for(const r of P0.productionCatalog({films:4000,seed:9}))if(needsWork(r,CTX)!==null)assert.ok(possiblyNeedsWork(r,CTX),r.filmId);
 // The age of ready work is derived from existing facts and nothing is stored for it.
 const late=row('late',{needAroseAt:P0.T0-5*P0.HOUR,inputAvailableAt:P0.T0-9*P0.HOUR,retry:{attempts:1,retryAt:P0.T0-2*P0.HOUR}});
 assert.equal(P0.readySince(late),P0.T0-2*P0.HOUR,'ready_since is the latest of need, input availability and the end of the last backoff');
}

// 10. Resource meter, setup and teardown, query plans.
{
 const m=new P0.ResourceMeter();
 m.count('statements').count('statements',2).high('working_set',5).high('working_set',3);
 assert.equal(m.get('statements'),3);assert.equal(m.peak('working_set'),5);assert.equal(m.get('missing'),0);
 const before=m.snapshot();m.count('statements',4).count('r2_reads');
 assert.deepEqual(P0.ResourceMeter.delta(before,m.snapshot()),{r2_reads:1,statements:4});
 assert.deepEqual(Object.keys(m.snapshot().counts),['r2_reads','statements'],'snapshots are in key order');
 assert.deepEqual(['SELECT 1','  select * from t','PRAGMA x','INSERT INTO t VALUES (1)','UPDATE t SET a=1','DELETE FROM t','WITH x AS (SELECT 1) SELECT * FROM x'].map(P0.statementKind),['read','read','read','write','write','write','read']);
 let kept;
 await P0.withMigratedDb(async db=>{
  const {file}=db;kept=file;assert.ok(fs.existsSync(file),'the database exists inside the callback');
  const pk=P0.queryPlan(db,"SELECT * FROM prediction_pointer WHERE film_id='film:tmdb:1'");
  assert.equal(pk.fullScan,false,pk.details.join(';'));assert.equal(pk.indexed,true,'a read by film.id uses an index');
  const scan=P0.queryPlan(db,"SELECT * FROM prediction_pointer WHERE film_id||''='x'");
  assert.equal(scan.fullScan,true,'a query defeating the key is reported as a full scan: '+scan.details.join(';'));
 });
 assert.equal(fs.existsSync(kept),false,'teardown removed the database');
}

// 11. The cutover protocol order checker.
{
 const ok=P0.validateCutoverOrder([...P0.CUTOVER_PHASES]);assert.deepEqual(ok,{ok:true,problems:[]});
 assert.equal(P0.validateCutoverOrder(['stop_new_work','drain_in_flight','close_old_writers','close_commit_gate','bump_lease_epoch','catch_up','baseline_coverage','final_parity','flip_marker','reopen_writers']).ok,true,'bump, gate and old-writer closure may interleave');
 assert.equal(P0.validateCutoverOrder(['stop_new_work','bump_lease_epoch','drain_in_flight','close_commit_gate','close_old_writers','catch_up','baseline_coverage','final_parity','flip_marker','reopen_writers']).ok,false,'in-flight work drains before the epoch is bumped');
 assert.equal(P0.validateCutoverOrder(P0.CUTOVER_PHASES.filter(p=>p!=='baseline_coverage')).ok,false,'a missing phase is flagged');
 assert.equal(P0.validateCutoverOrder([...P0.CUTOVER_PHASES,'mystery']).ok,false);
 assert.deepEqual(P0.CUTOVER_CATCH_UP_SET,['versions','retry_or_hold','recovery_intents','recovery_revision','stage','manifests','leases','epoch']);
}

// 12. The report of the matrix by delivery state, for the evidence document.
{
 const report=await runCases(oracleAdapter),byRow=MATRIX.map(entry=>({n:entry.n,delivery:entry.delivery,cases:entry.cases.length}));
 assert.equal(byRow.length,37);
 assert.ok(report.summary.total>=130);
}
console.log('prediction-p0 harness ok');
