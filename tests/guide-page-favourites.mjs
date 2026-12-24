// ADR 0294 (AIR-1098): favourite channels on the shipped public/guide-page.js: the star, the «Избранное» category, the default channel and failures.
import fs from 'node:fs';
import assert from 'node:assert/strict';

const NOW = 1_800_000_000_000;
Date.now = () => NOW;
const source = fs.readFileSync('public/guide-page.js', 'utf8');
const flush = async () => {for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));};
// A node that answers every lookup and keeps its attributes and listeners.
const node = () => {
  const children = new Map(), attributes = new Map(), listeners = {};
  return {dataset: {}, style: {}, children: [], firstElementChild: null, textContent: '', attributes, listeners,
    querySelector(selector) {if (!children.has(selector)) children.set(selector, node()); return children.get(selector);},
    querySelectorAll: () => [], setAttribute: (name, value) => attributes.set(name, value), removeAttribute: name => attributes.delete(name),
    addEventListener: (name, run) => {listeners[name] = run;}, insertBefore() {}, contains: () => false, focus() {}};
};
const show = film => [[NOW / 1000, NOW / 1000 + 5400, film]];
const index = {state: 'complete', epoch: 'e', window: {fromMs: NOW - 72 * 3600000, toMs: NOW + 168 * 3600000}, facts: {watchlist: 'ok', watched: 'ok'},
  categories: [{key: 'x', name: 'Cat X', position: 0}], films: [['f', 90, 1, 0], ['g', 90, 0, 0]],
  channels: [{channelId: 'a', name: 'Alpha', category: 'x', shows: show(1)}, {channelId: 'b', name: 'Beta', category: 'x', shows: show(0)},
    {channelId: 'z', name: 'Zulu', category: 'x', shows: show(1)}]};

function page({href = 'https://x.test/guide', saved = {}} = {}) {
  const server = {ids: ['z'], list: null, fail: false, write: true, reads: 0, posts: [], hold: null};
  const store = new Map(Object.entries(saved)), documentListeners = {};
  const document = {hidden: false, activeElement: null, addEventListener: (name, run) => {documentListeners[name] = run;}, createElement: () => ({content: {firstElementChild: node()}})};
  const window = {scrollY: 0, innerHeight: 800, location: {pathname: '/guide', href}, history: {state: null, replaceState(state, title, url) {window.location.href = 'https://x.test' + url;}},
    addEventListener() {}, scrollTo() {}, scrollBy() {}};
  const fetch = async (url, options) => {
    if (url.startsWith('/api/guide/cards')) return {ok: true, json: async () => ({epoch: 'e', films: {}})};
    if (url.startsWith('/api/guide/index')) return {ok: true, json: async () => index};
    if (options?.method === 'POST') {
      const body = JSON.parse(options.body);
      server.posts.push(body);
      if (server.write) server.ids = body.favourite ? [...server.ids, body.channelId] : server.ids.filter(id => id !== body.channelId);
      return {ok: server.write, json: async () => ({})};
    }
    server.reads++;
    if (server.hold) await server.hold;
    if (server.fail) return {ok: false, status: 503, json: async () => ({state: 'unavailable'})};
    return {ok: true, json: async () => server.list || {contract: 'channel-favourites/1', items: server.ids.map(channelId => ({channelId, addedAt: '2026-12-24T00:00:00Z'}))}};
  };
  const guide = new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'localStorage', source + '\nreturn GuidePage;')(
    window, document, fetch, () => 1, () => {}, {getItem: key => store.get(key) ?? null, setItem: (key, value) => {store.set(key, value);}});
  const root = node(), find = root.querySelector;
  // Until the screen is mounted it has no feed, so mount() runs and registers the click and search listeners.
  root.querySelector = selector => selector === '.guide-feed' && !root.innerHTML ? null : find(selector);
  const open = () => guide.show(root, {navigation: 'push', url: new URL(window.location.href), hooks: {card: () => '', select() {}}});
  const press = (selector, element = {}) => root.listeners.click({button: 0, preventDefault() {}, target: {closest: asked => asked === selector ? element : null}});
  return {server, store, window, document, documentListeners, root, open,
    tree: () => root.querySelector('.guide-channels').innerHTML, star: () => root.querySelector('.guide-star'), note: () => root.querySelector('.guide-star-note'),
    heading: () => root.querySelector('.guide-channel-name').textContent,
    star_press: () => press('[data-guide-favourite]'),
    search: value => root.querySelector('.guide-search').listeners.input({target: {value}}),
    filter: (name, value) => press('[data-guide-filter] button', {value, closest: () => ({dataset: {guideFilter: name}})})};
}
const favouriteGroup = tree => /<div class="guide-group"><button[^>]*data-guide-category="@favourites".*?<\/div><\/div>/.exec(tree)?.[0] || '';

// The default waits for the favourites; then the first listed favourite opens, and both rows and headers are marked.
{
  const p = page();
  let release;
  p.server.hold = new Promise(resolve => {release = resolve;});
  p.open();
  await flush();
  assert.equal(p.heading(), '', 'no channel is chosen before the favourites answer');
  assert.equal(p.store.get('guide.channel'), undefined);
  assert.equal(p.star().hidden, true);
  release();
  await flush();
  assert.equal(p.heading(), 'Zulu');
  assert.equal(p.store.get('guide.channel'), 'z');
  const tree = p.tree(), group = favouriteGroup(tree);
  assert.ok(tree.indexOf('@favourites') < tree.indexOf('data-guide-category="x"'), 'first in the tree');
  assert.ok(group.includes('aria-expanded="true"') && group.includes('class="guide-cat is-selected"') && group.includes('data-guide-in="favourites" aria-pressed="true"'));
  assert.ok(/class="guide-cat is-selected" data-guide-category="x"/.test(tree));
  assert.equal(tree.match(/data-guide-channel="z"[^>]*aria-pressed="true"/g).length, 2);
  assert.ok(/guide-all"><span>Все каналы<\/span><span class="guide-count">3</.test(tree), 'each show once');
  assert.ok(!tree.includes('data-guide-favourite'), 'no star in the tree');
  assert.deepEqual([p.star().textContent, p.star().attributes.get('aria-pressed'), p.star().attributes.get('aria-disabled')], ['★', 'true', 'false']);
}
// The remembered channel wins while the index lists it; names order the category, search narrows it, empty favourites are not listed.
{
  const p = page({saved: {'guide.channel': 'a'}});
  p.server.ids = ['z', 'b'];
  p.open();
  await flush();
  assert.equal(p.heading(), 'Alpha');
  let group = favouriteGroup(p.tree());
  assert.ok(group.indexOf('Beta') < group.indexOf('Zulu') && !group.includes('Alpha') && !group.includes('is-selected'));
  p.search('zu');
  group = favouriteGroup(p.tree());
  assert.ok(group.includes('Zulu') && !group.includes('Beta'));
  p.search('');
  // Under «В Watchlist» only Beta has a show: Zulu leaves the category and keeps its membership.
  p.filter('watchlist', 'yes');
  group = favouriteGroup(p.tree());
  assert.ok(group.includes('Beta') && !group.includes('Zulu'));
  assert.deepEqual(p.server.posts, []);
}
// Without a listed favourite the first channel of the first category opens; an empty category is hidden.
{
  const p = page({saved: {'guide.channel': 'gone'}});
  p.server.ids = ['old'];
  p.open();
  await flush();
  assert.equal(p.heading(), 'Alpha');
  assert.equal(favouriteGroup(p.tree()), '');
}
// Add and remove by the star: the exact body, then a re-read; the tab return reads again.
{
  const p = page({href: 'https://x.test/guide?channel=a'});
  p.open();
  await flush();
  assert.equal(p.star().textContent, '☆');
  const reads = p.server.reads;
  p.star_press();
  await flush();
  assert.deepEqual(p.server.posts, [{channelId: 'a', favourite: true}]);
  assert.equal(p.server.reads, reads + 1);
  assert.ok(favouriteGroup(p.tree()).includes('Alpha'));
  p.star_press();
  await flush();
  assert.deepEqual(p.server.posts[1], {channelId: 'a', favourite: false});
  assert.ok(!favouriteGroup(p.tree()).includes('Alpha'));
  p.server.ids = ['a'];
  p.documentListeners.visibilitychange();
  await flush();
  assert.equal(p.star().textContent, '★');
  // A refused write restores the state, says so and can be retried.
  p.server.write = false;
  p.star_press();
  await flush();
  assert.equal(p.star().textContent, '★');
  assert.match(p.note().textContent, /Не удалось сохранить/);
  p.server.write = true;
  p.star_press();
  await flush();
  assert.deepEqual([p.star().textContent, p.note().hidden], ['☆', true]);
}
// An unreadable list (a refusal, another contract) is never «not a favourite»: no category, a disabled star with the reason, the rest works.
for (const broken of [{fail: true}, {list: {contract: 'other', items: []}}]) {
  const p = page();
  Object.assign(p.server, broken);
  p.open();
  await flush();
  assert.equal(p.heading(), 'Alpha', 'a failed read does not hold the default');
  assert.ok(!p.tree().includes('@favourites'));
  assert.deepEqual([p.star().attributes.get('aria-disabled'), p.star().attributes.has('aria-pressed'), p.star().title], ['true', false, 'Избранное сейчас недоступно']);
  assert.equal(p.note().textContent, 'Избранное сейчас недоступно');
  p.star_press();
  await flush();
  assert.deepEqual(p.server.posts, []);
}
// A favourite the guide no longer names can still be removed by its permanent link.
{
  const p = page({href: 'https://x.test/guide?channel=old'});
  p.server.ids = ['old'];
  p.open();
  await flush();
  assert.deepEqual([p.heading(), p.star().hidden, p.star().textContent], ['', false, '★']);
}
console.log('Guide favourites: star, category, default channel, filters, search, writes and failures passed');
