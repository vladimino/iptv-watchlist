// The /admin/settings page (card CU, AIR-611; ADR 0219): static boundary of the page and its bundle, the pure view logic, and the page script against a DOM stand-in with a fake fetch. Opening the page reads only; the checkbox sends
// exactly one pause or resume compare-and-swap request; reads and writes are serialized and every control stays disabled until a VALID fresh read succeeds; the POST evidence is separate from the read status; a disabled box sends nothing; no activation, no second flag and no other write route exist on the page.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {bundleAdmin} from '../src/admin/bundle.js';

const html = fs.readFileSync('public/admin-settings.html', 'utf8');
const page = fs.readFileSync('public/admin-settings.js', 'utf8');
const sources = ['src/admin/client.js', 'src/admin/settings-client.js', 'src/admin/settings-view.js', 'src/admin/background-view.js'].map(file => fs.readFileSync(file, 'utf8'));
const bundle = bundleAdmin([...sources, page]);
const build = fs.readFileSync('build.mjs', 'utf8');
const css = fs.readFileSync('public/admin.css', 'utf8');

// ---- static boundary ----
for (const id of ['background-notice', 'background-outcome', 'background-list', 'background-stop', 'background-confirm', 'background-confirm-title', 'background-confirm-text', 'background-confirm-yes', 'background-banner', 'background-banner-title', 'background-resume-all', 'settings-attention-section', 'settings-attention']) assert.match(html, new RegExp(`id="${id}"`), id);
assert.match(html, /<script src="\/admin-settings\.js"><\/script>/);
assert.match(html, /<a href="\/admin\/settings" aria-current="page" data-return-carry>Настройки<\/a><\/nav>/);
assert.doesNotMatch(html, /fetch\(|\/api\//);
assert.doesNotMatch(html, /admin-intro|Обогащение каталога|Замеры квитанций|Паузы источников/, 'the old diagnostic cards and the intro are gone (owner mockup)');
assert.doesNotMatch(bundle, /Authorization|Bearer|\/mcp|localStorage|'activate'|"activate"|\/api\/sync|\/api\/enrichment/, 'no credential, no activation, no other route, no browser storage');
assert.equal((bundle.match(/method:\s*['"]POST['"]/g) || []).length, 2, 'two POST call sites: the enrichment control and the pause');
assert.match(sources[1], /CATALOG_SETTINGS_ROUTE='\/api\/admin\/settings\/catalog-enrichment'/);
assert.match(sources[1], /CATALOG_SETTINGS_ACTIONS=\['pause','resume','retry'\]/);
assert.match(build, /assets\['\/admin\/settings'\]=\{body:fs\.readFileSync\('public\/admin-settings\.html'/);
assert.match(build, /assets\['\/admin-settings\.js'\]=\{body:bundleAdmin\(\[fs\.readFileSync\('src\/admin\/client\.js','utf8'\),fs\.readFileSync\('src\/admin\/settings-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/settings-view\.js','utf8'\),fs\.readFileSync\('src\/admin\/background-view\.js','utf8'\),fs\.readFileSync\('public\/admin-settings\.js','utf8'\)\]\)/);
assert.match(css, /\.background-row\{/);
for (const file of fs.readdirSync('public').filter(name => /^admin.*\.html$/.test(name) && name !== 'admin-actions.html')) {
  assert.match(fs.readFileSync('public/' + file, 'utf8'), /<a href="\/admin\/settings"[^>]*data-return-carry>Настройки<\/a><\/nav>/, file + ' links the settings page');
}

// ---- the bundle in a DOM stand-in ----
const at = '2026-11-27T10:00:00.000Z';
const off = {paused: false, revision: 0, changedAt: null};
const pauses = {available: true, stopAll: off, processes: Object.fromEntries(['epg', 'discovery', 'letterboxd', 'people', 'producer', 'posters', 'predictions', 'notifications'].map(name => [name, off]))};
const control = (state, revision = 3) => ({state, generation: revision, revision, updatedAt: at});
const readOf = (state, extra = {}) => ({configured: true, control: control(state), attention: [], ...extra});
function run({catalog, background = pauses, answer = null}) {
  const nodes = new Map(), requests = [];
  const node = selector => {
    if (!nodes.has(selector)) {
      const listeners = {};
      nodes.set(selector, {hidden: false, disabled: false, textContent: '', innerHTML: '', listeners, addEventListener(type, fn) {(listeners[type] ||= []).push(fn);}, showModal() {this.open = true;}, close() {this.open = false;}});
    }
    return nodes.get(selector);
  };
  const fetch = async (input, init = {}) => {
    const path = new URL(String(input), 'http://127.0.0.1').pathname, method = init.method || 'GET';
    requests.push({method, path, headers: init.headers, body: init.body ? JSON.parse(init.body) : null});
    const spec = method === 'GET' ? {body: path.endsWith('background') ? background : catalog} : answer(JSON.parse(init.body));
    return new Response(spec.raw ?? JSON.stringify(spec.body), {status: spec.status ?? 200});
  };
  const context = vm.createContext({document: {querySelector: node, querySelectorAll: () => []}, fetch, Response, URLSearchParams, Intl, Date, crypto: {randomUUID: () => '00000000-0000-4000-8000-000000000000'}});
  context.globalThis = context;
  vm.runInContext(bundle, context);
  const click = (selector, index) => {for (const fn of node(selector).listeners.click) fn({target: {closest: () => ({getAttribute: () => String(index)})}});};
  return {node, click, requests, posts: () => requests.filter(r => r.method === 'POST')};
}
const settle = async () => {for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0));};

// Opening reads twice and writes nothing; no attention rows means no section.
{
  const view = run({catalog: readOf('active')});
  await settle();
  assert.deepEqual(view.requests.map(r => r.method + ' ' + r.path).sort(), ['GET /api/admin/background', 'GET /api/admin/settings']);
  assert.equal(view.node('#settings-attention-section').hidden, true);
  assert.equal(view.node('#background-stop').disabled, false);
}
// The enrichment row sends one compare-and-swap pause with the revision the owner saw.
{
  const view = run({catalog: readOf('active'), answer: sent => ({body: {ok: true, outcome: 'applied', action: sent.action, requestId: sent.requestId}})});
  await settle();
  view.click('#background-list', 3);
  assert.equal(view.posts().length, 0, 'a row click only asks');
  view.click('#background-confirm-yes', 0);
  await settle();
  assert.equal(view.posts().length, 1);
  assert.equal(view.posts()[0].path, '/api/admin/settings/catalog-enrichment');
  assert.equal(view.posts()[0].headers['X-IPTV-Admin-Action'], 'catalog_enrichment_settings');
  assert.deepEqual({...view.posts()[0].body, requestId: 'x'}, {action: 'pause', expectedRevision: 3, requestId: 'x'});
  assert.equal(view.requests.filter(r => r.method === 'GET').length, 4, 'a read follows');
}
// An answer that proves nothing is "unknown", never "nothing written", and is not resubmitted.
{
  const view = run({catalog: readOf('paused'), answer: () => ({status: 502, raw: '<html>bad gateway</html>'})});
  await settle();
  view.click('#background-list', 3);
  assert.equal(view.posts().length, 0, 'a row click only asks');
  view.click('#background-confirm-yes', 0);
  await settle();
  assert.match(view.node('#background-outcome').textContent, /итог неизвестен/);
  assert.equal(view.posts().length, 1);
}
// Stop-all asks first.
{
  const view = run({catalog: readOf('active'), answer: () => ({body: {ok: true, outcome: 'applied'}})});
  await settle();
  view.click('#background-stop', 0);
  assert.equal(view.node('#background-confirm').open, true);
  assert.equal(view.posts().length, 0);
  view.click('#background-confirm-yes', 0);
  await settle();
  assert.deepEqual(view.posts().map(r => r.body), [{process: 'all', paused: true}]);
}
// Every pause and resume asks in plain words; cancel sends nothing. Paused rows are marked and resume buttons differ.
{
  const some = {...pauses, processes: {...pauses.processes, posters: {paused: true, changedAt: at}}};
  const view = run({catalog: readOf('active'), background: some, answer: () => ({body: {ok: true, outcome: 'applied'}})});
  await settle();
  const list = view.node('#background-list').innerHTML;
  assert.equal(list.match(/is-paused/g).length, 1);
  assert.equal(list.match(/background-button is-resume/g).length, 1);
  assert.match(list, /на паузе с 27\.11\.2026, 11:00/);
  view.click('#background-list', 6);
  assert.equal(view.node('#background-confirm-title').textContent, 'Возобновить: Постеры?');
  assert.match(view.node('#background-confirm-text').textContent, /снова будут обновляться/);
  view.click('#background-cancel', 0);
  view.click('#background-confirm-yes', 0);
  await settle();
  assert.equal(view.posts().length, 0, 'cancelled');
  view.click('#background-list', 0);
  assert.match(view.node('#background-confirm-text').textContent, /перестанет обновляться/);
  view.click('#background-confirm-yes', 0);
  await settle();
  assert.deepEqual(view.posts().map(r => r.body), [{process: 'epg', paused: true}]);
}
// All stopped: the banner, every row marked, resume-all asks too.
{
  const view = run({catalog: readOf('active'), background: {...pauses, stopAll: {paused: true, changedAt: at}, processes: {...pauses.processes, posters: {paused: true, changedAt: at}}}, answer: () => ({body: {ok: true, outcome: 'applied'}})});
  await settle();
  assert.equal(view.node('#background-banner').hidden, false);
  assert.equal(view.node('#background-stop').hidden, true);
  assert.equal(view.node('#background-banner-title').textContent, 'ВСЁ ФОНОВОЕ ОСТАНОВЛЕНО с 27.11.2026, 11:00');
  assert.doesNotMatch(view.node('#background-list').innerHTML, /is-pause"/, 'no per-row pause while everything is stopped');
  assert.equal(view.node('#background-list').innerHTML.match(/is-resume/g).length, 1, 'an own pause can still be lifted');
  assert.equal(view.node('#background-list').innerHTML.match(/is-paused/g).length, 9);
  view.click('#background-resume-all', 0);
  assert.equal(view.posts().length, 0);
  assert.equal(view.node('#background-confirm-title').textContent, 'Возобновить всё фоновое?');
  view.click('#background-confirm-yes', 0);
  await settle();
  assert.deepEqual(view.posts().map(r => r.body), [{process: 'all', paused: false}]);
}
// Attention rows carry titles; a list that could not be read is said, not hidden.
{
  const titled = run({catalog: readOf('active', {attention: [{filmId: 'film:a', title: 'Матрица', part: 'core', source: 'tmdb', slot: 0, status: 'needs_attention', updatedAt: at}]})});
  await settle();
  assert.match(titled.node('#settings-attention').innerHTML, />Матрица<\/a>/);
  for (const catalog of [readOf('active', {attention: null}), {hello: 1}]) {
    const view = run({catalog});
    await settle();
    assert.equal(view.node('#settings-attention-section').hidden, false);
    assert.match(view.node('#settings-attention').innerHTML, /Список не прочитан/);
  }
}
// Retry names exactly the clicked row, never the other rows of the Film.
{
  const row = (filmId, part, source, slot, status) => ({filmId, part, source, slot, status, updatedAt: at});
  const attention = [row('film:a', 'film', '*', 0, 'identity_disagreement'), row('film:a', 'core', 'tmdb', 1, 'deferred_repair')];
  const expected = [
    {action: 'retry', filmId: 'film:a', expectedRows: [{part: 'film', source: '*', slot: 0, status: 'identity_disagreement', updatedAt: at}]},
    {action: 'retry', filmId: 'film:a', part: 'core', source: 'tmdb', expectedRows: [{part: 'core', source: 'tmdb', slot: 1, status: 'deferred_repair', updatedAt: at}]},
  ];
  for (let index = 0; index < expected.length; index++) {
    const view = run({catalog: readOf('active', {attention}), answer: sent => ({body: {ok: true, outcome: 'applied', action: 'retry', requestId: sent.requestId}})});
    await settle();
    assert.equal(view.node('#settings-attention-section').hidden, false);
    assert.match(view.node('#settings-attention').innerHTML, /какой это фильм/);
    view.click('#settings-attention', index);
    await settle();
    const {requestId, ...sent} = view.posts()[0].body;
    assert.deepEqual(sent, expected[index]);
  }
}
// A failed or unrecognised read enables nothing.
{
  const view = run({catalog: {hello: 1}, background: {error: 'unavailable'}});
  await settle();
  assert.equal(view.node('#background-stop').disabled, true);
  const buttons = view.node('#background-list').innerHTML.match(/<button[^>]*>/g);
  assert.ok(buttons.length && buttons.every(tag => tag.includes(' disabled')));
}
console.log('admin settings page ok');
