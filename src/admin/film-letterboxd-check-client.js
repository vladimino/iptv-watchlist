// AIR-1121 (ADR 0300): «Это не тот фильм» on the Film card. The card reads whether there is anything to check; only a press asks the server to open Letterboxd. The browser session is the only authorization.
async function adminFilmCheckSend(filmId,action){
 try{
  const response=await fetch(ADMIN_API+'/films/'+encodeURIComponent(filmId)+'/letterboxd-check',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'film_letterboxd_check'},credentials:'same-origin',body:JSON.stringify({action})});
  const body=await response.json();
  return response.ok?body:{result:'error',reason:body&&body.error||null};
 }catch{return {result:'error',reason:'network'};}
}
const ADMIN_FILM_CHECK_UNCHANGED={
 page_unclear:'Страница Letterboxd не называет фильм однозначно. Ничего не изменили.',
 page_missing:'Такой страницы на Letterboxd нет. Ничего не изменили.',
 not_in_catalog:'Letterboxd указывает на фильм или сериал, которого нет в каталоге, и добавить его не получилось. Ничего не изменили.',
 target_has_code:'Letterboxd указывает на фильм, к которому уже привязана другая запись Letterboxd. Ничего не изменили.',
};
const adminStars=rating=>'★'.repeat(Math.floor(rating))+(rating%1?'½':'');
// What moved, in the words of the card: the rating only when it really is the right Film's now, else the views; a code without marks moves alone.
function adminFilmCheckMoved(moved){
 if(moved&&moved.rating!=null&&moved.kept==null)return 'Твоя оценка '+adminStars(moved.rating)+(moved.watched||moved.viewings?' и просмотр':'')+' теперь у фильма';
 if(moved&&(moved.watched||moved.viewings))return 'Твой просмотр теперь у фильма';
 return 'Запись Letterboxd теперь у фильма';
}
// Both Films had a rating: which one stayed. The other is kept and «Вернуть как было» returns it.
function adminFilmCheckConflict(moved){
 // A moved removal has no stars to name.
 if(moved&&moved.kept!=null&&moved.rating==null)return ` У него уже есть более новая оценка ${adminStars(moved.kept)} — она осталась.`;
 if(moved&&moved.replaced!=null&&moved.rating==null)return ` Его более старую оценку ${adminStars(moved.replaced)} отложили, потому что позже оценку сняли: «Вернуть как было» вернёт её.`;
 if(moved&&moved.kept!=null)return ` У него уже есть более новая оценка ${adminStars(moved.kept)} — она осталась. Оценку ${adminStars(moved.rating)} сохранили: «Вернуть как было» вернёт её.`;
 if(moved&&moved.replaced!=null)return ` Его прежнюю, более старую оценку ${adminStars(moved.replaced)} отложили: «Вернуть как было» вернёт её.`;
 return '';
}
// `view` is the read of the card or the answer of a press.
function adminFilmCheckMarkup(view,busy){
 const button=(action,label,quiet)=>`<button type="button" class="pc-button${quiet?' is-quiet':''}" data-film-check-action="${action}"${busy?' disabled':''}>${busy===action?(action==='undo'?'Возвращаю…':'Проверяю на Letterboxd…'):label}</button>`;
 if(view.state==='moved'){
  const to=view.to;
  const problem=view.result==='error'?'<p class="pc-error" role="alert">Не получилось. Попробуй ещё раз.</p>':view.reason?`<p class="pc-error" role="alert">${adminEscape(ADMIN_FILM_CHECK_UNCHANGED[view.reason]||'Вернуть не получилось. Ничего не изменили.')}</p>`:'';
  return `<p class="pc-ok" role="status">Исправили. ${adminFilmCheckMoved(view.moved)} «${adminEscape(to.title)}»${to.year?' ('+adminEscape(to.year)+')':''}.${adminFilmCheckConflict(view.moved)}</p><div class="pc-check-actions">${button('open','Открыть')}${button('undo','Вернуть как было',true)}</div>${problem}`;
 }
 if(view.state!=='available')return '';
 let answer='';
 if(view.result==='correct')answer='<p class="pc-ok" role="status">Проверили: фильм тот.</p>';
 else if(view.result==='restored')answer='<p class="pc-ok" role="status">Вернули как было.</p>';
 else if(view.result==='error')answer=`<p class="pc-error" role="alert">${view.reason==='changed_meanwhile'?'Пока проверяли, данные фильма изменились. Нажми ещё раз.':'Не получилось проверить. Попробуй позже.'}</p>`;
 else if(view.result==='unavailable')answer=`<p class="pc-error" role="alert">${adminEscape(ADMIN_FILM_CHECK_UNCHANGED[view.reason]||'Не удалось открыть Letterboxd. Попробуй позже.')}</p>`;
 const loupe=typeof adminIcon==='function'?adminIcon('<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>'):'';
 return `<div class="pc-check-actions"><button type="button" class="fc-act is-wrong" data-film-check-action="check"${busy?' disabled':''}>${loupe}${busy==='check'?'Проверяю на Letterboxd…':'Это не тот фильм'}</button></div>${answer}`;
}
function adminBindFilmCheck(host){
 const slot=host.querySelector&&host.querySelector('[data-film-check]');
 if(!slot)return;
 const filmId=slot.getAttribute('data-film-check');
 let view=null,busy=null;
 const paint=()=>{slot.innerHTML=view?adminFilmCheckMarkup(view,busy):'';slot.hidden=!slot.innerHTML;};
 slot.addEventListener('click',event=>{
  const target=event.target&&event.target.closest?event.target.closest('[data-film-check-action]'):null;
  if(!target||busy)return;
  const action=target.getAttribute('data-film-check-action');
  if(action==='open')return void adminOpenFilm(view.to.filmId);
  busy=action;paint();
  adminFilmCheckSend(filmId,action).then(answer=>{
   busy=null;
   // A refusal or a failure keeps what the card showed and says why.
   if(answer.result==='fixed')view=answer;
   else if(answer.result==='restored')view=answer;
   else view={...view,result:answer.result,reason:answer.reason};
   paint();
  });
 });
 adminCall('/films/'+encodeURIComponent(filmId)+'/letterboxd-check',{}).then(answer=>{
  if(!answer.ok||!answer.body)return;
  view=answer.body;paint();
 });
}
