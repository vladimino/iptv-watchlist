// AIR-717 review: a 400 on a bucket cursor must not abort the filter search that is fetching it,
// must not drop a toast gap before the replacement page is proven, and must keep both streams moving.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const app = scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/app.js', 'utf8').replace(/init\(\);\s*$/, '');
function harness() {
  const requests = [];
  let script = [], responder = null;
  const list = {innerHTML: ''};
  const toasts = {children: [], appendChild(node) {node.parentNode = toasts; toasts.children.push(node); return node;}, removeChild(node) {toasts.children.splice(toasts.children.indexOf(node), 1);}};
  const live = vm.createContext({
    URL, URLSearchParams, Set, Map, Date, Intl, AbortController, setTimeout, clearTimeout,
    document: {
      querySelector(sel) {return sel === '#activity-list' ? list : sel === '#activity-status' ? {textContent: ''} : sel === '.activity-scroll' ? {scrollTop: 0, querySelector() {return null;}, querySelectorAll: () => [], setAttribute() {}, removeAttribute() {}} : null;},
      querySelectorAll: () => [],
      getElementById: () => toasts,
      createElement: () => ({setAttribute() {}, addEventListener() {}, innerHTML: ''}),
      body: {appendChild() {}}
    },
    window: {location: {href: 'http://x/', search: ''}, addEventListener() {}}
  });
  live.fetch = async (url, options = {}) => {
    requests.push(String(url) + (options.signal?.aborted ? ' aborted' : ''));
    if (options.signal?.aborted) return {ok: false, status: 499};
    const next = responder ? responder(String(url)) : script.shift();
    if (!next || next === 'fail') return {ok: false, status: 500};
    if (next.status) return {ok: false, status: next.status};
    return {ok: true, status: 200, json: async () => next};
  };
  vm.runInContext(app, live);
  return {live, requests, list, toasts, setScript(next) {script = next;}, setResponder(fn) {responder = fn;}};
}
const ev = (id, at, extra = {}) => ({id, at: new Date(at).toISOString(), type: 'epg', films: 1, archive: 0, future: 0, broadcasts: 1, ...extra});
const ids = list => [...list.innerHTML.matchAll(/data-event-id="([^"]+)"/g)].map(match => match[1]);

{
  const {live, requests, setScript} = harness();
  setScript([{status: 400}, 'fail']);
  vm.runInContext('eventCursor="v56";loadedEvents.clear();loadedEvents.set("kept",{id:"kept",at:"2026-11-29T11:00:00.000Z",type:"epg"});toastPending=["gap-v56"];eventPaging.seen=new Set(["v56"]);', live);
  assert.equal(await live.loadEvents(true, {quiet: true}), false);
  assert.equal(vm.runInContext('eventCursor', live), 'v56');
  assert.ok(vm.runInContext('loadedEvents.has("kept")', live));
  assert.equal(vm.runInContext('toastPending.join()', live), 'gap-v56');
  assert.deepEqual(requests, ['/api/events?cursor=v56', '/api/events']);
}

{
  const {live, requests, list, setScript} = harness();
  setScript([{events: [ev('old', 1e5)], cursor: 'v56', head: {seq: null}}]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  requests.length = 0;
  setScript([
    {status: 400},
    {events: [ev('old', 1e5), ev('new-epg', 8e5), ev('new-other', 7e5, {type: 'watchlist', added: [], removed: [], total: 0})], cursor: 'merged-1', head: {seq: null}},
    {events: [ev('older-epg', 6e5)], cursor: null, head: {seq: null}}
  ]);
  vm.runInContext('eventsScreen=true;eventTypeFilterId="epg";eventResultFilterId="all";eventPaging.seen=new Set(["v56"]);', live);
  await live.startEventSearch();
  assert.equal(vm.runInContext('eventCursor', live), null);
  assert.deepEqual(ids(list).filter(id => id === 'new-epg' || id === 'older-epg'), ['new-epg', 'older-epg']);
  assert.ok(!requests.some(url => url.includes('aborted')), requests.join(','));
  assert.equal(vm.runInContext('eventSearch.controller', live), null);
  assert.equal(vm.runInContext('eventSearch.state', live), 'exhausted');
}

{
  const {live, requests, setScript} = harness();
  const indexed = n => ev('i' + n, 1e6 + n, {seq: n});
  setScript([{events: [indexed(1), ev('boundary', 1e5)], cursor: 'v56', head: {seq: 1}}]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  vm.runInContext('toastPending=["gap-v56"];eventCursor="v56";', live);
  requests.length = 0;
  // All-indexed first page does not start a legacy gap. The owed `gap-v56` still rebases onto merged-1.
  setScript([
    {status: 400},
    {events: [indexed(2)], cursor: 'merged-1', head: {seq: 2}},
    {status: 400},
    {events: [ev('missed-legacy', 2e5), ev('boundary', 1e5)], cursor: null, head: {seq: 2}},
    {events: [indexed(2)], head: {seq: 2}}
  ]);
  assert.equal(await live.loadEvents(true, {quiet: true}), true);
  assert.equal(vm.runInContext('eventCursor', live), 'merged-1');
  assert.ok(vm.runInContext('toastSeen.has("missed-legacy")', live));
  assert.equal(vm.runInContext('toastPending.join()', live), '');
  assert.ok(requests.includes('/api/events?cursor=gap-v56'));
}

{
  const {live, requests, setScript} = harness();
  const row = n => ev('b' + n, 3e6 + n, {seq: n});
  setScript([{events: [row(1)], cursor: null, head: {seq: 1}}]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  const pages = [];
  for (let n = 0; n < 5; n++) pages.push({events: Array.from({length: 20}, (_, i) => row(2 + n * 20 + i)), head: {seq: 200}});
  requests.length = 0;
  setScript([{events: [row(1)], cursor: null, head: {seq: 200}}, ...pages]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  const afters = requests.filter(url => url.startsWith('/api/events?after='));
  assert.equal(afters.length, 4, 'one refresh stays inside the five-page budget');
  assert.equal(vm.runInContext('toastSeq', live), 81);
  setScript([{events: [row(1)], cursor: null, head: {seq: 200}}, pages[4], {events: [], incomplete: true, head: {seq: 200}}]);
  await live.loadEvents(false, {quiet: true});
  assert.equal(vm.runInContext('toastSeq', live), 101);
  setScript([{events: [row(102)], cursor: null, head: {seq: 102}}, {events: [row(102)], head: {seq: 102}}]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  assert.ok(vm.runInContext('toastSeen.has("b102")', live));
  setScript([{events: [row(102)], cursor: null, head: {seq: 102}}]);
  const shown = live.document.getElementById('toast-region').children.length;
  await live.loadEvents(false, {quiet: true});
  assert.equal(live.document.getElementById('toast-region').children.length, shown);
}

// A rejected cursor of an owed gap is rebased on its own boundary: the seen prefix A is skipped, the unseen middle down to the baseline B is read within the budget, exactly once.
{
  const {live, requests, setScript} = harness();
  const page = (names, cursor, extra = {}) => ({events: names.map((id, i) => ev(id, 9e6 - Number(id.replace(/\D/g, '') || 0) * 1e3 - i)), cursor, ...extra});
  setScript([{events: [ev('B', 1e5)], cursor: null}]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  setScript([page(['A1', 'A2'], 'p2'), page(['A3', 'A4'], 'p3'), page(['A5', 'A6'], 'p4'), page(['A7', 'A8'], 'p5'), page(['A9', 'A10'], 'p6')]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  assert.equal(vm.runInContext('toastPending.join()', live), 'p6');
  requests.length = 0;
  // 0057 applied, writer off: head.seq null, the merged feed is the same legacy rows under new cursors; the old cursor p6 is rejected.
  setScript([page(['A1', 'A2'], 'm2', {head: {seq: null}}), {status: 400}, page(['A3', 'A4'], 'm3'), page(['A5', 'A6'], 'm4'), page(['A7', 'A8'], 'm5')]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  assert.equal(vm.runInContext('toastPending.join()', live), 'm5', 'the owed gap survives the budget as a rebased cursor');
  assert.ok(requests.length <= 5);
  setScript([page(['A1', 'A2'], 'm2', {head: {seq: null}}), page(['A9', 'A10'], 'm6'), page(['M1', 'M2'], 'm7'), page(['M3', 'B'], 'm8')]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  assert.equal(vm.runInContext('toastPending.join()', live), '');
  const announced = vm.runInContext('[...toastActive.keys(),...toastQueue.map(e=>e.id)]', live).sort();
  assert.equal(announced.join(), ['A1', 'A10', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'M1', 'M2', 'M3'].sort().join(), 'each id once, B and the archive never announced');
}

// D1: a seen all-indexed first page is not a legacy gap. Imported archive below it is silent; a new live seq is announced via ?after=.
{
  const {live, requests, setScript} = harness();
  setScript([{events: [ev('i1', 5e6, {seq: 1}), ev('B', 1e5)], cursor: null, head: {seq: 1}}]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  requests.length = 0;
  setScript([{events: [ev('i1', 5e6, {seq: 1})], cursor: 'c2', head: {seq: 1}}, {events: [ev('Lnew', 4e6), ev('B', 1e5)], cursor: null, head: {seq: 1}}]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  let announced = vm.runInContext('[...toastActive.keys(),...toastQueue.map(e=>e.id)]', live);
  assert.equal(announced.join(), '', 'archive below an indexed prefix is not toasted');
  assert.equal(requests.length, 1, 'no cursor walk into archive');
  requests.length = 0;
  setScript([{events: [ev('i2', 6e6, {seq: 2}), ev('i1', 5e6, {seq: 1})], cursor: 'c2', head: {seq: 2}}, {events: [ev('i2', 6e6, {seq: 2})], head: {seq: 2}}]);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  announced = vm.runInContext('[...toastActive.keys(),...toastQueue.map(e=>e.id)]', live);
  assert.equal(announced.join(), 'i2');
  assert.ok(requests.includes('/api/events?after=1'));
}

// One refresh has five requests. A long indexed-only D1 prefix uses seq catch-up only: imported archive below it is not a toast gap, every new seq once, no archive toast.
{
  const {live, requests, setResponder} = harness();
  const row = n => ev('s' + n, 4e6 + n * 1e3, {seq: n});
  const pageOf = (hi, lo, cursor, tail = []) => ({events: [...Array.from({length: hi - lo + 1}, (_, i) => row(hi - i)), ...tail], cursor, head: {seq: 120}});
  const feed = {
    '/api/events': pageOf(120, 101, 'c1'),
    '/api/events?cursor=c1': pageOf(100, 81, 'c2'),
    '/api/events?cursor=c2': pageOf(80, 61, 'c3'),
    '/api/events?cursor=c3': pageOf(60, 41, 'c4'),
    '/api/events?cursor=c4': pageOf(40, 21, 'c5'),
    '/api/events?cursor=c5': {...pageOf(20, 2, null, [ev('Lnew', 3e6), ev('B', 1e5)])}
  };
  setResponder(url => {
    if (feed[url]) return feed[url];
    const after = /after=(\d+)/.exec(url);
    if (after) {const from = Number(after[1]) + 1; return {events: Array.from({length: Math.max(0, Math.min(20, 120 - from + 1))}, (_, i) => row(from + i)), head: {seq: 120}};}
    return {status: 500};
  });
  const baseline = {events: [ev('s1', 4e6 + 1e3, {seq: 1}), ev('B', 1e5)], cursor: null, head: {seq: 1}};
  setResponder(url => url === '/api/events' ? baseline : null);
  assert.equal(await live.loadEvents(false, {quiet: true}), true);
  setResponder(url => {
    if (feed[url]) return feed[url];
    const after = /after=(\d+)/.exec(url);
    if (after) {const from = Number(after[1]) + 1; return {events: Array.from({length: Math.max(0, Math.min(20, 120 - from + 1))}, (_, i) => row(from + i)), head: {seq: 120}};}
    return {status: 500};
  });
  const per = [];
  for (let i = 0; i < 5; i++) {
    requests.length = 0;
    assert.equal(await live.loadEvents(false, {quiet: true}), true);
    per.push(requests.length);
  }
  assert.ok(per.every(n => n <= 5), 'five-request total per refresh: ' + per.join());
  assert.equal(vm.runInContext('toastSeq', live), 120, 'seq catch-up completed');
  assert.equal(vm.runInContext('toastPending.join()', live), '', 'no archive gap was opened');
  const announced = vm.runInContext('[...toastActive.keys(),...toastQueue.map(e=>e.id)]', live);
  assert.equal(announced.length, 119, 'seq 2..120 once each, imported archive silent');
  assert.equal(new Set(announced).size, 119);
  assert.ok(!announced.includes('Lnew') && !announced.includes('B') && !announced.includes('s1'));
  feed['/api/events?cursor=c5'] = {...pageOf(20, 2, null, [ev('Lnew2', 3.5e6), ev('Lnew', 3e6), ev('B', 1e5)])};
  const late = [];
  for (let i = 0; i < 4; i++) {
    requests.length = 0;
    assert.equal(await live.loadEvents(false, {quiet: true}), true);
    late.push(requests.length);
  }
  assert.ok(late.every(n => n <= 5), 'bounded re-probe: ' + late.join());
  const after = vm.runInContext('[...toastActive.keys(),...toastQueue.map(e=>e.id)]', live);
  assert.equal(after.length, 119, 'late archive below the indexed prefix stays silent');
  assert.equal(new Set(after).size, 119);
  assert.ok(!after.includes('Lnew2') && !after.includes('B') && !after.includes('s1'));
  assert.equal(vm.runInContext('toastSeq', live), 120);
}

console.log('events-cursor-reset ok');
// Pending toast lifetime timers would hold the process open for tens of seconds.
process.exit(0);
