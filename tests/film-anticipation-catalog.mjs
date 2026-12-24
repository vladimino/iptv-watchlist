// AIR-1052 (ADR 0285 decision 6, «Catalog list» matrix): the `anticipated` filter of `film-search/1` on the real migration chain, offline scratch sqlite only.
// The identity read, the title resolver and the authority gate are stand-ins, as in film-search-reader.mjs; the preference is read by the real film-anticipation.js.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';
import {ACTIVE_ANTICIPATION_SQL,clearAnticipation} from '../src/film-anticipation.js';

const T='2026-12-05T00:00:00.000Z',SUBSCRIBED='2026-12-10T12:00:00.000Z';
const lit=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const inline=({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>lit(params[i++]));};
const films=Array.from({length:30},(_,i)=>({id:'film:a'+String(i).padStart(2,'0'),title:'Ночь '+String(i).padStart(2,'0'),year:2000+i,watch:i%2===0}));
const subscribed=['film:a01','film:a04','film:a09','film:a17','film:a25','film:a28'];
const consumed='film:a12';

function world({upTo=Infinity,subscribe=subscribed,table=true}={}){
 const file=migrated(upTo);
 let script='';
 for(const film of films){
  script+=`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${lit(film.id)},1,NULL,'${T}');\n`;
  script+=`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES (${lit(film.id)},1,${film.year},90,NULL,NULL,NULL,'[]',NULL,'{}',NULL,NULL,'${T}');\n`;
  if(film.watch)script+=`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${lit(film.id)},'${T}');\n`;
  for(const statement of Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId:film.id,displayTitle:film.title,originalTitle:null,aliases:[]})))script+=inline(statement)+';\n';
 }
 if(table){
  for(const id of [...subscribe,consumed])script+=`INSERT INTO film_anticipation (film_id,subscribed_at,subscribed_on) VALUES (${lit(id)},'${SUBSCRIBED}','2026-12-10');\n`;
  script+=`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES (${lit(consumed)},'viewing:1','viewing_id','1','2026-12-11',1,1,'[]','false','[]','[]','2026-12-12T00:00:00Z','2026-12-12T00:00:00Z',1,1,'2026-12-12T00:00:00Z');\n`;
 }
 sql(file,script);
 const statements=[];
 const env={DB:d1Standin(file,{onQuery:text=>{statements.push(text);},onBatch:batch=>{statements.push(...batch.map(item=>item.text));}})};
 return {file,env,statements};
}
const deps=options=>({options,authority:async()=>({state:'open',generation:1}),
 identity:async input=>input==='tmdb_603'?{verdict:'found',filmId:'film:a02',http:200}:{verdict:'absent',http:404,reason:'no_film'},
 displayTitles:async ids=>({titles:new Map(ids.map(id=>[id,{value:films.find(film=>film.id===id).title,tier:'owner'}])),resolverVersion:1})});
const search=async(w,input,options)=>(await Reader.searchFilms(w.env,input,deps(options))).body;
async function all(w,input,options){
 const ids=[],plans=new Set();let cursor=null,pages=0,short=0;
 do{
  const body=await search(w,cursor?{...input,cursor}:input,options);
  assert.equal(body.unavailable,undefined);
  if(body.items.length<Number(input.limit||25)&&body.next)short+=1;
  ids.push(...body.items.map(item=>item.filmId));plans.add(body.work.plan);
  cursor=body.next||null;assert.ok(++pages<100);
 }while(cursor);
 assert.equal(new Set(ids).size,ids.length,'one result per Film');
 return {ids,plans:[...plans],short,pages};
}

const w=world();
// browse: the owner's rows are the candidate set, inside and outside the Watchlist; a consumed and a never subscribed Film are absent.
{
 const got=await all(w,{anticipated:'true'});
 assert.deepEqual(got.ids,subscribed);assert.deepEqual(got.plans,['set:anticipated']);
 assert.deepEqual((await all(w,{anticipated:'true',limit:'2'})).ids,subscribed,'pagination');
 assert.deepEqual((await all(w,{anticipated:'true',direction:'desc'})).ids,[...subscribed].reverse());
 assert.deepEqual((await all(w,{anticipated:'true',watchlist:'true'})).ids,['film:a04','film:a28'],'AND with the Watchlist filter');
 assert.deepEqual((await all(w,{anticipated:'true',year_min:'2010'})).ids,['film:a17','film:a25','film:a28']);
 assert.deepEqual((await all(w,{anticipated:'false'})).ids,films.map(film=>film.id).filter(id=>!subscribed.includes(id)),'false keeps the rest, the consumed Film included');
 const body=await search(w,{anticipated:'true'});
 assert.equal(body.capabilities.filters.anticipated,'available');
}
// above the set bound the existing walk applies and yields the same sequence
{
 const got=await all(w,{anticipated:'true',limit:'2'},{setMax:3,workBound:7});
 assert.deepEqual(got.ids,subscribed);assert.deepEqual(got.plans,['walk']);assert.ok(got.short>0,'short pages with a continuation');
}
// with q: relevance walks the term index and filters each row; alphabetical agrees; a cursor of another filter is refused
{
 const got=await all(w,{q:'ночь',anticipated:'true'},{workBound:5});
 assert.deepEqual([...got.ids].sort(),subscribed);assert.deepEqual(got.plans,['relevance']);assert.ok(got.short>0&&got.pages>1);
 assert.deepEqual((await all(w,{q:'ночь',sort:'alphabetical',anticipated:'true'})).ids,subscribed);
 assert.deepEqual((await all(w,{q:'ночь 17',anticipated:'true'})).ids,['film:a17']);
 const first=await search(w,{anticipated:'true',limit:'2'});
 await assert.rejects(search(w,{limit:'2',cursor:first.next}),error=>error.code==='cursor_mismatch');
 await assert.rejects(search(w,{anticipated:'yes'}),error=>error.http===400&&error.reason==='invalid_anticipated');
}
// an exact typed id is not removed by the filter
{
 const body=await search(w,{q:'tmdb_603',anticipated:'true'});
 assert.deepEqual(body.items.map(item=>[item.kind,item.filmId]),[['identity','film:a02']]);
}
// nothing subscribed is an empty answer, not a refusal
{
 const body=await search(world({subscribe:[]}),{anticipated:'true'});
 assert.deepEqual([body.items,body.unavailable,body.next],[[],undefined,undefined]);
}
// an absent table or a Diary domain that cannot answer refuses the facet alone: never the unfiltered or a silently empty catalog
{
 const refused=[{kind:'filter',facet:'anticipated',capability:'unavailable',reason:'anticipation_unavailable'}];
 const held=world();
 sql(held.file,`INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','held',2,1,'${T}');`);
 for(const broken of [world({upTo:94,table:false}),held]){
  for(const input of [{anticipated:'true'},{anticipated:'false'},{q:'ночь',anticipated:'true'}]){
   const body=await search(broken,input);
   assert.deepEqual([body.items,body.unavailable,body.capabilities.filters.anticipated],[[],refused,'unavailable']);
  }
  assert.equal((await search(broken,{})).items.length,25,'every other search is unchanged');
 }
}
// a removed subscription leaves the list, between two pages too; the unfiltered catalog keeps the Film
{
 const removed=world();
 const first=await search(removed,{anticipated:'true',limit:'2'});
 assert.deepEqual(first.items.map(item=>item.filmId),['film:a01','film:a04']);
 for(const id of ['film:a01','film:a17'])await clearAnticipation(removed.env,id);
 assert.deepEqual((await search(removed,{anticipated:'true',limit:'2',cursor:first.next})).items.map(item=>item.filmId),['film:a09','film:a25']);
 assert.deepEqual((await all(removed,{anticipated:'true'})).ids,['film:a04','film:a09','film:a25','film:a28']);
 assert.equal((await search(removed,{})).items.length,25);
}
// the list becomes unreadable after the first page: the continuation is refused, not ended as if the list were complete
{
 const lost=world();
 const first=await search(lost,{anticipated:'true',limit:'2'});
 sql(lost.file,`INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','held',2,1,'${T}');`);
 const body=await search(lost,{anticipated:'true',limit:'2',cursor:first.next});
 assert.deepEqual([body.items,body.next,body.unavailable.map(item=>item.facet)],[[],undefined,['anticipated']]);
}
// reads only, and the predicate is served by the existing viewing index
{
 assert.ok(w.statements.every(text=>/^\s*(SELECT|WITH|EXPLAIN)/i.test(text)));
 const plan=(await w.env.DB.prepare('EXPLAIN QUERY PLAN '+ACTIVE_ANTICIPATION_SQL).bind().all()).results;
 assert.match(JSON.stringify(plan),/personal_viewing_film_date/);
}
// AIR-1035 «Недосмотрено»: a mark names a storage id; only a trusted, non-conflicting claim of a Film makes it started. An unreadable mark store refuses the facet.
{
 const w2=world();
 const claim=(film,scheme,value,trusted=1)=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${film}','${scheme}','${value}',${trusted},0);`;
 sql(w2.file,[claim('film:a02','tmdb','603'+'0'),claim('film:a04','letterboxd','Ab12'),claim('film:a09','letterboxd','Zz99',0)].join(''));
 const marks={ok:true,ids:['tmdb_6030','Ab12','Zz99','missing']};
 const run=(input,started)=>Reader.searchFilms(w2.env,input,{...deps(),started}).then(answer=>answer.body);
 const got=await run({started:'true'},async()=>marks);
 assert.deepEqual([got.items.map(item=>item.filmId),got.work.plan],[['film:a02','film:a04'],'set:started']);
 assert.deepEqual((await run({started:'true'},async()=>({ok:true,ids:[]}))).items,[]);
 for(const broken of [async()=>({ok:false}),async()=>{throw new Error('boom');},undefined]){
  const body=await run({started:'true'},broken);
  assert.deepEqual([body.items,body.unavailable],[[],[{kind:'filter',facet:'started',capability:'unavailable',reason:'started_unavailable'}]]);
 }
}
// AIR-1035 «Есть в архиве»: only the `archive` marks of the injected programme set; the same sequence by the set plan and by the driver of a large set.
{
 const w3=world();
 const marks=new Map([['film:a02','archive'],['film:a05','soon'],['film:a07','archive'],['film:a11','archive']]);
 const programme=state=>async()=>({state,marks});
 const run=(input,read,options)=>Reader.searchFilms(w3.env,input,{...deps(options),programme:read}).then(answer=>answer.body);
 const got=await run({archive:'true'},programme('complete'));
 assert.deepEqual([got.items.map(item=>item.filmId),got.work.plan,got.programme],[['film:a02','film:a07','film:a11'],'set:archive',{state:'complete'}]);
 const first=await run({archive:'true',limit:'2'},programme('incomplete'),{setMax:2});
 assert.deepEqual([first.items.map(item=>item.filmId),first.work.plan,first.programme],[['film:a02','film:a07'],'archive',{state:'incomplete'}]);
 assert.deepEqual((await run({archive:'true',limit:'2',cursor:first.next},programme('complete'),{setMax:2})).items.map(item=>item.filmId),['film:a11']);
 for(const broken of [programme('unavailable'),async()=>{throw new Error('boom');},undefined]){
  const body=await run({archive:'true'},broken);
  assert.deepEqual([body.items,body.unavailable],[[],[{kind:'filter',facet:'archive',capability:'unavailable',reason:'programme_unavailable'}]]);
 }
}
console.log('film-anticipation-catalog: ok');
