// «Обзор» (GET /api/admin/dashboard): the BUILT Worker over the real migration chain. It answers on an empty database without calling anything green that was not read,
// judges the stored facts, writes nothing, and no statement of it walks a table of the catalogue (ADR 0273 amendment 10). Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {counting, exec, q} from './support/person-search-fixture.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const script = fs.readFileSync(workerBundle().index, 'utf8').replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '')
  + '\nglobalThis.__route=adminDashboardRoute;globalThis.__build=dashboardBuild;';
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
assert.equal(empty.contract, 'admin-dashboard/1');
const all = [...empty.sections, ...empty.processes], byId = body => Object.fromEntries([...body.sections, ...body.processes].map(tile => [tile.id, tile]));
for (const id of ['films', 'persons', 'limb']) assert.equal(byId(empty)[id].state, 'n', id + ' has no cheap number, so it is grey');
for (const id of ['epg', 'discovery', 'enrichment', 'people', 'producer', 'predictions', 'archive']) assert.notEqual(byId(empty)[id].state, 'g', id);
assert.equal(byId(empty).monitoring.value, 'выключен');
assert.ok(all.every(tile => ['g', 'y', 'r', 'n'].includes(tile.state)));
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
assert.equal(statements.length, 5);
for (const [name, text] of statements) {
  const run = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + text.replace(/\?/g, "''") + ';', encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  if (name !== 'DASHBOARD_IMPORT_SQL') assert.doesNotMatch(run.stdout, /SCAN (?!CONSTANT)/, name + ': ' + run.stdout);
}

// Judgement, over supplied facts.
const now = Date.parse('2026-12-25T12:00:00.000Z'), ok = value => ({ok: true, value}), no = {ok: false, value: null};
const names = ['monitor', 'clocks', 'epg', 'sync', 'discovery', 'control', 'filmTick', 'personTick', 'posters', 'channels', 'archive'];
const facts = extra => ({...Object.fromEntries(names.map(name => [name, no])), ...extra});
const monitor = extra => ok({mode: 'on', stored: true, heartbeatAgeMs: 1000, alerting: true, transport: 'telegram', openIssues: [], streams: [], ...extra});
const stalled = context.__build(facts({
  monitor: monitor({streams: [{stream: 'predictions', state: 'degraded', issues: [{key: 'predictions_no_progress'}]}, {stream: 'epg', state: 'healthy', issues: []}], openIssues: [{key: 'predictions_no_progress', critical: true, firstSeenAt: '2026-12-05T00:00:00.000Z'}]}),
  clocks: ok({predictions: {progressAt: '2026-12-02T12:00:00.000Z'}}),
  channels: ok({total: 10, unclassified: 3}),
  control: ok({state: 'paused'}),
}), {MONITOR: 'on'}, now);
assert.equal(byId(stalled).predictions.state, 'r');
assert.equal(byId(stalled).predictions.value.days, 23);
assert.equal(byId(stalled).channels.value, '3 без категории');
assert.equal(byId(stalled).enrichment.value, 'на паузе');
assert.equal(stalled.actions[0].title.text, 'Прогнозы не считаются');
assert.equal(stalled.actions[0].action, null, 'a row with nowhere to go has no control');
assert.equal(stalled.actions.filter(item => item.sub === 'predictions_no_progress' || item.title.text === 'Прогнозы не считаются').length, 1, 'one action for one problem');
// «Разобрать» and the Channels tile open the queue that was counted; a tile with nothing to sort opens the whole list.
assert.ok(stalled.actions.some(item => item.action?.href === '/admin/channels?queue=unclassified'));
assert.equal(byId(stalled).channels.href, '/admin/channels?queue=unclassified');
assert.equal(byId(context.__build(facts({channels: ok({total: 10, unclassified: 0})}), {MONITOR: 'on'}, now)).channels.href, '/admin/channels');
assert.ok(stalled.actions.some(item => item.action?.href === '/admin/settings'));
// A silent Monitor voids its own verdicts.
const silent = context.__build(facts({monitor: monitor({heartbeatAgeMs: 24 * 3600000, streams: [{stream: 'predictions', state: 'healthy', issues: []}]})}), {MONITOR: 'on'}, now);
assert.equal(byId(silent).predictions.state, 'n');
assert.equal(byId(silent).monitoring.state, 'r');

// What this request could not read, or what failed, is never green under a healthy verdict; a worse verdict still shows.
const healthy = monitor({streams: ['epg', 'discovery', 'letterboxd', 'ratings', 'catalog_enrichment', 'predictions'].map(stream => ({stream, state: 'healthy', issues: []}))});
const recent = '2026-12-25T11:00:00.000Z';
const sources = extra => ({mode: 'cloudflare', health: 'healthy', recent: [{key: 'slot'}], sources: {ratings: {lastSuccessAt: recent, lastOutcome: 'finished'}, watchlist: {lastSuccessAt: recent, lastOutcome: 'committed'}}, ...extra});
const judged = extra => byId(context.__build(facts({monitor: healthy, epg: ok({at: recent}), sync: ok(sources()), discovery: ok({state: 'empty'}), control: ok({state: 'active'}), clocks: ok({}), ...extra}), {MONITOR: 'on'}, now));
const green = judged({});
for (const id of ['epg', 'discovery', 'ratings', 'watchlist', 'enrichment', 'predictions', 'settings', 'monitoring']) assert.equal(green[id].state, 'g', id);
for (const [name, id] of [['epg', 'epg'], ['discovery', 'discovery'], ['control', 'enrichment'], ['control', 'settings'], ['clocks', 'predictions'], ['sync', 'ratings'], ['sync', 'watchlist'], ['sync', 'settings']]) assert.equal(judged({[name]: no})[id].state, 'n', name + ' unread: ' + id);
// Readers that answer a failed read instead of throwing: the Discovery queue, and the sync read model with its slot history lost.
for (const reason of ['authority_unavailable', 'records_unreadable', 'admission_unreadable']) assert.equal(judged({discovery: ok({state: 'unknown', reason})}).discovery.state, 'n', reason);
for (const id of ['ratings', 'watchlist']) assert.equal(judged({sync: ok(sources({recent: []}))})[id].state, 'n', 'no slot history: ' + id);
for (const health of ['unreadable', 'quarantined']) {
  const tiles = judged({sync: ok({mode: null, health})});
  for (const id of ['ratings', 'watchlist', 'settings']) assert.equal(tiles[id].state, 'n', health + ': ' + id);
}
assert.equal(judged({sync: ok(sources({health: 'quarantined'}))}).watchlist.state, 'n');
const broken = judged({sync: ok(sources({sources: {ratings: {lastSuccessAt: recent, lastOutcome: 'error'}, watchlist: {lastSuccessAt: null, lastOutcome: null, evidence: 'unreadable'}}}))});
assert.equal(broken.ratings.state, 'y');
assert.equal(broken.watchlist.state, 'n');
assert.equal(judged({epg: no, monitor: monitor({streams: [{stream: 'epg', state: 'degraded', issues: []}]})}).epg.state, 'r');
// Alerts that fail to deliver are not a working Monitor.
const undelivered = context.__build(facts({monitor: monitor({lastDeliveryFailure: {at: recent, reason: 'http_403'}})}), {MONITOR: 'on'}, now);
assert.equal(byId(undelivered).monitoring.state, 'r');
assert.ok(undelivered.actions.some(item => item.title.text === 'Мониторинг: сообщения не доставляются' && item.action === null));

// AIR-1157: the owner's pauses. A paused process is never green, stop-all is loud and is one action, an unread pause takes green away.
const pauseRows = (...list) => ok({available: true, rows: Object.fromEntries(list.map(name => [name, {paused: true}]))});
const onePaused = judged({pause: pauseRows('epg', 'letterboxd')});
for (const id of ['epg', 'ratings', 'watchlist']) assert.deepEqual([onePaused[id].state, onePaused[id].value], ['y', 'на паузе'], id);
assert.equal(onePaused.discovery.state, 'g');
assert.equal(onePaused.settings.state, 'y');
const stoppedTiles = judged({pause: pauseRows('all')});
for (const id of ['epg', 'discovery', 'ratings', 'watchlist', 'enrichment', 'people', 'predictions']) assert.notEqual(stoppedTiles[id].state, 'g', id);
assert.deepEqual([stoppedTiles.settings.state, stoppedTiles.settings.value], ['r', 'всё остановлено']);
assert.equal(stoppedTiles.monitoring.state, 'g');
const unread = judged({pause: no});
for (const id of ['epg', 'discovery', 'settings']) assert.equal(unread[id].state, 'n', id);
const stoppedBody = context.__build(facts({monitor: healthy, pause: pauseRows('all')}), {MONITOR: 'on'}, now);
assert.equal(stoppedBody.actions.filter(item => /останов/i.test(item.title.text)).length, 1);

const notificationsOnly = judged({pause: pauseRows('notifications')});
assert.deepEqual([notificationsOnly.settings.state, notificationsOnly.settings.sub], ['y', 'Центр уведомлений']);
const pausedWithIssue = context.__build(facts({monitor: monitor({streams: [{stream: 'predictions', state: 'degraded', issues: [{key: 'predictions_no_progress'}]}], openIssues: [{key: 'predictions_no_progress', critical: true, firstSeenAt: recent}]}), clocks: ok({}), pause: pauseRows('predictions')}), {MONITOR: 'on'}, now);
assert.ok(pausedWithIssue.actions.some(item => item.state === 'r' && item.sub === 'predictions_no_progress'), 'a critical issue of a paused process stays listed');

// The page renders that answer: escaped, one tile per entry, a working control per action.
const page = vm.createContext({Intl, Date});
vm.runInContext(fs.readFileSync('public/admin-overview.js', 'utf8'), page);
page.body = JSON.parse(JSON.stringify(stalled));
const html = vm.runInContext('overviewHtml(body)', page);
assert.equal(html.match(/class="ov-tile /g).length, stalled.sections.length + stalled.processes.length);
assert.match(html, /стоят 23 дня/);
assert.match(html, /Прогнозы не считаются с 2 декабря/);
assert.doesNotMatch(html, /data-copy|Скопировать/);
assert.match(html, /href="\/admin\/channels\?queue=unclassified"/);
assert.match(fs.readFileSync('public/admin-overview.html', 'utf8'), /<a href="\/admin" aria-current="page"[^>]*>Обзор<\/a>/);
console.log('admin-dashboard: ok');
