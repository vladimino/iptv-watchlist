// AIR-1039. The frozen Ratings tables are empty and will be dropped: the parts that already no longer depend on them must keep working without them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {readRatingsAuthority} from '../src/ratings-d1.js';
import {executorGuards} from '../src/personal-stage-a-route.js';

const db=new DatabaseSync(':memory:');
for(const file of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort())db.exec(fs.readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
db.exec("UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1");
const statement=(sql,params=[])=>({bind:(...values)=>statement(sql,values),first:async()=>db.prepare(sql).get(...params)??null,all:async()=>({results:db.prepare(sql).all(...params)})});
const d1={prepare:sql=>statement(sql)};
const env={RATINGS_DB_REQUIRED:'on'};
assert.equal((await readRatingsAuthority(d1,env)).ready,true);
db.exec('DROP TABLE ratings_view; DROP TABLE ratings_document');
assert.equal((await readRatingsAuthority(d1,env)).ready,true,'the Ratings domain does not depend on the retired tables');
db.exec('DROP TABLE ratings_domain_cas');
await assert.rejects(readRatingsAuthority(d1,env),error=>error.code==='ratings_domain_unavailable','a missing CAS table is still a partial schema');

// The executor form of the fence is translated to the Stage C row form; the revision statement behind it stays.
const etagForm=['etag'],revision=['revision'],row=['row'];
const route={executorFenceStatements:async()=>[row]};
assert.deepEqual(await executorGuards({ratingsFence:{key:'k',etag:'e'}},[etagForm,revision],route),[row,revision]);
assert.deepEqual(await executorGuards({ratingsFence:{key:'k',etag:'e'}},[etagForm],{executorFenceStatements:async()=>null}),[etagForm]);
assert.deepEqual(await executorGuards({ratingsFence:{guard:['g',[1]]}},[etagForm],route),[etagForm]);
assert.deepEqual(await executorGuards({},[revision],route),[revision]);
console.log('personal-retired-tables OK');
