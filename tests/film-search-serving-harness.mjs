import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {renderSql} from '../scripts/d1-adapter.mjs';
import {R2HarnessError,createBudget} from '../scripts/film-search-r2-harness.mjs';
import {
 SERVING_CAPS,classifySql,deriveInputs,explainShapes,openServingDb,runMeasurement,
} from '../scripts/film-search-serving-harness.mjs';
import {sqliteSync} from './sqlite-session.mjs';

assert.equal(classifySql("SELECT film_id,year,poster FROM film_metadata WHERE film_id IN (?,?)").bucket,'title-hydration');
assert.equal(classifySql('SELECT film_id,year,runtime,genres_json FROM film_metadata WHERE film_id IN (?)').bucket,'probe');
assert.equal(classifySql('SELECT from_id,to_film_id FROM film_redirect WHERE to_film_id IN (?) ORDER BY from_id LIMIT ?').bucket,'title-hydration');
assert.equal(classifySql('SELECT film_id FROM watchlist_film WHERE film_id IN (?)',['SELECT id,original_title FROM film WHERE id IN (?)']).bucket,'title-hydration');
assert.equal(classifySql('SELECT film_id FROM watchlist_film WHERE film_id IN (?)',["SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (?) AND kind='name' ORDER BY film_id,name_id"]).bucket,'probe');
assert.throws(()=>classifySql('SELECT secret FROM film'),error=>error.code==='unknown_sql');

const queries=deriveInputs({name:[{term:'abyss',count:2}],gram:[{term:'aaa',count:1},{term:'abb',count:501}],token:[{term:'ab',count:3}]});
assert.equal(queries.exact_name,'abyss');
assert.equal(queries.substring_rare,'aaa');
assert.equal(queries.substring_dense,'abb');
assert.equal(queries.short_tokens,'ab');
assert.equal(deriveInputs({name:[],gram:[],token:[]}).exact_name,null);

function world(send,caps){
 const budget=createBudget({...SERVING_CAPS,...caps});
 budget.sends=0;budget.attempted=0;budget.rowsWritten=0;
 return {budget,...openServingDb({send,budget})};
}
let sent=0;
const missing=world(async()=>{sent+=1;return {results:[],meta:null};});
await assert.rejects(missing.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='provider_meta_invalid');
assert.equal(sent,1);
assert.equal(missing.budget.rowsWritten,null);
await assert.rejects(missing.db.prepare('SELECT version FROM schema_contract WHERE id=1').all());
assert.equal(sent,1,'a missing meta stops before the next send');

sent=0;
const wrote=world(async()=>{sent+=1;return {results:[],meta:{rows_read:0,rows_written:1,duration:1}};});
await assert.rejects(wrote.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='provider_wrote_rows');
assert.equal(wrote.budget.rowsWritten,1);
await assert.rejects(wrote.db.prepare('SELECT version FROM schema_contract WHERE id=1').all());
assert.equal(sent,1);

sent=0;
const unknown=world(async()=>{sent+=1;return {results:[],meta:{rows_read:0,rows_written:0,duration:1}};});
await assert.rejects(unknown.db.prepare('SELECT secret FROM film').all(),error=>error.code==='unknown_sql');
assert.equal(sent,0);

const capped=world(async()=>({results:[{version:77}],meta:{rows_read:1,rows_written:0,duration:1}}),{rowsReadProviderTotal:1});
await capped.db.prepare('SELECT version FROM schema_contract WHERE id=1').all();
await assert.rejects(capped.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='cap_provider_rows');

const slow=world(async()=>{await new Promise(resolve=>setTimeout(resolve,15));return {results:[],meta:{rows_read:0,rows_written:0,duration:1}};},{msCall:5});
await assert.rejects(slow.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='cap_call');
await assert.rejects(slow.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='cap_call');

let failedSends=0;
const failed=world(async()=>{failedSends+=1;throw new Error('down');});
await assert.rejects(failed.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='provider_dispatch');
assert.equal(failedSends,1);
assert.equal(failed.budget.rowsWritten,null);
await assert.rejects(failed.db.prepare('SELECT version FROM schema_contract WHERE id=1').all());
assert.equal(failedSends,1,'a failed dispatch stops the queued sibling');

const refused=spawnSync(process.execPath,[path.resolve('scripts/film-search-serving-harness.mjs'),'run'],{encoding:'utf8'});
assert.equal(refused.status,2);
assert.match(refused.stderr,/confirm-go/);

const root=fs.mkdtempSync(path.join(os.tmpdir(),'air934-serving-'));
const file=path.join(root,'chain.sqlite');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=77).sort();
assert.equal(sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'),encoding:'utf8'}).status,0);
const plans=explainShapes(file);
assert.ok(plans.length>20);
assert.ok(plans.every(item=>item.plan.length>0));
assert.ok(plans.some(item=>item.expect==='film_search_term_by_film'&&item.plan.includes('film_search_term_by_film')));

const films=[];
for(let id=1;id<=501;id+=1)films.push(`('film:tmdb:${id}',1,NULL,'${id===1?'Abyss':id===2?'Above':'M'+id}','2026-12-01T00:00:00.000Z')`);
const seed=`
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ${films.join(',')};
UPDATE film_person_baseline SET state='loading', reference='ref', updated_at='2026-12-01T00:00:00.000Z' WHERE id=1;
UPDATE film_person_baseline SET state='verified', reference='ref', updated_at='2026-12-01T00:00:00.000Z' WHERE id=1;
UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1;
UPDATE film_person_authority SET mode='d1', generation=2 WHERE id=1;
UPDATE owner_review_authority SET mode='d1', generation=1, writes='open' WHERE id=1;
INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:retired','film:tmdb:1','2026-12-01T00:00:00.000Z');
INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:1','2026-12-01T00:00:00.000Z');
INSERT INTO film_search_sort (film_id,sort_key,unnamed) VALUES ('film:tmdb:1','abyss',0),('film:tmdb:2','above',0);
INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES
 ('name','abyss','film:tmdb:1',0,1),('name','above','film:tmdb:2',0,1),
 ('gram','aby','film:tmdb:1',0,1),('gram','aaa','film:tmdb:1',0,1),('token','ab','film:tmdb:1',0,1),('token','abyss','film:tmdb:1',0,1);
`;
const dense=Array.from({length:501},(_,i)=>`('gram','abb','film:tmdb:${i+1}',0,1)`).join(',');
const seeded=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+seed+'INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES '+dense+';',encoding:'utf8'});
if(seeded.status!==0)throw new Error(String(seeded.stderr).slice(0,800));
function send(sql,params){
 const rendered=renderSql(sql,params||[]);
 const result=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+rendered+';',encoding:'utf8'});
 if(result.status!==0)throw Object.assign(new Error('sqlite'),{code:'provider_dispatch'});
 const rows=result.stdout.trim()?JSON.parse(result.stdout):[];
 return Promise.resolve({results:rows,meta:{rows_read:rows.length,rows_written:0,duration:1}});
}
const report=await runMeasurement({send});
assert.notEqual(report.status,'STOP',JSON.stringify({stop:report.stop,current:report.current}));
assert.equal(report.rowsWritten,0);
assert.ok(report.classes.length===8);
const byId=Object.fromEntries(report.classes.map(item=>[item.classId,item]));
for(const id of ['exact_name','prefix_name','substring_rare','substring_dense','short_tokens','browse','alphabetical_text','watchlist_filter']){
 assert.equal(byId[id].incomplete,false,id+' '+JSON.stringify({reason:byId[id].reason,pages:byId[id].pages.map(page=>({plan:page.plan,items:page.items,witnesses:page.witnesses}))}));
}
assert.ok(byId.exact_name.pages[0].account.hydrationStatements>=1);
assert.ok(report.buckets['title-hydration'].statements>=1);
assert.equal(JSON.stringify(report).includes('abyss'),false);
const missingSample=await runMeasurement({send,samples:{name:[],gram:[],token:[]}});
assert.equal(missingSample.status,'INCOMPLETE');
assert.equal(missingSample.classes.find(item=>item.classId==='exact_name').incomplete,true);
assert.equal(missingSample.classes.find(item=>item.classId==='browse').incomplete,false);
fs.rmSync(root,{recursive:true,force:true});
