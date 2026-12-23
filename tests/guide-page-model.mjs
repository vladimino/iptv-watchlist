// ADR 0284 (AIR-1044): the client order, view, paging and anchoring of the «Программа» section, on the shipped public/guide-page.js.
import fs from 'node:fs';
import assert from 'node:assert/strict';

const {GuideModel: M} = new Function(fs.readFileSync('public/guide-page.js', 'utf8') + '\nreturn {GuideModel};')();
const HOUR = 3600000, NOW = 1_800_000_000_000, sec = ms => ms / 1000;
const show = (start, channelId = 'a', filmId = 'f' + start) => ({start, channelId, filmId});
const series = (n, from = NOW - 100 * HOUR) => Array.from({length: n}, (_, i) => show(from + i * HOUR, 'a', 'f' + i));

// The index becomes one total order (start, channel, Film); a repeated Show key is one show.
{
  const list = M.flatten({films: [['f2', 90], ['f1', null]], channels: [
    {channelId: 'b', name: 'B', shows: [[sec(NOW), null, 0, {basis: 'title_duration', matchReason: 'x'}]]},
    {channelId: 'a', name: 'A', shows: [[sec(NOW), sec(NOW + HOUR), 0], [sec(NOW), sec(NOW + HOUR), 1], [sec(NOW), sec(NOW + HOUR), 1], [sec(NOW - HOUR), null, 1], [sec(NOW), null, 9]]},
  ]});
  assert.deepEqual(list.map(s => [s.start - NOW, s.channelId, s.filmId]), [[-HOUR, 'a', 'f1'], [0, 'a', 'f1'], [0, 'a', 'f2'], [0, 'b', 'f2']]);
  assert.deepEqual([list[3].end, list[3].basis, list[2].runtime, list[1].end], [null, 'title_duration', 90, NOW + HOUR]);
}
// The 72-hour edge is exact to the millisecond.
assert.equal(M.alive([show(NOW - 72 * HOUR), show(NOW - 72 * HOUR + 1)], NOW).length, 1);
// First view (ADR 0288): the current show with one before it, and up to 8 after it.
{
  const list = series(200);
  assert.deepEqual(M.range(list, M.initialView(list, list[100].start)), {from: 99, to: 109});
  assert.deepEqual(M.range(list, M.initialView(list, NOW + 1000 * HOUR)), {from: 198, to: 200});
  assert.equal(M.initialView([], NOW), null);
}
// Pages of 24 in both directions, trimmed at the far end above 240.
{
  const list = series(600);
  let view = M.initialView(list, list[300].start);
  for (let i = 0; i < 12; i++) view = M.extendLater(list, view);
  let {from, to} = M.range(list, view);
  assert.equal(to - from, M.VIEW_MAX);
  for (let i = 0; i < 30; i++) view = M.extendEarlier(list, view);
  ({from, to} = M.range(list, view));
  assert.deepEqual([from, to], [0, M.VIEW_MAX]);
}
// A group of equal starts larger than a page is walked without a duplicate or a gap.
{
  const list = Array.from({length: 70}, (_, i) => show(NOW + HOUR, 'c' + String(i).padStart(2, '0'), 'f'));
  let view = M.initialView(list, NOW);
  for (let i = 0; i < 4; i++) view = M.extendLater(list, view);
  assert.deepEqual(M.range(list, view), {from: 0, to: 70});
}
// Replacement of the index: shows inserted before the anchor do not push it out; the counts around it stay.
{
  const list = series(100), view = {first: M.keyOf(list[40]), last: M.keyOf(list[69])}, anchor = M.keyOf(list[50]);
  const inserted = Array.from({length: 12}, (_, i) => show(list[45].start + i + 1, 'z', 'new' + i));
  const next = [...list, ...inserted].sort(M.compare);
  const moved = M.reanchor(list, view, anchor, next), {from, to} = M.range(next, moved.view), at = next.findIndex(s => s.filmId === 'f50');
  assert.deepEqual([at - from, to - at, M.compare(moved.anchor, anchor)], [10, 20, 0]);
  // Near the end of the list a small view (the first one) gains no earlier show.
  const end = M.initialView(list, list[90].start), again = M.reanchor(list, end, M.keyOf(list[89]), list);
  assert.equal(M.range(list, again.view).from, M.range(list, end).from);
  // A removed anchor gives its place to the next show; an index that shrank keeps at least a page.
  assert.equal(M.reanchor(list, view, anchor, list.filter((_, i) => i !== 50)).anchor.filmId, 'f51');
  const small = M.reanchor(list, {first: M.keyOf(list[50]), last: M.keyOf(list[52])}, M.keyOf(list[51]), list);
  assert.equal(M.range(list, small.view).to - M.range(list, small.view).from, M.PAGE);
  assert.deepEqual(M.reanchor(list, view, anchor, []), {view: null, anchor: null});
}
// A restored view whose shows have all left is not blank: a page from the next show in order (AIR-1044 review).
{
  const list = series(100), gone = {first: M.keyOf(show(list[0].start - 50 * HOUR, 'a', 'old1')), last: M.keyOf(show(list[0].start - 40 * HOUR, 'a', 'old2'))};
  const settled = M.settle(list, gone, gone.first, NOW);
  assert.deepEqual([M.range(list, settled.view), settled.anchor.filmId], [{from: 0, to: M.PAGE}, 'f0']);
  // Past the end of the list: the last page. Without a view: the first view. An empty list changes nothing.
  const late = {first: M.keyOf(show(NOW + 500 * HOUR)), last: M.keyOf(show(NOW + 600 * HOUR))};
  assert.deepEqual(M.range(list, M.settle(list, late, null, NOW).view), {from: 76, to: 100});
  assert.deepEqual(M.settle(list, null, null, list[50].start).view, M.initialView(list, list[50].start));
  assert.deepEqual(M.settle([], gone, gone.first, NOW), {view: gone, anchor: null});
}
// A restored anchor that no longer exists gives its place to the next show in order, which the view includes; a present one stays.
{
  const list = series(100), view = {first: M.keyOf(list[10]), last: M.keyOf(list[20])}, without = list.filter((_, i) => i !== 15);
  assert.equal(M.settle(without, view, M.keyOf(list[15]), NOW).anchor.filmId, 'f16');
  assert.equal(M.settle(list, view, M.keyOf(list[15]), NOW).anchor.filmId, 'f15');
  const tail = M.settle(list.filter((_, i) => i !== 20), view, M.keyOf(list[20]), NOW);
  assert.deepEqual([tail.anchor.filmId, tail.view.last.filmId], ['f21', 'f21']);
  assert.equal(M.nextAt(list.slice(0, 5), M.keyOf(list[90])), 4);
}
// ADR 0288: the index film entry is [filmId, runtime, watchlist, watched]; null matches «Все» only, an unavailable fact does not filter.
{
  const list = M.flatten({films: [['a', 90, 1, 0], ['b', 90, 0, 1], ['c', 90, null, null], ['d', 90]], channels: [
    {channelId: 'c1', shows: [0, 1, 2, 3].map(i => [sec(NOW) + i, null, i])}]});
  assert.deepEqual(list.map(s => [s.watchlist, s.watched]), [[1, 0], [0, 1], [null, null], [null, null]]);
  const ok = {watchlist: 'ok', watched: 'ok'}, ids = (filters, facts = ok) => M.matching(list, filters, facts).map(s => s.filmId).join('');
  assert.equal(ids({watchlist: 'all', watched: 'all'}), 'abcd');
  assert.equal(ids({watchlist: 'yes', watched: 'all'}), 'a');
  assert.equal(ids({watchlist: 'no', watched: 'all'}), 'b');
  assert.equal(ids({watchlist: 'all', watched: 'yes'}), 'b');
  assert.equal(ids({watchlist: 'yes', watched: 'yes'}), '');
  assert.equal(ids({watchlist: 'yes', watched: 'no'}), 'a');
  assert.equal(ids({watchlist: 'yes', watched: 'no'}, {watchlist: 'unavailable', watched: 'ok'}), 'a');
  assert.equal(ids({watchlist: 'yes', watched: 'all'}, {watchlist: 'unavailable', watched: 'ok'}), 'abcd');
  assert.deepEqual(M.effective({watchlist: 'yes', watched: 'no'}, undefined), {watchlist: 'all', watched: 'all'});
}
console.log('Guide page model: order, 72-hour edge, first view, paging, trim, tie group, anchoring and filters passed');

// ADR 0285 amendment 1 (AIR-1067): a bell's state is no part of a card's identity, so a press or the list load keeps the card node.
{
 const card = (attrs, id = 'film:a') => `<article><span class="anticipated" data-anticipated="${id}" data-anticipated-title="T"><button ${attrs}><svg></svg></button><span class="anticipated-message" role="status" hidden></span></span></article><p class="x">t</p>`;
 assert.equal(M.blockIdentity(card('aria-disabled="true"')), M.blockIdentity(card('aria-pressed="true"')));
 assert.notEqual(M.blockIdentity(card('', 'film:a')), M.blockIdentity(card('', 'film:b')));
 assert.ok(M.blockIdentity(card('')).endsWith('</article><p class="x">t</p>'));
}
