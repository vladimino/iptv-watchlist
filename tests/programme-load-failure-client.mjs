// The client of a failed load: a plain message with a retry, what is on screen stays after a failed refresh, writes are not locked, and a film that cannot be read is never "absent".
// Local stand-ins only: no network.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {sectionsOf} from './support/film-page-sections-fixture.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';


const source=scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,'');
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
const live=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,JSON,window,document,
 sessionStorage:{getItem:()=>null,setItem(){}},localStorage:{getItem:()=>null,setItem(){}},
 fetch(url,options){
  const text=String(url);fetches.push({url:text,method:options?.method||'GET'});
  const answer=plan.get(text.split('?')[0]);
  if(answer instanceof Error)return Promise.reject(answer);
  const {status=500,body={}}=answer||{};
  return Promise.resolve({ok:status>=200&&status<300,status,json:async()=>body,headers:{get(){return null;}}});
 }});
vm.runInContext(source,live);
const run=(code,input)=>{live.input=input;return vm.runInContext(code,live);};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const html=id=>query(id).innerHTML;

const movie=n=>({status:'resolved',reason:null,link:{type:'movie',id:String(n)},links:[],attributes:{types:['movie'],ids:[String(n)]}});
const tv=n=>({status:'resolved',reason:null,link:{type:'tv',id:String(n)},links:[],attributes:{types:['tv'],ids:[String(n)]}});
const lid=(id,tmdbId,tmdbLink,extra={})=>({id,title:'Фильм '+id,original:'Original '+id,year:2001,runtime:100,genres:['Драма'],directors:[],actors:[],shows:[],synopsis:'секретный сюжет',tmdbId,...(tmdbLink===undefined?{}:{tmdbLink}),...extra});
const realNow=Date.now,now=Date.now(),hour=3600000;
const setFilms=list=>{live.listFilms=list;run('films=listFilms');};
const reset=({programmeReady=true}={})=>{
 plan.clear();fetches.length=0;stack.length=0;index=-1;window.location.href='https://iptv.example/';
 run(`films=[];report={runId:'G1',people:{directors:[],actors:[]},updatedAt:'2026-10-24T12:00:00Z',window:{from:${now-72*hour},to:${now+24*hour}}};enrichment={profile:null,films:{}};urlReady=true;typedFilmReads.clear();findsSource={films:[],programmeRunId:null,generatedAt:null,ready:false,error:false,watchedMarkEnabled:false};programmeReady=${programmeReady};programmeRefreshError=false;filmScreen=null;filmHistory={filmId:null,status:'idle',events:[],data:null,error:null,truncated:false,token:0};similarMarkup=''`);
};
const entry=(n,extra={})=>({id:'tmdb_'+n,tmdbId:String(n),canonicalIdentity:'tmdb:'+n,title:'Каталожный '+n,original:'Catalog '+n,year:2020,runtime:101,genres:['Триллер'],poster:null,url:'https://www.themoviedb.org/movie/'+n,directors:[],actors:[],shows:[],...extra});
const open=async id=>{run(`filmScreen=null;applyFilmScreen("${id}")`);for(let i=0;i<6;i++)await tick();};
const plain=value=>JSON.parse(JSON.stringify(value));
const film={id:'w1',title:'Фильм',original:'Film',year:2001,runtime:100,genres:['Драма'],directors:[],actors:[],shows:[],tmdbId:'42',tmdbLink:{status:'resolved',link:{type:'movie',id:'42'}}};
const stubs='installProgramme=function(d){report=d;return true;};finishProgrammeUi=async function(){programmeReady=true;};refreshGenreOptions=function(){};updateFacetOptions=function(){};updateSourceInfo=function(){renderRefreshNote();};renderPreservingScroll=function(){};renderFinds=function(){};updateProgrammeStatus=function(){renderRefreshNote();};';
run(stubs);
const note=()=>query('#refresh-note'),text=()=>query('#refresh-note-text').textContent;
const noReason=value=>assert.doesNotMatch(value,/HTTP|503|409|unavailable|_|offline/,'no reason code on screen: '+value);

// ---- a cold load that fails: a plain message and a retry, never a reason code ----
reset({programmeReady:false});note().hidden=true;
plan.set('/api/programme',{status:503,body:{code:'published_epg_unavailable'}});
await assert.rejects(run('loadProgramme()'),error=>{live.failure=error;return true;});
run('showProgrammeUnavailable(failure)');
assert.equal(note().hidden,false);assert.equal(text(),'Не удалось загрузить программу.');
noReason(text());noReason(query('#snapshot-updated').textContent);
run('programmeLoading=false');plan.set('/api/programme',new Error('offline'));
await assert.rejects(run('loadProgramme()'),error=>{live.failure=error;return true;});run('showProgrammeUnavailable(failure)');
noReason(query('#snapshot-updated').textContent);
// A film known only to the programme is not reported as missing while the programme could not be read.
assert.equal(run('resolveFilm("нет такого").status'),'unavailable');
// «Попробуй ещё раз» reads again and clears the message.
plan.set('/api/programme',{status:200,body:{runId:'R1',films:[film]}});run('programmeLoading=false');
await run('retryProgramme()');
assert.equal(run('programmeReady'),true);assert.equal(note().hidden,true);assert.equal(run('report.runId'),'R1');

// ---- a failed background refresh: the screen stays, a quiet message offers a retry, writes are not locked ----
for(const failure of [new Error('offline'),{status:503,body:{error:'x'}}]){
 plan.set('/api/programme',failure);run('programmeLoading=false');
 assert.equal(await run('loadProgramme({quiet:true})'),false);
 assert.equal(run('report.runId'),'R1','what is on screen stays');
 assert.equal(note().hidden,false);assert.equal(text(),'Не удалось обновить.');
 run('startedReady=true;startedIds=new Set();startedLoading=false;savingStarted.clear()');
 assert.doesNotMatch(run('startedButton(input)',film),/ disabled/,'writes are not locked');
 plan.set('/api/programme',{status:200,body:{runId:'R1',films:[film]}});run('programmeLoading=false');
 await run('retryProgramme()');assert.equal(note().hidden,true);assert.equal(query('#refresh-retry').disabled,false);
}
const page=fs.readFileSync('public/index.html','utf8'),app=fs.readFileSync('public/app.js','utf8');
assert.match(page,/id="refresh-retry">Попробуй ещё раз</);
assert.doesNotMatch(page+app,/Сохран[её]нная копия|сохранённой копии|X-Data-Origin/);

// ---- 4. the film page ----
// A film nothing can read: a neutral shell that asks to try again, never "not found" and never an earlier answer.
reset();plan.set('/api/catalog/film-id/tmdb_51',{status:503,body:{contract:'film-detail/1',verdict:'unavailable',reason:'film_page_read_unavailable'}});await open('tmdb_51');
assert.equal(query('#film-screen-title').textContent,'Не удалось загрузить фильм');
assert.match(query('#film-screen-status').textContent,/Попробуй ещё раз.*не значит, что фильма нет/);assert.doesNotMatch(query('#film-screen-status').textContent,/film_page/);
assert.equal(query('#film-screen-retry').hidden,false,'a retry is offered');assert.equal(query('#film-screen-compare-link').hidden,true);
plan.set('/api/catalog/film-id/tmdb_51',{status:200,body:{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:51',display:{state:'resolved',title:{value:'Каталожный 51'}},claims:[{scheme:'tmdb',value:'51'}],sections:sectionsOf({shows:[]})}});
run('ensureTypedFilm("tmdb_51",{refresh:true})');for(let i=0;i<6;i++)await tick();
assert.equal(query('#film-screen-title').textContent,'Каталожный 51');assert.equal(query('#film-screen-retry').hidden,true);
// A confirmed absence is still an absence.
reset();plan.set('/api/catalog/film-id/tmdb_52',{status:404,body:{contract:'film-detail/1',verdict:'absent'}});await open('tmdb_52');
assert.equal(query('#film-screen-title').textContent,'Фильм не найден');assert.equal(query('#film-screen-retry').hidden,true,'no retry button on a settled absence');

console.log('programme load failure client: plain message and retry, screen kept after a failed refresh, writes not locked, film page retry');
