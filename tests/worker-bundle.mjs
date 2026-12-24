// AIR-989: the built Worker bundle (`build.mjs` -> dist/server/index.js and dist/server/workflow-entry.js) built ONCE per test run and reused read-only.
// About 60 test files used to run `node build.mjs` themselves (about 1 s each) only to read or import the result. They now call `workerBundle()`.
//
// Safety contract (asserted by tests/worker-bundle.mjs):
//  - The cache key is a digest of every input of the build (build.mjs, package.json, src, public, data, scripts), so a bundle can never be reused across different sources.
//  - Same location rules as the schema templates (AIR-987, tests/schema-template.mjs `runCacheDir`): a shared cache only under a verified runner root
//    (a real `iptv-run-*` directory equal to TMPDIR, not a symlink, owned by this user, not group/other writable), else a private 0700 directory of this process,
//    else a real build into a throwaway directory.
//  - The build runs in a scratch directory whose entries are links to the repository's, so it never touches the repository `dist` that other tests rebuild.
//  - Publication is atomic (rename of the finished `dist` directory); a process that loses the race reuses the winner. Published files are 0444 (the directories stay owner-writable so the runner can delete the run root).
//  - Tests that mutate or inspect build output itself (build-atomic-dist, bundle byte checks of their own) keep their own build via `freshBuild`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {runCacheDir,ownedByRunner,verifiedSharedRoot} from './schema-template.mjs';

export const bundleAccounting={builds:0,hits:0,fallbacks:0};
const FILES=['server/index.js','server/workflow-entry.js'];
const INPUTS=['build.mjs','package.json','src','public','data','scripts'];
const SKIP=new Set(['.git','node_modules','dist']);
let memo=new Map();

function walk(root,rel,out){
 const full=path.join(root,rel);
 let stat;
 try{stat=fs.lstatSync(full);}catch{return;}
 if(stat.isDirectory()){for(const name of fs.readdirSync(full).sort())if(!SKIP.has(name))walk(root,path.join(rel,name),out);}
 else if(stat.isFile())out.push(rel);
}
// Digest of the exact bytes of every build input under `root` (names included).
export function inputsDigest(root='.',inputs=INPUTS){
 const files=[];
 for(const input of inputs)walk(root,input,files);
 const hash=crypto.createHash('sha256');
 for(const rel of files)hash.update(rel.split(path.sep).join('/')).update('\0').update(fs.readFileSync(path.join(root,rel))).update('\0');
 return hash.digest('hex').slice(0,24);
}
// A real build of the repository at `root` into a new `dist` directory under `parent`; returns the path of that `dist`.
export function freshBuild(parent=os.tmpdir(),root='.'){
 const work=fs.mkdtempSync(path.join(parent,'iptv-bundle-work-'));
 try{
  // `build.mjs` writes `dist` relative to its working directory: run it where every entry but `dist` is a link to the repository's own.
  for(const entry of fs.readdirSync(root))if(!['dist','.git','node_modules','docs','tests','.claude'].includes(entry))fs.symlinkSync(path.resolve(root,entry),path.join(work,entry));
  fs.symlinkSync(path.resolve(root,'node_modules'),path.join(work,'node_modules'));
  const built=spawnSync(process.execPath,['build.mjs'],{cwd:work,encoding:'utf8',maxBuffer:1<<26});
  if(built.status!==0)throw new Error('build failed: '+built.stderr);
  const dist=path.join(parent,path.basename(work)+'.dist');
  fs.renameSync(path.join(work,'dist'),dist);
  return dist;
 }finally{fs.rmSync(work,{recursive:true,force:true});}
}
function publishedOk(dist){
 try{
  for(const file of FILES){
   const stat=fs.lstatSync(path.join(dist,file));
   if(!stat.isFile()||stat.size===0||(stat.mode&0o222)!==0)return false;
  }
  return ownedByRunner(dist);
 }catch{return false;}
}
function lock(dist){
 for(const file of FILES)fs.chmodSync(path.join(dist,file),0o444);
}
const describe=(dist,shared)=>({dist,index:path.join(dist,'server/index.js'),workflow:path.join(dist,'server/workflow-entry.js'),shared});

// The read-only built bundle of the checked-out tree: {dist, index, workflow, shared}. Never write to or next to these files.
export function workerBundle(env=process.env){
 const key=inputsDigest();
 const memoKey=key+'|'+(env.IPTV_TEST_RUN_ROOT||'')+'|'+(env.TMPDIR||'');
 if(memo.has(memoKey)&&publishedOk(memo.get(memoKey).dist)){bundleAccounting.hits++;return memo.get(memoKey);}
 const dir=runCacheDir('worker-bundles',env),shared=!!verifiedSharedRoot(env);
 let result;
 if(dir){
  const final=path.join(dir,key);
  if(publishedOk(final)){bundleAccounting.hits++;result=describe(final,shared);}
  else{
   const dist=freshBuild(dir);
   bundleAccounting.builds++;
   try{
    lock(dist);
    // A published directory that fails verification (damaged, writable, incomplete) is never reused: it is replaced.
    if(fs.existsSync(final)&&!publishedOk(final))fs.rmSync(final,{recursive:true,force:true});
    try{fs.renameSync(dist,final);}
    catch(error){if(!['EEXIST','ENOTEMPTY','EPERM'].includes(error.code))throw error;}
    if(!publishedOk(final))throw new Error('published Worker bundle is incomplete');
   }finally{
    if(fs.existsSync(dist))fs.rmSync(dist,{recursive:true,force:true});
   }
   result=describe(final,shared);
  }
 }else{
  bundleAccounting.fallbacks++;
  const dist=freshBuild();
  process.on('exit',()=>{try{fs.rmSync(dist,{recursive:true,force:true});}catch{/* best effort */}});
  result=describe(dist,false);
 }
 memo.set(memoKey,result);
 return result;
}
export const workerBundleText=()=>fs.readFileSync(workerBundle().index,'utf8');
export const resetWorkerBundleMemo=()=>{memo=new Map();};
