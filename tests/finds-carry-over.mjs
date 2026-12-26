// AIR-976 (ADR 0267, Accepted). Finds carry-over between the programme pin and the first replay of the pinned run.
// Offline sqlite stand-in over the real migration chain; the staged column migration is applied explicitly. Nothing here calls Cloudflare, TMDB, R2 or production D1.
import {filmPredictionSql} from './finds-film-id-seed.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as PublishedEpg from '../src/published-epg.js';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from './d1-standin.mjs';
import {candidateOwedDay} from '../src/domain/epg-priority-pause.js';
import {flowWorld, migrated, sql} from './prediction-d1-flow-lib.mjs';
import * as PredictionD1 from '../src/prediction-d1.js';
import {STAGE_A_OPEN_SQL,watchedMovieSql} from './stage-a-consumed.mjs';

const hour = 3600000, now = Date.now(), from = now - 72 * hour, to = now + 24 * hour;
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const STAGED = fs.readFileSync('migrations/staged/discovery-replayed-mark.sql', 'utf8');
// The pre-column fixtures are isolated from the moving migration chain: once the owner numbers the migration the chain itself carries the column, so "absent" is made explicitly and the staged file
// is applied only when the column is not there yet.
const columnPresent = f => Number(sql(f, "SELECT COUNT(*) AS n FROM pragma_table_info('published_epg_generation') WHERE name='discovery_replayed_at'")[0].n) === 1;
const withoutColumn = f => { if (columnPresent(f)) sql(f, 'ALTER TABLE published_epg_generation DROP COLUMN discovery_replayed_at'); return f; };
const withColumn = f => { if (!columnPresent(f)) sql(f, STAGED); return f; };
const file = withoutColumn(migrated());
sql(file, STAGE_A_OPEN_SQL);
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
withColumn(file);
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

// 3b. The film_id authority route returns the same Films in the same order, from the relational predictions of the same verdicts.
const relational = (target, n, rating) => sql(target, `INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${n}','tmdb','${n}',1,0);` + filmPredictionSql('film:' + n, n, {rating}));
// Version ratings are half stars: the legacy order of this world (by id) is the same at one rating.
for (let n = 1001; n <= 1012; n++) relational(file, n, 4.5);
const byFilmId = await PublishedEpg.readFindsPage(env, {...input, predictionAuthority: 'film_id'});
assert.equal(ids(byFilmId), ids(carried));
assert.deepEqual(byFilmId.shows, carried.shows);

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

// 8. One snapshot for page and shows, also without a carry run (review of AIR-976, finding 1). A write lands exactly where the old two-statement read had its gap: just before a separate shows
// statement. The read is ONE statement now, so that statement never exists and the page Film keeps its show; a fresh read after the write shows the new state.
{
 const file3 = migrated();
 sql(file3, STAGE_A_OPEN_SQL);
 sql(file3, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(A)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z'),(${q(B)},'published','2026-12-20T15:00:00Z','x','2026-12-20T15:00:00Z')`);
 sql(file3, `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(B)},generation=2,watchlist_generation=2`);
 sql(file3, `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES (${q(B)},'tmdb_2001','c-x',${now - hour},${now + hour},'X','discovery','slot')`);
 sql(file3, `INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES ('tmdb_2001','pv/2001','sha','2026-12-20T00:00:00.000Z',${q(display(4.9))},4.9),('tmdb_1006','pv/1006','sha','2026-12-20T00:00:00.000Z',${q(display(4.8))},4.8)`);
 relational(file3, 2001, 4.5);
 relational(file3, 1006, 4.5);
 let separateShowsStatements = 0, statements = [];
 const hook = text => { statements.push(text); if (/film_id IN \(SELECT value FROM json_each\(\?\)\)/.test(text)) { separateShowsStatements++; sql(file3, `UPDATE published_epg_show SET film_id='tmdb_1006' WHERE programme_run_id=${q(B)}`); } };
 const hooked = {DB: d1Standin(file3, {onQuery: hook})};
 for (const extra of [{}, {predictionAuthority: 'film_id'}]) {
  sql(file3, `UPDATE published_epg_show SET film_id='tmdb_2001' WHERE programme_run_id=${q(B)}`);
  separateShowsStatements = 0; statements = [];
  const one = await PublishedEpg.readFindsPage(hooked, {...input, limit: 1, ...extra});
  assert.equal(separateShowsStatements, 0, 'no separate shows statement exists, so no write can land between the page and its shows');
  assert.equal(statements.filter(text => /published_epg_show/.test(text)).length, 1, 'the page and its shows are ONE statement that touches published_epg_show');
  assert.deepEqual(one.tmdbIds, ['2001']);
  assert.equal(one.shows.length, 1, 'the page Film keeps its show');
  assert.equal(String(one.shows[0].film_id), 'tmdb_2001');
 }
 // A write that lands after the read is visible to the NEXT read and to nobody mid-read.
 sql(file3, `UPDATE published_epg_show SET film_id='tmdb_1006' WHERE programme_run_id=${q(B)}`);
 const fresh = await PublishedEpg.readFindsPage({DB: d1Standin(file3)}, {...input, limit: 1});
 assert.deepEqual(fresh.tmdbIds, ['1006']);
 assert.equal(fresh.shows.length, 1);
}

// 9. The writer itself, under a real lease and fences. The priority table stays; the run must be certified (ADR 0175); repeats and off-pin calls write NOTHING, not even the generation counter.
// Both sides of the 16:55 Madrid arming instant (15:55:00Z in December). The Worker clock (Date.now) and the database clock (the SQLite 'now' the admission statement reads) are
// pinned to the same instant, so the owed day is the one `candidateOwedDay` names for that instant and the test does not depend on the date it runs.
for (const clockIso of ['2026-12-21T15:54:59.000Z', '2026-12-21T15:55:00.000Z']) {
 const clockMs = Date.parse(clockIso);
 const realNow = Date.now;
 Date.now = () => clockMs;
 try {
 const owed = candidateOwedDay(clockMs);
 assert.equal(owed, clockIso.startsWith('2026-12-21T15:54') ? '2026-12-20' : '2026-12-21', 'the arming instant moves the owed day: ' + clockIso);
 const dbClock = sqlText => sqlText
  .split("strftime('%s','now')").join(`'${Math.floor(clockMs / 1000)}'`)
  .split("strftime('%f','now')").join("'00.000'");
 const file2 = withoutColumn(migrated());
 sql(file2, STAGE_A_OPEN_SQL);
 sql(file2, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(A)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z'),(${q(B)},'published','2026-12-20T15:00:00Z','x','2026-12-20T15:00:00Z')`);
 sql(file2, `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(B)},generation=2,watchlist_generation=2`);
 // The Discovery authority is bound to the run by the ledger hand-off before any replay runs; the writer ties the requested run to the lease and to that binding.
 sql(file2, `UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id=${q(B)}, published_programme_run_id=${q(B)} WHERE id=1`);
 const counter = () => Number(sql(file2, 'SELECT generation FROM discovery_authority')[0].generation);
 const env2 = {DB: d1Standin(file2, {rewrite: dbClock}), discoveryLease: null};
 // The pause is armed for the owed day and the pointer names B for that same day; the certificate is the ONLY thing missing, so it is the only possible reason for the refusal.
 sql(file2, `UPDATE published_epg_authority SET madrid_run_key=${q(owed)}, finalized_run_id=NULL; UPDATE discovery_epg_priority SET state='paused', owed_day_key=${q(owed)}, override_day_key=NULL`);
 const early = await Authority.acquireLease(env2, {programmeRunId: B});
 assert.ok(!early.lease, 'no lease before the run is certified: ' + clockIso);
 assert.equal(early.busy?.kind, 'epg_priority', 'refused by the pause, not by another reason: ' + clockIso);
 // The certify batch stamps the certificate and clears the pause for the run; the test states the same facts directly.
 sql(file2, `UPDATE published_epg_authority SET finalized_run_id=${q(B)}; UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL, override_day_key=NULL`);
 const taken = await Authority.acquireLease(env2, {programmeRunId: B});
 assert.ok(taken.lease, 'a certified run gets its lease');
 env2.discoveryLease = taken.lease;
 const ctx = {lease: taken.lease};
 assert.equal(sql(file2, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='discovery_epg_priority'")[0].n, 1, 'the priority table is present');
 const attempt = async (run, extra = {}) => { const before = counter(); const out = await Authority.markRunReplayed(env2, {programmeRunId: run, ...extra}, ctx); return {...out, moved: counter() - before}; };
 const absent = await attempt(B);
 assert.deepEqual({reason: absent.reason, moved: absent.moved}, {reason: 'column_absent', moved: 0});
 withColumn(file2);
 // Defence in depth: if the certificate is not the run's, the writer itself refuses and writes nothing (a held lease from before a re-pin, for instance).
 sql(file2, `UPDATE published_epg_authority SET finalized_run_id=NULL`);
 const uncertified = await attempt(B);
 assert.deepEqual({marked: uncertified.marked, reason: uncertified.reason, moved: uncertified.moved}, {marked: false, reason: 'not_certified', moved: 0});
 sql(file2, `UPDATE published_epg_authority SET finalized_run_id=${q(B)}`);
 // Off-pin run (A, an older generation, even one that is marked): refused, no write, no counter move, no "marked".
 sql(file2, `UPDATE published_epg_generation SET discovery_replayed_at='2026-12-20T10:00:00Z' WHERE programme_run_id=${q(A)}`);
 const offPin = await attempt(A);
 assert.deepEqual({marked: offPin.marked, reason: offPin.reason, moved: offPin.moved}, {marked: false, reason: 'not_pinned', moved: 0});
 assert.equal(sql(file2, `SELECT discovery_replayed_at AS at FROM published_epg_generation WHERE programme_run_id=${q(A)}`)[0].at, '2026-12-20T10:00:00Z');
 // The real transition: one atomic fence batch (the counter moves once), the mark is written once.
 const first = await attempt(B, {at: '2026-12-20T16:00:00Z'});
 assert.deepEqual({marked: first.marked, at: first.at, moved: first.moved}, {marked: true, at: '2026-12-20T16:00:00Z', moved: 1});
 // Repeats are write-free.
 for (const at of ['2026-12-20T17:00:00Z', '2026-12-20T18:00:00Z']) {
  const again = await attempt(B, {at});
  assert.deepEqual({marked: again.marked, reason: again.reason, at: again.at, moved: again.moved}, {marked: false, reason: 'already_marked', at: '2026-12-20T16:00:00Z', moved: 0});
 }
 await assert.rejects(() => Authority.markRunReplayed({...env2, discoveryLease: null}, {programmeRunId: B}, {}), error => error.code === 'discovery_lease');
 } finally { Date.now = realNow; }
}

// 10. Which passes may mark: only a lap that really ended.
for (const [name, result, expected] of [
 ['a completed lap', {complete: true}, true],
 ['a lap that has not reached the end of the key space', {complete: false}, false],
 ['a resting slice', {complete: true, skipped: true}, false],
 ['a stale pass', {complete: true, stale: true}, false],
 ['a refused pass', {complete: false, refused: true}, false],
 ['no result', null, false]]) assert.equal(Authority.replayLapEnded(result), expected, name);

// 11. The Prediction queue pairs its report and its signature (review of AIR-976, finding 3). A same-run report that lost the attached signature (a copy) is never ranked on a signature read from
// another snapshot: the report is reloaded and the pair taken together; when the reload cannot give a pair the basis is stored unverifiable (null), never a foreign hash.
{
 const w = await flowWorld({films: 5, extra: () => ({shows: [{start: now - 10 * 86400000}]})});
 const {records, ctx} = w;
 const programmeOf = attached => { const doc = {runId: 'p1', films: [], catalogFilms: Array.from({length: 5}, (_, i) => ({tmdbId: String(i + 1), shows: [{channelId: 'c', channel: 'C', start: now - 600000, end: now + 7200000, basis: 'discovery'}]}))}; if (attached) Object.defineProperty(doc, 'assignedShowsSignature', {value: attached, enumerable: false}); return doc; };
 let reload = 'paired';
 ctx.PublishedEpg = {
  currentGeneration: async () => ({authority: 'd1', programmeRunId: 'p1', phase: 'published', fence: 'd1:1:p1', generation: 1}),
  // The first read hands out a COPY without the attached signature; a reload hands out the completed read with it (or, in the second case, another copy).
  readDocumentAt: async () => { order.push('report'); readCount++; return readCount === 1 ? programmeOf(null) : programmeOf(reload === 'paired' ? 'paired-sig' : null); },
  assignedShowsSignature: async () => { order.push('signature'); return 'other-snapshot-sig'; }
 };
 let readCount = 0;
 const order = [];
 records.set('sync.json', {runId: 'p1', stage: 'complete'});
 const queueNow = async () => (await PredictionD1.openQueue(w.env)).queue;
 const built = await w.api('queue/reconcile', {});
 assert.equal(built.status, 200, JSON.stringify(built.data).slice(0, 300));
 assert.equal((await queueNow()).showsSignature, 'paired-sig', 'report and signature come from one reload, not from a fresh read of another snapshot');
 assert.notEqual((await queueNow()).showsSignature, 'other-snapshot-sig');
 // A reload that cannot give a pair (another copy): the signature is read BEFORE the reloaded programme, so it is the older of the two, never a hash of a snapshot newer than the report.
 reload = 'copy'; readCount = 0; order.length = 0;
 const unpaired = await w.api('queue/reconcile', {});
 assert.equal(unpaired.status, 200, JSON.stringify(unpaired.data).slice(0, 300));
 const lastSignature = order.lastIndexOf('signature'), lastReport = order.lastIndexOf('report');
 assert.ok(lastSignature >= 0 && lastReport > lastSignature, 'the programme is read after the signature: ' + order.join(','));
 assert.equal((await queueNow()).showsSignature, null, 'an unsigned reload leaves the basis unverifiable (null), never the foreign signature');
 assert.notEqual((await queueNow()).showsSignature, 'other-snapshot-sig');
}

// 12. Acceptance matrix on a real C pin. A and B are marked, C is pinned and unmarked: C carries B (never A); consumed Films are excluded; a mark between resolution and read cannot split the read;
// a generation change between the reads is a fence; the selector adds exactly one probe and one pick statement when the column is present.
{
 const file4 = withColumn(migrated());
 sql(file4, STAGE_A_OPEN_SQL);
 const C4 = C;
 sql(file4, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES (${q(A)},'published','2026-12-19T00:00:00Z','x','2026-12-19T00:00:00Z','2026-12-19T05:00:00Z'),(${q(B)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z','2026-12-20T05:00:00Z'),(${q(C4)},'published','2026-12-21T00:00:00Z','x','2026-12-21T00:00:00Z',NULL)`);
 sql(file4, `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(C4)},generation=3,watchlist_generation=3`);
 const row = (run, n, filmId) => { const a = at(n); return `(${q(run)},${q(filmId)},${q(a.channel)},${a.start},${a.start + 2 * hour},'X','discovery','slot')`; };
 sql(file4, 'INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES ' + [row(A, 1, 'tmdb_1001'), row(A, 2, 'tmdb_1002'), row(B, 11, 'tmdb_3001'), row(B, 12, 'tmdb_3002'), row(B, 13, 'tmdb_3003')].join(','));
 sql(file4, `INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES ` + [['tmdb_1001', 4.99], ['tmdb_1002', 4.98], ['tmdb_3001', 4.9], ['tmdb_3002', 4.8], ['tmdb_3003', 4.7]].map(([id, r]) => `(${q(id)},${q('pv/' + id)},'sha','2026-12-20T00:00:00.000Z',${q(display(r))},${r})`).join(','));
 const input4 = {...input, programmeRunId: C4, generation: 3};
 const env4 = {DB: d1Standin(file4)};
 assert.equal(await PublishedEpg.resolveCarryOver(env4, C4), B, 'the newest marked older run, not A');
 const onC = await PublishedEpg.readFindsPage(env4, input4);
 assert.deepEqual(onC.tmdbIds, ['3001', '3002', '3003'], 'C carries B only');
 assert.ok(onC.tmdbIds.every(id => onC.shows.some(row => String(row.film_id) === 'tmdb_' + id)));
 // Consumed exclusion: a watched Film is not a Find, carried or not.
 sql(file4, watchedMovieSql(3002));
 assert.deepEqual((await PublishedEpg.readFindsPage(env4, input4)).tmdbIds, ['3001', '3003'], 'a consumed Film is excluded from the carried rows');
 // The selector query with the column present: one probe, one pick, one combined page statement.
 const seen = [];
 const counting = {DB: d1Standin(file4, {onQuery: text => { seen.push(text); }})};
 await PublishedEpg.readFindsPage(counting, input4);
 assert.equal(seen.filter(text => /pragma_table_info\('published_epg_generation'\)/.test(text)).length, 1, 'one column probe');
 assert.equal(seen.filter(text => /discovery_replayed_at IS NOT NULL/.test(text) && !/pragma_table_info/.test(text)).length, 1, 'one carry-over pick');
 assert.equal(seen.filter(text => /WITH page AS/.test(text)).length, 1, 'one page-and-shows statement');
 // A mark that lands between the resolution and the page statement does not split the read: the bound pair still serves B, the next read serves C alone.
 let marked = false;
 const racing = {DB: d1Standin(file4, {onQuery: text => { if (!marked && /WITH page AS/.test(text)) { marked = true; sql(file4, `UPDATE published_epg_generation SET discovery_replayed_at='2026-12-21T01:00:00Z' WHERE programme_run_id=${q(C4)}`); } }})};
 const mid = await PublishedEpg.readFindsPage(racing, input4);
 assert.ok(marked && mid.tmdbIds.length === 2 && mid.tmdbIds.every(id => mid.shows.some(row => String(row.film_id) === 'tmdb_' + id)), 'the read bound to the resolved pair stays whole');
 assert.deepEqual((await PublishedEpg.readFindsPage(env4, input4)).tmdbIds, [], 'once C is marked only C is served (it holds no discovery row yet)');
 assert.equal(await PublishedEpg.resolveCarryOver(env4, C4), null);
 // A generation change between the reads is a fence, with or without the carry-over.
 sql(file4, `UPDATE published_epg_generation SET discovery_replayed_at=NULL WHERE programme_run_id=${q(C4)}`);
 let moved = false;
 const fencing = {DB: d1Standin(file4, {onQuery: text => { if (!moved && /WITH page AS/.test(text)) { moved = true; sql(file4, 'UPDATE published_epg_authority SET generation=generation+1'); } }})};
 await assert.rejects(() => PublishedEpg.readFindsPage(fencing, input4), error => error.code === 'published_epg_fence');
 await assert.rejects(() => PublishedEpg.readFindsPage(env4, {...input4, generation: 1}), error => error.code === 'published_epg_fence');
}

console.log('finds carry-over: all assertions passed');
