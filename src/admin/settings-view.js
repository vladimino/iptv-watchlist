// Pure view logic of the Catalog Enrichment controls on /admin/settings (card CU, AIR-611; ADR 0219; reduced by AIR-1157): no DOM, no network. The attention rows of the effective state and one honest outcome of a control answer.
const CATALOG_SETTINGS_STATUS_TEXT={identity_disagreement:'источники расходятся',needs_attention:'нужно внимание',deferred_repair:'отложенный ремонт'};
const CATALOG_SETTINGS_OUTCOME_TEXT={
 stale_revision:'Состояние изменилось после чтения. Ничего не записано.',
 stale_rows:'Строки изменились после чтения. Ничего не записано.',
 nothing_to_retry:'В выбранных строках нечего повторять. Ничего не записано.',
 origin_not_allowed:'Запрос отклонён: чужой источник. Ничего не записано.',
 action_not_allowed:'Запрос отклонён: действие не разрешено. Ничего не записано.',
 schema_missing:'Схема производителя не установлена. Ничего не записано.',
 control_unavailable:'Управление недоступно. Ничего не записано.',
 unavailable:'Хранилище недоступно. Ничего не записано.',
};
function catalogSettingsEscape(value){
 return String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}
function catalogSettingsDate(value){
 if(value===null||value===undefined||value==='')return 'нет отметки';
 const parsed=typeof value==='number'?value:Date.parse(value);
 if(!Number.isFinite(parsed))return String(value);
 return new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(parsed))+' Madrid';
}
function catalogSettingsRequestId(){
 const c=globalThis.crypto;
 if(c&&typeof c.randomUUID==='function')return 'cu:'+c.randomUUID();
 return 'cu:'+Date.now().toString(36)+Math.random().toString(36).slice(2,12);
}
// A read is usable only when its envelope is known: `configured:false` with a reason, or `configured:true` with a control of a known state and integer revision and generation. Anything else is NOT a state and enables nothing.
function catalogSettingsValidRead(body){
 if(!body||typeof body!=='object'||Array.isArray(body))return false;
 if(body.configured===false)return typeof body.reason==='string';
 if(body.configured!==true)return false;
 const control=body.control;
 return !!control&&typeof control==='object'&&['inactive','active','paused'].includes(control.state)&&Number.isInteger(control.revision)&&control.revision>=0&&Number.isInteger(control.generation)&&control.generation>=0;
}
const catalogSettingsKnown=read=>catalogSettingsValidRead(read)&&read.configured===true;
// The films that need the owner, in plain words (AIR-1157). Each button carries its row index; the request is built by catalogSettingsRetryBody from the SAME read and names exactly that one row.
const CATALOG_SETTINGS_PART_TEXT={film:'какой это фильм',core:'основные сведения',credits:'участники',ratings:'оценки',localization:'русское название',poster:'постер'};
function catalogSettingsAttentionHtml(read){
 if(!catalogSettingsKnown(read)||!Array.isArray(read.attention))return '<li class="background-row"><span>Список не прочитан: есть ли такие фильмы, сейчас неизвестно.</span></li>';
 if(!read.attention.length)return '';
 return read.attention.map((row,index)=>{
  const what=[CATALOG_SETTINGS_PART_TEXT[row.part]||'сведения',row.source!=='*'?row.source:null,row.slot?'№ '+(Number(row.slot)+1):null].filter(Boolean).join(' · ');
  return `<li class="background-row"><span class="background-text"><a href="/admin/films?id=${encodeURIComponent(row.filmId)}">${catalogSettingsEscape(row.title||'Название не прочитано')}</a><span class="muted">${catalogSettingsEscape(what+': '+(CATALOG_SETTINGS_STATUS_TEXT[row.status]||'нужно внимание'))}</span></span><button type="button" class="admin-more background-button settings-retry" data-retry-index="${index}">Повторить</button></li>`;
 }).join('')+(read.attentionTruncated?'<li class="background-row"><span class="muted">Показаны не все.</span></li>':'');
}
// ONE explicit row. The server selects `expectedRows` filtered by part and source and resets exactly those rows, so naming only the clicked row (with its own slot, status and updatedAt) keeps the click from widening to other rows of the Film.
function catalogSettingsRetryBody(read,index,requestId){
 const rows=catalogSettingsKnown(read)&&Array.isArray(read.attention)?read.attention:[];
 const row=rows[index];
 if(!row)return null;
 return {action:'retry',filmId:row.filmId,...(row.part&&row.part!=='film'?{part:row.part}:{}),...(row.source&&row.source!=='*'?{source:row.source}:{}),
  expectedRows:[{part:row.part,source:row.source,slot:row.slot,status:row.status,updatedAt:row.updatedAt}],requestId};
}
// The POST evidence, and nothing more: whether the state was re-read afterwards is the page's own separate line, and a later state never decides what happened to the command.
function catalogSettingsOutcome(result,action){
 const verb={pause:'Пауза',resume:'Возобновление',retry:'Повтор'}[action]||'Действие';
 const evidence=result&&result.evidence;
 if(evidence==='applied')return {kind:'applied',text:`${verb}: сервер подтвердил запись.${result.readbackUnavailable?' Собственное перечитывание сервером не удалось: показанное ниже состояние может быть и новее этого запроса.':''}`};
 if(evidence==='rejected'){
  const code=result.error&&CATALOG_SETTINGS_OUTCOME_TEXT[result.error]?result.error:(result.body&&result.body.control?'stale_revision':null);
  return {kind:'rejected',text:`${verb}: отклонено. ${code?CATALOG_SETTINGS_OUTCOME_TEXT[code]:'Ничего не записано.'}`};
 }
 if(evidence==='refused')return {kind:'error',text:`${verb}: запрос отклонён до записи. ${CATALOG_SETTINGS_OUTCOME_TEXT[result.error]||'Ничего не записано.'}`};
 return {kind:'uncertain',text:`${verb}: итог неизвестен — запись могла пройти, а могла нет. Автоматического повтора нет; последующее чтение не докажет судьбу именно этого запроса.`};
}
