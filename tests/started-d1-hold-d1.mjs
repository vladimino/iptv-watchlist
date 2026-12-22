import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 S-started: the d1-state hold/release SQL is guarded on the exact prior state and generation, against a real SQLite with every migration.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {sqliteSync} from './sqlite-session.mjs';
import {holdD1Sql,releaseD1Sql} from '../scripts/started-d1-sql.mjs';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-started-hold-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const base=path.join(root,'base.sqlite');
const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
assert.equal(run(base,names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
const fresh=(setup)=>{const file=path.join(root,'w'+Math.random().toString(36).slice(2)+'.sqlite');fs.copyFileSync(base,file);assert.equal(run(file,setup).status,0);return file;};
const marker=file=>{const r=sqliteSync(['-json','-bail',file],{input:'SELECT mode,generation,writes FROM started_authority WHERE id=1;',encoding:'utf8'});return JSON.parse(r.stdout)[0];};
// d1 generation 1, open -> held -> open, each exactly once
{
 const file=fresh("UPDATE started_authority SET mode='d1',generation=1,writes='open' WHERE id=1;");
 assert.equal(run(file,holdD1Sql(1)).status,0);assert.deepEqual(marker(file),{mode:'d1',generation:1,writes:'held'});
 assert.notEqual(run(file,holdD1Sql(1)).status,0,'a second hold finds writes=held and aborts');
 assert.equal(run(file,releaseD1Sql(1)).status,0);assert.deepEqual(marker(file),{mode:'d1',generation:1,writes:'open'});
 assert.notEqual(run(file,releaseD1Sql(1)).status,0,'a second release finds writes=open and aborts');
}
// a different generation or mode changes nothing and aborts
{
 const file=fresh("UPDATE started_authority SET mode='d1',generation=2,writes='open' WHERE id=1;");
 assert.notEqual(run(file,holdD1Sql(1)).status,0);assert.deepEqual(marker(file),{mode:'d1',generation:2,writes:'open'});
 const r2=fresh('');assert.notEqual(run(r2,holdD1Sql(1)).status,0);assert.deepEqual(marker(r2),{mode:'r2',generation:0,writes:'open'});
 const heldOther=fresh("UPDATE started_authority SET mode='d1',generation=2,writes='held' WHERE id=1;");
 assert.notEqual(run(heldOther,releaseD1Sql(1)).status,0);assert.equal(marker(heldOther).writes,'held');
}
// the generation is mandatory and explicit
for(const bad of [undefined,0,-1,1.5,NaN,'1'])assert.throws(()=>holdD1Sql(bad),error=>error.blocker===true,String(bad));
console.log('started d1 hold/release: guarded on exact prior state and generation');
