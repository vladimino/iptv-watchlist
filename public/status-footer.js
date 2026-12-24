// Admin pages mount the same status footer as the programme. The block from the run-status
// table through loadPredictionQueue is copied from public/app.js and kept identical; the
// programme script stays the one that also paints events. This file never calls the writing reads.
(() => {
const $ = selector => document.querySelector(selector);
function filmWord(n){return n%10===1&&n%100!==11?'фильм':n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?'фильма':'фильмов';}
function madridStamp(ms,options={day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}){return new Intl.DateTimeFormat('ru',{timeZone:'Europe/Madrid',...options}).format(new Date(ms));}
function madridDay(ms){return new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ms));}
let footerReady=false,footerLoading=false,footerReadAt=0;
const FOOTER_RUN_STATUS={idle:'не запускался',running:'выполняется',completed:'завершён',blocked:'приостановлен',interrupted:'прерван'};
const INTEGRATION_STATE={healthy:'работает',degraded:'требует внимания',failed:'сбой',stale:'давний успех',unknown:'нет данных',off:'выключено',running:'выполняется',waiting:'ожидает'};
const INTEGRATION_CODE={ok:'',stale:'последний успех давно',no_data:'',running:'',ratings_blocked:'список оценок временно недоступен',ratings_challenge:'Letterboxd ответил проверкой',ratings_cooldown:'запрос пропущен: общий cooldown',watchlist_rate_limited:'watchlist ограничен, причина не подтверждена',watchlist_cooldown:'запрос watchlist пропущен: общий cooldown',watchlist_http_429:'watchlist ответил 429',watchlist_challenge:'watchlist ответил проверкой',watchlist_unavailable:'watchlist недоступен',watchlist_held:'запись watchlist удержана',watchlist_incomplete:'watchlist прочитан не полностью',ratings_incomplete:'список оценок прочитан не полностью',ratings_rate_limit:'слишком много запросов',ratings_failed:'оценки прочитать не удалось',ratings_unreadable:'хранилище оценок не ответило',ratings_held:'хранилище оценок удержано',ratings_pending:'чтение оценок не завершилось, причина неизвестна',watchlist_failed:'watchlist прочитать не удалось',watchlist_stuck:'синхронизация не завершилась',epg_http:'загрузка EPG не удалась',epg_window:'EPG не покрывает текущее окно',epg_parse:'разбор EPG не удался',epg_failed:'обновление EPG не завершилось',epg_unproven:'публикация этого поколения не подтверждена',resolver_waiting:'',resolver_backoff:'распознавание подождёт: слишком много запросов',resolver_unconfigured:'распознавание не настроено',resolver_failed:'распознавание остановилось',resolver_no_recent_progress:'нет подтверждённого выполнения · вероятна внешняя блокировка; проверь Usage',queue_empty:'очередь пуста',resolver_epg_priority:'пауза на время обновления программы',resolver_handoff:'смена программы',resolver_unconfirmed:'состояние очереди не подтверждено',prediction_interrupted:'запуск прерван',prediction_blocked:'прогнозы приостановлены',prediction_runs_interrupted:'часть запусков прервалась',prediction_no_recent_progress:'нет подтверждённого прогресса прогнозов',poster_idle:'',poster_hydrated:'на прошлой неделе найдены новые постеры',poster_retry_scheduled:'повторная попытка запланирована',poster_overdue:'еженедельная проверка не выполнена вовремя',poster_stalled:'проверка зависла или отчёт не доставлен',poster_lost:'данные проверки постеров пропали',poster_failed:'проверка постеров не удалась',metadata_attention:'метаданные и локализация требуют внимания',producer_current:'актуально для опубликованной программы',producer_partial:'проход завершён, покрытие ещё открыто',producer_repair_exhausted:'восстановление идентификации исчерпало эпохи',producer_repair_stalled:'восстановление идентификации без прогресса',producer_coverage_unknown:'покрытие каталога не прочитано',producer_running:'',producer_waiting:'ждёт запуска',producer_no_publication:'нет опубликованной программы',producer_lagging:'отстаёт от публикации',producer_stalled:'нет подтверждённого прогресса больше 2 ч',producer_failed:'остановлено, будет автоматический повтор',producer_blocked:'остановлено, нужно решение владельца',producer_held:'приостановлено при поставке',producer_unconfirmed:'движение не подтверждено: монитор давно не обновлял отметку прогресса',producer_unreadable:'статус не прочитан',person_not_activated:'не активировано',person_disabled:'отключено в настройках',person_paused:'общий запуск каталога приостановлен',person_bootstrapping:'первичный обход персон',person_active:'',person_between_runs:'ждёт очередного запуска',person_waiting_film:'ждёт очередь фильмов',person_idle:'работы нет',person_backoff_wait:'ждёт повторной попытки',person_stale:'нет подтверждённого прогресса больше 2 ч',person_stuck:'нет подтверждённого прогресса больше 6 ч',person_failing:'остались только повторы после ошибок',person_progress_unread:'прогресс не подтверждён',person_unreadable:'статус не прочитан'};
// AIR-593. «Обогащение каталога» (canonical Producer): the stop reason by its recovery class only, never a raw code or identifier.
const PRODUCER_REASON={identity:'конфликт идентификации фильма',transient:'временный сбой хранилища или сети',receipt:'конфликт подтверждения записи',authority:'каталог закрыт для записи',terminal:'ошибка данных или настройки',fail_closed:'неклассифицированная ошибка',exhausted:'автоматические повторы исчерпаны'};
// The Producer counts processing units, not films. An unknown count says «нет данных», never 0; a held or unreadable status shows no stale numbers.
function producerDetail(source,stamp){if(source?.id!=='canonical_producer'||['unreadable','held_by_delivery'].includes(source.status))return [];const int=value=>Number.isInteger(value)&&value>=0?value:null,n=value=>value.toLocaleString('ru'),done=int(source.processed),total=int(source.unitCount),failed=int(source.failedUnits),units=value=>value%10===1&&value%100!==11?'единицы':'единиц',parts=[];if(source.publishedAt)parts.push(`EPG от ${stamp(source.publishedAt)}`);if(source.reason)parts.push(`причина: ${PRODUCER_REASON[source.reason]||PRODUCER_REASON.fail_closed}`);if(source.status!=='current'&&source.code!=='producer_no_publication'&&source.code!=='producer_waiting')parts.push(done!==null&&total!==null?`обработано ${n(done)} из ${n(total)} ${units(total)}`:'обработано: нет данных');if(failed)parts.push(`с ошибкой: ${n(failed)}`);if(source.coverage===null&&source.status==='coverage_unknown')parts.push('покрытие: неизвестно');else if(int(source.coverage)&&source.coverage>0)parts.push(`открыто покрытие: ${n(source.coverage)}`);if(source.repair==='exhausted')parts.push('восстановление идентификации исчерпало эпохи');if(source.repair==='stalled')parts.push('восстановление идентификации без прогресса');if(int(source.phaseA))parts.push(`фаза A: ${n(source.phaseA)}`);if(int(source.phaseB))parts.push(`фаза B: ${n(source.phaseB)}`);if(int(source.recoveredSources))parts.push(`восстановлено источников: ${n(source.recoveredSources)}`);if(source.recoveredFilms===null&&int(source.recoveredSources))parts.push('разных фильмов: неизвестно');else if(int(source.recoveredFilms))parts.push(`разных фильмов: ${n(source.recoveredFilms)}`);if(source.unannounced===null&&int(source.recoveredSources))parts.push('не объявлено: неизвестно');else if(int(source.unannounced))parts.push(`не объявлено в этом поколении: ${n(source.unannounced)}`);if(int(source.unannouncedOlder))parts.push(`не объявлено из прежних поколений: ${n(source.unannouncedOlder)}`);if(source.nextAttemptAt)parts.push(`повтор не раньше ${stamp(source.nextAttemptAt)}`);if(source.status==='stalled')parts.push(source.progressAt?`последний прогресс ${stamp(source.progressAt)}`:'прогресс не подтверждён');return parts;}
function personDetail(source,stamp){if(source?.id!=='person_enrichment'||['off','unknown'].includes(source.state))return [];const int=value=>Number.isInteger(value)&&value>=0?value:null,n=value=>value.toLocaleString('ru'),low=source.lowerBound===true,queue=value=>{const v=int(value);return v===null?'нет данных':v===0&&!low?'очередь пуста':`ждут ${low?'не менее ':''}${n(v)}`;},shown=value=>int(value)===null?'нет данных':n(value),parts=[`имена: ${queue(source.names?.backlog)}`,`портреты: ${queue(source.portraits?.backlog)}`];if(int(source.names?.failing)||int(source.portraits?.failing))parts.push(`повторы после ошибок, не менее: имена ${shown(source.names?.failing)}, портреты ${shown(source.portraits?.failing)}`);if(int(source.names?.complete)!==null)parts.push(`имён готово: ${n(source.names.complete)}`);if(int(source.portraits?.present)!==null)parts.push(`персон с портретом: ${n(source.portraits.present)}`);if(int(source.inboxPending))parts.push(`сигналов в очереди: ${n(source.inboxPending)}`);if(source.nextRetryAt&&['person_failing','person_backoff_wait'].includes(source.code))parts.push(`повтор не раньше ${stamp(source.nextRetryAt)}`);if(!source.progressAt&&!source.lastSuccessAt&&['running','waiting','degraded'].includes(source.state)&&source.code!=='person_paused'&&source.code!=='person_waiting_film')parts.push('прогресс не подтверждён');return parts;}
const FOOTER_RUN_REASON={queue_empty:'',eligible_queue_empty:'остались фильмы без прогноза',manifest_spent:'пакет манифеста исчерпан',retry_backoff:'остались фильмы без прогноза',quota:'лимит',time_budget:'лимит времени',parse_error:'ошибка формата',storage_error:'ошибка хранения',model_error:'ошибка модели',model_unavailable:'модель недоступна',api_error:'ошибка API',lease_lost:'сеанс потерян',lease_expired:'сеанс истёк',profile_changed:'модель вкуса обновлена',format_error_storm:'ошибки формата',external_termination:'внешняя остановка',priority_changed:'приоритет обновлён'};
function formatCoveragePercent(value){const number=Number(value);return Number.isFinite(number)?`${number.toLocaleString('ru',{maximumFractionDigits:1})}%`:'';}
const NORMAL_RUN_REASONS=['queue_empty','eligible_queue_empty','manifest_spent','retry_backoff'];
function retryStamp(ms,referenceMs){return madridStamp(ms,madridDay(ms)===madridDay(referenceMs)?{hour:'2-digit',minute:'2-digit'}:{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});}
// Queue outcome from stored slices only: a drained queue, films deferred by a retry timestamp, films ready for the next
// run, or a neutral remainder when the record has no slices. Never derived from the stop reason alone. "Drained" needs an
// explicit `outstanding: 0` from the slices and a coverage that does not contradict it; legacy counters, even zeros, are
// not evidence of a drained queue.
function queueOutcomeText(queue,referenceMs=Date.now(),coverage=null){
 const int=value=>Number.isInteger(value)?value:null,hot=int(queue?.hotPending),cold=int(queue?.coldPending),sliced=int(queue?.outstanding),outstanding=sliced??(hot!==null&&cold!==null?hot+cold:null);
 if(outstanding===null)return null;
 const one=n=>n%10===1&&n%100!==11,few=n=>n%10>=2&&n%10<=4&&(n%100<12||n%100>14),count=n=>`${n.toLocaleString('ru')} ${filmWord(n)}`,remained=n=>one(n)?'Остался':few(n)?'Остались':'Осталось',waits=n=>one(n)?'ожидает':'ожидают',ready=n=>one(n)?'готов':'готовы';
 const eligible=int(queue?.eligibleNow),deferred=int(queue?.deferredByRetry),unknown={state:'unknown',short:outstanding>0?`${count(outstanding)} без актуального прогноза`:'данные об очереди неполные',long:outstanding>0?'Остались фильмы без прогноза.':'Остаток очереди в этой записи не сохранён.'};
 if(sliced===null||eligible===null||deferred===null)return unknown;
 const current=int(coverage?.currentPredictionsTotal),total=int(coverage?.confirmedFilmsTotal),coverageIncomplete=current!==null&&total!==null&&current<total;
 if(outstanding===0)return coverageIncomplete?{state:'inconsistent',short:'остались фильмы без прогноза',long:'Остались фильмы без прогноза.'}:{state:'drained',short:'все фильмы с актуальными прогнозами',long:'Все фильмы с актуальными прогнозами.'};
 const retryAt=Date.parse(queue.nextRetryAt),when=Number.isFinite(retryAt)?` не раньше ${retryStamp(retryAt,referenceMs)}`:'',head=`${remained(outstanding)} ${count(outstanding)} без актуального прогноза.`;
 if(deferred>0&&eligible===0){const others=outstanding-deferred;return {state:'deferred',short:`${count(deferred)} ${waits(deferred)} повторной попытки${when}`,long:`${head} ${deferred===outstanding?(one(deferred)?'Ожидает':'Ожидают'):`${count(deferred)} ${waits(deferred)}`} повторной попытки${when}.${others>0?` Ещё ${count(others)} ${one(others)?'ждёт':'ждут'} своей очереди вне окна.`:''}`};}
 if(eligible>0)return {state:'ready',short:`${count(eligible)} ${ready(eligible)} к следующему запуску`,long:`${head} ${count(eligible)} ${ready(eligible)} к следующему запуску${deferred>0?`, ${count(deferred)} ${waits(deferred)} повторной попытки${when}`:''}.`};
 return {state:'waiting',short:`${count(outstanding)} без актуального прогноза`,long:head};
}
function footerStatusText(data){
 const n=value=>(Number.isFinite(Number(value))?Number(value):0).toLocaleString('ru'),finiteCount=value=>typeof value==='number'&&Number.isFinite(value)?value:null,pct=value=>finiteCount(value)===null?'':` · ${formatCoveragePercent(value)}`,coverageLine=(current,total,percent)=>{const left=finiteCount(current),right=finiteCount(total);return left===null||right===null?'нет данных':`${left.toLocaleString('ru')}/${right.toLocaleString('ru')} с актуальным прогнозом${pct(percent)}`;},date=(value,options)=>{const ms=typeof value==='number'?value:Date.parse(value);return Number.isFinite(ms)?new Intl.DateTimeFormat('ru',{timeZone:'Europe/Madrid',...options}).format(new Date(ms)):'—';};
 const c=data.coverage||{},p=data.predictions||{},epg=data.epgTmdb||{},watchlist=data.watchlist||{},run=data.lastRun,profile=data.profile;
 const local=coverageLine(c.currentPredictionsTotal,c.confirmedFilmsTotal,c.localPercent);
 const windowCoverage=coverageLine(c.windowCurrentPredictions,c.windowFilmsTotal,c.windowPercent);
 const active=run?.status==='running',runStatus=run?FOOTER_RUN_STATUS[run.status]||'завершён':'не запускался',outcome=queueOutcomeText({...p,hotPending:p.pendingHot,coldPending:p.pendingCold},Number.isFinite(Date.parse(data.generatedAt))?Date.parse(data.generatedAt):Date.now(),c),normalRun=!!run&&!active&&(!run.reason||NORMAL_RUN_REASONS.includes(run.reason))&&['completed','blocked'].includes(run.status);
 let runReason=active||!run?'':normalRun?(outcome?.short??FOOTER_RUN_REASON[run.reason]??''):run.reason?FOOTER_RUN_REASON[run.reason]||'ошибка':'';
 if(!active&&run?.reason==='quota'){const confirmed=date(run.finishedAt,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});runReason=confirmed==='—'?'лимит использования':`лимит использования · подтверждено ${confirmed}`;}
 const runLine=`${runStatus}${runReason?` · ${runReason}`:''}`;
 const deferredLine=Number.isInteger(p.deferredByRetry)?p.deferredByRetry?`${n(p.deferredByRetry)} ${filmWord(p.deferredByRetry)}${p.nextRetryAt?` · не раньше ${date(p.nextRetryAt,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}`:''}`:'нет':'нет данных';
 const integrations=data.integrations||{},attention=integrations.attentionCount||0,attentionWord=attention%10===1&&attention%100!==11?'требует':'требуют',resolverUnconfirmed=(integrations.sources||[]).some(source=>source.id==='resolver'&&source.code==='resolver_no_recent_progress');
 let integrationAggregate=integrations.aggregate==='failed'?'есть сбой':integrations.aggregate==='attention'?`${attention.toLocaleString('ru')} ${attentionWord} внимания`:integrations.aggregate==='healthy'?'всё работает':'нет данных';
 if(resolverUnconfirmed&&integrations.aggregate==='attention')integrationAggregate=attention===1?'распознавание: нет подтверждённого выполнения':`${integrationAggregate} · распознавание без подтверждённого выполнения`;
 const stamp=value=>date(value,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
 const integrationLine=source=>{if(!source)return 'нет данных';const word=INTEGRATION_STATE[source.state]||'нет данных',detail=INTEGRATION_CODE[source.code]||'',ratings=source.id==='letterboxd_ratings',since=ratings&&source.code==='ratings_pending'&&source.pendingSince?`синхронизация ${stamp(source.pendingSince)}`:'',failure=['failed','degraded'].includes(source.state)&&source.code!=='ratings_pending'&&source.lastFailureAt?`ошибка ${stamp(source.lastFailureAt)}`:'',batch=source.lastBatchAt?`последний пакет ${stamp(source.lastBatchAt)}`:'',gate=source.state==='waiting'&&source.gateAt?`не раньше ${stamp(source.gateAt)}`:'',when=source.lastSuccessAt&&source.state!=='unknown'&&source.lastSuccessAt!==source.lastBatchAt?`${source.code==='queue_empty'?'проверено':'успех'} ${stamp(source.lastSuccessAt)}`:'',posters=source.id==='posters',week=posters&&source.lastWeek?`за неделю: проверено ${source.lastWeek.checked??'—'} · новых постеров ${source.lastWeek.hydrated??'—'} · без постера ${source.lastWeek.noPoster??'—'} · ждут ${source.lastWeek.pending??'—'}`:'',next=posters&&source.nextAttemptAt&&source.state!=='unknown'?`${source.state==='waiting'?'следующая попытка':'ожидалась'} ${stamp(source.nextAttemptAt)}`:'',seen=posters&&source.freshnessAt&&source.state!=='unknown'&&source.freshnessAt!==source.lastSuccessAt?`данные от ${stamp(source.freshnessAt)}`:'';return [word,detail&&detail!==word?detail:'',...producerDetail(source,stamp),...personDetail(source,stamp),gate,batch,since,failure,when,week,next,seen].filter(Boolean).join(' · ');};
 const byId=Object.fromEntries((integrations.sources||[]).map(source=>[source.id,source]));
 // AIR-389. The compact footer reads a known count or says "нет данных": an unreadable source is never shown as 0 or as healthy.
 const collection=data.collection||{},unseen=data.recommendations?.newUnseen||{},known=value=>Number.isInteger(value)?value:null,count=value=>known(value)===null?'нет данных':known(value).toLocaleString('ru');
 const collectionOk=collection.state==='ok',unseenOk=unseen.state==='ok',newTotal=unseenOk&&known(unseen.rating40to44)!==null&&known(unseen.rating45plus)!==null?unseen.rating40to44+unseen.rating45plus:null;
 const epgSource=byId.epg,epgUpdated=epgSource?.lastSuccessAt?stamp(epgSource.lastSuccessAt):'нет данных';
 const epgKnown=data.epgTmdb&&typeof data.epgTmdb==='object';
 return {profile:profile?`v${profile.version} · обновлена ${date(profile.updatedAt,{day:'numeric',month:'short'})}`:'не настроена',local,windowCoverage,runLabel:active?'Текущий run':'Последний run',runHeading:active?'Текущий запуск':'Последний запуск',runLine,nextLine:'Следующий запуск по расписанию: —',localDetail:local,windowDetail:windowCoverage,pendingHot:n(p.pendingHot),pendingCold:n(p.pendingCold),cacheOffWindow:n(c.cacheOffWindowTotal),pendingOffWindow:n(p.pendingOffWindow),deferred:deferredLine,currentBatch:p.currentBatch?.size?`${n(p.currentBatch.size)} фильмов`:'нет активного',nextBatch:p.nextBatchSize&&!(Number.isInteger(p.eligibleNow)&&p.eligibleNow===0)?`до ${n(p.nextBatchSize)} ${p.nextBatchSize%10===1&&p.nextBatchSize%100!==11?'фильма':'фильмов'}`:outcome?.state==='drained'?'очередь пуста':outcome?.state==='deferred'?'ждёт повторной попытки':outcome&&outcome.state!=='unknown'?'нет готовых фильмов':'нет данных',epgRecognized:n(epg.recognizedFilms),epgPending:n(epg.pendingRecognition),epgHistory:n(epg.historicalUnresolved),epgConfirmed:n(epg.confirmedMovies),epgCache:n(epg.cacheOffWindow),epgCoverage:epg.epgStart||epg.epgEnd?`${date(epg.epgStart,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})} — ${date(epg.epgEnd,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}`:'—',epgChannels:n(epg.channels),epgChecked:n(epg.checkedTransmissions),watchlistFilms:n(watchlist.films),watchlistUpdated:date(watchlist.updatedAt,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}),watchlistMetadata:n(watchlist.metadataMissing),watchlistTitles:n((watchlist.titleMissing||0)+(watchlist.titleProvisional||0)),runStarted:date(run?.startedAt,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}),runAdded:run&&finiteCount(run.added)===null?'нет данных':n(run?.added),runFailed:run&&finiteCount(run.failed)===null?'нет данных':n(run?.failed),runResult:`${runStatus}${runReason?` · ${runReason}`:''}`,nextRun:'—',profileVersion:profile?`v${profile.version}`:'—',profileUpdated:date(profile?.updatedAt,{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}),integrationAggregate,integrations:{letterboxd_watchlist:integrationLine(byId.letterboxd_watchlist),letterboxd_ratings:integrationLine(byId.letterboxd_ratings),epg:integrationLine(byId.epg),resolver:integrationLine(byId.resolver),canonical_producer:byId.canonical_producer?integrationLine(byId.canonical_producer):'',person_enrichment:byId.person_enrichment?integrationLine(byId.person_enrichment):'',predictions:integrationLine(byId.predictions),posters:byId.posters?integrationLine(byId.posters):'',metadata:byId.metadata?integrationLine(byId.metadata):''},
  collectionSummary:collectionOk?`${count(collection.total)} ${filmWord(collection.total)}`:'нет данных',collectionTotal:collectionOk?count(collection.total):'нет данных',collectionWatched:collectionOk?count(collection.watched):'нет данных',collectionRated:collectionOk?count(collection.rated):'нет данных',collectionWatchlist:collectionOk?count(collection.watchlist):'нет данных',
  newSummary:newTotal===null?'нет данных':newTotal===0?'нет':`${newTotal.toLocaleString('ru')} · 4.5+: ${count(unseen.rating45plus)}`,new45:unseenOk?count(unseen.rating45plus):'нет данных',new40:unseenOk?count(unseen.rating40to44):'нет данных',
  epgSummary:epgSource?.lastSuccessAt?(epgSource.state==='stale'?`${epgUpdated} · давно`:epgUpdated):'нет данных',epgUpdated,epgHorizon:epg.epgEnd?`до ${stamp(epg.epgEnd)}`:'нет данных',epgRecognizedText:epgKnown?count(epg.recognizedFilms):'нет данных',epgPendingText:epgKnown?count(epg.pendingRecognition):'нет данных'};
}
const FOOTER_VALUES=[['summary-collection','collectionSummary'],['summary-forecast','local'],['summary-new','newSummary'],['summary-epg','epgSummary'],['summary-automation','integrationAggregate'],
 ['detail-collection-total','collectionTotal'],['detail-collection-watched','collectionWatched'],['detail-collection-rated','collectionRated'],['detail-collection-watchlist','collectionWatchlist'],
 ['detail-forecast-local','local'],['detail-forecast-window','windowCoverage'],['detail-new-45','new45'],['detail-new-40','new40'],['detail-taste','profile'],
 ['detail-epg-updated','epgUpdated'],['detail-epg-horizon','epgHorizon'],['detail-epg-recognized','epgRecognizedText'],['detail-epg-pending','epgPendingText']];
// AIR-993: the footer is read in three parts, one after another, and each part fills only its own lines; the rest keep «загрузка…» until their part answers.
const FOOTER_READ_PARTS=['state','index','recognition'];
const FOOTER_PART_IDS={state:['summary-epg','summary-automation','detail-taste','detail-epg-updated','detail-epg-horizon'],recognition:['detail-epg-recognized','detail-epg-pending'],
 index:['summary-collection','summary-forecast','summary-new','detail-collection-total','detail-collection-watched','detail-collection-rated','detail-collection-watchlist','detail-forecast-local','detail-forecast-window','detail-new-45','detail-new-40']};
// The parts that have been on screen at least once: a later failure of such a part is a stale reading, not a missing one.
const footerShown=new Set();
// The pages of one browser share the last good answer of each part: one under 30 seconds old is shown without a read, an older one stands in (dated) when the read fails.
const FOOTER_STORE='iptv.footer',FOOTER_SHARE_MS=30000,FOOTER_KEEP_MS=86400000;
function storedFooter(){try{const kept=JSON.parse(window.localStorage?.getItem(FOOTER_STORE)||'null');return kept&&typeof kept==='object'?kept:{};}catch{return {};}}
function keptFooterPart(part,maxAge){const kept=storedFooter()[part],age=Date.now()-kept?.at;return kept?.data&&age>=0&&age<maxAge?kept:null;}
function storeFooterPart(part,data){try{window.localStorage?.setItem(FOOTER_STORE,JSON.stringify({...storedFooter(),[part]:{at:Date.now(),data}}));}catch{/* a full or blocked store only costs the next page a read */}}
function showFooterPart(part,data){renderFooterStatus(data);footerShown.add(part);}
const FOOTER_INTEGRATIONS=[['integration-watchlist','letterboxd_watchlist'],['integration-ratings','letterboxd_ratings'],['integration-epg','epg'],['integration-resolver','resolver'],['integration-producer','canonical_producer'],['integration-person','person_enrichment'],['integration-predictions','predictions'],['integration-posters','posters'],['integration-metadata','metadata']];
function renderFooterStatus(data){
 const text=footerStatusText(data);
 const own=data.part?FOOTER_PART_IDS[data.part]||[]:null;
 for(const [id,key] of FOOTER_VALUES){if(own&&!own.includes(id))continue;const node=$('#'+id);if(node)node.textContent=text[key];}
 if(data.part&&data.part!=='state')return;
 const metadata=$('[data-integration="metadata"]');if(metadata)metadata.hidden=!text.integrations.metadata;
 const posterRow=$('[data-integration="posters"]');if(posterRow)posterRow.hidden=!text.integrations.posters;
 // AIR-593: the row is absent only when this Worker has no Producer source at all; an unreadable source stays visible as «нет данных».
 const producerRow=$('[data-integration="canonical_producer"]');if(producerRow)producerRow.hidden=!text.integrations.canonical_producer;
 // AIR-981 U2: «Обогащение персон» is a separate row, absent only where this Worker has no Person source; an unreadable source stays visible as «нет данных»/«статус не прочитан».
 const personRow=$('[data-integration="person_enrichment"]');if(personRow)personRow.hidden=!text.integrations.person_enrichment;
 for(const [id,key] of FOOTER_INTEGRATIONS){const node=$('#'+id),source=(data.integrations?.sources||[]).find(item=>item.id===key);if(!node)continue;node.textContent=text.integrations[key];node.classList.remove('is-failed','is-attention');if(source?.state==='failed')node.classList.add('is-failed');else if(source&&['degraded','stale','unknown'].includes(source.state))node.classList.add('is-attention');}
 const automation=$('#summary-automation');if(automation){automation.classList.remove('is-failed','is-attention');if(data.integrations?.aggregate==='failed')automation.classList.add('is-failed');else if(data.integrations?.aggregate==='attention')automation.classList.add('is-attention');}
 const stale=$('#status-stale-note');if(stale){stale.hidden=true;stale.textContent='';}
}
// A failed refresh keeps the last confirmed counts on screen as a stale snapshot, says how old it is, and shows health (EPG, automation) as unavailable:
// an old "всё работает" is never presented as the current state.
function markFooterStale(){const stale=$('#status-stale-note');if(stale){stale.hidden=false;stale.textContent=footerReadAt?`Не удалось обновить. Показаны данные от ${madridStamp(footerReadAt)}.`:'Не удалось обновить.';}}
function markFooterUnreadable(){const unavailable='статус недоступен';markFooterStale();for(const id of ['summary-epg','summary-automation']){const node=$('#'+id);if(node){node.classList.remove('is-failed');node.classList.add('is-attention');node.textContent=unavailable;}}for(const id of ['integration-watchlist','integration-ratings','integration-epg','integration-resolver','integration-producer','integration-person','integration-predictions','integration-posters','integration-metadata']){const node=$('#'+id);if(!node)continue;node.classList.remove('is-failed','is-attention');node.classList.add('is-attention');node.textContent=unavailable;}}
function markFooterUnavailable(parts=FOOTER_READ_PARTS){const unavailable='статус недоступен';for(const id of parts.flatMap(part=>FOOTER_PART_IDS[part]).filter(id=>id.startsWith('summary-'))){const node=$('#'+id);if(node){node.textContent=unavailable;node.classList.remove('is-failed');node.classList.add('is-attention');}}}
// AIR-519. The kind of the last failed read stays on the stale note as `data-failure` (http_<status>, timeout, network, bad_json, render) and is removed
// by the next good read; nothing new is shown. A read that has not answered in FOOTER_READ_TIMEOUT_MS is aborted, so one hung request cannot stop the polling.
const FOOTER_READ_TIMEOUT_MS=45000;
function footerFailure(kind){const note=$('#status-stale-note');if(!note||!note.dataset)return;if(kind)note.dataset.failure=kind;else delete note.dataset.failure;}
async function loadPredictionQueue(options={}){
 if(footerLoading)return 'busy';footerLoading=true;
 const controller=typeof AbortController==='function'?new AbortController():null,timer=controller&&typeof setTimeout==='function'?setTimeout(()=>controller.abort(),FOOTER_READ_TIMEOUT_MS):null;
 const failed=[];let kind=null,oldest=Date.now();
 try{
  for(const part of FOOTER_READ_PARTS){
   let failure='network';
   const shared=keptFooterPart(part,FOOTER_SHARE_MS);
   if(shared){try{showFooterPart(part,shared.data);oldest=Math.min(oldest,shared.at);continue;}catch{/* an unreadable stored answer is read again */}}
   try{const response=await fetch('/api/enrichment/footer/status?part='+part,controller?{signal:controller.signal}:undefined);if(!response.ok){failure='http_'+(Number.isInteger(response.status)?response.status:'error');throw new Error(failure);}failure='bad_json';const data=await response.json();failure='render';renderFooterStatus(data);footerShown.add(part);storeFooterPart(part,data);}
   catch{failed.push(part);kind=controller?.signal?.aborted?'timeout':failure;
    // A stored answer replaces an empty line, under the date it was read.
    const kept=keptFooterPart(part,FOOTER_KEEP_MS);
    if(kept&&!footerShown.has(part)){try{showFooterPart(part,kept.data);footerReadAt=footerReadAt?Math.min(footerReadAt,kept.at):kept.at;}catch{}}
    // Health already on screen stops being current at once, not after the slower parts.
    if(part==='state'&&footerShown.has(part))markFooterUnreadable();}
  }
  if(!failed.length){footerReady=true;footerReadAt=oldest;footerFailure(null);return true;}
  footerFailure(kind);
  if(failed.includes('state')&&footerShown.has('state'))markFooterUnreadable();else if(footerShown.size)markFooterStale();
  const missing=failed.filter(part=>!footerShown.has(part));
  if(!options.quiet&&missing.length)markFooterUnavailable(missing);
  return false;
 }finally{if(timer!==null&&typeof clearTimeout==='function')clearTimeout(timer);footerLoading=false;}
}
const FOOTER_MARKUP = `<footer class="status-footer" aria-label="Состояние данных и прогнозов">
      <div class="footer-status">
        <div class="status-summary" role="status" aria-live="polite">
          <div class="status-row"><span>Коллекция</span><strong id="summary-collection">загрузка…</strong></div>
          <div class="status-row status-row-coverage"><span>Прогнозы</span><strong id="summary-forecast">загрузка…</strong></div>
          <div class="status-row"><span>Новые 4.0+</span><strong id="summary-new">загрузка…</strong></div>
          <div class="status-row"><span>EPG</span><strong id="summary-epg">загрузка…</strong></div>
          <div class="status-row"><span>Автоматизация</span><strong id="summary-automation">загрузка…</strong></div>
        </div>
        <p class="status-stale-note" id="status-stale-note" hidden></p>
        <div class="footer-bar">
        <details class="footer-details" id="status-details">
          <summary><span id="status-details-label">Показать детали</span></summary>
          <div class="footer-details-body">
            <section aria-labelledby="status-collection-title"><h3 id="status-collection-title">Моя коллекция</h3><p class="status-section-help">Счётчики пересекаются, а не складываются: один фильм может быть и в watchlist, и просмотренным, и оценённым.</p><dl>
              <div><dt title="Уникальные фильмы: watchlist, программа, каталог и фильмы с сохранёнными фактами. Один фильм считается один раз.">Всего фильмов</dt><dd id="detail-collection-total">—</dd></div>
              <div><dt title="Фильмы с подтверждённым фактом просмотра. Отсутствие в watchlist или Diary просмотром не считается.">Просмотрено</dt><dd id="detail-collection-watched">—</dd></div>
              <div><dt title="Фильмы с сохранённой оценкой.">Оценено</dt><dd id="detail-collection-rated">—</dd></div>
              <div><dt>В watchlist</dt><dd id="detail-collection-watchlist">—</dd></div>
            </dl></section>
            <section aria-labelledby="status-forecast-title"><h3 id="status-forecast-title">Рекомендации</h3><p class="status-section-help">Новые: фильмы каталога вне watchlist, которые ты не смотрел и не оценивал, с актуальным прогнозом, шансом 4+ не ниже 70% и неснижённой уверенностью.</p><dl>
              <div><dt title="Фильмы всей локальной базы с прогнозом, актуальным для текущей модели вкуса.">Прогнозы · вся база</dt><dd id="detail-forecast-local">—</dd></div>
              <div><dt title="Фильмы, которые идут в окне просмотра, с актуальным прогнозом.">Прогнозы · окно просмотра</dt><dd id="detail-forecast-window">—</dd></div>
              <div><dt>Новые · 4.5 и выше</dt><dd id="detail-new-45">—</dd></div>
              <div><dt>Новые · от 4.0 до 4.4</dt><dd id="detail-new-40">—</dd></div>
              <div><dt>Модель вкуса</dt><dd id="detail-taste">—</dd></div>
            </dl></section>
            <section aria-labelledby="status-programme-title"><h3 id="status-programme-title">Кинопрограмма</h3><p class="status-section-help">Распознанные фильмы и кандидаты считаются по-разному: кандидат — передача из EPG, которая ещё не опознана как фильм.</p><dl>
              <div><dt title="Последняя подтверждённая загрузка EPG, а не время открытия страницы.">Обновление EPG</dt><dd id="detail-epg-updated">—</dd></div>
              <div><dt title="Конец горизонта передач, известных на сейчас.">Известные передачи</dt><dd id="detail-epg-horizon">—</dd></div>
              <div><dt title="Уникальные фильмы TMDB, распознанные среди кандидатов текущего EPG.">Распознано фильмов</dt><dd id="detail-epg-recognized">—</dd></div>
              <div><dt title="Кандидаты текущего эфира, которым ещё нужно сопоставление. Это не фильмы.">Ждут распознавания</dt><dd id="detail-epg-pending">—</dd></div>
            </dl></section>
            <section aria-labelledby="status-integrations-title"><h3 id="status-integrations-title">Автоматизация</h3><p class="status-section-help" id="status-integrations-help">«Нет данных» не значит сбой, а ожидание повторной попытки не авария. Подробности: события и диагностика.</p><dl id="status-integration-list">
              <div data-integration="letterboxd_watchlist"><dt>Watchlist</dt><dd id="integration-watchlist">—</dd></div>
              <div data-integration="letterboxd_ratings"><dt>Оценки</dt><dd id="integration-ratings">—</dd></div>
              <div data-integration="epg"><dt>Загрузка EPG</dt><dd id="integration-epg">—</dd></div>
              <div data-integration="resolver"><dt>Распознавание</dt><dd id="integration-resolver">—</dd></div>
              <div data-integration="canonical_producer"><dt title="Перенос опубликованной программы в каталог фильмов и людей. Считаются единицы обработки, а не фильмы.">Обогащение каталога</dt><dd id="integration-producer">—</dd></div>
              <div data-integration="person_enrichment" hidden><dt title="Имена и портреты людей каталога. Считаются персоны, а не фильмы. Очередь не обязана быть пустой.">Обогащение персон</dt><dd id="integration-person">—</dd></div>
              <div data-integration="predictions"><dt>Прогнозы</dt><dd id="integration-predictions">—</dd></div>
              <div data-integration="posters" hidden><dt>Постеры</dt><dd id="integration-posters">—</dd></div>
              <div data-integration="metadata" hidden><dt>Метаданные</dt><dd id="integration-metadata">—</dd></div>
            </dl><a class="status-events-link" id="status-health-link" href="/admin/health" data-return-carry>Диагностика</a></section>
          </div>
        </details>
        <a class="footer-admin-link" href="/admin" data-return-carry>Админка</a>
        </div>
      </div>
    </footer>`;
function mountStatusFooter(){
  const shell=document.querySelector('main.admin-shell');
  if(!shell||document.querySelector('.status-footer'))return;
  shell.insertAdjacentHTML('beforeend', FOOTER_MARKUP);
  if(typeof ReturnHome!=='undefined')ReturnHome.init();
  const statusDetails=$('#status-details');
  if(!statusDetails||statusDetails.dataset.footerBound)return;
  statusDetails.dataset.footerBound='1';
  statusDetails.addEventListener('toggle',()=>{$('#status-details-label').textContent=statusDetails.open?'Скрыть детали':'Показать детали';});
}
function refreshStatusFooter(){
  if(document.visibilityState==='hidden')return;
  loadPredictionQueue({quiet:true});
}
mountStatusFooter();
if(document.body?.classList.contains('admin-page')&&document.querySelector('.status-footer')){
  loadPredictionQueue();
  setInterval(refreshStatusFooter,60000);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')loadPredictionQueue({quiet:true});});
}
})();
