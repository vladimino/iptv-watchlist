// /admin/settings (card CU, AIR-611; AIR-1157, ADR 0303): the background processes with their switches and the films that need the owner. Two GETs on open, one explicit POST per click (a stop-all asks first), and a read
// after EVERY answer. Reads and writes are SERIALIZED by one `busy` flag. A failed read enables nothing. Nothing is stored in the browser and nothing is resubmitted automatically.
const settingsLive={background:null,catalog:null,busy:false};
const settingsEl=selector=>document.querySelector(selector);
function settingsSay(text){
 const node=settingsEl('#background-outcome');
 node.textContent=text;
 node.hidden=!text;
}
function settingsRender(){
 const {background,catalog,busy}=settingsLive;
 settingsEl('#background-list').innerHTML=backgroundRowsHtml(backgroundRows(background,catalog));
 const attention=catalog?catalogSettingsAttentionHtml(catalog):'';
 settingsEl('#settings-attention').innerHTML=attention;
 settingsEl('#settings-attention-section').hidden=!attention;
 if(busy)for(const button of document.querySelectorAll('.background-button'))button.disabled=true;
 const notice=settingsEl('#background-notice'),text=busy&&!background?'Читаем состояние…':backgroundNotice(background);
 notice.textContent=text;
 notice.hidden=!text;
 const stop=settingsEl('#background-stop');
 stop.textContent=background?.stopAll?.paused?'Возобновить всё фоновое':'Остановить всё фоновое';
 stop.disabled=busy||!background?.available;
}
async function settingsRead(){
 const [background,catalog]=await Promise.all([adminCall('/background',{}),loadCatalogSettings()]);
 settingsLive.background=background.ok&&background.body?.processes?background.body:null;
 settingsLive.catalog=catalog.ok&&catalogSettingsValidRead(catalog.body)?catalog.body:null;
}
async function settingsRun(work){
 if(settingsLive.busy)return;
 settingsLive.busy=true;
 settingsRender();
 try{await work?.();await settingsRead();}
 finally{settingsLive.busy=false;settingsRender();}
}
// The outcome line says only what the POST answer proves; the list below it is the next read.
async function settingsSendCatalog(body){
 const result=await catalogSettingsAction(body);
 if(result.evidence!=='applied'||body.action==='retry')settingsSay(catalogSettingsOutcome(result,body.action).text);
}
async function settingsSendPause(action){
 let answer=null;
 try{
  const response=await fetch('/api/admin/background',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'background_pause'},credentials:'same-origin',body:JSON.stringify({process:action.process,paused:action.paused})});
  answer=await response.json();
 }catch{/* the read that follows shows the stored state */}
 if(answer?.outcome!=='applied')settingsSay('Сервер не подтвердил команду. Ниже то, что записано сейчас.');
}
function settingsAct(action){
 if(settingsLive.busy)return;
 settingsSay('');
 settingsRun(()=>action.kind==='catalog'?settingsSendCatalog({action:action.action,expectedRevision:action.revision,requestId:catalogSettingsRequestId()}):settingsSendPause(action));
}
function startSettings(){
 settingsEl('#background-list').addEventListener('click',event=>{
  const button=event.target?.closest?.('[data-row]');
  if(!button||settingsLive.busy)return;
  const action=backgroundRows(settingsLive.background,settingsLive.catalog)[Number(button.getAttribute('data-row'))]?.action;
  if(action)settingsAct(action);
 });
 settingsEl('#settings-attention').addEventListener('click',event=>{
  const button=event.target?.closest?.('[data-retry-index]');
  if(!button||settingsLive.busy)return;
  const body=catalogSettingsRetryBody(settingsLive.catalog,Number(button.getAttribute('data-retry-index')),catalogSettingsRequestId());
  if(!body)return;
  settingsSay('');
  settingsRun(()=>settingsSendCatalog(body));
 });
 const dialog=settingsEl('#background-confirm');
 settingsEl('#background-stop').addEventListener('click',()=>{
  if(settingsLive.background?.stopAll?.paused)settingsAct({kind:'background',process:'all',paused:false});
  else dialog.showModal();
 });
 settingsEl('#background-cancel').addEventListener('click',()=>dialog.close());
 settingsEl('#background-confirm-stop').addEventListener('click',()=>{dialog.close();settingsAct({kind:'background',process:'all',paused:true});});
 settingsRun();
}
startSettings();
