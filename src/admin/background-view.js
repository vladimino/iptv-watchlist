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
// The rows of one read. `background` is the answer of GET /api/admin/background, `catalog` the control of GET /api/admin/settings; null means that read failed: the state is unknown and its button is off.
// A row's `action` is what one click sends: {kind:'background',process,paused} or {kind:'catalog',action,revision}.
function backgroundRows(background,catalog){
 const stopped=background?.stopAll?.paused===true;
 const control=catalog?.configured===true?catalog.control:null;
 return BACKGROUND_ROWS.map(([key,name,schedule])=>{
  const row={key,name,schedule,dot:'off',state:'состояние не прочитано',button:'Пауза',action:null};
  if(key==='monitor')return {...row,dot:background?'on':'off',state:'',button:null};
  if(key==='enrichment'){
   const known=control&&['active','paused'].includes(control.state);
   const paused=control?.state==='paused';
   if(known){row.action={kind:'catalog',action:paused?'resume':'pause',revision:control.revision};row.button=paused?'Возобновить':'Пауза';}
   if(stopped)row.state='остановлено';
   else if(control)row.state=paused?'на паузе':control.state==='active'?'включено':'не активировано';
   if(!stopped&&control?.state==='active')row.dot='on';
   return row;
  }
  if(!background)return row;
  const own=background.processes?.[key]?.paused===true;
  if(background.available){row.action={kind:'background',process:key,paused:!own};row.button=own?'Возобновить':'Пауза';}
  const waits=key==='people'&&control?.state==='paused';
  row.state=stopped?'остановлено':own?'на паузе':waits?'стоит: обогащение на паузе':'включено';
  row.dot=row.state==='включено'?'on':'off';
  if(key==='letterboxd'&&background.watchlistDrained===true&&!stopped&&!own)row.state='включено · новые сканы Watchlist выключены отдельно';
  return row;
 });
}
function backgroundNotice(background){
 if(!background)return 'Состояние пауз не прочитано: управление заблокировано.';
 if(!background.available)return background.reason==='schema_missing'?'Паузы и «Остановить всё» заработают после обновления базы (миграция 0110). Сейчас ими ничего не остановлено.':'База недоступна: паузы не прочитаны.';
 return background.stopAll?.paused?'Всё фоновое остановлено. Мониторинг и сообщения в Telegram работают.':'';
}
function backgroundRowsHtml(rows){
 const escape=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
 return rows.map((row,index)=>`<li class="background-row"><span class="background-dot" data-dot="${row.dot}" aria-hidden="true"></span><span class="background-text"><strong>${escape(row.name)}</strong><span class="muted">${escape([row.state==='включено'?'':row.state,row.schedule].filter(Boolean).join(' · '))}</span></span>${row.button?`<button type="button" class="admin-more background-button" data-row="${index}" aria-label="${escape(row.button+': '+row.name)}"${row.action?'':' disabled'}>${escape(row.button)}</button>`:''}</li>`).join('');
}
