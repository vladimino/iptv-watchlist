// ADR 0271 decision 2: the `/people` screen, the consumer of `GET /api/catalog/persons` (`person-catalog/1`, docs/reference/api/catalog.md).
// Contract with app.js (the route hook): `show(root, context)` on every entry, `hide()` before the screen is left or re-entered.
//  context = {navigation:'load'|'push'|'pop'|'back', url:URL, segment, personId, replace(href), open(href), openFilm(id)}
//  - replace(href) rewrites this entry's URL (filters) and keeps the `return` parameter; open(href) pushes a Person URL.
//  - On 'pop', location and `context.url` already name the new entry when hide() runs: key remembered pages and scroll by the URL last shown or replaced.
// What the screen promises:
//  - filters, order and paging are the server's; pages merge by Person id (the cursor is a live keyset, a moved Person can repeat) and nothing is filtered or sorted here;
//  - `next` is the only continuation. A page that adds nobody is continued at most AUTO_CONTINUE_MAX times in a row, then a button takes over; «никого» is said only without `next`;
//  - a failure is never an empty list, an unknown counter is never 0, and only the owner's click retries a failure (a stale cursor restarts the list once);
//  - Back and Forward restore the loaded pages and the scroll from memory; a reload or a deep link reads the first page. A cursor is never in the URL.
// Card links are ordinary `a[data-person-link]`: app.js opens them.
const PersonCatalog=(()=>{
 const PAGE='/people',API='/api/catalog/persons',CONTRACT='person-catalog/1';
 // The list last shown (filters, sort, search) for «К списку» of a Person page; kept across visits.
 const LAST_KEY='people.last';
 const DEBOUNCE_MS=300,AUTO_CONTINUE_MAX=3,QUERY_MAX_CHARS=200,SKELETONS=6;
 // Lists remembered for Back and Forward in one visit; the oldest is dropped, and that entry then reads its first page.
 const MEMORY_MAX=10;
 const ROLES=['actor','director','both'];
 const PRESENCE=['subscribed','watched','watchlist'];
 // «Показы»: one of `archive` and `soon`; `programme` is an old address that means both and has no segment of its own.
 const SHOWS=['archive','soon','programme'];
 const FLAGS=[...PRESENCE,...SHOWS];
 // `sort:dir`. `rare` orders are not offered, but a URL that carries one is shown as what it is.
 const ORDERS=[
  {id:'relevance:asc',label:'По релевантности',text:true},
  {id:'name:asc',label:'Имя: А-Я'},{id:'name:desc',label:'Имя: Я-А'},
  {id:'films:desc',label:'Число фильмов'},{id:'films:asc',label:'Число фильмов: с меньшего',rare:true},
  {id:'watched:desc',label:'Просмотрено'},{id:'watched:asc',label:'Просмотрено: с меньшего',rare:true},
 ];
 const NATURAL={relevance:'asc',name:'asc',films:'desc',watched:'desc'};
 const escape=value=>PersonCard.escape(value);

 // ---- state and its URL (pure) ---------------------------------------------------------------------------------------------------
 // {q, role, subscribed, watched, watchlist, archive, soon, programme, sort, dir}: sort and dir are always effective; the defaults are left out of the URL.
 const defaultSort=q=>q?'relevance':'watched';
 function normalize(input={}){
  const q=String(input.q??'').trim();
  let sort=Object.hasOwn(NATURAL,input.sort)?input.sort:defaultSort(q);
  if(sort==='relevance'&&!q)sort=defaultSort(q);
  const dir=sort!=='relevance'&&(input.dir==='asc'||input.dir==='desc')?input.dir:NATURAL[sort];
  const shows=SHOWS.find(id=>input[id]);
  return {q,role:ROLES.includes(input.role)?input.role:'',subscribed:!!input.subscribed,watched:!!input.watched,watchlist:!!input.watchlist,...Object.fromEntries(SHOWS.map(id=>[id,id===shows])),sort,dir};
 }
 function parse(search){
  const params=new URLSearchParams(String(search||''));
  return normalize({q:params.get('q'),role:params.get('role'),sort:params.get('sort')??undefined,dir:params.get('dir'),...Object.fromEntries(FLAGS.map(id=>[id,params.get(id)==='1']))});
 }
 function params(state){
  const out=new URLSearchParams();
  if(state.q)out.set('q',state.q);
  if(state.role)out.set('role',state.role);
  for(const id of FLAGS)if(state[id])out.set(id,'1');
  const reversed=state.dir!==NATURAL[state.sort];
  if(reversed||state.sort!==defaultSort(state.q))out.set('sort',state.sort);
  if(reversed)out.set('dir',state.dir);
  return out;
 }
 const withParams=(path,query)=>{const text=query.toString();return path+(text?'?'+text:'');};
 const pageHref=state=>withParams(PAGE,params(state));
 // AIR-1204: saved on the owner's own change of a filter or the order; the search text is not part of it (filter-memory.js).
 function keep(state){if(typeof FilterMemory!=='undefined')FilterMemory.save('people',params(state.sort==='relevance'?{...state,sort:defaultSort(state.q)}:state).toString());}
 const storageOf=owner=>{try{return (owner??globalThis).localStorage??null;}catch{return null;}};
 function rememberList(state,owner){try{storageOf(owner)?.setItem(LAST_KEY,params(state).toString());}catch{}}
 function lastHref(owner){let stored='';try{stored=storageOf(owner)?.getItem(LAST_KEY)||'';}catch{}return pageHref(parse(stored));}
 function requestPath(state,cursor){const query=params(state);if(cursor)query.set('cursor',cursor);return withParams(API,query);}
 // A changed text keeps an order the owner chose; the default order follows the text (relevance with it, the watched count without).
 function change(state,patch){
  const wasDefault=state.sort===defaultSort(state.q)&&state.dir===NATURAL[state.sort];
  return normalize({...state,...('q' in patch&&wasDefault?{sort:undefined,dir:undefined}:{}),...patch});
 }
 const filtered=state=>!!state.role||FLAGS.some(id=>state[id]);
 const selectedCount=state=>[state.role,state.subscribed,state.watched,state.watchlist,SHOWS.some(id=>state[id])].filter(Boolean).length;
 const NO_FILTERS=Object.freeze({role:'',...Object.fromEntries(FLAGS.map(id=>[id,false]))});
 // A saved scenario holds the filters only: no search text and no order (src/filter-presets.js keeps the same keys).
 const scenarioFilters=query=>{const state=parse(query);return Object.fromEntries(Object.keys(NO_FILTERS).map(id=>[id,state[id]]));};
 const scenarioQuery=state=>params({...state,q:'',sort:defaultSort(''),dir:NATURAL[defaultSort('')]}).toString();

 // ---- answers and texts (pure) ---------------------------------------------------------------------------------------------------
 const validPage=(http,body)=>http===200&&body?.contract===CONTRACT&&body.state==='ok'&&Array.isArray(body.items);
 function merge(items,incoming){
  const seen=new Set(items.map(item=>item.personId)),added=[];
  for(const item of incoming){if(typeof item?.personId!=='string'||!item.personId||seen.has(item.personId))continue;seen.add(item.personId);added.push(item);}
  return added;
 }
 const RETRY=['retry','Повторить'],RESET=['reset','Сбросить фильтры'],CLEAR=['clear','Очистить поиск'],BY_NAME=['by-name','Сортировать по имени'];
 // {kind, text, actions}: `stale` restarts the list, everything else is shown.
 function failure(http,body,state){
  const code=body?.contract===CONTRACT&&body.state==='error'?body.error?.code:null,reason=body?.error?.reason;
  if(code==='stale_cursor'||code==='invalid_cursor'||code==='cursor_mismatch')return {kind:'stale',text:'Каталог обновился, пока список был открыт.',actions:[RETRY]};
  if(code==='person_search_index_unbuilt')return {kind:'unavailable',text:'Поиск по имени и список сейчас недоступны. Карточки по прямой ссылке открываются.',actions:[RETRY]};
  if(code==='sort_unavailable'){
   const what=state.sort==='watched'?'Сортировка по числу просмотренных':state.sort==='films'?'Сортировка по числу фильмов':'Эта сортировка';
   return {kind:'sort',text:what+(reason==='query_too_broad'?' доступна для более точного запроса.':' сейчас недоступна.'),actions:[BY_NAME]};
  }
  if(code==='unavailable'){
   const narrowed=filtered(state),counted=state.sort==='films'||state.sort==='watched';
   return {kind:'unavailable',text:narrowed||counted
    ?'Данные для выбранных фильтров или сортировки сейчас не читаются. Это не значит, что таких людей нет.':'Каталог сейчас недоступен. Это не значит, что людей в нём нет.',actions:[RETRY,...(narrowed?[RESET]:[]),...(counted?[BY_NAME]:[])]};
  }
  if(code==='invalid_request'){
   const text=reason==='query_too_long'?`Запрос длиннее ${QUERY_MAX_CHARS} символов. Сократи его.`:reason==='query_too_many_tokens'?'В запросе слишком много слов. Сократи его.':'Запрос не принят. Измени его или сбрось фильтры.';
   return {kind:'invalid',text,actions:[...(state.q?[CLEAR]:[]),...(filtered(state)?[RESET]:[]),...(state.q||filtered(state)?[]:[RETRY])]};
  }
  return {kind:'error',text:'Не удалось загрузить список.',actions:[RETRY]};
 }
 const number=value=>value.toLocaleString('ru-RU');
 // {kind:'loading'|'ok'|'empty'|'open'|'failed', text, actions}
 function message(model){
  const {state}=model,shown=model.items.length;
  if(model.failure&&!shown)return {kind:'failed',text:model.failure.text,actions:model.failure.actions};
  if(model.loading&&!shown)return {kind:'loading',text:state.q?'Ищу…':'Загружаю список…',actions:[]};
  if(!shown&&model.next)return {kind:'open',text:'Пока никого не нашли, поиск ещё не закончен.',actions:[]};
  if(!shown){
   if(state.subscribed&&!state.q&&selectedCount(state)===1)return {kind:'empty',text:'Пока никого в «Особо жду». Нажми колокольчик у человека, чтобы добавить.',actions:[RESET]};
   if(filtered(state))return {kind:'empty',text:'Никто не подходит под выбранные фильтры.',actions:state.q?[RESET,CLEAR]:[RESET]};
   return state.q?{kind:'empty',text:'Никого не нашли. Попробуй другое написание имени.',actions:[CLEAR]}:{kind:'empty',text:'В каталоге пока нет людей.',actions:[]};
  }
  if(Number.isInteger(model.total))return {kind:'ok',text:'Найдено: '+number(Math.max(model.total,shown)),actions:[]};
  return {kind:'ok',text:model.next?`Показано: ${number(shown)}, есть ещё`:'Найдено: '+number(shown),actions:[]};
 }
 function notes(model){
  const out=[];
  if(model.restarted)out.push('Каталог обновился, список загружен заново.');
  if(model.fallback)out.push('Данные о просмотрах сейчас не читаются: список упорядочен по имени.');
  if(model.incomplete)out.push('Программа: данные неполные. Если человека нет в списке, это не значит, что его фильмов нет в программе.');
  if(model.items.some(item=>item.counters?.films==null||item.counters?.watched==null))out.push('Часть счётчиков сейчас не читается: вместо числа показано «нет данных», это не 0.');
  return out;
 }

 // ---- markup ---------------------------------------------------------------------------------------------------------------------
 // The bell is a sibling of the card link (a link may not hold a button); person-bell.js fills the slot once the subscriptions are read.
 const bellSlot=item=>typeof PersonBell==='undefined'?'':PersonBell.slot(item.personId,PersonCard.name(item));
 const itemsHTML=items=>items.map(item=>`<li>${PersonCard.card(item)}${bellSlot(item)}</li>`).join('');
 const SKELETON='<li aria-hidden="true"><span class="person-card people-skeleton"><span class="person-portrait"></span><span class="person-card-body"><i></i><i></i><i></i></span></span></li>'.repeat(SKELETONS);
 function ordersHTML(state){
  const current=state.sort+':'+state.dir;
  return ORDERS.filter(order=>order.id===current||!order.rare&&(!order.text||state.q)).map(order=>`<option value="${order.id}"${order.id===current?' selected':''}>${order.label}</option>`).join('');
 }
 function frameHTML(state){
  return `<div class="people"><h1 id="people-title" tabindex="-1" data-people-title>Люди</h1>
<label class="search-box people-search"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg><input type="search" data-people-query value="${escape(state.q)}" maxlength="${QUERY_MAX_CHARS}" placeholder="Русское или оригинальное имя" aria-label="Поиск по имени" autocomplete="off" spellcheck="false" enterkeyhint="search"></label>
<label class="catalog-sort people-sort"><span>Сортировка</span><select data-people-sort>${ordersHTML(state)}</select></label>
<div class="people-message" data-people-message><p role="status" tabindex="-1" data-people-status></p><p class="people-notes" data-people-notes hidden></p><div class="people-actions" data-people-actions hidden></div></div>
<ul class="people-list" data-people-list aria-label="Люди"></ul>
<div class="activity-tail" data-people-sentinel aria-hidden="true"></div><p class="activity-loading" role="status" data-people-loading hidden><span class="activity-spinner" aria-hidden="true"></span>Загружаем ещё…</p>
<div class="people-more"><p role="status" data-people-more-status></p><button type="button" class="catalog-button" data-people-more hidden>Показать ещё</button></div></div>`;
 }

 // ---- controller -----------------------------------------------------------------------------------------------------------------
 // deps: fetch(url, options), window (scroll position and its event), document (the focused element), timers.
 function create(deps){
  const setTimer=deps.setTimeout||((...args)=>setTimeout(...args)),clearTimer=deps.clearTimeout||(id=>clearTimeout(id));
  const memory=new Map();
  const bell=deps.bell??(typeof PersonBell==='undefined'?null:PersonBell);
  const scrollTail=deps.scrollTail??(typeof ScrollTail==='undefined'?null:ScrollTail);
  let unwatchBell=null,tail=null,root=null,context=null,view=null,model=null,timer=null,sequence=0,controller=null,scrollY=0;
  const node=name=>root.querySelector(`[data-people-${name}]`),nodes=name=>[...root.querySelectorAll(`[data-people-${name}]`)];
  const fresh=state=>({state,items:[],next:null,total:null,incomplete:false,fallback:false,autoPages:0,hold:false,auto:false,restarted:false,loading:false,failure:null});
  // The scroll of this screen is followed while it is shown: on Back the browser may already have moved the page when hide() runs.
  const onScroll=()=>{scrollY=deps.window.scrollY||0;};

  const painted=new WeakMap();
  // The sidebar (context.filters, static markup of index.html) is bound once per element; its controls act on the list shown now.
  const sidebars=new WeakMap();
  let side=null;
  // The next page loads by scrolling (the Events loader). Never after a failure; `hold` waits for the button after a restart or a page that added nobody.
  const waiting=()=>!!tail&&!!model&&model.next!==null&&!model.loading&&!model.failure&&!model.hold&&model.autoPages<scrollTail.AUTO_PAGES;
  function setHTML(element,html){if(painted.get(element)===html)return;painted.set(element,html);element.innerHTML=html;}
  // What the list is really ordered by: the name order can stand in for the default one.
  const paintOrder=()=>{const shown=model.fallback?{...model.state,sort:'name',dir:'asc'}:model.state;setHTML(view.sort,ordersHTML(shown));view.sort.value=shown.sort+':'+shown.dir;};
  function paintControls(){
   const {state}=model;
   paintSidebar();
   paintOrder();
  }
  function paintSidebar(){
   const {state}=model,count=selectedCount(state);
   if(context.summary){context.summary.hidden=false;context.summary.textContent=count?'выбрано: '+count:'Все люди';}
   if(!side)return;
   for(const button of side.role)button.setAttribute('aria-pressed',String(button.dataset.peopleRole===state.role));
   for(const button of side.presence)FilterUI.paintSwitch(button,state[button.dataset.peoplePresence]);
   // «Особо жду» exists only while the subscriptions can be read; a filter already on stays visible so that it can be switched off.
   if(side.subscribed)side.subscribed.hidden=!state.subscribed&&bell?.status()!=='ready';
   const shows=SHOWS.find(id=>state[id])||'';
   for(const button of side.shows)button.setAttribute('aria-pressed',String(button.dataset.peopleShows===shows));
   if(side.note)side.note.hidden=!state.programme;
   FilterUI.paintReset(side.reset,count);
   side.scenarios?.refresh();
  }
  function bindSidebar(panel){
   if(!panel)return null;
   let bound=sidebars.get(panel);
   if(!bound){
    const all=name=>[...panel.querySelectorAll(`[data-people-${name}]`)];
    bound={role:all('role'),presence:all('presence'),shows:all('shows'),note:panel.querySelector('[data-people-shows-note]'),subscribed:panel.querySelector('[data-people-subscribed]'),reset:panel.querySelector('[data-people-reset]')};
    const pick=patch=>{if(model)choose(patch);};
    for(const button of bound.role)button.addEventListener('click',()=>pick({role:button.dataset.peopleRole}));
    for(const button of bound.presence)button.addEventListener('click',()=>{if(model)pick({[button.dataset.peoplePresence]:!model.state[button.dataset.peoplePresence]});});
    for(const button of bound.shows)button.addEventListener('click',()=>pick({...Object.fromEntries(SHOWS.map(id=>[id,id===button.dataset.peopleShows]))}));
    bound.reset.addEventListener('click',()=>{if(model){pick(NO_FILTERS);keep(model.state);}});
    const scenarios=deps.scenarios??(typeof Scenarios==='undefined'?null:Scenarios);
    bound.scenarios=scenarios?.mount(panel.querySelector('[data-scenarios]'),{page:'people',
     getQuery:()=>model?scenarioQuery(model.state):null,
     apply:query=>{pick(scenarioFilters(query));},
     isCurrent:query=>!!model&&scenarioQuery({...model.state,...scenarioFilters(query)})===scenarioQuery(model.state)})??null;
    sidebars.set(panel,bound);
   }
   panel.hidden=false;bound.panel=panel;
   // A direct open or reload comes before the deferred reads of app.js: without this the block says «Нет сценариев» and a save is refused as a conflict.
   (deps.scenarios??(typeof Scenarios==='undefined'?null:Scenarios))?.ensure?.();
   return bound;
  }
  function paintMessage(){
   const {kind,text,actions}=message(model),extra=notes(model);
   view.message.dataset.kind=kind;
   view.status.textContent=text;
   setHTML(view.notes,extra.map(escape).join('<br>'));view.notes.hidden=!extra.length;
   setHTML(view.actions,actions.map(([id,label])=>`<button type="button" class="catalog-button" data-people-action="${id}">${label}</button>`).join(''));view.actions.hidden=!actions.length;
   // The continuation keeps its own line and its one button beside the end of the list; a failed one leaves the loaded cards in place.
   const shown=model.items.length>0,failed=shown&&model.failure,more=model.next!==null||failed;
   view.moreStatus.textContent=failed?(model.failure.kind==='error'?'Не удалось загрузить продолжение списка.':model.failure.text):'';
   const scrolling=model.loading&&model.auto;
   view.more.hidden=!more||!shown&&!!model.failure||waiting()||scrolling;
   view.loading.hidden=!scrolling;
   view.more.textContent=model.loading?'Загружаю…':failed?'Повторить':shown?'Показать ещё':'Продолжить поиск';
   view.more.setAttribute('aria-disabled',String(model.loading));
   root.setAttribute('aria-busy',String(model.loading));
   tail?.arm(view.sentinel,waiting());
  }
  const paintList=()=>{view.list.innerHTML=itemsHTML(model.items);bell?.refresh(view.list);};

  // One owner action is one sequential chain of requests. Its identity is the state it started with, and only the newest chain may touch the page.
  async function load({reset,restarts=0,auto=false}){
   controller?.abort();controller=new AbortController();
   const token=++sequence,{signal}=controller,state=model.state;
   if(reset){
    model=fresh(state);model.restarted=restarts>0;model.hold=restarts>0;
    // The previous cards stay, dimmed, until the answer; without any the skeleton has the geometry of the cards.
    if(!view.list.querySelector('.person-card')||view.list.dataset.skeleton){view.list.innerHTML=SKELETON;view.list.dataset.skeleton='1';}
   }
   if(auto)model.autoPages++;else if(!reset){model.autoPages=0;model.hold=false;}
   model.auto=auto;model.loading=true;model.failure=null;
   let first=reset,continued=0;
   paintMessage();view.list.dataset.old=String(reset);
   const settle=()=>{model.loading=false;if(first){paintList();delete view.list.dataset.skeleton;}view.list.dataset.old='false';paintMessage();};
   for(;;){
    let http=0,body=null;
    try{const response=await deps.fetch(requestPath(state,model.next),{headers:{Accept:'application/json'},signal});http=response.status;body=await response.json();}catch{}
    if(token!==sequence)return;
    if(!validPage(http,body)){
     const failed=failure(http,body,state);
     if(failed.kind==='stale'){
      if(restarts<1){
       const pressed=deps.document.activeElement===view.more;
       await load({reset:true,restarts:restarts+1});
       if(token+1!==sequence)return;
       // The restart hid the pressed button: the keyboard continues at the message about it.
       if(pressed)view.status.focus({preventScroll:true});
       if(!model.failure)view.message.scrollIntoView?.({block:'nearest'});
       return;
      }
      model.next=null;
     }
     model.failure=failed;settle();return;
    }
    const added=merge(model.items,body.items),from=model.items.length;
    model.items=model.items.concat(added);
    model.next=typeof body.next==='string'&&body.next?body.next:null;
    if(Number.isInteger(body.total))model.total=body.total;
    if(body.programme?.state==='incomplete')model.incomplete=true;
    if(body.fallbackSort==='name'){model.fallback=true;paintOrder();}
    if(!added.length&&model.next!==null&&continued<AUTO_CONTINUE_MAX){continued++;continue;}
    if(!added.length&&model.next!==null)model.hold=true;
    if(!first&&added.length){view.list.insertAdjacentHTML('beforeend',itemsHTML(added));bell?.refresh(view.list);}
    const pressed=deps.document.activeElement===view.more;
    settle();
    if(pressed&&(added.length||view.more.hidden))((view.list.children[from]||view.list.lastElementChild)?.querySelector('a')||view.status).focus({preventScroll:true});
    return;
   }
  }
  function cancelTimer(){if(timer!==null)clearTimer(timer);timer=null;}
  function apply(patch){
   cancelTimer();
   const before=model.state,next=change(before,patch);
   // Choosing the default order again while names stand in for it asks for it anew.
   const again=model.fallback&&patch.sort==='watched';
   if(pageHref(next)===pageHref(model.state)&&!again)return paintControls();
   model.state=next;if(again)model.fallback=false;paintControls();
   rememberList(next,deps.window);
   if(Object.keys(patch).some(id=>id!=='q'&&next[id]!==before[id]))keep(next);
   context.replace(pageHref(next));
   load({reset:true});
  }
  // Every control sends the text of the box with it, so a click never drops a text that is still waiting for its delay.
  const choose=patch=>apply({q:view.query.value,...patch});
  function act(action){
   if(action==='retry')load({reset:model.next===null});
   else if(action==='by-name')choose({sort:'name',dir:'asc'});
   else if(action==='clear'){view.query.value='';choose({});}
   else if(action==='reset'){choose(NO_FILTERS);keep(model.state);}
   else return;
   // The pressed button is gone: keep the keyboard position beside the result.
   view.status.focus({preventScroll:true});
  }
  function bind(){
   view.query.addEventListener('input',()=>{cancelTimer();timer=setTimer(()=>{timer=null;choose({});},DEBOUNCE_MS);});
   view.query.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing)choose({});});
   view.sort.addEventListener('change',()=>{const [sort,dir]=view.sort.value.split(':');choose({sort,dir});});
   view.actions.addEventListener('click',event=>{const button=event.target.closest?.('[data-people-action]');if(button)act(button.dataset.peopleAction);});
   view.more.addEventListener('click',()=>{if(!model.loading)load({reset:model.next===null});});
  }
  // Only a list that belongs to the current URL and has settled at least one page is worth remembering.
  function remember(){
   const key=pageHref(model.state);
   memory.delete(key);
   if(!model.items.length)return;
   const focused=deps.document.activeElement?.closest?.('a[data-person-link]')?.getAttribute('href')||null;
   memory.set(key,{bell:bell?.version()??0,model:{...model,loading:false,failure:null},scrollY,focused});
   while(memory.size>MEMORY_MAX)memory.delete(memory.keys().next().value);
  }
  function hide(){
   if(!root)return;
   cancelTimer();remember();
   sequence++;controller?.abort();controller=null;
   tail?.disconnect();tail=null;
   unwatchBell?.();unwatchBell=null;
   deps.window.removeEventListener('scroll',onScroll);
   if(side)side.panel.hidden=true;
   if(context.summary)context.summary.hidden=true;
   root=context=view=model=side=null;
  }
  function show(target,next){
   if(!target)return;
   hide();
   root=target;context=next;scrollY=0;
   // 'back' is «К списку» of a Person page: a new history entry that restores the loaded pages and the scroll like Back.
   // AIR-1204: an address without filters shows the remembered ones and names them.
   let search=next.url.search;
   // «К списку» ('back') returns the list that was left, so it takes its address as it is, as Back does.
   const saved=next.navigation==='pop'||next.navigation==='back'||typeof FilterMemory==='undefined'?'':FilterMemory.recall('people',search);
   if(saved){const href=pageHref(parse(saved));search=href.slice(PAGE.length);if(search)next.replace(href);}
   const state=parse(search),held=next.navigation==='pop'||next.navigation==='back'?memory.get(pageHref(state)):null;
   rememberList(state,deps.window);
   // A bell pressed since the «Особо жду» list was left makes that list out of date: it is read again.
   const kept=held&&!(state.subscribed&&held.bell!==(bell?.version()??0))?held:null;
   model=kept?{...kept.model}:fresh(state);
   root.innerHTML=frameHTML(state);
   view={title:node('title'),query:node('query'),sort:node('sort'),message:node('message'),status:node('status'),notes:node('notes'),actions:node('actions'),list:node('list'),moreStatus:node('more-status'),more:node('more'),sentinel:node('sentinel'),loading:node('loading')};
   tail=scrollTail?.create({Observer:deps.IntersectionObserver??deps.window.IntersectionObserver,margin:400,onVisible:()=>{if(waiting())load({reset:false,auto:true});}})??null;
   bind();
   side=bindSidebar(next.filters);paintSidebar();
   unwatchBell=bell?.watch(()=>paintSidebar())??null;
   bell?.start();
   deps.window.addEventListener('scroll',onScroll,{passive:true});
   if(!kept){if(next.navigation!=='load')view.title.focus({preventScroll:true});load({reset:true});return;}
   paintList();paintMessage();paintSidebar();
   const link=kept.focused&&[...view.list.querySelectorAll('a[data-person-link]')].find(item=>item.getAttribute('href')===kept.focused);
   (link||view.title).focus({preventScroll:true});
   scrollY=kept.scrollY;deps.window.scrollTo(0,kept.scrollY);
  }
  return {show,hide};
 }

 const screen=typeof window==='undefined'?{show(){},hide(){}}:create({fetch:(...args)=>fetch(...args),window,document});
 return {show:screen.show,hide:screen.hide,lastHref,create,parse,selectedCount,scenarioFilters,scenarioQuery,normalize,change,pageHref,requestPath,failure,message,notes,DEBOUNCE_MS,AUTO_CONTINUE_MAX,MEMORY_MAX};
})();
