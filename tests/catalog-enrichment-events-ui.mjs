// AIR-700: the Events renderer draws the `catalog_enrichment` run report (counts, honest unknowns, SQL failures kept apart from enrichment errors) and the
// type filter «Обогащение каталога» covers it together with `canonical_producer`. Sanitized shapes of the real stored events; no network.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const app = fs.readFileSync('public/app.js', 'utf8');
const ctx = vm.createContext({URL, URLSearchParams, Set, Map, Date, Intl, document: {querySelector: () => null, querySelectorAll: () => []}, window: {location: {href: 'http://x/events', search: ''}, addEventListener() {}}});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js', 'utf8') + '\n' + app.replace(/init\(\);\s*$/, ''), ctx);
const run = code => vm.runInContext(code, ctx);
const make = over => ({id: 'ce-00000004-0', type: 'catalog_enrichment', at: '2026-11-28T21:32:00.000Z', outcome: 'finished', stop: 'handover', durationMs: 75000,
  counts: {films: 1, signals: 1, units: 7, steps: 3, statements: 300, failedStatements: 0, committedLive: 7, committedBackground: 0, yields: 0, deferred: 0, errors: 0, disagreements: 0},
  bySource: {tmdb: {requests: 4, transport: 0, failed: 0, cooldownSkips: 0}}, ...over});
const html = event => run(`eventHTML(${JSON.stringify(event)})`);

{
  const out = html(make());
  assert.match(out, /<p class="event-title">Обработано 7 единиц<\/p>/);
  assert.match(out, />Метаданные<\/span>/);
  assert.match(out, /<dt>Обработано единиц<\/dt><dd>7<\/dd>/);
  assert.match(out, /пакет обработан, работа продолжится следующим запуском/, 'a handover is not the end of the queue');
  assert.match(out, /tmdb: запросов 4/);
  assert.match(out, /Успех/);
  assert.ok(out.includes('<p class="event-title">'), 'a body, not a date-only card');
}
{
  const out = html(make({stop: 'idle', counts: {units: 0, errors: 0, failedStatements: 0}}));
  assert.match(out, /Работы нет/);
  assert.match(out, /<dt>Обработано единиц<\/dt><dd>0<\/dd>/);
  assert.match(out, /Успех/);
}
{
  const out = html(make({counts: {units: 7, errors: 0, failedStatements: 319}}));
  assert.match(out, /<p class="event-line">319 операций записи не прошли<\/p>/);
  assert.match(out, /<dt>Ошибки<\/dt><dd>0<\/dd>/, 'failedStatements never become failed films');
  assert.match(out, /Предупреждение/);
}
{
  const out = html(make({counts: {units: 5, failedStatements: 4}}));
  assert.match(out, /4 операции записи не прошли/);
  assert.match(out, /<dt>Ошибки<\/dt><dd>неизвестно<\/dd>/);
  assert.match(out, /Предупреждение/);
  assert.match(html(make({counts: {}})), /^(?:(?!Успех)[\s\S])*$/, 'empty counts: no success');
  assert.match(html(make({outcome: 'stopped', stop: 'error', counts: {units: 1}})), /Ошибка[\s\S]*Запуск завершился ошибкой/);
  assert.match(html(make({outcome: 'stopped', stop: 'not_active', counts: {}})), /Предупреждение[\s\S]*Управление неактивно/);
  assert.match(html(make()), /не обязательно разные фильмы/);
  assert.match(html(make()), /Передача следующему запуску не означает, что вся очередь обработана/);
  assert.doesNotMatch(html(make({stop: 'idle'})), /вся очередь обработана|не число фильмов с ошибкой/);
  assert.match(html(make({counts: {units: 7, errors: 0, failedStatements: 319}})), /не число фильмов с ошибкой/);
  assert.match(html(make()), /<dt>Обработок фильма в запуске<\/dt><dd>1<\/dd>/);
}
{
  const out = html(make({counts: {units: 5}}));
  assert.match(out, /<dt>Ошибки<\/dt><dd>неизвестно<\/dd>/, 'unknown is not zero');
  assert.doesNotMatch(out, /<dt>Ошибки<\/dt><dd>0<\/dd>/);
}
{
  const out = html(make({outcome: 'stopped', stop: 'error_backoff', counts: {units: 2, errors: 3}}));
  assert.match(out, /Остановлено из-за ошибок/);
  assert.match(out, /Ошибка/);
  assert.match(html(make({outcome: 'stopped', stop: 'yield'})), /Уступило публикации программы/);
  assert.match(html(make({outcome: 'stopped', stop: 'paused'})), /приостановлено/i);
}
{
  const out = html(make({counts: null, stop: null}));
  assert.doesNotMatch(out, /Успех/, 'a damaged known type is not a success');
  assert.match(out, /<p class="event-title">Отчёт запуска<\/p>/);
}
{
  const counts={units:2,filmSteps:1,errors:0,failedStatements:0};
  const hour=html({id:'h',type:'catalog_enrichment',report:'progress',at:'2026-11-29T21:00:00.000Z',from:'2026-11-29T18:00:00.000Z',until:'2026-11-29T19:00:00.000Z',counts});
  assert.match(hour,/<p class="event-line">За час, 19:00–20:00<\/p>/);assert.match(hour,/не число разных фильмов и не итог эпизода/);
  assert.match(hour,/дельта завершённого часа UTC, а не накопленный итог эпизода/);
  assert.match(html({id:'q',type:'catalog_enrichment',report:'progress',at:'2026-11-29T21:00:00.000Z',counts:{...counts,failedStatements:3}}),/не число фильмов с ошибкой/);
  assert.match(html({id:'k',type:'catalog_enrichment',report:'progress',at:'2026-11-29T21:00:00.000Z',hour:'20261129t18',counts}),/За час, 19:00–20:00/);
  const final=html({id:'f',type:'catalog_enrichment',report:'final',at:'2026-11-29T21:00:00.000Z',counts});
  assert.match(final,/<p class="event-line">Итог работы<\/p>/);assert.doesNotMatch(final,/За час/);
  const first=html({id:'t',type:'catalog_enrichment',report:'transition',transition:'sql_warning',at:'2026-11-29T21:00:00.000Z',counts});
  assert.match(first,/<p class="event-line">Первое наблюдение<\/p>/);assert.match(first,/а не итог эпизода/);
  assert.match(html({id:'p',type:'catalog_enrichment',report:'progress',at:'2026-11-29T21:00:00.000Z',counts,person:{attempted:1,committed:1,namesWritten:1,portraitsWritten:0,failed:0,deferred:0}}),/не число изменённых Персон/);
}
{
  // each caveat appears exactly once
  const counts={units:2,filmSteps:1,errors:0,failedStatements:3};
  const once=(out,text)=>assert.equal(out.split(text).length-1,1,text);
  const hour=html({id:'o1',type:'catalog_enrichment',report:'progress',at:'2026-11-29T21:00:00.000Z',counts});
  once(hour,'не число фильмов с ошибкой');once(hour,'Счётчики — дельта');
  const card=html(make({counts}));
  once(card,'не число фильмов с ошибкой');once(card,'вся очередь обработана');
}
{
  // Owner rule 25 Dec 2026: error when a failing period wrote nothing, warning for items stuck after several retries, else success.
  const badge=(report,counts,person,stuck)=>run(`eventPresentationStatus(${JSON.stringify({type:'catalog_enrichment',report,counts,person,stuck})})`);
  const busy={units:5,filmSteps:3,errors:2,failedStatements:11},idle={...busy,units:0};
  for(const report of ['progress','final']){
    assert.equal(badge(report,busy),'success',report);
    assert.equal(badge(report,idle),'error',report);
    assert.equal(badge(report,idle,{committed:4}),'success',report);
    assert.equal(badge(report,busy,undefined,0),'success',report);
    assert.equal(badge(report,busy,undefined,2),'warning',report);
    assert.equal(badge(report,idle,undefined,2),'error',report);
    assert.equal(badge(report,{units:0,filmSteps:0,errors:0,failedStatements:0},undefined,1),'error',report);
    assert.equal(badge(report,idle,{committed:4},2),'warning',report);
    assert.equal(badge(report,{...busy,filmSteps:null}),null,report);
  }
  const quiet=html({id:'r1',type:'catalog_enrichment',report:'progress',at:'2026-11-29T21:00:00.000Z',counts:busy});
  assert.doesNotMatch(quiet,/<p class="event-line">11 операций записи не прошли/);
  assert.match(quiet,/Неудачных SQL-операций/);
  assert.match(html({id:'r2',type:'catalog_enrichment',report:'progress',at:'2026-11-29T21:00:00.000Z',counts:idle}),/<p class="event-line">11 операций записи не прошли/);
  const stuck={id:'r3',type:'catalog_enrichment',report:'progress',at:'2026-11-29T21:00:00.000Z',counts:busy,stuck:2};
  assert.match(html(stuck),/<p class="event-line">2 объекта не записаны после нескольких попыток/);
  assert.match(html(stuck),/<dt>Не записано после 3 попыток<\/dt><dd>2<\/dd>/);
  assert.match(run(`eventToastDetail(${JSON.stringify(stuck)})`),/не записано после повторов: 2/);
  assert.doesNotMatch(html({...stuck,stuck:0}),/после нескольких попыток|после 3 попыток/);
  assert.doesNotMatch(html(stuck),/event-stuck/,'an Event without the list renders as before');
  const items=[
    {kind:'film',id:'film:tmdb:1',name:'Схватка',parts:['credits','localization'],attempts:5},
    {kind:'person',id:'person:actor/al',name:'<Al>',parts:['name','portrait','later_part'],attempts:4},
    {kind:'film',id:'film:tmdb:2',name:'Heat',titleLabel:'original_title',parts:['core','film'],attempts:3},
    {kind:'film',id:'film:tmdb:3',name:null,titleState:'title_conflict',parts:['core'],attempts:3},
    {kind:'person',id:'person:actor/x',name:null,parts:['name'],attempts:3}];
  const listed=html({...stuck,stuck:25,stuckItems:items});
  const details=listed.slice(listed.indexOf('<details'));
  assert.match(details,/<li><a href="\/film\/film%3Atmdb%3A1">Схватка<\/a> — актёры и режиссёры, перевод названия · попыток: 5<\/li>/);
  assert.match(details,/<a href="\/person\/person%3Aactor%2Fal">&lt;Al&gt;<\/a> — имя, портрет · попыток: 4/);
  assert.match(details,/>Heat, исходное название<\/a> — сведения о фильме, проверка идентификаторов/);
  assert.match(details,/>Названия расходятся<\/a>/);
  assert.match(details,/>Имя неизвестно<\/a>/);
  assert.match(details,/и ещё 20/);
  assert.doesNotMatch(details,/later_part|>film:|>person:/);
  assert.doesNotMatch(html({...stuck,stuck:5,stuckItems:items}),/и ещё/);
}
{
  // Owner screenshot: in the narrow sidebar card a four-digit detail value broke inside the number («1 45» / «7»). The value column wraps only at real spaces (ru grouping is a no-break space); the label wraps instead.
  const rule=/\.activity-event dd\{([^}]*)\}/.exec(fs.readFileSync('public/styles.css','utf8'))[1];
  assert.match(rule,/overflow-wrap:normal/);
  assert.match(rule,/word-break:normal/);
}
assert.equal(run(`eventMatchesType({type:'catalog_enrichment'},'catalog_enrichment')`), true);
assert.equal(run(`eventMatchesType({type:'catalog_enrichment'},'canonical_producer')`), false);
assert.equal(run(`eventMatchesType({type:'canonical_producer'},'canonical_producer')`), true);
assert.equal(run(`eventMatchesType({type:'catalog_posters'},'canonical_producer')`), false);
assert.equal(run(`eventMatchesResult({type:'catalog_enrichment',outcome:'stopped',stop:'yield',counts:{}},'interrupted')`), true);
assert.equal(run(`KNOWN_EVENT_TYPES.has('some_future_type')`), false);

// AIR-736: episode payloads (ADR 0233) render beside legacy run cards. Null is not 0. filmSteps is not distinct films.
// Each id is its own card. Sorting stays by `at` (publication time), so a later-published legacy card can sit above an earlier episode.
const episode = over => ({type: 'catalog_enrichment', at: '2026-11-29T21:35:00.000Z', ...over});
{
  const legacy = html(make({id: 'ce-legacy', at: '2026-11-29T21:46:00.000Z'}));
  const warning = html(episode({id: 'ceep-10-sql_warning-1', report: 'transition', transition: 'sql_warning', counts: {failedStatements: 352, errors: 0, units: 25, filmSteps: 2}}));
  const error = html(episode({id: 'ceep-10-enrichment_error-1', report: 'transition', transition: 'enrichment_error', observation: {errors: 1, generation: 6}, counts: {errors: 1, failedStatements: 0, units: 28, filmSteps: 2}}));
  const storedUnknown = html(episode({id: 'ceep-10-enrichment_error-stored', report: 'transition', transition: 'enrichment_error', observation: {errors: 1}, counts: {errors: null, failedStatements: null, units: null, filmSteps: null}}));
  const partial = html(episode({id: 'ceep-11-final', report: 'final', stop: 'quiescence', counts: {units: null, filmSteps: null, errors: null, failedStatements: null}, observation: {failedStatements: 4}}));
  const complete = html(episode({id: 'ceep-12-final', report: 'final', stop: 'quiescence', counts: {units: 104, filmSteps: 30, errors: 0, failedStatements: 352}}));
  const unknown = html(episode({id: 'ceep-13-final', report: 'final', stop: 'quiescence', counts: {units: 10, filmSteps: null, errors: 0, failedStatements: 0}}));
  const stopped = html(episode({id: 'ceep-14-final', report: 'final', stop: 'stopped', counts: {units: 3, filmSteps: 3, errors: 0, failedStatements: 0}}));
  assert.match(legacy, /Обработок фильма в запуске/);
  assert.doesNotMatch(legacy, /Обработок фильма<\/dt><dd>неизвестно/, 'a legacy card keeps counts.films');
  assert.match(warning, /data-event-id="ceep-10-sql_warning-1"/);
  assert.match(warning, /Предупреждение/);
  assert.match(warning, /<dt>Обработано единиц<\/dt><dd>25<\/dd>/);
  assert.match(warning, /<dt>Обработок фильма<\/dt><dd>2<\/dd>/);
  assert.match(warning, /352 операции записи не прошли/);
  assert.doesNotMatch(warning, /восстановлен/i);
  assert.doesNotMatch(warning, /<dd>неизвестно<\/dd>/, 'a first-observation tick with stored counters is not unknown');
  assert.match(error, /data-event-id="ceep-10-enrichment_error-1"/);
  assert.match(error, /Ошибка/);
  assert.match(error, /<dt>Ошибки<\/dt><dd>1<\/dd>/);
  assert.doesNotMatch(error, /Наблюдались ошибки обогащения/, 'known tick errors are the row, not a partial-note aside');
  assert.match(storedUnknown, /<dt>Наблюдались ошибки обогащения \(неполный шаг\)<\/dt><dd>1<\/dd>/);
  assert.match(storedUnknown, /<dt>Ошибки<\/dt><dd>неизвестно<\/dd>/, 'a stored payload that still has null counts stays honest unknown');
  assert.match(partial, /<dt>Неудачных SQL-операций<\/dt><dd>неизвестно<\/dd>/);
  assert.match(partial, /<dt>Наблюдались неудачные SQL-операции \(неполный шаг\)<\/dt><dd>4<\/dd>/);
  assert.match(partial, /<dt>Ошибки<\/dt><dd>неизвестно<\/dd>/);
  assert.doesNotMatch(partial, /<dt>Ошибки<\/dt><dd>0<\/dd>/);
  assert.doesNotMatch(partial, /event-status-/);
  assert.doesNotMatch(partial, /уже записан/);
  assert.match(complete, /<dt>Обработок фильма<\/dt><dd>30<\/dd>/);
    assert.match(complete, /Успех/);
  assert.match(complete, /<dt>Неудачных SQL-операций<\/dt><dd>352<\/dd>/);
  assert.match(complete, /<dt>Ошибки<\/dt><dd>0<\/dd>/);
  assert.match(html(episode({id: 'ceep-15-final', report: 'final', counts: {units: 1, filmSteps: 1, errors: 0, failedStatements: 0}})), /<dt>Неудачных SQL-операций<\/dt><dd>0<\/dd>/);
  assert.doesNotMatch(complete, /Обработок фильма в запуске/);
  assert.match(unknown, /Итог не подтверждён/);
  assert.doesNotMatch(unknown, /Успех|Предупреждение/);
  assert.match(stopped, /Обогащение остановлено/);
  assert.match(stopped, /<code>stopped<\/code>/);
  assert.match(stopped, /Успех/);
  const ids = [legacy, warning, error, partial, complete, unknown, stopped].map(card => card.match(/data-event-id="([^"]+)"/)[1]);
  assert.equal(new Set(ids).size, ids.length, 'each id is its own card');
}
assert.equal(run(`eventPresentationStatus(${JSON.stringify(episode({report: 'final', counts: {units: 1, filmSteps: 1, errors: 0, failedStatements: 0}}))})`), 'success');
assert.equal(run(`eventPresentationStatus(${JSON.stringify(episode({report: 'final', outcome: 'finished', stop: 'handover', counts: {films: 1, errors: 0, failedStatements: 0}}))})`), null, 'a final does not fall through to the legacy run badge');
assert.equal(run(`eventPresentationStatus(${JSON.stringify(episode({report: 'other', outcome: 'finished', stop: 'handover', counts: {errors: 0, failedStatements: 0}}))})`), null);
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'transition', transition: 'sql_warning', counts: {failedStatements: 352, errors: 0, units: 25, filmSteps: 2}}))})`), 'неудачные SQL-операции, SQL: 352');
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'transition', transition: 'enrichment_error', observation: {errors: 1}, counts: {errors: 1, failedStatements: 0, units: 28, filmSteps: 2}}))})`), 'ошибка обогащения, SQL: 0, ошибок: 1');
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'transition', transition: 'enrichment_error', observation: {errors: 1}, counts: {errors: null, failedStatements: null}}))})`), 'ошибка обогащения, SQL: неизвестно, наблюдение ошибок: 1, сумма неизвестна');
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'final', stop: 'quiescence', counts: {units: null, filmSteps: null, errors: null, failedStatements: null}, observation: {failedStatements: 4}}))})`), 'итог не подтверждён, наблюдение SQL: 4, сумма неизвестна');
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'final', stop: 'quiescence', counts: {units: 104, filmSteps: 30, errors: 0, failedStatements: 0}}))})`), 'итог работы, единиц: 104, SQL: 0');
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'final', stop: 'quiescence', counts: {units: 104, filmSteps: 30, errors: 0, failedStatements: 352}}))})`), 'итог работы, единиц: 104, SQL: 352');
assert.equal(run(`eventToastDetail(${JSON.stringify(make())})`), 'обработан пакет, единиц: 7');
{
  const progress = episode({id: 'ceep-10-hour-20261129t21', report: 'progress', hour: '20261129t21', counts: {units: 12, filmSteps: 4, errors: 0, failedStatements: 0}});
  const htmlProgress = html(progress);
  assert.match(htmlProgress, /<p class="event-title">Обработано 12 единиц<\/p>/);
  assert.match(htmlProgress, /<dt>Обработано единиц<\/dt><dd>12<\/dd>/);
  assert.doesNotMatch(htmlProgress, /итог работы/);
  assert.equal(run(`eventPresentationStatus(${JSON.stringify(progress)})`), 'success');
  assert.equal(run(`eventToastDetail(${JSON.stringify(progress)})`), 'прогресс за час, единиц: 12, SQL: 0');
}

// The real loadEvents / renderActivity / noteEventsForToasts path. A final can be on the page while its transition is still owed.
{
  const list = {innerHTML: ''};
  const status = {textContent: ''};
  const region = {children: [], appendChild(n) {n.parentNode = region; this.children.push(n);}, removeChild(n) {this.children.splice(this.children.indexOf(n), 1);}};
  const live = vm.createContext({
    URL, URLSearchParams, Set, Map, Date, Intl, setTimeout, clearTimeout,
    document: {
      querySelector(sel) {return sel === '#activity-list' ? list : sel === '#activity-status' ? status : sel === '.activity-scroll' ? {scrollTop: 0, querySelector() {return null;}, querySelectorAll: () => [], setAttribute() {}, removeAttribute() {}} : null;},
      querySelectorAll: () => [],
      getElementById: id => id === 'toast-region' ? region : null,
      createElement: () => ({setAttribute() {}, addEventListener() {}, innerHTML: ''}),
      body: {appendChild() {}}
    },
    window: {location: {href: 'http://x/', search: ''}, addEventListener() {}}
  });
  const pages = [];
  live.fetch = async () => ({ok: true, json: async () => pages.shift()});
  vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+app.replace(/init\(\);\s*$/, ''), live);
  const legacy = {id: 'ce-legacy', type: 'catalog_enrichment', at: '2026-11-29T21:46:00.000Z', outcome: 'finished', stop: 'handover', counts: {films: 1, units: 7, errors: 0, failedStatements: 0}};
  const final = {id: 'ceep-10-final', type: 'catalog_enrichment', at: '2026-11-29T21:40:00.000Z', report: 'final', stop: 'quiescence', counts: {units: 0, filmSteps: 30, errors: 0, failedStatements: 352}};
  const warning = {id: 'ceep-10-sql_warning-1', type: 'catalog_enrichment', at: '2026-11-29T21:50:00.000Z', report: 'transition', transition: 'sql_warning', counts: {failedStatements: 352, errors: null, units: null, filmSteps: null}};
  const ids = () => [...list.innerHTML.matchAll(/data-event-id="([^"]+)"/g)].map(m => m[1]);
  pages.push({events: [legacy], cursor: null});
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  assert.equal(region.children.length, 0, 'the first page only baselines toast ids');
  pages.push({events: [final, legacy], cursor: null});
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  assert.deepEqual(ids(), ['ce-legacy', 'ceep-10-final'], 'publication at orders a later legacy tick above an earlier final');
  assert.match(list.innerHTML, /ceep-10-final[\s\S]*352 операции записи не прошли/);
  assert.doesNotMatch(list.innerHTML, /уже записан/);
  assert.equal(region.children.length, 1, 'the final toasts once');
  vm.runInContext('eventResultFilterId="warning";eventsScreen=true;renderActivity()', live);
  assert.deepEqual(ids(), [], 'a final that wrote nothing is not a warning');
  vm.runInContext('eventResultFilterId="error";renderActivity()', live);
  assert.deepEqual(ids(), ['ceep-10-final'], 'the result filter keeps the error final and drops the success tick');
  vm.runInContext('eventResultFilterId="all"', live);
  pages.push({events: [warning, legacy, final], cursor: null});
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  assert.deepEqual(ids(), ['ceep-10-sql_warning-1', 'ce-legacy', 'ceep-10-final'], 'a later-published transition joins the same journal');
  assert.equal(region.children.length, 2, 'the transition toasts once and the final is not repeated');
  pages.push({events: [warning, legacy, final], cursor: null});
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  assert.equal(region.children.length, 2, 'a repeated poll does not toast again');
}
// ADR 0268 addendum: the Person section of an hourly progress card.
{
  const base = {id: 'ceep-1-hour-20261206t10', type: 'catalog_enrichment', report: 'progress', at: '2026-12-06T10:00:00.000Z', hour: '20261206t10', episode: {lowerGen: 1},
    counts: {units: 0, filmSteps: 0, errors: 0, failedStatements: 0}};
  const person = {attempted: 5, committed: 4, namesWritten: 3, portraitsWritten: 1, failed: 0, deferred: 0};
  const out = html({...base, person});
  assert.match(out, /<dt>Персоны: обработано записей<\/dt><dd>4<\/dd>/);
  assert.match(out, /<dt>Персоны: записано имён<\/dt><dd>3<\/dd>/);
  assert.match(out, /<dt>Персоны: записано портретов<\/dt><dd>1<\/dd>/);
  assert.doesNotMatch(out, /Персоны: ошибок|Персоны: отложено|обновлен|изменен/);
  assert.match(out, /<p class="event-title">Записано 3 имени и 1 портрет<\/p>/);
  assert.doesNotMatch(out, /<dt>Обработано единиц|<dt>Обработок фильма|<dt>Ошибки<\/dt>/, 'a Person-only hour omits the Film rows');
  const mixed = html({...base, counts: {units: 2, filmSteps: 1, errors: 0, failedStatements: 0}, person});
  assert.match(mixed, /<dt>Обработано единиц<\/dt><dd>2<\/dd>/);
  assert.match(mixed, /<dt>Персоны: записано имён<\/dt>/);
  assert.match(html({...base, counts: {units: null, filmSteps: 0, errors: 0, failedStatements: 0}, person}), /<dt>Обработано единиц<\/dt><dd>неизвестно<\/dd>/);
  assert.match(html(base), /<dt>Обработано единиц<\/dt><dd>0<\/dd>/, 'Film-only keeps its rows');
  const bad = html({...base, person: {...person, failed: 2, deferred: 1}});
  assert.match(bad, /<dt>Персоны: ошибок<\/dt><dd>2<\/dd>/);
  assert.match(bad, /<dt>Персоны: отложено<\/dt><dd>1<\/dd>/);
  assert.doesNotMatch(html(base), /Персон/, 'no proven Person facts: no Person line, no zero');
  assert.doesNotMatch(html({...base, person: {committed: 4}}), /Персон/, 'a partial section is not drawn');
  const compact = run(`eventToastDetail(${JSON.stringify({...base, person: {...person, failed: 2}})})`);
  assert.match(compact, /Персоны: обработано 4 \(имён 3, портретов 1\), ошибок Персон: 2/);
  assert.doesNotMatch(run(`eventToastDetail(${JSON.stringify(base)})`), /Персон/);
}
console.log('catalog-enrichment-events-ui: ok');
