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
assert.match(html, /Уведомления[\s\S]*id="settings-values"[\s\S]*id="settings-confirm"/);
assert.doesNotMatch(html, /fetch\(|\/api\/|Фоновые процессы|background-/);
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
// «Настройки» itself: two reads on open; a switch sends one write; an unconfirmed one is said, re-read and not resent; an unread answer is never shown as a value.
{
  const script = fs.readFileSync('public/admin-settings.js', 'utf8');
  const values = {contract: 'admin-settings-values/1', owner: '<owner>', set: {access: true, epgXmlUrl: true, tmdbToken: false, telegram: true, heartbeat: false}, letterboxdUsername: null,
    schedule: {epg: {hour: 17, minute: 0}, letterboxd: [{hour: 4, minute: 30}]}, rules: {findRating: 4.5, findHighRating: 4, gapDays: 14, anticipatedGapDays: 3},
    editable: {available: false, reason: 'schema_missing'},
    features: {monitor: 'on', monitorTransport: 'telegram', archiveImport: 'off', personNameCheck: 'off', localization: 'off'}, technical: {footerTimeoutMs: 10000}};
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
  assert.match(shown, /&lt;owner&gt;[\s\S]*Находка: оценка от[\s\S]*4,5[\s\S]*Пользователь Letterboxd[\s\S]*не задан[\s\S]*включены, Telegram/);
  // Before the migration nothing can be changed, and the page says so.
  assert.doesNotMatch(shown, /data-edit|data-reset/);
  assert.match(page.node('#settings-status').textContent, /база ещё не обновлена/);
  assert.doesNotMatch(page.node('#settings-notifications').innerHTML, /Люди/, 'person only when the server lists it');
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
// The owner's values: nothing is written before the confirmation that names the consequence; one write; a refusal and a lost answer are said, re-read and not resent.
{
  const script = fs.readFileSync('public/admin-settings.js', 'utf8');
  const item = (value, fallback, custom = false) => ({value, default: fallback, custom, revision: custom ? 2 : 0});
  const values = {contract: 'admin-settings-values/1', owner: 'o', set: {access: true, epgXmlUrl: true, tmdbToken: true, telegram: true, heartbeat: true}, letterboxdUsername: 'login',
    schedule: {epg: {hour: 17, minute: 0}, letterboxd: []}, rules: {findRating: 4.5, findHighRating: 4, gapDays: 20, anticipatedGapDays: 3},
    editable: {available: true, items: {'find.rating': item(4.5, 4.5), 'find.high_rating': item(4, 4), 'reminder.gap_days': item(20, 14, true), 'reminder.anticipated_gap_days': item(3, 3), 'epg.xml_url': {custom: false, revision: 0}}},
    features: {monitor: 'off', archiveImport: 'off', personNameCheck: 'off', localization: 'off'}, technical: {footerTimeoutMs: 10000}};
  const open = async (answer = {status: 200, body: {ok: true, outcome: 'applied', values}}) => {
    const nodes = {}, listeners = {}, posts = [];
    let reads = 0;
    const node = selector => nodes[selector] ||= {innerHTML: '', textContent: '', hidden: false, addEventListener(type, handler) {listeners[selector + ' ' + type] = handler;}, showModal() {this.open = true;}, close() {this.open = false;}, focus() {}};
    const fetch = async (path, init = {}) => {
      if (init.method === 'POST') {posts.push({path, headers: init.headers, body: JSON.parse(init.body)}); return new Response(answer.raw ?? JSON.stringify(answer.body), {status: answer.status});}
      if (path.endsWith('values')) reads++;
      return new Response(JSON.stringify(path.endsWith('values') ? values : {contract: 'notification-settings/1', settings: []}));
    };
    vm.runInContext(script, vm.createContext({document: {querySelector: node}, fetch, Response, URL}));
    await settle();
    const click = (name, value = '') => listeners['#settings-values click']({target: {closest: selector => selector === `[${name}]` ? {getAttribute: () => value} : null}});
    const submit = async (key, text) => {click('data-edit', key); listeners['#settings-values input']({target: {id: 'set-input', value: text}}); listeners['#settings-values submit']({preventDefault() {}}); await settle();};
    const press = async id => {await listeners[id + ' click'](); await settle();};
    return {node, posts, click, submit, press, reads: () => reads, html: () => node('#settings-values').innerHTML, asked: () => node('#settings-confirm-text').textContent};
  };
  const page = await open();
  assert.equal(page.html().match(/data-edit=/g).length, 5);
  assert.doesNotMatch(page.html(), /data-edit="letterboxd|<input/);
  assert.match(page.html(), /data-reset="reminder.gap_days"[^>]*>Вернуть 14</);
  await page.submit('find.rating', '4,3');
  assert.equal(page.posts.length, 0, 'asks first');
  assert.match(page.asked(), /Было 4,5, станет 4,3\. Находок станет больше, и несколько могут прийти сразу/);
  await page.press('#settings-confirm-no');
  await page.press('#settings-confirm-yes');
  assert.equal(page.posts.length, 0, 'cancelled');
  await page.submit('find.rating', '4,3');
  await page.press('#settings-confirm-yes');
  assert.deepEqual(page.posts.map(p => p.body), [{key: 'find.rating', value: 4.3, expectedRevision: 0}]);
  assert.equal(page.posts[0].headers['X-IPTV-Admin-Action'], 'owner_setting');
  assert.match(page.html(), /Сохранено/);
  await page.submit('epg.xml_url', 'http://guide.example.test/a.xml');
  assert.match(page.html(), /начинается с https:\/\//);
  assert.equal(page.node('#settings-confirm').open, false);
  await page.submit('epg.xml_url', 'https://guide.example.test/a.xml?token=1');
  assert.match(page.asked(), /будет читаться с guide\.example\.test\. Если новый файл заметно беднее/);
  await page.press('#settings-confirm-no');
  page.click('data-reset', 'reminder.gap_days');
  assert.match(page.asked(), /Было 20, станет 14\..*чаще/);
  await page.press('#settings-confirm-yes');
  assert.deepEqual(page.posts.at(-1).body, {key: 'reminder.gap_days', value: null, expectedRevision: 2});

  const clash = await open({status: 400, body: {error: 'conflicting_values', code: 'conflicting_values', other: 'find.high_rating', otherValue: 4}});
  await clash.submit('find.rating', '3.9');
  await clash.press('#settings-confirm-yes');
  assert.match(clash.html(), /Не меньше порога для уверенного прогноза: 4,0/);
  const lost = await open({status: 502, raw: 'bad gateway'});
  await lost.submit('reminder.gap_days', '13');
  assert.match(lost.html(), /Нужно целое число от 14 до 90/);
  assert.match(lost.html(), /не меньше 14/);
  await lost.submit('reminder.gap_days', '15');
  await lost.press('#settings-confirm-yes');
  assert.match(lost.html(), /не подтверждено/);
  assert.deepEqual([lost.posts.length, lost.reads()], [1, 2]);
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
