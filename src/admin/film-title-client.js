// The Russian title of a Film on «Фильмы»: the one write of the section, and the queue «Нет названия по-русски» (AIR-1111, ADR 0296). The page builds the command.
// A network failure is `error: 'network'` so the page can repeat the same requestId. No credential is attached;
// the browser session is the only authorization.
async function adminSaveFilmTitle(storedId,body){
 let response;
 try{response=await fetch(ADMIN_API+'/films/'+encodeURIComponent(storedId)+'/title-review',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'film_title_review'},credentials:'same-origin',body:JSON.stringify(body)});}
 catch{return {ok:false,status:0,error:'network',body:null};}
 let payload=null;
 try{payload=await response.json();}catch{payload=null;}
 const reason=payload&&(payload.reason||payload.error)||null;
 return {ok:response.ok&&!!(payload&&payload.ok),status:response.status,error:reason,body:payload};
}

// The queue reads the published programme (the default population). A film whose TMDB or Letterboxd link is unsettled has no title fact and is not in it.
const ADMIN_TITLE_QUEUE_PAGES=20;
async function adminReadTitleQueue(){
 const items=[];let cursor=null;
 for(let page=0;page<ADMIN_TITLE_QUEUE_PAGES;page++){
  const answer=await adminCall('/films',{queue:'localization-missing',limit:ADMIN_PAGE_LIMIT,cursor});
  if(!answer.ok||!answer.body||!Array.isArray(answer.body.items)||answer.body.unavailable)return {state:'error'};
  items.push(...answer.body.items.filter(item=>item&&item.filmId));
  cursor=answer.body.nextCursor||null;
  if(!cursor)return {state:'ready',items,more:false};
 }
 return {state:'ready',items,more:true};
}

// Drafts, row messages and commands of an unknown outcome live here, so a re-read of the queue keeps them. `saved` stays until the section is left.
const adminTitleQueue={seq:0,view:null,drafts:new Map(),notes:new Map(),pending:new Map(),busy:new Set(),cards:new Map(),saved:'',pendingRead:null};

function adminTitleQueueHost(){const host=document.querySelector('#admin-title-queue');return host&&'innerHTML' in host?host:null;}
// The queue belongs to «Фильмы» without a search; on a narrow screen an open card takes its place.
function adminPlaceTitleQueue(cardFocus){
 const host=adminTitleQueueHost();if(!host)return;
 const state=adminLive.state;
 host.hidden=!state||state.view!=='films'||!!state.q||cardFocus||!adminTitleQueue.view;
}

function adminRenderTitleQueue(state){
 if(!adminTitleQueueHost())return null;
 if(state.view!=='films'||state.q){adminTitleQueue.saved='';adminPlaceTitleQueue(false);return null;}
 const seq=++adminTitleQueue.seq;
 const pending=adminReadTitleQueue().then(view=>{
  if(seq!==adminTitleQueue.seq)return view;
  adminTitleQueue.view=view;
  adminPaintTitleQueue();
  return view;
 });
 adminTitleQueue.pendingRead=pending;
 return pending;
}

function adminTitleQueueRow(item){
 const id=item.filmId,name=item.originalTitle||item.epgTitle||'без названия';
 const card=adminTitleQueue.cards.get(id);
 const poster=card&&card.poster?`<img src="${adminEscape(card.poster)}" alt="" width="56" height="84" loading="lazy" referrerpolicy="no-referrer">`:'';
 const state=adminLive.state||adminState();
 return `<li class="title-queue-row"><span class="title-queue-poster" data-title-poster="${adminEscape(id)}">${poster}</span><div class="title-queue-body"><a class="title-queue-name" href="${adminEscape(adminUrl({...state,kind:'film',id}))}" data-admin-kind="film" data-admin-id="${adminEscape(id)}">${adminEscape(name)}</a>${item.year?`<span class="title-queue-year">${adminEscape(item.year)}</span>`:''}<form data-title-queue="${adminEscape(id)}"><input type="text" maxlength="200" autocomplete="off" aria-label="${adminEscape('Название по-русски: '+name)}" placeholder="Название по-русски" value="${adminEscape(adminTitleQueue.drafts.get(id)||'')}"><button type="submit"${adminTitleQueue.busy.has(id)?' disabled':''}>Сохранить</button></form><p class="title-queue-note" role="status">${adminEscape(adminTitleQueue.notes.get(id)||'')}</p></div></li>`;
}

function adminPaintTitleQueue(){
 const host=adminTitleQueueHost(),view=adminTitleQueue.view;
 if(!host||!view)return;
 const active=document.activeElement,form=active&&active.closest?active.closest('[data-title-queue]'):null;
 const focused=form?form.getAttribute('data-title-queue'):null,button=focused&&active.type==='submit';
 const saved=adminTitleQueue.saved?`<p class="title-queue-saved" role="status">${adminEscape(adminTitleQueue.saved)}</p>`:'';
 let body,count='';
 if(view.state==='error')body='<p class="admin-state admin-state-error" role="alert">Не удалось прочитать список. Это не значит, что он пуст.</p><button type="button" data-title-queue-retry>Прочитать ещё раз</button>';
 else if(!view.items.length)body='<p class="muted">У всех фильмов программы есть название по-русски.</p>';
 else{count=` <small>${view.items.length}${view.more?'+':''}</small>`;body=`<ul>${view.items.map(adminTitleQueueRow).join('')}</ul>`;}
 host.innerHTML=`<h2 id="admin-title-queue-heading">Нет названия по-русски${count}</h2>${saved}${body}`;
 adminPlaceCatalog();
 if(focused){
  const next=[...host.querySelectorAll('[data-title-queue]')].find(node=>node.getAttribute('data-title-queue')===focused);
  const control=next&&next.querySelector(button?'button':'input');
  if(control)control.focus();
 }
 if(view.state==='ready')for(const item of view.items)adminTitleQueuePoster(item.filmId);
}

// The poster is the one the film card shows. A row without it stays usable.
function adminTitleQueuePoster(filmId){
 if(adminTitleQueue.cards.has(filmId))return;
 adminTitleQueue.cards.set(filmId,{poster:null});
 adminCall('/film-id/'+encodeURIComponent(filmId)).then(answer=>{
  const poster=answer.ok&&answer.body&&answer.body.verdict&&answer.body.verdict.sections&&answer.body.verdict.sections.metadata&&answer.body.verdict.sections.metadata.poster;
  if(typeof poster!=='string'||!poster.startsWith('https://'))return;
  adminTitleQueue.cards.set(filmId,{poster});
  const host=adminTitleQueueHost();
  const slot=host&&host.querySelectorAll?[...host.querySelectorAll('[data-title-poster]')].find(node=>node.getAttribute('data-title-poster')===filmId):null;
  if(slot)slot.innerHTML=`<img src="${adminEscape(poster)}" alt="" width="56" height="84" loading="lazy" referrerpolicy="no-referrer">`;
 });
}

function adminTitleQueueNote(filmId,text){adminTitleQueue.notes.set(filmId,text);adminPaintTitleQueue();}

// One press, one preferred title. The versions come from the film card read just before the write; a command of unknown outcome is sent again as it is.
async function adminTitleQueueSave(filmId){
 if(adminTitleQueue.busy.has(filmId))return;
 const value=(adminTitleQueue.drafts.get(filmId)||'').replace(/\s+/g,' ').trim();
 if(!value){adminTitleQueueNote(filmId,'Введите название по-русски.');return;}
 adminTitleQueue.busy.add(filmId);
 const done=text=>{adminTitleQueue.busy.delete(filmId);adminTitleQueueNote(filmId,text);};
 adminTitleQueueNote(filmId,'Записываем…');
 let held=adminTitleQueue.pending.get(filmId);
 if(!held||held.command.value!==value){
  const card=await adminCall('/film-id/'+encodeURIComponent(filmId));
  const review=card.body&&card.body.review;
  if(!card.ok||!review||review.state==='unavailable')return done('Не удалось прочитать карточку фильма. Название не записано, повторите позже.');
  const item=review.state==='member'?review.item:null;
  if(!item||!item.storedId||!item.titleReview||!item.titleReview.version)return done('Сейчас изменить название этого фильма нельзя. Название не изменено.');
  const current=adminFilmCurrentTitle(item.titleReview);
  if(current&&current!==value)return done('У фильма уже есть название «'+current+'». Чтобы изменить его, откройте карточку.');
  held={storedId:item.storedId,command:{filmId:item.titleReview.filmId,requestId:adminTitleRequestId(),mode:'manual',value,expectedVersion:item.titleReview.version,effect:'promote'}};
  adminTitleQueue.pending.set(filmId,held);
 }
 const response=await adminSaveFilmTitle(held.storedId,held.command);
 if(!response.ok){
  if(adminTitleUnknown(response))return done(response.error==='network'?'Нет ответа от сервера. Нажмите «Сохранить» ещё раз: это будет та же запись, без второй правки.':ADMIN_TITLE_UNKNOWN_TEXT);
  adminTitleQueue.pending.delete(filmId);
  return done(adminTitleRefusalText(response.error));
 }
 for(const map of [adminTitleQueue.pending,adminTitleQueue.drafts,adminTitleQueue.notes])map.delete(filmId);
 adminTitleQueue.busy.delete(filmId);
 adminTitleQueue.saved='Сохранено: «'+value+'».';
 if(adminTitleQueue.view&&adminTitleQueue.view.items)adminTitleQueue.view={...adminTitleQueue.view,items:adminTitleQueue.view.items.filter(item=>item.filmId!==filmId)};
 adminPaintTitleQueue();
 // The results, the open card and the queue are read again, so the new title shows everywhere on the page.
 return onAdminRefresh();
}

function adminBindTitleQueue(){
 const host=adminTitleQueueHost();if(!host||!host.addEventListener)return;
 const idOf=target=>{const form=target&&target.closest?target.closest('[data-title-queue]'):null;return form?form.getAttribute('data-title-queue'):null;};
 host.addEventListener('input',event=>{const id=idOf(event.target);if(!id)return;adminTitleQueue.drafts.set(id,event.target.value);adminTitleQueue.notes.delete(id);});
 host.addEventListener('submit',event=>{const id=idOf(event.target);if(!id)return;event.preventDefault();adminTitleQueueSave(id);});
 host.addEventListener('click',event=>{
  if(event.target.closest&&event.target.closest('[data-title-queue-retry]'))return void adminRenderTitleQueue(adminLive.state||adminState());
  if(event.target.closest&&event.target.closest('[data-admin-id]'))onAdminResult(event);
 });
}
