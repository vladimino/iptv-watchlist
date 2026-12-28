import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const context=vm.createContext({Date,Intl,URL,Set,Map});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),context);
context.older={id:'old',type:'enrichment',at:'2026-10-09T18:04:20Z',added:4,updated:0,remaining:144,stage:'complete'};
context.latest={id:'new',type:'enrichment',at:'2026-10-09T19:12:41Z',added:4,updated:0,remaining:282,stage:'complete'};
const html=vm.runInContext('eventHTML(latest,older)',context);
assert.match(html,/Спрогнозировано 4 фильма/,'remaining backlog does not make a completed batch partial');
assert.match(html,/144 \+ 142 поступило − 4 готово = 282/,'event explains growth between runs');
assert.doesNotMatch(html,/Прогнозы обновлены частично/);
context.partial={...context.latest,stage:'partial',failed:1,reason:'quota'};
assert.match(vm.runInContext('eventHTML(partial,older)',context),/Пакет прогнозов прерван/);
// AIR-410 v2: the hourly report card. Unknown parts are «неизвестно», never 0; every sentence is fixed text chosen by status.
{
 const hour={id:'discovery-hour-a30f67e93a11-20261111T10',type:'discovery',kind:'hour',at:'2026-11-11T10:00:00.000Z',from:'2026-11-11T09:00:00.000Z',generation:'a30f67e9',status:'running',reason:null,chunks:2,checked:20,added:3,reused:2,screenedOut:4,touched:0,tmdbCalls:10,queueEmpty:false,remaining:7,incomplete:false,error:null};
 const card=event=>{context.discoveryEvent=event;return vm.runInContext('eventHTML(discoveryEvent)',context);};
 let html=card(hour);
 assert.match(html,/Найдено 3 новых фильма/);assert.match(html,/<dt>Разобрано наблюдений<\/dt><dd>20<\/dd>/);assert.match(html,/<dt>Осталось в очереди<\/dt><dd>7<\/dd>/);
 assert.match(html,/<dt>Повторно использовано<\/dt><dd>2<\/dd>.*<dt>Отсеяно<\/dt><dd>4<\/dd>.*<dt>Запросов к TMDB<\/dt><dd>10<\/dd>/);assert.match(html,/<dt>Период с<\/dt>/);assert.match(html,/data-event-id="discovery-hour-a30f67e93a11-20261111T10"/);
 html=card({...hour,added:0});assert.match(html,/Новых фильмов не найдено/);assert.match(html,/<dt>Новых фильмов<\/dt><dd>0<\/dd>/,'a proven zero is shown');
 html=card({...hour,added:0,checked:0,chunks:0});assert.match(html,/Discovery запущен, полезного прогресса за час нет/);assert.doesNotMatch(html,/Discovery работает/,'zero work is never shown as working');
 html=card({...hour,added:0,checked:0,chunks:0,status:'empty',queueEmpty:true,remaining:0});assert.match(html,/Очередь Discovery пуста/);assert.match(html,/<dd>пуста<\/dd>/);
 // AIR-773 (ADR 0239): the start of a work episode is its own compact card with fixed text; the remaining count is a strict integer, and nothing from the stored event is markup.
 const start={type:'discovery',kind:'resumed',id:'discovery-work-abc-20261111T100000Z',at:'2026-11-11T10:00:00Z',generation:'abc',status:'running',remaining:14};
 html=card(start);assert.match(html,/Discovery начал поиск новых фильмов/);assert.match(html,/Появились новые задачи для обработки/);assert.match(html,/<dd>14<\/dd>/);assert.doesNotMatch(html,/раз в час|неизвестно/);assert.match(html,/event-status-success/,'a valid start has the success class');
 for(const junk of [-1,1.5,'7',null,'<b>x</b>']){const h=card({...start,remaining:junk});assert.doesNotMatch(h,/<dd>/,'an unreadable count shows no row, never 0');assert.doesNotMatch(h,/неизвестно/);}
 html=card({...start,status:'<script>x</script>',generation:'<i>'});assert.doesNotMatch(html,/<script>|<i>/);assert.doesNotMatch(html,/event-status-success/,'an unknown payload is never a success');assert.doesNotMatch(html,/начал поиск|Появились новые задачи/,'a malformed start claims no start');assert.match(html,/Начало работы не подтверждено/);
 for(const bad of [{...start,status:undefined},{...start,status:'finished'}]){context.discoveryEvent=bad;assert.doesNotMatch(card(bad),/начал поиск|Появились новые задачи/);assert.equal(vm.runInContext('eventToastDetail(discoveryEvent)',context),'начало работы не подтверждено');}
 context.discoveryEvent={...start,remaining:0};assert.match(card({...start,remaining:0}),/<dd>0<\/dd>/,'a zero count is a known zero');
 for(const [ev,id,expected] of [[start,'success',true],[{...start,status:'x'},'success',false],[{...start,status:'x'},'all',true],[start,'warning',false],[start,'error',false]]){context.rf={e:ev,id};assert.equal(vm.runInContext('eventMatchesResult(rf.e,rf.id)',context),expected,'result filter '+id);}
 context.discoveryEvent=start;assert.equal(vm.runInContext('eventToastDetail(discoveryEvent)',context),'Появились новые задачи для обработки · в очереди 14');
 context.discoveryEvent={...start,remaining:null};assert.equal(vm.runInContext('eventToastDetail(discoveryEvent)',context),'Появились новые задачи для обработки');
 context.discoveryEvent={...start,status:'x'};assert.equal(vm.runInContext('eventToastDetail(discoveryEvent)',context),'начало работы не подтверждено');
 assert.doesNotMatch(card(hour),/начал работу|возобнов/,'an ordinary report claims no start');
 html=card({...hour,added:0,checked:0,status:'idle',remaining:4});assert.match(html,/запуска не требовалось/);assert.doesNotMatch(html,/Очередь Discovery пуста/);
 html=card({...hour,status:'interrupted',reason:'interrupted',added:13,checked:254,tmdbCalls:352,remaining:null,queueEmpty:false});assert.match(html,/Discovery прерван и сам не продолжится/);assert.match(html,/event-status-interrupted/);assert.match(html,/<dt>Новых фильмов<\/dt><dd>13<\/dd>/);assert.match(html,/<dt>Осталось в очереди<\/dt><dd>неизвестно<\/dd>/);assert.doesNotMatch(html,/запуска не требовалось|Очередь Discovery пуста/);
 html=card({...hour,status:'interrupted',reason:'interrupted',added:0,checked:0,tmdbCalls:0,remaining:null,queueEmpty:false});assert.match(html,/Discovery прерван и сам не продолжится/);assert.match(html,/<dt>Новых фильмов<\/dt><dd>0<\/dd>/);assert.doesNotMatch(html,/запуска не требовалось/);
 html=card({...hour,status:'stalled',reason:'recovery_overdue',added:0,checked:0,remaining:4});assert.match(html,/восстановление просрочено/);assert.doesNotMatch(html,/recovery_overdue/,'a reason code is not printed');
 html=card({...hour,status:'waiting',reason:'recovery_waiting'});assert.match(html,/Discovery ждёт повтора/);
 html=card({...hour,status:'blocked',reason:'projector_window'});assert.match(html,/временный отказ/);assert.doesNotMatch(html,/projector_window/,'a reason code is not printed');
 html=card({...hour,status:'failed',reason:'recovery_exhausted'});assert.match(html,/остановлен после повторных ошибок/);
 // AIR-695: the same zero-progress card is a warning in the badge, and the title and counters are unchanged.
 {const noProgress={...hour,added:0,checked:0,chunks:0,remaining:null,queueEmpty:false},ok={...hour,added:0,checked:5};
  context.discoveryEvent=noProgress;assert.equal(vm.runInContext('eventPresentationStatus(discoveryEvent)',context),'warning','no useful progress is a warning');
  context.discoveryEvent=ok;assert.equal(vm.runInContext('eventPresentationStatus(discoveryEvent)',context),'success','processed observations without new films stay a success');
  html=card(noProgress);assert.match(html,/event-status-warning/);assert.doesNotMatch(html,/event-status-success/);assert.match(html,/полезного прогресса за час нет/);assert.match(html,/<dt>Разобрано наблюдений<\/dt><dd>0<\/dd>/);assert.match(html,/<dt>Осталось в очереди<\/dt><dd>неизвестно<\/dd>/);assert.match(html,/<dt>Новых фильмов<\/dt><dd>0<\/dd>/);}
 html=card({...hour,added:0,checked:0,remaining:null,queueEmpty:false});assert.match(html,/<dt>Осталось в очереди<\/dt><dd>неизвестно<\/dd>/,'an unknown remainder is not a zero');
 const unknown=card({...hour,incomplete:true,from:null,chunks:null,checked:null,added:null,reused:null,screenedOut:null,touched:null,tmdbCalls:null,remaining:null,reason:'outbox_full'});
 assert.match(unknown,/Отчёт за час неполный/);assert.match(unknown,/<dt>Новых фильмов<\/dt><dd>неизвестно<\/dd>/);assert.match(unknown,/<dt>Разобрано наблюдений<\/dt><dd>неизвестно<\/dd>/);assert.doesNotMatch(unknown,/<dd>0<\/dd>/,'an unread period never shows 0');assert.doesNotMatch(unknown,/Новых фильмов не найдено|пуста/);
 html=card({...hour,added:null,checked:5});assert.match(html,/Отчёт за час неполный/,'a null counter makes the report incomplete');
 // ADR 0118: real deltas with an unread queue keep their numbers and say only that the remainder was not read; an event of unknowns is no longer written, but one stored earlier keeps its card.
 const unread=card({...hour,added:3,checked:11,remaining:null,queueEmpty:false,queueUnreadable:true,incomplete:false});
 assert.doesNotMatch(unread,/Отчёт за час неполный/);assert.match(unread,/<dt>Новых фильмов<\/dt><dd>3<\/dd>/);assert.match(unread,/<dt>Разобрано наблюдений<\/dt><dd>11<\/dd>/);
 assert.match(unread,/<dt>Осталось в очереди<\/dt><dd>не удалось прочитать<\/dd>/);assert.match(unread,/Остаток очереди сейчас прочитать не удалось/);assert.doesNotMatch(unread,/Очередь Discovery пуста/,'an unread queue is never an empty one');
 assert.doesNotMatch(card({...hour,added:3,checked:11,remaining:4,queueUnreadable:true}),/не удалось прочитать<\/dd>/,'a known remainder is shown as a number');
 assert.doesNotMatch(card({...hour,added:3,checked:11,remaining:null,queueUnreadable:'<b>x</b>'}),/<b>|не удалось прочитать/,'only a real true counts, nothing else reaches the page');
 assert.match(card({...hour,added:0,checked:0,remaining:null,queueEmpty:false}),/<dd>неизвестно<\/dd>/,'a missing remainder without the flag keeps its old word');
 // ADR 0118: the notice of an hour whose REPORT could not be completed: fixed sentences, no numbers, Discovery named only when a state was confirmed.
 const notice={id:'discovery-hour-a30f67e93a11-20261111T10-report-failed',type:'discovery',kind:'report_failed',at:'2026-11-11T10:00:00.000Z',generation:'a30f67e9',reason:'write_conflict',status:null};
 let failed=card(notice);
 assert.match(failed,/Отчёт за час не удалось сформировать/);assert.match(failed,/Если за этот период что-то было найдено, оно войдёт в следующий успешный отчёт/);
 assert.doesNotMatch(failed,/<dl>|<dd>|неизвестно|Отчёт за час неполный|<dd>0<\/dd>|write_conflict/,'no numbers, no unknowns, no zeros, no reason code');
 assert.doesNotMatch(failed,/Discovery (остановлен|ждёт|не запустился)/,'reporting failed, not Discovery: nothing about Discovery is implied');
 assert.match(card({...notice,status:'failed'}),/Discovery остановлен после повторных ошибок/);assert.match(card({...notice,status:'waiting'}),/Discovery ждёт повтора/);assert.match(card({...notice,status:'blocked'}),/Discovery не запустился: временный отказ/);
 assert.doesNotMatch(card({...notice,status:'running'}),/Discovery (остановлен|ждёт|не запустился)/,'a running chain is not shown as a problem');
 // AIR-595: the EPG-priority pause. The notice of a close the pause refused names the pause, not a failed report, has a warning badge and no numbers; an independent
 // confirmed failure is still named and still an error. The hourly report of a firing the pause refused keeps its proven counters under the same sentence.
 const pause=card({...notice,reason:'epg_priority'});
 assert.match(pause,/Discovery приостановлен на время обновления программы/);assert.match(pause,/Пауза снимается, когда обновление программы опубликовано и подтверждено как завершённое/);
 assert.doesNotMatch(pause,/продолжит|возобнов/,'no promise that Discovery resumes');assert.doesNotMatch(pause,/прочитать не удалось/,'a clean pause names no read failure');
 assert.doesNotMatch(pause,/Отчёт за час не удалось сформировать|не удалось|ошиб|epg_priority|<dl>|<dd>/,'no report-failure or error text, no reason code, no numbers');
 assert.doesNotMatch(pause,/Новых результатов|Новых фильмов не найдено|Очередь Discovery пуста/,'the pause never claims that nothing was found');
 assert.match(pause,/event-status-warning/,'a warning, not an error');
 const pauseFailed=card({...notice,reason:'epg_priority',status:'failed'});
 assert.match(pauseFailed,/Discovery приостановлен на время обновления программы/);assert.match(pauseFailed,/Discovery остановлен после повторных ошибок/);assert.match(pauseFailed,/event-status-error/,'an independent failure is not hidden by the pause');
 assert.doesNotMatch(pauseFailed,/продолжит|возобнов/,'an exhausted chain is not promised to resume');
 const pauseUnread=card({...notice,reason:'epg_priority',fault:'queue_unreadable'});
 assert.match(pauseUnread,/Discovery приостановлен на время обновления программы/);assert.match(pauseUnread,/состояние очереди Discovery в этот час прочитать не удалось/,'the independent read failure stays visible');
 assert.doesNotMatch(pauseUnread,/<dl>|<dd>|неизвестно|queue_unreadable/,'no numbers and no code');
 assert.doesNotMatch(card({...notice,reason:'epg_priority',fault:'<img src=x onerror=1>'}),/<img|onerror|прочитать не удалось/,'only the known fault is drawn');
 assert.match(card({...notice,reason:'epg_priority',status:'blocked'}),/Discovery не запустился: временный отказ/,'another confirmed refusal is still named');
 assert.match(card({...notice,reason:'write_conflict'}),/Отчёт за час не удалось сформировать/,'a genuine write conflict keeps its notice');
 const pausedHour=card({...hour,status:'blocked',reason:'epg_priority',added:2,checked:9,remaining:12});
 assert.match(pausedHour,/Discovery приостановлен на время обновления программы/);assert.doesNotMatch(pausedHour,/временный отказ/);
 assert.match(pausedHour,/<dt>Новых фильмов<\/dt><dd>2<\/dd>/);assert.match(pausedHour,/<dt>Осталось в очереди<\/dt><dd>12<\/dd>/);assert.match(pausedHour,/event-status-warning/);
 // AIR-595: the drained series of 23 Nov 2026 22:00 UTC is now written as the proven empty queue: the card of screen 1 with a success badge.
 const drained=card({...hour,status:'empty',reason:'queue_empty',queueEmpty:true,remaining:0,chunks:0,checked:0,added:0,reused:0,screenedOut:0,touched:0,tmdbCalls:0});
 assert.match(drained,/Очередь Discovery пуста/);assert.match(drained,/<dt>Осталось в очереди<\/dt><dd>пуста<\/dd>/);assert.match(drained,/event-status-success/);
 const realIdle=card({...hour,status:'idle',reason:'backlog_empty',queueEmpty:false,remaining:0,chunks:0,checked:0,added:0});
 assert.match(realIdle,/запуска не требовалось/,'an idle report that did not prove the queue empty stays idle');assert.doesNotMatch(realIdle,/Очередь Discovery пуста/);
 const hostileNotice=card({...notice,id:'discovery-hour-<b>',status:'<svg onload=1>',reason:'<script>',added:'<img src=x onerror=alert(1)>'});
 assert.doesNotMatch(hostileNotice.replace(/<span class="event-icon".*?<\/span>/,''),/<img|<script|<svg|onerror|onload/,'hostile fields never become markup');
 const hostile=card({...hour,id:'discovery-hour-<b>',added:'<img src=x onerror=alert(1)>',checked:'<script>alert(1)</script>',reused:{toString(){return '<i>';}},screenedOut:-5,tmdbCalls:1.5,remaining:'<u>',status:'<svg onload=1>',from:'<s>',error:'<script>'});
 assert.doesNotMatch(hostile.replace(/<span class="event-icon".*?<\/span>/,''),/<img|<script|<svg|<i>|<u>|<s>|onerror|onload/,'hostile fields never become markup');assert.match(hostile,/data-event-id="discovery-hour-&lt;b&gt;"/);
 html=card({...hour,from:'not a date'});assert.doesNotMatch(html,/Invalid|NaN/);
 html=card({...hour,kind:'run',startedAt:'2026-11-10T12:00:00.000Z'});assert.match(html,/Найдено 3 новых фильма/,'legacy per-chain events keep their card');
}
console.log('Activity UI: completed batch, growing queue and partial failure labels passed');
context.hotEvent={id:'adaptive',type:'enrichment',at:'2026-10-11T17:00:00Z',queueSchemaVersion:3,batchSize:20,added:20,hotRemaining:200,coldRemaining:4000,stage:'complete'};
const adaptiveHTML=vm.runInContext('eventHTML(hotEvent)',context);assert.match(adaptiveHTML,/<dt>Добавлено<\/dt><dd>20<\/dd>/);assert.match(adaptiveHTML,/<dt>В окне ждут прогноза<\/dt><dd>200<\/dd>/);assert.doesNotMatch(adaptiveHTML,/4000|hash|prompt/i);
context.hotEvent.reason='quota';context.hotEvent.stage='partial';assert.match(vm.runInContext('eventHTML(hotEvent)',context),/лимит использования/);

context.itemProgress={id:'progress',type:'enrichment',at:'2026-10-12T05:00:00Z',queueSchemaVersion:4,stage:'running',added:48,failed:2,hotRemaining:100,coldRemaining:50};
let itemHTML=vm.runInContext('eventHTML(itemProgress)',context);assert.match(itemHTML,/<dt>Добавлено<\/dt><dd>48<\/dd>/);assert.match(itemHTML,/<dt>Не удалось<\/dt><dd>2<\/dd>/);assert.doesNotMatch(itemHTML,/прерван/);
context.itemFinal={...context.itemProgress,stage:'complete',stopReason:'eligible_queue_empty',reason:null};itemHTML=vm.runInContext('eventHTML(itemFinal)',context);assert.doesNotMatch(itemHTML,/прерван/);
context.itemFinal.stage='partial';context.itemFinal.reason='format_error_storm';assert.match(vm.runInContext('eventHTML(itemFinal)',context),/проход прерван/);

context.systemStop={...context.itemFinal,queueSchemaVersion:5,stage:'partial',reason:'quota',added:0,hotRemaining:100,coldRemaining:50};const stopHTML=vm.runInContext('eventHTML(systemStop)',context);assert.match(stopHTML,/Прогнозы приостановлены/);assert.match(stopHTML,/Причина: quota/);assert.match(stopHTML,/<dt>Добавлено<\/dt><dd>0<\/dd>/);assert.doesNotMatch(stopHTML,/hash|token|prompt/);

context.startEvent={type:'enrichment',stage:'started',queueSchemaVersion:5,at:'2026-10-12T10:00:00Z',hotRemaining:100,coldRemaining:10,currentBatchSize:12};assert.match(vm.runInContext('eventHTML(startEvent)',context),/Прогнозы запущены/);context.startEvent.stage='resumed';assert.match(vm.runInContext('eventHTML(startEvent)',context),/Прогнозы продолжены/);
context.richStart={type:'enrichment',stage:'resumed',runState:'recovered',queueSchemaVersion:6,at:'2026-10-12T11:00:00Z',delta:{added:0,updated:0,failed:0,predictionGain:0},snapshot:{coverage:{currentPredictionsTotal:300,confirmedFilmsTotal:400,windowCurrentPredictions:80,windowFilmsTotal:100,localPercent:75,windowPercent:80},queue:{hotPending:20,coldPending:100},currentBatchSize:12}};let richHTML=vm.runInContext('eventHTML(richStart)',context);assert.match(richHTML,/Прогнозы восстановлены/);assert.match(richHTML,/Локальная база: 300 из 400 · 75%/);assert.match(richHTML,/Окно просмотра: 80 из 100 · 80%/);assert.match(richHTML,/20 в окне · 100 вне окна/);assert.match(richHTML,/<dt>Текущий пакет<\/dt><dd>12<\/dd>/);
context.richProgress={type:'enrichment',stage:'running',queueSchemaVersion:6,at:'2026-10-12T12:00:00Z',delta:{added:50,updated:2,failed:1,predictionGain:48},snapshot:{coverage:{currentPredictionsTotal:348,confirmedFilmsTotal:400,windowCurrentPredictions:90,windowFilmsTotal:100,localPercent:87,windowPercent:90},queue:{hotPending:10,coldPending:52}},batchesProcessed:4};richHTML=vm.runInContext('eventHTML(richProgress)',context);assert.match(richHTML,/<dt>Добавлено с начала запуска<\/dt><dd>50<\/dd>.*<dt>Пересчитано<\/dt><dd>2<\/dd>.*<dt>Не удалось<\/dt><dd>1<\/dd>.*<dt>Актуальных прогнозов<\/dt><dd>\+48<\/dd>/);assert.match(richHTML,/Локальная база: 348 из 400 · 87%/);assert.match(richHTML,/<dt>Пакетов обработано<\/dt><dd>4<\/dd>/);
context.storedTenths={type:'enrichment',stage:'complete',queueSchemaVersion:6,at:'2026-10-24T09:06:33.620Z',stopReason:'queue_empty',delta:{added:0,updated:0,failed:0,predictionGain:0},snapshot:{coverage:{currentPredictionsTotal:2257,confirmedFilmsTotal:2260,windowCurrentPredictions:1829,windowFilmsTotal:1832,localPercent:99.9,windowPercent:99.8},queue:{hotPending:3,coldPending:0}}};richHTML=vm.runInContext('eventHTML(storedTenths)',context);assert.match(richHTML,/Локальная база: 2257 из 2260 · 99,9%/);assert.match(richHTML,/Окно просмотра: 1829 из 1832 · 99,8%/);assert.doesNotMatch(richHTML,/100%/);
// A stored queue_empty with films still outstanding (older events without slices) renders the stored counters and a neutral remainder; history is not rewritten.
assert.match(richHTML,/<dt>Осталось в очереди<\/dt><dd>3 в окне · 0 вне окна<\/dd>/);assert.match(richHTML,/Остались фильмы без прогноза\./);assert.match(richHTML,/Причина: queue_empty/);assert.doesNotMatch(richHTML,/Очередь обработана полностью|ожида(ет|ют) повторной попытки|готов/);
context.drained={...context.storedTenths,snapshot:{...context.storedTenths.snapshot,coverage:{currentPredictionsTotal:2260,confirmedFilmsTotal:2260,windowCurrentPredictions:1812,windowFilmsTotal:1812,localPercent:100,windowPercent:100},queue:{hotPending:0,coldPending:0,outstanding:0,eligibleNow:0,deferredByRetry:0,nextRetryAt:null}}};richHTML=vm.runInContext('eventHTML(drained)',context);assert.match(richHTML,/Все фильмы с актуальными прогнозами\./);assert.doesNotMatch(richHTML,/без (актуального )?прогноза/);
// Legacy zero counters are not evidence of a drained queue: with the same snapshot saying 2257 of 2260, the text stays neutral.
context.legacyZero={...context.storedTenths,snapshot:{...context.storedTenths.snapshot,queue:{hotPending:0,coldPending:0}}};richHTML=vm.runInContext('eventHTML(legacyZero)',context);assert.doesNotMatch(richHTML,/Все фильмы с актуальными прогнозами/);assert.match(richHTML,/Остаток очереди в этой записи не сохранён\./);assert.match(richHTML,/<dt>Осталось в очереди<\/dt><dd>0 в окне · 0 вне окна<\/dd>/);
context.legacyZeroFull={...context.legacyZero,snapshot:{...context.storedTenths.snapshot,coverage:{currentPredictionsTotal:2260,confirmedFilmsTotal:2260,windowCurrentPredictions:1812,windowFilmsTotal:1812,localPercent:100,windowPercent:100},queue:{hotPending:0,coldPending:0}}};richHTML=vm.runInContext('eventHTML(legacyZeroFull)',context);assert.doesNotMatch(richHTML,/Все фильмы с актуальными прогнозами/,'missing slices stay unknown even when coverage happens to be complete');assert.match(richHTML,/Остаток очереди в этой записи не сохранён\./);
// Explicit slices that contradict the stored coverage do not claim full coverage either.
context.contradictory={...context.storedTenths,snapshot:{...context.storedTenths.snapshot,queue:{hotPending:0,coldPending:0,outstanding:0,eligibleNow:0,deferredByRetry:0,nextRetryAt:null}}};richHTML=vm.runInContext('eventHTML(contradictory)',context);assert.doesNotMatch(richHTML,/Все фильмы с актуальными прогнозами/);assert.match(richHTML,/Остались фильмы без прогноза\./);
context.deferredOne={...context.storedTenths,at:'2026-10-24T19:06:33.620Z',stopReason:'eligible_queue_empty',delta:{added:0,updated:0,failed:1,predictionGain:0},snapshot:{...context.storedTenths.snapshot,coverage:{currentPredictionsTotal:2286,confirmedFilmsTotal:2287,windowCurrentPredictions:1877,windowFilmsTotal:1878,localPercent:99.9,windowPercent:99.9},queue:{hotPending:1,coldPending:0,outstanding:1,eligibleNow:0,deferredByRetry:1,nextRetryAt:'2026-10-24T21:00:00Z'}}};richHTML=vm.runInContext('eventHTML(deferredOne)',context);
assert.match(richHTML,/Локальная база: 2286 из 2287 · 99,9%/);assert.match(richHTML,/Окно просмотра: 1877 из 1878 · 99,9%/);assert.match(richHTML,/Остался 1 фильм без актуального прогноза\. Ожидает повторной попытки не раньше 23:00\./);assert.match(richHTML,/Прогнозы обновлены/);assert.doesNotMatch(richHTML,/обработана|приостановлен|прерван/);
context.deferredMany={...context.deferredOne,snapshot:{...context.deferredOne.snapshot,queue:{hotPending:2,coldPending:3,outstanding:5,eligibleNow:0,deferredByRetry:2,nextRetryAt:'2026-10-25T01:30:00Z'}}};richHTML=vm.runInContext('eventHTML(deferredMany)',context);
assert.match(richHTML,/Осталось 5 фильмов без актуального прогноза\. 2 фильма ожидают повторной попытки не раньше 25 окт\., 02:30\. Ещё 3 фильма ждут своей очереди вне окна\./);
context.readyNow={...context.deferredOne,snapshot:{...context.deferredOne.snapshot,queue:{hotPending:4,coldPending:0,outstanding:4,eligibleNow:4,deferredByRetry:0,nextRetryAt:null}}};richHTML=vm.runInContext('eventHTML(readyNow)',context);assert.match(richHTML,/Остались 4 фильма без актуального прогноза\. 4 фильма готовы к следующему запуску\./);assert.doesNotMatch(richHTML,/повторной попытки/);
context.noRetryData={...context.deferredOne,snapshot:{...context.deferredOne.snapshot,queue:{hotPending:1,coldPending:0}}};richHTML=vm.runInContext('eventHTML(noRetryData)',context);assert.match(richHTML,/Остались фильмы без прогноза\./);assert.doesNotMatch(richHTML,/не раньше|повторной попытки/,'no backoff is claimed without stored slices');
context.quotaStop={...context.deferredMany,stage:'partial',stopReason:'quota'};richHTML=vm.runInContext('eventHTML(quotaStop)',context);assert.match(richHTML,/Прогнозы приостановлены/);assert.match(richHTML,/Достигнут доступный лимит/);assert.doesNotMatch(richHTML,/без (актуального )?прогноза|повторной попытки/);
context.startDeferred={...context.richStart,snapshot:{...context.richStart.snapshot,queue:{hotPending:20,coldPending:100,outstanding:120,eligibleNow:19,deferredByRetry:1,nextRetryAt:'2026-10-12T12:00:00Z'}}};assert.match(vm.runInContext('eventHTML(startDeferred)',context),/<dt>Осталось в очереди<\/dt><dd>20 в окне · 100 вне окна<\/dd><\/div><div><dt>Отложены до повтора<\/dt><dd>1<\/dd>/);
context.storedExact={...context.storedTenths,snapshot:{coverage:{currentPredictionsTotal:2260,confirmedFilmsTotal:2260,windowCurrentPredictions:1812,windowFilmsTotal:1812,localPercent:100,windowPercent:100},queue:{hotPending:0,coldPending:0}}};richHTML=vm.runInContext('eventHTML(storedExact)',context);assert.match(richHTML,/Локальная база: 2260 из 2260 · 100%/);assert.match(richHTML,/Окно просмотра: 1812 из 1812 · 100%/);assert.doesNotMatch(richHTML,/100,0%/);
context.storedInteger={...context.richStart,snapshot:{...context.richStart.snapshot,coverage:{...context.richStart.snapshot.coverage,localPercent:75,windowPercent:80}}};richHTML=vm.runInContext('eventHTML(storedInteger)',context);assert.match(richHTML,/Локальная база: 300 из 400 · 75%/);assert.match(richHTML,/Окно просмотра: 80 из 100 · 80%/);
context.richFinal={...context.richProgress,stage:'partial',stopReason:'quota'};richHTML=vm.runInContext('eventHTML(richFinal)',context);assert.match(richHTML,/Причина: quota/);assert.match(richHTML,/Достигнут доступный лимит/);assert.doesNotMatch(richHTML,/hash|token|prompt|stack/i);
// AIR-491: only events that carry presentation=batch_v2_terminal use the packet titles; historical v6 copy is unchanged.
{
 const v2=({stopReason='manifest_spent',stage='complete',failed=0,added=5,updated=0,selectedCount=5,queue=null,coverage=null}={})=>{
  context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-15T13:07:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage,stopReason,reason:null,selectedCount,delta:{added,updated,failed,predictionGain:added+updated},added,updated,failed,hotRemaining:20,coldRemaining:100,snapshot:{coverage:coverage||{currentPredictionsTotal:300,confirmedFilmsTotal:400,windowCurrentPredictions:80,windowFilmsTotal:100,localPercent:75,windowPercent:80},queue:queue||{hotPending:20,coldPending:100,outstanding:120,eligibleNow:20,deferredByRetry:0,nextRetryAt:null}}};
  return vm.runInContext('eventHTML(v2event)',context);
 };
 let html=v2();
 assert.match(html,/Спрогнозировано 5 фильмов/);assert.match(html,/<dt>В пакете<\/dt><dd>5<\/dd>.*<dt>Новых прогнозов<\/dt><dd>5<\/dd>.*<dt>Пересчитано<\/dt><dd>0<\/dd>.*<dt>Не удалось<\/dt><dd>0<\/dd>/);
 assert.match(html,/20 фильмов готовы к следующему запуску/);assert.doesNotMatch(html,/manifest_spent|Причина:/);
 assert.doesNotMatch(html,/Прогнозы обновлены|Прогнозы запущены|Прогнозы приостановлены/);
 html=v2({failed:3,added:2,updated:0,selectedCount:5});
 assert.match(html,/Спрогнозировано 2 фильма/);assert.match(html,/Не удалось получить прогноз: 3 фильма/);assert.match(html,/<dt>В пакете<\/dt><dd>5<\/dd>.*<dt>Новых прогнозов<\/dt><dd>2<\/dd>.*<dt>Пересчитано<\/dt><dd>0<\/dd>.*<dt>Не удалось<\/dt><dd>3<\/dd>/);
 html=v2({failed:0,added:2,updated:3,selectedCount:5});
 assert.match(html,/Спрогнозировано 5 фильмов/);assert.match(html,/<dt>В пакете<\/dt><dd>5<\/dd>.*<dt>Новых прогнозов<\/dt><dd>2<\/dd>.*<dt>Пересчитано<\/dt><dd>3<\/dd>.*<dt>Не удалось<\/dt><dd>0<\/dd>/);assert.doesNotMatch(html,/успешно |остаются для повторной попытки/);
 html=v2({failed:3,added:2,updated:0,selectedCount:5});
 assert.match(html,/остаются для повторной попытки/);assert.doesNotMatch(html,/прерван|manifest_spent|Причина:/);
 html=v2({stage:'partial',stopReason:'quota',failed:0,added:1,selectedCount:5});
 assert.match(html,/Пакет прогнозов прерван/);assert.match(html,/Достигнут доступный лимит/);
 assert.doesNotMatch(html,/Причина: quota|manifest_spent|обработан(?! )/ );
 html=v2({stopReason:'manifest_spent',failed:0,added:0,updated:0,selectedCount:5,queue:{hotPending:0,coldPending:0},coverage:{currentPredictionsTotal:10,confirmedFilmsTotal:40,windowCurrentPredictions:2,windowFilmsTotal:8,localPercent:25,windowPercent:25}});
 assert.doesNotMatch(html,/Все фильмы с актуальными прогнозами|очередь (обработана|исчерпана)/i);
 assert.match(html,/Остаток очереди в этой записи не сохранён|данные об очереди неполные|без прогноза/i);
 const historic={id:'old-spent',type:'enrichment',at:'2026-11-15T13:07:00.000Z',queueSchemaVersion:6,stage:'complete',stopReason:'manifest_spent',delta:{added:5,updated:0,failed:0,predictionGain:5},snapshot:{coverage:{currentPredictionsTotal:300,confirmedFilmsTotal:400,windowCurrentPredictions:80,windowFilmsTotal:100,localPercent:75,windowPercent:80},queue:{hotPending:20,coldPending:100,outstanding:120,eligibleNow:20,deferredByRetry:0,nextRetryAt:null}}};
 context.v2event=historic;html=vm.runInContext('eventHTML(v2event)',context);
 assert.match(html,/Прогнозы обновлены/);assert.match(html,/Причина: manifest_spent/);assert.doesNotMatch(html,/Пакет прогнозов обработан|Спрогнозировано/);
 // Named-film details (compact snapshot on the event). Old objects without details keep the packet counters and coverage.
 html=v2();
 assert.doesNotMatch(html,/<dt>Обработано<\/dt>/);
 html=(()=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-16T12:00:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'complete',stopReason:'manifest_spent',reason:null,selectedCount:5,hotRemaining:20,coldRemaining:100,delta:{added:5,updated:0,failed:0,predictionGain:5},added:5,updated:0,failed:0,details:{processed:5,success:[{filmId:'film:tmdb:1',title:'Alpha',year:2021,status:'created',rating:3.5,source:{kinds:['web_research','metadata'],accesses:['full_text'],authors:['Jane Reviewer']}},{filmId:'film:tmdb:2',title:'Beta',year:2020,status:'created',rating:4,source:{kinds:['model_knowledge']}}],failure:[]}};return vm.runInContext('eventHTML(v2event)',context);})();
 assert.match(html,/Спрогнозировано 2 фильма/);assert.match(html,/<dt>Обработано<\/dt><dd>5<\/dd>/);assert.match(html,/<dt>Осталось в очереди<\/dt><dd>hot 20 · cold 100<\/dd>/);
 assert.match(html,/href="\/film\/tmdb:1"/);assert.match(html,/Alpha \(2021\)<\/a><\/span><span class="event-stars is-mid"[^>]*>3,5 ★/);
 assert.match(html,/Источник: веб-исследование, метаданные \(полный текст\) · Jane Reviewer/);assert.match(html,/Источник: знания модели/);
 assert.doesNotMatch(html,/Локальная база|Окно просмотра|В пакете|coverage|Не удалось получить прогноз|manifest_spent/);
 const mixed=(()=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-16T12:00:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'complete',stopReason:'manifest_spent',hotRemaining:4,coldRemaining:8,delta:{added:1,updated:1,failed:2},details:{processed:4,success:[{filmId:'film:tmdb:1',title:'New',year:2022,status:'created',rating:3,source:{kinds:['metadata']}},{filmId:'film:tmdb:2',title:'Old',year:2019,status:'recalculated',rating:4.5,source:{}}],failure:[{filmId:'film:tmdb:3',title:'Fail',year:2018,kind:'parse_error',attempts:2},{filmId:'film:tmdb:4',title:'Parked',year:2017,kind:'parse_error',attempts:10,exhausted:true}]}};return vm.runInContext('eventHTML(v2event)',context);})();
 assert.match(mixed,/Спрогнозировано 2 фильма/);assert.match(mixed,/Не удалось получить прогноз: 2 фильма/);
 assert.match(mixed,/Источник: не указан/);assert.match(mixed,/Не удалось получить прогноз · 2/);
 assert.match(mixed,/Fail \(2018\)<\/a> · Не удалось разобрать ответ модели · неудачных попыток: 2/);
 assert.match(mixed,/Достигнут лимит повторных попыток · неудачных попыток: 10/);
 assert.doesNotMatch(mixed,/прерван|Локальная база/);
 const interrupted=(()=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-16T12:00:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'partial',stopReason:'quota',hotRemaining:null,coldRemaining:null,delta:{added:0,updated:0,failed:0},details:{processed:0,success:[],failure:[]}};return vm.runInContext('eventHTML(v2event)',context);})();
 assert.match(interrupted,/Пакет прогнозов прерван/);assert.match(interrupted,/<dt>Обработано<\/dt><dd>0<\/dd>/);assert.match(interrupted,/hot нет данных · cold нет данных/);
 assert.match(interrupted,/Достигнут доступный лимит/);assert.doesNotMatch(interrupted,/event-films|Не удалось получить прогноз ·/);
 const blockedStart=(()=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-16T21:12:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'partial',stopReason:'storage_error',reason:'storage_error',hotRemaining:223,coldRemaining:6391,delta:{added:0,updated:0,failed:0},added:0,failed:0,details:{processed:0,success:[],failure:[]},snapshot:{coverage:{currentPredictionsTotal:3626,confirmedFilmsTotal:10237,windowCurrentPredictions:409,windowFilmsTotal:642,localPercent:35.4,windowPercent:63.7},queue:{hotPending:223,coldPending:6391}}};return vm.runInContext('eventHTML(v2event)',context);})();
 assert.match(blockedStart,/Пакет прогнозов прерван/);assert.match(blockedStart,/<dt>Обработано<\/dt><dd>0<\/dd>/);assert.match(blockedStart,/hot 223 · cold 6391/);
 assert.match(blockedStart,/не удалось сохранить/);assert.doesNotMatch(blockedStart,/Прогнозы приостановлены|Локальная база|Окно просмотра|35,4%|63,7%|Причина: storage_error|Не удалось получить прогноз ·/);
 // AIR-508 owner rejection 18 Nov: the stored safe code is shown beside the sentence, still without coverage.
 assert.match(blockedStart,/Код: <code>storage_error<\/code>/);
 const codeOf=(fields)=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-18T06:32:49.956Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'partial',hotRemaining:0,coldRemaining:6632,delta:{added:0,updated:0,failed:0},details:{processed:0,success:[],failure:[]},...fields};return vm.runInContext('eventHTML(v2event)',context);};
 const real=codeOf({stopReason:'storage_error',reason:'storage_error'});
 assert.match(real,/Пакет прогнозов прерван/);assert.match(real,/<dt>Обработано<\/dt><dd>0<\/dd>/);assert.match(real,/hot 0 · cold 6632/);assert.match(real,/Код: <code>storage_error<\/code>/);assert.match(real,/Часть результатов не удалось сохранить/);assert.doesNotMatch(real,/Локальная база|Окно просмотра|%/);
 const external=codeOf({stopReason:'external_termination'});
 assert.match(external,/Код: <code>external_termination<\/code>/);assert.match(external,/остановлен извне/);assert.doesNotMatch(external,/storage_error/);
 assert.match(codeOf({stopReason:'api_error'}),/Код: <code>api_error<\/code>/);assert.match(codeOf({stopReason:'lease_lost'}),/Код: <code>lease_lost<\/code>/);
 for(const unknown of [{},{stopReason:'<img src=x onerror=alert(1)>'},{stopReason:'Error: at /srv/app.js:10 secret=abc'}]){const html=codeOf(unknown);assert.match(html,/Код не указан/);assert.doesNotMatch(html,/<img|onerror|secret|app\.js|<code>/);}
 const zero=(()=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-16T12:00:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'complete',stopReason:'manifest_spent',hotRemaining:11,coldRemaining:2,delta:{added:0,updated:0,failed:0},details:{processed:5,success:[],failure:[]}};return vm.runInContext('eventHTML(v2event)',context);})();
 assert.match(zero,/Пакет прогнозов обработан/);assert.doesNotMatch(zero,/Код/);assert.match(zero,/<dt>Обработано<\/dt><dd>5<\/dd>/);assert.doesNotMatch(zero,/прерван|Успешно добавлены|Не удалось получить прогноз ·/);
 const hostile=(()=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-16T12:00:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'complete',hotRemaining:0,coldRemaining:0,delta:{added:1,failed:1},details:{processed:2,success:[{filmId:'film:tmdb:1',title:'<img src=x onerror=alert(1)>',year:2020,status:'created',rating:3,source:{kinds:['web_research'],authors:['<script>x</script>']}}],failure:[{filmId:'javascript:alert(1)',title:'Bad',year:2011,kind:'<b>',attempts:1}]}};return vm.runInContext('eventHTML(v2event)',context);})();
 assert.doesNotMatch(hostile,/<img|<script>|javascript:alert/);assert.match(hostile,/href="\/film\/tmdb:1"/);assert.doesNotMatch(hostile,/href="\/film\/javascript/);
 const missingTitle=(()=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-16T12:00:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'complete',hotRemaining:1,coldRemaining:0,delta:{added:1,failed:0},details:{processed:1,success:[{filmId:'film:tmdb:9',status:'created',rating:2.5,source:{kinds:['metadata']}}],failure:[]}};return vm.runInContext('eventHTML(v2event)',context);})();
 assert.match(missingTitle,/Название недоступно/);assert.doesNotMatch(missingTitle,/tmdb_9<\/a>|tmdb_9 \(/);
 const unknownAttempts=(()=>{context.v2event={id:'enrichment-run',type:'enrichment',at:'2026-11-16T12:00:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',stage:'complete',hotRemaining:1,coldRemaining:0,delta:{failed:1},details:{processed:1,success:[],failure:[{filmId:'film:tmdb:8',title:'X',year:2001,kind:'parse_error'}]}};return vm.runInContext('eventHTML(v2event)',context);})();
 assert.match(unknownAttempts,/неудачных попыток: нет данных/);
}
context.removalEvent={id:'removal',type:'watchlist',at:'2026-10-23T10:00:00Z',total:1,added:[{id:'stay',filmId:'film:stay',title:'Stay',year:2021}],removed:[{id:'gone',filmId:'film:gone',title:'Gone',year:2019,rating:4.5,ratingObservedAt:'2026-10-23T12:00:00Z'},{id:'missing',filmId:'film:missing',title:'Missing',year:2018},{id:'bad',filmId:'film:bad',title:'Bad',year:2017,rating:4.2}]};
const removalHTML=vm.runInContext('eventHTML(removalEvent)',context);
assert.match(removalHTML,/Просмотрено · 1<\/p>[\s\S]*Gone \(2019\)<\/a><\/span><span class="event-stars"[^>]*>4,5 ★/);
assert.match(removalHTML,/Удалено · 2<\/p>[\s\S]*Missing \(2018\)[\s\S]*Bad \(2017\)/);
assert.match(removalHTML,/Добавлено · 1<\/p>[\s\S]*Stay \(2021\)/);
assert.ok(removalHTML.indexOf('Просмотрено ·')<removalHTML.indexOf('Добавлено ·')&&removalHTML.indexOf('Добавлено ·')<removalHTML.indexOf('Удалено ·'));
assert.equal(removalHTML.includes('event-group-title'),true);
assert.doesNotMatch(removalHTML,/Missing \(2018\) ·|Bad \(2017\) ·|Stay \(2021\) ·|4[.,]2 ★|ratingObservedAt|letterboxd|watchedAt|чистка|diary/i);
assert.match(removalHTML,/href="\/film\/gone"/);assert.match(removalHTML,/href="\/film\/missing"/);assert.match(removalHTML,/href="\/film\/stay"/);
assert.equal((removalHTML.match(/<a /g)||[]).length,4,'every named film in the three groups is a link');
context.unsafeEvent={id:'unsafe',type:'watchlist',at:'2026-10-23T10:00:00Z',total:1,added:[{id:'tmdb_999',title:'<b>Nope</b>',year:2020},{id:'bad id',title:'Broken',year:2010},{title:'No id',year:2001}],removed:[]};
const unsafeHTML=vm.runInContext('eventHTML(unsafeEvent)',context);
assert.doesNotMatch(unsafeHTML,/href=|tmdb_999/);assert.match(unsafeHTML,/&lt;b&gt;Nope&lt;\/b&gt;/);
context.startedEvent={id:'s1',type:'started',at:'2026-10-23T10:00:00Z',film:{id:'heat-1995',title:'Heat',year:1995,tmdb:'165',filmId:'film:tmdb:165'}};
context.unstartedEvent={id:'u1',type:'unstarted',at:'2026-10-23T11:00:00Z',film:{id:'not a film',title:'Loose'}};
assert.match(vm.runInContext('eventHTML(startedEvent)',context),/Начал смотреть[\s\S]*href="\/film\/tmdb:165"/);
context.apiWatchlist={id:'from-api',type:'watchlist',at:'2026-10-23T10:00:00Z',total:1,added:[{id:'heat',title:'Heat',year:1995,tmdb:'165',filmId:'film:tmdb:165'}],removed:[{id:'gone',title:'Gone',year:1999,tmdb:'4242',filmId:'film:tmdb:4242',rating:4}]};
const apiHTML=vm.runInContext('eventHTML(apiWatchlist)',context);
assert.match(apiHTML,/href="\/film\/tmdb:165"/);assert.match(apiHTML,/href="\/film\/tmdb:4242"/);
context.untrustedTmdb={id:'tv-id',type:'watchlist',at:'2026-10-23T10:00:00Z',total:1,added:[{id:'show',filmId:'film:show',title:'Show',year:1999,tmdbId:'99'}],removed:[]};
assert.doesNotMatch(vm.runInContext('eventHTML(untrustedTmdb)',context),/href="\/film\/tmdb_99"/);
assert.match(vm.runInContext('eventHTML(untrustedTmdb)',context),/href="\/film\/show"/);
assert.match(apiHTML,/Gone \(1999\)<\/a><\/span><span class="event-stars"[^>]*>4 ★/);
assert.match(vm.runInContext('eventHTML(unstartedEvent)',context),/Снял отметку/);
assert.doesNotMatch(vm.runInContext('eventHTML(unstartedEvent)',context),/href=/);
context.ratedOnly={id:'rated-only',type:'watchlist',at:'2026-10-23T10:00:00Z',total:0,added:[],removed:[{id:'one',filmId:'film:one',title:'One',year:2001,rating:5},{id:'two',filmId:'film:two',title:'Two',year:2002,rating:0.5}]};
const ratedHTML=vm.runInContext('eventHTML(ratedOnly)',context);assert.match(ratedHTML,/Просмотрено · 2<\/p>/);assert.match(ratedHTML,/One \(2001\)<\/a><\/span><span class="event-stars"[^>]*>5 ★/);assert.match(ratedHTML,/Two \(2002\)<\/a><\/span><span class="event-stars"[^>]*>0,5 ★/);assert.doesNotMatch(ratedHTML,/Удалено|Добавлено ·/);
context.unknownOnly={id:'unknown-only',type:'watchlist',at:'2026-10-23T10:00:00Z',total:0,added:[],removed:[{id:'legacy',title:'Legacy',year:2001},{id:'plain',title:'Plain',year:2002}]};
const unknownHTML=vm.runInContext('eventHTML(unknownOnly)',context);assert.match(unknownHTML,/Удалено · 2<\/p>/);assert.match(unknownHTML,/Legacy \(2001\)/);assert.match(unknownHTML,/Plain \(2002\)/);assert.doesNotMatch(unknownHTML,/Просмотрено ·|Добавлено ·|★/);
context.lateEvent={id:'same-event',type:'watchlist',at:'2026-10-23T10:00:00Z',total:0,added:[],removed:[{id:'soon',filmId:'film:soon',title:'Soon',year:2014}]};
let lateHTML=vm.runInContext('eventHTML(lateEvent)',context);assert.match(lateHTML,/Удалено · 1<\/p>/);assert.match(lateHTML,/Soon \(2014\)/);assert.doesNotMatch(lateHTML,/Просмотрено ·|★/);
context.lateEvent.removed[0].rating=4;context.lateEvent.removed[0].ratingObservedAt='2026-10-23T12:00:00.000Z';
lateHTML=vm.runInContext('eventHTML(lateEvent)',context);assert.equal(context.lateEvent.id,'same-event');assert.match(lateHTML,/Просмотрено · 1<\/p>[\s\S]*Soon \(2014\)<\/a><\/span><span class="event-stars"[^>]*>4 ★/);assert.doesNotMatch(lateHTML,/Удалено|ratingObservedAt/);
context.tasteEvent={id:'taste-profile-3',type:'taste_profile',at:'2026-11-02T20:15:00.000Z',fromVersion:2,toVersion:3,changedFields:['horrorPreferences'],scope:'selective'};
let tasteHTML=vm.runInContext('eventHTML(tasteEvent)',context);
assert.match(tasteHTML,/>Модель вкуса<\/span>/);assert.match(tasteHTML,/Версия 2 → 3/);assert.match(tasteHTML,/Изменены предпочтения для хорроров/);assert.match(tasteHTML,/Влияние: выборочное/);
assert.match(tasteHTML,/21:15/,'the publication time is shown in Europe/Madrid');
assert.doesNotMatch(tasteHTML,/horrorPreferences|profileHash|approval|declarationSha256/);
context.tasteMany={...context.tasteEvent,changedFields:['horrorPreferences','comedyPreferences'],scope:'global'};
tasteHTML=vm.runInContext('eventHTML(tasteMany)',context);assert.match(tasteHTML,/Изменены несколько разделов модели вкуса/);assert.match(tasteHTML,/Влияние: глобальное/);assert.doesNotMatch(tasteHTML,/хоррор|комеди/);
context.tasteIdentity={...context.tasteEvent,fromVersion:null,toVersion:1,changedFields:[],scope:'identity'};
tasteHTML=vm.runInContext('eventHTML(tasteIdentity)',context);assert.match(tasteHTML,/Версия 1/);assert.match(tasteHTML,/Содержание модели не изменилось/);assert.doesNotMatch(tasteHTML,/Влияние:|→/);
context.tasteUnknown={id:'<script>',type:'taste_profile',at:'2026-11-02T20:15:00.000Z',fromVersion:2,toVersion:3,changedFields:['<img src=x onerror=alert(1)>','horrorPreferences'],scope:'not-a-scope',profile:'secret profile',approval:{declarationSha256:'abc'}};
tasteHTML=vm.runInContext('eventHTML(tasteUnknown)',context);assert.match(tasteHTML,/Изменены предпочтения для хорроров/);assert.doesNotMatch(tasteHTML,/Влияние:|<img|onerror|script>|secret profile|declarationSha256/);
context.unknownType={id:'mystery',type:'no_such_event',at:'2026-11-02T20:16:00.000Z',changedFields:['<script>alert(1)</script>']};
const unknownTypeHTML=vm.runInContext('eventHTML(unknownType)',context);assert.match(unknownTypeHTML,/activity-event/);assert.doesNotMatch(unknownTypeHTML,/Модель вкуса|<script>|alert/);
// AIR-410: the Discovery tick card. Fixed sentences chosen by kind and status; every number is a non-negative integer or 0; nothing stored reaches the page as markup.
{
 const base={id:'discovery-a',type:'discovery',kind:'run',at:'2026-11-10T13:05:00.000Z',startedAt:'2026-11-10T12:00:00.000Z',status:'finished',reason:'backlog_empty',chunks:3,checked:30,added:6,reused:3,screenedOut:6,touched:0,tmdbCalls:15,remaining:0,queueEmpty:true,error:null};
 const card=event=>{context.discoveryEvent=event;return vm.runInContext('eventHTML(discoveryEvent)',context);};
 let html=card(base);
 assert.match(html,/Найдено 6 новых фильмов/);assert.match(html,/<dt>Разобрано наблюдений<\/dt><dd>30<\/dd>/);assert.match(html,/<dt>Осталось в очереди<\/dt><dd>пуста<\/dd>/);
 assert.match(html,/<dt>Повторно использовано<\/dt><dd>3<\/dd>.*<dt>Отсеяно<\/dt><dd>6<\/dd>.*<dt>Запросов к TMDB<\/dt><dd>15<\/dd>/);assert.match(html,/data-event-id="discovery-a"/);
 html=card({...base,added:0});assert.match(html,/Новых фильмов не найдено/);assert.match(html,/<dt>Новых фильмов<\/dt><dd>0<\/dd>/,'a zero is shown, not hidden');
 html=card({...base,added:0,checked:0,chunks:1});assert.match(html,/Очередь Discovery пуста/);
 html=card({...base,added:0,checked:0,chunks:1,remaining:4,queueEmpty:false});assert.match(html,/Новых изменений нет/);assert.doesNotMatch(html,/Очередь Discovery пуста/,'0 checked with 4 left is not an empty queue');assert.match(html,/<dd>4<\/dd>/);
 html=card({...base,added:0,checked:0,remaining:null,queueEmpty:false});assert.match(html,/<dt>Осталось в очереди<\/dt><dd>неизвестен<\/dd>/,'an unknown remainder is not a zero');
 html=card({...base,kind:'empty',chunks:0,checked:0,added:0,reused:0,screenedOut:0,tmdbCalls:0});assert.match(html,/Очередь Discovery пуста/);assert.match(html,/Новых изменений нет\./);assert.match(html,/<dt>Новых фильмов<\/dt><dd>0<\/dd>/);
 html=card({...base,status:'superseded',reason:'stale_generation',remaining:12,queueEmpty:false});assert.match(html,/Прогон Discovery прерван: вышла новая программа/);assert.doesNotMatch(html,/успешно/);
 html=card({...base,status:'failed',reason:'recovery_exhausted',remaining:12,queueEmpty:false,error:'d1_unavailable'});assert.match(html,/Прогон Discovery остановлен после повторных ошибок/);assert.doesNotMatch(html,/d1_unavailable/,'an error code is not printed');
 html=card({...base,status:'stopped',reason:'executor_not_workflow',queueEmpty:false});assert.match(html,/Прогон Discovery остановлен/);
 html=card({id:'x',type:'discovery',at:'2026-11-10T13:05:00.000Z'});assert.match(html,/activity-event/);assert.match(html,/Новых изменений нет/,'a bare event still renders without a crash');
 const hostile=card({...base,id:'discovery-<b>',added:'<img src=x onerror=alert(1)>',checked:'<script>alert(1)</script>',reused:{toString(){return '<i>';}},screenedOut:-5,tmdbCalls:1.5,remaining:'<u>',status:'<svg onload=1>',kind:'<s>',error:'<script>'});
 assert.doesNotMatch(hostile.replace(/<span class="event-icon".*?<\/span>/,''),/<img|<script|<svg|<i>|<u>|<s>|onerror|onload/,'hostile fields never become markup');
 assert.match(hostile,/data-event-id="discovery-&lt;b&gt;"/,'the id attribute is escaped');
 for(const legacy of [{id:'e',type:'epg',at:'2026-11-10T13:05:00.000Z',films:1,archive:0,future:1,broadcasts:2}])assert.doesNotMatch(card(legacy),/Discovery/,'other types do not render the Discovery card');
}
// AIR-548 (ADR 0180): a refused start attempt is a neutral card of its own: no error styling, no processed counts, no packet title, nothing from the stored event printed unescaped.
{
 const card=event=>{context.skippedEvent=event;return vm.runInContext('eventHTML(skippedEvent)',context);};
 const base={id:'enrichment-skipped-req-1',type:'enrichment',at:'2026-11-20T10:15:00.000Z',stage:'skipped',protocol:'batch_v2',presentation:'batch_v2_skipped',reason:'already_running',requestId:'req-1',trigger:'scheduled',holderRunId:'9ffedadf-38e0-4c44-acc7-4b742ca6d260',holderAgeMs:420000};
 let html=card(base);
 assert.match(html,/Запуск прогнозов пропущен<\/p><p class="event-line">Предыдущий ещё выполняется/);assert.match(html,/Попытка запуска \(по расписанию\) отклонена/);
 assert.match(html,/Выполняется пакет <code>9ffedadf<\/code> · работает 7 мин/);assert.match(html,/Запрос: <code>req-1<\/code>\. Код: <code>already_running<\/code>/);
 assert.match(html,/data-event-id="enrichment-skipped-req-1"/);
 assert.doesNotMatch(html,/Пакет прогнозов|Обработано|Осталось|Не удалось|error|ошиб|0 фильмов/i,'neutral: not a packet, not an error, no processed or remaining count');
 html=card({...base,trigger:'manual'});assert.match(html,/\(вручную\)/);
 html=card({...base,trigger:undefined,holderRunId:undefined,holderAgeMs:undefined});assert.match(html,/Попытка запуска отклонена/);assert.doesNotMatch(html,/по расписанию|вручную|Выполняется пакет|работает \d/,'absent fields are not guessed');
 html=card({...base,requestId:'<img src=x onerror=alert(1)>',holderRunId:'"><script>',holderAgeMs:-5});assert.doesNotMatch(html,/<img|<script|onerror/,'unsafe ids are dropped, never printed');assert.doesNotMatch(html,/работает -/,'a negative age is not shown');
 // AIR-575 (ADR 0190): a start refused because the catalog was held is the same neutral card with its own fixed sentence; the cause is read through a fixed list, never printed as stored.
 {const heldBase={id:'enrichment-skipped-req-h',type:'enrichment',at:'2026-11-21T16:05:00.000Z',stage:'skipped',protocol:'batch_v2',presentation:'batch_v2_skipped',reason:'catalog_held',cause:'discovery_incomplete',requestId:'req-h',trigger:'scheduled'};
  let held=card(heldBase);
  assert.match(held,/Запуск прогнозов пропущен<\/p><p class="event-line">Каталог временно недоступен/);assert.match(held,/Попытка запуска \(по расписанию\) отклонена: каталог ещё загружается\. Фильмы не обрабатывались\./);
  assert.match(held,/Запрос: <code>req-h<\/code>\. Код: <code>prediction_catalog_held<\/code> · причина: <code>discovery_incomplete<\/code>/);assert.match(held,/data-event-id="enrichment-skipped-req-h"/);
  assert.doesNotMatch(held,/предыдущий ещё выполняется|Выполняется пакет|already_running|Пакет прогнозов|Обработано|Осталось|error|ошиб/i,'neutral, and not the lease-refusal text');
  assert.match(card({...heldBase,cause:'discovery_fence'}),/отклонена: каталог временно закрыт для чтения\. Фильмы не обрабатывались\./);
  for(const cause of ['discovery_incomplete','discovery_fence',undefined])assert.doesNotMatch(card({...heldBase,cause}),/очеред|lease|публикаци|EPG|Следующий запуск|не менял/i,'the card asserts only the refusal and unprocessed films: nothing about the queue, the lease, an EPG publication or the next start');
  held=card({...heldBase,cause:'<script>alert(1)</script>',requestId:'"><img src=x onerror=alert(1)>',trigger:undefined});
  assert.match(held,/каталог временно недоступен\./);assert.doesNotMatch(held,/<script|<img|onerror|по расписанию|вручную|причина:/,'an unknown cause and an unsafe id are never printed, an absent trigger is not guessed');}
 // an older skipped Event is never the baseline of a later queue comparison
 context.run1={id:'a',type:'enrichment',at:'2026-11-20T09:00:00.000Z',added:1,updated:0,remaining:10,stage:'complete'};
 context.run2={id:'b',type:'enrichment',at:'2026-11-20T11:00:00.000Z',added:1,updated:0,remaining:20,stage:'complete'};
 context.skipBetween={...base,at:'2026-11-20T10:00:00.000Z'};
 vm.runInContext("loadedEvents.clear();for(const e of [run1,skipBetween,run2])loadedEvents.set(e.id,e);",context);
 const baseline=vm.runInContext("(()=>{const ordered=[...loadedEvents.values()].sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));let older=null;const by=new Map();for(const event of [...ordered].reverse())if(event.type==='enrichment'&&event.presentation!=='batch_v2_skipped'){by.set(event.id,older);older=event;}return by.get('b')?.id;})()",context);
 assert.equal(baseline,'a','the skipped Event does not become the queue baseline of the next run');
}
context.delayed={id:'late',type:'epg',at:'2026-11-29T12:00:00.000Z',occurredAt:'2026-11-29T11:26:00.000Z',films:1,archive:0,future:0,broadcasts:1};
const delayedHTML=vm.runInContext('eventHTML(delayed)',context);
assert.match(delayedHTML,/<time datetime="2026-11-29T12:00:00.000Z">/);
assert.doesNotMatch(delayedHTML,/Произошло:/);
assert.doesNotMatch(vm.runInContext('eventHTML({id:"same",type:"epg",at:"2026-11-29T12:00:00.000Z",occurredAt:"2026-11-29T12:00:00.000Z",films:1,archive:0,future:0,broadcasts:1})',context),/Произошло:/);
console.log('Activity UI: taste-profile publication event, unknown scope, unknown type and the Discovery tick card passed');
// A film_id terminal Event (canonical film.id rows, no queue remainder): the named films with this run's rating, the folded sources and failures, and no «Осталось в очереди» row.
{
 context.filmIdEvent={id:'enrichment-run',type:'enrichment',at:'2026-12-26T10:00:00.000Z',queueSchemaVersion:6,presentation:'batch_v2_terminal',protocol:'batch_v2',keyScheme:'film_id',stage:'complete',stopReason:'batch_complete',selectedCount:2,added:1,updated:0,failed:1,delta:{added:1,updated:0,failed:1},
  details:{processed:2,success:[{filmId:'film:tmdb:9',title:'Новое дело',year:2021,status:'created',rating:4,source:{kinds:['metadata','web_research'],accesses:['full_text'],authors:['Jane Reviewer']}}],failure:[{filmId:'film:tmdb:8',title:'Другой',year:2020,kind:'parse_error',attempts:2}]}};
 const card=vm.runInContext('eventHTML(filmIdEvent)',context);
 assert.match(card,/Спрогнозирован 1 фильм/);assert.match(card,/href="\/film\/tmdb:9">Новое дело \(2021\)<\/a>/);assert.match(card,/прогноз 4 из 5/);
 assert.match(card,/<dt>Обработано<\/dt><dd>2<\/dd>/);assert.doesNotMatch(card,/Осталось в очереди|В окне просмотра/);
 assert.match(card,/Источники прогнозов/);assert.match(card,/метаданные, веб-исследование \(полный текст\) · Jane Reviewer/);
 assert.match(card,/Не удалось получить прогноз · 1/);assert.match(card,/Не удалось разобрать ответ модели · неудачных попыток: 2/);
 console.log('Activity UI: film_id prediction card passed');
}
