// «Настройки» (AIR-1188): the values. The only control is the notification switches (the existing /api/notification-settings); everything else is read from the owner-only /api/admin/settings/values and shown, never edited.
// A switch is disabled until a valid read; one write at a time; an unconfirmed write is said, followed by a read, and never resent.
const SETTINGS_KINDS=[['anticipated','«Особо жду»'],['find','Находки'],['person','Люди']];
const settingsEscape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const settingsSet=value=>value?'задан':'не задан';
const settingsClock=time=>String(time.hour).padStart(2,'0')+':'+String(time.minute).padStart(2,'0');
const settingsNumber=value=>String(value).replace('.',',');
const settingsRow=([title,value,note])=>`<li><div>${title}${note?`<small>${note}</small>`:''}</div><span class="set-value">${settingsEscape(value)}</span></li>`;
const settingsGroup=(title,rows)=>`<h2 class="set-group">${title}</h2><ul class="set-box">${rows.map(settingsRow).join('')}</ul>`;
function settingsSwitchesHtml(switches,busy){
 if(!switches)return '<p class="muted">Переключатели не прочитаны.</p>';
 // The server lists `person` only once its storage exists (ADR 0291 stage 2).
 return `<ul class="set-box">${SETTINGS_KINDS.filter(([kind])=>kind in switches).map(([kind,label])=>`<li><label class="set-switch"><span>${label}</span><input type="checkbox" data-setting="${kind}"${switches[kind]?' checked':''}${busy?' disabled':''}></label></li>`).join('')}</ul>`;
}
function settingsValuesHtml(values){
 if(!values)return '<p class="muted">Значения не прочитаны: что сейчас настроено, неизвестно.</p>';
 const {set,features,rules,schedule,technical}=values,on=(value,yes,no,other='неизвестно')=>value==='on'?yes:value==='off'?no:other;
 const localization=on(features.localization,'включены','выключены',features.localization==='shadow'?'пробный режим':'неизвестно');
 const transport={telegram:'Telegram',webhook:'вебхук'}[features.monitorTransport]||'канал неизвестен';
 return settingsGroup('Доступ',[['Владелец',values.owner,'только этот адрес может менять'],['Вход через Cloudflare Access',settingsSet(set.access)]])
  +settingsGroup('Ключи и адреса',[['Адрес программы (XML)',settingsSet(set.epgXmlUrl)],['Пользователь Letterboxd',values.letterboxdUsername??'не задан'],['Токен TMDB',settingsSet(set.tmdbToken)],['Бот и чат Telegram',set.telegram?'заданы':'не заданы'],['Проверка «сайт жив»',settingsSet(set.heartbeat),'внешний сервис']])
  +settingsGroup('Расписание и правила',[['Программа передач','с '+settingsClock(schedule.epg)],['Letterboxd',schedule.letterboxd.map(settingsClock).join(' · ')],
   ['Находка',`от ${settingsNumber(rules.findRating.toFixed(1))} или от ${settingsNumber(rules.findHighRating.toFixed(1))} уверенно`],['Повторное напоминание, дней без показов',`${rules.gapDays} · «Особо жду» ${rules.anticipatedGapDays}`]])
  +settingsGroup('Функции',[['Сообщения о сбоях',on(features.monitor,'включены, '+transport,'выключены')],['Импорт архива Letterboxd',on(features.archiveImport,'включён','выключен')],['Проверка русских имён',on(features.personNameCheck,'включена','выключена')],['Новые правила русских названий',localization]])
  +`<details><summary>Технические</summary><ul class="set-box">${[['Ссылки на источники показов',on(technical.availabilitySourceRefs,'включены','выключены')],['Ожидание нижней сводки',settingsNumber(technical.footerTimeoutMs/1000)+' с']].map(settingsRow).join('')}</ul></details>`;
}
if(typeof document!=='undefined')startSettings();
function startSettings(){
 const el=selector=>document.querySelector(selector),state={switches:null,values:null,busy:true,notice:'Читаем…'};
 async function call(path,options){
  try{const response=await fetch(path,{cache:'no-store',...options});return response.ok?await response.json():null;}catch{return null;}
 }
 const switchesOf=body=>body?.contract==='notification-settings/1'&&Array.isArray(body.settings)?Object.fromEntries(body.settings.map(row=>[row.kind,!!row.enabled])):null;
 function render(){
  el('#settings-notifications').innerHTML=settingsSwitchesHtml(state.switches,state.busy);
  el('#settings-values').innerHTML=settingsValuesHtml(state.values);
  const status=el('#settings-status');status.textContent=state.notice;status.hidden=!state.notice;
 }
 el('#settings-notifications').addEventListener('change',async event=>{
  const box=event.target.closest('[data-setting]');
  if(!box||state.busy)return;
  const kind=box.getAttribute('data-setting'),enabled=box.checked;
  state.busy=true;state.notice='';state.switches={...state.switches,[kind]:enabled};render();
  const answer=switchesOf(await call('/api/notification-settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind,enabled})}));
  if(answer)state.switches=answer;
  else{state.switches=switchesOf(await call('/api/notification-settings'));state.notice=state.switches?'Изменение не подтверждено. Ниже то, что записано сейчас.':'Изменение не подтверждено, и переключатели не прочитаны.';}
  state.busy=false;render();
 });
 Promise.all([call('/api/notification-settings'),call('/api/admin/settings/values')]).then(([switches,values])=>{
  state.switches=switchesOf(switches);state.values=values?.contract==='admin-settings-values/1'?values:null;
  state.busy=false;state.notice='';render();
 });
}
