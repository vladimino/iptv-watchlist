// AIR-1190 (ADR 0305): «Указать другой TMDB ID» on the card of a Film whose enrichment stopped because TMDB does not find its record. The card reads the state; «Найти» and «Заменить ID» are the owner's presses.
// «Панель управления» links here with #tmdb, which opens the field at once.
let adminTmdbOpen=typeof location!=='undefined'&&location.hash==='#tmdb';
async function adminTmdbSend(filmId,body){
 try{
  const response=await fetch(ADMIN_API+'/films/'+encodeURIComponent(filmId)+'/tmdb-replace',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'film_tmdb_replace'},credentials:'same-origin',body:JSON.stringify(body)});
  const answer=await response.json();
  return response.ok?answer:{result:'error'};
 }catch{return {result:'error'};}
}
const ADMIN_TMDB_WHY={claims_not_single:'у фильма записано несколько ID TMDB.',canonical_identity_differs:'фильм опирается на другую запись.',owner_retirement:'по этому фильму есть твоё решение о выводе записи из каталога.',rated_admission_differs:'в записи о приёме фильма из Letterboxd стоит другой ID.',import_in_progress:'есть незаконченный импорт архива Letterboxd с этим фильмом. Сначала заверши импорт.'};
function adminTmdbRefusal(answer){
 const unchanged=' Ничего не изменили.';
 switch(answer.reason){
  case 'bad_input':return 'Это не ссылка на фильм TMDB и не ID.';
  case 'series':return 'Это сериал, а не фильм. Заменить можно только на фильм.'+unchanged;
  case 'same_id':return 'Это тот же ID.';
  case 'taken':return `Эта запись TMDB уже у другого фильма: <a class="pc-link" href="/admin/films?id=${encodeURIComponent(answer.other.filmId)}">«${adminEscape(answer.other.title)}»${answer.other.year?' ('+adminEscape(answer.other.year)+')':''}</a>. Объединить два фильма здесь нельзя.`+unchanged;
  case 'removed_id':return 'Этот ID раньше был удалён или убран из каталога.'+unchanged;
  case 'not_found':return `TMDB не находит фильм с ID ${adminEscape(answer.to)}. Проверь номер или вставь ссылку.`+unchanged;
  case 'tmdb_unavailable':return 'TMDB сейчас не отвечает, попробуй позже.'+unchanged;
  case 'changed':return 'Пока смотрели, данные фильма изменились. Найди ещё раз.'+unchanged;
  case 'unavailable_for_film':return 'У этого фильма замена недоступна: '+(ADMIN_TMDB_WHY[answer.why]||'причина не названа.');
  default:return 'Не получилось. Попробуй ещё раз.';
 }
}
// What the automatic check would have said, as a warning only.
function adminTmdbWarning(match){
 const names={title:['Название','название'],year:['Год','год'],director:['Режиссёр','режиссёра']},of=value=>Object.keys(names).filter(key=>match[key]===value);
 const differs=of('differs'),unknown=of('unknown');
 const list=items=>items.length<2?items[0]:items.slice(0,-1).join(', ')+' и '+items[items.length-1];
 const rest=unknown.length?list(unknown.map(key=>names[key][1])):'';
 if(differs.length){
  const what=list(differs.map((key,index)=>names[key][index?1:0]));
  return `${what} ${differs.length>1?'не совпадают с нашими':'не совпадает с нашим'}${rest?', а '+rest+' сравнить не с чем':''}. Открой запись в TMDB и проверь, что это тот же фильм.`;
 }
 return unknown.length===3?'Сравнить не с чем. Открой запись в TMDB и проверь, что это тот же фильм.':'';
}
function adminTmdbSide(label,film,id,rows){
 const poster=film.poster?`<img src="${adminEscape(film.poster)}" alt="">`:'<div class="pc-nophoto">нет постера</div>';
 return `<div class="pc-side"><span>${label}</span>${poster}<strong>${adminEscape(film.title||'без названия')}</strong><span>TMDB ${adminEscape(id)}</span><ul>${rows.map(([name,value])=>`<li><span>${name}</span><br>${value}</li>`).join('')}</ul></div>`;
}
function adminTmdbCountries(codes){
 const name=code=>{try{return new Intl.DisplayNames(['ru'],{type:'region'}).of(code)||code;}catch{return code;}};
 return codes&&codes.length?adminEscape(codes.map(name).join(', ')):'неизвестна';
}
function adminTmdbConfirm(found,busy){
 const or=(value,none)=>value?adminEscape(value):none,people=list=>list.length?adminEscape(list.join(', ')):'неизвестен';
 const before=found.current,after=found.found,warning=adminTmdbWarning(found.match);
 return `<div class="pc-confirm"><h4>Заменить TMDB ID ${adminEscape(found.from)} на ${adminEscape(found.to)}?</h4><div class="pc-sides">${
  adminTmdbSide('Сейчас',before,found.from,[['Оригинальное название',or(before.original,'неизвестно')],['Год',or(before.year,'неизвестен')],['Режиссёр',people(before.directors)],['Страна',adminTmdbCountries(before.countries)],['В TMDB','запись не найдена']])}${
  adminTmdbSide('Найдено в TMDB',after,found.to,[['Оригинальное название',or(after.original,'неизвестно')],['Год · длительность',or(after.year,'неизвестен')+(after.runtime?' · '+adminEscape(after.runtime)+' мин':'')],['Режиссёр',people(after.directors)],['Страна',adminTmdbCountries(after.countries)],['В TMDB',`<a class="pc-link" href="https://www.themoviedb.org/movie/${encodeURIComponent(found.to)}" target="_blank" rel="noopener noreferrer">открыть запись ↗</a>`]])
 }</div>${warning?`<p class="pc-warn">${adminEscape(warning)}</p>`:''}${found.ownerHeld?'<p class="pc-warn">Этот фильм раньше был подтверждён тобой вручную: новый выбор заменит подтверждённый ID.</p>':''}<p>Оценки, просмотры и история останутся у этого фильма. Постер и остальные сведения обновятся из новой записи. Старый ID сохранится как удалённый.</p><p>Отменить замену кнопкой будет нельзя.</p><div class="pc-actions"><button type="button" class="pc-button" data-tmdb-action="replace"${busy?' disabled':''}>${busy==='replace'?'Заменяю…':'Заменить ID'}</button><button type="button" class="pc-link" data-tmdb-action="again"${busy?' disabled':''}>Другой ID</button></div></div>`;
}
// `view`: {state, tmdbId, open, input, found, refusal, done}
function adminTmdbMarkup(view,busy){
 if(view.done)return `<p class="pc-ok" role="status">ID заменён: ${adminEscape(view.done.from)} → ${adminEscape(view.done.to)}. ${view.done.paused?'Замена записана, сведения обновятся после снятия паузы.':'Сведения обновятся при следующем обновлении метаданных.'}</p>`;
 if(view.state==='blocked')return `<p class="pc-check-note">${adminTmdbRefusal({reason:'unavailable_for_film',why:view.reason})}</p>`;
 if(view.state!=='stopped')return '';
 if(view.found)return adminTmdbConfirm(view.found,busy)+(view.refusal?`<div class="pc-error" role="alert">${view.refusal}</div>`:'');
 if(!view.open)return '<div class="pc-check-actions"><button type="button" class="pc-button is-quiet" data-tmdb-action="open">Указать другой TMDB ID</button><span class="pc-check-note">Если у фильма в TMDB теперь другая запись.</span></div>';
 return `<form data-tmdb-form><h3><label for="admin-tmdb-input">Другой TMDB ID</label></h3><div class="pc-field"><input class="pc-input" id="admin-tmdb-input" type="text" maxlength="300" autocomplete="off" enterkeyhint="search" placeholder="ID или ссылка TMDB" value="${adminEscape(view.input||'')}"${busy?' disabled':''}><button type="submit" class="pc-button"${busy?' disabled':''}>${busy==='preview'?'Ищу…':'Найти'}</button></div></form>${view.refusal?`<div class="pc-error" role="alert">${view.refusal}</div>`:''}`;
}
function adminBindTmdbReplace(host){
 const slot=host.querySelector&&host.querySelector('[data-tmdb-replace]');
 if(!slot)return;
 const filmId=slot.getAttribute('data-tmdb-replace');
 let view=null,busy=null;
 const paint=()=>{slot.innerHTML=view?adminTmdbMarkup(view,busy):'';slot.hidden=!slot.innerHTML;};
 const focus=()=>{const field=slot.querySelector('#admin-tmdb-input');if(field&&field.focus)field.focus();};
 slot.addEventListener('submit',event=>{
  event.preventDefault();
  const field=slot.querySelector('#admin-tmdb-input'),input=field?field.value.trim():'';
  if(busy||!input)return;
  busy='preview';view={...view,input,refusal:''};paint();
  adminTmdbSend(filmId,{action:'preview',input}).then(answer=>{
   busy=null;
   view=answer.result==='found'?{...view,found:answer}:{...view,refusal:adminTmdbRefusal(answer)};
   paint();
  });
 });
 slot.addEventListener('click',event=>{
  const target=event.target&&event.target.closest?event.target.closest('[data-tmdb-action]'):null;
  if(!target||busy)return;
  const action=target.getAttribute('data-tmdb-action');
  if(action==='open'||action==='again'){view={...view,open:true,found:null,refusal:''};paint();return focus();}
  if(action!=='replace'||!view.found)return;
  const {from,to,revision}=view.found;
  busy='replace';paint();
  adminTmdbSend(filmId,{action:'replace',from,to,revision}).then(answer=>{
   busy=null;
   if(answer.result==='replaced'){
    view={...view,done:answer,found:null};
    const note=host.querySelector('[data-tmdb-stopped]');
    if(note)note.remove();
   }
   // no answer: the write may have happened, so it is not called refused and the button is not offered again
   else if(answer.result==='error')view={...view,found:null,refusal:'Ответ не получен: неизвестно, записана ли замена. Обнови страницу.'};
   else view={...view,found:null,refusal:adminTmdbRefusal(answer)};
   paint();
  });
 });
 adminCall('/films/'+encodeURIComponent(filmId)+'/tmdb-replace',{}).then(answer=>{
  if(!answer.ok||!answer.body||answer.body.state==='none')return;
  view={...answer.body,open:adminTmdbOpen};
  const head=host.querySelector('.pc-head');
  if(head)head.insertAdjacentHTML('afterend',`<p class="pc-stopped" data-tmdb-stopped>Сведения не обновляются: TMDB не находит запись ${adminEscape(view.tmdbId)} (${adminEscape(view.failures)} ${adminTmdbPlural(view.failures)} подряд).</p>`);
  paint();
  if(adminTmdbOpen&&view.state==='stopped')focus();
  adminTmdbOpen=false;
 });
}
const adminTmdbPlural=count=>count%10===1&&count%100!==11?'неудача':count%10>=2&&count%10<=4&&(count%100<12||count%100>14)?'неудачи':'неудач';
