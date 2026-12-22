import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-846 (ADR 0248 decisions 2, 9 and 12; E1a): the typed source references of published show rows, now carried by the numbered migration 0069 (provisional E2 package, AIR-850) and applied here on the v68 predecessor slice.
// Offline scratch sqlite only. Nothing here calls Cloudflare, TMDB or production D1.
// Proves: the migration refuses what it must and, over a populated database, leaves every existing reference NULL; the four partial indexes are the ones the probes seek;
// the publisher and Discovery write references ONLY when the setting is `on` AND the columns exist, and every other combination is byte for byte today's behaviour.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as Authority from '../src/discovery-authority.js';
import * as PublishedEpg from '../src/published-epg.js';
// The writer of main before AIR-851, frozen verbatim (git 6fd791a): the predecessor of the chunk layout, used to resume and be resumed across the layout change.
import * as Predecessor from './fixtures/published-epg-predecessor-air-851.mjs';
import vm from 'node:vm';
import {nonFunctional} from './suite-gate.mjs';

const NUMBERED = fs.readFileSync('migrations/0069_availability_source_refs.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const INDEXES = ['published_epg_show_by_film', 'published_epg_show_reference_less', 'published_epg_show_unbound_lid', 'published_epg_show_unbound_tmdb'];
const SHOW_COLUMNS = ['source_lid', 'source_tmdb', 'canonical_film_id'];

// ---- A. The numbered migration 0069 (provisional package; applied here on the v68 predecessor slice) ----
// The staged E1a file moved into migrations/0069_availability_source_refs.sql: predecessor guard (v68), the reviewed structural guard and DDL verbatim, downgrade-trigger re-assertion and the version bump to 69. Fixtures build to the predecessor explicitly so later migrations cannot break this fixed example.
const activeChain = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name));
assert.equal(activeChain.some(name => /availability_source_refs/.test(name)), true, 'the numbered file is in the active chain');
assert.equal(fs.existsSync('migrations/staged/availability-source-refs.sql'), false, 'the staged copy moved into the numbered migration');
assert.match(NUMBERED.replace(/^--.*$/gm, ''), /UPDATE schema_contract\s+SET version\s*=/i, 'the numbered file carries its version bump');
const base = migrated(68);
const baseVersion = version(base);
const chain = withColumns => { const file = copyOf(base); if (withColumns) exec(file, NUMBERED); return file; };
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, NUMBERED).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing show table', 'DROP TABLE published_epg_show;'],
  ['column taken', 'ALTER TABLE published_epg_show ADD COLUMN source_lid TEXT;'],
  ['stage column taken', 'ALTER TABLE published_epg_stage_row ADD COLUMN source_tmdb TEXT;'],
  ['index name taken', 'CREATE INDEX published_epg_show_unbound_lid ON published_epg_show (channel_id);'],
]) { const file = copyOf(base); exec(file, statement); refuse(file, label); }

// A populated database: shows of two generations, one Discovery row, one stage row. Every pre-existing row must keep NULL in every new column.
const seed = file => exec(file, `
INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason) VALUES
 ('run-old','abc1','c1',1000,2000,'One','Old','title_year',NULL),
 ('run-new','abc1','c1',3000,4000,'One','New','title_year',NULL),
 ('run-new','tmdb_101','c2',5000,6000,'Two',NULL,'discovery','obs-1');
INSERT INTO published_epg_stage_row (programme_run_id, chunk_index, ordinal, kind, item_ordinal, film_id, channel_id, start_ms) VALUES ('stage-1',0,0,'show',0,'abc1','c1',3000);`);
const populated = copyOf(base);
seed(populated);
const showsBefore = sql(populated, 'SELECT * FROM published_epg_show ORDER BY programme_run_id, start_ms');
const before = names(populated);
exec(populated, NUMBERED);
assert.equal(version(populated), baseVersion + 1, 'the numbered apply bumps the predecessor version exactly once');
assert.deepEqual(names(populated).filter(n => !before.includes(n)), INDEXES, 'only the four indexes are new objects');
assert.deepEqual(before.filter(n => !names(populated).includes(n)), [], 'nothing removed');
const showColumns = sql(populated, "SELECT name FROM pragma_table_info('published_epg_show')").map(r => r.name);
const stageColumns = sql(populated, "SELECT name FROM pragma_table_info('published_epg_stage_row')").map(r => r.name);
assert.ok(SHOW_COLUMNS.every(c => showColumns.includes(c)), 'the show table gained the three columns');
assert.ok(['source_lid', 'source_tmdb'].every(c => stageColumns.includes(c)), 'the stage row gained the two columns');
assert.ok(!stageColumns.includes('canonical_film_id'), 'the stage row has no canonical_film_id');
const after = sql(populated, 'SELECT * FROM published_epg_show ORDER BY programme_run_id, start_ms');
assert.equal(after.length, showsBefore.length);
for (let i = 0; i < after.length; i++) {
  for (const c of SHOW_COLUMNS) assert.equal(after[i][c], null, 'existing row ' + i + ' keeps NULL in ' + c);
  for (const [k, v] of Object.entries(showsBefore[i])) assert.equal(after[i][k], v, 'existing row ' + i + ' keeps ' + k);
}
assert.equal(sql(populated, 'SELECT COUNT(*) AS n FROM published_epg_stage_row WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL')[0].n, 0);
assert.equal(sql(populated, "SELECT sql FROM sqlite_master WHERE name='published_epg_show'")[0].sql.includes('PRIMARY KEY (programme_run_id, film_id, channel_id, start_ms)'), true, 'the key and slot uniqueness are untouched');
refuse(copyOf(populated), 'second apply');

// The four indexes are partial on exactly the ADR predicates.
const norm = text => String(text).replace(/\s+/g, ' ').toLowerCase();
const stored = name => norm(sql(populated, `SELECT sql FROM sqlite_master WHERE name='${name}'`)[0].sql);
assert.match(stored('published_epg_show_by_film'), /\(canonical_film_id, programme_run_id, start_ms\) where canonical_film_id is not null$/);
assert.match(stored('published_epg_show_unbound_tmdb'), /\(programme_run_id, source_tmdb\) where canonical_film_id is null and source_tmdb is not null$/);
assert.match(stored('published_epg_show_unbound_lid'), /\(programme_run_id, source_lid\) where canonical_film_id is null and source_lid is not null$/);
assert.match(stored('published_epg_show_reference_less'), /\(programme_run_id\) where source_lid is null and source_tmdb is null$/);

// Index plans: every probe of ADR 0248 decisions 7 and 9 seeks its own partial index; the old driver is still the generation index.
const plan = (file, query) => { const r = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + query + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout).replace(/\s+/g, ' '); };
const seeks = (query, index) => { const p = plan(populated, query); assert.match(p, new RegExp('SEARCH published_epg_show USING (COVERING )?INDEX ' + index), query + ' -> ' + p); assert.doesNotMatch(p, /SCAN published_epg_show|TEMP B-TREE/, query + ' no scan or sort -> ' + p); };
seeks("SELECT * FROM published_epg_show WHERE canonical_film_id='film:1' AND programme_run_id='run-new' AND start_ms>=0 AND start_ms<9 ORDER BY start_ms", 'published_epg_show_by_film');
seeks("SELECT 1 FROM published_epg_show WHERE programme_run_id='run-new' AND source_tmdb='101' AND canonical_film_id IS NULL AND source_tmdb IS NOT NULL LIMIT 1", 'published_epg_show_unbound_tmdb');
seeks("SELECT 1 FROM published_epg_show WHERE programme_run_id='run-new' AND source_lid='abc1' AND canonical_film_id IS NULL AND source_lid IS NOT NULL LIMIT 1", 'published_epg_show_unbound_lid');
seeks("SELECT 1 FROM published_epg_show WHERE programme_run_id='run-new' AND source_lid IS NULL AND source_tmdb IS NULL LIMIT 1", 'published_epg_show_reference_less');
assert.match(plan(populated, "SELECT * FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id='run-new' AND start_ms>=0"), /published_epg_show_by_generation/, 'the existing window driver stays');
// Old query text: the legacy readers and the legacy slot test still plan on the old indexes.
assert.match(plan(populated, "SELECT film_id, channel_id FROM published_epg_show WHERE programme_run_id='run-new' ORDER BY film_id, start_ms, channel_id"), /published_epg_show/, 'legacy ordered read still plans');
// The reference-less rows of the populated database are exactly the pre-existing ones, found by the partial index.
assert.equal(sql(populated, "SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='run-new' AND source_lid IS NULL AND source_tmdb IS NULL")[0].n, 2);

// ---- B. The rollout setting and the probe ----
const flagContext = vm.createContext({Date, metadataLocalizationMode: () => 'off'});
vm.runInContext(fs.readFileSync('src/feature-flags.js', 'utf8'), flagContext);
const flag = value => flagContext.featureFlagReport(value === undefined ? {} : {AVAILABILITY_SOURCE_REFS: value}).flags.find(f => f.name === 'AVAILABILITY_SOURCE_REFS');
assert.equal(flag(undefined).effective, 'off'); assert.equal(flag(undefined).default, 'off');
assert.equal(flag('off').effective, 'off'); assert.equal(flag('on').effective, 'on');
assert.equal(flag('ON').effective, 'off', 'a malformed value is off'); assert.equal(flag('ON').valid, false, 'and is reported invalid');
for (const value of [undefined, '', 'off', 'ON', 'true', 1, 'on ']) assert.equal(PublishedEpg.sourceRefsRequested({AVAILABILITY_SOURCE_REFS: value}), false, String(value) + ' does not request references');
assert.equal(PublishedEpg.sourceRefsRequested({AVAILABILITY_SOURCE_REFS: 'on'}), true);
assert.equal(PublishedEpg.SOURCE_REFS_PROBE_SQL, Authority.SOURCE_REFS_PROBE_SQL, 'both modules probe with the same text');
assert.equal(Number(sql(base, PublishedEpg.SOURCE_REFS_PROBE_SQL)[0].n), 0, 'the probe sees no columns before the staged apply');
assert.equal(Number(sql(populated, PublishedEpg.SOURCE_REFS_PROBE_SQL)[0].n), 2, 'and both tables after');
const half = copyOf(base); exec(half, 'ALTER TABLE published_epg_show ADD COLUMN source_lid TEXT; ALTER TABLE published_epg_show ADD COLUMN source_tmdb TEXT; ALTER TABLE published_epg_show ADD COLUMN canonical_film_id TEXT;');
assert.equal(Number(sql(half, PublishedEpg.SOURCE_REFS_PROBE_SQL)[0].n), 1, 'a partly installed schema is not active');

// ---- C. The EPG publisher: setting x columns ----
const memberA = {id: 'abc1', title: 'A', tmdbId: '101', tmdbLink: {status: 'resolved', link: {type: 'movie', id: 101}}, shows: [{channelId: 'c1', channel: 'One', start: 1000, end: 2000, epgTitle: 'A', basis: 'title_year', matchReason: null}]};
const memberB = {id: 'xyz2', title: 'B', tmdbId: '202', shows: [{channelId: 'c2', channel: 'Two', start: 3000, end: 4000, epgTitle: 'B', basis: 'title_year', matchReason: null}]};
const memberC = {id: 'tmdb_303', title: 'C', tmdbId: '303', tmdbLink: {status: 'resolved', link: {type: 'tv', id: 303}}, shows: [{channelId: 'c3', channel: 'Three', start: 5000, end: 6000, epgTitle: 'C', basis: 'title_year', matchReason: null}]};
assert.deepEqual(PublishedEpg.memberSourceRefs(memberA), {sourceLid: 'abc1', sourceTmdb: '101'});
assert.deepEqual(PublishedEpg.memberSourceRefs(memberB), {sourceLid: 'xyz2', sourceTmdb: null}, 'no resolved link: no TMDB reference');
assert.deepEqual(PublishedEpg.memberSourceRefs(memberC), {sourceLid: null, sourceTmdb: null}, 'a tmdb_<n> id is never read as a Letterboxd id, and a tv link is no movie evidence');
assert.deepEqual(PublishedEpg.programmeShows([memberA]).map(s => Object.keys(s).includes('sourceLid')), [false], 'programmeShows is unchanged by default');
const doc = (films, run) => ({runId: run, updatedAt: '2026-12-06T12:00:00.000Z', watchlistCount: films.length, films});
const openAuthority = file => exec(file, "UPDATE published_epg_authority SET mode='d1', cutover='open'");
const publishWith = async (schema, setting) => {
  const file = chain(schema === 'after'); openAuthority(file);
  const db = d1Standin(file);
  const env = {DB: db, BUCKET: new MemoryBucket(), ...(setting === undefined ? {} : {AVAILABILITY_SOURCE_REFS: setting})};
  const out = await PublishedEpg.publishGeneration(env, {programmeRunId: 'run-a', phase: 'published', expectedProgrammeRunId: null, programme: doc([memberA, memberB, memberC], 'run-a'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}}, {now: 0});
  assert.equal(out.authoritative, true);
  return {file, out};
};
const legacyProjection = file => sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id');
const baseline = await publishWith('before', undefined);
const baseShows = legacyProjection(baseline.file);
assert.equal(baseShows.length, 3);
for (const [schema, setting] of [['before', 'off'], ['before', 'on'], ['after', undefined], ['after', 'off'], ['after', 'ON']]) {
  const {file, out} = await publishWith(schema, setting);
  assert.deepEqual(legacyProjection(file), baseShows, `schema ${schema} setting ${setting}: the same published shows as today`);
  assert.equal(out.generation, baseline.out.generation, 'the generation moves exactly as before');
  if (schema === 'after') assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_show WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL OR canonical_film_id IS NOT NULL')[0].n, 0, `schema ${schema} setting ${setting}: no reference is written`);
}
const active = await publishWith('after', 'on');
assert.deepEqual(legacyProjection(active.file), baseShows, 'with references on, the legacy columns are identical');
assert.deepEqual(sql(active.file, 'SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show ORDER BY film_id'), [
  {film_id: 'abc1', source_lid: 'abc1', source_tmdb: '101', canonical_film_id: null},
  {film_id: 'tmdb_303', source_lid: null, source_tmdb: null, canonical_film_id: null},
  {film_id: 'xyz2', source_lid: 'xyz2', source_tmdb: null, canonical_film_id: null},
], 'references only where evidenced; canonical_film_id is never written by E1a');
assert.equal(sql(active.file, "SELECT COUNT(*) AS n FROM published_epg_authority WHERE generation=" + active.out.generation)[0].n, 1);

// ---- D. Discovery assignment: setting x columns, member and catalog Film, assign and replay ----
const RUN = 'run-d', MIN = 60000, START = Date.parse('2026-11-15T12:00:00Z');
const slotShows = (...items) => items.map(([channelId, hours, minutes]) => ({channelId, channel: 'Channel ' + channelId, start: START + hours * 3600000, end: START + hours * 3600000 + minutes * MIN}));
const obs = (key, extra = {}) => ({key, title: 'Film ' + key, normalizedTitle: 'film ' + key, year: 2001, durations: [90], shows: slotShows(['c', 1, 90]), seenInLatestSnapshot: true, lastAiring: START + 3600000, ...extra});
async function discoveryWorld(schema, setting, items, memberId = 'mem1') {
  const file = chain(schema === 'after');
  // The full chain has the EPG priority pause (it holds Discovery back until the owed Madrid day is published); this test is not about it, so the table is dropped, which the code supports as 'no pause installed'.
  exec(file, "UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1; DROP TABLE discovery_epg_priority");
  const env = {DB: d1Standin(file), BUCKET: new MemoryBucket(), discoveryLease: null, ...(setting === undefined ? {} : {AVAILABILITY_SOURCE_REFS: setting})};
  const taken = await Authority.acquireLease(env, {programmeRunId: null});
  env.discoveryLease = taken.lease;
  await Authority.ingestLedger(env, {programmeRunId: RUN, handoff: true, lease: taken.lease, items: (async function* () { for (const item of items) yield item; })()});
  exec(file, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z');
INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',0,'${memberId}');
INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId: RUN, films: [{id: memberId, tmdbId: '101', shows: []}]})}');
UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7;`);
  return {file, env};
}
const decision = (item, extra = {}) => ({status: 'verified', filmId: 'mem1', tmdbId: '101', canonicalIdentity: 'tmdb:101', identitySource: 'tmdb_detail', anchor: [90], evidenceKey: Authority.evidenceKey(item), ...extra});
const legacyRows = file => sql(file, "SELECT film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY start_ms, channel_id");
const refRows = file => sql(file, 'SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show ORDER BY start_ms, channel_id');
const memberItem = obs('a', {shows: slotShows(['c', 1, 90], ['d', 2, 90])});
const catalogItem = obs('u', {shows: slotShows(['e', 5, 90])});
let reference = null;
for (const [schema, setting] of [['before', undefined], ['before', 'on'], ['after', undefined], ['after', 'off'], ['after', 'ON'], ['after', 'on']]) {
  const label = `schema ${schema} setting ${setting}`;
  // member Film via the assignment
  const m = await discoveryWorld(schema, setting, [memberItem]);
  await Authority.writeDecisionDelta(m.env, {a: {previous: null, next: decision(memberItem)}});
  const first = await Authority.assignObservationSlots(m.env, {observationKey: 'a'});
  assert.equal(first.outcomes.assigned, 2, label + ': assigns as before');
  if (reference === null) reference = legacyRows(m.file);
  assert.deepEqual(legacyRows(m.file), reference, label + ': the same legacy columns');
  const on = schema === 'after' && setting === 'on';
  assert.deepEqual(schema === 'after' ? refRows(m.file) : null, schema === 'after' ? [
    {film_id: 'mem1', source_lid: on ? 'mem1' : null, source_tmdb: on ? '101' : null, canonical_film_id: null},
    {film_id: 'mem1', source_lid: on ? 'mem1' : null, source_tmdb: on ? '101' : null, canonical_film_id: null},
  ] : null, label + ': member references only when the setting is on and the columns exist');
  const again = await Authority.assignObservationSlots(m.env, {observationKey: 'a'});
  assert.equal(again.outcomes.assigned, 0); assert.equal(again.outcomes.present, 2, label + ': a duplicate slot is discarded as today');
  // catalog Film (non-member, admitted): the Film test is NOT widened, the row carries only source_tmdb
  const c = await discoveryWorld(schema, setting, [catalogItem]);
  await Authority.writeDecisionDelta(c.env, {u: {previous: null, next: decision(catalogItem, {filmId: 'tmdb_101'})}});
  assert.equal((await Authority.assignObservationSlots(c.env, {observationKey: 'u'})).outcomes.film_absent, 1, label + ': an unadmitted Film is still film_absent');
  await Authority.upsertAdmissions(c.env, {tmdb_101: {id: 'tmdb_101', tmdbId: '101', canonicalIdentity: 'tmdb:101', title: 'Catalog Film'}}, {lease: c.env.discoveryLease});
  assert.equal((await Authority.assignObservationSlots(c.env, {observationKey: 'u'})).outcomes.assigned, 1);
  if (schema === 'after') assert.deepEqual(refRows(c.file), [{film_id: 'tmdb_101', source_lid: null, source_tmdb: on ? '101' : null, canonical_film_id: null}], label + ': a catalog row records source_tmdb only');
  // replay of an unassigned run
  const r = await discoveryWorld(schema, setting, [memberItem]);
  await Authority.writeDecisionDelta(r.env, {a: {previous: null, next: decision(memberItem)}});
  const replay = await Authority.replayUnassignedSlots(r.env, {}, {lease: r.env.discoveryLease});
  assert.equal(replay.outcomes.assigned, 2, label + ': replay assigns as before');
  assert.deepEqual(legacyRows(r.file), reference, label + ': replay writes the same legacy columns');
  if (schema === 'after') assert.deepEqual(refRows(r.file).map(x => [x.source_lid, x.source_tmdb]), [[on ? 'mem1' : null, on ? '101' : null], [on ? 'mem1' : null, on ? '101' : null]], label + ': replay references');
}
assert.notEqual(Authority.SLOT_INSERT_REFS_SQL, Authority.SLOT_INSERT_SQL);
assert.equal((Authority.SLOT_INSERT_REFS_SQL.match(/\?/g) || []).length, (Authority.SLOT_INSERT_SQL.match(/\?/g) || []).length + 2, 'two more bound values');
assert.ok(!/canonical_film_id/.test(Authority.SLOT_INSERT_REFS_SQL), 'Discovery never writes the canonical Film in E1a');


// A member whose id is not a Letterboxd id (`tmdb_<n>`, or any id with a separator) is a member, so the existing assignment still assigns it, but it is never a typed LID (review P1).
assert.equal(Authority.SOURCE_LID_GRAMMAR.source, '^[A-Za-z0-9]+$'); assert.equal(PublishedEpg.memberSourceRefs({id: 'mem1'}).sourceLid, 'mem1');
for (const id of ['tmdb_101', 'member-1', 'a.b', '']) assert.equal(Authority.SOURCE_LID_GRAMMAR.test(id) || PublishedEpg.memberSourceRefs({id}).sourceLid !== null, false, JSON.stringify(id) + ' is not a LID at either write site');
for (const id of ['tmdb_101', 'member-1']) {
  const item = obs('a', {shows: slotShows(['c', 1, 90], ['d', 2, 90])});
  const assign = await discoveryWorld('after', 'on', [item], id);
  await Authority.writeDecisionDelta(assign.env, {a: {previous: null, next: decision(item, {filmId: id})}});
  assert.equal((await Authority.assignObservationSlots(assign.env, {observationKey: 'a'})).outcomes.assigned, 2, id + ': the existing member assignment is unchanged');
  assert.deepEqual(refRows(assign.file).map(x => [x.film_id, x.source_lid, x.source_tmdb]), [[id, null, '101'], [id, null, '101']], id + ': assign records source_tmdb only');
  const replay = await discoveryWorld('after', 'on', [item], id);
  await Authority.writeDecisionDelta(replay.env, {a: {previous: null, next: decision(item, {filmId: id})}});
  assert.equal((await Authority.replayUnassignedSlots(replay.env, {}, {lease: replay.env.discoveryLease})).outcomes.assigned, 2);
  assert.deepEqual(refRows(replay.file).map(x => [x.film_id, x.source_lid, x.source_tmdb]), [[id, null, '101'], [id, null, '101']], id + ': replay records source_tmdb only');
}

// ---- F. A stage interrupted across the rollout boundary resumes (review P1): real stored chunks, the same pointer and the same final rows ----
const many = n => Array.from({length: n}, (_, i) => ({id: 'f' + i, title: 'F' + i, tmdbId: String(100 + i), tmdbLink: {status: 'resolved', link: {type: 'movie', id: 100 + i}}, shows: [{channelId: 'c' + i, channel: 'C' + i, start: 1000 + i, end: 2000 + i, epgTitle: 'F' + i, basis: 'title_year', matchReason: null}]}));
const FILMS = many(14);
const SMALL = {chunkStatements: 8};
const input = {programmeRunId: 'run-r', phase: 'published', expectedProgrammeRunId: null, programme: doc(FILMS, 'run-r'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}};
const interrupted = async (schema, setting, stopAtChunk) => {
  const file = chain(schema === 'after'); openAuthority(file);
  let armed = true;
  const standin = d1Standin(file, {onBatch: async batch => {
    if (!armed) return;
    if (batch.some(item => /INSERT INTO published_epg_stage_chunk/.test(item.text) && new RegExp("VALUES \\('run-r'," + stopAtChunk + ',').test(item.text))) throw new Error('interrupted before chunk ' + stopAtChunk);
  }});
  await assert.rejects(PublishedEpg.publishGeneration({DB: standin, BUCKET: new MemoryBucket(), ...(setting === undefined ? {} : {AVAILABILITY_SOURCE_REFS: setting})}, input, {...SMALL, now: 0, owner: 'first'}), /published_epg_unavailable/);
  armed = false;
  return {file, standin};
};
const stageState = file => { const chunks = Number(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_stage_chunk')[0].n); const has = sql(file, "SELECT COUNT(*) AS n FROM pragma_table_info('published_epg_stage_row') WHERE name='source_lid'")[0].n > 0; return {chunks, refs: has ? Number(sql(file, "SELECT COUNT(*) AS n FROM published_epg_stage_row WHERE kind='show' AND (source_lid IS NOT NULL OR source_tmdb IS NOT NULL)")[0].n) : 0}; };
const resume = async (file, setting) => PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), ...(setting === undefined ? {} : {AVAILABILITY_SOURCE_REFS: setting})}, input, {...SMALL, now: PublishedEpg.CLAIM_TTL_MS + 10, owner: 'second'});
const finalRows = file => sql(file, 'SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show ORDER BY film_id');
const referenceless = rows => rows.every(r => r.source_lid === null && r.source_tmdb === null && r.canonical_film_id === null);
const uninterrupted = async () => { const file = chain(false); openAuthority(file); await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket()}, input, {...SMALL, now: 0}); return sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id'); };
const expectedLegacy = await uninterrupted();
assert.equal(expectedLegacy.length, 14);
// F1. Staged by old code (columns absent, no setting), interrupted, then the staged schema applied and the setting turned on, then resumed: publishes reference-less, no conflict.
{
  const {file} = await interrupted('before', undefined, 4);
  const before = stageState(file); assert.ok(before.chunks >= 2, 'real chunks were stored before the interruption'); assert.equal(before.refs, 0);
  exec(file, NUMBERED);
  const out = await resume(file, 'on');
  assert.equal(out.authoritative, true); assert.equal(sql(file, 'SELECT programme_run_id AS p FROM published_epg_authority')[0].p, 'run-r', 'the pointer moved to the resumed run');
  assert.deepEqual(sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id'), expectedLegacy, 'the same published shows as an uninterrupted legacy publication');
  assert.ok(referenceless(finalRows(file)), 'a stage begun without references publishes reference-less, nothing is guessed or half-filled');
}
// F2. Begun with the setting on (columns present), interrupted after real chunks, resumed still on: the resume cannot prove the mode it began in, so it publishes reference-less
// (the copy ignores the stage reference columns): no conflict, same pointer, same legacy shows, never a mixed generation.
{
  const {file} = await interrupted('after', 'on', 4);
  const before = stageState(file); assert.ok(before.chunks >= 2 && before.refs > 0, 'real chunks with real references were stored');
  const out = await resume(file, 'on');
  assert.equal(out.authoritative, true); assert.equal(sql(file, 'SELECT programme_run_id AS p FROM published_epg_authority')[0].p, 'run-r');
  assert.deepEqual(sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id'), expectedLegacy);
  assert.ok(referenceless(finalRows(file)), 'a resumed stage publishes reference-less, never half-filled');
}
// F3. Begun with the setting on, interrupted, the setting turned OFF (rollback), resumed: no conflict, no reference is written or copied, same legacy shows.
for (const off of [undefined, 'off']) {
  const {file} = await interrupted('after', 'on', 4);
  assert.ok(stageState(file).refs > 0);
  const out = await resume(file, off);
  assert.equal(out.authoritative, true);
  assert.deepEqual(sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id'), expectedLegacy, 'same legacy shows after the rollback resume');
  assert.ok(referenceless(finalRows(file)), 'turning the setting off stops reference writes: nothing is copied');
}
// F4. The chunk boundaries do not depend on the references: the same stage with and without them has the same chunk count and chunk hashes.
{
  const makeStage = async (schema, setting) => { const file = chain(schema === 'after'); openAuthority(file); await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), ...(setting === undefined ? {} : {AVAILABILITY_SOURCE_REFS: setting})}, input, {...SMALL, now: 0}); return sql(file, 'SELECT chunk_index, content_sha256 FROM published_epg_stage_chunk ORDER BY chunk_index'); };
  const without = await makeStage('before', undefined), withRefs = await makeStage('after', 'on');
  assert.ok(without.length > 2); assert.deepEqual(withRefs, without, 'same chunk count and hashes with and without references');
}

// F5. Zero stored chunks (review P1 a, b): the stage row exists, so the call that finds it cannot know the mode it was begun in: reference-less, even though the setting is on and the columns are present.
for (const schema of ['before', 'after']) for (const stop of [0]) {
  const {file} = await interrupted(schema, schema === 'after' ? 'on' : undefined, stop);
  assert.equal(stageState(file).chunks, 0, 'no chunk was stored'); assert.equal(Number(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_stage')[0].n), 1, 'the stage row exists');
  if (schema === 'before') exec(file, NUMBERED);
  const out = await resume(file, 'on');
  assert.equal(out.authoritative, true);
  assert.ok(referenceless(finalRows(file)), schema + ': a pre-existing stage with zero chunks publishes reference-less');
  assert.deepEqual(sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id'), expectedLegacy);
}
// A member-only interruption (chunk 1: members only, before the first show chunk) of an active stage: the same.
{
  const {file} = await interrupted('after', 'on', 1);
  assert.equal(stageState(file).refs, 0, 'only member chunks are stored');
  const out = await resume(file, 'on'); assert.equal(out.authoritative, true);
  assert.ok(referenceless(finalRows(file)), 'member-only interruption resumes reference-less');
}
// F6. on -> off -> on (review P1 c): refs written, a chunk written without, interrupted again, resumed on: the earlier non-NULL references never make the run mixed.
{
  const {file} = await interrupted('after', 'on', 4);
  let armed = true;
  const standin = d1Standin(file, {onBatch: async batch => { if (armed && batch.some(item => /INSERT INTO published_epg_stage_chunk/.test(item.text) && /VALUES \('run-r',5,/.test(item.text))) throw new Error('interrupted before chunk 5'); }});
  await assert.rejects(PublishedEpg.publishGeneration({DB: standin, BUCKET: new MemoryBucket()}, input, {...SMALL, now: PublishedEpg.CLAIM_TTL_MS + 10, owner: 'second'}), /published_epg_unavailable/);
  armed = false;
  assert.ok(stageState(file).chunks >= 5, 'a chunk was written by the setting-off run');
  const out = await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), AVAILABILITY_SOURCE_REFS: 'on'}, input, {...SMALL, now: 2 * PublishedEpg.CLAIM_TTL_MS + 20, owner: 'third'});
  assert.equal(out.authoritative, true);
  assert.ok(referenceless(finalRows(file)), 'on/off/on publishes reference-less, never mixed');
  assert.deepEqual(sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id'), expectedLegacy);
}
// F7. The extended statements are bounded by the same caps (review P1): the layout and the identity are the legacy ones, and a stage whose extended statements would exceed a cap stays reference-less as a whole.
{
  const runOn = async (films, opts, setting) => { const file = chain(true); openAuthority(file); await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), AVAILABILITY_SOURCE_REFS: setting}, {programmeRunId: 'run-b', phase: 'published', expectedProgrammeRunId: null, programme: doc(films, 'run-b'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}}, {now: 0, ...opts}); return sql(file, 'SELECT source_lid, source_tmdb FROM published_epg_show'); };
  // (a) per-chunk byte cap: sweep it across the boundary; every run publishes, and is all references or none, with both outcomes occurring.
  const atCap = async cap => {
    const rows = await runOn(FILMS, {chunkBytes: cap}, 'on');
    assert.equal(rows.length, 14, 'published at byte cap ' + cap);
    const withRefs = rows.filter(r => r.source_lid !== null || r.source_tmdb !== null).length;
    assert.ok(withRefs === 0 || withRefs === 14, 'never half-filled at byte cap ' + cap);
    const legacy = await runOn(FILMS, {chunkBytes: cap}, 'off');
    assert.equal(legacy.length, 14, 'the legacy layout publishes at the same cap');
    assert.ok(legacy.every(row => row.source_lid === null && row.source_tmdb === null), 'setting off writes no references at byte cap ' + cap);
    return withRefs === 0 ? 'none' : 'all';
  };
  // Exact ends of the cap range. The step-150 sweep that crosses every layout between them is nightly.
  assert.equal(await atCap(3000), 'none', 'a 3 kB chunk cannot hold the extended statements');
  assert.equal(await atCap(9000), 'all', 'a 9 kB chunk holds the extended statements');
  await nonFunctional('availability-source-refs-byte-sweep', async () => {
    const outcomes = new Set();
    for (let cap = 3000; cap <= 9000; cap += 150) outcomes.add(await atCap(cap));
    assert.deepEqual([...outcomes].sort(), ['all', 'none'], 'the sweep crosses the boundary: references when the extended chunk fits, legacy when it does not');
  });
  // (b) per-statement cap: a show at the legacy statement limit publishes reference-less instead of failing.
  const big = len => [{id: 'b1', title: 'B', tmdbId: '201', tmdbLink: {status: 'resolved', link: {type: 'movie', id: 201}}, shows: [{channelId: 'c', channel: 'C', start: 1000, end: 2000, epgTitle: 'x'.repeat(len)}]}];
  const statementSized = error => error && error.code === 'published_epg_show';
  const legacyPublishes = async len => { try { await runOn(big(len), {}, 'off'); return true; } catch (error) { if (!statementSized(error)) throw error; return false; } };
  let lo = 88000, hi = 91000, good = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (await legacyPublishes(mid)) { good = mid; lo = mid + 1; } else hi = mid - 1;
  }
  assert.ok(good > 88000 && good < 91000, 'found the legacy statement limit');
  assert.equal(await legacyPublishes(good), true, 'the last accepted byte publishes');
  assert.equal(await legacyPublishes(good + 1), false, 'the next byte is the statement-size refusal');
  await nonFunctional('availability-source-refs-statement-step', async () => {
    let stepped = 0, failed = null;
    for (let len = 88000; len <= 91000; len += 10) {
      if (await legacyPublishes(len)) stepped = len;
      else { failed = len; break; }
    }
    const grid = good - good % 10;
    assert.equal(stepped, grid, 'the 10-byte walk stops on the grid at or just below the exact maximum');
    assert.equal(failed, stepped + 10, 'the next grid probe is the first that the statement cap refuses');
  });
  const edge = await runOn(big(good), {}, 'on');
  assert.deepEqual(edge, [{source_lid: null, source_tmdb: null}], 'at the legacy limit the stage publishes reference-less rather than failing');
  const offEdge = await runOn(big(good), {}, 'off');
  assert.deepEqual(offEdge, [{source_lid: null, source_tmdb: null}], 'setting off at the same byte writes no references');
  const roomy = await runOn(big(good - 2000), {}, 'on');
  assert.deepEqual(roomy, [{source_lid: 'b1', source_tmdb: '201'}], 'with room the references are written');
  // (c) resume at the boundary: no conflict in either layout.
  const {file} = await interrupted('after', 'on', 4);
  assert.equal((await resume(file, 'on')).authoritative, true);
}

// F8 (AIR-851). An ordinary large EPG at the REAL caps carries references: the chunk layout reserves room for them, so a chunk packed to the legacy cap no longer overflows once its statements are widened.
// Production case: a chunk mixing ~545 shows with 13 full documents measured 987.5 kB legacy and ~1.011 MB extended (cap 1 MB), so the whole stage fell back to reference-less every day.
{
  const films = (count, pad) => Array.from({length: count}, (_, i) => ({id: 'l' + (1000 + i).toString(36), title: 'Film ' + i, tmdbId: String(1000 + i), tmdbLink: {status: 'resolved', link: {type: 'movie', id: 1000 + i}}, synopsis: 'я'.repeat(pad), shows: Array.from({length: 1 + (i % 2)}, (_, k) => ({channelId: 'ch' + (i % 40), channel: 'Channel ' + (i % 40), start: 1e12 + i * 1e6 + k * 1e5, end: 1e12 + i * 1e6 + k * 1e5 + 7e6, epgTitle: 'Film title ' + i, basis: 'title_year', matchReason: null}))}));
  const publishAt = async (count, pad, setting, cap) => {
    const file = chain(true); openAuthority(file);
    const out = await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), ...(setting ? {AVAILABILITY_SOURCE_REFS: setting} : {})}, {programmeRunId: 'run-big', phase: 'published', expectedProgrammeRunId: null, programme: doc(films(count, pad), 'run-big'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}}, {now: 0, ...(cap ? {chunkBytes: cap} : {})});
    const rows = sql(file, 'SELECT COUNT(*) AS n, SUM(source_lid IS NOT NULL) AS lid, SUM(source_tmdb IS NOT NULL) AS tmdb FROM published_epg_show')[0];
    return {out, rows, chunks: sql(file, 'SELECT chunk_index AS i, content_sha256 AS sha FROM published_epg_stage_chunk ORDER BY chunk_index')};
  };
  await nonFunctional('availability-source-refs-production-payload', async () => {
    const pad = 700;
    const {out, rows, chunks} = await publishAt(1665, pad, 'on');
    assert.equal(rows.n, 2497, 'the expected number of shows at pad ' + pad);
    assert.ok(chunks.length >= 5, 'a multi-chunk stage at pad ' + pad);
    assert.equal(out.refsReason, undefined, 'no fallback at payload pad ' + pad);
    assert.equal(rows.lid, rows.n, 'every show carries its LID at pad ' + pad);
    assert.equal(rows.tmdb, rows.n, 'every show carries its TMDB id at pad ' + pad);
    const smaller = await publishAt(1665, 300, 'on'), off = await publishAt(1665, 300);
    assert.deepEqual(smaller.chunks, off.chunks, 'the production-sized layout is identical with the setting on and off');
    assert.equal(off.out.refsReason, undefined, 'setting off is not a fallback');
    assert.equal(off.rows.lid, 0);
  });
  // The boundary itself: sweep the per-chunk byte cap across every legacy near-fit (same sweep as F7). Before AIR-851 the legacy chunk packed to the cap and the wider statements overflowed it, so about half of the caps
  // fell back to reference-less; now every cap that can hold a statement carries all the references.
  {
    const runCap = async cap => { const file = chain(true); openAuthority(file); const out = await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), AVAILABILITY_SOURCE_REFS: 'on'}, {programmeRunId: 'run-b', phase: 'published', expectedProgrammeRunId: null, programme: doc(FILMS, 'run-b'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}}, {now: 0, chunkBytes: cap}); return {out, rows: sql(file, 'SELECT source_lid, source_tmdb FROM published_epg_show')}; };
    // Below ~5.5 kB the single document statement alone exceeds the cap (genuinely oversized, stays reference-less); from there up every cap carries references.
    for (let cap = 5700; cap <= 9000; cap += 300) {
      const {out, rows} = await runCap(cap);
      assert.equal(rows.length, 14, 'the expected number of shows at byte cap ' + cap);
      assert.ok(rows.every(r => r.source_lid !== null), 'all references at byte cap ' + cap + ' ' + JSON.stringify([out.refsReason, rows.slice(0,2)]));
      assert.equal(out.refsReason, undefined, 'no fallback at byte cap ' + cap);
    }
  }
  // The 14-film fixture at one cap that the boundary sweep already knows can carry references. It is more than one chunk, and the hash does not depend on the setting.
  {
    const cap = 6000;
    const publishFilms = async setting => {
      const file = chain(true); openAuthority(file);
      const out = await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), ...(setting ? {AVAILABILITY_SOURCE_REFS: setting} : {})}, {programmeRunId: 'run-b', phase: 'published', expectedProgrammeRunId: null, programme: doc(FILMS, 'run-b'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}}, {now: 0, chunkBytes: cap});
      return {out, rows: sql(file, 'SELECT COUNT(*) AS n, SUM(source_lid IS NOT NULL) AS lid FROM published_epg_show')[0], chunks: sql(file, 'SELECT chunk_index AS i, content_sha256 AS sha FROM published_epg_stage_chunk ORDER BY chunk_index')};
    };
    const on = await publishFilms('on'), off = await publishFilms();
    assert.ok(on.chunks.length >= 2, 'the 14-film fixture is more than one chunk at cap ' + cap);
    assert.deepEqual(on.chunks, off.chunks, 'same chunk index and hash with the setting on and off');
    assert.equal(on.out.refsReason, undefined);
    assert.equal(on.rows.lid, on.rows.n, 'every show carries its LID');
    assert.equal(off.out.refsReason, undefined, 'setting off is not a fallback');
    assert.equal(off.rows.lid, 0);
  }
}
// F9 (AIR-851). A requested stage that carries no references names the bounded reason.
{
  const big = len => [{id: 'b1', title: 'B', tmdbId: '201', tmdbLink: {status: 'resolved', link: {type: 'movie', id: 201}}, shows: [{channelId: 'c', channel: 'C', start: 1000, end: 2000, epgTitle: 'x'.repeat(len)}]}];
  const publishOne = async (file, films, setting, opts) => PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), AVAILABILITY_SOURCE_REFS: setting}, {programmeRunId: 'run-w', phase: 'published', expectedProgrammeRunId: null, programme: doc(films, 'run-w'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}}, {now: 0, ...opts});
  const statementSized = error => error && error.code === 'published_epg_show';
  let lo = 88000, hi = 91000, good = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    try { const f = chain(true); openAuthority(f); await publishOne(f, big(mid), undefined); good = mid; lo = mid + 1; }
    catch (error) { if (!statementSized(error)) throw error; hi = mid - 1; }
  }
  try { const f = chain(true); openAuthority(f); await publishOne(f, big(good + 1), undefined); assert.fail('the next byte must be refused'); }
  catch (error) { if (error && error.code === 'ERR_ASSERTION') throw error; assert.ok(statementSized(error), 'the next byte is a statement-size refusal, not another error: ' + error); }
  const edge = chain(true); openAuthority(edge);
  assert.equal((await publishOne(edge, big(good), 'on')).refsReason, 'layout_statement', 'a genuinely oversized unit names the statement cap');
  const noColumns = chain(false); openAuthority(noColumns);
  assert.equal((await publishOne(noColumns, big(100), 'on')).refsReason, 'setting_or_columns', 'missing columns are named');
  const roomy = chain(true); openAuthority(roomy);
  assert.equal((await publishOne(roomy, big(100), 'on')).refsReason, undefined, 'a stage with references reports no reason');
}

// F10 (AIR-851 review P1.1/P1.2). The chunk layout is a stage property: a stage prepared by the predecessor writer (no reference reserve) is resumed by this writer on its own layout, whatever was stored (zero chunks, partial,
// validated), and the refusal of a true payload conflict is kept. The reverse direction (a stage prepared by this writer, resumed by the predecessor after a code rollback) is only safe when the layouts agree; the exact boundary is asserted.
{
  const chunkRows = file => sql(file, 'SELECT chunk_index AS i, content_sha256 AS sha FROM published_epg_stage_chunk ORDER BY chunk_index');
  const layoutOf = async (writer, cap) => { const file = chain(true); openAuthority(file); await writer.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket()}, input, {...SMALL, chunkBytes: cap, now: 0}); return chunkRows(file); };
  // Find caps whose layouts differ between the writers: a different chunk count, and the same count with a different hash.
  let changedCount = null, sameCountOtherHash = null, identical = null;
  for (let cap = 5400; cap <= 9000; cap += 50) {
    const a = await layoutOf(Predecessor, cap), b = await layoutOf(PublishedEpg, cap);
    assert.ok(a.length > 0 && b.length > 0, 'stages were written at cap ' + cap);
    if (a.length !== b.length) changedCount ??= cap;
    else if (JSON.stringify(a) !== JSON.stringify(b)) sameCountOtherHash ??= cap;
    else identical ??= cap;
    if (changedCount && sameCountOtherHash && identical) break;
  }
  assert.ok(changedCount, 'a cap where the reserve changes the chunk count exists in the fixture sweep');
  assert.ok(identical, 'a cap where both layouts agree exists');
  let refusedSeen = 0, resumedSeen = 0;
  const hasSame = sameCountOtherHash !== null;
  const kinds = {zero: 0, partial: 2, validated: -1};
  const startWith = async (writer, cap, kind, setting) => {
    const file = chain(true); openAuthority(file);
    let armed = true;
    const opts = {...SMALL, chunkBytes: cap, now: 0, owner: 'first'};
    if (kinds[kind] === -1) opts.afterValidate = async () => { if (armed) throw new Error('interrupted after validation'); };
    const standin = d1Standin(file, {onBatch: async batch => { if (armed && kinds[kind] >= 0 && batch.some(item => /INSERT INTO published_epg_stage_chunk/.test(item.text) && new RegExp("VALUES \\('run-r'," + kinds[kind] + ',').test(item.text))) throw new Error('interrupted before chunk ' + kinds[kind]); }});
    await assert.rejects(writer.publishGeneration({DB: standin, BUCKET: new MemoryBucket(), ...(setting ? {AVAILABILITY_SOURCE_REFS: setting} : {})}, input, opts));
    armed = false;
    return file;
  };
  const resumeWith = (writer, file, cap, setting) => writer.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), ...(setting ? {AVAILABILITY_SOURCE_REFS: setting} : {})}, input, {...SMALL, chunkBytes: cap, now: PublishedEpg.CLAIM_TTL_MS + 10, owner: 'second'});
  const legacyShows = file => sql(file, 'SELECT programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason FROM published_epg_show ORDER BY film_id');
  const reference = async cap => { const file = chain(true); openAuthority(file); await Predecessor.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket()}, input, {...SMALL, chunkBytes: cap, now: 0}); return legacyShows(file); };
  const caps = [['changed count', changedCount], ['identical', identical], ...(hasSame ? [['same count, other hash', sameCountOtherHash]] : [])];
  for (const [label, cap] of caps) {
    const expected = await reference(cap);
    assert.equal(expected.length, 14);
    for (const kind of Object.keys(kinds)) {
      // predecessor interrupted, this writer resumes (setting on and off): publishes, reference-less as a whole, pointer moved, same shows, no conflict.
      for (const setting of [undefined, 'on']) {
        const file = await startWith(Predecessor, cap, kind, undefined);
        const stored = chunkRows(file).length;
        if (kind === 'zero') assert.equal(stored, 0); if (kind === 'partial') assert.ok(stored > 0, 'chunks were stored by the predecessor');
        const out = await resumeWith(PublishedEpg, file, cap, setting);
        assert.equal(out.authoritative, true, label + '/' + kind + ': resumed');
        assert.equal(sql(file, 'SELECT programme_run_id AS p FROM published_epg_authority')[0].p, 'run-r');
        assert.deepEqual(legacyShows(file), expected, label + '/' + kind + ': same published shows');
        assert.ok(referenceless(finalRows(file)), label + '/' + kind + ': reference-less as a whole');
        assert.equal(out.refsReason, setting ? 'resumed' : undefined);
        assert.deepEqual(chunkRows(file).map(r => r.i), chunkRows(file).map((r, n) => n), 'contiguous chunks');
      }
      // this writer interrupted, this writer resumes: its own layout, same shows.
      { const file = await startWith(PublishedEpg, cap, kind, undefined); assert.equal((await resumeWith(PublishedEpg, file, cap)).authoritative, true); assert.deepEqual(legacyShows(file), expected, label + '/' + kind + ': own stage resumed'); }
      // code rollback: this writer interrupted, the predecessor resumes. Only layouts that agree are resumable; a differing layout is refused as a conflict, never overwritten.
      { const file = await startWith(PublishedEpg, cap, kind, undefined);
        const stored = chunkRows(file).length;
        const stored_ = f => Number(sql(f, 'SELECT chunk_count AS n FROM published_epg_stage')[0].n);
        const rolledBack = () => resumeWith(Predecessor, file, cap);
        const predecessorLayout = await layoutOf(Predecessor, cap);
        const resumable = predecessorLayout.length === stored_(file) && chunkRows(file).every(r => predecessorLayout[r.i]?.sha === r.sha);
        if (resumable) { resumedSeen++; assert.equal((await rolledBack()).authoritative, true, label + '/' + kind + ': every stored chunk equals the predecessor layout: resumable after rollback'); assert.deepEqual(legacyShows(file), expected); }
        else { refusedSeen++; await assert.rejects(rolledBack(), /published_epg_conflict/, label + '/' + kind + ' (stored ' + stored + '): a differing layout is refused after rollback'); } }
    }
    // A true payload conflict is still refused on the resumed layout: same run, different content.
    const file = await startWith(Predecessor, cap, 'partial', undefined);
    const changed = {...input, programme: doc(many(14).map((film, i) => i === 3 ? {...film, title: 'changed'} : film), 'run-r')};
    await assert.rejects(PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket()}, changed, {...SMALL, chunkBytes: cap, now: PublishedEpg.CLAIM_TTL_MS + 10, owner: 'third'}), /published_epg_conflict/, label + ': a changed payload is still a conflict');
  }
  assert.ok(refusedSeen > 0 && resumedSeen > 0, 'the rollback boundary was exercised both ways: ' + refusedSeen + ' refused, ' + resumedSeen + ' resumed');
  // Supported rollback with no stage in flight: the fixed writer publishes completely and the predecessor publishes the next run on the same database.
  const file = chain(true); openAuthority(file);
  await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket()}, input, {...SMALL, chunkBytes: changedCount, now: 0});
  const next = {...input, programmeRunId: 'run-r2', expectedProgrammeRunId: 'run-r', programme: doc(FILMS, 'run-r2')};
  assert.equal((await Predecessor.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket()}, next, {...SMALL, chunkBytes: changedCount, now: 0})).authoritative, true, 'rollback with no stage in flight publishes the next run');
}
// F11 (review P1.2). The reserve is exact for every accepted input: a valid LID of any length with a 12-digit TMDB id never overflows the byte cap, and the chunk identity does not depend on the setting.
{
  const longLid = 'L' + 'x'.repeat(59);
  const wide = Array.from({length: 40}, (_, i) => ({id: i % 2 ? longLid + i : 'abc' + i, title: 'W' + i, tmdbId: '999999999999', tmdbLink: {status: 'resolved', link: {type: 'movie', id: 999999999999}}, shows: [{channelId: 'c' + i, channel: 'C' + i, start: 1000 + i, end: 2000 + i, epgTitle: 'T' + i, basis: 'title_year', matchReason: null}]}));
  const wideInput = {programmeRunId: 'run-w', phase: 'published', expectedProgrammeRunId: null, programme: doc(wide, 'run-w'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}};
  const publishWide = async (cap, setting) => { const file = chain(true); openAuthority(file); const out = await PublishedEpg.publishGeneration({DB: d1Standin(file), BUCKET: new MemoryBucket(), ...(setting ? {AVAILABILITY_SOURCE_REFS: setting} : {})}, wideInput, {chunkBytes: cap, now: 0}); return {out, file, rows: sql(file, 'SELECT film_id, source_lid, source_tmdb FROM published_epg_show ORDER BY film_id'), chunks: sql(file, 'SELECT chunk_index AS i, content_sha256 AS sha FROM published_epg_stage_chunk ORDER BY chunk_index')}; };
  const checkWide = async cap => {
    const on = await publishWide(cap, 'on'), off = await publishWide(cap);
    assert.equal(on.rows.length, 40, 'expected shows at cap ' + cap);
    assert.equal(on.out.refsReason, undefined, 'no fallback for valid long LIDs at cap ' + cap);
    assert.equal(on.rows.filter(r => r.source_lid === r.film_id && r.source_tmdb === '999999999999').length, 40, 'every row carries its LID and the maximum TMDB id at cap ' + cap);
    assert.deepEqual(on.chunks, off.chunks, 'identical chunk count and hashes with the setting on and off at cap ' + cap);
    return on.chunks.length;
  };
  await checkWide(20000);
  await nonFunctional('availability-source-refs-wide-sweep', async () => {
    let checked = 0; const byteChunks = new Set();
    for (let cap = 17000; cap <= 45000; cap += 700) { byteChunks.add(await checkWide(cap)); checked++; }
    assert.ok(checked > 40 && byteChunks.size > 1, 'the sweep crosses several layouts (' + [...byteChunks].join(',') + ')');
  });
  // The bound is exact: the widest accepted row's widening is within the reserve, and a row that cannot fit even alone still falls back.
  assert.ok(PublishedEpg.showRefsReserve(longLid) >= 27 + 60 + 2 + 14, 'the reserve covers a 60-byte LID and a 12-digit TMDB id');
  assert.equal(PublishedEpg.showRefsReserve('tmdb_1'), PublishedEpg.showRefsReserve('tmdb_222'), 'a non-LID id is bound by its NULL');
}

// ---- G. The same-run replacement is inert for references (review P2): a pre-activation run patched with the setting on gets none ----
{
  const file = chain(true); openAuthority(file);
  const plain = {DB: d1Standin(file), BUCKET: new MemoryBucket()};
  await PublishedEpg.publishGeneration(plain, {programmeRunId: 'run-p', phase: 'published', expectedProgrammeRunId: null, programme: doc([memberA, memberB], 'run-p'), watchlist: {updatedAt: '2026-12-06T12:00:00.000Z', films: []}}, {now: 0});
  assert.ok(referenceless(sql(file, 'SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show')), 'published with the setting off: reference-less');
  const patched = await PublishedEpg.patchProgramme({DB: d1Standin(file), BUCKET: new MemoryBucket(), AVAILABILITY_SOURCE_REFS: 'on'}, 'run-p', doc([memberA, memberB], 'run-p'), {});
  assert.notEqual(patched, false, 'the replacement ran');
  assert.ok(referenceless(sql(file, 'SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show')), 'a pre-activation run patched with the setting on is not backfilled');
  assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_show')[0].n, 2);
}

// ---- E. Retirement register: the temporary setting has an owner and an exit ----
const flagDoc = fs.readFileSync('docs/reference/feature-flags.md', 'utf8');
assert.match(flagDoc, /AVAILABILITY_SOURCE_REFS[^\n]*https:\/\/trello\.com\/c\/yucHCReo/, 'the flag-removal card is linked from the flag contract');
console.log('availability source refs (AIR-846): migration refusals and inert populated apply, four partial index plans, setting x columns for publisher and Discovery, legacy behaviour unchanged');
