// Pure view logic of the Catalog Enrichment controls of the control panel (card CU, AIR-611; ADR 0219; reduced by AIR-1157 and AIR-1186): no DOM, no network. Plain words and one honest outcome of a control answer.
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
function catalogSettingsRequestId(){
 const c=globalThis.crypto;
 if(c&&typeof c.randomUUID==='function')return 'cu:'+c.randomUUID();
 return 'cu:'+Date.now().toString(36)+Math.random().toString(36).slice(2,12);
}
// The parts of a Film's stored attention rows, in plain words (AIR-1157).
const CATALOG_SETTINGS_PART_TEXT={film:'какой это фильм',core:'основные сведения',credits:'участники',ratings:'оценки',localization:'русское название',poster:'постер'};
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
