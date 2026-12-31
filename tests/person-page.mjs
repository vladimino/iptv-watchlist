// ADR 0271 decision 3 (AIR-999): the `/person/<id>` screen of public/person-page.js over a small DOM and a fake API that answers the frozen shapes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {fixture,detail as checkDetail,filmography as checkFilmography,stats as checkStats,toWatch as checkToWatch} from './support/person-catalog-shapes.mjs';

const read=path=>fs.readFileSync(path,'utf8');
const plain=value=>JSON.parse(JSON.stringify(value));
const settle=async()=>{for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));};

// ---- a DOM just large enough for the page: parsed markup, attribute selectors, bubbling events and focus --------------------------------
// The film cards' own Letterboxd mark and target rules, as app.js ships them.
const letterboxdSource=['const LETTERBOXD_FILM_URL=','function letterboxdTarget(','function letterboxdHref(','function letterboxdLink('].map(start=>{const app=read('public/app.js'),from=app.indexOf('\n'+start);assert.ok(from>=0,start);const body=app.slice(from+1);return start==='function letterboxdTarget('?body.slice(0,body.indexOf('\n}')+2):body.slice(0,body.indexOf('\n'));}).join('\n')+'\nfunction escapeHTML(value){return String(value).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",\'"\':"&quot;"}[c]));}';
const unescape=text=>text.replace(/&(amp|lt|gt|quot|#39);/g,(_,name)=>({amp:'&',lt:'<',gt:'>',quot:'"','#39':"'"}[name]));
class Node{
 constructor(doc,tag,attributes={}){Object.assign(this,{doc,tag,attributes,children:[],parentElement:null,listeners:[]});this.hidden='hidden' in attributes;this.value='';}
 get dataset(){const node=this;return new Proxy({},{get:(_,key)=>node.attributes['data-'+String(key).replace(/[A-Z]/g,c=>'-'+c.toLowerCase())],set:(_,key,value)=>{node.attributes['data-'+key]=String(value);return true;}});}
 get classList(){return {contains:name=>(this.attributes.class||'').split(' ').includes(name)};}
 getAttribute(name){return this.attributes[name]??null;}
 setAttribute(name,value){this.attributes[name]=String(value);}
 get textContent(){return this.children.map(child=>typeof child==='string'?child:child.textContent).join('');}
 set textContent(value){this.children=value===''?[]:[String(value)];}
 set innerHTML(html){
  this.children=[];let at=this;
  html=html.replace(/<svg[\s\S]*?<\/svg>/g,'');
  for(const [,close,tag,raw,text] of html.matchAll(/<(\/?)([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g)){
   if(text!==undefined){at.children.push(unescape(text));continue;}
   if(close){assert.equal(at.tag,tag,'balanced markup');at=at.parentElement;continue;}
   const attributes={};for(const [,name,value] of raw.matchAll(/([a-z-]+)(?:="([^"]*)")?/g))attributes[name]=unescape(value??'');
   const node=new Node(this.doc,tag,attributes);node.parentElement=at;at.children.push(node);
   if(tag!=='img')at=node;
  }
  assert.equal(at,this,'balanced markup');
 }
 *walk(){for(const child of this.children)if(typeof child!=='string'){yield child;yield* child.walk();}}
 matches(selector){
  const [,tag,cls,name,value]=selector.match(/^([a-z0-9]*)(?:\.([a-z-]+))?(?:\[([a-z-]+)(?:="([^"]*)")?\])?$/);
  return (!tag||this.tag===tag)&&(!cls||this.classList.contains(cls))&&(!name||name in this.attributes&&(value===undefined||this.attributes[name]===value));
 }
 querySelectorAll(selector){return [...this.walk()].filter(node=>node.matches(selector));}
 querySelector(selector){return this.querySelectorAll(selector)[0]??null;}
 closest(selector){for(let node=this;node;node=node.parentElement)if(node.matches(selector))return node;return null;}
 contains(node){for(;node;node=node.parentElement)if(node===this)return true;return false;}
 remove(){this.parentElement.children.splice(this.parentElement.children.indexOf(this),1);this.parentElement=null;}
 focus(){this.doc.activeElement=this;}
 addEventListener(type,listener,capture=false){this.listeners.push({type,listener,capture});}
 fire(type){for(let node=this;node;node=node.parentElement)for(const item of node.listeners)if(item.type===type&&(type!=='error'||item.capture))item.listener({target:this});}
}

// ---- the page under test: requests wait until the test answers them ---------------------------------------------------------------------
function open(localStorage){
 const document={activeElement:null,addEventListener(){}},window={scrollY:0,scrollTo:(x,y)=>{window.scrollY=y;window.onscroll?.();},addEventListener:(type,listener)=>{window.onscroll=listener;},removeEventListener:(type,listener)=>{assert.equal(listener,window.onscroll);window.onscroll=null;}};
 // The statistics reads wait apart, so that the header and filmography expectations stay about those two.
 const pending=[],blocks=[],replaced=[],root=new Node(document,'section');
 const fetch=(path,{signal})=>new Promise((resolve,reject)=>{
  assert.ok(path.startsWith('/api/catalog/person/'),path);
  (/\/(stats|to-watch)$/.test(path)?blocks:pending).push({path,signal,resolve,reject});
 });
 const context=vm.createContext({document,window,fetch,URL,URLSearchParams,AbortController,setTimeout,clearTimeout,localStorage});
 // The sidebar filters and the «Фильтры» summary are the static markup of index.html.
 const panel=new Node(document,'div'),summary=new Node(document,'span');
 const index=read('public/index.html');panel.innerHTML=index.slice(index.indexOf('<section class="person-filters"'),index.indexOf('<section class="events-types" id="events-types"'));
 vm.runInContext(letterboxdSource,context);
 vm.runInContext(['return-home','filters','filter-memory','catalog-search','person-card','person-page'].map(name=>read('public/'+name+'.js')).join('\n')+'\nglobalThis.Page=PersonPage;',context);
 const page={
  Page:context.Page,root,panel,summary,window,document,pending,blocks,replaced,
  show(href,navigation='load',personId){
   const url=new URL(href,'https://iptv.test'),segment=url.pathname.split('/')[2];
   context.Page.show(root,{navigation,url,segment,personId:personId===undefined?decodeURIComponent(segment):personId,replace:value=>replaced.push(value),filters:panel.querySelector('section.person-filters'),summary});
  },
  async answer(match,body,{status=200,check=true}={}){
   const fits=item=>typeof match==='string'?item.path===match:match.test(item.path),queue=pending.some(fits)?pending:blocks,index=queue.findIndex(fits);
   assert.ok(index>=0,'no request '+match+' among '+[...pending,...blocks].map(item=>item.path).join(' '));
   const [request]=queue.splice(index,1);
   if(body instanceof Error)request.reject(body);
   else{if(check)({'person-detail/1':checkDetail,'person-stats/1':checkStats,'person-to-watch/1':checkToWatch}[body.contract]||checkFilmography)(body);request.resolve({status,json:async()=>body});}
   await settle();
  },
  part:name=>root.querySelector(`[data-person-part="${name}"]`),
  text:name=>page.part(name).textContent,
  action:name=>root.querySelector(`[data-person-action="${name}"]`),
  filter:(name,value)=>panel.querySelectorAll(`[data-person-filter="${name}"]`).find(node=>value===undefined||node.dataset.value===value),
  films:()=>root.querySelectorAll('a.film-open').map(link=>link.dataset.filmId),
  years:()=>root.querySelectorAll('h3').map(node=>node.textContent)
 };
 return page;
}
const ID='person:actor/1',HREF='/person/person%3Aactor%2F1',API='/api/catalog/person/person%3Aactor%2F1',LIST=API+'/filmography';
const found=fixture('detail-found'),base=fixture('filmography-ok').films[0];
const film=(id,change={})=>({...base,filmId:'film:'+id,title:'Фильм '+id,...change});
const list=(films,{next,programme='complete',...rest}={})=>({contract:'person-filmography/1',verdict:'found',personId:ID,order:'new',films,...(next?{next}:{}),programme:{state:programme},...rest});
const failed=(reason,contract='person-filmography/1',verdict='unavailable')=>({contract,verdict,reason});
async function opened(films,options,href=HREF){
 const page=open();page.show(href);
 await page.answer(API,found);await page.answer(/filmography/,list(films,options));
 return page;
}

// ---- header, one row per film, every fact ------------------------------------------------------------------------------------------------
{
 const page=open();page.show(HREF);
 assert.deepEqual(page.pending.map(item=>item.path),[API,LIST],'one header read and one unfiltered first page');
 assert.equal(page.text('name'),'Человек');assert.match(page.text('state'),/Загружаем/);assert.match(page.text('status'),/Загружаем фильмографию/);
 assert.equal(page.part('portrait').textContent,'Нет фото','the box is there while loading');
 await page.answer(API,found);
 assert.deepEqual(['name','original','roles','counters'].map(page.text),['Анна Пример','Anna Example','Актёр · Режиссёр','Фильмов в каталоге: 12']);
 assert.equal(page.text('attribution'),'','a TMDB portrait carries no line (owner, 23 Dec 2026)');assert.equal(page.part('portrait').querySelectorAll('img').length,1);
 await page.answer(LIST,fixture('filmography-ok'));
 assert.deepEqual(page.years(),['1977','Год неизвестен']);
 assert.deepEqual(page.films(),['film:tmdb:11','film:l5']);
 assert.equal(page.root.querySelector('a.film-open').getAttribute('href'),'/film/tmdb:11');
 const rows=page.root.querySelectorAll('li').map(row=>row.textContent);
 for(const part of ['Звёздный пример','Star Example · 1977','Режиссёр, актёр','Реж. Анна Пример · фантастика, приключения','В архиве','Watchlist','4,5','★★★★½','Прогноз 4,1 · ожидает пересчёта'])assert.ok(rows[0].includes(part),part);
 for(const part of ['Untitled Original','оригинальное название','Просмотр: данные неполные','Watchlist: нет данных','Нет постера'])assert.ok(rows[1].includes(part),part);
 for(const part of ['Без отметки о просмотре','нет прогноза','без оценки','Реж.','Прогноз'])assert.ok(!rows[1].includes(part),part);
 assert.ok(!rows[0].includes('72%'),'a stale prediction claims no chance');
 const items=page.root.querySelectorAll('li');
 assert.deepEqual(items.map(item=>item.classList.contains('is-watched')),[true,false]);
 assert.equal(items[0].querySelector('span.person-film-seen').textContent,'Просмотрен');
 assert.equal(items[0].querySelector('div.person-film-badge').getAttribute('aria-label'),'Моя оценка 4,5 из 5');
 assert.equal(items[1].querySelector('div.person-film-badge'),null);
 assert.equal(items[0].querySelector('a.letterboxd-link').getAttribute('href'),'https://boxd.it/aB12');
 assert.equal(items[1].querySelector('a.letterboxd-link'),null,'no claim, no link: never a slug from a title');
 assert.match(page.text('status'),/Показано: 2 фильма\. Есть ещё\./);
 assert.equal(page.part('programme').hidden,true);
}
{
 const {Page}=open();
 const seen={mark:'watched',coverage:'complete'},unseen={mark:'unmarked',coverage:'complete'},none={state:'none',value:null},rated=value=>({state:'rated',value});
 const html=change=>Page.filmHTML(film('r',{watched:unseen,rating:none,...change}));
 // Watched without a rating is a proven state; not watched is silent; an unread fact is never either of them.
 assert.ok(html({watched:seen}).includes('person-film-badge is-unrated'));
 assert.ok(!/person-film-badge|person-film-note">(Просмотр|Оценка)|is-watched|Без отметки/.test(html({})));
 for(const [watched,note] of [[{mark:'unmarked',coverage:'partial'},'Просмотр: данные неполные'],[{mark:'unmarked',coverage:'conflict'},'Просмотр: данные расходятся'],[{mark:'unmarked',coverage:'unavailable'},'Просмотр: нет данных'],
  [{mark:'unavailable',coverage:'unavailable'},'Просмотр: нет данных'],[{mark:'watched',coverage:'partial'},'Оценка: данные неполные'],[{mark:'watched',coverage:'conflict'},'Оценка: данные расходятся']]){
  const shown=html({watched});assert.ok(shown.includes(note),note+' '+watched.mark);assert.ok(!shown.includes('person-film-badge'),'an unknown rating is not «без оценки»: '+note);
 }
 assert.ok(html({watched:seen,rating:{state:'unavailable',value:null}}).includes('Оценка: нет данных'));
 assert.ok(html({watched:{mark:'watched',coverage:'partial'},rating:rated(4)}).includes('Просмотр: данные неполные'),'a stored rating is a fact under any coverage');
 for(const [value,band,text,stars] of [[4,'high','4,0','★★★★'],[3.5,'mid','3,5','★★★½'],[3,'mid','3,0','★★★'],[2.5,'low','2,5','★★½'],[.5,'low','0,5','½']]){
  const shown=html({watched:seen,rating:rated(value)});assert.ok(shown.includes('is-'+band+'" role="img" aria-label="Моя оценка '+text+' из 5"><b>'+text+'</b><span>'+stars+'<'),text);
 }
 assert.equal(Page.predictionText({state:'current',predictedRating:4,probability4Plus:.716}),'Прогноз 4,0 · 72% на 4.0+');
 for(const state of ['unavailable','none'])assert.equal(Page.predictionText({state,predictedRating:null}),'');
 assert.ok(html({programme:'soon',watchlist:true}).includes('person-film-now is-soon" title="В текущей программе">Скоро<'));
 const redirect=Page.filmHTML(film('t',{letterboxdLid:null,tmdbId:'11'}));
 assert.ok(redirect.includes('href="https://letterboxd.com/tmdb/11"'));
 assert.equal(Page.titleView({titleState:'title_conflict',title:null,originalTitle:'X'}).text,'Название не согласовано');
 assert.equal(Page.titleView({titleState:'unavailable',title:null}).text,'Название недоступно');
 const hostile=Page.filmHTML(film('x"y',{title:'<img src=x onerror=1>',originalTitle:'"><b>',poster:'https://a.test/"onerror="1',rating:{state:'unavailable',value:null}}));
 assert.ok(!/<img|<b>/.test(hostile)&&hostile.includes('&lt;img'),'all text is escaped and an unsafe poster is not used');
 assert.ok(!Page.filmHTML(film('a',{filmId:'javascript:1'})).includes('film-open'),'an id that is no film.id gives no link');
}
{
 const page=open();page.show('/person/person%3Aactor%2F9');
 await page.answer(/9$/,fixture('detail-unnamed'));await page.answer(/filmography/,list([],{personId:'person:actor/9'}));
 assert.equal(page.text('name'),'Имя неизвестно');await page.answer(/stats$/,{...fixture('stats-ok'),personId:'person:actor/9',watched:{films:1,watched:0,uncertain:0}});
 assert.match(page.text('counters'),/Просмотрено 0 из 1 · 0%/,'a known zero is a zero');
 assert.equal(page.text('status'),'В каталоге пока нет фильмов этой персоны.');assert.equal(page.action('reset').hidden,true);
}
{
 const page=open();page.show(HREF);
 await page.answer(API,{...found,person:{...found.person,counters:{films:null,watched:null},originalName:found.person.name,latinName:null}});
 await page.answer(/stats$/,new Error('offline'),{check:false});
 assert.equal(page.text('counters'),'Фильмов в каталоге: нет данных · Просмотрено: нет данных');assert.equal(page.text('original'),'');
}
{
 // No preferred name: the heading is the Russian original, and the Latin name is still the second line.
 const page=open();page.show(HREF);
 await page.answer(API,{...found,person:{...found.person,name:null,originalName:'Лили-Роуз Депп',latinName:'Lily-Rose Depp'}});
 assert.deepEqual(['name','original'].map(page.text),['Лили-Роуз Депп','Lily-Rose Depp']);
}

// ---- page states: only a typed verdict denies the Person ---------------------------------------------------------------------------------
for(const [body,options,name,reload] of [
 [fixture('detail-absent'),{status:404},'Персона не найдена',false],
 [failed('person_id_invalid','person-detail/1','invalid'),{status:400},'Персона не найдена',false],
 [failed('authority_unreadable','person-detail/1'),{status:503},'Персона временно недоступна',true],
 [{error:'not found'},{status:404,check:false},'Персона временно недоступна',true],
 [new Error('offline'),{},'Персона временно недоступна',true],
 [{...fixture('detail-redirected'),personId:'person:\ud800'},{},'Персона временно недоступна',true],
 [{...found,person:null},{check:false},'Персона временно недоступна',true]
]){
 const page=open();page.show(HREF);
 await page.answer(API,body,options);await page.answer(LIST,list([film('a')]));
 assert.equal(page.text('name'),name);assert.equal(page.part('filmography').hidden,true);assert.equal(page.action('reload').hidden,!reload);
 assert.equal(/не значит, что такой персоны нет/.test(page.text('state')),reload);
 if(!reload)continue;
 page.action('reload').fire('click');
 await page.answer(API,found);await page.answer(LIST,list([film('a')]));
 assert.equal(page.text('name'),'Анна Пример');assert.equal(page.part('filmography').hidden,false);assert.deepEqual(page.films(),['film:a']);
}
{
 const page=open();page.show('/person/bad%zz','load',null);
 assert.equal(page.text('name'),'Персона не найдена');assert.equal(page.pending.length,0,'a malformed address is not sent');
}

// AIR-1317: the address opened by any form becomes the canonical one the header names; the reads keep using the Person id.
{
 const page=open();page.show('/person/park-chan-wook?order=old');
 await page.answer(/park-chan-wook$/,{...found,person:{...found.person,path:'/person/10099-park-chan-wook'}});
 assert.deepEqual(page.replaced,['/person/10099-park-chan-wook?order=old']);
 // Back to that address: the remembered Person is shown and the next reads ask by Person id, not by the address.
 await page.answer(/filmography/,list([film('a')],{next:'c1'}));
 page.Page.hide();page.pending.length=0;page.show('/person/10099-park-chan-wook?order=old','pop','10099-park-chan-wook');
 page.action('more').fire('click');
 assert.ok(page.pending.some(item=>item.path===LIST+'?order=old&cursor=c1'),page.pending.map(item=>item.path).join(' '));
}

// ---- redirect: the address is replaced, filters kept ---------------------------------------------------------------------------------------
{
 const page=open();page.show('/person/person%3Aactor%2F7?order=old');
 await page.answer(/7\/filmography\?order=old$/,{...list([film('a')],{next:'c1'}),verdict:'redirected',requestedId:'person:actor/7'});
 assert.deepEqual(page.films(),[],'the films wait for the header that names their Person');
 await page.answer(/7$/,fixture('detail-redirected'));
 assert.deepEqual(page.replaced,[HREF+'?order=old']);assert.deepEqual(page.films(),['film:a']);
 page.action('more').fire('click');
 assert.equal(page.pending.at(-1).path,LIST+'?order=old&cursor=c1','the survivor is asked from now on');
 await page.answer(LIST+'?order=old&cursor=c1',list([film('b')]));
 assert.deepEqual(page.films(),['film:a','film:b'],'the cursor given under the old id continues at the survivor');assert.equal(page.action('more').hidden,true);
}
// A header answer of an outdated read changes neither the page nor the address.
{
 const page=open();page.show('/person/person%3Aactor%2F7');
 await page.answer(/7$/,failed('x','person-detail/1'),{status:503});page.pending.length=0;
 page.action('reload').fire('click');page.action('reload').fire('click');
 const [first,second]=page.pending.filter(item=>!item.path.includes('/filmography'));
 const reply=async(request,body)=>{request.resolve({status:200,json:async()=>body});await settle();};
 await reply(second,{...found,personId:'person:actor/7',person:{...found.person,path:'/person/person%3Aactor%2F7'}});await reply(first,fixture('detail-absent'));
 assert.equal(page.text('name'),'Анна Пример','the older read of the same page is dropped');
 page.Page.hide();page.pending.length=0;page.show('/person/person%3Aactor%2F7');
 const [left]=page.pending;page.Page.hide();page.show('/person/person%3Aactor%2F3','push');
 await reply(left,fixture('detail-redirected'));
 assert.deepEqual(page.replaced,[],'the redirect of a left page does not touch the new address');
}
// A row that is no film never leaves the page on «Загружаем».
for(const films of [[null],[{...film('a'),roles:null}]]){
 const page=open();page.show(HREF);
 await page.answer(API,found);await page.answer(LIST,list(films),{check:false});
 assert.match(page.text('status'),/не загрузилась/);assert.equal(page.action('retry').hidden,false);
}
// A merge between the two reads: the page is read again once, then it is an error with a retry.
{
 const page=open();page.show(HREF);
 const moved={...list([film('a')]),personId:'person:actor/2',verdict:'redirected',requestedId:ID};
 await page.answer(API,found);await page.answer(LIST,moved);
 assert.equal(page.pending.length,2);
 await page.answer(API,found);await page.answer(LIST,moved);
 assert.equal(page.pending.length,0);assert.match(page.text('status'),/не загрузилась/);assert.equal(page.action('retry').hidden,false);
}

// «Особо жду», «Начатые», «Прогноз», genre and the two more orders: the same address, request, reset and count.
{
 const page=await opened([film('a')],{},HREF+'?anticipated=1&started=1&min_prediction=4&genre=%D0%94%D1%80%D0%B0%D0%BC%D0%B0&order=rating');
 assert.equal(page.summary.textContent,'выбрано: 4');assert.equal(page.part('order').value,'rating');
 assert.equal(page.filter('anticipated').getAttribute('aria-checked'),'true');assert.equal(page.filter('prediction','4').getAttribute('aria-pressed'),'true');
 assert.equal(page.panel.querySelector('[data-person-genre]').value,'Драма');
 assert.ok(!page.part('films').querySelector('section'),'no year headings under another order');
}
{
 const page=await opened([film('a')]);
 page.filter('started').fire('click');page.filter('prediction','3.5').fire('click');
 const genre=page.panel.querySelector('[data-person-genre]');genre.value='Комедия';genre.fire('change');
 page.part('order').value='title';page.part('order').fire('change');
 const last=HREF+'?started=1&min_prediction=3.5&genre=%D0%9A%D0%BE%D0%BC%D0%B5%D0%B4%D0%B8%D1%8F&order=title';
 assert.equal(page.replaced.at(-1),last);
 await page.answer(LIST+last.slice(HREF.length),{...list([film('a')]),order:'title',predictions:'incomplete'});
 assert.equal(page.part('predictions').hidden,false);
 page.filter('anticipated').fire('click');
 await page.answer(/anticipated=1/,failed('anticipation_unavailable'),{status:503});
 assert.match(page.text('status'),/Не удалось прочитать список «Особо жду»/);
 page.panel.querySelector('[data-person-reset]').fire('click');
 assert.equal(page.replaced.at(-1),HREF+'?order=title','the order survives the reset');
}

// ---- filters: URL, request, order, late answers --------------------------------------------------------------------------------------------
{
 const page=await opened([film('a')],{},HREF+'?role=nobody&status=unmarked&programme=1&order=old&return=%2F%3Fq%3Da');
 assert.equal(page.filter('status','unmarked').getAttribute('aria-pressed'),'true');assert.equal(page.filter('role','').getAttribute('aria-pressed'),'true');
 assert.equal(page.filter('programme').getAttribute('aria-checked'),'true');
 assert.equal(page.summary.textContent,'выбрано: 2');assert.equal(page.part('order').value,'old');
}
{
 const page=await opened([film('a')]);
 page.filter('role','director').fire('click');page.filter('watchlist').fire('click');
 page.part('order').value='old';page.part('order').fire('change');
 assert.deepEqual(page.replaced,['?role=director','?role=director&watchlist=1','?role=director&watchlist=1&order=old'].map(query=>HREF+query));
 assert.deepEqual(page.pending.map(item=>item.signal.aborted),[true,true,false],'only the newest read is alive');
 assert.deepEqual(page.films(),['film:a'],'old rows stay until the answer');assert.equal(page.part('films').getAttribute('aria-busy'),'true');
 await page.answer(LIST+'?role=director&watchlist=1&order=old',list([film('new')]));
 await page.answer(LIST+'?role=director',list([film('late')]));
 await page.answer(LIST+'?role=director&watchlist=1',new Error('aborted'));
 assert.deepEqual(page.films(),['film:new'],'a late answer never overwrites a newer one');
 assert.match(page.text('status'),/Показано: 1 фильм\./);
 page.filter('role','director').fire('click');assert.equal(page.pending.length,0,'the chosen role again asks nothing');
}
{
 const page=await opened([],{},HREF+'?status=watched&order=old');
 assert.equal(page.text('status'),'Нет фильмов с такими условиями.');
 page.action('reset').fire('click');
 assert.deepEqual(page.replaced,[HREF+'?order=old']);assert.equal(page.pending[0].path,LIST+'?order=old');
}

// ---- the role control is decided by the whole filmography (the header), never by the loaded page --------------------------------------------
{
 const voiced=await opened([film('a',{roles:['director','actor'],characters:[{name:'William Munny',voice:false},{name:'Narrator',voice:true}]})]);
 assert.equal(voiced.root.querySelector('.person-film-roles').textContent,'Режиссёр, актёр · William Munny / Narrator · голос');
}
{
 const roles=page=>page.panel.querySelector('div[data-person-roles]');
 const both=await opened([film('a',{roles:['actor']})],{next:'c1'});
 assert.equal(roles(both).hidden,false,'a loaded page with one role does not hide the control');
 // A stale role of a single-role Person is dropped before any film is asked, so it cannot empty the list.
 const page=open();page.show(HREF+'?role=director&status=watched');
 assert.equal(page.pending.length,1,'a role from the address waits for the header');
 await page.answer(API,{...found,person:{...found.person,roles:['actor']}});
 assert.equal(roles(page).hidden,true);assert.deepEqual(page.replaced,[HREF+'?status=watched']);
 assert.deepEqual(page.pending.map(item=>item.path),[LIST+'?status=watched']);
 const two=open();two.show(HREF+'?role=director');
 await two.answer(API,found);assert.deepEqual(two.pending.map(item=>item.path),[LIST+'?role=director']);
}

// ---- «К списку» and director links --------------------------------------------------------------------------------------------------------
{
 const page=await opened([film('a',{directors:['Один','Два'],directorIds:['person:director/1']})]);
 const back=page.root.querySelector('a[data-person-back]');
 assert.equal(back.textContent,'К списку');assert.equal(back.getAttribute('href'),'/people');
 const links=page.root.querySelectorAll('a.credit-link');
 assert.deepEqual(links.map(link=>[link.textContent,link.getAttribute('href')]),[['Один','/person/person%3Adirector%2F1']]);
 assert.ok(page.root.querySelector('p.person-film-credits').textContent.startsWith('Реж. Один, Два'));
 page.Page.hide();assert.equal(page.panel.querySelector('section.person-filters').hidden,true);assert.equal(page.summary.hidden,true);
}

// ---- pages: every film, no repeat, years joined, typed failures ----------------------------------------------------------------------------
{
 const page=await opened([film('a',{year:2020}),film('b',{year:2019})],{next:'c1'});
 page.action('more').fire('click');page.action('more').fire('click');
 const live=page.pending.filter(item=>!item.signal.aborted);
 assert.deepEqual(live.map(item=>item.path),[LIST+'?cursor=c1']);
 page.pending.splice(0,page.pending.length,...live);
 await page.answer(/cursor=c1/,list([film('b',{year:2019}),film('c',{year:2019}),film('d',{year:null})],{programme:'incomplete',next:'c2'}));
 assert.deepEqual(page.films(),['film:a','film:b','film:c','film:d']);assert.deepEqual(page.years(),['2020','2019','Год неизвестен']);
 assert.equal(page.document.activeElement.dataset.filmId,'film:c','the keyboard continues at the first new film');
 assert.equal(page.part('programme').hidden,false,'one incomplete page makes the marks incomplete');
 page.action('more').fire('click');
 await page.answer(/cursor=c2/,failed('credits_unavailable'),{status:503});
 assert.equal(page.films().length,4);assert.match(page.text('tail'),/Показанные фильмы остаются/);
 page.action('retry').fire('click');
 await page.answer(/cursor=c2/,list([film('e',{year:null})]));
 assert.equal(page.films().length,5);assert.equal(page.action('more').hidden,true);assert.equal(page.text('tail'),'');
 assert.equal(page.text('status'),'Показано: 5 фильмов.');
}
{
 const page=await opened([film('a')],{next:'c1',programme:'incomplete'});
 page.action('more').fire('click');page.document.activeElement=null;
 await page.answer(/cursor=c1/,list([film('a')],{next:'c2'}));
 assert.equal(page.part('programme').hidden,false,'a later complete page does not complete an earlier one');
 assert.equal(page.document.activeElement,page.action('more'),'a page that adds nothing leaves the keyboard on the button');
 page.action('more').fire('click');page.document.activeElement=null;
 await page.answer(/cursor=c2/,list([]));
 assert.equal(page.document.activeElement.dataset.filmId,'film:a','without a button it is the last film');
}
{
 const page=await opened([],{next:'c1'});
 page.action('more').fire('click');page.document.activeElement=null;await page.answer(/cursor=c1/,list([]));
 assert.equal(page.document.activeElement,page.part('heading'));
}
for(const reason of ['person_cursor_stale','person_cursor_invalid']){
 const page=await opened([film('a')],{next:'c1'});
 page.action('more').fire('click');
 await page.answer(/cursor=c1/,reason==='person_cursor_stale'?fixture('filmography-stale'):failed(reason,undefined,'invalid'));
 assert.deepEqual(page.pending.map(item=>item.path),[LIST],'the list restarts from its first page');
 await page.answer(LIST,list([film('z')]));
 assert.deepEqual(page.films(),['film:z']);assert.match(page.text('status'),/изменился и загружен заново/);
}
{
 const page=open();page.show(HREF+'?programme=1');
 await page.answer(API,found);await page.answer(/filmography/,failed('programme_unavailable'),{status:503});
 assert.equal(page.text('name'),'Анна Пример','the header stays');assert.match(page.text('status'),/не загрузилась/);
 assert.equal(page.action('retry').hidden,false);assert.equal(page.action('reset').hidden,false);
 page.action('retry').fire('click');
 await page.answer(LIST+'?programme=1',list([],{programme:'incomplete',next:'c1'}));
 assert.match(page.text('status'),/список не закончен/,'an empty page with a continuation is not an empty result');assert.equal(page.action('more').hidden,false);
}

// ---- leaving and coming back -----------------------------------------------------------------------------------------------------------------
{
 const page=await opened([film('a')],{next:'c1'});
 page.action('more').fire('click');await page.answer(/cursor=c1/,list([film('b')]));
 page.window.scrollTo(0,700);page.window.scrollY=5;page.Page.hide();page.root.innerHTML='';page.window.scrollY=0;
 page.show(HREF,'pop');
 assert.equal(page.pending.length,0,'Back reads nothing');assert.deepEqual(page.films(),['film:a','film:b']);
 assert.equal(page.window.scrollY,700);assert.equal(page.document.activeElement.dataset.filmId,'film:b');
 page.Page.hide();page.show(HREF,'push');
 assert.equal(page.pending.length,2,'a new visit reads again');
 page.Page.hide();
 assert.ok(page.pending.every(item=>item.signal.aborted));
 page.show('/person/person%3Aactor%2F2','push');
 await page.answer(API,found);await page.answer(LIST,list([film('late')]));
 assert.equal(page.text('name'),'Человек','an answer of the left page is dropped');
 page.Page.hide();page.Page.hide();
 page.show('/person/person%3Aactor%2F2','pop');
 assert.equal(page.pending.filter(item=>!item.signal.aborted).length,2,'an unfinished page is not remembered');
}
{
 const page=await opened([film('a')]);
 const image=page.root.querySelector('li').querySelector('img');
 image.fire('error');
 assert.equal(page.root.querySelector('li').querySelector('img'),null);assert.match(page.root.querySelector('li').textContent,/Нет постера/);
 page.Page.hide();page.show(HREF);
 page.filter('watchlist').fire('click');
 assert.equal(page.replaced.length,1,'one set of listeners per root');
}

// ---- statistics blocks (AIR-1020) -------------------------------------------------------------------------------------------------------
const statsBody=(change={})=>({...fixture('stats-ok'),personId:ID,...change}),toWatchBody=(change={})=>({...fixture('to-watch-ok'),personId:ID,...change});
async function withStats(stats,toWatch){
 const page=open();page.show(HREF);
 await page.answer(API,found);await page.answer(LIST,list([film('a')]));
 assert.deepEqual(page.blocks.map(item=>item.path),[API+'/stats',API+'/to-watch'],'two separate reads once the Person is known');
 await page.answer(/stats$/,stats,{check:!(stats instanceof Error)});await page.answer(/to-watch$/,toWatch,{check:!(toWatch instanceof Error)});
 return page;
}
{
 const page=await withStats(statsBody(),toWatchBody());
 assert.match(page.text('counters'),/Просмотрено 16 из 29 · 55%13 без отметки о просмотре/);
 assert.equal(page.part('counters').querySelector('div.person-bar').getAttribute('aria-valuenow'),'16');
 assert.match(page.text('stats'),/Моя средняя оценка4,1 ★по 16 оценкамЛучший: Лучший пример · 5,0Худший: Худший пример и ещё 2 · 3,0/);
 assert.equal(page.part('stats').querySelectorAll('li').length,10);
 assert.deepEqual(page.part('stats').querySelectorAll('a.film-open').map(link=>link.getAttribute('href')),['/film/tmdb:11','/film/l5']);
 assert.match(page.text('towatch'),/Можно досмотреть: 6 фильмов в программеПервый, Второй, Третий и ещё 3Показать/);
 page.filter('role','actor').fire('click');page.filter('watchlist').fire('click');
 page.action('towatch').fire('click');
 assert.equal(page.replaced.at(-1),HREF+'?status=unmarked&programme=1','the button sets exactly the counted set');
 assert.equal(page.pending.at(-1).path,LIST+'?status=unmarked&programme=1');
 await page.answer(LIST+'?status=unmarked&programme=1',list([film('a')]));
 page.Page.hide();page.show(HREF+'?status=unmarked&programme=1','pop');
 assert.deepEqual([page.blocks.length,page.pending.filter(item=>!item.signal.aborted).length],[0,0],'Back keeps the statistics without reading them again');
 assert.match(page.text('towatch'),/Можно досмотреть: 6/);
}
{
 const none={count:0,average:null,unread:0,histogram:Array(10).fill(0),best:null,worst:null};
 const page=await withStats(statsBody({watched:{films:3,watched:0,uncertain:0},ratings:none}),toWatchBody({count:0,films:[]}));
 assert.equal(page.text('stats'),'','no ratings, no rating blocks');assert.equal(page.text('towatch'),'');
 assert.match(page.text('counters'),/Просмотрено 0 из 3 · 0%/);
}
{
 const page=await withStats(statsBody({watched:{films:3,watched:0,uncertain:2},ratings:{count:0,average:null,unread:2,histogram:Array(10).fill(0),best:null,worst:null}}),toWatchBody({count:0,films:[],programme:{state:'incomplete'}}));
 assert.equal(page.text('counters'),'Фильмов в каталоге: 3 · Просмотрено: нет полных данных','incomplete coverage is never a zero');
 assert.equal(page.text('stats'),'Мои оценки: нет полных данных');assert.equal(page.text('towatch'),'Можно досмотреть: программа: данные неполные.');
}
{
 const page=await withStats(statsBody({watched:{films:4,watched:1,uncertain:2}}),toWatchBody({count:1,films:[toWatchBody().films[0]],uncertain:1,programme:{state:'incomplete'}}));
 assert.match(page.text('counters'),/^Просмотрено не меньше 1 из 43 без отметки о просмотре, из них у 2 данные неполные$/);
 assert.match(page.text('towatch'),/не меньше 1 фильм в программеПервыйУ 1 из них данные о просмотре неполные\. Программа: данные неполные\./);
}
{
 const page=await withStats(new Error('offline'),new Error('offline'));
 assert.equal(page.text('counters'),'Фильмов в каталоге: 12 · Просмотрено: нет данных');
 assert.equal(page.text('stats'),'Мои оценки: нет данных');assert.equal(page.text('towatch'),'Можно досмотреть: нет данных');
}

// ---- the parts outside this module that it relies on ----------------------------------------------------------------------------------------
// Every way out of a Person screen: a browser stores the scroll of the entry it leaves at pushState, and closing the screen moves the page.
{
 const app=read('public/app.js'),cut=(from,to)=>{const start=app.indexOf(from),end=app.indexOf(to,start);assert.ok(start>0&&end>start,from);return app.slice(start,end);};
 const code=[cut('function openEventsScreen(','function filmHref(id){'),cut('function showHome(','const FILM_STATUS_TEXT='),cut('function openFilm(id){','function plainFilmActivation(')].join('\n');
 for(const start of ['/people','/person/x'])for(const leave of ['openFilm("film:l5")','openEventsScreen({})','showHome("/")','openPersonRoute("/person/y")']){
  const location={href:'https://iptv.test/'},stored=[];
  const window={location,scrollY:0,scrollTo:(x,y)=>{window.scrollY=y;},history:{state:null,pushState:(state,_,url)=>{stored.push(window.scrollY);location.href=new URL(url,location.href).href;}}};
  const context=vm.createContext({window,URL,document:{documentElement:{classList:{toggle(){}}}},$:()=>null});
  vm.runInContext(read('public/return-home.js')+`
var personScreen=null,eventsScreen=false,filmScreen=null,filmReturnId=null,eventsTrigger=null,movieScrollY=0,state={},catalogSearch=null;const filmScrollById=new Map();
const path=()=>new URL(window.location.href).pathname,onHomeScreen=()=>path()==='/',homeTarget=()=>'/',eventsRequested=()=>path()==='/events',filmRouteId=id=>id,filmIdFromLocation=href=>{const match=new URL(href??window.location.href).pathname.match(/^\\/film\\/(.+)$/);return match&&decodeURIComponent(match[1]);};
function fromStartScreen(){return onHomeScreen();}function originTarget(){return homeTarget();}function saveGuide(){}function applyGuideScreen(){}function guideRequested(){return false;}
function syncReturnLink(){}function refreshReturnLinks(){}function applyFilmScreen(id){filmScreen=id;window.scrollTo(0,0);}function applyEventsScreen(on){eventsScreen=on;window.scrollTo(0,0);}
function filmFiltersChanged(){return false;}function readUrlState(){return {};}function filterStateKey(){return '';}function focusFilmReturn(){}function filmHref(id){return '/film/'+encodeURIComponent(id);}
`+code,context);
  vm.runInContext(`openPersonRoute(${JSON.stringify(start)})`,context);window.scrollY=640;stored.length=0;
  vm.runInContext(leave,context);
  assert.deepEqual(stored,[640],start+' → '+leave+' keeps the scroll of the left entry');
 }
}
// AIR-1204: the remembered state is shared by all Persons, so a role one Person cannot have stays remembered until the owner changes it or resets.
{
 const store=new Map([['iptv.filters.person','role=director']]);
 const storage={getItem:key=>store.get(key)??null,setItem:(key,value)=>store.set(key,value),removeItem:key=>store.delete(key)};
 const page=open(storage);
 page.show(HREF);
 await page.answer(API,{...found,person:{...found.person,roles:['actor']}});
 page.filter('watchlist').fire('click');
 assert.equal(store.get('iptv.filters.person'),'role=director&watchlist=1');
 page.panel.querySelector('[data-person-reset]').fire('click');
 assert.equal(store.has('iptv.filters.person'),false);
}
const css=read('public/person-page.css');
assert.match(css,/\.person-film-poster\{[^}]*width:64px;height:96px/);
assert.match(css,/\.person-card-stat a\.film-open::after\{content:none\}/,'a title inside a statistics card does not cover the page');
assert.doesNotMatch(read('public/person-page.js'),/localStorage|sessionStorage|setInterval|method:/,'reads only, no storage');
console.log('Person page: header, filmography, filters, pages, redirect, typed states, late answers, Back');
