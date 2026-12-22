// ADR 0271 decision 3: the `/person/<id>` screen (AIR-999): header, counters and the complete reverse filmography of one canonical Person.
// The contract with app.js is the one described in person-catalog.js; `context.personId` is the decoded id, or null for a malformed segment.
// Reads only, shapes in docs/reference/api/catalog.md («Frozen response shapes»):
//   GET /api/catalog/person/<id>              header; the page-level states come from its typed verdict only
//   GET /api/catalog/person/<id>/filmography  role, status, watchlist=1, programme=1, order=old, cursor
// Rules: only a typed `absent` or `invalid` verdict says that the Person does not exist, everything else unreadable is «временно недоступно»;
// an unknown fact is «нет данных», never 0 and never «не просмотрено»; the order and the filters are the server's, `next` is the only
// continuation. Two run counters (page, films) drop every answer that a newer action has outdated.
const PersonPage=(()=>{
 const PATH='/api/catalog/person/',ROLES=['actor','director'],STATUSES=['watched','unmarked'],REMEMBERED_MAX=20;
 const ROLE_TEXT={actor:'Актёр',director:'Режиссёр'},NO_DATA='нет данных',PROGRAMME_TEXT={archive:'Архив',soon:'Скоро'};
 const esc=PersonCard.escape;
 const text=value=>typeof value==='string'?value.trim():'';
 const oneOf=(value,list)=>list.includes(value)?value:'';

 // ---- URL state and requests --------------------------------------------------------------------------------------------------------
 function readFilters(search){
  const params=new URLSearchParams(search);
  return {role:oneOf(params.get('role'),ROLES),status:oneOf(params.get('status'),STATUSES),watchlist:params.get('watchlist')==='1',programme:params.get('programme')==='1',order:params.get('order')==='old'?'old':'new'};
 }
 // The page and the API use the same names; a default is not written.
 function query(filters,cursor){
  const params=new URLSearchParams();
  if(filters.role)params.set('role',filters.role);
  if(filters.status)params.set('status',filters.status);
  for(const name of ['watchlist','programme'])if(filters[name])params.set(name,'1');
  if(filters.order==='old')params.set('order','old');
  if(cursor)params.set('cursor',cursor);
  const value=params.toString();
  return value?'?'+value:'';
 }
 const isFiltered=filters=>!!(filters.role||filters.status||filters.watchlist||filters.programme);
 const pageHref=(personId,filters)=>PersonCard.href(personId)+query(filters);
 const detailPath=personId=>PATH+encodeURIComponent(personId);
 const filmographyPath=(personId,filters,cursor)=>detailPath(personId)+'/filmography'+query(filters,cursor);
 // The typed body, or null for anything else (a network fault, a page instead of JSON, another contract).
 async function read(path,contract,signal){
  try{
   const response=await fetch(path,{headers:{Accept:'application/json'},signal}),body=await response.json();
   return body?.contract===contract?body:null;
  }catch{return null;}
 }
 const answered=body=>body?.verdict==='found'||body?.verdict==='redirected';

 // ---- markup of one film ------------------------------------------------------------------------------------------------------------
 function titleView(film){
  const original=text(film.originalTitle);
  if(film.titleState==='title_conflict')return {text:'Название не согласовано',note:'несколько вариантов владельца'};
  if(film.titleState==='unavailable')return {text:'Название недоступно',note:'не удалось прочитать'};
  if(film.titleState==='title_missing')return original?{text:original,note:'оригинальное название'}:{text:'Без названия',note:''};
  return {text:text(film.title)||original||'Без названия',note:''};
 }
 function watchedText(watched){
  const mark={watched:'Просмотрен',unmarked:'Без отметки о просмотре'}[watched?.mark];
  if(!mark||watched.mark==='unmarked'&&watched.coverage==='unavailable')return 'Просмотр: '+NO_DATA;
  return mark+({complete:'',conflict:' · данные расходятся'}[watched.coverage]??' · данные неполные');
 }
 // The absence of a rating is a fact only under complete personal coverage: an unread or conflicting rating is also `none`.
 function ratingText(rating,coverage){
  if(rating?.state==='rated'&&Number.isFinite(rating.value))return rating.value.toFixed(1);
  return rating?.state==='none'&&coverage==='complete'?'нет оценки':NO_DATA;
 }
 // The freshness rule of the other film cards: a stale prediction keeps its number, loses its chance and says that it waits.
 function predictionView(prediction){
  const state=prediction?.state,value=prediction?.predictedRating,chance=prediction?.probability4Plus;
  if(state==='none')return {text:'нет прогноза',note:''};
  if(state!=='current'&&state!=='stale'||!Number.isFinite(value))return {text:NO_DATA,note:''};
  return {text:value.toFixed(1),note:state==='stale'?'ожидает пересчёта':Number.isFinite(chance)&&chance>=0&&chance<=1?Math.round(chance*100)+'% на 4.0+':''};
 }
 function filmHTML(film){
  const title=titleView(film),original=text(film.originalTitle),href=CatalogSearch.filmLink(film.filmId),poster=CatalogSearch.posterSrc(film.poster);
  const label=`<span>${esc(title.text)}</span>${title.note?`<span class="title-note">${esc(title.note)}</span>`:''}`;
  const roles=film.roles.map(role=>ROLE_TEXT[role]).filter(Boolean).map((role,index)=>index?role.toLowerCase():role).join(', ');
  const tag=(value,kind='')=>`<span class="catalog-tag${kind}">${esc(value)}</span>`;
  const programme=PROGRAMME_TEXT[film.programme],prediction=predictionView(film.prediction);
  const tags=[programme?`<span class="catalog-tag person-film-now" title="В текущей программе">${programme}</span>`:'',tag(watchedText(film.watched)),
   film.watchlist===true?tag('В Watchlist',' catalog-tag-watchlist'):film.watchlist===false?'':tag('Watchlist: '+NO_DATA)].join('');
  return `<li class="person-film"><span class="person-film-poster"><span class="person-film-poster-empty">Нет постера</span>${poster?`<img src="${esc(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`:''}</span>`
   +`<div class="person-film-info"><h4>${href?`<a class="film-open" href="${esc(href)}" data-film-id="${esc(film.filmId)}">${label}</a>`:label}</h4>`
   +`<p class="person-film-meta">${[title.text===original?'':original,Number.isInteger(film.year)?String(film.year):''].filter(Boolean).map(esc).join(' · ')}</p>`
   +`<p class="person-film-roles">${esc(roles)}</p><p class="person-film-tags">${tags}</p></div>`
   +`<dl class="person-film-scores"><div><dt>Моя оценка</dt><dd>${esc(ratingText(film.rating,film.watched?.coverage))}</dd></div><div><dt>Прогноз</dt><dd>${esc(prediction.text)}${prediction.note?` <small>${esc(prediction.note)}</small>`:''}</dd></div></dl></li>`;
 }
 // The server orders the films (without a year last, in both directions); the pages are only grouped by year here.
 function filmsHTML(films){
  const groups=new Map();
  for(const film of films){const year=Number.isInteger(film.year)?film.year:null;if(!groups.has(year))groups.set(year,[]);groups.get(year).push(film);}
  return [...groups].map(([year,list])=>`<section class="person-year"><h3>${year??'Год неизвестен'}</h3><ul class="person-films">${list.map(filmHTML).join('')}</ul></section>`).join('');
 }

 // ---- the page ------------------------------------------------------------------------------------------------------------------------
 const chip=(name,value,label)=>`<button type="button" class="search-scope" data-person-filter="${name}" data-value="${value}" aria-pressed="false">${label}</button>`;
 const SHELL=`<p class="person-back"><a href="/people" data-person-link>Все персоналии</a></p>
<div class="person-header"><div class="person-header-portrait" data-person-part="portrait"></div><div class="person-header-copy"><h1 id="person-title" tabindex="-1" data-person-part="name"></h1><p class="person-original" data-person-part="original"></p><p data-person-part="roles"></p><p data-person-part="counters"></p><div data-person-part="attribution"></div>
<p role="status" data-person-part="state"></p><div class="catalog-actions"><button type="button" class="catalog-button" data-person-action="reload" hidden>Повторить</button></div></div></div>
<section class="person-filmography" data-person-part="filmography" aria-labelledby="person-filmography-title"><h2 id="person-filmography-title" tabindex="-1" data-person-part="heading">Фильмография</h2>
<div class="search-scopes" role="group" aria-label="Роль">${chip('role','','Все роли')}${ROLES.map(role=>chip('role',role,ROLE_TEXT[role])).join('')}</div>
<div class="search-scopes" role="group" aria-label="Просмотр">${chip('status','','Все')}${chip('status','watched','Просмотренные')}${chip('status','unmarked','Без отметки о просмотре')}</div>
<div class="search-scopes" role="group" aria-label="Наличие">${chip('watchlist','1','В Watchlist')}${chip('programme','1','В программе (Архив и Скоро)')}</div>
<p class="catalog-sort"><label for="person-order">Порядок</label> <select id="person-order" data-person-part="order"><option value="new">Сначала новые</option><option value="old">Сначала старые</option></select></p>
<p class="catalog-status" role="status" data-person-part="status"></p><p class="person-warning" data-person-part="programme" hidden>Программа: данные неполные. Отсутствие отметки «Архив» или «Скоро» не значит, что фильма нет в программе.</p>
<div data-person-part="films"></div><p class="person-tail" role="status" data-person-part="tail"></p>
<div class="catalog-actions"><button type="button" class="catalog-button" data-person-action="more" hidden>Показать ещё</button><button type="button" class="catalog-button" data-person-action="retry" hidden>Повторить</button><button type="button" class="catalog-button" data-person-action="reset" hidden>Сбросить фильтры</button></div></section>`;
 const SKELETON='<div class="person-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>';
 const STATE={
  loading:['Персоналия','Загружаем сведения…'],
  absent:['Персона не найдена','Такой персоны в каталоге нет.'],
  invalid:['Персона не найдена','Неверная ссылка: такой персоны в каталоге нет.'],
  unavailable:['Персона временно недоступна','Сведения сейчас не удалось прочитать. Это не значит, что такой персоны нет.']
 };

 let model=null;
 const bound=new WeakSet(),remembered=new Map();
 const part=name=>model.root.querySelector(`[data-person-part="${name}"]`);
 const action=name=>model.root.querySelector(`[data-person-action="${name}"]`);
 const noFilms=()=>({films:[],next:null,incomplete:false,loaded:false});

 function paintHeader(){
  const {state,person}=model,found=state==='found',name=found?PersonCard.name(person):STATE[state][0],original=found?text(person.originalName):'';
  const count=value=>Number.isInteger(value)&&value>=0?String(value):NO_DATA;
  part('portrait').innerHTML=PersonCard.portrait(found?person.portrait:null);
  part('portrait').hidden=!found&&state!=='loading';
  part('name').textContent=name;
  part('original').textContent=original===name?'':original;
  part('roles').textContent=found?person.roles.map(role=>ROLE_TEXT[role]).filter(Boolean).join(' · '):'';
  part('counters').textContent=found?`Фильмов в каталоге: ${count(person.counters?.films)} · Просмотрено: ${count(person.counters?.watched)}`:'';
  part('attribution').innerHTML=found?PersonCard.attribution(person.portrait):'';
  part('state').textContent=found?'':STATE[state][1];
  action('reload').hidden=state!=='unavailable';
  part('filmography').hidden=!found&&state!=='loading';
 }
 function paintFilters(){
  for(const button of model.root.querySelectorAll('[data-person-filter]')){
   const value=model.filters[button.dataset.personFilter];
   button.setAttribute('aria-pressed',String(typeof value==='boolean'?value:value===button.dataset.value));
  }
  part('order').value=model.filters.order;
 }
 function statusText(){
  const {list,loading,failure,filters}=model,shown=list.films.length;
  if(loading==='first')return shown?'Обновляем список…':'Загружаем фильмографию…';
  if(failure==='first')return 'Фильмография не загрузилась. Это не значит, что фильмов нет.';
  if(shown)return `Показано: ${shown} ${CatalogSearch.filmWord(shown)}.${list.next?' Есть ещё.':''}`;
  if(list.next)return 'На этой странице фильмов нет, список не закончен.';
  return isFiltered(filters)?'Нет фильмов с такими условиями.':'В каталоге пока нет фильмов этой персоны.';
 }
 function paintStatus(){
  const {list,loading,failure,filters}=model,status=part('status');
  status.textContent=[model.notice,statusText()].filter(Boolean).join(' ');
  status.dataset.phase=failure==='first'?'failed':'ready';
  // The continuation speaks at the end of the list, next to its button.
  part('tail').textContent=loading==='more'?'Загружаем продолжение…':failure==='more'?'Продолжение не загрузилось. Показанные фильмы остаются.':'';
  part('films').setAttribute('aria-busy',String(!!loading));
  part('programme').hidden=!(list.loaded&&list.incomplete);
  action('more').hidden=!!loading||!!failure||!list.next;
  action('retry').hidden=!!loading||!failure;
  action('reset').hidden=!!loading||!isFiltered(filters)||!(failure==='first'||!failure&&!list.films.length&&!list.next);
 }
 function paintFilms(){
  part('films').innerHTML=model.list.films.length?filmsHTML(model.list.films):model.loading?SKELETON:'';
  paintStatus();
 }

 // ---- loading -------------------------------------------------------------------------------------------------------------------------
 // Resolves to true when the Person is shown, so that the films wait for the id they belong to.
 async function loadHeader(current,page){
  const body=await read(detailPath(current.personId),'person-detail/1',current.pageAbort.signal);
  if(model!==current||page!==current.page)return false;
  if(answered(body)&&Array.isArray(body.person?.roles)&&text(body.personId)&&PersonCard.href(body.personId)){
   current.state='found';current.person=body.person;
   if(body.personId!==current.personId){current.personId=body.personId;current.context.replace(pageHref(current.personId,current.filters));}
  }else current.state=body?.verdict==='absent'||body?.verdict==='invalid'?body.verdict:'unavailable';
  paintHeader();
  return current.state==='found';
 }
 function loadPage(){
  const page=++model.page;
  model.pageAbort?.abort();model.pageAbort=new AbortController();
  model.state='loading';model.person=null;model.list=noFilms();
  paintHeader();
  model.header=loadHeader(model,page);
  return loadFilms();
 }
 // `more` continues from `next`; anything else replaces the list, whose old rows stay (dimmed) until the answer.
 async function loadFilms({more=false,notice=''}={}){
  const current=model,run=++current.run,cursor=more?current.list.next:null;
  current.filmsAbort?.abort();current.filmsAbort=new AbortController();
  current.loading=more?'more':'first';current.failure='';current.notice=notice;
  if(current.list.films.length)paintStatus();else paintFilms();
  const [body,found]=await Promise.all([read(filmographyPath(current.personId,current.filters,cursor),'person-filmography/1',current.filmsAbort.signal),current.header]);
  if(model!==current||run!==current.run)return;
  current.loading='';
  if(!found)return;
  if(cursor&&(body?.reason==='person_cursor_stale'||body?.reason==='person_cursor_invalid')){
   await loadFilms({notice:'Список фильмов изменился и загружен заново.'});
   if(model===current&&!current.loading)part('heading').focus();
   return;
  }
  const usable=answered(body)&&Array.isArray(body.films)&&body.films.every(film=>text(film?.filmId)&&Array.isArray(film.roles));
  // The Person was merged between the two reads: read the page again, once.
  if(usable&&body.personId!==current.personId&&!current.moved){current.moved=true;if(more)part('heading').focus();return loadPage();}
  if(!usable||body.personId!==current.personId){
   current.failure=more?'more':'first';current.moved=false;
   if(more){paintStatus();action('retry').focus({preventScroll:true});}else{current.list=noFilms();paintFilms();}
   return;
  }
  const films=more?[...current.list.films]:[],seen=new Set(films.map(film=>film.filmId)),added=body.films.filter(film=>!seen.has(film.filmId)&&seen.add(film.filmId));
  current.list={films:[...films,...added],next:text(body.next)||null,incomplete:more&&current.list.incomplete||body.programme?.state!=='complete',loaded:true};
  paintFilms();
  // The pressed button was hidden while loading. A page that adds no film leaves the keyboard on the button, or on the last film without one.
  if(more&&!focusFilm(added[0]?.filmId)){
   const target=current.list.next?action('more'):[...current.root.querySelectorAll('a.film-open')].at(-1)||part('heading');
   target.focus({preventScroll:true});
  }
 }
 function focusFilm(filmId){
  const link=filmId&&[...model.root.querySelectorAll('a.film-open')].find(item=>item.dataset.filmId===filmId);
  link?.focus({preventScroll:true});
  return !!link;
 }
 function setFilters(change){
  model.filters={...model.filters,...change};
  model.context.replace(pageHref(model.personId,model.filters));
  paintFilters();
  loadFilms();
 }

 // ---- events: one delegated set per root ------------------------------------------------------------------------------------------------
 function onClick(event){
  if(!model)return;
  const filter=event.target.closest?.('[data-person-filter]'),button=event.target.closest?.('[data-person-action]');
  if(filter){
   const name=filter.dataset.personFilter,toggle=typeof model.filters[name]==='boolean',value=toggle?!model.filters[name]:filter.dataset.value;
   if(value!==model.filters[name])setFilters({[name]:value});
  }else if(button){
   const name=button.dataset.personAction;
   if(name==='reset'){setFilters({role:'',status:'',watchlist:false,programme:false});part('heading').focus();}
   else if(name==='reload'){loadPage();part('name').focus();}
   else if(name==='more'||model.failure==='more')loadFilms({more:true});
   else{loadFilms();part('heading').focus();}
  }
 }
 function onChange(event){if(model&&event.target===part('order'))setFilters({order:event.target.value==='old'?'old':'new'});}
 // Followed while the page is shown: on Back a browser may already have moved the page when hide() runs.
 function onScroll(){model.scroll=window.scrollY||0;}
 // `error` does not bubble. The placeholder of the same box stays.
 function onImageError(event){const image=event.target;if(image?.parentElement?.classList?.contains('person-film-poster'))image.remove();}

 function show(root,context){
  if(!root)return;
  if(!bound.has(root)){
   bound.add(root);
   root.addEventListener('click',onClick);root.addEventListener('change',onChange);root.addEventListener('error',onImageError,true);
  }
  const personId=text(context.personId)?context.personId:null,filters=readFilters(context.url.search);
  const memory=context.navigation==='pop'&&personId!==null?remembered.get(pageHref(personId,filters)):null;
  model={root,context,personId,filters,state:'loading',person:null,list:noFilms(),loading:'',failure:'',notice:'',moved:false,page:0,run:0,scroll:0};
  root.innerHTML=SHELL;
  window.addEventListener('scroll',onScroll,{passive:true});
  paintFilters();
  if(memory){
   Object.assign(model,{state:'found',person:memory.person,list:memory.list,header:Promise.resolve(true)});
   paintHeader();paintFilms();
   if(!focusFilm(memory.focus))part('name').focus({preventScroll:true});
   model.scroll=memory.scroll;window.scrollTo(0,memory.scroll);
   return;
  }
  if(personId===null){model.state='invalid';paintHeader();}else loadPage();
  part('name').focus({preventScroll:true});
 }
 // Only a page that has shown its films is remembered; an unfinished or failed one is read again.
 function hide(){
  if(!model)return;
  if(model.state==='found'&&model.list.loaded&&model.loading!=='first'){
   const key=pageHref(model.personId,model.filters),active=document.activeElement;
   remembered.delete(key);
   remembered.set(key,{person:model.person,list:model.list,scroll:model.scroll,focus:model.root.contains(active)?active.dataset?.filmId:undefined});
   if(remembered.size>REMEMBERED_MAX)remembered.delete(remembered.keys().next().value);
  }
  model.pageAbort?.abort();model.filmsAbort?.abort();window.removeEventListener('scroll',onScroll);
  model=null;
 }
 return {show,hide,readFilters,query,titleView,watchedText,ratingText,predictionView,filmHTML,filmsHTML};
})();
