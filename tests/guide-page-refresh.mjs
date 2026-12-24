// ADR 0288 (AIR-1044): a visible «Программа» reads its index again every 10 minutes, on the shipped public/guide-page.js with a controlled clock.
import fs from 'node:fs';
import assert from 'node:assert/strict';

const MINUTE = 60000;
let clock = 1_800_000_000_000, timers = [], serial = 0, reads = 0, hold = null;
Date.now = () => clock;
// A node that answers every lookup: the test observes reads, not markup.
const node = () => {
  const children = new Map();
  return {dataset: {}, style: {}, children: [], firstElementChild: null, textContent: '',
    querySelector(selector) {if (!children.has(selector)) children.set(selector, node()); return children.get(selector);},
    querySelectorAll: () => [], setAttribute() {}, removeAttribute() {}, addEventListener() {}, insertBefore() {}, contains: () => false, focus() {}};
};
const document = {hidden: false, activeElement: null, addEventListener() {}, createElement: () => ({content: {firstElementChild: node()}})};
const window = {scrollY: 0, innerHeight: 800, location: {pathname: '/guide', href: 'https://x.test/guide?channel=a'}, history: {state: null, replaceState() {}},
  addEventListener() {}, scrollTo() {}, scrollBy() {}};
const index = {state: 'complete', epoch: 'e', window: {fromMs: clock - 72 * 60 * MINUTE, toMs: clock + 168 * 60 * MINUTE}, facts: {}, categories: [],
  films: [], channels: [{channelId: 'a', name: 'A', shows: []}]};
let cardReads = 0, failIndex = false, failCards = false, painted = [];
const fetch = async url => {
  if (url === '/api/channel-favourites') return {ok: true, json: async () => ({contract: 'channel-favourites/1', items: []})};
  if (url.startsWith('/api/guide/cards')) {
    cardReads++;
    if (failCards) throw new Error('offline');
    return {ok: true, json: async () => ({epoch: 'e', films: {f: {filmId: 'f'}}})};
  }
  reads++;
  if (hold) await hold;
  if (failIndex) throw new Error('offline');
  return {ok: true, json: async () => index};
};
const set = (run, delay) => {timers.push({id: ++serial, at: clock + delay, run}); return serial;};
const clear = id => {timers = timers.filter(timer => timer.id !== id);};
const saved = new Map();
const storage = {getItem: key => saved.get(key) ?? null, setItem: (key, value) => {saved.set(key, value);}};
const GuidePage = new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'localStorage',
  fs.readFileSync('public/filters.js', 'utf8') + fs.readFileSync('public/guide-page.js', 'utf8') + '\nreturn GuidePage;')(window, document, fetch, set, clear, storage);
const flush = () => new Promise(resolve => setImmediate(resolve));
async function advance(ms) {
  const end = clock + ms;
  for (;;) {
    const next = timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!next) break;
    clock = next.at;
    clear(next.id);
    next.run();
    await flush();
  }
  clock = end;
}

const show = () => GuidePage.show(node(), {navigation: 'push', url: new URL(window.location.href), hooks: {card: () => ''}});
show();
await flush();
assert.equal(reads, 1);
await advance(9 * MINUTE);
assert.equal(reads, 1, 'not before 10 minutes');
await advance(2 * MINUTE);
assert.equal(reads, 2);
await advance(20 * MINUTE);
assert.equal(reads, 4, 'every 10 minutes');
// Hidden: nothing is read.
document.hidden = true;
await advance(30 * MINUTE);
assert.equal(reads, 4);
document.hidden = false;
await advance(2 * MINUTE);
assert.equal(reads, 5);
// A read still running is not doubled.
let release;
hold = new Promise(resolve => {release = resolve;});
await advance(40 * MINUTE);
assert.equal(reads, 6);
release();
hold = null;
await flush();
// Off the screen: nothing is read.
GuidePage.hide();
await advance(60 * MINUTE);
assert.equal(reads, 6);
// A failed re-read keeps the cards on screen and asks for them again later.
index.films = [['f', 90, 1, 0]];
index.channels[0].shows = [[clock / 1000, clock / 1000 + 5400, 0]];
index.facts = {watchlist: 'ok', watched: 'ok'};
const root = node(), card = data => {painted.push(data?.filmId ?? data?.state ?? null); return '';};
const open = navigation => GuidePage.show(root, {navigation, url: new URL(window.location.href), hooks: {card}});
open('load');
await flush();
await advance(MINUTE);
assert.equal(painted.at(-1), 'f');
for (const failing of [{index: true, cards: true}, {index: false, cards: true}]) {
  failIndex = failing.index;
  failCards = failing.cards;
  painted = [];
  await advance(10 * MINUTE);
  assert.deepEqual([...new Set(painted)], ['f'], 'a failed read never blanks a card');
}
failIndex = failCards = false;
const before = cardReads;
await advance(2 * MINUTE);
assert.ok(cardReads > before, 'the card is asked for again');
// Filters returned by the history entry become the stored choice.
saved.set('guide.filters', JSON.stringify({watchlist: 'no'}));
window.history.state = {guide: {view: null, filters: {watchlist: 'yes', watched: 'all'}}};
GuidePage.hide();
open('pop');
assert.equal(JSON.parse(saved.get('guide.filters')).watchlist, 'yes');
window.history.state = null;
GuidePage.hide();

// A channel without a show under the filters leaves the tree with its category; the selected channel stays.
saved.set('guide.filters', JSON.stringify({watchlist: 'yes'}));
saved.set('guide.categories', JSON.stringify({x: true, y: true}));
index.categories = [{key: 'x', name: 'Cat X', position: 0}, {key: 'y', name: 'Cat Y', position: 1}];
index.films = [['f', 90, 1, 0], ['g', 90, 0, 0]];
const shows = film => [[clock / 1000, clock / 1000 + 5400, film]];
index.channels = [{channelId: 'a', name: 'Selected', category: 'x', shows: shows(1)}, {channelId: 'b', name: 'Match', category: 'x', shows: shows(0)},
  {channelId: 'c', name: 'Empty', category: 'y', shows: shows(1)}];
const tree = node();
GuidePage.show(tree, {navigation: 'push', url: new URL(window.location.href), hooks: {card: () => ''}});
await advance(10 * MINUTE);// the index in memory is replaced by the periodic read
const drawn = tree.querySelector('.guide-channels').innerHTML;
for (const name of ['Selected', 'Match', 'Cat X']) assert.ok(drawn.includes(name), name);
for (const name of ['Empty', 'Cat Y']) assert.ok(!drawn.includes(name), name);
// The total is a header without a control, the selected channel's category is marked, and the channel is named above the feed.
assert.ok(drawn.startsWith('<div class="guide-all">') && !drawn.includes('data-guide-all'));
assert.ok(/class="guide-cat is-selected" data-guide-category="x"/.test(drawn));
assert.equal(tree.querySelector('.guide-channel-name').textContent, 'Selected');
// No internal id: nothing is named before the index, or for a channel the index cannot name.
const fresh = node();
GuidePage.show(fresh, {navigation: 'push', url: new URL('https://x.test/guide?channel=zz9'), hooks: {card: () => ''}});
await advance(10 * MINUTE);
assert.equal(fresh.querySelector('.guide-channel-name').textContent, '');
GuidePage.hide();

// A show that has started is in the archive (bright); one that has not is dimmed. The hourglass of «Скоро» stays until it ends.
const source = fs.readFileSync('public/app.js', 'utf8'), from = source.indexOf('function guideTimeColumn');
const column = new Function('availabilityLib', 'madridStamp', 'escapeHTML', 'soonMark', source.slice(from, source.indexOf('\n}\n', from) + 2) + '\nreturn guideTimeColumn;')(
  () => ({showPhase: (show, now) => ({phase: show.start > now ? 'future' : show.end > now ? 'on_air' : 'ended', end: show.end})}), () => '00:00', String, label => label);
const at = now => {const {kind, soon} = column({start: 1000, end: 3000}, null, now); return [kind, Boolean(soon)];};
assert.deepEqual([at(500), at(2000), at(4000)], [['is-future', true], ['is-live', true], ['is-past', false]]);
console.log('Guide page refresh: 10-minute read while visible, none while hidden or off screen, no overlap, failed reads, restored filters and archive state passed');
