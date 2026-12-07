// AIR-850 (ADR 0248 decision 12; E2 offline preparation): the EXACT APPLY CANDIDATE for the staged
// availability typed source references, prepared before any number is assigned.
// The candidate is derived mechanically from the reviewed staged bytes: a predecessor guard for the
// then-actual schema version, the staged file VERBATIM (five nullable columns, four partial indexes),
// and the version bump. At preparation time the actual predecessor is v68 (0068 applied 7 Dec 2026),
// so the candidate below reads 68 -> 69; 69 is NOT reserved. When the schema delivery Controller
// assigns the number, predecessor, bump and pins are recomputed and re-reviewed (runbook:
// docs/runbooks/availability-source-refs-apply.md). Nothing here applies to production, merges a
// numbered migration or activates a writer: scratch SQLite only, the staged file stays outside the
// active chain, and the setting stays off by default.
// Proves over the real predecessor chain (0001..0068, built to the predecessor explicitly so a later
// unrelated numbered migration cannot break this fixed worked example) with populated rows:
// wrong-predecessor, duplicate, taken-column and mid-file failures refuse atomically and leave the
// logical snapshot (`.dump`) unchanged; a clean apply keeps every pre-existing row and column and
// leaves every new reference NULL; the four indexes are the ADR predicates and seek; the measured
// index-build cost at volume is recorded (log line, no time assertion); old-column writes and the
// E1a publisher/Discovery paths behave on the candidate schema exactly as on the staged one (E1a
// compatibility fixtures only — they do not prove E1b on-path binding semantics, which the AIR-848
// tests own); and the bounded readback the operator will run returns the expected values.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as Authority from '../src/discovery-authority.js';
import * as PublishedEpg from '../src/published-epg.js';

const STAGED = fs.readFileSync('migrations/staged/availability-source-refs.sql', 'utf8');
// The reviewed E1a bytes (blob 3c3b8a4b71bb2f1888bd11d14b8585b8562a4aa9 at preparation). A change here
// invalidates the E1a proof and this candidate together; re-prove both before numbering.
const STAGED_SHA256 = '2a2977759fe0b8607decde8872e94d83fc0a2081ef739c85fe7fd3173bc62e00';
assert.equal(crypto.createHash('sha256').update(STAGED).digest('hex'), STAGED_SHA256, 'staged bytes are the reviewed E1a bytes');
assert.equal(fs.existsSync('migrations/0069_availability_source_refs.sql'), false, 'no number is reserved by this candidate');
const PREDECESSOR = 68;
const CANDIDATE_VERSION = 69;
const structureGuard = `
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_show')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_stage_row')
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('published_epg_show') WHERE name IN ('source_lid', 'source_tmdb', 'canonical_film_id'))
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('published_epg_stage_row') WHERE name IN ('source_lid', 'source_tmdb'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('published_epg_show_by_film', 'published_epg_show_unbound_tmdb', 'published_epg_show_unbound_lid', 'published_epg_show_reference_less'))`;
const guardFor = predecessor => `INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${predecessor})${structureGuard}
);`;
const tailFor = (predecessor, next) => `CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade
BEFORE UPDATE OF version ON schema_contract
FOR EACH ROW
WHEN NEW.id = 1 AND NEW.version < OLD.version
BEGIN
 SELECT RAISE(ABORT, 'schema_contract_downgrade');
END;

UPDATE schema_contract
SET version = ${next},
    note = 'Schema v${next}: the availability typed source references (AIR-850 candidate for actual predecessor v${predecessor}; number to be assigned by the schema delivery Controller). Additive nullable columns and four partial indexes; existing rows stay reference-less.'
WHERE id = 1 AND version = ${predecessor};`;
const candidateSql = (predecessor = PREDECESSOR, next = CANDIDATE_VERSION) => guardFor(predecessor) + '\n\n' + STAGED + '\n\n' + tailFor(predecessor, next) + '\n';
assert.ok(candidateSql().includes(STAGED), 'the candidate carries the staged DDL verbatim');
assert.match(candidateSql(), /version = 68/, 'candidate predecessor is the actual v68 at preparation');

const runText = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const execText = (file, text) => { const r = runText(file, text); if (r.status !== 0) throw new Error(String(r.stderr)); };
// One transaction mirrors the D1 batch atomicity the production operator relies on: a refused or
// failed file rolls back whole, exactly as the single atomic batch does.
const candidateOutcome = (file, text = candidateSql()) => runText(file, 'BEGIN IMMEDIATE;\n' + text + '\nCOMMIT;\n');
const applyCandidate = (file, text = candidateSql()) => { const r = candidateOutcome(file, text); if (r.status !== 0) throw new Error(String(r.stderr)); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(String(r.stderr)); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const INDEXES = ['published_epg_show_by_film', 'published_epg_show_reference_less', 'published_epg_show_unbound_lid', 'published_epg_show_unbound_tmdb'];
const SHOW_COLUMNS = ['source_lid', 'source_tmdb', 'canonical_film_id'];
const refuseCandidate = (file, label, text) => { const before = dump(file); assert.notEqual(candidateOutcome(file, text).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

const base = migrated(PREDECESSOR);
assert.equal(version(base), PREDECESSOR, 'scratch chain built to the predecessor v68; the staged file is not in the active chain');
const seedPopulated = file => execText(file, `
INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason) VALUES
 ('run-old','abc1','c1',1000,2000,'One','Old','title_year',NULL),
 ('run-new','abc1','c1',3000,4000,'One','New','title_year',NULL),
 ('run-new','tmdb_101','c2',5000,6000,'Two',NULL,'discovery','obs-1');
INSERT INTO published_epg_stage_row (programme_run_id, chunk_index, ordinal, kind, item_ordinal, film_id, channel_id, start_ms) VALUES
 ('stage-1',0,0,'show',0,'abc1','c1',3000),
 ('stage-1',0,1,'member',0,'abc1',NULL,NULL);`);

// ---- A. Wrong predecessor, duplicate and taken shapes refuse atomically ----
const v67 = migrated(67);
assert.equal(version(v67), 67);
refuseCandidate(copyOf(v67), 'wrong predecessor (v67)');
const noContract = copyOf(base); execText(noContract, 'DELETE FROM schema_contract;');
refuseCandidate(noContract, 'missing contract row');
const columnTaken = copyOf(base); execText(columnTaken, 'ALTER TABLE published_epg_show ADD COLUMN source_tmdb TEXT;');
refuseCandidate(columnTaken, 'taken show column');
const stageColumnTaken = copyOf(base); execText(stageColumnTaken, 'ALTER TABLE published_epg_stage_row ADD COLUMN source_lid TEXT;');
refuseCandidate(stageColumnTaken, 'taken stage column');
const indexTaken = copyOf(base); execText(indexTaken, 'CREATE INDEX published_epg_show_reference_less ON published_epg_show (channel_id);');
refuseCandidate(indexTaken, 'taken index name');
const tableMissing = copyOf(base); execText(tableMissing, 'DROP TABLE published_epg_stage_row;');
refuseCandidate(tableMissing, 'missing stage table');

// ---- B. A clean apply over populated rows: preservation, NULL references, exact indexes ----
// A failure after the DDL inside the same transaction rolls the whole file back (batch atomicity).
const atomic = copyOf(base); seedPopulated(atomic);
refuseCandidate(atomic, 'mid-file failure', candidateSql() + "\nINSERT INTO table_that_does_not_exist VALUES (1);\n");
assert.equal(version(atomic), 68, 'the rolled-back apply does not move the version');
assert.equal(sql(atomic, "SELECT COUNT(*) AS n FROM pragma_table_info('published_epg_show') WHERE name IN ('source_lid','source_tmdb','canonical_film_id')")[0].n, 0, 'the rolled-back apply leaves no column');

const populated = copyOf(base); seedPopulated(populated);
const showsBefore = sql(populated, 'SELECT * FROM published_epg_show ORDER BY programme_run_id, start_ms');
const stageBefore = sql(populated, 'SELECT * FROM published_epg_stage_row ORDER BY ordinal');
const objectsBefore = names(populated);
applyCandidate(populated);
assert.equal(version(populated), CANDIDATE_VERSION, 'the candidate bumps the version exactly once');
assert.equal(sql(populated, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1, 'still one contract row');
assert.deepEqual(names(populated).filter(n => !objectsBefore.includes(n)), INDEXES, 'only the four indexes are new objects');
assert.deepEqual(objectsBefore.filter(n => !names(populated).includes(n)), [], 'nothing was removed');
const showColumns = sql(populated, "SELECT name, type, \"notnull\" AS nn, dflt_value AS dflt FROM pragma_table_info('published_epg_show') WHERE name IN ('source_lid','source_tmdb','canonical_film_id') ORDER BY name");
assert.deepEqual(showColumns.map(c => [c.name, c.type, c.nn, c.dflt]), SHOW_COLUMNS.slice().sort().map(name => [name, 'TEXT', 0, null]), 'show columns are nullable TEXT without default');
const stageColumns = sql(populated, "SELECT name, type, \"notnull\" AS nn FROM pragma_table_info('published_epg_stage_row') WHERE name IN ('source_lid','source_tmdb') ORDER BY name");
assert.deepEqual(stageColumns.map(c => [c.name, c.type, c.nn]), [['source_lid', 'TEXT', 0], ['source_tmdb', 'TEXT', 0]], 'stage columns are nullable TEXT');
assert.equal(sql(populated, "SELECT COUNT(*) AS n FROM pragma_table_info('published_epg_stage_row') WHERE name='canonical_film_id'")[0].n, 0, 'the stage row has no canonical Film column');
const showsAfter = sql(populated, 'SELECT * FROM published_epg_show ORDER BY programme_run_id, start_ms');
const stageAfter = sql(populated, 'SELECT * FROM published_epg_stage_row ORDER BY ordinal');
assert.equal(showsAfter.length, showsBefore.length);
for (let i = 0; i < showsAfter.length; i++) {
  for (const c of SHOW_COLUMNS) assert.equal(showsAfter[i][c], null, 'pre-existing show row ' + i + ' keeps NULL in ' + c);
  for (const [k, v] of Object.entries(showsBefore[i])) assert.equal(showsAfter[i][k], v, 'pre-existing show row ' + i + ' keeps ' + k);
}
for (let i = 0; i < stageAfter.length; i++) {
  assert.equal(stageAfter[i].source_lid, null, 'pre-existing stage row ' + i + ' keeps NULL source_lid');
  assert.equal(stageAfter[i].source_tmdb, null, 'pre-existing stage row ' + i + ' keeps NULL source_tmdb');
  for (const [k, v] of Object.entries(stageBefore[i])) assert.equal(stageAfter[i][k], v, 'pre-existing stage row ' + i + ' keeps ' + k);
}
assert.equal(sql(populated, "SELECT sql FROM sqlite_master WHERE name='published_epg_show'")[0].sql.includes('PRIMARY KEY (programme_run_id, film_id, channel_id, start_ms)'), true, 'the key and slot uniqueness are untouched');
refuseCandidate(copyOf(populated), 'second apply');
// An old worker's column list still writes after the schema (nullable, no default to supply).
execText(populated, "INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason) VALUES ('legacy-run','old1','c1',7000,8000,'One','Legacy','title_year',NULL);");
assert.deepEqual(sql(populated, "SELECT source_lid, source_tmdb, canonical_film_id FROM published_epg_show WHERE programme_run_id='legacy-run'"), [{source_lid: null, source_tmdb: null, canonical_film_id: null}], 'a legacy write after the schema stays reference-less');

const norm = text => String(text).replace(/\s+/g, ' ').toLowerCase();
const stored = name => norm(sql(populated, `SELECT sql FROM sqlite_master WHERE name='${name}'`)[0].sql);
assert.match(stored('published_epg_show_by_film'), /\(canonical_film_id, programme_run_id, start_ms\) where canonical_film_id is not null$/);
assert.match(stored('published_epg_show_unbound_tmdb'), /\(programme_run_id, source_tmdb\) where canonical_film_id is null and source_tmdb is not null$/);
assert.match(stored('published_epg_show_unbound_lid'), /\(programme_run_id, source_lid\) where canonical_film_id is null and source_lid is not null$/);
assert.match(stored('published_epg_show_reference_less'), /\(programme_run_id\) where source_lid is null and source_tmdb is null$/);
const plan = (file, query) => { const r = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + query + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(String(r.stderr)); return String(r.stdout).replace(/\s+/g, ' '); };
const seeks = (query, index) => { const p = plan(populated, query); assert.match(p, new RegExp('SEARCH published_epg_show USING (COVERING )?INDEX ' + index), query + ' -> ' + p); assert.doesNotMatch(p, /SCAN published_epg_show|TEMP B-TREE/, query + ' no scan or sort -> ' + p); };
seeks("SELECT * FROM published_epg_show WHERE canonical_film_id='film:1' AND programme_run_id='run-new' AND start_ms>=0 AND start_ms<9 ORDER BY start_ms", 'published_epg_show_by_film');
seeks("SELECT 1 FROM published_epg_show WHERE programme_run_id='run-new' AND source_tmdb='101' AND canonical_film_id IS NULL AND source_tmdb IS NOT NULL LIMIT 1", 'published_epg_show_unbound_tmdb');
seeks("SELECT 1 FROM published_epg_show WHERE programme_run_id='run-new' AND source_lid='abc1' AND canonical_film_id IS NULL AND source_lid IS NOT NULL LIMIT 1", 'published_epg_show_unbound_lid');
seeks("SELECT 1 FROM published_epg_show WHERE programme_run_id='run-new' AND source_lid IS NULL AND source_tmdb IS NULL LIMIT 1", 'published_epg_show_reference_less');
assert.match(plan(populated, "SELECT * FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id='run-new' AND start_ms>=0"), /published_epg_show_by_generation/, 'the existing window driver stays');
// The bounded readback the operator runs after the batch (runbook: availability-source-refs-apply.md).
const readback = file => ({
  version: version(file),
  contractRows: Number(sql(file, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n),
  indexedShowRows: Number(sql(file, "SELECT COUNT(*) AS n FROM published_epg_show INDEXED BY published_epg_show_reference_less WHERE programme_run_id='run-new' AND source_lid IS NULL AND source_tmdb IS NULL")[0].n),
  nonNullRefs: Number(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_show WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL OR canonical_film_id IS NOT NULL')[0].n),
  stageNonNullRefs: Number(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_stage_row WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL')[0].n),
});
assert.deepEqual(readback(populated), {version: CANDIDATE_VERSION, contractRows: 1, indexedShowRows: 2, nonNullRefs: 0, stageNonNullRefs: 0}, 'the bounded readback reads the applied schema and the preserved rows');

// ---- C.populated build cost: measured and logged, never asserted on a clock ----
// The reference-less index covers every pre-existing row, so its build is a full scan of the retained
// shows; the other three predicates match no pre-existing row. The live row count is observed at
// preflight (bounded COUNT) and this measurement scales it; no write-count ceiling is derived from it.
const VOLUME_ROWS = 60000;
const seedVolume = file => execText(file, `
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${VOLUME_ROWS})
INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason)
SELECT 'vol-' || printf('%03d', n / 2000), 'film' || n, 'c' || (n % 40), 1700000000000 + n * 60000, 1700003600000 + n * 60000, 'Channel', 'Title ' || n, 'title_year', NULL FROM seq;`);
const volume = migrated(PREDECESSOR); seedVolume(volume);
const volumeStarted = Date.now(); applyCandidate(volume); const volumeMs = Date.now() - volumeStarted;
assert.equal(version(volume), CANDIDATE_VERSION);
assert.equal(Number(sql(volume, 'SELECT COUNT(*) AS n FROM published_epg_show')[0].n), VOLUME_ROWS, 'every volume row is preserved');
assert.equal(Number(sql(volume, 'SELECT COUNT(*) AS n FROM published_epg_show WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL OR canonical_film_id IS NOT NULL')[0].n), 0, 'every volume row stays reference-less');
// Stepwise timing on a second copy attributes the cost per statement of the staged file itself.
const stepwise = migrated(PREDECESSOR); seedVolume(stepwise);
const alterLines = STAGED.split('\n').filter(line => /^ALTER TABLE/.test(line)).join('\n');
const indexLine = name => STAGED.split('\n').filter(line => line.startsWith('CREATE INDEX ' + name + ' ')).join('\n');
const timed = (label, text) => { const start = Date.now(); execText(stepwise, text); return [label, Date.now() - start]; };
const timings = Object.fromEntries([
  timed('alterColumns', alterLines),
  timed('byFilm', indexLine('published_epg_show_by_film')),
  timed('unboundTmdb', indexLine('published_epg_show_unbound_tmdb')),
  timed('unboundLid', indexLine('published_epg_show_unbound_lid')),
  timed('referenceLess', indexLine('published_epg_show_reference_less')),
]);
for (const name of INDEXES) assert.ok(sql(stepwise, `SELECT COUNT(*) AS n FROM sqlite_master WHERE name='${name}'`)[0].n === 1, name + ' built stepwise');
console.log(JSON.stringify({air850CandidateCost: {rows: VOLUME_ROWS, wholeCandidateMs: volumeMs, stepwiseMs: timings}}));

// ---- D. The E1a writers on the candidate schema: off writes nothing, on writes as staged ----
const memberA = {id: 'abc1', title: 'A', tmdbId: '101', tmdbLink: {status: 'resolved', link: {type: 'movie', id: 101}}, shows: [{channelId: 'c1', channel: 'One', start: 1000, end: 2000, epgTitle: 'A', basis: 'title_year', matchReason: null}]};
const doc = (films, run) => ({runId: run, updatedAt: '2026-12-06T12:00:00.000Z', watchlistCount: films.length, films});
const openAuthority = file => execText(file, "UPDATE published_epg_authority SET mode='d1', cutover='open'");
const legacyProjection = file => sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id');
const publishOn = async (file, setting) => {
  openAuthority(file);
  return PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), ...(setting === undefined ? {} : {AVAILABILITY_SOURCE_REFS: setting})},
    {programmeRunId: 'run-a', phase: 'published', expectedProgrammeRunId: null, programme: doc([memberA], 'run-a'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}}, {now: 0});
};
const legacyFile = copyOf(base);
const legacyOut = await publishOn(legacyFile, undefined);
const legacyShows = legacyProjection(legacyFile);
for (const setting of [undefined, 'off']) {
  const file = copyOf(base); applyCandidate(file);
  const out = await publishOn(file, setting);
  assert.equal(out.generation, legacyOut.generation, 'setting ' + setting + ': the generation moves as before');
  assert.equal(version(file), CANDIDATE_VERSION, 'setting ' + setting + ': publishing does not move the schema version');
  assert.deepEqual(legacyProjection(file), legacyShows, 'setting ' + setting + ': the same published shows as pre-schema');
  assert.deepEqual(sql(file, 'SELECT source_lid, source_tmdb, canonical_film_id FROM published_epg_show'), [{source_lid: null, source_tmdb: null, canonical_film_id: null}], 'setting ' + setting + ': no reference is written');
}
{
  const file = copyOf(base); applyCandidate(file);
  await publishOn(file, 'on');
  assert.deepEqual(legacyProjection(file), legacyShows, 'setting on: the legacy columns are identical');
  assert.deepEqual(sql(file, 'SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show ORDER BY film_id'),
    [{film_id: 'abc1', source_lid: 'abc1', source_tmdb: '101', canonical_film_id: null}], 'setting on: references where evidenced, canonical Film never written by E1a');
}
// Discovery assignment (member Film) on the candidate schema, condensed from the E1a matrix: the
// legacy rows are the same with the setting off, and carry the references with it on. E1a
// compatibility fixture only — E1b on-path binding semantics are proven by the AIR-848 tests.
const RUN = 'run-d', MIN = 60000, START = Date.parse('2026-11-15T12:00:00Z');
const slotShows = (...items) => items.map(([channelId, hours, minutes]) => ({channelId, channel: 'Channel ' + channelId, start: START + hours * 3600000, end: START + hours * 3600000 + minutes * MIN}));
const obs = (key, extra = {}) => ({key, title: 'Film ' + key, normalizedTitle: 'film ' + key, year: 2001, durations: [90], shows: slotShows(['c', 1, 90], ['d', 2, 90]), seenInLatestSnapshot: true, lastAiring: START + 3600000, ...extra});
async function discoveryWorld(setting) {
  const file = copyOf(base); applyCandidate(file);
  // The full chain carries the EPG priority pause; this smoke is not about it (the code supports its absence).
  execText(file, "UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1; DROP TABLE discovery_epg_priority");
  const env = {DB: d1Standin(file), BUCKET: new MemoryBucket(), discoveryLease: null, ...(setting === undefined ? {} : {AVAILABILITY_SOURCE_REFS: setting})};
  const taken = await Authority.acquireLease(env, {programmeRunId: null});
  env.discoveryLease = taken.lease;
  const item = obs('a');
  await Authority.ingestLedger(env, {programmeRunId: RUN, handoff: true, lease: taken.lease, items: (async function* () { yield item; })()});
  execText(file, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z');
INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',0,'mem1');
INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId: RUN, films: [{id: 'mem1', tmdbId: '101', shows: []}]})}');
UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7;`);
  return {file, env, item};
}
const decision = item => ({status: 'verified', filmId: 'mem1', tmdbId: '101', canonicalIdentity: 'tmdb:101', identitySource: 'tmdb_detail', anchor: [90], evidenceKey: Authority.evidenceKey(item)});
const legacyRows = file => sql(file, 'SELECT film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY start_ms, channel_id');
const refRows = file => sql(file, 'SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show ORDER BY start_ms, channel_id');
let referenceRows = null;
for (const setting of [undefined, 'on']) {
  const world = await discoveryWorld(setting);
  await Authority.writeDecisionDelta(world.env, {a: {previous: null, next: decision(world.item)}});
  assert.equal((await Authority.assignObservationSlots(world.env, {observationKey: 'a'})).outcomes.assigned, 2, 'setting ' + setting + ': assigns as before');
  if (referenceRows === null) referenceRows = legacyRows(world.file);
  assert.deepEqual(legacyRows(world.file), referenceRows, 'setting ' + setting + ': the same legacy columns');
  const on = setting === 'on';
  assert.deepEqual(refRows(world.file), [
    {film_id: 'mem1', source_lid: on ? 'mem1' : null, source_tmdb: on ? '101' : null, canonical_film_id: null},
    {film_id: 'mem1', source_lid: on ? 'mem1' : null, source_tmdb: on ? '101' : null, canonical_film_id: null},
  ], 'setting ' + setting + ': member references only with the setting on');
  assert.equal(version(world.file), CANDIDATE_VERSION, 'setting ' + setting + ': assigning does not move the schema version');
}

console.log('availability source refs apply candidate (AIR-850): predecessor/duplicate/atomic refusals, populated preservation with NULL references, four index plans, measured build cost, publisher and Discovery compatibility on the candidate schema, bounded readback');
