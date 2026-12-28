// AIR-562: the /admin/channels page boundary. The served bundle carries the pure parser, the client and the page script; the page reaches the API only through
// the client, sends only normalized entries, never touches EPG / Discovery / TMDB / R2, and writes only after an explicit confirmation.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {bundleAdmin} from '../src/admin/bundle.js';
import {scoped} from '../scripts/bundle-scope.mjs';
import {workerBundle} from './worker-bundle.mjs';

const html = fs.readFileSync('public/admin-channels.html', 'utf8');
const page = fs.readFileSync('public/admin-channels.js', 'utf8');
const client = fs.readFileSync('src/admin/channels-client.js', 'utf8');
const build = fs.readFileSync('build.mjs', 'utf8');
const css = fs.readFileSync('public/admin.css', 'utf8');
const bundle = bundleAdmin([scoped('src/domain/epg-channel-admin.js', 'EpgChannelAdmin'), client, page]);

for (const id of ['channels-loading', 'channels-message', 'channels-import', 'channels-file', 'channels-parsed', 'channels-preview', 'channels-list-section', 'channels-filters', 'channels-q', 'channels-category', 'channels-policy', 'channels-unclassified', 'channels-unlisted', 'channels-all', 'channels-items', 'channels-more', 'channels-bulk', 'channels-sort']) assert.match(html, new RegExp(`id="${id}"`), id);
assert.match(html, /<a href="\/admin\/channels" aria-current="page" data-return-carry>Каналы<\/a>/);
assert.match(html, /<script src="\/admin-channels\.js"><\/script>/);
assert.match(html, /href="\/filters\.css"/, 'the shared filter controls');
assert.doesNotMatch(html + page, /admin-refresh|admin-more|limbo-field|admin-intro/, 'no old admin controls and no explanatory paragraph');
assert.doesNotMatch(page, /publishedFilmShows|lastStartMs/, 'no showings or broadcast facts on the page');
{
 const Admin = await import('../src/domain/epg-channel-admin.js');
 const on = Admin.activationView({state: 'active'});
 assert.equal(on.mode, 'on'); assert.match(on.saved, /следующего обновления программы/);
 for (const bad of [undefined, null, {}, {state: 'weird'}, {state: 'not_active'}, 'active', 7]) {
  const view = Admin.activationView(bad);
  assert.equal(view.mode, 'unknown', String(JSON.stringify(bad)) + ' is unknown'); assert.match(view.saved, /неизвестно/);
 }
 assert.match(page, /channelsSavedClause\(\)[\s\S]*channelsSavedClause\(\)/, 'both the save and the import receipt use the activation clause');
}
assert.doesNotMatch(html, /fetch\(|\/api\//);
assert.match(build, /assets\['\/admin\/channels'\]/);
assert.match(build, /assets\['\/admin-channels\.js'\]/);
assert.match(build, /fs\.readFileSync\('src\/admin\/channels\.js','utf8'\)/, 'the Worker bundle carries the route');

// Static boundary of what the browser can do.
assert.doesNotMatch(page, /\bfetch\(/, 'the page reaches the API only through the client');
assert.doesNotMatch(bundle, /Authorization|Bearer|api\.themoviedb\.org|TMDB_|\/api\/sync|\/api\/enrichment|\/mcp|resolver-lease|localStorage|sessionStorage|XMLHttpRequest|sendBeacon|\.url\b/, 'no token, no other route, no storage, no stream URL field');
assert.equal((client.match(/method:'POST'/g) || []).length, 1, 'one POST call site');
assert.deepEqual([...client.matchAll(/postChannels\('([^']+)'/g)].map(m => m[1]).sort(), ['/bulk', '/bulk-preview', '/category', '/import', '/override', '/preview']);
assert.match(client, /CHANNELS_API='\/api\/admin\/channels'/);
assert.match(client, /'X-IPTV-Admin-Action':CHANNELS_ACTION_HEADER/);
for (const call of ['commitChannelImport', 'saveChannelOverride', 'saveChannelCategory', 'saveChannelBulk']) assert.match(client, new RegExp(call + '=.*confirm:true'), call + ' always sends the explicit confirmation');
assert.doesNotMatch(client, /previewChannelImport=.*confirm/, 'a preview needs no confirmation and writes nothing');
// The import payload is built from normalized fields only.
assert.match(client, /groups:submission\.groups,entries:submission\.entries/);
assert.doesNotMatch(client + page, /rawPlaylist|rawText/, 'the raw playlist is never put in a request');
// The commit button exists only after a preview, and a bulk write only after a preview that would change something.
assert.match(page, /answer\.unchanged \? '' : '<button type="button" id="channels-commit-btn"/);
assert.match(page, /p\.writes \? '<button type="button" class="pc-button" data-bulk-apply>/);
// A partial or damaged playlist can never be imported: the page asks the pure module and returns before the preview button exists.
assert.match(page, /EpgChannelAdmin\.importBlockers\(parsed\)/);
assert.match(page, /if \(blockers\.length\) \{[\s\S]*?return;\n  \}[\s\S]*id="channels-preview-btn"/, 'the preview button exists only when nothing blocks');
assert.doesNotMatch(page, /missingId|orphan\b.*warn|Предупреждения/, 'a dropped entry is no longer a mere warning');
assert.match(page, /channelsListHtml\([^\n]*t\.conflicts, it\.conflicts/, 'the preview lists what differs from the owner decisions');
// A change on this page sends the stored note of that decision back, so it is not erased.
assert.match(page, /note: value \? row\.overrideNote : null/);
assert.match(page, /note: value \? row\.ownerCategoryNote : null/);
// Two reads in the page: the list, and the read back of one channel after a save whose answer was lost.
assert.equal((page.match(/\bgetChannels\(/g) || []).length, 2);
assert.match(page, /channelsInit\(\);\s*$/);
assert.match(css, /\.ch-groups label\{grid-template-columns:minmax\(0,1fr\)\}/, 'a mobile layout exists');

// Behaviour: the served script against a fake DOM and a fake API. A write whose answer is a platform 5xx or an unreadable 2xx is UNKNOWN: it is read back,
// «Ничего не изменено» is never claimed and the page never stays busy.
{
 const store = {revision: 1, policy: {a: null, b: null}, category: {a: null, b: null}, plan: 'old'};
 let fault = null, checkBroken = false, hold = null;
 const json = body => new Response(JSON.stringify(body), {status: 200});
 const row = id => ({channelId: id, name: id, listed: true, category: null, ownerCategory: store.category[id] ? {key: store.category[id], name: 'K'} : null, overridePolicy: store.policy[id], overrideNote: null, ownerCategoryNote: null, effective: {policy: store.policy[id] || 'known_only'}});
 const commit = (path, body) => {
  store.revision += 1;
  if (path === '/override') store.policy[body.channelId] = body.policy;
  if (path === '/category') store.category[body.channelId] = body.categoryKey;
  if (path === '/bulk') for (const id of body.channelIds) store.policy[id] = body.policy;
  if (path === '/import') store.plan = 'new';
 };
 const fetch = async (url, init) => {
  const [path, query] = url.replace('/api/admin/channels', '').split('?');
  if (init.method !== 'POST') {
   const q = new URLSearchParams(query).get('q');
   const channels = ['a', 'b'].filter(id => !q || id === q).map(row);
   return json({available: true, revision: store.revision, channels, ids: channels.map(c => c.channelId), categories: [], totals: {channels: 2, unlisted: 0, byPolicy: {}}, page: {next: null}, activation: {state: 'active'}});
  }
  const body = JSON.parse(init.body);
  if (path === '/bulk-preview') {
   if (hold) await hold;
   if (checkBroken) return new Response('<html>', {status: 200});
   return json({revision: store.revision, preview: {selected: body.channelIds.length, writes: body.channelIds.filter(id => store.policy[id] !== body.policy).length, changes: 1, pinned: 0}});
  }
  if (path === '/preview') return checkBroken ? new Response('error code: 1102', {status: 503}) : json({revision: store.revision, unchanged: store.plan === 'new', preview: {totals: {}, items: {}, categories: {added: [], policyChanged: [], removed: []}}});
  if (fault.commits) commit(path, body);
  return new Response(fault.body, {status: fault.status});
 };
 const nodes = new Map();
 const node = selector => {
  if (!nodes.has(selector)) nodes.set(selector, {value: '', innerHTML: '', textContent: '', options: [], on: {}, addEventListener(type, fn) {this.on[type] = fn;}, setAttribute() {}, focus() {}});
  return nodes.get(selector);
 };
 const context = vm.createContext({document: {querySelector: node}, fetch, crypto, TextEncoder, URLSearchParams, setTimeout, clearTimeout});
 vm.runInContext(bundle, context);
 const run = code => vm.runInContext(code, context);
 const settle = () => new Promise(resolve => setTimeout(resolve, 10));
 const message = () => node('#channels-message').textContent;
 const done = expected => {
  assert.match(message(), expected);
  assert.doesNotMatch(message(), /Ничего не изменено|Не получилось/);
  assert.equal(run('channelsState.busy'), false, 'the page is usable again');
 };
 await settle();
 const faults = [{status: 503, body: 'error code: 1102'}, {status: 500, body: '{"oops":1}'}, {status: 524, body: ''}, {status: 200, body: '<html>'}];
 for (const answer of faults) for (const commits of [true, false]) {
  const seen = commits ? /^(Сохранено|Плейлист загружен)/ : /изменения в базе не видно/;
  fault = {...answer, commits};
  for (const [kind, value] of [['policy', 'deny_all'], ['category', 'kino']]) {
   store.policy.a = null; store.category.a = null;
   await run(`channelsSave('a', '${kind}', '${value}')`);
   done(seen);
  }
  store.policy.a = store.policy.b = null;
  await run("channelsState.selected = new Set(['a', 'b']); channelsBulkPreview('discover')");
  await run('channelsBulkApply({})');
  done(seen);
  store.plan = 'old';
  await run(`channelsState.submission = {groups: [], entries: []}; channelsState.preview = {revision: ${store.revision}}; channelsCommit({})`);
  await settle();
  done(seen);
 }
 // The read back fails too: say that nobody knows.
 fault = {status: 503, body: '', commits: true};
 store.policy.a = store.policy.b = null;
 await run("channelsState.selected = new Set(['a', 'b']); channelsBulkPreview('discover')");
 checkBroken = true;
 await run('channelsBulkApply({})');
 done(/^Неизвестно, сохранилось ли/);
 store.plan = 'old';
 await run('channelsState.preview = {revision: 1}; channelsCommit({})');
 done(/^Неизвестно, сохранилось ли/);
 checkBroken = false;
 // While a new filter is loading (or still being typed), nothing of the old list can be selected.
 node('#channels-q').on.input();
 node('#channels-all').on.change({target: {checked: true}});
 assert.equal(run('channelsState.selected.size'), 0, 'select all names no channel of the previous filter');
 await new Promise(resolve => setTimeout(resolve, 300));
 node('#channels-all').on.change({target: {checked: true}});
 assert.equal(run('channelsState.selected.size'), 2);
 // A preview still in flight when the filter changes is dropped.
 let release; hold = new Promise(resolve => {release = resolve;});
 const late = run("channelsBulkPreview('deny_all')");
 run('channelsRefilter()'); release(); await late; await settle();
 assert.equal(run('channelsState.bulk'), null);
 assert.equal(run('channelsState.busy'), false);
}

// The link from «Обзор»: the page opens on the unclassified queue, the chip is pressed, «select all» names only that list, and clearing it drops the parameter.
{
 const asked = [], urls = [], posted = [];
 const nodes = new Map();
 const node = selector => {
  if (!nodes.has(selector)) nodes.set(selector, {value: '', innerHTML: '', textContent: '', options: [], on: {}, attrs: {}, addEventListener(type, fn) {this.on[type] = fn;}, setAttribute(name, value) {this.attrs[name] = value;}, focus() {}});
  return nodes.get(selector);
 };
 const fetch = async (url, init) => {
  if (init.method === 'POST') { posted.push(JSON.parse(init.body)); return new Response(JSON.stringify({revision: 1, preview: {selected: 1, writes: 1, changes: 1, pinned: 0}})); }
  const params = new URLSearchParams(url.split('?')[1]);
  asked.push(params.get('queue'));
  const ids = params.get('queue') === 'unclassified' ? ['b'] : ['a', 'b'];
  return new Response(JSON.stringify({available: true, revision: 1, channels: [], ids, categories: [], totals: {channels: 2, unclassified: 1, unlisted: 0, byPolicy: {}}, page: {next: null}}));
 };
 const window = {location: {href: 'https://admin.test/admin/channels?queue=unclassified&return=%2F', search: '?queue=unclassified&return=%2F'}, history: {state: null, replaceState: (state, title, url) => urls.push(url)}};
 const context = vm.createContext({document: {querySelector: node}, window, fetch, crypto, TextEncoder, URL, URLSearchParams, setTimeout, clearTimeout});
 vm.runInContext(bundle, context);
 const run = code => vm.runInContext(code, context);
 const settle = () => new Promise(resolve => setTimeout(resolve, 10));
 const chip = node('#channels-unclassified');
 await settle();
 assert.deepEqual(asked, ['unclassified']);
 assert.equal(chip.attrs['aria-pressed'], 'true'); assert.equal(chip.hidden, false); assert.match(chip.innerHTML, /✕/);
 node('#channels-all').on.change({target: {checked: true}});
 await run("channelsBulkPreview('discover')");
 assert.deepEqual(posted[0].channelIds, ['b'], 'bulk acts on the filtered list only');
 chip.on.click();
 assert.equal(run('channelsState.selected.size'), 0, 'clearing the filter drops the selection');
 await settle();
 assert.equal(asked.at(-1), null);
 assert.deepEqual(urls, ['/admin/channels?return=%2F']);
 assert.equal(chip.attrs['aria-pressed'], 'false'); assert.doesNotMatch(chip.innerHTML, /✕/);
}

// A preview must not outlive the list it was made for: a channel classified elsewhere leaves the queue, and a reload that fails or is overtaken proves nothing.
for (const scenario of ['pruned', 'failed', 'overtaken', 'same']) {
 const posted = [], nodes = new Map();
 let revision = 1, queue = ['b', 'c'], broken = false, hold = null;
 const node = selector => {
  if (!nodes.has(selector)) nodes.set(selector, {value: '', innerHTML: '', textContent: '', options: [], on: {}, addEventListener(type, fn) {this.on[type] = fn;}, setAttribute() {}, focus() {}});
  return nodes.get(selector);
 };
 const fetch = async (url, init) => {
  if (init.method === 'POST') {
   posted.push([url.split('/').pop(), JSON.parse(init.body).channelIds]);
   revision = 2;
   if (scenario === 'pruned') queue = ['c'];
   if (scenario === 'failed') broken = true;
   return new Response(JSON.stringify({revision, preview: {selected: 2, writes: 2, changes: 2, pinned: 0}}));
  }
  if (broken) return new Response('<html>', {status: 503});
  const answer = JSON.stringify({available: true, revision, channels: [], ids: queue, categories: [], totals: {channels: 3, unclassified: queue.length, unlisted: 0, byPolicy: {}}, page: {next: null}});
  if (hold) await hold;
  return new Response(answer);
 };
 const window = {location: {href: 'https://admin.test/admin/channels?queue=unclassified', search: '?queue=unclassified'}};
 const context = vm.createContext({document: {querySelector: node}, window, fetch, crypto, TextEncoder, URL, URLSearchParams, setTimeout, clearTimeout});
 vm.runInContext(bundle, context);
 const run = code => vm.runInContext(code, context);
 const settle = () => new Promise(resolve => setTimeout(resolve, 10));
 await settle();
 node('#channels-all').on.change({target: {checked: true}});
 let release;
 if (scenario === 'overtaken') hold = new Promise(resolve => {release = resolve;});
 const preview = run("channelsBulkPreview('discover')");
 if (scenario === 'overtaken') { await settle(); hold = null; await run('channelsLoad({append: true})'); release(); }
 await preview;
 if (scenario === 'same') assert.deepEqual([...run('channelsState.bulk.channelIds')], ['b', 'c'], 'a new revision with the same selection keeps the preview');
 else {
  assert.equal(run('channelsState.bulk'), null, scenario + ': nothing left to apply');
  assert.doesNotMatch(node('#channels-bulk').innerHTML, /data-bulk-apply/, scenario);
  assert.match(node('#channels-message').textContent, /список изменился/, scenario);
  await run('channelsBulkApply({})');
  assert.deepEqual(posted.map(([path]) => path), ['bulk-preview'], scenario + ': no bulk write');
 }
 if (scenario === 'pruned') assert.deepEqual(run('[...channelsState.selected].join()'), 'c');
 assert.equal(run('channelsState.busy'), false);
}

// The order: asked from the server, headings between groups with the counts of the whole filtered list; changing it keeps the selection and the loaded rows.
{
 const asked = [], nodes = new Map();
 const node = selector => {
  if (!nodes.has(selector)) nodes.set(selector, {value: '', innerHTML: '', textContent: '', options: [], on: {}, addEventListener(type, fn) {this.on[type] = fn;}, setAttribute() {}, focus() {}, querySelectorAll: () => []});
  return nodes.get(selector);
 };
 const row = (channelId, group, owner) => ({channelId, name: channelId, listed: true, category: group && {key: group.toLowerCase(), name: group}, ownerCategory: owner ? {key: owner.toLowerCase(), name: owner} : null, overridePolicy: null, effective: {policy: 'known_only'}});
 const channels = [row('a', '1. Federal/Федеральные'), row('b', '1. Federal/Федеральные', '3. Movies/Кино'), row('c', null)];
 const fetch = async url => {
  const sort = new URLSearchParams(url.split('?')[1]).get('sort');
  asked.push(sort);
  const groups = sort === 'category' ? [{key: '1. federal/федеральные', total: 68}, {key: '3. movies/кино', total: 1}, {key: '', total: 41}] : [];
  return new Response(JSON.stringify({available: true, revision: 1, sort, groups, channels, ids: ['a', 'b', 'c'], categories: [], totals: {channels: 3, unclassified: 0, unlisted: 0, byPolicy: {}}, page: {next: null}}));
 };
 const context = vm.createContext({document: {querySelector: node}, fetch, crypto, TextEncoder, URLSearchParams, setTimeout, clearTimeout});
 vm.runInContext(bundle, context);
 const run = code => vm.runInContext(code, context);
 const settle = () => new Promise(resolve => setTimeout(resolve, 10));
 const list = () => node('#channels-items').innerHTML;
 await settle();
 assert.doesNotMatch(list(), /ch-group/, 'no headings in the alphabetical list');
 assert.match(list(), /<span class="ch-cat">Федеральные<\/span>/);
 assert.match(list(), /<span class="ch-cat">Кино<\/span>/, 'the owner category wins');
 assert.match(list(), /<span class="ch-cat is-none">Без категории<\/span>/);
 node('#channels-all').on.change({target: {checked: true}});
 node('#channels-sort').on.click({target: {closest: () => ({dataset: {sort: 'category'}})}});
 assert.equal(run('channelsState.pending'), true);
 await settle();
 assert.deepEqual(asked, ['name', 'category']);
 assert.equal(run('channelsState.selected.size'), 3, 'another order keeps the selection');
 assert.deepEqual([...list().matchAll(/<h2>([^<]+)<small>(\d+)/g)].map(m => m[1] + ' ' + m[2]), ['Федеральные 68', 'Кино 1', 'Без категории 41']);
 assert.equal(node('#channels-items').className, 'pl-list ch-list sort-category');
}

// A second page of another revision restarts the list; the open channel is loaded wherever it sorts; twin short labels stay full.
{
 const nodes = new Map(), asked = [];
 const node = selector => {
  if (!nodes.has(selector)) nodes.set(selector, {value: '', innerHTML: '', textContent: '', options: [], on: {}, addEventListener(type, fn) {this.on[type] = fn;}, setAttribute() {}, focus() {}, querySelectorAll: () => []});
  return nodes.get(selector);
 };
 let revision = 1, all = Array.from({length: 250}, (_, n) => 'c' + n);
 const categories = [{key: 'a/кино', name: 'A/Кино'}, {key: 'b/кино', name: 'B/Кино'}];
 const fetch = async url => {
  const q = new URLSearchParams(url.split('?')[1]), offset = Number(q.get('offset')), limit = Number(q.get('limit'));
  asked.push([offset, limit]);
  const channels = all.slice(offset, offset + limit).map(id => ({channelId: id, name: id, listed: true, category: categories[0], ownerCategory: null, overridePolicy: null, effective: {policy: 'known_only'}}));
  return new Response(JSON.stringify({available: true, revision, sort: q.get('sort'), groups: [], channels, ids: all, categories, totals: {channels: 250, unclassified: 0, unlisted: 0, byPolicy: {}}, page: {next: offset + limit < all.length ? offset + limit : null}}));
 };
 const context = vm.createContext({document: {querySelector: node}, fetch, crypto, TextEncoder, URLSearchParams, setTimeout, clearTimeout});
 vm.runInContext(bundle, context);
 const run = code => vm.runInContext(code, context);
 await new Promise(resolve => setTimeout(resolve, 10));
 assert.match(node('#channels-items').innerHTML, /<span class="ch-cat">A\/Кино<\/span>/);
 revision = 2; all = [...all].reverse(); asked.length = 0;
 await run('channelsLoad({append: true})');
 assert.deepEqual(asked, [[100, 100], [0, 200]]);
 assert.equal(run('new Set(channelsState.items.map(i => i.channelId)).size'), 200);
 assert.equal(run('channelsState.items[0].channelId'), 'c249');
 run("channelsState.open = 'c3'"); asked.length = 0;
 await run('channelsLoad({keep: 100})');
 assert.ok(run("channelsState.items.some(i => i.channelId === 'c3')"), 'the open channel is loaded');
}

// The served page is the one built from these files.
const WB=workerBundle();
const served = fs.readFileSync(WB.index, 'utf8');
assert.ok(served.includes('adminChannelsRoute') && served.includes('/api/admin/channels/'), 'the Worker serves the route');
assert.ok(served.includes('/admin-channels.js'), 'the Worker serves the page script');
console.log('Channel admin page: bundled, API only through the client, normalized entries only, explicit confirmation, no EPG/Discovery/TMDB/R2 route.');
