import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-935 (ADR 0243 S7), review P1.2 and P1.3: the Main consumer against the REAL contract. The search pages come from the real
// `filmSearchResponse` over a real-schema D1 stand-in (full migration chain, derived term index written by the real row builder) and the detail
// answers from the real `filmDetailVerdict`; nothing in a body is invented by this test. The bodies are then fed to the shipped
// `public/catalog-search.js` and `public/app.js`. Offline: no network, no object storage, no Worker, no production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';
import {filmDetailVerdict} from '../src/film-detail-route.js';
import {scoped} from '../scripts/bundle-scope.mjs';

const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
const T='2026-12-05T00:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const inline=({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>q(params[i++]));};
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};

// ---- a real-schema corpus ------------------------------------------------------------------------------------------------------
const FILMS={
 'film:tmdb:603':{title:'Матрица',original:'The Matrix',aliases:['Матрица: Перезагрузка-1'],year:1999,watch:true,claims:[['tmdb','603'],['letterboxd','matrix1999']]},
 'film:tmdb:700':{title:'Жара',original:'Heat',aliases:['Heat 1995'],year:1995,watch:false,claims:[['tmdb','700']]}, // outside the Watchlist, no shows
 'film:old:603':{title:null,original:'The Matrix (old row)',aliases:[],year:null,watch:false,claims:[]},
};
const file=migrated();
let script=OPEN+';\n';
for(const [id,film] of Object.entries(FILMS)){
 script+=`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(film.original)},${q(T)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(T)});\n`;
 for(const alias of film.aliases)script+=`INSERT INTO film_alias (film_id,kind,value) VALUES (${q(id)},'alias',${q(alias)});\n`;
 for(const [scheme,value] of film.claims)script+=`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,0);\n`;
 if(film.year!=null)script+=`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES (${q(id)},1,${film.year},120,NULL,NULL,NULL,'["Drama"]',1,'{}','k-${id}','0',${q(T)});\n`;
 if(film.watch)script+=`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(id)},${q(T)});\n`;
 const rows=Index.buildFilmSearchRows({filmId:id,displayTitle:film.title,originalTitle:film.original,aliases:film.aliases});
 for(const statement of Index.planFilmSearchReplace(rows))script+=inline(statement)+';\n';
}
script+=`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old:603','film:tmdb:603',${q(T)});\n`;
exec(file,script);
const env={DB:d1Standin(file),R2:new Proxy({},{get(){throw new Error('object storage must not be touched');}})};
globalThis.fetch=()=>{throw new Error('network must not be touched');};
// The display-title responsibility is the only stub (as in the reader's and the detail route's own suites): one answer per Film.
const TITLE={'film:tmdb:603':'Матрица','film:tmdb:700':'Жара'};
const displayTitles=async ids=>({titles:new Map(ids.map(id=>[id,TITLE[id]?{value:TITLE[id],tier:'automatic',source:'tmdb'}:{value:null,tier:'none',source:null,held:[],rejected:[]}])),resolverVersion:'real-contract-1'});
const authority=async()=>({state:'open',generation:2});
const searchBody=async(params)=>{const answer=await Reader.filmSearchResponse(env,params,{authority,displayTitles});assert.equal(answer.http,200,JSON.stringify(answer.body));return answer.body;};
const detail=async segment=>{const verdict=await filmDetailVerdict(env,segment,{displayTitles});return {status:verdict.apiStatus,body:verdict};};

const CS=new Function(fs.readFileSync('public/catalog-search.js','utf8')+'\nreturn CatalogSearch;')();

// ---- 1. a real search page, rendered by the consumer, opens a real detail read of the same Film --------------------------------
const browse=await searchBody({sort:'alphabetical',limit:25});
assert.equal(browse.contract,'film-search/1');
const entries=CS.entriesOf(browse);
const cards=entries.filter(entry=>entry.type==='film');
assert.deepEqual(cards.map(entry=>entry.item.filmId).sort(),['film:tmdb:603','film:tmdb:700'],'a Film outside the Watchlist and without shows is in the whole catalog');
assert.ok(cards.every(entry=>!/film:old:603/.test(entry.item.filmId)),'a redirect source is not a result');
const matrix=cards.find(entry=>entry.item.filmId==='film:tmdb:603').item,heat=cards.find(entry=>entry.item.filmId==='film:tmdb:700').item;
assert.equal(matrix.inWatchlist,true);assert.equal(heat.inWatchlist,false,'outside the Watchlist');
assert.equal(matrix.permalink,null,'the reader emits no permalink; the consumer derives it from film.id only');
for(const item of [matrix,heat]){
 const href=CS.filmLink(item.filmId);
 assert.equal(href,'/film/'+encodeURIComponent(item.filmId));
 const segment=decodeURIComponent(href.slice('/film/'.length));
 const opened=await detail(segment);
 assert.equal(opened.status,200);assert.equal(opened.body.verdict,'found');assert.equal(opened.body.filmId,item.filmId);
 assert.equal(opened.body.permalink,href,'the card link equals the detail route\'s own canonical permalink');
 assert.equal(opened.body.display.title.value,CS.titleView(item).text,'card title and detail title are the same current title');
}
// original and alias parity: a search by the original title or by an alias finds the same Film, shows the same current title and says how it matched
for(const [text,expected] of [['the matrix','film:tmdb:603'],['Перезагрузка','film:tmdb:603'],['heat 1995','film:tmdb:700']]){
 const found=CS.entriesOf(await searchBody({q:text,limit:25})).filter(entry=>entry.type==='film');
 assert.equal(found[0]?.item.filmId,expected,text);
 assert.equal(CS.titleView(found[0].item).text,TITLE[expected],text+': the current title, not the matched alias');
 assert.ok(CS.matchNote(found[0].item),text+': the consumer says which name matched');
}
// typed ids go through the real identity read
for(const [text,verdict] of [['tmdb_603','found'],['tmdb_424242','absent']]){
 const body=await searchBody({q:text});
 const first=body.items[0];
 assert.equal(first.kind,'identity');assert.equal(first.verdict,verdict,text);
 const view=CS.entriesOf(body);
 assert.ok(view.length>=1);
}

// ---- 2. app.js: the canonical route survives a successful detail read (review P1.2) ---------------------------------------------
const AVAILABILITY=scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n';
function appContext(href){
 const history=[];
 const element=()=>({innerHTML:'',textContent:'',hidden:false,value:'',dataset:{},style:{},attrs:{},classList:{toggle(){},add(){},remove(){},contains(){return false;}},setAttribute(){},getAttribute(){return null;},removeAttribute(){},addEventListener(){},focus(){},querySelector(){return null;},querySelectorAll(){return [];},closest(){return null;}});
 const nodes=new Map();
 const window={scrollY:0,scrollTo(){},addEventListener(){},location:{href},history:{state:null,replaceState(state,_t,url){history.push(['replace',url]);window.location.href=new URL(url,window.location.href).href;},pushState(state,_t,url){history.push(['push',url]);window.location.href=new URL(url,window.location.href).href;}}};
 const document={documentElement:{classList:{toggle(){},add(){},remove(){}}},activeElement:null,querySelector(sel){if(!nodes.has(sel))nodes.set(sel,element());return nodes.get(sel);},querySelectorAll(){return [];},addEventListener(){}};
 const ctx=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,JSON,Promise,AbortController,window,document,sessionStorage:{getItem:()=>null,setItem(){}},localStorage:{getItem:()=>null,setItem(){}},setTimeout(){return 0;},clearTimeout(){},fetch:()=>Promise.reject(new Error('no network'))});
 vm.runInContext(AVAILABILITY+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/catalog-search.js','utf8')+'\n'+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),ctx);
 return {ctx,window,history,run:code=>vm.runInContext(code,ctx)};
}
const TARGET='/?catalog=1&q=%D0%BC%D0%B0%D1%82%D1%80%D0%B8%D1%86%D0%B0';
const RETURN='?return='+encodeURIComponent(TARGET);
async function canonicalize(segment,at){
 const app=appContext('https://iptv.example'+at);
 const opened=await detail(segment);
 assert.equal(opened.status,200,segment);
 app.ctx.__body=JSON.parse(JSON.stringify(opened.body));
 app.run(`filmScreen=${JSON.stringify(segment)};typedFilmReads.set(filmScreen,{state:'found',body:__body,token:null,refreshing:false,at:Date.now(),run:null});canonicalizeFilmUrl()`);
 return {url:new URL(app.window.location.href),screen:app.run('filmScreen'),history:app.history,body:opened.body};
}
{
 // found: the explicitly opened canonical Film route stays, even though the Film has exactly one verified TMDB claim
 const kept=await canonicalize('film:tmdb:603','/film/film%3Atmdb%3A603'+RETURN);
 assert.equal(kept.body.verdict,'found');
 assert.equal(kept.url.pathname,'/film/film%3Atmdb%3A603','the film.id permalink is not rewritten to /film/tmdb_603');
 assert.equal(kept.screen,'film:tmdb:603');assert.deepEqual(kept.history,[],'no history write at all');
 assert.equal(kept.url.searchParams.get('return'),TARGET,'the return target is intact');
 // a Film outside the Watchlist with no shows behaves the same
 const outside=await canonicalize('film:tmdb:700','/film/film%3Atmdb%3A700'+RETURN);
 assert.equal(outside.url.pathname,'/film/film%3Atmdb%3A700');assert.deepEqual(outside.history,[]);
 // redirected: a merged Film moves in place to the surviving Film's own film.id route, same entry, same return target
 const moved=await canonicalize('film:old:603','/film/film%3Aold%3A603'+RETURN);
 assert.equal(moved.body.verdict,'redirected');
 assert.equal(moved.url.pathname,'/film/film%3Atmdb%3A603');assert.equal(moved.screen,'film:tmdb:603');
 assert.deepEqual(moved.history.map(entry=>entry[0]),['replace'],'replaceState, never a new history entry');
 assert.equal(moved.url.searchParams.get('return'),TARGET);
 // legacy spellings keep their behaviour: a Letterboxd id with one verified TMDB claim is still moved to the TMDB permalink
 const legacy=await canonicalize('matrix1999','/film/matrix1999'+RETURN);
 assert.equal(legacy.body.verdict,'found');
 assert.equal(legacy.url.pathname,'/film/tmdb_603','legacy canonicalisation is unchanged');
}
{
 // direct reload and a copied link: the grammar reads the canonical route back to the same Film id
 const app=appContext('https://iptv.example/film/film%3Atmdb%3A603'+RETURN);
 assert.equal(app.run('filmIdFromLocation()'),'film:tmdb:603','a reload of the permalink resolves the same Film');
 // modified click / open in a new tab: the browser keeps the real href, the SPA does not intercept it
 app.run(`globalThis.__opened=[];openFilm=id=>__opened.push(id)`);
 let prevented=0;
 const link={dataset:{filmId:'film:tmdb:603'},href:'/film/film%3Atmdb%3A603'};
 const target=sel=>({closest(selector){return selector==='a.film-open'?link:null;}});
 for(const event of [{metaKey:true},{ctrlKey:true},{shiftKey:true},{button:1}]){
  app.ctx.__event={target:target(),preventDefault(){prevented++;},stopPropagation(){},...event};
  app.run('onMovieClick(__event)');
 }
 assert.equal(prevented,0,'modified clicks are left to the browser (new tab keeps the permalink)');
 assert.deepEqual(JSON.parse(JSON.stringify(app.run('__opened'))),[],'no SPA navigation on a modified click');
 app.ctx.__event={target:target(),preventDefault(){prevented++;},stopPropagation(){}};
 app.run('onMovieClick(__event)');
 assert.equal(prevented,1);assert.deepEqual(JSON.parse(JSON.stringify(app.run('__opened'))),['film:tmdb:603'],'a plain click opens the Film by its id in the SPA');
}
console.log('Catalog search consumer contract: real-schema search and detail bodies, canonical film.id permalink kept on found and redirected reads, legacy TMDB/LID routes unchanged, modified clicks and reload passed');
