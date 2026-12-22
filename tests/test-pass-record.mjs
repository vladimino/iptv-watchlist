import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Optional local full-suite pass provenance and the non-blocking pre-push contract.
// All Git operations are exercised in throwaway repositories, never in this checkout.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EXECUTABLE_PATHS,RECORD_LIMIT,appendRecord,changedPaths,contentTree,coveringRecord,readRecords,recordPath,touchesExecutable,uncoveredByWorkingTree} from '../scripts/test-pass-record.mjs';

const repoRoot=path.resolve(path.dirname(new URL(import.meta.url).pathname),'..');
// Isolate all Git children from inherited checkout and test-record configuration.
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_')&&key!=='IPTV_PREPUSH_RERUN'&&key!=='IPTV_TEST_PASS_RECORD'));
Object.assign(env,{GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.invalid',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.invalid',GIT_CONFIG_NOSYSTEM:'1',HOME:os.tmpdir()});
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'air668-pass-record-'));
let counter=0;
const git=(cwd,...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const write=(cwd,file,text)=>{fs.mkdirSync(path.dirname(path.join(cwd,file)),{recursive:true});fs.writeFileSync(path.join(cwd,file),text);};
function repo(){
 const cwd=path.join(scratch,'repo-'+(++counter));
 fs.mkdirSync(cwd);
 git(cwd,'init','-q','-b','main');
 write(cwd,'.gitignore','ignored/\nran\n');
 write(cwd,'src/a.js','export const a=1;\n');
 write(cwd,'docs/a.md','# a\n');
 git(cwd,'add','-A');
 git(cwd,'commit','-qm','one');
 return cwd;
}
const at={cwd:undefined,env};

try{
 // 1. The content tree is the tree `git add -A` would commit: HEAD's tree when clean, untracked files included, ignored files left out, the real index untouched.
 {
  const cwd=repo();
  const options={...at,cwd};
  assert.equal(contentTree(options),git(cwd,'rev-parse','HEAD^{tree}'),'a clean checkout is its HEAD tree');
  write(cwd,'ignored/x.txt','scratch');
  assert.equal(contentTree(options),git(cwd,'rev-parse','HEAD^{tree}'),'ignored files are not content');
  write(cwd,'tests/new.mjs','// new\n');
  write(cwd,'src/a.js','export const a=2;\n');
  const dirty=contentTree(options);
  assert.notEqual(dirty,git(cwd,'rev-parse','HEAD^{tree}'));
  assert.equal(git(cwd,'status','--porcelain','-uall'),'M src/a.js\n?? tests/new.mjs','the real index is untouched');
  git(cwd,'add','-A');
  git(cwd,'commit','-qm','two');
  assert.equal(git(cwd,'rev-parse','HEAD^{tree}'),dirty,'committing what was tested gives the tested tree');
  assert.equal(contentTree({...at,cwd:scratch}),null,'outside a work tree there is no content tree');
 }

 // 1b. Review of PR #1007: an index flag must not hide an edit. With assume-unchanged or skip-worktree on a tracked file and the file edited on disk,
 // `git add -A` over a copy of the index kept the old blob and attested HEAD's tree for bytes that were never tested. The snapshot starts from an empty
 // index, so it hashes what is on disk, and the real index keeps its flags.
 {
  for(const flag of ['--assume-unchanged','--skip-worktree']){
   const cwd=repo();
   const options={...at,cwd};
   const head=git(cwd,'rev-parse','HEAD^{tree}');
   git(cwd,'update-index',flag,'src/a.js');
   write(cwd,'src/a.js','export const a="untested";\n');
   assert.equal(git(cwd,'status','--porcelain'),'','the flag hides the edit from git status');
   const tree=contentTree(options);
   assert.notEqual(tree,head,`${flag}: the hidden edit is in the snapshot`);
   appendRecord(recordPath(options),{tree});
   assert.equal(coveringRecord('HEAD',options),null,`${flag}: a pass on the hidden edit does not cover HEAD`);
   assert.deepEqual(uncoveredByWorkingTree(['HEAD'],options),['HEAD'],`${flag}: the working tree does not stand for HEAD`);
   assert.match(git(cwd,'ls-files','-v','src/a.js'),flag==='--assume-unchanged'?/^h /:/^S /,'the real index keeps its flag');
  }
 }

 // 1c. Changed paths are raw and rename-blind: a move out of an executable path lists the old path, a non-ASCII name is not quoted, an error is null.
 {
  const cwd=repo();
  const options={...at,cwd};
  const before=git(cwd,'rev-parse','HEAD');
  git(cwd,'mv','src/a.js','docs/moved.md');
  git(cwd,'commit','-qm','move');
  const moved=changedPaths(before,'HEAD',options);
  assert.deepEqual([...moved].sort(),['docs/moved.md','src/a.js'],'the rename shows both sides');
  assert.equal(touchesExecutable(moved),true,'moving code into docs needs the suite');
  write(cwd,'src/\u00e9t\u00e9 \"q\".js','export const b=1;\n');
  git(cwd,'add','-A');git(cwd,'commit','-qm','odd name');
  const odd=changedPaths('HEAD~1','HEAD',options);
  assert.deepEqual(odd,['src/\u00e9t\u00e9 \"q\".js'],'the name comes back raw, not quoted');
  assert.equal(touchesExecutable(odd),true);
  assert.equal(changedPaths('HEAD','no-such-ref',options),null);
  assert.equal(touchesExecutable(null),true,'an unreadable change needs the suite');
  write(cwd,'docs/only.md','# only\n');
  git(cwd,'add','-A');git(cwd,'commit','-qm','docs');
  assert.equal(touchesExecutable(changedPaths('HEAD~1','HEAD',options)),false,'a documentation-only change does not');
 }

 // 2. Records: newest last, one line per tree and Node version, at most RECORD_LIMIT, junk lines ignored, and a missing file reads as none.
 {
  const cwd=repo();
  const file=recordPath({...at,cwd});
  assert.equal(file,path.join(cwd,'.git','iptv-test-all-passed'));
  assert.deepEqual(readRecords(file),[]);
  for(let index=0;index<RECORD_LIMIT+5;index++)appendRecord(file,{tree:index.toString(16).padStart(40,'0'),node:'v22.0.0',at:'2026-11-25T00:00:00Z'});
  const repeated=(RECORD_LIMIT+4).toString(16).padStart(40,'0');
  appendRecord(file,{tree:repeated,node:'v22.0.0',at:'2026-11-25T01:00:00Z'});
  const records=readRecords(file);
  assert.equal(records.length,RECORD_LIMIT);
  assert.equal(records[0].tree,(5).toString(16).padStart(40,'0'),'the oldest records are dropped');
  assert.equal(records.at(-1).at,'2026-11-25T01:00:00Z','a repeated tree moves to the end');
  assert.equal(records.filter(record=>record.tree===repeated).length,1,'one line per tree and Node version');
  fs.appendFileSync(file,'not a record\n\n');
  assert.equal(readRecords(file).length,RECORD_LIMIT);
 }

 // 3. Coverage: the exact tree, or a tree that differs only in files outside EXECUTABLE_PATHS; never an executable change, another Node version, or no record.
 {
  const cwd=repo();
  const options={...at,cwd,node:'v22.1.0'};
  const file=recordPath(options);
  assert.equal(coveringRecord('HEAD',options),null,'no record, no coverage');
  appendRecord(file,{tree:contentTree(options),node:'v22.1.0'});
  assert.equal(coveringRecord('HEAD',options).exact,true);
  assert.equal(coveringRecord('HEAD',{...options,node:'v20.0.0'}),null,'a pass on another Node version does not cover');
  write(cwd,'docs/a.md','# changed\n');
  write(cwd,'README.md','readme\n');
  git(cwd,'add','-A');git(cwd,'commit','-qm','docs');
  const docs=coveringRecord('HEAD',options);
  assert.equal(docs.exact,false);
  assert.equal(docs.changed,2,'a documentation-only difference is covered');
  for(const executable of ['src/a.js','tests/t.mjs','scripts/s.mjs','migrations/0001.sql','package.json','.githooks/pre-push','.github/workflows/ci.yml','wrangler.jsonc','build.mjs']){
   assert.ok(EXECUTABLE_PATHS.test(executable),executable);
  }
  // Markdown under migrations/ is documentation; any other file there (SQL, a staged script) still needs the suite.
  for(const docs of ['migrations/README.md','migrations/on-hold/README.md','docs/runbooks/x.md'])assert.ok(!EXECUTABLE_PATHS.test(docs),docs);
  for(const executable of ['migrations/0059_event_record.sql','migrations/0070_event_history_import.sql','migrations/notes.txt'])assert.ok(EXECUTABLE_PATHS.test(executable),executable);
  write(cwd,'src/a.js','export const a=3;\n');
  git(cwd,'add','-A');git(cwd,'commit','-qm','code');
  assert.equal(coveringRecord('HEAD',options),null,'an untested source change is not covered');
  assert.equal(coveringRecord('no-such-ref',options),null);
  // A recorded tree, then a commit that only moves code into docs/ or adds an odd-named source file: neither is covered.
  appendRecord(file,{tree:git(cwd,'rev-parse','HEAD^{tree}'),node:'v22.1.0'});
  git(cwd,'mv','src/a.js','docs/a-code.md');
  git(cwd,'commit','-qm','move code out');
  assert.equal(coveringRecord('HEAD',options),null,'an executable-to-docs rename is not documentation-only');
  git(cwd,'reset','-q','--hard','HEAD~1');
  write(cwd,'src/\u00f1 x.js','export const n=1;\n');
  git(cwd,'add','-A');git(cwd,'commit','-qm','odd');
  assert.equal(coveringRecord('HEAD',options),null,'a quoted non-ASCII source name is not documentation-only');
 }

 // 4. Push an executable change to a throwaway bare remote through the actual tracked hook.
 // A failing stand-in npm proves that no test command is invoked, even with the retired rerun variable.
 {
  const cwd=repo();
  const remote=path.join(scratch,'remote.git');
  git(scratch,'init','--bare','-q',remote);
  fs.mkdirSync(path.join(cwd,'.githooks'));
  fs.copyFileSync(path.join(repoRoot,'.githooks/pre-push'),path.join(cwd,'.githooks/pre-push'));
  fs.chmodSync(path.join(cwd,'.githooks/pre-push'),0o755);
  git(cwd,'config','core.hooksPath','.githooks');
  git(cwd,'remote','add','origin',remote);
  const bin=path.join(cwd,'ignored','bin');
  fs.mkdirSync(bin,{recursive:true});
  write(cwd,'ignored/bin/npm','#!/bin/sh\ntouch "$NPM_CALLED"\nexit 99\n');
  fs.chmodSync(path.join(bin,'npm'),0o755);
  const called=path.join(cwd,'ran');
  const push=(...args)=>spawnSync('git',['push','origin',...args],{cwd,env:{...env,PATH:bin+path.delimiter+env.PATH,NPM_CALLED:called,IPTV_PREPUSH_RERUN:'1'},encoding:'utf8'});
  write(cwd,'src/a.js','export const a=4;\n');
  git(cwd,'add','-A');git(cwd,'commit','-qm','executable change');
  const head=git(cwd,'rev-parse','HEAD');
  const result=push('main');
  assert.equal(result.status,0,result.stderr);
  assert.equal(git(cwd,'ls-remote','origin','refs/heads/main').split(/\s+/)[0],head);
  assert.equal(fs.existsSync(called),false,'push must not invoke npm');
  assert.deepEqual(readRecords(recordPath({...at,cwd})),[],'push requires no pass record');
  git(cwd,'branch','other');
  write(cwd,'src/a.js','export const a=5;\n');
  git(cwd,'add','-A');git(cwd,'commit','-qm','another change');
  write(cwd,'src/a.js','export const a=6;\n');
  const multi=push('main','other');
  assert.equal(multi.status,0,multi.stderr);
  assert.equal(git(cwd,'ls-remote','origin','refs/heads/other').split(/\s+/)[0],head);
  assert.equal(git(cwd,'ls-remote','origin','refs/heads/main').split(/\s+/)[0],git(cwd,'rev-parse','HEAD'));
  assert.equal(fs.existsSync(called),false,'different refs and a dirty tree still do not invoke npm');
 }

 // 5. The runner records a passing `--suite all` of a repository's own tests directory, and nothing for a failure, a --dir run or IPTV_TEST_PASS_RECORD=0.
 {
  const runner=path.join(repoRoot,'scripts/run-tests.mjs');
  const cwd=repo();
  write(cwd,'tests/a.mjs','// passes\n');
  git(cwd,'add','-A');git(cwd,'commit','-qm','tests');
  const file=recordPath({...at,cwd});
  const run=(args,extra={})=>spawnSync(process.execPath,[runner,...args],{cwd,env:{...env,...extra},encoding:'utf8'});
  let result=run(['--suite','all'],{IPTV_TEST_PASS_RECORD:'0'});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(readRecords(file),[],'IPTV_TEST_PASS_RECORD=0 records nothing');
  const other=path.join(cwd,'other');
  write(cwd,'other/a.mjs','// passes\n');
  result=run(['--suite','all','--dir',other]);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(readRecords(file),[],'a --dir run records nothing');
  fs.rmSync(other,{recursive:true});
  result=run(['--suite','all']);
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/Recorded the pass of tree/);
  assert.deepEqual(readRecords(file).map(record=>[record.tree,record.node]),[[git(cwd,'rev-parse','HEAD^{tree}'),process.version]]);
  result=run(['--suite','core']);
  assert.equal(result.status,0,result.stderr);
  assert.equal(readRecords(file).length,1,'a core-only run records nothing');
  write(cwd,'tests/b.mjs','process.exit(1);\n');
  result=run(['--suite','all']);
  assert.notEqual(result.status,0);
  assert.equal(readRecords(file).length,1,'a failed run records nothing');
  write(cwd,'tests/b.mjs',"require('node:fs');\n".replace("require('node:fs');","import fs from 'node:fs'; fs.writeFileSync('changed.txt','x');"));
  result=run(['--suite','all']);
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/working tree changed during the run/);
  assert.equal(readRecords(file).length,1,'a run whose working tree changed records nothing');
 }
 console.log('test pass record tests passed');
}finally{
 fs.rmSync(scratch,{recursive:true,force:true});
}
