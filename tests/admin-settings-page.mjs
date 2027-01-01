// /admin/settings keeps values only (AIR-1186, AIR-1188): no process and no film list; the notification switches are its only control. What the page did with the background processes (card CU, AIR-611; AIR-1157; ADR 0303) lives in the «Процессы» tab of
// /admin, driven here on the served bundle against a DOM stand-in with a fake fetch: opening reads only; every switch asks first and sends exactly one request; stop-all is loud; an unread state enables nothing.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';

const html = fs.readFileSync('public/admin-settings.html', 'utf8');
const build = fs.readFileSync('build.mjs', 'utf8');
assert.match(build, /assets\['\/admin\/settings'\]=\{body:fs\.readFileSync\('public\/admin-settings\.html'/);
assert.match(build, /assets\['\/admin-settings\.js'\]=\{body:fs\.readFileSync\('public\/admin-settings\.js'/);
assert.match(html, /<a href="\/admin\/settings" aria-current="page" data-return-carry>Настройки<\/a><\/nav>/);
assert.match(html, /Уведомления[\s\S]*id="settings-values"[\s\S]*id="settings-bar"/);
assert.doesNotMatch(html, /<dialog/);
assert.doesNotMatch(html, /fetch\(|\/api\/|Фоновые процессы|background-/);
for (const file of fs.readdirSync('public').filter(name => /^admin.*\.html$/.test(name) && name !== 'admin-actions.html')) {
  assert.match(fs.readFileSync('public/' + file, 'utf8'), /<a href="\/admin\/settings"[^>]*data-return-carry>Настройки<\/a><\/nav>/, file + ' links the settings page');
}

const served = vm.createContext({module: {}});
vm.runInContext(fs.readFileSync(workerBundle().index, 'utf8').replace(/^export default /m, 'module.exports=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__assets=ASSETS;', Object.assign(served, {console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone}));
const bundle = served.__assets['/admin-overview.js'].body;

const at = '2026-11-27T10:00:00.000Z';
const off = {paused: false, changedAt: null};
const names = ['epg', 'discovery', 'letterboxd', 'people', 'producer', 'predictions', 'notifications'];
const pauses = {available: true, stopAll: off, processes: Object.fromEntries(names.map(name => [name, off]))};
const control = state => ({state, revision: 3, updatedAt: at});
function run({state = 'active', background = pauses, answer = null, timer = setTimeout} = {}) {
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
  const context = vm.createContext({Intl, Date, URL, URLSearchParams, Response, Headers, AbortController, AbortSignal, setTimeout: timer, clearTimeout, crypto: webcrypto, TextEncoder, fetch,
    document: {querySelector: node}, window: {location: {search: '?tab=processes', href: 'https://admin.test/admin?tab=processes'}, history: {replaceState() {}}}, localStorage: {getItem: () => null, setItem() {}}});
  vm.runInContext(bundle, context);
  const click = (name, value = '') => listeners['#overview click']({preventDefault() {}, target: {closest: selector => selector === `[${name}]` ? {getAttribute: () => value} : null}});
  const press = selector => listeners[selector + ' click']();
  return {node, click, press, requests, panel: () => node('#overview').innerHTML, asked: () => node('#background-confirm-title').textContent, posts: () => requests.filter(r => r.method === 'POST')};
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
const applied = () => ({body: {ok: true, outcome: 'applied'}});
const rows = view => view.panel().split('<li ').slice(1);

// Opening reads and writes nothing; eight switches and the Monitor, and one stop-all.
{
  const view = run();
  await settle();
  assert.equal(view.posts().length, 0);
  assert.equal(rows(view).length, 9);
  assert.equal(view.panel().match(/data-switch="(?!stop|all)/g).length, 8);
  assert.match(view.panel(), /data-switch="stop">/);
  assert.match(view.panel(), /без паузы/);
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
  const view = run({background: {...pauses, processes: {...pauses.processes, people: {paused: true, changedAt: at}}}, answer: applied});
  await settle();
  assert.equal(view.panel().match(/pr-row is-(hold|stop)/g).length, 1);
  assert.match(view.panel(), /<b>На паузе<\/b> <span>с 27\.11\.2026, 11:00<\/span>/);
  view.click('data-switch', 'people');
  assert.equal(view.asked(), 'Возобновить: Имена и портреты людей?');
  view.press('#background-cancel');
  view.click('data-switch', 'epg');
  assert.match(view.node('#background-confirm-text').textContent, /перестанет обновляться/);
  view.press('#background-confirm-yes');
  await settle();
  assert.deepEqual(view.posts().map(r => r.body), [{process: 'epg', paused: true}]);
}
// All stopped: the banner with the date, every switch row tinted, an own pause can still be lifted, resume-all asks too.
{
  const view = run({background: {...pauses, stopAll: {paused: true, changedAt: at}, processes: {...pauses.processes, people: {paused: true, changedAt: at}}}, answer: applied});
  await settle();
  assert.match(view.panel(), /class="background-banner" role="alert"><div><strong>ВСЁ ФОНОВОЕ ОСТАНОВЛЕНО<\/strong><span class="sub">с 27\.11\.2026, 11:00 · /);
  assert.doesNotMatch(view.panel(), /data-switch="stop"|is-pause|data-run/);
  assert.equal(view.panel().match(/data-switch="(?!all)[^>]*>/g).length, 1);
  assert.match(view.panel(), /data-switch="people"/);
  assert.equal(view.panel().match(/pr-row is-(hold|stop)/g).length, 8);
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
// «Настройки» itself: two reads on open; a switch sends one write; an unconfirmed one is said, re-read and not resent; an unread answer is never shown as a value.
{
  const script = fs.readFileSync('public/admin-settings.js', 'utf8');
  const values = {contract: 'admin-settings-values/1', owner: '<owner>', set: {access: true, epgXmlUrl: true, tmdbToken: false, telegram: true, heartbeat: false}, letterboxdUsername: null,
    schedule: {epg: {hour: 17, minute: 0}, letterboxd: [{hour: 4, minute: 30}]}, rules: {findRating: 4.5, findHighRating: 4, gapDays: 14, anticipatedGapDays: 3, findsRating: 4, findsChance: 70, findsCards: 5, collectionsNearPercent: 5, collectionsFewCount: 5},
    editable: {available: false, reason: 'schema_missing'},
    features: {monitor: 'on', monitorTransport: 'telegram', archiveImport: 'off', localization: 'off'}, technical: {footerTimeoutMs: 10000}};
  const settings = find => ({contract: 'notification-settings/1', settings: [{kind: 'anticipated', enabled: true}, {kind: 'find', enabled: find}]});
  const open = async ({lost = false, unread = false} = {}) => {
    const nodes = {}, listeners = {}, calls = [];
    const node = selector => nodes[selector] ||= {innerHTML: '', textContent: '', hidden: false, addEventListener(type, handler) {if (selector === '#settings-notifications') listeners[type] = handler; else listeners[selector + ' ' + type] = handler;}, showModal() {this.open = true;}, close() {this.open = false;}, focus() {}};
    const fetch = async (path, init = {}) => {
      calls.push([init.method || 'GET', path, init.body ? JSON.parse(init.body) : null]);
      if (unread) return new Response('{}', {status: 503});
      if (init.method === 'POST' && lost) return new Response('lost', {status: 502});
      return new Response(JSON.stringify(path.endsWith('values') ? values : settings(init.method !== 'POST')));
    };
    vm.runInContext(script, vm.createContext({document: {querySelector: node}, fetch, Response}));
    await settle();
    const toggle = async (kind, checked) => {await listeners.change({target: {closest: () => ({checked, getAttribute: () => kind})}}); await settle();};
    return {node, calls, toggle};
  };
  const page = await open();
  assert.deepEqual(page.calls.map(call => call[0]), ['GET', 'GET']);
  const shown = page.node('#settings-values').innerHTML;
  assert.match(shown, /&lt;owner&gt;[\s\S]*Обычный прогноз[\s\S]*4,5[\s\S]*Пользователь Letterboxd[\s\S]*не задан[\s\S]*включены, Telegram/);
  // Before the migration nothing can be changed, and the page says so.
  assert.doesNotMatch(shown, /data-step|data-reset|<input/);
  assert.match(page.node('#settings-status').textContent, /база ещё не обновлена/);
  assert.doesNotMatch(page.node('#settings-notifications').innerHTML, /Люди/, 'person only when the server lists it');
  // Every switch has the mark of its reason once the notifications script is on the page.
  const marks = vm.createContext({Notifications: {icon: kind => `<i>${kind}</i>`}, document: {querySelector: () => ({addEventListener() {}})}, fetch: async () => new Response('{}', {status: 503}), Response});
  vm.runInContext(script, marks);
  const all = vm.runInContext(`settingsSwitchesHtml({anticipated: true, find: true, person: true, rare: true, rare_find: true}, false)`, marks);
  for (const kind of ['anticipated', 'find', 'person', 'rare', 'rare_find']) assert.ok(all.includes(`<span class="set-mark is-${kind}"><i>${kind}</i></span>`), kind);
  await page.toggle('find', false);
  assert.deepEqual(page.calls.at(-1), ['POST', '/api/notification-settings', {kind: 'find', enabled: false}]);
  const lost = await open({lost: true});
  await lost.toggle('find', false);
  assert.deepEqual(lost.calls.slice(2).map(call => call[0]), ['POST', 'GET']);
  assert.match(lost.node('#settings-status').textContent, /не подтверждено/);
  assert.match(lost.node('#settings-notifications').innerHTML, /data-setting="find" checked|data-setting="find">/);
  const dead = await open({unread: true});
  assert.match(dead.node('#settings-notifications').innerHTML, /не прочитаны/);
  assert.match(dead.node('#settings-values').innerHTML, /неизвестно/);
  assert.doesNotMatch(dead.node('#settings-values').innerHTML, /задан/);
}
// The owner's values: changed in place with no write; one bar saves them as single writes in an order the server takes; a failure stops, re-reads and waits; undo is new writes.
{
  const script = fs.readFileSync('public/admin-settings.js', 'utf8');
  const defaults = {'home_finds.rating': 4, 'home_finds.chance': 70, 'home_finds.cards': 5, 'find.rating': 4.5, 'find.high_rating': 4, 'reminder.gap_days': 14, 'reminder.anticipated_gap_days': 3, 'collections.near_percent': 5, 'collections.few_count': 5};
  const names = {'home_finds.rating': 'findsRating', 'home_finds.chance': 'findsChance', 'home_finds.cards': 'findsCards', 'find.rating': 'findRating', 'find.high_rating': 'findHighRating', 'reminder.gap_days': 'gapDays', 'reminder.anticipated_gap_days': 'anticipatedGapDays', 'collections.near_percent': 'collectionsNearPercent', 'collections.few_count': 'collectionsFewCount'};
  // A small server with the real pair rules. `fail(n)` answers the n-th write: 'lost' (stored, no answer), 'conflict', 'offline'.
  const open = async ({stored = {}, fail = () => null, readable = () => true} = {}) => {
    const rows = Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, {value, revision: 1}]));
    const effective = key => rows[key]?.value ?? defaults[key];
    const answer = () => ({contract: 'admin-settings-values/1', owner: 'o', set: {access: true, epgXmlUrl: true, tmdbToken: true, telegram: true, heartbeat: true}, letterboxdUsername: 'login',
      schedule: {epg: {hour: 17, minute: 0}, letterboxd: []}, rules: Object.fromEntries(Object.keys(defaults).map(key => [names[key], effective(key)])),
      editable: {available: true, items: {...Object.fromEntries(Object.keys(defaults).map(key => [key, {value: effective(key), default: defaults[key], custom: rows[key]?.value != null, revision: rows[key]?.revision ?? 0}])),
        'epg.xml_url': {custom: rows['epg.xml_url']?.value != null, revision: rows['epg.xml_url']?.revision ?? 0}}},
      features: {monitor: 'off', archiveImport: 'off', localization: 'off'}, technical: {footerTimeoutMs: 10000}});
    const nodes = {}, listeners = {}, posts = [];
    let reads = 0, focused = '';
    const node = selector => nodes[selector] ||= {innerHTML: '', textContent: '', hidden: false, value: '', attributes: {}, setAttribute(name, value) {this.attributes[name] = value;}, addEventListener(type, handler) {listeners[selector + ' ' + type] = handler;}, focus() {focused = selector;}};
    const fetch = async (path, init = {}) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body);
        posts.push(body);
        const mode = fail(posts.length, rows);
        if (mode === 'offline') throw new TypeError('offline');
        if (mode === 'conflict') return new Response(JSON.stringify({ok: false, outcome: 'rejected', values: answer()}), {status: 409});
        const now = {...Object.fromEntries(Object.keys(defaults).map(key => [key, effective(key)])), [body.key]: body.value ?? defaults[body.key]};
        assert.ok(now['find.high_rating'] <= now['find.rating'] && now['reminder.anticipated_gap_days'] <= now['reminder.gap_days'], 'every single write keeps the pairs: ' + init.body);
        assert.equal(body.expectedRevision, rows[body.key]?.revision ?? 0);
        assert.equal(init.headers['X-IPTV-Admin-Action'], 'owner_setting');
        rows[body.key] = {value: body.value, revision: body.expectedRevision + 1};
        if (mode === 'lost') return new Response('bad gateway', {status: 502});
        return new Response(JSON.stringify({ok: true, outcome: 'applied', values: answer()}));
      }
      if (!path.endsWith('values')) return new Response(JSON.stringify({contract: 'notification-settings/1', settings: []}));
      return readable(++reads) ? new Response(JSON.stringify(answer())) : new Response('{}', {status: 503});
    };
    vm.runInContext(script, vm.createContext({document: {querySelector: node}, fetch, Response, URL}));
    await settle();
    const target = (name, value, extra = {}) => ({...extra, closest: selector => selector === `[${name}]` ? {getAttribute: () => value} : null});
    const step = (id, direction, times = 1) => {for (let n = 0; n < times; n++) listeners['#settings-values click']({target: target('data-step', id + ':' + direction)});};
    const reset = id => listeners['#settings-values click']({target: target('data-reset', id)});
    const type = (id, value) => listeners['#settings-values input']({target: target('data-field', id, {value})});
    const press = async name => {await listeners['#settings-bar click']({target: target(name, '')}); await settle();};
    const bar = () => node('#settings-bar').hidden ? '' : node('#settings-bar').innerHTML;
    const key = async (id, name) => {await listeners['#settings-values keydown']({key: name, preventDefault() {}, target: target('data-field', id, {value: ''})}); await settle();};
    return {focused: () => focused, key, node, posts, step, reset, type, press, bar, rows, reads: () => reads, html: () => node('#settings-values').innerHTML};
  };

  const page = await open({stored: {'reminder.gap_days': 21}});
  assert.equal(page.html().match(/role="spinbutton"/g).length, 9);
  assert.match(page.html(), /Списки[\s\S]*Почти завершены[\s\S]*Осталось мало[\s\S]*Порог исключительной находки/);
  assert.match(page.html(), /Порог исключительной находки[\s\S]*«Находки» на главной[\s\S]*Карточек/);
  page.step('c', -1, 2); page.step('n', 1);
  assert.deepEqual([page.node('#i-c').value, page.node('#i-n').value], ['60', '6']);
  assert.match(page.bar(), /2 изменения не сохранены.*Блок на главной изменится/);
  await page.press('data-cancel');
  assert.doesNotMatch(page.html(), /i-letterboxd/);
  assert.equal(page.bar(), '');
  assert.match(page.node('#c-g').innerHTML, /обычно 14 · .*сбросить/);
  assert.equal(page.node('#dec-a').disabled, false);
  page.step('h', -1);
  assert.equal(page.node('#i-h').value, '3,5');
  assert.equal(page.node('#row-h').className, 'sv-row dirty');
  assert.match(page.bar(), /1 изменение не сохранено.*Исключительных находок станет больше/);
  assert.equal(page.posts.length, 0, 'nothing is written before «Сохранить»');
  await page.press('data-cancel');
  assert.deepEqual([page.bar(), page.node('#i-h').value], ['', '4,0']);

  // The «Списки» limits: a three-digit count is accepted, each is one write.
  {
    const lists = await open();
    assert.match(lists.node('#w-p').innerHTML, /Осталось меньше.*5 %/);
    lists.step('p', 1); lists.type('f', '120');
    assert.match(lists.bar(), /2 изменения не сохранены.*Обзор списков изменится/);
    await lists.press('data-save');
    assert.deepEqual(lists.posts.map(p => [p.key, p.value]), [['collections.near_percent', 6], ['collections.few_count', 120]]);
  }

  // Both of a pair down, then both up: each order keeps the pair valid (the server above checks every write).
  page.step('h', -1); page.step('r', -1, 2);
  await page.press('data-save');
  assert.deepEqual(page.posts.map(p => [p.key, p.value]), [['find.high_rating', 3.5], ['find.rating', 3.5]]);
  assert.match(page.bar(), /Сохранено.*Вернуть как было/);
  await page.press('data-undo');
  assert.deepEqual(page.posts.slice(2).map(p => [p.key, p.value, p.expectedRevision]), [['find.rating', null, 1], ['find.high_rating', null, 1]]);
  assert.equal(page.bar(), '');

  // A value stored in tenths is shown as it is; the first step puts it on the half-star grid, and only that grid is accepted.
  const tenths = await open({stored: {'find.high_rating': 4.3}});
  assert.deepEqual([tenths.node('#i-h').value, tenths.node('#row-h').className, tenths.bar()], ['4,3', 'sv-row', '']);
  tenths.step('h', 1);
  assert.equal(tenths.node('#i-h').value, '4,5');
  tenths.type('h', '4,2');
  assert.match(tenths.node('#c-h').innerHTML, /шаг 0,5/);
  await tenths.press('data-cancel');
  tenths.step('h', -1);
  assert.equal(tenths.node('#i-h').value, '4,0');
  await tenths.press('data-save');
  assert.doesNotMatch(tenths.bar(), /data-undo/);

  // Beside a paired value in tenths a press never goes the other way, and «Вернуть как было» does not offer half a pair.
  const pair=await open({stored:{'find.rating':4.4,'find.high_rating':4.3}});
  assert.deepEqual([pair.node('#dec-r').disabled,pair.node('#inc-h').disabled,pair.node('#inc-r').disabled],[true,true,false]);
  pair.step('r',-1);pair.step('h',1);
  assert.deepEqual([pair.node('#i-r').value,pair.node('#i-h').value,pair.bar()],['4,4','4,3','']);
  const both=await open({stored:{'find.high_rating':4.3}});
  both.step('r',1);both.step('h',1);both.step('h',1);
  await both.press('data-save');
  assert.match(both.bar(),/Сохранено/);
  assert.doesNotMatch(both.bar(),/data-undo/);

  // Typed values: below the floor or across the pair is said on the row and cannot be saved.
  page.type('g', '10');
  assert.equal(page.node('#c-g').innerHTML, 'меньше 14 нельзя');
  assert.match(page.bar(), /Проверь значение[\s\S]*data-save disabled/);
  await page.press('data-save');
  page.type('g', '15'); page.type('a', '40');
  assert.equal(page.node('#c-a').innerHTML, 'не больше 15');
  await page.press('data-cancel');
  assert.equal(page.posts.length, 4);

  page.type('url', 'guide.example.test/a');
  assert.match(page.node('#c-url').innerHTML, /https:\/\//);
  page.type('url', 'https://guide.example.test/a.xml?token=1');
  assert.match(page.bar(), /со следующей загрузки/);
  await page.press('data-save');
  assert.deepEqual(page.posts.at(-1), {key: 'epg.xml_url', value: 'https://guide.example.test/a.xml?token=1', expectedRevision: 0});
  assert.match(page.bar(), /со следующей загрузки.*Вернуть как было/);
  await page.press('data-undo');
  assert.deepEqual(page.posts.at(-1), {key: 'epg.xml_url', value: null, expectedRevision: 1});
  // A replaced own address is hidden, so it cannot be taken back.
  const own = await open({stored: {'epg.xml_url': 'https://old.example.test/a.xml'}});
  assert.match(own.node('#c-url').innerHTML, /вернуть исходный/);
  own.type('url', 'https://new.example.test/a.xml');
  await own.press('data-save');
  assert.match(own.bar(), /Прежний адрес вернуть нельзя/);
  assert.doesNotMatch(own.bar(), /data-undo/);

  // The second of three writes is refused: the first stays, the rest waits for «Повторить».
  const half = await open({fail: n => n === 2 ? 'conflict' : null});
  half.step('h', -1); half.step('a', 1); half.type('url', 'https://guide.example.test/a.xml');
  await half.press('data-save');
  assert.equal(half.posts.length, 2);
  assert.match(half.bar(), /Не удалось сохранить.*изменилось.*Сохранено: 1 из 3.*Повторить/);
  await half.press('data-save');
  assert.deepEqual(half.posts.slice(2).map(p => p.key), ['reminder.anticipated_gap_days', 'epg.xml_url']);
  assert.match(half.bar(), /Сохранено/);
  // «Вернуть как было» takes back what both attempts stored.
  await half.press('data-undo');
  assert.deepEqual(half.posts.slice(4).map(p => [p.key, p.value]), [['find.high_rating', null], ['reminder.anticipated_gap_days', null], ['epg.xml_url', null]]);

  // A lost answer is read back: what was stored is not sent again.
  const lost = await open({fail: n => n === 1 ? 'lost' : null});
  lost.step('g', 1);
  await lost.press('data-save');
  assert.deepEqual([lost.posts.length, lost.reads()], [1, 2]);
  assert.match(lost.bar(), /Сохранено/);
  // Nothing readable afterwards: «Повторить» reads first and sends nothing until the read works.
  const blind = await open({fail: n => n === 1 ? 'offline' : null, readable: n => n === 1 || n > 3});
  blind.step('g', 1);
  await blind.press('data-save');
  assert.match(blind.bar(), /Нет связи.*неизвестно.*Повторить/);
  await blind.press('data-save');
  assert.equal(blind.posts.length, 1, 'no read, no write');
  await blind.press('data-save');
  assert.equal(blind.posts.length, 2);
  assert.match(blind.bar(), /Сохранено/);

  // A write that was never stored is not claimed later: the refused address is dropped, the bar speaks of the number only.
  const dropped = await open({fail: n => n === 1 ? 'conflict' : null});
  dropped.type('url', 'https://guide.example.test/never.xml');
  await dropped.press('data-save');
  assert.match(dropped.node('#c-url').innerHTML, /Не сохранено/);
  dropped.type('url', ''); dropped.step('g', 1);
  await dropped.press('data-save');
  assert.match(dropped.bar(), /Сохранено.*следующей проверки/);
  assert.doesNotMatch(dropped.bar(), /адрес/);
  await dropped.press('data-undo');
  assert.deepEqual(dropped.posts.slice(2).map(p => p.key), ['reminder.gap_days']);

  // A refused number waits in its field, marked, beside the stored one.
  const refused = await open({fail: n => n === 1 ? 'conflict' : null});
  refused.step('g', 1);
  await refused.press('data-save');
  assert.equal(refused.node('#c-g').innerHTML, 'записано 14');
  assert.doesNotMatch(refused.bar(), /Показано то/);

  // «Отменить» after an unknown outcome reads first; without a read the doubt stays, with one the stored value is shown.
  const doubt = await open({fail: n => n === 1 ? 'lost' : null, readable: n => n === 1 || n > 3});
  doubt.step('g', 1);
  await doubt.press('data-save');
  doubt.step('g', -1);
  assert.match(doubt.bar(), /неизвестно/, 'an edit does not turn the doubt into «not saved»');
  await doubt.key('g', 'Escape');
  assert.equal(doubt.node('#c-g').innerHTML, 'не подтверждено');
  await doubt.press('data-cancel');
  assert.match(doubt.bar(), /неизвестно/);
  assert.equal(doubt.node('#c-g').innerHTML, 'не подтверждено');
  await doubt.press('data-cancel');
  await doubt.press('data-cancel');
  assert.deepEqual([doubt.bar(), doubt.node('#i-g').value, doubt.posts.length], ['', '15', 1]);

  // A new address whose answer was lost is «не подтверждено», also after a good re-read and after another edit; a confirmed reset counts as saved.
  const address = await open({fail: n => n === 1 ? 'lost' : null});
  address.type('url', 'https://guide.example.test/new.xml');
  await address.press('data-save');
  assert.equal(address.node('#c-url').innerHTML, 'Не подтверждено');
  address.step('g', 1);
  assert.equal(address.node('#c-url').innerHTML, 'Не подтверждено');
  const reset = await open({stored: {'epg.xml_url': 'https://old.example.test/a.xml'}, fail: n => n === 1 ? 'lost' : null});
  reset.reset('url');
  await reset.press('data-save');
  assert.match(reset.bar(), /Сохранено.*Исходный адрес вернётся.*Прежний адрес вернуть нельзя/);
  assert.equal(reset.posts.length, 1);

  // Emptying the draft by Escape or by stepping back forgets the failed save: a later undo takes back only the later save.
  for (const empty of [view => view.key('g', 'Escape'), view => view.step('g', -1)]) {
    const later = await open({fail: n => n === 2 ? 'conflict' : null});
    later.step('h', -1); later.step('g', 1);
    await later.press('data-save');
    await empty(later);
    assert.equal(later.bar(), '');
    later.step('a', 1);
    await later.press('data-save');
    await later.press('data-undo');
    assert.deepEqual(later.posts.slice(3).map(p => p.key), ['reminder.anticipated_gap_days']);
  }

  const other = await open({fail: (n, rows) => n === 1 ? (rows['epg.xml_url'] = {value: 'https://other.example.test/o.xml', revision: 1}, 'conflict') : null});
  other.type('url', 'https://guide.example.test/new.xml');
  await other.press('data-save'); await other.press('data-save');
  assert.match(other.bar(), /Прежний адрес вернуть нельзя/);
  assert.doesNotMatch(other.bar(), /data-undo/);

  // Escape takes back one field; Enter keeps the focus; a button at its limit hands the focus on.
  const keys = await open();
  keys.step('g', 1); keys.step('a', 1);
  await keys.key('g', 'Escape');
  assert.deepEqual([keys.node('#i-g').value, keys.node('#i-a').value], ['14', '4']);
  await keys.key('a', 'Enter');
  assert.equal(keys.focused(), '#i-a');
  keys.step('a', -1, 3);
  assert.equal(keys.focused(), '#inc-a');

  const custom = await open({stored: {'reminder.gap_days': 30}});
  custom.reset('g');
  assert.equal(custom.node('#i-g').value, '14');
  await custom.press('data-save');
  assert.deepEqual(custom.posts, [{key: 'reminder.gap_days', value: null, expectedRevision: 1}]);
}
// GET /api/admin/settings/values on the built Worker: owner only, verified in the Worker (a real RS256 Access token), and no secret or address in the answer.
{
  const TEAM = 'https://probe-team.cloudflareaccess.com', AUD = 'b2'.repeat(32), URL_ = 'https://iptv.example/api/admin/settings/values';
  const signing = await webcrypto.subtle.generateKey({name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'}, true, ['sign', 'verify']);
  const key = {...await webcrypto.subtle.exportKey('jwk', signing.publicKey), kid: 'kid-1', alg: 'RS256', use: 'sig'};
  served.fetch = async url => {assert.equal(String(url), TEAM + '/cdn-cgi/access/certs'); return Response.json({keys: [key]});};
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const jwt = async email => {
    const now = Math.floor(Date.now() / 1000), input = encode({alg: 'RS256', kid: 'kid-1', typ: 'JWT'}) + '.' + encode({aud: [AUD], email, exp: now + 300, iat: now, iss: TEAM, sub: 'identity'});
    return input + '.' + Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', signing.privateKey, new TextEncoder().encode(input))).toString('base64url');
  };
  const env = {BUCKET: {}, MCP_ACCESS_TEAM_DOMAIN: TEAM, ADMIN_ACCESS_AUD: AUD, ADMIN_OWNER_EMAIL: 'owner@example.test', TMDB_API_READ_ACCESS_TOKEN: 'tmdb-secret', MONITOR_TELEGRAM_BOT_TOKEN: 'bot-secret',
    MONITOR_TELEGRAM_CHAT_ID: 'chat-secret', EPG_XML_URL: 'https://epg.test/secret.xml', MONITOR_HEARTBEAT_URL: 'https://hb.test/secret', LETTERBOXD_USERNAME: 'some_login', MONITOR: 'on', MONITOR_TRANSPORT: 'telegram'};
  const read = async (token, extra = {}, method = 'GET') => {
    const response = await served.module.exports.fetch(new Request(URL_, {method, headers: token ? {'Cf-Access-Jwt-Assertion': token} : {}}), {...env, ...extra}, {waitUntil() {}});
    return {status: response.status, body: await response.json()};
  };
  const owner = await jwt('Owner@Example.test');
  assert.equal((await read(null)).status, 403);
  assert.equal((await read(await jwt('someone@example.test'))).status, 403);
  assert.equal((await read(owner, {ADMIN_OWNER_EMAIL: ''})).status, 503);
  assert.equal((await read(owner, {}, 'PUT')).status, 405);
  const answer = await read(owner);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.contract, 'admin-settings-values/1');
  assert.deepEqual(answer.body.set, {access: true, epgXmlUrl: true, tmdbToken: true, telegram: true, heartbeat: true});
  assert.equal(answer.body.letterboxdUsername, 'some_login');
  assert.deepEqual([answer.body.features.monitor, answer.body.features.monitorTransport, answer.body.features.archiveImport], ['on', 'telegram', 'off']);
  assert.deepEqual([answer.body.schedule.epg.hour, answer.body.schedule.letterboxd.length, answer.body.rules.findRating, answer.body.rules.gapDays], [17, 4, 4.5, 14]);
  assert.doesNotMatch(JSON.stringify(answer.body), /secret/);
}
console.log('admin settings page ok');
// An answer that is not a good one stays; only a good one gets the 8 s timer; the close button removes either.
for (const [body, fades] of [[{ok: true, outcome: 'started', text: 'Запущено.'}, true], [{ok: true, outcome: 'failed', text: 'Проход не удался.'}, false]]) {
  const timers = [];
  const view = run({background: {...pauses, runNow: {epg: {available: true}}}, answer: () => ({body}), timer: (work, ms) => timers.push(ms)});
  await settle();
  view.click('data-run', 'epg');
  view.press('#background-confirm-yes');
  await settle();
  assert.equal(view.node('#overview-status').textContent, body.text);
  assert.equal(timers.includes(8000), fades, body.outcome);
  view.press('#overview-notice-close');
  assert.equal(view.node('#overview-notice').hidden, true);
}
