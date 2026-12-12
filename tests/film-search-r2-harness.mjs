// AIR-899: offline proof of the R2 harness helpers (scripts/film-search-r2-harness.mjs).
// Reuses the dark reader on the existing sqlite stand-in fixture pattern from tests/film-search-reader.mjs
// (imported semantics only via searchFilms). No production, D1, R2, route or flag access.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Search from '../src/domain/film-search.js';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';
import * as Harness from '../scripts/film-search-r2-harness.mjs';

const SCRIPT=path.resolve('scripts/film-search-r2-harness.mjs');
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const lit=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const inline=({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>lit(params[i++]));};
const T='2026-12-12T00:00:00.000Z';

// Tiny corpus: dense + rare + watchlist + exact/prefix names.
const films=new Map();
const add=(id,f)=>films.set(id,{displayTitle:null,originalTitle:null,aliases:[],year:2000,runtime:100,genres:['Drama'],watch:false,...f});
for(let i=0;i<40;i+=1)add('film:n'+String(i).padStart(2,'0'),{displayTitle:`Night number ${i}`,watch:i%10===0});
add('film:rare',{displayTitle:'Zephyrine rare'});
add('film:fog',{displayTitle:'Fog'});
add('film:fogcity',{displayTitle:'Fog City'});
add('film:ab',{displayTitle:'A B'});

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
const standin=d1Standin(file);
const env={DB:standin};
const deps={
 authority:async()=>({state:'open',generation:1}),
 identity:async()=>({verdict:'absent',reason:'no_such_id',http:404}),
 displayTitles:async ids=>({titles:new Map(ids.map(id=>[id,{value:films.get(id)?.displayTitle||null,tier:films.get(id)?.displayTitle?'automatic':'none',source:null,held:[],rejected:[]}])),resolverVersion:'r2-harness-stub'}),
 now:()=>Date.now(),
};

// 1. Registry pin + CLI.
assert.equal(Harness.QUERY_CLASSES.length,8);
assert.match(Harness.classesDigest(),/^[0-9a-f]{64}$/);
assert.equal(Harness.DEFAULT_OPTIONS.workBound,Reader.FILM_SEARCH_WORK_BOUND);
assert.equal(Harness.DEFAULT_OPTIONS.setMax,Reader.FILM_SEARCH_SET_MAX);
const cli=spawnSync(process.execPath,[SCRIPT,'classes'],{encoding:'utf8'});
assert.equal(cli.status,0,cli.stderr);
const emitted=JSON.parse(cli.stdout);
assert.equal(emitted.notAGo,true);
assert.equal(emitted.classesDigest,Harness.classesDigest());
assert.deepEqual(emitted.classes.map(c=>c.id),Harness.QUERY_CLASSES.map(c=>c.id));

// 2. Brute-force oracle (same shape as tests/film-search-reader.mjs) over the fixture name sets.
const cmp=Reader.compareFilmSearchText;
const passes=(film,f)=>{
 if(f.watchlist!==null&&film.watch!==f.watchlist)return false;
 return true;
};
function oracleRelevance(query,filters={watchlist:null}){
 const parsed=Search.parseFilmSearchQuery(query);
 const long=parsed.tokens.some(token=>Array.from(token).length>=Search.FILM_SEARCH_SUBSTRING_MIN);
 const rows=[];
 for(const [id,film] of films){
  if(!passes(film,filters))continue;
  const names=Index.buildFilmSearchRows({filmId:id,displayTitle:film.displayTitle,originalTitle:film.originalTitle,aliases:film.aliases}).names;
  const tiers=names.map(name=>Search.filmSearchNameTier(name.text,parsed));
  const best=Math.min(...tiers.filter(t=>t!==null),9);
  if(best===9)continue;
  const matched=names.filter((_,i)=>tiers[i]===best);
  let key,name;
  if(best===1){key=[id];name=matched[0];}
  else if(best===2){const sorted=matched.slice().sort((a,b)=>cmp(a.text,b.text)||a.nameId-b.nameId);key=[sorted[0].text,id];name=sorted[0];}
  else if(long){name=matched.slice().sort((a,b)=>a.nameId-b.nameId)[0];key=[id];}
  else{
   const all=matched.flatMap(n=>n.text.split(' ').filter(word=>word.startsWith(parsed.tokens[0])).map(word=>({word,nameId:n.nameId,n}))).sort((a,b)=>cmp(a.word,b.word)||a.nameId-b.nameId);
   name=all[0].n;key=[all[0].word,id];
  }
  rows.push({id,tier:best,key,name});
 }
 rows.sort((a,b)=>a.tier-b.tier||((a,b)=>{for(let i=0;i<Math.min(a.length,b.length);i+=1){const d=cmp(a[i],b[i]);if(d)return d;}return a.length-b.length;})(a.key,b.key));
 return rows.map(row=>row.id);
}
function oracleAlpha(query='',filters={watchlist:null}){
 const parsed=query?Search.parseFilmSearchQuery(query):null;
 const rows=[];
 for(const [id,film] of films){
  if(!passes(film,filters))continue;
  const built=Index.buildFilmSearchRows({filmId:id,displayTitle:film.displayTitle,originalTitle:film.originalTitle,aliases:film.aliases});
  if(parsed&&parsed.tokens.length){
   const best=Search.filmSearchBestMatch(built.names.map(n=>n.text),parsed);
   if(!best)continue;
  }
  rows.push({id,unnamed:built.sort.unnamed,sortKey:built.sort.sortKey});
 }
 rows.sort((a,b)=>a.unnamed-b.unnamed||(a.unnamed?0:cmp(a.sortKey,b.sortKey))||cmp(a.id,b.id));
 return rows.map(row=>row.id);
}

// 3. Drain + accounting + ordered parity for representative classes (tiny workBound forces empty continuations).
const tiny={workBound:8,setMax:5};
{
 const klass=Harness.QUERY_CLASSES.find(c=>c.id==='exact_name');
 const input=Harness.inputForClass(klass,'fog');
 const drained=await Harness.drainSearch(env,input,{deps,options:tiny,pageLimit:200});
 const expected=oracleRelevance('fog');
 assert.deepEqual(Harness.orderedParity(drained.ids,expected),{ok:true,actualCount:expected.length,expectedCount:expected.length});
 const work=Harness.summarizePageWork(drained.pages);
 assert.ok(work.pages>=1);
 assert.ok(Number.isInteger(work.totals.driverRows));
 assert.ok(Number.isInteger(work.totals.probeStatements));
 assert.ok(Number.isInteger(work.totals.hydrationStatements));
 assert.ok(drained.pages.every(page=>page.work.driverRows<=tiny.workBound));
}
{
 const klass=Harness.QUERY_CLASSES.find(c=>c.id==='substring_dense');
 const input=Harness.inputForClass(klass,'night');
 const drained=await Harness.drainSearch(env,input,{deps,options:tiny,pageLimit:500});
 assert.deepEqual(Harness.orderedParity(drained.ids,oracleRelevance('night')),{ok:true,actualCount:oracleRelevance('night').length,expectedCount:oracleRelevance('night').length});
 assert.ok(drained.emptyContinuations>=0);
 assert.equal(drained.pages[drained.pages.length-1].next,undefined);
}
{
 const klass=Harness.QUERY_CLASSES.find(c=>c.id==='short_tokens');
 const input=Harness.inputForClass(klass,'a b');
 const drained=await Harness.drainSearch(env,input,{deps,options:tiny});
 assert.equal(Harness.orderedParity(drained.ids,oracleRelevance('a b')).ok,true);
}
{
 const klass=Harness.QUERY_CLASSES.find(c=>c.id==='browse');
 const input=Harness.inputForClass(klass);
 const drained=await Harness.drainSearch(env,input,{deps,options:{workBound:20,setMax:1}});
 assert.equal(Harness.orderedParity(drained.ids,oracleAlpha('')).ok,true);
}
{
 const klass=Harness.QUERY_CLASSES.find(c=>c.id==='watchlist_filter');
 const input=Harness.inputForClass(klass);
 const drained=await Harness.drainSearch(env,input,{deps,options:tiny});
 assert.equal(Harness.orderedParity(drained.ids,oracleAlpha('',{watchlist:true})).ok,true);
}
{
 const klass=Harness.QUERY_CLASSES.find(c=>c.id==='alphabetical_text');
 const input=Harness.inputForClass(klass,'fog');
 const drained=await Harness.drainSearch(env,input,{deps,options:tiny});
 assert.equal(Harness.orderedParity(drained.ids,oracleAlpha('fog')).ok,true);
}

// 4. Typed unavailable domains stay refused without inventing answers.
{
 const response=await Reader.searchFilms(env,{sort:'predicted_rating'},deps);
 assert.equal(response.http,200);
 assert.ok(response.body.unavailable?.some(item=>item.facet==='predicted_rating'));
 assert.equal(response.body.work.plan,'refused');
}

console.log('ok film-search-r2-harness');
