import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {R2HarnessError,createBudget} from '../scripts/film-search-r2-harness.mjs';
import {
 COUNT_SQL,RANGE_SQL,SERVING_CAPS,classifySql,deriveInputs,explainShapes,openServingDb,runMeasurement,
} from '../scripts/film-search-serving-harness.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const shapes=[
 [RANGE_SQL,'selectivity'],
 [COUNT_SQL,'selectivity'],
 ["SELECT name FROM sqlite_master WHERE name IN (?)",'control'],
 ["SELECT version FROM schema_contract WHERE id=1",'control'],
 ["SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=? ORDER BY film_id,name_id LIMIT ?",'driver-returned'],
 ["SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (?,?) AND kind='name'",'probe'],
 ["SELECT id,original_title FROM film WHERE id IN (?)",'title-hydration'],
 ["SELECT film_id FROM watchlist_film WHERE film_id IN (?)",'probe'],
];
for(const [sql,bucket] of shapes)assert.equal(classifySql(sql).bucket,bucket,sql);
assert.throws(()=>classifySql('SELECT secret FROM film'),error=>error.code==='unknown_sql');

const queries=deriveInputs({
 name:[{term:'abyss',count:2},{term:'alone',count:0}],
 gram:[{term:'aby',count:4},{term:'zzz',count:501}],
 token:[{term:'ab',count:3},{term:'abyss',count:2}],
});
assert.equal(queries.exact_name,'abyss');
assert.equal(queries.prefix_name,'ab');
assert.equal(queries.substring_dense,'zzz');
assert.equal(queries.short_tokens,'ab');
assert.equal(queries.substring_rare,'aby');

function world(send,{caps}={}){
 const budget=createBudget({...SERVING_CAPS,...caps});
 budget.sends=0;
 return {budget,...openServingDb({send,budget})};
}
let sent=0;
const missing=world(async()=>{sent+=1;return {results:[],meta:null};});
await assert.rejects(missing.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='provider_meta_invalid');
assert.equal(sent,1);
await assert.rejects(missing.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='provider_meta_invalid');
assert.equal(sent,1,'a missing meta stops before the next send');

sent=0;
const wrote=world(async()=>{sent+=1;return {results:[],meta:{rows_read:0,rows_written:1,duration:1}};});
await assert.rejects(wrote.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='provider_wrote_rows');
await assert.rejects(wrote.db.prepare('SELECT version FROM schema_contract WHERE id=1').all());
assert.equal(sent,1);

sent=0;
const unknown=world(async()=>{sent+=1;return {results:[],meta:{rows_read:0,rows_written:0,duration:1}};});
await assert.rejects(unknown.db.prepare('SELECT secret FROM film').all(),error=>error.code==='unknown_sql');
assert.equal(sent,0,'unknown SQL is refused before send');

const capped=world(async()=>({results:[{version:77}],meta:{rows_read:1,rows_written:0,duration:1}}),{caps:{rowsReadProviderTotal:1,msWallTotal:120000,pagesTotal:100000,exportRowsReadTotal:0,exportMsTotal:0,loadRowsWrittenTotal:0}});
const first=await capped.db.prepare('SELECT version FROM schema_contract WHERE id=1').all();
assert.equal(first.results[0].version,77);
await assert.rejects(capped.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='cap_provider_rows');

assert.equal(deriveInputs({name:[],gram:[],token:[]}).exact_name,null);
assert.equal(runMeasurement.length,1);

const refused=spawnSync(process.execPath,[path.resolve('scripts/film-search-serving-harness.mjs'),'run'],{encoding:'utf8'});
assert.equal(refused.status,2);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'air934-serving-'));
const file=path.join(root,'chain.sqlite');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=77).sort();
assert.equal(sqliteSync(['-bail',file],{input:chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'),encoding:'utf8'}).status,0);
const plans=explainShapes(file);
assert.equal(plans.length,14);
assert.ok(plans.every(item=>item.plan.includes('SCAN')||item.plan.includes('SEARCH')));
fs.rmSync(root,{recursive:true,force:true});
assert.match(refused.stderr,/confirm-go/);
assert.doesNotMatch(refused.stdout+refused.stderr,/D1_BACKFILL_API_TOKEN=/);
