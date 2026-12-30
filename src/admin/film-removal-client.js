// AIR-1195 (ADR 0311): «Убрать из каталога» / «Вернуть в каталог» on the Film card, and «Убранные» under «Фильмы».
// «Панель управления» links to a card with #remove, which opens the confirmation at once. Nothing is written before the press in the confirmation.
let adminRemoveOpen=typeof location!=='undefined'&&location.hash==='#remove';
const ADMIN_REMOVED_HREF='/admin/films?removed=1';
async function adminRemovalSend(filmId,action,extra){
 try{
  const response=await fetch(ADMIN_API+'/films/'+encodeURIComponent(filmId)+'/removal',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'film_removal'},credentials:'same-origin',body:JSON.stringify({action,...extra})});
  const answer=await response.json();
  return response.ok?answer:{result:'error'};
 }catch{return {result:'error'};}
}
const adminRemovalDay=value=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid',day:'2-digit',month:'2-digit',year:'numeric'}).format(new Date(value));
const adminRemovalForm=(count,one,few,many)=>count%10===1&&count%100!==11?one:count%10>=2&&count%10<=4&&(count%100<12||count%100>14)?few:many;
const adminRemovalRating=value=>String(value).replace('.',',');
const ADMIN_REMOVAL_BLOCKS={unreadable:'не удалось прочитать твои отметки. Попробуй ещё раз позже.',sync:'идёт синхронизация Watchlist с этим фильмом. Попробуй после неё.',import:'есть незаконченный импорт архива Letterboxd с этим фильмом. Сначала заверши импорт.'};
function adminRemovalRefusal(answer){
 const has=name=>answer.reasons.includes(name),marks=[];
 if(has('rating'))marks.push(`оценка ${adminRemovalRating(answer.rating)} из 5`);
 for(const date of answer.viewings||[])marks.push(date?'просмотр '+date.split('-').reverse().join('.'):'просмотр без даты');
 if(has('watched')&&!has('viewing')&&!has('rating'))marks.push('отмечен как просмотренный');
 if(has('watchlist'))marks.push('фильм в Watchlist');
 if(has('anticipated'))marks.push('включено «Особо жду»');
 const blocks=Object.keys(ADMIN_REMOVAL_BLOCKS).filter(has).map(name=>ADMIN_REMOVAL_BLOCKS[name]);
 const parts=[];
 if(marks.length){
  const hints=['Иначе они пропали бы с сайта вместе с фильмом.'];
  if(has('rating')||has('viewing')||has('watched'))hints.push('Если отметки попали сюда по ошибке, сними их в Letterboxd и загрузи свежий архив.');
  if(has('anticipated'))hints.push('«Особо жду» сначала выключи.');
  parts.push(`<strong>Убрать нельзя: это фильм с твоими отметками.</strong><ul>${marks.map(mark=>`<li>${adminEscape(mark)}</li>`).join('')}</ul><p>${hints.join(' ')}</p>`);
 }
 for(const block of blocks)parts.push(`<p>Убрать пока нельзя: ${block}</p>`);
 return parts.join('')+'<p>Ничего не изменили.</p>';
}
function adminRemovalConfirm(found,busy){
 const people=[];
 if(found.directors)people.push(`${found.directors} ${adminRemovalForm(found.directors,'режиссёр','режиссёра','режиссёров')}`);
 if(found.actors)people.push(`${found.actors} ${adminRemovalForm(found.actors,'актёр','актёра','актёров')}`);
 const shows=found.shows===null?'сколько показов сейчас в программе, прочитать не удалось':'в программе сейчас показов: '+Number(found.shows);
 return `<div class="pc-confirm" role="group" aria-labelledby="admin-removal-title"><h4 id="admin-removal-title" tabindex="-1">Убрать «${adminEscape(found.title)}» из каталога?</h4>`
  +`<h5>Исчезнет отовсюду на сайте</h5><ul><li>из поиска и раздела «Фильмы»</li><li>из «Программы» и «Находок»; ${shows}</li><li>из фильмографий${people.length?': '+people.join(' и '):''}</li><li>из прогнозов и уведомлений</li></ul>`
  +'<h5>Останется</h5><ul><li>сама запись, её номер TMDB и история</li><li>отметка «убран»: программа, обновление сведений и импорт не заведут этот фильм заново</li></ul>'
  +'<p>Твоих оценок, просмотров и Watchlist у фильма не записано. Вернуть можно в любой момент: «Фильмы» → «Убранные».</p>'
  +`<div class="pc-actions"><button type="button" class="pc-button" data-removal-action="remove"${busy?' disabled':''}>${busy==='remove'?'Убираю…':'Убрать из каталога'}</button><button type="button" class="pc-link" data-removal-action="cancel"${busy?' disabled':''}>Отмена</button></div></div>`;
}
// `view`: {state, removedAt, found, refusal, note, failed}
function adminRemovalMarkup(view,busy){
 const note=view.note?`<p class="${view.failed?'pc-error':'pc-ok'}" role="${view.failed?'alert':'status'}">${adminEscape(view.note)}</p>`:'';
 if(view.state==='removed')return `${note}<div class="pc-check-actions"><button type="button" class="pc-button is-quiet" data-removal-action="restore"${busy?' disabled':''}>${busy==='restore'?'Возвращаю…':'Вернуть в каталог'}</button><a class="pc-link" href="${ADMIN_REMOVED_HREF}" data-return-carry>Все убранные</a></div>`;
 if(view.state!=='live')return '';
 if(view.found)return adminRemovalConfirm(view.found,busy);
 if(view.refusal)return `<div class="pc-error" role="alert" tabindex="-1">${view.refusal}</div>`;
 const cross=typeof adminIcon==='function'?adminIcon('<path d="M6 6l12 12M18 6 6 18"/>'):'';
 return `${note}<div class="pc-check-actions"><button type="button" class="fc-act is-remove" data-removal-action="preview"${busy?' disabled':''}>${cross}${busy==='preview'?'Проверяю…':'Убрать из каталога'}</button></div>`;
}
// A removed Film's card keeps its name, links and credits, and offers only the way back: every other control of the card goes.
function adminRemovalStrip(host){
 const card=host.querySelector('.pc');
 if(!card)return;
 for(const node of card.querySelectorAll('.pc > section:not([data-admin-canonical]), [data-film-check], .fc-names, .fc-under, .fc-all, [data-title-result], [data-admin-canonical] [data-admin-review-unavailable], [data-tmdb-stopped], .pc-warn, .fc-main .fc-home')){
  node.remove();
 }
}
function adminRemovalStatus(host,removedAt){
 const head=host.querySelector('.pc-head');
 if(head)head.insertAdjacentHTML('afterend',`<p class="pc-stopped" data-removal-state>Убран из каталога ${adminEscape(adminRemovalDay(removedAt))}. Нигде на сайте не показывается.</p>`);
}
function adminBindRemoval(host){
 const slot=host.querySelector&&host.querySelector('[data-film-removal]');
 if(!slot)return;
 const filmId=slot.getAttribute('data-film-removal');
 let view=null,busy=null;
 const paint=()=>{slot.innerHTML=view?adminRemovalMarkup(view,busy):'';slot.hidden=!slot.innerHTML;};
 const focus=selector=>{const node=slot.querySelector(selector);if(node&&node.focus)node.focus();};
 const press=action=>{
  if(busy)return;
  if(action==='cancel'){view={state:view.state};paint();return focus('[data-removal-action="preview"]');}
  busy=action;view={...view,note:'',failed:false};paint();
  adminRemovalSend(filmId,action).then(answer=>{
   busy=null;
   if(answer.result==='ready'){view={state:'live',found:answer};paint();return focus('#admin-removal-title');}
   if(answer.result==='refused'){view={state:'live',refusal:adminRemovalRefusal(answer)};paint();return focus('.pc-error');}
   if(answer.result==='removed'){
    view={state:'removed',note:'Убрал из каталога. Сайт и программа его больше не показывают.'};
    adminRemovalStrip(host);
    adminRemovalStatus(host,answer.removedAt||new Date().toISOString());
    // The list beside the card still holds the row that was read before the removal.
    const row=document.querySelector('#admin-results [data-admin-id="'+String(filmId).replace(/["\\]/g,'\\$&')+'"]');
    if(row)row.remove();
    if(typeof adminStuckLoad==='function')adminStuckLoad();
    paint();return focus('[data-removal-action="restore"]');
   }
   if(answer.result==='restored'){
    if(typeof adminStuckLoad==='function')adminStuckLoad();
    return adminRender().then(()=>adminNote('Вернул в каталог. Показы появятся после следующего обновления программы.'));
   }
   const words={changed:'Пока смотрели, данные фильма изменились. Ничего не изменили, попробуй ещё раз.',merged:'Этот фильм объединён с другим. Открой тот фильм.',error:'Ответ не получен: неизвестно, записано ли. Обнови страницу.'};
   view={state:view.state,note:words[answer.result]||'Не получилось. Ничего не изменили.',failed:true};paint();
  });
 };
 slot.addEventListener('click',event=>{
  const target=event.target&&event.target.closest?event.target.closest('[data-removal-action]'):null;
  if(target)press(target.getAttribute('data-removal-action'));
 });
 adminCall('/films/'+encodeURIComponent(filmId)+'/removal',{}).then(answer=>{
  if(!answer.ok||!answer.body||(answer.body.state!=='live'&&answer.body.state!=='removed'))return;
  view={state:answer.body.state};
  if(view.state==='removed'){adminRemovalStrip(host);adminRemovalStatus(host,answer.body.removedAt);}
  paint();
  if(adminRemoveOpen&&view.state==='live')press('preview');
  adminRemoveOpen=false;
 });
}

// «Убранные» (decision 14): what each removed Film holds now is read with the list. A title is not a link: the card of a removed Film is not found (decision 4).
let adminRemovedSeq=0,adminRemovedNote={text:'',failed:false},adminRestoreAsk=false;
function adminRemovedRow(item){
 const holds=[item.watchlist?'в Watchlist':'',item.rating!=null?'оценка '+adminRemovalRating(item.rating):'',item.watched?'просмотрен':''].filter(Boolean);
 const facts=['убран '+adminRemovalDay(item.removedAt),item.tmdbId?'TMDB '+item.tmdbId:'',holds.length?'хранится: '+holds.join(', '):''].filter(Boolean).join(' · ');
 return `<li><span class="pc-removed-name"><strong>${adminEscape(item.title)}${item.year?' ('+adminEscape(item.year)+')':''}</strong><small>${adminEscape(facts)}</small></span><button type="button" class="pc-button is-quiet" data-removed-restore="${adminEscape(item.filmId)}" aria-label="${adminEscape('Вернуть в каталог: '+item.title)}">Вернуть в каталог</button></li>`;
}
function adminRemovedMarkup(items){
 const bulk=(items||[]).filter(item=>item.bulk).length;
 const ask=`<div class="pc-confirm" role="group" aria-labelledby="admin-restore-title"><h4 id="admin-restore-title" tabindex="-1">Вернуть в каталог ${bulk} ${adminRemovalForm(bulk,'фильм','фильма','фильмов')}?</h4><p>Вернутся только убранные списком «Документалки и концерты». Фильмы возвращаются по одному — не закрывай страницу до конца.</p><div class="pc-actions"><button type="button" class="pc-button" data-policy="restore-run">Вернуть ${bulk}</button><button type="button" class="pc-link" data-policy="restore-cancel">Отмена</button></div></div>`;
 const batch=bulk?adminRestoreAsk?ask:`<div class="pc-batch"><span class="pc-removed-name"><strong>Документалки и концерты</strong><small>Убраны списком · сейчас в убранных: ${bulk}</small></span><button type="button" class="pc-button is-quiet" data-policy="restore-all">Вернуть все ${bulk}</button></div>`:'';
 const note=adminRemovedNote.text?`<p class="${adminRemovedNote.failed?'pc-error':'pc-ok'}" role="status">${adminEscape(adminRemovedNote.text)}</p>`:'';
 const head='<p><a class="pc-link" href="/admin/films" data-removed-back>← Все фильмы</a></p>';
 if(!items)return head+'<p class="pc-error" role="alert">Список не прочитан. Обнови страницу.</p>';
 return head+`<h2>Убранные из каталога · ${items.length}</h2>${note}${batch}`+(items.length?`<ul class="pc-removed">${items.map(adminRemovedRow).join('')}</ul>`:'<p class="pl-note">Убранных фильмов нет.</p>');
}
// The page of «Фильмы»: «Убранные» or «Документалки и концерты» instead of the catalogue when the address asks for it, else the links to them under the search.
function adminRemovedSync(state){
 const host=document.querySelector('#admin-removed'),link=document.querySelector('#admin-removed-link'),layout=document.querySelector('#admin-catalog-layout');
 if(!host||!link)return;
 const screen=state.view==='films'&&state.removed?(state.removed==='policy'?'policy':'removed'):'',seq=++adminRemovedSeq;
 host.hidden=!screen;
 if(layout)layout.hidden=Boolean(screen);
 link.hidden=Boolean(screen)||state.view!=='films'||Boolean(state.q);
 const removedLink=link.querySelector('a');
 removedLink.hidden=true;
 // A run belongs to its screen: leaving the screen stops it after the Film in flight.
 if(adminRun&&adminRun.screen!==screen){
  adminRun.stop=true;
  if(!adminRun.running)adminRun=null;
 }
 adminRestoreAsk=false;
 if(!screen){host.innerHTML='';adminRemovedNote={text:'',failed:false};adminPolicy=null;}
 if(screen&&adminRun&&adminRun.screen===screen)return adminRunPaint(host);
 if(screen==='policy')return adminPolicyLoad(host,seq);
 if(state.view!=='films'||state.q)return;
 return adminCall('/films/removed',{}).then(answer=>{
  if(seq!==adminRemovedSeq)return;
  const items=answer.ok&&Array.isArray(answer.body?.items)?answer.body.items:null;
  if(screen){adminRemovedItems=items||[];host.innerHTML=adminRemovedMarkup(items);return;}
  removedLink.hidden=!items?.length;
  if(items?.length)removedLink.textContent='Убранные · '+items.length;
 });
}

// «Документалки и концерты» (ADR 0311 amendment): review, one confirmation, then one Film per request. Nothing about the checkboxes is stored.
let adminPolicy=null,adminRun=null,adminRemovedItems=[],adminRunPause=400;
const ADMIN_POLICY_HREF='/admin/films?removed=policy';
const ADMIN_POLICY_GENRES={documentary:'документальный',music:'музыка','tv movie':'телефильм'};
const ADMIN_FILMS_FORM=count=>adminRemovalForm(count,'фильм','фильма','фильмов');
const adminPolicyBack='<p><a class="pc-link" href="/admin/films" data-removed-back>← Все фильмы</a></p>';
const adminPolicyName=item=>item.title+(item.year?' ('+item.year+')':'');
const adminPolicyCard=item=>`<a class="pc-link" href="${adminEscape(adminUrl({view:'films',kind:'film',id:item.filmId}))}" target="_blank" rel="noopener" aria-label="${adminEscape('Карточка: '+item.title)}">Карточка</a>`;
const adminPolicyRefusalWords={rating:'есть оценка',viewing:'есть просмотр',watched:'отмечен как просмотренный',watchlist:'фильм в Watchlist',anticipated:'включено «Особо жду»',sync:'идёт синхронизация Watchlist',import:'не закончен импорт архива Letterboxd',unreadable:'не удалось прочитать отметки',admitted:'снова в программе как принятый',not_listed:'больше не в списке',not_bulk:'убран по отдельности, оставлен убранным'};
function adminPolicyReason(item){
 return item.reasons.map(name=>name==='rating'&&item.rating!=null?'оценка '+adminRemovalRating(item.rating)+' из 5':adminPolicyRefusalWords[name]||'нельзя убрать').join(', ');
}
function adminPolicyRow(item,checked){
 const facts=[item.genres.map(name=>ADMIN_POLICY_GENRES[name.toLowerCase()]||name).join(', '),'TMDB '+item.tmdbId,item.returned?'уже возвращался в каталог':''].filter(Boolean).join(' · ');
 return `<li class="pc-pick"><label><input type="checkbox" data-policy-film="${adminEscape(item.filmId)}"${checked?' checked':''} aria-label="${adminEscape('Убрать: '+item.title)}"><span class="pc-removed-name"><strong>${adminEscape(adminPolicyName(item))}</strong><small>${adminEscape(facts)}</small></span></label>${adminPolicyCard(item)}</li>`;
}
const adminPolicyCount=()=>`Можно убрать: ${adminPolicy.items.length}. Отмечено: ${adminPolicy.checked.size}. Оставляешь: ${adminPolicy.items.length-adminPolicy.checked.size}.`;
const adminPolicyButton=()=>`Убрать ${adminPolicy.checked.size} ${ADMIN_FILMS_FORM(adminPolicy.checked.size)}`;
function adminPolicyMarkup(){
 if(!adminPolicy.items)return adminPolicyBack+'<p class="pc-error" role="alert">Список не прочитан. Обнови страницу.</p>';
 const count=adminPolicy.checked.size;
 if(adminPolicy.confirm)return adminPolicyBack+`<div class="pc-confirm" role="group" aria-labelledby="admin-policy-title"><h4 id="admin-policy-title" tabindex="-1">Убрать из каталога ${count} ${ADMIN_FILMS_FORM(count)}?</h4>`
  +'<h5>Исчезнут отовсюду на сайте</h5><ul><li>из поиска и раздела «Фильмы»</li><li>из фильмографий</li><li>из прогнозов и уведомлений</li></ul>'
  +'<h5>Останется</h5><ul><li>сами записи, номера TMDB и история</li><li>отметка «убран»: программа, обновление сведений и импорт не заведут эти фильмы заново</li></ul>'
  +'<p>Фильмы убираются по одному. Не закрывай страницу до конца. Если закрыть, убранные останутся убранными, а остальные — в списке. Вернуть можно всё сразу или по одному.</p>'
  +`<div class="pc-actions"><button type="button" class="pc-button" data-policy="run">${adminPolicyButton()}</button><button type="button" class="pc-link" data-policy="cancel">Отмена</button></div></div>`;
 const blocked=adminPolicy.blocked.length?`<details open><summary>Убрать нельзя: ${adminPolicy.blocked.length}</summary><ul class="pc-removed">${adminPolicy.blocked.map(item=>`<li><span class="pc-removed-name"><strong>${adminEscape(adminPolicyName(item))}</strong><small>${adminEscape(adminPolicyReason(item))}</small></span>${adminPolicyCard(item)}</li>`).join('')}</ul></details>`:'';
 const head=adminPolicyBack+'<h2>Документалки и концерты</h2><p class="pc-note">Они уже исключены из программы, но ещё есть в каталоге: в поиске, фильмографиях и прогнозах. Сними галочку у тех, что хочешь оставить. «Карточка» открывается в новой вкладке.</p>';
 if(!adminPolicy.items.length)return head+'<p class="pl-note">Убирать нечего.</p>'+blocked;
 return head+`<p class="pc-ok" role="status" data-policy-count>${adminPolicyCount()}</p><div class="pc-tools"><button type="button" class="pc-link" data-policy="all">Отметить все</button><button type="button" class="pc-link" data-policy="none">Снять все</button></div>`
  +`<ul class="pc-removed">${adminPolicy.items.map(item=>adminPolicyRow(item,adminPolicy.checked.has(item.filmId))).join('')}</ul>${blocked}`
  +`<div class="pc-bar"><button type="button" class="pc-button" data-policy="confirm"${count?'':' disabled'}>${adminPolicyButton()}</button><a class="pc-link" href="/admin/films" data-removed-back>Отмена</a></div>`;
}
function adminPolicyLoad(host,seq){
 adminPolicy=null;
 host.innerHTML=adminPolicyBack+'<p class="pl-note" role="status">Читаем…</p>';
 return adminCall('/films/policy-removal',{}).then(answer=>{
  if(seq!==adminRemovedSeq)return;
  const body=answer.ok&&answer.body?.result==='ready'?answer.body:null;
  // A Film the owner once restored is not ticked for them.
  adminPolicy=body?{items:body.items,blocked:body.blocked,checked:new Set(body.items.filter(item=>!item.returned).map(item=>item.filmId)),confirm:false}:{items:null};
  host.innerHTML=adminPolicyMarkup();
 });
}

// The run: `action` is 'remove' or 'restore'; `items` are the Films still to send. Three lost answers in a row stop it.
function adminRunMarkup(){
 const run=adminRun,removing=run.action==='remove',done=removing?'Убрано':'Возвращено',left=run.items.length-run.next;
 const count=`${done} ${run.ok} из ${run.items.length}.`;
 if(run.running)return adminPolicyBack+`<h2>${removing?'Убираю из каталога':'Возвращаю в каталог'}</h2><p class="pc-ok" role="status">${count} Пропущено: ${run.problems.length}.</p><progress max="${run.items.length}" value="${run.next}" aria-label="${done}"></progress>`
  +`<p class="pc-note">${run.current?'Сейчас: «'+adminEscape(run.current)+'». ':''}Не закрывай страницу.${removing?'':' Из программы они по-прежнему исключены: возвращается только место в каталоге.'}</p>`
  +`<button type="button" class="pc-button is-quiet" data-policy="stop"${run.stop?' disabled':''}>${run.stop?'Останавливаю…':'Остановить'}</button>`;
 const problems=run.problems.length?`<ul class="pc-removed">${run.problems.map(entry=>`<li><span class="pc-removed-name"><strong>${adminEscape(entry.item.title)}</strong><small>${adminEscape(entry.words)}</small></span>${removing?adminPolicyCard(entry.item):''}</li>`).join('')}</ul>`:'';
 const reload=`<button type="button" class="pc-button is-quiet" data-policy="reload">Открыть список заново</button>`;
 const other=removing?`<a class="pc-link" href="${ADMIN_REMOVED_HREF}">Убранные</a>`:`<a class="pc-link" href="${ADMIN_POLICY_HREF}">Документалки и концерты</a>`;
 const head=left?`<h2>Остановлено</h2><p class="pc-error" role="alert">${count} Остальные ${left} не тронуты.${run.problems.length?' Не получилось: '+run.problems.length+'.':''}</p>`
  :`<h2>${run.problems.length?'Готово, но не всё':'Готово'}</h2><p class="pc-ok" role="status">${count}</p>`;
 const resume=left?`<button type="button" class="pc-button" data-policy="continue">Продолжить с оставшимися: ${left}</button>`:'';
 return adminPolicyBack+head+problems+`<div class="pc-actions">${resume}${reload}${other}</div>`;
}
function adminRunPaint(host){host.innerHTML=adminRunMarkup();}
function adminRunProblem(action,answer){
 if(answer.result==='error')return action==='remove'?'ответ не получен: неизвестно, убран ли. Открой список заново — он покажет, как есть.':'ответ не получен: неизвестно, вернулся ли. Открой список заново — он покажет, как есть.';
 const why={changed:'данные фильма изменились',merged:'фильм объединён с другим',absent:'такого фильма больше нет',unavailable:'сейчас это действие недоступно'};
 const reason=answer.result==='refused'?adminPolicyReason({reasons:answer.reasons||[],rating:answer.rating}):why[answer.result]||'не получилось';
 return (action==='remove'?'не убран: ':'не возвращён: ')+reason;
}
const adminRunLeave=event=>{event.preventDefault();event.returnValue='';};
async function adminRunLoop(host){
 const run=adminRun;
 run.running=true;run.stop=false;
 if(typeof window!=='undefined'&&window.addEventListener)window.addEventListener('beforeunload',adminRunLeave);
 const paint=()=>{if(adminRun===run&&adminState().removed===(run.screen==='policy'?'policy':true))adminRunPaint(host);};
 let lost=0;
 while(run.next<run.items.length&&!run.stop){
  const item=run.items[run.next];
  run.current=item.title;paint();
  const answer=await adminRemovalSend(item.filmId,run.action,run.action==='restore'?{bulk:true}:{batch:run.batch});
  run.next++;
  if(answer.result===(run.action==='remove'?'removed':'restored'))run.ok++;
  else run.problems.push({item,words:adminRunProblem(run.action,answer)});
  lost=answer.result==='error'?lost+1:0;
  if(lost>=3||answer.result==='unavailable')break;
  if(run.next<run.items.length&&!run.stop)await new Promise(resolve=>setTimeout(resolve,adminRunPause));
 }
 run.running=false;run.current='';
 if(typeof window!=='undefined'&&window.removeEventListener)window.removeEventListener('beforeunload',adminRunLeave);
 // The screen was left and opened again meanwhile: it shows this run. Left for good: the run is forgotten.
 if(adminRun!==run)return;
 const screen=adminState().removed;
 if(screen===(run.screen==='policy'?'policy':true))adminRunPaint(host);else adminRun=null;
}
function adminRunStart(host,screen,action,items,batch){
 adminRun={screen,action,items,batch,next:0,ok:0,problems:[],current:'',running:false,stop:false};
 return adminRunLoop(host);
}

function adminPolicyPress(host,name){
 if(name==='stop'){if(adminRun?.running){adminRun.stop=true;adminRunPaint(host);}return;}
 if(name==='continue'){if(adminRun&&!adminRun.running)return adminRunLoop(host);return;}
 if(name==='reload'){if(adminRun?.running)return;adminRun=null;adminRemovedNote={text:'',failed:false};return adminRemovedSync(adminState());}
 if(adminRun)return;
 if(name==='restore-all'||name==='restore-cancel'){
  adminRestoreAsk=name==='restore-all';
  host.innerHTML=adminRemovedMarkup(adminRemovedItems);
  if(adminRestoreAsk)host.querySelector('#admin-restore-title')?.focus?.();
  return;
 }
 if(name==='restore-run'){
  if(!adminRestoreAsk)return;
  adminRestoreAsk=false;
  const items=adminRemovedItems.filter(item=>item.bulk).map(item=>({filmId:item.filmId,title:item.title}));
  return items.length?adminRunStart(host,'removed','restore',items,null):undefined;
 }
 if(!adminPolicy?.items)return;
 if(name==='run'){
  const items=adminPolicy.items.filter(item=>adminPolicy.checked.has(item.filmId));
  return items.length&&adminPolicy.confirm?adminRunStart(host,'policy','remove',items,crypto.randomUUID()):undefined;
 }
 if(name==='all')adminPolicy.checked=new Set(adminPolicy.items.map(item=>item.filmId));
 if(name==='none')adminPolicy.checked=new Set();
 if(name==='confirm'&&!adminPolicy.checked.size)return;
 adminPolicy.confirm=name==='confirm';
 host.innerHTML=adminPolicyMarkup();
 if(adminPolicy.confirm)host.querySelector('#admin-policy-title')?.focus?.();
}
function adminPolicyTick(host,box){
 if(!adminPolicy?.items)return;
 const id=box.getAttribute('data-policy-film');
 adminPolicy.checked=new Set(box.checked?[...adminPolicy.checked,id]:[...adminPolicy.checked].filter(other=>other!==id));
 // No repaint: the list keeps its scroll position and focus.
 const count=host.querySelector('[data-policy-count]'),button=host.querySelector('[data-policy="confirm"]');
 if(count)count.textContent=adminPolicyCount();
 if(button){button.textContent=adminPolicyButton();button.disabled=!adminPolicy.checked.size;}
}
function adminBindRemovedList(host){
 if(!host)return;
 let busy=false;
 host.addEventListener('change',event=>{
  const box=event.target&&event.target.closest?event.target.closest('[data-policy-film]'):null;
  if(box)adminPolicyTick(host,box);
 });
 host.addEventListener('click',event=>{
  const target=event.target&&event.target.closest?event.target:null;
  if(!target)return;
  const back=target.closest('[data-removed-back]'),button=target.closest('[data-removed-restore]'),policy=target.closest('[data-policy]');
  if(back){event.preventDefault();adminWrite({view:'films',q:'',kind:'film',id:'',sort:''},'push');return adminRender();}
  if(policy)return adminPolicyPress(host,policy.getAttribute('data-policy'));
  if(!button||busy)return;
  busy=true;button.disabled=true;button.textContent='Возвращаю…';
  const name=button.getAttribute('aria-label').replace('Вернуть в каталог: ','');
  adminRemovalSend(button.getAttribute('data-removed-restore'),'restore').then(answer=>{
   busy=false;
   adminRemovedNote=answer.result==='restored'?{text:`Вернул «${name}» в каталог. Показы появятся после следующего обновления программы.`,failed:false}
    :{text:answer.result==='error'?'Ответ не получен: неизвестно, вернулся ли фильм. Проверь список.':'Не получилось вернуть. Ничего не изменили.',failed:true};
   return adminRemovedSync(adminState());
  });
 });
}
