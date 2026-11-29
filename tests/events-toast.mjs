// AIR-707: toast queue semantics (baseline, dedup, FIFO, independent timers, manual close) over fake timers and a recording DOM.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const src = fs.readFileSync('public/app.js', 'utf8');
const block = src.slice(src.indexOf('// AIR-707'), src.indexOf('async function loadEvents('));
const css = fs.readFileSync('public/styles.css', 'utf8');
assert.match(css, /\.toast-region\{position:fixed;top:12px;right:12px/);
assert.match(css, /prefers-reduced-motion:reduce\)\{\.toast\{animation:none/);

const timers = new Map(); let tid = 0, now = 0;
const region = {children: [], appendChild(n) {n.parentNode = region; region.children.push(n); return n;}, removeChild(n) {region.children.splice(region.children.indexOf(n), 1); n.parentNode = null;}, setAttribute() {}};
const ctx = {
  document: {getElementById: () => region, body: {}, createElement: () => ({attrs: {}, setAttribute(k, v) {this.attrs[k] = v;}, addEventListener(_, f) {this.click = f;}})},
  setTimeout: (f, ms) => {timers.set(++tid, {f, at: now + ms}); return tid;}, clearTimeout: id => timers.delete(id),
  escapeHTML: v => String(v).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c])),
  KNOWN_EVENT_TYPES: new Set(['epg', 'watchlist', 'ratings']), EVENT_STATUS_BADGES: {success: {label: 'Успех', icon: '✓'}},
  eventPresentationStatus: e => e.type === 'ratings' ? null : 'success',
};
vm.createContext(ctx);
vm.runInContext(block + '\nthis.api={noteEventsForToasts,toastQueue,toastActive};', ctx);
const {noteEventsForToasts: note, toastQueue, toastActive} = ctx.api;
const advance = ms => {now += ms; for (const [id, t] of [...timers]) if (t.at <= now) {timers.delete(id); t.f();}};
const ev = (id, at, type = 'epg') => ({id, at: new Date(at).toISOString(), type});
const ids = () => region.children.map(n => n.attrs['aria-label']);

note([ev('a', 1000), ev('b', 2000)], false);
assert.equal(region.children.length, 0, 'the initial archive is the baseline, never a toast');
note([ev('b', 2000), ev('a', 1000)], false);
assert.equal(region.children.length, 0, 'repeat refresh: no toast');
note([ev('old', 10)], true);
assert.equal(region.children.length, 0, 'older pages never toast');
note([ev('x', 5000, 'unknown'), {id: 7}, null], false);
assert.equal(region.children.length, 0, 'unknown/malformed ignored');
note([ev('c', 4000, 'watchlist'), ev('d', 3000, 'epg'), ev('a', 1000)], false);
assert.equal(region.children.length, 2);
assert.match(ids()[0], /Обновлён EPG/); assert.match(ids()[1], /watchlist/, 'oldest first, newest below');
note([ev('c', 4000, 'watchlist')], false);
assert.equal(region.children.length, 2, 'dedup by id, also after a loadedEvents reset');
advance(4000);
note([ev('e', 6000), ev('f', 6001), ev('g', 6002), ev('h', 6003)], false);
assert.equal(region.children.length, 4, 'at most four visible');
assert.equal(toastQueue.length, 2, 'the rest wait, none are dropped');
advance(6000);
assert.equal(region.children.length, 4, 'expired toasts make room for the queue, each with its own 10 s');
assert.equal(toastQueue.length, 0);
region.children[0].click();
assert.equal(region.children.length, 3, 'click closes only that toast');
advance(10000);
assert.equal(region.children.length, 0);
assert.equal(timers.size, 0, 'no timers left');
assert.equal(toastActive.size, 0);
note([ev('<b>', 9000, 'ratings')], false);
assert.equal(region.children.length, 1);
console.log('events-toast ok');
