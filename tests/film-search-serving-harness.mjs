import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {renderSql} from '../scripts/d1-adapter.mjs';
import {buildFilmSearchRows} from '../src/domain/film-search-index.js';
import {searchFilms} from '../src/film-search-reader.js';
import {R2HarnessError,createBudget} from '../scripts/film-search-r2-harness.mjs';
import {
 EXACT_NAME_COUNT_SQL,NAME_COMPETITOR_SQL,NAME_PREFIX_COUNT_SQL,PRODUCTION_DATABASE,SERVING_CAPS,TOKEN_POSTING_SQL,classifySql,collectSamples,completionObserved,deriveInputs,explainShapes,openServingDb,runAgainstAdapter,runCompletion,runDense,runMeasurement,selectDenseByShortlist,selectDenseGram,selectShortToken,
} from '../scripts/film-search-serving-harness.mjs';
import {createW2Adapter} from '../scripts/film-search-w2-adapter.mjs';
import {sqliteSync} from './sqlite-session.mjs';

assert.equal(classifySql("SELECT film_id,year,poster FROM film_metadata WHERE film_id IN (?,?)").bucket,'title-hydration');
assert.equal(classifySql('SELECT film_id,year,runtime,genres_json FROM film_metadata WHERE film_id IN (?)').bucket,'probe');
assert.equal(classifySql('SELECT from_id,to_film_id FROM film_redirect WHERE to_film_id IN (?) ORDER BY from_id LIMIT ?').bucket,'title-hydration');
assert.equal(classifySql('SELECT film_id FROM watchlist_film WHERE film_id IN (?)',['SELECT id,original_title FROM film WHERE id IN (?)']).bucket,'title-hydration');
assert.equal(classifySql('SELECT film_id FROM watchlist_film WHERE film_id IN (?)',["SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (?) AND kind='name' ORDER BY film_id,name_id"]).bucket,'probe');
assert.equal(classifySql('SELECT film_id FROM watchlist_film WHERE film_id IN (?)').bucket,'probe');
assert.equal(classifySql("SELECT film_id FROM film_search_sort WHERE unnamed=1 AND sort_key='' AND film_id>? ORDER BY film_id LIMIT ?").bucket,'driver-returned');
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
assert.equal(missing.budget.totalsUnknown,true);
assert.equal(missing.budget.rowsWrittenKnown||0,0);
await assert.rejects(missing.db.prepare('SELECT version FROM schema_contract WHERE id=1').all());
assert.equal(sent,1,'a missing meta stops before the next send');

sent=0;
const wrote=world(async()=>{sent+=1;return {results:[],meta:{rows_read:0,rows_written:1,duration:1}};});
await assert.rejects(wrote.db.prepare('SELECT version FROM schema_contract WHERE id=1').all(),error=>error.code==='provider_wrote_rows');
assert.equal(wrote.budget.rowsWrittenKnown,1);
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
assert.equal(failed.budget.totalsUnknown,true);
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
INSERT INTO film_search_sort (film_id,sort_key,unnamed) VALUES ('film:tmdb:1','abyss',0),('film:tmdb:2','above',0)${Array.from({length:24},(_,i)=>`,('film:tmdb:${i+3}','m${i+3}',0)`).join('')}${Array.from({length:30},(_,i)=>`,('film:tmdb:${i+470}','',1)`).join('')};
INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES
 ('name','abyss','film:tmdb:1',0,1),('name','above','film:tmdb:2',0,1),
 ('gram','aby','film:tmdb:1',0,1),('gram','aaa','film:tmdb:1',0,1),('token','ab','film:tmdb:1',0,1),('token','abyss','film:tmdb:1',0,1);
`;
const dense=Array.from({length:501},(_,i)=>`('gram','abb','film:tmdb:${i+1}',0,1)`).join(',');
const seeded=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+seed+'INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES '+dense+';',encoding:'utf8'});
if(seeded.status!==0)throw new Error(String(seeded.stderr).slice(0,800));
const seen=[];
function send(sql,params){
 seen.push(sql.replace(/\s+/g,' '));
 const rendered=renderSql(sql,params||[]);
 const result=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+rendered+';',encoding:'utf8'});
 if(result.status!==0)throw Object.assign(new Error('sqlite'),{code:'provider_dispatch'});
 const rows=result.stdout.trim()?JSON.parse(result.stdout):[];
 return Promise.resolve({results:rows,meta:{rows_read:rows.length,rows_written:0,duration:1}});
}
const report=await runMeasurement({send});
assert.notEqual(report.status,'STOP',JSON.stringify({stop:report.stop,current:report.current}));
assert.equal(report.rowsWrittenKnown,0);
assert.equal(report.rowsWrittenUnknown,false);
assert.equal(report.rowsReadProvider,report.rowsReadMeasured);
assert.ok(report.classes.length===8);
const byId=Object.fromEntries(report.classes.map(item=>[item.classId,item]));
assert.equal(byId.browse.pages.length,3);
assert.equal(byId.browse.pages[2].next,false);
assert.ok(seen.some(sql=>sql.includes("unnamed=1 AND sort_key='' AND film_id>?")));
assert.ok(seen.some(sql=>sql.includes('owner_review_authority')));
assert.ok(seen.some(sql=>sql.includes('film_redirect WHERE to_film_id')));
assert.equal(typeof byId.browse.pages[0].indexLag,'number');
assert.equal(typeof byId.browse.pages[0].workBound,'boolean');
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
function sqliteHttp(){
 const sqls=[];
 const http=createW2Adapter({readOnly:true,databaseId:PRODUCTION_DATABASE,timeoutMs:10000,target:{accountId:'a'.repeat(32),apiToken:'test'},fetchImpl:async(url,init)=>{
  if(init.method==='GET')return {ok:true,status:200,json:async()=>({success:true,result:{uuid:PRODUCTION_DATABASE,name:'iptv'}})};
  const sql=JSON.parse(init.body).sql;
  sqls.push(sql);
  const result=sqliteSync(['-json','-bail',file],{input:sql+';',encoding:'utf8'});
  if(result.status!==0)return {ok:false,status:400,json:async()=>({success:false,errors:[{message:'sqlite'}]})};
  const rows=result.stdout.trim()?JSON.parse(result.stdout):[];
  return {ok:true,status:200,json:async()=>({success:true,result:[{success:true,results:rows,meta:{rows_read:rows.length,rows_written:0,duration:1}}]})};
 }});
 return {http,sqls};
}
const live=sqliteHttp();
const entry=await runAgainstAdapter(live.http);
assert.notEqual(entry.status,'STOP',JSON.stringify(entry.stop));
assert.equal(entry.classes.filter(item=>item.reason==='no_sample').length,0);
assert.equal(entry.classes.filter(item=>item.incomplete).length,0);
assert.ok(live.sqls.filter(sql=>sql.includes('ORDER BY term,film_id,name_id LIMIT 1')).length>=3);
assert.ok(live.sqls.some(sql=>sql.includes('LIMIT 501')));
assert.ok(entry.input.selectivity.statements>=3);
assert.equal(entry.rowsWrittenKnown,0);
assert.equal(entry.rowsWrittenUnknown,false);
assert.ok(entry.rowsReadMeasured>0);
assert.equal(entry.rowsReadProvider,entry.rowsReadMeasured);
const fill=sqliteSync(['-bail',file],{input:"INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES "+Array.from({length:25},(_,i)=>`('name','abyss','film:tmdb:${i+3}',0,1)`).join(',')+';',encoding:'utf8'});
if(fill.status!==0)throw new Error(String(fill.stderr).slice(0,400));
const phaseMiss=await runMeasurement({send,samples:{name:[],gram:[{term:'abyss',count:1}],token:[]}});
const rare=phaseMiss.classes.find(item=>item.classId==='substring_rare');
assert.equal(rare.incomplete,true);
assert.equal(rare.pages[0].witnesses.includes('gram'),false);
assert.equal(rare.pages[0].witnesses.includes('exact'),true);
let continuations=0;
const stoppedPage=await runMeasurement({send:async(sql,params)=>{
 if(sql.includes('unnamed=1')&&sql.includes('film_id>?')){continuations+=1;if(continuations===1)throw new R2HarnessError('cap_rows','stop after the completed browse pages');}
 return send(sql,params);
}});
assert.equal(stoppedPage.status,'STOP');
const stoppedBrowse=stoppedPage.classes.find(item=>item.classId==='browse');
assert.ok(stoppedBrowse.pages.length>=2);
assert.ok(stoppedBrowse.pages[0].statements>=1);
function adapter(handler){
 return createW2Adapter({readOnly:true,databaseId:PRODUCTION_DATABASE,timeoutMs:10000,target:{accountId:'a'.repeat(32),apiToken:'test'},fetchImpl:async(url,init)=>{
  const body=handler(url,init);
  return {ok:true,json:async()=>body,status:200};
 }});
}
const described={success:true,result:{uuid:PRODUCTION_DATABASE,name:'iptv'}};
const wroteHttp=await runAgainstAdapter(adapter((url,init)=>{
 if(init.method==='GET')return described;
 return {success:true,result:[{success:true,results:[],meta:{rows_read:1,rows_written:2,duration:1}}]};
}),{samples:{name:[],gram:[],token:[]}});
assert.equal(wroteHttp.status,'STOP');
assert.equal(wroteHttp.rowsWrittenKnown,2);
assert.equal(wroteHttp.rowsWrittenUnknown,false);
assert.ok(wroteHttp.rowsReadMeasured>=1);
assert.equal(wroteHttp.shapes.reduce((sum,row)=>sum+row.providerRows,0),wroteHttp.rowsReadMeasured);
assert.ok(wroteHttp.shapes.some(row=>row.attempted>row.answered));
const missingHttp=await runAgainstAdapter(adapter((url,init)=>{
 if(init.method==='GET')return described;
 return {success:true,result:[{success:true,results:[],meta:{}}]};
}),{samples:{name:[],gram:[],token:[]}});
assert.equal(missingHttp.status,'STOP');
assert.equal(missingHttp.rowsReadProvider,null);
assert.equal(missingHttp.rowsWrittenUnknown,true);
assert.ok(missingHttp.shapes.some(row=>row.unknown>=1));
assert.ok(missingHttp.shapes.some(row=>row.attempted>row.answered));
const stale={requests:[{metas:[{rows_read:9,rows_written:1,duration:1}]}],describe:async()=>({uuid:PRODUCTION_DATABASE,name:'iptv'}),exportRead:async()=>{throw new Error('down');}};
const down=await runAgainstAdapter(stale);
assert.equal(down.status,'STOP');
assert.equal(down.sends,1);
assert.equal(down.rowsReadMeasured,0);
assert.equal(down.rowsWrittenKnown,0);
assert.equal(down.rowsWrittenUnknown,true);
assert.equal(down.metadataGets,1);
const slowIdentity=await runAgainstAdapter(adapter(async(url,init)=>{
 if(init.method==='GET'){await new Promise(resolve=>setTimeout(resolve,20));return described;}
 return {success:true,result:[{success:true,results:[],meta:{rows_read:0,rows_written:0,duration:1}}]};
}),{budget:Object.assign(createBudget({...SERVING_CAPS,msCall:5}),{sends:0,attempted:0}),samples:{name:[],gram:[],token:[]}});
assert.equal(slowIdentity.status,'STOP');
assert.equal(slowIdentity.sends,0);
function pageShapes(mutate){
 const shapes=[];
 let markers=0;
 const opened=openServingDb({budget:createBudget(SERVING_CAPS),send:async(sql,params)=>{
  const answer=await send(sql,params);
  const shape=sql.replace(/\s+/g,' ');
  shapes.push(shape);
  if(shape.includes('film_person_authority')&&shape.startsWith('SELECT (')){markers+=1;if(markers===1&&mutate)mutate();}
  return answer;
 }});
 return {opened,shapes};
}
const first=pageShapes();
const onePage=await searchFilms(first.opened.db,{q:'abyss',limit:25},{db:first.opened.db,removed:async()=>new Set(),options:{workBound:200,setMax:500}});
assert.equal(onePage.http,200);
const pageOne=first.shapes.slice();
const again=await searchFilms(first.opened.db,{q:'abyss',limit:25},{db:first.opened.db,removed:async()=>new Set(),options:{workBound:200,setMax:500}});
const shown=body=>(body.items||[]).map(item=>[item.filmId??null,item.titleState??null,item.title?.value??null,item.originalTitle??null]);
assert.ok(shown(onePage.body).some(row=>row[0]));
assert.deepEqual(shown(again.body),shown(onePage.body));
assert.deepEqual(shown(onePage.body)[0],['film:tmdb:1','title_missing',null,'Abyss']);
const personInventory=shape=>shape.includes("sqlite_master")&&shape.includes('film_person_authority');
const searchInventory=shape=>shape.includes('sqlite_master')&&!personInventory(shape);
assert.equal(pageOne.filter(personInventory).length,0,pageOne.filter(shape=>shape.includes('sqlite_master')).join('\n'));
assert.equal(pageOne.filter(searchInventory).length,0,pageOne.filter(shape=>shape.includes('sqlite_master')).join('\n'));
assert.equal(pageOne.filter(shape=>shape.startsWith('SELECT version FROM schema_contract')).length,1);
assert.ok(pageOne.filter(shape=>shape.startsWith('SELECT (SELECT COUNT(*) FROM film_person_authority')).length>=2);
const injected=pageShapes();
await searchFilms(injected.opened.db,{q:'abyss',limit:25},{db:injected.opened.db,removed:async()=>new Set(),authority:async()=>({state:'open',generation:2}),options:{workBound:200,setMax:500}});
assert.equal(injected.shapes.filter(personInventory).length,0);
let fenceN=0;
async function refuses(sql,check){
 const dbFile=path.join(root,'fence-'+(fenceN+=1)+'.sqlite');
 fs.copyFileSync(file,dbFile);
 let markers=0;
 let applied=null;
 const opened=openServingDb({budget:createBudget(SERVING_CAPS),send:async(sqlText,params)=>{
  const rendered=renderSql(sqlText,params||[]);
  const result=sqliteSync(['-json','-bail',dbFile],{input:'PRAGMA foreign_keys=ON;\n'+rendered+';',encoding:'utf8'});
  if(result.status!==0)throw Object.assign(new Error('sqlite'),{code:'provider_dispatch'});
  const rows=result.stdout.trim()?JSON.parse(result.stdout):[];
  const shape=sqlText.replace(/\s+/g,' ');
  if(shape.startsWith('SELECT (SELECT COUNT(*) FROM film_person_authority')){
   markers+=1;
   if(markers===1)applied=sqliteSync(['-bail',dbFile],{input:sql,encoding:'utf8'}).status;
  }
  return {results:rows,meta:{rows_read:rows.length,rows_written:0,duration:1}};
 }});
 let caught=null;
 try{await searchFilms(opened.db,{q:'abyss',limit:25},{db:opened.db,removed:async()=>new Set(),options:{workBound:200,setMax:500}});}
 catch(error){caught=error;}
 assert.equal(applied,0);
 assert.equal(caught&&caught.code,'unavailable');
 assert.equal(caught&&caught.reason,'film_search_title_unavailable');
 assert.ok(markers>=2);
 const after=sqliteSync(['-json','-bail',dbFile],{input:"SELECT a.cutover AS cutover,a.generation AS generation,c.ok AS ok,(SELECT COUNT(*) FROM film_person_baseline WHERE id=1) AS baseline FROM film_person_authority a, film_person_cas c WHERE a.id=1 AND c.id=1;",encoding:'utf8'});
 assert.equal(after.status,0,String(after.stderr).slice(0,200));
 check(JSON.parse(after.stdout)[0]);
}
await refuses("UPDATE film_person_authority SET cutover='held', generation=generation+1 WHERE id=1;",row=>{
 assert.equal(row.cutover,'held');
 assert.equal(row.generation,3);
});
await refuses("UPDATE film_person_authority SET cutover='held', generation=generation+1 WHERE id=1; UPDATE film_person_authority SET cutover='open', generation=generation+1 WHERE id=1;",row=>{
 assert.equal(row.cutover,'open');
 assert.equal(row.generation,4);
});
await refuses("DELETE FROM film_person_baseline WHERE id=1;",row=>assert.equal(row.baseline,0));
const crossed=await runMeasurement({send,samples:{name:[],gram:[],token:[]},budget:createBudget({...SERVING_CAPS,rowsReadProviderTotal:3})});
assert.equal(crossed.status,'STOP');
assert.ok(['cap_provider_rows','cap_provider_rows_exceeded'].includes(crossed.stop.code),crossed.stop.code);
assert.ok(crossed.rowsReadMeasured>=3);
assert.equal(crossed.shapes.reduce((sum,row)=>sum+row.providerRows,0),crossed.rowsReadMeasured);
assert.equal(crossed.shapes.reduce((sum,row)=>sum+row.attempted,0),crossed.sends);
const sampled=openServingDb({budget:createBudget(SERVING_CAPS),send});
const before=sampled.entries.length;
const taken=await collectSamples(sampled.db);
const sampleSends=sampled.entries.length-before;
assert.deepEqual(taken.gram.map(row=>row.term),['aaa','abb','aby']);
assert.ok(sampleSends<=48);
assert.ok(sampleSends>=taken.gram.length*2);
const wide=Array.from({length:30},(_,i)=>`('name','abyss','film:tmdb:${i+30}',0,1)`).join(',');
assert.equal(sqliteSync(['-bail',file],{input:'INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES '+wide+';',encoding:'utf8'}).status,0);
const tokenPage=await runMeasurement({send,samples:{name:[],gram:[],token:[{term:'ab',count:1}]}});
const tokens=tokenPage.classes.find(item=>item.classId==='short_tokens');
assert.equal(tokens.pages.length,3);
assert.equal(tokens.pages[0].witnesses.includes('token'),false);
assert.equal(tokens.pages[1].witnesses.includes('token'),false);
assert.equal(tokens.pages[2].witnesses.includes('token'),true);
assert.equal(tokens.incomplete,false);
const more=Array.from({length:25},(_,i)=>`('name','abyss','film:tmdb:${i+60}',0,1)`).join(',');
assert.equal(sqliteSync(['-bail',file],{input:'INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES '+more+';',encoding:'utf8'}).status,0);
const noToken=await runMeasurement({send,samples:{name:[],gram:[],token:[{term:'ab',count:1}]}});
const blocked=noToken.classes.find(item=>item.classId==='short_tokens');
assert.equal(blocked.pages.length,3);
assert.equal(blocked.pages.every(page=>page.witnesses.includes('token')),false);
assert.equal(blocked.incomplete,true);
const emptyRange=await selectDenseGram(openServingDb({budget:createBudget(SERVING_CAPS),send}).db,{low:'q',high:'r',sendsBudget:2});
assert.equal(emptyRange.term,null);
assert.equal(emptyRange.reason,'no_sample');
const spent=await selectDenseGram(openServingDb({budget:createBudget(SERVING_CAPS),send}).db,{low:'a',high:'b',sendsBudget:1});
assert.equal(spent.term,null);
assert.equal(spent.reason,'budget');
const beforeSeed=await runCompletion({send});
assert.equal(beforeSeed.status,'INCOMPLETE');
assert.equal(beforeSeed.classes.find(item=>item.classId==='substring_dense').reason,'no_sample');
assert.equal(beforeSeed.classes.find(item=>item.classId==='short_tokens').reason,'no_sample');
assert.ok(beforeSeed.classes.every(item=>item.inputSends>=1));
assert.equal(JSON.stringify(beforeSeed.completion).includes('film:'),false);
const indexed=[];
for(let id=1;id<=501;id+=1){
 const built=buildFilmSearchRows({filmId:'film:tmdb:'+id,displayTitle:'zz nabokov qn '+id});
 for(const term of built.terms)indexed.push(`('${term.kind}','${term.term}','${term.filmId}',${term.nameId},${term.srcMask})`);
}
assert.equal(sqliteSync(['-bail',file],{input:'INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES '+indexed.join(',')+';',encoding:'utf8'}).status,0);
const completed=await runCompletion({send});
assert.equal(completed.status,'PASS');
assert.equal(completed.classes.map(item=>item.classId).join(','),'substring_dense,short_tokens');
const denseClass=completed.classes.find(item=>item.classId==='substring_dense');
const shortClass=completed.classes.find(item=>item.classId==='short_tokens');
assert.equal(denseClass.incomplete,false);
assert.equal(denseClass.pages[0].observed,true);
assert.equal(denseClass.pages[0].witnesses.includes('gram'),true);
const laterGram=[
 {observed:completionObserved({id:'substring_dense'},0,[{witness:'prefix'}],{work:{plan:'relevance'}})},
 {observed:completionObserved({id:'substring_dense'},1,[{witness:'gram'}],{work:{plan:'relevance'}})},
];
assert.equal(laterGram[1].observed,false);
assert.equal(laterGram.some(page=>page.observed),false);
assert.ok(denseClass.pages[0].items>=1);
assert.equal(shortClass.incomplete,false);
assert.equal(shortClass.pages.some(page=>page.witnesses.includes('token')&&page.items>=1),true);
assert.equal(completed.completion.dense.selected,true);
assert.ok(completed.completion.dense.count>=501);
assert.equal(completed.completion.dense.reason,null);
assert.equal(completed.completion.short.selected,true);
assert.ok(completed.completion.short.exactCount+completed.completion.short.prefixCount<=49);
assert.equal(JSON.stringify(completed.completion).includes('nab'),false);
assert.equal(JSON.stringify(completed.completion).includes('film:'),false);
const selectorShapes=new Set([EXACT_NAME_COUNT_SQL,NAME_PREFIX_COUNT_SQL,TOKEN_POSTING_SQL,NAME_COMPETITOR_SQL].map(sql=>sql.replace(/\s+/g,' ')));
const selectorPlans=plans.filter(item=>selectorShapes.has(item.shape));
assert.equal(selectorPlans.length,4);
assert.ok(selectorPlans.every(item=>item.plan.includes('SEARCH')&&item.plan.includes('film_search_term')));
const completionHttp=sqliteHttp();
const throughAdapter=await runAgainstAdapter(completionHttp.http,{completion:true});
assert.equal(throughAdapter.status,'PASS');
assert.ok(throughAdapter.classes.every(item=>item.pages.some(page=>page.items>=1)));
assert.equal(JSON.stringify(throughAdapter.completion).includes('nab'),false);
const wrongIdentity=await runAgainstAdapter(adapter((url,init)=>{
 if(init.method==='GET')return {success:true,result:{uuid:PRODUCTION_DATABASE,name:'other'}};
 throw new Error('completion must not send after a bad identity');
}),{completion:true});
assert.equal(wrongIdentity.status,'STOP');
assert.equal(wrongIdentity.stop.code,'identity');
assert.equal(wrongIdentity.sends,0);
const completionCap=await runCompletion({send:async(sql,params)=>{const answer=await send(sql,params);return {...answer,meta:{...answer.meta,rows_read:10}};},budget:createBudget({...SERVING_CAPS,rowsReadProviderTotal:1})});
assert.equal(completionCap.status,'STOP');
assert.equal(completionCap.stop.code,'cap_provider_rows_exceeded');
assert.equal(completionCap.shapes.reduce((sum,row)=>sum+row.providerRows,0),completionCap.rowsReadMeasured);
assert.equal(completionCap.sends,1);
assert.equal(completionCap.completion.dense.selected,false);
assert.equal(JSON.stringify(completionCap.completion).includes('film:'),false);
const refusedCompletion=spawnSync(process.execPath,[path.resolve('scripts/film-search-serving-harness.mjs'),'complete'],{encoding:'utf8'});
assert.equal(refusedCompletion.status,2);
assert.match(refusedCompletion.stderr,/confirm-go/);
const listed=[];
for(let id=1;id<=501;id+=1){
 const built=buildFilmSearchRows({filmId:'film:tmdb:'+id,displayTitle:'zz listing '+id,aliases:['the picture '+id]});
 for(const term of built.terms)if(term.kind==='gram'&&(term.term==='the'||term.term==='ing')||term.kind==='name')listed.push(`('${term.kind}','${term.term.replace(/'/g,"''")}','${term.filmId}',${term.nameId},${term.srcMask})`);
}
assert.equal(sqliteSync(['-bail',file],{input:'INSERT OR IGNORE INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES '+listed.join(',')+';',encoding:'utf8'}).status,0);
const prefixOnly=await selectDenseByShortlist(openServingDb({budget:createBudget(SERVING_CAPS),send}).db,{terms:['the']});
assert.equal(prefixOnly.term,null);
assert.equal(prefixOnly.reason,'no_sample');
const room=Array.from({length:10},(_,i)=>`('name','ing tail ${i}','film:tmdb:${i+1}',2,1)`).join(',');
const ionNames=Array.from({length:25},(_,i)=>`('name','ion word ${i}','film:tmdb:${i+1}',3,1)`).join(',');
const ionGrams=Array.from({length:501},(_,i)=>`('gram','ion','film:tmdb:${i+1}',0,1)`).join(',');
assert.equal(sqliteSync(['-bail',file],{input:'INSERT OR IGNORE INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES '+room+','+ionNames+','+ionGrams+';',encoding:'utf8'}).status,0);
const tooMany=await selectDenseByShortlist(openServingDb({budget:createBudget(SERVING_CAPS),send}).db,{terms:['ion']});
assert.equal(tooMany.term,null);
assert.equal(tooMany.reason,'no_sample');
const densePick=await selectDenseByShortlist(openServingDb({budget:createBudget(SERVING_CAPS),send}).db,{terms:['the','ing']});
assert.equal(densePick.term,'ing');
assert.ok(densePick.count>=501);
assert.ok(densePick.exactCount+densePick.prefixCount>0);
assert.ok(densePick.exactCount+densePick.prefixCount<=24);
const denseRun=await runDense({send});
assert.equal(denseRun.classes.map(item=>item.classId).join(','),'substring_dense');
assert.equal(denseRun.status,'PASS');
assert.equal(denseRun.classes[0].pages[0].observed,true);
assert.equal(denseRun.classes[0].pages[0].witnesses.includes('gram'),true);
assert.ok(denseRun.classes[0].pages[0].items>=1);
assert.equal(JSON.stringify(denseRun.completion).includes('ing'),false);
assert.equal(JSON.stringify(denseRun.completion).includes('film:'),false);
const refusedDense=spawnSync(process.execPath,[path.resolve('scripts/film-search-serving-harness.mjs'),'dense'],{encoding:'utf8'});
assert.equal(refusedDense.status,2);
assert.match(refusedDense.stderr,/confirm-go/);
fs.rmSync(root,{recursive:true,force:true});
