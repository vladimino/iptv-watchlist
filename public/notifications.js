// AIR-1073 (ADR 0291 sections 6, 9 and 10, stage 1): the Notification Center UI over `notifications/1`: the mailbox entry in the header with its unread badge,
// the short list, the /notifications history page with the two type settings. A classic script shared by the programme page and the history page.
//
// AIR-1141: the history page can show only the unread ones, a queue: it is read from the server over the whole history and a row marked read leaves it.
// The header list is always the newest of all.
// Nothing is drawn until the feed has answered. If the feed route answers 404, no control, badge or text exists.
// Only an explicit button changes the read state: opening the list, the page or a Film changes nothing.
const Notifications=(()=>{
 const FEED='/api/notifications',SETTINGS='/api/notification-settings',PAGE='/notifications';
 const SHORT=5,PAGE_SIZE=20,ZONE='Europe/Madrid';
 const UNREAD_FEED=FEED+'?unread=1';
 const KINDS=[['anticipated','Особо жду'],['find','Исключительная находка'],['person','Любимые персоны']];
 const MAILBOX='<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 13l3-8h12l3 8v6H3z"/><path d="M3 13h5a4 4 0 0 0 8 0h5"/></svg>';
 const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));

 // ---- words ----
 const format=options=>value=>new Intl.DateTimeFormat('ru-RU',{timeZone:ZONE,...options}).format(new Date(value));
 const dayText=format({day:'numeric',month:'long'}),dayYearText=format({day:'numeric',month:'long',year:'numeric'}),timeText=format({hour:'2-digit',minute:'2-digit'}),yearOf=format({year:'numeric'});
 const dayLabel=(iso,now)=>yearOf(iso)===yearOf(now)?dayText(iso):dayYearText(iso);
 function ago(iso,now){
  const minutes=Math.floor((now-Date.parse(iso))/60000);
  if(!(minutes>=1))return 'только что';
  if(minutes<60)return minutes+' мин назад';
  if(minutes<1440)return Math.floor(minutes/60)+' ч назад';
  return dayLabel(iso,now);
 }
 // The kind of a reason is named by its label (AIR-1141): words and an icon of its own, the colour only repeats them. A bell stays the subscribe control.
 const icon=path=>`<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${path}"/></svg>`;
 const REASONS={
  anticipated:{label:'Особо жду',icon:icon('M6 3h12M6 21h12M7 3c0 5 5 6 5 9s-5 4-5 9M17 3c0 5-5 6-5 9s5 4 5 9')},
  find:{label:'Исключительная находка',icon:icon('M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z')},
  person:{label:'Любимая персона',icon:icon('M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-4 3.6-6 8-6s8 2 8 6')},
 };
 // ADR 0291 section 10: «Режиссёр: Имя», with the first known show recorded when the reason appeared.
 function personText(details,now){
  const roles=Array.isArray(details?.roles)?details.roles:[],director=roles.includes('director'),actor=roles.includes('actor');
  const role=director&&actor?'Режиссёр и актёр':director?'Режиссёр':actor?'Актёр':'';
  const name=typeof details?.name==='string'&&details.name.trim()?details.name.trim():'';
  const who=role?`${role}: ${name||'имя неизвестно'}`:name;
  const start=details?.firstShow?.startMs,channel=details?.firstShow?.channel;
  const show=Number.isFinite(start)&&start>0?`первый показ ${dayLabel(start,now)}, ${timeText(start)}${channel?', '+channel:''}`:'';
  return [who,show].filter(Boolean).join(' · ');
 }
 // What the label does not already say; empty when there is nothing to add.
 function reasonText(reason,now=Date.now()){
  if(reason?.kind==='person')return personText(reason.details,now);
  if(reason?.kind!=='find')return '';
  const rating=reason.details?.predictedRating,sure=reason.details?.confidence==='high';
  return typeof rating==='number'?`Прогноз ${rating.toFixed(1)}${sure?', уверенность высокая':''}`:'';
 }
 function availabilityText(value,now){
  const when=ms=>Number.isFinite(ms)?`${dayLabel(ms,now)}, ${timeText(ms)}`:'';
  if(value?.state==='available')return 'Доступно сейчас';
  if(value?.state==='soon'){const at=when(value.appearsAtMs??value.nextStartMs);return at?'Скоро: '+at:'Скоро';}
  if(value?.state==='unavailable')return 'Сейчас нет известных показов';
  return 'Доступность сейчас неизвестна';
 }
 // The current canonical title; the original one only as a labelled fallback, never a guess.
 function titleOf(film){
  if(film?.titleState==='resolved'&&film.title)return {text:film.title,note:''};
  if(film?.titleState==='title_conflict')return {text:film.originalTitle||'Название не определено',note:'название уточняется'};
  if(film?.titleFallback?.value)return {text:film.titleFallback.value,note:'оригинальное название'};
  return {text:'Название недоступно',note:''};
 }
 // The permanent Film page by film.id.
 const filmHref=id=>/^film:[\x21-\x7e]{1,200}$/.test(String(id))?'/film/'+encodeURIComponent(id):null;

 // The Person of a reason is a link when the reason holds its canonical id (ADR 0271 decision 1: never by name).
 function reasonMarkup(reason,text){
  const id=reason?.kind==='person'?reason.details?.personId:null,name=typeof reason?.details?.name==='string'?reason.details.name.trim():'';
  const at=id&&name?text.indexOf(name):-1;
  let href=null;try{href=typeof id==='string'?'/person/'+encodeURIComponent(id):null;}catch{}
  if(at<0||!href)return escape(text);
  return `${escape(text.slice(0,at))}<a class="notify-person" href="${escape(href)}">${escape(name)}</a>${escape(text.slice(at+name.length))}`;
 }

 // ---- rows ----
 function reasonsHtml(item,now){
  return (item.reasons||[]).map(reason=>{
   const kind=Object.hasOwn(REASONS,reason?.kind)?REASONS[reason.kind]:null;
   if(!kind)return '';
   const text=reasonText(reason,now);
   return `<span class="notify-reason"><span class="notify-kind is-${reason.kind}">${kind.icon}${kind.label}</span>`
    +(text?` <span class="notify-detail">${reasonMarkup(reason,text)}</span>`:'')+(reason.addedLater?' <em>добавлено позже</em>':'')+'</span>';
  }).join('');
 }
 function rowHtml(item,{full=false,now=Date.now(),home='/',busy=false}={}){
  const unread=!item.readAt,film=item.film||{},title=titleOf(film),path=filmHref(item.filmId);
  const href=path&&typeof ReturnHome!=='undefined'?ReturnHome.withReturn(path,home):path;
  const name=escape(title.text)+(full&&film.year?` <span class="notify-year">${escape(film.year)}</span>`:'');
  const poster=full?`<span class="notify-poster">${typeof film.poster==='string'&&/^https:\/\/[^\s"'<>]+$/.test(film.poster)?`<img src="${escape(film.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer">`:''}</span>`:'';
  const action=unread?'Прочитано':'Не прочитано';
  return `<li class="notify-item${unread?' is-unread':''}">`
   +`<span class="notify-dot" role="img" aria-label="${unread?'Не прочитано':'Прочитано'}"></span>${poster}`
   +`<div class="notify-body">${href?`<a class="notify-title" href="${escape(href)}">${name}</a>`:`<span class="notify-title">${name}</span>`}`
   +(title.note?`<span class="notify-note">${escape(title.note)}</span>`:'')
   +reasonsHtml(item,now)
   +`<span class="notify-meta">${escape(availabilityText(item.availability,now))}${full?'':' · '+escape(ago(item.createdAt,now))}</span></div>`
   +`<button type="button" class="notify-mark" data-notify-read="${Number(item.id)}" data-read="${unread}" aria-label="${escape((unread?'Отметить прочитанным: ':'Вернуть в непрочитанные: ')+title.text)}" aria-busy="${busy}">${full?action:(unread?'✓':'↺')}</button></li>`;
 }
 function listHtml(items,options){return `<ul class="notify-list">${items.map(item=>rowHtml(item,{...options,busy:options?.pending?.has(item.id)})).join('')}</ul>`;}
 function historyHtml(items,options={}){
  const now=options.now??Date.now(),days=[];
  for(const item of items){const label=dayLabel(item.createdAt,now);if(days[days.length-1]?.label!==label)days.push({label,items:[]});days[days.length-1].items.push(item);}
  return days.map(day=>`<h2 class="notify-day">${escape(day.label)}</h2>${listHtml(day.items,{...options,full:true,now})}`).join('');
 }

 // ---- state ----
 const order=(a,b)=>b.createdAt.localeCompare(a.createdAt)||b.id-a.id;
 const validFeed=data=>data?.contract==='notifications/1'&&Array.isArray(data.items);
 function store({fetch:request,now=Date.now}){
  // status: 'loading' (not answered yet), 'hidden' (404: there is no feed), 'ready', 'unavailable' (every other failure; never shown as an empty feed).
  const state={status:'loading',items:[],unread:0,latestId:null,next:null,paged:false,pending:new Set(),error:'',settings:null,settingsStatus:'loading'};
  // The unread view of the history page. `epoch` moves when the queue is started over, so an older answer is dropped; `readHere` (row id -> the number
  // of its mark) keeps a page that was requested before the mark from bringing the marked row back. A later request is believed: the row may be unread again.
  const queue=state.queue={on:false,status:'loading',items:[],latestId:null,next:null,paged:false};
  const listeners=new Set(),readHere=new Map();let marks=0,writes=0,reading=null,epoch=0,queueMore=null,queueReading=null,filling=false;
  const changed=()=>{for(const listener of listeners)listener(state);};
  async function call(url,body){
   const response=await request(url,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   return {status:response.status,data:response.ok?await response.json():null};
  }
  async function readFirst(){
   const before=writes;
   let answer;
   try{answer=await call(FEED);}catch{answer={status:0,data:null};}
   // An answer that crossed a write may be older than the write.
   if(before!==writes)return;
   if(validFeed(answer.data)){
    const page=answer.data,ids=new Set(page.items.map(item=>item.id));
    // Older pages already shown are kept only while the new first page still meets them; otherwise there would be a gap.
    const keep=state.paged&&state.items.some(item=>ids.has(item.id));
    state.items=keep?[...page.items,...state.items.filter(item=>!ids.has(item.id))].sort(order):page.items;
    if(!keep){state.next=page.next;state.paged=false;}
    state.unread=page.unread;state.latestId=page.latestId;state.status='ready';
   }else if(answer.status===404){state.status='hidden';state.items=[];state.unread=0;}
   // Only a 404 means "no feed": a server or network fault, or an unreadable answer, is shown as such with a retry.
   else state.status='unavailable';
   changed();
  }
  // `since` is `marks` at the moment the answer was requested.
  const stillUnread=(rows,since)=>rows.filter(item=>!item.readAt&&!(readHere.get(item.id)>since));
  async function readQueue(){
   const at=epoch,before=writes,since=marks;
   let answer;
   try{answer=await call(UNREAD_FEED);}catch{answer={status:0,data:null};}
   if(at!==epoch)return;
   if(validFeed(answer.data)){
    const page=answer.data,ids=new Set(page.items.map(item=>item.id)),last=page.items[page.items.length-1];
    const keep=queue.paged&&page.next!==null&&queue.items.some(item=>ids.has(item.id));
    // Of the older pages only what lies beyond the new first page is kept: anything inside it and not listed is no longer unread.
    queue.items=stillUnread(keep?[...page.items,...queue.items.filter(item=>!ids.has(item.id)&&order(last,item)<0)]:page.items,since);
    if(!keep){queue.next=page.next;queue.paged=false;}
    queue.latestId=page.latestId;queue.status='ready';
    if(before===writes)state.unread=page.unread;
   }else queue.status='unavailable';
   changed();
   await fill();
  }
  // false: nothing was added (a fault, or the queue was started over meanwhile).
  async function readQueueMore(){
   const cursor=queue.next,at=epoch,since=marks;
   let added=false;
   try{
    const {data}=await call(UNREAD_FEED+'&cursor='+encodeURIComponent(cursor));
    if(!validFeed(data))throw new Error('unreadable');
    if(at!==epoch||queue.next!==cursor)return false;
    const known=new Set(queue.items.map(item=>item.id));
    queue.items=[...queue.items,...stillUnread(data.items,since).filter(item=>!known.has(item.id))];queue.next=data.next;queue.paged=true;state.error='';added=true;
   }catch{state.error='Не удалось загрузить ещё. Попробуй ещё раз.';}
   changed();
   return added;
  }
  const moreQueue=()=>queueMore||(queueMore=readQueueMore().finally(()=>{queueMore=null;}));
  // While older unread ones exist the queue is filled up to a page, so it never looks empty before it is.
  async function fill(){
   if(filling)return;
   filling=true;
   try{while(queue.on&&queue.next&&queue.items.length<PAGE_SIZE&&await moreQueue());}finally{filling=false;}
  }
  // One read of the queue at a time; starting it over drops the read and the refill in flight.
  function loadQueue(){
   if(queueReading)return queueReading;
   const mine=queueReading=readQueue().finally(()=>{if(queueReading===mine)queueReading=null;});
   return mine;
  }
  function restartQueue(){epoch++;queueMore=null;queueReading=null;filling=false;return queue.on?loadQueue():Promise.resolve();}
  const load=()=>Promise.all([reading||(reading=readFirst().finally(()=>{reading=null;})),queue.on?loadQueue():null]);
  function setUnreadOnly(on){
   if(queue.on===on)return Promise.resolve();
   Object.assign(queue,{on,status:'loading',items:[],next:null,paged:false});
   const done=restartQueue();
   state.error='';changed();
   return on?done:load();
  }
  async function more(){
   if(queue.on){if(queue.next){await moreQueue();await fill();}return;}
   if(!state.next)return;
   const cursor=state.next;
   try{
    const {data}=await call(FEED+'?cursor='+encodeURIComponent(cursor));
    if(!validFeed(data))throw new Error('unreadable');
    if(state.next!==cursor)return;
    const known=new Set(state.items.map(item=>item.id));
    state.items=[...state.items,...data.items.filter(item=>!known.has(item.id))];state.next=data.next;state.paged=true;state.error='';
   }catch{state.error='Не удалось загрузить ещё. Попробуй ещё раз.';}
   changed();
  }
  async function write(key,url,body,apply){
   if(state.pending.has(key))return;
   state.pending.add(key);state.error='';writes++;changed();
   try{
    const {data}=await call(url,body);
    if(!data)throw new Error('refused');
    apply(data);
   }catch{state.error='Не удалось сохранить. Попробуй ещё раз.';}
   writes++;state.pending.delete(key);changed();
  }
  const setRead=(id,read)=>write(id,`${FEED}/${id}/read`,{read},data=>{
   state.items=state.items.map(item=>item.id===id?{...item,readAt:data.readAt}:item);state.unread=data.unread;
   if(data.readAt){readHere.set(id,++marks);queue.items=queue.items.filter(item=>item.id!==id);fill();}
   // Returned to unread (from the header list): its place in the queue is the server's answer.
   else{readHere.delete(id);restartQueue();}
  });
  // Bounded by the newest notification this page has seen, so one that arrived later stays unread.
  const readAll=(fromQueue=false)=>{
   const upTo=fromQueue&&queue.on?queue.latestId:state.latestId;
   if(!upTo)return Promise.resolve();
   return write('all',FEED+'/read-all',{upTo},data=>{
    const at=new Date(now()).toISOString();
    state.items=state.items.map(item=>item.id<=upTo&&!item.readAt?{...item,readAt:at}:item);state.unread=data.unread;
    queue.items=queue.items.filter(item=>item.id>upTo);queue.next=null;queue.paged=false;restartQueue();
   });
  };
  const takeSettings=data=>{
   if(data?.contract!=='notification-settings/1'||!Array.isArray(data.settings))throw new Error('unreadable');
   state.settings=Object.fromEntries(data.settings.map(row=>[row.kind,!!row.enabled]));state.settingsStatus='ready';
  };
  async function loadSettings(){
   try{takeSettings((await call(SETTINGS)).data);}catch{state.settingsStatus='unavailable';}
   changed();
  }
  const setSetting=(kind,enabled)=>write('setting:'+kind,SETTINGS,{kind,enabled},takeSettings);
  return {state,load,more,setUnreadOnly,setRead,readAll,loadSettings,setSetting,subscribe:listener=>{listeners.add(listener);}};
 }

 // ---- the page ----
 const emptyText='Пока нет уведомлений.',emptyQueueText='Непрочитанных уведомлений нет.';
 const faultHtml='<p class="notify-status" role="alert">Уведомления сейчас недоступны. <button type="button" class="notify-link" data-notify-retry>Повторить</button></p>';
 const badgeText=count=>count>99?'99+':String(count);

 function mount(doc,win,feed){
  const masthead=doc.querySelector('.masthead'),page=doc.getElementById('notify-page');
  if(!masthead)return;
  const home=()=>{
   if(typeof ReturnHome==='undefined')return '/';
   const here=new URL(win.location.href),path=here.pathname.replace(/\/+$/,'')||'/';
   // As `originTarget()` of the programme page: the «Программа» screen is returned to with its channel.
   if(path==='/guide')return ReturnHome.parseTarget(path+here.search+here.hash)||path;
   return path==='/'?ReturnHome.ofHomeLocation(here):ReturnHome.fromSearch(here.search);
  };
  const historyHref=hash=>(typeof ReturnHome==='undefined'?PAGE:ReturnHome.withReturn(PAGE,home()))+(hash||'');
  let host=null,button,panel,open=false;
  function build(){
   host=doc.createElement('div');host.className='notify';
   host.innerHTML=`<button type="button" class="notify-button" aria-haspopup="dialog" aria-expanded="false" aria-controls="notify-panel">${MAILBOX}<span class="notify-badge" aria-hidden="true" hidden></span></button>`
    +'<div class="notify-panel" id="notify-panel" role="dialog" aria-label="Уведомления" tabindex="-1" hidden></div>';
   masthead.appendChild(host);masthead.classList.add('has-notify');
   button=host.querySelector('.notify-button');panel=host.querySelector('.notify-panel');
   button.addEventListener('click',()=>{if(open)close();else show();});
  }
  function show(){open=true;render();panel.focus();feed.load();}
  function close(restore){
   if(!open)return;
   open=false;render();
   if(restore)button.focus();
  }
  // A redraw replaces the buttons; the focused one is found again so the keyboard stays in place.
  function paint(node,html){
   const active=doc.activeElement,held=active&&node.contains(active);
   const key=held&&['data-notify-read','data-notify-all','data-notify-more','data-notify-kind','data-notify-close','data-notify-retry'].map(name=>active.hasAttribute(name)?`[${name}="${active.getAttribute(name)}"]`:'').find(Boolean);
   // The row of the focused mark button may be gone (the unread view): the button that took its place keeps the keyboard there.
   const marks=()=>Array.from(node.querySelectorAll?.('[data-notify-read]')||[]),place=held?marks().indexOf(active):-1;
   node.innerHTML=html;
   if(held){const after=place<0?[]:marks();(key&&node.querySelector(key)||after[Math.min(place,after.length-1)]||node).focus({preventScroll:true});}
  }
  const allButton=state=>`<button type="button" class="notify-link" data-notify-all${state.unread?'':' aria-disabled="true"'}>Все прочитать</button>`;
  const errorHtml=state=>state.error?`<p class="notify-status" role="alert">${escape(state.error)}</p>`:'';
  function panelHtml(state){
   const body=state.status==='unavailable'&&!state.items.length?faultHtml
    :state.items.length?(state.status==='unavailable'?faultHtml:'')+listHtml(state.items.slice(0,SHORT),{home:home(),pending:state.pending}):`<p class="notify-status">${emptyText}</p>`;
   return `<div class="notify-head"><h2>Уведомления</h2>${allButton(state)}<button type="button" class="notify-close" data-notify-close aria-label="Закрыть">×</button></div>`
    +errorHtml(state)+body
    +`<div class="notify-foot"><a href="${escape(historyHref())}">Вся история →</a><a href="${escape(historyHref('#settings'))}">Настройки →</a></div>`;
  }
  function pageHtml(state){
   const queued=state.queue.on,list=queued?state.queue:state;
   if(state.status==='hidden')return faultHtml;
   if(list.status==='unavailable'&&!list.items.length)return faultHtml;
   if(list.status==='loading')return '<p class="notify-status">Загружаем…</p>';
   // An empty queue is said only when no older unread one is left to load.
   const none=queued&&list.next?'':`<p class="notify-status">${queued?emptyQueueText:emptyText}</p>`;
   return (list.status==='unavailable'?faultHtml:'')
    +(list.items.length?historyHtml(list.items,{home:home(),pending:state.pending}):none)
    +(list.next?'<button type="button" class="notify-more" data-notify-more>Показать ещё</button>':'');
  }
  function settingsHtml(state){
   if(state.settingsStatus==='unavailable')return '<p class="notify-status">Настройки сейчас недоступны.</p>';
   // The server lists `person` only once its storage exists (ADR 0291 stage 2).
   return KINDS.filter(([kind])=>kind!=='person'||state.settings&&'person' in state.settings).map(([kind,label])=>`<label class="notify-setting"><input type="checkbox" data-notify-kind="${kind}"${state.settings?.[kind]?' checked':''}${state.settings&&!state.pending.has('setting:'+kind)?'':' disabled'}><span>${label}</span></label>`).join('');
  }
  function render(){
   const state=feed.state;
   if(state.status==='loading'||state.status==='hidden'){if(host){host.hidden=true;masthead.classList.remove('has-notify');}}
   else{
    if(!host)build();
    host.hidden=false;masthead.classList.add('has-notify');
    const badge=host.querySelector('.notify-badge'),count=state.unread;
    badge.hidden=!count;badge.textContent=count?badgeText(count):'';
    button.setAttribute('aria-label',count?`Уведомления, непрочитанных: ${count}`:'Уведомления');
    button.title='Уведомления';
    button.setAttribute('aria-expanded',String(open));panel.hidden=!open;
    if(open)paint(panel,panelHtml(state));
   }
   if(page){
    paint(doc.getElementById('notify-feed'),pageHtml(state));
    doc.getElementById('notify-page-error').innerHTML=errorHtml(state);
    // aria-disabled, not disabled: a disabled button drops the keyboard focus after its own press.
    doc.getElementById('notify-read-all').setAttribute('aria-disabled',String(!state.unread));
    for(const [id,on] of [['notify-view-all',false],['notify-view-unread',true]])doc.getElementById(id).setAttribute('aria-pressed',String(state.queue.on===on));
    paint(doc.getElementById('notify-settings'),settingsHtml(state));
   }
  }
  // The choice stays in the address, as the filters of the other pages do, so a reload and Back keep it.
  function showOnly(unread){
   const url=new URL(win.location.href);
   if(unread)url.searchParams.set('show','unread');else url.searchParams.delete('show');
   win.history?.replaceState(win.history.state,'',url.pathname+url.search+url.hash);
   feed.setUnreadOnly(unread);
  }
  doc.addEventListener('click',event=>{
   const target=event.target;
   if(!target?.closest)return;
   const mark=target.closest('[data-notify-read]');
   if(mark){feed.setRead(Number(mark.getAttribute('data-notify-read')),mark.getAttribute('data-read')==='true');return;}
   const all=target.closest('[data-notify-all]');
   if(all){if(all.getAttribute('aria-disabled')!=='true')feed.readAll(all.getAttribute('id')==='notify-read-all');return;}
   const view=target.closest('[data-notify-view]');
   if(view){showOnly(view.getAttribute('data-notify-view')==='unread');return;}
   if(target.closest('[data-notify-more]')){feed.more();return;}
   if(target.closest('[data-notify-retry]')){feed.load();if(page)feed.loadSettings();return;}
   if(target.closest('[data-notify-close]'))close(true);
  });
  // A press outside closes the list. `composedPath` still holds the panel when a redraw has removed the pressed button.
  doc.addEventListener('click',event=>{if(open&&!(event.composedPath?.()||[]).includes(host))close();});
  // The list closes before the programme page follows a link inside it (that page routes clicks itself).
  doc.addEventListener('click',event=>{if(open&&event.target?.closest?.('.notify-panel a'))close();},true);
  doc.addEventListener('keydown',event=>{if(open&&event.key==='Escape'){event.preventDefault();close(true);}});
  doc.addEventListener('change',event=>{
   const box=event.target?.closest?.('[data-notify-kind]');
   if(box)feed.setSetting(box.getAttribute('data-notify-kind'),box.checked);
  });
  win.addEventListener('popstate',()=>close());
  win.addEventListener('focus',()=>feed.load());
  doc.addEventListener('visibilitychange',()=>{if(!doc.hidden)feed.load();});
  feed.subscribe(render);
  render();
  if(page&&new URL(win.location.href).searchParams.get('show')==='unread')feed.setUnreadOnly(true);
  feed.load();
  if(page){
   feed.loadSettings().then(()=>{if(win.location.hash==='#settings')doc.getElementById('settings')?.scrollIntoView?.();});
  }
 }

 return {store,mount,rowHtml,listHtml,historyHtml,reasonText,availabilityText,titleOf,filmHref,ago,badgeText};
})();

// In a browser the script runs once while the page is built; tests load the file without a current script and call the functions directly.
if(typeof document!=='undefined'&&document.currentScript&&typeof window!=='undefined'){
 Notifications.mount(document,window,Notifications.store({fetch:(url,options)=>window.fetch(url,options)}));
}
