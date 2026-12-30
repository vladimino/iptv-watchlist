'use strict';
// AIR-1261 (ADR 0321): the Collections overview, «Списки». Every number comes from GET /api/collections, computed at read time; the only writes are the
// create, rename and delete commands of POST /api/collections. What a filter cannot answer is shown as unavailable, never as an empty list.
const CollectionsPage=(()=>{
 const DEFAULTS={view:'',shows:'',watchlist:'',future:'',sort:'name'};
 // The owner's limits are stored on the site and changed in Admin; these stand in until they are read.
 const LIMITS={nearPercent:5,fewCount:5,state:'unavailable'};
 const VIEWS={half:'Больше 50%',near:'Почти завершены',few:'Осталось мало',done:'Завершены'};
 const SORTS=['name','progress','progress-desc','remaining','remaining-desc'];
 const escape=value=>String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

 function parse(search){
  const params=new URLSearchParams(search),get=key=>params.get(key)??'';
  return {view:Object.hasOwn(VIEWS,get('view'))?get('view'):'',shows:['archive','soon'].includes(get('shows'))?get('shows'):'',
   watchlist:get('watchlist')==='1'?'1':'',future:get('future')==='1'?'1':'',
   sort:SORTS.includes(get('sort'))?get('sort'):DEFAULTS.sort};
 }
 function serialize(state){
  const out=new URLSearchParams();
  for(const [key,value] of Object.entries(state))if(value!==DEFAULTS[key])out.set(key,value);
  return out.toString();
 }
 function apiQuery(state,limits=LIMITS){
  const out=new URLSearchParams();
  if(state.view==='half')out.set('overHalf','true');
  if(state.view==='near')out.set('remainingPercentBelow',String(limits.nearPercent));
  if(state.view==='few')out.set('remainingCountBelow',String(limits.fewCount));
  if(state.view==='done')out.set('completed','true');
  if(state.shows)out.set('programme',state.shows);
  if(state.watchlist)out.set('watchlist','true');
  if(state.future)out.set('release','unreleased');
  const [sort,direction]=state.sort.split('-');
  out.set('sort',sort);out.set('direction',direction||'asc');
  return out.toString();
 }
 // The colour of the ring: exact counts, never the floored percent. Blue follows the «почти завершены» limit.
 function tone(progress,nearPercent){
  if(progress.state!=='known')return 'unknown';
  const {watched,total}=progress;
  if(!watched)return 'gray';
  if(watched===total)return 'green';
  if((total-watched)*100<nearPercent*total)return 'blue';
  return watched*100<25*total?'red':'yellow';
 }
 const plural=(n,one,few,many)=>n%10===1&&n%100!==11?one:n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?few:many;
 const films=n=>n+' '+plural(n,'фильм','фильма','фильмов');

 function ring(progress,nearPercent){
  const known=progress.state==='known',percent=known?progress.percent:0,colour=tone(progress,nearPercent);
  // A started list shows an arc even below one percent.
  const arc=known&&progress.watched?Math.max(percent,1):0;
  return `<div class="lists-ring is-${colour}" role="img" aria-label="${known?'Просмотрено '+percent+'%':'Прогресс недоступен'}">`
   +`<svg viewBox="0 0 40 40" aria-hidden="true"><circle class="track" cx="20" cy="20" r="17"/><circle class="arc" cx="20" cy="20" r="17" pathLength="100" stroke-dasharray="${arc} ${100-arc}"/></svg><b>${known?percent+'%':'—'}</b></div>`;
 }
 const PARTS=[['watched','Просмотрено'],['released','Вышли, не просмотрены'],['unreleased','Будущие'],['unknown','Дата выхода неизвестна']];
 function bar(segments){
  if(!segments)return '';
  const values={...segments,unknown:segments.unknown+segments.unreadRelease};
  const shown=PARTS.filter(([key])=>values[key]>0);
  if(!shown.length)return '<div class="lists-bar" aria-hidden="true"></div>';
  return `<div class="lists-bar" aria-hidden="true">${shown.map(([key])=>`<i class="is-${key}" style="flex-grow:${values[key]}"></i>`).join('')}</div>`
   +`<ul class="lists-legend">${shown.map(([key,label])=>`<li class="is-${key}">${label}: <b>${values[key]}</b></li>`).join('')}</ul>`;
 }
 function card(item,nearPercent){
  const {progress}=item,known=progress.state==='known';
  const counts=!progress.total?'Пока нет фильмов':known?`Просмотрено ${progress.watched} из ${progress.total} · осталось ${progress.total-progress.watched}`:`${films(progress.total)} · прогресс недоступен`;
  const sources=item.sourceCount?`${item.sourceCount} ${plural(item.sourceCount,'источник','источника','источников')}`:'Без внешних источников';
  return `<li class="lists-card" data-id="${escape(item.id)}">${ring(progress,nearPercent)}<div class="lists-body">`
   +`<h2><a href="/collections/${escape(encodeURIComponent(item.id))}">${escape(item.name)}</a></h2>`
   +`<p class="lists-counts">${counts}</p><p class="lists-sources">${sources}${progress.complete?' · завершён':''}</p></div>`
   +`<div class="lists-parts">${bar(item.segments)}</div>`
   +`<div class="lists-actions"><button type="button" data-rename aria-label="Переименовать «${escape(item.name)}»">Переименовать</button><button type="button" data-delete aria-label="Удалить «${escape(item.name)}»">Удалить</button></div></li>`;
 }
 const UNAVAILABLE={personal:'отметки о просмотре',programme:'программу передач',watchlist:'Watchlist',release:'даты выхода'};
 function failureText(status,body){
  if(body?.error==='collections_filter_unavailable')return 'Отбор сейчас недоступен: не удалось прочитать '+(UNAVAILABLE[body.message?.split(': ').pop()]??'нужные данные')+'. Это не значит, что таких списков нет.';
  if(status===403||body?.error==='owner_authorization_not_configured')return 'Нет доступа: списки открыты только владельцу.';
  return 'Списки сейчас недоступны.';
 }

 // The line above the cards of an answered read. A read that proves only part of its members never claims that nothing else matches.
 function statusText(state,body){
  const count=body.items.length,filtered=!!(state.view||state.shows||state.watchlist||state.future);
  const partial=!!state.shows&&body.sources?.programme==='incomplete';
  // The number of shown lists stands in the toolbar, and «no lists at all» has its own card.
  let text=count||!filtered?'':partial?'Подходящие списки не найдены.':'Под выбранные фильтры не подходит ни один список.';
  if(partial)text+=' Программа передач прочитана не полностью, поэтому результат может быть неполным.';
  // A missing date is never counted as a future release, so the answer of that filter can be incomplete.
  if(state.future&&body.sources?.release==='read')text+=' Фильмы с неизвестной датой выхода не считаются будущими.';
  return text.trim();
 }
 const countText=count=>count?count+' '+plural(count,'список','списка','списков'):'';
 // Said only when the saved limits could not be read and the stand-ins are in use.
 const limitsNote=limits=>limits.state==='unavailable'?'Сохранённые пороги не прочитаны: применены '+limits.nearPercent+'% и '+limits.fewCount+' фильмов.':'';

 function mount(doc,win){
  const $=id=>doc.getElementById(id),grid=$('lists-grid'),status=$('lists-status'),dialog=$('lists-dialog');
  const stored=FilterMemory.recall('lists',win.location.search);
  let state=parse(stored||win.location.search),sequence=0,items=[],pending=null,limits=LIMITS;
  // Read until it succeeds once; a failed read keeps the stand-in and the next load asks again.
  async function readLimits(){
   if(limits.state!=='unavailable')return;
   try{
    const response=await win.fetch('/api/collections/limits',{credentials:'same-origin'}),body=await response.json();
    if(response.ok&&Number.isInteger(body?.nearPercent)&&Number.isInteger(body?.fewCount))limits=body;
   }catch{}
  }
  const nav=$('nav-lists');nav?.setAttribute('aria-current','page');
  const address=()=>ReturnHome.keep('/collections'+(serialize(state)?'?'+serialize(state):''),win.location.search);
  if(stored)win.history.replaceState(null,'',address());

  function paint(){
   for(const button of doc.querySelectorAll('[data-view]'))button.setAttribute('aria-pressed',String(button.dataset.view===state.view));
   for(const button of doc.querySelectorAll('[data-shows]'))button.setAttribute('aria-pressed',String(button.dataset.shows===state.shows));
   FilterUI.paintSwitch($('lists-watchlist'),state.watchlist);FilterUI.paintSwitch($('lists-future'),state.future);
   $('lists-sort').value=state.sort;
   const chosen=[VIEWS[state.view],state.shows==='archive'?'Есть в архиве':state.shows==='soon'?'Скоро':'',state.watchlist?'Watchlist':'',state.future?'Будущие':''].filter(Boolean);
   $('lists-filter-summary').textContent=chosen.join(', ')||'Все списки';
   FilterUI.paintReset($('lists-reset'),chosen.length);
  }
  // With no list at all, the empty card replaces the toolbar and the header button.
  function frame(count,none=false){
   $('lists-count').textContent=countText(count);
   $('lists-empty').hidden=!none;$('lists-toolbar').hidden=none;$('lists-create').hidden=none;
  }
  async function load(){
   const run=++sequence;
   grid.setAttribute('aria-busy','true');
   await readLimits();
   if(run!==sequence)return;
   let response,body;
   try{response=await win.fetch('/api/collections?'+apiQuery(state,limits),{credentials:'same-origin'});body=await response.json();}catch{}
   if(run!==sequence)return;
   grid.removeAttribute('aria-busy');
   if(!response?.ok||!Array.isArray(body?.items)){
    items=[];grid.innerHTML='';frame(0);
    status.innerHTML=escape(failureText(response?.status,body))+' <button type="button" class="lists-button" data-retry>Повторить</button>';
    return;
   }
   items=body.items;
   grid.innerHTML=items.map(item=>card(item,limits.nearPercent)).join('');
   frame(items.length,!items.length&&!(state.view||state.shows||state.watchlist||state.future));
   status.textContent=[statusText(state,body),limitsNote(limits)].filter(Boolean).join(' ');
  }
  function change(patch){
   state={...state,...patch};
   win.history.replaceState(null,'',address());
   FilterMemory.save('lists',serialize(state));
   paint();load();
  }

  async function send(command){
   let response,body;
   try{response=await win.fetch('/api/collections',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-IPTV-Admin-Action':'collections'},body:JSON.stringify(command)});body=await response.json();}catch{}
   if(response?.ok)return '';
   if(body?.error==='collection_invalid')return 'Название не принято.';
   if(body?.error==='collection_unknown')return 'Этого списка уже нет. Обнови страницу.';
   if(response?.status===403)return 'Нет доступа: списки меняет только владелец.';
   return 'Не удалось сохранить. Можно повторить.';
  }
  // `command(name)` builds the command of this dialog; a repeated submit sends the same id, so it repeats nothing.
  function ask({title,text='',name=null,confirm,command}){
   pending={command,named:name!==null};
   $('lists-dialog-title').textContent=title;
   $('lists-dialog-text').textContent=text;$('lists-dialog-text').hidden=!text;
   $('lists-dialog-name').hidden=name===null;$('lists-name').value=name??'';
   $('lists-confirm').textContent=confirm;$('lists-confirm').disabled=false;
   $('lists-dialog-error').textContent='';
   dialog.showModal();
   (name===null?$('lists-cancel'):$('lists-name')).focus();
  }
  $('lists-form').addEventListener('submit',async event=>{
   event.preventDefault();
   const current=pending,name=$('lists-name').value.trim();
   if(!current||$('lists-confirm').disabled)return;
   if(current.named&&!name){$('lists-dialog-error').textContent='Введи название.';return;}
   $('lists-confirm').disabled=true;
   const failure=await send(current.command(name));
   // The dialog was closed while the command was on its way: it may have been stored, so the list is read again.
   if(pending!==current){await load();return;}
   if(failure){$('lists-dialog-error').textContent=failure;$('lists-confirm').disabled=false;return;}
   dialog.close();await load();
  });
  $('lists-cancel').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('close',()=>{pending=null;});
  for(const button of ['lists-create','lists-create-first'])$(button).addEventListener('click',()=>{const id='collection:'+win.crypto.randomUUID();ask({title:'Новый список',name:'',confirm:'Создать',command:name=>({action:'create',id,name})});});
  grid.addEventListener('click',event=>{
   const button=event.target.closest('[data-rename],[data-delete]'),id=button?.closest('[data-id]')?.dataset.id,item=items.find(entry=>entry.id===id);
   if(!item)return;
   if(button.hasAttribute('data-rename'))ask({title:'Переименовать список',name:item.name,confirm:'Сохранить',command:name=>({action:'rename',collectionId:id,name})});
   else ask({title:'Удалить список «'+item.name+'»?',text:'Удалятся состав списка, его локальные исключения и отчёты импорта. Фильмы, оценки и Watchlist не меняются. Отменить удаление нельзя.',confirm:'Удалить',command:()=>({action:'delete',collectionId:id})});
  });
  status.addEventListener('click',event=>{if(event.target.closest('[data-retry]')){status.textContent='Загружаем…';load();}});
  for(const button of doc.querySelectorAll('[data-view]'))button.addEventListener('click',()=>change({view:button.dataset.view}));
  for(const button of doc.querySelectorAll('[data-shows]'))button.addEventListener('click',()=>change({shows:button.dataset.shows}));
  for(const [id,key] of [['lists-watchlist','watchlist'],['lists-future','future']])$(id).addEventListener('click',()=>change({[key]:state[key]?'':'1'}));
  $('lists-sort').addEventListener('change',event=>change({sort:event.target.value}));
  $('lists-reset').addEventListener('click',()=>change({view:'',shows:'',watchlist:'',future:''}));
  $('filter-toggle').addEventListener('click',()=>{
   const open=$('filter-toggle').getAttribute('aria-expanded')!=='true';
   $('filter-toggle').setAttribute('aria-expanded',String(open));$('filters').setAttribute('data-open',String(open));
  });
  paint();load();
 }
 return {parse,serialize,apiQuery,tone,card,failureText,statusText,countText,mount};
})();
if(typeof document!=='undefined'&&document.getElementById('lists-grid'))CollectionsPage.mount(document,window);
