// Owner-only admin home «Панель управления»: GET /api/admin/dashboard. One read for the to-do list and the background processes of the three tabs.
// Every statement is a point read, an index walk over a short time window, or a table that stays small (channels, import jobs, monitor incidents): no statement
// scans or counts the catalogue (ADR 0273 ceiling, amendment 10). Process verdicts are the Monitor's stored ones, worsened by the row's own read; a process whose
// own source cannot be read or has failed is never green. A stored programme or Discovery issue that this request's own read already disproves (`MonitorPolicy.disprovedLive`,
// the policy's own rule) is not shown: the Monitor clears it at its next hourly tick. Nothing is written and no provider is called.
const DASHBOARD_HOUR=3600000,DASHBOARD_MONITOR_STALE_MS=3*DASHBOARD_HOUR;
// The notification pass is hourly: three hours without a completed one is late.
const DASHBOARD_NOTIFICATIONS_LATE_MS=3*DASHBOARD_HOUR;
const DASHBOARD_RANK={g:1,n:0,y:2,r:3};
const DASHBOARD_PAUSE_KEY={ratings:'letterboxd',watchlist:'letterboxd'};
// Every Monitor issue key in the owner's words; a test holds this list against the keys of src/domain/monitor-policy.js. An unknown key never reaches the page.
const DASHBOARD_ISSUE_TEXT={
 epg_authority:'Опубликованная программа передач заблокирована или не читается',epg_stale:'Программа передач давно не обновлялась',epg_failed:'Обновление программы передач закончилось ошибкой',epg_delayed:'Программа передач опаздывает',
 discovery_stalled:'Находки встали: очередь не разбирается',discovery_unconfirmed:'Находки: состояние очереди долго не подтверждается',discovery_executor_stalled:'Находки: запуск завис',
 discovery_generation_mismatch:'Находки работают по старой программе передач',discovery_unreadable:'Находки: состояние не читается',
 ratings_stalled:'Оценки Letterboxd не обновляются',ratings_failed_permanent:'Оценки Letterboxd: ошибка, сама не пройдёт',ratings_switch_open:'Оценки: переключение режима не завершено',ratings_unreadable:'Оценки: состояние не читается',
 letterboxd_ratings_failed:'Не обновились оценки из Letterboxd',letterboxd_ratings_unvalidated:'Оценки из Letterboxd не удалось проверить',letterboxd_ratings_rate_limited:'Letterboxd ограничил чтение оценок',
 letterboxd_watchlist_failed:'Не обновился Watchlist из Letterboxd',letterboxd_watchlist_stale:'Watchlist из Letterboxd устарел',letterboxd_watchlist_rate_limited:'Letterboxd ограничил чтение Watchlist',
 letterboxd_slot_late:'Letterboxd: запуск не начался вовремя',letterboxd_slot_stalled:'Letterboxd: запуск завис',letterboxd_slot_missed:'Letterboxd: запуск пропущен',letterboxd_slots_failed:'Letterboxd: последний запуск не удался',
 letterboxd_unreadable:'Letterboxd: состояние не читается',letterboxd_identity_check_unreadable:'Letterboxd: проверка фильмов не читается',letterboxd_identity_check_stale:'Letterboxd: проверка фильмов сутки не отвечает',
 letterboxd_admission_overdue:'Фильмы из Watchlist больше 14 дней ждут добавления',letterboxd_identity_backlog_full:'Letterboxd: очередь проверки фильмов переполнена',letterboxd_identity_cap_refused:'Letterboxd: проверка фильмов упёрлась в предел',
 letterboxd_events_backlog:'Letterboxd: события не доставляются',
 discovery_quarantined:'Находки остановлены: попытки кончились',ratings_quarantined:'Оценки Letterboxd остановлены после ошибок',letterboxd_quarantined:'Letterboxd остановлен после ошибок',
 epg_unreadable:'Программа передач: состояние не читается',predictions_unreadable:'Прогнозы: состояние не читается',catalog_enrichment_unreadable:'Обогащение фильмов: состояние не читается',canonical_producer_unreadable:'Обработка каталога: состояние не читается',
 predictions_no_progress:'Прогнозы не считаются, хотя очередь есть',catalog_posters_unreadable:'Постеры: состояние не читается',
 canonical_producer_no_progress:'Обработка каталога стоит',canonical_producer_failed:'Обработка каталога остановилась с ошибкой',canonical_producer_held_by_delivery:'Обработка каталога ждёт доставки событий',
 canonical_producer_repair_stalled:'Обработка каталога: исправление фильмов стоит',canonical_producer_repair_exhausted:'Обработка каталога: попытки исправления кончились',
 catalog_enrichment_run_abandoned:'Обогащение фильмов: запуск брошен',catalog_enrichment_no_progress:'Обогащение фильмов не продвигается',catalog_enrichment_capability_unknown:'Обогащение фильмов: база не готова',
 person_enrichment_stuck:'Имена и портреты не пополняются',person_enrichment_failing:'Имена и портреты: вся работа падает с ошибками',person_enrichment_unreadable:'Имена и портреты: состояние не читается',
};
function dashboardIssueText(key){
 if(DASHBOARD_ISSUE_TEXT[key])return DASHBOARD_ISSUE_TEXT[key];
 if(String(key).endsWith('_resource_limit'))return 'Фоновый процесс упёрся в лимит Cloudflare';
 return 'Мониторинг нашёл проблему, для которой пока нет описания';
}
// The stored delivery failure reason (src/monitor.js) in the owner's words.
function dashboardDeliveryText(reason){
 const code=/^http_(\d{3})$/.exec(reason||'')?.[1];
 if(code)return ({'400':'получатель не принял сообщение','401':'неверный токен','403':'доступ запрещён: проверь, не заблокирован ли бот','404':'чат или адрес не найден'}[code]||'сервис ответил ошибкой')+' (код '+code+')';
 return ({timeout:'сервис не ответил вовремя',network:'нет связи с сервисом',rate_limited:'слишком много сообщений, сервис просит подождать',config_invalid:'ошибка в настройках отправки',transport_invalid:'не выбран способ отправки'})[reason]||'причина не распознана';
}
// The newest ended prediction run: when it ended and why. Starts, progress and skipped starts say nothing about the end.
const DASHBOARD_STOP_TEXT={api_error:'ошибка API на стороне ChatGPT',storage_error:'ошибка хранилища',model_error:'ошибка модели',model_unavailable:'модель недоступна',format_error_storm:'модель отвечала в неверном формате',
 quota:'кончилась квота ChatGPT',time_budget:'не хватило времени на запуск',parse_error:'ответ модели не разобран',lease_lost:'запуск потерял блокировку',lease_expired:'запуск не уложился в срок блокировки',lease_lost_recovered:'запуск потерял блокировку',
 external_termination:'ChatGPT прервал задачу',lease_lost_recovered:'запуск потерял блокировку',selected_not_settled:'обработаны не все фильмы пакета',runner_aborted:'запуск отменён',client_state_lost:'ChatGPT потерял состояние задачи',manifest_unusable:'задача не смогла разобрать список фильмов',priority_changed:'поменялся порядок очереди',profile_changed:'поменялся профиль вкуса'};
function dashboardPredictionRun(events){
 const run=(events??[]).find(event=>event?.presentation!=='batch_v2_skipped'&&['complete','completed','partial','blocked','interrupted'].includes(event?.stage));
 if(!run)return {runAt:null,runEnd:null,reason:null};
 const stop=run.stopReason||run.reason;
 return {runAt:run.at??null,runEnd:['complete','completed'].includes(run.stage)?'прошёл':'оборвался',reason:DASHBOARD_STOP_TEXT[stop]??null};
}
// The worst of the known verdicts; with none known the answer is unknown.
function dashboardWorst(...states){
 const known=states.filter(state=>state&&state!=='n');
 return known.length?known.reduce((a,b)=>DASHBOARD_RANK[b]>DASHBOARD_RANK[a]?b:a):'n';
}
// The tile's own read against the Monitor's verdict: what this request could not read is never green, a worse verdict still shows.
const dashboardOwn=(own,verdict)=>own==='n'&&verdict==='g'?'n':dashboardWorst(own,verdict);
// A read that proves nothing by itself: when it fails it only takes away a green verdict.
const dashboardReadable=(read,verdict)=>!read&&verdict==='g'?'n':verdict;
// A Watchlist or Ratings source: the sync read model answers without throwing when it cannot read, so no mode, a quarantine or unreadable evidence is unknown,
// and a last outcome that is not a success is not green.
const DASHBOARD_UNPROVEN=['held','absent','contradictory','malformed','unknown','unreadable'];
function dashboardSource(sync,name,now){
 const source=sync?.mode&&sync.health!=='unreadable'&&sync.health!=='quarantined'&&sync.recent?.length?sync.sources?.[name]:null,at=sync?.sources?.[name]?.lastSuccessAt??null;
 if(!source||DASHBOARD_UNPROVEN.includes(source.evidence))return {at,state:'n'};
 const age=dashboardAge(at,now,13*DASHBOARD_HOUR,48*DASHBOARD_HOUR),outcome=source.lastOutcome;
 if(outcome==='unknown')return {at,state:dashboardOwn('n',age)};
 return {at,state:dashboardWorst(age,outcome&&!['finished','noop','committed','no_change'].includes(outcome)?'y':'n')};
}
const dashboardStream=state=>state==='healthy'||state==='waiting'?'g':state==='delayed'?'y':state==='degraded'||state==='stale'||state==='failed'?'r':'n';
// The footer's source state as the footer colours it: «Сбой» red, «Внимание» yellow; nothing read or «нет данных» is never green.
const dashboardFooterState=state=>['healthy','running','waiting','off'].includes(state)?'g':state==='degraded'||state==='stale'?'y':state==='failed'?'r':'n';
// Age of the last proven success: fresh is green, late is yellow, very late is red, no time is unknown.
function dashboardAge(at,now,lateMs,deadMs){
 const ms=Date.parse(at||'');
 if(!Number.isFinite(ms))return 'n';
 return now-ms>deadMs?'r':now-ms>lateMs?'y':'g';
}
const dashboardRead=async work=>{try{return {ok:true,value:await work()};}catch{return {ok:false,value:null};}};
const dashboardFirst=(env,sql,...params)=>env.DB.prepare(sql).bind(...params).first();

const DASHBOARD_EPG_SQL='SELECT g.published_at AS at FROM published_epg_authority a JOIN published_epg_generation g ON g.programme_run_id=a.programme_run_id WHERE a.id=1';
const DASHBOARD_CONTROL_SQL='SELECT state,revision,updated_at AS updatedAt FROM catalog_enrichment_control WHERE id=1';
const DASHBOARD_FILM_TICK_SQL="SELECT started_at AS at FROM catalog_enrichment_tick INDEXED BY catalog_enrichment_tick_recent WHERE started_at>=? AND tick_id NOT LIKE 'person:%' ORDER BY started_at DESC LIMIT 1";
const DASHBOARD_PERSON_TICK_SQL="SELECT started_at AS at FROM catalog_enrichment_tick INDEXED BY catalog_enrichment_tick_recent WHERE started_at>=? AND tick_id>='person:' AND tick_id<'person;' ORDER BY started_at DESC LIMIT 1";
const DASHBOARD_NOTIFICATIONS_SQL='SELECT last_success_at AS at FROM notification_pass WHERE id=1';
const DASHBOARD_IMPORT_SQL='SELECT state,created_at,finished_at FROM letterboxd_import_job ORDER BY created_at DESC,id DESC LIMIT 1';

async function dashboardFacts(env,now){
 const since=new Date(now-48*DASHBOARD_HOUR).toISOString();
 let clocksRead=null;
 const clocks=()=>clocksRead||(clocksRead=Monitor.footerClocks(env));
 const reads={
  monitor:async()=>{const value=await Monitor.status(env,now);if(value.unavailable)throw new Error('monitor_unavailable');return value;},
  clocks,
  predictionSource:()=>footerPredictionSource(env,now,clocks),
  epg:()=>dashboardFirst(env,DASHBOARD_EPG_SQL),
  sync:()=>LetterboxdSync.readModel(env,{now}),
  discovery:async()=>(await readDiscoveryQueue(env)).queue,
  control:()=>dashboardFirst(env,DASHBOARD_CONTROL_SQL),
  filmTick:()=>dashboardFirst(env,DASHBOARD_FILM_TICK_SQL,since),
  personTick:()=>dashboardFirst(env,DASHBOARD_PERSON_TICK_SQL,since),
  notifications:()=>dashboardFirst(env,DASHBOARD_NOTIFICATIONS_SQL),
  channels:async()=>{
   const snapshot=await EpgChannelD1.readSnapshot(env.DB);
   if(!snapshot.ok)throw new Error('channels_unavailable');
   let unclassified=0;
   for(const channel of snapshot.channels.values())if(EpgChannelAdmin.channelView(channel,snapshot.categories,null).effective.basis==='unclassified')unclassified+=1;
   return {total:snapshot.channels.size,unclassified};
  },
  archive:async()=>({job:await dashboardFirst(env,DASHBOARD_IMPORT_SQL)}),
  // The newest prediction Events by the index (type, sort_key): why the last run ended.
  predictionRuns:async()=>(await EventRecordReader.readEventFeed(env,{type:'enrichment',limit:5})).events.map(event=>EventLegacyShape.legacyShape(event,event.refs||[])),
  // AIR-1157 (ADR 0303): the owner's pauses, at most nine rows.
  pause:()=>BackgroundPause.readBackgroundPause(env),
 };
 const names=Object.keys(reads),results=await Promise.all(names.map(name=>dashboardRead(reads[name])));
 return Object.fromEntries(names.map((name,i)=>[name,results[i]]));
}

const dashboardTile=(id,name,state,value,sub='')=>({id,name,state,value,sub});
const dashboardTime=at=>at?{at}:'—';

function dashboardBuild(facts,env,now){
 const value=name=>facts[name].ok?facts[name].value:null;
 const monitor=value('monitor'),heartbeatOk=!!monitor&&monitor.mode==='on'&&monitor.stored&&monitor.heartbeatAgeMs!==null&&monitor.heartbeatAgeMs<=DASHBOARD_MONITOR_STALE_MS;
 // What this request read itself (the Discovery classification the footer and the Monitor use, the published programme) against the stored hourly verdicts.
 const disproved=key=>MonitorPolicy.disprovedLive(key,{queue:value('discovery'),epgPublishedAt:value('epg')?.at??null,now,dailyDue:OrchestrationPolicy.dailyDue});
 const openIssues=(monitor?.openIssues??[]).filter(issue=>!disproved(issue.key));
 const stream=name=>{
  if(!heartbeatOk)return 'n';
  const stored=monitor.streams.find(item=>item.stream===name);
  const cleared=stored?.issues?.length&&stored.issues.every(issue=>disproved(issue.key));
  return dashboardStream(cleared?'healthy':stored?.state);
 };
 const word=(state,ok='работает')=>state==='g'?ok:state==='y'?'задерживается':state==='r'?'не работает':'—';

 const epgAt=value('epg')?.at??null,epgState=dashboardOwn(dashboardAge(epgAt,now,30*DASHBOARD_HOUR,48*DASHBOARD_HOUR),stream('epg'));
 // The queue reader never throws: what it could not read it answers as `unknown`.
 const queue=value('discovery'),discoveryState=dashboardReadable(!!queue&&queue.state!=='unknown',stream('discovery'));
 const sync=value('sync'),syncStream=dashboardWorst(stream('letterboxd'),stream('ratings'));
 const source=name=>{const own=dashboardSource(sync,name,now);return {at:own.at,state:dashboardOwn(own.state,syncStream)};};
 const ratings=source('ratings'),watchlist=source('watchlist'),drain=sync?.mode==='switching';
 const control=value('control')?.state??null,paused=control==='paused';
 const enrichmentState=control==='inactive'?'n':paused?'y':dashboardReadable(control!==null,stream('catalog_enrichment'));
 const personState=stream('person_enrichment');
 // Never run or unread is unknown; a late pass is yellow, however late.
 // A resume (its own or «stop all») starts the lateness anew: the hours under a pause are not the pass's delay.
 const notifiedAt=value('notifications')?.at??null;
 const resumedAt=['notifications','all'].map(key=>facts.pause?.value?.rows?.[key]).map(row=>row?.paused===false?Date.parse(row.changedAt):NaN).filter(Number.isFinite);
 const notificationState=dashboardAge(notifiedAt&&new Date(Math.max(Date.parse(notifiedAt),...resumedAt)).toISOString(),now,DASHBOARD_NOTIFICATIONS_LATE_MS,Infinity);
 // AIR-1221: «Прогнозы» is the footer's row (same state and last success). The Monitor's stored stream verdict is hourly and calls a run history it
 // cannot judge «delayed»; only its open incident, the one it alerts about, is added on top.
 const predictionRow=value('predictionSource'),predictionAt=predictionRow?.lastSuccessAt??null;
 const predictionAlarm=heartbeatOk&&openIssues.some(issue=>String(issue.key).startsWith('predictions_'));
 const predictionVerdict=predictionAlarm?'r':dashboardFooterState(predictionRow?.state);
 const idleMs=predictionAt?now-Date.parse(predictionAt):null;
 // A success inside the no-progress hour (ADR 0182) contradicts «stopped»: a stored verdict that is still red is a problem not yet cleared, never «stands for 0 days».
 const predictionRecent=idleMs!==null&&idleMs<DASHBOARD_HOUR,predictionState=predictionRecent&&predictionVerdict==='r'?'y':predictionVerdict;
 const idleDays=idleMs===null?null:Math.floor(idleMs/(24*DASHBOARD_HOUR));
 const undelivered=monitor?.lastDeliveryFailure??null;
 const monitoring=!monitor?dashboardTile('monitoring','Мониторинг','n','—','не прочитан')
  :monitor.mode!=='on'?dashboardTile('monitoring','Мониторинг','y','выключен')
  :!monitor.stored?dashboardTile('monitoring','Мониторинг','n','—','ещё не запускался')
  :!heartbeatOk?dashboardTile('monitoring','Мониторинг','r','не отвечает',{prefix:'последний запуск ',at:monitor.heartbeatAt})
  :!monitor.alerting?dashboardTile('monitoring','Мониторинг','y','некуда слать')
  :undelivered?dashboardTile('monitoring','Мониторинг','r','не доставляет',{prefix:'сбой ',at:undelivered.at})
  :dashboardTile('monitoring','Мониторинг','g',monitor.transport==='telegram'?'Telegram':'вебхук','включён');

 const processes=[
  dashboardTile('epg','Программа передач',epgState,dashboardTime(epgAt),epgAt?'обновлена':'нет данных'),
  dashboardTile('discovery','Находки',discoveryState,queue?.state==='empty'?'очередь пуста':word(discoveryState)),
  dashboardTile('ratings','Оценки Letterboxd',ratings.state,dashboardTime(ratings.at),'последнее обновление'),
  dashboardTile('watchlist','Watchlist',drain?'y':watchlist.state,drain?'переключается':dashboardTime(watchlist.at),'последнее обновление'),
  dashboardTile('enrichment','Обогащение фильмов',enrichmentState,paused?'на паузе':word(enrichmentState),value('filmTick')?.at?{prefix:'запуск ',at:value('filmTick').at}:''),
  dashboardTile('people','Имена и портреты',personState,word(personState),value('personTick')?.at?{prefix:'запуск ',at:value('personTick').at}:''),
  dashboardTile('producer','Обработка каталога',stream('canonical_producer'),word(stream('canonical_producer'))),
  dashboardTile('predictions','Прогнозы',predictionState,predictionState==='r'&&idleDays>=1?{days:idleDays,prefix:'стоят '}:word(predictionState),predictionAt?{prefix:'последний успех ',at:predictionAt}:''),
  dashboardTile('notifications','Центр уведомлений',notificationState,word(notificationState),notifiedAt?{prefix:'проход ',at:notifiedAt}:''),
  monitoring,
 ];

 // The time each row was last seen, kept apart from `value` (a pause replaces it). Only facts already read above.
 const lastAt={epg:epgAt,discovery:queue?.lastChunkAt,ratings:ratings.at,watchlist:watchlist.at,enrichment:value('filmTick')?.at,people:value('personTick')?.at,
  producer:value('clocks')?.canonicalProducer?.progressAt,notifications:notifiedAt,predictions:predictionAt,monitoring:monitor?.heartbeatAt};
 for(const tile of processes)tile.lastAt=lastAt[tile.id]??null;

 // AIR-1157 (ADR 0303): a paused process is never green, whatever its last success says; an unread pause takes green away.
 const pauseRead=facts.pause,pauseUnread=!!pauseRead&&!pauseRead.ok,pauseRows=pauseRead?.value?.rows??{},stoppedAll=pauseRows.all?.paused===true;
 const held=new Set();
 for(const tile of processes){
  if(tile.id==='monitoring')continue;
  const key=DASHBOARD_PAUSE_KEY[tile.id]??tile.id;
  const own=pauseRows[key]?.paused===true,waits=tile.id==='people'&&paused;
  if(stoppedAll||own||waits){held.add(tile.id);Object.assign(tile,{state:'y',value:stoppedAll?'остановлено':'на паузе'});}
  else if(pauseUnread&&tile.state==='g')tile.state='n';
 }
 const channels=value('channels'),job=value('archive')?.job??null;

 const todo=[];
 const streamsOf={ratings:['letterboxd','ratings'],watchlist:['letterboxd'],enrichment:['catalog_enrichment'],people:['person_enrichment'],producer:['canonical_producer']};
 const covered=new Set();
 if(stoppedAll)todo.push({kind:'stopped',state:'r',title:'Всё фоновое остановлено',since:pauseRows.all.changedAt??null});
 for(const item of processes){
  const names=streamsOf[item.id]??[item.id];
  const issues=openIssues.filter(issue=>names.includes(monitor.streams.find(entry=>entry.issues?.some(found=>found.key===issue.key))?.stream));
  const key=DASHBOARD_PAUSE_KEY[item.id]??item.id;
  // AIR-1157: a paused process is one row with its switch; an open Monitor issue of it is not answered by the pause and stays listed below.
  if(held.has(item.id)){
   // Ratings and Watchlist share one switch; «stop all» and a pause inherited from enrichment have their own row.
   if(!stoppedAll&&pauseRows[key]?.paused===true&&!todo.some(row=>row.kind==='paused'&&row.key===key))todo.push({kind:'paused',state:'y',key,title:(key==='letterboxd'?'Letterboxd':item.name)+': на паузе',since:pauseRows[key].changedAt??null});
   continue;
  }
  if(item.state!=='r'&&item.state!=='y')continue;
  if(item.id==='enrichment'&&paused){todo.push({kind:'paused',state:'y',key:'enrichment',title:item.name+': на паузе',since:value('control')?.updatedAt??null});continue;}
  for(const issue of issues)covered.add(issue.key);
  const problems=[...new Set(issues.map(issue=>dashboardIssueText(issue.key)))];
  if(item.id==='predictions'){
   todo.push({kind:'predictions',state:item.state,title:'Прогнозы не считаются',days:item.state==='r'&&idleDays>=1?idleDays:null,hours:item.state==='r'&&idleDays===0?Math.floor(idleMs/DASHBOARD_HOUR):null,recovered:predictionRecent&&(predictionVerdict==='r'||issues.some(issue=>String(issue.key).startsWith('predictions_no_progress'))),lastSuccessAt:predictionAt,...dashboardPredictionRun(value('predictionRuns')),problems});
   continue;
  }
  if(item.id==='monitoring'){
   const failing=item.value==='не доставляет';
   todo.push({kind:'monitoring',state:item.state,title:failing?'Сообщения о сбоях не доставляются':env.MONITOR!=='on'?'Мониторинг выключен':'Мониторинг: '+item.value,
    ...(failing?{at:undelivered.at,reason:dashboardDeliveryText(undelivered.reason)}:{}),problems});
   continue;
  }
  todo.push({kind:'process',state:item.state,key,id:item.id,title:item.name+(item.state==='r'?': не работает':': нужно внимание'),lastAt:item.value?.at??null,problems});
 }
 // An open Monitor issue that no row above shows is still the owner's to see, in plain words.
 for(const issue of openIssues)if(!covered.has(issue.key))todo.push({kind:'issue',state:issue.critical?'r':'y',title:dashboardIssueText(issue.key),since:issue.firstSeenAt});
 if(job?.state==='failed')todo.push({kind:'link',state:'r',title:'Импорт архива Letterboxd не завершён',href:'/admin/letterboxd',label:'Открыть архив'});
 if(channels?.unclassified)todo.push({kind:'channels',state:'y',title:'Каналы без категории: '+channels.unclassified,total:channels.total,count:channels.unclassified});
 todo.sort((a,b)=>DASHBOARD_RANK[b.state]-DASHBOARD_RANK[a.state]);
 // What this request could not read is said, never counted as «nothing to do».
 const unread=[!facts.monitor.ok&&'мониторинг',!facts.channels.ok&&'каналы',!facts.archive.ok&&'архив Letterboxd',pauseUnread&&'паузы'].filter(Boolean);
 const stored=value('control');
 return {contract:'admin-dashboard/2',checkedAt:new Date(now).toISOString(),todo,unread,processes,
  control:stored?{state:stored.state,revision:Number(stored.revision),updatedAt:stored.updatedAt??null}:null};
}

// «Журнал»: the stored run records of the background processes, one page of at most 20, by the type index (or the feed order for all). Owner actions are not runs.
const DASHBOARD_JOURNAL_TYPES=['epg','discovery','ratings','watchlist','enrichment','catalog_enrichment','canonical_producer','catalog_posters'];
async function dashboardJournal(env,params){
 const type=params.get('journal'),cursor=params.get('cursor');
 if(type!=='all'&&!DASHBOARD_JOURNAL_TYPES.includes(type))return adminError('invalid_request',400);
 try{
  const page=await EventRecordReader.readEventFeed(env,{type:type==='all'?null:type,cursor,limit:20});
  return json({contract:'admin-journal/1',events:page.events.filter(event=>DASHBOARD_JOURNAL_TYPES.includes(event.type)).map(event=>EventLegacyShape.legacyShape(event,event.refs||[])),cursor:page.cursor??null});
 }catch(error){return error?.code==='invalid_cursor'?adminError('invalid_request',400):adminError('unavailable',503);}
}

async function adminDashboardRoute(request,env){
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 if(!env.DB)return adminError('storage_unavailable',503);
 const params=new URL(request.url).searchParams;
 if(params.has('journal'))return dashboardJournal(env,params);
 const now=Date.now();
 return json(dashboardBuild(await dashboardFacts(env,now),env,now));
}
