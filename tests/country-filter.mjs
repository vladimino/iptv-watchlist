// AIR-1236: «Страны», multi-select with OR: the /films reader and its option list on the real schema, the main page rules, the address, scenarios and filter memory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {scoped} from '../scripts/bundle-scope.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';

const T='2026-12-28T00:00:00.000Z';
const lit=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const inline=({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>lit(params[i++]));};
const file=migrated();
const corpus=[['film:a','Альфа',['US']],['film:b','Бета',['FR','US']],['film:c','Гамма',['FR']],['film:d','Дельта',['JP']],['film:e','Эхо',[]]];
let script='';
for(const [id,title,codes] of corpus){
 script+=`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${lit(id)},1,NULL,'${T}');\n`;
 codes.forEach((code,i)=>{script+=`INSERT INTO film_production_country (film_id,country_code,position) VALUES (${lit(id)},'${code}',${i});\n`;});
 for(const statement of Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId:id,displayTitle:title,originalTitle:null,aliases:[]})))script+=inline(statement)+';\n';
}
sql(file,script);
const seen=[];
const env={DB:d1Standin(file,{onQuery:text=>seen.push(text),onBatch:list=>seen.push(...list.map(item=>item.text))})};
const deps={authority:async()=>({state:'open',generation:1}),displayTitles:async ids=>({titles:new Map(ids.map(id=>[id,{value:corpus.find(row=>row[0]===id)[1],tier:'automatic'}])),resolverVersion:'t'})};
const ids=async(input,options)=>(await Reader.searchFilms(env,input,{...deps,...options&&{options}})).body.items.map(item=>item.filmId);

// OR inside the selection, AND with the rest; a Film without stored countries matches none. The set plan and the walk answer alike.
for(const options of [undefined,{setMax:1,workBound:50}]){
 assert.deepEqual(await ids({country:'US'},options),['film:a','film:b']);
 assert.deepEqual(await ids({country:'US,FR'},options),['film:a','film:b','film:c']);
 assert.deepEqual(await ids({country:'US,JP',q:'альфа',sort:'alphabetical'},options),['film:a']);
 assert.deepEqual(await ids({country:'DE'},options),[]);
}
assert.deepEqual(await ids({}),['film:a','film:b','film:c','film:d','film:e']);
assert.equal((await ids({country:'US',q:'бета'})).join(),'film:b','relevance order');
const digest=input=>Reader.queryDigest(Reader.parseFilmSearchRequest(input));
assert.equal(digest({country:'FR,US'}),digest({country:'US,FR,US'}),'one selection, one cursor');
assert.notEqual(digest({country:'US'}),digest({}));
for(const country of ['us','US;FR','USA',Array(51).fill('US').join(',')])assert.throws(()=>Reader.parseFilmSearchRequest({country}),error=>error.reason==='invalid_country',country);
assert.ok(seen.some(text=>/film_production_country INDEXED BY film_production_country_by_code/.test(text)),'the candidate source is the (country_code, film_id) index');
const plan=sqliteSync([file],{input:"EXPLAIN QUERY PLAN SELECT film_id FROM film_production_country INDEXED BY film_production_country_by_code WHERE country_code IN (SELECT value FROM json_each('[\"US\"]')) LIMIT 1;\n",encoding:'utf8'});
assert.match(plan.stdout,/SEARCH film_production_country USING (COVERING )?INDEX film_production_country_by_code/);

// The option list: the most frequent first, no write.
const listed=await Reader.filmCountryOptions(env);
assert.deepEqual(listed,{http:200,body:{contract:'film-countries/1',countries:['FR','US','JP']}});

// An unreadable table refuses the facet and the list; neither is an empty result.
const broken={DB:d1Standin(file,{onQuery:text=>{if(/film_production_country/.test(text))throw new Error('no such table: film_production_country');}})};
const refused=(await Reader.searchFilms(broken,{country:'US'},deps)).body;
assert.deepEqual(refused.unavailable,[{kind:'filter',facet:'country',capability:'unavailable',reason:'countries_unavailable'}]);
assert.deepEqual(refused.items,[]);
assert.equal((await Reader.filmCountryOptions(broken)).http,503);

// ---- the main page --------------------------------------------------------------------------------------------------------------
const AVAILABILITY_LIB=scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n';
const context=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams});
vm.runInContext(AVAILABILITY_LIB+fs.readFileSync('public/countries.js','utf8')+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),context);
const run=code=>vm.runInContext(code,context);
run(`CUTOFF=1000000000000;WINDOW_START=CUTOFF-72*3600000;WINDOW_END=CUTOFF+24*3600000;const show=()=>[{channel:'Первый',start:CUTOFF-3600000,offset:-1}];
films=[['a',['US']],['b',['FR','US']],['c',['FR']],['e',undefined]].map(([id,countries])=>({id,title:id,original:id,aliases:[],year:2020,runtime:90,genres:[],directors:[],actors:[],shows:show(),countries}));enrichment={films:{}};`);
const visible=()=>[...run('visibleFilms().map(f=>f.id)')].sort();
run('state.countries=new Set(["US","FR"])');
assert.deepEqual(visible(),['a','b','c']);
run('state.countries=new Set(["US"]);facetCatalog=buildFacetCatalog()');
assert.deepEqual(visible(),['a','b']);
assert.deepEqual(JSON.parse(run('JSON.stringify(facetCatalog.countries.map(i=>[i.value,i.label,i.count]).sort())')),[['FR','Франция',2],['US','США',2]],'the counts ignore the group\'s own selection');
assert.equal(run('hasAnyCountry(undefined,new Set(["US"]))'),false);
const url=run('state.countries=new Set(["US","FR"]);urlForState("https://iptv.example/").search');
assert.equal(url,'?country=FR&country=US');
assert.deepEqual([...run(`readUrlState(new URL("https://iptv.example/${url}&country=bad")).countries`)].sort(),['FR','US']);
assert.notEqual(run('filterStateKey(state)'),run('filterStateKey({...state,countries:new Set()})'),'Finds are read again');

// ---- /films, scenarios and filter memory -----------------------------------------------------------------------------------------
const CS=new Function(fs.readFileSync('public/catalog-search.js','utf8')+'\nreturn CatalogSearch;')();
const read=CS.readHref('https://iptv.example/films?ccountry=US,FR,zz1');
assert.equal(read.filters.country,'FR,US');
assert.match(CS.requestPath({filters:read.filters}),/[?&]country=FR%2CUS(&|$)/);
const presets=new Function(fs.readFileSync('src/filter-presets.js','utf8')+'\nreturn normalizePresetQuery;')();
assert.equal(presets('country=US&country=FR&country=bad'),'country=FR&country=US');
assert.equal(presets('page=films&ccountry=FR%2CUS'),'page=films&ccountry=FR%2CUS');
assert.equal(presets('page=films&ccountry=bad'),'page=films');
const Memory=new Function(fs.readFileSync('public/filter-memory.js','utf8')+'\nreturn FilterMemory;')();
assert.equal(Memory.pick('main','country=US&country=FR&q=x'),'country=US&country=FR');
assert.equal(Memory.pick('films','ccountry=US'),'ccountry=US');
console.log('Country filter: ok');
