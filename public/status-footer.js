// Admin pages mount the same status footer as the programme. The block from the run-status
// table through loadPredictionQueue is copied from public/app.js and kept identical; the
// programme script stays the one that also paints events. This file never calls the writing reads.
(() => {
const $ = selector => document.querySelector(selector);
function madridStamp(ms,options={day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}){return new Intl.DateTimeFormat('ru',{timeZone:'Europe/Madrid',...options}).format(new Date(ms));}
function madridDay(ms){return new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ms));}
let footerReady=false,footerLoading=false,footerReadAt=0;
const FOOTER_STATE_TEXT={healthy:'работает',degraded:'требует внимания',failed:'сбой',stale:'давний успех',unknown:'нет данных',off:'выключено',running:'выполняется',waiting:'ожидает'};
// The problem of a source in the owner's words. A code without a phrase reads as its state; no raw code, phase or identifier reaches the page.
const FOOTER_PROBLEM={prediction_spend_limit:'достигнут месячный лимит расходов',stale:'последний успех давно',ratings_blocked:'список оценок временно недоступен',ratings_challenge:'Letterboxd ответил проверкой',ratings_cooldown:'запрос пропущен: общий cooldown',ratings_incomplete:'список оценок прочитан не полностью',ratings_rate_limit:'слишком много запросов',ratings_failed:'оценки прочитать не удалось',ratings_unreadable:'хранилище оценок не ответило',ratings_held:'хранилище оценок удержано',ratings_pending:'чтение оценок не завершилось',watchlist_rate_limited:'watchlist ограничен, причина не подтверждена',watchlist_cooldown:'запрос watchlist пропущен: общий cooldown',watchlist_http_429:'watchlist ответил 429',watchlist_challenge:'watchlist ответил проверкой',watchlist_unavailable:'watchlist недоступен',watchlist_held:'запись watchlist удержана',watchlist_incomplete:'watchlist прочитан не полностью',watchlist_failed:'watchlist прочитать не удалось',watchlist_stuck:'синхронизация не завершилась',epg_http:'загрузка программы не удалась',epg_window:'программа не покрывает текущее окно',epg_parse:'разбор программы не удался',epg_failed:'обновление программы не завершилось',epg_unproven:'публикация программы не подтверждена',resolver_backoff:'слишком много запросов, подождёт',resolver_unconfigured:'распознавание не настроено',resolver_failed:'распознавание остановилось',resolver_no_recent_progress:'нет подтверждённого выполнения',resolver_unconfirmed:'состояние очереди не подтверждено',prediction_interrupted:'запуск прерван',prediction_blocked:'прогнозы приостановлены',prediction_no_recent_progress:'нет прогресса больше часа',producer_repair_exhausted:'восстановление идентификации исчерпано',producer_repair_stalled:'восстановление идентификации без прогресса',producer_coverage_unknown:'покрытие каталога не прочитано',producer_stalled:'нет прогресса больше 2 ч',producer_failed:'остановлено, будет повтор',producer_blocked:'остановлено, нужно твоё решение',producer_held:'приостановлено при поставке',producer_unconfirmed:'движение не подтверждено',enrichment_attention:'дозаполнение фильмов требует внимания',enrichment_off:'фильмы: приостановлено',person_paused:'персоны: приостановлено',person_disabled:'персоны: выключено',person_not_activated:'персоны: не включены',person_stale:'нет прогресса по людям больше 2 ч',person_stuck:'нет прогресса по людям больше 6 ч',person_failing:'по людям остались только повторы после ошибок',person_progress_unread:'прогресс по людям не подтверждён',person_unreadable:'статус людей не прочитан',background_paused:'на паузе',background_pause_unreadable:'пауза не прочитана'};
// The seven automations of the footer: the sources each one reads, its icon and colour (the Events feed's) and what it does.
const FOOTER_AUTOMATIONS=[
 {key:'predictions',name:'Прогнозы',ids:['predictions'],color:'#f0a9c8',icon:'<path d="M12 3l2 6.5 6.5 2.5-6.5 2.5L12 21l-2-6.5L3.5 12 10 9.5z"/>',text:'прогнозные оценки фильмов'},
 {key:'watchlist',name:'Watchlist',ids:['letterboxd_watchlist'],color:'#abc7e0',icon:'<path d="M6 4h12v16l-6-4-6 4z"/>',text:'список из Letterboxd'},
 {key:'ratings',name:'Оценки',ids:['letterboxd_ratings'],color:'#f2d06b',icon:'<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 17l-5.2 2.7 1-5.9-4.3-4.1 5.9-.8z"/>',text:'оценки и просмотры из Letterboxd'},
 {key:'epg',name:'Программа',ids:['epg'],color:'#c3b4ee',icon:'<path d="M4 7h16v12H4zM8 3l4 4 4-4"/>',text:'телепрограмма'},
 {key:'resolver',name:'Находки',ids:['resolver'],color:'#8fd8c4',icon:'<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/>',text:'распознаёт передачи, не привязанные к фильмам'},
 {key:'producer',name:'Каталог',ids:['canonical_producer'],color:'#b9c7a8',icon:'<path d="M12 4l9 5-9 5-9-5zM3 14l9 5 9-5"/>',text:'переносит программу в карточки фильмов и людей'},
 {key:'metadata',name:'Метаданные',ids:['catalog_enrichment','person_enrichment'],color:'#a9cfd6',icon:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',text:'дозаполняет фильмы, локализация и портреты'}];
const FOOTER_BADGE={ok:['✓','Работает'],warn:['!','Внимание'],fail:['✕','Сбой'],off:['–','Выключено']};
const FOOTER_RANK={ok:0,off:1,warn:2,fail:3};
// The drain measures the Person backlog about hourly; an older measurement is not shown.
const FOOTER_MEASURE_MAX_AGE_MS=3*3600000;
function footerInt(value){return Number.isInteger(value)&&value>=0?value:null;}
function footerCount(value){return footerInt(value)===null?'нет данных':value.toLocaleString('ru');}
function footerPercent(current,total){return footerInt(current)===null||footerInt(total)===null||!total?'нет данных':`${(Math.floor(current/total*1000)/10).toLocaleString('ru',{maximumFractionDigits:1})}%`;}
// A moment in Madrid: the time today, «вчера»/«завтра» with the time, otherwise the date. Anything unreadable is null, so its row is not drawn.
// Spaces inside a date or time are non-breaking.
function footerNowrap(text){return text.replace(/ /g,'\u00a0');}
function footerWhen(value,now){const ms=Date.parse(value);if(!Number.isFinite(ms))return null;const time=madridStamp(ms,{hour:'2-digit',minute:'2-digit'}),day=madridDay(ms);if(day===madridDay(now))return time;if(day===madridDay(now-86400000))return footerNowrap(`вчера ${time}`);if(day===madridDay(now+86400000))return footerNowrap(`завтра ${time}`);return footerNowrap(madridStamp(ms,{day:'numeric',month:'short'}).replace(/\./g,''));}
// Paused and off are their own states: neither is «Работает». `warn` and `fail` mean the automation has stopped and will not progress by itself.
function footerSourceLevel(source){
 if(source.state==='failed')return 'fail';
 if(['degraded','stale','unknown'].includes(source.state))return 'warn';
 if(source.paused)return 'off';
 return source.state==='off'||source.code==='person_paused'?'off':'ok';
}
function footerPauseText(source){return source.id==='person_enrichment'?'персоны: на паузе':source.id==='catalog_enrichment'?'фильмы: на паузе':'на паузе';}
function footerProblem(source){if(source.code==='background_paused')return footerPauseText(source);return FOOTER_PROBLEM[source.code]||FOOTER_STATE_TEXT[source.state]||'нет данных';}
// A held source behind a worse one of the same card is still named.
function footerCardProblem(own,worst){const held=own.find(source=>source.paused);return footerProblem(worst)+(held&&worst.code!=='background_paused'?` · ${footerPauseText(held)}`:'');}
// A Russian count with its word: 1 название, 2 названия, 5 названий.
function footerPlural(n,[one,few,many]){const ten=n%10,hundred=n%100;return `${n.toLocaleString('ru')} ${ten===1&&hundred!==11?one:ten>=2&&ten<=4&&(hundred<12||hundred>14)?few:many}`;}
// Open Person work rows (tasks, not people), as {queue,note}. The footer's own bounded read is exact below its cap; above it the drain's last hourly measurement is shown with its time, and without a fresh one «больше N».
function footerPersonTasks(facts,sources,level,now){
 const answer=(queue,note='',queueLabel='задач по людям в очереди')=>({queue,note,queueLabel});
 // ADR 0309: once the stored counts are ready the queue is named in people.
 const queued=footerInt(facts.recognition?.people?.queued);
 // A count kept from an earlier read is dated, and a kept zero does not call the queue empty.
 const keptAt=facts.recognition?.keptAt?.people;
 if(queued!==null)return queued?answer(queued.toLocaleString('ru'),keptAt?`замер ${footerWhen(new Date(keptAt).toISOString(),now)}`:'','людей в очереди'):answer(level==='ok'&&!keptAt?'по людям пуста':'','','очередь');
 const s=sources.person_enrichment,names=footerInt(s?.names?.backlog),portraits=footerInt(s?.portraits?.backlog);
 if(names===null||portraits===null)return answer('');
 if(!s.lowerBound)return names+portraits?answer((names+portraits).toLocaleString('ru')):answer(level==='ok'?'по людям пуста':'','','очередь');
 const measured=facts.recognition?.personBacklog,count=footerInt(measured?.count),age=now-Date.parse(measured?.at);
 if(count!==null&&count>=names+portraits&&age<FOOTER_MEASURE_MAX_AGE_MS)return answer(count.toLocaleString('ru'),`замер ${footerWhen(measured.at,now)}`);
 return answer(`больше ${(names+portraits-1).toLocaleString('ru')}`);
}
// What one automation still has to do, only from numbers that were read: `queue` follows «очередь:», `extra` is its other counts. «пуста» only for one that works.
function footerRemainder(key,facts,sources,level,now,last){
 const count=footerInt,n=value=>value.toLocaleString('ru'),empty=level==='ok'?'пуста':'',left=(queue,extra='')=>({queue,extra,note:''});
 const waiting=value=>value===null?'':value?n(value):empty;
 if(key==='predictions'){const c=facts.index?.coverage||{},total=count(c.confirmedFilmsTotal),current=count(c.currentPredictionsTotal);return left(total===null||current===null||current>total?'':waiting(total-current));}
 // A kept Finds count is dated like a kept people count, and a kept zero does not call the queue empty.
 if(key==='resolver'){const ready=count(facts.recognition?.epgTmdb?.finds?.ready),kept=facts.recognition?.keptAt?.finds;
  return {...left(ready===null?'':ready?footerPlural(ready,['название','названия','названий']):kept?'':empty),note:ready&&kept?`замер ${footerWhen(new Date(kept).toISOString(),now)}`:''};}
 if(key==='producer'){const s=sources.canonical_producer,total=count(s?.unitCount),done=count(s?.processed),open=count(s?.coverage);
  if(open>0)return left('',`не закрыто: ${n(open)}`);
  return left(total===null||done===null||done>total?'':waiting(total-done));}
 if(key==='metadata')return footerPersonTasks(facts,sources,level,now);
 return left('');
}
// Everything the footer shows, from the parts read so far. Pure: the DOM is painted from this answer alone.
function footerView(facts,now=Date.now()){
 const state=facts.state||null,index=facts.index||null,collection=index?.collection,coverage=index?.coverage||{},profile=state?.profile||index?.profile,known=collection?.state==='ok';
 const missing=footerInt(coverage.confirmedFilmsTotal)===null||footerInt(coverage.currentPredictionsTotal)===null?null:coverage.confirmedFilmsTotal-coverage.currentPredictionsTotal;
 // A share that is unknown has no bar and no «N из M» line: an empty bar would read as 0%.
 const counted=(current,total)=>footerInt(current)!==null&&footerInt(total)!==null&&total>0;
 const share=(current,total)=>counted(current,total)?`${current.toLocaleString('ru')} из ${total.toLocaleString('ru')}`:'';
 const fill=(current,total)=>counted(current,total)?Math.min(100,current/total*100):null;
 const view={
  total:footerCount(known?collection.total:null),watched:footerCount(known?collection.watched:null),rated:footerCount(known?collection.rated:null),watchlist:footerCount(known?collection.watchlist:null),
  missing:footerCount(missing),local:footerPercent(coverage.currentPredictionsTotal,coverage.confirmedFilmsTotal),localNote:share(coverage.currentPredictionsTotal,coverage.confirmedFilmsTotal),localMeter:fill(coverage.currentPredictionsTotal,coverage.confirmedFilmsTotal),
  window:footerPercent(coverage.windowCurrentPredictions,coverage.windowFilmsTotal),windowNote:share(coverage.windowCurrentPredictions,coverage.windowFilmsTotal),windowMeter:fill(coverage.windowCurrentPredictions,coverage.windowFilmsTotal),
  taste:profile?`Модель вкуса v${profile.version}${footerWhen(profile.updatedAt,now)?` · обновлена ${footerNowrap(madridStamp(Date.parse(profile.updatedAt),{day:'numeric',month:'short'}).replace(/\./g,''))}`:''}`:'Модель вкуса: нет данных',
  cards:[],line:null,finds:[],people:[]};
 const sources=Object.fromEntries((state?.integrations?.sources||[]).map(source=>[source.id,source])),schedule=state?.schedule||{};
 for(const item of FOOTER_AUTOMATIONS){
  const own=item.ids.map(id=>sources[id]).filter(Boolean);if(!own.length)continue;
  const worst=own.reduce((a,b)=>FOOTER_RANK[footerSourceLevel(b)]>FOOTER_RANK[footerSourceLevel(a)]?b:a),level=footerSourceLevel(worst);
  const last=own.map(s=>Date.parse(s.lastSuccessAt)).filter(Number.isFinite);
  view.cards.push({...item,level,problem:level==='ok'?'':footerCardProblem(own,worst),paused:level==='off'&&worst.code==='background_paused',last:last.length?footerWhen(new Date(Math.max(...last)).toISOString(),now):null,nextAt:schedule[item.key]||null,next:footerWhen(schedule[item.key],now),...footerRemainder(item.key,facts,sources,level,now,last.length?Math.max(...last):NaN)});
 }
 if(view.cards.length){
  const broken=view.cards.filter(card=>card.level!=='ok'),level=broken.reduce((worst,card)=>FOOTER_RANK[card.level]>FOOTER_RANK[worst]?card.level:worst,'ok');
  // AIR-1157: «stop all» is said by the line itself; what has failed is still named beside it.
  if(state?.integrations?.stoppedAll){const named=(title,at)=>{const names=broken.filter(card=>card.level===at).map(card=>card.name);return names.length?`${title}: ${names.join(', ')}`:'';};
   view.line={level,text:'Всё фоновое остановлено',extra:[named('сбой','fail'),named('требуют внимания','warn')].filter(Boolean).join(' · ')};
  }else if(!broken.length){
   const upcoming=view.cards.filter(card=>Date.parse(card.nextAt)>now).sort((a,b)=>Date.parse(a.nextAt)-Date.parse(b.nextAt)),first=upcoming.filter(card=>card.nextAt===upcoming[0].nextAt);
   view.line={level,text:'Всё работает',extra:first.length?`следующее: ${first.map(card=>card.name).join(' и ')} · ${first[0].next}`:''};
  }else view.line={level,text:broken.length===1?`${broken[0].name}: ${broken[0].problem}`:[['Требуют внимания',broken.filter(card=>FOOTER_RANK[card.level]>=FOOTER_RANK.warn)],['На паузе',broken.filter(card=>card.paused)],['Не всё идёт',broken.filter(card=>FOOTER_RANK[card.level]<FOOTER_RANK.warn&&!card.paused)]].filter(([,cards])=>cards.length).map(([title,cards])=>`${title}: ${cards.map(card=>card.name).join(', ')}`).join(' · '),extra:view.cards.length>broken.length?`остальное работает · ${view.cards.length-broken.length} из ${view.cards.length}`:''};
 }
 const add=(list,label,value,tone='')=>{if(footerInt(value)!==null)list.push({label,value:value.toLocaleString('ru'),tone:tone==='warn'&&!value?'':tone});};
 // ADR 0309: the stored Person counts; absent until they are ready, so the block says so instead of showing zeros.
 const people=facts.recognition?.people||{},peopleRead=footerWhen(facts.recognition?.keptAt?.people&&new Date(facts.recognition.keptAt.people).toISOString(),now);view.peopleAt=peopleRead?footerNowrap(`на ${peopleRead}`):'';
 add(view.people,'всего людей',people.total);add(view.people,'с русским именем',people.ruName);add(view.people,'с портретом',people.portrait);add(view.people,'имя в очереди',people.nameQueue);add(view.people,'портрет в очереди',people.portraitQueue);
 add(view.people,'отложены после ошибки',people.deferred);add(view.people,'нет в источниках',people.noSource,'muted');if(people.attention>0)add(view.people,'требуют твоего решения',people.attention,'muted');
 const finds=facts.recognition?.epgTmdb?.finds||{};
 add(view.finds,'Названий в работе',finds.active);add(view.finds,'распознано кандидатов',finds.recognized);add(view.finds,'ждут попытки',footerInt(finds.ready)!==null&&footerInt(finds.retry)!==null?finds.ready+finds.retry:null);
 add(view.finds,'неоднозначные',finds.ambiguous,'muted');add(view.finds,'не найдены после 5 попыток',finds.notFound,'muted');
 const read=footerWhen(facts.recognition?.keptAt?.finds?new Date(facts.recognition.keptAt.finds).toISOString():facts.recognition?.generatedAt,now);view.findsAt=read?footerNowrap(`на ${read}`):'';
 // ADR 0315: stored counts carry their time; without `summary` the numbers were computed on read and nothing is said.
 const summary=index?.summary,summed=footerWhen(summary?.computedAt,now);view.asOfStale=!!summed&&summary.stale===true;
 view.asOf=summed?[footerNowrap(`Цифры на ${summed}`),view.asOfStale?'устарели':'',summary.previousProfile===true?'прогнозы по прошлой версии модели вкуса':''].filter(Boolean).join(' · '):'';
 return view;
}
function footerEscape(value){return String(value).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function footerBadge(level){const [glyph,label]=FOOTER_BADGE[level];return `<span class="footer-badge is-${level}" role="img" aria-label="${label}">${glyph}</span>`;}
function footerCard(card){
 const e=footerEscape,times=(card.last?`<span>последнее <b>${e(card.last)}</b></span>`:'')+(card.next?`<span class="footer-next">следующее <b>${e(card.next)}</b></span>`:'');
 const body=[`<span>${e(card.text)}</span>`,card.problem?`<span class="footer-problem">${e(card.problem)}</span>`:'',card.extra?`<span>${e(card.extra)}</span>`:'',card.queue?`<span>${e(card.queueLabel||'очередь')}: <b class="footer-nowrap">${e(card.queue)}</b></span>`:'',card.queue&&card.note?`<span class="footer-note">${e(card.note)}</span>`:''].join('');
 return `<li class="footer-card is-${card.level}" data-automation="${card.key}" style="--c:${card.color}"><div class="footer-card-head"><span class="footer-tile"><svg aria-hidden="true" viewBox="0 0 24 24">${card.icon}</svg></span><span class="footer-card-name">${e(card.name)}</span>${footerBadge(card.level)}</div>${body}${times?`<span class="footer-times">${times}</span>`:''}</li>`;
}
function footerQueueBlock(title,help,rows){return rows.length?`<section class="footer-box"><h3>${title}</h3><p>${help}</p><dl>${rows.map(row=>`<div${row.tone?` class="is-${row.tone}"`:''}><dt>${footerEscape(row.label)}</dt><dd>${footerEscape(row.value)}</dd></div>`).join('')}</dl></section>`:'';}
// The «Люди» and «Находки» blocks never disappear: without numbers they say whether these are still being read or could not be read, never a zero.
let footerFindsFailed=false;
function paintFooterQueues(view){
 const queues=$('#footer-queues'),heading=$('#footer-queues-title');if(heading)heading.hidden=false;
 const block=(title,help,rows)=>footerQueueBlock(title,help,rows)||`<section class="footer-box"><h3>${title}</h3><p>${footerFacts.recognition||footerFindsFailed?'не прочитано':'читаю…'}</p></section>`;
 if(queues)queues.innerHTML=block('Люди',['имена и портреты',view.peopleAt].filter(Boolean).join(' · '),view.people)+block('Фильмы из «Находок»',['названия из программы → фильмы',view.findsAt].filter(Boolean).join(' · '),view.finds);
}
const FOOTER_VALUES=['total','watched','rated','watchlist','missing','local','localNote','window','windowNote','taste'];
// AIR-993: the footer is read in parts, one after another. `state` and `index` are read on every refresh; `recognition` (the Discovery ledger) only while the details are open.
const FOOTER_READ_PARTS=['state','index'];
const FOOTER_PART_VALUES={state:['taste'],index:FOOTER_VALUES,recognition:[]};
const footerFacts={};
// The parts that have been on screen at least once: a later failure of such a part is a stale reading, not a missing one.
const footerShown=new Set();
// The pages of one browser share the last good answer of each part: one under 30 seconds old is shown without a read, an older one stands in (dated) when the read fails.
const FOOTER_STORE='iptv.footer.2',FOOTER_SHARE_MS=30000,FOOTER_KEEP_MS=86400000;
function storedFooter(){try{const kept=JSON.parse(window.localStorage?.getItem(FOOTER_STORE)||'null');return kept&&typeof kept==='object'?kept:{};}catch{return {};}}
function keptFooterPart(part,maxAge){const kept=storedFooter()[part],age=Date.now()-kept?.at;return kept?.data&&age>=0&&age<maxAge?{...kept,data:dropExpiredFooter(kept.data)}:null;}
// A block kept from an earlier read ages from that read, not from the copy that carries it.
function dropExpiredFooter(data,now=Date.now()){const expired=Object.entries(data.keptAt||{}).filter(([,at])=>!(now-at<FOOTER_KEEP_MS));if(!expired.length)return data;const fresh={...data,keptAt:{...data.keptAt}};for(const [key] of expired){if(key==='finds')fresh.epgTmdb={...fresh.epgTmdb,finds:null};else fresh[key]=null;delete fresh.keptAt[key];}return fresh;}
function footerDataAt(data,at){return Math.min(at,...Object.values(data?.keptAt||{}));}
function storeFooterPart(part,data){try{window.localStorage?.setItem(FOOTER_STORE,JSON.stringify({...storedFooter(),[part]:{at:Date.now(),data}}));}catch{/* a full or blocked store only costs the next page a read */}}
// AIR-993: a block the server could not read this time keeps the last read one (under a day old) with the time it was read; it never overwrites a number with «нет данных».
function footerKeepKnown(data,now=Date.now()){
 if(data?.part==='state')return footerKeepState(data,now);
 const known={index:{collection:block=>block?.state==='ok'&&['total','watched','rated','watchlist'].every(field=>footerInt(block[field])!==null),coverage:block=>footerInt(block?.confirmedFilmsTotal)!==null&&footerInt(block?.currentPredictionsTotal)!==null},recognition:{people:block=>footerInt(block?.total)!==null}}[data?.part];
 if(!known)return data;
 const kept=keptFooterPart(data.part,FOOTER_KEEP_MS),previous=kept?.data,merged={...data},times=[];
 for(const [key,read] of Object.entries(known)){
  const at=previous?.keptAt?.[key]??kept?.at;
  if(read(data[key])||!read(previous?.[key])||!(now-at<FOOTER_KEEP_MS))continue;
  merged[key]=previous[key];merged.keptAt={...merged.keptAt,[key]:at};times.push(at);
 }
 // The «Находки» counts sit one level down (`epgTmdb.finds`) and are kept the same way.
 if(data.part==='recognition'&&footerInt(data.epgTmdb?.finds?.active)===null){
  const last=previous?.epgTmdb?.finds,at=previous?.keptAt?.finds??kept?.at;
  if(footerInt(last?.active)!==null&&now-at<FOOTER_KEEP_MS){merged.epgTmdb={...merged.epgTmdb,finds:last};merged.keptAt={...merged.keptAt,finds:at};times.push(at);}
 }
 // An unread stored row has no time of its own: kept numbers keep theirs.
 if(times.length&&merged.summary&&!merged.summary.computedAt&&previous.summary)merged.summary=previous.summary;
 return times.length?merged:data;
}
// The `state` part keeps only facts, for under an hour: the taste model when its read failed, and the last success time of a source that now reads as unknown.
// Its state, code and problem are always the current answer's, so health is never taken from an earlier read.
function footerKeepState(data,now){
 const kept=keptFooterPart('state',FOOTER_KEEP_MS),previous=kept?.data,fresh=at=>now-at<3600000;
 if(!previous)return data;
 let merged=data;
 const profileAt=previous.keptAt?.profile??kept.at;
 if(!data.profile&&data.degraded?.includes('profile')&&previous.profile&&fresh(profileAt))merged={...merged,profile:previous.profile,keptAt:{...merged.keptAt,profile:profileAt}};
 let changed=false;
 const sources=data.integrations?.sources?.map(source=>{
  const last=previous.integrations?.sources?.find(item=>item.id===source.id),at=last?.keptAt??kept.at;
  if(source.state!=='unknown'||source.lastSuccessAt||!last?.lastSuccessAt||!fresh(at))return source;
  changed=true;return {...source,lastSuccessAt:last.lastSuccessAt,keptAt:at};
 });
 return changed?{...merged,integrations:{...merged.integrations,sources}}:merged;
}
function noteFooterKept(data){const times=Object.values(data?.keptAt||{}),stale=$('#status-stale-note');if(times.length&&stale){stale.hidden=false;stale.textContent=`Часть цифр не прочитана. Показаны данные от ${madridStamp(Math.min(...times))}.`;}}
function showFooterPart(part,data){renderFooterStatus(data);footerShown.add(part);}
function paintFooterLine(level,text,extra=''){
 const line=$('#footer-line'),badge=$('#footer-badge'),more=$('#footer-line-extra');
 if(line)line.textContent=text;if(more)more.textContent=extra;
 if(badge)badge.innerHTML=level?footerBadge(level):'';
}
function renderFooterStatus(data){
 const parts=data.part?[data.part]:['state','index','recognition'];
 for(const part of parts)footerFacts[part]=data;
 const view=footerView(footerFacts);
 for(const key of FOOTER_VALUES){if(!parts.some(part=>FOOTER_PART_VALUES[part].includes(key)))continue;const node=$('#footer-'+key);if(!node)continue;
  if(key==='taste')node.innerHTML=footerEscape(view.taste).replace(/ (v\d+)/,' <strong>$1</strong>');else node.textContent=view[key];}
 if(parts.includes('index')){const asOf=$('#footer-asof');if(asOf){asOf.textContent=view.asOf;asOf.hidden=!view.asOf;asOf.className=view.asOfStale?'footer-asof is-stale':'footer-asof';}}
 if(parts.includes('index'))for(const key of ['localMeter','windowMeter']){const meter=$('#footer-'+key);if(meter){meter.hidden=view[key]===null;meter.style?.setProperty?.('--fill',`${view[key]??0}%`);}}
 // The health line and the cards belong to `state`: another part may add a queue number but never restores health after a failed read.
 if(footerFacts.state&&!footerHealthLost){
  if(view.line)paintFooterLine(view.line.level,view.line.text,view.line.extra);else paintFooterLine('warn','статус недоступен');
  const cards=$('#footer-cards');if(cards)cards.innerHTML=view.cards.map(footerCard).join('');
 }
 paintFooterQueues(view);
 if(parts.includes('state')){const stale=$('#status-stale-note');if(stale){stale.hidden=true;stale.textContent='';}}
 // The note stands for as long as kept numbers are on screen, whichever part was painted last.
 noteFooterKept({keptAt:{...footerFacts.state?.keptAt,...footerFacts.index?.keptAt}});
}
// A failed refresh keeps the last confirmed counts on screen as a stale snapshot, says how old it is, and shows health as unavailable:
// an old «Всё работает» is never presented as the current state.
let footerHealthLost=false;
function markFooterStale(){const stale=$('#status-stale-note'),at=oldestFooterAt(footerReadAt,footerFacts.index);if(stale){stale.hidden=false;stale.textContent=at?`Не удалось обновить. Показаны данные от ${madridStamp(at)}.`:'Не удалось обновить.';}}
// The oldest of what is on screen: the last full read and any block kept from before it; 0 when neither is known.
function oldestFooterAt(readAt,index){const times=Object.values(index?.keptAt||{});if(readAt)times.push(readAt);return times.length?Math.min(...times):0;}
function markFooterUnreadable(){footerHealthLost=true;markFooterStale();paintFooterLine('warn','статус недоступен');const cards=$('#footer-cards');if(cards)cards.innerHTML='';}
function markFooterUnavailable(parts=FOOTER_READ_PARTS){for(const key of new Set(parts.flatMap(part=>FOOTER_PART_VALUES[part]))){const node=$('#footer-'+key);if(node)node.textContent=key.endsWith('Note')?'':'статус недоступен';}if(parts.includes('state'))paintFooterLine('warn','статус недоступен');}
// AIR-519. The kind of the last failed read stays on the stale note as `data-failure` (http_<status>, timeout, network, bad_json, render) and is removed
// by the next good read; nothing new is shown. A read that has not answered in FOOTER_READ_TIMEOUT_MS is aborted, so one hung request cannot stop the polling.
const FOOTER_READ_TIMEOUT_MS=45000;
function footerFailure(kind){const note=$('#status-stale-note');if(!note||!note.dataset)return;if(kind)note.dataset.failure=kind;else delete note.dataset.failure;}
// One part: a shared answer under 30 seconds old, otherwise a read. Answers null on success, else the kind of the failure.
async function readFooterPart(part,signal){
 let failure='network';
 const shared=keptFooterPart(part,FOOTER_SHARE_MS);
 if(shared){try{if(part==='state')footerHealthLost=false;showFooterPart(part,shared.data);return {at:footerDataAt(shared.data,shared.at)};}catch{/* an unreadable stored answer is read again */}}
 try{const response=await fetch('/api/enrichment/footer/status?part='+part+(part==='recognition'&&footerFacts.state?.integrations?.sources?.some(source=>source.id==='person_enrichment'&&source.lowerBound)?'&backlog=capped':''),signal?{signal}:undefined);if(!response.ok){failure='http_'+(Number.isInteger(response.status)?response.status:'error');throw new Error(failure);}failure='bad_json';const data=footerKeepKnown(await response.json());failure='render';if(part==='state')footerHealthLost=false;renderFooterStatus(data);footerShown.add(part);storeFooterPart(part,data);return {at:footerDataAt(data,Date.now())};}
 catch{return {failure:signal?.aborted?'timeout':failure};}
}
// The queue numbers behind «Показать детали», read when the details are opened and never by the 60-second refresh.
let footerDetailsLoading=false;
async function loadFooterDetails(){
 if(footerDetailsLoading||!$('#status-details')?.open)return;footerDetailsLoading=true;
 const controller=typeof AbortController==='function'?new AbortController():null,timer=controller&&typeof setTimeout==='function'?setTimeout(()=>controller.abort(),FOOTER_READ_TIMEOUT_MS):null;
 const note=$('#footer-details-note');
 try{
  if(note)note.hidden=true;
  footerFindsFailed=false;paintFooterQueues(footerView(footerFacts));
  const result=await readFooterPart('recognition',controller?.signal);
  if(result.failure){footerFindsFailed=true;paintFooterQueues(footerView(footerFacts));}
  // The note is only for a failure that leaves earlier numbers on screen; without numbers the block itself says it.
  if(note){const stale=!!result.failure&&footerShown.has('recognition');note.hidden=!stale;note.textContent=stale?'Очередь «Находок» не прочитана.':'';}
 }finally{if(timer!==null&&typeof clearTimeout==='function')clearTimeout(timer);footerDetailsLoading=false;}
}
async function loadPredictionQueue(options={}){
 if(footerLoading)return 'busy';footerLoading=true;
 const controller=typeof AbortController==='function'?new AbortController():null,timer=controller&&typeof setTimeout==='function'?setTimeout(()=>controller.abort(),FOOTER_READ_TIMEOUT_MS):null;
 const failed=[];let kind=null,oldest=Date.now();
 try{
  for(const part of FOOTER_READ_PARTS){
   const result=await readFooterPart(part,controller?.signal);
   if(!result.failure){oldest=Math.min(oldest,result.at);continue;}
   failed.push(part);kind=result.failure;
   // A stored answer replaces an empty line, under the date it was read.
   const kept=keptFooterPart(part,FOOTER_KEEP_MS);
   if(kept&&!footerShown.has(part)){try{showFooterPart(part,kept.data);const at=footerDataAt(kept.data,kept.at);footerReadAt=footerReadAt?Math.min(footerReadAt,at):at;}catch{}}
   // Health already on screen stops being current at once, not after the slower parts.
   if(part==='state'&&footerShown.has(part))markFooterUnreadable();
  }
  if(!failed.length){footerReady=true;footerReadAt=oldest;footerFailure(null);}
  else{
   footerFailure(kind);
   if(failed.includes('state')&&footerShown.has('state'))markFooterUnreadable();else if(footerShown.size)markFooterStale();
   const missing=failed.filter(part=>!footerShown.has(part));
   if(!options.quiet&&missing.length)markFooterUnavailable(missing);
  }
  // Open details are read again with every refresh, so their numbers do not stay at the first opening. The line is settled first.
  await loadFooterDetails();
  return !failed.length;
 }finally{if(timer!==null&&typeof clearTimeout==='function')clearTimeout(timer);footerLoading=false;}
}
const FOOTER_MARKUP = `<footer class="status-footer" aria-label="Состояние данных и прогнозов">
      <div class="footer-status">
        <div class="footer-top">
          <section class="footer-box footer-collection" aria-labelledby="footer-collection-title"><h3 id="footer-collection-title">Моя коллекция</h3><div class="footer-numbers">
            <p><b id="footer-total">загрузка…</b><span>всего фильмов</span></p>
            <p><b id="footer-watched">—</b><span>просмотрено</span></p>
            <p><b id="footer-rated">—</b><span>оценено</span></p>
            <p><b id="footer-watchlist">—</b><span>в watchlist</span></p>
          </div></section>
          <section class="footer-box" aria-labelledby="footer-coverage-title"><h3 id="footer-coverage-title">Покрытие прогнозами</h3><div class="footer-numbers">
            <p class="footer-wide"><b id="footer-missing">загрузка…</b><span>без прогноза</span></p>
            <p><b id="footer-local">—</b><span>вся база</span><i class="footer-meter" id="footer-localMeter" aria-hidden="true" hidden></i><span id="footer-localNote"></span></p>
            <p><b id="footer-window">—</b><span>окно просмотра</span><i class="footer-meter" id="footer-windowMeter" aria-hidden="true" hidden></i><span id="footer-windowNote"></span></p>
          </div><p class="footer-taste" id="footer-taste">Модель вкуса: —</p></section>
        </div>
        <p class="footer-asof" id="footer-asof" hidden></p>
        <p class="status-stale-note" id="status-stale-note" hidden></p>
        <p class="footer-line" role="status" aria-live="polite"><span id="footer-badge"></span><strong id="footer-line">загрузка…</strong><span id="footer-line-extra"></span></p>
        <div class="footer-bar">
        <details class="footer-details" id="status-details">
          <summary><span id="status-details-label">Показать детали</span></summary>
          <div class="footer-details-body">
            <h3>Автоматизации</h3>
            <ul class="footer-cards" id="footer-cards"></ul>
            <p class="status-stale-note" id="footer-details-note" hidden></p>
            <h3 id="footer-queues-title">Очереди</h3>
            <div class="footer-queues" id="footer-queues"><section class="footer-box"><h3>Люди</h3><p>читаю…</p></section><section class="footer-box"><h3>Фильмы из «Находок»</h3><p>читаю…</p></section></div>
            <a class="status-events-link" id="status-health-link" href="/admin/health" data-return-carry>Здоровье данных</a>
          </div>
        </details>
        <a class="footer-admin-link" href="/admin" data-return-carry>Админка</a>
        </div>
      </div>
    </footer>`;
function mountStatusFooter(){
  // Admin pages (and /notifications) by their shell; any other document by `<main data-status-footer>`.
  const shell=document.querySelector('main.admin-shell')||document.querySelector('main[data-status-footer]');
  if(!shell||document.querySelector('.status-footer'))return;
  shell.insertAdjacentHTML('beforeend', FOOTER_MARKUP);
  if(typeof ReturnHome!=='undefined')ReturnHome.init();
  const statusDetails=$('#status-details');
  if(!statusDetails||statusDetails.dataset.footerBound)return;
  statusDetails.dataset.footerBound='1';
  statusDetails.addEventListener('toggle',()=>{$('#status-details-label').textContent=statusDetails.open?'Скрыть детали':'Показать детали';loadFooterDetails();});
}
function refreshStatusFooter(){
  if(document.visibilityState==='hidden')return;
  loadPredictionQueue({quiet:true});
}
mountStatusFooter();
if(document.querySelector('.status-footer')){
  loadPredictionQueue();
  setInterval(refreshStatusFooter,60000);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')loadPredictionQueue({quiet:true});});
}
})();
