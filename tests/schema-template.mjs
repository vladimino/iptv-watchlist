// AIR-987: a run-level schema template for the tests that need "the real migration chain 0001..N" and do not test the chain itself.
// Replaying the numbered migrations through the sqlite3 CLI costs seconds per call; copying the resulting file costs milliseconds. Each distinct `upTo`
// is replayed once per run into a pristine file, published atomically, and every test gets its own private copy.
//
// Safety contract (asserted by tests/schema-template.mjs):
//  - The published template is never opened for SQL after it is built (it is made read-only, 0444) and never mutated; a test only ever receives a copy.
//  - The cache key is a digest of the exact SQL text of the selected migrations, so an edited migration can never meet a stale template.
//  - A shared cache is used only under a verified runner root (IPTV_TEST_RUN_ROOT is a real `iptv-run-*` directory, equals TMPDIR, is not a symlink, is owned
//    by this user and is not group/other writable). Otherwise the template lives in a private 0700 directory of this process, removed on exit. If that
//    directory cannot be verified either, `migratedCopy` falls back to a real replay into the destination.
//  - Publication is atomic (build to a unique `.building` file, then `link`); a concurrent process that loses the race reuses the winner's file.
//  - Each copy is a new file name: no -wal/-shm sidecar of another test can exist next to it.
//  - The migration-chain tests (replay 0001..N, apply order, checksum) do not use this module; they keep a real replay.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';

export const templateAccounting={builds:0,hits:0,copies:0,replays:0};
const SQLITE_MAGIC=Buffer.from('SQLite format 3\0');
let privateRoot=null;

export function migrationNames(upTo=Infinity){
 return fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=upTo).sort();
}
export const migrationSql=names=>'PRAGMA foreign_keys=ON;\n'+names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');

// Owned by this user, a real directory (not a symlink), writable by nobody else.
export function ownedByRunner(dir){
 try{
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory()||stat.isSymbolicLink())return false;
  if(typeof process.getuid==='function'&&stat.uid!==process.getuid())return false;
  return (stat.mode&0o022)===0;
 }catch{return false;}
}
export function verifiedSharedRoot(env=process.env){
 const run=env.IPTV_TEST_RUN_ROOT,tmp=env.TMPDIR;
 if(!run||!tmp)return null;
 let real,tmpReal;
 try{real=fs.realpathSync(run);tmpReal=fs.realpathSync(tmp);}catch{return null;}
 if(real!==tmpReal||!path.basename(real).startsWith('iptv-run-'))return null;
 return ownedByRunner(real)?real:null;
}
function privateDir(){
 if(!privateRoot){
  privateRoot=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-schema-private-'));
  process.on('exit',()=>{try{fs.rmSync(privateRoot,{recursive:true,force:true});}catch{/* best effort */}});
 }
 return ownedByRunner(privateRoot)?privateRoot:null;
}
function cacheDir(env){
 const shared=verifiedSharedRoot(env);
 if(shared)return fs.mkdirSync(path.join(shared,'schema-templates'),{recursive:true,mode:0o700}),path.join(shared,'schema-templates');
 return privateDir();
}
// AIR-989: the same run-level cache location for another artefact family (tests/worker-bundle.mjs): `<verified run root>/<family>`, else `<private 0700 dir>/<family>`, else null.
export function runCacheDir(family,env=process.env){
 const shared=verifiedSharedRoot(env);
 const base=shared||privateDir();
 if(!base)return null;
 const dir=path.join(base,family);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 return ownedByRunner(dir)?dir:null;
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
function replayInto(file,sql){
 const result=sqliteSync(['-bail',file],{input:sql,encoding:'utf8',maxBuffer:1<<26});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
}
// Path of the pristine published template for `upTo`; null when no verified directory exists (caller replays).
export const schemaTemplate=(upTo=Infinity,env=process.env)=>templateOf(migrationNames(upTo),env);
// The same for an explicit list of migration files (names with or without `.sql`), in the given order.
export function templateOf(names,env=process.env){
 const dir=cacheDir(env);
 if(!dir)return null;
 const sql=migrationSql(names);
 const prefix=crypto.createHash('sha256').update(names.join('\0')).update('\0').update(sql).digest('hex').slice(0,20);
 for(const name of fs.readdirSync(dir)){
  if(!name.startsWith(prefix+'-')||!name.endsWith('.sqlite'))continue;
  const file=path.join(dir,name);
  if(publishedOk(file)){templateAccounting.hits++;return file;}
 }
 const tmp=path.join(dir,prefix+'.'+process.pid+'.'+crypto.randomBytes(4).toString('hex')+'.building');
 try{
  replayInto(tmp,sql);
  const size=fs.statSync(tmp).size;
  const final=path.join(dir,prefix+'-'+size+'.sqlite');
  try{fs.linkSync(tmp,final);}catch(error){if(error.code!=='EEXIST')throw error;}
  if(!publishedOk(final))throw new Error('published schema template is not a complete database');
  try{fs.chmodSync(final,0o444);}catch{/* best effort: never opened for writes anyway */}
  templateAccounting.builds++;
  return final;
 }finally{fs.rmSync(tmp,{force:true});for(const sidecar of ['-wal','-shm','-journal'])fs.rmSync(tmp+sidecar,{force:true});}
}
// A private writable copy of the schema at `upTo` at `dest` (a path that must not exist yet).
export const migratedCopy=(dest,upTo=Infinity,env=process.env)=>copyOf(dest,migrationNames(upTo),env);
export const migratedCopyOf=(dest,files,env=process.env)=>copyOf(dest,files.map(name=>String(name).endsWith('.sql')?String(name):name+'.sql'),env);
function copyOf(dest,names,env){
 if(fs.existsSync(dest))throw new Error('migratedCopy destination exists: '+dest);
 // An empty chain (upTo 0) creates no database content at all: nothing to template, keep the old behaviour.
 const template=names.length?templateOf(names,env):null;
 if(!template){templateAccounting.replays++;replayInto(dest,migrationSql(names));return dest;}
 fs.copyFileSync(template,dest,fs.constants.COPYFILE_EXCL);
 fs.chmodSync(dest,0o644);
 templateAccounting.copies++;
 return dest;
}
