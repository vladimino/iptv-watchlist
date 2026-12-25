// AIR-1136 (ADR 0291 sections 9 and 10, stage 2 step 9): the Person bell «Сообщать о фильмах в программе» over `person-subscriptions/1`, shared by /people and /person/<id>.
// A bell means only this subscription control. Nothing is drawn until the list has been read: with NOTIFICATIONS off (404) or without the table (503) there is no bell.
// One write at a time per Person: a press while it runs, and the second click of a double click, do nothing. A classic script loaded before the Person screens.
const PersonBell=(()=>{
 const URL_PATH='/api/person-subscriptions',CONTRACT='person-subscriptions/1';
 const LABEL='Сообщать о фильмах в программе',ON_TITLE='Сообщаю о фильмах в программе. Нажми, чтобы выключить';
 const FAILED='Не удалось сохранить. Нажми на колокольчик ещё раз.';
 const BELL='<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path class="person-bell-shape" d="M18 16V11a6 6 0 0 0-12 0v5l-2 2h16z"/><path d="M10 21a2.2 2.2 0 0 0 4 0"/></svg>';
 const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
 let ids=new Set(),status='loading',loading=null,writes=0,version=0,started=false;
 const pending=new Set(),failed=new Set(),listeners=new Set();

 // The empty place of one bell; `refresh` fills it.
 const slot=(personId,name='')=>personId?`<span class="person-bell" data-person-bell="${escape(personId)}" data-person-bell-name="${escape(name)}"></span>`:'';
 function paint(node){
  const id=node.getAttribute('data-person-bell');
  if(status!=='ready'){node.innerHTML='';return;}
  let button=node.querySelector('button'),message=node.querySelector('.person-bell-message');
  if(!button){
   const name=node.getAttribute('data-person-bell-name');
   node.innerHTML=`<button type="button" class="person-bell-button" aria-label="${escape(LABEL+(name?': '+name:''))}">${BELL}</button><span class="person-bell-message" role="status" hidden></span>`;
   button=node.querySelector('button');message=node.querySelector('.person-bell-message');
  }
  // The same button is patched, so the keyboard stays on it. aria-disabled, not disabled, for the same reason.
  const on=ids.has(id),busy=pending.has(id);
  button.setAttribute('aria-pressed',String(on));
  button.setAttribute('aria-busy',String(busy));
  if(busy)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  button.setAttribute('title',on?ON_TITLE:LABEL);
  message.textContent=failed.has(id)?FAILED:'';message.hidden=!failed.has(id);
 }
 function refresh(root){
  if(!root?.querySelectorAll)return;
  for(const node of root.querySelectorAll('[data-person-bell]'))paint(node);
 }
 function changed(){
  if(typeof document!=='undefined')refresh(document);
  for(const listener of [...listeners])listener();
 }
 async function read(){
  const before=writes;
  let next=null,off=false;
  try{
   const response=await fetch(URL_PATH,{cache:'no-store'});
   off=response.status===404;
   if(response.ok){const data=await response.json();if(data?.contract===CONTRACT&&Array.isArray(data.subscriptions))next=new Set(data.subscriptions.map(row=>row.personId));}
  }catch{}
  // An answer that crossed a write may be older than it.
  if(before!==writes||pending.size)return;
  // A passing fault keeps the list already read, and with it the message of a refused write; only a 404 (the flag is off) takes a shown bell away.
  if(!next&&!off&&status==='ready')return;
  ids=next??new Set();status=next?'ready':'unavailable';
  changed();
 }
 const load=()=>loading||(loading=read().finally(()=>{loading=null;}));
 async function toggle(personId){
  if(status!=='ready'||!personId||pending.has(personId))return false;
  const subscribed=!ids.has(personId);
  pending.add(personId);failed.delete(personId);writes++;
  if(subscribed)ids.add(personId);else ids.delete(personId);
  changed();
  let saved=false;
  try{
   const response=await fetch(URL_PATH,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({personId,subscribed})});
   const data=response.ok?await response.json():null;
   saved=data?.subscribed===subscribed;
  }catch{}
  writes++;pending.delete(personId);
  if(saved)version++;
  else{if(subscribed)ids.delete(personId);else ids.add(personId);failed.add(personId);}
  changed();
  // A lost reply may still have been saved: the server's list is the truth.
  if(!saved){loading=null;await load();if(ids.has(personId)===subscribed){failed.delete(personId);version++;changed();}}
  return saved;
 }
 function onClick(event){
  const button=event.target?.closest?.('.person-bell-button');
  if(!button)return;
  event.preventDefault?.();
  if(event.detail>1)return;
  const node=button.closest('[data-person-bell]');
  if(node)toggle(node.getAttribute('data-person-bell'));
 }
 // Called on every entry of a Person screen: the list may have changed on another device.
 function start(){
  if(typeof document==='undefined')return;
  if(!started){
   started=true;
   document.addEventListener('click',onClick);
   document.addEventListener('visibilitychange',()=>{if(!document.hidden)load();});
  }
  load();
 }
 return {slot,refresh,start,load,toggle,onClick,status:()=>status,subscribed:id=>ids.has(id),version:()=>version,watch:listener=>{listeners.add(listener);return ()=>listeners.delete(listener);}};
})();
