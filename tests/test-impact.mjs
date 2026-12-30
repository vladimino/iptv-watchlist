// AIR-1309: scripts/test-impact.mjs picks the affected non-functional tests of a pull request. Small source trees cover each edge and fallback; a scratch repository covers
// the command line on a shallow merge checkout; one check runs on this repository.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {SHARES,affectedPlan,buildGraph,coreShadow,dealShares,scan,select,textTree} from '../scripts/test-impact.mjs';
import {planTests} from '../scripts/run-tests.mjs';
import {FILES} from '../scripts/test-classification.mjs';
import {scratchDir} from './scratch-dir.mjs';

const registry=(entries,code='export const SUITES=1;')=>'export const FILES='+JSON.stringify(entries,null,1)+';\n'+code+'\n';
const perf={suite:'non-functional',kind:'performance'},mutation={suite:'non-functional',kind:'mutation'};
const ENTRIES={'imports.mjs':perf,'text.mjs':perf,'spawns.mjs':perf,'lists.mjs':perf,'computed.mjs':perf,'bundle.mjs':perf,'dynamic.mjs':perf,'alone.mjs':{suite:'non-functional',kind:'rehearsal'},
 'x-mutation.mjs':mutation,'killer.mjs':{suite:'core'},'both.mjs':{suite:'split',kind:'performance'},'parked.mjs':{...perf,parked:{}}};
const BASE={
 'scripts/test-classification.mjs':registry(ENTRIES),
 'build.mjs':"import fs from 'node:fs';fs.readFileSync('src/worker.js');fs.readFileSync('public/app.js');",
 'src/a.js':"export * from './b.js';",'src/b.js':'export const b=1;','src/text.js':'const text=1;','src/worker.js':'export default {};','src/walked/one.js':'1;','src/walked/two.js':'2;',
 'src/named/x.js':'1;','src/named/y.js':'1;','src/mutated.js':'1;','src/loaded.js':'export const l=1;','src/lazy.js':'1;','public/app.js':'1;','scripts/tool.mjs':"import '../src/loaded.js';",
 'data/seed.json':'{}','tests/support/help.mjs':"import '../../src/loaded.js';",'docs/x.md':'x',
 'tests/imports.mjs':"import {b} from '../src/a.js';await import('../src/lazy.js');",
 'tests/text.mjs':"import fs from 'node:fs';fs.readFileSync(new URL('../src/text.js',import.meta.url));fs.readFileSync('data/seed.json');",
 'tests/spawns.mjs':"import {spawnSync} from 'node:child_process';spawnSync(process.execPath,['scripts/tool.mjs']);",
 'tests/lists.mjs':"import fs from 'node:fs';const walk=dir=>fs.readdirSync(dir);walk('src/walked');",
 'tests/computed.mjs':"import fs from 'node:fs';for(const name of ['x'])fs.readFileSync('src/named/'+name+'.js');",
 'tests/bundle.mjs':"await import('../dist/server/index.js');",
 'tests/dynamic.mjs':'await import(process.env.TARGET);','tests/alone.mjs':'1;','tests/both.mjs':"import '../src/b.js';",'tests/parked.mjs':"import '../src/b.js';",
 'tests/x-mutation.mjs':"import fs from 'node:fs';import {spawnSync} from 'node:child_process';fs.readFileSync('src/mutated.js');spawnSync(process.execPath,['tests/killer.mjs']);",
 'tests/killer.mjs':"import './support/help.mjs';",
};
// The unresolvable test is picked by any code change; the cases below look at the others.
async function run(edits,options={}){
 const head={...BASE,...edits};for(const file in edits)if(edits[file]===null)delete head[file];
 const changes=Object.keys(edits).map(file=>({file,status:edits[file]===null?'D':file in BASE?'M':'A'}));
 return select({head:buildGraph(textTree(head)),base:buildGraph(textTree(BASE)),changes,...options});
}
const names=result=>[...result.selected.keys()].filter(name=>name!=='dynamic.mjs').sort();
const cases=[
 ['re-export, static import, split test','src/b.js',['both.mjs','imports.mjs']],
 ['literal dynamic import','src/lazy.js',['imports.mjs']],
 ['source text by URL','src/text.js',['text.mjs']],
 ['data','data/seed.json',['text.mjs']],
 ['spawned script','scripts/tool.mjs',['spawns.mjs']],
 ['what a spawned script imports; a mutation test that only loads it is not picked','src/loaded.js',['spawns.mjs']],
 ['a directory walked by a helper','src/walked/three.js',['lists.mjs']],
 ['a computed name found among the literals','src/named/x.js',['computed.mjs']],
 ['a computed name that no literal gives','src/named/y.js',[]],
 ['a bundled source','src/worker.js',['bundle.mjs']],
 ['a bundled public file','public/app.js',['bundle.mjs']],
 ['the build script itself, without a fallback','build.mjs',['bundle.mjs']],
 ['the mutated file','src/mutated.js',['x-mutation.mjs']],
 ['the killing test','tests/killer.mjs',['x-mutation.mjs']],
 ['a helper of the killing test','tests/support/help.mjs',['x-mutation.mjs']],
 ['the test itself','tests/alone.mjs',['alone.mjs']],
 ['core weights only order files','tests/support/core-weights.json',[]],
];
for(const [label,file,expected] of cases){
 const result=await run({[file]:(BASE[file]??'')+'\n'});
 assert.deepEqual(names(result),expected,label);
 assert.deepEqual(result.fallback,[],label+': no fallback');
 for(const [name,reason] of result.selected)assert.ok(reason.length>3,name+' has a reason');
}
assert.deepEqual((await run({'src/loaded.js':'2;'})).mutationNotSelected,['x-mutation.mjs'],'the mutation test left to the scheduled run is named');
// An import the tree cannot resolve, a file that does not parse, and an import() of an unknown path: any code change selects the test.
assert.match((await run({'src/text.js':'2;'})).selected.get('dynamic.mjs'),/^unresolvable: tests\/dynamic\.mjs: import\(\)/);
assert.match((await run({'tests/both.mjs':"import '../src/gone.js';",'src/text.js':'2;'})).selected.get('both.mjs'),/itself changed/);
{const broken={...BASE,'tests/both.mjs':"import '../src/gone.js';",'tests/alone.mjs':'const = ;'},graph=buildGraph(textTree(broken));
 const {selected}=await select({head:graph,base:graph,changes:[{file:'src/text.js',status:'M'}]});
 assert.match(selected.get('both.mjs'),/unresolvable: .*gone/);assert.match(selected.get('alone.mjs'),/unresolvable: .*does not parse/);}
assert.ok(scan('const = ;').parseError);
// Deleted and renamed files are looked up in the old tree.
assert.deepEqual(names(await run({'src/text.js':null,'tests/text.mjs':"import fs from 'node:fs';fs.readFileSync('data/seed.json');"})),['text.mjs']);
assert.deepEqual(names(await run({'src/walked/one.js':null})),['lists.mjs'],'deleted');
assert.deepEqual(names(await run({'src/b.js':null,'src/c.js':'export const b=1;','src/a.js':"export * from './c.js';"})),['both.mjs','imports.mjs'],'renamed');
assert.deepEqual(names(await run({'tests/text.mjs':null})),[],'a deleted test is not run');
// The registry: entries are compared one by one, a note is not a rule, any other change of the file is a fallback.
const classification=(change,code)=>run({'scripts/test-classification.mjs':registry({...ENTRIES,...change},code)});
assert.deepEqual(names(await classification({'alone.mjs':{...ENTRIES['alone.mjs'],timeoutMs:9},'text.mjs':{...perf,note:'words'}})),['alone.mjs']);
assert.deepEqual((await classification({'alone.mjs':perf})).fallback,[]);
assert.match((await classification({},'export const SUITES=2;')).fallback[0],/^test classification code/);
assert.match((await run({'scripts/test-classification.mjs':'export const FILES=Object.freeze('+JSON.stringify(ENTRIES)+');'})).fallback[0],/^test classification code/,'an unknown shape');
// Broad and unknown paths fall back; documentation does not.
for(const file of ['migrations/0001_x.sql','package.json','package-lock.json','wrangler.jsonc','.github/workflows/ci.yml','scripts/run-tests.mjs','scripts/test-impact.mjs','tests/suite-gate.mjs','unknown/file.txt'])
 assert.equal((await run({[file]:'x'})).fallback.length,1,file);
for(const file of ['docs/new.md','README.md','.claude/skills/x/SKILL.md','.github/pull_request_template.md']){const result=await run({[file]:'x'});assert.deepEqual([result.selected.size,result.fallback],[0,[]],file);}
// A fallback runs every performance and rehearsal file and the mutation files the change reaches; the two lists share no file.
{const wide=affectedPlan(await run({'package.json':'{}','src/text.js':'2;'}));
 assert.deepEqual(wide.measurements,['alone.mjs','both.mjs','bundle.mjs','computed.mjs','dynamic.mjs','imports.mjs','lists.mjs','spawns.mjs','text.mjs']);
 assert.deepEqual([wide.mutation,wide.deferred],[[],['x-mutation.mjs']]);
 const direct=affectedPlan(await run({'package.json':'{}','src/mutated.js':'2;'}));
 assert.deepEqual([direct.mutation,direct.deferred],[['x-mutation.mjs'],[]]);
 assert.equal(new Set([...direct.measurements,...direct.mutation]).size,direct.measurements.length+direct.mutation.length);
 assert.deepEqual(affectedPlan(await run({'docs/new.md':'x'})),{measurements:[],mutation:[],deferred:[]},'nothing affected');}
// The same change gives the same answer, whatever the order of the changed files.
{const edits={'src/b.js':'2;','src/text.js':'2;','src/mutated.js':'2;'},back=Object.fromEntries(Object.entries(edits).reverse());
 assert.deepEqual([...(await run(edits)).selected],[...(await run(edits)).selected]);
 assert.deepEqual(affectedPlan(await run(edits)),affectedPlan(await run(back)));}
// Shares: every file in exactly one job, balanced by seconds, the same whatever the order; an unknown file still gets a job.
{const seconds={'a.mjs':149,'b.mjs':60,'c.mjs':50,'d.mjs':40},plan={measurements:['new.mjs','d.mjs','a.mjs','c.mjs','b.mjs'],mutation:['m.mjs']},shares=dealShares(plan,seconds);
 assert.deepEqual(shares,{'performance-1':['a.mjs','new.mjs'],'performance-2':['b.mjs','c.mjs','d.mjs'],mutation:['m.mjs']});
 assert.deepEqual(dealShares({...plan,measurements:[...plan.measurements].reverse()},seconds),shares);
 assert.deepEqual(dealShares({measurements:[],mutation:[]},seconds),{'performance-1':[],'performance-2':[],mutation:[]});
 assert.deepEqual(Object.keys(shares),SHARES);
 // This repository's whole set: nothing lost or doubled, the slowest profile has its measured time, and the two jobs differ by less than a tenth.
 const all=affectedPlan({tests:Object.keys(FILES).filter(name=>FILES[name].kind&&!FILES[name].parked),registry:FILES,selected:new Map(),fallback:['x']}),dealt=dealShares(all);
 const measured=JSON.parse(fs.readFileSync('tests/support/nightly-seconds.json','utf8')),load=list=>list.reduce((sum,name)=>sum+(measured[name]??30),0);
 assert.deepEqual([...dealt['performance-1'],...dealt['performance-2']].sort(),[...all.measurements].sort());
 assert.ok(measured['prediction-p17e-profile.mjs']>100);
 assert.ok(Math.abs(load(dealt['performance-1'])-load(dealt['performance-2']))<load(all.measurements)*.1);}
// Core shadow: a count and a share, nothing on a fallback.
{const shadow=await run({'src/b.js':'2;'},{suite:'core'});
 assert.deepEqual(coreShadow(shadow,()=>2),{tests:2,wouldSkip:['killer.mjs'],weightShare:.5});
 assert.deepEqual(coreShadow(await run({'package.json':'{}'},{suite:'core'}),()=>2).wouldSkip,[]);}

// The command line, in a repository of its own: a pull request merge commit, then its checkout with fetch-depth 2.
const repo=path.join(scratchDir('iptv-impact-'),'full'),shallow=repo+'-shallow',cli=path.resolve('scripts/test-impact.mjs');
const git=(cwd,...args)=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.invalid','-c','commit.gpgsign=false',...args],{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']});
const put=(root,file,text)=>{fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});fs.writeFileSync(path.join(root,file),text);};
for(const file in BASE)put(repo,file,BASE[file]);
git(repo,'init','-q','-b','main');git(repo,'add','.');git(repo,'commit','-qm','base');
git(repo,'checkout','-qb','topic');put(repo,'src/text.js','2;');git(repo,'commit','-qam','first');put(repo,'src/mutated.js','2;');git(repo,'commit','-qam','second');
git(repo,'checkout','-q','main');put(repo,'src/worker.js','2;');git(repo,'commit','-qam','main moved');git(repo,'merge','-q','--no-ff','-m','merge','topic');
git(repo,'clone','-q','--depth','2','file://'+repo,shallow);
const command=(cwd,...args)=>{const env={...process.env,GITHUB_STEP_SUMMARY:path.join(cwd,'summary.md')};fs.rmSync(env.GITHUB_STEP_SUMMARY,{force:true});fs.rmSync(path.join(cwd,'affected'),{recursive:true,force:true});
 const done=spawnSync(process.execPath,[cli,'--out','affected',...args],{cwd,encoding:'utf8',env}),list=path.join(cwd,'affected/files.txt');
 return {status:done.status,stderr:done.stderr,files:fs.existsSync(list)?fs.readFileSync(list,'utf8').split('\n').filter(Boolean):null,summary:fs.existsSync(env.GITHUB_STEP_SUMMARY)?fs.readFileSync(env.GITHUB_STEP_SUMMARY,'utf8'):''};};
{const seen=command(shallow);
 assert.equal(seen.status,0,seen.stderr);
 assert.deepEqual(seen.files,['dynamic.mjs','text.mjs','x-mutation.mjs'],'both commits of the branch, and not what main changed meanwhile');
 assert.match(seen.summary,/3 of 10 non-functional files are affected/);
 const shares=SHARES.map(share=>command(shallow,'--share',share));
 assert.deepEqual(shares.map(item=>[item.status,item.files]),[[0,['dynamic.mjs']],[0,['text.mjs']],[0,['x-mutation.mjs']]],'three jobs on the same checkout: every file once');
 assert.notEqual(command(shallow,'--share','performance-3').status,0);}
{// The selector fails (no such base): every performance and rehearsal file over two jobs, a visible note, a green selection step, and a mutation job that says it is empty.
 const [one,two,three]=SHARES.map(share=>command(shallow,'--base','0000000','--share',share));
 assert.deepEqual([one.status,two.status,three.status],[0,0,0],one.stderr);
 assert.equal(new Set([...one.files,...two.files]).size,9);assert.equal(one.files.length+two.files.length,9);assert.deepEqual(three.files,[]);
 for(const seen of [one,two,three])assert.match(seen.summary,/\*\*Fallback:\*\* `selector error: .*1 mutation files are left to the scheduled run/);
 assert.match(three.summary,/This job has nothing to run and passes/);}
{// Without a usable registry nothing can be selected: the step is red, never empty and green.
 fs.rmSync(path.join(shallow,'scripts/test-classification.mjs'));
 const seen=command(shallow,'--base','0000000','--share','mutation');assert.notEqual(seen.status,0);assert.equal(seen.files,null);}

// The runner takes the list as it is.
const listed=(only,suite='non-functional')=>{const plan=planTests({suite,only});return [...plan.parallel,...plan.serial];};
assert.deepEqual(listed(['footer-memory.mjs']),['footer-memory.mjs']);
assert.deepEqual(listed([]),[]);
assert.throws(()=>listed(['ci-shards.mjs']),/not in the selected suite: ci-shards\.mjs/);
const runner=(...args)=>spawnSync(process.execPath,['scripts/run-tests.mjs','--suite','non-functional',...args],{encoding:'utf8',env:{...process.env,GITHUB_STEP_SUMMARY:''}});
const empty=path.join(path.dirname(repo),'empty.txt');fs.writeFileSync(empty,'');
{const none=runner('--files-from',empty);assert.equal(none.status,0,none.stderr);assert.match(none.stdout,/0 of 0 files run/);}
assert.equal(runner('--files-from',empty+'.missing').status,2,'a missing list does not run everything');
assert.equal(runner('--files-from').status,2);
assert.equal(runner('--files-from',empty,'--shard','1/2').status,2);

// This repository: every reachable module is followed, and the source that broke a nightly profile reaches it.
{const files=execFileSync('git',['ls-files','-z','--cached','--others','--exclude-standard'],{encoding:'utf8',maxBuffer:1<<26}).split('\0').filter(file=>file&&fs.existsSync(file)&&fs.statSync(file).isFile());
 const tree=textTree({});for(const file of files)tree.files.set(file,file);tree.read=file=>fs.readFileSync(file,'utf8');
 const graph=buildGraph(tree),result=await select({head:graph,base:graph,changes:[{file:'src/enrichment.js',status:'M'}]});
 assert.ok(result.selected.has('prediction-p17e-profile.mjs')&&result.selected.has('watchlist-routes.mjs'));
 assert.deepEqual([...result.selected].filter(([,reason])=>reason.startsWith('unresolvable')),[],'name the source beside a computed import(), or the test runs on every pull request');}
console.log('test-impact: ok');
