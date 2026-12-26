// AIR-1202 / ADR 0314: the bounded deletion step of old published generations and the two notification readers. Offline scratch sqlite; nothing calls Cloudflare.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as Authority from '../src/discovery-authority.js';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const H = 3600000;
const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const day = n => T0 + n * 24 * H;
const q = value => value == null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + String(value).replace(/'/g, "''") + "'";
const insert = (table, row) => 'INSERT INTO ' + table + ' (' + Object.keys(row).join(',') + ') VALUES (' + Object.values(row).map(q).join(',') + ')';

function world() {
  const file = migrated();
  sql(file, "UPDATE published_epg_authority SET mode='d1', cutover='open'");
  const env = {DB: d1Standin(file, {batchMeta: true}), PUBLISHED_EPG_PRUNE: 'on'};
  // shows: hour offsets from the publication; `history`: which of the started ones get an airing_history row.
  const generation = (run, n, {shows = [-2, -1, 5], replayed = false, phase = 'published', history = () => true} = {}) => {
    const stamp = iso(day(n));
    sql(file, insert('published_epg_generation', {programme_run_id: run, phase, published_at: stamp, payload_sha256: run, created_at: stamp, discovery_replayed_at: replayed ? stamp : null}));
    sql(file, insert('published_epg_document', {programme_run_id: run, kind: 'programme', ordinal: 0, payload_json: '{}'}));
    sql(file, insert('published_epg_member', {programme_run_id: run, kind: 'programme', ordinal: 0, film_id: 'f'}));
    shows.forEach((hours, i) => {
      const channel = run + '-' + i, start = day(n) + hours * H;
      sql(file, insert('published_epg_show', {programme_run_id: run, film_id: 'f', channel_id: channel, start_ms: start}));
      if (hours <= 0 && history(i)) sql(file, insert('airing_history', {channel_id: channel, start_ms: start, film_id: 'f'}));
    });
    sql(file, 'UPDATE published_epg_authority SET programme_run_id=' + q(run));
  };
  const count = (table, run) => Number(sql(file, 'SELECT COUNT(*) AS n FROM ' + table + ' WHERE programme_run_id=' + q(run))[0].n);
  const rows = run => [count('published_epg_show', run), count('published_epg_member', run), count('published_epg_document', run)];
  const lines = [];
  const prune = (options = {}) => PublishedEpg.pruneOldGenerations(env, {log: line => lines.push(JSON.parse(line)), ...options});
  return {file, env, generation, count, rows, prune, lines};
}
const FULL = [3, 1, 1], GONE = [0, 0, 0];

// Off (the default, and any other value): nothing is read or written.
{
  for (const value of [undefined, 'off', 'ON', '']) {
    const env = {PUBLISHED_EPG_PRUNE: value, DB: new Proxy({}, {get() { throw new Error('storage touched'); }})};
    assert.deepEqual(await PublishedEpg.pruneOldGenerations(env), {outcome: 'off'});
  }
}

// The kept set: pinned, two published before it, the newest earlier replayed one; a withheld generation does not count toward the margin.
{
  const w = world();
  w.generation('old', 0, {replayed: true});
  w.generation('replayed', 1, {replayed: true});
  w.generation('a', 2);
  w.generation('b', 3);
  w.generation('held', 4, {phase: 'withheld'});
  w.generation('c', 5);
  w.generation('pin', 6);
  const out = await w.prune();
  assert.equal(out.outcome, 'ok', out.reason);
  for (const run of ['replayed', 'b', 'c', 'pin']) assert.deepEqual(w.rows(run), FULL, run + ' is kept');
  for (const run of ['old', 'a', 'held']) assert.deepEqual(w.rows(run), GONE, run + ' is pruned');
  assert.deepEqual([out.generations, out.showRows, out.memberRows, out.documentRows, out.remaining], [3, 9, 3, 3, 0]);
  assert.equal(Number(sql(w.file, 'SELECT COUNT(*) AS n FROM published_epg_generation')[0].n), 7, 'headers stay');
  assert.equal((await w.prune()).showRows, 0, 'a repeat finds nothing');
}

// The proof: a started slot without a history row keeps the whole generation; a future slot needs none; a start exactly at the publication time counts as started.
{
  const w = world();
  w.generation('missing', 0, {history: i => i !== 1});
  w.generation('at-time', 1, {shows: [0, 1], history: () => false});
  w.generation('future-only', 2, {shows: [1, 2]});
  w.generation('empty', 3, {shows: []});
  for (const [run, n] of [['b', 4], ['c', 5], ['pin', 6]]) w.generation(run, n);
  const out = await w.prune();
  assert.deepEqual(out.unproven, ['missing', 'at-time']);
  assert.deepEqual(w.rows('missing'), FULL);
  assert.deepEqual(w.rows('at-time'), [2, 1, 1]);
  assert.deepEqual(w.rows('future-only'), GONE);
  assert.deepEqual(w.rows('empty'), [0, 1, 1], 'a generation without shows is not touched');
  assert.equal(w.lines.at(-1).unproven, 2);
}

// Bounded and partly pruned: documents and members leave with the first batch, the rest of the shows on a later step.
{
  const w = world();
  w.generation('old', 0, {shows: [-5, -4, -3, -2, -1]});
  for (const [run, n] of [['b', 1], ['c', 2], ['pin', 3]]) w.generation(run, n);
  let out = await w.prune({batchRows: 2, stepRows: 2});
  assert.deepEqual([out.showRows, out.generations, out.remaining], [2, 0, 1]);
  assert.deepEqual(w.rows('old'), [3, 0, 0], 'partly pruned: already reads as pruned');
  out = await w.prune({batchRows: 2});
  assert.deepEqual([out.showRows, out.generations, out.remaining], [3, 1, 0]);
  assert.deepEqual(w.rows('old'), GONE);
}

// Inside the batch the kept set is checked again: a generation that became kept after the selection loses nothing.
{
  const w = world();
  w.generation('old', 0);
  for (const [run, n] of [['b', 1], ['c', 2], ['pin', 3]]) w.generation(run, n);
  const inner = w.env.DB;
  w.env.DB = {...inner, prepare: inner.prepare, batch: async statements => { sql(w.file, "UPDATE published_epg_authority SET programme_run_id='b'"); return inner.batch(statements); }};
  const out = await w.prune();
  assert.equal(out.showRows, 0);
  assert.deepEqual(w.rows('old'), FULL);
}

// Only a d1 / open authority deletes: any other marker deletes nothing, and the marker is checked again inside each batch.
{
  for (const marker of ["mode='r2'", "cutover='held'"]) {
    const w = world();
    w.generation('old', 0);
    for (const [run, n] of [['b', 1], ['c', 2], ['pin', 3]]) w.generation(run, n);
    sql(w.file, 'UPDATE published_epg_authority SET ' + marker);
    assert.notEqual((await w.prune()).outcome, 'ok', marker);
    assert.deepEqual(w.rows('old'), FULL, marker);
  }
  const w = world();
  w.generation('old', 0, {shows: [-4, -3, -2, -1]});
  for (const [run, n] of [['b', 1], ['c', 2], ['pin', 3]]) w.generation(run, n);
  const inner = w.env.DB;
  let batches = 0;
  w.env.DB = {...inner, prepare: inner.prepare, batch: async statements => { if (++batches === 2) sql(w.file, "UPDATE published_epg_authority SET cutover='held'"); return inner.batch(statements); }};
  const out = await w.prune({batchRows: 2});
  assert.deepEqual([out.showRows, out.generations, out.remaining], [2, 0, 1]);
  assert.deepEqual(w.rows('old'), [2, 0, 0], 'the batch after the marker closed deleted nothing');
}

// The Worker wiring with the flag on: the `prune` unit of the sealed publication and the unstaged publication both reach the step.
{
  const context = loadWorker();
  context.PublishedEpg = PublishedEpg;
  context.DiscoveryAuthority = Authority;
  const call = code => vm.runInContext(code, context);
  const seeded = () => {
    const w = world();
    w.generation('old', 0);
    for (const [run, n] of [['b', 1], ['c', 2], ['pin', 3]]) w.generation(run, n);
    sql(w.file, "UPDATE discovery_authority SET mode='d1', cutover='open'");
    w.env.BUCKET = new MemoryBucket();
    return w;
  };
  const programme = {updatedAt: iso(day(4)), films: []};
  const published = w => sql(w.file, 'SELECT programme_run_id AS run FROM published_epg_authority')[0].run;

  const sealed = seeded();
  const run = {runId: 'new', stage: 'seal', watchlist: [], seal: {phase: 'publish'}};
  const fence = (await PublishedEpg.currentGeneration(sealed.env)).fence;
  await sealed.env.BUCKET.put(call('sealPayloadKey')(run.runId), JSON.stringify({report: programme, watchlist: {films: []}, fence, expectedProgrammeRunId: 'pin'}));
  const answer = await call('sealPublishStep')(sealed.env, run, null);
  assert.equal(answer.seal.published, true);
  assert.equal(published(sealed), 'new');
  assert.deepEqual(sealed.rows('old'), GONE, 'the sealed publication prunes');

  const unstaged = seeded();
  await call('publishEpgGeneration')(unstaged.env, 'new', {'programme.json': programme});
  assert.equal(published(unstaged), 'new');
  assert.deepEqual(unstaged.rows('old'), GONE, 'the unstaged publication prunes');
}

// A storage failure is reported, never thrown.
{
  const w = world();
  w.env.DB = {prepare() { throw new Error('boom'); }, batch() {}};
  assert.equal((await w.prune()).outcome, 'failed');
}
console.log('Published EPG pruning (ADR 0314): off by default, kept set, history proof, bounded and partial steps, batch re-check, d1/open only, Worker wiring');
