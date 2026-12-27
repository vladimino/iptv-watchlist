// AIR-816. The weekly poster writer is retired. Its stored `catalog_posters` Events stay readable with their card; the Events screen offers no filter for the
// retired type, and they stay in «Все события».
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const html=fs.readFileSync('public/index.html','utf8'),app=fs.readFileSync('public/app.js','utf8');
// Events: card and detail of stored completed, deferred and failed reports; nothing stored reaches the page as markup.
const ctx=vm.createContext({Date,Intl,URL,Set,Map});vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+app.replace(/init\(\);\s*$/,''),ctx);
const base={id:'catalog_posters:2026-11-15T00:00:00.000Z:final',type:'catalog_posters',at:'2026-11-15T03:30:00.000Z',outcome:'completed',final:true,weekStart:'2026-11-15T00:00:00.000Z',runId:'catalog_posters-2026-11-15',scanned:9,due:5,checked:5,hydrated:2,noPoster:3,retryable:0,deferredBusy:0,pending:0,rateLimit:false,durationMs:1200};
const card=event=>{ctx.ev=event;return vm.runInContext('eventHTML(ev)',ctx);};
let card1=card(base);
assert.match(card1,/Добавлено 2 постера/);assert.match(card1,/<dt>Проверено<\/dt><dd>5<\/dd>/);assert.match(card1,/<dt>Постеров добавлено<\/dt><dd>2<\/dd>/);assert.match(card1,/<dt>Нет постера на TMDB<\/dt><dd>3<\/dd>/);assert.match(card1,/data-event-id="catalog_posters:/);assert.match(card1,/<time datetime="2026-11-15T03:30:00.000Z">/);
card1=card({...base,id:'catalog_posters:2026-11-15T00:00:00.000Z:deferred',outcome:'deferred',final:false,pending:4,retryable:1,deferredBusy:1,nextRetryAt:'2026-11-17T12:00:00.000Z'});
assert.match(card1,/Проверка постеров отложена/);assert.match(card1,/не итог недели/);assert.match(card1,/Следующая попытка не раньше/);assert.match(card1,/<dt>Ещё в очереди<\/dt><dd>4<\/dd>/);assert.doesNotMatch(card1,/проверены/,'a deferred report is never shown as final success');
card1=card({...base,outcome:'failed',final:true});
assert.match(card1,/не удалась/);assert.match(card1,/нужно внимание владельца/);assert.doesNotMatch(card1,/Постеры каталога проверены/);
card1=card({...base,checked:null,noPoster:'<img src=x onerror=1>',runId:'<script>'});
assert.match(card1,/<dt>Проверено<\/dt><dd>неизвестно<\/dd>/);assert.doesNotMatch(card1,/<img|<script|onerror|catalog_posters-2026/,'unknown counts are not 0 and stored text is not markup; no run id or raw log');
assert.equal(vm.runInContext("EVENT_TYPE_FILTERS.some(f=>f.id==='catalog_posters'||f.types?.includes('catalog_posters'))",ctx),false,'no filter for the retired type');
assert.equal(vm.runInContext("eventTypeFrom('?type=catalog_posters')",ctx),'all','an old bookmark falls back to all');
assert.equal(vm.runInContext("eventMatchesType({type:'catalog_posters'},'all')",ctx),true,'stored events stay in the list');
assert.doesNotMatch(html,/data-event-type="catalog_posters"/);
console.log('catalog-poster-footer: stored catalog_posters events keep their card and no filter is offered');
