'use strict';
// AIR-1262: the page of one collection, `/collections/<collectionId>`. The members, their order and their filters are the server's
// (GET /api/collections/<id>, docs/reference/api/collections.md); a card is app.js guideCard in its collection layout over GET /api/guide/cards;
// the show it is in is only the member's `programme` mark. Progress is the server's over all members and never follows a filter. Writes are commands of
// POST /api/collections. An unknown fact is said as unknown, never drawn as «нет».
const CollectionPage=(()=>{
 // The list is read whole: PAGE_LIST is the server's page, followed by `next`; PAGE_CARDS is the bound of one card read.
 const API='/api/collections',PAGE_LIST=200,PAGE_CARDS=24,NEAR_END=900,ADDED_HINT=8000,LOCK='collection-locked',CONTROLS='a,button,summary';
 const SORTS={title:['title','asc','По названию'],new:['year','desc','Сначала новые'],old:['year','asc','Сначала старые'],sources:['sources','desc','По числу источников'],added:['added','desc','Недавно добавленные'],worst:['rating','asc','По оценке: сначала худшие'],best:['rating','desc','По оценке: сначала лучшие']};
 const BY_RATING=['worst','best'];
 // The value of «Источник» for the manual additions: a provenance, not a source key.
 const MANUAL='@manual';
 // The keys of the address, the saved «Сценарии» and the remembered state (filter-memory.js). `source` belongs to one collection and is in the address only.
 const CHOICES={watched:['yes','no'],programme:['archive','soon'],release:['released','unreleased'],rating:['max3','3.5','4','4.5','none','3','low'],prediction:['max3','3.5','4','4.5','none']};
 const FLAGS=['watchlist','started','lastChance','anticipated','rare'];
 // `genre` and `country` are lists (the pickers of the main page); `from` and `to` are the years, '' for the open end.
 const LISTS={genre:value=>value.length<=60,country:value=>/^[A-Z]{2}$/.test(value)};
 const NAMES=[...Object.keys(CHOICES),...FLAGS,'genre','from','to','country','source'];
 const FIRST_YEAR='1900';
 // One set of choices for «Моя оценка» and «Прогноз»; `legacy` ones of old addresses and scenarios get a button only while chosen.
 const SCORES=[['max3','3,0-'],['3.5','3,5+'],['4','4+'],['4.5','4,5+'],['none','без']],LEGACY_RATING=[['3','3–3,5'],['low','до 2,5']];
 const SEGMENTS=[['watched','Просмотр',[['','Все'],['no','Не смотрел'],['yes','Смотрел']]],['programme','Показы',[['','Все'],['archive','Архив'],['soon','Скоро']]],
  ['release','Релиз',[['','Все'],['released','Уже вышли'],['unreleased','Ещё не вышли']]],['rating','Моя оценка',[['','Любая'],...SCORES,...LEGACY_RATING]],
  ['prediction','Прогноз',[['','Любой'],...SCORES]]];
 const legacy=(name,value)=>name==='rating'&&LEGACY_RATING.some(([key])=>key===value);
 // The server names genres by one key; three names of the list have another key there (genreKey of src/film-search-reader.js).
 const GENRE_KEYS={'исторический':'история','музыкальный':'музыка','телефильм':'телевизионный фильм'};
 const genreKey=name=>{const lower=name.toLocaleLowerCase('ru');return GENRE_KEYS[lower]||lower;};
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

 // ---- the address ---------------------------------------------------------------------------------------------------------------------
 function readFilters(search){
  const params=new URLSearchParams(search),out={};
  const year=key=>{const value=params.get(key)??'';return /^\d{4}$/.test(value)?value:'';};
  for(const name of NAMES){
   const value=params.get(name)??'';
   // An old address or scenario names one `year`.
   out[name]=CHOICES[name]?(CHOICES[name].includes(value)?value:''):FLAGS.includes(name)?(value==='1'?'1':''):LISTS[name]?[...new Set(params.getAll(name).filter(item=>item&&LISTS[name](item)))].sort()
    :name==='from'||name==='to'?year(name)||year('year'):value.slice(0,200);
  }
  if(out.from===FIRST_YEAR)out.from='';
  out.sort=Object.hasOwn(SORTS,params.get('sort'))?params.get('sort'):'title';
  return out;
 }
 function query(filters){
  const params=new URLSearchParams();
  for(const name of NAMES)for(const value of [].concat(filters[name]??[]))if(value)params.append(name,value);
  if(filters.sort&&filters.sort!=='title')params.set('sort',filters.sort);
  return params.toString();
 }
 function apiQuery(filters,offset,limit){
  const params=new URLSearchParams(),[sort,direction]=SORTS[filters.sort];
  if(filters.watched)params.set('watched',String(filters.watched==='yes'));
  for(const name of FLAGS)if(filters[name])params.set(name,'true');
  for(const name of ['programme','release','rating','prediction'])if(filters[name])params.set(name,filters[name]);
  for(const name of Object.keys(LISTS))for(const value of filters[name])params.append(name,value);
  if(filters.from)params.set('yearFrom',filters.from);
  if(filters.to)params.set('yearTo',filters.to);
  if(filters.source===MANUAL)params.set('manual','true');else if(filters.source)params.set('sourceKey',filters.source);
  params.set('sort',sort);params.set('direction',direction);params.set('offset',String(offset));params.set('limit',String(limit));
  return params.toString();
 }
 // The years are one choice, as on the main page.
 const selected=filters=>NAMES.filter(name=>name!=='from'&&name!=='to'&&filters[name]?.length).length+(filters.from||filters.to?1:0);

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
 // The owner's own addition: a person, in the stroke of the other marks here.
 const PERSON=icon('<circle cx="12" cy="8" r="4"/><path d="M5 20c0-3.9 3.1-6 7-6s7 2.1 7 6"/>',16);
 // The external sources of one Film, opened from their count; the owner's own addition is named apart and is not one of them.
 function provenanceHTML(member,sources){
  const links=member.sources.map(key=>{const source=sources.get(key),name=esc(source?.name||key),url=webLink(source?.url);return `<li>${url?`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${name}</a>`:name}</li>`;});
  const count=links.length;
  return `<div class="collection-from">${count?`<details class="coll-sources"><summary>${LAYERS}<span>${count} ${plural(count,'источник','источника','источников')}</span>${CHEVRON}</summary><ul>${links.join('')}</ul></details>`:''}${member.manual?`<span class="collection-manual">${PERSON}<span>Добавлено мной</span></span>`:''}</div>`;
 }
 // The count line over the cards: all members, or the matching ones of all; how many of them are here is said only while the rest is on its way or failed.
 function countText({total,members},shown,filtered,partial=false){
  if(!members)return ['В списке пока нет фильмов.'];
  const of=n=>n%10===1&&n%100!==11?'фильма':'фильмов';
  if(!total)return [`Найдено 0 из ${members} ${of(members)}`,'Нет фильмов с такими условиями. Измени или сбрось фильтры.'];
  const head=filtered?`Найдено ${total} из ${members} ${of(members)}`:`${total} ${plural(total,'фильм','фильма','фильмов')}`;
  return partial&&shown<total?[head,`Показано ${shown} из ${total}`]:[head];
 }

 // ---- the page ------------------------------------------------------------------------------------------------------------------------
 const SHELL=`<button type="button" class="guide-toggle" data-collection-toggle aria-expanded="false" aria-controls="collection-side">Фильтры</button>
<div class="guide-workspace">
<aside class="guide-side" id="collection-side" aria-label="Фильтры списка"><div class="f-head"><h2>Фильтры</h2><button type="button" class="reset" data-collection-reset disabled>Сбросить</button></div>
<section class="presets" data-collection-presets></section>
${SEGMENTS.map(([name,label,options])=>`<div class="collection-group" role="group" aria-label="${label}"><span class="f-label">${label}</span><div class="f-seg">${options.map(([value,text])=>`<button type="button" data-collection-filter="${name}" data-value="${value}" aria-pressed="${!value}">${text}</button>`).join('')}</div>${name==='release'?'<p class="collection-note" data-collection-release-note hidden>Даты релиза сейчас не читаются.</p>':''}</div>`).join('')}
<div class="f-switches" role="group" aria-label="Отметки">${[['watchlist','В Watchlist'],['started','Начатые'],['lastChance','Последний шанс'],['anticipated','Особо жду'],['rare','Редкие гости']].map(([name,label])=>`<button type="button" class="f-switch" role="switch" aria-checked="false" data-collection-filter="${name}" data-value="1"><span>${label}</span><i aria-hidden="true"></i></button>`).join('')}</div>
<div class="facet-pickers">${[['lgenres','Жанры','жанр'],['lcountries','Страны','страну']].map(([kind,label,find])=>`<section class="facet-group" id="facet-group-${kind}"><button type="button" class="facet-trigger f-pick" id="facet-trigger-${kind}" data-facet="${kind}" aria-expanded="false" aria-controls="facet-panel-${kind}"><span>${label}</span><span class="facet-summary" id="summary-${kind}"></span></button><div class="facet-panel" id="facet-panel-${kind}"><input id="facet-search-${kind}" class="facet-search" type="search" placeholder="Найти" aria-label="Найти ${find}" autocomplete="off" hidden><div class="facet-body" id="facet-body-${kind}" role="group" aria-label="${label}"></div></div></section>`).join('')}</div>
<fieldset class="year-filter" data-collection-years></fieldset>
<label class="collection-select"><span class="f-label">Источник</span><select data-collection-select="source" data-all="Все источники"><option value="">Все источники</option></select></label>
</aside>
<div class="guide-main">
<a class="collection-back" href="/collections">← Все списки</a>
<div class="guide-heading"><h1 tabindex="-1" data-collection-part="name">Список</h1></div>
<div data-collection-part="progress"></div>
<div class="catalog-actions collection-tools"><button type="button" class="catalog-button" data-collection-action="add-open" aria-haspopup="dialog">Добавить фильмы</button>
<label class="collection-order"><span>Порядок</span> <select data-collection-part="sort">${Object.entries(SORTS).map(([key,[,,label]])=>`<option value="${key}">${label}</option>`).join('')}</select></label></div>
<p class="collection-status" role="status" data-collection-part="status"></p>
<div class="collection-notice" data-collection-part="notice" hidden></div>
<div class="guide-feed" data-collection-part="cards"></div>
<div class="collection-end" data-collection-part="end" aria-hidden="true"></div>
<div class="catalog-actions"><button type="button" class="catalog-button" data-collection-action="retry" hidden>Повторить</button></div>
</div></div>
<dialog class="collection-dialog" data-collection-part="dialog" aria-labelledby="collection-remove-title"><form method="dialog"><h2 id="collection-remove-title">Убрать из списка?</h2>
<p class="collection-dialog-list">Список: <strong data-collection-part="dialog-list"></strong></p>
<div class="collection-dialog-film" data-collection-part="dialog-film"></div>
<label><input type="checkbox" data-collection-part="global"> Исключить из всех списков, в том числе будущих</label>
<p class="collection-dialog-scope" role="status" data-collection-part="scope" hidden>Исключение будет действовать во всех текущих и будущих списках. Фильм останется в каталоге; Watchlist и Программа не меняются.</p>
<div class="catalog-actions"><button type="submit" value="cancel" class="catalog-button" autofocus>Отмена</button><button type="submit" value="remove" class="catalog-button collection-danger">Убрать</button></div></form></dialog>
<dialog class="collection-picker" data-collection-part="picker" aria-labelledby="collection-picker-title"></dialog>`;

 let model=null,presets=null,remembered=null,picker=null,tail=null;
 const bound=new WeakSet();
 const part=name=>model.root.querySelector(`[data-collection-part="${name}"]`);
 const action=name=>model.root.querySelector(`[data-collection-action="${name}"]`);
 const sourcesByKey=()=>new Map((model.data?.collectionSources||[]).map(source=>[source.sourceKey,source]));

 async function json(url,options){
  try{const response=await fetch(url,options);return {status:response.status,body:await response.json().catch(()=>null)};}
  catch{return {status:0,body:null};}
 }
 const command=body=>json(API,{method:'POST',headers:{'Content-Type':'application/json','X-IPTV-Admin-Action':'collections'},body:JSON.stringify(body)});

 // The options of a picker with their counts over the filtered list (the server's), as the main page orders and hides them.
 function facetItems(name){
  const data=model?.data,chosen=model?.filters[name]||[],counts=data?.facetCounts?.[name==='genre'?'genres':'countries']||{};
  const items=name==='genre'
   ?[...new Set([...CatalogSearch.GENRES,...chosen])].map(value=>({value,label:value,count:counts[genreKey(value)]||0}))
   :[...new Set([...Object.keys(counts),...chosen])].map(value=>({value,label:Countries.name(value),count:counts[value]||0}));
  return items.filter(item=>item.count||chosen.includes(item.value)).sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label,'ru'));
 }
 const facetSelected=name=>model?.filters[name]||[];
 const setFacet=(name,values)=>{if(model)change({[name]:[...values].sort()});};

 // ---- the years: the fieldset of the main page, filled from it ----
 const yearField=()=>model.root.querySelector('[data-collection-years]');
 const yearValid=(from,to,max)=>{const a=Number(from||FIRST_YEAR),b=Number(to||max);return Number.isInteger(a)&&Number.isInteger(b)&&a>=Number(FIRST_YEAR)&&b<=max&&a<=b;};
 function paintYears(){
  const box=yearField(),years=model.hooks.years;
  if(!years||!box)return;
  const max=years.max(),{from,to}=model.filters,inputs=[...box.querySelectorAll('input')];
  [from||FIRST_YEAR,to||String(max)].forEach((value,at)=>{const input=inputs[at];input.max=max;if(document.activeElement!==input)input.value=value;});
  for(const button of box.querySelectorAll('[data-coll-year-from]'))button.setAttribute('aria-pressed',String(Number(from||FIRST_YEAR)===Number(button.dataset.collYearFrom)&&Number(to||max)===(button.dataset.collYearTo==='current'?max:Number(button.dataset.collYearTo))));
 }
 function typeYears(){
  const box=yearField(),max=model.hooks.years.max(),[from,to]=[...box.querySelectorAll('input')].map(input=>input.value);
  const valid=yearValid(from,to,max),error=box.querySelector('.error');
  if(error)error.hidden=valid;
  // A year still being typed is not asked for.
  if(!valid)return;
  const next={from:from===FIRST_YEAR?'':from,to:Number(to||max)===max?'':to};
  if(next.from!==model.filters.from||next.to!==model.filters.to)change(next);
 }

 function paintFilters(){
  const {filters,data}=model,root=model.root,count=selected(filters),releaseRead=data?.sources?.release==='read';
  for(const button of root.querySelectorAll('[data-collection-filter]')){
   const name=button.dataset.collectionFilter;
   if(FLAGS.includes(name))FilterUI.paintSwitch(button,!!filters[name]);else button.setAttribute('aria-pressed',String(filters[name]===button.dataset.value));
   // A release filter cannot be answered without the facts; a chosen one stays reachable so it can be turned off.
   if(legacy(name,button.dataset.value))button.hidden=filters[name]!==button.dataset.value;
   // As on the main page, «Редкие гости» is offered only while there is an answer for it; a chosen one can be turned off.
   if(name==='rare')button.hidden=!data?.rarityAvailable&&!filters.rare;
   if(name==='release')button.disabled=!!data&&!releaseRead&&!!button.dataset.value&&filters.release!==button.dataset.value;
  }
  root.querySelector('[data-collection-release-note]').hidden=!data||releaseRead;
  const options={source:[[MANUAL,'Добавлено мной'],...(data?.collectionSources||[]).map(source=>[source.sourceKey,source.name])]};
  for(const select of root.querySelectorAll('[data-collection-select]')){
   const name=select.dataset.collectionSelect,list=options[name],value=filters[name];
   // A value from an address that this collection does not hold stays selected, and says so.
   const extra=value&&!list.some(([key])=>key===value)?[[value,value+' (нет в списке)']]:[];
   const html=`<option value="">${select.dataset.all}</option>`+[...list,...extra].map(([key,text])=>`<option value="${esc(key)}">${esc(text)}</option>`).join('');
   if(select.dataset.html!==html){select.innerHTML=html;select.dataset.html=html;}
   select.value=value;
  }
  for(const kind of ['lgenres','lcountries'])model.hooks.facets?.paint(kind);
  paintYears();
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
  const {data,items,loading,failure,appendFailed}=model;
  if(failure&&!appendFailed)return failure;
  if(!data)return 'Загружаем список…';
  if(loading&&!model.appending)return 'Обновляем список…';
  const parts=[];
  parts.push(countText(data,items.length,selected(model.filters)>0,model.appending||appendFailed).join(' · ')+(data.total&&data.members?'.':''));
  if(appendFailed)parts.push(failure);
  if(cardsFailed())parts.push('Часть сведений о фильмах не загрузилась.');
  if(data.sources.programme==='incomplete')parts.push('Программа: данные неполные.');
  if(data.sources.prediction==='incomplete')parts.push('Прогноз: данные неполные, фильмы с непрочитанным прогнозом не показаны.');
  return parts.join(' ');
 }
 function paint(){
  if(!model)return;
  const {data,failure}=model,root=model.root;
  part('name').textContent=data?.collection.name||(model.absent?'Список не найден':'Список');
  PageTitle.set(PageTitle.of(data?.collection.name||'Списки'));
  part('progress').innerHTML=data?progressHTML(data.progress,data.segments):'';
  part('status').textContent=statusText();
  paintCards();
  action('retry').hidden=model.loading||!failure&&!cardsFailed()||model.absent;
  action('add-open').disabled=!data;
  root.querySelector('.guide-workspace').setAttribute('aria-busy',String(model.loading));
  paintFilters();
  // The rest of a long list is asked when its end comes near; a failure is never repeated by scrolling.
  tail?.arm(part('end'),!model.loading&&!failure&&data?.next!=null);
 }

 // A repaint rewrites only the cards whose markup changed, so a long list keeps its place, its posters, opened descriptions and source lists, and the focus.
 function paintCards(){
  const cards=part('cards'),sources=sourcesByKey(),markup=model.items.map(member=>[member.filmId,cardHTML(member,sources)]);
  const wrap=([id,html])=>`<div class="guide-item" data-film-id="${esc(id)}">${html}</div>`;
  if(!cards.children){cards.innerHTML=markup.map(wrap).join('');return;}
  const held=new Map([...cards.children].map(node=>[node.dataset.filmId,node]));
  markup.forEach(([id,html],at)=>{
   let node=held.get(id);held.delete(id);
   if(!node){node=document.createElement('div');node.className='guide-item';node.dataset.filmId=id;}
   const changed=node.markup!==html;
   if(changed){
    const listed=!!node.querySelector('details[open]'),active=document.activeElement,focus=node.contains(active)?[...node.querySelectorAll(CONTROLS)].indexOf(active):-1;
    node.markup=html;node.innerHTML=html;
    const details=listed&&node.querySelector('details');if(details)details.open=true;
    if(focus>=0)node.querySelectorAll(CONTROLS)[focus]?.focus({preventScroll:true});
   }
   if(cards.children[at]!==node)cards.insertBefore(node,cards.children[at]||null);
   if(changed&&typeof CardAbout!=='undefined')CardAbout.fit(node);
  });
  for(const node of held.values())node.remove();
 }

 // ---- loading -------------------------------------------------------------------------------------------------------------------------
 const failureOf=(body,filters)=>body?.error==='collection_unknown'?'Такого списка нет.'
  :body?.error!=='collections_filter_unavailable'?'Список не удалось прочитать. Это не значит, что он пуст.'
  :BY_RATING.includes(filters.sort)?'Оценки сейчас не на чем посчитать: порядок по оценке или фильтр недоступны. Это не значит, что у фильмов нет оценок.':'Этот фильтр сейчас не на чем посчитать. Это не значит, что фильмов нет.';
 const joined=(list,more)=>{const seen=new Set(list.map(item=>item.filmId));return [...list,...more.filter(item=>!seen.has(item.filmId))];};
 // `more` appends the next page; anything else replaces the list at once, with at least as many films as were shown (`keep`). Only the latest call is painted.
 async function load({more=false,keep=0}={}){
  const current=model,run=++current.run;
  for(const [id,card] of current.cards)if(card.failed){current.cards.delete(id);current.fresh.delete(id);}
  let offset=more?current.data.next:0,items=more?current.items:[],body;
  Object.assign(current,{loading:true,appending:more,failure:'',appendFailed:false});paint();
  do{
   const answer=await json(API+'/'+encodeURIComponent(current.id)+'?'+apiQuery(current.filters,offset,PAGE_LIST));
   if(model!==current||run!==current.run)return;
   body=answer.body;
   if(answer.status!==200||!Array.isArray(body?.items)){
    const code=body?.error;
    Object.assign(current,{loading:false,appending:false,appendFailed:more,absent:code==='collection_unknown',failure:more?'Остальные фильмы не загрузились.':failureOf(body,current.filters)});
    if(!more){current.items=[];if(current.absent||code!=='collections_filter_unavailable')current.data=null;}
    paint();return;
   }
   // The collection changed between two pages: the pages no longer fit, so the list is read again from the start.
   if(more&&(body.total!==current.data.total||body.members!==current.data.members))return load({keep:items.length});
   items=joined(items,body.items);offset=body.next;
  }while(!more&&offset!=null&&items.length<keep);
  Object.assign(current,{data:body,items,loading:false,appending:false,absent:false});
  // The address may be the number of the list (/collections/5): reads after the first one and every command name the canonical id.
  current.id=body.collection.id;current.context.canonical?.(body.collection.number);
  // A replaced list reads its card facts again (rating, forecast, rarity and the rest): a card drawn before is shown only until then.
  if(!more)current.fresh=new Set();
  paint();readCards();
 }
 // One card read at a time, in the order of the list, until every film of it has its facts.
 async function readCards(){
  const current=model,fresh=current.fresh;
  if(current.reading===fresh)return;
  current.reading=fresh;
  for(;;){
   const ids=current.items.map(item=>item.filmId).filter(id=>!fresh.has(id)||!current.cards.has(id)).slice(0,PAGE_CARDS);
   if(!ids.length)break;
   const answer=await json('/api/guide/cards?'+ids.map(id=>'film='+encodeURIComponent(id)).join('&'));
   if(model!==current||current.fresh!==fresh)return;
   // An unanswered read is marked `failed`: it is drawn as unavailable and read again by «Повторить» or the next read of the list.
   const failed=answer.status!==200||!answer.body?.films;
   for(const id of ids){const card=answer.body?.films?.[id];current.cards.set(id,card||{state:'unavailable',failed});fresh.add(id);}
   paint();
  }
  if(current.reading===fresh)current.reading=null;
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
 function onClick(event){
  if(!model)return;
  const target=event.target,filter=target.closest?.('[data-collection-filter]');
  closeSources(target.closest?.('.coll-sources'));
  if(filter){const name=filter.dataset.collectionFilter,value=filter.dataset.value;change({[name]:FLAGS.includes(name)&&model.filters[name]?'':value});return;}
  const years=target.closest?.('[data-coll-year-from]');
  if(years){const {collYearFrom:from,collYearTo:to}=years.dataset,error=yearField().querySelector('.error');if(error)error.hidden=true;change({from:from===FIRST_YEAR?'':from,to:to==='current'?'':to});return;}
  if(target.closest?.('[data-collection-reset]')){setFilters({...readFilters(''),sort:model.filters.sort});return;}
  const toggle=target.closest?.('[data-collection-toggle]');
  if(toggle){const side=model.root.querySelector('.guide-side'),open=side.dataset.open!=='true';side.dataset.open=String(open);toggle.setAttribute('aria-expanded',String(open));return;}
  const removing=target.closest?.('[data-collection-remove]');
  if(removing){askRemove(removing.dataset.collectionRemove);return;}
  const button=target.closest?.('[data-collection-action]');
  if(button){
   const name=button.dataset.collectionAction;
   if(name==='retry')load(model.appendFailed?{more:true}:{keep:model.items.length});else if(name==='undo')undo();
   else if(name==='add-open')openPicker(button);
   return;
  }
  const more=target.closest?.('[data-guide-more]');
  if(more){const item=more.closest('.guide-item');item.classList.toggle('is-open');if(typeof CardAbout!=='undefined')CardAbout.fit(item);return;}
  // Only the poster and the title open the Film: a press anywhere else on a card does nothing (the shared handler would open it).
  if(target.closest?.('.guide-feed')&&target.closest('a[data-person-link],a.film-open,[data-started-id]'))model.hooks.click(event);
 }
 function onInput(event){if(model&&model.hooks.years&&event.target.closest?.('[data-collection-years]'))typeYears();}
 function onChange(event){
  if(!model)return;
  const select=event.target.closest?.('[data-collection-select]');
  if(select){change({[select.dataset.collectionSelect]:select.value});return;}
  if(event.target===part('global'))part('scope').hidden=!event.target.checked;
  if(event.target===part('sort'))change({sort:Object.hasOwn(SORTS,event.target.value)?event.target.value:'title'});
 }
// The picker writes by itself; the list is read again after every change it confirms.
 function openPicker(opener){
  const current=model;
  if(!current.data)return;
  document.documentElement.classList.add(LOCK);
  picker=CollectionPicker.open({dialog:part('picker'),collectionId:current.id,name:current.data.collection.name,command,
   onChanged:added=>{if(model===current)load({keep:current.items.length+added});},
   onDone:receipt=>{if(model===current)notice(receipt);},
   onClose:()=>{picker=null;unlock();if(model===current)opener.focus({preventScroll:true});}});
 }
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
   root.addEventListener('click',onClick);root.addEventListener('input',onInput);root.addEventListener('change',onChange);root.addEventListener('keydown',onKeydown);root.addEventListener('close',onClose,true);
  }
  const saved=context.navigation==='pop'||typeof FilterMemory==='undefined'?'':FilterMemory.recall('collection',context.url.search);
  const filters=readFilters(saved||context.url.search);
  if(saved)context.replace(query(filters));
  const memory=context.navigation==='pop'&&remembered?.id===context.id&&query(remembered.filters)===query(filters)?remembered:null;
  root.innerHTML=SHELL;
  model={root,context,hooks:context.hooks,id:context.id,address:context.id,filters,data:null,items:[],cards:new Map(),fresh:new Set(),loading:false,appending:false,failure:'',appendFailed:false,absent:false,run:0,undo:null,reading:null};
  context.hooks.facets?.mount();
  const years=context.hooks.years;
  if(years)yearField().innerHTML=years.html();
  tail?.disconnect();
  tail=typeof ScrollTail==='undefined'?null:ScrollTail.create({Observer:globalThis.IntersectionObserver,margin:NEAR_END,onVisible:()=>{if(model&&!model.loading&&!model.failure&&model.data?.next!=null)load({more:true});}});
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
  picker?.destroy();
  tail?.disconnect();tail=null;
  if(model.data)remembered={id:model.address,filters:model.filters,data:model.data,items:model.items,cards:model.cards,scroll:window.scrollY||0};
  if(part('dialog').open)part('dialog').close();
  unlock();
  model=null;presets=null;
 }
 return {show,hide,paint,readFilters,query,apiQuery,progressHTML,provenanceHTML,countText,facetItems,facetSelected,setFacet};
})();
