// The core suite is split over several jobs of ci.yml. This test fails when a shard is missing, runs the wrong part, or is not needed by deploy
// (then a failing shard would not stop a production deploy). Two job names say "of 3" because they are required status checks; --shard is the real split.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {CORE_JOBS} from '../scripts/ci-telemetry.mjs';
import {SHARES} from '../scripts/test-impact.mjs';

// Reads the two-space indented jobs of the workflow; no YAML package is a direct dependency of the repository.
function jobsOf(text){
 const body=text.slice(text.search(/^jobs:$/m));
 return Object.fromEntries(body.split(/^(?=  [a-z][\w-]*:$)/m).slice(1).map(block=>[/^  ([\w-]+):/.exec(block)[1],block.replace(/^\s*#.*$/gm,'')]));
}
const withoutComments=text=>text.replace(/^\s*#.*\n/gm,'');
// The keys of the step that runs the core suite. Anything beside name and run (if, continue-on-error, shell) could let a red shard report success.
function testStepKeys(block){
 const steps=block.split(/^(?=      - )/m).slice(1).filter(step=>/^\s+run: npm test/m.test(step.replace(/^      - /,'        ')));
 assert.equal(steps.length,1,'one step runs the tests');
 return [...steps[0].replace(/^      - /,'        ').matchAll(/^ {8}(\S+?):/gm)].map(match=>match[1]);
}
// The whole value of deploy's `if`, folded or not.
const deployCondition=block=>/^    if:(.*\n(?:(?: {5,}.*)?\n)*)/m.exec(block)?.[1]??'';
function check(text){
 assert.ok(!/^\s*(["']?)paths(-ignore)?\1\s*:/m.test(withoutComments(text.slice(0,text.search(/^jobs:$/m)))),'no path filter: a filtered run reports no required check');
 const jobs=jobsOf(text);
 const shards=Object.entries(jobs).flatMap(([id,block])=>[...block.matchAll(/^\s+run: npm test -- (.*)$/gm)].map(match=>{
  const shard=/^--shard (\d+)\/(\d+) --suite core$/.exec(match[1]);
  assert.ok(shard,`${id} runs a plain core shard: ${match[1]}`);
  return {id,index:Number(shard[1]),count:Number(shard[2]),name:/^    name: (.*)$/m.exec(block)[1],block};
 })).sort((a,b)=>a.index-b.index);
 assert.deepEqual(shards.map(s=>`${s.index}/${s.count}`),CORE_JOBS.map((_,i)=>`${i+1}/${CORE_JOBS.length}`),'every shard runs once');
 assert.deepEqual(shards.map(s=>s.name),[...CORE_JOBS],'the job names are the required checks, and the telemetry reads the same names');
 const needs=/^    needs: \[(.*)\]$/m.exec(jobs.deploy)[1].split(',').map(id=>id.trim());
 for(const {id,block} of shards){
  assert.ok(needs.includes(id),`deploy needs ${id}`);
  assert.ok(!/^    (if|needs|continue-on-error):/m.test(block),`${id} always runs and always counts`);
  assert.deepEqual(testStepKeys(block),['name','run'],`${id} runs its tests without a condition or a tolerated failure`);
  assert.ok(block.includes(`group: ci-${id}-\${{ github.event_name }}-\${{ github.ref }}`)&&/cancel-in-progress: true/.test(block),`${id} cancels only its own older run`);
 }
 assert.deepEqual([...needs].sort(),shards.map(s=>s.id).sort(),'deploy needs exactly the core shards');
 assert.deepEqual(Object.keys(jobs).sort(),[...needs,'deploy'].sort(),'no other job in this workflow');
 const condition=deployCondition(jobs.deploy);
 assert.match(condition,/refs\/heads\/main/,'the condition of deploy is read whole');
 assert.ok(!/\b(always|failure|cancelled)\s*\(/.test(condition),'deploy does not run after a failed shard');
 assert.ok(!/^    continue-on-error:/m.test(jobs.deploy),'deploy reports its own failure');
}
const ci=readFileSync('.github/workflows/ci.yml','utf8');
check(ci);
// The check must notice each of these mistakes.
for(const [label,from,to] of [
 ['a shard missing from deploy needs',', test-shard-4]',']'],
 ['a shard run twice','--shard 4/4','--shard 3/4'],
 ['a mixed shard count','--shard 2/4','--shard 2/3'],
 ['a renamed required check','name: Test shard 2 of 3','name: Test shard 2 of 4'],
 ['a shared concurrency group','group: ci-test-shard-4-','group: ci-test-shard-3-'],
 ...['if: false','continue-on-error: true'].flatMap(line=>[1,2,3,4].flatMap(n=>[
  [`shard ${n}: step ${line} after run`,`--shard ${n}/4 --suite core\n`,`--shard ${n}/4 --suite core\n        ${line}\n`],
  [`shard ${n}: step ${line} before run`,`        run: npm test -- --shard ${n}/4`,`        ${line}\n        run: npm test -- --shard ${n}/4`],
  [`shard ${n}: job ${line}`,`    name: ${CORE_JOBS[n-1]}\n`,`    name: ${CORE_JOBS[n-1]}\n    ${line}\n`],
 ])),
 ...['always()','failure()','cancelled()'].flatMap(call=>[
  [`deploy with ${call}`,"    if: (github",`    if: ${call} && (github`],
  [`deploy with a folded ${call}`,/^    if: (\(github.*)$/m,`    if: >-\n      $1\n\n      || ${call}`],
 ]),
 ['another job in deploy needs',', test-shard-4]',', test-shard-4, affected]'],
 ['another job in place of a core shard',', test-shard-4]',', affected]'],
 ['another job in this workflow','  deploy:\n','  affected:\n    name: Affected nightly tests\n    runs-on: ubuntu-latest\n\n  deploy:\n'],
 ['a paths filter on pull requests','    branches: [main]\n',"    branches: [main]\n    paths: ['src/**']\n"],
 ['a paths-ignore filter on pushes','  push:\n',"  push:\n    paths-ignore: ['docs/**']\n"],
]){
 const broken=ci.replace(from,to);
 assert.notEqual(broken,ci,label);
 assert.throws(()=>check(broken),{name:'AssertionError'},label);
}

// The affected nightly tests of a pull request (AIR-1309) live in a workflow of their own, which ci.yml and its deploy cannot depend on.
const REQUIRED=[...CORE_JOBS,'Deploy to Cloudflare'];
function checkNames(text){
 for(const [,name] of text.matchAll(/^ *name: (.*)$/gm))assert.ok(!REQUIRED.includes(name.replace(/^(["'])(.*)\1$/,'$2').trim()),'a job outside ci.yml has the name of a required check: '+name);
}
function checkAffected(text){
 const code=withoutComments(text),head=code.slice(0,code.search(/^jobs:$/m)),jobs=jobsOf(code);
 assert.match(head,/^on:\n  pull_request:\n    branches: \[main\]\n\n/m,'pull requests with the default event types and nothing else');
 assert.match(head,/^permissions:\n  contents: read\n\n/m,'the workflow only reads the repository');
 assert.match(head,/^concurrency:\n  group: affected-nightly-tests-\$\{\{ github\.ref \}\}\n  cancel-in-progress: true\n/m,'a newer commit cancels the run');
 assert.deepEqual(Object.keys(jobs),['affected']);
 const job=jobs.affected;
 assert.equal(/^    name: (.*)$/m.exec(job)[1],'Affected nightly tests (${{ matrix.share }})');
 assert.deepEqual(/^        share: \[(.*)\]$/m.exec(job)?.[1].split(', '),SHARES,'one job for each share');
 assert.match(job,/^      fail-fast: false$/m,'a red share does not cancel the others');
 assert.match(job,/^    timeout-minutes: \d+$/m,'a time cap');
 assert.match(job,/^          node-version: 22$/m,'the Node.js of the scheduled run');
 assert.ok(!/^    (if|needs|environment|permissions|continue-on-error):/m.test(job),'every share runs and reports its failure');
 assert.ok(!/secrets\b|GH_TOKEN|github\.token/.test(code),'no secret');
 assert.ok(!/--suite core|--shard\b|npm (run )?test\b/.test(job),'no part of the core suite');
 // Only the shadow and the upload may fail unnoticed, and the shadow runs in one share.
 const steps=job.split(/^(?=      - )/m).slice(1),named=list=>list.map(step=>/name: (.*)/.exec(step)[1]);
 assert.deepEqual(named(steps.filter(step=>/continue-on-error:/.test(step))),['Record the core selection (shadow)','Upload the selection and the report'],'a red test turns its job red');
 const shadow=steps.filter(step=>step.includes('--shadow'));
 assert.equal(shadow.length,1);
 assert.match(shadow[0],/^        if: \$\{\{ !cancelled\(\) && matrix\.share == 'mutation' \}\}$/m,'the shadow runs once');
 assert.ok(!/^        if:/m.test(steps.find(step=>step.includes('Run affected tests'))),'the tests run without a condition');
}
const WORKFLOWS='.github/workflows/',affected=readFileSync(WORKFLOWS+'affected-tests.yml','utf8');
for(const file of readdirSync(WORKFLOWS))if(file!=='ci.yml')checkNames(readFileSync(WORKFLOWS+file,'utf8'));
checkAffected(affected);
for(const name of REQUIRED)for(const text of [name,`"${name}"`])assert.throws(()=>checkNames(affected.replace('name: Affected nightly tests (${{ matrix.share }})','name: '+text)),{name:'AssertionError'},name);
for(const [label,from,to] of [
 ['the edited event','    branches: [main]\n','    branches: [main]\n    types: [opened, synchronize, reopened, edited]\n'],
 ['a run on main','  pull_request:\n    branches: [main]\n','  pull_request:\n    branches: [main]\n  push:\n    branches: [main]\n'],
 ['wider permissions','contents: read','contents: write'],
 ['superseded runs kept','cancel-in-progress: true','cancel-in-progress: false'],
 ['a missing share','performance-1, performance-2, mutation','performance-1, mutation'],
 ['a share twice','performance-1, performance-2, mutation','performance-1, performance-1, mutation'],
 ['fail-fast','fail-fast: false','fail-fast: true'],
 ['no time cap','    timeout-minutes: 30\n',''],
 ['a condition on the job','    runs-on: ubuntu-latest\n','    runs-on: ubuntu-latest\n    if: false\n'],
 ['a tolerated job','    runs-on: ubuntu-latest\n','    runs-on: ubuntu-latest\n    continue-on-error: true\n'],
 ['a tolerated test failure','      - name: Run affected tests\n','      - name: Run affected tests\n        continue-on-error: true\n'],
 ['skipped tests','      - name: Run affected tests\n','      - name: Run affected tests\n        if: false\n'],
 ['the shadow in every share'," && matrix.share == 'mutation' }}",' }}'],
 ['a secret','          IPTV_TEST_REPORT: affected/report.json','          TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}'],
 ['a core shard','--suite non-functional --files-from affected/files.txt --jobs 3','--suite core --shard 4/4'],
]){
 const broken=affected.replace(from,()=>to);
 assert.notEqual(broken,affected,label);
 assert.throws(()=>checkAffected(broken),{name:'AssertionError'},label);
}
console.log('ci-shards: ok');
