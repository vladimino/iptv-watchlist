// AIR-707: toasts over the REAL loadEvents (extracted verbatim from public/app.js) with fake timers, a recording DOM and a scripted /api/events.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const src = fs.readFileSync('public/app.js', 'utf8');
const grab = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
const production = grab('const EVENT_STATUS_BADGES', 'function eventResultFrom') + grab('const PRESENTATION_ERROR_CODES', 'function eventMatchesResult') + src.match(/^const NORMAL_RUN_REASONS=.*$/m)[0] + '\n' + src.match(/^const eventRating=.*$/m)[0];
const block = src.slice(src.indexOf('// AIR-707'), src.indexOf('function initFilmCompare('));
const css = fs.readFileSync('public/styles.css', 'utf8');
assert.match(css, /\.toast-region\{position:fixed;top:12px;right:12px/);
assert.match(css, /max-height:calc\(100dvh - 24px\)/);
assert.match(css, /prefers-reduced-motion:reduce\)\{\.toast\{animation:none/);
assert.match(block, /node\.addEventListener\('keydown'/);

const timers = new Map(); let tid = 0, now = 0;
const region = {children: [], appendChild(n) {n.parentNode = region; region.children.push(n); return n;}, removeChild(n) {region.children.splice(region.children.indexOf(n), 1); n.parentNode = null;}, setAttribute() {}};
const requests = []; let script = [];
const ctx = {
  document: {getElementById: () => region, body: {}, createElement: () => ({attrs: {}, setAttribute(k, v) {this.attrs[k] = v;}, addEventListener(t, f) {this[t] = f;}})},
  setTimeout: (f, ms) => {timers.set(++tid, {f, at: now + ms}); return tid;}, clearTimeout: id => timers.delete(id),
  fetch: async url => {requests.push(url); const next = script.shift(); if (!next || next === 'fail') return {ok: false}; return {ok: true, json: async () => next};},
  escapeHTML: v => String(v).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c])),
  KNOWN_EVENT_TYPES: new Set(['epg', 'watchlist', 'started', 'unstarted', 'enrichment', 'ratings', 'catalog_enrichment', 'canonical_producer', 'discovery']),
  // loadEvents' own collaborators
  eventLoading: false, eventLoadingMore: false, eventCursor: null, eventsReady: false, activityNote: '', eventsScreen: false, loadedEvents: new Map(),
  eventPaging: {error: null, stuck: false, seen: new Set()}, eventSearch: {controller: null, state: 'idle'},
  syncActivityTail() {}, resetEventPrefetch() {}, cancelEventSearch() {}, renderActivity() {renders++;}, eventFilterActive: () => false, startEventSearch() {}, $: () => null,
};
let renders = 0;
vm.createContext(ctx);
vm.runInContext(production + '\n' + block + '\nthis.api={loadEvents,toastQueue,toastActive,eventToastDetail,pending:()=>[...toastPending],gaps:toastPending,seen:toastSeen,watermark:()=>toastSeq,ready:()=>toastSeqReady};', ctx);
const {loadEvents, toastQueue, toastActive, eventToastDetail, seen, watermark, ready} = ctx.api;
const pending = () => Array.from(ctx.api.pending());
const advance = ms => {now += ms; for (const [id, t] of [...timers]) if (t.at <= now) {timers.delete(id); t.f();}};
const ev = (id, at, type = 'epg', extra = {}) => ({id, at: new Date(at).toISOString(), type, ...extra});
const page = (events, cursor = null) => ({events, cursor});
const refresh = async (data, opts = {quiet: true}) => {script = [data]; return loadEvents(false, opts);};
const labels = () => region.children.map(n => n.attrs['aria-label']);

// Baseline: the archive is silent, even after a failed first read.
script = ['fail']; assert.equal(await loadEvents(false, {quiet: true}), false);
assert.equal(region.children.length, 0);
assert.equal(await refresh(page([ev('b', 2000), ev('a', 1000)])), true);
assert.equal(region.children.length, 0, 'initial archive: no toast');
requests.length = 0;
await refresh(page([ev('b', 2000), ev('a', 1000)]));
assert.equal(region.children.length, 0, 'same ids again: no toast');
assert.equal(requests.length, 1, 'an ordinary refresh is exactly one request');

// Failed refresh keeps baseline and dedup; the next success shows what was missed, once.
script = ['fail']; assert.equal(await loadEvents(false, {quiet: true}), false);
await refresh(page([ev('d', 3000, 'started', {film: {title: '<i>Дюна</i>', year: 2021}}), ev('c', 2500, 'watchlist', {added: [{}, {}], removed: [{}]}), ev('b', 2000)]));
assert.equal(region.children.length, 2);
assert.match(labels()[0], /Обновлён watchlist: добавлено 2, удалено 1/, 'oldest first, with what changed');
assert.match(labels()[1], /Начал смотреть: <i>Дюна<\/i> \(2021\)/);
assert.equal(region.children[1].innerHTML.includes('<i>'), false, 'film title is escaped in markup');

// Repeated/updated records and AIR-538-style reset do not toast again.
await refresh(page([ev('d', 3000, 'started', {film: {title: 'x'}, updated: true})]));
ctx.loadedEvents.clear();
await refresh(page([ev('d', 3000, 'started'), ev('c', 2500, 'watchlist')]));
assert.equal(region.children.length, 2, 'dedup survives a loadedEvents reset');

// Older pages and malformed records never toast and never poison the queue or dedup.
script = [page([ev('old1', 5), ev('old2', 4)])]; ctx.eventCursor = 'k'; await loadEvents(true, {});
assert.equal(region.children.length, 2, 'older page is silent');
assert.equal(await refresh(page([{id: '', type: 'epg', at: new Date(8000).toISOString()}, {type: 'epg', at: 'x'}, {id: 'nt', type: 'epg', at: 'not a date'}, {id: 'na', type: 'epg'}, {id: 'u', type: 'mystery', at: new Date(9000).toISOString()}, null, ev('d', 3000, 'started')])), true, 'malformed records never fail the refresh');
assert.equal(region.children.length, 2, 'invalid timestamp, missing id, null and unknown type do not toast');
assert.ok(!ctx.loadedEvents.has('nt') && !ctx.loadedEvents.has('na') && !seen.has('nt'), 'and never reach the journal or the dedup set')
await refresh(page([{id: 'nt', type: 'epg', at: 'x'}, ev('d', 3000)]));
assert.equal(region.children.length, 2);
assert.equal(toastQueue.length, 0);

// Timers: independent 10 s, click closes one, Escape closes one.
advance(9999); assert.equal(region.children.length, 2);
region.children[0].click(); assert.equal(region.children.length, 1);
region.children[0].keydown({key: 'Enter'}); assert.equal(region.children.length, 1);
region.children[0].keydown({key: 'Escape'}); assert.equal(region.children.length, 0);
advance(10000); assert.equal(region.children.length, 0);
assert.equal(timers.size, 0, 'no timers left'); assert.equal(toastActive.size, 0);

// Queue: more than four are shown four at a time, none lost.
await refresh(page(['e', 'f', 'g', 'h', 'i', 'j'].map((id, i) => ev(id, 10000 + i)).reverse()));
assert.equal(region.children.length, 4); assert.equal(toastQueue.length, 2);
advance(10000); assert.equal(region.children.length, 2, 'the queue fills the freed room');
advance(10000); assert.equal(region.children.length, 0);

// Gap: a first page that shares nothing with the session is followed through the cursor until a seen id appears.
requests.length = 0;
script = [page([ev('n5', 25000), ev('n4', 24000)], 'c1'), page([ev('n3', 23000), ev('n2', 22000)], 'c2'), page([ev('n1', 21000), ev('e', 10000)], 'c3')];
assert.equal(await loadEvents(false, {quiet: true}), true);
assert.deepEqual(requests, ['/api/events', '/api/events?cursor=c1', '/api/events?cursor=c2'], 'gap recovery uses the existing cursor, only on the gap path');
assert.equal(region.children.length, 4 + 0, 'visible is capped at four'); assert.equal(toastQueue.length, 1, 'all five unseen events are kept (4 shown + 1 queued)');
advance(10000); advance(10000);
assert.equal(region.children.length, 0);

// Gap recovery failure fails the refresh and records nothing; the retry then delivers them.
script = [page([ev('m2', 31000), ev('m1', 30000)], 'x1'), 'fail'];
assert.equal(await loadEvents(false, {quiet: true}), false);
assert.equal(region.children.length, 0);
await refresh(page([ev('m2', 31000), ev('m1', 30000), ev('e', 10000)]));
assert.equal(region.children.length, 2, 'missed events appear on recovery');
advance(10000);

// Product names (owner decision AIR-707): both processes keep their own title; AIR-1108: each has its own filter.
{
  const code = src.split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code, /Обогащение: производитель/);
  assert.match(code, /canonical_producer:'Обновление каталога',catalog_enrichment:'Обогащение метаданных'/);
  assert.match(code, /\{id:'canonical_producer',label:'Каталог',types:\['canonical_producer'\]\}/, 'same URL id, narrower meaning');
  assert.match(code, /\{id:'catalog_enrichment',label:'Метаданные',types:\['catalog_enrichment'\]\}/);
  assert.match(fs.readFileSync('public/index.html', 'utf8'), /data-event-type="canonical_producer" aria-pressed="false">Каталог</);
}
await refresh(page([ev('ce1', 50000, 'catalog_enrichment', {outcome: 'finished', stop: 'handover'}), ev('cp1', 50001, 'canonical_producer', {outcome: 'passed', failed: 0, openResults: 0}), ev('e', 10000)]));
assert.match(region.children[0].attrs['aria-label'], /^Обогащение метаданных/);
assert.match(region.children[1].attrs['aria-label'], /^Обновление каталога/);
assert.doesNotMatch(labels().join(' '), /производител/);
advance(10000);
// Summaries come from the journal's own fields; unknown outcomes stay honest.
const d = (e) => eventToastDetail({at: 'x', id: 'i', ...e});
assert.equal(d({type: 'enrichment', presentation: 'batch_v2_skipped', reason: 'already_running'}), 'запуск пропущен: уже выполняется');
assert.equal(d({type: 'enrichment', presentation: 'batch_v2_skipped', reason: 'catalog_held'}), 'запуск пропущен');
assert.equal(d({type: 'enrichment', stage: 'complete', delta: {added: 0, updated: 0, failed: 0}}), 'очередь проверена');
assert.equal(d({type: 'enrichment', stage: 'partial'}), '', 'no counts, no invented progress');
assert.equal(d({type: 'discovery', kind: 'report_failed', reason: 'epg_priority'}), 'приостановлен на время обновления программы');
assert.equal(d({type: 'discovery', kind: 'report_failed', status: 'failed'}), 'отчёт за час не удалось сформировать · Discovery остановлен после повторных ошибок');
assert.equal(d({type: 'discovery', kind: 'report_failed', status: 'waiting', reason: 'epg_priority', fault: 'queue_unreadable'}), 'приостановлен на время обновления программы · Discovery ждёт повтора · очередь не прочитана', 'the independent fault is not hidden');
const hour = (e) => d({type: 'discovery', kind: 'hour', status: 'running', checked: 0, added: 0, ...e});
assert.equal(hour({status: 'empty', queueEmpty: true}), 'Очередь пуста', 'confirmed empty queue, no work');
assert.equal(hour({status: 'idle'}), 'запуска не требовалось');
assert.equal(hour({status: 'interrupted', reason: 'interrupted', checked: 254, added: 13, tmdbCalls: 352, remaining: null}), 'Discovery прерван и сам не продолжится · Проверено 254, найдено 13 · остаток неизвестен');
assert.equal(hour({status: 'interrupted', checked: 0, added: 0, remaining: null}), 'Discovery прерван и сам не продолжится · остаток неизвестен');
assert.equal(hour({}), 'полезного прогресса за час нет');
assert.equal(hour({remaining: 12}), 'полезного прогресса за час нет · в очереди 12');
assert.equal(hour({checked: 1418, added: 53, remaining: 284}), 'Проверено 1\u00a0418, найдено 53 · в очереди 284', 'active progress');
assert.equal(hour({checked: 40, added: 0, remaining: 5}), 'Проверено 40, новых нет · в очереди 5', 'zero found with work');
assert.equal(hour({checked: 40, added: 3, queueEmpty: true, remaining: 0}), 'Проверено 40, найдено 3', 'drained with work keeps the real counters');
assert.equal(hour({checked: 40, added: 3, queueUnreadable: true}), 'Проверено 40, найдено 3 · остаток очереди не прочитан', 'unreadable is not an empty queue');
assert.equal(hour({checked: 40, added: 3}), 'Проверено 40, найдено 3', 'unknown remainder is neither 0 nor empty');
assert.equal(hour({checked: undefined, added: 3}), 'отчёт за час неполный', 'unknown counters are never 0');
assert.equal(hour({incomplete: true, checked: 5, added: 1}), 'отчёт за час неполный');
assert.equal(hour({status: 'blocked', reason: 'epg_priority', checked: 9, added: 9}), 'приостановлен на время обновления программы · Проверено 9, найдено 9');
assert.equal(hour({status: 'waiting', checked: 1418, added: 53, remaining: 284}), 'Discovery ждёт повтора · Проверено 1\u00a0418, найдено 53 · в очереди 284', 'state, period counters and remainder are all kept');
assert.equal(hour({status: 'idle', queueEmpty: false, remaining: null, queueUnreadable: true}), 'запуска не требовалось · остаток очереди не прочитан', 'the reason of the warning is not hidden');
assert.equal(hour({status: 'idle', remaining: 7}), 'запуска не требовалось · в очереди 7');
assert.equal(hour({status: 'failed', checked: 3, added: 0, queueUnreadable: true}), 'Discovery остановлен после повторных ошибок · Проверено 3, новых нет · остаток очереди не прочитан');
assert.equal(hour({status: 'failed'}), 'Discovery остановлен после повторных ошибок');
assert.equal(hour({status: 'stalled'}), 'Discovery остановлен: восстановление просрочено');
assert.equal(hour({status: 'waiting'}), 'Discovery ждёт повтора');
assert.equal(hour({status: 'blocked'}), 'Discovery не запустился: временный отказ');
assert.equal(d({type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {units: 7, errors: 0}}), 'обработан пакет, единиц: 7');
assert.equal(d({type: 'catalog_enrichment', outcome: 'finished', stop: 'weird'}), '', 'no raw codes');
assert.equal(d({type: 'canonical_producer', outcome: 'passed', failed: 0, openResults: 0, processed: 12}), 'завершено, обработано: 12');
assert.equal(d({type: 'canonical_producer', outcome: 'passed', failed: 2, openResults: 0, processed: 12}), 'завершено с ошибками, обработано: 12, ошибок: 2');
assert.equal(d({type: 'canonical_producer', outcome: 'passed', resumed: true, applied: 0, failed: 0, openResults: 0, processed: 12}), 'продолжилось и завершено, изменений нет, обработано: 12');
assert.equal(d({type: 'canonical_producer', outcome: 'passed', resumed: true, applied: 3, failed: 0, openResults: 0, processed: 12}), 'продолжилось и завершено, обработано: 12');
assert.equal(d({type: 'canonical_producer', outcome: 'held'}), 'нужно решение владельца');
assert.equal(d({type: 'watchlist'}), '', 'missing arrays are not an unchanged composition');
assert.equal(d({type: 'watchlist', added: [], removed: []}), 'состав без изменений');
assert.equal(d({type: 'watchlist', status: 'error', outcome: 'error', reason: 'effect_failed', total: null, added: [], removed: []}), 'Не завершена обработка предыдущего обновления');
assert.equal(d({type: 'watchlist', status: 'error', outcome: 'error', reason: '<img>', added: [], removed: []}), 'Причина не из известного списка.');
assert.equal(d({type: 'watchlist', added: []}), '', 'one empty array is not an unchanged composition');
assert.equal(d({type: 'watchlist', removed: [{}, {}]}), 'удалено 2');
assert.equal(d({type: 'watchlist', outcome: null, status: null, added: [], removed: []}), '');
assert.equal(d({type: 'watchlist', status: 'error', outcome: 'error', reason: 'constructor', added: [], removed: []}), 'Причина не из известного списка.');
// The badge comes from the production classification.
await refresh(page([ev('cp', 40000, 'canonical_producer', {outcome: 'stopped', reason: 'storage_error'}), ev('cq', 39000, 'enrichment', {stage: 'complete', delta: {added: 1, updated: 0, failed: 0}}), ev('e', 10000)]));
assert.equal(region.children.length, 2);
assert.match(region.children[0].innerHTML, /Успех/, 'complete enrichment is a success (oldest first)');
assert.match(region.children[1].attrs['aria-label'], /Обновление каталога/);
advance(10000);

// A one-sided legacy diff must not throw inside the toast pump, and the next event still appears.
await refresh(page([ev('side', 60000, 'watchlist', {added: []}), ev('next', 61000, 'started', {film: {title: 'Дальше', year: 2001}}), ev('e', 10000)]));
assert.equal(region.children.length, 2, 'the one-sided watchlist toast does not stop the queue');
assert.match(labels().join('\n'), /Обновлён watchlist/);
assert.match(labels().join('\n'), /Начал смотреть: Дальше/);
assert.doesNotMatch(labels().join('\n'), /состав без изменений/);
advance(10000);

// Cap and continuation: 14 new events, pages of two, five pages per refresh; the rest is read by the next refresh and stops at the seen boundary.
{
  const mk = n => ev('z' + n, 100000 + n);
  const pages = []; for (let n = 14; n >= 1; n -= 2) pages.push([mk(n), mk(n - 1)]);
  requests.length = 0; const seenBefore = seen.size;
  script = [page(pages[0], 'p1'), page(pages[1], 'p2'), page(pages[2], 'p3'), page(pages[3], 'p4'), page(pages[4], 'p5')];
  assert.equal(await loadEvents(false, {quiet: true}), true);
  assert.equal(requests.length, 5, 'first page plus four more');
  assert.deepEqual(pending(), ['p5'], 'the unread gap keeps its place');
  assert.equal(seen.size - seenBefore, 10);
  requests.length = 0;
  script = [page(pages[0], 'p1'), page(pages[5], 'p6'), page(pages[6], 'p7'), page([ev('e', 10000), ev('archive-1', 5)], null)];
  assert.equal(await loadEvents(false, {quiet: true}), true);
  assert.deepEqual(requests, ['/api/events', '/api/events?cursor=p5', '/api/events?cursor=p6', '/api/events?cursor=p7']);
  assert.deepEqual(pending(), [], 'the gap is closed');
  assert.equal(seen.size - seenBefore, 14, 'all fourteen delivered, no more');
  assert.ok(!seen.has('archive-1'), 'the archive after the boundary is not delivered');
  toastQueue.length = 0; for (let i = 0; i < 6; i++) advance(10000);
}

// Two interleavings of a pending gap (pages of 20 under the Worker limit, scaled to pages of 2).
{
  const mk = (tag, n) => ev(tag + n, 300000 + n);
  const chain = (tag, from, to) => { const out = []; for (let n = from; n > to; n -= 2) out.push([mk(tag, n), mk(tag, n - 1)]); return out; };
  // (a) a second burst arrives while the first gap is still pending: both gaps are delivered.
  const first = chain('r', 14, 0);                        // r14..r1 -> 7 pages, one refresh reads five
  script = [page(first[0], 'r1'), page(first[1], 'r2'), page(first[2], 'r3'), page(first[3], 'r4'), page(first[4], 'r5')];
  await loadEvents(false, {quiet: true});
  assert.deepEqual(pending(), ['r5']);
  const second = chain('s', 40, 36);                      // s40..s37 arrived meanwhile, then the page we already handled
  script = [page(second[0], 's1'), page(second[1], 's2'), page(first[0], 'r1'), page(first[5], 'r6'), page(first[6], null)];
  await loadEvents(false, {quiet: true});
  assert.deepEqual(pending(), [], 'the older gap was not replaced by the newer one');
  for (let n = 14; n >= 1; n--) assert.ok(seen.has('r' + n), 'r' + n + ' delivered');
  for (const id of ['s40', 's39', 's38', 's37']) assert.ok(seen.has(id), id + ' delivered');
  toastQueue.length = 0; for (let i = 0; i < 12; i++) advance(10000);
  // (b) journal paging reaches into a pending gap: observing is not notifying.
  const third = chain('t', 14, 0);
  script = [page(third[0], 't1'), page(third[1], 't2'), page(third[2], 't3'), page(third[3], 't4'), page(third[4], 't5')];
  await loadEvents(false, {quiet: true});
  assert.deepEqual(pending(), ['t5']);
  script = [page(third[5], 't6')]; ctx.eventCursor = 't5'; await loadEvents(true, {});
  assert.ok(!seen.has('t4') && !seen.has('t2'), 'paging marks nothing as seen');
  assert.ok(ctx.loadedEvents.has('t4'), 'the journal still shows the page it was given');
  script = [page(third[0], 't1'), page(third[5], 't6'), page(third[6], null)];
  await loadEvents(false, {quiet: true});
  assert.deepEqual(pending(), []);
  for (let n = 14; n >= 1; n--) assert.ok(seen.has('t' + n), 't' + n + ' delivered despite the paging');
  toastQueue.length = 0; for (let i = 0; i < 12; i++) advance(10000);
}

// A failed gap read changes nothing: journal, cursor, render and dedup stay; the retry delivers.
{
  ctx.loadedEvents.clear(); ctx.loadedEvents.set('keep', ev('keep', 1)); ctx.eventCursor = 'old-cursor';
  const size = seen.size, rendersBefore = renders;
  script = [page([ev('q2', 200002), ev('q1', 200001)], 'qc'), 'fail'];
  assert.equal(await loadEvents(false, {quiet: true}), false);
  assert.deepEqual([...ctx.loadedEvents.keys()], ['keep'], 'journal untouched');
  assert.equal(ctx.eventCursor, 'old-cursor'); assert.equal(renders, rendersBefore); assert.equal(seen.size, size);
  assert.equal(region.children.length, 0);
  script = [page([ev('q2', 200002), ev('q1', 200001)], 'qc'), page([ev('e', 10000)], null)];
  assert.equal(await loadEvents(false, {quiet: true}), true);
  assert.equal(region.children.length, 2); assert.ok(ctx.loadedEvents.has('q2'));
  advance(10000);
}

// Rendering of the journal is untouched by toasts; a malformed body fails the read.
const before = renders;
script = [{events: 'nope'}]; assert.equal(await loadEvents(false, {quiet: true}), false);
assert.equal(renders, before);

// AIR-717: seq baseline does not announce the archive. A later head reads ?after and stops on a hole.
{
  const indexed = (id, seq, at) => ev(id, at, 'epg', {seq, occurredAt: new Date(at - 3600000).toISOString()});
  requests.length = 0;
  assert.equal(await refresh({events: [indexed('s2', 2, 300000), indexed('s1', 1, 200000), ev('e', 10000)], cursor: 'm', head: {seq: 2}}), true);
  assert.equal(ready(), true); assert.equal(watermark(), 2);
  assert.equal(region.children.length, 0, 'indexed archive is not toasted at baseline');
  assert.equal(requests.length, 1);
  const burst = Array.from({length: 20}, (_, i) => indexed('pub' + (i + 3), i + 3, 400000 + i));
  requests.length = 0;
  // An indexed-only first page is not a legacy gap (AIR-739): catch-up is ?after= only, not a cursor walk to `e`.
  script = [{events: [indexed('s2', 2, 300000)], cursor: 'm', head: {seq: 25}}, {events: burst, head: {seq: 25}}, {events: [], head: {seq: 25}, incomplete: true}];
  assert.equal(await loadEvents(false, {quiet: true}), true);
  assert.ok(requests.some(url => url === '/api/events?after=2'));
  assert.equal(requests.filter(url => url.includes('cursor=')).length, 0, 'no cursor walk on an all-indexed first page');
  assert.equal(watermark(), 22, 'watermark stops at the last contiguous row before the hole');
  assert.equal(toastQueue.length + region.children.length, 20);
  advance(10000); advance(10000); advance(10000); advance(10000); advance(10000);
  requests.length = 0;
  script = [{events: [indexed('s2', 2, 300000)], cursor: 'm', head: {seq: 25}}, {events: [indexed('hole', 23, 500000), indexed('tail', 24, 510000)], head: {seq: 25}, incomplete: false}];
  await loadEvents(false, {quiet: true});
  assert.ok(requests.includes('/api/events?after=22'));
  assert.equal(watermark(), 24);
  assert.ok(seen.has('hole') && seen.has('s2'));
  const labelsNow = labels().join(' ');
  assert.match(labelsNow, /Обновлён EPG/);
  advance(10000);
}

// A legacy row beside an active index still uses the id boundary and does not move the seq watermark.
{
  toastQueue.length = 0;
  const mark = watermark();
  script = [{events: [ev('leg', 600000), ev('leg2', 610000), ev('s2', 300000, 'epg', {seq: 2})], cursor: null, head: {seq: mark}}];
  await loadEvents(false, {quiet: true});
  assert.equal(watermark(), mark);
  assert.equal(region.children.length, 2);
  advance(10000);
}

// Opaque cursor 400 drops the merged cursor and toastPending, then reloads the first page once.
{
  ctx.eventCursor = 'legacy-bucket'; ctx.loadedEvents.clear(); ctx.loadedEvents.set('old', ev('old', 1));
  requests.length = 0;
  script = [{ok: false, status: 400}, {events: [ev('fresh', 700000)], cursor: null, head: {seq: watermark()}}];
  ctx.fetch = ctx.fetch;
  const orig = ctx.fetch;
  ctx.fetch = async url => {requests.push(url); const next = script.shift(); if (!next || next === 'fail') return {ok: false, status: 500}; if (next.ok === false) return {ok: false, status: next.status || 500}; return {ok: true, status: 200, json: async () => next};};
  assert.equal(await loadEvents(true, {quiet: true}), true);
  assert.equal(ctx.eventCursor, null);
  assert.deepEqual(pending(), []);
  assert.ok(ctx.loadedEvents.has('fresh'));
  assert.ok(!ctx.loadedEvents.has('old'), 'a failed cursor does not keep the old page once the new first page is proven');
  assert.deepEqual(requests, ['/api/events?cursor=legacy-bucket', '/api/events']);
  ctx.fetch = orig;
  advance(10000);
}

// AIR-773: the real toast of a Discovery start event after the baseline carries its meaningful detail and the same status; an unknown payload gets neither a success nor a detail.
{
  advance(20000);
  const startEvent = (id, at, extra = {}) => ev(id, at, 'discovery', {kind: 'resumed', status: 'running', remaining: 14, ...extra});
  const before = region.children.length;
  assert.equal(await refresh(page([startEvent('discovery-work-t1', 900000), ev('b', 2000)])), true);
  const added = labels().slice(before).join(' | ');
  assert.match(added, /Находки/);assert.match(added, /Появились новые задачи для обработки · в очереди 14/);
  assert.match(added, /Успех/, 'the toast carries the same status as the card');
  const nullBefore = region.children.length;
  assert.equal(await refresh(page([startEvent('discovery-work-t0', 905000, {remaining: null}), startEvent('discovery-work-t1', 900000), ev('b', 2000)])), true);
  const nullAdded = labels().slice(nullBefore);
  assert.equal(nullAdded.length, 1, 'the production shape (remaining null) shows one toast');
  assert.match(nullAdded[0], /Появились новые задачи для обработки/);assert.match(nullAdded[0], /Успех/);assert.doesNotMatch(nullAdded[0], /неизвестно|в очереди/);
  const bad = region.children.length;
  assert.equal(await refresh(page([startEvent('discovery-work-t2', 910000, {status: 'x', remaining: '<b>'}), startEvent('discovery-work-t1', 900000), ev('b', 2000)])), true);
  const unknown = labels().slice(bad).join(' | ');
  assert.ok(labels().slice(bad).length === 1, 'the malformed start still produces exactly one toast');
  assert.match(unknown, /начало работы не подтверждено/);assert.doesNotMatch(unknown, /Успех|Появились|начал поиск/, 'a malformed start claims no start');
  advance(10000);
}

// AIR-739: D1 GET is newest-first live rows (all have seq) then imported archive (no seq). Opening /events baselines
// the first page, then the live-refresh (focus) immediately re-reads it. Walking that cursor used to replay the whole
// archive as toasts. New live rows still announce via ?after=; archive does not.
{
  vm.runInContext('toastBaselined=false;toastSeq=0;toastSeqReady=false;toastSeen.clear();toastSeenGen.clear();toastPending.length=0;toastGapGen.clear();toastHeadStart=null;toastQueue.length=0;loadedEvents.clear();eventCursor=null;', ctx);
  toastQueue.length = 0;
  while (region.children.length) region.children[0].click();
  const liveRow = (seq, extra = {}) => ev('live-' + seq, 2e6 + seq, extra.type || 'discovery', {seq, kind: extra.kind || 'hour', status: extra.status || 'running', checked: 1, added: 0, ...extra});
  const first = Array.from({length: 20}, (_, i) => liveRow(2479 - i, i === 0 ? {type: 'catalog_enrichment', report: 'progress', stop: 'paused', counts: {units: 1, filmSteps: 1, errors: 0, failedStatements: 0}} : i === 1 ? {type: 'ratings'} : i === 2 ? {type: 'watchlist', added: [], removed: []} : {}));
  requests.length = 0;
  assert.equal(await refresh({events: first, cursor: 'd1c1', head: {seq: 2479}}), true);
  assert.equal(region.children.length, 0, 'D1 first page is a silent baseline');
  assert.equal(watermark(), 2479);
  requests.length = 0;
  script = [
    {events: first, cursor: 'd1c1', head: {seq: 2479}},
    {events: [ev('discovery-hour-old', 1e5, 'discovery', {kind: 'hour', status: 'running', checked: 1, added: 0}), ev('lbsync-old-watchlist', 9e4, 'watchlist', {added: [], removed: []}), ev('lbsync-old-ratings', 8e4, 'ratings')], cursor: 'd1c2', head: {seq: 2479}},
    {events: [ev('archive-deeper', 1e4, 'epg')], cursor: null, head: {seq: 2479}}
  ];
  assert.equal(await loadEvents(false, {quiet: true}), true);
  assert.equal(region.children.length, 0, 'imported archive below an all-indexed first page is not a toast gap');
  assert.deepEqual(pending(), []);
  assert.equal(requests.length, 1, 'no cursor walk on an unchanged D1 head');
  requests.length = 0;
  const newer = liveRow(2480, {type: 'discovery', kind: 'hour', status: 'running', checked: 4, added: 1});
  script = [
    {events: [newer, ...first.slice(0, 19)], cursor: 'd1c1', head: {seq: 2480}},
    {events: [newer], head: {seq: 2480}}
  ];
  assert.equal(await loadEvents(false, {quiet: true}), true);
  assert.ok(requests.includes('/api/events?after=2479'));
  assert.equal(watermark(), 2480);
  assert.match(labels().join(' '), /Находки/);
  assert.equal(seen.has('discovery-hour-old'), false, 'archive ids are not marked seen by a skipped gap walk');
  advance(10000);
}

// A numeric string head.seq still baselines (D1 INTEGER JSON) and does not replay.
{
  vm.runInContext('toastBaselined=false;toastSeq=0;toastSeqReady=false;toastSeen.clear();toastSeenGen.clear();toastPending.length=0;toastGapGen.clear();toastHeadStart=null;toastQueue.length=0;loadedEvents.clear();eventCursor=null;', ctx);
  toastQueue.length = 0;
  while (region.children.length) region.children[0].click();
  const row = (seq) => ev('str-' + seq, 3e6 + seq, 'epg', {seq: String(seq)});
  assert.equal(await refresh({events: [row(9), row(8)], cursor: 's1', head: {seq: '9'}}), true);
  assert.equal(ready(), true);
  assert.equal(watermark(), 9);
  assert.equal(region.children.length, 0);
  script = [{events: [row(9), row(8)], cursor: 's1', head: {seq: '9'}}];
  assert.equal(await loadEvents(false, {quiet: true}), true);
  assert.equal(region.children.length, 0, 'string seq on the first page is archive of the same head');
}

console.log('events-toast ok');
