// AIR-976 (ADR 0267 decision 2). The mark follows the REAL replay path across chunks: only the chunk whose lap reaches the end of the key space may write it; a chunk that stops early, a resting
// slice, a stale pass or a refused pass never does. Local sqlite stand-ins over the first eleven migrations plus the staged column; nothing here calls Cloudflare, TMDB or production D1.
import {addRefColumns,useStandInBinding} from './typed-refs-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
useStandInBinding();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-carry-over-replay-'));
process.on('exit', () => { try { fs.rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ } });
const chain = fs.readdirSync('migrations').filter(name => /^00(0[1-9]|1[01])_.*\.sql$/.test(name)).sort();
const STAGED = fs.readFileSync('migrations/staged/discovery-replayed-mark.sql', 'utf8');
const sql = (file, text) => { const result = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); const out = result.stdout.trim(); return out ? JSON.parse(out) : []; };
const file = path.join(root, 'replay.sqlite');
const built = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + chain.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'), encoding: 'utf8'});
if (built.status !== 0) throw new Error(built.stderr || 'migration failed');
const OLD = 'run-old', NEW = 'run-new', MIN = 60000, START = Date.parse('2026-11-17T12:00:00Z');
const obs = (key, shows) => ({key, title: 'Film ' + key, normalizedTitle: 'film ' + key, year: 2001, durations: [90], shows, seenInLatestSnapshot: true, lastAiring: shows[0].start});
const items = Array.from({length: 6}, (_, n) => obs('k' + n, [{channelId: 'c' + n, channel: 'Channel ' + n, start: START + (n + 1) * 3600000, end: START + (n + 1) * 3600000 + 90 * MIN}]));
sql(file, "UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 addRefColumns(file);
const env = {DB: d1Standin(file), BUCKET: new MemoryBucket(), discoveryLease: null};
const taken = await Authority.acquireLease(env, {programmeRunId: null});
env.discoveryLease = taken.lease;
const ctx = {lease: taken.lease};
await Authority.ingestLedger(env, {programmeRunId: NEW, handoff: true, lease: taken.lease, items: (async function* () { for (const item of items) yield item; })()});
for (const run of [OLD, NEW]) sql(file, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${run}','published','2026-11-1${run === OLD ? 6 : 7}T10:00:00Z','x','2026-11-1${run === OLD ? 6 : 7}T10:00:00Z')`);
sql(file, `UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${NEW}', generation=7`);
for (let n = 0; n < 6; n++) {
 const key = 'tmdb_' + (1000 + n);
 await Authority.upsertAdmissions(env, {[key]: {id: key, tmdbId: String(1000 + n), canonicalIdentity: 'tmdb:' + (1000 + n), title: 'Catalog ' + n, shows: []}}, {lease: taken.lease});
 const next = {status: 'verified', filmId: key, tmdbId: String(1000 + n), canonicalIdentity: 'tmdb:' + (1000 + n), identitySource: 'tmdb_detail', anchor: [90], evidenceKey: Authority.evidenceKey(items[n])};
 assert.deepEqual((await Authority.writeDecisionDelta(env, {[items[n].key]: {previous: null, next}})).written, [items[n].key]);
}
sql(file, STAGED);
const stamp = () => sql(file, `SELECT discovery_replayed_at AS at FROM published_epg_generation WHERE programme_run_id='${NEW}'`)[0].at;
const slots = () => Number(sql(file, `SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='${NEW}' AND basis='discovery'`)[0].n);
// What the Discovery chunk does after its replay slice: mark only a lap that really ended (the predicate is the one `src/discovery.js` calls).
const afterSlice = async result => Authority.replayLapEnded(result) ? Authority.markRunReplayed(env, {programmeRunId: NEW}, ctx) : null;

// 1. A lap that spans chunks: each chunk gets a stop budget for ONE page of two observations (the cursor is carried between chunks). Only the chunk that reaches the end of the key space marks the run.
let after = '', chunks = 0, marks = [];
for (;;) {
 let budget = 3;
 const result = await Authority.replayUnassignedSlots(env, {programmeRunId: NEW, after, limit: 2, shouldStop: () => budget-- <= 0}, ctx);
 chunks++;
 const marked = await afterSlice(result);
 marks.push(marked ? marked.marked : null);
 if (result.complete) break;
 assert.equal(stamp(), null, 'a chunk that stopped before the end of the key space leaves the run unmarked (chunk ' + chunks + ')');
 assert.ok(result.after && result.after !== after, 'the cursor moves between chunks');
 after = result.after;
 assert.ok(chunks < 10, 'the lap ends');
}
assert.ok(chunks >= 3, 'the lap spanned several chunks: ' + chunks);
assert.equal(slots(), 6, 'the replay assigned every slot');
assert.deepEqual(marks.slice(0, -1).every(value => value === null), true);
assert.equal(marks.at(-1), true, 'the chunk that ended the lap wrote the mark');
const first = stamp();
assert.ok(first, 'the run is marked');

// 2. The next lap (a re-lap, after the resting time) is a no-op for the mark: the first value is kept and nothing is written.
const counterBefore = Number(sql(file, 'SELECT generation FROM discovery_authority')[0].generation);
const lap2 = await Authority.replayUnassignedSlots(env, {programmeRunId: NEW, after: '', limit: 50}, ctx);
const counterAfterLap = Number(sql(file, 'SELECT generation FROM discovery_authority')[0].generation);
const again = await afterSlice(lap2);
assert.deepEqual({marked: again.marked, reason: again.reason}, {marked: false, reason: 'already_marked'});
assert.equal(Number(sql(file, 'SELECT generation FROM discovery_authority')[0].generation), counterAfterLap, 'the repeat wrote nothing');
assert.ok(counterBefore <= counterAfterLap);
assert.equal(stamp(), first);

// 3. A stale pass (the pin moved: the replay answers stale and complete), a resting slice and a refused pass never mark. Reset the mark to prove it.
sql(file, `UPDATE published_epg_generation SET discovery_replayed_at=NULL`);
const stale = await Authority.replayUnassignedSlots(env, {programmeRunId: OLD, after: '', limit: 50}, ctx);
assert.equal(stale.stale, true);
assert.equal(await afterSlice(stale), null, 'a stale pass does not mark');
assert.equal(await afterSlice({complete: true, skipped: true}), null, 'a resting slice does not mark');
assert.equal(await afterSlice({complete: false, refused: true}), null, 'a refused pass does not mark');
assert.equal(stamp(), null);
console.log('finds carry-over replay: all assertions passed');
