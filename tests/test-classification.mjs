// AIR-490. The core and non-functional suites are a partition of the runnable files, plus the split files that carry both.
// A new tests/*.mjs file fails here until it is named in scripts/test-classification.mjs. A runner wall-clock assertion of the known shapes fails here in a core file.
import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {CORE_REASON,FILES,NON_FUNCTIONAL_KINDS,SUITES,selectSuite} from '../scripts/test-classification.mjs';
import {FIXTURE_DEPENDENT,fileLimitMs,planTests} from '../scripts/run-tests.mjs';
import {nonFunctional} from './suite-gate.mjs';

const SCENARIOS={
 'catalog-d1-identity-read-latency':{file:'catalog-d1.mjs',marker:'elapsed<5000'},
 'discovery-chunk-budget-concurrent-walk':{file:'discovery-chunk-budget.mjs',marker:'concurrentMs<sequentialMs*0.7'},
 'discovery-chunk-budget-replay-page':{file:'discovery-chunk-budget.mjs',marker:'before.totalMs+batchMs'},
 'discovery-user-read-fence-slow-catalog':{file:'discovery-user-read-fence.mjs',marker:'Date.now()-started>=80'},
 'film-person-reader-completed-slots-index':{file:'film-person-reader.mjs',marker:'Date.now()-at<8000'},
 'film-prediction-computed-diagnostics-heap':{file:'film-prediction-computed-diagnostics.mjs',marker:'new-path limbo heap delta'},
 'historical-inferred-claim-runner-cohort':{file:'historical-inferred-claim-runner.mjs',marker:'HISTORICAL_RUN_CAP+5'},
 'historical-inferred-claim-bundle-cohort':{file:'historical-inferred-claim-bundle.mjs',marker:'HISTORICAL_RUN_CAP+3'},
 'footer-memory-production-size':{file:'footer-memory.mjs',marker:'result.cpuMs<8*10000'},
 'footer-resilience-hung-freshness':{file:'footer-resilience.mjs',marker:'Date.now()-started<3000'},
 'footer-resilience-silent-source':{file:'footer-resilience.mjs',marker:'took<3000'},
 'owner-limbo-memory-production-size':{file:'footer-memory.mjs',marker:'result.d1Queries<=400'},
 'prediction-p17e-production-size':{file:'prediction-p17e-profile.mjs',marker:"under 1,000 D1 queries per invocation: '+result.d1Invocations"},
 'canonical-producer-budget-narrow-3200':{file:'canonical-producer-budget.mjs',marker:'await lostReceipts(3200)'},
 'canonical-producer-budget-boundary-2300':{file:'canonical-producer-budget-boundaries.mjs',marker:'boundaryShapes(await boundaryAt(2300))'},
 'canonical-producer-stage3-long-walk':{file:'canonical-producer-stage3-matrix.mjs',marker:'more than 70 healthy hand-offs'},
 'canonical-producer-stage3-credit-reset':{file:'canonical-producer-stage3-matrix.mjs',marker:'more than three hand-offs'},
 'film-aggregate-ancestry-scale':{file:'film-aggregate.mjs',marker:'the work grows with the fan-out'},
 'film-search-r2-harness-prove':{file:'film-search-r2-harness.mjs',marker:'lifecycle export spanned'},
 'film-search-index-unit-budget-heavy':{file:'film-search-index-unit-budget.mjs',marker:'closure-1000-owners-200'},
 'epg-r2-known-length-full':{file:'epg-r2-known-length.mjs',marker:'full active ledger'},
 'local-dev-smoke-rehearsal':{file:'local-dev-smoke.mjs',marker:'an-older-chain'},
 'run-tests-runner-capture-sweep':{file:'run-tests-runner.mjs',marker:'5 * TAIL_LIMIT + 7'},
 'run-tests-runner-noisy-capture':{file:'run-tests-runner.mjs',marker:'70000'},
 'run-tests-runner-wide-concurrency':{file:'run-tests-runner.mjs',marker:'8 files'},
 'prediction-hot-reconcile-scale':{file:'prediction-hot-reconcile-same-generation.mjs',marker:'batchCatalog(3200,3100'},
 'generation-stage-scaled':{file:'generation-stage.mjs',marker:'1.25x staged generation'},
 'prediction-batch-start-keyed-join-bound':{file:'prediction-batch-start-keyed.mjs',marker:'waited>=9000'},
 'prediction-task-id-join-bound':{file:'prediction-task-id.mjs',marker:'waited>=9000'},
 'availability-source-refs-byte-sweep':{file:'availability-source-refs.mjs',marker:'the sweep crosses the boundary'},
 'availability-source-refs-statement-step':{file:'availability-source-refs.mjs',marker:'the 10-byte walk stops on the grid'},
 'availability-source-refs-production-payload':{file:'availability-source-refs.mjs',marker:'every show carries its LID at pad'},
 'availability-source-refs-wide-sweep':{file:'availability-source-refs.mjs',marker:'the sweep crosses several layouts'},
 'film-history-work-rss':{file:'film-history-work.mjs',marker:'baselineRssKb'},
 'film-prediction-selection-vm-scale':{file:'film-prediction-selection.mjs',marker:'a manifest filled by Hot never scans'},
 'film-prediction-selection-research-6k':{file:'film-prediction-selection.mjs',marker:'the research single pass ranks the same Cold prefix'},
 'film-prediction-selection-catalog-scale':{file:'film-prediction-selection.mjs',marker:'early fill is independent of the catalog size'},
 'identity-work-archive-15k-noise':{file:'identity-work-archive-evidence.mjs',marker:'decided after'},
 'identity-work-archive-2mib-continuation':{file:'identity-work-archive-evidence.mjs',marker:'identity-work-archive-evidence continuation'},
 'prediction-batch-submit-wall':{file:'prediction-batch-submit.mjs',marker:'ms<15000'},
 'prediction-batch-validate-p95':{file:'prediction-batch-validate.mjs',marker:'p95<100'},
 'prediction-step-timing-overhead':{file:'prediction-step-timing.mjs',marker:'timed-base<0.25'},
 'user-reads-memory-production-size':{file:'user-read-memory.mjs',marker:'livePeakHeapMB<=88'},
 'epg-publication-window':{file:'catalog-enrichment-drain.mjs',marker:'epgWindowPlanRow>'},
 'watchlist-cast-cohort':{file:'watchlist-routes.mjs',marker:'cohortCastRows>'},
};

const names=readdirSync('tests').filter(file=>file.endsWith('.mjs')).sort();
assert.deepEqual(Object.keys(FILES).sort(),names,'the registry is exactly the tests directory, once');
for(const [file,entry] of Object.entries(FILES)){
 assert.ok(SUITES.includes(entry.suite),file);
 if(entry.suite==='core'&&entry.note===undefined)continue;
 assert.equal(typeof entry.note,'string',file+' needs a reason');
 assert.ok(entry.note.length>40,file);
}
assert.ok(CORE_REASON.includes('wall-clock')&&CORE_REASON.includes('mutant'));
assert.deepEqual(names.filter(file=>FILES[file].suite==='fixture').sort(),[...FIXTURE_DEPENDENT].sort(),'fixture files are the historical exclusions');

for(const file of names.filter(item=>FILES[item].suite==='support')){
 const importers=names.filter(other=>other!==file&&readFileSync(path.join('tests',other),'utf8').includes("'"+file+"'")||readFileSync(path.join('tests',other),'utf8').includes('./'+file));
 assert.ok(importers.length>0,file+' is imported by a test');
}

const filesOf=plan=>[...plan.parallel,...plan.serial].sort();
const core=filesOf(planTests({directory:'tests',suite:'core'}));
const night=filesOf(planTests({directory:'tests',suite:'non-functional'}));
const all=filesOf(planTests({directory:'tests',suite:'all'}));
const by=suite=>names.filter(file=>FILES[file].suite===suite);
const split=new Set(by('split'));
const parked=names.filter(file=>FILES[file].parked).sort();
const unparked=files=>files.filter(file=>!parked.includes(file));
assert.deepEqual(core.filter(file=>!split.has(file)),by('core').sort());
assert.deepEqual(night.filter(file=>!split.has(file)),unparked(by('non-functional')).sort());
assert.deepEqual(core.filter(file=>night.includes(file)).sort(),[...split].sort(),'only split files are in both suites');
assert.deepEqual(all,unparked(names.filter(file=>FILES[file].suite!=='support'&&FILES[file].suite!=='fixture')).sort(),'the two suites together are every runnable file except the parked ones');
// A parked file is explicit, owner-attributed and returnable; it can neither drift into a suite nor disappear from the registry.
// A per-file nightly limit is explicit, bounded and explained; the default stays 300 s for every other file.
const limited=names.filter(file=>FILES[file].timeoutMs!==undefined).sort();
assert.deepEqual(limited,['prediction-p17e-profile.mjs'],'the per-file limits are exactly the reviewed ones');
for(const file of limited){
 assert.ok(FILES[file].suite==='non-functional'||FILES[file].suite==='split',file+' limit applies to the nightly');
 assert.ok(Number.isInteger(FILES[file].timeoutMs)&&FILES[file].timeoutMs>300000&&FILES[file].timeoutMs<=900000,file+' limit is above the default and bounded');
 assert.match(FILES[file].timeoutNote,/Measured:/,file+' records its measurement');
}
const P17E='prediction-p17e-profile.mjs';
assert.equal(fileLimitMs({file:P17E,suite:'non-functional',explicit:undefined,fallback:300000}),FILES[P17E].timeoutMs,'the nightly uses the file limit');
assert.equal(fileLimitMs({file:P17E,suite:'core',explicit:undefined,fallback:300000}),300000,'the core run keeps the default');
assert.equal(fileLimitMs({file:P17E,suite:'non-functional',explicit:'1500',fallback:1500}),1500,'an explicit --timeout-ms wins');
assert.equal(fileLimitMs({file:'actual-rating-filter.mjs',suite:'non-functional',explicit:undefined,fallback:300000}),300000,'every other file keeps the default');
assert.deepEqual(parked,['catalog-available-retention.mjs'],'the parked list is exactly the owner-approved one');
for(const file of parked){
 assert.equal(FILES[file].suite,'non-functional',file+' is parked only from the nightly');
 assert.match(FILES[file].parked,/owner decision/,file+' names who parked it');
 assert.match(FILES[file].parked,/Return condition: AIR-948 resumed or an owner decision/,file+' names its return condition');
 assert.ok(!night.includes(file)&&!all.includes(file)&&!core.includes(file),file+' runs in no suite');
}
for(const count of [1,3]){
 const parts=[];
 for(let index=1;index<=count;index++)parts.push(...filesOf(planTests({directory:'tests',suite:'core',shard:{index,count}})));
 assert.deepEqual(parts.sort(),core,`core shards of ${count} cover the core suite once`);
 for(const file of by('non-functional'))assert.ok(!parts.includes(file),file+' is not in a core shard');
}
assert.throws(()=>selectSuite(['brand-new-air-490.mjs'],'tests','core'),/unclassified/);
assert.deepEqual(selectSuite(['brand-new-air-490.mjs'],'not-the-repo-tests','non-functional'),['brand-new-air-490.mjs'],'a fixture directory is not filtered');

let ran=false;
const previous=process.env.IPTV_TEST_SUITE;
process.env.IPTV_TEST_SUITE='core';
const gate=nonFunctional;
gate('gate-core',()=>{ran=true;});
assert.equal(ran,false,'a performance check does not run in the core suite, so it cannot fail a deploy');
process.env.IPTV_TEST_SUITE='non-functional';
gate('gate-night',()=>{ran=true;});
assert.equal(ran,true,'the same performance check runs in the non-functional suite');
if(previous===undefined)delete process.env.IPTV_TEST_SUITE;else process.env.IPTV_TEST_SUITE=previous;

function callback(source,id){
 const token='nonFunctional'+"('"+id+"'";
 const at=source.indexOf(token);
 assert.ok(at>=0,id+' is called');
 assert.equal(source.indexOf(token,at+token.length),-1,id+' is called once');
 let depth=0;
 for(let index=source.indexOf('{',source.indexOf('=>',at));index<source.length;index++){
  if(source[index]==='{')depth++;
  else if(source[index]==='}'){depth--;if(depth===0)return {body:source.slice(source.indexOf('{',source.indexOf('=>',at)),index+1),start:source.indexOf('{',source.indexOf('=>',at)),end:index};}
 }
 throw new Error('unclosed '+id);
}
const calls=new Map();
for(const file of names){
 const source=readFileSync(path.join('tests',file),'utf8');
 const ids=[...source.matchAll(/nonFunctional\('([^']+)'/g)].map(match=>match[1]);
 if(ids.length)calls.set(file,ids);
}
assert.deepEqual([...calls.keys()].sort(),[...split].sort(),'only split files declare non-functional scenarios');
assert.deepEqual([...calls.values()].flat().sort(),Object.keys(SCENARIOS).sort());
for(const [id,spec] of Object.entries(SCENARIOS)){
 assert.equal(FILES[spec.file].suite,'split',id);
 const source=readFileSync(path.join('tests',spec.file),'utf8');
 const span=callback(source,id);
 assert.ok(span.body.includes(spec.marker),id+' keeps its check');
 assert.ok(!(source.slice(0,span.start)+source.slice(span.end+1)).includes(spec.marker),id+' is not also asserted in the core path');
}

// #1622 cleanup: a marker names the real gated call, so removing that call (leaving the callback body otherwise intact) must be caught by the same check the loop above applies.
for(const id of ['canonical-producer-budget-narrow-3200','canonical-producer-budget-boundary-2300']){
 const spec=SCENARIOS[id];
 assert.ok(!/assert\.ok\(true/.test(spec.marker),id+' marker is a call, not a placeholder assertion');
 const source=readFileSync(path.join('tests',spec.file),'utf8');
 const span=callback(source,id);
 const mutated=source.slice(0,span.start)+'{}'+source.slice(span.end+1);
 const mutatedSpan=callback(mutated,id);
 assert.ok(!mutatedSpan.body.includes(spec.marker),id+' mutant: the real call is gone');
 assert.ok(span.body.includes(spec.marker),id+' original keeps the real call');
}

// Known core-path shapes only. This is not a JavaScript parser and does not detect an arbitrary expensive workload.
// A line matches when it is a runner wall-clock assertion, a heap comparison assertion, a forced GC call, a self-reexec under --expose-gc, or a mutant child loop.
// Ordinary data edits, a numeric bound and a timeout that is part of the product contract do not match. Gated callback bodies are not the core path.
const wall=/assert\.(?:ok|equal|notEqual|deepEqual)\([^;\n]*(?:Date\.now\(\)\s*-|performance\.now\(\)|hrtime|p95\s*<)/;
const heapAssert=/assert\.(?:ok|equal|notEqual|deepEqual)\([^;\n]*(?:heap[^;\n]{0,40}<[^;\n]{0,40}heap|livePeakHeapMB\s*<=)/;
const forcedGc=/global\.gc\(\)/;
const exposeChild=/spawnSync\(process\.execPath,\['--expose-gc'/;
const mutantLoop=/READINESS_CLASSES_MUTANT|mutant survived|runMutationPart\(|for\(const mutant of/;
function heavyReason(line){
 if(wall.test(line))return 'wall-clock';
 if(heapAssert.test(line))return 'heap';
 if(forcedGc.test(line))return 'forced-gc';
 if(exposeChild.test(line))return 'expose-gc-child';
 if(mutantLoop.test(line))return 'mutant-loop';
 return null;
}
function withoutGated(source){
 let rest=source;
 for(const id of [...source.matchAll(/nonFunctional\('([^']+)'/g)].map(match=>match[1])){
  const span=callback(source,id);
  rest=rest.replace(span.body,'');
 }
 return rest;
}
for(const sample of [
 'assert.ok(Date.now()-started<3000)',
 'assert.ok(slim.heap<full.heap)',
 'global.gc();',
 "spawnSync(process.execPath,['--expose-gc',process.argv[1]])",
 "for(const mutant of edits)spawnSync(process.execPath,[file])",
])assert.ok(heavyReason(sample),sample);
for(const sample of [
 "assert.equal(mutated.title,'next')",
 'assert.ok(result.d1Queries<=400)',
 "assert.equal(error.code,'timeout')",
])assert.equal(heavyReason(sample),null,sample);
for(const file of [...by('core'),...by('split')]){
 if(file==='test-classification.mjs')continue;
 const source=readFileSync(path.join('tests',file),'utf8');
 const visible=FILES[file].suite==='split'?withoutGated(source):source;
 visible.split('\n').forEach((line,index)=>{
  const reason=heavyReason(line);
  assert.equal(reason,null,`${file}:${index+1} is a ${reason} check on the core path`);
 });
}
function kindLegal(suite,kind){
 if(suite==='split')return kind==='performance';
 if(suite==='non-functional')return NON_FUNCTIONAL_KINDS.includes(kind);
 return kind===undefined;
}
for(const [suite,kind,ok] of [
 ['non-functional','mutation',true],
 ['non-functional','performance',true],
 ['non-functional','rehearsal',true],
 ['non-functional',undefined,false],
 ['non-functional','benchmark',false],
 ['split','performance',true],
 ['split','mutation',false],
 ['core','mutation',false],
 ['core',undefined,true],
])assert.equal(kindLegal(suite,kind),ok,suite+' '+kind);
const registrySource=readFileSync('scripts/test-classification.mjs','utf8');
for(const [file,entry] of Object.entries(FILES)){
 assert.equal(kindLegal(entry.suite,entry.kind),true,file+' kind '+entry.kind);
 if(entry.suite!=='non-functional'&&entry.suite!=='split')continue;
 const at=registrySource.indexOf('"'+file+'": {');
 const entryText=registrySource.slice(at,registrySource.indexOf('\n },',at));
 assert.ok(entryText.includes('"kind": "'+entry.kind+'"'),file+' names its kind in the registry');
 if(entry.suite==='non-functional')assert.equal([...readFileSync(path.join('tests',file),'utf8').matchAll(/nonFunctional\('/g)].length,0,file+' runs as itself');
}
const listed=names.filter(file=>FILES[file].suite!=='support'&&FILES[file].suite!=='fixture');
const nightFiles=unparked([...new Set([...by('non-functional'),...by('split')])]).sort();
const groups=NON_FUNCTIONAL_KINDS.map(kind=>[...planTests({directory:'tests',suite:'non-functional',kind}).parallel,...planTests({directory:'tests',suite:'non-functional',kind}).serial].sort());
assert.deepEqual(groups.flat().sort(),nightFiles,'the three kinds are the nightly plan once');
for(let i=0;i<groups.length;i++)for(let j=i+1;j<groups.length;j++)assert.deepEqual(groups[i].filter(file=>groups[j].includes(file)),[],'kinds are disjoint');
assert.throws(()=>planTests({directory:'tests',suite:'non-functional',kind:'benchmark'}),/unknown test kind/);
assert.ok(listed.includes('catalog-available-field-bytes.mjs'));

console.log(`test classification: ${names.length} files, core ${by('core').length}, non-functional ${by('non-functional').length}, split ${split.size}, ${Object.keys(SCENARIOS).length} gated checks`);
