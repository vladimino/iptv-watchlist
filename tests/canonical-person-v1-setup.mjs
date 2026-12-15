// AIR-948 CI-3: the five canonical-person-v1 files share one pristine migration file inside a verified runner root.
// A direct run keeps using migrated() and its process-local schema cache. The published file is copied and never opened for SQL.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const SQLITE_MAGIC=Buffer.from('SQLite format 3\0');
const privateRoot=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-v1-'));
process.on('exit',()=>{try{fs.rmSync(privateRoot,{recursive:true,force:true});}catch{/* best effort */}});
export const chainAccounting={builds:0,hits:0,copies:0};
let copies=0;

function verifiedSharedRoot(){
 const run=process.env.IPTV_TEST_RUN_ROOT,tmp=process.env.TMPDIR;
 if(!run||!tmp)return null;
 let real,tmpReal;
 try{real=fs.realpathSync(run);tmpReal=fs.realpathSync(tmp);}catch{return null;}
 if(real!==tmpReal||!path.basename(real).startsWith('iptv-run-'))return null;
 try{if(!fs.statSync(real).isDirectory())return null;}catch{return null;}
 return real;
}
function chainDigest(){
 const hash=crypto.createHash('sha256');
 for(const name of fs.readdirSync('migrations').filter(item=>/^\d{4}_.*\.sql$/.test(item)).sort()){
  hash.update(name);hash.update('\0');hash.update(fs.readFileSync('migrations/'+name));
 }
 return hash.digest('hex').slice(0,20);
}
function publishedOk(file){
 const named=Number(path.basename(file).split('-').pop().replace(/\.sqlite$/,''));
 let fd;
 try{
  const stat=fs.statSync(file);
  if(!stat.isFile()||!Number.isFinite(named)||stat.size!==named||stat.size<SQLITE_MAGIC.length)return false;
  fd=fs.openSync(file,'r');
  const header=Buffer.alloc(SQLITE_MAGIC.length);
  return fs.readSync(fd,header,0,header.length,0)===header.length&&header.equals(SQLITE_MAGIC);
 }catch{return false;}
 finally{if(fd!=null)fs.closeSync(fd);}
}
function privateCopy(source){
 const file=path.join(privateRoot,'c-'+(copies++)+'.sqlite');
 fs.copyFileSync(source,file);
 chainAccounting.copies++;
 return file;
}
export function migratedChain(){
 const shared=verifiedSharedRoot();
 if(!shared)return migrated();
 const dir=path.join(shared,'person-v1-templates');
 fs.mkdirSync(dir,{recursive:true});
 const prefix=chainDigest();
 for(const name of fs.readdirSync(dir)){
  if(!name.startsWith(prefix+'-')||!name.endsWith('.sqlite'))continue;
  const file=path.join(dir,name);
  if(publishedOk(file)){chainAccounting.hits++;return privateCopy(file);}
 }
 const built=migrated();
 const tmp=path.join(dir,prefix+'.'+process.pid+'.'+crypto.randomBytes(4).toString('hex')+'.building');
 try{
  fs.copyFileSync(built,tmp);
  const size=fs.statSync(tmp).size;
  const final=path.join(dir,prefix+'-'+size+'.sqlite');
  try{fs.linkSync(tmp,final);}catch(error){if(error.code!=='EEXIST')throw error;}
  if(!publishedOk(final))throw new Error('published template is not a complete database');
  chainAccounting.builds++;
  return privateCopy(final);
 }finally{fs.rmSync(tmp,{force:true});}
}
function failedPublish(dir){
 const tmp=path.join(dir,'bad.'+process.pid+'.building');
 try{
  const built=sqliteSync(['-bail',tmp],{input:'NOT SQL;',encoding:'utf8'});
  if(built.status!==0)throw new Error('migration failed');
 }finally{fs.rmSync(tmp,{force:true});}
}
const childScript=path.join(privateRoot,'chain-child.mjs');
fs.writeFileSync(childScript,'import {chainAccounting,migratedChain} from '+JSON.stringify(pathToFileURL(path.resolve('tests/canonical-person-v1-setup.mjs')).href)+';\nmigratedChain();\nconsole.log(JSON.stringify(chainAccounting));\n');
function runChild(env){
 return new Promise(resolve=>{
  const child=spawn(process.execPath,[childScript],{env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.on('data',chunk=>{stdout+=chunk;});
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  child.on('close',status=>resolve({status,stdout,stderr}));
 });
}
export async function assertChainContract(){
 const first=migratedChain(),second=migratedChain();
 assert.equal(sqliteSync(['-bail',first],{input:'CREATE TABLE chain_probe(id INTEGER);',encoding:'utf8'}).status,0);
 const probe=sqliteSync(['-json','-bail',second],{input:"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='chain_probe';",encoding:'utf8'});
 assert.equal(probe.status,0,probe.stderr);
 assert.equal(Number(JSON.parse(probe.stdout)[0].n),0);
 const failDir=path.join(privateRoot,'fail');
 fs.mkdirSync(failDir);
 assert.throws(()=>failedPublish(failDir));
 assert.deepEqual(fs.readdirSync(failDir).filter(name=>name.endsWith('.sqlite')||name.endsWith('.building')),[]);
 const fake=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));
 const direct=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-direct-'));
 const mismatched=await runChild({IPTV_TEST_RUN_ROOT:fake,TMPDIR:direct});
 assert.equal(mismatched.status,0,mismatched.stderr);
 assert.equal(fs.existsSync(path.join(fake,'person-v1-templates')),false);
 const shared=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));
 const warmFirst=await runChild({IPTV_TEST_RUN_ROOT:shared,TMPDIR:shared});
 const warmSecond=await runChild({IPTV_TEST_RUN_ROOT:shared,TMPDIR:shared});
 assert.equal(warmFirst.status,0,warmFirst.stderr);
 assert.equal(warmSecond.status,0,warmSecond.stderr);
 const warmA=JSON.parse(warmFirst.stdout.trim().split('\n').pop());
 const warmB=JSON.parse(warmSecond.stdout.trim().split('\n').pop());
 assert.equal(warmA.builds,1);assert.equal(warmA.hits,0);
 assert.equal(warmB.builds,0);assert.equal(warmB.hits,1);
 const cold=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));
 const [left,right]=await Promise.all([runChild({IPTV_TEST_RUN_ROOT:cold,TMPDIR:cold}),runChild({IPTV_TEST_RUN_ROOT:cold,TMPDIR:cold})]);
 assert.equal(left.status,0,left.stderr);
 assert.equal(right.status,0,right.stderr);
 const published=fs.readdirSync(path.join(cold,'person-v1-templates'));
 assert.equal(published.filter(name=>name.endsWith('.sqlite')).length,1);
 assert.equal(published.filter(name=>name.endsWith('.building')).length,0);
 fs.rmSync(fake,{recursive:true,force:true});
 fs.rmSync(direct,{recursive:true,force:true});
 fs.rmSync(shared,{recursive:true,force:true});
 fs.rmSync(cold,{recursive:true,force:true});
 console.log('person-chain shared-builds='+warmA.builds+' shared-hits='+warmB.hits+' concurrent-published=1');
}
