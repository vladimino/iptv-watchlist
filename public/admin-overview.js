// «Панель управления», the admin home, in three tabs. «Журнал»: the stored run records, technical, read when the tab is opened.
// «Разобрать»: what waits for the owner, with its action in place, and what is new in «События». «Процессы»: the background
// processes, their switches and «Запустить сейчас». Reads: the dashboard, the pauses, the Films that stopped updating, the Events after the last seen number and, for unsorted channels, three of them.
// Every write is one click through an existing owner route; a pause, a resume and a run ask first. Only the last seen Event number is stored in the browser.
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
const overviewState={tab:'todo',data:null,background:null,attention:null,channels:null,head:null,fresh:null,journal:{type:'all',failed:false,events:null,cursor:null,error:false,loading:false},busy:false,running:null,pending:null,notice:'',fades:false};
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
// «Запустить сейчас» (ADR 0307): only where the server says it can start the process (never predictions), a paused one included.
// Not while enrichment's own control is paused: that control is read by the run itself, for enrichment and for people.
const overviewRunName=(key,state)=>overviewSwitches(state.data,state.background).find(row=>row.key===key)?.name||key;
function overviewRunControl(key,state){
 const background=state.background;
 if(!background?.runNow?.[key]?.available||(['enrichment','people'].includes(key)&&state.data?.control?.state==='paused'))return '';
 return `<button type="button" class="ov-btn" data-run="${key}" aria-label="${overviewEscape('Запустить сейчас: '+overviewRunName(key,state))}"${state.busy?' disabled':''}>Запустить сейчас</button>`;
}
// The server's own sentence; a lost answer proves nothing and is never resent.
function overviewRunText(answer,now){
 if(!answer?.text)return 'Ответ не получен. Проверь статус перед повтором.';
 return answer.text+(answer.until?' Не раньше '+overviewDate(answer.until,now,true)+'.':'');
}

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
   // Every line is true in every state: a fresh success is never «not computing», and a passed run is never the explanation of a stall by itself.
   const count=item.days??item.hours,words=item.days?['день','дня','дней']:['час','часа','часов'];
   const title=item.recovered?'Прогнозы: расчёт прошёл, тревога ещё не снята':item.state==='y'?'Прогнозы задерживаются':count?`${item.title} ${count} ${overviewPlural(count,...words)}`:item.title;
   const at=item.runAt?overviewDate(item.runAt,now):'',gap=item.lastSuccessAt?Date.parse(item.runAt)-Date.parse(item.lastSuccessAt):Infinity,later=gap>300000,older=gap<-300000;
   const happened=item.recovered?'Недавно был успешный расчёт, но монитор ещё не закрыл прежнюю проблему':!at?problems:item.runEnd!=='прошёл'?`${at} запуск ${item.runEnd}`:older?`Последний запуск в журнале ${at}, успешный расчёт был позже`:later?`Запуск ${at} прошёл, но расчёт не подтверждён`:`После запуска ${at} новых расчётов нет`;
   const todo=item.recovered?'подожди следующей проверки монитора (раз в час)':'проверь, включены ли задачи в ChatGPT; если ты выключил их намеренно, остановка ожидаема';
   return overviewCard(item.state,title,item.lastSuccessAt?'последний успех '+overviewDate(item.lastSuccessAt,now):'',overviewRunControl('predictions',state),
    body(overviewFacts([['Что случилось',happened],['Причина',item.recovered?null:item.reason],['Что сделать',todo]])+acts(overviewExternal(OVERVIEW_CHATGPT,'Открыть задачи ChatGPT','main'),overviewLink('/events?type=enrichment','Запуски прогнозов'),overviewSwitch(rows,'predictions',state.busy))));
  }
  case 'monitoring':return overviewCard(item.state,item.title,item.at?'сбой '+overviewDate(item.at,now,true):'','',
   body(overviewFacts([['Причина',item.reason],['Что случилось',problems]])+acts('<button type="button" class="ov-btn main" data-monitor-test>Проверить связь</button>',overviewExternal(OVERVIEW_LOGS,'Логи в Cloudflare'))));
  case 'process':{
   const info=OVERVIEW_ROWS[item.key]||{};
   return overviewCard(item.state,item.title,item.lastAt?'последний успех '+overviewDate(item.lastAt,now,true):'',overviewRunControl(item.key,state),
    body(overviewFacts([['Что случилось',problems]])+acts(info.runs?overviewLink('/events?type='+info.runs,'Запуски'):'',overviewExternal(OVERVIEW_LOGS,'Логи в Cloudflare'),overviewSwitch(rows,item.key,state.busy))));
  }
  case 'issue':return overviewCard(item.state,item.title,since,overviewExternal(OVERVIEW_LOGS,'Логи в Cloudflare'));
  case 'link':return overviewCard(item.state,item.title,'',overviewLink(item.href,item.label));
  case 'channels':return overviewCard(item.state,`${item.count} ${overviewPlural(item.count,'канал','канала','каналов')} без категории`,'из '+item.total,overviewLink('/admin/channels?queue=unclassified',`Разобрать все ${item.count} →`,'main'),overviewChannels(item,state));
  default:return '';
 }
}
// Films whose enrichment stopped (GET /api/admin/settings?view=attention). `attention` is null when the list was not read.
const overviewFilmName=film=>film.title||'Название не прочитано';
// AIR-1190: stopped because TMDB does not find the record: the card offers another id.
const overviewMissingTmdb=film=>film.rows.find(row=>row.part==='core'&&row.source==='tmdb'&&row.reason==='not_found_stopped');
// The stored rows of one Film in plain words: what, from where, how many times it failed and when the row was last written.
function overviewFilmReason(film,now){
 const missing=film.missingTmdbId&&overviewMissingTmdb(film);
 if(missing){
  const last=film.rows.map(row=>row.updatedAt).filter(Boolean).sort().pop();
  return `TMDB не находит запись ${film.missingTmdbId} · ${missing.failures} ${overviewPlural(missing.failures,'неудача','неудачи','неудач')}`+(last?', последняя отметка '+overviewDate(last,now,true):'');
 }
 const lines=film.rows.map(row=>{
  const what=CATALOG_SETTINGS_PART_TEXT[row.part]||'сведения',source=row.source&&row.source!=='*'?({tmdb:'TMDB',letterboxd:'Letterboxd',wikidata:'Wikidata'}[row.source]||row.source):'';
  const problem=row.status==='identity_disagreement'?'источники расходятся':row.status==='needs_attention'?'нужна проверка':row.failures>0?'':'не удалось обновить';
  const name=[what,source].filter(Boolean).join(' · ')+(problem?': '+problem:'');
  return [name,row.failures>0?`${row.failures} ${overviewPlural(row.failures,'неудача','неудачи','неудач')}`:''].filter(Boolean).join(' · ');
 });
 const last=film.rows.map(row=>row.updatedAt).filter(Boolean).sort().pop();
 return [...new Set(lines)].join('; ')+(last?', последняя отметка '+overviewDate(last,now,true):'');
}
function overviewFilmsCard(state){
 const list=state.attention;
 if(!list?.films.length)return '';
 const count=list.films.length,now=state.data?.checkedAt??new Date().toISOString(),busy=state.busy?' disabled':'';
 const title=`${list.truncated?'Не меньше ':''}${count} ${overviewPlural(count,'фильм перестал','фильма перестали','фильмов перестали')} обновляться`;
 const all=count>1?`<button type="button" class="ov-btn" data-retry-all${busy}>${list.truncated?'Повторить показанные':count===2?'Повторить оба':'Повторить все'}</button>`:'';
 const rows=list.films.map((film,index)=>{
  const href='/admin/films?id='+encodeURIComponent(film.filmId),name=overviewFilmName(film);
  return `<li class="ov-row ov-wrap"><span class="ov-title"><a href="${overviewEscape(href)}" data-return-carry>${overviewEscape(name)}</a><small>${overviewEscape(overviewFilmReason(film,now))}</small></span><span class="ov-controls">${overviewMissingTmdb(film)?overviewLink(href+'#tmdb','Другой TMDB ID','main')+overviewLink(href+'#remove','Убрать из каталога'):''}${overviewLink(href,'Открыть фильм')}<button type="button" class="ov-btn" data-retry-film="${index}" aria-label="${overviewEscape('Повторить: '+name)}"${busy}>↻ Повторить</button></span></li>`;
 }).join('');
 return overviewCard('y',title,'обогащение исчерпало попытки',all,`<ul class="ov-rows">${rows}</ul>`);
}
// One Film is one request with exactly the rows that were shown.
function overviewRetryBody(film,requestId){
 return {action:'retry',filmId:film.filmId,expectedRows:film.rows.map(({part,source,slot,status,updatedAt})=>({part,source,slot,status,updatedAt})),requestId};
}
// What a confirmed retry will really do: it is always stored, but runs only while enrichment does.
function overviewRetryNote(state){
 const control=state.data?.control?.state,stopped=state.background?.stopAll?.paused;
 const held=stopped===true?'всё фоновое остановлено':control==='paused'?'обогащение на паузе':control&&control!=='active'?'обогащение не активировано':'';
 if(held)return `Повтор будет записан, но обновление не начнётся, пока ${held}.`;
 if(control!=='active'||stopped!==false)return 'Повтор будет записан. Когда начнётся обновление, неизвестно: состояние обогащения не прочитано.';
 return 'Обновление начнётся заново с новыми попытками.';
}
// Films one by one. A refusal is counted and the next Film is still sent; an unknown answer stops the run and nothing is sent twice.
async function overviewRetry(films,send){
 let done=0,refused=0;
 for(const [index,film] of films.entries()){
  const body=overviewRetryBody(film,catalogSettingsRequestId()),result=await send(body);
  if(films.length===1)return catalogSettingsOutcome(result,'retry').text;
  if(result.evidence==='applied')done++;
  else if(result.evidence==='unknown'){
   const left=films.length-index-1;
   return `Повторено: ${done} из ${films.length}. По фильму «${overviewFilmName(film)}» ответ не получен: неизвестно, записано ли.${left?` Остальные (${left}) не отправлены.`:''} Проверь список перед повтором.`;
  }else refused++;
 }
 return `Повторено: ${done} из ${films.length}.${refused?` Не записано: ${refused}, ниже то, что записано сейчас.`:''}`;
}
// What is new since the last visit: one line per kind of process, counted by the verdict of «События», each linking to that filter there.
// `more`: the pages read did not reach the head, so each number is a lower bound. `failed`: the read did not answer, so no number is shown at all.
const OVERVIEW_SINCE=[['error','r',['ошибка','ошибки','ошибок']],['warning','y',['предупреждение','предупреждения','предупреждений']],['interrupted','y',['прерывание','прерывания','прерываний']],
 ['success','g',['изменение','изменения','изменений']]];
const OVERVIEW_SINCE_NAMES={catalog_enrichment:'Обновление метаданных'};
const OVERVIEW_ENVELOPE='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 10l9-7 9 7v10H3zM3 10l9 7 9-7"/></svg>';
function overviewSinceHtml(state){
 const fresh=state.fresh;
 if(!fresh)return '';
 const title='<h2 class="ov-h">Пока тебя не было</h2>';
 if(fresh.failed)return title+'<p class="muted">События не прочитаны.</p>';
 if(!fresh.events.length&&!fresh.more)return '';
 const plus=fresh.more?'+':'',rank={r:0,y:1,g:2,n:3};
 const groups=EVENT_TYPE_FILTERS.filter(filter=>filter.types).map(filter=>{
  const events=fresh.events.filter(event=>eventMatchesType(event,filter.id));
  const counts=OVERVIEW_SINCE.map(([result,dot,words])=>({result,dot,words,n:events.filter(event=>eventPresentationStatus(event)===result).length})).filter(item=>item.n);
  const other=events.length-counts.reduce((sum,item)=>sum+item.n,0);
  const text=[...counts.map(item=>`${item.n}${plus} ${overviewPlural(item.n,...item.words)}`),...(other?[`${other}${plus} ${overviewPlural(other,'событие','события','событий')}`]:[])].join(', ');
  return {id:filter.id,name:OVERVIEW_SINCE_NAMES[filter.id]||filter.label,dot:counts[0]?.dot||'n',text,total:events.length};
 }).filter(group=>group.total).sort((a,b)=>rank[a.dot]-rank[b.dot]);
 const rows=groups.length?groups.map(group=>`<li><a class="ov-row ov-group" href="/events?type=${group.id}" data-return-carry>${overviewDot(group.dot)}<span class="ov-title"><b>${overviewEscape(group.name)}:</b> ${group.text}</span></a></li>`).join('')
  :'<li><a class="ov-row ov-group" href="/events" data-return-carry>Есть новые события</a></li>';
 const more=fresh.more&&groups.length?'<p class="ov-inline muted">Прочитаны не все новые события: числа могут быть больше.</p>':'';
 return `${title}<div class="ov-box"><ul class="ov-rows">${rows}</ul>${more}<div class="ov-read"><button type="button" class="ov-btn" data-mark-read>${OVERVIEW_ENVELOPE}<span>Отметить прочитанным</span></button>${fresh.at?`<span class="muted">с ${overviewDate(fresh.at,state.data?.checkedAt??fresh.at,true)}</span>`:''}</div></div>`;
}
function overviewTodoHtml(state){
 const data=state.data;
 if(!data)return '<p class="admin-state admin-state-error">Не прочитано.</p><button type="button" class="ov-btn" data-reread>Проверить снова</button>';
 const rows=overviewSwitches(data,state.background);
 const unread=data.unread.length?`<p class="admin-state admin-state-stale">Не прочитано: ${overviewEscape(data.unread.join(', '))}.</p>`:'';
 // A process with no verdict is named: it is neither a row to sort nor proof that there is nothing to sort.
 const unknown=data.processes.filter(tile=>tile.state==='n').map(tile=>tile.name);
 const silent=unknown.length?`<p class="admin-state admin-state-stale">Нет данных: ${overviewEscape(unknown.join(', '))}. <a href="/admin?tab=processes" data-show="processes">Процессы</a></p>`:'';
 const unlisted=state.attention?'':'<p class="admin-state admin-state-stale">Фильмы, которые перестали обновляться, не прочитаны: есть ли такие, сейчас неизвестно.</p>';
 const cards=data.todo.map(item=>overviewTodoItem(item,state,rows)),films=overviewFilmsCard(state);
 // Before the channels, after everything more urgent.
 if(films){const channels=data.todo.findIndex(item=>item.kind==='channels');cards.splice(channels<0?cards.length:channels,0,films);}
 const list=cards.length?`<ul class="ov-cards">${cards.join('')}</ul>`:data.unread.length||unknown.length||!state.attention?'':'<p class="muted">Разбирать нечего.</p>';
 return unread+unlisted+silent+list+overviewSinceHtml(state)+`<p class="ov-foot"><button type="button" class="ov-btn" data-reread>Проверить снова</button></p>`;
}

// ---- «Журнал» -------------------------------------------------------------------------------------------------------------------------------------
const OVERVIEW_TYPES=[['all','Все процессы'],['epg','Программа передач'],['discovery','Находки'],['ratings','Оценки Letterboxd'],['watchlist','Watchlist'],['enrichment','Прогнозы'],
 ['catalog_enrichment','Метаданные'],['canonical_producer','Обработка каталога'],['catalog_posters','Постеры']];
const OVERVIEW_RESULT={success:['g','успех'],warning:['y','с предупреждением'],interrupted:['y','прервано'],error:['r','ошибка']};
// Stop and reason codes in plain words; a code that is not here is shown as it is.
const OVERVIEW_CODES={api_error:'ошибка API на стороне ChatGPT',storage_error:'ошибка хранилища',model_error:'ошибка модели',model_unavailable:'модель недоступна',quota:'кончилась квота',time_budget:'не хватило времени на запуск',
 parse_error:'ответ не разобран',lease_lost:'запуск потерял блокировку',lease_expired:'запуск не уложился в срок блокировки',external_termination:'задачу прервали снаружи',runner_aborted:'запуск отменён',
 already_running:'уже выполнялся',catalog_held:'каталог занят',rate_limited:'сервис просит подождать',error:'ошибка',idle:'нечего делать',budget:'исчерпан бюджет запуска',cooldown:'пауза после сбоя',timeout:'не дождались ответа'};
const OVERVIEW_SKIP=['seq','rev','schemaVersion','queueSchemaVersion','generation','protocol'];
function overviewCounters(event){
 const out=[];
 for(const [prefix,group] of [['',event],['',event.counts],['delta.',event.delta],['diary.',event.diary],['observation.',event.observation],['details.',event.details]]){
  if(!group||typeof group!=='object'||Array.isArray(group))continue;
  for(const [key,value] of Object.entries(group))if(Number.isFinite(value)&&!OVERVIEW_SKIP.includes(key)&&!/Ms$/.test(key))out.push(prefix+key+'='+value);
 }
 return out.join(' · ');
}
function overviewDuration(event,end){
 const ms=Number.isFinite(event.durationMs)?event.durationMs:Date.parse(end)-Date.parse(event.startedAt);
 if(!Number.isFinite(ms)||ms<0)return '';
 return ms<1000?ms+' мс':ms<60000?Math.round(ms/1000)+' с':Math.floor(ms/60000)+' мин '+Math.round(ms%60000/1000)+' с';
}
const overviewText=value=>value===undefined||value===null||value===''?'':typeof value==='string'?value:JSON.stringify(value);
function overviewRecord(event,now){
 const status=eventPresentationStatus(event),[dot,word]=OVERVIEW_RESULT[status]||['n','без итога'];
 const end=event.finishedAt||event.completedAt||event.at||event.occurredAt,long=overviewDuration(event,end);
 const code=[event.stopReason,event.reason,event.stop,event.counts?.stop].find(value=>typeof value==='string'&&value)||'';
 const name=OVERVIEW_TYPES.find(item=>item[0]===event.type)?.[1]||event.type;
 const raw=JSON.stringify(event,null,1),detail=eventToastDetail(event);
 const facts=[['Начало',event.startedAt?overviewDate(event.startedAt,now,true):'не записано'],['Конец',end?overviewDate(end,now,true):'не записано'],['Длительность',long||'не записана'],
  ['Состояние',overviewText(event.stage||event.status||event.outcome)],['Причина',code?code+(OVERVIEW_CODES[code]?': '+OVERVIEW_CODES[code]:''):''],['Запуск',overviewText(event.trigger)],['ID запуска',overviewText(event.runId)],
  ['Счётчики',overviewCounters(event)],['Ошибка',overviewText(event.error||event.errorMessage||event.message||event.warning||event.fault)]];
 return `<li><details class="ov-rec"><summary>${overviewDot(dot)}<time>${overviewEscape(overviewDate(end,now,true))}</time><span class="ov-title"><b>${overviewEscape(name)}</b><small>${overviewEscape([word,long,code,detail].filter(Boolean).join(' · '))}</small></span></summary><div class="ov-body">${overviewFacts(facts)}<pre>${overviewEscape(raw.length>4000?raw.slice(0,4000)+'\n… обрезано':raw)}</pre></div></details></li>`;
}
function overviewJournalHtml(state){
 const journal=state.journal,now=state.data?.checkedAt??new Date().toISOString();
 const options=OVERVIEW_TYPES.map(([id,label])=>`<option value="${id}"${journal.type===id?' selected':''}>${label}</option>`).join('');
 const bar=`<div class="ov-since"><select data-journal-type aria-label="Процесс">${options}</select><button type="button" class="ov-chip" data-journal-failed aria-pressed="${journal.failed}">Только сбои</button>${overviewExternal(OVERVIEW_LOGS,'Логи в Cloudflare')}</div>`;
 const note='<p class="ov-foot">Это записи о запусках. Строки логов здесь не хранятся. Мониторинг и Центр уведомлений запуски не записывают.</p>';
 if(journal.error&&!journal.events)return bar+'<p class="admin-state admin-state-error">Журнал не прочитан.</p><button type="button" class="ov-btn" data-journal-reread>Проверить снова</button>'+note;
 if(!journal.events)return bar+'<p class="muted">Читаем…</p>'+note;
 const shown=journal.events.filter(event=>!journal.failed||['error','interrupted','warning'].includes(eventPresentationStatus(event)));
 const empty=journal.cursor?'Среди загруженных таких записей нет.':'Записей нет.';
 return bar+(journal.failed&&journal.cursor?`<p class="muted">Сбои среди загруженных записей: ${shown.length}.</p>`:'')
  +`<div class="ov-box">${shown.length?`<ul class="ov-rows">${shown.map(event=>overviewRecord(event,now)).join('')}</ul>`:`<p class="ov-inline muted">${empty}</p>`}</div>`
  +(journal.cursor?`<p><button type="button" class="ov-btn" data-journal-more${journal.loading?' disabled':''}>Ещё</button></p>`:'')+note;
}

// ---- «Процессы» -----------------------------------------------------------------------------------------------------------------------------------
// One row per process, its buttons always in the same columns: a cell with no button stays empty (AIR-1205).
const OVERVIEW_ICONS={...BACKGROUND_ICON,run:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.6 2.4v4.4H9.2l1.7-1.7A3.5 3.5 0 1 0 11.4 9h1.9a5.4 5.4 0 1 1-1.1-5.2z"/></svg>'};
// Words of a dashboard row that say nothing beyond its green dot, and facts that belong next to the schedule.
const OVERVIEW_PLAIN=['—','работает','на паузе','остановлено'];
const OVERVIEW_FACTS=['очередь пуста','Telegram','вебхук'];
// A row whose dashboard time is a run that started, not a success: a failure is never dated by it.
const OVERVIEW_TICKS=['enrichment','people'];
function overviewWhen(at,now){
 const date=new Date(at);
 if(!Number.isFinite(date.getTime()))return '—';
 const format=options=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid',...options}).format(date);
 const day=value=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid'}).format(value);
 return format(day(date)===day(new Date(now))?{hour:'2-digit',minute:'2-digit'}:{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
}
const overviewLogs=()=>`<a href="${OVERVIEW_LOGS}" target="_blank" rel="noopener">Логи в Cloudflare ↗</a>`;
// What one row says: the switch as «backgroundRows» reads it, judged by its dashboard rows.
function overviewProcess(row,state){
 const info=OVERVIEW_ROWS[row.key]||{tiles:[]},now=state.data?.checkedAt??new Date().toISOString();
 const tiles=(state.data?.processes||[]).filter(tile=>info.tiles.includes(tile.id));
 const rank={r:3,y:2,n:1,g:0},worst=tiles.length?tiles.reduce((a,b)=>rank[b.state]>rank[a.state]?b:a):null;
 const monitor=row.key==='monitor',stopped=!monitor&&state.background?.stopAll?.paused===true;
 // An own pause is amber whatever the last success says; a switch that was not read is never green.
 const own=!monitor&&row.state.startsWith('на паузе'),waits=row.key==='people'&&row.state.startsWith('стоит');
 const read=monitor?!!state.data:row.key==='enrichment'?!!state.data?.control:!!state.background;
 let health=worst?.state??'n';
 if(!read&&health==='g')health='n';
 const at=tile=>tile.lastAt??(typeof tile.value==='object'?tile.value?.at:null)??(typeof tile.sub==='object'?tile.sub?.at:null)??null;
 const times=[...new Set(tiles.map(at).filter(Boolean).map(value=>overviewWhen(value,now)))];
 const values=tiles.map(tile=>typeof tile.value==='string'?tile.value:'');
 const since=worst&&at(worst)&&!OVERVIEW_TICKS.includes(row.key)?' с '+overviewWhen(at(worst),now):'';
 const facts=values.filter(value=>OVERVIEW_FACTS.includes(value));
 const word=values.find((value,i)=>value&&tiles[i]===worst&&!OVERVIEW_PLAIN.includes(value)&&!OVERVIEW_FACTS.includes(value));
 const held=own||waits||stopped;
 const failed=tiles.map(tile=>tile.sub?.prefix==='сбой '?tile.sub.at:null).find(Boolean);
 return {info,monitor,stopped,own,waits,health,held,times,facts,word,since,failed:failed?overviewWhen(failed,now):'',switching:values.includes('переключается'),
  bad:!held&&health==='r',warn:!held&&health==='y'};
}
function overviewProcessNote(row,item,state,runnable){
 const notes=[],capital=text=>text[0].toUpperCase()+text.slice(1);
 if(item.bad){
  if(row.key==='predictions')notes.push(`<b>Не считает${item.since}.</b> Проверь, включены ли задачи: <a href="${OVERVIEW_CHATGPT}" target="_blank" rel="noopener">открыть ChatGPT ↗</a>`);
  else if(item.monitor)notes.push(`<b>${overviewEscape(capital(item.word||'не работает'))}.</b> ${overviewLogs()}`);
  else notes.push(`<b>${item.since?'Не обновляется'+item.since:'Не работает'}.</b> ${runnable?'Нажми «Запустить сейчас». Не поможет — ':'Проверь: '}${overviewLogs()}`);
 }else if(item.warn)notes.push(`<b>${overviewEscape(capital(item.word||'нужно внимание'))}.</b>`);
 else if(item.switching)notes.push('Watchlist переключается.');
 if(item.failed)notes.push(`Сбой ${item.failed}.`);
 if(row.state==='не активировано')notes.push('Обогащение не активировано.');
 if(row.state==='состояние не прочитано'&&state.background)notes.push('Состояние паузы не прочитано.');
 if(row.state.includes('новые сканы Watchlist выключены отдельно'))notes.push('Новые сканы Watchlist выключены отдельно.');
 return notes.join(' ');
}
function overviewProcessButton(cls,attrs,icon,long,short,busy){
 return `<button type="button" class="pr-b ${cls}" ${attrs}${busy?' disabled':''}>${OVERVIEW_ICONS[icon]}<span class="pr-long">${long}</span><span class="pr-short">${short||long}</span></button>`;
}
function overviewProcessRow(row,state){
 const item=overviewProcess(row,state),{info,monitor,own,waits,stopped}=item,name=overviewEscape(row.name),now=state.data?.checkedAt??new Date().toISOString();
 const running=state.running===row.key;
 const runnable=!!state.background?.runNow?.[row.key]?.available&&!(['enrichment','people'].includes(row.key)&&state.data?.control?.state==='paused');
 let run='',toggle='';
 if(monitor)run=overviewProcessButton('','data-monitor-test aria-label="Проверить связь"','run','Проверить связь','Проверить',state.busy);
 else if(running)run=overviewProcessButton('working','','run','Запускаем…','Идёт…',true);
 else if(runnable)run=overviewProcessButton(item.bad?'next':'',`data-run="${row.key}" aria-label="${overviewEscape('Запустить сейчас: '+row.name)}"`,'run','Запустить сейчас','Запустить',state.busy);
 if(row.action)toggle=overviewProcessButton(row.resume?'resume':'',`data-switch="${row.key}" aria-label="${overviewEscape(row.button+': '+row.name)}"`,row.resume?'resume':'pause',row.button,'',state.busy);
 // A switch that cannot be used keeps its place, disabled; under «Остановить всё» a process without its own pause has none.
 else if(!monitor&&!stopped)toggle=overviewProcessButton('',`aria-label="${overviewEscape('Пауза: '+row.name)}"`,'pause','Пауза','',true);
 const hold=own?`<b>На паузе</b> <span>${overviewEscape(row.state.slice('на паузе'.length).trim())}</span>`:waits&&!stopped?'<b>Стоит</b> <span>из-за паузы обогащения</span>':'';
 const [dot,label]=running?['busy','идёт']:own?['hold','на паузе']:stopped?['hold','остановлено']:waits?['hold','стоит']:item.bad?['bad','не работает']:item.warn?['warn','нужно внимание']:item.health==='g'?['','хорошо']:['none','нет данных'];
 const cls=(hold?'is-hold':stopped?'is-stop':item.bad?'is-bad':item.warn?'is-warn':'')+(stopped&&own?' is-stop':'');
 const note=overviewProcessNote(row,item,state,runnable);
 const when=item.times.length?item.times.join('<br>'):'—';
 const plan=[overviewEscape(row.schedule),...item.facts].join(' · ');
 const meta=hold?`<span class="pr-holdline">${hold}</span>`:`<span class="was">${item.times.length?'был '+item.times.join(' и '):'нет отметок'}</span><span class="plan"><i> · </i>${plan}</span>`;
 const inner=`<span class="t">${name}</span><span class="pr-meta">${meta}</span>`;
 const href=info.runs?'/events?type='+info.runs:'';
 const title=href?`<span class="pr-static">${inner}</span><a class="pr-open" href="${href}" data-return-carry>${inner}</a>`:inner;
 const history=href?`<a class="pr-b hist pr-hist" href="${href}" aria-label="${overviewEscape('Запуски: '+row.name)}" data-return-carry>Запуски</a>`:'<span class="pr-hist"></span>';
 return `<li class="pr-row ${cls}" data-process="${row.key}"><span class="pr-dot ${dot}" role="img" aria-label="${label}"></span><div class="pr-name">${title}</div><span class="pr-when">${when}</span><span class="pr-plan">${hold||plan}</span>${history}<span class="pr-run">${run}</span><span class="pr-sw">${toggle}</span>${note?`<p class="pr-note">${note}</p>`:''}</li>`;
}
// The one line above the table. It never says that everything works while something was not read.
function overviewProcessSummary(rows,state){
 const notice=backgroundNotice(state.background);
 if(notice)return ['hold',notice];
 if(!state.data)return ['hold','Состояние процессов не прочитано.'];
 const items=rows.map(row=>({row,item:overviewProcess(row,state)}));
 const names=test=>items.filter(test).map(({row})=>row.name).join(', ');
 const bad=names(({item})=>item.bad);
 if(bad)return ['bad','Не работает: '+bad];
 const paused=names(({item})=>item.own);
 if(paused)return ['hold','На паузе: '+paused];
 const warn=names(({item})=>item.warn);
 if(warn)return ['hold','Нужно внимание: '+warn];
 // A process with no row on the dashboard (the notification centre) has no verdict to miss.
 const unknown=names(({item,row})=>item.info.tiles.length&&item.health==='n'||row.state==='состояние не прочитано'||row.state==='не активировано');
 return unknown?['hold','Нет данных: '+unknown]:['','Всё работает'];
}
// «Остановить всё» is one switch over every process but the Monitor; while it is on, the tab says so loudly.
function overviewStopAll(rows,state){
 const background=state.background,busy=state.busy?' disabled':'';
 if(background?.stopAll?.paused===true){
  const since=backgroundSince(background.stopAll.changedAt).trim();
  return `<div class="background-banner" role="alert"><div><strong>ВСЁ ФОНОВОЕ ОСТАНОВЛЕНО</strong><span class="sub">${since?since+' · ':''}работают только мониторинг и сообщения в Telegram</span></div><button type="button" class="background-button is-resume" data-switch="all"${busy}>${BACKGROUND_ICON.resume}<span>Возобновить всё</span></button></div>`;
 }
 const [cls,text]=overviewProcessSummary(rows,state);
 return `<div class="pr-bar"><p class="pr-sum ${cls}">${overviewEscape(text)}</p><button type="button" class="background-button background-stop" data-switch="stop"${state.busy||!background?.available?' disabled':''}>${BACKGROUND_ICON.stop}<span>Остановить всё</span></button></div>`;
}
function overviewProcessesHtml(state){
 const rows=overviewSwitches(state.data,state.background);
 return `<div class="pr">${overviewStopAll(rows,state)}<div class="pr-box"><div class="pr-head" aria-hidden="true"><span>Процесс</span><span>Был</span><span>Расписание</span></div><ul class="pr-list">${rows.map(row=>overviewProcessRow(row,state)).join('')}</ul><div class="pr-foot">${overviewLogs()}</div></div></div>`;
}
const OVERVIEW_TABS=[['todo','Разобрать',overviewTodoHtml],['journal','Журнал',overviewJournalHtml],['processes','Процессы',overviewProcessesHtml]];
function overviewTabsHtml(state){
 const counts={todo:state.data?state.data.todo.length+(state.attention?.films.length?1:0):0};
 return OVERVIEW_TABS.map(([id,label])=>`<button type="button" role="tab" id="overview-tab-${id}" aria-selected="${state.tab===id}" aria-controls="overview" data-tab="${id}">${label}${counts[id]?' · '+counts[id]:''}</button>`).join('');
}
const overviewPanelHtml=state=>OVERVIEW_TABS.find(item=>item[0]===state.tab)[2](state);

// ---- page -----------------------------------------------------------------------------------------------------------------------------------------
if(typeof document!=='undefined'){
 const el=selector=>document.querySelector(selector),root=el('#overview'),status=el('#overview-status'),notice=el('#overview-notice'),close=el('#overview-notice-close'),state=overviewState;
 const get=async path=>{try{const response=await fetch(path,{credentials:'same-origin',cache:'no-store',headers:{Accept:'application/json'}});return response.ok?await response.json():null;}catch{return null;}};
 const post=async(path,headers,body)=>{try{const response=await fetch(path,{method:'POST',credentials:'same-origin',headers:{Accept:'application/json','Content-Type':'application/json',...headers},body:JSON.stringify(body)});return await response.json();}catch{return null;}};
 const seenRead=()=>{try{const value=JSON.parse(localStorage.getItem(OVERVIEW_SEEN_KEY));return Number.isInteger(value?.seq)?value:null;}catch{return null;}};
 const seenWrite=seq=>{try{localStorage.setItem(OVERVIEW_SEEN_KEY,JSON.stringify({seq,at:new Date().toISOString()}));}catch{/* this visit only */}};
 let toasted='',toastTimer;
 function dismiss(){clearTimeout(toastTimer);state.notice='';toasted='';status.textContent='';notice.hidden=true;}
 function render(){
  el('#overview-tabs').innerHTML=overviewTabsHtml(state);
  root.setAttribute('aria-labelledby','overview-tab-'+state.tab);
  root.innerHTML=overviewPanelHtml(state);
  status.textContent=state.notice;
  // On «Процессы» the answer of a click is a toast at the bottom, so no row moves under the pointer.
  notice.className=state.tab==='processes'?'pr-toast':'admin-state admin-state-stale';
  notice.hidden=!state.notice;close.hidden=state.busy;
  // Only a good answer leaves by itself, on any tab. Anything else stays until it is closed or the next action.
  if(state.notice!==toasted){
   toasted=state.notice;clearTimeout(toastTimer);
   if(state.fades&&state.notice&&!state.busy)toastTimer=setTimeout(dismiss,8000);
  }
  if(typeof ReturnHome!=='undefined')ReturnHome.init();
 }
 // What is newer than the last seen Event number. The first visit only remembers where the feed is.
 async function loadEvents(){
  const page=await get('/api/events');
  if(!page?.head){state.fresh={failed:true};return;}
  state.head=page.head.seq;
  const seen=seenRead();
  if(!seen||seen.seq>state.head){seenWrite(state.head);state.fresh=null;return;}
  const events=[];let after=seen.seq,more=after<state.head;
  for(let i=0;more&&i<OVERVIEW_AFTER_PAGES;i++){
   const next=await get('/api/events?after='+after);
   // The first page unread: nothing is known, not «0+».
   if(!next){if(!i){state.fresh={failed:true};return;}break;}
   events.push(...next.events);
   after=next.events.length?next.events[next.events.length-1].seq:after;
   more=!!next.more&&next.events.length>0;
  }
  state.fresh={events:events.filter(event=>KNOWN_EVENT_TYPES.has(event.type)),more,at:seen.at};
 }
 // One page of run records; an answer for a filter that is no longer selected is dropped.
 let journalAsked=0;
 async function loadJournal(more){
  const journal=state.journal,asked=++journalAsked;
  if(!more){journal.events=null;journal.cursor=null;}
  journal.error=false;journal.loading=true;render();
  const page=await get('/api/admin/dashboard?journal='+journal.type+(more&&journal.cursor?'&cursor='+encodeURIComponent(journal.cursor):''));
  if(asked!==journalAsked)return;
  journal.loading=false;
  if(page?.contract!=='admin-journal/1'){journal.error=true;if(more){state.notice='Следующая страница не прочитана.';state.fades=false;}}
  else{journal.events=[...(journal.events||[]),...page.events];journal.cursor=page.cursor;}
  render();
 }
 // Every part of one read is assigned together, right before the render: what a click resolves against is what is on screen.
 // A read that a newer one overtook assigns nothing.
 let loadAsked=0;
 async function load(){
  const asked=++loadAsked;
  const [data,background,,attention]=await Promise.all([get('/api/admin/dashboard'),get('/api/admin/background'),loadEvents(),get('/api/admin/settings?view=attention')]);
  const dashboard=data?.contract==='admin-dashboard/2'?data:null;
  let channels=null;
  if(dashboard?.todo.some(item=>item.kind==='channels')){
   const list=await getChannels({ids:1,queue:'unclassified',limit:3});
   if(list.ok&&list.body.available)channels=list.body;
  }
  if(asked!==loadAsked)return;
  state.attention=attention?.available===true&&Array.isArray(attention.films)?attention:null;
  state.data=dashboard;
  state.background=background?.processes?background:null;
  state.channels=channels;
  render();
  if(state.tab==='journal')loadJournal(false);
 }
 // One write at a time; what follows every answer is a read.
 async function write(work,waiting=''){
  if(state.busy)return;
  state.busy=true;state.notice=waiting;state.fades=false;render();
  // `work` answers a sentence that stays, or {text,fades:true} for a good answer.
  try{const answer=await work()||'';state.fades=!!answer.fades;state.notice=typeof answer==='string'?answer:answer.text;await load();}
  finally{state.busy=false;state.running=null;toasted='';render();}
 }
 // One confirmation dialog for a switch and for a run.
 function confirmDialog(title,text,label,cls,icon){
  el('#background-confirm-title').textContent=title;
  el('#background-confirm-text').textContent=text;
  const yes=el('#background-confirm-yes');
  yes.innerHTML=icon+'<span>'+label+'</span>';
  yes.className=cls;
  el('#background-confirm').showModal();
 }
 function askRun(key){
  if(!state.background?.runNow?.[key]?.available||state.busy)return;
  state.pending={kind:'run',process:key};
  const row=overviewSwitches(state.data,state.background).find(item=>item.key===key);
  const pause=state.background.stopAll?.paused?' Всё фоновое остановлено и останется остановленным: выполнится только этот запуск.':row?.paused?' Процесс на паузе и останется на паузе: выполнится только этот запуск.':'';
  confirmDialog('Запустить «'+overviewRunName(key,state)+'» сейчас?','Тот же запуск, что по расписанию, один раз.'+pause,'Запустить','ov-btn main','');
 }
 function askRetry(films){
  if(!films.length||state.busy)return;
  state.pending={kind:'retry',films};
  const count=films.length;
  confirmDialog(count===1?'Повторить «'+overviewFilmName(films[0])+'»?':`Повторить ${count} ${overviewPlural(count,'фильм','фильма','фильмов')}?`,overviewRetryNote(state),'Повторить','ov-btn main','');
 }
 function ask(key){
  const all=resume=>({action:{kind:'background',process:'all',paused:!resume},confirm:backgroundConfirm('all','',resume)});
  const row=key==='all'?all(true):key==='stop'?all(false):overviewSwitches(state.data,state.background).find(item=>item.key===key);
  if(!row?.action||state.busy)return;
  state.pending=row.action;
  const kind=row.confirm.resume?'resume':key==='stop'?'stop':'pause';
  confirmDialog(row.confirm.title,row.confirm.text,row.confirm.button,'background-button '+({resume:'is-resume',stop:'background-stop',pause:'is-pause'})[kind],BACKGROUND_ICON[kind]);
 }
 function confirmed(){
  const action=state.pending;
  state.pending=null;el('#background-confirm').close();
  if(!action)return;
  if(action.kind==='retry')return write(()=>overviewRetry(action.films,catalogSettingsAction),'Отправляем…');
  if(action.kind==='run'){state.running=action.process;return write(async()=>{
   const answer=await post('/api/admin/background/run',{'X-IPTV-Admin-Action':'background_run'},{process:action.process}),text=overviewRunText(answer,new Date().toISOString());
   return ['started','done'].includes(answer?.outcome)?{text,fades:true}:text;
  },'Запускаем…');}
  write(async()=>{
   if(action.kind==='catalog'){
    const result=await catalogSettingsAction({action:action.action,expectedRevision:action.revision,requestId:catalogSettingsRequestId()});
    return result.evidence==='applied'?'':catalogSettingsOutcome(result,action.action).text;
   }
   const answer=await post('/api/admin/background',{'X-IPTV-Admin-Action':'background_pause'},{process:action.process,paused:action.paused});
   return answer?.outcome==='applied'?'':'Сервер не подтвердил команду. Ниже то, что записано сейчас.';
  });
 }
 function saveChannel(index){
  const channel=state.channels?.channels[index],categoryKey=el(`[data-channel-category="${index}"]`)?.value;
  if(!channel||!categoryKey)return;
  const revision=state.channels.revision;
  write(async()=>{
   const answer=await saveChannelCategory({channelId:channel.channelId,categoryKey,note:channel.ownerCategoryNote??null,expectedRevision:revision,requestId:channelsRequestId()});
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
  if(state.tab==='journal'&&!state.journal.events&&!state.journal.loading)loadJournal(false);
 }
 el('#overview-tabs').addEventListener('click',event=>{const tab=event.target.closest('[data-tab]');if(tab)show(tab.getAttribute('data-tab'));});
 root.addEventListener('click',async event=>{
  const hit=name=>event.target.closest(`[${name}]`);
  // While a write and the read that follows it are running, a re-read would overtake that read and show the switches as they were before the write.
  if(hit('data-reread'))return state.busy?undefined:load();
  if(hit('data-show')){event.preventDefault();return show(hit('data-show').getAttribute('data-show'));}
  if(hit('data-retry-all'))return askRetry(state.attention?.films||[]);
  if(hit('data-retry-film')){const film=state.attention?.films[Number(hit('data-retry-film').getAttribute('data-retry-film'))];return askRetry(film?[film]:[]);}
  if(hit('data-run'))return askRun(hit('data-run').getAttribute('data-run'));
  if(hit('data-switch'))return ask(hit('data-switch').getAttribute('data-switch'));
  if(hit('data-channel-save'))return saveChannel(Number(hit('data-channel-save').getAttribute('data-channel-save')));
  if(hit('data-monitor-test'))return write(async()=>{const answer=await post('/api/monitor/test',{},{});return answer?.sent?{text:testText(answer),fades:true}:testText(answer);});
  if(hit('data-journal-failed')){state.journal.failed=!state.journal.failed;return render();}
  if(hit('data-journal-reread'))return loadJournal(false);
  if(hit('data-journal-more'))return loadJournal(true);
  if(hit('data-mark-read')){seenWrite(state.head);state.fresh=null;return render();}
 });
 root.addEventListener('change',event=>{if(event.target.matches('[data-journal-type]')){state.journal.type=event.target.value;loadJournal(false);}});
 close.addEventListener('click',dismiss);
 el('#background-cancel').addEventListener('click',()=>{state.pending=null;el('#background-confirm').close();});
 el('#background-confirm-yes').addEventListener('click',confirmed);
 state.tab=new URLSearchParams(window.location.search).get('tab')||'todo';
 if(!OVERVIEW_TABS.some(item=>item[0]===state.tab))state.tab='todo';
 load();
}
