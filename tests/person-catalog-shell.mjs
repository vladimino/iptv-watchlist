// ADR 0271, inert shell: the `/people` and `/person/<id>` documents, their assets, the shared card and the app.js route hook (present and missing modules).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {fixture} from './support/person-catalog-shapes.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {readPage} from '../scripts/site-header.mjs';

const read=path=>fs.readFileSync(path,'utf8');
const html=readPage('public/index.html'),app=read('public/app.js');

// The static page: the screens say they are unavailable before any script, the modules load before app.js, and the main navigation has one entry, to /people.
for(const id of ['people-screen','person-screen'])assert.match(html,new RegExp('<section id="'+id+'"[^>]* hidden[^>]*>.*недоступ'));
for(const name of ['person-card','person-catalog','person-page']){
 assert.ok(html.indexOf('/'+name+'.js')>0&&html.indexOf('/'+name+'.js')<html.indexOf('/app.js'),name+'.js loads before app.js');
 assert.ok(html.includes('href="/'+name+'.css"'),name+'.css is linked');
}
assert.deepEqual([...html.match(/<nav class="main-nav" aria-label="Основная навигация">(.*?)<\/nav>/)[1].matchAll(/href="([^"]*)"[^>]*>([^<]*)</g)].map(m=>[m[1],m[2]]),[['/','Главная'],['/guide','Программа'],['/films','Фильмы'],['/people','Люди'],['/collections','Списки'],['/events','События']]);
assert.doesNotMatch(html,/href="\/person\/|status-integrations-events/,'no Person link in the static page, no events link in the footer');

// Both Person screens keep the programme's sidebar with only the events feed, the same node and button as on /films.
{
 const css=read('public/person-card.css');
 for(const screen of ['people-screen','person-screen']){
  assert.ok(css.includes('html.'+screen+' .filters>:not(.activity)'),screen+' keeps the events feed');
  assert.ok(!new RegExp('html\\.'+screen+' \\.filters[,{]').test(css),screen+' does not hide the sidebar');
 }
 assert.doesNotMatch(css,/\.workspace\{display:block\}/,'the two-column frame stays');
 assert.equal(html.split('id="activity-expand"').length,2,'one events widget');
}

// The documents and assets of the built Worker.
const worker=(await import(pathToFileURL(workerBundle().index).href)).default;
const get=path=>worker.fetch(new Request('https://iptv.test'+path),{},{waitUntil(){}});
const home=await (await get('/')).text();
for(const path of ['/films','/films?q=a','/events','/people','/people?q=a','/person/person%3Aactor%2Fone','/person/bad%zz']){
 const response=await get(path);
 assert.equal(response.status,200,path);assert.equal(await response.text(),home,path);
}
assert.equal((await get('/person/a/b')).status,404);
assert.equal((await get('/people/x')).status,404);
for(const name of ['person-card','person-catalog','person-page'])for(const [ext,type] of [['js','text/javascript'],['css','text/css']]){
 const response=await get('/'+name+'.'+ext);
 assert.equal(response.status,200);assert.ok(response.headers.get('content-type').startsWith(type));
 assert.equal(await response.text(),read('public/'+name+'.'+ext));
}

// The shared card: one fixed 2:3 box with «Нет фото» for every state; only a safe present portrait adds an image.
const Card=new Function(read('public/return-home.js')+read('public/person-card.js')+'\nreturn PersonCard;')(),{ReturnHome}=new Function(read('public/return-home.js')+'\nreturn {ReturnHome};')();
// AIR-1317: a link carries the TMDB number or the slug, never `person:`; a slug that reads as a number keeps the full id.
assert.deepEqual(['person:tmdb_actor/77180','person:tmdb_director/5','person:director/park-chan-wook','person:actor/50-cent','person:actor/a b'].map(ReturnHome.personPath),
 ['/person/77180','/person/5','/person/park-chan-wook','/person/person%3Aactor%2F50-cent','/person/person%3Aactor%2Fa%20b']);
// AIR-1317: the address the API answered wins; anything that is not a Person page address is ignored.
assert.deepEqual([ReturnHome.personPath('person:tmdb_actor/5','/person/5-a-b'),ReturnHome.personPath('person:tmdb_actor/5','https://x.test/person/5'),ReturnHome.personPath('person:tmdb_actor/5',null)],['/person/5-a-b','/person/5','/person/5']);
assert.match(read('public/person-card.css'),/\.person-portrait\{[^}]*aspect-ratio:2\/3/);
for(const item of fixture('list-ok').items){
 const out=Card.card(item);
 assert.ok(out.includes('Нет фото')&&out.includes('href="'+ReturnHome.personPath(item.personId)+'"'));
 assert.equal(out.includes('<img'),item.portrait.status==='present');
}
assert.ok(!Card.portrait({status:'present',reference:'https://example.com/a.jpg'}).includes('<img'),'an unknown host is unusable');
assert.ok(!Card.portrait(null).includes('<img'));
assert.ok(Card.card(fixture('list-ok').items[2]).includes('Видел: нет данных'),'an unknown counter is not zero');
assert.ok(Card.card(fixture('detail-unnamed').person).includes('Имя неизвестно'));
assert.ok(!Card.card({name:'<x>'}).includes('<x>')&&Card.card({name:'A'}).startsWith('<span'),'no id, no link');
assert.equal(Card.href('person:\ud800'),null);
assert.ok(Card.card({personId:'person:\ud800',name:'A'}).startsWith('<span'),'an id that cannot be encoded has no link and does not throw');
for(const credit of fixture('film-credits-canonical').people)assert.ok(Card.card(credit).includes(credit.name.value),'the card renders a Film credit');
assert.equal(Card.attribution(fixture('list-ok').items[0].portrait),'','a TMDB portrait carries no line (owner, 23 Dec 2026)');
assert.equal(Card.attribution(fixture('list-ok').items[1].portrait),'','no portrait, no attribution');
assert.ok(Card.attribution(fixture('list-ok').items[3].portrait).includes('CC BY-SA 4.0'));
{
 let removed=false,state=null;
 Card.onImageError({target:{parentElement:{classList:{contains:name=>name==='person-portrait'},setAttribute:(_,value)=>{state=value;}},remove(){removed=true;}}});
 assert.ok(removed&&state==='broken','a broken image leaves the placeholder');
}

// The route hook: the block of app.js, run with and without the screen modules.
const start=app.indexOf('function personRouteFromLocation'),end=app.indexOf('function filmHref(id){',start);
assert.ok(start>0&&end>start);
function hook(modules){
 const calls=[],nodes={'#people-screen':{hidden:true},'#person-screen':{hidden:true}},location={href:'https://iptv.test/'};
 const go=href=>{location.href=new URL(href,location.href).href;};
 const context={URL,window:{location,scrollY:40,scrollTo:(x,y)=>calls.push(['scroll',y]),history:{state:null,pushState:(state,_,url)=>{calls.push(['push',state]);go(url);},replaceState:(state,_,url)=>{calls.push(['replace']);go(url);}}},
  document:{documentElement:{classList:{toggle(){}}}},$:selector=>nodes[selector]??null,
  ...new Function(read('public/return-home.js')+'\nreturn {ReturnHome,PageTitle};')(),...modules(calls)};
 vm.createContext(context);
 vm.runInContext('let personScreen=null,filmScreen=null,eventsScreen=false,movieScrollY=0;const filmScrollById=new Map();function syncReturnLink(){}function refreshReturnLinks(){}function onHomeScreen(){return new URL(window.location.href).pathname==="/"}function homeTarget(){return "/"}function openFilm(){}function fromStartScreen(){return onHomeScreen();}function originTarget(){return homeTarget();}function saveGuide(){}function applyGuideScreen(){}function guideRequested(){return false;}\n'+app.slice(start,end),context);
 return {context,calls,nodes,location};
}
const modules=calls=>{
 const make=kind=>({show:(root,ctx)=>calls.push(['show',kind,ctx.navigation,ctx.personId,ctx]),hide:()=>calls.push(['hide',kind])});
 return {PersonCatalog:make('people'),PersonPage:make('person')};
};
{
 const {context,calls,nodes,location}=hook(modules);
 context.applyPersonScreen(null);
 assert.equal(calls.length,0,'nothing happens off the Person routes');
 assert.equal(context.personRouteFromLocation('https://iptv.test/film/w1'),null);
 assert.equal(context.personRouteFromLocation('https://iptv.test/person/%zz').personId,null);
 context.openPersonRoute('/people?role=actor');
 assert.equal(nodes['#people-screen'].hidden,false);
 assert.deepEqual(calls.filter(call=>call[0]==='show').map(call=>call.slice(1,3)),[['people','push']]);
 calls.find(call=>call[0]==='show')[4].replace('/people?q=x');
 assert.equal(new URL(location.href).search,'?q=x');
 context.openPersonRoute('/person/person%3Aactor%2Fone');
 const shown=calls.filter(call=>call[0]==='show').at(-1);
 assert.deepEqual(shown.slice(1,4),['person','push','person:actor/one']);
 assert.ok(calls.some(call=>call[0]==='hide'&&call[1]==='people'));
 assert.equal(nodes['#people-screen'].hidden,true);
 context.applyPersonScreen(null);
 assert.equal(nodes['#person-screen'].hidden,true);
 assert.deepEqual(calls.at(-1),['scroll',40],'the programme scroll is restored');
}
// The navigation entry is marked on every way into and out of the section, Back and Forward included (they end in applyPersonScreen).
{
 const {context,nodes}=hook(modules);
 let current=null;
 nodes['#nav-people']={setAttribute:(_,value)=>{current=value;},removeAttribute:()=>{current=null;}};
 context.openPersonRoute('/people');assert.equal(current,'page');
 context.openPersonRoute('/person/x');assert.equal(current,'true');
 context.applyPersonScreen(null);assert.equal(current,null);
 context.applyPersonScreen({kind:'people',segment:null,personId:null},'pop');assert.equal(current,'page');
}
// The phone drawer opened on «Люди» is closed on a Person page, which has no «Фильтры» button.
{
 const {context,nodes}=hook(modules);
 let expanded='true';
 nodes['#filter-toggle']={setAttribute:(_,value)=>{expanded=value;}};
 nodes['#filters']={dataset:{open:'true'}};
 context.openPersonRoute('/people');assert.equal(nodes['#filters'].dataset.open,'true');
 context.openPersonRoute('/person/x');
 assert.deepEqual([expanded,nodes['#filters'].dataset.open],['false','false']);
}
// A plain click opens the screen in the page; a modified one stays native; on /people itself nothing is pushed.
// /films is the catalog by path, and the only place of it (AIR-1035).
{
 const Search=new Function(read('public/catalog-search.js')+'\nreturn CatalogSearch;')();
 assert.equal(Search.readHref('https://iptv.test/films?q=a').on,true);
 assert.equal(Search.readHref('https://iptv.test/').on,false);
 assert.equal(Search.locationFor('https://iptv.test/films?return=%2F%3Fq%3D1',{sort:'relevance',query:'a'}),'/films?return=%2F%3Fq%3D1&q=a');
 assert.equal(Search.readHref('https://iptv.test/?catalog=1').on,false);
}
assert.match(app,/peopleLink\.addEventListener\('click',event=>\{if\(!plainFilmActivation\(event\)\)return;event\.preventDefault\(\);if\(personScreen\?\.kind!=='people'\)openPersonRoute\('\/people'\);\}\);/);
{
 const {context,nodes}=hook(()=>({}));
 context.openPersonRoute('/person/x');context.openPersonRoute('/people');context.applyPersonScreen(null);
 assert.equal(nodes['#people-screen'].hidden,true,'a page without the modules does not throw');
}
console.log('Person catalog shell: documents, assets, card and route hook');
