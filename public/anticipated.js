// AIR-1050 (ADR 0285 decisions 3 and 6): the «Особо жду» client state and its one bell toggle, shared by the programme cards,
// the Finds cards and the Film page (and reusable by any later page). A classic script loaded before app.js.
//
// The interface other code uses (globals of the page):
//   loadAnticipated()      reads GET /api/anticipated; resolves true when the list was read, false otherwise.
//   anticipatedStatus()    'loading' | 'ready' | 'unavailable'
//   matchAnticipated(ids)  the active item of a typed id (or a list of them), else null. Always null unless 'ready'.
//   onAnticipatedChange(fn) calls fn() after every change of status or list; returns an unsubscribe function.
//   anticipatedFilmIds(film) the typed ids of a film object, for matching and for the bell.
//   anticipatedButton(ids,{title,labeled}) the bell's HTML; anticipatedNote(ids) the «Особо жду с …» line's HTML.
//   startAnticipated()     binds clicks and the return to a visible tab, then reads the list (once per page).
// The bell patches its own elements in place after a change, so a page needs no re-render (and keeps keyboard focus).
const Anticipated=(()=>{
 const URL_PATH='/api/anticipated';
 const TYPED=[/^tmdb_[1-9]\d{0,11}$/,/^tmdb_tv:[1-9]\d{0,11}$/,/^film:[\x21-\x7e]{1,200}$/];
 const LID=/^[A-Za-z0-9_-]{1,80}$/;
 const TEXT={
  off:'Особо жду',
  on:date=>date?`Особо жду с ${date}. Нажми, чтобы убрать`:'Особо жду. Нажми, чтобы убрать',
  loading:'Список «Особо жду» загружается',
  unavailable:'Список «Особо жду» недоступен',
  unknownFilm:'Фильм ещё не в каталоге',
  failed:'Не удалось сохранить. Нажми на колокольчик ещё раз.',
 };
 const BELL='<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path class="anticipated-shape" d="M18 16V11a6 6 0 0 0-12 0v5l-2 2h16z"/><path d="M10 21a2.2 2.2 0 0 0 4 0"/></svg>';
 const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
 let items=[],status='loading',loading=null,writeCount=0,started=false;
 const listeners=new Set(),pending=new Set(),unknown=new Set(),failed=new Set();

 function typedId(value){
  const id=String(value??'');
  if(TYPED.some(pattern=>pattern.test(id)))return id;
  return LID.test(id)&&!id.startsWith('tmdb_')?id:null;
 }
 function idList(ids){return [...new Set((Array.isArray(ids)?ids:[ids]).map(typedId).filter(Boolean))];}
 function filmIds(film){
  if(!film)return [];
  const tmdb=film.tmdbId==null?'':String(film.tmdbId),link=film.tmdbLink;
  // Only a proven movie identity adds a TMDB spelling: a guessed one could light the bell of another Film.
  const proven=film.canonicalIdentity==='tmdb:'+tmdb||(link?.status==='resolved'&&link.link?.type==='movie'&&String(link.link.id)===tmdb);
  return idList([film.id,proven?'tmdb_'+tmdb:null]);
 }
 function find(ids){
  return items.find(item=>ids.some(id=>item.ids.includes(id)||(id.startsWith('film:')&&item.filmId===id.slice(5))))||null;
 }
 function match(ids){return status==='ready'?find(idList(ids)):null;}

 function dateText(value){const match=/^(\d{4})-(\d\d)-(\d\d)$/.exec(String(value??''));return match?`${match[3]}.${match[2]}.${match[1]}`:'';}
 function view(ids){
  const known=status==='ready',item=known?find(ids):null,busy=ids.some(id=>pending.has(id));
  const absent=!item&&ids.some(id=>unknown.has(id)),error=ids.some(id=>failed.has(id));
  const reason=!known?TEXT[status]:absent?TEXT.unknownFilm:'';
  return {
   // An unknown list has no pressed state at all: the bell never claims «off» for it.
   pressed:known?!!item:null,
   busy,disabled:!known||busy||absent,
   title:reason||(item?TEXT.on(dateText(item.subscribedOn)):TEXT.off),
   message:absent?TEXT.unknownFilm:error?TEXT.failed:'',
   date:item?dateText(item.subscribedOn):'',
  };
 }
 const label=(state,name)=>(state.disabled&&state.title!==TEXT.off?state.title:'Особо жду')+(name?': '+name:'');

 function button(ids,{title='',labeled=false}={}){
  const list=idList(ids);if(!list.length)return '';
  const state=view(list);
  return `<span class="anticipated${labeled?' is-labeled':''}" data-anticipated="${escape(list.join(' '))}" data-anticipated-title="${escape(title)}">`
   +`<button type="button" class="anticipated-button"${state.pressed===null?'':` aria-pressed="${state.pressed}"`} aria-busy="${state.busy}" aria-label="${escape(label(state,title))}" title="${escape(state.title)}"${state.disabled?' disabled':''}>${BELL}${labeled?'<span>Особо жду</span>':''}</button>`
   +`<span class="anticipated-message" role="alert"${state.message?'':' hidden'}>${escape(state.message)}</span></span>`;
 }
 function note(ids){
  const list=idList(ids);if(!list.length)return '';
  const state=view(list);
  return `<p class="anticipated-note" data-anticipated-note="${escape(list.join(' '))}"${state.date?'':' hidden'}>${state.date?'Особо жду с '+state.date:''}</p>`;
 }
 function refresh(root){
  if(!root?.querySelectorAll)return;
  for(const node of root.querySelectorAll('[data-anticipated]')){
   const state=view(idList(node.getAttribute('data-anticipated').split(' '))),control=node.querySelector('.anticipated-button'),message=node.querySelector('.anticipated-message');
   if(control){
    if(state.pressed===null)control.removeAttribute('aria-pressed');else control.setAttribute('aria-pressed',String(state.pressed));
    control.setAttribute('aria-busy',String(state.busy));
    control.setAttribute('aria-label',label(state,node.getAttribute('data-anticipated-title')));
    control.setAttribute('title',state.title);
    control.disabled=state.disabled;
   }
   if(message){message.textContent=state.message;message.hidden=!state.message;}
  }
  for(const node of root.querySelectorAll('[data-anticipated-note]')){
   const state=view(idList(node.getAttribute('data-anticipated-note').split(' ')));
   node.textContent=state.date?'Особо жду с '+state.date:'';node.hidden=!state.date;
  }
 }
 function changed(){
  if(typeof document!=='undefined')refresh(document);
  for(const listener of [...listeners]){try{listener();}catch(error){console.error(error);}}
 }
 function subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);}

 const validItem=item=>!!item&&typeof item.filmId==='string'&&Array.isArray(item.ids);
 async function read(){
  // An answer that was in flight across a write may be older than the write: it is dropped and the write reads again.
  const writes=writeCount;
  let next=null;
  try{
   const response=await fetch(URL_PATH,{cache:'no-store'});
   if(response.ok){const data=await response.json();if(data?.contract==='anticipated/1'&&Array.isArray(data.items)&&data.items.every(validItem))next=data.items;}
  }catch{}
  if(writes!==writeCount||pending.size)return status==='ready';
  items=next||[];status=next?'ready':'unavailable';changed();
  return !!next;
 }
 function load(){
  if(loading)return loading;
  const run=read().finally(()=>{if(loading===run)loading=null;});
  loading=run;
  return run;
 }
 const madridToday=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());

 async function toggle(ids){
  const list=idList(ids);
  if(status!=='ready'||!list.length||list.some(id=>pending.has(id)))return false;
  const previous=find(list),anticipated=!previous;
  if(anticipated&&list.some(id=>unknown.has(id)))return false;
  const optimistic=anticipated?{filmId:'',ids:list,subscribedAt:null,subscribedOn:madridToday()}:null;
  for(const id of list){pending.add(id);failed.delete(id);}
  writeCount++;
  items=anticipated?[...items,optimistic]:items.filter(item=>item!==previous);
  changed();
  let saved=false,absent=false;
  try{
   const response=await fetch(URL_PATH,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:list[0],anticipated})});
   const data=await response.json().catch(()=>null);
   if(response.ok&&typeof data?.filmId==='string'&&data.anticipated===anticipated){
    saved=true;
    if(optimistic){optimistic.filmId=data.filmId;optimistic.subscribedAt=data.subscribedAt;}
   }else absent=response.status===409&&data?.code==='film_not_in_catalog';
  }catch{}
  writeCount++;
  for(const id of list)pending.delete(id);
  if(!saved){
   // Restore the previous state of this Film only: another bell may have been saved meanwhile.
   items=anticipated?items.filter(item=>item!==optimistic):[...items,previous];
   for(const id of list)(absent?unknown:failed).add(id);
  }
  changed();
  // The server's list is the truth (ids, epoch); a read started before this write is not reused.
  loading=null;
  if(!absent)await load();
  return saved;
 }
 function onClick(event){
  const control=event.target?.closest?.('.anticipated-button');
  if(!control||control.disabled)return;
  event.preventDefault?.();
  const node=control.closest('[data-anticipated]');
  if(node)toggle(node.getAttribute('data-anticipated').split(' '));
 }
 function start(){
  if(started||typeof document==='undefined')return;
  started=true;
  document.addEventListener('click',onClick);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)load();});
  load();
 }
 return {load,status:()=>status,match,subscribe,filmIds,button,note,refresh,toggle,start,onClick};
})();

function loadAnticipated(){return Anticipated.load();}
function anticipatedStatus(){return Anticipated.status();}
function matchAnticipated(ids){return Anticipated.match(ids);}
function onAnticipatedChange(listener){return Anticipated.subscribe(listener);}
function anticipatedFilmIds(film){return Anticipated.filmIds(film);}
function anticipatedButton(ids,options){return Anticipated.button(ids,options);}
function anticipatedNote(ids){return Anticipated.note(ids);}
function startAnticipated(){Anticipated.start();}
