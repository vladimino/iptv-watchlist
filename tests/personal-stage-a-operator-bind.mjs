// AIR-903: the Stage A production operator must read through createPublishedBinding.prepare().bind().
// The published binding exposes only bind() on prepare(); first()/all() exist on the bound statement.
// This file uses the real createPublishedBinding and a fake adapter. It does not use d1Standin.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createPublishedBinding} from '../scripts/published-epg-production.mjs';

const STATUS_SQL='SELECT stage,state,generation,flip_generation FROM personal_stage';
const STAGE_A_SQL="SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'";
const RATINGS_SQL='SELECT generation FROM ratings_domain_authority WHERE id=1';

const rowsBySql=new Map([
 [STATUS_SQL,[{stage:'A',state:'closed',generation:0,flip_generation:null}]],
 [STAGE_A_SQL,[{state:'closed',generation:0,flip_generation:null}]],
 [RATINGS_SQL,[{generation:7}]],
]);
const adapter={
 async get(sql){return rowsBySql.get(sql)?.[0]??null;},
 async all(sql){return rowsBySql.get(sql)??[];},
 async run(){throw new Error('operator bind test is read-only');},
};
const db=createPublishedBinding(adapter);

for(const sql of [STATUS_SQL,STAGE_A_SQL,RATINGS_SQL]){
 const prepared=db.prepare(sql);
 assert.deepEqual(Object.keys(prepared),['bind']);
 assert.equal(typeof prepared.first,'undefined');
 assert.equal(typeof prepared.all,'undefined');
 assert.throws(()=>prepared.first(),TypeError);
 assert.throws(()=>prepared.all(),TypeError);
}

assert.deepEqual(await db.prepare(STATUS_SQL).bind().all(),{results:rowsBySql.get(STATUS_SQL)});
assert.deepEqual(await db.prepare(STAGE_A_SQL).bind().first(),rowsBySql.get(STAGE_A_SQL)[0]);
assert.deepEqual(await db.prepare(RATINGS_SQL).bind().first(),rowsBySql.get(RATINGS_SQL)[0]);
assert.equal(await db.prepare('SELECT generation FROM ratings_domain_authority WHERE id=1').bind().first().then(row=>row.generation),7);

const source=fs.readFileSync(new URL('../scripts/personal-stage-a-production.mjs',import.meta.url),'utf8');
assert.equal((source.match(/\.prepare\([^)]+\)\.(?:first|all)\(/g)||[]).length,0,'operator must not call unbound first()/all()');
assert.equal((source.match(/\.prepare\([^)]+\)\.bind\(\)\.(?:first|all)\(/g)||[]).length,5,'operator must bind all five production reads');
assert.match(source,/createPublishedBinding\(/);

console.log('personal-stage-a-operator-bind ok');
