'use strict';
// AIR-1262: the page of one collection, `/collections/<collectionId>`. The members, their order and their filters are the server's
// (GET /api/collections/<id>, docs/reference/api/collections.md); a card is app.js guideCard in its collection layout over GET /api/guide/cards;
// the show it is in is only the member's `programme` mark. Progress is the server's over all members and never follows a filter. Writes are commands of
// POST /api/collections. An unknown fact is said as unknown, never drawn as «нет».
const CollectionPage=(()=>{
 const API='/api/collections',PAGE=24,MAX_RELOAD=192,ADDED_HINT=8000,LOCK='collection-locked',CONTROLS='a,button,summary';
 const SORTS={title:['title','asc','По названию'],new:['year','desc','Сначала новые'],old:['year','asc','Сначала старые'],sources:['sources','desc','По числу источников'],added:['added','desc','Недавно добавленные']};
 // The keys of the address, the saved «Сценарии» and the remembered state (filter-memory.js). `source` belongs to one collection and is in the address only.
 const CHOICES={watched:['yes','no'],programme:['archive','soon'],release:['released','unreleased'],rating:['4','3','low','none'],prediction:['3.5','4','4.5']};
 const FLAGS=['watchlist','started','anticipated'];
 const NAMES=[...Object.keys(CHOICES),...FLAGS,'genre','year','country','source'];
 const SEGMENTS=[['watched','Просмотр',[['','Все'],['no','Не смотрел'],['yes','Смотрел']]],['programme','Показы',[['','Все'],['archive','Архив'],['soon','Скоро']]],
  ['release','Релиз',[['','Все'],['released','Уже вышли'],['unreleased','Ещё не вышли']]],['rating','Моя оценка',[['','Любая'],['4','4+'],['3','3–3,5'],['low','до 2,5'],['none','без']]],
  ['prediction','Прогноз',[['','Любой'],['3.5','3,5+'],['4','4+'],['4.5','4,5+']]]];
 // The server names genres by one key; three names of the list have another key there (genreKey of src/film-search-reader.js).
 const GENRE_KEYS={'исторический':'история','музыкальный':'музыка','телефильм':'телевизионный фильм'};
 const genreKey=name=>{const lower=name.toLocaleLowerCase('ru');return GENRE_KEYS[lower]||lower;};
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

 // ---- the address ---------------------------------------------------------------------------------------------------------------------
 function readFilters(search){
  const params=new URLSearchParams(search),out={};
  for(const name of NAMES){
   const value=params.get(name)??'';
   out[name]=CHOICES[name]?(CHOICES[name].includes(value)?value:''):FLAGS.includes(name)?(value==='1'?'1':''):name==='year'?(/^\d{4}$/.test(value)?value:''):name==='country'?(/^[A-Z]{2}$/.test(value)?value:''):value.slice(0,200);
  }
  out.sort=Object.hasOwn(SORTS,params.get('sort'))?params.get('sort'):'title';
  return out;
 }
 function query(filters){
  const params=new URLSearchParams();
  for(const name of NAMES)if(filters[name])params.set(name,filters[name]);
  if(filters.sort&&filters.sort!=='title')params.set('sort',filters.sort);
  return params.toString();
 }
 function apiQuery(filters,offset,limit){
  const params=new URLSearchParams(),[sort,direction]=SORTS[filters.sort];
  if(filters.watched)params.set('watched',String(filters.watched==='yes'));
  for(const name of FLAGS)if(filters[name])params.set(name,'true');
  for(const name of ['programme','release','rating','prediction','genre','year','country'])if(filters[name])params.set(name,filters[name]);
  if(filters.source)params.set('sourceKey',filters.source);
  params.set('sort',sort);params.set('direction',direction);params.set('offset',String(offset));params.set('limit',String(limit));
  return params.toString();
 }
 const selected=filters=>NAMES.filter(name=>filters[name]).length;

 // ---- what is drawn -------------------------------------------------------------------------------------------------------------------
 function progressHTML(progress,segments){
  if(!progress||progress.state!=='known')return `<p class="collection-unknown">Прогресс сейчас неизвестен${progress?` · фильмов: ${progress.total}`:''}</p>`;
  const {watched,total,percent}=progress;
  const parts=segments&&total?[['watched','просмотрено'],['released','не смотрел, вышли'],['unreleased','ещё не вышли'],['unknown','релиз неизвестен'],['unreadRelease','не смотрел, релиз не прочитан']].filter(([key])=>segments[key]>0):[];
  return `<p class="collection-count">Просмотрено <strong>${watched} из ${total}</strong> · ${percent}%</p>`
   +`<div class="collection-bar" role="progressbar" aria-label="Просмотрено" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${watched}">${parts.map(([key])=>`<i class="is-${key}" style="flex:${segments[key]}"></i>`).join('')}</div>`
   +(parts.length?`<ul class="collection-legend">${parts.map(([key,label])=>`<li class="is-${key}">${label}: ${segments[key]}</li>`).join('')}</ul>`:'');
 }
 const webLink=url=>/^https?:\/\/[^\s"'<>]+$/.test(url||'')?url:'';
 const plural=(n,one,few,many)=>n%10===1&&n%100!==11?one:n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?few:many;
 const icon=(body,size=18)=>`<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
 const LAYERS=icon('<path d="M12 3 3 8l9 5 9-5-9-5zM3 13l9 5 9-5"/>',16),CHEVRON=icon('<path d="m6 9 6 6 6-6"/>',14),CROSS=icon('<path d="M6 6l12 12M18 6 6 18"/>');
 // The external sources of one Film, opened from their count; the owner's own addition is named apart and is not one of them.
 function provenanceHTML(member,sources){
  const links=member.sources.map(key=>{const source=sources.get(key),name=esc(source?.name||key),url=webLink(source?.url);return `<li>${url?`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${name}</a>`:name}</li>`;});
  const count=links.length;
  return `<div class="collection-from">${count?`<details class="coll-sources"><summary>${LAYERS}<span>${count} ${plural(count,'источник','источника','источников')}</span>${CHEVRON}</summary><ul>${links.join('')}</ul></details>`:''}${member.manual?'<span class="collection-manual">Добавлено мной</span>':''}</div>`;
 }
 // The count line over the cards: all members, or the matching ones of all, and apart from it how many of them are shown.
 function countText({total,members},shown,filtered){
  if(!members)return ['В списке пока нет фильмов.'];
  const of=n=>n%10===1&&n%100!==11?'фильма':'фильмов';
  if(!total)return [`Найдено 0 из ${members} ${of(members)}`,'Нет фильмов с такими условиями. Измени или сбрось фильтры.'];
  const head=filtered?`Найдено ${total} из ${members} ${of(members)}`:`${total} ${plural(total,'фильм','фильма','фильмов')}`;
  return shown<total?[head,`Показано ${shown} из ${total}${filtered?' '+(total%10===1&&total%100!==11?'найденного':'найденных'):''}`]:[head];
 }

 // ---- the page ------------------------------------------------------------------------------------------------------------------------
 const SHELL=`<button type="button" class="guide-toggle" data-collection-toggle aria-expanded="false" aria-controls="collection-side">Фильтры</button>
<div class="guide-workspace">
<aside class="guide-side" id="collection-side" aria-label="Фильтры списка"><div class="f-head"><h2>Фильтры</h2><button type="button" class="reset" data-collection-reset disabled>Сбросить</button></div>
<section class="presets" data-collection-presets></section>
${SEGMENTS.map(([name,label,options])=>`<div class="collection-group" role="group" aria-label="${label}"><span class="f-label">${label}</span><div class="f-seg">${options.map(([value,text])=>`<button type="button" data-collection-filter="${name}" data-value="${value}" aria-pressed="${!value}">${text}</button>`).join('')}</div>${name==='release'?'<p class="collection-note" data-collection-release-note hidden>Даты релиза сейчас не читаются.</p>':''}</div>`).join('')}
<div class="f-switches" role="group" aria-label="Отметки">${[['watchlist','В Watchlist'],['started','Начатые'],['anticipated','Особо жду']].map(([name,label])=>`<button type="button" class="f-switch" role="switch" aria-checked="false" data-collection-filter="${name}" data-value="1"><span>${label}</span><i aria-hidden="true"></i></button>`).join('')}</div>
${[['genre','Жанр','Все жанры'],['year','Год','Любой год'],['country','Страна','Все страны'],['source','Источник','Все источники']].map(([name,label,all])=>`<label class="collection-select"><span class="f-label">${label}</span><select data-collection-select="${name}" data-all="${all}"><option value="">${all}</option></select></label>`).join('')}
</aside>
<div class="guide-main">
<a class="collection-back" href="/collections">← Все списки</a>
<div class="guide-heading"><h1 tabindex="-1" data-collection-part="name">Список</h1></div>
<div data-collection-part="progress"></div>
<div class="catalog-actions collection-tools"><button type="button" class="catalog-button" data-collection-action="add-open" aria-expanded="false">Добавить фильм</button>
<label class="collection-order"><span>Порядок</span> <select data-collection-part="sort">${Object.entries(SORTS).map(([key,[,,label]])=>`<option value="${key}">${label}</option>`).join('')}</select></label></div>
<section class="collection-add" data-collection-part="add" hidden aria-label="Добавить фильм">
<input type="search" data-collection-part="search" placeholder="Название фильма" aria-label="Найти фильм для списка" autocomplete="off">
<p role="status" data-collection-part="add-status"></p><ul data-collection-part="results"></ul></section>
<p class="collection-status" role="status" data-collection-part="status"></p>
<div class="collection-notice" data-collection-part="notice" hidden></div>
<div class="guide-feed" data-collection-part="cards"></div>
<div class="catalog-actions"><button type="button" class="catalog-button" data-collection-action="more" hidden>Показать ещё</button><button type="button" class="catalog-button" data-collection-action="retry" hidden>Повторить</button></div>
</div></div>
<dialog class="collection-dialog" data-collection-part="dialog" aria-labelledby="collection-remove-title"><form method="dialog"><h2 id="collection-remove-title">Убрать из списка?</h2>
<p class="collection-dialog-list">Список: <strong data-collection-part="dialog-list"></strong></p>
<div class="collection-dialog-film" data-collection-part="dialog-film"></div>
<label><input type="checkbox" data-collection-part="global"> Исключить из всех списков, в том числе будущих</label>
<p class="collection-dialog-scope" role="status" data-collection-part="scope" hidden>Исключение будет действовать во всех текущих и будущих списках. Фильм останется в каталоге; Watchlist и Программа не меняются.</p>
<div class="catalog-actions"><button type="submit" value="cancel" class="catalog-button" autofocus>Отмена</button><button type="submit" value="remove" class="catalog-button collection-danger">Убрать</button></div></form></dialog>`;

 let model=null,presets=null,remembered=null,searchTimer=null;
 const bound=new WeakSet();
 const part=name=>model.root.querySelector(`[data-collection-part="${name}"]`);
 const action=name=>model.root.querySelector(`[data-collection-action="${name}"]`);
 const sourcesByKey=()=>new Map((model.data?.collectionSources||[]).map(source=>[source.sourceKey,source]));

 async function json(url,options){
  try{const response=await fetch(url,options);return {status:response.status,body:await response.json().catch(()=>null)};}
  catch{return {status:0,body:null};}
 }
 const command=body=>json(API,{method:'POST',headers:{'Content-Type':'application/json','X-IPTV-Admin-Action':'collections'},body:JSON.stringify(body)});

 function paintFilters(){
  const {filters,data}=model,root=model.root,count=selected(filters),releaseRead=data?.sources?.release==='read';
  for(const button of root.querySelectorAll('[data-collection-filter]')){
   const name=button.dataset.collectionFilter;
   if(FLAGS.includes(name))FilterUI.paintSwitch(button,!!filters[name]);else button.setAttribute('aria-pressed',String(filters[name]===button.dataset.value));
   // A release filter cannot be answered without the facts; a chosen one stays reachable so it can be turned off.
   if(name==='release')button.disabled=!!data&&!releaseRead&&!!button.dataset.value&&filters.release!==button.dataset.value;
  }
  root.querySelector('[data-collection-release-note]').hidden=!data||releaseRead;
  const facets=data?.facets||{years:[],genres:[],countries:[]};
  const options={
   genre:CatalogSearch.GENRES.filter(name=>facets.genres.includes(genreKey(name))).map(name=>[name,name]),
   year:facets.years.map(year=>[String(year),String(year)]),
   country:facets.countries.map(code=>[code,Countries.name(code)]).sort((a,b)=>a[1].localeCompare(b[1],'ru')),
   source:(data?.collectionSources||[]).map(source=>[source.sourceKey,source.name]),
  };
  for(const select of root.querySelectorAll('[data-collection-select]')){
   const name=select.dataset.collectionSelect,list=options[name],value=filters[name];
   // A value from a preset or an address that this collection does not hold stays selected, and says so.
   const extra=value&&!list.some(([key])=>key===value)?[[value,(name==='country'?Countries.name(value):value)+' (нет в списке)']]:[];
   const html=`<option value="">${select.dataset.all}</option>`+[...list,...extra].map(([key,text])=>`<option value="${esc(key)}">${esc(text)}</option>`).join('');
   if(select.dataset.html!==html){select.innerHTML=html;select.dataset.html=html;}
   select.value=value;
  }
  part('sort').value=filters.sort;
  FilterUI.paintReset(root.querySelector('[data-collection-reset]'),count);
  root.querySelector('[data-collection-toggle]').textContent=count?`Фильтры (${count})`:'Фильтры';
  presets?.refresh();
 }
 function cardHTML(member,sources){
  const data=model.cards.get(member.filmId)??null;
  const remove=`<button type="button" class="collection-remove" data-collection-remove="${esc(member.filmId)}" aria-label="Убрать из списка: ${esc(member.title||'фильм без названия')}" title="Убрать из списка">${CROSS}</button>`;
  return model.hooks.card(data,null,Date.now(),{filmId:member.filmId,title:member.title,watched:member.watched===true,watchlist:member.watchlist===true,rating:member.rating??null,programme:member.programme,sources:provenanceHTML(member,sources),remove});
 }
 const cardsFailed=()=>model.items.some(item=>model.cards.get(item.filmId)?.failed);
 function statusText(){
  const {data,items,loading,failure}=model;
  if(failure)return failure;
  if(!data)return 'Загружаем список…';
  if(loading)return 'Обновляем список…';
  const parts=[];
  parts.push(countText(data,items.length,selected(model.filters)>0).join(' · ')+(data.total&&data.members?'.':''));
  if(cardsFailed())parts.push('Часть сведений о фильмах не загрузилась.');
  if(data.sources.programme==='incomplete')parts.push('Программа: данные неполные.');
  if(data.sources.prediction==='incomplete')parts.push('Прогноз: данные неполные, фильмы с непрочитанным прогнозом не показаны.');
  return parts.join(' ');
 }
 function paint(){
  if(!model)return;
  const {data,items,failure}=model,root=model.root;
  part('name').textContent=data?.collection.name||(model.absent?'Список не найден':'Список');
  PageTitle.set(PageTitle.of(data?.collection.name||'Списки'));
  part('progress').innerHTML=data?progressHTML(data.progress,data.segments):'';
  part('status').textContent=statusText();
  paintCards();
  action('more').hidden=model.loading||!!failure||data?.next==null;
  action('retry').hidden=model.loading||!failure&&!cardsFailed()||model.absent;
  action('add-open').disabled=!data;
  root.querySelector('.guide-workspace').setAttribute('aria-busy',String(model.loading));
  paintFilters();
 }

 // A repaint keeps what the card markup does not carry: the opened descriptions and source lists, and the focused control.
 function paintCards(){
  const cards=part('cards'),sources=sourcesByKey(),held=new Set(),listed=new Set();
  for(const item of cards.querySelectorAll('.guide-item')){if(item.classList.contains('is-open'))held.add(item.dataset.filmId);if(item.querySelector('details[open]'))listed.add(item.dataset.filmId);}
  const active=typeof document==='undefined'?null:document.activeElement,owner=active&&cards.contains?.(active)?active.closest('.guide-item'):null;
  const focused=owner&&{id:owner.dataset.filmId,at:[...owner.querySelectorAll(CONTROLS)].indexOf(active)};
  cards.innerHTML=model.items.map(member=>`<div class="guide-item${held.has(member.filmId)?' is-open':''}" data-film-id="${esc(member.filmId)}">${cardHTML(member,sources)}</div>`).join('');
  for(const item of cards.querySelectorAll('.guide-item')){
   if(listed.has(item.dataset.filmId)){const details=item.querySelector('details');if(details)details.open=true;}
   if(focused&&item.dataset.filmId===focused.id)item.querySelectorAll(CONTROLS)[focused.at]?.focus({preventScroll:true});
  }
  if(typeof CardAbout!=='undefined')CardAbout.fit(cards);
 }

 // ---- loading -------------------------------------------------------------------------------------------------------------------------
 // `more` appends the next page; anything else replaces the list, keeping as many films as were shown (`keep`).
 async function load({more=false,keep=0}={}){
  const current=model,run=++current.run;
  for(const [id,card] of current.cards)if(card.failed)current.cards.delete(id);
  const offset=more?current.data.next:0,limit=Math.min(MAX_RELOAD,Math.max(PAGE,more?PAGE:keep));
  current.loading=true;current.failure='';paint();
  const answer=await json(API+'/'+encodeURIComponent(current.id)+'?'+apiQuery(current.filters,offset,limit));
  if(model!==current||run!==current.run)return;
  current.loading=false;
  const body=answer.body;
  if(answer.status!==200||!Array.isArray(body?.items)){
   const code=body?.error;
   current.absent=code==='collection_unknown';
   current.failure=current.absent?'Такого списка нет.':code==='collections_filter_unavailable'?'Этот фильтр сейчас не на чем посчитать. Это не значит, что фильмов нет.':'Список не удалось прочитать. Это не значит, что он пуст.';
   if(!more){current.items=[];if(current.absent||code!=='collections_filter_unavailable')current.data=null;}
   paint();return;
  }
  current.data=body;current.absent=false;
  // A replaced list reads its card facts again (rating, forecast, rarity and the rest): a card drawn before is shown only until then.
  if(!more)current.fresh=new Set();
  current.items=more?[...current.items,...body.items.filter(item=>!current.items.some(old=>old.filmId===item.filmId))]:body.items;
  paint();readCards();
 }
 async function readCards(){
  const current=model,fresh=current.fresh,wanted=current.items.map(item=>item.filmId).filter(id=>!fresh.has(id)||!current.cards.has(id));
  for(let at=0;at<wanted.length;at+=PAGE){
   const ids=wanted.slice(at,at+PAGE),answer=await json('/api/guide/cards?'+ids.map(id=>'film='+encodeURIComponent(id)).join('&'));
   if(model!==current||current.fresh!==fresh)return;
   // An unanswered read is marked `failed`: it is drawn as unavailable and read again by «Повторить» or the next read of the list.
   const failed=answer.status!==200||!answer.body?.films;
   for(const id of ids){const card=answer.body?.films?.[id];current.cards.set(id,card||{state:'unavailable',failed});fresh.add(id);}
   paint();
  }
 }
 function setFilters(filters,{remember=true}={}){
  model.filters=filters;
  model.context.replace(query(filters));
  if(remember&&typeof FilterMemory!=='undefined')FilterMemory.save('collection',query(filters));
  paintFilters();load();
 }
 const change=patch=>setFilters({...model.filters,...patch});

 // ---- membership ----------------------------------------------------------------------------------------------------------------------
 function notice(text,undo){
  const box=part('notice');
  model.undo=undo||null;
  box.innerHTML=`<span role="status">${esc(text)}</span>${undo?'<button type="button" class="catalog-button" data-collection-action="undo">Отменить</button>':''}`;
  box.hidden=false;
  if(!undo)setTimeout(()=>{if(box.isConnected&&!model?.undo)box.hidden=true;},ADDED_HINT);
 }
 const failureText=answer=>answer.body?.error==='collection_film_unknown'?'Этого фильма больше нет в каталоге.':answer.status===403?'Изменять списки может только владелец.':'Не удалось сохранить. Повтори.';
 // Everything the dialog names is taken when it opens; a later read of the list never changes the object of the action.
 function askRemove(filmId){
  const member=model.items.find(item=>item.filmId===filmId);
  if(!member)return;
  const card=model.cards.get(filmId),title=member.title||'фильм без названия',year=member.year??card?.year??null;
  model.removing={filmId,title};
  const facts=[year,card?.runtime?`${Math.round(card.runtime)} мин`:'',(card?.genres||[]).join(', ')].filter(Boolean).join(' · ');
  part('dialog-list').textContent=model.data.collection.name;
  part('dialog-film').innerHTML=(card?.poster?`<img class="poster" src="${esc(card.poster)}" alt="" width="72" height="108" referrerpolicy="no-referrer">`:'<div class="poster no-poster" role="img" aria-label="Постер недоступен">Кино</div>')
   +`<div><p class="collection-dialog-title">${esc(title)}</p>${facts?`<p class="collection-dialog-facts">${esc(facts)}</p>`:''}</div>`;
  part('global').checked=false;part('scope').hidden=true;
  part('dialog').returnValue='';
  document.documentElement.classList.add(LOCK);
  part('dialog').showModal();
 }
 function unlock(){if(typeof document!=='undefined')document.documentElement?.classList.remove(LOCK);}
 // Tab stays inside the open dialog.
 function trap(event,dialog){
  const controls=[...dialog.querySelectorAll('input,button')],first=controls[0],last=controls.at(-1);
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
 }
 const closeSources=except=>{for(const details of model.root.querySelectorAll('.coll-sources[open]'))if(details!==except)details.open=false;};
 function onKeydown(event){
  if(!model)return;
  if(event.key==='Tab'&&part('dialog').open){trap(event,part('dialog'));return;}
  if(event.key==='Escape'){const details=event.target.closest?.('.coll-sources[open]');if(details){details.open=false;details.querySelector('summary').focus();}}
 }
 async function remove(){
  const current=model,{filmId,title}=current.removing,global=part('global').checked;
  const answer=await command(global?{action:'exclude_global',filmId}:{action:'exclude',collectionId:current.id,filmId});
  if(model!==current)return;
  if(answer.status!==200){notice(failureText(answer));return;}
  notice(global?`«${title}» исключён из всех списков.`:`«${title}» убран из списка.`,global?{action:'restore_global',filmId}:{action:'restore',collectionId:current.id,filmId});
  await load({keep:current.items.length});
  if(model===current)part('name').focus({preventScroll:true});
 }
 async function undo(){
  const current=model,body=current.undo;
  if(!body)return;
  current.undo=null;
  const answer=await command(body);
  if(model!==current)return;
  notice(answer.status===200?'Возвращено.':failureText(answer),answer.status===200?null:body);
  await load({keep:current.items.length+1});
 }
 // The catalog search of /films; the panel stays open so that several films are added in a row.
 async function search(){
  const current=model,text=part('search').value.trim(),run=++current.searchRun;
  if(!text){part('results').innerHTML='';part('add-status').textContent='';return;}
  part('add-status').textContent='Ищем…';
  const answer=await json('/api/catalog/search?q='+encodeURIComponent(text));
  if(model!==current||run!==current.searchRun)return;
  const items=answer.body?.contract==='film-search/1'&&!answer.body.error?(answer.body.items||[]).filter(item=>CatalogSearch.filmLink(item.filmId)):null;
  if(!items){part('results').innerHTML='';part('add-status').textContent='Поиск сейчас недоступен. Это не значит, что фильма нет.';return;}
  part('add-status').textContent=items.length?`Найдено: ${items.length}.`:'Ничего не найдено.';
  part('results').innerHTML=items.map(item=>`<li><span><strong>${esc(item.title||item.originalTitle||'Без названия')}</strong> <small>${esc([item.originalTitle!==item.title?item.originalTitle:'',item.year].filter(Boolean).join(' · '))}</small></span><span data-collection-result="${esc(item.filmId)}"><button type="button" class="catalog-button" data-collection-add="${esc(item.filmId)}">Добавить</button></span></li>`).join('');
 }
 async function add(filmId,cell,lift){
  const current=model;
  cell.querySelector('button').disabled=true;
  if(lift){
   const lifted=await command(lift==='restore_global'?{action:lift,filmId}:{action:lift,collectionId:current.id,filmId});
   if(model!==current)return;
   if(lifted.status!==200){cell.innerHTML=esc(failureText(lifted));return;}
  }
  const answer=await command({action:'add',collectionId:current.id,filmId});
  if(model!==current)return;
  if(answer.status!==200){cell.innerHTML=`${esc(failureText(answer))} <button type="button" class="catalog-button" data-collection-add="${esc(filmId)}">Повторить</button>`;return;}
  const {visibility,changed}=answer.body;
  const excluded=(text,command,label)=>`${text} <button type="button" class="catalog-button" data-collection-add="${esc(filmId)}" data-collection-lift="${command}">${label}</button>`;
  cell.innerHTML=visibility==='excluded_local'?excluded('Исключён из этого списка.','restore','Вернуть')
   :visibility==='excluded_global'?excluded('Исключён из всех списков.','restore_global','Вернуть везде')
   :visibility==='hidden_removed'?'Фильм убран из каталога и в списке не виден.'
   :changed?'Добавлен ✓':'Уже добавлен вручную ✓';
  if(visibility==='active')await load({keep:current.items.length+1});
 }

 function onClick(event){
  if(!model)return;
  const target=event.target,filter=target.closest?.('[data-collection-filter]');
  closeSources(target.closest?.('.coll-sources'));
  if(filter){const name=filter.dataset.collectionFilter,value=filter.dataset.value;change({[name]:FLAGS.includes(name)&&model.filters[name]?'':value});return;}
  if(target.closest?.('[data-collection-reset]')){setFilters({...readFilters(''),sort:model.filters.sort});return;}
  const toggle=target.closest?.('[data-collection-toggle]');
  if(toggle){const side=model.root.querySelector('.guide-side'),open=side.dataset.open!=='true';side.dataset.open=String(open);toggle.setAttribute('aria-expanded',String(open));return;}
  const removing=target.closest?.('[data-collection-remove]');
  if(removing){askRemove(removing.dataset.collectionRemove);return;}
  const adding=target.closest?.('[data-collection-add]');
  if(adding){add(adding.dataset.collectionAdd,adding.parentElement,adding.dataset.collectionLift);return;}
  const button=target.closest?.('[data-collection-action]');
  if(button){
   const name=button.dataset.collectionAction;
   if(name==='more')load({more:true});else if(name==='retry'){load({keep:model.items.length});}else if(name==='undo')undo();
   else if(name==='add-open'){const panel=part('add');panel.hidden=!panel.hidden;button.setAttribute('aria-expanded',String(!panel.hidden));if(!panel.hidden)part('search').focus();}
   return;
  }
  const more=target.closest?.('[data-guide-more]');
  if(more){const item=more.closest('.guide-item');item.classList.toggle('is-open');if(typeof CardAbout!=='undefined')CardAbout.fit(item);return;}
  // The bottom row is not a press on the card: its sources open and its actions are their owners'.
  if(target.closest?.('.coll-foot')&&!target.closest('[data-started-id]'))return;
  if(target.closest?.('.guide-feed'))model.hooks.click(event);
 }
 function onChange(event){
  if(!model)return;
  const select=event.target.closest?.('[data-collection-select]');
  if(select){change({[select.dataset.collectionSelect]:select.value});return;}
  if(event.target===part('global'))part('scope').hidden=!event.target.checked;
  if(event.target===part('sort'))change({sort:Object.hasOwn(SORTS,event.target.value)?event.target.value:'title'});
 }
 function onInput(event){if(model&&event.target===part('search')){clearTimeout(searchTimer);searchTimer=setTimeout(()=>{if(model)search();},300);}}
 function onClose(event){
  if(!model||event.target!==part('dialog'))return;
  unlock();
  if(event.target.returnValue==='remove'){remove();return;}
  // Back to the control that opened it, wherever a repaint has put it.
  model.root.querySelector(`[data-collection-remove="${CSS.escape(model.removing.filmId)}"]`)?.focus({preventScroll:true});
 }

 // A stored scenario holds the filters only, for every collection alike: not the source of this one and not the order (src/filter-presets.js).
 const scenarioQuery=filters=>query({...filters,source:'',sort:'title'});
 function mountPresets(root){
  if(typeof Scenarios==='undefined')return;
  presets=Scenarios.mount(root.querySelector('[data-collection-presets]'),{page:'collection',
   getQuery:()=>model?scenarioQuery(model.filters):null,
   apply:stored=>{if(model)setFilters({...readFilters(stored),sort:model.filters.sort});},
   isCurrent:stored=>!!model&&scenarioQuery(readFilters(stored))===scenarioQuery(model.filters)});
  Scenarios.ensure('collection');
 }
 // `context` is {navigation,url,id,hooks:{card,click},replace(search)}.
 function show(root,context){
  if(!bound.has(root)){
   bound.add(root);
   root.addEventListener('click',onClick);root.addEventListener('change',onChange);root.addEventListener('input',onInput);root.addEventListener('keydown',onKeydown);root.addEventListener('close',onClose,true);
  }
  const saved=context.navigation==='pop'||typeof FilterMemory==='undefined'?'':FilterMemory.recall('collection',context.url.search);
  const filters=readFilters(saved||context.url.search);
  if(saved)context.replace(query(filters));
  const memory=context.navigation==='pop'&&remembered?.id===context.id&&query(remembered.filters)===query(filters)?remembered:null;
  root.innerHTML=SHELL;
  model={root,context,hooks:context.hooks,id:context.id,filters,data:null,items:[],cards:new Map(),fresh:new Set(),loading:false,failure:'',absent:false,run:0,searchRun:0,undo:null};
  mountPresets(root);
  if(memory){
   // Back from a Film: the same films at the same place at once, then read again.
   Object.assign(model,{data:memory.data,items:memory.items,cards:memory.cards});
   paint();window.scrollTo(0,memory.scroll);
   load({keep:memory.items.length});
  }else{window.scrollTo(0,0);paint();load();}
  part('name').focus({preventScroll:true});
 }
 function hide(){
  if(!model)return;
  clearTimeout(searchTimer);
  if(model.data)remembered={id:model.id,filters:model.filters,data:model.data,items:model.items,cards:model.cards,scroll:window.scrollY||0};
  if(part('dialog').open)part('dialog').close();
  unlock();
  model=null;presets=null;
 }
 return {show,hide,paint,readFilters,query,apiQuery,progressHTML,provenanceHTML,countText};
})();
