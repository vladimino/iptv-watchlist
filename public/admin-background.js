// AIR-1157 (ADR 0303): «Фоновые процессы». Two GETs on open, one explicit POST per click (a stop-all asks first), and a read after every answer. Nothing is resubmitted.
const backgroundLive={background:null,catalog:null,busy:false};
const backgroundEl=selector=>document.querySelector(selector);
function backgroundRender(){
 const {background,catalog,busy}=backgroundLive;
 backgroundEl('#background-list').innerHTML=backgroundRowsHtml(backgroundRows(background,catalog));
 for(const button of document.querySelectorAll('.background-button'))if(busy)button.disabled=true;
 const notice=backgroundEl('#background-notice'),text=busy&&!background?'Читаем состояние…':backgroundNotice(background);
 notice.textContent=text;
 notice.hidden=!text;
 const stop=backgroundEl('#background-stop');
 stop.textContent=background?.stopAll?.paused?'Возобновить всё фоновое':'Остановить всё фоновое';
 stop.disabled=busy||!background?.available;
}
async function backgroundRead(){
 const [background,catalog]=await Promise.all([adminCall('/background',{}),loadCatalogSettings()]);
 backgroundLive.background=background.ok?background.body:null;
 backgroundLive.catalog=catalog.ok&&catalogSettingsValidRead(catalog.body)?catalog.body:null;
}
async function backgroundRun(work){
 if(backgroundLive.busy)return;
 backgroundLive.busy=true;
 backgroundRender();
 try{await work?.();await backgroundRead();}
 finally{backgroundLive.busy=false;backgroundRender();}
}
function backgroundOutcome(text){
 const node=backgroundEl('#background-outcome');
 node.textContent=text;
 node.hidden=!text;
}
async function backgroundSend(action){
 backgroundOutcome('');
 if(action.kind==='catalog'){
  const result=await catalogSettingsAction({action:action.action,expectedRevision:action.revision,requestId:catalogSettingsRequestId()});
  if(result.evidence!=='applied')backgroundOutcome(catalogSettingsOutcome(result,action.action).text);
  backgroundEl('#settings-reread')?.click();
  return;
 }
 let answer=null;
 try{
  const response=await fetch('/api/admin/background',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'background_pause'},credentials:'same-origin',body:JSON.stringify({process:action.process,paused:action.paused})});
  answer=await response.json();
 }catch{/* the read that follows shows the stored state */}
 if(answer?.outcome!=='applied')backgroundOutcome('Сервер не подтвердил команду. Ниже то, что записано сейчас.');
}
function startBackground(){
 backgroundEl('#background-list').addEventListener('click',event=>{
  const button=event.target?.closest?.('[data-row]');
  if(!button||backgroundLive.busy)return;
  const action=backgroundRows(backgroundLive.background,backgroundLive.catalog)[Number(button.getAttribute('data-row'))]?.action;
  if(action)backgroundRun(()=>backgroundSend(action));
 });
 const dialog=backgroundEl('#background-confirm');
 backgroundEl('#background-stop').addEventListener('click',()=>{
  if(backgroundLive.background?.stopAll?.paused)backgroundRun(()=>backgroundSend({kind:'background',process:'all',paused:false}));
  else dialog.showModal();
 });
 backgroundEl('#background-cancel').addEventListener('click',()=>dialog.close());
 backgroundEl('#background-confirm-stop').addEventListener('click',()=>{dialog.close();backgroundRun(()=>backgroundSend({kind:'background',process:'all',paused:true}));});
 backgroundRun();
}
startBackground();
