'use strict';
// AIR-1263 (ADR 0321): the Collections («Списки») of the programme page: the Film page's «Входит в списки» section and checkbox popup, and the
// selection behind the main page's collection filter. A classic script loaded before app.js. Reads and writes go to /api/collections; nothing is
// stored here. Every command is set-state, so a repeated press or «Повторить» after a lost reply changes nothing twice.
const FilmLists=(()=>{
 const PATH='/api/collections',SAVED_MS=2500;
 const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
 const ICON='<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M4 6h16M4 12h9M4 18h9M18 14v8M14 18h8"/></svg>';
 // The collection's own page (AIR-1262).
 const href=id=>'/collections/'+encodeURIComponent(id);
 const listeners=new Set();
 const changed=()=>{for(const listener of [...listeners]){try{listener();}catch(error){console.error(error);}}paintDialog();};
 async function get(path){
  const response=await fetch(PATH+path,{cache:'no-store'});
  if(!response.ok)throw new Error();
  return response.json();
 }

 // ---- the filter selection: the names of all collections and the Films of the chosen ones ----
 let names=null,selection={key:'',status:'ready',ids:new Set()},selectionTurn=0;
 const keyOf=selected=>[...(selected||[])].sort().join('\n');
 const queryOf=key=>key?'?'+key.split('\n').map(id=>'collection='+encodeURIComponent(id)).join('&'):'';
 async function readSelection(key){
  const turn=++selectionTurn;
  let data=null;
  try{data=await get('/selection'+queryOf(key));if(!Array.isArray(data?.collections)||!Array.isArray(data.ids))data=null;}catch{}
  if(turn!==selectionTurn)return;
  if(data){names=data.collections;selection={key,status:'ready',ids:new Set(data.ids)};}
  // A failed refresh of the same selection keeps the last proven answer.
  else if(!(key&&selection.key===key&&selection.status==='ready'))selection={key,status:'unavailable',ids:new Set()};
  changed();
 }
 function want(selected){
  const key=keyOf(selected);
  if(key===selection.key)return;
  selection={key,status:key?'loading':'ready',ids:new Set()};
  if(key)readSelection(key);
 }
 function status(selected){want(selected);return !selected?.size||selection.status==='ready'?null:selection.status;}
 function matches(selected,ids){
  if(!selected?.size)return true;
  want(selected);
  return selection.status==='ready'&&ids.some(id=>selection.ids.has(id));
 }
 // A chosen list that no longer exists stays visible, so it can be unchecked.
 function options(selected){
  const known=(names||[]).map(item=>({value:item.id,label:item.name}));
  const lost=[...(selected||[])].filter(id=>!known.some(item=>item.value===id)).map(value=>({value,label:names?'Удалённый список':'Список'}));
  return [...known,...lost];
 }

 // ---- the Film page ----
 let film={id:'',status:'idle',data:null},filmTurn=0,filmRead=null,opened=0;
 const busy=new Map(),errors=new Map();// collection id (or 'global') -> the wanted state
 let confirming=false,savedTimer=null,saved=false;
 // Only the newest read is applied, and a superseded one answers with the newest, so a waiting save sees what was read after its write. A failed
 // newest read leaves nothing: the stored state is unknown, and an older answer is never shown in its place.
 function readFilm(){
  const id=film.id,turn=++filmTurn;
  if(!id)return Promise.resolve();
  filmRead=(async()=>{
   let data=null;
   try{data=await get('/film?filmId='+encodeURIComponent(id));if(!Array.isArray(data?.collections))data=null;}catch{}
   if(turn!==filmTurn)return filmRead;
   film={id,status:data?'ready':'unavailable',data};
   if(!data)saved=false;
   changed();
  })();
  return filmRead;
 }
 function ensure(id){
  if(id===film.id)return;
  close();
  opened++;filmTurn++;
  film={id,status:id?'loading':'idle',data:null};
  busy.clear();errors.clear();saved=false;
  readFilm();
 }
 function button(id){
  return `<button type="button" class="icon-action film-lists-button" data-film-lists="open" aria-haspopup="dialog" aria-label="Добавить в списки" title="${id?'Добавить в списки':'Фильм ещё не в каталоге'}"${id?'':' disabled'}>${ICON}</button>`;
 }
 function section(id){
  const at=film.id===id?film:{status:'loading',data:null};
  let body;
  if(!id)body='<p>Фильм ещё не в каталоге.</p>';
  else if(at.status==='unavailable')body='<p role="alert">Не удалось прочитать списки. <button type="button" class="film-link" data-film-lists="reload">Повторить</button></p>';
  else if(!at.data)body='<p>Загружаем списки…</p>';
  else if(at.data.globallyExcluded)body='<p>Фильм исключён из всех списков.</p>';
  else{
   const inside=at.data.removed?[]:at.data.collections.filter(item=>item.state==='active').sort((a,b)=>a.name.localeCompare(b.name,'ru'));
   body=inside.length?`<ul class="film-lists">${inside.map(item=>`<li><a href="${escape(href(item.id))}">${escape(item.name)}</a></li>`).join('')}</ul>`:'<p>Не входит ни в один список.</p>';
  }
  return `<section class="film-section" aria-label="Входит в списки"><h2>Входит в списки</h2>${body}</section>`;
 }

 const dialog=()=>typeof document==='undefined'?null:document.querySelector('#film-lists-dialog');
 const failure=target=>`<p class="film-lists-error" role="alert">Не удалось сохранить. <button type="button" class="film-link" data-film-lists="retry" data-collection="${escape(target)}">Повторить</button></p>`;
 function dialogHTML(){
  const head='<div class="film-compare-head"><h2 id="film-lists-title">Списки</h2><button type="button" class="icon-action" data-film-lists="close" aria-label="Закрыть">×</button></div>';
  if(film.status==='unavailable')return head+'<p role="alert">Не удалось прочитать списки. <button type="button" class="film-link" data-film-lists="reload">Повторить</button></p>';
  const data=film.data;
  if(!data)return head+'<p role="status">Загружаем списки…</p>';
  const excluded=data.globallyExcluded;
  const global=excluded?`<div class="film-lists-global"><p>Фильм исключён из всех списков. Чтобы добавить его, сними исключение: фильм вернётся во все списки, где был.</p><button type="button" class="film-lists-action" data-film-lists="restore-global"${busy.has('global')?' disabled':''}>Снять исключение</button></div>`:'';
  // The box stays enabled while it saves, so keyboard focus is not lost; `save` ignores a second press.
  const rows=[...data.collections].sort((a,b)=>a.name.localeCompare(b.name,'ru')).map(item=>{
   const checked=busy.has(item.id)?busy.get(item.id):!excluded&&item.state==='active';
   return `<li><label><input type="checkbox" data-collection="${escape(item.id)}"${checked?' checked':''}${excluded||data.removed?' disabled':''}${busy.has(item.id)?' aria-busy="true"':''}><span>${escape(item.name)}</span></label>${errors.has(item.id)?failure(item.id):''}</li>`;
  }).join('');
  const list=rows?`<ul class="film-lists-options">${rows}</ul>`:'<p>Списков пока нет.</p>';
  const exclude=excluded||!data.collections.length?''
   :confirming?'<div class="film-lists-global"><p>Фильм пропадёт из всех списков, и из новых тоже.</p><button type="button" class="film-lists-action" data-film-lists="exclude-global">Исключить</button> <button type="button" class="film-link" data-film-lists="cancel">Отмена</button></div>'
   :'<button type="button" class="film-link" data-film-lists="ask-global">Исключить из всех списков…</button>';
  return head+global+list+(errors.has('global')?failure('global'):'')+exclude;
 }
 function paintDialog(){
  const node=dialog();
  if(!node?.open)return;
  const active=document.activeElement,held=node.contains(active)?{collection:active.dataset.collection,action:active.dataset.filmLists}:null;
  node.innerHTML=dialogHTML()+`<p class="film-lists-toast" role="status">${saved?'Сохранено':''}</p>`;
  if(!held)return;
  const again=[...node.querySelectorAll('button,input')].find(item=>item.dataset.collection===held.collection&&item.dataset.filmLists===held.action&&!item.disabled);
  (again||node.querySelector('[data-film-lists="close"]'))?.focus({preventScroll:true});
 }
 function showSaved(){
  saved=true;clearTimeout(savedTimer);
  savedTimer=setTimeout(()=>{saved=false;paintDialog();},SAVED_MS);
 }
 function open(){
  const node=dialog();
  if(!node||!film.id)return;
  confirming=false;saved=false;
  if(!node.open)node.showModal();
  paintDialog();
  readFilm();
 }
 function close(){confirming=false;const node=dialog();if(node?.open)node.close();}

 async function post(body){
  const response=await fetch(PATH,{method:'POST',headers:{'Content-Type':'application/json','X-IPTV-Admin-Action':'collections'},body:JSON.stringify(body)});
  if(!response.ok)throw new Error();
  return response.json();
 }
 // `target` is a collection id or 'global'; `on` is «the Film is in that list» (for 'global', «the Film is excluded everywhere»).
 async function save(target,on){
  const filmId=film.id,at=opened;
  if(!film.data)return;
  // A second press while the first is saving only repaints the box to the state being saved.
  if(busy.has(target))return paintDialog();
  const excluded=film.data.collections.find(item=>item.id===target)?.state==='excluded_local';
  busy.set(target,on);errors.delete(target);confirming=false;saved=false;paintDialog();
  let ok=false;
  try{
   if(target==='global'){await post({action:on?'exclude_global':'restore_global',filmId});ok=true;}
   else if(!on){const answer=await post({action:'exclude',collectionId:target,filmId});ok=answer.visibility!=='active';}
   else{
    // Lifting a local exclusion is enough when something already put the Film there; otherwise the owner's own addition is recorded.
    let answer=excluded?await post({action:'restore',collectionId:target,filmId}):null;
    if(answer?.visibility!=='active')answer=await post({action:'add',collectionId:target,filmId});
    ok=answer.visibility==='active';
   }
  }catch{}
  // The Film was left meanwhile. If it is open again, its read may have been answered before this write landed.
  if(opened!==at){if(film.id===filmId)readFilm();return;}
  // The stored state is read back before anything is shown as saved or restored.
  await readFilm();
  if(opened!==at)return;
  busy.delete(target);
  const data=film.data;
  // «Сохранено» only when the read back shows the wanted state. An unread state says so by itself; the failed write stays for after the next read.
  const stored=data&&(target==='global'?data.globallyExcluded:data.globallyExcluded?null:data.collections.find(item=>item.id===target)?.state==='active');
  if(!ok||data&&stored!==null&&stored!==on)errors.set(target,on);
  else if(data)showSaved();
  // A saved change reads the Events journal, so its collection Event (and any milestone) toasts, as the bell's does.
  if(ok&&typeof loadEvents==='function')loadEvents();
  changed();
  if(selection.key)readSelection(selection.key);
 }
 function onClick(event){
  const control=event.target?.closest?.('[data-film-lists]');
  if(!control)return;
  const action=control.dataset.filmLists;
  if(action==='open')open();
  else if(action==='close')close();
  else if(action==='reload'){film={...film,status:'loading'};changed();readFilm();}
  else if(action==='ask-global'){confirming=true;paintDialog();}
  else if(action==='cancel'){confirming=false;paintDialog();}
  else if(action==='exclude-global')save('global',true);
  else if(action==='restore-global')save('global',false);
  else if(action==='retry'){const target=control.dataset.collection;save(target,errors.get(target));}
 }
 function onChangeBox(event){
  const box=event.target;
  if(box?.type==='checkbox'&&box.dataset.collection&&box.closest('#film-lists-dialog'))save(box.dataset.collection,box.checked);
 }
 let started=false;
 function start(){
  if(started||typeof document==='undefined'||!document.addEventListener)return;
  started=true;
  document.addEventListener('click',onClick);
  document.addEventListener('change',onChangeBox);
  // Another tab, the Admin or the assistant may have changed the lists.
  document.addEventListener('visibilitychange',()=>{if(document.hidden)return;readSelection(selection.key);if(film.id)readFilm();});
  readSelection(selection.key);
 }
 return {start,onChange:listener=>{listeners.add(listener);},status,matches,options,ensure,section,button,open,close,save,href};
})();
