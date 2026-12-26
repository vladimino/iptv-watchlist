import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {sectionsOf} from './support/film-page-sections-fixture.mjs';
import {scoped as scopedAvailability} from '../scripts/bundle-scope.mjs';
const AVAILABILITY_LIB=scopedAvailability('src/domain/film-availability.js','FilmAvailability')+'\n'+scopedAvailability('src/domain/film-search.js','FilmSearch')+'\n';

const source=AVAILABILITY_LIB+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,'');
const hour=3600000;
const clock=Date.parse('2026-10-24T12:00:00Z');
const nodes=new Map();
const focused=[];
function element(selector){
 return {selector,innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,open:false,dataset:{},style:{},classList:{toggle(){},add(){},remove(){},contains(){return false;}},setAttribute(){},getAttribute(){return null;},removeAttribute(){},focus(){focused.push(selector);},scrollIntoView(){},closest(){return null;},contains(){return false;},querySelector(){return null;},querySelectorAll(){return [];},addEventListener(){}};
}
function query(selector){if(!nodes.has(selector))nodes.set(selector,element(selector));return nodes.get(selector);}
const fetches=[];
const stack=[];
let index=-1;
const window={
 scrollY:0,
 scrollTo(_x,y){window.scrollY=y;},
 location:{href:'https://iptv.example/film/heat-1995'},
 history:{
  get state(){return index>=0?stack[index].state:null;},
  pushState(state,_title,url){stack.splice(index+1);stack.push({href:new URL(url,window.location.href).href,state});index++;window.location.href=stack[index].href;},
  replaceState(state,_title,url){if(index<0){stack.push({href:new URL(url,window.location.href).href,state});index=0;}else stack[index]={href:new URL(url,window.location.href).href,state};window.location.href=stack[index].href;},
  back(){if(index<=0)return;index--;window.location.href=stack[index].href;run('onHistoryNavigation()');},
  forward(){if(index>=stack.length-1)return;index++;window.location.href=stack[index].href;run('onHistoryNavigation()');},
 },
};
const live=vm.createContext({
 Date,Intl,Set,Map,URL,URLSearchParams,JSON,window,document:{
  documentElement:{classList:{toggle(){},add(){},remove(){}}},
  querySelector:query,
  querySelectorAll(){return [];},
  addEventListener(){},
 },
 fetch(url,options){
  const text=String(url);fetches.push({url:text,method:options?.method||'GET'});
  if(text.includes('/api/catalog/film-id/')){
   // The page asks by the Film's own id (`film:…`); the fixtures are keyed by the older spelling of the same Film.
   const segment=decodeURIComponent((text.split('/film-id/')[1]||'').split('?')[0]).replace(/^film:tmdb:/,'tmdb_').replace(/^film:/,'');
   if(segment==='missing')return Promise.resolve({ok:false,status:404,json:async()=>({contract:'film-detail/1',verdict:'absent'}),headers:{get(){return null;}}});
   const movie=/^tmdb_([1-9]\d{0,11})$/.exec(segment);
   const body=movie?{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:'+movie[1],requested:{scheme:'tmdb_movie',value:movie[1]},display:{state:'resolved',title:{value:''}},claims:[{scheme:'tmdb',value:movie[1]}]}:{contract:'film-detail/1',verdict:'found',filmId:'film:'+segment,requested:{scheme:'letterboxd_lid',value:segment},display:{state:'resolved',title:{value:''}},claims:[{scheme:'letterboxd',value:segment}]};
   body.sections=segment in sectionOverrides?sectionOverrides[segment]:sectionsOf(programmeRow(segment),run(`enrichment.films[${JSON.stringify(segment)}]||{}`));
   return Promise.resolve({ok:true,status:200,json:async()=>body,headers:{get(){return null;}}});
  }
  throw new Error('film page render must not fetch');
 },
});
vm.runInContext(source,live);
const run=code=>vm.runInContext(code,live);
const sectionOverrides={};
// A new typed read after the stored facts changed (the page keeps one answer per film and programme run).
const rerender=async()=>{run('typedFilmReads.clear();renderFilmShell()');for(let i=0;i<3;i++)await new Promise(resolve=>setImmediate(resolve));fetches.length=0;};
const programmeRow=id=>run(`films.find(item=>String(item.id)===${JSON.stringify(id)})||{catalogOnly:true,shows:[]}`);
run(`viewClock=${clock};CUTOFF=${clock};WINDOW_START=${clock-72*hour};WINDOW_END=${clock+24*hour};report={window:{from:${clock-72*hour},to:${clock+24*hour}},updatedAt:'2026-10-24T12:00:00Z',people:{directors:[{id:'d1',name:'Манн'}],actors:[{id:'a1',name:'Де Ниро'},{id:'a2',name:'Пакчино'}]}};urlReady=true`);
const show=(offset,channel,duration=2)=>({channelId:'id-'+channel,channel,start:clock+offset*hour,end:clock+(offset+duration)*hour});
const full={id:'heat-1995',filmId:'film:heat-1995',title:'Жара',original:'Heat',year:1995,runtime:170.4,genres:['Драма','Криминал'],poster:'https://image.example/heat.jpg',url:'https://letterboxd.com/film/heat-1995/',synopsis:'Полный синопсис без сокращения.',directors:[{id:'d1',name:'Манн'}],actors:[{id:'a1',name:'Де Ниро'},{id:'a2',name:'Пакчино'}],shows:[show(-80,'Старый'),show(-72,'Граница'),show(-2,'Архив'),show(3,'Премьера'),show(5,'Вечер')],catalogOnly:false};
const catalog={id:'tmdb_42',tmdbId:'42',canonicalIdentity:'tmdb:42',title:'Убежище',original:'Refuge',year:2023,runtime:90,genres:['Триллер'],directors:[],actors:[],shows:[show(-70,'Ночной')],catalogOnly:true,synopsis:''};
const partial={id:'bare',title:'Без данных',original:'Без данных',genres:[],directors:[],actors:[],shows:[]};
live.full=full;live.catalog=catalog;live.partial=partial;
run(`startedReady=true;films=[full,catalog,partial];enrichment={films:{'heat-1995':{actualRating:4.5,fingerprint:{plotMechanics:['heist','heist','nope'],moodIds:['tense','missing'],execution:{pace:'fast',plot_engine:'strong',opposition_competence:'not_applicable',stakes:'unknown',action_readability:'strong'}},prediction:{predictedRating:4.2,probability4Plus:0.66,confidence:'high',matchSignals:['Сильный сюжет','Расследование','<b>план</b>','Лишний фактор'],mainRisk:'Темп <может> просесть',stale:false}},'tmdb_42':{prediction:{predictedRating:3.5,probability4Plus:0.4,confidence:'low',stale:true}}}};startedIds=new Set(['heat-1995']);filmScreen='heat-1995'`);
const storedPrediction=run('JSON.stringify(enrichment.films["heat-1995"].prediction)');
run('renderFilmShell()');
await new Promise(resolve=>setImmediate(resolve));
await new Promise(resolve=>setImmediate(resolve));
assert.equal(fetches.length,1,'the film page asks the typed detail read');
assert.match(fetches[0].url,/\/api\/catalog\/film-id\/heat-1995/);
fetches.length=0;
const poster=query('#film-poster').innerHTML;
const score=query('#film-screen-score').innerHTML;
const synopsis=query('#film-screen-synopsis').innerHTML;
const credits=query('#film-screen-credits').innerHTML;
const availability=query('#film-screen-availability').innerHTML;
const actions=query('#film-screen-actions').innerHTML;
assert.equal(query('#film-screen-title').textContent,'Жара');
assert.equal(query('#film-screen-original').textContent,'Heat');
assert.match(query('#film-screen-meta').textContent,/1995 · 170 мин/);
assert.match(query('#film-screen-genres').textContent,/Драма · Криминал/);
assert.match(poster,/src="https:\/\/image\.example\/heat\.jpg"/);
assert.match(poster,/referrerpolicy="no-referrer"/);
assert.match(synopsis,/<p class="film-page-synopsis">Полный синопсис без сокращения\.<\/p>/);
assert.doesNotMatch(synopsis,/details|summary/);
assert.match(credits,/data-credit-kind="directors"/);
assert.match(credits,/data-credit-id="a1"/);
assert.match(credits,/data-credit-id="a2"/);
assert.match(credits,/<button /);
assert.match(credits,/Список может быть неполным/,'an answer without the credits section keeps the names of the row');
assert.match(score,/Моя оценка/);
assert.match(score,/>4\.5</);
assert.match(score,/прогноз/);
assert.match(score,/>4\.2</);
assert.match(score,/66%/);
assert.match(score,/уверенность<\/span><span class="film-scale" aria-hidden="true" data-level="3">[\s\S]*?<b>высокая<\/b>/);
assert.match(score,/role="img" aria-label="Шанс 4\.0 и выше: 66%"><i style="width:66%">/);
assert.ok(score.indexOf('film-mine')<score.indexOf('film-forecast'),'the own rating comes first');
assert.match(score,/aria-label="Почему может понравиться">\+</);
assert.match(score,/Сильный сюжет, Расследование и &lt;b&gt;план&lt;\/b&gt;/);
assert.doesNotMatch(score,/Лишний фактор/);
assert.match(score,/aria-label="Основной риск">−</);
assert.match(score,/Темп &lt;может&gt; просесть/);
assert.doesNotMatch(score,/matchSignals|mainRisk|<script|<b>план<\/b>/);
assert.equal(run('JSON.stringify(enrichment.films["heat-1995"].prediction)'),storedPrediction);
assert.equal(fetches.length,0,'showing the saved explanation does not fetch');
const traits=query('#film-screen-fingerprint').innerHTML,chips=query('#film-screen-chips').innerHTML;
assert.match(chips,/Ограбление/);
assert.equal((chips.match(/data-facet-value="heist"/g)||[]).length,1,'a repeated mechanic is one chip');
assert.match(chips,/Напряжённый/);
assert.match(traits,/data-facet-dimension="plot_engine"><span class="film-trait-name">Сюжетный двигатель<\/span><span class="film-scale" aria-hidden="true" data-level="3">/);
assert.doesNotMatch(traits.slice(traits.indexOf('data-facet-dimension="pace"')),/film-scale/,'pace is text');
assert.match(traits,/Темп/);
assert.match(traits,/быстрый/);
assert.match(traits,/Сюжетный двигатель/);
assert.match(traits,/сильный/);
assert.doesNotMatch(traits,/unknown|not_applicable|action_readability|Совпадает со вкусом|Основной риск|matchSignals|mainRisk/);
assert.doesNotMatch(score,/data-facet-kind|Ограбление/);
assert.equal(fetches.length,0,'showing the fingerprint does not fetch');
run(`enrichment.films['heat-1995'].prediction={predictedRating:4.2,probability4Plus:0.5,confidence:'medium',matchSignals:['Только сюжет',1,null,'  '],mainRisk:'   ',stale:false}`);
await rerender();
assert.match(query('#film-screen-score').innerHTML,/is-plus/);
assert.match(query('#film-screen-score').innerHTML,/Только сюжет/);
assert.doesNotMatch(query('#film-screen-score').innerHTML,/is-minus/);
assert.equal(run(`enrichment.films['heat-1995'].prediction.matchSignals.length`),4,'rendering does not drop stored signals');
run(`enrichment.films['heat-1995'].prediction={predictedRating:3,probability4Plus:0.2,confidence:'low',matchSignals:[],mainRisk:'Слабый финал',stale:false}`);
await rerender();
const riskOnly=query('#film-screen-score').innerHTML;
assert.match(riskOnly,/is-minus/);
assert.match(riskOnly,/Слабый финал/);
assert.doesNotMatch(riskOnly,/is-plus/);
run(`enrichment.films['heat-1995'].prediction=JSON.parse(${JSON.stringify(storedPrediction)})`);
await rerender();
assert.match(actions,/href="https:\/\/letterboxd\.com\/film\/heat-1995\/"/);
assert.match(actions,/data-started-id="heat-1995"/);
assert.match(actions,/aria-pressed="true"/);
assert.match(actions,/class="started-button icon-action"/);
assert.match(actions,/aria-label="Снять отметку «Начал смотреть»: Жара"/);
assert.doesNotMatch(actions,/<span>/,'an icon only, no caption');
assert.equal(actions.indexOf('letterboxd-link')<actions.indexOf('</a>'),true);
assert.ok(actions.indexOf('data-started-id')>actions.indexOf('</a>'));
assert.doesNotMatch(availability,/Осталось показов|Ближайший показ|Сейчас в эфире|film-callouts|film-nearest/,'no counter and no nearest panel');
assert.match(availability,/data-availability="available"/);
assert.doesNotMatch(availability,/Последний шанс|film-avail-head|film-show-group/);
assert.equal((availability.match(/data-film-channel=/g)||[]).length,3,'every showing once, no repeated channel line');
assert.equal((availability.match(/class="show-row/g)||[]).length,3,'one row per showing');
assert.doesNotMatch(availability,/<details/,'up to five rows nothing folds');
assert.doesNotMatch(availability,/Старый|Граница/);
assert.ok(availability.indexOf('is-future')<availability.indexOf('is-archive'),'what is ahead is listed before the archive');
assert.match(availability,/>повтор</);
assert.match(availability,/>архив[ ,]/);

run(`filmScreen='tmdb_42';renderFilmShell()`);
await new Promise(resolve=>setImmediate(resolve));
await new Promise(resolve=>setImmediate(resolve));
assert.equal(query('#film-screen-title').textContent,'Убежище');
assert.equal(query('#film-screen-status').textContent,'Только в каталоге');
assert.match(query('#film-screen-score').innerHTML,/ожидает пересчёта/);
assert.match(query('#film-screen-score').innerHTML,/уверенность<\/span><span class="film-scale" aria-hidden="true" data-level="1">.*?<b>низкая<\/b>/);
assert.match(query('#film-screen-score').innerHTML,/ещё не ставил/,'complete coverage with no recorded fact: nothing is stored');
assert.doesNotMatch(query('#film-screen-score').innerHTML,/Совпадает со вкусом|Основной риск|film-why/);
assert.match(query('#film-screen-synopsis').innerHTML,/Синопсис не сохранён/);
assert.match(query('#film-screen-availability').innerHTML,/Последний шанс/);
assert.doesNotMatch(query('#film-screen-availability').innerHTML,/Осталось показов/);
assert.equal((query('#film-screen-availability').innerHTML.match(/data-film-channel=/g)||[]).length,1,'one show, one line');
assert.match(query('#film-poster').innerHTML,/no-poster/);
assert.equal(fetches.filter(entry=>entry.url.includes('/api/catalog/film-id/tmdb_42')).length,1);
fetches.length=0;

run(`filmScreen='bare';renderFilmShell()`);
await new Promise(resolve=>setImmediate(resolve));
await new Promise(resolve=>setImmediate(resolve));
assert.equal(query('#film-screen-title').textContent,'Без данных');
assert.match(query('#film-screen-synopsis').innerHTML,/Синопсис не сохранён/);
assert.match(query('#film-screen-credits').innerHTML,/Сведения о людях недоступны/,'an unread section is not «нет людей»');
assert.match(query('#film-screen-fingerprint').innerHTML,/Характеристики не сохранены/);
assert.equal(query('#film-screen-chips').innerHTML,'');
assert.doesNotMatch(query('#film-screen-fingerprint').innerHTML,/film-chip/);
assert.match(query('#film-screen-score').innerHTML,/Прогноза пока нет/);
assert.doesNotMatch(query('#film-screen-score').innerHTML,/Совпадает со вкусом|Основной риск|film-why/);
assert.match(query('#film-screen-score').innerHTML,/ещё не ставил/,'complete coverage with no recorded fact: nothing is stored');
assert.match(query('#film-screen-availability').innerHTML,/<p class="film-missing">Показов в программе нет\.<\/p>/);
assert.equal(query('#film-screen-original').textContent,'');
assert.equal(fetches.filter(entry=>entry.url.includes('/api/catalog/film-id/bare')).length,1);
fetches.length=0;

run(`filmScreen='missing';renderFilmShell()`);
await new Promise(resolve=>setImmediate(resolve));
await new Promise(resolve=>setImmediate(resolve));
assert.equal(fetches.length,1);
assert.match(fetches[0].url,/\/api\/catalog\/film-id\/missing/);
fetches.length=0;
assert.equal(query('#film-screen-title').textContent,'Фильм не найден');
assert.equal(query('#film-screen-score').innerHTML,'');
assert.equal(query('#film-screen-availability').innerHTML,'');
assert.match(query('#film-screen-status').textContent,/нет фильма/);

// ADR 0284 (AIR-1045): a channel of the film page opens the guide on that channel by its id; Back returns to the film.
window.history.replaceState({iptvFilm:'heat-1995'},'','/film/heat-1995?return=%2F%3Fq%3Dzara');
stack.splice(0,stack.length,{href:window.location.href,state:{iptvFilm:'heat-1995'}});index=0;
run(`filmScreen='heat-1995';state.channels=new Set();renderFilmShell()`);
const linked=query('#film-screen-availability').innerHTML;
assert.match(linked,/<a class="channel-filter" href="\/guide\?channel=id-%D0%9F%D1%80%D0%B5%D0%BC%D1%8C%D0%B5%D1%80%D0%B0&amp;return=%2F%3Fq%3Dzara|<a class="channel-filter" href="\/guide\?channel=id-%D0%9F%D1%80%D0%B5%D0%BC%D1%8C%D0%B5%D1%80%D0%B0&return=%2F%3Fq%3Dzara/);
assert.match(linked,/data-film-channel="id-Премьера"/);
assert.doesNotMatch(linked,/data-channel=/,'the film page no longer filters by channel name');
const clickChannel=extra=>run(`onMovieClick({button:0,${extra||''}target:{closest(selector){return selector==='a[data-film-channel]'?{dataset:{filmChannel:'ch007'}}:null;}},preventDefault(){this.defaultPrevented=true;}})`);
clickChannel('ctrlKey:true,');
assert.equal(stack.length,1,'a modified click is left to the browser');
run('var opened=[];var realOpenGuide=openGuide;openGuide=channel=>opened.push(channel)');
clickChannel();
assert.deepEqual([...run('opened')],['ch007']);
run('openGuide=realOpenGuide');
clickChannel();
assert.equal(new URL(window.location.href).pathname,'/guide');
assert.equal(new URL(window.location.href).searchParams.get('channel'),'ch007');
assert.equal(new URL(window.location.href).searchParams.get('return'),'/?q=zara');
assert.equal(run('filmScreen'),null);
window.history.back();
assert.equal(new URL(window.location.href).pathname,'/film/heat-1995');
assert.equal(run('filmScreen'),'film:heat-1995');
assert.equal(run('guideScreen'),false);
assert.equal(run('state.channels.size'),0);
assert.match(run(`filmChannelLink({channel:'Без <id>'})`),/^<span class="channel">Без &lt;id&gt;<\/span>$/,'a show without channelId stays plain text');
stack.splice(0,stack.length,{href:window.location.href,state:{iptvFilm:'heat-1995'}});index=0;
fetches.length=0;

const liveNow={id:'live-1',title:'Прямой эфир',original:'Live',year:2024,runtime:100,genres:['Драма'],directors:[],actors:[],shows:[{channelId:'id-Эфир',channel:'Эфир',start:clock-hour,end:clock+hour},{channelId:'id-Повтор',channel:'Повтор',start:clock+4*hour,end:clock+6*hour}]};
live.liveNow=liveNow;
run(`films.push(liveNow);filmScreen='live-1';renderFilmShell()`);
await new Promise(resolve=>setImmediate(resolve));
await new Promise(resolve=>setImmediate(resolve));
const onAir=query('#film-screen-availability').innerHTML;
assert.doesNotMatch(onAir,/Сейчас в эфире|Следующий показ|Ближайший показ|film-callouts/,'no nearest panel');
assert.match(onAir,/data-availability="soon"/,'a show on air with no archive is only soon');
assert.match(onAir,/Архив появится после[^<]*не проверяется/,'the archive time is the end of the show, as a calculation');
assert.match(onAir,/в эфире до /);
assert.doesNotMatch(onAir,/архив до /,'a live show is not a ready archive');
assert.equal((onAir.match(/data-film-channel="id-Эфир"/g)||[]).length,1);
assert.match(onAir,/data-film-channel="id-Повтор"/);
assert.match(onAir,/is-on-air/);
const listed=onAir.slice(onAir.indexOf('film-show-list'));
assert.ok(listed.indexOf('Эфир')>=0&&listed.indexOf('Повтор')>listed.indexOf('Эфир'));

run(`startedReady=true;startedIds=new Set();filmScreen='heat-1995';savingStarted.clear();loadEvents=()=>{}`);
await rerender();
let startedPosts=0;
let releaseStarted;
live.fetch=(url,options)=>{
 const method=options?.method||'GET';
 if(String(url)==='/api/started'&&method==='POST'){startedPosts++;return new Promise(resolve=>{releaseStarted=resolve;});}
 return Promise.resolve({ok:true,json:async()=>({events:[]})});
};
const clickStarted=()=>run(`onMovieClick({target:{closest(selector){return selector==='[data-started-id]'?{dataset:{startedId:'heat-1995'}}:null;}},preventDefault(){},stopPropagation(){}})`);
const firstClick=clickStarted();
assert.match(query('#film-screen-actions').innerHTML,/aria-busy="true"/);
assert.match(query('#film-screen-actions').innerHTML,/disabled/);
assert.match(query('#film-screen-actions').innerHTML,/aria-pressed="false"/);
clickStarted();
assert.equal(startedPosts,1,'a second click does not send another started request');
releaseStarted({ok:true,json:async()=>({id:'heat-1995',started:true})});
await firstClick;
assert.match(query('#film-screen-actions').innerHTML,/aria-pressed="true"/);
assert.doesNotMatch(query('#film-screen-actions').innerHTML,/\sdisabled/);
assert.doesNotMatch(query('#film-screen-actions').innerHTML,/aria-busy="true"/);
assert.equal(run(`startedIds.has('heat-1995')`),true);
assert.equal(focused.at(-1),'#film-screen [data-started-id="heat-1995"]');
live.fetch=async()=>({ok:false,status:500,json:async()=>({})});
await run(`toggleStarted('heat-1995')`);
live.fetch=(url,options)=>{
 const text=String(url);
 if(text.includes('/api/catalog/film-id/')){
  // The page asks by the Film's own id (`film:…`); the fixtures are keyed by the older spelling of the same Film.
   const segment=decodeURIComponent((text.split('/film-id/')[1]||'').split('?')[0]).replace(/^film:tmdb:/,'tmdb_').replace(/^film:/,'');
  const movie=/^tmdb_([1-9]\d{0,11})$/.exec(segment);
  const body=movie?{contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:'+movie[1],requested:{scheme:'tmdb_movie',value:movie[1]},display:{state:'resolved',title:{value:''}},claims:[{scheme:'tmdb',value:movie[1]}]}:{contract:'film-detail/1',verdict:'found',filmId:'film:'+segment,requested:{scheme:'letterboxd_lid',value:segment},display:{state:'resolved',title:{value:''}},claims:[{scheme:'letterboxd',value:segment}]};
  body.sections=sectionsOf(programmeRow(segment),run(`enrichment.films[${JSON.stringify(segment)}]||{}`));
  return Promise.resolve({ok:true,status:200,json:async()=>body,headers:{get(){return null;}}});
 }
 return Promise.resolve({ok:false,status:500,json:async()=>({})});
};
assert.equal(run(`startedIds.has('heat-1995')`),true,'a failed save does not change the started mark');
assert.match(query('#film-screen-actions').innerHTML,/aria-pressed="true"/);
assert.doesNotMatch(query('#film-screen-actions').innerHTML,/\sdisabled/);
assert.equal(query('#progress-error').hidden,false);
assert.match(query('#progress-error-text').textContent,/Не удалось сохранить/);
assert.equal(focused.at(-1),'#film-screen [data-started-id="heat-1995"]');

function chooseFacet(kind,value,dimension=''){
 run(`onMovieClick({target:{closest(selector){return selector==='[data-facet-kind]'?{dataset:{facetKind:'${kind}',facetValue:'${value}',facetDimension:'${dimension}'}}:null;}},preventDefault(){},stopPropagation(){}})`);
}
function openFromList(){
 stack.splice(0,stack.length,{href:'https://iptv.example/?q=zara',state:null});
 index=0;
 window.location.href=stack[0].href;
 run(`state.query='zara';state.directors='';state.actors='';state.channels=new Set();filmScreen=null;openFilm('film:heat-1995')`);
}
function choosePerson(kind,id){
 run(`onMovieClick({target:{closest(selector){return selector==='[data-credit-id]'?{dataset:{creditKind:'${kind}',creditId:'${id}'}}:null;}},preventDefault(){},stopPropagation(){}})`);
}
// AIR-381: the film page keeps the programme sidebar. A person or a facet chosen on it stays on the film page, is reflected in the filter state
// (and so in the sidebar) at once, and is part of the programme state «На главную» returns to.
const returnOf=()=>run('ReturnHome.fromSearch(new URL(window.location.href).search)');
for(const [kind,id,param] of [['directors','d1','director'],['actors','a1','actor']]){
 openFromList();
 const filmEntry=window.location.href;
 choosePerson(kind,id);
 assert.equal(new URL(window.location.href).pathname,'/film/heat-1995','a person stays on the film page');
 assert.equal(run('filmScreen'),'film:heat-1995');
 assert.equal(run('state.'+kind),id,'the sidebar filter state follows at once');
 const home=new URL('https://iptv.example'+returnOf());
 assert.equal(home.searchParams.get(param),id,'the return target carries the chosen person');
 assert.equal(home.searchParams.get('q'),'zara','and the rest of the programme state');
 assert.equal(stack.length,2,'no history entry is added for a filter change');
 run('returnHome()');
 assert.equal(new URL(window.location.href).pathname,'/');
 assert.equal(new URL(window.location.href).searchParams.get(param),id,'«На главную» returns to the chosen set');
 assert.equal(new URL(window.location.href).searchParams.get('q'),'zara');
 assert.equal(run('filmScreen'),null);
 run(`state.directors='';state.actors=''`);
 void filmEntry;
}
openFromList();
run(`state.genres=new Set(['Драма']);state.mechanics=new Set(['heist'])`);
chooseFacet('mechanics','heist');
assert.equal(new URL(window.location.href).pathname,'/film/heat-1995','a mechanic stays on the film page');
assert.equal(run('state.mechanics.size'),1);
let target=new URL('https://iptv.example'+returnOf());
assert.deepEqual(target.searchParams.getAll('mechanic'),['heist']);
assert.equal(target.searchParams.get('genre'),'Драма');
assert.equal(target.searchParams.get('q'),'zara');
chooseFacet('moods','tense');
assert.equal(new URL(window.location.href).pathname,'/film/heat-1995');
target=new URL('https://iptv.example'+returnOf());
assert.equal(target.searchParams.get('mood'),'tense');
assert.deepEqual(target.searchParams.getAll('mechanic'),['heist'],'earlier choices stay in the target');
chooseFacet('execution','fast','pace');
target=new URL('https://iptv.example'+returnOf());
assert.deepEqual(target.searchParams.getAll('execution'),['pace:fast']);
assert.equal(run(`state.execution.pace.has('fast')`),true);
run('returnHome()');
const afterFacets=new URL(window.location.href);
assert.equal(afterFacets.pathname,'/');
assert.equal(afterFacets.searchParams.get('mood'),'tense');
assert.deepEqual(afterFacets.searchParams.getAll('mechanic'),['heist']);
assert.deepEqual(afterFacets.searchParams.getAll('execution'),['pace:fast']);
run(`state.mechanics=new Set();state.moods=new Set();state.execution=emptyExecution();state.genres=new Set()`);
// A deep link to a film (no return target): a facet chosen there is still part of the way home.
stack.splice(0,stack.length,{href:'https://iptv.example/film/heat-1995',state:null});
index=0;
window.location.href=stack[0].href;
run(`filmScreen='heat-1995';state.query='';state.genres=new Set(['Драма']);state.mechanics=new Set();state.moods=new Set();state.execution=emptyExecution()`);
chooseFacet('mechanics','heist');
assert.equal(new URL(window.location.href).pathname,'/film/heat-1995');
const direct=new URL('https://iptv.example'+returnOf());
assert.equal(direct.pathname,'/');
assert.equal(direct.searchParams.get('mechanic'),'heist');
assert.equal(direct.searchParams.get('genre'),'Драма');
run('returnHome()');
assert.equal(new URL(window.location.href).pathname,'/');
assert.equal(new URL(window.location.href).searchParams.get('mechanic'),'heist');
window.history.back();
assert.equal(new URL(window.location.href).pathname,'/film/heat-1995');
run(`enrichment.films.partialfp={fingerprint:{plotMechanics:['rescue'],moodIds:[],execution:{pace:'unknown',opposition_competence:'not_applicable'}}}`);
run(`films.push({id:'partialfp',title:'Часть',original:'Часть',genres:[],directors:[],actors:[],shows:[]});filmScreen='partialfp';renderFilmShell()`);
for(let i=0;i<4;i++)await new Promise(resolve=>setImmediate(resolve));
const partialTraits=query('#film-screen-fingerprint').innerHTML;
assert.match(query('#film-screen-chips').innerHTML,/Спасение/);
assert.match(partialTraits,/Уровни характеристик не сохранены/);
assert.doesNotMatch(partialTraits,/unknown|not_applicable|film-scale|film-execution/,'an unknown value is never drawn as a level');
fetches.length=0;
const other={id:'other-1',title:'Другой',original:'Other',year:2001,genres:[],directors:[],actors:[],shows:[]};
const twinA={id:'twin-a',title:'Жара',original:'Heat A',year:1995,genres:[],directors:[],actors:[],shows:[]};
const twinB={id:'twin-b',title:'Жара',original:'Heat B',year:2013,genres:[],directors:[],actors:[],shows:[]};
const bareOther={id:'bare-other',title:'Пустой',original:'Empty',year:1990,genres:[],directors:[],actors:[],shows:[]};
live.other=other;live.twinA=twinA;live.twinB=twinB;live.bareOther=bareOther;
run(`films.push(other,twinA,twinB,bareOther)`);
run(`enrichment.films['other-1']={fingerprint:{plotMechanics:['heist','rescue'],moodIds:['tense','light'],execution:{pace:'slow',plot_engine:'weak',stakes:'unknown',opposition_competence:'not_applicable'}}}`);
run(`enrichment.films['twin-a']={fingerprint:{plotMechanics:['mystery'],moodIds:[],execution:{pace:'fast'}}}`);
run(`enrichment.films['twin-b']={fingerprint:{plotMechanics:['mystery'],moodIds:[],execution:{}}}`);
const rowOf=(html,label)=>html.slice(html.indexOf(`<th scope="row">${label}</th>`),html.indexOf('</tr>',html.indexOf(`<th scope="row">${label}</th>`)));
// A pick is a Film of the catalog and its column comes from its own typed read, here already held.
const holdPick=id=>{const film=run(`films.find(item=>'film:'+item.id===${JSON.stringify(id)})`);if(!film)return;const item=run(`enrichment.films[${JSON.stringify(film.id)}]||{}`);
 live.pickBody={contract:'film-detail/1',verdict:'found',filmId:id,display:{state:'resolved',title:{value:film.title}},claims:[],sections:{...sectionsOf(film,item),metadata:{state:'resolved',year:film.year??null,originalTitle:film.original,genres:[]}}};
 run(`typedFilmReads.set(${JSON.stringify(id)},{state:'found',body:pickBody})`);};
const compareWith=ids=>{ids.forEach(holdPick);run(`filmCompareIds=${JSON.stringify(ids)};renderFilmCompare()`);return query('#film-compare-result').innerHTML;};
run(`filmScreen='heat-1995';state.mechanics=new Set();renderFilmShell()`);
const compared=compareWith(['film:other-1','film:twin-b']);
assert.match(compared,/data-compare-open="film:other-1"/);
assert.match(compared,/Другой · 2001/);
assert.match(rowOf(compared,'Темп'),/<td>быстрый<\/td><td>медленный<\/td><td class="is-missing">нет данных<\/td>/,'pace is text and a missing one is named');
assert.match(rowOf(compared,'Сюжетный двигатель'),/data-level="3"[\s\S]*data-level="1"[\s\S]*is-missing/);
assert.match(rowOf(compared,'Прогноз'),/4\.2 · 66%[\s\S]*нет данных/);
assert.doesNotMatch(compared,/лучше|хуже|unknown|not_applicable|Ставки|Компетентность противника|рекомен|похожесть|Общая механика/);
assert.equal(new URL(window.location.href).pathname,'/film/heat-1995');
assert.equal(run('state.mechanics.size'),0);
assert.equal(fetches.length,0,'comparing fingerprints does not fetch');
assert.match(compareWith(['heat-1995']),/Выбери до трёх фильмов/,'the film itself is not a column');
assert.doesNotMatch(compareWith(['heat-1995']),/film-compare-matrix/);
assert.match(compareWith(['film:bare-other']),/data-compare-open="film:bare-other"/);
assert.match(rowOf(compareWith(['film:bare-other']),'Темп'),/is-missing/,'a film with nothing stored reads «нет данных»');
assert.deepEqual([...run(`filmCompareHeadings([{title:'Жара',year:1995,original:'Heat'},{title:'Жара',year:1995,original:'Heat A'},{title:'Другой',year:2001,original:'Other'}])`)],['Жара · 1995 · Heat','Жара · 1995 · Heat A','Другой · 2001'],'one name and year is told apart by the original title');
assert.equal(fetches.length,0);
stack.splice(0,stack.length,{href:'https://iptv.example/film/heat-1995',state:{iptvFilm:'heat-1995'}});
index=0;
window.location.href=stack[0].href;
window.scrollY=480;
run(`filmScreen='film:heat-1995';filmCompareFilm='film:heat-1995';filmCompareIds=['film:other-1'];filmCompareById=new Map();filmScrollById=new Map()`);
run(`onMovieClick({target:{closest(selector){return selector==='[data-compare-open]'?{dataset:{compareOpen:'film:other-1'}}:null;}},preventDefault(){}})`);
assert.equal(new URL(window.location.href).pathname,'/film/other-1');
assert.equal(window.scrollY,0);
window.history.back();
assert.equal(new URL(window.location.href).pathname,'/film/heat-1995');
assert.equal(window.scrollY,480);
assert.equal(run('filmCompareIds.join()'),'film:other-1');
assert.equal(fetches.length,0,'opening the compared film does not fetch');

// Nothing has answered for the film: a neutral loading line, never an absence; a failed view says so and offers a retry.
{const before=run('[ratingsLoaded,enrichmentUnavailable]'),card=()=>run(`filmScore({id:'unanswered',detailCredits:{state:'loading'}})`);
 run('ratingsLoaded=false;enrichmentUnavailable=false');
 assert.match(card(),/Загружаем…/);assert.doesNotMatch(card(),/ещё не ставил|Прогноза пока нет|Повторить/);
 assert.match(run(`fingerprintMissing({id:'unanswered'})`),/Загружаем…/);
 run('enrichmentUnavailable=true');
 const failed=run(`filmScore({id:'unanswered'})`);
 assert.match(failed,/Оценка не загрузилась[\s\S]*data-score-retry>Повторить[\s\S]*Прогноз не загрузился/);assert.doesNotMatch(failed,/ещё не ставил|Прогноза пока нет/);
 run('ratingsLoaded=true;enrichmentUnavailable=false');
 assert.match(run(`filmScore({id:'unanswered'})`),/ещё не ставил[\s\S]*Прогноза пока нет/,'absence is said once the view answered');
 run(`ratingsLoaded=${before[0]};enrichmentUnavailable=${before[1]}`);}

{const fold={open:true},next={open:false},focused=[];let markup='';
 const button={tagName:'BUTTON',attributes:[{name:'data-facet-value',value:'x'}],focus(){}},twin={focus(){focused.push('twin');}};
 let folds=[fold];
 const node={get innerHTML(){return markup;},set innerHTML(value){markup=value;folds=[next];},contains:target=>target===button,querySelectorAll:selector=>selector==='details'?folds:markup==='a'?[button]:[twin]};
 nodes.set('#repaint-probe',node);
 run(`setFilmHtml('repaint-probe','a')`);next.open=false;folds=[fold];
 run(`document.activeElement=null`);live.button=button;run('document.activeElement=button');
 run(`setFilmHtml('repaint-probe','a')`);assert.equal(folds[0],fold,'the same markup is not written again');
 run(`setFilmHtml('repaint-probe','b')`);assert.equal(next.open,true,'an open fold stays open');assert.deepEqual(focused,['twin'],'focus moves to the same control');
 run('document.activeElement=null');nodes.delete('#repaint-probe');}

const css=fs.readFileSync('public/styles.css','utf8');
const html=fs.readFileSync('public/index.html','utf8');
assert.match(css,/@media\(max-width:760px\)\{\s*\.film-hero\{grid-template-columns:minmax\(0,1fr\)/);
assert.match(css,/\.movie-card \.started-action|\.started-action\{position:absolute;right:18px;bottom:16px/);
assert.match(css,/\.film-screen \.started-action\{position:static/);
assert.doesNotMatch(css,/#film-screen\{max-width|\.film-read\{/,'the film page uses the full content width');
assert.doesNotMatch(css,/\.film-screen\{[^}]*max-width/);
assert.doesNotMatch(html,/class="film-read"/);
assert.match(css,/#film-screen-identity\{display:none\}/);
assert.match(css,/html\.film-screen \.page-heading,html\.film-screen \.demo-note,html\.film-screen \.search-panel,html\.film-screen \.results\{display:none!important\}/,'AIR-381: the film page replaces only the programme column: the workspace and its sidebar stay');
assert.doesNotMatch(css,/html\.film-screen \.workspace\{display:none/,'the sidebar is not hidden on a film page');
// the programme search panel is covered by the grouped rule above
assert.doesNotMatch(css,/html\.film-screen \.status-footer\{display:\s*none/,'the film screen keeps the status footer');
assert.match(html,/id="film-screen-availability"/);
assert.match(html,/id="film-similar"/);
assert(html.indexOf('id="film-screen-availability"')<html.indexOf('id="film-similar"')&&html.indexOf('id="film-similar"')<html.indexOf('id="film-screen-identity"'),'similar films follow the open film availability');
assert.equal(query('#film-similar').hidden,true,'no strong match hides the section');
assert.equal(query('#film-similar-cards').innerHTML,'');
assert.equal(fetches.length,0,'an empty similar section does not fetch');
assert.match(html,/id="film-screen-identity" hidden/);
const filmMarkup=html.slice(html.indexOf('id="film-screen"'),html.indexOf('class="search-panel"'));
assert.doesNotMatch(filmMarkup,/search-scope|Названия|Люди|Сюжет/);
// AIR-649: every section state says what it proves for its own block, and nothing is turned into a negative.
const bodyOf=(n,sections)=>({contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:'+n,requested:{scheme:'tmdb_movie',value:String(n)},display:{state:'resolved',title:{value:'Секции '+n}},claims:[{scheme:'tmdb',value:String(n)}],sections});
const sections=over=>({...sectionsOf({shows:[]}),personal:{state:'present',watched:{state:'present',value:false},rating:{state:'absent'},coverage:{state:'complete'}},...over});
let sectionFilm=900;
const openSections=async over=>{const n=++sectionFilm;sectionOverrides['tmdb_'+n]=sections(over);live.fetch=async(url)=>{const segment=decodeURIComponent(String(url).split('/film-id/')[1].split('?')[0]);return {ok:true,status:200,json:async()=>bodyOf(segment.slice(5),sectionOverrides[segment])};};run(`filmScreen='tmdb_${n}';renderFilmShell()`);for(let i=0;i<4;i++)await new Promise(resolve=>setImmediate(resolve));return {status:query('#film-screen-status').textContent,listed:!query('#film-screen-watchlist').hidden,score:query('#film-screen-score').innerHTML,availability:query('#film-screen-availability').innerHTML,traits:query('#film-screen-fingerprint').innerHTML};};
const forecast={predictedRating:4.1,probability4Plus:.7,confidence:'medium',matchSignals:[],mainRisk:null,moodIds:[]};
const predictions=(state,extra={})=>({state,route:'legacy',prediction:null,fingerprint:null,freshness:{state:'unknown',reason:'no_prediction'},...extra});
const shown={channelId:'c',channel:'Секция',start:clock+2*hour,end:clock+4*hour};
const availabilityOf=(state,shows,extra={})=>({state,coverage:'known_only',programmeRunId:'G1',generation:1,shows,lifecycle:null,...extra});
let page=await openSections({});
assert.equal(page.status,'');
assert.match(page.score,/Прогноза пока нет/);
assert.match(page.score,/ещё не ставил/,'an explicit "no rating" is absent');
assert.match(page.availability,/Показов в программе нет\./);
page=await openSections({watchlist:{state:'present',member:true}});
assert.equal(page.listed,true,'a proven membership is marked «В watchlist»');
page=await openSections({watchlist:{state:'present',member:false}});
assert.equal(page.listed,false);
assert.equal(page.status,'Только в каталоге');
page=await openSections({watchlist:{state:'unavailable',member:'unknown',reason:'watchlist_unavailable'}});
assert.equal(page.status,'Watchlist сейчас прочитать не удалось');
assert.equal(page.listed,false,'an unread membership is not marked');
assert.doesNotMatch(page.status,/watchlist_unavailable/);
page=await openSections({availability:{state:'unavailable',coverage:null,shows:null,reason:'published_epg_unavailable'}});
assert.match(page.availability,/Показы сейчас прочитать не удалось/);
assert.doesNotMatch(page.availability,/Показов в программе нет|published_epg/);
assert.match(page.score,/Прогноза пока нет/,'the other blocks stay');
page=await openSections({availability:availabilityOf('unknown',[],{reason:'no_verified_alias'})});
assert.match(page.availability,/Показы неизвестны/);
page=await openSections({availability:availabilityOf('partial',[shown],{reason:'shows_limit'})});
assert.match(page.availability,/Показана только часть показов/);
assert.match(page.availability,/data-film-channel="c"/);
page=await openSections({availability:availabilityOf('partial',[shown],{reason:'alias_overflow'})});
assert.match(page.availability,/Список показов может быть неполным/);
page=await openSections({personal:{state:'unavailable',watched:{state:'unknown'},rating:{state:'unknown'},coverage:{state:'unavailable'},reason:'personal_unavailable'}});
assert.match(page.score,/Оценка не загрузилась[\s\S]*data-score-retry/);
page=await openSections({personal:{state:'unknown',watched:{state:'unknown'},rating:{state:'unknown'},coverage:{state:'complete'},reason:'no_recorded_fact'}});
assert.match(page.score,/ещё не ставил/);
assert.doesNotMatch(page.score,/неизвестна|Просмотрен/);
for(const [state,coverage] of [['partial','partial'],['conflict','conflict'],['unknown','partial']]){
 page=await openSections({personal:{state,watched:{state:'unknown'},rating:{state:'unknown'},coverage:{state:coverage}}});
 assert.match(page.score,/Оценка неизвестна/,state+'/'+coverage);
 assert.doesNotMatch(page.score,/ещё не ставил|Просмотрен/);
}
page=await openSections({personal:{state:'partial',watched:{state:'present',value:true},rating:{state:'present',value:4},coverage:{state:'partial'}}});
assert.match(page.score,/>4\.0<[\s\S]*Просмотрен/);
page=await openSections({predictions:predictions('unavailable',{reason:'prediction_held'})});
assert.match(page.score,/Прогноз не загрузился<\/p><button [^>]*data-score-retry>Повторить/);
assert.match(page.traits,/Характеристики сейчас прочитать не удалось/);
assert.doesNotMatch(page.score+page.traits,/prediction_held/);
page=await openSections({predictions:predictions('unknown',{reason:'no_stored_prediction'})});
assert.match(page.score,/Прогноза пока нет/);
assert.doesNotMatch(page.score,/неполн|не значит|data-score-retry/,'one short line, nothing to retry');
assert.match(page.traits,/Характеристики неизвестны/);
page=await openSections({predictions:predictions('absent',{route:'film_id'})});
assert.match(page.score,/Прогноза пока нет/);
page=await openSections({predictions:predictions('partial',{prediction:forecast,freshness:{state:'current'},reason:'candidates_differ',candidates:[{storageId:'tmdb_1',shown:true},{storageId:'x',shown:false}]})});
assert.match(page.score,/>4\.1</);
assert.doesNotMatch(page.score,/неполные|candidates|tmdb_1|неизвестна ак/,'two differing predictions show the marked one and nothing more');
page=await openSections({predictions:predictions('partial',{prediction:forecast,freshness:{state:'unknown',reason:'fingerprint_unproved'},fingerprintReason:'x'})});
assert.match(page.score,/актуальность неизвестна/);
page=await openSections({predictions:predictions('present',{prediction:forecast,freshness:{state:'stale',reason:'material_input_changed'}})});
assert.match(page.score,/ожидает пересчёта/);
page=await openSections({watchlist:undefined,availability:undefined,personal:undefined,predictions:undefined});
assert.match(page.score+page.availability+page.traits+page.status,/прочитать не удалось|не загрузил/);
assert.doesNotMatch(page.score+page.availability+page.traits,/не собраны|не сохранена|ещё не ставил|Показов в программе нет/);
// A film with no loaded row keeps a Letterboxd link: its one trusted Letterboxd id, ahead of the TMDB redirect.
assert.equal(run(`letterboxdHref(pageFromTyped({filmId:'film:x',claims:[{scheme:'letterboxd',value:'29qU'},{scheme:'tmdb',value:'42'}]}),{catalog:true})`),'https://boxd.it/29qU');
assert.equal(run(`letterboxdHref(pageFromTyped({filmId:'film:x',claims:[{scheme:'letterboxd',value:'29qU'}]}))`),'https://boxd.it/29qU');
assert.equal(run(`letterboxdHref(pageFromTyped({filmId:'film:x',claims:[{scheme:'letterboxd',value:'a/../b'}]}))`),'','a value outside the lid grammar builds no link');
assert.equal(run(`letterboxdHref(pageFromTyped({filmId:'film:x',claims:[{scheme:'letterboxd',value:'29qU'},{scheme:'letterboxd',value:'2aaa'}]}))`),'','two ids: no guess');
live.fetch=async url=>{const segment=decodeURIComponent(String(url).split('/film-id/')[1].split('?')[0]);return {ok:true,status:200,json:async()=>({contract:'film-detail/1',verdict:'found',filmId:'film:'+segment,requested:{scheme:'letterboxd_lid',value:segment},display:{state:'resolved',title:{value:''}},claims:[{scheme:'letterboxd',value:segment}],sections:sectionsOf(programmeRow(segment),run(`enrichment.films[${JSON.stringify(segment)}]||{}`))})};};
run(`films=[];findsSource.films=[];programmeReady=true;typedFilmReads.clear();typedFilmReads.set('1Irc',{state:'found',body:{contract:'film-detail/1',verdict:'found',filmId:'film:1Irc',requested:{scheme:'letterboxd_lid',value:'1Irc'},display:{state:'resolved',title:{value:'Приключения Тинтина: Тайна «Единорога»'}},sections:{metadata:{state:'resolved',year:2011,runtime:107,genres:['Приключения'],url:'https://letterboxd.com/film/the-adventures-of-tintin/',originalTitle:'The Adventures of Tintin',poster:'https://image.example/tintin.jpg',synopsis:'Репортёр и его пёс.'},credits:{state:'resolved',people:[]}}},token:null,refreshing:false,at:Date.now()});filmScreen='1Irc';renderFilmShell()`);
assert.equal(query('#film-screen-title').textContent,'Приключения Тинтина: Тайна «Единорога»');
assert.match(query('#film-poster').innerHTML,/src="https:\/\/image\.example\/tintin\.jpg"/);
assert.match(query('#film-screen-synopsis').innerHTML,/Репортёр и его пёс/);
assert.match(query('#film-screen-meta').textContent,/2011 · 107 мин/);
// The page-bounded view is no answer for a film it lacks while that film's typed read is pending.
run(`var savedScreen=filmScreen,savedLoaded=ratingsLoaded;ratingsLoaded=true;filmScreen='absent-from-view';typedFilmReads.set('absent-from-view',{state:'loading',token:Symbol()})`);
const pendingScore=run(`filmScore({id:'absent-from-view',shows:[]})`);
assert.match(pendingScore,/Загружаем/);
assert.doesNotMatch(pendingScore,/ещё не ставил|Прогноза пока нет/);
// The same film after its typed read failed: «не загрузился» with a retry, never a claimed absence.
for(const state of ['unavailable','error']){
 run(`typedFilmReads.set('absent-from-view',{state:'${state}',token:null})`);
 const failedScore=run(`filmScore({id:'absent-from-view',shows:[]})`);
 assert.match(failedScore,/Оценка не загрузилась/);
 assert.match(failedScore,/Прогноз не загрузился/);
 assert.match(failedScore,/data-score-retry>Повторить</);
 assert.doesNotMatch(failedScore,/ещё не ставил|Прогноза пока нет|Загружаем/);
}
run(`typedFilmReads.delete('absent-from-view');filmScreen=savedScreen;ratingsLoaded=savedLoaded`);
// An open fold stays within one film and is not carried to the next by position.
const fold=run(`(()=>{const node=$('#film-screen-history'),folds=[{open:false}],saved=node.querySelectorAll,was=filmScreen;node.querySelectorAll=selector=>selector==='details'?folds:[];const out=[];filmScreen='a';setFilmHtml('film-screen-history','<details>1</details>');folds[0].open=true;node.querySelectorAll=selector=>selector==='details'?[folds[0]]:[];const next={open:false};let reads=0;node.querySelectorAll=selector=>selector==='details'?[reads++?next:folds[0]]:[];setFilmHtml('film-screen-history','<details>2</details>');out.push(next.open);next.open=false;reads=0;filmScreen='b';node.querySelectorAll=selector=>selector==='details'?[next]:[];const before=folds[0];setFilmHtml('film-screen-history','<details>2</details>');out.push(next.open);node.querySelectorAll=saved;filmScreen=was;return out;})()`);
assert.deepEqual([...fold],[true,false]);
// Film page icons carry no text line: an unavailable eye is dimmed and named, a failed press is a hint that clears itself.
const shell=fs.readFileSync('public/index.html','utf8');
assert.match(shell,/id="film-action-hint" class="action-hint" role="status" aria-live="polite"/);
assert.doesNotMatch(shell,/film-screen-progress/);
const eye=run(`(()=>{const ready=startedReady,loading=startedLoading;startedReady=false;startedLoading=false;const html=startedButton({id:'heat-1995',title:'Жара'},'icon-action');startedReady=ready;startedLoading=loading;return html;})()`);
assert.match(eye,/aria-label="Отметки просмотра недоступны: Жара" title="Отметки просмотра недоступны" aria-disabled="true"/);
run(`var timers=[],realSet=globalThis.setTimeout;globalThis.setTimeout=(fn,ms)=>{timers.push([fn,ms]);return 1;};filmActionHint('.started-button','Не удалось сохранить отметку.')`);
assert.equal(query('#film-action-hint').textContent,'Не удалось сохранить отметку.');
assert.equal(run('timers[0][1]'),5000);
run('timers[0][0]();globalThis.setTimeout=realSet');
assert.equal(query('#film-action-hint').textContent,'');
// A press on a dimmed icon says why in the same hint.
await run(`(async()=>{const ready=startedReady,loading=startedLoading,screen=filmScreen;globalThis.saved={ready,loading,screen};startedReady=false;startedLoading=true;filmScreen='heat-1995';await toggleStarted('heat-1995');})()`);
assert.equal(query('#film-action-hint').textContent,'Отметки просмотра загружаются');
run(`startedReady=saved.ready;startedLoading=saved.loading;filmScreen=saved.screen;filmActionHint('','')`);
assert.match(fs.readFileSync('public/styles.css','utf8'),/\.film-title-row\{flex-wrap:wrap\}/,'on a narrow screen the actions drop below a long title');
// The owner's rating and the forecast are two large numbers side by side; chance and confidence are a third block.
const pair=run(`filmScore({id:'pair',read:{personal:{state:'present',complete:true},predictions:{state:'present'}},catalogRoute:true,actualRating:4.5,watched:true,prediction:{predictedRating:4,probability4Plus:.7,confidence:'high',matchSignals:[],mainRisk:null}})`);
assert.match(pair,/<div class="film-mine">.*<strong>4\.5<\/strong>.*<\/div><div class="film-forecast"><p class="film-forecast-head">прогноз<\/p><strong>4\.0<\/strong>.*<\/div><div class="film-evidence"><div class="film-meters">/);
// Film columns of the comparison share one width and the dialog follows their number.
const styles=fs.readFileSync('public/styles.css','utf8');
assert.match(styles,/\.film-compare-matrix\{table-layout:fixed;/);
assert.match(styles,/\.film-people-tiles \.credit-filter\{position:relative;z-index:1;align-self:end;justify-self:end;/,'the filter sits in the bottom right corner of the portrait');
// An older Letterboxd or `tmdb_tv:` address reaches the page as `film:<segment>`; when that Film does not exist, the older id's own verdict is shown.
for(const [older,verdict,state] of [['conflictLid','conflict','conflict'],['retiredLid','retired','retired'],['tmdb_tv:77','unverified','conflict'],['goneLid','absent','absent']]){
 const asked=[];
 live.fetch=async url=>{const segment=decodeURIComponent(String(url).split('/film-id/')[1].split('?')[0]);asked.push(segment);return {ok:false,status:segment===older&&verdict!=='absent'?409:404,json:async()=>({contract:'film-detail/1',verdict:segment===older?verdict:'absent'}),headers:{get(){return null;}}};};
 await run(`ensureTypedFilm(${JSON.stringify('film:'+older)})`);
 assert.deepEqual(asked,['film:'+older,older]);
 assert.equal(run(`typedFilmReads.get(${JSON.stringify('film:'+older)}).state`),state);
}

console.log('Film page: metadata, scores, full showings, partial data and no render fetch passed');
