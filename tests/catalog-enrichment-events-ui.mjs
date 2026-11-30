// AIR-700: the Events renderer draws the `catalog_enrichment` run report (counts, honest unknowns, SQL failures kept apart from enrichment errors) and the
// type filter «Обогащение каталога» covers it together with `canonical_producer`. Sanitized shapes of the real stored events; no network.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const app = fs.readFileSync('public/app.js', 'utf8');
const ctx = vm.createContext({URL, URLSearchParams, Set, Map, Date, Intl, document: {querySelector: () => null, querySelectorAll: () => []}, window: {location: {href: 'http://x/events', search: ''}, addEventListener() {}}});
vm.runInContext(fs.readFileSync('public/return-home.js', 'utf8') + '\n' + app.replace(/init\(\);\s*$/, ''), ctx);
const run = code => vm.runInContext(code, ctx);
const make = over => ({id: 'ce-00000004-0', type: 'catalog_enrichment', at: '2026-11-28T21:32:00.000Z', outcome: 'finished', stop: 'handover', durationMs: 75000,
  counts: {films: 1, signals: 1, units: 7, steps: 3, statements: 300, failedStatements: 0, committedLive: 7, committedBackground: 0, yields: 0, deferred: 0, errors: 0, disagreements: 0},
  bySource: {tmdb: {requests: 4, transport: 0, failed: 0, cooldownSkips: 0}}, ...over});
const html = event => run(`eventHTML(${JSON.stringify(event)})`);

{
  const out = html(make());
  assert.match(out, /Обогащение метаданных: обработан пакет/);
  assert.match(out, /<dt>Обработано единиц<\/dt><dd>7<\/dd>/);
  assert.match(out, /не означает, что вся очередь обработана/, 'a handover is not the end of the queue');
  assert.match(out, /tmdb: запросов 4/);
  assert.match(out, /Успех/);
  assert.ok(out.includes('<p>'), 'a body, not a date-only card');
}
{
  const out = html(make({stop: 'idle', counts: {units: 0, errors: 0, failedStatements: 0}}));
  assert.match(out, /работы нет/);
  assert.match(out, /<dt>Обработано единиц<\/dt><dd>0<\/dd>/);
  assert.match(out, /Успех/);
}
{
  const out = html(make({counts: {units: 7, errors: 0, failedStatements: 319}}));
  assert.match(out, /Неудачных SQL-операций: 319\. Это не число фильмов с ошибкой; ошибок обогащения нет/);
  assert.match(out, /<dt>Ошибки<\/dt><dd>0<\/dd>/, 'failedStatements never become failed films');
  assert.match(out, /Предупреждение/);
}
{
  const out = html(make({counts: {units: 5, failedStatements: 4}}));
  assert.doesNotMatch(out, /ошибок обогащения нет/, 'absence is asserted only for a confirmed zero');
  assert.match(out, /число ошибок обогащения неизвестно/);
  assert.match(out, /Предупреждение/);
  assert.match(html(make({counts: {}})), /^(?:(?!Успех)[\s\S])*$/, 'empty counts: no success');
  assert.match(html(make({outcome: 'stopped', stop: 'error', counts: {units: 1}})), /Ошибка[\s\S]*запуск завершился ошибкой/);
  assert.match(html(make({outcome: 'stopped', stop: 'not_active', counts: {}})), /Предупреждение[\s\S]*управление неактивно/);
  assert.match(html(make()), /Обработок фильма в запуске[\s\S]*не обязательно разные фильмы/);
}
{
  const out = html(make({counts: {units: 5}}));
  assert.match(out, /<dt>Ошибки<\/dt><dd>неизвестно<\/dd>/, 'unknown is not zero');
  assert.doesNotMatch(out, /<dt>Ошибки<\/dt><dd>0<\/dd>/);
}
{
  const out = html(make({outcome: 'stopped', stop: 'error_backoff', counts: {units: 2, errors: 3}}));
  assert.match(out, /остановлено из-за ошибок/);
  assert.match(out, /Ошибка/);
  assert.match(html(make({outcome: 'stopped', stop: 'yield'})), /уступило публикации программы/);
  assert.match(html(make({outcome: 'stopped', stop: 'paused'})), /приостановлено/);
}
{
  const out = html(make({counts: null, stop: null}));
  assert.doesNotMatch(out, /Успех/, 'a damaged known type is not a success');
  assert.match(out, /<p>Обогащение метаданных/);
}
assert.equal(run(`eventMatchesType({type:'catalog_enrichment'},'canonical_producer')`), true);
assert.equal(run(`eventMatchesType({type:'canonical_producer'},'canonical_producer')`), true);
assert.equal(run(`eventMatchesType({type:'catalog_posters'},'canonical_producer')`), false);
assert.equal(run(`eventMatchesResult({type:'catalog_enrichment',outcome:'stopped',stop:'yield',counts:{}},'interrupted')`), true);
assert.equal(run(`KNOWN_EVENT_TYPES.has('some_future_type')`), false);

// AIR-736: episode payloads (ADR 0233) render beside legacy run cards. Null is not 0. filmSteps is not distinct films.
// Each id is its own card. Sorting stays by `at` (publication time), so a later-published legacy card can sit above an earlier episode.
const episode = over => ({type: 'catalog_enrichment', at: '2026-11-29T21:35:00.000Z', ...over});
{
  const legacy = html(make({id: 'ce-legacy', at: '2026-11-29T21:46:00.000Z'}));
  const warning = html(episode({id: 'ceep-10-sql_warning-1', report: 'transition', transition: 'sql_warning', counts: {failedStatements: 352, errors: null, units: null, filmSteps: null}}));
  const error = html(episode({id: 'ceep-10-enrichment_error-1', report: 'transition', transition: 'enrichment_error', observation: {errors: 1}, counts: {errors: null, failedStatements: null, units: null, filmSteps: null}}));
  const partial = html(episode({id: 'ceep-11-final', report: 'final', stop: 'quiescence', counts: {units: null, filmSteps: null, errors: null, failedStatements: null}, observation: {failedStatements: 4}}));
  const complete = html(episode({id: 'ceep-12-final', report: 'final', stop: 'quiescence', counts: {units: 104, filmSteps: 30, errors: 0, failedStatements: 352}}));
  const unknown = html(episode({id: 'ceep-13-final', report: 'final', stop: 'quiescence', counts: {units: 10, filmSteps: null, errors: 0, failedStatements: 0}}));
  const stopped = html(episode({id: 'ceep-14-final', report: 'final', stop: 'stopped', counts: {units: 3, filmSteps: 3, errors: 0, failedStatements: 0}}));
  assert.match(legacy, /Обработок фильма в запуске/);
  assert.doesNotMatch(legacy, /Обработок фильма<\/dt><dd>неизвестно/, 'a legacy card keeps counts.films');
  assert.match(warning, /data-event-id="ceep-10-sql_warning-1"/);
  assert.match(warning, /Предупреждение/);
  assert.match(warning, /Неудачных SQL-операций: 352/);
  assert.doesNotMatch(warning, /восстановлен/i);
  assert.match(error, /data-event-id="ceep-10-enrichment_error-1"/);
  assert.match(error, /Ошибка/);
  assert.match(error, /Наблюдались ошибки обогащения: 1/);
  assert.match(partial, /Наблюдались неудачные SQL-операции: 4/);
  assert.match(partial, /<dt>Ошибки<\/dt><dd>неизвестно<\/dd>/);
  assert.doesNotMatch(partial, /<dt>Ошибки<\/dt><dd>0<\/dd>/);
  assert.doesNotMatch(partial, /event-status-/);
  assert.match(partial, /отдельным событием/);
  assert.match(complete, /<dt>Обработок фильма<\/dt><dd>30<\/dd>/);
  assert.match(complete, /не число разных фильмов/);
  assert.match(complete, /Предупреждение/);
  assert.match(complete, /ошибок обогащения нет/);
  assert.doesNotMatch(complete, /Обработок фильма в запуске/);
  assert.match(unknown, /итог не подтверждён/);
  assert.doesNotMatch(unknown, /Успех|Предупреждение/);
  assert.match(stopped, /Обогащение метаданных: остановлено/);
  assert.match(stopped, /<code>stopped<\/code>/);
  assert.match(stopped, /Успех/);
  const ids = [legacy, warning, error, partial, complete, unknown, stopped].map(card => card.match(/data-event-id="([^"]+)"/)[1]);
  assert.equal(new Set(ids).size, ids.length, 'each id is its own card');
  const mixed = [
    {id: 'ceep-10-final', at: '2026-11-29T20:35:00.000Z'},
    {id: 'ce-legacy', at: '2026-11-29T21:46:00.000Z'},
    {id: 'ceep-10-sql_warning-1', at: '2026-11-29T20:36:00.000Z'}
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id)).map(event => event.id);
  assert.deepEqual(mixed, ['ce-legacy', 'ceep-10-sql_warning-1', 'ceep-10-final'], 'delayed publication orders by at, legacy and episode ids together');
}
assert.equal(run(`eventPresentationStatus(${JSON.stringify(episode({report: 'final', counts: {units: 1, filmSteps: 1, errors: 0, failedStatements: 0}}))})`), 'success');
assert.equal(run(`eventPresentationStatus(${JSON.stringify(episode({report: 'final', outcome: 'finished', stop: 'handover', counts: {films: 1, errors: 0, failedStatements: 0}}))})`), null, 'a final does not fall through to the legacy run badge');
assert.equal(run(`eventPresentationStatus(${JSON.stringify(episode({report: 'other', outcome: 'finished', stop: 'handover', counts: {errors: 0, failedStatements: 0}}))})`), null);
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'transition', transition: 'sql_warning', counts: {failedStatements: 352}}))})`), 'неудачные SQL-операции, SQL: 352');
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'final', stop: 'quiescence', counts: {units: null, filmSteps: null, errors: null, failedStatements: null}}))})`), 'итог не подтверждён');
assert.equal(run(`eventToastDetail(${JSON.stringify(episode({report: 'final', stop: 'quiescence', counts: {units: 104, filmSteps: 30, errors: 0, failedStatements: 352}}))})`), 'итог работы, единиц: 104, SQL: 352');
assert.equal(run(`eventToastDetail(${JSON.stringify(make())})`), 'обработан пакет, единиц: 7');
console.log('catalog-enrichment-events-ui: ok');
