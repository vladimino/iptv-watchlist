// /admin/settings (card CU, AIR-611; AIR-1157, ADR 0303): the background processes with their switches and the films that need the owner. Two GETs on open, one explicit POST per click (every pause and resume asks first), and a read
// after EVERY answer. Reads and writes are SERIALIZED by one `busy` flag. A failed read enables nothing. Nothing is stored in the browser and nothing is resubmitted automatically.
const settingsLive={background:null,catalog:null,busy:false,pending:null};
const settingsEl=selector=>document.querySelector(selector);
function settingsSay(text){
 const node=settingsEl('#background-outcome');
 node.textContent=text;
 node.hidden=!text;
}
function settingsRender(){
 const {background,catalog,busy}=settingsLive;
 settingsEl('#background-list').innerHTML=backgroundRowsHtml(backgroundRows(background,catalog));
 const attention=catalog?.configured===false?'':busy&&!catalog?'':catalogSettingsAttentionHtml(catalog);
 settingsEl('#settings-attention').innerHTML=attention;
 settingsEl('#settings-attention-section').hidden=!attention;
 if(busy)for(const button of document.querySelectorAll('.background-button'))button.disabled=true;
 const notice=settingsEl('#background-notice'),text=busy&&!background?'Читаем состояние…':backgroundNotice(background);
 notice.textContent=text;
 notice.hidden=!text;
 const stopped=background?.stopAll?.paused===true;
 settingsEl('#background-banner').hidden=!stopped;
 settingsEl('#background-banner-title').textContent=backgroundBanner(background);
 const resume=settingsEl('#background-resume-all');
 resume.innerHTML=BACKGROUND_ICON.resume+'<span>Возобновить всё</span>';
 resume.disabled=busy;
 const stop=settingsEl('#background-stop');
 stop.innerHTML=BACKGROUND_ICON.stop+'<span>Остановить всё фоновое</span>';
 stop.hidden=stopped;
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
// Every pause and resume goes through one popup: nothing is sent until its button is pressed.
function settingsAsk(action,confirm){
 if(settingsLive.busy)return;
 settingsLive.pending=action;
 settingsEl('#background-confirm-title').textContent=confirm.title;
 settingsEl('#background-confirm-text').textContent=confirm.text;
 const yes=settingsEl('#background-confirm-yes');
 yes.innerHTML=BACKGROUND_ICON[confirm.resume?'resume':'pause']+'<span>'+confirm.button+'</span>';
 yes.className='background-button '+(confirm.resume?'is-resume':'is-pause');
 settingsEl('#background-confirm').showModal();
}
function settingsConfirmed(){
 const action=settingsLive.pending;
 settingsLive.pending=null;
 settingsEl('#background-confirm').close();
 if(!action||settingsLive.busy)return;
 settingsSay('');
 settingsRun(()=>action.kind==='catalog'?settingsSendCatalog({action:action.action,expectedRevision:action.revision,requestId:catalogSettingsRequestId()}):settingsSendPause(action));
}
function startSettings(){
 settingsEl('#background-list').addEventListener('click',event=>{
  const button=event.target?.closest?.('[data-row]');
  if(!button||settingsLive.busy)return;
  const row=backgroundRows(settingsLive.background,settingsLive.catalog)[Number(button.getAttribute('data-row'))];
  if(row?.action)settingsAsk(row.action,row.confirm);
 });
 settingsEl('#settings-attention').addEventListener('click',event=>{
  const button=event.target?.closest?.('[data-retry-index]');
  if(!button||settingsLive.busy)return;
  const body=catalogSettingsRetryBody(settingsLive.catalog,Number(button.getAttribute('data-retry-index')),catalogSettingsRequestId());
  if(!body)return;
  settingsSay('');
  settingsRun(()=>settingsSendCatalog(body));
 });
 settingsEl('#background-stop').addEventListener('click',()=>settingsAsk({kind:'background',process:'all',paused:true},backgroundConfirm('all','',false)));
 settingsEl('#background-resume-all').addEventListener('click',()=>settingsAsk({kind:'background',process:'all',paused:false},backgroundConfirm('all','',true)));
 settingsEl('#background-cancel').addEventListener('click',()=>{settingsLive.pending=null;settingsEl('#background-confirm').close();});
 settingsEl('#background-confirm-yes').addEventListener('click',settingsConfirmed);
 settingsRun();
}
startSettings();
