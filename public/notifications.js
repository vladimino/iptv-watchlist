// AIR-1073 (ADR 0291 sections 6, 9 and 10, stage 1) and AIR-1143: the Notification Center UI over `notifications/2`: the mailbox entry in the header with its
// unread badge, the short list, the /notifications history page with the type settings. A classic script shared by the programme page and the history page.
//
// Both lists are grouped by the reason («Особо жду», one group per favourite Person, exceptional finds); the server decides the group and counts it over the whole
// feed (14 days, plus unread «Особо жду»; AIR-1148). The page shows the first rows of each group and loads the rest per group. The header list holds the unread groups only.
// Nothing is drawn until the feed has answered. If the feed route answers 404, no control, badge or text exists.
// Only an explicit button changes the read state, and marking a group or everything asks first: it cannot be undone with one press.
const Notifications=(()=>{
 const FEED='/api/notifications',SETTINGS='/api/notification-settings',PAGE='/notifications';
 const MENU=FEED+'?brief=1&unread=1';
 const ZONE='Europe/Madrid';
 const KINDS=[['anticipated','Особо жду'],['find','Исключительная находка'],['person','Любимые персоны']];
 const svg=(path,size=16,width=2)=>`<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${path}"/></svg>`;
 const MAILBOX=svg('M3 13l3-8h12l3 8v6H3zM3 13h5a4 4 0 0 0 8 0h5',22,1.7);
 const ENVELOPE=svg('M3 10l9-7 9 7v10H3zM3 10l9 7 9-7');   // an open envelope: «mark read»
 // The bell is the one of «Особо жду» (app.js); the diamond marks a find, a star being a rating.
 const ICONS={anticipated:'M6 16V11a6 6 0 0112 0v5l2 2H4zM10 21h4',person:'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-4 3.6-6 8-6s8 2 8 6',find:'M6 4h12l4 5-10 11L2 9zM2 9h20M9 4L8 9l4 11 4-11-1-5'};
 const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));

 // ---- words ----
 const format=options=>value=>new Intl.DateTimeFormat('ru-RU',{timeZone:ZONE,...options}).format(new Date(value));
 const shortDay=format({day:'numeric',month:'short'}),timeText=format({hour:'2-digit',minute:'2-digit'}),yearOf=format({year:'numeric'}),dayKey=format({year:'numeric',month:'2-digit',day:'2-digit'});
 const dayText=(value,now)=>shortDay(value).replace('.','')+(yearOf(value)===yearOf(now)?'':' '+yearOf(value).replace(/\D/g,''));
 const dateTime=(value,now)=>`${dayText(value,now)}, ${timeText(value)}`;
 // The previous Madrid day is found through noon, so a 23-hour or 25-hour day does not skip or repeat one.
 function addedText(iso,now){
  const day=dayKey(iso);
  if(day===dayKey(now))return 'сегодня, '+timeText(iso);
  if(day===dayKey(now-24*3600000))return 'вчера, '+timeText(iso);
  return dateTime(iso,now);
 }
 const plural=(count,one,few,many)=>{const tens=count%100,ones=count%10;return tens>10&&tens<15?many:ones===1?one:ones>1&&ones<5?few:many;};
 const notificationsText=count=>`${count} ${plural(count,'уведомление','уведомления','уведомлений')}`;
 const unreadText=count=>`${count} ${plural(count,'непрочитанное','непрочитанных','непрочитанных')}`;
 const markedText=count=>`${notificationsText(count)} ${plural(count,'будет помечено прочитанным','будут помечены прочитанными','будут помечены прочитанными')}.`;
 function showText(show,now=Date.now()){
  const at=Number.isFinite(show?.startMs)?dateTime(show.startMs,now)+(show.channel?' · '+show.channel:''):'';
  if(show?.state==='recording'&&at)return 'Запись есть: '+at;
  if(show?.state==='soon'&&at)return 'Скоро: '+at;
  // A show further than 24 hours ahead is not «Скоро» (ADR 0114).
  if(show?.state==='later'&&at)return 'В программе: '+at;
  if(show?.state==='none')return 'Сейчас нет известных показов';
  return 'Показы сейчас неизвестны';
 }
 // The current canonical title; the original one only as a labelled fallback, never a guess.
 function titleOf(film){
  if(film?.titleState==='resolved'&&film.title)return {text:film.title,note:''};
  if(film?.titleState==='title_conflict')return {text:film.originalTitle||'Название не определено',note:'название уточняется'};
  if(film?.titleFallback?.value)return {text:film.titleFallback.value,note:'оригинальное название'};
  return {text:'Название недоступно',note:''};
 }
 // The permanent Film page by film.id; a Person page by its canonical id (ADR 0271 decision 1: never by name).
 const filmHref=id=>/^film:[\x21-\x7e]{1,200}$/.test(String(id))?'/film/'+encodeURIComponent(id):null;
 const personHref=id=>/^person:[\x21-\x7e]{1,300}$/.test(String(id))?'/person/'+encodeURIComponent(id):null;
 const personName=person=>typeof person?.name==='string'&&person.name.trim()?person.name.trim():'Имя неизвестно';

 // ---- groups and rows ----
 const groupTitle=group=>group.kind==='person'?personName(group.person):group.kind==='anticipated'?'Особо жду':'Исключительные находки';
 function groupNameHtml(group){
  const href=group.kind==='person'?personHref(group.person?.id):null,text=escape(groupTitle(group));
  return svg(ICONS[group.kind]||ICONS.find)+(href?`<a href="${escape(href)}">${text}</a>`:`<span>${text}</span>`);
 }
 // What a row says beyond its group: the other reasons of the Film, the predicted rating of a find, and that a reason came later (ADR 0291 decision 4).
 function subLine(item,group){
  const parts=[];
  if(group.kind==='find'&&typeof item.find?.predictedRating==='number')parts.push(`прогноз ${item.find.predictedRating.toFixed(1)}${item.find.confidence==='high'?', уверенность высокая':''}`);
  const also=(item.also||[]).map(reason=>{
   if(reason.kind==='anticipated')return 'Особо жду';
   if(reason.kind==='person'){const href=personHref(reason.person?.id),name=escape(personName(reason.person));return href?`<a href="${escape(href)}">${name}</a>`:name;}
   return reason.kind==='find'?'исключительная находка'+(typeof item.find?.predictedRating==='number'?` (прогноз ${item.find.predictedRating.toFixed(1)})`:''):'';
  }).filter(Boolean);
  if(also.length)parts.push('также: '+also.join(', '));
  if(item.addedLater)parts.push('<em>причина добавлена позже</em>');
  return parts.join(' · ');
 }
 function rowHtml(item,group,{now=Date.now(),home='/',busy=false,dot=true}={}){
  const unread=!item.readAt,film=item.film||{},title=titleOf(film),path=filmHref(item.filmId);
  const href=path&&typeof ReturnHome!=='undefined'?ReturnHome.withReturn(path,home):path;
  const name=escape(title.text)+(film.year?` <span class="notify-year">${escape(film.year)}</span>`:'');
  const poster=typeof film.poster==='string'&&/^https:\/\/[^\s"'<>]+$/.test(film.poster)?`<img src="${escape(film.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer">`:'';
  const sub=subLine(item,group);
  return `<li class="notify-item${unread?' is-unread':''}">`
   +`<span class="notify-poster">${poster}</span>`
   +`<div class="notify-body">${dot?`<span class="notify-dot" role="img" aria-label="${unread?'Не прочитано':'Прочитано'}"></span>`:''}${href?`<a class="notify-title" href="${escape(href)}">${name}</a>`:`<span class="notify-title">${name}</span>`}`
   +(title.note?`<span class="notify-note">${escape(title.note)}</span>`:'')+(sub?`<span class="notify-sub">${sub}</span>`:'')+'</div>'
   +`<p class="notify-show">${escape(showText(item.showing,now))}</p>`
   +`<p class="notify-added"><span>добавлено</span> <span>${escape(addedText(item.createdAt,now))}</span></p>`
   +`<button type="button" class="notify-mark" data-notify-read="${Number(item.id)}" data-read="${unread}" aria-label="${escape((unread?'Отметить прочитанным: ':'Вернуть в непрочитанные: ')+title.text)}" title="${unread?'Отметить прочитанным':'Вернуть в непрочитанные'}" aria-busy="${busy}">${unread?'✓':'↺'}</button></li>`;
 }
 function groupHtml(group,{now=Date.now(),home='/',pending=new Set(),unreadView=false}={}){
  const counts=unreadView?unreadText(group.count):notificationsText(group.count)+(group.unread?' · '+unreadText(group.unread):'');
  const meta=(group.kind==='person'?'Любимая персона · ':'')+counts;
  const rest=group.count-group.items.length;
  return `<section class="notify-group is-${group.kind}">`
   +`<header class="notify-group-head"><h2 class="notify-group-name">${groupNameHtml(group)}</h2><span class="notify-group-meta">${escape(meta)}</span>`
   +`<button type="button" class="notify-action" data-notify-group-read="${escape(group.key)}" aria-label="${escape('Пометить группу прочитанной: '+groupTitle(group))}"${group.unread?'':' aria-disabled="true"'}>${ENVELOPE}<span>Пометить группу прочитанной</span></button></header>`
   +`<ul class="notify-list">${group.items.map(item=>rowHtml(item,group,{now,home,busy:pending.has(item.id),dot:!unreadView})).join('')}</ul>`
   +(group.next?`<button type="button" class="notify-more" data-notify-group-more="${escape(group.key)}">Показать ещё${rest>0?' · осталось '+rest:''}</button>`:'')
   +'</section>';
 }
 function menuHtml(groups,{now=Date.now(),history=PAGE}={}){
  return `<ul class="notify-menu">${groups.map(group=>`<li class="notify-group is-${group.kind}"><div><p class="notify-group-name">${groupNameHtml(group)}</p>`
   +`<a class="notify-menu-link" href="${escape(history)}"><span>${escape(group.items.map(item=>titleOf(item.film).text).join(', '))}${group.count>group.items.length?'…':''}</span><span>последнее: ${escape(addedText(group.latestAt,now))}</span></a></div>`
   +`<span class="notify-menu-count" aria-label="${escape(unreadText(group.count))}">${Number(group.count)}</span></li>`).join('')}</ul>`;
 }

 // ---- state ----
 const validFeed=data=>data?.contract==='notifications/2'&&(Array.isArray(data.groups)||Array.isArray(data.items));
 function store({fetch:request,now=Date.now}){
  // status: 'loading' (not answered yet), 'hidden' (404: there is no feed), 'ready', 'unavailable' (every other failure; never shown as an empty feed).
  // `menuUnread` and `latestId` are one header read: the count and the bound of its "mark all".
 const state={status:'loading',unread:0,total:0,latestId:null,menuUnread:0,menu:[],pending:new Set(),error:'',settings:null,settingsStatus:'loading'};
  // The history page's view. `latestId` is the newest notification of the moment the view was read: the bound of its "mark" buttons and of its later pages,
  // so `unread` and the group counts are what those buttons mark.
  const view=state.view={active:false,unreadOnly:false,status:'loading',groups:[],nextGroups:null,latestId:null,unread:0};
  // `writes` moves with every write, so an answer that crossed one is not believed; `epoch` moves when the view is started over.
  const listeners=new Set();let writes=0,epoch=0,opened=0,menuReading=null,viewReading=null;const loadingMore=new Set();
  const changed=()=>{for(const listener of listeners)listener(state);};
  async function call(url,body){
   const response=await request(url,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   return {status:response.status,data:response.ok?await response.json():null};
  }
  // A read that crossed a write is asked again, a few times at most.
  async function fresh(url){
   for(let attempt=0;;attempt++){
    const before=writes;
    let answer;
    try{answer=await call(url);}catch{answer={status:0,data:null};}
    if(before===writes||attempt===2)return answer;
   }
  }
  const viewUrl=(extra='',upTo=null)=>{const query=[view.unreadOnly?'unread=1':'',extra,upTo?'upTo='+upTo:''].filter(Boolean).join('&');return query?FEED+'?'+query:FEED;};
  async function readMenu(){
   const answer=await fresh(MENU);
   if(validFeed(answer.data)){
    state.menu=answer.data.groups;state.unread=answer.data.unread;state.total=answer.data.total;state.latestId=answer.data.latestId;state.menuUnread=answer.data.unread;state.status='ready';
   }else if(answer.status===404){state.status='hidden';state.menu=[];state.unread=0;}
   // Only a 404 means "no feed": a server or network fault, or an unreadable answer, is shown as such with a retry.
   else state.status='unavailable';
   changed();
  }
  // The pages the owner has opened, read again over a fresh first page: rows, titles, names, showings and groups are current. null: a page could not be read.
  async function reopen(first){
   const bound=first.latestId;let groups=first.groups,next=first.nextGroups;
   while(next&&groups.length<view.groups.length){
    const {data}=await fresh(viewUrl('cursor='+encodeURIComponent(next),bound));
    if(!validFeed(data))return null;
    const known=new Set(groups.map(group=>group.key));
    groups=[...groups,...data.groups.filter(group=>!known.has(group.key))];next=data.nextGroups;
   }
   for(const group of groups){
    const held=view.groups.find(found=>found.key===group.key);
    while(held&&group.next&&group.items.length<held.items.length){
     const {data}=await fresh(viewUrl('group='+encodeURIComponent(group.key)+'&cursor='+encodeURIComponent(group.next),bound));
     if(!validFeed(data))return null;
     const known=new Set(group.items.map(item=>item.id));
     group.items=[...group.items,...data.items.filter(item=>!known.has(item.id))];group.next=data.next;
    }
   }
   return {groups,nextGroups:next};
  }
  // `keep`: a background refresh keeps what the owner has opened.
  async function readView(keep){
   const at=epoch;
   // A mark or a "show more" that finished meanwhile starts the read over; after a few tries the shown view stays.
   for(let attempt=0;attempt<3;attempt++){
    const before=writes+opened;
    const {data}=await fresh(viewUrl());
    if(at!==epoch)return;
    if(!validFeed(data)){view.status='unavailable';break;}
    let pages=data;
    if(keep&&view.status==='ready'){
     pages=await reopen(data);
     if(at!==epoch)return;
     if(!pages)break;
     if(before!==writes+opened)continue;
    }
    state.unread=data.unread;state.total=data.total;
    Object.assign(view,{status:'ready',groups:pages.groups,nextGroups:pages.nextGroups,latestId:data.latestId,unread:data.unread});
    break;
   }
   changed();
  }
  const loadMenu=()=>menuReading||(menuReading=readMenu().finally(()=>{menuReading=null;}));
  function loadView(keep=true){
   if(!view.active)return null;
   if(viewReading)return viewReading;
   const mine=viewReading=readView(keep).finally(()=>{if(viewReading===mine)viewReading=null;});
   return mine;
  }
  const load=()=>Promise.all([loadMenu(),loadView()]);
  function restartView(){epoch++;viewReading=null;loadingMore.clear();return loadView(false);}
  function openView(unreadOnly){
   if(view.active&&view.unreadOnly===unreadOnly)return Promise.resolve();
   Object.assign(view,{active:true,unreadOnly,status:'loading',groups:[],nextGroups:null,latestId:null});
   state.error='';
   const done=restartView();
   changed();
   return done;
  }
  async function loadMore(key,url,apply){
   if(loadingMore.has(key))return;
   loadingMore.add(key);
   const at=epoch;
   const {data}=await fresh(url);
   if(at===epoch){
    loadingMore.delete(key);
    if(validFeed(data)){state.error='';apply(data);opened++;}else state.error='Не удалось загрузить ещё. Попробуй ещё раз.';
    changed();
   }
  }
  const moreGroups=()=>view.nextGroups?loadMore('groups',viewUrl('cursor='+encodeURIComponent(view.nextGroups),view.latestId),data=>{
   const known=new Set(view.groups.map(group=>group.key));
   view.groups=[...view.groups,...data.groups.filter(group=>!known.has(group.key))];view.nextGroups=data.nextGroups;
  }):Promise.resolve();
  function moreGroup(key){
   const group=view.groups.find(found=>found.key===key);
   if(!group?.next)return Promise.resolve();
   return loadMore('group:'+key,viewUrl('group='+encodeURIComponent(key)+'&cursor='+encodeURIComponent(group.next),view.latestId),data=>{
    const held=view.groups.find(found=>found.key===key);
    if(!held)return;
    const known=new Set(held.items.map(item=>item.id));
    held.items=[...held.items,...data.items.filter(item=>!known.has(item.id)&&!(view.unreadOnly&&item.readAt))];held.next=data.next;
   });
  }
  async function write(key,url,body,apply){
   if(state.pending.has(key))return;
   state.pending.add(key);state.error='';writes++;changed();
   try{
    const {data}=await call(url,body);
    if(!data)throw new Error('refused');
    writes++;state.pending.delete(key);
    await apply(data);
   }catch{writes++;state.pending.delete(key);state.error='Не удалось сохранить. Попробуй ещё раз.';}
   changed();
  }
  const setRead=(id,read)=>write(id,`${FEED}/${id}/read`,{read},async data=>{
   state.unread=data.unread;
   const group=view.groups.find(found=>found.items.some(item=>item.id===id));
   if(group){
    const item=group.items.find(found=>found.id===id),delta=!!item.readAt===!!data.readAt?0:data.readAt?-1:1;
    item.readAt=data.readAt;group.unread+=delta;view.unread+=delta;
    // The row leaves: the unread view holds no read one, and `visible:false` says its 14 days are over (AIR-1148).
    const gone=data.visible===false;
    if(gone&&!data.readAt){group.unread--;view.unread--;}
    if(gone||view.unreadOnly&&data.readAt){
     group.count--;group.items=group.items.filter(found=>found.id!==id);
     if(group.count<1)view.groups=view.groups.filter(found=>found!==group);
     // The group is kept filled, so it never looks empty while older unread ones exist.
     else if(!group.items.length&&group.next){changed();await moreGroup(group.key);}
    }
   }
   // Every shown group was emptied: the next groups take their place.
   if(view.unreadOnly&&!view.groups.length&&view.nextGroups){changed();await moreGroups();}
   changed();
   await readMenu();
  });
  // `upTo` is the newest notification the owner has seen; `group` narrows the mark to one group.
  const readAll=(upTo,group=null)=>{
   if(!upTo)return Promise.resolve();
   return write(group?'group:'+group:'all',FEED+'/read-all',group?{upTo,group}:{upTo},async data=>{
    state.unread=data.unread;
    await Promise.all([readMenu(),view.active?restartView():null]);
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
  return {state,now,load,openView,moreGroups,moreGroup,setRead,readAll,loadSettings,setSetting,subscribe:listener=>{listeners.add(listener);}};
 }

 // ---- the page ----
 const emptyText='Пока нет уведомлений.',emptyUnreadText='Непрочитанных уведомлений нет.';
 const faultHtml='<p class="notify-status" role="alert">Уведомления сейчас недоступны. <button type="button" class="notify-link" data-notify-retry>Повторить</button></p>';
 const badgeText=count=>count>99?'99+':String(count);
 const HELD=['data-notify-read','data-notify-all','data-notify-group-read','data-notify-group-more','data-notify-more','data-notify-kind','data-notify-close','data-notify-retry'];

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
  const historyHref=(query='',hash='')=>(typeof ReturnHome==='undefined'?PAGE+query:ReturnHome.withReturn(PAGE+query,home()))+hash;
  let host=null,button,panel,open=false,dialog=null;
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
  // A modal dialog keeps the focus inside and closes on Escape. «Отмена» is focused first: the action cannot be undone.
  function confirmMark(title,count){
   return new Promise(resolve=>{
    let agreed=false;
    const node=dialog=doc.createElement('dialog');
    node.className='notify-confirm';node.setAttribute('aria-labelledby','notify-confirm-title');node.setAttribute('aria-describedby','notify-confirm-text');
    node.innerHTML=`<h2 id="notify-confirm-title">${escape(title)}</h2><p id="notify-confirm-text">${escape(markedText(count))} Отменить это действие нельзя.</p>`
     +`<div class="notify-confirm-actions"><button type="button" class="notify-action" data-notify-cancel autofocus>Отмена</button><button type="button" class="notify-action is-primary" data-notify-confirm>${ENVELOPE}<span>Пометить прочитанными</span></button></div>`;
    node.addEventListener('click',event=>{
     // A press on the backdrop lands on the dialog itself.
     const yes=event.target?.closest?.('[data-notify-confirm]');
     if(yes||event.target?.closest?.('[data-notify-cancel]')||event.target===node){agreed=!!yes;node.close();}
    });
    node.addEventListener('close',()=>{dialog=null;node.remove();resolve(agreed);});
    doc.body.appendChild(node);node.showModal();
   });
  }
  async function askAll(trigger,fromPage){
   const {view}=feed.state,upTo=fromPage?view.latestId:feed.state.latestId,count=fromPage?view.unread:feed.state.menuUnread;
   if(!upTo||!count||dialog)return;
   const agreed=await confirmMark('Пометить все прочитанными?',count);
   trigger.focus?.();
   if(agreed)await feed.readAll(upTo);
  }
  async function askGroup(trigger,key){
   const group=feed.state.view.groups.find(found=>found.key===key),upTo=feed.state.view.latestId;
   if(!group?.unread||!upTo||dialog)return;
   const agreed=await confirmMark(group.kind==='find'?'Пометить находки прочитанными?':`Пометить группу «${groupTitle(group)}» прочитанной?`,group.unread);
   trigger.focus?.();
   if(agreed)await feed.readAll(upTo,key);
  }
  // A redraw replaces the buttons; the focused one is found again so the keyboard stays in place.
  function paint(node,html){
   const active=doc.activeElement,held=active&&node.contains(active);
   const key=held&&HELD.map(name=>active.hasAttribute(name)?`[${name}="${active.getAttribute(name)}"]`:'').find(Boolean);
   // The row of the focused mark button may be gone (the unread view): the button that took its place keeps the keyboard there.
   const marks=()=>Array.from(node.querySelectorAll?.('[data-notify-read]')||[]),place=held?marks().indexOf(active):-1;
   node.innerHTML=html;
   if(held){const after=place<0?[]:marks();(key&&node.querySelector(key)||after[Math.min(place,after.length-1)]||node).focus({preventScroll:true});}
  }
  const errorHtml=state=>state.error?`<p class="notify-status" role="alert">${escape(state.error)}</p>`:'';
  function panelHtml(state){
   const history=historyHref('?show=unread');
   const body=(state.status==='unavailable'?faultHtml:'')
    +(state.menu.length?menuHtml(state.menu,{history,now:feed.now()}):state.status==='unavailable'?'':`<p class="notify-status">${state.total?emptyUnreadText:emptyText}</p>`);
   return `<div class="notify-head"><h2>Уведомления${state.unread?' · '+Number(state.unread):''}</h2><button type="button" class="notify-close" data-notify-close aria-label="Закрыть">×</button></div>`
    +errorHtml(state)+body
    +`<div class="notify-foot"><button type="button" class="notify-action" data-notify-all${state.unread?'':' aria-disabled="true"'}>${ENVELOPE}<span>Пометить все прочитанными</span></button>`
    +`<p><a href="${escape(historyHref())}">Все уведомления →</a><a href="${escape(historyHref('','#settings'))}">Настройки →</a></p></div>`;
  }
  function pageHtml(state){
   const view=state.view;
   if(state.status==='hidden')return faultHtml;
   if(view.status==='unavailable'&&!view.groups.length)return faultHtml;
   if(view.status==='loading')return '<p class="notify-status">Загружаем…</p>';
   // An empty queue is said only when no older unread group is left to load.
   const none=view.nextGroups?'':`<p class="notify-status">${view.unreadOnly?emptyUnreadText:emptyText}</p>`;
   return (view.status==='unavailable'?faultHtml:'')
    +(view.groups.length?view.groups.map(group=>groupHtml(group,{home:home(),pending:state.pending,unreadView:view.unreadOnly,now:feed.now()})).join(''):none)
    +(view.nextGroups?'<button type="button" class="notify-more" data-notify-more>Показать ещё группы</button>':'');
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
    const counted=state.view.status==='ready'||state.status==='ready';
    paint(doc.getElementById('notify-feed'),pageHtml(state));
    doc.getElementById('notify-page-error').innerHTML=errorHtml(state);
    // aria-disabled, not disabled: a disabled button drops the keyboard focus after its own press.
    doc.getElementById('notify-read-all').setAttribute('aria-disabled',String(!state.view.unread));
    doc.getElementById('notify-count-all').textContent=counted?String(state.total):'';
    doc.getElementById('notify-count-unread').textContent=counted?String(state.unread):'';
    for(const [id,on] of [['notify-view-all',false],['notify-view-unread',true]])doc.getElementById(id).setAttribute('aria-pressed',String(state.view.unreadOnly===on));
    paint(doc.getElementById('notify-settings'),settingsHtml(state));
   }
  }
  // The choice stays in the address, as the filters of the other pages do, so a reload and Back keep it.
  function showOnly(unread){
   const url=new URL(win.location.href);
   if(unread)url.searchParams.set('show','unread');else url.searchParams.delete('show');
   win.history?.replaceState(win.history.state,'',url.pathname+url.search+url.hash);
   feed.openView(unread);
  }
  doc.addEventListener('click',event=>{
   const target=event.target;
   if(!target?.closest)return;
   const mark=target.closest('[data-notify-read]');
   if(mark){feed.setRead(Number(mark.getAttribute('data-notify-read')),mark.getAttribute('data-read')==='true');return;}
   const group=target.closest('[data-notify-group-read]');
   if(group){if(group.getAttribute('aria-disabled')!=='true')askGroup(group,group.getAttribute('data-notify-group-read'));return;}
   const all=target.closest('[data-notify-all]');
   if(all){if(all.getAttribute('aria-disabled')!=='true')askAll(all,all.getAttribute('id')==='notify-read-all');return;}
   const view=target.closest('[data-notify-view]');
   if(view){showOnly(view.getAttribute('data-notify-view')==='unread');return;}
   const more=target.closest('[data-notify-group-more]');
   if(more){feed.moreGroup(more.getAttribute('data-notify-group-more'));return;}
   if(target.closest('[data-notify-more]')){feed.moreGroups();return;}
   if(target.closest('[data-notify-retry]')){feed.load();if(page)feed.loadSettings();return;}
   if(target.closest('[data-notify-close]'))close(true);
  });
  // A press outside closes the list; the confirmation dialog belongs to it. `composedPath` still holds the panel when a redraw has removed the pressed button.
  doc.addEventListener('click',event=>{const path=event.composedPath?.()||[];if(open&&!dialog&&!path.includes(host)&&!path.some(node=>node?.className==='notify-confirm'))close();});
  // The list closes before the programme page follows a link inside it (that page routes clicks itself).
  doc.addEventListener('click',event=>{if(open&&event.target?.closest?.('.notify-panel a'))close();},true);
  doc.addEventListener('keydown',event=>{if(open&&!dialog&&event.key==='Escape'){event.preventDefault();close(true);}});
  doc.addEventListener('change',event=>{
   const box=event.target?.closest?.('[data-notify-kind]');
   if(box)feed.setSetting(box.getAttribute('data-notify-kind'),box.checked);
  });
  win.addEventListener('popstate',()=>close());
  win.addEventListener('focus',()=>feed.load());
  doc.addEventListener('visibilitychange',()=>{if(!doc.hidden)feed.load();});
  feed.subscribe(render);
  render();
  if(page){
   feed.openView(new URL(win.location.href).searchParams.get('show')==='unread');
   feed.loadSettings().then(()=>{if(win.location.hash==='#settings')doc.getElementById('settings')?.scrollIntoView?.();});
  }
  feed.load();
 }

 return {store,mount,rowHtml,groupHtml,menuHtml,showText,addedText,titleOf,filmHref,badgeText,notificationsText,unreadText,markedText};
})();

// In a browser the script runs once while the page is built; tests load the file without a current script and call the functions directly.
if(typeof document!=='undefined'&&document.currentScript&&typeof window!=='undefined'){
 Notifications.mount(document,window,Notifications.store({fetch:(url,options)=>window.fetch(url,options)}));
}
