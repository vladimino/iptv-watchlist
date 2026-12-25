// AIR-1132 / ADR 0298: the airing history capture in the pointer batch and the one-off backfill. Offline scratch sqlite; nothing calls Cloudflare.
import assert from 'node:assert/strict';
import * as PublishedEpg from '../src/published-epg.js';
import {backfill, parseArgs, CONFIRMATION} from '../scripts/airing-history-backfill.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const H = 3600000;
const T0 = Date.parse('2026-12-20T12:00:00.000Z');
const at = h => T0 + h * H;
const open = file => { sql(file, "UPDATE published_epg_authority SET mode='d1', cutover='open'"); return file; };
const programme = (runId, publishedAt, slots) => {
  const films = new Map();
  for (const [channel, film, start, title = film] of slots) {
    if (!films.has(film)) films.set(film, {id: film, title: film, shows: []});
    films.get(film).shows.push({channelId: channel, channel: channel.toUpperCase(), start: at(start), end: at(start + 1), epgTitle: title, basis: 'title_year', matchReason: null});
  }
  return {runId, updatedAt: new Date(at(publishedAt)).toISOString(), films: [...films.values()]};
};
let expected = null;
const publish = async (env, runId, publishedAt, slots) => {
  const doc = programme(runId, publishedAt, slots);
  const out = await PublishedEpg.publishGeneration(env, {programmeRunId: runId, phase: 'published', publishedAt: doc.updatedAt, expectedProgrammeRunId: expected, programme: doc, watchlist: {films: doc.films.map(f => ({id: f.id}))}});
  expected = runId;
  return out;
};
const rows = file => sql(file, 'SELECT channel_id AS c, start_ms AS s, film_id AS f, epg_title AS t, canonical_film_id AS k FROM airing_history ORDER BY channel_id, start_ms');
const slots = file => rows(file).map(r => [r.c, (r.s - T0) / H, r.f]);
const titled = file => rows(file).map(r => [r.c, (r.s - T0) / H, r.f, r.t]);
const present = file => sql(file, "SELECT name FROM sqlite_master WHERE name='airing_history'").length === 1;

// Inert while the table is absent: publications behave as before.
{
  const file = open(migrated(105)); const env = {DB: d1Standin(file)}; expected = null;
  await publish(env, 'r1', 0, [['a', 'one', -2]]);
  const out = await publish(env, 'r2', 1, [['a', 'one', -2]]);
  assert.equal(out.historyMissed, undefined);
  assert.equal(present(file), false);
  assert.equal(sql(file, 'SELECT programme_run_id AS p FROM published_epg_authority')[0].p, 'r2');
}

// The outgoing run's started slots are captured; the latest capture wins; an unchanged row is not rewritten.
{
  const file = open(migrated()); const env = {DB: d1Standin(file)}; expected = null;
  sql(file, 'CREATE TABLE writes (n INTEGER); CREATE TRIGGER counted AFTER UPDATE ON airing_history BEGIN INSERT INTO writes VALUES (1); END');
  await publish(env, 'r1', 0, [['a', 'one', -2], ['a', 'one', 0], ['b', 'two', -1], ['a', 'one', 0.5], ['a', 'later', 5]]);
  assert.deepEqual(rows(file), [], 'the first publication has no outgoing run');
  await publish(env, 'r2', 1, [['a', 'one', -2], ['b', 'three', -1]]);
  assert.deepEqual(slots(file), [['a', -2, 'one'], ['a', 0, 'one'], ['b', -1, 'two']], 'slots not later than published_at only');
  sql(file, "UPDATE airing_history SET canonical_film_id='kept' WHERE channel_id='a' AND film_id='one' AND start_ms=" + at(-2));
  sql(file, 'DELETE FROM writes');
  await publish(env, 'r3', 2, [['a', 'one', -2]]);
  assert.deepEqual(slots(file).find(x => x[0] === 'b'), ['b', -1, 'three'], 'a later capture naming another Film wins');
  assert.equal(rows(file)[0].k, 'kept', 'a same-film capture without a canonical Film keeps the known one');
  assert.equal(Number(sql(file, 'SELECT COUNT(*) AS n FROM writes')[0].n), 1, 'only the changed slot was rewritten');
  assert.deepEqual(sql(file, "SELECT COUNT(*) AS n FROM airing_history WHERE channel_id='a' AND start_ms=" + at(0))[0].n, 1, 'a removed assignment keeps the earlier row');
}

// The history never blocks a publication.
{
  const file = open(migrated()); const env = {DB: d1Standin(file)}; expected = null;
  await publish(env, 'r1', 0, [['a', 'one', -2]]);
  sql(file, "CREATE TRIGGER broken BEFORE INSERT ON airing_history BEGIN SELECT RAISE(ABORT, 'history broken'); END");
  const logs = []; const log = console.log; console.log = line => logs.push(line);
  let out;
  try { out = await publish(env, 'r2', 1, [['a', 'one', -2]]); } finally { console.log = log; }
  assert.equal(out.historyMissed, true);
  assert.equal(out.pointed, true);
  assert.equal(sql(file, 'SELECT programme_run_id AS p FROM published_epg_authority')[0].p, 'r2');
  assert.ok(logs.some(line => line.includes('airing_history_capture_missed')));
  assert.deepEqual(rows(file), []);
}

// Backfill: dry run writes nothing; apply walks every published run with the same rule, keeps the latest capture and repeats without change.
{
  const file = open(migrated(105)); const env = {DB: d1Standin(file)}; expected = null;
  await publish(env, 'r1', 0, [['a', 'one', -3], ['a', 'one', -2], ['b', 'two', -1], ['a', 'one', 4]]);
  await publish(env, 'r2', 2, [['a', 'one', -2, 'newer'], ['b', 'three', -1], ['c', 'four', 1], ['c', 'four', 6]]);
  const db = d1Standin(file);
  const adapter = {all: async (text, params) => (await db.prepare(text).bind(...params).all()).results, run: async (text, params) => db.prepare(text).bind(...params).run()};
  await assert.rejects(backfill(adapter), /airing_history_absent/);
  sql(file, "CREATE TABLE airing_history (channel_id TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER, channel TEXT, epg_title TEXT, basis TEXT, film_id TEXT NOT NULL, source_lid TEXT, source_tmdb TEXT, canonical_film_id TEXT, PRIMARY KEY (channel_id, start_ms))");
  const dry = await backfill(adapter);
  assert.deepEqual([dry.runs, dry.eligibleRows, rows(file).length], [2, 6, 0]);
  for (const page of [1, 2, 100]) {
    sql(file, 'DELETE FROM airing_history');
    await backfill(adapter, {apply: true, page});
    // (channel, hour, film, title): the newer run's title and Film win; unstarted slots are absent.
    assert.deepEqual(titled(file), [['a', -3, 'one', 'one'], ['a', -2, 'one', 'newer'], ['b', -1, 'three', 'three'], ['c', 1, 'four', 'four']], 'the newer run wins its slot; unstarted slots are absent');
    const snapshot = JSON.stringify(rows(file));
    await backfill(adapter, {apply: true, page});
    assert.equal(JSON.stringify(rows(file)), snapshot, 'a repeat changes nothing');
  }
  assert.throws(() => parseArgs(['--apply']), /confirm/);
  assert.equal(parseArgs(['--apply', '--confirm', CONFIRMATION]).apply, true);
}

console.log('airing history: inert without the table, capture rule, fallback, backfill');
