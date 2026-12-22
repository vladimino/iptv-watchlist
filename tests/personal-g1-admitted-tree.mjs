import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-900 (ADR 0246 G1, numbered admission): the COMPLETE G1 test pair on a PRISTINE admitted tree. A scratch copy of the repository holds the numbered migration (the pinned bytes), the
// chain 0001..0072, one later UNRELATED numbered migration (the fixtures are built from 0001..0072 only, so a later landing must not invalidate them) and NO staged carriers. The
// candidate and window tests run there unchanged and must pass; nothing is committed or reserved in the repository. Proves admission-tree execution: the same pinned bytes the
// reviewer admits are the bytes the operator executes, with the generator and the carriers retired.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import * as Op from '../scripts/personal-g1-window-production.mjs';
import {G1_CARRIERS} from '../scripts/personal-g1-candidate.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-personal-g1-admitted-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const admittedName=Op.G1_ITEM.file.split('/').pop();
const bytes=fs.readFileSync('migrations/'+admittedName);
for(const dir of ['scripts','src','tests'])fs.cpSync(dir,path.join(root,dir),{recursive:true});
fs.copyFileSync('package.json',path.join(root,'package.json'));
fs.copyFileSync('build.mjs',path.join(root,'build.mjs'));
fs.symlinkSync(path.resolve('node_modules'),path.join(root,'node_modules'),'dir');
fs.mkdirSync(path.join(root,'migrations'));
for(const name of fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=72))fs.copyFileSync('migrations/'+name,path.join(root,'migrations',name));
fs.writeFileSync(path.join(root,Op.G1_ITEM.file),bytes);
fs.writeFileSync(path.join(root,'migrations','0074_unrelated_later_migration.sql'),'CREATE TABLE zz_unrelated_later (id INTEGER PRIMARY KEY);\n');
for(const item of G1_CARRIERS)assert.equal(fs.existsSync(path.join(root,item.file)),false,'the carrier is retired in the admitted tree: '+item.file);
for(const test of ['tests/personal-g1-candidate.mjs','tests/personal-g1-window.mjs']){
 const result=spawnSync(process.execPath,[test],{cwd:root,encoding:'utf8',maxBuffer:1<<26});
 assert.equal(result.status,0,test+' on the admitted tree:\n'+String(result.stdout).slice(-800)+String(result.stderr).slice(-1500));
}
console.log('personal g1 admitted tree: ok');
