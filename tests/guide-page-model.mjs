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
    {channelId: 'b', name: 'B', shows: [[sec(NOW), null, 0, {basis: 'title_duration', matchReason: 'x', correct: 1}]]},
    {channelId: 'a', name: 'A', shows: [[sec(NOW), sec(NOW + HOUR), 0], [sec(NOW), sec(NOW + HOUR), 1], [sec(NOW), sec(NOW + HOUR), 1], [sec(NOW - HOUR), null, 1], [sec(NOW), null, 9]]},
  ]});
  assert.deepEqual(list.map(s => [s.start - NOW, s.channelId, s.filmId]), [[-HOUR, 'a', 'f1'], [0, 'a', 'f1'], [0, 'a', 'f2'], [0, 'b', 'f2']]);
  assert.deepEqual([list[3].end, list[3].basis, list[2].runtime, list[1].end], [null, 'title_duration', 90, NOW + HOUR]);
  // ADR 0284 Amendment 1: a show without flags is not a title match, and the previous shape (flags on every show) reads the same.
  assert.deepEqual([list[1].basis, list[1].matchReason], [null, null]);
  const old = M.flatten({films: [['f1', null]], channels: [{channelId: 'a', name: 'A', shows: [[sec(NOW), null, 0, {basis: 'discovery', matchReason: null}]]}]});
  assert.deepEqual([old[0].basis, old[0].matchReason, old[0].filmId], ['discovery', null, 'f1']);
}
// The 72-hour edge is exact to the millisecond.
assert.equal(M.alive([show(NOW - 72 * HOUR), show(NOW - 72 * HOUR + 1)], NOW).length, 1);
// First view (AIR-1140): a page of archive, the show on air and exactly one following show.
{
  const list = series(200).map(s => ({...s, end: s.start + HOUR / 2})), opened = now => M.range(list, M.initialView(list, now));
  assert.deepEqual([opened(list[100].start), M.focusAt(list, list[100].start)], [{from: 76, to: 102}, 100]);
  // Between two shows the ended one is archive and only the next one follows; with little archive there is no filling with later shows.
  assert.deepEqual([opened(list[100].end), M.focusAt(list, list[100].end)], [{from: 77, to: 102}, 101]);
  assert.deepEqual(opened(list[2].start), {from: 0, to: 4});
  assert.deepEqual(opened(NOW + 1000 * HOUR), {from: 176, to: 200});
  // An unknown end is taken from the runtime, else the show is not on air.
  assert.deepEqual([M.focusAt([{...list[0], end: null, runtime: 90}], list[0].start + HOUR), M.focusAt([{...list[0], end: null}], list[0].start + HOUR)], [0, 1]);
  assert.equal(M.initialView([], NOW), null);
  // As the clock moves the view reaches the new next show; a longer view is left as it is.
  const view = M.initialView(list, list[100].start);
  assert.deepEqual(M.range(list, M.reach(list, view, list[101].start)), {from: 76, to: 103});
  const paged = M.extendLater(list, view);
  assert.equal(M.reach(list, paged, list[101].start), paged);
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
  assert.deepEqual(M.range(list, view), {from: 0, to: 1});
  for (let i = 0; i < 4; i++) view = M.extendLater(list, view);
  assert.deepEqual(M.range(list, view), {from: 0, to: 70});
}
// Replacement of the index: shows inserted before the anchor do not push it out; the counts around it stay.
{
  const list = series(100), view = {first: M.keyOf(list[40]), last: M.keyOf(list[69])}, anchor = M.keyOf(list[50]);
  const inserted = Array.from({length: 12}, (_, i) => show(list[45].start + i + 1, 'z', 'new' + i));
  const next = [...list, ...inserted].sort(M.compare);
  const moved = M.reanchor(list, view, anchor, next), {from, to} = M.range(next, moved.view), at = next.findIndex(s => s.filmId === 'f50');
  // The whole list has started, so the new view ends at its end.
  assert.deepEqual([at - from, to, M.compare(moved.anchor, anchor)], [10, next.length, 0]);
  // A repeated read of a small view adds neither an earlier nor a later show.
  const end = M.initialView(list, list[5].start), again = M.reanchor(list, end, M.keyOf(list[3]), list, list[5].start);
  assert.deepEqual(M.range(list, again.view), M.range(list, end));
  // A removed anchor gives its place to the next show; without an anchor the view opens at now.
  assert.equal(M.reanchor(list, view, anchor, list.filter((_, i) => i !== 50)).anchor.filmId, 'f51');
  assert.deepEqual(M.reanchor(list, view, null, list, list[50].start).view, M.initialView(list, list[50].start));
  assert.deepEqual(M.reanchor(list, view, anchor, []), {view: null, anchor: null});
}
// AIR-1140: narrowing and widening never leaves extra future shows; a view paged past the next show keeps its end.
{
  const all = series(20, NOW - 10 * HOUR + 1000), now = NOW, next = all.findIndex(s => s.start > now);
  // The filtered list's next show is several shows later than the full list's.
  const some = all.filter((_, i) => i < next || i === next + 7), narrow = M.initialView(some, now);
  for (const anchor of [some[2], some.at(-1)]) {
    const wide = M.reanchor(some, narrow, M.keyOf(anchor), all, now);
    assert.equal(M.range(all, wide.view).to, next + 1);
    assert.ok(M.range(all, wide.view).from < M.range(all, {first: wide.anchor, last: wide.anchor}).to);
  }
  // A refreshed index with a show before the old next one ends at the inserted show.
  const inserted = show(all[next].start - 1, 'a', 'new'), fresh = [...all, inserted].sort(M.compare);
  const moved = M.reanchor(all, M.initialView(all, now), M.keyOf(all[3]), fresh, now);
  assert.equal(moved.view.last.filmId, 'new');
  const paged = M.extendLater(all, M.initialView(all, now));
  assert.equal(M.range(fresh, M.reanchor(all, paged, M.keyOf(all[3]), fresh, now).view).to, fresh.length);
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
