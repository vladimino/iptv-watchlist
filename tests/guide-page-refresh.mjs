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
    querySelectorAll: () => [], setAttribute() {}, addEventListener() {}, insertBefore() {}, contains: () => false, focus() {}};
};
const document = {hidden: false, activeElement: null, addEventListener() {}, createElement: () => ({content: {firstElementChild: node()}})};
const window = {scrollY: 0, innerHeight: 800, location: {pathname: '/guide', href: 'https://x.test/guide?channel=a'}, history: {state: null, replaceState() {}},
  addEventListener() {}, scrollTo() {}, scrollBy() {}};
const index = {state: 'complete', epoch: 'e', window: {fromMs: clock - 72 * 60 * MINUTE, toMs: clock + 168 * 60 * MINUTE}, facts: {}, categories: [],
  films: [], channels: [{channelId: 'a', name: 'A', shows: []}]};
const fetch = async () => {
  reads++;
  if (hold) await hold;
  return {ok: true, json: async () => index};
};
const set = (run, delay) => {timers.push({id: ++serial, at: clock + delay, run}); return serial;};
const clear = id => {timers = timers.filter(timer => timer.id !== id);};
const storage = {getItem: () => null, setItem() {}};
const GuidePage = new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'localStorage',
  fs.readFileSync('public/guide-page.js', 'utf8') + '\nreturn GuidePage;')(window, document, fetch, set, clear, storage);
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
console.log('Guide page refresh: 10-minute read while visible, none while hidden or off screen, no overlap passed');
