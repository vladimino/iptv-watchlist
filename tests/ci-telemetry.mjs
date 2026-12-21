// AIR-984: offline, deterministic check of scripts/ci-telemetry.mjs on a fixture bundle (no network, no gh).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {analyze,coreRun,latestJobs,parseJobLog,render,family,THRESHOLDS,collect} from '../scripts/ci-telemetry.mjs';

const bundle=JSON.parse(readFileSync(new URL('./fixtures/ci-telemetry/bundle.json',import.meta.url),'utf8'));
const a=analyze(bundle,{window:3});

assert.deepEqual(a.window.map(r=>r.id),[105,104,102],'newest three successful core runs; failed and cancelled runs are not in the window');
assert.deepEqual(a.window.map(r=>r.max),[300,310,400]);
assert.deepEqual(a.window.map(r=>r.sum),[750,790,1130]);
assert.equal(a.window[1].attempt,2,'the rerun uses the latest attempt of the shard that was rerun');
assert.equal(a.window[1].shards[1],310,'the passed attempt, not the failed attempt, is timed');
assert.equal(a.triggers.r1ShardMean.value,(300+310+400)/3);
assert.equal(a.triggers.r2ShardSumMean.value,(750+790+1130)/3);
assert.equal(a.triggers.r1PrFeedbackMedian.n,2);
assert.equal(a.triggers.r1PrFeedbackMedian.value,(326+332)/2,'PR feedback = attempt start to the last core job end, median over PR runs');
assert.equal(a.triggers.complete,true);
assert.ok(!a.triggers.r1ShardMean.triggered&&!a.triggers.r1PrFeedbackMedian.triggered&&!a.triggers.r2ShardSumMean.triggered);
assert.equal(a.queue.max,9);

assert.equal(a.counts.runs,4,'span runs from the newest run back to the oldest window run');
assert.equal(a.counts.cancelled,1);
assert.equal(a.counts.cancelledSuperseded,1,'run 103 was superseded by the newer run 104 of the same branch and event');
assert.equal(a.counts.rerunRuns,1);
assert.deepEqual(a.flakes.map(f=>[f.run,f.job,f.attempt,f.failedStep]),[[104,'Test shard 2 of 3',1,'Run tests']]);

// Logs: per-file times and families only for runs whose three jobs have a parsed log (run 105).
assert.equal(a.logs.runs,1);
assert.equal(a.logs.topFiles[0].name,'canonical-person-v1-a.mjs');
assert.equal(a.logs.topFamilies[0].name,'canonical-person');
assert.equal(a.logs.topFamilies.find(f=>f.name==='film-aggregate').mean,7);

// Thresholds are informational triggers; scaling the fixture trips each one.
const scaled=JSON.parse(JSON.stringify(bundle));
for(const entry of scaled.runs)for(const job of entry.jobs||[])for(const step of job.steps)if(step.name==='Run tests')step.completed_at=new Date(Date.parse(step.started_at)+3*(Date.parse(step.completed_at)-Date.parse(step.started_at))).toISOString().replace('.000Z','Z');
const hot=analyze(scaled,{window:3});
assert.ok(hot.triggers.r1ShardMean.value>THRESHOLDS.r1MaxShardMeanSeconds&&hot.triggers.r1ShardMean.triggered);
assert.ok(hot.triggers.r2ShardSumMean.value>THRESHOLDS.r2ShardSumSeconds&&hot.triggers.r2ShardSumMean.triggered);
assert.equal(analyze(bundle,{window:20}).triggers.complete,false,'a short window is flagged incomplete');

// A failed shard is never timed (it stops early and would understate R1/R2).
const failed=JSON.parse(JSON.stringify(bundle.runs.find(e=>e.run.id===105)));
failed.jobs[1].steps.find(s=>s.name==='Run tests').conclusion='failure';
assert.equal(coreRun(failed),null);
assert.equal(latestJobs(bundle.runs[1].jobs).get('Test shard 2 of 3').run_attempt,2);

assert.deepEqual(parseJobLog('2026-12-21T19:05:06.1Z ok   a-b-c.mjs (12.3s)\nnoise ok   x.mjs (1s) trailing\nok   d.mjs (0.5s)\nWall 301.2s, summed file time 900.1s, 2 of 2 files run.'),{files:[['a-b-c.mjs',12.3],['d.mjs',0.5]],wall:301.2,summed:900.1});
assert.equal(family('canonical-person-v1-parity.mjs'),'canonical-person');

const md=render(a,{repo:bundle.repo,generated:bundle.generated_at});
assert.match(md,/informational, not a gate/);
assert.match(md,/R1 mean of per-run max shard \(3 runs\) \| 337 s/);
assert.match(md,/## Not derivable/);
assert.ok(!/ghp_|github_pat_|gho_|Bearer /.test(md),'no credential-shaped text in the output');
assert.equal(md,render(analyze(bundle,{window:3}),{repo:bundle.repo,generated:bundle.generated_at}),'deterministic output');

// collect() uses only the injected REST reader: paths are REST, never GraphQL.
const paths=[];
const api=p=>{paths.push(p);if(p.includes('/jobs'))return {jobs:bundle.runs.find(e=>p.includes('/runs/'+e.run.id+'/')).jobs||[]};return {workflow_runs:bundle.runs.map(e=>e.run).filter(r=>p.includes(r.event==='push'?'event=push':'event=pull_request'))};};
const got=collect({repo:'example/repo',window:3,maxRuns:10,logsFor:0,api,apiText:()=>{throw new Error('no logs');}});
assert.equal(analyze(got,{window:3}).triggers.r1ShardMean.value,a.triggers.r1ShardMean.value);
assert.ok(paths.every(p=>p.startsWith('repos/example/repo/actions/')&&!/graphql/i.test(p)));
console.log('ci-telemetry: ok');
