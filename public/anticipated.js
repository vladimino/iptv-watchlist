// AIR-1050 (ADR 0285 decisions 3 and 6): the «Особо жду» client state and its one bell toggle, shared by the programme cards,
// the Finds cards, the Film page and the «Программа» cards (ADR 0285 amendment 1). A classic script loaded before app.js.
//
// The interface other code uses (globals of the page):
//   loadAnticipated()      reads GET /api/anticipated; resolves true when the list was read, false otherwise.
//   anticipatedStatus()    'loading' | 'ready' | 'unavailable'
//   matchAnticipated(ids)  the active item of a typed id (or a list of them), else null. Always null unless 'ready'.
//   onAnticipatedChange(fn) calls fn() after every change of status or list; returns an unsubscribe function.
//   onAnticipatedFailure(fn) calls fn(message,ids) after a write that did not take effect, and on a press of a dimmed Film page bell.
//   anticipatedFilmIds(film) the typed ids of a film object, for matching and for the bell.
//   anticipatedButton(ids,{title,explain}) the bell's HTML; `filmPage` draws the icon with no text line and names the date of an active one.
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
 let items=[],status='loading',loading=null,writeCount=0,started=false,retried=false;
 const listeners=new Set(),failureListeners=new Set(),pending=new Set(),unknown=new Set(),failed=new Map();// failed: id -> the state the refused write wanted
 const RETRY_MS=5000;
 // The pages of one browser share a recently read list. `mark` moves on every change, so a read that began before one is never stored,
 // and nothing is stored or reused while a change is being written. A failed read still says the list is unavailable.
 const STORE='iptv.anticipated',MARK='iptv.anticipated.write',SHARE_MS=300000,WRITE_MS=30000;
 const stored=key=>{try{return JSON.parse(window.localStorage?.getItem(key)||'null');}catch{return null;}};
 const put=(key,value)=>{try{window.localStorage?.setItem(key,JSON.stringify(value));}catch{}};
 const mark=()=>stored(MARK)?.n??0;
 const writing=()=>Date.now()-(stored(MARK)?.busy??0)<WRITE_MS;
 function changing(busy){put(MARK,{n:mark()+1,busy:busy?Date.now():0});try{window.localStorage?.removeItem(STORE);}catch{}}
 function kept(){
  const value=stored(STORE),age=Date.now()-value?.at;
  return !writing()&&Array.isArray(value?.items)&&value.items.every(validItem)&&age>=0&&age<SHARE_MS?value.items:null;
 }
 function keep(list,since){if(mark()===since&&!writing())put(STORE,{at:Date.now(),items:list});}

 function typedId(value){
  const id=String(value??'');
  if(TYPED.some(pattern=>pattern.test(id)))return id;
  return LID.test(id)&&!id.startsWith('tmdb_')?id:null;
 }
 function idList(ids){return [...new Set((Array.isArray(ids)?ids:[ids]).map(typedId).filter(Boolean))];}
 function filmIds(film){
  if(!film)return [];
  const tmdb=film.tmdbId==null?'':String(film.tmdbId),link=film.tmdbLink;
  // Only a proven identity adds a TMDB spelling: a guessed one could light the bell of another Film.
  const linked=link?.status==='resolved'&&String(link.link?.id)===tmdb?link.link.type:null;
  const movie=linked==='movie'||film.canonicalIdentity==='tmdb:'+tmdb;
  return idList([film.id,film.filmId,movie?'tmdb_'+tmdb:linked==='tv'?'tmdb_tv:'+tmdb:null]);
 }
 function find(ids){
  return items.find(item=>ids.some(id=>item.ids.includes(id)||item.filmId===id))||null;
 }
 function match(ids){return status==='ready'?find(idList(ids)):null;}

 function dateText(value){const match=/^(\d{4})-(\d\d)-(\d\d)$/.exec(String(value??''));return match?`${match[3]}.${match[2]}.${match[1]}`:'';}
 function view(ids,filmPage=false){
  const known=status==='ready',item=known?find(ids):null,busy=ids.some(id=>pending.has(id));
  const absent=!item&&ids.some(id=>unknown.has(id)),error=ids.some(id=>failed.has(id));
  const reason=!known?TEXT[status]:absent?TEXT.unknownFilm:'';
  return {
   // An unknown list has no pressed state at all: the bell never claims «off» for it.
   pressed:known?!!item:null,
   busy,disabled:!known||busy||absent,
   title:reason||(item?TEXT.on(dateText(item.subscribedOn)):TEXT.off),
   // The Film page draws no text line: its reason is the tooltip and name, a failed press is the floating hint.
   message:filmPage?'':absent?TEXT.unknownFilm:error?TEXT.failed:'',
   date:item?dateText(item.subscribedOn):'',
  };
 }
 const label=(state,name,filmPage)=>(state.disabled&&state.title!==TEXT.off?state.title:filmPage&&state.date?'Особо жду с '+state.date:'Особо жду')+(name?': '+name:'');

 function button(ids,{title='',filmPage=false}={}){
  const list=idList(ids);if(!list.length)return '';
  const state=view(list,filmPage);
  return `<span class="anticipated" data-anticipated="${escape(list.join(' '))}" data-anticipated-title="${escape(title)}"${filmPage?' data-anticipated-film':''}>`
   +`<button type="button" class="anticipated-button"${state.pressed===null?'':` aria-pressed="${state.pressed}"`} aria-busy="${state.busy}" aria-label="${escape(label(state,title,filmPage))}" title="${escape(state.title)}"${state.disabled?' aria-disabled="true"':''}>${BELL}</button>`
   +(filmPage?'':`<span class="anticipated-message" role="status"${state.message?'':' hidden'}>${escape(state.message)}</span>`)+'</span>';
 }
 function refresh(root){
  if(!root?.querySelectorAll)return;
  for(const node of root.querySelectorAll('[data-anticipated]')){
   const filmPage=node.getAttribute('data-anticipated-film')!==null,state=view(idList(node.getAttribute('data-anticipated').split(' ')),filmPage),control=node.querySelector('.anticipated-button'),message=node.querySelector('.anticipated-message');
   if(control){
    if(state.pressed===null)control.removeAttribute('aria-pressed');else control.setAttribute('aria-pressed',String(state.pressed));
    control.setAttribute('aria-busy',String(state.busy));
    control.setAttribute('aria-label',label(state,node.getAttribute('data-anticipated-title'),filmPage));
    control.setAttribute('title',state.title);
    // aria-disabled, not disabled: a disabled button drops keyboard focus while its write is running.
    if(state.disabled)control.setAttribute('aria-disabled','true');else control.removeAttribute('aria-disabled');
   }
   if(message){message.textContent=state.message;message.hidden=!state.message;}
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
  const writes=writeCount,since=mark();
  let next=null;
  try{
   const response=await fetch(URL_PATH,{cache:'no-store'});
   if(response.ok){const data=await response.json();if(data?.contract==='anticipated/1'&&Array.isArray(data.items)&&data.items.every(validItem))next=data.items;}
  }catch{}
  if(writes!==writeCount||pending.size)return status==='ready';
  items=next||[];status=next?'ready':'unavailable';
  if(next)keep(next,since);
  if(next){
   retried=false;unknown.clear();
   for(const [id,wanted] of failed)if(!!find([id])===wanted)failed.delete(id);
  }else if(!retried&&typeof setTimeout==='function'){retried=true;setTimeout(load,RETRY_MS);}
  changed();
  return !!next;
 }
 function load(){
  if(loading)return loading;
  const run=read().finally(()=>{if(loading===run)loading=null;});
  loading=run;
  return run;
 }
 function loadShared(){
  const shared=loading||pending.size?null:kept();
  if(!shared)return load();
  items=shared;status='ready';changed();
  return Promise.resolve(true);
 }
 // A read that must not reuse one already in flight: something else on the page has just changed the list.
 function reload(){changing(false);writeCount++;loading=null;return load();}
 const madridToday=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());

 async function toggle(ids){
  const list=idList(ids);
  if(status!=='ready'||!list.length||list.some(id=>pending.has(id)))return false;
  const previous=find(list),anticipated=!previous;
  if(anticipated&&list.some(id=>unknown.has(id)))return false;
  const optimistic=anticipated?{filmId:'',ids:list,subscribedAt:null,subscribedOn:madridToday()}:null;
  for(const id of list){pending.add(id);failed.delete(id);}
  writeCount++;
  changing(true);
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
  changing(false);
  for(const id of list)pending.delete(id);
  if(!saved){
   // Restore the previous state of this Film only: another bell may have been saved meanwhile.
   items=anticipated?items.filter(item=>item!==optimistic):[...items,previous];
   for(const id of list){if(absent)unknown.add(id);else failed.set(id,anticipated);}
  }
  changed();
  // The server's list is the truth (ids, epoch); a read started before this write is not reused.
  loading=null;
  // AIR-1066: a saved change published its Event with it; the journal is read so its toast appears, as after a Started mark.
  if(saved&&typeof loadEvents==='function')loadEvents();
  if(!absent)await load();
  // A read after the failure may show that the write took effect: then there is nothing to report.
  if(!saved&&(absent||list.some(id=>failed.has(id))))report(absent?TEXT.unknownFilm:TEXT.failed,list);
  return saved;
 }
 function report(message,ids){for(const listener of [...failureListeners])listener(message,ids);}
 function onClick(event){
  const control=event.target?.closest?.('.anticipated-button');
  if(!control)return;
  event.preventDefault?.();
  const node=control.closest?.('[data-anticipated]');
  if(control.getAttribute('aria-disabled')==='true'){
   // A touch screen has no tooltip: a press on a dimmed Film page bell says why.
   if(node&&node.getAttribute('data-anticipated-film')!==null&&control.getAttribute('aria-busy')!=='true')report(control.getAttribute('title'),node.getAttribute('data-anticipated').split(' '));
   if(status==='unavailable')load();return;
  }
  if(node)toggle(node.getAttribute('data-anticipated').split(' '));
 }
 function start(){
  if(started||typeof document==='undefined')return;
  started=true;
  document.addEventListener('click',onClick);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)loadShared();});
  loadShared();
 }
 return {onFailure:listener=>{failureListeners.add(listener);},load,reload,status:()=>status,match,subscribe,filmIds,button,refresh,toggle,start,onClick};
})();

function loadAnticipated(){return Anticipated.load();}
function reloadAnticipated(){return Anticipated.reload();}
function anticipatedStatus(){return Anticipated.status();}
function matchAnticipated(ids){return Anticipated.match(ids);}
function onAnticipatedChange(listener){return Anticipated.subscribe(listener);}
function onAnticipatedFailure(listener){Anticipated.onFailure(listener);}
function anticipatedFilmIds(film){return Anticipated.filmIds(film);}
function anticipatedButton(ids,options){return Anticipated.button(ids,options);}
function startAnticipated(){Anticipated.start();}
