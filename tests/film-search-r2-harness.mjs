// AIR-899: offline proof of the R2 operator package (scripts/film-search-r2-harness.mjs).
// Covers P1.1a–P1.3a plus residual P1.1b/P1.2b: adapter-injected runShadowLifecycle, CLI `run`,
// sticky STOP latch (serial critical section + Promise.all one-send), distinctFilmPostings label,
// loadExports expectedShadow gate, schema pin v73 + per-table counts.
// No production, D1, R2, route or flag access.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';
import * as Search from '../src/domain/film-search.js';
import * as Harness from '../scripts/film-search-r2-harness.mjs';
import {nonFunctional} from './suite-gate.mjs';

const SCRIPT=path.resolve('scripts/film-search-r2-harness.mjs');
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const lit=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const inline=({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>lit(params[i++]));};
const T='2026-12-12T00:00:00.000Z';

assert.equal(Harness.classesDigest(),Harness.CLASSES_DIGEST,'hard-pinned digest matches classesDigest()');
assert.equal(Harness.QUERY_CLASSES.length,8);
assert.equal(Harness.SCHEMA_PIN,75);
assert.equal(Harness.DEFAULT_OPTIONS.workBound,Reader.FILM_SEARCH_WORK_BOUND);
assert.equal(Harness.DEFAULT_OPTIONS.setMax,Reader.FILM_SEARCH_SET_MAX);
assert.ok(Harness.EXPORT_TABLES.some(t=>t.id==='owner_review_authority'));
assert.equal(Harness.EXPORT_TABLES.find(t=>t.id==='film_external_id').orderBy,'film_id, scheme, value');
assert.equal(Harness.EXPORT_TABLES.find(t=>t.id==='film_localization_source').orderBy,'film_id, source');

// Keyset AND vs double-WHERE for filtered owner_review_entry.
{
 const table=Harness.EXPORT_TABLES.find(t=>t.id==='owner_review_entry_film');
 const page1=Harness.renderKeyset(table,null,2);
 const page2=Harness.renderKeyset(table,['film','k1'],2);
 assert.match(page1,/WHERE kind = 'film'/);
 assert.match(page2,/WHERE kind = 'film' AND/);
 assert.doesNotMatch(page2,/\bWHERE\b.*\bWHERE\b/i);
}

// loadExports refuses without expectedShadow (identity gate before any write).
{
 await assert.rejects(
  ()=>Harness.loadExports({readOnly:false,describe:async()=>({})},{},Harness.createBudget()),
  e=>e.code==='configuration',
 );
}

// Sticky STOP: Promise.all sibling cannot send after first response overruns; latch survives swallow.
{
 const budget=Harness.createBudget({...Harness.R2_CAPS,rowsReadProviderTotal:5});
 let sends=0;
 const db=Harness.createReadOnlyTraversalDb({
  budget,
  async sendQuery(){
   sends+=1;
   return {results:[{a:1},{b:2},{c:3}],meta:{rows_read:6,rows_written:0,duration:1}};
  },
 });
 const settled=await Promise.allSettled([
  db.prepare('SELECT 1').bind().all(),
  db.prepare('SELECT 2').bind().all(),
 ]);
 assert.equal(sends,1,'exactly one provider send under sticky STOP');
 assert.ok(budget.stop,'budget.stop latched');
 assert.ok(settled.every(item=>item.status==='rejected'));
 // Collaborator swallows the first STOP; follow-up must still refuse before send.
 try{await db.prepare('SELECT 3').bind().all();}catch{/* swallowed */}
 let followSends=sends;
 try{await db.prepare('SELECT 4').bind().all();}
 catch(error){assert.equal(error,budget.stop);}
 assert.equal(sends,followSends,'no additional send after latched STOP');
}

// CLI: classes + plan + run + prove (adapter fencing + full offline lifecycle + sticky STOP).
{
 const classes=spawnSync(process.execPath,[SCRIPT,'classes'],{encoding:'utf8'});
 assert.equal(classes.status,0,classes.stderr);
 const emitted=JSON.parse(classes.stdout);
 assert.equal(emitted.notAGo,true);
 assert.equal(emitted.classesDigest,Harness.CLASSES_DIGEST);
 assert.ok(emitted.exportTables.includes('owner_review_authority'));
 assert.ok(emitted.exportTables.includes('film_redirect'));

 const plan=spawnSync(process.execPath,[SCRIPT,'plan'],{encoding:'utf8'});
 assert.equal(plan.status,0,plan.stderr);
 const planned=JSON.parse(plan.stdout);
 assert.equal(planned.notAGo,true);
 assert.equal(planned.schemaPin,75);
 assert.ok(planned.lifecycle.includes('index-image-consistency'));
 assert.ok(planned.lifecycle.includes('canonical-displayTitles'));
 assert.ok(planned.lifecycle.some(step=>/assertShadowWritable/.test(step)));
 assert.ok(planned.lifecycle.some(step=>/keyset-paged-catalog-reads/.test(step)));
 assert.ok(planned.lifecycle.some(step=>/retain-sanitized-parity/.test(step)));
 assert.match(planned.productionMigrationOperator,/NOT used/);
 assert.match(planned.orchestrator,/runShadowLifecycle/);

 const run=spawnSync(process.execPath,[SCRIPT,'run'],{encoding:'utf8'});
 assert.equal(run.status,0,run.stderr);
 const operator=JSON.parse(run.stdout);
 assert.equal(operator.notAGo,true);
 assert.equal(operator.orchestrator,'runShadowLifecycle');
 assert.ok(operator.commands.some(line=>/runShadowLifecycle/.test(line)));
 assert.ok(operator.stickyStop);

 await nonFunctional('film-search-r2-harness-prove',async()=>{
 const prove=spawnSync(process.execPath,[SCRIPT,'prove'],{encoding:'utf8',timeout:300000});
 assert.equal(prove.status,0,prove.stderr+prove.stdout);
 const proved=JSON.parse(prove.stdout);
 assert.equal(proved.ok,true);
 assert.equal(proved.classesDigest,Harness.CLASSES_DIGEST);
 assert.equal(proved.stickyStop?.sends,1);
 assert.equal(proved.lifecycle?.ok,true);
 assert.equal(proved.lifecycle.schemaPin,75);
 assert.ok(Object.values(proved.lifecycle.exportPages).some(n=>n>1),'lifecycle export spanned >1 page');
 assert.equal(proved.lifecycle.ownerMarker.generation,7);
 assert.equal(proved.lifecycle.ownerMarker.writes,'held');
 assert.equal(proved.lifecycle.classes.length,8);
 assert.equal(proved.lifecycle.indexImage.ok,true);
 assert.ok(proved.lifecycle.tableCounts?.film?.exported>0);
 assert.equal(proved.lifecycle.tableCounts.film.exported,proved.lifecycle.tableCounts.film.loaded);
 // P1.1c: measurement delivery — per-class parity/work/provider + export/load budget retained.
 const sample=proved.lifecycle.classes[0];
 assert.equal(sample.parity?.ok,true,'class parity retained');
 assert.ok(sample.work?.readerTotals,'class reader work retained');
 assert.ok(Number.isFinite(sample.work.readerTotals.driverRows));
 assert.ok(Number.isFinite(sample.work.readerTotals.probeStatements));
 assert.ok(Number.isFinite(sample.work.readerTotals.hydrationStatements));
 assert.ok(Number.isFinite(sample.work.readerTotals.latencyMs));
 assert.ok(sample.work.perPage?.every(p=>typeof p.plan==='string'&&p.plan),'per-page plan retained');
 assert.ok(sample.provider&&Number.isFinite(sample.provider.rowsReadProvider),'per-class provider delta retained');
 assert.equal('filmId' in (sample.witness||{}),false,'sanitized witness has no filmId');
 assert.ok(proved.lifecycle.catalogReadPages?.film_search_term>1,'term table spanned >1 keyset page under pageRows=2');
 assert.ok(Number.isFinite(proved.lifecycle.budget.exportRowsRead),'export rows_read in budget');
 assert.ok(Number.isFinite(proved.lifecycle.budget.exportMs),'export duration in budget');
 assert.ok(Number.isFinite(proved.lifecycle.budget.loadRowsWritten),'load rows_written in budget');
 assert.ok(proved.lifecycle.phases?.export&&proved.lifecycle.phases?.load);
 });
}

// Bounded keyset post-load read (no unbounded SELECT).
{
 const budget=Harness.createBudget();
 let pages=0;
 const rows=Array.from({length:5},(_,i)=>({id:'r'+i,v:i}));
 const fetched=await Harness.readAllKeyset(async(sql)=>{
  pages+=1;
  assert.match(sql,/ORDER BY id LIMIT 2/);
  if(pages===1){assert.doesNotMatch(sql,/\bWHERE\b/);return rows.slice(0,2);}
  if(pages===2){assert.match(sql,/WHERE \(id\) > \('r1'\)/);return rows.slice(2,4);}
  assert.match(sql,/WHERE \(id\) > \('r3'\)/);return rows.slice(4);
 },{sql:'SELECT id, v FROM t',orderBy:'id',pageRows:2});
 assert.equal(fetched.pages,3);
 assert.equal(fetched.rows.length,5);
}

// Dormancy: operator module only.
{
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('film-search-r2-harness'),'not bundled');
 assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('film-search-r2-harness'),'Worker entry does not name it');
}

// Fail-closed work / caps / provider meta / terminal overrun.
{
 assert.throws(()=>Harness.validatePageWork({}),e=>e.code==='work_missing');
 assert.throws(()=>Harness.validatePageWork({work:{plan:'walk'}}),e=>e.code==='work_field_invalid');
 assert.throws(()=>Harness.assertProviderMeta({rows_read:1,rows_written:0}),e=>e.code==='provider_meta_invalid');
 assert.throws(()=>Harness.assertProviderMeta({rows_read:1,rows_written:2,duration:1}),e=>e.code==='provider_wrote_rows');
 const budget=Harness.createBudget({...Harness.R2_CAPS,pagesTotal:1,rowsReadProviderTotal:5,msWallTotal:60_000});
 budget.pagesTotal=1;
 assert.throws(()=>Harness.holdpointBeforeRequest(budget,{kind:'traversal'}),e=>e.code==='cap_pages_total');
 const budget2=Harness.createBudget({...Harness.R2_CAPS,rowsReadProviderTotal:10});
 budget2.rowsReadProvider=10;
 assert.throws(()=>Harness.holdpointBeforeRequest(budget2,{kind:'export',rowsHint:0}),e=>e.code==='cap_provider_rows');
 // Terminal overrun after last response (no subsequent holdpoint).
 const overrun=Harness.createBudget({...Harness.R2_CAPS,rowsReadProviderTotal:5});
 assert.throws(()=>Harness.recordProviderMeta(overrun,{rows_read:6,rows_written:0,duration:1}),e=>e.code==='cap_provider_rows_exceeded');
 assert.throws(()=>Harness.dropShadowGuard({
  described:{uuid:Harness.PRODUCTION_TARGET.uuid,name:Harness.PRODUCTION_TARGET.name},
  expectedUuid:'11111111-2222-4333-8444-555555555555',
  expectedName:Harness.SHADOW_NAME,
 }),e=>e.code==='drop_production');
 assert.throws(()=>Harness.holdpointBeforeRequest(Harness.createBudget({...Harness.R2_CAPS,loadBatchStatements:2}),{kind:'load',statementsHint:3,bytesHint:10}),e=>e.code==='cap_load_batch');
}

// Shared-budget fixture traversal (tiny + defaults) with catalog-fact oracle.
const films=new Map();
const add=(id,f)=>films.set(id,{displayTitle:null,originalTitle:null,aliases:[],year:2000,runtime:100,genres:['Drama'],watch:false,...f});
for(let i=0;i<40;i+=1)add('film:n'+String(i).padStart(2,'0'),{displayTitle:`Night number ${i}`,watch:i%10===0});
add('film:rare',{displayTitle:'Zephyrine rare'});
add('film:fog',{displayTitle:'Fog'});
add('film:fogcity',{displayTitle:'Fog City'});
add('film:prefixy',{displayTitle:'Prefixy Unique'});
for(let i=0;i<12;i+=1)add('film:mid'+String(i).padStart(2,'0'),{displayTitle:`Alpha xqzmid${i} omega`});
add('film:raregram',{displayTitle:'Beta qzzunique gamma'});
add('film:short',{displayTitle:'Ax By Cd'});
add('film:ab',{displayTitle:'Onlyexact'});

const file=migrated(Harness.SCHEMA_PIN);
let script='';
for(const [id,film] of films){
 script+=`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${lit(id)},1,${lit(film.originalTitle)},'${T}');\n`;
 if(film.year!=null)script+=`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES (${lit(id)},1,${lit(film.year)},${lit(film.runtime)},NULL,NULL,NULL,${lit(JSON.stringify(film.genres||[]))},NULL,'{}',NULL,NULL,'${T}');\n`;
 if(film.watch)script+=`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${lit(id)},'${T}');\n`;
 const rows=Index.buildFilmSearchRows({filmId:id,displayTitle:film.displayTitle,originalTitle:film.originalTitle,aliases:film.aliases});
 for(const statement of Index.planFilmSearchReplace(rows))script+=inline(statement)+';\n';
}
exec(file,script);

const accounting=[];
const budget=Harness.createBudget();
const standin=d1Standin(file);
const db=Harness.createReadOnlyTraversalDb({
 budget,
 accounting,
 async sendQuery(sql,params){
  const bound=standin.prepare(sql).bind(...(params||[]));
  const all=await bound.all();
  return {results:all.results,meta:{rows_read:all.results.length,rows_written:0,duration:1}};
 },
});
assert.throws(()=>db.prepare('DELETE FROM film'),/read-only SELECT/);
await assert.rejects(()=>db.prepare('SELECT 1').bind().run(),e=>e.code==='read_only_traversal');

const env={DB:db};
const titleMap=new Map([...films].map(([id,film])=>[id,{value:film.displayTitle,tier:'automatic',source:null,held:[],rejected:[]}]));
const deps={
 removed:async()=>new Set(), // ADR 0311: this database holds only the search tables
 authority:async()=>({state:'open',generation:1}),
 identity:async()=>({verdict:'absent',reason:'no_such_id',http:404}),
 displayTitles:async ids=>({titles:new Map(ids.map(id=>[id,titleMap.get(id)||{value:null,tier:'none',source:null,held:[],rejected:[]}])),resolverVersion:'r2-harness-fixture'}),
 now:()=>Date.now(),
};

const catalog=Harness.catalogFromRows({
 films:[...films].map(([id,film])=>({id,original_title:film.originalTitle})),
 aliases:[],
 metadata:[...films].map(([id,film])=>({film_id:id,year:film.year,runtime:film.runtime,genres_json:JSON.stringify(film.genres)})),
 watchlist:[...films].filter(([,f])=>f.watch).map(([id])=>({film_id:id})),
 displayTitles:new Map([...films].map(([id,film])=>[id,film.displayTitle])),
});
assert.equal(catalog.size,films.size);

const derived=Harness.deriveClassQueries(catalog);
assert.equal(derived.exact_name.witness.tier,1);
assert.equal(derived.prefix_name.witness.tier,2);
assert.equal(derived.substring_rare.witness.interior,true);
assert.equal(derived.substring_rare.witness.bestTier,3);
assert.equal(derived.substring_rare.witness.driver,'gram');
assert.equal(derived.substring_dense.witness.driver,'gram');
assert.ok(derived.substring_dense.witness.films>=derived.substring_rare.witness.films);
assert.ok(Number.isInteger(derived.substring_dense.witness.distinctFilmPostings),'postings labelled as DISTINCT Films, not raw term rows');
assert.equal(derived.short_tokens.witness.tier,3);
assert.equal(derived.short_tokens.witness.driver,'token');
assert.ok(derived.short_tokens.witness.tokens.every(t=>Array.from(t).length<3));
{
 assert.equal(Search.parseFilmSearchQuery(derived.short_tokens.q).tokens.length,2);
 assert.ok(![...catalog.values()].some(film=>film.names.some(n=>n.text===Search.normalizeFilmSearchText(derived.short_tokens.q))),'short token query is not an exact name');
 for(const key of ['substring_rare','substring_dense']){
  const q=derived[key].q;
  assert.equal(Array.from(q).length,3,'gram is three code points');
  assert.ok(!q.includes(' '),'gram has no spaces');
  const hits=[...catalog.values()].filter(film=>film.names.some(n=>n.text.includes(q)));
  assert.ok(hits.length>=1,key+' matches something');
  assert.ok(hits.some(film=>film.names.some(n=>{
   const points=Array.from(n.text);
   for(let i=1;i+3<=points.length;i+=1)if(points.slice(i,i+3).join('')===q)return true;
   return false;
  })),key+' has an interior code-point hit');
 }
}

const tiny={workBound:8,setMax:5};
let sawEmpty=false;
for(const klass of Harness.QUERY_CLASSES){
 const result=await Harness.runClass(env,klass,derived,{deps,options:tiny,budget,catalog});
 assert.equal(result.parity.ok,true,klass.id);
 assert.equal(result.parity.unique,true,klass.id);
 assert.ok(result.pages>=1,klass.id);
 assert.ok(Number.isInteger(result.work.readerTotals.driverRows),klass.id);
 assert.ok(budget.rowsReadProvider>0,'provider rows accumulated on shared budget');
 if(result.emptyContinuations>0)sawEmpty=true;
}
assert.equal(sawEmpty,true,'at least one class produced an empty continuation under tiny workBound');

// Default options on a representative set/walk class (same shared budget).
{
 const browse=Harness.QUERY_CLASSES.find(c=>c.id==='browse');
 const exact=Harness.QUERY_CLASSES.find(c=>c.id==='exact_name');
 const dense=Harness.QUERY_CLASSES.find(c=>c.id==='substring_dense');
 for(const klass of [browse,exact,dense]){
  const result=await Harness.runClass(env,klass,derived,{deps,options:Harness.DEFAULT_OPTIONS,budget,catalog});
  assert.equal(result.parity.ok,true,'defaults '+klass.id);
  assert.ok(result.pages>=1,'defaults '+klass.id);
 }
}

// Cap rejection on the SAME shared budget instance the adapter already used.
{
 const shared=budget;
 const before=shared.pagesTotal;
 shared.caps={...shared.caps,pagesTotal:before};
 const klass=Harness.QUERY_CLASSES.find(c=>c.id==='browse');
 await assert.rejects(
  ()=>Harness.runClass(env,klass,derived,{deps,options:tiny,budget:shared,catalog}),
  e=>e.code==='cap_pages_total'||e.code==='cap_pages_total_exceeded'||e.code==='page_cap',
 );
}

// Invalid provider meta fails closed on the traversal path.
{
 const badBudget=Harness.createBudget();
 const badDb=Harness.createReadOnlyTraversalDb({
  budget:badBudget,
  async sendQuery(){return {results:[{ok:1}],meta:{rows_read:1,rows_written:0}};}
 });
 await assert.rejects(()=>badDb.prepare('SELECT 1').bind().all(),e=>e.code==='provider_meta_invalid');
}

// summarizePageWork fail-closed on missing work.
assert.throws(()=>Harness.summarizePageWork([{}]),e=>e.code==='work_missing');

// Typed unavailable domains stay refused (smoke) on a fresh budget (shared budget was capped above).
{
 const smokeBudget=Harness.createBudget();
 const smokeDb=Harness.createReadOnlyTraversalDb({
  budget:smokeBudget,
  async sendQuery(sql,params){
   const bound=standin.prepare(sql).bind(...(params||[]));
   const all=await bound.all();
   return {results:all.results,meta:{rows_read:all.results.length,rows_written:0,duration:1}};
  },
 });
 const response=await Reader.searchFilms({DB:smokeDb},{sort:'predicted_rating'},deps);
 assert.equal(response.http,200);
 assert.ok(response.body.unavailable?.some(item=>item.facet==='predicted_rating'));
 assert.equal(response.body.work.plan,'refused');
}

// Consistency helper.
assert.deepEqual(Harness.consistencyChecks({
 film:10,film_alias:0,film_redirect:0,film_search_term:20,film_search_sort:10,watchlist_film:1,film_metadata:10,
 film_search_sort_orphans:0,redirect_sources_still_films:0,
}),{ok:true,counts:{
 film:10,film_alias:0,film_redirect:0,film_search_term:20,film_search_sort:10,watchlist_film:1,film_metadata:10,
 film_search_sort_orphans:0,redirect_sources_still_films:0,
}});
assert.throws(()=>Harness.consistencyChecks({
 film:10,film_alias:0,film_redirect:0,film_search_term:20,film_search_sort:9,watchlist_film:1,film_metadata:10,
 film_search_sort_orphans:0,redirect_sources_still_films:0,
}),e=>e.code==='consistency_sort_coverage');

// Load pacing: fixed gap + pre-send soft duration trigger; waits never resend; STOP/wall checked around sleeps.
{
 let clock=0;const sleeps=[];
 const pacer=Harness.createLoadPacer({minGapMs:0,windowMs:10000,maxProviderMsPerWindow:2500},{now:()=>clock,sleep:async ms=>{sleeps.push(ms);clock+=ms;}});
 await pacer.beforeBatch();
 pacer.afterBatch(1500);clock+=100;
 await pacer.beforeBatch();
 assert.deepEqual(sleeps,[],'below soft trigger: no wait');
 pacer.afterBatch(1500);clock+=100;
 await pacer.beforeBatch();
 assert.deepEqual(sleeps,[9800],'soft trigger reached: wait until oldest entry leaves the window');
 assert.equal(pacer.stats.windowWaits,1);
 assert.equal(pacer.stats.maxWindowProviderMs,3000,'one batch may overshoot the soft trigger');
}
{
 // Cheap/zero-duration batches are still spaced by the fixed gap after each completed batch.
 let clock=0;const sleeps=[];
 const pacer=Harness.createLoadPacer(Harness.R2_LOAD_PACE,{now:()=>clock,sleep:async ms=>{sleeps.push(ms);clock+=ms;}});
 for(let i=0;i<4;i+=1){await pacer.beforeBatch(Harness.createBudget());pacer.afterBatch(0);clock+=20;}
 assert.deepEqual(sleeps,[280,280,280],'zero-duration batches wait minGapMs minus elapsed since completion');
 assert.equal(pacer.stats.gapWaits,3);
 assert.equal(pacer.stats.windowWaits,0);
}
for(const bad of [{minGapMs:300,windowMs:0,maxProviderMsPerWindow:1},{minGapMs:NaN,windowMs:10000,maxProviderMsPerWindow:2500},{minGapMs:300,windowMs:10000,maxProviderMsPerWindow:Infinity},{minGapMs:-1,windowMs:10000,maxProviderMsPerWindow:2500}]){
 assert.throws(()=>Harness.createLoadPacer(bad),e=>e.code==='configuration');
}
{
 // A wait that would outlast the remaining wall budget latches STOP before sleeping; no next send.
 const budget=Harness.createBudget();
 budget.startedAt=Date.now()-(budget.caps.msWallTotal-100);
 let clock=0;let slept=0;
 const pacer=Harness.createLoadPacer({minGapMs:300,windowMs:10000,maxProviderMsPerWindow:2500},{now:()=>clock,sleep:async ms=>{slept+=ms;clock+=ms;}});
 pacer.afterBatch(3000);
 await assert.rejects(()=>pacer.beforeBatch(budget),e=>e.code==='cap_wall_pace');
 assert.equal(slept,0);
 assert.equal(budget.stop?.code,'cap_wall_pace');
 await assert.rejects(()=>pacer.beforeBatch(budget),e=>e.code==='cap_wall_pace','sticky STOP refuses before any wait');
}
{
 // STOP latched during a sleep is observed after waking (no send).
 const budget=Harness.createBudget();
 let clock=0;
 const pacer=Harness.createLoadPacer(Harness.R2_LOAD_PACE,{now:()=>clock,sleep:async ms=>{clock+=ms;Harness.latchStop(budget,new Error('external stop'));}});
 pacer.afterBatch(0);
 await assert.rejects(()=>pacer.beforeBatch(budget),e=>e.code==='stop');
}
{
 const table={id:'film_alias'};
 const rows=Array.from({length:5},(_,i)=>({film_id:'f'+i,kind:'alt',value:'v'+i}));
 const budget=Harness.createBudget({...Harness.R2_CAPS,loadBatchStatements:2});
 let sends=0;const requests=[];
 const meta={rows_read:0,rows_written:1,duration:400};
 const adapter={readOnly:false,requests,db:{
  prepare:sql=>({bind:(...params)=>({sql,params})}),
  async batch(prepared){
   sends+=1;
   if(sends===2)throw Object.assign(new Error('D1 DB is overloaded.'),{code:'provider_write_refused',details:{status:429}});
   requests.push({metas:prepared.map(()=>meta)});
   return prepared.map(()=>({success:true,results:[],meta}));
  },
 }};
 let clock=0;
 const pacer=Harness.createLoadPacer(Harness.R2_LOAD_PACE,{now:()=>clock,sleep:async ms=>{clock+=ms;}});
 await assert.rejects(()=>Harness.loadTable(adapter,table,rows,budget,{pacer}),e=>{
  assert.equal(e.code,'load_refused');
  assert.deepEqual({table:e.details.table,batchIndex:e.details.batchIndex,attempted:e.details.attemptedStatements,acceptedBatches:e.details.acceptedBatches,acceptedStatements:e.details.acceptedStatements,tableStatements:e.details.tableStatements,status:e.details.providerStatus,reason:e.details.reason},
   {table:'film_alias',batchIndex:1,attempted:2,acceptedBatches:1,acceptedStatements:2,tableStatements:5,status:429,reason:'provider_429_resource_window'});
  assert.equal('providerMessage' in e.details,false,'raw provider message stays out of diagnostics');
  return true;
 });
 assert.equal(sends,2,'refused batch is not retried');
 assert.equal(budget.stop?.code,'load_refused','refusal latches sticky STOP');
 assert.throws(()=>Harness.holdpointBeforeRequest(budget,{kind:'load'}),e=>e.code==='load_refused');
}

// Owner marker: equality with the exported row, no generation threshold (R2 second attempt: production d1/1/open).
assert.deepEqual(Harness.assertOwnerMarker({mode:'d1',generation:1,writes:'open'},{id:1,mode:'d1',generation:1,mirror_generation:1,mirror_etag:null,writes:'open'}),{mode:'d1',generation:1,writes:'open'});
for(const [got,want] of [
 [{mode:'r2',generation:0,writes:'open'},{mode:'d1',generation:1,writes:'open'}],
 [{mode:'d1',generation:1,writes:'open'},{mode:'d1',generation:2,writes:'open'}],
 [{mode:'d1',generation:1,writes:'held'},{mode:'d1',generation:1,writes:'open'}],
 [{mode:'r2',generation:0,writes:'open'},{mode:'r2',generation:0,writes:'open'}],
 [null,{mode:'d1',generation:1,writes:'open'}],
 [{mode:'d1',generation:1,writes:'open'},undefined],
]){
 assert.throws(()=>Harness.assertOwnerMarker(got,want),e=>e.code==='owner_marker');
}

// Catalog title resolution uses the read model's chunk (80): complete ids, identical titles, bounded calls.
{
 const ids=Array.from({length:170},(_,i)=>'f'+String(i).padStart(3,'0'));
 const sizes=[];
 const model={CANONICAL_READ_CHUNK:80,CANONICAL_READ_MAX_IDS:200,async displayTitles(env,chunk){sizes.push(chunk.length);return {titles:new Map(chunk.map(id=>[id,{value:'t-'+id}]))};}};
 const budget=Harness.createBudget();
 const titles=await Harness.resolveCatalogTitles(model,{},ids,budget);
 assert.deepEqual(sizes,[80,80,10],'3 calls instead of 9 at the former 20-id chunk');
 assert.deepEqual([...titles.keys()],ids);
 assert.ok(ids.every(id=>titles.get(id)==='t-'+id));
 assert.deepEqual(budget.titleResolution,{total:170,chunks:3,ids:170,chunkSize:80});
 await assert.rejects(()=>Harness.resolveCatalogTitles({...model,CANONICAL_READ_CHUNK:500},{},ids),e=>e.code==='configuration');
 const stopped=Harness.createBudget();Harness.latchStop(stopped,new Error('x'));
 await assert.rejects(()=>Harness.resolveCatalogTitles(model,{},ids,stopped),e=>e.code==='stop');
 // Real read model on the offline v73 lifecycle: the 80-id chunk yields the same catalog, parity and index image
 // as the former 20-id chunk, with fewer title calls.
 const Model=await import('../src/canonical-read-model.js');
 assert.equal(Model.CANONICAL_READ_CHUNK,80);
 const runWith=async chunk=>{
  const calls=[];
  const ReadModel={...Model,CANONICAL_READ_CHUNK:chunk,async displayTitles(env,list){calls.push(list.length);return Model.displayTitles(env,list);}};
  const sourceFile=migrated(Harness.SCHEMA_PIN);
  Harness.seedR2LifecycleSource(text=>exec(sourceFile,text));
  const result=await Harness.runOfflineLifecycle({sourceDb:d1Standin(sourceFile),shadowDb:d1Standin(migrated(Harness.SCHEMA_PIN)),pageRows:2,ReadModel});
  const strip=r=>JSON.stringify({classes:r.classes.map(({provider,work,...rest})=>rest),indexImage:r.indexImage,tableCounts:r.tableCounts});
  return {calls,key:strip(result.lifecycle??result)};
 };
 const at20=await runWith(20),at80=await runWith(80);
 assert.equal(at80.key,at20.key,'same parity/index image/counts at 80 and 20');
 assert.ok(at80.calls.every(n=>n<=80)&&at80.calls.length<at20.calls.length,'fewer, bounded title calls');
}

// STOP observability: shape fingerprint without values; in-flight location, elapsed and error code survive the STOP.
{
 const a=Harness.sqlFingerprint("SELECT film_id FROM film_search_term WHERE term = 'secret title' AND kind = 2 LIMIT 501");
 const b=Harness.sqlFingerprint("select film_id  from film_search_term where term='other' and kind=7 limit 26");
 assert.equal(a,b,'same statement shape, different literals -> same fingerprint');
 assert.match(a,/^[0-9a-f]{16}$/);
 assert.notEqual(a,Harness.sqlFingerprint('SELECT id FROM film WHERE id = ?'));
 const budget=Harness.createBudget();
 budget.phase='traversal';budget.currentClass='exact_name';budget.currentPage=0;
 const db=Harness.createReadOnlyTraversalDb({budget,async sendQuery(){throw Object.assign(new Error('D1 request failed in transit; not retried'),{code:'provider_network'});}});
 await assert.rejects(()=>db.prepare("SELECT film_id FROM film_search_term WHERE term = 'secret title'").bind().all());
 const ctx=budget.stopContext;
 assert.deepEqual({phase:ctx.phase,classId:ctx.classId,page:ctx.page,binds:ctx.binds,errorCode:ctx.errorCode,fingerprint:ctx.fingerprint},
  {phase:'traversal',classId:'exact_name',page:0,binds:0,errorCode:'provider_network',fingerprint:Harness.sqlFingerprint("SELECT film_id FROM film_search_term WHERE term = 'x'")});
 assert.ok(Number.isFinite(ctx.elapsedMs)&&ctx.elapsedMs>=0);
 assert.equal(JSON.stringify(ctx).includes('secret'),false,'no literal values in the STOP context');
 assert.equal(budget.inFlight,null);
 assert.ok(budget.stop);
 await assert.rejects(()=>db.prepare('SELECT 1').bind().all());
 assert.equal(budget.stopContext,ctx,'first STOP context is kept');
}

// STOP context on internally-latched paths, controlled codes, operation labels and the sanitized hand-off.
{
 assert.equal(Harness.sqlOperation("SELECT name FROM sqlite_master WHERE type='table' AND name='x'"),'select:sqlite_master');
 assert.equal(Harness.sqlOperation('SELECT t.film_id FROM film_search_term t JOIN film_search_sort s ON s.film_id=t.film_id'),'select:film_search_term+film_search_sort');
 assert.equal(Harness.controlledCode('provider_meta_invalid'),'provider_meta_invalid');
 assert.equal(Harness.controlledCode('D1 DB is overloaded. secret'),'other');
 // Missing provider meta: recordProviderMeta latches internally; context is still the first, typed as response validation.
 {
  const budget=Harness.createBudget();budget.phase='traversal';budget.currentClass='browse';budget.currentPage=3;
  const db=Harness.createReadOnlyTraversalDb({budget,async sendQuery(){return {results:[],meta:{rows_read:1}};}});
  await assert.rejects(()=>db.prepare('SELECT id FROM film WHERE id = ?').bind('film:x').all(),e=>e.code==='provider_meta_invalid');
  assert.deepEqual({kind:budget.stopContext.kind,operation:budget.stopContext.operation,errorCode:budget.stopContext.errorCode,classId:budget.stopContext.classId,page:budget.stopContext.page,binds:budget.stopContext.binds},
   {kind:'response_validation',operation:'select:film',errorCode:'provider_meta_invalid',classId:'browse',page:3,binds:1});
  assert.equal(JSON.stringify(budget.stopContext).includes('film:x'),false);
 }
 // Cap refusal before send (holdpoint latches internally) -> pre_send_refusal; a queued refusal does not overwrite it.
 {
  const budget=Harness.createBudget({...Harness.R2_CAPS,rowsReadProviderTotal:1});
  budget.rowsReadProvider=1;budget.phase='titles';
  let sends=0;
  const db=Harness.createReadOnlyTraversalDb({budget,async sendQuery(){sends+=1;return {results:[],meta:{rows_read:0,rows_written:0,duration:1}};}});
  await assert.rejects(()=>db.prepare('SELECT id FROM film').bind().all());
  const first=budget.stopContext;
  assert.equal(first.kind,'pre_send_refusal');
  assert.equal(first.phase,'titles');
  assert.equal(sends,0);
  await assert.rejects(()=>db.prepare('SELECT 1 FROM film_alias').bind().all());
  assert.equal(budget.stopContext,first,'queued refusal keeps the first context');
 }
 // Phase-only fallback with no SQL to fingerprint, and the sanitized extraction.
 {
  const budget=Harness.createBudget();budget.phase='load';
  Harness.captureStopContext(budget,{kind:'phase_failure',errorCode:'load_refused'});
  Harness.latchStop(budget,Object.assign(new Error('raw provider text with values'),{code:'load_refused'}));
  const ev=Harness.extractStopEvidence(budget);
  assert.equal(ev.context.kind,'phase_failure');
  assert.equal(ev.context.phase,'load');
  assert.equal(ev.context.fingerprint,undefined);
  assert.equal(JSON.stringify(ev).includes('raw provider text'),false,'no raw message in the hand-off');
 }
 // End-to-end on the offline v73 rehearsal: typed reader failure, later-class STOP and load refusal hand-off.
 const runInjected=async({trap,batchTrap,indexMode='captured'})=>{
  const budget=Harness.createBudget();
  const sourceFile=migrated(Harness.SCHEMA_PIN);
  Harness.seedR2LifecycleSource(text=>exec(sourceFile,text));
  const real=d1Standin(migrated(Harness.SCHEMA_PIN));
  const failing={
   ...real,
   prepare(sql){
    const prepared=real.prepare(sql);
    return {...prepared,bind(...params){
     const bound=prepared.bind(...params);
     const fail=()=>{throw new Error('D1_ERROR: storage operation exceeded timeout');};
     const hit=()=>trap(budget,sql);
     return {...bound,first:async(...a)=>{if(hit())fail();return bound.first(...a);},all:async(...a)=>{if(hit())fail();return bound.all(...a);},run:(...a)=>bound.run(...a)};
    }};
   },
   batch:async(...a)=>{
    if(batchTrap?.(budget))throw Object.assign(new Error('D1 DB is overloaded. Too many resources queued.'),{details:{status:429}});
    return real.batch(...a);
   },
  };
  await assert.rejects(()=>Harness.runOfflineLifecycle({sourceDb:d1Standin(sourceFile),shadowDb:failing,pageRows:2,budget,indexMode}));
  return Harness.extractStopEvidence(budget);
 };
 {
  const ev=await runInjected({trap:(b,sql)=>b.phase==='traversal'&&/INDEXED BY film_search_term_by_film/i.test(sql)});
  assert.deepEqual({phase:ev.context.phase,classId:ev.context.classId,page:ev.context.page,operation:ev.context.operation,kind:ev.context.kind,readerReason:ev.context.readerReason},
   {phase:'traversal',classId:'exact_name',page:0,operation:'select:film_search_term+film_search_sort',kind:'in_flight',readerReason:'film_search_unavailable'});
  assert.deepEqual(ev.completedClasses,[]);
  assert.equal(ev.load,null);
  assert.equal(ev.titleResolution.ids,ev.titleResolution.total);
 }
 {
  const ev=await runInjected({trap:(b,sql)=>b.phase==='traversal'&&b.completedClasses?.length>=1&&b.currentPage>=1&&/INDEXED BY film_search_term_by_film/i.test(sql)});
  assert.equal(ev.completedClasses.length>=1,true);
  const done=ev.completedClasses[0];
  assert.equal(done.id,'exact_name');
  assert.ok(done.work&&Array.isArray(done.work.perPage),'completed class keeps sanitized work');
  assert.ok(done.provider&&Number.isFinite(done.provider.requests),'completed class keeps provider deltas');
  assert.ok(Number.isFinite(done.firstPageMs));
  assert.equal(ev.context.readerReason,'film_search_unavailable');
  assert.ok(ev.context.page>=1,'later-page STOP');
  assert.equal(ev.current.classId,ev.context.classId);
  assert.ok(Number.isFinite(ev.current.firstPageMs),'current class keeps its first-page time');
  assert.equal(JSON.stringify(ev.completedClasses).includes('film:'),false);
 }
 {
  let batches=0;
  const ev=await runInjected({trap:()=>false,batchTrap:b=>b.phase==='load'&&++batches===2});
  assert.equal(ev.stop.code,'load_refused');
  assert.equal(ev.context.phase,'load');
  assert.deepEqual({reason:ev.load.reason,providerStatus:ev.load.providerStatus},{reason:'provider_429_resource_window',providerStatus:429});
  assert.ok(Number.isInteger(ev.load.batchIndex)&&ev.load.batchIndex===ev.load.acceptedBatches);
  assert.ok(Number.isInteger(ev.load.acceptedStatements)&&ev.load.tableStatements>=ev.load.attemptedStatements);
  assert.ok(ev.load.attemptedStatements>0&&ev.load.attemptedBytes>0&&typeof ev.load.table==='string');
  assert.equal(JSON.stringify(ev).includes('overloaded'),false);
 }
 {
  const ev=await runInjected({indexMode:'rebuild',trap:(b,sql)=>b.phase==='traversal'&&/INDEXED BY film_search_term_by_film/i.test(sql)});
  assert.equal(ev.context.phase,'traversal');
  assert.equal(ev.context.readerReason,'film_search_unavailable');
  assert.equal(ev.writerIntegrity.status,'captured_match');
 }
}

// termSetDifference: same cardinality but different sets, both directions, overlapping Films, Film absent from the catalog.
{
 const k=(kind,term,film,name=0)=>[kind,term,film,String(name)].join('\u0001');
 const expected=new Set([k('name','a','film:1'),k('gram','abc','film:1'),k('token','x','film:2'),k('gram','zzz','film:3')]);
 const actual=new Set([k('name','a','film:1'),k('gram','abd','film:1'),k('token','y','film:2'),k('gram','qqq','film:9')]);
 const catalog=new Map([['film:1',{}],['film:2',{}],['film:3',{}]]);
 assert.equal(expected.size,actual.size);
 const diff=Harness.termSetDifference(expected,actual,catalog);
 assert.deepEqual(diff.expectedOnly,{byKind:{gram:2,token:1},rows:3,films:3,filmsNotInCatalog:0});
 assert.deepEqual(diff.actualOnly,{byKind:{gram:2,token:1},rows:3,films:3,filmsNotInCatalog:1});
 assert.equal(diff.filmsOnBothSides,2);
 assert.equal(/film:|abd|qqq/.test(JSON.stringify(diff)),false);
}

// Index-image mismatch: phase label and sanitized term-set difference in the STOP hand-off.
{
 const budget=Harness.createBudget();
 const sourceFile=migrated(Harness.SCHEMA_PIN);
 Harness.seedR2LifecycleSource(text=>exec(sourceFile,text));
 exec(sourceFile,"INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) SELECT kind,'zqx',film_id,name_id,src_mask FROM film_search_term WHERE kind='gram' ORDER BY film_id LIMIT 1;");
 await assert.rejects(()=>Harness.runOfflineLifecycle({sourceDb:d1Standin(sourceFile),shadowDb:d1Standin(migrated(Harness.SCHEMA_PIN)),pageRows:2,budget}),e=>e.code==='index_image_terms');
 const ev=Harness.extractStopEvidence(budget);
 assert.equal(ev.context.phase,'index_image');
 assert.equal(ev.context.kind,'phase_failure');
 assert.equal(ev.context.errorCode,'index_image_terms');
 assert.equal(ev.indexImage.actual-ev.indexImage.expected,1);
 assert.deepEqual(ev.indexImage.actualOnly,{byKind:{gram:1},rows:1,films:1,filmsNotInCatalog:0});
 assert.deepEqual(ev.indexImage.expectedOnly,{byKind:{},rows:0,films:0,filmsNotInCatalog:0});
 assert.equal(ev.indexImage.filmsOnBothSides,0);
 assert.equal(JSON.stringify(ev).includes('zqx'),false);
 assert.equal(/film:/.test(JSON.stringify(ev)),false);
}

// Rebuild mode: a captured index mismatch is reported and does not stop ordered parity.
{
 const budget=Harness.createBudget();
 const sourceFile=migrated(Harness.SCHEMA_PIN);
 Harness.seedR2LifecycleSource(text=>exec(sourceFile,text));
 exec(sourceFile,"INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) SELECT 'gram','zqx',film_id,name_id,src_mask FROM film_search_term WHERE kind='gram' ORDER BY film_id LIMIT 1;");
 const result=await Harness.runOfflineLifecycle({sourceDb:d1Standin(sourceFile),shadowDb:d1Standin(migrated(Harness.SCHEMA_PIN)),pageRows:2,budget,indexMode:'rebuild'});
 assert.equal(result.ok,true);
 assert.equal(result.indexMode,'rebuild');
 assert.equal(result.indexImage.ok,true);
 assert.equal(result.writerIntegrity.status,'inconclusive');
 assert.equal(result.writerIntegrity.capture,'not_a_production_snapshot');
 assert.equal(result.writerIntegrity.terms.actualOnly.byKind.gram,1);
 assert.equal(result.classes.length,8);
 assert.ok(result.classes.every(item=>item.parity&&item.parity.ok));
 assert.equal(/zqx|film:/.test(JSON.stringify(result.writerIntegrity)),false);
 assert.equal(result.phases.indexRebuild!=null,true);
 assert.equal(typeof result.phases.indexRebuild.loadStatements,'number');
 assert.equal(typeof result.phases.indexRebuild.msWall,'number');
 assert.equal(result.phases.titles!=null,true);
 assert.equal(result.preTraversal.pool,'sqlite_stand_in');
 assert.equal(typeof result.preTraversal.imageMs,'number');
 assert.equal(typeof result.preTraversal.deriveMs,'number');
 assert.equal(typeof result.preTraversal.deriveCpuUserUs,'number');
 assert.equal(typeof result.preTraversal.firstRequestMs,'number');
 assert.equal(typeof result.preTraversal.msReadbackToFirstRequest,'number');
 assert.ok(result.preTraversal.msReadbackToFirstRequest+0.01>=result.preTraversal.deriveMs);
 assert.equal(typeof result.preTraversal.firstRequestOrdinal,'number');
 assert.equal(budget.writerIntegrityPrivate.films.length,1);
 assert.equal(/film:/.test(JSON.stringify(Harness.extractStopEvidence(budget))),false);
}
{
 const rows=Array.from({length:258215},(_,i)=>({i}));
 const adopted=Harness.adoptReadback(rows);
 assert.equal(adopted.length,258215);
 assert.equal(adopted[258214].i,258214);
}
{
 const catalogOf=ids=>new Map(ids.map(id=>[id,{id,displayTitle:'abc',originalTitle:null,aliases:[]}]));
 const one=catalogOf(['film:1']);
 const built=Harness.rebuiltIndexRows(one);
 const masked=built.terms.map(row=>({...row,src_mask:Number(row.src_mask)^1}));
 const maskOnly=Harness.writerIntegrityReport(one,masked,built.sorts);
 assert.equal(maskOnly.report.affectedFilms,1);
 assert.equal(maskOnly.report.terms.expectedOnly.rows,0);
 assert.equal(maskOnly.report.terms.actualOnly.rows,0);
 assert.ok(maskOnly.report.terms.srcMaskMismatch.rows>=1);
 assert.equal(maskOnly.report.sort.valueMismatch,0);
 const sortOnly=Harness.writerIntegrityReport(one,built.terms,built.sorts.map(row=>({...row,sort_key:'zzz'})));
 assert.equal(sortOnly.report.affectedFilms,1);
 assert.equal(sortOnly.report.sort.valueMismatch,1);
 assert.equal(sortOnly.report.terms.srcMaskMismatch.rows,0);
 const both=Harness.writerIntegrityReport(one,masked,built.sorts.map(row=>({...row,sort_key:'zzz'})));
 assert.equal(both.report.affectedFilms,1,'one Film with a mask and a sort difference counts once');
 const ids50=Array.from({length:50},(_,i)=>'film:'+(i+1));
 const fifty=Harness.writerIntegrityReport(catalogOf(ids50),[],ids50.map(id=>({film_id:id,sort_key:'abc',unnamed:0})));
 assert.equal(fifty.report.affectedFilms,50);
 assert.equal(fifty.report.followUp,'eligible');
 assert.equal(fifty.privateWitness.films.length,50);
 assert.equal(fifty.privateWitness.films[0].absent,false);
 assert.ok(fifty.privateWitness.expected.terms.length>0);
 assert.equal(fifty.privateWitness.captured.terms.length,0);
 assert.equal(/film:/.test(JSON.stringify(fifty.report)),false);
 const ids51=Array.from({length:51},(_,i)=>'film:'+(i+1));
 const fiftyOne=Harness.writerIntegrityReport(catalogOf(ids51),[],ids51.map(id=>({film_id:id,sort_key:'abc',unnamed:0})));
 assert.equal(fiftyOne.report.affectedFilms,51);
 assert.equal(fiftyOne.report.followUp,'over_cap');
 assert.equal(fiftyOne.privateWitness,null);
}
const seen={complete:true,candidateSetEqual:true,factsCompared:true};
assert.equal(Harness.classifyIndexFollowUp({affectedFilms:3,observation:{...seen,differencePersists:true}}).classification,'difference_persists');
assert.equal(Harness.classifyIndexFollowUp({affectedFilms:3,observation:{...seen,differencePersists:true}}).currentDrift,undefined);
assert.equal(Harness.classifyIndexFollowUp({affectedFilms:3,observation:{...seen,differencePersists:false}}).classification,'not_reproduced');
assert.equal(Harness.classifyIndexFollowUp({affectedFilms:3,observation:{complete:true,differencePersists:true}}).reason,'incomplete');
assert.equal(Harness.classifyIndexFollowUp({affectedFilms:3,observation:{...seen}}).reason,'incomplete');
assert.equal(Harness.classifyIndexFollowUp({affectedFilms:51}).reason,'over_cap');
assert.equal(Harness.classifyIndexFollowUp({affectedFilms:0}).classification,'no_mismatch');
{
 const witness={films:[{film_id:'film:9',absent:true,displayTitle:null,originalTitle:null,aliases:[]}],captured:{terms:[],sorts:[]},expected:{terms:[],sorts:[]}};
 const file='/tmp/air899-witness-test.json';
 const written=await Harness.writePrivateWitness(witness,file);
 assert.equal(written.films,1);
 assert.equal(fs.statSync(file).mode&0o777,0o600);
 assert.equal(fs.readFileSync(file,'utf8').includes('budget'),false);
 fs.unlinkSync(file);
 assert.equal(await Harness.writePrivateWitness(null,file),null);
}
{
 const budget=Harness.createBudget();
 const sourceFile=migrated(Harness.SCHEMA_PIN);
 Harness.seedR2LifecycleSource(text=>exec(sourceFile,text));
 let rebuildInserts=0;
 await assert.rejects(()=>Harness.runOfflineLifecycle({
  sourceDb:d1Standin(sourceFile),shadowDb:d1Standin(migrated(Harness.SCHEMA_PIN)),pageRows:2,budget,indexMode:'rebuild',
  wrapShadow(adapter){
   return {...adapter,async describe(){
    const described=await adapter.describe();
    if(budget.phase==='index_rebuild')return {uuid:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',name:'not-the-shadow'};
    return described;
   },db:{
    prepare:(...args)=>adapter.db.prepare(...args),
    batch:async statements=>{if(budget.phase==='index_rebuild')rebuildInserts+=statements.length;return adapter.db.batch(statements);},
   }};
  },
 }),error=>error.code==='shadow_identity');
 assert.equal(rebuildInserts,0);
}
{
 const dry=await Harness.schemaDryRun();
 assert.equal(dry.ok,true);
 assert.equal(dry.version,75);
 assert.equal(dry.files,75);
 assert.ok(dry.batches>1);
 for(const name of ['0016_tmdb_retirement_decision.sql','0019_canonical_write_receipt.sql','0039_receipt_operation_key.sql','0058_canonical_person.sql']){
  assert.equal(dry.questionMarkFiles.includes(name),true,name);
 }
}
{
 // AIR-948: the local adapter runs one batch in one sqlite3 process, in order; a refused statement still stops the batch and nothing after it runs.
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'air948-batch-'));
 try{
  const file=path.join(root,'t.sqlite');
  const adapter=Harness.createLocalSchemaAdapter(file,{uuid:'u',name:'n'});
  await adapter.rawBatch(['CREATE TABLE t (a INTEGER)','INSERT INTO t VALUES (1)','INSERT INTO t VALUES (2)']);
  await assert.rejects(()=>adapter.rawBatch(['INSERT INTO t VALUES (3)','INSERT INTO missing VALUES (4)','INSERT INTO t VALUES (5)']),error=>error.code==='batch_refused');
  const count=spawnSync('sqlite3',[file],{input:'SELECT group_concat(a) FROM t ORDER BY a;\n',encoding:'utf8'}).stdout.trim();
  assert.equal(count,'1,2,3','statements before the refused one ran, the one after did not');
  assert.equal(adapter.sends,2);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
}
{
 const digest=Harness.migrationChainDigest('migrations',Harness.SCHEMA_PIN);
 const shadow={uuid:'11111111-2222-4333-8444-555555555555',name:Harness.SHADOW_NAME};
 const silent=()=>({readOnly:false,async describe(){return {uuid:shadow.uuid,name:shadow.name};},async rawBatch(){throw new Error('sent');},db:{prepare(){return {bind(){return {async first(){return {version:75};}};}};}}});
 await assert.rejects(()=>Harness.applyMigrationChain(silent(),{expectedDigest:'0'.repeat(64),expectedShadow:shadow}),error=>error.code==='chain_digest');
 const wrong={...shadow,uuid:'22222222-3333-4444-8555-666666666666'};
 let sends=0;
 const mismatch=()=>({readOnly:false,async describe(){return {uuid:wrong.uuid,name:shadow.name};},async rawBatch(){sends+=1;},db:{}});
 await assert.rejects(()=>Harness.applyMigrationChain(mismatch(),{expectedDigest:digest,expectedShadow:shadow}),error=>error.code==='shadow_identity');
 const wrongName=()=>({readOnly:false,async describe(){return {uuid:shadow.uuid,name:'other-shadow'};},async rawBatch(){sends+=1;},db:{}});
 await assert.rejects(()=>Harness.applyMigrationChain(wrongName(),{expectedDigest:digest,expectedShadow:shadow}),error=>error.code==='shadow_identity');
 const production=()=>({readOnly:false,async describe(){return {uuid:Harness.PRODUCTION_TARGET.uuid,name:Harness.PRODUCTION_TARGET.name};},async rawBatch(){sends+=1;},db:{}});
 await assert.rejects(()=>Harness.applyMigrationChain(production(),{expectedDigest:digest,expectedShadow:{uuid:Harness.PRODUCTION_TARGET.uuid,name:Harness.PRODUCTION_TARGET.name}}),error=>error.code==='shadow_production');
 assert.equal(sends,0);
 let batches=0;
 const refusing={readOnly:false,async describe(){return shadow;},async rawBatch(){batches+=1;if(batches===2)throw Object.assign(new Error('refused'),{code:'batch_refused'});},db:{}};
 await assert.rejects(()=>Harness.applyMigrationChain(refusing,{expectedDigest:digest,expectedShadow:shadow,maxStatements:1}),error=>error.code==='batch_refused'||error.message==='refused');
 assert.equal(batches,2);
}

{
 const films=[];
 const titles=new Map();
 const aliases=[];
 const samples=['Название фильма','Короткий й','A','B C','Зима в городе','冬の物語','Film alpha beta'];
 for(let i=0;i<40;i+=1){
  const id='film:'+i;
  films.push({id,original_title:samples[i%samples.length]+' '+i});
  titles.set(id,i%2?'Другое имя '+i:'Название '+i+' фильма');
  if(i%3===0)aliases.push({film_id:id,kind:'alt',value:'й й extra '+i});
 }
 const catalog=Harness.catalogFromRows({films,aliases,metadata:[],watchlist:[],displayTitles:titles});
 const derived=Harness.deriveClassQueries(catalog);
 function tiers(q){
  const parsed=Search.parseFilmSearchQuery(q);
  const by={1:new Set(),2:new Set(),3:new Set()};
  for(const film of catalog.values()){
   const best=Search.filmSearchBestMatch(film.names.map(n=>n.text),parsed);
   if(best)by[best.tier].add(film.id);
  }
  return by;
 }
 for(const key of ['substring_rare','substring_dense']){
  const by=tiers(derived[key].q);
  assert.equal(by[1].size,0);
  assert.equal(by[2].size,0);
  assert.equal(by[3].size,derived[key].witness.films);
  assert.equal(derived[key].witness.bestTier,3);
 }
 const short=tiers(derived.short_tokens.q);
 assert.equal(short[1].size,0);
 assert.equal(derived.short_tokens.witness.driver,'token');
 assert.ok(derived.exact_name.q.length>0);
}
{
 const calls=[];
 const fetchImpl=async()=>{calls.push(1);throw new Error('down');};
 const w2=(await import('../scripts/film-search-w2-adapter.mjs')).createW2Adapter({
  target:{accountId:'a'.repeat(32),apiToken:'local',endpoint:'https://example.test'},
  databaseId:'11111111-2222-4333-8444-555555555555',fetchImpl,
 });
 const session=Harness.openTraversalSession(w2);
 const budget=Harness.createBudget();
 budget.phase='traversal';budget.currentClass='exact_name';
 const db=Harness.traversalDbFromW2Adapter(session.adapter,budget);
 budget.preTraversal={pool:session.pool,readbackMark:process.hrtime.bigint(),deriveDoneMark:process.hrtime.bigint(),firstRequestMs:null,msReadbackToFirstRequest:null,firstRequestOrdinal:null,deriveMs:1,deriveCpuUserUs:1,deriveCpuSystemUs:0,imageMs:0};
 await assert.rejects(()=>db.prepare('SELECT name FROM sqlite_master').bind().all());
 assert.equal(calls.length,1);
 await assert.rejects(()=>db.prepare('SELECT 1').bind().all());
 assert.equal(calls.length,1,'a timed-out traversal request is not retried');
 const evidence=Harness.extractStopEvidence(budget);
 assert.equal(evidence.context.kind,'in_flight');
 assert.equal(evidence.context.phase,'traversal');
 assert.equal(evidence.context.requestOrdinal,0);
 assert.equal(evidence.context.errorCode,'provider_network');
 await session.close();
 await session.close();
}
{
 const calls=[];
 const fetchImpl=async()=>{calls.push(1);return {ok:true,status:200,json:async()=>({success:true,result:[{success:true,results:[],meta:{rows_read:0,rows_written:0,duration:1}}]})};};
 const w2=(await import('../scripts/film-search-w2-adapter.mjs')).createW2Adapter({
  target:{accountId:'a'.repeat(32),apiToken:'local',endpoint:'https://example.test'},
  databaseId:'11111111-2222-4333-8444-555555555555',fetchImpl,
 });
 const session=Harness.openTraversalSession(w2);
 const budget=Harness.createBudget();
 budget.pagesTotal=budget.caps.pagesTotal;
 budget.preTraversal={pool:session.pool,readbackMark:process.hrtime.bigint(),deriveDoneMark:process.hrtime.bigint(),firstRequestMs:null,msReadbackToFirstRequest:null,firstRequestOrdinal:null};
 const db=Harness.traversalDbFromW2Adapter(session.adapter,budget);
 await assert.rejects(()=>db.prepare('SELECT 1').bind().all(),error=>error.code==='cap_pages_total');
 assert.equal(calls.length,0,'a cap already spent by earlier phases refuses the next request before send');
 await session.close();
}
{
 const calls=[];
 let n=0;
 const fetchImpl=async()=>{
  calls.push(1);
  n+=1;
  const item=n===1
   ?{success:true,results:[{name:'ok'}],meta:{rows_read:1,rows_written:0,duration:1}}
   :{success:true,results:[],meta:{rows_read:0,rows_written:1,duration:1}};
  return {ok:true,status:200,json:async()=>({success:true,result:[item]})};
 };
 const w2=(await import('../scripts/film-search-w2-adapter.mjs')).createW2Adapter({
  target:{accountId:'a'.repeat(32),apiToken:'local',endpoint:'https://example.test'},
  databaseId:'11111111-2222-4333-8444-555555555555',fetchImpl,
 });
 const session=Harness.openTraversalSession(w2);
 const budget=Harness.createBudget();
 budget.phase='traversal';
 budget.preTraversal={pool:session.pool,readbackMark:process.hrtime.bigint(),deriveDoneMark:process.hrtime.bigint(),firstRequestMs:null,msReadbackToFirstRequest:null,firstRequestOrdinal:null};
 const db=Harness.traversalDbFromW2Adapter(session.adapter,budget);
 await db.prepare('SELECT 1').bind().all();
 await assert.rejects(()=>db.prepare('SELECT 2').bind().all(),error=>error.code==='provider_wrote_rows');
 assert.equal(calls.length,2);
 const evidence=Harness.extractStopEvidence(budget);
 assert.equal(evidence.context.kind,'response_validation');
 assert.equal(evidence.context.requestOrdinal,1);
 assert.equal(budget.preTraversal.firstRequestOrdinal,0);
 await assert.rejects(()=>db.prepare('SELECT 3').bind().all());
 assert.equal(calls.length,2);
 await session.close();
}
{
 const calls=[];
 const fetchImpl=async()=>{
  calls.push(1);
  return {ok:true,status:200,json:async()=>({success:true,result:[{success:true,results:[],meta:{rows_read:0,rows_written:0,duration:1}}]})};
 };
 const w2=(await import('../scripts/film-search-w2-adapter.mjs')).createW2Adapter({
  target:{accountId:'a'.repeat(32),apiToken:'local',endpoint:'https://example.test'},
  databaseId:'11111111-2222-4333-8444-555555555555',fetchImpl,
 });
 const session=Harness.openTraversalSession(w2);
 const budget=Harness.createBudget();
 budget.preTraversal={pool:session.pool,readbackMark:process.hrtime.bigint(),deriveDoneMark:process.hrtime.bigint(),firstRequestMs:null,msReadbackToFirstRequest:null,firstRequestOrdinal:null};
 const db=Harness.traversalDbFromW2Adapter(session.adapter,budget);
 await db.prepare('SELECT 1').bind().all();
 budget.pagesTotal=budget.caps.pagesTotal;
 await assert.rejects(()=>db.prepare('SELECT 2').bind().all(),error=>error.code==='cap_pages_total');
 assert.equal(calls.length,1);
 const evidence=Harness.extractStopEvidence(budget);
 assert.equal(evidence.context.kind,'pre_send_refusal');
 assert.equal(evidence.context.requestOrdinal,null);
 assert.equal(budget.preTraversal.firstRequestOrdinal,0);
 await session.close();
}
console.log('ok film-search-r2-harness');
