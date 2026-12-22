import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-989: contract of the run-level Worker bundle (tests/worker-bundle.mjs). Local files only; no Worker deploy, R2, D1 or Cloudflare access.
// The shared bundle must equal a fresh build byte for byte, stay read-only and pristine, be refused outside a runner-owned root, be published once under
// concurrent processes, and never be keyed across different sources.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ownedByRunner} from './schema-template.mjs';
import {workerBundle,freshBuild,inputsDigest,bundleAccounting,resetWorkerBundleMemo} from './worker-bundle.mjs';

const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-bundle-contract-'));
process.on('exit',()=>{try{fs.rmSync(scratch,{recursive:true,force:true});}catch{/* best effort */}});
const runRoot=()=>fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const FILES=['server/index.js','server/workflow-entry.js'];

// 1. The shared bundle equals a fresh build of the checked-out tree, byte for byte, for both artefacts.
const shared=workerBundle();
const fresh=freshBuild(scratch);
for(const file of FILES)assert.ok(fs.readFileSync(path.join(shared.dist,file)).equals(fs.readFileSync(path.join(fresh,file))),'shared '+file+' equals a fresh build');
assert.deepEqual(fs.readdirSync(path.join(shared.dist,'server')).sort(),fs.readdirSync(path.join(fresh,'server')).sort(),'no extra or missing artefact');

// 2. The shared bundle is read-only, stays pristine after a consumer imported it, and is not the repository dist.
const before=FILES.map(file=>sha(path.join(shared.dist,file)));
assert.equal(fs.statSync(shared.index).mode&0o222,0,'index.js is read-only');
assert.equal(fs.statSync(shared.workflow).mode&0o222,0,'workflow-entry.js is read-only');
assert.ok(typeof (await import(pathToFileURL(shared.index).href)).default.fetch==='function','the shared Worker bundle loads');
assert.deepEqual(FILES.map(file=>sha(path.join(shared.dist,file))),before,'bytes unchanged after import');
assert.notEqual(path.resolve(shared.dist),path.resolve('dist'),'never the repository dist other tests rebuild');
assert.equal(workerBundle().dist,shared.dist,'one run, one bundle');

// 3. A verified runner root is shared across processes and built once; a second process reuses it.
const run=runRoot();
process.on('exit',()=>{try{fs.rmSync(run,{recursive:true,force:true});}catch{/* best effort */}});
const child=(env,code)=>new Promise((resolve,reject)=>{
 const proc=spawn(process.execPath,['--input-type=module','-e',code],{env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
 let out='',err='';proc.stdout.on('data',d=>out+=d);proc.stderr.on('data',d=>err+=d);
 proc.on('close',status=>status===0?resolve(JSON.parse(out)):reject(new Error(err)));
});
const here=pathToFileURL(path.resolve('tests/worker-bundle.mjs')).href;
const probe=`import fs from 'node:fs';import crypto from 'node:crypto';import {workerBundle,bundleAccounting} from ${JSON.stringify(here)};const b=workerBundle();const h=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');console.log(JSON.stringify({dist:b.dist,shared:b.shared,acc:bundleAccounting,sha:[h(b.index),h(b.workflow)]}));`;
const freshSha=FILES.map(file=>sha(path.join(fresh,file)));
const [one,two]=await Promise.all([child({IPTV_TEST_RUN_ROOT:run,TMPDIR:run},probe),child({IPTV_TEST_RUN_ROOT:run,TMPDIR:run},probe)]);
assert.equal(one.dist,two.dist,'concurrent processes publish and use the same directory');
assert.ok(one.shared&&two.shared&&one.dist.startsWith(fs.realpathSync(run)),'the cache lives in the verified run root');
assert.deepEqual(one.sha,freshSha,'concurrently published bundle equals a fresh build');
assert.deepEqual(fs.readdirSync(path.join(run,'worker-bundles')),[path.basename(one.dist)],'exactly one published bundle, no leftovers');
const third=await child({IPTV_TEST_RUN_ROOT:run,TMPDIR:run},probe);
assert.deepEqual([third.acc.builds,third.acc.hits],[0,1],'a later process builds nothing');

// 4. Outside a verified root the bundle is private to the process: unrelated TMPDIR, a symlinked root and a group/other-writable root are all refused.
const direct=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-')),otherTmp=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-other-'));
const link=path.join(scratch,'iptv-run-link');fs.symlinkSync(run,link);assert.equal(ownedByRunner(link),false,'a symlink is refused as a cache directory');
const open=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));fs.chmodSync(open,0o777);
for(const [label,env] of [['root is not TMPDIR',{IPTV_TEST_RUN_ROOT:direct,TMPDIR:otherTmp}],['writable root',{IPTV_TEST_RUN_ROOT:open,TMPDIR:open}],['no root',{IPTV_TEST_RUN_ROOT:'',TMPDIR:otherTmp}]]){
 const result=await child(env,probe);
 assert.equal(result.shared,false,label+': not shared');
 assert.ok(!result.dist.startsWith(fs.realpathSync(run)),label+': never the other root');
 assert.deepEqual(result.sha,freshSha,label+': still a real, equal build');
}
for(const dir of [direct,otherTmp,open])fs.rmSync(dir,{recursive:true,force:true});

// 5. Two processes without a shared root never see each other's bundle directory (no test sees another test's dist).
const priv=[await child({IPTV_TEST_RUN_ROOT:'',TMPDIR:scratch},probe),await child({IPTV_TEST_RUN_ROOT:'',TMPDIR:scratch},probe)];
assert.notEqual(priv[0].dist,priv[1].dist,'private bundles are per process');

// 6. The key is a digest of every build input: any changed byte or added file changes it.
const tree=path.join(scratch,'tree');
fs.mkdirSync(path.join(tree,'src'),{recursive:true});fs.writeFileSync(path.join(tree,'build.mjs'),'a');fs.writeFileSync(path.join(tree,'src/x.js'),'b');
const base=inputsDigest(tree,['build.mjs','src']);
assert.equal(inputsDigest(tree,['build.mjs','src']),base,'stable');
fs.writeFileSync(path.join(tree,'src/x.js'),'c');assert.notEqual(inputsDigest(tree,['build.mjs','src']),base,'a changed byte changes the key');
fs.writeFileSync(path.join(tree,'src/x.js'),'b');assert.equal(inputsDigest(tree,['build.mjs','src']),base);
fs.writeFileSync(path.join(tree,'src/y.js'),'');assert.notEqual(inputsDigest(tree,['build.mjs','src']),base,'an added file changes the key');

// 7. A damaged published bundle (made writable) is not reused: the next call rebuilds into a fresh equal bundle.
const damaged=runRoot();
try{
 const env={IPTV_TEST_RUN_ROOT:damaged,TMPDIR:damaged};
 resetWorkerBundleMemo();
 const first=workerBundle(env);
 fs.chmodSync(first.index,0o644);
 resetWorkerBundleMemo();
 const buildsBefore=bundleAccounting.builds;
 const second=workerBundle(env);
 assert.equal(second.dist,first.dist);
 assert.ok(bundleAccounting.builds>buildsBefore,'a writable (tampered) published bundle is rebuilt, not reused');
}finally{fs.rmSync(damaged,{recursive:true,force:true});}
console.log('worker bundle contract: equals a fresh build, read-only, published once, never shared outside a verified root passed');
