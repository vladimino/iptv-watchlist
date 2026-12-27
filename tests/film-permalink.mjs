// AIR-387, ADR 0243 decision 5: one permanent URL per film, `/film/film%3A…` built from the server-proved `film.id`. The Letterboxd id and `tmdb_<n>` stay spellings
// that open the same page and move to it, and a verified catalog-only film has a full internal page whatever its shows or prediction say. Local stand-ins only: no network, no TMDB.
import {sectionsOf,FILM_SECTIONS_QUERY} from './support/film-page-sections-fixture.mjs';
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {composeWatchlist} from '../src/domain/watchlist-composition.js';
import {scoped} from '../scripts/bundle-scope.mjs';

const source=scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,'');
const nodes=new Map(),classes=new Set(),stack=[],fetches=[];let index=-1;
const element=selector=>({selector,innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,open:false,dataset:{},style:{},classList:{toggle(){},add(){},remove(){},contains(){return false;}},setAttribute(){},getAttribute(){return null;},removeAttribute(){},addEventListener(){},removeEventListener(){},focus(){},querySelector(){return null;},querySelectorAll(){return [];},closest(){return null;},contains(){return false;},appendChild(){},remove(){}});
const query=selector=>{if(!nodes.has(selector))nodes.set(selector,element(selector));return nodes.get(selector);};
const window={
 scrollY:0,scrollTo(_x,y){window.scrollY=y;},location:{href:'https://iptv.example/'},
 history:{
  get state(){return index>=0?stack[index].state:null;},
  pushState(state,_t,url){stack.splice(index+1);stack.push({href:new URL(url,window.location.href).href,state});index++;window.location.href=stack[index].href;},
  replaceState(state,_t,url){const href=new URL(url,window.location.href).href;if(index<0){stack.push({href,state});index=0;}else stack[index]={href,state};window.location.href=href;},
  back(){if(index<=0)return;index--;window.location.href=stack[index].href;run('onHistoryNavigation()');},
 },
};
const document={documentElement:{classList:{toggle(name,on){if(on)classes.add(name);else classes.delete(name);},add(name){classes.add(name);},remove(name){classes.delete(name);}}},querySelector:query,querySelectorAll(){return [];},addEventListener(){}};
const plan=new Map();
let programmeFilms=[];
const live=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,JSON,window,document,
 sessionStorage:{getItem:()=>null,setItem(){}},localStorage:{getItem:()=>null,setItem(){}},
 fetch(url,options){
  const text=String(url);fetches.push({url:text,method:options?.method||'GET'});
  const path=text.split('?')[0];
  if(path.startsWith('/api/catalog/film-id/'))assert.equal(text,path+FILM_SECTIONS_QUERY,'the page reads the Film with its four sections');
  if(path.startsWith('/api/catalog/film-id/')&&!plan.has(path)){
   const segment=decodeURIComponent(path.split('/film-id/')[1]||'');
   const movie=/^tmdb_([1-9]\d{0,11})$/.exec(segment);
   const row=programmeFilms.find(item=>String(item.id)===segment||item.filmId===segment);
   const proven=row?.tmdbLink?.status==='resolved'&&row.tmdbLink.link?.type==='movie'?String(row.tmdbLink.link.id):null;
   const body=movie?{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:'+movie[1],requested:{scheme:'tmdb_movie',value:movie[1]},display:{state:'resolved',title:{value:''}},claims:[{scheme:'tmdb',value:movie[1]}]}:{contract:'film-detail/1',verdict:'found',filmId:row?.filmId||'film:'+segment,requested:{scheme:'letterboxd_lid',value:segment},display:{state:'resolved',title:{value:''}},claims:proven?[{scheme:'letterboxd',value:segment},{scheme:'tmdb',value:proven}]:[{scheme:'letterboxd',value:segment}]};
   body.sections=sectionsOf(row||{catalogOnly:true,shows:[]},row?vm.runInContext('enrichment',live).films?.[row.id]||{}:{});
   return Promise.resolve({ok:true,status:200,json:async()=>body,headers:{get(){return null;}}});
  }
  const answer=plan.get(path);
  if(answer instanceof Error)return Promise.reject(answer);
  const {status=500,body={}}=answer||{};
  return Promise.resolve({ok:status>=200&&status<300,status,json:async()=>typeof body==='function'?body():body,headers:{get(){return null;}}});
 }});
vm.runInContext(source,live);
const run=(code,input)=>{live.input=input;return vm.runInContext(code,live);};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const html=id=>query(id).innerHTML;

const movie=n=>({status:'resolved',reason:null,link:{type:'movie',id:String(n)},links:[],attributes:{types:['movie'],ids:[String(n)]}});
const tv=n=>({status:'resolved',reason:null,link:{type:'tv',id:String(n)},links:[],attributes:{types:['tv'],ids:[String(n)]}});
const lid=(id,tmdbId,tmdbLink,extra={})=>({id,title:'Фильм '+id,original:'Original '+id,year:2001,runtime:100,genres:['Драма'],directors:[],actors:[],shows:[],synopsis:'секретный сюжет',tmdbId,...(tmdbLink===undefined?{}:{tmdbLink}),filmId:tmdbId&&/^[1-9]\d*$/.test(tmdbId)?'film:tmdb:'+tmdbId:'film:'+id,...extra});
const realNow=Date.now,now=Date.now(),hour=3600000;
const setFilms=list=>{programmeFilms=list;live.listFilms=list;run('films=listFilms');};
const reset=({programmeReady=true}={})=>{
 plan.clear();fetches.length=0;programmeFilms=[];stack.length=0;index=-1;window.location.href='https://iptv.example/';
 run(`films=[];report={runId:'G1',people:{directors:[],actors:[]},updatedAt:'2026-10-24T12:00:00Z',window:{from:${now-72*hour},to:${now+24*hour}}};enrichment={profile:null,films:{}};urlReady=true;typedFilmReads.clear();findsSource={films:[],programmeRunId:null,generatedAt:null,ready:false,error:false,watchedMarkEnabled:false};programmeReady=${programmeReady};programmeRefreshError=false;filmScreen=null;filmHistory={filmId:null,status:'idle',events:[],data:null,error:null,truncated:false,token:0};similarMarkup=''`);
};

// ---- 1. Which films have a link: only a proven canonical film.id, never a spelling built from a TMDB number or a Letterboxd id ----
reset();
setFilms([lid('heat-1995','42',movie(42))]);
assert.equal(run('filmPermalinkId(listFilms[0])'),'film:tmdb:42');
assert.equal(run('filmPath(listFilms[0])'),'/film/tmdb:42');
for(const [name,film,expected] of [
 ['a canonical id on the row itself',{id:'film:20o6',title:'x'},'film:20o6'],['filmId wins over a legacy id',{id:'a',filmId:'film:a'},'film:a'],
 ['no filmId, a proven movie link',{...lid('a','42',movie(42)),filmId:undefined},''],['no filmId, a tmdb_ id',{id:'tmdb_42',tmdbId:'42',canonicalIdentity:'tmdb:42'},''],['a filmId that is not canonical',{id:'a',filmId:'tmdb_42'},'']]){
 assert.equal(run('filmPermalinkId(input)',film),expected,name);
 assert.equal(run('filmPath(input)',film),expected?'/film/'+expected.slice(5):null,name);
}
setFilms([{...lid('a','42',movie(42)),filmId:undefined}]);
{
 const bare=run('card(listFilms[0])');
 assert.doesNotMatch(bare,/film-open|data-film-route|href="\/film\//,'an unproven row renders as plain text');
 assert.match(bare,/Фильм a/);
}

// ---- 2. The programme card links to the permalink; the alias route opens the same film ----
setFilms([lid('heat-1995','42',movie(42)),lid('plain','77',undefined)]);
const card=run('card(listFilms[0])'),plain=run('card(listFilms[1])');
assert.match(card,/<a class="film-open" href="\/film\/tmdb:42" data-film-id="film:tmdb:42">/,'the card links the canonical id');
assert.match(card,/data-film-route="film:tmdb:42"/);
assert.match(plain,/<a class="film-open" href="\/film\/tmdb:77" data-film-id="film:tmdb:77">/);
{
 run('resolveFilm("tmdb_42")');run('resolveFilm("heat-1995")');run('resolveFilm("tmdb_77")');
 await tick();await tick();
 const viaTmdb=run('resolveFilm("tmdb_42")'),viaLid=run('resolveFilm("heat-1995")');
 assert.deepEqual([viaTmdb.source,viaTmdb.status,viaTmdb.film.id,viaTmdb.alias],['programme','ready','heat-1995',true],'the permalink resolves to the programme film');
 assert.deepEqual([viaLid.source,viaLid.status,viaLid.film.id],['programme','ready','heat-1995'],'the Letterboxd id still resolves');
 assert.equal(run('resolveFilm("tmdb_77").status'),'ready','a legacy catalog read still in flight does not replace the typed verdict');
}
assert.equal(fetches.filter(entry=>/themoviedb|letterboxd\.com/.test(entry.url)).length,0);

// AIR-697: a composed Watchlist member whose canonical Film is localized (response of the bundled GETs: Russian title, separate original, the Letterboxd title as alias) opens under both permalinks and is found by every name.
setFilms([lid('21io','6950',movie(6950),{title:'Эпидемия',original:'Outbreak',aliases:['Outbreak (Letterboxd)']})]);
{
 run('resolveFilm("tmdb_6950")');run('resolveFilm("21io")');
 await tick();await tick();
 const viaTmdb=run('resolveFilm("tmdb_6950")'),viaLid=run('resolveFilm("21io")');
 assert.deepEqual([viaTmdb.film.id,viaTmdb.film.title,viaLid.film.id,viaLid.film.title],['21io','Эпидемия','21io','Эпидемия'],'both permalinks show the localized title');
 assert.match(run('card(listFilms[0])'),/Эпидемия/);
 const names=run('searchEntry(listFilms[0]).names');
 for(const name of ['эпидемия','outbreak','outbreak letterboxd'])assert.ok(names.includes(name),'searchable by '+name);
 assert.equal(run('listFilms.length'),1,'one card, no duplicate');
}

// Opening by the alias moves the URL to the permalink in place: same entry, same `return`, nothing new in the history.
reset();
setFilms([lid('heat-1995','42',movie(42))]);
window.history.replaceState(null,'','https://iptv.example/?q=heat');
window.history.pushState({iptvFilm:'heat-1995',iptvHome:'/?q=heat'},'','https://iptv.example/film/heat-1995?return=%2F%3Fq%3Dheat');
const before=stack.length;
plan.set('/api/catalog/film-id/heat-1995',{status:200,body:{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:42',requested:{scheme:'letterboxd_lid',value:'heat-1995'},display:{state:'resolved',title:{value:'Фильм heat-1995'}},claims:[{scheme:'letterboxd',value:'heat-1995'},{scheme:'tmdb',value:'42'}]}});
run('filmScreen=null;applyFilmScreen("heat-1995")');
await tick();await tick();
assert.equal(new URL(window.location.href).pathname,'/film/tmdb:42','the visible URL is the permanent one');
assert.equal(new URL(window.location.href).searchParams.get('return'),'/?q=heat','the return target survives');
assert.equal(stack.length,before,'no new history entry');
assert.equal(run('filmScreen'),'film:tmdb:42');
assert.equal(query('#film-screen-title').textContent,'Фильм heat-1995');
assert.equal(query('#film-screen').dataset.filmId,'film:tmdb:42');
// An unproven film is not rewritten, and a reload of the alias still opens it.
reset();
setFilms([lid('plain','77',undefined)]);
window.history.replaceState(null,'','https://iptv.example/film/plain?return=%2F');
run('filmScreen=null;applyFilmScreen("plain")');
assert.equal(new URL(window.location.href).pathname,'/film/plain');

// ---- 3. A catalog-only film: the permanent read, every state ----
const entry=(n,extra={})=>({id:'tmdb_'+n,filmId:'film:tmdb:'+n,tmdbId:String(n),canonicalIdentity:'tmdb:'+n,title:'Каталожный '+n,original:'Catalog '+n,year:2020,runtime:101,genres:['Триллер'],poster:null,url:'https://www.themoviedb.org/movie/'+n,directors:[{id:'tmdb_director/1',name:'Режиссёр'}],actors:[{id:'tmdb_actor/2',name:'Актёр'}],shows:[],availableNow:false,nextStart:null,availableUntil:null,prediction:{predictedRating:4.6,probability4Plus:.8,confidence:'high',matchSignals:['Расследование'],mainRisk:'Медленный старт',moodIds:['dark']},fingerprint:{plotMechanics:['investigation'],moodIds:['dark'],execution:{}},...extra});
const answerOf=(n,extra={},runId='G1')=>{
 const film=entry(n,extra),sections=sectionsOf({catalogOnly:true,shows:film.shows},{prediction:film.prediction,fingerprint:film.fingerprint,actualRating:film.actualRating,watched:film.watched});
 return {contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:'+n,requested:{scheme:'tmdb_movie',value:String(n)},display:{state:'resolved',title:{value:film.title}},claims:[{scheme:'tmdb',value:String(n)}],sections:{metadata:{state:'resolved',year:film.year,runtime:film.runtime,genres:film.genres,originalTitle:film.original,poster:film.poster,synopsis:null,url:film.url},credits:{state:'resolved',people:[{personId:'person:1',role:'director',name:'Режиссёр'},{personId:'person:2',role:'actor',name:'Актёр'}]},...sections,availability:{...sections.availability,programmeRunId:runId}}};
};
const found=(n,extra,runId)=>({status:200,body:answerOf(n,extra,runId)});
const planFilm=(n,extra,runId)=>{const answer=found(n,extra,runId);plan.set('/api/catalog/film-id/tmdb_'+n,answer);plan.set('/api/catalog/film-id/film%3Atmdb%3A'+n,answer);};
const open=async id=>{run(`filmScreen=null;applyFilmScreen("${id}")`);for(let i=0;i<4;i++)await tick();};

reset();
planFilm(50);
await open('tmdb_50');
assert.deepEqual(fetches.map(f=>f.url),['/api/catalog/film-id/tmdb_50'+FILM_SECTIONS_QUERY],'one keyed read, no legacy catalog read');
assert.equal(query('#film-screen-title').textContent,'Каталожный 50');
assert.equal(query('#film-screen-status').textContent,'Только в каталоге');
assert.match(html('#film-screen-score'),/прогноз<\/p><strong>4\.6<\/strong>/,'the current prediction');
assert.match(html('#film-screen-score'),/ещё не ставил/,'complete coverage with no recorded fact');
assert.match(html('#film-screen-chips'),/Расследование/);
assert.match(html('#film-screen-credits'),/Режиссёр/);assert.match(html('#film-screen-credits'),/Актёр/);
assert.match(html('#film-screen-availability'),/Показов в программе нет\./,'zero shows is an honest placeholder');
assert.doesNotMatch(html('#film-screen-availability'),/Осталось показов/);
assert.match(html('#film-screen-synopsis'),/Синопсис не сохранён/);
assert.equal(html('#film-compare-result'),'','no compare result');
assert.equal(query('#film-screen-compare-link').hidden,false,'a catalog film can be compared too');
assert.match(html('#film-screen-actions'),/data-started-id=/,'a catalog film has the started control too');
assert.match(html('#film-screen-actions'),/class="letterboxd-link" href="https:\/\/letterboxd\.com\/tmdb\/50"/,'the AIR-384 redirect for a verified catalog film');
assert.doesNotMatch(html('#film-screen-actions'),/themoviedb\.org/,'the TMDB url is never the Letterboxd link');
assert.equal(run('currentFilm().catalogRoute'),true);
// A second open is served from the session cache.
await open('tmdb_50');assert.equal(fetches.length,1,'the keyed read is not repeated for the same film and programme run');

// Comparison on a catalog-only film: its column comes from its own typed read, the picks stay programme films, and it never joins them.
{
 setFilms([lid('plain','77',undefined)]);
 const listed=run('JSON.stringify(films.map(film=>film.id))');
 const compare=()=>run('typedFilmReads.set("film:tmdb:51",{state:"found",body:{filmId:"film:tmdb:51",verdict:"found",display:{state:"resolved",title:{value:"Другой"}},sections:{predictions:{state:"present",prediction:{predictedRating:3.1}}},claims:[]}});filmCompareIds=["film:tmdb:51"];filmCompare(currentFilm())');
 let table=compare();
 assert.match(table,/film-compare-score">4\.6/,'the forecast of the typed read');
 assert.match(table,/film-compare-score">3\.1/,'the chosen catalog film');
 assert.doesNotMatch(table,/data-compare-open="film:tmdb:50"/,'the page film is not a choice');
 assert.equal(run('JSON.stringify(films.map(film=>film.id))'),listed,'no catalog entry in the programme list');
 // A failed or unread domain is never «нет данных»; proven absence is.
 const read=state=>run(`var keep=currentFilm;var page={...keep(),prediction:null,fingerprint:null,read:{...keep().read,predictions:{state:'${state}'}}};filmCompare(page)`);
 assert.match(read('unavailable'),/прочитать не удалось/);assert.doesNotMatch(read('unavailable'),/нет данных/);
 assert.match(read('unknown'),/неизвестно/);
 assert.match(read('absent'),/нет данных/);
 assert.match(run('filmCompare({...currentFilm(),read:undefined,prediction:null,fingerprint:null})'),/Загружаем…/);
 run('filmCompareIds=[];filmCompareById.clear()');
}

// AIR-935: a canonical `film:` permalink reads its own sections; it needs no TMDB claim and no second read.
{
 reset();
 window.history.replaceState(null,'','https://iptv.example/film/20o6');
 plan.set('/api/catalog/film-id/film%3A20o6',{status:200,body:{...answerOf(8292,{original:'Four Brothers'}),filmId:'film:20o6',requested:{scheme:'film',value:'20o6'},display:{state:'resolved',title:{value:'Кровь за кровь'}}}});
 await open('film:20o6');
 assert.deepEqual(fetches.map(f=>f.url),['/api/catalog/film-id/film%3A20o6'+FILM_SECTIONS_QUERY]);
 assert.equal(new URL(window.location.href).pathname,'/film/20o6','the film: permalink is not rewritten to tmdb_');
 assert.equal(run('filmScreen'),'film:20o6');
 assert.equal(query('#film-screen-title').textContent,'Кровь за кровь');
 assert.match(html('#film-screen-score'),/прогноз<\/p><strong>4\.6<\/strong>/);
 assert.match(html('#film-screen-chips'),/Расследование/);
 assert.match(html('#film-screen-credits'),/Режиссёр/);assert.match(html('#film-screen-credits'),/Актёр/);
 assert.match(html('#film-screen-availability'),/Показов в программе нет\./);
}
{
 reset();
 plan.set('/api/catalog/film-id/film%3Anoclaim',{status:200,body:{contract:'film-detail/1',verdict:'found',filmId:'film:noclaim',requested:{scheme:'film',value:'noclaim'},display:{state:'resolved',title:{value:'Без TMDB'}},claims:[]}});
 await open('film:noclaim');
 assert.equal(fetches.length,1);
 assert.match(html('#film-screen-score'),/Прогноз не загрузился/,'a section the answer lacks is unavailable');
 assert.match(html('#film-screen-availability'),/Показы сейчас прочитать не удалось/);
 assert.doesNotMatch(html('#film-screen-score')+html('#film-screen-availability')+html('#film-screen-fingerprint'),/не собраны/);
}

// AIR-1055: an incomplete read with no known showing is unknown, not an empty programme; with a known showing the list stays, marked as possibly incomplete.
for(const [shows,expected] of [[[],/Показы неизвестны/],[[{channelId:'ch1',channel:'Канал',start:Date.now()+3600000,end:Date.now()+7200000}],/Список показов может быть неполным/]]){
 reset();
 plan.set('/api/catalog/film-id/film%3Apart',{status:200,body:{contract:'film-detail/1',verdict:'found',filmId:'film:part',requested:{scheme:'film',value:'part'},display:{state:'resolved',title:{value:'Неполный'}},claims:[],sections:{availability:{state:'partial',coverage:'incomplete',reason:'reference_less_run',shows}}}});
 await open('film:part');
 assert.match(html('#film-screen-availability'),expected);
 assert.doesNotMatch(html('#film-screen-availability'),/Нет показов в текущем окне программы/);
}

// A watchlist film keeps everything it had: started control, compare, synopsis.
reset();setFilms([lid('plain','77',undefined)]);
run('filmScreen=null;applyFilmScreen("plain")');
await tick();await tick();
assert.equal(query('#film-screen-compare-link').hidden,false);assert.match(html('#film-screen-synopsis'),/секретный сюжет/);assert.match(html('#film-screen-actions'),/data-started-id/);

// AIR-531 review: hidden is not cleared. The comparison chosen for a film id is dropped when that id's page is a terminal error, so it does not come back when the id is valid again;
// the selection of another, valid film is its own and stays.
{
 reset();setFilms([lid('plain','77',undefined),lid('other','78',undefined)]);
 run('filmScreen=null;applyFilmScreen("plain")');
 run('filmCompareIds=["other"];filmCompareFilm="plain"');query('#film-compare-input').value='Фильм other';
 run('filmCompareById.set("tmdb_60",["other"])');
 plan.set('/api/catalog/film-id/tmdb_60',{status:200,body:{contract:'film-detail/1',verdict:'absent',requested:{scheme:'tmdb_movie',value:'60'}}});
 run('applyFilmScreen("tmdb_60")');await tick();await tick();
 assert.equal(query('#film-screen-compare-link').hidden,true,'the error page has no comparison');
 assert.equal(run('filmCompareIds.length'),0,'the error page has no selection');assert.equal(query('#film-compare-input').value,'');
 assert.equal(run('filmCompareById.has("tmdb_60")'),false,'the selection saved for the errored id is dropped');
 run('applyFilmScreen("plain")');
 await tick();await tick();
 assert.equal(run('filmCompareIds.join()'),'other','another valid film keeps its own selection');
 setFilms([lid('plain','77',undefined),lid('tmdb_60','60',undefined)]);
 plan.set('/api/catalog/film-id/tmdb_60',{status:200,body:{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:60',requested:{scheme:'tmdb_movie',value:'60'},display:{state:'resolved',title:{value:'Снова'}},claims:[{scheme:'tmdb',value:'60'}]}});
 run('applyFilmScreen("tmdb_60")');
 await tick();await tick();
 assert.equal(run('filmCompareIds.length'),0,'valid -> error -> valid: no stale selection');assert.equal(query('#film-compare-input').value,'');
 // A page that is only still loading is not an error: its saved selection stays.
 reset({programmeReady:false});setFilms([]);run('filmCompareById.set("tmdb_61",["x"])');
 run('filmScreen=null;applyFilmScreen("tmdb_61")');
 assert.equal(run('resolveFilm("tmdb_61").status'),'loading');assert.equal(run('filmCompareById.get("tmdb_61").join()'),'x','a loading film keeps its saved selection');
}

// AIR-649: a failed read shows «Попробуй ещё раз» with a retry and nothing else, not even the loaded programme row; an earlier answer is not kept.
for(const [status,body] of [[503,{contract:'film-detail/1',verdict:'unavailable',reason:'film_page_read_unavailable'}],[500,{}]]){
 reset();setFilms([lid('heat-1995','51',movie(51))]);
 plan.set('/api/catalog/film-id/heat-1995',{status,body});
 run('filmScreen=null;applyFilmScreen("heat-1995")');
 assert.match(html('#film-screen-score'),/Прогноз|Оценка/,'the programme row paints at once while the read is running');
 assert.equal(query('#film-screen-title').textContent,'Фильм heat-1995');
 await tick();await tick();
 assert.equal(query('#film-screen-title').textContent,'Не удалось загрузить фильм',String(status));
 assert.match(query('#film-screen-status').textContent,/Попробуй ещё раз/);
 assert.doesNotMatch(query('#film-screen-status').textContent,/film_page|reason/);
 assert.equal(query('#film-screen-retry').hidden,false);
 assert.equal(html('#film-screen-score')+html('#film-screen-availability'),'','no stale content');
 plan.set('/api/catalog/film-id/heat-1995',found(51,{title:'Ожил'}));
 run('ensureTypedFilm("heat-1995",{refresh:true})');await tick();await tick();
 assert.equal(query('#film-screen-retry').hidden,true,'the retry succeeds');
}
// A proved section wins over the programme row that was painted first.
reset();setFilms([lid('heat-1995','52',movie(52),{shows:[{channel:'Старый канал',start:Date.now(),end:Date.now()+3600000}]})]);
run(`enrichment={profile:null,films:{'heat-1995':{actualRating:2,prediction:{predictedRating:1.1,probability4Plus:.1,confidence:'low',matchSignals:[],mainRisk:null}}}}`);
plan.set('/api/catalog/film-id/heat-1995',found(52,{actualRating:4.5,watched:true,shows:[{channel:'Новый канал',channelId:'n',start:Date.now()+3600000,end:Date.now()+7200000}]}));
run('filmScreen=null;applyFilmScreen("heat-1995")');
assert.match(html('#film-screen-score'),/>2\.0<[\s\S]*>1\.1</,'instant paint from the row');
await tick();await tick();
assert.match(html('#film-screen-score'),/>4\.5<[\s\S]*>4\.6</);
assert.doesNotMatch(html('#film-screen-score'),/>1\.1<|>2\.0</);
assert.match(html('#film-screen-availability'),/Новый канал/);
assert.doesNotMatch(html('#film-screen-availability'),/Старый канал/);
assert.match(html('#film-screen-actions'),/data-started-id="heat-1995"/,'the programme actions stay');
reset();
plan.set('/api/catalog/film-id/tmdb_51',{status:200,body:{contract:'film-detail/1',verdict:'absent',requested:{scheme:'tmdb_movie',value:'51'}}});
await open('tmdb_51');
assert.equal(query('#film-screen-title').textContent,'Фильм не найден');
assert.equal(run('currentFilm()'),null);

// AIR-475 (production acceptance): the permanent page shows the owner's rating and watched mark from the API, never from the loaded watchlist; a rating is not invented from a mark.
reset();
planFilm(51,{actualRating:4.5,watched:true});
await open('tmdb_51');
assert.match(html('#film-screen-score'),/Моя оценка<\/span><strong>4\.5<\/strong>/,'the known rating');assert.match(html('#film-screen-score'),/Просмотрен/,'the watched mark');
reset();
planFilm(52,{actualRating:null,watched:true});
await open('tmdb_52');
assert.match(html('#film-screen-score'),/ещё не ставил/,'watched with complete coverage and no stored rating');assert.match(html('#film-screen-score'),/Просмотрен/);
// A forecast the evaluator calls compatible shows its profile provenance; a stale one says it awaits recalculation; the fingerprint shows either way.
reset();
planFilm(53,{prediction:{predictedRating:4.1,probability4Plus:.7,confidence:'medium',matchSignals:['a'],mainRisk:'b',moodIds:[],tasteProfileVersion:1,compatibility:'compatible'}});
await open('tmdb_53');
assert.match(html('#film-screen-score'),/прогноз<\/p><strong>4\.1<\/strong>/);assert.match(html('#film-screen-score'),/по профилю v1/,'the stored forecast keeps v1 as its provenance');assert.doesNotMatch(html('#film-screen-score'),/ожидает пересчёта/);
reset();
planFilm(54,{prediction:{predictedRating:3.4,probability4Plus:.4,confidence:'low',matchSignals:[],mainRisk:null,moodIds:[],tasteProfileVersion:1,stale:true,staleReason:'profile_impacted'}});
await open('tmdb_54');
assert.match(html('#film-screen-score'),/ожидает пересчёта/);assert.match(html('#film-screen-chips'),/Расследование/,'the stored fingerprint shows although the forecast is stale');

// ---- 4. No flicker and no second source mixed in ----
reset({programmeReady:false});
planFilm(60);
run('filmScreen=null;applyFilmScreen("tmdb_60")');
 assert.equal(query('#film-screen-title').textContent,'Фильм');assert.equal(query('#film-screen-status').textContent,'Загружаем фильм…','while the programme loads, not "not found"');
assert.equal(fetches.length,1,'the typed read starts with the page and does not wait for the programme');
assert.match(fetches[0].url,/\/api\/catalog\/film-id\/tmdb_60/);
run('programmeReady=true;renderFilmShell()');for(let i=0;i<4;i++)await tick();
assert.ok(fetches.length>=1);assert.equal(query('#film-screen-title').textContent,'Каталожный 60');
// A film the Finds already hold opens at once, with no read.
reset();
live.held=entry(61);run('findsSource={films:[held],programmeRunId:"G1",generatedAt:null,ready:true,error:false,watchedMarkEnabled:false}');
run('filmScreen=null;applyFilmScreen("tmdb_61")');
await tick();await tick();
assert.equal(query('#film-screen-title').textContent,'Каталожный 61');assert.equal(fetches.length,1,'a held film still takes the typed verdict');
// A film that has since entered the watchlist opens as that film (the alias), and its catalog twin does not shadow it.
reset();setFilms([lid('heat-1995','62',movie(62))]);
live.held=entry(62);run('findsSource={films:[held],programmeRunId:"G1",generatedAt:null,ready:true,error:false,watchedMarkEnabled:false}');
run('resolveFilm("tmdb_62")');await tick();await tick();
assert.equal(run('resolveFilm("tmdb_62").film.id'),'heat-1995','catalog to watchlist keeps the permalink and shows the watchlist film');
assert.equal(fetches.length,1);
// Two watchlist films proving one number: the typed detail read, never a guess of one owner.
reset();setFilms([lid('a','63',movie(63)),lid('b','63',movie(63))]);
assert.equal(run('resolveFilm("tmdb_63").status'),'loading');
assert.equal(fetches.length,1);assert.match(fetches[0].url,/\/api\/catalog\/film-id\/tmdb_63/);
// A programme generation change reads the film again; the shown one stays until the answer arrives, and each generation is asked once.
reset();
planFilm(64,{title:'Старый',prediction:{predictedRating:3.1,probability4Plus:.4,confidence:'low',matchSignals:[],mainRisk:null,moodIds:[]}},'G1');await open('tmdb_64');
assert.equal(query('#film-screen-title').textContent,'Старый');
assert.match(query('#film-screen-score').innerHTML,/3\.1/);
const beforeRefresh=fetches.length;
planFilm(64,{title:'Новый',prediction:{predictedRating:4.8,probability4Plus:.9,confidence:'high',matchSignals:[],mainRisk:null,moodIds:[]}},'G2');
run("report.runId='G2'");run('renderFilmShell()');
assert.match(query('#film-screen-score').innerHTML,/3\.1/,'the previous answer stays while the new run is read');
await tick();await tick();await tick();
assert.equal(fetches.length,beforeRefresh+1,'one typed read for the new generation');
assert.match(query('#film-screen-score').innerHTML,/4\.8/);
run('renderFilmShell()');await tick();await tick();assert.equal(fetches.length,beforeRefresh+1,'a settled generation is not asked again');
// A failed read of the new run does not leave the previous answer on screen.
plan.set('/api/catalog/film-id/tmdb_64',{status:503,body:{contract:'film-detail/1',verdict:'unavailable'}});
run("report.runId='G3'");run('renderFilmShell()');await tick();await tick();await tick();
assert.equal(query('#film-screen-title').textContent,'Не удалось загрузить фильм');
assert.equal(html('#film-screen-score'),'');
const failedReads=fetches.length;run('renderFilmShell()');await tick();await tick();assert.equal(fetches.length,failedReads,'and is not retried in a loop');

// ---- 5. Finds and Similar open the internal page, never TMDB ----
reset();
{
 const verified=entry(71),unverified=entry(72,{canonicalIdentity:null,filmId:undefined}),otherNamespace=entry(73,{canonicalIdentity:'tmdb_tv:73',filmId:undefined});
 const finds=film=>run('findsCard(input,now)',{...film,prediction:{predictedRating:4.6,probability4Plus:.8,confidence:'high',matchSignals:[]},shows:[{channelId:'c',channel:'К',start:now-hour,end:now+hour}]});
 live.now=now;
 assert.match(finds(verified),/<h3><a class="film-open" href="\/film\/tmdb:71" data-film-id="film:tmdb:71">Каталожный 71<\/a>/);
 for(const bad of [unverified,otherNamespace]){const markup=finds(bad);assert.doesNotMatch(markup,/class="film-open"/,'no internal link without a canonical film.id');assert.doesNotMatch(markup,/themoviedb\.org/);}
 assert.match(run('similarTitle(input)',verified),/<button type="button" class="film-similar-open" data-similar-open="film:tmdb:71">/);
 for(const bad of [unverified,otherNamespace])assert.equal(run('similarTitle(input)',bad),bad.title,'plain text without a canonical film.id');
 setFilms([lid('heat-1995','74',movie(74))]);
 assert.match(run('similarTitle(input)',{id:'heat-1995',title:'Жара'}),/data-similar-open="film:tmdb:74"/,'a loaded film opens by its permalink');
}
// Clicking a find opens the internal film page and keeps the way home.
reset();
{
 window.history.replaceState(null,'','https://iptv.example/?q=find');
 let prevented=0;
 const link={dataset:{filmId:'film:tmdb:71'},href:'https://iptv.example/film/tmdb:71'};
 live.clickEvent={target:{closest(selector){return selector==='a.film-open'?link:selector==='[data-finds-watched]'||selector==='[data-finds-undo]'?null:null;}},button:0,preventDefault(){prevented++;}};
 planFilm(71);
 run('onFindsClick(clickEvent)');await tick();await tick();
 assert.equal(prevented,1,'the click does not follow the link');
 assert.equal(new URL(window.location.href).pathname,'/film/tmdb:71');
 assert.equal(new URL(window.location.href).searchParams.get('return'),'/?q=find','the return target is the programme the click came from');
 assert.equal(query('#film-screen-title').textContent,'Каталожный 71');
 // A modified click is left to the browser.
 prevented=0;live.clickEvent.ctrlKey=true;run('onFindsClick(clickEvent)');assert.equal(prevented,0);
}

// ---- 6. Similar films work from a catalog-only source ----
reset();
{
 const source=entry(80,{prediction:{predictedRating:4.6,probability4Plus:.8,confidence:'high',matchSignals:['x'],moodIds:['dark']},fingerprint:{plotMechanics:['heist','investigation'],moodIds:['dark'],execution:{}},directors:[{id:'tmdb_director/9',name:'Общий'}]});
 const twin=entry(81,{directors:[{id:'tmdb_director/9',name:'Общий'}],fingerprint:{plotMechanics:['heist','investigation'],moodIds:['dark'],execution:{}},shows:[{channelId:'c',channel:'К',start:now-hour,end:now+hour,status:'on_air'}],prediction:{predictedRating:4.5,probability4Plus:.8,confidence:'high',matchSignals:[],moodIds:['dark']}});
 const sameFilm=entry(80,{shows:[{channelId:'c',channel:'К',start:now-hour,end:now+hour,status:'on_air'}]});
 const local=lid('local-1','90',movie(90),{shows:[{channelId:'c',channel:'К',start:now-hour,end:now+hour}],directors:[{id:'tmdb_director/9',name:'Общий'}]});
 setFilms([local]);
 live.catalogSource=source;live.catalogList=[twin,sameFilm];
 run('findsSource={films:catalogList,programmeRunId:"G1",generatedAt:null,ready:true,error:false,watchedMarkEnabled:false}');
 plan.set('/api/catalog/film-id/tmdb_80',{status:200,body:answerOf(80,source)});
 await open('tmdb_80');
 assert.equal(query('#film-screen-title').textContent,'Каталожный 80');
 const picks=run('buildSimilar(currentFilm(),Date.now())').map(row=>row.film.id);
 assert.ok(picks.includes('tmdb_81'),'a catalog twin is offered');
 assert.ok(!picks.includes('tmdb_80'),'the source film is excluded by its verified identity from the catalog list');
 const rendered=run('renderSimilar(Date.now())').map(row=>row.film.id);
 assert.ok(!rendered.includes('tmdb_80'));
 assert.equal(fetches.filter(f=>!/\/api\/catalog\/film-id\//.test(f.url)).length,0,'ranking makes no further request');
}
// ---- AIR-697: the composed upgrade of a sealed placeholder (the server emits the typed movie-link proof of the verified sole owner) ----
reset();
{
 const upgraded={id:'new1',filmId:'film:lid:new1',title:'New Film',tmdbId:90,tmdbLink:{status:'resolved',link:{type:'movie',id:'90'}},genres:['Drama'],directors:[],actors:[],shows:[],scheduleKnown:false};
 const bare={...upgraded};delete bare.filmId;
 setFilms([bare]);
 assert.equal(run('filmPermalinkId(listFilms[0])'),'','without a proven film.id there is no link');
 setFilms([upgraded]);
 assert.equal(run('filmPermalinkId(listFilms[0])'),'film:lid:new1','the proven member links its Film');
 run('resolveFilm("new1")');run('resolveFilm("tmdb_90")');await tick();await tick();
 assert.equal(run('resolveFilm("new1").film.id'),'new1');
 const alias=run('resolveFilm("tmdb_90")');
 assert.deepEqual([alias.film.id,alias.status,alias.alias],['new1','ready',true],'the permalink opens the same member, not a second card');
 setFilms([upgraded,{...upgraded,id:'other',filmId:'film:lid:other'}]);
 const both=run('resolveFilm("tmdb_90")');
 assert.equal(both.film.filmId,'film:tmdb:90','two members claiming the number do not pick one');
 assert.equal(both.film.id,'tmdb_90','the page keys its stored facts by the storage id, never by the film.id');
 assert.notEqual(both.source,'programme');
}

// The composed server result (not a hand-built record) drives the real canonicalisation, history and return, and the permalink opens the same member.
{
 reset();
 const placeholder={id:'new1',title:'New Film',url:'https://letterboxd.com/film/new1/',poster:null,genres:[],directors:[],actors:[],tmdbLink:{status:'unresolved'},shows:[],scheduleKnown:false};
 const composed=composeWatchlist({snapshot:{version:1,snapshotId:'s',lastSuccessAt:null,stale:false,films:[{lid:'new1',title:'New Film',url:placeholder.url}]},generation:{watchlist:{updatedAt:'x',films:[placeholder]},programme:{films:[],catalogFilms:[]}},identityByLid:new Map([['new1',90]]),enrichmentByLid:new Map([['new1',{tmdbId:90,poster:'/p.jpg',genres:['Drama'],synopsis:'S',runtime:118}]])}).doc.films;
 setFilms(JSON.parse(JSON.stringify(composed)).map(row=>({...row,filmId:'film:lid:new1'})));
 window.history.replaceState(null,'','https://iptv.example/film/new1?return=%2F%3Fq%3Dnew');
 const proved={contract:'film-detail/1',verdict:'found',filmId:'film:lid:new1',requested:{scheme:'letterboxd_lid',value:'new1'},display:{state:'resolved',title:{value:'New Film'}},claims:[{scheme:'letterboxd',value:'new1'},{scheme:'tmdb',value:'90'}]};
 plan.set('/api/catalog/film-id/new1',{status:200,body:proved});
 plan.set('/api/catalog/film-id/tmdb_90',{status:200,body:{...proved,requested:{scheme:'tmdb_movie',value:'90'}}});
 const before=stack.length;
 run('filmScreen=null;applyFilmScreen("new1")');
 await tick();await tick();
 assert.equal(new URL(window.location.href).pathname,'/film/lid:new1','the visible URL becomes the permanent one');
 assert.equal(new URL(window.location.href).searchParams.get('return'),'/?q=new','the return target survives');
 assert.equal(stack.length,before,'no new history entry');
 assert.equal(query('#film-screen').dataset.filmId,'film:lid:new1');
 reset();
 setFilms(JSON.parse(JSON.stringify(composed)).map(row=>({...row,filmId:'film:lid:new1'})));
 window.history.replaceState(null,'','https://iptv.example/film/tmdb_90');
 run('filmScreen=null;applyFilmScreen("tmdb_90")');
 await tick();await tick();
 assert.equal(run('resolveFilm("tmdb_90").film.id'),'new1','the permalink opens the same member');
 assert.equal(run('films.filter(item=>String(item.tmdbId)==="90").length'),1,'no duplicate card');
 // The canonical-keyed enrichment (score, fingerprint) reaches the member under both permalinks, through the existing view-key path.
 run('enrichment={profile:null,films:{tmdb_90:{score:77,fingerprint:"fp-90"}}}');
 for(const id of ['new1','tmdb_90']){
  plan.set('/api/catalog/film-id/'+id,{status:200,body:id==='new1'?proved:{...proved,requested:{scheme:'tmdb_movie',value:'90'}}});
  run(`filmScreen=null;applyFilmScreen("${id}")`);
  await tick();await tick();
  const item=run('filmEnrichmentItem(resolveFilm(filmScreen).film)');
  assert.deepEqual([item.score,item.fingerprint],[77,'fp-90'],id+': the same enrichment identity');
 }
}

// A Letterboxd row whose movie link is not the survivor's claim does not take the typed verdict or the URL.
reset();
setFilms([lid('old-lid','2',movie(2),{title:'Старая карточка'})]);
plan.set('/api/catalog/film-id/old-lid',{status:200,body:{contract:'film-detail/1',verdict:'found',filmId:'film:lid:A',requested:{scheme:'letterboxd_lid',value:'old-lid'},display:{state:'resolved',title:{value:'Фильм A'}},claims:[{scheme:'letterboxd',value:'old-lid'},{scheme:'tmdb',value:'9'}]}});
window.history.replaceState(null,'','https://iptv.example/film/old-lid');
run('filmScreen=null;applyFilmScreen("old-lid")');
await tick();await tick();
assert.equal(new URL(window.location.href).pathname,'/film/lid:A','the address is the survivor Film of the typed read, not the programme link');
assert.equal(query('#film-screen-title').textContent,'Фильм A');
assert.notEqual(run('resolveFilm("old-lid").source'),'programme');
// The same survivor keeps the programme shows and takes the canonical title.
reset();
setFilms([lid('heat-1995','42',movie(42),{title:'Жара',shows:[{channel:'Премьера',start:Date.now(),end:Date.now()+3600000}]})]);
plan.set('/api/catalog/film-id/heat-1995',{status:200,body:{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:42',requested:{scheme:'letterboxd_lid',value:'heat-1995'},display:{state:'resolved',title:{value:'Канон'}},claims:[{scheme:'letterboxd',value:'heat-1995'},{scheme:'tmdb',value:'42'}],sections:sectionsOf({shows:[{channel:'Премьера',start:Date.now(),end:Date.now()+3600000}]})}});
run('filmScreen=null;applyFilmScreen("heat-1995")');
await tick();await tick();
assert.equal(query('#film-screen-title').textContent,'Канон');
assert.match(query('#film-screen-availability').innerHTML,/Премьера/);
assert.ok(!fetches.some(f=>/\/api\/catalog\/film\/[1-9]/.test(f.url)),'the page never asks the legacy per-TMDB read');
// One blocked refresh is not asked again on every render. An answer for the old run is dropped and the open page is read once at the new run.
reset();
const typedReleases=[];
plan.set('/api/catalog/film-id/tmdb_64',{status:200,body:()=>new Promise(resolve=>{typedReleases.push(resolve);})});
run("report={runId:'G1'}");
run('filmScreen=null;applyFilmScreen("tmdb_64")');
await tick();
const asked=fetches.filter(f=>f.url.includes('/api/catalog/film-id/tmdb_64')).length;
run("report.runId='G2'");
for(let i=0;i<4;i++)run('renderFilmShell()');
assert.equal(fetches.filter(f=>f.url.includes('/api/catalog/film-id/tmdb_64')).length,asked,'a blocked generation refresh does not start another read');
typedReleases[0]({contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:64',display:{state:'resolved',title:{value:'Старый прогон'}},claims:[{scheme:'tmdb',value:'64'}]});
await tick();await tick();
assert.equal(fetches.filter(f=>f.url.includes('/api/catalog/film-id/tmdb_64')).length,asked+1,'the obsolete answer starts one read at the new run');
typedReleases[1]({contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:64',display:{state:'resolved',title:{value:'Новый прогон'}},claims:[{scheme:'tmdb',value:'64'}]});
await tick();await tick();
assert.equal(query('#film-screen-title').textContent,'Новый прогон');
const recovered=fetches.length;run('renderFilmShell()');await tick();assert.equal(fetches.length,recovered,'the recovered page is not read again');
// A positive movie link that the survivor no longer claims does not keep the old programme context.
reset();
setFilms([lid('heat-1995','9',movie(9),{title:'Снятый фильм',shows:[{channel:'Старый канал',start:Date.now(),end:Date.now()+3600000}]})]);
plan.set('/api/catalog/film-id/heat-1995',{status:200,body:{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:42',display:{state:'resolved',title:{value:'Канон без фильма'}},claims:[{scheme:'letterboxd',value:'heat-1995'}]}});
run('filmScreen=null;applyFilmScreen("heat-1995")');
await tick();await tick();
assert.equal(query('#film-screen-title').textContent,'Канон без фильма');
assert.doesNotMatch(query('#film-screen-availability').innerHTML,/Старый канал/);

// A cached Letterboxd verdict must not move the address while its refresh is in flight. The fresh claim is the only later move.
reset();
setFilms([lid('old-lid','9',movie(9),{title:'Фильм A',shows:[{channel:'Канал A',start:Date.now(),end:Date.now()+3600000}]})]);
run("report={runId:'G1'}");
run(`typedFilmReads.set('old-lid',{state:'found',run:'G1',token:null,refreshing:false,body:{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:9',display:{state:'resolved',title:{value:'Канон A'}},claims:[{scheme:'letterboxd',value:'old-lid'},{scheme:'tmdb',value:'9'}]}})`);
const lidReleases=[];
plan.set('/api/catalog/film-id/old-lid',{status:200,body:()=>new Promise(resolve=>{lidReleases.push(resolve);})});
run("report.runId='G2'");
window.history.replaceState(null,'','https://iptv.example/film/old-lid');
run('filmScreen=null;applyFilmScreen("old-lid")');
await tick();
assert.equal(new URL(window.location.href).pathname,'/film/old-lid','a stale verdict does not change the address');
assert.equal(run('filmScreen'),'old-lid');
lidReleases[0]({contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:8',display:{state:'resolved',title:{value:'Канон B'}},claims:[{scheme:'letterboxd',value:'old-lid'},{scheme:'tmdb',value:'8'}]});
await tick();await tick();
assert.equal(new URL(window.location.href).pathname,'/film/tmdb:8','the address follows only the fresh survivor');
assert.equal(query('#film-screen-title').textContent,'Канон B');

// A «Начал просмотр» Event links only the canonical Film page; a stored TMDB number is no link.
assert.match(run("eventHTML({type:'started',at:'2026-12-01T00:00:00.000Z',film:{id:'FQ2',title:'John Carter',tmdb:'49529',filmId:'film:tmdb:49529'}})"),/href="\/film\/tmdb:49529"/);
assert.equal(run("eventFilmHTML({id:'FQ2',title:'John Carter',tmdb:'49529'})"),'John Carter');

// AIR-1195 / ADR 0311: an Event about a removed Film keeps its text and offers no link.
assert.equal(run("eventFilmHTML({id:'film:tmdb:49529',title:'John Carter',removed:true})"),'John Carter');
assert.equal(run("eventFilmHTML({title:'John Carter',removed:true},'film:tmdb:49529')"),'John Carter');
assert.equal(run("predictionEventFilmLabel({filmId:'film:tmdb:49529',title:'John Carter',removed:true})"),'John Carter');
assert.equal(run("ratingsFilmLabel({id:'film:tmdb:49529',title:'John Carter',removed:true})"),'John Carter');

// The permanent read never writes and never asks a provider.
assert.ok(fetches.every(f=>f.method==='GET'));
assert.ok(!fetches.some(f=>/themoviedb|letterboxd\.com/.test(f.url)));
console.log('Film permalink: canonical film.id links, legacy spellings, in-place canonicalization with the return kept, one keyed typed read with sections, instant paint then proved sections, retry without stale data, film: permalink, no started/compare/synopsis, no flicker or mixed generations, internal Finds and Similar links, similar films from a catalog source, and no write or provider request passed');
