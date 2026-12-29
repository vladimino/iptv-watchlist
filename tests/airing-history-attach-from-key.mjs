// AIR-1278: the --from-key attach of airing_history rows whose key has no attached row, on the real migration chain and through the production transport. Offline scratch sqlite; nothing calls Cloudflare.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import {attach, revert, parseArgs, guardedBatches, meteredFetch, readManifest, writeManifest, ATTACH_SQL, FILM_SLOTS_SQL, CONFIRMATION} from '../scripts/airing-history-attach.mjs';
import {renderSql, createD1Adapter} from '../scripts/d1-adapter.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {scratchDir} from './scratch-dir.mjs';

const AT = '2026-12-01T00:00:00.000Z';
const DAY = 86400000, T0 = Date.parse('2026-12-10T22:30:00.000Z'); // 23:30 in Madrid
const q = v => v == null ? 'NULL' : "'" + v + "'";

// The production transport (createD1Adapter) over an offline fake of the D1 HTTP API.
const transport = (file, cost) => {
  const run = (text, json) => {
    const result = sqliteSync([...(json ? ['-json'] : []), '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
    if (result.status !== 0) throw new Error(result.stderr);
    return json && result.stdout.trim() ? JSON.parse(result.stdout) : [];
  };
  const fake = async (url, {body}) => {
    const {sql: one, batch} = JSON.parse(body);
    const result = (batch || [{sql: one}]).map(item => {
      const results = run(item.sql, /^\s*(select|with a\(j\) as \(select [^]*\) select)\b/i.test(item.sql) && !/\)\s*UPDATE airing_history/.test(item.sql));
      return {success: true, results, meta: {rows_read: results.length, rows_written: 0}};
    });
    return {ok: true, status: 200, json: async () => ({success: true, result})};
  };
  return createD1Adapter({target: {accountId: 'x', apiToken: 'x', endpoint: 'http://offline', maxBatchStatements: 100, maxBatchBytes: 1 << 20}, databaseId: 'x', fetchImpl: cost ? meteredFetch(fake, cost) : fake});
};

const world = () => {
  const file = migrated();
  sql(file, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
  return file;
};
const film = (file, id) => sql(file, `INSERT INTO film (id,contract_version,updated_at) VALUES ('film:${id}',1,'${AT}'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:${id}',1,'${AT}')`);
const claim = (file, id, scheme, value, trusted = 1, conflicting = 0) => sql(file, `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','${scheme}','${value}',${trusted},${conflicting})`);
const redirect = (file, from, to) => sql(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:${from}','film:${to}','${AT}')`);
let slots = 0;
const row = (file, name, key, {day = 0, canonical = null, title = null, lid = null, tmdb = null} = {}) =>
  sql(file, `INSERT INTO airing_history (channel_id,start_ms,channel,epg_title,basis,film_id,source_lid,source_tmdb,canonical_film_id) VALUES ('${name}',${T0 + day * DAY + (slots++ % 2) * 1000},'N',${q(title)},'${/^tmdb_/.test(key) ? 'discovery' : 'title_year'}','${key}',${q(lid)},${q(tmdb)},${q(canonical)})`);
const state = file => Object.fromEntries(sql(file, 'SELECT channel_id AS c, canonical_film_id AS f FROM airing_history ORDER BY c').map(r => [r.c, r.f]));
const manifestFile = () => path.join(scratchDir('iptv-airing-from-key-'), 'manifest.jsonl');

const file = world();
for (const id of ['m', 't', 'l', 'conf', 'merged', 'oldw', 'gone', 'amb1', 'amb2', 'c1', 'c2', 'veto', 'w']) film(file, id);
claim(file, 't', 'tmdb', '11'); claim(file, 'l', 'letterboxd', 'LLL1'); claim(file, 'm', 'tmdb', '12'); claim(file, 'gone', 'tmdb', '13');
claim(file, 'amb1', 'tmdb', '14', 0); claim(file, 'amb2', 'tmdb', '14', 0); claim(file, 'veto', 'letterboxd', 'VVV1'); claim(file, 'veto', 'tmdb', '15');
claim(file, 'w', 'letterboxd', 'WWW1'); claim(file, 'c1', 'tmdb', '16'); claim(file, 'conf', 'tmdb', '17', 1, 1);
redirect(file, 'merged', 'm'); redirect(file, 'oldw', 'w');
redirect(file, 'c1', 'c2'); redirect(file, 'c2', 'c1'); // a broken (cyclic) redirect
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
sql(file, `INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES ('${sha('k')}','film:veto','letterboxd_lid','VVV1','same_work','tmdb_movie','15','refutes','ratings_diary','page_check','${sha('root')}',NULL,NULL,'${AT}','live','req','${AT}',NULL)`);
// The removed Film and the current Watchlist (triggers of the writers' fences are not under test).
sql(file, `INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('r1','film:gone','remove',NULL,'site','${AT}')`);
for (const t of sql(file, "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name LIKE 'watchlist%'")) sql(file, 'DROP TRIGGER ' + t.name);
sql(file, `INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES ('s','a',1,'${sha('l')}','${AT}');
INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES ('s',1,'x','${AT}','${AT}',1,'${sha('l')}',0);
INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,url) VALUES ('s',0,'WWW1','W','u');
INSERT OR REPLACE INTO watchlist_current (id,version,snapshot_id,list_sha256,film_count,effects_drained_version,mirror_attempts,revision,updated_at) VALUES (1,1,'s','${sha('l')}',1,1,0,1,'${AT}')`);

row(file, 'tmdb', 'tmdb_11', {tmdb: '11'}); // no attached sibling, no title
row(file, 'tmdb-bare', 'tmdb_11', {day: 1});
row(file, 'lid', 'LLL1', {title: 'Some', lid: 'LLL1'});
row(file, 'merged', 'tmdb_12', {tmdb: '12'});
row(file, 'removed', 'tmdb_13', {tmdb: '13'});
row(file, 'ambiguous', 'tmdb_14', {tmdb: '14'});
row(file, 'cycle', 'tmdb_16', {tmdb: '16'});
row(file, 'conflicting', 'tmdb_17', {tmdb: '17'});
row(file, 'unknown', 'tmdb_999');
row(file, 'veto', 'VVV1', {lid: 'VVV1', tmdb: '15'});
row(file, 'refs-a', 'tmdb_18', {tmdb: '19'}); row(file, 'refs-b', 'tmdb_18');
row(file, 'watch-held', 'WWW1', {canonical: 'film:oldw', title: 'W', lid: 'WWW1'});
row(file, 'watch-new', 'tmdb_20', {day: 0, tmdb: '20'});
claim(file, 'w', 'tmdb', '20');
row(file, 'watch-later', 'tmdb_20', {day: 3, tmdb: '20'});

const before = state(file);
const catalogue = () => JSON.stringify(['film', 'film_external_id', 'film_redirect', 'film_catalog_removal_decision', 'watchlist_member'].map(t => sql(file, 'SELECT * FROM ' + t)));
const catalogueBefore = catalogue();
const cost = {rowsRead: 0, rowsWritten: 0};
const adapter = transport(file, cost);

// Without --from-key nothing changes: a key without an attached row stays skipped.
const plain = await attach(adapter);
assert.equal(plain.skipped.noAttachedRow, 14);
assert.equal(plain.attachable, 0);

let planned = null;
const dry = await attach(adapter, {fromKey: true, planOut: rows => { planned = rows; }});
assert.deepEqual(state(file), before, 'a dry run writes nothing');
assert.deepEqual(dry.skipped, {noAttachedRow: 0, ambiguousKey: 0, brokenRedirect: 0, sourceRefConflict: 2, resolverUnattached: 5, resolverOtherFilm: 0, otherTitle: 0}, JSON.stringify(dry.resolverReasons));
assert.equal(Object.values(dry.resolverReasons).reduce((a, b) => a + b), 5);
assert.equal(dry.attachable, 7);
assert.deepEqual(dry.attach, {films: 5, keys: 5, rows: 7, tmdbKeyRows: 6, filmsWithSeveralKeys: 0});
assert.deepEqual(dry.removed, {films: 1, keys: 1, rows: 1});
assert.deepEqual(dry.watchlist, {films: 1, keys: 1, rows: 2});
assert.equal(dry.redirectTargets, 2);
// 23:30 Madrid slots: the held one is on the same Madrid day as the first new one.
assert.deepEqual(dry.watchlistExamples.map(e => [e.filmId, e.slotsBefore, e.slotsAdded, e.daysBefore, e.daysAfter]), [['film:w', 1, 2, 1, 2]]);
assert.equal(planned.length, 7);
assert.deepEqual(planned.find(line => line[0] === 'tmdb').slice(3), ['film:t', [null, '11', null, 'discovery']], 'the before-image');
assert.ok(cost.rowsRead > 0);

// An identity correction and a capture between the plan and the statement: those rows are not written.
const env = {DB: d1Standin(file)};
const manifest = manifestFile(), keep = writeManifest(manifest);
const racing = change => { let done = false; return lines => { keep(lines); if (!done) change(); done = true; }; };
// The rows of one resolution group share its capture: a claim that moves cancels the group, never writes a stale Film.
const moved = await attach(adapter, {apply: true, fromKey: true, record: racing(() => sql(file, "UPDATE film_external_id SET conflicting=1 WHERE value='LLL1'"))});
assert.deepEqual([moved.selected, moved.verified, moved.ok], [7, 0, false]);
assert.deepEqual(state(file), before, 'a claim that moved writes nothing');
sql(file, "UPDATE film_external_id SET conflicting=0 WHERE value='LLL1'");
const first = await attach(adapter, {apply: true, fromKey: true, record: racing(() => sql(file, "UPDATE airing_history SET epg_title='Captured' WHERE channel_id='merged'"))});
assert.deepEqual([first.selected, first.verified, first.ok], [7, 6, false]);
assert.equal(state(file).merged, null, 'a row that changed writes nothing');
assert.equal(state(file).removed, 'film:gone', 'a removed Film keeps its history');
assert.equal(state(file)['watch-held'], 'film:oldw', 'an attached row is never rewritten');

// The repeat run picks up exactly the rest, then writes nothing.
const second = await attach(adapter, {apply: true, fromKey: true, record: keep});
assert.deepEqual([second.selected, second.verified, second.ok, second.after.attachable], [1, 1, true, 0]);
assert.deepEqual([state(file).tmdb, state(file).merged, state(file)['watch-later']], ['film:t', 'film:m', 'film:w']);
const third = await attach(adapter, {apply: true, fromKey: true, record: keep});
assert.deepEqual([third.selected, third.statements], [0, 0]);
assert.equal(catalogue(), catalogueBefore, 'no catalogue, claim, removal or Watchlist change');
assert.equal((await revert(adapter, readManifest(manifest))).ok, true);
assert.deepEqual(state(file), before, 'revert restores the before-image');

// A canary that splits a key resumes, although the rest of the key now has an attached sibling and no title.
const canary = await attach(adapter, {apply: true, fromKey: true, limit: 1, batch: 1, record: keep});
assert.deepEqual([canary.selected, canary.verified, canary.after.attachable], [1, 1, 6]);
const rest = await attach(adapter, {apply: true, fromKey: true, batch: 2, record: keep});
assert.deepEqual([rest.selected, rest.statements, rest.ok], [6, 3, true]);

// A publication (the real capture) between the plan and the statement wins over the planned row.
{
  const world2 = world();
  film(world2, 't'); claim(world2, 't', 'tmdb', '11');
  sql(world2, "UPDATE published_epg_authority SET mode='d1', cutover='open'");
  const env2 = {DB: d1Standin(world2)};
  let expected = null;
  const publish = async (runId, title) => {
    const at = T0 - DAY;
    const doc = {runId, updatedAt: new Date(T0).toISOString(), films: [{id: 'one', title, shows: [{channelId: 'a', channel: 'A', start: at, end: at + 1000, epgTitle: title, basis: 'title_year', matchReason: null}]}]};
    await PublishedEpg.publishGeneration(env2, {programmeRunId: runId, phase: 'published', publishedAt: doc.updatedAt, expectedProgrammeRunId: expected, programme: doc, watchlist: {films: [{id: 'one'}]}});
    expected = runId;
  };
  await publish('r1', 'x');
  sql(world2, `INSERT INTO airing_history (channel_id,start_ms,film_id,source_tmdb) VALUES ('a',${T0 - DAY},'tmdb_11','11')`);
  const out = await attach(transport(world2), {apply: true, fromKey: true, record: async () => { await publish('r2', 'y'); }});
  assert.deepEqual([out.selected, out.verified, out.ok], [1, 0, false]);
  assert.deepEqual(sql(world2, 'SELECT film_id AS k, canonical_film_id AS f FROM airing_history'), [{k: 'one', f: null}]);
}

// Bounded statements, indexed seeks, arguments.
const many = Array.from({length: 1000}, (_, i) => ({row: ['channel'.repeat(10), i, 'tmdb_1', 'film:t'], before: [null, '1', null, 'discovery'], captures: [JSON.stringify({big: 'x'.repeat(900), i})]}));
const parts = guardedBatches(many, 1000);
assert.equal(parts.flat().length, 1000);
assert.ok(parts.length > 1 && parts.every(part => Buffer.byteLength(ATTACH_SQL) + part.reduce((n, item) => n + item.captures[0].length + 100, 0) <= 90000));
const explain = async (text, bound) => (await env.DB.prepare('EXPLAIN QUERY PLAN ' + renderSql(text, [bound])).all()).results.map(r => r.detail).join('\n');
assert.match(await explain(ATTACH_SQL, '{"c":[],"t":[]}'), /SEARCH airing_history USING PRIMARY KEY/);
assert.match(await explain(FILM_SLOTS_SQL, '["film:w"]'), /airing_history_by_film/);
assert.equal(parseArgs(['--from-key', '--plan-out', 'p']).fromKey, true);
assert.throws(() => parseArgs(['--apply', '--confirm', CONFIRMATION, '--manifest', 'x', '--plan-out', 'x']), /usage/);

console.log('airing history attach from key: typed identity, vetoes, removed Films, races, resume, revert');
