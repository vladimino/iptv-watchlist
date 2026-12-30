import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
import {sectionsOf} from './support/film-page-sections-fixture.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

// Film page timeline: the UI reads GET /api/enrichment/history on demand and renders predictions, rating observations and
// Diary viewings in the API's order. The backend here is the real Worker route over an in-memory R2, so the UI is checked
// against the actual contract; 409, errors and races use scripted responses.
const records=new Map(),etags=new Map();let revision=0;
const bucket={
 async get(key){if(!records.has(key))return null;const text=records.get(key);return {etag:etags.get(key),text:async()=>text,json:async()=>JSON.parse(text)};},
 async put(key){throw new Error('history must not write '+key);},async delete(key){throw new Error('history must not delete '+key);},
 async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key})),truncated:false};}
};
const set=(key,value)=>{records.set(key,typeof value==='string'?value:JSON.stringify(value));etags.set(key,'e'+(++revision));};
const server=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,
 ASSETS:{'/':{body:'<!doctype html>',type:'text/html'}},INITIAL_PERSONAL_RATINGS:{},fetch:async input=>{throw new Error('history must not fetch '+input);}});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),server);
for(const file of ['src/domain/prediction-versions.js','src/domain/film-history.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/letterboxd-facts.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js','src/mcp.js','src/filter-presets.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),server);
const env={BUCKET:bucket,EPG_XML_URL:'https://epg.test/guide.xml',LETTERBOXD_USERNAME:'tester'};

const nodes=new Map();
function element(selector){return {selector,innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,open:false,dataset:{},style:{},classList:{toggle(){},add(){},remove(){},contains(){return false;}},setAttribute(){},getAttribute(){return null;},removeAttribute(){},focus(){},scrollIntoView(){},closest(){return null;},contains(){return false;},querySelector(){return null;},querySelectorAll(){return [];},addEventListener(){}};}
const query=selector=>{if(!nodes.has(selector))nodes.set(selector,element(selector));return nodes.get(selector);};
const requests=[];let scripted=null;
const ui=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,JSON,Promise,
 window:{scrollY:0,scrollTo(){},location:{href:'https://iptv.example/film/dia'},history:{state:null,pushState(){},replaceState(){},back(){}}},
 document:{documentElement:{classList:{toggle(){},add(){},remove(){}}},querySelector:query,querySelectorAll(){return [];},addEventListener(){}},
 async fetch(url){requests.push(String(url));const text=String(url);if(text.includes('/api/catalog/film-id/')){const segment=decodeURIComponent((text.split('/film-id/')[1]||'').split('?')[0]).replace(/^film:/,'');return {ok:true,status:200,json:async()=>({contract:'film-detail/1',verdict:'found',filmId:'film:'+segment,requested:{scheme:'letterboxd_lid',value:segment},display:{state:'resolved',title:{value:''}},claims:[{scheme:'letterboxd',value:segment}],sections:sectionsOf({shows:[]},vm.runInContext('enrichment',ui).films?.[segment]||{})})};}if(scripted)return scripted(text);return server.worker.fetch(new Request('https://iptv.example'+url),env,{waitUntil(){throw new Error('no background work');}});}});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),ui);
const run=code=>vm.runInContext(code,ui);
const html=()=>query('#film-screen-history').innerHTML;
const text=()=>html().replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');
const order=(...parts)=>{const page=text();let at=-1;for(const part of parts){const next=page.indexOf(part,at+1);assert.ok(next>at,'"'+part+'" after the previous part in: '+page);at=next;}};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const open=async id=>{run(`filmScreen=${JSON.stringify(id)};renderFilmShell()`);await tick();await tick();await run('loadFilmHistory(String(currentFilm().id))');};

// Film `dia` (lid) with TMDB 501: two predictions, a rating first seen from the Diary and changed by the owner, Diary entries.
const d=(day,h=10)=>'2026-09-'+String(day).padStart(2,'0')+'T'+String(h).padStart(2,'0')+':00:00.000Z';
set('enrichment/profile/current.json',{version:2,profileHash:'p2'});
set('enrichment/films/dia/predictions.json',{current:{filmId:'dia',predictedRating:4,probability4Plus:.7,confidence:'high',matchSignals:['now'],mainRisk:'длинный',generatedAt:d(20),tasteProfileVersion:2,tasteProfileHash:'p2',runId:'r2',trigger:'scheduled',fingerprintPromptVersion:1},
 history:[{filmId:'dia',predictedRating:3,matchSignals:['then','<b>x</b>'],mainRisk:'старый риск',generatedAt:d(1),replacedAt:d(20),tasteProfileVersion:1,tasteProfileHash:'p1'}]});
set('letterboxd/facts/links.json',{'letterboxd:dia':'tmdb-501','tmdb:501':'tmdb-501','letterboxd:dia-old':'tmdb-501'});
set('letterboxd/facts/films/tmdb-501.json',{schemaVersion:1,factKey:'tmdb-501',links:{letterboxd:'dia',tmdb:'501'},rating:{value:4.5,observedAt:d(22),source:'owner',observationId:'o2'},
 ratingHistory:[{kind:'first_observed',recordedAt:d(6),value:4,observedAt:'2026-09-05T00:00:00.000Z',source:'letterboxd_diary',sourceRef:'diary:viewing:111',observationId:'o1',previous:null},
  {kind:'changed',recordedAt:d(22),value:4.5,observedAt:d(22),source:'owner',observationId:'o2',previous:{value:4,observedAt:'2026-09-05T00:00:00.000Z',source:'letterboxd_diary',observationId:'o1'}}]});
const entry=(key,fields)=>({key,source:'letterboxd_diary',identity:{type:'letterboxd_lid',value:'dia'},aliases:[{type:'letterboxd_slug',value:'dia-film',firstObservedAt:d(28)}],firstObservedAt:d(28),observedAt:d(29),page:1,changes:[],...fields});
set('letterboxd/diary/history.json',{schemaVersion:1,entries:{
 'viewing:111':entry('viewing:111',{keyBasis:'viewing_id',viewingId:'111',watchedDate:'2026-09-05',viewings:1,viewingsCertain:true,ratingAtEntry:4,ratingsAtEntry:[4],rewatch:false,changes:[{field:'ratingAtEntry',from:3.5,to:4,observedAt:d(29)}]}),
 'day:lid:dia|2026-09-20':entry('day:lid:dia|2026-09-20',{keyBasis:'identity_date',viewingId:null,watchedDate:'2026-09-20',viewings:2,viewingsCertain:true,ratingAtEntry:null,ratingsAtEntry:[3.5,5],rewatch:true,rewatchRows:1,rewatchUnknownRows:0}),
 'day:lid:dia|2026-09-25':entry('day:lid:dia|2026-09-25',{keyBasis:'identity_date',viewingId:null,watchedDate:'2026-09-25',viewings:1,viewingsCertain:false,ratingAtEntry:2,ratingsAtEntry:[2],rewatch:'unknown',rewatchRows:0,rewatchUnknownRows:1}),
 'day:lid:other|2026-09-07':{...entry('day:lid:other|2026-09-07',{keyBasis:'identity_date',watchedDate:'2026-09-07',viewings:1,viewingsCertain:true,ratingAtEntry:1,ratingsAtEntry:[1],rewatch:false,rewatchRows:0,rewatchUnknownRows:0}),identity:{type:'letterboxd_lid',value:'other'}}}});
set('letterboxd/diary/state.json',{schemaVersion:1,lastOutcome:'partial',coverage:{newestWatchedDate:'2026-09-25',oldestWatchedDate:'2026-01-01',reachedEnd:false},resumePage:4});

const films=[{id:'dia',title:'Диа',genres:[],directors:[],actors:[],shows:[]},{id:'tmdb_501',title:'Диа (TMDB)',genres:[],directors:[],actors:[],shows:[]},{id:'dia-old',title:'Старый lid',genres:[],directors:[],actors:[],shows:[]},
 {id:'tmdb_777',title:'Без Diary',genres:[],directors:[],actors:[],shows:[]},{id:'bad.id',title:'Странный id',genres:[],directors:[],actors:[],shows:[]},{id:'long',title:'Длинная',genres:[],directors:[],actors:[],shows:[]}];
ui.filmsSeed=films;
run(`films=filmsSeed;enrichment={films:{dia:{actualRating:4.5,prediction:{predictedRating:4,matchSignals:['now']}}}};report={window:{from:0,to:1},people:{directors:[],actors:[]}};urlReady=true`);

// The page renders without the history: a button, no request.
run(`filmScreen='dia';renderFilmShell()`);
assert.deepEqual(requests,['/api/catalog/film-id/dia?sections=watchlist,availability,personal,predictions,rarity'],'rendering the film page reads the typed verdict and not the history');
await tick();await tick();
assert.match(html(),/data-history-action="open"/);assert.match(query('#film-screen-score').innerHTML,/4\.5/);

// Predictions, Diary viewings and rating observations in one chronology, newest first.
await run(`filmHistoryAction('open')`);
assert.deepEqual(requests,['/api/catalog/film-id/dia?sections=watchlist,availability,personal,predictions,rarity','/api/enrichment/history?filmId=dia&limit=100']);
order('25 сент. 2026','Просмотр','возможно, больше','Оценка 4.5 было 4.0','20 сент. 2026','2 просмотра за день','Прогноз 4.0','5 сент. 2026','Просмотр','моя оценка 4.0 впервые замечена','Прогноз 3.0');
{
 const page=html(),plain=text();
 assert.match(plain,/Совпадает со вкусом: then/,'the old prediction keeps its own rationale');assert.match(page,/&lt;b&gt;x&lt;\/b&gt;/);assert.doesNotMatch(page,/<b>x<\/b>/,'stored text is escaped');
 assert.match(plain,/Основной риск: старый риск/);assert.equal((page.match(/<details class="history-why"><summary>Почему так/g)||[]).length,2,'the rationale is folded per prediction');
 // Of the lineage only the taste model version is shown; no disclaimers and no technical fields.
 assert.match(plain,/модель v\d/);
 assert.doesNotMatch(plain,/История неполная|Diary прочитан не полностью|Ограничения данных|отпечаток v|промпт v|Не сохранено|runId|по расписанию|вручную ·  ?модель|без неизменяемой версии|версия (подтверждена|не )|заменён|lid |slug /);
 assert.doesNotMatch(page,/history-notes|history-summary/);
 for(const name of ['Прогноз','Оценка','Просмотр из Diary'])assert.match(page,new RegExp('<span class="history-icon" role="img" aria-label="'+name+'"'),'each type has its own named icon');
 assert.equal((page.match(/history-current">сейчас/g)||[]).length,2,'the current prediction and the event that applied the current rating are marked');
 assert.match(page,/<time datetime="2026-09-05">5 сент\. <small>2026<\/small><\/time>/,'a Diary day is shown as that calendar day');
 assert.doesNotMatch(plain,/Оценка 4\.0/,'the rating this very Diary entry produced shares its line');
 assert.doesNotMatch(plain,/5 сент\. 2026( г\.)?,? 0[12]:00/,'no invented time of day');
 assert.match(plain,/оценки в записях: 3\.5, 5\.0 Diary Letterboxd · пересмотров 1/,'several viewings of one day stay one event with their ratings');
 assert.match(plain,/оценка в записи 2\.0 Diary Letterboxd · пересмотр: неизвестно/);assert.match(plain,/Изменения записи: оценка: 3\.5 → 4\.0/);
 assert.match(plain,/сейчас ★ Оценка 4\.5 было 4\.0 вручную/,'the current rating is the observation, never a rating at a Diary entry');
 assert.doesNotMatch(plain,/1\.0/,'a viewing of another lid with the same slug is never shown');
 assert.match(page,/data-history-action="close"/);
}
// Idempotent: reading again renders the same events once.
{const first=html();await run(`filmHistoryAction('open')`);assert.equal(html(),first);}
// Close keeps the page and offers the history again.
run(`filmHistoryAction('close')`);assert.match(html(),/data-history-action="open">История прогноза и просмотров</);

// Through the TMDB id: the same Diary, no predictions stored under that id.
await open('tmdb_501');
assert.doesNotMatch(text(),/Прогноз \d/);assert.match(text(),/2 просмотра за день/);

// Lids that disagree: no Diary, said so; the rating history stays.
await open('dia-old');
assert.match(text(),/Просмотры из Diary не показаны: идентификаторы расходятся/);assert.doesNotMatch(text(),/просмотра за день/);assert.match(text(),/Оценка 4\.5 было 4\.0/);assert.match(text(),/Оценка 4\.0 впервые замечена/,'without its Diary entry the observation keeps its own line');

// A film without anything stored and without a Diary link: an empty, honest answer.
await open('tmdb_777');
assert.match(text(),/Событий в истории нет/);assert.match(text(),/Diary не привязан к фильму/);assert.doesNotMatch(text(),/Прогноз \d|Оценка \d/);

// Production today: no Diary history stored.
{
 const saved=records.get('letterboxd/diary/history.json');records.delete('letterboxd/diary/history.json');
 await open('dia');
 assert.match(text(),/История Diary не сохранена/);assert.doesNotMatch(text(),/просмотра за день/);
 set('letterboxd/diary/history.json','{broken');
 await open('dia');
 assert.match(text(),/Не удалось загрузить просмотры\./);assert.match(html(),/Повторить/);
 set('letterboxd/diary/history.json',saved);
}

// A long history: the latest events stay visible, the earlier ones fold away without being dropped.
{
 const history=Array.from({length:11},(_,i)=>({filmId:'long',predictedRating:2+i/10,generatedAt:d(i+1),replacedAt:d(i+2)}));
 set('enrichment/films/long/predictions.json',{current:{filmId:'long',predictedRating:4,generatedAt:d(15)},history});
 await open('long');
 assert.match(html(),/<details class="history-earlier"><summary>Ранние события · 4<\/summary>/);
 assert.ok(html().indexOf('Ранние события')>html().indexOf('<ol class="history-list">'),'the older events are folded under the newest');order('15 сент.','11 сент.','Ранние события','1 сент.');
 assert.equal((html().match(/<li class="history-event/g)||[]).length,12,'every event is rendered');
 }

// Paging: a change between pages restarts from the first page and never mixes versions or duplicates events.
{
 const event=(id,at,rating)=>({type:'prediction',at,position:'history',predictedRating:rating,identity:id,version:{status:'none'},missingFields:[]});
 const body=(events,next,extra={})=>({schemaVersion:1,filmId:'dia',snapshot:{sources:{diary:{status:'missing',link:{status:'linked'}}}},current:{prediction:null,rating:null,diary:null},partial:false,notes:[],events,page:{nextCursor:next},...extra});
 let calls=0;const respond=(status,data)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
 scripted=url=>{calls++;
  if(calls===1)return respond(200,body([event('a',d(1),1),event('b',d(2),2)],'2.x'));
  if(calls===2)return respond(409,{error:'history_changed'});
  if(calls===3)return respond(200,body([event('a',d(1),1),event('b',d(2),2)],'2.y'));
  return respond(200,body([event('b',d(2),2),event('c',d(3),3)],null,{partial:true}));};
 requests.length=0;await open('dia');
 assert.deepEqual(requests,['/api/enrichment/history?filmId=dia&limit=100','/api/enrichment/history?filmId=dia&limit=100&cursor=2.x','/api/enrichment/history?filmId=dia&limit=100','/api/enrichment/history?filmId=dia&limit=100&cursor=2.y']);
 order('Прогноз 3.0','Прогноз 2.0','Прогноз 1.0');assert.equal((text().match(/Прогноз 2\.0/g)||[]).length,1,'an event repeated across pages is shown once');
 assert.doesNotMatch(text(),/История неполная|Не удалось/,'a partial page without a failed source says nothing more');
 // A history that keeps changing gives up with an explicit message.
 scripted=url=>url.includes('cursor=')?respond(409,{error:'history_changed'}):respond(200,body([event('a',d(1),1)],'1.z'));
 await open('dia');assert.match(text(),/Не удалось загрузить историю/);assert.match(html(),/Повторить/);
 // A 409 that is not history_changed, and a 503 identity fence, do not restart the session.
 scripted=()=>respond(409,{error:'conflict'});await open('dia');assert.match(text(),/Не удалось загрузить историю/);
 let held=0;scripted=()=>{held++;return respond(503,{error:'identity_unavailable',reason:'film_person_held'});};await open('dia');assert.equal(held,1);assert.match(text(),/Не удалось загрузить историю/);
 // An old cursor is a 400: drop it and start one new session, then show the page.
 let stale=0;scripted=url=>{stale++;if(url.includes('cursor='))return respond(400,{error:'invalid_request',detail:'Invalid cursor'});return respond(200,body([event('a',d(1),1)],stale>1?null:'old'));};
 await open('dia');assert.equal(stale,3);order('Прогноз 1.0');
 scripted=()=>respond(200,{contract:'film-history-aggregate-v1',identity:{verdict:'found'},history:{status:'partial',reason:'source_unreadable',current:{prediction:null,rating:null,diary:null},partial:true,notes:[],events:[event('n',d(4),3.5)],page:{nextCursor:null},sources:{diaryHistory:['missing']}}});
 await open('dia');order('Прогноз 3.5');assert.match(text(),/Часть истории не загрузилась/);
 const agree={status:'present',values:[{storageId:'letterboxd:dia',value:{predictedRating:4},provenance:{generatedAt:d(20)}}]};
 const conflict={status:'conflict',values:[{storageId:'letterboxd:dia',value:{predictedRating:4}},{storageId:'tmdb:501',value:{predictedRating:2}}]};
 const rating={status:'present',values:[{value:4.5,provenance:{source:'owner',observedAt:d(22),observationId:'o2'}}]};
 const envelope=(prediction,events)=>respond(200,{contract:'film-history-aggregate-v1',identity:{verdict:'found'},history:{status:'partial',reason:'version_unverified',current:{prediction,rating},partial:true,notes:[],events,page:{nextCursor:null},sources:{diaryHistory:['recorded']}}});
 scripted=()=>envelope(agree,[{type:'prediction',at:d(20),position:'current',predictedRating:4,identity:'letterboxd:dia|prediction|current|0',storageId:'letterboxd:dia',version:{status:'missing'},missingFields:[]},{type:'rating',kind:'changed',value:4.5,previous:{value:4},observationId:'o2',identity:'fact|rating|o2',source:'owner',at:d(22)},{type:'diary_viewing',at:'2026-09-05',atPrecision:'day',watchedDate:'2026-09-05',viewings:1,viewingsCertain:true,rewatch:false,identity:'diary|1',ratingAtEntry:4}]);
 await open('dia');assert.match(text(),/Прогноз 4\.0/);assert.doesNotMatch(text(),/letterboxd:dia/,'a storage id never reaches the page');assert.match(text(),/Оценка 4\.5 было 4\.0/);assert.match(html(),/history-current">сейчас/);
 const partialPrediction={status:'partial',values:[{storageId:'<lid>',value:{predictedRating:4,probability4Plus:.5,confidence:'high'}}]};
 scripted=()=>envelope(partialPrediction,[{type:'prediction',position:'current',predictedRating:4,identity:'p',storageId:'<lid>',at:d(20),version:{status:'none'},missingFields:[]}]);
 await open('dia');assert.match(text(),/не полностью подтверждён/);assert.equal((html().match(/history-current">сейчас/g)||[]).length,0,'partial evidence is not marked current');assert.doesNotMatch(html(),/<lid>|&lt;lid&gt;/);
 scripted=()=>respond(200,{contract:'film-history-aggregate/v1',history:{status:'partial',reason:'source_unreadable',current:{prediction:{status:'absent',values:[]},rating:{status:'unknown',values:[]}},events:[],page:{nextCursor:null},notes:[]}});
 await open('dia');assert.match(text(),/Не удалось загрузить историю|Часть истории не загрузилась/);assert.doesNotMatch(text(),/Событий в истории нет/);
 const split={status:'conflict',values:[{storageId:'letterboxd:dia',value:{predictedRating:4,probability4Plus:.5,confidence:'high'}},{storageId:'tmdb:501',value:{predictedRating:4,probability4Plus:.2,confidence:'low'}}]};
 scripted=()=>envelope(split,[{type:'prediction',position:'current',predictedRating:4,identity:'a',storageId:'letterboxd:dia',at:d(20),version:{status:'none'},missingFields:[]},{type:'prediction',position:'current',predictedRating:4,identity:'b',storageId:'tmdb:501',at:d(21),version:{status:'none'},missingFields:[]}]);
 await open('dia');assert.equal((html().match(/history-current">два действующих/g)||[]).length,2,'both current predictions are marked');assert.equal((html().match(/history-current">сейчас/g)||[]).length,0,'a conflict marks no winner');assert.doesNotMatch(text(),/расходятся/,'each value has its own event');
 scripted=()=>envelope(split,[]);await open('dia');assert.match(text(),/Действующие прогнозы расходятся: 4\.0 шанс 50% уверенность высокая · 4\.0 шанс 20% уверенность низкая/,'values without an event are listed');
 scripted=()=>respond(200,{contract:'film-history-aggregate-v1',identity:{verdict:'found'},history:{status:'unavailable',reason:'history_source_over_cap',token:null,tokenStatus:'unavailable'}});
 await open('dia');assert.match(text(),/Не удалось загрузить историю/);assert.doesNotMatch(text(),/Событий в истории нет/);
 let kept=0;scripted=url=>{kept++;return url.includes('cursor=')?respond(200,{contract:'film-history-aggregate-v1',history:{status:'unavailable',reason:'budget_exceeded'}}):respond(200,{contract:'film-history-aggregate-v1',history:{status:'partial',current:{prediction:{status:'absent',values:[]},rating:{status:'unknown',values:[]}},events:[{type:'prediction',position:'history',predictedRating:1,identity:'only',at:d(1),version:{status:'none'},missingFields:[]}],page:{nextCursor:'h1.next'},notes:[]}})};
 await open('dia');assert.equal(kept,2);assert.match(text(),/Не удалось загрузить историю/);assert.doesNotMatch(text(),/Прогноз 1\.0/,'an earlier page is not kept when a later page is refused');
 // Errors stay inside the section; the rest of the film page is untouched.
 scripted=()=>respond(404,{error:'not found'});await open('dia');assert.match(text(),/История для этого фильма недоступна/);assert.match(query('#film-screen-title').textContent,/Диа/);
 scripted=()=>{throw new TypeError('offline');};await open('dia');assert.match(text(),/Не удалось загрузить историю/);
 scripted=()=>respond(200,{nope:true});await open('dia');assert.match(text(),/Не удалось загрузить историю/);
 // A slow answer for one film never lands on another film's page.
 let release;scripted=()=>new Promise(resolve=>{release=()=>resolve(respond(200,body([event('z',d(9),9)],null)));});
 run(`filmScreen='dia';renderFilmShell()`);const pending=run('loadFilmHistory("dia")');
 run(`filmScreen='tmdb_777';renderFilmShell()`);scripted=()=>respond(200,body([],null));await run('loadFilmHistory("tmdb_777")');
 release();await pending;assert.doesNotMatch(text(),/Прогноз 9\.0/);assert.match(text(),/Событий в истории нет/);
 scripted=null;
}

// The legacy rating log: what one check saw before and after. Every combination keeps its event, date and provenance; an
// arrow only for two different values; a missing value never reads as removed or unwatched and never becomes a current rating.
{
 const t=minute=>'2026-10-12T14:'+String(minute).padStart(2,'0')+':00.000Z';
 set('enrichment/diagnostics/rating-observations.json',[
  {filmId:'leg',before:null,after:null,observedAt:t(59),source:'letterboxd_public_films',generationId:'g1'},
  {filmId:'leg',before:null,after:4,observedAt:t(1),source:'letterboxd_public_films'},
  {filmId:'leg',before:4,after:4,observedAt:t(2),source:'letterboxd_public_films'},
  {filmId:'leg',before:4,after:4.5,observedAt:t(3),source:'letterboxd_member_film',sourceUrl:'https://letterboxd.com/tester/film/leg/'},
  {filmId:'leg',before:4.5,after:null,observedAt:t(4),source:'letterboxd_public_films'},
  {filmId:'other',before:null,after:1,observedAt:t(5),source:'letterboxd_public_films'}]);
 run(`films.push({id:'leg',title:'Легаси',genres:[],directors:[],actors:[],shows:[]})`);
 requests.length=0;await open('leg');
 assert.deepEqual(requests,['/api/catalog/film-id/leg?sections=watchlist,availability,personal,predictions,rarity','/api/enrichment/history?filmId=leg&limit=100']);
 order('При проверке оценка не зафиксирована','При проверке оценка не обнаружена (ранее 4.5)','Оценка 4.0 → 4.5','Повторно зафиксирована оценка 4.0','Зафиксирована оценка 4.0 (ранее данных не было)');
 const plain=text(),page=html();
 assert.equal((page.match(/<li class="history-event history-legacy_rating/g)||[]).length,5,'every legacy entry of the film stays an event, never another film');
 assert.equal((plain.match(/старый журнал наблюдений · список фильмов Letterboxd/g)||[]).length,4);assert.match(plain,/старый журнал наблюдений · страница фильма Letterboxd/);
 assert.match(page,/<time datetime="2026-10-12T14:59:00\.000Z" title="12 окт\. 2026[^"]*16:59">/,'the null/null check keeps its time');
 assert.doesNotMatch(plain,/без оценки → без оценки|без оценки →|→ без оценки/,'no arrow between missing values');
 assert.equal((plain.match(/→/g)||[]).length,1,'an arrow only for a real change');
 const legacyText=(page.match(/<li class="history-event history-legacy_rating[\s\S]*?<\/li>/g)||[]).join(' ');
 assert.doesNotMatch(legacyText,/удален|не смотрел/i,'a missing rating is never called removed or unwatched');assert.doesNotMatch(page,/tester/,'no account URL');
 
 assert.doesNotMatch(page,/history-current">сейчас/,'a legacy entry never becomes the current rating');
}
// The legacy log of the earlier films is still read; `dia` keeps its real current rating and Diary next to legacy entries.
{
 set('enrichment/diagnostics/rating-observations.json',[{filmId:'dia',before:null,after:null,observedAt:d(10),source:'letterboxd_public_films'}]);
 await open('dia');
 order('Прогноз 4.0','При проверке оценка не зафиксирована','моя оценка 4.0 впервые замечена');
 assert.match(text(),/сейчас ★ Оценка 4\.5 было 4\.0/);
}

// AIR-651: the Personal part (ratings, legacy log, Diary) and the Predictions part are read independently. A withdrawn part is named in plain Russian, the other one stays, the summary of the withdrawn part is
// unknown (never "not stored", "no observations" or "no entries"), and no reason or note code reaches the page.
{
 const respond=(status,data)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
 const rawCode=/[a-z]+_[a-z_]+/,negative=/не сохранён|наблюдений нет|записей нет|Событий в истории нет|не сохранена/,formal=/(^|[^а-яё])(вы|вас|вам|ваш[а-яё]*)([^а-яё]|$)/i;
 const forecast={type:'prediction',at:d(20),position:'current',predictedRating:4,identity:'p1',storageId:'dia',version:{status:'linked'},missingFields:[]};
 const rated={type:'rating',kind:'changed',value:4.5,previous:{value:4},observationId:'o2',identity:'r1',source:'owner',at:d(22)};
 const viewing={type:'diary_viewing',at:'2026-09-05',atPrecision:'day',watchedDate:'2026-09-05',viewings:1,viewingsCertain:true,rewatch:false,ratingAtEntry:4,identity:'v1',lid:'dia',slugs:[]};
 const prediction={status:'present',values:[{storageId:'dia',value:{predictedRating:4,probability4Plus:.7,confidence:'high'}}]},rating={status:'present',values:[{value:4.5,provenance:{source:'owner',observedAt:d(22),observationId:'o2'}}]};
 const none=reason=>({status:'unknown',reason,values:[]});
 const answer=history=>()=>respond(200,{contract:'film-history-aggregate/v1',identity:{verdict:'found'},history:{status:'partial',partial:true,notes:[],page:{nextCursor:null},sources:{diaryHistory:['recorded']},...history}});
 const show=async history=>{scripted=answer(history);await open('dia');const plain=text();assert.doesNotMatch(plain,rawCode);assert.doesNotMatch(plain,formal);return plain;};

 const complete=await show({status:'present',partial:false,current:{prediction,rating},events:[viewing,forecast,rated]});
 assert.doesNotMatch(complete,/История неполная|не прочитан|Не удалось|неизвестно/);assert.doesNotMatch(complete,/high|medium/,'the confidence is never shown as a code');
 // The film_id route names a Personal part that was read: nothing is withdrawn.
 assert.doesNotMatch(await show({status:'present',partial:false,personal:{status:'read'},current:{prediction,rating},events:[forecast,rated]}),/Не удалось/);

 for(const reason of ['ratings_held','stage_not_open','marker_generation_mismatch','personal_unavailable','ratings_unavailable','ratings_document_malformed','history_source_unavailable','history_source_over_cap','generation_moved','a_reason_of_tomorrow']){
  const plain=await show({reason,personal:{status:'unavailable',reason},current:{prediction:{...prediction,status:'partial'},rating:none(reason)},events:[forecast],sources:{diaryHistory:[]},notes:['coverage_incomplete']});
  assert.match(plain,/Не удалось загрузить оценки и просмотры\./,reason);assert.match(html(),/Повторить/);
  assert.match(plain,/Прогноз 4\.0/);
  assert.doesNotMatch(plain,negative,reason+': a withdrawn part is not a negative fact');
 }
 for(const reason of ['prediction_unavailable','history_source_unavailable','history_source_over_cap','a_reason_of_tomorrow']){
  const plain=await show({reason,predictions:{status:'unavailable',reason},current:{prediction:none(reason),rating},events:[viewing,rated]});
  assert.match(plain,/Не удалось загрузить прогнозы\./,reason);assert.match(html(),/Повторить/);
  assert.match(plain,/Оценка 4\.5/);assert.match(plain,/▶ Просмотр/);
  assert.doesNotMatch(plain,negative,reason);
 }
 // A Film without a storage alias: its ratings are read, its predictions cannot be; that is not a momentary failure and the Diary was not read.
 {
  const plain=await show({reason:'no_authorized_alias',predictions:{status:'unknown',reason:'no_authorized_alias'},current:{prediction:none('no_authorized_alias'),rating},events:[rated],sources:{diaryHistory:[]}});
  assert.doesNotMatch(plain,/Не удалось/,'nothing to retry');assert.match(plain,/Прогнозы неизвестны/);assert.doesNotMatch(plain,negative);
 }
 // The other part holds nothing: it is not called shown.
 {
  const plain=await show({reason:'ratings_held',personal:{status:'unavailable',reason:'ratings_held'},current:{prediction:{status:'absent',values:[]},rating:none('ratings_held')},events:[],sources:{diaryHistory:[]}});
  assert.match(plain,/Не удалось загрузить оценки и просмотры\./);assert.doesNotMatch(plain,/прогнозы показаны|Событий в истории нет/);
 }
 // Both parts withdrawn, or any typed refusal: one short message with a retry; no reason code reaches the page.
 for(const reason of ['prediction_unavailable','ratings_held','generation_moved','a_reason_of_tomorrow',undefined]){
  scripted=()=>respond(200,{contract:'film-history-aggregate/v1',identity:{verdict:'found'},history:{status:'unavailable',reason,token:null,tokenStatus:'unavailable'}});await open('dia');
  assert.match(text(),/Не удалось загрузить историю\./);assert.doesNotMatch(text(),rawCode);assert.doesNotMatch(text(),formal);assert.match(html(),/data-history-action="open">Повторить/);
 }
 // Notes and unproved versions are not shown, and no code of theirs leaks.
 {
  const plain=await show({reason:'version_unverified',current:{prediction,rating},events:[{...forecast,version:{status:'unreadable',reason:'history_source_unavailable'}},{...forecast,identity:'p2',position:'history',version:{status:'unchecked'}}],notes:['diary_lid_not_authorized:other','note_of_tomorrow','constructor']});
  assert.doesNotMatch(plain,/другому идентификатору|Часть данных истории|версия не|Не удалось/);
 }
 scripted=null;
}

const respondPartial=history=>new Response(JSON.stringify({contract:'film-history-aggregate/v1',identity:{verdict:'found'},history}),{status:200,headers:{'Content-Type':'application/json'}});
// A partial answer with a failure reason and no events never reads as «nothing»: short line and retry.
for(const reason of ['history_too_large','budget_exceeded','history_source_over_cap','over_cap','generation_moved','source_unreadable']){
 scripted=()=>respondPartial({status:'partial',reason,current:{prediction:{status:'absent',values:[]},rating:{status:'absent',values:[]}},events:[],page:{nextCursor:null},notes:[]});
 await open('dia');
 assert.match(text(),/Часть истории не загрузилась\./,reason);assert.match(html(),/data-history-action="open">Повторить/,reason);
 assert.doesNotMatch(text(),/не сохран|наблюдений нет|записей нет|Событий в истории нет/,reason);
}
// A cut list with events says so in one line; a healthy incomplete Diary adds nothing and still proves no absence.
const kept=[{type:'rating',kind:'changed',value:4.5,previous:{value:4},observationId:'o2',identity:'r1',source:'owner',at:'2026-06-22T10:00:00Z'}];
scripted=()=>respondPartial({status:'partial',reason:'coverage_incomplete',current:{},events:kept,page:{nextCursor:null},notes:[]});
await open('dia');assert.match(text(),/Показаны не все записи/);assert.doesNotMatch(text(),/наблюдений нет|не сохран/);
scripted=()=>respondPartial({status:'partial',reason:'diary_coverage_partial',current:{prediction:{status:'absent',values:[]},rating:{status:'absent',values:[]}},events:[],page:{nextCursor:null},notes:[]});
await open('dia');assert.doesNotMatch(text(),/не сохран|наблюдений нет|записей нет|Не удалось|Повторить|не все записи/);
scripted=null;

// A viewing and a rating share a line only when the observation names that very entry, with its one rating on its watched day.
{
 const viewing={type:'diary_viewing',at:'2026-09-05',atPrecision:'day',watchedDate:'2026-09-05',sourceKey:'viewing:1',viewings:1,viewingsCertain:true,rewatch:false,ratingAtEntry:4,identity:'v'};
 const rating={type:'rating',kind:'changed',value:4,previous:{value:4.5},source:'letterboxd_diary',sourceRef:'diary:viewing:1',observedAt:'2026-09-05T00:00:00.000Z',observationId:'o',identity:'r'};
 const rows=(v,r)=>{ui.rowsSeed=[v,r];return run('historyRows(rowsSeed).length');};
 assert.equal(rows(viewing,rating),1);
 for(const change of [{sourceRef:'diary:viewing:2'},{source:'owner'},{value:5},{observedAt:'2026-09-06T00:00:00.000Z'},{kind:'rolled_back'}])assert.equal(rows(viewing,{...rating,...change}),2,JSON.stringify(change));
 assert.equal(rows({...viewing,viewings:2,ratingAtEntry:null},rating),2,'several viewings of a day are not one rating');
}

// Events without a time are never shown as the newest ones.
scripted=()=>respondPartial({status:'present',current:{prediction:{status:'absent',values:[]},rating:{status:'absent',values:[]}},events:[{type:'rating',kind:'changed',value:4,previous:{value:5},source:'owner',at:'2026-09-01T00:00:00.000Z',observationId:'a',identity:'dated'},{type:'diary_viewing',at:null,atPrecision:'day',watchedDate:null,viewings:1,viewingsCertain:true,rewatch:false,ratingAtEntry:4,identity:'undated'}],page:{nextCursor:null},notes:[]});
await open('dia');assert.ok(text().indexOf('дата неизвестна')>text().indexOf('Оценка 5'),'the undated event follows the dated one');
scripted=null;

// A current rating older than the rating history is shown last and without a date, never with the time it was last seen.
const unrecorded=(events,notes=['rating_history_starts_after_current_value'])=>()=>respondPartial({status:'present',current:{prediction:{status:'absent',values:[]},rating:{status:'present',values:[{value:4.5,provenance:{observationId:'x',observedAt:'2026-12-24T18:55:00.000Z'}}]}},events,page:{nextCursor:null},notes});
const rewatch={type:'diary_viewing',at:'2026-12-24',atPrecision:'day',watchedDate:'2026-12-24',viewings:1,viewingsCertain:true,rewatch:true,ratingAtEntry:4.5,identity:'w'};
scripted=unrecorded([rewatch]);await open('dia');
assert.match(text(),/сейчас ▶ Пересмотр.*4\.5.*дата неизвестна ★ Оценка 4\.5 поставлена до начала истории оценок/,'the newest rated viewing with the current value is the current one');assert.doesNotMatch(text(),/18:55|19:55/);
scripted=unrecorded([rewatch],[]);await open('dia');assert.doesNotMatch(text(),/поставлена до начала/,'without the gap note nothing is added');
scripted=unrecorded([{...rewatch,ratingAtEntry:4}]);await open('dia');assert.match(text(),/дата неизвестна сейчас ★ Оценка 4\.5 поставлена до начала/,'a viewing with another value leaves the current mark on the undated row');
for(const later of [{...rewatch,at:'2026-12-25',watchedDate:'2026-12-25',viewings:2,ratingAtEntry:null,ratingsAtEntry:[3,4],identity:'two'},{...rewatch,ratingAtEntry:3,identity:'same-day'}]){scripted=unrecorded([rewatch,later]);await open('dia');assert.match(text(),/дата неизвестна сейчас ★ Оценка 4\.5 поставлена до начала/,later.identity);}
const legacy=after=>({type:'legacy_rating',at:'2026-08-01T00:00:00.000Z',observedAt:'2026-08-01T00:00:00.000Z',before:3,after,identity:'l'});
scripted=unrecorded([legacy(3.5)]);await open('dia');assert.match(text(),/поставлена до начала/,'a legacy entry with another value does not stand for the current rating');
for(const event of [legacy(4.5),{type:'rating',kind:'changed',value:4,previous:{value:5},source:'owner',at:'2026-09-01T00:00:00.000Z',observationId:'a',identity:'dated'}]){scripted=unrecorded([event]);await open('dia');assert.doesNotMatch(text(),/поставлена до начала/,event.type);}
scripted=null;

// An id the API would refuse: no request, a plain message.
requests.length=0;run(`filmScreen='bad.id';renderFilmShell()`);
assert.match(text(),/История недоступна для этого идентификатора/);assert.doesNotMatch(html(),/data-history-action/);assert.equal(requests.length,0);
{
 const section=run("filmHistorySection({id:'film:20o6'})");
 assert.match(section,/data-history-action="open"/,'a canonical film: id with a colon is a valid history key');
 assert.doesNotMatch(section,/История недоступна для этого идентификатора/);
}

// The click handler on the film screen routes the history buttons.
assert.match(fs.readFileSync('public/app.js','utf8'),/closest\?\.\('\[data-history-action\]'\)/);
assert.match(fs.readFileSync('public/index.html','utf8'),/<div class="film-links">\s*<div id="film-screen-history"><\/div>\s*<button [^>]*data-compare-launch/);
console.log('Film timeline: on-demand read, prediction → viewing → rating order, current markers, snapshot rationale, Diary day without time shift, Diary-dated rating, day counts and lower bounds, unknown re-watch, rating at entry kept apart, other lid never shown, TMDB id, identity disagreement, unlinked, missing and unreadable Diary, long history folding, 409 restart without duplicates, errors contained, stale answers dropped, invalid id, film: history id accepted, legacy log wording for every before/after combination passed');
