// «Панель управления» (GET /api/admin/dashboard): the BUILT Worker over the real migration chain. It answers on an empty database without calling anything green that was not read,
// judges the stored facts, writes nothing, and no statement of it walks a table of the catalogue (ADR 0273 amendment 10). Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {counting, exec, q} from './support/person-search-fixture.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Store from '../src/event-record-store.js';

const script = fs.readFileSync(workerBundle().index, 'utf8').replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '')
  + '\nglobalThis.__route=adminDashboardRoute;globalThis.__build=dashboardBuild;globalThis.__text=dashboardIssueText;';
const context = vm.createContext({console: {log() {}, info() {}, warn() {}, error() {}}, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone});
vm.runInContext(script, context);

const file = migrated();
const access = counting(file);
const env = {...access.env, MONITOR: 'off', BUCKET: {get: async () => null, head: async () => null, list: async () => ({objects: [], truncated: false})}};
const read = async () => {
  const response = await context.__route(new context.Request('https://admin.test/api/admin/dashboard'), env);
  assert.equal(response.status, 200);
  return response.json();
};
const empty = await read();
assert.equal(empty.contract, 'admin-dashboard/2');
const byId = body => Object.fromEntries(body.processes.map(tile => [tile.id, tile]));
for (const id of ['epg', 'discovery', 'enrichment', 'people', 'producer', 'predictions']) assert.notEqual(byId(empty)[id].state, 'g', id);
assert.equal(byId(empty).monitoring.value, 'выключен');
assert.ok(empty.processes.every(tile => ['g', 'y', 'r', 'n'].includes(tile.state)));
assert.equal((await context.__route(new context.Request('https://admin.test/api/admin/dashboard', {method: 'POST'}), env)).status, 405);

exec(file, "INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run1','published'," + q(new Date().toISOString()) + ",'x','2026-12-25T00:00:00.000Z');"
  + "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=1 WHERE id=1;");
const published = byId(await read()).epg;
assert.equal(published.state, 'g');
assert.ok(published.value.at);
assert.equal(access.seen.written, 0);
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH|PRAGMA)\b/i.test(text)), 'the read writes nothing');

// The cost: no statement of the route touches a table that grows with the catalogue, and its own statements walk no table but the small job list.
const LARGE = /\b(FROM|JOIN)\s+(film|person|credit|film_metadata|film_external_id|catalog_enrichment_state|catalog_enrichment_member|person_enrichment_state|personal_fact|published_epg_show|published_epg_document|availability\w*|discovery_resolution\w*)\b/i;
assert.deepEqual(access.seen.statements.filter(text => LARGE.test(text)), []);
const source = fs.readFileSync('src/admin/dashboard.js', 'utf8');
const statements = [...source.matchAll(/^const (DASHBOARD_\w+_SQL)=(["'])(.*)\2;$/gm)].map(match => [match[1], match[3]]);
assert.equal(statements.length, 6);
// The attention rows of Catalog Enrichment: the dashboard route never reads them; the page asks only for the bounded `view=attention` (AIR-1185), never the whole settings state.
assert.doesNotMatch(source, /catalog_enrichment_state|\/api\/admin\/settings/);
assert.doesNotMatch(fs.readFileSync('public/admin-overview.js', 'utf8'), /catalog_enrichment_state|loadCatalogSettings\(|\/api\/admin\/settings(?!\?view=attention)/);
for (const [name, text] of statements) {
  const run = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + text.replace(/\?/g, "''") + ';', encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  if (name !== 'DASHBOARD_IMPORT_SQL') assert.doesNotMatch(run.stdout, /SCAN (?!CONSTANT)/, name + ': ' + run.stdout);
}

// Judgement, over supplied facts.
const now = Date.parse('2026-12-25T12:00:00.000Z'), ok = value => ({ok: true, value}), no = {ok: false, value: null};
const names = ['monitor', 'clocks', 'epg', 'sync', 'discovery', 'control', 'filmTick', 'personTick', 'channels', 'notifications', 'archive', 'predictionRuns', 'predictionSource'];
const facts = extra => ({...Object.fromEntries(names.map(name => [name, no])), ...extra});
const monitor = extra => ok({mode: 'on', stored: true, heartbeatAgeMs: 1000, alerting: true, transport: 'telegram', openIssues: [], streams: [], ...extra});
const stalled = context.__build(facts({
  monitor: monitor({streams: [{stream: 'predictions', state: 'degraded', issues: [{key: 'predictions_no_progress'}]}, {stream: 'epg', state: 'healthy', issues: []}], openIssues: [{key: 'predictions_no_progress', critical: true, firstSeenAt: '2026-12-05T00:00:00.000Z'}]}),
  predictionSource: ok({state: 'stale', lastSuccessAt: '2026-12-02T12:00:00.000Z'}),
  channels: ok({total: 10, unclassified: 3}),
  control: ok({state: 'paused', revision: 4, updatedAt: '2026-12-20T00:00:00.000Z'}),
  predictionRuns: ok([{stage: 'started', at: '2026-12-04T10:00:00.000Z'}, {presentation: 'batch_v2_skipped'}, {stage: 'partial', stopReason: 'api_error', at: '2026-12-03T10:00:00.000Z'}]),
}), {MONITOR: 'on'}, now);
const item = (body, kind) => body.todo.find(entry => entry.kind === kind);
assert.equal(byId(stalled).predictions.state, 'r');
assert.equal(byId(stalled).predictions.value.days, 23);
assert.equal(byId(stalled).enrichment.value, 'на паузе');
assert.equal(stalled.todo[0].kind, 'predictions');
assert.deepEqual([item(stalled, 'predictions').days, item(stalled, 'predictions').runEnd, item(stalled, 'predictions').reason], [23, 'оборвался', 'ошибка API на стороне ChatGPT']);
assert.equal(stalled.todo.filter(entry => entry.kind === 'predictions' || entry.kind === 'issue').length, 1, 'one row for one problem');
assert.deepEqual([item(stalled, 'channels').count, item(stalled, 'channels').total], [3, 10]);
assert.equal(item(stalled, 'paused').key, 'enrichment');
assert.deepEqual(JSON.parse(JSON.stringify(stalled.control)), {state: 'paused', revision: 4, updatedAt: '2026-12-20T00:00:00.000Z'});
assert.doesNotMatch(JSON.stringify(stalled.todo), /predictions_no_progress|Скопировать/, 'plain words only');
// Every key the Monitor policy can open is said in plain words.
const policy = fs.readFileSync('src/domain/monitor-policy.js', 'utf8');
const keys = new Set([...policy.matchAll(/(?:issue|critical)\('([a-z_]+)'/g), ...policy.matchAll(/(?:stall = \{|^  \{)key: '([a-z_]+)'/gm)].map(match => match[1]));
for (const match of policy.matchAll(/unreadable\('([a-z_]+)'/g)) keys.add(match[1] + '_unreadable');
for (const source of ['ratings', 'watchlist']) for (const end of ['failed', 'rate_limited']) keys.add('letterboxd_' + source + '_' + end);
assert.ok(keys.size > 30, String(keys.size));
for (const key of keys) assert.doesNotMatch(context.__text(key), /пока нет описания/, key);
assert.doesNotMatch(context.__text('brand_new_key'), /brand|_/);
// A stored hourly issue that this request's own read disproves is not shown: the panel says what the footer says.
const found=(stream,key)=>monitor({streams:[{stream,state:'degraded',issues:[{key}]}],openIssues:[{key,critical:false,firstSeenAt:'2026-12-25T09:00:00.000Z'}]});
const panel=(watch,extra)=>context.__build(facts({monitor:watch,pause:ok({rows:{}}),...extra}),{MONITOR:'on'},now);
for (const queue of [{state:'empty'},{state:'running',owed:null,recordsProof:'drained'}]) {
  const body=panel(found('discovery','discovery_stalled'),{discovery:ok(queue)});
  assert.equal(byId(body).discovery.state,'g');assert.equal(body.todo.length,0,JSON.stringify(body.todo));
}
for (const extra of [{discovery:ok({state:'backlog',owed:true})},{discovery:ok({state:'unknown'})},{}]) {
  const body=panel(found('discovery','discovery_stalled'),extra);
  assert.equal(byId(body).discovery.state,'r');assert.equal(body.todo.length,1);
}
assert.equal(panel(found('epg','epg_stale'),{epg:ok({at:'2026-12-24T16:30:00.000Z'})}).todo.length,0);
assert.equal(panel(found('epg','epg_stale'),{epg:ok({at:'2026-12-23T16:30:00.000Z'})}).todo.length,1);

// A silent Monitor voids its own verdicts.
const silent = context.__build(facts({monitor: monitor({heartbeatAgeMs: 24 * 3600000, streams: [{stream: 'predictions', state: 'healthy', issues: []}]})}), {MONITOR: 'on'}, now);
assert.equal(byId(silent).predictions.state, 'n');
assert.equal(byId(silent).monitoring.state, 'r');

// An open predictions incident stays red over a healthy footer row when the Monitor has gone silent.
const silentAlarm = context.__build(facts({monitor: monitor({heartbeatAgeMs: 24 * 3600000, openIssues: [{key: 'predictions_no_progress', critical: true, firstSeenAt: '2026-12-24T00:00:00.000Z'}]}), predictionSource: ok({state: 'healthy', lastSuccessAt: '2026-12-25T09:00:00.000Z'})}), {MONITOR: 'on'}, now);
assert.equal(byId(silentAlarm).predictions.state, 'r');

// What this request could not read, or what failed, is never green under a healthy verdict; a worse verdict still shows.
const healthy = monitor({streams: ['epg', 'discovery', 'letterboxd', 'ratings', 'catalog_enrichment', 'predictions'].map(stream => ({stream, state: 'healthy', issues: []}))});
const recent = '2026-12-25T11:00:00.000Z';
const sources = extra => ({mode: 'cloudflare', health: 'healthy', recent: [{key: 'slot'}], sources: {ratings: {lastSuccessAt: recent, lastOutcome: 'finished'}, watchlist: {lastSuccessAt: recent, lastOutcome: 'committed'}}, ...extra});
const judged = extra => byId(context.__build(facts({monitor: healthy, epg: ok({at: recent}), sync: ok(sources()), discovery: ok({state: 'empty'}), control: ok({state: 'active'}), clocks: ok({}), predictionSource: ok({state: 'healthy', lastSuccessAt: recent}), ...extra}), {MONITOR: 'on'}, now));
const green = judged({});
for (const id of ['epg', 'discovery', 'ratings', 'watchlist', 'enrichment', 'predictions', 'monitoring']) assert.equal(green[id].state, 'g', id);
for (const [name, id] of [['epg', 'epg'], ['discovery', 'discovery'], ['control', 'enrichment'], ['predictionSource', 'predictions'], ['sync', 'ratings'], ['sync', 'watchlist']]) assert.equal(judged({[name]: no})[id].state, 'n', name + ' unread: ' + id);
// Readers that answer a failed read instead of throwing: the Discovery queue, and the sync read model with its slot history lost.
for (const reason of ['authority_unavailable', 'records_unreadable', 'admission_unreadable']) assert.equal(judged({discovery: ok({state: 'unknown', reason})}).discovery.state, 'n', reason);
for (const id of ['ratings', 'watchlist']) assert.equal(judged({sync: ok(sources({recent: []}))})[id].state, 'n', 'no slot history: ' + id);
for (const health of ['unreadable', 'quarantined']) {
  const tiles = judged({sync: ok({mode: null, health})});
  for (const id of ['ratings', 'watchlist']) assert.equal(tiles[id].state, 'n', health + ': ' + id);
}
assert.equal(judged({sync: ok(sources({health: 'quarantined'}))}).watchlist.state, 'n');
const broken = judged({sync: ok(sources({sources: {ratings: {lastSuccessAt: recent, lastOutcome: 'error'}, watchlist: {lastSuccessAt: null, lastOutcome: null, evidence: 'unreadable'}}}))});
assert.equal(broken.ratings.state, 'y');
assert.equal(broken.watchlist.state, 'n');
assert.equal(judged({epg: no, monitor: monitor({streams: [{stream: 'epg', state: 'degraded', issues: []}]})}).epg.state, 'r');
// Alerts that fail to deliver are not a working Monitor.
const undelivered = context.__build(facts({monitor: monitor({lastDeliveryFailure: {at: recent, reason: 'http_403'}})}), {MONITOR: 'on'}, now);
assert.equal(byId(undelivered).monitoring.state, 'r');
assert.deepEqual([item(undelivered, 'monitoring').title, item(undelivered, 'monitoring').reason], ['Сообщения о сбоях не доставляются', 'доступ запрещён: проверь, не заблокирован ли бот (код 403)']);

// AIR-1157: the owner's pauses. A paused process is never green, stop-all is loud and is one action, an unread pause takes green away.
const pauseRows = (...list) => ok({available: true, rows: Object.fromEntries(list.map(name => [name, {paused: true}]))});
const onePaused = judged({pause: pauseRows('epg', 'letterboxd')});
for (const id of ['epg', 'ratings', 'watchlist']) assert.deepEqual([onePaused[id].state, onePaused[id].value], ['y', 'на паузе'], id);
assert.equal(onePaused.discovery.state, 'g');
assert.equal(context.__build(facts({monitor: healthy, pause: pauseRows('epg', 'letterboxd')}), {MONITOR: 'on'}, now).todo.filter(row => row.kind === 'paused').map(row => row.key).sort().join(), 'epg,letterboxd', 'one row per switch');
const stoppedTiles = judged({pause: pauseRows('all')});
for (const id of ['epg', 'discovery', 'ratings', 'watchlist', 'enrichment', 'people', 'predictions']) assert.notEqual(stoppedTiles[id].state, 'g', id);
assert.equal(stoppedTiles.monitoring.state, 'g');
const unread = judged({pause: no});
for (const id of ['epg', 'discovery']) assert.equal(unread[id].state, 'n', id);
assert.ok(context.__build(facts({monitor: healthy, pause: no}), {MONITOR: 'on'}, now).unread.includes('паузы'));
const stoppedBody = context.__build(facts({monitor: healthy, pause: pauseRows('all')}), {MONITOR: 'on'}, now);
assert.equal(stoppedBody.todo.filter(row => row.kind === 'stopped' || row.kind === 'paused').map(row => row.kind).join(), 'stopped');

assert.equal(context.__build(facts({monitor: healthy, pause: pauseRows('notifications')}), {MONITOR: 'on'}, now).todo.filter(row => row.key === 'notifications').length, 1);
const pausedWithIssue = context.__build(facts({monitor: monitor({streams: [{stream: 'predictions', state: 'degraded', issues: [{key: 'predictions_no_progress'}]}], openIssues: [{key: 'predictions_no_progress', critical: true, firstSeenAt: recent}]}), clocks: ok({}), pause: pauseRows('predictions')}), {MONITOR: 'on'}, now);
assert.ok(pausedWithIssue.todo.some(row => row.kind === 'issue' && row.state === 'r'), 'a critical issue of a paused process stays listed');

// The page, built as served: the three tabs, escaped text, the switches of «Настройки», and the verdicts and lines of «События».
const WB = workerBundle();
const served = vm.createContext({module: {}});
vm.runInContext(fs.readFileSync(WB.index, 'utf8').replace(/^export default /m, 'module.exports=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__assets=ASSETS;', Object.assign(served, {console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone}));
const bundle = served.__assets['/admin-overview.js'].body;
const page = vm.createContext({Intl, Date, URL, URLSearchParams, crypto: webcrypto, TextEncoder});
vm.runInContext(bundle, page);
const run = code => vm.runInContext(code, page);
const off = {paused: false, changedAt: null};
page.input = {
  data: JSON.parse(JSON.stringify(stalled)),
  background: {available: true, stopAll: off, processes: Object.fromEntries(['epg', 'discovery', 'letterboxd', 'people', 'producer', 'predictions', 'notifications'].map(name => [name, name === 'discovery' ? {paused: true, changedAt: recent} : off]))},
  channels: {revision: 7, categories: [{key: 'movies', name: 'Фильмы'}], channels: [{channelId: 'a', name: '<b>ES: AMC</b>'}]},
  events: [{id: '1', type: 'catalog_enrichment', outcome: 'stopped', stop: 'error', counts: {}, at: recent}, {id: '2', type: 'watchlist', outcome: 'committed', status: 'success', added: [{title: 'Flow'}], removed: [], at: recent}],
  runNow: {...Object.fromEntries(['epg', 'discovery', 'letterboxd', 'enrichment', 'people', 'producer', 'notifications'].map(name => [name, {available: true}])), predictions: {available: false, reason: 'external_runner'}},
};
run('input.background.runNow=input.runNow;Object.assign(overviewState,input,{fresh:{events:input.events,more:true,at:input.data.checkedAt}})');
const todo = run('overviewTodoHtml(overviewState)');
assert.match(todo, /Прогнозы не считаются 23 дня/);
// The predictions card is true in every state: a success minutes old is never «stopped for 0 days», a stall of hours counts hours, and a passed run is not the cause.
const predictionsCard = minutes => {
  const at = new Date(now - minutes * 60000).toISOString();
  const body = context.__build(facts({monitor: monitor({streams: [{stream: 'predictions', state: 'degraded', issues: [{key: 'predictions_no_progress'}]}], openIssues: [{key: 'predictions_no_progress', critical: true, firstSeenAt: at}]}), predictionSource: ok({state: 'healthy', lastSuccessAt: at}),
    predictionRuns: ok([{stage: 'complete', at}])}), {MONITOR: 'on'}, now);
  page.one = JSON.parse(JSON.stringify(body));
  return {state: byId(body).predictions.state, html: run('overviewTodoHtml({...overviewState,attention:null,data:{...one,todo:one.todo.filter(row=>row.kind==="predictions")}})')};
};
// A delayed stream with no open issue is not an «alert not yet cleared».
{
  const at = new Date(now - 20 * 60000).toISOString();
  const quiet = context.__build(facts({monitor: monitor({streams: [{stream: 'predictions', state: 'delayed', issues: []}]}), predictionSource: ok({state: 'degraded', lastSuccessAt: at})}), {MONITOR: 'on'}, now);
  assert.equal(quiet.todo.find(row => row.kind === 'predictions')?.recovered, false);
}
const fresh = predictionsCard(20);
assert.equal(fresh.state, 'y');
assert.match(fresh.html, /Прогнозы: тревога ещё не снята[\s\S]*Расчёт снова прошёл в \d\d:\d\d/);
assert.doesNotMatch(fresh.html, /не считаются|проверь задачи/);
const hourly = predictionsCard(150);
assert.equal(hourly.state, 'r');
assert.match(hourly.html, /Прогнозы не считаются 2 часа/);
assert.match(hourly.html, /<small>Новых прогнозов нет с [^<]*\d\d:\d\d<\/small>/);
// A later run explains itself by name: it passed with nothing new, or it broke off with the stored reason.
const stall = one => run('overviewTodoHtml({...overviewState,attention:null,data:{...overviewState.data,todo:[one]}})'.replace('one', JSON.stringify(one)));
const later = {kind: 'predictions', state: 'r', title: 'Прогнозы не считаются', days: 1, lastSuccessAt: '2026-11-26T08:00:00Z', runAt: '2026-11-26T09:00:00Z', problems: []};
assert.match(stall({...later, runEnd: 'прошёл'}), /<small>Запуск [^<]*10:00 прошёл, новых прогнозов нет<\/small>[\s\S]*Последний расчёт:<\/em> /);
assert.match(stall({...later, runEnd: 'оборвался', reason: 'кончилась квота ChatGPT'}), /<small>Запуск [^<]*10:00 оборвался: кончилась квота ChatGPT<\/small>/);
assert.doesNotMatch(hourly.html, /0 дней/);
assert.match(todo, /ошибка API на стороне ChatGPT/);
assert.match(todo, /data-switch="predictions"/);
assert.match(todo, /data-switch="enrichment" aria-label="Возобновить: Обогащение фильмов"/);
assert.match(todo, /data-channel-save="0"/);
assert.match(todo, /&lt;b&gt;ES: AMC/);
assert.match(todo, /href="\/admin\/channels\?queue=unclassified"/);
assert.match(todo, /href="\/events\?type=catalog_enrichment"[^>]*>.*?Обновление метаданных:<\/b> 1\+ ошибка/);
assert.doesNotMatch(todo, /data-run="predictions"|data-run="enrichment"|Скопировать|Проверить и вернуть|predictions_no_progress/);
// A run that broke off within minutes of the last success keeps its reason; an older one moves into the opened row.
{
  const stall = one => run('overviewTodoHtml({...overviewState,attention:null,data:{...overviewState.data,todo:['+JSON.stringify(one)+']}})');
  const base = {kind: 'predictions', state: 'r', title: 'Прогнозы не считаются', days: 1, lastSuccessAt: '2026-11-26T08:00:00Z', runEnd: 'оборвался', reason: 'кончилась квота ChatGPT', problems: []};
  assert.match(stall({...base, runAt: '2026-11-26T08:02:00Z'}), /<small>Запуск [^<]*оборвался: кончилась квота ChatGPT<\/small>/);
  assert.match(stall({...base, runAt: '2026-11-26T07:00:00Z'}), /<small>Новых прогнозов нет с [^<]*<\/small>[\s\S]*оборвался: кончилась квота ChatGPT, успешный расчёт был позже/);
}
// «Повторить» per Film (AIR-1185). Unread is said and is never «nothing to sort».
assert.match(todo, /Не прочитано: [^.]*фильмы, которые перестали обновляться/);
assert.doesNotMatch(run('overviewTodoHtml({...overviewState,data:{...overviewState.data,todo:[],unread:[],processes:[]},fresh:null})'), /Разбирать нечего/);
const T1 = '2026-11-26T10:00:00.000Z', T2 = '2026-11-26T11:00:00.000Z';
page.films = {available: true, truncated: false, films: [
  {filmId: 'film:a', title: '<i>The Trip</i>', rows: [{part: 'ratings', source: 'tmdb', slot: 0, status: 'deferred_repair', reason: 'http_404', failures: 3, updatedAt: T1}]},
  {filmId: 'film:b', title: null, rows: [{part: 'film', source: '*', slot: 0, status: 'identity_disagreement', reason: 'x_code', failures: 0, updatedAt: T2}]},
]};
run('overviewState.attention=films');
const listed = run('overviewTodoHtml(overviewState)');
for (const expected of [/2 фильма не обновляются/, /Повторить оба/, /<b>&lt;i&gt;The Trip&lt;\/i&gt;<\/b>/, /href="\/admin\/films\?id=film%3Aa"/, /Оценки · TMDB: не удалось обновить · 3 неудачи/, /Последняя отметка:/, /Какой это фильм: источники расходятся/, /Название не прочитано/, /data-retry-film="1"/, /Открыть фильм/]) assert.match(listed, expected);
assert.doesNotMatch(listed, /http_404|x_code|deferred_repair|identity_disagreement|не прочитаны/);
assert.ok(listed.indexOf('перестали обновляться') < listed.indexOf('без категории') || !listed.includes('без категории'));
// The time of a row survives its pause, a failure says since when and what to do, and nothing claims «Всё работает» over it.
const paused = context.__build(facts({monitor: healthy, epg: ok({at: recent}), pause: pauseRows('epg')}), {MONITOR: 'on'}, now).processes.find(tile => tile.id === 'epg');
assert.ok(paused.lastAt, 'the last time is kept under a pause');
const failing = run(`overviewProcessesHtml({...overviewState,background:{available:true,stopAll:{paused:false},processes:{},runNow:{epg:{available:true}}},data:{checkedAt:'2026-11-27T12:00:00Z',processes:[{id:'epg',state:'r',value:{at:'2026-11-27T08:00:00Z'},lastAt:'2026-11-27T08:00:00Z'}]}})`);
assert.match(failing, /Не работает: Программа передач/);
assert.match(failing, /<b>Не обновляется с 09:00\.<\/b> Нажми «Запустить сейчас»/);
assert.doesNotMatch(failing, /Всё работает/);
assert.match(run('overviewTabsHtml(overviewState)'), new RegExp('Разобрать · ' + (page.input.data.todo.length + 1)));
assert.match(run('overviewTodoHtml({...overviewState,attention:{...films,truncated:true}})'), /Не меньше 2 фильма не обновляются[\s\S]*Повторить показанные/);
assert.doesNotMatch(run('overviewTodoHtml({...overviewState,attention:{...films,films:[films.films[0]]}})'), /data-retry-all/);
assert.match(run('overviewTodoHtml({...overviewState,data:{...overviewState.data,todo:[],unread:[],processes:[]},attention:{available:true,films:[]}})'), /Разбирать нечего/);
assert.equal(run('JSON.stringify(overviewRetryBody(films.films[0],"req-00000001"))'), JSON.stringify({action: 'retry', filmId: 'film:a', expectedRows: [{part: 'ratings', source: 'tmdb', slot: 0, status: 'deferred_repair', updatedAt: T1}], requestId: 'req-00000001'}));
// One request per Film, none resent: a refusal is counted, an unknown answer stops the run.
for (const [answers, sent, text] of [
  [['applied', 'applied'], 2, /^Повторено: 2 из 2\.$/],
  [['rejected', 'applied'], 2, /Повторено: 1 из 2\. Не записано: 1/],
  [['unknown', 'applied'], 1, /ответ не получен.*Остальные \(1\) не отправлены/],
]) {
  const calls = [];
  page.send = async body => { calls.push(body.filmId); return {evidence: answers[calls.length - 1]}; };
  assert.match(await run('overviewRetry(films.films,send)'), text);
  assert.equal(calls.length, sent);
}
// The confirmation does not promise a start that a pause, a stop-all or an unread state holds back.
const note = (control, stopped) => run(`overviewRetryNote({data:{control:${JSON.stringify(control)}},background:${stopped === null ? 'null' : `{stopAll:{paused:${stopped}}}`}})`);
assert.match(note({state: 'active'}, false), /начнётся заново/);
assert.match(note({state: 'paused'}, false), /записан, но обновление не начнётся, пока обогащение на паузе/);
assert.match(note({state: 'active'}, true), /пока всё фоновое остановлено/);
assert.match(note({state: 'inactive'}, false), /не активировано/);
for (const [control, stopped] of [[null, false], [{state: 'active'}, null]]) assert.match(note(control, stopped), /неизвестно/);
// Re-reads on the running page: while a newer list is still being read, a click resolves against the list on screen; an overtaken read is dropped.
{
  const listeners = {}, nodes = {};
  const node = selector => nodes[selector] ||= {innerHTML: '', textContent: '', hidden: false, setAttribute() {}, showModal() {}, close() {}, addEventListener(type, handler) { listeners[selector + ' ' + type] = handler; }};
  const list = (...names) => ({available: true, truncated: false, films: names.map(name => ({filmId: 'film:' + name, title: 'Film ' + name, rows: [{part: 'core', source: 'tmdb', slot: 0, status: 'needs_attention', failures: 1, updatedAt: T1}]}))});
  let films = list('A', 'B'), gate = null;
  const answer = body => ({ok: true, status: 200, json: async () => body});
  const live = vm.createContext({Intl, Date, URL, URLSearchParams, crypto: webcrypto, TextEncoder,
    document: {querySelector: node}, window: {location: {search: '', href: 'https://admin.test/admin'}}, localStorage: {getItem: () => null, setItem() {}},
    fetch: async path => {
      if (path.startsWith('/api/admin/dashboard')) return answer({contract: 'admin-dashboard/2', checkedAt: T2, unread: [], processes: [], control: {state: 'active', revision: 1}, todo: [{kind: 'channels', state: 'y', total: 2, count: 1}]});
      if (path.startsWith('/api/admin/settings')) return answer(films);
      if (path.startsWith('/api/admin/channels')) { const held = gate; gate = null; await held; return answer({available: true, revision: 1, categories: [], channels: []}); }
      return answer({head: {seq: 1}, events: []});
    }});
  vm.runInContext(bundle, live);
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const click = (name, value) => listeners['#overview click']({preventDefault() {}, target: {closest: selector => selector === `[${name}]` ? {getAttribute: () => value} : null}});
  const hold = () => { let release; gate = new Promise(resolve => { release = resolve; }); return release; };
  const asked = () => node('#background-confirm-title').textContent;
  await settle();
  assert.match(node('#overview').innerHTML, /Film A[\s\S]*Film B/);
  let release = hold();
  films = list('NEW', 'A', 'B');
  click('data-reread'); await settle();
  assert.doesNotMatch(node('#overview').innerHTML, /Film NEW/);
  click('data-retry-film', '0');
  assert.match(asked(), /«Film A»/);
  click('data-retry-all');
  assert.match(asked(), /Повторить 2 фильма/);
  release(); await settle();
  assert.match(node('#overview').innerHTML, /Film NEW/);
  release = hold();
  films = list('OLD');
  click('data-reread'); await settle();
  films = list('LAST');
  click('data-reread'); await settle();
  release(); await settle();
  assert.match(node('#overview').innerHTML, /Film LAST/);
  assert.doesNotMatch(node('#overview').innerHTML, /Film OLD/);
}
// «Разобрать»: one row per thing, each action in its column; the opened row repeats what a phone's row does not show.
const compact = run('overviewTodoHtml({...overviewState,attention:{...films,films:[{...films.films[0],missingTmdbId:5,rows:[{part:"core",source:"tmdb",slot:0,status:"needs_attention",reason:"not_found_stopped",failures:5,updatedAt:films.films[0].rows[0].updatedAt}]}]}})');
for (const expected of [/TMDB не находит запись 5 · 5 неудач<\/small>/, /class="pr-b hist c1" href="\/admin\/films\?id=film%3Aa"/, /class="pr-b c2" href="[^"]*#remove"/, /class="pr-b next c3" href="[^"]*#tmdb"/, /class="pr-b c4" data-retry-film="0"/, /<a class="narrow" href="[^"]*#remove"[^>]*>Убрать из каталога/, /data-more="channels" aria-expanded="false"/, /1 фильм не обновляется/]) assert.match(compact, expected);
assert.match(run('overviewState.open.add("channels");overviewTodoHtml(overviewState)'), /data-more="channels" aria-expanded="true"/);
run('overviewState.open.clear()');
assert.match(compact, /pr-row is-warn td-id">[\s\S]*<button type="button" class="narrow" data-retry-film="0"[^>]*>Повторить/);
assert.doesNotMatch(compact, /class="narrow" href="[^"]*#tmdb"/);
// The notification centre is judged by its last completed pass: fresh, late (never red), and unknown when never run or unread.
{
  const centre = extra => byId(context.__build(facts({monitor: healthy, ...extra}), {MONITOR: 'on'}, now)).notifications;
  const at = hours => new Date(now - hours * 3600000).toISOString();
  assert.deepEqual([centre({notifications: ok({at: at(1)})}).state, centre({notifications: ok({at: at(1)})}).lastAt], ['g', at(1)]);
  assert.deepEqual([4, 100].map(hours => centre({notifications: ok({at: at(hours)})}).state), ['y', 'y']);
  assert.deepEqual([centre({notifications: ok(null)}).state, centre({}).state, centre({}).lastAt], ['n', 'n', null]);
  // Just resumed: the hours under the pause are not lateness. Hours after the resume with no pass they are.
  const resumed = (key, hours) => centre({notifications: ok({at: at(30)}), pause: ok({available: true, rows: {[key]: {paused: false, changedAt: at(hours)}}})}).state;
  assert.deepEqual([resumed('notifications', 1), resumed('all', 1), resumed('notifications', 5)], ['g', 'g', 'y']);
  assert.equal(centre({notifications: ok(null), pause: ok({available: true, rows: {all: {paused: false, changedAt: at(1)}}})}).state, 'n');
  assert.equal(centre({notifications: ok({at: at(9)}), pause: pauseRows('notifications')}).value, 'на паузе');
  const rows = context.__build(facts({monitor: healthy, notifications: ok({at: at(9)})}), {MONITOR: 'on'}, now).todo.filter(row => row.id === 'notifications');
  assert.deepEqual([rows.length, rows[0].state, rows[0].title], [1, 'y', 'Центр уведомлений: нужно внимание']);
}
const processes = run('overviewProcessesHtml(overviewState)');
assert.equal(processes.match(/<li class="pr-row/g).length, 9);
// «Запустить сейчас»: every startable process, a paused one included; never predictions or the Monitor, nor enrichment and people under enrichment's own pause.
const runnable = () => [...run('overviewProcessesHtml(overviewState)').matchAll(/data-run="(\w+)"/g)].map(match => match[1]).sort();
const before = runnable();
assert.ok(before.includes('discovery'), 'a paused row keeps the button');
assert.ok(!before.includes('predictions') && !before.includes('monitor'));
assert.equal(run('overviewRunText(null,input.data.checkedAt)'), 'Ответ не получен. Проверь статус перед повтором.');
assert.equal(run('overviewRunText({ok:true,outcome:"paused",text:"Процесс на паузе."},input.data.checkedAt)'), 'Процесс на паузе.');
run('overviewState.background.stopAll={paused:true}');
assert.deepEqual(runnable(), before, '«Остановить всё» keeps the buttons');
run('overviewState.background.stopAll={paused:false};input.was=overviewState.data.control.state;overviewState.data.control.state="paused"');
assert.ok(!runnable().includes('enrichment') && !runnable().includes('people'));
run('overviewState.data.control.state=input.was');
assert.match(processes, /pr-row is-hold" data-process="discovery"><span class="pr-dot hold"/);
assert.match(processes, /data-monitor-test/);
assert.match(processes, /<span>Последнее<\/span>/);
assert.doesNotMatch(processes, /[Бб]ыл[ <]/, 'the column is named as in the footer');
// Every row keeps its five cells, so a button never changes column.
for (const cell of ['pr-when', 'pr-plan', 'pr-run', 'pr-sw']) assert.equal(processes.match(new RegExp(`<span class="${cell}">`, 'g')).length, 9, cell);
assert.match(processes, /data-process="notifications">[\s\S]*?<span class="pr-when">—<\/span>/, 'the notification centre has no last run');
assert.match(processes, /Логи в Cloudflare/);
assert.match(processes, /data-process="notifications"><span class="pr-dot none"/, 'no verdict is never green');
run('overviewState.background=null;overviewState.data.control=null');
assert.doesNotMatch(run('overviewProcessesHtml(overviewState)').split('<li ').filter(row => !row.includes('data-process="monitor"')).join(), /class="pr-dot "/, 'unread switches are never green');
// The Monitor's failed delivery keeps its own time beside the last heartbeat.
assert.match(run(`overviewProcessesHtml({...overviewState,data:{checkedAt:'2026-11-27T12:00:00Z',processes:[{id:'monitoring',state:'r',value:'не доставляет',sub:{prefix:'сбой ',at:'2026-11-27T07:00:00Z'},lastAt:'2026-11-27T11:00:00Z'}]}})`), /<b>Не доставляет\.<\/b>[\s\S]*?Сбой 08:00\./);
assert.match(run('overviewTabsHtml(overviewState)'), /Разобрать · \d+[\s\S]*Журнал[\s\S]*Процессы/);
// «Журнал»: the stored run record in technical words, escaped, with what is not stored said.
page.record = {id: 'r1', type: 'enrichment', stage: 'partial', stopReason: 'api_error', runId: 'run-<7>', trigger: 'scheduled', startedAt: '2026-12-25T10:00:00.000Z', at: '2026-12-25T10:02:05.000Z', added: 3, failed: 1, error: '<script>'};
const journal = run('overviewState.journal={type:"all",failed:false,events:[record,{id:"w",type:"watchlist",outcome:"committed",status:"success",added:[],removed:[],at:record.at}],cursor:"c",error:false,loading:false};overviewJournalHtml(overviewState)');
for (const expected of [/2 мин 5 с/, /api_error: ошибка API на стороне ChatGPT/, /run-&lt;7&gt;/, /added=3 · failed=1/, /&lt;script&gt;/, /не записано/, /data-journal-more/]) assert.match(journal, expected);
assert.doesNotMatch(journal, /<script>/);
assert.equal(run('overviewState.journal.failed=true;overviewJournalHtml(overviewState)').match(/class="ov-rec"/g).length, 1);
// The route: a bounded page by the type index; anything else is refused.
const journalRead = query => context.__route(new context.Request('https://admin.test/api/admin/dashboard?' + query), env);
assert.equal((await journalRead('journal=started')).status, 400);
// Against an active Event authority: 200 with records, a second page by cursor, owner actions left out of «all».
const feed = migratedD1(), feedEnv = {...env, DB: d1Standin(feed)};
const publish = (id, type, minute) => Store.publishEvent(feedEnv, {id, type, occurredAt: `2026-12-05T10:${minute}:00.000Z`, details: {runId: id}, refs: []});
for (let i = 10; i < 35; i++) await publish('run-' + i, 'epg', String(i));
await publish('mark-1', 'started', '40');
const journalPage = async query => {
  const response = await context.__route(new context.Request('https://admin.test/api/admin/dashboard?' + query), feedEnv);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.contract, 'admin-journal/1');
  return body;
};
const first = await journalPage('journal=epg');
assert.equal(first.events.length, 20);
assert.equal((await journalPage('journal=epg&cursor=' + encodeURIComponent(first.cursor))).events.length, 5);
const all = await journalPage('journal=all');
assert.ok(all.events.length > 0 && all.events.every(event => event.type === 'epg'));
assert.deepEqual([(await journalPage('journal=discovery')).events.length, (await journalRead('journal=epg&cursor=%21')).status].join(), '0,400');
// Processes with no verdict are named, and «nothing to sort» is said only when there is none.
const quiet = extra => JSON.parse(JSON.stringify(context.__build(facts({channels: ok({total: 3, unclassified: 0}), archive: ok({job: null}), ...extra}), {MONITOR: 'on'}, now)));
for (const [name, extra] of [['process reads failed', {monitor: healthy}], ['monitor never stored', {monitor: monitor({stored: false})}]]) {
  page.body = quiet(extra);
  const html = run('overviewState.data=body;overviewState.background=null;overviewState.fresh=null;overviewTodoHtml(overviewState)');
  assert.deepEqual([page.body.todo.length, page.body.unread.length], [0, 0], name);
  assert.match(html, /Нет данных: [^.]*Программа передач[^.]*Прогнозы/, name);
  assert.doesNotMatch(html, /Разбирать нечего/, name);
}
page.body.processes.forEach(tile => { tile.state = 'g'; });
assert.match(run('overviewState.data=body;overviewState.attention={available:true,films:[]};overviewTodoHtml(overviewState)'), /Разбирать нечего/);
// «Пока тебя не было»: one line per kind of process, worst first, linking to that filter of «События»; one button marks all read.
page.many = [...Array.from({length: 15}, () => ({type: 'catalog_enrichment', report: 'transition', transition: 'sql_warning', counts: {}})), {type: 'catalog_enrichment', report: 'transition', transition: 'enrichment_error', counts: {}},
  {type: 'started'}, {type: 'unstarted'}, {type: 'taste_profile'}];
const since = run('overviewState.fresh={events:many,more:false,at:null};overviewSinceHtml(overviewState)');
assert.match(since, /type=catalog_enrichment"[\s\S]*Обновление метаданных:<\/b> 1 ошибка, 15 предупреждений[\s\S]*type=started"[\s\S]*Просмотр:<\/b> 2 изменения[\s\S]*type=taste_profile"/);
assert.equal(since.match(/class="td-ev"/g).length, 3);
assert.equal(since.match(/<button/g).length, 1);
assert.match(since, /data-mark-read>Отметить прочитанным<\/button>/);
// An unread Events page says so and counts nothing.
const lost = run('overviewState.fresh={failed:true};overviewSinceHtml(overviewState)');
assert.match(lost, /События не прочитаны/);
assert.doesNotMatch(lost, /0\+/);
assert.doesNotMatch(run('overviewState.fresh={events:[],more:true,at:null};overviewSinceHtml(overviewState)'), /0\+/);
assert.match(fs.readFileSync('public/admin-overview.html', 'utf8'), /<a href="\/admin" aria-current="page"[^>]*>Панель управления<\/a>/);
console.log('admin-dashboard: ok');
