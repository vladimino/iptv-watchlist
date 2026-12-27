// AIR-1195 (ADR 0311): «Убрать из каталога» / «Вернуть в каталог» on the Film card, and «Убранные» under «Фильмы».
// «Панель управления» links to a card with #remove, which opens the confirmation at once. Nothing is written before the press in the confirmation.
let adminRemoveOpen=typeof location!=='undefined'&&location.hash==='#remove';
const ADMIN_REMOVED_HREF='/admin/films?removed=1';
async function adminRemovalSend(filmId,action){
 try{
  const response=await fetch(ADMIN_API+'/films/'+encodeURIComponent(filmId)+'/removal',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'film_removal'},credentials:'same-origin',body:JSON.stringify({action})});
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
  if(has('rating')||has('viewing')||has('watched'))hints.push('Если отметки попали сюда по ошибке, перенеси их кнопкой «Это не тот фильм».');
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
 return `${note}<div class="pc-check-actions"><button type="button" class="pc-button is-quiet" data-removal-action="preview"${busy?' disabled':''}>${busy==='preview'?'Проверяю…':'Убрать из каталога'}</button></div><p class="pc-check-note">Если это не фильм или мусорная запись. Потом можно вернуть.</p>`;
}
// A removed Film's card keeps its name, links and credits, and offers only the way back: every other control of the card goes.
function adminRemovalStrip(host){
 const card=host.querySelector('.pc');
 if(!card)return;
 for(const node of card.querySelectorAll('.pc > section:not([data-film-removal]), .pc > details, [data-admin-canonical] > *:not(.pc-head):not(.pc-credits), [data-tmdb-stopped], .pc-warn')){
  if(!node.matches('[data-admin-canonical]'))node.remove();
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
    paint();return focus('[data-removal-action="restore"]');
   }
   if(answer.result==='restored'){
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
let adminRemovedSeq=0,adminRemovedNote={text:'',failed:false};
function adminRemovedRow(item){
 const holds=[item.watchlist?'в Watchlist':'',item.rating!=null?'оценка '+adminRemovalRating(item.rating):'',item.watched?'просмотрен':''].filter(Boolean);
 const facts=['убран '+adminRemovalDay(item.removedAt),item.tmdbId?'TMDB '+item.tmdbId:'',holds.length?'хранится: '+holds.join(', '):''].filter(Boolean).join(' · ');
 return `<li><span class="pc-removed-name"><strong>${adminEscape(item.title)}${item.year?' ('+adminEscape(item.year)+')':''}</strong><small>${adminEscape(facts)}</small></span><button type="button" class="pc-button is-quiet" data-removed-restore="${adminEscape(item.filmId)}" aria-label="${adminEscape('Вернуть в каталог: '+item.title)}">Вернуть в каталог</button></li>`;
}
function adminRemovedMarkup(items){
 const note=adminRemovedNote.text?`<p class="${adminRemovedNote.failed?'pc-error':'pc-ok'}" role="status">${adminEscape(adminRemovedNote.text)}</p>`:'';
 const head='<p><a class="pc-link" href="/admin/films" data-removed-back>← Все фильмы</a></p>';
 if(!items)return head+'<p class="pc-error" role="alert">Список не прочитан. Обнови страницу.</p>';
 return head+`<h2>Убранные из каталога · ${items.length}</h2>${note}`+(items.length?`<ul class="pc-removed">${items.map(adminRemovedRow).join('')}</ul>`:'<p class="pl-note">Убранных фильмов нет.</p>');
}
// The page of «Фильмы»: «Убранные» instead of the catalogue when the address asks for it, else the link to it under the search while there is something to show.
function adminRemovedSync(state){
 const host=document.querySelector('#admin-removed'),link=document.querySelector('#admin-removed-link'),layout=document.querySelector('#admin-catalog-layout');
 if(!host||!link)return;
 const open=state.view==='films'&&state.removed===true,seq=++adminRemovedSeq;
 host.hidden=!open;
 if(layout)layout.hidden=open;
 link.hidden=true;
 if(!open){host.innerHTML='';adminRemovedNote={text:'',failed:false};}
 if(state.view!=='films'||state.q)return;
 return adminCall('/films/removed',{}).then(answer=>{
  if(seq!==adminRemovedSeq)return;
  const items=answer.ok&&Array.isArray(answer.body?.items)?answer.body.items:null;
  if(open){host.innerHTML=adminRemovedMarkup(items);return;}
  link.hidden=!items?.length;
  if(items?.length)link.querySelector('a').textContent='Убранные · '+items.length;
 });
}
function adminBindRemovedList(host){
 if(!host)return;
 let busy=false;
 host.addEventListener('click',event=>{
  const target=event.target&&event.target.closest?event.target:null;
  if(!target)return;
  const back=target.closest('[data-removed-back]'),button=target.closest('[data-removed-restore]');
  if(back){event.preventDefault();adminWrite({view:'films',q:'',kind:'film',id:'',sort:''},'push');return adminRender();}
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
