// AIR-810: the reusable regression harness of the D1-native Predictions program (P1 to P18 of ADR 0245).
//
// How a later slice uses it
//   import {buildCases,runCases} from './prediction-p0/harness.mjs';
//   const report=await runCases({reconcile:realReconcile,compose:realPlanner});   // an ADAPTER: only the capabilities the slice delivers
//   assert.equal(report.summary.fail,0);
// A case whose capability the adapter does not provide is `not_delivered`. It is counted and printed, never passed, so an undelivered target behavior can not look implemented.
// `oracleAdapter` implements every capability with the TEST ORACLES of this directory. It exists to prove that the harness and the fixtures are consistent with each other and with the
// accepted text; a pass of the oracle adapter says nothing about runtime code.
import fs from 'node:fs';
import path from 'node:path';
import {contentHash,permutations,rng,T0} from './det.mjs';
import {comparatorScenarios,reconcile as oracleReconcile,randomCandidates} from './comparator.mjs';
import {candidatesOf,fingerprintIdentityCases,identityScenarios,parityOf,recordsOf,resolveKey,runLedgerCase} from './identity.mjs';
import {CTX,compose as oracleCompose,compositionScenarios,eligibilityCases,eligible,hotOrderRows,needsWork,newHotAfterRun,outageRows,possiblyNeedsWork,productionCatalog,categoryOf,ready,recoveryDenied,recoverySlots,rejectedPrefixCatalog,row,u1Scenario,watchedCases,watchedState } from './selection.mjs';
import {applyEdit,baselineCases,baselineDecision,basisDigestOf,canonicalFilm,evaluateEdit,inputEditCases,modelInputOf} from './input.mjs';
import {KNOWN_TRACE_OK,stageBoundaries,stageFixture,concurrencyScenarios,cutoverScenarios,heldScenarios,lateSubmitScenarios,validateCutoverOrder} from './held.mjs';

export const STATUS=Object.freeze({PASS:'pass',FAIL:'fail',NOT_DELIVERED:'not_delivered'});

// ---- Comparison helpers -----------------------------------------------------------------------------------------------------------------------------------
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// Every key of `expected` must be present and equal in `actual` (arrays and scalars exactly; objects recursively).
export function subsetProblems(expected,actual,at=''){
 if(expected===null||typeof expected!=='object')return same(expected,actual)?[]:[at+': expected '+JSON.stringify(expected)+', got '+JSON.stringify(actual)];
 if(Array.isArray(expected))return same(expected,actual)?[]:[at+': expected '+JSON.stringify(expected)+', got '+JSON.stringify(actual)];
 if(actual===null||typeof actual!=='object')return [at+': expected an object, got '+JSON.stringify(actual)];
 return Object.keys(expected).flatMap(key=>subsetProblems(expected[key],actual[key],at?at+'.'+key:key));
}

// The verdict of a comparator scenario. `reasons`, `lineage`, `maxima`, `tieRule`, `boundGeneration` and the derived flags are checked against the adapter's answer.
export function comparatorProblems(scenario,actual){
 const e=scenario.expected,problems=[];
 for(const key of ['outcome','pointerState','tieRule','refresh'])if(e[key]!==undefined&&actual[key]!==e[key])problems.push(key+': expected '+e[key]+', got '+actual[key]);
 if(e.chosen!==undefined&&actual.chosen!==e.chosen)problems.push('chosen: expected '+e.chosen+', got '+actual.chosen);
 if(e.maxima&&!same([...actual.maxima].sort(),[...e.maxima].sort()))problems.push('maxima: expected '+e.maxima+', got '+actual.maxima);
 const reasons=new Map(actual.records.map(r=>[r.id,r.reason]));
 for(const [id,reason] of Object.entries(e.reasons||{}))if(reasons.get(id)!==reason)problems.push('reason of '+id+': expected '+reason+', got '+reasons.get(id));
 if(e.lineage){const hits=actual.records.filter(r=>r.reason===e.lineage.reason).length;if(hits!==e.lineage.count)problems.push('lineage '+e.lineage.reason+': expected '+e.lineage.count+', got '+hits);}
 if(e.chosenIsLowestHash){
  const all=scenario.candidates.filter(c=>actual.records.find(r=>r.id===c.id)&&['chosen','reconciled_equivalent'].includes(reasons.get(c.id)));
  const lowest=[...all].sort((a,b)=>a.versionId<b.versionId?-1:a.versionId>b.versionId?1:a.holderKey<b.holderKey?-1:1)[0];
  if(!lowest||actual.chosen!==lowest.id)problems.push('operational tie must choose the lowest canonical hash ('+(lowest&&lowest.id)+'), got '+actual.chosen);
 }
 if(e.regenerate&&actual.outcome!=='unresolvable')problems.push('an unresolvable Film is an ordinary missing-work candidate: outcome must be unresolvable');
 if(e.noRegeneration&&actual.outcome!=='chosen')problems.push('no regeneration: a representative must be chosen');
 if(e.boundGeneration!==undefined&&!(actual.pointer&&actual.pointer.fingerprintGeneration===e.boundGeneration))problems.push('the pointer must bind generation '+e.boundGeneration+', got '+(actual.pointer&&actual.pointer.fingerprintGeneration));
 if(actual.chosen){const chosen=scenario.candidates.find(c=>c.id===actual.chosen);if(!chosen||!actual.pointer||actual.pointer.predictionVersion!==chosen.versionId||actual.pointer.fingerprintGeneration!==chosen.generationId)problems.push('provenance binding: the pointer must name the chosen version and the generation it was bound to');}
 return problems;
}

// Invariants every manifest must keep whatever the planner (P5): unique, every Film ready, work-needing or a recovery candidate, protected recovery within R.
export function manifestProblems(rows,size,ctx,actual){
 const byId=new Map(rows.map(r=>[r.filmId,r])),problems=[];
 if(new Set(actual.ids).size!==actual.ids.length)problems.push('a Film appears twice');
 if(actual.ids.length>size)problems.push('more Films than slots');
 for(const id of actual.ids){
  const r=byId.get(id);
  if(!r){problems.push('unknown Film '+id);continue;}
  if(!ready(r,ctx))problems.push(id+' is not ready (ineligible, backed off, exhausted, staged or without model input)');
  else if(needsWork(r,ctx)===null&&!recoveryDenied(r))problems.push(id+' needs no work');
 }
 // Recovery may exceed its protected share only through R2, which needs a proven exhaustion: the ordinary fill did not reach the slots left after the protected share.
 const protectedSlots=recoverySlots(size);
 if(actual.recovery&&actual.recovery.length>protectedSlots){
  if(['resource_limited','unknown'].includes(actual.outcome))problems.push('a non-exhausted traversal must not widen the recovery share');
  else if((actual.ordinary||[]).length>=size-protectedSlots)problems.push('recovery beyond its share although ordinary work filled the remaining slots');
 }
 return problems;
}

// ---- The oracle adapter ------------------------------------------------------------------------------------------------------------------------------------
export const oracleAdapter=Object.freeze({
 name:'oracle',
 resolveKey:key=>resolveKey(key),
 reconcile:candidates=>oracleReconcile(candidates),
 reconcileFilm:scenario=>recordsOf(scenario),
 ledgerCase:testCase=>runLedgerCase(testCase),
 compose:(rows,size,ctx)=>oracleCompose(rows,size,ctx),
 classify:(r,ctx)=>({eligible:eligible(r,ctx),ready:ready(r,ctx),category:categoryOf(r),work:needsWork(r,ctx),possibly:possiblyNeedsWork(r,ctx)}),
 watchedState:read=>watchedState(read),
 evaluateEdit:({before,edit})=>evaluateEdit(before,applyEdit(before,edit)),
 baselineDecision:input=>baselineDecision(input),
 materialInput:film=>({basis:basisDigestOf(film),input:modelInputOf(film)}),
 cutoverTrace:()=>[...KNOWN_TRACE_OK],
});

// ---- Cases ---------------------------------------------------------------------------------------------------------------------------------------------------
// A case: {id, group, nodes (the delivery nodes of ADR 0245 decision 16 that make it real), requires (adapter capabilities), run(adapter) -> problems[], source}
const C=(id,group,nodes,requires,run,source='hand-stated')=>({id,group,nodes,requires:[].concat(requires),run,source});

export function buildCases(){
 const cases=[];
 // Identity and holders (P2, P4)
 for(const s of identityScenarios)cases.push(C('identity:'+s.id,'identity',['P2','P4'],['resolveKey','reconcileFilm'],adapter=>{
  const problems=[];
  for(const [key,filmId] of Object.entries(s.expected.resolves)){
   const got=adapter.resolveKey(key);
   if((got.filmId??null)!==filmId)problems.push('resolve '+key+': expected '+filmId+', got '+got.filmId);
   const fence=(s.expected.fences||{})[key];
   if(fence!==undefined&&got.fence!==fence)problems.push('fence of '+key+': expected '+fence+', got '+got.fence);
  }
  const out=adapter.reconcileFilm(s),parity=parityOf(s,out.records);
  if(!parity.accounted)problems.push('parity: missing '+parity.missing+' duplicate '+parity.duplicate+' extra '+parity.extra);
  if(s.expected.reconcile){
   if(out.result.outcome!==s.expected.reconcile.outcome)problems.push('outcome: expected '+s.expected.reconcile.outcome+', got '+out.result.outcome);
   if(s.expected.reconcile.tieRule!==undefined&&out.result.tieRule!==s.expected.reconcile.tieRule)problems.push('tieRule: expected '+s.expected.reconcile.tieRule+', got '+out.result.tieRule);
  }else if(out.result.chosen||out.result.outcome!=='unproven')problems.push('a fenced Film must adopt and generate nothing');
  return problems;
 }));
 // Comparator (P4)
 for(const s of comparatorScenarios)cases.push(C('comparator:'+s.id,'comparator',['P4'],'reconcile',adapter=>{
  const problems=comparatorProblems(s,adapter.reconcile(s.candidates));
  if(s.permutationInvariant){
   const base=JSON.stringify(adapter.reconcile(s.candidates));
   for(const order of permutations(s.candidates))if(JSON.stringify(adapter.reconcile(order))!==base){problems.push('result depends on the input order');break;}
  }
  return problems;
 }));
 cases.push(C('comparator:permutation_invariance','comparator',['P4'],'reconcile',adapter=>{
  const problems=[],random=rng(2026);
  for(let round=0;round<40;round++){
   const set=randomCandidates(random,2+random.int(6)),base=JSON.stringify(adapter.reconcile(set));
   for(let k=0;k<4;k++)if(JSON.stringify(adapter.reconcile(random.shuffle(set)))!==base){problems.push('round '+round+': the result changed with the input order');break;}
  }
  return problems;
 }));
 // Fingerprint generation ledger (P2, P6)
 for(const t of fingerprintIdentityCases)cases.push(C('ledger:'+t.id,'ledger',['P2','P6'],'ledgerCase',adapter=>subsetProblems(t.expected,adapter.ledgerCase(t))));
 // Selection (P5)
 for(const s of [...compositionScenarios,u1Scenario])cases.push(C('selection:compose:'+s.id,'selection',['P5'],'compose',adapter=>{
  const ctx={...CTX,...(s.ctx||{})},actual=adapter.compose(s.rows,s.size,ctx);
  const problems=[...subsetProblems({ids:s.expected.ids,outcome:s.expected.outcome,...(s.expected.unfilled!==undefined?{unfilled:s.expected.unfilled}:{}),...(s.expected.recovery?{recovery:s.expected.recovery}:{})},actual),...manifestProblems(s.rows,s.size,ctx,actual)];
  if(s.expected.migrationTaken!==undefined){const m=actual.ids.filter(id=>s.rows.find(r=>r.filmId===id).migration&&!recoveryDenied(s.rows.find(r=>r.filmId===id))).length;if(m!==s.expected.migrationTaken)problems.push('migration slots: expected '+s.expected.migrationTaken+', got '+m);}
  return problems;
 }));
 cases.push(C('selection:hot_order','selection',['P5'],'compose',adapter=>{
  const rows=hotOrderRows(),expected=['r0_near','r0_far','r1_earliest','r1_late','r1_migration','r1_refresh','r1_not_yet'];
  return subsetProblems({ids:expected},adapter.compose(rows,rows.length,CTX));
 }));
 cases.push(C('selection:rejected_prefix','selection',['P5'],'compose',adapter=>{
  const rows=rejectedPrefixCatalog({rejected:600,ready:20}),actual=adapter.compose(rows,100,CTX);
  const expected=Array.from({length:20},(_,n)=>'film:tmdb:w'+String(n+1).padStart(4,'0'));
  return [...subsetProblems({ids:expected,outcome:'exhausted',unfilled:80},actual),...manifestProblems(rows,100,CTX,actual)];
 }));
 cases.push(C('selection:new_hot_after_run','selection',['P5'],'compose',adapter=>{
  const w=newHotAfterRun(),first=adapter.compose(w.first,3,CTX),second=adapter.compose(w.second,3,CTX);
  return [...subsetProblems({ids:['c1','c2','c3'],outcome:'filled'},first),...subsetProblems({ids:['urgent','c1','c2']},second)];
 }));
 cases.push(C('selection:no_artificial_stop','selection',['P5'],'compose',adapter=>{
  const rows=Array.from({length:5000},(_,n)=>row('film:tmdb:z'+String(n).padStart(5,'0'),{cat:'not_watched',discoveredAt:T0-(n+1)*60000})),actual=adapter.compose(rows,100,CTX);
  return subsetProblems({ids:rows.slice(0,100).map(r=>r.filmId),outcome:'filled',unfilled:0},actual);
 }));
 cases.push(C('selection:production_catalog','selection',['P5'],'compose',adapter=>{
  const rows=productionCatalog(),want=oracleCompose(rows,100,CTX),actual=adapter.compose(rows,100,CTX);
  return [...subsetProblems({ids:want.ids,outcome:want.outcome},actual),...manifestProblems(rows,100,CTX,actual)];
 },'oracle'));
 cases.push(C('selection:outage','selection',['P5'],'compose',adapter=>{
  const rows=outageRows(6);return subsetProblems({ids:rows.map(r=>r.filmId),outcome:'filled',unfilled:0},adapter.compose(rows,6,CTX));
 }));
 for(const t of eligibilityCases)cases.push(C('selection:eligibility:'+t.id,'selection',['P5'],'classify',adapter=>{
  const ctx={...CTX,...(t.ctx||{})},got=adapter.classify(row('film:tmdb:e1',t.spec),ctx),want={};
  for(const key of ['eligible','ready','work','possibly'])if(t.expected[key]!==undefined)want[key]=t.expected[key];
  if(t.expected.category)want.category=t.expected.category;
  return subsetProblems(want,got);
 }));
 for(const t of watchedCases)cases.push(C('selection:watched:'+t.id,'selection',['P5'],'watchedState',adapter=>subsetProblems({state:t.expected},{state:adapter.watchedState(t.read)})));
 cases.push(C('selection:predicate_no_false_negative','selection',['P5'],'classify',adapter=>{
  const problems=[];
  for(const r of productionCatalog({films:3000,seed:1100})){
   const got=adapter.classify(r,CTX);
   if(got.work!==null&&!got.possibly){problems.push(r.filmId+': needs work but the readiness predicate would exclude it (false negative)');if(problems.length>5)break;}
  }
  return problems;
 }));
 // Canonical input and B1 (P3, P10)
 for(const t of inputEditCases)cases.push(C('input:edit:'+t.id,'input',['P3'],'evaluateEdit',adapter=>subsetProblems(t.expected,adapter.evaluateEdit({before:canonicalFilm('film:tmdb:6950'),edit:t.edit}))));
 for(const t of baselineCases)cases.push(C('input:baseline:'+t.id,'input',['P10'],'baselineDecision',adapter=>subsetProblems(t.expected,adapter.baselineDecision(t.input()))));
 cases.push(C('input:no_epg_dependency','input',['P3'],'materialInput',adapter=>{
  const film=canonicalFilm('film:tmdb:6950'),base=JSON.stringify(adapter.materialInput(film)),random=rng(6950),problems=[];
  for(let n=0;n<25;n++){const noisy=structuredClone(film);noisy.availability={shows:[{channelId:'c'+random.int(9),start:T0+random.int(1e8)}],lanes:[random.pick(['hot','cold'])],watchlistMembership:random.chance(.5),epgPublication:'p'+random.int(99)};if(JSON.stringify(adapter.materialInput(noisy))!==base){problems.push('the model input or basis moved with EPG data');break;}}
  return problems;
 }));
 // Cutover trace, declarative scenarios (P6, P11, P18; P6/P5 for held drains)
 cases.push(C('cutover:order','cutover',['P11'],'cutoverTrace',adapter=>validateCutoverOrder(adapter.cutoverTrace()).problems));
 const declarative=(group,nodes,list)=>{for(const s of list)cases.push(C(group+':'+s.id,group,nodes,'runScenario',adapter=>subsetProblems(s.expected,adapter.runScenario(group,s.id,s))));};
 declarative('held',['P5','P6'],heldScenarios);
 declarative('late',['P6'],lateSubmitScenarios);
 declarative('concurrency',['P2','P6','P11'],concurrencyScenarios);
 declarative('cutover',['P11','P18'],cutoverScenarios);
 // Retirement and history (P12, P13): a baseline inventory is an existing fact; the target is zero hits.
 cases.push(C('meta:retirement_inventory','meta',['P12','P13'],'retirementHits',adapter=>{const hits=adapter.retirementHits();return hits.filter(h=>h.hits>0&&!h.retiredPathAllowed).map(h=>h.id+' still has '+h.hits+' ordinary runtime hit(s)');}));
 cases.push(C('meta:historical_evidence','meta',['P4','P8'],'historicalEvidence',adapter=>adapter.historicalEvidence().missing.map(f=>'historical evidence unreadable: '+f)));
 cases.push(C('meta:query_plans','meta',['P2','P5'],'queryPlans',adapter=>adapter.queryPlans().filter(p=>p.fullScan).map(p=>p.id+' performs a full scan')));
 return cases;
}

// ---- Runner ---------------------------------------------------------------------------------------------------------------------------------------------------
export async function runCases(adapter={},{cases=buildCases(),only=null}={}){
 const results=[];
 for(const c of cases){
  if(only&&!only(c))continue;
  const missing=c.requires.filter(name=>typeof adapter[name]!=='function');
  if(missing.length){results.push({id:c.id,group:c.group,nodes:c.nodes,status:STATUS.NOT_DELIVERED,missing,source:c.source});continue;}
  let problems;
  try{problems=await c.run(adapter);}catch(error){problems=['threw: '+(error&&error.message||error)];}
  results.push({id:c.id,group:c.group,nodes:c.nodes,status:problems.length?STATUS.FAIL:STATUS.PASS,problems,source:c.source});
 }
 const summary={total:results.length,pass:0,fail:0,not_delivered:0};
 for(const r of results)summary[r.status]++;
 return {adapter:adapter.name||'anonymous',results,summary};
}

// ---- Query plans and a disposable migrated database (setup / teardown) ----------------------------------------------------------------------------------
// `withMigratedDb` hands the callback a migrated sqlite file of the current schema and removes it afterwards (the test runner also removes its private temp root).
export async function withMigratedDb(fn,{upTo=Infinity}={}){
 const lib=await import('../prediction-d1-flow-lib.mjs'),{sqliteSync}=await import('../sqlite-session.mjs');
 const file=lib.migrated(upTo);
 // The sqlite CLI prints a plan as a text tree even in -json mode: strip the tree drawing and the heading.
 const explain=text=>{
  const run=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8'});
  if(run.status!==0)throw new Error(run.stderr);
  return String(run.stdout).split('\n').map(line=>line.replace(/^[\s|`\-]+/,'').trim()).filter(line=>line&&line!=='QUERY PLAN');
 };
 try{return await fn({file,sql:text=>lib.sql(file,text),explain});}
 finally{for(const suffix of ['','-wal','-shm','-journal'])fs.rmSync(file+suffix,{force:true});}
}
// EXPLAIN QUERY PLAN rows of one statement. `fullScan` is true when any step scans a table without an index or primary key.
export function queryPlan(db,text){
 const details=db.explain(text);
 return {details,fullScan:details.some(d=>/^SCAN /.test(d)&&!/USING (COVERING )?INDEX|USING INTEGER PRIMARY KEY/.test(d)),indexed:details.some(d=>/USING (COVERING )?INDEX|USING (INTEGER )?PRIMARY KEY/.test(d))};
}

// ---- Retirement inventory (ADR 0245 decision 12) --------------------------------------------------------------------------------------------------------
// Each row names the identifiers of a retired path. `scanRetirementInventory` counts the files that mention them in src/ and scripts/ (the ordinary runtime). Today the counts are the
// existing baseline; the retirement cards assert zero. A name that is absent today is recorded as verified absent (`peReconcileQueue`).
export const RETIREMENT_INVENTORY=Object.freeze([
 {id:'queue_document',row:'prediction_queue document and its builders',patterns:['prediction-queue.json','buildPredictionQueue','refreshPredictionQueue','mutatePredictionQueue','readQueueHead','settleQueueFilms','guardedSettle','queueAdvanceGate']},
 {id:'queue_writers',row:'queue writers',patterns:['reconcilePredictionOrdering','queue/reconcile','manual_reconcile','resolver_checkpoint','profile_updated','epg_scan']},
 {id:'peReconcileQueue',row:'peReconcileQueue',patterns:['peReconcileQueue'],verifiedAbsent:true},
 {id:'queue_tools',row:'MCP and API queue tools',patterns:['prediction_queue_overview','prediction_film_diagnostics','prediction_pending','prediction_hot_parity','enrichment_queue','queueStatus']},
 {id:'limbo_reader',row:'limbo direct read of the queue mirror',patterns:['enrichment/prediction-queue.json']},
 {id:'recovery_overlay',row:'recovery overlay as a queue input',patterns:['queueRecoveryCandidates']},
 {id:'mutable_mirrors',row:'mutable R2 mirrors',patterns:['mirror(','predictions.json','fingerprint.json']},
 {id:'dormant_modules',row:'dormant modules',patterns:['saveProven','buildPredictionCommitProof','decidePredictionWorkKey','readPredictionCoverage']},
 {id:'programme_model_metadata',row:'R2 programme and admission model-metadata read',patterns:['readFilmsById']},
 {id:'ratings_coverage_coupling',row:'Ratings coverage as a Predictions read condition',patterns:['predictionsSection']},
 {id:'deferred_start',row:'deferred-start receipts and the ADR 0193 start',patterns:['enrichment/batch-start/']},
]);
function walk(dir,out=[]){
 for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
  const full=path.join(dir,entry.name);
  if(entry.isDirectory())walk(full,out);else if(/\.(js|mjs)$/.test(entry.name))out.push(full);
 }
 return out;
}
export function scanRetirementInventory(root=process.cwd()){
 const files=[...walk(path.join(root,'src')),...walk(path.join(root,'scripts'))].map(file=>({file:path.relative(root,file),text:fs.readFileSync(file,'utf8')}));
 return RETIREMENT_INVENTORY.map(item=>{
  const perPattern=Object.fromEntries(item.patterns.map(pattern=>[pattern,files.filter(f=>f.text.includes(pattern)).map(f=>f.file)]));
  const hitFiles=[...new Set(Object.values(perPattern).flat())].sort();
  return {id:item.id,row:item.row,hits:hitFiles.length,files:hitFiles,perPattern:Object.fromEntries(Object.entries(perPattern).map(([k,v])=>[k,v.length])),verifiedAbsent:!!item.verifiedAbsent};
 });
}
// The historical evidence that must stay readable (decision 12: "All AIR-712 evidence and all historical versions remain readable").
export function historicalEvidence(root=process.cwd()){
 const dir=path.join(root,'docs/evidence/prediction'),files=fs.readdirSync(dir).filter(name=>/^air-712-/.test(name)),missing=[];
 for(const name of files){const text=fs.readFileSync(path.join(dir,name),'utf8');if(!text.trim())missing.push(name);}
 if(!files.length)missing.push('air-712-*');
 return {files,missing};
}

// ---- Determinism ---------------------------------------------------------------------------------------------------------------------------------------------
// One digest over every fixture. Two runs, in two processes, must print the same text: no clock, no randomness, no environment reaches a fixture.
export function fixtureDigest(){
 const plain=value=>JSON.parse(JSON.stringify(value,(key,item)=>item===Infinity?'Infinity':item));
 return contentHash(plain({
  comparator:comparatorScenarios,identity:identityScenarios,ledger:fingerprintIdentityCases,
  composition:[...compositionScenarios,u1Scenario],eligibility:eligibilityCases,watched:watchedCases,hot:hotOrderRows(),rejected:rejectedPrefixCatalog(),newHot:newHotAfterRun(),outage:outageRows(),
  catalog:productionCatalog(),edits:inputEditCases,baselines:baselineCases.map(c=>({...c,input:c.input()})),
  held:{stage:stageFixture(),boundaries:stageBoundaries(),heldScenarios,lateSubmitScenarios,concurrencyScenarios,cutoverScenarios},
  random:randomCandidates(rng(7),8),
 }));
}
