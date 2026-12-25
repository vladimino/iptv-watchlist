// AIR-1157 (ADR 0303): the pure view of «Фоновые процессы» on /admin/settings. No DOM, no network.
const BACKGROUND_ROWS=[
 ['epg','Программа передач','раз в день, с 17:00'],
 ['discovery','Находки','каждый час'],
 ['letterboxd','Letterboxd: оценки и Watchlist','4 раза в день'],
 ['enrichment','Обогащение фильмов','каждые 15 минут · пауза останавливает и имена и портреты людей'],
 ['people','Имена и портреты людей','каждые 15 минут'],
 ['producer','Обработка каталога','после обновления программы'],
 ['posters','Постеры','раз в неделю'],
 ['predictions','Прогнозы','задачи ChatGPT, 4 раза в час'],
 ['notifications','Центр уведомлений','каждый час'],
 ['monitor','Мониторинг и сообщения о сбоях','каждый час · не останавливается'],
];
// What one confirmed click stops or starts, in plain words.
const BACKGROUND_EFFECT={
 epg:['Программа передач перестанет обновляться.','Программа передач снова будет обновляться.'],
 discovery:['Новые находки перестанут появляться.','Находки снова будут подбираться.'],
 letterboxd:['Оценки и Watchlist из Letterboxd перестанут обновляться.','Оценки и Watchlist из Letterboxd снова будут обновляться.'],
 enrichment:['Остановится пополнение сведений о фильмах, а с ним имена и портреты людей.','Снова будут пополняться сведения о фильмах, а также имена и портреты людей.'],
 people:['Имена и портреты людей перестанут пополняться.','Имена и портреты людей снова будут пополняться.'],
 producer:['Новые фильмы из программы перестанут обрабатываться.','Обработка новых фильмов из программы продолжится.'],
 posters:['Постеры перестанут обновляться.','Постеры снова будут обновляться.'],
 predictions:['Новые прогнозы не будут считаться: задачи ChatGPT получат отказ. Уже начатый расчёт завершится.','Задачи ChatGPT снова будут считать прогнозы.'],
 notifications:['Новые уведомления перестанут появляться.','Уведомления снова будут появляться.'],
};
function backgroundConfirm(key,name,resume,stopped){
 if(key==='all')return resume
  ?{title:'Возобновить всё фоновое?',text:'Снова заработают все процессы, кроме тех, что поставлены на паузу по отдельности.',button:'Возобновить всё',resume}
  :{title:'Остановить всё фоновое?',text:'Перестанут обновляться программа, находки, Letterboxd, фильмы, люди, постеры, прогнозы и уведомления. Сайт продолжит открываться. Мониторинг и сообщения в Telegram продолжат работать и могут сообщать о задержках.',button:'Остановить всё',resume};
 const effect=BACKGROUND_EFFECT[key][resume?1:0];
 return {title:(resume?'Возобновить: ':'Поставить на паузу: ')+name+'?',text:effect+(resume&&stopped?' Пока всё фоновое остановлено, процесс не заработает: сначала «Возобновить всё».':''),button:resume?'Возобновить':'Пауза',resume};
}
// «с 25.12.2026, 21:08» in Madrid time; an unread time adds nothing.
function backgroundSince(at){
 const time=Date.parse(at||'');
 return Number.isFinite(time)?' с '+new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}).format(time):'';
}
// The rows of one read. `background` is the answer of GET /api/admin/background, `catalog` the control of GET /api/admin/settings; null means that read failed: the state is unknown and its button is off.
// A row's `action` is what one confirmed click sends: {kind:'background',process,paused} or {kind:'catalog',action,revision}. `paused` tints the row; `resume` says which way its button goes.
function backgroundRows(background,catalog){
 const stopped=background?.stopAll?.paused===true;
 const control=catalog?.configured===true?catalog.control:null;
 return BACKGROUND_ROWS.map(([key,name,schedule])=>{
  const row={key,name,schedule,dot:'off',state:'состояние не прочитано',paused:false,resume:false,button:'Пауза',action:null,confirm:null};
  const offer=(resume,action)=>{row.resume=resume;row.button=resume?'Возобновить':'Пауза';row.action=action;row.confirm=backgroundConfirm(key,name,resume,stopped);};
  if(key==='monitor')return {...row,dot:background?'on':'off',state:'',button:null};
  if(key==='enrichment'){
   const paused=control?.state==='paused';
   if(control&&['active','paused'].includes(control.state))offer(paused,{kind:'catalog',action:paused?'resume':'pause',revision:control.revision});
   if(paused)row.state='на паузе'+backgroundSince(control.updatedAt);
   else if(stopped)row.state='остановлено';
   else if(control)row.state=control.state==='active'?'включено':'не активировано';
   if(stopped&&!paused){row.button=null;row.action=null;}
   row.paused=stopped||paused;
   if(!stopped&&control?.state==='active')row.dot='on';
   return row;
  }
  if(!background)return row;
  const own=background.processes?.[key]?.paused===true;
  if(background.available)offer(own,{kind:'background',process:key,paused:!own});
  const waits=key==='people'&&control?.state==='paused';
  row.state=own?'на паузе'+backgroundSince(background.processes[key].changedAt):stopped?'остановлено':waits?'стоит: обогащение на паузе':'включено';
  if(stopped&&!own){row.button=null;row.action=null;}
  row.paused=stopped||own||waits;
  row.dot=row.paused?'off':'on';
  if(key==='letterboxd'&&background.watchlistDrained===true&&!row.paused)row.state='включено · новые сканы Watchlist выключены отдельно';
  return row;
 });
}
function backgroundBanner(background){
 return background?.stopAll?.paused?'ВСЁ ФОНОВОЕ ОСТАНОВЛЕНО'+backgroundSince(background.stopAll.changedAt):'';
}
function backgroundNotice(background){
 if(!background)return 'Состояние пауз не прочитано: управление заблокировано.';
 if(!background.available)return background.reason==='schema_missing'?'Паузы и «Остановить всё» заработают после обновления базы (миграция 0110). Сейчас ими ничего не остановлено.':'База недоступна: паузы не прочитаны.';
 return '';
}
const BACKGROUND_ICON={pause:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3h3v10H4zM9 3h3v10H9z"/></svg>',resume:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5 13.5 8 4 13.5z"/></svg>',stop:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3h10v10H3z"/></svg>'};
function backgroundRowsHtml(rows){
 const escape=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
 return rows.map((row,index)=>`<li class="background-row${row.paused?' is-paused':''}"><span class="background-dot" data-dot="${row.dot}" aria-hidden="true"></span><span class="background-text"><strong>${escape(row.name)}</strong><span class="muted">${row.state&&row.state!=='включено'?`<b class="background-state">${escape(row.state)}</b> · `:''}${escape(row.schedule)}</span></span>${row.button?`<button type="button" class="background-button ${row.resume?'is-resume':'is-pause'}" data-row="${index}" aria-label="${escape(row.button+': '+row.name)}"${row.action?'':' disabled'}>${BACKGROUND_ICON[row.resume?'resume':'pause']}<span>${escape(row.button)}</span></button>`:''}</li>`).join('');
}
