// «Настройки» (AIR-1188): the values, the notification switches (/api/notification-settings) and, per ADR 0291 amendment 5, the owner's own values: the programme address,
// the find thresholds and the reminder days (owner-only /api/admin/settings/values). Every change asks first and names what follows.
// Nothing is enabled until a valid read; one write at a time; an unconfirmed write is said, followed by a read, and never resent.
const SETTINGS_KINDS=[['anticipated','«Особо жду»'],['find','Находки'],['person','Люди']];
const settingsEscape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const settingsSet=value=>value?'задан':'не задан';
const settingsClock=time=>String(time.hour).padStart(2,'0')+':'+String(time.minute).padStart(2,'0');
const settingsNumber=value=>String(value).replace('.',',');
function settingsSwitchesHtml(switches,busy){
 if(!switches)return '<p class="muted">Переключатели не прочитаны.</p>';
 // The server lists `person` only once its storage exists (ADR 0291 stage 2).
 return `<ul class="set-box">${SETTINGS_KINDS.filter(([kind])=>kind in switches).map(([kind,label])=>`<li><label class="set-switch"><span>${label}</span><input type="checkbox" data-setting="${kind}"${switches[kind]?' checked':''}${busy?' disabled':''}></label></li>`).join('')}</ul>`;
}
const SETTINGS_EDITS={
 'epg.xml_url':{title:'Адрес программы (XML)',url:true},
 'find.rating':{title:'Находка: оценка от',rating:true},
 'find.high_rating':{title:'Находка при уверенном прогнозе: оценка от',rating:true},
 'reminder.gap_days':{title:'Повторное напоминание: дней без показов',days:true,min:14,hint:'не меньше 14'},
 'reminder.anticipated_gap_days':{title:'То же для «Особо жду», дней',days:true}
};
const SETTINGS_ORDER_ERRORS={
 'find.high_rating':'Не больше обычного порога находки: ','find.rating':'Не меньше порога для уверенного прогноза: ',
 'reminder.anticipated_gap_days':'Не больше, чем для остальных фильмов: ','reminder.gap_days':'Не меньше, чем для «Особо жду»: '
};
const settingsShown=(key,value)=>SETTINGS_EDITS[key].rating?settingsNumber(value.toFixed(1)):String(value);
// -> {value} | {error}
function settingsParse(key,text){
 const edit=SETTINGS_EDITS[key],raw=String(text??'').trim();
 if(edit.url){
  let parsed=null;try{parsed=new URL(raw);}catch{/* said below */}
  if(!parsed||raw.length>2000||/\s/.test(raw)||parsed.protocol!=='https:'||!parsed.hostname.includes('.')||parsed.username||parsed.password)return {error:'Нужен полный адрес, который начинается с https://'};
  return {value:raw};
 }
 const value=Number(raw.replace(',','.'));
 if(edit.rating)return /^\d([.,]\d)?$/.test(raw)&&value>=1&&value<=5?{value}:{error:'Нужна оценка от 1,0 до 5,0, не больше одного знака после запятой'};
 const min=edit.min??1;
 return /^\d{1,2}$/.test(raw)&&value>=min&&value<=90?{value}:{error:`Нужно целое число от ${min} до 90`};
}
// What the owner is asked before the write. `next` is the value that will be in force, null for the built-in address.
function settingsConsequence(key,next,current){
 if(SETTINGS_EDITS[key].url){
  const tail=' Если новый файл заметно беднее прежнего, программа не обновится и останется старой. Каналы с другими номерами придётся загрузить заново.';
  return next===null?'Со следующей загрузки программа снова будет читаться по исходному адресу.'+tail
   :'Со следующей загрузки программа будет читаться с '+new URL(next).hostname+'.'+tail;
 }
 const change=`Было ${settingsShown(key,current)}, станет ${settingsShown(key,next)}. `,down=next<current;
 if(SETTINGS_EDITS[key].rating)return change+(down?'Находок станет больше, и несколько могут прийти сразу по фильмам, которые уже в программе. Находка по фильму приходит только один раз.':'Находок станет меньше. Пришедшие уведомления останутся.');
 return change+(down?'Напоминания о вернувшихся в программу фильмах будут приходить чаще.':'Напоминания о вернувшихся в программу фильмах будут приходить реже. Пришедшие останутся.');
}
const settingsRow=([title,value,note,extra=''])=>`<li><div>${title}${note?`<small>${note}</small>`:''}</div><span class="set-value">${settingsEscape(value)}</span>${extra}</li>`;
const settingsGroup=(title,rows)=>`<h2 class="set-group">${title}</h2><ul class="set-box">${rows.map(row=>typeof row==='string'?row:settingsRow(row)).join('')}</ul>`;
function settingsEditRow(key,values,view){
 const edit=SETTINGS_EDITS[key],item=values.editable?.available?values.editable.items[key]:null;
 const number=edit.url?null:values.rules?.[{'find.rating':'findRating','find.high_rating':'findHighRating','reminder.gap_days':'gapDays','reminder.anticipated_gap_days':'anticipatedGapDays'}[key]];
 const shown=edit.url?(values.set.epgXmlUrl===null?'неизвестно':settingsSet(values.set.epgXmlUrl)):number===undefined?'неизвестно':settingsShown(key,number);
 if(!item)return settingsRow([edit.title,shown]);
 const off=view.busy?' disabled':'';
 if(view.editing===key)return `<li class="set-editing"><form data-form="${key}" novalidate><label for="set-input">${edit.title}${edit.hint?` (${edit.hint})`:''}</label><input id="set-input" name="value" ${edit.url?'type="url" inputmode="url" placeholder="https://"':'type="text" inputmode="'+(edit.rating?'decimal':'numeric')+'"'} autocomplete="off" spellcheck="false" value="${settingsEscape(view.draft)}"${view.error?' aria-invalid="true" aria-describedby="set-error"':''}${off}><button type="submit" class="set-button set-primary"${off}>Сохранить</button><button type="button" class="set-button" data-cancel${off}>Отмена</button>${view.error?`<p id="set-error" class="set-error" role="alert">${settingsEscape(view.error)}</p>`:''}</form></li>`;
 const reset=item.custom?`<button type="button" class="set-link" data-reset="${key}"${off}>${edit.url?'Вернуть исходный':'Вернуть '+settingsShown(key,item.default)}</button>`:'';
 const note=view.note?.key===key?`<p class="set-error" role="status">${settingsEscape(view.note.text)}</p>`:'';
 return settingsRow([edit.title,shown,edit.hint,`<span class="set-actions"><button type="button" class="set-button" data-edit="${key}" aria-label="Изменить: ${edit.title}"${off}>Изменить</button>${reset}</span>${note}`]);
}
function settingsValuesHtml(values,view={}){
 if(!values)return '<p class="muted">Значения не прочитаны: что сейчас настроено, неизвестно.</p>';
 const {set,features,schedule,technical}=values,on=(value,yes,no,other='неизвестно')=>value==='on'?yes:value==='off'?no:other;
 const localization=on(features.localization,'включены','выключены',features.localization==='shadow'?'пробный режим':'неизвестно');
 const transport={telegram:'Telegram',webhook:'вебхук'}[features.monitorTransport]||'канал неизвестен';
 const edit=key=>settingsEditRow(key,values,view);
 return settingsGroup('Доступ',[['Владелец',values.owner,'только этот адрес может менять'],['Вход через Cloudflare Access',settingsSet(set.access)]])
  +settingsGroup('Находки и напоминания',['find.rating','find.high_rating','reminder.gap_days','reminder.anticipated_gap_days'].map(edit))
  +settingsGroup('Ключи и адреса',[edit('epg.xml_url'),['Пользователь Letterboxd',values.letterboxdUsername??'не задан'],['Токен TMDB',settingsSet(set.tmdbToken)],['Бот и чат Telegram',set.telegram?'заданы':'не заданы'],['Проверка «сайт жив»',settingsSet(set.heartbeat),'внешний сервис']])
  +settingsGroup('Расписание',[['Программа передач','с '+settingsClock(schedule.epg)],['Letterboxd',schedule.letterboxd.map(settingsClock).join(' · ')]])
  +settingsGroup('Функции',[['Сообщения о сбоях',on(features.monitor,'включены, '+transport,'выключены')],['Импорт архива Letterboxd',on(features.archiveImport,'включён','выключен')],['Проверка русских имён',on(features.personNameCheck,'включена','выключена')],['Новые правила русских названий',localization]])
  +`<details><summary>Технические</summary><ul class="set-box">${[['Ожидание нижней сводки',settingsNumber(technical.footerTimeoutMs/1000)+' с']].map(settingsRow).join('')}</ul></details>`;
}
if(typeof document!=='undefined')startSettings();
function startSettings(){
 const el=selector=>document.querySelector(selector),state={switches:null,values:null,busy:true,notice:'Читаем…',editing:null,draft:'',error:'',note:null,pending:null};
 async function call(path,options){
  try{const response=await fetch(path,{cache:'no-store',...options});return response.ok?await response.json():null;}catch{return null;}
 }
 const switchesOf=body=>body?.contract==='notification-settings/1'&&Array.isArray(body.settings)?Object.fromEntries(body.settings.map(row=>[row.kind,!!row.enabled])):null;
 const valuesOf=body=>body?.contract==='admin-settings-values/1'?body:null;
 function render(){
  el('#settings-notifications').innerHTML=settingsSwitchesHtml(state.switches,state.busy);
  el('#settings-values').innerHTML=settingsValuesHtml(state.values,state);
  const locked=state.values?.editable&&!state.values.editable.available?(state.values.editable.reason==='schema_missing'?'Менять значения пока нельзя: база ещё не обновлена.':'Сохранённые значения не прочитаны.'):'';
  const status=el('#settings-status');status.textContent=state.notice||locked;status.hidden=!status.textContent;
 }
 const itemOf=key=>state.values.editable.items[key];
 const ruleOf=key=>state.values.rules?.[{'find.rating':'findRating','find.high_rating':'findHighRating','reminder.gap_days':'gapDays','reminder.anticipated_gap_days':'anticipatedGapDays'}[key]];
 function ask(key,value,expectedRevision){
  const current=ruleOf(key),next=value===null&&!SETTINGS_EDITS[key].url?itemOf(key).default:value;
  state.pending={key,value,expectedRevision};
  el('#settings-confirm-title').textContent=SETTINGS_EDITS[key].title;
  el('#settings-confirm-text').textContent=settingsConsequence(key,next,current);
  el('#settings-confirm').showModal();
 }
 async function write({key,value,expectedRevision}){
  state.busy=true;state.note=null;state.notice='';render();
  let status=0,body=null;
  try{
   const response=await fetch('/api/admin/settings/values',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-IPTV-Admin-Action':'owner_setting'},body:JSON.stringify({key,value,expectedRevision})});
   status=response.status;body=await response.json();
  }catch{/* unconfirmed, said below */}
  const applied=status===200&&body?.outcome==='applied';
  let values=valuesOf(body?.values),text=applied?'Сохранено.':'';
  if(!applied){
   values=values||valuesOf(await call('/api/admin/settings/values'));
   text=status===409&&body?.outcome==='rejected'?'Значение уже изменилось. Показано то, что записано сейчас.'
    :body?.code==='conflicting_values'?SETTINGS_ORDER_ERRORS[key]+settingsShown(body.other,body.otherValue)
    :body?.error==='schema_missing'||body?.error==='invalid_value'?'Не сохранено.'
    :values?'Изменение не подтверждено. Показано то, что записано сейчас.':'Изменение не подтверждено, и значения не прочитаны.';
  }
  state.values=values;state.busy=false;
  if(applied||values)state.editing=null;
  state.note={key,text};
  if(!values)state.notice=text;
  render();
 }
 el('#settings-values').addEventListener('click',event=>{
  if(state.busy)return;
  const at=name=>event.target.closest(`[${name}]`)?.getAttribute(name);
  const edit=at('data-edit'),reset=at('data-reset');
  if(edit){state.editing=edit;state.draft=SETTINGS_EDITS[edit].url?'':settingsShown(edit,ruleOf(edit));state.error='';state.note=null;render();el('#set-input')?.focus();}
  else if(reset)ask(reset,null,itemOf(reset).revision);
  else if(event.target.closest('[data-cancel]')){state.editing=null;state.error='';render();}
 });
 el('#settings-values').addEventListener('input',event=>{if(event.target.id==='set-input')state.draft=event.target.value;});
 el('#settings-values').addEventListener('submit',event=>{
  event.preventDefault();
  const key=state.editing;
  if(state.busy||!key)return;
  const answer=settingsParse(key,state.draft);
  state.error=answer.error||'';
  if(answer.error){render();return;}
  // The same number as now changes nothing.
  if(!SETTINGS_EDITS[key].url&&answer.value===ruleOf(key)){state.editing=null;render();return;}
  ask(key,answer.value,itemOf(key).revision);
 });
 el('#settings-confirm-no').addEventListener('click',()=>{state.pending=null;el('#settings-confirm').close();});
 el('#settings-confirm').addEventListener('cancel',()=>{state.pending=null;});
 el('#settings-confirm-yes').addEventListener('click',()=>{
  const pending=state.pending;state.pending=null;el('#settings-confirm').close();
  if(pending&&!state.busy)return write(pending);
 });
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
  state.switches=switchesOf(switches);state.values=valuesOf(values);
  state.busy=false;state.notice='';render();
 });
}
