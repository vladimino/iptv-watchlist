// AIR-987: contract of the run-level schema template (tests/schema-template.mjs). Local files only; no Worker, R2, D1 or Cloudflare access.
// A template copy must equal a fresh replay of the real migration chain (schema and seeded rows), and the template must stay pristine, private per test,
// refused outside a runner-owned root and published once under concurrent processes.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {migratedCopy,migratedCopyOf,schemaTemplate,verifiedSharedRoot,ownedByRunner,migrationNames,migrationSql,templateAccounting,templateOf as templateOfList} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-schema-contract-'));
process.on('exit',()=>{try{fs.rmSync(scratch,{recursive:true,force:true});}catch{/* best effort */}});
const emptyCopy=migratedCopy(path.join(scratch,'empty.sqlite'),0);assert.equal(fs.existsSync(emptyCopy)?fs.statSync(emptyCopy).size:0,0,'upTo 0 is an empty database, as a real replay of no files');
const dump=file=>{const r=spawnSync('sqlite3',[file,'.dump'],{encoding:'utf8',maxBuffer:1<<28});assert.equal(r.status,0,r.stderr);return r.stdout;};
const replay=(file,upTo)=>{const r=sqliteSync(['-bail',file],{input:migrationSql(migrationNames(upTo)),encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);return file;};
const runRoot=()=>fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));
let n=0;const at=()=>path.join(scratch,'c-'+(n++)+'.sqlite');

// 1. Template equals a fresh replay (schema and seeded rows) for several upTo values, including a middle one and the head.
const names=migrationNames();
assert.ok(names.length>=90,'the real chain is present');
const middle=Number(names[Math.floor(names.length/2)].slice(0,4));
for(const upTo of [1,middle,73,Infinity]){
 const copy=migratedCopy(at(),upTo);
 assert.equal(dump(copy),dump(replay(at(),upTo)),'template copy equals fresh replay for upTo='+upTo);
}
assert.notEqual(schemaTemplate(middle),schemaTemplate(Infinity),'each upTo has its own template');
// AIR-1002: the prefixes the converted canonical-producer / catalog-enrichment tests use (<=19, <=67, <=87, and the explicit name lists that stop before 0067 and 0077) are served by the same
// mechanism. A copy of an explicit name list (`migratedCopyOf`) must equal a fresh replay of exactly those files, and an upTo copy must key to the same template as its explicit list.
for(const upTo of [19,67]){
 assert.equal(dump(migratedCopy(at(),upTo)),dump(replay(at(),upTo)),'template copy equals fresh replay for upTo='+upTo);
}
for(const upTo of [38,87]){
 const list=names.filter(name=>Number(name.slice(0,4))<=upTo);
 const copy=migratedCopyOf(at(),list);
 assert.equal(dump(copy),dump(replay(at(),upTo)),'migratedCopyOf equals fresh replay for the explicit list up to '+upTo);
 assert.equal(schemaTemplate(upTo),templateOfList(list),'an upTo and its explicit list share one template');
}
for(const stop of ['0067_','0077_']){
 const list=names.filter(name=>name<stop),upTo=Number(stop.slice(0,4))-1;
 assert.equal(dump(migratedCopyOf(at(),list)),dump(replay(at(),upTo)),'migratedCopyOf of the files before '+stop+' equals fresh replay for upTo='+upTo);
}

// 2. The template is never mutated and every copy is private (no leakage, no sidecars).
const template=schemaTemplate(Infinity),pristine=fs.readFileSync(template);
const a=migratedCopy(at(),Infinity),b=migratedCopy(at(),Infinity);
assert.equal(sqliteSync(['-bail',a],{input:'CREATE TABLE leak_probe(id INTEGER);INSERT INTO leak_probe VALUES (1);',encoding:'utf8'}).status,0);
assert.equal(spawnSync('sqlite3',[b,"SELECT COUNT(*) FROM sqlite_master WHERE name='leak_probe'"],{encoding:'utf8'}).stdout.trim(),'0');
assert.equal(spawnSync('sqlite3',[migratedCopy(at(),Infinity),"SELECT COUNT(*) FROM sqlite_master WHERE name='leak_probe'"],{encoding:'utf8'}).stdout.trim(),'0');
assert.ok(fs.readFileSync(template).equals(pristine),'template bytes unchanged');
assert.equal((fs.statSync(template).mode&0o222),0,'template is read-only');
for(const sidecar of ['-wal','-shm','-journal'])assert.equal(fs.existsSync(template+sidecar),false);
assert.throws(()=>migratedCopy(a,Infinity),/exists/,'a copy never overwrites an existing database');

// 3. A shared cache only under a runner-owned verified root; everything else is private, and a bad root is never a cache.
const shared=runRoot();
assert.equal(verifiedSharedRoot({IPTV_TEST_RUN_ROOT:shared,TMPDIR:shared}),fs.realpathSync(shared));
assert.equal(verifiedSharedRoot({IPTV_TEST_RUN_ROOT:shared,TMPDIR:scratch}),null,'root is not TMPDIR');
assert.equal(verifiedSharedRoot({IPTV_TEST_RUN_ROOT:scratch,TMPDIR:scratch}),null,'not an iptv-run-* directory');
assert.equal(verifiedSharedRoot({}),null);
const writable=runRoot();fs.chmodSync(writable,0o777);
assert.equal(ownedByRunner(writable),false,'group/other writable directory is refused');
assert.equal(verifiedSharedRoot({IPTV_TEST_RUN_ROOT:writable,TMPDIR:writable}),null);
const link=path.join(scratch,'iptv-run-link');fs.symlinkSync(shared,link);
assert.equal(ownedByRunner(link),false,'a symlink is refused');
const refused=schemaTemplate(1,{IPTV_TEST_RUN_ROOT:writable,TMPDIR:writable});
assert.ok(refused&&!refused.startsWith(fs.realpathSync(writable)),'refused root is never written; private directory used');
assert.equal(fs.existsSync(path.join(writable,'schema-templates')),false);
const viaShared=schemaTemplate(1,{IPTV_TEST_RUN_ROOT:shared,TMPDIR:shared});
assert.ok(viaShared.startsWith(fs.realpathSync(shared)));
const hitsBefore=templateAccounting.hits;
assert.equal(schemaTemplate(1,{IPTV_TEST_RUN_ROOT:shared,TMPDIR:shared}),viaShared);
assert.equal(templateAccounting.hits,hitsBefore+1,'second request is a hit, not a rebuild');

// 4. Two processes cold-publishing into one runner root produce exactly one template and no leftovers.
const child=path.join(scratch,'child.mjs');
fs.writeFileSync(child,'import {schemaTemplate,templateAccounting} from '+JSON.stringify(pathToFileURL(path.resolve('tests/schema-template.mjs')).href)+';\nschemaTemplate(Infinity);\nconsole.log(JSON.stringify(templateAccounting));\n');
const run=env=>new Promise(resolve=>{const c=spawn(process.execPath,[child],{env:{...process.env,...env},stdio:['ignore','pipe','pipe']});let out='',err='';c.stdout.on('data',d=>{out+=d;});c.stderr.on('data',d=>{err+=d;});c.on('close',status=>resolve({status,out,err}));});
const cold=runRoot();
const [l,r]=await Promise.all([run({IPTV_TEST_RUN_ROOT:cold,TMPDIR:cold}),run({IPTV_TEST_RUN_ROOT:cold,TMPDIR:cold})]);
assert.equal(l.status,0,l.err);assert.equal(r.status,0,r.err);
const published=fs.readdirSync(path.join(cold,'schema-templates'));
assert.equal(published.filter(x=>x.endsWith('.sqlite')).length,1);
assert.equal(published.filter(x=>x.endsWith('.building')).length,0);
for(const dir of [shared,writable,cold])fs.rmSync(dir,{recursive:true,force:true});
console.log('schema-template contract ok upTo=1,'+middle+',73,head builds='+templateAccounting.builds+' copies='+templateAccounting.copies);
