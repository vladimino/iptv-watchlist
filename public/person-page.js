// ADR 0271 decision 3: the `/person/<id>` screen (AIR-999): header, counters and the complete reverse filmography of one canonical Person.
// The contract with app.js is the one described in person-catalog.js; `context.personId` is the decoded id, or null for a malformed segment.
// Reads only, shapes in docs/reference/api/catalog.md («Frozen response shapes»):
//   GET /api/catalog/person/<id>              header; the page-level states come from its typed verdict only
//   GET /api/catalog/person/<id>/filmography  role, status, watchlist=1, programme=1, anticipated=1, started=1, genre, min_prediction, order=old|rating|title, cursor
//   GET /api/catalog/person/<id>/stats        progress and my ratings over the whole filmography
//   GET /api/catalog/person/<id>/to-watch     unmarked films of the current programme (slow, so on its own)
// Rules: only a typed `absent` or `invalid` verdict says that the Person does not exist, everything else unreadable is «временно недоступно»;
// an unknown fact is «нет данных», never 0 and never «не просмотрено»; the order and the filters are the server's, `next` is the only
// continuation. Two run counters (page, films) drop every answer that a newer action has outdated.
const PersonPage=(()=>{
 const PATH='/api/catalog/person/',ROLES=['actor','director'],STATUSES=['watched','unmarked'],ORDERS=['old','rating','title'],PREDICTIONS=['3.5','4','4.5'],REMEMBERED_MAX=20;
 const FLAGS=['watchlist','programme','anticipated','started'];
 const NO_DATA='нет данных';
 const esc=PersonCard.escape;
 const text=value=>typeof value==='string'?value.trim():'';
 const oneOf=(value,list)=>list.includes(value)?value:'';

 // ---- URL state and requests --------------------------------------------------------------------------------------------------------
 function readFilters(search){
  const params=new URLSearchParams(search);
  return {role:oneOf(params.get('role'),ROLES),status:oneOf(params.get('status'),STATUSES),...Object.fromEntries(FLAGS.map(name=>[name,params.get(name)==='1'])),
   prediction:oneOf(params.get('min_prediction'),PREDICTIONS),genre:oneOf(params.get('genre'),CatalogSearch.GENRES),order:oneOf(params.get('order'),ORDERS)||'new'};
 }
 // The page and the API use the same names; a default is not written.
 function query(filters,cursor){
  const params=new URLSearchParams();
  if(filters.role)params.set('role',filters.role);
  if(filters.status)params.set('status',filters.status);
  for(const name of FLAGS)if(filters[name])params.set(name,'1');
  if(filters.prediction)params.set('min_prediction',filters.prediction);
  if(filters.genre)params.set('genre',filters.genre);
  if(filters.order&&filters.order!=='new')params.set('order',filters.order);
  if(cursor)params.set('cursor',cursor);
  const value=params.toString();
  return value?'?'+value:'';
 }
 const FILTER_NAMES=['role','status',...FLAGS,'prediction','genre'];
 const isFiltered=filters=>FILTER_NAMES.some(name=>!!filters[name]);
 // `path` is the address of the Person on screen: the one opened, then the canonical one the header names.
 const pageHref=(path,filters)=>path+query(filters);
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
 // AIR-1030. Only what is not certain is written: a watched Film is shown by its mark, and «not watched» under complete coverage is the default and says nothing.
 const doubt=coverage=>({partial:'данные неполные',conflict:'данные расходятся'})[coverage]??(coverage==='complete'?'':NO_DATA);
 const watchedMark=watched=>watched?.mark==='watched';
 // The absence of a rating is a fact only under complete personal coverage: an unread or conflicting rating is also `none`.
 function ratingView(rating,watched){
  if(rating?.state==='rated'&&Number.isFinite(rating.value))return {kind:'rated',value:rating.value};
  if(rating?.state==='none'&&watched?.coverage==='complete')return {kind:watchedMark(watched)?'none':'empty'};
  return {kind:'unknown'};
 }
 function noteText(watched,rating){
  const why=doubt(watched?.coverage),view=ratingView(rating,watched);
  if(!watchedMark(watched)){
   if(watched?.mark==='unmarked'&&!why)return view.kind==='unknown'?'Оценка: '+NO_DATA:'';
   return 'Просмотр: '+(watched?.mark==='unmarked'&&why?why:NO_DATA);
  }
  if(view.kind==='unknown')return 'Оценка: '+(why||NO_DATA);
  return why?'Просмотр: '+why:'';
 }
 const stars=value=>'★'.repeat(Math.floor(value))+(value%1?'½':'');
 function badgeHTML(rating,watched){
  const view=ratingView(rating,watched);
  if(view.kind==='rated'){
   const band=view.value>=4?'high':view.value>=3?'mid':'low';
   return `<div class="person-film-badge is-${band}" role="img" aria-label="Моя оценка ${decimal(view.value)} из 5"><b>${decimal(view.value)}</b><span>${stars(view.value)}</span></div>`;
  }
  return view.kind==='none'?'<div class="person-film-badge is-unrated"><b aria-hidden="true">✓</b><span>без оценки</span></div>':'';
 }
 // The freshness rule of the other film cards: a stale prediction keeps its number, loses its chance and says that it waits. Without a number nothing is shown.
 function predictionText(prediction){
  const state=prediction?.state,value=prediction?.predictedRating,chance=prediction?.probability4Plus;
  if(state!=='current'&&state!=='stale'||!Number.isFinite(value))return '';
  const note=state==='stale'?'ожидает пересчёта':Number.isFinite(chance)&&chance>=0&&chance<=1?Math.round(chance*100)+'% на 4.0+':'';
  return 'Прогноз '+decimal(value)+(note?' · '+note:'');
 }
 // The mark and target rules of the film cards (public/app.js letterboxdTarget), from the trusted claims the API sends.
 const letterboxdHTML=film=>typeof letterboxdLink==='function'?letterboxdLink({letterboxdLid:film.letterboxdLid,tmdbId:film.tmdbId,canonicalIdentity:film.tmdbId?'tmdb:'+film.tmdbId:''},{catalog:true}):'';
 // A director with a canonical Person id (`directorIds`, aligned with `directors`) is a link to the Person; without one the name is plain text (ADR 0271 decision 1).
 function directorHTML(name,personId,path){
  const href=text(personId)?PersonCard.href(personId,path):null;
  return href?`<a class="credit-link" data-person-link href="${esc(href)}">${esc(name)}</a>`:esc(name);
 }
 const creditsHTML=film=>[Array.isArray(film.directors)&&film.directors.length?'Реж. '+film.directors.map((name,index)=>directorHTML(name,film.directorIds?.[index],film.directorPaths?.[index])).join(', '):'',esc(Array.isArray(film.genres)?film.genres.join(', ').toLocaleLowerCase('ru'):'')].filter(Boolean).join(' · ');
 // ADR 0322: in the filmography and on /films the tag is only for a rare Film with a current or upcoming show (the programme mark of the answer).
 const rareHTML=film=>film?.rarity?.status==='rare'&&(film.programme==='archive'||film.programme==='soon')&&typeof rareTag==='function'?rareTag():'';
 function filmHTML(film,gender){
  const title=titleView(film),original=text(film.originalTitle),href=CatalogSearch.filmLink(film.filmId),poster=CatalogSearch.posterSrc(film.poster),watched=watchedMark(film.watched);
  const label=`<span>${esc(title.text)}</span>${title.note?`<span class="title-note">${esc(title.note)}</span>`:''}`;
  const roles=film.roles.map(role=>PersonCard.roleText(role,gender)).filter(Boolean).map((role,index)=>index?role.toLowerCase():role).join(', '),characters=PersonCard.characterLine(film);
  const programme={archive:'В архиве',soon:'Скоро'}[film.programme],note=noteText(film.watched,film.rating),prediction=predictionText(film.prediction);
  const tags=[programme?`<span class="catalog-tag person-film-now is-${film.programme}" title="В текущей программе">${programme}</span>`:'',
   rareHTML(film),
   film.watchlist===true?'<span class="catalog-tag person-film-listed">Watchlist</span>':film.watchlist===false?'':`<span class="person-film-note">Watchlist: ${NO_DATA}</span>`,
   note?`<span class="person-film-note">${esc(note)}</span>`:''].join('');
  return `<li class="person-film${watched?' is-watched':''}"><span class="person-film-poster"><span class="person-film-poster-empty">Нет постера</span>${poster?`<img src="${esc(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`:''}${watched?'<span class="person-film-seen">Просмотрен</span>':''}</span>`
   +`<div class="person-film-info"><h4>${href?`<a class="film-open" href="${esc(href)}" data-film-id="${esc(film.filmId)}">${label}</a>`:label}${letterboxdHTML(film)}</h4>`
   +`<p class="person-film-meta">${[title.text===original?'':original,Number.isInteger(film.year)?String(film.year):'',Number(film.runtime)>0?`${Math.round(film.runtime)} мин`:''].filter(Boolean).map(esc).join(' · ')}</p>`
   +`<p class="person-film-meta film-countries">${esc(typeof Countries==='undefined'?'':Countries.all(film.countries))}</p>`
   +`<p class="person-film-roles">${esc([roles,characters].filter(Boolean).join(' · '))}</p><p class="person-film-credits">${creditsHTML(film)}</p><p class="person-film-tags">${tags}</p></div>`
   +`<div class="person-film-mine">${badgeHTML(film.rating,film.watched)}${prediction?`<p class="person-film-prediction">${esc(prediction)}</p>`:''}</div></li>`;
 }
 // The server orders the films; the year orders are only grouped by year here, the others are one list.
 function filmsHTML(films,order='new',gender){
  const row=film=>filmHTML(film,gender);
  if(order==='rating'||order==='title')return `<ul class="person-films">${films.map(row).join('')}</ul>`;
  const groups=new Map();
  for(const film of films){const year=Number.isInteger(film.year)?film.year:null;if(!groups.has(year))groups.set(year,[]);groups.get(year).push(film);}
  return [...groups].map(([year,list])=>`<section class="person-year"><h3>${year??'Год неизвестен'}</h3><ul class="person-films">${list.map(row).join('')}</ul></section>`).join('');
 }

 // ---- statistics ----------------------------------------------------------------------------------------------------------------------
 // Every number is the server's, over the whole filmography. An unknown is said, never drawn as a zero.
 const plural=(n,one,few,many)=>{const a=n%100,b=n%10;return a>10&&a<15?many:b===1?one:b>1&&b<5?few:many;};
 const films=n=>plural(n,'фильм','фильма','фильмов');
 const decimal=value=>value.toFixed(1).replace('.',',');
 const percent=(part,whole)=>part===whole?100:part?Math.min(99,Math.max(1,Math.round(part*100/whole))):0;
 function progressHTML(watched){
  const total=watched?.films;
  if(!Number.isInteger(total))return `<p>Фильмов в каталоге: ${NO_DATA} · Просмотрено: ${NO_DATA}</p>`;
  const catalog=`Фильмов в каталоге: ${total}`,seen=watched.watched,unsure=watched.uncertain;
  if(!Number.isInteger(seen))return `<p>${catalog} · Просмотрено: ${NO_DATA}</p>`;
  if(!total)return `<p>${catalog}</p>`;
  if(!seen&&unsure)return `<p>${catalog} · Просмотрено: нет полных данных</p>`;
  const share=percent(seen,total),rest=total-seen;
  return `<p>Просмотрено ${unsure?'не меньше ':''}<strong>${seen} из ${total}</strong>${unsure?'':` · ${share}%`}</p>`
   +`<div class="person-bar" role="progressbar" aria-label="Просмотрено" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${seen}"><span style="width:${share}%"></span></div>`
   +(rest?`<p class="person-note">${rest} без отметки о просмотре${unsure?`, из них у ${unsure} данные неполные`:''}</p>`:'');
 }
 function filmName(film){
  const title=titleView(film),href=CatalogSearch.filmLink(film.filmId);
  return href?`<a class="film-open" href="${esc(href)}" data-film-id="${esc(film.filmId)}">${esc(title.text)}</a>`:`<span>${esc(title.text)}</span>`;
 }
 const extremeHTML=(label,item)=>`<p>${label}: ${filmName(item.film)}${item.more?` и ещё ${item.more}`:''} · ${decimal(item.value)}</p>`;
 function ratingsHTML(ratings){
  if(ratings===undefined)return '';
  const note=text=>`<p class="person-note">${text}</p>`;
  if(ratings===null)return note(`Мои оценки: ${NO_DATA}`);
  if(!ratings.count)return ratings.unread?note('Мои оценки: нет полных данных'):'';
  const {count,average,histogram,best,worst,unread}=ratings,top=Math.max(...histogram);
  const bars=histogram.map((n,index)=>{const step=String((index+1)/2).replace('.',',');return `<li aria-label="${step}: ${n}"><b>${n}</b><span class="person-hist-bar" style="height:${Math.round(n*64/top)}px"></span><span>${step}</span></li>`;}).join('');
  return `<div class="person-cards"><section class="person-card-stat"><h2>Моя средняя оценка</h2><p class="person-average">${decimal(average)} ★</p>`
   +note(`по ${count} ${plural(count,'оценке','оценкам','оценкам')}`)
   +(best.value===worst.value?extremeHTML('Лучший и худший',best):extremeHTML('Лучший',best)+extremeHTML('Худший',worst))
   +`</section><section class="person-card-stat"><h2>Мои оценки</h2><ul class="person-hist">${bars}</ul>`
   +(unread?note(`У ${unread} ${plural(unread,'фильма','фильмов','фильмов')} оценка неизвестна, в расчёт не входит.`):'')+'</section></div>';
 }
 function toWatchHTML(value){
  if(value===undefined)return '';
  if(value===null)return `<p class="person-note">Можно досмотреть: ${NO_DATA}</p>`;
  const {count,uncertain,films:first,programme}=value,complete=programme.state==='complete';
  if(!count)return complete?'':'<p class="person-note">Можно досмотреть: программа: данные неполные.</p>';
  const names=first.map(filmName).join(', ')+(count>first.length?` и ещё ${count-first.length}`:'');
  const notes=[uncertain?`У ${uncertain} из них данные о просмотре неполные.`:'',complete?'':'Программа: данные неполные.'].filter(Boolean).join(' ');
  return `<div class="person-card-stat person-towatch"><div><h2>Можно досмотреть: ${complete?'':'не меньше '}${count} ${films(count)} в программе</h2><p>${names}</p>${notes?`<p class="person-note">${notes}</p>`:''}</div>`
   +'<button type="button" class="catalog-button" data-person-action="towatch">Показать</button></div>';
 }

 // ---- the page ------------------------------------------------------------------------------------------------------------------------
 // The filters are static markup of index.html in the sidebar (context.filters), as on «Люди»: behind «Фильтры» on a phone, above the events.
 const SHELL=`<p class="person-back"><a href="/people" data-person-link data-person-back>К списку</a></p>
<div class="person-header"><div class="person-header-portrait" data-person-part="portrait"></div><div class="person-header-copy"><div class="person-title-row"><h1 id="person-title" tabindex="-1" data-person-part="name"></h1><span data-person-part="bell"></span></div><p class="person-original" data-person-part="original"></p><p data-person-part="roles"></p><div data-person-part="counters"></div><div data-person-part="attribution"></div>
<p role="status" data-person-part="state"></p><div class="catalog-actions"><button type="button" class="catalog-button" data-person-action="reload" hidden>Повторить</button></div></div></div>
<div data-person-part="stats"></div>
<div data-person-part="towatch"></div>
<section class="person-filmography" data-person-part="filmography" aria-labelledby="person-filmography-title"><h2 id="person-filmography-title" tabindex="-1" data-person-part="heading">Фильмография</h2>
<p class="catalog-sort"><label for="person-order">Порядок</label> <select id="person-order" data-person-part="order"><option value="new">Сначала новые</option><option value="old">Сначала старые</option><option value="rating">По моей оценке</option><option value="title">По названию</option></select></p>
<p class="catalog-status" role="status" data-person-part="status"></p><p class="person-warning" data-person-part="programme" hidden>Программа: данные неполные. Отсутствие отметки «Архив» или «Скоро» не значит, что фильма нет в программе.</p>
<p class="person-warning" data-person-part="predictions" hidden>Прогноз: данные неполные. Фильмы с непрочитанным прогнозом не показаны.</p>
<div data-person-part="films"></div><p class="person-tail" role="status" data-person-part="tail"></p>
<div class="catalog-actions"><button type="button" class="catalog-button" data-person-action="more" hidden>Показать ещё</button><button type="button" class="catalog-button" data-person-action="retry" hidden>Повторить</button><button type="button" class="catalog-button" data-person-action="reset" hidden>Сбросить фильтры</button></div></section>`;
 const SKELETON='<div class="person-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>';
 const STATE={
  loading:['Человек','Загружаем сведения…'],
  absent:['Персона не найдена','Такой персоны в каталоге нет.'],
  invalid:['Персона не найдена','Неверная ссылка: такой персоны в каталоге нет.'],
  unavailable:['Персона временно недоступна','Сведения сейчас не удалось прочитать. Это не значит, что такой персоны нет.']
 };

 let model=null;
 const bound=new WeakSet(),remembered=new Map();
 const part=name=>model.root.querySelector(`[data-person-part="${name}"]`);
 const action=name=>model.root.querySelector(`[data-person-action="${name}"]`);
 const noFilms=()=>({films:[],next:null,incomplete:false,loaded:false});

 const selectedCount=filters=>FILTER_NAMES.filter(name=>filters[name]).length;
 // The role control exists only for a Person with both roles in the whole filmography (the header's server fact, never the loaded page).
 const oneRole=person=>person.roles.filter(role=>ROLES.includes(role)).length<2;
 const sidebars=new WeakMap();
 function bindSidebar(panel){
  if(!panel)return null;
  let side=sidebars.get(panel);
  if(!side){
   side={panel,buttons:[...panel.querySelectorAll('[data-person-filter]')],roles:panel.querySelector('[data-person-roles]'),reset:panel.querySelector('[data-person-reset]'),genre:panel.querySelector('[data-person-genre]')};
   // The genre list and wording of /films.
   if(side.genre){
    side.genre.innerHTML='<option value="">Все жанры</option>'+CatalogSearch.GENRES.map(name=>`<option value="${esc(name)}">${esc(name)}</option>`).join('');
    side.genre.addEventListener('change',()=>{if(model&&side.genre.value!==model.filters.genre)setFilters({genre:side.genre.value});});
   }
   for(const button of side.buttons)button.addEventListener('click',()=>{
    if(!model)return;
    const name=button.dataset.personFilter,value=typeof model.filters[name]==='boolean'?!model.filters[name]:button.dataset.value;
    if(value!==model.filters[name])setFilters({[name]:value});
   });
   side.reset?.addEventListener('click',()=>{if(model)setFilters(NO_FILTERS);});
   sidebars.set(panel,side);
  }
  panel.hidden=false;
  return side;
 }
 function paintStats(){
  const {state,person,stats,toWatch}=model,found=state==='found';
  // Until the statistics answer, only the catalog size is claimed; a failed read says so.
  const size=person?.counters?.films;
  part('counters').innerHTML=!found?'':stats===undefined?`<p>Фильмов в каталоге: ${Number.isInteger(size)?size:NO_DATA}</p>`:progressHTML(stats?stats.watched:{films:size,watched:null});
  part('stats').innerHTML=!found?'':ratingsHTML(stats===undefined?undefined:stats?stats.ratings:null);
  part('towatch').innerHTML=found?toWatchHTML(toWatch):'';
 }
 function paintHeader(){
  const {state,person}=model,found=state==='found',name=found?PersonCard.name(person):STATE[state][0],original=found?PersonCard.originalLine(person,person.latinName||person.originalName):'';
  part('portrait').innerHTML=PersonCard.portrait(found?person.portrait:null);
  part('portrait').hidden=!found&&state!=='loading';
  part('name').textContent=name;
  PageTitle.set(state==='loading'?PageTitle.section('person'):PageTitle.of(name));
  part('original').textContent=original;
  part('bell').innerHTML=found&&typeof PersonBell!=='undefined'?PersonBell.slot(model.personId,name):'';
  if(typeof PersonBell!=='undefined')PersonBell.refresh(part('bell'));
  part('roles').textContent=found?person.roles.map(role=>PersonCard.roleText(role,person.gender)).filter(Boolean).join(' · '):'';
  paintStats();
  part('attribution').innerHTML=found?PersonCard.attribution(person.portrait):'';
  part('state').textContent=found?'':STATE[state][1];
  action('reload').hidden=state!=='unavailable';
  part('filmography').hidden=!found&&state!=='loading';
  paintFilters();
 }
 function paintFilters(){
  const {side,filters,context,state,person}=model,count=selectedCount(filters);
  part('order').value=filters.order;
  if(context.summary){context.summary.hidden=false;context.summary.textContent=count?'выбрано: '+count:'Все фильмы';}
  if(!side)return;
  side.panel.hidden=state!=='found'&&state!=='loading';
  if(side.roles)side.roles.hidden=!(state==='found'&&!oneRole(person));
  for(const button of side.buttons){
   const value=filters[button.dataset.personFilter];
   if(typeof value==='boolean')FilterUI.paintSwitch(button,value);else button.setAttribute('aria-pressed',String(value===button.dataset.value));
   if(button.dataset.value==='actor')button.textContent=PersonCard.roleText('actor',person?.gender);
  }
  if(side.genre)side.genre.value=filters.genre;
  FilterUI.paintReset(side.reset,count);
 }
 // The wording of /films for the same unread fact.
 const reasonText=reason=>({anticipation_unavailable:CatalogSearch.REFUSED_TEXT.anticipated,started_unavailable:CatalogSearch.REFUSED_TEXT.started,prediction_unavailable:'Не удалось прочитать прогнозы. Это не значит, что фильмов нет.'})[reason];
 function statusText(){
  const {list,loading,failure,filters}=model,shown=list.films.length;
  if(loading==='first')return shown?'Обновляем список…':'Загружаем фильмографию…';
  if(failure==='first')return reasonText(model.reason)||'Фильмография не загрузилась. Это не значит, что фильмов нет.';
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
  part('predictions').hidden=!(list.loaded&&list.predictionsIncomplete);
  action('more').hidden=!!loading||!!failure||!list.next;
  action('retry').hidden=!!loading||!failure;
  action('reset').hidden=!!loading||!isFiltered(filters)||!(failure==='first'||!failure&&!list.films.length&&!list.next);
 }
 function paintFilms(){
  part('films').innerHTML=model.list.films.length?filmsHTML(model.list.films,model.list.order,model.person?.gender):model.loading?SKELETON:'';
  paintStatus();
 }

 // ---- loading -------------------------------------------------------------------------------------------------------------------------
 // Resolves to true when the Person is shown, so that the films wait for the id they belong to.
 async function loadHeader(current,page){
  const body=await read(detailPath(current.personId),'person-detail/1',current.pageAbort.signal);
  if(model!==current||page!==current.page)return false;
  if(answered(body)&&Array.isArray(body.person?.roles)&&text(body.personId)&&PersonCard.href(body.personId)){
   current.state='found';current.person=body.person;
   // A role left in the address of a Person with one role would only repeat the list or empty it: it is dropped.
   const stale=!!current.filters.role&&oneRole(body.person);
   if(stale)current.filters={...current.filters,role:''};
   const path=body.person.path||PersonCard.href(body.personId);
   if(stale||path!==current.path){current.path=path;current.context.replace(pageHref(path,current.filters));}
   current.personId=body.personId;
  }else current.state=body?.verdict==='absent'||body?.verdict==='invalid'?body.verdict:'unavailable';
  paintHeader();
  if(current.state==='found')loadStats(current,page);
  return current.state==='found';
 }
 // `undefined` while loading, `null` when unreadable. Each block arrives on its own, so the slow one delays nothing.
 function loadStats(current,page){
  const load=async(name,contract,key,usable)=>{
   const body=await read(detailPath(current.personId)+'/'+name,contract,current.pageAbort.signal);
   if(model!==current||page!==current.page)return;
   current[key]=answered(body)&&body.personId===current.personId&&usable(body)?body:null;
   paintStats();
  };
  load('stats','person-stats/1','stats',body=>!!body.watched&&(body.ratings===null||Array.isArray(body.ratings?.histogram)));
  load('to-watch','person-to-watch/1','toWatch',body=>Number.isInteger(body.count)&&Array.isArray(body.films)&&!!body.programme);
 }
 function loadPage(){
  const page=++model.page;
  model.pageAbort?.abort();model.pageAbort=new AbortController();
  model.state='loading';model.person=null;model.stats=model.toWatch=undefined;model.list=noFilms();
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
  // A role from the address is asked only after the header has proved that the Person has two roles.
  if(current.filters.role&&current.state!=='found'){await current.header;if(model!==current||run!==current.run)return;}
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
   current.failure=more?'more':'first';current.moved=false;current.reason=body?.reason;
   if(more){paintStatus();action('retry').focus({preventScroll:true});}else{current.list=noFilms();paintFilms();}
   return;
  }
  const films=more?[...current.list.films]:[],seen=new Set(films.map(film=>film.filmId)),added=body.films.filter(film=>!seen.has(film.filmId)&&seen.add(film.filmId));
  current.list={films:[...films,...added],next:text(body.next)||null,incomplete:more&&current.list.incomplete||body.programme?.state!=='complete',loaded:true,order:current.filters.order,predictionsIncomplete:more&&current.list.predictionsIncomplete||body.predictions==='incomplete'};
  paintFilms();
  // The pressed button was hidden while loading. A page that adds no film leaves the keyboard on the button, or on the last film without one.
  if(more&&!focusFilm(added[0]?.filmId)){
   const target=current.list.next?action('more'):[...part('films').querySelectorAll('a.film-open')].at(-1)||part('heading');
   target.focus({preventScroll:true});
  }
 }
 function focusFilm(filmId){
  const link=filmId&&[...part('films').querySelectorAll('a.film-open')].find(item=>item.dataset.filmId===filmId);
  link?.focus({preventScroll:true});
  return !!link;
 }
 // The state is shared by all Persons: a role that this one-role Person had to drop stays remembered until the owner changes the role or resets.
 function remember(change){
  if(typeof FilterMemory==='undefined')return;
  const role=!('role' in change)&&model.person&&oneRole(model.person)?readFilters(FilterMemory.recall('person','')).role:'';
  FilterMemory.save('person',query(role?{...model.filters,role}:model.filters));
 }
 function setFilters(change){
  model.filters={...model.filters,...change};
  model.context.replace(pageHref(model.path,model.filters));
  remember(change);
  paintFilters();
  loadFilms();
 }

 const NO_FILTERS=Object.freeze({role:'',status:'',watchlist:false,programme:false,anticipated:false,started:false,prediction:'',genre:''});

 // ---- events: one delegated set per root ------------------------------------------------------------------------------------------------
 function onClick(event){
  if(!model)return;
  const button=event.target.closest?.('[data-person-action]');
  if(button){
   const name=button.dataset.personAction;
   if(name==='reset'){setFilters(NO_FILTERS);part('heading').focus();}
   else if(name==='reload'){loadPage();part('name').focus();}
   // All roles and no Watchlist filter, so that the list is the counted set.
   else if(name==='towatch'){setFilters({...NO_FILTERS,status:'unmarked',programme:true});part('heading').focus();}
   else if(name==='more'||model.failure==='more')loadFilms({more:true});
   else{loadFilms();part('heading').focus();}
  }
 }
 function onChange(event){if(model&&event.target===part('order'))setFilters({order:oneOf(event.target.value,ORDERS)||'new'});}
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
  const personId=text(context.personId)?context.personId:null;
  // AIR-1204: one remembered state for every Person page, shown when the address names no filter.
  const path=personId===null?'':PersonCard.href(personId);
  const saved=context.navigation==='pop'||personId===null||typeof FilterMemory==='undefined'?'':FilterMemory.recall('person',context.url.search);
  const filters=readFilters(saved||context.url.search);
  if(saved&&query(filters))context.replace(pageHref(path,filters));
  const memory=context.navigation==='pop'&&personId!==null?remembered.get(pageHref(path,filters)):null;
  model={root,context,personId,path,filters,state:'loading',person:null,list:noFilms(),loading:'',failure:'',notice:'',moved:false,page:0,run:0,scroll:0};
  root.innerHTML=SHELL;
  model.side=bindSidebar(context.filters);
  if(typeof PersonCatalog!=='undefined')root.querySelector('[data-person-back]').setAttribute('href',PersonCatalog.lastHref());
  window.addEventListener('scroll',onScroll,{passive:true});
  if(typeof PersonBell!=='undefined')PersonBell.start();
  paintFilters();
  if(memory){
   // The address may carry the number and name: the reads and the bell need the Person id.
   Object.assign(model,{state:'found',personId:memory.person.personId,person:memory.person,list:memory.list,stats:memory.stats,toWatch:memory.toWatch,header:Promise.resolve(true)});
   paintHeader();paintFilms();
   if(!focusFilm(memory.focus))part('name').focus({preventScroll:true});
   model.scroll=memory.scroll;window.scrollTo(0,memory.scroll);
   // A block that had not arrived when the page was left is read again.
   if(memory.stats===undefined||memory.toWatch===undefined){model.pageAbort=new AbortController();loadStats(model,model.page);}
   return;
  }
  if(personId===null){model.state='invalid';paintHeader();}else loadPage();
  part('name').focus({preventScroll:true});
 }
 // Only a page that has shown its films is remembered; an unfinished or failed one is read again.
 function hide(){
  if(!model)return;
  if(model.state==='found'&&model.list.loaded&&model.loading!=='first'){
   const key=pageHref(model.path,model.filters),active=document.activeElement;
   remembered.delete(key);
   remembered.set(key,{person:model.person,list:model.list,stats:model.stats,toWatch:model.toWatch,scroll:model.scroll,focus:model.root.contains(active)?active.dataset?.filmId:undefined});
   if(remembered.size>REMEMBERED_MAX)remembered.delete(remembered.keys().next().value);
  }
  model.pageAbort?.abort();model.filmsAbort?.abort();window.removeEventListener('scroll',onScroll);
  if(model.side)model.side.panel.hidden=true;
  if(model.context.summary)model.context.summary.hidden=true;
  model=null;
 }
 // `badgeHTML`, `creditsHTML` and `letterboxdHTML` are also the /films card's (AIR-1035): one wording of one fact.
 return {show,hide,readFilters,query,titleView,noteText,ratingView,predictionText,filmHTML,filmsHTML,badgeHTML,creditsHTML,letterboxdHTML,rareHTML};
})();
