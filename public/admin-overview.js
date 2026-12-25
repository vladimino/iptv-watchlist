// «Обзор», the admin home, in three tabs. «Разобрать»: what waits for the owner, with its action in place. «Журнал»: the Events feed in short. «Процессы»: the
// background processes and their switches. Reads: the dashboard, the pauses, the Events feed and, for unsorted channels, three of them. Every write is one click
// through an existing owner route; a pause and a resume ask first. Only the last seen Event number is stored in the browser.
// Bundled after the clients of /admin/settings and /admin/channels and the event helpers of public/app.js (build.mjs).
const OVERVIEW_SEEN_KEY='overview.seen';
const OVERVIEW_AFTER_PAGES=5;
const OVERVIEW_LOGS='https://dash.cloudflare.com/?to=/:account/workers/services/view/iptv/production/observability/logs';
const OVERVIEW_CHATGPT='https://chatgpt.com/tasks';
const OVERVIEW_WORD={g:'хорошо',y:'нужно внимание',r:'не работает',n:'нет данных'};
// Process of the switch -> the dashboard rows that judge it, and the Events type of its runs (none: no link).
const OVERVIEW_ROWS={epg:{tiles:['epg'],runs:'epg'},discovery:{tiles:['discovery'],runs:'discovery'},letterboxd:{tiles:['ratings','watchlist'],runs:'ratings'},
 enrichment:{tiles:['enrichment'],runs:'catalog_enrichment'},people:{tiles:['people']},producer:{tiles:['producer'],runs:'canonical_producer'},posters:{tiles:['posters'],runs:'catalog_posters'},
 predictions:{tiles:['predictions'],runs:'enrichment'},notifications:{tiles:[]},monitor:{tiles:['monitoring']}};
const overviewState={tab:'todo',data:null,background:null,channels:null,events:null,head:null,cursor:null,fresh:null,filter:'all',busy:false,pending:null,notice:''};
const overviewEscape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
function overviewDate(at,now,time){
 const date=new Date(at);
 if(!Number.isFinite(date.getTime()))return '—';
 const format=options=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid',...options}).format(date);
 const day=value=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid'}).format(value);
 if(day(date)===day(new Date(now)))return format({hour:'2-digit',minute:'2-digit'});
 return format({day:'numeric',month:'long',...(time?{hour:'2-digit',minute:'2-digit'}:{})});
}
function overviewPlural(count,one,few,many){
 const tens=count%100,ones=count%10;
 return tens>=11&&tens<=14?many:ones===1?one:ones>=2&&ones<=4?few:many;
}
const overviewDot=state=>`<span class="ov-dot ov-${state}" role="img" aria-label="${OVERVIEW_WORD[state]}"></span>`;
const overviewLink=(href,label,cls='')=>`<a class="ov-btn ${cls}" href="${overviewEscape(href)}" data-return-carry>${overviewEscape(label)}</a>`;
const overviewExternal=(href,label,cls='')=>`<a class="ov-btn ${cls}" href="${overviewEscape(href)}" target="_blank" rel="noopener">${overviewEscape(label)} ↗</a>`;
// The switches of one read, as «Настройки» builds them: the same words, the same confirmation.
function overviewSwitches(data,background){
 return backgroundRows(background,data?.control?{configured:true,control:data.control}:null);
}
function overviewSwitch(rows,key,busy){
 const row=rows.find(item=>item.key===key);
 if(!row?.action)return '';
 return `<button type="button" class="background-button ${row.resume?'is-resume':'is-pause'}" data-switch="${key}" aria-label="${overviewEscape(row.button+': '+row.name)}"${busy?' disabled':''}>${BACKGROUND_ICON[row.resume?'resume':'pause']}<span>${row.button}</span></button>`;
}
// The place of «Запустить сейчас»: the button of one process, once the server has that action.
const overviewRunControl=()=>'';

// ---- «Разобрать» ----------------------------------------------------------------------------------------------------------------------------------
function overviewCard(state,title,sub,control,body=''){
 return `<li class="ov-card ov-${state}"><div class="ov-head">${overviewDot(state)}<div class="ov-title"><b>${overviewEscape(title)}</b>${sub?`<small>${overviewEscape(sub)}</small>`:''}</div>${control}</div>${body}</li>`;
}
const overviewFacts=pairs=>{const known=pairs.filter(([,text])=>text);return known.length?`<dl>${known.map(([name,text])=>`<dt>${name}</dt><dd>${overviewEscape(text)}</dd>`).join('')}</dl>`:'';};
function overviewChannels(item,state){
 const list=state.channels;
 if(!list)return '<p class="ov-inline muted">Список каналов не прочитан.</p>';
 const options='<option value="">Категория…</option>'+list.categories.map(category=>`<option value="${overviewEscape(category.key)}">${overviewEscape(category.name)}</option>`).join('');
 return `<ul class="ov-rows">${list.channels.map((channel,index)=>`<li class="ov-row ov-wrap"><span class="ov-title">${overviewEscape(channel.name||channel.channelId)}</span><select data-channel-category="${index}" aria-label="${overviewEscape('Категория: '+(channel.name||channel.channelId))}">${options}</select><button type="button" class="ov-btn" data-channel-save="${index}"${state.busy?' disabled':''}>Сохранить</button></li>`).join('')}</ul>`;
}
function overviewTodoItem(item,state,rows){
 const now=state.data.checkedAt,since=item.since?'с '+overviewDate(item.since,now,true):'';
 const acts=(...list)=>{const shown=list.filter(Boolean);return shown.length?`<div class="ov-acts">${shown.join('')}</div>`:'';};
 const body=content=>content?`<div class="ov-body">${content}</div>`:'';
 const problems=(item.problems||[]).join('. ');
 switch(item.kind){
  case 'stopped':return overviewCard(item.state,item.title,since,state.background?.stopAll?.paused?`<button type="button" class="background-button is-resume" data-switch="all"${state.busy?' disabled':''}>${BACKGROUND_ICON.resume}<span>Возобновить всё</span></button>`:'');
  case 'paused':return overviewCard('y',item.title,since,overviewSwitch(rows,item.key,state.busy));
  case 'predictions':{
   const title=item.days!==null?`${item.title} ${item.days} ${overviewPlural(item.days,'день','дня','дней')}`:item.state==='y'?'Прогнозы задерживаются':item.title;
   const happened=item.runAt?`${overviewDate(item.runAt,now)} запуск ${item.runEnd}`:'';
   return overviewCard(item.state,title,item.lastSuccessAt?'последний успех '+overviewDate(item.lastSuccessAt,now):'',overviewRunControl('predictions'),
    body(overviewFacts([['Что случилось',happened||problems],['Причина',item.reason],['Что сделать','проверь, включены ли задачи в ChatGPT']])+acts(overviewExternal(OVERVIEW_CHATGPT,'Открыть задачи ChatGPT','main'),overviewLink('/events?type=enrichment','Запуски прогнозов'),overviewSwitch(rows,'predictions',state.busy))));
  }
  case 'monitoring':return overviewCard(item.state,item.title,item.at?'сбой '+overviewDate(item.at,now,true):'','',
   body(overviewFacts([['Причина',item.reason],['Что случилось',problems]])+acts('<button type="button" class="ov-btn main" data-monitor-test>Проверить связь</button>',overviewExternal(OVERVIEW_LOGS,'Логи в Cloudflare'))));
  case 'process':{
   const info=OVERVIEW_ROWS[item.key]||{};
   return overviewCard(item.state,item.title,item.lastAt?'последний успех '+overviewDate(item.lastAt,now,true):'',overviewRunControl(item.key),
    body(overviewFacts([['Что случилось',problems]])+acts(info.runs?overviewLink('/events?type='+info.runs,'Запуски'):'',overviewExternal(OVERVIEW_LOGS,'Логи в Cloudflare'),overviewSwitch(rows,item.key,state.busy))));
  }
  case 'issue':return overviewCard(item.state,item.title,since,overviewExternal(OVERVIEW_LOGS,'Логи в Cloudflare'));
  case 'link':return overviewCard(item.state,item.title,'',overviewLink(item.href,item.label));
  case 'channels':return overviewCard(item.state,`${item.count} ${overviewPlural(item.count,'канал','канала','каналов')} без категории`,'из '+item.total,overviewLink('/admin/channels?queue=unclassified',`Разобрать все ${item.count} →`,'main'),overviewChannels(item,state));
  default:return '';
 }
}
// What is new since the last visit, counted by the verdict of «События». `more`: the pages read did not reach the head, so each number is a lower bound.
function overviewSinceHtml(state){
 const fresh=state.fresh;
 if(!fresh||!fresh.events.length&&!fresh.more)return '';
 const count=wanted=>fresh.events.filter(event=>wanted.includes(eventPresentationStatus(event))).length;
 const chip=(result,dot,n,words)=>n?`<a class="ov-chip" href="/events?result=${result}" data-return-carry>${overviewDot(dot)}${n}${fresh.more?'+':''} ${overviewPlural(n,...words)}</a>`:'';
 const chips=chip('error','r',count(['error']),['ошибка','ошибки','ошибок'])+chip('warning','y',count(['warning']),['предупреждение','предупреждения','предупреждений'])
  +chip('interrupted','y',count(['interrupted']),['прерывание','прерывания','прерываний'])+chip('success','g',count(['success']),['изменение','изменения','изменений']);
 const total=fresh.events.length;
 return `<h2 class="ov-h">Пока тебя не было</h2><div class="ov-since">${chips||`<a class="ov-chip" href="/events" data-return-carry>${total}${fresh.more?'+':''} ${overviewPlural(total,'событие','события','событий')}</a>`}<span class="ov-seen">${fresh.at?'с '+overviewDate(fresh.at,state.data?.checkedAt??fresh.at,true)+' · ':''}<button type="button" data-mark-read>отметить прочитанным</button></span></div>`;
}
function overviewTodoHtml(state){
 const data=state.data;
 if(!data)return '<p class="admin-state admin-state-error">Не прочитано.</p><button type="button" class="ov-btn" data-reread>Проверить снова</button>';
 const rows=overviewSwitches(data,state.background);
 const unread=data.unread.length?`<p class="admin-state admin-state-stale">Не прочитано: ${overviewEscape(data.unread.join(', '))}.</p>`:'';
 const list=data.todo.length?`<ul class="ov-cards">${data.todo.map(item=>overviewTodoItem(item,state,rows)).join('')}</ul>`:data.unread.length?'':'<p class="muted">Разбирать нечего.</p>';
 return unread+list+overviewSinceHtml(state)+`<p class="ov-foot"><a href="/admin/settings" data-return-carry>Фильмы, которые не удалось обновить →</a><button type="button" data-reread>проверить снова</button></p>`;
}

// ---- «Журнал» -------------------------------------------------------------------------------------------------------------------------------------
const OVERVIEW_ICON={success:['g','✓','Успех'],warning:['y','!','Предупреждение'],interrupted:['y','■','Прервано'],error:['r','✕','Ошибка']};
const OVERVIEW_FILTERS=[['all','Всё',null],['errors','Ошибки',['error','interrupted']],['changes','Изменения',['success']]];
function overviewJournalRow(event,now){
 const status=eventPresentationStatus(event),[dot,icon,word]=OVERVIEW_ICON[status]||['n','·','Без итога'];
 const title=event.type==='enrichment'&&event.presentation==='batch_v2_skipped'?'Прогнозы':EVENT_TOAST_TITLES[event.type]||'Событие';
 const type=EVENT_TYPE_FILTERS.find(item=>item.types?.includes(event.type));
 return `<li class="ov-row"><time>${overviewEscape(overviewDate(event.at,now,true))}</time><span class="ov-ic ov-${dot}" role="img" aria-label="${word}">${icon}</span><span class="ov-title">${overviewEscape(title)}<small>${overviewEscape(eventToastDetail(event))}</small></span>${overviewLink('/events'+(type?'?type='+type.id:''),'Открыть')}</li>`;
}
function overviewJournalHtml(state){
 if(!state.events)return '<p class="admin-state admin-state-error">Журнал не прочитан.</p><button type="button" class="ov-btn" data-reread>Проверить снова</button>';
 const now=state.data?.checkedAt??new Date().toISOString(),wanted=OVERVIEW_FILTERS.find(item=>item[0]===state.filter)[2];
 const shown=state.events.filter(event=>KNOWN_EVENT_TYPES.has(event.type)&&(!wanted||wanted.includes(eventPresentationStatus(event))));
 const chips=OVERVIEW_FILTERS.map(([id,label])=>`<button type="button" class="ov-chip" data-filter="${id}" aria-pressed="${state.filter===id}">${label}</button>`).join('');
 return `<div class="ov-since">${chips}</div><div class="ov-box">${shown.length?`<ul class="ov-rows ov-log">${shown.map(event=>overviewJournalRow(event,now)).join('')}</ul>`:'<p class="ov-inline muted">Здесь пусто.</p>'}`
  +`<p class="ov-more">${state.cursor?'<button type="button" data-more>Ещё</button>':''}<a href="/events" data-return-carry>Все события →</a></p></div>`;
}

// ---- «Процессы» -----------------------------------------------------------------------------------------------------------------------------------
function overviewProcessRow(row,state){
 const info=OVERVIEW_ROWS[row.key]||{tiles:[]},now=state.data?.checkedAt??new Date().toISOString();
 const tiles=(state.data?.processes||[]).filter(tile=>info.tiles.includes(tile.id));
 const rank={r:3,y:2,n:1,g:0},worst=tiles.length?tiles.map(tile=>tile.state).reduce((a,b)=>rank[b]>rank[a]?b:a):'n';
 // A pause is amber whatever the last success says; a switch that was not read is never green.
 const read=row.key==='monitor'?!!state.data:row.key==='enrichment'?!!state.data?.control:!!state.background;
 const dot=row.paused?'y':!read&&worst==='g'?'n':worst;
 const times=tiles.map(tile=>{const at=typeof tile.value==='object'&&tile.value?tile.value.at:typeof tile.sub==='object'&&tile.sub?tile.sub.at:null;return at?overviewDate(at,now,true):typeof tile.value==='string'&&tile.value!=='—'&&!row.paused?tile.value:'';}).filter(Boolean);
 const word=row.paused||row.state!=='включено'?row.state:dot==='r'?'не работает':dot==='y'?'нужно внимание':dot==='n'?'нет данных':'';
 const sub=[word?`<b>${overviewEscape(word)}</b>`:'',overviewEscape([...new Set(times)].join(' и ')),row.key==='monitor'?'':overviewEscape(row.schedule)].filter(Boolean).join(' · ');
 const action=row.key==='monitor'?'<button type="button" class="ov-btn" data-monitor-test>Проверить связь</button>':overviewSwitch([row],row.key,state.busy);
 return `<li class="ov-row ov-proc${row.paused?' ov-hold':''}">${overviewDot(dot)}<span class="ov-title">${overviewEscape(row.name)}<small>${sub}</small></span><span class="ov-controls">${info.runs?overviewLink('/events?type='+info.runs,'Запуски'):''}${overviewRunControl(row.key)}${action}</span></li>`;
}
function overviewProcessesHtml(state){
 const notice=backgroundNotice(state.background);
 return (notice?`<p class="admin-state admin-state-stale">${overviewEscape(notice)}</p>`:'')+`<div class="ov-box"><ul class="ov-rows">${overviewSwitches(state.data,state.background).map(row=>overviewProcessRow(row,state)).join('')}</ul></div>`
  +`<p class="ov-foot">${overviewExternal(OVERVIEW_LOGS,'Логи в Cloudflare','plain')}<a href="/admin/settings" data-return-carry>Все паузы и «Остановить всё»</a></p>`;
}
const OVERVIEW_TABS=[['todo','Разобрать',overviewTodoHtml],['journal','Журнал',overviewJournalHtml],['processes','Процессы',overviewProcessesHtml]];
function overviewTabsHtml(state){
 const fresh=state.fresh,counts={todo:state.data?.todo.length||0,journal:fresh?.events.length?fresh.events.length+(fresh.more?'+':''):0};
 return OVERVIEW_TABS.map(([id,label])=>`<button type="button" role="tab" id="overview-tab-${id}" aria-selected="${state.tab===id}" aria-controls="overview" data-tab="${id}">${label}${counts[id]?' · '+counts[id]:''}</button>`).join('');
}
const overviewPanelHtml=state=>OVERVIEW_TABS.find(item=>item[0]===state.tab)[2](state);

// ---- page -----------------------------------------------------------------------------------------------------------------------------------------
if(typeof document!=='undefined'){
 const el=selector=>document.querySelector(selector),root=el('#overview'),status=el('#overview-status'),state=overviewState;
 const get=async path=>{try{const response=await fetch(path,{credentials:'same-origin',cache:'no-store',headers:{Accept:'application/json'}});return response.ok?await response.json():null;}catch{return null;}};
 const post=async(path,headers,body)=>{try{const response=await fetch(path,{method:'POST',credentials:'same-origin',headers:{Accept:'application/json','Content-Type':'application/json',...headers},body:JSON.stringify(body)});return await response.json();}catch{return null;}};
 const seenRead=()=>{try{const value=JSON.parse(localStorage.getItem(OVERVIEW_SEEN_KEY));return Number.isInteger(value?.seq)?value:null;}catch{return null;}};
 const seenWrite=seq=>{try{localStorage.setItem(OVERVIEW_SEEN_KEY,JSON.stringify({seq,at:new Date().toISOString()}));}catch{/* this visit only */}};
 function render(){
  el('#overview-tabs').innerHTML=overviewTabsHtml(state);
  root.setAttribute('aria-labelledby','overview-tab-'+state.tab);
  root.innerHTML=overviewPanelHtml(state);
  status.textContent=state.notice;status.hidden=!state.notice;
  if(typeof ReturnHome!=='undefined')ReturnHome.init();
 }
 // The Events feed, then what is newer than the last seen number. The first visit only remembers where the feed is.
 async function loadEvents(){
  const page=await get('/api/events');
  if(!page?.head){state.events=null;state.fresh=null;return;}
  state.events=page.events;state.cursor=page.cursor??null;state.head=page.head.seq;
  const seen=seenRead();
  if(!seen||seen.seq>state.head){seenWrite(state.head);state.fresh=null;return;}
  const events=[];let after=seen.seq,more=after<state.head;
  for(let i=0;more&&i<OVERVIEW_AFTER_PAGES;i++){
   const next=await get('/api/events?after='+after);
   if(!next){break;}
   events.push(...next.events);
   after=next.events.length?next.events[next.events.length-1].seq:after;
   more=!!next.more&&next.events.length>0;
  }
  state.fresh={events:events.filter(event=>KNOWN_EVENT_TYPES.has(event.type)),more,at:seen.at};
 }
 async function load(){
  const [data,background]=await Promise.all([get('/api/admin/dashboard'),get('/api/admin/background'),loadEvents()]);
  state.data=data?.contract==='admin-dashboard/2'?data:null;
  state.background=background?.processes?background:null;
  state.channels=null;
  if(state.data?.todo.some(item=>item.kind==='channels')){
   const list=await getChannels({ids:1,queue:'unclassified',limit:3});
   if(list.ok&&list.body.available)state.channels=list.body;
  }
  render();
 }
 // One write at a time; what follows every answer is a read.
 async function write(work){
  if(state.busy)return;
  state.busy=true;state.notice='';render();
  try{state.notice=await work()||'';await load();}
  finally{state.busy=false;render();}
 }
 function ask(key){
  const row=key==='all'?{action:{kind:'background',process:'all',paused:false},confirm:backgroundConfirm('all','',true)}:overviewSwitches(state.data,state.background).find(item=>item.key===key);
  if(!row?.action||state.busy)return;
  state.pending=row.action;
  el('#background-confirm-title').textContent=row.confirm.title;
  el('#background-confirm-text').textContent=row.confirm.text;
  const yes=el('#background-confirm-yes');
  yes.innerHTML=BACKGROUND_ICON[row.confirm.resume?'resume':'pause']+'<span>'+row.confirm.button+'</span>';
  yes.className='background-button '+(row.confirm.resume?'is-resume':'is-pause');
  el('#background-confirm').showModal();
 }
 function confirmed(){
  const action=state.pending;
  state.pending=null;el('#background-confirm').close();
  if(!action)return;
  write(async()=>{
   const ok=action.kind==='catalog'?(await catalogSettingsAction({action:action.action,expectedRevision:action.revision,requestId:catalogSettingsRequestId()})).evidence==='applied'
    :(await post('/api/admin/background',{'X-IPTV-Admin-Action':'background_pause'},{process:action.process,paused:action.paused}))?.outcome==='applied';
   return ok?'':'Сервер не подтвердил команду. Ниже то, что записано сейчас.';
  });
 }
 function saveChannel(index){
  const channel=state.channels?.channels[index],categoryKey=el(`[data-channel-category="${index}"]`)?.value;
  if(!channel||!categoryKey)return;
  const revision=state.channels.revision;
  write(async()=>{
   const answer=await saveChannelCategory({channelId:channel.channelId,categoryKey,note:channel.note,expectedRevision:revision,requestId:channelsRequestId()});
   return answer.ok?'':answer.error==='stale_revision'?'Каналы изменились после чтения. Ничего не записано.':'Категория не подтверждена сервером. Проверь «Каналы».';
  });
 }
 const testText=answer=>!answer?'Проверка не выполнена.':answer.sent?'Тестовое сообщение отправлено.':({off:'Мониторинг выключен.',no_channel:'Отправлять некуда.',recent:'Проверка уже была только что.',rate_limited:'Сервис просит подождать.',delivery_failed:'Сообщение не доставлено.'}[answer.reason]||'Проверка не выполнена.');
 function show(tab){
  state.tab=OVERVIEW_TABS.some(item=>item[0]===tab)?tab:'todo';
  const url=new URL(window.location.href);
  if(state.tab==='todo')url.searchParams.delete('tab');else url.searchParams.set('tab',state.tab);
  window.history.replaceState(window.history.state,'',url.pathname+url.search+url.hash);
  render();
 }
 el('#overview-tabs').addEventListener('click',event=>{const tab=event.target.closest('[data-tab]');if(tab)show(tab.getAttribute('data-tab'));});
 root.addEventListener('click',async event=>{
  const hit=name=>event.target.closest(`[${name}]`);
  if(hit('data-reread'))return load();
  if(hit('data-switch'))return ask(hit('data-switch').getAttribute('data-switch'));
  if(hit('data-channel-save'))return saveChannel(Number(hit('data-channel-save').getAttribute('data-channel-save')));
  if(hit('data-monitor-test'))return write(async()=>testText(await post('/api/monitor/test',{},{})));
  if(hit('data-filter')){state.filter=hit('data-filter').getAttribute('data-filter');return render();}
  if(hit('data-mark-read')){seenWrite(state.head);state.fresh=null;return render();}
  if(hit('data-more')&&state.cursor){
   const page=await get('/api/events?cursor='+encodeURIComponent(state.cursor));
   if(!page){state.notice='Следующая страница не прочитана.';return render();}
   const seen=new Set(state.events.map(item=>item.id));
   state.events.push(...page.events.filter(item=>!seen.has(item.id)));state.cursor=page.cursor??null;render();
  }
 });
 el('#background-cancel').addEventListener('click',()=>{state.pending=null;el('#background-confirm').close();});
 el('#background-confirm-yes').addEventListener('click',confirmed);
 state.tab=new URLSearchParams(window.location.search).get('tab')||'todo';
 if(!OVERVIEW_TABS.some(item=>item[0]===state.tab))state.tab='todo';
 load();
}
