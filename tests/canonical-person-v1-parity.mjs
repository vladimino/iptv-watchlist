import {scratchDir} from './scratch-dir.mjs';
// AIR-763 (ADR 0236 card V1): the strictly read-only live-parity runner (scripts/canonical-person-v1-parity.mjs).
// Offline only: a reconciled scratch sqlite built with the real O2 operator (seed + run, saving the baseline/facts state), then
// the V1 runner over the real S7 reader and the pure S8 harness. Nothing here calls Cloudflare or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as O2 from '../scripts/canonical-person-o2-production.mjs';
import * as V1 from '../scripts/canonical-person-v1-parity.mjs';
import * as Reader from '../src/canonical-person-reader.js';
import * as Members from '../src/canonical-person-membership.js';
import {mutateFilm} from '../src/canonical-mutations.js';
import {recordPersonState} from '../src/canonical-person-state.js';

const AT = '2026-12-08T10:00:00.000Z';
const now = () => AT;
const sha = V1.operatorSha256();
assert.match(sha, /^[0-9a-f]{64}$/);
assert.notEqual(sha, O2.operatorSha256(), 'V1 has its own exact-file pin');
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + String(error.stack).slice(0, 400)); return error; } assert.fail('expected ' + reason); };
const A = (...args) => ['node', 'v1', ...args];

// ---- arguments ----
const TREEARG = 'a'.repeat(40);
const vargs = (...extra) => A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', TREEARG, '--state-dir', '/tmp/o2', '--work-dir', '/tmp/w', ...extra);
assert.deepEqual(V1.parseArgs(A()), {report: {configured: false, writes: false, writeState: 'none'}});
assert.deepEqual(V1.parseArgs(A('--target', 'iptv')), {command: 'status', params: {}});
assert.deepEqual(V1.parseArgs(A('--target', 'iptv', '--estimate')), {command: 'estimate', params: {}});
{
  const parsed = V1.parseArgs(vargs());
  assert.equal(parsed.command, 'verify');
  assert.equal(parsed.params.keyProbes, 'claims'); assert.equal(parsed.params.witnessesPerClass, 3); assert.equal(parsed.params.keepReplica, false);
  assert.equal(V1.parseArgs(vargs('--keep-replica', '--witnesses-per-class', '5', '--key-probes', 'competing', '--report-file', '/tmp/v1/report.json')).params.reportFile, '/tmp/v1/report.json');
}
for (const bad of [
  A('--verify'), A('--target', 'other'), A('--target', 'iptv', '--verify'), A('--target', 'iptv', '--verify', '--operator-sha256', sha),
  vargs('--key-probes', 'none'), vargs('--witnesses-per-class', 'x'), vargs('--reader-scope', 'all'),
  A('--target', 'iptv', '--verify', '--operator-sha256', 'abc', '--tree', TREEARG, '--state-dir', '/tmp/o2', '--work-dir', '/tmp/w'),
  A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', 'xyz', '--state-dir', '/tmp/o2', '--work-dir', '/tmp/w'),
  A('--target', 'iptv', '--estimate', '--state-dir', '/tmp/o2'), A('--target', 'iptv', '--status', '--operator-sha256', sha),
  A('--target', 'iptv', '--seed'), A('--target', 'iptv', '--run'), A('--target', 'iptv', '--status', '--verify'), A('--bogus'),
]) assert.throws(() => V1.parseArgs(bad), error => error.name === 'OperatorStop' && error.exit === 2, JSON.stringify(bad));
for (const [extra, reason] of [[['--report-file', '/tmp/o2/baseline.json'], 'report_file_in_state_dir']]) assert.throws(() => V1.parseArgs(vargs(...extra)), error => error.reason === reason, reason);
assert.throws(() => V1.parseArgs(A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', TREEARG, '--state-dir', '/tmp/o2', '--work-dir', '/tmp/o2/replica')), error => error.reason === 'work_dir_invalid', 'the replica never lives in the O2 state directory');
assert.throws(() => V1.parseArgs(A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', TREEARG, '--state-dir', '/tmp/o2', '--work-dir', path.resolve('scratch-replica'))), error => error.reason === 'work_dir_invalid', 'nor inside the repository');

// ---- the transport guard: one SELECT/WITH statement or a GET, nothing else ----
{
  const post = sqlText => ({method: 'POST', body: JSON.stringify({sql: sqlText})});
  assert.equal(V1.isReadOnlyRequest({method: 'GET'}), true);
  assert.equal(V1.isReadOnlyRequest(post('SELECT 1;')), true);
  assert.equal(V1.isReadOnlyRequest(post('WITH RECURSIVE f(id) AS (SELECT 1) SELECT id FROM f;')), true);
  assert.equal(V1.isReadOnlyRequest(post("SELECT 'update' AS word;")), true, 'a verb inside a string literal is data');
  for (const bad of [post('INSERT INTO person VALUES (1)'), post('UPDATE person SET id=1'), post('DELETE FROM person'), post('SELECT 1; DELETE FROM person'), post('WITH x AS (SELECT 1) DELETE FROM person'),
    post('PRAGMA writable_schema=1'), {method: 'POST', body: JSON.stringify({batch: [{sql: 'SELECT 1'}]})}, {method: 'POST', body: 'not json'}, {method: 'PUT', body: JSON.stringify({sql: 'SELECT 1'})}, {method: 'POST', body: JSON.stringify({sql: 'SELECT 1', extra: 1})}]) {
    assert.equal(V1.isReadOnlyRequest(bad), false, JSON.stringify(bad));
  }
  let sent = 0;
  const guarded = V1.readOnlyFetch(async () => { sent++; return {ok: true, status: 200, json: async () => ({success: true, result: [{success: true, results: [], meta: {rows_written: 0}}]})}; });
  await stop(guarded('u', post('DELETE FROM person')), 'read_only_violation');
  assert.equal(sent, 0, 'a refused request never leaves the process');
  const clean = await guarded('u', post('WITH x AS (SELECT 1) SELECT * FROM x'));
  assert.equal(clean.ok, true);
  const dirty = V1.readOnlyFetch(async () => ({ok: true, status: 200, json: async () => ({success: true, result: [{success: true, results: [], meta: {rows_written: 2}}]})}));
  const rejected = await dirty('u', post('WITH x AS (SELECT 1) SELECT * FROM x'));
  assert.equal(rejected.ok, false, 'a WITH read whose answer states written rows is an error, as for SELECT');
}

// ---- a reconciled world: the real O2 operator seeds and merges a legacy-shaped scratch database ----
const exec = (file, statements) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + statements, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const LA = s => 'person:actor/' + s, LD = s => 'person:director/' + s, TA = n => 'person:tmdb_actor/' + n, TD = n => 'person:tmdb_director/' + n;
const ALL = [LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190), LA('b-actor'), TA(700), TA(600), TA(601), 'person:role/alone'];
const NAMES = {[LA('clint-eastwood')]: 'Clint Eastwood', [LD('clint-eastwood')]: 'Clint Eastwood', [TA(190)]: 'Clint Eastwood', [TD(190)]: 'Clint Eastwood', [TA(600)]: 'Same Name', [TA(601)]: 'Same Name'};
function reconciledWorld(prefill = true) {
  const file = migrated();
  exec(file, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,'tmdb:2','${AT}');
    INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ALL.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
    ${prefill ? `INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'person',id,1,'${AT}' FROM person;` : ''}
    INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
      ('${LA('clint-eastwood')}','wikidata','Q43203',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(190)}','wikidata','Q43203',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
      ('${LA('b-actor')}','imdb','nm0000999',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(700)}','imdb','nm0000999',1,0,'{"source":"tmdb","obtained":"external_ids"}');
    INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ${ALL.map(id => `('${id}','name','${NAMES[id] ?? id.split('/')[1]}','{"source":"legacy"}')`).join(',')};
    INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES
      ('film:tmdb:1','${LA('clint-eastwood')}','actor',0),('film:tmdb:1','${TA(190)}','actor',1),('film:tmdb:1','${LD('clint-eastwood')}','director',0),('film:tmdb:1','${TD(190)}','director',1),
      ('film:tmdb:1','${TA(600)}','actor',2),('film:tmdb:1','${TA(601)}','actor',3),('film:tmdb:2','${TA(700)}','actor',0),('film:tmdb:2','${LA('b-actor')}','actor',1);
  `);
  return file;
}
const file = reconciledWorld();
const db = d1Standin(file);
const stateDir = scratchDir('air763-o2-');
const o2sha = O2.operatorSha256();
await O2.execute('seed', {binding: db, params: {operatorSha256: o2sha, at: AT, batchSize: 4}, now});
await O2.execute('preflight', {binding: db, now, params: {stateDir}});
const ran = await O2.execute('run', {binding: db, params: {operatorSha256: o2sha, at: AT, stateDir}, now});
assert.equal(ran.done, true);
assert.equal(ran.validation.ok, true);
const membership = Object.fromEntries(sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id').map(row => [row.record_id, row.person_id]));
assert.equal(new Set([LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190)].map(id => membership[id])).size, 1, 'O2 merged the clint group');

// ---- helpers for the replica design ----
const dump = () => sqliteSync(['-bail', file], {input: '.dump', encoding: 'utf8', maxBuffer: 1 << 28}).stdout;
const digestOfFile = target => crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
const stateBytes = () => [path.join(stateDir, 'baseline.json'), path.join(stateDir, 'facts.json')].map(digestOfFile);
const o2State = V1.loadO2State(stateDir);
const TREE = 'a'.repeat(40);
const gitProbe = () => ({tree: TREE, commit: 'b'.repeat(40), clean: true});
const work = () => path.join(scratchDir('air763-w-'), 'replica');
const verifyArgs = (extra = {}) => ({operatorSha256: sha, tree: TREE, stateDir, workDir: work(), keyProbes: 'claims', witnessesPerClass: 3, keepReplica: false, reconcileBudget: 100000, ...extra});
const run = (binding, extra = {}, more = {}) => V1.execute('verify', {binding, params: verifyArgs(extra), now, gitProbe, ...more});
const copyWorld = tag => { const copy = file.replace(/\.sqlite$/, '-' + tag + '.sqlite'); fs.copyFileSync(file, copy); return copy; };
// d1Standin AWAITS what onQuery returns, so an injected effect must be RETURNED (a Promise from an async real writer is awaited and its rejection propagates before the read it interrupts)
const firstRecursive = (copy, effect) => { let done = false; return d1Standin(copy, {onQuery: text => { if (!done && /^\s*WITH RECURSIVE/i.test(text)) { done = true; return effect(); } }}); };

// ---- status and estimate: read-only, exact counts, no reader census ----
{
  const batches = db.calls.batches;
  const status = await V1.execute('status', {binding: db, now});
  assert.equal(status.decision, 'ready_for_estimate');
  assert.equal(status.missingRecords, 0);
  assert.equal(status.operatorSha256, sha);
  const est = await V1.execute('estimate', {binding: db, now});
  assert.equal(est.writes, false);
  assert.equal(est.counts.person_record, ALL.length);
  assert.equal(est.counts.holders, new Set(Object.values(membership)).size);
  assert.equal(est.counts.multiRecordHolders, 2);
  assert.equal(est.capture.tables, V1.EXTRACT_TABLES.length);
  assert.ok(est.capture.keysetPages >= V1.EXTRACT_TABLES.length);
  assert.equal(est.fence.fences, 3);
  assert.equal(est.productionReadsTotal, est.capture.readsTotal + est.fence.readsTotal + est.grounding.readsMax, 'the planning envelope includes the capture, the three fences AND the grounding');
  assert.ok(est.productionReadsTotal < 3000 && est.physicalRequests.worstCaseTotal >= est.productionReadsTotal && est.physicalRequests.groundingNestedWorstCase === est.grounding.readsMax * (1 + est.physicalRequests.transportRetriesPerRequestMax) ** 2, 'a bulk capture plus bounded grounding, not a per-holder census: ' + est.productionReadsTotal);
  assert.equal(est.grounding.holderWitnessesMax, 18);
  assert.deepEqual([V1.pagesOf(0), V1.pagesOf(1999), V1.pagesOf(2000), V1.pagesOf(4000), V1.pagesOf(4001)], [1, 1, 2, 3, 3], 'a keyset scan ends on a short page: an exact multiple costs one more read');
  assert.equal(db.calls.batches, batches, 'status/estimate send no batch');
}

// ---- the passing run: replica replay of EVERY holder + live grounding ----
const before = {dump: dump(), state: stateBytes()};
const trace = [];
const traced = d1Standin(file, {onQuery: text => trace.push(text)});
const dir1 = work();
const report = await V1.execute('verify', {binding: traced, params: verifyArgs({workDir: dir1}), now, gitProbe});
const holders = new Set(Object.values(membership)).size;
assert.equal(report.writes, false);
assert.equal(report.ok, true, JSON.stringify(report.findings.filter(f => f.class === 'loss' || f.class === 'regression'), null, 1));
assert.equal(report.passed, true, JSON.stringify([report.findings.filter(f => f.class === 'incomplete'), report.liveObservation.mismatches, report.readerUnserved]));
assert.equal(report.replay.source, 'offline_replay');
assert.equal(report.replay.holders, holders, 'EVERY holder went through the real S7 on the replica');
assert.equal(report.reader.complete, true);
assert.equal(report.snapshot.match, true, 'supplied digests equal the recomputed ones');
assert.equal(report.facts.lost, 0);
assert.deepEqual(report.readerUnserved, []);
assert.equal(report.liveObservation.source, 'live_observation');
assert.match(report.liveObservation.scope, /not a census/);
assert.deepEqual(report.liveObservation.mismatches, []);
assert.ok(report.liveObservation.attempted > 0, 'the replica was grounded in the live reader');
assert.ok(report.liveObservation.missingShapes.includes('multi_page_filmography'), 'a shape the data lacks is reported missing, never faked');
assert.equal(report.production.writes, 0);
assert.ok(report.production.statements > 0 && report.production.statements < 1000, 'a bounded number of production reads: ' + report.production.statements);
assert.ok(report.replay.statements > holders * 5, 'the replay statements ran on the replica, not production');
assert.equal(report.operatorSha256, sha);
assert.equal(report.evidence.pins.tree, TREE);
assert.equal(report.evidenceSha256, V1.evidenceSha256(report.evidence));
assert.equal(V1.verifyEvidence(report), true);
assert.equal(V1.verifyEvidence({...report, evidence: {...report.evidence, tables: {}}}), false, 'a tampered evidence block no longer matches its digest');
assert.equal(report.evidence.schema.differing.length, 0);
assert.equal(report.evidence.fences.before.personDigest, report.evidence.fences.afterGrounding.personDigest, 'same fence before, after the capture and after the grounding');
assert.equal(report.evidence.tables.person_record.rows, ALL.length);
assert.equal(report.replica.deleted, true);
assert.equal(fs.existsSync(dir1), false, 'the replica is deleted when the run ends');

// production side: reads only, bounded, byte-identical afterwards
assert.ok(trace.length > 20 && trace.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'every production statement is a read: ' + trace.find(text => !/^\s*(SELECT|WITH)\b/i.test(text)));
assert.equal(traced.calls.batches, 0);
assert.equal(dump(), before.dump, 'the database is unchanged');
assert.deepEqual(stateBytes(), before.state, 'the O2 baseline and facts are never rewritten');

// the S8 baseline manifest is computed from the REAL captured revisions (a missing row is revision 0, nothing else): equal to an independent computation from the live rows
{
  const base = o2State.baselinePlan.manifest?.revisions ?? o2State.baselinePlan.revisions;
  assert.ok(base && Object.keys(base).length > 0, 'the O2 baseline carries the holder revisions');
  const live = Object.fromEntries(sql(file, "SELECT id,revision FROM canonical_revision WHERE kind='person'").map(row => [row.id, row.revision]));
  const holderIds = [...new Set(Object.values(membership))].sort();
  const expected = [...new Set([...Object.keys(base), ...holderIds])].filter(id => base[id] !== (holderIds.includes(id) ? (live[id] ?? 0) : undefined)).sort();
  assert.deepEqual(report.baseline.manifest.movedPersons, expected, 'movedPersons from the captured revisions');
  assert.ok(expected.length > 0 && holderIds.some(id => !expected.includes(id)), 'both moved and unchanged holders exist');
  assert.equal(report.evidence.revisions.baselineManifest.movedPersons, expected.length);
  assert.equal(report.evidence.revisions.baselineManifest.unchangedHolders, holderIds.filter(id => !expected.includes(id)).length);
  assert.equal(report.evidence.revisions.personRows, Object.keys(live).length);
  assert.equal(report.evidence.revisions.loadedAtCapture, Object.keys(live).length + sql(file, "SELECT COUNT(*) AS n FROM canonical_revision WHERE kind='film'")[0].n);
  assert.ok(report.evidence.revisions.baselineRetiredHolders > 0, 'holders that retired since the baseline are counted, not required to have a row');
  assert.equal(report.typedLegacy.missingForShadowed.keys, 0, 'typed legacy keys of shadowed records are all present');
  assert.equal(report.evidence.typedLegacy.missingForShadowed.records, 0);
}

// ---- the sparse revision contract: a missing row is revision 0 and never an error; presence is compared exactly in the fence ----
{
  const fence = (person, film = {}, counts = {t: 1}) => ({markersDigest: 'm', counts, revisions: {person, film}});
  assert.equal(V1.fenceDiff(fence({a: 1}), fence({a: 1})).moved, false);
  assert.deepEqual(V1.fenceDiff(fence({a: 1}), fence({})).movedPersons, ['a'], 'a row that disappears is a movement');
  assert.deepEqual(V1.fenceDiff(fence({}), fence({a: 1})).movedPersons, ['a'], 'a row that appears is a movement (the first real writer creates revision 1)');
  assert.deepEqual(V1.fenceDiff(fence({a: 0}), fence({})).movedPersons, ['a'], 'a physical zero is not a missing row');
  assert.deepEqual(V1.fenceDiff(fence({}), fence({a: 0})).movedPersons, ['a']);
  assert.equal(V1.fenceDiff(fence({a: 0}), fence({a: 0})).moved, false);
  assert.deepEqual(V1.fenceDiff(fence({}, {}), fence({}, {'film:x': 2})).movedFilms, ['film:x']);
}

// schema_contract.version is recorded in markersDigest and omitted from the invalidation pin (ADR 0263)
{
  const markers = (over = {}) => ({
    personAuthority: [{id: 1, mode: 'legacy', generation: 0, updated_at: 't'}],
    filmPerson: [{id: 1, mode: 'd1', cutover: 'open', generation: 2}],
    filmBaseline: [{id: 1, state: 'verified', reference: 't', updated_at: 't'}],
    owner: [{id: 1, mode: 'd1', generation: 1, writes: 'open'}],
    schemaContract: [{id: 1, version: 83}],
    ...over,
  });
  const fenceOf = (over = {}) => {
    const m = markers(over);
    return {markers: m, markersDigest: V1.markersDigestOf(m), counts: {t: 1}, revisions: {person: {}, film: {}}};
  };
  const a = fenceOf();
  const bumped = fenceOf({schemaContract: [{id: 1, version: 86}]});
  assert.notEqual(a.markersDigest, bumped.markersDigest, 'the recorded digest still sees the version');
  assert.equal(V1.authorityMarkersDigest(a.markers), V1.authorityMarkersDigest(bumped.markers));
  assert.equal(V1.fenceDiff(a, bumped).markersMoved, false);
  assert.deepEqual(V1.fenceDiff(a, bumped).movedMarkers, []);
  assert.equal(V1.fenceDiff(a, bumped).moved, false);
  const person = fenceOf({personAuthority: [{id: 1, mode: 'canonical', generation: 0, updated_at: 't'}]});
  assert.equal(V1.fenceDiff(a, person).markersMoved, true);
  assert.deepEqual(V1.fenceDiff(a, person).movedMarkers, ['personAuthority']);
  const film = fenceOf({filmPerson: [{id: 1, mode: 'd1', cutover: 'open', generation: 3}]});
  assert.deepEqual(V1.fenceDiff(a, film).movedMarkers, ['filmPerson']);
  const baseline = fenceOf({filmBaseline: [{id: 1, state: 'open', reference: 't', updated_at: 't'}]});
  assert.deepEqual(V1.fenceDiff(a, baseline).movedMarkers, ['filmBaseline']);
  const owner = fenceOf({owner: [{id: 1, mode: 'd1', generation: 2, writes: 'open'}]});
  assert.deepEqual(V1.fenceDiff(a, owner).movedMarkers, ['owner']);
}

// ---- monotonicity against the saved baseline: a still-existing holder's positive revision must not disappear or decrease ----
{
  const copy = copyWorld('regress');
  const holder = membership[TA(600)];
  exec(copy, `DELETE FROM canonical_revision WHERE kind='person' AND id='${holder}';`);
  const gone = await stop(run(d1Standin(copy)), 'baseline_revision_regressed');
  assert.equal(gone.details.sample[0].id, holder); assert.equal(gone.details.sample[0].current, 0);
  const raised = scratchDir('air763-raised-');
  const doc = JSON.parse(fs.readFileSync(path.join(stateDir, 'baseline.json'), 'utf8'));
  const holders = Object.keys(doc.plan.manifest?.revisions ?? doc.plan.revisions);
  (doc.plan.manifest?.revisions ?? doc.plan.revisions)[holders[0]] = 99;
  fs.writeFileSync(path.join(raised, 'baseline.json'), JSON.stringify(doc)); fs.copyFileSync(path.join(stateDir, 'facts.json'), path.join(raised, 'facts.json'));
  const lower = await stop(run(db, {stateDir: raised}), 'baseline_revision_regressed');
  assert.equal(lower.details.sample[0].baseline, 99, 'a decreased revision is refused as well');
}

// ---- a typed legacy key a shadowed record lacks is a real gap: the run stops (as O2 does) ----
{
  const copy = copyWorld('typed');
  const row = sql(copy, "SELECT e.record_id AS r,e.scheme AS s,e.value AS v FROM person_record_external_id e JOIN person_external_id l ON l.person_id=e.record_id LIMIT 1")[0];
  assert.ok(row, 'the fixture has a typed legacy key mirrored on its record');
  exec(copy, `DELETE FROM person_record_external_id WHERE record_id='${row.r}' AND scheme='${row.s}' AND value='${row.v}';`);
  const error = await stop(run(d1Standin(copy)), 'typed_legacy_gap_for_shadowed');
  assert.ok(error.details.keys > 0);
}

// keep-replica keeps it; a non-empty work dir is refused
{
  const kept = work();
  const out = await run(db, {workDir: kept, keepReplica: true});
  assert.equal(out.replica.kept, true);
  assert.equal(fs.existsSync(path.join(kept, 'replica.sqlite')), true);
  await stop(run(db, {workDir: kept}), 'work_dir_not_empty');
}

// ---- the consumed Film projection is pinned to the consumers' sources: a new Film read in S7/O2 must extend FILM_PROJECTION or this fails ----
{
  const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const filmTables = text => [...text.matchAll(/\b(?:FROM|JOIN)\s+(film(?:_[a-z_]+)?)\b/gi)].map(match => match[1].toLowerCase());
  const consumed = new Set(V1.FILM_PROJECTION.map(item => item.name));
  // S7 (everything readCanonicalPerson/readPersonFilmography/readPersonAliases/resolvePersonByKey read) and the S7 read model
  for (const file of ['src/canonical-person-reader.js', 'src/domain/canonical-person-read-model.js', 'src/domain/canonical-person-parity.js']) {
    for (const table of filmTables(read(file))) assert.ok(consumed.has(table), file + ' reads ' + table + ' which is not in FILM_PROJECTION');
  }
  assert.ok(filmTables(read('src/canonical-person-reader.js')).includes('film_redirect'));
  // the reader's film_redirect column list is pinned too (a new column read there must extend the projection); the pin covers table names, the O2 column lists and
  // this list, not a new column of an already-projected table read from some other consumer file
  const redirectSelects = [...read('src/canonical-person-reader.js').matchAll(/SELECT ([^']*?) FROM film_redirect/g)].map(match => match[1].replace(/\s/g, ''));
  assert.ok(redirectSelects.length > 0); for (const columns of redirectSelects) assert.equal(columns, 'from_id,to_film_id');
  // O2 readSnapshot/verifiedFilms (the S8 `films` input): exactly these columns
  const o2 = read('scripts/canonical-person-o2-production.mjs');
  assert.ok(o2.includes("'SELECT id,canonical_identity FROM film WHERE id>? ORDER BY id LIMIT '"), 'O2 reads film.id and film.canonical_identity only');
  assert.ok(o2.includes("SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('tmdb','tmdb_tv')"), 'O2 reads these film_external_id columns only');
  const spec = Object.fromEntries(V1.FILM_PROJECTION.map(item => [item.name, item]));
  assert.equal(spec.film.select, 'id,canonical_identity');
  assert.equal(spec.film_external_id.select, 'film_id,scheme,value,trusted,conflicting');
  assert.ok(spec.film_external_id.where.includes("'tmdb','tmdb_tv'"));
  // the projection tables are all captured tables, so a replica comparison is possible
  for (const name of consumed) assert.ok(V1.EXTRACT_TABLES.some(item => item.name === name), name + ' is captured');
}

// ---- the replica equals production for the reader: a different live schema is refused ----
{
  const copy = copyWorld('schema');
  const idx = sql(copy, "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('person_record','film_person_credit_record','person_record_alias','person_key_claim') AND sql IS NOT NULL LIMIT 1")[0]?.name;
  assert.ok(idx, 'the fixture has an index to drop');
  exec(copy, 'DROP INDEX ' + idx + ';');
  const error = await stop(run(d1Standin(copy)), 'schema_definition_mismatch');
  assert.ok(error.details.differing.some(item => item.includes(idx)));
}

// ---- baseline + causal delta: ordinary concurrent writes are followed, never a reason to restart; authority/integrity failures stay stops ----
{
  // a Person revision that moves during the capture (only the revision row: data identical) is refreshed from its dependency closure and the run passes
  const copy = copyWorld('move-person'); let moved = false;
  const live = d1Standin(copy, {onQuery: text => { if (!moved && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { moved = true; exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`); } }});
  const result = await run(live, {reconcileBudget: null});
  assert.equal(result.evidence.fences.reconcile.statementBudget > 0, true, 'the default envelope is twice a restart: ' + result.evidence.fences.reconcile.statementBudget);
  assert.equal(moved, true); assert.equal(result.passed, true);
  const rounds = result.evidence.fences.reconcile.afterCapture;
  assert.equal(rounds.length, 1); assert.equal(rounds[0].movedPersons, 1); assert.equal(rounds[0].movedFilms, 0);
  assert.ok(rounds[0].refreshed.rows.person >= 1, 'the Person closure was re-read');
  assert.equal(result.evidence.fences.reconcile.regroundingPasses, 0);
}
// Film-only movement: accepted ONLY when the consumed Film projection of exactly the moved Films equals the replica (an irrelevant update); relevant changes still stop
const FILM_REV = `INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:1',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`;
const filmWorld = (tag, setup = '') => { const copy = copyWorld(tag); if (setup) exec(copy, setup); return copy; };
// `late`: the effect fires after the LAST captured table (owner_review_entry), i.e. after every Film table of the replica was already read; the default fires mid-capture
const duringCapture = (copy, effect, late = false) => { let fired = false; const at = late ? /^SELECT \* FROM owner_review_entry/ : /^SELECT \* FROM film_person_credit_record ORDER BY/; return {live: d1Standin(copy, {onQuery: text => { if (!fired && at.test(text)) { fired = true; return effect(copy); } }}), fired: () => fired}; };
{
  // an irrelevant Film update during the capture (revision bump, title/updated_at only): the run passes, the recheck is reported
  const copy = filmWorld('film-irrelevant-capture');
  const {live, fired} = duringCapture(copy, c => exec(c, `UPDATE film SET updated_at='2026-12-09T00:00:00.000Z' WHERE id='film:tmdb:1'; ${FILM_REV}`));
  const result = await run(live);
  assert.equal(fired(), true);
  assert.equal(result.passed, true, 'an irrelevant Film revision movement does not stop V1');
  const rounds = result.evidence.fences.reconcile.afterCapture;
  assert.equal(rounds.length, 1); assert.equal(rounds[0].movedFilms, 1); assert.equal(rounds[0].movedPersons, 0);
  assert.deepEqual(result.evidence.fences.reconcile.afterGrounding, []);
}
{
  // an irrelevant Film update during the grounding. A credit write may already have bumped this Film, so the inject moves that revision rather than assuming the row is absent.
  const copy = filmWorld('film-irrelevant-ground');
  const live = firstRecursive(copy, () => exec(copy, `UPDATE film SET updated_at='2026-12-09T00:00:01.000Z' WHERE id='film:tmdb:2'; INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:2',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const result = await run(live);
  assert.equal(result.passed, true);
  assert.equal(result.evidence.fences.reconcile.afterGrounding.find(item => item.round === 1).movedFilms, 1);
  assert.deepEqual(result.evidence.fences.reconcile.afterCapture, []);
}
// ---- the injection helpers are DETERMINISTIC: an async effect is awaited before the read it interrupts, and its failure propagates (regression for a harness race) ----
{
  const slow = c => new Promise(resolve => setTimeout(resolve, 150)).then(() => exec(c, `UPDATE film SET updated_at='2026-12-09T00:00:09.000Z' WHERE id='film:tmdb:1'; ${FILM_REV}`));
  // during the capture: with the old fire-and-forget helper this effect committed after the fences and the recheck record was null
  {
    const copy = filmWorld('async-capture');
    const {live, fired} = duringCapture(copy, slow);
    const result = await run(live);
    assert.equal(fired(), true); assert.equal(result.passed, true);
    assert.equal(result.evidence.fences.reconcile.afterCapture[0].movedFilms, 1, 'a delayed async effect finished before the next read, so the fence saw it');
  }
  // during the grounding
  {
    const copy = filmWorld('async-ground');
    const result = await run(firstRecursive(copy, () => slow(copy)));
    assert.equal(result.evidence.fences.reconcile.afterGrounding.find(item => item.round === 1).movedFilms, 1);
  }
  // a failing async effect is not swallowed by the helper: the interrupted read rejects with it (the runner's own bounded read retry is a separate, tested behaviour)
  {
    const failing = () => new Promise((resolve, reject) => setTimeout(() => reject(new Error('effect failed on purpose')), 20));
    await assert.rejects(duringCapture(filmWorld('async-fail-capture'), failing).live.prepare('SELECT * FROM film_person_credit_record ORDER BY film_id').all(), /effect failed on purpose/);
    await assert.rejects(firstRecursive(filmWorld('async-fail-ground'), failing).prepare('WITH RECURSIVE x(n) AS (SELECT 1) SELECT n FROM x').all(), /effect failed on purpose/);
  }
}
{
  // every relevant Film change is now FOLLOWED: the Film closure is re-read and the replica equals live afterwards (same-count UPDATEs included)
  const followed = async (tag, setup, effect, table) => {
    const copy = filmWorld(tag, setup);
    const {live, fired} = duringCapture(copy, effect, true);
    let result;
    try { result = await run(live); } catch (error) { assert.fail(tag + ' must be followed, not stopped: ' + error.reason + ' ' + JSON.stringify(error.details)); }
    assert.equal(fired(), true, tag);
    const rounds = result.evidence.fences.reconcile.afterCapture;
    assert.ok(rounds.length >= 1 && rounds[0].movedFilms === 1, tag + ' ' + JSON.stringify(rounds));
    if (table) assert.ok(rounds[0].refreshed.rows[table] >= 1, tag + ' ' + table);
    return {copy, result};
  };
  await followed('film-rel-identity', '', c => exec(c, `UPDATE film SET canonical_identity='tmdb:77' WHERE id='film:tmdb:1'; ${FILM_REV}`), 'film');
  await followed('film-rel-trust', `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:1','tmdb','1',1,0);`,
    c => exec(c, `UPDATE film_external_id SET trusted=0,conflicting=1 WHERE film_id='film:tmdb:1'; ${FILM_REV}`), 'film_external_id');
  await followed('film-rel-redirect', `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old:1','film:tmdb:1','${AT}');`,
    c => exec(c, `UPDATE film_redirect SET to_film_id='film:tmdb:2' WHERE from_id='film:old:1'; ${FILM_REV}`), 'film_redirect');
  await followed('film-rel-credit', '', c => exec(c, `UPDATE film_person_credit SET ordinal=9 WHERE film_id='film:tmdb:1' AND person_id='${TA(190)}' AND role='actor'; ${FILM_REV}`), 'film_person_credit');
  await followed('film-rel-credit-record', '', c => exec(c, `UPDATE film_person_credit_record SET observed_at='2026-12-09T00:00:00.000Z' WHERE film_id='film:tmdb:1' AND role='director'; ${FILM_REV}`), 'film_person_credit_record');
  // a Film admission (a new row) moves the row counts WITH a revision: followed, the new Film is in the replica
  {
    const copy = filmWorld('film-admission');
    const {live} = duringCapture(copy, c => exec(c, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:9',1,'tmdb:9','${AT}'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:9',1,'${AT}');`), true);
    const result = await run(live);
    assert.equal(result.evidence.fences.reconcile.afterCapture[0].countsMoved.includes('film'), true);
  }
  // movement while the refresh itself reads: one more round, then converged (never a restart; the unchanged part is not read again)
  {
    const copy = filmWorld('film-race'); let fired = false, raced = false;
    const live = d1Standin(copy, {onQuery: text => {
      if (!fired && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { fired = true; exec(copy, FILM_REV); }
      if (fired && !raced && /^SELECT \* FROM film WHERE/.test(text)) { raced = true; exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`); }
    }});
    const result = await run(live);
    assert.equal(raced, true);
    const rounds = result.evidence.fences.reconcile.afterCapture;
    assert.equal(rounds.length, 2, JSON.stringify(rounds)); assert.equal(rounds[1].movedPersons, 1); assert.equal(rounds[1].movedFilms, 0);
  }
}
// adjudicateFence as a unit: a Film revision may only appear or increase; a disappearing or decreasing one is a stop; the recheck chunks the moved set
{
  const fenceOf = film => ({markersDigest: 'm', counts: {t: 1}, revisions: {person: {}, film}, at: 'x'});
  const dummy = {};
  await assert.rejects(V1.adjudicateFence({live: dummy, replica: dummy, before: fenceOf({'film:a': 2}), after: fenceOf({}), reason: 'r1'}), e => e.reason === 'r1' && e.details.filmRevisionRegressed === 1);
  await assert.rejects(V1.adjudicateFence({live: dummy, replica: dummy, before: fenceOf({'film:a': 2}), after: fenceOf({'film:a': 1}), reason: 'r2'}), e => e.reason === 'r2' && e.details.filmRevisionRegressed === 1);
  const same = await V1.adjudicateFence({live: dummy, replica: dummy, before: fenceOf({'film:a': 2}), after: fenceOf({'film:a': 2}), reason: 'r3'});
  assert.equal(same.recheck, null);
  assert.deepEqual(V1.FILM_PROJECTION.map(item => item.name), ['film', 'film_external_id', 'film_redirect', 'film_person_credit', 'film_person_credit_record']);
  assert.equal(V1.FILM_RECHECK_CHUNK, 500);
}

// ---- an O2-style world WITHOUT any revision prefill: most Persons have no row (sparse), merged ones got revision 1 from the writers ----
{
  const sFile = reconciledWorld(false), sDb = d1Standin(sFile), sState = scratchDir('air763-sparse-');
  await O2.execute('seed', {binding: sDb, params: {operatorSha256: o2sha, at: AT, batchSize: 4}, now});
  await O2.execute('preflight', {binding: sDb, now, params: {stateDir: sState}});
  const ranS = await O2.execute('run', {binding: sDb, params: {operatorSha256: o2sha, at: AT, stateDir: sState}, now});
  assert.equal(ranS.done, true);
  const sMembership = Object.fromEntries(sql(sFile, 'SELECT record_id,person_id FROM person_record').map(row => [row.record_id, row.person_id]));
  const sHolders = [...new Set(Object.values(sMembership))].sort();
  const sLive = Object.fromEntries(sql(sFile, "SELECT id,revision FROM canonical_revision WHERE kind='person'").map(row => [row.id, row.revision]));
  assert.ok(Object.keys(sLive).length < sql(sFile, 'SELECT COUNT(*) AS n FROM person')[0].n, 'sparse: fewer revision rows than Persons');
  assert.ok(sHolders.some(id => sLive[id] === undefined) && sHolders.some(id => sLive[id] >= 1), 'mixed sparse and positive holders');
  const sRun = (binding, extra = {}, more = {}) => V1.execute('verify', {binding, params: verifyArgs({stateDir: sState, ...extra}), now, gitProbe, ...more});
  const out = await sRun(sDb);
  assert.equal(out.ok, true, JSON.stringify(out.findings.filter(f => f.class === 'loss' || f.class === 'regression')));
  assert.equal(out.passed, true, 'full parity on the sparse world: ' + JSON.stringify([out.findings.filter(f => f.class === 'incomplete'), out.liveObservation.failures]).slice(0, 400));
  assert.ok(out.evidence.revisions.holdersWithoutRow > 0 && out.evidence.revisions.personsWithoutRow > 0, 'no physical zero rows are created or required');
  const sBase = JSON.parse(fs.readFileSync(path.join(sState, 'baseline.json'), 'utf8')).plan;
  const base = sBase.manifest?.revisions ?? sBase.revisions;
  const expected = [...new Set([...Object.keys(base), ...sHolders])].filter(id => base[id] !== (sHolders.includes(id) ? (sLive[id] ?? 0) : undefined)).sort();
  assert.deepEqual(out.baseline.manifest.movedPersons, expected, 'the effective manifest uses 0 only where the captured row is absent');
  assert.ok(expected.length > 0 && sHolders.some(id => !expected.includes(id)), 'moved and unchanged holders');
  assert.equal(sql(sFile, "SELECT COUNT(*) AS n FROM canonical_revision WHERE revision < 1")[0].n, 0, 'the run created no zero row (and could not)');
  const noRow = sHolders.find(id => sLive[id] === undefined);
  const positive = sHolders.find(id => sLive[id] >= 1);
  const stateOf = id => ({id, expectedRevision: 0, at: AT, requestId: 'v1-first', person: {identity: {dimension: 'identity', status: 'resolved', updatedAt: AT, source: 'tmdb', sourceVersion: 'x', provenance: {scope: 'role'}, nextAction: 'stop'}, localization: {dimension: 'localization', status: 'provisional', updatedAt: AT, source: 'wikidata', sourceVersion: 'provisional', provenance: {value: 'Новое'}, value: 'Новое', nextAction: 'keep_provisional'}}});
  const sCopy = tag => { const copy = sFile.replace(/\.sqlite$/, '-' + tag + '.sqlite'); fs.copyFileSync(sFile, copy); return copy; };
  // the first real writer creates revision=1 for a Person that had no row: during the capture and during the grounding
  {
    const copy = sCopy('first-capture'); let fired = false;
    const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { fired = true; return recordPersonState({DB: d1Standin(copy)}, stateOf(noRow)); } }});
    const out = await sRun(live);
    const rounds = out.evidence.fences.reconcile.afterCapture;
    assert.equal(rounds.length, 1); assert.equal(rounds[0].movedPersons, 1, 'a row that appears is a movement, followed: ' + JSON.stringify(rounds));
    assert.equal(sql(copy, `SELECT revision FROM canonical_revision WHERE kind='person' AND id='${noRow}'`)[0].revision, 1, 'the real writer created revision 1');
  }
  {
    const copy = sCopy('first-ground');
    const live = firstRecursive(copy, () => recordPersonState({DB: d1Standin(copy)}, stateOf(noRow)));
    const out = await sRun(live);
    assert.equal(out.evidence.fences.reconcile.afterGrounding.find(item => item.round === 1).movedPersons, 1);
    assert.equal(out.evidence.fences.reconcile.regroundingPasses, 1);
  }
  // a row that disappears during the capture
  {
    const copy = sCopy('vanish'); let fired = false;
    const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { fired = true; exec(copy, `DELETE FROM canonical_revision WHERE kind='person' AND id='${positive}';`); } }});
    const error = await stop(sRun(live), 'snapshot_moved_during_capture');
    assert.ok(error.details.revisionRegressed >= 1, 'a revision row that disappears is an integrity stop, never followed: ' + JSON.stringify(error.details.revisionRegressed));
  }
}

// ---- grounding: a replica that differs from the live reader without any fence movement is a mismatch, never a pass ----
{
  const copy = copyWorld('ground');
  const live = firstRecursive(copy, () => exec(copy, `UPDATE person_record_alias SET value='Clint Eastwood (live only)' WHERE record_id='${TA(190)}' AND kind='name';`));
  const out = await run(live);
  assert.ok(out.liveObservation.mismatches.length > 0, 'a live answer unequal to the replica is reported');
  assert.equal(out.ok, false);
  assert.equal(out.passed, false);
}

// ---- no witnesses means no pass ----
{
  const out = await run(db, {witnessesPerClass: 0});
  assert.equal(out.passed, false, 'a replay-only run is not a pass');
}

// ---- a regression is reported, not rounded up ----
{
  const copy = copyWorld('lossy');
  exec(copy, `DELETE FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND role='actor' AND record_id='${TA(700)}'; DELETE FROM person_record_alias WHERE record_id='${TA(601)}' AND kind='name';`);
  const lossy = await run(d1Standin(copy));
  assert.equal(lossy.ok, false);
  assert.equal(lossy.passed, false);
  assert.ok(lossy.facts.lost > 0, 'the lost credit/alias is named against the O2 facts: ' + JSON.stringify(lossy.facts));
}

// ---- a transient overload on a live grounding read retries once with the bounded backoff ----
{
  let failed = false; const slept = [];
  const flaky = d1Standin(file, {onQuery: text => { if (!failed && /^\s*WITH RECURSIVE/i.test(text)) { failed = true; throw new Error('D1_ERROR: overloaded, retry within a 10 second window'); } }});
  const out = await run(flaky, {}, {sleep: async ms => { slept.push(ms); }});
  assert.equal(failed, true); assert.deepEqual(slept, [500]); assert.equal(out.passed, true);
}

// ---- multi-page holder: the replay follows filmography cursors and alias continuations; nothing is truncated ----
{
  const copy = copyWorld('pages');
  const films = Array.from({length: 250}, (_, i) => 'film:tmdb:' + (1000 + i));
  exec(copy, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ${films.map((id, i) => `('${id}',1,'tmdb:${1000 + i}','${AT}')`).join(',')};
    INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ${films.map(id => `('${id}','${TA(190)}','actor',0)`).join(',')};
    INSERT INTO film_person_credit_record (film_id,person_id,record_id,role,source,source_ordinal,observed_at) VALUES ${films.map(id => `('${id}','${membership[TA(190)]}','${TA(190)}','actor','tmdb',0,'${AT}')`).join(',')};`);
  const holder = membership[TA(190)];
  const out = await V1.replayHolder({DB: d1Standin(copy)}, holder);
  assert.ok(out.snapshot, JSON.stringify(out));
  assert.ok(out.filmographyPages > 1, 'more than one filmography page: ' + out.filmographyPages);
  assert.equal(out.snapshot.filmography.length, 251, 'the original film plus 250 more: all of them, a display cap is not a storage cap');
  assert.equal(out.snapshot.filmographyComplete, true);
}

// ---- grounding completeness: only successful, complete, equal observations count ----
{
  const stubEnv = answers => ({prepare: () => { throw new Error('unused'); }, answers});
  const mk = (name, run, paged = false) => ({name, paged, run});
  const witnessOf = (call) => ({class: 'singleton', id: 'person:x'});
  // identical errors on both sides are a failure, not agreement
  const boom = mk('readCanonicalPerson', async () => { const e = new Error('x'); e.code = 'person_read_invalid'; throw e; });
  const same = await V1.runCall(boom, {}, {retry: false});
  assert.equal(same.observed, false); assert.equal(same.errored, true);
  // a cursor that never ends exhausts the page cap and is incomplete, a repeated cursor is stalled
  let n = 0;
  const endless = await V1.runCall(mk('readPersonFilmography', async () => ({nextCursor: 'c' + (n++)}), true), {}, {retry: false});
  assert.equal(endless.observed, false); assert.equal(endless.finished, false); assert.equal(endless.answers.length, V1.GROUND_PAGE_CAP);
  const stalled = await V1.runCall(mk('readPersonFilmography', async () => ({nextCursor: 'same'}), true), {}, {retry: false});
  assert.equal(stalled.stalled, true); assert.equal(stalled.observed, false);
  const fine = await V1.runCall(mk('readCanonicalPerson', async () => ({found: true})), {}, {retry: false});
  assert.equal(fine.observed, true);
}
{
  // through the real runner: a witness whose live AND replica reads both raise the same domain error is a failure and blocks the pass
  const copy = copyWorld('both-error');
  const hit = d1Standin(copy, {onQuery: text => { if (/^\s*WITH RECURSIVE/i.test(text)) throw new Error('D1_ERROR: syntax error in the live reader'); }});
  const out = await run(hit);
  assert.equal(out.passed, false);
  assert.ok(out.liveObservation.failures.some(item => item.reason === 'error' || item.reason === 'mismatch'), JSON.stringify(out.liveObservation.failures).slice(0, 300));
  assert.equal(out.liveObservation.observed < out.liveObservation.attempted, true, 'attempted and observed are reported separately');
}

// ---- multi-page aliases and a capped holder are exercised, replayed and grounded ----
{
  const copy = copyWorld('aliases');
  const target = TA(190), holder = membership[target];
  exec(copy, `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ${Array.from({length: 450}, (_, i) => `('${target}','${holder}','name','Alias ${String(i).padStart(4, '0')}','tmdb','alternative','${AT}')`).join(',')};`);
  const out = await V1.replayHolder({DB: d1Standin(copy)}, holder);
  assert.ok(out.snapshot, JSON.stringify(out));
  assert.ok(out.aliasPages > 1, 'the alias continuation is followed: ' + out.aliasPages);
  const result = await run(d1Standin(copy));
  assert.ok(result.liveObservation.byClass.multi_page_aliases > 0 || result.liveObservation.byClass.capped_collection > 0, 'a multi-page/capped holder is selected: ' + JSON.stringify(result.liveObservation.byClass));
  assert.ok((result.liveObservation.observedByClass.multi_page_aliases ?? 0) + (result.liveObservation.observedByClass.capped_collection ?? 0) > 0, 'and actually observed');
  assert.deepEqual(result.liveObservation.mismatches, []);
}

// ---- witness selection: deterministic, per class, missing shapes reported ----
{
  const membershipX = {'a': 'p1', 'b': 'p2', 'c': 'p2', 'd': 'p3'};
  const args = {membership: membershipX, filmCounts: new Map([['p1', 1], ['p2', 5], ['p3', 3]]), aliasCounts: new Map([['p3', 40]]), capped: [], redirects: [{fromId: 'old1', toId: 'p1'}],
    claims: {'tmdb_person:10': 'p1', 'wikidata:Q5': 'p2', 'imdb_nm:nm0000001': 'p3'}, competing: [{key: 'wikidata:Q9'}], perClass: 2};
  const a = V1.selectWitnesses(args), b = V1.selectWitnesses(args);
  assert.deepEqual(a, b, 'deterministic');
  assert.deepEqual(a.selected.filter(item => item.class === 'multi_page_filmography').map(item => item.id), ['p3', 'p2'], 'the smallest multi-page shapes first');
  assert.deepEqual(a.selected.filter(item => item.class === 'unknown_key').map(item => item.id), ['tmdb_person:11']);
  assert.ok(a.missingShapes.includes('capped_collection'));
  assert.equal(a.coverage.merged.selected, 1);
  const lowest = V1.groundingCalls({class: 'multi_page_filmography', id: 'p2'}, {films: 5});
  assert.equal(lowest.find(call => call.name === 'readPersonFilmography').paged, true);
}

// ---- static pin: the traced writer map. EVERY src/ file that writes a captured table is listed with its tables and the guard the fence relies on; a new or changed
// writer breaks this test until it is traced. `revision` = the same batch bumps canonical_revision (person or film kind) for the entity it changes; `marker` =
// covered by an authority/owner marker generation instead (owner-review entry replacement). The runtime movement of the main paths is proven by the real-writer tests above.
{
  const WRITERS = {
    'canonical-film-writers.js': {tables: ['film'], guard: 'revision'},
    'canonical-mutations.js': {tables: ['film', 'film_external_id', 'film_person_credit', 'film_redirect', 'localization_conflict', 'person', 'person_alias', 'person_external_id'], guard: 'revision'},
    'canonical-person-key.js': {tables: ['film_person_credit_record', 'person_key_claim', 'person_record', 'person_record_alias', 'person_record_external_id'], guard: 'revision'},
    'canonical-person-membership.js': {tables: ['person', 'person_key_claim', 'person_record', 'person_record_external_id', 'person_redirect'], guard: 'revision'},
    'canonical-person-shadow.js': {tables: ['film_person_credit_record', 'person_record', 'person_record_alias', 'person_redirect'], guard: 'revision'},
    'canonical-person-state.js': {tables: ['localization_conflict', 'person_alias', 'person_dimension'], guard: 'revision'},
    'film-admission-unified.js': {tables: ['film', 'film_external_id'], guard: 'revision'},
    'film-admission.js': {tables: ['film', 'film_external_id'], guard: 'revision'},
    // The discovery-order columns are written here. The live write is fenced by the discovery authority generation and the programme lease; the historical write requires a proven attribution. Neither holds the film compare-and-swap, so neither bumps canonical_revision. The merge statement is executed by mergeFilms, which bumps.
    'film-discovery-order.js': {tables: ['film'], guard: 'discovery'},
    'letterboxd-lid-attach.js': {tables: ['film', 'film_external_id'], guard: 'revision'},
    // AIR-767 O5: dormant dictionary demotion. UPDATE person_dimension + INSERT/UPDATE person_alias in the same fenced batch as fenced.BUMP (person kind). Worker does not import it.
    'person-dictionary-demotion.js': {tables: ['person_alias', 'person_dimension'], guard: 'revision'},
    // AIR-1035: the display-order timestamp film.personal_updated_at only; no captured fact, so it bumps no canonical_revision.
    'personal-updated.js': {tables: ['film'], guard: 'display'},
    'person-enrichment-writer.js': {tables: ['person_localization_source', 'person_record_alias'], guard: 'revision'},
    // writes through a dynamic table name (`${spec.table}`), so the scan below cannot see it; pinned by name
    'localization-sources.js': {tables: ['person_localization_source'], guard: 'revision', dynamic: true},
    'owner-review-d1.js': {tables: ['owner_review_entry'], guard: 'marker'},
  };
  const names = V1.EXTRACT_TABLES.map(spec => spec.name);
  const writes = new RegExp('(?:INSERT(?: OR [A-Z]+)? INTO|UPDATE|DELETE FROM)\\s+(' + names.join('|') + ')\\b', 'g');
  const found = {};
  for (const name of fs.readdirSync('src', {recursive: true}).map(String).filter(item => item.endsWith('.js'))) {
    const text = fs.readFileSync(path.join('src', name), 'utf8');
    const set = new Set([...text.matchAll(writes)].map(match => match[1]));
    if (set.size) found[name] = [...set].sort();
  }
  const scanned = Object.fromEntries(Object.entries(WRITERS).filter(([, entry]) => !entry.dynamic).map(([name, entry]) => [name, [...entry.tables].sort()]));
  assert.deepEqual(found, scanned, 'the set of src/ writers of the captured tables (and the tables each writes) is exactly the traced map; trace a new writer before extending it');
  const bump = /canonical_revision/;
  for (const [name, entry] of Object.entries(WRITERS)) {
    const file = path.join('src', name);
    assert.ok(fs.existsSync(file), name + ' exists');
    const text = fs.readFileSync(file, 'utf8');
    if (entry.guard === 'revision') assert.ok(bump.test(text) || /\bBUMP\b|bumpFor|bumpStatement|WITNESS_BUMP/.test(text), name + ' bumps canonical_revision in the writing batch');
    else if (entry.guard === 'discovery') assert.ok(/discovery_authority/.test(text) && /discovery_lease/.test(text) && /film_discovery_unproven/.test(text), name + ' is fenced by the discovery authority and by a proven historical attribution, not by the film revision');
    else if(entry.guard === 'display') assert.deepEqual([...text.matchAll(/UPDATE film SET (\w+)/g)].map(match => match[1]), ['personal_updated_at', 'personal_updated_at'], name + ' writes the display-order timestamp only');
    else assert.ok(/owner_review_authority/.test(text) && /generation/.test(text), name + ' is fenced by the owner-review marker generation');
  }
}

// ---- refusals: pin, tree, missing O2 state ----
await stop(V1.execute('verify', {binding: db, params: verifyArgs({operatorSha256: '0'.repeat(64)}), now, gitProbe}), 'operator_sha256_mismatch');
await stop(V1.execute('verify', {binding: db, params: verifyArgs({tree: 'c'.repeat(40)}), now, gitProbe}), 'tree_mismatch');
await stop(V1.execute('verify', {binding: db, params: verifyArgs(), now, gitProbe: () => ({tree: TREE, commit: 'b'.repeat(40), clean: false})}), 'worktree_not_clean');
await stop(V1.execute('verify', {binding: db, params: verifyArgs({stateDir: path.join(stateDir, 'nowhere')}), now, gitProbe}), 'o2_state_missing');

// ---- the main entry: a NEW report file outside the state dir, never overwritten ----
{
  const out = scratchDir('air763-out-'), target = path.join(out, 'v1', 'report.json');
  const argv = A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', TREE, '--state-dir', stateDir, '--work-dir', work(), '--report-file', target);
  const res = await V1.runCanonicalPersonV1Parity({argv, deps: {binding: db, now, gitProbe}});
  assert.equal(res.exit, 0, JSON.stringify(res.result).slice(0, 300));
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).passed, true);
  const again = await V1.runCanonicalPersonV1Parity({argv: A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', TREE, '--state-dir', stateDir, '--work-dir', work(), '--report-file', target), deps: {binding: db, now, gitProbe}});
  assert.notEqual(again.exit, 0, 'an existing report is never overwritten');
  assert.deepEqual(stateBytes(), before.state);
}

// ---- a STOP keeps sanitized evidence without a full report: phase, intervals, fences, manifest, logical accounting, cleanup, O2 only read ----
{
  const out = scratchDir('air763-stop-'), target = path.join(out, 'stop.json'), workDir = work();
  const copy = filmWorld('stop-evidence');
  const {live} = duringCapture(copy, c => exec(c, `UPDATE owner_review_authority SET writes='held' WHERE id=1;`), true);
  const res = await V1.runCanonicalPersonV1Parity({argv: A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', TREE, '--state-dir', stateDir, '--work-dir', workDir, '--report-file', target), deps: {binding: live, now, gitProbe}});
  assert.equal(res.exit, 3); assert.equal(res.result.reason, 'snapshot_moved_during_capture');
  const evidence = res.result.stopEvidence;
  assert.equal(evidence.outcome, 'stopped'); assert.equal(evidence.phase, 'fence_after_capture');
  assert.ok(evidence.intervals.captureStartedAt && evidence.intervals.captureEndedAt && evidence.runStartedAt);
  assert.ok(evidence.fences.before.personDigest);
  assert.ok(evidence.fences.observedAfterCapture.filmDigest && evidence.fences.observedAfterCapture.personDigest, 'the fence that caused the stop is retained, as OBSERVED');
  assert.equal(evidence.fences.afterCapture, undefined, 'and is not presented as accepted');
  assert.notEqual(evidence.fences.observedAfterCapture.markersDigest, evidence.fences.before.markersDigest, 'the observed fence differs from B0 (that is what stopped it)');
  assert.ok(evidence.tables.film.rows > 0, 'the per-table manifest read so far');
  assert.ok(evidence.production.logicalStatements > 0); assert.equal(evidence.production.writes, 0);
  assert.equal(evidence.replica.deletedAfterStop, true); assert.equal(fs.existsSync(workDir), false, 'the raw replica is removed');
  assert.equal(evidence.o2.note, 'only read'); assert.ok(evidence.o2.baselineFileSha256 && evidence.o2.factsFileSha256);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')).stopEvidence, evidence, 'the stop record is also in the report file');
  assert.deepEqual(res.result.reportFile, {written: true});
  // an existing report file is never overwritten and the failure is disclosed beside the ORIGINAL stop
  const keep = fs.readFileSync(target, 'utf8');
  const copy2 = filmWorld('stop-evidence-2');
  const again = duringCapture(copy2, c => exec(c, `UPDATE owner_review_authority SET writes='held' WHERE id=1;`), true);
  const res2 = await V1.runCanonicalPersonV1Parity({argv: A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', TREE, '--state-dir', stateDir, '--work-dir', work(), '--report-file', target), deps: {binding: again.live, now, gitProbe}});
  assert.equal(res2.result.reason, 'snapshot_moved_during_capture'); assert.equal(res2.result.reportFile.written, false); assert.equal(res2.result.reportFile.error, 'EEXIST');
  assert.equal(fs.readFileSync(target, 'utf8'), keep, 'the existing file is untouched');
  assert.ok(!JSON.stringify(res.result).includes('tmdb:78'), 'no row values in the stop evidence');
  assert.deepEqual(stateBytes(), before.state);
}

// ---- dormancy: nothing in the Worker imports the runner ----
{
  const hit = fs.readdirSync('src', {recursive: true}).filter(name => String(name).endsWith('.js')).filter(name => /canonical-person-v1-parity/.test(fs.readFileSync(path.join('src', String(name)), 'utf8')));
  assert.deepEqual(hit, [], 'no Worker module imports the V1 runner');
}
console.log('canonical-person-v1-parity: ok');
