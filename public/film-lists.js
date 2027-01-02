'use strict';
// AIR-1263 (ADR 0321): the Collections («Списки») of the programme page: the Film page's «В списках:» links and «Управление списками» dialog, and the
// selection and facet memberships behind the main page's collection filter. A classic script loaded before app.js. Reads and writes go to /api/collections; nothing is
// stored here. Every command is set-state, so a repeated press or «Повторить» after a lost reply changes nothing twice.
const FilmLists=(()=>{
 const PATH='/api/collections',SAVED_MS=2500;
 const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
 const ICON='<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M4 6h16M4 12h9M4 18h9M18 14v8M14 18h8"/></svg>';
 const LINE_ICON=ICON.replace('width="22" height="22"','width="16" height="16"');
 const byName=(a,b)=>a.name.localeCompare(b.name,'ru');
 // The lists the Film is in: none under a global exclusion or a removed Film.
 const active=data=>data.globallyExcluded||data.removed?[]:data.collections.filter(item=>item.state==='active');
 // The collection's own page (AIR-1262).
 const href=item=>'/collections/'+encodeURIComponent(item.number||item.id);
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

 // ---- the facet: the members of every list, read only while the group shows counts ----
 let facet={status:'idle',version:0},facetTurn=0,facetListener=null;
 async function readFacet(){
  const turn=++facetTurn;
  let data=null;
  try{data=await get('/selection?facet=1');if(!Array.isArray(data?.collections)||!data.facet?.members||!data.facet.aliases)data=null;}catch{}
  if(turn!==facetTurn)return;
  if(data){names=data.collections;facet={status:'ready',version:facet.version+1,members:new Map(Object.entries(data.facet.members)),aliases:new Map(Object.entries(data.facet.aliases))};}
  else facet={status:'unavailable',version:facet.version+1};
  facetListener?.();
 }
 // A failed read is repeated only by `refreshFacet`, never by every repaint.
 function facetRead(){if(facet.status==='idle'){facet={status:'loading',version:facet.version};readFacet();}return facet;}
 function refreshFacet(){if(facet.status!=='idle')readFacet();}

 // ---- the Film page ----
 let film={id:'',status:'idle',data:null},about={},query='',filmTurn=0,filmRead=null,opened=0;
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
 function ensure(id,info){
  if(info)about=info;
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
 // The «В списках:» line of the header. No active list: no line. An unread state says so, never an empty line.
 function line(id){
  if(!id)return '';
  const at=film.id===id?film:{status:'loading',data:null};
  const row=body=>`<div class="film-lists-line">${LINE_ICON}<span class="film-lists-label">В списках:</span> ${body}</div>`;
  if(at.status==='unavailable')return row('<span role="alert">не удалось прочитать. <button type="button" class="film-link" data-film-lists="reload">Повторить</button></span>');
  if(!at.data)return row('<span>загружаем…</span>');
  const inside=active(at.data).sort(byName);
  return inside.length?row(`<ul class="film-lists">${inside.map(item=>`<li><a href="${escape(href(item))}">${escape(item.name)}</a></li>`).join('')}</ul>`):'';
 }

 const dialog=()=>typeof document==='undefined'?null:document.querySelector('#film-lists-dialog');
 const failure=target=>`<p class="film-lists-error" role="alert">Не удалось сохранить. <button type="button" class="film-link" data-film-lists="retry" data-collection="${escape(target)}">Повторить</button></p>`;
 const found=name=>!query.trim()||name.toLocaleLowerCase('ru').includes(query.trim().toLocaleLowerCase('ru'));
 function dialogHTML(){
  const original=about.original&&about.original!==about.title?about.original:'';
  const sub=[original,about.year].filter(Boolean).join(' · ');
  const head=`<div class="film-compare-head"><h2 id="film-lists-title">Управление списками</h2><button type="button" class="icon-action film-lists-close" data-film-lists="close" aria-label="Закрыть">×</button></div>`
   +(about.title?`<p class="film-lists-film"><strong>${escape(about.title)}</strong>${sub?`<span>${escape(sub)}</span>`:''}</p>`:'');
  if(film.status==='unavailable')return head+'<p role="alert">Не удалось прочитать списки. <button type="button" class="film-link" data-film-lists="reload">Повторить</button></p>';
  const data=film.data;
  if(!data)return head+'<p role="status">Загружаем списки…</p>';
  const excluded=data.globallyExcluded,all=[...data.collections].sort(byName);
  const global=excluded?`<div class="film-lists-global"><p>Фильм исключён из всех списков. Чтобы добавить его, сними исключение: фильм вернётся во все списки, где был.</p><button type="button" class="film-lists-action" data-film-lists="restore-global"${busy.has('global')?' disabled':''}>Снять исключение</button></div>`:'';
  const search=all.length?`<div class="film-lists-search"><input type="search" data-film-lists="search" placeholder="Найти список" aria-label="Найти список" autocomplete="off" value="${escape(query)}"><button type="button" class="film-lists-clear" data-film-lists="clear" aria-label="Очистить поиск"${query?'':' hidden'}>×</button></div><p class="film-lists-count">Входит в списки: ${active(data).length} из ${all.length}</p>`:'';
  // The box stays enabled while it saves, so keyboard focus is not lost; `save` ignores a second press.
  const rows=all.map(item=>{
   const checked=busy.has(item.id)?busy.get(item.id):!excluded&&item.state==='active';
   return `<li data-name="${escape(item.name)}"${found(item.name)?'':' hidden'}><label><input type="checkbox" data-collection="${escape(item.id)}"${checked?' checked':''}${excluded||data.removed?' disabled':''}${busy.has(item.id)?' aria-busy="true"':''}><span>${escape(item.name)}</span></label>${errors.has(item.id)?failure(item.id):''}</li>`;
  }).join('');
  const list=rows?`<div class="film-lists-scroll"><ul class="film-lists-options">${rows}</ul><p class="film-lists-none"${all.some(item=>found(item.name))?' hidden':''}>Ничего не найдено.</p></div>`:'<p>Списков пока нет.</p>';
  const exclude=excluded||!data.collections.length?''
   :`<div class="film-lists-exclude">${confirming?'<p>Фильм пропадёт из всех списков, и из новых тоже.</p><button type="button" class="film-lists-action" data-film-lists="exclude-global">Исключить</button> <button type="button" class="film-link" data-film-lists="cancel">Отмена</button>':'<button type="button" class="film-link" data-film-lists="ask-global">Исключить из всех списков…</button>'}</div>`;
  return head+global+search+list+(errors.has('global')?failure('global'):'')+exclude;
 }
 // Typing only hides rows, so the field keeps its caret.
 function search(value){
  query=value;
  const node=dialog();
  if(!node?.querySelectorAll)return;
  let shown=0;
  for(const row of node.querySelectorAll('.film-lists-options li')){row.hidden=!found(row.dataset.name);if(!row.hidden)shown++;}
  const none=node.querySelector('.film-lists-none'),clear=node.querySelector('[data-film-lists="clear"]');
  if(none)none.hidden=shown>0;
  if(clear)clear.hidden=!value;
 }
 function paintDialog(){
  const node=dialog();
  if(!node?.open)return;
  const focus=document.activeElement,held=node.contains(focus)?{collection:focus.dataset.collection,action:focus.dataset.filmLists,caret:focus.selectionStart}:null;
  const top=node.querySelector?.('.film-lists-scroll')?.scrollTop||0;
  node.innerHTML=dialogHTML()+`<p class="film-lists-toast" role="status">${saved?'Сохранено':''}</p>`;
  const scroll=node.querySelector?.('.film-lists-scroll');
  if(scroll)scroll.scrollTop=top;
  if(!held)return;
  const again=[...node.querySelectorAll('button,input')].find(item=>item.dataset.collection===held.collection&&item.dataset.filmLists===held.action&&!item.disabled&&!item.hidden);
  (again||node.querySelector('[data-film-lists="close"]'))?.focus({preventScroll:true});
  if(again&&held.action==='search'&&Number.isInteger(held.caret))again.setSelectionRange?.(held.caret,held.caret);
 }
 function showSaved(){
  saved=true;clearTimeout(savedTimer);
  savedTimer=setTimeout(()=>{saved=false;paintDialog();},SAVED_MS);
 }
 function open(){
  const node=dialog();
  if(!node||!film.id)return;
  confirming=false;saved=false;query='';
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
  refreshFacet();
 }
 function onClick(event){
  const control=event.target?.closest?.('[data-film-lists]');
  if(!control)return;
  const action=control.dataset.filmLists;
  if(action==='open')open();
  else if(action==='close')close();
  else if(action==='clear'){search('');const field=dialog()?.querySelector('[data-film-lists="search"]');if(field){field.value='';field.focus();}}
  else if(action==='reload'){film={...film,status:'loading'};changed();readFilm();}
  else if(action==='ask-global'){confirming=true;paintDialog();}
  else if(action==='cancel'){confirming=false;paintDialog();}
  else if(action==='exclude-global')save('global',true);
  else if(action==='restore-global')save('global',false);
  else if(action==='retry'){const target=control.dataset.collection;save(target,errors.get(target));}
 }
 function onInput(event){if(event.target?.dataset?.filmLists==='search')search(event.target.value);}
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
  document.addEventListener('input',onInput);
  // Another tab, the Admin or the assistant may have changed the lists.
  document.addEventListener('visibilitychange',()=>{if(document.hidden)return;readSelection(selection.key);refreshFacet();if(film.id)readFilm();});
  readSelection(selection.key);
 }
 return {start,onChange:listener=>{listeners.add(listener);},onFacet:listener=>{facetListener=listener;},facet:facetRead,refreshFacet,status,matches,options,ensure,line,search,button,open,close,save,href};
})();
