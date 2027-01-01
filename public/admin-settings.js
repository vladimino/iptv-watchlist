// «Настройки» (AIR-1188): the values, the notification switches (/api/notification-settings) and, per ADR 0291 amendment 5, the owner's own values: the programme address,
// the find thresholds and the reminder days (owner-only /api/admin/settings/values). Values are changed in place and saved together from
// one bar that names what follows. Nothing is enabled until a valid read; one write at a time; an unconfirmed write is said and followed by a read before any retry.
const SETTINGS_KINDS=[['anticipated','«Особо жду»'],['find','Исключительные находки'],['person','Люди'],['rare','Редкий гость в Watchlist'],['rare_find','Редкий гость вне Watchlist']];
const settingsEscape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
// Each switch carries the mark of its reason, as the notification groups draw it (public/notifications.js).
const settingsMark=kind=>typeof Notifications!=='undefined'?`<span class="set-mark is-${kind}">${Notifications.icon(kind)}</span>`:'';
const settingsSet=value=>value?'задан':'не задан';
const settingsClock=time=>String(time.hour).padStart(2,'0')+':'+String(time.minute).padStart(2,'0');
const settingsNumber=value=>String(value).replace('.',',');
function settingsSwitchesHtml(switches,busy){
 if(!switches)return '<p class="muted">Переключатели не прочитаны.</p>';
 // The server lists `person` only once its storage exists (ADR 0291 stage 2).
 return `<ul class="set-box">${SETTINGS_KINDS.filter(([kind])=>kind in switches).map(([kind,label])=>`<li><label class="set-switch"><span>${settingsMark(kind)}${label}</span><input type="checkbox" data-setting="${kind}"${switches[kind]?' checked':''}${busy?' disabled':''}></label></li>`).join('')}</ul>`;
}
// The stepper rows: `key` of the stored setting, `rule` of the values answer.
const SETTINGS_NUMBERS={
 r:{key:'find.rating',rule:'findRating',name:'Обычный прогноз',rating:true,why:v=>`Уведомить от <b>${v} ★</b>`,min:cur=>cur.h,max:()=>5,low:'не ниже уверенного',top:'максимум'},
 h:{key:'find.high_rating',rule:'findHighRating',name:'Уверенный прогноз',rating:true,why:v=>`Уведомить уже от <b>${v} ★</b>`,min:()=>1,max:cur=>cur.r,low:'минимум',top:'не выше обычного'},
 g:{key:'reminder.gap_days',rule:'gapDays',name:'Обычные фильмы',why:(v,n)=>`После паузы в <b>${v} ${settingsDays(n)}</b>`,min:cur=>Math.max(14,cur.a),max:()=>90,low:'минимум 14',top:'максимум 90'},
 a:{key:'reminder.anticipated_gap_days',rule:'anticipatedGapDays',name:'«Особо жду»',why:(v,n)=>`После паузы в <b>${v} ${settingsDays(n)}</b>`,min:()=>1,max:cur=>Math.min(90,cur.g),low:'минимум 1',top:'не больше обычных'},
 // The home «Находки» block: not a notification.
 m:{key:'home_finds.rating',rule:'findsRating',name:'Прогноз',rating:true,why:v=>`От <b>${v} ★</b>`,min:()=>1,max:()=>5,low:'минимум',top:'максимум'},
 c:{key:'home_finds.chance',rule:'findsChance',name:'Шанс 4+, %',step:5,why:v=>`От <b>${v}%</b>`,min:()=>1,max:()=>99,low:'минимум',top:'максимум'},
 n:{key:'home_finds.cards',rule:'findsCards',name:'Карточек',why:v=>`Не больше <b>${v}</b>`,min:()=>1,max:()=>12,low:'минимум',top:'максимум'},
 // The limits of the «Списки» overview (AIR-1264): what the two overview tabs count as near the end.
 p:{key:'collections.near_percent',rule:'collectionsNearPercent',name:'«Почти завершены»',why:v=>`Осталось меньше <b>${v} %</b>`,min:()=>1,max:()=>50,low:'минимум',top:'максимум'},
 f:{key:'collections.few_count',rule:'collectionsFewCount',name:'«Осталось мало»',digits:3,why:(v,n)=>`Осталось меньше <b>${v} ${n%10===1&&n%100!==11?'фильма':'фильмов'}</b>`,min:()=>1,max:()=>999,low:'минимум',top:'максимум'}
};
const SETTINGS_LISTS=['p','f'];
const SETTINGS_HOME=['m','c','n'];
const settingsDays=n=>n%10===1&&n%100!==11?'день':n%10>1&&n%10<5&&(n%100<12||n%100>14)?'дня':'дней';
// Where one press of «−» or «+» takes the value, or null when it cannot move that way. A rating moves along the half-star grid: a stored value
// between two marks goes to the next one, and a limit set by a paired value between two marks never turns the press round.
function settingsStep(id,direction,cur){
 const field=SETTINGS_NUMBERS[id],value=cur[id];
 const low=field.rating?Math.ceil(field.min(cur)*2)/2:field.min(cur),high=field.rating?Math.floor(field.max(cur)*2)/2:field.max(cur);
 const target=field.rating?(direction>0?Math.floor(value*2)+1:Math.ceil(value*2)-1)/2:value+direction*(field.step??1);
 const next=Math.min(high,Math.max(low,target));
 return (next-value)*direction>0?next:null;
}
const settingsShown=(id,value)=>SETTINGS_NUMBERS[id].rating?settingsNumber(value.toFixed(1)):String(value);
const settingsUrlValid=raw=>{
 try{const url=new URL(raw);return raw.length<=2000&&!/\s/.test(raw)&&url.protocol==='https:'&&url.hostname.includes('.')&&!url.username&&!url.password;}catch{return false;}
};
// Why the row cannot be saved, or ''. `text` is what was typed, if anything.
function settingsProblem(id,cur,text){
 const field=SETTINGS_NUMBERS[id],value=cur[id];
 if(text!==undefined&&!(field.rating?/^\d([.,][05])?$/:field.digits===3?/^\d{1,3}$/:/^\d{1,2}$/).test(text.trim()))return field.rating?'шаг 0,5: например, 4,5':'целое число';
 if(value<field.min(cur))return id==='g'&&value<14?'меньше 14 нельзя':'не меньше '+settingsShown(id,field.min(cur));
 return value>field.max(cur)?'не больше '+settingsShown(id,field.max(cur)):'';
}
// The order of the single writes: every step keeps «уверенный ≤ обычный» and «особо жду ≤ обычные», so the server takes each one.
function settingsOrder(changes,saved){
 const order=[];
 for(const [low,high] of [['h','r'],['a','g']]){
  const pair=high in changes&&changes[high]>saved[high]?[high,low]:[low,high];
  order.push(...pair.filter(id=>id in changes));
 }
 order.push(...[...SETTINGS_HOME,...SETTINGS_LISTS].filter(id=>id in changes));
 if('url' in changes)order.push('url');
 return order;
}
function settingsEffect(changes,saved){
 const said=[],moved=ids=>ids.filter(id=>id in changes);
 if('url' in changes)said.push((changes.url===null?'Со следующей загрузки программа снова будет читаться по исходному адресу.':'Новый адрес заработает со следующей загрузки.')+' Если файл окажется беднее, останется старая программа.');
 const ratings=moved(['r','h']),days=moved(['g','a']);
 if(ratings.length)said.push(ratings.some(id=>changes[id]<saved[id])?'Исключительных находок станет больше — несколько могут прийти сразу.':'Исключительных находок станет меньше. Уже пришедшие останутся.');
 if(days.length)said.push(days.some(id=>changes[id]<saved[id])?'Напоминания будут приходить чаще.':'Напоминания будут приходить реже.');
 if(moved(SETTINGS_HOME).length)said.push('Блок на главной изменится при следующей загрузке.');
 if(moved(SETTINGS_LISTS).length)said.push('Обзор списков изменится при следующей загрузке.');
 return said.join(' ');
}
const settingsCount=n=>n+' '+(n===1?'изменение не сохранено':n<5?'изменения не сохранены':'изменений не сохранено');
const settingsStepRow=id=>{const {name,rating}=SETTINGS_NUMBERS[id];return `<li class="sv-row" id="row-${id}"><div class="sv-text"><label class="sv-name" for="i-${id}">${name}</label><div class="sv-why" id="w-${id}"></div></div><div class="sv-ctl sv-step"><button type="button" id="dec-${id}" data-step="${id}:-1" aria-label="${name}: меньше">−</button><input id="i-${id}" data-field="${id}" role="spinbutton" inputmode="${rating?'decimal':'numeric'}" autocomplete="off" aria-describedby="w-${id} c-${id}"><button type="button" id="inc-${id}" data-step="${id}:1" aria-label="${name}: больше">+</button></div><div class="sv-cap" id="c-${id}" aria-live="polite"></div></li>`;};
const SETTINGS_URL_ROW='<li class="sv-row addr" id="row-url"><div class="sv-text"><label class="sv-name" for="i-url">Адрес программы (XML)</label><div class="sv-why" id="w-url">Отсюда берётся программа передач</div></div><div class="sv-url"><input id="i-url" data-field="url" type="url" inputmode="url" autocomplete="off" spellcheck="false" aria-describedby="w-url c-url"></div><div class="sv-cap" id="c-url" aria-live="polite"></div></li>';
const settingsRow=([title,value,note,extra=''])=>`<li><div>${title}${note?`<small>${note}</small>`:''}</div><span class="set-value">${settingsEscape(value)}</span>${extra}</li>`;
const settingsGroup=(title,rows)=>`<h2 class="set-group">${title}</h2><ul class="set-box">${rows.map(row=>typeof row==='string'?row:settingsRow(row)).join('')}</ul>`;
function settingsValuesHtml(values){
 if(!values)return '<p class="muted">Значения не прочитаны: что сейчас настроено, неизвестно.</p>';
 const {set,features,schedule,technical}=values,on=(value,yes,no,other='неизвестно')=>value==='on'?yes:value==='off'?no:other;
 const localization=on(features.localization,'включены','выключены',features.localization==='shadow'?'пробный режим':'неизвестно');
 const transport={telegram:'Telegram',webhook:'вебхук'}[features.monitorTransport]||'канал неизвестен';
 const editable=values.editable?.available&&values.rules;
 // Without the table (or without a read) the values are only shown.
 const number=id=>editable?settingsStepRow(id):[SETTINGS_NUMBERS[id].name,values.rules?settingsShown(id,values.rules[SETTINGS_NUMBERS[id].rule]):'неизвестно'];
 const address=editable?SETTINGS_URL_ROW:['Адрес программы (XML)',set.epgXmlUrl===null?'неизвестно':settingsSet(set.epgXmlUrl)];
 return settingsGroup('Списки',SETTINGS_LISTS.map(number))
  +settingsGroup('Доступ',[['Владелец',values.owner,'только этот адрес может менять'],['Вход через Cloudflare Access',settingsSet(set.access)]])
  +settingsGroup(settingsMark('find')+'Порог исключительной находки',['r','h'].map(number))
  +settingsGroup('Напоминать снова',['g','a'].map(number))
  +settingsGroup('«Находки» на главной',SETTINGS_HOME.map(number))
  +settingsGroup('Ключи и адреса',[address,['Пользователь Letterboxd',values.letterboxdUsername??'не задан'],['Токен TMDB',settingsSet(set.tmdbToken)],['Бот и чат Telegram',set.telegram?'заданы':'не заданы'],['Проверка «сайт жив»',settingsSet(set.heartbeat),'внешний сервис']])
  +settingsGroup('Расписание',[['Программа передач','с '+settingsClock(schedule.epg)],['Letterboxd',schedule.letterboxd.map(settingsClock).join(' · ')]])
  +settingsGroup('Функции',[['Сообщения о сбоях',on(features.monitor,'включены, '+transport,'выключены')],['Импорт архива Letterboxd',on(features.archiveImport,'включён','выключен')],['Новые правила русских названий',localization]])
  +`<details><summary>Технические</summary><ul class="set-box">${[['Ожидание нижней сводки',settingsNumber(technical.footerTimeoutMs/1000)+' с']].map(settingsRow).join('')}</ul></details>`;
}
if(typeof document!=='undefined')startSettings();
function startSettings(){
 const el=selector=>document.querySelector(selector);
 // `draft` holds only what differs from the stored values (url: a new address, or null for the built-in one); `typed` what is in a number field being typed.
 // `batch` is all that a failed save leaves behind: what it stored (`sent`, with the values `before`), whether the address was the owner's own (`custom`) and the one write
 // whose outcome is unknown (`unsure`). It lives only while something of that save still waits in the draft.
 const state={switches:null,values:null,busy:true,notice:'Читаем…',draft:{},typed:{},phase:'idle',failure:'',undo:null,stale:false,batch:null};
 async function call(path,options){
  try{const response=await fetch(path,{cache:'no-store',...options});return response.ok?await response.json():null;}catch{return null;}
 }
 const switchesOf=body=>body?.contract==='notification-settings/1'&&Array.isArray(body.settings)?Object.fromEntries(body.settings.map(row=>[row.kind,!!row.enabled])):null;
 const valuesOf=body=>body?.contract==='admin-settings-values/1'?body:null;
 const editable=()=>!!(state.values?.editable?.available&&state.values.rules);
 const savedOf=values=>Object.fromEntries(Object.entries(SETTINGS_NUMBERS).map(([id,field])=>[id,values.rules[field.rule]]));
 const curOf=()=>{const saved=savedOf(state.values);return Object.fromEntries(Object.keys(saved).map(id=>[id,state.draft[id]??saved[id]]));};
 // The waiting value of this field may or may not be stored.
 const unsure=id=>{const write=state.batch?.unsure;return !!write&&write.id===id&&state.draft[id]===write.value;};
 const doubt=()=>state.stale||!!state.batch?.unsure&&unsure(state.batch.unsure.id);
 const problems=cur=>{
  const found={};
  for(const id in SETTINGS_NUMBERS){const text=state.typed[id];if(id in state.draft||text!==undefined){const said=settingsProblem(id,cur,text);if(said)found[id]=said;}}
  if(typeof state.draft.url==='string'&&!settingsUrlValid(state.draft.url))found.url='Нужен полный адрес, начинается с https://';
  return found;
 };
 function paintRows(bad,cur){
  const saved=savedOf(state.values),items=state.values.editable.items;
  for(const id in SETTINGS_NUMBERS){
   const field=SETTINGS_NUMBERS[id],value=cur[id],fallback=items[field.key].default,input=el('#i-'+id),shown=settingsShown(id,value);
   el('#row-'+id).className='sv-row'+(bad[id]?' bad':value!==saved[id]?' dirty':'');
   input.value=state.typed[id]??shown;input.disabled=state.busy;
   input.setAttribute('aria-valuenow',value);input.setAttribute('aria-invalid',!!bad[id]);
   el('#w-'+id).innerHTML=field.why(shown,value);
   // A value that waits beside a failed save is named as such, with what is stored.
   el('#c-'+id).innerHTML=bad[id]?bad[id]:state.phase==='error'&&id in state.draft?(state.stale||unsure(id)?'не подтверждено':`записано ${settingsShown(id,saved[id])}`):value!==fallback?`обычно ${settingsShown(id,fallback)} · <button type="button" class="sv-reset" data-reset="${id}" aria-label="Сбросить к ${settingsShown(id,fallback)}"${state.busy?' disabled':''}>сбросить</button>`:value<=field.min(cur)?field.low:value>=field.max(cur)?field.top:'';
   el('#dec-'+id).disabled=state.busy||settingsStep(id,-1,cur)===null;el('#inc-'+id).disabled=state.busy||settingsStep(id,1,cur)===null;
  }
  const url=state.draft.url,input=el('#i-url'),custom=items['epg.xml_url'].custom;
  el('#row-url').className='sv-row addr'+(bad.url?' bad':url!==undefined?' dirty':'');
  input.value=url||'';input.disabled=state.busy;
  input.placeholder=url===null?'Будет исходный адрес':state.values.set.epgXmlUrl?'Задан и скрыт':'Не задан';
  el('#c-url').innerHTML=bad.url?bad.url:state.phase==='error'&&url!==undefined?(state.stale||unsure('url')?'Не подтверждено':'Не сохранено'):url===null?'Свой адрес будет убран':url?'Заменит нынешний после сохранения':custom?`Сейчас свой адрес · <button type="button" class="sv-reset" data-reset="url"${state.busy?' disabled':''}>вернуть исходный</button>`:'';
 }
 function paintBar(bad){
  const bar=el('#settings-bar'),count=Object.keys(state.draft).length,invalid=Object.keys(bad).length,off=state.busy?' disabled':'';
  const put=(kind,title,text,buttons='')=>{bar.className='sv-bar'+kind;bar.hidden=false;bar.innerHTML=`<div class="sv-msg"><b>${title}</b><span>${settingsEscape(text)}</span></div>${buttons?`<div class="sv-acts">${buttons}</div>`:''}`;};
  const retry=`<button type="button" data-cancel${off}>Отменить</button><button type="button" class="go" data-save${off||(invalid?' disabled':'')}>Повторить</button>`;
  if(state.phase==='saving')put('','Сохраняю…','');
  else if(state.phase==='error')put(' err','Не удалось сохранить',state.failure,retry);
  else if(count||invalid)put('',invalid?'Проверь значение':settingsCount(count),invalid?'Поле с ошибкой выделено красным.':settingsEffect(state.draft,savedOf(state.values)),`<button type="button" data-cancel>Отменить</button><button type="button" class="go" data-save${invalid?' disabled':''}>Сохранить</button>`);
  else if(state.phase==='saved'){
   const {changes,lostAddress}=state.undo;
   put(' ok','Сохранено',('url' in state.undo.done?(state.undo.done.url===null?'Исходный адрес вернётся со следующей загрузки.':'Новый адрес заработает со следующей загрузки.'):Object.keys(state.undo.done).every(id=>SETTINGS_HOME.includes(id))?'Блок на главной изменится при следующей загрузке.':Object.keys(state.undo.done).every(id=>SETTINGS_LISTS.includes(id))?'Обзор списков изменится при следующей загрузке.':'Подействует со следующей проверки.')+(lostAddress?' Прежний адрес вернуть нельзя: он скрыт.':''),Object.keys(changes).length?'<button type="button" data-undo>Вернуть как было</button>':'');
  }else{bar.hidden=true;bar.innerHTML='';}
 }
 function paint(){
  if(!editable()){el('#settings-bar').hidden=true;return;}
  const cur=curOf(),bad=problems(cur);
  paintRows(bad,cur);paintBar(bad);
 }
 function renderSwitches(){el('#settings-notifications').innerHTML=settingsSwitchesHtml(state.switches,state.busy);}
 function renderStatus(){
  const locked=state.values?.editable&&!state.values.editable.available?(state.values.editable.reason==='schema_missing'?'Менять значения пока нельзя: база ещё не обновлена.':'Сохранённые значения не прочитаны.'):'';
  const status=el('#settings-status');status.textContent=state.notice||locked;status.hidden=!status.textContent;
 }
 // The rows are built once per read of the values; afterwards they are only repainted, so focus and caret stay.
 function render(){renderSwitches();renderStatus();paint();}
 function show(values){state.values=values;el('#settings-values').innerHTML=settingsValuesHtml(values);}
 // An edit leaves a failed save behind, unless what is stored is still unknown; with nothing left waiting it is forgotten, as by «Отменить».
 function edited(){
  if(doubt())return;
  if(Object.keys(state.draft).length)state.phase='idle';else forget();
 }
 // A change that already matches what is stored is no change.
 function set(id,value){
  if(value===undefined||!state.stale&&id!=='url'&&value===savedOf(state.values)[id])delete state.draft[id];
  else state.draft[id]=value;
  edited();
 }
 function forget(){state.batch=null;state.phase='idle';state.failure='';}
 async function post(id,value,values){
  const key=id==='url'?'epg.xml_url':SETTINGS_NUMBERS[id].key,item=values.editable.items[key];
  let status=0,body=null;
  try{
   const response=await fetch('/api/admin/settings/values',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-IPTV-Admin-Action':'owner_setting'},
    body:JSON.stringify({key,value:id!=='url'&&value===item.default?null:value,expectedRevision:item.revision})});
   status=response.status;body=await response.json();
  }catch{/* unconfirmed, said below */}
  if(status===200&&body?.outcome==='applied')return {values:valuesOf(body.values),applied:true};
  const refused=status===409&&body?.outcome==='rejected'||body?.code==='conflicting_values'||body?.error==='schema_missing'||body?.error==='invalid_value';
  const failure=status===409&&body?.outcome==='rejected'?'Значение уже изменилось в другом месте.'
   :body?.code==='conflicting_values'?'Значение спорит с другим порогом.'
   :!status?'Нет связи с сайтом. Значение осталось в поле.'
   :body?.error==='schema_missing'||body?.error==='invalid_value'?'Сайт не принял значение.':'Сайт не подтвердил запись. Значение осталось в поле.';
  return {failure,unknown:!refused};
 }
 // Only a write known to be stored counts towards «Сохранено» and «Вернуть как было», and it no longer waits.
 function record(id,value,before){
  if(!(id in state.batch.sent))state.batch.before[id]=before;
  state.batch.sent[id]=value;
  if(state.draft[id]===value)delete state.draft[id];
 }
 // An unanswered write is settled by the next read, where the read can tell: a number, or the built-in address. A new address is never answered, so its doubt stays.
 function settle(values){
  const write=state.batch.unsure;
  if(!write||write.id==='url'&&write.value!==null)return;
  state.batch.unsure=null;
  if(write.id==='url'?!values.editable.items['epg.xml_url'].custom:savedOf(values)[write.id]===write.value)record(write.id,write.value,write.before);
 }
 // One write at a time, in an order the server accepts. The first failure stops; what was stored is read before anything can be sent again.
 async function save(changes,undoing=false){
  if(state.busy||!state.stale&&!Object.keys(changes).length)return;
  if(undoing)forget();
  state.busy=true;state.phase='saving';state.draft={...changes};state.typed={};render();
  let values=state.values;
  if(state.stale){
   values=valuesOf(await call('/api/admin/settings/values'));
   if(!values?.editable?.available||!values.rules)return fail('Значения не прочитаны, поэтому ничего не отправлено.');
   state.stale=false;show(values);
  }
  const batch=state.batch||={before:{},sent:{},custom:false,unsure:null};
  settle(values);
  // Whose address this save replaces: as last read, unless an earlier write of it may already be in.
  if('url' in state.draft&&!('url' in batch.sent)&&batch.unsure?.id!=='url')batch.custom=values.editable.items['epg.xml_url'].custom;
  const before=savedOf(values);
  // What the read already shows as stored is not sent again.
  for(const id in state.draft)if(id!=='url'&&state.draft[id]===before[id])delete state.draft[id];
  const order=settingsOrder(state.draft,before),total=order.length;
  let done=0;
  for(const id of order){
   const value=state.draft[id],stored=savedOf(values)[id],answer=await post(id,value,values);
   if(answer.applied){record(id,value,stored);done++;if(batch.unsure?.id===id)batch.unsure=null;}
   else if(answer.unknown)batch.unsure={id,value,before:stored};
   let next=answer.values;
   if(!next?.editable?.available||!next.rules){
    next=valuesOf(await call('/api/admin/settings/values'));
    if(!next?.editable?.available||!next.rules){state.stale=true;return fail((answer.failure||'Значения не прочитаны после записи.')+' Что записано сейчас, неизвестно.');}
   }
   values=next;show(values);
   if(answer.failure){
    settle(values);
    for(const other in state.draft)if(other!=='url'&&state.draft[other]===savedOf(values)[other])delete state.draft[other];
    if(Object.keys(state.draft).length)return fail(answer.failure+(done?` Сохранено: ${done} из ${total}.`:''));
    break;
   }
  }
  // The old address is never answered, so only the built-in one can be taken back.
  const back={},now=savedOf(values),{sent}=batch,address='url' in sent;
  // A former value in tenths cannot be written again, so it is not offered back.
  for(const id in sent)if(id!=='url'&&batch.before[id]!==now[id])back[id]=batch.before[id];
  // Its paired threshold stays too: taken back alone it could contradict the value that remains.
  for(const [one,other] of [['r','h'],['h','r']])if(one in back&&!Number.isInteger(back[one]*2)){delete back[one];delete back[other];}
  if(address&&!batch.custom&&sent.url!==null)back.url=null;
  state.draft={};state.busy=false;forget();
  state.undo={changes:back,done:sent,lostAddress:address&&batch.custom};
  if(!undoing&&Object.keys(sent).length)state.phase='saved';
  render();
 }
 function fail(text){state.busy=false;state.phase='error';state.failure=text;render();}
 const hit=(event,name)=>event.target.closest(`[${name}]`)?.getAttribute(name);
 function step(id,direction){
  const next=settingsStep(id,direction,curOf());
  if(next===null)return;
  delete state.typed[id];set(id,next);paint();
  // A button that reached its limit is disabled and would drop the focus.
  const [used,other]=direction>0?['#inc-','#dec-']:['#dec-','#inc-'];
  if(el(used+id).disabled)el(el(other+id).disabled?'#i-'+id:other+id).focus?.({preventScroll:true});
 }
 // After an unanswered write the old values are not shown as stored: they are read first, and without that read the doubt stays.
 async function cancel(){
  if(state.stale){
   state.busy=true;render();
   const values=valuesOf(await call('/api/admin/settings/values'));
   if(!values?.editable?.available||!values.rules)return fail('Значения не прочитаны: что записано сейчас, неизвестно.');
   state.stale=false;show(values);state.busy=false;
  }
  state.draft={};state.typed={};forget();render();
 }
 el('#settings-values').addEventListener('click',event=>{
  if(state.busy||!editable())return;
  const stepped=hit(event,'data-step'),reset=hit(event,'data-reset');
  if(stepped){const [id,direction]=stepped.split(':');step(id,Number(direction));}
  else if(reset==='url'){set('url',null);paint();}
  else if(reset){delete state.typed[reset];set(reset,state.values.editable.items[SETTINGS_NUMBERS[reset].key].default);paint();el('#i-'+reset).focus?.({preventScroll:true});}
 });
 el('#settings-values').addEventListener('input',event=>{
  const id=hit(event,'data-field');
  if(!id||state.busy)return;
  const raw=event.target.value;
  if(id==='url')set('url',raw.trim()||undefined);
  else{
   state.typed[id]=raw;
   const value=Number(raw.trim().replace(',','.'));
   if(raw.trim()&&Number.isFinite(value))set(id,value);else edited();
  }
  paint();
 });
 // Leaving a good number field shows it in the page's own form.
 el('#settings-values').addEventListener('change',event=>{
  const id=hit(event,'data-field');
  if(!id||id==='url'||!editable()||settingsProblem(id,curOf(),state.typed[id]))return;
  delete state.typed[id];paint();
 });
 el('#settings-values').addEventListener('keydown',event=>{
  const id=hit(event,'data-field');
  if(!id||state.busy)return;
  if(event.key==='Enter'){
   event.preventDefault();
   if(!Object.keys(problems(curOf())).length)return save(state.draft).then(()=>el('#i-'+id).focus?.({preventScroll:true}));
  }
  // Escape takes back this field only.
  else if(event.key==='Escape'){if(state.stale)return;delete state.typed[id];set(id,undefined);paint();}
  else if(id!=='url'&&(event.key==='ArrowUp'||event.key==='ArrowDown')){event.preventDefault();step(id,event.key==='ArrowUp'?1:-1);}
 });
 el('#settings-bar').addEventListener('click',event=>{
  if(state.busy)return;
  if(hit(event,'data-save')!==undefined&&hit(event,'data-save')!==null){if(!Object.keys(problems(curOf())).length)return save(state.draft);}
  else if(hit(event,'data-cancel')!==undefined&&hit(event,'data-cancel')!==null)return cancel();
  else if(hit(event,'data-undo')!==undefined&&hit(event,'data-undo')!==null&&state.phase==='saved')return save(state.undo.changes,true);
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
 // The fixed bar follows the column of the settings.
 function place(){
  const box=el('.set')?.getBoundingClientRect?.();
  if(!box)return;
  el('#settings-bar').style.setProperty('--bar-left',box.left+'px');el('#settings-bar').style.setProperty('--bar-width',box.width+'px');
 }
 if(typeof addEventListener==='function')addEventListener('resize',place);
 Promise.all([call('/api/notification-settings'),call('/api/admin/settings/values')]).then(([switches,values])=>{
  state.switches=switchesOf(switches);show(valuesOf(values));
  state.busy=false;state.notice='';render();place();
 });
}
