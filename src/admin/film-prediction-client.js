// AIR-1298: «Прогноз» on the Film card and «Прогноз застрял» on «Фильмы». «Вернуть в очередь» is the one write; the browser session is the only authorization.
const ADMIN_PREDICTION_REASONS={
 thin_facts:['мало сведений о фильме, модели не на что опереться','мало сведений о фильме'],
 bad_format:['модель ответила не по форме'],
 rejected:['ответ не прошёл проверку'],
 not_saved:['не удалось сохранить результат'],
 unknown:['причина не записана'],
};
const adminPredictionReason=(code,short)=>{const text=ADMIN_PREDICTION_REASONS[code]||ADMIN_PREDICTION_REASONS.unknown;return short&&text[1]||text[0];};
const adminPredictionDay=value=>value?new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid',day:'numeric',month:'long'}).format(new Date(value)):'';
const adminPredictionTries=count=>count%10===1&&count%100!==11?'попытки':'попыток';
async function adminRequeueSend(filmId,failure){
 try{
  const response=await fetch(ADMIN_API+'/films/'+encodeURIComponent(filmId)+'/prediction',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'prediction_requeue'},credentials:'same-origin',
   body:JSON.stringify({action:'requeue',requestId:crypto.randomUUID(),attempts:failure.attempts,version:failure.version})});
  const answer=await response.json();
  return response.ok?answer:{result:'error'};
 }catch{return {result:'error'};}
}
// `view` is the read of the card, or {done, queued} after a press; `note` words what the card read after a press that did not answer «requeued».
function adminPredictionMarkup(view,busy,note){
 const block=html=>`<b>Прогноз</b>${html}`;
 if(view.done)return block(`<p role="status">${view.queued?'Вернули в очередь.':'Счётчик попыток обнулён.'}</p>`);
 const said=note?`<p${view.state==='ready'&&!view.failure?.stuck?' role="status"':' class="pc-error" role="alert"'}>${note}</p>`:'';
 if(view.state==='unavailable')return block('<p>Сейчас недоступен.</p>'+said);
 if(view.state!=='ready')return '';
 const {prediction,failure,queued}=view,lines=[];
 if(prediction&&typeof prediction.rating==='number')lines.push(`<p>${String(prediction.rating).replace('.',',')} ★${prediction.generatedAt?' · посчитан '+adminPredictionDay(prediction.generatedAt):''}</p>`);
 if(failure){
  const text=failure.stuck?`Застрял после ${Number(failure.attempts)} ${adminPredictionTries(failure.attempts)}, последняя — ${adminPredictionDay(failure.failedAt)}.`
   :queued?'Не получилось, фильм снова в очереди.':failure.retryAt&&Date.parse(failure.retryAt)>Date.now()?`Не получилось, повторим ${adminPredictionDay(failure.retryAt)}.`:'Не получилось.';
  lines.push(`<p${failure.stuck?' class="fc-stuck"':''}>${text}</p><p>Причина: ${adminPredictionReason(failure.reason)}.</p>`);
  if(failure.stuck)lines.push(`<button type="button" class="pc-link" data-prediction-requeue${busy?' disabled':''}>${busy?'Возвращаю…':'Вернуть в очередь'}</button>`);
 }else if(!prediction)lines.push(`<p>${queued?'Ещё не посчитан — фильм в очереди.':'Ещё не посчитан.'}</p>`);
 return block(lines.join('')+said);
}
function adminBindPrediction(host){
 const slot=host.querySelector&&host.querySelector('[data-film-prediction]');
 if(!slot)return;
 const filmId=slot.getAttribute('data-film-prediction');
 let view=null,busy=false,note='';
 const paint=()=>{slot.innerHTML=view?adminPredictionMarkup(view,busy,note):'';slot.hidden=!slot.innerHTML;};
 const read=async()=>{
  const answer=await adminCall('/films/'+encodeURIComponent(filmId)+'/prediction',{});
  view=answer.ok&&answer.body?answer.body:{state:'unavailable'};paint();
 };
 slot.addEventListener('click',async event=>{
  if(busy||!view?.failure||!event.target?.closest?.('[data-prediction-requeue]'))return;
  busy=true;note='';paint();
  const sent=view.failure,answer=await adminRequeueSend(filmId,sent);
  if(answer.result==='requeued'){busy=false;view={done:true,queued:answer.queued};paint();return void adminStuckDrop(filmId);}
  // Anything else, a lost response included, may or may not have removed the row: the words come from a fresh read.
  await read();busy=false;
  const ready=view.state==='ready',stuck=ready&&!!view.failure?.stuck;
  if(view.state==='absent'||ready&&!stuck)adminStuckDrop(filmId);
  if(answer.result==='changed')note='Прогноз уже изменился. Ничего не трогали.';
  else if(answer.result!=='not_stuck'){
   note=stuck?view.failure.version===sent.version?'Не получилось. Попробуй ещё раз.':'Прогноз уже изменился.':ready?'Фильм больше не застрял.':view.state==='absent'?'':'Неизвестно, получилось ли. Открой карточку ещё раз позже.';
  }
  paint();
 });
 read();
}

// The list is on screen in «Фильмы» without a search and is read again each time it comes back. With nobody stuck it is not shown at all.
const adminStuck={seq:0,host:null,visible:false,rows:[],total:0,status:'loading',current:'',loading:false};
function adminStuckRow(row){
 const current=adminStuck.current===row.filmId?' aria-current="true"':'';
 return adminFilmLine(row.filmId,adminUrl({view:'films',kind:'film',id:row.filmId,q:'',sort:''}),current,row.title||'без названия',row.year,`<small>${adminPredictionReason(row.reason,true)}</small>`);
}
function adminStuckMarkup(model){
 if(model.status==='error')return '<h2 class="pl-title">Прогноз застрял</h2><p class="pl-note" role="alert">Список не прочитан. <button type="button" class="pc-link" data-stuck-restart>Повторить</button></p>';
 if(model.status!=='ready'||!model.rows.length)return '';
 return `<h2 class="pl-title">Прогноз застрял · ${Number(model.total)}</h2><ul class="pl-list">${model.rows.map(row=>`<li>${adminStuckRow(row)}</li>`).join('')}</ul>`;
}
function adminStuckPaint(){
 const host=adminStuck.host;if(!host)return;
 host.innerHTML=adminStuckMarkup(adminStuck);
 host.hidden=!adminStuck.visible||!host.innerHTML;
}
async function adminStuckLoad(){
 const seq=++adminStuck.seq;
 adminStuck.loading=true;
 const answer=await adminCall('/films/prediction-stuck',{});
 if(seq!==adminStuck.seq)return;
 adminStuck.loading=false;
 const ready=answer.ok&&answer.body?.state==='ready';
 Object.assign(adminStuck,{status:ready?'ready':'error',rows:ready?answer.body.items:[],total:ready?answer.body.total:0});
 adminStuckPaint();
}
function adminStuckDrop(filmId){
 const had=adminStuck.rows.some(row=>row.filmId===filmId);
 if(had){
  adminStuck.rows=adminStuck.rows.filter(row=>row.filmId!==filmId);
  adminStuck.total-=1;
  adminStuckPaint();
 }
 // A load already in flight may have read the list before the change: a new one supersedes it.
 if(adminStuck.loading||had&&!adminStuck.rows.length&&adminStuck.total>0)adminStuckLoad();
}
function adminStuckBind(host,openRecord){
 if(!host)return;
 adminStuck.host=host;
 host.addEventListener('click',event=>{
  if(event.target?.closest?.('[data-stuck-restart]'))return void adminStuckLoad();
  openRecord(event);
 });
}
function adminStuckSync(state){
 const host=adminStuck.host;if(!host)return;
 const show=state.view==='films'&&!state.q&&!state.removed;
 adminStuck.current=state.view==='films'?state.id:'';
 if(host.querySelectorAll)for(const link of host.querySelectorAll('[data-admin-id]')){
  if(link.getAttribute('data-admin-id')===adminStuck.current)link.setAttribute('aria-current','true');
  else link.removeAttribute('aria-current');
 }
 const came=show&&!adminStuck.visible;
 adminStuck.visible=show;
 host.hidden=!show||!host.innerHTML;
 if(came)adminStuckLoad();
}
