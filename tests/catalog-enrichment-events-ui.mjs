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
console.log('catalog-enrichment-events-ui: ok');
