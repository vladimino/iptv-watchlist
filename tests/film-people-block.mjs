// ADR 0271 decisions 1 and 5 (AIR-1000): the People block of the Film page over `sections.credits`, the names on film cards, the separate programme
// filter, and the way from every screen to a Person and back. The public scripts run in one vm with a small DOM; every section passes the frozen shape.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {scoped} from '../scripts/bundle-scope.mjs';
import {credits as frozen,fixture} from './support/person-catalog-shapes.mjs';
import {FILM_SECTIONS_QUERY} from './support/film-page-sections-fixture.mjs';

const read=name=>fs.readFileSync('public/'+name,'utf8');
const source=scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n'+read('return-home.js')+read('countries.js')+'\n'+read('person-card.js')+'\n'+read('app.js').replace(/init\(\);\s*$/,'');
const DETAIL='/api/catalog/film-id/tmdb_7'+FILM_SECTIONS_QUERY;
const settle=async()=>{for(let i=0;i<6;i++)await new Promise(resolve=>setImmediate(resolve));};

// A browser keeps the scroll of an entry at the moment another entry replaces it, and gives it back after popstate.
function world(){
 const nodes=new Map(),log=[],stack=[{href:'https://iptv.test/',state:null,scroll:0}],answers=new Map(),fetches=[];let at=0;
 const document={activeElement:null,documentElement:{classList:{toggle(){},add(){},remove(){}}},querySelector:query,querySelectorAll:()=>[],addEventListener(){}};
 function element(selector){return {selector,id:selector.slice(1),innerHTML:'',textContent:'',hidden:false,value:'',dataset:{},style:{},classList:{toggle(){},add(){},remove(){},contains:()=>false},setAttribute(){},getAttribute:()=>null,removeAttribute(){},focus(){document.activeElement=this;},scrollIntoView(){},closest:()=>null,contains:()=>false,querySelector:()=>null,querySelectorAll:()=>[],addEventListener(){},appendChild(){}};}
 function query(selector){if(!nodes.has(selector))nodes.set(selector,element(selector));return nodes.get(selector);}
 const window={scrollY:0,scrollTo(_,y){window.scrollY=y;},location:{href:stack[0].href},history:{
  get state(){return stack[at].state;},
  pushState(state,_,url){stack[at].scroll=window.scrollY;stack.splice(at+1);stack.push({href:new URL(url,window.location.href).href,state,scroll:0});at++;window.location.href=stack[at].href;log.push('push');},
  replaceState(state,_,url){stack[at]={...stack[at],href:new URL(url,window.location.href).href,state};window.location.href=stack[at].href;},
  back(){stack[at].scroll=window.scrollY;at--;window.location.href=stack[at].href;run('onHistoryNavigation()');w.applied=window.scrollY;window.scrollY=stack[at].scroll;}}};
 const screen=kind=>({show(root,context){log.push(kind+':show:'+context.navigation+':'+context.personId);},hide(){log.push(kind+':hide');}});
 const context=vm.createContext({Date,Intl,Set,Map,WeakMap,URL,URLSearchParams,AbortController,JSON,setTimeout,clearTimeout,window,document,PersonCatalog:screen('people'),PersonPage:screen('person'),
  fetch:async url=>{fetches.push(String(url));const answer=answers.get(String(url).replace('film%3Atmdb%3A7','tmdb_7'));if(!answer)return {ok:false,status:500,json:async()=>({}),headers:{get:()=>null}};const body=await answer();return {ok:true,status:200,json:async()=>body,headers:{get:()=>null}};}});
 vm.runInContext(source,context);
 const run=code=>vm.runInContext(code,context);
 const w={run,context,window,document,log,answers,fetches,query,path:()=>new URL(window.location.href).pathname,people:()=>query('#film-screen-credits').innerHTML,
  click(selector,node){run('onMovieClick')({target:{closest:asked=>asked===selector?node:null},preventDefault(){},stopPropagation(){}});}};
 run("report={runId:'R1',films:[],people:{directors:[{id:'director/2',name:'Борис'}],actors:[{id:'actor/1',name:'Анна'}]}};urlReady=true;programmeReady=true");
 return w;
}
const portrait=(status='absent',reference=null)=>({status,reference,source:reference?'tmdb':null,license:null,attribution:null,licenseUrl:null});
const person=(role,n,name,extra={})=>({personId:`person:${role}/${n}`,role,ordinal:n,roleId:`${role}/${n}`,name:{value:name},originalName:null,portrait:portrait(),...extra});
const role=(state='ready',unnamed=0,truncated=false)=>({state,unnamed,truncated});
const section=(people,director=role(),actor=role(),authority='canonical')=>({state:'resolved',authority,people,roles:{director,actor}});
const answer=(credits,id='tmdb_7')=>({contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:7',requested:{scheme:'tmdb_movie',value:'7'},display:{state:'resolved',title:{value:'Фильм'}},claims:[{scheme:'tmdb',value:'7'}],sections:{metadata:{state:'unavailable',reason:'metadata_absent'},credits}});
const text=html=>html.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
const block=(html,key)=>{const start=html.indexOf(`data-people-role="${key}"`);assert.ok(start>=0,key+' block in '+html);const end=html.indexOf('data-people-role=',start+10);return html.slice(start,end<0?undefined:end);};
const stateOf=(html,key)=>/data-people-state="(\w+)"/.exec(block(html,key))[1];
async function page(credits,setup=()=>{},{check=true}={}){
 if(check)frozen(credits);
 const w=world();setup(w);
 w.answers.set(DETAIL,async()=>answer(credits));
 w.run("openFilm('tmdb_7')");await settle();
 return w;
}
const watchlistRow="films=[{id:'w7',tmdbId:'7',canonicalIdentity:'tmdb:7',title:'Строка',directors:[{id:'director/99',name:'Из строки'}],actors:[{id:'actor/98',name:'Старый актёр',holder:'person:actor/98'},{id:'actor/97',name:' '}],shows:[]}];";

// ---- AIR-1105: a card of a list shows ten actors, the rest unfold ---------------------------------------------------------------
{
 const w=world();
 const cast=n=>`{id:'c1',directors:[],actors:Array.from({length:${n}},(_,i)=>({id:'actor/c'+i,name:'Актёр '+(i+1)}))}`;
 const ten=w.run(`credits(${cast(10)})`);
 assert.doesNotMatch(ten,/data-card-cast/,'ten actors need no control');
 const many=w.run(`credits(${cast(13)})`);
 assert.match(many,/data-card-cast="c1"[^>]*aria-expanded="false">Показать ещё 3</);
 const [shown,rest]=many.split('<span class="credit-rest" hidden>');
 assert.ok(shown.includes('Актёр 10')&&!shown.includes('Актёр 11'),'ten are visible');
 assert.ok(rest.includes('Актёр 11')&&rest.includes('Актёр 13'),'the rest are folded, not dropped');
 const comma={textContent:',',removed:false,remove(){this.removed=true;}};
 const last={appended:[],lastChild:comma,append(x){this.appended.push(x);}};
 const hidden={hidden:true,previousElementSibling:last};
 const button={dataset:{cardCast:'c1',rest:'3'},previousElementSibling:hidden,textContent:'',setAttribute(){}};
 w.click('[data-card-cast]',button);
 assert.equal(hidden.hidden,false);assert.equal(button.textContent,'Свернуть');assert.deepEqual(last.appended,[',']);
 assert.match(w.run(`credits(${cast(13)})`),/aria-expanded="true">Свернуть</,'a redraw keeps the card open');
 w.click('[data-card-cast]',button);
 assert.equal(hidden.hidden,true);assert.equal(comma.removed,true);assert.equal(button.textContent,'Показать ещё 3');
}

// The whole card is covered by the title link's overlay: the control must stand above it, on its own line.
assert.match(read('styles.css'),/\.movie-card \[data-card-cast\]\{display:block;position:relative;z-index:1\}/);

// ---- 1. the defect of 22 December 2026 -----------------------------------------------------------------------------------------
// Before AIR-997 the detail read served credits whose resolved name had no value; the page turned each into '' and joined them.
for(const authority of ['canonical','legacy']){
 const blank=value=>({personId:'person:actor/5',role:'actor',ordinal:0,roleId:'actor/5',name:value});
 const values=[{value:null,tier:'none',source:null,held:[],rejected:[]},{value:'   '},{value:''},null,undefined,'',' '];
 const w=await page(section([{...blank({value:null}),role:'director'},...values.map(blank)],role(),role(),authority),undefined,{check:false});
 const html=w.people();
 assert.doesNotMatch(text(html),/,|undefined|null|person:|actor\//);
 assert.doesNotMatch(html,/<a |<li>|data-credit-id/,'no empty link, card or control');
 assert.match(text(block(html,'directors')),/Режиссёр пока неизвестен/);
 assert.match(text(block(html,'actors')),/Актёры пока неизвестны/);
}
{
 const w=world();
 const html=w.run(`credits({directors:[{id:'director/2',name:''}],actors:[{id:'actor/1',name:null},{id:'actor/2',name:'Анна'},{id:'actor/3',name:'  '},{id:'actor/4',original:'Boris'}]})`);
 assert.equal(text(html),'В ролях Анна , Boris','a film card joins only the named credits, the original name included');
 assert.equal(text(w.run(`credits({directors:[{id:'d',name:' '}],actors:[{id:'a'}]})`)),'');
}

// ---- 2. the states of a block ---------------------------------------------------------------------------------------------------
{
 const w=await page(fixture('film-credits-canonical')),html=w.people();
 assert.equal(stateOf(html,'directors'),'ready');assert.equal(stateOf(html,'actors'),'partial');
 assert.match(block(html,'actors'),/<span class="person-card-name"><a data-person-link href="\/person\/person%3Aactor%2F1">Анна Пример<\/a><\/span><\/span><button type="button" class="credit-filter"/,'the filter follows the name, outside its link');
 assert.match(block(html,'actors'),/<img src="https:\/\/image\.tmdb\.org\/t\/p\/w500\/abc123\.jpg" alt=""/);
 assert.match(block(html,'directors'),/data-person-portrait="none"><span class="person-portrait-empty">Нет фото/);
 assert.match(text(block(html,'actors')),/Показаны не все участники$/);
 assert.match(html,/<button type="button" class="credit-filter" data-credit-kind="actors" data-credit-id="actor\/1" aria-label="Показать фильмы программы с Анна Пример" title="Показать фильмы программы с Анна Пример"><svg [^>]*aria-hidden="true"[^>]*><path [^>]*\/><\/svg><\/button>/,'the filter uses the role id');
 assert.doesNotMatch(html,/data-people-retry/);
 assert.equal(w.fetches.filter(url=>url.split('?')[0].includes('person')).length,0,'no request per person');
}
{
 const w=await page(section([],role('empty'),role('empty'))),html=w.people();
 assert.deepEqual([stateOf(html,'directors'),stateOf(html,'actors')],['empty','empty']);
 assert.equal(text(html),'Люди Режиссёр Режиссёр пока неизвестен В ролях Актёры пока неизвестны');
}
{
 const w=await page(section(Array.from({length:200},(_,i)=>person('actor',i+1,'Актёр '+(i+1))),role('empty'),role()));
 assert.equal(w.people().match(/<li>/g).length,10,'the first ten actors are drawn');
 assert.match(w.people(),/data-cast-toggle aria-expanded="false">Показать ещё 190</);
 const before=w.fetches.length;
 w.click('[data-cast-toggle]',{});
 assert.equal(w.people().match(/<li>/g).length,200,'every actor is one press away');
 assert.match(w.people(),/data-cast-toggle aria-expanded="true">Свернуть</);
 assert.equal(w.fetches.length,before,'unfolding asks nothing');
 w.click('[data-cast-toggle]',{});
 assert.equal(w.people().match(/<li>/g).length,10);
 assert.equal(w.people().match(/class="credit-filter"/g).length,1,'a person outside the programme list has no control that would do nothing');
}
{ // names outside the canonical authority: no links and no portraits, the filter stays
 const w=await page(fixture('film-credits-legacy')),html=block(w.people(),'actors');
 assert.match(html,/<span class="credit-name">Анна Пример<\/span><button type="button" class="credit-filter"[^>]*data-credit-id="actor\/1"/);
 assert.doesNotMatch(html,/<a |person-portrait/);
}
{ // hostile and unencodable values
 const html=(await page(section([person('actor',1,'<img src=x onerror=a>'),person('actor',2,'Б',{personId:'person:\ud800'})],role('empty')))).people();
 assert.ok(html.includes('&lt;img src=x onerror=a&gt;')&&!html.includes('<img src=x'));
 assert.equal(new Set(html.match(/href="[^"]*"/g)).size,1,'an id without an address is not a link');
}

// ---- 3. the detail answer wins over every loaded row; an unread section keeps the row names as text --------------------------------
const overlays={
 programme:w=>w.run(watchlistRow),
 finds:w=>w.run("films=[];findsSource={films:[{id:'tmdb_7',tmdbId:'7',canonicalIdentity:'tmdb:7',title:'Строка',directors:[{id:'director/99',name:'Из строки'}],actors:[{id:'actor/98',name:'Старый актёр',holder:'person:actor/98'},{id:'actor/97',name:' '}],shows:[]}],programmeRunId:'R1',ready:true};findsFresh=()=>true"),
};
for(const [name,setup] of Object.entries(overlays)){
 const w=await page(fixture('film-credits-canonical'),setup);
 assert.notEqual(w.run('currentFilm().typedDetail'),true,name+' row overlays the answer');
 assert.match(w.people(),/Анна Пример/);assert.doesNotMatch(w.people(),/Из строки|Старый актёр/,name+': the credits of the row are not shown');
 assert.equal(w.run('currentFilm().actors[0].id'),'actor/98','Similar films keeps the cast of the row');
 const unread=await page(fixture('film-credits-unavailable'),setup),html=unread.people();
 assert.equal(text(html),'Люди Режиссёр Из строки Список может быть неполным В ролях Старый актёр Список может быть неполным Повторить');
 assert.doesNotMatch(html,/<a |person-portrait/,name+': the row does not confirm an identity');
}
{ // an id without a detail read
 const w=world();
 w.run("films=[{id:'tmdb_x',title:'Старый id',directors:[],actors:[{id:'actor/1',name:'Анна'}],shows:[]}];filmScreen='tmdb_x';renderFilmShell()");
 assert.match(text(w.people()),/^Люди Режиссёр Сведения о людях недоступны В ролях Анна Список может быть неполным$/);
 w.run("films[0].actors=[];renderFilmShell()");
 assert.equal(text(w.people()),'Люди Сведения о людях недоступны');
 assert.equal(w.fetches.length,0);
}

// ---- 4. unavailable, the repeat, loading, ready -----------------------------------------------------------------------------------
{
 const w=await page(fixture('film-credits-unavailable'));
 assert.equal(text(w.people()),'Люди Сведения о людях недоступны Повторить');
 let release;const gate=()=>new Promise(resolve=>{release=resolve;});
 w.answers.set(DETAIL,gate);
 w.click('[data-people-retry]',{});
 assert.match(w.people(),/data-people-state="loading"/);assert.doesNotMatch(w.people(),/Повторить|неизвест/);
 assert.equal(w.document.activeElement.id,'film-people-title','the keyboard stays at the block');
 release({contract:'film-detail/1',verdict:'unavailable'});await settle();
 assert.equal(w.query('#film-screen-title').textContent,'Фильм','a failed repeat keeps the film');
 assert.match(w.people(),/Сведения о людях недоступны.*Повторить/);
 w.click('[data-people-retry]',{});
 const seen=[],node=w.query('#film-screen-credits');let html=node.innerHTML;
 Object.defineProperty(node,'innerHTML',{get:()=>html,set(value){html=value;seen.push(/data-people-state="(\w+)"/.exec(value)?.[1]??'none');}});
 w.document.activeElement={id:'film-people-title'}; // the heading that this write replaces
 release(answer(fixture('film-credits-canonical')));await settle();
 assert.equal(w.document.activeElement,w.query('#film-people-title'),'the new heading takes the focus of the old one');
 assert.deepEqual(seen,['ready'],'the answer replaces the message with no empty step');
 w.run('renderFilmShell()');assert.equal(seen.length,1,'an unchanged block is not written again');
}

// ---- 5. a name opens the Person, the filter is its own control --------------------------------------------------------------------
{
 const w=world();
 const card=w.run(`credits({directors:[{id:'director/2',name:'Борис',holder:'person:h/1'}],actors:[{id:'actor/1',name:'Анна'},{id:'actor/404',name:'Вне списка',holder:'person:actor/404'}]})`);
 assert.match(card,/<a class="credit-link" data-person-link href="\/person\/person%3Ah%2F1">Борис<\/a><button type="button" class="credit-filter" data-credit-kind="directors" data-credit-id="director\/2"/);
 assert.match(card,/<span class="credit-name">Анна<\/span><button/,'a credit without a canonical Person is text with its filter');
 assert.match(card,/href="\/person\/person%3Aactor%2F404">Вне списка<\/a><\/span><\/p>/);
 // AIR-1317: the address the answer carries is the link, from a card credit and from a tile of the Film page.
 assert.match(w.run(`credits({directors:[{id:'director/2',name:'Борис',holder:'person:h/1',path:'/person/1-boris'}],actors:[]})`),/href="\/person\/1-boris">Борис<\/a>/);
 assert.equal(w.run(`typedCredits({sections:{credits:{state:'resolved',authority:'canonical',people:[{role:'actor',roleId:'actor/1',personId:'person:h/1',path:'/person/1-boris',name:{value:'Борис'}}],roles:{}}}}).actors.people[0].path`),'/person/1-boris');
 assert.match(w.run(`PersonCard.card({personId:'person:h/1',path:'/person/1-boris',name:'Борис'})`),/href="\/person\/1-boris"/);
 assert.match(read('styles.css'),/\.movie-card \.credit-filter\{position:relative;z-index:1\}/,'the control is above the card link');
}
{
 const w=await page(fixture('film-credits-canonical'),w=>w.run(watchlistRow+'render=()=>syncUrl()'));
 w.click('[data-credit-id]',{dataset:{creditKind:'actors',creditId:/data-credit-id="(actor[^"]*)"/.exec(w.people())[1]}});
 assert.equal(w.run('state.actors'),'actor/1');assert.equal(w.path(),'/film/tmdb:7','the filter stays on the film page');
 assert.equal(new URL('https://x'+w.run('ReturnHome.fromSearch(new URL(window.location.href).search)')).searchParams.get('actor'),'actor/1','and is in the return target');
}

// ---- 6. to a Person and back from every screen ------------------------------------------------------------------------------------
const link={getAttribute:()=>'/person/person%3Aactor%2F1'};
const starts={
 programme:['/',()=>{}],
 film:['/film/tmdb:7',w=>w.run("openFilm('tmdb_7')")],
 events:['/events',w=>w.run('openEventsScreen()')],
 people:['/people',w=>w.run("openPersonRoute('/people')")],
 person:['/person/person%3Aactor%2F9',w=>w.run("openPersonRoute('/person/person%3Aactor%2F9')")],
};
for(const [name,[path,enter]] of Object.entries(starts)){
 const w=await page(fixture('film-credits-canonical'));
 w.window.history.back();w.window.scrollY=120;
 enter(w);await settle();
 assert.equal(w.path(),path);
 w.window.scrollY=640;
 w.click('a[data-person-link]',link);
 assert.equal(w.path(),'/person/person%3Aactor%2F1');
 assert.deepEqual([w.run('filmScreen'),w.run('eventsScreen'),w.run('personScreen.personId')],[null,false,'person:actor/1'],name+': only the Person screen is open');
 assert.equal(w.log.at(-1),'person:show:push:person:actor/1');
 w.window.history.back();await settle();
 assert.equal(w.path(),path);assert.equal(w.window.scrollY,640,name+': Back returns to the place that was left');
 if(name==='film')assert.equal(w.applied,640,'the film page itself asks for the saved place, not for the top');
 assert.equal(w.run('filmScreen'),name==='film'?'film:tmdb:7':null);assert.equal(w.run('eventsScreen'),name==='events');
 assert.equal(w.run('personScreen&&personScreen.kind'),name==='people'||name==='person'?name:null);
}
{ // Film to the events and back
 const w=await page(fixture('film-credits-canonical'));
 w.window.scrollY=640;
 w.run('openEventsScreen()');
 assert.equal(w.path(),'/events');assert.deepEqual([w.run('filmScreen'),w.run('eventsScreen')],[null,true]);assert.equal(w.query('#film-screen').hidden,true);
 w.window.history.back();await settle();
 assert.equal(w.run('filmScreen'),'film:tmdb:7');assert.equal(w.run('eventsScreen'),false);
 assert.equal(w.window.scrollY,640,'the entry was left before the Film screen closed');assert.equal(w.applied,640,'and the film page asks for the saved place');
}
{ // the events opened over a Person close it
 const w=world();
 w.run("openPersonRoute('/person/person%3Aactor%2F1')");w.window.scrollY=300;
 w.run('openEventsScreen()');
 assert.equal(w.path(),'/events');assert.equal(w.run('personScreen'),null);assert.equal(w.query('#person-screen').hidden,true);
 assert.deepEqual(w.log.slice(-2),['push','person:hide'],'closed after the push');
 w.window.history.back();
 assert.equal(w.window.scrollY,300);assert.equal(w.query('#person-screen').hidden,false);assert.equal(w.log.at(-1),'person:show:pop:person:actor/1');
}
// ---- 7. countries under the facts line, characters under the actor (migration 0116) ------------------------------------------------
{
 const cast=[person('director',1,'Режиссёр',{characters:undefined}),...Array.from({length:11},(_,i)=>person('actor',i+2,'Актёр '+(i+2),{characters:[{name:'Роль '+(i+2),voice:false}]}))];
 cast[1].characters=[{name:'Shrek',voice:true},{name:'<b>Мышь</b>',voice:true}];
 cast[2].characters=[{name:null,voice:true}];
 cast[3].characters=[{name:'A',voice:false},{name:'B',voice:true}];
 delete cast[4].characters;
 const w=world(),body=answer(section(cast));
 body.sections.metadata={state:'resolved',countries:['US','DE']};
 w.answers.set(DETAIL,async()=>body);
 w.run("openFilm('tmdb_7')");await settle();
 assert.equal(w.query('#film-screen-countries').innerHTML,'<span class="film-countries-label">Производство:</span> США, Германия','stored order, Russian names');
 const notes=()=>[...w.people().matchAll(/<span class="person-card-note">(.*?)<\/span>/g)].map(match=>match[1]);
 assert.deepEqual(notes().slice(0,3),['Shrek / &lt;b&gt;Мышь&lt;/b&gt; · голос','голос','A / B · голос']);
 assert.equal(notes().length,9,'ten actors shown, one of them without data');
 w.click('[data-cast-toggle]',{});
 assert.deepEqual([notes().length,notes().at(-1)],[10,'Роль 12'],'the unfolded cast keeps the lines');
 assert.doesNotMatch(block(w.people(),'directors'),/person-card-note/);
 assert.equal((await page(section(cast.slice(0,1),role(),role('empty')),undefined,{check:false})).query('#film-screen-countries').innerHTML,'','no data, no line');
 // A Film with a loaded programme, Watchlist or Finds row keeps the line; states that no longer exist keep their own names.
 const rowed=world(),past=answer(section(cast.slice(0,1),role(),role('empty')));
 rowed.run(watchlistRow);
 past.sections.metadata={state:'resolved',countries:['SU','YU','XC','XG','CS','DD']};
 rowed.answers.set(DETAIL,async()=>past);
 rowed.run("openFilm('tmdb_7')");await settle();
 assert.match(rowed.query('#film-screen-countries').innerHTML,/СССР, Югославия, Чехословакия, ГДР, Сербия и Черногория, ГДР$/);
}
console.log('Film people block: names, states, overlays, repeat, Person links, the filter and the way back');
