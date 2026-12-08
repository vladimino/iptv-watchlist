// AIR-881 (review of PR 1387, P1.3): replay, binder and selection cost on the DEPLOYED shape: the full migration chain plus the staged availability-source-refs migration, `AVAILABILITY_SOURCE_REFS=on`
// and the binding module, with high-fanout observations and slots that are already committed. Counts come from the D1 stand-in's own executed-call counters: standalone requests, batch calls and the statements
// inside batches, kept apart (a batch is ONE D1 query however many statements it holds). The scaffold is that of tests/availability-binding-discovery.mjs. Nothing here calls Cloudflare, TMDB or production D1.
// Asserted: invariants and progress, never throughput or a wall clock. The 251/6/224 figures of tests/discovery-replay-statement-cost.mjs are a legacy (migrations 0001-0011, no source refs, replay alone) baseline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as Authority from '../src/discovery-authority.js';
import * as Binding from '../src/availability-binding.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-availability-binding-discovery-'));
process.on('exit', () => { try { fs.rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ } });
const chain = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name) && Number(name.slice(0, 4)) <= 68).sort();
// The numbered availability migration is applied explicitly on the <=68 prefix (its guard requires v68).
const NUMBERED = fs.readFileSync('migrations/0069_availability_source_refs.sql', 'utf8');
const sqlite = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const rows = (file, text) => { const r = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : []; };
const plan = (file, query) => { const r = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + query + ';', encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout).replace(/\s+/g, ' '); };
const OPEN_FILM_PERSON = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
const base = path.join(root, 'base.sqlite');
sqlite(base, chain.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite(base, OPEN_FILM_PERSON);
sqlite(base, NUMBERED);
const AT = '2026-12-06T10:00:00.000Z';
const q = value => value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'";
function film(file, id, {tmdb = null, lid = null} = {}) {
  sqlite(file, `INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
    + (tmdb ? `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'tmdb',${q(tmdb)},1,0);` : '')
    + (lid ? `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'letterboxd',${q(lid)},1,0);` : ''));
}
const RUN = 'run-d', MIN = 60000, START = Date.parse('2026-11-15T12:00:00Z');
const slotShows = (...items) => items.map(([channelId, hours, minutes]) => ({channelId, channel: 'Channel ' + channelId, start: START + hours * 3600000, end: START + hours * 3600000 + minutes * MIN}));
const obs = (key, extra = {}) => ({key, title: 'Film ' + key, normalizedTitle: 'film ' + key, year: 2001, durations: [90], shows: slotShows(['c', 1, 90]), seenInLatestSnapshot: true, lastAiring: START + 3600000, ...extra});
let copies = 0;
async function discoveryWorld(items, {setting = 'on', members = [['mem1', '101']], seed = () => {}} = {}) {
  const file = path.join(root, 'd-' + (copies++) + '.sqlite');
  fs.copyFileSync(base, file);
  sqlite(file, "UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1; DROP TABLE discovery_epg_priority");
  seed(file);
  const env = {DB: d1Standin(file), BUCKET: new MemoryBucket(), discoveryLease: null, ...(setting === null ? {} : {AVAILABILITY_SOURCE_REFS: setting})};
  const taken = await Authority.acquireLease(env, {programmeRunId: null});
  env.discoveryLease = taken.lease;
  await Authority.ingestLedger(env, {programmeRunId: RUN, handoff: true, lease: taken.lease, items: (async function* () { for (const item of items) yield item; })()});
  sqlite(file, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z');
${members.map(([id], i) => `INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',${i},'${id}');`).join('\n')}
INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId: RUN, films: members.map(([id, tmdbId]) => ({id, tmdbId, shows: []}))})}');
UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7;`);
  return {file, env, context: {lease: taken.lease}};
}
const decision = (item, extra = {}) => ({status: 'verified', filmId: 'mem1', tmdbId: '101', canonicalIdentity: 'tmdb:101', identitySource: 'tmdb_detail', anchor: [90], evidenceKey: Authority.evidenceKey(item), ...extra});

// ---- Scenario: 120 observations, half with 6 slots (high fanout), half with 2; every observation verified on a catalog Film that resolves to a canonical Film ----
const OBSERVATIONS = 120;
const items = [], slotsTotal = {n: 0};
for (let n = 1; n <= OBSERVATIONS; n++) {
  const slots = n % 2 ? 6 : 2;
  items.push(obs('o' + String(n).padStart(3, '0'), {shows: slotShows(...Array.from({length: slots}, (_, i) => ['c' + n + '_' + i, 1 + i * 2, 90]))}));
  slotsTotal.n += slots;
}
const world = await discoveryWorld(items, {members: [], seed: file => { for (let n = 1; n <= OBSERVATIONS; n++) film(file, 'film:t' + n, {tmdb: String(1000 + n)}); }});
const {file, env} = world;
for (let at = 0; at < items.length; at += 30) {
  const group = items.slice(at, at + 30), admissions = {}, delta = {};
  group.forEach((item, i) => {
    const tmdb = String(1000 + at + i + 1);
    admissions['tmdb_' + tmdb] = {id: 'tmdb_' + tmdb, tmdbId: tmdb, canonicalIdentity: 'tmdb:' + tmdb, title: 'Catalog ' + tmdb};
    delta[item.key] = {previous: null, next: decision(item, {filmId: 'tmdb_' + tmdb, tmdbId: tmdb, canonicalIdentity: 'tmdb:' + tmdb})};
  });
  await Authority.upsertAdmissions(env, admissions, {lease: env.discoveryLease});
  assert.equal((await Authority.writeDecisionDelta(env, delta)).written.length, group.length);
}
const ctx = {...world.context, availabilityBinding: Binding};
const db = env.DB;
const batchSizes = [];
// The stand-in's counters are cumulative; the batch-size hook records every executed batch. A stand-in wrapper with the hook is installed on a fresh handle over the same file.
const counted = d1Standin(file, {onBatch(statements) { batchSizes.push(statements.length); }});
const countedEnv = {...env, DB: counted};
const snap = () => ({requests: counted.calls.queries, batches: counted.calls.batches, batched: counted.calls.statements});
const since = start => { const now = snap(); return {requests: now.requests - start.requests, batches: now.batches - start.batches, batchedStatements: now.batched - start.batched, preparedAndExecuted: now.requests - start.requests + now.batched - start.batched}; };
const add = (total, row) => { for (const key of Object.keys(row)) total[key] = (total[key] || 0) + row[key]; return total; };

// 1. Replay (active binding): page by page until the lap ends.
const replay = {pages: 0, outcomes: {assigned: 0}, usage: {}};
let cursor = '', complete = false;
while (!complete) {
  const start = snap();
  let started = 0;
  const page = await Authority.replayUnassignedSlots(countedEnv, {programmeRunId: RUN, after: cursor, beforePage: () => { started++; }, shouldStop: () => started >= 2}, ctx);
  add(replay.usage, since(start));
  replay.pages++;replay.outcomes.assigned += page.outcomes.assigned;
  cursor = page.after;complete = page.complete;
  assert.ok(replay.pages < 100, 'the lap terminates');
}
const assigned = Number(rows(file, `SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='${RUN}' AND basis='discovery'`)[0].n);
const unbound = Number(rows(file, `SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='${RUN}' AND basis='discovery' AND canonical_film_id IS NULL`)[0].n);
assert.equal(assigned, slotsTotal.n, 'progress: every eligible slot of the lap is committed');
assert.equal(unbound, 0, 'progress: every committed slot carries its canonical Film');
assert.ok(replay.usage.batches > 0 && replay.usage.batchedStatements >= slotsTotal.n, 'one insert statement per slot, inside batches: ' + JSON.stringify(replay.usage));
assert.ok(replay.usage.batches < replay.usage.batchedStatements, 'a batch holds many statements but is one D1 query');
assert.ok(batchSizes.length > 0 && Math.max(...batchSizes) <= Authority.STATEMENT_CAP, 'no batch passes the statement cap: ' + Math.max(...batchSizes));

// 2. Slots already committed: a second lap writes nothing and sends no batch.
const again = {usage: {}, assigned: 0};
{
  const start = snap();
  let lapDone = false, after = '';
  while (!lapDone) {
    const page = await Authority.replayUnassignedSlots(countedEnv, {programmeRunId: RUN, after}, ctx);
    again.assigned += page.outcomes.assigned;after = page.after;lapDone = page.complete;
  }
  again.usage = since(start);
}
assert.equal(again.assigned, 0, 'already committed slots are not written again');
assert.equal(again.usage.batches, 0, 'a lap over committed slots sends no batch: ' + JSON.stringify(again.usage));

// 3. Binder over rows that are all bound: inert in effect, no write, lap completes.
const binderStart = snap();
const bound = await Authority.bindUnattachedRows(countedEnv, {programmeRunId: RUN}, ctx);
const binder = since(binderStart);
assert.equal(bound.inert, false, 'the active binder runs on the deployed shape');
assert.ok(bound.complete === true && bound.written === 0 && binder.batches === 0, 'binder: complete, nothing to attach, no batch: ' + JSON.stringify({bound, binder}));

// 4. Preflight selection: bounded by its own constants, independent of the slot count.
const selectStart = snap();
const selected = await Authority.selectActionableObservations(countedEnv, {now: START + 3 * 3600000, pageSize: 80, touchLimit: 38});
const selection = since(selectStart);
assert.ok(selected.queries <= Authority.SELECT_QUERIES + 2 && selection.requests <= 40 && selection.batches === 0, 'selection is bounded and read-only: ' + JSON.stringify({queries: selected.queries, selection}));

console.log(JSON.stringify({scenario: {observations: OBSERVATIONS, slots: slotsTotal.n, fanout: '6 and 2'}, replay: {pages: replay.pages, ...replay.usage}, replayOverCommitted: again.usage, binder, selection, maxBatch: Math.max(...batchSizes), cap: Authority.STATEMENT_CAP}));
console.log('discovery-active-replay-cost ok');
