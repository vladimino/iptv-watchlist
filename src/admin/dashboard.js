// Owner-only admin home «Обзор»: GET /api/admin/dashboard. One read of traffic-light tiles (admin sections and background processes) and the owner's actions.
// Every statement is a point read, an index walk over a short time window, or a table that stays small (channels, import jobs, monitor incidents): no statement
// scans or counts the catalogue (ADR 0273 ceiling, amendment 10). Process verdicts are the Monitor's stored ones, worsened by the tile's own read; a tile whose
// own source cannot be read or has failed is never green. Films, People and Limb have no cheap honest number, so they are grey. Nothing is written and no provider is called.
const DASHBOARD_HOUR=3600000,DASHBOARD_MONITOR_STALE_MS=3*DASHBOARD_HOUR;
const DASHBOARD_RANK={g:1,n:0,y:2,r:3};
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
// Age of the last proven success: fresh is green, late is yellow, very late is red, no time is unknown.
function dashboardAge(at,now,lateMs,deadMs){
 const ms=Date.parse(at||'');
 if(!Number.isFinite(ms))return 'n';
 return now-ms>deadMs?'r':now-ms>lateMs?'y':'g';
}
const dashboardRead=async work=>{try{return {ok:true,value:await work()};}catch{return {ok:false,value:null};}};
const dashboardFirst=(env,sql,...params)=>env.DB.prepare(sql).bind(...params).first();

const DASHBOARD_EPG_SQL='SELECT g.published_at AS at FROM published_epg_authority a JOIN published_epg_generation g ON g.programme_run_id=a.programme_run_id WHERE a.id=1';
const DASHBOARD_CONTROL_SQL='SELECT state FROM catalog_enrichment_control WHERE id=1';
const DASHBOARD_FILM_TICK_SQL="SELECT started_at AS at FROM catalog_enrichment_tick INDEXED BY catalog_enrichment_tick_recent WHERE started_at>=? AND tick_id NOT LIKE 'person:%' ORDER BY started_at DESC LIMIT 1";
const DASHBOARD_PERSON_TICK_SQL="SELECT started_at AS at FROM catalog_enrichment_tick INDEXED BY catalog_enrichment_tick_recent WHERE started_at>=? AND tick_id>='person:' AND tick_id<'person;' ORDER BY started_at DESC LIMIT 1";
const DASHBOARD_IMPORT_SQL='SELECT state,created_at,finished_at FROM letterboxd_import_job ORDER BY created_at DESC,id DESC LIMIT 1';

async function dashboardFacts(env,now){
 const since=new Date(now-48*DASHBOARD_HOUR).toISOString();
 const reads={
  monitor:async()=>{const value=await Monitor.status(env,now);if(value.unavailable)throw new Error('monitor_unavailable');return value;},
  clocks:()=>Monitor.footerClocks(env),
  epg:()=>dashboardFirst(env,DASHBOARD_EPG_SQL),
  sync:()=>LetterboxdSync.readModel(env,{now}),
  discovery:async()=>(await readDiscoveryQueue(env)).queue,
  control:()=>dashboardFirst(env,DASHBOARD_CONTROL_SQL),
  filmTick:()=>dashboardFirst(env,DASHBOARD_FILM_TICK_SQL,since),
  personTick:()=>dashboardFirst(env,DASHBOARD_PERSON_TICK_SQL,since),
  posters:async()=>typeof CatalogPosterWeekly==='undefined'?null:CatalogPosterWeekly.readStatus(env,{monitorOn:env.MONITOR==='on',nowMs:now}),
  channels:async()=>{
   const snapshot=await EpgChannelD1.readSnapshot(env.DB);
   if(!snapshot.ok)throw new Error('channels_unavailable');
   let unclassified=0;
   for(const channel of snapshot.channels.values())if(EpgChannelAdmin.channelView(channel,snapshot.categories,null).effective.basis==='unclassified')unclassified+=1;
   return {total:snapshot.channels.size,unclassified};
  },
  archive:async()=>({job:await dashboardFirst(env,DASHBOARD_IMPORT_SQL)}),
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
 const stream=name=>heartbeatOk?dashboardStream(monitor.streams.find(item=>item.stream===name)?.state):'n';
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
 const posters=value('posters'),posterState=!posters?'n':posters.state==='healthy_idle'||posters.state==='waiting'?'g':posters.state==='overdue'||posters.state==='stalled'?'y':posters.state==='failed'?'r':'n';
 const predictionAt=value('clocks')?.predictions?.progressAt??null,predictionState=dashboardReadable(value('clocks'),stream('predictions'));
 const idleDays=predictionAt?Math.floor((now-Date.parse(predictionAt))/(24*DASHBOARD_HOUR)):null;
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
  ...(typeof CatalogPosterWeekly==='undefined'?[]:[dashboardTile('posters','Постеры',posterState,dashboardTime(posters?.freshnessAt),'раз в неделю')]),
  dashboardTile('predictions','Прогнозы',predictionState,predictionState==='r'&&idleDays!==null?{days:idleDays,prefix:'стоят '}:word(predictionState),predictionAt?{prefix:'последний успех ',at:predictionAt}:''),
  monitoring,
 ];

 // AIR-1157 (ADR 0303): a paused process is never green, whatever its last success says; an unread pause takes green away.
 const pauseRead=facts.pause,pauseUnread=!!pauseRead&&!pauseRead.ok,pauseRows=pauseRead?.value?.rows??{},stoppedAll=pauseRows.all?.paused===true;
 const held=new Set();
 for(const tile of processes){
  if(tile.id==='monitoring')continue;
  const key=tile.id==='ratings'||tile.id==='watchlist'?'letterboxd':tile.id;
  const own=pauseRows[key]?.paused===true,waits=tile.id==='people'&&paused;
  if(stoppedAll||own||waits){held.add(tile.id);Object.assign(tile,{state:'y',value:stoppedAll?'остановлено':'на паузе'});}
  else if(pauseUnread&&tile.state==='g')tile.state='n';
 }
 const channels=value('channels'),archive=value('archive'),job=archive?.job??null;
 const archiveTile=!archive?dashboardTile('archive','Архив Letterboxd','n','—','не прочитан')
  :!job?dashboardTile('archive','Архив Letterboxd','n','—','импорт не запускался')
  :job.state==='completed'?dashboardTile('archive','Архив Letterboxd','g',dashboardTime(job.finished_at||job.created_at),'импортирован')
  :job.state==='failed'?dashboardTile('archive','Архив Letterboxd','r','ошибка импорта')
  :job.state==='paused'?dashboardTile('archive','Архив Letterboxd','y','импорт на паузе')
  :dashboardTile('archive','Архив Letterboxd','g','идёт импорт');
 const pauses=[...(stoppedAll?[]:processes.filter(tile=>held.has(tile.id)).map(tile=>tile.name)),paused&&'обогащение',drain&&'Watchlist',env.MONITOR!=='on'&&'мониторинг',!stoppedAll&&pauseRows.notifications?.paused===true&&'Центр уведомлений'].filter(Boolean);
 const settingsKnown=!!control&&!!sync?.mode&&sync.health!=='unreadable'&&sync.health!=='quarantined';
 const sections=[
  {...dashboardTile('films','Фильмы','n','—','не считается'),href:'/admin/films'},
  {...dashboardTile('persons','Люди','n','—','не считается'),href:'/admin/people'},
  {...dashboardTile('limb','Лимб','n','—','не считается'),href:'/admin/limb'},
  {...(channels?dashboardTile('channels','Каналы',channels.unclassified?'y':'g',channels.unclassified?channels.unclassified+' без категории':'все с категорией','из '+channels.total):dashboardTile('channels','Каналы','n','—','не прочитаны')),href:'/admin/channels'},
  {...archiveTile,href:'/admin/letterboxd'},
  {...(stoppedAll?dashboardTile('settings','Настройки','r','всё остановлено'):dashboardTile('settings','Настройки',pauses.length?'y':settingsKnown&&!pauseUnread?'g':'n',pauses.length?'есть паузы':settingsKnown&&!pauseUnread?'всё включено':'—',[...new Set(pauses)].join(', '))),href:'/admin/settings'},
 ];

 // One action per process that is not green and not merely unknown, then the owner's own queues.
 const actions=[];
 const streamsOf={ratings:['letterboxd','ratings'],watchlist:['letterboxd'],enrichment:['catalog_enrichment'],people:['person_enrichment'],producer:['canonical_producer'],posters:['catalog_posters']};
 const covered=new Set();
 for(const tile of processes){
  if(tile.state!=='r'&&tile.state!=='y'||stoppedAll&&held.has(tile.id))continue;
  const names=streamsOf[tile.id]??[tile.id];
  const issues=(monitor?.openIssues??[]).filter(issue=>names.includes(monitor.streams.find(item=>item.issues?.some(entry=>entry.key===issue.key))?.stream));
  // AIR-1157: a pause does not answer an open Monitor issue; it stays listed on its own below.
  if(!held.has(tile.id))for(const issue of issues)covered.add(issue.key);
  if(held.has(tile.id)){actions.push({state:'y',title:{text:tile.name+': на паузе'},sub:'',action:{label:'Открыть настройки',href:'/admin/settings'}});continue;}
  const settings=(tile.id==='enrichment'&&paused)||(tile.id==='monitoring'&&env.MONITOR!=='on');
  const failing=tile.id==='monitoring'&&tile.value==='не доставляет';
  const title=failing?{text:'Мониторинг: сообщения не доставляются'}:tile.id==='predictions'?{text:'Прогнозы не считаются',since:predictionAt}:{text:tile.name+(settings&&paused?': на паузе':tile.state==='r'?': не работает':': нужно внимание')};
  actions.push({state:tile.state,title,sub:tile.id==='predictions'?'Проверь задачи прогнозов в ChatGPT.':'',
   action:settings?{label:'Открыть настройки',href:'/admin/settings'}:{label:'Скопировать подробности',copy:[tile.name,...(failing?['сбой доставки '+undelivered.at+': '+undelivered.reason]:[]),...issues.map(issue=>issue.key+' с '+issue.firstSeenAt),...(predictionAt&&tile.id==='predictions'?['последний успех '+predictionAt]:[]),...(!issues.length&&epgAt&&tile.id==='epg'?['программа опубликована '+epgAt]:[])].join('\n')}});
 }
 if(stoppedAll)actions.push({state:'r',title:{text:'Всё фоновое остановлено'},sub:'',action:{label:'Открыть настройки',href:'/admin/settings'}});
 // An open Monitor issue that no tile shows is still the owner's to see.
 for(const issue of monitor?.openIssues??[])if(!covered.has(issue.key))actions.push({state:issue.critical?'r':'y',title:{text:'Мониторинг: открытая проблема',since:issue.firstSeenAt},sub:issue.key,action:{label:'Скопировать подробности',copy:issue.key+' с '+issue.firstSeenAt}});
 if(job?.state==='failed')actions.push({state:'r',title:{text:'Импорт архива Letterboxd не завершён'},sub:'',action:{label:'Открыть архив',href:'/admin/letterboxd'}});
 if(channels?.unclassified)actions.push({state:'y',title:{text:'Каналы без категории: '+channels.unclassified},sub:'',action:{label:'Разобрать',href:'/admin/channels'}});
 actions.sort((a,b)=>DASHBOARD_RANK[b.state]-DASHBOARD_RANK[a.state]);
 return {contract:'admin-dashboard/1',checkedAt:new Date(now).toISOString(),actions,sections,processes};
}

async function adminDashboardRoute(request,env){
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 if(!env.DB)return adminError('storage_unavailable',503);
 const now=Date.now();
 return json(dashboardBuild(await dashboardFacts(env,now),env,now));
}
