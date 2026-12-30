// AIR-1251: the compact events feed in the sidebar of /notifications. It reads the existing GET /api/events (first page, then `cursor`) and draws each event with
// the renderer of public/app.js, which the build puts in front of this file. «Развернуть» is a plain link to the events screen.
// The toasts are the programme's own (toastPlan, commitToasts), read on its cadence: every LIVE_REFRESH_MS, on focus and on tab return. The first read is the baseline.
// A toast that names a Film opens it: here another document.
function openFilm(id){
 const path='/film/'+encodeURIComponent(String(id).replace(/^film:/,'')).replace(/%3A/g,':');
 window.location.assign(typeof ReturnHome!=='undefined'?ReturnHome.withReturn(path,window.location.pathname):path);
}
(()=>{
 const list=document.getElementById('activity-list');
 if(!list)return;
 const scroll=document.querySelector('.activity-scroll'),status=document.getElementById('activity-status'),more=document.getElementById('activity-more'),sentinel=document.getElementById('activity-sentinel'),expand=document.getElementById('activity-expand');
 if(typeof ReturnHome!=='undefined')expand.href=ReturnHome.withReturn('/events',ReturnHome.fromSearch(window.location.search));
 const loaded=new Map();let cursor=null,busy=false,observer=null,first=true,run=0;
 // As the programme's feed: at most three pages load by themselves until the owner scrolls or asks.
 const PREFETCH_LIMIT=3;
 function render(){
  const ordered=[...loaded.values()].filter(event=>KNOWN_EVENT_TYPES.has(event.type)).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)||(b.seq??-1)-(a.seq??-1)||String(a.id).localeCompare(String(b.id)));
  // As the programme's feed: a forecast event is told the older one before it.
  const older=new Map();let last=null;
  for(const event of [...ordered].reverse())if(event.type==='enrichment'&&event.presentation!=='batch_v2_skipped'){older.set(event.id,last);last=event;}
  const open=new Set();
  const groups=()=>Array.from(list.querySelectorAll('[data-event-id]')).flatMap(item=>Array.from(item.querySelectorAll('details'),(node,index)=>[item.dataset.eventId+'#'+index,node]));
  for(const [key,node] of groups())if(node.open)open.add(key);
  // The reading position is held by the card at the top, not by pixels: newer events are inserted above it.
  const anchor=rememberActivityAnchor(scroll),position=scroll.scrollTop;
  list.innerHTML=ordered.map(event=>eventHTML(event,older.get(event.id))).join('');
  for(const [key,node] of groups())if(open.has(key))node.open=true;
  restoreActivityAnchor(scroll,anchor,position);
  status.textContent=ordered.length?'':'Здесь появятся события списка.';
 }
 // `quiet`: a background refresh, whose failure changes nothing on the page.
 async function load(next=null,quiet=false){
  if(busy)return;
  busy=true;if(!quiet)more.hidden=true;
  let failed=false;
  try{
   const response=await fetch('/api/events'+(next?'?cursor='+encodeURIComponent(next):''),{cache:'no-store'});
   if(!response.ok)throw new Error('refused');
   const data=await response.json();
   data.events=data.events.filter(validEventRecord);
   const plan=next?null:await toastPlan(data,false);
   for(const event of data.events)loaded.set(event.id,event);
   // A re-read of the newest page keeps the place already reached in the older ones.
   if(next||first)cursor=data.cursor&&data.cursor!==next?data.cursor:null;
   first=false;render();
   if(plan)try{commitToasts(plan);}catch{}
  }catch{
   if(quiet){busy=false;return;}
   failed=true;status.textContent='Не удалось загрузить события.';
  }
  busy=false;
  more.textContent=failed?'Повторить':'Более давние события';
  more.hidden=!(failed||cursor&&(!observer||run>=PREFETCH_LIMIT));
  observer?.arm(sentinel,!failed&&!!cursor&&run<PREFETCH_LIMIT);
 }
 if(typeof IntersectionObserver==='function')observer=ScrollTail.create({Observer:IntersectionObserver,root:scroll,onVisible:()=>{if(cursor&&run<PREFETCH_LIMIT){run++;load(cursor);}}});
 const resume=()=>{run=0;observer?.arm(sentinel,!busy&&!!cursor);};
 for(const type of ['wheel','touchmove','keydown','pointerdown'])scroll.addEventListener(type,()=>{if(run>=PREFETCH_LIMIT)resume();},{passive:true});
 more.addEventListener('click',()=>{run=0;load(first?null:cursor);});
 const refresh=()=>{if(!document.hidden)load(null,true);};
 setInterval(refresh,LIVE_REFRESH_MS);
 window.addEventListener('focus',refresh);
 document.addEventListener('visibilitychange',refresh);
 load();
})();
