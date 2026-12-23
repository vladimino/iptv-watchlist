// AIR-1039. The frozen Ratings tables are empty and will be dropped: the parts that already no longer depend on them must keep working without them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readRatingsAuthority} from '../src/ratings-d1.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'retired-tables-')),file=path.join(dir,'d1.sqlite');
const run=text=>{const result=sqliteSync(['-bail',file],{input:text});assert.equal(result.status,0,result.stderr);};
for(const name of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(item=>item.endsWith('.sql')).sort())run(fs.readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
run("UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;");
const d1=d1Standin(file),env={RATINGS_DB_REQUIRED:'on'};
assert.equal((await readRatingsAuthority(d1,env)).ready,true);
run('DROP TABLE ratings_view;DROP TABLE ratings_document;');
assert.equal((await readRatingsAuthority(d1,env)).ready,true,'the Ratings domain does not depend on the retired tables');
run('DROP TABLE ratings_domain_cas;');
await assert.rejects(readRatingsAuthority(d1,env),error=>error.code==='ratings_domain_unavailable','a missing CAS table is still a partial schema');
fs.rmSync(dir,{recursive:true,force:true});
console.log('personal-retired-tables OK');
