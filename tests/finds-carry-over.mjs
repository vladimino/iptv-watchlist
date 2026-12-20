// AIR-976 (ADR 0267, Accepted). Finds carry-over between the programme pin and the first replay of the pinned run.
// Offline sqlite stand-in over the real migration chain; the staged column migration is applied explicitly. Nothing here calls Cloudflare, TMDB, R2 or production D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as PublishedEpg from '../src/published-epg.js';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';

const hour = 3600000, now = Date.now(), from = now - 72 * hour, to = now + 24 * hour;
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const STAGED = fs.readFileSync('migrations/staged/discovery-replayed-mark.sql', 'utf8');
const file = migrated();
const q = value => "'" + String(value).replace(/'/g, "''") + "'";
const env = {DB: d1Standin(file)};

sql(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(A)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z'),(${q(B)},'published','2026-12-20T15:00:00Z','x','2026-12-20T15:00:00Z')`);
sql(file, `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(B)},generation=2,watchlist_generation=2`);
const programme = run => ({runId: run, updatedAt: new Date(now).toISOString(), watchlistCount: 0, films: [{id: 'tmdb_1003', tmdbId: '1003', shows: []}, {id: 'lbx4', tmdbId: null, shows: []}], stats: {}});
for (const run of [A, B]) sql(file, `INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES (${q(run)},'programme',0,${q(JSON.stringify(programme(run)))})`);
// The pinned run B holds two members: tmdb_1003 by key and the Letterboxd id lbx4 (the claim target of tmdb_1004).
sql(file, `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES (${q(B)},'programme',0,'tmdb_1003'),(${q(B)},'programme',1,'lbx4')`);
sql(file, `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:1004','tmdb','1004',1,0),('film:1004','letterboxd','lbx4',1,0)`);

const at = n => ({channel: 'c-' + (n % 7), start: from + (n + 1) * 40 * 60000});
const slot = (run, n, basis, filmId) => { const a = at(n); return `(${q(run)},${q(filmId)},${q(a.channel)},${a.start},${a.start + 2 * hour},${q('Ch' + (n % 7))},${q(basis)},'slot')`; };
const insertShows = list => sql(file, 'INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES ' + list.join(','));
const display = rating => JSON.stringify({predictedRating: rating, probability4Plus: .9, confidence: 'high', stale: false});
const pointerIds = [];
const pointer = (id, rating) => { pointerIds.push(`(${q(id)},${q('pv/' + id)},'sha','2026-12-20T00:00:00.000Z',${q(display(rating))},${rating})`); };

// Run A: 12 catalog Films (tmdb_1001..1012, one slot each, n = film number), the member tmdb_1003 (excluded), tmdb_1004 whose claim reaches the member lbx4 (excluded),
// a non-catalog key (excluded), and tmdb_1005 whose A slot is occupied in B by a title match (that one slot is not carried).
const aRows = [];
for (let n = 1; n <= 12; n++) { aRows.push(slot(A, n, 'discovery', 'tmdb_' + (1000 + n))); pointer('tmdb_' + (1000 + n), 5 - n / 100); }
aRows.push(slot(A, 20, 'discovery', 'lbx9')); pointer('lbx9', 4.9);
insertShows(aRows);
insertShows([slot(B, 5, 'title', 'tmdb_9005')]);
sql(file, 'INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES ' + pointerIds.join(','));
const input = {programmeRunId: B, generation: 2, from, to, now, minRating: 4, minProbability: .7, limit: 16};
const ids = page => page.tmdbIds.join(',');

// 1. The column is absent: nothing is carried and the readers behave as they did (B has no discovery row, so the page is empty).
assert.equal(await PublishedEpg.resolveCarryOver(env, B), null);
assert.equal((await PublishedEpg.readFindsPage(env, input)).tmdbIds.length, 0, 'without the column the pin empties the page, as before');
assert.equal((await PublishedEpg.readCompletedProgramme(env, B)).catalogFilms, undefined);
const bareSignature = await PublishedEpg.assignedShowsSignature(env, B);
assert.match(bareSignature, /^0:/);
const absent = await Authority.markRunReplayed({...env, discoveryLease: {id: 'x'}}, {programmeRunId: B}, {lease: {id: 'x'}});
assert.deepEqual({marked: absent.marked, reason: absent.reason}, {marked: false, reason: 'column_absent'}, 'the writer is inert while the column is absent');

// 2. The staged migration adds the column. No run is marked, so there is still no carry.
sql(file, STAGED);
assert.equal(await PublishedEpg.resolveCarryOver(env, B), null, 'no marked older run: empty carry-over');
assert.equal((await PublishedEpg.readFindsPage(env, input)).tmdbIds.length, 0);

// 3. A is marked replayed: B reads A's eligible rows. Excluded: the member by key, the claim target, the non-catalog key; tmdb_1005's occupied slot.
sql(file, `UPDATE published_epg_generation SET discovery_replayed_at='2026-12-20T10:00:00Z' WHERE programme_run_id=${q(A)}`);
assert.equal(await PublishedEpg.resolveCarryOver(env, B), A);
const carried = await PublishedEpg.readFindsPage(env, input);
assert.equal(ids(carried), '1001,1002,1006,1007,1008,1009,1010,1011,1012', 'carried Films, rating order; the member 1003, the claim 1004, the non-catalog key and the occupied 1005 are not carried');
assert.ok(carried.tmdbIds.every(id => carried.shows.some(row => String(row.film_id) === 'tmdb_' + id)), 'every page Film has its shows from the same statement');
assert.ok(!carried.shows.some(row => String(row.film_id) === 'tmdb_1005'), 'the occupied address is not carried');
const sorted = [...carried.shows].sort((a, b) => Number(a.start_ms) - Number(b.start_ms) || String(a.channel_id).localeCompare(String(b.channel_id)));
assert.deepEqual(carried.shows.map(row => row.start_ms), sorted.map(row => row.start_ms), 'shows are ordered by start');

// 3b. film_id authority route returns the same Films in film_id order.
const byFilmId = await PublishedEpg.readFindsPage(env, {...input, predictionAuthority: 'film_id'});
assert.equal(byFilmId.tmdbIds.length >= 9, true);

// 4. The pinned run wins an address: B assigns tmdb_2001 at A's tmdb_1001 address. The carried 1001 row disappears, the pinned row stays.
const a1 = at(1);
sql(file, `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES (${q(B)},'tmdb_2001',${q(a1.channel)},${a1.start},${a1.start + 2 * hour},'Ch1','discovery','slot')`);
sql(file, `INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES ('tmdb_2001','pv/2001','sha','2026-12-20T00:00:00.000Z',${q(display(4.95))},4.95)`);
const afterPin = await PublishedEpg.readFindsPage(env, input);
assert.ok(afterPin.tmdbIds.includes('2001'), 'a row of the pinned run is served');
assert.ok(!afterPin.tmdbIds.includes('1001'), 'the pinned run took the only address of tmdb_1001; its carried row is gone');
assert.equal(new Set(afterPin.shows.map(row => row.channel_id + '/' + row.start_ms)).size, afterPin.shows.length, 'one Film per address');

// 5. The completed read and the signature follow the same effective set; the report carries the signature of the rows it merged.
const completed = await PublishedEpg.readCompletedProgramme(env, B);
const catalogIds = completed.catalogFilms.map(film => film.id).sort();
assert.deepEqual(catalogIds, ['tmdb_1002', 'tmdb_1006', 'tmdb_1007', 'tmdb_1008', 'tmdb_1009', 'tmdb_1010', 'tmdb_1011', 'tmdb_1012', 'tmdb_2001'].sort());
assert.equal(completed.assignedShowsSignature, await PublishedEpg.assignedShowsSignature(env, B), 'report and signature come from the same effective set');
assert.equal(Object.keys(completed).includes('assignedShowsSignature'), false, 'the signature does not enter the document or its JSON');
assert.equal(JSON.stringify(completed).includes('assignedShowsSignature'), false);
assert.notEqual(completed.assignedShowsSignature, bareSignature);

// 6. Chain A, B, C: C is pinned and unmarked while B is marked; C carries B (the newest marked older run), not A.
sql(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(C)},'published','2026-12-21T00:00:00Z','x','2026-12-21T00:00:00Z')`);
sql(file, `UPDATE published_epg_generation SET discovery_replayed_at='2026-12-20T20:00:00Z' WHERE programme_run_id=${q(B)}`);
assert.equal(await PublishedEpg.resolveCarryOver(env, C), B);
assert.equal(await PublishedEpg.resolveCarryOver(env, B), null, 'a marked pinned run turns the carry-over off');
const offPage = await PublishedEpg.readFindsPage(env, input);
const offOnly = await PublishedEpg.readFindsPage({DB: d1Standin(file)}, {...input});
assert.equal(ids(offPage), ids(offOnly));
assert.deepEqual(offPage.tmdbIds, ['2001'], 'a marked pinned run serves its own rows only');
sql(file, `DELETE FROM published_epg_generation WHERE programme_run_id=${q(C)}`);

// 7. The mark: guarded, write-once, only the pinned run, under the lease.
sql(file, `UPDATE published_epg_generation SET discovery_replayed_at=NULL`);
const db = d1Standin(file);
const mark = (run, stamp) => db.prepare(Authority.REPLAYED_MARK_SQL).bind(stamp, run).run();
const stored = () => sql(file, `SELECT programme_run_id AS id, discovery_replayed_at AS at FROM published_epg_generation ORDER BY id`);
await mark(A, 'not-pinned');
assert.deepEqual(stored().map(row => row.at), [null, null], 'only the pinned run can be marked');
await mark(B, 'first');
await mark(B, 'second');
assert.deepEqual(stored().map(row => row.at), [null, 'first'], 'write-once: the first mark is kept');

// 8. The writer itself, under a real lease and fences: marks the pinned run once, writes nothing for another run, and is inert without the column.
{
 const file2 = migrated();
 sql(file2, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(A)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z'),(${q(B)},'published','2026-12-20T15:00:00Z','x','2026-12-20T15:00:00Z')`);
 sql(file2, `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(B)},generation=2,watchlist_generation=2`);
 sql(file2, "UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1; DROP TABLE IF EXISTS discovery_epg_priority");
 const env2 = {DB: d1Standin(file2), discoveryLease: null};
 const taken = await Authority.acquireLease(env2, {programmeRunId: null});
 env2.discoveryLease = taken.lease;
 const inert = await Authority.markRunReplayed(env2, {programmeRunId: B}, {lease: taken.lease});
 assert.equal(inert.reason, 'column_absent');
 sql(file2, STAGED);
 const other = await Authority.markRunReplayed(env2, {programmeRunId: A, at: '2026-12-20T16:00:00Z'}, {lease: taken.lease});
 assert.deepEqual({marked: other.marked, reason: other.reason}, {marked: false, reason: 'not_pinned'}, 'an unpinned run is not marked');
 const first = await Authority.markRunReplayed(env2, {programmeRunId: B, at: '2026-12-20T16:00:00Z'}, {lease: taken.lease});
 assert.deepEqual({marked: first.marked, at: first.at}, {marked: true, at: '2026-12-20T16:00:00Z'});
 const second = await Authority.markRunReplayed(env2, {programmeRunId: B, at: '2026-12-20T17:00:00Z'}, {lease: taken.lease});
 assert.equal(second.at, '2026-12-20T16:00:00Z', 'write-once: the first mark is kept');
 await assert.rejects(() => Authority.markRunReplayed({...env2, discoveryLease: null}, {programmeRunId: B}, {}), error => error.code === 'discovery_lease');
}

console.log('finds carry-over: all assertions passed');
