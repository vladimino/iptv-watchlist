// /admin/settings keeps values only (AIR-1186): no process, no film list, no script of its own. What the page did with the background processes (card CU, AIR-611; AIR-1157; ADR 0303) lives in the «Процессы» tab of
// /admin, driven here on the served bundle against a DOM stand-in with a fake fetch: opening reads only; every switch asks first and sends exactly one request; stop-all is loud; an unread state enables nothing.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';

const html = fs.readFileSync('public/admin-settings.html', 'utf8');
const build = fs.readFileSync('build.mjs', 'utf8');
assert.match(build, /assets\['\/admin\/settings'\]=\{body:fs\.readFileSync\('public\/admin-settings\.html'/);
assert.doesNotMatch(build, /admin-settings\.js/);
assert.match(html, /<a href="\/admin\/settings" aria-current="page" data-return-carry>Настройки<\/a><\/nav>/);
assert.match(html, /Здесь пока нет настроек со значениями\./);
assert.match(html, /href="\/admin\?tab=processes"/);
assert.doesNotMatch(html, /fetch\(|\/api\/|<input|<button|<select|background-|Фоновые процессы/, 'no control and no process list is left');
for (const file of fs.readdirSync('public').filter(name => /^admin.*\.html$/.test(name) && name !== 'admin-actions.html')) {
  assert.match(fs.readFileSync('public/' + file, 'utf8'), /<a href="\/admin\/settings"[^>]*data-return-carry>Настройки<\/a><\/nav>/, file + ' links the settings page');
}

const served = vm.createContext({module: {}});
vm.runInContext(fs.readFileSync(workerBundle().index, 'utf8').replace(/^export default /m, 'module.exports=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__assets=ASSETS;', Object.assign(served, {console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone}));
const bundle = served.__assets['/admin-overview.js'].body;

const at = '2026-11-27T10:00:00.000Z';
const off = {paused: false, changedAt: null};
const names = ['epg', 'discovery', 'letterboxd', 'people', 'producer', 'posters', 'predictions', 'notifications'];
const pauses = {available: true, stopAll: off, processes: Object.fromEntries(names.map(name => [name, off]))};
const control = state => ({state, revision: 3, updatedAt: at});
function run({state = 'active', background = pauses, answer = null} = {}) {
  const nodes = {}, listeners = {}, requests = [];
  const node = selector => nodes[selector] ||= {innerHTML: '', textContent: '', hidden: false, setAttribute() {}, showModal() {this.open = true;}, close() {this.open = false;}, addEventListener(type, handler) {listeners[selector + ' ' + type] = handler;}};
  const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {status});
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'https://admin.test'), method = init.method || 'GET';
    requests.push({method, path: url.pathname, headers: init.headers, body: init.body ? JSON.parse(init.body) : null});
    if (method === 'POST') {const spec = answer(JSON.parse(init.body)); return json(spec.raw ?? spec.body, spec.status);}
    if (url.pathname === '/api/admin/dashboard') return json({contract: 'admin-dashboard/2', checkedAt: at, unread: [], processes: [], todo: [], control: state ? control(state) : null});
    if (url.pathname === '/api/admin/background') return json(background ?? {error: 'unavailable'}, background ? 200 : 503);
    if (url.pathname === '/api/admin/settings') return json({available: true, truncated: false, films: []});
    return json({head: {seq: 1}, events: []});
  };
  const context = vm.createContext({Intl, Date, URL, URLSearchParams, Response, Headers, AbortController, AbortSignal, setTimeout, clearTimeout, crypto: webcrypto, TextEncoder, fetch,
    document: {querySelector: node}, window: {location: {search: '?tab=processes', href: 'https://admin.test/admin?tab=processes'}, history: {replaceState() {}}}, localStorage: {getItem: () => null, setItem() {}}});
  vm.runInContext(bundle, context);
  const click = (name, value = '') => listeners['#overview click']({preventDefault() {}, target: {closest: selector => selector === `[${name}]` ? {getAttribute: () => value} : null}});
  const press = selector => listeners[selector + ' click']();
  return {node, click, press, requests, panel: () => node('#overview').innerHTML, asked: () => node('#background-confirm-title').textContent, posts: () => requests.filter(r => r.method === 'POST')};
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
const applied = () => ({body: {ok: true, outcome: 'applied'}});
const rows = view => view.panel().split('<li ').slice(1);

// Opening reads and writes nothing; nine switches and the Monitor, and one stop-all.
{
  const view = run();
  await settle();
  assert.equal(view.posts().length, 0);
  assert.equal(rows(view).length, 10);
  assert.equal(view.panel().match(/data-switch="(?!stop|all)/g).length, 9);
  assert.match(view.panel(), /data-switch="stop">/);
  assert.match(view.panel(), /не останавливается/);
}
// The enrichment row sends one compare-and-swap pause with the revision the owner saw, then reads again.
{
  const view = run({answer: sent => ({body: {ok: true, outcome: 'applied', action: sent.action, requestId: sent.requestId}})});
  await settle();
  view.click('data-switch', 'enrichment');
  assert.equal(view.posts().length, 0, 'a row click only asks');
  const reads = view.requests.filter(r => r.path === '/api/admin/background').length;
  view.press('#background-confirm-yes');
  await settle();
  assert.equal(view.posts().length, 1);
  assert.equal(view.posts()[0].path, '/api/admin/settings/catalog-enrichment');
  assert.equal(view.posts()[0].headers['X-IPTV-Admin-Action'], 'catalog_enrichment_settings');
  assert.deepEqual({...view.posts()[0].body, requestId: 'x'}, {action: 'pause', expectedRevision: 3, requestId: 'x'});
  assert.equal(view.requests.filter(r => r.path === '/api/admin/background').length, reads + 1, 'a read follows');
}
// An answer that proves nothing is "unknown", never "nothing written", and is not resubmitted.
{
  const view = run({state: 'paused', answer: () => ({status: 502, raw: '<html>bad gateway</html>'})});
  await settle();
  view.click('data-switch', 'enrichment');
  view.press('#background-confirm-yes');
  await settle();
  assert.match(view.node('#overview-status').textContent, /итог неизвестен/);
  assert.equal(view.posts().length, 1);
}
// Stop-all asks first; cancel sends nothing.
{
  const view = run({answer: applied});
  await settle();
  view.click('data-switch', 'stop');
  assert.equal(view.node('#background-confirm').open, true);
  assert.equal(view.asked(), 'Остановить всё фоновое?');
  view.press('#background-cancel');
  view.press('#background-confirm-yes');
  await settle();
  assert.equal(view.posts().length, 0, 'cancelled');
  view.click('data-switch', 'stop');
  view.press('#background-confirm-yes');
  await settle();
  assert.deepEqual(view.posts().map(r => r.body), [{process: 'all', paused: true}]);
  assert.equal(view.posts()[0].headers['X-IPTV-Admin-Action'], 'background_pause');
}
// A paused process is tinted, dated and offers to resume.
{
  const view = run({background: {...pauses, processes: {...pauses.processes, posters: {paused: true, changedAt: at}}}, answer: applied});
  await settle();
  assert.equal(view.panel().match(/ov-hold/g).length, 1);
  assert.match(view.panel(), /на паузе с 27\.11\.2026, 11:00/);
  view.click('data-switch', 'posters');
  assert.equal(view.asked(), 'Возобновить: Постеры?');
  view.press('#background-cancel');
  view.click('data-switch', 'epg');
  assert.match(view.node('#background-confirm-text').textContent, /перестанет обновляться/);
  view.press('#background-confirm-yes');
  await settle();
  assert.deepEqual(view.posts().map(r => r.body), [{process: 'epg', paused: true}]);
}
// All stopped: the banner with the date, every switch row tinted, an own pause can still be lifted, resume-all asks too.
{
  const view = run({background: {...pauses, stopAll: {paused: true, changedAt: at}, processes: {...pauses.processes, posters: {paused: true, changedAt: at}}}, answer: applied});
  await settle();
  assert.match(view.panel(), /class="background-banner" role="alert"><strong>ВСЁ ФОНОВОЕ ОСТАНОВЛЕНО с 27\.11\.2026, 11:00<\/strong>/);
  assert.doesNotMatch(view.panel(), /data-switch="stop"|is-pause|data-run/);
  assert.equal(view.panel().match(/data-switch="(?!all)[^>]*>/g).length, 1);
  assert.match(view.panel(), /data-switch="posters"/);
  assert.equal(view.panel().match(/ov-hold/g).length, 9);
  view.click('data-switch', 'all');
  assert.equal(view.asked(), 'Возобновить всё фоновое?');
  view.press('#background-confirm-yes');
  await settle();
  assert.deepEqual(view.posts().map(r => r.body), [{process: 'all', paused: false}]);
}
// «Проверить снова» while a write's own re-read is running reads nothing, so the switches cannot fall back to the state before the write.
{
  const view = run({answer: applied});
  await settle();
  view.click('data-switch', 'stop');
  view.press('#background-confirm-yes');
  const reads = () => view.requests.filter(r => r.path === '/api/admin/dashboard').length;
  view.click('data-reread');
  await settle();
  assert.equal(reads(), 2, 'the first read and the one that follows the write');
  view.click('data-reread');
  await settle();
  assert.equal(reads(), 3, 'works again afterwards');
}
// Unread pauses enable nothing and are never green; a database without the table says that nothing is stopped.
{
  const view = run({state: null, background: null});
  await settle();
  assert.match(view.panel(), /Состояние пауз не прочитано/);
  assert.match(view.panel(), /data-switch="stop" disabled/);
  assert.doesNotMatch(view.panel(), /data-switch="(?!stop)|ov-dot ov-g/);
  const missing = run({background: {available: false, reason: 'schema_missing', stopAll: off, processes: pauses.processes}});
  await settle();
  assert.match(missing.panel(), /Сейчас ими ничего не остановлено/);
  assert.match(missing.panel(), /data-switch="stop" disabled/);
}
console.log('admin settings page ok');
