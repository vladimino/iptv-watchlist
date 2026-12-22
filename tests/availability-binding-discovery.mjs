// AIR-848 (ADR 0248 decisions 3 to 5, 9 and 12; E1b), Discovery half: the guarded slot insert (`canonical_film_id = CASE WHEN guard THEN survivor ELSE NULL`), the widened assignment and replay eligibility,
// and the NULL-to-survivor binder of the cheap pass. Offline scratch sqlite over the FULL migration chain plus the staged availability-source-refs migration; the sqlite3-CLI D1 stand-in is the only store.
// Nothing here calls Cloudflare, TMDB, R2 or production D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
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
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
// An append-only refutation of the same-work pair (Letterboxd id, TMDB movie id) of a Film: a ledger-only change (no claim, revision or count moves).
function refutes(file, filmId, lid, movie, key) {
  sqlite(file, `INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES (${[q(sha(key)), q(filmId), "'letterboxd_lid'", q(lid), "'same_work'", "'tmdb_movie'", q(movie), "'refutes'", "'ratings_diary'", "'page_check'", q(sha('root-' + key)), 'NULL', 'NULL', q(AT), "'live'", q('req-' + key), q(AT), 'NULL'].join(',')});`);
}
const filmCount = file => Number(rows(file, 'SELECT COUNT(*) AS n FROM film')[0].n);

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
const refRows = file => rows(file, 'SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show ORDER BY start_ms, channel_id');
const withBinding = (w, extra = {}) => ({...w.context, availabilityBinding: Binding, ...extra});
const decide = (w, item, extra) => Authority.writeDecisionDelta(w.env, {[item.key]: {previous: null, next: decision(item, extra)}});
const seedA = file => film(file, 'film:a', {tmdb: '101', lid: 'mem1'});

// ---- 1. Assignment: the survivor is written under the guard; every admission source of one Film attaches to the same Film ----
const memberItem = obs('a', {shows: slotShows(['c', 1, 90], ['d', 2, 90])});
{
  const w = await discoveryWorld([memberItem], {seed: seedA});
  const before = filmCount(w.file);
  await decide(w, memberItem);
  const out = await Authority.assignObservationSlots(w.env, {observationKey: 'a'}, withBinding(w));
  assert.equal(out.outcomes.assigned, 2);
  assert.deepEqual(refRows(w.file), [
    {film_id: 'mem1', source_lid: 'mem1', source_tmdb: '101', canonical_film_id: 'film:a'},
    {film_id: 'mem1', source_lid: 'mem1', source_tmdb: '101', canonical_film_id: 'film:a'},
  ], 'a member row carries both references and the survivor');
  assert.equal(filmCount(w.file), before, 'no Film is created');
  assert.equal((await Authority.assignObservationSlots(w.env, {observationKey: 'a'}, withBinding(w))).outcomes.present, 2, 'a duplicate slot is discarded as before');
}
{
  // The same Film admitted from the catalog (`tmdb_101`, with an admission): a TMDB-only tuple resolving to the same survivor.
  const item = obs('u', {shows: slotShows(['e', 5, 90])});
  const w = await discoveryWorld([item], {seed: seedA, members: []});
  await decide(w, item, {filmId: 'tmdb_101'});
  await Authority.upsertAdmissions(w.env, {tmdb_101: {id: 'tmdb_101', tmdbId: '101', canonicalIdentity: 'tmdb:101', title: 'Catalog Film'}}, {lease: w.env.discoveryLease});
  assert.equal((await Authority.assignObservationSlots(w.env, {observationKey: 'u'}, withBinding(w))).outcomes.assigned, 1);
  assert.deepEqual(refRows(w.file), [{film_id: 'tmdb_101', source_lid: null, source_tmdb: '101', canonical_film_id: 'film:a'}], 'the catalog source attaches to the same Film as the member source');
}

// ---- 2. Eligibility is the resolver's verdict (decisions 3 and 4); the row keeps the legacy storage key; an unresolvable decision is still film_absent ----
{
  const item = obs('u', {shows: slotShows(['e', 5, 90])});
  const w = await discoveryWorld([item], {seed: seedA, members: []});
  await decide(w, item, {filmId: 'tmdb_101'});
  const widened = await Authority.assignObservationSlots(w.env, {observationKey: 'u'}, withBinding(w));
  assert.equal(widened.outcomes.assigned, 1, 'resolver-eligible: assigned although the catalog admission does not exist yet');
  assert.deepEqual(refRows(w.file), [{film_id: 'tmdb_101', source_lid: null, source_tmdb: '101', canonical_film_id: 'film:a'}]);
  // The decision names a Film id that is neither a member nor a catalog id: the stored row keeps the storage-key contract (`tmdb_<n>`), the decision guard still compares the decision's id.
  const odd = await discoveryWorld([item], {seed: seedA, members: []});
  await decide(odd, item, {filmId: 'film:weird'});
  assert.equal((await Authority.assignObservationSlots(odd.env, {observationKey: 'u', expectedFilmId: 'film:weird'}, withBinding(odd))).outcomes.assigned, 1);
  assert.deepEqual(refRows(odd.file).map(r => [r.film_id, r.canonical_film_id]), [['tmdb_101', 'film:a']], 'the storage key is tmdb_<n>, not the decision film id');
  const none = await discoveryWorld([item], {members: []});                      // no canonical Film at all
  await decide(none, item, {filmId: 'tmdb_101'});
  assert.equal((await Authority.assignObservationSlots(none.env, {observationKey: 'u'}, withBinding(none))).outcomes.film_absent, 1, 'nothing resolves: film_absent as before');
  assert.equal(refRows(none.file).length, 0);
  // A catalog admission alone is NOT an alternative authority on the active path: the resolver refuses, so nothing is assigned.
  const admitted = await discoveryWorld([item], {members: []});
  await decide(admitted, item, {filmId: 'tmdb_101'});
  await Authority.upsertAdmissions(admitted.env, {tmdb_101: {id: 'tmdb_101', tmdbId: '101', canonicalIdentity: 'tmdb:101', title: 'Catalog Film'}}, {lease: admitted.env.discoveryLease});
  assert.equal((await Authority.assignObservationSlots(admitted.env, {observationKey: 'u'}, withBinding(admitted))).outcomes.film_absent, 1, 'a current admission does not bypass the resolver');
  // No binding module in scope: today's behaviour byte for byte (the legacy Film test).
  const unbound = await discoveryWorld([item], {seed: seedA, members: []});
  await decide(unbound, item, {filmId: 'tmdb_101'});
  assert.equal((await Authority.assignObservationSlots(unbound.env, {observationKey: 'u'}, unbound.context)).outcomes.film_absent, 1, 'no binding module: the legacy Film test, no widening');
}

// ---- 3. Initial refusals (before the write): the resolver does not settle the references, so the observation is NOT eligible, for a legacy member as well ----
for (const [label, seed] of [
  ['disagreement (lid and TMDB id belong to different Films)', file => { film(file, 'film:x', {lid: 'mem1'}); film(file, 'film:y', {tmdb: '101'}); }],
  ['untrusted claim', file => { film(file, 'film:a', {tmdb: '101', lid: 'mem1'}); sqlite(file, "UPDATE film_external_id SET trusted=0 WHERE value='101'"); }],
  ['competing owner of the TMDB id', file => { film(file, 'film:a', {tmdb: '101', lid: 'mem1'}); film(file, 'film:rival', {}); sqlite(file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:rival','tmdb','101',0,0)"); }],
  ['marker held', file => { seedA(file); sqlite(file, "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1"); }],
  ['retired movie id', file => { seedA(file); sqlite(file, `INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('req-r','film:a','retire','mem1','101','1101','{}','{"by":"owner","at":"${AT}","source":"test"}','owner_request','{}','${AT}')`); }],
]) {
  const w = await discoveryWorld([memberItem], {seed});
  await decide(w, memberItem);
  const out = await Authority.assignObservationSlots(w.env, {observationKey: 'a'}, withBinding(w));
  assert.equal(out.outcomes.assigned, 0, label + ': not eligible');
  assert.equal(out.outcomes.film_absent, 2, label + ': reported as film_absent, the batch is not aborted');
  assert.equal(refRows(w.file).length, 0, label + ': no row, no attachment');
  const replay = await discoveryWorld([memberItem], {seed});
  await decide(replay, memberItem);
  assert.equal((await Authority.replayUnassignedSlots(replay.env, {}, withBinding(replay))).outcomes.assigned, 0, label + ': replay assigns nothing either');
}

// ---- 4. Movement AFTER the resolution (between resolve and write): the row is still written (slot, hash, run, lease and fence all hold) with canonical_film_id NULL; nothing aborts, the slot is not lost ----
{
  const ledgerOnly = file => film(file, 'film:rival', {});                        // (placeholder to keep the Film set identical across variants)
  const moves = {
    'claim moved A to B': file => sqlite(file, "UPDATE film_external_id SET film_id='film:b' WHERE value='101'"),
    'ledger-only veto (append-only refutation, no claim or revision moves)': file => refutes(file, 'film:a', 'mem1', '101', 'race-' + Math.random()),
  };
  const swapAfterResolve = (file, move) => ({...Binding, resolveAttachments: async (...args) => { const out = await Binding.resolveAttachments(...args); move(file); return out; }});
  const seedAB = file => { seedA(file); film(file, 'film:b', {}); };
  for (const [label, move] of Object.entries(moves)) {
    // assign, a programme member
    const w = await discoveryWorld([memberItem], {seed: seedAB});
    await decide(w, memberItem);
    const out = await Authority.assignObservationSlots(w.env, {observationKey: 'a'}, {...w.context, availabilityBinding: swapAfterResolve(w.file, move)});
    assert.equal(out.outcomes.assigned, 2, label + ': assign writes the slots');
    assert.deepEqual(refRows(w.file).map(r => [r.film_id, r.source_lid, r.source_tmdb, r.canonical_film_id]), [['mem1', 'mem1', '101', null], ['mem1', 'mem1', '101', null]], label + ': NULL, not lost, no abort');
    // assign, a catalog Film that is eligible ONLY through the resolver
    const item = obs('u', {shows: slotShows(['e', 5, 90])});
    const x = await discoveryWorld([item], {seed: seedAB, members: []});
    await decide(x, item, {filmId: 'tmdb_101'});
    const widened = await Authority.assignObservationSlots(x.env, {observationKey: 'u'}, {...x.context, availabilityBinding: swapAfterResolve(x.file, move)});
    assert.equal(widened.outcomes.assigned, 1, label + ': a newly eligible Film keeps its slot');
    assert.deepEqual(refRows(x.file).map(r => [r.film_id, r.canonical_film_id]), [['tmdb_101', null]], label + ': written unattached');
    // a duplicate slot afterwards is still discarded
    assert.equal((await Authority.assignObservationSlots(x.env, {observationKey: 'u'}, withBinding(x))).outcomes.present, 1, label + ': duplicate slot');
    // replay, member and newly eligible
    const r = await discoveryWorld([memberItem, item], {seed: seedAB});
    await decide(r, memberItem);
    await decide(r, item, {filmId: 'tmdb_101'});
    const replayed = await Authority.replayUnassignedSlots(r.env, {}, {...r.context, availabilityBinding: swapAfterResolve(r.file, move)});
    assert.equal(replayed.outcomes.assigned, 3, label + ': replay writes every slot');
    assert.equal(replayed.outcomes.guard_skipped, 0, label + ': none skipped by a guard');
    assert.deepEqual([...new Set(refRows(r.file).map(row => row.canonical_film_id))], [null], label + ': replay rows unattached');
    // the binder attaches nothing while the captured identity is refused, and attaches later once it settles
    if (label.startsWith('claim')) {
      sqlite(r.file, "UPDATE film_external_id SET film_id='film:a' WHERE value='101'");
      const later = await Authority.bindUnattachedRows(r.env, {}, withBinding(r));
      assert.ok(later.written >= 1, label + ': the binder attaches later');
      assert.deepEqual([...new Set(refRows(r.file).map(row => row.canonical_film_id))], ['film:a']);
    }
  }
  void ledgerOnly;
}

// ---- 5. Off and absent schema: no binding call, no new statement, byte for byte the E1a behaviour ----
for (const setting of [null, 'off', 'ON']) {
  let calls = 0;
  const spy = {...Binding, resolveAttachments: async (...a) => { calls++; return Binding.resolveAttachments(...a); }};
  const w = await discoveryWorld([memberItem], {seed: seedA, setting});
  await decide(w, memberItem);
  assert.equal((await Authority.assignObservationSlots(w.env, {observationKey: 'a'}, {...w.context, availabilityBinding: spy})).outcomes.assigned, 2);
  assert.equal(calls, 0, `setting ${setting}: the resolver is never called`);
  assert.deepEqual(rows(w.file, 'SELECT COUNT(*) AS n FROM published_epg_show WHERE canonical_film_id IS NOT NULL'), [{n: 0}]);
  const replayWorld = await discoveryWorld([memberItem], {seed: seedA, setting});
  await decide(replayWorld, memberItem);
  await Authority.replayUnassignedSlots(replayWorld.env, {}, {...replayWorld.context, availabilityBinding: spy});
  assert.equal(calls, 0, `setting ${setting}: replay does not call the resolver`);
  const idle = await Authority.bindUnattachedRows(replayWorld.env, {}, {...replayWorld.context, availabilityBinding: spy});
  assert.equal(idle.inert, true, `setting ${setting}: the binder is inert`);
  assert.equal(calls, 0);
}
{
  // Schema without the columns (the chain only): the setting `on` is still inert.
  const file = path.join(root, 'old.sqlite');
  sqlite(file, chain.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
  sqlite(file, OPEN_FILM_PERSON);
  sqlite(file, "UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1; DROP TABLE discovery_epg_priority");
  const env = {DB: d1Standin(file), BUCKET: new MemoryBucket(), AVAILABILITY_SOURCE_REFS: 'on'};
  const taken = await Authority.acquireLease(env, {programmeRunId: null});
  assert.equal((await Authority.bindUnattachedRows(env, {}, {lease: taken.lease, availabilityBinding: Binding})).inert, true, 'absent columns: inert');
}

// ---- 6. Replay: one resolution of the page, every admission source attaches, the same Film from different sources ----
{
  const second = obs('b', {shows: slotShows(['f', 6, 90])});
  const w = await discoveryWorld([memberItem, second], {seed: seedA, members: [['mem1', '101']]});
  await decide(w, memberItem);
  await decide(w, second, {filmId: 'tmdb_101'});
  await Authority.upsertAdmissions(w.env, {tmdb_101: {id: 'tmdb_101', tmdbId: '101', canonicalIdentity: 'tmdb:101', title: 'Catalog Film'}}, {lease: w.env.discoveryLease});
  let calls = 0;
  const spy = {...Binding, resolveAttachments: async (...a) => { calls++; return Binding.resolveAttachments(...a); }};
  const out = await Authority.replayUnassignedSlots(w.env, {}, {...w.context, availabilityBinding: spy});
  assert.equal(out.outcomes.assigned, 3);
  assert.equal(calls, 1, 'the page is resolved once, not per row');
  assert.deepEqual([...new Set(refRows(w.file).map(r => r.canonical_film_id))], ['film:a'], 'member and catalog admissions of one Film attach to the same Film');
  assert.equal((await Authority.replayUnassignedSlots(w.env, {}, {...w.context, availabilityBinding: spy})).outcomes.assigned, 0, 'a restarted replay changes nothing (the slot is held)');
}

// ---- 7. The binder: NULL to survivor only, pinned run, keyset restart, no reassignment, no unbinding ----
{
  const items = [0, 1, 2, 3].map(i => obs('k' + i, {shows: slotShows(['c' + i, 1 + i, 90])}));
  const members = [['m0', '200'], ['m1', '201'], ['m2', '202'], ['m3', '203']];
  const w = await discoveryWorld(items, {members, setting: 'on'});
  for (const [index, item] of items.entries()) await decide(w, item, {filmId: members[index][0], tmdbId: members[index][1]});
  // Assigned with no resolution possible (no canonical Film yet): every row is unattached.
  assert.equal((await Authority.replayUnassignedSlots(w.env, {}, w.context)).outcomes.assigned, 4);
  assert.deepEqual(rows(w.file, 'SELECT COUNT(*) AS n FROM published_epg_show WHERE canonical_film_id IS NULL'), [{n: 4}]);
  const idle = await Authority.bindUnattachedRows(w.env, {}, withBinding(w));
  assert.equal(idle.inert, false); assert.equal(idle.complete, true); assert.equal(idle.written, 0, 'nothing resolves yet: nothing is written'); assert.equal(idle.unattached, 4);
  // Films appear later (admission is not an EPG write); the binder attaches only what resolves.
  film(w.file, 'film:m0', {tmdb: '200', lid: 'm0'}); film(w.file, 'film:m1', {tmdb: '201', lid: 'm1'}); film(w.file, 'film:m3', {tmdb: '203', lid: 'm3'});
  film(w.file, 'film:xx', {lid: 'm2'}); film(w.file, 'film:yy', {tmdb: '202'});    // m2: lid and tmdb disagree
  const before = filmCount(w.file);
  // A row already attached elsewhere is never reassigned.
  sqlite(w.file, "UPDATE published_epg_show SET canonical_film_id='film:other' WHERE film_id='m3'");
  // Page of one tuple, stopped after the first page, resumed from the returned cursor.
  let done = false;
  const part = await Authority.bindUnattachedRows(w.env, {limit: 1, shouldStop: () => done, timedCommit: async write => { const out = await write(); done = true; return out; }}, withBinding(w));
  assert.equal(part.complete, false); assert.match(part.after, /^tmdb:\d+$/, 'the keyset cursor names the last TMDB id of the page'); assert.equal(part.pages, 1);
  const rest = await Authority.bindUnattachedRows(w.env, {limit: 1, after: part.after}, withBinding(w));
  assert.equal(rest.complete, true); assert.equal(rest.after, '');
  assert.deepEqual(rows(w.file, 'SELECT film_id, canonical_film_id FROM published_epg_show ORDER BY film_id'), [
    {film_id: 'm0', canonical_film_id: 'film:m0'}, {film_id: 'm1', canonical_film_id: 'film:m1'},
    {film_id: 'm2', canonical_film_id: null}, {film_id: 'm3', canonical_film_id: 'film:other'},
  ], 'attached where the resolver settles; disagreement stays NULL; an attached row is never reassigned');
  assert.equal(filmCount(w.file), before, 'the binder creates no Film');
  const again = await Authority.bindUnattachedRows(w.env, {}, withBinding(w));
  assert.equal(again.written, 0, 'a replay of the binder writes nothing new (idempotent)');
  assert.deepEqual(rows(w.file, 'SELECT COUNT(*) AS n FROM published_epg_show WHERE canonical_film_id IS NULL'), [{n: 1}]);
  // The binder never writes NULL: an identity move after attachment leaves the attached rows alone.
  sqlite(w.file, "UPDATE film_external_id SET film_id='film:m1' WHERE value='200'");
  await Authority.bindUnattachedRows(w.env, {}, withBinding(w));
  assert.equal(rows(w.file, "SELECT canonical_film_id AS c FROM published_epg_show WHERE film_id='m0'")[0].c, 'film:m0', 'no unbind, no reassignment');
  // A stale pinned run writes nothing.
  const stale = await Authority.bindUnattachedRows(w.env, {programmeRunId: 'run-other'}, withBinding(w));
  assert.equal(stale.stale, true); assert.equal(stale.written, 0);
  // Identity movement between resolve and write inside the binder: the statement guard refuses.
  const moved = await discoveryWorld([items[0]], {members: [['m0', '200']], seed: file => { film(file, 'film:m0', {tmdb: '200', lid: 'm0'}); film(file, 'film:z', {}); }, setting: 'on'});
  await decide(moved, items[0], {filmId: 'm0', tmdbId: '200'});
  await Authority.replayUnassignedSlots(moved.env, {}, moved.context);              // no binding: row unattached
  const swap = {...Binding, resolveAttachments: async (...a) => { const out = await Binding.resolveAttachments(...a); sqlite(moved.file, "UPDATE film_external_id SET film_id='film:z' WHERE value='200'"); return out; }};
  const guarded = await Authority.bindUnattachedRows(moved.env, {}, {...moved.context, availabilityBinding: swap});
  assert.equal(guarded.attached, 1); assert.equal(guarded.written, 0, 'a claim moved between resolve and write binds nothing');
  assert.deepEqual(rows(moved.file, 'SELECT canonical_film_id AS c FROM published_epg_show'), [{c: null}]);
}

// ---- 8. Bounded actual plans: the binder pages seek the partial unbound indexes; the slot insert keeps its generation index ----
{
  const file = path.join(root, 'plan.sqlite');
  fs.copyFileSync(base, file);
  for (const [label, sqlText, index] of [
    ['binder TMDB keys', Authority.BIND_TMDB_KEYS_SQL, 'published_epg_show_unbound_tmdb'],
    ['binder lid keys', Authority.BIND_LID_KEYS_SQL, 'published_epg_show_unbound_lid'],
  ]) {
    const text = plan(file, sqlText.replace(/\?/g, (m, offset) => { const n = (sqlText.slice(0, offset).match(/\?/g) || []).length; return n === 0 ? "'r'" : n === 1 ? "''" : '5'; }));
    assert.match(text, new RegExp('USING (COVERING )?INDEX ' + index), label + ' seeks ' + index + ': ' + text);
    assert.doesNotMatch(text, /SCAN published_epg_show(?! USING)/, label + ' never scans the table');
  }
  const bound = Authority.boundSlotInsertSql(Binding);
  assert.match(bound, /^WITH g\(ok\) AS MATERIALIZED/);
  assert.match(bound, /INDEXED BY published_epg_show_by_generation/);
  assert.equal((bound.match(/\?/g) || []).length, 20, 'plan, storage key, references, survivor, slot address, hash and decision film: 20 binds');
  assert.doesNotMatch(bound, /published_epg_member|discovery_admission/, 'the active statement has no legacy Film test');
  assert.match(bound, /CASE WHEN \(SELECT ok FROM g\)=1 THEN \? ELSE NULL END/, 'the guard decides the attachment only');
  assert.doesNotMatch(bound.split('WHERE o.source_key')[1], /SELECT ok FROM g/, 'and is not part of the WHERE');
}

// ---- 9. A plan that cannot fit is never sent, and every statement the three writers submit is within the actual byte cap ----
{
  const bytes = text => new TextEncoder().encode(text).length;
  const sent = [];
  // Write batches only: a page's independent reads also travel as one batch (AIR-1005).
  const tap = w => ({...w.env, DB: d1Standin(w.file, {onBatch: async statements => { if (statements.every(item => /^\s*SELECT/i.test(item.text))) return; sent.push(...statements.map(item => bytes(item.text))); }})});
  const small = {...Binding, singlePlan: item => Binding.singlePlan(item, {maxBytes: 40}), binderStatement: (run, item) => Binding.binderStatement(run, item, {maxBytes: 40})};
  // assign and replay: an oversize plan is "not resolved": no write, the observation is not eligible
  const a = await discoveryWorld([memberItem], {seed: seedA});
  await decide(a, memberItem);
  assert.equal((await Authority.assignObservationSlots(a.env, {observationKey: 'a'}, {...a.context, availabilityBinding: small})).outcomes.film_absent, 2, 'assign: an unfittable plan is not sent');
  assert.equal(refRows(a.file).length, 0);
  const r = await discoveryWorld([memberItem], {seed: seedA});
  await decide(r, memberItem);
  assert.equal((await Authority.replayUnassignedSlots(r.env, {}, {...r.context, availabilityBinding: small})).outcomes.assigned, 0, 'replay: an unfittable plan is not sent');
  // binder: the tuple is counted as oversize, nothing is submitted, the rows stay NULL
  const b = await discoveryWorld([memberItem], {seed: file => { film(file, 'film:late', {}); }});
  await decide(b, memberItem);
  await Authority.replayUnassignedSlots(b.env, {}, b.context);                        // legacy path: rows with references, no attachment
  sqlite(b.file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:late','tmdb','101',1,0),('film:late','letterboxd','mem1',1,0)");
  const tooBig = await Authority.bindUnattachedRows(tap(b), {}, {...b.context, availabilityBinding: small});
  assert.equal(tooBig.oversize, 1); assert.equal(tooBig.written, 0); assert.equal(sent.length, 0, 'binder: no statement was submitted');
  assert.deepEqual([...new Set(refRows(b.file).map(row => row.canonical_film_id))], [null]);
  // default sizes: the ACTUAL statements of assign, replay and the binder stay under the cap
  const mk = async () => { const w = await discoveryWorld([memberItem], {seed: seedA}); await decide(w, memberItem); return w; };
  const a2 = await mk(); await Authority.assignObservationSlots(tap(a2), {observationKey: 'a'}, withBinding(a2));
  const r2 = await mk(); await Authority.replayUnassignedSlots(tap(r2), {}, withBinding(r2));
  const b2 = await discoveryWorld([memberItem], {seed: file => { film(file, 'film:late', {}); }}); await decide(b2, memberItem); await Authority.replayUnassignedSlots(b2.env, {}, b2.context);
  sqlite(b2.file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:late','tmdb','101',1,0),('film:late','letterboxd','mem1',1,0)");
  assert.equal((await Authority.bindUnattachedRows(tap(b2), {}, withBinding(b2))).written, 2);
  assert.ok(sent.length > 0 && Math.max(...sent) <= Binding.ATTACH_STATEMENT_BYTES, 'every submitted statement is within the cap (largest ' + Math.max(...sent) + ')');
}

// ---- 10. Binder against a ledger-only veto between resolve and write: nothing is attached ----
{
  const w = await discoveryWorld([memberItem], {seed: file => { film(file, 'film:late', {}); }});
  await decide(w, memberItem);
  await Authority.replayUnassignedSlots(w.env, {}, w.context);
  sqlite(w.file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:late','tmdb','101',1,0),('film:late','letterboxd','mem1',1,0)");
  const swap = {...Binding, resolveAttachments: async (...args) => { const out = await Binding.resolveAttachments(...args); refutes(w.file, 'film:late', 'mem1', '101', 'binder-race'); return out; }};
  const out = await Authority.bindUnattachedRows(w.env, {}, {...w.context, availabilityBinding: swap});
  assert.equal(out.attached, 1); assert.equal(out.written, 0, 'a ledger-only veto between resolve and write binds nothing');
  assert.deepEqual([...new Set(refRows(w.file).map(row => row.canonical_film_id))], [null]);
  const after = await Authority.bindUnattachedRows(w.env, {}, withBinding(w));
  assert.equal(after.written, 0, 'and while the veto stands the binder still binds nothing');
}

// ---- 11. Actual membership feeds the typed LID and the storage key (the sealed-TMDB match is the legacy test only): a member whose later verified decision names another TMDB id ----
{
  // mem1 is a programme member sealed with 101; a later verified decision names mem1 and 202.
  const item = obs('m', {shows: slotShows(['c', 1, 90])});
  const disagree = file => { film(file, 'film:a', {tmdb: '101', lid: 'mem1'}); film(file, 'film:b', {tmdb: '202'}); };
  const w = await discoveryWorld([item], {seed: disagree});
  await decide(w, item, {tmdbId: '202'});
  const refused = await Authority.assignObservationSlots(w.env, {observationKey: 'm'}, withBinding(w));
  assert.equal(refused.outcomes.assigned, 0); assert.equal(refused.outcomes.film_absent, 1, 'the LID resolves to A and TMDB 202 to B: the shared predicate refuses the disagreement (the LID is not erased first)');
  assert.equal(refRows(w.file).length, 0, 'no tmdb_202 row bound to B');
  const wr = await discoveryWorld([item], {seed: disagree});
  await decide(wr, item, {tmdbId: '202'});
  assert.equal((await Authority.replayUnassignedSlots(wr.env, {}, withBinding(wr))).outcomes.assigned, 0, 'replay refuses it too');
  assert.equal(refRows(wr.file).length, 0);
  // After a legitimate correction both references resolve to the SAME Film: the member storage key and LID are kept.
  const same = file => { film(file, 'film:a', {tmdb: '101', lid: 'mem1'}); sqlite(file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb','202',1,0)"); };
  for (const mode of ['assign', 'replay']) {
    const x = await discoveryWorld([item], {seed: same});
    await decide(x, item, {tmdbId: '202'});
    const out = mode === 'assign' ? await Authority.assignObservationSlots(x.env, {observationKey: 'm'}, withBinding(x)) : await Authority.replayUnassignedSlots(x.env, {}, withBinding(x));
    assert.equal(out.outcomes.assigned, 1, mode);
    assert.deepEqual(refRows(x.file), [{film_id: 'mem1', source_lid: 'mem1', source_tmdb: '202', canonical_film_id: 'film:a'}], mode + ': the member storage key and typed LID are kept, bound to the one Film');
    if (mode === 'assign') assert.equal((await Authority.assignObservationSlots(x.env, {observationKey: 'm'}, withBinding(x))).outcomes.present, 1, 'duplicate detection uses the selected storage key');
  }
  // The off path keeps its own duplicate detection (the decision's film id only).
  const off = await discoveryWorld([memberItem], {seed: seedA, setting: 'off'});
  await decide(off, memberItem);
  await Authority.assignObservationSlots(off.env, {observationKey: 'a'}, withBinding(off));
  assert.equal((await Authority.assignObservationSlots(off.env, {observationKey: 'a'}, withBinding(off))).outcomes.present, 2);
}

// ---- 12. The ACTUAL bound slot statement is measured: when it does not fit the cap the slot is deferred, nothing is written, nothing aborts ----
{
  let measured = 0;
  const tooBig = {...Binding, statementBytes: statement => { if (statement[0].startsWith('WITH g(ok)')) { measured++; return Binding.ATTACH_STATEMENT_BYTES + 1; } return Binding.statementBytes(statement); }};
  const a = await discoveryWorld([memberItem], {seed: seedA});
  await decide(a, memberItem);
  const assigned = await Authority.assignObservationSlots(a.env, {observationKey: 'a'}, {...a.context, availabilityBinding: tooBig});
  assert.equal(assigned.outcomes.assigned, 0); assert.equal(assigned.outcomes.statement_deferred, 2, 'assign defers the slots whose statement does not fit');
  assert.deepEqual([...new Set(assigned.skipped.map(item => item.reason))], ['statement_deferred']);
  assert.equal(refRows(a.file).length, 0);
  const r = await discoveryWorld([memberItem], {seed: seedA});
  await decide(r, memberItem);
  const replayed = await Authority.replayUnassignedSlots(r.env, {}, {...r.context, availabilityBinding: tooBig});
  assert.equal(replayed.outcomes.assigned, 0); assert.equal(replayed.outcomes.statement_deferred, 2, 'replay defers them too'); assert.equal(refRows(r.file).length, 0);
  assert.ok(measured >= 4, 'the constructed statements were the ones measured (' + measured + ')');
  // The same statements, fitting, are written.
  const ok = await discoveryWorld([memberItem], {seed: seedA});
  await decide(ok, memberItem);
  assert.equal((await Authority.assignObservationSlots(ok.env, {observationKey: 'a'}, withBinding(ok))).outcomes.assigned, 2);
}

// A deadline that arrives between assignment batches writes the batch already started and does not start the next one. Callers that pass no stop keep every batch.
{
  const shows = Array.from({length: Authority.STATEMENT_CAP - 1}, (_, i) => ({channelId: 'c' + i, channel: 'C', start: START + i * 2 * 3600000, end: START + i * 2 * 3600000 + 90 * MIN}));
  const item = obs('wide', {shows});
  const w = await discoveryWorld([item], {seed: seedA});
  await decide(w, item);
  let commits = 0, beats = 0;
  const out = await Authority.assignObservationSlots(w.env, {observationKey: 'wide', shouldStop: () => commits >= 1, beforeBatch: async () => { beats++; }, timedCommit: async write => { const result = await write(); commits++; return result; }}, withBinding(w));
  assert.equal(out.reason, 'stopped');
  assert.equal(commits, 1, 'one batch is committed');
  assert.equal(beats, 1, 'the heartbeat runs on the batch that starts');
  assert.equal(refRows(w.file).length, Authority.STATEMENT_CAP - 2, 'the next batch does not start after the deadline');
  const plain = await discoveryWorld([memberItem], {seed: seedA});
  await decide(plain, memberItem);
  assert.equal((await Authority.assignObservationSlots(plain.env, {observationKey: 'a'}, withBinding(plain))).outcomes.assigned, 2, 'a caller without a deadline still assigns every batch');
}

console.log('availability binding discovery (AIR-848): assignment and replay under the guard, widened eligibility, same Film from every admission source, refusals and identity movement, off and absent-schema inert, binder NULL-to-survivor with keyset restart, bounded plans');
