// AIR-1021: one `document.title` convention, driven through the shipped app.js / person-page.js code paths.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {sectionsOf} from './support/film-page-sections-fixture.mjs';

const read=path=>fs.readFileSync(path,'utf8');

// 1. The shared format.
const {PageTitle}=new Function(read('public/return-home.js')+'\nreturn {PageTitle};')();
assert.equal(PageTitle.of(''),'В эфире');
assert.equal(PageTitle.of('События'),'События · В эфире');
assert.equal(PageTitle.film('Интерстеллар',2014),'Интерстеллар (2014) · В эфире');
for(const unknown of [undefined,null,0,''])assert.equal(PageTitle.film('Интерстеллар',unknown),'Интерстеллар · В эфире','an unknown year is never written');
assert.equal(PageTitle.admin(),'Админка · В эфире');
assert.deepEqual(['home','films','people','events','programme','film','person'].map(PageTitle.section),
 ['В эфире','Фильмы · В эфире','Люди · В эфире','События · В эфире','Программа · В эфире','Фильм · В эфире','Человек · В эфире']);
assert.deepEqual(['/','/films','/people','/events','/guide','/unknown'].map(PageTitle.sectionAt),['home','films','people','events','programme','home']);
assert.equal(PageTitle.admin('Фильмы'),'Админка: Фильмы · В эфире');

// 2. Every HTML entrypoint states its title before any script.
const ENTRYPOINTS={
 'index.html':PageTitle.of(''),
 'notifications.html':PageTitle.of('Уведомления'),
 'admin.html':PageTitle.admin('Фильмы'),
 'admin-actions.html':PageTitle.admin('Ручные операции'),
 'admin-channels.html':PageTitle.admin('Каналы'),
 'admin-identity.html':PageTitle.admin('Идентификация'),
 'admin-identity-group.html':PageTitle.admin('Группа совпадений'),
 'admin-identity-revoke.html':PageTitle.admin('Отзыв коррекции'),
 'admin-letterboxd.html':PageTitle.admin('Архив Letterboxd'),
 'admin-limbo.html':PageTitle.admin('Лимб'),
 'admin-posters.html':PageTitle.admin('Постеры'),
 'admin-settings.html':PageTitle.admin('Настройки'),
};
assert.deepEqual(fs.readdirSync('public').filter(name=>name.endsWith('.html')).sort(),Object.keys(ENTRYPOINTS).sort(),'a new page needs a title here');
for(const [name,title] of Object.entries(ENTRYPOINTS))assert.equal(read('public/'+name).match(/<title>(.*)<\/title>/)[1],title,name);
// The section names are the ones of the admin navigation, and the health view of admin.html uses the same convention.
for(const section of ['Фильмы','Люди','Здоровье данных','Архив Letterboxd','Лимб','Идентификация','Постеры','Каналы','Настройки'])assert.ok(read('public/admin.html').includes('>'+section+'</a>'),section);
assert.ok(read('public/admin.html').includes("document.title = '"+PageTitle.admin('Здоровье данных')+"'"));

// 3. The programme page: direct load, navigation, loading, failure and late answers.
const source=scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n'
 +['return-home','filters','catalog-search','person-card','person-page'].map(name=>read('public/'+name+'.js')).join('\n')+'\n'+read('public/app.js');
const tick=async()=>{for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};

function element(){
 const children=new Map(),node={innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,open:false,dataset:{},style:{setProperty(){}},children:[],
  classList:{toggle(){},add(){},remove(){},contains:()=>false},setAttribute(){},getAttribute:()=>null,removeAttribute(){},addEventListener(){},removeEventListener(){},
  appendChild(){},append(){},prepend(){},insertBefore(){},replaceChildren(){},remove(){},focus(){},blur(){},contains:()=>false,closest:()=>null,
  getBoundingClientRect:()=>({top:0,bottom:0,height:0,width:0}),scrollIntoView(){},
  querySelector(selector){if(!children.has(selector))children.set(selector,element());return children.get(selector);},querySelectorAll:()=>[]};
 return node;
}
// Opens the shipped scripts on `path`, as a browser does on a direct link or a reload: `init()` runs, every read waits for the test.
function open(path){
 const root=element(),titles=[],pending=[],stack=[{href:new URL(path,'https://iptv.test').href,state:null}];
 let index=0,title=PageTitle.of('');
 const location={get href(){return stack[index].href;},get search(){return new URL(this.href).search;},get pathname(){return new URL(this.href).pathname;},get hash(){return '';}};
 const window={scrollY:0,scrollTo(){},location,addEventListener(){},removeEventListener(){},matchMedia:()=>({matches:false,addEventListener(){}}),
  history:{get state(){return stack[index].state;},
   pushState(state,_,url){stack.splice(index+1);stack.push({state,href:new URL(url,location.href).href});index++;},
   replaceState(state,_,url){stack[index]={state,href:new URL(url,location.href).href};},
   back(){index--;run('onHistoryNavigation()');},forward(){index++;run('onHistoryNavigation()');}}};
 const document={get title(){return title;},set title(value){title=value;titles.push(value);},hidden:false,visibilityState:'visible',activeElement:null,
  documentElement:element(),body:element(),querySelector:selector=>root.querySelector(selector),querySelectorAll:()=>[],getElementById:id=>root.querySelector('#'+id),createElement:element,addEventListener(){},removeEventListener(){}};
 const context=vm.createContext({window,document,location,URL,URLSearchParams,AbortController,AbortSignal,Date,Intl,Map,Set,JSON,console:{log(){},warn(){},error(){}},
  setTimeout:()=>0,clearTimeout(){},setInterval:()=>0,clearInterval(){},requestAnimationFrame:()=>0,
  sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}},localStorage:{getItem:()=>null,setItem(){},removeItem(){}},
  fetch:url=>new Promise(resolve=>pending.push({url:String(url),resolve}))});
 const run=code=>vm.runInContext(code,context);
 run(source);
 const match=part=>pending.findIndex(item=>item.url.includes(part));
 return {run,titles,pending,get title(){return title;},get path(){return location.pathname;},
  async go(code){run(code);await tick();},
  async answer(part,body,status=200){
   const at=match(part);assert.ok(at>=0,'no request '+part+' among '+pending.map(item=>item.url).join(' '));
   pending.splice(at,1)[0].resolve({ok:status<400,status,json:async()=>body,text:async()=>'',headers:{get:()=>null}});
   await tick();
  }};
}
const film=(id,title,year)=>({contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:'+id,requested:{scheme:'tmdb_movie',value:String(id)},claims:[{scheme:'tmdb',value:String(id)}],
 display:{state:'resolved',title:{value:title}},sections:{...sectionsOf({shows:[],catalogOnly:false}),metadata:{state:'resolved',originalTitle:'Original '+id,year}}});
const FILM='/film-id/tmdb_';
const person=(id,name)=>({contract:'person-detail/1',verdict:'found',personId:id,person:{personId:id,name:{value:name},originalName:'',roles:['director'],portrait:null,counters:{films:1}}});
const HEADER=id=>'/api/catalog/person/'+encodeURIComponent(id);
const header=async(page,id,body,status)=>{
 const at=page.pending.findIndex(item=>item.url===HEADER(id));assert.ok(at>=0,'header of '+id);
 page.pending.splice(at,1)[0].resolve({ok:true,status:status??200,json:async()=>body});await tick();
};

// Home, direct load.
{
 const page=open('/');await tick();
 assert.equal(page.title,'В эфире');
 await page.go(`selectEventType('all')`);
 assert.equal(page.title,'В эфире');
}
// The section comes from the address path alone: a query (the home catalog switch, a filter, a channel) changes nothing.
{
 const page=open('/?q=a&channel=one&catalog=all');await tick();
 assert.equal(page.title,'В эфире');
 await page.go(`openFilmsScreen()`);
 assert.deepEqual([page.path,page.title],['/films','Фильмы · В эфире']);
 await page.go(`openFilm('tmdb_1')`);
 await page.answer(FILM+'1',film(1,'Интерстеллар',2014));
 await page.go('window.history.back()');
 assert.equal(page.title,'Фильмы · В эфире');
 await page.go('window.history.back()');
 assert.equal(page.title,'В эфире');
 await page.go('window.history.forward()');
 assert.equal(page.title,'Фильмы · В эфире');
 await page.go(`showHome('/')`);
 assert.equal(page.title,'В эфире');
}
{const page=open('/?catalog=1&q=a');await tick();assert.deepEqual([page.path,page.title],['/films','Фильмы · В эфире'],'an old home catalog link');}
{const page=open('/films?q=a');await tick();assert.equal(page.title,'Фильмы · В эфире');}
// Film: loading, then the canonical title and year; home, events, person and back through the history.
{
 const page=open('/film/tmdb_1');
 assert.equal(page.title,'Фильм · В эфире');
 await page.answer(FILM+'1',film(1,'Интерстеллар',2014));
 assert.equal(page.title,'Интерстеллар (2014) · В эфире');

 // Another film: the previous name is gone at once, with no read answered; a film without a year gets none.
 await page.go(`openFilm('tmdb_2')`);
 assert.equal(page.title,'Фильм · В эфире');
 await page.answer(FILM+'2',film(2,'Без года',null));
 assert.equal(page.title,'Без года · В эфире');

 await page.go(`openPersonRoute('/person/p1')`);
 assert.equal(page.title,'Человек · В эфире');
 await header(page,'p1',person('p1','Кристофер Нолан'));
 assert.equal(page.title,'Кристофер Нолан · В эфире');
 await page.go(`openPersonRoute('/person/p2')`);
 assert.equal(page.title,'Человек · В эфире');
 await header(page,'p2',person('p2','Грета Гервиг'));
 assert.equal(page.title,'Грета Гервиг · В эфире');

 await page.go(`openEventsScreen()`);
 assert.equal(page.title,'События · В эфире');
 await page.go(`selectEventResult('all')`);
 assert.equal(page.title,'События · В эфире');
 await page.go(`showHome('/')`);
 assert.equal(page.title,'В эфире');
 await page.go(`openPersonRoute('/people')`);
 assert.equal(page.title,'Люди · В эфире');

 const back=[['/','В эфире'],['/events','События · В эфире'],['/person/p2','Грета Гервиг · В эфире'],['/person/p1','Кристофер Нолан · В эфире'],['/film/tmdb_2','Без года · В эфире'],['/film/tmdb_1','Интерстеллар (2014) · В эфире']];
 // A Person page that had not shown its films is read again, so it says «Человек» until its header answers.
 const step=async(move,path,title)=>{
  await page.go('window.history.'+move+'()');
  const id=path.match(/^\/person\/(.+)$/)?.[1];
  if(id){assert.equal(page.title,'Человек · В эфире');await header(page,id,person(id,title.split(' · ')[0]));}
  assert.deepEqual([page.path,page.title],[path,title],move+' to '+path);
 };
 for(const [path,title] of back)await step('back',path,title);
 for(const [path,title] of [...back.slice(0,-1).reverse(),['/people','Люди · В эфире']])await step('forward',path,title);
}
// A Person page restored from memory on Back shows its name at once.
{
 const page=open('/person/p1');
 await header(page,'p1',person('p1','Кристофер Нолан'));
 await page.answer('/p1/filmography',{contract:'person-filmography/1',verdict:'found',personId:'p1',films:[],next:null,programme:{state:'complete'}});
 await page.go(`openPersonRoute('/people')`);
 await page.go('window.history.back()');
 assert.equal(page.title,'Кристофер Нолан · В эфире');
}
// A late answer of the route that was left changes nothing.
{
 const page=open('/film/tmdb_1');
 await page.go(`openFilm('tmdb_2')`);
 await page.answer(FILM+'2',film(2,'Второй',2002));
 await page.answer(FILM+'1',film(1,'Первый',2001));
 assert.equal(page.title,'Второй (2002) · В эфире');
 await page.go(`openPersonRoute('/person/p1')`);
 await page.go(`openPersonRoute('/person/p2')`);
 await header(page,'p2',person('p2','Второй человек'));
 await header(page,'p1',person('p1','Первый человек'));
 assert.equal(page.title,'Второй человек · В эфире');
 await page.go(`openPersonRoute('/person/p3')`);
 await page.go(`showHome('/')`);
 await header(page,'p3',person('p3','Третий человек'));
 assert.equal(page.title,'В эфире');
 assert.ok(!page.titles.some(title=>/Первый|Третий/.test(title)),'a stale name was never written');
}
// Not found is told apart from every other failure.
for(const [body,status,title] of [
 [{contract:'film-detail/1',verdict:'absent'},404,'Фильм не найден'],
 [{contract:'film-detail/1',verdict:'retired'},200,'Запись каталога снята'],
 [{contract:'film-detail/1',verdict:'conflict'},200,'Идентичность фильма не подтверждена'],
 [{contract:'film-detail/1',verdict:'unavailable'},503,'Не удалось загрузить фильм'],
 [{},500,'Не удалось загрузить фильм'],
]){
 const page=open('/film/tmdb_1');
 // «Not found» is claimed only once the programme read has settled.
 if(body.verdict==='absent')await page.go('programmeReady=true');
 await page.answer(FILM+'1',body,status);
 assert.equal(page.title,title+' · В эфире',JSON.stringify(body));
}
// A title the page cannot agree on is not used as a name.
{
 const page=open('/film/tmdb_1');
 const body=film(1,'',2014);body.display.state='title_conflict';
 await page.answer(FILM+'1',body);
 assert.equal(page.title,'Original 1 (2014) · В эфире');
}
for(const [body,title] of [[{verdict:'absent'},'Персона не найдена'],[{verdict:'invalid'},'Персона не найдена'],[{verdict:'unavailable'},'Персона временно недоступна']]){
 const page=open('/person/p1');
 assert.equal(page.title,'Человек · В эфире');
 await header(page,'p1',{contract:'person-detail/1',...body});
 assert.equal(page.title,title+' · В эфире');
}
{const page=open('/person/%zz');assert.equal(page.title,'Персона не найдена · В эфире');}
{const page=open('/people');assert.equal(page.title,'Люди · В эфире');}
{const page=open('/events');assert.equal(page.title,'События · В эфире');}

// The titles come from what is shown: the writer itself reads nothing, and navigation asks only the reads of the screen it opens.
assert.doesNotMatch(read('public/return-home.js').match(/const PageTitle[\s\S]*?\n}\)\(\);/)[0],/fetch|XMLHttpRequest|sendBeacon|await/);
{
 const page=open('/film/tmdb_1');await page.answer(FILM+'1',film(1,'Интерстеллар',2014));
 const asked=page.pending.length;
 await page.go('renderFilmShell()');
 assert.equal(page.pending.length,asked);
}
console.log('Page titles: format, every HTML entrypoint, film/person/events lifecycle, history, late answers and failure states passed');
{const page=open('/guide?channel=one');await tick();assert.equal(page.title,'Программа · В эфире');}
