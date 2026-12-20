// AIR-912: the Stage C production operator must read through createPublishedBinding.prepare().bind().
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createPublishedBinding} from '../scripts/published-epg-production.mjs';

const STATUS_SQL='SELECT stage,state,generation,flip_generation FROM personal_stage';
const STAGE_C_SQL="SELECT state,generation,flip_generation FROM personal_stage WHERE stage='C'";
const RATINGS_SQL='SELECT generation FROM ratings_domain_authority WHERE id=1';

const rowsBySql=new Map([
 [STATUS_SQL,[{stage:'C',state:'closed',generation:0,flip_generation:null}]],
 [STAGE_C_SQL,[{state:'closed',generation:0,flip_generation:null}]],
 [RATINGS_SQL,[{generation:7}]],
]);
const adapter={
 async get(sql){return rowsBySql.get(sql)?.[0]??null;},
 async all(sql){return rowsBySql.get(sql)??[];},
 async run(){throw new Error('operator bind test is read-only');},
};
const db=createPublishedBinding(adapter);

for(const sql of [STATUS_SQL,STAGE_C_SQL,RATINGS_SQL]){
 const prepared=db.prepare(sql);
 assert.deepEqual(Object.keys(prepared),['bind']);
 assert.equal(typeof prepared.first,'undefined');
 assert.equal(typeof prepared.all,'undefined');
 assert.throws(()=>prepared.first(),TypeError);
 assert.throws(()=>prepared.all(),TypeError);
}

assert.deepEqual(await db.prepare(STATUS_SQL).bind().all(),{results:rowsBySql.get(STATUS_SQL)});
assert.deepEqual(await db.prepare(STAGE_C_SQL).bind().first(),rowsBySql.get(STAGE_C_SQL)[0]);
assert.deepEqual(await db.prepare(RATINGS_SQL).bind().first(),rowsBySql.get(RATINGS_SQL)[0]);
assert.equal(await db.prepare('SELECT generation FROM ratings_domain_authority WHERE id=1').bind().first().then(row=>row.generation),7);

const source=fs.readFileSync(new URL('../scripts/personal-control-production.mjs',import.meta.url),'utf8');
assert.equal((source.match(/\.prepare\([^)]+\)\.(?:first|all)\(/g)||[]).length,0,'operator must not call unbound first()/all()');
assert.equal((source.match(/\.prepare\([^)]+\)\.bind\(\)\.(?:first|all)\(/g)||[]).length,5,'operator must bind all five production reads');
assert.match(source,/createPublishedBinding\(/);

console.log('personal-control-operator-bind ok');
