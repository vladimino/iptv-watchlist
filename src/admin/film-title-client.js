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

// The list of «Фильмы» without a search: one line each (title, year). A line opens the card, where the title is saved; a saved Film leaves the list and the next one is offered.
const adminMissing={seq:0,host:null,visible:false,rows:[],status:'loading',current:'',saved:new Set(),ready:null};
function adminMissingRow(row){
 const current=adminMissing.current===row.id?' aria-current="true"':'';
 return `<li data-missing-row="${adminEscape(row.id)}">${adminFilmLine(row.id,adminUrl({view:'films',kind:'film',id:row.id,q:'',sort:''}),current,row.title,row.year)}</li>`;
}
function adminMissingMarkup(model){
 const foot=model.status==='loading'?'<p class="pl-note" role="status">Читаю…</p>'
  :model.status==='error'?'<p class="pl-note" role="alert">Список не прочитан. <button type="button" class="pc-link" data-missing-restart>Повторить</button></p>'
  :model.rows.length?'':'<p class="pl-note" role="status">Список пуст.</p>';
 return `<h2 id="admin-title-queue-heading" class="pl-title">Без названия по-русски</h2><ul class="pl-list">${model.rows.map(adminMissingRow).join('')}</ul><div data-missing-foot>${foot}</div>`;
}
function adminMissingPaint(){if(adminMissing.host)adminMissing.host.innerHTML=adminMissingMarkup(adminMissing);}
async function adminMissingLoad(){
 const seq=++adminMissing.seq;
 Object.assign(adminMissing,{rows:[],status:'loading'});
 adminMissingPaint();
 const view=await adminReadTitleQueue();
 if(seq!==adminMissing.seq)return view;
 adminMissing.status=view.state;
 adminMissing.rows=view.state==='ready'?view.items.filter(item=>!adminMissing.saved.has(item.filmId)).map(item=>({id:item.filmId,title:item.originalTitle||item.epgTitle||'без названия',year:item.year||''})):[];
 adminMissingPaint();
 if(adminMissing.rows.length&&adminMissing.ready)adminMissing.ready(adminMissing.rows[0]);
 return view;
}
// Removes a saved Film (any of its ids). -> the line that takes its place (the next one, else the previous), null when it was not listed or the list is empty. Only its own node is touched.
function adminMissingDrop(ids){
 for(const id of ids)adminMissing.saved.add(id);
 const at=adminMissing.rows.findIndex(row=>ids.includes(row.id));
 if(at<0)return null;
 const [row]=adminMissing.rows.splice(at,1),host=adminMissing.host;
 const node=host&&host.querySelectorAll?[...host.querySelectorAll('[data-missing-row]')].find(item=>item.getAttribute('data-missing-row')===row.id):null;
 if(node)node.remove();
 if(!adminMissing.rows.length)adminMissingPaint();
 return adminMissing.rows[at]||adminMissing.rows[at-1]||null;
}
function adminMissingBind(host,openRecord,ready){
 if(!host)return;
 adminMissing.host=host;
 adminMissing.ready=ready||null;
 host.addEventListener('click',event=>{
  const target=event.target;
  if(!target||!target.closest)return;
  if(target.closest('[data-missing-restart]'))return void adminMissingLoad();
  openRecord(event);
 });
}
// The list is on screen in «Фильмы» without a search; each time it comes back it is read again. The line of the open card is marked without repainting.
function adminMissingSync(state){
 const host=adminMissing.host;if(!host)return;
 const show=state.view==='films'&&!state.q;
 host.hidden=!show;
 adminMissing.current=state.view==='films'?state.id:'';
 if(host.querySelectorAll)for(const link of host.querySelectorAll('[data-admin-id]')){
  if(link.getAttribute('data-admin-id')===adminMissing.current)link.setAttribute('aria-current','true');
  else link.removeAttribute('aria-current');
 }
 if(show===adminMissing.visible)return;
 adminMissing.visible=show;
 if(show)adminMissingLoad();
}
