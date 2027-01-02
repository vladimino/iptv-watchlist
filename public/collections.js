'use strict';
// AIR-1261 (ADR 0321): the Collections overview, «Списки». Every number comes from GET /api/collections, computed at read time; the only writes are the
// create, rename and delete commands of POST /api/collections. What a filter cannot answer is shown as unavailable, never as an empty list.
const CollectionsPage=(()=>{
 const DEFAULTS={q:'',view:'',shows:'',watchlist:'',sort:'name'};
 // The owner's limits are stored on the site and changed in Admin; these stand in until they are read.
 const LIMITS={nearPercent:5,fewCount:5,state:'unavailable'};
 const VIEWS={half:'Больше 50%',near:'Почти завершены',few:'Осталось мало',done:'Завершены'};
 const SORTS=['name','progress','progress-desc','remaining','remaining-desc'];
 const escape=value=>String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

 const QUERY_MAX=200;
 function parse(search){
  const params=new URLSearchParams(search),get=key=>params.get(key)??'';
  return {q:get('q').slice(0,QUERY_MAX),view:Object.hasOwn(VIEWS,get('view'))?get('view'):'',shows:['archive','soon'].includes(get('shows'))?get('shows'):'',
   watchlist:get('watchlist')==='1'?'1':'',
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
  const [sort,direction]=state.sort.split('-');
  out.set('sort',sort);out.set('direction',direction||'asc');
  return out.toString();
 }
 // The search is a part of the name, case aside (ё as е). It filters the answered lists: the overview is never paged.
 const fold=text=>String(text??'').toLocaleLowerCase('ru').replace(/ё/g,'е').replace(/\s+/g,' ').trim();
 const search=(items,q)=>{const wanted=fold(q);return wanted?items.filter(item=>fold(item.name).includes(wanted)):items;};
 // The conditions of the overview as the filters of the list page (collection-page.js): always the unwatched Films.
 function listHref(id,{programme='',watchlist='',release=''}={}){
  const out=new URLSearchParams({watched:'no'});
  for(const [key,value] of Object.entries({programme,watchlist,release}))if(value)out.set(key,value);
  return '/collections/'+encodeURIComponent(id)+'?'+out;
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
 // The part of the future releases opens them in the list. Its label is the link; the segment of the bar only repeats it for the pointer.
 function bar(segments,id){
  if(!segments)return '';
  const values={...segments,unknown:segments.unknown+segments.unreadRelease};
  const shown=PARTS.filter(([key])=>values[key]>0);
  if(!shown.length)return '<div class="lists-bar" aria-hidden="true"></div>';
  const future=escape(listHref(id,{release:'unreleased'}));
  return `<div class="lists-bar">${shown.map(([key])=>key==='unreleased'?`<a class="is-${key}" style="flex-grow:${values[key]}" href="${future}" tabindex="-1" aria-hidden="true"></a>`:`<i class="is-${key}" style="flex-grow:${values[key]}" aria-hidden="true"></i>`).join('')}</div>`
   +`<ul class="lists-legend">${shown.map(([key,label])=>{const text=`${label}: <b>${values[key]}</b>`;return `<li class="is-${key}">${key==='unreleased'?`<a href="${future}">${text}</a>`:text}</li>`;}).join('')}</ul>`;
 }
 const icon=paths=>`<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
 const COUNTERS=[['archive','В архиве',{programme:'archive'},'<path d="M4 7h16v3H4zM6 10v9h12v-9M10 14h4"/>'],['soon','Скоро',{programme:'soon'},'<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>'],['watchlist','Watchlist',{watchlist:'1'},'<path d="M7 4h10v16l-5-4-5 4z"/>']];
 const PENCIL=icon('<path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4"/>'),TRASH=icon('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>');
 // Only proven, positive numbers: a zero is not shown, and an unknown one is said by the note above the cards, not drawn as zero.
 function counters(item){
  const links=COUNTERS.filter(([key])=>item.unwatched?.[key]>0).map(([key,label,filter,paths])=>`<li><a href="${escape(listHref(item.number||item.id,filter))}">${icon(paths)}<span>${label} <b>${item.unwatched[key]}</b></span></a></li>`);
  return links.length?`<ul class="lists-counters" aria-label="Не просмотрено">${links.join('')}</ul>`:'';
 }
 // Under «Показы» or «Только Watchlist»: how many unwatched Films hold all of it at once, and the way to exactly them.
 function matched(item,state){
  if(!Number.isInteger(item.matching)||!(state.shows||state.watchlist))return '';
  const what=[state.shows==='archive'?'в архиве':state.shows==='soon'?'скоро в показах':'',state.watchlist?'в Watchlist':''].filter(Boolean).join(' и ');
  return `<p class="lists-match"><span>Не смотрел, ${what}: <b>${item.matching}</b></span> <a class="lists-button" href="${escape(listHref(item.number||item.id,{programme:state.shows,watchlist:state.watchlist}))}" aria-label="Открыть «${escape(item.name)}» с этими условиями">Открыть</a></p>`;
 }
 function card(item,nearPercent,state=DEFAULTS){
  const {progress}=item,known=progress.state==='known';
  const counts=!progress.total?'Пока нет фильмов':known?`Просмотрено ${progress.watched} из ${progress.total} · осталось ${progress.total-progress.watched}`:`${films(progress.total)} · прогресс недоступен`;
  const sources=item.sourceCount?`${item.sourceCount} ${plural(item.sourceCount,'источник','источника','источников')}`:'Без внешних источников';
  return `<li class="lists-card" data-id="${escape(item.id)}">${ring(progress,nearPercent)}<div class="lists-body">`
   +`<h2><a href="/collections/${escape(encodeURIComponent(item.number||item.id))}">${escape(item.name)}</a></h2>`
   +`<p class="lists-counts">${counts}</p><p class="lists-sources">${sources}${progress.complete?' · завершён':''}</p></div>`
   +`<div class="lists-parts">${bar(item.segments,item.id)}${counters(item)}${matched(item,state)}</div>`
   +`<div class="lists-actions"><button type="button" data-rename title="Переименовать" aria-label="Переименовать «${escape(item.name)}»">${PENCIL}</button><button type="button" data-delete title="Удалить" aria-label="Удалить «${escape(item.name)}»">${TRASH}</button></div></li>`;
 }
 // What the answer could not read for the counters of its cards; a hidden counter is then not a zero.
 function countsNote(body,partial=false){
  const parts=[];
  if(body.sources?.programme==='unavailable')parts.push('Программа передач не прочитана: счётчики «В архиве» и «Скоро» не показаны.');
  else if(body.sources?.programme==='incomplete')parts.push('Программа передач прочитана не полностью: «В архиве» и «Скоро» могут быть занижены'+(partial?', а результат может быть неполным.':'.'));
  if(body.sources?.watchlist===false)parts.push('Watchlist прочитан не полностью: его счётчик показан не везде.');
  return parts.join(' ');
 }
 const UNAVAILABLE={personal:'отметки о просмотре',programme:'программу передач',watchlist:'Watchlist'};
 function failureText(status,body){
  if(body?.error==='collections_filter_unavailable')return 'Отбор сейчас недоступен: не удалось прочитать '+(UNAVAILABLE[body.message?.split(': ').pop()]??'нужные данные')+'. Это не значит, что таких списков нет.';
  if(status===403||body?.error==='owner_authorization_not_configured')return 'Нет доступа: списки открыты только владельцу.';
  return 'Списки сейчас недоступны.';
 }

 // The line above the cards of an answered read. A read that proves only part of its members never claims that nothing else matches.
 function statusText(state,body){
  const count=body.items.length,filtered=!!(state.view||state.shows||state.watchlist);
  const partial=!!state.shows&&body.sources?.programme==='incomplete';
  // The number of shown lists stands in the toolbar; «no lists at all» and «nothing found by name» have their own cards.
  let text=count||!filtered||state.q?'':partial?'Подходящие списки не найдены.':'Под выбранные фильтры не подходит ни один список.';
  return (text+' '+countsNote(body,partial)).trim();
 }
 const countText=count=>count?count+' '+plural(count,'список','списка','списков'):'';
 // Said only when the saved limits could not be read and the stand-ins are in use.
 const limitsNote=limits=>limits.state==='unavailable'?'Сохранённые пороги не прочитаны: применены '+limits.nearPercent+'% и '+limits.fewCount+' фильмов.':'';

 function mount(doc,win){
  const $=id=>doc.getElementById(id),grid=$('lists-grid'),status=$('lists-status'),dialog=$('lists-dialog');
  const stored=FilterMemory.recall('lists',win.location.search);
  let state=parse(stored||win.location.search),sequence=0,items=[],answered=null,pending=null,limits=LIMITS;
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
   FilterUI.paintSwitch($('lists-watchlist'),state.watchlist);
   if($('lists-search').value!==state.q)$('lists-search').value=state.q;
   $('lists-sort').value=state.sort;
   const chosen=[VIEWS[state.view],state.shows==='archive'?'Есть в архиве':state.shows==='soon'?'Скоро':'',state.watchlist?'Watchlist':''].filter(Boolean);
   $('lists-filter-summary').textContent=chosen.join(', ')||'Все списки';
   FilterUI.paintReset($('lists-reset'),chosen.length);
  }
  // With no list at all, the empty card replaces the toolbar and the header button.
  function frame(count,none=false,nothing=false){
   $('lists-count').textContent=countText(count);
   $('lists-none').hidden=!nothing;
   $('lists-empty').hidden=!none;$('lists-toolbar').hidden=none;$('lists-create').hidden=none;$('lists-search-panel').hidden=none;
  }
  // The cards of the answered read under the searched name.
  function show(){
   const shown=search(items,state.q),filtered=!!(state.view||state.shows||state.watchlist);
   grid.innerHTML=shown.map(item=>card(item,limits.nearPercent,state)).join('');
   frame(shown.length,!items.length&&!filtered&&!state.q,!!state.q&&!shown.length);
   status.textContent=[statusText({...state,q:state.q&&!shown.length?state.q:''},{...answered,items:shown}),limitsNote(limits)].filter(Boolean).join(' ');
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
    items=[];answered=null;grid.innerHTML='';frame(0);
    status.innerHTML=escape(failureText(response?.status,body))+' <button type="button" class="lists-button" data-retry>Повторить</button>';
    return;
   }
   items=body.items;answered=body;
   show();
  }
  function keep(patch){
   state={...state,...patch};
   win.history.replaceState(null,'',address());
   paint();
  }
  function change(patch){
   keep(patch);
   FilterMemory.save('lists',serialize(state));
   load();
  }
  // The search text is in the address and is not remembered, as on «Фильмы» and «Люди»; it needs no new read.
  function find(q){
   keep({q:q.slice(0,QUERY_MAX)});
   if(answered&&!grid.getAttribute('aria-busy'))show();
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
  $('lists-watchlist').addEventListener('click',()=>change({watchlist:state.watchlist?'':'1'}));
  $('lists-search').addEventListener('input',event=>find(event.target.value));
  $('lists-clear').addEventListener('click',()=>{find('');$('lists-search').focus();});
  $('lists-sort').addEventListener('change',event=>change({sort:event.target.value}));
  $('lists-reset').addEventListener('click',()=>change({view:'',shows:'',watchlist:''}));
  $('filter-toggle').addEventListener('click',()=>{
   const open=$('filter-toggle').getAttribute('aria-expanded')!=='true';
   $('filter-toggle').setAttribute('aria-expanded',String(open));$('filters').setAttribute('data-open',String(open));
  });
  paint();load();
 }
 return {parse,serialize,apiQuery,tone,search,listHref,card,failureText,statusText,countText,mount};
})();
if(typeof document!=='undefined'&&document.getElementById('lists-grid'))CollectionsPage.mount(document,window);
