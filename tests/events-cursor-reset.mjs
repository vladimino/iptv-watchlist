// AIR-717 review: a 400 on a bucket cursor must not abort the filter search that is fetching it,
// must not drop a toast gap before the replacement page is proven, and must keep both streams moving.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const app = fs.readFileSync('public/app.js', 'utf8').replace(/init\(\);\s*$/, '');
function harness() {
  const requests = [];
  let script = [];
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
    const next = script.shift();
    if (!next || next === 'fail') return {ok: false, status: 500};
    if (next.status) return {ok: false, status: next.status};
    return {ok: true, status: 200, json: async () => next};
  };
  vm.runInContext(app, live);
  return {live, requests, list, toasts, setScript(next) {script = next;}};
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
  setScript([
    {status: 400},
    {events: [indexed(2)], cursor: 'merged-1', head: {seq: 2}},
    {events: [ev('missed-legacy', 2e5), ev('boundary', 1e5)], cursor: null, head: {seq: 2}},
    {status: 400},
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

console.log('events-cursor-reset ok');
