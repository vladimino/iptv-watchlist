// AIR-899: offline proof of the R2 operator package (scripts/film-search-r2-harness.mjs).
// Covers P1 review residuals: executable mocked lifecycle, fail-closed caps/accounting, all eight
// classes with genuine witnesses, catalog-fact oracle (not index-only), hard digest pin.
// No production, D1, R2, route or flag access.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';
import * as Harness from '../scripts/film-search-r2-harness.mjs';

const SCRIPT=path.resolve('scripts/film-search-r2-harness.mjs');
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const lit=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const inline=({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>lit(params[i++]));};
const T='2026-12-12T00:00:00.000Z';

assert.equal(Harness.classesDigest(),Harness.CLASSES_DIGEST,'hard-pinned digest matches classesDigest()');
assert.equal(Harness.QUERY_CLASSES.length,8);
assert.equal(Harness.DEFAULT_OPTIONS.workBound,Reader.FILM_SEARCH_WORK_BOUND);
assert.equal(Harness.DEFAULT_OPTIONS.setMax,Reader.FILM_SEARCH_SET_MAX);

// CLI: classes + plan + prove (offline mocked lifecycle).
{
 const classes=spawnSync(process.execPath,[SCRIPT,'classes'],{encoding:'utf8'});
 assert.equal(classes.status,0,classes.stderr);
 const emitted=JSON.parse(classes.stdout);
 assert.equal(emitted.notAGo,true);
 assert.equal(emitted.classesDigest,Harness.CLASSES_DIGEST);
 assert.deepEqual(emitted.classes.map(c=>c.id),Harness.QUERY_CLASSES.map(c=>c.id));
 assert.ok(emitted.exportTables.includes('film_redirect'));
 assert.ok(emitted.exportTables.includes('film_localization_source'));

 const plan=spawnSync(process.execPath,[SCRIPT,'plan'],{encoding:'utf8'});
 assert.equal(plan.status,0,plan.stderr);
 const planned=JSON.parse(plan.stdout);
 assert.equal(planned.notAGo,true);
 assert.equal(planned.classesDigest,Harness.CLASSES_DIGEST);
 assert.equal(planned.shadowName,Harness.SHADOW_NAME);
 assert.ok(planned.lifecycle.includes('consistency-checks'));
 assert.match(planned.productionMigrationOperator,/NOT used/);

 const prove=spawnSync(process.execPath,[SCRIPT,'prove'],{encoding:'utf8'});
 assert.equal(prove.status,0,prove.stderr+prove.stdout);
 const proved=JSON.parse(prove.stdout);
 assert.equal(proved.ok,true);
 assert.equal(proved.classesDigest,Harness.CLASSES_DIGEST);
}

// Dormancy: operator module only.
{
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('film-search-r2-harness'),'not bundled');
 assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('film-search-r2-harness'),'Worker entry does not name it');
}

// Fail-closed work / caps / provider meta.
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
 assert.throws(()=>Harness.holdpointBeforeRequest(budget2,{kind:'traversal',rowsHint:0}),e=>e.code==='cap_provider_rows');
 assert.throws(()=>Harness.dropShadowGuard({
  described:{uuid:Harness.PRODUCTION_TARGET.uuid,name:Harness.PRODUCTION_TARGET.name},
  expectedUuid:'11111111-2222-4333-8444-555555555555',
  expectedName:Harness.SHADOW_NAME,
 }),e=>e.code==='drop_production');
}

// Fixture catalog: genuine interior substring, prefix, short tokens, watchlist, empty continuations.
const films=new Map();
const add=(id,f)=>films.set(id,{displayTitle:null,originalTitle:null,aliases:[],year:2000,runtime:100,genres:['Drama'],watch:false,...f});
for(let i=0;i<40;i+=1)add('film:n'+String(i).padStart(2,'0'),{displayTitle:`Night number ${i}`,watch:i%10===0});
add('film:rare',{displayTitle:'Zephyrine rare'});
add('film:fog',{displayTitle:'Fog'});
add('film:fogcity',{displayTitle:'Fog City'});
add('film:prefixy',{displayTitle:'Prefixy Unique'});
// Interior-only dense/rare grams: "qzz" / "xqz" appear mid-word, not as name prefixes.
for(let i=0;i<12;i+=1)add('film:mid'+String(i).padStart(2,'0'),{displayTitle:`Alpha xqzmid${i} omega`});
add('film:raregram',{displayTitle:'Beta qzzunique gamma'});
// Short tokens that are NOT an exact title: two one-letter words across a name.
add('film:short',{displayTitle:'Ax By Cd'});
add('film:ab',{displayTitle:'Onlyexact'});

const file=migrated(60);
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
// Writes refused before send.
assert.throws(()=>db.prepare('DELETE FROM film'),/read-only SELECT/);
await assert.rejects(()=>db.prepare('SELECT 1').bind().run(),e=>e.code==='read_only_traversal');

const env={DB:db};
const titleMap=new Map([...films].map(([id,film])=>[id,{value:film.displayTitle,tier:'automatic',source:null,held:[],rejected:[]}]));
const deps={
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
assert.ok(derived.substring_dense.witness.films>=derived.substring_rare.witness.films);
assert.ok(derived.short_tokens.witness.tokens.every(t=>Array.from(t).length<3));
{
 const Search=await import('../src/domain/film-search.js');
 assert.equal(Search.parseFilmSearchQuery(derived.short_tokens.q).tokens.length,2);
 assert.ok(![...catalog.values()].some(film=>film.names.some(n=>n.text===Search.normalizeFilmSearchText(derived.short_tokens.q))),'short token query is not an exact name');
 for(const key of ['substring_rare','substring_dense']){
  const q=derived[key].q;
  const hits=[...catalog.values()].filter(film=>film.names.some(n=>n.text.includes(q)));
  assert.ok(hits.length>=1,key+' matches something');
  assert.ok(hits.some(film=>film.names.some(n=>n.text.includes(q)&&!n.text.startsWith(q))),key+' has an interior hit');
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
 assert.ok(Number.isInteger(result.work.readerTotals.probeStatements),klass.id);
 assert.ok(Number.isInteger(result.work.readerTotals.hydrationStatements),klass.id);
 // Reader rowsRead is logical returned-row count; provider accounting is separate.
 assert.ok(budget.rowsReadProvider>0,'provider rows accumulated');
 if(result.emptyContinuations>0)sawEmpty=true;
 assert.equal(result.work.perPage.every(p=>typeof p.reader.rowsRead==='number'),true);
}
assert.equal(sawEmpty,true,'at least one class produced an empty continuation under tiny workBound');

// Cap rejection before subsequent work: pagesTotal budget stops before next page.
{
 const tight=Harness.createBudget({...Harness.R2_CAPS,pagesTotal:1,pagesPerQuery:100});
 const klass=Harness.QUERY_CLASSES.find(c=>c.id==='browse');
 await assert.rejects(
  ()=>Harness.runClass(env,klass,derived,{deps,options:tiny,budget:tight,catalog}),
  e=>e.code==='cap_pages_total'||e.code==='page_cap',
 );
}

// summarizePageWork fail-closed on missing work.
assert.throws(()=>Harness.summarizePageWork([{}]),e=>e.code==='work_missing');

// Typed unavailable domains stay refused (smoke) and required classes must not silently skip.
{
 const response=await Reader.searchFilms(env,{sort:'predicted_rating'},deps);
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

console.log('ok film-search-r2-harness');
